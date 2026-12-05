/**
 * KLuaManager (LuaCommon/KLuaManager.cpp) value access as used by the data loaders.
 *
 * A loader bound with lua_tinker and no C++ arguments (CX2UnitManager::AddNPCTemplet_LUA, ...)
 * constructs KLuaManager(L) with the default iTableDepth = 1: the "current table" is whatever
 * sits on top of the Lua stack, i.e. the last argument of the call (the table literal in
 * `g_pUnitManager:AddNPCTemplet{ ... }`), or self if called without arguments.
 *
 *  - Get(name): depth > 0 -> lua_gettable(top, name) (metamethods apply); depth 0 -> getglobal.
 *  - Get(index): depth > 0 only.
 *  - GetValue(number types): lua_isnumber (numbers and numeric strings) then a C cast of
 *    lua_tonumber; bool is (int)n != 0, so `true` is not a valid bool here.
 *  - GetValue(wstring): lua_isstring (strings and numbers, numbers formatted by tostring),
 *    UTF-8 -> UTF-16 via MultiByteToWideChar.
 *  - On failure the destination is left unchanged and the LUA_GET_VALUE macros assign the
 *    default; the *_RETURN variants additionally abort the loader.
 */
import { str2number, number2str } from "../lua/number.ts";
import { LuaTable, type LuaValue } from "../lua/types.ts";
import type { LuaVM } from "../lua/vm.ts";
import { cInt, decodeLuaString } from "./luahost.ts";

function toNumber(v: LuaValue): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string") return str2number(v);
  return undefined;
}

export class KLuaManager {
  private stack: LuaValue[];
  private depth: number;

  constructor(private readonly vm: LuaVM, top: LuaValue, depth = 1) {
    this.stack = [top];
    this.depth = depth;
  }

  /** The loader's arguments as lua_tinker leaves them: top of stack = last raw argument or self. */
  static forCall(vm: LuaVM, self: LuaValue, raw: LuaValue[]): KLuaManager {
    return new KLuaManager(vm, raw.length > 0 ? raw[raw.length - 1] : self);
  }

  private get(key: string | number): { ok: boolean; v: LuaValue } {
    if (typeof key === "number") {
      if (this.depth <= 0) return { ok: false, v: undefined };
      return { ok: true, v: this.vm.index(this.stack[this.stack.length - 1], key) };
    }
    if (this.depth > 0) return { ok: true, v: this.vm.index(this.stack[this.stack.length - 1], key) };
    return { ok: true, v: this.vm.globals.get(key) };
  }

  number(key: string | number): number | undefined {
    const g = this.get(key);
    return g.ok ? toNumber(g.v) : undefined;
  }

  /** GetValue(int&) */
  int(key: string | number): number | undefined {
    const n = this.number(key);
    return n === undefined ? undefined : cInt(n);
  }
  /** GetValue(float&) */
  float(key: string | number): number | undefined {
    const n = this.number(key);
    return n === undefined ? undefined : Math.fround(n);
  }
  /** GetValue(bool&): (static_cast<int>(lua_tonumber) != 0) */
  bool(key: string | number): boolean | undefined {
    const n = this.number(key);
    return n === undefined ? undefined : cInt(n) !== 0;
  }
  /** GetValue(std::wstring&) */
  string(key: string | number): string | undefined {
    const g = this.get(key);
    if (!g.ok) return undefined;
    if (typeof g.v === "string") return decodeLuaString(g.v);
    if (typeof g.v === "number") return number2str(g.v);
    return undefined;
  }

  beginTable(key: string | number): boolean {
    const g = this.get(key);
    if (!g.ok || !(g.v instanceof LuaTable)) return false;
    this.stack.push(g.v);
    this.depth++;
    return true;
  }

  endTable(): boolean {
    if (this.depth <= 0) return false;
    this.stack.pop();
    this.depth--;
    return true;
  }
}

/** The read side of KLuaManager the table loaders use (KLuaManager or PlainLuaManager). */
export interface LuaTableReader {
  number(key: string | number): number | undefined;
  int(key: string | number): number | undefined;
  float(key: string | number): number | undefined;
  bool(key: string | number): boolean | undefined;
  string(key: string | number): string | undefined;
  beginTable(key: string | number): boolean;
  endTable(): boolean;
}

/**
 * KLuaManager's value rules over a table already copied to plain JSON (luahost.ts plain():
 * arrays are 0-based, strings decoded) — e.g. a damage-effect templet's DAMAGE_DATA, read again
 * each time an instance is created. Integer keys stay 1-based as in Lua.
 */
export class PlainLuaManager implements LuaTableReader {
  private readonly stack: unknown[];
  constructor(top: unknown) { this.stack = [top]; }

  private get(key: string | number): unknown {
    const t = this.stack[this.stack.length - 1];
    if (Array.isArray(t)) return typeof key === "number" ? t[key - 1] : undefined;
    if (t && typeof t === "object") return (t as Record<string, unknown>)[String(key)];
    return undefined;
  }
  number(key: string | number): number | undefined {
    const v = this.get(key);
    if (typeof v === "number") return v;
    if (typeof v === "string") return str2number(v);
    return undefined;
  }
  int(key: string | number): number | undefined { const n = this.number(key); return n === undefined ? undefined : cInt(n); }
  float(key: string | number): number | undefined { const n = this.number(key); return n === undefined ? undefined : Math.fround(n); }
  bool(key: string | number): boolean | undefined { const n = this.number(key); return n === undefined ? undefined : cInt(n) !== 0; }
  string(key: string | number): string | undefined {
    const v = this.get(key);
    if (typeof v === "string") return v;
    if (typeof v === "number") return number2str(v);
    return undefined;
  }
  beginTable(key: string | number): boolean {
    const v = this.get(key);
    if (!v || typeof v !== "object") return false;
    this.stack.push(v);
    return true;
  }
  endTable(): boolean {
    if (this.stack.length <= 1) return false;
    this.stack.pop();
    return true;
  }
}
