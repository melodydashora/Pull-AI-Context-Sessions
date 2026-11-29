// Development source of truth. Production schema is applied by Replit Publish, never startup.
export const secureSchema = `
CREATE TABLE IF NOT EXISTS sv_invites (
 hash text PRIMARY KEY, expires_at timestamptz NOT NULL, used_at timestamptz);
CREATE TABLE IF NOT EXISTS sv_vaults (
 owner text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
 revision integer NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sv_records (
 owner text NOT NULL REFERENCES sv_vaults(owner) ON DELETE CASCADE,
 id text NOT NULL, payload jsonb NOT NULL, PRIMARY KEY(owner,id));
CREATE TABLE IF NOT EXISTS sv_receipts (
 owner text NOT NULL REFERENCES sv_vaults(owner) ON DELETE CASCADE,
 id uuid NOT NULL, digest text NOT NULL, revision integer NOT NULL,
 PRIMARY KEY(owner,id));
CREATE TABLE IF NOT EXISTS sv_jobs (
 owner text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 id uuid NOT NULL, type text NOT NULL CHECK(type IN ('capture','export')),
 status text NOT NULL CHECK(status IN ('queued','running','ready','failed','cancelled')),
 payload jsonb NOT NULL, result jsonb, error jsonb,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
 lease uuid, lease_until timestamptz, attempts integer NOT NULL DEFAULT 0,
 PRIMARY KEY(owner,id));
CREATE INDEX IF NOT EXISTS sv_jobs_claim ON sv_jobs(status,created_at);
CREATE TABLE IF NOT EXISTS sv_limits (
 owner text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
 "window" timestamptz NOT NULL DEFAULT now(), count integer NOT NULL DEFAULT 0);
`;
