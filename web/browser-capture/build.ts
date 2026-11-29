import { readFileSync, writeFileSync } from "node:fs";
import { strToU8, zipSync } from "fflate";

export const extensionFilename = "sessionvault-browser-capture.zip";
const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

export function buildBrowserCapture(): Uint8Array {
  const read = (name: string) => source(`./${name}`);
  const manifest = JSON.parse(read("manifest.json")) as {
    background?: { service_worker: string };
    content_scripts?: { js: string[] }[];
  };
  const files = new Set(["manifest.json", "popup.html", "popup.css", "popup.js", "share.js", "session.js"]);
  if (manifest.background) files.add(manifest.background.service_worker);
  for (const entry of manifest.content_scripts ?? []) for (const file of entry.js) files.add(file);
  const entries: Record<string, Uint8Array> = {};
  for (const file of [...files].sort()) entries[file] = strToU8(read(file));
  // A packaged isolated-world script has no module loader. Keep the server and extension extractor identical.
  entries["capture-page.js"] = strToU8(
    [
      "(async () => {",
      read("share.js").replace(/^export function /m, "function "),
      source("../server/capture/extractor.js").replace(/^export async function /m, "async function "),
      read("page.js").replace(/^export async function /m, "async function "),
      "return capturePublicTab();",
      "})();",
    ].join("\n"),
  );
  return zipSync(entries, { level: 9, mtime: new Date(1980, 0, 1) });
}

if (import.meta.main) writeFileSync(process.argv[2] || extensionFilename, buildBrowserCapture());
