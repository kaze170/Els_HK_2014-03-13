import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { ByteSink, inflateInto, inflateRaw } from "../../src/shared/formats/inflate.ts";

function rng(seed: number) {
  return () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) / (1 << 24);
}

function sample(n: number, seed: number): Uint8Array {
  const r = rng(seed);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    // mixture of runs, repeats and noise so all block types and long distances show up
    const k = r();
    b[i] = k < 0.3 ? 65 + (i % 7) : k < 0.6 && i > 1000 ? b[i - 1000 - Math.floor(r() * 900)]! : Math.floor(r() * 256);
  }
  return b;
}

describe("inflate", () => {
  for (const level of [0, 1, 6, 9]) {
    test(`matches node:zlib, level ${level}`, () => {
      for (const [n, seed] of [[0, 1], [1, 2], [300, 3], [70000, 4], [200000, 5]] as const) {
        const raw = sample(n, seed);
        const z = deflateRawSync(raw, { level });
        expect(Buffer.from(inflateRaw(new Uint8Array(z))).equals(Buffer.from(raw))).toBe(true);
      }
    });
  }

  test("dictionary (history) as used by MSZIP blocks", () => {
    const a = sample(32768, 7), b = sample(20000, 7).map((x, i) => (i % 3 ? x : a[i]!));
    const zb = new Uint8Array(deflateRawSync(b, { dictionary: a }));
    const out = new ByteSink();
    out.reserve(a.length);
    out.buf.set(a);
    out.len = a.length;
    inflateInto(zb, 0, zb.length, out, 0);
    expect(Buffer.from(out.bytes().subarray(a.length)).equals(Buffer.from(b))).toBe(true);
  });

  test("stored blocks without NLEN (.x MSZIP dialect)", () => {
    // BFINAL=1, BTYPE=00, then LEN only
    const payload = [1, 2, 3, 4, 5];
    const src = new Uint8Array([0x01, payload.length, 0, ...payload]);
    const out = new ByteSink();
    inflateInto(src, 0, src.length, out, 0, { storedWithoutNlen: true });
    expect([...out.bytes()]).toEqual(payload);
    expect(() => inflateInto(src, 0, src.length, new ByteSink(), 0)).toThrow();
  });
});
