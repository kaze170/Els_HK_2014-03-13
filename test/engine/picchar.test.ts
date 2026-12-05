import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Vec3 } from "../../src/shared/engine/linemap.ts";
import {
  AlignType, DAMAGE_PIC_CHARS, damageNumber, PIC_CHARS, PicChar, PicChars, picCharGroupTextures, picCharParticles, picCharTextureNames,
} from "../../src/shared/engine/picchar.ts";
import { loadParticleSystems, type ParticleSystems } from "../../src/shared/engine/particles.ts";
import { msvcRand, ParticleEngine } from "../../src/shared/engine/particlesim.ts";

const KOM = existsSync("data/data001.kom");

describe("CKTDGPicChar groups (LoadPicCharGroup)", () => {
  test("a group opens <group><c>.dds for c = 32..124", () => {
    const m = picCharGroupTextures("PC_");
    expect(m.size).toBe(93);
    expect(m.get(32)).toBe("PC_ .dds");
    expect(m.get(48)).toBe("PC_0.dds");
    expect(m.get(124)).toBe("PC_|.dds");
    expect(m.has(125)).toBe(false);
  });
  test("a char list opens only its characters, keyed by code", () => {
    const m = picCharGroupTextures("HQ_Combo_", "0123456789;");
    expect([...m.keys()]).toEqual([48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 59]);
    expect(m.get(59)).toBe("HQ_Combo_;.dds");
  });
  test("CX2Data's fonts", () => {
    expect(PIC_CHARS.damage).toEqual({ group: "PC_", sequence: "PicCharDamage", width: 30 });
    expect(PIC_CHARS.red.width).toBe(26);
    expect(picCharParticles(DAMAGE_PIC_CHARS).map((p) => p.sequence)).toEqual(["PicCharDamage", "PicCharRed", "PicCharBlue", "PicCharGreen", "PicCharYellow"]);
    // a stage also drives CX2ComboManager's combo font
    expect(picCharParticles().map((p) => p.sequence)).toEqual(["PicCharDamage", "PicCharRed", "PicCharBlue", "PicCharGreen", "PicCharYellow", "ComboPicChar"]);
    // the five damage fonts share the PC_ group (+ the 11 HQ_Combo_ files)
    expect(picCharTextureNames(DAMAGE_PIC_CHARS).length).toBe(93);
    expect(picCharTextureNames().length).toBe(104);
    expect(picCharTextureNames(["gameScore", "comboBig"]).length).toBe(21);
  });
  test("damageNumber: truncated, red for critical / double attacks, none for 0", () => {
    expect(damageNumber(123.9, false)).toEqual({ font: "damage", text: 123 });
    expect(damageNumber(50, true)).toEqual({ font: "red", text: 50 });
    expect(damageNumber(0, false)).toBeUndefined();
    expect(damageNumber(-3, true)).toBeUndefined();
  });
});

describe.skipIf(!KOM)("CKTDGPicChar on the UI-major templets (game data)", () => {
  let systems: ParticleSystems;
  let has: (n: string) => boolean;
  const load = async () => {
    if (systems) return;
    const { KomAssets } = await import("../../src/node/komassets.ts");
    const a = new KomAssets();
    systems = loadParticleSystems((n) => a.read(n));
    has = (n) => a.has(n);
  };
  const font = async (id: keyof typeof PIC_CHARS = "damage") => {
    await load();
    const engine = new ParticleEngine(systems, msvcRand(1));
    return { engine, pc: PicChar.fromDef(engine, PIC_CHARS[id], has) };
  };
  const xs = (pc: PicChar) => pc.seq!.particles.map((p) => p.pos[0]);

  test("the damage templets: 40×40 billboards on layer 21, gold / red", async () => {
    await load();
    for (const q of picCharParticles()) expect(systems.systems.uiMajor.has(q.sequence)).toBe(true);
    const t = systems.systems.uiMajor.get("PicCharDamage")!;
    expect(t.layer).toBe(21);
    expect(t.lifetime).toEqual([0.800000011920929, 0.800000011920929]);
    expect(t.emitRate).toEqual([0, 0]);
    expect(systems.systems.uiMajor.get("PicCharRed")!.lifetime[0]).toBe(1.5);
  });

  test("textures: one per character code whose file exists (case-insensitive)", async () => {
    const { pc } = await font();
    const tex = pc.seq!.textures;
    expect(tex.get(48)).toBe("PC_0.dds");
    expect(tex.get("M".charCodeAt(0))).toBe("PC_M.dds");
    expect(tex.get("i".charCodeAt(0))).toBe("PC_i.dds"); // PC_I.dds
    expect(tex.get("!".charCodeAt(0))).toBe("PC_!.dds");
    expect(tex.has(32)).toBe(false); // no PC_ .dds
    expect(tex.has("?".charCodeAt(0))).toBe(false);
  });

  test("DrawText(int) AT_CENTER: one particle per digit, width 30, centred on pos", async () => {
    const { pc } = await font();
    pc.drawText(123.7, [100, 200, 5], [1, 0.5, 0], AlignType.AT_CENTER);
    const ps = pc.seq!.particles;
    expect(ps.map((p) => p.textureID)).toEqual([49, 50, 51]);
    expect(xs(pc)).toEqual([55, 85, 115]);
    // dir.y = 0: the line stays level
    expect(ps.map((p) => p.pos[1])).toEqual([200, 200, 200]);
    expect(ps.map((p) => p.pos[2])).toEqual([5, 5, 5]);
    // the templet's time-0 events: 40×40, gold
    expect(ps[0]!.size.slice(0, 2)).toEqual([40, 40]);
    expect(ps[0]!.color[0]).toBe(1);
    expect(ps[0]!.color[1]).toBeCloseTo(0.8, 5);
    expect(pc.log.at(-1)!.text).toBe("123");
  });

  test("AT_LEFT / AT_RIGHT and a reversed line direction", async () => {
    const { pc } = await font();
    pc.drawText("12", [0, 0, 0], [1, 0, 0], AlignType.AT_LEFT);
    expect(xs(pc)).toEqual([0, 30]);
    const r = await font();
    r.pc.drawText("12", [0, 0, 0], [1, 0, 0], AlignType.AT_RIGHT);
    expect(xs(r.pc)).toEqual([-60, -30]);
    const b = await font();
    b.pc.drawText("12", [0, 0, 0], [-1, 0, 0], AlignType.AT_CENTER);
    expect(xs(b.pc)).toEqual([30, 0]);
  });

  test("width -1 takes the particle's size.x; the red font is 26 wide", async () => {
    const { engine } = await font();
    const pc = new PicChar(engine, "uiMajor", "PicCharDamage", picCharGroupTextures("PC_"), { width: -1 });
    pc.drawText("12", [0, 0, 0], [1, 0, 0], AlignType.AT_LEFT);
    expect(xs(pc)).toEqual([0, 40]);
    const red = await font("red");
    red.pc.drawText("12", [0, 0, 0], [1, 0, 0], AlignType.AT_LEFT);
    expect(xs(red.pc)).toEqual([0, 26]);
    expect(red.pc.seq!.particles[0]!.color.slice(0, 3)).toEqual([1, 0, 0]);
  });

  test("undrawn characters still take a cell", async () => {
    const { pc } = await font();
    pc.drawText("HP+ 12", [0, 0, 0], [1, 0, 0], AlignType.AT_LEFT);
    const ps = pc.seq!.particles;
    expect(ps.length).toBe(6);
    expect(ps[3]!.textureID).toBe(32);
    expect(pc.seq!.textures.has(32)).toBe(false);
    expect(ps[4]!.pos[0]).toBe(120);
  });

  test("SetColor overrides each new particle's colour", async () => {
    const { pc } = await font("techPoint");
    pc.drawText(7, [0, 0, 0], [1, 0, 0], AlignType.AT_LEFT);
    expect(pc.seq!.particles[0]!.color).toEqual([1, 0, 0, 1]);
  });

  test("gap time: the first character now, the rest one per gap in OnFrameMove", async () => {
    const { pc } = await font();
    pc.drawText("123", [0, 0, 0], [1, 0, 0], AlignType.AT_CENTER, 0.1);
    expect(xs(pc)).toEqual([-45]);
    expect(pc.pending).toBe(1);
    pc.onFrameMove(0.05);
    expect(pc.seq!.particles.length).toBe(1);
    pc.onFrameMove(0.06);
    expect(xs(pc)).toEqual([-45, -15]);
    pc.onFrameMove(0.1);
    expect(xs(pc)).toEqual([-45, -15, 15]);
    pc.onFrameMove(0.1);
    expect(pc.pending).toBe(0);
    expect(pc.seq!.particles.length).toBe(3);
  });

  test("the numbers hop up, squash and fade out over the templet's lifetime", async () => {
    const { engine, pc } = await font();
    pc.drawText(5, [0, 100, 0], [1, 0, 0], AlignType.AT_LEFT);
    const p = pc.seq!.particles[0]!;
    const ys: number[] = [];
    for (let i = 0; i < 16; i++) { engine.step(1 / 60); ys.push(p.pos[1]); }
    expect(Math.max(...ys)).toBeGreaterThan(130);
    for (let i = 0; i < 18; i++) engine.step(1 / 60); // ~0.57 s: past the 0.5 s fade start
    expect(p.color[3]).toBeLessThan(1);
    for (let i = 0; i < 20; i++) engine.step(1 / 60);
    expect(pc.seq!.particles.length).toBe(0);
    // the font's sequence lives on (emit rate 0, no trigger)
    expect(pc.seq!.deleted).toBe(false);
    expect(engine.live.uiMajor).toContain(pc.seq!);
  });

  test("PicChars: CX2Data's damage fonts on one engine", async () => {
    await load();
    const engine = new ParticleEngine(systems, msvcRand(1));
    const pcs = new PicChars(engine, DAMAGE_PIC_CHARS, has);
    expect([...pcs.fonts.keys()]).toEqual(["damage", "red", "blue", "green", "yellow"]);
    pcs.draw("green", "HP+ 30", [0, 0, 0] as Vec3, [1, 0, 0]);
    expect(pcs.get("green")!.seq!.particles.length).toBe(6);
    expect(engine.live.uiMajor.length).toBe(5);
  });
});
