import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  COMBO_INTERJECTIONS, COMBO_PARTICLES, comboDamageStep, ComboManager, comboScore, GameScore, interjectionIndex,
} from "../../src/shared/engine/combomanager.ts";
import { loadParticleSystems, type ParticleSystems } from "../../src/shared/engine/particles.ts";
import { buildScreenParticleBatches, msvcRand, ParticleEngine, PARTICLE_VERTEX_STRIDE, screenViewProj } from "../../src/shared/engine/particlesim.ts";
import { PicChar, PIC_CHARS } from "../../src/shared/engine/picchar.ts";
import { ParticleType } from "../../src/shared/formats/particle.ts";

const KOM = existsSync("data/data001.kom");

describe("CX2ComboManager formulas", () => {
  test("combo damage per hit: ceil( damage / ( 400 + ( level + 5 ) x 60 ) ), PvP x 6", () => {
    expect(comboDamageStep(927, 10)).toBe(1); // 927 / 1300
    expect(comboDamageStep(1300, 10)).toBe(1);
    expect(comboDamageStep(1301, 10)).toBe(2);
    expect(comboDamageStep(5000, 1)).toBe(7); // 5000 / 760
    expect(comboDamageStep(927, 10, true)).toBe(2); // 927 / 490
    expect(comboDamageStep(0, 10)).toBe(0);
    expect(comboDamageStep(500, 0)).toBe(0);
  });
  test("score: ceil( n / 5 ) x n (DUNGEON_RANK_NEW)", () => {
    expect([1, 2, 5, 6, 10, 11, 20].map(comboScore)).toEqual([1, 2, 5, 12, 20, 33, 80]);
    expect(comboScore(0)).toBe(0);
  });
  test("interjections: 13 bands from 5 to 200+, each once per combo", () => {
    expect(COMBO_INTERJECTIONS.length).toBe(13);
    expect(COMBO_PARTICLES.length).toBe(14);
    expect(interjectionIndex(4, 0)).toBe(-1);
    expect(interjectionIndex(5, 0)).toBe(0);
    expect(interjectionIndex(9, 1)).toBe(-1); // Good already shown
    expect(interjectionIndex(10, 1)).toBe(1);
    expect(interjectionIndex(29, 0)).toBe(3); // Delux skips Good..Great when the jump is large
    expect(interjectionIndex(199, 12)).toBe(-1);
    expect(interjectionIndex(5000, 12)).toBe(12);
    expect(COMBO_INTERJECTIONS[12]!.name).toBe("NewComboEvil");
  });
  test("AddCombo / OnFrameMove: counts, resets after 1.3 s, records combos of 2+ and adds the score 0.5 s later", () => {
    const gs = new GameScore();
    const c = new ComboManager(gs);
    c.setMyUnit(undefined, undefined);
    for (let i = 0; i < 6; i++) { c.addCombo(1000, 10); c.onFrameMove(0.5); }
    expect(c.comboNum).toBe(6);
    expect(c.comboScore).toBe(12);
    // no particles / font: the combo damage is only counted with a font (DrawText branch)
    expect(c.comboDamage).toBe(0);
    // m_fTime is 0.5 now; it must reach 1.3 (8 frames of 0.1, float steps: allow 9) and the next frame resets
    let frames = 0;
    while (c.comboNum && frames < 20) { c.onFrameMove(0.1); frames++; }
    expect(frames).toBeGreaterThanOrEqual(9);
    expect(frames).toBeLessThanOrEqual(10);
    expect(c.comboNum).toBe(0);
    expect(c.comboCounts).toEqual([6]);
    expect(c.comboScoreFull).toBe(12);
    expect(gs.score).toBe(0);
    expect(gs.queued).toBe(1);
    gs.onFrameMove(0.4);
    expect(gs.score).toBe(0);
    gs.onFrameMove(0.2);
    expect(gs.score).toBe(12);
    // a single hit is not recorded
    c.addCombo(1000, 10);
    for (let t = 0; t < 1.6; t += 0.1) c.onFrameMove(0.1);
    expect(c.comboCounts).toEqual([6]);
    expect(c.comboScoreFull).toBe(13);
  });
  test("a unit that is not mine counts hits but keeps no combo damage or score", () => {
    const c = new ComboManager();
    c.addCombo(99999, 10);
    c.addCombo(99999, 10);
    expect(c.comboNum).toBe(2);
    expect(c.comboDamage).toBe(0);
    expect(c.comboScore).toBe(0);
  });
  test("screenViewProj: pixel (x + 0.5) maps to NDC like D3D9's RHW pixels", () => {
    const m = screenViewProj([1024, 768]);
    const ndc = (x: number, y: number) => [x * m[0]! + m[12]!, y * m[5]! + m[13]!];
    expect(ndc(-0.5, -0.5)[0]).toBeCloseTo(-1);
    expect(ndc(-0.5, -0.5)[1]).toBeCloseTo(1);
    const [x, y] = ndc(1023.5, 767.5);
    expect(x).toBeCloseTo(1);
    expect(y).toBeCloseTo(-1);
  });
});

describe.skipIf(!KOM)("CX2ComboManager on the game-major templets (game data)", () => {
  let systems: ParticleSystems;
  let has: (n: string) => boolean;
  const load = async () => {
    if (systems) return;
    const { KomAssets } = await import("../../src/node/komassets.ts");
    const a = new KomAssets();
    systems = loadParticleSystems((n) => a.read(n));
    has = (n) => a.has(n);
  };
  const make = async () => {
    await load();
    const engine = new ParticleEngine(systems, msvcRand(3));
    const font = PicChar.fromDef(engine, PIC_CHARS.combo, has);
    const c = new ComboManager();
    c.setMyUnit(engine, font);
    return { engine, font, c };
  };

  test("the templets: PT_2D_PLANE on layer 21, resolution converted", async () => {
    await load();
    for (const n of COMBO_PARTICLES) {
      const t = systems.systems.gameMajor.get(n)!;
      expect(t).toBeDefined();
      expect(t.particleType).toBe(ParticleType.PT_2D_PLANE);
      expect(t.layer).toBe(21);
      expect(t.resolutionConvert).toBe(true);
    }
    expect(systems.systems.uiMajor.get("ComboPicChar")!.particleType).toBe(ParticleType.PT_2D_PLANE);
  });

  test("SetMyUnit makes the 14 sequences idle; AddCombo shows DAMAGE, the right-aligned points and the interjections", async () => {
    const { engine, font, c } = await make();
    expect(engine.live.gameMajor.length).toBe(14);
    expect(engine.live.gameMajor.every((s) => s.particles.length === 0)).toBe(true);
    const damage = engine.live.gameMajor.find((s) => s.name === "NewComboDamage")!;
    c.addCombo(1301, 10); // +2
    expect(damage.particles.length).toBe(1);
    expect(c.comboDamage).toBe(2);
    expect(font.seq!.particles.length).toBe(1);
    // AT_RIGHT at x -100: one digit, one 30-wide cell left of it
    expect(font.seq!.particles[0]!.pos[0]).toBeCloseTo(-130);
    c.addCombo(1300 * 3, 10); // +3 -> 5: Good
    expect(c.comboCount).toBe(1);
    const good = engine.live.gameMajor.find((s) => s.name === "NewComboGood")!;
    expect(good.particles.length).toBe(1);
    c.addCombo(1300 * 9, 10); // +9 -> 14: Nice replaces Good
    expect(good.particles.length).toBe(0);
    expect(engine.live.gameMajor.find((s) => s.name === "NewComboNice")!.particles.length).toBe(1);
    expect(font.seq!.particles.length).toBe(2); // "14", the previous number cleared
    expect(c.events.filter((e) => e.kind === "interjection").map((e) => e.name)).toEqual(["NewComboGood", "NewComboNice"]);
    // DAMAGE goes 0.7 s after the combo ends
    for (let t = 0; t < 1.35; t += 1 / 60) { c.onFrameMove(1 / 60); engine.step(1 / 60); }
    expect(c.comboNum).toBe(0);
    expect(damage.particles.length).toBe(1);
    for (let t = 0; t < 0.75; t += 1 / 60) { c.onFrameMove(1 / 60); engine.step(1 / 60); }
    expect(damage.particles.length).toBe(0);
  });

  test("RHW batches: the DAMAGE label at (180, 353) x the resolution scale, 87 x 98 scaled, integer - 0.5 corners", async () => {
    const { engine, c } = await make();
    c.addCombo(1000, 10);
    const damage = engine.live.gameMajor.find((s) => s.name === "NewComboDamage")!;
    damage.particles[0]!.crash = [0, 0, 0];
    const [b] = buildScreenParticleBatches(damage, [2048, 1536]);
    expect(b!.count).toBe(1);
    const f = new Float32Array(b!.vertices);
    const vert = (i: number) => {
      const o = i * (PARTICLE_VERTEX_STRIDE / 4);
      return [f[o]!, f[o + 1]!, f[o + 4]!, f[o + 5]!];
    };
    const p = damage.particles[0]!;
    const cx = p.pos[0] * 2, cy = p.pos[1] * 2, hx = p.size[0], hy = p.size[1];
    // v1: (-x, +y) samples (0, 1); v6: (+x, -y) samples (1, 0)
    expect(vert(0)).toEqual([Math.trunc(cx - hx) - 0.5, Math.trunc(cy + hy) - 0.5, 0, 1]);
    expect(vert(5)).toEqual([Math.trunc(cx + hx) - 0.5, Math.trunc(cy - hy) - 0.5, 1, 0]);
    expect(p.pos[0]).toBeCloseTo(180, 0);
    expect(p.pos[1]).toBeCloseTo(353, 0);
    // a 3D sequence gives no screen batches
    const pc = engine.live.uiMajor[0];
    if (pc) expect(buildScreenParticleBatches({ ...pc, particleType: ParticleType.PT_3D_PLANE } as never)).toEqual([]);
  });
});
