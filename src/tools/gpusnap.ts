/**
 * Render a mesh with the WebGPU XRenderer port (headless Dawn) to PNG.
 *   bun src/tools/gpusnap.ts NAME [--out f.png] [--clip N|NAME] [--t s] [--yaw deg] [--size WxH] [--type RENDER_TYPE]
 *                            [--items ID,ID,...]   equip Item.kim items (SKIN: frame copy; ATTACH_*: hung on the attach frame)
 *   bun src/tools/gpusnap.ts --npc ID [...]        an NPC: model and XETs from its script's INIT_MOTION (CX2GUNPC::InitMotion)
 */
import { writeFileSync } from "node:fs";
import { headlessDevice, renderOffscreen } from "../node/gpu.ts";
import { KomAssets } from "../node/komassets.ts";
import { encodePng } from "../node/png.ts";
import { decodeImage } from "../shared/formats/image.ts";
import { XRenderer, orbitViewProj, poseBounds, unitViewerRenderParam, type RenderType } from "../shared/render/gpu.ts";
import { KimFile, UseType } from "../shared/formats/kim.ts";
import { resolveStage0Texture, XetFile, type XetBinding } from "../shared/formats/xet.ts";
import { attachRoot, attachWorld, clipTicks, combine, deform, loadModel, sampleLocal, skinMeshDrawOrder, type Model } from "../shared/render/model.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const assets = new KomAssets();
let mainXet: { aniXet?: string; texChange?: string } = {};
let name = args.find((a, i) => !a.startsWith("--") && (i === 0 || !args[i - 1]!.startsWith("--")));
if (opt("--npc")) {
  const { createClientLua } = await import("../shared/engine/startup.ts");
  const { UnitManager } = await import("../shared/engine/unitmanager.ts");
  const um = new UnitManager(createClientLua(assets, { record: false }).host);
  um.load();
  const id = Number(opt("--npc"));
  const m = um.npcMotion(id);
  if (!m?.motionFileName) { console.error(`NPC ${id}: no INIT_MOTION`); process.exit(1); }
  console.log(`NPC ${id} ${um.enumName("NPC_UNIT_ID", id) ?? ""} ${um.npcs.get(id)!.templet.name}: ${m.motionFileName} AniXET=${m.aniTexXET || "-"} ChangeTexXET=${m.changeTexXET || "-"}`);
  name = m.motionFileName;
  mainXet = { aniXet: m.aniTexXET, texChange: m.changeTexXET };
}
if (!name) { console.error("usage: gpusnap.ts NAME [--out f.png] [--clip N|NAME] [--t s] [--yaw deg] [--size WxH] [--type RENDER_TYPE]"); process.exit(1); }
const device = await headlessDevice();
if (!device) { console.error("no WebGPU adapter (set VK_ICD_FILENAMES, see tools/gpu/README.md)"); process.exit(2); }
device.addEventListener("uncapturederror", (e) => console.error("GPU error:", (e as GPUUncapturedErrorEvent).error.message));
const model = await loadModel(assets.read(name) ?? (console.error(`not found: ${name}`), process.exit(1)));
const clipArg = opt("--clip");
const clipIdx = clipArg === undefined ? 0 : /^\d+$/.test(clipArg) ? +clipArg : model.clips.findIndex((c) => c.name.toLowerCase() === clipArg.toLowerCase());
const clip = model.clips[clipIdx];
const [w, h] = (opt("--size") ?? "512x512").split("x").map(Number) as [number, number];
const r = new XRenderer(device, "rgba8unorm");
r.setCartoonTexture(decodeImage(assets.read("CartoonNormal.bmp")!));
const param = { ...unitViewerRenderParam(), renderType: (opt("--type") ?? "CARTOON_BLACK_EDGE") as RenderType };
const g = r.upload(model, (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } }, param);
const ticks = clip ? clipTicks(clip, Number(opt("--t") ?? 0)) : 0;
const world = combine(model, sampleLocal(model, clip, ticks));
const xetOf = (n: string) => { if (!n) return undefined; const bb = assets.read(n); try { return bb ? new XetFile(bb) : undefined; } catch { return undefined; } };
/** CKTDGXRenderer::_SetNowTexture for a part (see formats/xet.ts). */
const bindXet = (pg: { stage0?: (o: string) => string; textureFor(n: string): unknown }, xet: XetBinding, animName: string, time: number) => {
  if (!xet.aniXet && !xet.texChange && !xet.animAniXet) return;
  pg.stage0 = (org) => {
    const r = resolveStage0Texture(org, xet, animName, time, (n) => pg.textureFor(n) !== undefined);
    if (r !== org) swaps.add(`${org} -> ${r}`);
    return r;
  };
};
const swaps = new Set<string>();
const order = skinMeshDrawOrder(model);
// NPC: SetAnimXSkinMesh(motion) + AddModelXSkinMesh(motion, AniXET, MultiTexXET, ChangeTexXET)
bindXet(g, { aniXet: xetOf(mainXet.aniXet ?? ""), texChange: xetOf(mainXet.texChange ?? "") }, clip?.name ?? "", clip ? ticks / clip.ticksPerSecond : 0);
r.pose(g, world);
const b = poseBounds(model, world, deform, order);
const extra: { g: ReturnType<typeof r.upload>; order: number[] }[] = [];
if (opt("--items")) {
  const kim = new KimFile(assets.read("Item.kim")!);
  const tex = (n: string) => { const bb = assets.read(n); try { return bb ? decodeImage(bb) : undefined; } catch { return undefined; } };
  for (const id of opt("--items")!.split(",").map(Number)) {
    const t = kim.getItemTemplet(id);
    if (!t) { console.error(`no item ${id}`); continue; }
    for (const [i, m] of t.modelNames.entries()) {
      if (!m) continue;
      const part: Model = await loadModel(assets.read(m) ?? (console.error(`missing ${m}`), new Uint8Array()));
      let pw: Float32Array;
      const frame = t.attachFrameName(i) || t.attachFrameName(0);
      const root = (t.useType === UseType.ATTACH_ANIM || t.useType === UseType.ATTACH_NORMAL) && frame
        ? attachRoot(model, world, frame, t.renderScale(t.unitType), t.renderRotate(t.unitType), t.frameOffset(t.unitType)) : undefined;
      const aniXet = xetOf(t.aniXETName), texChange = xetOf(t.textureChangeXETName);
      const pg = r.upload(part, tex, param);
      if (root) {
        const c = t.aniName ? part.clips.find((cc) => cc.name === t.aniName) : undefined;
        pw = combine(part, sampleLocal(part, c, 0), root);
        bindXet(pg, { aniXet, texChange, animAniXet: aniXet }, c?.name ?? "", 0);
      } else {
        pw = attachWorld(part, model, world);
        bindXet(pg, { aniXet, texChange }, clip?.name ?? "", clip ? ticks / clip.ticksPerSecond : 0);
      }
      r.pose(pg, pw);
      extra.push({ g: pg, order: skinMeshDrawOrder(part) });
      console.log(`item ${id} ${t.name}: ${m} ${root ? `on ${frame}` : "by frame index"}`);
    }
  }
}
const fov = Math.PI / 4;
const vp = orbitViewProj(b.center, (b.radius / Math.sin(fov / 2)) * 1.05, (Number(opt("--yaw") ?? 0) * Math.PI) / 180, 0.15, w / h, fov);
const px = await renderOffscreen(device, w, h, "rgba8unorm", (pass) => { r.draw(pass, g, vp, order); for (const e of extra) r.draw(pass, e.g, vp, e.order); });
const out = opt("--out") ?? `${name.replace(/\.[^.]+$/, "")}.gpu.png`;
writeFileSync(out, encodePng(w, h, px));
console.log(`${out}: ${param.renderType}, meshes ${order.length}/${model.meshes.length}`);
for (const sw of swaps) console.log(`  XET ${sw}`);
device.destroy();
process.exit(0);
