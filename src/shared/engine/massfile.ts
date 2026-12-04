/**
 * KGCMassFileManager file-name mapping (KTDXLIB/KGCMassFileManager.cpp).
 *
 * MassFileMappingList_HK.lua (run by CX2Main::LoadLuaEnum) registers
 *   KGCMassFileManager:AddMappingList(index, virtualName, realName)
 *   KGCMassFileManager:AddMappingTime(index, "YYYY-MM-DD hh:mm:ss", "YYYY-MM-DD hh:mm:ss")
 * and MassFileMapping() then, for every time window containing "now" (std::map order: by index),
 * for every pair of that index (std::map<string,string> order: byte-wise by virtual name),
 * repoints the virtual file at the real file's current entry if both exist in the archives:
 *   m_mapMassFile[UPPER(virtual)] = m_mapMassFile[UPPER(real)]
 * A later index therefore wins, and a real name that was itself remapped earlier resolves to
 * its remapped entry. std::map::insert keeps the first pair / window for a duplicate key.
 *
 * The HK build gets "now" from the server (SERV_MASSFILE_MAPPING_FUNCTION); we default to the
 * build date. Times are compared as local wall-clock strings, as CTime does on one machine.
 */
import type { AssetSource, LuaHost } from "./luahost.ts";

/** The build this repository targets (V4.0313.7). */
export const BUILD_TIME = "2014-03-13 12:00:00";

export class MassFileMapping {
  /** index -> virtual -> real (first insert wins). */
  readonly lists = new Map<number, Map<string, string>>();
  /** index -> [start, end] (first insert wins). */
  readonly times = new Map<number, [string, string]>();

  constructor(host?: LuaHost) {
    if (host) this.bind(host);
  }

  bind(host: LuaHost): void {
    host.implement("KGCMassFileManager", {
      AddMappingList: (_s, [index, dest, src]) => {
        if (typeof dest !== "string" || typeof src !== "string") return true;
        const i = index as number;
        let m = this.lists.get(i);
        if (!m) this.lists.set(i, (m = new Map()));
        if (!m.has(dest)) m.set(dest, src);
        return true;
      },
      AddMappingTime: (_s, [index, start, end]) => {
        const i = index as number;
        if (!this.times.has(i)) this.times.set(i, [normTime(start), normTime(end)]);
        return true;
      },
    });
  }

  /**
   * MassFileMapping(): upper-cased virtual name -> upper-cased name of the entry it now reads.
   * `exists` answers m_mapMassFile.find(UPPER(name)) != end().
   */
  resolve(exists: (name: string) => boolean, now = BUILD_TIME): Map<string, string> {
    const entry = new Map<string, string>(); // virtual -> entry currently stored under that key
    const cur = (n: string) => entry.get(n) ?? n;
    const t = normTime(now);
    for (const i of [...this.times.keys()].sort((a, b) => a - b)) {
      const [s, e] = this.times.get(i)!;
      if (!(s <= t && t <= e)) continue;
      const list = this.lists.get(i);
      if (!list) continue;
      for (const v of [...list.keys()].sort(byteCompare)) {
        const V = v.toUpperCase(), R = list.get(v)!.toUpperCase();
        if (exists(V) && exists(R)) entry.set(V, cur(R));
      }
    }
    return entry;
  }
}

/** An AssetSource reading remapped names through the mapping (case-insensitive like the KOM index). */
export function mappedAssets<T extends AssetSource>(assets: T, map: Map<string, string>): T {
  if (!map.size) return assets;
  return new Proxy(assets, {
    get(target, prop, recv) {
      if (prop === "read") return (name: string) => target.read(map.get(name.toUpperCase()) ?? name);
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** KncUtil::ConvertStringToCTime input is "YYYY-MM-DD hh:mm:ss"; zero-pad so strings compare as times. */
function normTime(x: unknown): string {
  const m = /^(\d+)-(\d+)-(\d+)(?:\s+(\d+):(\d+)(?::(\d+))?)?/.exec(String(x ?? ""));
  if (!m) return "0000-00-00 00:00:00";
  const p = (s: string | undefined, n: number) => (s ?? "0").padStart(n, "0");
  return `${p(m[1], 4)}-${p(m[2], 2)}-${p(m[3], 2)} ${p(m[4], 2)}:${p(m[5], 2)}:${p(m[6], 2)}`;
}

function byteCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
