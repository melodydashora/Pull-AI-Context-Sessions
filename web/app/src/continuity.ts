import {
  dateToTimestamp,
  type Handoff,
  isHandoff,
  type JsonObject,
  type JsonValue,
  type Vault,
} from "@sessionvault/core";

export { type Handoff, sessionHandoffs } from "@sessionvault/core";

/** Input can be revised in the editor. Retrying the same storage operation cannot fix this error. */
export class HandoffError extends Error {}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameHandoff(a: Handoff, b: Handoff) {
  return a.id === b.id && a.note === b.note && a.nextStep === b.nextStep && a.messageId === b.messageId;
}

export function updateHandoff(
  vault: Vault,
  sessionId: string,
  value: Handoff,
  previous: Handoff | null,
  now: Date,
): Vault {
  const session = vault.sessions.find((s) => s.id === sessionId);
  if (!session) throw new HandoffError("This session is no longer in the vault.");
  const existing = session.extra.x_continuity;
  if (existing !== undefined && !Array.isArray(existing))
    throw new HandoffError("This session contains continuity data in a format this editor cannot change.");
  const rows: readonly JsonValue[] = existing ?? [];
  const matching = rows.filter((row) => isObject(row) && row.id === value.id);
  const current = matching[0];
  if (matching.length > 1 || (current !== undefined && !isHandoff(current)))
    throw new HandoffError("This handoff ID is already in use by an unreadable or duplicate record.");
  if (!isHandoff(value) || (previous !== null && previous.id !== value.id))
    throw new HandoffError("The handoff is missing a valid ID or field.");
  if (current !== undefined && sameHandoff(current, value)) return vault;
  if (previous === null ? current !== undefined : current === undefined || !sameHandoff(current, previous))
    throw new HandoffError(
      "This handoff changed elsewhere. Reopen the latest row before applying your edit.",
    );
  if (!value.note.trim() && !value.nextStep.trim())
    throw new HandoffError("Enter a handoff note or a next step.");
  if (value.messageId !== null && !session.messages.some((message) => message.id === value.messageId))
    throw new HandoffError("Choose a source message from this session.");
  const updatedAt = new Date(Math.max(session.updated_at.getTime() + 1, now.getTime()));
  if (dateToTimestamp(updatedAt) === null)
    throw new HandoffError("This session's modification time is outside the supported date range.");
  const entry = {
    ...current,
    id: value.id,
    note: value.note,
    nextStep: value.nextStep,
    messageId: value.messageId,
  };
  const handoffs =
    current === undefined ? [...rows, entry] : rows.map((row) => (row === current ? entry : row));
  const updated = { ...session, extra: { ...session.extra, x_continuity: handoffs }, updated_at: updatedAt };
  return { ...vault, sessions: vault.sessions.map((s) => (s === session ? updated : s)) };
}

export function handoffInput(sessionId: string, value: Handoff, previous: Handoff | null) {
  return {
    name: "unsaved-handoff.json",
    bytes: new TextEncoder().encode(JSON.stringify({ sessionId, value, previous }, null, 2)),
  };
}
