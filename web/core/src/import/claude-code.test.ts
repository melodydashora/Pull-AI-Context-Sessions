import { describe, expect, it } from "vitest";
import { importFile as importSourceFile } from "./import-file.ts";

const importFile = (bytes: Uint8Array, name: string) =>
  importSourceFile(bytes, name, { preserveRecords: true });

const lines = [
  {
    type: "user",
    sessionId: "synthetic-session",
    uuid: "turn-one",
    message: { role: "user", content: "Inspect this code." },
  },
  {
    type: "assistant",
    sessionId: "synthetic-session",
    uuid: "turn-two",
    parentUuid: "turn-one",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "    code\n\n" },
        { type: "tool_use", id: "task-one", name: "Agent", input: { description: "Synthetic task" } },
      ],
    },
  },
  {
    type: "user",
    sessionId: "synthetic-session",
    parentUuid: "turn-two",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "task-one",
          content: "Synthetic output",
          output_file: "not-supplied.log",
        },
      ],
    },
  },
  { type: "progress", sessionId: "synthetic-session", data: { taskId: "task-one", status: "completed" } },
];
const encode = (text: string) => new TextEncoder().encode(text);

describe("native Claude Code JSONL", () => {
  it("preserves supplied messages, code whitespace, tasks and unknown source records", () => {
    const result = importFile(
      encode(lines.map((line) => JSON.stringify(line)).join("\r\n")),
      "session.JSONL",
    );
    expect(result.outcome).toBe("imported");
    const messages = result.sessions[0]?.messages;
    expect(messages).toHaveLength(4);
    expect(messages?.[1]?.text).toBe("    code\n\n");
    for (const [index, line] of lines.entries()) {
      const original = messages?.[index]?.segments?.find((segment) => segment.type === "source_record");
      expect(JSON.parse(original?.original_json ?? "null")).toEqual(line);
      expect(original?.coverage).toContain("not reconstructed");
    }
  });
  it("rejects a malformed trailing line instead of saving a partial transcript", () => {
    expect(importFile(encode(`${JSON.stringify(lines[0])}\n{broken`), "bad.jsonl").outcome).toBe("rejected");
  });
  it("does not accept unrelated JSON lines as a Claude Code transcript", () => {
    expect(importFile(encode('{"type":"other","value":1}'), "other.jsonl").outcome).toBe("rejected");
  });
  it("keeps different source sessions separate", () => {
    const text = [lines[0], { ...lines[0], sessionId: "another-session" }]
      .map((line) => JSON.stringify(line))
      .join("\n");
    expect(importFile(encode(text), "two.jsonl").sessions).toHaveLength(2);
  });
});
