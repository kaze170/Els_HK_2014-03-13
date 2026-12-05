import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { BBT, BFI_HYPER_MODE, BTI_HYPER_MODE, BuffManager, buffDataFor, loadBuffData, type BuffUnit, type HyperModeUnit } from "../../src/shared/engine/buffs.ts";
import { CombatStats } from "../../src/shared/engine/combatstat.ts";
import { argbColor, WorldColorFade, type Color4 } from "../../src/shared/engine/world.ts";

const KOM = existsSync("data/data001.kom");

/** a stand-in game unit: CombatStats for the stat behaviours, GetHyperModeTime = 30 x the orbs used */
function fakeUnit(orbs = 3) {
  const combat = new CombatStats(10);
  const rec = { start: 0, frames: 0, end: 0, full: false, force: 0 };
  const u: BuffUnit & HyperModeUnit & { rec: typeof rec } = {
    rec, unitType: 1, level: 10, remainHyperModeTime: 0, powerRate: 1, lastStateHyperModeCount: orbs,
    randomFloat: () => 0.5,
    additionalStat: (bbt) => combat.statByBehavior(bbt),
    get hyper() { return u; },
    getHyperModeTime: () => (rec.force > 0 ? rec.force : 30 * orbs),
    setForceHyperModeTime: (t) => { rec.force = t; },
    setRemainHyperModeTime: (t) => { (u as { remainHyperModeTime: number }).remainHyperModeTime = t; },
    setFullHyperMode: (b) => { rec.full = b; },
    hyperModeBuffEffectStart: () => { rec.start++; },
    hyperModeBuffEffectOnFrameMove: () => { rec.frames++; },
    hyperModeBuffEffectEnd: () => { rec.end++; },
  };
  return { u, combat };
}

describe.skipIf(!KOM)("buffs.ts on BattleFieldBuffTemplet.lua / BattleFieldBuffFactor.lua", () => {
  const all = loadBuffData(createClientLua(new KomAssets(), { record: false }).host);
  const data = buffDataFor(all, [BFI_HYPER_MODE]);

  test("the scripts load; buffDataFor keeps factor 1 and its templet 5 (the hyper mode)", () => {
    expect(all.errors).toEqual([]);
    expect(Object.keys(all.templets).length).toBeGreaterThan(300);
    expect(Object.keys(data.factors)).toEqual(["1"]);
    expect(Object.keys(data.templets)).toEqual([String(BTI_HYPER_MODE)]);
    const t = data.templets[BTI_HYPER_MODE]!;
    expect(t.behaviors.map((b) => b.type)).toEqual([BBT.CHANGE_HYPER_MODE, BBT.EFFECT_SET_WITH_DAMAGE, BBT.CHANGE_FINAL_DAMAGE_MULTIPLIER_MELEE_ATTACK, BBT.CHANGE_FINAL_DAMAGE_MULTIPLIER_RANGE_ATTACK]);
  });

  test("the hyper buff: FDM x1.2 (melee / range), remain = GetHyperModeTime, the red render param; ends when the time runs out", () => {
    const { u, combat } = fakeUnit(2);
    const m = new BuffManager(data, u);
    expect(m.setBuffFactorById(BFI_HYPER_MODE, 1)).toBe(true);
    expect(m.find(BTI_HYPER_MODE)).toBeDefined();
    expect(combat.finalDamageMultiplier(true)).toBeCloseTo(1.2);
    expect(combat.finalDamageMultiplier(false)).toBeCloseTo(1.2);
    expect(u.remainHyperModeTime).toBe(60);
    expect(u.rec.start).toBe(1);
    const rp = m.renderParam!;
    expect(rp.cartoonTexType).toBe(1); // CTT_RED (CartoonFire.BMP)
    expect(rp.outlineWidth).toBeCloseTo(1.7);
    expect(rp.outlineColor.map((x) => +x.toFixed(2))).toEqual([1, 0.3, 0.07, 1]);
    const v = m.renderParamVersion;
    for (let i = 0; i < 60 * 30; i++) m.frameMove(1 / 60);
    expect(u.remainHyperModeTime).toBeCloseTo(30, 0);
    expect(u.rec.frames).toBeGreaterThan(1000);
    for (let i = 0; i < 60 * 31; i++) m.frameMove(1 / 60);
    expect(m.buffs.length).toBe(0);
    expect(u.remainHyperModeTime).toBe(0);
    expect(u.rec.end).toBe(1);
    expect(combat.finalDamageMultiplier(true)).toBe(1);
    expect(m.renderParam).toBeUndefined();
    expect(m.renderParamVersion).toBeGreaterThan(v);
  });

  test("finishAll ends the buff on the next frame; no data: setBuffFactorById fails", () => {
    const { u, combat } = fakeUnit();
    const m = new BuffManager(data, u);
    m.setBuffFactorById(BFI_HYPER_MODE);
    m.finishAll();
    m.frameMove(1 / 60);
    expect(m.buffs.length).toBe(0);
    expect(combat.finalDamageMultiplier(true)).toBe(1);
    expect(new BuffManager(undefined, u).setBuffFactorById(BFI_HYPER_MODE)).toBe(false);
  });
});

describe("WorldColorFade (CX2World SetWorldColor / FadeWorldColor)", () => {
  test("set stops the fade; fadeTo moves linearly over the time; fadeToOrigin returns to the origin colour", () => {
    const origin: Color4 = [1, 1, 1, 1];
    const f = new WorldColorFade(() => origin);
    expect(f.now).toEqual([1, 1, 1, 1]);
    f.set(argbColor(0xff222222));
    expect(f.now.map((x) => +x.toFixed(4))).toEqual([0.1333, 0.1333, 0.1333, 1]);
    f.frameMove(0.5);
    expect(f.now[0]).toBeCloseTo(0.1333, 3);
    f.fadeToOrigin(1);
    for (let i = 0; i < 30; i++) f.frameMove(1 / 60);
    expect(f.now[0]).toBeCloseTo(0.1333 + 0.8667 / 2, 2);
    for (let i = 0; i < 31; i++) f.frameMove(1 / 60);
    expect(f.now).toEqual([1, 1, 1, 1]);
    expect(argbColor(0xffff0000)).toEqual([1, 0, 0, 1]);
  });
});
