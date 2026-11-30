export function hasCaptureExtension(): boolean {
  return document.documentElement.dataset.sessionvaultCapture === "1";
}

export function captureWithBrowser(url: string): Promise<{ session: unknown; warnings?: string[] }> {
  return new Promise((resolve, reject) => {
    if (!hasCaptureExtension()) {
      reject(new Error("Install SessionVault Capture and reload this page."));
      return;
    }
    const id = crypto.randomUUID();
    const cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener("message", received);
    };
    function received(event: MessageEvent) {
      const data = event.data;
      if (
        event.origin !== location.origin ||
        event.source !== window ||
        data?.channel !== "sessionvault-capture-response" ||
        data.id !== id
      )
        return;
      cleanup();
      if (!data.response?.session)
        reject(new Error(data.response?.error || "The browser returned no transcript."));
      else resolve(data.response);
    }
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Browser capture timed out. Try the extension on the provider tab."));
    }, 100000);
    window.addEventListener("message", received);
    window.postMessage({ channel: "sessionvault-capture-request", id, url }, location.origin);
  });
}
