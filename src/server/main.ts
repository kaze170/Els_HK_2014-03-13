/**
 * Dev server: serves the WebGPU model viewer and streams assets straight out of data/*.kom.
 *   bun run dev            (PORT env, default 3000; binds 0.0.0.0)
 * Routes:
 *   GET /                      viewer page
 *   GET /app.js                client bundle (built on demand from src/client/viewer.ts)
 *   GET /api/search?q=&kind=   mesh / motion name search  -> [{ name, size, kom }]
 *   GET /api/items?q=&unit=    item templet search over Item.kim (name or ID; unit = UNIT_TYPE)
 *   GET /api/item/<id>         one item templet, all fields
 *   GET /api/npcs?q=           NPC search over NPCTemplet.lua (name, NUI_ enum, model or ID)
 *   GET /api/npc/<id>          NPC templet + NPCStat + INIT_MOTION from the NPC's script
 *   GET /api/npcscript/<id>    the NPC script's state machine data (npcstates.ts readNPCScript: INIT_STATE,
 *                              state tables, INIT_PHYSIC, INIT_AI), for the client-side CX2GUNPC sim (npcsim.ts)
 *   GET /api/userscript/<file> a user class script's state tables (userstates.ts readUserScript: INIT_PHYSIC,
 *                              ESSI_* states), for the client-side CX2GUUser sim (usersim.ts)
 *   GET /api/npceffects?ids=1,2  the effect sets / mesh-player / particle / damage-effect templets those NPCs
 *                              can create (npceffects.ts npcEffectRefs: state EFFECT_SETs + script string constants);
 *                              &user=<script> adds the user's skill effects, &flow=1 the sub-stage flow's particles
 *                              (dungeonflow.ts FLOW_PARTICLES: curtains, portal magic squares)
 *   GET /api/dialog?scripts=a.lua,b.lua   a KTDGUI dialog built by DLG scripts (uidialog.ts loadDialog: controls,
 *                              pictures with their points and TET pieces, strings), e.g. the user's gauge (gageui.ts)
 *                              &pieces=FILE:KEY,FILE  extra atlas entries code sets at run time (the skill slots' icons)
 *   GET /api/worlds?q=         WorldData.lua entries (name, WI_ enum, file or ID)
 *   GET /api/dungeons?q=       DungeonData.lua entries (name, file or ID)
 *   GET /api/dungeon/<id>      CX2Dungeon: DungeonData + STAGE_LIST (stages, sub-stages, NPC_GROUP) + DUNGEON_MAP
 *   GET /api/dungeon/<id>/stage/<s>?sub=N|all   the stage's NPCs placed on its world's line map (stageUnits)
 *   GET /api/world/<id>        CX2World built by running the world script (objects, sky domes, fog, line map);
 *                              Map values are sent as { "$map": [[k, v], ...] }; ?game=1 runs it as inside a
 *                              game (g_pX2Game: game particle systems, as dungeon stages do)
 *   GET /api/particles?q=      particle templets of the four systems (name or mesh name)
 *   GET /api/particle/<system>/<name>   one templet with its TRACE / FINAL sequences (subset JSON)
 *   GET /api/xmeshes?q=        XMeshPlayer templets of the four mesh players (name or mesh name)
 *   GET /api/xmesh/<player>/<name>   one XMeshPlayer templet (JSON)
 *   GET /api/effectsets?q=     CX2EffectSet templets of the UI / game sets (name or effect name)
 *   GET /api/effectset/<ui|game>/<name>   one set with the mesh-player / particle / damage-effect templets it can create
 *                              and a suggested unit (motion file + clip guessed from the set name)
 *   GET /api/world/<id>/particles?game=1   the particle templets its CX2WorldObjectParticle objects use
 *                              (with TRACE / FINAL sequences), { gameMajor: { name: ParticleSequence }, ... }
 *   GET /asset/<name>          raw member bytes (client's flat, case-insensitive name lookup), after the
 *                              KGCMassFileManager mapping (MassFileMappingList_HK.lua at the build date)
 */
import { picCharTextureNames } from "../shared/engine/picchar.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { KomAssets } from "../node/komassets.ts";
import { ItemGrade, ItemType, KimFile, UseType, type ItemTemplet } from "../shared/formats/kim.ts";
import { StringTable } from "../shared/formats/ess.ts";
import { createClientLua } from "../shared/engine/startup.ts";
import { loadSkillData, skillDataForClass, type SkillData } from "../shared/engine/skills.ts";
import { buffDataFor, loadBuffData, type BuffData } from "../shared/engine/buffs.ts";
import { loadWayOfSword, WAY_OF_SWORD_DEFAULTS, type WayOfSwordConsts } from "../shared/engine/wayofsword.ts";
import { userEffectRefs } from "../shared/engine/usereffects.ts";
import { addAtlasPiece, loadDialog, uiTextureResolver, type DialogData } from "../shared/engine/uidialog.ts";
import { imageSize } from "../shared/formats/image.ts";
import { TetFile } from "../shared/formats/tet.ts";
import { UnitManager, type NPCMotion } from "../shared/engine/unitmanager.ts";
import { WorldManager, type World } from "../shared/engine/world.ts";
import { DungeonManager, stageUnits, type Dungeon } from "../shared/engine/dungeon.ts";
import { BOSS_INTRO_PARTICLES, FLOW_PARTICLES } from "../shared/engine/dungeonflow.ts";
import { mappedAssets } from "../shared/engine/massfile.ts";
import { loadXMeshPlayers, type XMeshPlayers, type XMeshPlayerId } from "../shared/engine/xmeshplayers.ts";
import { loadParticleSystems, subsetParticleSystems, type ParticleSystems } from "../shared/engine/particles.ts";
import { loadEffectSets, EffectType, type EffectSetId, type EffectSets } from "../shared/engine/effectsets.ts";
import { damageEffectClosure, loadDamageEffects, type DamageEffects } from "../shared/engine/damageeffects.ts";
import { classFamily, effectSetFamily, pickEffectSetMotion } from "../shared/engine/effectsetunit.ts";
import { effectTarget } from "../shared/engine/effectsetsim.ts";
import { loadModel } from "../shared/render/model.ts";
import { readNPCScript, type NPCScript } from "../shared/engine/npcstates.ts";
import { readUserScript, type UserScript } from "../shared/engine/userstates.ts";
import { bytecodeStrings, npcEffectBundle, npcEffectRefs, type NPCEffectBundle, type NPCEffectRefs } from "../shared/engine/npceffects.ts";

const ROOT = join(import.meta.dir, "../..");
const PORT = Number(process.env.PORT ?? 3000);
const rawAssets = new KomAssets(join(ROOT, "data"));
let assets = rawAssets;
const entries = assets.entries().sort((a, b) => a.name.localeCompare(b.name));
const meshes = entries.filter((e) => /\.(x|y)$/i.test(e.name));
console.log(`[server] ${entries.length} KOM members, ${meshes.length} meshes`);

// CX2ItemManager: the client only ever reads the preprocessed table (Item.lua is not shipped).
const kimBytes = assets.read("Item.kim");
const kim = kimBytes ? new KimFile(kimBytes) : undefined;
if (kim) console.log(`[server] Item.kim: ${kim.numItems} items, ${kim.numSets} sets`);
// CX2UnitManager on the client Lua state (string table: General.ess next to the client)
const essPath = join(ROOT, "data/general.ess");
const strings = existsSync(essPath) ? StringTable.parse(new Uint8Array(readFileSync(essPath))) : undefined;
const units = (() => {
  const t0 = performance.now();
  const { host, mapping } = createClientLua(rawAssets, { record: false });
  const um = new UnitManager(host, strings);
  um.load();
  assets = mappedAssets(rawAssets, mapping.resolve((n) => rawAssets.read(n) !== undefined));
  const motions = new Map<number, NPCMotion | undefined>();
  for (const id of um.npcs.keys()) motions.set(id, um.npcMotion(id));
  console.log(`[server] units: ${um.unitTemplets.size} unit templets, ${um.npcs.size} NPCs (${[...motions.values()].filter(Boolean).length} with INIT_MOTION) in ${(performance.now() - t0).toFixed(0)} ms`);
  return { um, motions, host, scripts: new Map<string, NPCScript | null>() };
})();
/** CX2GUNPC::InitState etc. on the units' Lua state (one parse per script file) */
function npcScript(id: number): NPCScript | undefined {
  const n = units.um.npcs.get(id);
  const file = n?.templet.luaFileName;
  if (!file) return undefined;
  const key = file.toLowerCase();
  let s = units.scripts.get(key);
  if (s === undefined) {
    const env = units.host.loadManager(file);
    s = (env && readNPCScript(units.host.vm, env, file)) ?? null;
    units.scripts.set(key, s);
  }
  return s ?? undefined;
}
/** CX2GUUser::InitState* on the units' Lua state (user class scripts, e.g. Elsword_SwordMan.lua) */
const userScripts = new Map<string, UserScript | null>();
function userScript(file: string): UserScript | undefined {
  if (!/^[A-Za-z0-9_]+\.lua$/.test(file)) return undefined;
  const key = file.toLowerCase();
  let s = userScripts.get(key);
  if (s === undefined) {
    const env = units.host.loadManager(file);
    s = (env && readUserScript(units.host.vm, env, file)) ?? null;
    userScripts.set(key, s);
  }
  return s ?? undefined;
}
/** the skill scripts (engine/skills.ts), loaded once on a recording Lua state */
let skillDataAll: SkillData | undefined;
function skillData(): SkillData {
  if (!skillDataAll) {
    const t = performance.now();
    skillDataAll = loadSkillData(createClientLua(assets, { record: true }).host);
    const d = skillDataAll;
    console.log(`[server] skills: ${Object.keys(d.templets).length} templets, ${d.tree.length} tree entries in ${Math.round(performance.now() - t)} ms${d.errors.length ? `, errors: ${JSON.stringify(d.errors)}` : ""}`);
  }
  return skillDataAll;
}
/** the buff scripts (engine/buffs.ts BattleFieldBuffTemplet / Factor), loaded once */
let buffDataAll: BuffData | undefined;
function buffData(): BuffData {
  if (!buffDataAll) {
    const t = performance.now();
    buffDataAll = loadBuffData(createClientLua(assets, { record: false }).host);
    const d = buffDataAll;
    console.log(`[server] buffs: ${Object.keys(d.templets).length} templets, ${Object.keys(d.factors).length} factors in ${Math.round(performance.now() - t)} ms${d.errors.length ? `, errors: ${JSON.stringify(d.errors)}` : ""}`);
  }
  return buffDataAll;
}
/** WayOfSword.lua's WAY_OF_SWORD constants (engine/wayofsword.ts), loaded once */
let wayOfSwordConsts: WayOfSwordConsts | undefined;
function wayOfSword(): WayOfSwordConsts {
  if (!wayOfSwordConsts) {
    const c = loadWayOfSword(createClientLua(assets, { record: false }).host);
    if (!c) console.log("[server] WayOfSword.lua unavailable: the C++ defaults");
    wayOfSwordConsts = c ?? { ...WAY_OF_SWORD_DEFAULTS };
  }
  return wayOfSwordConsts;
}
/** a KTDGUI dialog built from DLG scripts (engine/uidialog.ts loadDialog), cached per script list */
const dialogCache = new Map<string, DialogData>();
const uiTextures = uiTextureResolver((n) => assets.read(n), imageSize, (b) => new TetFile(b));
function dialog(scripts: string[], pieces: [string, string?][] = []): DialogData {
  const k = `${scripts.join(",")}|${pieces.map((p) => p.join(":")).join(",")}`.toUpperCase();
  let d = dialogCache.get(k);
  if (!d) {
    const r = loadDialog(createClientLua(assets, { record: false }).host, scripts, uiTextures);
    if (r.errors.length) console.log(`[server] dialog ${k}: ${r.errors.join("; ")}`);
    d = r.dialog;
    for (const [f, key] of pieces) addAtlasPiece(d, uiTextures, f, key);
    dialogCache.set(k, d);
  }
  return d;
}
/** the effect templets the given NPCs (and the user script `user`) can create (engine/npceffects.ts npcEffectRefs / npcEffectBundle) */
function npcEffects(ids: number[], user?: string, flow = false): NPCEffectBundle {
  const src = { sets: effectSets(), systems: particles(), players: xmeshes(), damage: damageEffects().templets, picCharTextures: picCharTextureNames().filter((n) => assets.has(n)) };
  const refs: NPCEffectRefs = { sets: [], meshes: [], particles: [], damage: [] };
  const seen = new Set<string>();
  for (const id of ids) {
    const sc = npcScript(id);
    if (!sc || seen.has(sc.file.toLowerCase())) continue;
    seen.add(sc.file.toLowerCase());
    const b = assets.read(sc.file);
    const r = npcEffectRefs(src, sc, b ? bytecodeStrings(b) : []);
    refs.sets.push(...r.sets);
    refs.meshes.push(...r.meshes);
    refs.particles.push(...r.particles);
    refs.damage.push(...r.damage);
  }
  const us = user ? userScript(user) : undefined;
  if (us) {
    const r = userEffectRefs(src, us);
    refs.sets.push(...r.sets);
    refs.meshes.push(...r.meshes);
    refs.particles.push(...r.particles);
    refs.damage.push(...r.damage);
  }
  if (flow) for (const q of FLOW_PARTICLES) if (src.systems.systems[q.system].has(q.sequence)) refs.particles.push(q);
  // the boss intro (ShowBossNameAtStart): the danger / name particles and the scripts' BOSS_NAME_TEX
  for (const q of BOSS_INTRO_PARTICLES) if (src.systems.systems[q.system].has(q.sequence)) refs.particles.push(q);
  const names = ids.map((id) => npcScript(id)?.bossGage.nameTex).filter((n): n is string => !!n && assets.has(n));
  return npcEffectBundle({ ...src, extraTextures: [...new Set(names)] }, refs);
}
function npcSummary(id: number) {
  const { um, motions } = units;
  const n = um.npcs.get(id)!, m = motions.get(id);
  return {
    id, enum: um.enumName("NPC_UNIT_ID", id), name: n.templet.name, classType: um.enumName("NPC_CLASS_TYPE", n.templet.classType) ?? n.templet.classType,
    isNPC: n.templet.isNPC, script: n.templet.luaFileName, model: m?.motionFileName || undefined, aniXet: m?.aniTexXET || undefined,
    xet: m?.changeTexXET || undefined, hp: n.stat?.maxHP,
  };
}
function searchNpcs(q: string, limit: number) {
  const id = /^\d+$/.test(q.trim()) ? Number(q.trim()) : undefined;
  if (id !== undefined && units.um.npcs.has(id)) return [npcSummary(id)];
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = [];
  for (const nid of [...units.um.npcs.keys()].sort((a, b) => a - b)) {
    const s = npcSummary(nid);
    if (!s.model) continue; // only things the viewer can show
    if (terms.every((w) => `${s.name} ${s.enum} ${s.model} ${s.script}`.toLowerCase().includes(w))) out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

// CX2WorldManager on its own client Lua state (each world script runs on the shared globals)
const worlds = (() => {
  const { host } = createClientLua(assets, { record: false });
  const wm = new WorldManager(host);
  wm.load();
  console.log(`[server] worlds: ${wm.worlds.length} WorldData entries`);
  const dm = new DungeonManager(host, strings);
  dm.load();
  console.log(`[server] dungeons: ${dm.dungeons.size} DungeonData entries`);
  return { wm, dm, cache: new Map<string, string>(), opened: new Map<number, World | null>(), dungeons: new Map<number, Dungeon | null>() };
})();
function openWorld(id: number): World | undefined {
  let w = worlds.opened.get(id);
  if (w === undefined) {
    const data = worlds.wm.worldData(id);
    w = data ? worlds.wm.openWorld(data, { inGame: true }) : null; // only dungeon stages use this
    worlds.opened.set(id, w);
  }
  return w ?? undefined;
}
function openDungeon(id: number): Dungeon | undefined {
  let d = worlds.dungeons.get(id);
  if (d === undefined) {
    d = worlds.dm.createDungeon(id) ?? null;
    worlds.dungeons.set(id, d);
  }
  return d ?? undefined;
}
function searchDungeons(q: string, limit: number) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = [];
  for (const d of worlds.dm.dungeons.values()) {
    const name = d.name.trim();
    if (terms.every((t) => `${d.dungeonID} ${name} ${d.dataFileName}`.toLowerCase().includes(t))) {
      out.push({ dungeonID: d.dungeonID, name, dataFileName: d.dataFileName, difficulty: d.difficulty, dungeonType: d.dungeonType, minLevel: d.minLevel, maxLevel: d.maxLevel });
    }
    if (out.length >= limit) break;
  }
  return out;
}
const mapJson = (_k: string, v: unknown) => (v instanceof Map ? { $map: [...v] } : v);
function searchWorlds(q: string, limit: number) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = [];
  for (const w of worlds.wm.worlds) {
    if (terms.every((t) => `${w.worldID} ${w.worldName} ${w.dataFileName}`.toLowerCase().includes(t))) out.push(w);
    if (out.length >= limit) break;
  }
  return out;
}
function worldJson(id: number, inGame: boolean): string | undefined {
  const key = `${id}:${inGame}`;
  let s = worlds.cache.get(key);
  if (s === undefined) {
    const data = worlds.wm.worldData(id); // first entry with the id wins (CX2WorldManager::AddWorldData_LUA)
    if (!data) return undefined;
    const w = worlds.wm.openWorld(data, { inGame });
    s = JSON.stringify(w, mapJson);
    worlds.cache.set(key, s);
  }
  return s;
}
let particleSystems: ParticleSystems | undefined;
function particles(): ParticleSystems {
  if (!particleSystems) {
    const t = performance.now();
    particleSystems = loadParticleSystems((n) => assets.read(n));
    console.log(`[server] particle systems compiled in ${Math.round(performance.now() - t)} ms${particleSystems.errors.length ? `, errors: ${JSON.stringify(particleSystems.errors)}` : ""}`);
  }
  return particleSystems;
}
let xmeshPlayers: XMeshPlayers | undefined;
function xmeshes(): XMeshPlayers {
  if (!xmeshPlayers) {
    const t = performance.now();
    xmeshPlayers = loadXMeshPlayers((n) => assets.read(n));
    console.log(`[server] XMeshPlayer scripts compiled in ${Math.round(performance.now() - t)} ms${xmeshPlayers.errors.length ? `, errors: ${JSON.stringify(xmeshPlayers.errors)}` : ""}`);
  }
  return xmeshPlayers;
}
function searchXMeshes(q: string, limit: number) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out: { player: string; name: string; meshType: number; mesh: string; lifeType: number; layer: number }[] = [];
  for (const [player, m] of Object.entries(xmeshes().players)) {
    for (const [name, t] of m) {
      const hay = `${name} ${t.meshName}`.toLowerCase();
      if (terms.every((x) => hay.includes(x))) out.push({ player, name, meshType: t.meshType, mesh: t.meshName, lifeType: t.lifeType, layer: t.layer });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

let effectSetData: EffectSets | undefined;
function effectSets(): EffectSets {
  if (!effectSetData) {
    const t = performance.now();
    effectSetData = loadEffectSets(createClientLua(assets, { record: false }).host);
    const e = effectSetData;
    console.log(`[server] effect sets: ui ${e.sets.ui.size}, game ${e.sets.game.size} in ${Math.round(performance.now() - t)} ms${e.errors.length ? `, errors: ${JSON.stringify(e.errors)}` : ""}`);
  }
  return effectSetData;
}
let damageEffectData: DamageEffects | undefined;
/** DamageEffect.lua + DamageEffect_INT.lua (CX2DamageEffect templets) */
function damageEffects(): DamageEffects {
  if (!damageEffectData) {
    const t = performance.now();
    damageEffectData = loadDamageEffects(createClientLua(assets, { record: false }).host);
    const e = damageEffectData;
    console.log(`[server] damage effects: ${e.templets.size} in ${Math.round(performance.now() - t)} ms${e.errors.length ? `, errors: ${JSON.stringify(e.errors)}` : ""}`);
  }
  return damageEffectData;
}
function searchEffectSets(q: string, limit: number) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = [];
  for (const [set, m] of Object.entries(effectSets().sets)) {
    for (const [name, d] of m) {
      if (out.length >= limit) return out;
      const hay = `${name} ${set} ${d.effects.map((e) => e.name).join(" ")}`.toLowerCase();
      if (terms.every((x) => hay.includes(x))) out.push({ set, name, effects: d.effects.length, shakes: d.cameraShakes.length, timer: d.timerType, family: effectSetFamily(name) });
    }
  }
  return out;
}
/** motion files per UNIT_CLASS family (UC_ELSWORD_* -> Motion_Elsword.x, ...), base class first */
const familyMotions = (() => {
  const m = new Map<string, string[]>();
  for (const [cls, t] of [...units.um.unitTemplets].sort((a, b) => a[0] - b[0])) {
    const f = classFamily(units.um.enumName("UNIT_CLASS", cls) ?? "");
    if (!f) continue;
    const list = m.get(f) ?? [];
    for (const g of t.gameMotion) if (g && !list.includes(g)) list.push(g);
    m.set(f, list);
  }
  return m;
})();
const clipNames = new Map<string, Promise<string[]>>();
function motionClips(name: string): Promise<string[]> {
  let p = clipNames.get(name);
  if (!p) {
    p = (async () => { const b = assets.read(name); try { return b ? (await loadModel(b, { optimizeKeys: false })).clips.map((c) => c.name) : []; } catch { return []; } })();
    clipNames.set(name, p);
  }
  return p;
}
async function effectSetJson(set: EffectSetId, name: string) {
  const d = effectSets().sets[set].get(name);
  if (!d) return undefined;
  const xm: Record<string, Record<string, unknown>> = { uiMajor: {}, uiMinor: {}, gameMajor: {}, gameMinor: {} };
  const prefs: { system: string; sequence: string }[] = [];
  const dnames: string[] = [];
  for (const e of d.effects) {
    const t = effectTarget(e.type);
    for (const n of [e.name, e.hyperName].filter(Boolean)) {
      if (t?.kind === "mesh") { const x = xmeshes().players[t.id].get(n); if (x) xm[t.id]![n] = x; }
      else if (t?.kind === "particle") prefs.push({ system: t.id, sequence: n });
      else if (t?.kind === "damage") dnames.push(n);
    }
  }
  // the damage effects (with their CREATE / DIE / HIT children), their main meshes and particles
  const dc = damageEffectClosure(damageEffects().templets, dnames);
  for (const n of dc.meshes) { const x = xmeshes().players.gameMajor.get(n); if (x) xm.gameMajor![n] = x; }
  for (const n of dc.particles) prefs.push({ system: "gameMajor", sequence: n });
  const damage = Object.fromEntries(dc.templets.map((t) => [t.name, t]));
  const family = effectSetFamily(name);
  const motions = family ? familyMotions.get(family) ?? [] : [];
  const pick = pickEffectSetMotion(name, await Promise.all(motions.map(async (file) => ({ file, clips: await motionClips(file) }))));
  const unit = pick && { family: family!, motion: pick.file, clip: pick.clip, motions };
  return {
    set, name, data: d, unit, effectTypes: d.effects.map((e) => EffectType[e.type]),
    xmeshes: xm, particles: subsetParticleSystems(particles(), prefs), damage, damageMissing: dc.missing,
  };
}

function searchParticles(q: string, limit: number) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = [];
  for (const [system, m] of Object.entries(particles().systems)) {
    for (const [name, t] of m) {
      if (out.length >= limit) return out;
      if (terms.every((x) => `${name} ${t.meshName} ${system}`.toLowerCase().includes(x))) {
        out.push({ system, name, type: t.particleType, mesh: t.meshName, emit: t.emitRate, layer: t.layer });
      }
    }
  }
  return out;
}
function worldParticlesJson(id: number, inGame: boolean): string | undefined {
  const w = worldJson(id, inGame);
  if (!w) return undefined;
  const world = JSON.parse(w) as { particles: { system: string; sequence: string }[] };
  return JSON.stringify(subsetParticleSystems(particles(), world.particles));
}

const UNIT_TYPES = ["NONE", "ELSWORD", "ARME", "LIRE", "RAVEN", "EVE", "CHUNG", "ARA", "ELESIS", "ADD"];

function itemSummary(t: ItemTemplet) {
  return {
    id: t.itemID, name: t.name, type: ItemType[t.itemType], grade: ItemGrade[t.itemGrade], use: UseType[t.useType],
    unit: UNIT_TYPES[t.unitType] ?? t.unitType, unitClass: t.unitClass, eqip: t.eqipPosition, level: t.useLevel, fashion: t.fashion,
    models: t.modelNames.filter(Boolean), xet: t.textureChangeXETName, aniXet: t.aniXETName, ani: t.aniName, shop: t.shopImage,
  };
}
function itemDetail(t: ItemTemplet) {
  const units = Array.from({ length: UNIT_TYPES.length }, (_, u) => u);
  const perUnit = <R>(f: (u: number) => R, skip: (r: R) => boolean) =>
    Object.fromEntries(units.map((u) => [UNIT_TYPES[u]!, f(u)] as const).filter(([, r]) => !skip(r)));
  const isZero = (v: number[]) => v.every((x) => x === 0), isOne = (v: number[]) => v.every((x) => x === 1);
  return {
    ...itemSummary(t), description: t.description, descriptionInShop: t.descriptionInShop, attachFrames: t.attachFrameNames.filter(Boolean),
    dropViewer: t.dropViewer, flags: t.flags >>> 0, flags2: t.flags2, itemLevel: t.itemLevel, price: t.price, pricePvP: t.pricePvPPoint,
    priceType: t.shopPriceType, period: t.periodType, quantity: t.quantity, endurance: t.endurance, setID: t.setID,
    setName: t.setID ? kim!.getSetItem(t.setID)?.setName : undefined, stat: t.stat, statRelLV: t.statRelLV, addMaxMP: t.addMaxMP,
    sockets: t.socketOptions, randomSockets: t.randomSocketOptions, buffFactors: t.buffFactorIndices, specialAbilities: t.specialAbilities,
    attachedMeshes: t.attachedMeshes, attachedParticles: t.attachedParticles,
    frameOffset: perUnit((u) => t.frameOffset(u), isZero), renderScale: perUnit((u) => t.renderScale(u), isOne),
    renderRotate: perUnit((u) => t.renderRotate(u), isZero), commonModel: perUnit((u) => t.commonItemModelName(u), (r) => !r),
    commonXet: perUnit((u) => t.commonItemXETName(u), (r) => !r), slashTrace: t.slashTraceColors(0, { ARA: 7, ELESIS: 8 }),
  };
}
function searchItems(q: string, unit: number | undefined, limit: number) {
  if (!kim) return [];
  const id = /^\d+$/.test(q.trim()) ? Number(q.trim()) : undefined;
  if (id !== undefined) { const t = kim.getItemTemplet(id); if (t) return [itemSummary(t)]; }
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = [];
  for (const t of kim.templets()) {
    if (unit !== undefined && t.unitType !== unit) continue;
    if (!t.modelName(0)) continue; // only things the viewer can show
    const hay = `${t.name} ${t.modelName(0)}`.toLowerCase();
    if (terms.every((w) => hay.includes(w))) out.push(itemSummary(t));
    if (out.length >= limit) break;
  }
  return out;
}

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
      if (path === "/api/items") {
        const u = url.searchParams.get("unit");
        return Response.json(searchItems(url.searchParams.get("q") ?? "", u ? Number(u) : undefined, Math.min(1000, Number(url.searchParams.get("limit") ?? 300))));
      }
      if (path.startsWith("/api/item/")) {
        const t = kim?.getItemTemplet(Number(path.slice(10)));
        return t ? Response.json(itemDetail(t)) : new Response("not found", { status: 404 });
      }
      if (path === "/api/npcs") {
        return Response.json(searchNpcs(url.searchParams.get("q") ?? "", Math.min(1000, Number(url.searchParams.get("limit") ?? 300))));
      }
      if (path.startsWith("/api/npc/")) {
        const id = Number(path.slice(9));
        const n = units.um.npcs.get(id);
        if (!n) return new Response("not found", { status: 404 });
        return Response.json({ ...npcSummary(id), templet: n.templet, stat: n.stat, motion: units.motions.get(id) });
      }
      if (path === "/api/npceffects") {
        const ids = (url.searchParams.get("ids") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
        return Response.json(npcEffects(ids, url.searchParams.get("user") ?? undefined, url.searchParams.get("flow") === "1"));
      }
      if (path === "/api/skills") {
        // the class's skill templets + power-rate tables (skillDataForClass), plus `extra` skill IDs
        const extra = (url.searchParams.get("extra") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 64);
        return Response.json(skillDataForClass(skillData(), Number(url.searchParams.get("class") ?? 1), extra));
      }
      if (path === "/api/buffs") {
        // the buff factors `factors` (default 1, the hyper mode) and their templets (buffDataFor)
        const ids = (url.searchParams.get("factors") ?? "1").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 64);
        return Response.json(buffDataFor(buffData(), ids));
      }
      if (path === "/api/wayofsword") return Response.json(wayOfSword());
      if (path === "/api/dialog") {
        // DLG_*.lua scripts run in order on one dialog (CKTDGUIDialog + OpenScriptFile): its controls, pictures, atlas pieces
        const scripts = (url.searchParams.get("scripts") ?? "").split(",").filter((n) => /^[\w.-]+\.lua$/i.test(n)).slice(0, 8);
        if (!scripts.length) return new Response("scripts= missing", { status: 400 });
        const pieces = (url.searchParams.get("pieces") ?? "").split(",").filter(Boolean).slice(0, 64)
          .map((x) => x.split(":") as [string, string?]).filter(([f]) => /^[\w.-]+$/.test(f));
        return Response.json(dialog(scripts, pieces));
      }
      if (path.startsWith("/api/userscript/")) {
        const s = userScript(decodeURIComponent(path.slice(16)));
        return s ? Response.json(s) : new Response("not found", { status: 404 });
      }
      if (path.startsWith("/api/npcscript/")) {
        const s = npcScript(Number(path.slice(15)));
        return s ? Response.json(s) : new Response("not found", { status: 404 });
      }
      if (path === "/api/dungeons") {
        return Response.json(searchDungeons(url.searchParams.get("q") ?? "", Math.min(1000, Number(url.searchParams.get("limit") ?? 600))));
      }
      const dm = /^\/api\/dungeon\/(\d+)(?:\/stage\/(\d+))?$/.exec(path);
      if (dm) {
        const d = openDungeon(Number(dm[1]));
        if (!d) return new Response("not found", { status: 404 });
        if (dm[2] === undefined) {
          const worldNames = Object.fromEntries(d.stages.map((st) => [st.worldID, worlds.wm.worldData(st.worldID)?.dataFileName ?? null]));
          return new Response(JSON.stringify({ ...d, worldNames }, mapJson), { headers: { "content-type": "application/json" } });
        }
        const stage = d.stages[Number(dm[2])];
        if (!stage) return new Response("no such stage", { status: 404 });
        const w = openWorld(stage.worldID);
        const sub = url.searchParams.get("sub") ?? "0";
        const um = units.um;
        const lookup = { npcs: um.npcs, enumName: um.enumName.bind(um), npcMotion: (id: number) => units.motions.get(id) };
        const list = w?.lineMap ? stageUnits(stage, w.lineMap, lookup, sub === "all" ? undefined : Number(sub)) : [];
        return Response.json({ worldID: stage.worldID, worldOk: !!w?.ok, worldColor: d.worldColor ?? stage.worldColor ?? null, unitColor: d.unitColor ?? stage.unitColor ?? null, units: list });
      }
      if (path === "/api/worlds") {
        return Response.json(searchWorlds(url.searchParams.get("q") ?? "", Math.min(1000, Number(url.searchParams.get("limit") ?? 600))));
      }
      if (path === "/api/particles") {
        return Response.json(searchParticles(url.searchParams.get("q") ?? "", Math.min(2000, Number(url.searchParams.get("limit") ?? 600))));
      }
      const pm = /^\/api\/particle\/(uiMajor|uiMinor|gameMajor|gameMinor)\/(.+)$/.exec(path);
      if (pm) {
        const name = decodeURIComponent(pm[2]!);
        if (!particles().systems[pm[1] as keyof ParticleSystems["systems"]].has(name)) return new Response("not found", { status: 404 });
        return Response.json(subsetParticleSystems(particles(), [{ system: pm[1]!, sequence: name }]));
      }
      if (path === "/api/xmeshes") {
        return Response.json(searchXMeshes(url.searchParams.get("q") ?? "", Math.min(2000, Number(url.searchParams.get("limit") ?? 600))));
      }
      const xm = /^\/api\/xmesh\/(uiMajor|uiMinor|gameMajor|gameMinor)\/(.+)$/.exec(path);
      if (xm) {
        const t = xmeshes().players[xm[1] as XMeshPlayerId].get(decodeURIComponent(xm[2]!));
        return t ? Response.json(t) : new Response("not found", { status: 404 });
      }
      if (path === "/api/effectsets") {
        return Response.json(searchEffectSets(url.searchParams.get("q") ?? "", Math.min(4000, Number(url.searchParams.get("limit") ?? 600))));
      }
      const em = /^\/api\/effectset\/(ui|game)\/(.+)$/.exec(path);
      if (em) {
        const j = await effectSetJson(em[1] as EffectSetId, decodeURIComponent(em[2]!));
        return j ? Response.json(j) : new Response("not found", { status: 404 });
      }
      const wp = /^\/api\/world\/(\d+)\/particles$/.exec(path);
      if (wp) {
        const s = worldParticlesJson(Number(wp[1]), url.searchParams.get("game") === "1");
        return s ? new Response(s, { headers: { "content-type": "application/json" } }) : new Response("not found", { status: 404 });
      }
      if (path.startsWith("/api/world/")) {
        const s = worldJson(Number(path.slice(11)), url.searchParams.get("game") === "1");
        return s ? new Response(s, { headers: { "content-type": "application/json" } }) : new Response("not found", { status: 404 });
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
