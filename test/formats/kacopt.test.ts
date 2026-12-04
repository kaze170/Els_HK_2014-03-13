import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { d3dxQuatMultiply, d3dxQuatNormalize, msvcSort, optimizeKeys } from "../../src/shared/formats/kacopt.ts";
import type { KacTrack } from "../../src/shared/formats/ksm.ts";

// Inputs and expected outputs recorded from x2.exe's own _OptimizeKeys under Unicorn
// (bun test/kac/compare.ts --fixture test/formats/fixtures/kacopt.json).
interface Fix { label: string; acc: [number, number]; in: Rec; out: Rec }
interface Rec { s: number[][]; t: number[][]; r: number[][] }
const fixtures = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/kacopt.json"), "utf8")) as Fix[];

const u = new Uint32Array(1), fl = new Float32Array(u.buffer);
const fromBits = (b: number) => ((u[0] = b), fl[0]!);
const toBits = (x: number) => ((fl[0] = x), u[0]!);
const dec = (keys: number[][], stride: number): KacTrack => ({
  times: Float32Array.from(keys, (k) => fromBits(k[0]!)),
  values: Float32Array.from(keys.flatMap((k) => k.slice(1, 1 + stride).map(fromBits))),
});
const enc = (t: KacTrack, stride: number) =>
  Array.from(t.times, (time, i) => [toBits(time), ...Array.from(t.values.subarray(i * stride, i * stride + stride), toBits)]);

describe("kacopt (_OptimizeKeys, bit-exact vs x2.exe)", () => {
  test("fixture covers the interesting paths", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(30);
    expect(fixtures.some((f) => f.acc[0] || f.acc[1])).toBe(true);
    expect(fixtures.some((f) => !f.label.startsWith("synthetic"))).toBe(true);
  });
  for (const f of fixtures) {
    test(f.label, () => {
      const got = optimizeKeys({ scales: dec(f.in.s, 3), translations: dec(f.in.t, 3), rotations: dec(f.in.r, 4) }, { signAccumulators: f.acc });
      expect(enc(got.scales, 3)).toEqual(f.out.s);
      expect(enc(got.translations, 3)).toEqual(f.out.t);
      expect(enc(got.rotations, 4)).toEqual(f.out.r);
    });
  }

  test("sticky sign accumulator: a negative-x flag in the initial value blocks scale merging", () => {
    const scales: KacTrack = { times: Float32Array.of(0, 10, 20, 30), values: Float32Array.of(1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1) };
    const empty: KacTrack = { times: new Float32Array(0), values: new Float32Array(0) };
    const a = { scales, translations: empty, rotations: empty };
    expect(optimizeKeys(a).scales.times.length).toBe(2); // first + last
    expect(optimizeKeys(a, { signAccumulators: [0x2, 0] }).scales.times.length).toBe(4); // nothing merged
  });

  test("d3dx quaternion primitives", () => {
    // d3dx9_43 SSE results (tools/d3dx/mathoracle.py)
    expect(d3dxQuatNormalize([1, 2, 3, 4]).map(toBits)).toEqual([0.18257418274879456, 0.3651483654975891, 0.547722578048706, 0.7302967309951782].map(toBits));
    expect(d3dxQuatMultiply([0.1, 0.2, 0.3, 0.9].map(Math.fround) as never, [-0.5, 0.1, 0.7, 0.2].map(Math.fround) as never).map(toBits))
      .toEqual([-0.5399999618530273, 0.3499999940395355, 0.5799999833106995, -1.4901161193847656e-8].map(toBits));
  });

  test("msvcSort orders like std::sort", () => {
    const a = Array.from({ length: 300 }, (_, i) => ((i * 7919) % 101) / 4);
    msvcSort(a, (x, y) => x < y);
    expect(a).toEqual([...a].sort((x, y) => x - y));
  });
});
