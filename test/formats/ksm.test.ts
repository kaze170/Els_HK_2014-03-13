import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fvfLayout, ksmChildren, parseKac, parseKme, parseKsm } from "../../src/shared/formats/ksm.ts";

const RAW = "assets/raw";
const read = (f: string) => new Uint8Array(readFileSync(`${RAW}/${f}`));

describe("FVF", () => {
  test("D3DXGetFVFVertexSize equivalents", () => {
    expect(fvfLayout(0x112).stride).toBe(32); // XYZ|NORMAL|TEX1
    expect(fvfLayout(0x12).stride).toBe(24);
    expect(fvfLayout(0x152).stride).toBe(36); // D3DFVF_MESHVERTEX
    expect(fvfLayout(0x152).texcoords).toEqual([{ offset: 28, size: 2 }]);
    expect(fvfLayout(0x1018 | 0x100).blendWeights).toBe(3); // XYZB3|LASTBETA_UBYTE4|NORMAL|TEX1
  });
});

describe("KAC", () => {
  test("packed keys: deltas, NOCHANGE_NOKEY", () => {
    // one keyframed set, one animation (frame 0), two keys
    const keys = [
      { t: 0, ty: 0x7f, v: [2, 2, 2, 1, 2, 3, 0, 0, 0, 1] },
      { t: 160, ty: 0x80 | 0x08, v: [5] }, // only x translation; no scale/rotation key emitted
    ];
    const floats = keys.flatMap((k) => k.v);
    const animSize = 8 + 5 * keys.length + 4 * floats.length;
    const setOff = 16;
    const total = setOff + 24 + 4 + animSize;
    const b = new Uint8Array(total);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 0x2043414b, true);
    dv.setUint32(4, 0x100, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, setOff, true);
    dv.setUint32(setOff + 4, 0, true); // keyframed
    dv.setFloat64(setOff + 8, 4800, true);
    dv.setUint32(setOff + 20, 1, true);
    dv.setUint32(setOff + 24, animSize, true);
    let p = setOff + 28;
    dv.setInt32(p, 0, true);
    dv.setUint32(p + 4, keys.length, true);
    p += 8;
    for (const k of keys) { dv.setFloat32(p, k.t, true); b[p + 4] = k.ty; p += 5; }
    for (const f of floats) { dv.setFloat32(p, f, true); p += 4; }
    const kac = parseKac(b, 1);
    const a = kac.sets[0]!.animations[0]!;
    expect(kac.sets[0]!.ticksPerSecond).toBe(4800);
    expect([...a.scales.times]).toEqual([0]);
    expect([...a.translations.times]).toEqual([0, 160]);
    expect([...a.translations.values]).toEqual([1, 2, 3, 5, 2, 3]);
    expect([...a.rotations.values]).toEqual([0, 0, 0, 1]);
  });
});

describe.skipIf(!existsSync(`${RAW}/Motion_Elsword_Buff_NPC.X`))("client KSM / KME", () => {
  test("Motion_Elsword_Buff_NPC.X", () => {
    const k = parseKsm(read("Motion_Elsword_Buff_NPC.X"));
    expect(k.frames.length).toBe(84);
    expect(k.frames[0]!.name).toBe("Scene_Root");
    expect(ksmChildren(k, k.frames[0]!).map((f) => f.name)).toEqual(["Particle_View_01", "Bip01", "Lire_Face", "Lire_hair", "ubody", "lbody", "hand", "foot"]);
    const ubody = k.frames.find((f) => f.name === "ubody")!.mesh!;
    expect([ubody.fvf, ubody.numVertices, ubody.numFaces, ubody.bones.length]).toEqual([0x112, 698, 664, 11]);
    expect(ubody.materials[0]!.texture).toBe("mapel.tga");
    expect(k.animation!.sets.map((s) => s.name)).toEqual(["Buff"]);
  });

  test("Elder_Village_Bank_alpa.Y", () => {
    const m = parseKme(read("Elder_Village_Bank_alpa.Y"));
    expect([m.numVertices, m.numFaces, m.layout.stride]).toEqual([48, 28, 36]);
    expect(m.materials.map((x) => x.texture)).toEqual(["ruben_chonjang_walltile.dds", "ruben_weapon_gidung_alpa.dds"]);
  });
});
