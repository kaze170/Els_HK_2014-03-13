import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { KomAssets } from "../../src/node/komassets.ts";
import { LineType } from "../../src/shared/engine/linemap.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { drawState, layerGroup, WorldManager, type World } from "../../src/shared/engine/world.ts";
import { fogConstants } from "../../src/shared/render/gpu.ts";
import { transformPoint } from "../../src/shared/render/math.ts";
import { objectMatrix, orbitFromEye, orbitWorldCamera } from "../../src/shared/render/world.ts";

describe("world render helpers", () => {
  test("CKTDGManager::MapLayerGroup", () => {
    expect([0, 26, 27, 100, 101, 200, 300, 400, 401].map(layerGroup)).toEqual([0, 26, 27, 27, 28, 28, 29, 30, 31]);
  });

  test("object matrix = S * RotationYawPitchRoll(r.y, r.x, r.z) * T", () => {
    const m = objectMatrix([10, 20, 30], [0, Math.PI / 2, 0], [2, 2, 2]);
    // +X scaled to 2, yawed 90deg (LH: +X -> -Z), then translated
    const p = transformPoint(m, 1, 0, 0);
    expect(p[0]).toBeCloseTo(10, 4);
    expect(p[1]).toBeCloseTo(20, 4);
    expect(p[2]).toBeCloseTo(28, 4);
  });

  test("fog constants (CKTDGXRenderer::SetFog): zero denominators, skinned F.w sign", () => {
    const f = { nearX: 6200, farX: 28400, nearY: 0, farY: 0, color: [1, 1, 1, 1], density: 0 };
    const c = fogConstants(f, [0, 0, 0], false);
    expect(c.fog[0]).toBeCloseTo(28400 / 22200, 6);
    expect(c.fog[1]).toBeCloseTo(-1 / 22200, 9);
    expect([c.fog[2], c.fog[3]]).toEqual([0, 0]);
    const y = fogConstants({ ...f, nearY: 100, farY: 300 }, [0, 0, 0], true);
    expect(y.fog[3]).toBeCloseTo(1 / 200, 9);
  });

  test("orbitFromEye reproduces eye / lookAt", () => {
    const w = { projection: { near: 10, far: 50000, perspective: 4 } } as unknown as World;
    const eye: [number, number, number] = [3135, 300, -1200], at: [number, number, number] = [3000, 120, 40];
    const o = orbitFromEye(eye, at);
    const c = orbitWorldCamera(w, 4 / 3, o.center, o.distance, o.yaw, o.pitch);
    for (let i = 0; i < 3; i++) expect(c.eye[i]!).toBeCloseTo(eye[i]!, 3);
  });
});

describe.skipIf(!existsSync("data/data001.kom"))("HK worlds (CX2WorldManager)", () => {
  const { host } = createClientLua(new KomAssets(), { record: true });
  const wm = new WorldManager(host);
  wm.load();

  test("WorldData.lua: 550 entries, the first entry with an ID wins", () => {
    expect(wm.worlds.length).toBe(550);
    expect(wm.worldData(258)?.dataFileName).toBe("ruben_village.lua");
  });

  test("ruben_village: objects, line map, light, fog, projection", () => {
    const w = wm.createWorld(258)!;
    expect(w.ok).toBe(true);
    expect(w.objects.length).toBe(77);
    expect(w.layers.length).toBe(1);
    expect(w.effectBGM.length).toBe(3);
    expect(w.projection.near).toBe(10);
    expect(w.projection.far).toBe(50000);
    expect(w.lineMap?.lines.length).toBe(12);
    expect(w.lineMap?.lines.every((l) => l.lineType === LineType.NORMAL)).toBe(true);
    expect(w.lineMap?.cameras[0]?.relative).toBe(false);
    const m = w.objects.find((o) => o.kind === "mesh" && o.xmesh === "Ruben_Villeage_admas.Y")!;
    const s = drawState(m, w);
    expect(s.lightPos).toEqual([50000, 50000, -100000]);
    expect(s.fog?.nearX).toBe(6200);
    expect(s.fog?.farX).toBe(28400);
    expect(s.fog?.color[0]).toBeCloseTo(0.7569, 4);
    expect([s.cullMode, s.srcBlend, s.destBlend, s.renderType, s.alpha]).toEqual([3, 5, 6, 0, false]);
    // the Alpa*.Y overlays are alpha blended
    expect(w.objects.filter((o) => o.kind === "mesh" && /Alpa/i.test(o.xmesh ?? "")).every((o) => o.renderParam.bAlphaBlend)).toBe(true);
  });

  test("every world script: no unbound engine calls, tool LINE_NUM == line index", () => {
    let ok = 0, objects = 0, lines = 0, mismatched = 0, lightFlows = 0;
    const lens: World["lensFlares"] = [];
    const missing: string[] = [];
    for (const d of wm.worlds) {
      const w = wm.openWorld(d);
      if (!w.ok) { missing.push(d.dataFileName); continue; }
      ok++;
      objects += w.objects.length;
      lightFlows += w.lightFlows.length;
      lens.push(...w.lensFlares);
      for (const l of w.lineMap?.lines ?? []) {
        lines++;
        if (l.toolLineNum !== undefined && l.toolLineNum !== l.lineIndex) mismatched++;
      }
    }
    expect(host.calls.length).toBe(0); // record: true logs calls to methods without an implementation
    expect(ok).toBe(539);
    expect(missing.length).toBe(11); // world scripts referenced by WorldData.lua but not shipped (KEM_ERROR72)
    expect(objects).toBe(17507);
    expect(lines).toBe(18457);
    // FIX_LINE_TYPE_WALL: walls take an index, otherwise later LINE_NUMs would be off by one
    expect(mismatched).toBe(0);
    expect(lightFlows).toBe(5);
    expect(lens.length).toBe(1);
    expect(lens[0]?.lightPosition).toEqual([-21329, 11008, 21276]); // SUMMER_2008_PVP
  }, 120_000);
});
