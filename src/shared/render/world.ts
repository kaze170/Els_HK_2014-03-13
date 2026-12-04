/**
 * Draw a CX2World description (engine/world.ts) with the XRenderer port.
 *
 * Order (CKTDGManager::ObjectChainSort / ObjectChainNonAlphaRender / ObjectChainAlphaRender):
 *  - objects whose MapLayerGroup(layer) < 0 are skipped;
 *  - non-alpha group: !IsAlphaObject() || GetForceLayer() (sky domes force the layer), sorted by
 *    layer, then RENDER_HINT (XMESH < XSKINMESH, render type, no fog < fog), then distance to the
 *    camera ascending; all of these are drawn first;
 *  - alpha group: sorted by layer, then distance descending (back to front).
 *  Distance = |eye - GetTransformCenter()|, the bounding-sphere centre (D3DXComputeBoundingSphere:
 *  the vertex average) through the object matrix.
 * Object matrix (CKTDGMatrix::GetMatrix, BT_NONE): Scaling * RotationYawPitchRoll(r.y, r.x, r.z) * Translation.
 * Static meshes are CKTDXDeviceXMesh (D3DXLoadMeshFromX: every mesh of the file, frame transforms
 * baked in), so all meshes are drawn with their combined frame matrices.
 * Sky domes draw with the view translation removed (SetViewTrace, default on) or only x/z removed
 * (SetViewTraceXZ), and with an identity view rotation when SetViewRotation(false).
 */
import {
  color4, drawState, layerGroup, RENDER_TYPES, skyDrawState, worldNowColor,
  type DrawState, type World, type WorldMesh, type WorldSkinMesh, type WorldSkyDome,
} from "../engine/world.ts";
import type { LineMap } from "../engine/linemap.ts";
import { fogConstants, type CullMode, type GpuModel, type RenderParam, type RenderType, type TextureSource, type XRenderer } from "./gpu.ts";
import { compose, lookAtLH, mul, perspectiveFovLH, rotationYawPitchRoll, transformPoint, type Mat4, type Vec3 } from "./math.ts";
import { attachWorld, clipTicks, combine, sampleLocal, skinMeshDrawOrder, type Model } from "./model.ts";

export interface WorldCamera { eye: Vec3; lookAt: Vec3; view: Mat4; proj: Mat4; viewProj: Mat4; fovy: number; near: number; far: number }

interface SceneItem {
  kind: "mesh" | "skin" | "sky";
  name: string;
  layer: number;
  forceLayer: boolean;
  /** RENDER_HINT ordering key: hint, render type, fog */
  hint: [number, number, number];
  parts: { g: GpuModel; model: Model; world: Float32Array; order?: number[] }[];
  /** model-space bounding centre (after frames), object matrix */
  center: Vec3;
  matrix: Mat4;
  state: DrawState;
  sky?: WorldSkyDome;
  /** re-evaluate time-dependent state (animation, UV scroll, sky rotation, colour) */
  update(t: number): void;
}

export interface WorldScene {
  world: World;
  items: SceneItem[];
  /** meshes that did not load */
  missing: string[];
  /** objects not drawn: billboards, layers, particles, light flows, lens flares (not ported) */
  skipped: Record<string, number>;
  /** units added with addSceneUnit (their GPU models are destroyed with the scene) */
  units: SceneUnit[];
  /** advance every object to world time `t` seconds */
  update(t: number): void;
  destroy(): void;
}

export type ModelLoader = (name: string) => Promise<Model | undefined>;
/** Returns a texture (or decoded image) for a file name; undefined when missing or undecodable. Caller owns GPUTextures it returns. */
export type TextureLoader = (name: string) => Promise<TextureSource | undefined> | TextureSource | undefined;

/** CKTDGMatrix::GetMatrix(BT_NONE) */
export function objectMatrix(pos: Vec3, rotate: Vec3, scale: Vec3): Mat4 {
  const S = compose(new Float32Array(16), scale, [0, 0, 0, 1], [0, 0, 0]);
  const R = rotationYawPitchRoll(new Float32Array(16), rotate[1], rotate[0], rotate[2]);
  const T = compose(new Float32Array(16), [1, 1, 1], [0, 0, 0, 1], pos);
  return mul(new Float32Array(16), mul(new Float32Array(16), S, R), T);
}

const CULL: Record<number, CullMode> = { 1: "none", 2: "cw", 3: "ccw" };

function toRenderParam(s: DrawState, rp: { fOutLineWide: number; outLineColor: unknown }, eye: Vec3, skinned: boolean): RenderParam {
  const name = RENDER_TYPES[s.renderType] ?? "REAL_COLOR";
  const supported: RenderType[] = ["REAL_COLOR", "CARTOON_BLACK_EDGE", "CARTOON_COLOR_EDGE", "CARTOON", "ADD_CARTOON_BLACK_EDGE", "ADD_CARTOON_COLOR_EDGE", "ADD_CARTOON", "BLACK_EDGE", "COLOR_EDGE"];
  return {
    renderType: (supported as string[]).includes(name) ? (name as RenderType) : "REAL_COLOR",
    lightPos: s.lightPos,
    outlineWidth: rp.fOutLineWide,
    outlineColor: color4(rp.outLineColor),
    color: s.color,
    cullMode: CULL[s.cullMode] ?? "ccw",
    alphaBlend: s.alpha,
    alphaTest: s.alphaTest,
    zEnable: s.zEnable,
    zWrite: s.zWrite,
    srcBlend: s.srcBlend,
    destBlend: s.destBlend,
    texOffset0: s.texOffset0,
    fog: s.fog ? fogConstants(s.fog, eye, skinned) : undefined,
  };
}

function centroid(model: Model, world: Float32Array, order?: number[]): Vec3 {
  let x = 0, y = 0, z = 0, n = 0;
  for (const i of order ?? model.meshes.map((_, k) => k)) {
    const m = model.meshes[i]!;
    const f = world.subarray(m.frame * 16, m.frame * 16 + 16);
    const p = m.positions;
    for (let k = 0; k < p.length; k += 3) {
      const q = m.skin ? [p[k]!, p[k + 1]!, p[k + 2]!] : transformPoint(f, p[k]!, p[k + 1]!, p[k + 2]!);
      x += q[0]!; y += q[1]!; z += q[2]!; n++;
    }
  }
  return n ? [x / n, y / n, z / n] : [0, 0, 0];
}

/** Upload every drawable object of the world (models shared between placements). */
export async function buildWorldScene(r: XRenderer, world: World, loadModel: ModelLoader, textures: TextureLoader, opts: { time?: number } = {}): Promise<WorldScene> {
  const texCache = new Map<string, Promise<GPUTexture | undefined>>();
  const owned: GPUTexture[] = [];
  const tex = (name: string) => {
    const k = name.toUpperCase();
    let p = texCache.get(k);
    if (!p) {
      p = (async () => {
        try {
          const src = await textures(name);
          if (!src) return undefined;
          const g = r.texture(src);
          if (g !== src) owned.push(g);
          return g;
        } catch { return undefined; }
      })();
      texCache.set(k, p);
    }
    return p;
  };
  const models = new Map<string, Promise<{ model: Model; g: GpuModel } | undefined>>();
  const missing = new Set<string>();
  const base = (name: string) => {
    const k = name.toUpperCase();
    let p = models.get(k);
    if (!p) {
      p = (async () => {
        let model: Model | undefined;
        try { model = await loadModel(name); } catch { model = undefined; }
        if (!model) { missing.add(name); return undefined; }
        const names = new Set<string>();
        for (const m of model.meshes) for (const mat of m.materials) if (mat.texture) names.add(mat.texture);
        const got = new Map<string, GPUTexture | undefined>();
        await Promise.all([...names].map(async (n) => got.set(n.toUpperCase(), await tex(n))));
        return { model, g: r.upload(model, (n) => got.get(n.toUpperCase())) };
      })();
      models.set(k, p);
    }
    return p;
  };
  const items: SceneItem[] = [];
  const skipped: Record<string, number> = {};
  const skip = (k: string, n = 1) => { if (n) skipped[k] = (skipped[k] ?? 0) + n; };
  skip("worldLayer", world.layers.length);
  skip("particle", world.particles.length);
  skip("lightFlow", world.lightFlows.length);
  skip("lensFlare", world.lensFlares.length);
  const noEye: Vec3 = [0, 0, 0];
  const setParam = (g: GpuModel, st: DrawState, rp: WorldMesh["renderParam"], skinned: boolean) => {
    const eye = g.param?.fog?.eye ?? noEye;
    g.param = toRenderParam(st, rp, eye, skinned);
  };

  const addMesh = async (o: WorldMesh) => {
    if (!o.xmesh) return;
    if (o.billboardType !== 0) { skip("billboard"); return; }
    const b = await base(o.xmesh);
    if (!b) return;
    const matrix = objectMatrix(o.pos, o.rotate, o.scale);
    const state = drawState(o, world, 0);
    const g = r.instance(b.g, toRenderParam(state, o.renderParam, noEye, false));
    const local = sampleLocal(b.model, undefined, 0);
    const w = combine(b.model, local, matrix);
    r.pose(g, w);
    const it: SceneItem = {
      kind: "mesh", name: o.xmesh, layer: o.layer, forceLayer: o.forceLayer, hint: [1, state.renderType, state.fog ? 1 : 0],
      parts: [{ g, model: b.model, world: w }], center: centroid(b.model, combine(b.model, local)), matrix, state,
      update(t) {
        it.state = drawState(o, world, t);
        setParam(g, it.state, o.renderParam, false);
      },
    };
    items.push(it);
  };

  const addSkin = async (o: WorldSkinMesh) => {
    if (!o.motion) return;
    if (o.billboardType !== 0) { skip("billboard"); return; }
    const mb = await base(o.motion);
    if (!mb) return;
    const matrix = objectMatrix(o.pos, o.rotate, o.scale);
    const state = drawState(o, world, 0);
    const clipName = o.anims[0];
    const clip = clipName ? mb.model.clips.find((c) => c.name.toLowerCase() === clipName.toLowerCase()) : undefined;
    const parts: SceneItem["parts"] = [];
    for (const name of o.models) {
      const pb = await base(name);
      if (!pb) continue;
      const g = r.instance(pb.g, toRenderParam(state, o.renderParam, noEye, true));
      parts.push({ g, model: pb.model, world: new Float32Array(pb.model.frames.length * 16), order: skinMeshDrawOrder(pb.model) });
    }
    if (!parts.length) return;
    const p0 = parts[0]!;
    const inv = combine(p0.model, sampleLocal(p0.model, undefined, 0));
    const it: SceneItem = {
      kind: "skin", name: o.motion, layer: o.layer, forceLayer: o.forceLayer, hint: [2, state.renderType, state.fog ? 1 : 0],
      parts, center: centroid(p0.model, inv, p0.order), matrix, state,
      update(t) {
        // CX2WorldObjectSkinMesh::OnFrameMove: PlayAnim(anim[0], playType) at fAnimSpeed
        const ticks = clip ? clipTicks(clip, t * o.animSpeed) : 0;
        const skel = combine(mb.model, sampleLocal(mb.model, clip, ticks), matrix);
        it.state = drawState(o, world, t);
        for (const p of parts) {
          if (p.model === mb.model) p.world.set(skel);
          else attachWorld(p.model, mb.model, skel, p.world);
          r.pose(p.g, p.world);
          setParam(p.g, it.state, o.renderParam, true);
        }
      },
    };
    it.update(0);
    items.push(it);
  };

  const addSky = async (s: WorldSkyDome) => {
    if (!s.domeMesh) return;
    const b = await base(s.domeMesh);
    if (!b) return;
    const state = skyDrawState(s, world, 0);
    const g = r.instance(b.g, toRenderParam(state, s.renderParam, noEye, false));
    const local = sampleLocal(b.model, undefined, 0);
    const w = new Float32Array(b.model.frames.length * 16);
    const it: SceneItem = {
      kind: "sky", name: s.domeMesh, layer: s.layer, forceLayer: true, hint: [1, state.renderType, state.fog ? 1 : 0],
      parts: [{ g, model: b.model, world: w }], center: centroid(b.model, combine(b.model, local)), matrix: objectMatrix(s.pos, s.rotate, s.scale), state, sky: s,
      update(t) {
        // OnFrameMove: RotateRel(0, D3DXToRadian(rotationSpeed * dt), 0)
        const rot: Vec3 = [s.rotate[0], s.rotate[1] + (s.rotationSpeed * t * Math.PI) / 180, s.rotate[2]];
        it.matrix = objectMatrix(s.pos, rot, s.scale);
        combine(b.model, local, it.matrix, w);
        r.pose(g, w);
        it.state = skyDrawState(s, world, t);
        setParam(g, it.state, s.renderParam, false);
      },
    };
    it.update(0);
    items.push(it);
  };

  await Promise.all([
    ...world.objects.map((o) => (o.kind === "mesh" ? addMesh(o) : addSkin(o))),
    ...world.skyDomes.map(addSky),
  ]);
  const scene: WorldScene = {
    world, items, missing: [...missing], skipped, units: [],
    update(t) { for (const it of items) it.update(t); },
    destroy() {
      for (const it of items) for (const p of it.parts) r.destroy(p.g);
      for (const p of models.values()) void p.then((b) => b && r.destroy(b.g));
      for (const g of owned) g.destroy();
    },
  };
  if (opts.time) scene.update(opts.time);
  return scene;
}

/** X2_LAYER::XL_UNIT_0 (CX2GameUnit::SetLayer) */
export const XL_UNIT_0 = 11;

/** A game unit (NPC) placed in a world scene: an uploaded skin model posed by `update`. */
export interface SceneUnit {
  name: string;
  /** motion model (skeleton) and its uploaded instance (stage0 / XET already bound) */
  model: Model;
  g: GpuModel;
  matrix: Mat4;
  /** clip played in a loop; time in seconds */
  clip?: Model["clips"][number];
  renderType: number;
  outlineWidth: number;
  alpha?: boolean;
}

/**
 * Add a unit (CX2GUNPC) to the scene at layer XL_UNIT_0. The game draws units with the world's
 * light position (SEASON3_MONSTER_2010_12) and, with ApplyWorldLightColor, the world's light
 * colour (CX2World::SetLightColor, which the dungeon's UNIT_COLOR overrides). No fog
 * (USE_UNIT_FOG_RENDER_PARAM is off).
 */
export function addSceneUnit(r: XRenderer, scene: WorldScene, u: SceneUnit): void {
  const w = scene.world;
  const order = skinMeshDrawOrder(u.model);
  const world = new Float32Array(u.model.frames.length * 16);
  const state: DrawState = {
    color: [w.lightColor[0], w.lightColor[1], w.lightColor[2], 1], alpha: !!u.alpha, renderType: u.renderType, lightPos: w.lightPos,
    zEnable: true, zWrite: true, alphaTest: false, cullMode: 3, srcBlend: 5, destBlend: 6, texOffset0: [0, 0],
  };
  u.g.param = toRenderParam(state, { fOutLineWide: u.outlineWidth, outLineColor: [0, 0, 0, 1] }, [0, 0, 0], true);
  const inv = combine(u.model, sampleLocal(u.model, undefined, 0));
  const it: SceneItem = {
    kind: "skin", name: u.name, layer: XL_UNIT_0, forceLayer: false, hint: [2, u.renderType, 0],
    parts: [{ g: u.g, model: u.model, world, order }], center: centroid(u.model, inv, order), matrix: u.matrix, state,
    update(t) {
      const ticks = u.clip ? clipTicks(u.clip, t) : 0;
      combine(u.model, sampleLocal(u.model, u.clip, ticks), u.matrix, world);
      r.pose(u.g, world);
    },
  };
  it.update(0);
  scene.items.push(it);
  scene.units.push(u);
}

/** Sky view (CKTDGSkyDome::OnFrameRender_Draw). */
function skyView(view: Mat4, s: WorldSkyDome): Mat4 {
  const v = new Float32Array(view);
  if (!s.viewRotation) {
    v.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  }
  if (s.viewTrace) { v[12] = 0; v[13] = 0; v[14] = 0; }
  else if (s.viewTraceXZ) { v[12] = 0; v[14] = 0; }
  return v;
}

/** Draw order and per-object constants for a camera; then record the draws. */
export function drawWorld(pass: GPURenderPassEncoder, r: XRenderer, scene: WorldScene, cam: WorldCamera): { drawn: number } {
  const visible = scene.items.filter((it) => layerGroup(it.layer) >= 0);
  const dist = new Map<SceneItem, number>();
  for (const it of visible) {
    const c = transformPoint(it.matrix, it.center[0], it.center[1], it.center[2]);
    dist.set(it, Math.hypot(c[0] - cam.eye[0], c[1] - cam.eye[1], c[2] - cam.eye[2]));
  }
  const nonAlpha = visible.filter((it) => !it.state.alpha || it.forceLayer);
  const alpha = visible.filter((it) => it.state.alpha && !it.forceLayer);
  const hintLess = (a: SceneItem, b: SceneItem) => {
    for (let i = 0; i < 3; i++) if (a.hint[i]! !== b.hint[i]!) return a.hint[i]! - b.hint[i]!;
    return 0;
  };
  nonAlpha.sort((a, b) => a.layer - b.layer || hintLess(a, b) || dist.get(a)! - dist.get(b)!);
  alpha.sort((a, b) => a.layer - b.layer || dist.get(b)! - dist.get(a)!);
  let drawn = 0;
  for (const it of [...nonAlpha, ...alpha]) {
    let vp = cam.viewProj;
    if (it.sky) vp = mul(new Float32Array(16), skyView(cam.view, it.sky), cam.proj);
    for (const p of it.parts) {
      if (p.g.param.fog) p.g.param.fog.eye = cam.eye;
      r.draw(pass, p.g, vp, p.order);
      drawn++;
    }
  }
  return { drawn };
}

/** Free orbit around `center` with the world's projection (viewer): yaw 0 looks toward +Z. */
export function orbitWorldCamera(world: World, aspect: number, center: Vec3, distance: number, yaw: number, pitch: number): WorldCamera {
  const { proj, fovy, near, far } = worldProjection(world, aspect);
  const eye: Vec3 = [
    center[0] - Math.sin(yaw) * Math.cos(pitch) * distance,
    center[1] + Math.sin(pitch) * distance,
    center[2] - Math.cos(yaw) * Math.cos(pitch) * distance,
  ];
  const view = lookAtLH(new Float32Array(16), eye, center, [0, 1, 0]);
  return { eye, lookAt: center, view, proj, viewProj: mul(new Float32Array(16), view, proj), fovy, near, far };
}

/** Inverse of orbitWorldCamera: orbit parameters that reproduce eye/lookAt. */
export function orbitFromEye(eye: Vec3, lookAt: Vec3): { center: Vec3; distance: number; yaw: number; pitch: number } {
  const d: Vec3 = [lookAt[0] - eye[0], lookAt[1] - eye[1], lookAt[2] - eye[2]];
  const distance = Math.hypot(d[0], d[1], d[2]) || 1;
  return { center: lookAt, distance, yaw: Math.atan2(d[0], d[2]), pitch: Math.asin(Math.max(-1, Math.min(1, -d[1] / distance))) };
}

/** CKTDGManager::SetProjection with MODIFY_FRUSTUM (fov = D3DX_PI / perspective). */
export function worldProjection(world: World, aspect: number): { proj: Mat4; fovy: number; near: number; far: number } {
  const { near, far, perspective } = world.projection;
  const fovy = Math.PI / (perspective || 4);
  return { proj: perspectiveFovLH(new Float32Array(16), fovy, aspect, near, far), fovy, near, far };
}

/**
 * A field camera on start position `start` (CX2Camera::NomalTrackingCamera with the zoom-0
 * distance 1200, height 200, angle 0), or the absolute line-map camera of the start line
 * (NEW_VILLAGE_RENDERING_TEST CAMERA_INDEX) when there is one.
 */
export function worldCamera(world: World, aspect: number, opts: { start?: number; eye?: Vec3; lookAt?: Vec3; distance?: number } = {}): WorldCamera {
  const { proj, fovy, near, far } = worldProjection(world, aspect);
  let eye = opts.eye, lookAt = opts.lookAt;
  if (!eye || !lookAt) {
    const c = trackingCamera(world.lineMap, opts.start, opts.distance ?? 1200);
    eye ??= c.eye;
    lookAt ??= c.lookAt;
  }
  const view = lookAtLH(new Float32Array(16), eye, lookAt, [0, 1, 0]);
  return { eye, lookAt, view, proj, viewProj: mul(new Float32Array(16), view, proj), fovy, near, far };
}

function trackingCamera(map: LineMap | undefined, start: number | undefined, distance: number): { eye: Vec3; lookAt: Vec3 } {
  if (!map || !map.lines.length) return { eye: [0, 200, -distance], lookAt: [0, 100, 0] };
  const keys = [...map.startPos.keys()].sort((a, b) => a - b);
  const si = map.startPos.get(start ?? keys[0] ?? -1);
  // no start position (villages place units at portals): the line nearest the horizontal centre
  const cx = map.bounds ? (map.bounds.xMin + map.bounds.xMax) / 2 : 0;
  const mid = (l: LineMap["lines"][number]) => Math.abs((l.startPos[0] + l.endPos[0]) / 2 - cx);
  const central = map.lines.filter((l) => l.lineType !== 1).reduce((a, b) => (mid(b) < mid(a) ? b : a), map.lines[0]!);
  const line = (si ? map.lines[si.lineIndex] : central) ?? map.lines[0]!;
  const pos: Vec3 = si ? si.pos : [(line.startPos[0] + line.endPos[0]) / 2, (line.startPos[1] + line.endPos[1]) / 2, (line.startPos[2] + line.endPos[2]) / 2];
  const cam = line.cameraIndex >= 0 ? map.cameras[line.cameraIndex] : undefined;
  if (cam && !cam.relative && cam.eye && cam.lookAt) return { eye: cam.eye, lookAt: cam.lookAt };
  // facing along the line (right), DirDegree.y from the line direction
  const dirY = Math.atan2(-line.dirVector[2], line.dirVector[0]);
  const comp = distance <= 800 ? 100 : distance <= 900 ? 200 : distance <= 1200 ? 300 : 400;
  const land = map.landHeight;
  const eye: Vec3 = [pos[0] + Math.sin(dirY) * -distance, Math.max(pos[1] + 200, land + comp), pos[2] + Math.cos(dirY) * -distance];
  const lookAt: Vec3 = [pos[0], Math.max(pos[1] + 100, land + comp), pos[2]];
  return { eye, lookAt };
}

export { worldNowColor };
