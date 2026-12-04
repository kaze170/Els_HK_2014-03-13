/** Scan every data/*.kom, verify all members decode, and print a type inventory. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { parseKom, readKomEntry } from "../shared/formats/kom.ts";

const dataDir = process.argv[2] ?? "data";
const verify = process.argv.includes("--verify");
const files = readdirSync(dataDir).filter((f) => f.toLowerCase().endsWith(".kom")).sort();
const byExt = new Map<string, { n: number; bytes: number }>();
const algos = new Map<number, number>();
const seen = new Map<string, string>();
let total = 0, totalBytes = 0, dupes = 0, failures = 0;
const index: Record<string, string> = {};

for (const f of files) {
  const bytes = new Uint8Array(await Bun.file(join(dataDir, f)).arrayBuffer());
  const kom = parseKom(bytes);
  for (const e of kom.entries) {
    total++; totalBytes += e.size;
    const ext = (e.name.match(/\.[^.]+$/)?.[0] ?? "(none)").toLowerCase();
    const s = byExt.get(ext) ?? { n: 0, bytes: 0 }; s.n++; s.bytes += e.size; byExt.set(ext, s);
    algos.set(e.algorithm, (algos.get(e.algorithm) ?? 0) + 1);
    if (seen.has(e.key)) dupes++; else seen.set(e.key, f);
    index[e.key] = f;
    if (verify) {
      try { readKomEntry(kom, bytes, e); } catch (err) { failures++; if (failures < 20) console.error(f, e.name, String(err)); }
    }
  }
}
console.log(`archives=${files.length} members=${total} unique=${seen.size} dupes=${dupes} realBytes=${(totalBytes / 1e9).toFixed(2)}GB`);
console.log("algorithms:", Object.fromEntries(algos));
if (verify) console.log("decode failures:", failures);
for (const [ext, s] of [...byExt].sort((a, b) => b[1].n - a[1].n)) console.log(ext.padEnd(10), String(s.n).padStart(7), (s.bytes / 1e6).toFixed(1).padStart(9) + " MB");
