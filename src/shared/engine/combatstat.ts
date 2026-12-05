/**
 * Hit / dodge and critical rolls — the CX2GameUnit additional stats that decide them and the
 * rolls CX2DamageManager / DamageReact make with them.
 *
 * CX2AdditionalStatByBuff (X2BuffTemplet.cpp / .h): a stat's result is its basic value plus the
 * socket option value, the buff factors (fix / relation sums, percent products, a swap value) and
 * the passive sum / multiple. This port has no buffs or passives, so those keep their neutral
 * values (fix 0, relation 0, percent 1, passive sum 0, passive multiple 1, no swap) — the fields
 * are there so the formulas stay the client's.
 *
 *   UpdateResultValue:      basic + option + fix + relation + basic x (m - 1),
 *                           m = (1 + passiveSum) x passiveMultiple x percent, only if m > 0
 *   UpdateResultValueWithOptionData( func, level, modifier ):
 *                           r = basic (r <= 0: r + 1, subtract 1 again at the end);
 *                           m = (1 + func(option + fix + relation, level)) x (1 + passiveSum)
 *                               x passiveMultiple x percent; if m > 0 { percent >= 1:
 *                               m = (m - 1) x modifier + 1; r *= m }; result max(r, 0)
 *
 * CX2GameUnit::InitAdditionalBasicStatValue (run at the end of every unit's Init — for an NPC
 * after InitComponent's SetNPCStat, so NPCStat.lua's ACCURACY / AVOIDANCE / CRITICAL_PERCENT are
 * overwritten and every unit starts from the same values): accuracy 1, avoidance 1, critical
 * rate 0, critical attack 1.5, anti-critical rate 0, critical defence 1.
 * InitAdditionalStatOptionValue: the option values come from m_SocketData (the equipment's socket
 * options summed; zero for NPCs): accuracy <- m_fAntiEvadePercent, avoidance <- m_fEvadePercent,
 * critical rate <- m_fPercentCritical, critical attack <- m_fCritical (anti-critical / critical
 * defence 0). CheckAndUpdateAdditionalStat: accuracy / avoidance / critical rate go through
 * WithOptionData with CX2SocketItem::GetFinalAnitEvadePercent / GetFinalEvadePercent /
 * GetFinalCriticalPercent at the unit's level, the other three through the plain update.
 *
 * The three GetFinal* functions call SocketOptionForm.lua (CalculateFinal*); socketFormula below
 * is that script's bytecode written out:
 *   linear(lv)           = (lv - 1) x 1.5 + 9.5
 *   intermediate(v, lv)  = v / linear(lv)
 *   critical(v, lv)      = x = intermediate x 0.01; x > 0.4: x = x (1.32 - 0.4 x) - 0.064; min(x, 1)
 *   evade / anti-evade   = i = intermediate: i <= 20: 0.01 i; <= 25: 0.003 i + 0.14;
 *                          <= 30: 0.002 i + 0.165; else 0.0005 i + 0.21; min(.., 0.3)
 *
 * CX2DamageManager::CalcHitDodgePercent( attacker, defender ): 1 for a user defender inside its
 * revenge / reflex-magic window with the attacker in front; else attacker accuracy x blind rate
 * - (defender avoidance + the SMA evade-up - 1) (+ class passives / AddAccuracy for user
 * attackers — none here); an invincible defender gives 1. UnitToUnit / EffectToUnit: NO_MISS
 * gives 1; a damage with HP_PERCENT_UP / MP_PERCENT_UP never misses; else it misses when the
 * defender's GetRandomFloat( SRO_HIT_DODGE ) > the hit percent — no DamageReact, the defender
 * joins the hit list, EvasionHit01 (game major) at its head + 70, RT_NO_DAMAGE.
 *
 * DamageReact's critical (CX2GUNPC / CX2GUUser): rate = attacker GetCriticalPercent( damage type,
 * CRITICAL_RATE ) (critical rate + the extra (+ user passive rate)) minus the defender's
 * m_fAntiCriticalRate (buffs; 0); critical when GetCriticalValueFromDefender() — the defender's
 * GetRandomFloat( SRO_ATTACK_CRITICAL ) - its anti-critical rate — <= rate. The damage is then
 * multiplied by the attacker's GetCriticalValue() (critical attack; + APPLY_CRITICAL_DAMAGE_PERCENT
 * for users) x the defender's critical defence — for magic damage types of a user always, else
 * only when that factor >= 1. Effects: CriticalHit01 at the number position + 60 (NPC) / + 20 (user),
 * UpDownCrashCamera( 40, 0.3 ), Critical_Hit.wav, and the red damage number.
 *
 * The table index: the local user re-rolls m_usRandomTableIndex = rand() % RANDOM_NUMBER_COUNT on
 * every state change and every RANDOM_SEED_RESET_TIME (0.3 s); an NPC on every state change and
 * + 1234 at the start of each DamageReact.
 */

import { getRandomFloat } from "./randomtable.ts";
import type { DamageData } from "./npchit.ts";

/** CKTDXRandomNumbers::SPECIAL_RANDOM_OFFSET */
/** CX2GameUnit::RANDOM_SEED_RESET_TIME (X2GameUnit.cpp) */
export const RANDOM_SEED_RESET_TIME = 0.3;
export const SRO_ATTACK_CRITICAL = 1;
export const SRO_HIT_DODGE = 2;

const f32 = Math.fround;

/** CX2AdditionalStatByBuff without buff factors (see the header) */
export class AdditionalStat {
  basic: number;
  option = 0;
  /** BCT_FIX_VALUE / BCT_RELATION_VALUE sums, BCT_PERCENT product, BCT_SWAP_VALUE (last) */
  fix = 0; relation = 0; percent = 1; swap?: number;
  passiveSum = 0; passiveMultiple = 1;
  constructor(basic: number) { this.basic = basic; }

  /** UpdateResultValue */
  result(): number {
    if (this.swap !== undefined) return this.swap;
    let r = f32(f32(f32(this.basic + this.option) + this.fix) + this.relation);
    const m = f32(f32((1 + this.passiveSum) * this.passiveMultiple) * this.percent);
    if (m > 0) r = f32(r + f32(this.basic * (m - 1)));
    return r;
  }

  /** UpdateResultValueWithOptionData( func, level, modifier ) */
  resultWithOption(func: (sum: number, level: number) => number, level: number, modifier = 1): number {
    if (this.swap !== undefined) return this.swap;
    let r = this.basic, minus = false;
    if (!(r > 0)) { r = f32(r + 1); minus = true; }
    const inter = f32(f32(this.option + this.fix) + this.relation);
    let m = f32(f32(f32(f32(1 + f32(func(inter, level))) * f32(1 + this.passiveSum)) * this.passiveMultiple) * this.percent);
    if (m > 0) {
      if (this.percent >= 1) m = f32(f32((m - 1) * modifier) + 1);
      r = f32(r * m);
    }
    if (minus) r = f32(r - 1);
    return Math.max(r, 0);
  }
}

/** SocketOptionForm.lua (CX2SocketItem::GetFinal*Percent) */
export const socketFormula = {
  linear(level: number): number { return (level - 1) * 1.5 + 9.5; },
  intermediate(sum: number, level: number): number { return sum / socketFormula.linear(level); },
  /** CalculateFinalCriticalPercent */
  finalCriticalPercent(sum: number, level: number): number {
    let x = socketFormula.intermediate(sum, level) * 0.01;
    if (!(0.4 >= x)) x = x * (-0.4 * x + 1.32) - 0.064;
    return f32(Math.min(x, 1));
  },
  /** CalculateFinalEvadePercent (CalculateFinalAnitEvadePercent is the same) */
  finalEvadePercent(sum: number, level: number): number {
    const i = socketFormula.intermediate(sum, level);
    let r: number;
    if (20 >= i) r = i * 0.01;
    else if (!(i > 25)) r = i * 0.3 * 0.01 + 0.14;
    else if (!(i > 30)) r = i * 0.2 * 0.01 + 0.165;
    else r = i * 0.05 * 0.01 + 0.21;
    return f32(Math.min(r, 0.3));
  },
  finalAntiEvadePercent(sum: number, level: number): number { return socketFormula.finalEvadePercent(sum, level); },
};

/** The m_SocketData fields the hit / critical stats read (OptionItemData.lua values, x100 already) */
export interface SocketCombatOptions {
  /** m_fAntiEvadePercent -> accuracy */
  antiEvadePercent: number;
  /** m_fEvadePercent -> avoidance */
  evadePercent: number;
  /** m_fPercentCritical -> critical rate */
  percentCritical: number;
  /** m_fCritical -> critical attack */
  critical: number;
}

export const NO_SOCKET_OPTIONS: Readonly<SocketCombatOptions> = { antiEvadePercent: 0, evadePercent: 0, percentCritical: 0, critical: 0 };

/** A CX2GameUnit's m_AdditionalAccuracy / Avoidance / CriticalRate / CriticalAttack / AntiCriticalRate / CriticalDefence */
export class CombatStats {
  readonly accuracy = new AdditionalStat(1);
  readonly avoidance = new AdditionalStat(1);
  readonly criticalRate = new AdditionalStat(0);
  readonly criticalAttack = new AdditionalStat(1.5);
  readonly antiCriticalRate = new AdditionalStat(0);
  readonly criticalDefence = new AdditionalStat(1);
  /** GetUnitLevel (the WithOptionData functions' level) */
  level: number;
  constructor(level = 1, options: Readonly<SocketCombatOptions> = NO_SOCKET_OPTIONS) {
    this.level = level;
    this.setOptions(options);
  }
  /** InitAdditionalStatOptionValue */
  setOptions(o: Readonly<SocketCombatOptions>): void {
    this.accuracy.option = o.antiEvadePercent;
    this.avoidance.option = o.evadePercent;
    this.criticalRate.option = o.percentCritical;
    this.criticalAttack.option = o.critical;
    this.antiCriticalRate.option = 0;
    this.criticalDefence.option = 0;
  }
  /** GetAccuracyPercent */
  get accuracyPercent(): number { return this.accuracy.resultWithOption(socketFormula.finalAntiEvadePercent, this.level); }
  /** GetAvoidancePercent */
  get avoidancePercent(): number { return this.avoidance.resultWithOption(socketFormula.finalEvadePercent, this.level); }
  /** GetCriticalRate */
  get criticalRatePercent(): number { return this.criticalRate.resultWithOption(socketFormula.finalCriticalPercent, this.level); }
  /** GetCriticalAttack */
  get criticalAttackValue(): number { return this.criticalAttack.result(); }
  /** GetAntiCritialRate */
  get antiCriticalRatePercent(): number { return this.antiCriticalRate.result(); }
  /** GetCriticalDefence */
  get criticalDefenceValue(): number { return this.criticalDefence.result(); }
}

/** What the rolls need of a CX2GameUnit */
export interface CombatUnit {
  readonly combat: CombatStats;
  /** the sync data's m_usRandomTableIndex (GetRandomFloat( offset ) reads index + offset) */
  readonly randomTableIndex: number;
  readonly invincible: boolean;
  /** GUT_USER */
  readonly isUser: boolean;
  /** a user's revenge / reflex-magic window with the attacker in front (CalcHitDodgePercent's 1) */
  readonly revengeWindow?: boolean;
}

/** CX2DamageManager::CalcHitDodgePercent (no blind, SMA evade-up or class passives) */
export function calcHitDodgePercent(attacker: CombatUnit, defender: CombatUnit): number {
  if (defender.isUser && defender.revengeWindow) return 1;
  const hit = f32(attacker.combat.accuracyPercent * 1) - f32(defender.combat.avoidancePercent + 0 - 1);
  return defender.invincible ? 1 : f32(hit);
}

/** UnitToUnit / EffectToUnit's miss check: true when the hit misses */
export function rollMiss(data: DamageData, attacker: CombatUnit, defender: CombatUnit): boolean {
  let hit = calcHitDodgePercent(attacker, defender);
  if (data.noMiss) hit = 1;
  if (data.hpPercentUp > 0 || data.mpPercentUp > 0) return false;
  return getRandomFloat(defender.randomTableIndex + SRO_HIT_DODGE) > hit;
}

export interface CriticalRoll {
  critical: boolean;
  /** the factor the damage is multiplied by (1 when not critical / not applied) */
  multiplier: number;
  /** the rate that was rolled against */
  rate: number;
}

/** DT_MAGIC, DT_MIX, DT_WEAPON_MAGIC, DT_WEAPON_MIX (X2GUUser.cpp DamageReact; numbers because npchit.ts imports this module) */
const MAGIC_TYPES = new Set([1, 2, 4, 5]);

/** DamageReact's critical roll for `defender` hit by `attacker` with `data` */
export function rollCritical(data: DamageData, attacker: CombatUnit, defender: CombatUnit): CriticalRoll {
  // GetCriticalPercent( damageType, CRITICAL_RATE ): critical rate + the extra (+ passive rate 0)
  const rate = f32(attacker.combat.criticalRatePercent + data.criticalRate);
  // GetCriticalValueFromDefender
  const roll = f32(getRandomFloat(defender.randomTableIndex + SRO_ATTACK_CRITICAL) - defender.combat.antiCriticalRatePercent);
  if (!(roll <= rate)) return { critical: false, multiplier: 1, rate };
  const def = defender.combat.criticalDefenceValue;
  let factor: number;
  if (attacker.isUser) {
    factor = f32(f32(attacker.combat.criticalAttackValue + data.applyCriticalDamage) * def);
    if (MAGIC_TYPES.has(data.damageType)) return { critical: true, multiplier: factor, rate };
  } else {
    factor = f32(attacker.combat.criticalAttackValue * def);
  }
  return { critical: true, multiplier: factor >= 1 ? factor : 1, rate };
}
