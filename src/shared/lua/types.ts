/**
 * Core value model for the LuaJIT 2.0 bytecode VM.
 *
 * Representation (chosen for speed and exact Lua 5.1 semantics):
 *   nil      -> undefined
 *   boolean  -> boolean
 *   number   -> number (IEEE double, like LuaJIT without DUALNUM)
 *   string   -> JS string where every char code is one *byte* (0..255).
 *               Script strings are UTF-8 bytes; use utf8Decode/utf8Encode at engine boundaries.
 *   table    -> LuaTable
 *   function -> LuaClosure | LuaNative
 *   userdata -> LuaUserdata (engine objects)
 */
import type { Proto } from "./bytecode.ts";

export type LuaValue = undefined | boolean | number | string | LuaTable | LuaClosure | LuaNative | LuaUserdata;

/** Native function: receives the argument list, returns results (array) or nothing. */
/**
 * A native returns its results, or a NativeTailCall to replace its own frame with a call
 * (FFH_TAILCALL, e.g. tostring with __tostring).
 */
export type NativeFn = (args: LuaValue[]) => LuaValue[] | NativeTailCall | void;

export class NativeTailCall {
  constructor(readonly fn: LuaValue, readonly args: LuaValue[]) {}
}

export class LuaNative {
  /** Fast-function id (FF_C = 1 for ordinary C functions). */
  ffid = 1;
  constructor(public readonly name: string, public readonly fn: NativeFn) {}
}

export class UpVal {
  /** While open, the value lives in `regs[idx]`; once closed, in `value`. */
  regs: LuaValue[] | null;
  idx: number;
  value: LuaValue = undefined;
  constructor(regs: LuaValue[], idx: number) {
    this.regs = regs;
    this.idx = idx;
  }
  get(): LuaValue {
    return this.regs ? this.regs[this.idx] : this.value;
  }
  set(v: LuaValue): void {
    if (this.regs) this.regs[this.idx] = v;
    else this.value = v;
  }
  close(): void {
    if (this.regs) {
      this.value = this.regs[this.idx];
      this.regs = null;
    }
  }
}

export class LuaClosure {
  constructor(
    public readonly proto: Proto,
    public readonly upvals: UpVal[],
    /** Function environment (LuaJIT 5.1 semantics: getfenv/setfenv). */
    public env: LuaTable,
  ) {}
}

export class LuaUserdata {
  metatable: LuaTable | undefined;
  constructor(public readonly data: unknown, metatable?: LuaTable) {
    this.metatable = metatable;
  }
}

export class LuaError extends Error {
  /** True once a "chunk:line: " position prefix has been considered (lj_debug_addloc). */
  located: boolean;
  constructor(public value: LuaValue, located = false, public luaTraceback?: string) {
    super(typeof value === "string" ? value : `(error object is a ${luaTypeName(value)} value)`);
    this.located = located;
  }
  setValue(v: LuaValue): void {
    this.value = v;
    this.message = typeof v === "string" ? v : `(error object is a ${luaTypeName(v)} value)`;
  }
}

/**
 * Error raised through err_msgv (lj_err_msg / lj_err_optype / lj_err_comp): it is located only
 * when the frame executing at the time is a Lua function (no position when raised inside a C
 * function). Errors thrown by natives without this class behave like lj_err_caller*: they get
 * the position of the native's Lua caller.
 */
export class LuaRuntimeError extends LuaError {}

/** lj_err_arg*: formatted by the native frame with the call-site function name (err_argmsg). */
export class LuaArgError extends LuaError {
  constructor(readonly narg: number, readonly detail: string) {
    super(`bad argument #${narg} to '?' (${detail})`);
  }
}

/**
 * Operand type error raised by a VM helper (lj_err_optype). `operand` identifies which operand of
 * the current instruction failed so the interpreter can name it via lj_debug_slotname; -1 means
 * the value does not live in a stack slot of the erroring frame (no name, BADOPRV form).
 */
export class OpTypeError extends LuaRuntimeError {
  constructor(readonly opname: string, readonly tname: string, public operand: number) {
    super(`attempt to ${opname} a ${tname} value`);
  }
}

export function luaTypeName(v: LuaValue): string {
  switch (typeof v) {
    case "undefined": return "nil";
    case "boolean": return "boolean";
    case "number": return "number";
    case "string": return "string";
  }
  if (v instanceof LuaTable) return "table";
  if (v instanceof LuaClosure || v instanceof LuaNative) return "function";
  return "userdata";
}

// ---------------------------------------------------------------------------
// LuaJIT 2.0 hashing (lj_str.c / lj_tab.h, x86 variant)

function rol(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function u32le(s: string, i: number): number {
  return ((s.charCodeAt(i) & 0xff) | ((s.charCodeAt(i + 1) & 0xff) << 8) |
    ((s.charCodeAt(i + 2) & 0xff) << 16) | ((s.charCodeAt(i + 3) & 0xff) << 24)) >>> 0;
}

/** lj_str_new() string hash over the byte string (lookup3-derived sparse hash). */
export function strHash(s: string): number {
  const len = s.length;
  let a: number, b: number, h = len >>> 0;
  if (len >= 4) {
    a = u32le(s, 0);
    h = (h ^ u32le(s, len - 4)) >>> 0;
    b = u32le(s, (len >> 1) - 2);
    h = (h ^ b) >>> 0; h = (h - rol(b, 14)) >>> 0;
    b = (b + u32le(s, (len >> 2) - 1)) >>> 0;
  } else if (len > 0) {
    a = s.charCodeAt(0) & 0xff;
    h = (h ^ (s.charCodeAt(len - 1) & 0xff)) >>> 0;
    b = s.charCodeAt(len >> 1) & 0xff;
    h = (h ^ b) >>> 0; h = (h - rol(b, 14)) >>> 0;
  } else {
    return 0; // g->strempty
  }
  a = (a ^ h) >>> 0; a = (a - rol(h, 11)) >>> 0;
  b = (b ^ a) >>> 0; b = (b - rol(a, 25)) >>> 0;
  h = (h ^ b) >>> 0; h = (h - rol(b, 16)) >>> 0;
  return h;
}

/** hashrot() — x86/x64 variant. */
function hashrot(lo: number, hi: number): number {
  lo = (lo ^ hi) >>> 0; hi = rol(hi, 14);
  lo = (lo - hi) >>> 0; hi = rol(hi, 5);
  hi = (hi ^ lo) >>> 0; hi = (hi - rol(lo, 13)) >>> 0;
  return hi;
}

const hf64 = new Float64Array(1);
const hu32 = new Uint32Array(hf64.buffer);
function numHash(n: number): number {
  hf64[0] = n;
  return hashrot(hu32[0], (hu32[1] << 1) >>> 0);
}

const HASH_BIAS = (-0x04c11db7) >>> 0;
const gcAddr = new WeakMap<object, number>();
let nextGcAddr = 0x01000000;
/** Synthetic, deterministic 32-bit "address" for GC objects used as table keys. */
export function gcAddress(o: object): number {
  let a = gcAddr.get(o);
  if (a === undefined) {
    a = nextGcAddr;
    nextGcAddr = (nextGcAddr + 0x40) >>> 0;
    gcAddr.set(o, a);
  }
  return a;
}

function keyHash(k: LuaValue): number {
  switch (typeof k) {
    case "string": return strHash(k);
    case "number": return numHash(k);
    case "boolean": return k ? 1 : 0;
  }
  const p = gcAddress(k as object);
  return hashrot(p, (p + HASH_BIAS) >>> 0);
}

export function hsize2hbits(s: number): number {
  if (s === 0) return 0;
  if (s === 1) return 1;
  return 1 + (31 - Math.clz32(s - 1));
}

const LJ_MAX_ABITS = 28;
const LJ_MAX_ASIZE = (1 << (LJ_MAX_ABITS - 1)) + 1;

/** lj_num2int on MSVC x86: round-to-nearest-even via the 2^52+2^51 trick. */
const tf64 = new Float64Array(1);
const tu32 = new Uint32Array(tf64.buffer);
function num2int(n: number): number {
  tf64[0] = n + 6755399441055744.0;
  return tu32[0] | 0;
}

/**
 * Exact emulation of the LuaJIT 2.0 GCtab: an array part with slots [0, asize) and a hash part of
 * 2^hbits nodes using Brent's variation with a descending free pointer (lj_tab_newkey) and
 * Lua 5.1-style rehash sizing (countarray/counthash/bestasize).
 *
 * This reproduces LuaJIT's `#` border results and `next`/`pairs` traversal order for string,
 * number and boolean keys bit-for-bit. (Object keys hash synthetic addresses.)
 */
export class LuaTable {
  /** Array part, slots 0..asize-1 (arr.length === asize). */
  arr: LuaValue[];
  hmask = 0;
  private nkey: LuaValue[] | null = null;
  private nval: LuaValue[] | null = null;
  /** Node chain links, -1 = none. */
  private nnext: Int32Array | null = null;
  private freetop = 0;
  metatable: LuaTable | undefined = undefined;

  constructor(asize = 0, hbits = 0) {
    this.arr = asize > 0 ? new Array(asize).fill(undefined) : [];
    if (hbits) this.newHPart(hbits);
  }

  get asize(): number {
    return this.arr.length;
  }

  private newHPart(hbits: number): void {
    const hsize = 1 << hbits;
    this.hmask = hsize - 1;
    this.nkey = new Array(hsize).fill(undefined);
    this.nval = new Array(hsize).fill(undefined);
    this.nnext = new Int32Array(hsize).fill(-1);
    this.freetop = hsize;
  }

  /** Number of live entries in the hash part. */
  get hashSize(): number {
    let n = 0;
    if (this.nval) for (const v of this.nval) if (v !== undefined) n++;
    return n;
  }

  // -- lookup -------------------------------------------------------------

  private findNode(k: LuaValue, h: number): number {
    if (this.hmask === 0) return -1;
    const keys = this.nkey!, nx = this.nnext!;
    let n = h & this.hmask;
    do {
      if (keys[n] === k) return n;
      n = nx[n];
    } while (n >= 0);
    return -1;
  }

  get(key: LuaValue): LuaValue {
    switch (typeof key) {
      case "string": return this.getStr(key);
      case "number": {
        const k = num2int(key);
        if (key === k) return this.getInt(k);
        if (key !== key) return undefined;
        const n = this.findNode(key, numHash(key));
        return n < 0 ? undefined : this.nval![n];
      }
      case "undefined": return undefined;
    }
    const n = this.findNode(key, keyHash(key));
    return n < 0 ? undefined : this.nval![n];
  }

  getStr(key: string): LuaValue {
    if (this.hmask === 0) return undefined;
    const keys = this.nkey!, nx = this.nnext!;
    let n = strHash(key) & this.hmask;
    do {
      if (keys[n] === key) return this.nval![n];
      n = nx[n];
    } while (n >= 0);
    return undefined;
  }

  /** lj_tab_getint: integer key (already an int32). */
  getInt(k: number): LuaValue {
    if (k >= 0 && k < this.arr.length) return this.arr[k];
    if (this.hmask === 0) return undefined;
    const n = this.findNode(k === 0 ? 0 : k, numHash(k));
    return n < 0 ? undefined : this.nval![n];
  }

  // -- store --------------------------------------------------------------

  set(key: LuaValue, value: LuaValue): void {
    switch (typeof key) {
      case "string": this.setStr(key, value); return;
      case "number": {
        const k = num2int(key);
        if (key === k) { this.setInt(k, value); return; }
        if (key !== key) throw new LuaRuntimeError("table index is NaN");
        break;
      }
      case "undefined": throw new LuaRuntimeError("table index is nil");
    }
    const h = keyHash(key);
    let n = this.findNode(key, h);
    if (n < 0) n = this.newKey(key, h);
    this.storeAt(n, value);
  }

  setStr(key: string, value: LuaValue): void {
    const h = strHash(key);
    let n = this.findNode(key, h);
    if (n < 0) n = this.newKey(key, h);
    this.storeAt(n, value);
  }

  /** lj_tab_setint. */
  setInt(k: number, value: LuaValue): void {
    if (k >= 0 && k < this.arr.length) { this.arr[k] = value; return; }
    const key = k === 0 ? 0 : k;
    const h = numHash(key);
    let n = this.findNode(key, h);
    if (n < 0) n = this.newKey(key, h);
    this.storeAt(n, value);
  }

  /** lj_tab_newkey: insert a key (value nil) and return its node index. */
  private newKey(key: LuaValue, h: number): number {
    if (this.hmask !== 0) {
      const keys = this.nkey!, vals = this.nval!, nx = this.nnext!;
      let n = h & this.hmask;
      if (vals[n] !== undefined) {
        let free = this.freetop;
        do {
          if (free === 0) return this.rehashAndInsert(key);
        } while (keys[--free] !== undefined);
        this.freetop = free;
        const collide0 = keyHash(keys[n]) & this.hmask;
        if (collide0 !== n) {
          // Colliding node is not in its main position: move it to the free node.
          let collide = collide0;
          while (nx[collide] !== n) collide = nx[collide];
          nx[collide] = free;
          vals[free] = vals[n];
          keys[free] = keys[n];
          nx[free] = nx[n];
          nx[n] = -1;
          vals[n] = undefined;
          // Rechain pseudo-resurrected string keys with colliding hashes.
          let fn = free;
          while (nx[fn] >= 0) {
            const nn = nx[fn];
            const nk = keys[nn];
            if (typeof nk === "string" && vals[nn] !== undefined && (strHash(nk) & this.hmask) === n) {
              nx[fn] = nx[nn];
              nx[nn] = nx[n];
              nx[n] = nn;
            } else {
              fn = nn;
            }
          }
        } else {
          nx[free] = nx[n];
          nx[n] = free;
          n = free;
        }
      }
      keys[n] = key;
      return n;
    }
    return this.rehashAndInsert(key);
  }

  private rehashAndInsert(key: LuaValue): number {
    this.rehash(key);
    // Retry insertion (lj_tab_set): may now land in the array part.
    if (typeof key === "number") {
      const k = num2int(key);
      if (key === k && k >= 0 && k < this.arr.length) return -2 - k; // signal array slot
    }
    const h = keyHash(key);
    const n = this.findNode(key, h);
    return n >= 0 ? n : this.newKey(key, h);
  }

  // -- rehash -------------------------------------------------------------

  private rehash(ek: LuaValue): void {
    const bins = new Uint32Array(LJ_MAX_ABITS);
    let asize = this.countArray(bins);
    let total = 1 + asize;
    // counthash
    let na = 0;
    if (this.hmask !== 0) {
      const keys = this.nkey!, vals = this.nval!;
      for (let i = 0; i <= this.hmask; i++) {
        if (vals[i] !== undefined) {
          na += countInt(keys[i], bins);
          total++;
        }
      }
    }
    asize += na;
    asize += countInt(ek, bins);
    // bestasize
    let sum = 0, nna = 0, sz = 0;
    const nn = asize;
    for (let b = 0; 2 * nn > (1 << b) && sum !== nn; b++) {
      if (bins[b] > 0 && 2 * (sum += bins[b]) > (1 << b)) {
        sz = (2 << b) + 1;
        nna = sum;
      }
    }
    total -= nna;
    this.resize(sz, hsize2hbits(total));
  }

  private countArray(bins: Uint32Array): number {
    const asz = this.arr.length;
    if (asz === 0) return 0;
    let na = 0, i = 0;
    for (let b = 0; b < LJ_MAX_ABITS; b++) {
      let top = 2 << b;
      if (top >= asz) {
        top = asz - 1;
        if (i > top) break;
      }
      let n = 0;
      for (; i <= top; i++) if (this.arr[i] !== undefined) n++;
      bins[b] += n;
      na += n;
    }
    return na;
  }

  private resize(asize: number, hbits: number): void {
    const oldArr = this.arr;
    const oldasize = oldArr.length;
    const oldhmask = this.hmask;
    const oldKeys = this.nkey, oldVals = this.nval;
    if (asize > oldasize) {
      const a = oldArr.slice();
      for (let i = oldasize; i < asize; i++) a.push(undefined);
      this.arr = a;
    }
    if (hbits) this.newHPart(hbits);
    else {
      this.hmask = 0;
      this.nkey = this.nval = null;
      this.nnext = null;
      this.freetop = 0;
    }
    if (asize < oldasize) {
      const old = this.arr;
      this.arr = old.slice(0, asize);
      for (let i = asize; i < oldasize; i++) {
        if (old[i] !== undefined) {
          const h = numHash(i);
          let n = this.findNode(i, h);
          if (n < 0) n = this.newKey(i, h);
          this.storeAt(n, old[i]);
        }
      }
    }
    if (oldhmask > 0) {
      for (let i = 0; i <= oldhmask; i++) {
        if (oldVals![i] !== undefined) this.set(oldKeys![i], oldVals![i]);
      }
    }
  }

  private storeAt(n: number, v: LuaValue): void {
    if (n <= -2) this.arr[-2 - n] = v;
    else this.nval![n] = v;
  }

  // -- length & traversal ---------------------------------------------------

  /** lj_tab_len. */
  length(): number {
    const a = this.arr;
    let j = a.length;
    if (j > 1 && a[j - 1] === undefined) {
      let i = 1;
      while (j - i > 1) {
        const m = (i + j) >>> 1;
        if (a[m - 1] === undefined) j = m;
        else i = m;
      }
      return i - 1;
    }
    if (j) j--;
    if (this.hmask <= 0) return j;
    // unbound_search
    let i = j;
    j++;
    while (this.getInt(j) !== undefined) {
      i = j;
      j *= 2;
      if (j > 0x7fffffff - 2) {
        i = 1;
        while (this.getInt(i) !== undefined) i++;
        return i - 1;
      }
    }
    while (j - i > 1) {
      const m = Math.floor((i + j) / 2);
      if (this.getInt(m) !== undefined) i = m;
      else j = m;
    }
    return i;
  }

  private keyIndex(key: LuaValue): number {
    if (key === undefined) return -1;
    if (typeof key === "number") {
      const k = num2int(key);
      if (k >= 0 && k < this.arr.length && key === k) return k;
    }
    const n = this.findNode(typeof key === "number" && key === 0 ? 0 : key, keyHash(key));
    if (n >= 0) return this.arr.length + n;
    throw new LuaRuntimeError("invalid key to 'next'");
  }

  /** lj_tab_next: entry after `key` (array slots first, then hash nodes), or undefined. */
  next(key: LuaValue): [LuaValue, LuaValue] | undefined {
    let i = this.keyIndex(key);
    const a = this.arr;
    for (i++; i < a.length; i++) if (a[i] !== undefined) return [i, a[i]];
    if (this.hmask !== 0) {
      const keys = this.nkey!, vals = this.nval!;
      for (i -= a.length; i <= this.hmask; i++) if (vals[i] !== undefined) return [keys[i], vals[i]];
    }
    return undefined;
  }

  /** Iterate all live entries in `next` order — engine-side convenience. */
  *entries(): IterableIterator<[LuaValue, LuaValue]> {
    const a = this.arr;
    for (let i = 0; i < a.length; i++) if (a[i] !== undefined) yield [i, a[i]];
    if (this.hmask !== 0) {
      const keys = this.nkey!, vals = this.nval!;
      for (let i = 0; i <= this.hmask; i++) if (vals[i] !== undefined) yield [keys[i], vals[i]];
    }
  }

  /** lj_tab_dup: exact layout copy (TDUP of template constants). */
  clone(): LuaTable {
    const t = new LuaTable();
    t.arr = this.arr.slice();
    if (this.hmask !== 0) {
      t.hmask = this.hmask;
      t.nkey = this.nkey!.slice();
      t.nval = this.nval!.slice();
      t.nnext = this.nnext!.slice();
      t.freetop = this.freetop;
    }
    return t;
  }
}

function countInt(key: LuaValue, bins: Uint32Array): number {
  if (typeof key === "number") {
    const k = num2int(key);
    if (k >>> 0 < LJ_MAX_ASIZE && key === k) {
      bins[k > 2 ? 31 - Math.clz32(k - 1) : 0]++;
      return 1;
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Byte-string helpers (Lua strings are byte arrays packed in JS strings).

const utf8dec = new TextDecoder("utf-8");
const utf8enc = new TextEncoder();

export function bytesToLuaString(bytes: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return s;
}

export function luaStringToBytes(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

/** Lua byte string (UTF-8) -> JS (UTF-16) string. */
export function utf8Decode(s: string): string {
  // Fast path for pure ASCII.
  let ascii = true;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) { ascii = false; break; }
  return ascii ? s : utf8dec.decode(luaStringToBytes(s));
}

/** JS (UTF-16) string -> Lua byte string (UTF-8). */
export function utf8Encode(s: string): string {
  let ascii = true;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) { ascii = false; break; }
  return ascii ? s : bytesToLuaString(utf8enc.encode(s));
}
