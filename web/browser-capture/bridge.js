// Chrome only injects this bridge on the published SessionVault origin.
const requests = new Set();
function announce() {
  document.documentElement.dataset.sessionvaultCapture = "1";
}
announce();
window.addEventListener("message", async (event) => {
  const message = event.data;
  if (
    event.source !== window ||
    event.origin !== location.origin ||
    !message ||
    message.channel !== "sessionvault-capture-request" ||
    typeof message.id !== "string" ||
    typeof message.url !== "string" ||
    requests.size ||
    !navigator.userActivation?.isActive
  )
    return;
  requests.add(message.id);
  try {
    const response = await chrome.runtime.sendMessage({ type: "read-public-share", url: message.url });
    window.postMessage(
      { channel: "sessionvault-capture-response", id: message.id, response },
      location.origin,
    );
  } catch {
    window.postMessage(
      {
        channel: "sessionvault-capture-response",
        id: message.id,
        response: { error: "The browser capture extension did not respond." },
      },
      location.origin,
    );
  } finally {
    requests.delete(message.id);
  }
});
