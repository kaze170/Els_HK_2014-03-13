/**
 * Render a mesh with the WebGPU XRenderer port (headless Dawn) to PNG.
 *   bun src/tools/gpusnap.ts NAME [--out f.png] [--clip N|NAME] [--t s] [--yaw deg] [--size WxH] [--type RENDER_TYPE]
 *                            [--items ID,ID,...]   equip Item.kim items (SKIN: frame copy; ATTACH_*: hung on the attach frame)
 *   bun src/tools/gpusnap.ts --npc ID [...]        an NPC: model and XETs from its script's INIT_MOTION (CX2GUNPC::InitMotion)
 *   bun src/tools/gpusnap.ts --world ID|FILE.lua [--start N] [--eye x,y,z --at x,y,z] [--distance D] [--t s] [--size WxH]
 *                                                  a world (CX2WorldManager::CreateWorld) from a field camera on start position N
 *   bun src/tools/gpusnap.ts --dungeon ID [--stage S] [--sub N|all] [--t s] [--size WxH]
 *                                                  a dungeon stage (CX2Dungeon) with its sub-stage NPCs placed on the line map
 *                            [--npcsim S] [--target x,y,z]   run the NPCs' CX2GUNPC state machines (npcsim.ts) for S seconds first,
 *                                                  the AI's stand-in target at the player start (or the line point nearest x,y,z)
 *                            [--autoattack] [--boxes]   the stand-in swings Elsword's combo at NPCs in reach; draw the collision boxes
 *                            [--bosshp f]  (with --gage: the boss gauge NPCs start at f x max HP, their gauge shown as if hit)
 *                            [--flow] [--flowkill t,t] [--flownext t,t]   the sub-stage flow (dungeonflow.ts; --sub defaults to all):
 *                                                  line sets, curtains, clear checks, triggers; at the --flowkill times every
 *                                                  NPC in play dies, at the --flownext times the user is put on the next start set
 *                            [--pictext "t:font:text|…"]   pic-char text (engine/picchar.ts; font damage|red|blue|green|yellow)
 *                                                  drawn AT_CENTER above the user (or the target) at time t
 *                            [--socket k=v,…] [--userlevel N]   the user's socket hit / crit options (combatstat.ts:
 *                                                  antiEvadePercent, evadePercent, percentCritical, critical) and level
 *   bun src/tools/gpusnap.ts --particle NAME [--system gameMajor|gameMinor|uiMajor|uiMinor] [--t s] [--seed N]
 *                            [--emit MIN[,MAX]] [--distance D] [--yaw deg] [--pitch deg] [--at x,y,z] [--size WxH]
 *                                                  one particle templet simulated for --t seconds at 60 Hz at the origin
 *   bun src/tools/gpusnap.ts --xmesh NAME [--player gameMajor|gameMinor|uiMajor|uiMinor] [--t s] [--seed N]
 *                            [--distance D] [--yaw deg] [--pitch deg] [--at x,y,z] [--size WxH]
 *                                                  one XMeshPlayer templet (CKTDGXMeshPlayer::CreateInstance at the origin)
 */
import { writeFileSync } from "node:fs";
import { headlessDevice, renderOffscreen } from "../node/gpu.ts";
import { KomAssets } from "../node/komassets.ts";
import { encodePng } from "../node/png.ts";
import { decodeImage } from "../shared/formats/image.ts";
import { CARTOON_TEX_FILES, XRenderer, orbitViewProj, poseBounds, unitViewerRenderParam, type RenderType } from "../shared/render/gpu.ts";
import { KimFile, UseType } from "../shared/formats/kim.ts";
import { resolveStage0Texture, XetFile, type XetBinding } from "../shared/formats/xet.ts";
import { attachRoot, attachWorld, clipTicks, combine, deform, loadModel, sampleLocal, skinMeshDrawOrder, type Model } from "../shared/render/model.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
let assets = new KomAssets();
if (opt("--world") || opt("--dungeon")) {
  await snapWorld(opt("--world") ?? "");
  process.exit(0);
}
if (opt("--particle")) {
  await snapParticle(opt("--particle")!);
  process.exit(0);
}
if (opt("--effectset")) {
  await snapEffectSet(opt("--effectset")!);
  process.exit(0);
}
if (opt("--xmesh")) {
  await snapXMesh(opt("--xmesh")!);
  process.exit(0);
}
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

async function snapWorld(which: string): Promise<void> {
  const { createClientLua } = await import("../shared/engine/startup.ts");
  const { WorldManager } = await import("../shared/engine/world.ts");
  const { mappedAssets } = await import("../shared/engine/massfile.ts");
  const { buildWorldScene, drawWorld, orbitWorldCamera, shakenCamera, worldCamera } = await import("../shared/render/world.ts");
  const { host, mapping } = createClientLua(assets, { record: false });
  // CX2Main: MassFileMapping() after LoadLuaEnum (at the build date, see engine/massfile.ts)
  assets = mappedAssets(assets, mapping.resolve((n) => assets.read(n) !== undefined));
  const wm = new WorldManager(host);
  wm.load();
  let dungeonInfo: { dungeon: import("../shared/engine/dungeon.ts").Dungeon; stage: import("../shared/engine/dungeon.ts").StageData; s: number; sub?: number } | undefined;
  if (opt("--dungeon")) {
    const { DungeonManager } = await import("../shared/engine/dungeon.ts");
    const { StringTable } = await import("../shared/formats/ess.ts");
    const { existsSync, readFileSync } = await import("node:fs");
    const essPath = new URL("../../data/general.ess", import.meta.url).pathname;
    const dm = new DungeonManager(host, existsSync(essPath) ? StringTable.parse(new Uint8Array(readFileSync(essPath))) : undefined);
    dm.load();
    const dungeon = dm.createDungeon(Number(opt("--dungeon")));
    if (!dungeon?.ok) { console.error(`no dungeon ${opt("--dungeon")}`); process.exit(1); }
    const s = Number(opt("--stage") ?? 0);
    const stage = dungeon.stages[s];
    if (!stage) { console.error(`dungeon ${dungeon.data.dungeonID} has ${dungeon.stages.length} stages`); process.exit(1); }
    const subArg = opt("--sub") ?? (args.includes("--flow") ? "all" : "0");
    dungeonInfo = { dungeon, stage, s, sub: subArg === "all" ? undefined : Number(subArg) };
    which = String(stage.worldID);
  }
  const data = /^\d+$/.test(which) ? wm.worldData(+which) : wm.worlds.find((w) => w.dataFileName.toLowerCase() === which.toLowerCase()) ?? { worldID: -1, worldName: "", dataFileName: which };
  if (!data) { console.error(`no world ${which}`); process.exit(1); }
  // dungeon stages run inside a game (g_pX2Game): world scripts get the game particle systems
  const world = wm.openWorld(data, { inGame: !!dungeonInfo });
  if (!world.ok) { console.error(`world script failed: ${host.errors.slice(-3).join("; ")}`); process.exit(1); }
  const { applyStageColors, stageUnits } = await import("../shared/engine/dungeon.ts");
  let units: import("../shared/engine/dungeon.ts").StageUnit[] = [];
  if (dungeonInfo) {
    applyStageColors(world, dungeonInfo.dungeon, dungeonInfo.stage);
    const { UnitManager } = await import("../shared/engine/unitmanager.ts");
    const um = new UnitManager(host);
    um.load();
    if (world.lineMap) units = stageUnits(dungeonInfo.stage, world.lineMap, um, dungeonInfo.sub);
  }
  const device = await headlessDevice();
  if (!device) { console.error("no WebGPU adapter (set VK_ICD_FILENAMES, see tools/gpu/README.md)"); process.exit(2); }
  device.addEventListener("uncapturederror", (e) => console.error("GPU error:", (e as GPUUncapturedErrorEvent).error.message));
  const [w, h] = (opt("--size") ?? "1024x768").split("x").map(Number) as [number, number];
  const r = new XRenderer(device, "rgba8unorm");
  r.setCartoonTexture(decodeImage(assets.read("CartoonNormal.bmp")!));
  // CKTDGXRenderer's CARTOON_TEX_TYPE ramps (the hyper buff's CTT_RED, the way of the sword's CTT_SKYBLUE / CTT_SCARLET, ...)
  for (const [k, n] of Object.entries(CARTOON_TEX_FILES)) { const b = assets.read(n); if (b) r.setCartoonTextureByType(Number(k), decodeImage(b)); }
  const t = Number(opt("--t") ?? 0);
  let particles: import("../shared/render/world.ts").WorldParticleOptions | undefined;
  if (!args.includes("--no-particles")) {
    const { loadParticleSystems } = await import("../shared/engine/particles.ts");
    const { msvcRand } = await import("../shared/engine/particlesim.ts");
    const systems = loadParticleSystems((n) => assets.read(n));
    for (const e of systems.errors) console.log(`  particle script ${e.file}: ${e.error}`);
    // deterministic: CRT rand() seeded with --seed, --warmup seconds simulated at 60 Hz
    const { XetFile: Xet } = await import("../shared/formats/xet.ts");
    particles = {
      systems, rand: msvcRand(Number(opt("--seed") ?? 1)), warmup: Number(opt("--warmup") ?? 3),
      xet: async (n) => { const b = assets.read(n); try { return b ? new Xet(b) : undefined; } catch { return undefined; } },
    };
  }
  const scene = await buildWorldScene(r, world, async (n) => { const b = assets.read(n); return b ? loadModel(b) : undefined; },
    (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } }, { time: t, particles });
  const v3 = (s?: string) => (s ? (s.split(",").map(Number) as [number, number, number]) : undefined);
  const { addStageUnits, stageCameraOrbit } = await import("../shared/render/dungeon.ts");
  const { XetFile } = await import("../shared/formats/xet.ts");
  let followAt: [number, number, number] | undefined;
  let shake: { eye: [number, number, number]; lookAt: [number, number, number] } = { eye: [0, 0, 0], lookAt: [0, 0, 0] };
  let shakenFrames = 0;
  // --gage's text (the dialogs' strings, the NPC names) drawn into the snapshot on the CPU (engine/freetypefont.ts)
  let textDialogs: (() => import("../shared/engine/uidialog.ts").DialogData[]) | undefined;
  let textNames: ((cam: import("../shared/render/world.ts").WorldCamera) => import("../shared/engine/smallgage.ts").ProjectedText[]) | undefined;
  let gageSim: import("../shared/render/npcsim.ts").StageNPCSim | undefined;
  if (units.length) {
    const placed: import("../shared/render/npcsim.ts").PlacedStageUnit[] = [];
    const miss = await addStageUnits(r, scene, units, async (n) => { const b = assets.read(n); return b ? loadModel(b) : undefined; },
      (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } },
      (n) => { const b = assets.read(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } }, placed);
    if (opt("--npcsim") && world.lineMap) {
      const { StageNPCSim } = await import("../shared/render/npcsim.ts");
      const { readNPCScript } = await import("../shared/engine/npcstates.ts");
      const { UnitManager } = await import("../shared/engine/unitmanager.ts");
      const um = new UnitManager(host);
      um.load();
      const sim = new StageNPCSim(world.lineMap, Number(opt("--seed") ?? 1));
      sim.attachWorld(world);
      const tgt = v3(opt("--target"));
      if (tgt) {
        const n = sim.lq.nearestLine(tgt, false);
        sim.target.pos = n.pos ?? tgt;
        sim.target.lineIndex = n.line;
      }
      placed.sort((a, b) => units.indexOf(a.unit) - units.indexOf(b.unit));
      // the scripts' Lua hooks (engine/npclua.ts) unless --nolua
      const envs = new Map<string, import("../shared/lua/types.ts").LuaTable>();
      const { NPCLua } = await import("../shared/engine/npclua.ts");
      const nl = !args.includes("--nolua") ? new NPCLua(host, sim.luaWorld) : undefined;
      if (nl) sim.lua = (sc) => { const env = envs.get(sc.file.toLowerCase()); return env && nl.hooks(env); };
      const scripts = placed.map((p) => {
        const file = um.npcs.get(p.unit.npcID)?.templet.luaFileName;
        const env = file ? host.loadManager(file) : undefined;
        if (env && file) envs.set(file.toLowerCase(), env);
        return env && file ? readNPCScript(host.vm, env, file) : undefined;
      });
      // the NPCs' effect sets / particles / mesh players / damage effects (engine/npceffects.ts) unless --noeffects
      let se: import("../shared/render/npceffects.ts").StageEffects | undefined;
      if (!args.includes("--noeffects")) {
        const { loadEffectSets } = await import("../shared/engine/effectsets.ts");
        const { loadParticleSystems } = await import("../shared/engine/particles.ts");
        const { loadXMeshPlayers } = await import("../shared/engine/xmeshplayers.ts");
        const { loadDamageEffects } = await import("../shared/engine/damageeffects.ts");
        const { npcEffectRefs, bytecodeStrings } = await import("../shared/engine/npceffects.ts");
        const { buildStageEffects, attachStageEffects } = await import("../shared/render/npceffects.ts");
        const { msvcRand } = await import("../shared/engine/particlesim.ts");
        const src = {
          sets: loadEffectSets(createClientLua(assets, { record: false }).host),
          systems: particles?.systems ?? loadParticleSystems((n) => assets.read(n)),
          players: loadXMeshPlayers((n) => assets.read(n)),
          damage: loadDamageEffects(createClientLua(assets, { record: false }).host).templets,
          picCharTextures: (await import("../shared/engine/picchar.ts")).picCharTextureNames().filter((n) => assets.has(n)),
        };
        const refs = { sets: new Set<string>(), meshes: new Map<string, { player: import("../shared/engine/xmeshplayers.ts").XMeshPlayerId; name: string }>(), particles: new Map<string, { system: import("../shared/engine/particles.ts").ParticleSystemId; sequence: string }>(), damage: new Set<string>() };
        for (const sc of scripts) {
          if (!sc) continue;
          const b = assets.read(sc.file);
          const r1 = npcEffectRefs(src, sc, b ? bytecodeStrings(b) : []);
          for (const n of r1.sets) refs.sets.add(n);
          for (const m of r1.meshes) refs.meshes.set(`${m.player}:${m.name}`, m);
          for (const q of r1.particles) refs.particles.set(`${q.system}:${q.sequence}`, q);
          for (const n of r1.damage) refs.damage.add(n);
        }
        // the sub-stage flow's particles (curtains, portals)
        if (args.includes("--flow")) {
          const { FLOW_PARTICLES } = await import("../shared/engine/dungeonflow.ts");
          for (const q of FLOW_PARTICLES) if (src.systems.systems[q.system].has(q.sequence)) refs.particles.set(`${q.system}:${q.sequence}`, q);
        }
        // the boss intro (ShowBossNameAtStart): the danger / name particles and the scripts' BOSS_NAME_TEX (ChangeTexForce)
        {
          const { BOSS_INTRO_PARTICLES } = await import("../shared/engine/dungeonflow.ts");
          for (const q of BOSS_INTRO_PARTICLES) if (src.systems.systems[q.system].has(q.sequence)) refs.particles.set(`${q.system}:${q.sequence}`, q);
          (src as { extraTextures?: string[] }).extraTextures = [...new Set(scripts.flatMap((sc) => (sc?.bossGage.nameTex && assets.has(sc.bossGage.nameTex) ? [sc.bossGage.nameTex] : [])))];
        }
        // the user's skill effects (engine/usereffects.ts userEffectRefs)
        if (!args.includes("--nouser")) {
          const { userEffectRefs } = await import("../shared/engine/usereffects.ts");
          const { readUserScript } = await import("../shared/engine/userstates.ts");
          const { ELSWORD_SWORDMAN } = await import("../shared/render/user.ts");
          const env = host.loadManager(ELSWORD_SWORDMAN.script);
          if (env) {
            const r1 = userEffectRefs(src, readUserScript(host.vm, env, ELSWORD_SWORDMAN.script));
            for (const n of r1.sets) refs.sets.add(n);
            for (const m of r1.meshes) refs.meshes.set(`${m.player}:${m.name}`, m);
            for (const q of r1.particles) refs.particles.set(`${q.system}:${q.sequence}`, q);
            for (const n of r1.damage) refs.damage.add(n);
          }
        }
        const lq = sim.lq;
        se = await buildStageEffects(r, src, { sets: [...refs.sets], meshes: [...refs.meshes.values()], particles: [...refs.particles.values()], damage: [...refs.damage] },
          async (n) => { const b = assets.read(n); return b ? loadModel(b) : undefined; },
          (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } },
          async (n) => { const b = assets.read(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
          { rand: msvcRand(Number(opt("--seed") ?? 1) + 1000), land: (p, rad) => { const l = lq.landPosition(p, rad); return { pos: l.pos, lineIndex: l.line }; }, myUnitPos: () => sim.target.pos });
        sim.effects = se.fx;
        attachStageEffects(scene, se);
        console.log(`  npcsim effects: ${refs.sets.size} effect sets, ${refs.meshes.size} mesh templets, ${refs.particles.size} particles, ${refs.damage.size} damage effects referenced${se.missing.length ? `; missing ${se.missing.length} resources` : ""}`);
      }
      placed.forEach((p, i) => { const sc = scripts[i]; if (sc) sim.add(p, sc); });
      // the user unit (engine/usersim.ts: Elsword at the target / red team start) unless --nouser
      if (!args.includes("--nouser")) {
        const { addUserUnit, ELSWORD_SWORDMAN } = await import("../shared/render/user.ts");
        const { readUserScript } = await import("../shared/engine/userstates.ts");
        const env = host.loadManager(ELSWORD_SWORDMAN.script);
        const added = await addUserUnit(r, scene, ELSWORD_SWORDMAN, async (n) => { const b = assets.read(n); return b ? loadModel(b) : undefined; },
          (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } });
        if (env && added.unit) {
          // the skills (engine/skills.ts): A S D C = --userslots (default MEGA_SLASH, FLAME_GEYSER, SWORD_WAVE, FATAL_FURY), MP --usermp (default 300)
          const { loadSkillData, skillDataForClass, ELSWORD_DEFAULT_SLOTS, UC_ELSWORD_SWORDMAN } = await import("../shared/engine/skills.ts");
          const slots = (opt("--userslots") ?? ELSWORD_DEFAULT_SLOTS.join(",")).split(",").map((x) => (x ? Number(x) : undefined));
          const skillData = skillDataForClass(loadSkillData(createClientLua(assets, { record: true }).host), UC_ELSWORD_SWORDMAN, slots.filter((x): x is number => !!x));
          // --socket "percentCritical=1500,evadePercent=600": m_SocketData's hit / critical options (combatstat.ts)
          const socket = Object.fromEntries((opt("--socket") ?? "").split(",").filter(Boolean).map((kv) => { const [k, v] = kv.split("="); return [k!, Number(v)]; }));
          // the hyper mode's buff (engine/buffs.ts factor 1 / templet 5); --userhyper N: the orbs to start with
          const { loadBuffData, buffDataFor } = await import("../shared/engine/buffs.ts");
          const buffs = buffDataFor(loadBuffData(createClientLua(assets, { record: false }).host), [1]);
          // the way of the sword (engine/wayofsword.ts, WayOfSword.lua); --userwsp N: the points to start with (±4800: vigor / destruction)
          const { loadWayOfSword } = await import("../shared/engine/wayofsword.ts");
          const wayOfSword = loadWayOfSword(createClientLua(assets, { record: false }).host);
          const us = sim.setUser(added.unit, readUserScript(host.vm, env, ELSWORD_SWORDMAN.script), {
            buffs, hyperModeCount: Number(opt("--userhyper") ?? 0), wayOfSword, wayOfSwordPoint: Number(opt("--userwsp") ?? 0),
            startState: opt("--userstate") ?? "ESSI_WAIT", right: !args.includes("--userleft"), boxModel: added.boxModel,
            mp: Number(opt("--usermp") ?? 300), skills: { tables: skillData, slots }, socket,
            level: opt("--userlevel") ? Number(opt("--userlevel")) : undefined,
          });
          // --gage: the user's in-game gauge (engine/gageui.ts CX2ElswordMyGageUI over DLG_PVP_Game_My_State_NEW.lua + DLG_Elsword_WayOfSword.lua)
          if (args.includes("--gage")) {
            const { loadDialog, uiTextureResolver, UIDialog, addAtlasPiece } = await import("../shared/engine/uidialog.ts");
            const { MyGageUI, MY_GAGE_DLG, ELSWORD_WOS_DLG } = await import("../shared/engine/gageui.ts");
            const { imageSize } = await import("../shared/formats/image.ts");
            const { TetFile } = await import("../shared/formats/tet.ts");
            const { UIRenderer, attachUI } = await import("../shared/render/ui.ts");
            const { dialog, errors } = loadDialog(createClientLua(assets, { record: false }).host, [MY_GAGE_DLG, ELSWORD_WOS_DLG], uiTextureResolver((n) => assets.read(n), imageSize, (b) => new TetFile(b)));
            const gage = new MyGageUI(new UIDialog(dialog), {
              particles: se?.fx.particles, elsword: true,
              vigorThreshold: wayOfSword?.Const_VigorStateThreshold, destThreshold: wayOfSword?.Const_DestStateThreshold,
            });
            sim.gage = gage;
            sim.gageNickname = opt("--usernick") ?? "Elsword";
            const ui = new UIRenderer(r, (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } });
            // the skill slot bar (engine/skillslotui.ts over DLG_GAME_SKILL_SLOT_NEW.lua) with the slots' icon pieces
            const { SkillSlotUI, SKILL_SLOT_DLG, skillSlotPieces } = await import("../shared/engine/skillslotui.ts");
            const res = uiTextureResolver((n) => assets.read(n), imageSize, (b) => new TetFile(b));
            const sd = loadDialog(createClientLua(assets, { record: false }).host, [SKILL_SLOT_DLG], res);
            for (const [f, k] of skillSlotPieces(skillData.templets, slots)) addAtlasPiece(sd.dialog, res, f, k);
            const bar = new SkillSlotUI(new UIDialog(sd.dialog), skillData.templets, { particles: se?.fx.particles, elsword: true });
            sim.skillSlot = bar;
            // the boss gauges (engine/bossgage.ts CX2BossGageUI over DLG_BossState_NEW.lua), one dialog each
            const { BOSS_GAGE_DLG, bossGagePieces } = await import("../shared/engine/bossgage.ts");
            const bossDialogs: import("../shared/engine/uidialog.ts").DialogData[] = [];
            const nBoss = sim.attachBossGages((face, piece) => {
              const bd = loadDialog(createClientLua(assets, { record: false }).host, [BOSS_GAGE_DLG], res);
              for (const [f, k] of bossGagePieces(face, piece)) addAtlasPiece(bd.dialog, res, f, k);
              bossDialogs.push(bd.dialog);
              return new UIDialog(bd.dialog);
            });
            await ui.preload([dialog, sd.dialog, ...bossDialogs]);
            // CKTDGUIDialogManager: layer, then the order they were added (the gauge, the skill bar, then the bosses')
            const allDialogs = () => [gage.dialog.data, bar.dialog.data, ...sim.bossGages.map((b) => b.dialog.data)];
            attachUI(scene, ui, allDialogs);
            textDialogs = allDialogs;
            // --bosshp f: the boss gauge NPCs start with f x their max HP (to see the gauge's other lines)
            const bossHp = opt("--bosshp");
            if (bossHp) for (const u of sim.units) if (u.bossGage) { u.sim.nowHP = u.sim.maxHP * Number(bossHp); sim.showBossGage(u); }
            if (nBoss) console.log(`  boss gauges: ${nBoss} (${sim.units.filter((u) => u.bossGage).map((u) => `${u.placed.unit.name} ${u.placed.unit.bossGaugeHPLines} lines, face ${u.sim.script.bossGage.faceTexPiece} at ${u.sim.pos.map((x) => x.toFixed(0)).join(",")}`).join(", ")}); user at ${sim.user?.sim.pos.map((x) => x.toFixed(0)).join(",")}`);
            // the NPCs' small gauges (engine/smallgage.ts CX2SmallGageUI), drawn before the dialogs
            const { attachScreenQuads } = await import("../shared/render/ui.ts");
            const { SMALL_GAGE_TEXTURES } = await import("../shared/engine/smallgage.ts");
            const sgUI = new UIRenderer(r, (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } });
            await sgUI.preloadTextures(SMALL_GAGE_TEXTURES);
            attachScreenQuads(scene, sgUI, (cam, screen) => sim.smallGageQuads(cam.viewProj, screen));
            textNames = (cam) => sim.npcNameTexts(cam.viewProj, cam.screen ?? [w, h], cam.eye);
            gageSim = sim;
            console.log(`  gage: ${dialog.controls.length} controls, ${dialog.controls.reduce((n, c) => n + c.pictures.length, 0)} pictures, ${Object.keys(dialog.atlas).length} textures${errors.length ? `; errors ${errors.join("; ")}` : ""}${ui.missing.size ? `; missing ${[...ui.missing].join(", ")}` : ""}`);
            console.log(`  skill slots: ${sd.dialog.controls.length} controls, ${Object.keys(sd.dialog.atlas).length} textures${sd.errors.length ? `; errors ${sd.errors.join("; ")}` : ""}`);
          }
          const c = us.sim.combat;
          console.log(`  npcsim user combat: Lv${c.level} accuracy ${c.accuracyPercent.toFixed(4)} avoidance ${c.avoidancePercent.toFixed(4)} critical ${c.criticalRatePercent.toFixed(4)} x${c.criticalAttackValue.toFixed(2)}`);
          console.log(`  npcsim user: ${ELSWORD_SWORDMAN.script} (${Object.keys(us.sim.script.states).length} states), ${added.unit.items?.length ?? 0} items, ${us.itemBoxes.reduce((n, x) => n + x.boxes.attack.length, 0) + us.boxes.attack.length} attack boxes${added.missing.length ? `; missing ${added.missing.join(", ")}` : ""}`);
        }
      }
      // --userkeys "0.2:right+,0.9:right-,1.0:z,1.3:z": timed key presses for the user (t:key tap, t:key+ hold, t:key- release)
      const keyEvents = (opt("--userkeys") ?? "").split(",").filter(Boolean).map((e) => {
        const [tt, kk] = e.split(":");
        const mode = kk!.endsWith("+") ? "press" : kk!.endsWith("-") ? "release" : "tap";
        return { t: Number(tt), key: kk!.replace(/[+-]$/, "") as import("../shared/engine/usersim.ts").UserKey, mode, done: false };
      });
      // hits (engine/npchit.ts): --autoattack lets the user walk up to NPCs and press Z, --boxes draws the collision boxes
      sim.autoAttack = args.includes("--autoattack");
      // the sword trails (engine/slashtrace.ts, render/slashtrace.ts); --noslash: without
      if (!args.includes("--noslash")) {
        const { attachSlashTraces } = await import("../shared/render/slashtrace.ts");
        attachSlashTraces(scene, device, r.format, r.depthFormat, r.sampleCount, () => sim.slashTraces());
      }
      if (args.includes("--boxes")) {
        const { attachDebugLines } = await import("../shared/render/debuglines.ts");
        attachDebugLines(scene, device, r.format, r.depthFormat, r.sampleCount, (b) => sim.debugLines(b));
      }
      // the sub-stage flow (engine/dungeonflow.ts) with the dungeon script's triggers (engine/dungeonlua.ts)
      if (args.includes("--flow") && dungeonInfo) {
        const { DungeonFlowLua } = await import("../shared/engine/dungeonlua.ts");
        const { msvcRand } = await import("../shared/engine/particlesim.ts");
        sim.flowLua = new DungeonFlowLua(host);
        sim.onStageClear = (n) => console.log(`  flow ${sim.time.toFixed(2)} stage clear: ${n.clearType} -> stage ${n.stage}`);
        sim.setFlow(dungeonInfo.dungeon, dungeonInfo.s, { rand: msvcRand(Number(opt("--seed") ?? 1) + 2000) });
      }
      const timesOf = (k: string) => (opt(k) ?? "").split(",").filter(Boolean).map(Number);
      const killAt = timesOf("--flowkill"), nextAt = timesOf("--flownext");
      // --pictext "3.5:green:HP+ 120|3.6:blue:MP+ 30": CX2Data's damage fonts above the user
      const picText = (opt("--pictext") ?? "").split("|").filter(Boolean).map((e) => {
        const [tt, font, ...rest] = e.split(":");
        return { t: Number(tt), font: font as import("../shared/engine/picchar.ts").PicCharId, text: rest.join(":"), done: false };
      });
      const secs = Number(opt("--npcsim"));
      const tapped: import("../shared/engine/usersim.ts").UserKey[] = [];
      for (let k = 0; k < Math.round(secs * 60); k++) {
        const u = sim.user?.sim;
        if (u) {
          for (const kk of tapped.splice(0)) u.release(kk);
          for (const e of keyEvents) {
            if (e.done || sim.time + 1e-9 < e.t) continue;
            e.done = true;
            if (e.mode === "release") u.release(e.key); else u.press(e.key);
            if (e.mode === "tap") tapped.push(e.key);
          }
        }
        for (let i = killAt.length - 1; i >= 0; i--) if (sim.time + 1e-9 >= killAt[i]!) { console.log(`  flow ${sim.time.toFixed(2)} kill all: ${sim.killAll()}`); killAt.splice(i, 1); }
        for (let i = nextAt.length - 1; i >= 0; i--) if (sim.time + 1e-9 >= nextAt[i]!) { console.log(`  flow ${sim.time.toFixed(2)} teleport to the next start set: ${sim.teleportToNext()}`); nextAt.splice(i, 1); }
        for (const e of picText) {
          if (e.done || sim.time + 1e-9 < e.t) continue;
          e.done = true;
          const p = sim.user?.sim.pos ?? sim.target.pos;
          se?.fx.picChars.draw(e.font, e.text, [p[0], p[1] + 300 - 55 * picText.indexOf(e), p[2]], sim.user?.sim.dirVector ?? [1, 0, 0]);
        }
        sim.step(1 / 60);
        // the camera shake runs every frame; the snapshot gets the last frame's offset
        shake = sim.shakeCamera(1 / 60, [0, 0, -1], [0, 0, 0]);
        if (shake.eye.some((v) => v !== 0)) shakenFrames++;
      }
      if (sim.rollCounts.critical || sim.rollCounts.miss) console.log(`  npcsim rolls: ${sim.rollCounts.critical} critical, ${sim.rollCounts.miss} miss${sim.unitSounds.length ? `; sounds ${sim.unitSounds.length} x ${[...new Set(sim.unitSounds)].join(", ")}` : ""}`);
      // UpDownCrashCamera moves the camera on the frames its time gap runs out (every 0.05 s)
      if (shakenFrames) console.log(`  npcsim camera shake: ${shakenFrames} frames moved; last frame eye ${shake.eye.map((v) => v.toFixed(1)).join(",")}`);
      // the sword trail: frames inside SLASH_TRACE windows, vertices still visible
      const slash = sim.user?.slash;
      if (slash) console.log(`  slash trace: ${slash.visibleFrames} frames traced; visible now: trace ${slash.trace.visibleVertexCount()} / ${slash.trace.vertexNum}, tip ${slash.tip.visibleVertexCount()} / ${slash.tip.vertexNum}`);
      // CX2ComboManager: combos, interjections and the delayed combo score
      const combo = sim.user?.sim.combo;
      if (combo && combo.events.length) {
        const ends = combo.events.filter((e) => e.kind === "end");
        console.log(`  combo: ${combo.events.filter((e) => e.kind === "combo").length} hits, max ${combo.maxCombo}, now ${combo.comboNum} (combo damage ${combo.comboDamage}, score ${combo.comboScore}); finished ${JSON.stringify(combo.comboCounts)}, score full ${combo.comboScoreFull}, game score ${combo.gameScore.score}`);
        const ij = combo.events.filter((e) => e.kind === "interjection");
        if (ij.length) console.log(`  combo interjections: ${ij.map((e) => `${e.time.toFixed(2)} ${e.name} (${e.comboDamage})`).join(", ")}`);
        if (ends.length) console.log(`  combo ends: ${ends.map((e) => `${e.time.toFixed(2)} x${e.comboNum}`).join(", ")}`);
      }
      if (se) for (const [id, f] of se.fx.picChars.fonts) if (f.log.length) console.log(`  pic chars ${id}: ${f.log.map((l) => `${l.time.toFixed(2)} "${l.text}"`).join(", ")}`);
      if (sim.flow) {
        const { describeEvent } = await import("../shared/engine/dungeonflow.ts");
        for (const { time, e } of sim.flow.events) console.log(`  flow ${time.toFixed(2)} ${describeEvent(e)}`);
        if (sim.flowLua?.calls.size) console.log(`  flow triggers: ${[...sim.flowLua.calls].map(([k, v]) => `${k} x${v}`).join(", ")}${sim.flowLua.errors.size ? `; errors ${[...sim.flowLua.errors.keys()].join("; ")}` : ""}`);
        if (sim.flowSounds.length) console.log(`  flow sounds: ${sim.flowSounds.join(", ")}`);
      }
      if (args.includes("--userlog") && sim.user) for (const l of sim.user.sim.log) console.log(`  user ${l.time.toFixed(2)} ${l.kind} ${l.text}`);
      if (args.includes("--follow") && sim.user) {
        const p = sim.user.sim.pos;
        followAt = [p[0], p[1] + 110, p[2]];
      }
      for (const line of sim.statusLines(99)) console.log(`  npcsim ${line}`);
      if (sim.gage) {
        const strs = sim.gage.dialog.controls.flatMap((c) => c.d.strings.filter((x) => x.msg).map((x) => `${c.name}="${x.msg}"`));
        const shown = sim.gage.dialog.controls.filter((c) => c.show).flatMap((c) => c.pictures.filter((p) => p.show && p.d.point).map((p) => p.d.tex?.key ?? "?"));
        console.log(`  gage pictures: ${shown.join(" ")}; strings ${strs.join(" ")}; created ${sim.gage.created.map((x) => x.name).join(", ") || "-"}`);
        if (sim.skillSlot) {
          const b = sim.skillSlot;
          const cool = b.dialog.getControl("Static_Skill_Cool_Time")?.d.strings.map((x) => x.msg || "·").join(" ");
          const fades = b.dialog.getControl("Static_Skill_Cool_Time_Fade")?.pictures.map((p) => (p.show ? "■" : "□")).join("");
          const glow = ["Static_EL_SKILL_B", "Static_EL_SKILL_R"].map((n) => { const c = b.dialog.getControl(n); return `${n.slice(-1)}:${c?.show ? c.pictures.map((p) => (p.show ? "1" : "0")).join("") : "hidden"}`; }).join(" ");
          const icons = [1, 2, 3, 4].map((i) => b.dialog.getControl(`SlotA${i}`)?.d.slot?.itemTex?.key ?? "?").join(" ");
          console.log(`  skill slots: icons ${icons}; cool ${cool}; fades ${fades}; glow ${glow}; recharged ${b.created.filter((x) => x.name.endsWith("01")).length}`);
        }
      }
      if (sim.bossIntros.length) console.log(`  boss intro (ShowBossNameAtStart): ${sim.bossIntros.map((b) => `${b.time.toFixed(2)}s ${b.texture ?? "danger only"}`).join(", ")}`);
      if (se) {
        const st = se.fx.stats;
        console.log(`  npcsim effects created: ${st.sets} sets, ${st.particles} particles, ${st.meshes} meshes, ${st.damage} damage effects (set effects: ${se.fx.sets.stats.created}, failed ${se.fx.sets.stats.failed})`
          + `${st.setsMissing.size ? `; unknown sets ${[...st.setsMissing].join(", ")}` : ""}${st.particlesMissing.size ? `; unknown particles ${[...st.particlesMissing].join(", ")}` : ""}${st.meshesMissing.size ? `; unknown meshes ${[...st.meshesMissing].join(", ")}` : ""}${st.damageMissing.size ? `; unknown damage ${[...st.damageMissing].join(", ")}` : ""}`);
      }
      if (nl) {
        console.log(`  npcsim Lua: ${[...nl.calls.values()].reduce((x, y) => x + y, 0)} hook calls (${[...nl.calls.keys()].join(", ") || "-"}), ${[...nl.errors.values()].reduce((x, y) => x + y, 0)} errors`);
        for (const [m, n] of nl.errors) console.log(`  npcsim Lua error x${n}: ${m}`);
      }
    }
    if (t || opt("--npcsim")) scene.update(t);
    if (miss.length) console.log(`  missing NPC models: ${miss.join(", ")}`);
  }
  const orbit = dungeonInfo && !opt("--eye") ? stageCameraOrbit(units, w / h) : undefined;
  if (orbit && followAt) { orbit.center = followAt; orbit.distance = Number(opt("--distance") ?? 700); orbit.pitch = 0.12; }
  const cam0 = orbit ? orbitWorldCamera(world, w / h, orbit.center, orbit.distance, orbit.yaw, orbit.pitch) : worldCamera(world, w / h, { start: opt("--start") ? Number(opt("--start")) : undefined, eye: v3(opt("--eye")), lookAt: v3(opt("--at")), distance: opt("--distance") ? Number(opt("--distance")) : undefined });
  const cam = { ...shakenCamera(cam0, shake), screen: [w, h] as const };
  let drawn = 0, nParticles = 0;
  const px = await renderOffscreen(device, w, h, "rgba8unorm", (pass) => { ({ drawn, particles: nParticles } = drawWorld(pass, r, scene, cam)); });
  if (textDialogs || textNames) {
    const { TrueTypeFont } = await import("../shared/formats/ttf.ts");
    const { UKFontSet, dialogTextRuns, projectedTextRuns, drawTextRuns, HK_MAIN_FONT_FILE, HK_SUB_FONT_FILE } = await import("../shared/engine/freetypefont.ts");
    const faces = [HK_MAIN_FONT_FILE, HK_SUB_FONT_FILE].map((n) => assets.read(n)).filter((b): b is Uint8Array => !!b).map((b) => new TrueTypeFont(b));
    const fonts = new UKFontSet(faces, h / 768);
    const img = { width: w, height: h, data: px };
    // CX2Game::OnFrameRender: the units' names (RenderName) before FrontUIRender's dialogs
    const names = textNames?.(cam) ?? [];
    drawTextRuns(img, projectedTextRuns(names), fonts);
    const n = textDialogs ? drawTextRuns(img, dialogTextRuns(textDialogs(), [w, h]), fonts) : 0;
    const gs = gageSim?.units.filter((u) => u.smallGage).map((u) => `${u.placed.unit.name}:${u.showSmallGageAndName ? "shown" : "hidden"} a${u.smallGage!.alpha.toFixed(0)} ${u.sim.nowHP.toFixed(0)}/${u.sim.maxHP.toFixed(0)}`) ?? [];
    for (const su of gageSim?.units ?? []) {
      const b = su.bossGage;
      if (b) console.log(`  boss gauge ${su.placed.unit.name}: ${b.show ? "shown" : "hidden"} HP ${su.sim.nowHP.toFixed(0)}/${su.sim.maxHP.toFixed(0)}${b.last ? ` · colour ${b.last.color}${b.last.bottomColor !== undefined ? ` over ${b.last.bottomColor}` : ""} · length ${b.last.length.toFixed(1)} · x${b.last.barNumber}` : ""}`);
    }
    console.log(`  text: ${n} dialog strings, ${names.length} NPC names (${names.map((t) => `${t.text}@${t.x},${t.y}`).join(" ")}); small gauges ${gs.join(", ") || "-"}`);
  }
  const out = opt("--out") ?? `${data.dataFileName.replace(/\.[^.]+$/, "")}.gpu.png`;
  writeFileSync(out, encodePng(w, h, px));
  if (dungeonInfo) {
    const d = dungeonInfo.dungeon.data;
    console.log(`dungeon ${d.dungeonID} ${d.name.trim()} (${d.dataFileName}) stage ${dungeonInfo.s}/${dungeonInfo.dungeon.stages.length} sub ${dungeonInfo.sub ?? "all"}/${dungeonInfo.stage.subStages.length}: ${units.length} NPCs`);
    for (const u of units) console.log(`  [${u.subStage}.${u.group}] ${u.npcID} ${u.enumName ?? ""} ${u.name} Lv${u.level} start ${u.startKey} pos ${u.pos.map((x) => x.toFixed(0)).join(",")} rotY ${u.rotateDegree[1].toFixed(0)} scale ${u.scale.toFixed(2)}${u.boss ? " BOSS" : ""}`);
  }
  console.log(`${out}: world ${data.worldID} ${data.worldName} (${data.dataFileName}), ${scene.items.length} objects, ${drawn} draws`);
  if (scene.particles) console.log(`  particles: ${scene.particles.objects.length} world particle objects, ${scene.particles.engine.instances().length} sequences, ${nParticles} particles drawn`);
  console.log(`  eye ${cam.eye.map((x) => x.toFixed(0)).join(",")} lookAt ${cam.lookAt.map((x) => x.toFixed(0)).join(",")} fov ${(cam.fovy * 180 / Math.PI).toFixed(1)} near ${cam.near} far ${cam.far}`);
  if (scene.missing.length) console.log(`  missing meshes: ${scene.missing.join(", ")}`);
  if (Object.keys(scene.skipped).length) console.log(`  not drawn: ${JSON.stringify(scene.skipped)}`);
  scene.destroy();
  device.destroy();
}

async function snapParticle(seqName: string): Promise<void> {
  const { loadParticleSystems } = await import("../shared/engine/particles.ts");
  const { msvcRand } = await import("../shared/engine/particlesim.ts");
  const { buildParticlePreview, drawParticlePreview, previewCamera, particleTypeName } = await import("../shared/render/particleview.ts");
  const systems = loadParticleSystems((n) => assets.read(n));
  const order = ["gameMajor", "gameMinor", "uiMajor", "uiMinor"] as const;
  const sys = (opt("--system") as (typeof order)[number] | undefined) ?? order.find((k) => systems.systems[k].has(seqName));
  const t = sys ? systems.systems[sys].get(seqName) : undefined;
  if (!sys || !t) { console.error(`no particle templet ${seqName}`); process.exit(1); }
  const device = await headlessDevice();
  if (!device) { console.error("no WebGPU adapter (set VK_ICD_FILENAMES, see tools/gpu/README.md)"); process.exit(2); }
  device.addEventListener("uncapturederror", (e) => console.error("GPU error:", (e as GPUUncapturedErrorEvent).error.message));
  const [w, h] = (opt("--size") ?? "640x480").split("x").map(Number) as [number, number];
  const r = new XRenderer(device, "rgba8unorm");
  r.setCartoonTexture(decodeImage(assets.read("CartoonNormal.bmp")!));
  const pv = await buildParticlePreview(r, {
    systems, rand: msvcRand(Number(opt("--seed") ?? 1)),
    xet: async (n) => { const b = assets.read(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
  }, sys, seqName, async (n) => { const b = assets.read(n); return b ? loadModel(b) : undefined; },
  (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } },
  { emit: opt("--emit") ? (opt("--emit")!.split(",").map(Number).concat([NaN]).slice(0, 2).map((v, i, a) => (Number.isNaN(v) ? a[0]! : v)) as [number, number]) : undefined });
  const secs = Number(opt("--t") ?? 0.5);
  for (let i = 0; i < Math.round(secs * 60); i++) pv!.step(1 / 60);
  const at = (opt("--at") ?? "0,100,0").split(",").map(Number) as [number, number, number];
  const D = Math.PI / 180;
  const cam = previewCamera(w / h, at, Number(opt("--distance") ?? 1000), Number(opt("--yaw") ?? 0) * D, Number(opt("--pitch") ?? 10) * D);
  let res = { drawn: 0, particles: 0 };
  // a neutral grey: additive effects stay visible
  const px = await renderOffscreen(device, w, h, "rgba8unorm", (pass) => { res = drawParticlePreview(pass, pv!, cam); }, [0.16, 0.17, 0.2, 1]);
  const out = opt("--out") ?? `${seqName}.particle.png`;
  writeFileSync(out, encodePng(w, h, px));
  const seqs = pv!.particles.engine.instances();
  console.log(`${out}: ${sys} "${seqName}" ${particleTypeName(t.particleType)}${t.meshName ? ` ${t.meshName}` : ""} at ${secs}s: ${seqs.length} sequences, ${res.particles} particles, ${res.drawn} draws`);
  console.log(`  layer ${t.layer} blend ${t.srcBlend}/${t.destBlend} billboard ${t.billboardType} emit ${t.emitRate.join("-")} max ${t.maxParticles} lifetime ${t.lifetime.join("-")}`);
  if (pv!.missing.length) console.log(`  missing: ${pv!.missing.join(", ")}`);
  pv!.destroy();
  device.destroy();
}

async function snapXMesh(tName: string): Promise<void> {
  const { loadXMeshPlayers, XMESH_PLAYER_IDS } = await import("../shared/engine/xmeshplayers.ts");
  const { msvcRand } = await import("../shared/engine/particlesim.ts");
  const { previewCamera } = await import("../shared/render/particleview.ts");
  const { buildXMeshPreview, drawXMeshPreview } = await import("../shared/render/xmesh.ts");
  const { XRENDER_TYPES, LifeType, MeshType } = await import("../shared/formats/xmeshplayer.ts");
  const players = loadXMeshPlayers((n) => assets.read(n));
  const pid = (opt("--player") as (typeof XMESH_PLAYER_IDS)[number] | undefined) ?? XMESH_PLAYER_IDS.find((k) => players.players[k].has(tName));
  const t = pid ? players.players[pid].get(tName) : undefined;
  if (!pid || !t) { console.error(`no XMeshPlayer templet ${tName}`); process.exit(1); }
  const device = await headlessDevice();
  if (!device) { console.error("no WebGPU adapter (set VK_ICD_FILENAMES, see tools/gpu/README.md)"); process.exit(2); }
  device.addEventListener("uncapturederror", (e) => console.error("GPU error:", (e as GPUUncapturedErrorEvent).error.message));
  const [w, h] = (opt("--size") ?? "640x480").split("x").map(Number) as [number, number];
  const r = new XRenderer(device, "rgba8unorm");
  r.setCartoonTexture(decodeImage(assets.read("CartoonNormal.bmp")!));
  const pv = await buildXMeshPreview(r, players, pid, tName,
    async (n) => { const b = assets.read(n); return b ? loadModel(b) : undefined; },
    (n) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } },
    async (n) => { const b = assets.read(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
    { pause: 1e9, maxLife: 1e9, rand: msvcRand(Number(opt("--seed") ?? 1)) });
  const eng = pv!.engine, inst = pv!.root;
  const secs = Number(opt("--t") ?? 0.3);
  for (let i = 0; i < Math.round(secs * 60); i++) eng.step(1 / 60);
  const at = (opt("--at") ?? "0,100,0").split(",").map(Number) as [number, number, number];
  const D = Math.PI / 180;
  const cam = previewCamera(w / h, at, Number(opt("--distance") ?? 1000), Number(opt("--yaw") ?? 0) * D, Number(opt("--pitch") ?? 10) * D);
  let res = { drawn: 0, instances: 0 };
  const px = await renderOffscreen(device, w, h, "rgba8unorm", (pass) => { res = drawXMeshPreview(pass, pv!, cam); }, [0.16, 0.17, 0.2, 1]);
  const out = opt("--out") ?? `${tName}.xmesh.png`;
  writeFileSync(out, encodePng(w, h, px));
  const s = inst?.skin;
  console.log(`${out}: ${pid} "${tName}" ${MeshType[t.meshType]} ${t.meshName} at ${secs}s: ${eng.instances.length} live, ${res.instances} drawn`);
  console.log(`  ${LifeType[t.lifeType]} render ${XRENDER_TYPES[inst?.data.renderType ?? t.renderType]} layer ${t.layer} blend ${t.srcBlend}/${t.destBlend} billboard ${t.billboardType}`);
  if (inst) console.log(`  pos ${inst.pos.map((v) => v.toFixed(1)).join(",")} size ${inst.size.map((v) => v.toFixed(2)).join(",")} color ${inst.color.map((v) => v.toFixed(2)).join(",")}${s ? ` anim ${s.clip?.name ?? "-"} ${s.currTime.toFixed(3)}/${s.maxTime.toFixed(3)}s state ${s.state}` : ""}`);
  else console.log("  CreateInstance returned NULL (mesh did not open)");
  if (pv!.missing.length) console.log(`  missing: ${pv!.missing.join(", ")}`);
  pv!.destroy();
  device.destroy();
}

async function snapEffectSet(setName: string): Promise<void> {
  const { createClientLua } = await import("../shared/engine/startup.ts");
  const { loadEffectSets } = await import("../shared/engine/effectsets.ts");
  const { loadParticleSystems } = await import("../shared/engine/particles.ts");
  const { loadXMeshPlayers } = await import("../shared/engine/xmeshplayers.ts");
  const { msvcRand } = await import("../shared/engine/particlesim.ts");
  const { previewCamera } = await import("../shared/render/particleview.ts");
  const { buildEffectSetPreview } = await import("../shared/render/effectset.ts");
  const { effectSetFamily, pickEffectSetMotion, classFamily } = await import("../shared/engine/effectsetunit.ts");
  const { UnitManager } = await import("../shared/engine/unitmanager.ts");
  const { EffectType } = await import("../shared/engine/effectsets.ts");
  const { loadDamageEffects } = await import("../shared/engine/damageeffects.ts");
  const sets = loadEffectSets(createClientLua(assets, { record: false }).host);
  // --no-damage: count ET_DAMAGE_EFFECT entries instead of running them
  const damage = args.includes("--no-damage") ? undefined : loadDamageEffects(createClientLua(assets, { record: false }).host).templets;
  const set = (opt("--set") as "ui" | "game" | undefined) ?? (sets.sets.game.has(setName) ? "game" : "ui");
  const data = sets.sets[set].get(setName);
  if (!data) { console.error(`no effect set ${setName}`); process.exit(1); }
  // the unit: --unit MOTION [--clip NAME], else guessed from the set name; --no-unit for none
  let unitName = opt("--unit"), clipName = opt("--clip");
  if (!unitName && !args.includes("--no-unit")) {
    const fam = effectSetFamily(setName);
    if (fam) {
      const um = new UnitManager(createClientLua(assets, { record: false }).host);
      um.load();
      const files: string[] = [];
      for (const [cls, t] of [...um.unitTemplets].sort((a, b) => a[0] - b[0])) {
        if (classFamily(um.enumName("UNIT_CLASS", cls) ?? "") !== fam) continue;
        for (const g of t.gameMotion) if (g && !files.includes(g)) files.push(g);
      }
      const cand = [];
      for (const f of files) {
        const b = assets.read(f);
        const m = b ? await loadModel(b) : undefined;
        cand.push({ file: f, clips: m ? m.clips.map((x) => x.name) : [] });
      }
      const pick = pickEffectSetMotion(setName, cand);
      if (pick) { unitName = pick.file; clipName ??= pick.clip; }
      unitName ??= files[0];
    }
  }
  const unitModel = unitName ? await loadModel(assets.read(unitName) ?? (console.error(`missing ${unitName}`), process.exit(1))) : undefined;
  const device = await headlessDevice();
  if (!device) { console.error("no WebGPU adapter (set VK_ICD_FILENAMES, see tools/gpu/README.md)"); process.exit(2); }
  device.addEventListener("uncapturederror", (e) => console.error("GPU error:", (e as GPUUncapturedErrorEvent).error.message));
  const [w, h] = (opt("--size") ?? "800x600").split("x").map(Number) as [number, number];
  const r = new XRenderer(device, "rgba8unorm");
  r.setCartoonTexture(decodeImage(assets.read("CartoonNormal.bmp")!));
  const systems = loadParticleSystems((n) => assets.read(n));
  const players = loadXMeshPlayers((n) => assets.read(n));
  const tex = (n: string) => { const b = assets.read(n); try { return b ? decodeImage(b) : undefined; } catch { return undefined; } };
  const pv = await buildEffectSetPreview(r, sets, systems, players, set, setName,
    async (n) => { const b = assets.read(n); return b ? loadModel(b) : undefined; }, tex,
    async (n) => { const b = assets.read(n); try { return b ? new XetFile(b) : undefined; } catch { return undefined; } },
    { unit: unitModel ? { model: unitModel, clip: clipName } : undefined, hyper: args.includes("--hyper"), pause: 1e9, maxTime: 1e9, damage, rand: msvcRand(Number(opt("--seed") ?? 1)) });
  const secs = Number(opt("--t") ?? 0.5);
  for (let i = 0; i < Math.round(secs * 60); i++) pv!.step(1 / 60);
  const at = (opt("--at") ?? "0,100,0").split(",").map(Number) as [number, number, number];
  const D = Math.PI / 180;
  const cam = pv!.shaken(previewCamera(w / h, at, Number(opt("--distance") ?? 1200), Number(opt("--yaw") ?? 0) * D, Number(opt("--pitch") ?? 10) * D));
  let res = { drawn: 0, meshes: 0, particles: 0 };
  const px = await renderOffscreen(device, w, h, "rgba8unorm", (pass) => { res = pv!.draw(pass, cam); }, [0.16, 0.17, 0.2, 1]);
  const out = opt("--out") ?? `${setName}.effectset.png`;
  writeFileSync(out, encodePng(w, h, px));
  const st = pv!.engine.stats;
  console.log(`${out}: ${set} "${setName}" at ${secs}s (${["ESTT_ANIM", "ESTT_CUSTOM"][data.timerType]}), unit ${unitName ?? "-"}${pv!.unit.clip ? ` clip ${pv!.unit.clip.name} (${pv!.unit.duration.toFixed(2)}s)` : ""}`);
  console.log(`  effects ${data.effects.length}: created ${st.created} (damage ${st.damage}), failed ${st.failed}, damage effects skipped ${st.unsupported}; camera shakes ${st.shakes}/${data.cameraShakes.length}`);
  const ds = pv!.damage?.stats;
  if (ds) console.log(`  damage effects: created ${ds.created} (children ${ds.children}), failed ${ds.failed}, particles ${ds.particles}, shakes ${ds.shakes}, sounds skipped ${ds.sounds}; live ${pv!.damage!.live.map((d) => d.name).join(", ") || "-"}${ds.missing.size ? `; missing ${[...ds.missing].join(", ")}` : ""}`);
  console.log(`  drawn: ${res.meshes} mesh instances, ${res.particles} particles; live ${pv!.xmeshes.instances.length} meshes / ${pv!.particles.engine.instances().length} sequences`);
  for (const [i, e] of data.effects.entries()) console.log(`   ${i}: ${EffectType[e.type]} ${e.name}${e.hyperName ? ` (hyper ${e.hyperName})` : ""} @${e.startTime.toFixed(2)}${e.boneName ? ` bone ${e.boneName}` : ""}${e.trace ? " TRACE" : ""} ${pv!.inst?.created[i] ? "created" : "pending"}`);
  if (st.missing.size) console.log(`  missing templets: ${[...st.missing].join(", ")}`);
  if (pv!.missing.length) console.log(`  missing resources: ${pv!.missing.join(", ")}`);
  pv!.destroy();
  device.destroy();
}
