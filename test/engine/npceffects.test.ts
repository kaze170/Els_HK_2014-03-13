import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { loadDamageEffects } from "../../src/shared/engine/damageeffects.ts";
import { DungeonManager, placeNPC } from "../../src/shared/engine/dungeon.ts";
import { EffectType, loadEffectSets } from "../../src/shared/engine/effectsets.ts";
import { LineQuery } from "../../src/shared/engine/linequery.ts";
import { EngineObject, vec3Object } from "../../src/shared/engine/luahost.ts";
import { bytecodeStrings, npcEffectBundle, NPCEffects, npcEffectRefs, npcEffectSourcesFromBundle } from "../../src/shared/engine/npceffects.ts";
import { NPCLua } from "../../src/shared/engine/npclua.ts";
import { findMoveBone, NPCSim, type NPCTargetUnit } from "../../src/shared/engine/npcsim.ts";
import { npcEffectSetNames, readNPCScript, type NPCScript } from "../../src/shared/engine/npcstates.ts";
import { loadParticleSystems } from "../../src/shared/engine/particles.ts";
import { msvcRand } from "../../src/shared/engine/particlesim.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { UnitManager } from "../../src/shared/engine/unitmanager.ts";
import { WorldManager } from "../../src/shared/engine/world.ts";
import { loadXMeshPlayers } from "../../src/shared/engine/xmeshplayers.ts";
import { loadModel } from "../../src/shared/render/model.ts";
import { NPCPose } from "../../src/shared/render/npcsim.ts";
import { objectMatrix } from "../../src/shared/render/world.ts";
import type { LuaValue } from "../../src/shared/lua/types.ts";

const KOM = existsSync("data/data001.kom");

describe.skipIf(!KOM)("NPC effects (npceffects.ts)", () => {
  const assets = new KomAssets();
  const src = {
    sets: loadEffectSets(createClientLua(assets, { record: false }).host),
    systems: loadParticleSystems((n) => assets.read(n)),
    players: loadXMeshPlayers((n) => assets.read(n)),
    damage: loadDamageEffects(createClientLua(assets, { record: false }).host).templets,
  };
  const cl = createClientLua(assets, { record: false }, true);
  const host = cl.host;
  const um = new UnitManager(host);
  um.load();
  const KARUSO = 1219;
  const file = um.npcs.get(KARUSO)!.templet.luaFileName;
  const env = host.loadManager(file)!;
  const script = readNPCScript(host.vm, env, file) as NPCScript;
  const strings = bytecodeStrings(assets.read(file)!);

  test("bytecode string constants and the refs of Karuso_Battle_Master.lua", () => {
    expect(strings.has("INIT_STATE")).toBe(true);
    const refs = npcEffectRefs(src, script, strings);
    // the state tables' sets, plus sets / damage effects only the Lua functions name
    for (const n of npcEffectSetNames(script)) if (src.sets.sets.game.has(n)) expect(refs.sets).toContain(n);
    expect(refs.sets.length).toBeGreaterThan(npcEffectSetNames(script).length);
    expect(refs.damage).toContain("DAMAGE_EFFECT_SANDER_KAROO_MAGIC_ATTACK_C_ATTACKED_4");
    expect(refs.particles.length).toBeGreaterThan(50);
    // closed over the sets' entries: every particle a set names (and ships) is in
    for (const n of refs.sets) {
      for (const e of src.sets.sets.game.get(n)!.effects) {
        if (e.type === EffectType.ET_PARTICLE_GAME_MAJOR && src.systems.systems.gameMajor.has(e.name)) {
          expect(refs.particles.some((p) => p.system === "gameMajor" && p.sequence === e.name)).toBe(true);
        }
      }
    }
    // the bundle round trip keeps every templet
    const back = npcEffectSourcesFromBundle(JSON.parse(JSON.stringify(npcEffectBundle(src, refs))));
    expect([...back.sets.sets.game.keys()].sort()).toEqual([...refs.sets].sort());
    expect(back.damage.size).toBe(refs.damage.length);
    for (const p of refs.particles) expect(back.systems.systems[p.system].has(p.sequence)).toBe(true);
    for (const m of refs.meshes) expect(back.players.players[m.player].has(m.name)).toBe(true);
    // the damage-number fonts (engine/picchar.ts) ride along on the UI-major system
    for (const q of ["PicCharDamage", "PicCharRed", "PicCharBlue", "PicCharGreen", "PicCharYellow"]) {
      expect(refs.particles).toContainEqual({ system: "uiMajor", sequence: q });
    }
  });

  test("the damage fonts: NPCEffects.picChars draws through the same particle engine", () => {
    const fx = new NPCEffects({ ...src, picCharTextures: ["PC_1.dds", "PC_2.dds"] }, () => ({ clips: [] }), { rand: msvcRand(1) });
    expect([...fx.picChars.fonts.keys()]).toEqual(["damage", "red", "blue", "green", "yellow", "combo"]);
    const dmg = fx.picChars.get("damage")!;
    // only the listed files are opened
    expect([...dmg.seq!.textures.keys()]).toEqual([49, 50]);
    fx.picChars.draw("damage", 12, [0, 100, 0], [1, 0, 0]);
    fx.step(1 / 60);
    expect(dmg.seq!.particles.length).toBe(2);
    for (let i = 0; i < 60; i++) fx.step(1 / 60);
    expect(dmg.seq!.particles.length).toBe(0);
    expect(fx.particles.live.uiMajor.length).toBe(6);
  });

  const { host: h2 } = createClientLua(assets, { record: false });
  const dm = new DungeonManager(h2);
  dm.load();
  const wm = new WorldManager(h2);
  wm.load();
  const st = dm.createDungeon(33230)!.stages[3]!;
  const lm = wm.openWorld(wm.worldData(st.worldID)!, { inGame: true }).lineMap!;
  const lq = new LineQuery(lm);
  const npcs: NPCSim[] = [];
  const users: NPCTargetUnit[] = [];
  const world = { lineMap: lm, lq, npcs: () => npcs, users: () => users, time: () => 0 } as import("../../src/shared/engine/npclua.ts").NPCLuaWorld;
  const nl = new NPCLua(host, world, cl.objects);

  async function run(secs: number, seed = 1) {
    const unit = st.subStages[0]!.npcs.find((n) => n.npcID === KARUSO)!;
    const p = placeNPC(unit, unit.startPos[0]!, lm)!;
    const model = await loadModel(assets.read(um.npcMotion(KARUSO)!.motionFileName)!);
    const fx = new NPCEffects(src, () => ({ clips: [] }), { rand: msvcRand(seed), land: (q, r) => { const l = lq.landPosition(q, r); return { pos: l.pos, lineIndex: l.line }; } });
    world.effects = fx;
    users.length = 0;
    users.push({ name: "player", pos: [p.pos[0] - 300, p.pos[1], p.pos[2]], lineIndex: p.lineIndex });
    let self: NPCSim | undefined;
    const mb = findMoveBone(model.frames);
    const sim = new NPCSim(script, lq, model.clips, {
      pos: p.pos, lineIndex: p.lineIndex, right: unit.isRight, dirDegree: p.dirDegree, rand: msvcRand(seed), targets: users, moveBone: mb,
      lua: nl.hooks(env), npcId: KARUSO, uid: 1, hooks: fx.simHooks(() => self),
    });
    self = sim;
    const D = Math.PI / 180;
    const pose = new NPCPose(model, sim, () => objectMatrix(sim.pos, [sim.dirDegree[0] * D, sim.dirDegree[1] * D, sim.dirDegree[2] * D], [1, 1, 1]), mb?.frame);
    fx.addUnit(sim, pose);
    world.bonePos = (_n, b) => { pose.invalidate(); return pose.bonePos(b); };
    npcs.length = 0;
    npcs.push(sim);
    let maxParticles = 0;
    for (let i = 0; i < secs * 60; i++) {
      sim.step(1 / 60);
      pose.invalidate();
      fx.step(1 / 60);
      maxParticles = Math.max(maxParticles, fx.particles.instances().length);
      for (const s of fx.particles.instances()) for (const q of s.particles) expect(Number.isFinite(q.pos[0] + q.pos[1] + q.pos[2])).toBe(true);
    }
    return { sim, fx, pose, maxParticles };
  }

  test("Karuso's magic attack plays its effect sets and Lua damage effects on the line map", async () => {
    nl.errors.clear();
    const a = await run(9);
    expect([...nl.errors]).toEqual([]);
    expect(a.fx.stats.sets).toBeGreaterThan(0);
    expect(a.fx.stats.damage).toBeGreaterThan(0);
    expect(a.fx.sets.stats.created).toBeGreaterThan(0);
    expect(a.maxParticles).toBeGreaterThan(0);
    expect(a.fx.stats.setsMissing.size + a.fx.stats.damageMissing.size).toBe(0);
    // the bone the sets attach to follows the unit
    const hand = a.pose.bonePos("Bip01");
    expect(hand).toBeDefined();
    expect(Math.abs(hand![0] - a.sim.pos[0])).toBeLessThan(300);
    // deterministic for a seed
    const b = await run(9);
    expect(b.fx.live()).toEqual(a.fx.live());
    expect(b.fx.stats.particles).toBe(a.fx.stats.particles);
  });

  test("particle / mesh bindings act on the engine's instances; NULL for unknown templets", async () => {
    const { sim, fx } = await run(0.1);
    const call = (obj: EngineObject, m: string, ...args: unknown[]): LuaValue => {
      const ud = host.wrap(obj);
      const f = host.vm.getMetatable(ud)!.getStr(m) as never;
      return host.vm.call(f, [ud, ...(args as never[])])[0];
    };
    const unwrap = (v: LuaValue) => (v && typeof v === "object" && "data" in v ? (v as { data: EngineObject }).data : undefined);
    const name = [...src.systems.systems.gameMajor.keys()].find((n) => src.systems.systems.gameMajor.get(n)!.particleType !== undefined)!;
    const v2 = (x: number, y: number) => new EngineObject("D3DXVECTOR2", { x, y });
    const seqV = call(nl.majorParticle, "CreateSequence_LUA", name, host.wrap(vec3Object([1, 2, 3])), host.wrap(v2(-1, -1)), host.wrap(v2(-1, -1)));
    const seq = unwrap(seqV)!;
    expect(seq).toBeDefined();
    const inst = (seq.impl as { seq: import("../../src/shared/engine/particlesim.ts").SequenceInstance }).seq;
    expect(inst.position).toEqual([1, 2, 3]);
    call(seq, "SetPosition", host.wrap(vec3Object([10, 20, 30])));
    expect(inst.position).toEqual([10, 20, 30]);
    expect(call(nl.majorParticle, "IsLiveInstance", seqV)).toBe(true);
    call(nl.majorParticle, "DestroyInstance", seqV);
    fx.step(1 / 60);
    expect(call(nl.majorParticle, "IsLiveInstance", seqV)).toBe(false);
    expect(call(nl.majorParticle, "CreateSequence_LUA", "NO_SUCH_PARTICLE", host.wrap(vec3Object([0, 0, 0])), host.wrap(v2(-1, -1)), host.wrap(v2(-1, -1)))).toBeUndefined();
    expect(call(nl.majorXMesh, "CreateInstance_LUA", "NO_SUCH_MESH", host.wrap(vec3Object([0, 0, 0])), host.wrap(vec3Object([0, 0, 0])), host.wrap(vec3Object([0, 0, 0])))).toBeUndefined();
    // an unknown effect set gives the invalid handle (0)
    const h = unwrap(call(nl.effectSet, "PlayEffectSet_LUA", "NO_SUCH_SET", host.wrap(nl.npcObject(sim))));
    expect((h?.impl as { h: unknown }).h).toBe(0);
  });
});
