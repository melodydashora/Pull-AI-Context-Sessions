import { randomUUID } from "node:crypto";
import fs, { mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyVault, importDocument, messageSegments } from "@sessionvault/core";
import { afterEach, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { type CaptureRunner, captureLink, createCaptureService } from "./capture.ts";
import { captureDocument } from "./capture-document.ts";

const KEY = "synthetic-capture-test-key-0000000000000000";
const URL = "https://chatgpt.com/share/synthetic-example";
const PAGE = {
  source_url: URL,
  title: "Synthetic capture",
  provider: "chatgpt",
  turns: [
    { id: "head", role: "user", segments: [{ type: "text", text: "repeat" }] },
    {
      id: "middle",
      role: "assistant",
      segments: [{ type: "code", text: "def x():\n\treturn '```'  \n", language: "python" }],
    },
    { id: "tail", role: "user", segments: [{ type: "text", text: "repeat" }] },
  ],
  source_records: [
    {
      url: URL,
      body: '{"task":{"id":"task-1","parent":"parent-1","status":"completed","output":"synthetic result"}}',
    },
  ],
  partial: false,
  warnings: [],
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(runner: CaptureRunner, directory?: string, now?: () => number) {
  const folder = directory ?? (await mkdtemp(join(tmpdir(), "vault-capture-test-")));
  if (!directory) cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const service = createCaptureService({ key: KEY, directory: folder, runner, ...(now ? { now } : {}) });
  const server = createApp({ staticDir: folder, version: "test", build: "test", capture: service });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  cleanups.push(close);
  const call = async (path: string, method = "GET", body?: unknown, key = KEY, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: (await response.json()) as { status?: string; document?: string; error?: { code: string } },
    };
  };
  return { call, folder, close, server };
}

async function completed(call: Awaited<ReturnType<typeof serve>>["call"], id: string) {
  for (let tries = 0; tries < 100; tries++) {
    const response = await call(`/api/captures/${id}`);
    if (response.body.status !== "running") return response;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("capture did not finish");
}

it("keeps intentional duplicates, exact code, raw task data and coverage through interchange", () => {
  const document = captureDocument(PAGE);
  const restored = importDocument(emptyVault(), JSON.parse(document), { now: new Date(), newId: randomUUID });
  expect(restored.ok).toBe(true);
  if (!restored.ok) return;
  const session = restored.vault.sessions[0];
  expect(session?.messages).toHaveLength(4);
  expect(session?.messages[0]?.text).toBe(session?.messages[2]?.text);
  const segments = session?.messages.flatMap(messageSegments) ?? [];
  expect(segments.find((segment) => segment.type === "code")?.text).toBe(PAGE.turns[1]?.segments[0]?.text);
  expect(segments.some((segment) => segment.original_json === PAGE.source_records[0]?.body)).toBe(true);
  expect(session?.extra.x_capture).toMatchObject({ method: "public_page", partial: false });
});

it("classifies public links and refuses credentials, private targets and signed-in pages", () => {
  expect(captureLink(URL)).toBe("public");
  expect(captureLink("https://claude.ai/code/session_example")).toBe("signed_in");
  for (const url of [
    "http://chatgpt.com/share/id",
    "https://user:pass@chatgpt.com/share/id",
    "https://127.0.0.1/share/id",
    "https://chatgpt.com.evil.test/share/id",
    "https://chatgpt.com:8080/share/id",
    "https://chatgpt.com/share/id?next=http://localhost",
    "https://chatgpt.com/share/../api/secret",
  ]) {
    expect(captureLink(url)).toBe("unsupported");
  }
});

it("requires the installation credential and rejects cross-site requests before running", async () => {
  let calls = 0;
  const { call } = await serve({
    run: async () => {
      calls++;
      return PAGE;
    },
  });
  expect((await call("/api/captures", "POST", { id: randomUUID(), url: URL }, "wrong")).status).toBe(401);
  expect(
    (
      await call("/api/captures", "POST", { id: randomUUID(), url: URL }, KEY, {
        "Sec-Fetch-Site": "cross-site",
      })
    ).status,
  ).toBe(403);
  expect(
    (await call("/api/captures", "POST", { id: randomUUID(), url: "https://claude.ai/code/session_example" }))
      .body.error?.code,
  ).toBe("signed_in_required");
  expect(calls).toBe(0);
});

it("replays starts and result fetches, survives server restart, and removes content only on ack", async () => {
  let calls = 0;
  const server = await serve({
    run: async () => {
      calls++;
      return PAGE;
    },
  });
  const id = randomUUID();
  expect((await server.call("/api/captures", "POST", { id, url: URL })).status).toBe(202);
  const first = await completed(server.call, id);
  expect(first.body.status).toBe("ready");
  expect((await server.call("/api/captures", "POST", { id, url: URL })).status).toBe(200);
  expect((await server.call(`/api/captures/${id}`)).body.document).toBe(first.body.document);
  expect(calls).toBe(1);
  await server.close();
  const restarted = await serve(
    {
      run: async () => {
        throw new Error("must not recapture");
      },
    },
    server.folder,
  );
  expect((await restarted.call(`/api/captures/${id}`)).body.document).toBe(first.body.document);
  expect((await restarted.call(`/api/captures/${id}/ack`, "POST")).body.status).toBe("saved");
  expect((await restarted.call(`/api/captures/${id}/ack`, "POST")).body.status).toBe("saved");
  expect((await restarted.call(`/api/captures/${id}`)).body.document).toBeUndefined();
  expect(await readFile(join(server.folder, `${id}.json`), "utf8")).not.toContain("synthetic result");
});

it("bounds concurrent work, cancels the runner and expires results", async () => {
  let current = Date.now();
  let aborted = 0;
  const { call } = await serve(
    {
      run: async (_url, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted++;
              reject(new Error("cancelled"));
            },
            { once: true },
          );
        }),
    },
    undefined,
    () => current,
  );
  const id = randomUUID();
  await call("/api/captures", "POST", { id, url: URL });
  await call("/api/captures", "POST", { id: randomUUID(), url: URL });
  expect((await call("/api/captures", "POST", { id: randomUUID(), url: URL })).status).toBe(429);
  expect((await call(`/api/captures/${id}/ack`, "POST")).status).toBe(409);
  expect((await call(`/api/captures/${id}`, "DELETE")).body.status).toBe("cancelled");
  expect(aborted).toBe(1);
  current += 16 * 60_000;
  expect((await call(`/api/captures/${id}`)).status).toBe(410);
  expect(aborted).toBe(2);
});

it("keeps cancellation final when a completed result is still being written", async () => {
  const { call, folder, server } = await serve({ run: async () => PAGE });
  const id = randomUUID();
  let entered = () => {};
  let release = () => {};
  const writingReady = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const allowReadyWrite = new Promise<void>((resolve) => {
    release = resolve;
  });
  const originalWrite = fs.writeFile;
  let cancelledWriteStarted = false;
  fs.writeFile = async (path, data, options) => {
    if (typeof data === "string") {
      const job = JSON.parse(data) as { id?: string; status?: string };
      if (job.id === id && job.status === "ready") {
        entered();
        await allowReadyWrite;
      }
      if (job.id === id && job.status === "cancelled") cancelledWriteStarted = true;
    }
    return originalWrite(path, data, options);
  };
  syncBuiltinESMExports();
  try {
    expect((await call("/api/captures", "POST", { id, url: URL })).status).toBe(202);
    await writingReady;
    const receivedDelete = new Promise<void>((resolve) => {
      server.once("request", () => resolve());
    });
    const cancellation = call(`/api/captures/${id}`, "DELETE");
    await receivedDelete;
    // Let the handler reach its persistence operation while the ready write is held.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cancelledWriteStarted).toBe(false);
    release();
    expect((await cancellation).body.status).toBe("cancelled");
    const result = await call(`/api/captures/${id}`);
    expect(result.body.status).toBe("cancelled");
    expect(result.body.document).toBeUndefined();
    const persisted = JSON.parse(await readFile(join(folder, `${id}.json`), "utf8"));
    expect(persisted.status).toBe("cancelled");
    expect(persisted.document).toBeUndefined();
  } finally {
    release();
    fs.writeFile = originalWrite;
    syncBuiltinESMExports();
  }
});

it("frees result capacity when captures are discarded or acknowledged", async () => {
  const { call } = await serve({ run: async () => PAGE });
  const ids = Array.from({ length: 20 }, () => randomUUID());
  for (const id of ids) {
    expect((await call("/api/captures", "POST", { id, url: URL })).status).toBe(202);
    expect((await completed(call, id)).body.status).toBe("ready");
  }
  const nextId = randomUUID();
  expect((await call("/api/captures", "POST", { id: nextId, url: URL })).status).toBe(429);
  expect((await call(`/api/captures/${ids[0]}`, "DELETE")).body.status).toBe("cancelled");
  expect((await call("/api/captures", "POST", { id: nextId, url: URL })).status).toBe(202);
  expect((await completed(call, nextId)).body.status).toBe("ready");
  expect((await call(`/api/captures/${ids[1]}/ack`, "POST")).body.status).toBe("saved");
  expect((await call("/api/captures", "POST", { id: randomUUID(), url: URL })).status).toBe(202);
});
