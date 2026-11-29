import { useCallback, useEffect, useRef, useState } from "react";
import { VaultApp } from "./App.tsx";
import { VaultStorage } from "./components/VaultStorage.tsx";
import { useLocalVault } from "./local-vault.ts";
import { useOnlineVault } from "./online-vault.ts";
import { api, errorMessage, getIdentity, IDENTITY_LOST, type SecureUser } from "./secure-api.ts";
import { SecureContext } from "./secure-context.ts";
import { SecureJobs, useSecureJobs } from "./secure-jobs.tsx";
import { TERMS_VERSION, TermsText, termsText } from "./terms.tsx";

function LocalView({ leave }: { leave: () => void }) {
  const storage = useLocalVault();
  return (
    <VaultApp
      storage={storage}
      notice={
        <>
          <section className="vault-storage" aria-label="Storage mode">
            <strong>Legacy browser vault</strong>
            <p>
              This separate vault is stored unencrypted in this browser’s IndexedDB. It is not your online
              account. Imports here stay local. Signing out of the online account does not delete this older
              browser data.
            </p>
            <button className="button" type="button" onClick={leave}>
              Return to private online vault
            </button>
          </section>
          <VaultStorage storage={storage} />
        </>
      }
    />
  );
}
function OnlineView({
  user,
  signOut,
  legacy,
}: {
  user: SecureUser;
  signOut: () => Promise<void>;
  legacy: () => void;
}) {
  const storage = useOnlineVault(user.id);
  const jobs = useSecureJobs(user.id, storage.reload);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } catch (failure) {
      setMessage(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SecureContext value={{ storage, createJob: jobs.createJob }}>
      <VaultApp
        storage={storage}
        notice={
          <section className="vault-storage secure-stack" aria-label="Online vault storage">
            <strong>Private online vault</strong>
            <p>{user.email}</p>
            <p role="status">
              {storage.loading
                ? "Opening your online vault…"
                : storage.saving
                  ? "Saving to your online vault…"
                  : storage.error
                    ? "Your online vault needs attention."
                    : "Online vault open."}
            </p>
            {storage.error ? (
              <div role="alert">
                <p>{storage.error}</p>
                <button className="button" type="button" disabled={storage.saving} onClick={storage.retry}>
                  Retry
                </button>
              </div>
            ) : null}
            {storage.unsaved ? (
              <div className="secure-stack">
                <p>
                  Unsaved input is held only in this tab for this account. Download it before leaving or
                  signing out.
                </p>
                <div className="button-row">
                  <button className="button" type="button" onClick={storage.downloadUnsaved}>
                    Download unsaved input
                  </button>
                  <button
                    className="button"
                    type="button"
                    disabled={storage.saving}
                    onClick={storage.dismissUnsaved}
                  >
                    Dismiss unsaved input
                  </button>
                </div>
              </div>
            ) : null}
            <details>
              <summary>
                Account, transfers and jobs · {jobs.jobs.filter((job) => job.status === "ready").length} ready
                {jobs.jobs.some((job) => job.status === "failed") ? " · failed jobs need attention" : ""}
              </summary>
              <div className="secure-stack">
                <p>
                  Encrypted at rest on the server, decrypted while you use it. This mode keeps no new
                  plaintext browser cache. This is not end-to-end encryption.
                </p>
                <div className="button-row">
                  <button
                    className="button"
                    type="button"
                    disabled={busy || storage.loading || storage.saving || storage.unsaved !== null}
                    onClick={() => {
                      if (
                        !window.confirm(
                          "Copy this browser’s existing vault into this online account? The original IndexedDB vault will not be deleted. Repeating this import preserves existing records.",
                        )
                      )
                        return;
                      void perform(async () => {
                        const report = await storage.importBrowser();
                        if (report.kind !== "vault" && report.kind !== "sessions")
                          throw new Error(
                            "The browser vault was not imported. Its original data is unchanged.",
                          );
                        setMessage(
                          "Browser vault imported and confirmed by the server. The original browser vault is unchanged.",
                        );
                      });
                    }}
                  >
                    Import existing browser vault
                  </button>
                  <button
                    className="button"
                    type="button"
                    disabled={busy || storage.loading || storage.saving}
                    onClick={() => void storage.backup()}
                  >
                    Download decrypted vault
                  </button>
                  <button
                    className="button"
                    type="button"
                    disabled={busy || storage.saving}
                    onClick={() => {
                      if (
                        storage.unsaved &&
                        !window.confirm(
                          "Leaving clears unsaved online input from memory. Download it first. Leave anyway?",
                        )
                      )
                        return;
                      legacy();
                    }}
                  >
                    Open legacy local view
                  </button>
                  <button
                    className="button"
                    type="button"
                    disabled={busy || storage.saving}
                    onClick={() => {
                      if (
                        storage.unsaved &&
                        !window.confirm(
                          "Signing out clears unsaved input. Download it first. Sign out anyway?",
                        )
                      )
                        return;
                      void perform(signOut);
                    }}
                  >
                    Sign out
                  </button>
                </div>
                <a href="/terms" target="_blank" rel="noopener noreferrer">
                  Terms of Use (draft)
                </a>
                {message ? <p role="status">{message}</p> : null}
                {storage.backupNotice ? <p role="status">{storage.backupNotice}</p> : null}
                <SecureJobs state={jobs} />
              </div>
            </details>
          </section>
        }
      />
    </SecureContext>
  );
}

export function SecureEntry() {
  const [user, setUser] = useState<SecureUser | null>(null);
  const [mode, setMode] = useState<"loading" | "auth" | "online" | "legacy" | "error">("loading");
  const [configured, setConfigured] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [signup, setSignup] = useState(false);
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const changes = useRef<BroadcastChannel | null>(null);
  const reset = useCallback(() => {
    epoch.current += 1;
    setUser(null);
    setGeneration((value) => value + 1);
    setMode("auth");
    setError(
      "Your account changed or your session expired. Sign in again. Decrypted online data has been cleared.",
    );
  }, []);
  const initialize = useCallback(async () => {
    const attempt = ++epoch.current;
    setMode("loading");
    setError(null);
    try {
      const config = await api<{ configured: boolean }>("/api/secure/config");
      if (attempt !== epoch.current) return;
      setConfigured(config.configured);
      if (!config.configured) {
        setMode("error");
        setError(
          "The private online vault is not configured. The installation owner must configure authentication, database access and vault encryption. No online save is available. The separate legacy local view remains accessible.",
        );
        return;
      }
      const next = await getIdentity();
      if (attempt !== epoch.current) return;
      setUser(next);
      setMode(next ? "online" : "auth");
    } catch (failure) {
      if (attempt !== epoch.current) return;
      setMode("error");
      setConfigured(false);
      setError(errorMessage(failure));
    }
  }, []);
  useEffect(() => {
    void initialize();
    window.addEventListener(IDENTITY_LOST, reset);
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel("sessionvault-auth");
      changes.current = channel;
      channel.onmessage = reset;
    }
    return () => {
      epoch.current += 1;
      window.removeEventListener(IDENTITY_LOST, reset);
      changes.current?.close();
    };
  }, [initialize, reset]);
  useEffect(() => {
    if (mode !== "online" || !user) return;
    let active = true;
    const check = async () => {
      try {
        const identity = await getIdentity();
        if (active && identity?.id !== user.id) reset();
      } catch {
        /* A transient network outage keeps same-account unsaved input in memory. */
      }
    };
    const timer = setInterval(() => void check(), 15000);
    const focus = () => void check();
    window.addEventListener("focus", focus);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [mode, user, reset]);
  const signOut = async () => {
    await api("/api/auth/sign-out", {});
    changes.current?.postMessage("signed-out");
    reset();
    setError(null);
  };
  if (window.location.pathname === "/terms")
    return (
      <main className="secure-entry">
        <h1>Terms of Use</h1>
        <a href="/">Return to SessionVault</a>
        <TermsText />
      </main>
    );
  if (mode === "legacy") return <LocalView key={`legacy-${generation}`} leave={() => void initialize()} />;
  if (mode === "online" && user)
    return (
      <OnlineView
        key={`${user.id}-${generation}`}
        user={user}
        signOut={signOut}
        legacy={() => {
          setGeneration((value) => value + 1);
          setMode("legacy");
        }}
      />
    );
  return (
    <main className="secure-entry">
      <h1>SessionVault</h1>
      <p>Your private working library for AI conversations and the outputs you paid for.</p>
      {mode === "loading" ? (
        <section className="secure-loading" aria-busy="true" role="status">
          <h2>Opening your vault</h2>
          <p>Checking secure storage and your sign-in session…</p>
        </section>
      ) : (
        <>
          {error ? <p role="alert">{error}</p> : null}
          {mode === "error" ? (
            <button className="button" type="button" onClick={() => void initialize()}>
              Retry secure configuration
            </button>
          ) : null}
          {mode === "auth" && configured ? (
            <>
              <h2>{signup ? "Create an invited account" : "Sign in"}</h2>
              <p className="help">
                Accounts are invitation-only. Online sessions are encrypted at rest; the server can decrypt
                your authorized content. Downloads are decrypted files.
              </p>
              <form
                key={`${signup}-${generation}`}
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  const attempt = epoch.current;
                  setBusy(true);
                  setError(null);
                  const body = {
                    email: String(data.get("email") ?? ""),
                    password: String(data.get("password") ?? ""),
                    ...(signup
                      ? {
                          name: String(data.get("name") ?? ""),
                          inviteCode: String(data.get("inviteCode") ?? ""),
                          acceptedTerms: data.get("terms") === "on",
                          termsVersion: TERMS_VERSION,
                        }
                      : {}),
                  };
                  void api(signup ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", body)
                    .then(async () => {
                      const identity = await getIdentity();
                      if (attempt !== epoch.current) return;
                      if (!identity)
                        throw new Error(
                          "The account request completed without a signed-in session. Sign in to continue.",
                        );
                      changes.current?.postMessage("account-changed");
                      setGeneration((value) => value + 1);
                      setUser(identity);
                      setMode("online");
                    })
                    .catch((failure: unknown) => {
                      if (attempt === epoch.current) setError(errorMessage(failure));
                    })
                    .finally(() => setBusy(false));
                }}
              >
                {signup ? (
                  <label className="field-row">
                    <span className="field-label">Name</span>
                    <input
                      className="field"
                      name="name"
                      autoComplete="name"
                      required
                      disabled={busy}
                      maxLength={160}
                    />
                  </label>
                ) : null}
                <label className="field-row">
                  <span className="field-label">Email</span>
                  <input
                    className="field"
                    name="email"
                    type="email"
                    autoComplete="email"
                    required
                    disabled={busy}
                  />
                </label>
                <label className="field-row">
                  <span className="field-label">Password</span>
                  <input
                    className="field"
                    name="password"
                    type="password"
                    autoComplete={signup ? "new-password" : "current-password"}
                    minLength={signup ? 12 : 1}
                    maxLength={128}
                    required
                    disabled={busy}
                  />
                </label>
                {signup ? (
                  <>
                    <label className="field-row">
                      <span className="field-label">Invitation code</span>
                      <input
                        className="field"
                        name="inviteCode"
                        required
                        autoComplete="off"
                        disabled={busy}
                      />
                    </label>
                    <p>
                      By creating an account you agree to the{" "}
                      <a href="/terms" target="_blank" rel="noopener noreferrer">
                        Terms of Use
                      </a>
                      .
                    </p>
                    <p className="help">
                      The existing owner’s text is draft 0.2 and contains unresolved legal choices. Its
                      offline-cache and planned-feature wording does not describe this online mode: this mode
                      creates no new plaintext offline cache.
                    </p>
                    <label>
                      <input name="terms" type="checkbox" required disabled={busy} /> I have read and agree to
                      the draft Terms of Use.
                    </label>
                  </>
                ) : null}
                <button
                  className="button button--primary"
                  type="submit"
                  disabled={busy || (signup && !termsText)}
                >
                  {busy ? "Please wait…" : signup ? "Create invited account" : "Sign in"}
                </button>
                {signup && !termsText ? (
                  <p role="alert">The terms could not be loaded. Account creation is unavailable.</p>
                ) : null}
              </form>
              <button
                className="button"
                type="button"
                disabled={busy}
                onClick={() => {
                  setSignup(!signup);
                  setError(null);
                }}
              >
                {signup ? "Already have an account? Sign in" : "Have an invitation? Create an account"}
              </button>
            </>
          ) : null}
          <section className="secure-stack">
            <h2 className="field-label">Existing browser data</h2>
            <p className="help">
              Your older local vault has not been moved or deleted. It is separate, unencrypted browser
              storage. To copy it online, sign in and explicitly choose Import existing browser vault.
            </p>
            <button type="button" className="button" disabled={busy} onClick={() => setMode("legacy")}>
              Open legacy local view
            </button>
          </section>
        </>
      )}
    </main>
  );
}
