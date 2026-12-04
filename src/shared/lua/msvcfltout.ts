/**
 * Bit-exact port of the MSVC 2010 CRT (msvcr100.dll) float -> decimal digit generator used by
 * printf's %e/%f/%g: _fltout2 -> $I10_OUTPUT(ld, 17, 0, &fos), with its 12-byte "long double"
 * helpers ___ld12mul / __multtenpow12 and the _pow10pos/_pow10neg tables copied from the DLL.
 *
 * The CRT does not compute exact decimal expansions. It scales the value by a power of ten in
 * 80-bit-mantissa arithmetic (truncated 16x16 partial products, then round-half-even), pulls 18
 * digits out of that approximation and rounds half-up on the 18th digit alone. The result
 * therefore differs from the exactly rounded 17 digits when the exact value lies at or very near
 * a tie, e.g. printf("%.17g", -434654370382165.875) prints -434654370382165.87.
 *
 * A 12-byte value is six little-endian 16-bit words: [0] extra mantissa bits, [1..4] the 64-bit
 * mantissa (explicit leading bit in [4] bit 15), [5] sign and 15-bit exponent (bias 0x3fff).
 */

type LD12 = number[];

// prettier-ignore
const POW10_POS: LD12[] = [
  [0x0000, 0x0000, 0x0000, 0x0000, 0xa000, 0x4002],
  [0x0000, 0x0000, 0x0000, 0x0000, 0xc800, 0x4005],
  [0x0000, 0x0000, 0x0000, 0x0000, 0xfa00, 0x4008],
  [0x0000, 0x0000, 0x0000, 0x0000, 0x9c40, 0x400c],
  [0x0000, 0x0000, 0x0000, 0x0000, 0xc350, 0x400f],
  [0x0000, 0x0000, 0x0000, 0x0000, 0xf424, 0x4012],
  [0x0000, 0x0000, 0x0000, 0x8000, 0x9896, 0x4016],
  [0x0000, 0x0000, 0x0000, 0x2000, 0xbebc, 0x4019],
  [0x0000, 0x0000, 0x0400, 0xc9bf, 0x8e1b, 0x4034],
  [0x0000, 0xa100, 0xcced, 0x1bce, 0xd3c2, 0x404e],
  [0xf020, 0xb59e, 0x2b70, 0xada8, 0x9dc5, 0x4069],
  [0x5dd0, 0x25fd, 0x1ae5, 0x4f8e, 0xeb19, 0x4083],
  [0x9671, 0x95d7, 0x0e43, 0x8d05, 0xaf29, 0x409e],
  [0xbff9, 0x44a0, 0x81ed, 0x8f12, 0x8281, 0x40b9],
  [0x3cbf, 0xa6d5, 0xffcf, 0x1f49, 0xc278, 0x40d3],
  [0xc66f, 0x8ce0, 0x80e9, 0x47c9, 0x93ba, 0x41a8],
  [0x85bc, 0x556b, 0x3927, 0xf78d, 0xe070, 0x427c],
  [0xddbc, 0xde8e, 0x9df9, 0xebfb, 0xaa7e, 0x4351],
  [0xe6a1, 0xe376, 0xf2cc, 0x2f29, 0x8184, 0x4426],
  [0x1028, 0xaa17, 0xaef8, 0xe310, 0xc4c5, 0x44fa],
  [0xa7eb, 0xf3d4, 0xebf7, 0x4ae1, 0x957a, 0x45cf],
];

// prettier-ignore
const POW10_NEG: LD12[] = [
  [0xcccd, 0xcccd, 0xcccc, 0xcccc, 0xcccc, 0x3ffb],
  [0x3d71, 0xd70a, 0x70a3, 0x0a3d, 0xa3d7, 0x3ff8],
  [0x645a, 0xdf3b, 0x8d4f, 0x6e97, 0x8312, 0x3ff5],
  [0xd3c3, 0x652c, 0xe219, 0x1758, 0xd1b7, 0x3ff1],
  [0x0fd0, 0x8423, 0x1b47, 0xac47, 0xa7c5, 0x3fee],
  [0xa640, 0x69b6, 0xaf6c, 0xbd05, 0x8637, 0x3feb],
  [0x3d33, 0x42bc, 0xe57a, 0x94d5, 0xd6bf, 0x3fe7],
  [0xfdc2, 0xcefd, 0x8461, 0x7711, 0xabcc, 0x3fe4],
  [0x4c2f, 0xe15b, 0xc44d, 0x94be, 0xe695, 0x3fc9],
  [0xc492, 0x3b53, 0x4475, 0x14cd, 0x9abe, 0x3faf],
  [0x67de, 0x94ba, 0x4539, 0x1ead, 0xcfb1, 0x3f94],
  [0x2324, 0xe2c6, 0xbabc, 0x313b, 0x8b61, 0x3f7a],
  [0x5561, 0xc159, 0xb17e, 0x7c53, 0xbb12, 0x3f5f],
  [0xeed7, 0x8d2f, 0xbe06, 0x8592, 0xfb15, 0x3f44],
  [0x3f24, 0xe9a5, 0xa539, 0xea27, 0xa87f, 0x3f2a],
  [0xac7d, 0xe4a1, 0x64bc, 0x467c, 0xddd0, 0x3e55],
  [0x7b63, 0xcc06, 0x5423, 0x8377, 0x91ff, 0x3d81],
  [0xfa91, 0x193a, 0x637a, 0x4325, 0xc031, 0x3cac],
  [0x8921, 0x38d1, 0x4782, 0xb897, 0xfd00, 0x3bd7],
  [0x88dc, 0x0858, 0xb11b, 0xe3e8, 0xa686, 0x3b03],
  [0x84c6, 0x4245, 0xb607, 0x7599, 0xdb37, 0x3a2e],
];

/** 0.1 as used by $I10_OUTPUT (note: truncated, not the rounded POW10_NEG[0]). */
const ONE_TENTH: LD12 = [0xcccc, 0xcccc, 0xcccc, 0xcccc, 0xcccc, 0x3ffb];

function isZero12(x: LD12): boolean {
  return x[0] === 0 && x[1] === 0 && x[2] === 0 && x[3] === 0 && x[4] === 0 && (x[5] & 0x7fff) === 0;
}

function shl12(t: number[]): void {
  for (let i = 5; i > 0; i--) t[i] = ((t[i] << 1) | (t[i - 1] >>> 15)) & 0xffff;
  t[0] = (t[0] << 1) & 0xffff;
}

function shr12(t: number[]): void {
  for (let i = 0; i < 5; i++) t[i] = ((t[i] >>> 1) | (t[i + 1] << 15)) & 0xffff;
  t[5] >>>= 1;
}

function putInf(x: LD12, sign: number): void {
  x[0] = 0; x[1] = 0; x[2] = 0; x[3] = 0; x[4] = 0x8000; x[5] = 0x7fff | sign;
}

function putZero(x: LD12): void {
  x.fill(0);
}

/** ___ld12mul: x *= y. */
function ld12mul(x: LD12, y: LD12): void {
  let expx = x[5], expy = y[5];
  const sign = (expx ^ expy) & 0x8000;
  expx &= 0x7fff;
  expy &= 0x7fff;
  let expsum = (expx + expy) & 0xffff;
  if (expx >= 0x7fff || expy >= 0x7fff || expsum > 0xbffd) return putInf(x, sign);
  if (expsum <= 0x3fbf) return putZero(x);
  if (expx === 0) {
    expsum++;
    if (isZero12(x)) { x[5] = 0; return; }
  }
  if (expy === 0) {
    expsum++;
    if (isZero12(y)) return putZero(x);
  }
  // Truncated product: only partial products whose word indices sum to >= 4.
  const t = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 5; i++) {
    let p = i, q = 4;
    for (let j = 5 - i; j > 0; j--) {
      const prod = x[p] * y[q];
      const r = t[i] + t[i + 1] * 0x10000;
      const s = r + prod;
      const sum = s >>> 0;
      t[i] = sum & 0xffff;
      t[i + 1] = sum >>> 16;
      if (s >= 0x100000000) t[i + 2] = (t[i + 2] + 1) & 0xffff;
      p++;
      q--;
    }
  }
  expsum = (expsum - 0x3ffe) & 0xffff;
  const s16 = (v: number) => (v << 16) >> 16;
  while (s16(expsum) > 0 && (t[5] & 0x8000) === 0) {
    shl12(t);
    expsum = (expsum - 1) & 0xffff;
  }
  if (s16(expsum) <= 0) {
    expsum = (expsum - 1) & 0xffff;
    let sticky = 0;
    while (s16(expsum) < 0) {
      if (t[0] & 1) sticky++;
      shr12(t);
      expsum = (expsum + 1) & 0xffff;
    }
    if (sticky) t[0] |= 1;
  }
  if (t[0] > 0x8000 || (t[0] === 0x8000 && (t[1] & 1) === 1)) {
    // Increment the 80-bit mantissa held in t[1..5].
    if (t[1] === 0xffff && t[2] === 0xffff) {
      t[1] = 0; t[2] = 0;
      if (t[3] === 0xffff && t[4] === 0xffff) {
        t[3] = 0; t[4] = 0;
        if (t[5] === 0xffff) {
          t[5] = 0x8000;
          expsum = (expsum + 1) & 0xffff;
        } else t[5]++;
      } else if (t[3] === 0xffff) { t[3] = 0; t[4]++; } else t[3]++;
    } else if (t[1] === 0xffff) { t[1] = 0; t[2]++; } else t[1]++;
  }
  if (expsum >= 0x7fff) return putInf(x, sign);
  x[0] = t[1]; x[1] = t[2]; x[2] = t[3]; x[3] = t[4]; x[4] = t[5];
  x[5] = expsum | sign;
}

/** __multtenpow12(x, pow, 1). */
function multTenPow12(x: LD12, pow: number): void {
  if (pow === 0) return;
  let table = POW10_POS;
  if (pow < 0) { pow = -pow; table = POW10_NEG; }
  let base = -8; // the CRT's pow_10p = table - 8, advanced by 7 entries per octal digit
  while (pow) {
    base += 7;
    const last3 = pow & 7;
    pow >>= 3;
    if (last3 === 0) continue;
    let y = table[base + last3];
    if (y[0] >= 0x8000) {
      // "Unround" the table entry: decrement its low mantissa dword (words 1..2).
      y = y.slice();
      if (y[1] === 0) { y[1] = 0xffff; y[2] = (y[2] - 1) & 0xffff; } else y[1]--;
    }
    ld12mul(x, y);
  }
}

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);

export interface FltDigits {
  d: string;
  exp: number;
}

/**
 * Digits as produced by $I10_OUTPUT(x, 17, 0): up to 17 significant digits (trailing zeros
 * stripped) of a positive finite non-zero double, value ~= 0.d * 10^(exp+1).
 */
export function msvcFltout(x: number, ndigits = 17): FltDigits {
  // _dtold: double -> 80-bit extended (sign is ignored by the caller).
  f64[0] = x;
  const hi = u32[1], lo = u32[0];
  const dexp = (hi >>> 20) & 0x7ff;
  let manhi = ((hi & 0xfffff) << 11) | (lo >>> 21);
  let manlo = (lo << 11) >>> 0;
  let expn: number;
  if (dexp === 0) expn = 0x3c01;
  else {
    manhi |= 0x80000000;
    expn = dexp - 1023 + 16383;
  }
  manhi >>>= 0;
  while ((manhi & 0x80000000) === 0) {
    manhi = ((manhi << 1) | (manlo >>> 31)) >>> 0;
    manlo = (manlo << 1) >>> 0;
    expn--;
  }
  // Decimal exponent estimate.
  const r = Math.imul((expn >>> 8) + (manhi >>> 24) * 2, 0x4d) + Math.imul(expn, 0x4d10) - 0x134312f4;
  let ir = (r >> 16) << 16 >> 16;
  const ld: LD12 = [0, manlo & 0xffff, manlo >>> 16, manhi & 0xffff, manhi >>> 16, expn];
  multTenPow12(ld, -ir);
  if ((ld[5] & 0xffff) >= 0x3fff) {
    ir++;
    ld12mul(ld, ONE_TENTH);
  }
  if (ndigits > 21) ndigits = 21;
  // Fixed point: 96-bit integer, binary point after the top byte.
  const ubExp = ld[5] - 0x3ffe;
  let v = 0n;
  for (let i = 4; i >= 0; i--) v = (v << 16n) | BigInt(ld[i]);
  v <<= 8n;
  if (ubExp < 0) v >>= BigInt(-ubExp & 0xff);
  const M96 = (1n << 96n) - 1n, LOW88 = (1n << 88n) - 1n;
  const digits: number[] = [];
  for (let i = ndigits + 1; i > 0; i--) {
    v = (v * 10n) & M96;
    digits.push(Number(v >> 88n));
    v &= LOW88;
  }
  const round = digits.pop()!;
  let exp = ir;
  let p = digits.length - 1;
  if (round >= 5) {
    while (p >= 0 && digits[p] === 9) digits[p--] = 0;
    if (p < 0) { p = 0; exp++; }
    digits[p]++;
    // ManLen = p+1: digits after the incremented one are dropped (they are all zeros).
  } else {
    while (p >= 0 && digits[p] === 0) p--;
    if (p < 0) return { d: "0", exp: 0 };
  }
  return { d: digits.slice(0, p + 1).join(""), exp: exp - 1 };
}
