import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { CameraShake } from "../../src/shared/engine/camerashake.ts";
import { damageEffectClosure, DamagePositionType, loadDamageEffects, readDamageEffectEnv, readDamageEffectTemplet, type DamageEffectTemplet } from "../../src/shared/engine/damageeffects.ts";
import { DamageEffectEngine, rotatedOffset, type DamageEffectOwner } from "../../src/shared/engine/damageeffectsim.ts";
import { EffectType, readEffectSetTemplet, type EffectSets } from "../../src/shared/engine/effectsets.ts";
import { EffectSetEngine, type EffectUnit } from "../../src/shared/engine/effectsetsim.ts";
import { KLuaManager } from "../../src/shared/engine/kluamanager.ts";
import { LuaHost } from "../../src/shared/engine/luahost.ts";
import { particleSystemsFromSubset } from "../../src/shared/engine/particles.ts";
import { msvcRand, ParticleEngine } from "../../src/shared/engine/particlesim.ts";
import { XMeshEngine } from "../../src/shared/engine/xmeshsim.ts";
import { ReactType, type CollisionData, type HitTarget } from "../../src/shared/engine/npchit.ts";
import { compileParticleScript } from "../../src/shared/formats/particle.ts";
import { compileXMeshPlayerScript } from "../../src/shared/formats/xmeshplayer.ts";
import { LuaTable } from "../../src/shared/lua/types.ts";
import type { Clip } from "../../src/shared/render/model.ts";
import type { Mat4, Vec3 } from "../../src/shared/render/math.ts";

const enc = (s: string) => new TextEncoder().encode(s);
type T = { [k: string]: string | number | T };
const host = new LuaHost({ read: () => undefined });
const tbl = (o: T): LuaTable => {
  const t = new LuaTable();
  for (const [k, v] of Object.entries(o)) t.setStr(k, typeof v === "object" ? tbl(v) : v);
  return t;
};
const read = (name: string, o: T) => readDamageEffectTemplet(new KLuaManager(host.vm, tbl(o)), name, tbl(o));

// POSITION_TYPE: BONE 0, UNIT_BONE 1, IMPACT_POINT 2, POS 3, DIE_POS 4; CRASH_TYPE DECT_UP_DOWN 3; booleans are numbers
const TEMPLETS: Record<string, T> = {
  BALL: {
    MAIN_EFFECT_NAME: "Ball", DAMAGE_TIME: 2, REFLECT: 1,
    START_PARTICLE0: { POSITION_TYPE: 3, PARTICLE_NAME: "Puff" },
    PASSIVE_PARTICLE0: { POSITION_TYPE: 3, PARTICLE_NAME: "Trail", SCALE_X: 2, SCALE_Y: 2, SCALE_Z: 2, FORCE_DIE: 1 },
    PASSIVE_PARTICLE1: { POSITION_TYPE: 0, PARTICLE_NAME: "Trail", BONE_NAME: "Dummy01", OFFSET_Y: 10, APPLY_ROTATE: 0 },
    PASSIVE_PARTICLE2: { POSITION_TYPE: 3, PARTICLE_NAME: "Trail", SHOW_LEVEL: 0 },
    TIME_PARTICLE0: { POSITION_TYPE: 3, PARTICLE_NAME: "Puff", EVENT_TIME: 0.25 },
    CAMERA0: { CRASH_TYPE: 3, GAP: 6, TIME: 0.3, EVENT_TIME: 0.2 },
    SCREEN0: { EVENT_TIME: 0.1, COUNT: 2, COLOR_R: 0.5 },
    SOUND0: { FILE_NAME: "boom.ogg", EVENT_TIME: 0.1 },
    CREATE_DAMAGE_EFFECT0: { DAMAGE_EFFECT_NAME: "SPARK", POSITION_TYPE: 3, EVENT_TIME: 0.5, APPLY_ROTATED_OFFSET: 1, OFFSET_X: 50, OFFSET_Z: 20 },
    DIE_DAMAGE_EFFECT0: { DAMAGE_EFFECT_NAME: "SPARK", POSITION_TYPE: 3, OFFSET_Y: 5 },
    DAMAGE_DATA: { DAMAGE_TYPE: 1, PHYSIC: 1.5 },
  },
  SPARK: { MAIN_EFFECT_NAME: "Spark", PASSIVE_PARTICLE0: { POSITION_TYPE: 3, PARTICLE_NAME: "Trail" } },
  FALLER: {
    MAIN_EFFECT_NAME: "Faller",
    DIE_DAMAGE_EFFECT0: { DAMAGE_EFFECT_NAME: "SPARK", POSITION_TYPE: 4, LAND_CRASH_ONLY: 1 },
    DIE_DAMAGE_EFFECT1: { DAMAGE_EFFECT_NAME: "SPARK", POSITION_TYPE: 3, LIFE_TIME_ONLY: 1 },
  },
  WAVY: { MAIN_EFFECT_NAME: "Spark", SIN_MOVE_DATA: { SIN_MOVE_MAX: 10, SIN_MOVE_MIN: 10, SIN_MOVE_TIME_MAX: 0.4, SIN_MOVE_TIME_MIN: 0.4 } },
  NO_MESH: { MAIN_EFFECT_NAME: "Nope" },
  HITTER: {
    MAIN_EFFECT_NAME: "Ball",
    DAMAGE_DATA: { DAMAGE_TYPE: 1, DAMAGE: { PHYSIC: 2 }, HIT_ADD_MP: 4, STOP_TIME_ATT: 0.05, RE_ATTACK: 1, HIT_GAP: 0.25 },
    HIT_PARTICLE0: { PARTICLE_NAME: "Puff" },
    HIT_DAMAGE_EFFECT0: { DAMAGE_EFFECT_NAME: "SPARK" },
  },
};

const XMESH = `XMeshPlayer "T" 1.00
{
templet "Ball" { meshType = X_SKIN_MESH  meshName = "Ball.X"  lifeType = LT_TIME  lifeTime = 1  global initial aniName = "Fly", XAP_LOOP }
templet "Spark" { meshType = X_SKIN_MESH  meshName = "Ball.X"  lifeType = LT_TIME  lifeTime = 0.5  global initial aniName = "Fly", XAP_LOOP }
templet "Faller" { meshType = X_SKIN_MESH  meshName = "Ball.X"  lifeType = LT_TIME  lifeTime = 5  useLand = true  crashLand = true  gravity = XYZ(0, -2000, 0)  global initial aniName = "Fly", XAP_LOOP }
}
`;
const PARTICLE = `particlesystem "P" 1.00 {
eventsequence "Trail" { numparticles = 50 emitrate = 30 lifetime = 0.2 emitradius = XYZ(0,0,0) initial size = XYZ(1,1,1) }
eventsequence "Puff" { numparticles = 4 emitrate = 60 triggercount = 1 lifetime = 0.2 emitradius = XYZ(0,0,0) initial size = XYZ(1,1,1) }
}`;
const clip = (name: string, seconds: number): Clip => ({ name, ticksPerSecond: 4800, period: seconds * 4800, playback: 0, tracks: [] } as unknown as Clip);

function templets(): Map<string, DamageEffectTemplet> {
  return new Map(Object.entries(TEMPLETS).map(([n, o]) => [n, read(n, o)]));
}

const owner = (): DamageEffectOwner & { right: Vec3 } => ({
  isRight: true, landPos: [0, 0, 0], rotateDegree: [0, 0, 0], right: [0, 0, 0],
  bonePos: (n) => (n === "Bip01" ? [0, 100, 0] : undefined),
});

function rig(o: { screens?: number[] } = {}) {
  const players = { players: { uiMajor: new Map(), uiMinor: new Map(), gameMajor: compileXMeshPlayerScript(enc(XMESH)).templets, gameMinor: new Map() }, errors: [] } as any;
  const xm = new XMeshEngine(players, () => ({ clips: [clip("Fly", 2)] }), msvcRand(1));
  // every skin mesh has a "Dummy01" frame 30 above its position
  xm.onCreate = (inst) => { inst.boneMatrix = (n) => (n === "Dummy01" ? Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, inst.pos[0], inst.pos[1] + 30, inst.pos[2], 1]) as Mat4 : undefined); };
  const pe = new ParticleEngine(particleSystemsFromSubset({ gameMajor: Object.fromEntries(compileParticleScript(enc(PARTICLE)).sequences) }), msvcRand(1));
  const cam = new CameraShake(msvcRand(1));
  const de = new DamageEffectEngine(templets(), pe, xm, { camera: cam, random: () => 0.5, clearScreen: (n) => o.screens?.push(n) });
  const run = (secs: number) => { for (let i = 0; i < Math.round(secs * 60); i++) { de.step(1 / 60); xm.step(1 / 60); pe.step(1 / 60); } };
  return { xm, pe, cam, de, run };
}

describe("damage effect templets (CX2DamageEffect::CEffect Load*)", () => {
  test("keys, defaults and NAME%d lists", () => {
    const t = read("BALL", TEMPLETS.BALL!);
    expect(t).toMatchObject({ name: "BALL", mainEffectNames: ["Ball"], mainEffectTime: -1, damageTime: 2, reflect: true, attackTime: [0, 100], refreshLandPos: true, applyScaleByUnit: true });
    expect(t.startParticles.map((p) => p.particleName)).toEqual(["Puff"]);
    expect(t.passiveParticles).toHaveLength(3);
    expect(t.passiveParticles[0]).toMatchObject({ posType: DamagePositionType.DEPT_POS, scale: [2, 2, 2], forceDie: true, applyRotate: true, trace: true, triggerCount: -1, showLandHeight: 99999, showLevel: 2 });
    expect(t.passiveParticles[1]).toMatchObject({ posType: DamagePositionType.DEPT_BONE, boneName: "Dummy01", offset: [0, 10, 0], applyRotate: false });
    expect(t.timeParticles[0]!.eventTime).toBe(0.25);
    expect(t.cameras[0]).toMatchObject({ crashType: 3, gap: 6, unitSelect: 0 });
    expect(t.screens[0]).toMatchObject({ clearCount: 2, color: [0.5, 1, 1, 1] });
    expect(t.sounds[0]).toMatchObject({ fileName: "boom.ogg", rate: 100 });
    expect(t.createDamageEffects[0]).toMatchObject({ damageEffectName: "SPARK", eventTime: 0.5, applyRotatedOffset: true, offset: [50, 0, 20], applyRotate: true });
    expect(t.dieDamageEffects[0]).toMatchObject({ damageEffectName: "SPARK", offset: [0, 5, 0], landCrashOnly: false });
    expect(t.damageData).toEqual({ DAMAGE_TYPE: 1, PHYSIC: 1.5 });
    expect(read("X", { MAIN_EFFECT_NAME: "A", MAIN_EFFECT_NAME1: "B", MAIN_EFFECT_NAME2: "C" }).mainEffectNames).toEqual(["A", "B", "C"]);
    expect(read("W", TEMPLETS.WAVY!).sinMove).toEqual({ moveMax: 10, moveMin: 10, timeMax: Math.fround(0.4), timeMin: Math.fround(0.4) });
  });
  test("an environment's table-valued globals are the templets; closure follows CREATE / DIE children", () => {
    const env = tbl({ BALL: TEMPLETS.BALL!, SPARK: TEMPLETS.SPARK!, NOT_A_TABLE: 3 } as T);
    const m = readDamageEffectEnv(host, env);
    expect([...m.keys()].sort()).toEqual(["BALL", "SPARK"]);
    const c = damageEffectClosure(templets(), ["BALL", "GONE"]);
    expect(c.templets.map((t) => t.name).sort()).toEqual(["BALL", "SPARK"]);
    expect(c.meshes.sort()).toEqual(["Ball", "Spark"]);
    expect(c.particles.sort()).toEqual(["Puff", "Trail"]);
    expect(c.missing).toEqual(["GONE"]);
  });
  test("rotatedOffset: x along the flattened direction, z along (-dir.z, 0, dir.x)", () => {
    expect(rotatedOffset([0, 0, 0], [1, 0, 0], [10, 5, 3])).toEqual([10, 5, 3]);
    const p = rotatedOffset([0, 0, 0], [0, 0.6, 0.8], [10, 0, 0]);
    expect(p[0]).toBeCloseTo(0); expect(p[1]).toBe(0); expect(p[2]).toBeCloseTo(10);
    const q = rotatedOffset([0, 0, 0], [0, 0, 1], [0, 0, 4]);
    expect(q[0]).toBeCloseTo(-4); expect(q[2]).toBeCloseTo(0);
  });
});

describe("DamageEffectEngine (CX2DamageEffect::OnFrameMove)", () => {
  test("CreateInstance: no templet / no main mesh -> undefined", () => {
    const { de } = rig();
    expect(de.create(owner(), "GONE", 1, [0, 0, 0], [0, 0, 0], [0, 0, 0])).toBeUndefined();
    expect(de.create(owner(), "NO_MESH", 1, [0, 0, 0], [0, 0, 0], [0, 0, 0])).toBeUndefined();
    expect(de.stats.failed).toBe(2);
    expect([...de.stats.missing].sort()).toEqual(["GONE", "mesh/Nope"]);
    expect(de.live).toHaveLength(0);
  });

  test("first frame: start / passive particles (SHOW_LEVEL, scale, bone + offset); passive particles follow the mesh", () => {
    const { de, pe, run } = rig();
    const e = de.create(owner(), "BALL", 1, [100, 50, 0], [0, 0, 0], [0, 0, 0])!;
    expect(e.mesh?.templet.name).toBe("Ball");
    expect(pe.instances()).toHaveLength(0); // nothing before the first OnFrameMove
    de.step(1 / 60);
    // Puff + Trail(POS) + Trail(BONE); SHOW_LEVEL 0 (OL_HIGH) is still >= the default effect option OL_HIGH
    expect(pe.instances().map((s) => s.name)).toEqual(["Puff", "Trail", "Trail", "Trail"]);
    expect(e.passiveParticles[0]!.seq!.position).toEqual([100, 50, 0]);
    expect(e.passiveParticles[1]!.seq!.position).toEqual([100, 90, 0]); // Dummy01 (+30) + OFFSET_Y 10
    e.setScale([3, 3, 3]);
    e.mesh!.pos = [140, 50, 0];
    // the damage effect runs before the mesh player: it reads the matrix of the previous frame
    run(1 / 60);
    const trail = e.passiveParticles[0]!;
    expect(trail.seq!.position[0]).toBe(100);
    run(1 / 60);
    expect(trail.seq!.scaleFactor).toEqual([2, 2, 2]); // SetScale after creation does not touch the passive scale
    expect(trail.seq!.position[0]).toBe(140);
  });

  test("an effect option above a particle's SHOW_LEVEL drops it", () => {
    const { pe, xm } = rig();
    const de = new DamageEffectEngine(templets(), pe, xm, { effectLevel: 1 });
    de.create(owner(), "BALL", 1, [0, 0, 0], [0, 0, 0], [0, 0, 0]);
    de.step(1 / 60);
    expect(pe.instances()).toHaveLength(3);
  });

  test("time particles / camera / screen on the skin anim's event timer; sounds only counted", () => {
    const screens: number[] = [];
    const { de, pe, cam, run } = rig({ screens });
    de.create(owner(), "BALL", 1, [0, 0, 0], [0, 0, 0], [0, 0, 0]);
    // the skin anim's time trails the mesh's global time by a frame or so
    const anim = () => de.live[0]!.mesh!.skin!.currTime;
    while (anim() < 0.1) run(1 / 60);
    run(1 / 60);
    expect(screens).toEqual([2]);
    expect(cam.active).toBe(false);
    while (anim() < 0.2) run(1 / 60);
    run(1 / 60);
    expect(cam.upDownCrashGap).toBe(6);
    expect(de.stats.shakes).toBe(1);
    const before = de.stats.particles;
    while (anim() < 0.25) run(1 / 60);
    run(1 / 60);
    expect(de.stats.particles).toBe(before + 1);
    expect(pe.instances().some((s) => s.name === "Puff")).toBe(true);
    expect(de.stats.sounds).toBe(1);
  });

  test("CAMERA / SCREEN / CREATE need an owner; UNIT_SELECT", () => {
    const { pe, xm, cam } = rig();
    const de = new DamageEffectEngine(templets(), pe, xm, { camera: cam, isMyUnit: () => false });
    de.create(undefined, "BALL", 1, [0, 0, 0], [0, 0, 0], [0, 0, 0]);
    for (let i = 0; i < 40; i++) { de.step(1 / 60); xm.step(1 / 60); }
    expect(de.stats.shakes).toBe(0);
    expect(de.stats.children).toBe(0);
  });

  test("CREATE_DAMAGE_EFFECT at its global time with a rotated offset; DIE_DAMAGE_EFFECT when the mesh ends", () => {
    const { de, run } = rig();
    const e = de.create(owner(), "BALL", 1, [0, 0, 0], [0, 90, 0], [0, 0, 0])!;
    run(0.45);
    expect(de.live.map((x) => x.name)).toEqual(["BALL"]);
    run(0.1);
    const child = de.live.find((x) => x.name === "SPARK")!;
    expect(child).toBeDefined();
    // facing +90 yaw the direction is -Z... D3D yaw 90 turns +X to -Z; z offset goes along (-dir.z, 0, dir.x)
    const d = e.mesh!.dirVec();
    const want = rotatedOffset(e.mainEffectPosition, d, [50, 0, 20]);
    expect(child.pos[0]).toBeCloseTo(want[0], 3);
    expect(child.pos[2]).toBeCloseTo(want[2], 3);
    expect(child.angleDegree[1]).toBeCloseTo(90, 3);
    run(0.6);
    expect(de.live.find((x) => x === e)).toBeUndefined();
    const dies = de.live.filter((x) => x.name === "SPARK" && x !== child);
    expect(dies).toHaveLength(1);
    expect(dies[0]!.pos[1]).toBeCloseTo(e.mainEffectPosition[1] + 5, 3);
    expect(de.stats.children).toBe(2);
  });

  test("LAND_CRASH_ONLY / LIFE_TIME_ONLY and DEPT_DIE_POS (crash land on the flat land provider)", () => {
    const { de, run } = rig();
    const f = de.create(owner(), "FALLER", 1, [10, 200, 0], [0, 0, 0], [0, 0, 0], 0)!;
    while (de.live.includes(f)) run(1 / 60);
    const sparks = de.live.filter((x) => x.name === "SPARK");
    expect(sparks).toHaveLength(1); // only the land-crash one
    expect(sparks[0]!.pos[1]).toBe(0);
    expect(sparks[0]!.pos[0]).toBeCloseTo(10, 3);
  });

  test("dispose: FORCE_DIE particles are destroyed, the rest set to auto-die; DestroyInstance spawns die effects unless silent", () => {
    const { de, pe } = rig();
    const e = de.create(owner(), "BALL", 1, [0, 0, 0], [0, 0, 0], [0, 0, 0])!;
    de.step(1 / 60);
    const forced = e.passiveParticles[0]!.seq!, other = e.passiveParticles[1]!.seq!;
    de.destroy(e);
    expect(forced.deleted).toBe(true);
    expect(other.deleted).toBe(false);
    expect(other.emitRate).toEqual([0, 0]);
    expect(de.live.map((x) => x.name)).toEqual(["SPARK"]);
    expect(de.isLive(e)).toBe(false);
    const f = de.create(owner(), "BALL", 1, [0, 0, 0], [0, 0, 0], [0, 0, 0])!;
    de.destroy(f, true);
    expect(de.live.map((x) => x.name)).toEqual(["SPARK"]);
    expect(pe.instances().length).toBeGreaterThan(0);
  });

  test("SIN_MOVE_DATA bobs the mesh by move * sin(t / T * 2pi)", () => {
    const { de, xm } = rig();
    const e = de.create(owner(), "WAVY", 1, [0, 100, 0], [0, 0, 0], [0, 0, 0])!;
    de.step(0.1);
    expect(e.mesh!.pos[1]).toBeCloseTo(100 + 10 * Math.sin((0.1 / 0.4) * 3.141592 * 2), 4);
    xm.step(0.1);
    de.step(0.1);
    expect(e.mesh!.pos[1]).toBeCloseTo(100 + 10 * Math.sin((0.2 / 0.4) * 3.141592 * 2), 3);
  });
});

describe("CX2EffectSet ET_DAMAGE_EFFECT", () => {
  const SET: T = { NAME: "Shoot", EVENT_TIMER_TYPE: 1, EFFECT0: { EFFECT_TYPE: 1, NAME: "BALL", START_TIME: 0, TRACE: 1, SCALE_X: 2, SCALE_Y: 2, SCALE_Z: 2 } };
  class Unit implements EffectUnit {
    pos: Vec3 = [0, 0, 0]; landPos: Vec3 = [0, 0, 0]; isRight = true; dirVector: Vec3 = [1, 0, 0]; rotateDegree: Vec3 = [0, 0, 0]; scaleByUnit: Vec3 = [1, 1, 1];
    bonePos(): Vec3 | undefined { return undefined; }
    headBonePos(): Vec3 { return [this.pos[0], this.pos[1] + 170, this.pos[2]]; }
    animTime(): number | undefined { return undefined; }
  }
  test("created on the damage engine with the set's scale; TRACE moves it; the set ends with it", () => {
    const { de, xm, pe } = rig();
    const sets: EffectSets = { sets: { ui: new Map(), game: new Map() }, errors: [], rejected: [], skipped: [] };
    const d = readEffectSetTemplet(new KLuaManager(host.vm, tbl(SET))).data!;
    expect(d.effects[0]!.type).toBe(EffectType.ET_DAMAGE_EFFECT);
    sets.sets.game.set("Shoot", d);
    const es = new EffectSetEngine(sets, pe, xm, new CameraShake(msvcRand(1)), () => undefined, de);
    const u = new Unit();
    es.play("game", "Shoot", u);
    es.step(1 / 60);
    expect(es.stats).toMatchObject({ damage: 1, unsupported: 0, created: 1 });
    const e = de.live[0]!;
    expect(e.mesh!.scale).toEqual([2, 2, 2]);
    u.pos = [0, 40, 0];
    es.step(1 / 60);
    expect(e.mesh!.pos).toEqual([0, 40, 0]); // no bone name: the unit position
    for (let i = 0; i < 90; i++) { es.step(1 / 60); de.step(1 / 60); xm.step(1 / 60); pe.step(1 / 60); }
    expect(es.instances).toHaveLength(0);
  });
  test("without a damage engine the entry is only counted", () => {
    const { xm, pe } = rig();
    const sets: EffectSets = { sets: { ui: new Map(), game: new Map() }, errors: [], rejected: [], skipped: [] };
    sets.sets.game.set("Shoot", readEffectSetTemplet(new KLuaManager(host.vm, tbl(SET))).data!);
    const es = new EffectSetEngine(sets, pe, xm);
    es.play("game", "Shoot", new Unit());
    es.step(0);
    expect(es.stats.unsupported).toBe(1);
  });
});

const KOM = "data";
describe.skipIf(!existsSync(KOM))("DamageEffect.lua (game data)", () => {
  test("both files load; templets have main meshes", async () => {
    const { KomAssets } = await import("../../src/node/komassets.ts");
    const { createClientLua } = await import("../../src/shared/engine/startup.ts");
    const de = loadDamageEffects(createClientLua(new KomAssets(), { record: false }).host);
    expect(de.errors).toEqual([]);
    expect(de.templets.size).toBe(3240);
    const withMesh = [...de.templets.values()].filter((t) => t.mainEffectNames[0]).length;
    expect(withMesh).toBe(de.templets.size); // every HK templet names a main mesh
  });
});

describe("damage effect hits (CEffect DamageCheck / AttackResult)", () => {
  test("the mesh's attack boxes hit other teams' units; power rate scales DAMAGE_DATA; RE_ATTACK + HIT_GAP; the owner gets MP / stop time", () => {
    const r = rig();
    const sphere = (p: Vec3, radius: number): CollisionData => ({ shape: "sphere", guard: false, name: "B", enable: true, radius, start: p });
    const prev = r.xm.onCreate;
    r.xm.onCreate = (inst) => { prev?.(inst); inst.attackBoxes = () => [sphere([...inst.pos], 30)]; };
    const reacts: number[] = [];
    const target = (team: number, x: number): HitTarget => ({
      team, dead: false, pos: [x, 0, 0], collisionBoxes: () => [sphere([x, 0, 0], 40)],
      damageReact: (h) => { reacts.push(h.data.damage.physic); return ReactType.SMALL_DAMAGE; },
    });
    const enemy = target(1, 20), friend = target(0, 20), far = target(1, 500);
    r.de.hitTargets = () => [enemy, friend, far];
    let mp = 0, stop = 0;
    const o: DamageEffectOwner = {
      ...owner(), attacker: { team: 0, atkPhysic: 100, atkMagic: 100, level: 1 },
      effectHit: (_e, d) => { mp += d.hitAddMP; stop = d.stopTimeAtt; },
    };
    const e = r.de.create(o, "HITTER", 1.5, [0, 0, 0], [0, 0, 0], [0, 0, 0])!;
    expect(e.damageData!.damage.physic).toBeCloseTo(3);
    r.run(0.9);
    // 0, 0.25, 0.5, 0.75 s: the enemy only (not the same team, not out of reach)
    expect(reacts.length).toBe(4);
    for (const v of reacts) expect(v).toBeCloseTo(3);
    expect(e.hitCount).toBe(4);
    expect(r.de.stats.hits).toBe(4);
    expect(mp).toBe(16);
    expect(stop).toBeCloseTo(0.05);
    expect(e.impactPoint[0]).toBeGreaterThan(0);
    // HIT_PARTICLE / HIT_DAMAGE_EFFECT at each hit
    expect(r.de.stats.children).toBeGreaterThanOrEqual(4);
  });
  test("no owner attacker or no attack boxes: no DamageCheck", () => {
    const r = rig();
    let n = 0;
    r.de.hitTargets = () => [{ team: 1, dead: false, pos: [0, 0, 0], collisionBoxes: () => [{ shape: "sphere", guard: false, name: "B", enable: true, radius: 100, start: [0, 0, 0] }], damageReact: () => { n++; return ReactType.SMALL_DAMAGE; } }];
    r.de.create(owner(), "HITTER", 1, [0, 0, 0], [0, 0, 0], [0, 0, 0]);
    r.run(0.5);
    expect(n).toBe(0);
  });
});
