/**
 * CX2EffectSet templets (X2Lib/X2EffectSet.cpp): the UI and game effect sets as X2StateStartUp
 * opens them:
 *   g_pData->ResetUIEffectSet( "UIEffectSet.lua" ); ResetGameEffectSet( "EffectSet.lua" );
 *   GetUIEffectSet()->OpenScriptFile( "UIEffectSet_INT.lua" ); GetGameEffectSet()->OpenScriptFile( "EffectSet_INT.lua" );
 * OpenScriptFile declares `g_pEffectSet` = this before LoadLuaTinker, and each script calls
 * g_pEffectSet:AddEffectSetTemplet_LUA{ ... } per templet.
 *
 * AddEffectSetTemplet_LUA: NAME required and not yet registered (a duplicate is rejected, the first
 * one stays); EFFECT0, EFFECT1, ... (KLuaManager::BeginTable(name, index) = "%s%d") until the first
 * missing index, each needing a valid EFFECT_TYPE and NAME (invalid ones are skipped but the index
 * still advances); CAMERA_SHAKE0, ... the same with SHAKE_TYPE.
 */
import type { LuaValue } from "../lua/types.ts";
import { KLuaManager } from "./kluamanager.ts";
import { EngineObject, type LuaHost } from "./luahost.ts";

export enum EffectType {
  ET_INVALID = 0, ET_DAMAGE_EFFECT, ET_MESH_PLAYER_UI_MAJOR, ET_MESH_PLAYER_UI_MINOR, ET_MESH_PLAYER_GAME_MAJOR,
  ET_MESH_PLAYER_GAME_MINOR, ET_PARTICLE_UI_MAJOR, ET_PARTICLE_UI_MINOR, ET_PARTICLE_GAME_MAJOR, ET_PARTICLE_GAME_MINOR,
}
export enum EffectSetTimerType { ESTT_ANIM = 0, ESTT_CUSTOM }

type Vec3 = [number, number, number];

/** CX2EffectSet::EffectData */
export interface EffectData {
  type: EffectType;
  name: string;
  hyperName: string;
  startTime: number;
  boneName: string;
  weaponBoneName: string;
  weaponIndex: number;
  modelIndex: number;
  ridingPetBoneName: string;
  positionOffset: Vec3;
  trace: boolean;
  traceMore: boolean;
  traceMatrix: boolean;
  reverseY: boolean;
  landPosition: boolean;
  rotateRel: Vec3;
  applyUnitRotation: boolean;
  applyInstanceScale: boolean;
  scale: Vec3;
  scaleOnLeft: Vec3;
  startWhenTraceTargetDead: boolean;
  passiveEffect: boolean;
  useSubAttackListSet: boolean;
  setOverUI: boolean;
  boneTraceTargetMesh: boolean;
  traceUserTargetForce: boolean;
  /** LIMIT_DISTANCE² when LIMIT_DISTANCE > 0, else -1 */
  limitDistanceSq: number;
}

/** CX2EffectSet::CameraShakeData */
export interface CameraShakeData {
  shakeType: number;
  startTime: number;
  limitDistanceSq: number;
  oneDirSpeed: number;
  oneDirAccel: number;
  twoDirGap: number;
  twoDirTime: number;
  twoDirTimeGap: number;
  fixedLookVec: boolean;
  eyeShakeCount: number;
  eyeMoveSpeed: [number, number];
  eyeMoveRange: [number, number];
  lookAtShakeCount: number;
  lookAtMoveSpeed: [number, number];
  lookAtMoveRange: [number, number];
}

/** CX2EffectSet::EffectSetData */
export interface EffectSetData {
  name: string;
  effects: EffectData[];
  cameraShakes: CameraShakeData[];
  timerType: EffectSetTimerType;
  affectedByUnitScale: boolean;
  deleteShakeCount: number;
}

export type EffectSetId = "ui" | "game";

export const EFFECT_SET_FILES: Record<EffectSetId, string[]> = {
  ui: ["UIEffectSet.lua", "UIEffectSet_INT.lua"],
  game: ["EffectSet.lua", "EffectSet_INT.lua"],
};

export interface EffectSets {
  sets: Record<EffectSetId, Map<string, EffectSetData>>;
  /** per file: LoadLuaTinker failed / missing */
  errors: { file: string; error: string }[];
  /** AddEffectSetTemplet_LUA calls that returned false (no NAME / duplicate) */
  rejected: { set: EffectSetId; name: string; reason: string }[];
  /** EFFECTn / CAMERA_SHAKEn tables skipped (invalid type / no name) */
  skipped: { set: EffectSetId; name: string; table: string }[];
}

/** CKTDGCamera::SHAKE_TYPE DECT_INVALID */
const DECT_INVALID = 0;
/** CameraShakeData() m_iLimitDistanceSq( LIMIT_DISTANCE_SQ ) / IGNORE_DISTANCE */
export const LIMIT_DISTANCE_SQ = 800 * 800; // X2Define.h LIMIT_DISTANCE 800
export const IGNORE_DISTANCE = -1;

export function readEffectSetTemplet(L: KLuaManager): { data?: EffectSetData; reason?: string; skipped: string[] } {
  const skipped: string[] = [];
  const name = L.string("NAME") ?? "";
  if (!name) return { reason: "no NAME", skipped };
  const f = (k: string, d: number) => L.float(k) ?? d;
  const i = (k: string, d: number) => L.int(k) ?? d;
  const b = (k: string, d: boolean) => L.bool(k) ?? d;
  const s = (k: string) => L.string(k) ?? "";
  const data: EffectSetData = {
    name, effects: [], cameraShakes: [],
    timerType: i("EVENT_TIMER_TYPE", EffectSetTimerType.ESTT_ANIM),
    affectedByUnitScale: b("AFFECTED_BY_UNIT_SCALE", true),
    deleteShakeCount: i("DELETE_SHAKE_COUNT", -1),
  };
  for (let n = 0; L.beginTable(`EFFECT${n}`); n++) {
    const type = i("EFFECT_TYPE", EffectType.ET_INVALID);
    const ename = type === EffectType.ET_INVALID ? "" : s("NAME");
    if (type !== EffectType.ET_INVALID && ename) {
      const lim = f("LIMIT_DISTANCE", -1);
      data.effects.push({
        type, name: ename, hyperName: s("HYPER_NAME"), startTime: f("START_TIME", 0),
        boneName: s("BONE_NAME"), weaponBoneName: s("WEAPON_BONE_NAME"),
        weaponIndex: i("WEAPON_BONE_WEAPON_INDEX", 0), modelIndex: i("WEAPON_BONE_MODEL_INDEX", 0),
        ridingPetBoneName: s("RIDING_PET_BONE_NAME"),
        positionOffset: [f("POSITION_OFFSET_X", 0), f("POSITION_OFFSET_Y", 0), f("POSITION_OFFSET_Z", 0)],
        trace: b("TRACE", false), traceMore: b("TRACE_MORE", false), traceMatrix: b("TRACE_MATRIX", false),
        reverseY: b("REVERSE_Y", false), landPosition: b("USE_LAND_POSITION", false),
        rotateRel: [f("ROTATE_X", 0), f("ROTATE_Y", 0), f("ROTATE_Z", 0)],
        applyUnitRotation: b("APPLY_UNIT_ROTATION", true), applyInstanceScale: b("APPLY_INSTANCE_SCALE", true),
        scale: [f("SCALE_X", 0), f("SCALE_Y", 0), f("SCALE_Z", 0)],
        scaleOnLeft: [f("SCALE_X_ON_LEFT", 0), f("SCALE_Y_ON_LEFT", 0), f("SCALE_Z_ON_LEFT", 0)],
        startWhenTraceTargetDead: b("START_WHEN_TRACE_TARGET_DEAD", false), passiveEffect: b("PASSIVE_EFFECT", false),
        useSubAttackListSet: b("USE_SUB_ATTACK_LIST_SET", false), setOverUI: b("SET_OVER_UI", false),
        boneTraceTargetMesh: b("BONE_TRACE_TARGET_MESH", false), traceUserTargetForce: b("TRACE_USER_TARGET_FORCE", false),
        limitDistanceSq: lim > 0 ? Math.fround(lim * lim) : -1,
      });
    } else skipped.push(`EFFECT${n}`);
    L.endTable();
  }
  for (let n = 0; L.beginTable(`CAMERA_SHAKE${n}`); n++) {
    const shakeType = i("SHAKE_TYPE", DECT_INVALID);
    if (shakeType !== DECT_INVALID) {
      const lim = i("LIMIT_DISTANCE", 0);
      data.cameraShakes.push({
        shakeType, startTime: f("START_TIME", 0),
        limitDistanceSq: lim === IGNORE_DISTANCE ? IGNORE_DISTANCE : lim !== 0 ? lim * lim : LIMIT_DISTANCE_SQ,
        oneDirSpeed: f("ONE_DIR_SPEED", 0), oneDirAccel: f("ONE_DIR_ACCEL", 0),
        twoDirGap: f("TWO_DIR_GAP", 0), twoDirTime: f("TWO_DIR_TIME", 0), twoDirTimeGap: f("TWO_DIR_TIME_GAP", Math.fround(0.05)),
        fixedLookVec: b("FIXED_LOOK_VEC", false),
        eyeShakeCount: i("EYE_SHAKE_COUNT", 0),
        eyeMoveSpeed: [f("EYE_MOVE_SPEED_MIN", 0), f("EYE_MOVE_SPEED_MAX", 0)],
        eyeMoveRange: [f("EYE_MOVE_RANGE_MIN", 0), f("EYE_MOVE_RANGE_MAX", 0)],
        lookAtShakeCount: i("LOOK_AT_SHAKE_COUNT", 0),
        lookAtMoveSpeed: [f("LOOK_AT_MOVE_SPEED_MIN", 0), f("LOOK_AT_MOVE_SPEED_MAX", 0)],
        lookAtMoveRange: [f("LOOK_AT_MOVE_RANGE_MIN", 0), f("LOOK_AT_MOVE_RANGE_MAX", 0)],
      });
    } else skipped.push(`CAMERA_SHAKE${n}`);
    L.endTable();
  }
  return { data, skipped };
}

/**
 * Run the four effect-set scripts on `host` (a client Lua state from createClientLua). Each set is
 * its own CX2EffectSet object, declared as g_pEffectSet while its scripts run.
 */
export function loadEffectSets(host: LuaHost): EffectSets {
  const out: EffectSets = { sets: { ui: new Map(), game: new Map() }, errors: [], rejected: [], skipped: [] };
  const objs = new Map<EngineObject, EffectSetId>();
  host.implement("CX2EffectSet", {
    AddEffectSetTemplet_LUA: (self, _a, raw: LuaValue[]) => {
      const set = objs.get(self);
      if (!set) return false;
      const L = KLuaManager.forCall(host.vm, host.wrap(self), raw);
      const r = readEffectSetTemplet(L);
      const m = out.sets[set];
      for (const t of r.skipped) out.skipped.push({ set, name: r.data?.name ?? "", table: t });
      if (!r.data) { out.rejected.push({ set, name: "", reason: r.reason ?? "" }); return false; }
      if (m.has(r.data.name)) { out.rejected.push({ set, name: r.data.name, reason: "duplicate" }); return false; }
      m.set(r.data.name, r.data);
      return true;
    },
  });
  for (const set of ["ui", "game"] as EffectSetId[]) {
    const obj = new EngineObject("CX2EffectSet");
    objs.set(obj, set);
    for (const f of EFFECT_SET_FILES[set]) {
      host.decl("g_pEffectSet", obj);
      if (!host.assets.read(f)) { out.errors.push({ file: f, error: "not found" }); continue; }
      if (!host.loadLuaTinker(f)) out.errors.push({ file: f, error: "LoadLuaTinker failed" });
    }
  }
  return out;
}
