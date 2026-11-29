// A single-session interchange document can be opened offline by the existing File importer.
export function captureDocument(capture) {
  const now = new Date().toISOString();
  return {
    format: "sessionvault-interchange",
    version: 1,
    kind: "session",
    exported_at: now,
    generator: { app: "SessionVault Capture", app_version: "1.0.0", platform: "browser" },
    projects: [],
    sessions: [
      {
        id: crypto.randomUUID(),
        title: capture.title || "Public conversation",
        provider: capture.provider,
        source_url: capture.sourceUrl,
        created_at: now,
        imported_at: now,
        updated_at: now,
        x_capture: {
          method: "public_browser_tab",
          captured_at: now,
          partial: capture.partial,
          warnings: capture.warnings,
          coverage:
            "Visible conversation turns in the public share tab. Original dates, other branches, hidden records and attachment files are unavailable.",
        },
        messages: capture.turns.map((turn, index) => ({
          id: crypto.randomUUID(),
          index,
          role: turn.role,
          segments: turn.segments,
        })),
      },
    ],
  };
}
