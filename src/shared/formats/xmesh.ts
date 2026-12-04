/**
 * Semantic layer over parsed DirectX .x files (xfile.ts): frame hierarchy, meshes, materials,
 * skinning and keyframe animation, in the shape the client gets from
 * D3DXLoadMeshHierarchyFromX / D3DXLoadMeshFromX.
 *
 * Conventions (unchanged from D3D9):
 *  - Matrices are D3DXMATRIX memory order (row-major, row vectors: v' = v * M). Read as a
 *    column-major array, the same 16 floats are the column-vector matrix, so they can be
 *    uploaded to WGSL mat4x4f as-is.
 *  - Left-handed coordinates; faces are clockwise when viewed from the front.
 *  - Polygons are triangulated as fans (0, i, i+1), as D3DX does.
 *  - Animation times are in ticks; ticksPerSecond defaults to 4800 (D3DX default).
 */
import { childObjects, type XFile, type XNode, type XObject } from "./xfile.ts";

export type Mat4 = Float32Array;

export interface XColor { r: number; g: number; b: number; a: number }

export interface XMaterial {
  name: string;
  diffuse: XColor;
  power: number;
  specular: XColor;
  emissive: XColor;
  texture?: string;
}

export interface XSkinBone {
  /** Name of the frame this bone follows. */
  frame: string;
  /** Inverse bind (offset) matrix. */
  offset: Mat4;
  /** Original (file) vertex indices and weights. */
  vertices: Uint32Array;
  weights: Float32Array;
}

export interface XMesh {
  name: string;
  /** Number of vertices / faces as stored in the file (before normal splitting/triangulation). */
  fileVertexCount: number;
  fileFaceCount: number;
  /** Render vertices. `source[i]` is the file vertex index each render vertex came from. */
  vertexCount: number;
  source: Uint32Array;
  positions: Float32Array;
  normals?: Float32Array;
  uvs?: Float32Array;
  /** RGBA floats per vertex, if MeshVertexColors is present. */
  colors?: Float32Array;
  /** Triangle list (render vertex indices). */
  indices: Uint32Array;
  /** Per triangle: material index, and the file face it was triangulated from. */
  triMaterial: Uint32Array;
  triFace: Uint32Array;
  materials: XMaterial[];
  /** VertexDuplicationIndices: file vertex -> original (pre-split by the exporter) vertex. */
  duplicationIndices?: Uint32Array;
  skin?: {
    maxWeightsPerVertex: number;
    maxWeightsPerFace: number;
    bones: XSkinBone[];
  };
}

export interface XFrame {
  name: string;
  matrix: Mat4;
  meshes: XMesh[];
  children: XFrame[];
}

export const enum XKeyType {
  Rotation = 0,
  Scale = 1,
  Position = 2,
  Matrix = 4,
}

export interface XAnimationKeys {
  type: XKeyType;
  times: Float64Array;
  /** Rotation: w,x,y,z per key (as stored). Scale/Position: x,y,z. Matrix: 16 floats. */
  values: Float32Array;
  stride: number;
}

export interface XAnimation {
  /** Target frame name. */
  frame: string;
  keys: XAnimationKeys[];
  /** AnimationOptions: openclosed (0 = closed/looping? see D3DX), positionquality. */
  options?: { openClosed: number; positionQuality: number };
}

export interface XAnimationSet {
  name: string;
  animations: XAnimation[];
  /** Largest key time in the set. */
  length: number;
}

export interface XScene {
  root: XFrame;
  animationSets: XAnimationSet[];
  ticksPerSecond: number;
  /** Top-level meshes (outside any frame) are attached to `root.meshes`, like D3DX. */
}

// ---------------------------------------------------------------------------

type Data = Record<string, unknown>;
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function matrixOf(d: unknown): Mat4 {
  return Float32Array.from((d as { matrix: Float32Array }).matrix);
}

function colorOf(d: unknown, alpha = 1): XColor {
  const c = d as { red: number; green: number; blue: number; alpha?: number };
  return { r: c.red, g: c.green, b: c.blue, a: c.alpha ?? alpha };
}

class Resolver {
  private readonly named = new Map<string, XObject>();
  constructor(x: XFile) {
    const walk = (o: XObject) => {
      if (o.name && !this.named.has(o.name)) this.named.set(o.name, o);
      for (const c of o.children) if ("type" in c) walk(c);
    };
    x.objects.forEach(walk);
  }
  /** Child data objects, with references replaced by the objects they name. */
  children(o: XObject, type?: string): XObject[] {
    const out: XObject[] = [];
    for (const c of o.children) {
      const obj = this.deref(c);
      if (obj && (!type || obj.type === type)) out.push(obj);
    }
    return out;
  }
  deref(c: XNode): XObject | undefined {
    return "type" in c ? c : this.named.get(c.ref);
  }
}

function material(m: XObject, r: Resolver): XMaterial {
  const d = m.data as Data;
  const tex = r.children(m, "TextureFilename")[0];
  return {
    name: m.name,
    diffuse: colorOf(d.faceColor),
    power: d.power as number,
    specular: colorOf(d.specularColor),
    emissive: colorOf(d.emissiveColor),
    texture: tex ? ((tex.data as Data).filename as string) : undefined,
  };
}

function faceIndices(f: unknown): Uint32Array {
  return (f as { faceVertexIndices: Uint32Array }).faceVertexIndices;
}

export function buildMesh(m: XObject, r: Resolver): XMesh {
  const d = m.data as Data;
  const verts = d.vertices as { x: number; y: number; z: number }[];
  const faces = d.faces as unknown[];
  const nv = verts.length;

  const nrm = r.children(m, "MeshNormals")[0];
  const nd = nrm?.data as Data | undefined;
  const fileNormals = nd?.normals as { x: number; y: number; z: number }[] | undefined;
  const faceNormals = nd?.faceNormals as unknown[] | undefined;

  // Render vertices: file vertex i keeps slot i when all its uses agree on one normal; other
  // (vertex, normal) combinations are appended in first-use order.
  const vNormal = new Int32Array(nv).fill(-1);
  const extra = new Map<number, number>(); // (v * nNormals + n) -> render index
  const source: number[] = Array.from({ length: nv }, (_, i) => i);
  const normalOf: number[] = [];
  const nn = fileNormals?.length ?? 0;
  const renderIndex = (v: number, n: number): number => {
    if (n < 0) return v;
    if (vNormal[v] === -1 || vNormal[v] === n) {
      vNormal[v] = n;
      normalOf[v] = n;
      return v;
    }
    const k = v * nn + n;
    let idx = extra.get(k);
    if (idx === undefined) {
      idx = source.length;
      source.push(v);
      normalOf[idx] = n;
      extra.set(k, idx);
    }
    return idx;
  };

  const indices: number[] = [];
  const triFace: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    const fi = faceIndices(faces[f]);
    const ni = faceNormals && f < faceNormals.length ? faceIndices(faceNormals[f]) : undefined;
    const rv = Array.from(fi, (v, k) => renderIndex(v, ni && k < ni.length ? ni[k]! : -1));
    for (let k = 1; k + 1 < rv.length; k++) {
      indices.push(rv[0]!, rv[k]!, rv[k + 1]!);
      triFace.push(f);
    }
  }

  const count = source.length;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const p = verts[source[i]!]!;
    positions[i * 3] = p.x, positions[i * 3 + 1] = p.y, positions[i * 3 + 2] = p.z;
  }
  let normals: Float32Array | undefined;
  if (fileNormals) {
    normals = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const n = fileNormals[normalOf[i] ?? -1];
      if (n) normals[i * 3] = n.x, normals[i * 3 + 1] = n.y, normals[i * 3 + 2] = n.z;
    }
  }
  let uvs: Float32Array | undefined;
  const tc = r.children(m, "MeshTextureCoords")[0];
  if (tc) {
    const t = (tc.data as Data).textureCoords as { u: number; v: number }[];
    uvs = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const c = t[source[i]!];
      if (c) uvs[i * 2] = c.u, uvs[i * 2 + 1] = c.v;
    }
  }
  let colors: Float32Array | undefined;
  const vc = r.children(m, "MeshVertexColors")[0];
  if (vc) {
    const perFile = new Float32Array(nv * 4).fill(1);
    for (const e of (vc.data as Data).vertexColors as { index: number; indexColor: unknown }[]) {
      const c = colorOf(e.indexColor);
      if (e.index < nv) perFile.set([c.r, c.g, c.b, c.a], e.index * 4);
    }
    colors = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) colors.set(perFile.subarray(source[i]! * 4, source[i]! * 4 + 4), i * 4);
  }

  // Materials: per-face index list; a short list repeats its last entry (X file convention).
  const materials: XMaterial[] = [];
  const triMaterial = new Uint32Array(triFace.length);
  const ml = r.children(m, "MeshMaterialList")[0];
  if (ml) {
    for (const mat of r.children(ml, "Material")) materials.push(material(mat, r));
    const fx = (ml.data as Data).faceIndexes as Uint32Array;
    for (let t = 0; t < triFace.length; t++) {
      const f = triFace[t]!;
      triMaterial[t] = fx.length ? fx[Math.min(f, fx.length - 1)]! : 0;
    }
  }

  const dup = r.children(m, "VertexDuplicationIndices")[0];
  const hdr = r.children(m, "XSkinMeshHeader")[0];
  const sw = r.children(m, "SkinWeights");
  let skin: XMesh["skin"];
  if (hdr || sw.length) {
    const hd = hdr?.data as Data | undefined;
    skin = {
      maxWeightsPerVertex: (hd?.nMaxSkinWeightsPerVertex as number) ?? 0,
      maxWeightsPerFace: (hd?.nMaxSkinWeightsPerFace as number) ?? 0,
      bones: sw.map((s) => {
        const sd = s.data as Data;
        return {
          frame: sd.transformNodeName as string,
          offset: matrixOf(sd.matrixOffset),
          vertices: sd.vertexIndices as Uint32Array,
          weights: sd.weights as Float32Array,
        };
      }),
    };
  }

  return {
    name: m.name,
    fileVertexCount: nv,
    fileFaceCount: faces.length,
    vertexCount: count,
    source: Uint32Array.from(source),
    positions,
    normals,
    uvs,
    colors,
    indices: Uint32Array.from(indices),
    triMaterial,
    triFace: Uint32Array.from(triFace),
    materials,
    duplicationIndices: dup ? ((dup.data as Data).indices as Uint32Array) : undefined,
    skin,
  };
}

/**
 * Per-render-vertex skin influences (up to `maxInfluences`, strongest first, renormalised only
 * if truncated). `bone` indexes `mesh.skin.bones`.
 */
export function vertexInfluences(mesh: XMesh, maxInfluences = 4): { bone: Uint16Array; weight: Float32Array } {
  const n = mesh.vertexCount;
  const bone = new Uint16Array(n * maxInfluences);
  const weight = new Float32Array(n * maxInfluences);
  if (!mesh.skin) return { bone, weight };
  const perFile: { b: number; w: number }[][] = Array.from({ length: mesh.fileVertexCount }, () => []);
  mesh.skin.bones.forEach((b, bi) => {
    for (let k = 0; k < b.vertices.length; k++) perFile[b.vertices[k]!]?.push({ b: bi, w: b.weights[k]! });
  });
  for (let i = 0; i < n; i++) {
    const inf = perFile[mesh.source[i]!]!.slice().sort((a, b) => b.w - a.w);
    const used = inf.slice(0, maxInfluences);
    const scale = inf.length > maxInfluences ? 1 / used.reduce((s, x) => s + x.w, 0) : 1;
    used.forEach((x, k) => {
      bone[i * maxInfluences + k] = x.b;
      weight[i * maxInfluences + k] = x.w * scale;
    });
  }
  return { bone, weight };
}

function buildFrame(o: XObject, r: Resolver): XFrame {
  const tm = r.children(o, "FrameTransformMatrix")[0];
  return {
    name: o.name,
    matrix: tm ? matrixOf((tm.data as Data).frameMatrix) : Float32Array.from(IDENTITY),
    meshes: r.children(o, "Mesh").map((m) => buildMesh(m, r)),
    children: r.children(o, "Frame").map((f) => buildFrame(f, r)),
  };
}

const KEY_STRIDE: Record<number, number> = { 0: 4, 1: 3, 2: 3, 3: 3, 4: 16 };

function buildAnimation(a: XObject, r: Resolver): XAnimation {
  let frame = "";
  for (const c of a.children) {
    if (!("type" in c)) frame = c.ref;
    else if (c.type === "Frame") frame = c.name;
  }
  const keys = r.children(a, "AnimationKey").map((k): XAnimationKeys => {
    const d = k.data as Data;
    const type = d.keyType as XKeyType;
    const list = d.keys as { time: number; tfkeys: { values: Float32Array } }[];
    const stride = KEY_STRIDE[type] ?? list[0]?.tfkeys.values.length ?? 0;
    const times = new Float64Array(list.length);
    const values = new Float32Array(list.length * stride);
    list.forEach((e, i) => {
      times[i] = e.time;
      values.set(e.tfkeys.values.subarray(0, stride), i * stride);
    });
    return { type, times, values, stride };
  });
  const opt = r.children(a, "AnimationOptions")[0];
  return {
    frame,
    keys,
    options: opt ? { openClosed: (opt.data as Data).openclosed as number, positionQuality: (opt.data as Data).positionquality as number } : undefined,
  };
}

export function buildScene(x: XFile): XScene {
  const r = new Resolver(x);
  const top = x.objects;
  const frames = top.filter((o) => o.type === "Frame");
  const meshes = top.filter((o) => o.type === "Mesh");
  // D3DXLoadMeshHierarchyFromX: a single top-level frame is the root; otherwise a nameless root
  // frame collects all top-level frames and meshes.
  let root: XFrame;
  if (frames.length === 1 && meshes.length === 0) root = buildFrame(frames[0]!, r);
  else {
    root = { name: "", matrix: Float32Array.from(IDENTITY), meshes: meshes.map((m) => buildMesh(m, r)), children: frames.map((f) => buildFrame(f, r)) };
  }
  const tps = top.find((o) => o.type === "AnimTicksPerSecond");
  const sets = top.filter((o) => o.type === "AnimationSet").map((s): XAnimationSet => {
    const animations = r.children(s, "Animation").map((a) => buildAnimation(a, r));
    let length = 0;
    for (const a of animations) for (const k of a.keys) if (k.times.length) length = Math.max(length, k.times[k.times.length - 1]!);
    return { name: s.name, animations, length };
  });
  // Loose top-level Animations form an unnamed set.
  const loose = top.filter((o) => o.type === "Animation");
  if (loose.length) {
    const animations = loose.map((a) => buildAnimation(a, r));
    sets.push({ name: "", animations, length: Math.max(0, ...animations.flatMap((a) => a.keys.map((k) => k.times[k.times.length - 1] ?? 0))) });
  }
  return { root, animationSets: sets, ticksPerSecond: tps ? ((tps.data as Data).AnimTicksPerSecond as number) : 4800 };
}

/** Depth-first list of frames. */
export function frames(root: XFrame): XFrame[] {
  const out: XFrame[] = [];
  const walk = (f: XFrame) => { out.push(f); f.children.forEach(walk); };
  walk(root);
  return out;
}

export { childObjects };
