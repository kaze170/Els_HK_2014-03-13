/**
 * Minimal software rasteriser for models (reference / snapshot path; the game uses WebGPU).
 * Perspective-correct UVs, z-buffer, alpha test at 0.5, one directional light + ambient,
 * no culling (the client renders most character parts two-sided).
 */
import { lookAtLH, mul, perspectiveFovLH, transformPoint, type Vec3 } from "./math.ts";
import { combine, deform, sampleLocal, clipTicks, skinMeshDrawOrder, type Model } from "./model.ts";

export interface RasterTexture { width: number; height: number; data: Uint8Array }

export interface RasterOptions {
  width: number;
  height: number;
  clip?: number;
  seconds?: number;
  /** Camera yaw around +Y in radians (0 looks from -Z toward +Z, the D3D "front"). */
  yaw?: number;
  pitch?: number;
  textures?: (name: string) => RasterTexture | undefined;
  background?: [number, number, number, number];
  /** Mesh indices to draw, in order (default: skin-mesh draw list). */
  draw?: number[];
}

export function rasterize(model: Model, o: RasterOptions): Uint8Array {
  const W = o.width, H = o.height;
  const color = new Uint8Array(W * H * 4);
  const bg = o.background ?? [40, 44, 52, 255];
  for (let i = 0; i < W * H; i++) color.set(bg, i * 4);
  const depth = new Float32Array(W * H).fill(Infinity);

  const clip = o.clip !== undefined ? model.clips[o.clip] : model.clips[0];
  const local = sampleLocal(model, clip, clip ? clipTicks(clip, o.seconds ?? 0) : 0);
  const world = combine(model, local);
  const meshes = (o.draw ?? skinMeshDrawOrder(model)).map((i) => model.meshes[i]!).map((m) => ({ m, ...deform(m, world) }));

  // fit camera to the deformed geometry
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const { positions } of meshes) for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k]!, positions[i + k]!); hi[k] = Math.max(hi[k]!, positions[i + k]!);
  }
  if (!isFinite(lo[0])) return color;
  const c: Vec3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const r = Math.max(1e-3, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2);
  const fov = Math.PI / 4, yaw = o.yaw ?? 0, pitch = o.pitch ?? 0.15;
  const dist = r / Math.sin(fov / 2) * 1.05;
  const eye: Vec3 = [c[0] - Math.sin(yaw) * Math.cos(pitch) * dist, c[1] + Math.sin(pitch) * dist, c[2] - Math.cos(yaw) * Math.cos(pitch) * dist];
  const view = lookAtLH(new Float32Array(16), eye, c, [0, 1, 0]);
  const proj = perspectiveFovLH(new Float32Array(16), fov, W / H, dist * 0.05, dist * 4);
  const vp = mul(new Float32Array(16), view, proj);
  const light: Vec3 = [-0.4, 0.8, -0.45];
  const ll = Math.hypot(...light);

  for (const { m, positions, normals } of meshes) {
    const n = m.vertexCount;
    const sx = new Float32Array(n), sy = new Float32Array(n), sz = new Float32Array(n), iw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = transformPoint(vp, positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!);
      const w = p[3] > 1e-6 ? p[3] : 1e-6;
      sx[i] = (p[0] / w * 0.5 + 0.5) * W; sy[i] = (0.5 - p[1] / w * 0.5) * H; sz[i] = p[2] / w; iw[i] = 1 / w;
    }
    const shade = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const nl = Math.hypot(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!) || 1;
      const d = (normals[i * 3]! * light[0] + normals[i * 3 + 1]! * light[1] + normals[i * 3 + 2]! * light[2]) / (nl * ll);
      shade[i] = 0.55 + 0.45 * Math.abs(d);
    }
    for (const g of m.groups) {
      const mat = m.materials[g.material] ?? m.materials[0]!;
      const tex = mat?.texture ? o.textures?.(mat.texture) : undefined;
      const dif = mat?.diffuse ?? [1, 1, 1, 1];
      for (let t = g.start; t < g.start + g.count; t += 3) {
        const a = m.indices[t]!, b = m.indices[t + 1]!, cc = m.indices[t + 2]!;
        if (sz[a]! < 0 || sz[b]! < 0 || sz[cc]! < 0) continue;
        const minX = Math.max(0, Math.floor(Math.min(sx[a]!, sx[b]!, sx[cc]!))), maxX = Math.min(W - 1, Math.ceil(Math.max(sx[a]!, sx[b]!, sx[cc]!)));
        const minY = Math.max(0, Math.floor(Math.min(sy[a]!, sy[b]!, sy[cc]!))), maxY = Math.min(H - 1, Math.ceil(Math.max(sy[a]!, sy[b]!, sy[cc]!)));
        const area = (sx[b]! - sx[a]!) * (sy[cc]! - sy[a]!) - (sx[cc]! - sx[a]!) * (sy[b]! - sy[a]!);
        if (Math.abs(area) < 1e-9) continue;
        for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
          const px = x + 0.5, py = y + 0.5;
          let w0 = ((sx[b]! - px) * (sy[cc]! - py) - (sx[cc]! - px) * (sy[b]! - py)) / area;
          let w1 = ((sx[cc]! - px) * (sy[a]! - py) - (sx[a]! - px) * (sy[cc]! - py)) / area;
          let w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = w0 * sz[a]! + w1 * sz[b]! + w2 * sz[cc]!;
          const di = y * W + x;
          if (z >= depth[di]!) continue;
          const pw = w0 * iw[a]! + w1 * iw[b]! + w2 * iw[cc]!;
          w0 = (w0 * iw[a]!) / pw; w1 = (w1 * iw[b]!) / pw; w2 = 1 - w0 - w1;
          let rr = dif[0] * 255, gg = dif[1] * 255, bb = dif[2] * 255, aa = 255;
          if (tex) {
            const u = w0 * m.uvs[a * 2]! + w1 * m.uvs[b * 2]! + w2 * m.uvs[cc * 2]!;
            const v = w0 * m.uvs[a * 2 + 1]! + w1 * m.uvs[b * 2 + 1]! + w2 * m.uvs[cc * 2 + 1]!;
            const tx = ((Math.floor((u - Math.floor(u)) * tex.width) % tex.width) + tex.width) % tex.width;
            const ty = ((Math.floor((v - Math.floor(v)) * tex.height) % tex.height) + tex.height) % tex.height;
            const ti = (ty * tex.width + tx) * 4;
            rr = tex.data[ti]! * dif[0]; gg = tex.data[ti + 1]! * dif[1]; bb = tex.data[ti + 2]! * dif[2]; aa = tex.data[ti + 3]!;
          }
          if (aa < 128) continue;
          const s = w0 * shade[a]! + w1 * shade[b]! + w2 * shade[cc]!;
          depth[di] = z;
          color[di * 4] = Math.min(255, rr * s); color[di * 4 + 1] = Math.min(255, gg * s); color[di * 4 + 2] = Math.min(255, bb * s); color[di * 4 + 3] = 255;
        }
      }
    }
  }
  return color;
}
