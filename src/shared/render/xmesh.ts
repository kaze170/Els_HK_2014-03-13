/**
 * Drawing of CKTDGXMeshPlayer instances through XRenderer.
 *
 * X_SKIN_MESH: the instance's CKTDGXSkinAnim, posed at the skin anim's current animation / time,
 * world matrix = Scale(size) * RotateDegree(rotate + rotateLocal) * GetMatrix(billboardType) * Move(pos
 * + crash), render param from CXMeshInstance::OnFrameMove (renderType / cartoonTexType / lightPos /
 * outline width = distance / OUTLINEWIDE or 1 / outline colour / colour / alpha blend on (every
 * instance is an alpha object) / z / z write / cull / blend / stage UV offsets / alpha test) and
 * drawn m_DrawCount times. Render_Prepare skips a skin anim in XAS_STOP.
 * X_MESH: OnFrameRender_Draw with the same parameters and m_pAniData at m_fAniTime.
 *
 * Draw entries are alpha objects sorted with the world (render/world.ts drawSorted), RENDER_HINT
 * XMESH (1) / skin (2) by render type.
 */
import { BillboardType } from "../formats/particle.ts";
import { MeshType, XRENDER_TYPES, type XMeshTemplet } from "../formats/xmeshplayer.ts";
import { resolveStage0Texture, xetTextureNames, type XetBinding, type XetFile } from "../formats/xet.ts";
import { billboardMatrix, type Rand } from "../engine/particlesim.ts";
import { XMeshEngine, type XMeshInstance } from "../engine/xmeshsim.ts";
import type { XMeshPlayerId, XMeshPlayers } from "../engine/xmeshplayers.ts";
import { defaultRenderParam, type CullMode, type GpuModel, type RenderParam, type RenderType, type TextureSource, type XRenderer } from "./gpu.ts";
import { identity, type Mat4, type Vec3 } from "./math.ts";
import { clipTicks, combine, sampleLocal, skinMeshDrawOrder, type Model } from "./model.ts";
import { drawSorted, type DrawEntry, type WorldCamera } from "./world.ts";
import { CollisionSet, modelCollisionTemplates, type CollisionData, type CollisionTemplate } from "../engine/npchit.ts";

export interface XMeshAsset {
  model: Model;
  g: GpuModel;
  order?: number[];
  skinned: boolean;
  xet: XetBinding;
}

export type XMeshModelLoader = (name: string) => Promise<Model | undefined>;
export type XMeshTextureLoader = (name: string) => Promise<TextureSource | undefined> | TextureSource | undefined;
export type XMeshXetLoader = (name: string) => Promise<XetFile | undefined>;

const SUPPORTED: RenderType[] = ["REAL_COLOR", "CARTOON_BLACK_EDGE", "CARTOON_COLOR_EDGE", "CARTOON", "ADD_CARTOON_BLACK_EDGE", "ADD_CARTOON_COLOR_EDGE", "ADD_CARTOON", "BLACK_EDGE", "COLOR_EDGE"];
const CULL: Record<number, CullMode> = { 1: "none", 2: "cw", 3: "ccw" };

export function xmeshKey(t: XMeshTemplet): string {
  return [t.meshType, t.meshName, t.changeTexXET, t.multiTexXET, t.aniXET].join("|").toUpperCase();
}

/** Render type name XRenderer draws for a RENDER_TYPE value (light flow / fade types fall back to REAL_COLOR). */
export function xmeshRenderType(v: number): RenderType {
  const n = XRENDER_TYPES[v] as string | undefined;
  return n && (SUPPORTED as string[]).includes(n) ? (n as RenderType) : "REAL_COLOR";
}

export class XMeshDrawer {
  /** resolved assets by resource key (undefined = failed to open) */
  readonly assets = new Map<string, XMeshAsset | undefined>();
  readonly missing = new Set<string>();
  private readonly pools = new Map<XMeshInstance, GpuModel>();
  private readonly attackTemplates = new Map<Model, CollisionTemplate[]>();

  constructor(readonly r: XRenderer) {}

  /** OpenXSkinMesh / OpenXMesh + XETs + textures for a templet (cached). */
  async load(t: XMeshTemplet, loadModel: XMeshModelLoader, loadTexture: XMeshTextureLoader, loadXet: XMeshXetLoader): Promise<XMeshAsset | undefined> {
    const key = xmeshKey(t);
    if (this.assets.has(key)) return this.assets.get(key);
    let model: Model | undefined;
    try { model = t.meshName ? await loadModel(t.meshName) : undefined; } catch { model = undefined; }
    if (!model) { this.missing.add(t.meshName); this.assets.set(key, undefined); return undefined; }
    const [aniXet, texChange] = await Promise.all([t.aniXET ? loadXet(t.aniXET) : undefined, t.changeTexXET ? loadXet(t.changeTexXET) : undefined]);
    const xet: XetBinding = { aniXet, texChange };
    const names = new Set<string>(xetTextureNames(xet));
    for (const m of model.meshes) for (const mat of m.materials) if (mat.texture) names.add(mat.texture);
    const got = new Map<string, TextureSource | undefined>();
    await Promise.all([...names].map(async (n) => {
      try { got.set(n.toUpperCase(), await loadTexture(n)); } catch { got.set(n.toUpperCase(), undefined); }
      if (!got.get(n.toUpperCase())) this.missing.add(n);
    }));
    const skinned = t.meshType === MeshType.X_SKIN_MESH;
    const g = this.r.upload(model, (n) => got.get(n.toUpperCase()));
    const asset: XMeshAsset = { model, g, skinned, xet, order: skinned ? skinMeshDrawOrder(model) : undefined };
    this.assets.set(key, asset);
    return asset;
  }

  /** Load every templet's resources the engine can create (the resolver must see them synchronously). */
  async preload(ts: Iterable<XMeshTemplet>, loadModel: XMeshModelLoader, loadTexture: XMeshTextureLoader, loadXet: XMeshXetLoader): Promise<void> {
    await Promise.all([...ts].map((t) => this.load(t, loadModel, loadTexture, loadXet)));
  }

  /** XMeshResolver for XMeshEngine: the animation sets of an opened mesh. */
  resolver = (t: XMeshTemplet) => {
    const a = this.assets.get(xmeshKey(t));
    return a ? { clips: a.model.clips } : undefined;
  };

  prune(live: Set<XMeshInstance>): void {
    for (const [i, g] of this.pools) if (!live.has(i)) { this.r.destroy(g); this.pools.delete(i); }
  }

  /** Render parameter of an instance (CXMeshInstance::OnFrameMove skin param / OnFrameRender_Draw). */
  renderParam(inst: XMeshInstance, dist: number): RenderParam {
    const t = inst.data;
    return {
      ...defaultRenderParam(),
      renderType: xmeshRenderType(t.renderType),
      lightPos: inst.lightPos,
      outlineWidth: inst.outLineWide !== 0 ? dist / inst.outLineWide : 1,
      outlineColor: [...inst.outLineColor],
      color: [...inst.color],
      alphaBlend: true, alphaTest: t.alphaTest,
      zEnable: t.zEnable, zWrite: t.zWriteEnable, cullMode: CULL[t.cullMode] ?? "ccw",
      srcBlend: t.srcBlend, destBlend: t.destBlend,
      texOffset0: [inst.tex0UV[0], inst.tex0UV[1]],
    };
  }

  /** Draw entries of the live instances (one alpha entry per visible instance). */
  entries(pass: GPURenderPassEncoder, engine: XMeshEngine, cam: WorldCamera, count: { instances: number }): DrawEntry[] {
    this.prune(new Set(engine.instances));
    const out: DrawEntry[] = [];
    for (const inst of engine.instances) {
      if (!inst.visible) continue;
      const asset = this.assets.get(xmeshKey(inst.templet));
      if (!asset) continue;
      const p = inst.drawPosition();
      const dist = Math.hypot(p[0] - cam.eye[0], p[1] - cam.eye[1], p[2] - cam.eye[2]);
      out.push({
        layer: inst.layer, forceLayer: inst.data.forceLayer, alpha: true, hint: [asset.skinned ? 2 : 1, inst.data.renderType, 0], dist,
        draw: () => { count.instances++; return this.draw(pass, inst, asset, cam, dist); },
      });
    }
    return out;
  }

  draw(pass: GPURenderPassEncoder, inst: XMeshInstance, asset: XMeshAsset, cam: WorldCamera, dist: number): number {
    let g = this.pools.get(inst);
    if (!g) this.pools.set(inst, (g = this.r.instance(asset.g)));
    g.param = this.renderParam(inst, dist);
    this.r.prepare(g);
    // SetUseDXMatrix replaces a skin mesh's root matrix (X_MESH instances ignore it)
    const matrix = inst.skin && inst.dxMatrix ? inst.dxMatrix : billboardMatrix(inst.data.billboardType as BillboardType, inst.scaleRotate(), inst.drawPosition(), cam.view);
    const skin = inst.skin;
    const clip = skin?.clip;
    const ticks = clip ? clipTicks(clip, skin!.currTime) : 0;
    // _SetNowTexture: the skin anim's animation name and time; X_MESH: m_pAniData at m_fAniTime
    if (asset.xet.aniXet || asset.xet.texChange) {
      const name = clip?.name ?? "";
      const time = skin ? skin.currTime : inst.aniTime;
      const gg = g;
      gg.stage0 = (org) => resolveStage0Texture(org, asset.xet, name, time, (x) => gg.textureFor(x) !== undefined);
    }
    this.r.pose(g, combine(asset.model, sampleLocal(asset.model, clip, ticks), matrix));
    for (let k = 0; k < inst.drawCount; k++) this.r.draw(pass, g, cam.viewProj, asset.order);
    return 1;
  }

  /**
   * GetCloneFrame( name )->combineMatrix of a skin mesh instance at its current animation time
   * (root = the DX matrix or the BT_NONE matrix: bones do not follow the camera billboard).
   */
  frameMatrix(inst: XMeshInstance, name: string): Mat4 | undefined {
    const asset = this.assets.get(xmeshKey(inst.templet));
    if (!asset || !inst.skin) return undefined;
    const i = asset.model.frames.findIndex((f) => f.name === name);
    if (i < 0) return undefined;
    const clip = inst.skin.clip;
    const root = inst.dxMatrix ?? billboardMatrix(BillboardType.BT_NONE, inst.scaleRotate(), inst.drawPosition(), identity(new Float32Array(16)));
    const world = combine(asset.model, sampleLocal(asset.model, clip, clip ? clipTicks(clip, inst.skin.currTime) : 0), root);
    return world.slice(i * 16, i * 16 + 16);
  }

  /**
   * The skin anim's attack data (CKTDGXSkinAnim::GetAttackDataList: the mesh's ATTACK_SPHERE /
   * ATTACK_LINE frames) at the current animation time, in world space; [] for a static mesh.
   */
  attackBoxes(inst: XMeshInstance): CollisionData[] {
    const asset = this.assets.get(xmeshKey(inst.templet));
    if (!asset || !inst.skin) return [];
    let tpl = this.attackTemplates.get(asset.model);
    if (!tpl) { tpl = modelCollisionTemplates(asset.model).filter((t) => t.attack); this.attackTemplates.set(asset.model, tpl); }
    if (!tpl.length) return [];
    const clip = inst.skin.clip;
    const root = inst.dxMatrix ?? billboardMatrix(BillboardType.BT_NONE, inst.scaleRotate(), inst.drawPosition(), identity(new Float32Array(16)));
    const world = combine(asset.model, sampleLocal(asset.model, clip, clip ? clipTicks(clip, inst.skin.currTime) : 0), root);
    const set = new CollisionSet(tpl);
    set.update(world);
    return set.attack;
  }

  destroy(): void {
    for (const g of this.pools.values()) this.r.destroy(g);
    this.pools.clear();
    for (const a of this.assets.values()) if (a) this.r.destroy(a.g);
    this.assets.clear();
  }
}

// ---------------------------------------------------------------------------
// preview

export interface XMeshPreview {
  player: XMeshPlayerId;
  name: string;
  templet: XMeshTemplet;
  engine: XMeshEngine;
  drawer: XMeshDrawer;
  root?: XMeshInstance;
  starts: number;
  time: number;
  missing: string[];
  step(dt: number): void;
  restart(): void;
  destroy(): void;
}

/**
 * One templet created at the origin (CreateInstance(name, 0,0,0)) and created again `pause` seconds
 * after it died; LT_MANUAL / never-ending instances are restarted after `maxLife` seconds.
 */
export async function buildXMeshPreview(
  r: XRenderer, players: XMeshPlayers, player: XMeshPlayerId, name: string,
  loadModel: XMeshModelLoader, loadTexture: XMeshTextureLoader, loadXet: XMeshXetLoader,
  opt: { pause?: number; maxLife?: number; pos?: Vec3; rand?: Rand } = {},
): Promise<XMeshPreview | undefined> {
  const t = players.players[player]?.get(name);
  if (!t) return undefined;
  const drawer = new XMeshDrawer(r);
  await drawer.load(t, loadModel, loadTexture, loadXet);
  const engine = new XMeshEngine(players, drawer.resolver, opt.rand);
  const pause = opt.pause ?? 0.5, maxLife = opt.maxLife ?? 10;
  let wait = 0;
  const pv: XMeshPreview = {
    player, name, templet: t, engine, drawer, starts: 0, time: 0, missing: [...drawer.missing],
    restart() {
      engine.instances.length = 0;
      pv.root = engine.create(player, name, opt.pos ?? [0, 0, 0]);
      pv.starts++;
      pv.time = 0;
    },
    step(dt) {
      engine.step(dt);
      pv.time += dt;
      if (engine.instances.length === 0 || pv.time >= maxLife) {
        pv.root = undefined;
        wait += dt;
        if (wait >= pause) { wait = 0; pv.restart(); }
      }
    },
    destroy() { drawer.destroy(); },
  };
  pv.restart();
  return pv;
}

export function drawXMeshPreview(pass: GPURenderPassEncoder, pv: XMeshPreview, cam: WorldCamera): { drawn: number; instances: number } {
  const count = { instances: 0 };
  const drawn = drawSorted(pv.drawer.entries(pass, pv.engine, cam, count));
  return { drawn, instances: count.instances };
}
