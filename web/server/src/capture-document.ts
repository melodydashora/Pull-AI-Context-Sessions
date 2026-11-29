import { randomUUID } from "node:crypto";
import {
  createSession,
  documentText,
  emptyVault,
  exportDocument,
  type ParsedMessage,
  webGenerator,
} from "@sessionvault/core";

export interface CapturedPage {
  source_url: string;
  title: string;
  provider: "claude" | "chatgpt" | "gemini";
  turns: {
    id: string;
    role: string;
    segments: { type: "text" | "code"; text: string; language?: string }[];
  }[];
  source_records: { url: string; body: string }[];
  partial: boolean;
  warnings: string[];
}

/** Validate the process boundary before building a portable, repeatable capture result. */
export function captureDocument(value: unknown, now = new Date()): string {
  if (value === null || typeof value !== "object") throw new Error("invalid_capture");
  const page = value as CapturedPage;
  if (
    !["claude", "chatgpt", "gemini"].includes(page.provider) ||
    typeof page.title !== "string" ||
    typeof page.source_url !== "string" ||
    !Array.isArray(page.turns) ||
    page.turns.length === 0 ||
    page.turns.length > 5000 ||
    !Array.isArray(page.source_records) ||
    page.source_records.length > 100 ||
    typeof page.partial !== "boolean" ||
    !Array.isArray(page.warnings) ||
    page.warnings.some((warning) => typeof warning !== "string")
  )
    throw new Error("invalid_capture");
  const messages: ParsedMessage[] = page.turns.map((turn) => {
    if (!turn || typeof turn.id !== "string" || !Array.isArray(turn.segments))
      throw new Error("invalid_capture");
    const segments: { type: string; [key: string]: string }[] = turn.segments.map((segment) => {
      if (!segment || !["text", "code"].includes(segment.type) || typeof segment.text !== "string") {
        throw new Error("invalid_capture");
      }
      return {
        type: segment.type,
        text: segment.text,
        ...(typeof segment.language === "string" ? { language: segment.language } : {}),
      };
    });
    segments.push({ type: "source_record", original_json: JSON.stringify(turn), provider: page.provider });
    return {
      role:
        turn.role === "user" || turn.role === "assistant" || turn.role === "system" ? turn.role : "unknown",
      text: "",
      segments,
    };
  });
  for (const record of page.source_records) {
    if (!record || typeof record.url !== "string" || typeof record.body !== "string")
      throw new Error("invalid_capture");
    messages.push({
      role: "unknown",
      text: "",
      segments: [
        {
          type: "source_record",
          original_json: record.body,
          source_url: record.url,
          provider: page.provider,
        },
      ],
    });
  }
  const session = createSession(
    {
      title: page.title,
      provider: page.provider,
      sourceUrl: page.source_url,
      model: "",
      createdAt: null,
      summary: "",
      tags: [],
      messages,
    },
    { now, newId: randomUUID },
  );
  const captured = {
    ...session,
    extra: {
      ...session.extra,
      x_capture: {
        method: "public_page",
        partial: page.partial,
        warnings: page.warnings,
        captured_at: now.toISOString(),
        coverage:
          "Rendered conversation and code, plus observed session JSON when available. Unexposed task inputs, results and attachments are unavailable.",
      },
    },
  };
  const exported = exportDocument(
    { ...emptyVault(), sessions: [captured] },
    { kind: "session", id: captured.id },
    { now, generator: webGenerator("0.1.0") },
    { includeBytes: true },
  );
  if (!exported.ok) throw new Error("invalid_capture");
  const text = documentText(exported.doc);
  if (text === null) throw new Error("capture_too_large");
  return text;
}
