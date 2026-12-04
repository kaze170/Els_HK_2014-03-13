/**
 * KTDXAnimationController.cpp `_OptimizeKeys` (X2OPTIMIZE_ANIMATION_LOSSY_COMPRESSION, enabled in
 * KTDX.h): the lossy key reduction the client runs on every keyframed KAC animation while loading a
 * KSM (`_ReadFromMemoryDeserializer` → `_UnpackKeys` → `_OptimizeKeys` → RegisterAnimationSRTKeys).
 *
 * Ported from the source and checked against the shipped x2.exe (function at 0x32988610, called
 * from 0x3298a1f5 with fOptTolerance = 0.001f). Arithmetic is SSE scalar float32, so every
 * operation is rounded with Math.fround; sinf/atan2 go through the double CRT functions.
 *
 * Binary behaviour that differs from the source text:
 *  - `_IsEqualSign(f1, f2)` computes `uiFlags = uiFlags1 | uiFlags` (an uninitialised local). MSVC
 *    keeps that local in a stack slot that is never initialised and ORs the source-key sign code
 *    into it at every call, so it acts as a sticky accumulator over the whole scale track. There are
 *    two of them (one per call site: [esp+0x48] for states 0/1, [esp+0x8c] for state 2), and both
 *    start with whatever was left on the stack. `signAccumulators` sets those initial values
 *    (default 0). The value in the client depends on stack residue from the previous track's
 *    D3DX RegisterAnimationSRTKeys call. It only matters for scale tracks; with all-positive scales
 *    an initial value whose 0x2a bits are clear behaves like 0.
 *  - D3DXQuaternionNormalize (d3dx9_43, SSE path) is rsqrtss + one Newton step, so its exact bits
 *    depend on the CPU's rsqrtss approximation. `rsqrt` models it; the default is the correctly
 *    rounded 1/sqrt that Unicorn/QEMU produces (tools/d3dx/mathoracle.py).
 *  - Out-of-order tracks go through std::sort + std::unique, so which of several equal-time keys
 *    survives depends on the exact MSVC STL introsort; `msvcSort` is a port of it.
 */
import type { KacAnimation, KacTrack } from "./ksm.ts";

const f = Math.fround;

export const KAC_LINEAR_COMPRESSION_TOLERANCE = f(0.001);
const KAC_LINEAR_COMPRESSION_RETRY = 10;
/** 9.765625002015999999791910092843e-4f == 2^-10. */
const SINOM_THRESHOLD = f(9.765625002015999999791910092843e-4);

export interface OptimizeOptions {
  tolerance?: number;
  /** Initial values of the two uninitialised `_IsEqualSign` accumulators (see the file comment). */
  signAccumulators?: [number, number];
  /** rsqrtss model used by D3DXQuaternionNormalize. */
  rsqrt?: (s: number) => number;
}

export const rsqrtExact = (s: number): number => f(1 / f(Math.sqrt(s)));

// ---------------------------------------------------------------------------
// d3dx9_43 SSE quaternion primitives (bit-exact given the rsqrt model)

export type Quat = [number, number, number, number]; // x, y, z, w

/** D3DXQuaternionNormalize: s = (x²+y²)+(z²+w²); r = 0.5·(3 − s·r0²)·r0 with r0 = rsqrtss(s). */
export function d3dxQuatNormalize(q: Quat, rsqrt: (s: number) => number = rsqrtExact): Quat {
  const [x, y, z, w] = q;
  const s = f(f(f(x * x) + f(y * y)) + f(f(z * z) + f(w * w)));
  const r0 = rsqrt(s);
  const r = f(f(f(f(3) - f(s * f(r0 * r0))) * f(0.5)) * r0);
  return [f(x * r), f(y * r), f(z * r), f(w * r)];
}

/** D3DXQuaternionMultiply(out, a, b) — the SSE lane order of the DLL (rotation a followed by b). */
export function d3dxQuatMultiply(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  const lane = (t0: number, t1: number, t2: number, t3: number) => f(f(f(t0 + t1) + t2) + t3);
  return [
    lane(f(bw * ax), f(bx * aw), f(by * az), f(-bz * ay)),
    lane(f(bw * ay), f(-bx * az), f(by * aw), f(bz * ax)),
    lane(f(bw * az), f(bx * ay), f(-by * ax), f(bz * aw)),
    lane(f(bw * aw), f(-bx * ax), f(-by * ay), f(-bz * az)),
  ];
}

const conj = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
const neg = (q: Quat): Quat => [-q[0], -q[1], -q[2], -q[3]];

// ---------------------------------------------------------------------------
// tolerance tests (lossy variants)

function within(a: number, b: number, tol: number): boolean {
  const d = a >= b ? f(a - b) : f(b - a);
  if (d <= tol) return true;
  return d <= f(tol * Math.max(Math.abs(a), Math.abs(b)));
}

/** Returns 0 when within tolerance, otherwise the fail ratio (> 1). */
function withinRatio(a: number, b: number, tol: number): number {
  const d = a >= b ? f(a - b) : f(b - a);
  if (d <= tol) return 0;
  let m = Math.abs(a);
  const bb = Math.abs(b);
  if (bb > m) m = bb;
  m = f((m > 1 ? m : 1) * tol);
  if (d <= m) return 0;
  return f(d / m);
}

/** Vector/quaternion fail ratio with the source's short-circuit: later components keep 1.0. */
function withinRatioN(a: ArrayLike<number>, b: ArrayLike<number>, order: readonly number[], tol: number): { ok: boolean; ratio: number } {
  let ratio = 1;
  for (const i of order) {
    const r = withinRatio(a[i]!, b[i]!, tol);
    if (r !== 0) return { ok: false, ratio: Math.max(ratio, r) };
  }
  return { ok: true, ratio: 1 };
}

const XYZ = [0, 1, 2] as const;
const WXYZ = [3, 0, 1, 2] as const;

// ---------------------------------------------------------------------------
// MSVC STL std::sort (introsort: _Sort_unchecked, _ISORT_MAX = 32, Tukey ninther above 40,
// _Partition_by_median_guess_unchecked, heap sort when the 1.5·log2(N) division budget runs out)

export function msvcSort<T>(a: T[], less: (x: T, y: T) => boolean, first = 0, last = a.length): void {
  const swap = (i: number, j: number) => { const t = a[i]!; a[i] = a[j]!; a[j] = t; };
  const med3 = (f: number, m: number, l: number) => {
    if (less(a[m]!, a[f]!)) swap(m, f);
    if (less(a[l]!, a[m]!)) { swap(l, m); if (less(a[m]!, a[f]!)) swap(m, f); }
  };
  const guessMedian = (f: number, m: number, l: number) => {
    const count = l - f;
    if (40 < count) {
      const step = (count + 1) >> 3, two = step << 1;
      med3(f, f + step, f + two);
      med3(m - step, m, m + step);
      med3(l - two, l - step, l);
      med3(f + step, m, l - step);
    } else med3(f, m, l);
  };
  const partition = (f: number, l: number): [number, number] => {
    const mid = f + ((l - f) >> 1);
    guessMedian(f, mid, l - 1);
    let pf = mid, pl = pf + 1;
    while (f < pf && !less(a[pf - 1]!, a[pf]!) && !less(a[pf]!, a[pf - 1]!)) --pf;
    while (pl < l && !less(a[pl]!, a[pf]!) && !less(a[pf]!, a[pl]!)) ++pl;
    let gf = pl, gl = pf;
    for (;;) {
      for (; gf < l; ++gf) {
        if (less(a[pf]!, a[gf]!)) continue;
        else if (less(a[gf]!, a[pf]!)) break;
        else if (pl !== gf) { swap(pl, gf); ++pl; } else ++pl;
      }
      for (; f < gl; --gl) {
        if (less(a[gl - 1]!, a[pf]!)) continue;
        else if (less(a[pf]!, a[gl - 1]!)) break;
        else if (--pf !== gl - 1) swap(pf, gl - 1);
      }
      if (gl === f && gf === l) return [pf, pl];
      if (gl === f) {
        if (pl !== gf) swap(pf, pl);
        ++pl; swap(pf, gf); ++pf; ++gf;
      } else if (gf === l) {
        if (--gl !== --pf) swap(gl, pf);
        swap(pf, --pl);
      } else {
        swap(gf, --gl); ++gf;
      }
    }
  };
  const insertion = (f: number, l: number) => {
    for (let m = f + 1; m < l; m++) {
      const val = a[m]!;
      let hole = m;
      if (less(val, a[f]!)) {
        for (let i = m; i > f; i--) a[i] = a[i - 1]!;
        a[f] = val;
      } else {
        for (let prev = hole - 1; less(val, a[prev]!); hole = prev, prev--) a[hole] = a[prev]!;
        a[hole] = val;
      }
    }
  };
  const pushHeap = (f: number, hole: number, top: number, val: T) => {
    for (let idx = (hole - 1) >> 1; top < hole && less(a[f + idx]!, val); idx = (hole - 1) >> 1) { a[f + hole] = a[f + idx]!; hole = idx; }
    a[f + hole] = val;
  };
  const popHoleByIndex = (f: number, hole: number, bottom: number, val: T) => {
    const top = hole;
    let idx = hole;
    const maxNonLeaf = (bottom - 1) >> 1;
    while (idx < maxNonLeaf) {
      idx = 2 * idx + 2;
      if (less(a[f + idx]!, a[f + idx - 1]!)) --idx;
      a[f + hole] = a[f + idx]!; hole = idx;
    }
    if (idx === maxNonLeaf && bottom % 2 === 0) { a[f + hole] = a[f + bottom - 1]!; hole = bottom - 1; }
    pushHeap(f, hole, top, val);
  };
  const heapSort = (f: number, l: number) => {
    const bottom = l - f;
    for (let hole = bottom >> 1; 0 < hole;) { --hole; popHoleByIndex(f, hole, bottom, a[f + hole]!); }
    for (; l - f >= 2; --l) {
      const val = a[l - 1]!;
      a[l - 1] = a[f]!;
      popHoleByIndex(f, 0, l - 1 - f, val);
    }
  };
  const sortRange = (f: number, l: number, ideal: number) => {
    for (;;) {
      if (l - f <= 32) { insertion(f, l); return; }
      if (ideal <= 0) { heapSort(f, l); return; }
      const [m1, m2] = partition(f, l);
      ideal = (ideal >> 1) + (ideal >> 2);
      if (m1 - f < l - m2) { sortRange(f, m1, ideal); f = m2; } else { sortRange(m2, l, ideal); l = m1; }
    }
  };
  sortRange(first, last, last - first);
}

// ---------------------------------------------------------------------------
// key order correction (_CheckVectorKeyOrder / _CorrectVectorKeyOrder; quaternion versions identical)

interface Keys { t: number[]; v: number[][] }

function toKeys(track: KacTrack, stride: number): Keys {
  const t = Array.from(track.times);
  const v = t.map((_, i) => Array.from(track.values.subarray(i * stride, i * stride + stride)));
  return { t, v };
}

function fromKeys(k: Keys, start: number, end: number, stride: number): KacTrack {
  const n = end - start;
  const times = new Float32Array(n), values = new Float32Array(n * stride);
  for (let i = 0; i < n; i++) { times[i] = k.t[start + i]!; values.set(k.v[start + i]!, i * stride); }
  return { times, values };
}

/** Returns [start, end) after the client's in-place correction (times may be rewritten to 0). */
function correctKeyOrder(k: Keys): [number, number] {
  let start = 0, end = k.t.length;
  const check = (): number => {
    if (start === end) return 0;
    if (start + 1 === end) { if (k.t[start]! < 0) k.t[start] = 0; return 0; }
    let cur = start;
    while (cur !== end && k.t[cur]! < 0) cur++;
    if (cur === end) { cur--; k.t[cur] = 0; start = cur; return 0; }
    if (cur + 1 === end) {
      if (k.t[cur] === 0) { start = cur; return 0; }
      cur--; k.t[cur] = 0; start = cur; return 0;
    }
    const actualStart = cur;
    const zeroCandidate = actualStart !== start && k.t[actualStart]! > 0 ? actualStart - 1 : -1;
    let dup = false;
    for (let prev = cur++; cur !== end; prev = cur, cur++) {
      if (k.t[prev]! > k.t[cur]!) return 2;
      if (k.t[prev] === k.t[cur]) dup = true;
    }
    if (zeroCandidate >= 0) { k.t[zeroCandidate] = 0; start = zeroCandidate; } else start = actualStart;
    return dup ? 1 : 0;
  };
  const unique = () => {
    // std::unique on [start, end): keep the first of each run of equal times, compact in place.
    if (start === end) return;
    let w = start;
    for (let r = start + 1; r < end; r++) {
      if (k.t[r] !== k.t[w]) { w++; k.t[w] = k.t[r]!; k.v[w] = k.v[r]!; }
    }
    end = w + 1;
  };
  const r = check();
  if (r === 1) unique();
  else if (r === 2) {
    const idx = Array.from({ length: end - start }, (_, i) => start + i);
    msvcSort(idx, (a, b) => k.t[a]! < k.t[b]!);
    const t = idx.map((i) => k.t[i]!), v = idx.map((i) => k.v[i]!);
    for (let i = 0; i < idx.length; i++) { k.t[start + i] = t[i]!; k.v[start + i] = v[i]!; }
    unique();
    while (start < end && k.t[start]! < 0) start++;
  }
  return [start, end];
}

// ---------------------------------------------------------------------------
// _OptimizeKeys

const signCode = (x: number) => (x > 0 ? 1 : x < 0 ? 2 : 0);
const signFlags = (v: number[]) => signCode(v[0]!) | (signCode(v[1]!) << 2) | (signCode(v[2]!) << 4);
const signsOk = (acc: number) => !((acc & 0x3) === 0x3 || (acc & 0xc) === 0xc || (acc & 0x30) === 0x30);

function optimizeVector(track: KacTrack, tol: number, acc: [number, number] | undefined): KacTrack {
  const k = toKeys(track, 3);
  if (k.t.length === 0) return track;
  const [start, end] = correctKeyOrder(k);
  const n = end - start;
  if (n <= 1) return fromKeys(k, start, end, 3);
  const T = (i: number) => k.t[start + i]!;
  const V = (i: number) => k.v[start + i]!;
  const setKey = (d: number, s: number) => { k.t[start + d] = k.t[start + s]!; k.v[start + d] = k.v[start + s]!; };
  const baseTol = f(tol / KAC_LINEAR_COMPRESSION_RETRY);
  let d = 0, s = 1, state = 0;
  let invInterval = 0, diff = [0, 0, 0], retries = 0, accum = 0, ftol = 0;
  let srcFlags = acc ? signFlags(V(s)) : 0;
  const advance = (u: number) => { s++; if (acc && u + 1 < n) srcFlags = signFlags(V(s)); };
  const startSegment = () => {
    invInterval = f(1 / f(T(s) - T(d)));
    const a = V(s), b = V(d);
    diff = [f(a[0]! - b[0]!), f(a[1]! - b[1]!), f(a[2]! - b[2]!)];
  };
  for (let u = 1; u !== n; u++) {
    if (state === 0 || state === 1) {
      let eq = true;
      if (acc) { acc[0] |= srcFlags; eq = signsOk(acc[0]); }
      const a = V(s), b = V(d);
      if (eq && within(a[0]!, b[0]!, tol) && within(a[1]!, b[1]!, tol) && within(a[2]!, b[2]!, tol)) {
        state = 1;
        advance(u);
      } else {
        if (state === 1) { d++; setKey(d, s - 1); }
        if (eq) {
          startSegment();
          state = 2;
          advance(u);
          accum = retries = 1;
          ftol = baseTol;
        } else {
          d++; setKey(d, s);
          state = 0;
          advance(u);
        }
      }
    } else {
      let eq = true;
      if (acc) { acc[1] |= srcFlags; eq = signsOk(acc[1]); }
      if (eq) {
        const r = f(f(T(s) - T(d)) * invInterval);
        const b = V(d);
        const est = [f(b[0]! + f(r * diff[0]!)), f(b[1]! + f(r * diff[1]!)), f(b[2]! + f(r * diff[2]!))];
        const w = withinRatioN(V(s), est, XYZ, ftol);
        if (w.ok) { advance(u); continue; }
        if (retries < KAC_LINEAR_COMPRESSION_RETRY) {
          const newRetries = f(w.ratio * retries);
          if (newRetries <= KAC_LINEAR_COMPRESSION_RETRY) {
            const nn = Math.max(retries + 1, Math.ceil(newRetries) >>> 0);
            accum += nn;
            if (accum <= KAC_LINEAR_COMPRESSION_RETRY) {
              retries = nn;
              ftol = f(baseTol * nn);
              startSegment();
              advance(u);
              continue;
            }
          }
        }
      }
      d++; setKey(d, s - 1);
      state = 0;
      u--;
    }
  }
  if (state !== 0) { d++; setKey(d, s - 1); }
  return fromKeys(k, start, start + d + 1, 3);
}

function optimizeRotation(track: KacTrack, tol: number, rsqrt: (s: number) => number): KacTrack {
  const k = toKeys(track, 4);
  if (k.t.length === 0) return track;
  const [start, end] = correctKeyOrder(k);
  const n = end - start;
  if (n <= 1) return fromKeys(k, start, end, 4);
  const T = (i: number) => k.t[start + i]!;
  const Q = (i: number) => k.v[start + i] as Quat;
  const setQ = (i: number, q: Quat, t: number) => { k.v[start + i] = q; k.t[start + i] = t; };
  const baseTol = f(tol / KAC_LINEAR_COMPRESSION_RETRY);
  const omegaOf = (q: Quat, cosom: number) => {
    const sinom = f(Math.sqrt(f(f(f(q[0] * q[0]) + f(q[1] * q[1])) + f(q[2] * q[2]))));
    return { omega: f(Math.atan2(sinom, cosom)), inv: sinom >= SINOM_THRESHOLD ? f(1 / sinom) : 0 };
  };

  let d = 0, s = 1, state = 0;
  setQ(0, d3dxQuatNormalize(Q(0), rsqrt), T(0));
  let invInterval = 0;
  let qDiffNext: Quat = [0, 0, 0, 1], qPrev: Quat = [0, 0, 0, 1];
  let diffOmega = 0, diffInvSinom = 0;
  let retries = 0, accum = 0, ftol = 0;
  if (Q(0)[3] < 0) setQ(0, neg(Q(0)), T(0));
  for (let u = 1; u !== n; u++) {
    let qs = d3dxQuatNormalize(Q(s), rsqrt);
    let q = d3dxQuatMultiply(qs, conj(Q(d)));
    let cosom = q[3];
    if (cosom < 0) { cosom = -cosom; q = neg(q); qs = neg(qs); }

    if (state === 0 || state === 1) {
      if (within(q[3], 1, tol) && within(q[0], 0, tol) && within(q[1], 0, tol) && within(q[2], 0, tol)) {
        state = 1;
        qPrev = qs;
        s++;
      } else {
        if (state === 1) { d++; setQ(d, qPrev, T(s - 1)); }
        invInterval = f(1 / f(T(s) - T(d)));
        qDiffNext = qPrev = qs;
        const o = omegaOf(q, cosom);
        diffOmega = o.omega;
        diffInvSinom = o.inv;
        state = 2;
        s++;
        accum = retries = 1;
        ftol = baseTol;
      }
      continue;
    }

    const q2 = d3dxQuatMultiply(qs, conj(qPrev));
    if (q2[3] > 0) {
      const ratio = f(f(T(s) - T(d)) * invInterval);
      const qd = Q(d);
      let qEst: Quat;
      if (diffInvSinom === 0) {
        const c0 = f(1 - ratio);
        qEst = [0, 1, 2, 3].map((i) => f(f(c0 * qd[i]!) + f(ratio * qDiffNext[i]!))) as Quat;
      } else {
        const c1 = f(f(Math.sin(f(f(1 - ratio) * diffOmega))) * diffInvSinom);
        const c2 = f(f(Math.sin(f(ratio * diffOmega))) * diffInvSinom);
        qEst = [0, 1, 2, 3].map((i) => f(f(c1 * qd[i]!) + f(c2 * qDiffNext[i]!))) as Quat;
      }
      const w = withinRatioN(qEst, qs, WXYZ, ftol);
      if (w.ok) {
        qPrev = qs;
        const o = omegaOf(q, cosom);
        if (o.inv !== 0 && diffInvSinom === 0) {
          invInterval = f(1 / f(T(s) - T(d)));
          qDiffNext = qs;
          diffOmega = o.omega;
          diffInvSinom = o.inv;
        }
        s++;
        continue;
      }
      if (retries < KAC_LINEAR_COMPRESSION_RETRY) {
        const newRetries = f(w.ratio * retries);
        if (newRetries <= KAC_LINEAR_COMPRESSION_RETRY) {
          const nn = Math.max(retries + 1, Math.ceil(newRetries) >>> 0);
          accum += nn;
          if (accum <= KAC_LINEAR_COMPRESSION_RETRY) {
            retries = nn;
            ftol = f(baseTol * nn);
            qPrev = qs;
            const o = omegaOf(q, cosom);
            invInterval = f(1 / f(T(s) - T(d)));
            qDiffNext = qs;
            diffOmega = o.omega;
            diffInvSinom = o.inv;
            s++;
            continue;
          }
        }
      }
    }
    d++; setQ(d, qPrev, T(s - 1));
    state = 0;
    u--;
  }
  if (state !== 0) { d++; setQ(d, qPrev, T(s - 1)); }
  return fromKeys(k, start, start + d + 1, 4);
}

/** `_OptimizeKeys` on one animation's SRT tracks (inputs are not modified). */
export function optimizeKeys<A extends Omit<KacAnimation, "frame">>(anim: A, opt: OptimizeOptions = {}): A {
  const tol = f(opt.tolerance ?? KAC_LINEAR_COMPRESSION_TOLERANCE);
  const acc: [number, number] = [...(opt.signAccumulators ?? [0, 0])];
  return {
    ...anim,
    scales: optimizeVector(anim.scales, tol, acc),
    translations: optimizeVector(anim.translations, tol, undefined),
    rotations: optimizeRotation(anim.rotations, tol, opt.rsqrt ?? rsqrtExact),
  };
}
