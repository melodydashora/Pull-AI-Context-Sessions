import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { TERMS_VERSION } from "../../core/src/terms-version.ts";
import { createApp } from "./app.ts";
import { publicCaptureRunner } from "./capture.ts";
import { configuredSecure } from "./secure.ts";
import { listen } from "./start.ts";

// initdb requires a non-root account. Other environments can run the rest of the suite.
const canStartPostgres =
  process.platform !== "win32" &&
  process.getuid?.() !== 0 &&
  ["initdb", "pg_ctl"].every((binary) => spawnSync(binary, ["--version"]).status === 0);

it.skipIf(!canStartPostgres)(
  "migrates existing accounts and accepts terms and an invitation atomically on signup",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "sv-pg-"));
    const data = join(directory, "data");
    const invitePath = join(directory, "invite");
    const admin = fileURLToPath(new URL("./secure-admin.ts", import.meta.url));
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: directory,
      LANG: "C",
      DATABASE_URL: `postgresql://tester@localhost/postgres?host=${encodeURIComponent(directory)}`,
      VAULT_ORIGIN: "https://vault.example",
      VAULT_DEV_SCHEMA: "1",
      VAULT_DEV_DATA_KEY_V1: randomBytes(32).toString("hex"),
      SESSION_SECRET: randomBytes(32).toString("hex"),
    };
    const run = (command: string, args: string[]) => execFileSync(command, args, { env, timeout: 20000 });
    let started = false;
    try {
      run("initdb", ["-D", data, "-U", "tester", "-A", "trust", "--no-locale"]);
      const socketDirectory = directory.replaceAll("'", "''");
      appendFileSync(
        join(data, "postgresql.conf"),
        `\nlisten_addresses=''\nunix_socket_directories='${socketDirectory}'\n`,
      );
      run("pg_ctl", ["-D", data, "-l", join(directory, "postgres.log"), "start", "-w"]);
      started = true;
      run(process.execPath, [admin, "schema"]);
      run(process.execPath, [admin, "invite", invitePath]);
      const server = createApp({
        staticDir: join(directory, "public"),
        version: "test",
        build: "test",
        secure: configuredSecure(env, true),
      });
      const audit = new Pool({ connectionString: env.DATABASE_URL });
      try {
        // Simulate the previous user table, migrate it, and keep the historical account's status unknown.
        await audit.query(
          'ALTER TABLE "user" DROP COLUMN "termsAcceptedAt", DROP COLUMN "termsAcceptedVersion"',
        );
        await audit.query(
          `INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('historical','Historical','historical@example.test',false,now(),now())`,
        );
        run(process.execPath, [admin, "schema"]);
        expect(
          (
            await audit.query(
              `SELECT "termsAcceptedVersion", "termsAcceptedAt" FROM "user" WHERE id='historical'`,
            )
          ).rows[0],
        ).toEqual({ termsAcceptedVersion: null, termsAcceptedAt: null });
        const port = await listen(server, { host: "127.0.0.1", port: 0 });
        const origin = `http://127.0.0.1:${port}`;
        const inviteCode = readFileSync(invitePath, "utf8").trim();
        const signupBody = {
          name: "Tester",
          email: "test@example.test",
          password: randomBytes(24).toString("hex"),
          inviteCode,
          acceptedTerms: true,
          termsVersion: TERMS_VERSION,
        };
        const register = (changes: Record<string, unknown> = {}) =>
          fetch(`${origin}/api/auth/sign-up/email`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: env.VAULT_ORIGIN,
              "X-SessionVault-Request": "1",
            },
            body: JSON.stringify({ ...signupBody, ...changes }),
          });
        const usedAt = async (code: string) =>
          (
            await audit.query("SELECT used_at FROM sv_invites WHERE hash=$1", [
              createHash("sha256").update(code).digest("hex"),
            ])
          ).rows[0].used_at;
        for (const invalid of [
          { acceptedTerms: false },
          { acceptedTerms: undefined },
          { termsVersion: "obsolete" },
          { password: "short" },
        ]) {
          // Each independent signup scenario starts in a fresh request window.
          await audit.query('TRUNCATE "rateLimit"');
          expect((await register(invalid)).status).toBe(400);
        }
        expect(await usedAt(inviteCode)).toBeNull();

        // Force a failure after a new user was inserted, while linking its credential.
        await audit.query('TRUNCATE "rateLimit"');
        await audit.query("ALTER TABLE account ADD CONSTRAINT test_block_credentials CHECK (false)");
        expect((await register()).status).toBe(500);
        expect(await usedAt(inviteCode)).toBeNull();
        expect((await audit.query('SELECT id FROM "user" WHERE email=$1', [signupBody.email])).rowCount).toBe(
          0,
        );
        await audit.query("ALTER TABLE account DROP CONSTRAINT test_block_credentials");
        const signup = await register();
        expect(signup.status).toBe(200);
        const acceptance = (
          await audit.query('SELECT "termsAcceptedVersion", "termsAcceptedAt" FROM "user" WHERE email=$1', [
            signupBody.email,
          ])
        ).rows[0];
        expect(acceptance.termsAcceptedVersion).toBe(TERMS_VERSION);
        expect(acceptance.termsAcceptedAt).toEqual(await usedAt(inviteCode));
        expect(acceptance.termsAcceptedAt).toBeInstanceOf(Date);
        const headers = {
          "Content-Type": "application/json",
          Origin: env.VAULT_ORIGIN,
          "X-SessionVault-Request": "1",
        };
        const login = await fetch(`${origin}/api/auth/sign-in/email`, {
          method: "POST",
          headers,
          body: JSON.stringify({ email: signupBody.email, password: signupBody.password }),
        });
        expect(login.status).toBe(200);
        const { user } = (await login.json()) as { user: { id: string } };
        const cookie = login.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
        // The first request inserts a rate-limit row; the second exercises its update.
        for (let request = 0; request < 2; request += 1) {
          const response = await fetch(`${origin}/api/secure/vault`, { headers: { Cookie: cookie } });
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ revision: 0, document: { sessions: [] } });
        }
        const captureUrl = "https://chatgpt.com/share/synthetic-example";
        const runner = vi.spyOn(publicCaptureRunner, "run").mockResolvedValue({
          source_url: captureUrl,
          provider: "chatgpt",
          title: "Synthetic saved chat",
          turns: [{ id: "1", role: "user", segments: [{ type: "text", text: "Synthetic message" }] }],
          source_records: [],
          partial: false,
          warnings: [],
        });
        try {
          const createJob = (userId?: string) =>
            fetch(`${origin}/api/secure/jobs`, {
              method: "POST",
              headers: { ...headers, Cookie: cookie },
              body: JSON.stringify({ type: "capture", id: randomUUID(), url: captureUrl, userId }),
            });
          for (const expectedOwner of [undefined, "historical"]) {
            const rejected = await createJob(expectedOwner);
            expect(rejected.status).toBe(409);
            expect(await rejected.json()).toMatchObject({ error: { code: "account_mismatch" } });
          }
          expect((await audit.query("SELECT id FROM sv_jobs")).rowCount).toBe(0);
          expect(runner).toHaveBeenCalledTimes(0);
          expect((await createJob(user.id)).status).toBe(202);
          const saved = async () => {
            const response = await fetch(`${origin}/api/secure/vault`, { headers: { Cookie: cookie } });
            expect(response.status).toBe(200);
            return response.json();
          };
          await expect.poll(saved, { timeout: 10000 }).toMatchObject({
            userId: user.id,
            document: { sessions: [{ title: "Synthetic saved chat" }] },
          });
          expect(runner).toHaveBeenCalledTimes(1);
          await audit.query("UPDATE sv_jobs SET expires_at=now()-interval '1 minute'");
          await expect
            .poll(async () => (await audit.query("SELECT id FROM sv_jobs")).rowCount, { timeout: 10000 })
            .toBe(0);
          expect(await saved()).toMatchObject({
            document: { sessions: [{ title: "Synthetic saved chat" }] },
          });
        } finally {
          runner.mockRestore();
        }
        await audit.query('TRUNCATE "rateLimit"');
        const anotherInvite = join(directory, "second-invite");
        run(process.execPath, [admin, "invite", anotherInvite]);
        const newCode = readFileSync(anotherInvite, "utf8").trim();
        expect((await register({ inviteCode: newCode })).status).toBe(422);
        expect(await usedAt(newCode)).toBeNull();
        const contenders = await Promise.all(
          ["one", "two"].map((name) => register({ email: `${name}@example.test`, inviteCode: newCode })),
        );
        expect(contenders.map((response) => response.status).sort()).toEqual([200, 403]);
        expect(await usedAt(newCode)).toBeInstanceOf(Date);
        expect((await audit.query('SELECT id FROM "user"')).rowCount).toBe(3);
      } finally {
        await audit.end();
        await new Promise<void>((done) => server.close(() => done()));
      }
    } finally {
      try {
        if (started) run("pg_ctl", ["-D", data, "-m", "fast", "stop", "-w"]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  },
  60000,
);
