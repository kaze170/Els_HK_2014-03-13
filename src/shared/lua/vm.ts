/**
 * LuaJIT 2.0 bytecode interpreter.
 *
 * Executes the KOG-compiled scripts directly (no decompilation), with Lua 5.1 / LuaJIT 2.0
 * semantics for metamethods, coercions, comparisons and function environments.
 * Instruction encoding: | B:8 | C:8 | A:8 | OP:8 |, D = (B<<8)|C, jumps biased by 0x8000.
 */
import { BCBIAS_J, Op, OP_NAMES, PROTO_UV_LOCAL, PROTO_VARARG, readBytecode, type Proto } from "./bytecode.ts";
import { luaPow, number2str, str2number } from "./number.ts";
import { debugLine, slotName } from "./debug.ts";
import { FF_C } from "./ffid.ts";
import {
  LuaArgError, LuaRuntimeError, NativeTailCall, OpTypeError,
  LuaClosure, LuaError, LuaNative, LuaTable, LuaUserdata, UpVal,
  luaTypeName, type LuaValue, type NativeFn,
} from "./types.ts";

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);

const PRI: LuaValue[] = [undefined, false, true];

/**
 * How a frame was entered (LuaJIT frame link type), which determines error positions and
 * function names (lj_err_callermsg / lj_debug_funcname):
 *  - LUA:  called by a CALL, CALLM, CALLT, CALLMT or ITERC instruction of the Lua frame below (or inherited by a tail call),
 *  - CONT: metamethod invoked by an instruction of the Lua frame below (continuation frame),
 *  - C:    called from a native (pcall, table.sort comparator, host code, ...).
 */
export const enum Link { LUA, CONT, C }

/** One activation record. The call stack holds Lua and native frames in link order. */
export interface CallInfo {
  fn: LuaClosure | LuaNative;
  /** The Lua closure (null for native frames). */
  closure: LuaClosure | null;
  /** Lua frames: index of the instruction after the one executing (calls) / last executed. */
  pc: number;
  link: Link;
}

export class LuaVM {
  readonly globals: LuaTable = new LuaTable();
  /** Shared metatable for strings (`("x"):len()`), __index = string library. */
  stringMeta: LuaTable | undefined;
  /** Frame chain (Lua and native frames), innermost last. */
  readonly callStack: CallInfo[] = [];
  /** L->env: environment of the thread, used by C frames (getfenv(0) / setfenv(0, t)). */
  threadEnv: LuaTable;
  /** Maximum nested Lua calls before raising "stack overflow" (LuaJIT: ~LUAI_MAXCSTACK). */
  maxDepth = 7000;
  private depth = 0;
  private addrIds = new WeakMap<object, number>();
  private nextAddr = 0x00a10000;

  constructor() {
    this.globals.setStr("_G", this.globals);
    this.threadEnv = this.globals;
  }

  // -------------------------------------------------------------------------
  // Loading

  load(bytes: Uint8Array, chunkname = "?", env: LuaTable = this.globals): LuaClosure {
    const proto = readBytecode(bytes, chunkname);
    if (proto.uv.length !== 0) throw new LuaError(`${chunkname}: main chunk has upvalues`);
    return new LuaClosure(proto, [], env);
  }

  register(name: string, fn: NativeFn, table: LuaTable = this.globals): LuaNative {
    const f = new LuaNative(name, fn);
    table.setStr(name, f);
    return f;
  }

  // -------------------------------------------------------------------------
  // Generic operations (exported for libraries and engine bindings)

  getMetatable(o: LuaValue): LuaTable | undefined {
    if (o instanceof LuaTable) return o.metatable;
    if (o instanceof LuaUserdata) return o.metatable;
    if (typeof o === "string") return this.stringMeta;
    return undefined;
  }

  private metaOf(o: LuaValue, event: string): LuaValue {
    const mt = this.getMetatable(o);
    return mt ? mt.getStr(event) : undefined;
  }

  index(o: LuaValue, k: LuaValue): LuaValue {
    for (let loop = 0; loop < 100; loop++) {
      let h: LuaValue;
      if (o instanceof LuaTable) {
        const v = o.get(k);
        if (v !== undefined) return v;
        const mt = o.metatable;
        if (!mt) return undefined;
        h = mt.getStr("__index");
        if (h === undefined) return undefined;
      } else {
        h = this.metaOf(o, "__index");
        if (h === undefined) {
          throw new OpTypeError("index", luaTypeName(o), loop === 0 ? 0 : -1);
        }
      }
      if (h instanceof LuaClosure || h instanceof LuaNative) return this.call(h, [o, k])[0];
      o = h;
    }
    throw new LuaRuntimeError("loop in gettable");
  }

  setIndex(o: LuaValue, k: LuaValue, v: LuaValue): void {
    for (let loop = 0; loop < 100; loop++) {
      let h: LuaValue;
      if (o instanceof LuaTable) {
        const mt = o.metatable;
        if (!mt || o.get(k) !== undefined || (h = mt.getStr("__newindex")) === undefined) {
          if (k === undefined) throw new LuaRuntimeError("table index is nil");
          o.set(k, v);
          return;
        }
      } else {
        h = this.metaOf(o, "__newindex");
        if (h === undefined) {
          throw new OpTypeError("index", luaTypeName(o), loop === 0 ? 0 : -1);
        }
      }
      if (h instanceof LuaClosure || h instanceof LuaNative) {
        this.call(h, [o, k, v]);
        return;
      }
      o = h;
    }
    throw new LuaRuntimeError("loop in settable");
  }

  toNumber(v: LuaValue): number | undefined {
    if (typeof v === "number") return v;
    if (typeof v === "string") return str2number(v);
    return undefined;
  }

  /**
   * lib_string meta_tostring (used by string.format %s and host code): the __tostring result if it
   * is a string, otherwise the raw conversion of that result.
   */
  tostring(v: LuaValue): string {
    if (typeof v === "string") return v;
    const h = this.metaOf(v, "__tostring");
    if (h !== undefined) {
      const r = this.call(h, [v])[0];
      if (typeof r === "string") return r;
      v = r;
    }
    return this.rawToString(v);
  }

  rawToString(v: LuaValue): string {
    switch (typeof v) {
      case "undefined": return "nil";
      case "boolean": return v ? "true" : "false";
      case "number": return number2str(v);
      case "string": return v;
    }
    const kind = v instanceof LuaTable ? "table"
      : v instanceof LuaNative || v instanceof LuaClosure ? "function"
      : "userdata";
    if (v instanceof LuaNative && v.ffid > FF_C) return `function: builtin#${v.ffid}`;
    return `${kind}: 0x${this.addrOf(v as object).toString(16).padStart(8, "0")}`;
  }

  addrOf(o: object): number {
    let a = this.addrIds.get(o);
    if (a === undefined) {
      a = this.nextAddr;
      this.nextAddr += 0x28;
      this.addrIds.set(o, a);
    }
    return a;
  }

  private arithMeta(a: LuaValue, b: LuaValue, event: string): LuaValue {
    let h = this.metaOf(a, event);
    if (h === undefined) h = this.metaOf(b, event);
    if (h === undefined) {
      // lj_meta_arith: if rb does not coerce, rb is reported, otherwise rc.
      const badA = this.toNumber(a) === undefined;
      throw new OpTypeError("perform arithmetic on", luaTypeName(badA ? a : b), badA ? 0 : 1);
    }
    return this.call(h, [a, b])[0];
  }

  arith(op: number, a: LuaValue, b: LuaValue): LuaValue {
    const x = typeof a === "number" ? a : typeof a === "string" ? str2number(a) : undefined;
    const y = typeof b === "number" ? b : typeof b === "string" ? str2number(b) : undefined;
    if (x !== undefined && y !== undefined) {
      switch (op) {
        case 0: return x + y;
        case 1: return x - y;
        case 2: return x * y;
        case 3: return x / y;
        case 4: return x - Math.floor(x / y) * y;
        case 5: return luaPow(x, y);
      }
    }
    return this.arithMeta(a, b, ARITH_EVENTS[op]);
  }

  unm(a: LuaValue): LuaValue {
    const x = this.toNumber(a);
    if (x !== undefined) return -x;
    const h = this.metaOf(a, "__unm");
    if (h === undefined) throw new OpTypeError("perform arithmetic on", luaTypeName(a), 0);
    return this.call(h, [a, a])[0];
  }

  len(a: LuaValue): LuaValue {
    if (typeof a === "string") return a.length;
    if (a instanceof LuaTable) return a.length(); // LuaJIT 2.0 (no 5.2 compat): no __len for tables
    const h = this.metaOf(a, "__len");
    if (h === undefined) throw new OpTypeError("get length of", luaTypeName(a), 0);
    return this.call(h, [a, undefined])[0];
  }

  rawEquals(a: LuaValue, b: LuaValue): boolean {
    return a === b || (a !== a && false);
  }

  equals(a: LuaValue, b: LuaValue): boolean {
    if (a === b) return true;
    const ta = typeof a;
    if (ta !== "object" || typeof b !== "object") return false;
    if ((a instanceof LuaTable && b instanceof LuaTable) || (a instanceof LuaUserdata && b instanceof LuaUserdata)) {
      const h1 = this.metaOf(a, "__eq");
      if (h1 === undefined) return false;
      const h2 = this.metaOf(b, "__eq");
      if (h1 !== h2) return false;
      return truthy(this.call(h1, [a, b])[0]);
    }
    return false;
  }

  lessThan(a: LuaValue, b: LuaValue): boolean {
    if (typeof a === "number" && typeof b === "number") return a < b;
    if (typeof a === "string" && typeof b === "string") return a < b;
    return this.compareMeta(a, b, "__lt");
  }

  lessEqual(a: LuaValue, b: LuaValue): boolean {
    if (typeof a === "number" && typeof b === "number") return a <= b;
    if (typeof a === "string" && typeof b === "string") return a <= b;
    if (luaTypeName(a) === luaTypeName(b)) {
      const h = this.metaOf(a, "__le") ?? this.metaOf(b, "__le");
      if (h !== undefined && this.metaOf(a, "__le") === this.metaOf(b, "__le")) return truthy(this.call(h, [a, b])[0]);
      // LuaJIT compatibility fallback: a <= b  <=>  not (b < a)
      const l = this.metaOf(a, "__lt");
      if (l !== undefined && l === this.metaOf(b, "__lt")) return !truthy(this.call(l, [b, a])[0]);
    }
    throw this.compareError(a, b);
  }

  private compareMeta(a: LuaValue, b: LuaValue, event: string): boolean {
    if (luaTypeName(a) === luaTypeName(b)) {
      const h = this.metaOf(a, event);
      if (h !== undefined && h === this.metaOf(b, event)) return truthy(this.call(h, [a, b])[0]);
    }
    throw this.compareError(a, b);
  }

  private compareError(a: LuaValue, b: LuaValue): LuaError {
    const t1 = luaTypeName(a), t2 = luaTypeName(b);
    return new LuaRuntimeError(t1 === t2 ? `attempt to compare two ${t1} values` : `attempt to compare ${t1} with ${t2}`);
  }

  concat(vals: LuaValue[]): LuaValue {
    // Fast path: all strings/numbers.
    let ok = true;
    for (const v of vals) if (typeof v !== "string" && typeof v !== "number") { ok = false; break; }
    if (ok) {
      let s = "";
      for (const v of vals) s += typeof v === "number" ? number2str(v) : v;
      return s;
    }
    // Right-associative pairwise evaluation with __concat (lj_meta_cat semantics).
    let acc = vals[vals.length - 1];
    for (let i = vals.length - 2; i >= 0; i--) {
      const a = vals[i];
      if ((typeof a === "string" || typeof a === "number") && (typeof acc === "string" || typeof acc === "number")) {
        acc = (typeof a === "number" ? number2str(a) : a) + (typeof acc === "number" ? number2str(acc) : acc);
        continue;
      }
      let h = this.metaOf(a, "__concat");
      if (h === undefined) h = this.metaOf(acc, "__concat");
      if (h === undefined) {
        // lj_meta_cat: report top-1 (the left operand) unless it is a string/number, else top.
        const leftOk = typeof a === "string" || typeof a === "number";
        throw new OpTypeError("concatenate", luaTypeName(leftOk ? acc : a), leftOk ? i + 1 : i);
      }
      acc = this.call(h, [a, acc])[0];
    }
    return acc;
  }

  // -------------------------------------------------------------------------
  // Calls

  /**
   * Call a function from host/native code or from a VM helper. The link type follows from the
   * innermost frame: a Lua frame means a metamethod invoked by its current instruction (CONT),
   * a native frame means a C -> Lua call (C).
   */
  call(fn: LuaValue, args: LuaValue[]): LuaValue[] {
    const top = this.callStack[this.callStack.length - 1];
    return this.invoke(fn, args, top !== undefined && top.closure !== null ? Link.CONT : Link.C);
  }

  /** Call with an explicit link type; resolves one level of __call (lj_meta_call). */
  private invoke(fn: LuaValue, args: LuaValue[], link: Link): LuaValue[] {
    if (fn instanceof LuaClosure) return this.execute(fn, args, link);
    if (fn instanceof LuaNative) return this.callNative(fn, args, link);
    const h = this.metaOf(fn, "__call");
    if (h instanceof LuaClosure) return this.execute(h, [fn, ...args], link);
    if (h instanceof LuaNative) return this.callNative(h, [fn, ...args], link);
    const e = new OpTypeError("call", luaTypeName(fn), 0);
    if (link !== Link.LUA) {
      // Not raised by a CALL instruction: no slot name; a C caller gives no position either.
      e.operand = -1;
      if (link === Link.C) e.located = true;
    }
    throw e;
  }

  private callNative(fn: LuaNative, args: LuaValue[], link: Link): LuaValue[] {
    for (;;) {
      const ci: CallInfo = { fn, closure: null, pc: 0, link };
      const base = this.callStack.length;
      this.callStack.push(ci);
      let r: LuaValue[] | NativeTailCall | void;
      try {
        r = fn.fn(args);
      } catch (e) {
        this.callStack.length = base + 1;
        if (e instanceof LuaError && !e.located) this.locateNativeError(e);
        throw e;
      } finally {
        this.callStack.length = base;
      }
      if (!(r instanceof NativeTailCall)) return r ?? EMPTY;
      // FFH_TAILCALL: the callee replaces this frame and inherits its link.
      const f = r.fn;
      if (f instanceof LuaNative) { fn = f; args = r.args; continue; }
      return this.invoke(f, r.args, link);
    }
  }

  /**
   * Position/name an error raised inside the native on top of the stack:
   * err_argmsg + lj_err_callermsg for argument and caller errors, err_msgv for runtime errors
   * (the executing frame is a C function, so no position).
   */
  locateNativeError(e: LuaError): void {
    e.located = true;
    if (e instanceof LuaRuntimeError) {
      if (e instanceof OpTypeError) e.operand = -1;
      return;
    }
    if (typeof e.value !== "string") return;
    const idx = this.callStack.length - 1;
    if (e instanceof LuaArgError) {
      const fname = this.funcName(idx);
      let narg = e.narg;
      const msg = fname && fname[0] === "method" && --narg === 0
        ? `calling '${fname[1]}' on bad self (${e.detail})`
        : `bad argument #${narg} to '${fname ? fname[1] : "?"}' (${e.detail})`;
      e.setValue(msg);
    }
    e.setValue(this.callerWhere(idx) + (e.value as string));
  }

  /** lj_err_callermsg position prefix for the frame at `idx` ("" if its caller is not Lua). */
  callerWhere(idx: number): string {
    const ci = this.callStack[idx];
    if (!ci || ci.link === Link.C) return "";
    const caller = this.callStack[idx - 1];
    return caller && caller.closure ? this.where(caller) : "";
  }

  /** lj_debug_funcname for the frame at `idx`: [kind, name] or null ("?"). */
  funcName(idx: number): [string, string] | null {
    const ci = this.callStack[idx];
    const caller = this.callStack[idx - 1];
    if (!ci || !caller || !caller.closure || ci.link === Link.C) return null;
    const pt = caller.closure.proto;
    const pc = caller.pc - 1;
    const ins = pt.bc[pc]!;
    const op = ins & 0xff;
    if (op === Op.CALL || op === Op.CALLM || op === Op.CALLT || op === Op.CALLMT ||
        op === Op.ITERC || op === Op.ITERN) {
      let slot = (ins >>> 8) & 0xff;
      if (op === Op.ITERC) slot -= 3;
      return slotName(pt, pc, slot);
    }
    const mm = MM_OF_OP[op];
    return mm ? ["metamethod", mm] : null;
  }

  /**
   * lj_debug_frame + lj_debug_addloc(msg = ""): position prefix of the frame `level` levels
   * below the innermost (level 0 = innermost), as used by luaL_where / error(msg, level).
   */
  whereLevel(level: number): string {
    const ci = this.callStack[this.callStack.length - 1 - level];
    return ci && level >= 0 && ci.closure ? this.where(ci) : "";
  }

  /** The frame `level` levels below the innermost (lj_debug_frame), or undefined. */
  frameAt(level: number): CallInfo | undefined {
    return level >= 0 ? this.callStack[this.callStack.length - 1 - level] : undefined;
  }

  /** Execute a Lua closure. Tail calls are performed iteratively. */
  private execute(cl: LuaClosure, args: LuaValue[], link: Link): LuaValue[] {
    if (++this.depth > this.maxDepth) {
      this.depth--;
      throw new LuaRuntimeError("stack overflow");
    }
    const ci: CallInfo = { fn: cl, closure: cl, pc: 0, link };
    const base = this.callStack.length;
    this.callStack.push(ci);
    let tail: TailCall | null = null;
    try {
      for (;;) {
        const r = this.run(cl, args, ci);
        if (r instanceof TailCall) {
          if (r.fn instanceof LuaClosure) {
            cl = r.fn;
            args = r.args;
            ci.fn = ci.closure = cl;
            ci.pc = 0;
            continue;
          }
          tail = r;
          break;
        }
        return r;
      }
    } finally {
      this.callStack.length = base;
      this.depth--;
    }
    // Tail call of a non-Lua function: it replaces this frame and inherits its link.
    return this.invoke(tail.fn, tail.args, link);
  }

  private run(cl: LuaClosure, args: LuaValue[], ci: CallInfo): LuaValue[] | TailCall {
    const pt: Proto = cl.proto;
    const bc = pt.bc;
    const kgc = pt.kgc;
    const knum = pt.knum;
    const upvals = cl.upvals;
    const regs: LuaValue[] = new Array(pt.framesize);
    const np = pt.numparams;
    for (let i = 0; i < np; i++) regs[i] = args[i];
    const varargs: LuaValue[] = (pt.flags & PROTO_VARARG) && args.length > np ? args.slice(np) : EMPTY;
    let openUV: UpVal[] | null = null;
    let multres = 0;
    let pc = 1;

    const closeUV = (from: number) => {
      if (!openUV) return;
      let w = 0;
      for (let i = 0; i < openUV.length; i++) {
        const u = openUV[i];
        if (u.idx >= from) u.close();
        else openUV[w++] = u;
      }
      openUV.length = w;
    };

    try {
      for (;;) {
        const ins = bc[pc++];
        const op = ins & 0xff;
        const a = (ins >>> 8) & 0xff;
        switch (op) {
          // ---- Comparisons: followed by a JMP taken when the condition holds.
          case Op.ISLT: case Op.ISGE: case Op.ISLE: case Op.ISGT: {
            const x = regs[a], y = regs[ins >>> 16];
            let c: boolean;
            if (typeof x === "number" && typeof y === "number") {
              c = op === Op.ISLT ? x < y : op === Op.ISGE ? !(x < y) : op === Op.ISLE ? x <= y : !(x <= y);
            } else {
              ci.pc = pc;
              c = op === Op.ISLT ? this.lessThan(x, y) : op === Op.ISGE ? !this.lessThan(x, y)
                : op === Op.ISLE ? this.lessEqual(x, y) : !this.lessEqual(x, y);
            }
            if (c) pc += (bc[pc] >>> 16) - BCBIAS_J + 1; else pc++;
            break;
          }
          case Op.ISEQV: case Op.ISNEV: {
            ci.pc = pc;
            const eq = this.equals(regs[a], regs[ins >>> 16]);
            if (eq === (op === Op.ISEQV)) pc += (bc[pc] >>> 16) - BCBIAS_J + 1; else pc++;
            break;
          }
          case Op.ISEQS: case Op.ISNES: {
            const eq = regs[a] === kgc[ins >>> 16];
            if (eq === (op === Op.ISEQS)) pc += (bc[pc] >>> 16) - BCBIAS_J + 1; else pc++;
            break;
          }
          case Op.ISEQN: case Op.ISNEN: {
            const eq = regs[a] === knum[ins >>> 16];
            if (eq === (op === Op.ISEQN)) pc += (bc[pc] >>> 16) - BCBIAS_J + 1; else pc++;
            break;
          }
          case Op.ISEQP: case Op.ISNEP: {
            const eq = regs[a] === PRI[ins >>> 16];
            if (eq === (op === Op.ISEQP)) pc += (bc[pc] >>> 16) - BCBIAS_J + 1; else pc++;
            break;
          }
          // ---- Unary test and copy.
          case Op.ISTC: {
            const v = regs[ins >>> 16];
            if (v !== undefined && v !== false) { regs[a] = v; pc += (bc[pc] >>> 16) - BCBIAS_J + 1; } else pc++;
            break;
          }
          case Op.ISFC: {
            const v = regs[ins >>> 16];
            if (v === undefined || v === false) { regs[a] = v; pc += (bc[pc] >>> 16) - BCBIAS_J + 1; } else pc++;
            break;
          }
          case Op.IST: {
            const v = regs[ins >>> 16];
            if (v !== undefined && v !== false) pc += (bc[pc] >>> 16) - BCBIAS_J + 1; else pc++;
            break;
          }
          case Op.ISF: {
            const v = regs[ins >>> 16];
            if (v === undefined || v === false) pc += (bc[pc] >>> 16) - BCBIAS_J + 1; else pc++;
            break;
          }
          // ---- Unary ops.
          case Op.MOV: regs[a] = regs[ins >>> 16]; break;
          case Op.NOT: { const v = regs[ins >>> 16]; regs[a] = v === undefined || v === false; break; }
          case Op.UNM: {
            const v = regs[ins >>> 16];
            if (typeof v === "number") regs[a] = -v; else { ci.pc = pc; regs[a] = this.unm(v); }
            break;
          }
          case Op.LEN: {
            const v = regs[ins >>> 16];
            if (typeof v === "string") regs[a] = v.length;
            else if (v instanceof LuaTable) regs[a] = v.length();
            else { ci.pc = pc; regs[a] = this.len(v); }
            break;
          }
          // ---- Binary arithmetic: VN = var op num, NV = num op var, VV = var op var.
          case Op.ADDVN: case Op.SUBVN: case Op.MULVN: case Op.DIVVN: case Op.MODVN: {
            const x = regs[ins >>> 24], y = knum[(ins >>> 16) & 0xff];
            if (typeof x === "number") regs[a] = numArith(op - Op.ADDVN, x, y);
            else { ci.pc = pc; regs[a] = this.arith(op - Op.ADDVN, x, y); }
            break;
          }
          case Op.ADDNV: case Op.SUBNV: case Op.MULNV: case Op.DIVNV: case Op.MODNV: {
            const x = knum[(ins >>> 16) & 0xff], y = regs[ins >>> 24];
            if (typeof y === "number") regs[a] = numArith(op - Op.ADDNV, x, y);
            else { ci.pc = pc; regs[a] = this.arith(op - Op.ADDNV, x, y); }
            break;
          }
          case Op.ADDVV: case Op.SUBVV: case Op.MULVV: case Op.DIVVV: case Op.MODVV: {
            const x = regs[ins >>> 24], y = regs[(ins >>> 16) & 0xff];
            if (typeof x === "number" && typeof y === "number") regs[a] = numArith(op - Op.ADDVV, x, y);
            else { ci.pc = pc; regs[a] = this.arith(op - Op.ADDVV, x, y); }
            break;
          }
          case Op.POW: {
            ci.pc = pc;
            regs[a] = this.arith(5, regs[ins >>> 24], regs[(ins >>> 16) & 0xff]);
            break;
          }
          case Op.CAT: {
            const b = ins >>> 24, c = (ins >>> 16) & 0xff;
            ci.pc = pc;
            regs[a] = this.concat(regs.slice(b, c + 1));
            break;
          }
          // ---- Constants.
          case Op.KSTR: regs[a] = kgc[ins >>> 16] as string; break;
          case Op.KCDATA: throw new LuaError("FFI cdata constants are not supported");
          case Op.KSHORT: regs[a] = ((ins >>> 16) << 16) >> 16; break;
          case Op.KNUM: regs[a] = knum[ins >>> 16]; break;
          case Op.KPRI: regs[a] = PRI[ins >>> 16]; break;
          case Op.KNIL: { const d = ins >>> 16; for (let i = a; i <= d; i++) regs[i] = undefined; break; }
          // ---- Upvalues.
          case Op.UGET: regs[a] = upvals[ins >>> 16].get(); break;
          case Op.USETV: upvals[a].set(regs[ins >>> 16]); break;
          case Op.USETS: upvals[a].set(kgc[ins >>> 16] as string); break;
          case Op.USETN: upvals[a].set(knum[ins >>> 16]); break;
          case Op.USETP: upvals[a].set(PRI[ins >>> 16]); break;
          case Op.UCLO: closeUV(a); pc += (ins >>> 16) - BCBIAS_J; break;
          case Op.FNEW: {
            const child = kgc[ins >>> 16] as Proto;
            const uvs: UpVal[] = new Array(child.uv.length);
            for (let i = 0; i < child.uv.length; i++) {
              const d = child.uv[i];
              if (d & PROTO_UV_LOCAL) {
                const slot = d & 0xff;
                if (!openUV) openUV = [];
                let u: UpVal | undefined;
                for (const o of openUV) if (o.idx === slot) { u = o; break; }
                if (!u) { u = new UpVal(regs, slot); openUV.push(u); }
                uvs[i] = u;
              } else {
                uvs[i] = upvals[d];
              }
            }
            regs[a] = new LuaClosure(child, uvs, cl.env);
            break;
          }
          // ---- Tables.
          case Op.TNEW: {
            const d = ins >>> 16;
            let asize = d & 0x7ff;
            if (asize === 0x7ff) asize = 0x801;
            regs[a] = new LuaTable(asize, d >>> 11);
            break;
          }
          case Op.TDUP: regs[a] = (kgc[ins >>> 16] as LuaTable).clone(); break;
          case Op.GGET: {
            const env = cl.env;
            const k = kgc[ins >>> 16] as string;
            const v = env.getStr(k);
            if (v !== undefined || !env.metatable) regs[a] = v;
            else { ci.pc = pc; regs[a] = this.index(env, k); }
            break;
          }
          case Op.GSET: {
            const env = cl.env;
            const k = kgc[ins >>> 16] as string;
            if (!env.metatable) env.setStr(k, regs[a]);
            else { ci.pc = pc; this.setIndex(env, k, regs[a]); }
            break;
          }
          case Op.TGETV: {
            const t = regs[ins >>> 24], k = regs[(ins >>> 16) & 0xff];
            if (t instanceof LuaTable) {
              const v = t.get(k);
              if (v !== undefined || !t.metatable) { regs[a] = v; break; }
            }
            ci.pc = pc;
            regs[a] = this.index(t, k);
            break;
          }
          case Op.TGETS: {
            const t = regs[ins >>> 24], k = kgc[(ins >>> 16) & 0xff] as string;
            if (t instanceof LuaTable) {
              const v = t.getStr(k);
              if (v !== undefined || !t.metatable) { regs[a] = v; break; }
            }
            ci.pc = pc;
            regs[a] = this.index(t, k);
            break;
          }
          case Op.TGETB: {
            const t = regs[ins >>> 24], k = (ins >>> 16) & 0xff;
            if (t instanceof LuaTable) {
              const v = t.getInt(k);
              if (v !== undefined || !t.metatable) { regs[a] = v; break; }
            }
            ci.pc = pc;
            regs[a] = this.index(t, k);
            break;
          }
          case Op.TSETV: {
            const t = regs[ins >>> 24], k = regs[(ins >>> 16) & 0xff];
            if (t instanceof LuaTable && !t.metatable) {
              if (k === undefined) throw new LuaRuntimeError("table index is nil");
              t.set(k, regs[a]);
            } else { ci.pc = pc; this.setIndex(t, k, regs[a]); }
            break;
          }
          case Op.TSETS: {
            const t = regs[ins >>> 24], k = kgc[(ins >>> 16) & 0xff] as string;
            if (t instanceof LuaTable && !t.metatable) t.setStr(k, regs[a]);
            else { ci.pc = pc; this.setIndex(t, k, regs[a]); }
            break;
          }
          case Op.TSETB: {
            const t = regs[ins >>> 24], k = (ins >>> 16) & 0xff;
            if (t instanceof LuaTable && !t.metatable) t.setInt(k, regs[a]);
            else { ci.pc = pc; this.setIndex(t, k, regs[a]); }
            break;
          }
          case Op.TSETM: {
            const t = regs[a - 1] as LuaTable;
            f64[0] = knum[ins >>> 16];
            const start = u32[0] | 0;
            for (let i = 0; i < multres; i++) t.setInt(start + i, regs[a + i]);
            break;
          }
          // ---- Calls and vararg handling.
          case Op.CALLM: case Op.CALL: {
            const b = ins >>> 24, c = (ins >>> 16) & 0xff;
            const nargs = op === Op.CALL ? c - 1 : c + multres;
            const fn = regs[a];
            const callArgs: LuaValue[] = new Array(nargs);
            for (let i = 0; i < nargs; i++) callArgs[i] = regs[a + 1 + i];
            ci.pc = pc;
            const res = fn instanceof LuaClosure ? this.execute(fn, callArgs, Link.LUA)
              : fn instanceof LuaNative ? this.callNative(fn, callArgs, Link.LUA)
              : this.invoke(fn, callArgs, Link.LUA);
            if (b === 0) {
              multres = res.length;
              for (let i = 0; i < multres; i++) regs[a + i] = res[i];
            } else {
              for (let i = 0; i < b - 1; i++) regs[a + i] = res[i];
            }
            break;
          }
          case Op.CALLMT: case Op.CALLT: {
            const d = ins >>> 16;
            const nargs = op === Op.CALLT ? d - 1 : d + multres;
            const callArgs: LuaValue[] = new Array(nargs);
            for (let i = 0; i < nargs; i++) callArgs[i] = regs[a + 1 + i];
            closeUV(0);
            const fn = regs[a];
            ci.pc = pc;
            if (!(fn instanceof LuaClosure || fn instanceof LuaNative)) {
              // lj_meta_call: resolve __call in place (errors name the CALLT slot in this frame).
              const h = this.metaOf(fn, "__call");
              if (!(h instanceof LuaClosure || h instanceof LuaNative)) throw new OpTypeError("call", luaTypeName(fn), 0);
              return new TailCall(h, [fn, ...callArgs]);
            }
            return new TailCall(fn, callArgs);
          }
          case Op.ITERC: case Op.ITERN: {
            const b = ins >>> 24;
            regs[a] = regs[a - 3];
            regs[a + 1] = regs[a - 2];
            regs[a + 2] = regs[a - 1];
            ci.pc = pc;
            const fn = regs[a];
            const res = this.invoke(fn, [regs[a + 1], regs[a + 2]], Link.LUA);
            if (b === 0) {
              multres = res.length;
              for (let i = 0; i < multres; i++) regs[a + i] = res[i];
            } else {
              for (let i = 0; i < b - 1; i++) regs[a + i] = res[i];
            }
            break;
          }
          case Op.ISNEXT: pc += (ins >>> 16) - BCBIAS_J; break;
          case Op.VARG: {
            const b = ins >>> 24;
            if (b === 0) {
              multres = varargs.length;
              for (let i = 0; i < multres; i++) regs[a + i] = varargs[i];
            } else {
              for (let i = 0; i < b - 1; i++) regs[a + i] = varargs[i];
            }
            break;
          }
          // ---- Returns.
          case Op.RETM: {
            const n = (ins >>> 16) + multres;
            closeUV(0);
            const out: LuaValue[] = new Array(n);
            for (let i = 0; i < n; i++) out[i] = regs[a + i];
            return out;
          }
          case Op.RET: {
            const n = (ins >>> 16) - 1;
            closeUV(0);
            const out: LuaValue[] = new Array(n);
            for (let i = 0; i < n; i++) out[i] = regs[a + i];
            return out;
          }
          case Op.RET0: closeUV(0); return EMPTY;
          case Op.RET1: closeUV(0); return [regs[a]];
          // ---- Loops and branches.
          case Op.FORI: case Op.JFORI: {
            let idx = regs[a], stop = regs[a + 1], step = regs[a + 2];
            if (typeof idx !== "number" || typeof stop !== "number" || typeof step !== "number") {
              ci.pc = pc;
              idx = this.forCoerce(idx, "'for' initial value must be a number");
              stop = this.forCoerce(stop, "'for' limit must be a number");
              step = this.forCoerce(step, "'for' step must be a number");
              regs[a] = idx; regs[a + 1] = stop; regs[a + 2] = step;
            }
            const neg = step < 0 || Object.is(step, -0);
            if (neg ? idx >= stop : idx <= stop) regs[a + 3] = idx;
            else pc += (ins >>> 16) - BCBIAS_J;
            break;
          }
          case Op.FORL: case Op.IFORL: case Op.JFORL: {
            const step = regs[a + 2] as number;
            const idx = (regs[a] as number) + step;
            regs[a] = idx;
            const stop = regs[a + 1] as number;
            const neg = step < 0 || Object.is(step, -0);
            if (neg ? idx >= stop : idx <= stop) {
              regs[a + 3] = idx;
              pc += (ins >>> 16) - BCBIAS_J;
            }
            break;
          }
          case Op.ITERL: case Op.IITERL: case Op.JITERL: {
            const v = regs[a];
            if (v !== undefined) {
              regs[a - 1] = v;
              pc += (ins >>> 16) - BCBIAS_J;
            }
            break;
          }
          case Op.LOOP: case Op.ILOOP: case Op.JLOOP: break;
          case Op.JMP: pc += (ins >>> 16) - BCBIAS_J; break;
          case Op.FUNCF: case Op.IFUNCF: case Op.JFUNCF:
          case Op.FUNCV: case Op.IFUNCV: case Op.JFUNCV: break;
          default:
            throw new LuaError(`bad opcode ${OP_NAMES[op] ?? op}`);
        }
      }
    } catch (e) {
      ci.pc = pc;
      if (e instanceof LuaError) {
        if (!e.located) {
          // Runtime errors and errors raised by library functions get the location of the
          // innermost Lua frame. Stripped dumps have no line info, so LuaJIT prints line 0.
          e.located = true;
          if (e instanceof OpTypeError && e.operand >= 0) {
            // lj_err_optype: name the operand via lj_debug_slotname when it lives in a slot.
            const slot = opTypeSlot(bc[pc - 1]!, e.operand);
            const named = slot >= 0 ? slotName(pt, pc - 1, slot) : null;
            if (named) e.setValue(`attempt to ${e.opname} ${named[0]} '${named[1]}' (a ${e.tname} value)`);
          }
          if (typeof e.value === "string") e.setValue(`${this.where(ci)}${e.value}`);
        }
        throw e;
      }
      if (e instanceof RangeError) throw new LuaError(`${this.where(ci)}stack overflow`, true);
      throw e;
    }
  }

  /** lj_debug_addloc prefix "<shortsrc>:<line>: " for a frame (line is 0 for stripped bytecode). */
  where(ci: CallInfo): string {
    const pt = ci.closure!.proto;
    return `${shortSrc(pt.chunkname)}:${debugLine(pt, ci.pc - 1)}: `;
  }

  private forCoerce(v: LuaValue, what: string): number {
    const n = this.toNumber(v);
    if (n === undefined) throw new LuaRuntimeError(what);
    return n;
  }

  /** Short description of the current Lua call stack. */
  traceback(): string {
    return this.callStack
      .slice()
      .reverse()
      .map((c) => (c.closure ? `\t${shortSrc(c.closure.proto.chunkname)}:${debugLine(c.closure.proto, c.pc - 1)}` : `\t[C]: ${(c.fn as LuaNative).name}`))
      .join("\n");
  }
}

/** lj_debug_shortname: "@file" -> file, "=name" -> name, otherwise [string "..."]. */
export function shortSrc(chunkname: string): string {
  const IDSIZE = 60;
  if (chunkname.startsWith("=")) return chunkname.slice(1, IDSIZE);
  if (chunkname.startsWith("@")) {
    const s = chunkname.slice(1);
    return s.length <= IDSIZE - 1 ? s : "..." + s.slice(s.length - (IDSIZE - 4));
  }
  let line = chunkname.split(/[\r\n]/)[0];
  const max = IDSIZE - 15;
  if (line.length > max || line.length !== chunkname.length) line = line.slice(0, max) + "...";
  return `[string "${line}"]`;
}

/**
 * Stack slot of the failing operand of instruction `ins` (o - L->base in lj_err_optype), or -1 if
 * the operand is not a slot of the current frame (constants, env table, __index chain objects).
 */
function opTypeSlot(ins: number, operand: number): number {
  const op = ins & 0xff, a = (ins >>> 8) & 0xff, b = ins >>> 24, c = (ins >>> 16) & 0xff, d = ins >>> 16;
  switch (op) {
    case Op.TGETV: case Op.TGETS: case Op.TGETB: case Op.TSETV: case Op.TSETS: case Op.TSETB:
      return operand === 0 ? b : -1;
    case Op.ADDVN: case Op.SUBVN: case Op.MULVN: case Op.DIVVN: case Op.MODVN:
      return operand === 0 ? b : -1;
    case Op.ADDNV: case Op.SUBNV: case Op.MULNV: case Op.DIVNV: case Op.MODNV:
      return operand === 1 ? b : -1;
    case Op.ADDVV: case Op.SUBVV: case Op.MULVV: case Op.DIVVV: case Op.MODVV: case Op.POW:
      return operand === 0 ? b : c;
    case Op.UNM: case Op.LEN:
      return operand === 0 ? d : -1;
    case Op.CAT:
      return b + operand;
    case Op.CALL: case Op.CALLM: case Op.CALLT: case Op.CALLMT: case Op.ITERC: case Op.ITERN:
      return operand === 0 ? a : -1;
  }
  return -1;
}

/** bcmode_mm(): metamethod name for instructions that can invoke one through a continuation. */
const MM_OF_OP: (string | undefined)[] = [];
for (const op of [Op.ISLT, Op.ISGE]) MM_OF_OP[op] = "__lt";
for (const op of [Op.ISLE, Op.ISGT]) MM_OF_OP[op] = "__le";
for (const op of [Op.ISEQV, Op.ISNEV, Op.ISEQS, Op.ISNES, Op.ISEQN, Op.ISNEN, Op.ISEQP, Op.ISNEP]) MM_OF_OP[op] = "__eq";
MM_OF_OP[Op.UNM] = "__unm";
MM_OF_OP[Op.LEN] = "__len";
for (const [base, ops] of [[Op.ADDVN, 0], [Op.ADDNV, 0], [Op.ADDVV, 0]] as const) {
  void ops;
  ["__add", "__sub", "__mul", "__div", "__mod"].forEach((n, i) => (MM_OF_OP[base + i] = n));
}
MM_OF_OP[Op.POW] = "__pow";
MM_OF_OP[Op.CAT] = "__concat";
for (const op of [Op.GGET, Op.TGETV, Op.TGETS, Op.TGETB]) MM_OF_OP[op] = "__index";
for (const op of [Op.GSET, Op.TSETV, Op.TSETS, Op.TSETB]) MM_OF_OP[op] = "__newindex";

class TailCall {
  constructor(readonly fn: LuaValue, readonly args: LuaValue[]) {}
}

const EMPTY: LuaValue[] = [];
const ARITH_EVENTS = ["__add", "__sub", "__mul", "__div", "__mod", "__pow"];

function numArith(op: number, x: number, y: number): number {
  switch (op) {
    case 0: return x + y;
    case 1: return x - y;
    case 2: return x * y;
    case 3: return x / y;
    default: return x - Math.floor(x / y) * y;
  }
}

export function truthy(v: LuaValue): boolean {
  return v !== undefined && v !== false;
}
