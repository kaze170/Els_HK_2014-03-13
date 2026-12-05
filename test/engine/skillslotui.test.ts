import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { addAtlasPiece, dialogQuads, loadDialog, uiTextureResolver, UIDialog } from "../../src/shared/engine/uidialog.ts";
import { SKILL_SLOT_DLG, SkillSlotUI, skillSlotPieces, type SkillSlotEntry, type SkillSlotTemplet } from "../../src/shared/engine/skillslotui.ts";
import { MY_GAGE_DLG, ELSWORD_WOS_DLG, MyGageUI } from "../../src/shared/engine/gageui.ts";
import { loadSkillData } from "../../src/shared/engine/skills.ts";
import { imageSize } from "../../src/shared/formats/image.ts";
import { TetFile } from "../../src/shared/formats/tet.ts";

const KOM = existsSync("data/data001.kom");

describe.skipIf(!KOM)("the skill slot bar (skillslotui.ts over DLG_GAME_SKILL_SLOT_NEW.lua)", () => {
  const assets = KOM ? new KomAssets() : undefined!;
  const res = KOM ? uiTextureResolver((n) => assets.read(n), imageSize, (b) => new TetFile(b)) : undefined!;
  const skills = KOM ? loadSkillData(createClientLua(assets, { record: true }).host) : undefined!;
  const SLOTS = [1200, 1001, 1206, 1000];
  const make = (o: { elsword?: boolean } = {}) => {
    const { dialog, errors } = loadDialog(createClientLua(assets, { record: false }).host, [SKILL_SLOT_DLG], res);
    expect(errors).toEqual([]);
    for (const [f, k] of skillSlotPieces(skills.templets, SLOTS)) addAtlasPiece(dialog, res, f, k);
    return new SkillSlotUI(new UIDialog(dialog), skills.templets as Record<number, SkillSlotTemplet>, { elsword: o.elsword ?? true });
  };
  const slots = (cool: number[] = [0, 0, 0, 0]): SkillSlotEntry[] => SLOTS.map((id, i) => ({ id, level: 1, coolTimeLeft: cool[i]! }));
  const unit = (s: SkillSlotEntry[], mp = 300, req = [100, 150, 50, 150]) => ({ slots: s, nowMP: mp, requiredMP: (k: number) => req[k]! });

  test("the templets carry their slot icons; CKTDGUISlot's point is fixed by the 'invisible' item at SetPoint", () => {
    expect(skills.templets[1200]).toMatchObject({ iconTexture: "DLG_SKILL_ElswordActive_01.tga", iconPiece: "SI_A_ES_MEGASLASH", showSkillLevel: true });
    const bar = make();
    const a1 = bar.dialog.getControl("SlotA1")!;
    // LEFT_TOP (408, 685) + the 1 x 1 piece + ADD_SIZE 44
    expect(a1.d.slot!.point!.leftTop).toEqual({ x: 408, y: 685 });
    expect(a1.d.slot!.point!.rightBottom).toEqual({ x: 453, y: 730 });
    // type A: the hot keys from CX2KeyPad's defaults; slot B locked (SkillHotKeyEx at alpha 0.5)
    expect(bar.dialog.getControl("SkillHotKey")!.d.strings.map((s) => s.msg)).toEqual(["A", "S", "D", "C"]);
    expect(bar.dialog.getControl("SkillHotKeyEx")!.d.color[3]).toBe(0.5);
    expect(bar.dialog.getControl("LOCK")!.show).toBe(true);
  });

  test("UpdateUI: icons and the LV.n picture on A, the disable picture on B; frames at 0.3 / 1", () => {
    const bar = make();
    bar.frameMove(unit(slots()), 1 / 60, 0);
    const a1 = bar.dialog.getControl("SlotA1")!;
    expect(a1.d.slot!.itemTex).toMatchObject({ file: "DLG_SKILL_ElswordActive_01.tga", key: "SI_A_ES_MEGASLASH" });
    expect(a1.d.slot!.itemTex!.texSize.x).toBeGreaterThan(1);
    const lv = a1.getSlotPicture(1)!;
    expect(lv.d.tex?.key).toBe("LV.1");
    expect(lv.d.point!.leftTop).toEqual({ x: 408, y: 715 });
    expect(lv.d.point!.rightBottom).toEqual({ x: 433, y: 729 });
    const b1 = bar.dialog.getControl("SlotB1")!;
    expect(b1.enable).toBe(false);
    expect(b1.getSlotPicture(0)!.d.point!.color[3]).toBeCloseTo(0.3, 6);
    expect(b1.getSlotPicture(0)!.d.tex?.file).toBe("HQ_ImpossibleEqip.tga");
    expect(bar.dialog.getControl("Static_SKILL_SLOT_A")!.pictures.map((p) => p.d.point!.color[3])).toEqual([1, 1, 1, 1]);
    expect(bar.dialog.getControl("Static_SKILL_SLOT_B")!.pictures.map((p) => p.d.point!.color[3]).every((a) => Math.abs(a - 0.3) < 1e-6)).toBe(true);
    // the quads: the icons draw (slots) with their level pictures
    const q = dialogQuads(bar.dialog.data);
    expect(q.filter((x) => x.file === "DLG_SKILL_ElswordActive_01.tga").length).toBe(3);
    expect(q.filter((x) => x.file === "DLG_SKILL_ElswordActive_03.tga").length).toBe(1);
    expect(q.filter((x) => x.file === "DLG_UI_Common_Texture_NewSkill_01.tga").length).toBe(4);
  });

  test("UpdateSkillCoolTime: the fade and ceil( cool ), the fade alone when MP is short, the recharge effect", () => {
    const bar = make();
    const fade = bar.dialog.getControl("Static_Skill_Cool_Time_Fade")!, txt = bar.dialog.getControl("Static_Skill_Cool_Time")!;
    // the first frame (just changed): a fade that clears makes no effect
    bar.frameMove(unit(slots([0, 4.2, 0, 0]), 120), 1 / 60, 0);
    expect(fade.pictures.map((p) => p.show)).toEqual([false, true, false, true]);
    expect(txt.d.strings.map((s) => s.msg)).toEqual(["", "5", "", ""]);
    // the cool time ends with enough MP: Recharge01 / 02 at the fade's centre, Skill_Refresh.ogg
    bar.frameMove(unit(slots(), 300), 1 / 60, 0);
    expect(fade.pictures.map((p) => p.show)).toEqual([false, false, false, false]);
    expect(bar.created.map((c) => c.name)).toEqual(["OutBox_Skill_Recharge01", "OutBox_Skill_Recharge02", "OutBox_Skill_Recharge01", "OutBox_Skill_Recharge02"]);
    expect(bar.created[0]!.pos).toEqual([458 + 23, 684 + 23, 0]);
    expect(bar.sounds).toEqual(["Skill_Refresh.ogg", "Skill_Refresh.ogg"]);
    // an emptied slot: no fade, no string; slot changes skip the effect
    const s = slots([0, 3, 0, 0]);
    s[2] = undefined!;
    bar.frameMove(unit(s, 0), 1 / 60, 0);
    expect(fade.pictures.map((p) => p.show)).toEqual([true, true, false, true]);
    expect(bar.dialog.getControl("Static_SKILL_SLOT_A")!.getPicture(2)!.d.point!.color[3]).toBeCloseTo(0.3, 6);
  });

  test("UpdateElswordSkillSlotEffect: vigor skills glow blue in VIGOR, destruction skills red in DESTRUCTION (via the gauge)", () => {
    const bar = make();
    const B = bar.dialog.getControl("Static_EL_SKILL_B")!, R = bar.dialog.getControl("Static_EL_SKILL_R")!;
    bar.frameMove(unit(slots()), 1 / 60, 0);
    expect(B.show && R.show).toBe(true);
    expect(bar.dialog.getControl("Static_EL_SKILL_B_B")!.show).toBe(false);
    expect([...B.pictures, ...R.pictures].some((p) => p.show)).toBe(false);
    // the gauge's state change calls the bar (CX2ElswordMyGageUI::UpdateUIElswordWSP)
    const g = load();
    const gage = new MyGageUI(new UIDialog(g), { elsword: true });
    let state = 2;
    gage.onWayOfSwordStateUpdated = () => bar.updateElswordSkillSlotEffect(slots(), state);
    const gd = { nowHp: 1, maxHp: 1, nowMp: 1, maxMp: 1, nowSoul: 0, maxSoul: 100, hyperModeCount: 0, hyperModeRemainTime: 0 };
    gage.frameMove({ ...gd, wayOfSwordPoint: 4800, wayOfSwordState: 2 }, 1 / 60);
    expect(B.pictures.map((p) => p.show)).toEqual([false, false, true, true]);
    expect(B.pictures[2]!.d.flicker).toMatchObject({ time: 0.4, maxAlpha: 1, minAlpha: 0.1 });
    state = -2;
    gage.frameMove({ ...gd, wayOfSwordPoint: -4800, wayOfSwordState: -2 }, 1 / 60);
    expect(R.pictures.map((p) => p.show)).toEqual([true, true, false, false]);
    expect(B.pictures.some((p) => p.show)).toBe(false);
    // no further calls while the state stays
    let calls = 0;
    gage.onWayOfSwordStateUpdated = () => calls++;
    gage.frameMove({ ...gd, wayOfSwordPoint: -4800, wayOfSwordState: -2 }, 1 / 60);
    expect(calls).toBe(0);
    // not an Elsword: nothing
    const other = make({ elsword: false });
    other.frameMove(unit(slots()), 1 / 60, 2);
    expect(other.dialog.getControl("Static_EL_SKILL_B")!.show).toBe(false);
  });

  function load() {
    return loadDialog(createClientLua(assets, { record: false }).host, [MY_GAGE_DLG, ELSWORD_WOS_DLG], res).dialog;
  }
});
