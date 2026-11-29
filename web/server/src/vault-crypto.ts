import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface EncryptedValue {
  readonly version: number;
  readonly nonce: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export interface ContentBinding {
  readonly owner: string;
  readonly record: string;
  readonly field: string;
}

function associatedData(binding: ContentBinding): Buffer {
  if (!binding.owner || !binding.record || !binding.field) throw new Error("invalid_content_binding");
  return Buffer.from(JSON.stringify(["sessionvault-content", binding.owner, binding.record, binding.field]));
}

/** No default keys, key derivation from signing secrets, or plaintext fallback. */
export function createVaultCipher(keys: ReadonlyMap<number, Uint8Array>, activeVersion: number) {
  const keyring = new Map([...keys].map(([version, key]) => [version, Buffer.from(key)]));
  if (!Number.isSafeInteger(activeVersion) || activeVersion < 1 || !keyring.has(activeVersion)) {
    throw new Error("vault_key_unavailable");
  }
  for (const [version, key] of keyring) {
    if (!Number.isSafeInteger(version) || version < 1 || key.length !== 32)
      throw new Error("vault_key_invalid");
  }
  return {
    encrypt(plaintext: Uint8Array, binding: ContentBinding): EncryptedValue {
      const key = keyring.get(activeVersion);
      if (!key) throw new Error("vault_key_unavailable");
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(associatedData(binding));
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return {
        version: activeVersion,
        nonce: nonce.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      };
    },
    decrypt(value: EncryptedValue, binding: ContentBinding): Buffer {
      const key = keyring.get(value.version);
      if (!key) throw new Error("vault_key_unavailable");
      try {
        const nonce = Buffer.from(value.nonce, "base64");
        const tag = Buffer.from(value.tag, "base64");
        if (nonce.length !== 12 || tag.length !== 16) throw new Error();
        const decipher = createDecipheriv("aes-256-gcm", key, nonce);
        decipher.setAAD(associatedData(binding));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(Buffer.from(value.ciphertext, "base64")), decipher.final()]);
      } catch {
        // Never expose the payload or crypto library diagnostics to logs/callers.
        throw new Error("vault_content_unreadable");
      }
    },
  };
}
