# Secure vault implementation

SessionVault has two web builds. Run the commands below from `web/` with Node 24 and dependencies installed via `npm ci`.

- `npm run build:browser` produces a static app in `app/dist/`. Serve this directory over HTTPS. It keeps sessions and handoffs in IndexedDB for the current origin and browser profile. Export vault downloads a portable backup. File and paste imports work locally.
- `npm run build` produces the client for the Node server. With PostgreSQL, authentication and encryption configured, `npm start` serves the account-based vault. Server-managed capture and export jobs use this build.
- In either build, open **Continuity Table** to save decisions, unfinished work and next steps. Each handoff belongs to a session and can link to a particular turn. Session context packs include those handoffs. A vault backup preserves their editable fields.

## Imports and storage

- Native Claude Code `.jsonl` file imports preserve each supplied source record,
  message order, code whitespace, tool blocks, task identifiers and relationships.
  Unknown record types are retained as inert source data. Malformed lines reject
  the whole file instead of silently creating a partial transcript.
  The app enables this through record-preserving imports. Legacy core callers
  without `preserveRecords` keep their original extension-routing behavior.
- This adapter is not a parser for the private Claude Code web-session network
  JSON. Referenced external task logs and files must be supplied separately;
  a reference does not prove the file's content was captured.
- A tested AES-256-GCM content codec binds ciphertext to an owner, record and
  field, uses fresh nonces, and supports versioned keys. The account server uses the codec for stored vault content. Downloaded exports contain readable data.

## Required configuration before persistent encrypted storage

Supply `VAULT_DEV_DATA_KEY_V1` through Replit Secrets as a cryptographically random
32-byte key encoded as 64 hexadecimal characters. Never use a password, a
provider API key, or `SESSION_SECRET` as the encryption key. Do not place the key
in source, chat, logs, or a committed file. Development and production must use
different key values. Production will require the separate `VAULT_DATA_KEY_V1`;
it must never fall back to the development key.

Keep old key versions available while records still use them. Losing a required
key makes the corresponding content unreadable. Changing a key's value is not
rotation: rotation requires a new version and retaining the previous version
until its content has been re-encrypted.

The account build requires `DATABASE_URL`, `SESSION_SECRET` (at least 32 characters), `VAULT_ORIGIN` (the exact HTTPS origin in production), and the active production data key. Prepare the authentication and vault schema before enabling sign-in. A user can explicitly import a browser vault after signing in.

Run `npm run check` for lint, type checking and unit tests. Run `npm run build` and `python3 app/browser-check.py` for the browser journeys. Publishing preparation checks configuration names. Production credentials, invitation and terms handling, and deployment of the account service require separate verification.
