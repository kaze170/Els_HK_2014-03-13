/**
 * Decode every texture in data/*.kom straight from the archives (no extraction) and report formats
 * and failures. Converts every Nth image to RGBA as well (--rgba-every N, default 1 = all).
 *
 *   bun src/tools/imagesweep.ts [--ext dds,tga,bmp] [--rgba-every N]
 */
import { KomAssets } from "../node/komassets.ts";
import { decodeImage, toRGBA } from "../shared/formats/image.ts";

const opt = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const exts = (opt("--ext") ?? "dds,tga,bmp").split(",").map((e) => "." + e.toLowerCase());
const every = Number(opt("--rgba-every") ?? 1);

const assets = new KomAssets();
const kinds = new Map<string, number>();
const errs = new Map<string, string[]>();
let n = 0, bytes = 0;
const t0 = performance.now();
for (const e of assets.entries()) {
  const ext = (e.name.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase();
  if (!exts.includes(ext)) continue;
  n++;
  try {
    const b = assets.read(e.name)!;
    bytes += b.length;
    const img = decodeImage(b);
    const k = `${ext.slice(1)}:${img.kind}:${img.kind === "encoded" ? img.mime : img.d3dFormat}`;
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    if (img.kind !== "encoded" && n % every === 0) toRGBA(img);
  } catch (err) {
    const m = String(err).slice(0, 120);
    (errs.get(m) ?? errs.set(m, []).get(m)!).push(`${e.name} (${e.size} B, ${e.kom})`);
  }
  if (n % 5000 === 0) console.error(`.. ${n}`);
}
const failed = [...errs.values()].reduce((s, l) => s + l.length, 0);
console.log(`${n} textures, ${(bytes / 2 ** 20).toFixed(0)} MB, ${((performance.now() - t0) / 1000).toFixed(1)} s: ${n - failed} decoded, ${failed} failed`);
for (const [k, c] of [...kinds].sort((a, b) => b[1] - a[1])) console.log(`${String(c).padStart(7)}  ${k}`);
for (const [m, fs] of errs) console.log(`${String(fs.length).padStart(7)}  FAIL ${m}\n           e.g. ${fs.slice(0, 3).join(", ")}`);
if (failed) process.exitCode = 1;
