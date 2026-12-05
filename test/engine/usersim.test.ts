import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { KimFile, UseType } from "../../src/shared/formats/kim.ts";
import { LineType, type LineData, type LineMap, type Vec3 } from "../../src/shared/engine/linemap.ts";
import { finalDamage, modelCollisionTemplates, ReactType } from "../../src/shared/engine/npchit.ts";
import { findMoveBone } from "../../src/shared/engine/npcsim.ts";
import { XAnimPlayType } from "../../src/shared/engine/npcstates.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { DOUBLE_KEY_TIME, UserSim, userSimStatus, type UserKey } from "../../src/shared/engine/usersim.ts";
import { ELSWORD_SWORDMAN_STATES, readUserScript } from "../../src/shared/engine/userstates.ts";
import { checkSkillUseCondition, ELSWORD_SKILL_STATES, loadSkillData, skillAbility, skillCoolTime, skillDataForClass, skillMP, skillPowerRate, SkillUseType, UC_ELSWORD_SWORDMAN } from "../../src/shared/engine/skills.ts";
import { remapTemplates } from "../../src/shared/render/npcsim.ts";
import { BFI_HYPER_MODE, BTI_HYPER_MODE, buffDataFor, loadBuffData } from "../../src/shared/engine/buffs.ts";
import {
  calcVigorMpUpOnAttack, calcVigorMpUpOnDamageReact, calcWayOfSwordPoint, calcWayOfSwordPointOnDamageReact, CTT_SCARLET, CTT_SKYBLUE,
  finalDamageWayOfSword, loadWayOfSword, WAY_OF_SWORD_DEFAULTS, wayOfSwordGauge, WayOfSwordState, wayOfSwordStateOf, WayOfSwordType,
} from "../../src/shared/engine/wayofsword.ts";
import { ELSWORD_SWORDMAN } from "../../src/shared/render/user.ts";
import { itemWorld } from "../../src/shared/render/world.ts";
import { combine, loadModel, mixClips, sampleLocal } from "../../src/shared/render/model.ts";

function line(i: number, s: Vec3, e: Vec3, o: Partial<LineData> = {}): LineData {
  const L = Math.hypot(e[0] - s[0], e[1] - s[1], e[2] - s[2]);
  return {
    lineIndex: i, lineType: LineType.NORMAL, enable: true, potalGroup: 0, stopFactor: 0, dustType: 0, beforeLine: -1, nextLine: -1,
    canDown: true, lineSet: 0, speed: 0, jumpSpeed: [0, 0], teleportLine: -1, enableWallJump: false, monsterAllowed: true, canPass: true,
    cliffHeight: 0, cameraIndex: -1, otherRoadUp: false, triggerId: -1, triggerOnLine: false, underWater: false, waterHeight: 0, buoyancy: 1,
    resistance: 1, animSpeed: 1, varianceOxygen: 0, lineColor: [1, 1, 1, 1], forceChangeColor: false, tempLineMap: false, directionOption: 0,
    keyStopTime: 0, lineTypeAfterClearStage: -1, changeAfterClearStage: -1, changeAfterClearSubStage: -1, portalWhenActiveRaid: false,
    startPos: s, endPos: e, dirVector: [(e[0] - s[0]) / L, (e[1] - s[1]) / L, (e[2] - s[2]) / L], ...o,
  };
}
function map(lines: LineData[]): LineMap {
  return { fileName: "t", landHeight: 0, lines, walls: [], startPos: new Map(), redTeamStart: [], blueTeamStart: [], cameras: [], rejected: 0 } as unknown as LineMap;
}

const KOM = existsSync("data/data001.kom");
const DT = 1 / 60;

describe.skipIf(!KOM)("CX2GUUser / CX2GUElsword_SwordMan (usersim.ts) on Elsword_SwordMan.lua", () => {
  const assets = new KomAssets();
  const { host } = createClientLua(assets, { record: false });
  const script = readUserScript(host.vm, host.loadManager("Elsword_SwordMan.lua")!, "Elsword_SwordMan.lua");
  const modelP = loadModel(assets.read("Motion_Elsword_SwordMan.x")!);
  // a long floor and a platform 300 above it
  const lm = map([line(0, [0, 0, 0], [6000, 0, 0]), line(1, [1000, 300, 0], [2000, 300, 0])]);
  const make = async (pos: Vec3 = [500, 0, 0], lineIndex = 0) => {
    const m = await modelP;
    const u = new UserSim(script, lm, m.clips, { pos, lineIndex, moveBone: findMoveBone(m.frames), startState: "ESSI_WAIT" });
    u.step(DT);
    return u;
  };
  const run = (u: UserSim, sec: number, hold: UserKey[] = []) => {
    for (const k of hold) u.press(k);
    for (let i = 0; i < Math.round(sec * 60); i++) u.step(DT);
    for (const k of hold) u.release(k);
  };
  /** a one-frame key tap (combos are edge triggered), then `sec` more */
  const tap = (u: UserSim, k: UserKey, sec = 0) => { u.press(k); u.step(DT); u.release(k); run(u, sec); };
  const states = (u: UserSim) => u.log.filter((l) => l.kind === "state").map((l) => l.text.split(" -> ")[1]!);
  /** double-tap an arrow and keep holding it (the dash) */
  const dash = (u: UserSim, k: UserKey) => { u.press(k); u.step(DT); u.release(k); u.step(DT); u.press(k); u.step(DT); };

  test("readUserScript: INIT_PHYSIC, unit size and the state tables", () => {
    expect(script.physic).toEqual({ reloadAccel: 2000, gAccel: 4000, maxGSpeed: -2000, walkSpeed: 500, runSpeed: 740, jumpSpeed: 1500, dashJumpSpeed: 2300 });
    expect([script.unitWidth, script.unitHeight]).toEqual([70, 150]);
    expect(script.missing).toEqual([]);
    expect(Object.keys(script.states).length).toBe(ELSWORD_SWORDMAN_STATES.length);
    const s = script.states;
    expect(s.ESSI_WAIT!.playType).toBe(XAnimPlayType.XAP_LOOP);
    expect(s.ESSI_WALK!.animName).toBe("Walk");
    expect(s.ESSI_WALK!.landConnect).toBe(true);
    expect(s.ESSI_JUMP_UP!.landConnect).toBe(false);
    expect(s.ESSI_COMBO_Z1!.attackTimes.length).toBe(1);
    expect(s.ESSI_COMBO_Z2!.speedX).toBe(750);
    expect(s.ESSI_STANDUP_ATTACK_FRONT!.attackTimes.length).toBe(2);
    expect(s.ESSI_DAMAGE_DOWN_FRONT!.invincible).toEqual([0, 100]);
    expect(s.ESSI_DIE_FRONT!.animName).toBe("DamageDownFront");
    // DJ_Z3: no ATTACK_TIME (FrameMove's DamageCheck window) but DAMAGE_DATA
    const z3 = s.ESSI_DASH_JUMP_COMBO_Z3!;
    expect(z3.attackTimes).toEqual([]);
    expect(z3.damageData!.reactType).toBe(ReactType.DOWN);
    expect(z3.damageData!.backSpeed).toEqual({ x: 1110, y: 200 });
    expect([z3.speedX, z3.speedY]).toEqual([740, 600]);
    // every animation the states name is in the class motion
    return modelP.then((m) => {
      const clips = new Set(m.clips.map((c) => c.name));
      const absent = Object.values(s).filter((st) => st.animName && !clips.has(st.animName)).map((st) => `${st.name}:${st.animName}`);
      expect(absent).toEqual([]);
    });
  });

  test("CKTDIDevice input: edge, hold and the double press inside DOUBLE_KEY_TIME", async () => {
    const u = await make();
    u.press("left");
    u.step(DT);
    expect(u.input.left).toEqual({ one: true, pure: true, oneDouble: false, pureDouble: false });
    u.step(DT);
    expect(u.input.left.one).toBe(false);
    expect(u.input.left.pure).toBe(true);
    u.release("left");
    u.step(DT);
    u.press("left");
    u.step(DT);
    expect(u.input.left.oneDouble).toBe(true);
    expect(u.input.left.pureDouble).toBe(true);
    u.step(DT);
    expect(u.input.left.oneDouble).toBe(false);
    expect(u.input.left.pureDouble).toBe(true);
    u.release("left");
    // too slow: no double
    run(u, DOUBLE_KEY_TIME + 0.1);
    u.press("left"); u.step(DT); u.release("left");
    run(u, DOUBLE_KEY_TIME + 0.1);
    u.press("left"); u.step(DT);
    expect(u.input.left.oneDouble).toBe(false);
    u.releaseAll();
    u.step(DT);
    expect(u.input.left.pure).toBe(false);
  });

  test("walk / dash / jump: WAIT -> WALK -> DASH -> DASH_END, WAIT -> JUMP_UP -> DOWN -> LANDING", async () => {
    const u = await make([2500, 0, 0]); // clear of the platform
    expect(u.nowState).toBe("ESSI_WAIT");
    expect(u.anim.clip?.name).toBe("Wait");
    run(u, 0.5, ["right"]);
    expect(u.nowState).toBe("ESSI_WALK");
    expect(u.pos[0]).toBeGreaterThan(2500 + 500 * 0.4);
    expect(u.pos[0]).toBeLessThan(2500 + 500 * 0.5 + 1);
    run(u, 0.3);
    expect(u.nowState).toBe("ESSI_WAIT");
    // turning: a left press faces left
    run(u, 0.1, ["left"]);
    expect(u.right).toBe(false);
    dash(u, "right");
    run(u, 0.5, ["right"]);
    expect(u.nowState).toBe("ESSI_DASH");
    expect(u.right).toBe(true);
    expect(u.speed.x).toBeGreaterThan(700); // RUN_SPEED 740, less a frame of reloadAccel
    run(u, 1.0);
    expect(states(u)).toContain("ESSI_DASH_END");
    expect(u.nowState).toBe("ESSI_WAIT");
    const x0 = u.pos[0];
    u.press("up"); run(u, 0.05); u.release("up");
    run(u, 0.25);
    expect(u.footOnLine).toBe(false);
    expect(u.pos[1]).toBeGreaterThan(100);
    run(u, 1.2);
    const seq = states(u);
    // WAIT jumps straight to JUMP_UP (DASH_END / WALK go through JUMP_READY)
    expect(seq.slice(-4)).toEqual(["ESSI_JUMP_UP", "ESSI_JUMP_DOWN", "ESSI_JUMP_LANDING", "ESSI_WAIT"]);
    expect(u.footOnLine).toBe(true);
    expect(u.pos[1]).toBeCloseTo(0, 3);
    expect(Math.abs(u.pos[0] - x0)).toBeLessThan(5); // a standing jump (the motion moves a little)
  });

  test("jumping onto the platform and dropping through it (down)", async () => {
    const u = await make([1400, 0, 0]);
    u.press("up"); run(u, 0.05); u.release("up");
    run(u, 1.5);
    expect(u.lineIndex).toBe(1);
    expect(u.pos[1]).toBeCloseTo(300, 3);
    tap(u, "down", 1.0);
    expect(states(u)).toContain("ESSI_JUMP_DOWN");
    expect(u.lineIndex).toBe(0);
    expect(u.pos[1]).toBeCloseTo(0, 3);
  });

  test("Z combo: taps chain Z1..Z4, holding Z does not; X combo X1..X3", async () => {
    const u = await make();
    run(u, 1.2, ["z"]);
    expect(states(u).filter((s) => s.startsWith("ESSI_COMBO"))).toEqual(["ESSI_COMBO_Z1"]);
    run(u, 1);
    const v = await make();
    for (let k = 0; k < 6; k++) tap(v, "z", 0.25);
    run(v, 1.5);
    expect(states(v).filter((s) => s.startsWith("ESSI_COMBO"))).toEqual(["ESSI_COMBO_Z1", "ESSI_COMBO_Z2", "ESSI_COMBO_Z3", "ESSI_COMBO_Z4"]);
    expect(v.nowState).toBe("ESSI_WAIT");
    // the sounds of the swings
    expect(v.log.filter((l) => l.kind === "sound").length).toBeGreaterThanOrEqual(4);
    const w = await make();
    for (let k = 0; k < 5; k++) tap(w, "x", 0.25); // inside X1's EVENT_PROCESS_TIME window (0 .. 0.367)
    run(w, 1.5);
    const xs = states(w).filter((s) => s.startsWith("ESSI_COMBO"));
    expect(xs.slice(0, 3)).toEqual(["ESSI_COMBO_X1", "ESSI_COMBO_X2", "ESSI_COMBO_X3"]);
  });

  test("dash combo and the dash-jump combo DJ_Z1..Z3", async () => {
    const u = await make();
    dash(u, "right");
    run(u, 0.4, ["right"]);
    tap(u, "z", 0.1);
    tap(u, "z", 0.6);
    run(u, 1);
    expect(states(u)).toContain("ESSI_DASH_COMBO_Z1");
    expect(states(u)).toContain("ESSI_DASH_COMBO_Z2");
    const v = await make([2500, 0, 0]); // clear of the platform
    dash(v, "right");
    run(v, 0.3);
    tap(v, "up", 0.3);
    expect(v.nowState).toBe("ESSI_DASH_JUMP");
    // a tap during Z1 / Z2 queues the next attack (flag 0) for the motion's end
    tap(v, "z", 0.1); tap(v, "z", 0.3); tap(v, "z", 0.3);
    v.release("right");
    run(v, 2);
    const seq = states(v);
    for (const s of ["ESSI_DASH_JUMP_COMBO_Z1", "ESSI_DASH_JUMP_COMBO_Z2", "ESSI_DASH_JUMP_COMBO_Z3", "ESSI_DASH_JUMP_LANDING"]) expect(seq).toContain(s);
    expect(v.footOnLine).toBe(true);
  });

  test("attacks: ATTACK_TIME windows call damageCheck with the state's DAMAGE_DATA; hits count", async () => {
    const m = await modelP;
    const seen: { state: string; react: ReactType }[] = [];
    const u = new UserSim(script, lm, m.clips, {
      pos: [500, 0, 0], lineIndex: 0, moveBone: findMoveBone(m.frames), startState: "ESSI_WAIT",
      hooks: { damageCheck: (us, d) => { seen.push({ state: us.nowState, react: d.reactType }); return []; } },
    });
    tap(u, "z", 0.4);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.state === "ESSI_COMBO_Z1")).toBe(true);
    expect(seen[0]!.react).toBe(script.states.ESSI_COMBO_Z1!.damageData!.reactType);
    expect(userSimStatus(u).state).toBe(u.nowState);
  });

  test("combo: each hit of AttackResult adds a combo with the defender's final damage; 1.3 s without hits ends it", async () => {
    const m = await modelP;
    const u = new UserSim(script, lm, m.clips, {
      pos: [500, 0, 0], lineIndex: 0, moveBone: findMoveBone(m.frames), startState: "ESSI_WAIT", level: 10,
      hooks: { damageCheck: () => [{ target: undefined as never, react: ReactType.SMALL_DAMAGE, impact: [0, 0, 0], guard: false, damage: 2000, baseDamage: 1500 }] },
    });
    tap(u, "z", 0.3);
    const n = u.combo.comboNum;
    expect(n).toBeGreaterThan(0);
    expect(n).toBe(u.hitCount);
    expect(u.combo.events.every((e) => e.kind === "combo")).toBe(true);
    run(u, 1.5);
    expect(u.combo.comboNum).toBe(0);
    expect(u.combo.events.at(-1)!.kind).toBe("end");
    // HP_PERCENT_UP damage adds no combo
    const before = u.combo.events.length;
    u.effectAttackResult({ ...u.damageData, hpPercentUp: 0.1 }, { target: undefined as never, react: ReactType.SMALL_DAMAGE, impact: [0, 0, 0], guard: false, damage: 10, baseDamage: 10 });
    u.effectAttackResult({ ...u.damageData, noDamage: true }, { target: undefined as never, react: ReactType.SMALL_DAMAGE, impact: [0, 0, 0], guard: false, damage: 10, baseDamage: 10 });
    expect(u.combo.events.length).toBe(before);
    u.effectAttackResult(u.damageData, { target: undefined as never, react: ReactType.SMALL_DAMAGE, impact: [0, 0, 0], guard: false, damage: 10, baseDamage: 10 });
    expect(u.combo.comboNum).toBe(1);
  });

  const hitBy = (u: UserSim, react: ReactType, back = { x: 300, y: 1200 }) => {
    const data = { ...script.states.ESSI_COMBO_Z1!.damageData!, reactType: react, backSpeed: back };
    const front: Vec3 = [u.pos[0] + (u.right ? 100 : -100), u.pos[1], u.pos[2]];
    return u.damageReact({ data, attacker: { team: 1, pos: front, right: !u.right, atkPhysic: 2000, atkMagic: 0, level: 10, attackBoxes: () => [] }, impact: u.pos, guard: false });
  };

  test("DamageReact: SMALL / BIG / DOWN / UP / FLY states, back speed, damage formula", async () => {
    const u = await make();
    const before = u.nowHP;
    expect(hitBy(u, ReactType.SMALL_DAMAGE)).toBe(ReactType.SMALL_DAMAGE);
    const d = script.states.ESSI_COMBO_Z1!.damageData!;
    expect(u.nowHP).toBeCloseTo(before - finalDamage({ ...d, reactType: ReactType.SMALL_DAMAGE }, { physic: 2000, magic: 0, level: 10 }, { physic: u.stat.defPhysic, magic: u.stat.defMagic }), 3);
    expect(u.attackerFront).toBe(true);
    expect(u.speed.x).toBe(-300); // knocked away from the attacker in front
    run(u, DT);
    expect(u.nowState).toBe("ESSI_DAMAGE_SMALL_FRONT");
    run(u, 1.5);
    expect(u.nowState).toBe("ESSI_WAIT");
    hitBy(u, ReactType.BIG_DAMAGE);
    run(u, 0.1);
    expect(u.nowState).toBe("ESSI_DAMAGE_BIG_FRONT");
    run(u, 2);
    hitBy(u, ReactType.DOWN);
    run(u, 0.1);
    expect(u.nowState).toBe("ESSI_DAMAGE_DOWN_FRONT");
    expect(u.invincible).toBe(true);
    expect(hitBy(u, ReactType.SMALL_DAMAGE)).toBe(ReactType.NO_DAMAGE); // INVINCIBLE 0/100
    run(u, 4);
    expect(u.nowState).toBe("ESSI_WAIT");
    hitBy(u, ReactType.FLY);
    run(u, 0.1);
    expect(u.footOnLine).toBe(false);
    expect(u.nowState).toMatch(/^ESSI_DAMAGE_AIR_FLY/);
    run(u, 5);
    expect(u.footOnLine).toBe(true);
    // landing from FLY: knocked down, then stand up
    expect(states(u).slice(-3)).toEqual(["ESSI_DAMAGE_DOWN_FRONT", "ESSI_DAMAGE_STANDUP_FRONT", "ESSI_WAIT"]);
    expect(u.hittedCount).toBe(4);
  });

  test("dying and reviving", async () => {
    const u = await make();
    u.nowHP = 1;
    hitBy(u, ReactType.SMALL_DAMAGE);
    expect(u.nowHP).toBe(0);
    expect(u.dead).toBe(true);
    run(u, 0.1);
    expect(u.nowState).toMatch(/^ESSI_DIE_/);
    expect(hitBy(u, ReactType.DOWN)).toBe(ReactType.NO_DAMAGE);
    run(u, 6);
    expect(u.show).toBe(false);
    // dead units ignore input
    tap(u, "z", 0.5);
    expect(states(u).filter((s) => s.startsWith("ESSI_COMBO"))).toEqual([]);
    u.revive();
    run(u, 0.1);
    expect(u.dead).toBe(false);
    expect(u.nowHP).toBe(u.maxHP);
    expect(u.show).toBe(true);
    expect(u.nowState).toBe("ESSI_WAIT");
    tap(u, "z", 0.3);
    expect(u.nowState).toBe("ESSI_COMBO_Z1");
  });

  test("teleport lands on the nearest line", async () => {
    const u = await make();
    u.teleport([1500, 350, 0]);
    run(u, 0.5);
    expect(u.lineIndex).toBe(1);
    expect(u.pos[1]).toBeCloseTo(300, 3);
  });

  test("equipment: ELSWORD_SWORDMAN matches Item.kim (1-6 UT_SKIN, 7 UT_ATTACH_ANIM on Dummy1_Rhand)", () => {
    const kim = new KimFile(assets.read("Item.kim")!);
    for (const e of ELSWORD_SWORDMAN.equip) {
      const t = kim.getItemTemplet(e.id)!;
      expect(t).toBeDefined();
      expect(t.modelName(0).toLowerCase()).toBe(e.model.toLowerCase());
      expect(t.unitType).toBe(1); // UT_ELSWORD
      if (e.attach) {
        expect(t.useType).toBe(UseType.ATTACH_ANIM);
        expect(t.attachFrameName(0)).toBe(e.attach);
      } else expect(t.useType).toBe(UseType.SKIN);
      expect(assets.read(e.model)).toBeDefined();
    }
  });

  test("boxes: the class motion lacks the box meshes; Motion_Elsword.x's are remapped by frame name; the sword's ATTACK_LINE follows the hand", async () => {
    const m = await modelP;
    const own = modelCollisionTemplates(m);
    const boxModel = await loadModel(assets.read(ELSWORD_SWORDMAN.boxes!)!);
    const alt = modelCollisionTemplates(boxModel);
    expect(own.length).toBe(0);
    const got = remapTemplates(own, m, alt, boxModel);
    expect(got.map((t) => `${t.attack ? "A" : "C"}:${t.name}`).sort()).toEqual(["A:Lfoot", "A:Rfoot", "C:Face", "C:Lowbody", "C:Upbody"]);
    for (const t of got) expect(m.frames[t.frame]!.name).toBe(boxModel.frames[alt.find((a) => a.name === t.name)!.frame]!.name);
    // the weapon: one ATTACK_LINE (Sword), placed at Dummy1_Rhand by itemWorld
    const weapon = await loadModel(assets.read("Mesh_Elsword_Basic_Weapon.X")!);
    const wt = modelCollisionTemplates(weapon);
    expect(wt.map((t) => [t.attack, t.shape, t.name])).toEqual([[true, "line", "Sword"]]);
    const clip = m.clips.find((c) => c.name === "Wait")!;
    const ownerWorld = combine(m, sampleLocal(m, clip, 0));
    const ww = itemWorld({ model: weapon, g: undefined as never, attach: { frame: "Dummy1_Rhand" }, clip: weapon.clips[0] }, m, ownerWorld)!;
    expect(ww).toBeDefined();
    const hand = m.frames.findIndex((f) => f.name === "Dummy1_Rhand");
    const start = wt[0]!.frame * 16;
    const dist = Math.hypot(ww[start + 12]! - ownerWorld[hand * 16 + 12]!, ww[start + 13]! - ownerWorld[hand * 16 + 13]!, ww[start + 14]! - ownerWorld[hand * 16 + 14]!);
    expect(dist).toBeLessThan(150); // the blade's start sits near the hand
  });
  // --- skills (engine/skills.ts, CX2GUUser::SpecialAttack) ---
  const skillData = skillDataForClass(loadSkillData(createClientLua(assets, { record: true }).host), UC_ELSWORD_SWORDMAN, [1204]);
  type Rec = { sets: { name: string; custom: boolean; powerRate?: number }[]; stopped: unknown[]; particles: string[]; meshes: string[]; stops: [number, number][] };
  const makeSkilled = async (slots: (number | undefined)[], mp = 300, pos: Vec3 = [2500, 0, 0]) => {
    const m = await modelP;
    const rec: Rec = { sets: [], stopped: [], particles: [], meshes: [], stops: [] };
    let n = 0;
    const u = new UserSim(script, lm, m.clips, {
      pos, lineIndex: 0, moveBone: findMoveBone(m.frames), startState: "ESSI_WAIT", mp, skills: { tables: skillData, slots },
      hooks: {
        playEffectSet: (_u, name, o) => { rec.sets.push({ name, custom: !!o.custom, powerRate: o.powerRate }); return { id: ++n, name }; },
        stopEffectSet: (h) => rec.stopped.push(h),
        createParticle: (_u, name) => { rec.particles.push(name); return {}; },
        createXMesh: (_u, name) => { rec.meshes.push(name); return {}; },
        stopOtherUnit: (_u, t, r) => rec.stops.push([t, r]),
      },
    });
    u.step(DT);
    return { u, rec };
  };

  test("skills: Elsword's templets (ID, MP, cool time, use condition, power rate)", () => {
    const t = (id: number) => skillData.templets[id]!;
    expect([1000, 1001, 1200, 1201, 1204, 1206].map((id) => [id, skillMP(t(id), 1), skillCoolTime(t(id), 1)])).toEqual([
      [1000, 150, 8], [1001, 150, 8], [1200, 100, 7], [1201, 100, 7], [1204, 30, 6], [1206, 50, 6],
    ]);
    for (const id of [1000, 1001, 1200, 1201, 1204, 1206]) expect(checkSkillUseCondition(SkillUseType.ASUT_GROUND, t(id))).toBe(true);
    expect(checkSkillUseCondition(SkillUseType.ASUT_AIR, t(1200))).toBe(false);
    expect(skillAbility(t(1204), "SA_FORCE_DOWN_ABS", 1)).toBe(10);
    expect(skillPowerRate(skillData, t(1200), 1)).toBe(1);
    expect(skillPowerRate(skillData, t(1200), 5)).toBeCloseTo(1.09);
    for (const id of Object.values(ELSWORD_SKILL_STATES)) expect(script.states[id]).toBeDefined();
  });

  test("SpecialAttack: A uses slot 0 — MP and cool time, STOP_OTHER_UNIT, the state's effect set; again on cool time / without MP fails", async () => {
    const { u, rec } = await makeSkilled([1200, 1001, 1206, 1000]);
    tap(u, "a", 0.05);
    expect(u.nowState).toBe("ESSI_SI1_ES_MEGA_SLASH");
    expect(u.nowMP).toBe(200);
    expect(u.slots[0]!.coolTimeLeft).toBeGreaterThan(6.9);
    expect(u.nowSkill).toBe(1200);
    expect(u.invincible).toBe(true);
    run(u, 0.2);
    // STOP_OTHER_UNIT { 0.08, 0.6 }: StopOtherUnit( 0.3, 800 ) then ( 0.6, 700 )
    expect(rec.stops.map(([t, r]) => [Math.round(t * 100) / 100, r])).toEqual([[0.3, 800], [0.6, 700]]);
    expect(rec.sets.map((x) => x.name)).toEqual(["EffectSet_ELSWORD_MEGA_SLASH"]);
    run(u, 2.5);
    expect(u.nowState).toBe("ESSI_WAIT");
    expect(u.pos[0]).toBeGreaterThan(2800); // the dash at 0.5 s
    tap(u, "a", 0.05);
    expect(u.nowState).toBe("ESSI_WAIT");
    expect(u.lastSkillFail?.reason).toBe("cool");
    expect(u.coolTimeRate(0)).toBeGreaterThan(0.5);
    // MP 150 - 150 = 0 after S: C (150) fails on MP
    tap(u, "s", 2.5);
    expect(u.nowMP).toBeLessThan(150);
    tap(u, "c", 0.05);
    expect(u.lastSkillFail?.reason).toBe("mp");
    expect(u.nowState).not.toBe("ESSI_SI2_ES_FATAL_FURY");
    // an empty slot does nothing
    const e = await makeSkilled([undefined]);
    tap(e.u, "a", 0.1);
    expect(e.u.nowState).toBe("ESSI_WAIT");
  });

  test("skill cool times tick down; ground skills fail in the air (ASUT_GROUND)", async () => {
    const { u } = await makeSkilled([1204]);
    tap(u, "a", 0.05);
    expect(u.nowState).toBe("ESSI_SI_A_ES_KICK");
    run(u, 6.1);
    expect(u.slots[0]!.coolTimeLeft).toBe(0);
    tap(u, "up", 0.15);
    expect(u.nowState).toBe("ESSI_JUMP_UP");
    tap(u, "a");
    expect(u.lastSkillFail?.reason).toBe("condition");
    expect(u.nowMP).toBe(270);
  });

  test("SKILL_CANCEL_AFTER: COMBO_Z1 goes into a skill after 0.01 s", async () => {
    const { u } = await makeSkilled([1201]);
    tap(u, "z", 0.1);
    expect(u.nowState).toBe("ESSI_COMBO_Z1");
    tap(u, "a", 0.05);
    expect(u.nowState).toBe("ESSI_SI1_ES_ASSAULT_SLASH");
  });

  test("KICK: SA_FORCE_DOWN_ABS -> m_DamageData.fForceDownValue; FLAME_GEYSER: the custom-position set + shock wave; SWORD_WAVE: EFFECT_SET_LIST_EX", async () => {
    const k = await makeSkilled([1204]);
    tap(k.u, "a", 0.05);
    expect(k.u.damageData.forceDown).toBe(-10);
    const f = await makeSkilled([undefined, 1001]);
    tap(f.u, "s", 1.0);
    expect(f.u.nowState).toBe("ESSI_SI2_ES_FLAME_GEYSER");
    expect(f.rec.sets).toEqual([{ name: "EffectSet_ELSWORD_FLAME_GEYSER", custom: true, powerRate: 1 }]);
    expect(f.rec.particles).toEqual(["GroundShockWaveBlue", "ImpactTickBlue"]);
    const w = await makeSkilled([undefined, undefined, 1206]);
    tap(w.u, "d", 0.2);
    expect(w.u.nowState).toBe("ESSI_A_ES_SWORD_WAVE");
    expect(w.rec.sets.map((x) => x.name)).toEqual(["Effectset_A_ES_SWORD_WAVE_RE"]);
    run(w.u, 0.4);
    expect(w.rec.sets.map((x) => x.name)).toEqual(["Effectset_A_ES_SWORD_WAVE_RE", "Effectset_A_ES_SWORD_WAVE_RE_DAMAGE"]);
    const c = await makeSkilled([undefined, undefined, undefined, 1000]);
    tap(c.u, "c", 4.5);
    expect(c.rec.particles.filter((n) => n === "FatalFury02").length).toBe(3);
    expect(c.rec.meshes).toEqual(["FatalFury01"]);
    expect(c.u.nowState).toBe("ESSI_WAIT");
  });

  test("effect hits: MP per hit (HIT_ADD_MP x 0.8 in a dungeon, once a frame) and the hit stop go to the user", async () => {
    const { u } = await makeSkilled([], 100);
    const d = { ...u.damageData, hitAddMP: 5, stopTimeAtt: 0.05 };
    const hit = { target: undefined as never, react: ReactType.SMALL_DAMAGE, impact: [0, 0, 0] as [number, number, number], guard: false, damage: 0, baseDamage: 0 };
    u.effectAttackResult(d, hit);
    expect(u.nowMP).toBeCloseTo(104);
    // m_bUpMPThisFrame: a second hit in the same frame adds no MP
    u.effectAttackResult(d, hit);
    expect(u.nowMP).toBeCloseTo(104);
    expect(u.stopTime).toBeCloseTo(0.05);
    expect(u.hitCount).toBe(2);
  });
  // --- hyper mode (覺醒): soul orbs, ESSI_HYPER_MODE, the hyper buff, the _HYPER skills ---
  const buffData = buffDataFor(loadBuffData(createClientLua(assets, { record: false }).host), [BFI_HYPER_MODE]);
  const makeHyper = async (orbs: number, slots: (number | undefined)[] = [1200, 1001, 1206, 1000]) => {
    const m = await modelP;
    const rec = { colors: [] as number[], fades: [] as number[], shakes: [] as [number, number][], particles: [] as string[], destroyed: 0, sets: [] as { name: string; hyper: boolean }[] };
    const u = new UserSim(script, lm, m.clips, {
      pos: [2500, 0, 0], lineIndex: 0, moveBone: findMoveBone(m.frames), startState: "ESSI_WAIT", mp: 300,
      skills: { tables: skillData, slots }, buffs: buffData, hyperModeCount: orbs,
      hooks: {
        setWorldColor: (c) => rec.colors.push(c),
        fadeWorldColorToOrigin: (t) => rec.fades.push(t),
        upDownCrashCamera: (g, t) => rec.shakes.push([g, t]),
        createParticle: (_u, name) => { rec.particles.push(name); return { name }; },
        destroyParticle: () => { rec.destroyed++; },
        playEffectSet: (_u, name, o) => { rec.sets.push({ name, hyper: o.hyper }); return {}; },
      },
    });
    u.step(DT);
    return { u, rec };
  };

  test("FlushSoul: 100 soul makes an orb (at most 3, Dama.ogg); attacks and hits gain soul", async () => {
    const { u } = await makeHyper(0);
    u.upNowSoul(250);
    expect(u.nowSoul).toBe(100); // UpNowSoul clamps to the gage
    u.step(DT);
    expect([u.hyperModeCount, u.nowSoul]).toEqual([1, 0]);
    expect(u.log.filter((l) => l.kind === "sound" && l.text === "Dama.ogg").length).toBe(1);
    for (let k = 0; k < 4; k++) { u.upNowSoul(100); u.step(DT); }
    expect(u.hyperModeCount).toBe(3);
    expect(u.log.filter((l) => l.kind === "sound" && l.text === "Dama.ogg").length).toBe(3);
  });

  test("Left Ctrl with orbs: ESSI_HYPER_MODE, the dark world colour, the shock at 0.83 s, the buff: FDM 1.2 for 30 s x orbs, the boost trails", async () => {
    const none = await makeHyper(0);
    tap(none.u, "ctrl", 0.1);
    expect(none.u.nowState).toBe("ESSI_WAIT");
    const { u, rec } = await makeHyper(2);
    tap(u, "ctrl", 0.05);
    expect(u.nowState).toBe("ESSI_HYPER_MODE");
    expect(u.invincible).toBe(true);
    expect(u.hyperModeCount).toBe(0);
    expect(rec.colors.every((c) => c === 0xff222222)).toBe(true);
    run(u, 0.9);
    expect(rec.particles).toEqual(expect.arrayContaining(["HyperModeChangeCenter", "HyperModeChangeLine", "GroundShockWave", "WhiteShockWave", "ImpactTick", "HyperBoostRight", "HyperBoostLeft"]));
    expect(rec.shakes).toEqual([[30, 0.4]]);
    expect(u.buffs.find(BTI_HYPER_MODE)).toBeDefined();
    expect(u.remainHyperModeTime).toBeGreaterThan(59);
    expect(u.combat.finalDamageMultiplier(true)).toBeCloseTo(1.2);
    expect(u.buffs.renderParam?.cartoonTexType).toBe(1);
    run(u, 1.5);
    expect(u.nowState).toBe("ESSI_WAIT");
    expect(rec.fades.length).toBeGreaterThan(0); // CommonStateEnd: FadeWorldColor( origin, 1 )
    // no second awakening while it runs
    u.hyperModeCount = 1;
    tap(u, "ctrl", 0.1);
    expect(u.nowState).toBe("ESSI_WAIT");
    // the time runs out: the buff, FDM and the trails go
    run(u, 60);
    expect(u.remainHyperModeTime).toBe(0);
    expect(u.buffs.buffs.length).toBe(0);
    expect(u.combat.finalDamageMultiplier(true)).toBe(1);
    expect(rec.destroyed).toBe(4);
  });

  test("skills in hyper mode: the _HYPER states, hyper effect sets and the red world colour; FLAME_GEYSER's red particles", async () => {
    const { u, rec } = await makeHyper(1);
    tap(u, "ctrl", 2.5);
    expect(u.remainHyperModeTime).toBeGreaterThan(0);
    rec.colors.length = 0;
    tap(u, "a", 0.2);
    expect(u.nowState).toBe("ESSI_SI1_ES_MEGA_SLASH_HYPER");
    expect(u.nowSkill).toBe(1200);
    expect(rec.sets.at(-1)).toEqual({ name: "EffectSet_ELSWORD_MEGA_SLASH", hyper: true });
    expect(rec.colors.length).toBeGreaterThan(0);
    expect(rec.colors.every((c) => c === 0xffff0000)).toBe(true);
    expect(u.damageData.reactType).toBeDefined();
    run(u, 2.5);
    rec.particles.length = 0;
    tap(u, "s", 1.0);
    expect(u.nowState).toBe("ESSI_SI2_ES_FLAME_GEYSER_HYPER");
    expect(rec.particles).toEqual(expect.arrayContaining(["GroundShockWaveRed", "ImpactTickRed"]));
    // without hyper time: the normal state
    const n = await makeHyper(0);
    tap(n.u, "a", 0.2);
    expect(n.u.nowState).toBe("ESSI_SI1_ES_MEGA_SLASH");
    expect(n.rec.sets.at(-1)?.hyper).toBe(false);
  });

  // --- the way of the sword (劍之道, ELSWORD_WAY_OF_SWORD) ---
  const wos = loadWayOfSword(createClientLua(assets, { record: false }).host)!;
  // SEPARATION_MOTION: Motion_Elsword.x's sets (Wait_W0 / Wait_W1) mixed into the class motion
  const mixedP = (async () => {
    const m = await loadModel(assets.read(ELSWORD_SWORDMAN.motion)!);
    mixClips(m, await loadModel(assets.read(ELSWORD_SWORDMAN.gameMotion!)!));
    return m;
  })();
  const makeWos = async (point: number, slots: (number | undefined)[] = [1200, 1001, 1206, 1000]) => {
    const m = await mixedP;
    const rec = {
      colors: [] as number[], fades: [] as number[], shakes: [] as [number, number][], particles: [] as string[], sounds: [] as string[],
      sets: [] as string[], stopped: [] as unknown[], damage: [] as { name: string; pos: Vec3 }[],
    };
    let n = 0;
    const u = new UserSim(script, lm, m.clips, {
      pos: [2500, 0, 0], lineIndex: 0, moveBone: findMoveBone(m.frames), startState: "ESSI_WAIT", mp: 300,
      skills: { tables: skillData, slots }, wayOfSword: wos, wayOfSwordPoint: point,
      hooks: {
        setWorldColor: (c) => rec.colors.push(c),
        fadeWorldColorToOrigin: (t) => rec.fades.push(t),
        upDownCrashCamera: (g, t) => rec.shakes.push([g, t]),
        createParticle: (_u, name) => { rec.particles.push(name); return {}; },
        playSound: (x) => rec.sounds.push(x.name),
        playEffectSet: (_u, name) => { rec.sets.push(name); return { id: ++n, name }; },
        stopEffectSet: (h) => rec.stopped.push(h),
        createDamageEffect: (_u, name, _pr, pos) => { rec.damage.push({ name, pos }); return {}; },
      },
    });
    u.step(DT);
    return { u, rec };
  };
  const hitWos = (u: UserSim, react = ReactType.SMALL_DAMAGE) => {
    const data = { ...script.states.ESSI_COMBO_Z1!.damageData!, reactType: react };
    const front: Vec3 = [u.pos[0] + (u.right ? 100 : -100), u.pos[1], u.pos[2]];
    return u.damageReact({ data, attacker: { team: 1, pos: front, right: !u.right, atkPhysic: 2000, atkMagic: 0, level: 10, attackBoxes: () => [] }, impact: u.pos, guard: false });
  };

  test("WayOfSword.lua: the WAY_OF_SWORD constants over OpenWayOfSwordScript's defaults; the damage data / skills carry their types", () => {
    expect(wos.SkillTypeConst_VigorCommand).toBe(96);
    expect(wos.SkillTypeConst_DestActive).toBe(72);
    expect(wos.SkillTypeConst_DamageReact).toBe(36);
    expect(wos.StateConst_VigorSkill_CenterState).toBe(-3);
    expect(wos.StateConst_DestSkill_CenterState).toBeCloseTo(3.9);
    expect(wos.StateConst_DamageReact_InVigorState).toBe(-2);
    expect([wos.Const_VigorStateThreshold, wos.Const_DestStateThreshold, wos.Const_DestRageWSPGain]).toEqual([4800, -4800, 1500]);
    expect(WAY_OF_SWORD_DEFAULTS.SkillTypeConst_VigorCommand).toBe(-96);
    // DAMAGE_DATA's WAY_OF_SWORD_TYPE: Z vigor commands, X destruction commands, the skills' types
    expect(script.states.ESSI_COMBO_Z1!.damageData!.wayOfSwordType).toBe(WayOfSwordType.VIGOR_NORMAL);
    expect(script.states.ESSI_COMBO_X1!.damageData!.wayOfSwordType).toBe(WayOfSwordType.DESTRUCTION_NORMAL);
    expect(script.states.ESSI_SI1_ES_MEGA_SLASH!.damageData!.wayOfSwordType).toBe(WayOfSwordType.DESTRUCTION_SPECIAL);
    expect(script.states.ESSI_SI_A_ES_KICK!.damageData!.wayOfSwordType).toBe(WayOfSwordType.VIGOR_ACTIVE);
    expect(skillData.templets[1206]!.wosType).toBe(2);
    expect(skillData.templets[1200]!.wosType).toBe(1);
    expect(script.states.ESSI_SWORD_WAIT).toBeDefined();
    expect(script.states.ESSI_DESTRUCTION_RAGE!.animName).toBe("BoostPowerEnd");
  });

  test("CalcWayOfSwordPoint / OnDamageReact, the vigor MP rates, GetFinalDamage_WayOfSword, the point -> state", () => {
    const S = WayOfSwordState, T = WayOfSwordType;
    expect(calcWayOfSwordPoint(wos, T.VIGOR_NORMAL, 1, S.CENTER)).toBeCloseTo(-288); // Z1: 96 x -3
    expect(calcWayOfSwordPoint(wos, T.DESTRUCTION_NORMAL, 1.6, S.CENTER)).toBeCloseTo(96 * 3.9 * 1.6, 3); // X1
    expect(calcWayOfSwordPoint(wos, T.DESTRUCTION_SPECIAL, 2, S.TOWARD_DESTRUCTION)).toBeCloseTo(42 * 0.13 * 2, 3);
    expect(calcWayOfSwordPoint(wos, T.NONE, 5, S.CENTER)).toBe(0);
    expect(calcWayOfSwordPoint(wos, T.DESTRUCTION_NORMAL, 1, S.VIGOR)).toBe(0);
    expect(calcWayOfSwordPointOnDamageReact(wos, S.TOWARD_VIGOR)).toBe(36);
    expect(calcWayOfSwordPointOnDamageReact(wos, S.TOWARD_DESTRUCTION)).toBe(-36);
    expect(calcWayOfSwordPointOnDamageReact(wos, S.VIGOR)).toBe(-72);
    expect([calcVigorMpUpOnAttack(T.VIGOR_NORMAL, S.VIGOR), calcVigorMpUpOnAttack(T.VIGOR_ACTIVE, S.VIGOR), calcVigorMpUpOnAttack(T.VIGOR_NORMAL, S.TOWARD_VIGOR)]).toEqual([3, 4, 1]);
    expect([calcVigorMpUpOnDamageReact(S.VIGOR), calcVigorMpUpOnDamageReact(S.CENTER)]).toEqual([2, 1]);
    expect([finalDamageWayOfSword(T.DESTRUCTION_NORMAL, S.DESTRUCTION), finalDamageWayOfSword(T.DESTRUCTION_ACTIVE, S.DESTRUCTION), finalDamageWayOfSword(T.DESTRUCTION_NORMAL, S.TOWARD_DESTRUCTION), finalDamageWayOfSword(T.VIGOR_NORMAL, S.DESTRUCTION)]).toEqual([2, 1.5, 1, 1]);
    expect([4800, 5000, 1, 0, -1, -4800].map((p) => wayOfSwordStateOf(wos, p))).toEqual([S.VIGOR, S.VIGOR, S.TOWARD_VIGOR, S.CENTER, S.TOWARD_DESTRUCTION, S.DESTRUCTION]);
    // finalDamage: x2 for a destruction command in destruction, 100 % reduction -> 0
    const d = { ...script.states.ESSI_COMBO_X1!.damageData! };
    const base = finalDamage(d, { physic: 1000, magic: 0, level: 10 }, { physic: 100, magic: 100 });
    expect(finalDamage(d, { physic: 1000, magic: 0, level: 10, wayOfSword: (t) => finalDamageWayOfSword(t, S.DESTRUCTION) }, { physic: 100, magic: 100 })).toBeCloseTo(base * 2, 3);
    expect(finalDamage(d, { physic: 1000, magic: 0, level: 10 }, { physic: 100, magic: 100, damageReducePercent: 100 })).toBe(0);
    expect(wayOfSwordGauge(4800, 4800, 4)).toBe("破□□□□◆■■■■活");
    expect(wayOfSwordGauge(-2400, 4800, 4)).toBe("破□□■■◆□□□□活");
  });

  test("attacks: the WSP once a frame (CalcWayOfSwordPoint with DAMAGE's rates), clamped; X fills vigor, Z destruction (WayOfSword.lua)", async () => {
    const { u } = await makeWos(0);
    let hits = 0;
    u.hooks.damageCheck = () => { hits++; return [{ target: undefined as never, react: ReactType.SMALL_DAMAGE, impact: [0, 0, 0], guard: false, damage: 100, baseDamage: 100 }]; };
    tap(u, "x", 0.6);
    expect(hits).toBeGreaterThan(0);
    // X1 (DESTRUCTION_NORMAL, PHYSIC 1.6) from the centre: 96 x 3.9 x 1.6, then toward vigor 96 x 1.3 x 1.6 a frame
    expect(u.wayOfSwordPoint).toBeGreaterThan(599);
    expect(u.wayOfSwordState).toBe(WayOfSwordState.TOWARD_VIGOR);
    const z = await makeWos(0);
    z.u.hooks.damageCheck = () => [{ target: undefined as never, react: ReactType.SMALL_DAMAGE, impact: [0, 0, 0], guard: false, damage: 100, baseDamage: 100 }];
    tap(z.u, "z", 0.3);
    expect(z.u.wayOfSwordPoint).toBeLessThan(-287);
    expect(z.u.wayOfSwordState).toBe(WayOfSwordState.TOWARD_DESTRUCTION);
    z.u.setWayOfSwordPoint(-99999);
    expect(z.u.wayOfSwordPoint).toBe(-4800);
  });

  test("vigor: Start_SwordmanVigor (EffectSet_VigorStart, 0xff222255 fading 4 s, the voice), ESSI_SWORD_WAIT with Wait_W0, CTT_SKYBLUE; MP x3 / x0.7; leaving it ends it", async () => {
    const { u, rec } = await makeWos(4800);
    expect(u.wayOfSwordState).toBe(WayOfSwordState.VIGOR);
    expect(rec.sets).toContain("EffectSet_VigorStart");
    expect(rec.colors).toContain(0xff222255);
    expect(rec.fades).toContain(4);
    expect(rec.sounds).toContain("elsword_vitality_use_VOX.ogg");
    expect(u.wayOfSwordCartoonTexType).toBe(CTT_SKYBLUE);
    run(u, 0.2);
    expect(u.nowState).toBe("ESSI_SWORD_WAIT");
    expect(u.anim.clip?.name).toBe("Wait_W0");
    // vigor skills cost 70 % (SWORD_WAVE 1206: m_iWOSType 2), others the full MP
    const mp = u.nowMP;
    tap(u, "d", 0.1);
    expect(u.nowState).toBe("ESSI_A_ES_SWORD_WAVE");
    expect(mp - u.nowMP).toBeCloseTo(skillData.templets[1206]!.mp[0]! * 0.7, 3);
    run(u, 2);
    // the vigor MP rate on an attack: HIT_ADD_MP x 0.8 x 3 for a vigor command
    const mp2 = u.nowMP;
    u.effectAttackResult({ ...script.states.ESSI_COMBO_Z1!.damageData!, hitAddMP: 5 }, { target: undefined as never, react: ReactType.SMALL_DAMAGE, impact: [0, 0, 0], guard: false, damage: 0, baseDamage: 0 });
    expect(u.nowMP - mp2).toBeCloseTo(Math.min(300 - mp2, 12), 3);
    // WayOfSwordStateChange keeps vigor while the point stays above 0 (TOWARD_VIGOR excludes WSS_VIGOR)
    rec.sets.length = 0;
    u.setWayOfSwordPoint(10);
    run(u, 0.2);
    expect(u.wayOfSwordState).toBe(WayOfSwordState.VIGOR);
    expect(rec.sets).toEqual([]);
    // at 0 or below: End_SwordmanVigor, back to USI_WAIT
    u.setWayOfSwordPoint(-10);
    run(u, 0.2);
    expect(u.wayOfSwordState).toBe(WayOfSwordState.TOWARD_DESTRUCTION);
    expect(rec.sets).toContain("EffectSet_VigorEnd");
    expect(rec.stopped).toContainEqual(expect.objectContaining({ name: "EffectSet_VigorStart" }));
    expect(rec.sounds).toContain("elsword_vitality_end.ogg");
    expect(u.nowState).toBe("ESSI_WAIT");
    expect(u.wayOfSwordCartoonTexType).toBe(0);
  });

  test("destruction: Start_SwordmanDestruction, Wait_W1, CTT_SCARLET, X damage x2; a hit is a destruction rage (no damage, +1500, 6 s super armor, ANGRY_WIND)", async () => {
    const { u, rec } = await makeWos(-4800);
    expect(u.wayOfSwordState).toBe(WayOfSwordState.DESTRUCTION);
    expect(rec.sets).toContain("EffectSet_DestructionStart");
    expect(rec.colors).toContain(0xff552222);
    expect(rec.sounds).toContain("elsword_demolition_use_VOX.ogg");
    expect(u.wayOfSwordCartoonTexType).toBe(CTT_SCARLET);
    expect(u.finalDamageWayOfSword(WayOfSwordType.DESTRUCTION_NORMAL)).toBe(2);
    run(u, 0.2);
    expect(u.anim.clip?.name).toBe("Wait_W1");
    const hp = u.nowHP;
    hitWos(u);
    expect(u.nowHP).toBe(hp);
    expect(u.wayOfSwordPoint).toBe(-4800 + 1500);
    expect(u.destructionRageTime).toBe(6);
    expect(u.isSuperArmor()).toBe(true);
    expect(rec.particles).toEqual(expect.arrayContaining(["MonsterAngryWind", "Counter_Particle01"]));
    expect(rec.damage.map((d) => d.name)).toEqual(["ELSWORD_ANGRY_WIND"]);
    expect(rec.damage[0]!.pos[1]).toBeCloseTo(u.pos[1] + 80);
    expect(rec.shakes).toContainEqual([30, 0.4]);
    u.step(DT);
    expect(u.nowState).toBe("ESSI_DESTRUCTION_RAGE");
    // -3300: destruction lasts until the point reaches 0 (TOWARD_DESTRUCTION excludes WSS_DESTRUCTION)
    expect(u.wayOfSwordState).toBe(WayOfSwordState.DESTRUCTION);
    expect(rec.sets).not.toContain("EffectSet_DestructionEnd");
    // the rage time keeps the super armor: a hit now takes damage but no react
    run(u, 1);
    expect(u.isSuperArmor()).toBe(true);
    const hp2 = u.nowHP;
    hitWos(u);
    expect(u.nowHP).toBeLessThan(hp2);
    run(u, 4);
    expect(u.nowState).toBe("ESSI_SWORD_WAIT");
    run(u, 1.2);
    expect(u.destructionRageTime).toBe(0);
    expect(u.isSuperArmor()).toBe(false);
  });

  test("MixAnim: m_GameMotion0's sets the class motion lacks, on its frames by name", async () => {
    const m = await mixedP;
    const own = await modelP;
    expect(own.clips.some((c) => c.name === "Wait_W0")).toBe(false);
    const w0 = m.clips.find((c) => c.name === "Wait_W0")!;
    expect(w0.tracks.length).toBeGreaterThan(10);
    expect(w0.tracks.every((t) => t.frame >= 0 && t.frame < m.frames.length)).toBe(true);
    // the class motion's own Wait stays first
    expect(m.clips.filter((c) => c.name === "Wait").length).toBe(1);
    expect(m.clips.find((c) => c.name === "Wait")).toBe(m.clips[own.clips.findIndex((c) => c.name === "Wait")]);
  });

  test("dying in vigor ends it; wayOfSword: false turns the gauge off", async () => {
    const { u, rec } = await makeWos(4800);
    u.nowHP = 1;
    hitWos(u, ReactType.DOWN);
    run(u, 0.1);
    expect(u.nowState === "ESSI_DIE_FRONT" || u.nowState === "ESSI_DIE_BACK").toBe(true);
    expect(rec.sets).toContain("EffectSet_VigorEnd");
    const m = await modelP;
    const off = new UserSim(script, lm, m.clips, { pos: [2500, 0, 0], lineIndex: 0, startState: "ESSI_WAIT", wayOfSword: false, wayOfSwordPoint: 4800 });
    off.step(DT);
    expect(off.wayOfSword).toBeUndefined();
    expect(off.wayOfSwordState).toBe(WayOfSwordState.CENTER);
    expect(off.finalDamageWayOfSword(WayOfSwordType.DESTRUCTION_NORMAL)).toBe(1);
  });
});
