import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { ItemGrade, ItemType, KIM_MAGIC, KIM_SETDATA_SIZE, KIM_TEMPLET_SIZE, KIM_VERSION, KimFile, UseType } from "../../src/shared/formats/kim.ts";

/** Minimal KFileSerializer: header, id table, templets, set ids, sets, then a blob. */
function buildKim() {
  const N = 2, M = 1;
  const base = 16 + N * (4 + KIM_TEMPLET_SIZE) + M * (4 + KIM_SETDATA_SIZE);
  const blob: number[] = [];
  const at = () => base + blob.length;
  const u32 = (v: number) => { blob.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, v >>> 24); };
  const wstr = (s: string) => { const o = at(); blob.push(s.length & 255, s.length >> 8); for (const c of s) blob.push(c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8); blob.push(0, 0); while (blob.length % 4) blob.push(0); return o; };
  const name = wstr("劍"), model = wstr("Mesh_Sword.X"), bone = wstr("Bip01_R_Hand"), setName = wstr("Set");
  const stat = at(); [10, 20, 30, 40, 50].forEach((f) => u32(new Uint32Array(new Float32Array([f]).buffer)[0]!));
  const sock = at(); u32(2); u32(111); u32(-5 >>> 0);
  const mesh = at(); u32(1); u32((model | 0x80000000) >>> 0); u32(bone);
  const vec = at(); [1.5, 2, 3].forEach((f) => u32(new Uint32Array(new Float32Array([f]).buffer)[0]!));
  const extra = at(); u32(2); u32(vec); /* scale for unit 2 */ u32(1); u32(0xff112233); /* slash tip */
  const ids = at(); u32(2); u32(100); u32(200);
  const parts = at(); u32(3); u32(2); u32(7); u32(3); u32(8); u32(3); u32(9);
  const buf = new Uint8Array(base + blob.length), dv = new DataView(buf.buffer);
  dv.setUint32(0, KIM_MAGIC, true); dv.setUint32(4, KIM_VERSION, true); dv.setUint32(8, N, true); dv.setUint32(12, M, true);
  dv.setUint32(16, 100, true); dv.setUint32(20, 200, true);
  const t0 = 16 + 4 * N;
  for (const [i, id] of [100, 200].entries()) {
    const o = t0 + i * KIM_TEMPLET_SIZE;
    dv.setUint32(o, id, true);
    dv.setUint32(o + 4, (1 << 0) | (UseType.ATTACH_ANIM << 8) | (ItemType.WEAPON << 16) | (ItemGrade.RARE << 20), true);
    dv.setInt16(o + 164, -1, true);
    if (i === 0) {
      dv.setUint32(o + 44, name, true); dv.setUint32(o + 80, model, true); dv.setUint32(o + 128, stat, true);
      dv.setUint32(o + 140, sock, true); dv.setUint32(o + 148, mesh, true); dv.setUint32(o + 152, extra, true);
      dv.setUint8(o + 183, 1); dv.setUint8(o + 187, 1); dv.setUint8(o + 173, 35);
    }
  }
  const s0 = t0 + N * KIM_TEMPLET_SIZE;
  dv.setUint32(s0, 7, true);
  dv.setUint32(s0 + 4, 7, true); dv.setInt32(s0 + 8, 40, true); dv.setUint32(s0 + 12, setName, true); dv.setUint32(s0 + 16, ids, true); dv.setUint32(s0 + 20, parts, true);
  buf.set(blob, base);
  return buf;
}

describe("Item.kim", () => {
  test("templet / set accessors on a synthetic table", () => {
    const kim = new KimFile(buildKim());
    expect(kim.getItemTemplet(150)).toBeUndefined();
    const t = kim.getItemTemplet(100)!;
    expect([t.name, t.modelName(0), t.modelName(6), t.itemType, t.itemGrade, t.useType, t.fashion, t.vested, t.useLevel, t.endurance])
      .toEqual(["劍", "Mesh_Sword.X", "", ItemType.WEAPON, ItemGrade.RARE, UseType.ATTACH_ANIM, true, false, 35, -1]);
    expect(t.stat).toEqual({ baseHP: 10, atkPhysic: 20, atkMagic: 30, defPhysic: 40, defMagic: 50 });
    expect(t.socketOptions).toEqual([111, -5]);
    expect(t.attachedMeshes).toEqual([{ name: "Mesh_Sword.X", boneName: "Bip01_R_Hand", jiggle: true }]);
    expect(t.renderScale(2)).toEqual([1.5, 2, 3]);
    expect(t.renderScale(3)).toEqual([1, 1, 1]); // default one
    expect(t.frameOffset(2)).toEqual([0, 0, 0]);
    expect(t.slashTraceColors()).toEqual({ normal: 0xcc5555ff, tip: 0xff112233, hyper: 0xccff3333, hyperTip: 0xffff3333 });
    const empty = kim.getItemTemplet(200)!;
    expect([empty.name, empty.description, empty.specialAbilities, empty.stat.atkMagic]).toEqual(["", "", [], 0]);
    const s = kim.getSetItem(7)!;
    expect([s.setName, s.maxLevel, s.itemIDs]).toEqual(["Set", 40, [100, 200]]);
    // GetSetItemOptions: only the highest reached tier
    expect([s.setItemOptions(1), s.setItemOptions(2), s.setItemOptions(5)]).toEqual([[], [7], [8, 9]]);
  });

  test("rejects other files", () => {
    expect(() => new KimFile(new Uint8Array(32))).toThrow(/magic/);
  });

  test.skipIf(!existsSync("data/data001.kom"))("shipped item.kim (HK 2014-03-13)", () => {
    const kim = new KimFile(new KomAssets().read("Item.kim")!);
    expect([kim.numItems, kim.numSets]).toEqual([57106, 3811]);
    let prev = -1;
    for (let i = 0; i < kim.numItems; i++) { const id = kim.itemIdAt(i); expect(id > prev && kim.templetAt(i).itemID === id).toBe(true); prev = id; }
    const hair = kim.getItemTemplet(1)!;
    expect([hair.name, hair.modelName(0), hair.useType, hair.shopImage]).toEqual(["艾索德髮型(基本)", "Mesh_ElSword_Basic_Hair_Sorted.x", UseType.SKIN, "ElSword_Basic_Hair_Shop.dds"]);
    expect(kim.getItemTemplet(130000)!.stat).toEqual({ baseHP: 0, atkPhysic: 45, atkMagic: 45, defPhysic: 18, defMagic: 18 });
    expect(kim.getSetItem(20)!.itemIDs).toEqual([110100, 110105, 110110, 110115, 110120]);
  });
});
