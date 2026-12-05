import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { ClearCondition, ClearType, DungeonManager, GoType, type ClearCond, type Dungeon, type SubStageData } from "../../src/shared/engine/dungeon.ts";
import { loadParticleSystems } from "../../src/shared/engine/particles.ts";
import { msvcRand, ParticleEngine } from "../../src/shared/engine/particlesim.ts";
import { ParticleType } from "../../src/shared/formats/particle.ts";
import { CurtainRun, DungeonFlow, FLOW_PARTICLES, GO_PARTICLES, type DungeonFlowHooks, type FlowNPC, type FlowParticle } from "../../src/shared/engine/dungeonflow.ts";
import { DungeonFlowLua } from "../../src/shared/engine/dungeonlua.ts";
import { LineType, type LineData, type LineMap, type Vec3 } from "../../src/shared/engine/linemap.ts";
import { LineQuery } from "../../src/shared/engine/linequery.ts";
import { NPCLua } from "../../src/shared/engine/npclua.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { WorldManager } from "../../src/shared/engine/world.ts";

const line = (lineSet: number, a: Vec3, b: Vec3, more: Partial<LineData> = {}): LineData => {
  const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l = Math.hypot(...d);
  return {
    lineType: LineType.NORMAL, enable: true, lineSet, startPos: a, endPos: b, dirVector: [d[0] / l, d[1] / l, d[2] / l],
    beforeLine: -1, nextLine: -1, lineTypeAfterClearStage: LineType.INVALID, changeAfterClearStage: -1, changeAfterClearSubStage: -1, ...more,
  } as LineData;
};
const lineQuery = (lines: LineData[]) => new LineQuery({ lines, walls: [], startPos: new Map(), redTeamStart: [], blueTeamStart: [], cameras: [] } as unknown as LineMap);
const cond = (condition: ClearCondition, next: ClearCond["next"], more: Partial<ClearCond> = {}): ClearCond =>
  ({ condition, enable: true, delay: 0, next, portalLines: [], npcKeyCodes: [], npcIDs: [], clearTime: -1, ...more });
const sub = (mainLineSet: number, startLineSet: number, endLineSet: number, clearConds: ClearCond[], more: Partial<SubStageData> = {}): SubStageData =>
  ({ mainLineSet, startLineSet, endLineSet, goType: GoType.RIGHT, clearConds, curtains: [], triggers: [], npcs: [], keyCodeStartState: [], ...more } as SubStageData);
const dungeonOf = (subStages: SubStageData[][]): Dungeon =>
  ({ data: { dungeonID: 1 }, ok: true, map: [], stages: subStages.map((s) => ({ subStages: s })) } as unknown as Dungeon);

/** a game: NPCs created at SubStageStart from the sub-stage's NPC data (first of each group), one user */
function game(npcsOf: (sub: number) => Omit<FlowNPC, "subStage" | "dead">[] = () => []) {
  const npcs: (FlowNPC & { dead: boolean })[] = [];
  const user = { pos: [0, 0, 0] as Vec3, lastTouchLine: -1, footOnLine: true, dead: false };
  const particles: FlowParticle[] = [], destroyed: unknown[] = [], sounds: string[] = [], go: [GoType, boolean][] = [], cleared: ClearType[] = [];
  let shakes = 0;
  const hooks: DungeonFlowHooks = {
    npcs: () => npcs, users: () => [user],
    createParticle: (p) => { particles.push(p); return p; },
    destroyParticle: (h) => destroyed.push(h),
    sound: (n) => sounds.push(n),
    cameraShake: () => { shakes++; },
    goEffect: (t, on) => go.push([t, on]),
    subStageStart: (s) => { for (const n of npcsOf(s)) npcs.push({ ...n, subStage: s, dead: false }); },
    deleteSubStageNPCs: (s) => { for (let i = npcs.length - 1; i >= 0; i--) if (npcs[i]!.subStage === s) npcs.splice(i, 1); },
    stageClear: (n) => cleared.push(n.clearType),
  };
  return { npcs, user, particles, destroyed, sounds, go, cleared, hooks, get shakes() { return shakes; } };
}
const run = (f: DungeonFlow, secs: number) => { for (let k = 0; k < Math.round(secs * 60); k++) f.frameMove(1 / 60); };

describe("dungeon flow (CX2DungeonGame sub-stages)", () => {
  test("EnableLineSet: only the set's lines, negative sets ignored, groups rebuilt", () => {
    const lq = lineQuery([line(0, [0, 0, 0], [100, 0, 0], { nextLine: 1 }), line(1, [100, 0, 0], [200, 0, 0], { beforeLine: 0 }), line(-1, [0, 100, 0], [100, 100, 0])]);
    const f = new DungeonFlow(dungeonOf([[sub(0, -1, -1, [])]]), 0, lq, game().hooks);
    expect(lq.groupOf(0)).toBe(lq.groupOf(1));
    f.enableLineSet(1, false);
    expect(lq.lines.map((l) => l.enable)).toEqual([true, false, true]);
    expect(lq.groupOf(0)).not.toBe(lq.groupOf(1));
    expect(lq.groupOf(1)).toBe(-1);
    f.enableLineSet(-1, false);
    expect(lq.lines[2]!.enable).toBe(true);
    f.disableAllLines();
    expect(lq.lines.every((l) => !l.enable)).toBe(true);
  });

  test("open -> start -> clear -> open next -> go next on the start set -> start", () => {
    // sets: 0 = sub 0 main, 1 = the corridor (sub 0's end, sub 1's start), 2 = sub 1 main
    const lq = lineQuery([line(0, [0, 0, 0], [1000, 0, 0]), line(1, [1000, 0, 0], [1500, 0, 0]), line(2, [1500, 0, 0], [3000, 0, 0])]);
    const d = dungeonOf([[
      sub(0, -1, 1, [cond(ClearCondition.KILL_ALL_ACTIVE_NPC, [{ clearType: ClearType.SUB_STAGE, stage: 0, subStage: 1, rate: 100, endingSpeechIndex: 0 }])], { curtains: [{ lineIndex: 1, atStart: false, lookLeft: true }] }),
      sub(2, 1, -1, [cond(ClearCondition.KILL_ALL_ACTIVE_NPC, [{ clearType: ClearType.STAGE, stage: 1, subStage: 0, rate: 100, endingSpeechIndex: 0 }], { delay: 1 })], { curtains: [{ lineIndex: 1, atStart: true, lookLeft: false }] }),
    ]]);
    const g = game((s) => [{ keyCode: 0, npcID: 10 + s, active: true }, { keyCode: 0, npcID: 99, active: false }]);
    const f = new DungeonFlow(d, 0, lq, g.hooks, { rand: () => 0 });
    f.start();
    const enabled = () => lq.lines.map((l) => l.enable);
    // StageStart: all off, sub 0 opens and starts at once (start set none, main 0, end 1 on)
    expect(f.now?.index).toBe(0);
    expect(f.now?.started).toBe(true);
    expect(enabled()).toEqual([true, true, false]);
    expect(g.npcs.length).toBe(2);
    expect(f.now!.curtains.length).toBe(1);
    expect(g.particles.map((p) => p.name)).toEqual(["CurtainRing", "CurtainRingCounter", "CurtainCenter"]);
    run(f, 0.5);
    expect(f.now?.index).toBe(0);
    // kill the active NPC: the inactive one does not count
    g.npcs[0]!.dead = true;
    run(f, 1 / 60);
    expect(f.now?.index).toBe(1);
    expect(f.now?.started).toBe(false);
    expect(f.before?.index).toBe(0);
    expect(f.goEffect).toBe(GoType.RIGHT);
    expect(g.go).toEqual([[GoType.RIGHT, true]]);
    expect(g.sounds).toEqual(["Go.ogg"]);
    // the end set stays on (before's end off, now's start on: the same set)
    expect(enabled()).toEqual([true, true, false]);
    // not on the start set yet
    g.user.lastTouchLine = 0;
    run(f, 1);
    expect(f.now?.started).toBe(false);
    g.user.lastTouchLine = 1;
    run(f, 1 / 60);
    expect(f.now?.started).toBe(true);
    expect(f.goEffect).toBeUndefined();
    expect(g.go.at(-1)).toEqual([GoType.RIGHT, false]);
    // CloseBeforeSubStage + DeleteBeforeSubStage, then now.Start(): sets 1 and 2
    expect(enabled()).toEqual([false, true, true]);
    // sub 0's NPCs deleted, sub 1's created
    expect(g.npcs.map((n) => n.npcID)).toEqual([11, 99]);
    // sub 0's curtain broke, sub 1's was made
    expect(f.before!.curtains[0]!.broken).toBe(true);
    expect(g.particles.filter((p) => p.name.startsWith("CurtainBreak")).length).toBe(5);
    expect(g.sounds).toContain("GlassChash.ogg");
    expect(f.now!.curtains.length).toBe(1);
    // the delay: 1 s after the kill
    g.npcs[0]!.dead = true;
    run(f, 0.5);
    expect(f.result).toBeUndefined();
    expect(f.now!.checkedClear).toBe(true);
    run(f, 0.6);
    expect(f.result).toMatchObject({ clearType: ClearType.STAGE, stage: 1 });
    expect(g.cleared).toEqual([ClearType.STAGE]);
    expect(f.events.map((e) => e.e.kind)).toEqual(["open", "start", "condition", "clear", "open", "goNext", "start", "condition", "clear"]);
  });

  test("curtain: placed at the line end +200, turned to the line; hit once per approach", () => {
    const g = game();
    const ld = line(0, [0, 0, 0], [500, 0, 0]);
    const c = new CurtainRun({ lineIndex: 0, atStart: false, lookLeft: true }, ld, g.hooks);
    expect(c.pos).toEqual([500, 200, 0]);
    expect(c.rotateDegree).toEqual([0, 70, 0]);
    expect(g.particles[0]!.pos).toEqual([505, 200, 0]);
    expect(g.particles[1]!.pos).toEqual([495, 200, 0]);
    expect(g.particles[2]!.addRotate).toEqual([0, 70, 45]);
    const u = { pos: [495, 0, 0] as Vec3, lastTouchLine: 0, footOnLine: true, dead: false };
    c.frameMove([u]);
    c.frameMove([u]);
    expect(c.hits).toBe(1);
    expect(g.particles.slice(3).map((p) => p.name)).toEqual(["CurtainHitTick", "CurtainHitCircle"]);
    expect(g.particles[3]!.landPosition).toBe(0);
    expect(g.shakes).toBe(1);
    u.pos = [489, 0, 0]; c.frameMove([u]); // 11: out of reach, not yet re-armed
    u.pos = [495, 0, 0]; c.frameMove([u]);
    expect(c.hits).toBe(1);
    u.pos = [480, 0, 0]; c.frameMove([u]); // 20 >= 15: re-armed
    u.pos = [500, 0, 0]; c.frameMove([u]);
    expect(c.hits).toBe(2);
    // too high
    u.pos = [480, 0, 0]; c.frameMove([u]);
    u.pos = [500, 401, 0]; c.frameMove([u]);
    expect(c.hits).toBe(2);
    c.break(u);
    expect(g.destroyed.length).toBe(3);
    const right = new CurtainRun({ lineIndex: 0, atStart: true, lookLeft: false }, ld, g.hooks);
    expect(right.pos).toEqual([0, 200, 0]);
    expect(right.rotateDegree).toEqual([0, 110, 0]);
  });

  test("next stage: the rate roll, the fallback, STAGE_SECRET (solo: normal)", () => {
    const lq = lineQuery([line(0, [0, 0, 0], [100, 0, 0])]);
    const n = (clearType: ClearType, stage: number, rate: number) => ({ clearType, stage, subStage: 0, rate, endingSpeechIndex: 0 });
    let r = 0;
    const f = new DungeonFlow(dungeonOf([[sub(0, -1, -1, [])]]), 0, lq, game().hooks, { rand: () => r });
    const c = cond(ClearCondition.KILL_ALL_ACTIVE_NPC, [n(ClearType.STAGE, 1, 30), n(ClearType.STAGE, 2, 30)]);
    r = 129; // 29
    expect(f.pickNext(c)?.stage).toBe(1);
    r = 30;
    expect(f.pickNext(c)?.stage).toBe(2);
    r = 99; // past every rate: the last entry
    expect(f.pickNext(c)?.stage).toBe(2);
    expect(f.pickNext(cond(ClearCondition.KILL_ALL_ACTIVE_NPC, [n(ClearType.STAGE_SECRET, 3, 0), n(ClearType.STAGE_SECRET, 7, 0), n(ClearType.STAGE_SECRET, 8, 0)])))
      .toMatchObject({ clearType: ClearType.STAGE, stage: 3 });
  });

  test("clear conditions: key codes, NPC types, kill counts, time, portal", () => {
    const lq = lineQuery([line(0, [0, 0, 0], [100, 0, 0]), line(0, [100, 0, 0], [200, 0, 0])]);
    const next = [{ clearType: ClearType.GAME, stage: 0, subStage: 0, rate: 100, endingSpeechIndex: 0 }];
    const make = (c: ClearCond, npcs: Omit<FlowNPC, "subStage" | "dead">[]) => {
      const g = game(() => npcs);
      const f = new DungeonFlow(dungeonOf([[sub(0, -1, -1, [c])]]), 0, lq, g.hooks, { rand: () => 0 });
      f.start();
      return { f, g };
    };
    {
      const { f, g } = make(cond(ClearCondition.KILL_KEYCODE_NPC, next, { npcKeyCodes: [{ key: 5, count: 0 }] }), [{ keyCode: 5, npcID: 1, active: true }, { keyCode: 0, npcID: 2, active: true }]);
      expect(f.now!.originalKeyCount.get(5)).toBe(1);
      g.npcs[1]!.dead = true; run(f, 0.1);
      expect(f.result).toBeUndefined();
      g.npcs[0]!.dead = true; run(f, 0.1);
      expect(f.result?.clearType).toBe(ClearType.GAME);
      expect(f.now!.boss).toBe(true);
    }
    {
      // a key code with no NPC at the start never clears
      const { f } = make(cond(ClearCondition.KILL_KEYCODE_NPC, next, { npcKeyCodes: [{ key: 6, count: 0 }] }), [{ keyCode: 5, npcID: 1, active: true }]);
      run(f, 0.5);
      expect(f.result).toBeUndefined();
    }
    {
      const { f, g } = make(cond(ClearCondition.KILL_NPC_TYPE, next, { npcIDs: [7] }), [{ keyCode: 0, npcID: 7, active: false }, { keyCode: 0, npcID: 7, active: true }, { keyCode: 0, npcID: 8, active: true }]);
      g.npcs[0]!.dead = true; run(f, 0.1);
      expect(f.result).toBeUndefined();
      g.npcs[1]!.dead = true; run(f, 0.1);
      expect(f.result?.clearType).toBe(ClearType.GAME);
    }
    {
      const { f, g } = make(cond(ClearCondition.KILL_KEYCODE_NPC_COUNT, next, { npcKeyCodes: [{ key: 3, count: 2 }] }), [{ keyCode: 3, npcID: 1, active: true }, { keyCode: 3, npcID: 1, active: true }, { keyCode: 3, npcID: 1, active: true }]);
      g.npcs[0]!.dead = true; run(f, 0.1);
      expect(f.killedKeyCodes.get(3)).toBe(1);
      expect(f.result).toBeUndefined();
      g.npcs[2]!.dead = true; run(f, 0.1);
      expect(f.result?.clearType).toBe(ClearType.GAME);
    }
    {
      const { f, g } = make(cond(ClearCondition.KILL_KEYCODE_NPC_ANY, next, { npcKeyCodes: [{ key: 1, count: 0 }, { key: 2, count: 0 }] }), [{ keyCode: 1, npcID: 1, active: true }, { keyCode: 2, npcID: 1, active: true }]);
      run(f, 0.1);
      expect(f.result).toBeUndefined();
      g.npcs[1]!.dead = true; run(f, 0.1);
      expect(f.result?.clearType).toBe(ClearType.GAME);
    }
    {
      const { f } = make(cond(ClearCondition.TIME, next, { clearTime: 2 }), [{ keyCode: 0, npcID: 1, active: true }]);
      run(f, 1.9);
      expect(f.result).toBeUndefined();
      run(f, 0.2);
      expect(f.result?.clearType).toBe(ClearType.GAME);
    }
    {
      const { f, g } = make(cond(ClearCondition.PORTAL_AFTER_KILL_ALL_ACTIVE_NPC, next, { portalLines: [1] }), [{ keyCode: 0, npcID: 1, active: true }]);
      g.user.lastTouchLine = 0;
      run(f, 0.1);
      expect(g.particles.length).toBe(0);
      g.npcs[0]!.dead = true; run(f, 0.1);
      // the magic square on the portal line (centre, +3 y), once
      expect(g.particles.map((p) => [p.name, p.pos])).toEqual([["Peita_Teleport_MagicSquare01", [150, 3, 0]]]);
      expect(f.result).toBeUndefined();
      g.user.lastTouchLine = 1; run(f, 0.1);
      expect(f.result?.clearType).toBe(ClearType.GAME);
      expect(g.particles.length).toBe(1);
    }
  });

  test("ChangeLineTypeAfterStageClear: matching stage / sub-stage lines change, with a magic square", () => {
    const lq = lineQuery([
      line(0, [0, 0, 0], [100, 0, 0], { lineTypeAfterClearStage: LineType.POTAL }),
      line(0, [100, 0, 0], [200, 0, 0], { lineTypeAfterClearStage: LineType.POTAL, changeAfterClearStage: 1 }),
      line(0, [200, 0, 0], [300, 0, 0], { lineTypeAfterClearStage: LineType.POTAL, changeAfterClearStage: 0, changeAfterClearSubStage: 0 }),
    ]);
    const g = game();
    const f = new DungeonFlow(dungeonOf([[sub(0, -1, -1, [cond(ClearCondition.KILL_ALL_ACTIVE_NPC, [{ clearType: ClearType.GAME, stage: 0, subStage: 0, rate: 100, endingSpeechIndex: 0 }])])]]), 0, lq, g.hooks, { rand: () => 0 });
    f.start();
    run(f, 0.1);
    expect(lq.lines.map((l) => l.lineType)).toEqual([LineType.POTAL, LineType.NORMAL, LineType.POTAL]);
    expect(g.particles.map((p) => p.pos[0])).toEqual([50, 250]);
  });
});

describe.skipIf(!existsSync("data/data001.kom"))("dungeon flow on HK dungeons", () => {
  const assets = new KomAssets();
  const { host } = createClientLua(assets, { record: true });
  const dm = new DungeonManager(host);
  dm.load();
  const wm = new WorldManager(host);
  wm.load();
  const open = (id: number, stage = 0) => {
    const d = dm.createDungeon(id)!;
    const w = wm.openWorld(wm.worldData(d.stages[stage]!.worldID)!, { inGame: true });
    return { d, lq: new LineQuery(w.lineMap!) };
  };

  test("StartGoEffect: SubStageGo* GameMajor screen planes at the source's positions; the arrow blinks (first at 1 s, 0.7 s on)", () => {
    const systems = loadParticleSystems((n) => assets.read(n));
    expect(Object.keys(GO_PARTICLES).map(Number)).toEqual([GoType.RIGHT, GoType.LEFT, GoType.UP, GoType.DOWN]);
    expect(GO_PARTICLES[GoType.RIGHT]!.pos).toEqual([850, 300, 0]);
    expect(GO_PARTICLES[GoType.DOWN]!.pos).toEqual([500, 600, 0]);
    for (const g of Object.values(GO_PARTICLES)) {
      expect(FLOW_PARTICLES).toContainEqual({ system: "gameMajor", sequence: g!.sequence });
      const t = systems.systems.gameMajor.get(g!.sequence)!;
      expect(t).toBeDefined();
    }
    const pe = new ParticleEngine(systems, msvcRand(1));
    const s = pe.create("gameMajor", "SubStageGoRight", GO_PARTICLES[GoType.RIGHT]!.pos, { minEmitRate: 1, maxEmitRate: 1 })!;
    expect(s.particleType).toBe(ParticleType.PT_2D_PLANE);
    expect([...s.textures.values()]).toEqual(["HQ_SubStageGoRight.dds"]);
    expect(assets.has("HQ_SubStageGoRight.dds")).toBe(true);
    const on: boolean[] = [];
    for (let k = 1; k <= 180; k++) { pe.step(1 / 60); if (k % 15 === 0) on.push(s.particles.length > 0); }
    // every 0.25 s for 3 s: one particle a second (1.0, 2.0, 3.0), each 0.7 s
    expect(on).toEqual([false, false, false, true, true, true, false, true, true, true, false, true]);
  });

  test("Elder Wally Castle Lab (30230) stage 2: three sub-stages through their line sets and curtains", () => {
    const { d, lq } = open(30230, 2);
    const g = game((s) => d.stages[2]!.subStages[s]!.npcs.filter((n) => !n.subNpc).map((n) => ({ keyCode: n.keyCode, npcID: n.npcID, active: n.active })));
    const f = new DungeonFlow(d, 2, lq, g.hooks, { rand: () => 0 });
    f.start();
    const sets = () => [...new Set(lq.lines.filter((l) => l.enable).map((l) => l.lineSet))].sort();
    expect(sets()).toEqual([0, 1]);
    for (const [s, startSet, setsAfter] of [[1, 1, [1, 2, 3]], [2, 3, [3, 4]]] as const) {
      for (const n of g.npcs) n.dead = true;
      run(f, 0.1);
      expect(f.now!.index).toBe(s);
      expect(f.goEffect).toBe(GoType.LEFT);
      g.user.lastTouchLine = lq.lines.findIndex((l) => l.lineSet === startSet);
      run(f, 0.1);
      expect(f.now!.started).toBe(true);
      expect(sets()).toEqual([...setsAfter]);
    }
    expect(g.particles.filter((p) => p.name === "CurtainBreakSlash").length).toBe(3);
    for (const n of g.npcs) n.dead = true;
    run(f, 0.1);
    expect(f.result).toMatchObject({ clearType: ClearType.STAGE, stage: 3 });
  });

  test("Altera Below Tunnel (30260): the trigger functions run on the dungeon script (StartGoEffect at y >= 19000)", () => {
    const { d, lq } = open(30260);
    const user = { name: "u", pos: [0, 0, 0] as Vec3, lineIndex: 0, lastTouchLine: 0, footOnLine: true, dead: false };
    new NPCLua(host, { lineMap: lq.map, lq, npcs: () => [], users: () => [user], time: () => 0, bonePos: () => undefined });
    const lua = new DungeonFlowLua(host);
    const g = game(() => [{ keyCode: 0, npcID: 1, active: true }]);
    g.hooks.users = () => [user];
    g.hooks.trigger = (fn, s) => lua.trigger(fn, s);
    const f = new DungeonFlow(d, 0, lq, g.hooks);
    lua.attach(f);
    f.start();
    run(f, 3);
    expect(f.goEffect).toBeUndefined();
    user.pos = [0, 19500, 0];
    run(f, 1.2);
    expect(f.goEffect).toBe(GoType.RIGHT);
    expect(lua.calls.get("RF_STAGE0_SUB0_TRIGGER0")).toBe(1);
    expect([...lua.errors]).toEqual([]);
    // the Lua side clears the sub-stage through the sub-stage object
    expect(lua.trigger("CF_STAGE0_SUB0_TRIGGER1", f.now!)).toBe(false);
  });

  test("every dungeon's first stage plays to its end with instant kills (or waits for what it should)", () => {
    let played = 0;
    const stuck: Record<string, number> = {};
    for (const data of dm.dungeons.values()) {
      const d = dm.openDungeon(data);
      if (!d.ok || !d.stages.length) continue;
      const st = d.stages[0]!;
      // a line per line set the sub-stages use, so the go-next check can be met
      const setsUsed = [...new Set(st.subStages.flatMap((s) => [s.mainLineSet, s.startLineSet, s.endLineSet]).filter((x) => x >= 0))];
      const lq = lineQuery(setsUsed.map((s, i) => line(s, [i * 100, 0, 0], [i * 100 + 100, 0, 0])));
      const g = game((s) => st.subStages[s]!.npcs.filter((n) => !n.subNpc).map((n) => ({ keyCode: n.keyCode, npcID: n.npcID, active: n.active })));
      const f = new DungeonFlow(d, 0, lq, g.hooks, { rand: () => 0 });
      f.start();
      for (let k = 0; k < 40 && !f.result; k++) {
        for (const n of g.npcs) n.dead = true;
        const now = f.now!;
        if (!now.started) { const set = now.data.startLineSet >= 0 ? now.data.startLineSet : now.data.mainLineSet; g.user.lastTouchLine = lq.lines.findIndex((l) => l.lineSet === set); }
        run(f, 0.5);
      }
      if (f.result) { played++; continue; }
      // why it waits: no clear condition (tests, tutorials), a portal to step on, or NPCs only triggers create
      const conds = f.now!.data.clearConds;
      const why = !conds.length ? "none" : conds.some((c) => c.condition === ClearCondition.PORTAL_AFTER_KILL_ALL_ACTIVE_NPC) ? "portal"
        : !f.now!.data.npcs.length ? "trigger NPCs" : "?";
      stuck[why] = (stuck[why] ?? 0) + 1;
    }
    expect(played).toBe(162);
    expect(stuck).toEqual({ none: 46, portal: 6, "trigger NPCs": 15 });
  });
});
