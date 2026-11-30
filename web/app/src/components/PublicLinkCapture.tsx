import { readDocument } from "@sessionvault/core";
import { type RefObject, useId, useState } from "react";
import { captureWithBrowser, hasCaptureExtension } from "../browser-capture-bridge.ts";
import { downloadBytes } from "../clipboard.ts";
import type { ImportActions, PickedFile } from "./ImportPanel.tsx";

type CaptureResult = { session: unknown; warnings?: string[] };
type Captured = { file: PickedFile; id: string };

async function capturePublicLink(url: string): Promise<CaptureResult> {
  const response = await fetch("/api/public-capture", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ url }),
    credentials: "same-origin",
  });
  const data = await response.json().catch(() => null);
  if (response.ok && data?.session) return data;
  throw new Error(
    typeof data?.error?.message === "string"
      ? data.error.message
      : "The capture service could not read this public conversation.",
  );
}

export function PublicLinkCapture({
  value,
  onChange,
  inputRef,
  importFile,
  onOpen,
  onImport,
  disabled = false,
}: {
  value: string;
  onChange: (url: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  importFile: ImportActions["importFile"];
  onOpen: (id: string) => void;
  onImport?: () => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Captured | null>(null);

  async function save(captured: Captured) {
    setBusy("Saving conversation…");
    setError("");
    try {
      const report = await importFile(captured.file);
      if (report.kind !== "vault") throw new Error("Could not import the captured conversation.");
      setPending(null);
      onOpen(report.sessionId ?? captured.id);
    } catch {
      setPending(captured);
      setError("The conversation was captured, but saving failed. Retry or download the captured file.");
    } finally {
      setBusy("");
    }
  }

  async function submit(useBrowser = false) {
    if (busy || disabled) return;
    setError("");
    setBusy(useBrowser ? "Reading the conversation in your browser…" : "Reading the public conversation…");
    try {
      const url = value.trim();
      const result = useBrowser ? await captureWithBrowser(url) : await capturePublicLink(url);
      const checked = readDocument(result.session);
      const session = checked.ok && checked.doc.sessions.length === 1 ? checked.doc.sessions[0] : undefined;
      if (!session?.messages.length)
        throw new Error("The share did not return a conversation with readable turns.");
      const file = {
        name: "captured.session.json",
        bytes: new TextEncoder().encode(JSON.stringify(result.session)),
      };
      await save({ file, id: session.id });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The public conversation could not be captured.");
      setBusy("");
    }
  }

  return (
    <form
      className="public-capture"
      aria-labelledby={id}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label id={id} htmlFor={`${id}-url`} className="import-section__title">
        Capture a public conversation
      </label>
      <input
        className="field"
        id={`${id}-url`}
        ref={inputRef}
        type="url"
        inputMode="url"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        required
        placeholder="Paste a public share link"
        value={value}
        disabled={disabled || !!busy || !!pending}
        onChange={(event) => {
          onChange(event.target.value);
          setError("");
        }}
      />
      <button
        className="button button--primary"
        type="submit"
        disabled={disabled || !!busy || !!pending || !value.trim()}
      >
        Capture conversation
      </button>
      {busy && (
        <p role="status" className="help">
          {busy}
        </p>
      )}
      {error && (
        <p role="alert" className="help help--warning">
          {error}
        </p>
      )}
      {pending && (
        <div className="button-row">
          <button className="button" type="button" disabled={!!busy} onClick={() => void save(pending)}>
            Retry save
          </button>
          <button
            className="button"
            type="button"
            onClick={() => downloadBytes(pending.file.name, pending.file.bytes)}
          >
            Download captured file
          </button>
        </div>
      )}
      {error && !pending && hasCaptureExtension() && (
        <button type="button" className="button" disabled={!!busy} onClick={() => void submit(true)}>
          Read in my browser
        </button>
      )}
      {error && !pending && (
        <details className="capture-recovery">
          <summary>Other ways to capture</summary>
          <p>
            Import a transcript file or paste the conversation text.
            {onImport && (
              <>
                {" "}
                <button type="button" className="button" onClick={onImport}>
                  Open import
                </button>
              </>
            )}
          </p>
          <p>
            To capture a public share from your own Chrome or Edge browser,{" "}
            <a href="/sessionvault-browser-capture.zip" download>
              download SessionVault Capture
            </a>
            . Extract the ZIP, enable Developer mode on the Extensions page, select Load unpacked, and choose
            the folder containing manifest.json. Open the public share, click SessionVault Capture, then
            download and import the session file.
          </p>
        </details>
      )}
    </form>
  );
}
