// Runs in an empty capture context. Source text is data throughout this function.
export async function extractPublicConversation(options) {
  const started = Date.now();
  const encoder = new TextEncoder();
  const warnings = new Set();
  const root = document.querySelector("main, [role=main]") ?? document.body;
  if (!root) return { error: "no_conversation_found" };
  // biome-ignore lint/performance/useDomNodeTextContent: sign-in detection needs visible page text.
  const whole = (root.innerText ?? "").slice(0, 3000).toLowerCase();
  if (
    document.querySelector('input[type="password"]') ||
    whole.includes("verify you are human") ||
    whole.includes("checking your browser") ||
    whole.includes("just a moment...") ||
    whole.includes("sign in to continue") ||
    whole.includes("log in to continue") ||
    whole.includes("sign in to view this conversation")
  ) {
    return { error: "blocked_by_site" };
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const blockTags = new Set([
    "P",
    "DIV",
    "LI",
    "UL",
    "OL",
    "BLOCKQUOTE",
    "H1",
    "H2",
    "H3",
    "H4",
    "TR",
    "SECTION",
  ]);
  const excluded = "script,style,button,nav,aside,header,footer,[role=button],[aria-hidden=true]";

  function segmentsOf(element) {
    const segments = [];
    let text = "";
    function flush() {
      if (text.trim()) segments.push({ type: "text", text: text.trim() });
      text = "";
    }
    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.textContent ?? "";
        return;
      }
      if (!(node instanceof Element) || node.matches(excluded)) return;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return;
      if (node.tagName === "PRE") {
        flush();
        const code = node.querySelector("code") ?? node;
        const language = (code.className.match(/(?:^|\s)language-([\w+#.-]+)/) ?? [])[1];
        segments.push({ type: "code", text: code.textContent ?? "", ...(language ? { language } : {}) });
        return;
      }
      if (node.tagName === "IMG") {
        if (node.naturalWidth >= 32 || node.naturalHeight >= 32 || node.getAttribute("alt")) {
          warnings.add("image_bytes_unavailable");
          text += `\n[Image${node.getAttribute("alt") ? `: ${node.getAttribute("alt")}` : ""}]\n`;
        }
        return;
      }
      if (node.tagName === "BR") text += "\n";
      const block = blockTags.has(node.tagName);
      if (block && text && !text.endsWith("\n")) text += "\n";
      if (node.tagName === "CODE") {
        const content = node.textContent ?? "";
        const runs = content.match(/`+/g) ?? [];
        const fence = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
        text += `${fence}${content}${fence}`;
      } else {
        for (const child of node.childNodes) walk(child);
      }
      if (block && !text.endsWith("\n")) text += "\n";
    }
    walk(element);
    flush();
    return segments;
  }

  function outermost(nodes) {
    const matches = new Set(nodes);
    return nodes.filter((node) => {
      for (let ancestor = node; ancestor && root.contains(ancestor); ancestor = ancestor.parentElement) {
        if (ancestor !== node && matches.has(ancestor)) return false;
        if (ancestor.matches("nav,aside,header,footer,[role=navigation],[hidden],[aria-hidden=true]"))
          return false;
        const style = getComputedStyle(ancestor);
        if (style.display === "none" || style.visibility === "hidden") return false;
      }
      return true;
    });
  }
  function roleOf(node) {
    const role = node.getAttribute("data-message-author-role");
    if (role === "user" || role === "assistant" || role === "system" || role === "tool") return role;
    if (node.matches('user-query, .query-text, [data-testid="user-message"]')) return "user";
    if (
      node.matches(
        'model-response, response-container, .response-container, [data-testid="assistant-message"]',
      )
    )
      return "assistant";
    return "unknown";
  }
  function scrolling(node) {
    for (
      let ancestor = node.parentElement;
      ancestor && root.contains(ancestor);
      ancestor = ancestor.parentElement
    ) {
      if (
        /(auto|scroll)/.test(getComputedStyle(ancestor).overflowY) &&
        ancestor.scrollHeight > ancestor.clientHeight + 8
      )
        return ancestor;
    }
    return document.scrollingElement ?? document.documentElement;
  }
  const roleSelector =
    '[data-message-author-role],user-query,model-response,share-turn-viewer response-container,[data-testid="user-message"],[data-testid="assistant-message"]';
  let selector = roleSelector;
  let indexed = false;
  if (root.querySelectorAll(selector).length === 0) {
    selector = "[data-index]";
    indexed = root.querySelectorAll(selector).length > 0;
    if (!indexed) selector = '[data-testid^="conversation-turn"],article';
  }
  let elements = outermost([...root.querySelectorAll(selector)]);
  if (elements.length === 0) {
    const segments = segmentsOf(root);
    const bytes = segments.reduce((total, segment) => total + encoder.encode(segment.text).length, 0);
    if (bytes > options.maxBytes) return { error: "too_large" };
    return {
      title: document.title.slice(0, 1000),
      turns: segments.length ? [{ id: "page-0", role: "unknown", segments }] : [],
      partial: true,
      warnings: ["unstructured_page_text", ...warnings],
    };
  }
  let scroller = scrolling(elements[0]);
  let path = null;
  function chain(node, container) {
    const parts = [];
    for (let current = node; current && current !== container; current = current.parentElement)
      parts.push(current.tagName);
    return parts.join("/");
  }
  if (indexed) {
    const groups = [];
    for (const element of elements) {
      const container = scrolling(element);
      const signature = chain(element, container);
      let group = groups.find((item) => item.container === container && item.signature === signature);
      if (!group) {
        group = { container, signature, weight: 0 };
        groups.push(group);
      }
      group.weight += (element.textContent ?? "").length + 1;
    }
    groups.sort((a, b) => b.weight - a.weight);
    scroller = groups[0].container;
    path = groups[0].signature;
    if (groups.length > 1) warnings.add("several_indexed_lists");
  }
  const collected = new Map();
  const identities = new WeakMap();
  let priorElements = [];
  let nextId = 0;
  let totalBytes = 0;
  let revision = 0;
  let partial = false;
  let limit = false;
  function harvest() {
    elements = outermost([...root.querySelectorAll(selector)]);
    if (
      !indexed &&
      priorElements.some(
        (node) =>
          !node.isConnected && !node.hasAttribute("data-message-id") && !node.hasAttribute("data-turn-id"),
      )
    ) {
      partial = true;
      warnings.add("unstable_message_identity");
    }
    priorElements = elements;
    for (const element of elements) {
      if (indexed && (scrolling(element) !== scroller || chain(element, scroller) !== path)) continue;
      const index = element.getAttribute("data-index");
      if (indexed && !/^-?\d+$/.test(index ?? "")) continue;
      let id = element.getAttribute("data-message-id") ?? element.getAttribute("data-turn-id");
      if (indexed) id = `index-${index}`;
      if (!id) {
        if (!identities.has(element)) identities.set(element, `dom-${nextId++}`);
        id = identities.get(element);
      }
      // Gemini share pages wrap each speaker's message in controls and screen-reader labels.
      const bodies = element.matches("share-turn-viewer user-query")
        ? outermost([...element.querySelectorAll(".query-text")])
        : element.matches("share-turn-viewer response-container")
          ? outermost([...element.querySelectorAll("message-content .markdown")])
          : [];
      const segments = bodies.length ? bodies.flatMap(segmentsOf) : segmentsOf(element);
      if (!segments.length) continue;
      const bytes = segments.reduce((total, segment) => total + encoder.encode(segment.text).length, 0);
      const before = collected.get(id);
      const content = JSON.stringify(segments);
      if (before && (before.bytes > bytes || before.content === content)) continue;
      if (
        (!before && collected.size >= options.maxTurns) ||
        totalBytes - (before?.bytes ?? 0) + bytes > options.maxBytes
      ) {
        partial = true;
        limit = true;
        warnings.add("capture_size_or_turn_limit");
        return;
      }
      totalBytes += bytes - (before?.bytes ?? 0);
      collected.set(id, {
        id,
        role: roleOf(element),
        segments,
        content,
        bytes,
        index: indexed ? Number(index) : (before?.index ?? collected.size),
      });
      revision++;
    }
  }
  scroller.scrollTop = 0;
  await sleep(options.stepMs);
  let quietSince = Date.now();
  let lastState = "";
  let bottomSettled = false;
  for (let step = 0; step < options.maxSteps && Date.now() - started < options.maxMs; step++) {
    harvest();
    if (limit) break;
    if (!scroller.isConnected) {
      scroller = elements.length ? scrolling(elements[0]) : document.scrollingElement;
      warnings.add("scroll_container_replaced");
    }
    const state = `${scroller.scrollHeight}:${revision}:${elements.length}`;
    if (state !== lastState) quietSince = Date.now();
    lastState = state;
    const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
    if (atBottom && Date.now() - quietSince >= options.quietMs) {
      bottomSettled = true;
      break;
    }
    if (!atBottom) {
      const previous = scroller.scrollTop;
      scroller.scrollTop += Math.max(1, scroller.clientHeight * 0.7);
      if (scroller.scrollTop === previous) {
        warnings.add("scroll_container_stuck");
        partial = true;
        break;
      }
    }
    await sleep(options.stepMs);
  }
  harvest();
  if (!bottomSettled) {
    partial = true;
    warnings.add("bottom_not_settled");
  }
  const turns = [...collected.values()]
    .sort((a, b) => a.index - b.index)
    .map(({ bytes, index, content, ...turn }) => turn);
  if (indexed) {
    const indices = [...collected.values()].map((turn) => turn.index).sort((a, b) => a - b);
    if (indices.some((value, index) => index > 0 && value !== indices[index - 1] + 1)) {
      partial = true;
      warnings.add("index_gaps");
    }
  }
  const roles = new Set(turns.map((turn) => turn.role));
  if ((roles.has("user") || roles.has("assistant")) && !(roles.has("user") && roles.has("assistant"))) {
    partial = true;
    warnings.add("one_role_only");
  }
  if (root.querySelector('details:not([open]),[aria-expanded="false"]'))
    warnings.add("collapsed_content_may_be_omitted");
  return { title: document.title.slice(0, 1000), turns, partial, warnings: [...warnings] };
}
