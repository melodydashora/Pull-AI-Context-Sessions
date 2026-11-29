// Synthetic record evidence through the real app import and recovery/handoff paths.
import {
  documentText,
  emptyVault,
  exportDocument,
  messageRecordMarkdown,
  messageSegments,
  sessionContextPack,
  sessionTranscriptMarkdown,
  webGenerator,
} from "@sessionvault/core";
import { expect, it } from "vitest";
import { type ImportClock, importOneFile } from "./importing.ts";

function clock(): ImportClock {
  let next = 0;
  return {
    now: () => new Date("2026-11-21T00:00:00.000Z"),
    newId: () => `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`,
  };
}

it("keeps code and supplied task records through app import, recovery and the readable handoff", () => {
  const code = "def task():\n\treturn '``` nested fence'  \n";
  const mapping = {
    first: {
      id: "first",
      parent: null,
      message: {
        id: "msg-first",
        author: { role: "user" },
        content: { parts: ["same intentional message"] },
      },
    },
    call: {
      id: "call",
      parent: "first",
      message: {
        id: "msg-call",
        author: { role: "assistant" },
        recipient: "python",
        content: { content_type: "code", text: code, language: "python" },
        metadata: { task_id: "task-example", parent_task_id: "parent-example", status: "running" },
      },
    },
    result: {
      id: "result",
      parent: "call",
      message: {
        id: "msg-result",
        author: { role: "tool", name: "python" },
        content: {
          parts: [
            {
              type: "task_result",
              task_id: "task-example",
              status: "completed",
              output: "BACKGROUND_OUTPUT_EXAMPLE",
              extra: { retained: true },
            },
          ],
        },
      },
    },
    last: {
      id: "last",
      parent: "result",
      message: { id: "msg-last", author: { role: "user" }, content: { parts: ["same intentional message"] } },
    },
  };
  const source = JSON.stringify({ title: "Synthetic task example", current_node: "last", mapping });
  const c = clock();
  const imported = importOneFile(emptyVault(), new TextEncoder().encode(source), "conversations.json", c);
  expect(imported.report.kind).toBe("sessions");
  const session = imported.vault.sessions[0];
  if (session === undefined) throw new Error("No imported session");
  expect(session.messages).toHaveLength(4);
  const records = session.messages
    .flatMap((m) => messageSegments(m))
    .filter((s) => s.type === "source_record");
  expect(records).toHaveLength(4);
  expect(records.map((r) => JSON.parse(String(r.original_json)))).toEqual(Object.values(mapping));
  const codeSegment = session.messages.flatMap((m) => messageSegments(m)).find((s) => s.type === "code");
  expect(codeSegment?.text).toBe(code);
  const pack = sessionContextPack(session, { timeZone: "UTC", preserveRecords: true });
  const transcript = sessionTranscriptMarkdown(session);
  expect(transcript).toBe(
    [
      "# Synthetic task example",
      "## User",
      "same intentional message",
      "## Assistant",
      `\`\`\`\`python\n${code}\`\`\`\``,
      "## Note",
      "BACKGROUND_OUTPUT_EXAMPLE",
      "## User",
      "same intentional message\n",
    ].join("\n\n"),
  );
  expect(pack).toContain(code);
  for (const value of ["task-example", "parent-example", "BACKGROUND_OUTPUT_EXAMPLE", "completed"]) {
    expect(pack).toContain(value);
    expect(session.messages.map(messageRecordMarkdown).join("\n")).toContain(value);
  }
  // One message at each end remains two separate records even though their prose is identical.
  expect(session.messages[0]?.text).toContain("same intentional message");
  expect(session.messages[3]?.text).toContain("same intentional message");
  const exported = exportDocument(
    imported.vault,
    { kind: "vault" },
    { now: c.now(), generator: webGenerator("0.0.0-test") },
    { includeBytes: false },
  );
  if (!exported.ok) throw new Error(`Export refused: ${JSON.stringify(exported.problems)}`);
  const exportedText = documentText(exported.doc);
  if (exportedText === null) throw new Error("Serialization refused");
  const restored = importOneFile(emptyVault(), new TextEncoder().encode(exportedText), "saved-vault.json", c);
  expect(restored.report.kind).toBe("vault");
  const reopened = restored.vault.sessions[0];
  expect(reopened?.messages.map(messageSegments)).toEqual(session.messages.map(messageSegments));
  if (reopened === undefined) throw new Error("Restore lost session");
  expect(sessionContextPack(reopened, { timeZone: "UTC", preserveRecords: true })).toBe(pack);
  expect(source).toBe(JSON.stringify({ title: "Synthetic task example", current_node: "last", mapping }));
});

it("returns the unchanged vault on an unexpected import failure without exposing file content", () => {
  const vault = emptyVault();
  const source = new TextEncoder().encode("User: synthetic private example\nAssistant: example answer");
  const brokenClock = {
    ...clock(),
    newId: () => {
      throw new Error("synthetic private error detail");
    },
  };
  const imported = importOneFile(vault, source, "synthetic.txt", brokenClock);
  expect(imported.vault).toBe(vault);
  expect(imported.report).toEqual({
    kind: "refused",
    file: "synthetic.txt",
    message: "The file could not be imported. The original file was not changed.",
  });
});
