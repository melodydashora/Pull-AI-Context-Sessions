import { createHash, randomUUID } from "node:crypto";
import {
  emptyVault,
  exportDocument,
  importDocument,
  readDocument,
  type Vault,
  webGenerator,
} from "@sessionvault/core";
import type { Pool, PoolClient } from "pg";
import type { SecureConfiguration } from "./secure-config.ts";

export class SecureError extends Error {
  status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.status = status;
  }
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function parseVault(document: unknown): Vault {
  if (!readDocument(document).ok) throw new SecureError("invalid_document");
  const imported = importDocument(emptyVault(), document, { now: new Date(), newId: randomUUID });
  if (!imported.ok) throw new SecureError("invalid_document");
  return imported.vault;
}
export function wireVault(vault: Vault) {
  const result = exportDocument(
    vault,
    { kind: "vault" },
    { now: new Date(), generator: webGenerator("0.1.0") },
    { includeBytes: true },
  );
  if (!result.ok) throw new SecureError("vault_export_failed", 422);
  return result.doc;
}
export class SecureStore {
  pool: Pool;
  config: SecureConfiguration;
  constructor(pool: Pool, config: SecureConfiguration) {
    this.pool = pool;
    this.config = config;
  }
  seal(owner: string, record: string, field: string, value: unknown) {
    return this.config.cipher.encrypt(Buffer.from(JSON.stringify(value)), { owner, record, field });
  }
  open(
    owner: string,
    record: string,
    field: string,
    value: Parameters<SecureConfiguration["cipher"]["decrypt"]>[0],
  ) {
    return JSON.parse(this.config.cipher.decrypt(value, { owner, record, field }).toString("utf8"));
  }
  async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const value = await operation(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async lock(client: PoolClient, owner: string) {
    await client.query("INSERT INTO sv_vaults(owner) VALUES($1) ON CONFLICT DO NOTHING", [owner]);
    return (await client.query("SELECT revision FROM sv_vaults WHERE owner=$1 FOR UPDATE", [owner])).rows[0]
      .revision as number;
  }
  async load(client: PoolClient, owner: string) {
    const rows = (await client.query("SELECT id,payload FROM sv_records WHERE owner=$1", [owner])).rows;
    if (!rows.length) return wireVault(emptyVault());
    const records = new Map<string, any>(
      rows.map((row) => [row.id, this.open(owner, row.id, "payload", row.payload)]),
    );
    const header = records.get("header");
    if (!header) throw new SecureError("vault_content_unreadable", 503);
    return {
      ...header,
      projects: header.projects.map((id: string) => records.get(`project:${id}`)),
      sessions: header.sessions.map((id: string) => {
        const session = records.get(`session:${id}`);
        return { ...session, messages: session.messages.map((mid: string) => records.get(`message:${mid}`)) };
      }),
    };
  }
  async write(client: PoolClient, owner: string, document: any) {
    parseVault(document);
    if (Buffer.byteLength(JSON.stringify(document)) > 32 * 1024 * 1024)
      throw new SecureError("vault_quota", 413);
    const records: [string, unknown][] = [];
    records.push([
      "header",
      {
        ...document,
        projects: document.projects.map((p: any) => p.id),
        sessions: document.sessions.map((s: any) => s.id),
      },
    ]);
    for (const project of document.projects) records.push([`project:${project.id}`, project]);
    for (const session of document.sessions) {
      records.push([
        `session:${session.id}`,
        { ...session, messages: session.messages.map((m: any) => m.id) },
      ]);
      for (const message of session.messages) records.push([`message:${message.id}`, message]);
    }
    await client.query("DELETE FROM sv_records WHERE owner=$1", [owner]);
    for (const [id, value] of records)
      await client.query("INSERT INTO sv_records(owner,id,payload) VALUES($1,$2,$3)", [
        owner,
        id,
        this.seal(owner, id, "payload", value),
      ]);
    await client.query("UPDATE sv_vaults SET revision=revision+1 WHERE owner=$1", [owner]);
  }
  async snapshot(owner: string) {
    return this.transaction(async (client) => {
      const revision = await this.lock(client, owner);
      return { document: await this.load(client, owner), revision, userId: owner };
    });
  }
  async mutate(owner: string, input: any, transform: (document: any) => any) {
    if (input.userId !== owner) throw new SecureError("account_mismatch", 409);
    if (
      !Number.isSafeInteger(input.revision) ||
      input.revision < 0 ||
      typeof input.mutationId !== "string" ||
      !UUID.test(input.mutationId)
    )
      throw new SecureError("invalid_mutation");
    // A keyed content digest avoids plaintext fingerprints of sensitive submitted data.
    const { createHmac } = await import("node:crypto");
    const digest = createHmac("sha256", this.config.secret).update(JSON.stringify(input)).digest("hex");
    return this.transaction(async (client) => {
      const revision = await this.lock(client, owner);
      const receipt = (
        await client.query("SELECT digest FROM sv_receipts WHERE owner=$1 AND id=$2", [
          owner,
          input.mutationId,
        ])
      ).rows[0];
      if (receipt && receipt.digest !== digest) throw new SecureError("mutation_conflict", 409);
      if (!receipt) {
        if (revision !== input.revision) throw new SecureError("revision_conflict", 409);
        const count = await client.query("SELECT count(*)::int AS count FROM sv_receipts WHERE owner=$1", [
          owner,
        ]);
        if (count.rows[0].count >= 100000) throw new SecureError("receipt_quota", 429);
        await this.write(client, owner, transform(await this.load(client, owner)));
        await client.query("INSERT INTO sv_receipts(owner,id,digest,revision) VALUES($1,$2,$3,$4)", [
          owner,
          input.mutationId,
          digest,
          revision + 1,
        ]);
      }
      return {
        document: await this.load(client, owner),
        revision: revision + (receipt ? 0 : 1),
        userId: owner,
      };
    });
  }
}
export function attachFile(document: any, sessionId: string, input: any) {
  if (
    typeof input.filename !== "string" ||
    !input.filename.trim() ||
    input.filename.length > 180 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: File names must exclude control characters.
    /[/\\\x00-\x1f]/.test(input.filename) ||
    typeof input.base64 !== "string" ||
    input.base64.length > 8 * 1024 * 1024 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.base64)
  )
    throw new SecureError("invalid_file");
  const bytes = Buffer.from(input.base64, "base64");
  if (!bytes.length) throw new SecureError("empty_file");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const session = document.sessions.find((s: any) => s.id === sessionId);
  if (!session) throw new SecureError("not_found", 404);
  if (!session.attachments.some((a: any) => a.kind === "file" && a.sha256 === sha256))
    session.attachments.push({
      kind: "file",
      sha256,
      media_type: "application/octet-stream",
      byte_length: bytes.length,
      filename: input.filename,
      created_at: new Date().toISOString(),
      data_base64: input.base64,
    });
  session.updated_at = new Date().toISOString();
  return document;
}
