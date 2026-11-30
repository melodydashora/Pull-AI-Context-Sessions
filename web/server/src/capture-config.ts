import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CaptureService, createCaptureService } from "./capture.ts";
import type { Environment } from "./start.ts";

/** The local development key stays outside the served app and the public source tree. */
export async function configuredCapture(
  env: Environment,
  development: boolean,
): Promise<CaptureService | undefined> {
  const privateDirectory = fileURLToPath(new URL("../../../.local/share/sessionvault", import.meta.url));
  const directory = env.SESSIONVAULT_CAPTURE_DIR ?? join(privateDirectory, "capture-results");
  let key = env.SESSIONVAULT_CAPTURE_TOKEN?.trim();
  if (!key && development && env.REPLIT_DEPLOYMENT !== "1") {
    await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
    const file = join(privateDirectory, "capture.key");
    try {
      key = (await readFile(file, "utf8")).trim();
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      const generated = randomBytes(32).toString("hex");
      try {
        await writeFile(file, generated, { flag: "wx", mode: 0o600 });
      } catch (failure) {
        if (!(failure instanceof Error) || !("code" in failure) || failure.code !== "EEXIST") throw failure;
      }
      key = (await readFile(file, "utf8")).trim();
    }
    console.log(
      "Public-link capture is available. Its local access key is in .local/share/sessionvault/capture.key.",
    );
  }
  return key ? createCaptureService({ key, directory }) : undefined;
}
