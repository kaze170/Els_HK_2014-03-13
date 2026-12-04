/** Argument checking helpers mirroring lj_lib.c (lj_lib_check* and lj_lib_opt* functions). */
import { num2bit, number2str, str2number } from "../number.ts";
import { LuaArgError, LuaClosure, LuaError, LuaNative, LuaTable, luaTypeName, type LuaValue } from "../types.ts";

/**
 * lj_err_arg: argument i (0-based). The function name is resolved from the call site by the VM
 * (err_argmsg / lj_debug_funcname), so `fname` only documents the call.
 */
export function argError(i: number, _fname: string, msg: string): LuaError {
  return new LuaArgError(i + 1, msg);
}

export function typeError(args: LuaValue[], i: number, fname: string, expected: string): LuaError {
  const got = i < args.length ? luaTypeName(args[i]) : "no value";
  return argError(i, fname, `${expected} expected, got ${got}`);
}

export function checkAny(args: LuaValue[], i: number, fname: string): LuaValue {
  if (i >= args.length) throw argError(i, fname, "value expected");
  return args[i];
}

export function checkTable(args: LuaValue[], i: number, fname: string): LuaTable {
  const v = args[i];
  if (!(v instanceof LuaTable)) throw typeError(args, i, fname, "table");
  return v;
}

export function checkFunc(args: LuaValue[], i: number, fname: string): LuaClosure | LuaNative {
  const v = args[i];
  if (!(v instanceof LuaClosure || v instanceof LuaNative)) throw typeError(args, i, fname, "function");
  return v;
}

export function checkNum(args: LuaValue[], i: number, fname: string): number {
  const v = args[i];
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = str2number(v);
    if (n !== undefined) return n;
  }
  throw typeError(args, i, fname, "number");
}

export function optNum(args: LuaValue[], i: number, fname: string, def: number): number {
  return args[i] === undefined ? def : checkNum(args, i, fname);
}

/** lj_lib_checkint on MSVC x86 (no __SSE2__): lj_num2int == lj_num2bit (round-half-even, wrap). */
export function checkInt(args: LuaValue[], i: number, fname: string): number {
  return num2bit(checkNum(args, i, fname));
}

export function optInt(args: LuaValue[], i: number, fname: string, def: number): number {
  return args[i] === undefined ? def : checkInt(args, i, fname);
}

/** lj_lib_checkstr: strings, or numbers converted with %.14g. */
export function checkStr(args: LuaValue[], i: number, fname: string): string {
  const v = args[i];
  if (typeof v === "string") return v;
  if (typeof v === "number") return number2str(v);
  throw typeError(args, i, fname, "string");
}

export function optStr(args: LuaValue[], i: number, fname: string, def: string | undefined): string | undefined {
  return args[i] === undefined ? def : checkStr(args, i, fname);
}
