/**
 * Differential check of kacopt.ts `optimizeKeys` against x2.exe's own _OptimizeKeys
 * (tools/kac/optoracle.py). Bit-exact comparison of the surviving keys.
 *
 *   bun test/kac/compare.ts [--files N] [--synthetic N] [--seed S]
 *
 * Real tracks come from KSM animation controllers in data/*.kom (unpacked exactly as the client's
 * _UnpackKeys does); synthetic tracks stress the edge cases (unordered/duplicate/negative times,
 * sign changes in scale, near-constant runs, slerp arcs, antipodal quaternions).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KomAssets } from "../../src/node/komassets.ts";
import { optimizeKeys } from "../../src/shared/formats/kacopt.ts";
import { isKsm, parseKsm, type KacAnimation, type KacTrack } from "../../src/shared/formats/ksm.ts";

const arg = (name: string, def: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const nFiles = arg("files", 60), nSynth = arg("synthetic", 3000);
let seed = arg("seed", 1) >>> 0;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);

type Anim = Omit<KacAnimation, "frame">;
interface Case { label: string; anim: Anim; acc: [number, number] }

const bits = new Uint32Array(1), fl = new Float32Array(bits.buffer);
const toBits = (x: number) => ((fl[0] = x), bits[0]!);
const enc = (t: KacTrack, stride: number) =>
  Array.from(t.times, (time, i) => [toBits(time), ...Array.from(t.values.subarray(i * stride, i * stride + stride), toBits)]);

function track(times: number[], values: number[][]): KacTrack {
  return { times: Float32Array.from(times), values: Float32Array.from(values.flat()) };
}

function synthetic(i: number): Case {
  const n = rnd() < 0.25 ? 41 + Math.floor(rnd() * 160) : 1 + Math.floor(rnd() * 40);
  let t = rnd() < 0.15 ? -2 : 0;
  const times: number[] = [];
  for (let k = 0; k < n; k++) {
    times.push(t);
    t += rnd() < 0.1 ? 0 : 1 + Math.floor(rnd() * 160);
    if (rnd() < 0.03) t = Math.floor(rnd() * 8) * 40; // repeated times scattered across the track
  }
  if (rnd() < 0.1) times.reverse();
  if (rnd() < 0.15) for (let k = times.length - 1; k > 0; k--) { const j = Math.floor(rnd() * (k + 1)); [times[k], times[j]] = [times[j]!, times[k]!]; }
  const mode = Math.floor(rnd() * 4);
  const vec = (base: number, sign: boolean) => {
    const v0 = [rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1].map((x) => base + x), dv = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5];
    return times.map((_, k) => v0.map((x, c) => {
      if (mode === 0) return x; // constant
      if (mode === 1) return x + dv[c]! * k * 0.01; // linear
      if (mode === 2) return x + (rnd() - 0.5) * 2e-3 * Math.max(1, Math.abs(x)); // jitter around tolerance
      return sign && rnd() < 0.2 ? -x : x + Math.sin(k * 0.3 + c) * dv[c]!; // wavy / sign flips
    }));
  };
  const axis = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5];
  const len = Math.hypot(...axis) || 1;
  const w0 = rnd() * 6, dw = rnd() < 0.3 ? 0 : (rnd() - 0.5) * 0.2;
  const rots = times.map((_, k) => {
    let a = (w0 + dw * k) / 2;
    if (mode === 2) a += (rnd() - 0.5) * 2e-3;
    const s = Math.sin(a) / len, q = [axis[0]! * s, axis[1]! * s, axis[2]! * s, Math.cos(a)];
    const sc = rnd() < 0.1 ? 1.5 : 1; // non-unit input quaternions
    return rnd() < 0.2 ? q.map((x) => -x * sc) : q.map((x) => x * sc);
  });
  const acc: [number, number] = rnd() < 0.7 ? [0, 0] : [Math.floor(rnd() * 64), Math.floor(rnd() * 64)];
  return {
    label: `synthetic#${i}`,
    acc,
    anim: {
      scales: track(times, vec(rnd() < 0.5 ? 1 : 0, true)),
      translations: track(times, vec(rnd() * 100, false)),
      rotations: track(times, rots),
    },
  };
}

const cases: Case[] = [];
for (let i = 0; i < nSynth; i++) cases.push(synthetic(i));

const assets = new KomAssets();
const ksmNames = assets.names().filter((n) => /\.x$/i.test(n) && /^motion_/i.test(n));
let used = 0;
for (let i = 0; i < ksmNames.length && used < nFiles; i += Math.max(1, Math.floor(ksmNames.length / nFiles))) {
  const b = assets.read(ksmNames[i]!);
  if (!b || !isKsm(b)) continue;
  const k = parseKsm(b);
  if (!k.animation) continue;
  used++;
  for (const set of k.animation.sets) for (const a of set.animations) cases.push({ label: `${ksmNames[i]}:${set.name}:${a.frame}`, anim: a, acc: [0, 0] });
}

const dir = mkdtempSync(join(tmpdir(), "kacopt-"));
writeFileSync(join(dir, "in.jsonl"), cases.map((c) => JSON.stringify({ s: enc(c.anim.scales, 3), t: enc(c.anim.translations, 3), r: enc(c.anim.rotations, 4), acc: c.acc })).join("\n") + "\n");
const t0 = performance.now();
const r = spawnSync("bash", ["-c", `python3 tools/kac/optoracle.py < ${dir}/in.jsonl > ${dir}/out.jsonl`], { stdio: ["ignore", "inherit", "inherit"] });
if (r.status !== 0) throw new Error(`oracle failed (${r.status})`);
const out = readFileSync(join(dir, "out.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { s: number[][]; t: number[][]; r: number[][] });
console.log(`oracle: ${cases.length} tracks (${used} KSM files) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);

let same = 0, rawKeys = 0, keptKeys = 0;
const diffs: string[] = [];
cases.forEach((c, i) => {
  const mine = optimizeKeys(c.anim, { signAccumulators: c.acc });
  const o = out[i]!;
  const parts = [["s", enc(mine.scales, 3)], ["t", enc(mine.translations, 3)], ["r", enc(mine.rotations, 4)]] as const;
  let bad = "";
  for (const [k, m] of parts) {
    const ref = o[k];
    if (JSON.stringify(m) !== JSON.stringify(ref)) {
      bad = `${k}: ${m.length} keys vs oracle ${ref.length}`;
      for (let j = 0; j < Math.min(m.length, ref.length); j++) {
        if (JSON.stringify(m[j]) !== JSON.stringify(ref[j])) { bad += `; first diff at key ${j}: ${JSON.stringify(m[j])} vs ${JSON.stringify(ref[j])}`; break; }
      }
      break;
    }
  }
  if (bad) diffs.push(`${c.label}: ${bad}`);
  else same++;
  if (!c.label.startsWith("synthetic")) {
    rawKeys += c.anim.scales.times.length + c.anim.translations.times.length + c.anim.rotations.times.length;
    keptKeys += o.s.length + o.t.length + o.r.length;
  }
});
// --fixture PATH: keep a small, varied sample (inputs + oracle outputs) for test/formats/kacopt.test.ts
const fixIdx = process.argv.indexOf("--fixture");
if (fixIdx > 0) {
  const pick: number[] = [];
  const want = (pred: (c: Case, i: number) => boolean, n: number) => {
    for (let i = 0; i < cases.length && n > 0; i++) if (!pick.includes(i) && pred(cases[i]!, i)) { pick.push(i); n--; }
  };
  const unordered = (t: Float32Array) => t.some((x, j) => j > 0 && x < t[j - 1]!);
  const len = (c: Case) => c.anim.scales.times.length + c.anim.translations.times.length + c.anim.rotations.times.length;
  want((c) => unordered(c.anim.scales.times) && c.anim.scales.times.length > 40 && len(c) < 250, 3);
  want((c) => unordered(c.anim.scales.times) && len(c) < 90, 6);
  want((c) => (c.acc[0] !== 0 || c.acc[1] !== 0) && len(c) < 90, 8);
  want((c) => c.label.startsWith("synthetic") && c.anim.rotations.times.length > 20 && len(c) < 120, 10);
  want((c) => !c.label.startsWith("synthetic") && c.anim.rotations.times.length > 10 && len(c) < 100, 10);
  const fixture = pick.map((i) => ({ label: cases[i]!.label, acc: cases[i]!.acc, in: { s: enc(cases[i]!.anim.scales, 3), t: enc(cases[i]!.anim.translations, 3), r: enc(cases[i]!.anim.rotations, 4) }, out: out[i] }));
  writeFileSync(process.argv[fixIdx + 1]!, JSON.stringify(fixture) + "\n");
  console.log(`fixture: ${fixture.length} cases -> ${process.argv[fixIdx + 1]}`);
}
console.log(`${same}/${cases.length} identical; real tracks keep ${keptKeys}/${rawKeys} keys (${((100 * keptKeys) / Math.max(1, rawKeys)).toFixed(1)}%)`);
for (const d of diffs.slice(0, 15)) console.log("  " + d);
if (diffs.length) process.exitCode = 1;
