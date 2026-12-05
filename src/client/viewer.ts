/**
 * Browser model viewer: KSM / KME / .x meshes from data/*.kom, rendered with the XRenderer port.
 * A "main" model supplies the skeleton + animation sets (usually Motion_*.x); "parts" are equipment
 * meshes bound to that skeleton by client frame index (CKTDGXSkinAnim::CopyModelFrameStructure).
 * State lives in the URL hash: #m=<main>&p=<part>,<part>&c=<clip>, #n=<npc id>, #w=<world id>, or
 * #d=<dungeon id>&s=<stage>&ss=<sub-stage|all>.
 * World mode (地圖 tab) draws a CX2World from /api/world/<id> with render/world.ts; the 副本 tab draws
 * a dungeon stage's world with its sub-stage NPCs (/api/dungeon/<id>/stage/<s>, render/dungeon.ts).
 */
import { decodeImage } from "../shared/formats/image.ts";
import { resolveStage0Texture, xetTextureNames, XetFile, type XetBinding } from "../shared/formats/xet.ts";
import { CARTOON_TEX_FILES, XRenderer, orbitViewProj, poseBounds, unitViewerRenderParam, type CullMode, type GpuModel, type RenderParam, type RenderType, type TextureSource } from "../shared/render/gpu.ts";
import type { Vec3 } from "../shared/render/math.ts";
import { particleSystemsFromSubset } from "../shared/engine/particles.ts";
import { buildParticlePreview, drawParticlePreview, particleTypeName, previewCamera, type ParticlePreview } from "../shared/render/particleview.ts";
import type { ParticleSystemId } from "../shared/engine/particles.ts";
import type { XMeshPlayerId, XMeshPlayers } from "../shared/engine/xmeshplayers.ts";
import { buildXMeshPreview, drawXMeshPreview, xmeshRenderType, type XMeshPreview } from "../shared/render/xmesh.ts";
import { LifeType, MeshType, type XMeshTemplet } from "../shared/formats/xmeshplayer.ts";
import { buildEffectSetPreview, type EffectSetPreview } from "../shared/render/effectset.ts";
import type { EffectSetData, EffectSetId } from "../shared/engine/effectsets.ts";
import type { DamageEffectTemplet } from "../shared/engine/damageeffects.ts";
import { buildWorldScene, drawWorld, orbitFromEye, orbitWorldCamera, shakenCamera, worldCamera, type WorldScene } from "../shared/render/world.ts";
import type { World, WorldData } from "../shared/engine/world.ts";
import { ClearType, type Dungeon, type StageUnit } from "../shared/engine/dungeon.ts";
import { DungeonFlowLua } from "../shared/engine/dungeonlua.ts";
import { addStageUnits, stageCameraOrbit } from "../shared/render/dungeon.ts";
import { StageNPCSim, type PlacedStageUnit } from "../shared/render/npcsim.ts";
import { addUserUnit, ELSWORD_SWORDMAN } from "../shared/render/user.ts";
import type { UserKey, UserSkillTables } from "../shared/engine/usersim.ts";
import { ELSWORD_DEFAULT_SLOTS, UC_ELSWORD_SWORDMAN } from "../shared/engine/skills.ts";
import type { UserScript } from "../shared/engine/userstates.ts";
import { attachDebugLines } from "../shared/render/debuglines.ts";
import { attachSlashTraces } from "../shared/render/slashtrace.ts";
import { NPCLua } from "../shared/engine/npclua.ts";
import type { LuaTable } from "../shared/lua/types.ts";
import { browserLua } from "./npclua.ts";
import { msvcRand } from "../shared/engine/particlesim.ts";
import { npcEffectSourcesFromBundle, type NPCEffectBundle } from "../shared/engine/npceffects.ts";
import { attachStageEffects, buildStageEffects } from "../shared/render/npceffects.ts";
import type { NPCScript } from "../shared/engine/npcstates.ts";
import type { BuffData } from "../shared/engine/buffs.ts";
import { WAY_OF_SWORD_STATE_NAMES, wayOfSwordGauge, type WayOfSwordConsts } from "../shared/engine/wayofsword.ts";
import { UIDialog, type DialogData } from "../shared/engine/uidialog.ts";
import { ELSWORD_WOS_DLG, MY_GAGE_DLG, MyGageUI } from "../shared/engine/gageui.ts";
import { SKILL_SLOT_DLG, SkillSlotUI, skillSlotPieces } from "../shared/engine/skillslotui.ts";
import { attachScreenQuads, attachUI, UIRenderer } from "../shared/render/ui.ts";
import { drawTextRunsOnCanvas } from "./uitext.ts";
import { dialogTextRuns, projectedTextRuns, type TextRun } from "../shared/engine/freetypefont.ts";
import { SMALL_GAGE_TEXTURES } from "../shared/engine/smallgage.ts";
import { BOSS_GAGE_DLG, bossGagePieces } from "../shared/engine/bossgage.ts";
import { attachRoot, attachWorld, clipTicks, combine, deform, loadModel, sampleLocal, skinMeshDrawOrder, type Model } from "../shared/render/model.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("c");
const hud = $<HTMLDivElement>("hud");
const uiText = $<HTMLCanvasElement>("uitext");
const msg = $<HTMLDivElement>("msg");

function fail(text: string): never {
  msg.style.display = "flex";
  msg.textContent = text;
  throw new Error(text);
}

if (!navigator.gpu) fail("這個瀏覽器不支援 WebGPU（請使用新版 Chrome / Edge，或在 Firefox / Safari 開啟 WebGPU）。");
const adapter = (await navigator.gpu.requestAdapter()) ?? fail("找不到 WebGPU adapter。");
const device = await adapter.requestDevice({ requiredFeatures: adapter.features.has("texture-compression-bc") ? ["texture-compression-bc"] : [] });
device.lost.then((i) => fail(`WebGPU device lost: ${i.message}`));
const format = navigator.gpu.getPreferredCanvasFormat();
const ctx = canvas.getContext("webgpu")!;
ctx.configure({ device, format, alphaMode: "opaque" });
const renderer = new XRenderer(device, format);

// ---------------------------------------------------------------------------
// assets

const bytesCache = new Map<string, Promise<Uint8Array | undefined>>();
function fetchAsset(name: string): Promise<Uint8Array | undefined> {
  const k = name.toUpperCase();
  let p = bytesCache.get(k);
  if (!p) {
    p = fetch(`/asset/${encodeURIComponent(name)}`).then(async (r) => (r.ok ? new Uint8Array(await r.arrayBuffer()) : undefined));
    bytesCache.set(k, p);
  }
  return p;
}

const texCache = new Map<string, Promise<GPUTexture | undefined>>();
function loadTexture(name: string): Promise<GPUTexture | undefined> {
  const k = name.toUpperCase();
  let p = texCache.get(k);
  if (!p) {
    p = (async () => {
      const b = await fetchAsset(name);
      if (!b) return undefined;
      try {
        const img = decodeImage(b);
        if (img.kind === "encoded") {
          const bmp = await createImageBitmap(new Blob([b as BlobPart], { type: img.mime }));
          const t = device.createTexture({ size: [bmp.width, bmp.height], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
          device.queue.copyExternalImageToTexture({ source: bmp }, { texture: t }, [bmp.width, bmp.height]);
          return t;
        }
        return renderer.texture(img as TextureSource);
      } catch (e) {
        console.warn("texture", name, e);
        return undefined;
      }
    })();
    texCache.set(k, p);
  }
  return p;
}

// ---------------------------------------------------------------------------
// scene

/** UT_ATTACH_ANIM / UT_ATTACH_NORMAL items hang off a named owner frame instead of copying frames by index. */
interface Attach { frame: string; scale: number[]; rotate: number[]; offset: number[]; clip: number }
/** XET file names bound to a part (CKTDGXSkinAnim::AddModelXSkinMesh / SetAnimXSkinMesh). */
interface XetNames { aniXet?: string; texChange?: string; animAniXet?: string }
interface Loaded {
  name: string; model: Model; gpu: GpuModel; order: number[]; world: Float32Array;
  /** Item.kim id this part came from (persisted as #i=). */
  item?: number; attach?: Attach; xetNames?: XetNames; xet?: XetBinding;
  /** NPCTemplet id when the main model is an NPC (persisted as #n=), with its display name. */
  npc?: { id: number; name: string };
}
let main: Loaded | undefined;
let parts: Loaded[] = [];
let clipIndex = 0;
let playing = true;
let speed = 1;
let seconds = 0;
const param: RenderParam = unitViewerRenderParam();
let cartoonName = "CartoonNormal.bmp";

async function loadXet(name?: string): Promise<XetFile | undefined> {
  if (!name) return undefined;
  const b = await fetchAsset(name);
  try { return b ? new XetFile(b) : undefined; } catch (e) { console.warn("xet", name, e); return undefined; }
}

async function build(name: string, xetNames?: XetNames): Promise<Loaded> {
  const bytes = (await fetchAsset(name)) ?? fail(`找不到 ${name}`);
  const model = await loadModel(bytes);
  const names = new Set<string>();
  for (const m of model.meshes) for (const mat of m.materials) if (mat.texture) names.add(mat.texture);
  const [aniXet, texChange, animAniXet] = await Promise.all([loadXet(xetNames?.aniXet), loadXet(xetNames?.texChange), loadXet(xetNames?.animAniXet)]);
  const xet: XetBinding | undefined = aniXet || texChange || animAniXet ? { aniXet, texChange, animAniXet } : undefined;
  if (xet) for (const n of xetTextureNames(xet)) names.add(n);
  const tex = new Map<string, GPUTexture | undefined>();
  await Promise.all([...names].map(async (n) => tex.set(n.toUpperCase(), await loadTexture(n))));
  const gpu = renderer.upload(model, (n) => tex.get(n.toUpperCase()), param);
  return { name, model, gpu, order: skinMeshDrawOrder(model), world: new Float32Array(model.frames.length * 16), xetNames, xet };
}

async function setCartoon(name: string) {
  const t = await loadTexture(name);
  if (t) renderer.setCartoonTexture(t);
  cartoonName = name;
}

async function rebuildAll() {
  if (main) renderer.destroy(main.gpu);
  parts.forEach((p) => renderer.destroy(p.gpu));
  const old = parts;
  const oldMain = main;
  main = oldMain ? { ...(await build(oldMain.name, oldMain.xetNames)), npc: oldMain.npc } : undefined;
  parts = await Promise.all(old.map(async (p) => ({ ...(await build(p.name, p.xetNames)), item: p.item, attach: p.attach })));
}

async function setMain(name: string, xet?: XetNames, npc?: Loaded["npc"]) {
  status(`載入 ${name} …`);
  leaveWorld();
  const l = await build(name, xet);
  l.npc = npc;
  if (main) renderer.destroy(main.gpu);
  main = l;
  clipIndex = Math.min(clipIndex, Math.max(0, l.model.clips.length - 1));
  const keep = new URLSearchParams(location.hash.slice(1)).get("c");
  const byName = keep ? l.model.clips.findIndex((c) => c.name === keep) : -1;
  clipIndex = byName >= 0 ? byName : 0;
  seconds = 0;
  fillClips();
  fitCamera();
  refreshScene();
  status("");
}

async function addPart(name: string, opts: { item?: number; xet?: XetNames; attach?: Omit<Attach, "clip"> & { aniName?: string } } = {}) {
  if (!main || world) return setMain(name);
  status(`載入部件 ${name} …`);
  const l = await build(name, opts.xet);
  l.item = opts.item;
  const attach = opts.attach;
  if (attach) {
    const clip = attach.aniName ? l.model.clips.findIndex((c) => c.name === attach.aniName) : -1;
    l.attach = { frame: attach.frame, scale: attach.scale, rotate: attach.rotate, offset: attach.offset, clip };
  }
  parts.push(l);
  refreshScene();
  status("");
}

function removePart(i: number) {
  renderer.destroy(parts[i]!.gpu);
  parts.splice(i, 1);
  refreshScene();
}

function currentClip() { return main?.model.clips[clipIndex]; }

function pose() {
  if (!main) return;
  const clip = currentClip();
  const ticks = clip ? clipTicks(clip, seconds) : 0;
  const local = sampleLocal(main.model, clip, ticks);
  // XET texture changes: SKIN parts follow the unit's animation name / GetNowAnimationTime()
  const bindXet = (l: Loaded, animName: string, time: number) => {
    const xet = l.xet;
    l.gpu.stage0 = xet ? (org) => resolveStage0Texture(org, xet, animName, time, (n) => l.gpu.textureFor(n) !== undefined) : undefined;
  };
  bindXet(main, clip?.name ?? "", clip ? ticks / clip.ticksPerSecond : 0);
  combine(main.model, local, undefined, main.world);
  renderer.pose(main.gpu, main.world);
  for (const p of parts) {
    const root = p.attach && attachRoot(main.model, main.world, p.attach.frame, p.attach.scale, p.attach.rotate, p.attach.offset);
    if (p.attach && root) {
      const c = p.model.clips[p.attach.clip];
      const t = c ? clipTicks({ ...c, playback: 0 }, seconds) : 0; // XAP_LOOP
      combine(p.model, sampleLocal(p.model, c, t), root, p.world);
      bindXet(p, c?.name ?? "", c ? t / c.ticksPerSecond : 0);
    } else {
      attachWorld(p.model, main.model, main.world, p.world);
      bindXet(p, clip?.name ?? "", clip ? ticks / clip.ticksPerSecond : 0);
    }
    renderer.pose(p.gpu, p.world);
  }
}

// ---------------------------------------------------------------------------
// camera

const cam = { center: [0, 0, 0] as Vec3, distance: 300, yaw: 0, pitch: 0.15 };
function fitCamera() {
  if (!main) return;
  pose();
  const b = poseBounds(main.model, main.world, deform, main.order);
  cam.center = b.center;
  cam.distance = (b.radius / Math.sin(Math.PI / 8)) * 1.05;
  cam.yaw = 0;
  cam.pitch = 0.15;
}

let drag: { x: number; y: number; button: number } | undefined;
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, button: e.shiftKey ? 2 : e.button }; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener("pointerup", () => (drag = undefined));
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.x = e.clientX; drag.y = e.clientY;
  if (drag.button === 0) {
    cam.yaw -= dx * 0.01;
    cam.pitch = Math.max(-1.5, Math.min(1.5, cam.pitch + dy * 0.01));
  } else {
    // pan in the view plane
    const s = cam.distance * 0.0015;
    const right: Vec3 = [Math.cos(cam.yaw), 0, -Math.sin(cam.yaw)];
    cam.center = [cam.center[0] - right[0] * dx * s, cam.center[1] + dy * s, cam.center[2] - right[2] * dx * s];
  }
});
canvas.addEventListener("wheel", (e) => { e.preventDefault(); cam.distance *= Math.exp(e.deltaY * 0.001); }, { passive: false });

// ---------------------------------------------------------------------------
// frame loop

let depth: GPUTexture | undefined;
let last = performance.now();
let fps = 0;
function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  fps = fps * 0.95 + (dt > 0 ? 1 / dt : 0) * 0.05;
  const clip = currentClip();
  if (playing && clip) seconds += dt * speed;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h || !depth) {
    canvas.width = w; canvas.height = h;
    depth?.destroy();
    depth = device.createTexture({ size: [w, h], format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT });
  }
  if (!world && !pview && !xview && !esview) pose();
  const vp = orbitViewProj(cam.center, cam.distance, cam.yaw, cam.pitch, w / h);
  if (pview && playing) pview.pv.step(Math.min(dt * speed, 0.1));
  if (xview && playing) xview.step(Math.min(dt * speed, 0.1));
  if (esview && playing) esview.pv.step(Math.min(dt * speed, 0.1));
  if (world && playing) {
    world.npcs?.step(dt * speed);
    worldShakeDt += dt * speed;
    // the camera follows the user unit (F toggles)
    const up = world.npcs?.user?.sim.pos;
    if (up && followUser) {
      const k = 1 - Math.exp(-dt * 4);
      cam.center = [cam.center[0] + (up[0] - cam.center[0]) * k, cam.center[1] + (up[1] + 120 - cam.center[1]) * k, cam.center[2] + (up[2] - cam.center[2]) * k];
    }
    worldTime += dt * speed;
    // CKTDGParticleSystem::OnFrameMove with the frame's elapsed time (clamped like a hitch)
    world.scene.particles?.step(Math.min(dt * speed, 0.1));
  }
  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: { r: 40 / 255, g: 44 / 255, b: 52 / 255, a: 1 } }],
    depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 },
  });
  let drawn = 0, particleCount = 0;
  let meshCount = 0;
  let nameRuns: TextRun[] = [];
  if (esview) {
    const c = esview.pv.shaken(previewCamera(w / h, cam.center, cam.distance, cam.yaw, cam.pitch));
    ({ drawn, particles: particleCount, meshes: meshCount } = esview.pv.draw(pass, c));
  } else if (xview) {
    ({ drawn, instances: particleCount } = drawXMeshPreview(pass, xview, previewCamera(w / h, cam.center, cam.distance, cam.yaw, cam.pitch)));
  } else if (pview) {
    ({ drawn, particles: particleCount } = drawParticlePreview(pass, pview.pv, previewCamera(w / h, cam.center, cam.distance, cam.yaw, cam.pitch)));
  } else if (world) {
    world.scene.update(worldTime);
    const wc0 = orbitWorldCamera(world.scene.world, w / h, cam.center, cam.distance, cam.yaw, cam.pitch);
    // KTDGCamera's crash / shake timers (critical hits, the flow's CameraShake) move the camera
    const shake = world.npcs && worldShakeDt > 0 ? world.npcs.shakeCamera(worldShakeDt, wc0.eye, wc0.lookAt) : undefined;
    worldShakeDt = 0;
    const wc = { ...(shake ? shakenCamera(wc0, shake) : wc0), screen: [w, h] as const };
    ({ drawn, particles: particleCount } = drawWorld(pass, renderer, world.scene, wc));
    // CX2GUNPC::RenderName (engine/smallgage.ts): the NPC names under the units (not while the dialogs are hidden, U)
    if (world.npcs?.gage?.dialog.show) nameRuns = projectedTextRuns(world.npcs.npcNameTexts(wc.viewProj, [w, h], wc.eye));
    if (world.npcs) world.npcs.camera = { eye: [...wc.eye], lookAt: [...wc.lookAt] };
  } else {
    const items = main ? [main, ...parts].map((l) => ({ model: l.gpu, order: l.order })) : [];
    renderer.drawScene(pass, items, vp);
  }
  pass.end();
  device.queue.submit([enc.finish()]);
  if (esview) {
    const pv = esview.pv, d = pv.data, st = pv.engine.stats, u = pv.unit;
    tlabel.textContent = `${pv.time.toFixed(2)}s`;
    const created = pv.inst?.created;
    hud.textContent = `特效組 ${pv.name} · ${pv.set} · ${["ESTT_ANIM", "ESTT_CUSTOM"][d.timerType]}${esview.hyper ? " · 覺醒" : ""}`
      + `\n單位 ${esview.unit ?? "—"}${u.clip ? ` · ${u.clip.name} ${Math.min(u.time, u.duration).toFixed(2)}/${u.duration.toFixed(2)}s` : ""}`
      + `\n網格 ${meshCount} · 粒子 ${particleCount} · 繪製 ${drawn} · 第 ${pv.starts} 次 · ${fps.toFixed(0)} fps`
      + `\n特效 ${d.effects.length}（已建立 ${created ? created.filter(Boolean).length : "—"}）· 鏡頭震動 ${d.cameraShakes.length}${pv.camera.active ? " ⟲" : ""}`
      + (pv.damage ? `\n傷害特效 存活 ${pv.damage.live.length}（${[...new Set(pv.damage.live.map((x) => x.name))].slice(0, 3).join(", ")}${pv.damage.live.length > 3 ? " …" : ""}）· 建立 ${pv.damage.stats.created} · 子特效 ${pv.damage.stats.children} · 粒子 ${pv.damage.stats.particles} · 震動 ${pv.damage.stats.shakes}` : "")
      + d.effects.slice(0, 14).map((e, i) => `\n ${created?.[i] ? "●" : "○"} ${e.startTime.toFixed(2)}s ${esview!.types[i]?.replace(/^ET_/, "") ?? e.type} ${esview!.hyper && e.hyperName ? e.hyperName : e.name}${e.boneName ? ` @${e.boneName}` : ""}`).join("")
      + (d.effects.length > 14 ? `\n …共 ${d.effects.length}` : "")
      + (st.missing.size ? `\n缺少樣板：${[...st.missing].join(", ")}` : "")
      + (pv.damage?.stats.missing.size ? `\n傷害特效缺少：${[...pv.damage.stats.missing].join(", ")}` : "")
      + (pv.missing.length ? `\n缺少：${pv.missing.join(", ")}` : "");
    requestAnimationFrame(frame);
    return;
  }
  if (xview) {
    const t = xview.templet, inst = xview.root, sk = inst?.skin;
    tlabel.textContent = `${xview.time.toFixed(2)}s`;
    hud.textContent = `網格特效 ${xview.name} · ${xview.player} · ${MeshType[t.meshType]} ${t.meshName}`
      + `\n實例 ${xview.engine.instances.length} · 繪製 ${drawn} · 第 ${xview.starts} 次 · ${fps.toFixed(0)} fps`
      + `\n${LifeType[t.lifeType]}${t.lifeType === LifeType.LT_PLAY_COUNT ? ` ×${inst?.maxPlayCount ?? t.playCount[0]}` : t.lifeType === LifeType.LT_TIME ? ` ${(inst?.maxLifeTime ?? t.lifeTime[0]).toFixed(2)}s` : ""}`
      + ` · ${xmeshRenderType(inst?.data.renderType ?? t.renderType)} · LAYER ${t.layer} · 混合 ${t.srcBlend}/${t.destBlend} · BILLBOARD ${t.billboardType}`
      + (sk ? `\n動畫 ${sk.clip?.name ?? "—"} ${sk.currTime.toFixed(2)}/${sk.maxTime.toFixed(2)}s · ${["STOP", "PLAYING", "WAIT"][sk.state]} · 速度 ${inst!.aniPlaySpeed.toFixed(2)}` : "")
      + (inst ? `\n顏色 ${inst.color.map((v) => v.toFixed(2)).join(",")} · 大小 ${inst.size.map((v) => v.toFixed(2)).join(",")}` : "")
      + (xview.missing.length ? `\n缺少：${xview.missing.join(", ")}` : "");
    requestAnimationFrame(frame);
    return;
  }
  if (pview) {
    const t = pview.t;
    tlabel.textContent = `${pview.pv.time.toFixed(2)}s`;
    hud.textContent = `粒子 ${pview.pv.name} · ${pview.pv.system} · ${particleTypeName(t.particleType)}${t.meshName ? ` ${t.meshName}` : ""}`
      + `\n序列 ${pview.pv.particles.engine.instances().length} · 粒子 ${particleCount} · 繪製 ${drawn} · 第 ${pview.pv.starts} 次 · ${fps.toFixed(0)} fps`
      + `\nLAYER ${t.layer} · 混合 ${t.srcBlend}/${t.destBlend} · BILLBOARD ${t.billboardType} · EMIT ${t.emitRate.map((x) => +x.toFixed(2)).join("–")}${pview.emit ? `（預覽用 ${pview.emit[0]}）` : ""} · 上限 ${t.maxParticles}`
      + (pview.pv.missing.length ? `\n缺少：${pview.pv.missing.join(", ")}` : "");
    requestAnimationFrame(frame);
    return;
  }
  // the dialogs' strings (CKTDGUIStatic's UIStringData) over the canvas; the HUD moves below the gauge
  const gage = world?.npcs?.gage;
  const bar = world?.npcs?.skillSlot;
  const dialogs = [gage, bar, ...(world?.npcs?.bossGages ?? [])].filter((x) => x && x.dialog.show).map((x) => x!.dialog.data);
  uiText.style.width = `${canvas.clientWidth}px`;
  uiText.style.height = `${canvas.clientHeight}px`;
  drawTextRunsOnCanvas(uiText, [...nameRuns, ...dialogTextRuns(dialogs, [canvas.width, canvas.height])], canvas.width, canvas.height);
  hud.style.top = gage?.dialog.show ? `${Math.round(100 * canvas.clientHeight / 768) + 8}px` : "";
  if (world) {
    tlabel.textContent = `${worldTime.toFixed(1)}s`;
    const sk = Object.entries(world.scene.skipped).map(([k, v]) => `${k} ${v}`).join(" · ");
    hud.textContent = `${world.data.worldName} · ${world.data.dataFileName} (#${world.data.worldID})\n物件 ${world.scene.items.length} · 繪製 ${drawn} · 線段 ${world.scene.world.lineMap?.lines.length ?? 0} · ${fps.toFixed(0)} fps`
      + (world.scene.particles ? `\n粒子 ${world.scene.particles.engine.instances().length} 序列 · ${particleCount} 顆` : "")
      + (sk ? `\n未繪製：${sk}` : "") + (world.scene.missing.length ? `\n缺少：${world.scene.missing.join(", ")}` : "")
      + `\n鏡頭 ${cam.center.map((x) => x.toFixed(0)).join(",")} · 距離 ${cam.distance.toFixed(0)}`
      + (world.npcs && (world.npcs.rollCounts.critical || world.npcs.rollCounts.miss) ? `\n爆擊 ${world.npcs.rollCounts.critical} · 閃避 ${world.npcs.rollCounts.miss}` : "")
      + (world.npcs?.user && world.npcs.user.sim.combo.maxCombo ? (() => {
        const c = world.npcs!.user!.sim.combo;
        return `\n連擊 ${c.comboNum} · 連擊點數 ${c.comboDamage} · 最高 ${c.maxCombo} · 分數 ${c.comboScoreFull}`;
      })() : "")
      + (world.npcs?.user ? (() => {
        const u = world.npcs!.user!.sim;
        return `\n覺醒 ${"●".repeat(u.hyperModeCount)}${"○".repeat(3 - u.hyperModeCount)} · 氣 ${u.nowSoul.toFixed(0)}/100`
          + (u.remainHyperModeTime > 0 ? ` · 覺醒中 ${u.remainHyperModeTime.toFixed(1)}s` : u.hyperModeCount > 0 ? " · 左 Ctrl 覺醒" : "")
          + (u.wayOfSword ? `\n劍之道 ${wayOfSwordGauge(u.wayOfSwordPoint, u.wayOfSword.Const_VigorStateThreshold)} ${u.wayOfSwordPoint.toFixed(0)} · ${WAY_OF_SWORD_STATE_NAMES[u.wayOfSwordState] ?? ""}`
            + (u.destructionRageTime > 0 ? ` · 破壞之怒 ${u.destructionRageTime.toFixed(1)}s` : "") : "");
      })() : "")
      + (world.npcs?.units.length ? `\nNPC 狀態機 ${world.npcs.units.length} 隻 · ${world.npcs.time.toFixed(1)}s\n` + world.npcs.statusLines().join("\n") : "");
    requestAnimationFrame(frame);
    return;
  }
  updateTimeUi();
  hud.textContent = main
    ? `${main.name}${parts.length ? ` + ${parts.length} 部件` : ""}\n骨架 ${main.model.frames.length} · 網格 ${main.order.length}/${main.model.meshes.length} · ${param.renderType} · ${fps.toFixed(0)} fps`
    : "從左側選擇模型";
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
// world mode

/** the camera follows the stage's user unit (F) */
let followUser = true;
/** draw the units' collision / attack boxes (B) */
let showHitBoxes = false;
let world: { data: WorldData; scene: WorldScene; dungeon?: { info: DungeonInfo; stage: number; sub: number | "all"; units: StageUnit[] }; npcs?: StageNPCSim } | undefined;
/** NPC scripts for the stage sim (GET /api/npcscript/<id>), by NPC id */
const npcScripts = new Map<number, Promise<NPCScript | undefined>>();
function npcScript(id: number): Promise<NPCScript | undefined> {
  let p = npcScripts.get(id);
  if (!p) {
    p = fetch(`/api/npcscript/${id}`).then((r) => (r.ok ? (r.json() as Promise<NPCScript>) : undefined)).catch(() => undefined);
    npcScripts.set(id, p);
  }
  return p;
}
/** the keyboard drives the stage's user unit (engine/usersim.ts: arrows, Z, X; double-tap an arrow to dash; A S D C skills) */
const USER_KEY: Record<string, UserKey> = { arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down", z: "z", x: "x", a: "a", s: "s", d: "d", c: "c", control: "ctrl" };
window.addEventListener("keydown", (e: KeyboardEvent) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement;
  if (!world?.npcs || typing) return;
  const k = e.key.toLowerCase();
  const uk = USER_KEY[k];
  if (uk) { e.preventDefault(); if (!e.repeat) world.npcs.user?.sim.press(uk); return; }
  if (e.repeat) return;
  // B shows the collision / attack boxes, Q toggles auto attack, R revives the user
  if (k === "b") showHitBoxes = !showHitBoxes;
  else if (k === "q") world.npcs.autoAttack = !world.npcs.autoAttack;
  else if (k === "r") world.npcs.user?.sim.revive();
  else if (k === "f") followUser = !followUser;
  else if (k === "u") { showUI = !showUI; world.npcs.gage?.setShow(showUI); world.npcs.skillSlot?.dialog.setShow(showUI); world.npcs.showUI = showUI; if (!showUI) world.npcs.showBossGage(undefined, false); }
  // sub-stage flow debug: N kills every NPC in play, G puts the user on the next sub-stage's start line set
  else if (k === "n") world.npcs.killAll();
  else if (k === "g") world.npcs.teleportToNext();
});
window.addEventListener("keyup", (e: KeyboardEvent) => { const uk = USER_KEY[e.key.toLowerCase()]; if (uk) world?.npcs?.user?.sim.release(uk); });
window.addEventListener("blur", () => world?.npcs?.user?.sim.releaseAll());
interface DungeonInfo { id: number; d: Dungeon & { worldNames: Record<string, string | null> } }
let dungeonInfo: DungeonInfo | undefined;
let worldTime = 0;
let worldShakeDt = 0;
/** the user's socket hit / crit options from the #sock hash parameter (kept by saveHash) */
const userSocketHash = new URLSearchParams(location.hash.slice(1)).get("sock") ?? "";
/** #hyper=3 — the hyper orbs the user starts with (Left Ctrl awakens) */
const userHyperHash = Math.max(0, Math.min(3, Number(new URLSearchParams(location.hash.slice(1)).get("hyper") ?? 0) || 0));
/** #wsp=N: the way of the sword's points at the start (4800 vigor, -4800 destruction) */
/** the dialogs show (U toggles: the dialog manager's hide toggle) */
let showUI = true;
const userWspHash = Math.max(-4800, Math.min(4800, Number(new URLSearchParams(location.hash.slice(1)).get("wsp") ?? 0) || 0));

function resetWorldCamera() {
  if (!world) return;
  const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
  const o = world.dungeon ? stageCameraOrbit(world.dungeon.units, aspect) : undefined;
  if (o) { Object.assign(cam, o); return; }
  const c = worldCamera(world.scene.world, canvas.clientWidth / Math.max(1, canvas.clientHeight));
  Object.assign(cam, orbitFromEye(c.eye, c.lookAt));
}

function leaveWorld() {
  world?.scene.destroy();
  world = undefined;
  pview?.pv.destroy();
  pview = undefined;
  xview?.destroy();
  xview = undefined;
  esview?.pv.destroy();
  esview = undefined;
}

/** CX2WorldManager::CreateWorld(id), run on the server; meshes and textures streamed from /asset. */
async function loadWorld(id: number, dungeon?: NonNullable<typeof world>["dungeon"] & { worldColor: number[] | null; unitColor: number[] | null }) {
  status(`載入地圖 #${id} …`);
  // a dungeon stage runs inside a game (g_pX2Game): its world script gets the game particle systems
  const game = dungeon ? "?game=1" : "";
  const [r, rp] = await Promise.all([fetch(`/api/world/${id}${game}`), fetch(`/api/world/${id}/particles${game}`)]);
  if (!r.ok) return status(`地圖 #${id} 載入失敗 (${r.status})`);
  const w = JSON.parse(await r.text(), (_k, v) => (v && typeof v === "object" && "$map" in v ? new Map(v.$map) : v)) as World;
  if (!w.ok) return status(`地圖腳本 ${w.data.dataFileName} 執行失敗`);
  // CX2DungeonGame: SetOriginColor_LUA / SetLightColor_LUA from the dungeon or stage colours
  if (dungeon?.worldColor) for (let i = 0; i < 3; i++) w.originColor[i] = dungeon.worldColor[i]!;
  if (dungeon?.unitColor) for (let i = 0; i < 3; i++) w.lightColor[i] = dungeon.unitColor[i]!;
  const scene = await buildWorldScene(renderer, w,
    async (n) => { const b = await fetchAsset(n); return b ? loadModel(b) : undefined; },
    (n) => loadTexture(n),
    {
      particles: rp.ok ? {
        systems: particleSystemsFromSubset(await rp.json()), warmup: 2,
        xet: async (n) => { const b = await fetchAsset(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
      } : undefined,
    });
  let missing: string[] = [];
  let npcs: StageNPCSim | undefined;
  if (dungeon) {
    const placed: PlacedStageUnit[] = [];
    missing = await addStageUnits(renderer, scene, dungeon.units,
      async (n) => { const b = await fetchAsset(n); return b ? loadModel(b) : undefined; },
      (n) => loadTexture(n),
      async (n) => { const b = await fetchAsset(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
      placed);
    scene.missing.push(...missing);
    // CX2GUNPC state machines on the stage's line map (engine/npcsim.ts)
    if (w.lineMap) {
      npcs = new StageNPCSim(w.lineMap);
      // the units' SetWorldColor / FadeWorldColor (skills, hyper mode) drive the world's colour
      npcs.attachWorld(w);
      placed.sort((a, b) => dungeon.units.indexOf(a.unit) - dungeon.units.indexOf(b.unit));
      const scripts = await Promise.all(placed.map((p) => npcScript(p.unit.npcID)));
      // the scripts' Lua hooks on the browser's Lua state (engine/npclua.ts)
      try {
        const bl = await browserLua();
        const nl = new NPCLua(bl.host, npcs.luaWorld, bl.objects);
        const envs = new Map<string, LuaTable | undefined>();
        for (const sc of scripts) if (sc && !envs.has(sc.file.toLowerCase())) envs.set(sc.file.toLowerCase(), await bl.scriptEnv(sc.file));
        npcs.lua = (sc) => { const env = envs.get(sc.file.toLowerCase()); return env && nl.hooks(env); };
      } catch (e) {
        console.warn("NPC Lua hooks unavailable", e);
      }
      // the NPCs' effect sets / particles / mesh players / damage effects (engine/npceffects.ts)
      try {
        const ids = [...new Set(placed.map((p) => p.unit.npcID))];
        const rb = await fetch(`/api/npceffects?ids=${ids.join(",")}&user=${ELSWORD_SWORDMAN.script}&flow=1`);
        if (rb.ok) {
          const src = npcEffectSourcesFromBundle((await rb.json()) as NPCEffectBundle);
          const refs = {
            sets: [...src.sets.sets.game.keys()],
            meshes: (Object.keys(src.players.players) as XMeshPlayerId[]).flatMap((player) => [...src.players.players[player].keys()].map((name) => ({ player, name }))),
            particles: (Object.keys(src.systems.systems) as ParticleSystemId[]).flatMap((system) => [...src.systems.systems[system].keys()].map((sequence) => ({ system, sequence }))),
            damage: [...src.damage.keys()],
          };
          const lq = npcs.lq, sim = npcs;
          const se = await buildStageEffects(renderer, src, refs,
            async (n) => { const b = await fetchAsset(n); return b ? loadModel(b) : undefined; },
            (n) => loadTexture(n),
            async (n) => { const b = await fetchAsset(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
            { rand: msvcRand(1001), land: (p, rad) => { const l = lq.landPosition(p, rad); return { pos: l.pos, lineIndex: l.line }; }, myUnitPos: () => sim.target.pos });
          npcs.effects = se.fx;
          attachStageEffects(scene, se);
          scene.missing.push(...se.missing);
        }
      } catch (e) {
        console.warn("NPC effects unavailable", e);
      }
      placed.forEach((p, i) => { const sc = scripts[i]; if (sc) npcs!.add(p, sc); });
      // the user unit: Elsword (CX2GUUser + CX2GUElsword_SwordMan, engine/usersim.ts) at the red team start
      try {
        const rs = await fetch(`/api/userscript/${ELSWORD_SWORDMAN.script}`);
        if (rs.ok) {
          const us = (await rs.json()) as UserScript;
          const added = await addUserUnit(renderer, scene, ELSWORD_SWORDMAN,
            async (n) => { const b = await fetchAsset(n); return b ? loadModel(b) : undefined; }, (n) => loadTexture(n));
          scene.missing.push(...added.missing);
          // the skills (GET /api/skills: engine/skills.ts tables for the class, A S D C = ELSWORD_DEFAULT_SLOTS)
          const sk = await fetch(`/api/skills?class=${UC_ELSWORD_SWORDMAN}&extra=${ELSWORD_DEFAULT_SLOTS.join(",")}`).then((r) => (r.ok ? (r.json() as Promise<UserSkillTables>) : undefined)).catch(() => undefined);
          // #sock=percentCritical:1000,evadePercent:100000 — m_SocketData's hit / crit options (engine/combatstat.ts)
          const socket = Object.fromEntries(userSocketHash.split(",").filter(Boolean).map((kv) => { const [k, v] = kv.split(":"); return [k!, Number(v)]; }));
          // the hyper mode's buff (GET /api/buffs: factor 1 and templet 5, engine/buffs.ts)
          const buffs = await fetch("/api/buffs?factors=1").then((r) => (r.ok ? (r.json() as Promise<BuffData>) : undefined)).catch(() => undefined);
          // the way of the sword's constants (GET /api/wayofsword: WayOfSword.lua, engine/wayofsword.ts); #wsp=N: the points to start with
          const wayOfSword = await fetch("/api/wayofsword").then((r) => (r.ok ? (r.json() as Promise<WayOfSwordConsts>) : undefined)).catch(() => undefined);
          if (added.unit) npcs.setUser(added.unit, us, { boxModel: added.boxModel, mp: 300, skills: sk && { tables: sk, slots: ELSWORD_DEFAULT_SLOTS }, socket, buffs, hyperModeCount: userHyperHash, wayOfSword, wayOfSwordPoint: userWspHash });
          // the in-game gauge (GET /api/dialog: engine/uidialog.ts, engine/gageui.ts CX2ElswordMyGageUI); U hides the UI
          if (added.unit) {
            try {
              const d = await fetch(`/api/dialog?scripts=${MY_GAGE_DLG},${ELSWORD_WOS_DLG}`).then((r) => (r.ok ? (r.json() as Promise<DialogData>) : undefined));
              if (d) {
                const gage = new MyGageUI(new UIDialog(d), {
                  particles: npcs.effects?.particles, elsword: true,
                  vigorThreshold: wayOfSword?.Const_VigorStateThreshold, destThreshold: wayOfSword?.Const_DestStateThreshold,
                });
                gage.setShow(showUI);
                npcs.gage = gage;
                npcs.gageNickname = "Elsword";
                // the skill slot bar (engine/skillslotui.ts over DLG_GAME_SKILL_SLOT_NEW.lua) with the slots' icon pieces
                const pieces = sk ? skillSlotPieces(sk.templets, ELSWORD_DEFAULT_SLOTS).map(([f, k]) => (k ? `${f}:${k}` : f)).join(",") : "";
                const sd = await fetch(`/api/dialog?scripts=${SKILL_SLOT_DLG}&pieces=${encodeURIComponent(pieces)}`).then((r) => (r.ok ? (r.json() as Promise<DialogData>) : undefined)).catch(() => undefined);
                const bar = sd && sk ? new SkillSlotUI(new UIDialog(sd), sk.templets, { particles: npcs.effects?.particles, elsword: true }) : undefined;
                bar?.dialog.setShow(showUI);
                npcs.skillSlot = bar;
                // the boss gauges (engine/bossgage.ts CX2BossGageUI): one DLG_BossState_NEW.lua dialog per boss with its face piece
                const faces = new Map<string, DialogData>();
                for (const u of npcs.units) {
                  const f = u.sim.script.bossGage;
                  if (!u.placed.unit.hasBossGage || !f.faceTex || !f.faceTexPiece) continue;
                  const key = `${f.faceTex}:${f.faceTexPiece}`;
                  if (faces.has(key)) continue;
                  const pieces = bossGagePieces(f.faceTex, f.faceTexPiece).map(([pf, k]) => (k ? `${pf}:${k}` : pf)).join(",");
                  const bd = await fetch(`/api/dialog?scripts=${BOSS_GAGE_DLG}&pieces=${encodeURIComponent(pieces)}`).then((r) => (r.ok ? (r.json() as Promise<DialogData>) : undefined)).catch(() => undefined);
                  if (bd) faces.set(key, bd);
                }
                npcs.attachBossGages((ft, fp) => { const bd = faces.get(`${ft}:${fp}`); return bd ? new UIDialog(structuredClone(bd)) : undefined; });
                npcs.showUI = showUI;
                const ui = new UIRenderer(renderer, (n) => loadTexture(n));
                await ui.preload([d, ...(bar ? [bar.dialog.data] : []), ...faces.values()]);
                attachUI(scene, ui, () => [gage.dialog.data, ...(bar ? [bar.dialog.data] : []), ...(npcs?.bossGages ?? []).map((b) => b.dialog.data)]);
                // the NPCs' small gauges (engine/smallgage.ts), before the dialogs (DIALOG_SHOW_TOGGLE hides the names, not these)
                const sg = new UIRenderer(renderer, (n) => loadTexture(n));
                await sg.preloadTextures(SMALL_GAGE_TEXTURES);
                const sim = npcs;
                attachScreenQuads(scene, sg, (c, screen) => sim.smallGageQuads(c.viewProj, screen));
              }
            } catch (e) {
              console.warn("gauge unavailable", e);
            }
          }
        }
      } catch (e) {
        console.warn("user unit unavailable", e);
      }
      // the sub-stage flow (engine/dungeonflow.ts) when every sub-stage's units are placed: line sets,
      // curtains, clear checks and the dungeon script's triggers; a stage clear loads the next stage
      const stData = dungeon.info.d.stages[dungeon.stage];
      if (stData && (dungeon.sub === "all" || stData.subStages.length === 1)) {
        try {
          const bl = await browserLua();
          if (await bl.tinker(dungeon.info.d.data.dataFileName)) npcs.flowLua = new DungeonFlowLua(bl.host);
        } catch (e) {
          console.warn("dungeon triggers unavailable", e);
        }
        const me = npcs;
        me.onStageClear = (n) => {
          if (n.clearType === ClearType.GAME || !dungeon.info.d.stages[n.stage]) return;
          setTimeout(() => { if (world?.npcs === me) void loadDungeon(dungeon.info.id, n.stage, "all"); }, 3000);
        };
        npcs.setFlow(dungeon.info.d, dungeon.stage, { rand: msvcRand(2001) });
      }
      const sim = npcs;
      attachDebugLines(scene, renderer.device, renderer.format, renderer.depthFormat, renderer.sampleCount, (b) => sim.debugLines(b), () => showHitBoxes);
      attachSlashTraces(scene, renderer.device, renderer.format, renderer.depthFormat, renderer.sampleCount, () => sim.slashTraces());
    }
  }
  leaveWorld();
  world = { data: w.data, scene, dungeon: dungeon && { info: dungeon.info, stage: dungeon.stage, sub: dungeon.sub, units: dungeon.units }, npcs };
  worldTime = 0;
  resetWorldCamera();
  $<HTMLSpanElement>("mainName").textContent = dungeon
    ? `副本 · ${dungeon.info.d.data.name.trim()} · 關卡 ${dungeon.stage} · 子關卡 ${dungeon.sub === "all" ? "全部" : dungeon.sub}`
    : `地圖 · ${w.data.worldName}`;
  saveHash();
  status("");
}

// ---------------------------------------------------------------------------
// particle mode (粒子 tab)

let pview: { pv: ParticlePreview; t: import("../shared/formats/particle.ts").ParticleSequence; emit?: [number, number] } | undefined;

/**
 * One particle templet (GET /api/particle/<system>/<name>, with its TRACE / FINAL sequences) played
 * at the origin and restarted after it dies. Templets with EMITRATE 0 get their rate from the code
 * that creates them (CreateSequence arguments); the preview then emits at 30 / s.
 */
async function loadParticle(system: ParticleSystemId, name: string) {
  status(`載入粒子 ${name} …`);
  const r = await fetch(`/api/particle/${system}/${encodeURIComponent(name)}`);
  if (!r.ok) return status(`粒子 ${name} 載入失敗 (${r.status})`);
  const systems = particleSystemsFromSubset(await r.json());
  const t = systems.systems[system].get(name)!;
  const emit: [number, number] | undefined = t.emitRate[1] === 0 ? [30, 30] : undefined;
  const pv = await buildParticlePreview(renderer, {
    systems, xet: async (n) => { const b = await fetchAsset(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
  }, system, name, async (n) => { const b = await fetchAsset(n); return b ? loadModel(b) : undefined; }, (n) => loadTexture(n), { emit });
  if (!pv) return status(`粒子 ${name} 不存在`);
  leaveWorld();
  pview = { pv, t, emit };
  Object.assign(cam, { center: [0, 100, 0] as Vec3, distance: 1000, yaw: 0, pitch: 0.17 });
  $<HTMLSpanElement>("mainName").textContent = `粒子 · ${name}`;
  saveHash();
  status("");
}

async function runParticleSearch() {
  const r = await fetch(`/api/particles?q=${encodeURIComponent(q.value)}&limit=600`);
  const list = (await r.json()) as { system: ParticleSystemId; name: string; type: number; mesh: string; emit: number[]; layer: number }[];
  results.replaceChildren(...list.map((e) => {
    const li = document.createElement("li");
    li.title = `${e.system} · ${particleTypeName(e.type)}${e.mesh ? ` · ${e.mesh}` : ""}\nEMITRATE ${e.emit.join("–")} · LAYER ${e.layer}\n點擊：預覽`;
    if (pview?.pv.name === e.name && pview.pv.system === e.system) li.className = "active";
    const a = document.createElement("span"); a.className = "n"; a.textContent = e.name;
    const b = document.createElement("span"); b.className = "s"; b.textContent = `${particleTypeName(e.type)} · ${e.system}`;
    li.append(a, b);
    li.onclick = () => void loadParticle(e.system, e.name).then(() => { for (const x of results.children) x.classList.toggle("active", x === li); });
    return li;
  }));
}

// ---------------------------------------------------------------------------
// mesh effect mode (網格特效 tab)

let xview: XMeshPreview | undefined;

/**
 * One XMeshPlayer templet (GET /api/xmesh/<player>/<name>) created at the origin
 * (CKTDGXMeshPlayer::CreateInstance) and created again after it dies; LT_MANUAL instances
 * restart after 10 s.
 */
async function loadXMesh(player: XMeshPlayerId, name: string) {
  status(`載入網格特效 ${name} …`);
  const r = await fetch(`/api/xmesh/${player}/${encodeURIComponent(name)}`);
  if (!r.ok) return status(`網格特效 ${name} 載入失敗 (${r.status})`);
  const t = (await r.json()) as XMeshTemplet;
  const players: XMeshPlayers = { players: { uiMajor: new Map(), uiMinor: new Map(), gameMajor: new Map(), gameMinor: new Map() }, errors: [] };
  players.players[player].set(name, t);
  const xv = await buildXMeshPreview(renderer, players, player, name,
    async (n) => { const b = await fetchAsset(n); return b ? loadModel(b) : undefined; },
    (n) => loadTexture(n),
    async (n) => { const b = await fetchAsset(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } });
  if (!xv) return status(`網格特效 ${name} 不存在`);
  leaveWorld();
  xview = xv;
  Object.assign(cam, { center: [0, 100, 0] as Vec3, distance: 1000, yaw: 0, pitch: 0.17 });
  $<HTMLSpanElement>("mainName").textContent = `網格特效 · ${name}`;
  saveHash();
  status(xv.root ? "" : `CreateInstance 失敗：網格 ${t.meshName} 無法開啟`);
}

async function runXMeshSearch() {
  const r = await fetch(`/api/xmeshes?q=${encodeURIComponent(q.value)}&limit=600`);
  const list = (await r.json()) as { player: XMeshPlayerId; name: string; meshType: number; mesh: string; lifeType: number; layer: number }[];
  results.replaceChildren(...list.map((e) => {
    const li = document.createElement("li");
    li.title = `${e.player} · ${MeshType[e.meshType]} · ${e.mesh}\n${LifeType[e.lifeType]} · LAYER ${e.layer}\n點擊：預覽`;
    if (xview?.name === e.name && xview.player === e.player) li.className = "active";
    const a = document.createElement("span"); a.className = "n"; a.textContent = e.name;
    const b = document.createElement("span"); b.className = "s"; b.textContent = `${e.meshType === MeshType.X_SKIN_MESH ? "SKIN" : "MESH"} · ${e.player}`;
    li.append(a, b);
    li.onclick = () => void loadXMesh(e.player, e.name).then(() => { for (const x of results.children) x.classList.toggle("active", x === li); });
    return li;
  }));
}

// ---------------------------------------------------------------------------
// effect set mode (特效組 tab)

let esview: { pv: EffectSetPreview; hyper: boolean; unit?: string; types: string[] } | undefined;
interface EffectSetJson {
  set: EffectSetId; name: string; data: EffectSetData; effectTypes: string[];
  unit?: { family: string; motion: string; clip?: string; motions: string[] };
  xmeshes: Record<XMeshPlayerId, Record<string, XMeshTemplet>>;
  particles: Parameters<typeof particleSystemsFromSubset>[0];
  /** the set's damage effects and their children (DamageEffect.lua templets) */
  damage: Record<string, DamageEffectTemplet>;
}

/**
 * One CX2EffectSet templet (GET /api/effectset/<set>/<name>) played by a unit at the origin facing
 * right: the motion file / clip the server guessed from the set name, so ESTT_ANIM start times and
 * bone positions follow the skill's animation. Camera shakes move the preview camera. Played again
 * once the set and what it left behind have ended.
 */
async function loadEffectSet(set: EffectSetId, name: string, hyper = false) {
  status(`載入特效組 ${name} …`);
  const r = await fetch(`/api/effectset/${set}/${encodeURIComponent(name)}`);
  if (!r.ok) return status(`特效組 ${name} 載入失敗 (${r.status})`);
  const j = (await r.json()) as EffectSetJson;
  const players: XMeshPlayers = { players: { uiMajor: new Map(), uiMinor: new Map(), gameMajor: new Map(), gameMinor: new Map() }, errors: [] };
  for (const [pl, m] of Object.entries(j.xmeshes)) for (const [n, t] of Object.entries(m)) players.players[pl as XMeshPlayerId].set(n, t);
  const sets = { sets: { ui: new Map<string, EffectSetData>(), game: new Map<string, EffectSetData>() }, errors: [], rejected: [], skipped: [] };
  sets.sets[set].set(name, j.data);
  const mdl = async (n: string) => { const b = await fetchAsset(n); return b ? loadModel(b) : undefined; };
  const unitModel = j.unit ? await mdl(j.unit.motion) : undefined;
  const pv = await buildEffectSetPreview(renderer, sets, particleSystemsFromSubset(j.particles), players, set, name, mdl, (n) => loadTexture(n),
    async (n) => { const b = await fetchAsset(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
    { unit: unitModel ? { model: unitModel, clip: j.unit!.clip } : undefined, hyper, damage: new Map(Object.entries(j.damage ?? {})) });
  if (!pv) return status(`特效組 ${name} 不存在`);
  leaveWorld();
  esview = { pv, hyper, unit: j.unit && `${j.unit.motion}`, types: j.effectTypes };
  Object.assign(cam, { center: [0, 120, 0] as Vec3, distance: 1100, yaw: 0, pitch: 0.17 });
  $<HTMLSpanElement>("mainName").textContent = `特效組 · ${name}`;
  saveHash();
  status("");
}

async function runEffectSetSearch() {
  const r = await fetch(`/api/effectsets?q=${encodeURIComponent(q.value)}&limit=600`);
  const list = (await r.json()) as { set: EffectSetId; name: string; effects: number; shakes: number; timer: number; family?: string }[];
  results.replaceChildren(...list.map((e) => {
    const li = document.createElement("li");
    li.title = `${e.set} · ${["ESTT_ANIM", "ESTT_CUSTOM"][e.timer]} · 特效 ${e.effects} · 鏡頭震動 ${e.shakes}${e.family ? ` · ${e.family}` : ""}\n點擊：預覽；「覺醒」：以 HYPER_EFFECT_NAME 播放`;
    if (esview?.pv.name === e.name && esview.pv.set === e.set) li.className = "active";
    const a = document.createElement("span"); a.className = "n"; a.textContent = e.name;
    const b = document.createElement("span"); b.className = "s"; b.textContent = `${e.effects}${e.shakes ? `+${e.shakes}震` : ""} · ${e.set}`;
    const hy = document.createElement("button"); hy.textContent = "覺醒"; hy.title = "覺醒狀態（GetIsHyperMode）：有 HYPER_EFFECT_NAME 的特效改用覺醒樣板";
    const pick = (hyper: boolean) => void loadEffectSet(e.set, e.name, hyper).then(() => { for (const x of results.children) x.classList.toggle("active", x === li); });
    hy.onclick = (ev) => { ev.stopPropagation(); pick(true); };
    li.append(a, b, hy);
    li.onclick = () => pick(false);
    return li;
  }));
}

/** CX2DungeonManager::CreateDungeon(id) on the server; stage `s` drawn as CX2DungeonGame would set it up. */
async function loadDungeon(id: number, stage = 0, sub: number | "all" = 0) {
  if (dungeonInfo?.id !== id) {
    status(`載入副本 #${id} …`);
    const r = await fetch(`/api/dungeon/${id}`);
    if (!r.ok) return status(`副本 #${id} 載入失敗 (${r.status})`);
    dungeonInfo = { id, d: JSON.parse(await r.text(), (_k, v) => (v && typeof v === "object" && "$map" in v ? new Map(v.$map) : v)) };
  }
  const info = dungeonInfo!;
  if (!info.d.ok) return status(`副本腳本 ${info.d.data.dataFileName} 執行失敗`);
  const r = await fetch(`/api/dungeon/${id}/stage/${stage}?sub=${sub}`);
  if (!r.ok) return status(`關卡 ${stage} 載入失敗 (${r.status})`);
  const st = (await r.json()) as { worldID: number; worldColor: number[] | null; unitColor: number[] | null; units: StageUnit[] };
  await loadWorld(st.worldID, { info, stage, sub, units: st.units, worldColor: st.worldColor, unitColor: st.unitColor });
  if (kind === "dungeon") renderDungeonResults();
}

async function runDungeonSearch() {
  const r = await fetch(`/api/dungeons?q=${encodeURIComponent(q.value)}&limit=600`);
  dungeonList = (await r.json()) as typeof dungeonList;
  renderDungeonResults();
}
let dungeonList: { dungeonID: number; name: string; dataFileName: string; difficulty: number; minLevel: number; maxLevel: number }[] = [];
const DIFF = ["普通", "困難", "非常困難"];

/** Dungeon list; the loaded dungeon expands into its stages and sub-stages. */
function renderDungeonResults() {
  const cur = world?.dungeon;
  const items: HTMLLIElement[] = [];
  for (const d of dungeonList) {
    const li = document.createElement("li");
    li.title = `#${d.dungeonID} ${d.name}\n${d.dataFileName}\nLv ${d.minLevel}–${d.maxLevel} · ${DIFF[d.difficulty] ?? d.difficulty}\n點擊：載入第一關卡`;
    const a = document.createElement("span"); a.className = "n"; a.textContent = `${d.name || d.dataFileName.replace(/\.lua$/i, "")} ${d.difficulty ? `(${DIFF[d.difficulty]})` : ""}`;
    const b = document.createElement("span"); b.className = "s"; b.textContent = String(d.dungeonID);
    li.append(a, b);
    li.onclick = () => void loadDungeon(d.dungeonID);
    items.push(li);
    if (cur && cur.info.id === d.dungeonID) {
      li.className = "active";
      cur.info.d.stages.forEach((st, si) => {
        const subs: (number | "all")[] = st.subStages.length > 1 ? [...st.subStages.keys(), "all"] : [0];
        for (const ss of subs) {
          const e = document.createElement("li");
          const npcs = ss === "all" ? st.subStages.reduce((n, x) => n + x.npcs.length, 0) : st.subStages[ss]!.npcs.length;
          e.title = `關卡 ${si}${st.secretStage ? "（秘密）" : ""} · 子關卡 ${ss === "all" ? "全部" : ss}\nWORLD_ID ${st.worldID} (${cur.info.d.worldNames[st.worldID] ?? "?"})\nNPC_GROUP ${npcs}`;
          const x = document.createElement("span"); x.className = "n";
          x.textContent = `　└ 關卡 ${si}${ss === "all" ? " · 全部" : st.subStages.length > 1 ? `-${ss}` : ""}${st.secretStage ? " 秘密" : ""}`;
          const y = document.createElement("span"); y.className = "s"; y.textContent = `${npcs} NPC`;
          e.append(x, y);
          if (cur.stage === si && cur.sub === ss) e.className = "active";
          e.onclick = () => void loadDungeon(d.dungeonID, si, ss);
          items.push(e);
        }
      });
    }
  }
  results.replaceChildren(...items);
}

async function runWorldSearch() {
  const r = await fetch(`/api/worlds?q=${encodeURIComponent(q.value)}&limit=600`);
  const list = (await r.json()) as WorldData[];
  results.replaceChildren(...list.map((w) => {
    const li = document.createElement("li");
    li.title = `#${w.worldID} ${w.worldName}\n${w.dataFileName}\n點擊：載入地圖（拖曳旋轉、右鍵/Shift 平移、滾輪縮放）`;
    if (world?.data.worldID === w.worldID) li.className = "active";
    const a = document.createElement("span"); a.className = "n"; a.textContent = w.dataFileName.replace(/\.lua$/i, "");
    const b = document.createElement("span"); b.className = "s"; b.textContent = String(w.worldID);
    li.append(a, b);
    li.onclick = () => void loadWorld(w.worldID).then(() => { for (const x of results.children) x.classList.toggle("active", x === li); });
    return li;
  }));
}

// ---------------------------------------------------------------------------
// UI

const q = $<HTMLInputElement>("q");
const results = $<HTMLUListElement>("results");
let kind = "all";
let searchTimer: ReturnType<typeof setTimeout> | undefined;

interface ItemHit { id: number; name: string; type: string; grade: string; use: string; unit: string; models: string[]; xet: string; aniXet: string; level: number }
const gradeColor: Record<string, string> = { UNIQUE: "#ffcc99", ELITE: "#ff66ff", RARE: "#ffff66", LOW: "#888888" };

interface ItemDetail extends ItemHit {
  attachFrames: string[]; ani: string;
  renderScale: Record<string, number[]>; renderRotate: Record<string, number[]>; frameOffset: Record<string, number[]>;
}
async function equipItem(id: number) {
  const r = await fetch(`/api/item/${id}`);
  if (!r.ok) return;
  const it = (await r.json()) as ItemDetail;
  const attached = it.use === "ATTACH_ANIM" || it.use === "ATTACH_NORMAL";
  for (const [i, m] of it.models.entries()) {
    if (main && (main.name === m || parts.some((p) => p.name === m && p.item === id))) continue;
    // per-UNIT_TYPE values; the item's own unit type is the owner it was made for
    const frame = it.attachFrames[i] ?? it.attachFrames[0];
    const att = attached && frame;
    await addPart(m, {
      item: id,
      // CX2Eqip: AddModelXSkinMesh(model, AniXET, MultiTexXET, TexChangeXET); attached items also SetAnimXSkinMesh(model, AniXET)
      xet: { aniXet: it.aniXet || undefined, texChange: it.xet || undefined, animAniXet: att ? it.aniXet || undefined : undefined },
      attach: att ? {
        frame, aniName: it.ani,
        scale: it.renderScale[it.unit] ?? [1, 1, 1], rotate: it.renderRotate[it.unit] ?? [0, 0, 0], offset: it.frameOffset[it.unit] ?? [0, 0, 0],
      } : undefined,
    });
  }
  saveHash();
}

async function runItemSearch() {
  const r = await fetch(`/api/items?q=${encodeURIComponent(q.value)}&limit=400`);
  const list = (await r.json()) as ItemHit[];
  results.replaceChildren(...list.map((it) => {
    const li = document.createElement("li");
    li.title = `#${it.id} · ${it.type} · ${it.use} · ${it.unit} · Lv${it.level}\n${it.models.join("\n")}${it.xet ? `\nXET ${it.xet}` : ""}\n點擊：裝備到目前骨架`;
    const n = document.createElement("span"); n.className = "n"; n.textContent = it.name;
    if (gradeColor[it.grade]) n.style.color = gradeColor[it.grade]!;
    const s = document.createElement("span"); s.className = "s"; s.textContent = `${it.unit.slice(0, 3)} ${it.id}`;
    li.append(n, s);
    li.onclick = () => void equipItem(it.id);
    return li;
  }));
}

interface NpcHit { id: number; enum?: string; name: string; classType: string | number; script: string; model?: string; aniXet?: string; xet?: string; hp?: number }
/** CX2GUNPC::InitMotion: SetAnimXSkinMesh(motion) + AddModelXSkinMesh(motion, AniXET, MultiTexXET, ChangeTexXET). */
async function loadNpc(id: number) {
  const r = await fetch(`/api/npc/${id}`);
  if (!r.ok) return;
  const n = (await r.json()) as NpcHit;
  if (!n.model) return status(`${n.name}：沒有 INIT_MOTION`);
  await setMain(n.model, { aniXet: n.aniXet, texChange: n.xet }, { id, name: n.name });
  saveHash();
}

async function runNpcSearch() {
  const r = await fetch(`/api/npcs?q=${encodeURIComponent(q.value)}&limit=400`);
  const list = (await r.json()) as NpcHit[];
  results.replaceChildren(...list.map((n) => {
    const li = document.createElement("li");
    li.title = `#${n.id} ${n.enum ?? ""} · ${n.classType}${n.hp ? ` · HP ${n.hp}` : ""}\n${n.script}\n${n.model}${n.aniXet ? `\nAniXET ${n.aniXet}` : ""}${n.xet ? `\nChangeTexXET ${n.xet}` : ""}\n點擊：設為主模型`;
    if (main?.npc?.id === n.id) li.className = "active";
    const a = document.createElement("span"); a.className = "n"; a.textContent = n.name || n.enum || String(n.id);
    const b = document.createElement("span"); b.className = "s"; b.textContent = String(n.id);
    li.append(a, b);
    li.onclick = () => void loadNpc(n.id).then(() => { for (const x of results.children) x.classList.toggle("active", x === li); });
    return li;
  }));
}

async function runSearch() {
  if (kind === "item") return runItemSearch();
  if (kind === "npc") return runNpcSearch();
  if (kind === "world") return runWorldSearch();
  if (kind === "dungeon") return runDungeonSearch();
  if (kind === "particle") return runParticleSearch();
  if (kind === "xmesh") return runXMeshSearch();
  if (kind === "effectset") return runEffectSetSearch();
  const r = await fetch(`/api/search?q=${encodeURIComponent(q.value)}&kind=${kind}&limit=400`);
  const list = (await r.json()) as { name: string; size: number }[];
  results.replaceChildren(...list.map((e) => {
    const li = document.createElement("li");
    li.title = `${e.name} · 點擊：設為主模型`;
    if (main && e.name === main.name) li.className = "active";
    const n = document.createElement("span"); n.className = "n"; n.textContent = e.name;
    const s = document.createElement("span"); s.className = "s"; s.textContent = `${Math.round(e.size / 1024)}K`;
    const add = document.createElement("button"); add.textContent = "+部件"; add.title = "掛到目前骨架上（依 frame 索引綁定）";
    add.onclick = (ev) => { ev.stopPropagation(); void addPart(e.name).then(saveHash); };
    li.append(n, s, add);
    li.onclick = () => void setMain(e.name).then(saveHash).then(() => { for (const x of results.children) x.classList.toggle("active", x === li); });
    return li;
  }));
}
q.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 150); });
for (const b of $<HTMLDivElement>("kinds").querySelectorAll("button")) {
  b.addEventListener("click", () => {
    kind = b.dataset.kind!;
    for (const x of $<HTMLDivElement>("kinds").querySelectorAll("button")) x.classList.toggle("on", x === b);
    void runSearch();
  });
}

const clipSel = $<HTMLSelectElement>("clip");
function fillClips() {
  const clips = main?.model.clips ?? [];
  clipSel.replaceChildren(...clips.map((c, i) => new Option(`${c.name}  (${(c.period / c.ticksPerSecond).toFixed(2)}s)`, String(i))));
  clipSel.value = String(clipIndex);
  clipSel.disabled = !clips.length;
}
clipSel.addEventListener("change", () => { clipIndex = +clipSel.value; seconds = 0; saveHash(); });

const playBtn = $<HTMLButtonElement>("play");
playBtn.onclick = () => { playing = !playing; playBtn.textContent = playing ? "⏸" : "▶"; };
const time = $<HTMLInputElement>("time");
const tlabel = $<HTMLSpanElement>("tlabel");
time.addEventListener("input", () => {
  const c = currentClip();
  if (!c) return;
  seconds = (+time.value * c.period) / c.ticksPerSecond;
  playing = false; playBtn.textContent = "▶";
});
function updateTimeUi() {
  const c = currentClip();
  if (!c || c.period <= 0) { tlabel.textContent = "—"; return; }
  const t = clipTicks(c, seconds);
  if (document.activeElement !== time) time.value = String(t / c.period);
  tlabel.textContent = `${(t / c.ticksPerSecond).toFixed(2)} / ${(c.period / c.ticksPerSecond).toFixed(2)}s`;
}
const speedIn = $<HTMLInputElement>("speed");
speedIn.addEventListener("input", () => { speed = +speedIn.value; $<HTMLSpanElement>("slabel").textContent = `${speed.toFixed(2)}×`; });

function applyParam() {
  for (const l of main ? [main, ...parts] : []) { l.gpu.param = param; renderer.prepare(l.gpu); }
}
$<HTMLSelectElement>("rtype").addEventListener("change", (e) => { param.renderType = (e.target as HTMLSelectElement).value as RenderType; applyParam(); });
$<HTMLSelectElement>("cull").addEventListener("change", (e) => { param.cullMode = (e.target as HTMLSelectElement).value as CullMode; applyParam(); });
const outline = $<HTMLInputElement>("outline");
outline.addEventListener("input", () => { param.outlineWidth = +outline.value; $<HTMLSpanElement>("olabel").textContent = outline.value; });
$<HTMLInputElement>("light").addEventListener("change", (e) => {
  const v = (e.target as HTMLInputElement).value.split(/[\s,]+/).map(Number);
  if (v.length === 3 && v.every(Number.isFinite)) param.lightPos = v as Vec3;
});
$<HTMLSelectElement>("ctex").addEventListener("change", async (e) => {
  await setCartoon((e.target as HTMLSelectElement).value);
  await rebuildAll(); // material bind groups capture the stage-1 texture
  refreshScene();
});
$<HTMLButtonElement>("reset").onclick = () => (world ? resetWorldCamera() : fitCamera());

function refreshScene() {
  $<HTMLSpanElement>("mainName").textContent = main ? (main.npc ? `${main.npc.name} · ${main.name}` : main.name) : "—";
  const ul = $<HTMLUListElement>("parts");
  ul.replaceChildren(...parts.map((p, i) => {
    const li = document.createElement("li");
    const s = document.createElement("span"); s.textContent = `＋ ${p.name}`; s.title = p.name;
    const b = document.createElement("button"); b.textContent = "移除"; b.onclick = () => { removePart(i); saveHash(); };
    li.append(s, b);
    return li;
  }));
}

function status(t: string) {
  msg.style.display = t ? "flex" : "none";
  msg.textContent = t;
}

function saveHash() {
  const h = new URLSearchParams();
  if (esview) {
    h.set("es", `${esview.pv.set}:${esview.pv.name}`);
    if (esview.hyper) h.set("hyper", "1");
    history.replaceState(null, "", `#${h.toString()}`);
    return;
  }
  if (xview) {
    h.set("xm", `${xview.player}:${xview.name}`);
    history.replaceState(null, "", `#${h.toString()}`);
    return;
  }
  if (pview) {
    h.set("pt", `${pview.pv.system}:${pview.pv.name}`);
    history.replaceState(null, "", `#${h.toString()}`);
    return;
  }
  if (world?.dungeon) {
    h.set("d", String(world.dungeon.info.id));
    h.set("s", String(world.dungeon.stage));
    h.set("ss", String(world.dungeon.sub));
    if (userSocketHash) h.set("sock", userSocketHash);
    if (userHyperHash) h.set("hyper", String(userHyperHash));
    if (userWspHash) h.set("wsp", String(userWspHash));
    history.replaceState(null, "", `#${h.toString()}`);
    return;
  }
  if (world) {
    h.set("w", String(world.data.worldID));
    history.replaceState(null, "", `#${h.toString()}`);
    return;
  }
  if (main?.npc) h.set("n", String(main.npc.id));
  else if (main) h.set("m", main.name);
  const plain = parts.filter((p) => p.item === undefined);
  if (plain.length) h.set("p", plain.map((p) => p.name).join(","));
  const ids = [...new Set(parts.flatMap((p) => (p.item === undefined ? [] : [p.item])))];
  if (ids.length) h.set("i", ids.join(","));
  const c = currentClip();
  if (c) h.set("c", c.name);
  history.replaceState(null, "", `#${h.toString()}`);
}

// ---------------------------------------------------------------------------
// boot

await setCartoon(cartoonName);
// CKTDGXRenderer's CARTOON_TEX_TYPE ramps (the hyper buff's CTT_RED, the way of the sword's CTT_SKYBLUE / CTT_SCARLET, ...)
await Promise.all(Object.entries(CARTOON_TEX_FILES).map(async ([k, n]) => { const t = await loadTexture(n); if (t) renderer.setCartoonTextureByType(Number(k), t); }));
const h = new URLSearchParams(location.hash.slice(1));
q.value = h.get("m") || h.get("n") ? "" : "motion elsword";
void runSearch();
if (h.get("d")) {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#kinds button")) b.classList.toggle("on", b.dataset.kind === "dungeon");
  kind = "dungeon";
  q.value = "";
  await runSearch();
  const ss = h.get("ss") ?? "0";
  await loadDungeon(Number(h.get("d")), Number(h.get("s") ?? 0), ss === "all" ? "all" : Number(ss));
} else if (h.get("es")) {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#kinds button")) b.classList.toggle("on", b.dataset.kind === "effectset");
  kind = "effectset";
  const [st, ...rest] = h.get("es")!.split(":");
  q.value = rest.join(":");
  void runSearch();
  await loadEffectSet(st as EffectSetId, rest.join(":"), h.get("hyper") === "1");
} else if (h.get("xm")) {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#kinds button")) b.classList.toggle("on", b.dataset.kind === "xmesh");
  kind = "xmesh";
  const [pl, ...rest] = h.get("xm")!.split(":");
  q.value = rest.join(":");
  void runSearch();
  await loadXMesh(pl as XMeshPlayerId, rest.join(":"));
} else if (h.get("pt")) {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#kinds button")) b.classList.toggle("on", b.dataset.kind === "particle");
  kind = "particle";
  const [sys, ...rest] = h.get("pt")!.split(":");
  q.value = rest.join(":");
  void runSearch();
  await loadParticle(sys as ParticleSystemId, rest.join(":"));
} else if (h.get("w")) {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#kinds button")) b.classList.toggle("on", b.dataset.kind === "world");
  kind = "world";
  void runSearch();
  await loadWorld(Number(h.get("w")));
} else if (h.get("m") || h.get("n")) {
  if (h.get("n")) await loadNpc(Number(h.get("n")));
  else await setMain(h.get("m")!);
  for (const p of (h.get("p") ?? "").split(",").filter(Boolean)) await addPart(p);
  for (const id of (h.get("i") ?? "").split(",").filter(Boolean)) await equipItem(Number(id));
} else {
  await setMain("Motion_Elsword_SwordMan.x");
  saveHash();
}
requestAnimationFrame(frame);
