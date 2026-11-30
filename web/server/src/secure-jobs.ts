import { randomUUID } from "node:crypto";
import { importDocument } from "@sessionvault/core";
import { type CaptureRunner, captureLink, publicCaptureRunner } from "./capture.ts";
import { captureDocument } from "./capture-document.ts";
import { parseVault, SecureError, type SecureStore, UUID, wireVault } from "./secure-store.ts";
import { buildSessionExport } from "./vault-exports.ts";

export class SecureJobs {
  store: SecureStore;
  runner: CaptureRunner;
  timer: ReturnType<typeof setInterval>;
  running = new Map<string, AbortController>();
  polling = false;
  closed = false;
  constructor(store: SecureStore, runner = publicCaptureRunner) {
    this.store = store;
    this.runner = runner;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, 1500);
    this.timer.unref();
  }
  async create(owner: string, input: any) {
    if (input.userId !== owner) throw new SecureError("account_mismatch", 409);
    if (typeof input.id !== "string" || !UUID.test(input.id)) throw new SecureError("invalid_job");
    let payload: Record<string, string>;
    if (input.type === "capture") {
      if (typeof input.url !== "string" || input.url.length > 2048) throw new SecureError("invalid_link");
      const kind = captureLink(input.url);
      if (kind !== "public")
        throw new SecureError(kind === "signed_in" ? "signed_in_required" : "unsupported_link", 422);
      payload = { url: input.url };
    } else if (
      input.type === "export" &&
      typeof input.sessionId === "string" &&
      UUID.test(input.sessionId) &&
      ["markdown", "json", "bundle"].includes(input.format)
    )
      payload = { sessionId: input.sessionId, format: input.format };
    else throw new SecureError("invalid_job");
    await this.store.transaction(async (client) => {
      await this.store.lock(client, owner);
      const existing = (
        await client.query("SELECT type,payload FROM sv_jobs WHERE owner=$1 AND id=$2", [owner, input.id])
      ).rows[0];
      if (existing) {
        if (
          existing.type !== input.type ||
          JSON.stringify(this.store.open(owner, input.id, "payload", existing.payload)) !==
            JSON.stringify(payload)
        )
          throw new SecureError("job_conflict", 409);
        return;
      }
      const count = (await client.query("SELECT count(*)::int AS count FROM sv_jobs WHERE owner=$1", [owner]))
        .rows[0].count;
      if (count >= 20) throw new SecureError("job_quota", 429);
      if (input.type === "export") {
        const vault = parseVault(await this.store.load(client, owner));
        if (!vault.sessions.some((s) => s.id === input.sessionId)) throw new SecureError("not_found", 404);
      }
      await client.query("INSERT INTO sv_jobs(owner,id,type,status,payload) VALUES($1,$2,$3,'queued',$4)", [
        owner,
        input.id,
        input.type,
        this.store.seal(owner, input.id, "payload", payload),
      ]);
    });
    return { id: input.id, status: "queued" };
  }
  async list(owner: string) {
    const rows = (
      await this.store.pool.query(
        "SELECT id,type,status,payload,error,created_at FROM sv_jobs WHERE owner=$1 AND expires_at>now() ORDER BY created_at DESC LIMIT 20",
        [owner],
      )
    ).rows;
    return rows.map((row) => {
      const payload = this.store.open(owner, row.id, "payload", row.payload);
      return {
        id: row.id,
        type: row.type,
        status: row.status,
        createdAt: row.created_at.toISOString(),
        ...(payload.sessionId ? { sessionId: payload.sessionId, format: payload.format } : {}),
        ...(row.error ? { error: this.store.open(owner, row.id, "error", row.error) } : {}),
      };
    });
  }
  async action(owner: string, id: string, action: string) {
    await this.store.transaction(async (client) => {
      const row = (
        await client.query(
          "SELECT status,attempts FROM sv_jobs WHERE owner=$1 AND id=$2 AND expires_at>now() FOR UPDATE",
          [owner, id],
        )
      ).rows[0];
      if (!row) throw new SecureError("not_found", 404);
      if (action === "cancel") {
        if (row.status === "ready") throw new SecureError("job_finished", 409);
        await client.query(
          "UPDATE sv_jobs SET status='cancelled',result=NULL,error=NULL,lease=NULL,lease_until=NULL WHERE owner=$1 AND id=$2",
          [owner, id],
        );
      } else {
        if (!["failed", "cancelled"].includes(row.status) || row.attempts >= 5)
          throw new SecureError("job_not_retryable", 409);
        await client.query(
          "UPDATE sv_jobs SET status='queued',error=NULL,lease=NULL,lease_until=NULL WHERE owner=$1 AND id=$2",
          [owner, id],
        );
      }
    });
    if (action === "cancel") this.running.get(`${owner}:${id}`)?.abort();
    return { id, status: action === "cancel" ? "cancelled" : "queued" };
  }
  async download(owner: string, id: string) {
    const row = (
      await this.store.pool.query(
        "SELECT result FROM sv_jobs WHERE owner=$1 AND id=$2 AND status='ready' AND type='export' AND expires_at>now()",
        [owner, id],
      )
    ).rows[0];
    if (!row?.result) throw new SecureError("download_unavailable", 404);
    return this.store.open(owner, id, "result", row.result) as {
      base64: string;
      filename: string;
      mediaType: string;
    };
  }
  async tick() {
    if (this.polling || this.closed) return;
    this.polling = true;
    try {
      await this.store.pool.query("DELETE FROM sv_jobs WHERE expires_at<=now()");
      // Expired claims become explicitly retryable, never silently marked successful.
      await this.store.pool.query(
        "UPDATE sv_jobs SET status='failed',lease=NULL,lease_until=NULL WHERE status='running' AND lease_until<now()",
      );
      while (this.running.size < 2 && !this.closed) {
        const lease = randomUUID();
        const row = await this.store.transaction(async (client) => {
          // Transaction-level lock bounds concurrency across all server processes, not just this one.
          await client.query("SELECT pg_advisory_xact_lock(73428619)");
          const active = (
            await client.query("SELECT count(*)::int AS count FROM sv_jobs WHERE status='running'")
          ).rows[0].count;
          if (active >= 2) return null;
          const job = (
            await client.query(
              "SELECT owner,id,type,payload FROM sv_jobs WHERE status='queued' AND expires_at>now() ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED",
            )
          ).rows[0];
          if (!job) return null;
          await client.query(
            "UPDATE sv_jobs SET status='running',lease=$3,lease_until=now()+interval '30 seconds',attempts=attempts+1 WHERE owner=$1 AND id=$2",
            [job.owner, job.id, lease],
          );
          return job;
        });
        if (!row) break;
        const controller = new AbortController();
        this.running.set(`${row.owner}:${row.id}`, controller);
        void this.execute(row, lease, controller);
      }
    } finally {
      this.polling = false;
    }
  }
  async execute(row: any, lease: string, controller: AbortController) {
    const { owner, id } = row;
    const deadline = setTimeout(() => controller.abort(), 120000);
    const heartbeat = setInterval(() => {
      void this.store.pool
        .query(
          "UPDATE sv_jobs SET lease_until=now()+interval '30 seconds' WHERE owner=$1 AND id=$2 AND lease=$3 AND status='running' AND expires_at>now()",
          [owner, id, lease],
        )
        .then((result) => {
          if (!result.rowCount) controller.abort();
        })
        .catch(() => controller.abort());
    }, 8000);
    try {
      const payload = this.store.open(owner, id, "payload", row.payload);
      let captured: unknown;
      let output: unknown = null;
      if (row.type === "capture") {
        captured = JSON.parse(captureDocument(await this.runner.run(payload.url, controller.signal)));
      } else {
        const snapshot = await this.store.snapshot(owner);
        const file = buildSessionExport(parseVault(snapshot.document), payload.sessionId, payload.format);
        if (file.bytes.length > 32 * 1024 * 1024) throw new SecureError("export_too_large");
        output = {
          base64: Buffer.from(file.bytes).toString("base64"),
          filename: file.filename,
          mediaType: file.mediaType,
        };
      }
      if (controller.signal.aborted) throw new SecureError("job_interrupted");
      await this.store.transaction(async (client) => {
        // Match the vault-before-job lock order used by creation.
        await this.store.lock(client, owner);
        const current = (
          await client.query(
            "SELECT status FROM sv_jobs WHERE owner=$1 AND id=$2 AND lease=$3 AND status='running' AND lease_until>now() AND expires_at>now() FOR UPDATE",
            [owner, id, lease],
          )
        ).rows[0];
        if (!current || controller.signal.aborted) return;
        if (row.type === "capture") {
          const merged = importDocument(parseVault(await this.store.load(client, owner)), captured, {
            now: new Date(),
            newId: randomUUID,
          });
          if (!merged.ok) throw new SecureError("capture_invalid");
          await this.store.write(client, owner, wireVault(merged.vault));
        }
        await client.query(
          "UPDATE sv_jobs SET status='ready',result=$4,error=NULL,lease=NULL,lease_until=NULL WHERE owner=$1 AND id=$2 AND lease=$3",
          [owner, id, lease, output === null ? null : this.store.seal(owner, id, "result", output)],
        );
      });
    } catch {
      await this.store.pool
        .query(
          "UPDATE sv_jobs SET status='failed',error=$4,lease=NULL,lease_until=NULL WHERE owner=$1 AND id=$2 AND lease=$3 AND status='running'",
          [
            owner,
            id,
            lease,
            this.store.seal(owner, id, "error", {
              code: "job_failed",
              message:
                "The job failed, was interrupted, or returned no usable content. Retry or import a transcript file.",
            }),
          ],
        )
        .catch(() => {});
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      this.running.delete(`${owner}:${id}`);
    }
  }
  close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const controller of this.running.values()) controller.abort();
  }
}
