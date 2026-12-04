import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { KLuaManager } from "../../src/shared/engine/kluamanager.ts";
import { EngineObject, LuaHost } from "../../src/shared/engine/luahost.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { UnitManager } from "../../src/shared/engine/unitmanager.ts";
import { parseStringTable, StringTable } from "../../src/shared/formats/ess.ts";
import { LuaTable } from "../../src/shared/lua/types.ts";

const noAssets = { read: () => undefined };
const tbl = (o: Record<string, unknown>): LuaTable => {
  const t = new LuaTable();
  for (const [k, v] of Object.entries(o)) t.setStr(k, v instanceof Object && !(v instanceof LuaTable) ? tbl(v as Record<string, unknown>) : (v as never));
  return t;
};

function ess(lines: string[]): Uint8Array {
  const u: number[] = [0xfeff];
  for (const l of lines) { for (const c of l) u.push(c.charCodeAt(0) ^ 16); u.push(13, 10); }
  return new Uint8Array(new Uint16Array(u).buffer);
}

describe("General.ess (CKTDXStringTable::LoadStringTable)", () => {
  test("xor 16, index check, \\n -> CRLF, out of range -> empty", () => {
    const s = parseStringTable(ess(["0\tzero", "1\ta\\nb", "5\twrong index", "3", "4\t"]));
    expect(s).toEqual(["zero", "a\r\nb", "", "", ""]);
    const t = new StringTable(s);
    expect([t.get(1), t.get(-1), t.get(99)]).toEqual(["a\r\nb", "", ""]);
  });
  test.skipIf(!existsSync("data/general.ess"))("HK table", () => {
    const t = StringTable.parse(new Uint8Array(readFileSync("data/general.ess")));
    expect(t.strings.length).toBe(30584);
    expect([t.get(0), t.get(614), t.get(615)]).toEqual(["艾爾之光", "艾索德", "愛莎"]);
  });
});

describe("KLuaManager value access", () => {
  const host = new LuaHost(noAssets);
  const L = new KLuaManager(host.vm, tbl({ i: 3.9, neg: -2.5, s: "12", hex: "0x10", bad: "x", t: true, z: 0, str: "\xe5\xb7\xa8", num: 1.5, sub: { a: 1 } }));
  test("numbers: C casts, numeric strings accepted, booleans rejected", () => {
    expect([L.int("i"), L.int("neg"), L.int("s"), L.int("hex"), L.int("bad"), L.int("missing")]).toEqual([3, -2, 12, 16, undefined, undefined]);
    expect(L.float("i")).toBe(Math.fround(3.9));
    expect([L.bool("t"), L.bool("z"), L.bool("i")]).toEqual([undefined, false, true]);
  });
  test("strings: UTF-8 decoded; numbers formatted like tostring", () => {
    expect([L.string("str"), L.string("num"), L.string("t"), L.string("sub")]).toEqual(["巨", "1.5", undefined, undefined]);
  });
  test("tables", () => {
    expect(L.beginTable("i")).toBe(false);
    expect(L.beginTable("sub")).toBe(true);
    expect([L.int("a"), L.int("i")]).toEqual([1, undefined]);
    expect(L.endTable()).toBe(true);
    expect(L.int("i")).toBe(3);
  });
});

describe("CX2UnitManager loaders", () => {
  const host = new LuaHost(noAssets);
  const um = new UnitManager(host, new StringTable(["", "Bee name"]));
  const self = host.wrap(new EngineObject("CX2UnitManager"));
  const call = (m: string, t: LuaTable) => host.vm.call(host.vm.index(self, m), [self, t])[0];
  test("AddNPCTemplet: CLASS_TYPE / IS_NPC required before insertion, duplicates rejected", () => {
    expect(call("AddNPCTemplet", tbl({ NPC_ID: 7, CLASS_TYPE: 0 }))).toBe(false);
    expect(um.npcs.has(7)).toBe(false);
    expect(call("AddNPCTemplet", tbl({ NPC_ID: 7, CLASS_TYPE: 0, IS_NPC: 1, NAME: "\xe5\xb7\xa8", LUA_FILE_NAME: "Bee.lua" }))).toBe(true);
    expect(call("AddNPCTemplet", tbl({ NPC_ID: 7, CLASS_TYPE: 1, IS_NPC: 0, NAME: "dup" }))).toBe(false);
    expect(um.npcs.get(7)!.templet).toMatchObject({ classType: 0, isNPC: true, name: "巨", luaFileName: "Bee.lua", luaFileNameUI: "" });
  });
  test("AddNPCStat: needs a templet; HARD_LEVEL kept when a later stat omits it", () => {
    expect(call("AddNPCStat", tbl({ NPC_ID: 8, MAX_HP: 1 }))).toBe(false);
    expect(call("AddNPCStat", tbl({ NPC_ID: 7, MAX_HP: 100.1, DEF_RED: 7.9, HARD_LEVEL: { HP: 2 } }))).toBe(true);
    expect(call("AddNPCStat", tbl({ NPC_ID: 7, MAX_HP: 50 }))).toBe(true);
    const st = um.npcs.get(7)!.stat!;
    expect([st.maxHP, st.defense.red, st.hardLevel.hp, st.atkPhysic]).toEqual([50, 0, 2, 0]);
  });
  test("AddNPCExtraAbility_LUA: string id resolved, first insert wins", () => {
    expect(call("AddNPCExtraAbility_LUA", tbl({ m_AbilityID: 3, m_AbilityName: 1, m_bFront: 1, m_bHeavy: 0 }))).toBe(true);
    call("AddNPCExtraAbility_LUA", tbl({ m_AbilityID: 3, m_AbilityName: 0 }));
    expect(um.extraAbilities.get(3)).toMatchObject({ abilityName: "Bee name", front: true, heavy: false });
  });
});

describe.skipIf(!existsSync("data/data001.kom"))("HK unit data", () => {
  test("UnitTemplet / NPCTemplet / NPCStat / NpcExtraAbility and INIT_MOTION", () => {
    const strings = existsSync("data/general.ess") ? StringTable.parse(new Uint8Array(readFileSync("data/general.ess"))) : undefined;
    const { host } = createClientLua(new KomAssets(), { record: false });
    const um = new UnitManager(host, strings);
    expect(um.load()).toBe(true);
    expect(host.errors).toEqual([]);
    expect([um.unitTemplets.size, um.npcs.size, [...um.npcs.values()].filter((n) => n.stat).length, um.extraAbilities.size]).toEqual([55, 1847, 1743, 8]);
    expect(um.unitTemplets.get(1)).toMatchObject({ unitType: 1, basicFaceItemID: 2, promotionWeaponItemID: 128000, commonMotion: "Motion_Elsword_Common.x" });
    if (strings) expect(um.unitTemplets.get(1)!.name).toBe("艾索德");
    expect(um.enumName("NPC_UNIT_ID", 2)).toBe("NUI_BEEBOMB");
    expect(um.npcMotion(2)).toEqual({ motionFileName: "Motion_Bee.x", changeTexXET: "Motion_BeeBomb.xet", aniTexXET: "Motion_BeeBomb.xet", multiTexXET: "", addRotateDegree: [0, 0, 0], unitScale: 1, renderType: 1 });
  });
});
