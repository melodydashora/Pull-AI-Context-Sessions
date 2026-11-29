import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createApp } from "./app.ts";
import { configuredSecure } from "./secure.ts";
import { listen } from "./start.ts";

// initdb requires a non-root account. Other environments can run the rest of the suite.
const canStartPostgres =
  process.platform !== "win32" &&
  process.getuid?.() !== 0 &&
  ["initdb", "pg_ctl"].every((binary) => spawnSync(binary, ["--version"]).status === 0);

it.skipIf(!canStartPostgres)(
  "initializes a fresh vault and serves repeated authenticated reads",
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
      try {
        const port = await listen(server, { host: "127.0.0.1", port: 0 });
        const origin = `http://127.0.0.1:${port}`;
        const signup = await fetch(`${origin}/api/auth/sign-up/email`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: env.VAULT_ORIGIN,
            "X-SessionVault-Request": "1",
          },
          body: JSON.stringify({
            name: "Tester",
            email: "test@example.test",
            password: randomBytes(24).toString("hex"),
            inviteCode: readFileSync(invitePath, "utf8").trim(),
            termsVersion: "0.2",
          }),
        });
        expect(signup.status).toBe(200);
        const cookie = signup.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
        // The first request inserts a rate-limit row; the second exercises its update.
        for (let request = 0; request < 2; request += 1) {
          const response = await fetch(`${origin}/api/secure/vault`, { headers: { Cookie: cookie } });
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ revision: 0, document: { sessions: [] } });
        }
      } finally {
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
