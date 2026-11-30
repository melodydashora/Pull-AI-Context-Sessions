import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import { makeAuth, secureConfiguration } from "./secure-config.ts";
import { secureSchema } from "./secure-schema.ts";

// Only explicit owner invocation; no startup/build/deployment imports.
async function main() {
  const command = process.argv[2];
  if (command !== "schema" && command !== "invite") throw new Error("usage");
  if (
    command === "schema" &&
    (process.env.REPLIT_DEPLOYMENT === "1" ||
      process.env.NODE_ENV === "production" ||
      process.env.VAULT_DEV_SCHEMA !== "1")
  )
    throw new Error("development_schema_only");
  const config = secureConfiguration(
    process.env,
    process.env.REPLIT_DEPLOYMENT !== "1" && process.env.NODE_ENV !== "production",
  );
  const pool = new Pool({ connectionString: config.database });
  try {
    if (command === "schema") {
      const auth = makeAuth(pool, config);
      await (await getMigrations(auth.options)).runMigrations();
      await pool.query(secureSchema);
      process.stdout.write("Development schema applied.\n");
    } else {
      const output = process.argv[3];
      if (!output) throw new Error("invite_output_file_required");
      const code = randomBytes(32).toString("base64url");
      await writeFile(output, `${code}\n`, { mode: 0o600, flag: "wx" });
      await pool.query("INSERT INTO sv_invites(hash,expires_at) VALUES($1,now()+interval '24 hours')", [
        createHash("sha256").update(code).digest("hex"),
      ]);
      process.stdout.write("Invitation written to the private output file; expires in 24 hours.\n");
    }
  } finally {
    await pool.end();
  }
}
if (import.meta.main)
  main().catch(() => {
    process.stderr.write("Secure administration failed. Check configuration and command arguments.\n");
    process.exitCode = 1;
  });
