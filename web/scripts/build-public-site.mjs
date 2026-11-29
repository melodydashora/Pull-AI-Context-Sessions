// Package the public browser vault and its stateless link capture into one Worker module.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = resolve(process.argv[2] || join(root, "dist"));
const client = join(root, "app/dist");
const types = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".zip", "application/zip"],
]);
const files = {};
async function collect(directory, prefix) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const route = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      await collect(path, route);
      continue;
    }
    const type = types.get(extname(entry.name));
    if (!entry.isFile() || !type) throw new Error(`Unexpected public asset: ${route}`);
    files[route] = { type, body: (await readFile(path)).toString("base64") };
  }
}
await collect(client, "");
if (!files["/index.html"] || !files["/sessionvault-browser-capture.zip"])
  throw new Error("Build the browser app with its capture extension first.");
await build({
  root,
  configFile: false,
  publicDir: false,
  plugins: [
    {
      name: "sessionvault-public-assets",
      resolveId(id) {
        if (id === "virtual:sessionvault-static") return `\0${id}`;
      },
      load(id) {
        if (id === "\0virtual:sessionvault-static") return `export default ${JSON.stringify(files)}`;
      },
    },
  ],
  build: {
    target: "es2022",
    outDir: join(destination, "server"),
    emptyOutDir: true,
    minify: true,
    lib: { entry: join(root, "worker/index.ts"), formats: ["es"], fileName: () => "index.js" },
  },
});
const manifest = process.argv[3];
if (manifest) {
  const source = JSON.parse(await readFile(resolve(manifest), "utf8"));
  if (source.static || !source.project_id) throw new Error("Expected a Worker hosting manifest.");
  await mkdir(join(destination, ".openai"), { recursive: true });
  await writeFile(join(destination, ".openai/hosting.json"), `${JSON.stringify(source, null, 2)}\n`);
}
