// Readable records for a context handoff. These helpers format stored data only: they never
// execute a tool, resume a task, or retrieve an attachment. Unknown fields stay visible.

import { isJsonArray, isJsonObject, type JsonObject, type JsonValue } from "../interchange/json.ts";
import type { InterchangeSegment } from "../interchange/types.ts";
import type { VaultSession } from "../interchange/vault.ts";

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

function codeMarkdown(text: string, language: JsonValue | undefined): string {
  const safeLanguage =
    typeof language === "string" && /^[A-Za-z0-9][A-Za-z0-9_+.#-]{0,63}$/.test(language) ? language : "";
  return fenced(text, safeLanguage);
}

/** The readable provider-supplied content of a tool result, task or attachment. */
function readableRecord(record: JsonObject): string {
  const kind = typeof record.type === "string" ? record.type : "";
  if (kind === "source_record") return "";
  if (kind === "code" && typeof record.text === "string") return codeMarkdown(record.text, record.language);
  if (typeof record.text === "string") return record.text;
  const content = record.output ?? record.content ?? record.result;
  let body = typeof content === "string" ? content : "";
  if (isJsonArray(content)) {
    body = content
      .flatMap((part) =>
        typeof part === "string"
          ? [part]
          : isJsonObject(part) && typeof part.text === "string"
            ? [part.text]
            : [],
      )
      .join("\n\n");
  }
  const name = typeof record.name === "string" ? record.name : "";
  const label = RECORD_LABELS.get(kind);
  if (label) {
    const details = [name, typeof record.status === "string" ? record.status : "", body].filter(Boolean);
    if (isJsonObject(record.input)) {
      for (const [key, field] of Object.entries(record.input)) {
        if (typeof field === "string" || typeof field === "number" || typeof field === "boolean")
          details.push(`${key}: ${field}`);
      }
    }
    return [label, ...details].join("\n\n");
  }
  if (body) return body;
  if (kind === "attachment" || kind === "image" || kind === "image_asset_pointer") {
    return typeof record.filename === "string" ? `[Attachment: ${record.filename}]` : "[Attachment]";
  }
  return "";
}

/** Readable content of one ordered segment, including provider-supplied tool output. */
export function transcriptSegmentMarkdown(
  segment: InterchangeSegment,
  attachments: VaultSession["attachments"] = [],
): string {
  if (segment.type === "supplied_part" && typeof segment.original_json === "string") {
    try {
      const part: JsonValue = JSON.parse(segment.original_json);
      return typeof part === "string" ? part : isJsonObject(part) ? readableRecord(part) : "";
    } catch {
      return "";
    }
  }
  if (segment.type === "attachment") {
    const filename = attachments.find((file) => file.sha256 === segment.sha256)?.filename;
    if (filename) return `[Attachment: ${filename}]`;
  }
  return readableRecord(segment);
}

const TRANSCRIPT_ROLES: ReadonlyMap<string, string> = new Map([
  ["user", "User"],
  ["assistant", "Assistant"],
  ["system", "System"],
  ["tool", "Tool"],
]);

/** Markdown for reading, copying and discussing a session. Original source records stay in the vault. */
export function sessionTranscriptMarkdown(session: VaultSession): string {
  const lines = [`# ${session.title.trim() || "Untitled"}`];
  if (session.source_url) lines.push(`Source: ${session.source_url}`);
  const capture = session.extra.x_capture;
  if (isJsonObject(capture) && capture.partial === true) {
    lines.push(
      typeof capture.coverage === "string" ? `Partial capture: ${capture.coverage}` : "Partial capture.",
    );
    if (isJsonArray(capture.warnings))
      lines.push(
        ...capture.warnings.filter((warning): warning is string => typeof warning === "string" && !!warning),
      );
  }
  for (const message of session.messages) {
    const body = message.segments?.length
      ? message.segments
          .map((part) => transcriptSegmentMarkdown(part, session.attachments))
          .filter(Boolean)
          .join("\n\n")
      : message.text;
    if (body !== "") lines.push(`## ${TRANSCRIPT_ROLES.get(message.role) ?? "Note"}\n\n${body}`);
  }
  return `${lines.join("\n\n")}\n`;
}

/**
 * Text is unchanged. Other JSON records retain every field, with fixed labels rather than
 * source-controlled Markdown headings. Code has a readable fence and its full JSON record:
 * the latter retains the exact stored string, including whether it ends with a line feed.
 */
export function recordSegmentMarkdown(segment: InterchangeSegment): string {
  if (segment.type === "text" && typeof segment.text === "string") return segment.text;
  if (segment.type === "code" && typeof segment.text === "string") {
    // Readable fences need a framing line feed. The full record disambiguates it from a source
    // line feed and keeps the original language even when it is unsafe as a fence info string.
    return `**Code:**\n\n${codeMarkdown(segment.text, segment.language)}\n\n${jsonRecord("Code record", segment)}`;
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
