import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { parseXFile } from "../../src/shared/formats/xfile.ts";
import { buildScene } from "../../src/shared/formats/xmesh.ts";
import { compose, decompose, fromQuat, mul } from "../../src/shared/render/math.ts";
import { clipTicks, combine, deform, loadModel, modelFromX, sampleLocal, skinMeshDrawOrder, type Model } from "../../src/shared/render/model.ts";
import { rasterize } from "../../src/shared/render/raster.ts";

const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-4) => {
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > eps) return false;
  return true;
};

describe("math", () => {
  test("decompose(compose(s, q, t)) round-trips", () => {
    const q = [0.1, 0.7, -0.2, 0.68];
    const l = Math.hypot(...q);
    const qn = q.map((x) => x / l);
    const m = compose(new Float32Array(16), [2, 3, 0.5], qn, [4, 5, 6]);
    const d = decompose(m);
    expect(close(d.s, [2, 3, 0.5])).toBe(true);
    expect(close(d.t, [4, 5, 6])).toBe(true);
    expect(close(compose(new Float32Array(16), d.s, d.q, d.t), m)).toBe(true);
  });
  test("row-vector convention: rotate +X by 90 deg about Z gives +Y", () => {
    const s = Math.SQRT1_2;
    const m = fromQuat(new Float32Array(16), [0, 0, s, s]); // D3DXQuaternionRotationAxis(Z, 90 deg)
    expect(close([m[0]!, m[1]!, m[2]!], [0, 1, 0])).toBe(true);
  });
});

// One frame with a rotation key equal to the conjugate of its bind matrix's rotation.
const RZ = `xof 0303txt 0032
Frame Root {
  FrameTransformMatrix { 0,1,0,0, -1,0,0,0, 0,0,1,0, 0,0,0,1;; }
  Frame Child { FrameTransformMatrix { 1,0,0,0, 0,1,0,0, 0,0,1,0, 1,0,0,1;; }
    Mesh M { 3; 0;0;0;, 1;0;0;, 0;1;0;; 1; 3;0,1,2;; }
  }
}
AnimTicksPerSecond { 100; }
AnimationSet Spin { Animation { { Root } AnimationKey { 0; 2; 0;4;0.7071068,0,0,-0.7071068;;, 100;4;1,0,0,0;;; } } }
`;

describe("model / animation", () => {
  const model = modelFromX(buildScene(parseXFile(new TextEncoder().encode(RZ))));

  test(".x rotation keys (w,x,y,z) reproduce the bind matrix at t = 0 (D3DX convention)", () => {
    const local = sampleLocal(model, model.clips[0], 0);
    expect(close(local.subarray(0, 16), model.frames[0]!.matrix)).toBe(true);
    // frames without a track keep their file matrix
    expect(close(local.subarray(16, 32), model.frames[1]!.matrix)).toBe(true);
  });

  test("slerp halfway, combine order Local * Parent", () => {
    const clip = model.clips[0]!;
    expect(clip.period).toBe(100);
    expect(clipTicks(clip, 1.5)).toBeCloseTo(50, 3); // loop wraps
    const world = combine(model, sampleLocal(model, clip, 50));
    // root rotated 45 deg about Z; child offset (1,0,0) ends up at (cos45, sin45, 0)
    expect(close([world[28]!, world[29]!, world[30]!], [Math.SQRT1_2, Math.SQRT1_2, 0])).toBe(true);
    const p = deform(model.meshes[0]!, world).positions;
    expect(close([p[6]!, p[7]!], [0, Math.SQRT2])).toBe(true);
    expect(close([p[3]!, p[4]!], [Math.SQRT2, Math.SQRT2])).toBe(true);
  });

  test("draw list skips COLLISION*/ATTACK*/Bip01_Footsteps* subtrees, sibling-first order", () => {
    const I = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const f = (name: string, parent: number) => ({ name, parent, matrix: I });
    const mesh = (frame: number) => ({ name: "", frame, vertexCount: 0, positions: new Float32Array(0), normals: new Float32Array(0), uvs: new Float32Array(0), indices: new Uint32Array(0), groups: [], materials: [] });
    const m: Model = {
      frames: [f("root", -1), f("A", 0), f("COLLISION_X", 0), f("A1", 1), f("B", 0), f("Under", 2), f("ATTACKbox", 4)],
      meshes: [mesh(1), mesh(2), mesh(3), mesh(4), mesh(5), mesh(6)],
      clips: [],
    };
    // root's children A, COLLISION_X, B: A, B drawn first (sibling recursion), then B's subtree
    // (ATTACK: hidden), COLLISION's subtree (pruned), A's subtree (A1).
    expect(skinMeshDrawOrder(m)).toEqual([0, 3, 2]);
  });
});

const HAVE_DATA = existsSync("data");
describe.skipIf(!HAVE_DATA)("real data (data/*.kom)", () => {
  const assets = new KomAssets();

  test("KSM and .x motions reproduce their bind pose at t = 0", async () => {
    for (const name of ["Motion_Elsword_Buff_NPC.X", "Motion_Stone.x", "Mesh_Elsword_AC_Upbody_131263_Sorted.X"]) {
      const model = await loadModel(assets.read(name)!);
      let checked = 0;
      for (const clip of model.clips) {
        const local = sampleLocal(model, clip, 0);
        for (const tr of clip.tracks) {
          if (tr.rotations.times[0] !== 0 || (tr.translations.times.length && tr.translations.times[0] !== 0)) continue;
          // the bind matrix is only a key-0 pose for some sets; count agreement instead of requiring all
          if (close(local.subarray(tr.frame * 16, tr.frame * 16 + 12), model.frames[tr.frame]!.matrix.subarray(0, 12), 1e-2)) checked++;
        }
      }
      expect(checked).toBeGreaterThan(0);
    }
  });

  test("bind-pose agreement favours the chosen rotation convention", async () => {
    const model = await loadModel(assets.read("Motion_Elsword_Buff_NPC.X")!);
    const clip = model.clips[0]!;
    let ok = 0, flipped = 0;
    const m = new Float32Array(16);
    for (const tr of clip.tracks) {
      if (!tr.rotations.times.length || tr.rotations.times[0] !== 0) continue;
      const q = tr.rotations.values;
      const s = tr.scales.times.length ? tr.scales.values : [1, 1, 1];
      const t = tr.translations.times.length ? tr.translations.values : [0, 0, 0];
      const bind = model.frames[tr.frame]!.matrix.subarray(0, 12);
      if (close(compose(m, s, [-q[0]!, -q[1]!, -q[2]!, q[3]!], t).subarray(0, 12), bind, 1e-2)) ok++;
      if (close(compose(m, s, [q[0]!, q[1]!, q[2]!, q[3]!], t).subarray(0, 12), bind, 1e-2)) flipped++;
    }
    expect(ok).toBeGreaterThan(flipped);
  });

  test("software render of a skinned KSM hits pixels", async () => {
    const model = await loadModel(assets.read("Motion_Elsword_Buff_NPC.X")!);
    expect(skinMeshDrawOrder(model).map((i) => model.meshes[i]!.name)).not.toContain("COLLISION_SPHERE2_Upbody");
    const img = rasterize(model, { width: 64, height: 64, seconds: 0.5 });
    let lit = 0;
    for (let i = 0; i < 64 * 64; i++) if (img[i * 4] !== 40) lit++;
    expect(lit).toBeGreaterThan(200);
    const w = combine(model, sampleLocal(model, model.clips[0], 0));
    expect(Number.isFinite(mul(new Float32Array(16), w.subarray(0, 16), w.subarray(0, 16))[0]!)).toBe(true);
  });
});

describe("item attachment (CX2Eqip UT_ATTACH_*)", () => {
  test("RotationYawPitchRoll = Rz(roll) * Rx(pitch) * Ry(yaw)", async () => {
    const { rotationYawPitchRoll, mul, identity } = await import("../../src/shared/render/math.ts");
    const rz = (a: number) => { const m = identity(); m[0] = Math.cos(a); m[1] = Math.sin(a); m[4] = -Math.sin(a); m[5] = Math.cos(a); return m; };
    const rx = (a: number) => { const m = identity(); m[5] = Math.cos(a); m[6] = Math.sin(a); m[9] = -Math.sin(a); m[10] = Math.cos(a); return m; };
    const ry = (a: number) => { const m = identity(); m[0] = Math.cos(a); m[2] = -Math.sin(a); m[8] = Math.sin(a); m[10] = Math.cos(a); return m; };
    const want = mul(new Float32Array(16), mul(new Float32Array(16), rz(0.7), rx(-0.4)), ry(1.9));
    const got = rotationYawPitchRoll(new Float32Array(16), 1.9, -0.4, 0.7);
    for (let i = 0; i < 16; i++) expect(got[i]!).toBeCloseTo(want[i]!, 6);
  });
  test("attachRoot: S * R * T * frame.combine; unknown frame -> undefined", async () => {
    const { attachRoot } = await import("../../src/shared/render/model.ts");
    const owner = { frames: [{ name: "Bip01", parent: -1, matrix: new Float32Array(16) }, { name: "Dummy1_Rhand", parent: 0, matrix: new Float32Array(16) }] } as never;
    const world = new Float32Array(32); world.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); world.set([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1], 16);
    expect(attachRoot(owner, world, "dummy1_rhand")).toBeUndefined();
    const r = attachRoot(owner, world, "Dummy1_Rhand", [2, 2, 2], [0, 0, 0], [1, 0, 0])!;
    // point (1,0,0): scale -> (2,0,0), offset -> (3,0,0), frame rotates x->y -> (0,3,0), then +(10,20,30)
    const x = 1 * r[0]! + r[12]!, y = 1 * r[1]! + r[13]!, z = 1 * r[2]! + r[14]!;
    expect([x, y, z]).toEqual([10, 23, 30]);
  });
});
