import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { CameraShake, rightVec } from "../../src/shared/engine/camerashake.ts";
import { classFamily, effectSetFamily, matchEffectSetClip, pickEffectSetMotion } from "../../src/shared/engine/effectsetunit.ts";
import { EffectType, EffectSetTimerType, IGNORE_DISTANCE, LIMIT_DISTANCE_SQ, loadEffectSets, readEffectSetTemplet, type EffectSets } from "../../src/shared/engine/effectsets.ts";
import { KLuaManager } from "../../src/shared/engine/kluamanager.ts";
import { LuaTable } from "../../src/shared/lua/types.ts";
import { EffectSetEngine, unitZVector, type EffectUnit } from "../../src/shared/engine/effectsetsim.ts";
import { LuaHost } from "../../src/shared/engine/luahost.ts";
import { particleSystemsFromSubset } from "../../src/shared/engine/particles.ts";
import { msvcRand, ParticleEngine } from "../../src/shared/engine/particlesim.ts";
import { XMeshEngine } from "../../src/shared/engine/xmeshsim.ts";
import { compileParticleScript } from "../../src/shared/formats/particle.ts";
import { compileXMeshPlayerScript } from "../../src/shared/formats/xmeshplayer.ts";
import type { Vec3 } from "../../src/shared/render/math.ts";

const enc = (s: string) => new TextEncoder().encode(s);

// ET_MESH_PLAYER_GAME_MAJOR = 4, ET_PARTICLE_GAME_MAJOR = 8, ET_DAMAGE_EFFECT = 1, ET_MESH_PLAYER_UI_MAJOR = 2; DECT_UP_DOWN = 3
// KLuaManager reads booleans from numbers only (the scripts use TRUE / FALSE = 1 / 0)
type T = { [k: string]: string | number | T };
const SLASH: T = {
  NAME: "Slash", EVENT_TIMER_TYPE: 0, DELETE_SHAKE_COUNT: -1,
  EFFECT0: { EFFECT_TYPE: 4, NAME: "Blade", HYPER_NAME: "BladeHyper", START_TIME: 0.4, BONE_NAME: "Dummy1_Rhand", TRACE: 1,
    POSITION_OFFSET_X: 10, POSITION_OFFSET_Y: 5, POSITION_OFFSET_Z: 3, SCALE_X: 2, SCALE_Y: 2, SCALE_Z: 2, SCALE_X_ON_LEFT: -1, SCALE_Y_ON_LEFT: 1, SCALE_Z_ON_LEFT: 1 },
  EFFECT1: { EFFECT_TYPE: 8, NAME: "Dust", START_TIME: 0, USE_LAND_POSITION: 1, ROTATE_Y: 90, LIMIT_DISTANCE: 100 },
  EFFECT2: { EFFECT_TYPE: 1, NAME: "DamageThing", START_TIME: 0.1 },
  EFFECT3: { EFFECT_TYPE: 0, NAME: "Invalid" },
  EFFECT5: { EFFECT_TYPE: 4, NAME: "NotRead" },
  CAMERA_SHAKE0: { SHAKE_TYPE: 3, START_TIME: 0.2, TWO_DIR_GAP: 7, TWO_DIR_TIME: 0.3 },
  CAMERA_SHAKE1: { SHAKE_TYPE: 3, START_TIME: 0, LIMIT_DISTANCE: -1 },
  CAMERA_SHAKE2: { SHAKE_TYPE: 0 },
  CAMERA_SHAKE3: { SHAKE_TYPE: 3 },
};
const TIMED: T = {
  NAME: "Timed", EVENT_TIMER_TYPE: 1,
  EFFECT0: { EFFECT_TYPE: 4, NAME: "Box", START_TIME: 0.5 },
  EFFECT1: { EFFECT_TYPE: 4, NAME: "Missing", START_TIME: 0 },
  EFFECT2: { EFFECT_TYPE: 4, NAME: "Forever", START_TIME: 0, PASSIVE_EFFECT: 1 },
};
const host = new LuaHost({ read: () => undefined });
const tbl = (o: T): LuaTable => {
  const t = new LuaTable();
  for (const [k, v] of Object.entries(o)) t.setStr(k, typeof v === "object" ? tbl(v) : v);
  return t;
};
const read = (o: T) => readEffectSetTemplet(new KLuaManager(host.vm, tbl(o)));

function sets(): EffectSets {
  const s: EffectSets = { sets: { ui: new Map(), game: new Map() }, errors: [], rejected: [], skipped: [] };
  for (const o of [SLASH, TIMED]) { const d = read(o).data!; s.sets.game.set(d.name, d); }
  return s;
}

// skin meshes: X_MESH instances never run PlayProcess in this build, so LT_TIME would not end them
const XMESH = `XMeshPlayer "T" 1.00
{
templet "Blade" { meshType = X_SKIN_MESH  meshName = "Blade.X"  lifeType = LT_TIME  lifeTime = 1 }
templet "BladeHyper" { meshType = X_SKIN_MESH  meshName = "Blade.X"  lifeType = LT_TIME  lifeTime = 1 }
templet "Box" { meshType = X_SKIN_MESH  meshName = "Box.X"  lifeType = LT_TIME  lifeTime = 0.25 }
templet "Forever" { meshType = X_SKIN_MESH  meshName = "Box.X"  lifeType = LT_MANUAL }
}
`;
const PARTICLE = `particlesystem "P" 1.00 { eventsequence "Dust" { numparticles = 4 emitrate = 60 triggercount = 1 lifetime = 0.5 emitradius = XYZ(0,0,0) initial size = XYZ(1,1,1) } }`;

class Unit implements EffectUnit {
  pos: Vec3 = [100, 0, 0];
  landPos: Vec3 = [100, -20, 0];
  isRight = true;
  dirVector: Vec3 = [1, 0, 0];
  rotateDegree: Vec3 = [0, 0, 0];
  scaleByUnit: Vec3 = [1, 1, 1];
  t?: number = 0;
  hand: Vec3 = [130, 90, 0];
  bonePos(n: string): Vec3 | undefined { return n === "Dummy1_Rhand" ? [...this.hand] : undefined; }
  headBonePos(): Vec3 { return [this.pos[0], this.pos[1] + 170, this.pos[2]]; }
  animTime(): number | undefined { return this.t; }
}

function rig(my?: Vec3) {
  const s = sets();
  const players = { players: { uiMajor: new Map(), uiMinor: new Map(), gameMajor: compileXMeshPlayerScript(enc(XMESH)).templets, gameMinor: new Map() }, errors: [] } as any;
  const xm = new XMeshEngine(players, () => ({ clips: [] }), msvcRand(1));
  const pe = new ParticleEngine(particleSystemsFromSubset({ gameMajor: Object.fromEntries(compileParticleScript(enc(PARTICLE)).sequences) }), msvcRand(1));
  const cam = new CameraShake(msvcRand(1));
  const eng = new EffectSetEngine(s, pe, xm, cam, () => my);
  const unit = new Unit();
  const run = (secs: number, adv = true) => { for (let i = 0; i < Math.round(secs * 60); i++) { if (adv && unit.t !== undefined) unit.t += 1 / 60; eng.step(1 / 60); xm.step(1 / 60); pe.step(1 / 60); } };
  return { s, xm, pe, cam, eng, unit, run };
}

describe("effect set templets (CX2EffectSet::AddEffectSetTemplet_LUA)", () => {
  test("EFFECTn / CAMERA_SHAKEn read until the first missing key; invalid entries skipped", () => {
    const r = read(SLASH);
    const d = r.data!;
    expect(d.timerType).toBe(EffectSetTimerType.ESTT_ANIM);
    expect(d.effects.map((e) => e.name)).toEqual(["Blade", "Dust", "DamageThing"]);
    expect(r.skipped).toEqual(["EFFECT3", "CAMERA_SHAKE2"]);
    const b = d.effects[0]!;
    expect(b).toMatchObject({ type: EffectType.ET_MESH_PLAYER_GAME_MAJOR, hyperName: "BladeHyper", boneName: "Dummy1_Rhand", trace: true, positionOffset: [10, 5, 3], scale: [2, 2, 2], scaleOnLeft: [-1, 1, 1], applyUnitRotation: true, limitDistanceSq: -1 });
    expect(b.startTime).toBe(Math.fround(0.4));
    expect(d.effects[1]).toMatchObject({ landPosition: true, rotateRel: [0, 90, 0], limitDistanceSq: 10000 });
    expect(d.cameraShakes.map((c) => c.limitDistanceSq)).toEqual([LIMIT_DISTANCE_SQ, IGNORE_DISTANCE, LIMIT_DISTANCE_SQ]);
    expect(d.cameraShakes[1]!.twoDirTimeGap).toBe(Math.fround(0.05));
  });
  test("defaults; no NAME is rejected", () => {
    const d = read({ NAME: "X" }).data!;
    expect(d).toMatchObject({ timerType: EffectSetTimerType.ESTT_ANIM, affectedByUnitScale: true, deleteShakeCount: -1, effects: [], cameraShakes: [] });
    expect(read({ EFFECT0: { EFFECT_TYPE: 4, NAME: "N" } })).toEqual({ reason: "no NAME", skipped: [] });
  });
});

describe("EffectSetEngine (CX2EffectSet::OnFrameMove)", () => {
  test("ESTT_ANIM: effects start on the unit's animation time; hyper names; bone + offset; trace", () => {
    const { eng, unit, run, xm, pe } = rig([100, 0, 0]);
    const inst = eng.play("game", "Slash", unit, { hyper: true })!;
    eng.step(0);
    expect(inst.created).toEqual([false, true, false]); // START_TIME 0 creates at once
    expect(pe.instances().length).toBe(1);
    expect(pe.instances()[0]!.position).toEqual([100, -20, 0]); // USE_LAND_POSITION
    expect(pe.instances()[0]!.axisAngleDegree).toEqual([0, 90, 0]);
    unit.t = 0.39; eng.step(0);
    expect(xm.instances.length).toBe(0);
    unit.t = 0.41; eng.step(0); // START_TIME is a float: fround(0.4) > 0.4
    expect(xm.instances.length).toBe(1);
    const m = xm.instances[0]!;
    expect(m.templet.name).toBe("BladeHyper");
    // bone + (offset x along dir, y up, z along GetZVector = (-dir.z, 0, dir.x))
    expect(m.pos).toEqual([140, 95, 3]);
    expect(m.scale).toEqual([2, 2, 2]);
    expect(eng.stats).toMatchObject({ created: 2, unsupported: 1, failed: 0 });
    unit.hand = [150, 80, 0];
    eng.step(1 / 60);
    expect(m.pos).toEqual([160, 85, 3]); // TRACE follows the bone
    run(2);
    expect(eng.instances.length).toBe(0); // everything ended -> the set is deleted
  });
  test("facing left: offset x mirrored, SCALE_ON_LEFT applied; non-hyper name", () => {
    const { eng, unit } = rig();
    unit.isRight = false;
    unit.t = 1;
    eng.play("game", "Slash", unit);
    eng.step(0);
    const m = eng.xmeshes.instances[0]!;
    expect(m.templet.name).toBe("Blade");
    expect(m.pos).toEqual([120, 95, 3]);
    expect(m.scale).toEqual([-2, 2, 2]);
  });
  test("LIMIT_DISTANCE against my unit", () => {
    const { eng, unit, pe } = rig([1000, 0, 0]);
    eng.play("game", "Slash", unit);
    eng.step(0);
    expect(pe.instances().length).toBe(0);
  });
  test("ESTT_CUSTOM: elapsed time; missing templets counted; passive effects do not keep the set", () => {
    const { eng, unit, run } = rig();
    unit.t = undefined;
    const inst = eng.play("game", "Timed", unit)!;
    run(0.45);
    expect(inst.created).toEqual([false, true, true]);
    expect(eng.stats.failed).toBe(1);
    expect([...eng.stats.missing]).toEqual(["gameMajor/Missing"]);
    run(0.1);
    expect(inst.created).toEqual([true, true, true]);
    expect(eng.xmeshes.instances.length).toBe(2);
    run(0.3); // Box (0.25 s) ended; Forever is LT_MANUAL but passive
    expect(eng.instances.length).toBe(0);
    expect(eng.xmeshes.instances.length).toBe(0); // deleting the set destroys its effects
  });
  test("lifeTime and stop() delete the set with its effects", () => {
    const { eng, unit, run } = rig();
    eng.play("game", "Timed", unit, { lifeTime: 0.2 });
    run(0.3);
    expect(eng.instances.length).toBe(0);
    const i = eng.play("game", "Timed", unit)!;
    run(0.6);
    expect(eng.xmeshes.instances.length).toBe(2);
    eng.stop(i);
    expect(eng.xmeshes.instances.length).toBe(0);
  });
  test("custom position / scale; useAnimationTiming false runs ESTT_ANIM on elapsed time", () => {
    const { eng, unit } = rig();
    unit.t = 0;
    const i = eng.play("game", "Slash", unit, { custom: { position: [0, 0, 500], rotationDegree: [0, 45, 0] }, scale: [3, 3, 3], useAnimationTiming: false })!;
    eng.step(0.5);
    const m = eng.xmeshes.instances[0]!;
    expect(i.created[0]).toBe(true);
    expect(m.pos).toEqual([10, 5, 503]);
    expect(m.scale).toEqual([6, 6, 6]);
    expect(m.rotate).toEqual([0, 45, 0]);
  });
  test("camera shakes fire once: within LIMIT_DISTANCE of my unit, or always with -1", () => {
    const far = rig([5000, 0, 0]);
    far.eng.play("game", "Slash", far.unit);
    far.run(1);
    expect(far.eng.stats.shakes).toBe(1);
    const near = rig([100, 0, 0]);
    near.eng.play("game", "Slash", near.unit);
    near.run(1);
    expect(near.eng.stats.shakes).toBe(3);
  });
});

describe("camera shake (CKTDGCamera::UpdateCameraShake)", () => {
  test("up/down: alternating offsets every TIME_GAP until TIME runs out", () => {
    const c = new CameraShake(msvcRand(1));
    c.shakeUpDown(10, 0.2, 0.05);
    const ys: number[] = [];
    for (let i = 0; i < 20; i++) ys.push(c.update(0.025, [0, 0, -100], [0, 0, 0]).eye[1]);
    expect(ys.filter((y) => y !== 0)).toEqual([-10, 10, -10, 10]);
    expect(c.active).toBe(false);
  });
  test("left crash moves along -GetRightVec; random shakes stay finite and stop", () => {
    expect(rightVec([0, 0, -100], [0, 0, 0])).toEqual([1, 0, 0]);
    const c = new CameraShake(msvcRand(1));
    c.leftCrash(100, -1000);
    const o = c.update(0.01, [0, 0, -100], [0, 0, 0]);
    expect(o.eye[0]).toBeCloseTo(-1, 6);
    c.shakeRandom(3, 100, 200, 5, 10, 2, 100, 200, 5, 10, false);
    for (let i = 0; i < 600 && c.active; i++) { const r = c.update(1 / 60, [0, 0, -100], [0, 0, 0]); expect(r.eye.every(Number.isFinite)).toBe(true); }
    expect(c.active).toBe(false);
  });
  test("GetZVector", () => {
    expect(unitZVector([1, 0, 0])).toEqual([-0, 0, 1]);
    const z = unitZVector([0.6, 0.6, 0.529]);
    expect(Math.hypot(...z)).toBeCloseTo(1, 6);
  });
});

describe("preview unit guess", () => {
  test("family from class / job tokens; clip from the skill words", () => {
    expect(effectSetFamily("EffectSet_ELSWORD_MEGA_SLASH")).toBe("ELSWORD");
    expect(effectSetFamily("Effectset_SA_AV_ICE_STORM")).toBe("ARME");
    expect(effectSetFamily("EffectSet_CSI_SI_SA_CHUNG_DETONATION_LOOP")).toBe("CHUNG");
    expect(effectSetFamily("EffectSet_Ice_Heater_Wait")).toBeUndefined();
    expect(classFamily("UC_ELSWORD_KNIGHT")).toBe("ELSWORD");
    const clips = ["Wait", "SP1a_MegaSlash", "SP1a_MegaSlash_Ready", "DamageAirUp", "SP3a_GustStorm", "SI_SA_AV_IceStorm"];
    expect(matchEffectSetClip("EffectSet_ELSWORD_MEGA_SLASH", clips)).toBe("SP1a_MegaSlash");
    expect(matchEffectSetClip("EffectSet_ELSWORD_MEGA_SLASH_DAMAGE", clips)).toBe("SP1a_MegaSlash");
    expect(matchEffectSetClip("Effectset_A_ES_SWORD_WAVE_DAMAGE", clips)).toBeUndefined();
    expect(pickEffectSetMotion("Effectset_SA_AV_ICE_STORM", [{ file: "a.x", clips: ["SP3a_GustStorm"] }, { file: "b.x", clips: ["SI_SA_AV_IceStorm"] }]))
      .toEqual({ file: "b.x", clip: "SI_SA_AV_IceStorm" });
    expect(pickEffectSetMotion("EffectSet_X", [{ file: "a.x", clips: [] }])).toEqual({ file: "a.x" });
  });
});

describe.skipIf(!existsSync("data"))("HK effect sets", () => {
  test("EffectSet.lua / UIEffectSet.lua", async () => {
    const { KomAssets } = await import("../../src/node/komassets.ts");
    const { createClientLua } = await import("../../src/shared/engine/startup.ts");
    const s = loadEffectSets(createClientLua(new KomAssets(), { record: false }).host);
    expect(s.errors).toEqual([]);
    expect([s.sets.ui.size, s.sets.game.size]).toEqual([56, 2969]);
    expect(s.rejected.length).toBe(15); // duplicates: the first templet of a name wins
    expect(s.rejected.every((r) => r.reason === "duplicate")).toBe(true);
    const m = s.sets.game.get("EffectSet_ELSWORD_MEGA_SLASH")!;
    expect(m.effects.map((e) => [e.name, e.hyperName, e.startTime])).toEqual([["MegaSlashBackDust", "", 0], ["MegaSlash", "MegaSlashHyper", Math.fround(0.4)]]);
  });
});
