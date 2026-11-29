// Synthetic records only. The opt-in importer preserves supplied data, not guessed tool outcomes.
import { describe, expect, it } from "vitest";
import {
  documentText,
  emptyVault,
  exportDocument,
  type InterchangeSegment,
  importDocument,
  webGenerator,
} from "../interchange/index.ts";
import { createSession } from "../vault/create-session.ts";
import { openFile } from "../vault/open-file.ts";
import { parseChatGPTExport } from "./chatgpt-export.ts";
import { importFile } from "./import-file.ts";
import type { ParsedMessage, ParsedSession } from "./types.ts";

const NOW = new Date("2026-11-21T00:00:00.000Z");

function bytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function parsed(value: unknown): ParsedSession {
  const session = parseChatGPTExport(value, undefined, { preserveRecords: true })?.[0];
  if (session === undefined) throw new Error("The synthetic conversation was not imported.");
  return session;
}

function source(message: { readonly segments?: readonly InterchangeSegment[] }): InterchangeSegment {
  const record = message.segments?.find((segment) => segment.type === "source_record");
  if (record === undefined) throw new Error("The source record was not retained.");
  return record;
}

function restoredRecord(message: { readonly segments?: readonly InterchangeSegment[] }): unknown {
  const original = source(message).original_json;
  if (typeof original !== "string") throw new Error("Missing recorded JSON.");
  return JSON.parse(original);
}

function messageAt(session: ParsedSession, index = 0): ParsedMessage {
  const message = session.messages[index];
  if (message === undefined) throw new Error("Missing synthetic message.");
  return message;
}

function context() {
  let next = 0;
  return {
    now: NOW,
    newId: () => `eeeeeeee-eeee-4eee-8eee-${String(++next).padStart(12, "0")}`,
  };
}

function node(id: string, text: string, parent: string | null = null) {
  return {
    id: `mapping-${id}`,
    parent,
    message: { id, author: { role: "assistant" }, content: { content_type: "text", parts: [text] } },
  };
}

describe("opt-in ChatGPT supplied records", () => {
  it("keeps the legacy default shape and behavior, and threads the option through openFile", () => {
    const input = {
      mapping: {
        prose: node("prose", "  normal prose  "),
        code: {
          message: {
            author: { role: "assistant" },
            content: { content_type: "code", text: "  print(1)\n" },
          },
        },
      },
    };
    const legacy = importFile(bytes(input), "conversations.json");
    expect(legacy.sessions[0]?.messages).toEqual([{ role: "assistant", text: "normal prose" }]);
    expect(importFile(bytes(input), "conversations.json", { preserveRecords: false })).toEqual(legacy);
    const opened = openFile(bytes(input), "conversations.json", { preserveRecords: true });
    expect(opened.route).toBe("transcript");
    if (opened.route !== "transcript") throw new Error("Wrong import route.");
    expect(opened.result.sessions[0]?.messages).toHaveLength(2);
    expect(opened.result.sessions[0]?.messages[0]?.text).toBe("  normal prose  ");
    expect(opened.result.sessions[0]?.messages[1]?.segments?.[0]).toEqual({
      type: "code",
      text: "  print(1)\n",
    });
  });

  it("keeps code content.text with its whitespace, language and full supplied record", () => {
    const code = "  if (ready) {\r\n\tprint('again');\r\n\tprint('again');\r\n  }\n\n";
    const record = {
      parent: null,
      message: {
        id: "msg-code",
        author: { role: "assistant" },
        recipient: "python",
        status: "finished_successfully",
        content: { content_type: "code", language: "python", text: code },
      },
    };
    const message = messageAt(parsed({ current_node: "call", mapping: { call: record } }));
    expect(message.text).toBe(code);
    expect(message.segments?.[0]).toEqual({ type: "code", language: "python", text: code });
    expect(source(message)).toMatchObject({
      provider: "chatgpt",
      mapping_key: "call",
      selection: "current_node_branch",
    });
    expect(restoredRecord(message)).toEqual(record);
  });

  it("keeps supplied tool results and task relationships without inventing a status or transcript", () => {
    const result = {
      id: "mapping-result",
      parent: "call",
      children: ["reply"],
      message: {
        id: "msg-result",
        author: { role: "tool", name: "shell" },
        recipient: "all",
        status: "in_progress",
        metadata: { task_id: "task-local", parent_task_id: "task-parent", external_log: "not-supplied" },
        content: { content_type: "execution_output", text: "exit code: 3\n  partial output\n" },
      },
    };
    const session = parsed({
      current_node: "result",
      mapping: { call: node("call", "Run the supplied task."), result },
    });
    const message = messageAt(session, 1);
    expect(message.role).toBe("unknown"); // Display fallback; source author remains "tool".
    expect(message.text).toBe("exit code: 3\n  partial output\n");
    expect(restoredRecord(message)).toEqual(result);
    expect(message.segments).toHaveLength(2);
  });

  it("retains every non-string part opaquely in order, including unsupported values", () => {
    const parts = [
      "start",
      { content_type: "image_asset", asset_pointer: "file-local" },
      7,
      null,
      ["x"],
      true,
      "end",
    ];
    const record = {
      message: { author: { role: "user" }, content: { content_type: "multimodal_text", parts } },
    };
    const message = messageAt(parsed({ mapping: { mixed: record } }));
    const retained = message.segments?.filter((segment) => segment.type === "supplied_part");
    expect(retained?.map((segment) => JSON.parse(String(segment.original_json)))).toEqual(parts.slice(1, -1));
    expect(message.segments?.map((segment) => segment.type)).toEqual([
      "text",
      "supplied_part",
      "supplied_part",
      "supplied_part",
      "supplied_part",
      "supplied_part",
      "text",
      "source_record",
    ]);
    expect(restoredRecord(message)).toEqual(record);
  });

  it("keeps repeated records and only the selected branch; absent external records stay absent", () => {
    const input = {
      current_node: "second",
      mapping: {
        first: node("one", "same text"),
        second: node("two", "same text", "first"),
        abandoned: node("other", "not on the selected branch", "first"),
      },
    };
    const session = parsed(input);
    expect(session.messages.map((message) => message.text)).toEqual(["same text", "same text"]);
    expect(session.messages.map((message) => source(message).mapping_key)).toEqual(["first", "second"]);
    expect(session.messages.map(restoredRecord)).toEqual([input.mapping.first, input.mapping.second]);
  });

  it("retains structural, system and unsupported selected nodes instead of silently discarding them", () => {
    const input = {
      current_node: "sys",
      mapping: {
        root: { parent: null, message: null },
        sys: {
          parent: "root",
          message: { author: { role: "system" }, content: { parts: ["recorded system text"] } },
        },
      },
    };
    const session = parsed(input);
    expect(session.messages.map((message) => message.role)).toEqual(["unknown", "system"]);
    expect(session.messages.map(restoredRecord)).toEqual([input.mapping.root, input.mapping.sys]);
    const fallback = parsed({ mapping: { unsupported: "supplied scalar node", absent: null } });
    expect(fallback.messages.map(restoredRecord)).toEqual(["supplied scalar node", null]);
    expect(source(messageAt(fallback)).selection).toBe("mapping_time_order_fallback");
  });

  it("does not mutate or retain mutable references to the source records", () => {
    const input = { mapping: { first: node("one", "original") } };
    const before = JSON.stringify(input);
    const session = parsed(input);
    expect(JSON.stringify(input)).toBe(before);
    input.mapping.first.message.content.parts[0] = "changed later";
    expect(messageAt(session).text).toBe("original");
    expect(restoredRecord(messageAt(session))).toEqual(JSON.parse(before).mapping.first);
  });

  it("keeps prototype-like mapping and record keys as data without prototype pollution", () => {
    const text =
      '{"current_node":"__proto__","mapping":{"__proto__":{"parent":null,"message":{"id":"record","author":{"role":"tool"},"content":{"parts":[{"__proto__":{"polluted":true},"constructor":"data"}]},"__proto__":{"recorded":true}}}}}';
    const input: unknown = JSON.parse(text);
    const session = parseChatGPTExport(input, text, { preserveRecords: true })?.[0];
    if (session === undefined) throw new Error("Missing prototype-key record.");
    expect(source(messageAt(session)).mapping_key).toBe("__proto__");
    expect(restoredRecord(messageAt(session))).toEqual(
      Object.getOwnPropertyDescriptor(JSON.parse(text).mapping, "__proto__")?.value,
    );
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    expect(Object.hasOwn(Object.prototype, "recorded")).toBe(false);
  });

  it("preserves source records through createSession, export and import", () => {
    const text = " \tprint('code')\r\n\u0000\ud800\n";
    const mappingKey = "code-\u0000\ud800";
    const record = {
      parent: "unavailable-parent",
      message: { id: "code-id", author: { role: "assistant" }, content: { content_type: "code", text } },
    };
    const imported = importFile(
      bytes({ current_node: mappingKey, mapping: { [mappingKey]: record } }),
      "export.json",
      { preserveRecords: true },
    );
    const conversation = imported.sessions[0];
    if (conversation === undefined) throw new Error("Missing imported conversation.");
    const session = createSession(conversation, context());
    const stored = session.messages[0];
    if (stored?.segments === null || stored === undefined) throw new Error("Missing stored segments.");
    // The readable view follows the existing string repair policy; original_json remains exact.
    expect(stored.segments?.find((segment) => segment.type === "code")?.text).toBe(
      " \tprint('code')\r\n\ufffd\n",
    );
    expect(restoredRecord({ segments: stored.segments })).toEqual(record);
    expect(JSON.parse(String(source({ segments: stored.segments }).mapping_key_json))).toBe(mappingKey);
    const vault = { ...emptyVault(), sessions: [session] };
    const exported = exportDocument(
      vault,
      { kind: "vault" },
      { now: NOW, generator: webGenerator("test") },
      { includeBytes: true },
    );
    if (!exported.ok) throw new Error("Structured records were not exportable.");
    const serialized = documentText(exported.doc);
    if (serialized === null) throw new Error("Could not encode the synthetic export.");
    const reopened = importDocument(emptyVault(), serialized, context());
    if (!reopened.ok) throw new Error("Structured records were not restorable.");
    expect(reopened.vault.sessions).toEqual([session]);
    const second = importDocument(reopened.vault, serialized, context());
    if (!second.ok) throw new Error("The same export could not be imported twice.");
    expect(second.report.counts.unchanged).toBe(1);
  });
});

it("retains deeply nested source metadata without exhausting the import call stack", () => {
  const nested = `${"[".repeat(4000)}0${"]".repeat(4000)}`;
  const original = `{"message":{"author":{"role":"assistant"},"content":{"parts":["test"]}},"metadata":${nested}}`;
  const json = `{"mapping":{"deep":${original}},"current_node":"deep"}`;
  const result = importFile(new TextEncoder().encode(json), "deep.json", { preserveRecords: true });
  expect(result.outcome).toBe("imported");
  if (result.outcome !== "imported") throw new Error("Deep record refused");
  const message = result.sessions[0]?.messages[0];
  if (message === undefined) throw new Error("Deep record lost");
  expect(source(message).original_json).toBe(original);
});
