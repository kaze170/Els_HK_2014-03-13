/**
 * The data side of CX2GUNPC's state machine: what CX2GUNPC::InitState / LoadStateData /
 * InitPhysic / CX2GUNPCAI::LoadAIDataFromLUA read from an NPC script (with the HK build's
 * X2OPTIMIZE_NPC_ADAPTIVE_FRAME_MOVE + X2OPTIMIZE_NPC_NONHOST_SIMULATION layout: every state's
 * table is parsed once into a StateData).
 *
 *  - INIT_STATE lists the states (index i -> state id GUSI_END + i, GUSI_END = 5) with
 *    STATE_NAME, the Lua hooks and STATE_COOL_TIME; its named keys map the common states
 *    (START_STATE, WAIT_STATE, DYING_LAND_FRONT, ...) to state names.
 *  - Every state's own global table (BEE_WAIT = { ... }) holds ANIM_NAME / PLAY_TYPE / physics /
 *    effect sets / sounds and EVENT_PROCESS = { { SCT, "NEXT_STATE", "CT_NAME" or "func" }, ... };
 *    an SCT_CONDITION_TABLE event's third value names a condition table inside the state table.
 *  - Unknown next-state names resolve to GUSI_NONE (0), which StateChange rejects.
 *
 * The result is plain data (JSON-serialisable), consumed by npcsim.ts.
 */
import { KLuaManager, type LuaTableReader } from "./kluamanager.ts";
import type { LuaVM } from "../lua/vm.ts";
import type { LuaValue } from "../lua/types.ts";
import { readDamageData, type DamageData } from "./npchit.ts";

/** CX2GameUnit::GAME_UNIT_STATE_ID */
export const GUSI_NONE = 0, GUSI_LOADING = 1, GUSI_READY = 2, GUSI_PLAY = 3, GUSI_DIE = 4, GUSI_END = 5;

/** CX2GUNPC::STATE_CHANGE_TYPE */
export enum SCT {
  NO_CHANGE = 0, MOTION_END, FOOT_ON_LINE_FALSE_DOWN, FOOT_ON_LINE_TRUE, POSITIVE_Y_SPEED, NEGATIVE_Y_SPEED,
  CONDITION_FUNCTION, CONDITION_TABLE,
  AI_MESSAGE_BEGIN, AI_WAIT, AI_WALK, AI_DASH, AI_JUMP, AI_DOWN, AI_JUMP_DIR, AI_DOWN_DIR, AI_DIR_CHANGE,
  AI_FLY_FRONT, AI_FLY_FRONT_UP, AI_FLY_FRONT_DOWN, AI_FLY_BACK, AI_FLY_BACK_UP, AI_FLY_BACK_DOWN, AI_FLY_UP, AI_FLY_DOWN,
  AI_SELF_COMMAND_TRANSIT, AI_MESSAGE_END,
}

/** CKTDGXSkinAnim::XSKIN_ANIM_PLAYTYPE */
export enum XAnimPlayType { XAP_LOOP = 0, XAP_ONE, XAP_ONE_WAIT }

/** s_aStateTypes: INIT_STATE keys naming the common states (CX2GUNPC::EStateType order). */
export const STATE_TYPE_KEYS = [
  "START_STATE", "REBIRTH_STATE", "WAIT_STATE", "RAGE_STATE", "SIEGE_STATE", "DISABLED_STATE",
  "SMALL_DAMAGE_LAND_FRONT", "SMALL_DAMAGE_LAND_BACK", "SMALL_DAMAGE_AIR", "SMALL_DAMAGE_AIR_FRONT", "SMALL_DAMAGE_AIR_BACK",
  "BIG_DAMAGE_LAND_FRONT", "BIG_DAMAGE_LAND_BACK", "BIG_DAMAGE_AIR", "BIG_DAMAGE_AIR_FRONT", "BIG_DAMAGE_AIR_BACK",
  "DOWN_DAMAGE_LAND_FRONT", "DOWN_DAMAGE_LAND_BACK", "DOWN_DAMAGE_AIR", "DOWN_DAMAGE_AIR_LANDING", "UP_DAMAGE",
  "FLY_DAMAGE_FRONT", "FLY_DAMAGE_BACK", "RIDE_DAMAGE_FRONT", "RIDE_DAMAGE_BACK",
  "DAMAGE_FLUSH_LAND_FRONT", "DAMAGE_FLUSH_LAND_BACK", "DAMAGE_FLUSH_AIR", "DAMAGE_REVENGE", "DEFENCE_STATE",
  "SMALL_DAMAGE_LAND_GUARD", "BIG_DAMAGE_LAND_GUARD", "DOWN_DAMAGE_LAND_GUARD", "DAMAGE_GRAPPLED_FRONT", "DAMAGE_GRAPPLED_BACK",
  "DAMAGE_THROWN", "REVENGE_ATTACK", "DYING_LAND_FRONT", "DYING_LAND_BACK", "DYING_SKY", "DYING_FLY",
  "SELF_DESTRUCTION_STATE", "IMMUNE_SKILL_STATE", "AIR_FALL", "RIDE_STATE", "WIN_STATE", "LOSE_STATE", "SUMMON_END_STATE", "LINK_JUMP_STATE",
] as const;
export type StateTypeKey = (typeof STATE_TYPE_KEYS)[number];

/** ConditionTableData (fields left at their "unused" defaults: -1 / false) */
export interface NPCConditionTable {
  intervalId: number;
  distanceToTarget: number;
  distanceOverTarget: number;
  targetAboveMe: boolean;
  targetBelowMe: boolean;
  animPlayCount: number;
  /** RATE; >= 100 is stored as -1 (always) */
  rate: number;
  smallThenYSpeed: number;
  stateTimeOver: number;
  /** ANIM_TIMER (or the old ANIM_EVENT_TIMER) */
  animTimer: number;
  myHPLessThanPercent: number;
  myHPMoreThanPercent: number;
  myMPLessThanPercent: number;
  myMPMoreThanPercent: number;
  targetHPLessThanPercent: number;
  targetHPMoreThanPercent: number;
  myMPMoreThan: number;
  attackSuccess: boolean;
  sameLineWithTarget: boolean;
  flagTrue: number;
  flagFalse: number;
  commandTrue: number[];
  commandFalse: number[];
  escapeCheck: boolean;
  haveTarget: number;
  higherThanPosY: number;
  aliveUserGeq: number;
  aliveUserLeq: number;
  userGeq: number;
  userLeq: number;
  timerElapsed: number[];
  geKeyCode: number;
  checkTargetDirection: boolean;
  viewTargetDirection: boolean;
  targetRight: boolean;
  lineDepthHigherThan: number;
  currentLineHasLinkedLine: boolean;
  timeElapsedAfterLinkJump: number;
  footOnLine: boolean;
  rageMode: boolean;
  checkAnotherTeam: boolean;
  /** CONDITION_FUNCTION: a Lua predicate (g_pKTDXApp, g_pX2Game, npc) -> bool */
  conditionFunction: string;
}

/** NPCEventProcessData */
export interface NPCEvent {
  type: SCT;
  next: number;
  /** the next state's name as written (for diagnostics) */
  nextName: string;
  /** SCT_CONDITION_FUNCTION: the Lua predicate */
  func?: string;
  /** SCT_CONDITION_TABLE: the parsed table (undefined: the named table is missing -> never fires) */
  cond?: NPCConditionTable;
  /** SCT_CONDITION_TABLE: the table's name */
  condName?: string;
}

/** EffectSetToPlay (EFFECT_SET_LIST name/time pairs + EFFECT_SET_LIST_EX, sorted by time) */
export interface NPCEffectSetToPlay { name: string; start: number; deleteConditions: number[] }
/** SoundPlayData */
export interface NPCSoundPlay { time: number; name: string; rate: number; onlyIfMyUnit: boolean; maxDistance: number; is3D: boolean }
/** TIME_SPEED (only entries with time >= 0 and flag 1 (+=) or 2 (=) are kept) */
export interface NPCSpeedTime { x: number; y: number; time: number; flag: 1 | 2 }
/** AnimSpeed (ANIM_SPEED_SET) */
export interface NPCAnimSpeed { start: number; end: number; speed: number }

/** StateData (the subset the state machine and its preview use) */
export interface NPCState {
  id: number;
  name: string;
  luaStateStart: string;
  luaFrameMove: string;
  luaStateEnd: string;
  coolTime: number;
  /** INIT_STATE INITIALIZE_STATE_ELAPSED_TIME (SERV_SECRET_HELL): the state's cool timer starts here */
  initElapsedTime: number;
  animName: string;
  playType: XAnimPlayType;
  transition: boolean;
  animWaitTime: number;
  /** ANIM_SPEED (undefined: INIT_COMPONENT DEFAULT_ANIM_SPEED) */
  animSpeed?: number;
  animSpeedSet: NPCAnimSpeed[];
  allowDirChange: boolean;
  viewTarget: boolean;
  /** RIGHT: SET_DIRECTION + value, forces the facing at state start (SetIsRightNow) */
  right?: boolean;
  landConnect: boolean;
  /** NOTUSE_LANDCONNECT: landing snaps x/z only, never y */
  notUseLandConnect: boolean;
  applyAnimMove: boolean;
  applyMoveBone: boolean;
  neverMove: boolean;
  superArmor: boolean;
  dyingEnd: boolean;
  dyingEndImmediate: boolean;
  dyingSpeed: number;
  addPos: [number, number, number];
  /** ADD_ROTATE_X/Y/Z, radians (the script gives degrees) */
  addRotate: [number, number, number];
  gAccel?: number;
  downAccel?: number;
  speedX?: number;
  speedY?: number;
  passiveSpeedX: number;
  passiveSpeedY: number;
  speedTime: NPCSpeedTime[];
  effectSets: NPCEffectSetToPlay[];
  effectSetLifeTime: number;
  hyperEffectSet: boolean;
  deleteEffectSetOnStateEnd: boolean;
  sounds: NPCSoundPlay[];
  eventIntervals: number[];
  events: NPCEvent[];
  /** ATTACK_TIME%d: { start, end, projectile sequence } windows of the state's attack */
  attackTimes: { start: number; end: number; projSeqName: string }[];
  /** COOL_TIME (SET_COOL_TIME): CommonStateEnd sets m_fCoolTime, which blocks the WAIT state's events */
  setCoolTime?: number;
  /** DAMAGE_DATA (SetDamageDataFromLUA at state start; undefined: the default, RT_NO_DAMAGE) */
  damageData?: DamageData;
  /** SUPER_ARMOR_TIME%d = { start, end } windows (animation time, inclusive) */
  superArmorTimes: { start: number; end: number }[];
  /** a SUPER_ARMOR_TIME entry with its third value true: m_fGlobalTimeSuperArmor = end at state start */
  globalSuperArmorTime?: number;
  /** INVINCIBLE = { start, end, force time, show time } (-1: unset) */
  invincible: [number, number, number, number];
  /** NEVER_DIE_THIS_STATE */
  neverDie: boolean;
  /** SHOW_NAME (state start sets m_bShowName; undefined: unchanged) */
  showName?: boolean;
}

/** INIT_PHYSIC (CX2GameUnit::InitPhysic; every value defaults to 0) */
export interface NPCPhysic {
  reloadAccel: number;
  gAccel: number;
  maxGSpeed: number;
  walkSpeed: number;
  runSpeed: number;
  jumpSpeed: number;
  dashJumpSpeed: number;
  ignoreLineSpeed: boolean;
}

/** INIT_AI (CX2GUNPCAI::LoadAIDataFromLUA, main AI data) */
export interface NPCAIData {
  noBrain: boolean;
  target: {
    manualTargetingFunc: string; targetNPC: boolean; priority: number; interval: number; heightLimit: number;
    nearRange: number; range: number; lostRange: number; successRate: number; attackTargetRate: number; preserveLastTargetRate: number;
  };
  chase: {
    moveSplitRange: number; destGap: number; moveGap: number; dirChangeInterval: number; walkInterval: number;
    nearWalkRate: number; farWalkRate: number; jumpInterval: number; upJumpRate: number; upDownRate: number;
    downJumpRate: number; downDownRate: number; lineEndRange: number; onlyThisLineGroup: boolean;
  };
  escapeCondition: { rate: number; myHP: number; escapeRange: number; flagTrue: number };
  patrol: { beginRate: number; range: number; coolTime: number; onlyThisLineGroup: boolean };
}

export interface NPCScript {
  file: string;
  /** state id -> state (ids GUSI_END + 1 ...) */
  states: Record<number, NPCState>;
  stateIds: Record<string, number>;
  /** INIT_STATE START_STATE / WAIT_STATE / ... -> state id (0 when unset) */
  stateTypes: Partial<Record<StateTypeKey, number>>;
  commonFrameFunc: string;
  defaultAnimSpeed: number;
  physic: NPCPhysic;
  ai?: NPCAIData;
  /** INIT_SYSTEM UNIT_SCALE */
  unitScale: number;
  /** INIT_COMPONENT SKY_DIE: dying starts in the air (DYING_SKY) instead of waiting to land */
  skyDie: boolean;
  /** INIT_COMPONENT SMALL_HP_BAR_YELLOW / _BLUE / _RED (CX2GameUnit::SetSmallGage's textures, "" when unset) */
  smallHpBar: { yellow: string; blue: string; red: string };
  /** INIT_COMPONENT BOSS_GAGE_FACE_TEX / _PIECE (the boss gauge's face, CX2BossGageUI::SetBossGageTexture) and BOSS_NAME_TEX ("" when unset) */
  bossGage: { faceTex: string; faceTexPiece: string; nameTex: string };
  /** INIT_COMPONENT DRAW_SMALL_MP_BAR: the small gauge also draws the MP bar (Small_HP_bar_Blue.TGA) */
  drawSmallMpBar: boolean;
  motionFile: string;
  /** state names whose table was missing (LoadStateData fails for them) */
  missingTables: string[];
  /** event next-state names that do not exist */
  unknownNext: string[];
}

const DEG = Math.PI / 180;

/** LINE_RADIUS */
export const LINE_RADIUS = 30;

function readCondition(L: KLuaManager): NPCConditionTable {
  const f = (k: string, d = -1) => L.float(k) ?? d;
  const i = (k: string, d = -1) => L.int(k) ?? d;
  const b = (k: string) => L.bool(k) ?? false;
  let rate = i("RATE");
  if (rate >= 100) rate = -1;
  let animTimer = f("ANIM_TIMER");
  const old = L.float("ANIM_EVENT_TIMER");
  if (old !== undefined) animTimer = old;
  let higher = f("HIGHER_THAN_POS_Y");
  const oldH = L.float("HIGHER_THEN_POS_Y");
  if (oldH !== undefined) higher = oldH;
  // X2OPTIMIZE_NPC_ADAPTIVE_FRAME_MOVE: *_GEQ / *_LEQ, overridden by the old *_MORE_THAN / *_LESS_THAN
  let aliveUserGeq = i("ALIVE_USER_GEQ"), aliveUserLeq = i("ALIVE_USER_LEQ"), userGeq = i("USER_GEQ"), userLeq = i("USER_LEQ");
  aliveUserGeq = L.int("ALIVE_USER_MORE_THAN") ?? aliveUserGeq;
  aliveUserLeq = L.int("ALIVE_USER_LESS_THAN") ?? aliveUserLeq;
  userGeq = L.int("USER_MORE_THAN") ?? userGeq;
  userLeq = L.int("USER_LESS_THAN") ?? userLeq;
  return {
    intervalId: i("EVENT_INTERVAL_ID"),
    distanceToTarget: f("DISTANCE_TO_TARGET_NEAR"),
    distanceOverTarget: f("DISTANCE_OVER_TARGET_NEAR"),
    targetAboveMe: b("TARGET_ABOVE_ME"),
    targetBelowMe: b("TARGET_BELOW_ME"),
    animPlayCount: i("ANIM_PLAY_COUNT"),
    rate,
    smallThenYSpeed: f("SMALL_THEN_Y_SPEED"),
    stateTimeOver: f("STATE_TIME_OVER"),
    animTimer,
    myHPLessThanPercent: f("MY_HP_LESS_THAN_PERCENT"),
    myHPMoreThanPercent: f("MY_HP_MORE_THAN_PERCENT"),
    myMPLessThanPercent: f("MY_MP_LESS_THAN_PERCENT"),
    myMPMoreThanPercent: f("MY_MP_MORE_THAN_PERCENT"),
    targetHPLessThanPercent: f("TARGET_HP_LESS_THAN_PERCENT"),
    targetHPMoreThanPercent: f("TARGET_HP_MORE_THAN_PERCENT"),
    myMPMoreThan: f("MY_MP_MORE_THAN"),
    attackSuccess: b("ATTACK_SUCCESS"),
    sameLineWithTarget: b("SAME_LINE_WITH_TARGET"),
    flagTrue: i("FLAG_TRUE"),
    flagFalse: i("FLAG_FALSE"),
    commandTrue: [0, 1, 2, 3].map((n) => i(`COMMAND_TRUE${n}`, 0)),
    commandFalse: [0, 1, 2, 3].map((n) => i(`COMMAND_FALSE${n}`, 0)),
    escapeCheck: b("ESCAPE_CHECK"),
    haveTarget: i("HAVE_TARGET"),
    higherThanPosY: higher,
    aliveUserGeq, aliveUserLeq, userGeq, userLeq,
    timerElapsed: Array.from({ length: 10 }, (_, n) => f(`TIMER_ELAPSED${n}`)),
    geKeyCode: i("GE_KEYCODE"),
    checkTargetDirection: b("CHECK_TARGET_DIRECTION"),
    viewTargetDirection: b("VIEW_TARGET_DIRECTION"),
    targetRight: b("TARGET_RIGHT"),
    lineDepthHigherThan: i("LINE_DEPTH_HIGHER_THAN"),
    currentLineHasLinkedLine: b("CURRENT_LINE_HAS_LINKED_LINE"),
    timeElapsedAfterLinkJump: f("TIME_ELAPSED_AFTER_LINK_JUMP", 0),
    footOnLine: b("FOOT_ON_LINE"),
    rageMode: b("IS_RAGEMODE"),
    checkAnotherTeam: b("IS_ANOTHER_TEAM"),
    conditionFunction: L.string("CONDITION_FUNCTION") ?? "",
  };
}

/**
 * LoadEffectSetFromScript (CX2GUNPC / CX2GUUser): EFFECT_SET_LIST = { "name", t, "name", t, ... }
 * then EFFECT_SET_LIST_EX = { { "name", t, delete condition... } }, stably sorted by start time.
 */
export function readEffectSetList(L: LuaTableReader): NPCEffectSetToPlay[] {
  const effectSets: NPCEffectSetToPlay[] = [];
  if (L.beginTable("EFFECT_SET_LIST")) {
    for (let i = 1; ; i += 2) {
      const n = L.string(i);
      if (n === undefined) break;
      const t = L.float(i + 1);
      if (t === undefined) break;
      if (n && t >= 0) effectSets.push({ name: n, start: t, deleteConditions: [] });
    }
    L.endTable();
  }
  if (L.beginTable("EFFECT_SET_LIST_EX")) {
    for (let i = 1; L.beginTable(i); i++) {
      const n = L.string(1) ?? "", t = L.float(2) ?? 0;
      const conds: number[] = [];
      for (let k = 3; ; k++) { const c = L.int(k); if (c === undefined) break; conds.push(c >>> 0); }
      L.endTable();
      if (n && t >= 0) effectSets.push({ name: n, start: t, deleteConditions: conds });
    }
    L.endTable();
  }
  // std::stable_sort by m_fStartAnimationTime
  effectSets.sort((a, b2) => a.start - b2.start);
  return effectSets;
}

/** LoadStateData for one state; L is inside the state's table. */
function readState(L: KLuaManager, id: number, name: string, init: { start: string; frame: string; end: string; coolTime: number; initElapsed: number }, ids: Record<string, number>, unknown: Set<string>): NPCState {
  const f = (k: string, d: number) => L.float(k) ?? d;
  const b = (k: string, d: boolean) => L.bool(k) ?? d;
  const animSpeedSet: NPCAnimSpeed[] = [];
  if (L.beginTable("ANIM_SPEED_SET")) {
    for (let i = 1; L.beginTable(i); i++) {
      animSpeedSet.push({ start: L.float(1) ?? -1, end: L.float(2) ?? -1, speed: L.float(3) ?? 1 });
      L.endTable();
    }
    L.endTable();
  }
  const effectSets = readEffectSetList(L);
  const sounds: NPCSoundPlay[] = [];
  for (let i = 0; L.beginTable(`SOUND_PLAY${i}`); i++) {
    sounds.push({ time: L.float(1) ?? -1, name: L.string(2) ?? "", rate: L.int(3) ?? 100, onlyIfMyUnit: L.bool(4) ?? false, maxDistance: L.float(5) ?? -1, is3D: L.bool(6) ?? true });
    L.endTable();
  }
  const speedTime: NPCSpeedTime[] = [];
  for (let i = 0; L.beginTable(`SPEED_TIME${i}`); i++) {
    const x = L.float(1) ?? 0, y = L.float(2) ?? 0, time = L.float(3) ?? -1, flag = L.int(4) ?? 0;
    L.endTable();
    if (time >= 0 && (flag === 1 || flag === 2)) speedTime.push({ x, y, time, flag });
  }
  speedTime.sort((a, b2) => a.time - b2.time);
  const eventIntervals: number[] = [];
  for (let i = 0; ; i++) {
    const v = L.float(`EVENT_INTERVAL_TIME${i}`);
    if (v === undefined) break;
    eventIntervals.push(v);
  }
  const attackTimes: { start: number; end: number; projSeqName: string }[] = [];
  for (let i = 0; L.beginTable(`ATTACK_TIME${i}`); i++) {
    attackTimes.push({ start: L.float(1) ?? -1, end: L.float(2) ?? -1, projSeqName: L.string(3) ?? "" });
    L.endTable();
  }
  // EVENT_PROCESS
  const raw: { type: number; next: string; third: string }[] = [];
  if (L.beginTable("EVENT_PROCESS")) {
    for (let i = 1; L.beginTable(i); i++) {
      raw.push({ type: L.int(1) ?? SCT.NO_CHANGE, next: L.string(2) ?? "", third: L.string(3) ?? "" });
      L.endTable();
    }
    L.endTable();
  }
  const events: NPCEvent[] = raw.map((e) => {
    const next = ids[e.next] ?? GUSI_NONE;
    if (next === GUSI_NONE && e.next) unknown.add(e.next);
    const ev: NPCEvent = { type: e.type as SCT, next, nextName: e.next };
    if (e.type === SCT.CONDITION_FUNCTION) ev.func = e.third;
    else if (e.type === SCT.CONDITION_TABLE) {
      ev.condName = e.third;
      if (e.third && L.beginTable(e.third)) {
        ev.cond = readCondition(L);
        if (ev.cond.conditionFunction) ev.func = ev.cond.conditionFunction;
        L.endTable();
      }
    }
    return ev;
  });
  let damageData: DamageData | undefined;
  if (L.beginTable("DAMAGE_DATA")) { damageData = readDamageData(L); L.endTable(); }
  const superArmorTimes: { start: number; end: number }[] = [];
  let globalSuperArmorTime: number | undefined;
  for (let i = 0; L.beginTable(`SUPER_ARMOR_TIME${i}`); i++) {
    const start = L.float(1) ?? 0, end = L.float(2) ?? 0;
    if (L.bool(3)) globalSuperArmorTime = end; else superArmorTimes.push({ start, end });
    L.endTable();
  }
  const invincible: [number, number, number, number] = [-1, -1, -1, -1];
  if (L.beginTable("INVINCIBLE")) {
    for (let k = 0; k < 4; k++) invincible[k] = L.float(k + 1) ?? -1;
    L.endTable();
  }
  const right = L.bool("RIGHT");
  const speedX = L.float("SPEED_X"), speedY = L.float("SPEED_Y");
  return {
    id, name,
    luaStateStart: init.start, luaFrameMove: init.frame, luaStateEnd: init.end, coolTime: init.coolTime, initElapsedTime: init.initElapsed,
    animName: L.string("ANIM_NAME") ?? "",
    playType: (L.int("PLAY_TYPE") ?? XAnimPlayType.XAP_ONE_WAIT) as XAnimPlayType,
    transition: b("TRANSITION", true),
    animWaitTime: f("ANIM_WAIT_TIME", 0),
    animSpeed: L.float("ANIM_SPEED"),
    animSpeedSet,
    allowDirChange: b("ALLOW_DIR_CHANGE", false),
    viewTarget: b("VIEW_TARGET", false),
    right,
    landConnect: b("LAND_CONNECT", true),
    notUseLandConnect: b("NOTUSE_LANDCONNECT", false),
    applyAnimMove: b("APPLY_ANIM_MOVE", true),
    applyMoveBone: b("APPLY_MOVEBONE", true),
    neverMove: b("NEVER_MOVE", false),
    superArmor: b("SUPER_ARMOR", false),
    dyingEnd: b("DYING_END", false),
    dyingEndImmediate: b("DYING_END_IMMEDIATE", false),
    dyingSpeed: f("DYING_SPEED", 0.5),
    addPos: [f("ADD_POS_X", 0), f("ADD_POS_Y", 0), f("ADD_POS_Z", 0)],
    addRotate: [f("ADD_ROTATE_X", 0) * DEG, f("ADD_ROTATE_Y", 0) * DEG, f("ADD_ROTATE_Z", 0) * DEG],
    gAccel: L.float("G_ACCEL"),
    downAccel: L.float("DOWN_ACCEL"),
    speedX, speedY,
    passiveSpeedX: f("PASSIVE_SPEED_X", -1),
    passiveSpeedY: f("PASSIVE_SPEED_Y", -1),
    speedTime,
    effectSets,
    effectSetLifeTime: f("EFFECT_SET_LIFE_TIME", -1),
    hyperEffectSet: b("HYPER_EFFECT_SET", false),
    deleteEffectSetOnStateEnd: b("DELETE_EFFECT_SET_ON_STATE_END", false),
    sounds,
    eventIntervals,
    events,
    attackTimes,
    setCoolTime: L.float("COOL_TIME"),
    damageData, superArmorTimes, globalSuperArmorTime, invincible,
    neverDie: b("NEVER_DIE_THIS_STATE", false),
    showName: L.bool("SHOW_NAME"),
  };
}

function readAI(L: KLuaManager): NPCAIData | undefined {
  if (!L.beginTable("INIT_AI")) return undefined;
  const f = (k: string, d = 0) => L.float(k) ?? d;
  const i = (k: string, d = 0) => L.int(k) ?? d;
  const b = (k: string) => L.bool(k) ?? false;
  const ai: NPCAIData = {
    noBrain: b("NO_BRAIN"),
    target: { manualTargetingFunc: "", targetNPC: false, priority: 0, interval: 0, heightLimit: 100, nearRange: 0, range: 0, lostRange: 0, successRate: 0, attackTargetRate: 0, preserveLastTargetRate: 0 },
    chase: { moveSplitRange: 0, destGap: 0, moveGap: 0, dirChangeInterval: 0, walkInterval: 0, nearWalkRate: 0, farWalkRate: 0, jumpInterval: 0, upJumpRate: 0, upDownRate: 0, downJumpRate: 0, downDownRate: 0, lineEndRange: LINE_RADIUS * 1.5, onlyThisLineGroup: false },
    escapeCondition: { rate: 0, myHP: 0, escapeRange: 0, flagTrue: -1 },
    patrol: { beginRate: 0, range: 0, coolTime: 0, onlyThisLineGroup: false },
  };
  if (L.beginTable("TARGET")) {
    // TARGET_NEAR_RANGE / TARGET_RANGE / TARGET_LOST_RANGE are clamped to 8000 / 9000 / 10000
    ai.target = {
      manualTargetingFunc: L.string("MANUAL_TARGETING_FUNC") ?? "",
      targetNPC: b("TARGET_NPC"),
      priority: i("TARGET_PRIORITY", 0),
      interval: f("TARGET_INTERVAL"),
      heightLimit: f("TARGET_HEIGHT_LIMIT", 100),
      nearRange: Math.min(f("TARGET_NEAR_RANGE"), 8000),
      range: Math.min(f("TARGET_RANGE"), 9000),
      lostRange: Math.min(f("TARGET_LOST_RANGE"), 10000),
      successRate: f("TARGET_SUCCESS_RATE"),
      attackTargetRate: f("ATTACK_TARGET_RATE"),
      preserveLastTargetRate: f("PRESERVE_LAST_TARGET_RATE"),
    };
    L.endTable();
  }
  if (L.beginTable("CHASE_MOVE")) {
    ai.chase = {
      moveSplitRange: f("MOVE_SPLIT_RANGE"), destGap: f("DEST_GAP"), moveGap: f("MOVE_GAP"),
      dirChangeInterval: f("DIR_CHANGE_INTERVAL"), walkInterval: f("WALK_INTERVAL"),
      nearWalkRate: f("NEAR_WALK_RATE"), farWalkRate: f("FAR_WALK_RATE"),
      jumpInterval: f("JUMP_INTERVAL"), upJumpRate: f("UP_JUMP_RATE"), upDownRate: f("UP_DOWN_RATE"),
      downJumpRate: f("DOWN_JUMP_RATE"), downDownRate: f("DOWN_DOWN_RATE"),
      lineEndRange: f("LINE_END_RANGE", LINE_RADIUS * 1.5), onlyThisLineGroup: b("ONLY_THIS_LINE_GROUP"),
    };
    L.endTable();
  }
  if (L.beginTable("ESCAPE_CONDITION")) {
    ai.escapeCondition = { rate: f("RATE"), myHP: f("MY_HP"), escapeRange: f("ESCAPE_RANGE"), flagTrue: i("FLAG_TRUE", -1) };
    L.endTable();
  }
  if (L.beginTable("PATROL_MOVE")) {
    ai.patrol = { beginRate: f("PATROL_BEGIN_RATE"), range: f("PATROL_RANGE"), coolTime: f("PATROL_COOL_TIME"), onlyThisLineGroup: b("ONLY_THIS_LINE_GROUP") };
    L.endTable();
  }
  L.endTable();
  return ai;
}

/**
 * Parse an NPC script environment (LuaHost.loadManager(file)) into its state machine data.
 * undefined when the script has no INIT_STATE.
 */
export function readNPCScript(vm: LuaVM, env: LuaValue, file = ""): NPCScript | undefined {
  const L = new KLuaManager(vm, env);
  if (!L.beginTable("INIT_STATE")) return undefined;
  const stateIds: Record<string, number> = { NONE: GUSI_NONE, LOADING: GUSI_LOADING, READY: GUSI_READY, PLAY: GUSI_PLAY, DIE: GUSI_DIE, END: GUSI_END };
  const init: { id: number; name: string; start: string; frame: string; end: string; coolTime: number; initElapsed: number }[] = [];
  for (let i = 1; L.beginTable(i); i++) {
    const id = GUSI_END + i;
    const name = L.string("STATE_NAME") ?? "";
    init.push({ id, name, start: L.string("LUA_STATE_START_FUNC") ?? "", frame: L.string("LUA_FRAME_MOVE_FUNC") ?? "", end: L.string("LUA_STATE_END_FUNC") ?? "", coolTime: L.float("STATE_COOL_TIME") ?? 0, initElapsed: L.float("INITIALIZE_STATE_ELAPSED_TIME") ?? 0 });
    // std::map::insert keeps the first entry for a duplicated name
    if (!(name in stateIds)) stateIds[name] = id;
    L.endTable();
  }
  const commonFrameFunc = L.string("COMMON_FRAME_FUNC") ?? "";
  const stateTypes: Partial<Record<StateTypeKey, number>> = {};
  for (const k of STATE_TYPE_KEYS) {
    const n = L.string(k) ?? "";
    stateTypes[k] = n ? stateIds[n] ?? GUSI_NONE : GUSI_NONE;
  }
  L.endTable();

  const states: Record<number, NPCState> = {};
  const missingTables: string[] = [];
  const unknown = new Set<string>();
  for (const s of init) {
    if (!s.name || !L.beginTable(s.name)) { missingTables.push(s.name); continue; }
    states[s.id] = readState(L, s.id, s.name, s, stateIds, unknown);
    L.endTable();
  }

  let defaultAnimSpeed = 1, skyDie = false, drawSmallMpBar = false;
  const bossGage = { faceTex: "", faceTexPiece: "", nameTex: "" };
  const smallHpBar = { yellow: "", blue: "", red: "" };
  if (L.beginTable("INIT_COMPONENT")) {
    defaultAnimSpeed = L.float("DEFAULT_ANIM_SPEED") ?? 1; skyDie = L.bool("SKY_DIE") ?? false;
    smallHpBar.yellow = L.string("SMALL_HP_BAR_YELLOW") ?? ""; smallHpBar.blue = L.string("SMALL_HP_BAR_BLUE") ?? ""; smallHpBar.red = L.string("SMALL_HP_BAR_RED") ?? "";
    drawSmallMpBar = L.bool("DRAW_SMALL_MP_BAR") ?? false;
    // CX2GUNPC::InitComponent with GetHasBossGage(): read whatever the stage says (the C++ reads these only for a boss)
    bossGage.faceTex = L.string("BOSS_GAGE_FACE_TEX") ?? ""; bossGage.faceTexPiece = L.string("BOSS_GAGE_FACE_TEX_PIECE") ?? "";
    bossGage.nameTex = L.string("BOSS_NAME_TEX") ?? "";
    L.endTable();
  }
  const physic: NPCPhysic = { reloadAccel: 0, gAccel: 0, maxGSpeed: 0, walkSpeed: 0, runSpeed: 0, jumpSpeed: 0, dashJumpSpeed: 0, ignoreLineSpeed: false };
  if (L.beginTable("INIT_PHYSIC")) {
    const f = (k: string) => L.float(k) ?? 0;
    Object.assign(physic, {
      reloadAccel: f("RELOAD_ACCEL"), gAccel: f("G_ACCEL"), maxGSpeed: f("MAX_G_SPEED"), walkSpeed: f("WALK_SPEED"),
      runSpeed: f("RUN_SPEED"), jumpSpeed: f("JUMP_SPEED"), dashJumpSpeed: f("DASH_JUMP_SPEED"), ignoreLineSpeed: L.bool("IGNORE_LINE_SPEED") ?? false,
    });
    L.endTable();
  }
  let unitScale = 1;
  if (L.beginTable("INIT_SYSTEM")) { unitScale = L.float("UNIT_SCALE") ?? 1; L.endTable(); }
  let motionFile = "";
  if (L.beginTable("INIT_MOTION")) { motionFile = L.string("MOTION_FILE_NAME") ?? ""; L.endTable(); }
  return {
    file, states, stateIds, stateTypes, commonFrameFunc, defaultAnimSpeed, physic, ai: readAI(L), unitScale, skyDie, smallHpBar, drawSmallMpBar, bossGage, motionFile,
    missingTables, unknownNext: [...unknown],
  };
}

/** Every effect-set name a script's states can play. */
export function npcEffectSetNames(s: NPCScript): string[] {
  const out = new Set<string>();
  for (const st of Object.values(s.states)) for (const e of st.effectSets) out.add(e.name);
  return [...out];
}
