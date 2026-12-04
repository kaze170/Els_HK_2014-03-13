import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { headlessDevice, renderOffscreen } from "../../src/node/gpu.ts";
import { KomAssets } from "../../src/node/komassets.ts";
import { decodeImage } from "../../src/shared/formats/image.ts";
import { XRenderer, defaultRenderParam, orbitViewProj, poseBounds, type RenderParam } from "../../src/shared/render/gpu.ts";
import { identity } from "../../src/shared/render/math.ts";
import { combine, deform, loadModel, sampleLocal, skinMeshDrawOrder, type Model } from "../../src/shared/render/model.ts";
import { rasterize } from "../../src/shared/render/raster.ts";

// Needs a WebGPU adapter (Dawn + Vulkan / SwiftShader, see tools/gpu/README.md); skipped otherwise.
const device = await headlessDevice();
const BG = [40, 44, 52];

function tri(order: number[], normal: [number, number, number]): Model {
  const n = [...normal, ...normal, ...normal];
  return {
    frames: [{ name: "", parent: -1, matrix: identity() }],
    clips: [],
    meshes: [{
      name: "", frame: 0, vertexCount: 3,
      positions: new Float32Array([0, 0.5, 0.5, 0.5, -0.5, 0.5, -0.5, -0.5, 0.5]),
      normals: new Float32Array(n), uvs: new Float32Array(6),
      indices: new Uint32Array(order), groups: [{ material: 0, start: 0, count: 3 }], materials: [],
    }],
  };
}

describe.skipIf(!device)("XRenderer (WebGPU)", () => {
  // describe bodies run even when skipped: build GPU objects lazily
  const d = device!;
  let rr: XRenderer | undefined;
  const R = () => (rr ??= new XRenderer(d, "rgba8unorm"));
  const center = async (m: Model, p: RenderParam) => {
    const r = R();
    const g = r.upload(m, () => undefined, p);
    r.pose(g, identity());
    const px = await renderOffscreen(d, 32, 32, "rgba8unorm", (pass) => r.draw(pass, g, identity()));
    r.destroy(g);
    return [...px.subarray((16 * 32 + 16) * 4, (16 * 32 + 16) * 4 + 3)];
  };

  test("NULL texture reads white; default cull CCW keeps clockwise (front) faces", async () => {
    const p = defaultRenderParam();
    expect(await center(tri([0, 1, 2], [0, 0, -1]), p)).toEqual([255, 255, 255]); // top, bottom-right, bottom-left = CW on screen
    expect(await center(tri([0, 2, 1], [0, 0, -1]), p)).toEqual(BG);
    expect(await center(tri([0, 2, 1], [0, 0, -1]), { ...p, cullMode: "none" })).toEqual([255, 255, 255]);
  });

  test("stage-0 override (XET) swaps the bound texture per draw; unloaded names keep the bound texture", async () => {
    const r = R();
    const m = tri([0, 1, 2], [0, 0, -1]);
    m.meshes[0]!.materials = [{ texture: "A.TGA" } as never];
    const solid = (c: number[]) => ({ width: 1, height: 1, data: new Uint8Array([...c, 255]) });
    const srcs: Record<string, ReturnType<typeof solid>> = { "A.TGA": solid([255, 0, 0]), "B.TGA": solid([0, 255, 0]) };
    const g = r.upload(m, (n) => srcs[n.toUpperCase()], defaultRenderParam());
    r.pose(g, identity());
    const px = async () => [...(await renderOffscreen(d, 32, 32, "rgba8unorm", (pass) => r.draw(pass, g, identity()))).subarray((16 * 32 + 16) * 4, (16 * 32 + 16) * 4 + 3)];
    expect(await px()).toEqual([255, 0, 0]);
    g.stage0 = (org) => (org === "A.TGA" ? "B.TGA" : org);
    expect(await px()).toEqual([0, 255, 0]);
    expect(g.textureFor("C.TGA")).toBeUndefined();
    g.stage0 = () => "C.TGA";
    expect(await px()).toEqual([0, 255, 0]); // CKTDXDeviceTexture::SetDeviceTexture with no texture: stage 0 unchanged
    r.destroy(g);
    r.setCartoonTexture(r.white); // also resets the modelled device texture state
  });

  test("a subset without a texture draws with the texture the previous subset bound (CKTDXDeviceXMesh::Render)", async () => {
    const r = R();
    const m = tri([0, 1, 2, 0, 1, 2], [0, 0, -1]);
    const mesh = m.meshes[0]!;
    mesh.groups = [{ material: 0, start: 0, count: 3 }, { material: 1, start: 3, count: 3 }];
    mesh.materials = [{ texture: "A.TGA" } as never, {} as never];
    const g = r.upload(m, () => ({ width: 1, height: 1, data: new Uint8Array([0, 0, 255, 255]) }), { ...defaultRenderParam(), zEnable: false });
    r.pose(g, identity());
    const px = await renderOffscreen(d, 32, 32, "rgba8unorm", (pass) => r.draw(pass, g, identity()));
    expect([...px.subarray((16 * 32 + 16) * 4, (16 * 32 + 16) * 4 + 3)]).toEqual([0, 0, 255]);
    r.destroy(g);
    r.setCartoonTexture(r.white);
    // nothing bound yet: white
    expect(await center(tri([0, 1, 2], [0, 0, -1]), defaultRenderParam())).toEqual([255, 255, 255]);
  });

  test.skipIf(!existsSync("data"))("cartoon ramp: u = dot(N, normalize(L, 1)), U clamped, point sampled", async () => {
    const r = R();
    r.setCartoonTexture(decodeImage(new KomAssets().read("CartoonNormal.bmp")!));
    const p = { ...defaultRenderParam(), renderType: "CARTOON" as const };
    expect(await center(tri([0, 1, 2], [0, 0, -1]), { ...p, lightPos: [0, 0, -1000] })).toEqual([255, 255, 255]); // lit: last texel
    expect(await center(tri([0, 1, 2], [0, 0, -1]), { ...p, lightPos: [0, 0, 1000] })).toEqual([232, 218, 221]); // back-lit: texel 0
    // |L| = 1 -> effective light is L / sqrt(2): dot = 0.707 -> texel floor(0.707 * 64) = 45 (white region)
    expect(await center(tri([0, 1, 2], [0, 0, -1]), { ...p, lightPos: [0, 0, -1] })).toEqual([255, 255, 255]);
    // 0.25 -> texel 16 = (226,205,209)
    const L = 0.25 / Math.sqrt(1 - 0.25 * 0.25); // |L|/sqrt(|L|^2+1) = 0.25
    expect(await center(tri([0, 1, 2], [0, 0, -1]), { ...p, lightPos: [0, 0, -L] })).toEqual([226, 205, 209]);
    r.setCartoonTexture(r.white);
  });

  test.skipIf(!existsSync("data"))("skinned KSM: GPU silhouette matches the CPU reference deform", async () => {
    const r = R();
    const assets = new KomAssets();
    const model = await loadModel(assets.read("Motion_Elsword_SwordMan.x")!);
    const clip = model.clips.find((c) => c.name === "ComboZ1")!;
    const t = 0.3;
    const world = combine(model, sampleLocal(model, clip, t * clip.ticksPerSecond));
    const order = skinMeshDrawOrder(model);
    const g = r.upload(model, () => undefined, { ...defaultRenderParam(), cullMode: "none" });
    r.pose(g, world);
    const W = 96, H = 96;
    const b = poseBounds(model, world, deform, order);
    const fov = Math.PI / 4;
    const vp = orbitViewProj(b.center, (b.radius / Math.sin(fov / 2)) * 1.05, 0, 0.15, 1, fov);
    const gpu = await renderOffscreen(d, W, H, "rgba8unorm", (pass) => r.draw(pass, g, vp, order));
    const cpu = rasterize(model, { width: W, height: H, clip: model.clips.indexOf(clip), seconds: t });
    let both = 0, either = 0;
    for (let i = 0; i < W * H; i++) {
      const a = gpu[i * 4] !== BG[0] || gpu[i * 4 + 1] !== BG[1], c = cpu[i * 4] !== BG[0] || cpu[i * 4 + 1] !== BG[1];
      if (a && c) both++;
      if (a || c) either++;
    }
    expect(either).toBeGreaterThan(500);
    expect(both / either).toBeGreaterThan(0.95);
    r.destroy(g);
  });
});
