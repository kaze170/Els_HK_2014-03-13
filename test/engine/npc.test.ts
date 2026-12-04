import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { DungeonManager, placeNPC } from "../../src/shared/engine/dungeon.ts";
import { LineType, type LineData, type LineMap, type Vec3 } from "../../src/shared/engine/linemap.ts";
import { LineQuery, lineToLine } from "../../src/shared/engine/linequery.ts";
import { findMoveBone, NPCSim, npcSimStatus } from "../../src/shared/engine/npcsim.ts";
import { readNPCScript, SCT, XAnimPlayType, type NPCScript } from "../../src/shared/engine/npcstates.ts";
import { msvcRand } from "../../src/shared/engine/particlesim.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { WorldManager } from "../../src/shared/engine/world.ts";
import { XSkinAnim } from "../../src/shared/engine/xmeshsim.ts";
import { loadModel, type Clip } from "../../src/shared/render/model.ts";

function line(i: number, s: Vec3, e: Vec3, o: Partial<LineData> = {}): LineData {
  const L = Math.hypot(e[0] - s[0], e[1] - s[1], e[2] - s[2]);
  return {
    lineIndex: i, lineType: LineType.NORMAL, enable: true, potalGroup: 0, stopFactor: 0, dustType: 0, beforeLine: -1, nextLine: -1,
    canDown: true, lineSet: 0, speed: 0, jumpSpeed: [0, 0], teleportLine: -1, enableWallJump: false, monsterAllowed: true, canPass: true,
    cliffHeight: 0, cameraIndex: -1, otherRoadUp: false, triggerId: -1, triggerOnLine: false, underWater: false, waterHeight: 0, buoyancy: 1,
    resistance: 1, animSpeed: 1, varianceOxygen: 0, lineColor: [1, 1, 1, 1], forceChangeColor: false, tempLineMap: false, directionOption: 0,
    keyStopTime: 0, lineTypeAfterClearStage: -1, changeAfterClearStage: -1, changeAfterClearSubStage: -1, portalWhenActiveRaid: false,
    startPos: s, endPos: e, dirVector: [(e[0] - s[0]) / L, (e[1] - s[1]) / L, (e[2] - s[2]) / L], ...o,
  };
}
function map(lines: LineData[]): LineMap {
  return { fileName: "t", landHeight: 0, lines, walls: lines.filter((l) => l.lineType === LineType.WALL).map((l) => l.lineIndex), startPos: new Map(), redTeamStart: [], blueTeamStart: [], cameras: [], rejected: 0 } as unknown as LineMap;
}

describe("CKTDGLineMap queries (linequery.ts)", () => {
  // a floor (0) linked to a ramp (1), a platform above (2), a wall (3)
  const lm = map([
    line(0, [0, 0, 0], [1000, 0, 0], { nextLine: 1 }),
    line(1, [1000, 0, 0], [1500, 200, 0], { beforeLine: 0 }),
    line(2, [200, 300, 0], [600, 300, 0]),
    line(3, [1800, 0, 0], [1800, 1000, 0], { lineType: LineType.WALL }),
  ]);
  const q = new LineQuery(lm);

  test("KTDXCollision::LineToLine: closest points and the Manhattan radius", () => {
    const r = lineToLine([500, 10, 0], [500, -10, 0], [0, 0, 0], [1000, 0, 0], 1);
    expect(r.hit).toBe(true);
    expect(r.b[0]).toBeCloseTo(500, 4);
    expect(lineToLine([500, 50, 0], [500, 40, 0], [0, 0, 0], [1000, 0, 0], 30).hit).toBe(false);
  });

  test("line groups follow two-way links", () => {
    expect(q.groupOf(0)).toBe(q.groupOf(1));
    expect(q.groupOf(2)).not.toBe(q.groupOf(0));
  });

  test("IsOnLine / GetLandPosition / CanDown / CanPassUp / CrossedWall", () => {
    expect(q.isOnLine([300, 10, 0], 30, 0, true)?.line).toBe(0);
    expect(q.isOnLine([300, 100, 0], 30, 0, true)).toBeUndefined();
    // from above the platform the highest line under the point wins
    expect(q.landPosition([400, 500, 0], 30).line).toBe(2);
    const d = q.canDown([400, 300, 0], 30, [400, 300, 0], 2, true, true);
    expect(d.ok).toBe(true);
    expect(d.line).toBe(0);
    expect(q.canPassUp([400, 280, 0])).toBe(true); // lines are passable by default
    expect(q.crossedWall([1790, 50, 0], [1810, 50, 0])).toBe(true);
    expect(q.crossedWall([1700, 50, 0], [1750, 50, 0])).toBe(false);
  });
});

describe("CKTDGXSkinAnim timers", () => {
  const clip: Clip = { name: "A", ticksPerSecond: 4800, period: 4800, playback: 0, tracks: [] };
  test("EventTimer fires on every loop, EventTimerOneshot once per Play / ResetOneshot", () => {
    const a = new XSkinAnim([clip]);
    a.changeAnim(0, false);
    a.play("XAP_LOOP");
    let ev = 0, once = 0;
    for (let i = 0; i < 60 * 3; i++) {
      a.frameMove(1 / 60);
      if (a.eventTimer(0.5)) ev++;
      if (a.eventTimerOneshot(0.5)) once++;
    }
    expect(ev).toBeGreaterThanOrEqual(2);
    expect(once).toBe(1);
  });
});

const KOM = existsSync("data/data001.kom");

describe.skipIf(!KOM)("CX2GUNPC state machine (npcsim.ts) on Bee.lua", () => {
  const assets = new KomAssets();
  const { host } = createClientLua(assets, { record: false });
  const script = readNPCScript(host.vm, host.loadManager("Bee.lua")!, "Bee.lua") as NPCScript;

  test("INIT_STATE / state tables / INIT_PHYSIC / INIT_AI", () => {
    expect(script.missingTables).toEqual([]);
    expect(script.unknownNext).toEqual([]);
    const id = script.stateIds;
    expect(script.stateTypes.START_STATE).toBe(id.BEE_START);
    expect(script.stateTypes.WAIT_STATE).toBe(id.BEE_WAIT);
    const wait = script.states[id.BEE_WAIT!]!;
    expect(wait.playType).toBe(XAnimPlayType.XAP_LOOP);
    expect(wait.eventIntervals).toEqual([2]);
    const ct = wait.events.find((e) => e.type === SCT.CONDITION_TABLE)!;
    expect(ct.next).toBe(id.BEE_ATTACK!);
    expect(ct.cond?.distanceToTarget).toBe(150);
    expect(script.states[id.BEE_ATTACK!]!.coolTime).toBe(2);
    expect(script.physic).toMatchObject({ reloadAccel: 2000, gAccel: 4000, maxGSpeed: -2000, walkSpeed: 400, jumpSpeed: 1500 });
    expect(script.ai?.target).toMatchObject({ interval: 2, nearRange: 150, range: 400, lostRange: 600 });
  });

  test("a deterministic run in El_Forest_West_Stage3: start, chase, attack, jump", async () => {
    const { host: h2 } = createClientLua(assets, { record: false });
    const dm = new DungeonManager(h2);
    dm.load();
    const wm = new WorldManager(h2);
    wm.load();
    const st = dm.createDungeon(32200)!.stages[0]!;
    const lm = wm.openWorld(wm.worldData(st.worldID)!, { inGame: true }).lineMap!;
    const bee = st.subStages[0]!.npcs[0]!;
    const p = placeNPC(bee, bee.startPos[0]!, lm)!;
    const model = await loadModel(assets.read("Motion_Bee_Basic.x")!);
    const target = { name: "player", pos: [p.pos[0] - 350, p.pos[1], p.pos[2]] as Vec3, lineIndex: p.lineIndex };
    const sim = new NPCSim(script, lm, model.clips, { pos: p.pos, lineIndex: p.lineIndex, right: bee.isRight, dirDegree: p.dirDegree, rand: msvcRand(1), targets: [target], moveBone: findMoveBone(model.frames) });
    const states: string[] = [];
    for (let i = 0; i < 60 * 16; i++) {
      sim.step(1 / 60);
      if (states[states.length - 1] !== sim.stateName) states.push(sim.stateName);
      expect(sim.pos[1]).toBeGreaterThanOrEqual(959.9); // never below the floor line
    }
    expect(states.slice(0, 5)).toEqual(["BEE_START", "BEE_WAIT", "BEE_WALK", "BEE_WAIT", "BEE_ATTACK"]);
    expect(states).toContain("BEE_JUMP_UP");
    expect(states).toContain("BEE_JUMP_LANDING");
    const s = npcSimStatus(sim);
    expect(s.target).toBe("player");
    expect(s.foot).toBe(true);
    // it walked toward the target (left) and stopped within the chase gap
    expect(Math.abs(sim.pos[0] - target.pos[0])).toBeLessThan(150);
    expect(sim.right).toBe(false);
  });
});
