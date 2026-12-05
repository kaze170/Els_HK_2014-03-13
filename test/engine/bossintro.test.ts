import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { ClearCondition, ClearType, DungeonManager, GoType, type ClearCond, type Dungeon, type SubStageData } from "../../src/shared/engine/dungeon.ts";
import { BOSS_INTRO_PARTICLES, DungeonFlow, showBossNameAtStart, type FlowNPC } from "../../src/shared/engine/dungeonflow.ts";
import { LineType, type LineData, type LineMap } from "../../src/shared/engine/linemap.ts";
import { LineQuery } from "../../src/shared/engine/linequery.ts";
import { loadParticleSystems, particleSystemsFromSubset } from "../../src/shared/engine/particles.ts";
import { msvcRand, ParticleEngine } from "../../src/shared/engine/particlesim.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { ParticleType } from "../../src/shared/formats/particle.ts";
import { StringTable } from "../../src/shared/formats/ess.ts";

const KOM = existsSync("data/data001.kom");
const npc = (more: Partial<FlowNPC>): FlowNPC => ({ subStage: 0, keyCode: 0, npcID: 1, active: true, dead: false, ...more });

describe("CX2DungeonSubStage::ShowBossNameAtStart", () => {
  test("once per sub-stage, only after 0.01 s; every NPC of the list is checked", () => {
    const sub = { time: 0, bossNameWasShown: false };
    const shown: [number, string | undefined][] = [];
    const list = [npc({ npcID: 1, showBossName: true, bossNameTexture: "HQ_BOSS_Name_A.dds" }), npc({ npcID: 2 }), npc({ npcID: 3, showSubBossName: true })];
    const show = (n: FlowNPC, t: string | undefined) => shown.push([n.npcID, t]);
    expect(showBossNameAtStart(sub, list, show)).toBe(0);
    sub.time = 0.01;
    expect(showBossNameAtStart(sub, list, show)).toBe(0); // elapsed must exceed 0.01
    sub.time = 0.0167;
    expect(showBossNameAtStart(sub, list, show)).toBe(2);
    expect(shown).toEqual([[1, "HQ_BOSS_Name_A.dds"], [3, undefined]]);
    expect(sub.bossNameWasShown).toBe(true);
    sub.time = 5;
    expect(showBossNameAtStart(sub, list, show)).toBe(0);
  });

  test("SHOW_BOSS_NAME_DELAY_TIME: before the delay a boss falls to the sub-boss branch (danger alone) or waits", () => {
    const shown: [number, string | undefined][] = [];
    const show = (n: FlowNPC, t: string | undefined) => shown.push([n.npcID, t]);
    const late = { time: 0, bossNameWasShown: false };
    const boss = npc({ npcID: 7, showBossName: true, showBossNameDelayTime: 16, bossNameTexture: "N.dds" });
    for (let k = 1; k <= 16 * 60 + 1; k++) { late.time = k / 60; showBossNameAtStart(late, [boss], show); }
    expect(shown).toEqual([[7, "N.dds"]]);
    expect(late.time).toBeGreaterThan(16);
    // a boss that is also a sub-boss gets the danger pair at once (the else branch) and the flag stops its name
    shown.length = 0;
    const both = { time: 0.02, bossNameWasShown: false };
    showBossNameAtStart(both, [npc({ npcID: 8, showBossName: true, showSubBossName: true, showBossNameDelayTime: 16, bossNameTexture: "N.dds" })], show);
    expect(shown).toEqual([[8, undefined]]);
    // no texture: the danger pair alone
    shown.length = 0;
    showBossNameAtStart({ time: 1, bossNameWasShown: false }, [npc({ npcID: 9, showBossName: true, bossNameTexture: "" })], show);
    expect(shown).toEqual([[9, undefined]]);
  });

  test("DungeonFlow runs it for the started sub-stage and calls the bossIntro hook once", () => {
    const line = { lineType: LineType.NORMAL, enable: true, lineSet: 0, startPos: [0, 0, 0], endPos: [1000, 0, 0], dirVector: [1, 0, 0], beforeLine: -1, nextLine: -1, lineTypeAfterClearStage: LineType.INVALID, changeAfterClearStage: -1, changeAfterClearSubStage: -1 } as LineData;
    const lq = new LineQuery({ lines: [line], walls: [], startPos: new Map(), redTeamStart: [], blueTeamStart: [], cameras: [] } as unknown as LineMap);
    const cond: ClearCond = { condition: ClearCondition.KILL_ALL_ACTIVE_NPC, enable: true, delay: 0, next: [{ clearType: ClearType.GAME, stage: 0, subStage: 0, rate: 100, endingSpeechIndex: 0 }], portalLines: [], npcKeyCodes: [], npcIDs: [], clearTime: -1 };
    const sub = { mainLineSet: 0, startLineSet: -1, endLineSet: -1, goType: GoType.RIGHT, clearConds: [cond], curtains: [], triggers: [], npcs: [], keyCodeStartState: [] } as unknown as SubStageData;
    const d = { data: { dungeonID: 1 }, ok: true, map: [], stages: [{ subStages: [sub] }] } as unknown as Dungeon;
    const npcs = [npc({ npcID: 218, showBossName: true, bossNameTexture: "HQ_BOSS_Name_WALLY_7TH.dds" })];
    const intros: [number, string | undefined][] = [];
    const f = new DungeonFlow(d, 0, lq, { npcs: () => npcs, users: () => [{ pos: [0, 0, 0], lastTouchLine: 0, footOnLine: true, dead: false }], bossIntro: (n, t) => intros.push([n.npcID, t]) });
    f.start();
    expect(f.now?.started).toBe(true);
    f.frameMove(1 / 60);
    expect(intros).toEqual([[218, "HQ_BOSS_Name_WALLY_7TH.dds"]]);
    for (let k = 0; k < 120; k++) f.frameMove(1 / 60);
    expect(intros.length).toBe(1);
    expect(f.now?.bossNameWasShown).toBe(true);
  });
});

describe.skipIf(!KOM)("the HK boss intro data", () => {
  const assets = new KomAssets();
  const systems = loadParticleSystems((n) => assets.read(n));

  test("GameMinorParticle: BOSS_DANGER / BOSS_DANGER_ADD / BOSS_NAME are screen planes; ChangeTexForce swaps every texture", () => {
    for (const q of BOSS_INTRO_PARTICLES) expect(systems.systems.gameMinor.has(q.sequence)).toBe(true);
    const pe = new ParticleEngine(particleSystemsFromSubset({ gameMinor: Object.fromEntries(BOSS_INTRO_PARTICLES.map((q) => [q.sequence, systems.systems.gameMinor.get(q.sequence)!])) }), msvcRand(1));
    const name = pe.create("gameMinor", "BOSS_NAME", [0, 0, 0])!;
    expect([...name.textures.values()].map((t) => t.toUpperCase())).toEqual(["NOALPHAIMAGE.DDS"]);
    expect(name.particleType).toBe(ParticleType.PT_2D_PLANE);
    name.changeTexForce("HQ_BOSS_Name_WALLY_7TH.dds");
    expect([...name.textures.values()]).toEqual(["HQ_BOSS_Name_WALLY_7TH.dds"]);
    const danger = pe.create("gameMinor", "BOSS_DANGER", [0, 0, 0], { minEmitRate: 1000, maxEmitRate: 1000, triggerCount: 1, triggerTime: -1 })!;
    expect([...danger.textures.values()].map((t) => t.toUpperCase())).toEqual(["HQ_DANGER.DDS"]);
    expect(danger.particleType).toBe(ParticleType.PT_2D_PLANE);
    expect(pe.create("gameMinor", "BOSS_DANGER_ADD", [0, 0, 0])!.particleType).toBe(ParticleType.PT_2D_PLANE);
    expect(assets.has("HQ_DANGER.dds")).toBe(true);
    expect(assets.has("HQ_BOSS_Name_WALLY_7TH.dds")).toBe(true);
  });

  test("dungeon stage data: SHOW_BOSS_NAME / SHOW_SUB_BOSS_NAME / SHOW_BOSS_NAME_DELAY_TIME", () => {
    const strings = existsSync("data/general.ess") ? StringTable.parse(new Uint8Array(readFileSync("data/general.ess"))) : undefined;
    const { host } = createClientLua(assets, { record: false });
    const dm = new DungeonManager(host, strings);
    expect(dm.load()).toBe(true);
    let names = 0, subs = 0;
    const delays: string[] = [];
    for (const dd of dm.dungeons.values()) {
      for (const [si, s] of dm.openDungeon(dd).stages.entries()) for (const ss of s.subStages) for (const n of ss.npcs) {
        if (n.showBossName) names++;
        if (n.showSubBossName) subs++;
        if (n.showBossNameDelayTime !== -1) { delays.push(`${dd.dungeonID}:${si}:${n.npcID}:${n.showBossNameDelayTime}`); expect(n.showBossName).toBe(true); }
      }
    }
    expect({ names, subs }).toEqual({ names: 271, subs: 38 });
    expect(delays).toEqual(["33200:3:1164:16", "33201:4:1164:16", "33202:4:1164:16"]);
    const wally = dm.openDungeon(dm.dungeons.get(30230)!).stages[4]!.subStages[0]!.npcs.find((n) => n.npcID === 218)!;
    expect(wally).toMatchObject({ showBossName: true, showSubBossName: false, hasBossGage: true, showBossNameDelayTime: -1 });
  });
});
