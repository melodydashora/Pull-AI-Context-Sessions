import type { Vault, VaultProject, VaultSession } from "@sessionvault/core";

const DATABASE = "sessionvault-local";
const STORES = ["projects", "sessions", "blobs", "meta"];

export interface SavedVault {
  readonly vault: Vault;
  readonly revision: number;
}

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("Browser storage is unavailable."));
      return;
    }
    const opening = indexedDB.open(DATABASE, 1);
    let blocked = false;
    opening.onupgradeneeded = () => {
      for (const name of STORES) opening.result.createObjectStore(name);
    };
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => {
      blocked = true;
      reject(new Error("Close other SessionVault tabs and retry."));
    };
    opening.onsuccess = () => {
      const database = opening.result;
      database.onversionchange = () => database.close();
      if (blocked) database.close();
      else resolve(database);
    };
  });
}

async function readTransaction(transaction: IDBTransaction): Promise<SavedVault> {
  const [projects, sessions, hashes, bytes, revision] = await Promise.all([
    request<VaultProject[]>(transaction.objectStore("projects").getAll()),
    request<VaultSession[]>(transaction.objectStore("sessions").getAll()),
    request(transaction.objectStore("blobs").getAllKeys()),
    request<Uint8Array[]>(transaction.objectStore("blobs").getAll()),
    request<number | undefined>(transaction.objectStore("meta").get("revision")),
  ]);
  const blobs = new Map<string, Uint8Array>();
  hashes.forEach((hash, index) => {
    const value = bytes[index];
    if (typeof hash !== "string" || !(value instanceof Uint8Array)) {
      throw new Error("The saved vault contains an unreadable attachment.");
    }
    blobs.set(hash, value);
  });
  return { vault: { projects, sessions, blobs }, revision: revision ?? 0 };
}

function completion(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("Saving was interrupted."));
    transaction.onerror = () => {
      // A failed request aborts the whole transaction. Report its final outcome in onabort.
    };
  });
}

function writeRecords<T extends { readonly id: string }>(
  store: IDBObjectStore,
  before: readonly T[],
  after: readonly T[],
): void {
  const previous = new Map(before.map((record) => [record.id, record]));
  for (const record of after) {
    if (previous.get(record.id) !== record) store.put(record, record.id);
    previous.delete(record.id);
  }
  for (const id of previous.keys()) store.delete(id);
}

/** Each import reads the latest committed vault inside the same transaction as its writes. */
export async function updateSavedVault<T>(
  update: (vault: Vault) => { readonly vault: Vault; readonly report: T },
): Promise<SavedVault & { readonly report: T }> {
  const database = await openDatabase();
  const transaction = database.transaction(STORES, "readwrite", { durability: "strict" });
  const finished = completion(transaction);
  // Attach a rejection handler immediately, including while the read requests are pending.
  void finished.catch(() => {});
  try {
    const before = await readTransaction(transaction);
    const result = update(before.vault);
    const changed = result.vault !== before.vault;
    if (changed) {
      writeRecords(transaction.objectStore("projects"), before.vault.projects, result.vault.projects);
      writeRecords(transaction.objectStore("sessions"), before.vault.sessions, result.vault.sessions);
      const blobs = transaction.objectStore("blobs");
      for (const [hash, bytes] of result.vault.blobs) {
        if (before.vault.blobs.get(hash) !== bytes) blobs.put(bytes, hash);
      }
      for (const hash of before.vault.blobs.keys()) {
        if (!result.vault.blobs.has(hash)) blobs.delete(hash);
      }
      transaction.objectStore("meta").put(before.revision + 1, "revision");
    }
    await finished;
    return { ...result, revision: before.revision + Number(changed) };
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // The transaction may already have aborted or completed.
    }
    await finished.catch(() => {});
    throw error;
  } finally {
    database.close();
  }
}

export async function loadSavedVault(): Promise<SavedVault> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORES, "readonly");
    const finished = completion(transaction);
    void finished.catch(() => {});
    const saved = await readTransaction(transaction);
    await finished;
    return saved;
  } finally {
    database.close();
  }
}

export function storageError(error: unknown): string {
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    return "Browser storage is full. Download your unsaved input, free space, then retry.";
  }
  return "Could not save to this browser. Keep this tab open, download your unsaved input, and retry.";
}
