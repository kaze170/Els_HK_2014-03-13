/**
 * Renderer-facing model: one representation for DirectX .x scenes (xmesh.ts), KSM skinned
 * meshes and KME static meshes (ksm.ts), plus D3DX-style animation sampling.
 *
 * Animation follows ID3DXKeyframedAnimationSet / ID3DXAnimationController:
 *  - per animated frame, scale and translation keys are interpolated linearly and rotation keys
 *    with slerp, then TransformationMatrix = S * R * T;
 *  - frames without a track keep their file matrix;
 *  - loop playback wraps time by the set period (largest key time), in ticks
 *    (seconds * ticksPerSecond);
 *  - Combined = Transformation * parent.Combined; skin palette = BoneOffset * Combined(bone).
 * .x matrix keys are decomposed into S/R/T keys as D3DX does when loading them.
 */
import type { KmeFile, KsmFile, KsmMaterial, FvfLayout } from "../formats/ksm.ts";
import { optimizeKeys, type OptimizeOptions } from "../formats/kacopt.ts";
import type { XFrame, XMesh, XScene } from "../formats/xmesh.ts";
import { frames as xFrames } from "../formats/xmesh.ts";
import { compose, decompose, identity, mul, rotationYawPitchRoll, slerp, type Mat4 } from "./math.ts";

export interface ModelMaterial {
  texture?: string;
  diffuse: [number, number, number, number];
  emissive: [number, number, number, number];
  specular: [number, number, number, number];
  power: number;
}

export interface ModelGroup { material: number; start: number; count: number }

export interface ModelMesh {
  name: string;
  frame: number;
  vertexCount: number;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  /** Optional per-vertex RGBA (0..1), e.g. KME D3DFVF_DIFFUSE. */
  colors?: Float32Array;
  indices: Uint32Array;
  /** Index ranges per material (faces sorted by attribute, like D3DXMESHOPT_ATTRSORT). */
  groups: ModelGroup[];
  materials: ModelMaterial[];
  skin?: {
    bones: { frame: number; offset: Mat4 }[];
    /** 4 influences per vertex, strongest first. */
    joints: Uint16Array;
    weights: Float32Array;
  };
}

export interface ModelFrame { name: string; parent: number; matrix: Mat4 }

export interface KeyTrack { times: Float32Array; values: Float32Array }

export interface Track { frame: number; scales: KeyTrack; rotations: KeyTrack; translations: KeyTrack }

export interface Clip {
  name: string;
  ticksPerSecond: number;
  /** Largest key time (ticks). */
  period: number;
  /** D3DXPLAYBACK_TYPE: 0 loop, 1 once, 2 ping-pong. */
  playback: number;
  tracks: Track[];
}

export interface Model {
  /** Parents always precede children. */
  frames: ModelFrame[];
  /**
   * XSkinMeshProxy::m_apFrameList order: clientOrder[j] = index into `frames` of the client's
   * frame j. KSM: file order; D3DX-loaded .x: SetupFrameList (frame, its siblings, then children).
   * Equipment meshes are bound to the motion skeleton by this index (CopyModelFrameStructure).
   */
  clientOrder?: number[];
  meshes: ModelMesh[];
  clips: Clip[];
  /** Bounding sphere from the file when available. */
  bounds?: { center: [number, number, number]; radius: number };
}

// ---------------------------------------------------------------------------
// Builders

function groupsFromAttributes(indices: ArrayLike<number>, attributes: ArrayLike<number>): { indices: Uint32Array; groups: ModelGroup[] } {
  const faces = attributes.length;
  const order = Array.from({ length: faces }, (_, i) => i).sort((a, b) => attributes[a]! - attributes[b]! || a - b);
  const out = new Uint32Array(faces * 3);
  const groups: ModelGroup[] = [];
  order.forEach((f, k) => {
    out[k * 3] = indices[f * 3]!; out[k * 3 + 1] = indices[f * 3 + 1]!; out[k * 3 + 2] = indices[f * 3 + 2]!;
    const m = attributes[f]!;
    const g = groups[groups.length - 1];
    if (g && g.material === m) g.count += 3;
    else groups.push({ material: m, start: k * 3, count: 3 });
  });
  return { indices: out, groups };
}

function topInfluences(n: number, bones: { vertices: ArrayLike<number>; weights: ArrayLike<number> }[], vertexOf: (i: number) => number, fileVerts: number) {
  const per: { b: number; w: number }[][] = Array.from({ length: fileVerts }, () => []);
  bones.forEach((b, bi) => { for (let k = 0; k < b.vertices.length; k++) per[b.vertices[k]!]?.push({ b: bi, w: b.weights[k]! }); });
  const joints = new Uint16Array(n * 4), weights = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const inf = per[vertexOf(i)] ?? [];
    inf.sort((a, b) => b.w - a.w);
    const used = inf.slice(0, 4);
    // XSkinMeshProxy (after ConvertToIndexedBlendedMesh + CloneMeshFVF to XYZB4|LASTBETA_UBYTE4)
    // stores n-1 weights and XRenderer.fx VS_Skin derives the last as 1 - sum(others).
    // A vertex no bone influences ends up as index 0 with the derived weight 1.
    if (!used.length) { weights[i * 4] = 1; continue; }
    let rest = 1;
    used.forEach((x, k) => {
      joints[i * 4 + k] = x.b;
      const w = k === used.length - 1 ? rest : x.w;
      weights[i * 4 + k] = w;
      rest -= w;
    });
  }
  return { joints, weights };
}

function ksmMaterial(m: KsmMaterial): ModelMaterial {
  const c = (a: Float32Array) => [a[0]!, a[1]!, a[2]!, a[3]!] as [number, number, number, number];
  return { texture: m.texture, diffuse: c(m.diffuse), emissive: c(m.emissive), specular: c(m.specular), power: m.power };
}

function unpackVertices(layout: FvfLayout, n: number, vb: Uint8Array) {
  const dv = new DataView(vb.buffer, vb.byteOffset, vb.byteLength);
  const positions = new Float32Array(n * 3), normals = new Float32Array(n * 3), uvs = new Float32Array(n * 2);
  let colors: Float32Array | undefined = layout.diffuse !== undefined ? new Float32Array(n * 4) : undefined;
  for (let i = 0; i < n; i++) {
    const b = i * layout.stride;
    for (let k = 0; k < 3; k++) positions[i * 3 + k] = dv.getFloat32(b + layout.position + k * 4, true);
    if (layout.normal !== undefined) for (let k = 0; k < 3; k++) normals[i * 3 + k] = dv.getFloat32(b + layout.normal + k * 4, true);
    const t = layout.texcoords[0];
    if (t) { uvs[i * 2] = dv.getFloat32(b + t.offset, true); uvs[i * 2 + 1] = dv.getFloat32(b + t.offset + 4, true); }
    if (colors) {
      const c = dv.getUint32(b + layout.diffuse!, true); // D3DCOLOR ARGB
      colors[i * 4] = ((c >>> 16) & 255) / 255; colors[i * 4 + 1] = ((c >>> 8) & 255) / 255; colors[i * 4 + 2] = (c & 255) / 255; colors[i * 4 + 3] = (c >>> 24) / 255;
    }
  }
  return { positions, normals, uvs, colors };
}

/**
 * `optimize` applies the client's load-time lossy key reduction (`_OptimizeKeys`, kacopt.ts), which
 * KTDXAnimationController runs on every keyframed KAC animation before registering it with D3DX.
 * Pass `false` to sample the keys exactly as stored in the file.
 */
export function modelFromKsm(k: KsmFile, optimize: boolean | OptimizeOptions = true): Model {
  // Parent links from firstChild/sibling; emit in depth-first order so parents precede children.
  const order: number[] = [];
  const parentOf = new Int32Array(k.frames.length).fill(-1);
  const visit = (i: number, parent: number) => {
    for (let c = i; c >= 0; c = k.frames[c]!.sibling) {
      parentOf[c] = parent;
      order.push(c);
      if (k.frames[c]!.firstChild >= 0) visit(k.frames[c]!.firstChild, c);
    }
  };
  if (k.frames.length) { order.push(0); if (k.frames[0]!.firstChild >= 0) visit(k.frames[0]!.firstChild, 0); }
  const remap = new Int32Array(k.frames.length).fill(-1);
  order.forEach((f, i) => (remap[f] = i));
  const frames: ModelFrame[] = order.map((f) => ({ name: k.frames[f]!.name ?? "", parent: parentOf[f]! < 0 ? -1 : remap[parentOf[f]!]!, matrix: k.frames[f]!.matrix }));
  const meshes: ModelMesh[] = [];
  for (const f of order) {
    const mc = k.frames[f]!.mesh;
    if (!mc) continue;
    const v = unpackVertices(mc.layout, mc.numVertices, mc.vertices);
    const { indices, groups } = groupsFromAttributes(mc.indices, mc.attributes);
    const mesh: ModelMesh = { name: mc.name ?? k.frames[f]!.name ?? "", frame: remap[f]!, vertexCount: mc.numVertices, ...v, indices, groups, materials: mc.materials.map(ksmMaterial) };
    if (mc.bones.length) {
      mesh.skin = { bones: mc.bones.map((b) => ({ frame: remap[b.frame]!, offset: b.offset })), ...topInfluences(mc.numVertices, mc.bones, (i) => i, mc.numVertices) };
    }
    meshes.push(mesh);
  }
  const clips: Clip[] = (k.animation?.sets ?? []).map((s) => {
    let period = 0;
    const tracks = s.animations.map((raw): Track => {
      const a = optimize === false ? raw : optimizeKeys(raw, optimize === true ? {} : optimize);
      for (const t of [a.scales, a.rotations, a.translations]) if (t.times.length) period = Math.max(period, t.times[t.times.length - 1]!);
      return { frame: remap[a.frame]!, scales: a.scales, rotations: a.rotations, translations: a.translations };
    });
    return { name: s.name ?? "", ticksPerSecond: s.ticksPerSecond, period, playback: s.playbackType, tracks };
  });
  return { frames, meshes, clips, clientOrder: Array.from(remap), bounds: { center: k.center, radius: k.maxBoundingRadius } };
}

export function modelFromKme(m: KmeFile): Model {
  const v = unpackVertices(m.layout, m.numVertices, m.vertices);
  const { indices, groups } = groupsFromAttributes(m.indices, m.attributes);
  return {
    frames: [{ name: "", parent: -1, matrix: identity() }],
    meshes: [{ name: "", frame: 0, vertexCount: m.numVertices, ...v, indices, groups, materials: m.materials.map(ksmMaterial) }],
    clips: [],
    bounds: { center: m.center, radius: m.radius },
  };
}

function xMeshToModel(mesh: XMesh, frame: number, frameIndex: Map<string, number>): ModelMesh {
  const { indices, groups } = groupsFromAttributes(mesh.indices, mesh.triMaterial);
  const col = (c: { r: number; g: number; b: number; a: number }) => [c.r, c.g, c.b, c.a] as [number, number, number, number];
  const out: ModelMesh = {
    name: mesh.name,
    frame,
    vertexCount: mesh.vertexCount,
    positions: mesh.positions,
    normals: mesh.normals ?? new Float32Array(mesh.vertexCount * 3),
    uvs: mesh.uvs ?? new Float32Array(mesh.vertexCount * 2),
    colors: mesh.colors,
    indices,
    groups,
    materials: mesh.materials.length ? mesh.materials.map((m) => ({ texture: m.texture, diffuse: col(m.diffuse), emissive: col(m.emissive), specular: col(m.specular), power: m.power })) : [{ diffuse: [1, 1, 1, 1], emissive: [0, 0, 0, 0], specular: [0, 0, 0, 0], power: 0 }],
  };
  if (mesh.skin?.bones.length) {
    const bones = mesh.skin.bones.map((b) => ({ frame: frameIndex.get(b.frame) ?? frame, offset: b.offset }));
    out.skin = { bones, ...topInfluences(mesh.vertexCount, mesh.skin.bones, (i) => mesh.source[i]!, mesh.fileVertexCount) };
  }
  return out;
}

/**
 * Rotation keys use the D3DX animation-set convention: the frame matrix is
 * D3DXMatrixRotationQuaternion(conjugate(q)). KAC stores keys exactly as D3DX holds them, and
 * .x rotation keys (stored w, x, y, z) are taken over unchanged; matrix keys are decomposed and
 * conjugated into the same convention. Verified against the bind-pose FrameTransformMatrix /
 * KSMFrame matrix of animated frames at t = 0 (test/render/model.test.ts).
 */
export function modelFromX(scene: XScene): Model {
  const list = xFrames(scene.root);
  const index = new Map<XFrame, number>();
  list.forEach((f, i) => index.set(f, i));
  const byName = new Map<string, number>();
  list.forEach((f, i) => { if (f.name && !byName.has(f.name)) byName.set(f.name, i); });
  const frames: ModelFrame[] = list.map((f) => ({ name: f.name, parent: -1, matrix: f.matrix }));
  list.forEach((f) => f.children.forEach((c) => (frames[index.get(c)!]!.parent = index.get(f)!)));
  const meshes: ModelMesh[] = [];
  list.forEach((f, i) => f.meshes.forEach((m) => meshes.push(xMeshToModel(m, i, byName))));

  const clips: Clip[] = scene.animationSets.map((set) => {
    const tracks: Track[] = [];
    let period = 0;
    for (const a of set.animations) {
      const frame = byName.get(a.frame);
      if (frame === undefined) continue;
      const tr: Track = { frame, scales: emptyTrack(), rotations: emptyTrack(), translations: emptyTrack() };
      for (const k of a.keys) {
        const n = k.times.length;
        const times = Float32Array.from(k.times);
        if (n) period = Math.max(period, k.times[n - 1]!);
        if (k.type === 0) {
          const v = new Float32Array(n * 4);
          for (let i = 0; i < n; i++) {
            v[i * 4] = k.values[i * 4 + 1]!; v[i * 4 + 1] = k.values[i * 4 + 2]!; v[i * 4 + 2] = k.values[i * 4 + 3]!; v[i * 4 + 3] = k.values[i * 4]!;
          }
          tr.rotations = { times, values: v };
        } else if (k.type === 1) tr.scales = { times, values: Float32Array.from(k.values) };
        else if (k.type === 2) tr.translations = { times, values: Float32Array.from(k.values) };
        else if (k.type === 4) {
          const s = new Float32Array(n * 3), r = new Float32Array(n * 4), t = new Float32Array(n * 3);
          for (let i = 0; i < n; i++) {
            const d = decompose(k.values.subarray(i * 16, i * 16 + 16));
            s.set(d.s, i * 3); r.set([-d.q[0], -d.q[1], -d.q[2], d.q[3]], i * 4); t.set(d.t, i * 3);
          }
          tr.scales = { times, values: s };
          tr.rotations = { times: Float32Array.from(times), values: r };
          tr.translations = { times: Float32Array.from(times), values: t };
        }
      }
      tracks.push(tr);
    }
    return { name: set.name, ticksPerSecond: scene.ticksPerSecond, period, playback: 0, tracks };
  });
  return { frames, meshes, clips, clientOrder: setupFrameListOrder(frames) };
}

/** XSkinMeshProxy::SetupFrameList order: push frame, recurse into next sibling, then first child. */
function setupFrameListOrder(frames: ModelFrame[]): number[] {
  const children: number[][] = frames.map(() => []);
  const roots: number[] = [];
  frames.forEach((f, i) => (f.parent < 0 ? roots : children[f.parent]!).push(i));
  const out: number[] = [];
  const visit = (list: number[], k: number) => {
    const f = list[k]!;
    out.push(f);
    if (k + 1 < list.length) visit(list, k + 1);
    if (children[f]!.length) visit(children[f]!, 0);
  };
  if (roots.length) visit(roots, 0);
  return out;
}

/**
 * Combined matrices for an equipment model driven by a motion skeleton, as
 * CKTDGXSkinAnim::CopyModelFrameStructure does: model frame j (client order) takes the skeleton's
 * frame j combined matrix, for j < skeleton frame count. Remaining frames use the model's own
 * hierarchy (their combineMatrix is never written by the client; bind pose is the best stand-in).
 */
export function attachWorld(part: Model, skeleton: Model, skeletonWorld: Float32Array, out?: Float32Array): Float32Array {
  const world = combine(part, sampleLocal(part, undefined, 0), undefined, out);
  const po = part.clientOrder ?? part.frames.map((_, i) => i);
  const so = skeleton.clientOrder ?? skeleton.frames.map((_, i) => i);
  const n = Math.min(po.length, so.length);
  for (let j = 0; j < n; j++) world.set(skeletonWorld.subarray(so[j]! * 16, so[j]! * 16 + 16), po[j]! * 16);
  return world;
}

/**
 * CX2Eqip::OnFrameMove for UT_ATTACH_ANIM / UT_ATTACH_NORMAL items: the item model is its own
 * skin anim (looping m_AniName) whose root matrix (UseDXMatrix) is
 *   Scaling(renderScale) * RotationYawPitchRoll(rot.y, rot.x, rot.z) * Translation(frameOffset) * attachFrame.combineMatrix
 * with the per-UNIT_TYPE scale / rotate / offset from the item templet. Returns that root, or
 * undefined when the owner has no frame of that name (GetCloneFrame: exact, case-sensitive).
 */
export function attachRoot(owner: Model, ownerWorld: Float32Array, frameName: string, scale: ArrayLike<number> = [1, 1, 1], rotate: ArrayLike<number> = [0, 0, 0], offset: ArrayLike<number> = [0, 0, 0]): Mat4 | undefined {
  const f = owner.frames.findIndex((fr) => fr.name === frameName);
  if (f < 0) return undefined;
  const sc = identity(); sc[0] = scale[0]!; sc[5] = scale[1]!; sc[10] = scale[2]!;
  const rot = rotationYawPitchRoll(new Float32Array(16), rotate[1]!, rotate[0]!, rotate[2]!);
  const local = mul(new Float32Array(16), sc, rot);
  local[12] += offset[0]!; local[13] += offset[1]!; local[14] += offset[2]!; // * Translation
  return mul(new Float32Array(16), local, ownerWorld.subarray(f * 16, f * 16 + 16));
}

function emptyTrack(): KeyTrack { return { times: new Float32Array(0), values: new Float32Array(0) }; }

// ---------------------------------------------------------------------------
// Draw list

const HIDDEN_PREFIXES = ["COLLISION", "ATTACK", "Bip01_Footsteps"];
const hiddenFrame = (name: string) => HIDDEN_PREFIXES.some((p) => name.startsWith(p));

/**
 * Meshes in the order CKTDXDeviceXSkinMesh::XSkinMeshProxy::SetupDrawFrameList visits them:
 * the recursion handles a frame, then its next sibling (recursively), then its first child, so a
 * sibling run is drawn left to right before any of their subtrees, which come back in reverse.
 * Frames named COLLISION* / ATTACK* / Bip01_Footsteps* (case-sensitive prefix) are not drawn and
 * neither is anything below them. Static meshes (KME, CKTDXDeviceXMesh) draw everything.
 */
export function skinMeshDrawOrder(model: Model): number[] {
  const children: number[][] = model.frames.map(() => []);
  const roots: number[] = [];
  model.frames.forEach((f, i) => (f.parent < 0 ? roots : children[f.parent]!).push(i));
  const meshesOf: number[][] = model.frames.map(() => []);
  model.meshes.forEach((m, i) => meshesOf[m.frame]!.push(i));
  const out: number[] = [];
  const visit = (list: number[], k: number) => {
    const f = list[k]!;
    const name = model.frames[f]!.name;
    if (meshesOf[f]!.length && !hiddenFrame(name)) out.push(...meshesOf[f]!);
    if (k + 1 < list.length) visit(list, k + 1);
    if (children[f]!.length && !hiddenFrame(name)) visit(children[f]!, 0);
  };
  if (roots.length) visit(roots, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Sampling

/** Position within the clip period for `seconds` of playback (GetPeriodicPosition). */
export function clipTicks(clip: Clip, seconds: number): number {
  const t = seconds * clip.ticksPerSecond;
  const p = clip.period;
  if (p <= 0) return 0;
  switch (clip.playback) {
    case 1: return Math.min(t, p);
    case 2: { const c = t % (2 * p); return c <= p ? c : 2 * p - c; }
    default: return t % p;
  }
}

function sampleVec(track: KeyTrack, stride: number, t: number, out: number[], def: number[]): void {
  const n = track.times.length;
  if (!n) { for (let k = 0; k < stride; k++) out[k] = def[k]!; return; }
  const ts = track.times, v = track.values;
  if (t <= ts[0]! || n === 1) { for (let k = 0; k < stride; k++) out[k] = v[k]!; return; }
  if (t >= ts[n - 1]!) { for (let k = 0; k < stride; k++) out[k] = v[(n - 1) * stride + k]!; return; }
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ts[mid]! <= t) lo = mid; else hi = mid; }
  const f = (t - ts[lo]!) / (ts[hi]! - ts[lo]!);
  if (stride === 4) slerp(out, 0, v, lo * 4, v, hi * 4, f);
  else for (let k = 0; k < stride; k++) out[k] = v[lo * stride + k]! + (v[hi * stride + k]! - v[lo * stride + k]!) * f;
}

/** Local frame matrices for a clip at `ticks` (frames without tracks keep their file matrix). */
export function sampleLocal(model: Model, clip: Clip | undefined, ticks: number, out?: Float32Array): Float32Array {
  const local = out ?? new Float32Array(model.frames.length * 16);
  model.frames.forEach((f, i) => local.set(f.matrix, i * 16));
  if (!clip) return local;
  const s = [1, 1, 1], q = [0, 0, 0, 1], t = [0, 0, 0];
  const m = new Float32Array(16);
  for (const tr of clip.tracks) {
    sampleVec(tr.scales, 3, ticks, s, [1, 1, 1]);
    sampleVec(tr.rotations, 4, ticks, q, [0, 0, 0, 1]);
    q[0] = -q[0]!; q[1] = -q[1]!; q[2] = -q[2]!; // animation-set convention -> matrix
    sampleVec(tr.translations, 3, ticks, t, [0, 0, 0]);
    compose(m, s, q, t);
    local.set(m, tr.frame * 16);
  }
  return local;
}

/** Combined (world) frame matrices: Combined = Local * parent.Combined. */
export function combine(model: Model, local: Float32Array, root?: Mat4, out?: Float32Array): Float32Array {
  const world = out ?? new Float32Array(model.frames.length * 16);
  const tmp = new Float32Array(16);
  model.frames.forEach((f, i) => {
    const l = local.subarray(i * 16, i * 16 + 16);
    if (f.parent < 0) { if (root) { mul(tmp, l, root); world.set(tmp, i * 16); } else world.set(l, i * 16); }
    else { mul(tmp, l, world.subarray(f.parent * 16, f.parent * 16 + 16)); world.set(tmp, i * 16); }
  });
  return world;
}

/** Skin palette for a mesh: BoneOffset * Combined(bone). */
export function skinPalette(mesh: ModelMesh, world: Float32Array, out?: Float32Array): Float32Array {
  const bones = mesh.skin!.bones;
  const pal = out ?? new Float32Array(bones.length * 16);
  const tmp = new Float32Array(16);
  bones.forEach((b, i) => { mul(tmp, b.offset, world.subarray(b.frame * 16, b.frame * 16 + 16)); pal.set(tmp, i * 16); });
  return pal;
}

/** CPU skinning / rigid transform of a mesh into world space (reference path, tools, tests). */
export function deform(mesh: ModelMesh, world: Float32Array): { positions: Float32Array; normals: Float32Array } {
  const n = mesh.vertexCount;
  const P = new Float32Array(n * 3), N = new Float32Array(n * 3);
  const pal = mesh.skin ? skinPalette(mesh, world) : undefined;
  const rigid = world.subarray(mesh.frame * 16, mesh.frame * 16 + 16);
  for (let i = 0; i < n; i++) {
    const x = mesh.positions[i * 3]!, y = mesh.positions[i * 3 + 1]!, z = mesh.positions[i * 3 + 2]!;
    const nx = mesh.normals[i * 3]!, ny = mesh.normals[i * 3 + 1]!, nz = mesh.normals[i * 3 + 2]!;
    let px = 0, py = 0, pz = 0, qx = 0, qy = 0, qz = 0;
    const apply = (m: ArrayLike<number>, o: number, w: number) => {
      px += w * (x * m[o]! + y * m[o + 4]! + z * m[o + 8]! + m[o + 12]!);
      py += w * (x * m[o + 1]! + y * m[o + 5]! + z * m[o + 9]! + m[o + 13]!);
      pz += w * (x * m[o + 2]! + y * m[o + 6]! + z * m[o + 10]! + m[o + 14]!);
      qx += w * (nx * m[o]! + ny * m[o + 4]! + nz * m[o + 8]!);
      qy += w * (nx * m[o + 1]! + ny * m[o + 5]! + nz * m[o + 9]!);
      qz += w * (nx * m[o + 2]! + ny * m[o + 6]! + nz * m[o + 10]!);
    };
    if (pal && mesh.skin) {
      let wsum = 0;
      for (let k = 0; k < 4; k++) { const w = mesh.skin.weights[i * 4 + k]!; if (w) { apply(pal, mesh.skin.joints[i * 4 + k]! * 16, w); wsum += w; } }
      if (wsum === 0) apply(rigid, 0, 1);
    } else apply(rigid, 0, 1);
    P[i * 3] = px; P[i * 3 + 1] = py; P[i * 3 + 2] = pz;
    N[i * 3] = qx; N[i * 3 + 1] = qy; N[i * 3 + 2] = qz;
  }
  return { positions: P, normals: N };
}

/** Load any supported mesh file. */
export async function loadModel(bytes: Uint8Array, opts: { optimizeKeys?: boolean | OptimizeOptions } = {}): Promise<Model> {
  const ksm = await import("../formats/ksm.ts");
  if (ksm.isKsm(bytes)) return modelFromKsm(ksm.parseKsm(bytes), opts.optimizeKeys ?? true);
  if (ksm.isKme(bytes)) return modelFromKme(ksm.parseKme(bytes));
  const { parseXFile } = await import("../formats/xfile.ts");
  const { buildScene } = await import("../formats/xmesh.ts");
  return modelFromX(buildScene(parseXFile(bytes)));
}

/**
 * CKTDGXSkinAnim::MixAnim( other ): register `other`'s animation sets on `model`'s controller
 * (SEPARATION_MOTION: the unit templet's m_GameMotion0 / 1 / 2 under the class motion). D3DX binds
 * an animation to frames by name, so the tracks move onto `model`'s frames by name (frames it lacks
 * drop out); a name `model` already has keeps its own clip (GetAnimationSetByName finds the first).
 * Returns the clip names added.
 */
export function mixClips(model: Model, other: Model): string[] {
  const index = new Map<string, number>();
  model.frames.forEach((f, i) => { if (!index.has(f.name)) index.set(f.name, i); });
  const have = new Set(model.clips.map((c) => c.name));
  const added: string[] = [];
  for (const c of other.clips) {
    if (have.has(c.name)) continue;
    const tracks: Track[] = [];
    for (const t of c.tracks) {
      const f = index.get(other.frames[t.frame]?.name ?? "");
      if (f !== undefined) tracks.push({ ...t, frame: f });
    }
    model.clips.push({ ...c, tracks });
    have.add(c.name);
    added.push(c.name);
  }
  return added;
}
