import {
  emptyVault,
  importDocument,
  type JsonObject,
  sessionContextPack,
  type VaultSession,
} from "@sessionvault/core";
import { expect, it } from "vitest";
import { type Handoff, HandoffError, sessionHandoffs, updateHandoff } from "./continuity.ts";
import { importOneFile } from "./importing.ts";
import { wireDocument } from "./online-vault.ts";

const now = new Date("2026-11-21T00:00:00.000Z");
const clock = { now: () => now, newId: () => crypto.randomUUID() };

function fixture(extra: JsonObject = {}) {
  const input = new TextEncoder().encode("User: Keep the original transcript.\nAssistant: Agreed.");
  const { vault } = importOneFile(emptyVault(), input, "test.txt", clock);
  const session = vault.sessions[0];
  if (!session) throw new Error("Missing test session");
  const message = session.messages[0];
  if (!message) throw new Error("Missing test message");
  const value: Handoff = {
    id: "handoff-1",
    note: "Keep the signed copy.",
    nextStep: "Verify it.",
    messageId: message.id,
  };
  return { vault: { ...vault, sessions: [{ ...session, extra }] }, session, value };
}

it("keeps the source message, exact transcript, and continuity rows through a vault backup and restore", () => {
  const { vault, session, value } = fixture({ x_other: "unchanged" });
  const saved = updateHandoff(vault, session.id, value, null, now);
  const bytes = new TextEncoder().encode(JSON.stringify(wireDocument(saved)));
  const restored = importOneFile(emptyVault(), bytes, "backup.json", clock);
  expect(restored.report.kind).toBe("vault");
  const reopened = restored.vault.sessions[0];
  if (!reopened) throw new Error("Missing restored session");
  expect(sessionHandoffs(reopened)).toEqual([value]);
  expect(reopened.messages).toEqual(session.messages);
  expect(reopened.extra.x_other).toBe("unchanged");
  expect(reopened.updated_at.getTime()).toBeGreaterThan(session.updated_at.getTime());
  expect(reopened.created_at).toEqual(session.created_at);
});

it("makes a retried create or edit idempotent, rejects stale edits, and updates independent rows", () => {
  const { vault, session, value } = fixture();
  const created = updateHandoff(vault, session.id, value, null, now);
  expect(updateHandoff(created, session.id, value, null, now)).toBe(created);
  const changed = { ...value, note: "Signed copy verified." };
  const edited = updateHandoff(created, session.id, changed, value, now);
  expect(updateHandoff(edited, session.id, changed, value, now)).toBe(edited);
  expect(() => updateHandoff(edited, session.id, { ...value, note: "Stale draft" }, value, now)).toThrow(
    /changed elsewhere/,
  );
  const other = { ...value, id: "handoff-2", messageId: null };
  const withOther = updateHandoff(created, session.id, other, null, now);
  const latest = updateHandoff(withOther, session.id, changed, value, now);
  expect(sessionHandoffs(latest.sessions[0] as VaultSession)).toEqual([changed, other]);
});

it("rejects a missing source message and session", () => {
  const { vault, session, value } = fixture();
  expect(() => updateHandoff(vault, session.id, { ...value, messageId: "absent" }, null, now)).toThrow(
    /source message/,
  );
  expect(() => updateHandoff(vault, "absent", value, null, now)).toThrow(HandoffError);
});

it("preserves unknown rows and properties on edit and refuses to overwrite an unfamiliar extension", () => {
  const unknown = { id: "future-row", supplied: [true, null] };
  const { vault, session, value } = fixture();
  const row = { ...value, x_future: { nested: 42 } };
  const original = { ...session, extra: { x_continuity: [unknown, row] } };
  const changed = { ...value, nextStep: "Archive it." };
  const edited = updateHandoff({ ...vault, sessions: [original] }, session.id, changed, value, now);
  expect(edited.sessions[0]?.extra.x_continuity).toEqual([unknown, { ...changed, x_future: row.x_future }]);
  expect(sessionHandoffs(original)).toEqual([row]);
  for (const data of [null, "future-format", { format: 3 }]) {
    const older = { ...session, extra: { x_continuity: data } };
    expect(sessionHandoffs(older)).toEqual([]);
    expect(() => updateHandoff({ ...vault, sessions: [older] }, session.id, value, null, now)).toThrow(
      /format/,
    );
  }
});

it("carries labeled notes into record-preserving context packs and follows reassigned source IDs", () => {
  const { vault, session, value } = fixture();
  const saved = updateHandoff(vault, session.id, value, null, now);
  const wire = wireDocument(saved);
  const other = { ...session, id: crypto.randomUUID() };
  const imported = importDocument({ ...vault, sessions: [other] }, wire, { now, newId: clock.newId });
  if (!imported.ok) throw new Error("Import failed");
  const added = imported.vault.sessions.find((candidate) => candidate.id === session.id);
  if (!added) throw new Error("Session missing");
  const turn = added.messages[0];
  if (!turn) throw new Error("Session missing source message");
  expect(turn.id).not.toBe(value.messageId);
  expect(sessionHandoffs(added)[0]?.messageId).toBe(turn.id);
  const recordOptions = { timeZone: "UTC", preserveRecords: true };
  const pack = sessionContextPack(added, recordOptions);
  expect(pack).toContain("## Continuity Table");
  expect(pack).toContain("**Source:** Turn 1");
  expect(pack).toContain(`**User note:** ${value.note}`);
  expect(pack).toContain(`**Next step:** ${value.nextStep}`);
  const originalPack = sessionContextPack(session, recordOptions);
  expect(pack.slice(pack.indexOf("## Transcript"))).toBe(
    originalPack.slice(originalPack.indexOf("## Transcript")),
  );
  expect(sessionContextPack(added, { timeZone: "UTC" })).not.toContain("## Continuity Table");
  const repeated = importDocument(imported.vault, wire, { now, newId: clock.newId });
  if (!repeated.ok) throw new Error("Repeated import failed");
  expect(repeated.report.sessions[0]?.outcome).toBe("unchanged");
});
