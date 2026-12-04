/**
 * Bring the client's Lua state to the point where game data scripts can run:
 * every engine singleton declared as a global (as the respective managers do when they
 * initialise), then CX2Main::LoadLuaEnum as compiled into the HK build:
 *   Enum.lua, DungeonEnum.lua, decl KGCMassFileManager, MassFileMappingList_HK.lua,
 *   decl g_pMain, StringID_def.lua.
 */
import { bindings, EngineObject, LuaHost, type AssetSource, type LuaHostOptions } from "./luahost.ts";
import { MassFileMapping } from "./massfile.ts";

/** Globals that are bound to a specific dialog/world/game instance rather than a singleton. */
const CONTEXT_GLOBALS = new Set([
  "g_pUIDialog", "g_pWorld", "g_pLineMap", "g_pX2Game", "g_pX2Room", "g_pState", "g_pStage",
  "g_pMajorParticle", "g_pMinorParticle", "g_pMapSelectWindow", "g_pGameEdit", "g_pSquareGame",
]);

export interface ClientLua {
  host: LuaHost;
  objects: Map<string, EngineObject>;
  /** KGCMassFileManager mapping registered by MassFileMappingList_HK.lua (apply with mappedAssets). */
  mapping: MassFileMapping;
}

export function createClientLua(assets: AssetSource, options: LuaHostOptions = {}, declareContext = false): ClientLua {
  const host = new LuaHost(assets, options);
  const objects = new Map<string, EngineObject>();
  const byClass = new Map<string, EngineObject>();
  for (const [name, regs] of Object.entries(bindings.objects)) {
    if (!declareContext && CONTEXT_GLOBALS.has(name)) continue;
    const cls = regs[0]!.cls;
    // One instance per C++ class: g_pItemManager, g_pCashItemManager, ... are the same CX2ItemManager.
    let obj = byClass.get(cls);
    if (!obj) byClass.set(cls, (obj = new EngineObject(cls)));
    objects.set(name, obj);
    host.decl(name, obj);
  }
  const mapping = new MassFileMapping(host);
  // CX2Main::LoadLuaEnum
  host.loadLuaTinker("Enum.lua");
  host.loadLuaTinker("DungeonEnum.lua");
  host.loadLuaTinker("MassFileMappingList_HK.lua");
  host.loadLuaTinker("StringID_def.lua");
  return { host, objects, mapping };
}
