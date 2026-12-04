/**
 * Dungeon stage view: a world scene (render/world.ts) plus the sub-stage NPCs (engine/dungeon.ts
 * stageUnits), each drawn like the NPC viewer (INIT_MOTION model, AniXET / ChangeTexXET on stage 0)
 * with the CX2GUNPC matrix: Scale(UNIT_SCALE) · RotateDegree(line dirDegree + ADD_ROTATE) · Move(pos).
 */
import type { StageUnit } from "../engine/dungeon.ts";
import { resolveStage0Texture, xetTextureNames, type XetFile } from "../formats/xet.ts";
import { type GpuModel, type XRenderer } from "./gpu.ts";
import type { Model } from "./model.ts";
import type { PlacedStageUnit } from "./npcsim.ts";
import { addSceneUnit, objectMatrix, type ModelLoader, type SceneUnit, type TextureLoader, type WorldScene } from "./world.ts";

const DEG = Math.PI / 180;

/** The clip a placed NPC shows: its wait animation when it has one, else the first clip. */
export function idleClip(model: Model): Model["clips"][number] | undefined {
  return model.clips.find((c) => /^wait/i.test(c.name)) ?? model.clips.find((c) => /wait/i.test(c.name)) ?? model.clips[0];
}

/** Upload and place every unit (collected in `placed` when given); returns the names of models that did not load. */
export async function addStageUnits(
  r: XRenderer, scene: WorldScene, units: StageUnit[],
  loadModel: ModelLoader, textures: TextureLoader, readXet: (name: string) => Promise<XetFile | undefined> | XetFile | undefined,
  placed?: PlacedStageUnit[],
): Promise<string[]> {
  const missing = new Set<string>();
  const texCache = new Map<string, Promise<GPUTexture | undefined>>();
  const tex = (n: string) => {
    const k = n.toUpperCase();
    let p = texCache.get(k);
    if (!p) {
      p = (async () => {
        try {
          const s = await textures(n);
          return s ? r.texture(s) : undefined;
        } catch { return undefined; }
      })();
      texCache.set(k, p);
    }
    return p;
  };
  const models = new Map<string, Promise<Model | undefined>>();
  const model = (n: string) => {
    const k = n.toUpperCase();
    let p = models.get(k);
    if (!p) { p = loadModel(n).catch(() => undefined); models.set(k, p); }
    return p;
  };
  await Promise.all(units.map(async (u) => {
    const m = await model(u.motionFileName);
    if (!m) { missing.add(u.motionFileName); return; }
    const aniXet = u.aniTexXET ? await readXet(u.aniTexXET) : undefined;
    const texChange = u.changeTexXET ? await readXet(u.changeTexXET) : undefined;
    const xet = { aniXet, texChange };
    const names = new Set<string>();
    for (const mesh of m.meshes) for (const mat of mesh.materials) if (mat.texture) names.add(mat.texture);
    for (const n of xetTextureNames(xet)) names.add(n);
    const got = new Map<string, GPUTexture | undefined>();
    await Promise.all([...names].map(async (n) => got.set(n.toUpperCase(), await tex(n))));
    const g: GpuModel = r.upload(m, (n) => got.get(n.toUpperCase()));
    const clip = idleClip(m);
    if (aniXet || texChange) {
      g.stage0 = (org) => resolveStage0Texture(org, xet, clip?.name ?? "", 0, (n) => g.textureFor(n) !== undefined);
    }
    const rot = u.rotateDegree.map((d) => d * DEG) as [number, number, number];
    const su: SceneUnit = {
      name: u.motionFileName, model: m, g, clip,
      matrix: objectMatrix(u.pos, rot, [u.scale, u.scale, u.scale]),
      renderType: u.renderType, outlineWidth: 1.2,
    };
    addSceneUnit(r, scene, su);
    placed?.push({ unit: u, model: m, scene: su });
  }));
  return [...missing];
}

/**
 * A viewer camera that frames the units: looking across their lines (perpendicular to the median
 * line direction, from the -Z side like the game camera) at the centre of their bounding box.
 */
export function stageCameraOrbit(units: Pick<StageUnit, "pos" | "lineDegree">[], aspect: number, fovy = Math.PI / 4): { center: [number, number, number]; distance: number; yaw: number; pitch: number } | undefined {
  if (!units.length) return undefined;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const u of units) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i]!, u.pos[i]!); hi[i] = Math.max(hi[i]!, u.pos[i]!); }
  const center: [number, number, number] = [(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2 + 120, (lo[2]! + hi[2]!) / 2];
  const ys = units.map((u) => {
    let y = ((u.lineDegree[1] % 180) + 180) % 180; // a line and its reverse frame the same
    if (y > 90) y -= 180;
    return y;
  }).sort((a, b) => a - b);
  const yaw = ys[ys.length >> 1]! * DEG;
  const spread = Math.max(hi[0]! - lo[0]!, hi[2]! - lo[2]!, (hi[1]! - lo[1]!) * aspect) + 400;
  const distance = Math.max(900, (spread / 2 / Math.tan(fovy / 2) / aspect) * 1.05);
  return { center, distance, yaw, pitch: 0.12 };
}
