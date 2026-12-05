import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { dialogQuads, loadDialog, uiTextureResolver, UIDialog, type DialogData } from "../../src/shared/engine/uidialog.ts";
import { ELSWORD_WOS_DLG, MY_GAGE_DLG, MyGageUI, type GageData } from "../../src/shared/engine/gageui.ts";
import { imageSize } from "../../src/shared/formats/image.ts";
import { TetFile } from "../../src/shared/formats/tet.ts";
import { quadVertices } from "../../src/shared/render/ui.ts";

const KOM = existsSync("data/data001.kom");

describe.skipIf(!KOM)("KTDGUI dialogs (uidialog.ts) and CX2ElswordMyGageUI (gageui.ts)", () => {
  const assets = KOM ? new KomAssets() : undefined!;
  const res = KOM ? uiTextureResolver((n) => assets.read(n), imageSize, (b) => new TetFile(b)) : undefined!;
  const load = (): DialogData => {
    const { dialog, errors } = loadDialog(createClientLua(assets, { record: false }).host, [MY_GAGE_DLG, ELSWORD_WOS_DLG], res);
    expect(errors).toEqual([]);
    return dialog;
  };
  const full: GageData = { nowHp: 8000, maxHp: 8000, nowMp: 300, maxMp: 300, nowSoul: 0, maxSoul: 100, hyperModeCount: 0, hyperModeRemainTime: 0, level: 10, nickname: "Elsword", wayOfSwordPoint: 0, wayOfSwordState: 0 };

  test("the DLG scripts build the dialog: LEFT_TOP vectors, TET pieces, texture sizes", () => {
    const d = load();
    expect(d.name).toBe("PVPGameMyState");
    expect(d.size).toEqual({ x: 320, y: 84 });
    expect(d.scripts).toEqual([MY_GAGE_DLG, ELSWORD_WOS_DLG]);
    const hp = d.controls.find((c) => c.name === "StaticPVPGameStateBar_HP")!.pictures[0]!;
    expect(hp.tex?.key).toBe("HP");
    expect(hp.point?.leftTop).toEqual({ x: 106, y: 35 });
    // USE_TEXTURE_SIZE: the corners follow the TET rect (224 x 15 texels)
    expect(hp.size).toEqual({ x: 224, y: 15 });
    expect(hp.point?.rightBottom).toEqual({ x: 330, y: 50 });
    expect(d.atlas["DLG_UI_COMMON_TEXTURE63_NEW.TGA"]).toMatchObject({ width: 512, height: 512 });
    // UV = texel / texture size (SetTextureUV)
    expect(hp.tex!.uv[0]!.x).toBeCloseTo(258 / 512, 6);
    // a COLOR field (D3DXCOLOR userdata) and SetShow( false )
    const eff = d.controls.find((c) => c.name === "g_pStatic_EL_BLUE")!.pictures[2]!;
    expect(eff.tex?.key).toBe("EL_EFFECT");
    expect(eff.point!.color[0]).toBeCloseTo(0.8, 5);
    expect(eff.show).toBe(false);
    // AddString: the NAME static's three strings
    expect(d.controls.find((c) => c.name === "NAME")!.strings.map((s) => s.pos.x)).toEqual([117, 134, 156]);
  });

  test("bars crop UV and size by percent (UpdateGageForUV); the MP guide marks move with the max MP", () => {
    const g = new MyGageUI(new UIDialog(load()), { elsword: true });
    g.frameMove({ ...full, nowHp: 2000, nowMp: 150, maxMp: 448, nowSoul: 50 }, 1 / 60);
    const D = g.dialog;
    const hp = D.getControl("StaticPVPGameStateBar_HP")!.getPicture(0)!;
    expect(hp.getSize().x).toBeCloseTo(56, 5);
    expect(hp.d.tex!.uvOrg[1]!.x).toBeCloseTo(258 + 224 * 0.25, 4);
    const rage = D.getControl("StaticPVPGameStateBar")!.getPicture(2)!;
    // height crop keeps the bottom edge (SetSizeY inverse)
    expect(rage.getSize().y).toBeCloseTo(30.5, 4);
    expect(rage.d.point!.leftBottom.y).toBeCloseTo(17 + 61, 4);
    expect(rage.d.point!.leftTop.y).toBeCloseTo(78 - 30.5, 4);
    expect(D.getControl("g_pStatic_MP")!.getString(0)!.msg).toBe("150/448");
    // 224 / 448 * 100 - 224 / 3
    expect(D.getControl("100mpAndPoint")!.d.offsetPos.x).toBeCloseTo(50 - 224 / 3, 4);
    expect(D.getControl("NAME")!.d.strings.map((s) => s.msg)).toEqual(["Lv", "10", "Elsword"]);
    // InitWakeOrb dropped the Chung / Raven / Ara orbs (the Eve core stays: ADD_EVE_SYSTEM_2014 is off)
    expect(D.getControl("StaticPVPGameStateWakeOrb")!.pictures.map((p) => p.d.tex?.key)).toEqual(["RAGE_BEAD", "RAGE_BEAD", "RAGE_BEAD", "Bg_Eve_Core_Active"]);
  });

  test("hyper orbs: shown below the count, a new orb sparkles; the remaining time turns red under 8 s", () => {
    const g = new MyGageUI(new UIDialog(load()), {});
    g.frameMove(full, 1 / 60);
    const orbs = g.dialog.getControl("StaticPVPGameStateWakeOrb")!;
    expect(orbs.pictures.map((p) => p.show)).toEqual([false, false, false, false]);
    g.frameMove({ ...full, hyperModeCount: 2, hyperModeRemainTime: 6.2 }, 1 / 60);
    expect(orbs.pictures.map((p) => p.show)).toEqual([true, true, false, false]);
    expect(g.created.map((c) => c.name)).toEqual(["HyperBallTick", "HyperBallRing", "HyperBallTick", "HyperBallRing"]);
    // the first orb's centre: (7, 51) + 19 / 2
    expect(g.created[0]!.pos).toEqual([16.5, 60.5, 0]);
    expect(g.dialog.getControl("Static_HyperMode_Time")!.getString(0)!.msg).toBe("#CFF00007秒");
  });

  test("the way of the sword: state pictures, crop, flicker and the full-gauge effects", () => {
    const g = new MyGageUI(new UIDialog(load()), { elsword: true });
    const V = g.vigor!, Dst = g.dest!;
    g.frameMove(full, 1 / 60);
    // centre: the vigor static with the background and the gray icon
    expect(V.show).toBe(true);
    expect(V.pictures.map((p) => p.show)).toEqual([true, false, false, false, false, true]);
    expect(Dst.show).toBe(false);
    g.frameMove({ ...full, wayOfSwordPoint: 1200, wayOfSwordState: 1 }, 1 / 60);
    expect(V.pictures.map((p) => p.show)).toEqual([true, true, false, true, false, false]);
    expect(V.getPicture(1)!.getSize().x).toBeCloseTo(221 / 4, 4);
    g.frameMove({ ...full, wayOfSwordPoint: -4800, wayOfSwordState: -2 }, 1 / 60);
    expect(V.show).toBe(false);
    expect(Dst.pictures.map((p) => p.show)).toEqual([true, true, true, false, true]);
    expect(Dst.getPicture(1)!.getSize().x).toBeCloseTo(221, 4);
    expect(g.created.map((c) => c.name)).toEqual(["elswrod_demolition_UI_01", "elswrod_demolition_UI_02", "elswrod_demolition_UI_03"]);
    // the centre of the EL_RED_FULL icon (305, 63) + (23, 24) / 2
    expect(g.created[0]!.pos).toEqual([316.5, 75, 0]);
    // the effect strip flickers: alpha falls back from 1 toward 0.1 after 0.4 s up
    const eff = Dst.getPicture(2)!;
    for (let i = 0; i < 30; i++) g.frameMove({ ...full, wayOfSwordPoint: -4800, wayOfSwordState: -2 }, 1 / 60);
    expect(eff.d.point!.color[3]).toBeGreaterThan(0.1);
    expect(eff.d.point!.color[3]).toBeLessThan(1);
  });

  test("quads: shown pictures in order, (int) - 0.5 snapped, colours multiplied", () => {
    const g = new MyGageUI(new UIDialog(load()), { elsword: true });
    g.frameMove(full, 1 / 60);
    const q = dialogQuads(g.dialog.data);
    expect(q[0]!.pos[0]).toEqual({ x: 83.5, y: 13.5 });
    expect(q.every((x) => x.srcBlend === 5 && x.destBlend === 6)).toBe(true);
    const half = dialogQuads(g.dialog.data, [2, 2]);
    expect(half[0]!.pos[0]).toEqual({ x: 167.5, y: 27.5 });
    const v = new Float32Array(quadVertices(q[0]!));
    expect(v.length).toBe(36);
    g.setShow(false);
    expect(dialogQuads(g.dialog.data)).toEqual([]);
  });
});
