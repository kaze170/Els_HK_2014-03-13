import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { fourcc } from "../../src/shared/formats/kformat.ts";
import { resolveStage0Texture, XET_VERSION, XetFile, xetTextureNames } from "../../src/shared/formats/xet.ts";

/** Preprocessed XET writer (pooled strings, tables pre-sorted like XETProxy::PostProcess). */
function xet(change: [string, string][], anis: { name: string; events: [string, string, number, number][] }[]): XetFile {
  const nEv = anis.reduce((n, a) => n + a.events.length, 0);
  const base = 36 + change.length * 8 + anis.length * 16 + nEv * 16;
  const pool = new Map<string, number>(), blob: number[] = [];
  const str = (s: string) => {
    if (!pool.has(s)) {
      pool.set(s, base + blob.length);
      blob.push(s.length & 255, s.length >> 8);
      for (const c of s) blob.push(c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8);
      blob.push(0, 0);
    }
    return pool.get(s)!;
  };
  const words: number[] = [fourcc("XET "), XET_VERSION, change.length, anis.length, nEv, 0, 0, 0, 0];
  for (const [o, c] of change) words.push(str(o), str(c));
  const f32 = (x: number) => new Uint32Array(new Float32Array([x]).buffer)[0]!;
  let first = 0;
  for (const a of anis) { words.push(str(a.name), 0, 0, (first << 16) | a.events.length); first += a.events.length; }
  for (const a of anis) for (const [o, c, s, e] of a.events) words.push(str(o), str(c), f32(s), f32(e));
  const out = new Uint8Array(base + blob.length);
  new Uint32Array(out.buffer, 0, words.length).set(words);
  out.set(blob, base);
  return new XetFile(out);
}

const all = () => true;

describe("_SetNowTexture stage 0 (XET priority)", () => {
  const ani = xet([], [{ name: "Wait", events: [["FACE.TGA", "BLINK.TGA", 0.1, 0.2]] }]);
  const chg = xet([["BLINK.TGA", "BLINK_RED.TGA"], ["FACE.TGA", "FACE_RED.TGA"]], []);

  test("no XET -> original", () => {
    expect(resolveStage0Texture("Face.tga", {}, "Wait", 0.15, all)).toBe("Face.tga");
  });
  test("AniXET event window is [start, end), case-insensitive names", () => {
    expect(resolveStage0Texture("Face.tga", { aniXet: ani }, "wait", 0.15, all)).toBe("BLINK.TGA");
    expect(resolveStage0Texture("Face.tga", { aniXet: ani }, "Wait", 0.2, all)).toBe("Face.tga");
    expect(resolveStage0Texture("Face.tga", { aniXet: ani }, "Wait", 0.1, all)).toBe("BLINK.TGA");
  });
  test("TexChange applies on top of the animated texture", () => {
    expect(resolveStage0Texture("Face.tga", { aniXet: ani, texChange: chg }, "Wait", 0.15, all)).toBe("BLINK_RED.TGA");
    expect(resolveStage0Texture("Face.tga", { aniXet: ani, texChange: chg }, "Wait", 0.5, all)).toBe("FACE_RED.TGA");
    expect(resolveStage0Texture("Face.tga", { texChange: chg }, "Other", 0, all)).toBe("FACE_RED.TGA");
  });
  test("a change texture that failed to load falls back (NULL in m_vecTexture)", () => {
    const loaded = (n: string) => n !== "BLINK_RED.TGA";
    expect(resolveStage0Texture("Face.tga", { aniXet: ani, texChange: chg }, "Wait", 0.15, loaded)).toBe("BLINK.TGA");
  });
  test("the anim's own AniXET is used only when the model has neither", () => {
    expect(resolveStage0Texture("Face.tga", { animAniXet: ani }, "Wait", 0.15, all)).toBe("BLINK.TGA");
    expect(resolveStage0Texture("Face.tga", { texChange: xet([], []), animAniXet: ani }, "Wait", 0.15, all)).toBe("Face.tga");
    // model AniXET without this animation: pAniData == NULL, so the anim AniXET is consulted
    expect(resolveStage0Texture("Face.tga", { aniXet: xet([], []), animAniXet: ani }, "Wait", 0.15, all)).toBe("BLINK.TGA");
  });
  test("xetTextureNames lists every switchable texture", () => {
    expect(xetTextureNames({ aniXet: ani, texChange: chg }).sort()).toEqual(["BLINK.TGA", "BLINK_RED.TGA", "FACE_RED.TGA"]);
  });

  test.skipIf(!existsSync("data/data001.kom"))("Elsword's face blinks in Wait and changes in ComboZ2", () => {
    const face = new XetFile(new KomAssets().read("Mesh_ElSword_Basic_Face_Sorted.XET")!);
    const at = (anim: string, t: number) => resolveStage0Texture("Elsword_Basic_Face.tga", { aniXet: face }, anim, t, all);
    expect([at("Wait", 0.05), at("Wait", 0.105), at("Wait", 0.2), at("Wait", 0.215), at("ComboZ2", 0.3)]).toEqual([
      "Elsword_Basic_Face.tga", "ELSWORD_BASIC_FACE_EYECLOSE1.TGA", "ELSWORD_BASIC_FACE_EYECLOSE2.TGA", "Elsword_Basic_Face.tga",
      "ELSWORD_BASIC_FACE_COMBAT_SPECIALATTACK.TGA",
    ]);
  });
});
