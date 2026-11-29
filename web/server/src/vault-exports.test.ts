import { createHash, randomUUID } from "node:crypto";
import { createSession, emptyVault, importDocument, importFile, type Vault } from "@sessionvault/core";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildSessionExport, safeOutputName } from "./vault-exports.ts";

function sample(): Vault {
  const text = [
    {
      sessionId: "synthetic",
      type: "user",
      uuid: "source-one",
      message: { role: "user", content: "Synthetic task" },
    },
    {
      sessionId: "synthetic",
      type: "assistant",
      parentUuid: "source-one",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_result",
            tool_use_id: "task-one",
            content: "Synthetic result",
            output_file: "unavailable.log",
          },
        ],
      },
    },
  ]
    .map((item) => JSON.stringify(item))
    .join("\n");
  const result = importFile(new TextEncoder().encode(text), "synthetic.jsonl", { preserveRecords: true });
  const parsed = result.sessions[0];
  if (!parsed) throw new Error("fixture_failed");
  const session = createSession(parsed, { now: new Date(), newId: randomUUID });
  const bytes = new TextEncoder().encode("supplied task file\n");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    projects: [],
    blobs: new Map([[sha256, bytes]]),
    sessions: [
      {
        ...session,
        attachments: [
          {
            kind: "file",
            sha256,
            byte_length: bytes.length,
            media_type: "text/plain",
            filename: "CON.log",
            created_at: new Date(),
            extra: {},
          },
        ],
      },
    ],
  };
}

describe("session output files", () => {
  it("downloads transcript, structured records, verified bytes, and an honest manifest", () => {
    const vault = sample();
    const session = vault.sessions[0];
    if (!session) throw new Error();
    const file = buildSessionExport(vault, session.id, "bundle");
    const zip = unzipSync(file.bytes);
    expect(strFromU8(zip["transcript.md"] ?? new Uint8Array())).toContain("Synthetic result");
    const manifest = JSON.parse(strFromU8(zip["manifest.json"] ?? new Uint8Array()));
    expect(manifest.records.length).toBeGreaterThan(0);
    expect(manifest.references).toContainEqual({ reference: "unavailable.log", status: "reference_only" });
    const attachment = manifest.attachments[0];
    expect(attachment.status).toBe("supplied");
    expect(attachment.path.split("/")).toHaveLength(2);
    expect(strFromU8(zip[attachment.path] ?? new Uint8Array())).toBe("supplied task file\n");
    const restored = importDocument(
      emptyVault(),
      JSON.parse(strFromU8(zip["session.json"] ?? new Uint8Array())),
      { now: new Date(), newId: randomUUID },
    );
    expect(restored.ok).toBe(true);
    if (restored.ok) expect(restored.vault.sessions[0]?.messages).toEqual(session.messages);
  });
  it("does not claim absent bytes are included", () => {
    const original = sample();
    const session = original.sessions[0];
    if (!session) throw new Error();
    const zip = unzipSync(buildSessionExport({ ...original, blobs: new Map() }, session.id, "bundle").bytes);
    const manifest = JSON.parse(strFromU8(zip["manifest.json"] ?? new Uint8Array()));
    expect(manifest.attachments[0].status).toBe("missing");
    expect(Object.keys(zip).some((name) => name.startsWith("files/"))).toBe(false);
  });
  it("rejects missing sessions and sanitizes unsafe file names", () => {
    expect(() => buildSessionExport(emptyVault(), randomUUID(), "json")).toThrow("not_found");
    expect(safeOutputName("CON.txt")).toBe("file_CON.txt");
    expect(safeOutputName("../../unsafe\r\n.txt")).not.toMatch(/[/\\\r\n]/);
  });
});
