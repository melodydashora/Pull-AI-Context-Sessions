// The builder puts publicShare and the web server's DOM extractor in this isolated content script.
export async function capturePublicTab() {
  const share = publicShare(location.href);
  if (!share) return { error: "not_public_share" };
  const root = document.querySelector("main, [role=main]") ?? document.body;
  const roles =
    '[data-message-author-role="user"],[data-message-author-role="assistant"],[data-testid="user-message"],[data-testid="assistant-message"],user-query,model-response,share-turn-viewer response-container';
  if (!root?.querySelector(roles)) return { error: "no_readable_turns" };
  const result = await extractPublicConversation({
    maxBytes: 16 * 1024 * 1024,
    maxTurns: 10000,
    maxSteps: 180,
    maxMs: 20000,
    stepMs: 80,
    quietMs: 400,
  });
  if (result.error) return { error: result.error };
  if (publicShare(location.href)?.url !== share.url) return { error: "share_changed" };
  if (
    !result.turns.some((turn) => turn.role === "user" || turn.role === "assistant") ||
    result.warnings.includes("unstructured_page_text")
  )
    return { error: "no_readable_turns" };
  return { ...result, provider: share.provider, sourceUrl: share.url };
}
