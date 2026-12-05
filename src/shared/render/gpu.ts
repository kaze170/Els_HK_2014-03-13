/**
 * WebGPU port of CKTDGXRenderer + XRenderer.fx (data041.kom) for skinned / static meshes.
 *
 * Techniques (RENDER_TYPE) and their passes, as in XRenderer.fx:
 *   REAL_COLOR            p0: tex0 * g_Color
 *   CARTOON               p0: tex0 * g_Color * cartoon(u = v = dot(N, L))       (stage 1 Modulate)
 *   ADD_CARTOON           p0: tex0 * g_Color + cartoon(...)                      (stage 1 Add)
 *   *_BLACK_EDGE          p1: position + skinnedNormal * g_fOutLineWide, colour 0xff000000, CullMode CW
 *   *_COLOR_EDGE          p1: same, colour g_OutLineColor
 *   BLACK_EDGE/COLOR_EDGE p0: outline pass only
 * Details carried over:
 *  - g_LightPos = D3DXVec4Normalize(lightPos.xyz, 1); the dot uses xyz only (normal.w is 0), so the
 *    effective light vector is L / sqrt(|L|^2 + 1).
 *  - normals are skinned with the full palette matrix (no inverse transpose); normalised for the
 *    cartoon lookup but NOT for the outline offset.
 *  - stage 0: LINEAR min/mag (KTDGManager akStates), WRAP; textures are loaded with MipLevels = 1.
 *    stage 1 (cartoon ramp): POINT (state-manager default), AddressU CLAMP, AddressV WRAP.
 *  - a NULL stage-0 texture (no TextureFilename, or a file that failed to load) does not call
 *    SetDeviceTexture (CKTDXDeviceXMesh::Render, CKTDGXRenderer::DrawFrame, CKTDXDeviceTexture::
 *    SetDeviceTexture with m_pTexture NULL), so the subset samples whatever texture stage 0 still
 *    holds: usually the previous subset's. `lastBind` models that device state across draws;
 *    before any texture was bound it reads as opaque white.
 *  - RenderParam defaults: cull CCW (front faces are clockwise), z test LESSEQUAL + write, no blend,
 *    alpha test off; ADD_ALPHATESTENABLE: alpha test = alpha > 0x88.
 *  - material colours are not used by the effect (Diffuse = g_Color).
 * Matrices are D3DX row-major/row-vector arrays; read as WGSL column-major they are the transposes,
 * so `M * v` in WGSL equals D3D's `mul(v, M)`.
 */
import type { DecodedImage } from "../formats/image.ts";
import { toRGBA } from "../formats/image.ts";
import { lookAtLH, mul, perspectiveFovLH, type Mat4, type Vec3 } from "./math.ts";
import type { Model, ModelMesh } from "./model.ts";

export type RenderType =
  | "REAL_COLOR"
  | "CARTOON_BLACK_EDGE"
  | "CARTOON_COLOR_EDGE"
  | "CARTOON"
  | "ADD_CARTOON_BLACK_EDGE"
  | "ADD_CARTOON_COLOR_EDGE"
  | "ADD_CARTOON"
  | "BLACK_EDGE"
  | "COLOR_EDGE";

export type CullMode = "none" | "cw" | "ccw";

/** Subset of CKTDGXRenderer::RenderParam used for meshes. */
export interface RenderParam {
  renderType: RenderType;
  lightPos: Vec3;
  outlineWidth: number;
  outlineColor: [number, number, number, number];
  color: [number, number, number, number];
  /** D3DRS_CULLMODE: which winding is culled. */
  cullMode: CullMode;
  alphaBlend: boolean;
  alphaTest: boolean;
  zEnable: boolean;
  zWrite: boolean;
  /** D3DRS_SRCBLEND / DESTBLEND (D3DBLEND values) when alphaBlend; default SRCALPHA / INVSRCALPHA. */
  srcBlend?: number;
  destBlend?: number;
  /** texOffsetStage0 (g_TexOffSet01.xy). */
  texOffset0?: [number, number];
  /** FOG_WORLD vertex fog (bFog && bFogShow), see fogConstants(). */
  fog?: FogConstants;
  /** RenderParam.cartoonTexType's ramp (undefined: the renderer's cartoon texture, CTT_NORMAL) */
  cartoon?: GPUTexture;
}

/** g_fFog, g_fEye, g_fColor, g_fDensity as CKTDGXRenderer::BeginRender sets them. */
export interface FogConstants { fog: [number, number, number, number]; eye: Vec3; color: [number, number, number, number]; density: number }

/**
 * BeginRender (FOG_WORLD): radial term x/y from fogNearX/FarX, height term z/w from fogNearY/FarY
 * (0 when near == far); w is negated when no world matrix is passed (skinned draws).
 * VS_Fog: f = max(x + |wPos - eye| * y, z + wPos.y * w) - density; D3D clamps f to [0, 1] and
 * blends rgb = f * colour + (1 - f) * fogColour.
 */
export function fogConstants(f: { nearX: number; farX: number; nearY: number; farY: number; color: ArrayLike<number>; density: number }, eye: Vec3, skinned: boolean): FogConstants {
  const v: [number, number, number, number] = [0, 0, 0, 0];
  const dx = Math.fround(f.farX - f.nearX), dy = Math.fround(f.farY - f.nearY);
  if (dx !== 0) { v[0] = Math.fround(f.farX / dx); v[1] = Math.fround(-1 / dx); }
  if (dy !== 0) { v[2] = Math.fround(f.farY / dy); v[3] = Math.fround(-1 / dy); if (skinned) v[3] = -v[3]; }
  return { fog: v, eye, color: [f.color[0] ?? 0, f.color[1] ?? 0, f.color[2] ?? 0, f.color[3] ?? 1], density: f.density };
}

/**
 * D3DBLEND -> WebGPU blend factor. The client's back buffer is D3DFMT_X8R8G8B8 (DXUT windowed),
 * which has no alpha channel: D3DBLEND_DESTALPHA reads 1 and D3DBLEND_INVDESTALPHA reads 0.
 */
const BLEND: Record<number, GPUBlendFactor> = {
  1: "zero", 2: "one", 3: "src", 4: "one-minus-src", 5: "src-alpha", 6: "one-minus-src-alpha",
  7: "one", 8: "zero", 9: "dst", 10: "one-minus-dst", 11: "src-alpha-saturated",
};

/** RenderParam::Init(). */
export function defaultRenderParam(): RenderParam {
  return {
    renderType: "REAL_COLOR",
    lightPos: [0, 0, 0],
    outlineWidth: 0,
    outlineColor: [1, 1, 1, 1],
    color: [1, 1, 1, 1],
    cullMode: "ccw",
    alphaBlend: false,
    alphaTest: false,
    zEnable: true,
    zWrite: true,
  };
}

/** CX2UnitViewerUI (character select / viewer): CARTOON_BLACK_EDGE, light (300,300,-500), CARTOON_OUTLINE_WIDTH. */
export function unitViewerRenderParam(): RenderParam {
  return { ...defaultRenderParam(), renderType: "CARTOON_BLACK_EDGE", lightPos: [300, 300, -500], outlineWidth: 1.2 };
}

type PassKind = "real" | "cartoon" | "addCartoon" | "outline";

function passes(t: RenderType): { kind: PassKind; colorEdge?: boolean }[] {
  switch (t) {
    case "REAL_COLOR": return [{ kind: "real" }];
    case "CARTOON": return [{ kind: "cartoon" }];
    case "ADD_CARTOON": return [{ kind: "addCartoon" }];
    case "CARTOON_BLACK_EDGE": return [{ kind: "cartoon" }, { kind: "outline" }];
    case "CARTOON_COLOR_EDGE": return [{ kind: "cartoon" }, { kind: "outline", colorEdge: true }];
    case "ADD_CARTOON_BLACK_EDGE": return [{ kind: "addCartoon" }, { kind: "outline" }];
    case "ADD_CARTOON_COLOR_EDGE": return [{ kind: "addCartoon" }, { kind: "outline", colorEdge: true }];
    case "BLACK_EDGE": return [{ kind: "outline" }];
    case "COLOR_EDGE": return [{ kind: "outline", colorEdge: true }];
  }
}

export const XRENDERER_WGSL = /* wgsl */ `
struct Draw {
  viewProj: mat4x4f,
  light: vec4f,      // D3DXVec4Normalize(lightPos, 1)
  color: vec4f,      // g_Color
  outline: vec4f,    // outline colour for this pass
  params: vec4f,     // x: g_fOutLineWide, y: alpha test, z: add mode
  fog: vec4f,        // g_fFog
  eye: vec4f,        // xyz: g_fEye, w: g_fDensity
  fogColor: vec4f,   // rgb: g_fColor, a: g_bFog
  uvOffset: vec4f,   // xy: g_TexOffSet01.xy
};
@group(0) @binding(0) var<uniform> D: Draw;
@group(1) @binding(0) var<storage, read> palette: array<mat4x4f>;
@group(2) @binding(0) var tex0: texture_2d<f32>;
@group(2) @binding(1) var samp0: sampler;
@group(2) @binding(2) var tex1: texture_2d<f32>;
@group(2) @binding(3) var samp1: sampler;

struct VIn {
  @location(0) pos: vec3f,
  @location(1) nor: vec3f,
  @location(2) uv: vec2f,
  @location(3) joints: vec4u,
  @location(4) weights: vec4f,
};
struct Skinned { pos: vec3f, nor: vec3f };

fn skin(v: VIn) -> Skinned {
  // unrolled; zero weights contribute nothing (VS_Skin with iNumBones = 4)
  let m0 = palette[v.joints.x];
  let m1 = palette[v.joints.y];
  let m2 = palette[v.joints.z];
  let m3 = palette[v.joints.w];
  let p4 = vec4f(v.pos, 1.0);
  let n4 = vec4f(v.nor, 0.0);
  let p = (m0 * p4).xyz * v.weights.x + (m1 * p4).xyz * v.weights.y + (m2 * p4).xyz * v.weights.z + (m3 * p4).xyz * v.weights.w;
  let n = (m0 * n4).xyz * v.weights.x + (m1 * n4).xyz * v.weights.y + (m2 * n4).xyz * v.weights.z + (m3 * n4).xyz * v.weights.w;
  return Skinned(p, n);
}

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) ramp: f32,
  @location(2) fog: f32,
};

// VS_Fog (oFog; FogVertexMode = Linear takes it as the fog factor, clamped by the rasteriser)
fn vsFog(wPos: vec3f) -> f32 {
  if (D.fogColor.a < 0.5) { return 1.0; }
  let xfog = D.fog.x + length(wPos - D.eye.xyz) * D.fog.y;
  let yfog = D.fog.z + wPos.y * D.fog.w;
  return clamp(max(xfog, yfog) - D.eye.w, 0.0, 1.0);
}
fn applyFog(c: vec4f, f: f32) -> vec4f {
  if (D.fogColor.a < 0.5) { return c; }
  return vec4f(mix(D.fogColor.rgb, c.rgb, f), c.a);
}

@vertex fn vsMain(v: VIn) -> VOut {
  let s = skin(v);
  var o: VOut;
  o.pos = D.viewProj * vec4f(s.pos, 1.0);
  o.uv = v.uv + D.uvOffset.xy;
  o.ramp = dot(normalize(s.nor), D.light.xyz);
  o.fog = vsFog(s.pos);
  return o;
}

fn alphaTest(a: f32) {
  if (D.params.y > 0.5 && a * 255.0 <= 136.0) { discard; }
}

@fragment fn fsReal(i: VOut) -> @location(0) vec4f {
  let c = textureSample(tex0, samp0, i.uv) * D.color;
  alphaTest(c.a);
  return applyFog(c, i.fog);
}

@fragment fn fsCartoon(i: VOut) -> @location(0) vec4f {
  let c = textureSample(tex0, samp0, i.uv) * D.color;
  let r = textureSample(tex1, samp1, vec2f(i.ramp, i.ramp));
  alphaTest(c.a);
  var rgb: vec3f;
  if (D.params.z > 0.5) { rgb = min(c.rgb + r.rgb, vec3f(1.0)); } else { rgb = c.rgb * r.rgb; }
  return applyFog(vec4f(rgb, c.a), i.fog);
}

struct OOut {
  @builtin(position) pos: vec4f,
  @location(0) fog: f32,
};

@vertex fn vsOutline(v: VIn) -> OOut {
  let s = skin(v);
  var o: OOut;
  o.pos = D.viewProj * vec4f(s.pos + s.nor * D.params.x, 1.0);
  o.fog = vsFog(s.pos);
  return o;
}

@fragment fn fsOutline(i: OOut) -> @location(0) vec4f {
  return applyFog(D.outline, i.fog);
}
`;

const DRAW_SIZE = 64 + 16 * 8;

interface GpuMesh {
  mesh: ModelMesh;
  buffers: GPUBuffer[];
  index: GPUBuffer;
  palette: GPUBuffer;
  paletteGroup: GPUBindGroup;
  /** One per material group; `binds` caches a bind group per resolved stage-0 texture name. */
  groups: { org: string | undefined; binds: Map<string, GPUBindGroup | null>; start: number; count: number }[];
  bones: number;
}

export interface GpuModel {
  model: Model;
  meshes: GpuMesh[];
  /** One uniform block per pass slot (main, outline). */
  draws: GPUBuffer[];
  drawGroups: GPUBindGroup[];
  param: RenderParam;
  textures: GPUTexture[];
  /**
   * Per-draw stage-0 texture override (XET texture change / animated textures, see
   * formats/xet.ts resolveStage0Texture). Called with the material's original texture name.
   */
  stage0?: (org: string) => string;
  /** Texture for a name, via the upload-time resolver (undefined when it does not load). */
  textureFor(name: string): GPUTexture | undefined;
  /** Set on instance(): geometry and textures belong to the source model. */
  shared?: boolean;
}

export type TextureSource = DecodedImage | { width: number; height: number; data: Uint8Array } | GPUTexture;

/** CKTDGXRenderer::m_pCartoonTexList's files by CARTOON_TEX_TYPE (1 CTT_RED .. 9 CTT_SCARLET; 0 is the renderer's cartoon) */
export const CARTOON_TEX_FILES: Readonly<Record<number, string>> = {
  1: "CartoonFire.BMP", 2: "CartoonGreen.bmp", 3: "CartoonViolet.bmp", 4: "CartoonCounterLight.bmp", 5: "CartoonDamage.bmp",
  6: "CartoonInvincible.bmp", 7: "CartoonPetrified.bmp", 8: "CartoonSkyBlue.bmp", 9: "CartoonScarlet.bmp",
};

export class XRenderer {
  readonly module: GPUShaderModule;
  readonly layouts: GPUBindGroupLayout[];
  readonly pipelineLayout: GPUPipelineLayout;
  readonly sampler0: GPUSampler;
  readonly sampler1: GPUSampler;
  readonly white: GPUTexture;
  cartoon: GPUTexture;
  /** CKTDGXRenderer::m_pCartoonTexList by CARTOON_TEX_TYPE (0 CTT_NORMAL = `cartoon`) */
  readonly cartoonTypes: (GPUTexture | undefined)[] = [];
  private readonly cartoonIds = new WeakMap<GPUTexture, number>();
  private cartoonCount = 0;
  private readonly whiteBinds = new Map<string, GPUBindGroup>();
  private pipelines = new Map<string, GPURenderPipeline>();
  readonly bc: boolean;

  constructor(readonly device: GPUDevice, readonly format: GPUTextureFormat, readonly depthFormat: GPUTextureFormat = "depth24plus", readonly sampleCount = 1) {
    this.bc = device.features.has("texture-compression-bc");
    this.module = device.createShaderModule({ code: XRENDERER_WGSL });
    this.layouts = [
      device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }] }),
      device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }] }),
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        ],
      }),
    ];
    this.pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: this.layouts });
    this.sampler0 = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
    this.sampler1 = device.createSampler({ magFilter: "nearest", minFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "repeat" });
    this.white = this.texture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
    this.cartoon = this.white;
  }

  /** Upload an image (BC1-3 stay compressed when the device supports it). */
  texture(img: TextureSource): GPUTexture {
    if ("createView" in img) return img;
    const d = this.device;
    if ("kind" in img && img.kind !== "rgba8" && img.kind !== "encoded" && this.bc && img.width % 4 === 0 && img.height % 4 === 0) {
      const format = ({ bc1: "bc1-rgba-unorm", bc2: "bc2-rgba-unorm", bc3: "bc3-rgba-unorm" } as const)[img.kind];
      const block = img.kind === "bc1" ? 8 : 16;
      const t = d.createTexture({ size: [img.width, img.height], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      d.queue.writeTexture({ texture: t }, img.data, { bytesPerRow: (img.width / 4) * block, rowsPerImage: img.height / 4 }, [img.width, img.height]);
      return t;
    }
    const rgba = "kind" in img ? toRGBA(img) : img;
    const t = d.createTexture({ size: [rgba.width, rgba.height], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    d.queue.writeTexture({ texture: t }, rgba.data, { bytesPerRow: rgba.width * 4 }, [rgba.width, rgba.height]);
    return t;
  }

  /** Cartoon ramp texture for stage 1 (CartoonNormal.bmp etc.). */
  setCartoonTexture(img: TextureSource): void {
    this.cartoon = this.texture(img);
    this.whiteBind = this.lastBind = undefined;
    this.whiteBinds.clear();
  }

  /** the ramp of a CARTOON_TEX_TYPE (1 CTT_RED CartoonFire.BMP, ...); 0 or unset: the cartoon texture */
  setCartoonTextureByType(type: number, img: TextureSource): void { this.cartoonTypes[type] = this.texture(img); }
  cartoonByType(type: number): GPUTexture | undefined { return type > 0 ? this.cartoonTypes[type] : undefined; }
  private cartoonKey(t: GPUTexture | undefined): string {
    if (!t) return "";
    let id = this.cartoonIds.get(t);
    if (id === undefined) { id = ++this.cartoonCount; this.cartoonIds.set(t, id); }
    return `|c${id}`;
  }

  private pipeline(kind: PassKind, cull: CullMode, p: RenderParam): GPURenderPipeline {
    const blend = p.alphaBlend && kind !== "outline";
    const src = BLEND[p.srcBlend ?? 5] ?? "src-alpha", dst = BLEND[p.destBlend ?? 6] ?? "one-minus-src-alpha";
    const key = `${kind}|${cull}|${blend}|${p.zEnable}|${p.zWrite}|${blend ? `${src}|${dst}` : ""}`;
    let pl = this.pipelines.get(key);
    if (pl) return pl;
    const vb = (loc: number, format: GPUVertexFormat, stride: number): GPUVertexBufferLayout => ({ arrayStride: stride, attributes: [{ shaderLocation: loc, offset: 0, format }] });
    pl = this.device.createRenderPipeline({
      layout: this.pipelineLayout,
      vertex: {
        module: this.module,
        entryPoint: kind === "outline" ? "vsOutline" : "vsMain",
        buffers: [vb(0, "float32x3", 12), vb(1, "float32x3", 12), vb(2, "float32x2", 8), vb(3, "uint16x4", 8), vb(4, "float32x4", 16)],
      },
      fragment: {
        module: this.module,
        entryPoint: kind === "outline" ? "fsOutline" : kind === "real" ? "fsReal" : "fsCartoon",
        targets: [{
          format: this.format,
          blend: blend ? { color: { srcFactor: src, dstFactor: dst }, alpha: { srcFactor: src, dstFactor: dst } } : undefined,
        }],
      },
      // D3D culls the named winding; WebGPU culls front/back relative to frontFace.
      primitive: { topology: "triangle-list", frontFace: cull === "ccw" ? "cw" : "ccw", cullMode: cull === "none" ? "none" : "back" },
      depthStencil: { format: this.depthFormat, depthWriteEnabled: p.zWrite, depthCompare: p.zEnable ? "less-equal" : "always" },
      multisample: { count: this.sampleCount },
    });
    this.pipelines.set(key, pl);
    return pl;
  }

  /** Upload a model; `textures` resolves material texture names (missing → white). */
  upload(model: Model, textures: (name: string) => TextureSource | undefined, param: RenderParam = unitViewerRenderParam()): GpuModel {
    const d = this.device;
    const owned: GPUTexture[] = [];
    const cache = new Map<string, GPUTexture | undefined>();
    const textureFor = (name: string) => {
      const k = name.toUpperCase();
      if (!cache.has(k)) {
        const src = textures(name);
        let t: GPUTexture | undefined;
        if (src) { t = this.texture(src); if (t !== src) owned.push(t); }
        cache.set(k, t);
      }
      return cache.get(k);
    };
    const buf = (data: ArrayBufferView, usage: number) => {
      const size = Math.max(4, (data.byteLength + 3) & ~3);
      const b = d.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST, mappedAtCreation: true });
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      b.unmap();
      return b;
    };
    const meshes: GpuMesh[] = model.meshes.map((mesh) => {
      const n = mesh.vertexCount;
      let joints = mesh.skin?.joints, weights = mesh.skin?.weights;
      if (!joints || !weights) {
        joints = new Uint16Array(n * 4);
        weights = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) weights[i * 4] = 1;
      }
      const V = GPUBufferUsage.VERTEX;
      const bones = mesh.skin ? mesh.skin.bones.length : 1;
      const palette = d.createBuffer({ size: Math.max(1, bones) * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      const groups = mesh.groups.map((g) => ({ start: g.start, count: g.count, org: mesh.materials[g.material]?.texture, binds: new Map<string, GPUBindGroup | null>() }));
      return {
        mesh,
        buffers: [buf(mesh.positions, V), buf(mesh.normals, V), buf(mesh.uvs, V), buf(joints, V), buf(weights, V)],
        index: buf(mesh.indices, GPUBufferUsage.INDEX),
        palette,
        paletteGroup: d.createBindGroup({ layout: this.layouts[1]!, entries: [{ binding: 0, resource: { buffer: palette } }] }),
        groups,
        bones,
      };
    });
    const draws = [0, 1].map(() => d.createBuffer({ size: DRAW_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
    const drawGroups = draws.map((b) => d.createBindGroup({ layout: this.layouts[0]!, entries: [{ binding: 0, resource: { buffer: b } }] }));
    const g: GpuModel = { model, meshes, draws, drawGroups, param, textures: owned, textureFor };
    for (const m of meshes) for (const grp of m.groups) this.groupBind(g, grp); // build the default binds up front
    this.prepare(g);
    return g;
  }

  /**
   * Another placement of an uploaded model: shares vertex/index buffers, textures and bind groups,
   * owns its palettes, uniform blocks and RenderParam (each world object draws with its own).
   */
  instance(g: GpuModel, param: RenderParam = g.param): GpuModel {
    const d = this.device;
    const meshes = g.meshes.map((m) => {
      const palette = d.createBuffer({ size: Math.max(1, m.bones) * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      return { ...m, palette, paletteGroup: d.createBindGroup({ layout: this.layouts[1]!, entries: [{ binding: 0, resource: { buffer: palette } }] }) };
    });
    const draws = [0, 1].map(() => d.createBuffer({ size: DRAW_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
    const drawGroups = draws.map((b) => d.createBindGroup({ layout: this.layouts[0]!, entries: [{ binding: 0, resource: { buffer: b } }] }));
    const inst: GpuModel = { model: g.model, meshes, draws, drawGroups, param, textures: [], textureFor: g.textureFor, stage0: g.stage0, shared: true };
    this.prepare(inst);
    return inst;
  }

  /** Create the pipelines a model's RenderParam needs (call again after changing `param`). */
  prepare(g: GpuModel): void {
    for (const ps of passes(g.param.renderType)) this.pipeline(ps.kind, ps.kind === "outline" ? "cw" : g.param.cullMode, g.param);
  }

  /** Write palettes for a pose (`world` = combined frame matrices from model.ts `combine`). */
  pose(g: GpuModel, world: Float32Array): void {
    const tmp = new Float32Array(16);
    for (const m of g.meshes) {
      if (m.mesh.skin) {
        const pal = new Float32Array(m.bones * 16);
        m.mesh.skin.bones.forEach((b, i) => { mul(tmp, b.offset, world.subarray(b.frame * 16, b.frame * 16 + 16)); pal.set(tmp, i * 16); });
        this.device.queue.writeBuffer(m.palette, 0, pal);
      } else {
        this.device.queue.writeBuffer(m.palette, 0, world.subarray(m.mesh.frame * 16, m.mesh.frame * 16 + 16));
      }
    }
  }

  /** Record one model (see drawScene). */
  /** Stage-0 bind group currently set on the "device" (see the NULL texture note above). */
  private lastBind: GPUBindGroup | undefined;
  private whiteBind: GPUBindGroup | undefined;

  /** Bind group for a material group with its stage-0 texture resolved for this draw (NULL → keep the bound one). */
  private groupBind(g: GpuModel, grp: GpuMesh["groups"][number]): GPUBindGroup {
    const name = grp.org ? (g.stage0 ? g.stage0(grp.org) : grp.org) : "";
    const cartoon = g.param.cartoon;
    const ck = this.cartoonKey(cartoon);
    const key = name + ck;
    let b = grp.binds.get(key);
    if (b === undefined) {
      const t = name ? g.textureFor(name) : undefined;
      if (t) b = this.makeBind(t, cartoon);
      grp.binds.set(key, b ?? null as never);
    }
    if (b) this.lastBind = b;
    if (b) return b;
    if (this.lastBind) return this.lastBind;
    if (!cartoon) return (this.whiteBind ??= this.makeBind(this.white));
    let wb = this.whiteBinds.get(ck);
    if (!wb) { wb = this.makeBind(this.white, cartoon); this.whiteBinds.set(ck, wb); }
    return wb;
  }

  private makeBind(t: GPUTexture, cartoon?: GPUTexture): GPUBindGroup {
    {
      const b = this.device.createBindGroup({
        layout: this.layouts[2]!,
        entries: [
          { binding: 0, resource: t.createView() },
          { binding: 1, resource: this.sampler0 },
          { binding: 2, resource: (cartoon ?? this.cartoon).createView() },
          { binding: 3, resource: this.sampler1 },
        ],
      });
      return b;
    }
  }

  draw(pass: GPURenderPassEncoder, g: GpuModel, viewProj: Mat4, order?: number[]): void {
    this.drawScene(pass, [{ model: g, order }], viewProj);
  }

  /**
   * CKTDGXSkinAnim::OnFrameRender_Draw: the technique's pass loop is outermost
   * (BeginRender / NextRender), then every model of the unit, then its draw-frame list.
   * All items should share the unit's RenderParam technique; each item's own param fills its uniforms.
   */
  drawScene(pass: GPURenderPassEncoder, items: { model: GpuModel; order?: number[] }[], viewProj: Mat4): void {
    if (!items.length) return;
    for (const { model: g } of items) {
      const p = g.param;
      const L = p.lightPos;
      const len = Math.hypot(L[0], L[1], L[2], 1);
      passes(p.renderType).forEach((ps, slot) => {
        const u = new Float32Array(DRAW_SIZE / 4);
        u.set(viewProj, 0);
        u.set([L[0] / len, L[1] / len, L[2] / len, 1 / len], 16);
        u.set(p.color, 20);
        u.set(ps.colorEdge ? p.outlineColor : [0, 0, 0, 1], 24);
        u.set([p.outlineWidth, p.alphaTest ? 1 : 0, ps.kind === "addCartoon" ? 1 : 0, 0], 28);
        if (p.fog) {
          u.set(p.fog.fog, 32);
          u.set([p.fog.eye[0], p.fog.eye[1], p.fog.eye[2], p.fog.density], 36);
          u.set([p.fog.color[0], p.fog.color[1], p.fog.color[2], 1], 40);
        }
        if (p.texOffset0) u.set(p.texOffset0, 44);
        this.device.queue.writeBuffer(g.draws[slot]!, 0, u);
      });
    }
    const passCount = passes(items[0]!.model.param.renderType).length;
    for (let slot = 0; slot < passCount; slot++) {
      for (const { model: g, order } of items) {
        const ps = passes(g.param.renderType)[slot];
        if (!ps) continue;
        // pass p1 (edge) forces CullMode = CW; other passes use RenderParam.cullMode
        const cull: CullMode = ps.kind === "outline" ? "cw" : g.param.cullMode;
        pass.setPipeline(this.pipeline(ps.kind, cull, g.param));
        pass.setBindGroup(0, g.drawGroups[slot]!);
        for (const m of order ? order.map((i) => g.meshes[i]!) : g.meshes) {
          pass.setBindGroup(1, m.paletteGroup);
          m.buffers.forEach((b, i) => pass.setVertexBuffer(i, b));
          pass.setIndexBuffer(m.index, "uint32");
          for (const grp of m.groups) {
            pass.setBindGroup(2, this.groupBind(g, grp));
            pass.drawIndexed(grp.count, 1, grp.start);
          }
        }
      }
    }
  }

  destroy(g: GpuModel): void {
    for (const m of g.meshes) {
      m.palette.destroy();
      if (!g.shared) { m.buffers.forEach((b) => b.destroy()); m.index.destroy(); }
    }
    g.draws.forEach((b) => b.destroy());
    g.textures.forEach((t) => t.destroy());
  }
}

/** Orbit camera around `center` (yaw about +Y, 0 = looking toward +Z), D3DX LH matrices. */
export function orbitViewProj(center: Vec3, distance: number, yaw: number, pitch: number, aspect: number, fovy = Math.PI / 4): Mat4 {
  const eye: Vec3 = [
    center[0] - Math.sin(yaw) * Math.cos(pitch) * distance,
    center[1] + Math.sin(pitch) * distance,
    center[2] - Math.cos(yaw) * Math.cos(pitch) * distance,
  ];
  const view = lookAtLH(new Float32Array(16), eye, center, [0, 1, 0]);
  const proj = perspectiveFovLH(new Float32Array(16), fovy, aspect, Math.max(distance * 0.01, 0.1), distance * 10);
  return mul(new Float32Array(16), view, proj);
}

/** Bounding sphere of the posed geometry (for camera fitting). */
export function poseBounds(model: Model, world: Float32Array, deformFn: (m: ModelMesh, w: Float32Array) => { positions: Float32Array }, order?: number[]): { center: Vec3; radius: number } {
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const i of order ?? model.meshes.map((_, k) => k)) {
    const p = deformFn(model.meshes[i]!, world).positions;
    for (let k = 0; k < p.length; k += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a]!, p[k + a]!); hi[a] = Math.max(hi[a]!, p[k + a]!); }
  }
  if (!Number.isFinite(lo[0])) return { center: [0, 0, 0], radius: 1 };
  return { center: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], radius: Math.max(1e-3, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2) };
}
