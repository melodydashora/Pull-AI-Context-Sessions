import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import type { Pool } from "pg";
import { createVaultCipher } from "./vault-crypto.ts";

export function secureConfiguration(env: NodeJS.ProcessEnv, development: boolean) {
  const dev = development && env.REPLIT_DEPLOYMENT !== "1";
  const origin = env.VAULT_ORIGIN || (dev && env.REPLIT_DEV_DOMAIN ? `https://${env.REPLIT_DEV_DOMAIN}` : "");
  const prefix = dev ? "VAULT_DEV_DATA_KEY_V" : "VAULT_DATA_KEY_V";
  const active = Number(env.VAULT_KEY_VERSION || "1");
  if (
    !env.DATABASE_URL ||
    !env.SESSION_SECRET ||
    env.SESSION_SECRET.length < 32 ||
    !origin ||
    !Number.isSafeInteger(active) ||
    active < 1
  )
    throw new Error("secure_configuration_required");
  const url = new URL(origin);
  if (url.origin !== origin || (url.protocol !== "https:" && !(dev && url.hostname === "localhost")))
    throw new Error("secure_origin_invalid");
  const keys = new Map<number, Uint8Array>();
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))) {
      if (!value || !/^[0-9a-f]{64}$/i.test(value)) throw new Error("vault_key_invalid");
      keys.set(Number(name.slice(prefix.length)), Buffer.from(value, "hex"));
    }
  }
  return {
    origin,
    secret: env.SESSION_SECRET,
    database: env.DATABASE_URL,
    cipher: createVaultCipher(keys, active),
  };
}

export type SecureConfiguration = ReturnType<typeof secureConfiguration>;
export function makeAuth(pool: Pool, config: SecureConfiguration) {
  return betterAuth({
    database: pool,
    baseURL: config.origin,
    secret: config.secret,
    trustedOrigins: [config.origin],
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128 },
    advanced: {
      useSecureCookies: config.origin.startsWith("https:"),
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" },
    },
    session: { expiresIn: 60 * 60 * 24 * 7, cookieCache: { enabled: false } },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 30,
      customRules: { "/sign-in/email": { window: 60, max: 5 }, "/sign-up/email": { window: 60, max: 3 } },
    },
    logger: { disabled: true },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email") return;
        const code = ctx.body?.inviteCode;
        if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code))
          throw new APIError("FORBIDDEN", { message: "A valid invitation is required." });
        const result = await pool.query(
          "UPDATE sv_invites SET used_at=now() WHERE hash=$1 AND used_at IS NULL AND expires_at>now() RETURNING hash",
          [createHash("sha256").update(code).digest("hex")],
        );
        if (!result.rowCount) throw new APIError("FORBIDDEN", { message: "A valid invitation is required." });
      }),
    },
  });
}
