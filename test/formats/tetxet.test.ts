import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { TetFile } from "../../src/shared/formats/tet.ts";
import { XetFile } from "../../src/shared/formats/xet.ts";

const RAW = "assets/raw";
const has = existsSync(`${RAW}/ARIEL_RURIEL.TET`);
const read = (f: string) => new Uint8Array(readFileSync(`${RAW}/${f}`));

describe.skipIf(!has)("TET / XET preprocessed tables", () => {
  test("TET entries and lookup", () => {
    const t = new TetFile(read("ARIEL_RURIEL.TET"));
    expect(t.count).toBe(2);
    expect(t.keyAt(0)).toBe("ARIEL_BG");
    expect(t.uvAt(0)).toEqual({
      leftTop: { x: 251, y: 12 }, rightBottom: { x: 510, y: 352 },
      leftBottom: { x: 251, y: 352 }, rightTop: { x: 510, y: 12 }, rectSize: { x: 259, y: 340 },
    });
    for (let i = 0; i < t.count; i++) expect(t.indexOf(t.keyAt(i))).toBe(i);
    expect(t.indexOf("NO_SUCH_KEY")).toBe(-1);
  });

  test("XET animation lookup reproduces the client's _wcsicmp/lower_bound miss", () => {
    const x = new XetFile(read("UI_NPC_Roseang.XET"));
    const j = x.toJSON();
    expect(j.aniData.map((a) => a.name)).toEqual(["Angry", "Embarrassed", "Old_face", "Serious", "Sexy_Smile", "Smile", "Smoke", "Wait", "serprise"]);
    expect(x.findAniData("Smile")).toBe(5);
    expect(x.findAniData("smile")).toBe(5);
    // sorted case-sensitively by the exporter, searched case-insensitively by the client
    expect(x.findAniData("serprise")).toBe(-1);
    const angry = x.aniDataAt(0);
    expect(x.findAniTexChangeEvent(angry, 0, "HQ_UI_NPC_ROSEANG_WAIT01.TGA")).toBe(0);
    expect(x.findAniTexChangeEvent(angry, 100, "HQ_UI_NPC_ROSEANG_WAIT01.TGA")).toBe(-1);
  });

  test("every TET/XET parses", () => {
    let tet = 0, xet = 0, stage = 0;
    for (const f of readdirSync(RAW)) {
      const u = f.toUpperCase();
      if (u.endsWith(".TET")) { new TetFile(read(f)); tet++; }
      else if (u.endsWith(".XET")) {
        const x = new XetFile(read(f));
        for (const m of [x.multiStage1, x.multiStage2]) if (m.blendTex) { expect(m.colorOp).toBe(7); stage++; }
        xet++;
      }
    }
    expect([tet, xet, stage]).toEqual([1247, 4552, 44]);
  });
});
