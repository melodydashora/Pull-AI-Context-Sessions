import { useCallback, useEffect, useRef, useState } from "react";
import { downloadBytes } from "./clipboard.ts";
import { errorMessage, getIdentity, identityLost, ownerRequest, SecureError } from "./secure-api.ts";
import type { ExportFormat } from "./secure-context.ts";

export interface SecureJob {
  id: string;
  type: string;
  status: string;
  sessionId?: string;
  format?: string;
  error?: string | { code?: string; message: string; retryable?: boolean } | null;
  createdAt: string;
}
export function useSecureJobs(userId: string, onReady: () => Promise<void>) {
  const [jobs, setJobs] = useState<SecureJob[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const ready = useRef(new Set<string>());
  const submissions = useRef(new Map<string, string>());
  const readyAction = useRef(onReady);
  readyAction.current = onReady;
  const reload = useCallback(async () => {
    const result = await ownerRequest<{ jobs: SecureJob[] }>(userId, "/api/secure/jobs");
    if (!alive.current) return;
    setJobs(result.jobs);
    setLoading(false);
    setError(null);
    let captured = false;
    for (const job of result.jobs) {
      if (job.status === "ready" && !ready.current.has(job.id)) {
        ready.current.add(job.id);
        if (job.type === "capture") captured = true;
      }
    }
    if (captured) await readyAction.current();
  }, [userId]);
  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        await reload();
      } catch (failure) {
        if (alive.current) {
          setError(errorMessage(failure));
          setLoading(false);
        }
      }
      if (alive.current) timer = setTimeout(() => void poll(), 3000);
    };
    void poll();
    return () => {
      alive.current = false;
      clearTimeout(timer);
      ready.current.clear();
      submissions.current.clear();
    };
  }, [reload]);
  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await operation();
      await reload();
    } catch (failure) {
      if (alive.current) setError(errorMessage(failure));
      throw failure;
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const createJob = async (
    job: { type: "capture"; url: string } | { type: "export"; sessionId: string; format: ExportFormat },
  ) => {
    const key = JSON.stringify(job);
    const id = submissions.current.get(key) ?? crypto.randomUUID();
    submissions.current.set(key, id);
    await run(() => ownerRequest(userId, "/api/secure/jobs", { ...job, id, userId }));
    submissions.current.delete(key);
  };
  const action = async (id: string, kind: "retry" | "cancel") => {
    await run(() => ownerRequest(userId, `/api/secure/jobs/${encodeURIComponent(id)}/${kind}`, {}));
  };
  const download = async (job: SecureJob) => {
    await run(async () => {
      if ((await getIdentity())?.id !== userId) identityLost();
      const response = await fetch(`/api/secure/jobs/${encodeURIComponent(job.id)}/download`, {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (response.status === 401) identityLost();
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new SecureError(
          result?.error?.message ?? "Download unavailable. Retry when the job is ready.",
          response.status,
          result?.error?.code ?? "DOWNLOAD_FAILED",
          true,
        );
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if ((await getIdentity())?.id !== userId) identityLost();
      if (!alive.current) return;
      const extension = job.format === "bundle" ? "zip" : job.format === "json" ? "json" : "md";
      downloadBytes(`sessionvault-decrypted-${job.id}.${extension}`, bytes);
    });
  };
  return {
    jobs,
    error,
    loading,
    busy,
    createJob,
    action,
    download,
    retry: () => void reload().catch((failure: unknown) => setError(errorMessage(failure))),
  };
}
export function SecureJobs({ state }: { state: ReturnType<typeof useSecureJobs> }) {
  return (
    <section className="secure-stack" aria-label="Background jobs">
      <h2 className="field-label">Captures and exports</h2>
      <p className="help">
        Jobs continue on the server after you close this tab. Downloads are decrypted files; keep them
        private.
      </p>
      {state.loading ? (
        <p className="secure-loading" role="status">
          Loading saved jobs…
        </p>
      ) : null}
      {state.error ? (
        <div role="alert">
          <p>{state.error}</p>
          <button className="button" type="button" onClick={state.retry}>
            Retry loading jobs
          </button>
        </div>
      ) : null}
      {!state.loading && state.jobs.length === 0 ? (
        <p className="help">No jobs yet. Capture a public link or export an open session.</p>
      ) : null}
      <ul className="secure-jobs">
        {state.jobs.map((job) => (
          <li key={job.id}>
            <p>
              {job.type === "capture" ? "Public-link capture" : `${job.format ?? "Session"} export`} ·{" "}
              {job.status}
            </p>
            <p className="help">{new Date(job.createdAt).toLocaleString()}</p>
            {job.error ? (
              <p role="alert">{typeof job.error === "string" ? job.error : job.error.message}</p>
            ) : null}
            <div className="button-row">
              {job.status === "ready" && job.type === "capture" && job.sessionId ? (
                <a className="button" href={`/sessions/${encodeURIComponent(job.sessionId)}`}>
                  Open captured session
                </a>
              ) : null}
              {job.status === "ready" && job.type === "export" ? (
                <button
                  className="button"
                  type="button"
                  disabled={state.busy}
                  onClick={() => void state.download(job).catch(() => {})}
                >
                  Download decrypted file
                </button>
              ) : null}
              {["failed", "cancelled"].includes(job.status) ? (
                <button
                  className="button"
                  type="button"
                  disabled={state.busy}
                  onClick={() => void state.action(job.id, "retry").catch(() => {})}
                >
                  Retry job
                </button>
              ) : null}
              {["queued", "running"].includes(job.status) ? (
                <button
                  className="button"
                  type="button"
                  disabled={state.busy}
                  onClick={() => void state.action(job.id, "cancel").catch(() => {})}
                >
                  Cancel job
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
