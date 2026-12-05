/**
 * The game's effect managers for simulated NPCs: g_pX2Game's CX2EffectSet, the game major / minor
 * CKTDGParticleSystem, the game major / minor CKTDGXMeshPlayer and CX2DamageEffect, driven by
 * what the NPCs play —
 *   - the state tables' EFFECT_SET entries (CX2GUNPC::CommonFrameMove_EffectSet, NPCSimHooks) and
 *     DELETE_EFFECT_SET_ON_STATE_END,
 *   - the Lua hooks' PlayEffectSet_LUA / CreateSequence_LUA / GameUnitCreateSequence_LUA /
 *     CreateInstance_LUA / DamageEffect CreateInstance_LUA(2) and the instance setters
 *     (engine/npclua.ts NPCLuaEffects).
 * Every instance lives in the same engines as the effect-set preview (effectsetsim.ts,
 * particlesim.ts, xmeshsim.ts, damageeffectsim.ts), so the renderer draws them as it draws a set.
 *
 * Which templets an NPC can create is known ahead of time (resources load asynchronously in the
 * viewer): the effect sets of its state tables, plus every string constant of its script's
 * bytecode that names a game effect set, a game particle, a game mesh-player templet or a damage
 * effect (or, ending in "_", prefixes one: names concatenated at run time) — then closed over
 * what those sets / damage effects create (npcEffectRefs).
 */
import { HIT_PARTICLES, ReactType, type DamageData, type HitResult, type HitTarget } from "./npchit.ts";
import type { Mat4 } from "../render/math.ts";
import { CameraShake } from "./camerashake.ts";
import { damageEffectClosure, type DamageEffectTemplet } from "./damageeffects.ts";
import { DamageEffectEngine, type DamageEffect, type DamageEffectOwner, type LandProvider } from "./damageeffectsim.ts";
import type { EffectSetData, EffectSets } from "./effectsets.ts";
import { EffectSetEngine, effectTarget, type EffectSetInstance, type EffectUnit } from "./effectsetsim.ts";
import type { Vec3 } from "./linemap.ts";
import type { NPCLuaEffects } from "./npclua.ts";
import type { NPCSim, NPCSimHooks } from "./npcsim.ts";
import type { NPCScript } from "./npcstates.ts";
import { npcEffectSetNames } from "./npcstates.ts";
import { particleSystemsFromSubset, subsetParticleSystems, type ParticleSystemId, type ParticleSystems } from "./particles.ts";
import { ParticleEngine, type Rand, type SequenceInstance } from "./particlesim.ts";
import type { XMeshPlayerId, XMeshPlayers } from "./xmeshplayers.ts";
import { XMeshEngine, type XMeshInstance, type XMeshResolver } from "./xmeshsim.ts";
import type { XMeshTemplet } from "../formats/xmeshplayer.ts";
import { readBytecode, type Proto } from "../lua/bytecode.ts";
import { picCharParticles, PicChars } from "./picchar.ts";
import { COMBO_PARTICLES } from "./combomanager.ts";
import type { ParticleSequence } from "../formats/particle.ts";
import type { CombatUnit } from "./combatstat.ts";

/** The templet catalogues the effects come from. */
export interface NPCEffectSources {
  sets: EffectSets;
  systems: ParticleSystems;
  players: XMeshPlayers;
  damage: Map<string, DamageEffectTemplet>;
  /** the pic-char texture files that exist (engine/picchar.ts; undefined: assume all do) */
  picCharTextures?: string[];
  /** textures code puts on particles at run time (ChangeTexForce: the boss names' BOSS_NAME_TEX) */
  extraTextures?: string[];
}

export interface NPCEffectRefs {
  sets: string[];
  meshes: { player: XMeshPlayerId; name: string }[];
  particles: { system: ParticleSystemId; sequence: string }[];
  damage: string[];
}

/** Every string constant of a compiled chunk (all prototypes). */
export function bytecodeStrings(bytes: Uint8Array): Set<string> {
  const out = new Set<string>();
  let root: Proto;
  try { root = readBytecode(bytes); } catch { return out; }
  const todo: Proto[] = [root];
  while (todo.length) {
    const p = todo.pop()!;
    for (const k of p.kgc) {
      if (typeof k === "string") out.add(k);
      else if (k && typeof k === "object" && "kgc" in k) todo.push(k as Proto);
    }
  }
  return out;
}

const GAME_PARTICLES: ParticleSystemId[] = ["gameMajor", "gameMinor"];
const GAME_MESHES: XMeshPlayerId[] = ["gameMajor", "gameMinor"];

/**
 * The templets an NPC can create: its states' effect sets and the names among `strings` (its
 * script's constants), closed over effect-set entries and damage effects (with their children).
 */
export function npcEffectRefs(src: NPCEffectSources, script: NPCScript | undefined, strings: Iterable<string> = []): NPCEffectRefs {
  const sets = new Set<string>(), damage = new Set<string>();
  const meshes = new Map<string, { player: XMeshPlayerId; name: string }>();
  const particles = new Map<string, { system: ParticleSystemId; sequence: string }>();
  const addMesh = (player: XMeshPlayerId, name: string) => { if (src.players.players[player]?.has(name)) meshes.set(`${player}:${name}`, { player, name }); };
  const addParticle = (system: ParticleSystemId, sequence: string) => { if (src.systems.systems[system]?.has(sequence)) particles.set(`${system}:${sequence}`, { system, sequence }); };
  if (script) for (const n of npcEffectSetNames(script)) sets.add(n);
  // names built at run time from a constant prefix ("Effectset_..._" .. "SLOW"): every templet
  // name with that prefix
  const all = strings instanceof Set ? strings as Set<string> : new Set(strings);
  const expanded = new Set(all);
  const prefixes = [...all].filter((x) => x.length >= 8 && x.length <= 200 && x.endsWith("_"));
  if (prefixes.length) {
    const catalogue = [
      ...src.sets.sets.game.keys(), ...src.damage.keys(),
      ...GAME_PARTICLES.flatMap((id) => [...src.systems.systems[id].keys()]),
      ...GAME_MESHES.flatMap((id) => [...src.players.players[id].keys()]),
    ];
    for (const n of catalogue) if (prefixes.some((x) => n.startsWith(x))) expanded.add(n);
  }
  for (const s of expanded) {
    if (!s || s.length > 200) continue;
    if (src.sets.sets.game.has(s)) sets.add(s);
    for (const id of GAME_PARTICLES) addParticle(id, s);
    for (const id of GAME_MESHES) addMesh(id, s);
    if (src.damage.has(s)) damage.add(s);
  }
  for (const name of sets) {
    const d = src.sets.sets.game.get(name);
    if (!d) continue;
    for (const e of d.effects) {
      const t = effectTarget(e.type);
      for (const n of [e.name, e.hyperName].filter(Boolean)) {
        if (t?.kind === "mesh") addMesh(t.id, n);
        else if (t?.kind === "particle") addParticle(t.id, n);
        else if (t?.kind === "damage") damage.add(n);
      }
    }
  }
  const c = damageEffectClosure(src.damage, damage);
  for (const n of c.meshes) addMesh("gameMajor", n);
  for (const n of c.particles) addParticle("gameMajor", n);
  // the hit impacts (CX2GUNPC / CX2GUUser AttackResult: FireDamageImpact*, DamageImpact*)
  for (const n of HIT_PARTICLES) addParticle("gameMajor", n);
  // the damage numbers (CX2Data's PicChar fonts: UI-major PicCharDamage / Red / …)
  for (const q of picCharParticles()) addParticle(q.system, q.sequence);
  // CX2ComboManager's interjections and the combo DAMAGE label
  for (const n of COMBO_PARTICLES) addParticle("gameMajor", n);
  return { sets: [...sets].filter((n) => src.sets.sets.game.has(n)), meshes: [...meshes.values()], particles: [...particles.values()], damage: c.templets.map((t) => t.name) };
}

/** The templets of `refs` as plain JSON (server → viewer). */
export interface NPCEffectBundle {
  sets: Record<string, EffectSetData>;
  xmeshes: Partial<Record<XMeshPlayerId, Record<string, XMeshTemplet>>>;
  particles: Partial<Record<ParticleSystemId, Record<string, ParticleSequence>>>;
  damage: Record<string, DamageEffectTemplet>;
  picCharTextures?: string[];
  extraTextures?: string[];
}

export function npcEffectBundle(src: NPCEffectSources, refs: NPCEffectRefs): NPCEffectBundle {
  const sets: Record<string, EffectSetData> = {};
  for (const n of refs.sets) { const d = src.sets.sets.game.get(n); if (d) sets[n] = d; }
  const xmeshes: NPCEffectBundle["xmeshes"] = {};
  for (const m of refs.meshes) { const t = src.players.players[m.player].get(m.name); if (t) (xmeshes[m.player] ??= {})[m.name] = t; }
  const damage: Record<string, DamageEffectTemplet> = {};
  for (const n of refs.damage) { const t = src.damage.get(n); if (t) damage[n] = t; }
  return { sets, xmeshes, particles: subsetParticleSystems(src.systems, refs.particles), damage, picCharTextures: src.picCharTextures, extraTextures: src.extraTextures };
}

/** Inverse of npcEffectBundle. */
export function npcEffectSourcesFromBundle(b: NPCEffectBundle): NPCEffectSources {
  const players: XMeshPlayers = { players: { uiMajor: new Map(), uiMinor: new Map(), gameMajor: new Map(), gameMinor: new Map() }, errors: [] };
  for (const [pl, m] of Object.entries(b.xmeshes)) for (const [n, t] of Object.entries(m ?? {})) players.players[pl as XMeshPlayerId].set(n, t);
  return {
    sets: { sets: { ui: new Map(), game: new Map(Object.entries(b.sets)) }, errors: [], rejected: [], skipped: [] },
    systems: particleSystemsFromSubset(b.particles),
    players,
    damage: new Map(Object.entries(b.damage)),
    picCharTextures: b.picCharTextures,
    extraTextures: b.extraTextures,
  };
}

/** Where an NPC's bones are (the renderer's / a CPU pose of its skin anim). */
export interface NPCBones {
  bonePos(name: string): Vec3 | undefined;
  boneMatrix?(name: string): Mat4 | undefined;
}

/** CX2GUNPC as CX2EffectSet / CX2DamageEffect see it. */
export class NPCEffectUnit implements EffectUnit, DamageEffectOwner {
  constructor(readonly sim: NPCSim, readonly bones?: NPCBones, readonly scale = 1, readonly level = 1) {}
  /** the NPC as its damage effects' attacker */
  get attacker(): { team: number; atkPhysic: number; atkMagic: number; level: number; combat: CombatUnit } {
    return { team: this.sim.team, atkPhysic: this.sim.stat.atkPhysic, atkMagic: this.sim.stat.atkMagic, level: this.level, combat: this.sim };
  }
  /** CEffect::AttackResult's owner part: the hit stop */
  effectHit(_e: DamageEffect, data: DamageData, h: HitResult): void {
    if (h.react === ReactType.NO_DAMAGE || h.react === ReactType.SENSOR) return;
    this.sim.stopTime = data.stopTimeAtt;
  }
  get pos(): Vec3 { return this.sim.pos; }
  get landPos(): Vec3 { return this.sim.landPos; }
  get isRight(): boolean { return this.sim.right; }
  get dirVector(): Vec3 { return this.sim.dirVector; }
  get rotateDegree(): Vec3 { return this.sim.dirDegree; }
  get scaleByUnit(): Vec3 { return [this.scale, this.scale, this.scale]; }
  bonePos(name: string): Vec3 | undefined { return this.bones?.bonePos(name); }
  boneMatrix(name: string): Mat4 | undefined { return this.bones?.boneMatrix?.(name); }
  /** CX2GUNPC::GetHeadBonePos: the head bone (Bip01_Head) + 70 in y, else pos + 170 */
  headBonePos(): Vec3 {
    const h = this.bonePos("Bip01_Head");
    const p = this.sim.pos;
    return h ? [h[0], h[1] + 70, h[2]] : [p[0], p[1] + 170, p[2]];
  }
  animTime(): number | undefined { return this.sim.anim.currTime; }
  /** CX2GameUnit::GetPowerRate (an NPC's attack rate; 1 here) */
  powerRate = 1;
}

export interface NPCEffectsStats {
  sets: number;
  setsMissing: Set<string>;
  particles: number;
  particlesMissing: Set<string>;
  meshes: number;
  meshesMissing: Set<string>;
  damage: number;
  damageMissing: Set<string>;
}

export interface NPCEffectsOptions {
  rand: Rand;
  /** CKTDGLineMap::GetLandPosition for damage effects (default: flat at their land height) */
  land?: LandProvider;
  /** g_pX2Game->GetMyUnit()->GetPos() for LIMIT_DISTANCE */
  myUnitPos?: () => Vec3 | undefined;
  /** the units damage effects can hit (none: damage effects do not hit) */
  hitTargets?: () => Iterable<HitTarget>;
  /** IsMyUnit / IsFocusUnit for damage-effect cameras (default: no unit is) */
  isMyUnit?: (o: DamageEffectOwner) => boolean;
}

/** g_pX2Game's effect managers for a set of NPCSims (see the file header). */
export class NPCEffects implements NPCLuaEffects {
  readonly particles: ParticleEngine;
  readonly xmeshes: XMeshEngine;
  readonly camera: CameraShake;
  readonly damage: DamageEffectEngine;
  readonly sets: EffectSetEngine;
  /** CX2Data's damage fonts (GetPicChar / Red / Blue / Green / Yellow) on the UI-major system */
  readonly picChars: PicChars;
  readonly stats: NPCEffectsStats = { sets: 0, setsMissing: new Set(), particles: 0, particlesMissing: new Set(), meshes: 0, meshesMissing: new Set(), damage: 0, damageMissing: new Set() };
  private readonly units = new Map<NPCSim, NPCEffectUnit>();

  constructor(readonly src: NPCEffectSources, resolve: XMeshResolver, o: NPCEffectsOptions) {
    const rand = o.rand;
    this.particles = new ParticleEngine(src.systems, rand);
    this.xmeshes = new XMeshEngine(src.players, resolve, rand);
    this.camera = new CameraShake(rand);
    this.damage = new DamageEffectEngine(src.damage, this.particles, this.xmeshes, {
      camera: this.camera, land: o.land, random: () => (rand() % 32768) / 32768, hitTargets: o.hitTargets,
      // NPC-owned camera shakes / screens are my-unit / focus-unit only; the user unit is both
      isMyUnit: o.isMyUnit ?? (() => false), isFocusUnit: o.isMyUnit ?? (() => false),
    });
    this.sets = new EffectSetEngine(src.sets, this.particles, this.xmeshes, this.camera, o.myUnitPos ?? (() => undefined), this.damage);
    const have = src.picCharTextures && new Set(src.picCharTextures.map((n) => n.toUpperCase()));
    this.picChars = new PicChars(this.particles, undefined, have ? (n) => have.has(n.toUpperCase()) : undefined);
  }

  /** register an NPC (its bones, UNIT_SCALE and level) */
  addUnit(sim: NPCSim, bones?: NPCBones, scale = 1, level = 1): NPCEffectUnit {
    const u = new NPCEffectUnit(sim, bones, scale, level);
    this.units.set(sim, u);
    return u;
  }
  unit(sim: NPCSim): NPCEffectUnit {
    let u = this.units.get(sim);
    if (!u) this.units.set(sim, (u = new NPCEffectUnit(sim)));
    return u;
  }

  /** NPCSimHooks for a sim: its states' EFFECT_SET entries (CommonFrameMove_EffectSet) */
  simHooks(sim: NPCSim | (() => NPCSim | undefined)): NPCSimHooks {
    const get = typeof sim === "function" ? sim : () => sim;
    return {
      playEffectSet: (name, opt) => {
        const s = get();
        if (!s) return undefined;
        return this.play(name, this.unit(s), { hyper: opt.hyper, lifeTime: opt.lifeTime, useAnimationTiming: opt.useAnimationTiming });
      },
      stopEffectSet: (h) => { if (h && typeof h === "object") this.stopEffectSet(h); },
    };
  }

  /** PlayEffectSet for any unit (the user unit: engine/usereffects.ts) */
  play(name: string, unit: EffectUnit, o: Parameters<EffectSetEngine["play"]>[3]): EffectSetInstance | undefined {
    const inst = this.sets.play("game", name, unit, o);
    if (inst) this.stats.sets++;
    else this.stats.setsMissing.add(name);
    return inst;
  }

  // NPCLuaEffects -------------------------------------------------------------

  playEffectSet(name: string, npc: NPCSim | undefined, pos?: Vec3): object | undefined {
    // a set without a unit plays at the custom position on a still stand-in
    const unit: EffectUnit = npc ? this.unit(npc) : still(pos ?? [0, 0, 0]);
    return this.play(name, unit, pos ? { custom: { position: pos } } : {});
  }
  stopEffectSet(h: object): void {
    const inst = h as EffectSetInstance;
    if (this.sets.instances.includes(inst)) this.sets.stop(inst);
  }
  isLiveEffectSet(h: object): boolean { return this.sets.instances.includes(h as EffectSetInstance); }

  createParticle(name: string, pos: Vec3, major: boolean, o: { minEmitRate: number; maxEmitRate: number; triggerCount: number; triggerTime: number; drawCount?: number }, npc?: NPCSim): SequenceInstance | undefined {
    const s = this.particles.create(major ? "gameMajor" : "gameMinor", name, pos, { drawCount: -1, ...o });
    if (!s) { this.stats.particlesMissing.add(name); return undefined; }
    this.stats.particles++;
    // CreateSequence( pKTDGObject ): the owner's scale (GIANT_UNIT_GIANT_EFFECT_TEST) is 1 here
    void npc;
    return s;
  }
  destroyParticle(s: SequenceInstance): void { this.particles.destroy(s); }
  isLiveParticle(s: SequenceInstance): boolean { return !s.deleted && this.particles.live[s.system].includes(s); }

  createXMesh(name: string, pos: Vec3, angleDegree: Vec3, moveAxisDegree: Vec3, layer: number, major: boolean): XMeshInstance | undefined {
    const m = this.xmeshes.create(major ? "gameMajor" : "gameMinor", name, pos, { angleDegree, moveAxisDegree, layer });
    if (!m) { this.stats.meshesMissing.add(name); return undefined; }
    this.stats.meshes++;
    return m;
  }
  destroyXMesh(m: XMeshInstance): void { this.xmeshes.destroy(m); }
  isLiveXMesh(m: XMeshInstance): boolean { return m.alive && this.xmeshes.instances.includes(m); }

  createDamageEffect(name: string, npc: NPCSim | undefined, pos: Vec3, landPos: number, rotateDegree?: Vec3): DamageEffect | undefined {
    const u = npc ? this.unit(npc) : undefined;
    // CreateInstance_LUA: power rate = GetPowerRate() + 1 (2 without a unit); rotation = the unit's (or vRot)
    const rot = rotateDegree ?? u?.rotateDegree ?? [0, 0, 0];
    const e = this.damage.create(u, name, (u?.powerRate ?? 1) + 1, pos, [...rot], [...rot], landPos);
    if (!e) { this.stats.damageMissing.add(name); return undefined; }
    this.stats.damage++;
    return e;
  }
  destroyDamageEffect(e: DamageEffect): void { this.damage.destroy(e); }
  isLiveDamageEffect(e: DamageEffect): boolean { return this.damage.isLive(e); }

  /** one game frame after the units moved: effect sets, damage effects, mesh players, particles */
  step(dt: number, eye: Vec3 = [0, 0, 0], lookAt: Vec3 = [0, 0, 0]): void {
    this.sets.step(dt);
    this.damage.step(dt);
    this.xmeshes.step(dt);
    this.picChars.onFrameMove(dt);
    this.particles.step(dt);
    this.camera.update(dt, eye, lookAt);
  }

  /** live instance counts */
  live(): { sets: number; particles: number; meshes: number; damage: number } {
    return { sets: this.sets.instances.length, particles: this.particles.instances().length, meshes: this.xmeshes.instances.length, damage: this.damage.live.length };
  }
}

/** a unit that stays at `p` (PlayEffectSet with a NULL unit) */
function still(p: Vec3): EffectUnit {
  return {
    pos: [...p], landPos: [...p], isRight: true, dirVector: [1, 0, 0], rotateDegree: [0, 0, 0], scaleByUnit: [1, 1, 1],
    bonePos: () => undefined, headBonePos: () => [p[0], p[1] + 170, p[2]], animTime: () => undefined,
  };
}
