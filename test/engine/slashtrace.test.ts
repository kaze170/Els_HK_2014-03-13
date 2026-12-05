import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Vec3 } from "../../src/shared/engine/linemap.ts";
import {
  argbColor, catmullRom, CurveType, DEFAULT_SLASH_TRACE_COLORS, SLASH_TRACE_MAX_SPLIT, SlashTrace, SlashTraceType, WeaponSlashTrace,
} from "../../src/shared/engine/slashtrace.ts";

const KOM = existsSync("data/data001.kom");
const BLUE = argbColor(0xcc5555ff);
const NONE = [0, 0, 0, 0] as const;
const pos = (t: SlashTrace, k: number): Vec3 => {
  const i = ((t.start + k) % t.vertexNum) * 3;
  return [t.positions[i]!, t.positions[i + 1]!, t.positions[i + 2]!];
};
/** a blade spinning around (0, 100, 0): up 150 out, down 30 */
const blade = (deg: number): { up: Vec3; down: Vec3 } => {
  const r = (deg * Math.PI) / 180;
  return { up: [Math.cos(r) * 150, 100 + Math.sin(r) * 150, 0], down: [Math.cos(r) * 30, 100 + Math.sin(r) * 30, 0] };
};
const alpha = (t: SlashTrace, k: number) => t.colors[((t.start + k) % t.vertexNum) * 4 + 3]!;

describe("CKTDGSlashTrace (slashtrace.ts)", () => {
  test("D3DCOLOR <-> D3DXCOLOR: 0xcc5555ff is (1/3, 1/3, 1, 0.8)", () => {
    expect(BLUE[0]).toBeCloseTo(0x55 / 255, 6);
    expect(BLUE[2]).toBeCloseTo(1, 6);
    expect(BLUE[3]).toBeCloseTo(0.8, 6);
    expect(DEFAULT_SLASH_TRACE_COLORS.tip).toBe(0xcc5555ff); // GetSlashTraceColors' tip default
  });
  test("vertex counts are made even and at least 2", () => {
    expect(new SlashTrace(1).vertexNum).toBe(2);
    expect(new SlashTrace(151).vertexNum).toBe(152);
  });
  test("Catmull-Rom passes through the inner points", () => {
    const p: Vec3[] = [[0, 0, 0], [10, 0, 0], [20, 5, 0], [40, 0, 0]];
    expect(catmullRom(p[0]!, p[1]!, p[2]!, p[3]!, 0)).toEqual([10, 0, 0]);
    expect(catmullRom(p[0]!, p[1]!, p[2]!, p[3]!, 1)).toEqual([20, 5, 0]);
  });
  test("an invisible add before anything is visible does nothing; the first visible one seeds the ring", () => {
    const t = new SlashTrace(10);
    t.disableTime = 0.4;
    t.addSlashData([0, 100, 0], [0, 0, 0], NONE);
    expect(t.hasVisibleVertex).toBe(false);
    t.addSlashData([5, 100, 0], [5, 0, 0], BLUE);
    expect(t.hasVisibleVertex).toBe(true);
    // every vertex collapsed onto up, then one pair pushed (spline point 3 = the seed itself)
    expect(t.start).toBe(8);
    expect(pos(t, 0)).toEqual([5, 100, 0]);
    expect(pos(t, 1)).toEqual([5, 0, 0]);
    expect(pos(t, 2)).toEqual([5, 100, 0]);
    // up keeps the alpha, down gets alpha / 10 (0.08 -> byte 20)
    expect(alpha(t, 0)).toBe(204);
    expect(alpha(t, 1)).toBe(20);
    expect(alpha(t, 2)).toBe(0);
  });
  test("smooth curve: a pair per frame while the blade moves <= 20, Catmull-Rom splits beyond, capped at 50", () => {
    const t = new SlashTrace(400);
    t.disableTime = 0.4;
    const add = (x: number) => t.addSlashData([x, 100, 0], [x, 0, 0], BLUE);
    add(0);
    const s0 = t.start;
    add(10); // spline 2 -> 3 is still 0 -> 0
    expect((s0 - t.start + 400) % 400).toBe(2);
    add(20); // points 2, 3 = 0, 10: 10 <= 20
    expect((s0 - t.start + 400) % 400).toBe(4);
    add(120); // points 2, 3 = 10, 20: 10
    add(220); // points 2, 3 = 20, 120: 100 -> 6 samples
    expect((s0 - t.start + 400) % 400).toBe(6 + 6 * 2);
    // the newest sample is the last Catmull-Rom step before point 3
    expect(pos(t, 0)[0]).toBeGreaterThan(20);
    expect(pos(t, 0)[0]).toBeLessThan(120);
    add(5000); // 120 -> 220: 6 samples
    const before = t.start;
    add(9000); // 220 -> 5000: (int)(4780 / 20) + 1 = 240 -> 50
    expect((before - t.start + 400) % 400).toBe(SLASH_TRACE_MAX_SPLIT * 2);
  });
  test("straight line pushes the given pair; highlight makes both ends opaque", () => {
    const t = new SlashTrace(8);
    t.curveType = CurveType.CT_STRAIGHT_LINE;
    t.highLight = true;
    t.addSlashData([1, 2, 3], [4, 5, 6], BLUE);
    expect(pos(t, 0)).toEqual([1, 2, 3]);
    expect(pos(t, 1)).toEqual([4, 5, 6]);
    expect(alpha(t, 0)).toBe(255);
    expect(alpha(t, 1)).toBe(255);
  });
  test("OnFrameMove fades the byte alphas by dt / disable time and stops drawing at 0", () => {
    const t = new SlashTrace(4);
    t.disableTime = 0.4;
    t.curveType = CurveType.CT_STRAIGHT_LINE;
    t.addSlashData([0, 100, 0], [0, 0, 0], BLUE);
    t.onFrameMove(1 / 60);
    // D3DXCOLOR -> D3DCOLOR rounds: (0.8 - 0.041667) * 255 = 193.375 -> 193
    expect(alpha(t, 0)).toBe(193);
    expect(alpha(t, 1)).toBe(9); // (20 / 255 - 0.041667) * 255 = 9.375 -> 9
    let frames = 1;
    while (t.hasVisibleVertex && frames < 100) { t.onFrameMove(1 / 60); frames++; }
    expect(t.drawable).toBe(false);
    // 0.8 / (1/60 / 0.4) = 19.2 frames
    expect(frames).toBeGreaterThanOrEqual(19);
    expect(frames).toBeLessThanOrEqual(21);
  });
  test("strip vertices start at the newest pair and wrap", () => {
    const t = new SlashTrace(6);
    t.curveType = CurveType.CT_STRAIGHT_LINE;
    t.addSlashData([1, 0, 0], [1, -1, 0], BLUE);
    t.addSlashData([2, 0, 0], [2, -1, 0], BLUE);
    const f = new Float32Array(t.stripVertices());
    expect([f[0], f[4], f[8], f[12]]).toEqual([2, 2, 1, 1]);
    const u8 = new Uint8Array(t.stripVertices());
    expect([u8[12], u8[13], u8[14], u8[15]]).toEqual([0x55, 0x55, 0xff, 204]);
  });
});

describe("CX2GameUnit::Weapon's traces (WeaponSlashTrace)", () => {
  test("my unit: 400-vertex trace (0.4 s, drawn once) and tip (0.5 s, drawn 3 times)", () => {
    const w = new WeaponSlashTrace();
    expect([w.trace.vertexNum, w.trace.disableTime, w.trace.drawCount]).toEqual([400, 0.4, 1]);
    expect([w.tip.vertexNum, w.tip.disableTime, w.tip.drawCount]).toEqual([400, 0.5, 3]);
    expect(new WeaponSlashTrace({ myUnit: false }).trace.vertexNum).toBe(150);
  });
  test("only inside the state's window [start, end) of the animation time; the tip is SLASH_TRACE_TIP_WIDE long", () => {
    const w = new WeaponSlashTrace();
    const win = { start: 0.07, end: 100, type: SlashTraceType.STT_DEFAULT };
    w.frameMove(1 / 60, { ...blade(0), animTime: 0.05, window: win, tipWide: 4 });
    expect(w.trace.hasVisibleVertex).toBe(false);
    for (let i = 0; i < 6; i++) w.frameMove(1 / 60, { ...blade(i * 20), animTime: 0.07 + i / 60, window: win, tipWide: 4 });
    expect(w.visibleFrames).toBe(6);
    expect(w.trace.hasVisibleVertex).toBe(true);
    // the tip pair is ~4 apart along the blade (a Catmull-Rom sample of 4-long pairs)
    const t = w.tip, i = t.start;
    const d = Math.hypot(t.positions[i * 3]! - t.positions[i * 3 + 3]!, t.positions[i * 3 + 1]! - t.positions[i * 3 + 4]!);
    expect(d).toBeCloseTo(4, 1);
    // outside the window the ring keeps moving with black, invisible pairs
    const s = w.trace.start;
    w.frameMove(1 / 60, { ...blade(140), animTime: 200, window: win, tipWide: 4 });
    expect(w.trace.start).not.toBe(s);
    expect(w.trace.colors[w.trace.start * 4 + 3]).toBe(0);
    // no window at all: never visible
    const n = new WeaponSlashTrace();
    for (let i = 0; i < 10; i++) n.frameMove(1 / 60, { ...blade(i * 20), animTime: i / 60, tipWide: 4 });
    expect(n.trace.hasVisibleVertex).toBe(false);
  });
  test("hyper colours; constant-width traces leave the tip alone", () => {
    const w = new WeaponSlashTrace();
    w.addByType(SlashTraceType.STT_DEFAULT, [0, 100, 0], [0, 0, 0], [0, 96, 0], { hyper: true });
    expect([...w.trace.colors.subarray(w.trace.start * 4, w.trace.start * 4 + 4)]).toEqual([0xff, 0x33, 0x33, 0xcc]);
    expect(w.tip.colors[w.tip.start * 4 + 3]).toBe(0xff);
    const c = new WeaponSlashTrace();
    c.addByType(SlashTraceType.STT_CONSTANT_WIDTH, [0, 100, 0], [0, 0, 0], [0, 96, 0], { lineDir: [1, 0, 0] });
    expect(c.trace.hasVisibleVertex).toBe(true);
    expect(c.tip.hasVisibleVertex).toBe(false);
  });
});

describe.skipIf(!KOM)("Elsword's SLASH_TRACE windows (game data)", () => {
  test("states and the weapon frames", async () => {
    const { KomAssets } = await import("../../src/node/komassets.ts");
    const { createClientLua } = await import("../../src/shared/engine/startup.ts");
    const { readUserScript } = await import("../../src/shared/engine/userstates.ts");
    const { loadModel } = await import("../../src/shared/render/model.ts");
    const assets = new KomAssets();
    const { host } = createClientLua(assets, { record: false });
    const s = readUserScript(host.vm, host.loadManager("Elsword_SwordMan.lua")!, "Elsword_SwordMan.lua");
    expect(s.states.ESSI_COMBO_Z1!.slashTraces[0]!.start).toBeCloseTo(0.07, 6);
    expect(s.states.ESSI_COMBO_Z1!.slashTraces[0]!.end).toBe(100);
    expect(s.states.ESSI_COMBO_Z1!.slashTraces[0]!.type).toBe(SlashTraceType.STT_DEFAULT);
    expect(s.states.ESSI_SI1_ES_MEGA_SLASH!.slashTraces[0]!.start).toBeCloseTo(0.1, 6);
    expect(s.states.ESSI_WAIT!.slashTraces[0]).toBeUndefined();
    expect(s.states.ESSI_COMBO_Z1!.slashTraceTipWide).toBe(4);
    const weapon = await loadModel(assets.read("Mesh_Elsword_Basic_Weapon.X")!);
    const names = weapon.frames.map((f) => f.name);
    expect(names).toContain("TRACE_START0");
    expect(names).toContain("TRACE_END0");
  });

  test("UserSim drive: Z combo traces from 0.07 s of COMBO_Z1, WAIT never", async () => {
    const { KomAssets } = await import("../../src/node/komassets.ts");
    const { createClientLua } = await import("../../src/shared/engine/startup.ts");
    const { readUserScript } = await import("../../src/shared/engine/userstates.ts");
    const { UserSim } = await import("../../src/shared/engine/usersim.ts");
    const { loadModel } = await import("../../src/shared/render/model.ts");
    const { findMoveBone } = await import("../../src/shared/engine/npcsim.ts");
    const { LineType } = await import("../../src/shared/engine/linemap.ts");
    const assets = new KomAssets();
    const { host } = createClientLua(assets, { record: false });
    const script = readUserScript(host.vm, host.loadManager("Elsword_SwordMan.lua")!, "Elsword_SwordMan.lua");
    const m = await loadModel(assets.read("Motion_Elsword_SwordMan.x")!);
    const line = {
      lineIndex: 0, lineType: LineType.NORMAL, enable: true, potalGroup: 0, stopFactor: 0, dustType: 0, beforeLine: -1, nextLine: -1,
      canDown: true, lineSet: 0, speed: 0, jumpSpeed: [0, 0], teleportLine: -1, enableWallJump: false, monsterAllowed: true, canPass: true,
      cliffHeight: 0, cameraIndex: -1, otherRoadUp: false, triggerId: -1, triggerOnLine: false, underWater: false, waterHeight: 0, buoyancy: 1,
      resistance: 1, animSpeed: 1, varianceOxygen: 0, lineColor: [1, 1, 1, 1], forceChangeColor: false, tempLineMap: false, directionOption: 0,
      keyStopTime: 0, lineTypeAfterClearStage: -1, changeAfterClearStage: -1, changeAfterClearSubStage: -1, portalWhenActiveRaid: false,
      startPos: [0, 0, 0], endPos: [6000, 0, 0], dirVector: [1, 0, 0],
    };
    const lm = { fileName: "t", landHeight: 0, lines: [line], walls: [], startPos: new Map(), redTeamStart: [], blueTeamStart: [], cameras: [], rejected: 0 } as never;
    const u = new UserSim(script, lm, m.clips, { pos: [2500, 0, 0], lineIndex: 0, moveBone: findMoveBone(m.frames), startState: "ESSI_WAIT" });
    const w = new WeaponSlashTrace();
    const DT = 1 / 60;
    let frame = 0;
    const firstTraced: Record<string, number> = {};
    const step = () => {
      u.step(DT);
      const st = script.states[u.nowState]!;
      const before = w.visibleFrames;
      w.frameMove(DT, { ...blade(frame++ * 15), animTime: u.anim.currTime, window: st.slashTraces[0], tipWide: st.slashTraceTipWide });
      if (w.visibleFrames > before && firstTraced[u.nowState] === undefined) firstTraced[u.nowState] = u.anim.currTime;
    };
    for (let i = 0; i < 30; i++) step();
    expect(w.visibleFrames).toBe(0);
    u.press("z"); step(); u.release("z");
    for (let i = 0; i < 40; i++) step();
    expect(firstTraced.ESSI_COMBO_Z1).toBeGreaterThanOrEqual(0.07);
    expect(firstTraced.ESSI_COMBO_Z1).toBeLessThan(0.07 + 2 * DT);
    expect(w.trace.hasVisibleVertex).toBe(true);
  });
});
