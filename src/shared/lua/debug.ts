/**
 * Port of the LuaJIT 2.0.2 debug-info helpers used for error messages (lj_debug.c):
 * lj_debug_line, debug_varname, lj_debug_uvname and lj_debug_slotname.
 *
 * The shipped client dumps are stripped (no debug info): lines are then 0, locals are never
 * named and upvalues are named "" — exactly as LuaJIT reports them.
 */
import { Op, type Proto } from "./bytecode.ts";

/** Parsed debug block of a prototype (bcread_dbg / bcread_varinfo). */
export interface ProtoDebug {
  /** Per-instruction line offsets for instructions 1..sizebc-1 (index pc-1). */
  lineinfo: Uint8Array | Uint16Array | Uint32Array;
  /** Upvalue names (byte strings). */
  uvnames: string[];
  /** Raw varinfo stream. */
  varinfo: Uint8Array;
}

/** lj_debug_line: source line of instruction `pc` (0 without debug info). */
export function debugLine(pt: Proto, pc: number): number {
  const dbg = pt.debug;
  const sizebc = pt.bc.length;
  if (dbg && pc <= sizebc) {
    const first = pt.firstline;
    if (pc === sizebc) return first + pt.numline;
    if (pc-- === 0) return first;
    return first + dbg.lineinfo[pc];
  }
  return 0;
}

/** lj_debug_uvname. */
export function uvName(pt: Proto, idx: number): string {
  return pt.debug ? (pt.debug.uvnames[idx] ?? "") : "";
}

const VARNAME = ["(for index)", "(for limit)", "(for step)", "(for generator)", "(for state)", "(for control)"];
const VARNAME_MAX = 7; // VARNAME_END + 6 builtin names

/** debug_varname: name of the local in `slot` live at instruction `pc`, or null. */
function varName(pt: Proto, pc: number, slot: number): string | null {
  const p = pt.debug?.varinfo;
  if (!p) return null;
  let i = 0;
  const uleb = (): number => {
    let v = p[i++]!;
    if (v >= 0x80) {
      let sh = 0;
      v &= 0x7f;
      do {
        sh += 7;
        v |= (p[i]! & 0x7f) << sh;
      } while (p[i++]! >= 0x80);
      v >>>= 0;
    }
    return v;
  };
  let lastpc = 0;
  for (;;) {
    const vn = p[i++]!;
    let name: string;
    if (vn < VARNAME_MAX) {
      if (vn === 0) break; // VARNAME_END
      name = VARNAME[vn - 1]!;
    } else {
      const s = i - 1;
      while (p[i++]) ;
      name = String.fromCharCode(...p.subarray(s, i - 1));
    }
    const startpc = (lastpc = lastpc + uleb());
    if (startpc > pc) break;
    const endpc = startpc + uleb();
    if (pc < endpc && slot-- === 0) return name;
  }
  return null;
}

// bcmode_a() classification (BCDEF in lj_bc.h): 1 = BCMdst, 2 = BCMbase, 0 = other.
const MODE_A = new Uint8Array(256);
for (const op of [
  Op.ISTC, Op.ISFC, Op.MOV, Op.NOT, Op.UNM, Op.LEN,
  Op.ADDVN, Op.SUBVN, Op.MULVN, Op.DIVVN, Op.MODVN,
  Op.ADDNV, Op.SUBNV, Op.MULNV, Op.DIVNV, Op.MODNV,
  Op.ADDVV, Op.SUBVV, Op.MULVV, Op.DIVVV, Op.MODVV,
  Op.POW, Op.CAT, Op.KSTR, Op.KCDATA, Op.KSHORT, Op.KNUM, Op.KPRI,
  Op.UGET, Op.FNEW, Op.TNEW, Op.TDUP, Op.GGET, Op.TGETV, Op.TGETS, Op.TGETB,
]) MODE_A[op] = 1;
for (const op of [
  Op.KNIL, Op.TSETM, Op.CALLM, Op.CALL, Op.CALLMT, Op.CALLT, Op.ITERC, Op.ITERN, Op.VARG, Op.ISNEXT,
  Op.RETM, Op.FORI, Op.JFORI, Op.FORL, Op.IFORL, Op.JFORL, Op.ITERL, Op.IITERL, Op.JITERL,
]) MODE_A[op] = 2;

/**
 * lj_debug_slotname: describe the value in `slot` as seen by instruction index `ip`.
 * Returns [kind, name] with kind "local" | "global" | "field" | "method" | "upvalue", or null.
 */
export function slotName(pt: Proto, ip: number, slot: number): [string, string] | null {
  const bc = pt.bc;
  for (;;) {
    // restart:
    const lname = varName(pt, ip, slot);
    if (lname !== null) return ["local", lname];
    let restarted = false;
    while (--ip > 0) {
      const ins = bc[ip]!;
      const op = ins & 0xff;
      const ra = (ins >>> 8) & 0xff;
      const mode = MODE_A[op];
      if (mode === 2) {
        if (slot >= ra && (op !== Op.KNIL || slot <= ins >>> 16)) return null;
      } else if (mode === 1 && ra === slot) {
        switch (op) {
          case Op.MOV:
            slot = ins >>> 16;
            restarted = true;
            break;
          case Op.GGET:
            return ["global", pt.kgc[ins >>> 16] as string];
          case Op.TGETS: {
            const name = pt.kgc[(ins >>> 16) & 0xff] as string;
            if (ip > 0) {
              const insp = bc[ip - 1]!;
              if ((insp & 0xff) === Op.MOV && ((insp >>> 8) & 0xff) === ra + 1 && insp >>> 16 === ins >>> 24) {
                return ["method", name];
              }
            }
            return ["field", name];
          }
          case Op.UGET:
            return ["upvalue", uvName(pt, ins >>> 16)];
          default:
            return null;
        }
        if (restarted) break;
      }
    }
    if (!restarted) return null;
  }
}
