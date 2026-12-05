/**
 * The client's Lua state in the browser, for running the NPC scripts' Lua hooks
 * (engine/npclua.ts): LuaHost needs synchronous file reads, so the startup scripts
 * (CX2Main::LoadLuaEnum: Enum.lua, DungeonEnum.lua, MassFileMappingList_HK.lua, StringID_def.lua)
 * and each NPC script are fetched from /asset/<name> first. A script that pulls in other files
 * (dofile / IncludeLua) is run again once the files it missed have been fetched.
 */
import { createClientLua, type ClientLua } from "../shared/engine/startup.ts";
import type { AssetSource } from "../shared/engine/luahost.ts";
import type { LuaTable } from "../shared/lua/types.ts";

const STARTUP = ["Enum.lua", "DungeonEnum.lua", "MassFileMappingList_HK.lua", "StringID_def.lua"];

class PrefetchedAssets implements AssetSource {
  readonly files = new Map<string, Uint8Array | null>();
  readonly missed = new Set<string>();
  read(name: string): Uint8Array | undefined {
    const k = name.toLowerCase();
    const b = this.files.get(k);
    if (b === undefined) this.missed.add(name);
    return b ?? undefined;
  }
  async fetch(names: Iterable<string>): Promise<void> {
    await Promise.all([...names].filter((n) => !this.files.has(n.toLowerCase())).map(async (n) => {
      const r = await fetch(`/asset/${encodeURIComponent(n)}`).catch(() => undefined);
      this.files.set(n.toLowerCase(), r?.ok ? new Uint8Array(await r.arrayBuffer()) : null);
    }));
  }
}

export interface BrowserLua extends ClientLua {
  /** the KLuaManager environment of an NPC script (loaded once per file) */
  scriptEnv(file: string): Promise<LuaTable | undefined>;
  /** LoadLuaTinker(file) on the shared state (a dungeon script's trigger functions), once per file */
  tinker(file: string): Promise<boolean>;
}

let pending: Promise<BrowserLua> | undefined;

/** the shared browser Lua state (created on first use) */
export function browserLua(): Promise<BrowserLua> {
  pending ??= (async () => {
    const assets = new PrefetchedAssets();
    await assets.fetch(STARTUP);
    const cl = createClientLua(assets, { record: false }, true);
    const envs = new Map<string, Promise<LuaTable | undefined>>();
    const load = async (file: string): Promise<LuaTable | undefined> => {
      for (let round = 0; round < 4; round++) {
        await assets.fetch([file, ...assets.missed]);
        assets.missed.clear();
        const env = cl.host.loadManager(file);
        if (!assets.missed.size) return env;
      }
      return cl.host.loadManager(file);
    };
    const tinkers = new Map<string, Promise<boolean>>();
    const loadTinker = async (file: string): Promise<boolean> => {
      let ok = false;
      for (let round = 0; round < 4; round++) {
        await assets.fetch([file, ...assets.missed]);
        assets.missed.clear();
        ok = cl.host.loadLuaTinker(file);
        if (!assets.missed.size) break;
      }
      return ok;
    };
    return {
      ...cl,
      tinker(file: string) {
        const k = file.toLowerCase();
        let p = tinkers.get(k);
        if (!p) tinkers.set(k, (p = loadTinker(file)));
        return p;
      },
      scriptEnv(file: string) {
        const k = file.toLowerCase();
        let p = envs.get(k);
        if (!p) envs.set(k, (p = load(file)));
        return p;
      },
    };
  })();
  return pending;
}
