/**
 * CKTDGLineMap loading (KTDXLIB/KTDGLineMap.cpp): the walkable line segments of a world.
 *
 * CX2World::SetLineMap_LUA -> CKTDGLineMap::LoadLineMap: decl g_pLineMap, LoadAndDoMemory on the
 * shared state. A line map script calls
 *   g_pLineMap:SetLandHeight(y)
 *   g_pLineMap:AddStartPos(key, D3DXVECTOR3(...), bRight, lineIndex)   (m_mapStartInfo[key] = ...)
 *   g_pLineMap:SetTeamStartPos(bRed, D3DXVECTOR3(...), bRight, lineIndex)
 *   g_pLineMap:AddLine_LUA{ LINE_TYPE = ..., START_POS = D3DXVECTOR3(...), ... }
 *   g_pLineMap:AddCameraData_LUA{ ... }
 *
 * HK build: LINKED_LINE is not in the binary, so LINKED_LINEMAP_JUMP_MONSTER_TEST is off and a
 * line with LINE_DEPTH != 0 is dropped (AddLine_LUA returns false). FIX_LINE_TYPE_WALL (2010) is
 * taken as on: walls are also appended to the line list and get an index (the tool-written
 * LINE_NUM agrees with that index on every shipped map; see test/engine/world.test.ts).
 * START_POS / END_POS are read from the argument table (X2OPTIMIZE_AVOID_LUA_RUNTIME_INTERPRETING
 * reads them with LUA_GET_USER_DEFINED_TYPE_VALUE; the non-optimised build reads the same field
 * through TableBind).
 */
import type { LuaValue } from "../lua/types.ts";
import { KLuaManager } from "./kluamanager.ts";
import { EngineObject, plain, type LuaHost } from "./luahost.ts";

export type Vec3 = [number, number, number];

export enum LineType {
  INVALID = -1, NORMAL = 0, WALL, POTAL, HOLE, JUMP_UP_REL, JUMP_UP_ABS, BUNGEE, MONSTER_ROAD, UNIT_ROAD, OTHER_ROAD, CLIFF,
}

export interface LineData {
  lineIndex: number;
  lineType: number;
  enable: boolean;
  potalGroup: number;
  stopFactor: number;
  dustType: number;
  beforeLine: number;
  nextLine: number;
  canDown: boolean;
  lineSet: number;
  speed: number;
  jumpSpeed: [number, number];
  teleportLine: number;
  enableWallJump: boolean;
  monsterAllowed: boolean;
  canPass: boolean;
  cliffHeight: number;
  cameraIndex: number;
  otherRoadUp: boolean;
  triggerId: number;
  triggerOnLine: boolean;
  underWater: boolean;
  waterHeight: number;
  buoyancy: number;
  resistance: number;
  animSpeed: number;
  varianceOxygen: number;
  lineColor: [number, number, number, number];
  forceChangeColor: boolean;
  tempLineMap: boolean;
  directionOption: number;
  keyStopTime: number;
  lineTypeAfterClearStage: number;
  changeAfterClearStage: number;
  changeAfterClearSubStage: number;
  portalWhenActiveRaid: boolean;
  startPos: Vec3;
  endPos: Vec3;
  /** D3DXVec3Normalize(end - start) (MakeLine). */
  dirVector: Vec3;
  /** LINE_NUM as written by the world tool (not read by the client). */
  toolLineNum?: number;
}

export interface StartInfo { pos: Vec3; right: boolean; lineIndex: number }

export interface CameraData {
  relative: boolean;
  relativeEye?: Vec3;
  repositionSpeed?: number;
  focusUnit?: boolean;
  eye?: Vec3;
  lookAt?: Vec3;
}

export interface LineMap {
  fileName: string;
  landHeight: number;
  lines: LineData[];
  /** Indices into `lines` of LT_WALL lines (m_WallList). */
  walls: number[];
  startPos: Map<number, StartInfo>;
  redTeamStart: StartInfo[];
  blueTeamStart: StartInfo[];
  cameras: CameraData[];
  /** Bounds over non-bungee, non-wall lines (m_fXMin..m_fYMax). */
  bounds?: { xMin: number; xMax: number; yMin: number; yMax: number };
  /** Lines rejected by AddLine_LUA (LINE_DEPTH != 0). */
  rejected: number;
  /** AddLineAnim_LUA / AddTrigger_LUA tables, kept raw. */
  lineAnims: unknown[];
  triggers: unknown[];
}

/** D3DXVECTOR3 argument / table value (lua_tinker val2user) as a tuple. */
export function vec3(v: unknown, def: Vec3 = [0, 0, 0]): Vec3 {
  const o = v instanceof EngineObject ? (v.impl as { x?: number; y?: number; z?: number }) : (v as { x?: number; y?: number; z?: number } | undefined);
  if (!o || typeof o !== "object") return [...def];
  return [Math.fround(o.x ?? 0), Math.fround(o.y ?? 0), Math.fround(o.z ?? 0)];
}

export function newLineMap(fileName: string): LineMap {
  return { fileName, landHeight: 0, lines: [], walls: [], startPos: new Map(), redTeamStart: [], blueTeamStart: [], cameras: [], rejected: 0, lineAnims: [], triggers: [] };
}

/** Registers the CKTDGLineMap bindings; each CKTDGLineMap EngineObject carries its LineMap in impl.map. */
export function bindLineMap(host: LuaHost): void {
  const lm = (self: EngineObject) => (self.impl as { map: LineMap }).map;
  const kl = (self: EngineObject, raw: LuaValue[]) => KLuaManager.forCall(host.vm, host.wrap(self), raw);
  const tableOf = (self: EngineObject, raw: LuaValue[], key: string) => {
    const t = raw.length ? raw[raw.length - 1] : host.wrap(self);
    return host.fromLua(host.vm.index(t, key), "D3DXVECTOR3");
  };
  host.implement("CKTDGLineMap", {
    SetLandHeight: (self, [y]) => { lm(self).landHeight = y as number; },
    AddStartPos: (self, [key, pos, right, line]) => { lm(self).startPos.set(key as number, { pos: vec3(pos), right: !!right, lineIndex: line as number }); },
    SetTeamStartPos: (self, [red, pos, right, line]) => {
      (red ? lm(self).redTeamStart : lm(self).blueTeamStart).push({ pos: vec3(pos), right: !!right, lineIndex: line as number });
    },
    AddLine_LUA: (self, _a, raw) => addLine(lm(self), kl(self, raw), (k) => tableOf(self, raw, k)),
    AddCameraData_LUA: (self, _a, raw) => {
      const L = kl(self, raw);
      const rx = L.float("RELATIVE_EYE_POS_X"), ry = L.float("RELATIVE_EYE_POS_Y"), rz = L.float("RELATIVE_EYE_POS_Z");
      // LUA_GET_VALUE_RETURN(..., bIsRelativePosition = false;) on each missing component
      const relative = rx !== undefined && ry !== undefined && rz !== undefined;
      const c: CameraData = relative
        ? { relative, relativeEye: [rx, ry, rz], repositionSpeed: L.float("CAMERA_REPOSITION_SPEED") ?? 100 }
        : { relative, focusUnit: L.bool("FOCUS_UNIT") ?? true, eye: vec3(tableOf(self, raw, "EYE_POS")), lookAt: vec3(tableOf(self, raw, "LOOKAT_POS")) };
      lm(self).cameras.push(c);
      return true;
    },
    AddLineAnim_LUA: (self, _a, raw) => { lm(self).lineAnims.push(plain(raw.length ? raw[raw.length - 1] : undefined)); return true; },
    AddTrigger_LUA: (self, _a, raw) => { lm(self).triggers.push(plain(raw.length ? raw[raw.length - 1] : undefined)); return true; },
  });
}

function addLine(map: LineMap, L: KLuaManager, vecField: (k: string) => unknown): boolean {
  const i = (k: string, d: number) => L.int(k) ?? d;
  const f = (k: string, d: number) => L.float(k) ?? d;
  const b = (k: string, d: boolean) => L.bool(k) ?? d;
  const ld: LineData = {
    lineIndex: -1,
    lineType: i("LINE_TYPE", LineType.NORMAL),
    enable: b("ENABLE", true),
    potalGroup: i("POTAL_GROUP", -1),
    stopFactor: f("STOP_FACTOR", 1),
    dustType: i("DUST_TYPE", 0),
    beforeLine: i("BEFORE_LINE", -1),
    nextLine: i("NEXT_LINE", -1),
    canDown: b("CAN_DOWN", true),
    lineSet: i("LINE_SET", -1),
    speed: f("SPEED", 0),
    jumpSpeed: [f("JUMP_SPEED_X", 0), f("JUMP_SPEED_Y", 0)],
    teleportLine: i("TELEPORT_LINE", -1),
    enableWallJump: b("ENABLE_WALL_JUMP", false),
    monsterAllowed: b("MONSTER_ALLOWED", true),
    canPass: b("CAN_PASS", true),
    cliffHeight: f("CLIFF_HEIGHT", 0),
    cameraIndex: i("CAMERA_INDEX", -1),
    otherRoadUp: b("OTHER_ROAD_UP", false),
    triggerId: i("TRIGGER_ID", -1),
    triggerOnLine: b("TRIGGER_ON_LINE", true),
    underWater: b("IS_UNDERWATER", false),
    waterHeight: f("UNDERWATER_HEIGHT", 0),
    buoyancy: f("UNDERWATER_BUOYANCY", 0.6),
    resistance: f("UNDERWATER_RESISTANCE", 0.8),
    animSpeed: f("UNDERWATER_ANIMSPEED", 0.9),
    varianceOxygen: f("UNDERWATER_VARIANCEOXYEN", -1),
    lineColor: [f("UNIT_COLOR_R", 0), f("UNIT_COLOR_G", 0), f("UNIT_COLOR_B", 0), 0],
    forceChangeColor: b("FORCE_CHANGE_COLOR", false),
    tempLineMap: false,
    directionOption: 0,
    keyStopTime: 0,
    lineTypeAfterClearStage: LineType.INVALID,
    changeAfterClearStage: -1,
    changeAfterClearSubStage: -1,
    portalWhenActiveRaid: false,
    startPos: [0, 0, 0],
    endPos: [0, 0, 0],
    dirVector: [0, 0, 0],
  };
  if (ld.underWater) ld.dustType = 1; // LDT_WATER_SPLASH
  ld.tempLineMap = b("TEMP_LINE_MAP", false);
  ld.directionOption = i("LINEMAP_DIRECTION_OPTION", 0);
  ld.keyStopTime = f("JUMP_REL_UP_KEYSTOP_TIME", 0);
  ld.lineTypeAfterClearStage = i("CHANGE_LINE_TYPE_AFTER_CLEAR_STAGE", LineType.INVALID);
  ld.changeAfterClearStage = i("CHANGE_AFTER_CLEAR_STAGE", -1);
  ld.changeAfterClearSubStage = i("CHANGE_AFTER_CLEAR_SUB_STAGE", -1);
  ld.portalWhenActiveRaid = b("PORTAL_WHEN_ACTIVE_RAID", false);
  if (i("LINE_DEPTH", 0) !== 0) { map.rejected++; return false; }
  ld.startPos = vec3(vecField("START_POS"));
  ld.endPos = vec3(vecField("END_POS"));
  const num = L.int("LINE_NUM");
  if (num !== undefined) ld.toolLineNum = num;
  const d: Vec3 = [ld.endPos[0] - ld.startPos[0], ld.endPos[1] - ld.startPos[1], ld.endPos[2] - ld.startPos[2]];
  const len = Math.hypot(...d);
  ld.dirVector = len > 0 ? [Math.fround(d[0] / len), Math.fround(d[1] / len), Math.fround(d[2] / len)] : [0, 0, 0];
  if (ld.lineType === LineType.WALL) map.walls.push(map.lines.length);
  map.lines.push(ld);
  ld.lineIndex = map.lines.length - 1;
  if (ld.lineType !== LineType.BUNGEE && ld.lineType !== LineType.WALL) {
    const s = ld.startPos, e = ld.endPos;
    if (map.lines.length === 1) map.bounds = { xMin: s[0], xMax: e[0], yMin: s[1], yMax: e[1] };
    // (as in the client, a map whose first line is a wall/bungee leaves the bounds unset until
    // line 1 qualifies; the min/max below then start from zero)
    const B = (map.bounds ??= { xMin: 0, xMax: 0, yMin: 0, yMax: 0 });
    B.xMin = Math.min(s[0], B.xMin, e[0]);
    B.yMin = Math.min(s[1], B.yMin, e[1]);
    B.xMax = Math.max(s[0], B.xMax, e[0]);
    B.yMax = Math.max(s[1], B.yMax, e[1]);
  }
  return true;
}
