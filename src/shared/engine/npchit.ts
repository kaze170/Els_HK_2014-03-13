/**
 * Hit checks and damage (X2Lib/X2DamageManager.cpp + KTDXLIB/KTDXCollision.h +
 * KTDXDeviceXSkinMesh.cpp AddCollisionData), the part a CX2GUNPC needs to hit and be hit:
 *
 *  - DamageData as SetDamageDataFromLUA reads it (a state's DAMAGE_DATA table): damage / react /
 *    hit types, damage rates, back speed, hit gap / re-attack, stop times, attack-box toggles;
 *  - the collision / attack boxes of a skin mesh: every frame named COLLISION* / ATTACK*
 *    (COLLISION_SPHERE<n>[_name], COLLISION_LINE_START<n>[_name] + COLLISION_LINE_END<n>,
 *    ATTACK_SPHERE<n>[_name], ATTACK_LINE_START<n>[_name] + ATTACK_LINE_END<n>, COLLISION_GUARD
 *    in front of the collision list). The radius is D3DXFrameCalculateBoundingSphere of the
 *    frame's (unskinned, unrendered) meshes; at run time the box sits at the frame's combined
 *    translation and the radius scales by the frame's x scale (GetScaleRadius);
 *  - KTDXCollision::SphereToSphere / LineToSphere / LineToLine and CollisionDataCheck with its
 *    guard-box priority;
 *  - CX2DamageManager::DamageCheck -> UnitToUnit for unit attacks: team / self / dead / hit-list
 *    filters, the collision check, DamageReact on the defender, the hit list (HIT_GAP decays only
 *    with RE_ATTACK) and the attacker's AttackResult;
 *  - the impact particles of AttackResult (CX2GUNPC: FireDamageImpact*, CX2GUUser:
 *    DamageImpact*) and CX2GameUnit::GetFinalDamage's main term (attack power x motion rate x
 *    (1 - defence rate), dungeon rate).
 *
 * Not ported: hit / dodge rolls (every check hits), criticals, buffs / enchants / extra damage,
 * guard reduction, revenge / reflect, soul gains. Damage effects as attackers (AT_EFFECT) run
 * the same damageCheck from engine/damageeffectsim.ts.
 */
import type { Vec3 } from "./linemap.ts";
import { lineToLine } from "./linequery.ts";
import { PlainLuaManager, type LuaTableReader } from "./kluamanager.ts";
import { rollMiss, type CombatUnit } from "./combatstat.ts";

// ---------------------------------------------------------------------------
// DamageData

/** CX2DamageManager::REACT_TYPE */
export enum ReactType {
  NO_DAMAGE = 0, SMALL_DAMAGE, BIG_DAMAGE, DOWN, UP, FLY, REVENGE, DUMMY_DAMAGE, GROGGY, GUARD, SENSOR,
  CREATE_DAMAGE_EFFECT, CREATE_EFFECT_SET, GRAPPLE, THROW, BOUNDING, DRAG_UP, REFLECT, FLIP_SAME_DIR,
  ABSORB_MAGIC, AVOIDANCE, FLIP_DIFF_DIR, FLIP_DIFF_DIR_DUMMY_DAMAGE,
}

/** CX2DamageManager::DAMAGE_TYPE */
export enum DamageType { PHYSIC = 0, MAGIC, MIX, WEAPON_PHYSIC, WEAPON_MAGIC, WEAPON_MIX }

/** The DamageData fields this port uses (SetDamageDataFromLUA keys and defaults). */
export interface DamageData {
  damageType: DamageType;
  attackType: number;
  hitType: number;
  reactType: ReactType;
  /** DAMAGE = { PHYSIC, MAGIC } (motion rates) */
  damage: { physic: number; magic: number };
  backSpeed: { x: number; y: number };
  forceDown: number;
  hitAddMP: number;
  stopTimeAtt: number;
  stopTimeDef: number;
  cameraCrashGap: number;
  cameraCrashTime: number;
  forceFly: boolean;
  arrangedFly: boolean;
  reAttack: boolean;
  hitGap: number;
  flipDirOnHit: boolean;
  damageDistance: number;
  noDamage: boolean;
  attackAllTeam: boolean;
  dungeonRate: number;
  techPoint: number;
  enableAttackBox: string[];
  disableAttackBox: string[];
  createDamageEffectName: string;
  createEffectSetName: string;
  customHitParticles: string[];
  /** CRITICAL_RATE (GetCriticalPercent's extra), APPLY_CRITICAL_DAMAGE_PERCENT, NO_MISS */
  criticalRate: number;
  applyCriticalDamage: number;
  noMiss: boolean;
  /** HP_PERCENT_UP / MP_PERCENT_UP (such a damage never misses) */
  hpPercentUp: number;
  mpPercentUp: number;
  /**
   * m_bMeleeAttack (MELEE_ATTACK): picks the attacker's final damage multiplier (melee / range).
   * SimpleInit sets false and nothing in the client sets it back for unit attacks (the header
   * says unit attack boxes are "basically" melee) — only a DAMAGE_DATA's MELEE_ATTACK does.
   */
  meleeAttack: boolean;
  /** m_WayofSwordType (WAY_OF_SWORD_TYPE, CX2DamageManager::WAY_OF_SWORD_TYPE; 0 WST_NONE) */
  wayOfSwordType: number;
}

export function defaultDamageData(): DamageData {
  return {
    damageType: DamageType.PHYSIC, attackType: 0, hitType: 0, reactType: ReactType.NO_DAMAGE,
    damage: { physic: 0, magic: 0 }, backSpeed: { x: 0, y: 0 }, forceDown: 0, hitAddMP: 6,
    stopTimeAtt: 0, stopTimeDef: 0, cameraCrashGap: 0, cameraCrashTime: 0, forceFly: false, arrangedFly: false,
    reAttack: false, hitGap: 0, flipDirOnHit: false, damageDistance: 99999, noDamage: false, attackAllTeam: false,
    dungeonRate: 1, techPoint: 0, enableAttackBox: [], disableAttackBox: [], createDamageEffectName: "", createEffectSetName: "",
    customHitParticles: [], criticalRate: 0, applyCriticalDamage: 0, noMiss: false, hpPercentUp: 0, mpPercentUp: 0,
    meleeAttack: false, wayOfSwordType: 0,
  };
}

/** SetDamageDataFromLUA for the table L is inside (missing keys keep their defaults). */
export function readDamageData(L: LuaTableReader): DamageData {
  const d = defaultDamageData();
  const f = (k: string, v: number) => L.float(k) ?? v;
  const b = (k: string, v: boolean) => L.bool(k) ?? v;
  d.damageType = (L.int("DAMAGE_TYPE") ?? DamageType.PHYSIC) as DamageType;
  d.attackType = L.int("ATTACK_TYPE") ?? 0;
  d.hitType = L.int("HIT_TYPE") ?? 0;
  d.reactType = (L.int("REACT_TYPE") ?? ReactType.NO_DAMAGE) as ReactType;
  d.attackAllTeam = b("ATTACK_ALL_TEAM", false);
  d.dungeonRate = f("DUNGEON_RATE", 1);
  d.createDamageEffectName = L.string("CREATE_DAMAGE_EFFECT_NAME") ?? "";
  d.createEffectSetName = L.string("CREATE_EFFECT_SET_NAME") ?? "";
  if (L.beginTable("DAMAGE")) {
    d.damage = { physic: f("PHYSIC", 0), magic: f("MAGIC", 0) };
    L.endTable();
  }
  const names = (key: string): string[] => {
    const out: string[] = [];
    if (L.beginTable(key)) {
      for (let i = 1; ; i++) { const s = L.string(i); if (s === undefined) break; out.push(s); }
      L.endTable();
    }
    return out;
  };
  d.enableAttackBox = names("ENABLE_ATTACKBOX");
  d.disableAttackBox = names("DISABLE_ATTACKBOX");
  for (let i = 0; L.beginTable(`CUSTOM_HIT_PARTICLE${i}`); i++) {
    const n = L.string("PARTICLE_NAME") ?? "";
    if (n) d.customHitParticles.push(n);
    L.endTable();
  }
  d.techPoint = L.int("TECH_POINT") ?? 0;
  d.backSpeed = { x: f("BACK_SPEED_X", 0), y: f("BACK_SPEED_Y", 0) };
  d.forceDown = f("FORCE_DOWN", 0);
  d.hitAddMP = f("HIT_ADD_MP", 6);
  d.stopTimeAtt = f("STOP_TIME_ATT", 0);
  d.stopTimeDef = f("STOP_TIME_DEF", 0);
  d.cameraCrashGap = f("CAMERA_CRASH_GAP", 0);
  d.cameraCrashTime = f("CAMERA_CRASH_TIME", 0);
  d.arrangedFly = b("ARRANGED_FLY", false);
  d.forceFly = b("FORCE_FLY", false);
  d.reAttack = b("RE_ATTACK", false);
  d.hitGap = f("HIT_GAP", 0);
  d.damageDistance = f("DAMAGE_DISTANCE", 99999);
  d.flipDirOnHit = b("FLIP_DIR", false);
  d.noDamage = b("NO_DAMAGE", false);
  d.hpPercentUp = f("HP_PERCENT_UP", 0);
  d.mpPercentUp = f("MP_PERCENT_UP", 0);
  d.criticalRate = f("CRITICAL_RATE", 0);
  d.noMiss = b("NO_MISS", false);
  d.applyCriticalDamage = f("APPLY_CRITICAL_DAMAGE_PERCENT", 0);
  d.meleeAttack = b("MELEE_ATTACK", false);
  d.wayOfSwordType = L.int("WAY_OF_SWORD_TYPE") ?? 0;
  return d;
}

/**
 * SetDamageDataFromLUA( pDamageData, luaManager, "DAMAGE_DATA", fPowerRate ) for a table kept as
 * plain JSON (a damage-effect templet's DAMAGE_DATA / DAMAGE_DATA_NEXT): the damage rates are
 * multiplied by the power rate (the skill level's rate / the effect's m_fPowerRate).
 */
export function damageDataFromPlain(table: unknown, powerRate = 1): DamageData {
  const d = readDamageData(new PlainLuaManager(table));
  d.damage = { physic: d.damage.physic * powerRate, magic: d.damage.magic * powerRate };
  return d;
}

// ---------------------------------------------------------------------------
// collision / attack boxes

export type CollisionShape = "sphere" | "line";

/** A box found in a model (frame indices into model.frames). */
export interface CollisionTemplate {
  /** attack box (ATTACK_*) or collision box (COLLISION_*) */
  attack: boolean;
  shape: CollisionShape;
  /** COLLISION_GUARD (CT_GUARD) */
  guard: boolean;
  /** m_Name: the text after the first "_" that follows the number ("" without one) */
  name: string;
  frame: number;
  /** the LINE_END frame */
  endFrame?: number;
  /** the frame's bounding sphere radius before scaling */
  radius: number;
}

/** A box at run time (world space). */
export interface CollisionData {
  shape: CollisionShape;
  guard: boolean;
  name: string;
  enable: boolean;
  /** scaled radius */
  radius: number;
  start: Vec3;
  end?: Vec3;
}

interface ModelLike {
  frames: readonly { name: string; parent: number; matrix: ArrayLike<number> }[];
  meshes: readonly { frame: number; vertexCount: number; positions: ArrayLike<number> }[];
}

const mul4 = (a: ArrayLike<number>, b: ArrayLike<number>): number[] => {
  const o = new Array<number>(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[r * 4 + k]! * b[k * 4 + c]!;
    o[r * 4 + c] = s;
  }
  return o;
};
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/**
 * D3DXFrameCalculateBoundingSphere of a frame's meshes (its own and its children's, in the
 * frame's space): each mesh's centroid / farthest vertex, then the spheres' mean centre and
 * the farthest sphere edge from it. 0 when the frame has no mesh.
 */
export function frameBoundingRadius(model: ModelLike, frame: number): number {
  const spheres: { c: Vec3; r: number }[] = [];
  const visit = (i: number, m: ArrayLike<number>) => {
    const sx = Math.hypot(m[0]!, m[1]!, m[2]!);
    for (const mesh of model.meshes) {
      if (mesh.frame !== i || !mesh.vertexCount) continue;
      const p = mesh.positions, n = mesh.vertexCount;
      const c: Vec3 = [0, 0, 0];
      for (let v = 0; v < n; v++) for (let k = 0; k < 3; k++) c[k]! += p[v * 3 + k]! / n;
      let r = 0;
      for (let v = 0; v < n; v++) r = Math.max(r, Math.hypot(p[v * 3]! - c[0], p[v * 3 + 1]! - c[1], p[v * 3 + 2]! - c[2]));
      spheres.push({ c: [c[0] * m[0]! + c[1] * m[4]! + c[2] * m[8]! + m[12]!, c[0] * m[1]! + c[1] * m[5]! + c[2] * m[9]! + m[13]!, c[0] * m[2]! + c[1] * m[6]! + c[2] * m[10]! + m[14]!], r: r * sx });
    }
    model.frames.forEach((f, j) => { if (f.parent === i) visit(j, mul4(f.matrix, m)); });
  };
  visit(frame, IDENTITY);
  if (!spheres.length) return 0;
  const c: Vec3 = [0, 0, 0];
  for (const s of spheres) for (let k = 0; k < 3; k++) c[k]! += s.c[k]! / spheres.length;
  let r = 0;
  for (const s of spheres) r = Math.max(r, Math.hypot(s.c[0] - c[0], s.c[1] - c[1], s.c[2] - c[2]) + s.r);
  return r;
}

/** m_Name of a box frame: what follows the first "_" after the number in `rest`. */
function boxName(rest: string): string {
  const m = /^\d*_(.*)$/.exec(rest);
  return m ? m[1]! : "";
}

/**
 * CKTDXDeviceXSkinMesh::AddCollisionData over the model's frames (in frame order; the guard
 * goes to the front of the collision list). Boxes with a zero radius and lines without their
 * END frame are skipped.
 */
export function modelCollisionTemplates(model: ModelLike): CollisionTemplate[] {
  const collision: CollisionTemplate[] = [], attack: CollisionTemplate[] = [];
  const byName = new Map<string, number>();
  model.frames.forEach((f, i) => { if (!byName.has(f.name)) byName.set(f.name, i); });
  model.frames.forEach((f, i) => {
    const n = f.name;
    if (!n.startsWith("COLLISION") && !n.startsWith("ATTACK")) return;
    const isAttack = n.startsWith("ATTACK");
    const pre = isAttack ? "ATTACK_" : "COLLISION_";
    const rest = n.slice(pre.length);
    let t: CollisionTemplate | undefined;
    if (!isAttack && rest.startsWith("GUARD")) {
      t = { attack: false, shape: "sphere", guard: true, name: boxName(rest.slice(5)), frame: i, radius: 0 };
    } else if (rest.startsWith("SPHERE")) {
      t = { attack: isAttack, shape: "sphere", guard: false, name: boxName(rest.slice(6)), frame: i, radius: 0 };
    } else if (rest.startsWith("LINE_START")) {
      const num = /^\d*/.exec(rest.slice(10))![0];
      const end = byName.get(`${pre}LINE_END${num}`);
      if (end === undefined) return;
      t = { attack: isAttack, shape: "line", guard: false, name: boxName(rest.slice(10)), frame: i, endFrame: end, radius: 0 };
    } else return;
    t.radius = frameBoundingRadius(model, i);
    if (!(t.radius > 0)) return;
    if (t.guard) collision.unshift(t); else (t.attack ? attack : collision).push(t);
  });
  return [...collision, ...attack];
}

/** A unit's boxes, updated from its frames' combined matrices (16 floats per frame). */
export class CollisionSet {
  readonly collision: CollisionData[] = [];
  readonly attack: CollisionData[] = [];
  private readonly pairs: { t: CollisionTemplate; d: CollisionData }[] = [];
  constructor(readonly templates: readonly CollisionTemplate[]) {
    for (const t of templates) {
      const d: CollisionData = { shape: t.shape, guard: t.guard, name: t.name, enable: true, radius: t.radius, start: [0, 0, 0], end: t.shape === "line" ? [0, 0, 0] : undefined };
      (t.attack ? this.attack : this.collision).push(d);
      this.pairs.push({ t, d });
    }
  }
  update(world: ArrayLike<number>): void {
    for (const { t, d } of this.pairs) {
      const o = t.frame * 16;
      d.start = [world[o + 12]!, world[o + 13]!, world[o + 14]!];
      d.radius = t.radius * Math.hypot(world[o]!, world[o + 1]!, world[o + 2]!);
      if (t.endFrame !== undefined) { const e = t.endFrame * 16; d.end = [world[e + 12]!, world[e + 13]!, world[e + 14]!]; }
    }
  }
  /** CX2GameUnit::SetEnableAttackBox: every attack box with that m_Name */
  setEnableAttackBox(name: string, enable: boolean): void {
    for (const d of this.attack) if (d.name === name) d.enable = enable;
  }
}

// ---------------------------------------------------------------------------
// KTDXCollision

const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** SphereToSphere: hit when the centres are closer than r1 + r2; the point is their midpoint. */
export function sphereToSphere(c1: Vec3, r1: number, c2: Vec3, r2: number): Vec3 | undefined {
  const d = dist(c1, c2);
  if (!(d < r1 + r2)) return undefined;
  if (d === 0) return [...c1];
  const k = d / 2 / d;
  return [c1[0] + (c2[0] - c1[0]) * k, c1[1] + (c2[1] - c1[1]) * k, c1[2] + (c2[2] - c1[2]) * k];
}

/** LineToSphere (X2OPTIMIZE_DAMAGEEFFECT_COLLISION): the point is the centre's projection on the line. */
export function lineToSphere(s: Vec3, e: Vec3, lineRadius: number, c: Vec3, r: number): Vec3 | undefined {
  const len = dist(s, e);
  if (len < dist(s, c) - r - lineRadius) return undefined;
  const dir: Vec3 = len > 0 ? [(e[0] - s[0]) / len, (e[1] - s[1]) / len, (e[2] - s[2]) / len] : [0, 0, 0];
  const proj = dir[0] * (c[0] - s[0]) + dir[1] * (c[1] - s[1]) + dir[2] * (c[2] - s[2]);
  if (proj < 0) return undefined;
  const p: Vec3 = [s[0] + dir[0] * proj, s[1] + dir[1] * proj, s[2] + dir[2] * proj];
  if (dist(c, p) > r + lineRadius) return undefined;
  return p;
}

export interface CollisionHit { guard: boolean; impact: Vec3 }

/**
 * CollisionDataCheck(attack list, collision list): the first non-guard contact wins (with the
 * guard's point when a guard box was touched first); a guard-only contact is CT_GUARD.
 */
export function collisionDataCheck(a: readonly CollisionData[], b: readonly CollisionData[]): CollisionHit | undefined {
  let guard: Vec3 | undefined, coll: Vec3 | undefined;
  const result = (): CollisionHit => (guard ? { guard: true, impact: guard } : { guard: false, impact: coll! });
  for (const A of a) {
    if (!A.enable) continue;
    for (const B of b) {
      if (!B.enable) continue;
      let p: Vec3 | undefined;
      if (A.shape === "line") {
        if (B.shape === "line") {
          const r = lineToLine(A.start, A.end!, B.start, B.end!, A.radius + B.radius);
          if (r.hit) { if (!coll) coll = r.a; return result(); }
          continue;
        }
        p = lineToSphere(A.start, A.end!, A.radius, B.start, B.radius);
      } else if (B.shape === "line") {
        p = lineToSphere(B.start, B.end!, B.radius, A.start, A.radius);
        if (p) { if (!coll) coll = p; return result(); }
        continue;
      } else p = sphereToSphere(A.start, A.radius, B.start, B.radius);
      if (!p) continue;
      if (B.guard) { if (!guard) guard = p; continue; }
      if (!coll) coll = p;
      return result();
    }
  }
  return guard ? { guard: true, impact: guard } : undefined;
}

// ---------------------------------------------------------------------------
// damage

/** A unit that can be hit (CX2GameUnit as UnitToUnit sees it). */
export interface HitTarget {
  readonly team: number;
  readonly dead: boolean;
  readonly pos: Vec3;
  /** the collision boxes in world space (current pose) */
  collisionBoxes(): readonly CollisionData[];
  /** DamageReact: the react type that resulted (NO_DAMAGE: not hit, no hit-list entry) */
  damageReact(hit: DamageHit): ReactType;
  /** the unit's hit / critical stats (combatstat.ts); without them (or the attacker's) nothing misses */
  readonly combat?: CombatUnit;
  /** a miss (UnitToUnit's bCheckMiss: EvasionHit01 at the head + 70, no DamageReact) */
  evaded?(hit: DamageHit): void;
}

/** An attacker (unit attacks, AT_UNIT). */
export interface HitAttacker {
  readonly team: number;
  readonly pos: Vec3;
  readonly right: boolean;
  /** attack power for DamageType (GetFinalDamage's fPhysicAttack / fMagicAttack) */
  readonly atkPhysic: number;
  readonly atkMagic: number;
  readonly level: number;
  /** the attacking unit's hit / critical stats (an effect: its owner's) */
  readonly combat?: CombatUnit;
  attackBoxes(): readonly CollisionData[];
}

/** What a defender's DamageReact gets. */
export interface DamageHit {
  data: DamageData;
  attacker: HitAttacker;
  impact: Vec3;
  guard: boolean;
  /**
   * Written by the defender's DamageReact: the damage it took (fFinalDamage, criticals included —
   * CX2GUNPC::DamageReact's SetCurrentDamage on the attacking user) and GetFinalDamage's value
   * without the critical (what CX2GUUser::AttackResult sets before AddCombo).
   */
  finalDamage?: number;
  baseDamage?: number;
}

/** m_DamageData.hitUnitList */
export class HitUnitList {
  readonly entries: { unit: HitTarget; remain: number }[] = [];
  has(u: HitTarget): boolean { return this.entries.some((e) => e.unit === u); }
  push(u: HitTarget, gap: number): void { this.entries.push({ unit: u, remain: gap }); }
  clear(): void { this.entries.length = 0; }
  /** the per-frame decay (only while RE_ATTACK): entries at <= 0 leave the list */
  decay(dt: number): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      e.remain -= dt;
      if (e.remain <= 0) this.entries.splice(i, 1);
    }
  }
}

export interface HitResult {
  target: HitTarget;
  react: ReactType;
  impact: Vec3;
  guard: boolean;
  /** DamageHit.finalDamage / baseDamage as the defender's DamageReact left them (0 when it took none) */
  damage: number;
  baseDamage: number;
}

/**
 * DamageCheck -> UnitToUnit for a unit attack: every live target of another team (or every
 * other unit with ATTACK_ALL_TEAM) not yet in the hit list whose collision boxes touch the
 * attacker's enabled attack boxes gets DamageReact; reacting targets join the hit list
 * (remaining gap = HIT_GAP). Returns the targets that reacted (NO_DAMAGE excluded). When both
 * sides have combat stats the hit / dodge roll comes first (combatstat.ts rollMiss): a miss joins
 * the hit list, gets `evaded` instead of DamageReact and is not returned.
 */
export function damageCheck(attacker: HitAttacker, data: DamageData, hitList: HitUnitList, targets: Iterable<HitTarget>): HitResult[] {
  const out: HitResult[] = [];
  const boxes = attacker.attackBoxes();
  if (!boxes.length) return out;
  for (const t of targets) {
    if ((t as unknown) === attacker) continue;
    if (!data.attackAllTeam && t.team === attacker.team) continue;
    if (t.dead || hitList.has(t)) continue;
    if (data.damageDistance < 99999 && dist(attacker.pos, t.pos) > data.damageDistance) continue;
    const c = collisionDataCheck(boxes, t.collisionBoxes());
    if (!c) continue;
    const hit: DamageHit = { data, attacker, impact: c.impact, guard: c.guard };
    // CalcHitDodgePercent / GetRandomFloat( SRO_HIT_DODGE ): a miss joins the hit list, no DamageReact
    if (attacker.combat && t.combat && rollMiss(data, attacker.combat, t.combat)) {
      if (data.reactType === ReactType.NO_DAMAGE) continue; // reActResult already RT_NO_DAMAGE
      hitList.push(t, data.hitGap);
      t.evaded?.(hit);
      continue;
    }
    const react = t.damageReact(hit);
    if (react === ReactType.NO_DAMAGE) continue;
    hitList.push(t, data.hitGap);
    out.push({ target: t, react, impact: c.impact, guard: c.guard, damage: hit.finalDamage ?? 0, baseDamage: hit.baseDamage ?? 0 });
  }
  return out;
}

/** MAGIC_DEFENCE_POWER_LV1 / _DELTA (GetFinalDamage) */
const DEF_DELTA = 62, DEF_LV1 = 410 - DEF_DELTA;

/**
 * GetFinalDamage for a dungeon: attack power x motion rate x (1 - defence / (348 + 62 x attacker
 * level)) x DUNGEON_RATE (no enchants, criticals, way of the sword, level factor 1), then step 3:
 * final += final x (defender GetAdditionalFinalDefenceMultiplier - 1) + final x (attacker
 * GetAdditionalFinalDamageMultiplierMelee / RangeAttack (by m_bMeleeAttack) - 1) — the hyper
 * mode's 1.2 (buffs.ts); both 1 without buffs.
 */
export function finalDamage(
  data: DamageData,
  atk: { physic: number; magic: number; level: number; finalDamageMultiplier?: (melee: boolean) => number; wayOfSword?: (type: number) => number },
  def: { physic: number; magic: number; finalDefenceMultiplier?: number; damageReducePercent?: number },
): number {
  let power = 0, defence = 0;
  switch (data.damageType) {
    case DamageType.MAGIC: case DamageType.WEAPON_MAGIC:
      power = atk.magic * data.damage.magic; defence = def.magic; break;
    case DamageType.MIX: case DamageType.WEAPON_MIX:
      power = 0.5 * (atk.physic * data.damage.physic + atk.magic * data.damage.magic); defence = (def.physic + def.magic) * 0.5; break;
    default:
      power = atk.physic * data.damage.physic; defence = def.physic; break;
  }
  const rate = Math.max(0, 1 - defence / (DEF_LV1 + DEF_DELTA * atk.level));
  // 2. x DUNGEON_RATE; 2.2 x GetFinalDamage_WayOfSword (Elsword's destruction attacks in destruction)
  const d = power * rate * data.dungeonRate * (atk.wayOfSword?.(data.wayOfSwordType) ?? 1);
  const dec = d * ((def.finalDefenceMultiplier ?? 1) - 1);
  const inc = d * ((atk.finalDamageMultiplier?.(data.meleeAttack) ?? 1) - 1);
  // 3.1 m_DamageReducePercent (at most 100)
  const reduce = Math.min(100, Math.max(0, def.damageReducePercent ?? 0));
  return (d + dec + inc) * ((100 - reduce) / 100);
}

/** GetFinalDamage's attacker side for a hit: its attack powers, level and final damage multipliers */
export function attackPower(hit: DamageHit): { physic: number; magic: number; level: number; finalDamageMultiplier: (melee: boolean) => number; wayOfSword: (type: number) => number } {
  const a = hit.attacker;
  return {
    physic: a.atkPhysic, magic: a.atkMagic, level: a.level, finalDamageMultiplier: (m) => a.combat?.combat.finalDamageMultiplier(m) ?? 1,
    wayOfSword: (t) => a.combat?.finalDamageWayOfSword?.(t) ?? 1,
  };
}

export interface NPCLevelStat { maxHP: number; atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number }

/** CX2GUNPC::SetHardLevel( level ) -> SetNPCStat: base stat + hard-level stat x level (dungeons: correction 1). */
export function npcLevelStat(stat: NPCLevelStat & { hardLevel: { hp: number; atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number } }, level: number): NPCLevelStat {
  const h = stat.hardLevel;
  return {
    maxHP: stat.maxHP + h.hp * level,
    atkPhysic: stat.atkPhysic + h.atkPhysic * level, atkMagic: stat.atkMagic + h.atkMagic * level,
    defPhysic: stat.defPhysic + h.defPhysic * level, defMagic: stat.defMagic + h.defMagic * level,
  };
}

// ---------------------------------------------------------------------------
// impact particles

/** CreateSequence( name, impact, minEmit, maxEmit, drawCount, triggerCount ) */
export interface ImpactParticle { name: string; minEmitRate: number; maxEmitRate: number; drawCount: number; triggerCount: number }

const P = (name: string, minEmitRate: number, maxEmitRate: number, drawCount: number, triggerCount: number): ImpactParticle => ({ name, minEmitRate, maxEmitRate, drawCount, triggerCount });

/** CX2GUNPC::AttackResult's major particles at the impact point for a react type. */
export function npcImpactParticles(react: ReactType): ImpactParticle[] {
  switch (react) {
    case ReactType.NO_DAMAGE: case ReactType.SENSOR: case ReactType.DUMMY_DAMAGE: case ReactType.GRAPPLE: case ReactType.THROW:
    case ReactType.REVENGE: case ReactType.CREATE_DAMAGE_EFFECT: case ReactType.CREATE_EFFECT_SET:
      return [];
    case ReactType.SMALL_DAMAGE: case ReactType.FLIP_SAME_DIR:
      return [P("FireDamageImpact", 100, 200, 2, 10), P("FireDamageImpactCore", 100, 200, 2, 10), P("FireDamageImpactSlash", 50, 50, 2, 2)];
    default:
      return [P("FireDamageImpactRed", 100, 200, 2, 10), P("FireDamageImpactRingRed", 100, 200, 1, 1), P("FireDamageImpactCoreRed", 100, 200, 1, 1), P("FireDamageImpactSlashRed", 50, 50, 2, 1)];
  }
}

/**
 * CX2GUUser::AttackResultPlayEffect (PlaySmallDamageReactTypeParticle / PlayEtcReactTypeParticle,
 * the common DamageImpact* instances with their draw counts from SetCommonMajorParticleByEnum).
 */
export function userImpactParticles(react: ReactType): ImpactParticle[] {
  switch (react) {
    case ReactType.NO_DAMAGE: case ReactType.SENSOR: case ReactType.DUMMY_DAMAGE: case ReactType.GRAPPLE: case ReactType.THROW:
    case ReactType.REVENGE: case ReactType.CREATE_DAMAGE_EFFECT: case ReactType.CREATE_EFFECT_SET:
      return [];
    case ReactType.SMALL_DAMAGE: case ReactType.FLIP_SAME_DIR:
      return [P("DamageImpact", 100, 200, 2, 10), P("DamageImpactCore", 100, 200, 2, 10), P("DamageImpactSlash", 50, 50, 2, 2)];
    default:
      return [P("DamageImpactRed", 100, 200, 2, 10), P("DamageImpactRingRed", 100, 200, 1, 1), P("DamageImpactCoreRed", 100, 100, 1, 1), P("DamageImpactSlashRed", 50, 50, 1, 1)];
  }
}

/** Every particle the hit system can create (for resource lists). */
/** the hit / critical rolls' particles (combatstat.ts): a miss, a critical */
export const ROLL_PARTICLES: readonly string[] = ["EvasionHit01", "CriticalHit01"];

export const HIT_PARTICLES: readonly string[] = [...new Set([
  ...[ReactType.SMALL_DAMAGE, ReactType.BIG_DAMAGE].flatMap((r) => [...npcImpactParticles(r), ...userImpactParticles(r)].map((p) => p.name)),
  ...ROLL_PARTICLES,
])];

// ---------------------------------------------------------------------------
// the stand-in player's attacks

/**
 * Elsword's (Elsword_SwordMan.lua) ground combo ESSI_COMBO_Z1..Z4 DAMAGE_DATA, for the viewer's
 * stand-in player (verified against the script by the tests).
 */
export const STANDIN_COMBO: readonly { state: string; data: DamageData }[] = [
  { state: "ESSI_COMBO_Z1", data: { ...defaultDamageData(), reactType: ReactType.SMALL_DAMAGE, hitType: 1, damage: { physic: 1, magic: 0 }, techPoint: 20, enableAttackBox: ["Sword"], forceDown: 7 } },
  { state: "ESSI_COMBO_Z2", data: { ...defaultDamageData(), reactType: ReactType.SMALL_DAMAGE, hitType: 1, damage: { physic: 1.2, magic: 0 }, techPoint: 24, backSpeed: { x: 740, y: 0 }, stopTimeAtt: 0.05, forceDown: 7 } },
  { state: "ESSI_COMBO_Z3", data: { ...defaultDamageData(), reactType: ReactType.SMALL_DAMAGE, hitType: 1, damage: { physic: 1.2, magic: 0 }, techPoint: 60, backSpeed: { x: 740, y: 0 }, stopTimeAtt: 0.1, stopTimeDef: 0.05, forceDown: 15 } },
  { state: "ESSI_COMBO_Z4", data: { ...defaultDamageData(), reactType: ReactType.DOWN, hitType: 2, damage: { physic: 1.4, magic: 0 }, techPoint: 112, backSpeed: { x: 740, y: 0 }, stopTimeAtt: 0.2 } },
];
