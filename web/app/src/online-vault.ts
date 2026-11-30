import {
  documentText,
  emptyVault,
  exportDocument,
  importDocument,
  readDocument,
  type Vault,
  webGenerator,
} from "@sessionvault/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { downloadBytes, downloadText } from "./clipboard.ts";
import { type Handoff, HandoffError, handoffInput, updateHandoff } from "./continuity.ts";
import { type FileReport, importOneFile, importPastedText, type PasteChoices } from "./importing.ts";
import { errorMessage, identityLost, ownerRequest, SecureError } from "./secure-api.ts";
import { loadSavedVault } from "./storage.ts";

interface Snapshot {
  document: unknown;
  revision: number;
  userId: string;
}
interface Input {
  name: string;
  bytes: Uint8Array;
}
const clock = { now: () => new Date(), newId: () => crypto.randomUUID() };
export function wireDocument(vault: Vault) {
  const result = exportDocument(
    vault,
    { kind: "vault" },
    { now: new Date(), generator: webGenerator("0.1.0") },
    { includeBytes: true },
  );
  if (!result.ok) throw new Error("The complete vault could not be exported.");
  return result.doc;
}
export function useOnlineVault(userId: string) {
  const [vault, setVault] = useState<Vault>(emptyVault);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsaved, setUnsaved] = useState<Input | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const current = useRef({ vault: emptyVault(), revision: -1 });
  const alive = useRef(true);
  const busy = useRef(false);
  const pending = useRef<Input | null>(null);
  const retryAction = useRef<(() => Promise<unknown>) | null>(null);
  const accept = useCallback(
    (snapshot: Snapshot) => {
      if (!alive.current) throw new Error("This vault has been closed.");
      if (snapshot.userId !== userId) identityLost();
      if (snapshot.revision < current.current.revision) return;
      const read = readDocument(snapshot.document);
      if (!read.ok) throw new Error("The server vault could not be read. Nothing was overwritten.");
      const imported = importDocument(
        emptyVault(),
        read.doc,
        { now: new Date(), newId: clock.newId },
        { bundleBlobs: read.inlineBytes },
      );
      if (!imported.ok) throw new Error("The server vault is invalid. Nothing was overwritten.");
      current.current = { vault: imported.vault, revision: snapshot.revision };
      setVault(imported.vault);
    },
    [userId],
  );
  const fetchSnapshot = useCallback(async () => {
    const snapshot = await ownerRequest<Snapshot>(userId, "/api/secure/vault");
    accept(snapshot);
  }, [userId, accept]);
  const reload = useCallback(async () => {
    if (busy.current || pending.current !== null) return;
    try {
      await fetchSnapshot();
      if (alive.current) setError(null);
    } catch (failure) {
      if (alive.current) setError(errorMessage(failure));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [fetchSnapshot]);
  useEffect(() => {
    alive.current = true;
    void reload();
    return () => {
      alive.current = false;
      current.current = { vault: emptyVault(), revision: -1 };
      pending.current = null;
      retryAction.current = null;
    };
  }, [reload]);
  useEffect(() => {
    const refresh = () => void reload();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [reload]);
  useEffect(() => {
    if (!saving && unsaved === null) void reload();
  }, [saving, unsaved, reload]);
  useEffect(() => {
    if (!saving && unsaved === null) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saving, unsaved]);

  const transact = useCallback(
    async <T>(input: Input, operation: () => Promise<T>): Promise<T> => {
      if (busy.current) throw new Error("Wait for the current save to finish.");
      if (pending.current !== null && pending.current !== input)
        throw new Error("Retry or download and dismiss the unsaved input first.");
      busy.current = true;
      setSaving(true);
      try {
        const result = await operation();
        if (!alive.current) throw new Error("This vault has been closed.");
        pending.current = null;
        retryAction.current = null;
        setUnsaved(null);
        setError(null);
        return result;
      } catch (failure) {
        if (alive.current && failure instanceof HandoffError) {
          pending.current = null;
          retryAction.current = null;
          setUnsaved(null);
          setError(failure.message);
        } else if (alive.current && !(failure instanceof SecureError && failure.status === 401)) {
          pending.current = input;
          retryAction.current = async () => {
            // Re-read and reapply the original operation; never overwrite a newer revision.
            if (busy.current) return;
            busy.current = true;
            setSaving(true);
            try {
              await fetchSnapshot();
            } finally {
              busy.current = false;
              if (alive.current) setSaving(false);
            }
            if (!alive.current) return;
            return transact(input, operation);
          };
          setUnsaved(input);
          setError(
            failure instanceof SecureError && failure.status === 409
              ? "Your online vault changed elsewhere. Your input is safe in this tab. Retry to merge it into the latest revision."
              : errorMessage(failure),
          );
        }
        throw failure;
      } finally {
        busy.current = false;
        if (alive.current) setSaving(false);
      }
    },
    [fetchSnapshot],
  );
  const save = useCallback(
    <T>(update: (vault: Vault) => { vault: Vault; report: T }, input: Input, rebaseOnce = false) => {
      let prepared: {
        document: ReturnType<typeof wireDocument>;
        revision: number;
        userId: string;
        mutationId: string;
      } | null = null;
      let report: T;
      const commit = async (allowRebase: boolean): Promise<T> => {
        if (current.current.revision < 0)
          throw new Error("Open the online vault successfully before saving.");
        if (prepared === null) {
          const result = update(current.current.vault);
          report = result.report;
          if (result.vault === current.current.vault) return report;
          prepared = {
            document: wireDocument(result.vault),
            revision: current.current.revision,
            userId,
            mutationId: crypto.randomUUID(),
          };
        }
        try {
          accept(await ownerRequest<Snapshot>(userId, "/api/secure/vault", prepared, "PUT"));
        } catch (failure) {
          // Unknown delivery: resend the identical body/id. A confirmed stale revision is
          // different: reapply input to the refreshed snapshot with a fresh mutation id.
          if (
            failure instanceof SecureError &&
            failure.status === 409 &&
            failure.code !== "mutation_conflict"
          ) {
            prepared = null;
            if (allowRebase) {
              await fetchSnapshot();
              return commit(false);
            }
          }
          throw failure;
        }
        return report;
      };
      return transact(input, () => commit(rebaseOnce));
    },
    [userId, accept, transact, fetchSnapshot],
  );
  const saveHandoff = useCallback(
    (sessionId: string, value: Handoff, previous: Handoff | null) =>
      save(
        (vault) => ({
          vault: updateHandoff(vault, sessionId, value, previous, new Date()),
          report: undefined,
        }),
        handoffInput(sessionId, value, previous),
        true,
      ),
    [save],
  );
  const importFile = useCallback(
    (input: Input, asPlainText = false) =>
      save((value) => importOneFile(value, input.bytes, input.name, clock, asPlainText), input),
    [save],
  );
  const importPaste = useCallback(
    (text: string, choices: PasteChoices) =>
      save((value) => importPastedText(value, text, choices, clock), {
        name: "unsaved-session.txt",
        bytes: new TextEncoder().encode(text),
      }),
    [save],
  );
  const importBrowser = useCallback(async (): Promise<FileReport> => {
    const saved = await loadSavedVault();
    const text = documentText(wireDocument(saved.vault));
    if (text === null) throw new Error("The browser vault is too large to transfer.");
    return importFile({ name: "browser-vault.json", bytes: new TextEncoder().encode(text) });
  }, [importFile]);
  const attach = useCallback(
    (sessionId: string, input: Input) => {
      let prepared: {
        userId: string;
        revision: number;
        mutationId: string;
        filename: string;
        base64: string;
      } | null = null;
      return transact(input, async () => {
        if (current.current.revision < 0) throw new Error("Open the online vault before attaching files.");
        if (prepared === null) {
          let binary = "";
          for (let i = 0; i < input.bytes.length; i += 8192)
            binary += String.fromCharCode(...input.bytes.subarray(i, i + 8192));
          prepared = {
            userId,
            revision: current.current.revision,
            mutationId: crypto.randomUUID(),
            filename: input.name,
            base64: btoa(binary),
          };
        }
        try {
          accept(
            await ownerRequest<Snapshot>(
              userId,
              `/api/secure/sessions/${encodeURIComponent(sessionId)}/files`,
              prepared,
            ),
          );
        } catch (failure) {
          if (
            failure instanceof SecureError &&
            failure.status === 409 &&
            failure.code !== "mutation_conflict"
          )
            prepared = null;
          throw failure;
        }
      });
    },
    [userId, accept, transact],
  );
  return {
    vault,
    loading,
    error,
    saving,
    unsaved,
    reload,
    importFile,
    importPaste,
    importBrowser,
    attach,
    saveHandoff,
    backupNotice,
    backup: async () => {
      try {
        const text = documentText(wireDocument(current.current.vault));
        if (text === null) throw new Error("The vault is too large for this download.");
        downloadText("sessionvault-decrypted-backup.json", text, "application/json");
        setBackupNotice("Decrypted vault downloaded. Store it somewhere private.");
      } catch (failure) {
        setError(errorMessage(failure));
      }
    },
    retry: () => {
      void (retryAction.current?.() ?? reload()).catch((failure: unknown) => {
        if (alive.current) setError(errorMessage(failure));
      });
    },
    dismissUnsaved: () => {
      pending.current = null;
      retryAction.current = null;
      setUnsaved(null);
      setError(null);
    },
    downloadUnsaved: () => {
      if (unsaved !== null) downloadBytes(unsaved.name, unsaved.bytes);
    },
  };
}
