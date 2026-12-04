/**
 * Extract KOM members to assets/raw/<NAME>.
 *   bun run src/tools/extract.ts [--ext lua,tet,xet] [--match REGEX] [--out assets/raw]
 * Member names are globally unique across the 173 archives (verified by inventory.ts),
 * matching the original flat KGCMassFileManager lookup by upper-cased file name.
 */
import { mkdirSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseKom, readKomEntry } from "../shared/formats/kom.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const dataDir = opt("--data") ?? "data";
const outDir = opt("--out") ?? "assets/raw";
const exts = opt("--ext")?.split(",").map((e) => "." + e.toLowerCase().replace(/^\./, ""));
const match = opt("--match") ? new RegExp(opt("--match")!, "i") : undefined;
mkdirSync(outDir, { recursive: true });

const index: Record<string, { kom: string; size: number }> = {};
let n = 0, skipped = 0;
for (const f of readdirSync(dataDir).filter((f) => f.toLowerCase().endsWith(".kom")).sort()) {
  const bytes = new Uint8Array(await Bun.file(join(dataDir, f)).arrayBuffer());
  const kom = parseKom(bytes);
  for (const e of kom.entries) {
    index[e.name] = { kom: f, size: e.size };
    const ext = (e.name.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase();
    if (exts && !exts.includes(ext)) continue;
    if (match && !match.test(e.name)) continue;
    const dst = join(outDir, e.name);
    if (existsSync(dst) && statSync(dst).size === e.size) { skipped++; continue; }
    await Bun.write(dst, readKomEntry(kom, bytes, e));
    n++;
  }
}
await Bun.write(join(outDir, "..", "kom-index.json"), JSON.stringify(index));
console.log(`extracted ${n}, up-to-date ${skipped} -> ${outDir}`);
