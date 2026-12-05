import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { DungeonManager, placeNPC } from "../../src/shared/engine/dungeon.ts";
import { KLuaManager } from "../../src/shared/engine/kluamanager.ts";
import type { Vec3 } from "../../src/shared/engine/linemap.ts";
import {
  CollisionSet, collisionDataCheck, damageCheck, defaultDamageData, finalDamage, HIT_PARTICLES, HitUnitList, lineToSphere, modelCollisionTemplates,
  npcImpactParticles, npcLevelStat, ReactType, readDamageData, sphereToSphere, STANDIN_COMBO, userImpactParticles,
  type CollisionData, type HitAttacker, type HitTarget,
} from "../../src/shared/engine/npchit.ts";
import { findMoveBone, NPCSim } from "../../src/shared/engine/npcsim.ts";
import { GUSI_DIE, readNPCScript, type NPCScript } from "../../src/shared/engine/npcstates.ts";
import { loadParticleSystems } from "../../src/shared/engine/particles.ts";
import { msvcRand } from "../../src/shared/engine/particlesim.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { UnitManager } from "../../src/shared/engine/unitmanager.ts";
import { WorldManager } from "../../src/shared/engine/world.ts";
import { combine, loadModel, sampleLocal } from "../../src/shared/render/model.ts";
import { LineBatch } from "../../src/shared/render/debuglines.ts";

const sphere = (p: Vec3, r: number, extra: Partial<CollisionData> = {}): CollisionData => ({ shape: "sphere", guard: false, name: "", enable: true, radius: r, start: p, ...extra });
const line = (a: Vec3, b: Vec3, r: number): CollisionData => ({ shape: "line", guard: false, name: "", enable: true, radius: r, start: a, end: b });

describe("KTDXCollision (npchit.ts)", () => {
  test("SphereToSphere: d < r1 + r2, the point halfway", () => {
    expect(sphereToSphere([0, 0, 0], 10, [15, 0, 0], 6)).toEqual([7.5, 0, 0]);
    expect(sphereToSphere([0, 0, 0], 10, [16, 0, 0], 6)).toBeUndefined();
  });
  test("LineToSphere: projection of the centre, behind the start misses", () => {
    expect(lineToSphere([0, 0, 0], [100, 0, 0], 5, [50, 20, 0], 20)).toEqual([50, 0, 0]);
    expect(lineToSphere([0, 0, 0], [100, 0, 0], 5, [50, 30, 0], 20)).toBeUndefined();
    expect(lineToSphere([0, 0, 0], [100, 0, 0], 5, [-10, 0, 0], 20)).toBeUndefined();
    expect(lineToSphere([0, 0, 0], [100, 0, 0], 0, [200, 0, 0], 20)).toBeUndefined();
  });
  test("CollisionDataCheck: disabled boxes, guard priority, line-line", () => {
    const att = [sphere([0, 0, 0], 10)];
    expect(collisionDataCheck(att, [sphere([15, 0, 0], 10)])).toEqual({ guard: false, impact: [7.5, 0, 0] });
    expect(collisionDataCheck([sphere([0, 0, 0], 10, { enable: false })], [sphere([15, 0, 0], 10)])).toBeUndefined();
    // the guard box is touched first: the hit counts with the guard's point
    const def = [sphere([10, 0, 0], 10, { guard: true }), sphere([14, 0, 0], 10)];
    expect(collisionDataCheck(att, def)).toEqual({ guard: true, impact: [5, 0, 0] });
    // only the guard: CT_GUARD
    expect(collisionDataCheck(att, [sphere([10, 0, 0], 10, { guard: true }), sphere([100, 0, 0], 10)])?.guard).toBe(true);
    expect(collisionDataCheck([line([0, -50, 0], [0, 50, 0], 5)], [line([-50, 0, 3], [50, 0, 3], 5)])?.guard).toBe(false);
  });
  test("HitUnitList decay and DamageCheck filters", () => {
    const hl = new HitUnitList();
    const mk = (team: number, x: number): HitTarget & { reacts: number } => ({
      team, dead: false, pos: [x, 0, 0], reacts: 0,
      collisionBoxes() { return [sphere([x, 50, 0], 30)]; },
      damageReact(h) { this.reacts++; return h.data.reactType; },
    });
    const a = mk(0, 40), b = mk(1, 40), c = mk(1, 500);
    const atk: HitAttacker = { team: 0, pos: [0, 0, 0], right: true, atkPhysic: 100, atkMagic: 0, level: 1, attackBoxes: () => [sphere([20, 50, 0], 30)] };
    const d = { ...defaultDamageData(), reactType: ReactType.SMALL_DAMAGE, hitGap: 0.1, reAttack: true };
    expect(damageCheck(atk, d, hl, [a, b, c]).map((h) => h.target)).toEqual([b]);
    expect(damageCheck(atk, d, hl, [a, b, c])).toEqual([]); // already in the hit list
    hl.decay(0.05);
    expect(hl.has(b)).toBe(true);
    hl.decay(0.05);
    expect(hl.has(b)).toBe(false);
    expect(damageCheck(atk, { ...d, attackAllTeam: true }, hl, [a, b])).toHaveLength(2);
  });
  test("GetFinalDamage main term and SetHardLevel", () => {
    const d = { ...defaultDamageData(), damage: { physic: 1.2, magic: 0 } };
    expect(finalDamage(d, { physic: 1000, magic: 0, level: 10 }, { physic: 218, magic: 0 })).toBeCloseTo(1200 * (1 - 218 / 968), 6);
    expect(finalDamage(d, { physic: 1000, magic: 0, level: 1 }, { physic: 9999, magic: 0 })).toBe(0);
    const s = npcLevelStat({ maxHP: 2160, atkPhysic: 448, atkMagic: 448, defPhysic: 88, defMagic: 88, hardLevel: { hp: 319.4, atkPhysic: 67.2, atkMagic: 67.2, defPhysic: 13.2, defMagic: 13.2 } }, 10);
    expect(s.maxHP).toBeCloseTo(5354, 6);
    expect(s.defPhysic).toBeCloseTo(220, 6);
  });
  test("impact particles by react type", () => {
    expect(npcImpactParticles(ReactType.SMALL_DAMAGE).map((p) => p.name)).toEqual(["FireDamageImpact", "FireDamageImpactCore", "FireDamageImpactSlash"]);
    expect(npcImpactParticles(ReactType.DOWN).map((p) => p.name)).toEqual(["FireDamageImpactRed", "FireDamageImpactRingRed", "FireDamageImpactCoreRed", "FireDamageImpactSlashRed"]);
    expect(userImpactParticles(ReactType.NO_DAMAGE)).toEqual([]);
    expect(userImpactParticles(ReactType.FLY)[0]).toEqual({ name: "DamageImpactRed", minEmitRate: 100, maxEmitRate: 200, drawCount: 2, triggerCount: 10 });
    expect(HIT_PARTICLES).toHaveLength(16); // + EvasionHit01, CriticalHit01
  });
  test("debug line batch", () => {
    const b = new LineBatch();
    b.sphere([0, 0, 0], 10, [1, 0, 0, 1], 8);
    expect(b.vertexCount).toBe(3 * 8 * 2);
    expect(b.vertices().byteLength).toBe(48 * 16);
  });
});

const KOM = existsSync("data/data001.kom");

describe.skipIf(!KOM)("hits on game data", () => {
  const assets = new KomAssets();
  const { host } = createClientLua(assets, { record: false });
  const script = readNPCScript(host.vm, host.loadManager("Bee.lua")!, "Bee.lua") as NPCScript;

  test("collision / attack boxes of Motion_Bee_Basic.x and Motion_Elsword.x (AddCollisionData)", async () => {
    const bee = await loadModel(assets.read("Motion_Bee_Basic.x")!);
    const t = modelCollisionTemplates(bee);
    expect(t.map((x) => [x.attack, x.name, +x.radius.toFixed(2)])).toEqual([
      [false, "Bee", 69.28], [false, "Bee", 103.92], [false, "Bee", 51.96], [true, "Head", 69.28], [true, "Bee", 60.62],
    ]);
    const els = await loadModel(assets.read("Motion_Elsword.x")!);
    const te = modelCollisionTemplates(els);
    expect(te.map((x) => [x.attack, x.name, +x.radius.toFixed(2)])).toEqual([
      [false, "Face", 46.77], [false, "Upbody", 44.17], [false, "Lowbody", 51.96], [true, "Lfoot", 38.97], [true, "Rfoot", 38.97],
    ]);
    // posed at the bind pose with a 2x unit scale: Face at (-13,117,-9) x 2, radius x 2
    const set = new CollisionSet(te);
    const m = new Float32Array([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 100, 0, 0, 1]);
    set.update(combine(els, sampleLocal(els, undefined, 0), m));
    const face = set.collision[0]!;
    expect(face.radius).toBeCloseTo(93.54, 1);
    expect(face.start[1]).toBeCloseTo(234, -1);
    set.setEnableAttackBox("Lfoot", false);
    expect(set.attack.map((d) => d.enable)).toEqual([false, true]);
  });

  test("DAMAGE_DATA / SUPER_ARMOR / INVINCIBLE in Bee.lua and the stand-in's combo in Elsword_SwordMan.lua", () => {
    const id = script.stateIds;
    const atk = script.states[id.BEE_ATTACK!]!;
    expect(atk.attackTimes.map((w) => [w.start, w.end])).toEqual([[Math.fround(1), Math.fround(1.066)]]);
    expect(atk.damageData).toMatchObject({ reactType: ReactType.DOWN, damage: { physic: 1 }, backSpeed: { x: 400, y: 0 }, hitGap: 0, reAttack: false });
    expect(script.states[id.BEE_START!]!.invincible).toEqual([0, 100, -1, -1]);
    expect(script.states[id.BEE_DYING_LAND!]!.dyingEnd).toBe(true);
    const els = host.loadManager("Elsword_SwordMan.lua")!;
    for (const c of STANDIN_COMBO) {
      const L = new KLuaManager(host.vm, els);
      expect(L.beginTable(c.state)).toBe(true);
      expect(L.beginTable("DAMAGE_DATA")).toBe(true);
      const d = readDamageData(L);
      expect(d.reactType).toBe(c.data.reactType);
      expect(d.damage.physic).toBeCloseTo(c.data.damage.physic, 5);
      expect(d.backSpeed.x).toBeCloseTo(c.data.backSpeed.x, 3);
      expect(d.stopTimeAtt).toBeCloseTo(c.data.stopTimeAtt, 5);
      expect(d.stopTimeDef).toBeCloseTo(c.data.stopTimeDef, 5);
      expect(d.enableAttackBox).toEqual(c.data.enableAttackBox);
    }
  });

  test("the impact particles exist in the game's major particle system", () => {
    const sys = loadParticleSystems((n) => assets.read(n));
    for (const n of HIT_PARTICLES) expect(sys.systems.gameMajor.has(n)).toBe(true);
  });

  test("a Bee attacks a stand-in, gets hit, dies and fades out (El_Forest_West_Stage3)", async () => {
    const { host: h2 } = createClientLua(assets, { record: false }, true);
    const dm = new DungeonManager(h2);
    dm.load();
    const wm = new WorldManager(h2);
    wm.load();
    const um = new UnitManager(h2);
    um.load();
    const st = dm.createDungeon(32200)!.stages[0]!;
    const lm = wm.openWorld(wm.worldData(st.worldID)!, { inGame: true }).lineMap!;
    const bee = st.subStages[0]!.npcs[0]!;
    const p = placeNPC(bee, bee.startPos[0]!, lm)!;
    const stat = npcLevelStat(um.npcs.get(bee.npcID)!.stat!, bee.level);
    const model = await loadModel(assets.read("Motion_Bee_Basic.x")!);
    const target = { name: "player", pos: [p.pos[0] - 120, p.pos[1], p.pos[2]] as Vec3, lineIndex: p.lineIndex };
    const boxes = new CollisionSet(modelCollisionTemplates(model));
    // the player stand-in: one sphere at its chest
    let playerHits = 0;
    const player: HitTarget = {
      team: 0, dead: false, get pos() { return target.pos; },
      collisionBoxes: () => [sphere([target.pos[0], target.pos[1] + 70, target.pos[2]], 50)],
      damageReact: (h) => { playerHits++; return h.data.reactType; },
    };
    let sim: NPCSim;
    const matrix = () => {
      const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1;
      m[12] = sim.pos[0]; m[13] = sim.pos[1]; m[14] = sim.pos[2];
      return m;
    };
    const attacker: HitAttacker = {
      team: 1, get pos() { return sim.pos; }, get right() { return sim.right; }, atkPhysic: stat.atkPhysic, atkMagic: stat.atkMagic, level: bee.level,
      attackBoxes: () => {
        const clip = sim.anim.clip;
        boxes.update(combine(model, sampleLocal(model, clip, clip ? Math.min(sim.anim.currTime * clip.ticksPerSecond, clip.period) : 0), matrix()));
        return boxes.attack;
      },
    };
    const results: ReactType[] = [];
    sim = new NPCSim(script, lm, model.clips, {
      pos: p.pos, lineIndex: p.lineIndex, right: bee.isRight, dirDegree: p.dirDegree, rand: msvcRand(1), targets: [target],
      moveBone: findMoveBone(model.frames), hp: stat.maxHP, stat,
      hooks: { damageCheck: (npc, d) => damageCheck(attacker, d, npc.hitList, [player]), attackResult: (_n, h) => results.push(h.react) },
    });
    expect(sim.maxHP).toBeCloseTo(5354, 3);
    let t = 0;
    for (; t < 60 * 10 && !playerHits; t++) sim.step(1 / 60);
    expect(playerHits).toBe(1);
    expect(results).toEqual([ReactType.DOWN]);
    expect(sim.attackSuccess).toBe(true);
    expect(sim.stateName).toBe("BEE_ATTACK");
    // the stand-in hits back: Elsword's Z1 (SMALL_DAMAGE) from the front
    for (let k = 0; k < 90; k++) sim.step(1 / 60); // out of the attack (the lunge carried it past the target)
    const front: Vec3 = [sim.pos[0] + (sim.right ? 100 : -100), sim.pos[1], sim.pos[2]];
    const hit = { data: STANDIN_COMBO[0]!.data, attacker: { team: 0, pos: front, right: !sim.right, atkPhysic: 1000, atkMagic: 0, level: 10, attackBoxes: () => [] }, impact: sim.pos, guard: false };
    const before = sim.nowHP;
    expect(sim.damageReact(hit)).toBe(ReactType.SMALL_DAMAGE);
    expect(sim.nowHP).toBeCloseTo(before - finalDamage(hit.data, { physic: 1000, magic: 0, level: 10 }, { physic: stat.defPhysic, magic: stat.defMagic }), 3);
    expect(sim.attackerFront).toBe(true);
    sim.step(1 / 60);
    expect(sim.stateName).toBe("BEE_DAMAGE");
    expect(sim.speed.x).toBe(0); // Z1 has no back speed
    // finish it: Z4 (DOWN) until HP 0 -> BEE_DYING_LAND -> fade -> GUSI_DIE
    const z4 = { ...hit, data: STANDIN_COMBO[3]!.data };
    for (let k = 0; k < 20 && sim.nowHP > 0; k++) { sim.damageReact(z4); for (let j = 0; j < 30; j++) sim.step(1 / 60); }
    expect(sim.nowHP).toBe(0);
    const seen = new Set<string>();
    for (let k = 0; k < 60 * 8 && sim.gameState !== GUSI_DIE; k++) { sim.step(1 / 60); seen.add(sim.stateName); }
    expect(seen.has("BEE_DYING_LAND")).toBe(true);
    expect(sim.gameState).toBe(GUSI_DIE);
    expect(sim.show).toBe(false);
    expect(sim.alpha).toBeLessThanOrEqual(0);
    // dead units take no damage
    expect(sim.damageReact(hit)).toBe(ReactType.NO_DAMAGE);
  });
});
