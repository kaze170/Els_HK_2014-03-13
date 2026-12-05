/**
 * WebGPU drawing of PT_3D_PLANE particle sequences (CParticleEventSequence::OnFrameRender_Draw ->
 * OnFrameRender_VERTEX_PARTICLE, DVB_TYPE_XYZ_DIFFUSE_TEX1 triangle lists).
 *
 * Render state = CKTDGManager defaults + s_akStates + the sequence's pushes:
 *   lighting off; alpha blend on with SRCBLEND / DESTBLEND of the sequence; z write off;
 *   z test only when ZENABLE (LESSEQUAL); cull none; stage 0 colour and alpha = texture * diffuse;
 *   alpha test enabled with D3DCMP_ALWAYS (no effect); linear filtering, wrap addressing; no fog.
 * The back buffer is D3DFMT_X8R8G8B8 (DXUT windowed), so D3DBLEND_DESTALPHA reads 1 and
 * D3DBLEND_INVDESTALPHA reads 0: the default SRCALPHA / DESTALPHA pair is additive.
 * Each batch is drawn m_DrawCount times (DrawPrimitive repeated).
 */
import type { Mat4, Vec3 } from "./math.ts";
import { meshParticleMatrix, PARTICLE_VERTEX_STRIDE, type ParticleBatch, type SequenceInstance } from "../engine/particlesim.ts";
import { RENDER_TYPES } from "../engine/world.ts";
import { ParticleType, type ParticleSequence } from "../formats/particle.ts";
import { resolveStage0Texture, xetTextureNames, type XetBinding, type XetFile } from "../formats/xet.ts";
import { defaultRenderParam, type CullMode, type GpuModel, type RenderParam, type RenderType, type TextureSource, type XRenderer } from "./gpu.ts";
import { clipTicks, combine, sampleLocal, skinMeshDrawOrder, type Clip, type Model } from "./model.ts";

const WGSL = /* wgsl */ `
struct U { viewProj: mat4x4<f32> };
@group(0) @binding(0) var<uniform> u: U;
@group(1) @binding(0) var tex: texture_2d<f32>;
@group(1) @binding(1) var samp: sampler;
struct VOut { @builtin(position) pos: vec4<f32>, @location(0) color: vec4<f32>, @location(1) uv: vec2<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) c: vec4<f32>, @location(2) uv: vec2<f32>) -> VOut {
  var o: VOut;
  // the row-major D3D matrix read as column-major: M * v == v_row * D3D
  o.pos = u.viewProj * vec4<f32>(p, 1.0);
  o.color = c;
  o.uv = uv;
  return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4<f32> {
  return textureSample(tex, samp, i.uv) * i.color;
}
`;

/** D3DBLEND -> WebGPU factor on an X8R8G8B8 target (destination alpha is 1). */
export const PARTICLE_BLEND: Record<number, GPUBlendFactor> = {
  1: "zero", 2: "one", 3: "src", 4: "one-minus-src", 5: "src-alpha", 6: "one-minus-src-alpha",
  7: "one", 8: "zero", 9: "dst", 10: "one-minus-dst", 11: "src-alpha-saturated",
};

/** A prepared draw: one sequence's batches with their vertex buffer offsets. */
export interface ParticleDraw {
  seq: SequenceInstance;
  batches: { batch: ParticleBatch; offset: number; texture?: GPUTexture }[];
}

/** A prepared quad group with its own blend (ParticleRenderer.prepareQuads). */
export interface QuadDraw {
  srcBlend: number;
  destBlend: number;
  batches: ParticleDraw["batches"];
}

export class ParticleRenderer {
  private readonly module: GPUShaderModule;
  private readonly layout0: GPUBindGroupLayout;
  private readonly layout1: GPUBindGroupLayout;
  private readonly pipelineLayout: GPUPipelineLayout;
  private readonly sampler: GPUSampler;
  private readonly uniform: GPUBuffer;
  private readonly bind0: GPUBindGroup;
  private readonly pipelines = new Map<string, GPURenderPipeline>();
  private readonly texBinds = new WeakMap<GPUTexture, GPUBindGroup>();
  private vb?: GPUBuffer;

  constructor(readonly device: GPUDevice, readonly format: GPUTextureFormat, readonly depthFormat: GPUTextureFormat = "depth24plus", readonly sampleCount = 1) {
    this.module = device.createShaderModule({ code: WGSL });
    this.layout0 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } }] });
    this.layout1 = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    this.pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout0, this.layout1] });
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
    this.uniform = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.bind0 = device.createBindGroup({ layout: this.layout0, entries: [{ binding: 0, resource: { buffer: this.uniform } }] });
  }

  private pipeline(src: number, dst: number, zEnable: boolean): GPURenderPipeline {
    const s = PARTICLE_BLEND[src] ?? "src-alpha", d = PARTICLE_BLEND[dst] ?? "one";
    const key = `${s}|${d}|${zEnable}`;
    let p = this.pipelines.get(key);
    if (p) return p;
    p = this.device.createRenderPipeline({
      layout: this.pipelineLayout,
      vertex: {
        module: this.module, entryPoint: "vs",
        buffers: [{
          arrayStride: PARTICLE_VERTEX_STRIDE,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x3" },
            { shaderLocation: 1, offset: 12, format: "unorm8x4" },
            { shaderLocation: 2, offset: 16, format: "float32x2" },
          ],
        }],
      },
      fragment: {
        module: this.module, entryPoint: "fs",
        targets: [{ format: this.format, blend: { color: { srcFactor: s, dstFactor: d }, alpha: { srcFactor: s, dstFactor: d } } }],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: this.depthFormat, depthWriteEnabled: false, depthCompare: zEnable ? "less-equal" : "always" },
      multisample: { count: this.sampleCount },
    });
    this.pipelines.set(key, p);
    return p;
  }

  private bindTexture(t: GPUTexture): GPUBindGroup {
    let b = this.texBinds.get(t);
    if (!b) {
      b = this.device.createBindGroup({ layout: this.layout1, entries: [{ binding: 0, resource: t.createView() }, { binding: 1, resource: this.sampler }] });
      this.texBinds.set(t, b);
    }
    return b;
  }

  /**
   * Upload this frame's vertices (call before encoding the pass) and the view-projection.
   * `texture` resolves a batch texture name; an unresolved texture draws with no texture bound,
   * i.e. like the C++ when SetDeviceTexture is skipped for NULL: we skip the batch instead.
   */
  prepare(items: { seq: SequenceInstance; batches: ParticleBatch[] }[], viewProj: Mat4, texture: (name: string) => GPUTexture | undefined): ParticleDraw[] {
    const up = this.upload(items.map((it) => it.batches), viewProj, texture);
    return items.map((it, i) => ({ seq: it.seq, batches: up[i]! }));
  }

  /**
   * prepare() for quads that are not a sequence's (the dialogs, render/ui.ts): each group carries
   * its own SRCBLEND / DESTBLEND; z test off.
   */
  prepareQuads(groups: { srcBlend: number; destBlend: number; batches: ParticleBatch[] }[], viewProj: Mat4, texture: (name: string) => GPUTexture | undefined): QuadDraw[] {
    const up = this.upload(groups.map((g) => g.batches), viewProj, texture);
    return groups.map((g, i) => ({ srcBlend: g.srcBlend, destBlend: g.destBlend, batches: up[i]! }));
  }

  private upload(groups: ParticleBatch[][], viewProj: Mat4, texture: (name: string) => GPUTexture | undefined): ParticleDraw["batches"][] {
    this.device.queue.writeBuffer(this.uniform, 0, viewProj as Float32Array<ArrayBuffer>);
    let size = 0;
    for (const g of groups) for (const b of g) size += b.vertices.byteLength;
    if (size === 0) return groups.map(() => []);
    if (!this.vb || this.vb.size < size) {
      this.vb?.destroy();
      this.vb = this.device.createBuffer({ size: Math.max(size, 1 << 16) * 2, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    const all = new Uint8Array(size);
    let off = 0;
    const out: ParticleDraw["batches"][] = [];
    for (const g of groups) {
      const d: ParticleDraw["batches"] = [];
      for (const b of g) {
        all.set(new Uint8Array(b.vertices), off);
        d.push({ batch: b, offset: off, texture: texture(b.texture) });
        off += b.vertices.byteLength;
      }
      out.push(d);
    }
    this.device.queue.writeBuffer(this.vb, 0, all);
    return out;
  }

  /** Draw one prepared sequence. Returns the number of DrawPrimitive calls. */
  draw(pass: GPURenderPassEncoder, d: ParticleDraw): number {
    const t = d.seq.templet;
    return this.drawBatches(pass, d.batches, t.srcBlend, t.destBlend, t.zEnable);
  }

  /** Draw one prepared quad group (prepareQuads). */
  drawQuads(pass: GPURenderPassEncoder, d: QuadDraw): number {
    return this.drawBatches(pass, d.batches, d.srcBlend, d.destBlend, false);
  }

  private drawBatches(pass: GPURenderPassEncoder, batches: ParticleDraw["batches"], src: number, dst: number, z: boolean): number {
    if (!this.vb || !batches.length) return 0;
    pass.setPipeline(this.pipeline(src, dst, z));
    pass.setBindGroup(0, this.bind0);
    let n = 0;
    for (const b of batches) {
      if (!b.texture) continue;
      pass.setBindGroup(1, this.bindTexture(b.texture));
      pass.setVertexBuffer(0, this.vb, b.offset, b.batch.vertices.byteLength);
      for (let k = 0; k < b.batch.drawCount; k++) { pass.draw(b.batch.count * 6); n++; }
    }
    return n;
  }

  destroy(): void {
    this.vb?.destroy();
    this.uniform.destroy();
  }
}

// ---------------------------------------------------------------------------
// PT_MESH / PT_SKINMESH (OnFrameRenderMesh_Draw / OnFrameRenderSkinMesh_Draw)

/** Resources a mesh-particle clone opens (OpenMesh / OpenSkinMesh). */
export interface ParticleMeshAsset {
  model: Model;
  g: GpuModel;
  /** skin-mesh draw order (frame tree) or every mesh */
  order?: number[];
  skinned: boolean;
  xet: XetBinding;
  /** PT_SKINMESH: ChangeAnim(0), XAP_LOOP */
  clip?: Clip;
}

export type ParticleModelLoader = (name: string) => Promise<Model | undefined>;
export type ParticleTextureLoader = (name: string) => Promise<TextureSource | undefined> | TextureSource | undefined;
export type ParticleXetLoader = (name: string) => Promise<XetFile | undefined>;

const RENDER_TYPE_SUPPORTED: RenderType[] = ["REAL_COLOR", "CARTOON_BLACK_EDGE", "CARTOON_COLOR_EDGE", "CARTOON", "ADD_CARTOON_BLACK_EDGE", "ADD_CARTOON_COLOR_EDGE", "ADD_CARTOON", "BLACK_EDGE", "COLOR_EDGE"];
const PARTICLE_CULL: Record<number, CullMode> = { 1: "none", 2: "cw", 3: "ccw" };

/** Key of the resources a templet opens. */
export function particleMeshKey(t: ParticleSequence): string {
  return [t.particleType, t.meshName, t.changeTexXET, t.multiTexXET, t.aniXET].join("|").toUpperCase();
}

export class ParticleMeshDrawer {
  readonly assets = new Map<string, Promise<ParticleMeshAsset | undefined>>();
  readonly missing = new Set<string>();
  private readonly pools = new Map<SequenceInstance, GpuModel[]>();

  constructor(readonly r: XRenderer) {}

  /** OpenMesh / OpenSkinMesh for a templet (cached by resource names). */
  load(t: ParticleSequence, loadModel: ParticleModelLoader, loadTexture: ParticleTextureLoader, loadXet: ParticleXetLoader): Promise<ParticleMeshAsset | undefined> {
    const key = particleMeshKey(t);
    let p = this.assets.get(key);
    if (!p) {
      p = (async () => {
        if (!t.meshName) return undefined;
        let model: Model | undefined;
        try { model = await loadModel(t.meshName); } catch { model = undefined; }
        if (!model) { this.missing.add(t.meshName); return undefined; }
        const [aniXet, texChange] = await Promise.all([t.aniXET ? loadXet(t.aniXET) : undefined, t.changeTexXET ? loadXet(t.changeTexXET) : undefined]);
        const xet: XetBinding = { aniXet, texChange };
        const names = new Set<string>(xetTextureNames(xet));
        for (const m of model.meshes) for (const mat of m.materials) if (mat.texture) names.add(mat.texture);
        const got = new Map<string, TextureSource | undefined>();
        await Promise.all([...names].map(async (n) => { try { got.set(n.toUpperCase(), await loadTexture(n)); } catch { got.set(n.toUpperCase(), undefined); } }));
        const skinned = t.particleType === ParticleType.PT_SKINMESH;
        const g = this.r.upload(model, (n) => got.get(n.toUpperCase()));
        return { model, g, skinned, xet, order: skinned ? skinMeshDrawOrder(model) : undefined, clip: skinned ? model.clips[0] : undefined };
      })();
      this.assets.set(key, p);
    }
    return p;
  }

  /** Drop the instance pools of sequences that are gone. */
  prune(live: Set<SequenceInstance>): void {
    for (const [s, pool] of this.pools) {
      if (live.has(s)) continue;
      for (const g of pool) this.r.destroy(g);
      this.pools.delete(s);
    }
  }

  /**
   * Draw one PT_MESH / PT_SKINMESH sequence: per particle a RenderParam
   * (renderType = MESHRENDERTYPE, lightPos = the templet's LIGHTPOS roll, colour = particle colour,
   * outline width from the camera distance for the cartoon edge types, alpha blend on with the
   * sequence blend modes, z / z-write / cull from the templet, stage-0 UV offset = TEX0UV) and the
   * mesh drawn DRAWCOUNT times. Returns the number of particles drawn.
   */
  draw(pass: GPURenderPassEncoder, s: SequenceInstance, asset: ParticleMeshAsset, cam: { view: Mat4; viewProj: Mat4; eye: Vec3 }): number {
    if (s.latency > 0 || !s.particles.length) return 0;
    const t = s.templet;
    let pool = this.pools.get(s);
    if (!pool) this.pools.set(s, (pool = []));
    let n = 0;
    for (const p of s.particles) {
      let matrix: Mat4 | undefined;
      let animTime = 0;
      if (asset.skinned) {
        // the particle's skin anim was moved in CParticle::OnFrameMove; a particle created this frame
        // has no animation pose yet
        if (!p.skinMatrix) continue;
        matrix = p.skinMatrix;
        animTime = p.skinTime;
      } else {
        matrix = meshParticleMatrix(s, p, cam.view);
      }
      const g = pool[n] ?? (pool[n] = this.r.instance(asset.g));
      n++;
      const name = RENDER_TYPES[t.meshRenderType] ?? "REAL_COLOR";
      const renderType = (RENDER_TYPE_SUPPORTED as string[]).includes(name) ? (name as RenderType) : "REAL_COLOR";
      let outlineWidth = 0;
      if (renderType === "CARTOON_BLACK_EDGE" || renderType === "CARTOON_COLOR_EDGE") {
        const d = Math.hypot(matrix[12]! - cam.eye[0], matrix[13]! - cam.eye[1], matrix[14]! - cam.eye[2]);
        outlineWidth = d > 700 ? d / 1000 : d / 700;
      }
      const param: RenderParam = {
        ...defaultRenderParam(),
        renderType, lightPos: s.rolls.lightPos, outlineWidth, color: [...p.color],
        cullMode: PARTICLE_CULL[t.cullMode] ?? "ccw", alphaBlend: true, alphaTest: t.alphaTest,
        zEnable: t.zEnable, zWrite: t.zWriteEnable, srcBlend: t.srcBlend, destBlend: t.destBlend,
        texOffset0: [p.uv[0][0], p.uv[0][1]],
      };
      g.param = param;
      this.r.prepare(g);
      let ticks = 0;
      if (asset.clip) ticks = clipTicks(asset.clip, animTime);
      // _SetNowTexture: mesh = m_pAniData (ANIXET / ANINAME) at the particle's event timer;
      // skin mesh = the skin anim's current animation and its time
      const animName = asset.skinned ? asset.clip?.name ?? "" : t.aniName;
      const time = asset.skinned ? (asset.clip ? ticks / asset.clip.ticksPerSecond : 0) : p.eventTimer;
      if (asset.xet.aniXet || asset.xet.texChange) {
        g.stage0 = (org) => resolveStage0Texture(org, asset.xet, animName, time, (x) => g.textureFor(x) !== undefined);
      }
      const world = combine(asset.model, sampleLocal(asset.model, asset.clip, ticks), matrix);
      this.r.pose(g, world);
      for (let k = 0; k < s.drawCount; k++) this.r.draw(pass, g, cam.viewProj, asset.order);
    }
    return n;
  }

  destroy(): void {
    for (const pool of this.pools.values()) for (const g of pool) this.r.destroy(g);
    this.pools.clear();
    for (const p of this.assets.values()) void p.then((a) => a && this.r.destroy(a.g));
  }
}
