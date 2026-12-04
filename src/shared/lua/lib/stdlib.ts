/**
 * Lua standard libraries with LuaJIT 2.0.2 (Windows x86 / MSVC) behaviour:
 * base, string, table, math, os, bit. Coroutines/io are not used by any client script
 * (verified over all 4,478 shipped chunks) and are intentionally absent.
 */
import { formatFloat, formatInt, formatStr, luaPow, num2bit, number2str, str2number, type FormatSpec } from "../number.ts";
import {
  LuaClosure, LuaError, LuaNative, LuaTable, LuaUserdata, NativeTailCall,
  luaTypeName, type LuaValue, type NativeFn,
} from "../types.ts";
import { FFID, ffid } from "../ffid.ts";
import { truthy, type LuaVM } from "../vm.ts";
import { isBytecode } from "../bytecode.ts";
import {
  argError, checkAny, checkFunc, checkInt, checkNum, checkStr, checkTable,
  optInt, optNum, optStr, typeError,
} from "./args.ts";
import { L_ESC, doMatch, getCapture, hasPatternSpecials, newMatchState, pushCaptures } from "./lstrlib.ts";

export interface StdlibHost {
  /** print() sink (receives the already tab-joined line as a byte string). */
  print?(line: string): void;
  /** Resolve a chunk by name for dofile/loadfile (returns raw bytes or undefined). */
  readFile?(name: string): Uint8Array | undefined;
  /** os.time()/os.clock() sources (overridable for deterministic replays). */
  now?(): number;
  clock?(): number;
}

export function openStdlib(vm: LuaVM, host: StdlibHost = {}): void {
  openBase(vm, host);
  openString(vm);
  openTable(vm);
  openMath(vm);
  openOs(vm, host);
  openBit(vm);
  // Fast-function ids, as assigned by buildvm (tostring prints "function: builtin#<id>").
  const tag = (t: LuaValue, prefix: string) => {
    if (!(t instanceof LuaTable)) return;
    for (const [k, v] of t.entries()) {
      if (v instanceof LuaNative && typeof k === "string") {
        const id = FFID.get(prefix + k);
        if (id !== undefined) v.ffid = id;
      }
    }
  };
  const G = vm.globals;
  tag(G, "");
  for (const lib of ["string", "table", "math", "os", "bit"]) tag(G.getStr(lib), lib + "_");
}

// ===========================================================================
// base

function openBase(vm: LuaVM, host: StdlibHost): void {
  const G = vm.globals;
  G.setStr("_VERSION", "Lua 5.1");
  const reg = (n: string, f: NativeFn) => vm.register(n, f);

  reg("assert", (a) => {
    // lj_lib_checkany(1); s = lj_lib_optstr(2); lj_err_callermsg(s) / lj_err_caller(ASSERT).
    if (a.length < 1) throw argError(0, "assert", "value expected");
    if (truthy(a[0])) return a;
    throw new LuaError(optStr(a, 1, "assert", undefined) ?? "assertion failed!");
  });
  reg("type", (a) => [luaTypeName(checkAny(a, 0, "type"))]);
  const next = reg("next", (a) => {
    const t = checkTable(a, 0, "next");
    const r = t.next(a[1]);
    return r ? r : [undefined];
  });
  reg("pairs", (a) => {
    const t = checkTable(a, 0, "pairs");
    return [next, t, undefined];
  });
  const ipairsAux: LuaNative = new LuaNative("ipairs_aux", (a) => {
    const t = a[0] as LuaTable;
    const i = (a[1] as number) + 1;
    const v = t.getInt(i);
    return v === undefined ? [undefined] : [i, v];
  });
  ipairsAux.ffid = ffid("ipairs_aux");
  reg("ipairs", (a) => {
    const t = checkTable(a, 0, "ipairs");
    return [ipairsAux, t, 0];
  });
  reg("getmetatable", (a) => {
    const mt = vm.getMetatable(checkAny(a, 0, "getmetatable"));
    if (!mt) return [undefined];
    const protect = mt.getStr("__metatable");
    return [protect !== undefined ? protect : mt];
  });
  reg("setmetatable", (a) => {
    const t = checkTable(a, 0, "setmetatable");
    const mt = a[1];
    if (mt !== undefined && !(mt instanceof LuaTable)) throw typeError(a, 1, "setmetatable", "nil or table");
    if (t.metatable && t.metatable.getStr("__metatable") !== undefined) throw new LuaError("cannot change a protected metatable");
    t.metatable = mt;
    return [t];
  });
  // Levels count frames via lj_debug_frame: 0 = getfenv/setfenv itself, 1 = its caller, ...
  // C frames (and C functions) use the thread environment L->env.
  reg("getfenv", (a) => {
    const f = a[0];
    if (f instanceof LuaClosure) return [f.env];
    if (f instanceof LuaNative) return [vm.threadEnv];
    const ci = vm.frameAt(optInt(a, 0, "getfenv", 1));
    if (!ci) throw argError(0, "getfenv", "invalid level");
    return [ci.closure ? ci.closure.env : vm.threadEnv];
  });
  reg("setfenv", (a) => {
    const env = checkTable(a, 1, "setfenv");
    let fn: LuaValue = a[0];
    if (!(fn instanceof LuaClosure || fn instanceof LuaNative)) {
      const level = checkInt(a, 0, "setfenv");
      if (level === 0) {
        vm.threadEnv = env;
        return [];
      }
      const ci = vm.frameAt(level);
      if (!ci) throw argError(0, "setfenv", "invalid level");
      fn = ci.fn;
    }
    if (!(fn instanceof LuaClosure)) throw new LuaError("'setfenv' cannot change environment of given object");
    fn.env = env;
    return [fn];
  });
  reg("rawget", (a) => [checkTable(a, 0, "rawget").get(checkAny(a, 1, "rawget"))]);
  reg("rawset", (a) => {
    const t = checkTable(a, 0, "rawset");
    t.set(checkAny(a, 1, "rawset"), checkAny(a, 2, "rawset"));
    return [t];
  });
  reg("rawequal", (a) => [checkAny(a, 0, "rawequal") === checkAny(a, 1, "rawequal")]);
  reg("unpack", (a) => {
    const t = checkTable(a, 0, "unpack");
    const i = optInt(a, 1, "unpack", 1);
    const e = a[2] === undefined ? t.length() : checkInt(a, 2, "unpack");
    if (i > e) return [];
    const n = e - i + 1;
    if (n <= 0 || n >= 8000) throw new LuaError("too many results to unpack");
    const out: LuaValue[] = new Array(n);
    for (let k = 0; k < n; k++) out[k] = t.getInt(i + k);
    return out;
  });
  reg("select", (a) => {
    const n = a[0];
    if (n === "#") return [a.length - 1];
    let i = checkInt(a, 0, "select");
    if (i < 0) i = a.length + i;
    else if (i > a.length) i = a.length;
    if (i <= 0) throw argError(0, "select", "index out of range");
    return a.slice(i);
  });
  reg("tonumber", (a) => {
    const base = optInt(a, 1, "tonumber", 10);
    if (base === 10) {
      const v = checkAny(a, 0, "tonumber");
      if (typeof v === "number") return [v];
      if (typeof v === "string") return [str2number(v)];
      return [undefined];
    }
    const s = checkStr(a, 0, "tonumber").trim();
    if (base < 2 || base > 36) throw argError(1, "tonumber", "base out of range");
    // strtoul semantics: optional sign handled as negation.
    const m = /^([+-]?)([0-9a-zA-Z]+)$/.exec(s.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, ""));
    if (!m) return [undefined];
    let n = 0;
    for (const ch of m[2].toLowerCase()) {
      const d = parseInt(ch, 36);
      if (d >= base) return [undefined];
      n = (n * base + d) >>> 0;
    }
    return [m[1] === "-" ? (-n >>> 0) : n];
  });
  // LJLIB_ASM(tostring): __tostring is tail-called (results returned unchecked).
  const tostringFn = reg("tostring", (a) => {
    const o = checkAny(a, 0, "tostring");
    const mo = vm.getMetatable(o)?.getStr("__tostring");
    if (mo !== undefined) return new NativeTailCall(mo, [o]);
    return [vm.rawToString(o)];
  });
  reg("error", (a) => {
    const msg = a[0];
    const level = optInt(a, 1, "error", 1);
    // lua_isstring (strings and numbers): luaL_where(level) .. msg; the result is a string.
    if ((typeof msg === "string" || typeof msg === "number") && level > 0) {
      throw new LuaError(vm.whereLevel(level) + (typeof msg === "number" ? number2str(msg) : msg), true);
    }
    throw new LuaError(msg, true);
  });
  reg("pcall", (a) => {
    const f = checkAny(a, 0, "pcall");
    const depth = vm.callStack.length;
    try {
      return [true, ...vm.call(f, a.slice(1))];
    } catch (e) {
      vm.callStack.length = depth;
      return [false, errorValue(e)];
    }
  });
  reg("xpcall", (a) => {
    const f = checkAny(a, 0, "xpcall");
    const handler = a[1];
    const depth = vm.callStack.length;
    try {
      return [true, ...vm.call(f, [])];
    } catch (e) {
      const v = errorValue(e);
      const r = vm.call(handler, [v]);
      vm.callStack.length = depth;
      return [false, r[0]];
    }
  });
  const loadChunk = (bytes: Uint8Array, name: string, env?: LuaTable, mode?: string): LuaValue[] => {
    // lj_load: a chunk is binary iff its first byte is BCDUMP_HEAD1 (header validated by bcread).
    const bc = bytes.length > 0 && bytes[0] === 0x1b;
    if (mode !== undefined && !mode.includes(bc ? "b" : "t")) return [undefined, "attempt to load chunk with wrong mode"];
    if (!bc) return [undefined, `${name}: source chunks are not supported (bytecode only)`];
    try {
      return [vm.load(bytes, name, env ?? vm.threadEnv)];
    } catch (e) {
      return [undefined, errorValue(e)];
    }
  };
  // luaL_loadfilex: "cannot open <name>: <strerror>" (ENOENT text is identical in MSVC's CRT),
  // chunkname "@<name>". dofile re-raises load errors raw (lua_error, no position).
  const loadFile = (name: string, mode?: string): LuaValue[] => {
    const bytes = host.readFile?.(name);
    if (!bytes) return [undefined, `cannot open ${name}: No such file or directory`];
    return loadChunk(bytes, "@" + name, undefined, mode);
  };
  const doFile = (a: LuaValue[], fname: string) => {
    const name = checkStr(a, 0, fname);
    const r = loadFile(name);
    if (r[0] === undefined) throw new LuaError(r[1], true);
    return vm.call(r[0], []);
  };
  reg("dofile", (a) => doFile(a, "dofile"));
  reg("dofile_UTF8", (a) => doFile(a, "dofile_UTF8"));
  reg("loadfile", (a) => {
    const name = optStr(a, 0, "loadfile", undefined);
    const mode = optStr(a, 1, "loadfile", undefined);
    if (name === undefined) return [undefined, "cannot read stdin"];
    return loadFile(name, mode);
  });
  // lj_cf_load (loadstring calls the same implementation): load(string|reader, name, mode, env).
  const strBytes = (s: string) => {
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes;
  };
  const load: NativeFn = (a) => {
    const name = optStr(a, 1, "load", undefined);
    const mode = optStr(a, 2, "load", undefined);
    const env = a[3] instanceof LuaTable ? a[3] : undefined;
    const f = a[0];
    if (typeof f === "string" || typeof f === "number") {
      const s = checkStr(a, 0, "load");
      return loadChunk(strBytes(s), name ?? s, env, mode);
    }
    const reader = checkFunc(a, 0, "load");
    let src = "";
    // lua_loadx runs the reader in protected mode: errors become (nil, message).
    try {
      for (;;) {
        const piece = vm.call(reader, [])[0];
        if (piece === undefined) break;
        if (typeof piece === "string") { if (piece.length === 0) break; src += piece; }
        else if (typeof piece === "number") src += number2str(piece);
        else throw new LuaError("reader function must return a string");
      }
    } catch (e) {
      if (!(e instanceof LuaError)) throw e;
      if (!e.located) vm.locateNativeError(e);
      return [undefined, e.value];
    }
    return loadChunk(strBytes(src), name ?? "=(load)", env, mode);
  };
  reg("load", load);
  reg("loadstring", load);
  reg("collectgarbage", (a) => {
    const opt = optStr(a, 0, "collectgarbage", "collect");
    if (opt === "count") return [0, 0];
    return [0];
  });
  reg("gcinfo", () => [0]);
  reg("newproxy", (a) => {
    const u = new LuaUserdata(null);
    if (a[0] === true) u.metatable = new LuaTable();
    else if (a[0] instanceof LuaUserdata) u.metatable = a[0].metatable;
    return [u];
  });
  // lj_cf_print (with KOG's 2008-06-14 edit): uses the current global `tostring` for every value
  // unless it is the builtin, in which case strings and numbers are written directly.
  reg("print", (a) => {
    let ts = vm.threadEnv.getStr("tostring");
    if (ts === undefined) ts = vm.index(vm.threadEnv, "tostring");
    const shortcut = ts === tostringFn;
    const parts: string[] = [];
    for (const o of a) {
      if (shortcut && typeof o === "string") parts.push(o);
      else if (shortcut && typeof o === "number") parts.push(number2str(o));
      else {
        const r = vm.call(ts, [o])[0];
        if (typeof r === "string") parts.push(r);
        else if (typeof r === "number") parts.push(number2str(r));
        else throw new LuaError("'tostring' must return a string to 'print'");
      }
    }
    (host.print ?? ((l: string) => console.log(l)))(parts.join("\t"));
  });
}

export function errorValue(e: unknown): LuaValue {
  if (e instanceof LuaError) return e.value;
  if (e instanceof RangeError) return "stack overflow";
  if (e instanceof Error) return e.message;
  return String(e);
}

// ===========================================================================
// string

function openString(vm: LuaVM): void {
  const S = new LuaTable();
  vm.globals.setStr("string", S);
  const mt = new LuaTable();
  mt.setStr("__index", S);
  vm.stringMeta = mt;
  const reg = (n: string, f: NativeFn) => vm.register(n, f, S);

  reg("len", (a) => [checkStr(a, 0, "len").length]);
  reg("byte", (a) => {
    const s = checkStr(a, 0, "byte");
    const len = s.length;
    let start = optInt(a, 1, "byte", 1);
    let end = optInt(a, 2, "byte", start);
    if (end < 0) end += len + 1; else if (end > len) end = len;
    if (start < 0) start += len + 1;
    if (start <= 0) start = 1;
    if (start > end) return [];
    const out: LuaValue[] = [];
    for (let i = start; i <= end; i++) out.push(s.charCodeAt(i - 1));
    return out;
  });
  reg("char", (a) => {
    let s = "";
    for (let i = 0; i < a.length; i++) {
      const c = checkInt(a, i, "char");
      if (c < 0 || c > 255) throw argError(i, "char", "invalid value");
      s += String.fromCharCode(c);
    }
    return [s];
  });
  reg("sub", (a) => {
    const s = checkStr(a, 0, "sub");
    const len = s.length;
    let start = checkInt(a, 1, "sub");
    let end = optInt(a, 2, "sub", -1);
    if (end < 0) end += len + 1; else if (end > len) end = len;
    if (start < 0) start += len + 1; else if (start === 0) start = 1;
    if (start <= 0) start = 1;
    return [start <= end ? s.slice(start - 1, end) : ""];
  });
  reg("rep", (a) => {
    const s = checkStr(a, 0, "rep");
    const n = checkInt(a, 1, "rep");
    const sep = optStr(a, 2, "rep", undefined);
    if (n <= 0) return [""];
    if (!sep) return [s.repeat(n)];
    return [Array(n).fill(s).join(sep)];
  });
  reg("reverse", (a) => [checkStr(a, 0, "reverse").split("").reverse().join("")]);
  reg("lower", (a) => [checkStr(a, 0, "lower").replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))]);
  reg("upper", (a) => [checkStr(a, 0, "upper").replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32))]);
  reg("dump", () => { throw new LuaError("unable to dump given function"); });

  const findAux = (a: LuaValue[], find: boolean, fname: string): LuaValue[] => {
    const s = checkStr(a, 0, fname);
    const p = checkStr(a, 1, fname);
    let start = optInt(a, 2, fname, 1);
    if (start < 0) start += s.length; else start--;
    if (start < 0) start = 0;
    if (start > s.length) return [undefined];
    if (find && (truthy(a[3]) || !hasPatternSpecials(p))) {
      const i = s.indexOf(p, start);
      return i >= 0 ? [i + 1, i + p.length] : [undefined];
    }
    const anchor = p.charCodeAt(0) === 0x5e;
    const pat = anchor ? p.slice(1) : p;
    let st = start;
    do {
      const ms = newMatchState(s, pat);
      const e = doMatch(ms, st, 0);
      if (e !== -1) {
        if (find) return [st + 1, e, ...pushCaptures(ms, -1, -1, false)];
        return pushCaptures(ms, st, e, true);
      }
      st++;
    } while (st <= s.length && !anchor);
    return [undefined];
  };
  reg("find", (a) => findAux(a, true, "find"));
  reg("match", (a) => findAux(a, false, "match"));
  reg("gmatch", (a) => {
    const s = checkStr(a, 0, "gmatch");
    const p = checkStr(a, 1, "gmatch");
    let pos = 0;
    const aux = new LuaNative("gmatch_aux", () => {
      for (let src = pos; src <= s.length; src++) {
        const ms = newMatchState(s, p);
        const e = doMatch(ms, src, 0);
        if (e !== -1) {
          pos = e === src ? e + 1 : e;
          return pushCaptures(ms, src, e, true);
        }
      }
      pos = s.length + 1;
      return [undefined];
    });
    aux.ffid = ffid("string_gmatch_aux");
    return [aux];
  });
  reg("gsub", (a) => {
    const src = checkStr(a, 0, "gsub");
    let p = checkStr(a, 1, "gsub");
    const repl = a[2];
    const tr = luaTypeName(repl);
    if (!(tr === "number" || tr === "string" || tr === "table" || tr === "function")) {
      throw typeError(a, 2, "gsub", "string/function/table");
    }
    const maxN = a[3] === undefined ? src.length + 1 : checkInt(a, 3, "gsub");
    const anchor = p.charCodeAt(0) === 0x5e;
    if (anchor) p = p.slice(1);
    let out = "";
    let s = 0;
    let n = 0;
    while (n < maxN) {
      const ms = newMatchState(src, p);
      const e = doMatch(ms, s, 0);
      if (e !== -1) {
        n++;
        // add_value
        const whole = src.slice(s, e);
        let val: LuaValue;
        if (typeof repl === "string" || typeof repl === "number") {
          const r = typeof repl === "number" ? number2str(repl) : repl;
          let acc = "";
          for (let i = 0; i < r.length; i++) {
            const c = r.charCodeAt(i);
            if (c !== L_ESC) { acc += r[i]; continue; }
            i++;
            const d = r.charCodeAt(i);
            if (d >= 0x30 && d <= 0x39) {
              if (d === 0x30) acc += whole;
              else {
                const cap = getCapture(ms, d - 0x31, s, e);
                acc += typeof cap === "number" ? number2str(cap) : cap;
              }
            } else acc += r[i] ?? "";
          }
          val = acc;
        } else {
          const cap = getCapture(ms, 0, s, e);
          if (repl instanceof LuaTable) val = vm.index(repl, cap);
          else val = vm.call(repl, pushCaptures(ms, s, e, true))[0];
          if (val === undefined || val === false) val = whole;
          else if (typeof val === "number") val = number2str(val);
          else if (typeof val !== "string") throw new LuaError(`invalid replacement value (a ${luaTypeName(val)})`);
        }
        out += val as string;
      }
      if (e !== -1 && e > s) s = e;
      else if (s < src.length) out += src[s++];
      else break;
      if (anchor) break;
    }
    out += src.slice(s);
    return [out, n];
  });

  reg("format", (a) => {
    const fmt = checkStr(a, 0, "format");
    let out = "";
    let arg = 0;
    for (let i = 0; i < fmt.length; ) {
      const c = fmt[i];
      if (c !== "%") { out += c; i++; continue; }
      i++;
      if (fmt[i] === "%") { out += "%"; i++; continue; }
      // scanformat
      const st = i;
      while (i < fmt.length && "-+ #0".includes(fmt[i])) i++;
      if (i - st >= 6) throw new LuaError("invalid format (repeated flags)");
      const flags = fmt.slice(st, i);
      let w = "";
      if (/[0-9]/.test(fmt[i] ?? "")) w += fmt[i++];
      if (/[0-9]/.test(fmt[i] ?? "")) w += fmt[i++];
      let prec = -1;
      if (fmt[i] === ".") {
        i++;
        let ps = "";
        if (/[0-9]/.test(fmt[i] ?? "")) ps += fmt[i++];
        if (/[0-9]/.test(fmt[i] ?? "")) ps += fmt[i++];
        prec = ps === "" ? 0 : parseInt(ps, 10);
      }
      if (/[0-9]/.test(fmt[i] ?? "")) throw new LuaError("invalid format (width or precision too long)");
      const conv = fmt[i++];
      arg++;
      if (arg >= a.length && conv !== undefined) throw argError(arg, "format", "no value");
      const spec: FormatSpec = { flags, width: w ? parseInt(w, 10) : 0, precision: prec, conv };
      switch (conv) {
        case "c": out += formatInt(spec, checkInt(a, arg, "format")); break;
        case "d": case "i": out += formatInt(spec, num2bit(checkNum(a, arg, "format"))); break;
        case "o": case "u": case "x": case "X": out += formatInt(spec, num2bit(checkNum(a, arg, "format"))); break;
        case "e": case "E": case "f": case "g": case "G": case "a": case "A":
          out += formatFloat(spec, checkNum(a, arg, "format"));
          break;
        case "q": {
          const s = checkStr(a, arg, "format");
          let q = '"';
          for (let k = 0; k < s.length; k++) {
            const ch = s.charCodeAt(k);
            if (ch === 0x22 || ch === 0x5c || ch === 0x0a) q += "\\" + s[k];
            else if (ch < 32 || ch === 127) {
              const nextDigit = /[0-9]/.test(s[k + 1] ?? "");
              q += "\\" + (ch >= 100 || nextDigit ? String(ch).padStart(3, "0") : String(ch));
            } else q += s[k];
          }
          out += q + '"';
          break;
        }
        case "p": out += "0x" + vm.addrOf(a[arg] as object).toString(16).padStart(8, "0"); break;
        case "s": {
          const s = vm.tostring(a[arg]);
          out += prec < 0 && s.length >= 100 ? s : formatStr(spec, s);
          break;
        }
        default:
          throw new LuaError(`invalid option '%${conv ?? ""}' to 'format'`);
      }
    }
    return [out];
  });
}

// ===========================================================================
// table

function openTable(vm: LuaVM): void {
  const T = new LuaTable();
  vm.globals.setStr("table", T);
  const reg = (n: string, f: NativeFn) => vm.register(n, f, T);

  reg("foreachi", (a) => {
    const t = checkTable(a, 0, "foreachi");
    const f = checkFunc(a, 1, "foreachi");
    const n = t.length();
    for (let i = 1; i <= n; i++) {
      const r = vm.call(f, [i, t.getInt(i)]);
      if (r[0] !== undefined) return [r[0]];
    }
    return [];
  });
  reg("foreach", (a) => {
    const t = checkTable(a, 0, "foreach");
    const f = checkFunc(a, 1, "foreach");
    let k: LuaValue = undefined;
    for (;;) {
      const e = t.next(k);
      if (!e) break;
      k = e[0];
      const r = vm.call(f, [e[0], e[1]]);
      if (r[0] !== undefined) return [r[0]];
    }
    return [];
  });
  reg("getn", (a) => [checkTable(a, 0, "getn").length()]);
  reg("maxn", (a) => {
    const t = checkTable(a, 0, "maxn");
    let m = 0;
    for (const [k] of t.entries()) if (typeof k === "number" && k > m) m = k;
    return [m];
  });
  reg("insert", (a) => {
    const t = checkTable(a, 0, "insert");
    let i = t.length() + 1;
    if (a.length !== 2) {
      if (a.length !== 3) throw new LuaError("wrong number of arguments to 'insert'");
      const n = checkInt(a, 1, "insert");
      for (; i > n; i--) t.set(i, t.getInt(i - 1));
      i = n;
    }
    t.set(i, a[a.length - 1]);
  });
  reg("remove", (a) => {
    const t = checkTable(a, 0, "remove");
    const e = t.length();
    let pos = optInt(a, 1, "remove", e);
    if (!(1 <= pos && pos <= e)) return [];
    const prev = t.getInt(pos);
    for (; pos < e; pos++) t.set(pos, t.getInt(pos + 1));
    t.set(e, undefined);
    return [prev];
  });
  reg("concat", (a) => {
    const t = checkTable(a, 0, "concat");
    const sep = optStr(a, 1, "concat", "") ?? "";
    let i = optInt(a, 2, "concat", 1);
    const e = a[3] !== undefined ? checkInt(a, 3, "concat") : t.length();
    let out = "";
    if (i <= e) {
      for (;;) {
        const v = t.getInt(i);
        if (typeof v === "string") out += v;
        else if (typeof v === "number") out += number2str(v);
        else throw new LuaError(`invalid value (${luaTypeName(v)}) at index ${i} in table for 'concat'`);
        if (i++ === e) break;
        out += sep;
      }
    }
    return [out];
  });
  reg("sort", (a) => {
    const t = checkTable(a, 0, "sort");
    const n = t.length();
    const cmp = a[1];
    if (cmp !== undefined) checkFunc(a, 1, "sort");
    const lt = cmp === undefined
      ? (x: LuaValue, y: LuaValue) => vm.lessThan(x, y)
      : (x: LuaValue, y: LuaValue) => truthy(vm.call(cmp, [x, y])[0]);
    auxsort(t, 1, n, lt);
  });
  reg("pack", (a) => {
    const t = new LuaTable();
    for (let i = 0; i < a.length; i++) t.set(i + 1, a[i]);
    t.setStr("n", a.length);
    return [t];
  });
}

/** Exact port of lib_table.c auxsort (Lua 5.1 quicksort) so tie ordering matches the client. */
function auxsort(t: LuaTable, l: number, u: number, lt: (a: LuaValue, b: LuaValue) => boolean): void {
  const get = (i: number) => t.getInt(i);
  const set = (i: number, v: LuaValue) => t.set(i, v);
  while (l < u) {
    let i: number, j: number;
    let al = get(l), au = get(u);
    if (lt(au, al)) { set(l, au); set(u, al); }
    if (u - l === 1) break;
    i = Math.floor((l + u) / 2);
    let ai = get(i);
    al = get(l);
    if (lt(ai, al)) { set(i, al); set(l, ai); }
    else {
      au = get(u);
      if (lt(au, ai)) { set(i, au); set(u, ai); }
    }
    if (u - l === 2) break;
    const P = get(i);
    const au1 = get(u - 1);
    set(i, au1); set(u - 1, P);
    i = l; j = u - 1;
    for (;;) {
      let x: LuaValue, y: LuaValue;
      while (lt((x = get(++i)), P)) {
        if (i >= u) throw new LuaError("invalid order function for sorting");
      }
      while (lt(P, (y = get(--j)))) {
        if (j <= l) throw new LuaError("invalid order function for sorting");
      }
      if (j < i) break;
      set(i, y); set(j, x);
    }
    const a1 = get(u - 1), a2 = get(i);
    set(u - 1, a2); set(i, a1);
    if (i - l < u - i) { j = l; i = i - 1; l = i + 2; }
    else { j = i + 1; i = u; u = j - 2; }
    auxsort(t, j, i, lt);
  }
}

// ===========================================================================
// math

/** LuaJIT 2.0 Tausworthe PRNG (lib_math.c), bit-exact using BigInt. */
export class RandomState {
  private gen = new BigUint64Array(4);
  private valid = false;
  private static readonly MASK = (1n << 64n) - 1n;

  private step(): bigint {
    const g = this.gen;
    let r = 0n;
    const tw = (i: number, k: bigint, q: bigint, s: bigint) => {
      let z = g[i];
      const hiMask = (RandomState.MASK << (64n - k)) & RandomState.MASK;
      z = ((((z << q) & RandomState.MASK) ^ z) >> (k - s)) ^ (((z & hiMask) << s) & RandomState.MASK);
      r ^= z;
      g[i] = z;
    };
    tw(0, 63n, 31n, 18n);
    tw(1, 58n, 19n, 28n);
    tw(2, 55n, 24n, 7n);
    tw(3, 47n, 21n, 8n);
    return (r & 0x000fffffffffffffn) | 0x3ff0000000000000n;
  }

  init(d: number): void {
    let r = 0x11090601;
    const dv = new DataView(new ArrayBuffer(8));
    for (let i = 0; i < 4; i++) {
      const m = 1n << BigInt(r & 255);
      r >>>= 8;
      d = d * 3.14159265358979323846 + 2.7182818284590452354;
      dv.setFloat64(0, d, true);
      let u = dv.getBigUint64(0, true);
      if (u < m) u += m;
      this.gen[i] = u;
    }
    this.valid = true;
    for (let i = 0; i < 10; i++) this.step();
  }

  /** Double in [0, 1). */
  next(): number {
    if (!this.valid) this.init(0.0);
    const dv = new DataView(new ArrayBuffer(8));
    dv.setBigUint64(0, this.step(), true);
    return dv.getFloat64(0, true) - 1.0;
  }
}

function openMath(vm: LuaVM): void {
  const M = new LuaTable();
  vm.globals.setStr("math", M);
  const reg = (n: string, f: NativeFn) => vm.register(n, f, M);
  const unary = (n: string, f: (x: number) => number) => reg(n, (a) => [f(checkNum(a, 0, n))]);
  unary("abs", Math.abs);
  unary("floor", Math.floor);
  unary("ceil", Math.ceil);
  unary("sqrt", Math.sqrt);
  unary("log10", Math.log10);
  unary("exp", Math.exp);
  unary("sin", Math.sin);
  unary("cos", Math.cos);
  unary("tan", Math.tan);
  unary("asin", Math.asin);
  unary("acos", Math.acos);
  unary("atan", Math.atan);
  unary("sinh", Math.sinh);
  unary("cosh", Math.cosh);
  unary("tanh", Math.tanh);
  reg("frexp", (a) => {
    const x = checkNum(a, 0, "frexp");
    if (x === 0 || !isFinite(x)) return [x, 0];
    let e = Math.max(-1073, Math.floor(Math.log2(Math.abs(x))) + 1);
    let m = x * Math.pow(2, -e);
    while (Math.abs(m) < 0.5) { m *= 2; e--; }
    while (Math.abs(m) >= 1) { m /= 2; e++; }
    return [m, e];
  });
  reg("modf", (a) => {
    const x = checkNum(a, 0, "modf");
    if (!isFinite(x)) return [x === x ? x : x, x === x ? 0 : x];
    const ip = x < 0 ? Math.ceil(x) : Math.floor(x);
    return [ip, x - ip];
  });
  reg("log", (a) => {
    const x = checkNum(a, 0, "log");
    if (a.length > 1) {
      const y = checkNum(a, 1, "log");
      return [Math.log2(x) * (1.0 / Math.log2(y))];
    }
    return [Math.log(x)];
  });
  M.setStr("deg", new LuaNative("deg", (a) => [checkNum(a, 0, "deg") * 57.29577951308232]));
  M.setStr("rad", new LuaNative("rad", (a) => [checkNum(a, 0, "rad") * 0.017453292519943295]));
  reg("atan2", (a) => [Math.atan2(checkNum(a, 0, "atan2"), checkNum(a, 1, "atan2"))]);
  reg("pow", (a) => [luaPow(checkNum(a, 0, "pow"), checkNum(a, 1, "pow"))]);
  reg("fmod", (a) => [checkNum(a, 0, "fmod") % checkNum(a, 1, "fmod")]);
  reg("ldexp", (a) => [checkNum(a, 0, "ldexp") * Math.pow(2, checkInt(a, 1, "ldexp"))]);
  reg("min", (a) => {
    let m = checkNum(a, 0, "min");
    for (let i = 1; i < a.length; i++) { const v = checkNum(a, i, "min"); if (v < m) m = v; }
    return [m];
  });
  reg("max", (a) => {
    let m = checkNum(a, 0, "max");
    for (let i = 1; i < a.length; i++) { const v = checkNum(a, i, "max"); if (v > m) m = v; }
    return [m];
  });
  const rs = new RandomState();
  reg("random", (a) => {
    let d = rs.next();
    if (a.length > 0) {
      const r1 = checkNum(a, 0, "random");
      if (a.length === 1) d = Math.floor(d * r1) + 1.0;
      else {
        const r2 = checkNum(a, 1, "random");
        d = Math.floor(d * (r2 - r1 + 1.0)) + r1;
      }
    }
    return [d];
  });
  reg("randomseed", (a) => { rs.init(checkNum(a, 0, "randomseed")); });
  M.setStr("pi", Math.PI);
  M.setStr("huge", Infinity);
}

// ===========================================================================
// os

function openOs(vm: LuaVM, host: StdlibHost): void {
  const O = new LuaTable();
  vm.globals.setStr("os", O);
  const reg = (n: string, f: NativeFn) => vm.register(n, f, O);
  const t0 = performance.now();
  reg("clock", () => [host.clock ? host.clock() : (performance.now() - t0) / 1000]);
  reg("time", (a) => {
    if (a[0] === undefined) return [Math.floor((host.now ? host.now() : Date.now()) / 1000)];
    const t = checkTable(a, 0, "time");
    const field = (k: string, d?: number) => {
      const v = t.getStr(k);
      if (v === undefined) {
        if (d === undefined) throw new LuaError(`field '${k}' missing in date table`);
        return d;
      }
      return num2bit(vm.toNumber(v) ?? 0);
    };
    const date = new Date(field("year"), field("month") - 1, field("day"), field("hour", 12), field("min", 0), field("sec", 0));
    return [Math.floor(date.getTime() / 1000)];
  });
  reg("difftime", (a) => [checkNum(a, 0, "difftime") - optNum(a, 1, "difftime", 0)]);
  reg("date", (a) => {
    let fmt = optStr(a, 0, "date", "%c") ?? "%c";
    const t = a[1] === undefined ? Math.floor((host.now ? host.now() : Date.now()) / 1000) : checkNum(a, 1, "date");
    let utc = false;
    if (fmt.startsWith("!")) { utc = true; fmt = fmt.slice(1); }
    const d = new Date(t * 1000);
    const g = {
      year: utc ? d.getUTCFullYear() : d.getFullYear(),
      month: (utc ? d.getUTCMonth() : d.getMonth()) + 1,
      day: utc ? d.getUTCDate() : d.getDate(),
      hour: utc ? d.getUTCHours() : d.getHours(),
      min: utc ? d.getUTCMinutes() : d.getMinutes(),
      sec: utc ? d.getUTCSeconds() : d.getSeconds(),
      wday: (utc ? d.getUTCDay() : d.getDay()) + 1,
    };
    const yday = Math.floor((Date.UTC(g.year, g.month - 1, g.day) - Date.UTC(g.year, 0, 1)) / 86400000) + 1;
    if (fmt.startsWith("*t")) {
      const r = new LuaTable();
      r.setStr("year", g.year); r.setStr("month", g.month); r.setStr("day", g.day);
      r.setStr("hour", g.hour); r.setStr("min", g.min); r.setStr("sec", g.sec);
      r.setStr("wday", g.wday); r.setStr("yday", yday); r.setStr("isdst", false);
      return [r];
    }
    const p2 = (n: number) => String(n).padStart(2, "0");
    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const out = fmt.replace(/%(.)/g, (_m, c: string) => {
      switch (c) {
        case "Y": return String(g.year);
        case "y": return p2(g.year % 100);
        case "m": return p2(g.month);
        case "d": return p2(g.day);
        case "H": return p2(g.hour);
        case "I": return p2(((g.hour + 11) % 12) + 1);
        case "M": return p2(g.min);
        case "S": return p2(g.sec);
        case "p": return g.hour < 12 ? "AM" : "PM";
        case "a": return days[g.wday - 1].slice(0, 3);
        case "A": return days[g.wday - 1];
        case "b": return months[g.month - 1].slice(0, 3);
        case "B": return months[g.month - 1];
        case "j": return String(yday).padStart(3, "0");
        case "w": return String(g.wday - 1);
        case "c": return `${p2(g.month)}/${p2(g.day)}/${p2(g.year % 100)} ${p2(g.hour)}:${p2(g.min)}:${p2(g.sec)}`;
        case "x": return `${p2(g.month)}/${p2(g.day)}/${p2(g.year % 100)}`;
        case "X": return `${p2(g.hour)}:${p2(g.min)}:${p2(g.sec)}`;
        case "%": return "%";
        default: return "%" + c;
      }
    });
    return [out];
  });
  reg("getenv", () => [undefined]);
  reg("setlocale", () => ["C"]);
}

// ===========================================================================
// bit (LuaJIT BitOp)

function openBit(vm: LuaVM): void {
  const B = new LuaTable();
  vm.globals.setStr("bit", B);
  const reg = (n: string, f: NativeFn) => vm.register(n, f, B);
  const bv = (a: LuaValue[], i: number, n: string) => num2bit(checkNum(a, i, n));
  reg("tobit", (a) => [bv(a, 0, "tobit")]);
  reg("bnot", (a) => [~bv(a, 0, "bnot")]);
  reg("band", (a) => { let r = bv(a, 0, "band"); for (let i = 1; i < a.length; i++) r &= bv(a, i, "band"); return [r]; });
  reg("bor", (a) => { let r = bv(a, 0, "bor"); for (let i = 1; i < a.length; i++) r |= bv(a, i, "bor"); return [r]; });
  reg("bxor", (a) => { let r = bv(a, 0, "bxor"); for (let i = 1; i < a.length; i++) r ^= bv(a, i, "bxor"); return [r]; });
  reg("lshift", (a) => [bv(a, 0, "lshift") << (bv(a, 1, "lshift") & 31)]);
  reg("rshift", (a) => [(bv(a, 0, "rshift") >>> (bv(a, 1, "rshift") & 31)) | 0]);
  reg("arshift", (a) => [bv(a, 0, "arshift") >> (bv(a, 1, "arshift") & 31)]);
  reg("rol", (a) => { const x = bv(a, 0, "rol"), n = bv(a, 1, "rol") & 31; return [(x << n) | (x >>> (32 - n))]; });
  reg("ror", (a) => { const x = bv(a, 0, "ror"), n = bv(a, 1, "ror") & 31; return [(x >>> n) | (x << (32 - n))]; });
  reg("bswap", (a) => {
    const x = bv(a, 0, "bswap");
    return [((x >>> 24) | ((x >> 8) & 0xff00) | ((x & 0xff00) << 8) | (x << 24)) | 0];
  });
  reg("tohex", (a) => {
    let x = bv(a, 0, "tohex");
    let n = a[1] === undefined ? 8 : bv(a, 1, "tohex");
    let hex = "0123456789abcdef";
    if (n < 0) { n = -n; hex = "0123456789ABCDEF"; }
    if (n > 8) n = 8;
    let s = "";
    for (let i = 0; i < n; i++) { s = hex[x & 15] + s; x >>= 4; }
    return [s];
  });
}
