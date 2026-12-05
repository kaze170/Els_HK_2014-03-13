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
import { attachRoot, attachWorld, clipTicks, combine, sampleLocal, skinMeshDrawOrder, type Model } from "./model.ts";
import type { ParticleSystemId, ParticleSystems } from "../engine/particles.ts";
import { buildParticleBatches, buildScreenParticleBatches, defaultRand, ParticleEngine, screenViewProj, UI_HEIGHT, UI_WIDTH, WorldParticleObject, type Rand } from "../engine/particlesim.ts";
import { ParticleType, type ParticleSequence } from "../formats/particle.ts";
import { ParticleMeshDrawer, particleMeshKey, ParticleRenderer, type ParticleMeshAsset } from "./particles.ts";
import type { XetFile } from "../formats/xet.ts";

export interface WorldCamera {
  eye: Vec3; lookAt: Vec3; view: Mat4; proj: Mat4; viewProj: Mat4; fovy: number; near: number; far: number;
  /** the viewport in pixels for PT_2D_PLANE particles (default the UI's 1024 x 768) */
  screen?: readonly [number, number];
}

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
  /** not drawn (SetShowObject( false )) */
  hidden?: boolean;
  /** re-evaluate time-dependent state (animation, UV scroll, sky rotation, colour) */
  update(t: number): void;
}

export interface WorldScene {
  world: World;
  items: SceneItem[];
  /** meshes that did not load */
  missing: string[];
  /** objects not drawn: billboards, layers, non-plane particles, light flows, lens flares (not ported) */
  skipped: Record<string, number>;
  /** world particle objects and their particle systems (buildWorldScene opts.particles) */
  particles?: WorldParticles;
  /** units added with addSceneUnit (their GPU models are destroyed with the scene) */
  units: SceneUnit[];
  /** more draw entries sorted with the scene's (e.g. the NPCs' effects, render/npceffects.ts) */
  extra?: ((pass: GPURenderPassEncoder, cam: WorldCamera, count: { particles: number }) => DrawEntry[])[];
  /**
   * CKTDGManager::FrontUIRender after the world: the dialogs (`ui`, drawn in order) then the
   * over-UI objects (`overUI`, sorted like the world's entries)
   */
  ui?: ((pass: GPURenderPassEncoder, cam: WorldCamera) => DrawEntry[])[];
  overUI?: ((pass: GPURenderPassEncoder, cam: WorldCamera, count: { particles: number }) => DrawEntry[])[];
  /** advance every object to world time `t` seconds */
  update(t: number): void;
  destroy(): void;
}

/**
 * CX2WorldObjectParticle objects of the world with their own particle engine. `step` advances the
 * world objects (delayed creation) and then CKTDGParticleSystem::OnFrameMove; drawWorld draws the
 * PT_3D_PLANE sequences as alpha objects (layer = the templet LAYER, distance = |eye - position|).
 */
export interface WorldParticles {
  engine: ParticleEngine;
  objects: WorldParticleObject[];
  renderer: ParticleRenderer;
  /** PT_2D_PLANE sequences (screen pixels): a second renderer with its own view-projection, made on first use */
  screenRenderer?: ParticleRenderer;
  /** the over-UI sequences' renderers (world-space and PT_2D_PLANE), made on first use */
  overUIRenderers?: [ParticleRenderer, ParticleRenderer];
  /** loaded particle textures by upper-case name (undefined = missing) */
  textures: Map<string, GPUTexture | undefined>;
  /** PT_MESH / PT_SKINMESH resources by particleMeshKey */
  meshes: ParticleMeshDrawer;
  meshAssets: Map<string, ParticleMeshAsset | undefined>;
  step(dt: number): void;
}

export interface WorldParticleOptions {
  systems: ParticleSystems;
  rand?: Rand;
  /** seconds simulated at 60 Hz before the first frame (steady state for snapshots) */
  warmup?: number;
  /** XET loader for mesh particles (CHANGETEXXET / ANIXET); without it they draw untextured-swapped */
  xet?: (name: string) => Promise<XetFile | undefined>;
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
export async function buildWorldScene(r: XRenderer, world: World, loadModel: ModelLoader, textures: TextureLoader, opts: { time?: number; particles?: WorldParticleOptions } = {}): Promise<WorldScene> {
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
  if (!opts.particles) skip("particle", world.particles.length);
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
  let particles: WorldParticles | undefined;
  if (opts.particles) {
    const engine = new ParticleEngine(opts.particles.systems, opts.particles.rand ?? defaultRand);
    const objects = world.particles.map((p) => new WorldParticleObject(engine, p.system === "unknown" ? undefined : p.system, p.sequence, p.delay, p.calls));
    for (const o of objects) {
      if (!o.seq) skip("particleMissing");
      // a clone keeps the resources of its templet type: SetParticleType afterwards leaves it without
      // textures (mesh templet -> plane) or without a mesh (plane templet -> mesh), drawing nothing
      else if (o.seq.particleType !== o.seq.openedAs) skip("particleTypeChanged");
      else if (o.seq.particleType === ParticleType.PT_2D_PLANE) skip("particlePT_2D_PLANE");
    }
    const res = await loadParticleResources(r, opts.particles, objects.flatMap((o) => (o.system ? [{ system: o.system, sequence: o.sequence }] : [])), loadModel, textures, tex);
    for (const m of res.missing) missing.add(m);
    particles = {
      engine, objects, renderer: new ParticleRenderer(r.device, r.format, r.depthFormat, r.sampleCount), textures: res.textures, meshes: res.meshes, meshAssets: res.meshAssets,
      step(dt) {
        for (const o of objects) o.onFrameMove(dt);
        engine.step(dt);
      },
    };
    const warm = opts.particles.warmup ?? 0;
    for (let i = 0; i < Math.round(warm * 60); i++) particles.step(1 / 60);
  }
  const scene: WorldScene = {
    world, items, missing: [...missing], skipped, units: [], particles,
    update(t) { for (const it of items) it.update(t); },
    destroy() {
      particles?.renderer.destroy();
      particles?.screenRenderer?.destroy();
      for (const x of particles?.overUIRenderers ?? []) x.destroy();
      particles?.meshes.destroy();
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
  /**
   * A driven unit (npcsim.ts): the clip and its time come from here instead of looping `clip` on
   * the world clock; `matrix` may be rewritten in place between updates.
   */
  drive?: () => {
    clip?: Model["clips"][number]; seconds: number; zeroMoveBone?: number; show?: boolean; alpha?: number;
    /** CX2GameUnit::ApplyRenderParam's buff render param (buffs.ts BuffRenderParam) and its change counter */
    buffParam?: SceneUnitBuffParam; buffParamVersion?: number;
    /** the unit's own m_RenderParam.cartoonTexType (CommonRender_Prepare: the way of the sword's CTT_SKYBLUE / CTT_SCARLET; 0 CTT_NORMAL) */
    cartoonTexType?: number;
  };
  /** equipment (CX2Eqip) drawn with the unit: skin parts follow the skeleton, attached parts a frame */
  items?: SceneUnitItem[];
  /** the motion model is only a skeleton (CX2GUUser: SetAnimXSkinMesh without AddModelXSkinMesh): its meshes are not drawn */
  skeletonOnly?: boolean;
}

/** StBuffRenderParam: replaces the unit's render type, cartoon texture, outline and colour (no world light colour) */
export interface SceneUnitBuffParam {
  renderType: number;
  cartoonTexType: number;
  outlineWidth: number;
  outlineColor: [number, number, number, number];
  alphaBlend: boolean;
  color: [number, number, number, number];
}

/**
 * A CX2Eqip model: UT_SKIN parts take the owner's frame matrices by frame order (attachWorld);
 * UT_ATTACH_ANIM / _NORMAL parts are their own model posed at `clip`'s first frame under
 * attachRoot(owner, frame, scale, rotate, offset).
 */
export interface SceneUnitItem {
  model: Model;
  g: GpuModel;
  attach?: { frame: string; scale?: ArrayLike<number>; rotate?: ArrayLike<number>; offset?: ArrayLike<number> };
  clip?: Model["clips"][number];
}

/** An item's frame matrices for the owner's current pose (undefined: the attach frame is missing). */
export function itemWorld(item: SceneUnitItem, owner: Model, ownerWorld: Float32Array, out?: Float32Array): Float32Array | undefined {
  if (!item.attach) return attachWorld(item.model, owner, ownerWorld, out);
  const root = attachRoot(owner, ownerWorld, item.attach.frame, item.attach.scale, item.attach.rotate, item.attach.offset);
  return root ? combine(item.model, sampleLocal(item.model, item.clip, 0), root, out) : undefined;
}

/**
 * Add a unit (CX2GUNPC) to the scene at layer XL_UNIT_0. The game draws units with the world's
 * light position (SEASON3_MONSTER_2010_12) and, with ApplyWorldLightColor, the world's light
 * colour (CX2World::SetLightColor, which the dungeon's UNIT_COLOR overrides). No fog
 * (USE_UNIT_FOG_RENDER_PARAM is off).
 */
export function addSceneUnit(r: XRenderer, scene: WorldScene, u: SceneUnit): void {
  const w = scene.world;
  const order = u.skeletonOnly ? [] : skinMeshDrawOrder(u.model);
  const world = new Float32Array(u.model.frames.length * 16);
  const state: DrawState = {
    color: [w.lightColor[0], w.lightColor[1], w.lightColor[2], 1], alpha: !!u.alpha, renderType: u.renderType, lightPos: w.lightPos,
    zEnable: true, zWrite: true, alphaTest: false, cullMode: 3, srcBlend: 5, destBlend: 6, texOffset0: [0, 0],
  };
  // ApplyRenderParam: the unit's own param (ApplyRenderParamOnEmptyRenderParamByBuff + ApplyWorldLightColor) or the last buff's
  let buff: SceneUnitBuffParam | undefined;
  let buffVersion = 0;
  let ownCtt = 0;
  const applyParam = () => {
    state.renderType = buff ? buff.renderType : u.renderType;
    const a = state.color[3];
    state.color = buff ? [buff.color[0], buff.color[1], buff.color[2], a] : [w.lightColor[0], w.lightColor[1], w.lightColor[2], a];
    state.alpha = (buff ? buff.alphaBlend : !!u.alpha) || a < 1;
    const own: [number, number, number, number] = ownCtt ? [1, 1, 1, 1] : [0, 0, 0, 1];
    const p = toRenderParam(state, buff ? { fOutLineWide: buff.outlineWidth, outLineColor: buff.outlineColor } : { fOutLineWide: u.outlineWidth, outLineColor: own }, [0, 0, 0], true);
    p.cartoon = r.cartoonByType(buff ? buff.cartoonTexType : ownCtt);
    u.g.param = p;
    for (const item of u.items ?? []) item.g.param = p;
  };
  applyParam();
  const inv = combine(u.model, sampleLocal(u.model, undefined, 0));
  const parts: SceneItem["parts"] = [{ g: u.g, model: u.model, world, order }];
  const items = (u.items ?? []).map((item) => {
    item.g.param = u.g.param;
    const part = { g: item.g, model: item.model, world: new Float32Array(item.model.frames.length * 16), order: skinMeshDrawOrder(item.model) };
    parts.push(part);
    return { item, part };
  });
  // a bare motion (a user's skeleton) is centred on its equipment
  let center = centroid(u.model, inv, order);
  if (!order.length) {
    const first = items.find((x) => x.part.order.length);
    const w = first && itemWorld(first.item, u.model, inv);
    if (first && w) center = centroid(first.item.model, w, first.part.order);
  }
  const it: SceneItem = {
    kind: "skin", name: u.name, layer: XL_UNIT_0, forceLayer: false, hint: [2, u.renderType, 0],
    parts, center, matrix: u.matrix, state,
    update(t) {
      const d = u.drive?.();
      const clip = d ? d.clip : u.clip;
      const ticks = clip ? (d ? Math.min(d.seconds * clip.ticksPerSecond, clip.period) : clipTicks(clip, t)) : 0;
      const local = sampleLocal(u.model, clip, ticks);
      // CKTDGXSkinAnim::UpdateAnimationFrame with m_bApplyMotionOffset: the move bone's x/z go to the unit
      if (d?.zeroMoveBone !== undefined) { local[d.zeroMoveBone * 16 + 12] = 0; local[d.zeroMoveBone * 16 + 14] = 0; }
      // SetShowObject / m_RenderParam.color.a (the DYING_END fade turns alpha blending on)
      it.hidden = d?.show === false;
      const a = Math.max(0, Math.min(1, d?.alpha ?? 1));
      const bv = d?.buffParamVersion ?? 0;
      const ctt = d?.cartoonTexType ?? 0;
      if (a !== state.color[3] || bv !== buffVersion || ctt !== ownCtt) {
        state.color[3] = a;
        buffVersion = bv;
        ownCtt = ctt;
        buff = d?.buffParam;
        applyParam();
      }
      combine(u.model, local, u.matrix, world);
      r.pose(u.g, world);
      for (const x of items) if (itemWorld(x.item, u.model, world, x.part.world)) r.pose(x.item.g, x.part.world);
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
/**
 * Resources the given templets can open, with their TRACE / FINAL sequences: textures of the
 * TEXTURE events (OpenTexture) and OpenMesh / OpenSkinMesh models and XETs.
 */
export async function loadParticleResources(
  r: XRenderer, opts: WorldParticleOptions, refs: { system: ParticleSystemId; sequence: string }[],
  loadModel: ModelLoader, textures: TextureLoader, tex: (name: string) => Promise<GPUTexture | undefined>,
): Promise<{ textures: Map<string, GPUTexture | undefined>; meshes: ParticleMeshDrawer; meshAssets: Map<string, ParticleMeshAsset | undefined>; missing: string[] }> {
  const names = new Set<string>();
  const templets = new Map<string, ParticleSequence>();
  const visit = (sys: ParticleSystemId, name: string) => {
    const k = `${sys}:${name}`;
    if (templets.has(k)) return;
    const t = opts.systems.systems[sys].get(name);
    if (!t) return;
    templets.set(k, t);
    for (const e of t.events) if (e.name === "TEXTURE") names.add(e.value as string);
    for (const n of [...t.traceSeqNames, ...t.finalSeqNames]) visit(sys, n);
  };
  for (const ref of refs) visit(ref.system, ref.sequence);
  const loaded = new Map<string, GPUTexture | undefined>();
  await Promise.all([...names].map(async (n) => loaded.set(n.toUpperCase(), await tex(n))));
  const meshes = new ParticleMeshDrawer(r);
  const meshAssets = new Map<string, ParticleMeshAsset | undefined>();
  const xetLoader = opts.xet ?? (async () => undefined);
  const meshTemplets = new Map<string, ParticleSequence>();
  for (const t of templets.values()) {
    if (t.particleType === ParticleType.PT_MESH || t.particleType === ParticleType.PT_SKINMESH) meshTemplets.set(particleMeshKey(t), t);
  }
  await Promise.all([...meshTemplets].map(async ([key, t]) => meshAssets.set(key, await meshes.load(t, loadModel, textures, xetLoader))));
  return { textures: loaded, meshes, meshAssets, missing: [...meshes.missing] };
}

/** A draw of the world sort (CKTDGManager): layer, alpha set, RENDER_HINT, distance to the eye. */
export interface DrawEntry { layer: number; forceLayer: boolean; alpha: boolean; hint: [number, number, number]; dist: number; draw: () => number }

/**
 * Draw entries of the live particle sequences: PT_MESH / PT_SKINMESH per particle
 * (RENDER_HINT_XMESH / skin anim hints), PT_3D_PLANE as vertex batches (RENDER_HINT_DEFAULT).
 * All are alpha objects at the sequence position. `count.particles` accumulates drawn particles.
 * `overUI` picks the SetOverUI sequences instead (FrontUIRender draws them after the dialogs; they
 * use their own renderers: a renderer's vertex buffer holds one prepare per frame). Over-UI mesh
 * particles are not drawn.
 */
export function particleDrawEntries(pass: GPURenderPassEncoder, wp: WorldParticles, cam: WorldCamera, count: { particles: number }, overUI = false): DrawEntry[] {
  const entries: DrawEntry[] = [];
  const all = wp.engine.instances();
  if (!overUI) wp.meshes.prune(new Set(all));
  const seqs = all.filter((s) => s.showObject && !s.deleted && layerGroup(s.layer) >= 0 && s.overUI === overUI);
  if (overUI && !seqs.length) return entries;
  const mk = () => new ParticleRenderer(wp.renderer.device, wp.renderer.format, wp.renderer.depthFormat, wp.renderer.sampleCount);
  const renderer = overUI ? (wp.overUIRenderers ??= [mk(), mk()])[0] : wp.renderer;
  for (const s of seqs) {
    if (overUI) break;
    if (s.particleType !== s.openedAs || (s.particleType !== ParticleType.PT_MESH && s.particleType !== ParticleType.PT_SKINMESH)) continue;
    if (s.latency > 0 || !s.particles.length) continue;
    const asset = wp.meshAssets.get(particleMeshKey(s.templet));
    if (!asset) continue;
    const p = s.position;
    entries.push({
      layer: s.layer, forceLayer: s.forceLayer, alpha: true, hint: [asset.skinned ? 2 : 1, s.templet.meshRenderType, 0],
      dist: Math.hypot(p[0] - cam.eye[0], p[1] - cam.eye[1], p[2] - cam.eye[2]),
      draw: () => {
        const n = wp.meshes.draw(pass, s, asset, cam);
        count.particles += n;
        return n ? 1 : 0;
      },
    });
  }
  const prepared = renderer.prepare(seqs.map((s) => ({ seq: s, batches: buildParticleBatches(s, cam.view) })), cam.viewProj, (n) => wp.textures.get(n.toUpperCase()));
  for (const d of prepared) {
    if (!d.batches.length) continue;
    count.particles += d.seq.particles.length;
    const p = d.seq.position;
    entries.push({
      layer: d.seq.layer, forceLayer: d.seq.forceLayer, alpha: true, hint: [0, 0, 0],
      dist: Math.hypot(p[0] - cam.eye[0], p[1] - cam.eye[1], p[2] - cam.eye[2]),
      draw: () => renderer.draw(pass, d),
    });
  }
  // PT_2D_PLANE (OnFrameRender_VERTEX_PARTICLE_RHW): screen-pixel quads, drawn in the same layer order
  const flat = seqs.filter((s) => s.particleType === ParticleType.PT_2D_PLANE && s.openedAs === ParticleType.PT_2D_PLANE && s.particles.length);
  if (flat.length) {
    const screen = cam.screen ?? [UI_WIDTH, UI_HEIGHT];
    const sr = overUI ? wp.overUIRenderers![1] : (wp.screenRenderer ??= mk());
    const prepared2d = sr.prepare(flat.map((s) => ({ seq: s, batches: buildScreenParticleBatches(s, screen) })), screenViewProj(screen), (n) => wp.textures.get(n.toUpperCase()));
    for (const d of prepared2d) {
      if (!d.batches.length) continue;
      count.particles += d.seq.particles.length;
      entries.push({ layer: d.seq.layer, forceLayer: d.seq.forceLayer, alpha: true, hint: [0, 0, 0], dist: 0, draw: () => sr.draw(pass, d) });
    }
  }
  return entries;
}

/** CKTDGManager::OnFrameRender order: non-alpha (or force-layer) by layer / hint / near→far, then alpha by layer / far→near. */
export function drawSorted(entries: DrawEntry[]): number {
  const nonAlpha = entries.filter((e) => !e.alpha || e.forceLayer);
  const alpha = entries.filter((e) => e.alpha && !e.forceLayer);
  const hintLess = (a: DrawEntry, b: DrawEntry) => {
    for (let i = 0; i < 3; i++) if (a.hint[i]! !== b.hint[i]!) return a.hint[i]! - b.hint[i]!;
    return 0;
  };
  nonAlpha.sort((a, b) => a.layer - b.layer || hintLess(a, b) || a.dist - b.dist);
  alpha.sort((a, b) => a.layer - b.layer || b.dist - a.dist);
  let drawn = 0;
  for (const e of [...nonAlpha, ...alpha]) drawn += e.draw();
  return drawn;
}

export function drawWorld(pass: GPURenderPassEncoder, r: XRenderer, scene: WorldScene, cam: WorldCamera): { drawn: number; particles: number } {
  const entries: DrawEntry[] = [];
  for (const it of scene.items) {
    if (layerGroup(it.layer) < 0 || it.hidden) continue;
    const c = transformPoint(it.matrix, it.center[0], it.center[1], it.center[2]);
    entries.push({
      layer: it.layer, forceLayer: it.forceLayer, alpha: it.state.alpha, hint: it.hint,
      dist: Math.hypot(c[0] - cam.eye[0], c[1] - cam.eye[1], c[2] - cam.eye[2]),
      draw: () => {
        let vp = cam.viewProj;
        if (it.sky) vp = mul(new Float32Array(16), skyView(cam.view, it.sky), cam.proj);
        for (const p of it.parts) {
          if (p.g.param.fog) p.g.param.fog.eye = cam.eye;
          r.draw(pass, p.g, vp, p.order);
        }
        return it.parts.length;
      },
    });
  }
  const count = { particles: 0 };
  if (scene.particles) entries.push(...particleDrawEntries(pass, scene.particles, cam, count));
  for (const x of scene.extra ?? []) entries.push(...x(pass, cam, count));
  let drawn = drawSorted(entries);
  // FrontUIRender: the dialogs, then the OverUI chain
  for (const x of scene.ui ?? []) for (const e of x(pass, cam)) drawn += e.draw();
  const over: DrawEntry[] = [];
  for (const x of scene.overUI ?? []) over.push(...x(pass, cam, count));
  if (over.length) drawn += drawSorted(over);
  return { drawn, particles: count.particles };
}

/** Free orbit around `center` with the world's projection (viewer): yaw 0 looks toward +Z. */
/** The camera moved by a shake's offsets (CKTDGCamera::UpdateCameraShake's MoveRel / LookAtRel) */
export function shakenCamera(cam: WorldCamera, s: { eye: Vec3; lookAt: Vec3 }): WorldCamera {
  if (!s.eye.some((v) => v !== 0) && !s.lookAt.some((v) => v !== 0)) return cam;
  const eye: Vec3 = [cam.eye[0] + s.eye[0], cam.eye[1] + s.eye[1], cam.eye[2] + s.eye[2]];
  const lookAt: Vec3 = [cam.lookAt[0] + s.lookAt[0], cam.lookAt[1] + s.lookAt[1], cam.lookAt[2] + s.lookAt[2]];
  const view = lookAtLH(new Float32Array(16), eye, lookAt, [0, 1, 0]);
  return { ...cam, eye, lookAt, view, viewProj: mul(new Float32Array(16), view, cam.proj) };
}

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
