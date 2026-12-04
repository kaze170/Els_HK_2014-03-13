import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { applyStageColors, ClearCondition, ClearType, DungeonManager, GoType, lineDirDegree, placeNPC, stageUnits } from "../../src/shared/engine/dungeon.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { UnitManager } from "../../src/shared/engine/unitmanager.ts";
import { WorldManager } from "../../src/shared/engine/world.ts";
import { StringTable } from "../../src/shared/formats/ess.ts";
import { stageCameraOrbit } from "../../src/shared/render/dungeon.ts";

describe("dungeon helpers", () => {
  test("CKTDGLineMap::MakeLine dirDegree", () => {
    expect(lineDirDegree([1, 0, 0])).toEqual([0, 0, 0]);
    const d = lineDirDegree([Math.SQRT1_2, 0, -Math.SQRT1_2]); // toward -Z: yaw +45
    expect(d[1]).toBeCloseTo(45, 4);
    const up = lineDirDegree([Math.cos(Math.PI / 6), Math.sin(Math.PI / 6), 0]);
    expect(up[2]).toBeCloseTo(30, 4);
    expect(lineDirDegree([0, 1, 0])).toEqual([0, 0, 0]);
  });

  test("InitPosition + SetIsRightNow: facing flips the line yaw by 180", () => {
    const lm = { startPos: new Map([[1, { pos: [100, 0, 0] as [number, number, number], right: true, lineIndex: 0 }], [2, { pos: [0, 0, 0] as [number, number, number], right: false, lineIndex: 0 }]]), lines: [{ dirVector: [1, 0, 0] as [number, number, number] }] };
    expect(placeNPC({ addPos: [0, 10, 0], isRight: true }, 1, lm)).toEqual({ pos: [100, 10, 0], dirDegree: [0, 0, 0], lineIndex: 0, startKey: 1 });
    expect(placeNPC({ addPos: [0, 0, 0], isRight: false }, 1, lm)!.dirDegree[1]).toBe(180);
    // a left start position, NPC left: InitPosition flips once, SetIsRightNow keeps it
    expect(placeNPC({ addPos: [0, 0, 0], isRight: false }, 2, lm)!.dirDegree[1]).toBe(180);
    expect(placeNPC({ addPos: [0, 0, 0], isRight: true }, 2, lm)!.dirDegree[1]).toBe(0);
    expect(placeNPC({ addPos: [0, 0, 0], isRight: true }, 9, lm)).toBeUndefined();
  });

  test("CX2DungeonGame colour choice: dungeon colour wins over the stage's", () => {
    const w = { originColor: [1, 1, 1, 1], lightColor: [1, 1, 1, 1] };
    applyStageColors(w, { worldColor: [0.5, 0.5, 0.5] } as never, { worldColor: [0.1, 0.1, 0.1], unitColor: [0.2, 0.3, 0.4] } as never);
    expect(w.originColor).toEqual([0.5, 0.5, 0.5, 1]);
    expect(w.lightColor).toEqual([0.2, 0.3, 0.4, 1]);
  });

  test("stage camera frames the units across their line", () => {
    const o = stageCameraOrbit([{ pos: [0, 0, 0], lineDegree: [0, 0, 0] }, { pos: [1000, 0, 0], lineDegree: [0, 180, 0] }], 4 / 3)!;
    expect(o.center[0]).toBe(500);
    expect(o.yaw).toBe(0);
    expect(o.distance).toBeGreaterThan(900);
  });
});

describe.skipIf(!existsSync("data/data001.kom"))("HK dungeons (CX2DungeonManager)", () => {
  const essPath = "data/general.ess";
  const strings = existsSync(essPath) ? StringTable.parse(new Uint8Array(readFileSync(essPath))) : undefined;
  const assets = new KomAssets();
  const { host } = createClientLua(assets, { record: true });
  const dm = new DungeonManager(host, strings);
  const loaded = dm.load();

  test("DungeonData.lua: 229 dungeons, 10 default room titles, no unbound calls", () => {
    expect(loaded).toBe(true);
    expect(host.errors).toEqual([]);
    expect(host.calls).toEqual([]);
    expect(dm.dungeons.size).toBe(229);
    expect(dm.duplicates).toEqual([]);
    expect(dm.defaultRoomTitles.length).toBe(10);
    const d = dm.dungeons.get(30000)!;
    expect(d).toMatchObject({ dataFileName: "Dungeon_Ruben_El_Tree_Normal.lua", minLevel: 2, maxLevel: 3, difficulty: 0, dungeonType: 1 });
    if (strings) expect(d.name.trim()).toBe("魔法森林中央");
  });

  test("every dungeon script opens; stage / sub-stage / NPC_GROUP totals", () => {
    let stages = 0, subs = 0, npcs = 0;
    const failed: string[] = [];
    for (const d of dm.dungeons.values()) {
      const g = dm.openDungeon(d);
      if (!g.ok) failed.push(d.dataFileName);
      stages += g.stages.length;
      for (const s of g.stages) { subs += s.subStages.length; for (const ss of s.subStages) npcs += ss.npcs.length; }
    }
    expect(failed).toEqual([]);
    expect([stages, subs, npcs]).toEqual([1190, 2018, 15037]);
  });

  test("Ruben El Tree (Normal): STAGE0 SUB_STAGE0", () => {
    const g = dm.createDungeon(30000)!;
    expect(g.stages.length).toBe(3);
    const st = g.stages[0]!;
    expect(st.worldID).toBe(380);
    expect(st.readyNPCs).toEqual([21, 201, 618, 625, 626]);
    const ss = st.subStages[0]!;
    expect([ss.endLineSet, ss.goType]).toEqual([1, GoType.RIGHT]);
    expect(ss.clearConds[0]).toMatchObject({ condition: ClearCondition.KILL_NPC_TYPE, npcIDs: [625], next: [{ clearType: ClearType.STAGE, stage: 1, subStage: 0, rate: 100 }] });
    expect(ss.npcs.length).toBe(8);
    expect(ss.triggers.length).toBe(1);
    expect(ss.npcs.every((n) => n.level === 2)).toBe(true); // LEVEL 0 -> m_MinLevel
    expect(g.map[0]).toMatchObject({ stage: 0, subStage: 0 });
  });

  test("NPCs placed on their world's line map", () => {
    const wm = new WorldManager(host);
    wm.load();
    const um = new UnitManager(host);
    um.load();
    const st = dm.createDungeon(30000)!.stages[0]!;
    const w = wm.createWorld(st.worldID)!;
    const units = stageUnits(st, w.lineMap!, um, 0);
    expect(units.length).toBe(8);
    const thief = units[0]!;
    expect(thief).toMatchObject({ npcID: 201, enumName: "NUI_THIEF_THIN_ZERO", startKey: 2 });
    expect(thief.scale).toBeCloseTo(1.3, 5); // INIT_SYSTEM.UNIT_SCALE
    expect(thief.pos[0]).toBeCloseTo(342, 0);
  });
});
