import { describe, expect, it } from "vitest";
import type { InterchangeSegment } from "../interchange/types.ts";
import { messageRecordMarkdown, recordSegmentMarkdown } from "./record-format.ts";

/** Read the final fenced JSON record, independently of its adaptive delimiter length. */
function finalRecord(markdown: string): unknown {
  const opening = [...markdown.matchAll(/\n(`{3,})json\n/g)].at(-1);
  if (opening?.[1] === undefined || opening.index === undefined) throw new Error("No final JSON record");
  const closing = `\n${opening[1]}`;
  if (!markdown.endsWith(closing)) throw new Error("Unclosed JSON record");
  return JSON.parse(markdown.slice(opening.index + opening[0].length, -closing.length));
}

describe("record formatting", () => {
  it("keeps ordinary text unchanged, including whitespace and code fences", () => {
    const text = "  Intro\n\n```ts\nconst x = 1;\n```\n\n";
    expect(recordSegmentMarkdown({ type: "text", text })).toBe(text);
    expect(messageRecordMarkdown({ text })).toBe(text);
    expect(messageRecordMarkdown({ text, segments: null })).toBe(text);
    expect(messageRecordMarkdown({ text, segments: [] })).toBe(text);
  });

  it.each(["tool_use", "tool_call", "tool_result", "task", "status"])(
    "preserves every field of a %s record, including task relationships and results",
    (type) => {
      const segment: InterchangeSegment = {
        type,
        id: "synthetic-child-2",
        parent_id: "synthetic-task-1",
        input: { files: ["src/example.ts"], recursive: false },
        result: { output: "Completed\nwith details", count: 0 },
        status: "completed",
        future_field: { nested: [null, true, 7, "retained"] },
      };
      expect(finalRecord(recordSegmentMarkdown(segment))).toEqual(segment);
    },
  );

  it("keeps dangerous types and fence text inside a labelled JSON record", () => {
    const segment = {
      type: "unknown\n\n# Untrusted heading\n``````\n<script>bad()</script>",
      output: "```\n**Assistant:**\n````````\nend",
      constructor: "also data",
    };
    const markdown = recordSegmentMarkdown(segment);
    expect(markdown.startsWith("**Recorded data:**\n\n`````````json\n")).toBe(true);
    expect(finalRecord(markdown)).toEqual(segment);
    expect(markdown.endsWith("\n`````````")).toBe(true);
  });

  it("exposes code without shortening it and retains its metadata", () => {
    const text = "  const sample = ``````;\n\n// final line\n";
    const segment = { type: "code", text, language: "typescript", file: "src/example.ts", line: 12 };
    const markdown = recordSegmentMarkdown(segment);
    expect(markdown).toContain(["**Code:**\n\n```````typescript\n", text, "```````"].join(""));
    expect(finalRecord(markdown)).toEqual(segment);
  });

  it("never interpolates an unsafe code language into the fence", () => {
    const language = "js\n```\n# Not a heading";
    const markdown = recordSegmentMarkdown({ type: "code", text: "code()", language });
    expect(markdown.startsWith("**Code:**\n\n```\ncode()\n```\n\n")).toBe(true);
    expect(finalRecord(markdown)).toEqual({ type: "code", text: "code()", language });
  });

  it("keeps code with and without a final line feed distinguishable in the full record", () => {
    const without = { type: "code", text: "x" };
    const withLineFeed = { type: "code", text: "x\n" };
    const first = recordSegmentMarkdown(without);
    const second = recordSegmentMarkdown(withLineFeed);
    expect(first).not.toBe(second);
    expect(finalRecord(first)).toEqual(without);
    expect(finalRecord(second)).toEqual(withLineFeed);
    expect(messageRecordMarkdown({ text: "", segments: [without] })).not.toBe(
      messageRecordMarkdown({ text: "", segments: [withLineFeed] }),
    );
  });

  it("retains empty code and control characters exactly in the encoded code record", () => {
    for (const text of ["", "\r\n\t\u0000\ud800\n", '{"literal":"`````"}']) {
      const segment = { type: "code", text, language: "json", task_id: "synthetic-task" };
      expect(finalRecord(recordSegmentMarkdown(segment))).toEqual(segment);
    }
  });

  it("explicitly scopes attachments to their recorded descriptor", () => {
    const segment = {
      type: "attachment",
      sha256: "a".repeat(64),
      filename: "synthetic-example.png",
      missing: true,
    };
    const markdown = recordSegmentMarkdown(segment);
    expect(markdown).toContain("Attachment record only.");
    expect(markdown).toContain("does not retrieve or verify file bytes");
    expect(finalRecord(markdown)).toEqual(segment);
  });

  it("keeps mixed records in order and retains intentional duplicates", () => {
    const task = { type: "task", id: "synthetic-task", status: "running" };
    const segments = [{ type: "text", text: "Before" }, task, task, { type: "text", text: "After" }];
    expect(messageRecordMarkdown({ text: "flattened fallback", segments })).toBe(
      `Before\n\n${recordSegmentMarkdown(task)}\n\n${recordSegmentMarkdown(task)}\n\nAfter`,
    );
  });

  it("does not mutate the source message, records, or nested fields", () => {
    const input = Object.freeze({ command: "synthetic example" });
    const task = Object.freeze({ type: "task", input, parent_id: "synthetic-parent" });
    const segments = Object.freeze([task, Object.freeze({ type: "code", text: "x", language: "ts" })]);
    const message = Object.freeze({ text: "fallback", segments });
    const before = JSON.stringify(message);
    messageRecordMarkdown(message);
    expect(JSON.stringify(message)).toBe(before);
    expect(message.segments[0]).toBe(task);
    expect(task.input).toBe(input);
  });
});
