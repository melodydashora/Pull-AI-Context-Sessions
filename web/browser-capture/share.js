export function publicShare(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !/^\/share\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)
  )
    return null;
  const providers = new Map([
    ["chatgpt.com", "chatgpt"],
    ["chat.openai.com", "chatgpt"],
    ["claude.ai", "claude"],
    ["gemini.google.com", "gemini"],
  ]);
  const provider = providers.get(url.hostname);
  return provider ? { provider, url: url.origin + url.pathname.replace(/\/$/, "") } : null;
}
