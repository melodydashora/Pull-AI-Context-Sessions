// Readable records for a context handoff. These helpers format stored data only: they never
// execute a tool, resume a task, or retrieve an attachment. Unknown fields stay visible.
import type { InterchangeSegment } from "../interchange/types.ts";

const RECORD_LABELS: ReadonlyMap<string, string> = new Map([
  ["tool_use", "Tool call"],
  ["tool_call", "Tool call"],
  ["tool_result", "Tool result"],
  ["task", "Task"],
  ["status", "Status"],
]);

/** The delimiter cannot be closed by a backtick run anywhere in the recorded content. */
function fenced(text: string, language = ""): string {
  let longest = 2;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

function jsonRecord(label: string, segment: InterchangeSegment): string {
  return `**${label}:**\n\n${fenced(JSON.stringify(segment, null, 2), "json")}`;
}

/**
 * Text is unchanged. Other JSON records retain every field, with fixed labels rather than
 * source-controlled Markdown headings. Code has a readable fence and its full JSON record:
 * the latter retains the exact stored string, including whether it ends with a line feed.
 */
export function recordSegmentMarkdown(segment: InterchangeSegment): string {
  if (segment.type === "text" && typeof segment.text === "string") return segment.text;
  if (segment.type === "code" && typeof segment.text === "string") {
    const language =
      typeof segment.language === "string" && /^[A-Za-z0-9][A-Za-z0-9_+.#-]{0,63}$/.test(segment.language)
        ? segment.language
        : "";
    // Readable fences need a framing line feed. The full record disambiguates it from a source
    // line feed and keeps the original language even when it is unsafe as a fence info string.
    return `**Code:**\n\n${fenced(segment.text, language)}\n\n${jsonRecord("Code record", segment)}`;
  }
  if (segment.type === "source_record" && typeof segment.original_json === "string") {
    const metadata = Object.fromEntries(Object.entries(segment).filter(([key]) => key !== "original_json"));
    return `**Source record:**\n\nSupplied record data; this does not prove the source exposed every task.\n\n${fenced(segment.original_json, "json")}\n\n**Source metadata:**\n\n${fenced(JSON.stringify(metadata, null, 2), "json")}`;
  }
  if (segment.type === "attachment") {
    return `**Attachment:**\n\nAttachment record only. This formatter does not retrieve or verify file bytes.\n\n${fenced(JSON.stringify(segment, null, 2), "json")}`;
  }
  return jsonRecord(RECORD_LABELS.get(segment.type) ?? "Recorded data", segment);
}

/** Stored segments are authoritative and stay in order, including intentional duplicates. */
export function messageRecordMarkdown(message: {
  readonly text: string;
  readonly segments?: readonly InterchangeSegment[] | null;
}): string {
  const segments = message.segments;
  if (segments === undefined || segments === null || segments.length === 0) return message.text;
  return segments.map(recordSegmentMarkdown).join("\n\n");
}
