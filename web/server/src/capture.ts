import { spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { captureDocument } from "./capture-document.ts";

const TTL = 15 * 60_000;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_OUTPUT = 28 * 1024 * 1024;

interface CaptureJob {
  id: string;
  owner: string;
  url: string;
  status: "running" | "ready" | "failed" | "saved" | "cancelled";
  expiresAt: number;
  document?: string;
  error?: { code: string; message: string };
}

export interface CaptureRunner {
  run(url: string, signal: AbortSignal): Promise<unknown>;
}

export interface CaptureService {
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>;
  close(): void;
}

export const publicCaptureRunner: CaptureRunner = {
  run(url, signal) {
    return new Promise((resolve, reject) => {
      const runner = fileURLToPath(new URL("../capture/runner.py", import.meta.url));
      const child = spawn("python3", [runner], {
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        env: {
          PATH: process.env.PATH,
          LANG: "C.UTF-8",
          PLAYWRIGHT_NODEJS_PATH: process.execPath,
          ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
          ...(process.env.PYTHONPATH ? { PYTHONPATH: process.env.PYTHONPATH } : {}),
        },
      });
      let bytes = 0;
      const chunks: Buffer[] = [];
      let failure: Error | null = null;
      let forceKill: ReturnType<typeof setTimeout> | undefined;
      const terminate = (signal: "SIGTERM" | "SIGKILL") => {
        if (child.pid !== undefined && process.platform !== "win32") {
          try {
            process.kill(-child.pid, signal);
          } catch {
            child.kill(signal);
          }
        } else child.kill(signal);
      };
      const stop = (reason: string) => {
        if (failure !== null) return;
        failure = new Error(reason);
        terminate("SIGTERM");
        forceKill = setTimeout(() => terminate("SIGKILL"), 2000);
        forceKill.unref();
      };
      const abort = () => stop("cancelled");
      signal.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(() => stop("capture_timeout"), 100_000);
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT) stop("capture_too_large");
        else chunks.push(chunk);
      });
      // Browser diagnostics can contain source URLs. Drain without logging them.
      child.stderr.resume();
      child.stdin.on("error", () => {});
      child.on("error", (error) => {
        failure = error;
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        clearTimeout(forceKill);
        signal.removeEventListener("abort", abort);
        if (failure !== null || code !== 0) {
          reject(failure ?? new Error("capture_failed"));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new Error("invalid_capture"));
        }
      });
      child.stdin.end(JSON.stringify({ url }));
      if (signal.aborted) abort();
    });
  },
};

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function error(res: ServerResponse, status: number, code: string, message: string): void {
  reply(res, status, { error: { code, message } });
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error("Request too large.");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function captureLink(link: string): "public" | "signed_in" | "unsupported" {
  try {
    const url = new URL(link);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443") ||
      url.hash ||
      url.search
    )
      return "unsupported";
    if (url.hostname === "claude.ai" && /^\/code\/(session_|cshk_)[A-Za-z0-9_-]+\/?$/.test(url.pathname))
      return "signed_in";
    const prefix = url.hostname === "g.co" ? "/gemini/share/" : "/share/";
    if (!["chatgpt.com", "chat.openai.com", "claude.ai", "gemini.google.com", "g.co"].includes(url.hostname))
      return "unsupported";
    return url.pathname.startsWith(prefix) && /^[A-Za-z0-9_-]+\/?$/.test(url.pathname.slice(prefix.length))
      ? "public"
      : "unsupported";
  } catch {
    return "unsupported";
  }
}

export function createCaptureService(options: {
  key: string;
  directory: string;
  runner?: CaptureRunner;
  now?: () => number;
}): CaptureService {
  if (options.key.length < 32) throw new Error("Capture access key must have at least 32 characters.");
  const keyHash = createHash("sha256").update(options.key).digest();
  const owner = keyHash.toString("hex");
  const jobs = new Map<string, CaptureJob>();
  const running = new Map<string, AbortController>();
  const writes = new Map<string, Promise<void>>();
  const mutateJob = async <T>(id: string, operation: () => Promise<T>): Promise<T> => {
    const previous = writes.get(id) ?? Promise.resolve();
    const next = previous.then(operation);
    const settled = next.then(
      () => {},
      () => {},
    );
    writes.set(id, settled);
    try {
      return await next;
    } finally {
      if (writes.get(id) === settled) writes.delete(id);
    }
  };
  const now = options.now ?? Date.now;
  const filename = (id: string) => join(options.directory, `${id}.json`);
  const persist = async (job: CaptureJob) => {
    const temporary = join(options.directory, `.${job.id}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(job), { mode: 0o600, flag: "wx" });
      await rename(temporary, filename(job.id));
    } finally {
      await unlink(temporary).catch(() => {});
    }
  };
  const ready = (async () => {
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(options.directory)) {
      const id = entry.slice(0, -5);
      if (!entry.endsWith(".json") || !ID.test(id)) continue;
      try {
        const job: CaptureJob = JSON.parse(await readFile(filename(id), "utf8"));
        if (job.owner !== owner || job.expiresAt <= now()) {
          await unlink(filename(id));
          continue;
        }
        if (job.status === "running") {
          job.status = "failed";
          job.error = {
            code: "interrupted",
            message: "The capture server restarted. Start the capture again.",
          };
          await persist(job);
        }
        jobs.set(id, job);
      } catch {
        /* Unreadable jobs are unavailable and can be captured again. */
      }
    }
  })();

  const expire = async () => {
    await ready;
    for (const id of jobs.keys()) {
      await mutateJob(id, async () => {
        const job = jobs.get(id);
        if (!job || job.expiresAt > now()) return;
        running.get(id)?.abort();
        jobs.delete(id);
        await unlink(filename(id)).catch(() => {});
      });
    }
  };
  const cleanup = setInterval(() => void expire().catch(() => {}), 60_000);
  cleanup.unref();

  const execute = async (job: CaptureJob, controller: AbortController) => {
    try {
      const captured = await (options.runner ?? publicCaptureRunner).run(job.url, controller.signal);
      let completed: CaptureJob;
      if (captured !== null && typeof captured === "object" && "error" in captured) {
        const issue = captured.error;
        const code =
          issue !== null && typeof issue === "object" && "code" in issue
            ? String(issue.code)
            : "capture_failed";
        completed = {
          ...job,
          status: "failed",
          error: {
            code,
            message: "This page could not be captured. It may require sign-in or use an unsupported layout.",
          },
        };
      } else {
        completed = { ...job, status: "ready", document: captureDocument(captured) };
      }
      await mutateJob(job.id, async () => {
        if (controller.signal.aborted || jobs.get(job.id)?.status !== "running" || job.expiresAt <= now())
          return;
        await persist(completed);
        jobs.set(job.id, completed);
      });
    } catch {
      const failed: CaptureJob = {
        ...job,
        status: "failed",
        error: {
          code: "capture_failed",
          message: "Capture failed or reached its limit. You can retry or import a session file.",
        },
      };
      await mutateJob(job.id, async () => {
        if (controller.signal.aborted || jobs.get(job.id)?.status !== "running" || job.expiresAt <= now())
          return;
        await persist(failed).catch(() => {});
        jobs.set(job.id, failed);
      });
    } finally {
      running.delete(job.id);
    }
  };

  return {
    async handle(req, res, path) {
      if (path === "/api/captures/config" && req.method === "GET") {
        reply(res, 200, { enabled: true, resultLifetimeSeconds: TTL / 1000 });
        return;
      }
      const supplied = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const suppliedHash = createHash("sha256").update(supplied).digest();
      if (!timingSafeEqual(suppliedHash, keyHash)) {
        error(res, 401, "capture_key_required", "Enter the capture access key for this installation.");
        return;
      }
      if (req.headers["sec-fetch-site"] === "cross-site") {
        error(res, 403, "cross_site", "Open SessionVault directly to capture a link.");
        return;
      }
      await expire();
      if (path === "/api/captures" && req.method === "POST") {
        let input: { id?: unknown; url?: unknown };
        try {
          input = (await body(req)) as typeof input;
        } catch {
          error(res, 400, "validation", "Provide a capture id and a public share link.");
          return;
        }
        if (!input || typeof input.id !== "string" || !ID.test(input.id) || typeof input.url !== "string") {
          error(res, 400, "validation", "Provide a capture id and a public share link.");
          return;
        }
        const kind = captureLink(input.url);
        if (kind !== "public") {
          error(
            res,
            422,
            kind === "signed_in" ? "signed_in_required" : "unsupported_link",
            kind === "signed_in"
              ? "This Claude Code link needs your signed-in browser. Capture it with the session puller, then import its file."
              : "Use a public Claude, ChatGPT or Gemini share link.",
          );
          return;
        }
        const existing = jobs.get(input.id);
        if (existing) {
          if (existing.url !== input.url) {
            error(res, 409, "conflict", "That capture id already belongs to another link.");
            return;
          }
          reply(res, 200, { id: existing.id, status: existing.status, expiresAt: existing.expiresAt });
          return;
        }
        const activeJobs = [...jobs.values()].filter(
          (job) => job.status !== "saved" && job.status !== "cancelled",
        ).length;
        if (jobs.size >= 1000) {
          error(
            res,
            429,
            "capture_history_full",
            "Capture history is full. Wait for old receipts to expire, then retry.",
          );
          return;
        }
        if (running.size >= 2 || activeJobs >= 20) {
          error(
            res,
            429,
            "capture_busy",
            "Capture is busy. Wait for a running capture or discard an old result.",
          );
          return;
        }
        const job: CaptureJob = {
          id: input.id,
          owner,
          url: input.url,
          status: "running",
          expiresAt: now() + TTL,
        };
        const controller = new AbortController();
        jobs.set(job.id, job);
        running.set(job.id, controller);
        try {
          await mutateJob(job.id, () => persist(job));
        } catch {
          jobs.delete(job.id);
          running.delete(job.id);
          error(res, 503, "capture_storage", "Capture storage is unavailable. Try again later.");
          return;
        }
        if (!controller.signal.aborted) void execute(job, controller);
        reply(res, 202, { id: job.id, status: job.status, expiresAt: job.expiresAt });
        return;
      }
      const match = /^\/api\/captures\/([^/]+)(\/ack)?$/.exec(path);
      const id = match?.[1];
      if (id === undefined || !ID.test(id)) {
        error(res, 404, "not_found", "Capture not found.");
        return;
      }
      const job = jobs.get(id);
      if (!job) {
        error(res, 410, "capture_expired", "This capture expired or was discarded. Capture the link again.");
        return;
      }
      if (req.method === "GET" && match?.[2] === undefined) {
        const { owner: _owner, ...visible } = job;
        reply(res, 200, visible);
        return;
      }
      if (req.method === "DELETE" || (req.method === "POST" && match?.[2] === "/ack")) {
        if (req.method === "DELETE") running.get(id)?.abort();
        await mutateJob(id, async () => {
          const current = jobs.get(id);
          if (!current) {
            error(res, 410, "capture_expired", "This capture has expired.");
            return;
          }
          if (req.method === "POST" && current.status !== "ready" && current.status !== "saved") {
            error(res, 409, "capture_not_ready", "Only a completed capture can be acknowledged.");
            return;
          }
          const { document: _document, ...metadata } = current;
          const done: CaptureJob = { ...metadata, status: req.method === "DELETE" ? "cancelled" : "saved" };
          await persist(done);
          jobs.set(id, done);
          reply(res, 200, { id, status: done.status });
        });
        return;
      }
      error(res, 405, "method_not_allowed", "Method not allowed.");
    },
    close() {
      clearInterval(cleanup);
      for (const controller of running.values()) controller.abort();
    },
  };
}
