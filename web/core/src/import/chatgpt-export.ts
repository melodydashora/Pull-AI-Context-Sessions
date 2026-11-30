// ChatGPT data export, `conversations.json` (docs/import-rules.md 2.5.1 `parseChatGPTExport`,
// with the changes of W4). Reached only for a file whose extension is `json`.

import { readMappingKeyOrders } from "./json-key-order.ts";
import { normaliseText, trimFull } from "./text.ts";
import type { FileOptions, JsonObject, ParsedMessage, ParsedSession, Role } from "./types.ts";

/** True for a JSON object: not null, not an array. */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): readonly unknown[] | null {
  return Array.isArray(value) ? value : null;
}

// Reads a member the object itself has. A name that only the prototype knows, such as
// "constructor", is not a member of the file.
function member(object: JsonObject, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** First and last millisecond of the years 0001 to 9999: 0001-01-01T00:00:00.000Z, 9999-12-31T23:59:59.999Z. */
const EARLIEST_MS = -62_135_596_800_000;
const LATEST_MS = 253_402_300_799_999;

// W4 with corrections.md 3, point 5: `create_time` gives a date only when it is a finite number
// whose instant lies in the years 0001 to 9999 (the years a timestamp of the interchange format
// can have). Seconds since 1970; milliseconds kept, what lies below them cut.
function timestampOf(value: unknown): string | null {
  if (typeof value !== "number") return null;
  const milliseconds = Math.floor(value * 1000);
  if (!Number.isFinite(milliseconds) || milliseconds < EARLIEST_MS || milliseconds > LATEST_MS) return null;
  return new Date(milliseconds).toISOString();
}

// W4 with corrections.md 3, point 5: for the ORDER of nodes `message.create_time` is used
// whenever it is a finite number, also one that is far outside the years a date can have.
// Anything else, an infinite number included, counts as 0.
function messageTime(mappingNode: JsonObject): number {
  const message = member(mappingNode, "message");
  const time = isJsonObject(message) ? member(message, "create_time") : undefined;
  return typeof time === "number" && Number.isFinite(time) ? time : 0;
}

// 2.5.1: the branch that ends at `current_node`, oldest node first. W4: a set of visited ids
// stops the walk at the first repeat (D9, fixture 10), so it ends after at most one step per id.
function branchEndingAt(mapping: JsonObject, currentNode: string): JsonObject[] {
  const nodes: JsonObject[] = [];
  const visited = new Set<string>();
  let cursor: unknown = currentNode;
  while (typeof cursor === "string" && !visited.has(cursor)) {
    const node = member(mapping, cursor);
    if (!isJsonObject(node)) break;
    visited.add(cursor);
    nodes.push(node);
    cursor = member(node, "parent");
  }
  return nodes.reverse();
}

function sameKeys(textOrder: readonly string[], own: readonly string[]): boolean {
  if (textOrder.length !== own.length) return false;
  const ownSet = new Set(own);
  return textOrder.every((key) => ownSet.has(key));
}

// True for a key made of ASCII digits only: what JSON.parse may have moved to the front.
// A loop, not a pattern: a key is as long as a stranger makes it.
function isDigitsOnly(key: string): boolean {
  if (key === "") return false;
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

type KeysOfMapping = (mapping: JsonObject, conversation: number) => string[];

// W4: the keys of a conversation's `mapping` in the order of the JSON text. JSON.parse keeps
// that order unless a key looks like an array index; only then is the text read, once.
function keysInTextOrder(jsonText: string | undefined): KeysOfMapping {
  let orders: Map<number, string[]> | null = null;
  return (mapping, conversation) => {
    const own = Object.keys(mapping);
    if (jsonText === undefined || !own.some(isDigitsOnly)) return own;
    orders ??= readMappingKeyOrders(jsonText);
    const textOrder = [...new Set(orders.get(conversation) ?? [])];
    // Used only when it names exactly the keys the parsed object has.
    return sameKeys(textOrder, own) ? textOrder : own;
  };
}

// W4 "time order": a stable sort by message.create_time, ties in the order of the keys in
// the JSON text (D9, fixture 11).
function nodesByTime(mapping: JsonObject, keys: readonly string[]): JsonObject[] {
  const entries: { readonly value: JsonObject; readonly time: number; readonly position: number }[] = [];
  for (const key of keys) {
    const value = member(mapping, key);
    if (isJsonObject(value)) entries.push({ value, time: messageTime(value), position: entries.length });
  }
  // The times are finite, so their order is total; equal times fall back to the position.
  entries.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.position - b.position));
  return entries.map((entry) => entry.value);
}

const ROLES: ReadonlyMap<string, Role> = new Map<string, Role>([
  ["user", "user"],
  ["assistant", "assistant"],
  ["system", "system"],
]);

// 2.5.1: one node gives at most one message.
function messageOf(mappingNode: JsonObject): ParsedMessage | null {
  const message = member(mappingNode, "message");
  if (!isJsonObject(message)) return null;
  const author = member(message, "author");
  const content = member(message, "content");
  if (!isJsonObject(author) || !isJsonObject(content)) return null;
  const authorRole = member(author, "role");
  if (typeof authorRole !== "string") return null;
  // Only the string parts count; images and other content contribute nothing.
  const strings: string[] = [];
  for (const part of asArray(member(content, "parts")) ?? []) {
    if (typeof part === "string") strings.push(part);
  }
  // W4: W1 on the joined parts, then the full trim.
  const text = trimFull(normaliseText(strings.join("\n")));
  if (text === "") return null;
  // Any other author, a tool for example, is kept as role unknown; system messages are skipped.
  const role = ROLES.get(authorRole) ?? "unknown";
  return role === "system" ? null : { role, text };
}

interface MappingRecord {
  readonly key: string;
  readonly value: unknown;
}

/** Record mode retains even a structural or unsupported node on the selected branch. */
function recordsEndingAt(mapping: JsonObject, currentNode: string): MappingRecord[] {
  const records: MappingRecord[] = [];
  const visited = new Set<string>();
  let cursor: unknown = currentNode;
  while (typeof cursor === "string" && !visited.has(cursor) && Object.hasOwn(mapping, cursor)) {
    visited.add(cursor);
    const value = member(mapping, cursor);
    records.push({ key: cursor, value });
    cursor = isJsonObject(value) ? member(value, "parent") : undefined;
  }
  return records.reverse();
}

function recordsByTime(mapping: JsonObject, keys: readonly string[]): MappingRecord[] {
  return keys
    .map((key, position) => {
      const value = member(mapping, key);
      return { key, value, position, time: isJsonObject(value) ? messageTime(value) : 0 };
    })
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.position - b.position));
}

/**
 * A decoded JSON record, not the file's original bytes. Escaping the value protects its code,
 * control characters and source keys from the interchange reader's string-normalisation rules.
 * No source-controlled property is assigned onto another object's prototype.
 */
function recordJson(value: unknown): string {
  type Work =
    | { kind: "value"; value: unknown }
    | { kind: "text"; text: string }
    | { kind: "leave"; value: object };
  const work: Work[] = [{ kind: "value", value }];
  const pieces: string[] = [];
  const ancestors = new Set<object>();
  // File JSON can be deeper than JSON.stringify's call stack. Walk it iteratively; never run
  // source toJSON methods or assign source properties onto a destination object.
  while (work.length > 0) {
    const item = work.pop();
    if (item === undefined) break;
    if (item.kind === "text") {
      pieces.push(item.text);
      continue;
    }
    if (item.kind === "leave") {
      ancestors.delete(item.value);
      continue;
    }
    const current = item.value;
    if (
      current === null ||
      typeof current === "string" ||
      typeof current === "boolean" ||
      (typeof current === "number" && Number.isFinite(current))
    ) {
      pieces.push(JSON.stringify(current));
    } else if (typeof current === "number") {
      pieces.push(JSON.stringify({ x_unsupported_decoded_number: String(current) }));
    } else if (typeof current !== "object") {
      pieces.push(JSON.stringify({ x_unsupported_decoded_value: typeof current }));
    } else if (ancestors.has(current)) {
      // Parsed file JSON cannot be cyclic. Make unsupported direct-caller input explicit.
      pieces.push('{"x_unsupported_decoded_value":"cycle"}');
    } else {
      ancestors.add(current);
      const array = Array.isArray(current);
      const entries = array ? current.map((v, i) => [String(i), v] as const) : Object.entries(current);
      pieces.push(array ? "[" : "{");
      work.push({ kind: "leave", value: current }, { kind: "text", text: array ? "]" : "}" });
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        if (entry === undefined) continue;
        if (index < entries.length - 1) work.push({ kind: "text", text: "," });
        work.push({ kind: "value", value: entry[1] });
        if (!array) work.push({ kind: "text", text: `${JSON.stringify(entry[0])}:` });
      }
    }
  }
  return pieces.join("");
}

function recordMessageOf(record: MappingRecord, selection: string): ParsedMessage {
  const message = isJsonObject(record.value) ? member(record.value, "message") : undefined;
  const author = isJsonObject(message) ? member(message, "author") : undefined;
  const authorRole = isJsonObject(author) ? member(author, "role") : undefined;
  const role = typeof authorRole === "string" ? (ROLES.get(authorRole) ?? "unknown") : "unknown";
  const content = isJsonObject(message) ? member(message, "content") : undefined;
  const segments: NonNullable<ParsedMessage["segments"]>[number][] = [];
  const readable: string[] = [];
  if (isJsonObject(content)) {
    const contentText = member(content, "text");
    if (typeof contentText === "string") {
      if (member(content, "content_type") === "code") {
        const language = member(content, "language");
        segments.push({
          type: "code",
          text: contentText,
          ...(typeof language === "string" ? { language } : {}),
        });
      } else {
        segments.push({ type: "text", text: contentText });
      }
      readable.push(contentText);
    }
    for (const part of asArray(member(content, "parts")) ?? []) {
      if (typeof part === "string") {
        segments.push({ type: "text", text: part });
        readable.push(part);
      } else {
        segments.push({ type: "supplied_part", original_json: recordJson(part) });
      }
    }
  }
  // This is the full supplied node, not a reconstructed tool outcome or subagent transcript.
  // It includes source message id, parent/children, author, recipient, status and unknown fields.
  // Separate source records intentionally remain separate even when their text is identical.
  segments.push({
    type: "source_record",
    provider: "chatgpt",
    mapping_key: record.key,
    // Keep an escaped copy too: the reader repairs NUL/lone-surrogate characters in strings.
    mapping_key_json: recordJson(record.key),
    selection,
    original_json: recordJson(record.value),
  });
  return { role, text: readable.join("\n"), segments };
}

function titleOf(conversation: JsonObject): string {
  const title = member(conversation, "title");
  // W4: trim, then the fallback. W1 applies to every string taken out of JSON.
  const cleaned = typeof title === "string" ? trimFull(normaliseText(title)) : "";
  return cleaned === "" ? "ChatGPT conversation" : cleaned;
}

/**
 * W4. `json` is the parsed file. null: not this format. An empty list: an export without
 * any message (the caller rejects it as `no_messages`). Sessions come in file order (C9).
 *
 * The top level is an array, in which every entry that is an object with a `mapping`
 * object is a conversation and everything else is skipped (D9, fixture 09), or one such object.
 *
 * `jsonText`, when given, is the text `json` was parsed from. It is read only to order nodes
 * whose ids look like array indices; without it those follow the order of JSON.parse.
 * `preserveRecords` retains the selected mapping nodes as supplied data, including non-prose
 * content. It does not retrieve external logs or include branches outside the selection.
 */
export function parseChatGPTExport(
  json: unknown,
  jsonText?: string,
  options: Pick<FileOptions, "preserveRecords"> = {},
): ParsedSession[] | null {
  const candidates = asArray(json) ?? (isJsonObject(json) ? [json] : null);
  if (candidates === null) return null;

  const keysOf = keysInTextOrder(jsonText);
  const sessions: ParsedSession[] = [];
  let recognised = false;
  for (let index = 0; index < candidates.length; index++) {
    const conversation = candidates[index];
    if (!isJsonObject(conversation)) continue;
    const mapping = member(conversation, "mapping");
    if (!isJsonObject(mapping)) continue;
    recognised = true;

    const currentNode = member(conversation, "current_node");
    const messages: ParsedMessage[] = [];
    if (options.preserveRecords === true) {
      let records = typeof currentNode === "string" ? recordsEndingAt(mapping, currentNode) : [];
      const selection = records.length > 0 ? "current_node_branch" : "mapping_time_order_fallback";
      if (records.length === 0) records = recordsByTime(mapping, keysOf(mapping, index));
      for (const record of records) messages.push(recordMessageOf(record, selection));
    } else {
      let nodes = typeof currentNode === "string" ? branchEndingAt(mapping, currentNode) : [];
      // W4: if the walk from `current_node` collects nothing, use the time order.
      if (nodes.length === 0) nodes = nodesByTime(mapping, keysOf(mapping, index));
      for (const node of nodes) {
        const message = messageOf(node);
        if (message !== null) messages.push(message);
      }
    }
    // W12: a conversation without a message gives no session.
    if (messages.length === 0) continue;
    sessions.push({
      title: titleOf(conversation),
      provider: "chatgpt",
      model: "",
      sourceUrl: "",
      createdAt: timestampOf(member(conversation, "create_time")),
      summary: "",
      tags: [],
      messages,
    });
  }
  return recognised ? sessions : null;
}
