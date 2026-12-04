/**
 * Render a mesh file (.x / KSM / KME) with the software rasteriser to PNG.
 *   bun src/tools/snapshot.ts NAME [--out file.png] [--clip N|NAME] [--t seconds] [--yaw deg] [--size WxH]
 * Assets are read straight from data/*.kom.
 */
import { writeFileSync } from "node:fs";
import { KomAssets } from "../node/komassets.ts";
import { encodePng } from "../node/png.ts";
import { decodeImage, toRGBA } from "../shared/formats/image.ts";
import { loadModel } from "../shared/render/model.ts";
import { rasterize, type RasterTexture } from "../shared/render/raster.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const name = args.find((a, i) => !a.startsWith("--") && (i === 0 || !args[i - 1]!.startsWith("--")));
if (!name) { console.error("usage: snapshot.ts NAME [--out f.png] [--clip N|NAME] [--t s] [--yaw deg] [--size WxH]"); process.exit(1); }
const assets = new KomAssets();
const bytes = assets.read(name);
if (!bytes) { console.error(`not found: ${name}`); process.exit(1); }
const model = await loadModel(bytes);
const clipArg = opt("--clip");
let clip = clipArg === undefined ? 0 : /^\d+$/.test(clipArg) ? +clipArg : model.clips.findIndex((c) => c.name.toLowerCase() === clipArg.toLowerCase());
if (clip < 0) { console.error(`clip not found; available: ${model.clips.map((c) => c.name).join(", ")}`); process.exit(1); }
const [w, h] = (opt("--size") ?? "512x512").split("x").map(Number) as [number, number];
const cache = new Map<string, RasterTexture | undefined>();
const textures = (n: string) => {
  if (!cache.has(n)) {
    const b = assets.read(n);
    let t: RasterTexture | undefined;
    try { if (b) t = toRGBA(decodeImage(b)); } catch { t = undefined; }
    if (!t) console.error(`texture missing/undecodable: ${n}`);
    cache.set(n, t);
  }
  return cache.get(n);
};
const img = rasterize(model, { width: w, height: h, clip, seconds: Number(opt("--t") ?? 0), yaw: (Number(opt("--yaw") ?? 0) * Math.PI) / 180, textures });
const out = opt("--out") ?? `${name.replace(/\.[^.]+$/, "")}.png`;
writeFileSync(out, encodePng(w, h, img));
console.log(`${out}: frames ${model.frames.length}, meshes ${model.meshes.length}, clips ${model.clips.map((c) => `${c.name}(${(c.period / c.ticksPerSecond).toFixed(2)}s)`).slice(0, 12).join(" ")}${model.clips.length > 12 ? " …" : ""}`);
