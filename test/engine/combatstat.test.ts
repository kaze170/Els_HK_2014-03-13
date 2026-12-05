import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import {
  AdditionalStat, calcHitDodgePercent, CombatStats, rollCritical, rollMiss, socketFormula, SRO_ATTACK_CRITICAL, SRO_HIT_DODGE, type CombatUnit,
} from "../../src/shared/engine/combatstat.ts";
import { PlainLuaManager } from "../../src/shared/engine/kluamanager.ts";
import type { Vec3 } from "../../src/shared/engine/linemap.ts";
import { damageCheck, DamageType, defaultDamageData, finalDamage, HitUnitList, ReactType, readDamageData, type CollisionData, type DamageHit, type HitAttacker, type HitTarget } from "../../src/shared/engine/npchit.ts";
import { NPCSim } from "../../src/shared/engine/npcsim.ts";
import { readNPCScript, type NPCScript } from "../../src/shared/engine/npcstates.ts";
import { msvcRand } from "../../src/shared/engine/particlesim.ts";
import { getRandomFloat, RANDOM_NUMBER_COUNT } from "../../src/shared/engine/randomtable.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { UnitManager } from "../../src/shared/engine/unitmanager.ts";
import { DungeonManager, placeNPC } from "../../src/shared/engine/dungeon.ts";
import { WorldManager } from "../../src/shared/engine/world.ts";

const unit = (combat = new CombatStats(10), extra: Partial<CombatUnit> = {}): CombatUnit => ({ combat, randomTableIndex: 0, invincible: false, isUser: false, ...extra });
/** the first random table index whose GetRandomFloat( index + offset ) passes `pred` */
const indexWhere = (offset: number, pred: (r: number) => boolean) => {
  for (let i = 0; i < RANDOM_NUMBER_COUNT; i++) if (pred(getRandomFloat(i + offset))) return i;
  throw new Error("no index");
};

describe("CX2AdditionalStatByBuff / CalcHitDodgePercent / critical rolls (combatstat.ts)", () => {
  test("InitAdditionalBasicStatValue: accuracy 1, avoidance 1, critical 0 x1.5, anti-critical 0, critical defence 1", () => {
    const c = new CombatStats(10);
    expect([c.accuracyPercent, c.avoidancePercent, c.criticalRatePercent, c.criticalAttackValue, c.antiCriticalRatePercent, c.criticalDefenceValue]).toEqual([1, 1, 0, 1.5, 0, 1]);
    // no options: every hit lands, nothing is critical
    expect(calcHitDodgePercent(unit(), unit())).toBe(1);
  });

  test("UpdateResultValue: basic + option + fix + relation + basic x (multiplier - 1); swap wins", () => {
    const s = new AdditionalStat(1.5);
    s.option = 0.25;
    expect(s.result()).toBeCloseTo(1.75, 6);
    s.percent = 2; // basic x (2 - 1) more
    expect(s.result()).toBeCloseTo(3.25, 6);
    s.percent = 0; // multiplier 0: not applied
    expect(s.result()).toBeCloseTo(1.75, 6);
    s.swap = 7;
    expect(s.result()).toBe(7);
  });

  test("UpdateResultValueWithOptionData: basic x (1 + func(option)); a basic <= 0 works as 1 and 1 comes off again", () => {
    const f = (v: number) => v / 100;
    const acc = new AdditionalStat(1);
    acc.option = 20;
    expect(acc.resultWithOption(f, 1)).toBeCloseTo(1.2, 6);
    acc.percent = 1.5;
    expect(acc.resultWithOption(f, 1)).toBeCloseTo(1.8, 6);
    expect(acc.resultWithOption(f, 1, 0.5)).toBeCloseTo(1 * ((1.8 - 1) * 0.5 + 1), 6); // the modifier scales the bonus
    const crit = new AdditionalStat(0);
    crit.option = 30;
    expect(crit.resultWithOption(f, 1)).toBeCloseTo(0.3, 6);
    crit.option = -500; // never below 0
    expect(crit.resultWithOption(f, 1)).toBe(0);
  });

  test("SocketOptionForm.lua's curves: linear level divisor, the critical polynomial above 40%, the evade pieces capped at 30%", () => {
    expect(socketFormula.linear(1)).toBe(9.5);
    expect(socketFormula.linear(10)).toBe(23);
    expect(socketFormula.finalCriticalPercent(100, 10)).toBeCloseTo(100 / 2300, 6);
    expect(socketFormula.finalCriticalPercent(1000, 10)).toBeCloseTo(0.434299, 5);
    expect(socketFormula.finalEvadePercent(1000, 10)).toBeCloseTo(0.231739, 5);
    expect(socketFormula.finalEvadePercent(100000, 10)).toBeCloseTo(0.3, 6);
    // the pieces join up at 20 / 25 / 30
    for (const i of [20, 25, 30]) expect(socketFormula.finalEvadePercent(i * 23 + 1e-6, 10)).toBeCloseTo(socketFormula.finalEvadePercent(i * 23 - 1e-6, 10), 5);
  });

  test("CalcHitDodgePercent: accuracy - (avoidance - 1); invincible 1; NO_MISS / HP_PERCENT_UP never miss", () => {
    const evasive = new CombatStats(10, { antiEvadePercent: 0, evadePercent: 100000, percentCritical: 0, critical: 0 });
    expect(evasive.avoidancePercent).toBeCloseTo(1.3, 6);
    const def = unit(evasive);
    expect(calcHitDodgePercent(unit(), def)).toBeCloseTo(0.7, 6);
    expect(calcHitDodgePercent(unit(), { ...def, invincible: true })).toBe(1);
    const accurate = new CombatStats(10, { antiEvadePercent: 100000, evadePercent: 0, percentCritical: 0, critical: 0 });
    expect(calcHitDodgePercent(unit(accurate), def)).toBeCloseTo(1, 6);
    // GetRandomFloat( index + SRO_HIT_DODGE ) > hit: a miss
    const d = { ...defaultDamageData(), reactType: ReactType.SMALL_DAMAGE };
    const missAt = indexWhere(SRO_HIT_DODGE, (r) => r > 0.71), hitAt = indexWhere(SRO_HIT_DODGE, (r) => r < 0.69);
    expect(rollMiss(d, unit(), { ...def, randomTableIndex: missAt })).toBe(true);
    expect(rollMiss(d, unit(), { ...def, randomTableIndex: hitAt })).toBe(false);
    expect(rollMiss({ ...d, noMiss: true }, unit(), { ...def, randomTableIndex: missAt })).toBe(false);
    expect(rollMiss({ ...d, hpPercentUp: 0.1 }, unit(), { ...def, randomTableIndex: missAt })).toBe(false);
    // over the whole table about 30% of the hits miss
    let misses = 0;
    for (let i = 0; i < RANDOM_NUMBER_COUNT; i++) if (rollMiss(d, unit(), { ...def, randomTableIndex: i })) misses++;
    expect(misses / RANDOM_NUMBER_COUNT).toBeGreaterThan(0.27);
    expect(misses / RANDOM_NUMBER_COUNT).toBeLessThan(0.33);
  });

  test("critical: GetRandomFloat( index + SRO_ATTACK_CRITICAL ) - anti-critical <= rate; x critical attack x critical defence", () => {
    const att = new CombatStats(10, { antiEvadePercent: 0, evadePercent: 0, percentCritical: 1000, critical: 0.2 });
    expect(att.criticalRatePercent).toBeCloseTo(0.434299, 5);
    expect(att.criticalAttackValue).toBeCloseTo(1.7, 6);
    const d = { ...defaultDamageData(), reactType: ReactType.SMALL_DAMAGE };
    const yes = indexWhere(SRO_ATTACK_CRITICAL, (r) => r < 0.4), no = indexWhere(SRO_ATTACK_CRITICAL, (r) => r > 0.45 && r < 0.6);
    const npcAtt = unit(att);
    expect(rollCritical(d, npcAtt, unit(undefined, { randomTableIndex: yes }))).toEqual({ critical: true, multiplier: Math.fround(1.7), rate: Math.fround(att.criticalRatePercent) });
    expect(rollCritical(d, npcAtt, unit(undefined, { randomTableIndex: no })).critical).toBe(false);
    // CRITICAL_RATE adds to the rate; the defender's anti-critical rate takes from the roll
    expect(rollCritical({ ...d, criticalRate: 0.2 }, npcAtt, unit(undefined, { randomTableIndex: no })).critical).toBe(true);
    const tough = new CombatStats(10);
    tough.antiCriticalRate.basic = 0.5;
    const high = indexWhere(SRO_ATTACK_CRITICAL, (r) => r > 0.9 && r < 0.93);
    expect(rollCritical(d, npcAtt, unit(undefined, { randomTableIndex: high })).critical).toBe(false);
    expect(rollCritical(d, npcAtt, unit(tough, { randomTableIndex: high })).critical).toBe(true); // roll - 0.5
    // a critical defence below 1: physical factor < 1 is not applied; a user's magic damage always is
    const soft = new CombatStats(10);
    soft.criticalDefence.basic = 0.5;
    expect(rollCritical(d, npcAtt, unit(soft, { randomTableIndex: yes })).multiplier).toBe(1);
    const userAtt = unit(att, { isUser: true });
    expect(rollCritical({ ...d, damageType: DamageType.MAGIC }, userAtt, unit(soft, { randomTableIndex: yes })).multiplier).toBeCloseTo(0.85, 6);
    // APPLY_CRITICAL_DAMAGE_PERCENT adds to a user's critical attack
    expect(rollCritical({ ...d, applyCriticalDamage: 0.3 }, userAtt, unit(undefined, { randomTableIndex: yes })).multiplier).toBeCloseTo(2, 6);
    expect(rollCritical({ ...d, applyCriticalDamage: 0.3 }, npcAtt, unit(undefined, { randomTableIndex: yes })).multiplier).toBeCloseTo(1.7, 6);
  });

  test("SetDamageDataFromLUA: CRITICAL_RATE, NO_MISS, APPLY_CRITICAL_DAMAGE_PERCENT, HP_PERCENT_UP / MP_PERCENT_UP", () => {
    const d = readDamageData(new PlainLuaManager({ CRITICAL_RATE: 0.1, NO_MISS: 1, APPLY_CRITICAL_DAMAGE_PERCENT: 0.25, HP_PERCENT_UP: 0.05, MP_PERCENT_UP: 0.02 }));
    expect([d.criticalRate, d.noMiss, d.applyCriticalDamage, d.hpPercentUp, d.mpPercentUp]).toEqual([0.1, true, 0.25, 0.05, 0.02].map((v) => (typeof v === "number" ? Math.fround(v) : v)));
    const z = defaultDamageData();
    expect([z.criticalRate, z.noMiss, z.applyCriticalDamage, z.hpPercentUp, z.mpPercentUp]).toEqual([0, false, 0, 0, 0]);
  });

  test("UnitToUnit: a miss joins the hit list without DamageReact and gets `evaded`; without combat stats nothing misses", () => {
    const sphere = (p: Vec3, r: number): CollisionData => ({ shape: "sphere", guard: false, name: "", enable: true, radius: r, start: p });
    const evasive = new CombatStats(10, { antiEvadePercent: 0, evadePercent: 100000, percentCritical: 0, critical: 0 });
    const missAt = indexWhere(SRO_HIT_DODGE, (r) => r > 0.71);
    const mk = (combat?: CombatUnit) => {
      const t = { reacts: 0, evaded: 0 };
      const target: HitTarget = {
        team: 1, dead: false, pos: [40, 0, 0], combat,
        collisionBoxes: () => [sphere([40, 50, 0], 30)],
        damageReact: (h) => { t.reacts++; return h.data.reactType; },
        evaded: () => { t.evaded++; },
      };
      return { t, target };
    };
    const atk: HitAttacker = { team: 0, pos: [0, 0, 0], right: true, atkPhysic: 100, atkMagic: 0, level: 10, combat: unit(), attackBoxes: () => [sphere([20, 50, 0], 30)] };
    const d = { ...defaultDamageData(), reactType: ReactType.SMALL_DAMAGE, hitGap: 0.1 };
    const a = mk(unit(evasive, { randomTableIndex: missAt }));
    const hl = new HitUnitList();
    expect(damageCheck(atk, d, hl, [a.target])).toEqual([]);
    expect(a.t).toEqual({ reacts: 0, evaded: 1 });
    expect(hl.has(a.target)).toBe(true);
    expect(damageCheck(atk, d, hl, [a.target])).toEqual([]); // in the hit list: not checked again
    expect(a.t.evaded).toBe(1);
    // a NO_DAMAGE react type that misses: nothing at all (reActResult is RT_NO_DAMAGE already)
    const b = mk(unit(evasive, { randomTableIndex: missAt }));
    const hl2 = new HitUnitList();
    damageCheck(atk, { ...d, reactType: ReactType.NO_DAMAGE }, hl2, [b.target]);
    expect(b.t).toEqual({ reacts: 0, evaded: 0 });
    expect(hl2.has(b.target)).toBe(false);
    // no combat stats on the target: the old path
    const c = mk();
    expect(damageCheck(atk, d, new HitUnitList(), [c.target])).toHaveLength(1);
    expect(c.t).toEqual({ reacts: 1, evaded: 0 });
  });
});

const KOM = existsSync("data/data001.kom");

describe.skipIf(!KOM)("hit / critical rolls on game data", () => {
  const assets = new KomAssets();
  const { host } = createClientLua(assets, { record: false });

  test("socketFormula = SocketOptionForm.lua (CalculateFinal*Percent on the client's Lua state)", () => {
    expect(host.loadLuaTinker("SocketOptionForm.lua")).toBe(true);
    const g = (host.vm as unknown as { globals: { getStr(k: string): unknown } }).globals;
    const call = (fn: string, v: number, lv: number) => host.vm.call(g.getStr(fn) as never, [v, lv])[0] as number;
    const samples: [number, number][] = [[0, 1], [100, 1], [100, 2], [100, 10], [200, 10], [100, 60], [460, 10], [500, 10], [575, 10], [600, 10], [690, 10], [700, 10],
      [1000, 10], [3000, 10], [10000, 10], [-100, 10], [2500, 45], [9000, 60]];
    for (const [v, lv] of samples) {
      expect(socketFormula.finalCriticalPercent(v, lv)).toBeCloseTo(call("CalculateFinalCriticalPercent", v, lv), 6);
      expect(socketFormula.finalEvadePercent(v, lv)).toBeCloseTo(call("CalculateFinalEvadePercent", v, lv), 6);
      expect(socketFormula.finalAntiEvadePercent(v, lv)).toBeCloseTo(call("CalculateFinalAnitEvadePercent", v, lv), 6);
    }
  });

  test("an NPC's stats are the basic values (NPCStat ACCURACY / AVOIDANCE are overwritten at the end of Init); a critical hit x1.5", () => {
    const um = new UnitManager(host);
    um.load();
    expect(um.npcs.get(1)!.stat!.accuracy).toBeCloseTo(0.02, 6); // the Bee's NPCStat.lua value, unused
    const script = readNPCScript(host.vm, host.loadManager("Bee.lua")!, "Bee.lua") as NPCScript;
    const crits: boolean[] = [];
    const dm = new DungeonManager(host);
    dm.load();
    const wm = new WorldManager(host);
    wm.load();
    const st = dm.createDungeon(32200)!.stages[0]!;
    const lm = wm.openWorld(wm.worldData(st.worldID)!, { inGame: true }).lineMap!;
    const bee = st.subStages[0]!.npcs[0]!;
    const p = placeNPC(bee, bee.startPos[0]!, lm)!;
    const sim = new NPCSim(script, lm, [], {
      pos: p.pos, lineIndex: p.lineIndex, rand: msvcRand(1), hp: 100000, stat: { atkPhysic: 0, atkMagic: 0, defPhysic: 50, defMagic: 50 }, level: 10,
      hooks: { damaged: (_n, _h, _r, _d, c) => crits.push(c) },
    });
    expect([sim.combat.accuracyPercent, sim.combat.avoidancePercent, sim.combat.criticalRatePercent]).toEqual([1, 1, 0]);
    const user = new CombatStats(10);
    const data = { ...defaultDamageData(), reactType: ReactType.SMALL_DAMAGE, damage: { physic: 1, magic: 0 } };
    const attacker = { team: 0, pos: [p.pos[0] - 100, p.pos[1], p.pos[2]] as Vec3, right: true, atkPhysic: 1000, atkMagic: 0, level: 10, attackBoxes: () => [], combat: unit(user, { isUser: true }) };
    const base = finalDamage(data, { physic: 1000, magic: 0, level: 10 }, { physic: 50, magic: 50 });
    sim.invincible = false;
    // no critical rate: plain damage
    let hp = sim.nowHP;
    sim.damageReact({ data, attacker, impact: sim.pos, guard: false } as DamageHit);
    expect(hp - sim.nowHP).toBeCloseTo(base, 3);
    // CRITICAL_RATE 2: always critical, x1.5 (critical attack 1.5 x critical defence 1)
    hp = sim.nowHP;
    sim.damageReact({ data: { ...data, criticalRate: 2 }, attacker, impact: sim.pos, guard: false } as DamageHit);
    expect(hp - sim.nowHP).toBeCloseTo(base * 1.5, 3);
    expect(crits).toEqual([false, true]);
    expect(sim.log.some((l) => l.text.includes("CRITICAL"))).toBe(true);
  });
});
