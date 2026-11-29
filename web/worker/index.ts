// The release build generates this map exclusively from the reviewed Vite output.
import files from "virtual:sessionvault-static";
import { handleCapture } from "./capture.ts";

interface Asset {
  type: string;
  body: string;
}
const publicFiles = files as Record<string, Asset>;
const policy =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self' https://api.anthropic.com; base-uri 'none'; form-action 'self'; object-src 'none'";

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/public-capture") return handleCapture(request);
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    const asset = publicFiles[pathname === "/" ? "/index.html" : pathname];
    if (!asset || typeof asset.body !== "string") return new Response("Not found", { status: 404 });
    const headers = new Headers({
      "Content-Type": asset.type,
      "Cache-Control": pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": policy,
    });
    if (pathname.endsWith(".zip"))
      headers.set("Content-Disposition", 'attachment; filename="sessionvault-browser-capture.zip"');
    const body =
      request.method === "HEAD" ? null : Uint8Array.from(atob(asset.body), (char) => char.charCodeAt(0));
    return new Response(body, { headers });
  },
};
