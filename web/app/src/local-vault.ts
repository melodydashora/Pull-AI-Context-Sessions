import { documentText, emptyVault, exportDocument, type Vault, webGenerator } from "@sessionvault/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { downloadBytes, downloadText } from "./clipboard.ts";
import { type Handoff, HandoffError, handoffInput, updateHandoff } from "./continuity.ts";
import { type ImportClock, importOneFile, importPastedText, type PasteChoices } from "./importing.ts";
import { loadSavedVault, type SavedVault, storageError, updateSavedVault } from "./storage.ts";

const CLOCK: ImportClock = { now: () => new Date(), newId: () => crypto.randomUUID() };
const CHANNEL = "sessionvault-local-changes";

export function useLocalVault() {
  const [vault, setVault] = useState<Vault>(emptyVault);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [unsaved, setUnsaved] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const revision = useRef(-1);
  const channel = useRef<BroadcastChannel | null>(null);
  const pendingInput = useRef<{ name: string; bytes: Uint8Array } | null>(null);
  const retry = useRef<(() => void) | null>(null);
  const writeQueue = useRef(Promise.resolve());
  const pendingWrites = useRef(0);

  const accept = useCallback((saved: SavedVault) => {
    if (saved.revision >= revision.current) {
      revision.current = saved.revision;
      setVault(saved.vault);
    }
  }, []);

  const reload = useCallback(async () => {
    try {
      accept(await loadSavedVault());
      if (pendingInput.current === null) setError(null);
    } catch {
      setError("Could not open the saved vault. Close other SessionVault tabs, then retry.");
    } finally {
      setLoading(false);
    }
  }, [accept]);

  useEffect(() => {
    void reload();
    if (typeof BroadcastChannel !== "undefined") {
      const updates = new BroadcastChannel(CHANNEL);
      channel.current = updates;
      updates.onmessage = () => void reload();
    }
    const visible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    window.addEventListener("focus", reload);
    document.addEventListener("visibilitychange", visible);
    return () => {
      channel.current?.close();
      channel.current = null;
      window.removeEventListener("focus", reload);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [reload]);

  useEffect(() => {
    if (!saving && unsaved === null) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saving, unsaved]);

  const save = useCallback(
    async <T>(
      update: (current: Vault) => { vault: Vault; report: T },
      input: { name: string; bytes: Uint8Array },
    ): Promise<T> => {
      const previous = writeQueue.current;
      let release = () => {};
      writeQueue.current = new Promise<void>((resolve) => {
        release = resolve;
      });
      pendingWrites.current += 1;
      setSaving(true);
      await previous;
      try {
        const pending = pendingInput.current;
        if (
          pending !== null &&
          (pending.name !== input.name ||
            pending.bytes.length !== input.bytes.length ||
            !pending.bytes.every((value, index) => value === input.bytes[index]))
        ) {
          throw new Error("Retry or download and dismiss the unsaved input first.");
        }
        try {
          const saved = await updateSavedVault(update);
          accept(saved);
          setError(null);
          setUnsaved(null);
          pendingInput.current = null;
          retry.current = null;
          try {
            channel.current?.postMessage(saved.revision);
          } catch {
            /* Focus refresh still works. */
          }
          return saved.report;
        } catch (failure) {
          if (failure instanceof HandoffError) {
            pendingInput.current = null;
            retry.current = null;
            setUnsaved(null);
            await reload();
            setError(failure.message);
            throw failure;
          }
          setUnsaved(input);
          pendingInput.current = input;
          retry.current = () => void save(update, input).catch(() => {});
          setError(storageError(failure));
          throw failure;
        }
      } finally {
        pendingWrites.current -= 1;
        setSaving(pendingWrites.current > 0);
        release();
      }
    },
    [accept, reload],
  );

  const saveHandoff = useCallback(
    (sessionId: string, value: Handoff, previous: Handoff | null) =>
      save(
        (vault) => ({
          vault: updateHandoff(vault, sessionId, value, previous, new Date()),
          report: undefined,
        }),
        handoffInput(sessionId, value, previous),
      ),
    [save],
  );
  const file = useCallback(
    (input: { name: string; bytes: Uint8Array }, asPlainText = false) =>
      save((current) => importOneFile(current, input.bytes, input.name, CLOCK, asPlainText), input),
    [save],
  );
  const paste = useCallback(
    (text: string, choices: PasteChoices) =>
      save((current) => importPastedText(current, text, choices, CLOCK), {
        name: "unsaved-session.txt",
        bytes: new TextEncoder().encode(text),
      }),
    [save],
  );

  const backup = useCallback(async () => {
    setBackupNotice(null);
    try {
      const saved = await loadSavedVault();
      const exported = exportDocument(
        saved.vault,
        { kind: "vault" },
        { now: new Date(), generator: webGenerator("0.1.0") },
        { includeBytes: true },
      );
      if (!exported.ok) {
        throw new Error("The complete vault could not be exported.");
      }
      const text = documentText(exported.doc);
      if (text === null) throw new Error("The vault is too large for this download.");
      downloadText("sessionvault-backup.json", text, "application/json");
      setBackupNotice(
        exported.warnings.total > 0
          ? `Backup downloaded with ${exported.warnings.total} warning(s). ${exported.warnings.items.map((notice) => notice.message).join(" ")}`
          : "Vault backup downloaded.",
      );
    } catch {
      setError("Could not export the complete vault. Your saved sessions are still in this browser.");
    }
  }, []);

  return {
    vault,
    loading,
    error,
    saving,
    unsaved,
    reload,
    importFile: file,
    importPaste: paste,
    backup,
    saveHandoff,
    backupNotice,
    retry: () => {
      if (retry.current !== null) retry.current();
      else void reload();
    },
    dismissUnsaved: () => {
      pendingInput.current = null;
      retry.current = null;
      setUnsaved(null);
      setError(null);
    },
    downloadUnsaved: () => {
      if (unsaved !== null) downloadBytes(unsaved.name, unsaved.bytes);
    },
  };
}
