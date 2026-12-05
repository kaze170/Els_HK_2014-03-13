/**
 * Dungeons (X2Lib/X2DungeonManager.cpp, X2Dungeon.cpp, X2DungeonStage.cpp, X2DungeonSubStage.cpp).
 *
 * DungeonManager.load(): CX2DungeonManager::OpenScriptFile("DungeonData.lua") with
 * g_pDungeonManager bound. The script calls
 *   g_pDungeonManager:AddDefaultRoomTitle_LUA(stringIndex)
 *   g_pDungeonManager:AddDungeonData{ dungeonID = ..., dataFileName = ..., ... }
 * AddDungeonData_LUA reads the table with KLuaManager (depth 1, top = the table). The HK build has
 * every SERV_* / HENIR_TEST / MODIFY_DUNGEON_STAGING key (their strings are in x2.exe); the
 * X2TOOL keys (toolDungeonName, m_NPCLevel) are not read. A duplicate dungeonID is rejected (the
 * first entry stays). Unit tables: COMMON -> UT_NONE, AISHA -> UT_ARME, RENA -> UT_LIRE, plus
 * NEW_CHARACTER_CHUNG / ARA_CHARACTER_BASE / NEW_CHARACTER_EL (KTDXLIB/Always.h); no shipped
 * entry has an ADD table, so SERV_9TH_NEW_CHARACTER does not matter here.
 *
 * openDungeon(): CX2Dungeon::OpenScriptFile(m_DataFileName): LoadLuaTinker(file) on the shared
 * state (defines the trigger functions), then LoadAndDoMemory in a new environment and read
 * STAGE_LIST from it (KLuaManager(L, 0, bInNewEnv = true)). BeginTable(name, i) opens
 * "%s%d" (KLuaManagerProxy::BeginTable), so STAGE0, STAGE1, ... until one is missing.
 *
 * NPCs: the client does not read NPC_GROUP (SubStageData::LoadNPCData is never called outside
 * X2TOOL builds); the server reads it and sends KNPCUnitReq lists with one START_POS chosen and
 * one SUB_NPC rolled per group. `npcs` is the client's LoadNPCData/FetchNPCData reading of the
 * same table without the roll: every SUB_NPC alternative is listed with its SUB_NPC_RATE, and
 * START_POS keeps all candidates. LEVEL <= 0 becomes the dungeon's m_MinLevel, as
 * CX2Dungeon::OpenScriptFile does for the received list.
 */
import { npcLevelStat, type NPCLevelStat } from "./npchit.ts";
import type { StringTable } from "../formats/ess.ts";
import { LuaTable, type LuaValue } from "../lua/types.ts";
import { KLuaManager } from "./kluamanager.ts";
import { EngineObject, type LuaHost } from "./luahost.ts";
import type { Vec3 } from "./linemap.ts";

/** CX2Unit::UNIT_TYPE values used as boss-drop / ending-speech keys. */
export const DUNGEON_UNIT_TABLES: [string, number][] = [
  ["COMMON", 0], ["ELSWORD", 1], ["AISHA", 2], ["RENA", 3], ["RAVEN", 4], ["EVE", 5], ["CHUNG", 6], ["ARA", 7], ["ELESIS", 8],
];
const ENDING_SPEECH_UNITS = DUNGEON_UNIT_TABLES.filter(([k]) => k !== "COMMON");

export enum DifficultyLevel { NORMAL = 0, HARD, EXPERT }
export enum DungeonType { INVALID = 0, NORMAL, HENIR, SECRET }
export enum StageType { NONE = 0, EXTRA_NPC, EXTRA }
export enum ClearType { SUB_STAGE = 0, STAGE, STAGE_FORCE, STAGE_SECRET, GAME, FAILURE }
export enum ClearCondition { KILL_ALL_ACTIVE_NPC = 0, KILL_KEYCODE_NPC, KILL_KEYCODE_NPC_ANY, KILL_NPC_TYPE, KILL_KEYCODE_NPC_COUNT, PORTAL_AFTER_KILL_ALL_ACTIVE_NPC, TIME }
export enum GoType { NONE = 0, RIGHT, LEFT, UP, DOWN }

/** CX2Dungeon::DungeonData */
export interface DungeonData {
  dungeonID: number;
  nameStringId: number;
  name: string;
  dataFileName: string;
  requireDungeonID: number;
  requireItemLevel: number;
  extraRequireDungeonIDs: number[];
  hellMode: boolean;
  requireItemID: number; requireItemCount: number;
  requireItemID2: number; requireItemCount2: number;
  requireSpirit: number;
  difficulty: DifficultyLevel;
  normalOnly: boolean;
  timeLimit: number;
  showStageTime: boolean;
  levelEqualized: boolean; damageEqualized: boolean; eventDungeon: boolean; fixedMembers: number;
  limitedPlayTimes: number; limitedClearTimes: number;
  minLevel: number; maxLevel: number;
  loungeWorldID: number;
  dungeonType: DungeonType;
  relativeMonsterLevel: boolean;
  description: string;
  hideLoadingTip: boolean;
  /** UNIT_TYPE -> item IDs (BOSS_DROP_ITEM); absent when the table is missing */
  bossDropItems?: Map<number, number[]>;
  ui: {
    textureName: string; pieceName: string; explanation: string; popUpOffset: [number, number];
    loadingScreen: string; loadingScreen2: string; autoRoomTitles: string[];
  };
  /** ENDING_SPEECH0, 1, ...: UNIT_TYPE -> speech sets (each a list of lines) */
  endingSpeech: Map<number, string[][]>[];
}

export interface NextStage { clearType: ClearType; stage: number; subStage: number; rate: number; endingSpeechIndex: number }
export interface ClearCond {
  condition: ClearCondition; enable: boolean; delay: number; next: NextStage[];
  portalLines: number[];
  /** NPC_KEYCODE (key) or NPC_KEYCODE_AND_COUNT (key, count) */
  npcKeyCodes: { key: number; count: number }[];
  npcIDs: number[];
  clearTime: number;
}
export interface Curtain { lineIndex: number; atStart: boolean; lookLeft: boolean }
export interface Trigger { host: boolean; oneTime: boolean; interval: number; conditionFunc: string; reactFunc: string }

/** CX2DungeonSubStage::NPCData as FetchNPCData reads it. */
export interface DungeonNPC {
  group: number;
  subNpc: boolean;
  npcID: number;
  keyCode: number;
  focusCamera: boolean;
  /** START_POS candidates (line-map start position keys, negative entries dropped) */
  startPos: number[];
  active: boolean;
  showGage: boolean;
  addPos: Vec3;
  rate: number;
  level: number;
  hasBossGage: boolean; showBossName: boolean; showSubBossName: boolean;
  siegeMode: boolean;
  isRight: boolean;
  noDrop: boolean;
  /** -1: use the NPC script's INIT_SYSTEM.UNIT_SCALE */
  unitScale: number;
  bossGaugeHPLines: number;
  allyNpc: boolean;
  showBossNameDelayTime: number;
  stopAtStartState: boolean;
}

export interface SubStageData {
  mainLineSet: number; startLineSet: number; endLineSet: number;
  goType: GoType;
  usePosOfMonsterForRebirth: boolean; keyCodeOfMonsterForRebirth: number;
  /** KEYCODE_N_START_STATE (std::map: first key wins, sorted) */
  keyCodeStartState: [number, string][];
  clearConds: ClearCond[];
  curtains: Curtain[];
  triggers: Trigger[];
  secretStageNPCID: number;
  secretStageEnteringSpeech: string[];
  npcs: DungeonNPC[];
}

export interface StageData {
  secretStage: boolean;
  startMotion: boolean;
  worldID: number;
  stageType: StageType;
  missionTitle: string;
  /** WORLD_COLOR / UNIT_COLOR (0..1), undefined when absent (D3DXCOLOR(-1, -1, -1, 1)) */
  worldColor?: [number, number, number];
  unitColor?: [number, number, number];
  readyTextures: string[]; readyXMeshes: string[]; readyXSkinMeshes: string[]; readySounds: string[];
  readyNPCs: number[];
  subStages: SubStageData[];
}

export interface DungeonMapCell { stage: number; subStage: number; pos: [number, number]; boss: boolean; nextRandom: boolean; restRoom: boolean }

export interface Dungeon {
  data: DungeonData;
  ok: boolean;
  stages: StageData[];
  map: DungeonMapCell[];
  worldColor?: [number, number, number];
  unitColor?: [number, number, number];
}

/** Value -> name for an enum table defined by Enum.lua / DungeonEnum.lua (first name wins). */
export function enumNames(host: LuaHost, name: string): Map<number, string> {
  const t = host.vm.globals.getStr(name);
  const m = new Map<number, string>();
  if (t instanceof LuaTable) for (const [k, v] of t.entries()) if (typeof v === "number" && typeof k === "string" && !m.has(v)) m.set(v, k);
  return m;
}

/** GetValue(index) loop: 1, 2, ... while the value converts. */
function list<T>(L: KLuaManager, get: (i: number) => T | undefined): T[] {
  const out: T[] = [];
  for (let i = 1; ; i++) {
    const v = get(i);
    if (v === undefined) break;
    out.push(v);
  }
  return out;
}

/** "WORLD_COLOR" style tables: up to three components / 255 (others ignored). */
function color3(L: KLuaManager, key: string): [number, number, number] | undefined {
  if (!L.beginTable(key)) return undefined;
  const c: [number, number, number] = [-1, -1, -1];
  for (let i = 1; ; i++) {
    const v = L.float(i);
    if (v === undefined) break;
    if (i <= 3) c[i - 1] = Math.fround(v / 255);
  }
  L.endTable();
  return c[0] === -1 ? undefined : c; // the game tests only .r != -1
}

export class DungeonManager {
  readonly dungeons = new Map<number, DungeonData>();
  readonly defaultRoomTitles: string[] = [];
  /** dungeonIDs rejected as duplicates */
  readonly duplicates: number[] = [];
  readonly secretDungeonIDs: number[] = [];

  constructor(readonly host: LuaHost, private readonly strings?: StringTable) {
    const str = (id: number) => strings?.get(id) ?? "";
    host.implement("CX2DungeonManager", {
      AddDefaultRoomTitle_LUA: (_self, [i]) => { this.defaultRoomTitles.push(str(i as number)); return true; },
      AddDungeonData: (self, _a, raw) => {
        const d = this.readDungeonData(KLuaManager.forCall(host.vm, host.wrap(self), raw), str);
        if (!d) return false;
        if (this.dungeons.has(d.dungeonID)) { this.duplicates.push(d.dungeonID); return false; }
        this.dungeons.set(d.dungeonID, d);
        return true;
      },
    });
  }

  /** CX2DungeonManager::OpenScriptFile */
  load(file = "DungeonData.lua"): boolean {
    this.host.decl("g_pDungeonManager", new EngineObject("CX2DungeonManager"));
    return this.host.loadLuaTinker(file);
  }

  /** CX2DungeonManager::AddDungeonData_LUA */
  private readDungeonData(L: KLuaManager, str: (id: number) => string): DungeonData | undefined {
    const dungeonID = L.int("dungeonID");
    if (dungeonID === undefined) return undefined;
    const nameStringId = L.int("dungeonName");
    if (nameStringId === undefined) return undefined;
    const dataFileName = L.string("dataFileName");
    if (dataFileName === undefined) return undefined;
    const i = (k: string, def: number) => L.int(k) ?? def;
    const f = (k: string, def: number) => L.float(k) ?? def;
    const b = (k: string, def: boolean) => L.bool(k) ?? def;
    const s = (k: string) => L.string(k) ?? "";
    const extra: number[] = [];
    if (L.beginTable("EXTRA_REQUIRE_DUNGEON_ID")) {
      for (let k = 1; ; k++) {
        const v = L.int(k);
        if (v === undefined) break;
        if (v !== -1) extra.push(v);
      }
      L.endTable();
    }
    const hellMode = b("IS_HELL_MODE", false);
    if (hellMode) this.secretDungeonIDs.push(dungeonID); // SERV_SECRET_HELL
    const d: DungeonData = {
      dungeonID, nameStringId, name: str(nameStringId), dataFileName,
      requireDungeonID: i("requireDungeonID", 0),
      requireItemLevel: i("m_RequireItemLevel", -1),
      extraRequireDungeonIDs: extra,
      hellMode,
      requireItemID: i("requireItemID", 0), requireItemCount: i("requireItemCount", 0),
      requireItemID2: i("requireItemID2", 0), requireItemCount2: i("requireItemCount2", 0),
      requireSpirit: i("requireSpirit", 0),
      difficulty: i("difficulty", DifficultyLevel.NORMAL),
      normalOnly: b("normalOnly", false),
      timeLimit: f("m_fTimeLimit", -1),
      showStageTime: b("m_bShowStageTime", false),
      levelEqualized: b("m_bLevelEqualized", false), damageEqualized: b("m_bDamageEqualized", false),
      eventDungeon: b("m_bEventDungeon", false), fixedMembers: i("m_usFixedMembers", 0) & 0xffff,
      limitedPlayTimes: i("m_iLimitedPlayTimes", 0), limitedClearTimes: i("m_iLimitedClearTimes", 0),
      minLevel: i("m_MinLevel", 0), maxLevel: i("m_MaxLevel", 0),
      loungeWorldID: i("m_eDefaultDungeonLoungeWorldID", 0),
      dungeonType: i("m_eDungeonType", DungeonType.NORMAL),
      relativeMonsterLevel: b("m_bRelativeMonsterLevel", false),
      description: str(i("m_DungeonDescription", 0)),
      hideLoadingTip: b("m_bHideLoadingTip", false),
      ui: {
        textureName: s("m_TextureName"), pieceName: s("m_PieceName"), explanation: str(i("m_Explanation", 0)),
        popUpOffset: [f("m_PopUpOffsetPosX", 0), f("m_PopUpOffsetPosY", 0)],
        loadingScreen: s("m_LoadingScreenFileName"), loadingScreen2: s("m_LoadingScreenFileName2"), autoRoomTitles: [],
      },
      endingSpeech: [],
    };
    if (L.beginTable("BOSS_DROP_ITEM")) {
      d.bossDropItems = new Map();
      for (const [key, unit] of DUNGEON_UNIT_TABLES) {
        if (!L.beginTable(key)) continue;
        // while( GetValue( index, id ) ): a failed read leaves the previous value; -1 entries skipped
        for (let k = 1; ; k++) {
          const v = L.int(k);
          if (v === undefined) break;
          if (v !== -1) {
            if (!d.bossDropItems.has(unit)) d.bossDropItems.set(unit, []);
            d.bossDropItems.get(unit)!.push(v);
          }
        }
        L.endTable();
      }
      L.endTable();
    }
    if (L.beginTable("AUTO_DUNGEON_ROOM_TITLE")) {
      d.ui.autoRoomTitles = list(L, (k) => L.int(k)).map(str);
      L.endTable();
    }
    for (let e = 0; L.beginTable(`ENDING_SPEECH${e}`); e++) {
      const set = new Map<number, string[][]>();
      for (const [key, unit] of ENDING_SPEECH_UNITS) {
        if (!L.beginTable(key)) continue;
        // CX2DungeonManager::SetEndingSpeech
        const speeches: string[][] = [];
        for (let t = 1; L.beginTable(t); t++) {
          speeches.push(list(L, (k) => L.int(k)).map(str));
          L.endTable();
        }
        set.set(unit, speeches);
        L.endTable();
      }
      d.endingSpeech.push(set);
      L.endTable();
    }
    return d;
  }

  /** CX2DungeonManager::CreateDungeon(id, bIsNpcLoad): undefined when the id has no DungeonData. */
  createDungeon(id: number): Dungeon | undefined {
    const d = this.dungeons.get(id);
    return d ? this.openDungeon(d) : undefined;
  }

  /** new CX2Dungeon(data): CX2Dungeon::OpenScriptFile */
  openDungeon(data: DungeonData): Dungeon {
    const dg: Dungeon = { data, ok: false, stages: [], map: [] };
    const h = this.host;
    if (!h.loadLuaTinker(data.dataFileName)) return dg;
    const env = h.loadManager(data.dataFileName);
    if (!env) return dg;
    dg.ok = true;
    const L = new KLuaManager(h.vm, env);
    if (L.beginTable("STAGE_LIST")) {
      for (let s = 0; L.beginTable(`STAGE${s}`); s++) {
        dg.stages.push(this.readStage(L, data));
        L.endTable();
      }
      if (L.beginTable("DUNGEON_MAP")) {
        for (let s = 0; L.beginTable(`STAGE${s}`); s++) {
          for (let ss = 0; L.beginTable(`SUB_STAGE${ss}`); ss++) {
            // m_vPos.x -= 40 after parsing (2012-07-19); NEW_HENIR_TEST reads the 5th value
            dg.map.push({
              stage: s, subStage: ss,
              pos: [Math.fround((L.float(1) ?? 0) - 40), L.float(2) ?? 0],
              boss: L.bool(3) ?? false, nextRandom: L.bool(4) ?? false, restRoom: L.bool(5) ?? false,
            });
            L.endTable();
          }
          L.endTable();
        }
        L.endTable();
      }
      dg.worldColor = color3(L, "DUNGEON_WORLD_COLOR");
      dg.unitColor = color3(L, "DUNGEON_UNIT_COLOR");
      L.endTable();
    }
    return dg;
  }

  /** CX2DungeonStage::StageData::LoadData */
  private readStage(L: KLuaManager, data: DungeonData): StageData {
    const strs = (key: string) => {
      if (!L.beginTable(key)) return [];
      const v = list(L, (k) => L.string(k));
      L.endTable();
      return v;
    };
    const st: StageData = {
      secretStage: L.bool("SECRET_STAGE") ?? false,
      startMotion: L.bool("START_MOTION") ?? false,
      worldID: L.int("WORLD_ID") ?? 0,
      stageType: L.int("STAGE_TYPE") ?? StageType.NONE,
      missionTitle: L.string("MISSION_TITLE") ?? "",
      worldColor: color3(L, "WORLD_COLOR"),
      unitColor: color3(L, "UNIT_COLOR"),
      readyTextures: strs("READY_TEXTURE"),
      readyXMeshes: strs("READY_XMESH"),
      readyXSkinMeshes: strs("READY_XSKIN_MESH"),
      readySounds: strs("READY_SOUND"),
      readyNPCs: [],
      subStages: [],
    };
    if (L.beginTable("READY_NPC")) {
      st.readyNPCs = list(L, (k) => L.int(k));
      L.endTable();
    }
    for (let ss = 0; L.beginTable(`SUB_STAGE${ss}`); ss++) {
      st.subStages.push(this.readSubStage(L, data));
      L.endTable();
    }
    return st;
  }

  /** CX2DungeonSubStage::SubStageData::LoadData (+ LoadNPCData, see the header) */
  private readSubStage(L: KLuaManager, data: DungeonData): SubStageData {
    const str = (id: number) => this.strings?.get(id) ?? "";
    const sub: SubStageData = {
      mainLineSet: L.int("MAIN_LINE_SET") ?? 0,
      startLineSet: L.int("START_LINE_SET") ?? -1,
      endLineSet: L.int("END_LINE_SET") ?? -1,
      goType: L.int("GO_TYPE") ?? GoType.NONE,
      usePosOfMonsterForRebirth: L.bool("USE_POS_OF_MONSTER_FOR_REBIRTH") ?? false,
      keyCodeOfMonsterForRebirth: L.int("KEY_CODE_OF_MONSTER_FOR_REBIRTH") ?? -1,
      keyCodeStartState: [],
      clearConds: [], curtains: [], triggers: [],
      secretStageNPCID: 0, secretStageEnteringSpeech: [],
      npcs: [],
    };
    const states = new Map<number, string>();
    for (let k = 0; L.beginTable(`KEYCODE_N_START_STATE${k}`); k++) {
      const key = L.int(1) ?? -1, state = L.string(2) ?? "";
      if (!states.has(key)) states.set(key, state);
      L.endTable();
    }
    sub.keyCodeStartState = [...states].sort((a, b) => a[0] - b[0]);

    for (let c = 0; L.beginTable(`CLEAR_COND${c}`); c++) {
      const cc: ClearCond = {
        condition: L.int(1) ?? ClearCondition.KILL_ALL_ACTIVE_NPC,
        enable: L.bool(2) ?? true,
        delay: L.float("DELAY_TIME_CLEAR_SUB_STAGE") ?? 0,
        next: [], portalLines: [], npcKeyCodes: [], npcIDs: [], clearTime: -1,
      };
      for (let n = 0; L.beginTable(`NEXT_STAGE${n}`); n++) {
        cc.next.push({
          clearType: L.int(1) ?? ClearType.GAME, stage: L.int(2) ?? -1, subStage: L.int(3) ?? -1,
          rate: L.int(4) ?? 100, endingSpeechIndex: L.int(5) ?? 0,
        });
        L.endTable();
      }
      // LUA_GET_VALUE( i, x, -1 ); if -1 == x break;  (a missing entry reads as the default -1)
      const until = (key: string, push: (L: KLuaManager) => boolean) => {
        if (!L.beginTable(key)) return;
        while (push(L));
        L.endTable();
      };
      switch (cc.condition) {
        case ClearCondition.PORTAL_AFTER_KILL_ALL_ACTIVE_NPC: {
          let i = 1;
          until("PORTAL_LINE_INDEX", (T) => { const v = T.int(i++) ?? -1; if (v === -1) return false; cc.portalLines.push(v); return true; });
          break;
        }
        case ClearCondition.KILL_KEYCODE_NPC:
        case ClearCondition.KILL_KEYCODE_NPC_ANY: {
          let i = 1;
          until("NPC_KEYCODE", (T) => { const v = T.int(i++) ?? -1; if (v === -1) return false; cc.npcKeyCodes.push({ key: v, count: 0 }); return true; });
          break;
        }
        case ClearCondition.KILL_KEYCODE_NPC_COUNT: {
          let i = 1;
          until("NPC_KEYCODE_AND_COUNT", (T) => {
            const key = T.int(i++) ?? -1;
            if (key === -1) return false;
            const count = T.int(i++) ?? -1;
            if (count === -1) return false;
            cc.npcKeyCodes.push({ key, count });
            return true;
          });
          break;
        }
        case ClearCondition.KILL_NPC_TYPE: {
          let i = 1;
          until("NPC_ID", (T) => { const v = T.int(i++) ?? -1; if (v === -1) return false; cc.npcIDs.push(v); return true; });
          break;
        }
        case ClearCondition.TIME:
          cc.clearTime = L.float("CLEAR_TIME") ?? -1;
          break;
      }
      sub.clearConds.push(cc);
      L.endTable();
    }

    // LoadCurtain
    if (L.beginTable("CURTAIN_GROUP")) {
      for (let c = 1; L.beginTable(c); c++) {
        sub.curtains.push({ lineIndex: L.int("LINE_INDEX") ?? -1, atStart: L.bool("AT_START") ?? false, lookLeft: L.bool("LOOK_LEFT") ?? true });
        L.endTable();
      }
      L.endTable();
    }

    // LoadTrigger: entries without both functions are skipped
    if (L.beginTable("TRIGGER_LIST")) {
      for (let t = 0; L.beginTable(`TRIGGER${t}`); t++) {
        const tr: Trigger = {
          host: L.bool("HOST") ?? false, oneTime: L.bool("ONE_TIME") ?? true, interval: L.float("INTERVAL") ?? 0,
          conditionFunc: L.string("CONDITION_FUNC") ?? "", reactFunc: L.string("REACT_FUNG") ?? "",
        };
        if (tr.conditionFunc && tr.reactFunc) sub.triggers.push(tr);
        L.endTable();
      }
      L.endTable();
    }

    // LoadSecretStageEnteringSpeech
    sub.secretStageNPCID = L.int("SECRET_STAGE_NPC_ID") ?? 0;
    if (L.beginTable("SECRET_STAGE_ENTERING_SPEECH")) {
      sub.secretStageEnteringSpeech = list(L, (k) => L.int(k)).map(str);
      L.endTable();
    }

    sub.npcs = this.readNPCGroup(L, data);
    return sub;
  }

  /** SubStageData::LoadNPCData without the rand() pick (see the header). */
  private readNPCGroup(L: KLuaManager, data: DungeonData): DungeonNPC[] {
    const out: DungeonNPC[] = [];
    if (!L.beginTable("NPC_GROUP")) return out;
    for (let g = 1; L.beginTable(g); g++) {
      let anySub = false;
      for (let s = 0; L.beginTable(`SUB_NPC${s}`); s++) {
        const n = fetchNPCData(L, g, true);
        n.rate = L.int("SUB_NPC_RATE") ?? 0;
        out.push(n);
        anySub = true;
        L.endTable();
      }
      if (!anySub) out.push(fetchNPCData(L, g, false));
      L.endTable();
    }
    L.endTable();
    for (const n of out) if (n.level <= 0) n.level = data.minLevel;
    return out;
  }
}

/** CX2DungeonSubStage::SubStageData::FetchNPCData (SERV_BOSS_GAUGE_HP_LINES, SERV_ALLY_NPC, MODIFY_DUNGEON_STAGING) */
function fetchNPCData(L: KLuaManager, group: number, subNpc: boolean): DungeonNPC {
  const b = (k: string, def: boolean) => L.bool(k) ?? def;
  const startPos: number[] = [];
  if (L.beginTable("START_POS")) {
    for (let i = 1; ; i++) {
      const v = L.int(i);
      if (v === undefined) break;
      if (v >= 0) startPos.push(v);
    }
    L.endTable();
  }
  const n: DungeonNPC = {
    group, subNpc,
    npcID: L.int("NPC_ID") ?? 0,
    keyCode: L.int("KEY_CODE") ?? 0,
    focusCamera: b("FOCUS_CAMERA", false),
    startPos,
    active: b("ACTIVE", true),
    showGage: b("GAGE_BAR", true),
    addPos: [L.float("ADD_POS_X") ?? 0, L.float("ADD_POS_Y") ?? 0, L.float("ADD_POS_Z") ?? 0],
    rate: L.int("RATE") ?? 100,
    level: L.int("LEVEL") ?? 0,
    hasBossGage: b("HAVE_BOSS_GAGE", false),
    showBossName: b("SHOW_BOSS_NAME", false),
    showSubBossName: b("SHOW_SUB_BOSS_NAME", false),
    siegeMode: b("SIEGE_MODE", false),
    isRight: b("IS_RIGHT", false),
    noDrop: b("NO_DROP", false),
    unitScale: L.float("UNIT_SCALE") ?? -1,
    bossGaugeHPLines: (L.int("BOSS_GAUGE_HP_LINES") ?? 1) & 0xffff,
    allyNpc: b("ALLY_NPC", false),
    showBossNameDelayTime: L.float("SHOW_BOSS_NAME_DELAY_TIME") ?? -1,
    stopAtStartState: b("STOP_AT_START_STATE", false),
  };
  if (n.showBossNameDelayTime !== -1) n.showBossName = true;
  return n;
}

/** CKTDGLineMap::MakeLine dirDegree for a line direction (degrees; y from atan2f(-dir.z, dir.x)). */
export function lineDirDegree(dir: Vec3): Vec3 {
  const deg = (r: number) => Math.fround((r * 180) / Math.PI) + 0; // no -0
  // LookAtLH(0, dir, +Y), inverse, columns 1 and 3 swapped: _12 = 0 always; _22 = 0 only for a
  // vertical line, where the first branch applies with a degenerate basis (treated as 0).
  const horiz = Math.hypot(dir[0], dir[2]);
  if (horiz === 0) return [0, 0, 0];
  return [0, deg(Math.atan2(-dir[2], dir[0])), deg(Math.asin(Math.max(-1, Math.min(1, dir[1]))))];
}

export interface NPCPlacement { pos: Vec3; dirDegree: Vec3; lineIndex: number; startKey: number }

/**
 * CX2GUNPC::InitPosition(false, startPos) + SetIsRightNow(IS_RIGHT) (X2OPTIMIZE_ROBUST_NPC_ROTATION):
 * position = start position + ADD_POS, rotation = the start line's dirDegree, turned 180 degrees
 * when the NPC faces left. undefined when the start key is not on the line map (the game then
 * places the NPC at a random land position).
 */
export function placeNPC(
  npc: Pick<DungeonNPC, "addPos" | "isRight">, startKey: number,
  lineMap: { startPos: Map<number, { pos: Vec3; right: boolean; lineIndex: number }>; lines: { dirVector: Vec3 }[] },
): NPCPlacement | undefined {
  const s = lineMap.startPos.get(startKey);
  if (!s) return undefined;
  const line = lineMap.lines[s.lineIndex];
  if (!line) return undefined;
  const d = lineDirDegree(line.dirVector);
  const flip = (y: number) => (y >= 180 ? y - 180 : y + 180);
  // InitPosition: bIsRight = start right, then SetIsRightNow(old) flips when facing left;
  // SwapToGameNPCUnit: SetIsRightNow(IS_RIGHT) flips again when it differs.
  let right = true;
  let y = d[1];
  if (!s.right) { y = flip(y); right = false; }
  if (npc.isRight !== right) { y = flip(y); }
  return {
    pos: [s.pos[0] + npc.addPos[0], s.pos[1] + npc.addPos[1], s.pos[2] + npc.addPos[2]],
    dirDegree: [d[0], Math.fround(y), d[2]], lineIndex: s.lineIndex, startKey,
  };
}

export type { LuaValue };

/** A placed NPC of a sub-stage, ready to draw (see stageUnits). */
export interface StageUnit {
  subStage: number;
  group: number;
  npcID: number;
  enumName?: string;
  name: string;
  /** the templet's NPC_CLASS_TYPE (NCT_BASIC 0 ...) */
  classType: number;
  level: number;
  keyCode: number;
  active: boolean;
  boss: boolean;
  /** HAVE_BOSS_GAGE and BOSS_GAUGE_HP_LINES (SetHasBossGage / SetNumOfGage) */
  hasBossGage: boolean;
  bossGaugeHPLines: number;
  /** SHOW_BOSS_NAME (forced on by a SHOW_BOSS_NAME_DELAY_TIME), SHOW_SUB_BOSS_NAME, SHOW_BOSS_NAME_DELAY_TIME (-1: none) */
  showBossName: boolean;
  showSubBossName: boolean;
  showBossNameDelayTime: number;
  rate: number;
  startKey: number;
  /** model and XETs (INIT_MOTION) */
  motionFileName: string;
  aniTexXET: string;
  changeTexXET: string;
  multiTexXET: string;
  renderType: number;
  pos: Vec3;
  /** the start line's dirDegree (before facing) */
  lineDegree: Vec3;
  /** the start line, the facing (IS_RIGHT) and the resulting dirDegree (placeNPC) */
  lineIndex: number;
  right: boolean;
  dirDegree: Vec3;
  /** dirDegree + ADD_ROTATE (degrees), objectMatrix order */
  rotateDegree: Vec3;
  scale: number;
  /** NPCUnitStat at the unit's level (SetHardLevel( LEVEL, true )); undefined without a stat row */
  stat?: NPCLevelStat;
}

/** What stageUnits needs from UnitManager. */
export interface UnitLookup {
  npcMotion(id: number): { motionFileName: string; aniTexXET: string; changeTexXET: string; multiTexXET: string; addRotateDegree: Vec3; unitScale: number; renderType: number } | undefined;
  npcs: Map<number, { templet: { name: string; classType?: number }; stat?: Parameters<typeof npcLevelStat>[0] }>;
  enumName(e: string, v: number): string | undefined;
}

/**
 * The NPCs of sub-stage(s) as the game would create them (CX2DungeonSubStage::CreateGUNPC ->
 * CX2GUNPC::InitPosition + SetIsRightNow; matrix in CX2GUNPC::OnFrameMove). Not random: each
 * NPC_GROUP shows its first SUB_NPC alternative (or its own NPC) at its first START_POS. NPCs
 * whose start key is not on the line map are left out.
 */
export function stageUnits(stage: StageData, lineMap: Parameters<typeof placeNPC>[2], units: UnitLookup, subStage?: number): StageUnit[] {
  const out: StageUnit[] = [];
  const motions = new Map<number, ReturnType<UnitLookup["npcMotion"]>>();
  stage.subStages.forEach((ss, si) => {
    if (subStage !== undefined && si !== subStage) return;
    const seen = new Set<number>();
    for (const n of ss.npcs) {
      if (seen.has(n.group)) continue;
      seen.add(n.group);
      const key = n.startPos[0];
      if (key === undefined) continue;
      const p = placeNPC(n, key, lineMap);
      if (!p) continue;
      if (!motions.has(n.npcID)) motions.set(n.npcID, units.npcMotion(n.npcID));
      const m = motions.get(n.npcID);
      if (!m?.motionFileName) continue;
      out.push({
        subStage: si, group: n.group, npcID: n.npcID, enumName: units.enumName("NPC_UNIT_ID", n.npcID),
        name: units.npcs.get(n.npcID)?.templet.name ?? "", classType: units.npcs.get(n.npcID)?.templet.classType ?? 0, level: n.level, keyCode: n.keyCode, active: n.active,
        boss: n.hasBossGage || n.showBossName, hasBossGage: n.hasBossGage, bossGaugeHPLines: n.bossGaugeHPLines,
        showBossName: n.showBossName, showSubBossName: n.showSubBossName, showBossNameDelayTime: n.showBossNameDelayTime, rate: n.rate, startKey: key,
        motionFileName: m.motionFileName, aniTexXET: m.aniTexXET, changeTexXET: m.changeTexXET, multiTexXET: m.multiTexXET,
        renderType: m.renderType,
        pos: p.pos,
        lineDegree: lineDirDegree(lineMap.lines[p.lineIndex]!.dirVector),
        lineIndex: p.lineIndex, right: n.isRight, dirDegree: p.dirDegree,
        rotateDegree: [p.dirDegree[0] + m.addRotateDegree[0], p.dirDegree[1] + m.addRotateDegree[1], p.dirDegree[2] + m.addRotateDegree[2]],
        scale: n.unitScale === -1 ? m.unitScale : n.unitScale,
        stat: (() => { const st = units.npcs.get(n.npcID)?.stat; return st ? npcLevelStat(st, n.level) : undefined; })(),
      });
    }
  });
  return out;
}

/**
 * CX2DungeonGame: SetOriginColor(dungeon world colour if r != -1, else the stage's WORLD_COLOR)
 * and SetLightColor(dungeon unit colour, else the stage's UNIT_COLOR); unchanged when neither is set.
 */
export function applyStageColors(world: { originColor: number[]; lightColor: number[] }, dungeon: Dungeon, stage: StageData): void {
  const wc = dungeon.worldColor ?? stage.worldColor;
  if (wc) for (let i = 0; i < 3; i++) world.originColor[i] = wc[i]!;
  const uc = dungeon.unitColor ?? stage.unitColor;
  if (uc) for (let i = 0; i < 3; i++) world.lightColor[i] = uc[i]!;
}
