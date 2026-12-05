/**
 * The buff system (X2Lib/X2BuffTempletManager / X2BuffTemplet / X2BuffBehaviorTemplet /
 * X2BuffFinalizerTemplet / X2BuffDisplayerTemplet / X2BuffFactor, CX2GameUnit's buff part).
 *
 * Data: BattleFieldBuffTemplet.lua / BattleFieldBuffFactor.lua call
 * g_pBuffTempletManager:AddBuffTemplet_LUA / AddBuffFactor_LUA with one table each; loadBuffData
 * runs them and keeps the tables as plain JSON (D3DXCOLOR -> [r, g, b, a]). The BEHAVIOR /
 * FINALIZER / DISPLAYER tables list their parts in COMBINATION (enum numbers) and keep each part's
 * parameters under its enum name (BBT_*, BFT_*, BDT_*); the names come from the scripts' own
 * BUFF_BEHAVIOR_TYPE / BUFF_FINALIZER_TYPE / BUFF_DISPLAYER_TYPE tables.
 *
 * A buff factor (CX2BuffFactor) carries, per behaviour / finalizer, the values for one level
 * (BUFF_FACTOR::GetBehaviorFactorToLevel: a per-level table's [level - 1], else [0]):
 *   ChangeStat (ParsingChangeStatBehavior): [change type, value] (RELATION: [type, 0, relation
 *     type, multiplier]); SWAP_VALUE / FIX_VALUE / PERCENT / MULTIPLIER tables;
 *   ChangeHyperMode: [HYPER_TIME] when > 0, then SetGameUnitChangeHyperModeBehavior pushes
 *     GetHyperModeTime() when empty and GetLastStateHyperModeCount() -> [time, count];
 *   EffectSetWithDamage: [NOT_USE ? 1 : 0];
 *   Time finalizer: [duration type, NORMAL_TIME | FORCE_TIME | min, max]; for
 *     BDTT_RELATION_HYPER_MODE_COUNT SetGameUnitTimeFinalizer turns FORCE_TIME into
 *     SetForceHyperModeTime( it ) + GetHyperModeTime() (no FORCE_TIME: GetHyperModeTime() pushed).
 *
 * CX2GameUnit::SetBuffFactorToGameUnit( factor, level ): the factor's RATE[level] (or [0]) fails
 * when < GetRandomFloat (the regist roll is skipped with IGNORE_REGIST_FOR_RATE; no enchant
 * resists here); then by the templet's ACCUMULATION_LIMIT: 0 -> always a new instance (unique
 * number = the count of instances), 1 -> SetFactor on the existing one else a new one, > 1 ->
 * SetFactor on the existing one while its count is under the limit, else only its finalizers get
 * the factor. A new instance is a copy of the templet: SetFactor (every behaviour's SetFactor,
 * the start flag, every finalizer's SetFactor, the accumulation count when the limit > 1, the
 * displayers' start) and, on success, joins m_vecBuffTempletPtr (debuffs are refused while
 * immune — never here).
 * OnFrameMoveBuff (start of CX2GameUnit::OnFrameMove): each instance's OnFrameMove (behaviours,
 * then finalizers: any DidFinish -> finished, then displayers); finished ones run the
 * behaviours' DoFinish and the displayers' DoFinish and leave the list.
 *
 * Ported parts: ChangeStat (for the stats CombatStats has: accuracy, avoidance, critical rate /
 * attack, anti-critical rate, critical defence, final damage multiplier melee / range, final
 * defence multiplier), ChangeHyperMode, EffectSetWithDamage, the Time finalizer and the
 * RENDER_PARAM(_BY_UNIT_TYPE) displayers. Other parts parse but do nothing (`ignored`).
 */
import { decodeLuaString, EngineObject, type LuaHost } from "./luahost.ts";
import { LuaTable, type LuaValue } from "../lua/index.ts";
import type { AdditionalStat } from "./combatstat.ts";

// ---------------------------------------------------------------------------
// enums (X2BuffFactor.h)

/** BUFF_BEHAVIOR_TYPE (the ones this port uses) */
export const BBT = {
  CHANGE_ACCURACY: 14, CHANGE_AVOIDANCE: 15, CHANGE_CRITICAL_RATE: 16, CHANGE_CRITICAL_ATTACK: 17,
  CHANGE_ANTI_CRITICAL_RATE: 18, CHANGE_CRITICAL_DEFENCE: 19,
  CHANGE_HYPER_MODE: 27, SUPER_ARMOR: 28,
  CHANGE_FINAL_DAMAGE_MULTIPLIER_MELEE_ATTACK: 29, CHANGE_FINAL_DAMAGE_MULTIPLIER_RANGE_ATTACK: 30,
  CHANGE_FINAL_DEFENCE_MULTIPLIER: 31,
  EFFECT_SET_WITH_DAMAGE: 45,
} as const;

/** BUFF_CHANGE_TYPE */
export enum BuffChangeType { BCT_SWAP_VALUE = 0, BCT_FIX_VALUE = 1, BCT_RELATION_VALUE = 2, BCT_PERCENT = 3 }
/** BUFF_FINALIZER_TYPE */
export const BFT_TIME = 1;
/** BUFF_DURATION_TIME_TYPE */
export enum BuffDurationTimeType { BDTT_NONE = 0, BDTT_NORMAL_TIME = 1, BDTT_RANDOM_TIME = 2, BDTT_RELATION_HYPER_MODE_COUNT = 3 }
/** BUFF_DISPLAYER_TYPE */
export const BDT_RENDER_PARAM = 1, BDT_RENDER_PARAM_BY_UNIT_TYPE = 2;
/** BUFF_TEMPLET_ID / BUFF_FACTOR_ID of the hyper mode (CX2GameUnit::ApplyHyperModeBuff: factor 1, level 1) */
export const BTI_HYPER_MODE = 5, BFI_HYPER_MODE = 1;
/** CX2GageUI::PGUWO_ORB3: more orbs than this -> SetFullHyperMode */
export const PGUWO_ORB3 = 3;

/** ChangeStat behaviours whose FIX value scales with the level (MustUseOptionData) */
const OPTION_DATA_TYPES = new Set([11, 12, 13, 14, 15, 16, 20, 21]);
/** the ChangeStat behaviours: MAX_HP .. ADDITIONAL_DEFENCE, the final damage / defence / force-down multipliers, the attribute defences */
const STAT_TYPES = new Set<number>([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 29, 30, 31, 32, 33, 36, 37, 38, 39, 40, 41, 42]);

// ---------------------------------------------------------------------------
// data

/** one part of a BEHAVIOR / FINALIZER / DISPLAYER table: its enum number, name and parameters */
export interface BuffPart { type: number; name: string; params: unknown }

export interface BuffTempletData {
  id: number;
  isDebuff: boolean;
  isWorldBuff: boolean;
  /** ACCUMULATION_LIMIT (0: unlimited instances), ACCUMULATION_MULTIPLIER */
  accumulationLimit: number;
  accumulationMultiplier: number;
  registType: number;
  behaviors: BuffPart[];
  finalizers: BuffPart[];
  displayers: BuffPart[];
}

export interface BuffFactorData {
  id: number;
  templetId: number;
  /** RATE (per level) */
  rate: number[];
  ignoreRegist: boolean;
  behaviors: BuffPart[];
  finalizers: BuffPart[];
}

export interface BuffData {
  templets: Record<number, BuffTempletData>;
  factors: Record<number, BuffFactorData>;
  errors: string[];
}

export const BUFF_FILES = ["BattleFieldBuffTemplet.lua", "BattleFieldBuffFactor.lua"] as const;

/** a Lua value as plain JSON; D3DX value types become arrays */
function toPlain(v: LuaValue | unknown, depth = 0): unknown {
  if (v instanceof LuaTable) {
    if (depth > 16) return undefined;
    const n = v.length();
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, x] of v.entries()) { out[String(k)] = toPlain(x, depth + 1); count++; }
    if (n > 0 && count === n) return Array.from({ length: n }, (_, i) => out[String(i + 1)]);
    return out;
  }
  const d = (v as { data?: unknown } | null)?.data;
  const o = v instanceof EngineObject ? v : d instanceof EngineObject ? d : undefined;
  if (o) {
    const impl = o.impl as Record<string, number>;
    if (o.cls === "D3DXCOLOR") return [impl.r ?? 0, impl.g ?? 0, impl.b ?? 0, impl.a ?? 0];
    if (o.cls === "D3DXVECTOR3") return [impl.x ?? 0, impl.y ?? 0, impl.z ?? 0];
    if (o.cls === "D3DXVECTOR2") return [impl.x ?? 0, impl.y ?? 0];
    return undefined;
  }
  if (typeof v === "string") return decodeLuaString(v);
  if (typeof v === "number" || typeof v === "boolean") return v;
  return undefined;
}

const num = (v: unknown, d = 0) => (typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : d);
const nums = (v: unknown): number[] => (Array.isArray(v) ? v.map((x) => num(x)) : typeof v === "number" ? [v] : []);

/** the scripts' enum table (name -> number) inverted */
function enumNames(host: LuaHost, table: string): Map<number, string> {
  const t = host.vm.globals.getStr(table);
  const m = new Map<number, string>();
  if (t instanceof LuaTable) for (const [k, v] of t.entries()) if (typeof v === "number") m.set(v, decodeLuaString(String(k)));
  return m;
}

function parts(table: unknown, names: Map<number, string>): BuffPart[] {
  if (!table || typeof table !== "object") return [];
  const t = table as Record<string, unknown>;
  return nums(t.COMBINATION).map((type) => {
    const name = names.get(type) ?? `#${type}`;
    return { type, name, params: t[name] };
  });
}

/** Run the buff scripts on a client Lua state and collect the templets and factors. */
export function loadBuffData(host: LuaHost): BuffData {
  const out: BuffData = { templets: {}, factors: {}, errors: [] };
  const rawT: unknown[] = [], rawF: unknown[] = [];
  host.implement("CX2BuffTempletManager", {
    AddBuffTemplet_LUA: (_s: unknown, _a: unknown, raw: LuaValue[]) => { rawT.push(toPlain(raw[raw.length - 1])); return true; },
    AddBuffFactor_LUA: (_s: unknown, _a: unknown, raw: LuaValue[]) => { rawF.push(toPlain(raw[raw.length - 1])); return true; },
  } as never);
  for (const f of BUFF_FILES) {
    if (!host.assets.read(f)) { out.errors.push(`${f}: not found`); continue; }
    try { if (!host.loadLuaTinker(f)) out.errors.push(`${f}: LoadLuaTinker failed`); } catch (e) { out.errors.push(`${f}: ${String(e)}`); }
  }
  const bbt = enumNames(host, "BUFF_BEHAVIOR_TYPE"), bft = enumNames(host, "BUFF_FINALIZER_TYPE"), bdt = enumNames(host, "BUFF_DISPLAYER_TYPE");
  for (const r of rawT) {
    const t = r as Record<string, unknown>;
    if (!t || typeof t.BUFF_TEMPLET_ID !== "number") continue;
    out.templets[t.BUFF_TEMPLET_ID] = {
      id: t.BUFF_TEMPLET_ID, isDebuff: !!num(t.IS_DEBUF), isWorldBuff: !!num(t.IS_WORLD_BUFF),
      accumulationLimit: num(t.ACCUMULATION_LIMIT), accumulationMultiplier: num(t.ACCUMULATION_MULTIPLIER, 0),
      registType: num(t.REGIST_TYPE),
      behaviors: parts(t.BEHAVIOR, bbt), finalizers: parts(t.FINALIZER, bft), displayers: parts(t.DISPLAYER, bdt),
    };
  }
  for (const r of rawF) {
    const f = r as Record<string, unknown>;
    const b = f?.BUFF_FACTOR as Record<string, unknown> | undefined;
    if (!f || typeof f.BUFF_FACTOR_ID !== "number" || !b) continue;
    out.factors[f.BUFF_FACTOR_ID] = {
      id: f.BUFF_FACTOR_ID, templetId: num(b.BUFF_TEMPLET_ID), rate: nums(b.RATE), ignoreRegist: !!num(b.IGNORE_REGIST_FOR_RATE),
      behaviors: parts(b.BEHAVIOR, bbt), finalizers: parts(b.FINALIZER, bft),
    };
  }
  return out;
}

/** the templets and factors `factorIds` need (the viewer's part of the data) */
export function buffDataFor(d: BuffData, factorIds: Iterable<number>): BuffData {
  const out: BuffData = { templets: {}, factors: {}, errors: d.errors };
  for (const id of factorIds) {
    const f = d.factors[id];
    if (!f) continue;
    out.factors[id] = f;
    const t = d.templets[f.templetId];
    if (t) out.templets[t.id] = t;
  }
  return out;
}

// ---------------------------------------------------------------------------
// factors at a level

/** BUFF_FACTOR::Get*FactorToLevel: a per-level table's value (the last one past its end), a number as is */
const atLevel = (v: unknown, level: number): number => {
  if (Array.isArray(v)) return v.length ? num(v[Math.min(Math.max(1, level), v.length) - 1]) : 0;
  return num(v);
};

/** KBuffBehaviorFactor / KBuffFinalizerFactor: the values for one level */
export interface BuffFactorValues { type: number; values: number[] }

/** CX2BuffFactor for one level, with the game unit's values set (SetGameUnitBuffFactor) */
export interface BuffFactorInstance {
  factorId: number;
  templetId: number;
  level: number;
  behaviors: BuffFactorValues[];
  finalizers: BuffFactorValues[];
}

/** ParsingCombinationBehavior's value list for one behaviour at `level` */
function behaviorValues(p: BuffPart, level: number): number[] {
  const t = (p.params ?? {}) as Record<string, unknown>;
  if (STAT_TYPES.has(p.type)) {
    const ct = num(t.BUFF_CHANGE_TYPE) as BuffChangeType;
    switch (ct) {
      case BuffChangeType.BCT_SWAP_VALUE: return [ct, atLevel(t.SWAP_VALUE, level)];
      case BuffChangeType.BCT_FIX_VALUE: return [ct, atLevel(t.FIX_VALUE, level)];
      case BuffChangeType.BCT_RELATION_VALUE: return [ct, 0, num(t.BUFF_RELATION_TYPE), atLevel(t.MULTIPLIER, level)];
      case BuffChangeType.BCT_PERCENT: return [ct, atLevel(t.PERCENT, level)];
      default: return [ct];
    }
  }
  if (p.type === BBT.CHANGE_HYPER_MODE) { const h = num(t.HYPER_TIME); return h > 0 ? [h] : []; }
  if (p.type === BBT.EFFECT_SET_WITH_DAMAGE) return [num(t.NOT_USE) ? 1 : 0];
  return Array.isArray(p.params) ? nums(p.params) : [];
}

function finalizerValues(p: BuffPart, level: number): number[] {
  const t = (p.params ?? {}) as Record<string, unknown>;
  if (p.type !== BFT_TIME) return [];
  const dt = num(t.BUFF_DURATION_TIME_TYPE, BuffDurationTimeType.BDTT_NORMAL_TIME) as BuffDurationTimeType;
  switch (dt) {
    case BuffDurationTimeType.BDTT_NORMAL_TIME: return [dt, atLevel(t.NORMAL_TIME, level)];
    case BuffDurationTimeType.BDTT_RANDOM_TIME: {
      const r = t.RANDOM_TIME as Record<string, unknown> | unknown[] | undefined;
      const lv = Array.isArray(r) ? r[Math.min(Math.max(1, level), r.length) - 1] : r;
      const mm = (lv ?? {}) as Record<string, unknown>;
      return [dt, num(mm.MIN ?? (Array.isArray(lv) ? lv[0] : 0)), num(mm.MAX ?? (Array.isArray(lv) ? lv[1] : 0))];
    }
    case BuffDurationTimeType.BDTT_RELATION_HYPER_MODE_COUNT: return t.FORCE_TIME !== undefined ? [dt, atLevel(t.FORCE_TIME, level)] : [dt];
    default: return [dt];
  }
}

/** CX2BuffFactor at `level` + SetGameUnitBuffFactor( unit ) */
export function buffFactorInstance(f: BuffFactorData, level: number, unit: BuffUnit): BuffFactorInstance {
  const inst: BuffFactorInstance = {
    factorId: f.id, templetId: f.templetId, level,
    behaviors: f.behaviors.map((p) => ({ type: p.type, values: behaviorValues(p, level) })),
    finalizers: f.finalizers.map((p) => ({ type: p.type, values: finalizerValues(p, level) })),
  };
  // SetGameUnitBehavior
  for (const b of inst.behaviors) {
    if (b.type === BBT.CHANGE_HYPER_MODE && unit.hyper) {
      if (!b.values.length) b.values.push(unit.hyper.getHyperModeTime());
      b.values.push(unit.hyper.lastStateHyperModeCount);
    }
    // RELATION values (UpdateValueByRelationType) need the unit's other stats: not ported (0)
  }
  // SetGameUnitFinalizer
  for (const fin of inst.finalizers) {
    if (fin.type === BFT_TIME && fin.values[0] === BuffDurationTimeType.BDTT_RELATION_HYPER_MODE_COUNT && unit.hyper) {
      if (fin.values.length > 1) {
        unit.hyper.setForceHyperModeTime(fin.values[fin.values.length - 1]!);
        fin.values[fin.values.length - 1] = unit.hyper.getHyperModeTime();
      } else fin.values.push(unit.hyper.getHyperModeTime());
    }
  }
  return inst;
}

// ---------------------------------------------------------------------------
// the unit side

/** KBuffIdentity */
export interface BuffIdentity { templetId: number; unique: number }
export const identityKey = (b: BuffIdentity) => `${b.templetId}:${b.unique}`;

/** StBuffRenderParam: what a RENDER_PARAM displayer sets */
export interface BuffRenderParam {
  renderType: number;
  cartoonTexType: number;
  outlineWidth: number;
  outlineColor: [number, number, number, number];
  alphaBlend: boolean;
  /** color (the displayer's COLOR, default white) */
  color: [number, number, number, number];
}

/** what the hyper behaviour and finalizer use of a game unit */
export interface HyperModeUnit {
  /** GetHyperModeTime */
  getHyperModeTime(): number;
  readonly lastStateHyperModeCount: number;
  setForceHyperModeTime(t: number): void;
  setRemainHyperModeTime(t: number): void;
  setFullHyperMode(b: boolean): void;
  hyperModeBuffEffectStart(): void;
  hyperModeBuffEffectOnFrameMove(): void;
  hyperModeBuffEffectEnd(): void;
}

/** What the buffs need of a CX2GameUnit */
export interface BuffUnit {
  /** CX2Unit::UNIT_TYPE (UT_NONE 0 for NPCs: the BY_UNIT_TYPE displayers' common entry) */
  readonly unitType: number;
  /** GetUnitLevel */
  readonly level: number;
  /** GetRandomFloat for the RATE roll (0..1) */
  randomFloat(): number;
  /** the AdditionalStat a ChangeStat behaviour type changes (undefined: not ported) */
  additionalStat(bbt: number): AdditionalStat | undefined;
  readonly hyper?: HyperModeUnit;
  /** GetRemainHyperModeTime (EffectSetWithDamage's hyper flag) */
  readonly remainHyperModeTime: number;
  /** the state's power rate (EffectSetWithDamage) */
  readonly powerRate: number;
  playBuffEffectSet?(name: string, hyper: boolean, powerRate: number): unknown;
  stopBuffEffectSet?(handle: unknown): void;
}

abstract class Behavior {
  started = false;
  constructor(readonly part: BuffPart) {}
  get type(): number { return this.part.type; }
  abstract setFactor(f: BuffFactorInstance, unit: BuffUnit, t: BuffTemplet): boolean;
  frameMove(_unit: BuffUnit, _t: BuffTemplet, _dt: number): void {}
  doFinish(_unit: BuffUnit, _t: BuffTemplet): void {}
  protected values(f: BuffFactorInstance): number[] | undefined { return f.behaviors.find((b) => b.type === this.type)?.values; }
}

/** CX2BuffChangeStatBehaviorTemplet */
class ChangeStatBehavior extends Behavior {
  resultValue = 0;
  readonly changeType: BuffChangeType;
  readonly relationType: number;
  constructor(part: BuffPart) {
    super(part);
    const p = (part.params ?? {}) as Record<string, unknown>;
    this.changeType = num(p.BUFF_CHANGE_TYPE) as BuffChangeType;
    this.relationType = num(p.BUFF_RELATION_TYPE, 7);
  }
  /** GetValue( factor, unit, regist ) */
  value(v: number[], unit: BuffUnit, regist: number): number {
    const x = v[1] ?? 0;
    switch (this.changeType) {
      case BuffChangeType.BCT_SWAP_VALUE: return x;
      case BuffChangeType.BCT_FIX_VALUE: return OPTION_DATA_TYPES.has(this.type) ? x * (1.5 * (unit.level - 1) + 9.5) * (1 - regist) : x * (1 - regist);
      case BuffChangeType.BCT_RELATION_VALUE: return x * (v[3] ?? 0) * (1 - regist);
      case BuffChangeType.BCT_PERCENT: return x >= 1 ? x : x > 0 ? 1 - (1 - x) * (1 - regist) : x;
      default: return 0;
    }
  }
  setFactor(f: BuffFactorInstance, unit: BuffUnit, t: BuffTemplet): boolean {
    const v = this.values(f);
    if (!v || v[0] !== this.changeType) return false;
    if (this.changeType === BuffChangeType.BCT_RELATION_VALUE && v[2] !== this.relationType) return false;
    const regist = 0; // GetEnchantResist( REGIST_TYPE ) / EAR_MAX_VALUE: no enchant resists
    const nv = this.value(v, unit, regist);
    const stat = unit.additionalStat(this.type);
    if (this.started) {
      const before = t.accumulationCountNow;
      if (before > 0) {
        const m = t.data.accumulationMultiplier;
        if (m === 0) return false;
        if (this.changeType === BuffChangeType.BCT_FIX_VALUE || this.changeType === BuffChangeType.BCT_RELATION_VALUE) {
          const old = before <= 1 ? this.resultValue : this.resultValue / (1 + m * (before - 1));
          this.resultValue = Math.abs(nv) > Math.abs(old) ? nv : old;
          this.resultValue += this.resultValue * m * before;
        } else if (this.changeType === BuffChangeType.BCT_PERCENT) {
          this.resultValue = Math.max(0, 1 + (nv - 1) * (before + 1));
        }
      } else this.resultValue = Math.abs(nv) > Math.abs(this.resultValue) ? nv : this.resultValue;
      stat?.updateFactor(this.changeType, identityKey(t.identity), this.resultValue);
    } else {
      this.resultValue = nv;
      stat?.insertFactor(this.changeType, identityKey(t.identity), this.resultValue);
    }
    return true;
  }
  override doFinish(unit: BuffUnit, t: BuffTemplet): void { unit.additionalStat(this.type)?.eraseFactor(this.changeType, identityKey(t.identity)); }
}

/** CX2BuffChangeHyperModeBehaviorTemplet */
class ChangeHyperModeBehavior extends Behavior {
  hyperModeCount = 0;
  remainTime = 0;
  setFactor(f: BuffFactorInstance, unit: BuffUnit): boolean {
    const v = this.values(f);
    const h = unit.hyper;
    if (!v || !h) return false;
    if (this.hyperModeCount === 0) this.hyperModeCount = Math.max(this.hyperModeCount, Math.trunc(v[1] ?? 0));
    if (this.hyperModeCount > PGUWO_ORB3) h.setFullHyperMode(true);
    this.remainTime += v[0] ?? 0;
    h.setRemainHyperModeTime(this.remainTime);
    h.hyperModeBuffEffectStart();
    return true;
  }
  override frameMove(unit: BuffUnit, _t: BuffTemplet, dt: number): void {
    if (!(this.remainTime > 0)) return;
    this.remainTime = Math.max(this.remainTime - dt, 0);
    unit.hyper?.setRemainHyperModeTime(this.remainTime);
    unit.hyper?.hyperModeBuffEffectOnFrameMove();
  }
  override doFinish(unit: BuffUnit): void {
    unit.hyper?.setRemainHyperModeTime(0);
    unit.hyper?.hyperModeBuffEffectEnd();
  }
}

/** CX2BuffEffectSetWithDamageBehaviorTemplet: the templet's effect sets, played with the unit's hyper flag and power rate */
class EffectSetWithDamageBehavior extends Behavior {
  notUse = false;
  readonly handles: unknown[] = [];
  setFactor(f: BuffFactorInstance, unit: BuffUnit): boolean {
    const v = this.values(f);
    if (!v) return false;
    this.notUse = (v[0] ?? 0) > 0;
    if (!this.notUse && unit.playBuffEffectSet) {
      const names = Array.isArray(this.part.params) ? (this.part.params as unknown[]).filter((x): x is string => typeof x === "string") : [];
      for (const n of names) {
        const h = unit.playBuffEffectSet(n, unit.remainHyperModeTime > 0, unit.powerRate);
        if (h !== undefined) this.handles.push(h);
      }
    }
    return true;
  }
  override doFinish(unit: BuffUnit): void {
    for (const h of this.handles) unit.stopBuffEffectSet?.(h);
    this.handles.length = 0;
  }
}

/** a behaviour this port parses but does not run */
class IgnoredBehavior extends Behavior {
  setFactor(): boolean { return true; }
}

function makeBehavior(p: BuffPart): Behavior {
  if (STAT_TYPES.has(p.type)) return new ChangeStatBehavior(p);
  if (p.type === BBT.CHANGE_HYPER_MODE) return new ChangeHyperModeBehavior(p);
  if (p.type === BBT.EFFECT_SET_WITH_DAMAGE) return new EffectSetWithDamageBehavior(p);
  return new IgnoredBehavior(p);
}

/** CX2BuffTimeFinalizerTemplet (other finalizers: never finish by themselves) */
class Finalizer {
  durationTime = 0;
  reserved = false;
  readonly durationType: BuffDurationTimeType;
  constructor(readonly part: BuffPart) {
    this.durationType = num(((part.params ?? {}) as Record<string, unknown>).BUFF_DURATION_TIME_TYPE) as BuffDurationTimeType;
  }
  get isTime(): boolean { return this.part.type === BFT_TIME; }
  setFactor(f: BuffFactorInstance, unit: BuffUnit): boolean {
    if (!this.isTime) return true;
    const v = f.finalizers.find((x) => x.type === this.part.type)?.values;
    if (!v || v[0] !== this.durationType) return false;
    const regist = 0;
    switch (this.durationType) {
      case BuffDurationTimeType.BDTT_NORMAL_TIME: { const n = (v[1] ?? 0) * (1 - regist); this.durationTime = Math.max(this.durationTime, n); break; }
      case BuffDurationTimeType.BDTT_RELATION_HYPER_MODE_COUNT: this.durationTime += (v[1] ?? 0) * (1 - regist); break;
      case BuffDurationTimeType.BDTT_RANDOM_TIME: {
        const min = v[1] ?? 0, max = v[2] ?? 0, gap = Math.trunc(max - min);
        const n = (min + (Math.floor(unit.randomFloat() * 0x7fff) % (gap > 0 ? gap : 1))) * (1 - regist);
        this.durationTime = Math.max(this.durationTime, n);
        break;
      }
      default: return false;
    }
    // x GetReduceDebuffDurationRate( templet ): 1
    return true;
  }
  frameMove(_unit: BuffUnit, dt: number): void { if (this.isTime) this.durationTime -= dt; }
  didFinish(): boolean { return this.reserved || (this.isTime && !(this.durationTime > 0)); }
}

/** CX2BuffRenderParamDisplayerTemplet / ...ByUnitTypeDisplayerTemplet */
class Displayer {
  constructor(readonly part: BuffPart) {}
  /** the render param for a unit type (BY_UNIT_TYPE: its entry, else UT_NONE's) */
  renderParam(unitType: number): BuffRenderParam | undefined {
    const read = (t: Record<string, unknown>): BuffRenderParam => ({
      renderType: num(t.RENDER_TYPE), cartoonTexType: num(t.CARTOON_TEX_TYPE), outlineWidth: num(t.OUT_LINE_WIDE, 1),
      outlineColor: (Array.isArray(t.COLOR_OUT_LINE) ? t.COLOR_OUT_LINE : [0, 0, 0, 1]) as BuffRenderParam["outlineColor"],
      alphaBlend: !!num(t.ALPHA_BLEND), color: (Array.isArray(t.COLOR) ? t.COLOR : [1, 1, 1, 1]) as BuffRenderParam["color"],
    });
    if (this.part.type === BDT_RENDER_PARAM && this.part.params && typeof this.part.params === "object") return read(this.part.params as Record<string, unknown>);
    if (this.part.type !== BDT_RENDER_PARAM_BY_UNIT_TYPE || !Array.isArray(this.part.params)) return undefined;
    const list = this.part.params as Record<string, unknown>[];
    const e = list.find((x) => num(x.UNIT_TYPE) === unitType) ?? list.find((x) => num(x.UNIT_TYPE) === 0);
    return e ? read(e) : undefined;
  }
}

/** a CX2BuffTemplet instance on a unit */
export class BuffTemplet {
  readonly behaviors: Behavior[];
  readonly finalizers: Finalizer[];
  readonly displayers: Displayer[];
  accumulationCountNow = 0;
  finished = false;
  constructor(readonly data: BuffTempletData, readonly identity: BuffIdentity) {
    this.behaviors = data.behaviors.map(makeBehavior);
    this.finalizers = data.finalizers.map((p) => new Finalizer(p));
    this.displayers = data.displayers.map((p) => new Displayer(p));
  }
  /** CX2BuffTemplet::SetFactor */
  setFactor(f: BuffFactorInstance, unit: BuffUnit, mgr: BuffManager): boolean {
    for (const b of this.behaviors) {
      if (!b.setFactor(f, unit, this)) return false;
      b.started = true;
    }
    this.setFactorToFinalizers(f, unit);
    if (this.data.accumulationLimit > 1) this.accumulationCountNow++;
    for (const d of this.displayers) { const rp = d.renderParam(unit.unitType); if (rp) mgr.insertRenderParam(this.identity, rp); }
    return true;
  }
  setFactorToFinalizers(f: BuffFactorInstance, unit: BuffUnit): void { for (const fin of this.finalizers) fin.setFactor(f, unit); }
  /** CX2BuffTemplet::OnFrameMove */
  frameMove(unit: BuffUnit, dt: number): void {
    for (const b of this.behaviors) b.frameMove(unit, this, dt);
    for (const fin of this.finalizers) { fin.frameMove(unit, dt); if (fin.didFinish()) this.finished = true; }
  }
  /** the time left (the first time finalizer) */
  get durationTime(): number { return this.finalizers.find((f) => f.isTime)?.durationTime ?? 0; }
}

/** CX2GameUnit's buff part: m_vecBuffTempletPtr, SetBuffFactorToGameUnit, OnFrameMoveBuff, the buff render params */
export class BuffManager {
  readonly buffs: BuffTemplet[] = [];
  /** m_vecStBuffRenderParamPtr: (identity, param) in insertion order; the last one is applied */
  readonly renderParams: { key: string; param: BuffRenderParam }[] = [];
  /** bumped whenever the render params change (the renderer rebuilds its RenderParam) */
  renderParamVersion = 0;
  constructor(readonly data: BuffData | undefined, readonly unit: BuffUnit) {}

  get numBuff(): number { return this.buffs.filter((b) => !b.data.isDebuff).length; }
  get numDebuff(): number { return this.buffs.filter((b) => b.data.isDebuff).length; }
  find(templetId: number): BuffTemplet | undefined { return this.buffs.find((b) => b.identity.templetId === templetId); }

  /** SetBuffFactorToGameUnitByBuffFactorID( id, level ) */
  setBuffFactorById(factorId: number, level = 1): boolean {
    const f = this.data?.factors[factorId];
    return f ? this.setBuffFactor(f, level) : false;
  }

  /** CX2GameUnit::SetBuffFactorToGameUnit */
  setBuffFactor(f: BuffFactorData, level = 1): boolean {
    const td = this.data?.templets[f.templetId];
    if (!td) return false;
    const rate = f.rate.length ? f.rate[Math.min(level, f.rate.length) - 1] ?? f.rate[0]! : 1;
    if (rate < this.unit.randomFloat()) return false;
    // !IGNORE_REGIST_FOR_RATE: the regist roll (no enchant resists: always passes)
    const inst = buffFactorInstance(f, level, this.unit);
    const existing = this.find(td.id);
    const limit = td.accumulationLimit;
    if (limit === 0 || !existing) return this.pushNew(td, inst);
    if (limit === 1 || existing.accumulationCountNow < limit) return existing.setFactor(inst, this.unit, this);
    existing.setFactorToFinalizers(inst, this.unit);
    return true;
  }

  private pushNew(td: BuffTempletData, inst: BuffFactorInstance): boolean {
    const unique = td.accumulationLimit === 0 ? this.buffs.filter((b) => b.identity.templetId === td.id).length : 0;
    const t = new BuffTemplet(td, { templetId: td.id, unique });
    if (!t.setFactor(inst, this.unit, this)) return false;
    this.buffs.push(t);
    return true;
  }

  /** OnFrameMoveBuff */
  frameMove(dt: number): void {
    for (const b of [...this.buffs]) {
      b.frameMove(this.unit, dt);
      if (!b.finished) continue;
      for (const x of b.behaviors) x.doFinish(this.unit, b);
      this.eraseRenderParam(b.identity);
      this.buffs.splice(this.buffs.indexOf(b), 1);
    }
  }

  /** finish every buff (death / stage end: the finalizers' reserve) */
  finishAll(): void { for (const b of this.buffs) for (const f of b.finalizers) f.reserved = true; }

  insertRenderParam(id: BuffIdentity, param: BuffRenderParam): void {
    const key = identityKey(id);
    const i = this.renderParams.findIndex((r) => r.key === key);
    if (i >= 0) this.renderParams.splice(i, 1);
    this.renderParams.push({ key, param });
    this.renderParamVersion++;
  }
  eraseRenderParam(id: BuffIdentity): void {
    const key = identityKey(id);
    const i = this.renderParams.findIndex((r) => r.key === key);
    if (i < 0) return;
    this.renderParams.splice(i, 1);
    this.renderParamVersion++;
  }
  /** ApplyRenderParam: the last buff render param (undefined: the unit's own) */
  get renderParam(): BuffRenderParam | undefined { return this.renderParams[this.renderParams.length - 1]?.param; }
}
