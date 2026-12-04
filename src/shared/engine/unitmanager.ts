/**
 * CX2UnitManager data loading (X2Lib/X2UnitManager.cpp), as compiled into the HK build
 * (SEPARATION_MOTION, REFORM_ENTRY_POINT, CHANGE_NPC_TEMPLET_STRING_ID and
 * SUMMONED_NPC_ADDITIONAL_STAT on: the binary contains "m_CommonMotion",
 * "promotionWeaponItemID", "CRITICAL_PERCENT" and no "m_MotionFile").
 *
 * CX2Data::ResetUnitManager(L"UnitTemplet.lua", L"NPCTemplet.lua", L"NPCStat.lua"):
 *   OpenScriptFile(UnitTemplet.lua)      -> g_pUnitManager:AddUnitTemplet{...}
 *   OpenNPCFiles: NPCTemplet.lua         -> g_pUnitManager:AddNPCTemplet{...}
 *                 NPCStat.lua            -> g_pUnitManager:AddNPCStat{...}
 *                 NpcExtraAbility.lua    -> g_pCX2NpcExtraAbility:AddNPCExtraAbility_LUA{...}
 *
 * Duplicate handling follows the C++: a second templet for the same unit class / NPC id is
 * rejected; a stat for an NPC without templet is rejected, a repeated stat overwrites the
 * fields it sets; std::map::insert keeps the first extra ability.
 *
 * NPC templets do not name the model: the game unit (CX2GUNPC::InitMotion) reads INIT_MOTION
 * from the NPC's own script (LUA_FILE_NAME). npcMotion() reproduces that. The templet's MOTION
 * key is only read by X2TOOL builds; it is exposed as `toolMotion` for reference.
 */
import { LuaTable, type LuaValue } from "../lua/types.ts";
import { KLuaManager } from "./kluamanager.ts";
import { EngineObject, type LuaHost } from "./luahost.ts";
import type { StringTable } from "../formats/ess.ts";

export interface UnitTemplet {
  unitType: number;
  unitClass: number;
  name: string;
  description: string;
  basicWeaponItemID: number;
  basicHairItemID: number;
  basicFaceItemID: number;
  basicBodyItemID: number;
  basicLegItemID: number;
  basicHandItemID: number;
  basicFootItemID: number;
  ravenLeftArmItemID: number;
  secondWeaponItemID: number;
  commonMotion: string;
  fieldMotion: string;
  lobbyMotion: string;
  emotionMotion: string;
  gameMotion: [string, string, string];
  promotionWeaponItemID: number;
  promotionBodyItemID: number;
  promotionLegItemID: number;
  promotionHandItemID: number;
  promotionFootItemID: number;
  introMovieFileName: string;
}

export interface NPCUnitTemplet {
  npcId: number;
  classType: number;
  isNPC: boolean;
  name: string;
  description: string;
  luaFileName: string;
  luaFileNameUI: string;
  /** NPCTemplet MOTION: read only by X2TOOL builds, not by the game client. */
  toolMotion?: string;
}

export interface HardLevel { hp: number; atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number; exp: number }

export interface NPCUnitStat {
  npcId: number;
  maxHP: number;
  atkPhysic: number;
  atkMagic: number;
  defPhysic: number;
  defMagic: number;
  hardLevel: HardLevel;
  damageType: number;
  defense: { red: number; blue: number; green: number; wind: number; light: number; dark: number };
  scanRate: number;
  scanNearRange: number;
  accuracy: number;
  avoidance: number;
  criticalPercent: number;
}

export interface NPCExtraAbility {
  abilityId: number;
  abilityName: string;
  front: boolean;
  physicAttackPercentUp: number;
  magicAttackPercentUp: number;
  allSpeedUpPercentUp: number;
  criticalPercent: number;
  physicDefensePercentUp: number;
  magicDefensePercentUp: number;
  alwaysSuperArmor: boolean;
  heavy: boolean;
}

export interface NPCUnitInfo { templet: NPCUnitTemplet; stat?: NPCUnitStat }

/** CX2GUNPC::InitMotion inputs (the NPC script's INIT_MOTION table). */
export interface NPCMotion {
  motionFileName: string;
  changeTexXET: string;
  /** INIT_SYSTEM.UNIT_SCALE (default 1) */
  unitScale: number;
  /** INIT_SYSTEM.RENDER_PARAM (CKTDGXRenderer::RENDER_TYPE, default 1 = RT_CARTOON_BLACK_EDGE) */
  renderType: number;
  aniTexXET: string;
  multiTexXET: string;
  addRotateDegree: [number, number, number];
}

const zeroHard = (): HardLevel => ({ hp: 0, atkPhysic: 0, atkMagic: 0, defPhysic: 0, defMagic: 0, exp: 0 });

export class UnitManager {
  readonly unitTemplets = new Map<number, UnitTemplet>();
  readonly npcs = new Map<number, NPCUnitInfo>();
  readonly extraAbilities = new Map<number, NPCExtraAbility>();
  /** Enum value -> name tables from Enum.lua (NPC_UNIT_ID, UNIT_CLASS, ...). */
  readonly enumNames = new Map<string, Map<number, string>>();

  constructor(private readonly host: LuaHost, private readonly strings?: StringTable) {
    const str = (id: number) => strings?.get(id) ?? "";
    host.implement("CX2UnitManager", {
      AddUnitTemplet: (self, _a, raw) => this.addUnitTemplet(this.lm(self, raw), str),
      AddNPCTemplet: (self, _a, raw) => this.addNPCTemplet(this.lm(self, raw)),
      AddNPCStat: (self, _a, raw) => this.addNPCStat(this.lm(self, raw)),
      AddNPCExtraAbility_LUA: (self, _a, raw) => this.addExtraAbility(this.lm(self, raw), str),
    });
  }

  private lm(self: EngineObject, raw: LuaValue[]): KLuaManager {
    return KLuaManager.forCall(this.host.vm, this.host.wrap(self), raw);
  }

  /** ResetUnitManager's script sequence (MappingCharSoundChange / CorrelateUnitClass stay stubs). */
  load(): boolean {
    const h = this.host;
    let ok = h.loadLuaTinker("UnitTemplet.lua");
    ok = ok && h.loadLuaTinker("NPCTemplet.lua") && h.loadLuaTinker("NPCStat.lua") && h.loadLuaTinker("NpcExtraAbility.lua");
    for (const e of ["NPC_UNIT_ID", "UNIT_CLASS", "UNIT_TYPE", "NPC_CLASS_TYPE", "DAMAGE_TYPE", "NPC_ABILITY_ID"]) {
      const t = h.vm.globals.getStr(e);
      const m = new Map<number, string>();
      if (t instanceof LuaTable) for (const [k, v] of t.entries()) if (typeof v === "number" && typeof k === "string" && !m.has(v)) m.set(v, k);
      this.enumNames.set(e, m);
    }
    return ok;
  }

  enumName(e: string, v: number): string | undefined {
    return this.enumNames.get(e)?.get(v);
  }

  /** CX2UnitManager::AddUnitTemplet_LUA */
  private addUnitTemplet(L: KLuaManager, str: (id: number) => string): boolean {
    const unitType = L.int("unitType");
    if (unitType === undefined) return false;
    const unitClass = L.int("unitClass");
    if (unitClass === undefined) return false;
    const name = L.int("name");
    if (name === undefined) return false;
    const description = L.int("description");
    if (description === undefined) return false;
    const req = ["basicWeaponItemID", "basicHairItemID", "basicFaceItemID", "basicBodyItemID", "basicLegItemID", "basicHandItemID", "basicFootItemID"] as const;
    const basic: number[] = [];
    for (const k of req) {
      const v = L.int(k);
      if (v === undefined) return false;
      basic.push(v);
    }
    const ravenLeftArmItemID = L.int("m_RavenLeftArmItemID") ?? 0;
    const secondWeaponItemID = L.int("m_SecondWeaponItemID") ?? 0;
    const s = (k: string) => L.string(k) ?? "";
    const commonMotion = s("m_CommonMotion"), fieldMotion = s("m_FieldMotion"), lobbyMotion = s("m_LobbyMotion"), emotionMotion = s("m_EmotionMotion");
    const gameMotion: [string, string, string] = [s("m_GameMotion0"), s("m_GameMotion1"), s("m_GameMotion2")];
    const promo: number[] = [];
    for (const k of ["promotionWeaponItemID", "promotionBodyItemID", "promotionLegItemID", "promotionHandItemID", "promotionFootItemID"]) {
      const v = L.int(k);
      if (v === undefined) return false;
      promo.push(v);
    }
    const introMovieFileName = s("introMovieFIleName");
    if (this.unitTemplets.has(unitClass)) return false;
    this.unitTemplets.set(unitClass, {
      unitType, unitClass, name: str(name), description: str(description),
      basicWeaponItemID: basic[0]!, basicHairItemID: basic[1]!, basicFaceItemID: basic[2]!, basicBodyItemID: basic[3]!,
      basicLegItemID: basic[4]!, basicHandItemID: basic[5]!, basicFootItemID: basic[6]!,
      ravenLeftArmItemID, secondWeaponItemID, commonMotion, fieldMotion, lobbyMotion, emotionMotion, gameMotion,
      promotionWeaponItemID: promo[0]!, promotionBodyItemID: promo[1]!, promotionLegItemID: promo[2]!,
      promotionHandItemID: promo[3]!, promotionFootItemID: promo[4]!, introMovieFileName,
    });
    return true;
  }

  /** CX2UnitManager::AddNPCTemplet_LUA */
  private addNPCTemplet(L: KLuaManager): boolean {
    const npcId = L.int("NPC_ID");
    if (npcId === undefined) return false;
    if (this.npcs.has(npcId)) return false;
    const classType = L.int("CLASS_TYPE");
    if (classType === undefined) return false;
    const isNPC = L.bool("IS_NPC");
    if (isNPC === undefined) return false;
    this.npcs.set(npcId, {
      templet: {
        npcId, classType, isNPC,
        name: L.string("NAME") ?? "",
        description: L.string("DESC") ?? "",
        luaFileName: L.string("LUA_FILE_NAME") ?? "",
        luaFileNameUI: L.string("LUA_FILE_NAME_UI") ?? "",
        toolMotion: L.string("MOTION"),
      },
    });
    return true;
  }

  /** CX2UnitManager::AddNPCStat_LUA */
  private addNPCStat(L: KLuaManager): boolean {
    const npcId = L.int("NPC_ID") ?? 0;
    const info = this.npcs.get(npcId);
    if (!info) return false;
    const st: NPCUnitStat = (info.stat ??= {
      npcId, maxHP: 0, atkPhysic: 0, atkMagic: 0, defPhysic: 0, defMagic: 0, hardLevel: zeroHard(), damageType: 0,
      defense: { red: 0, blue: 0, green: 0, wind: 0, light: 0, dark: 0 },
      scanRate: 0, scanNearRange: 0, accuracy: 0, avoidance: 0, criticalPercent: 0,
    });
    st.npcId = npcId;
    const f = (k: string) => L.float(k) ?? 0;
    const i = (k: string) => L.int(k) ?? 0;
    st.maxHP = f("MAX_HP");
    st.atkPhysic = f("ATK_PHYSIC");
    st.atkMagic = f("ATK_MAGIC");
    st.defPhysic = f("DEF_PHYSIC");
    st.defMagic = f("DEF_MAGIC");
    if (L.beginTable("HARD_LEVEL")) {
      st.hardLevel = { hp: f("HP"), atkPhysic: f("ATK_PHYSIC"), atkMagic: f("ATK_MAGIC"), defPhysic: f("DEF_PHYSIC"), defMagic: f("DEF_MAGIC"), exp: f("EXP") };
      L.endTable();
    }
    st.damageType = i("DAMAGE_TYPE");
    st.defense = { red: i("DEF_RED"), blue: i("DEF_BLUE"), green: i("DEF_GREEN"), wind: i("DEF_WIND"), light: i("DEF_LIGHT"), dark: i("DEF_DARK") };
    st.scanRate = f("SCAN_RATE");
    st.scanNearRange = f("SCAN_NEAR_RANGE");
    st.accuracy = f("ACCURACY");
    st.avoidance = f("AVOIDANCE");
    st.criticalPercent = f("CRITICAL_PERCENT");
    return true;
  }

  /** CX2UnitManager::AddNPCExtraAbility_LUA */
  private addExtraAbility(L: KLuaManager, str: (id: number) => string): boolean {
    const f = (k: string) => L.float(k) ?? 0;
    const b = (k: string) => L.bool(k) ?? false;
    const a: NPCExtraAbility = {
      abilityId: L.int("m_AbilityID") ?? 0,
      abilityName: str(L.int("m_AbilityName") ?? -1),
      front: b("m_bFront"),
      physicAttackPercentUp: f("m_fPhysicAttackPercentUp"),
      magicAttackPercentUp: f("m_fMagicAttackPercentUp"),
      allSpeedUpPercentUp: f("m_fAllSpeedUpPercentUp"),
      criticalPercent: f("m_fCriticalPercent"),
      physicDefensePercentUp: f("m_fPhysicDefensePercentUp"),
      magicDefensePercentUp: f("m_fMagicDefensePercentUp"),
      alwaysSuperArmor: b("m_bAlwaysSuperArmor"),
      heavy: b("m_bHeavy"),
    };
    if (!this.extraAbilities.has(a.abilityId)) this.extraAbilities.set(a.abilityId, a);
    return true;
  }

  /**
   * CX2GUNPC::InitMotion: run the NPC's script (KLuaManager with bInNewEnv) and read INIT_MOTION.
   * undefined if the NPC has no script, it fails, or it has no INIT_MOTION table.
   */
  npcMotion(npcId: number): NPCMotion | undefined {
    const file = this.npcs.get(npcId)?.templet.luaFileName;
    if (!file) return undefined;
    const env = this.host.loadManager(file);
    if (!env) return undefined;
    const L = new KLuaManager(this.host.vm, env);
    if (!L.beginTable("INIT_MOTION")) return undefined;
    const s = (k: string) => L.string(k) ?? "";
    const m: NPCMotion = {
      motionFileName: s("MOTION_FILE_NAME"),
      changeTexXET: s("MOTION_CHANGE_TEX_XET"),
      aniTexXET: s("MOTION_ANI_TEX_XET"),
      multiTexXET: s("MOTION_MULTI_TEX_XET"),
      addRotateDegree: [L.float("ADD_ROTATE_X") ?? 0, L.float("ADD_ROTATE_Y") ?? 0, L.float("ADD_ROTATE_Z") ?? 0],
      unitScale: 1,
      renderType: 1,
    };
    L.endTable();
    // CX2GUNPC::InitSystem: LUA_GET_VALUE( "UNIT_SCALE", m_fScale, 1.f ) (used when the dungeon
    // NPC data's UNIT_SCALE is -1)
    if (L.beginTable("INIT_SYSTEM")) {
      m.unitScale = L.float("UNIT_SCALE") ?? 1;
      // CX2GameUnit::InitSystem: RENDER_PARAM (enum, default RT_CARTOON_BLACK_EDGE)
      m.renderType = L.int("RENDER_PARAM") ?? 1;
      L.endTable();
    }
    return m;
  }
}
