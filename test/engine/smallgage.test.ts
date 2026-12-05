import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { DT_CENTER, emboldenBitmap, FreeTypeFont, HK_MAIN_FONT_FILE, HK_SUB_FONT_FILE, projectedTextRuns, renderTextLine, textRunLines, UKFontSet } from "../../src/shared/engine/freetypefont.ts";
import { readNPCScript, type NPCScript } from "../../src/shared/engine/npcstates.ts";
import { npcHasSmallGage, npcNameColor, npcNameText, projectPoint, SMALL_MP_BAR_TEXTURE, SmallGageUI, smallGageVisible, smallHpTexture } from "../../src/shared/engine/smallgage.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { TrueTypeFont } from "../../src/shared/formats/ttf.ts";

/** a view-projection that maps world x / y straight to NDC (x / 512, y / 384), z = 0.5 */
function flatViewProj(): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1 / 512; m[5] = 1 / 384; m[14] = 0.5; m[15] = 1;
  return m;
}

describe("CX2SmallGageUI (smallgage.ts)", () => {
  test("CreateGageUI: NCT_BASIC and NCT_THING_HOUSE only; SetSmallGage's team textures", () => {
    expect([0, 100, 101, 102, 103, 104, 105].map(npcHasSmallGage)).toEqual([true, false, false, false, false, true, false]);
    const bars = { yellow: "Y.tga", blue: "B.tga", red: "R.tga" };
    expect(smallHpTexture(bars, "monster")).toBe("Y.tga");
    expect(smallHpTexture(bars, "red")).toBe("R.tga");
    expect(smallHpTexture(bars, "blue")).toBe("B.tga");
  });

  test("OnFrameMove: 400 / s toward 255 while shown, toward 0 while hidden; drawn only while shown", () => {
    const g = new SmallGageUI();
    g.hpTexture = "Y.tga";
    for (let i = 0; i < 30; i++) g.frameMove(1 / 60);
    expect(g.alpha).toBeCloseTo(200, 3);
    for (let i = 0; i < 9; i++) g.frameMove(1 / 60);
    expect(g.alpha).toBeGreaterThan(255); // the frame it passes 255 (clamped on the next)
    const unit = { pos: [0, 0, 0] as const, nowHp: 50, maxHp: 100, nowMp: 0, maxMp: 300, npc: true };
    // D3DCOLOR_ARGB masks the alpha: 266 & 0xff
    const q = g.render(unit, flatViewProj(), [1024, 768]);
    expect(q[0]!.color[3]).toBeCloseTo((Math.trunc(g.alpha) & 0xff) / 255, 6);
    g.frameMove(1 / 60);
    expect(g.alpha).toBe(255);
    g.show = false;
    expect(g.render(unit, flatViewProj(), [1024, 768])).toEqual([]);
    g.frameMove(0.5);
    expect(g.alpha).toBeCloseTo(55, 3);
  });

  test("DrawSmallGage: pos - 7 projected, x - 25 / y + 28; black 50 x 7 back, HP 48 x hp / max x 5 at +1", () => {
    const g = new SmallGageUI();
    g.hpTexture = "Small_HP_bar_Yellow.TGA";
    g.alpha = 255;
    const q = g.render({ pos: [0, 7, 0], nowHp: 25, maxHp: 100, nowMp: 0, maxMp: 300, npc: true }, flatViewProj(), [1024, 768]);
    expect(q.length).toBe(2);
    const [back, hp] = q;
    // (0, 0) projects to the screen centre (512, 384)
    expect(back!.file).toBe("");
    expect(back!.pos[0]).toEqual({ x: 512 - 25 - 0.5, y: 384 + 28 - 0.5 });
    expect(back!.pos[3]).toEqual({ x: 512 - 25 + 50, y: 384 + 28 + 7 });
    expect(back!.color).toEqual([0, 0, 0, 1]);
    expect(hp!.file).toBe("Small_HP_bar_Yellow.TGA");
    expect(hp!.pos[0]).toEqual({ x: 512 - 24 - 0.5, y: 384 + 29 - 0.5 });
    expect(hp!.pos[3]).toEqual({ x: 512 - 24 + 12, y: 384 + 29 + 5 });
    expect(hp!.uv[3]).toEqual({ x: 1, y: 1 });
    // dead: the back only; at 2048 x 1536 the sizes double
    expect(g.render({ pos: [0, 7, 0], nowHp: 0, maxHp: 100, nowMp: 0, maxMp: 1, npc: true }, flatViewProj(), [1024, 768]).length).toBe(1);
    const big = g.render({ pos: [0, 7, 0], nowHp: 100, maxHp: 100, nowMp: 0, maxMp: 1, npc: true }, flatViewProj(), [2048, 1536]);
    expect(big[0]!.pos[3].x - big[0]!.pos[0].x).toBe(100 + 0.5);
    expect(big[0]!.pos[0].x).toBe(1024 - 50 - 0.5);
  });

  test("the MP bar: NPCs with an MP texture, 5 px lower; its alpha blinks while the MP is full", () => {
    const g = new SmallGageUI();
    g.hpTexture = "Y.tga";
    g.mpTexture = SMALL_MP_BAR_TEXTURE;
    g.alpha = 200;
    const u = { pos: [0, 7, 0] as const, nowHp: 10, maxHp: 10, nowMp: 300, maxMp: 300, npc: true };
    const q = g.render(u, flatViewProj(), [1024, 768]);
    expect(q.map((x) => x.file)).toEqual(["", "Y.tga", "", SMALL_MP_BAR_TEXTURE]);
    expect(q[2]!.pos[0].y - q[0]!.pos[0].y).toBe(5);
    expect(g.mpGageAlpha).toBeCloseTo(0.97, 5);
    expect(q[3]!.color[3]).toBeCloseTo(Math.trunc(200 * 0.97) / 255, 6);
    for (let i = 0; i < 40; i++) g.render(u, flatViewProj(), [1024, 768]);
    expect(g.mpGageAlpha).toBeGreaterThan(0.7); // wrapped back to 1 below 0
    g.render({ ...u, nowMp: 100 }, flatViewProj(), [1024, 768]);
    expect(g.mpGageAlpha).toBe(1);
    // users draw no MP bar outside PvP
    expect(g.render({ ...u, npc: false }, flatViewProj(), [1024, 768]).length).toBe(2);
  });

  test("UpdateVisibilitySmallGageAndName", () => {
    const base = { showObject: true, myUnit: false, nowHp: 10, colorAlpha: 1, pos: [0, 0, 0] as const, myUser: true, focusPos: [500, 0, 0] as const, camera: { eye: [0, 0, -1000] as const, lookAt: [0, 0, 0] as const } };
    expect(smallGageVisible(base)).toBe(true);
    expect(smallGageVisible({ ...base, showObject: false })).toBe(false);
    expect(smallGageVisible({ ...base, myUnit: true, myUser: false })).toBe(true);
    expect(smallGageVisible({ ...base, myUser: false })).toBe(false);
    expect(smallGageVisible({ ...base, nowHp: 0 })).toBe(false);
    expect(smallGageVisible({ ...base, colorAlpha: 0.5 })).toBe(false);
    expect(smallGageVisible({ ...base, focusPos: undefined })).toBe(false);
    expect(smallGageVisible({ ...base, focusPos: [1000, 0, 0] })).toBe(false); // distSq 1e6 is not < 1e6
    expect(smallGageVisible({ ...base, focusPos: [999, 0, 0] })).toBe(true);
    expect(smallGageVisible({ ...base, pos: [0, 0, -1500], focusPos: [0, 0, -1500] })).toBe(false); // behind the eye
    expect(smallGageVisible({ ...base, bossRaid: true })).toBe(false);
  });

  test("InitNameColor bands and RenderName's projection (pos - 80, culled outside 0..1 depth)", () => {
    expect(npcNameColor(19, 10)).toEqual({ color: 0xff000000, outline: 0 });
    expect(npcNameColor(13, 10)).toEqual({ color: 0xffff1100, outline: 0xff995555 });
    expect(npcNameColor(10, 10)).toEqual({ color: 0xffff8800, outline: 0xff555555 });
    expect(npcNameColor(6, 10)).toEqual({ color: 0xff96ff00, outline: 0xff062507 });
    expect(npcNameColor(0, 10)).toEqual({ color: 0xffcccccc, outline: 0xff555555 });
    const n = { name: "巨蜂", pos: [0, 80, 0] as const, color: 0xffff8800, outline: 0xff555555, shown: true };
    expect(npcNameText(n, flatViewProj(), [1024, 768])).toEqual({ x: 512, y: 384, text: "巨蜂", color: 0xffff8800, outline: 0xff555555, fontIndex: 2, style: 2, center: true });
    expect(npcNameText({ ...n, shown: false }, flatViewProj(), [1024, 768])).toBeUndefined();
    const far = flatViewProj();
    far[14] = 1.5;
    expect(npcNameText(n, far, [1024, 768])).toBeUndefined();
    const p = projectPoint(flatViewProj(), [1024, 768], [512, -384, 0])!;
    expect(p[0]).toBeCloseTo(1024, 3);
    expect(p[1]).toBeCloseTo(768, 3);
    expect(p[2]).toBeCloseTo(0.5, 6);
  });
});

describe("CKTDGFreeTypeFont (freetypefont.ts)", () => {
  test("FT_Bitmap_Embolden: +xstr columns right, +ystr rows on top, saturating sums then ORs", () => {
    const b = emboldenBitmap(new Uint8Array([200]), 1, 1, 2, 2);
    expect(b.width).toBe(3);
    expect(b.rows).toBe(3);
    expect([...b.data]).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200]);
    const s = emboldenBitmap(new Uint8Array([200, 100]), 2, 1, 1, 0);
    expect([...s.data]).toEqual([200, 255, 100]);
  });

  const KOM = existsSync("data/data001.kom");
  describe.skipIf(!KOM)("with the HK fonts", () => {
    const assets = new KomAssets();
    const main = new TrueTypeFont(assets.read(HK_MAIN_FONT_FILE)!);
    const sub = new TrueTypeFont(assets.read(HK_SUB_FONT_FILE)!);

    test("size, cache cells and GetWidth (cell width - 2 per character with an outline)", () => {
      const f = new FreeTypeFont([main, sub], 17, 1);
      expect(f.size).toBe(17);
      expect(f.cacheSize).toBe(21); // size + 2 + 2 x outline
      const cA = f.cell("A".codePointAt(0)!);
      expect(cA.height).toBeLessThanOrEqual(21);
      expect(cA.width).toBeLessThanOrEqual(21);
      expect(cA.outline).toBeDefined();
      expect(f.width("AA")).toBe(2 * (cA.width - 2));
      // colour codes take no room
      expect(f.width("#CFF0000A#CXA")).toBe(f.width("AA"));
      // the resolution scale sizes the font: (int)( 17 x 1.5 )
      expect(new FreeTypeFont([main], 17, 1, 1.5).size).toBe(25);
      // no outline: - 1 per character
      const g = new FreeTypeFont([main], 17, 0);
      expect(g.width("A")).toBe(g.cell(65).width - 1);
    });

    test("characters the main face lacks come from the sub face", () => {
      const subset = new TrueTypeFont(assets.read("DFT_P7U.TTF")!);
      const cp = "巨".codePointAt(0)!;
      expect(subset.has(cp)).toBe(false);
      expect(new FreeTypeFont([subset], 17, 1).cell(cp).width).toBe(0);
      expect(new FreeTypeFont([subset, sub], 17, 1).cell(cp).width).toBeGreaterThan(10);
    });

    test("OutTextXY draws the outline then the text; DT_CENTER centres on GetWidth", () => {
      const fonts = new UKFontSet([main, sub]);
      const f = fonts.font(2)!;
      const img = renderTextLine(f, "Lv", 0xffffffff, 0xff000000);
      let white = 0, black = 0;
      for (let i = 0; i < img.data.length; i += 4) {
        if (img.data[i + 3]! < 200) continue;
        if (img.data[i]! > 200) white++; else if (img.data[i]! < 60) black++;
      }
      expect(white).toBeGreaterThan(10);
      expect(black).toBeGreaterThan(10);
      const [run] = projectedTextRuns([{ x: 100, y: 50, text: "巨蜂", color: 0xffff8800, outline: 0xff555555, fontIndex: 2, style: 2, center: true }]);
      expect(run!.flags).toBe(DT_CENTER);
      const [line] = textRunLines(run!, f);
      expect(line!.left).toBe(100 - Math.trunc(f.width("巨蜂") / 2));
      expect(line!.top).toBe(50);
      expect(fonts.font(5)).toBeUndefined();
    });
  });
});

describe.skipIf(!existsSync("data/data001.kom"))("NPC scripts' small gauge settings (npcstates.ts)", () => {
  const { host } = createClientLua(new KomAssets(), { record: false });
  test("INIT_COMPONENT SMALL_HP_BAR_* / DRAW_SMALL_MP_BAR", () => {
    const bee = readNPCScript(host.vm, host.loadManager("Bee.lua")!, "Bee.lua") as NPCScript;
    expect(bee.smallHpBar.yellow).toBe("Small_HP_bar_Yellow.TGA");
    expect(bee.drawSmallMpBar).toBe(false);
    const bat = readNPCScript(host.vm, host.loadManager("BatKing.lua")!, "BatKing.lua") as NPCScript;
    expect(bat.drawSmallMpBar).toBe(true);
  });
});
