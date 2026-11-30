import {
  createSession,
  emptyVault,
  exportDocument,
  type ParsedSession,
  parseChatGPTExport,
  webGenerator,
} from "@sessionvault/core";

const PAGE_LIMIT = 4 * 1024 * 1024;
const TRANSCRIPT_LIMIT = 6 * 1024 * 1024;
const encoder = new TextEncoder();
type Provider = "chatgpt" | "gemini" | "claude";
type Share = { provider: Provider; url: URL; id: string; short: boolean };

class CaptureError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function unavailable(): never {
  throw new CaptureError(
    "transcript_unavailable",
    "This share page did not supply the full conversation. Open the share in your browser and import its exported transcript or paste the conversation.",
  );
}

function shareLink(value: unknown): Share {
  if (typeof value !== "string" || value.length > 2048 || value.includes("\\")) throw new Error("link");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw new Error("link");
  const short = url.hostname === "share.gemini.google" || url.hostname === "g.co";
  let provider: Provider;
  let path: RegExp;
  switch (url.hostname) {
    case "chatgpt.com":
    case "chat.openai.com":
      provider = "chatgpt";
      path = /^\/share\/([A-Za-z0-9_-]{6,128})\/?$/;
      break;
    case "claude.ai":
      provider = "claude";
      path = /^\/share\/([A-Za-z0-9_-]{6,128})\/?$/;
      break;
    case "gemini.google.com":
      provider = "gemini";
      path = /^\/(?:social_preview\/)?share\/([A-Za-z0-9_-]{6,128})\/?$/;
      break;
    case "g.co":
      provider = "gemini";
      path = /^\/gemini\/share\/([A-Za-z0-9_-]{6,128})\/?$/;
      break;
    case "share.gemini.google":
      provider = "gemini";
      path = /^\/([A-Za-z0-9_-]{6,128})\/?$/;
      break;
    default:
      throw new Error("link");
  }
  const id = path.exec(url.pathname)?.[1];
  if (!id) throw new Error("link");
  url.search = "";
  url.hash = "";
  if (url.hostname === "gemini.google.com") url.pathname = `/share/${id}`;
  return { provider, url, id, short };
}

async function readText(message: Response | Request, limit: number) {
  if (Number(message.headers.get("content-length")) > limit)
    throw new CaptureError(
      "too_large",
      "This input is too large for link capture. Import the exported conversation file.",
      413,
    );
  if (!message.body) return "";
  const reader = message.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit)
        throw new CaptureError(
          "too_large",
          "This input is too large for link capture. Import the exported conversation file.",
          413,
        );
      chunks.push(decoder.decode(value, { stream: true }));
    }
    return chunks.join("") + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function fetchPage(initial: Share, signal: AbortSignal) {
  let share = initial;
  for (let hop = 0; hop <= 4; hop++) {
    // Gemini's public transcript operation takes the canonical share ID directly.
    // The share landing HTML is a locale-dependent app shell or social preview.
    if (share.provider === "gemini" && !share.short) return { share, html: "" };
    const response = await fetch(share.url.href, {
      headers: { Accept: "text/html" },
      redirect: "manual",
      signal,
      credentials: "omit",
      cache: "no-store",
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const nextUrl = response.headers.get("location");
      if (!nextUrl) redirectUnavailable(share);
      let next: Share;
      try {
        next = shareLink(new URL(nextUrl, share.url).href);
      } catch {
        redirectUnavailable(share);
      }
      if (next.provider !== initial.provider || (!share.short && (next.short || next.id !== share.id)))
        redirectUnavailable(share);
      share = next;
      continue;
    }
    if (share.short) {
      await response.body?.cancel();
      throw new CaptureError(
        `gemini_short_http_${response.status}`,
        "Gemini did not resolve the short link. Open the share and paste its full gemini.google.com/share address.",
      );
    }
    if (
      response.status !== 200 ||
      !response.headers.get("content-type")?.toLowerCase().includes("text/html")
    ) {
      await response.body?.cancel();
      unavailable();
    }
    return { share, html: await readText(response, PAGE_LIMIT) };
  }
  return redirectUnavailable(share);
}

function redirectUnavailable(share: Share): never {
  if (share.provider === "gemini")
    throw new CaptureError(
      "gemini_redirect_unavailable",
      "Gemini did not redirect to a supported public share. Open the share and paste its full gemini.google.com/share address.",
    );
  return unavailable();
}

function finish(parsed: ParsedSession, share: Share, coverage: string, warnings: string[]) {
  const now = new Date();
  const session = createSession(
    { ...parsed, sourceUrl: share.url.href },
    { now, newId: () => crypto.randomUUID() },
  );
  const captured = {
    ...session,
    extra: {
      ...session.extra,
      x_capture: {
        method: "public_share",
        partial: warnings.length > 0,
        warnings,
        coverage,
        captured_at: now.toISOString(),
      },
    },
  };
  const output = exportDocument(
    { ...emptyVault(), sessions: [captured] },
    { kind: "session", id: captured.id },
    { now, generator: webGenerator("0.1.0") },
    { includeBytes: true },
  );
  if (!output.ok) unavailable();
  const body = JSON.stringify({ session: output.doc, warnings });
  if (encoder.encode(body).byteLength > 12 * 1024 * 1024)
    throw new CaptureError(
      "too_large",
      "The conversation exceeds the link capture limit. Import its exported file.",
      413,
    );
  return new Response(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function handleCapture(request: Request): Promise<Response> {
  try {
    if (request.method !== "POST")
      throw new CaptureError("method", "Use POST to capture a public share.", 405);
    if (
      request.headers.get("sec-fetch-site") === "cross-site" ||
      (request.headers.get("origin") && request.headers.get("origin") !== new URL(request.url).origin)
    )
      throw new CaptureError("origin", "Open SessionVault directly to capture a link.", 403);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      throw new CaptureError("json", "Send a JSON object with the public share URL.", 415);
    let initial: Share;
    try {
      const body = JSON.parse(await readText(request, 8192));
      initial = shareLink(body.url);
    } catch (error) {
      if (error instanceof CaptureError) throw error;
      throw new CaptureError("invalid_link", "Use a public ChatGPT, Claude or Gemini share link.", 400);
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
    const { share, html } = await fetchPage(initial, signal);
    return await capturePage(share, html, signal);
  } catch (failure) {
    const error =
      failure instanceof CaptureError
        ? failure
        : new CaptureError(
            "provider_unavailable",
            "The share provider did not return a usable conversation. Try again or import a transcript file.",
            502,
          );
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: error.status,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          ...(error.status === 405 ? { Allow: "POST" } : {}),
        },
      },
    );
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function chatGptPage(share: Share, html: string) {
  // Read a JSON string literal only. Provider JavaScript and imported content remain inert.
  const marker = /<script\b[^>]{0,1024}>\s*window\.__reactRouterContext\.streamController\.enqueue\(\s*"/gi;
  for (const match of html.matchAll(marker)) {
    const start = match.index + match[0].length - 1;
    let end = start + 1;
    while (end < html.length && html[end] !== '"') {
      if (html[end] === "\\") end++;
      end++;
    }
    if (end === html.length) unavailable();
    const chunk: unknown = JSON.parse(html.slice(start, end + 1));
    if (typeof chunk !== "string" || !chunk.startsWith("[")) continue;
    const values: unknown = JSON.parse(chunk.split("\n", 1)[0] ?? "");
    if (!Array.isArray(values) || !object(values[0])) continue;
    const indexOfField = new Map<string, number>();
    values.forEach((v, i) => {
      if (typeof v === "string") indexOfField.set(v, i);
    });
    const field = (o: unknown, key: string) => {
      if (!object(o)) return;
      const index = o[`_${indexOfField.get(key)}`];
      if (typeof index === "number" && index >= 0) return values[index];
    };
    const loader = field(values[0], "loaderData");
    const route = field(loader, "routes/share.$shareId.($action)");
    if (field(route, "sharedConversationId") !== share.id) continue;
    const server = field(route, "serverResponse");
    const data = field(server, "data");
    if (field(server, "type") !== "data" || field(data, "is_public") !== true) unavailable();
    const rawMapping = field(data, "mapping");
    const title = field(data, "title");
    const last = field(data, "current_node");
    if (!object(rawMapping) || typeof last !== "string" || typeof title !== "string") unavailable();
    // The table represents JSON values with numeric references. Decode only the public
    // conversation mapping and reject unknown/special reference types or cyclic graphs.
    const ancestors = new Set<number>();
    let nodes = 0;
    let stringUnits = 0;
    function decode(index: unknown): unknown {
      if (index === -5) return null;
      if (
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= valuesList.length ||
        ancestors.has(index) ||
        ancestors.size >= 90 ||
        ++nodes > 200_000
      )
        unavailable();
      const v = valuesList[index];
      if (typeof v === "string") {
        stringUnits += v.length;
        if (stringUnits > 2 * 1024 * 1024) unavailable();
        return v;
      }
      if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
      ancestors.add(index);
      try {
        if (Array.isArray(v)) return v.map(decode);
        if (object(v)) return decodeObject(v);
        unavailable();
      } finally {
        ancestors.delete(index);
      }
    }
    function decodeObject(v: Record<string, unknown>): Record<string, unknown> {
      const result: Record<string, unknown> = Object.create(null);
      for (const [k, ref] of Object.entries(v)) {
        if (!/^_\d+$/.test(k)) unavailable();
        const key = valuesList[Number(k.slice(1))];
        if (typeof key !== "string") unavailable();
        result[key] = decode(ref);
      }
      return result;
    }
    const valuesList: unknown[] = values;
    const mapping = decodeObject(rawMapping);
    const branch = new Set<string>();
    let id: unknown = last;
    while (typeof id === "string") {
      const node = mapping[id];
      if (!object(node) || branch.has(id)) unavailable();
      branch.add(id);
      id = node.parent;
    }
    if ((id !== null && id !== undefined) || !branch.size || branch.size > 5000) unavailable();
    const parsed = parseChatGPTExport(
      { mapping, current_node: last, title, create_time: field(data, "create_time") },
      undefined,
      { preserveRecords: true },
    )?.[0];
    if (
      !parsed?.messages.some((m) => m.role === "user" && m.text.trim()) ||
      !parsed.messages.some((m) => m.role === "assistant" && m.text.trim())
    )
      unavailable();
    // Curated share viewers display the current branch. Preserve additional supplied mapping nodes as records.
    const extra = Object.entries(mapping).filter(([key]) => !branch.has(key));
    const more = extra.length
      ? [
          {
            role: "unknown" as const,
            text: "",
            segments: extra.map(([key, node]) => ({
              type: "source_record",
              mapping_key: key,
              provider: "chatgpt",
              selection: "other_supplied_branch",
              original_json: JSON.stringify(node),
            })),
          },
        ]
      : [];
    return finish(
      { ...parsed, messages: [...parsed.messages, ...more] },
      share,
      "The public share supplied its conversation mapping. The current branch is in transcript order. Supplied source records are included.",
      [],
    );
  }
  return unavailable();
}

function entry(value: unknown, ...indices: number[]): unknown {
  for (const index of indices) {
    if (!Array.isArray(value)) return undefined;
    value = value[index];
  }
  return value;
}

// Anonymous Gemini share pages request this one read-only operation to render their transcript.
// All transport details except the validated public share ID are fixed here.
const GEMINI_SHARE_RPC = "ujx1Bf";
const GEMINI_SHARE_ENDPOINT = `https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=${GEMINI_SHARE_RPC}`;

async function geminiPage(share: Share, signal: AbortSignal) {
  if (share.short || share.url.hostname !== "gemini.google.com") redirectUnavailable(share);
  const parameters = JSON.stringify([null, share.id, [4]]);
  const response = await fetch(GEMINI_SHARE_ENDPOINT, {
    method: "POST",
    redirect: "manual",
    credentials: "omit",
    cache: "no-store",
    signal,
    body: new URLSearchParams({
      "f.req": JSON.stringify([[[GEMINI_SHARE_RPC, parameters, null, "generic"]]]),
    }),
  });
  if (
    response.status !== 200 ||
    !response.headers.get("content-type")?.toLowerCase().startsWith("application/json")
  ) {
    await response.body?.cancel();
    throw new CaptureError(
      `gemini_share_http_${response.status}`,
      "Gemini did not supply a public transcript to the capture service. Open the share in your browser to capture or copy it.",
    );
  }
  const text = await readText(response, TRANSCRIPT_LIMIT);
  if (!text.startsWith(")]}'\n")) unavailable();
  for (const line of text.split("\n")) {
    if (!line.startsWith("[[")) continue;
    const rows: unknown = JSON.parse(line);
    if (!Array.isArray(rows)) unavailable();
    for (const row of rows) {
      if (entry(row, 0) !== "wrb.fr" || entry(row, 1) !== GEMINI_SHARE_RPC) continue;
      const inner = entry(row, 2);
      if (typeof inner !== "string") unavailable();
      const data: unknown = JSON.parse(inner);
      const pairs = entry(data, 0, 1);
      const title = entry(data, 0, 2, 1);
      if (!Array.isArray(pairs) || !pairs.length || pairs.length > 2500) unavailable();
      const messages: ParsedSession["messages"][number][] = [];
      const warnings = new Set<string>();
      for (const pair of pairs) {
        const user = entry(pair, 2, 0, 0);
        const answers = entry(pair, 3, 0);
        if (!Array.isArray(answers) || answers.length !== 1) unavailable();
        const assistant = entry(answers, 0, 1, 0);
        if (typeof user !== "string" || !user.trim() || typeof assistant !== "string" || !assistant.trim())
          unavailable();
        const userSegments: NonNullable<ParsedSession["messages"][number]["segments"]>[number][] = [
          { type: "text", text: user },
        ];
        const media = entry(pair, 2, 0, 4, 0, 3);
        if (Array.isArray(media) && media.length) {
          warnings.add(
            "This share includes a separately hosted attachment. Its source record is preserved. Its file bytes are unavailable in this capture.",
          );
          for (const item of media)
            userSegments.push({
              type: "supplied_part",
              provider: "gemini",
              description: "Public attachment metadata",
              original_json: JSON.stringify(item),
            });
        }
        messages.push({ role: "user", text: user, segments: userSegments });
        messages.push({
          role: "assistant",
          text: assistant,
          segments: [
            { type: "text", text: assistant },
            { type: "source_record", provider: "gemini", original_json: JSON.stringify(pair) },
          ],
        });
      }
      return finish(
        {
          title: typeof title === "string" && title.trim() ? title.trim() : "Gemini conversation",
          provider: "gemini",
          model: "",
          sourceUrl: share.url.href,
          createdAt: null,
          summary: "",
          tags: [],
          messages,
        },
        share,
        "All user and assistant messages in the public share response, in order, with original turn records and Markdown. Files hosted separately are not downloaded.",
        [...warnings],
      );
    }
  }
  return unavailable();
}

function capturePage(share: Share, html: string, signal: AbortSignal) {
  if (share.provider === "gemini") return geminiPage(share, signal);
  if (share.provider === "chatgpt") return chatGptPage(share, html);
  return unavailable();
}
