/**
 * Debug wireframes in a world scene (the client's collision-box display: CKTDXCollision's
 * spheres / lines drawn as D3DPT_LINELIST over everything): line lists with a colour per vertex,
 * drawn as one alpha entry on top of the world sort (scene.extra).
 */
import type { Mat4, Vec3 } from "./math.ts";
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
@fragment fn fs(i: VOut) -> @location(0) vec4<f32> { return i.color; }
`;

const STRIDE = 16;

/** RGBA 0..1 */
export type LineColor = [number, number, number, number];

/** Builds a line list. */
export class LineBatch {
  private data: number[] = [];
  private colors: number[] = [];
  get vertexCount(): number { return this.data.length / 3; }
  clear(): void { this.data.length = 0; this.colors.length = 0; }
  line(a: Vec3, b: Vec3, c: LineColor): void {
    const packed = (Math.round(c[0] * 255) | (Math.round(c[1] * 255) << 8) | (Math.round(c[2] * 255) << 16) | (Math.round(c[3] * 255) << 24)) >>> 0;
    this.data.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    this.colors.push(packed, packed);
  }
  /** three great circles (XY, YZ, ZX) */
  sphere(c: Vec3, r: number, col: LineColor, seg = 20): void {
    for (let axis = 0; axis < 3; axis++) {
      let prev: Vec3 | undefined;
      for (let i = 0; i <= seg; i++) {
        const t = (i / seg) * Math.PI * 2, s = Math.sin(t) * r, k = Math.cos(t) * r;
        const p: Vec3 = axis === 0 ? [c[0] + k, c[1] + s, c[2]] : axis === 1 ? [c[0], c[1] + k, c[2] + s] : [c[0] + s, c[1], c[2] + k];
        if (prev) this.line(prev, p, col);
        prev = p;
      }
    }
  }
  /** a capsule outline for a line box: the segment, its end spheres and four side lines */
  capsule(a: Vec3, b: Vec3, r: number, col: LineColor): void {
    this.sphere(a, r, col, 12);
    this.sphere(b, r, col, 12);
    for (const [dx, dy] of [[0, r], [0, -r], [r, 0], [-r, 0]] as const) this.line([a[0] + dx, a[1] + dy, a[2]], [b[0] + dx, b[1] + dy, b[2]], col);
    this.line(a, b, col);
  }
  /** interleaved vertices: float32x3 position, unorm8x4 colour */
  vertices(): ArrayBuffer {
    const n = this.vertexCount, buf = new ArrayBuffer(n * STRIDE);
    const f = new Float32Array(buf), u = new Uint32Array(buf);
    for (let i = 0; i < n; i++) {
      f[i * 4] = this.data[i * 3]!; f[i * 4 + 1] = this.data[i * 3 + 1]!; f[i * 4 + 2] = this.data[i * 3 + 2]!;
      u[i * 4 + 3] = this.colors[i]!;
    }
    return buf;
  }
}

export class LineRenderer {
  private readonly pipeline: GPURenderPipeline;
  private readonly uniform: GPUBuffer;
  private readonly bind: GPUBindGroup;
  private vb?: GPUBuffer;
  private count = 0;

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
        targets: [{ format, blend: { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } } }],
      },
      primitive: { topology: "line-list" },
      depthStencil: { format: depthFormat, depthWriteEnabled: false, depthCompare: "always" },
      multisample: { count: sampleCount },
    });
    this.uniform = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.bind = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: this.uniform } }] });
  }

  /** upload this frame's lines and camera */
  prepare(batch: LineBatch, viewProj: Mat4): void {
    this.device.queue.writeBuffer(this.uniform, 0, viewProj as Float32Array<ArrayBuffer>);
    this.count = batch.vertexCount;
    if (!this.count) return;
    const v = batch.vertices();
    if (!this.vb || this.vb.size < v.byteLength) {
      this.vb?.destroy();
      this.vb = this.device.createBuffer({ size: Math.max(v.byteLength * 2, 1 << 14), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    this.device.queue.writeBuffer(this.vb, 0, v);
  }

  draw(pass: GPURenderPassEncoder): number {
    if (!this.vb || !this.count) return 0;
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bind);
    pass.setVertexBuffer(0, this.vb);
    pass.draw(this.count);
    return 1;
  }

  destroy(): void { this.vb?.destroy(); this.uniform.destroy(); }
}

/**
 * Draw `fill(batch)`'s lines with the scene (last of the alpha sort: layer 1000) while
 * `enabled()` holds.
 */
export function attachDebugLines(scene: WorldScene, device: GPUDevice, format: GPUTextureFormat, depthFormat: GPUTextureFormat, sampleCount: number, fill: (b: LineBatch) => void, enabled: () => boolean = () => true): LineRenderer {
  const lr = new LineRenderer(device, format, depthFormat, sampleCount);
  const batch = new LineBatch();
  (scene.extra ??= []).push((pass: GPURenderPassEncoder, cam: WorldCamera): DrawEntry[] => {
    if (!enabled()) return [];
    batch.clear();
    fill(batch);
    lr.prepare(batch, cam.viewProj);
    return [{ layer: 1000, forceLayer: false, alpha: true, hint: [0, 0, 0], dist: 0, draw: () => lr.draw(pass) }];
  });
  const destroy = scene.destroy.bind(scene);
  scene.destroy = () => { lr.destroy(); destroy(); };
  return lr;
}
