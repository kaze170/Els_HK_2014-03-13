/**
 * The way of the sword (검의 길 / 劍之道, ELSWORD_WAY_OF_SWORD): Elsword's gauge between vigor
 * (활력 / 活力) and destruction (파괴 / 破壞).
 *
 * CX2DamageManager::OpenWayOfSwordScript reads WayOfSword.lua's WAY_OF_SWORD table (the C++
 * defaults below are only for keys the script lacks); CalcWayOfSwordPoint /
 * CalcWayOfSwordPointOnDamageReact turn a hit into way-of-sword points (WSP), CalcVigorMpUpOnAttack /
 * OnDamageReact scale the MP gains in vigor, and CX2GUElsword_SwordMan::GetFinalDamage_WayOfSword
 * raises destruction attacks' damage in destruction. The unit side (the state machine, the effect
 * sets, the destruction rage) is in usersim.ts.
 */
import type { LuaHost } from "./luahost.ts";
import { LuaTable } from "../lua/index.ts";

/** CX2GUElsword_SwordMan::WAY_OF_SWORD_STATE */
export enum WayOfSwordState { DESTRUCTION = -2, TOWARD_DESTRUCTION = -1, CENTER = 0, TOWARD_VIGOR = 1, VIGOR = 2 }

/** CX2DamageManager::WAY_OF_SWORD_TYPE (DAMAGE_DATA's WAY_OF_SWORD_TYPE) */
export enum WayOfSwordType {
  NONE = 0, VIGOR_NORMAL, VIGOR_ACTIVE, VIGOR_SPECIAL, DESTRUCTION_NORMAL, DESTRUCTION_ACTIVE, DESTRUCTION_SPECIAL,
}

/** CX2SkillTree::SkillTemplet::m_iWOSType (m_usWOSType): CX2GUUser::WSS_DESTRUCTION 1 / WSS_VIGOR 2 */
export const WOS_SKILL_DESTRUCTION = 1;
export const WOS_SKILL_VIGOR = 2;

/** CX2DamageManager::WayOfSwordConstTable (WayOfSword.lua's keys) */
export interface WayOfSwordConsts {
  SkillTypeConst_VigorCommand: number;
  SkillTypeConst_VigorActive: number;
  SkillTypeConst_VigorSpecialActive: number;
  SkillTypeConst_DestCommand: number;
  SkillTypeConst_DestActive: number;
  SkillTypeConst_DestSpecialActive: number;
  SkillTypeConst_DamageReact: number;
  StateConst_DestSkill_TowardVigorState: number;
  StateConst_VigorSkill_TowardVigorState: number;
  StateConst_DestSkill_TowardDestState: number;
  StateConst_VigorSkill_TowardDestState: number;
  StateConst_DestSkill_InVigorState: number;
  StateConst_VigorSkill_InVigorState: number;
  StateConst_DestSkill_InDestState: number;
  StateConst_VigorSkill_InDestState: number;
  StateConst_DestSkill_CenterState: number;
  StateConst_VigorSkill_CenterState: number;
  StateConst_DamageReact_TowardVigorState: number;
  /** (sic: the script's key) */
  StateConst_DamageReact_TowrdDestState: number;
  StateConst_DamageReact_InVigorState: number;
  StateConst_DamageReact_InDestState: number;
  StateConst_DamageReact_CenterState: number;
  GameModeConst_NPC_Hit: number;
  GameModeConst_PVP_Hit: number;
  Const_VigorStateThreshold: number;
  Const_DestStateThreshold: number;
  Const_DestRageWSPGain: number;
}

/** OpenWayOfSwordScript's LUA_GET_VALUE defaults */
export const WAY_OF_SWORD_DEFAULTS: Readonly<WayOfSwordConsts> = {
  SkillTypeConst_VigorCommand: -96, SkillTypeConst_VigorActive: -160, SkillTypeConst_VigorSpecialActive: -72,
  SkillTypeConst_DestCommand: 96, SkillTypeConst_DestActive: 160, SkillTypeConst_DestSpecialActive: 72,
  SkillTypeConst_DamageReact: 10,
  StateConst_DestSkill_TowardVigorState: 1, StateConst_VigorSkill_TowardVigorState: 0.1,
  StateConst_DestSkill_TowardDestState: 0.1, StateConst_VigorSkill_TowardDestState: 1,
  StateConst_DestSkill_InVigorState: 0, StateConst_VigorSkill_InVigorState: 1.5,
  StateConst_DestSkill_InDestState: 1.5, StateConst_VigorSkill_InDestState: 0,
  StateConst_DestSkill_CenterState: 1, StateConst_VigorSkill_CenterState: 1,
  StateConst_DamageReact_TowardVigorState: 0.33, StateConst_DamageReact_TowrdDestState: -0.33,
  StateConst_DamageReact_InVigorState: 0, StateConst_DamageReact_InDestState: 0, StateConst_DamageReact_CenterState: 0,
  GameModeConst_NPC_Hit: 1, GameModeConst_PVP_Hit: 1.5,
  Const_VigorStateThreshold: 4800, Const_DestStateThreshold: -4800,
  Const_DestRageWSPGain: 1500,
};

export const WAY_OF_SWORD_FILE = "WayOfSword.lua";

/**
 * OpenWayOfSwordScript: LoadLuaTinker + LoadAndDoMemory( WayOfSword.lua ) and its WAY_OF_SWORD
 * table over the defaults (undefined: no such script / table).
 */
export function loadWayOfSword(host: LuaHost): WayOfSwordConsts | undefined {
  if (!host.assets.read(WAY_OF_SWORD_FILE)) return undefined;
  if (!host.loadLuaTinker(WAY_OF_SWORD_FILE)) return undefined;
  const env = host.loadManager(WAY_OF_SWORD_FILE);
  const t = env?.getStr("WAY_OF_SWORD") ?? host.vm.globals.getStr("WAY_OF_SWORD");
  if (!(t instanceof LuaTable)) return undefined;
  const out: WayOfSwordConsts = { ...WAY_OF_SWORD_DEFAULTS };
  for (const k of Object.keys(out) as (keyof WayOfSwordConsts)[]) {
    const v = t.getStr(k);
    if (typeof v === "number") out[k] = v;
  }
  return out;
}

const isVigorType = (t: number) => t === WayOfSwordType.VIGOR_NORMAL || t === WayOfSwordType.VIGOR_ACTIVE || t === WayOfSwordType.VIGOR_SPECIAL;

/**
 * CalcWayOfSwordPoint: damage rate (DAMAGE's PHYSIC + MAGIC) x skill-type const x state const
 * (x the game-mode const, 1: BALANCE_PATCH_20120329).
 */
export function calcWayOfSwordPoint(c: WayOfSwordConsts, type: number, damageRate: number, state: number): number {
  let skill = 0;
  switch (type) {
    case WayOfSwordType.VIGOR_NORMAL: skill = c.SkillTypeConst_VigorCommand; break;
    case WayOfSwordType.VIGOR_ACTIVE: skill = c.SkillTypeConst_VigorActive; break;
    case WayOfSwordType.VIGOR_SPECIAL: skill = c.SkillTypeConst_VigorSpecialActive; break;
    case WayOfSwordType.DESTRUCTION_NORMAL: skill = c.SkillTypeConst_DestCommand; break;
    case WayOfSwordType.DESTRUCTION_ACTIVE: skill = c.SkillTypeConst_DestActive; break;
    case WayOfSwordType.DESTRUCTION_SPECIAL: skill = c.SkillTypeConst_DestSpecialActive; break;
    default: skill = 0;
  }
  const v = isVigorType(type);
  let st = 0;
  switch (state) {
    case WayOfSwordState.DESTRUCTION: st = v ? c.StateConst_VigorSkill_InDestState : c.StateConst_DestSkill_InDestState; break;
    case WayOfSwordState.TOWARD_DESTRUCTION: st = v ? c.StateConst_VigorSkill_TowardDestState : c.StateConst_DestSkill_TowardDestState; break;
    case WayOfSwordState.CENTER: st = v ? c.StateConst_VigorSkill_CenterState : c.StateConst_DestSkill_CenterState; break;
    case WayOfSwordState.TOWARD_VIGOR: st = v ? c.StateConst_VigorSkill_TowardVigorState : c.StateConst_DestSkill_TowardVigorState; break;
    case WayOfSwordState.VIGOR: st = v ? c.StateConst_VigorSkill_InVigorState : c.StateConst_DestSkill_InVigorState; break;
    default: st = 0;
  }
  return damageRate * skill * st * 1;
}

/** CalcWayOfSwordPointOnDamageReact: the damage-react const x state const (the damage does not matter) */
export function calcWayOfSwordPointOnDamageReact(c: WayOfSwordConsts, state: number): number {
  let st = 0;
  switch (state) {
    case WayOfSwordState.DESTRUCTION: st = c.StateConst_DamageReact_InDestState; break;
    case WayOfSwordState.TOWARD_DESTRUCTION: st = c.StateConst_DamageReact_TowrdDestState; break;
    case WayOfSwordState.CENTER: st = c.StateConst_DamageReact_CenterState; break;
    case WayOfSwordState.TOWARD_VIGOR: st = c.StateConst_DamageReact_TowardVigorState; break;
    case WayOfSwordState.VIGOR: st = c.StateConst_DamageReact_InVigorState; break;
    default: st = 0;
  }
  return c.SkillTypeConst_DamageReact * st * 1;
}

/** CalcVigorMpUpOnAttack: in vigor, vigor commands x3, vigor actives / specials x4 */
export function calcVigorMpUpOnAttack(type: number, state: number): number {
  if (state !== WayOfSwordState.VIGOR) return 1;
  if (type === WayOfSwordType.VIGOR_NORMAL) return 3;
  if (type === WayOfSwordType.VIGOR_ACTIVE || type === WayOfSwordType.VIGOR_SPECIAL) return 4;
  return 1;
}

/** CalcVigorMpUpOnDamageReact: x2 in vigor */
export const calcVigorMpUpOnDamageReact = (state: number): number => (state === WayOfSwordState.VIGOR ? 2 : 1);

/** CX2GUElsword_SwordMan::GetFinalDamage_WayOfSword: in destruction, destruction commands x2, actives / specials x1.5 */
export function finalDamageWayOfSword(type: number, state: number): number {
  if (state !== WayOfSwordState.DESTRUCTION) return 1;
  if (type === WayOfSwordType.DESTRUCTION_NORMAL) return 2;
  if (type === WayOfSwordType.DESTRUCTION_ACTIVE || type === WayOfSwordType.DESTRUCTION_SPECIAL) return 1.5;
  return 1;
}

/** WayOfSwordStateChange's point -> state (the thresholds, else the sign) */
export function wayOfSwordStateOf(c: WayOfSwordConsts, point: number): WayOfSwordState {
  if (point >= c.Const_VigorStateThreshold) return WayOfSwordState.VIGOR;
  if (point <= c.Const_DestStateThreshold) return WayOfSwordState.DESTRUCTION;
  if (point > 0) return WayOfSwordState.TOWARD_VIGOR;
  if (point < 0) return WayOfSwordState.TOWARD_DESTRUCTION;
  return WayOfSwordState.CENTER;
}

/** CKTDGXRenderer::CTT_SKYBLUE / CTT_SCARLET (CommonRender_Prepare in vigor / destruction) */
export const CTT_SKYBLUE = 8;
export const CTT_SCARLET = 9;

/** the HUD's names for WayOfSwordState */
export const WAY_OF_SWORD_STATE_NAMES: Readonly<Record<number, string>> = {
  [WayOfSwordState.DESTRUCTION]: "破壞", [WayOfSwordState.TOWARD_DESTRUCTION]: "趨向破壞", [WayOfSwordState.CENTER]: "中立",
  [WayOfSwordState.TOWARD_VIGOR]: "趨向活力", [WayOfSwordState.VIGOR]: "活力",
};

/** a text gauge for the HUD: destruction (left, red) ◆ vigor (right, blue), `half` cells each side */
export function wayOfSwordGauge(point: number, threshold: number, half = 8): string {
  const n = Math.round((Math.max(-threshold, Math.min(threshold, point)) / (threshold || 1)) * half);
  const left = Array.from({ length: half }, (_, i) => (n < 0 && i >= half + n ? "■" : "□")).join("");
  const right = Array.from({ length: half }, (_, i) => (n > 0 && i < n ? "■" : "□")).join("");
  return `破${left}◆${right}活`;
}
