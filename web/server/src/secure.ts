import type { IncomingMessage, ServerResponse } from "node:http";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { Pool } from "pg";
import type { CaptureService } from "./capture.ts";
import { makeAuth, secureConfiguration } from "./secure-config.ts";
import { SecureJobs } from "./secure-jobs.ts";
import { attachFile, SecureError, SecureStore, UUID } from "./secure-store.ts";

function reply(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}
async function body(req: IncomingMessage) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new SecureError("json_required", 415);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 34 * 1024 * 1024) throw new SecureError("request_too_large", 413);
    chunks.push(Buffer.from(chunk));
  }
  try {
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
    return result;
  } catch {
    throw new SecureError("invalid_json");
  }
}
export function configuredSecure(env: NodeJS.ProcessEnv, development: boolean): CaptureService {
  // Configuration is mandatory for entrypoints. Tests may omit the optional service entirely.
  const config = secureConfiguration(env, development);
  const pool = new Pool({
    connectionString: config.database,
    max: 8,
    connectionTimeoutMillis: 10000,
    statement_timeout: 30000,
  });
  pool.on("error", () => {}); // Connection diagnostics can contain credentials.
  const auth = makeAuth(pool, config);
  const authHandler = toNodeHandler(auth);
  const store = new SecureStore(pool, config);
  const jobs = new SecureJobs(store);
  return {
    async handle(req, res, path) {
      res.setHeader("Cache-Control", "no-store");
      try {
        if (path === "/api/secure/config" && req.method === "GET") {
          reply(res, 200, { configured: true });
          return;
        }
        const modifying = !["GET", "HEAD"].includes(req.method || "");
        if (
          req.headers["sec-fetch-site"] === "cross-site" ||
          (req.headers.origin !== undefined && req.headers.origin !== config.origin) ||
          (modifying &&
            (req.headers.origin !== config.origin || req.headers["x-sessionvault-request"] !== "1"))
        )
          throw new SecureError("same_origin_required", 403);
        if (path.startsWith("/api/auth/")) {
          // Better Auth owns password/session handling and its DB-backed rate limiter.
          if (Number(req.headers["content-length"] || 0) > 16384)
            throw new SecureError("request_too_large", 413);
          await authHandler(req, res);
          return;
        }
        const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
        if (!session) throw new SecureError("sign_in_required", 401);
        const owner = session.user.id;
        const rate = await pool.query(
          `INSERT INTO sv_limits(owner,count) VALUES($1,1)
          ON CONFLICT(owner) DO UPDATE SET count=CASE WHEN sv_limits."window"<now()-interval '1 minute' THEN 1 ELSE sv_limits.count+1 END,
          "window"=CASE WHEN sv_limits."window"<now()-interval '1 minute' THEN now() ELSE sv_limits."window" END RETURNING count`,
          [owner],
        );
        if (rate.rows[0].count > 120) throw new SecureError("rate_limited", 429);
        if (path === "/api/secure/vault" && req.method === "GET") {
          reply(res, 200, await store.snapshot(owner));
          return;
        }
        if (path === "/api/secure/vault" && req.method === "PUT") {
          const input = await body(req);
          reply(res, 200, await store.mutate(owner, input, () => input.document));
          return;
        }
        if (path === "/api/secure/jobs") {
          if (req.method === "GET") {
            reply(res, 200, { jobs: await jobs.list(owner) });
            return;
          }
          if (req.method === "POST") {
            reply(res, 202, await jobs.create(owner, await body(req)));
            return;
          }
        }
        const file = /^\/api\/secure\/sessions\/([^/]+)\/files$/.exec(path);
        if (file?.[1] && UUID.test(file[1]) && req.method === "POST") {
          const input = await body(req);
          const id = file[1];
          reply(res, 200, await store.mutate(owner, input, (doc) => attachFile(doc, id, input)));
          return;
        }
        const job = /^\/api\/secure\/jobs\/([^/]+)\/(retry|cancel|download)$/.exec(path);
        if (job?.[1] && UUID.test(job[1])) {
          const id = job[1];
          const action = job[2]!;
          if (action === "download" && req.method === "GET") {
            const result = await jobs.download(owner, id);
            const filename = result.filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 150) || "export";
            const bytes = Buffer.from(result.base64, "base64");
            res.writeHead(200, {
              "Content-Type": result.mediaType,
              "Content-Disposition": `attachment; filename="${filename}"`,
              "Content-Length": bytes.length,
              "Cache-Control": "no-store",
            });
            res.end(bytes);
            return;
          }
          if (action !== "download" && req.method === "POST") {
            await body(req);
            reply(res, 200, await jobs.action(owner, id, action));
            return;
          }
        }
        throw new SecureError("not_found", 404);
      } catch (error) {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        const known = error instanceof SecureError;
        reply(res, known ? error.status : 503, {
          error: {
            code: known ? error.message : "secure_storage_unavailable",
            message: known
              ? error.message.replaceAll("_", " ")
              : "Secure storage is unavailable. Your changes were not confirmed. Retry without discarding your input.",
          },
        });
      }
    },
    close() {
      jobs.close();
      void pool.end();
    },
  };
}
