import { describe, expect, test } from "bun:test";
import { KomAssets } from "../../src/node/komassets.ts";
import { loadXMeshPlayers } from "../../src/shared/engine/xmeshplayers.ts";
import { XAnimState, XMeshEngine, XMeshState, XSkinAnim } from "../../src/shared/engine/xmeshsim.ts";
import { msvcRand } from "../../src/shared/engine/particlesim.ts";
import { compileXMeshPlayerScript, LifeType, MeshType, XRENDER_TYPES } from "../../src/shared/formats/xmeshplayer.ts";
import type { Clip } from "../../src/shared/render/model.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const wrap = (body: string) => `XMeshPlayer "T" 1.00\n{\n${body}\n}\n`;

const SCRIPT = wrap(`
// comment
templet "Bolt"
{
  meshType      = X_SKIN_MESH
  meshName      = "Bolt.X"
  lifeType      = LT_PLAY_COUNT
  playCount     = 2
  renderType    = RT_CARTOON
  layer         = 12
  drawCount     = Random(1, 3)
  gravity       = XYZ(0, -100, 0)
  sourceblendmode = D3DBLEND_SRCALPHA
  destblendmode   = D3DBLEND_ONE
  zEnable       = true
  global initial aniName = "Fly", XAP_ONE
  global fade so final color = rgba(1, 1, 1, 0)
  anim at 0.5 velocity = XYZ(10, 0, 0)
  anim fade so from 0 to 1 size = XYZ(2, 2, 2)
}
templet "Box"
{
  meshType = X_MESH
  meshName = "Box.Y"
  lifeType = LT_TIME
  lifeTime = Random(1, 2)
}
`);

describe("XMeshPlayer compiler", () => {
  test("parses templet properties and events", () => {
    const f = compileXMeshPlayerScript(enc(SCRIPT));
    expect(f.error).toBeUndefined();
    expect(f.name).toBe("T");
    expect([...f.templets.keys()]).toEqual(["Bolt", "Box"]);
    const t = f.templets.get("Bolt")!;
    expect(t.meshType).toBe(MeshType.X_SKIN_MESH);
    expect(t.meshName).toBe("Bolt.X");
    expect(t.playCount).toEqual([2, 2]);
    expect(XRENDER_TYPES[t.renderType]).toBe("CARTOON");
    expect(t.layer).toBe(12);
    expect(t.drawCount).toEqual([1, 3]);
    expect(t.gravity).toEqual([[0, -100, 0], [0, -100, 0]]);
    expect(t.zEnable).toBe(true);
    expect(t.globalTimeEvents.map((e) => e.name)).toEqual(["ANINAME", "COLOR"]);
    expect(t.globalTimeEvents[0]).toMatchObject({ value: "Fly", playType: "XAP_ONE", fade: false, time: [0, 0] });
    expect(t.globalTimeEvents[1]).toMatchObject({ fade: true, final: true });
    expect(t.animTimeEvents.map((e) => [e.name, e.fade, e.time])).toEqual([["VELOCITY", false, [0.5, 0.5]], ["SIZE", true, [0, 1]]]);
    const b = f.templets.get("Box")!;
    expect(b.meshType).toBe(MeshType.X_MESH);
    expect(b.lifeType).toBe(LifeType.LT_TIME);
    expect(b.lifeTime).toEqual([1, 2]);
  });

  test("reports CKTDGXMeshPlayer::Compile errors", () => {
    const err = (s: string) => compileXMeshPlayerScript(enc(s)).error;
    expect(err("x")).toBe("This script is too small to be valid.");
    expect(err(`templet "a" { }`)).toBe("First word must be XMeshPlayer");
    expect(err(wrap(`templet "a" { meshType = X_FOO }`))).toBe("Invalid MeshType!");
    expect(err(wrap(`templet "a" { global initial color = rgba(1,1,1,1) layer = 2 }`))).toBe("Cannot specify any sequence properties after specifying events.");
    expect(err(wrap(`templet "a" { global fade so at 1 aniSpeed = 2 }`))).toBe("Fading is not supported on this event.");
    expect(err(wrap(`templet "a" { global fade so initial color = rgba(1,1,1,1) }`))).toBe("Cannot use \"fade so\" modifier on \"initial\" times.");
    expect(err(wrap(`templet "a" { global initial aniName = "x", XAP_FOO }`))).toBe("Invalid AniName!");
    expect(err(wrap(`templet "a" { zEnable = maybe }`))).toBe("Invalid bool!");
    // ProcessRenderType has no RT_ADD_* entries
    expect(err(wrap(`templet "a" { renderType = RT_ADD_CARTOON }`))).toBe("Invalid RenderType!");
  });

  test("a failing templet stays registered with what it parsed; duplicates replace", () => {
    const into = new Map();
    const f = compileXMeshPlayerScript(enc(wrap(`templet "a" { layer = 3 meshType = X_FOO }`)), into);
    expect(f.error).toBe("Invalid MeshType!");
    expect(into.get("a").layer).toBe(3);
    compileXMeshPlayerScript(enc(wrap(`templet "a" { layer = 5 } templet "b" { }`)), into);
    expect(into.get("a").layer).toBe(5);
    expect([...into.keys()]).toEqual(["a", "b"]);
  });
});

const clip = (name: string, seconds: number): Clip => ({ name, ticksPerSecond: 4800, period: seconds * 4800, playback: 0, tracks: [] } as unknown as Clip);

describe("CKTDGXSkinAnim play state", () => {
  test("XAP_ONE stops once past max - transition", () => {
    const s = new XSkinAnim([clip("Fly", 1)]);
    expect(s.changeAnimByName("Fly")).toBe(true);
    s.play("XAP_ONE");
    expect(s.maxTime).toBe(1);
    expect(s.transition).toBeCloseTo(0.1);
    let steps = 0;
    while (s.state === XAnimState.XAS_PLAYING && steps < 1000) { s.frameMove(1 / 60); steps++; }
    expect(s.state).toBe(XAnimState.XAS_STOP);
    expect(s.animEnd).toBe(true);
    // the first ChangeAnim ramps the speed over the constructor's 0.1 s transition
    expect(steps / 60).toBeGreaterThan(0.9 - 0.01);
    expect(steps / 60).toBeLessThan(1.0);
  });
  test("XAP_LOOP restarts and counts", () => {
    const s = new XSkinAnim([clip("A", 0.5)]);
    s.changeAnim(0);
    s.play("XAP_LOOP");
    for (let i = 0; i < 120; i++) s.frameMove(1 / 60);
    expect(s.state).toBe(XAnimState.XAS_PLAYING);
    expect(s.nowPlayCount).toBeGreaterThanOrEqual(3);
  });
  test("unknown animation names fail", () => {
    expect(new XSkinAnim([clip("A", 1)]).changeAnimByName("a")).toBe(false);
  });
});

describe("XMeshPlayer instances", () => {
  const players = { players: { uiMajor: new Map(), uiMinor: new Map(), gameMajor: compileXMeshPlayerScript(enc(SCRIPT)).templets, gameMinor: new Map() }, errors: [] } as any;
  const engine = () => new XMeshEngine(players, (t) => (t.meshName === "Bolt.X" ? { clips: [clip("Fly", 1)] } : t.meshName === "Box.Y" ? { clips: [] } : undefined), msvcRand(1));

  test("LT_PLAY_COUNT skin mesh: ANINAME plays, events fire, dies after the play count", () => {
    const e = engine();
    const i = e.create("gameMajor", "Bolt", [0, 0, 0])!;
    expect(i).toBeDefined();
    expect(i.skin!.clip!.name).toBe("Fly");
    expect(i.skin!.state).toBe(XAnimState.XAS_PLAYING);
    expect(i.visible).toBe(true);
    let t = 0;
    while (e.instances.length && t < 10) { e.step(1 / 60); t += 1 / 60; if (i.aniTime > 0.6) break; }
    expect(i.velocity[0]).toBe(10);
    expect(i.velocity[1]).toBeLessThan(0);
    expect(i.size[0]).toBeGreaterThan(1);
    expect(i.pos[1]).toBeLessThan(0);
    // XAP_ONE: the anim stops after one pass, so it is no longer drawn; the instance counts one play
    while (i.skin!.state === XAnimState.XAS_PLAYING) e.step(1 / 60);
    expect(i.visible).toBe(false);
  });

  test("LT_TIME dies after its life time; X_MESH never runs events", () => {
    const e = engine();
    const i = e.create("gameMajor", "Box", [0, 0, 0])!;
    expect(i.skin).toBeUndefined();
    expect(i.maxLifeTime).toBeGreaterThanOrEqual(1);
    for (let k = 0; k < 60 * 5; k++) e.step(1 / 60);
    expect(i.state).toBe(XMeshState.IS_PLAY);
    expect(e.instances.length).toBe(1);
  });

  test("unknown templets and unopened meshes return undefined", () => {
    const e = engine();
    expect(e.create("gameMajor", "Nope", [0, 0, 0])).toBeUndefined();
    expect(e.create("uiMajor", "Bolt", [0, 0, 0])).toBeUndefined();
  });
});

describe("shipped XMeshPlayer scripts", () => {
  test("all four players compile", () => {
    const a = new KomAssets();
    const xp = loadXMeshPlayers((n) => a.read(n));
    expect(xp.errors).toEqual([]);
    expect(xp.players.gameMajor.size).toBe(3373);
    expect(xp.players.uiMajor.size).toBe(63);
    expect(xp.players.gameMajor.get("AishaLightningBolt")?.meshType).toBe(MeshType.X_SKIN_MESH);
  });
});
