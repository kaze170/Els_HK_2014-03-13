/**
 * Dev server: serves the WebGPU model viewer and streams assets straight out of data/*.kom.
 *   bun run dev            (PORT env, default 3000; binds 0.0.0.0)
 * Routes:
 *   GET /                      viewer page
 *   GET /app.js                client bundle (built on demand from src/client/viewer.ts)
 *   GET /api/search?q=&kind=   mesh / motion name search  -> [{ name, size, kom }]
 *   GET /asset/<name>          raw member bytes (client's flat, case-insensitive name lookup)
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { KomAssets } from "../node/komassets.ts";

const ROOT = join(import.meta.dir, "../..");
const PORT = Number(process.env.PORT ?? 3000);
const assets = new KomAssets(join(ROOT, "data"));
const entries = assets.entries().sort((a, b) => a.name.localeCompare(b.name));
const meshes = entries.filter((e) => /\.(x|y)$/i.test(e.name));
console.log(`[server] ${entries.length} KOM members, ${meshes.length} meshes`);

let bundle: { js: string; stamp: number } | undefined;
function newestSource(): number {
  let t = 0;
  const walk = (dir: string) => {
    for (const f of new Bun.Glob("**/*.ts").scanSync(dir)) t = Math.max(t, statSync(join(dir, f)).mtimeMs);
  };
  walk(join(ROOT, "src/client"));
  walk(join(ROOT, "src/shared"));
  return t;
}
async function clientBundle(): Promise<string> {
  const stamp = newestSource();
  if (bundle && bundle.stamp === stamp) return bundle.js;
  const out = await Bun.build({ entrypoints: [join(ROOT, "src/client/viewer.ts")], target: "browser", format: "esm", sourcemap: "inline", minify: false });
  if (!out.success) throw new Error(out.logs.map((l) => String(l)).join("\n"));
  bundle = { js: await out.outputs[0]!.text(), stamp };
  return bundle.js;
}

function search(q: string, kind: string, limit: number) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const pool = kind === "motion" ? meshes.filter((e) => /^motion_/i.test(e.name)) : kind === "mesh" ? meshes.filter((e) => !/^motion_/i.test(e.name)) : meshes;
  const out = [];
  for (const e of pool) {
    const n = e.name.toLowerCase();
    if (terms.every((t) => n.includes(t))) out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

const server = Bun.serve({
  hostname: "0.0.0.0",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    try {
      if (path === "/" || path === "/index.html") {
        return new Response(readFileSync(join(ROOT, "src/client/index.html")), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
      }
      if (path === "/app.js") {
        return new Response(await clientBundle(), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
      }
      if (path === "/api/search") {
        const r = search(url.searchParams.get("q") ?? "", url.searchParams.get("kind") ?? "all", Math.min(1000, Number(url.searchParams.get("limit") ?? 300)));
        return Response.json(r);
      }
      if (path.startsWith("/asset/")) {
        const bytes = assets.read(path.slice(7));
        if (!bytes) return new Response("not found", { status: 404 });
        return new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/octet-stream", "cache-control": "public, max-age=86400" } });
      }
      return new Response("not found", { status: 404 });
    } catch (e) {
      console.error(e);
      return new Response(String((e as Error).stack ?? e), { status: 500 });
    }
  },
});
console.log(`[server] http://${server.hostname}:${server.port}/`);
