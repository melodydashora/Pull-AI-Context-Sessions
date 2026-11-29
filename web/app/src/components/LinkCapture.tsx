import { useCallback, useEffect, useRef, useState } from "react";
import { downloadText } from "../clipboard.ts";
import type { FileReport } from "../importing.ts";
import { errorMessage } from "../secure-api.ts";
import { useSecureVault } from "../secure-context.ts";
import type { PickedFile } from "./ImportPanel.tsx";

const KEY = "sessionvault-capture-key";
const JOB_PREFIX = "sessionvault-capture-job-";

interface PendingJob {
  id: string;
  url: string;
}
interface JobResult extends PendingJob {
  status: string;
  expiresAt: number;
  document?: string;
  error?: { message: string };
}

function savedKey(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

function pendingJobs(): PendingJob[] {
  try {
    return Object.keys(localStorage)
      .filter((key) => key.startsWith(JOB_PREFIX))
      .flatMap((key) => {
        try {
          const value: PendingJob = JSON.parse(localStorage.getItem(key) ?? "null");
          return value && typeof value.id === "string" && typeof value.url === "string" ? [value] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function LegacyLinkCapture({
  url,
  importFile,
  onOpenSession,
}: {
  url: string | null;
  importFile: (file: PickedFile) => FileReport | Promise<FileReport>;
  onOpenSession: (id: string) => void;
}) {
  const [enabled, setEnabled] = useState(false);
  const [key, setKey] = useState(savedKey);
  const [pending, setPending] = useState(pendingJobs);
  const [job, setJob] = useState<PendingJob | null>(null);
  const [result, setResult] = useState<JobResult | null>(null);
  const [phase, setPhase] = useState<"idle" | "running" | "saving" | "ready" | "saved" | "error">("idle");
  const [message, setMessage] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const actions = useRef({ importFile, onOpenSession });
  actions.current = { importFile, onOpenSession };

  useEffect(() => {
    let active = true;
    fetch("/api/captures/config")
      .then((response) => response.json())
      .then((config) => {
        if (active) setEnabled(config.enabled === true);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const request = useCallback(
    async (path: string, method = "GET", body?: unknown) => {
      const response = await fetch(path, {
        method,
        headers: { Authorization: `Bearer ${key.trim()}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(20_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value = await response.json();
      if (!response.ok)
        throw Object.assign(new Error(value.error?.message ?? "Capture could not be completed."), {
          status: response.status,
        });
      return value;
    },
    [key],
  );

  const forget = useCallback((id: string) => {
    try {
      localStorage.removeItem(JOB_PREFIX + id);
    } catch {
      /* A stale pointer can be dismissed later. */
    }
    setPending(pendingJobs());
  }, []);

  const saveResult = useCallback(
    async (capture: JobResult) => {
      if (typeof capture.document !== "string") return;
      setPhase("saving");
      try {
        const report = await actions.current.importFile({
          name: "captured-session.json",
          bytes: new TextEncoder().encode(capture.document),
        });
        if (report.kind !== "vault" && report.kind !== "sessions")
          throw new Error("The captured file could not be imported. Download it to preserve the result.");
        const document = JSON.parse(capture.document);
        const id = document.sessions?.[0]?.id;
        if (typeof id === "string") setSessionId(id);
        // The IndexedDB transaction has completed before the server result is acknowledged.
        setPhase("saved");
        setMessage("Captured session saved in this browser.");
        try {
          await request(`/api/captures/${capture.id}/ack`, "POST");
          forget(capture.id);
        } catch {
          setMessage("Captured session saved in this browser. The server copy will expire automatically.");
        }
      } catch (failure) {
        setPhase("ready");
        setMessage(
          failure instanceof Error ? failure.message : "Saving failed. Retry or download the result.",
        );
      }
    },
    [request, forget],
  );

  useEffect(() => {
    if (job === null || phase !== "running") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const state: JobResult = await request(`/api/captures/${job.id}`);
        if (!active) return;
        if (state.status === "running") {
          timer = setTimeout(() => void poll(), 1200);
          return;
        }
        if (state.status === "ready" && typeof state.document === "string") {
          setResult(state);
          setPhase("ready");
          const document = JSON.parse(state.document);
          const capture = document.sessions?.[0]?.x_capture;
          if (capture?.partial === true || capture?.warnings?.length > 0) {
            setMessage(
              "Capture needs review. The page may omit content. You can save the available records or download them.",
            );
          } else {
            void saveResult(state);
          }
          return;
        }
        if (state.status === "saved") {
          forget(job.id);
          setPhase("saved");
          setMessage("This capture has already been saved.");
          return;
        }
        throw new Error(state.error?.message ?? "This capture was cancelled. Start a new capture.");
      } catch (failure) {
        if (!active) return;
        setPhase("error");
        setMessage(
          failure instanceof Error
            ? failure.message
            : "Connection interrupted. Resume this capture to retry.",
        );
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [job, phase, request, saveResult, forget]);

  const start = async (resume?: PendingJob) => {
    if (key.trim().length < 32) {
      setMessage("Enter the capture access key for this installation.");
      return;
    }
    const next = resume ?? (url === null ? null : { id: crypto.randomUUID(), url });
    if (next === null) return;
    try {
      localStorage.setItem(KEY, key.trim());
      localStorage.setItem(JOB_PREFIX + next.id, JSON.stringify(next));
      setPending(pendingJobs());
      setJob(next);
      setResult(null);
      setSessionId(null);
      setPhase("saving");
      setMessage("Starting capture…");
      await request("/api/captures", "POST", next);
      setPhase("running");
      setMessage("Capturing the public page…");
    } catch (failure) {
      setPhase("error");
      setMessage(
        failure instanceof Error
          ? failure.message
          : "Capture could not start. Check browser storage and retry.",
      );
    }
  };

  const discard = async (target: PendingJob) => {
    try {
      await request(`/api/captures/${target.id}`, "DELETE");
      forget(target.id);
      setJob(null);
      setResult(null);
      setPhase("idle");
      setMessage("Capture discarded.");
    } catch (failure) {
      if (failure instanceof Error && "status" in failure && failure.status === 410) {
        forget(target.id);
        setJob(null);
        setResult(null);
        setPhase("idle");
        setMessage("Expired capture removed.");
      } else {
        setMessage("Could not discard the server result. It will expire after 15 minutes.");
      }
    }
  };
  const busy = phase === "running" || phase === "saving";
  return (
    <div className="link-capture">
      {enabled ? (
        <>
          <label className="field-row">
            <span className="field-label">Capture access key</span>
            <input
              type="password"
              className="field"
              autoComplete="off"
              value={key}
              disabled={busy}
              onChange={(event) => setKey(event.target.value)}
            />
          </label>
          <p className="help">The key is stored in this browser for future captures.</p>
          <div className="button-row">
            <button
              type="button"
              className="button button--primary"
              disabled={busy || url === null}
              onClick={() => void start()}
            >
              Capture session
            </button>
            {key !== "" ? (
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => {
                  setKey("");
                  try {
                    localStorage.removeItem(KEY);
                  } catch {
                    /* Storage may be blocked. */
                  }
                }}
              >
                Forget key
              </button>
            ) : null}
            {job !== null && phase !== "saved" ? (
              <button type="button" className="button" onClick={() => void discard(job)}>
                Cancel capture
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <p className="help">
          Public-link capture is unavailable on this installation. Import a captured session file below.
        </p>
      )}
      {message !== "" ? <p role="status">{message}</p> : null}
      {result?.document && phase !== "saved" ? (
        <>
          <p className="help">
            The result is available until {new Date(result.expiresAt).toLocaleTimeString()}. Download it if
            saving fails.
          </p>
          <div className="button-row">
            <button type="button" className="button" disabled={busy} onClick={() => void saveResult(result)}>
              Save captured session
            </button>
            <button
              type="button"
              className="button"
              onClick={() => downloadText("captured-session.json", result.document ?? "", "application/json")}
            >
              Download capture
            </button>
          </div>
        </>
      ) : null}
      {sessionId !== null && phase === "saved" ? (
        <button type="button" className="button" onClick={() => onOpenSession(sessionId)}>
          Open captured session
        </button>
      ) : null}
      {!busy && pending.length > 0 ? (
        <ul>
          {pending.map((item) => (
            <li key={item.id}>
              <span>{item.url}</span>{" "}
              <button type="button" className="button" onClick={() => void start(item)}>
                Resume capture
              </button>{" "}
              <button type="button" className="button" onClick={() => void discard(item)}>
                Discard
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function LinkCapture(props: {
  url: string | null;
  importFile: (file: PickedFile) => FileReport | Promise<FileReport>;
  onOpenSession: (id: string) => void;
}) {
  const secure = useSecureVault();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  if (secure === null) return <LegacyLinkCapture {...props} />;
  return (
    <section className="link-capture" aria-label="Online public-link capture">
      <p className="help">
        Capture a public Claude, ChatGPT or Gemini share link. Pages requiring provider sign-in cannot be
        captured; import the source file or paste the conversation instead. Completed captures are saved
        automatically to your online vault.
      </p>
      <button
        type="button"
        className="button button--primary"
        disabled={busy || props.url === null}
        onClick={() => {
          if (props.url === null) return;
          setBusy(true);
          void secure
            .createJob({ type: "capture", url: props.url })
            .then(() =>
              setMessage(
                "Capture queued. Check Captures and exports for progress; you can close this dialog.",
              ),
            )
            .catch((failure: unknown) => setMessage(errorMessage(failure)))
            .finally(() => setBusy(false));
        }}
      >
        Capture session
      </button>
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
