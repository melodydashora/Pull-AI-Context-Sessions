import { captureDocument } from "./session.js";
import { publicShare } from "./share.js";

const vaultOrigin = "https://sessionvault-continuity.tinytortoise32.chatgpt.site";
const pause = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
const shortGemini = (raw) => /^https:\/\/share\.gemini\.google\/[A-Za-z0-9_-]+\/?$/.test(raw);
let inFlight = false;

async function readShare(raw) {
  if (typeof raw !== "string" || (!publicShare(raw) && !shortGemini(raw)))
    return { error: "Enter a supported public conversation link." };
  const tab = await chrome.tabs.create({ url: raw, active: true });
  let expected = publicShare(raw);
  let latest;
  const deadline = Date.now() + 70000;
  while (Date.now() < deadline) {
    await pause(750);
    let current;
    try {
      current = await chrome.tabs.get(tab.id);
    } catch {
      return { error: "The conversation tab was closed." };
    }
    if (current.status !== "complete") continue;
    const destination = current.url && publicShare(current.url);
    if (!destination || (!expected && destination.provider !== "gemini"))
      return {
        error:
          "The provider opened a different page. Open the public conversation and use the capture extension there.",
      };
    expected ??= destination;
    // The old ChatGPT domain redirects to the current host with the same share id.
    const alias =
      expected.provider === "chatgpt" &&
      destination.provider === "chatgpt" &&
      new URL(expected.url).pathname === new URL(destination.url).pathname;
    if (destination.url !== expected.url && !alias)
      return { error: "The public conversation changed during capture." };
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["capture-page.js"],
      });
      latest = results[0]?.result;
    } catch {
      return {
        error:
          "The browser could not read the public conversation. Use the extension on the open provider tab.",
      };
    }
    if (latest && !latest.error && latest.turns?.length) {
      if (latest.sourceUrl !== destination.url)
        return { error: "The public conversation changed during capture." };
      return { session: captureDocument(latest), warnings: latest.warnings || [] };
    }
    if (latest?.error && latest.error !== "no_readable_turns") break;
  }
  return {
    error: "The public tab did not expose readable conversation turns. The tab is still open for inspection.",
  };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (
    sender.origin !== vaultOrigin ||
    sender.frameId !== 0 ||
    !sender.tab ||
    message?.type !== "read-public-share"
  )
    return;
  if (inFlight) {
    reply({ error: "Another browser capture is in progress." });
    return;
  }
  inFlight = true;
  readShare(message.url)
    .then(
      async (result) => {
        if (result.session) await chrome.tabs.update(sender.tab.id, { active: true }).catch(() => {});
        reply(result);
      },
      () => reply({ error: "The browser could not open this share." }),
    )
    .finally(() => {
      inFlight = false;
    });
  return true;
});
