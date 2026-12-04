import { describe, expect, test } from "bun:test";
import { KomAssets } from "../../src/node/komassets.ts";
import { loadParticleSystems, particleSystemsFromSubset, subsetParticleSystems } from "../../src/shared/engine/particles.ts";
import { buildParticleBatches, meshParticleMatrix, msvcRand, Particle, ParticleEngine, PARTICLE_VERTEX_STRIDE, WorldParticleObject } from "../../src/shared/engine/particlesim.ts";
import { compileParticleScript, ParticleType, rollRange, TokenType, tokenize } from "../../src/shared/formats/particle.ts";
import { identity, transformPoint } from "../../src/shared/render/math.ts";

const enc = (s: string) => new TextEncoder().encode(s);

const SCRIPT = `
// a comment
particlesystem "Test" 1.00
{
eventsequence "Spark"
{
  particleType    = PT_3D_PLANE
  Layer           = 14
  sourceblendmode = D3DBLEND_SRCALPHA
  destblendmode   = D3DBLEND_DESTALPHA
  numparticles    = 10
  emitrate        = 60
  triggercount    = 5
  lifetime        = 0.5
  BillboardType   = BT_all
  gravity         = XYZ(0,0,0)
  emitradius      = XYZ(0,0,0)
  initial texture = "spark.dds"
  initial color   = rgba(1,0.5,0.25,1)
  fade so from 0.25 to 0.5 color = rgba(0,0,0,0)
  initial size    = XYZ(10,20,1)
}
eventsequence "Burst"
{
  numparticles = 4
  emitrate     = 1000
  lifetime     = 0.1
  emitradius   = XYZ(0,0,0)
  FinalParticleList = "Spark"
  initial size = XYZ(1,1,1)
}
}
`;

describe("CKTDGParticleSystem script compiler", () => {
  test("tokenizer: quoted strings, numbers, keywords, comments", () => {
    const t = tokenize(enc(`eventsequence "A b" { lifetime = random(0.5, 1) } // x`));
    expect(t[0]!.type).toBe(TokenType.KeywordEventSequence);
    expect(t[1]).toEqual({ type: TokenType.Quote, value: '"A b"' });
    expect(t.some((x) => x.type === TokenType.RealNumber && x.value === "0.5")).toBe(true);
    expect(t.some((x) => x.value === "x")).toBe(false);
  });

  test("compiles a sequence with its events", () => {
    const r = compileParticleScript(enc(SCRIPT));
    expect(r.error).toBeFalsy();
    const s = r.sequences.get("Spark")!;
    expect(s.particleType).toBe(ParticleType.PT_3D_PLANE);
    expect(s.layer).toBe(14);
    expect([s.srcBlend, s.destBlend]).toEqual([5, 7]);
    expect(s.maxParticles).toBe(10);
    expect(s.emitRate).toEqual([60, 60]);
    expect(s.triggerCount).toEqual([5, 5]);
    expect(s.events.map((e) => [e.name, e.fade])).toEqual([["TEXTURE", false], ["COLOR", false], ["COLOR", true], ["SIZE", false]]);
    expect(s.events[2]!.time).toEqual([0.25, 0.5]);
    expect(r.sequences.get("Burst")!.finalSeqNames).toEqual(["Spark"]);
  });

  test("fade so is not allowed on TEXTURE (FadeAllowed)", () => {
    const r = compileParticleScript(enc(`particlesystem "T" 1.00 { eventsequence "X" { fade so from 0 to 1 texture = "a.dds" } }`));
    expect(r.error).toBeTruthy();
  });

  test("CMinMax::GetRandomNumInRange", () => {
    expect(rollRange([3, 3], () => 0.5)).toBe(3);
    expect(rollRange([0, 10], () => 0.5)).toBe(5);
    expect(rollRange([10, 0], () => 0.5)).toBe(15); // fabs(max - min) added to min
  });

  test("msvcRand matches the MSVC CRT LCG", () => {
    const r = msvcRand(1);
    expect([r(), r(), r(), r()]).toEqual([41, 18467, 6334, 26500]);
  });
});

describe("particle simulation", () => {
  const systems = particleSystemsFromSubset({ gameMajor: Object.fromEntries(compileParticleScript(enc(SCRIPT)).sequences) });

  test("emit rate, TRIGGERCOUNT and death after the last particle", () => {
    const eng = new ParticleEngine(systems, msvcRand(7));
    const s = eng.create("gameMajor", "Spark", [0, 0, 0])!;
    eng.step(0.05); // 60/s * 0.05 = 3
    expect(s.particles.length).toBe(3);
    eng.step(0.05);
    expect(s.count).toBe(5); // trigger count reached
    expect(s.particles.length).toBe(5);
    for (let i = 0; i < 40 && !s.deleted; i++) eng.step(0.05);
    expect(s.deleted).toBe(true);
    eng.step(0.05); // CKTDGParticleSystem::OnFrameMove deletes flagged sequences on its next pass
    expect(eng.instances()).not.toContain(s);
  });

  test("events: initial colour / size, then the colour fade", () => {
    const eng = new ParticleEngine(systems, msvcRand(7));
    const s = eng.create("gameMajor", "Spark", [0, 0, 0])!;
    eng.step(0.05);
    const p = s.particles[0]!;
    expect(p.color[1]).toBeCloseTo(0.5);
    expect(p.size[0]).toBeCloseTo(10);
    for (let i = 0; i < 8; i++) eng.step(0.05);
    expect(p.color[3]).toBeLessThan(1);
  });

  test("FINAL sequences are created the next frame", () => {
    const eng = new ParticleEngine(systems, msvcRand(3));
    eng.create("gameMajor", "Burst", [0, 0, 0]);
    for (let i = 0; i < 4; i++) eng.step(0.05);
    expect(eng.instances().filter((s) => s.name === "Spark").length).toBeGreaterThan(0);
  });

  test("draw vertices: 6 per particle, white texture batch, finite", () => {
    const eng = new ParticleEngine(systems, msvcRand(7));
    const s = eng.create("gameMajor", "Spark", [100, 50, 0])!;
    eng.step(0.05);
    const b = buildParticleBatches(s, identity(new Float32Array(16)));
    expect(b.length).toBe(1);
    expect(b[0]!.texture).toBe("spark.dds");
    expect(b[0]!.count).toBe(3);
    expect(b[0]!.vertices.byteLength).toBe(3 * 6 * PARTICLE_VERTEX_STRIDE);
    const f = new Float32Array(b[0]!.vertices);
    const u8 = new Uint8Array(b[0]!.vertices);
    for (let v = 0; v < 18; v++) for (const k of [0, 1, 2, 4, 5]) expect(Number.isFinite(f[v * 6 + k]!)).toBe(true);
    // colour of the first vertex: rgba(1, 0.5, 0.25, 1)
    expect([u8[12], u8[13], u8[14], u8[15]]).toEqual([255, 128, 64, 255]);
    // the quad is 10 x 20 around the particle (no billboard rotation with an identity view)
    const xs = Array.from({ length: 6 }, (_, v) => f[v * 6]!), ys = Array.from({ length: 6 }, (_, v) => f[v * 6 + 1]!);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(10);
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(20);
  });

  test("world particle object: delayed creation and recorded setters", () => {
    const eng = new ParticleEngine(systems, msvcRand(1));
    const o = new WorldParticleObject(eng, "gameMajor", "Spark", 0.5, [{ method: "SetParticlePos", args: [[1, 2, 3]] }]);
    expect(o.seq).toBeUndefined();
    o.onFrameMove(0.6);
    expect(o.seq?.position).toEqual([1, 2, 3]);
    const o2 = new WorldParticleObject(eng, "gameMajor", "Spark", 0, [{ method: "SetDrawCount", args: [3] }, { method: "SetTriggerCount", args: [-1] }]);
    expect(o2.seq!.drawCount).toBe(3);
    expect(o2.seq!.triggerCount).toBe(5);
  });

  test("subsetParticleSystems follows FINAL lists", () => {
    const sub = subsetParticleSystems(systems, [{ system: "gameMajor", sequence: "Burst" }]);
    expect(Object.keys(sub.gameMajor!).sort()).toEqual(["Burst", "Spark"]);
  });
});

describe("mesh particles", () => {
  const MESH = `particlesystem "M" 1.00 {
  eventsequence "Ring" { particleType = PT_MESH mesh = "Ring_Plane.y" BillboardType = BT_NONE numparticles = 1 emitrate = 100 lifetime = 1
    emitradius = XYZ(0,0,0) initial size = XYZ(2,3,4) initial rotate = XYZ(0,90,0) }
  eventsequence "Skin" { particleType = PT_SKINMESH mesh = "x.X" numparticles = 1 emitrate = 100 lifetime = 1
    emitradius = XYZ(0,0,0) initial size = XYZ(2,2,2) }
}`;
  const systems = particleSystemsFromSubset({ gameMajor: Object.fromEntries(compileParticleScript(enc(MESH)).sequences) });

  test("OnFrameRenderMesh_Draw matrix: Scale(size) * RotateDegree * Move(pos + crash), crash consumed", () => {
    const eng = new ParticleEngine(systems, msvcRand(1));
    const s = eng.create("gameMajor", "Ring", [10, 20, 30])!;
    eng.step(0.05);
    const p = s.particles[0]!;
    p.crash = [1, 0, 0];
    const M = meshParticleMatrix(s, p, identity(new Float32Array(16)));
    expect(p.crash).toEqual([0, 0, 0]);
    // local +X scaled by 2, yawed 90 degrees (D3D LH yaw: +X -> -Z), then moved
    const q = transformPoint(M, 1, 0, 0);
    expect(q[0]).toBeCloseTo(11, 4);
    expect(q[1]).toBeCloseTo(20, 4);
    expect(q[2]).toBeCloseTo(28, 4);
    const y = transformPoint(M, 0, 1, 0);
    expect(y[1]).toBeCloseTo(23, 4);
  });

  test("PT_SKINMESH: the skin anim is posed on the particle's frame move", () => {
    const eng = new ParticleEngine(systems, msvcRand(1));
    const s = eng.create("gameMajor", "Skin", [5, 0, 0])!;
    eng.step(0.05);
    const p = s.particles[0]!;
    expect(p.skinMatrix).toBeUndefined(); // created this frame: no pose yet
    eng.step(0.05);
    expect(p.skinTime).toBeCloseTo(0.05);
    expect(p.skinMatrix![0]).toBeCloseTo(2);
    expect(p.skinMatrix![12]).toBeCloseTo(5);
  });

  test("a new Particle has no skin pose", () => {
    expect(new Particle().skinMatrix).toBeUndefined();
  });
});

describe("client particle scripts", () => {
  const assets = new KomAssets();
  const ps = loadParticleSystems((n) => assets.read(n));

  test("all four systems compile without errors", () => {
    expect(ps.errors).toEqual([]);
    expect(ps.systems.gameMajor.size).toBe(8771);
    expect(ps.systems.gameMinor.size).toBe(367);
    expect(ps.systems.uiMajor.size).toBe(1200);
    expect(ps.systems.uiMinor.size).toBe(49);
  });

  test("Torch (GameMinorParticle.txt) simulates and draws", () => {
    const eng = new ParticleEngine(ps, msvcRand(1));
    // as Peita_Chapel_Stage1.lua sets it up: SetEmitMinMax(20, 40)
    const s = eng.create("gameMinor", "Torch", [0, 0, 0], { drawCount: 1, cullCheck: false, minEmitRate: 20, maxEmitRate: 40 })!;
    for (let i = 0; i < 120; i++) eng.step(1 / 60);
    expect(s.particles.length).toBeGreaterThan(10);
    expect(s.particles.length).toBeLessThanOrEqual(80);
    const b = buildParticleBatches(s, identity(new Float32Array(16)));
    expect(b.map((x) => x.texture)).toEqual(["smoke02.dds"]);
  });
});
