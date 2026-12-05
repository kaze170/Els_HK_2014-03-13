import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { BOSS_GAGE_DLG, BossGageUI, bossGagePieces, bossHpBar, HP_BAR_POST_FIX, MAGIC_HP_BAR_LENGTH } from "../../src/shared/engine/bossgage.ts";
import { readNPCScript, type NPCScript } from "../../src/shared/engine/npcstates.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { addAtlasPiece, loadDialog, UIDialog, uiTextureResolver } from "../../src/shared/engine/uidialog.ts";
import { imageSize } from "../../src/shared/formats/image.ts";
import { TetFile } from "../../src/shared/formats/tet.ts";

describe("CX2BossGageUI::OnFrameMove's lines (bossgage.ts bossHpBar)", () => {
  test("one line: full is the plain (yellow) bar at full length; damaged it shortens; dead shows x0", () => {
    expect(bossHpBar(1000, 1000, 1)).toEqual({ color: 6, length: MAGIC_HP_BAR_LENGTH, bottomColor: undefined, barNumber: 1 });
    const half = bossHpBar(500, 1000, 1);
    expect(half.color).toBe(6);
    expect(half.length).toBeCloseTo(278.5, 3);
    expect(half.bottomColor).toBeUndefined();
    expect(half.barNumber).toBe(1);
    expect(bossHpBar(0, 1000, 1)).toEqual({ color: 6, length: 0, bottomColor: undefined, barNumber: 0 });
  });

  test("four lines count down _G, _YG, _O then the plain last line, each over the next colour", () => {
    // full: line 4 == NumOfGage -> line 3's colour at full length, nothing behind (max == now)
    const full = bossHpBar(4000, 4000, 4);
    expect(full).toEqual({ color: 3, length: MAGIC_HP_BAR_LENGTH, bottomColor: undefined, barNumber: 4 });
    const l3 = bossHpBar(3500, 4000, 4);
    expect([HP_BAR_POST_FIX[l3.color], HP_BAR_POST_FIX[l3.bottomColor!], l3.barNumber]).toEqual(["_G", "_YG", 4]);
    expect(l3.length).toBeCloseTo(278.5, 3);
    const l2 = bossHpBar(2480, 4000, 4);
    expect([HP_BAR_POST_FIX[l2.color], HP_BAR_POST_FIX[l2.bottomColor!], l2.barNumber]).toEqual(["_YG", "_O", 3]);
    expect(l2.length).toBeCloseTo(557 * 0.48, 2);
    const l1 = bossHpBar(1200, 4000, 4);
    expect([HP_BAR_POST_FIX[l1.color], HP_BAR_POST_FIX[l1.bottomColor!], l1.barNumber]).toEqual(["_O", "", 2]);
    const l0 = bossHpBar(400, 4000, 4);
    expect([HP_BAR_POST_FIX[l0.color], l0.bottomColor, l0.barNumber]).toEqual(["", undefined, 1]);
    expect(l0.length).toBeCloseTo(557 * 0.4, 2);
  });

  test("past six lines the colours wrap: _O, _V, _PB, _B, _G, _YG, _O counting down", () => {
    const colours = [7, 6, 5, 4, 3, 2, 1].map((l) => HP_BAR_POST_FIX[bossHpBar(l * 100 + 50, 1000, 10).color]);
    expect(colours).toEqual(["_O", "_V", "_PB", "_B", "_G", "_YG", "_O"]);
    // the line count's hundreds
    expect(bossHpBar(12000, 12000, 120).barNumber).toBe(120);
  });

  test("bossGagePieces: the 14 bar pieces, PC_0..9 and the face", () => {
    const p = bossGagePieces("DLG_BossState.tga", "NUI_BAT_KING");
    expect(p.length).toBe(14 + 10 + 1);
    expect(p[0]).toEqual(["DLG_BossState.TGA", "BOSS_HP1_V"]);
    expect(p[13]).toEqual(["DLG_BossState.TGA", "BOSS_HP2"]);
    expect(p[14]).toEqual(["PC_0.dds", undefined]);
    expect(p.at(-1)).toEqual(["DLG_BossState.tga", "NUI_BAT_KING"]);
    expect(bossGagePieces("", "").length).toBe(24);
  });
});

describe.skipIf(!existsSync("data/data001.kom"))("CX2BossGageUI over DLG_BossState_NEW.lua", () => {
  const assets = new KomAssets();
  const { host } = createClientLua(assets, { record: false });
  const res = uiTextureResolver((n) => assets.read(n), imageSize, (b) => new TetFile(b));
  const make = (face: string, piece: string, lines: number) => {
    const { dialog, errors } = loadDialog(host, [BOSS_GAGE_DLG], res);
    expect(errors).toEqual([]);
    for (const [f, k] of bossGagePieces(face, piece)) addAtlasPiece(dialog, res, f, k);
    const g = new BossGageUI(new UIDialog(dialog), lines);
    g.setBossGageTexture(face, piece);
    return g;
  };

  test("InitUI: at (207, 100), hidden; the face piece on Boss_State_Face; no frame move while hidden", () => {
    const g = make("DLG_BossState.tga", "NUI_ALTRESIA", 4);
    expect(g.dialog.data.pos).toEqual({ x: 207, y: 100 });
    expect(g.show).toBe(false);
    expect(g.dialog.getControl("Boss_State_Face")!.getPicture(0)!.d.tex?.key).toBe("NUI_ALTRESIA");
    g.frameMove(100, 4000);
    expect(g.last).toBeUndefined();
    // GetTexUV keys are case-insensitive (Ancient_Bone_Dragon's "Bone_Dragon" is BONE_DRAGON in the TET); an unknown key keeps the texture with zero UVs (SetTexureData_)
    const b = make("DLG_BossState.tga", "Bone_Dragon", 1);
    expect(b.dialog.getControl("Boss_State_Face")!.getPicture(0)!.d.tex?.texSize).toEqual({ x: 68, y: 19 });
    const c = make("DLG_BossState.tga", "NO_SUCH_PIECE", 1);
    expect(c.dialog.getControl("Boss_State_Face")!.getPicture(0)!.d.tex?.texSize).toEqual({ x: 0, y: 0 });
  });

  test("OnFrameMove: bar pictures 5 / 6 and 3 / 4, the digits and the x", () => {
    const g = make("DLG_BossState.tga", "NUI_ALTRESIA", 4);
    g.setShow(true);
    g.frameMove(2480, 4000);
    const st = g.dialog.getControl("Boss_State")!;
    const pic = (i: number) => st.getPicture(i)!;
    expect(pic(5).d.tex?.key).toBe("BOSS_HP1_YG");
    expect(pic(6).d.tex?.key).toBe("BOSS_HP2_YG");
    expect(pic(5).getSize().x).toBe(11);
    expect(pic(6).getSize().x).toBeCloseTo(557 * 0.48 - 11, 2);
    // the point moves with the size (what is drawn)
    expect(pic(6).d.point!.rightTop.x - pic(6).d.point!.leftTop.x).toBeCloseTo(557 * 0.48 - 11, 2);
    expect([pic(3).show, pic(3).d.tex?.key, pic(4).d.tex?.key, pic(4).getSize().x]).toEqual([true, "BOSS_HP1_O", "BOSS_HP2_O", 546]);
    expect([pic(7).show, pic(7).d.tex?.file, pic(8).show, pic(9).show, pic(10).show]).toEqual([true, "PC_3.dds", false, false, true]);
    // under the left cap: the cap alone, cut
    g.frameMove(10, 4000);
    expect(pic(5).d.tex?.key).toBe("BOSS_HP1");
    expect(pic(5).getSize().x).toBeCloseTo(557 * 10 / 1000, 2);
    expect(pic(6).getSize().x).toBe(0);
    expect([pic(3).show, pic(4).show]).toEqual([false, false]);
    // 12 lines: the tens digit
    const t = make("DLG_BossState.tga", "NUI_ALTRESIA", 12);
    t.setShow(true);
    t.frameMove(12000, 12000);
    const ts = t.dialog.getControl("Boss_State")!;
    expect([ts.getPicture(8)!.show, ts.getPicture(8)!.d.tex?.file, ts.getPicture(7)!.d.tex?.file]).toEqual([true, "PC_1.dds", "PC_2.dds"]);
  });

  test("INIT_COMPONENT BOSS_GAGE_FACE_TEX / _PIECE / BOSS_NAME_TEX (npcstates.ts)", () => {
    const bat = readNPCScript(host.vm, host.loadManager("BatKing.lua")!, "BatKing.lua") as NPCScript;
    expect(bat.bossGage).toEqual({ faceTex: "DLG_BossState.tga", faceTexPiece: "NUI_BAT_KING", nameTex: "HQ_BOSS_NAME_BAT_KING.dds" });
    const bee = readNPCScript(host.vm, host.loadManager("Bee.lua")!, "Bee.lua") as NPCScript;
    expect(bee.bossGage).toEqual({ faceTex: "", faceTexPiece: "", nameTex: "" });
  });
});
