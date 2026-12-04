import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { DungeonManager, placeNPC } from "../../src/shared/engine/dungeon.ts";
import { LineQuery } from "../../src/shared/engine/linequery.ts";
import { EngineObject, vec3Object } from "../../src/shared/engine/luahost.ts";
import { NPCLua, zVector } from "../../src/shared/engine/npclua.ts";
import { findMoveBone, NPCSim, NPCTimer, type NPCTargetUnit } from "../../src/shared/engine/npcsim.ts";
import { readNPCScript, type NPCScript } from "../../src/shared/engine/npcstates.ts";
import { msvcRand } from "../../src/shared/engine/particlesim.ts";
import { getRandomFloat, getRandomInt, RANDOM_NUMBER_COUNT } from "../../src/shared/engine/randomtable.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { UnitManager } from "../../src/shared/engine/unitmanager.ts";
import { WorldManager } from "../../src/shared/engine/world.ts";
import { loadModel } from "../../src/shared/render/model.ts";
import { LuaUserdata } from "../../src/shared/lua/types.ts";

describe("CKTDXRandomNumbers (randomtable.ts)", () => {
  test("s_RandomTable values, GetRandomInt / GetRandomFloat and index wrapping", () => {
    expect(RANDOM_NUMBER_COUNT).toBe(32000);
    // the first entries of the table: 15332, 7703, 31397, ...
    expect(getRandomFloat(0)).toBeCloseTo(15332 / 32000, 6);
    expect(getRandomInt(0)).toBe(47);
    expect(getRandomInt(1)).toBe(24); // 7703 / 320 = 24.07
    expect(getRandomInt(2)).toBe(98); // 31397 -> 98.1
    expect(getRandomInt(32000)).toBe(getRandomInt(0));
    expect(getRandomInt(-1)).toBe(getRandomInt(31999));
  });
});

describe("CX2GUNPC::TIME_ELAPSED and GetZVector", () => {
  test("timers: restart, pause / resume, EventTimer between frames", () => {
    const t = new NPCTimer();
    t.frameMove(0.5);
    t.frameMove(0.5);
    expect(t.time).toBe(1);
    expect(t.eventTimer(0.75)).toBe(true);
    expect(t.eventTimer(0.5)).toBe(false);
    t.resumed = false;
    t.frameMove(0.5);
    expect(t.time).toBe(1);
    t.restart();
    expect(t.time).toBe(0);
  });
  test("GetZVector turns the dir vector about y", () => {
    expect(zVector([1, 0, 0])).toEqual([-0, 0, 1]);
    const z = zVector([Math.SQRT1_2, Math.SQRT1_2, 0]);
    expect(z[0]).toBeCloseTo(0, 6);
    expect(z[2]).toBeCloseTo(1, 6);
  });
});

const KOM = existsSync("data/data001.kom");

describe.skipIf(!KOM)("NPC script Lua hooks (npclua.ts)", () => {
  const assets = new KomAssets();
  const cl = createClientLua(assets, { record: true }, true);
  const host = cl.host;
  const um = new UnitManager(host);
  um.load();
  const { host: h2 } = createClientLua(assets, { record: false });
  const dm = new DungeonManager(h2);
  dm.load();
  const wm = new WorldManager(h2);
  wm.load();
  const st = dm.createDungeon(32200)!.stages[10]!;
  const lm = wm.openWorld(wm.worldData(st.worldID)!, { inGame: true }).lineMap!;
  const lq = new LineQuery(lm);
  const npcs: NPCSim[] = [];
  const users: NPCTargetUnit[] = [];
  const nl = new NPCLua(host, { lineMap: lm, lq, npcs: () => npcs, users: () => users, time: () => 0 }, cl.objects);

  const pporu = st.subStages[0]!.npcs.find((n) => n.npcID === 55)!;
  const file = um.npcs.get(55)!.templet.luaFileName;
  const env = host.loadManager(file)!;
  const script = readNPCScript(host.vm, env, file) as NPCScript;

  async function run(lua: boolean, secs: number) {
    const p = placeNPC(pporu, pporu.startPos[0]!, lm)!;
    const model = await loadModel(assets.read(um.npcMotion(55)!.motionFileName)!);
    const near = lq.nearestLine([4700, 960, 0], false);
    users.length = 0;
    users.push({ name: "player", pos: near.pos!, lineIndex: near.line });
    const sim = new NPCSim(script, lq, model.clips, {
      pos: p.pos, lineIndex: p.lineIndex, right: pporu.isRight, dirDegree: p.dirDegree, rand: msvcRand(1), targets: users,
      moveBone: findMoveBone(model.frames), lua: lua ? nl.hooks(env) : undefined, npcId: 55, uid: 1,
    });
    npcs.length = 0;
    npcs.push(sim);
    const states = new Set<string>();
    for (let i = 0; i < secs * 60; i++) { sim.step(1 / 60); states.add(sim.stateName); }
    return { sim, states };
  }

  test("the client registers CParticleEventSequence / CXMeshInstance / the handle classes", () => {
    for (const n of ["CParticleEventSequence", "CKTDGXMeshPlayer::CXMeshInstance", "CXMeshInstanceHandle", "CParticleEventSequenceHandle"]) {
      expect(host.vm.globals.getStr(n)).toBeDefined();
    }
  });

  test("value types are pushed by value: a GetPos result is a copy", async () => {
    const { sim } = await run(false, 0.1);
    const obj = nl.npcObject(sim);
    const ud = host.wrap(obj);
    const getPos = (host.vm.getMetatable(ud)!.getStr("GetPos")) as unknown;
    const [v] = host.vm.call(getPos as never, [ud]);
    expect(v).toBeInstanceOf(LuaUserdata);
    const impl = ((v as LuaUserdata).data as EngineObject).impl as { x: number; y: number };
    expect(impl.y).toBeCloseTo(sim.pos[1], 3);
    impl.y += 500;
    expect(sim.pos[1]).not.toBeCloseTo(impl.y, 3);
    expect(vec3Object([1, 2, 3]).impl).toEqual({ x: 1, y: 2, z: 3 });
  });

  test("WilliamPporu_Hard: CF_WILLIAM_PPORU_HAS_TARGET lets it leave WAIT_IDLE and attack", async () => {
    const off = await run(false, 14);
    expect([...off.states].filter((s) => /ATTACK/.test(s))).toEqual([]);
    nl.errors.clear();
    nl.calls.clear();
    const on = await run(true, 14);
    expect([...on.states].some((s) => /ATTACK/.test(s))).toBe(true);
    expect(nl.calls.get("CF_WILLIAM_PPORU_HAS_TARGET")).toBeGreaterThan(0);
    expect([...nl.errors]).toEqual([]);
  });

  test("every script of the stage's world runs its hooks without Lua errors", async () => {
    nl.errors.clear();
    const ids = new Set(dm.createDungeon(32200)!.stages.flatMap((s) => s.subStages.flatMap((ss) => ss.npcs.map((n) => n.npcID))));
    let ran = 0;
    for (const id of ids) {
      const f = um.npcs.get(id)?.templet.luaFileName;
      const e = f ? host.loadManager(f) : undefined;
      const sc = e && f ? readNPCScript(host.vm, e, f) : undefined;
      const mf = um.npcMotion(id)?.motionFileName;
      const b = mf ? assets.read(mf) : undefined;
      if (!sc || !b || !e) continue;
      const model = await loadModel(b);
      const start = lm.redTeamStart[0]!;
      const sim = new NPCSim(sc, lq, model.clips, { pos: start.pos, lineIndex: start.lineIndex, rand: msvcRand(3), targets: users, lua: nl.hooks(e), npcId: id, uid: 2 });
      npcs.length = 0;
      npcs.push(sim);
      for (let i = 0; i < 6 * 60; i++) sim.step(1 / 60);
      for (const v of sim.pos) expect(Number.isFinite(v)).toBe(true);
      ran++;
    }
    expect(ran).toBeGreaterThan(10);
    expect([...nl.errors]).toEqual([]);
  });

  test("CX2Game / CX2GUNPC bindings read the sim", async () => {
    const { sim } = await run(true, 1);
    const call = (obj: EngineObject, m: string, ...args: unknown[]) => {
      const ud = host.wrap(obj);
      const f = host.vm.getMetatable(ud)!.getStr(m) as never;
      return host.vm.call(f, [ud, ...(args as never[])])[0];
    };
    const npc = nl.npcObject(sim);
    expect(call(nl.game, "LiveUserUnitNum")).toBe(1);
    expect(call(nl.game, "GetNPCUnitListSize")).toBe(1);
    expect(call(npc, "GetIsRight")).toBe(sim.right);
    call(npc, "SetFlag_LUA", 3, true);
    expect(sim.flags[3]).toBe(true);
    call(npc, "SetTimerRestart", 2);
    sim.step(1 / 60);
    expect(call(npc, "GetTimerElapsedTime", 2)).toBeCloseTo(1 / 60, 5);
    expect(call(npc, "GetTimerElapsedTime", 10)).toBe(-1);
    expect(call(npc, "GetRandVal", 0)).toBe(getRandomInt(sim.randomTableIndex));
    expect(call(npc, "StateChange_LUA", "NO_SUCH_STATE", false)).toBe(false);
    const dist = host.vm.call(host.vm.globals.getStr("GetDistance_LUA") as never, [host.wrap(vec3Object([0, 0, 0])), host.wrap(vec3Object([3, 4, 0]))])[0];
    expect(dist).toBe(5);
  });
});
