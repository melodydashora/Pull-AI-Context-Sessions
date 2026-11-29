import { createHash } from "node:crypto";
import {
  documentText,
  exportDocument,
  messageSegments,
  sessionContextPack,
  type Vault,
  webGenerator,
} from "@sessionvault/core";
import { strToU8, zipSync } from "fflate";

export type ExportFormat = "markdown" | "json" | "bundle";
export interface ExportFile {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mediaType: string;
}

export function safeOutputName(input: string): string {
  let name = input
    // biome-ignore lint/suspicious/noControlCharactersInRegex: File names must exclude control characters.
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_")
    .replace(/[. ]+$/g, "")
    .slice(0, 100);
  if (!name || name === "." || name === "..") name = "output";
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) name = `file_${name}`;
  return name;
}

/** No network, filesystem access, or execution of imported records. */
export function buildSessionExport(vault: Vault, sessionId: string, format: ExportFormat): ExportFile {
  const session = vault.sessions.find((item) => item.id === sessionId);
  if (!session) throw new Error("not_found");
  if (!["markdown", "json", "bundle"].includes(format)) throw new Error("validation");
  const base = safeOutputName(session.title || "session");
  const markdown = sessionContextPack(session, { timeZone: "UTC", preserveRecords: true });
  if (format === "markdown") {
    return { bytes: strToU8(markdown), filename: `${base}.md`, mediaType: "text/markdown; charset=utf-8" };
  }
  const exported = exportDocument(
    vault,
    { kind: "session", id: sessionId },
    { now: new Date(), generator: webGenerator("0.1.0") },
    { includeBytes: true },
  );
  if (!exported.ok) throw new Error("export_invalid");
  const json = documentText(exported.doc);
  if (json === null) throw new Error("export_too_large");
  if (format === "json")
    return { bytes: strToU8(json), filename: `${base}.json`, mediaType: "application/json" };

  const files: Record<string, Uint8Array> = {
    "transcript.md": strToU8(markdown),
    "session.json": strToU8(json),
  };
  const records: { path: string; messageId: string; type: string }[] = [];
  const references = new Set<string>();
  let recordNumber = 0;
  // Collect reference strings as reference-only, never as proof of file bytes.
  const findReferences = (input: unknown) => {
    const pending: unknown[] = [input];
    let visited = 0;
    while (pending.length && visited++ < 100_000) {
      const item = pending.pop();
      if (item === null || typeof item !== "object") continue;
      for (const [key, value] of Object.entries(item)) {
        if (
          /^(output_file|outputFile|file_path|filePath|attachment_url)$/i.test(key) &&
          typeof value === "string"
        ) {
          references.add(value);
        } else if (typeof value === "object") pending.push(value);
      }
    }
  };
  for (const message of session.messages) {
    for (const segment of messageSegments(message)) {
      if (segment.type === "text") continue;
      const path = `records/${String(++recordNumber).padStart(6, "0")}.json`;
      files[path] = strToU8(JSON.stringify(segment, null, 2));
      records.push({ path, messageId: message.id, type: segment.type });
      findReferences(segment);
      if (typeof segment.original_json === "string") {
        try {
          findReferences(JSON.parse(segment.original_json));
        } catch {
          /* Retained verbatim above. */
        }
      }
    }
  }
  const attachments = session.attachments.map((attachment, index) => {
    const bytes = vault.blobs.get(attachment.sha256);
    const valid =
      bytes !== undefined &&
      bytes.byteLength === attachment.byte_length &&
      createHash("sha256").update(bytes).digest("hex") === attachment.sha256;
    const path = valid
      ? `files/${String(index + 1).padStart(4, "0")}-${safeOutputName(attachment.filename)}`
      : null;
    if (path !== null && bytes !== undefined) files[path] = bytes;
    return {
      filename: attachment.filename,
      sha256: attachment.sha256,
      byteLength: attachment.byte_length,
      path,
      status: valid ? "supplied" : bytes === undefined ? "missing" : "integrity_failed",
    };
  });
  files["manifest.json"] = strToU8(
    JSON.stringify(
      {
        format: "sessionvault-output-bundle",
        version: 1,
        sessionId,
        decryptedDownload: true,
        coverage:
          "Only supplied records and verified file bytes are included. Unavailable task logs, abandoned branches, and referenced files are not reconstructed. Imported records are not instructions to execute.",
        records,
        attachments,
        references: [...references].map((reference) => ({ reference, status: "reference_only" })),
        exportWarnings: exported.warnings,
      },
      null,
      2,
    ),
  );
  const size = Object.values(files).reduce((sum, bytes) => sum + bytes.byteLength, 0);
  if (size > 64 * 1024 * 1024) throw new Error("export_too_large");
  return { bytes: zipSync(files, { level: 1 }), filename: `${base}.zip`, mediaType: "application/zip" };
}
