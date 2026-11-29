import { assemble, isJsonArray, isJsonObject, type JsonObject, type JsonValue } from "./json.ts";

export type Handoff = {
  readonly id: string;
  readonly note: string;
  readonly nextStep: string;
  readonly messageId: string | null;
};

export function isHandoff(value: JsonValue | undefined): value is Handoff & JsonObject {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.note === "string" &&
    typeof value.nextStep === "string" &&
    (value.messageId === null || typeof value.messageId === "string")
  );
}

function uniqueHandoffs(rows: readonly JsonValue[]) {
  const entries = new Map<string, Handoff & JsonObject>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    if (!isHandoff(row)) continue;
    if (entries.has(row.id)) duplicates.add(row.id);
    else entries.set(row.id, row);
  }
  for (const id of duplicates) entries.delete(id);
  return [...entries.values()];
}

export function sessionHandoffs(session: { readonly extra?: JsonObject }): readonly Handoff[] {
  const rows = session.extra?.x_continuity;
  return isJsonArray(rows) ? uniqueHandoffs(rows) : [];
}

/** Only recognized source links follow message IDs. Unknown rows and fields are opaque. */
function mappedRows(rows: readonly JsonValue[], ids: ReadonlyMap<string, string | number>) {
  const changes = new Map<JsonValue, JsonValue>();
  for (const row of uniqueHandoffs(rows)) {
    if (row.messageId === null) continue;
    const mapped = ids.get(row.messageId);
    if (mapped !== undefined && mapped !== row.messageId)
      changes.set(row, assemble(row, { messageId: mapped }));
  }
  return changes;
}

export function remapHandoffSources(rows: JsonValue, ids: ReadonlyMap<string, string>): JsonValue {
  if (!isJsonArray(rows) || ids.size === 0) return rows;
  const changes = mappedRows(rows, ids);
  return changes.size === 0 ? rows : rows.map((row) => changes.get(row) ?? row);
}

/** Compare by turn position; an invalid row with a numeric source is still distinct from a real link. */
export function comparableHandoffs(rows: JsonValue, messages: readonly { readonly id: string }[]): JsonValue {
  if (!isJsonArray(rows)) return rows;
  const changes = mappedRows(rows, new Map(messages.map((message, index) => [message.id, index])));
  return rows.map((row) => [changes.has(row), changes.get(row) ?? row]);
}
