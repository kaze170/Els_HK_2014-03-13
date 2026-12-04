/**
 * Number <-> string conversions matching the original Windows x86 LuaJIT 2.0.2 build:
 *  - lj_strscan_scan()  : string -> number (whitespace, sign, inf/nan, hex with p-exponent)
 *  - lua_number2str     : sprintf("%.14g") through the MSVC 2010 CRT (3-digit exponents!)
 *  - lj_num2bit         : (int32) of n + 2^52 + 2^51  (round-half-even, wraps mod 2^32)
 *  - string.format conversions with MSVC printf semantics.
 */

import { msvcFltout } from "./msvcfltout";

/**
 * C runtime emulation switches. Defaults reproduce the shipped client (MSVC 2010 msvcr100, x86):
 *  - msvcExponent: exponents have at least 3 digits ("1e+015").
 *  - exactRounding=false: digits come from a bit-exact port of the CRT's $I10_OUTPUT (17
 *    significant digits from an 80-bit approximation, see msvcfltout.ts), and _fptostr rounds that
 *    digit string half-up to the requested precision, padding with '0' past digit 17. Also enables
 *    the CRT's "%#g" quirk for zero (precision digits after the point).
 *    exactRounding=true: glibc behaviour (exact binary value, ties-to-even) for the reference tests.
 */
export const crt = { msvcExponent: true, exactRounding: false };

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);

/** lj_num2bit: n + 2^52 + 2^51, take the low 32 bits as int32. */
export function num2bit(n: number): number {
  f64[0] = n + 6755399441055744.0;
  return u32[0] | 0;
}

function isSpace(c: number): boolean {
  return c === 0x20 || (c >= 0x09 && c <= 0x0d);
}
function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}
function hexVal(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  const l = c | 0x20;
  if (l >= 0x61 && l <= 0x66) return l - 0x61 + 10;
  return -1;
}

/**
 * lj_strscan_scan for plain Lua numbers (no FFI suffixes). Returns undefined on failure.
 * The scan stops at an embedded NUL, like the C implementation working on strdata().
 */
export function str2number(s: string): number | undefined {
  const nul = s.indexOf("\0");
  if (nul >= 0) s = s.slice(0, nul);
  const n = s.length;
  let p = 0;
  let neg = false;
  const c0 = n > 0 ? s.charCodeAt(0) : 0;
  if (!isDigit(c0)) {
    while (p < n && isSpace(s.charCodeAt(p))) p++;
    if (p < n && (s[p] === "+" || s[p] === "-")) neg = s[p++] === "-";
    if (p < n && s.charCodeAt(p) >= 0x41) {
      const rest = s.slice(p).toLowerCase();
      let v: number;
      let q = p;
      if (rest.startsWith("inf")) {
        v = neg ? -Infinity : Infinity;
        q += rest.startsWith("infinity") ? 8 : 3;
      } else if (rest.startsWith("nan")) {
        v = NaN;
        q += 3;
      } else return undefined;
      while (q < n && isSpace(s.charCodeAt(q))) q++;
      return q === n ? v : undefined;
    }
  }
  // Regular number.
  let base = 10;
  if (p + 1 < n && s[p] === "0" && (s[p + 1] === "x" || s[p + 1] === "X")) {
    base = 16;
    p += 2;
  }
  const start = p;
  let digits = 0;
  let dot = -1;
  for (; p < n; p++) {
    const c = s.charCodeAt(p);
    if (base === 16 ? hexVal(c) >= 0 : isDigit(c)) digits++;
    else if (c === 0x2e) {
      if (dot >= 0) return undefined;
      dot = p;
    } else break;
  }
  if (digits === 0) return undefined;
  const mantEnd = p;
  let exp = 0;
  let hasExp = false;
  if (p < n && (s[p] === (base === 16 ? "p" : "e") || s[p] === (base === 16 ? "P" : "E"))) {
    hasExp = true;
    p++;
    let negx = false;
    if (p < n && (s[p] === "+" || s[p] === "-")) negx = s[p++] === "-";
    if (!(p < n && isDigit(s.charCodeAt(p)))) return undefined;
    let xx = 0;
    while (p < n && isDigit(s.charCodeAt(p))) {
      if (xx < 65536) xx = xx * 10 + (s.charCodeAt(p) - 0x30);
      p++;
    }
    exp = negx ? -xx : xx;
  }
  while (p < n && isSpace(s.charCodeAt(p))) p++;
  if (p !== n) return undefined;

  let v: number;
  if (base === 10) {
    v = Number(s.slice(start, mantEnd) + (hasExp ? "e" + exp : ""));
    if (s.slice(start, mantEnd) === ".") return undefined;
  } else {
    let m = 0;
    let fracDigits = 0;
    let seenDot = false;
    for (let i = start; i < mantEnd; i++) {
      const c = s.charCodeAt(i);
      if (c === 0x2e) { seenDot = true; continue; }
      m = m * 16 + hexVal(c);
      if (seenDot) fracDigits++;
    }
    v = m * Math.pow(2, exp - 4 * fracDigits);
    // Hex integers without fraction/exponent wrap like strscan_hex into uint32 range only
    // for FFI formats; plain Lua numbers keep the double value.
  }
  return neg ? -v : v;
}

// ---------------------------------------------------------------------------
// printf-style formatting.

// Decimal digit generation. A positive finite double is D x 10^exp where D = d[0].d[1]d[2]...

interface Digits {
  d: string;
  exp: number;
}

const df64 = new Float64Array(1);
const du32 = new Uint32Array(df64.buffer);

/** Exact decimal expansion of a positive finite double. */
function exactDigits(x: number): Digits {
  df64[0] = x;
  const hi = du32[1], lo = du32[0];
  const bexp = (hi >>> 20) & 0x7ff;
  let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e: number;
  if (bexp === 0) e = -1074;
  else {
    m |= 1n << 52n;
    e = bexp - 1075;
  }
  let str: string, e10: number; // value = str * 10^e10
  if (e >= 0) {
    str = (m << BigInt(e)).toString();
    e10 = 0;
  } else {
    str = (m * 5n ** BigInt(-e)).toString();
    e10 = e;
  }
  let end = str.length;
  while (end > 1 && str.charCodeAt(end - 1) === 48) end--;
  const exp = e10 + str.length - 1;
  return { d: str.slice(0, end), exp };
}

/** Round to `nsig` significant digits (nsig may be <= 0: rounding below the leading digit). */
function roundDigits(v: Digits, nsig: number, even: boolean): Digits {
  const { d, exp } = v;
  if (nsig >= d.length) return { d: d.padEnd(Math.max(nsig, 1), "0"), exp };
  if (nsig < 0) return { d: "0", exp: exp - nsig + 1, };
  const rd = d.charCodeAt(nsig);
  let up: boolean;
  if (!even) up = rd >= 53;
  else if (rd !== 53) up = rd > 53;
  else if (nsig + 1 < d.length) up = true; // digits are trimmed, so anything after is non-zero
  else up = nsig > 0 && (d.charCodeAt(nsig - 1) & 1) === 1;
  if (nsig === 0) return up ? { d: "1", exp: exp + 1 } : { d: "0", exp: exp + 1 };
  if (!up) return { d: d.slice(0, nsig), exp };
  const a = d.slice(0, nsig).split("");
  let i = nsig - 1;
  while (i >= 0 && a[i] === "9") a[i--] = "0";
  if (i < 0) return { d: "1" + "0".repeat(nsig - 1), exp: exp + 1 };
  a[i] = String.fromCharCode(a[i].charCodeAt(0) + 1);
  return { d: a.join(""), exp };
}

/** The CRT's view of the digits of x before precision rounding. */
function crtDigits(x: number): Digits {
  return crt.exactRounding ? exactDigits(x) : msvcFltout(x);
}

function sigRound(x: number, nsig: number): Digits {
  return roundDigits(crtDigits(x), nsig, crt.exactRounding);
}

function expSuffix(exp: number): string {
  const minDigits = crt.msvcExponent ? 3 : 2;
  return "e" + (exp < 0 ? "-" : "+") + String(Math.abs(exp)).padStart(minDigits, "0");
}

/** C %e with given precision (absolute value). */
function fmtE(x: number, prec: number, alt: boolean): string {
  if (x === 0) return "0" + (prec > 0 || alt ? "." : "") + "0".repeat(prec) + expSuffix(0);
  const r = sigRound(x, prec + 1);
  const d = r.d.padEnd(prec + 1, "0");
  return d[0] + (prec > 0 || alt ? "." : "") + d.slice(1) + expSuffix(r.exp);
}

/** Lay out digits as fixed-point with `prec` fractional digits. */
function layoutF(r: Digits, prec: number, alt: boolean): string {
  let intPart: string, frac: string;
  const d = r.d === "0" ? "" : r.d;
  if (d === "") {
    intPart = "0";
    frac = "0".repeat(prec);
  } else if (r.exp >= 0) {
    const all = d.padEnd(r.exp + 1 + prec, "0");
    intPart = all.slice(0, r.exp + 1);
    frac = all.slice(r.exp + 1, r.exp + 1 + prec);
  } else {
    intPart = "0";
    frac = ("0".repeat(-r.exp - 1) + d).padEnd(prec, "0").slice(0, prec);
  }
  return intPart + (prec > 0 || alt ? "." : "") + frac;
}

/** C %f with given precision (absolute value). */
function fmtF(x: number, prec: number, alt: boolean): string {
  if (x === 0) return layoutF({ d: "0", exp: 0 }, prec, alt);
  const v = crtDigits(x);
  return layoutF(roundDigits(v, v.exp + 1 + prec, crt.exactRounding), prec, alt);
}

function stripFrac(s: string): string {
  if (!s.includes(".")) return s;
  s = s.replace(/0+$/, "");
  return s.endsWith(".") ? s.slice(0, -1) : s;
}

/** C %g with given precision (absolute value). */
function fmtG(x: number, prec: number, alt: boolean): string {
  if (prec === 0) prec = 1;
  // msvcr100 treats zero as having `prec` digits after the point: printf("%#.3g", 0.0) == "0.000".
  if (x === 0) return alt ? "0." + "0".repeat(crt.exactRounding ? prec - 1 : prec) : "0";
  const r = sigRound(x, prec);
  const d = r.d.padEnd(prec, "0");
  if (r.exp < -4 || r.exp >= prec) {
    let m = d[0] + (prec > 1 || alt ? "." : "") + d.slice(1);
    if (!alt) m = stripFrac(m);
    return m + expSuffix(r.exp);
  }
  const s = layoutF({ d, exp: r.exp }, prec - 1 - r.exp, alt);
  return alt ? s : stripFrac(s);
}

/** tostring(number): "%.14g", with LuaJIT's canonical inf/-inf/nan. */
export function number2str(n: number): string {
  if (n !== n) return "nan";
  if (n === Infinity) return "inf";
  if (n === -Infinity) return "-inf";
  if (Number.isInteger(n) && Math.abs(n) < 1e14) return Object.is(n, -0) ? "-0" : String(n);
  const neg = n < 0 || Object.is(n, -0);
  const s = fmtG(Math.abs(n), 14, false);
  return neg ? "-" + s : s;
}

export interface FormatSpec {
  flags: string;
  width: number;
  precision: number; // -1 = unspecified
  conv: string;
}

function pad(body: string, sign: string, spec: FormatSpec, numeric: boolean): string {
  const left = spec.flags.includes("-");
  const zero = numeric && spec.flags.includes("0") && !left;
  const len = sign.length + body.length;
  if (len >= spec.width) return sign + body;
  const fill = spec.width - len;
  if (left) return sign + body + " ".repeat(fill);
  if (zero) {
    // Zero padding goes after a 0x prefix.
    if (/^0[xX]/.test(body)) return sign + body.slice(0, 2) + "0".repeat(fill) + body.slice(2);
    return sign + "0".repeat(fill) + body;
  }
  return " ".repeat(fill) + sign + body;
}

/** Format a floating-point conversion (e E f g G a A). */
export function formatFloat(spec: FormatSpec, n: number): string {
  const conv = spec.conv;
  const upper = conv === "E" || conv === "G" || conv === "A";
  if (!isFinite(n)) {
    // LuaJIT canonicalises: format as %s of "inf"/"-inf"/"nan" (uppercased for E/G/A),
    // keeping flags and width but dropping the precision.
    let t = number2str(n);
    if (upper) t = t.toUpperCase();
    return pad(t, "", { ...spec, flags: spec.flags.replace(/[0+ #]/g, "") }, false);
  }
  const neg = n < 0 || Object.is(n, -0);
  const x = Math.abs(n);
  const prec = spec.precision < 0 ? 6 : spec.precision;
  const alt = spec.flags.includes("#");
  let body: string;
  switch (conv.toLowerCase()) {
    case "e": body = fmtE(x, prec, alt); break;
    case "f": body = fmtF(x, prec, alt); break;
    case "g": body = fmtG(x, prec, alt); break;
    case "a": {
      body = hexFloat(x, spec.precision);
      break;
    }
    default: throw new Error("bad float conversion " + conv);
  }
  if (upper) body = body.toUpperCase();
  const sign = neg ? "-" : spec.flags.includes("+") ? "+" : spec.flags.includes(" ") ? " " : "";
  return pad(body, sign, spec, true);
}

function hexFloat(x: number, prec: number): string {
  if (x === 0) return "0x0p+0";
  let e = Math.floor(Math.log2(x));
  let m = x / Math.pow(2, e);
  if (m >= 2) { m /= 2; e++; }
  if (m < 1) { m *= 2; e--; }
  let frac = "";
  let f = m - 1;
  const digits = prec < 0 ? 13 : prec;
  for (let i = 0; i < digits; i++) {
    f *= 16;
    const d = Math.floor(f);
    frac += d.toString(16);
    f -= d;
  }
  if (prec < 0) frac = frac.replace(/0+$/, "");
  return "0x1" + (frac ? "." + frac : "") + "p" + (e >= 0 ? "+" : "") + e;
}

/** Integer conversions (d i o u x X c) on an already converted int32 value. */
export function formatInt(spec: FormatSpec, v: number): string {
  const conv = spec.conv;
  if (conv === "c") return pad(String.fromCharCode(v & 0xff), "", spec, false);
  let body: string;
  let sign = "";
  if (conv === "d" || conv === "i") {
    v |= 0;
    if (v < 0) sign = "-";
    else if (spec.flags.includes("+")) sign = "+";
    else if (spec.flags.includes(" ")) sign = " ";
    body = String(Math.abs(v));
  } else {
    const u = v >>> 0;
    if (conv === "u") body = String(u);
    else if (conv === "o") body = u.toString(8);
    else body = u.toString(16);
    if (conv === "X") body = body.toUpperCase();
    if (spec.flags.includes("#") && u !== 0) {
      if (conv === "o" && !body.startsWith("0")) body = "0" + body;
      else if (conv === "x") body = "0x" + body;
      else if (conv === "X") body = "0X" + body;
    }
  }
  if (spec.precision >= 0) {
    // Precision on integers: minimum digits; disables zero flag.
    const pre = /^0[xX]/.test(body) ? body.slice(0, 2) : "";
    let digits = body.slice(pre.length);
    if (spec.precision === 0 && digits === "0") digits = "";
    digits = digits.padStart(spec.precision, "0");
    body = pre + digits;
    return pad(body, sign, { ...spec, flags: spec.flags.replace("0", "") }, true);
  }
  return pad(body, sign, spec, true);
}

/** %s with optional precision. */
export function formatStr(spec: FormatSpec, s: string): string {
  if (spec.precision >= 0) s = s.slice(0, spec.precision);
  return pad(s, "", spec, false);
}

/** C pow() special cases that differ from Math.pow (pow(1, nan) = 1, pow(-1, +-inf) = 1). */
export function luaPow(x: number, y: number): number {
  if (x === 1 || y === 0) return 1;
  if (x === -1 && !isFinite(y) && y === y) return 1;
  return Math.pow(x, y);
}
