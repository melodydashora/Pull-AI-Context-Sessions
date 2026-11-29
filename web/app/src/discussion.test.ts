import { createSession, type VaultSession } from "@sessionvault/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askClaude, quotedRequirements, transcriptPrompt } from "./discussion.ts";

function conversation(): VaultSession {
  return createSession(
    {
      title: "Archive",
      provider: "other",
      model: "",
      sourceUrl: "",
      createdAt: null,
      summary: "",
      tags: [],
      messages: [
        { role: "user", text: "Please keep all turns.\n\n" + "```js\n// must stay source code\n```" },
        { role: "assistant", text: "You should delete them." },
      ],
    },
    { now: new Date(0), newId: () => crypto.randomUUID() },
  );
}

describe("working with a transcript", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("quotes user requests with their turn number and leaves code and suggestions out", () => {
    const rows = quotedRequirements(conversation());
    expect(rows.map(({ position, quote }) => ({ position, quote }))).toEqual([
      { position: 1, quote: "Please keep all turns." },
    ]);
  });
  it("keeps full source, follow-ups and the current question in the prompt", () => {
    const result = transcriptPrompt("WHOLE SOURCE", [{ question: "First", answer: "Second" }], "Third");
    for (const text of ["WHOLE SOURCE", "First", "Second", "Third"]) expect(result).toContain(text);
  });
  it("sends only to Anthropic and marks an output length cutoff", async () => {
    const service = vi
      .fn()
      .mockResolvedValue(
        Response.json({ content: [{ type: "text", text: "Answer" }], stop_reason: "max_tokens" }),
      );
    vi.stubGlobal("fetch", service);
    const answer = await askClaude("synthetic-secret", "model", "transcript", new AbortController().signal);
    expect(service.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages");
    expect(service.mock.calls[0]?.[1].body).not.toContain("synthetic-secret");
    expect(answer).toContain("length limit");
  });
});
