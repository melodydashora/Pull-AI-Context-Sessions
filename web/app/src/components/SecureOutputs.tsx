import { fileSystemSafe, type VaultSession } from "@sessionvault/core";
import { useState } from "react";
import { downloadBytes } from "../clipboard.ts";
import { errorMessage } from "../secure-api.ts";
import { type ExportFormat, useSecureVault } from "../secure-context.ts";

export function SecureOutputs({ session }: { session: VaultSession }) {
  const secure = useSecureVault();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  if (secure === null) return null;
  const { storage, createJob } = secure;
  const exporting = async (format: ExportFormat) => {
    setBusy(true);
    try {
      await createJob({ type: "export", sessionId: session.id, format });
      setMessage("Export queued. Download it from Captures and exports when ready.");
    } catch (failure) {
      setMessage(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="secure-output" aria-label="Transcript and output files">
      <h2 className="field-label">Transcript and supplied outputs</h2>
      <p className="help">
        Exports preserve available records, not missing provider history. References alone are not saved
        files. Supplied files are inert; imported instructions are never executed.
      </p>
      <div className="button-row">
        <button
          type="button"
          className="button"
          disabled={busy || storage.saving || storage.loading}
          onClick={() => void exporting("markdown")}
        >
          Export transcript Markdown
        </button>
        <button
          type="button"
          className="button"
          disabled={busy || storage.saving || storage.loading}
          onClick={() => void exporting("json")}
        >
          Export loss-preserving JSON
        </button>
        <button
          type="button"
          className="button"
          disabled={busy || storage.saving || storage.loading}
          onClick={() => void exporting("bundle")}
        >
          Export bundle with manifest
        </button>
      </div>
      <label className="field-row">
        <span className="field-label">Attach a supplied output file</span>
        <input
          type="file"
          disabled={busy || storage.saving || storage.loading || storage.unsaved !== null}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            if (file.size > 6 * 1024 * 1024) {
              setMessage("This file exceeds the 6 MB upload limit. Supply a smaller file.");
              return;
            }
            setBusy(true);
            void file
              .arrayBuffer()
              .then((bytes) => storage.attach(session.id, { name: file.name, bytes: new Uint8Array(bytes) }))
              .then(() =>
                setMessage("Supplied file saved in the online vault. Include it in a bundle export."),
              )
              .catch((failure: unknown) => setMessage(errorMessage(failure)))
              .finally(() => setBusy(false));
          }}
        />
      </label>
      {session.attachments.length > 0 ? (
        <ul>
          {session.attachments.map((file) => {
            const bytes = storage.vault.blobs.get(file.sha256);
            return (
              <li key={`${file.kind}-${file.sha256}`}>
                {file.filename || file.kind} · {file.byte_length} bytes{" "}
                {bytes ? (
                  <button
                    type="button"
                    className="button"
                    onClick={() => downloadBytes(fileSystemSafe(file.filename || "supplied-output"), bytes)}
                  >
                    Download decrypted file
                  </button>
                ) : (
                  <span>Reference only — file bytes not supplied</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="help">No output files supplied. Attach the actual file to preserve its content.</p>
      )}
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
