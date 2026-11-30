import { useState } from "react";
import type { useLocalVault } from "../local-vault.ts";

export function VaultStorage({ storage }: { storage: ReturnType<typeof useLocalVault> }) {
  const [protection, setProtection] = useState<string | null>(null);
  const protect = async () => {
    try {
      const granted = await navigator.storage?.persist?.();
      const estimate = await navigator.storage?.estimate?.();
      const used = estimate?.usage === undefined ? "" : ` ${Math.ceil(estimate.usage / 1048576)} MB used.`;
      setProtection(
        (granted
          ? "Browser storage protection is enabled. Keep a downloaded backup too."
          : "This browser may remove local data to free space. Keep a downloaded backup.") + used,
      );
    } catch {
      setProtection("Storage protection is unavailable. Keep a downloaded backup.");
    }
  };
  return (
    <section className="vault-storage" aria-label="Vault storage">
      <p role="status">
        {storage.loading
          ? "Opening your saved vault…"
          : storage.saving
            ? "Saving to this browser…"
            : storage.error !== null
              ? "Browser storage needs attention."
              : "Saved in this browser. Export a backup to keep a copy on another device."}
      </p>
      {storage.error !== null ? (
        <div role="alert">
          <p>{storage.error}</p>
          <button type="button" className="button" disabled={storage.saving} onClick={storage.retry}>
            Retry
          </button>
        </div>
      ) : null}
      {storage.unsaved !== null ? (
        <div>
          <p>The unsaved input is available in this tab. Download it before closing.</p>
          <div className="button-row">
            <button type="button" className="button" onClick={storage.downloadUnsaved}>
              Download unsaved input
            </button>
            <button
              type="button"
              className="button"
              disabled={storage.saving}
              onClick={storage.dismissUnsaved}
            >
              Dismiss unsaved input
            </button>
          </div>
        </div>
      ) : null}
      <div className="button-row">
        <button
          type="button"
          className="button"
          disabled={storage.loading || storage.saving}
          onClick={() => void storage.backup()}
        >
          Export vault
        </button>
        <button type="button" className="button" onClick={() => void protect()}>
          Protect local data
        </button>
      </div>
      {protection !== null ? <p role="status">{protection}</p> : null}
      {storage.backupNotice !== null ? <p role="status">{storage.backupNotice}</p> : null}
    </section>
  );
}
