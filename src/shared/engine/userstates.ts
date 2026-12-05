/**
 * A user character's state tables (CX2GUUser::InitState* -> m_LuaManager.MakeTableReference(
 * "ESSI_...", stateID) on the character script, e.g. Elsword_SwordMan.lua), as
 * CommonStateStartFuture / CommonStateStart / CommonStateEnd read them each time a state starts:
 *
 *  - ANIM_NAME, PLAY_TYPE (default XAP_ONE_WAIT), TRANSITION, ANIM_SPEED;
 *  - LAND_CONNECT / APPLY_ANIM_MOVE (default true), CAN_PASS_UNIT / CAN_PUSH_UNIT;
 *  - SPEED_X / SPEED_Y (only when present), PASSIVE_SPEED_X / _Y, SPEED_TIME%d;
 *  - INVINCIBLE = { start, end } (animation time), SUPER_ARMOR, SUPER_ARMOR_TIME%d;
 *  - ATTACK_TIME%d = { start, end, projectile sequence }, DAMAGE_DATA (npchit.ts readDamageData),
 *    ENABLE_ATTACK_BOX / DISABLE_ATTACK_BOX (applied at start, reverted at the end);
 *  - EVENT_PROCESS_TIME%d = { key input start, key input end, state change } (m_fEventTime);
 *  - SOUND_PLAY%d = { time, name, rate }, FLIP_DIR_END;
 *  - SKILL_CANCEL_AFTER / WALK_CANCEL_AFTER / DASH_CANCEL_AFTER (default 9999), STOP_OTHER_UNIT%d
 *    = { anim time, stop time };
 *  - the effect sets (LoadEffectSetFromScript): EFFECT_SET_LIST / EFFECT_SET_LIST_EX,
 *    DELETE_EFFECT_SET_ON_STATE_END / _DAMAGE_REACT / _DIE / _CUSTOM_STATE, HYPER_EFFECT_SET,
 *    EFFECT_SET_LIFE_TIME;
 * plus INIT_PHYSIC and INIT_SYSTEM's UNIT_WIDTH / UNIT_HEIGHT. The result is plain JSON (the
 * viewer gets it from GET /api/userscript/<file>).
 */
import type { SlashTraceTime, SlashTraceType } from "./slashtrace.ts";
import { KLuaManager } from "./kluamanager.ts";
import { readDamageData, type DamageData } from "./npchit.ts";
import { readEffectSetList, XAnimPlayType, type NPCEffectSetToPlay } from "./npcstates.ts";
import type { LuaValue } from "../lua/types.ts";
import type { LuaVM } from "../lua/vm.ts";

export interface UserSoundPlay { time: number; name: string; rate: number }
export interface UserEventTime { keyInputStart: number; keyInputEnd: number; stateChange: number }

export interface UserState {
  name: string;
  animName: string;
  playType: XAnimPlayType;
  transition: boolean;
  animSpeed: number;
  landConnect: boolean;
  applyAnimMove: boolean;
  canPassUnit: boolean;
  canPushUnit: boolean;
  speedX?: number;
  speedY?: number;
  passiveSpeedX: number;
  passiveSpeedY: number;
  /** SPEED_TIME%d = { x, y, anim time, flag (1 add, 2 set, 3 passive) } */
  speedTime: { x: number; y: number; time: number; flag: number }[];
  /** INVINCIBLE = { start, end } (-1: unset) */
  invincible: [number, number];
  superArmor: boolean;
  superArmorTimes: { start: number; end: number }[];
  attackTimes: { start: number; end: number; projSeqName: string }[];
  damageData?: DamageData;
  enableAttackBox: string[];
  disableAttackBox: string[];
  eventTimes: UserEventTime[];
  sounds: UserSoundPlay[];
  flipDirEnd: boolean;
  /** m_fSkillCancelAfter / m_fWalkCancelAfter / m_fDashCancelAfter (9999: never) */
  skillCancelAfter: number;
  walkCancelAfter: number;
  dashCancelAfter: number;
  /** STOP_OTHER_UNIT%d = { anim time, stop time } */
  stopOtherUnit: { time: number; stopTime: number }[];
  /** EFFECT_SET_LIST(_EX), sorted by start time; deleteConditions: UserEffectSetDelete */
  effectSets: NPCEffectSetToPlay[];
  deleteEffectSetOnStateEnd: boolean;
  deleteEffectSetOnDamageReact: boolean;
  deleteEffectSetOnDie: boolean;
  deleteEffectSetOnCustomState: boolean;
  hyperEffectSet: boolean;
  effectSetLifeTime: number;
  /** SLASH_TRACE = { start, end, type } (weapon 0) and SLASH_TRACE%d = { start, end, weapon, type }: animation-time windows of the sword trail */
  slashTraces: Record<number, SlashTraceTime>;
  /** SLASH_TRACE_TIP_WIDE (default 4) */
  slashTraceTipWide: number;
}

/** CX2GameUnit::EFFECT_SET_DELETE_CONDITION (EFFECT_SET_LIST_EX's third and later values) */
export enum UserEffectSetDelete { ESDC_NONE = 0, ESDC_DAMAGE_REACT = 1, ESDC_STATE_END = 2, ESDC_DIE = 3, ESDC_CUSTOM_STATE = 4 }

export interface UserPhysic {
  reloadAccel: number;
  gAccel: number;
  maxGSpeed: number;
  walkSpeed: number;
  runSpeed: number;
  jumpSpeed: number;
  dashJumpSpeed: number;
}

export interface UserScript {
  file: string;
  physic: UserPhysic;
  unitWidth: number;
  unitHeight: number;
  /** INIT_COMPONENT's MAX_HYPER_MODE_TIME (CX2GameUnit::SetMaxHyperModeTime, default 30) */
  maxHyperModeTime: number;
  /** by table name (ESSI_WAIT, ...) */
  states: Record<string, UserState>;
  /** requested tables the script does not have */
  missing: string[];
}

/**
 * The tables CX2GUElsword_SwordMan (UC_ELSWORD_SWORDMAN) registers for the states usersim.ts
 * runs: the common states (InitStateCommon), the basic moves and the first-class combos.
 */
export const ELSWORD_SWORDMAN_STATES: readonly string[] = [
  "ESSI_START", "ESSI_WAIT", "ESSI_WALK", "ESSI_JUMP_READY", "ESSI_JUMP_UP", "ESSI_JUMP_DOWN", "ESSI_JUMP_LANDING",
  "ESSI_DASH", "ESSI_DASH_END", "ESSI_DASH_JUMP", "ESSI_DASH_JUMP_LANDING", "ESSI_DASH_JUMP_POWER_LANDING",
  "ESSI_DAMAGE_GROGGY", "ESSI_DAMAGE_SMALL_FRONT", "ESSI_DAMAGE_SMALL_BACK", "ESSI_DAMAGE_BIG_FRONT", "ESSI_DAMAGE_BIG_BACK",
  "ESSI_DAMAGE_DOWN_FRONT", "ESSI_DAMAGE_DOWN_BACK", "ESSI_DAMAGE_STANDUP_FRONT", "ESSI_DAMAGE_STANDUP_BACK",
  "ESSI_DAMAGE_AIR_SMALL", "ESSI_DAMAGE_AIR_DOWN", "ESSI_DAMAGE_AIR_DOWN_INVINCIBLE", "ESSI_DAMAGE_AIR_DOWN_LANDING",
  "ESSI_DAMAGE_AIR_FALL", "ESSI_DAMAGE_AIR_UP", "ESSI_DAMAGE_AIR_FLY_FRONT", "ESSI_DAMAGE_AIR_FLY_BACK",
  "ESSI_STANDUP_ROLLING_FRONT_FRONT", "ESSI_STANDUP_ROLLING_FRONT_BACK", "ESSI_STANDUP_ROLLING_BACK_FRONT", "ESSI_STANDUP_ROLLING_BACK_BACK",
  "ESSI_STANDUP_ATTACK_FRONT", "ESSI_STANDUP_ATTACK_BACK", "ESSI_DIE_FRONT", "ESSI_DIE_BACK",
  "ESSI_COMBO_Z1", "ESSI_COMBO_Z2", "ESSI_COMBO_Z3", "ESSI_COMBO_Z4", "ESSI_COMBO_Z4a",
  "ESSI_COMBO_X1", "ESSI_COMBO_X2", "ESSI_COMBO_X3", "ESSI_COMBO_X3a",
  "ESSI_DASH_COMBO_Z1", "ESSI_DASH_COMBO_Z2", "ESSI_DASH_ATTACK_X", "ESSI_JUMP_ATTACK_Z", "ESSI_JUMP_ATTACK_X",
  "ESSI_DASH_JUMP_COMBO_Z1", "ESSI_DASH_JUMP_COMBO_Z2", "ESSI_DASH_JUMP_COMBO_Z3", "ESSI_DASH_JUMP_COMBO_Z3_LANDING",
  "ESSI_DASH_JUMP_COMBO_X1", "ESSI_DASH_JUMP_COMBO_X2", "ESSI_DASH_JUMP_COMBO_X2_LANDING",
  // the skills (skills.ts ELSWORD_SKILL_STATES)
  "ESSI_SI2_ES_FATAL_FURY", "ESSI_SI2_ES_FLAME_GEYSER", "ESSI_SI1_ES_MEGA_SLASH", "ESSI_SI1_ES_ASSAULT_SLASH",
  "ESSI_SI_A_ES_KICK", "ESSI_A_ES_SWORD_WAVE",
  // hyper mode (USI_HYPER_MODE) and the skills' _HYPER tables (KICK / SWORD_WAVE's hyper states reuse the normal tables)
  "ESSI_HYPER_MODE",
  "ESSI_SI2_ES_FATAL_FURY_HYPER", "ESSI_SI2_ES_FLAME_GEYSER_HYPER", "ESSI_SI1_ES_MEGA_SLASH_HYPER", "ESSI_SI1_ES_ASSAULT_SLASH_HYPER",
  // the way of the sword (ELSWORD_WAY_OF_SWORD): the vigor / destruction wait and the destruction rage
  "ESSI_SWORD_WAIT", "ESSI_DESTRUCTION_RAGE",
];

function names(L: KLuaManager, key: string): string[] {
  const out: string[] = [];
  if (L.beginTable(key)) {
    for (let i = 1; ; i++) { const s = L.string(i); if (s === undefined) break; out.push(s); }
    L.endTable();
  }
  return out;
}

function readUserState(L: KLuaManager, name: string): UserState {
  const f = (k: string, d: number) => L.float(k) ?? d;
  const b = (k: string, d: boolean) => L.bool(k) ?? d;
  const speedTime: UserState["speedTime"] = [];
  for (let i = 0; L.beginTable(`SPEED_TIME${i}`); i++) {
    speedTime.push({ x: L.float(1) ?? 0, y: L.float(2) ?? 0, time: L.float(3) ?? -1, flag: L.int(4) ?? 0 });
    L.endTable();
  }
  const invincible: [number, number] = [-1, -1];
  if (L.beginTable("INVINCIBLE")) { invincible[0] = L.float(1) ?? -1; invincible[1] = L.float(2) ?? -1; L.endTable(); }
  const superArmorTimes: UserState["superArmorTimes"] = [];
  for (let i = 0; L.beginTable(`SUPER_ARMOR_TIME${i}`); i++) {
    superArmorTimes.push({ start: L.float(1) ?? 0, end: L.float(2) ?? 0 });
    L.endTable();
  }
  const attackTimes: UserState["attackTimes"] = [];
  for (let i = 0; L.beginTable(`ATTACK_TIME${i}`); i++) {
    attackTimes.push({ start: L.float(1) ?? -1, end: L.float(2) ?? -1, projSeqName: L.string(3) ?? "" });
    L.endTable();
  }
  let damageData: DamageData | undefined;
  if (L.beginTable("DAMAGE_DATA")) { damageData = readDamageData(L); L.endTable(); }
  const eventTimes: UserEventTime[] = [];
  for (let i = 0; L.beginTable(`EVENT_PROCESS_TIME${i}`); i++) {
    eventTimes.push({ keyInputStart: L.float(1) ?? 0, keyInputEnd: L.float(2) ?? 9999, stateChange: L.float(3) ?? 9999 });
    L.endTable();
  }
  const sounds: UserSoundPlay[] = [];
  for (let i = 0; L.beginTable(`SOUND_PLAY${i}`); i++) {
    sounds.push({ time: L.float(1) ?? -1, name: L.string(2) ?? "", rate: L.int(3) ?? 100 });
    L.endTable();
  }
  const stopOtherUnit: UserState["stopOtherUnit"] = [];
  for (let i = 0; L.beginTable(`STOP_OTHER_UNIT${i}`); i++) {
    const t = L.float(1) ?? -1;
    if (t !== -1) stopOtherUnit.push({ time: t, stopTime: L.float(2) ?? -1 });
    L.endTable();
  }
  const slashTraces: Record<number, SlashTraceTime> = {};
  if (L.beginTable("SLASH_TRACE")) {
    slashTraces[0] = { start: L.float(1) ?? -1, end: L.float(2) ?? -1, type: (L.int(3) ?? 0) as SlashTraceType };
    L.endTable();
  }
  for (let i = 0; L.beginTable(`SLASH_TRACE${i}`); i++) {
    slashTraces[L.int(3) ?? 0] = { start: L.float(1) ?? -1, end: L.float(2) ?? -1, type: (L.int(4) ?? 0) as SlashTraceType };
    L.endTable();
  }
  return {
    name,
    animName: L.string("ANIM_NAME") ?? "",
    playType: (L.int("PLAY_TYPE") ?? XAnimPlayType.XAP_ONE_WAIT) as XAnimPlayType,
    transition: b("TRANSITION", true),
    animSpeed: f("ANIM_SPEED", 1),
    landConnect: b("LAND_CONNECT", true),
    applyAnimMove: b("APPLY_ANIM_MOVE", true),
    canPassUnit: b("CAN_PASS_UNIT", false),
    canPushUnit: b("CAN_PUSH_UNIT", true),
    speedX: L.float("SPEED_X"),
    speedY: L.float("SPEED_Y"),
    passiveSpeedX: f("PASSIVE_SPEED_X", -1),
    passiveSpeedY: f("PASSIVE_SPEED_Y", -1),
    speedTime, invincible,
    superArmor: b("SUPER_ARMOR", false),
    superArmorTimes, attackTimes, damageData,
    enableAttackBox: names(L, "ENABLE_ATTACK_BOX"),
    disableAttackBox: names(L, "DISABLE_ATTACK_BOX"),
    eventTimes, sounds,
    flipDirEnd: b("FLIP_DIR_END", false),
    skillCancelAfter: f("SKILL_CANCEL_AFTER", 9999),
    walkCancelAfter: f("WALK_CANCEL_AFTER", 9999),
    dashCancelAfter: f("DASH_CANCEL_AFTER", 9999),
    stopOtherUnit,
    effectSets: readEffectSetList(L),
    deleteEffectSetOnStateEnd: b("DELETE_EFFECT_SET_ON_STATE_END", false),
    deleteEffectSetOnDamageReact: b("DELETE_EFFECT_SET_ON_DAMAGE_REACT", false),
    deleteEffectSetOnDie: b("DELETE_EFFECT_SET_ON_DIE", false),
    deleteEffectSetOnCustomState: b("DELETE_EFFECT_SET_ON_CUSTOM_STATE", false),
    hyperEffectSet: b("HYPER_EFFECT_SET", false),
    effectSetLifeTime: f("EFFECT_SET_LIFE_TIME", -1),
    slashTraces, slashTraceTipWide: f("SLASH_TRACE_TIP_WIDE", 4),
  };
}

/** Read a character script's INIT_PHYSIC / INIT_SYSTEM and the given state tables. */
export function readUserScript(vm: LuaVM, env: LuaValue, file = "", stateNames: readonly string[] = ELSWORD_SWORDMAN_STATES): UserScript {
  const L = new KLuaManager(vm, env);
  const physic: UserPhysic = { reloadAccel: 0, gAccel: 0, maxGSpeed: 0, walkSpeed: 0, runSpeed: 0, jumpSpeed: 0, dashJumpSpeed: 0 };
  if (L.beginTable("INIT_PHYSIC")) {
    const f = (k: string) => L.float(k) ?? 0;
    Object.assign(physic, {
      reloadAccel: f("RELOAD_ACCEL"), gAccel: f("G_ACCEL"), maxGSpeed: f("MAX_G_SPEED"), walkSpeed: f("WALK_SPEED"),
      runSpeed: f("RUN_SPEED"), jumpSpeed: f("JUMP_SPEED"), dashJumpSpeed: f("DASH_JUMP_SPEED"),
    });
    L.endTable();
  }
  let unitWidth = 0, unitHeight = 0;
  if (L.beginTable("INIT_SYSTEM")) { unitWidth = L.float("UNIT_WIDTH") ?? 0; unitHeight = L.float("UNIT_HEIGHT") ?? 0; L.endTable(); }
  let maxHyperModeTime = 30;
  if (L.beginTable("INIT_COMPONENT")) { maxHyperModeTime = L.float("MAX_HYPER_MODE_TIME") ?? 30; L.endTable(); }
  const states: Record<string, UserState> = {};
  const missing: string[] = [];
  for (const n of stateNames) {
    if (!L.beginTable(n)) { missing.push(n); continue; }
    states[n] = readUserState(L, n);
    L.endTable();
  }
  return { file, physic, unitWidth, unitHeight, maxHyperModeTime, states, missing };
}
