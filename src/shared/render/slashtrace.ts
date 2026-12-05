/**
 * CKTDGSlashTrace::OnFrameRender_Draw: each trace's ring as one D3DPT_TRIANGLESTRIP in world
 * space (ResetWorldTransform), drawn m_DrawCount times, with no texture
 * (SetTexture( 0, NULL ): D3DTA_TEXTURE reads opaque white) and the RSI state
 * akRSICKTDGSlashTrace over the manager's base states:
 *   colour   = texture x diffuse                       (COLOROP MODULATE) = the vertex colour
 *   alpha    = texture.a + diffuse.a - 0.5             (ALPHAOP ADDSIGNED) = vertex alpha + 0.5
 *   blending = src x alpha + dst x DESTALPHA           (SRCBLEND SRCALPHA, DESTBLEND DESTALPHA:
 *              the X8R8G8B8 back buffer reads 1, so it is additive)
 *   z test on (LESSEQUAL), no z write, no culling.
 * So the newest edge (alpha 0.8) adds its full colour, the gradated inner edge (0.08) 58 %, and
 * faded vertices still 50 % until the whole trace is invisible; the tip trace, drawn three times,
 * saturates towards white. Layer XL_EFFECT_0 (14) in the alpha sort.
 */
import type { SlashTrace } from "../engine/slashtrace.ts";
import type { Mat4 } from "./math.ts";
import type { DrawEntry, WorldCamera, WorldScene } from "./world.ts";

const WGSL = /* wgsl */ `
struct U { viewProj: mat4x4<f32> };
@group(0) @binding(0) var<uniform> u: U;
struct VOut { @builtin(position) pos: vec4<f32>, @location(0) color: vec4<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) c: vec4<f32>) -> VOut {
  var o: VOut;
  o.pos = u.viewProj * vec4<f32>(p, 1.0);
  o.color = c;
  return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4<f32> {
  return vec4<f32>(i.color.rgb, clamp(i.color.a + 0.5, 0.0, 1.0));
}
`;

const STRIDE = 16;

export class SlashTraceRenderer {
  private readonly pipeline: GPURenderPipeline;
  private readonly uniform: GPUBuffer;
  private readonly bind: GPUBindGroup;
  private vb?: GPUBuffer;
  private draws: { first: number; count: number; times: number }[] = [];

  constructor(readonly device: GPUDevice, format: GPUTextureFormat, depthFormat: GPUTextureFormat = "depth24plus", sampleCount = 1) {
    const module = device.createShaderModule({ code: WGSL });
    const layout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } }] });
    this.pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: {
        module, entryPoint: "vs",
        buffers: [{ arrayStride: STRIDE, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "unorm8x4" }] }],
      },
      fragment: {
        module, entryPoint: "fs",
        targets: [{ format, blend: { color: { srcFactor: "src-alpha", dstFactor: "one" }, alpha: { srcFactor: "src-alpha", dstFactor: "one" } } }],
      },
      primitive: { topology: "triangle-strip", cullMode: "none" },
      depthStencil: { format: depthFormat, depthWriteEnabled: false, depthCompare: "less-equal" },
      multisample: { count: sampleCount },
    });
    this.uniform = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.bind = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: this.uniform } }] });
  }

  /** upload this frame's strips and camera; returns the number of traces */
  prepare(traces: readonly SlashTrace[], viewProj: Mat4): number {
    this.device.queue.writeBuffer(this.uniform, 0, viewProj as Float32Array<ArrayBuffer>);
    this.draws = [];
    const live = traces.filter((t) => t.drawable);
    const total = live.reduce((n, t) => n + t.vertexNum, 0);
    if (!total) return 0;
    const buf = new ArrayBuffer(total * STRIDE);
    let first = 0;
    for (const t of live) {
      t.stripVertices(buf, first * STRIDE);
      this.draws.push({ first, count: t.vertexNum, times: Math.max(1, t.drawCount) });
      first += t.vertexNum;
    }
    if (!this.vb || this.vb.size < buf.byteLength) {
      this.vb?.destroy();
      this.vb = this.device.createBuffer({ size: Math.max(buf.byteLength * 2, 1 << 15), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    this.device.queue.writeBuffer(this.vb, 0, buf);
    return live.length;
  }

  /** draw trace `i` of the last prepare (all of them when undefined) */
  draw(pass: GPURenderPassEncoder, i?: number): number {
    if (!this.vb || !this.draws.length) return 0;
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bind);
    pass.setVertexBuffer(0, this.vb);
    const list = i === undefined ? this.draws : [this.draws[i]!];
    for (const d of list) for (let k = 0; k < d.times; k++) pass.draw(d.count, 1, d.first);
    return list.length;
  }

  destroy(): void { this.vb?.destroy(); this.uniform.destroy(); }
}

/** draw `traces()` with the scene: one alpha entry per trace on its layer (XL_EFFECT_0) */
export function attachSlashTraces(scene: WorldScene, device: GPUDevice, format: GPUTextureFormat, depthFormat: GPUTextureFormat, sampleCount: number,
  traces: () => readonly SlashTrace[]): SlashTraceRenderer {
  const sr = new SlashTraceRenderer(device, format, depthFormat, sampleCount);
  (scene.extra ??= []).push((pass: GPURenderPassEncoder, cam: WorldCamera): DrawEntry[] => {
    const live = traces().filter((t) => t.drawable);
    if (!sr.prepare(live, cam.viewProj)) return [];
    return live.map((t, i) => {
      const p = t.positions;
      const k = t.start * 3;
      return {
        layer: t.layer, forceLayer: false, alpha: true, hint: [0, 0, 0] as [number, number, number],
        dist: Math.hypot(p[k]! - cam.eye[0], p[k + 1]! - cam.eye[1], p[k + 2]! - cam.eye[2]),
        draw: () => sr.draw(pass, i),
      };
    });
  });
  const destroy = scene.destroy.bind(scene);
  scene.destroy = () => { sr.destroy(); destroy(); };
  return sr;
}
