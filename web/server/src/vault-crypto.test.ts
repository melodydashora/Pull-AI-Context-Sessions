import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createVaultCipher } from "./vault-crypto.ts";

const binding = { owner: "synthetic-owner", record: "synthetic-record", field: "content" };
describe("encrypted vault content boundary", () => {
  it("uses fresh nonces and round-trips bytes without storing plaintext", () => {
    const cipher = createVaultCipher(new Map([[1, randomBytes(32)]]), 1);
    const input = Buffer.from("synthetic private transcript");
    const first = cipher.encrypt(input, binding);
    expect(cipher.encrypt(input, binding).nonce).not.toBe(first.nonce);
    expect(JSON.stringify(first)).not.toContain(input.toString());
    expect(cipher.decrypt(first, binding)).toEqual(input);
  });
  it("rejects another owner, record, field and modified ciphertext", () => {
    const cipher = createVaultCipher(new Map([[1, randomBytes(32)]]), 1);
    const value = cipher.encrypt(Buffer.from("synthetic"), binding);
    for (const field of ["owner", "record", "field"] as const) {
      expect(() => cipher.decrypt(value, { ...binding, [field]: "different" })).toThrow(
        "vault_content_unreadable",
      );
    }
    expect(() =>
      cipher.decrypt({ ...value, ciphertext: Buffer.from("tampered").toString("base64") }, binding),
    ).toThrow("vault_content_unreadable");
  });
  it("retains old-key readability through rotation and fails when a key is missing", () => {
    const oldKey = randomBytes(32);
    const value = createVaultCipher(new Map([[1, oldKey]]), 1).encrypt(Buffer.from("synthetic"), binding);
    const nextKey = randomBytes(32);
    const rotated = createVaultCipher(
      new Map([
        [1, oldKey],
        [2, nextKey],
      ]),
      2,
    );
    expect(rotated.decrypt(value, binding).toString()).toBe("synthetic");
    expect(rotated.encrypt(Buffer.from("new"), binding).version).toBe(2);
    expect(() => createVaultCipher(new Map([[2, nextKey]]), 2).decrypt(value, binding)).toThrow(
      "vault_key_unavailable",
    );
    expect(() => createVaultCipher(new Map(), 1)).toThrow("vault_key_unavailable");
  });
});
