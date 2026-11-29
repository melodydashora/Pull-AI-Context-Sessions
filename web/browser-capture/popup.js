import { captureDocument } from "./session.js";
import { publicShare } from "./share.js";

const status = document.querySelector("#status");
const details = document.querySelector("#details");
const download = document.querySelector("#download");
const button = document.querySelector("#capture");
const problems = {
  not_public_share: "Open a public ChatGPT, Claude or Gemini share URL in this tab.",
  no_readable_turns:
    "No readable conversation turns found. Wait for the public page to load, then try again.",
  blocked_by_site:
    "This provider is showing a sign-in or verification page. Open a readable public conversation to capture it.",
  share_changed: "The tab changed during capture. Open the intended share page and try again.",
  too_large: "The visible conversation exceeds the capture size limit.",
};
const warnings = {
  image_bytes_unavailable: "Image files are unavailable.",
  collapsed_content_may_be_omitted: "Collapsed content may be missing.",
  one_role_only: "Only one speaker role was visible.",
  unstable_message_identity: "Some turns changed while the page scrolled.",
  capture_size_or_turn_limit: "The capture reached its size or turn limit.",
  scroll_container_replaced: "The scrolling area changed during capture.",
  scroll_container_stuck: "Scrolling stopped before the end.",
  bottom_not_settled: "The bottom of the conversation could not be confirmed.",
  index_gaps: "Some message positions are missing.",
};
let previousUrl;
let downloadName;
download.addEventListener("click", () => {
  if (!previousUrl) return;
  const link = document.createElement("a");
  link.href = previousUrl;
  link.download = downloadName;
  link.click();
});

button.addEventListener("click", async () => {
  button.disabled = true;
  download.hidden = true;
  details.hidden = true;
  if (previousUrl) URL.revokeObjectURL(previousUrl);
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const share = publicShare(tab?.url);
    if (!share || typeof tab.id !== "number") {
      status.textContent = problems.not_public_share;
      return;
    }
    status.textContent = "Reading visible turns. Keep this popup open.";
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["capture-page.js"],
    });
    const result = frame?.result;
    if (!result || result.error || result.sourceUrl !== share.url) {
      status.textContent =
        problems[result?.error] ??
        "The conversation could not be read. Open its public share page and try again.";
      return;
    }
    const doc = captureDocument(result);
    previousUrl = URL.createObjectURL(new Blob([JSON.stringify(doc)], { type: "application/json" }));
    downloadName = `sessionvault-${doc.sessions[0].id}.session.json`;
    const count = result.turns.length;
    status.textContent = `${result.partial ? "Partial capture" : "Ready"} · ${count} visible ${count === 1 ? "turn" : "turns"}. Download the file and open it in SessionVault using Import → File.`;
    details.textContent = result.warnings
      .map((key) => warnings[key] ?? "Some page content may be unavailable.")
      .join(" ");
    details.hidden = !details.textContent;
    download.hidden = false;
  } catch {
    status.textContent = "Chrome could not read this tab. Reopen the public share page, then try again.";
  } finally {
    button.disabled = false;
  }
});
