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
import type { Mat4 } from "./math.ts";
import { PARTICLE_VERTEX_STRIDE, type ParticleBatch, type SequenceInstance } from "../engine/particlesim.ts";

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
    this.device.queue.writeBuffer(this.uniform, 0, viewProj as Float32Array<ArrayBuffer>);
    let size = 0;
    for (const it of items) for (const b of it.batches) size += b.vertices.byteLength;
    if (size === 0) return items.map((it) => ({ seq: it.seq, batches: [] }));
    if (!this.vb || this.vb.size < size) {
      this.vb?.destroy();
      this.vb = this.device.createBuffer({ size: Math.max(size, 1 << 16) * 2, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    const all = new Uint8Array(size);
    let off = 0;
    const out: ParticleDraw[] = [];
    for (const it of items) {
      const d: ParticleDraw = { seq: it.seq, batches: [] };
      for (const b of it.batches) {
        all.set(new Uint8Array(b.vertices), off);
        d.batches.push({ batch: b, offset: off, texture: texture(b.texture) });
        off += b.vertices.byteLength;
      }
      out.push(d);
    }
    this.device.queue.writeBuffer(this.vb, 0, all);
    return out;
  }

  /** Draw one prepared sequence. Returns the number of DrawPrimitive calls. */
  draw(pass: GPURenderPassEncoder, d: ParticleDraw): number {
    if (!this.vb || !d.batches.length) return 0;
    const t = d.seq.templet;
    pass.setPipeline(this.pipeline(t.srcBlend, t.destBlend, t.zEnable));
    pass.setBindGroup(0, this.bind0);
    let n = 0;
    for (const b of d.batches) {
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
