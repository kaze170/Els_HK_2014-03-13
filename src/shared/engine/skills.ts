/**
 * The skill tables (X2Lib/X2SkillTree.cpp, CX2SkillTree::OpenScriptFile on SkillData.lua +
 * NewSkillTempletVer2.lua) and the parts of CX2GUUser's skill use that do not depend on a
 * character:
 *
 *  - AddSkillTemplet_LUA: m_eID, m_eType, m_wstrName, m_SkillCoolTime[level], m_MPConsumption
 *    [level], m_RequireCharacterLevel, m_ePowerRate (the power-rate table, default 0),
 *    m_eActiveSkillUseCondtion and every SA_* ability (per level);
 *  - AddSkillPowerRate_LUA: m_eID -> m_Value[level] (GetSkillPowerRateValue);
 *  - AddSkillTreeTemplet_LUA: unit class, skill, row / column, master level;
 *  - AddDefaultSkill_LUA: unit class -> the skills a new character has;
 *  - CX2GUUser::CheckSkillUseCondition (ACTIVE_SKILL_USE_CONDITION against the caller's
 *    ASUT_GROUND / ASUT_AIR);
 *  - which state a skill id starts for CX2GUElsword_SwordMan (SetEquippedSkillFunc's
 *    SI_SA_ES_* / SI_A_ES_* cases, first class only).
 *
 * The result is plain JSON (the viewer gets one unit class's part from GET /api/skills).
 */
import type { LuaHost } from "./luahost.ts";

/** CX2SkillTree::SKILL_TYPE */
export enum SkillType {
  ST_NONE = 0, ST_PASSIVE_PHYSIC_ATTACK = 1, ST_PASSIVE_MAGIC_ATTACK = 2, ST_PASSIVE_MAGIC_DEFENCE = 3, ST_PASSIVE_PHYSIC_DEFENCE = 4,
  ST_BUFF = 5, ST_ACTIVE = 6, ST_SPECIAL_ACTIVE = 7, ST_PASSIVE = 8,
}

/** CX2SkillTree::ACTIVE_SKILL_USE_CONDITION */
export enum SkillUseCondition { ASUC_NONE = 0, ASUC_GROUND = 1, ASUC_AIR = 2, ASUC_ANYTIME = 3, ASUC_AIR_ONLY = 4, ASUC_ANYTIME_EXCEPT_AIR = 5 }

/** CX2SkillTree::ACTIVE_SKILL_USE_TYPE (what SpecialAttackEventProcess is called with) */
export enum SkillUseType { ASUT_GROUND = 0, ASUT_AIR = 1 }

export interface SkillTemplet {
  id: number;
  type: SkillType;
  name: string;
  /** m_SkillCoolTime[level - 1] (seconds) */
  coolTime: number[];
  /** m_MPConsumption[level - 1] */
  mp: number[];
  requireLevel: number[];
  /** m_ePowerRate: index into the power-rate tables */
  powerRateType: number;
  useCondition: SkillUseCondition;
  /** SA_* abilities by level */
  abilities: Record<string, number[]>;
  /** m_iWOSType (m_usWOSType): the way of the sword type — 1 destruction, 2 vigor (0 none) */
  wosType: number;
  /** m_wstrIconTextureName / m_wstrIconTexturePieceName: the slot icon (TET piece) */
  iconTexture?: string;
  iconPiece?: string;
  /** m_bShowSkillLevel: the slot shows the skill level */
  showSkillLevel?: boolean;
}

export interface SkillTreeEntry { unitClass: number; skillId: number; row: number; column: number; masterLevel: number }

export interface SkillData {
  templets: Record<number, SkillTemplet>;
  /** AddSkillPowerRate_LUA m_eID -> m_Value */
  powerRates: Record<number, number[]>;
  tree: SkillTreeEntry[];
  /** AddDefaultSkill_LUA: unit class -> skill ids (0s dropped) */
  defaults: Record<number, number[]>;
  errors: string[];
}

export const SKILL_FILES = ["SkillData.lua", "NewSkillTempletVer2.lua"] as const;

const nums = (v: unknown): number[] => (Array.isArray(v) ? v.map((x) => (typeof x === "number" ? x : Number(x) || 0)) : typeof v === "number" ? [v] : []);

/**
 * Run the skill scripts on a client Lua state created with `record: true` and collect what they
 * register (the CX2SkillTree loaders are left unimplemented: their recorded calls carry the table
 * each script passes).
 */
export function loadSkillData(host: LuaHost): SkillData {
  const out: SkillData = { templets: {}, powerRates: {}, tree: [], defaults: {}, errors: [] };
  const first = host.calls.length;
  for (const f of SKILL_FILES) {
    if (!host.assets.read(f)) { out.errors.push(`${f}: not found`); continue; }
    try { if (!host.loadLuaTinker(f)) out.errors.push(`${f}: LoadLuaTinker failed`); } catch (e) { out.errors.push(`${f}: ${String(e)}`); }
  }
  for (const c of host.calls.slice(first)) {
    if (c.cls !== "CX2SkillTree") continue;
    const a = c.args[0] as Record<string, unknown> | unknown[] | undefined;
    switch (c.method) {
      case "AddSkillTemplet_LUA": {
        const t = a as Record<string, unknown>;
        if (!t || typeof t.m_eID !== "number") break;
        const abilities: Record<string, number[]> = {};
        for (const [k, v] of Object.entries(t)) if (k.startsWith("SA_")) abilities[k] = nums(v);
        out.templets[t.m_eID] = {
          id: t.m_eID, type: (t.m_eType as number) ?? 0, name: String(t.m_wstrName ?? ""),
          coolTime: nums(t.m_SkillCoolTime), mp: nums(t.m_MPConsumption), requireLevel: nums(t.m_RequireCharacterLevel),
          powerRateType: (t.m_ePowerRate as number) ?? 0, useCondition: (t.m_eActiveSkillUseCondtion as number) ?? 0, abilities,
          wosType: typeof t.m_usWOSType === "number" ? t.m_usWOSType : 0,
          iconTexture: typeof t.m_wstrIconTextureName === "string" ? t.m_wstrIconTextureName : undefined,
          iconPiece: typeof t.m_wstrIconTexturePieceName === "string" ? t.m_wstrIconTexturePieceName : undefined,
          showSkillLevel: t.m_bShowSkillLevel === true || t.m_bShowSkillLevel === 1 ? true : undefined,
        };
        break;
      }
      case "AddSkillPowerRate_LUA": {
        const t = a as Record<string, unknown>;
        if (t && typeof t.m_eID === "number") out.powerRates[t.m_eID] = nums(t.m_Value);
        break;
      }
      case "AddSkillTreeTemplet_LUA": {
        const t = a as Record<string, number>;
        if (t) out.tree.push({ unitClass: t.m_eUnitClass ?? 0, skillId: t.m_iSkillID ?? 0, row: t.m_iRowIndex ?? 0, column: t.m_iColumnIndex ?? 0, masterLevel: t.m_iMasterLevel ?? 0 });
        break;
      }
      case "AddDefaultSkill_LUA": {
        const v = nums(Array.isArray(a) ? a : c.args);
        if (v.length) out.defaults[v[0]!] = v.slice(1).filter((x) => x > 0);
        break;
      }
    }
  }
  return out;
}

/** One unit class's part: its tree's templets (+ `extra` ids), its defaults and the power-rate tables. */
export function skillDataForClass(d: SkillData, unitClass: number, extra: Iterable<number> = []): SkillData {
  const tree = d.tree.filter((t) => t.unitClass === unitClass);
  const ids = new Set([...tree.map((t) => t.skillId), ...(d.defaults[unitClass] ?? []), ...extra]);
  const templets: Record<number, SkillTemplet> = {};
  for (const id of ids) if (d.templets[id]) templets[id] = d.templets[id]!;
  return { templets, powerRates: d.powerRates, tree, defaults: { [unitClass]: d.defaults[unitClass] ?? [] }, errors: d.errors };
}

const at = (list: number[], level: number) => list[Math.min(Math.max(1, level), list.length) - 1] ?? 0;

/** SkillTemplet::GetSkillCoolTimeValue( level ) */
export function skillCoolTime(t: SkillTemplet, level: number): number { return at(t.coolTime, level); }
/** SkillTemplet::GetSkillMPConsumptionValue( level ) */
export function skillMP(t: SkillTemplet, level: number): number { return at(t.mp, level); }
/** SkillTemplet::GetSkillAbilityValue( SA_*, level ) (0 without that ability) */
export function skillAbility(t: SkillTemplet, name: string, level: number): number { const v = t.abilities[name]; return v ? at(v, level) : 0; }
/** SkillTemplet::GetSkillPowerRateValue( level ): the m_ePowerRate table's value (1 without a table) */
export function skillPowerRate(d: Pick<SkillData, "powerRates">, t: SkillTemplet, level: number): number {
  const v = d.powerRates[t.powerRateType];
  return v && v.length ? at(v, level) : 1;
}

/**
 * CX2GUUser::CheckSkillUseCondition: called from the air (ASUT_AIR) only ASUC_AIR / ASUC_AIR_ONLY
 * skills start; called on the ground everything but ASUC_AIR_ONLY and ASUC_ANYTIME does (the
 * client's switch, as written).
 */
export function checkSkillUseCondition(use: SkillUseType, t: SkillTemplet): boolean {
  switch (use) {
    case SkillUseType.ASUT_AIR:
      return t.useCondition === SkillUseCondition.ASUC_AIR || t.useCondition === SkillUseCondition.ASUC_AIR_ONLY;
    case SkillUseType.ASUT_GROUND:
      return !(t.useCondition === SkillUseCondition.ASUC_AIR_ONLY || t.useCondition === SkillUseCondition.ASUC_ANYTIME);
    default:
      return true;
  }
}

/** CX2Unit::UNIT_CLASS of the first Elsword */
export const UC_ELSWORD_SWORDMAN = 1;

/**
 * CX2GUElsword_SwordMan::SetEquippedSkillFunc for the skills usersim.ts runs: skill id -> the
 * state table it starts (the _HYPER table is the same name + "_HYPER").
 */
export const ELSWORD_SKILL_STATES: Readonly<Record<number, string>> = {
  1000: "ESSI_SI2_ES_FATAL_FURY",
  1001: "ESSI_SI2_ES_FLAME_GEYSER",
  1200: "ESSI_SI1_ES_MEGA_SLASH",
  1201: "ESSI_SI1_ES_ASSAULT_SLASH",
  1204: "ESSI_SI_A_ES_KICK",
  1206: "ESSI_A_ES_SWORD_WAVE",
};

/**
 * The slots A S D C of the viewer / gpusnap: MEGA_SLASH, FLAME_GEYSER, SWORD_WAVE, FATAL_FURY
 * (all in the first Elsword's tree; KICK 1204 is not in it but its state is the SwordMan's).
 */
export const ELSWORD_DEFAULT_SLOTS: readonly number[] = [1200, 1001, 1206, 1000];
