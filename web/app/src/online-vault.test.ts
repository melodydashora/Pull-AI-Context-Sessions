import { emptyVault, importDocument, readDocument, sha256Hex, type Vault } from "@sessionvault/core";
import { expect, it } from "vitest";
import { importOneFile } from "./importing.ts";
import { wireDocument } from "./online-vault.ts";

it("serializes online snapshots with core interchange and keeps supplied output bytes", () => {
  const now = new Date("2026-11-21T00:00:00.000Z");
  let sequence = 0;
  const newId = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
  const source = JSON.stringify({
    type: "assistant",
    uuid: "synthetic-source-message",
    sessionId: "synthetic-session",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Synthetic supplied task output." }],
    },
    task_id: "synthetic-task",
    parent_task_id: "synthetic-parent",
    status: "completed",
  });
  const imported = importOneFile(emptyVault(), new TextEncoder().encode(source), "supplied.jsonl", {
    now: () => now,
    newId,
  });
  expect(imported.report.kind).toBe("sessions");
  const session = imported.vault.sessions[0];
  if (!session) throw new Error("Expected a synthetic imported session");
  const bytes = new TextEncoder().encode("Synthetic file contents\n");
  const hash = sha256Hex(bytes);
  const vault: Vault = {
    ...imported.vault,
    sessions: [
      {
        ...session,
        attachments: [
          {
            kind: "file",
            sha256: hash,
            media_type: "text/plain",
            byte_length: bytes.length,
            filename: "supplied-output.txt",
            created_at: now,
            extra: {},
          },
        ],
      },
    ],
    blobs: new Map([[hash, bytes]]),
  };
  const wire = wireDocument(vault);
  const serialized = JSON.stringify(wire);
  expect(serialized).toContain("synthetic-task");
  expect(serialized).toContain("synthetic-parent");
  expect(serialized).toContain("supplied-output.txt");
  const read = readDocument(JSON.parse(serialized));
  expect(read.ok).toBe(true);
  if (!read.ok) throw new Error("Interchange must be readable");
  expect(read.inlineBytes.get(hash)).toEqual(bytes);
  const restored = importDocument(emptyVault(), read.doc, { now, newId }, { bundleBlobs: read.inlineBytes });
  expect(restored.ok).toBe(true);
  if (!restored.ok) throw new Error("Interchange must be importable");
  expect(restored.vault.blobs.get(hash)).toEqual(bytes);
  const repeated = importDocument(
    restored.vault,
    read.doc,
    { now, newId },
    { bundleBlobs: read.inlineBytes },
  );
  expect(repeated.ok).toBe(true);
  if (!repeated.ok) throw new Error("Repeated transfer must be importable");
  expect(repeated.vault.sessions).toHaveLength(1);
  expect(repeated.vault.sessions[0]?.messages).toHaveLength(session.messages.length);
});

it("exports an empty online vault as valid interchange, not raw Map JSON", () => {
  expect(readDocument(wireDocument(emptyVault())).ok).toBe(true);
});
