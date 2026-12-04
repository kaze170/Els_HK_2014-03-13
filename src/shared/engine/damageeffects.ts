/**
 * CX2DamageEffect templets (X2Lib/X2DamageEffect.cpp): X2Game creates the manager and runs
 *   m_pDamageEffect->OpenScriptFile( "DamageEffect.lua" ); ( "DamageEffect_INT.lua" )
 * OpenScriptFile = LoadAndDoMemory( &m_LuaManager ) where m_LuaManager is KLuaManager( L, 0, true ):
 * both files run in one fresh environment (__index = globals) and each templet is a global table of
 * that environment named after the damage effect.
 *
 * With DAMAGE_EFFECT_WORK each CEffect reads its own templet in the constructor (CreateInstance:
 * BeginTable( name ) -> new CEffect -> LoadLockOnData / LoadBlackHoleData / LoadSinMoveData /
 * LoadDieDamageEffect / LoadStartParticle / LoadPassiveParticle / LoadTimeParticle / LoadCameraData /
 * LoadScreenData / LoadSoundData / LoadDamageEffect / LoadHitParticle / LoadHitDamageEffect /
 * LoadAfterImage). The reads never depend on the instance, so they are done once here into plain
 * data (`readDamageEffectTemplet`). DAMAGE_DATA / DAMAGE_DATA_NEXT (CX2DamageManager::
 * SetDamageDataFromLUA) are kept as plain tables: there is no damage manager.
 *
 * Keys follow the HK build's defines: EVE_SECOND_CLASS_CHANGE (ROTATE_* / MOVE_ANGLE_*_PER_FRAME /
 * REFRESH_LAND_POS), EVE_ELECTRA (TRACE_MORE, SCALE_BY_MAINEFFECT_SCALE_Y), HIT_PARTICLE_TRACE_UNIT,
 * BALANCE_PATCH_20120329 (SHOW_INNER_LANDHEIGHT), ARA_CHANGE_CLASS_FIRST (REVERSE_Y),
 * X2OPTIMIZE_USER_DAMAGEEFFECT_SHOW_BY_GAMEOPTION (SHOW_LEVEL), SPECIAL_USE_ITEM (APPLY_ROTATED_OFFSET
 * on die / hit effects), SERV_RENA_NIGHT_WATCHER (LAND_CRASH_ONLY / LIFE_TIME_ONLY),
 * SERV_ADD_CHUNG_SHELLING_GUARDIAN (APPLY_MATRIX / AUTO_DIE / USE_CANNONBALL / TARGET_RANGE),
 * SERV_RAVEN_VETERAN_COMMANDER (SET_GROUP_ID), SKILL_CASH_10_TEST, RAVEN_WEAPON_TAKER, RIDING_SYSTEM
 * (MAIN_EFFECT_TIME). The binary has the strings of those three SERV_ defines and not of
 * SERV_ELESIS_SECOND_CLASS_CHANGE (ONLY_APPLY_ROTATE) or LOOP_CREATE_DAMAGE_EFFECT (LOOP_*), which
 * are therefore not read.
 */
import { LuaTable } from "../lua/types.ts";
import { KLuaManager } from "./kluamanager.ts";
import { decodeLuaString, plain, type LuaHost } from "./luahost.ts";

type Vec3 = [number, number, number];

export const DAMAGE_EFFECT_FILES = ["DamageEffect.lua", "DamageEffect_INT.lua"];

/** CX2DamageEffect::POSITION_TYPE */
export enum DamagePositionType { DEPT_BONE = 0, DEPT_UNIT_BONE, DEPT_IMPACT_POINT, DEPT_POS, DEPT_DIE_POS }
/** CX2DamageEffect::UNIT_SELECT */
export enum DamageUnitSelect { DEUS_ALL = 0, DEUS_FOCUS, DEUS_MY }
/** CX2DamageEffect::LOCK_ON_TYPE */
export enum LockOnType {
  LOT_NONE = 0, LOT_POS_BLACK_HOLE, LOT_UID_BLACK_HOLE, LOT_POS_VECTOR, LOT_UID_VECTOR, LOT_NEARST_UID_VECTOR,
  LOT_NEARST_UID_VECTOR_IN_RANGE, LOT_UID_BONE_POS,
}
/** CX2GameOption::OptionLevel (SHOW_LEVEL: shown while m_iShowLevel >= the effect option) */
export enum OptionLevel { OL_HIGH = 0, OL_MEDIUM, OL_LOW }

/** CX2DamageEffect::ParticleData (LoadParticleTable) */
export interface DamageParticleData {
  posType: DamagePositionType;
  particleName: string;
  applyRotate: boolean;
  forceDie: boolean;
  forceDieHit: boolean;
  triggerCount: number;
  triggerTime: number;
  boneName: string;
  eventTime: number;
  offset: Vec3;
  applyRotatedOffset: boolean;
  rotateDegree: Vec3;
  useGlobalTime: boolean;
  moveAnglePerFrame: Vec3;
  scale: Vec3;
  trace: boolean;
  traceMore: boolean;
  traceDefenderUnit: boolean;
  scaleByMainEffectScaleY: boolean;
  showLandHeight: number;
  reverseY: boolean;
  showLevel: OptionLevel;
}

/** CX2DamageEffect::DamageEffectData (CREATE_ / DIE_ / HIT_DAMAGE_EFFECT) */
export interface DamageEffectData {
  posType: DamagePositionType;
  damageEffectName: string;
  boneName: string;
  eventTime: number;
  applyRotate: boolean;
  applyRotateOrigin: boolean;
  applyRotatedOffset: boolean;
  rotateDegree: Vec3;
  offset: Vec3;
  applyMatrix: boolean;
  autoDie: boolean;
  groupId: number;
  inheritBuffFactor: boolean;
  landCrashOnly: boolean;
  lifeTimeOnly: boolean;
  /** HIT_DAMAGE_EFFECT: MAIN_EFFECT_SCALE_* / PASSIVE_PARTICLE_* */
  mainEffectScale: Vec3;
  passiveParticleScale: Vec3;
}

/** CX2DamageEffect::CameraData */
export interface DamageCameraData {
  unitSelect: DamageUnitSelect;
  crashType: number;
  speed: number;
  accel: number;
  gap: number;
  time: number;
  eventTime: number;
}
/** CX2DamageEffect::ScreenData */
export interface DamageScreenData { unitSelect: DamageUnitSelect; eventTime: number; clearCount: number; color: [number, number, number, number] }
/** CX2DamageEffect::SoundData */
export interface DamageSoundData { eventTime: number; fileName: string; rate: number; useGlobalTime: boolean; loop: boolean }

export interface LockOnData {
  type: LockOnType;
  curveSpeed: number;
  inDistanceToDieEffect: number;
  timeUnlockFromStart: number;
  unlockTime: number;
  range: number;
  notTargetPreLockOnTarget: boolean;
  onlyFront: boolean;
  notFindTargetMoveStop: boolean;
}
export interface BlackHoleData { draggingSpeed: number; draggingRange: number; dragOnlyHittedUnit: boolean; canPassUnit: boolean }
export interface SinMoveData { moveMax: number; moveMin: number; timeMax: number; timeMin: number }
export interface AfterImageData { startTime: number; endTime: number; layer: number; color: [number, number, number, number] }

export interface DamageEffectTemplet {
  name: string;
  /** MAIN_EFFECT_NAME, MAIN_EFFECT_NAME1, ... (iMeshPlayerIndex) on the game major mesh player */
  mainEffectNames: string[];
  /** MAIN_EFFECT_TIME (RIDING_SYSTEM): > -1 overrides the mesh's max life time */
  mainEffectTime: number;
  notCull: boolean;
  effectType: number;
  damageTime: number;
  attackedByUnit: boolean;
  attackedByEffect: boolean;
  reflect: boolean;
  attackTime: [number, number];
  useGlobalTime: boolean;
  damageDataChangeTime: number;
  damageDataChangeTimeGlobalTime: number;
  clearHitUnitOnDamageDataChange: boolean;
  followLine: boolean;
  followLineNew: boolean;
  refreshLandPos: boolean;
  reactAnimSpeed: number;
  followOnLine: boolean;
  mustOnLine: boolean;
  applyScaleByUnit: boolean;
  inheritForceDownRate: boolean;
  groupDamage: boolean;
  useCannonBall: boolean;
  changeDamageTime: boolean;
  lockOn?: LockOnData;
  blackHole?: BlackHoleData;
  sinMove?: SinMoveData;
  afterImage?: AfterImageData;
  dieDamageEffects: DamageEffectData[];
  startParticles: DamageParticleData[];
  passiveParticles: DamageParticleData[];
  timeParticles: DamageParticleData[];
  cameras: DamageCameraData[];
  screens: DamageScreenData[];
  sounds: DamageSoundData[];
  createDamageEffects: DamageEffectData[];
  hitParticles: DamageParticleData[];
  hitDamageEffects: DamageEffectData[];
  /** DAMAGE_DATA / DAMAGE_DATA_NEXT as plain tables (SetDamageDataFromLUA is not ported) */
  damageData?: unknown;
  damageDataNext?: unknown;
}

export interface DamageEffects {
  templets: Map<string, DamageEffectTemplet>;
  errors: { file: string; error: string }[];
}

/** CKTDGCamera::SHAKE_TYPE DECT_UP_DOWN (CameraData's CRASH_TYPE default) */
const DECT_UP_DOWN = 3;

function reader(L: KLuaManager) {
  return {
    f: (k: string, d: number) => L.float(k) ?? d,
    i: (k: string, d: number) => L.int(k) ?? d,
    b: (k: string, d: boolean) => L.bool(k) ?? d,
    s: (k: string) => L.string(k) ?? "",
  };
}

/** CEffect::LoadParticleTable (the current table) */
export function readParticleTable(L: KLuaManager): DamageParticleData {
  const { f, i, b, s } = reader(L);
  return {
    posType: i("POSITION_TYPE", DamagePositionType.DEPT_BONE),
    particleName: s("PARTICLE_NAME"),
    applyRotate: b("APPLY_ROTATE", true),
    forceDie: b("FORCE_DIE", false),
    forceDieHit: b("FORCE_DIE_HIT", false),
    triggerCount: i("TRIGGER_COUNT", -1),
    triggerTime: f("TRIGGER_TIME", -1),
    boneName: s("BONE_NAME"),
    eventTime: f("EVENT_TIME", -1),
    offset: [f("OFFSET_X", 0), f("OFFSET_Y", 0), f("OFFSET_Z", 0)],
    applyRotatedOffset: b("APPLY_ROTATED_OFFSET", false),
    rotateDegree: [f("ROTATE_X", 0), f("ROTATE_Y", 0), f("ROTATE_Z", 0)],
    useGlobalTime: b("USE_GLOBAL_TIME", false),
    moveAnglePerFrame: [f("MOVE_ANGLE_X_PER_FRAME", 0), f("MOVE_ANGLE_Y_PER_FRAME", 0), f("MOVE_ANGLE_Z_PER_FRAME", 0)],
    scale: [f("SCALE_X", 1), f("SCALE_Y", 1), f("SCALE_Z", 1)],
    trace: b("TRACE", true),
    traceMore: b("TRACE_MORE", false),
    traceDefenderUnit: b("TRACE_DEFENDER_UNIT", false),
    scaleByMainEffectScaleY: b("SCALE_BY_MAINEFFECT_SCALE_Y", false),
    showLandHeight: f("SHOW_INNER_LANDHEIGHT", 99999),
    reverseY: b("REVERSE_Y", false),
    showLevel: i("SHOW_LEVEL", OptionLevel.OL_LOW),
  };
}

function emptyDamageEffectData(): DamageEffectData {
  return {
    posType: DamagePositionType.DEPT_BONE, damageEffectName: "", boneName: "", eventTime: -1, applyRotate: true,
    applyRotateOrigin: false, applyRotatedOffset: false, rotateDegree: [0, 0, 0], offset: [0, 0, 0], applyMatrix: false,
    autoDie: false, groupId: -1, inheritBuffFactor: false, landCrashOnly: false, lifeTimeOnly: false,
    mainEffectScale: [0, 0, 0], passiveParticleScale: [0, 0, 0],
  };
}

/** the keys every Load*DamageEffect reads */
function readDamageEffectCommon(L: KLuaManager, d: DamageEffectData): void {
  const { f, i, b, s } = reader(L);
  d.posType = i("POSITION_TYPE", DamagePositionType.DEPT_BONE);
  d.damageEffectName = s("DAMAGE_EFFECT_NAME");
  d.boneName = s("BONE_NAME");
  d.applyRotate = b("APPLY_ROTATE", true);
  d.applyRotatedOffset = b("APPLY_ROTATED_OFFSET", false);
  d.rotateDegree = [f("ROTATE_X", 0), f("ROTATE_Y", 0), f("ROTATE_Z", 0)];
  d.offset = [f("OFFSET_X", 0), f("OFFSET_Y", 0), f("OFFSET_Z", 0)];
  d.inheritBuffFactor = b("INHERIT_BUFF_FACTOR", false);
}

/** BeginTable( name, index ) = "%s%d" from 0 to the first missing index */
function list<T>(L: KLuaManager, name: string, read: () => T | undefined): T[] {
  const out: T[] = [];
  for (let n = 0; L.beginTable(`${name}${n}`); n++) {
    const v = read();
    if (v !== undefined) out.push(v);
    L.endTable();
  }
  return out;
}

/** The CEffect constructor's reads with L inside the templet's table. */
export function readDamageEffectTemplet(L: KLuaManager, name: string, raw?: LuaTable): DamageEffectTemplet {
  const { f, i, b, s } = reader(L);
  const mainEffectNames = [s("MAIN_EFFECT_NAME")];
  for (let n = 1; L.string(`MAIN_EFFECT_NAME${n}`) !== undefined; n++) mainEffectNames.push(s(`MAIN_EFFECT_NAME${n}`));
  const t: DamageEffectTemplet = {
    name, mainEffectNames,
    mainEffectTime: f("MAIN_EFFECT_TIME", -1),
    notCull: b("NOT_CULL", false),
    effectType: i("EFFECT_TYPE", 0),
    damageTime: i("DAMAGE_TIME", 1),
    attackedByUnit: b("ATTACKED_BY_UNIT", false),
    attackedByEffect: b("ATTACKED_BY_EFFECT", false),
    reflect: b("REFLECT", false),
    attackTime: [f("ATTACK_TIME_START", 0), f("ATTACK_TIME_END", 100)],
    useGlobalTime: b("USE_GLOBAL_TIME", false),
    damageDataChangeTime: f("DAMAGE_DATA_CHANGE_TIME", -1),
    damageDataChangeTimeGlobalTime: f("DAMAGE_DATA_CHANGE_TIME_GLOBAL_TIME", -1),
    clearHitUnitOnDamageDataChange: b("CLEAR_HIT_UNIT_ON_DAMAGE_DATA_CHANGE", false),
    followLine: b("FOLLOW_LINE", false),
    followLineNew: b("FOLLOW_LINE_NEW", false),
    refreshLandPos: b("REFRESH_LAND_POS", true),
    reactAnimSpeed: f("REACT_ANIMSPEED", 0),
    followOnLine: b("FOLLOW_ON_LINE", false),
    mustOnLine: b("MUST_ON_LINE", false),
    applyScaleByUnit: b("APPLY_SCALE_BY_UNIT", true),
    inheritForceDownRate: b("INHERIT_FORCEDOWNRATE", false),
    groupDamage: b("GROUP_DAMAGE", false),
    useCannonBall: b("USE_CANNONBALL", false),
    changeDamageTime: b("CHANGE_DAMAGE_TIME", false),
    dieDamageEffects: [], startParticles: [], passiveParticles: [], timeParticles: [], cameras: [], screens: [],
    sounds: [], createDamageEffects: [], hitParticles: [], hitDamageEffects: [],
  };
  if (L.beginTable("LOCK_ON_DATA")) {
    t.lockOn = {
      type: i("LOCK_ON_TYPE", LockOnType.LOT_NONE), curveSpeed: f("CURVE_SPEED", 0),
      inDistanceToDieEffect: f("IN_DISTANCE_TO_DIE_EFFECT", -1), timeUnlockFromStart: f("TIME_UNLOCK_FROM_START", 0),
      unlockTime: f("TIME_UNLOCK_AFTER_START", 9999), range: f("TARGET_RANGE", -1),
      notTargetPreLockOnTarget: b("NOT_TARGET_PRE_LOCK_ON_TARGET", false), onlyFront: b("ONLY_FRONT", false),
      notFindTargetMoveStop: b("NOT_FIND_TARGET_MOVE_STOP", false),
    };
    L.endTable();
  }
  if (L.beginTable("BLACKHOLE_DATA")) {
    t.blackHole = {
      draggingSpeed: f("DRAGGING_SPEED", 1), draggingRange: f("DRAGGING_RANGE", 1),
      dragOnlyHittedUnit: b("DRAG_ONLY_HITTED_UNIT", false), canPassUnit: b("CAN_PASS_UNIT", false),
    };
    L.endTable();
  }
  if (L.beginTable("SIN_MOVE_DATA")) {
    t.sinMove = { moveMax: f("SIN_MOVE_MAX", 0), moveMin: f("SIN_MOVE_MIN", 0), timeMax: f("SIN_MOVE_TIME_MAX", 0), timeMin: f("SIN_MOVE_TIME_MIN", 0) };
    L.endTable();
  }
  t.dieDamageEffects = list(L, "DIE_DAMAGE_EFFECT", () => {
    const d = emptyDamageEffectData();
    readDamageEffectCommon(L, d);
    d.landCrashOnly = b("LAND_CRASH_ONLY", false);
    d.lifeTimeOnly = b("LIFE_TIME_ONLY", false);
    d.groupId = i("SET_GROUP_ID", -1);
    return d;
  });
  t.startParticles = list(L, "START_PARTICLE", () => readParticleTable(L));
  t.passiveParticles = list(L, "PASSIVE_PARTICLE", () => readParticleTable(L));
  t.timeParticles = list(L, "TIME_PARTICLE", () => readParticleTable(L));
  t.cameras = list(L, "CAMERA", () => ({
    unitSelect: i("UNIT_SELECT", DamageUnitSelect.DEUS_ALL), crashType: i("CRASH_TYPE", DECT_UP_DOWN),
    speed: f("SPEED", 0), accel: f("ACCEL", 0), gap: f("GAP", 0), time: f("TIME", 0), eventTime: f("EVENT_TIME", 0),
  }));
  t.screens = list(L, "SCREEN", () => ({
    unitSelect: i("UNIT_SELECT", DamageUnitSelect.DEUS_ALL), eventTime: f("EVENT_TIME", 0), clearCount: i("COUNT", 1),
    color: [f("COLOR_R", 1), f("COLOR_G", 1), f("COLOR_B", 1), f("COLOR_A", 1)] as [number, number, number, number],
  }));
  t.sounds = list(L, "SOUND", () => ({
    eventTime: f("EVENT_TIME", 0), fileName: s("FILE_NAME"), rate: i("RATE", 100), useGlobalTime: b("USE_GLOBAL_TIME", false), loop: b("LOOP", false),
  }));
  t.createDamageEffects = list(L, "CREATE_DAMAGE_EFFECT", () => {
    const d = emptyDamageEffectData();
    readDamageEffectCommon(L, d);
    d.eventTime = f("EVENT_TIME", -1);
    d.applyRotateOrigin = b("APPLY_ROTATE_ORIGIN", false);
    d.applyMatrix = b("APPLY_MATRIX", false);
    d.autoDie = b("AUTO_DIE", false);
    d.groupId = i("SET_GROUP_ID", -1);
    return d;
  });
  t.hitParticles = list(L, "HIT_PARTICLE", () => readParticleTable(L));
  t.hitDamageEffects = list(L, "HIT_DAMAGE_EFFECT", () => {
    const d = emptyDamageEffectData();
    readDamageEffectCommon(L, d);
    d.applyRotateOrigin = b("APPLY_ROTATE_ORIGIN", false);
    d.mainEffectScale = [f("MAIN_EFFECT_SCALE_X", 0), f("MAIN_EFFECT_SCALE_Y", 0), f("MAIN_EFFECT_SCALE_Z", 0)];
    d.passiveParticleScale = [f("PASSIVE_PARTICLE_X", 0), f("PASSIVE_PARTICLE_Y", 0), f("PASSIVE_PARTICLE_Z", 0)];
    return d;
  });
  if (L.beginTable("AFTER_IMAGE")) {
    t.afterImage = {
      startTime: f("AFTER_IMAGE_STARTTIME", -1), endTime: f("AFTER_IMAGE_ENDTIME", -1), layer: i("AFTER_IMAGE_LAYER", 0),
      color: [f("AFTER_IMAGE_COLOR_R", 1), f("AFTER_IMAGE_COLOR_G", 1), f("AFTER_IMAGE_COLOR_B", 1), f("AFTER_IMAGE_COLOR_A", 1)],
    };
    L.endTable();
  }
  if (raw) {
    const dd = raw.getStr("DAMAGE_DATA");
    if (dd instanceof LuaTable) t.damageData = plain(dd);
    const dn = raw.getStr("DAMAGE_DATA_NEXT");
    if (dn instanceof LuaTable) t.damageDataNext = plain(dn);
  }
  return t;
}

/** Every templet of a damage-effect environment (its own table-valued keys). */
export function readDamageEffectEnv(host: LuaHost, env: LuaTable, into = new Map<string, DamageEffectTemplet>()): Map<string, DamageEffectTemplet> {
  const L = new KLuaManager(host.vm, env);
  for (const [k, v] of env.entries()) {
    if (typeof k !== "string" || !(v instanceof LuaTable)) continue;
    const name = decodeLuaString(k);
    if (!L.beginTable(k)) continue;
    into.set(name, readDamageEffectTemplet(L, name, v));
    L.endTable();
  }
  return into;
}

/** X2Game: new CX2DamageEffect + OpenScriptFile( DamageEffect.lua / DamageEffect_INT.lua ). */
export function loadDamageEffects(host: LuaHost): DamageEffects {
  const out: DamageEffects = { templets: new Map(), errors: [] };
  const env = host.newEnv();
  for (const f of DAMAGE_EFFECT_FILES) {
    if (!host.assets.read(f)) { out.errors.push({ file: f, error: "not found" }); continue; }
    if (!host.doBuffer(f, env)) out.errors.push({ file: f, error: "LoadAndDoMemory failed" });
  }
  readDamageEffectEnv(host, env, out.templets);
  return out;
}

/**
 * Every damage effect `name` can lead to (itself, CREATE_ / DIE_ / HIT_DAMAGE_EFFECT, recursively)
 * with the game-major mesh and particle templets they use.
 */
export function damageEffectClosure(all: Map<string, DamageEffectTemplet>, names: Iterable<string>): { templets: DamageEffectTemplet[]; meshes: string[]; particles: string[]; missing: string[] } {
  const seen = new Set<string>();
  const templets: DamageEffectTemplet[] = [];
  const meshes = new Set<string>(), particles = new Set<string>(), missing = new Set<string>();
  const todo = [...names];
  while (todo.length) {
    const n = todo.pop()!;
    if (!n || seen.has(n)) continue;
    seen.add(n);
    const t = all.get(n);
    if (!t) { missing.add(n); continue; }
    templets.push(t);
    for (const m of t.mainEffectNames) if (m) meshes.add(m);
    for (const p of [...t.startParticles, ...t.passiveParticles, ...t.timeParticles, ...t.hitParticles]) if (p.particleName) particles.add(p.particleName);
    for (const d of [...t.createDamageEffects, ...t.dieDamageEffects, ...t.hitDamageEffects]) todo.push(d.damageEffectName);
  }
  return { templets, meshes: [...meshes], particles: [...particles], missing: [...missing] };
}
