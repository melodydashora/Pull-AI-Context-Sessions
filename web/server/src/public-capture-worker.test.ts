import { afterEach, describe, expect, it, vi } from "vitest";
import { handleCapture } from "../../worker/capture.ts";

interface CapturedDocument {
  session: {
    sessions: [
      {
        title: string;
        source_url: string;
        messages: { role: string; segments: { text?: string; original_json?: string }[] }[];
        x_capture: unknown;
      },
    ];
  };
  warnings: string[];
}

const canonical = "https://gemini.google.com/share/abcdef123456";
const request = (url: string) =>
  new Request("https://vault.example/api/public-capture", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
const html = (body: string) =>
  new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
function turn(user: string, reply: string, media?: unknown) {
  return [
    null,
    null,
    [[user, null, null, null, media ? [[null, null, null, [media]]] : []]],
    [[["reply", [reply]]]],
  ];
}
function rpc(turns: unknown[]) {
  const result = [[null, turns, [true, "Fixture conversation"], "opaque identifier"], null, true];
  return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "ujx1Bf", JSON.stringify(result)]])}\n`, {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("public share Worker", () => {
  it("follows a vetted Gemini shortlink, reads the public RPC and preserves ordered full turns and supplied media records", async () => {
    const publicFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: `${canonical.replace("/share/", "/social_preview/share/")}?tracking=remove` },
        }),
      )
      .mockResolvedValueOnce(
        rpc([turn("one", "two", { filename: "test.png" }), turn("three", "```js\ncode()\n```")]),
      );
    vi.stubGlobal("fetch", publicFetch);
    const response = await handleCapture(request("https://share.gemini.google/shortid12"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as CapturedDocument;
    expect(body.session.sessions).toHaveLength(1);
    const [session] = body.session.sessions;
    expect(session.title).toBe("Fixture conversation");
    expect(session.source_url).toBe(canonical);
    expect(session.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(session.messages.map((m) => m.segments[0]?.text)).toEqual([
      "one",
      "two",
      "three",
      "```js\ncode()\n```",
    ]);
    expect(JSON.parse(session.messages[1]?.segments[1]?.original_json ?? "")).toEqual(
      turn("one", "two", { filename: "test.png" }),
    );
    expect(session.x_capture).toMatchObject({ partial: true, warnings: body.warnings });
    expect(body.warnings).toHaveLength(1);
    expect(publicFetch).toHaveBeenCalledTimes(2);
    const [url, options] = publicFetch.mock.calls[1] ?? [];
    expect(url).toBe("https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ujx1Bf");
    expect(JSON.parse(options.body.get("f.req"))).toEqual([
      [["ujx1Bf", '[null,"abcdef123456",[4]]', null, "generic"]],
    ]);
    expect(options).toMatchObject({ credentials: "omit", redirect: "manual" });
  });
  it("reads the public ChatGPT route's inert data table and accepts the supplied root node without a parent field", async () => {
    const message = (role: string, text: string) => ({ author: { role }, content: { parts: [text] } });
    const data = {
      is_public: true,
      title: "Fixture",
      current_node: "second",
      mapping: {
        first: { id: "first", message: message("user", "question") },
        second: { id: "second", parent: "first", message: message("assistant", "answer") },
      },
    };
    const source = {
      loaderData: {
        "routes/share.$shareId.($action)": {
          sharedConversationId: "abcdef1",
          serverResponse: { type: "data", data },
        },
      },
    };
    // Encode the public route exactly as the HTML transport does: objects index both keys and values.
    const values: unknown[] = [];
    const indices = new Map<unknown, number>();
    function reference(value: unknown): number {
      const prior = indices.get(value);
      if (prior !== undefined) return prior;
      const index = values.length;
      indices.set(value, index);
      values.push(value);
      if (Array.isArray(value)) values[index] = value.map(reference);
      else if (value && typeof value === "object")
        values[index] = Object.fromEntries(
          Object.entries(value).map(([key, child]) => [`_${reference(key)}`, reference(child)]),
        );
      return index;
    }
    reference(source);
    const page = `<script>window.__reactRouterContext.streamController.enqueue(${JSON.stringify(JSON.stringify(values))})</script>`;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => Promise.resolve(html(page))),
    );
    const captured = await handleCapture(request("https://chatgpt.com/share/abcdef1"));
    expect(captured.status).toBe(200);
    const result = (await captured.json()) as CapturedDocument;
    expect(result.session.sessions[0].messages.map((m) => m.segments[0]?.text)).toEqual([
      "question",
      "answer",
    ]);
    expect((await handleCapture(request("https://chatgpt.com/share/different"))).status).toBe(422);
  });
  it("does not report an incomplete or malformed turn as a successful capture", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(rpc([turn("one", "two"), turn("three", "")])));
    const response = await handleCapture(request(canonical));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "transcript_unavailable" } });
  });
  it("does not follow a redirect outside the share provider, forward request cookies, or import titles as conversations", async () => {
    const publicFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "https://example.org/private" } }),
      )
      .mockResolvedValueOnce(html("<title>Public title</title>"));
    vi.stubGlobal("fetch", publicFetch);
    expect((await handleCapture(request("https://share.gemini.google/shortid12"))).status).toBe(422);
    expect(publicFetch).toHaveBeenCalledTimes(1);
    const withCookie = request("https://chatgpt.com/share/abcdef1");
    withCookie.headers.set("Cookie", "private=value");
    expect((await handleCapture(withCookie)).status).toBe(422);
    expect(publicFetch.mock.calls[1]?.[1].headers).toEqual({ Accept: "text/html" });
    expect((await handleCapture(request("https://gemini.google.com.example.org/share/abcdef1"))).status).toBe(
      400,
    );
    expect(publicFetch).toHaveBeenCalledTimes(2);
  });
});
