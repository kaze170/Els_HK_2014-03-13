/**
 * LuaJIT 2.0 bytecode dump reader — port of lj_bcread.c.
 *
 * KOG build (LUAJIT_MODIFIED_BYTECODE_HEADER in luaconf.h):
 *   header = 0x1B 'K' 'L' 0x81      (stock LuaJIT 2.0: 0x1B 'L' 'J' 0x01)
 * Everything else is the stock 2.0 dump format, so stock dumps are accepted as well.
 */
import { LuaError, LuaTable, type LuaValue, bytesToLuaString, hsize2hbits } from "./types.ts";
import type { ProtoDebug } from "./debug.ts";

export const BCDUMP_F_BE = 0x01;
export const BCDUMP_F_STRIP = 0x02;
export const BCDUMP_F_FFI = 0x04;

export const PROTO_CHILD = 0x01;
export const PROTO_VARARG = 0x02;
export const PROTO_FFI = 0x04;

export const PROTO_UV_LOCAL = 0x8000;
export const PROTO_UV_IMMUTABLE = 0x4000;

const enum KGC { CHILD = 0, TAB = 1, I64 = 2, U64 = 3, COMPLEX = 4, STR = 5 }
const enum KTAB { NIL = 0, FALSE = 1, TRUE = 2, INT = 3, NUM = 4, STR = 5 }

/** A GC constant: string, template table, or child prototype. */
export type KgcConst = string | LuaTable | Proto;

export interface Proto {
  flags: number;
  numparams: number;
  framesize: number;
  /** Bytecode including the synthesized FUNCF/FUNCV header at index 0. */
  bc: Uint32Array;
  /** Upvalue descriptors (PROTO_UV_LOCAL | slot, or parent upvalue index). */
  uv: Uint16Array;
  /** GC constants indexed by D as used by the VM (i.e. already mapped from proto_kgc(pt, ~D)). */
  kgc: KgcConst[];
  /** Numeric constants. */
  knum: Float64Array;
  chunkname: string;
  firstline: number;
  numline: number;
  /** Debug info (absent in stripped dumps such as the shipped client scripts). */
  debug?: ProtoDebug;
}

// Opcode numbers (ORDER BCDEF in lj_bc.h, LuaJIT 2.0).
export const enum Op {
  ISLT, ISGE, ISLE, ISGT, ISEQV, ISNEV, ISEQS, ISNES, ISEQN, ISNEN, ISEQP, ISNEP,
  ISTC, ISFC, IST, ISF,
  MOV, NOT, UNM, LEN,
  ADDVN, SUBVN, MULVN, DIVVN, MODVN,
  ADDNV, SUBNV, MULNV, DIVNV, MODNV,
  ADDVV, SUBVV, MULVV, DIVVV, MODVV,
  POW, CAT,
  KSTR, KCDATA, KSHORT, KNUM, KPRI, KNIL,
  UGET, USETV, USETS, USETN, USETP, UCLO, FNEW,
  TNEW, TDUP, GGET, GSET, TGETV, TGETS, TGETB, TSETV, TSETS, TSETB, TSETM,
  CALLM, CALL, CALLMT, CALLT, ITERC, ITERN, VARG, ISNEXT,
  RETM, RET, RET0, RET1,
  FORI, JFORI, FORL, IFORL, JFORL, ITERL, IITERL, JITERL, LOOP, ILOOP, JLOOP, JMP,
  FUNCF, IFUNCF, JFUNCF, FUNCV, IFUNCV, JFUNCV, FUNCC, FUNCCW,
}

export const OP_NAMES = [
  "ISLT", "ISGE", "ISLE", "ISGT", "ISEQV", "ISNEV", "ISEQS", "ISNES", "ISEQN", "ISNEN", "ISEQP", "ISNEP",
  "ISTC", "ISFC", "IST", "ISF", "MOV", "NOT", "UNM", "LEN",
  "ADDVN", "SUBVN", "MULVN", "DIVVN", "MODVN", "ADDNV", "SUBNV", "MULNV", "DIVNV", "MODNV",
  "ADDVV", "SUBVV", "MULVV", "DIVVV", "MODVV", "POW", "CAT",
  "KSTR", "KCDATA", "KSHORT", "KNUM", "KPRI", "KNIL",
  "UGET", "USETV", "USETS", "USETN", "USETP", "UCLO", "FNEW",
  "TNEW", "TDUP", "GGET", "GSET", "TGETV", "TGETS", "TGETB", "TSETV", "TSETS", "TSETB", "TSETM",
  "CALLM", "CALL", "CALLMT", "CALLT", "ITERC", "ITERN", "VARG", "ISNEXT",
  "RETM", "RET", "RET0", "RET1",
  "FORI", "JFORI", "FORL", "IFORL", "JFORL", "ITERL", "IITERL", "JITERL", "LOOP", "ILOOP", "JLOOP", "JMP",
  "FUNCF", "IFUNCF", "JFUNCF", "FUNCV", "IFUNCV", "JFUNCV", "FUNCC", "FUNCCW",
] as const;

export const BCBIAS_J = 0x8000;

export class BytecodeError extends LuaError {}

class Reader {
  p = 0;
  readonly dv: DataView;
  constructor(readonly b: Uint8Array) {
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  need(n: number): void {
    if (this.p + n > this.b.length) throw new BytecodeError("truncated precompiled chunk");
  }
  byte(): number {
    this.need(1);
    return this.b[this.p++];
  }
  uleb(): number {
    let v = this.byte();
    if (v >= 0x80) {
      let sh = 0;
      v &= 0x7f;
      let c: number;
      do {
        c = this.byte();
        sh += 7;
        v |= (c & 0x7f) << sh;
      } while (c >= 0x80);
    }
    return v >>> 0;
  }
  /** bcread_uleb128_33: top 32 bits of a 33-bit ULEB (lowest bit is the isnum flag). */
  uleb33(): number {
    let v = this.byte() >>> 1;
    if (v >= 0x40) {
      let sh = -1;
      v &= 0x3f;
      let c: number;
      do {
        c = this.byte();
        v |= (c & 0x7f) << (sh += 7);
      } while (c >= 0x80);
    }
    return v >>> 0;
  }
  mem(n: number): Uint8Array {
    this.need(n);
    const r = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return r;
  }
}

const f64buf = new DataView(new ArrayBuffer(8));
function bitsToDouble(lo: number, hi: number): number {
  f64buf.setUint32(0, lo >>> 0, true);
  f64buf.setUint32(4, hi >>> 0, true);
  return f64buf.getFloat64(0, true);
}

function readKtabk(r: Reader): LuaValue {
  const tp = r.uleb();
  if (tp >= KTAB.STR) return bytesToLuaString(r.mem(tp - KTAB.STR));
  if (tp === KTAB.INT) return r.uleb() | 0; // (int32_t)
  if (tp === KTAB.NUM) {
    const lo = r.uleb();
    const hi = r.uleb();
    return bitsToDouble(lo, hi);
  }
  if (tp === KTAB.TRUE) return true;
  if (tp === KTAB.FALSE) return false;
  return undefined;
}

function readKtab(r: Reader): LuaTable {
  const narray = r.uleb();
  const nhash = r.uleb();
  // bcread_ktab: lj_tab_new(narray, hsize2hbits(nhash)); array slots 0..narray-1 are filled directly.
  const t = new LuaTable(narray, hsize2hbits(nhash));
  for (let i = 0; i < narray; i++) t.arr[i] = readKtabk(r);
  for (let i = 0; i < nhash; i++) {
    const k = readKtabk(r);
    const v = readKtabk(r);
    if (k === undefined) throw new BytecodeError("bad constant table key");
    t.set(k, v);
  }
  return t;
}

export function isBytecode(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x1b &&
    ((bytes[1] === 0x4b && bytes[2] === 0x4c && bytes[3] === 0x81) ||
     (bytes[1] === 0x4c && bytes[2] === 0x4a && bytes[3] === 0x01));
}

/** Parse a full dump; returns the main (last) prototype. */
export function readBytecode(bytes: Uint8Array, chunkArg = "?"): Proto {
  const r = new Reader(bytes);
  if (r.byte() !== 0x1b) throw new BytecodeError(`${chunkArg}: bad header`);
  const h2 = r.byte(), h3 = r.byte(), ver = r.byte();
  const kog = h2 === 0x4b && h3 === 0x4c && ver === 0x81;
  const stock = h2 === 0x4c && h3 === 0x4a && ver === 0x01;
  if (!kog && !stock) throw new BytecodeError(`${chunkArg}: bad bytecode version`);
  const flags = r.uleb();
  if ((flags & ~(BCDUMP_F_FFI * 2 - 1)) !== 0) throw new BytecodeError(`${chunkArg}: unknown dump flags`);
  if (flags & BCDUMP_F_FFI) throw new BytecodeError(`${chunkArg}: FFI bytecode not supported`);
  const be = (flags & BCDUMP_F_BE) !== 0;
  const strip = (flags & BCDUMP_F_STRIP) !== 0;
  let chunkname = chunkArg;
  if (!strip) chunkname = bytesToLuaString(r.mem(r.uleb()));

  const stack: Proto[] = [];
  for (;;) {
    if (r.p < bytes.length && bytes[r.p] === 0) { r.p++; break; }
    if (r.p >= bytes.length) break;
    const len = r.uleb();
    if (len === 0) break;
    const start = r.p;
    const pflags = r.byte();
    const numparams = r.byte();
    const framesize = r.byte();
    const sizeuv = r.byte();
    const sizekgc = r.uleb();
    const sizekn = r.uleb();
    const sizebc = r.uleb() + 1;
    let sizedbg = 0, firstline = 0, numline = 0;
    if (!strip) {
      sizedbg = r.uleb();
      if (sizedbg) { firstline = r.uleb(); numline = r.uleb(); }
    }
    // Bytecode
    const bc = new Uint32Array(sizebc);
    bc[0] = ((pflags & PROTO_VARARG) ? Op.FUNCV : Op.FUNCF) | (framesize << 8);
    r.need((sizebc - 1) * 4);
    for (let i = 1; i < sizebc; i++) {
      bc[i] = r.dv.getUint32(r.p, !be);
      r.p += 4;
    }
    // Upvalue refs
    const uv = new Uint16Array(sizeuv);
    r.need(sizeuv * 2);
    for (let i = 0; i < sizeuv; i++) {
      uv[i] = r.dv.getUint16(r.p, !be);
      r.p += 2;
    }
    // GC constants (read order fills k[-sizekgc .. -1]; VM index D maps to k[~D]).
    const readOrder: KgcConst[] = new Array(sizekgc);
    for (let i = 0; i < sizekgc; i++) {
      const tp = r.uleb();
      if (tp >= KGC.STR) readOrder[i] = bytesToLuaString(r.mem(tp - KGC.STR));
      else if (tp === KGC.TAB) readOrder[i] = readKtab(r);
      else if (tp === KGC.CHILD) {
        const child = stack.pop();
        if (!child) throw new BytecodeError(`${chunkArg}: child prototype underflow`);
        readOrder[i] = child;
      } else throw new BytecodeError(`${chunkArg}: FFI cdata constants not supported`);
    }
    const kgc: KgcConst[] = new Array(sizekgc);
    for (let d = 0; d < sizekgc; d++) kgc[d] = readOrder[sizekgc - 1 - d];
    // Numeric constants
    const knum = new Float64Array(sizekn);
    for (let i = 0; i < sizekn; i++) {
      const isnum = bytes[r.p] & 1;
      const lo = r.uleb33();
      if (isnum) knum[i] = bitsToDouble(lo, r.uleb());
      else knum[i] = lo | 0;
    }
    // Debug info (bcread_dbg): lineinfo for instructions 1..sizebc-1, then upvalue names, then varinfo.
    let debug: ProtoDebug | undefined;
    if (sizedbg) {
      const block = r.mem(sizedbg);
      const dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
      const n = sizebc - 1;
      const w = numline < 256 ? 1 : numline < 65536 ? 2 : 4;
      if (n * w > sizedbg) throw new BytecodeError(`${chunkArg}: bad debug info`);
      let lineinfo: Uint8Array | Uint16Array | Uint32Array;
      if (w === 1) lineinfo = block.slice(0, n);
      else if (w === 2) {
        lineinfo = new Uint16Array(n);
        for (let i = 0; i < n; i++) lineinfo[i] = dv.getUint16(i * 2, !be);
      } else {
        lineinfo = new Uint32Array(n);
        for (let i = 0; i < n; i++) lineinfo[i] = dv.getUint32(i * 4, !be);
      }
      let q = n * w;
      const uvnames: string[] = [];
      for (let i = 0; i < sizeuv; i++) {
        const s0 = q;
        while (q < sizedbg && block[q] !== 0) q++;
        uvnames.push(bytesToLuaString(block.subarray(s0, q)));
        q++;
      }
      debug = { lineinfo, uvnames, varinfo: block.slice(Math.min(q, sizedbg)) };
    }
    if (r.p - start !== len) throw new BytecodeError(`${chunkArg}: bad prototype length`);
    stack.push({ flags: pflags, numparams, framesize, bc, uv, kgc, knum, chunkname, firstline, numline, debug });
  }
  if (stack.length !== 1) throw new BytecodeError(`${chunkArg}: malformed dump (${stack.length} top-level prototypes)`);
  return stack[0];
}
