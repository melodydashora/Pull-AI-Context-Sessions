import { isJsonObject } from "./chatgpt-export.ts";
import type { ParsedMessage, ParsedSession, Role } from "./types.ts";

/**
 * Native Claude Code JSONL, not the private web-session network format.
 * Validate the entire file before importing anything. Keep each source line
 * escaped inside a record so unknown fields and task relationships survive.
 */
export function parseClaudeCodeJsonl(text: string, title: string): ParsedSession[] | null {
  const groups = new Map<string, ParsedMessage[]>();
  let recognised = false;
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isJsonObject(value) || typeof value.type !== "string") return null;
    const message = isJsonObject(value.message) ? value.message : null;
    if (
      typeof value.sessionId === "string" &&
      (value.type === "user" || value.type === "assistant") &&
      message !== null
    ) {
      recognised = true;
    }
    const key = typeof value.sessionId === "string" ? value.sessionId : "";
    const messages = groups.get(key) ?? [];
    groups.set(key, messages);
    const sourceRole = message?.role ?? value.type;
    const role: Role =
      sourceRole === "user" || sourceRole === "assistant" || sourceRole === "system" ? sourceRole : "unknown";
    const segments: NonNullable<ParsedMessage["segments"]>[number][] = [];
    const readable: string[] = [];
    const content = message?.content;
    if (typeof content === "string") {
      segments.push({ type: "text", text: content });
      readable.push(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (isJsonObject(part) && part.type === "text" && typeof part.text === "string") {
          segments.push({ type: "text", text: part.text });
          readable.push(part.text);
        } else {
          // Tool inputs/results, task output and unknown blocks remain inert.
          segments.push({ type: "supplied_part", original_json: JSON.stringify(part) });
        }
      }
    }
    segments.push({
      type: "source_record",
      provider: "claude",
      selection: "supplied_jsonl_records",
      original_json: line,
      coverage: "Only supplied records. Referenced task logs and files are not reconstructed.",
    });
    messages.push({ role, text: readable.join("\n"), segments });
  }
  if (!recognised) return null;
  return [...groups.values()].map((messages) => ({
    title: title || "Claude Code session",
    provider: "claude",
    model: "",
    sourceUrl: "",
    createdAt: null,
    summary: "",
    tags: [],
    messages,
  }));
}
