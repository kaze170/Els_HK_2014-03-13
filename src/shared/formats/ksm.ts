/**
 * KSM ("Kog Skinned Mesh", .x files starting with 'KSM ') and its embedded KAC animation
 * controller, as read by CKTDXDeviceXSkinMesh::XSkinMeshProxy::LoadKSkinnedMesh,
 * MultiAnimMC::ReadKSM and KTDXAnimationController::ReadFromMemory (KTDXLIB).
 *
 * All structures are #pragma pack(1), little-endian; offsets are absolute within the KSM file,
 * except inside the KAC blob where they are relative to the blob start. Range checks follow
 * KMemoryDeserializer::CheckRange (offset + size <= total, computed in 32-bit arithmetic).
 * Strings are { u32 length; char text[length] } (RetrieveDupString).
 *
 * Load-time processing that the client applies afterwards (key-frame lossy compression
 * `_OptimizeKeys`, mesh optimisation and skinned-mesh conversion) is not done here.
 */

export const KSM_MAGIC = 0x204d534b; // 'KSM '
export const KSM_VERSION = 0x0200;
export const KAC_MAGIC = 0x2043414b; // 'KAC '
export const KAC_VERSION = 0x0100;
export const MAX_FRAME_NUM = 255;

const SIZEOF_KSM_HEADER = 32;
const SIZEOF_KSM_FRAME = 84;
const SIZEOF_KSM_MESHCONTAINER = 56;
const SIZEOF_KSM_MATERIAL = 72;
const SIZEOF_KSM_BONE = 76;
const SIZEOF_KAC_HEADER = 12;
const SIZEOF_KAC_ANIMSET = 20;
const SIZEOF_KAC_KEYFRAMED_SET = 24;
const SIZEOF_KAC_KEYFRAMED_ANIM = 8;
const SIZEOF_KAC_KEY = 5;

export const D3DXMESH_32BIT = 0x001;

export class KsmError extends Error {}

/** KMemoryDeserializer over a byte range. */
class Mem {
  readonly dv: DataView;
  constructor(readonly b: Uint8Array) {
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  get size(): number {
    return this.b.length;
  }
  check(off: number, size: number): boolean {
    return ((off + size) >>> 0) <= this.size && off >= 0;
  }
  access(off: number, size: number, what: string): number {
    if (!this.check(off, size)) throw new KsmError(`ksm: invalid ${what} (offset ${off}, size ${size})`);
    return off;
  }
  u32(o: number): number { return this.dv.getUint32(o, true); }
  i32(o: number): number { return this.dv.getInt32(o, true); }
  f32(o: number): number { return this.dv.getFloat32(o, true); }
  f64(o: number): number { return this.dv.getFloat64(o, true); }
  f32s(o: number, n: number): Float32Array {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = this.f32(o + i * 4);
    return out;
  }
  /** RetrieveDupString: bytes as stored (code page text), decoded as latin1. */
  dupString(off: number, what: string): string {
    this.access(off, 4, what);
    const n = this.u32(off);
    this.access((off + 4) >>> 0, n, what);
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.b[off + 4 + i]!);
    return s;
  }
}

// ---------------------------------------------------------------------------
// FVF

export const D3DFVF = {
  XYZ: 0x002, XYZRHW: 0x004, XYZB1: 0x006, XYZB2: 0x008, XYZB3: 0x00a, XYZB4: 0x00c, XYZB5: 0x00e, XYZW: 0x4002,
  POSITION_MASK: 0x400e, NORMAL: 0x010, PSIZE: 0x020, DIFFUSE: 0x040, SPECULAR: 0x080,
  TEXCOUNT_MASK: 0xf00, TEXCOUNT_SHIFT: 8, LASTBETA_UBYTE4: 0x1000, LASTBETA_D3DCOLOR: 0x8000,
} as const;

export interface FvfLayout {
  stride: number;
  position: number;
  /** Number of blend weights (floats) after the position (XYZBn), including a packed last beta. */
  blendWeights: number;
  normal?: number;
  psize?: number;
  diffuse?: number;
  specular?: number;
  /** Byte offset and float count per texture coordinate set. */
  texcoords: { offset: number; size: number }[];
}

/** Vertex layout for an FVF code; `stride` equals D3DXGetFVFVertexSize. */
export function fvfLayout(fvf: number): FvfLayout {
  let o = 0;
  let blendWeights = 0;
  const pos = fvf & D3DFVF.POSITION_MASK;
  if (pos === D3DFVF.XYZ) o = 12;
  else if (pos === D3DFVF.XYZRHW || pos === D3DFVF.XYZW) o = 16;
  else if (pos >= D3DFVF.XYZB1 && pos <= D3DFVF.XYZB5) {
    blendWeights = (pos - D3DFVF.XYZ) >> 1;
    o = 12 + 4 * blendWeights;
  }
  const L: FvfLayout = { stride: 0, position: 0, blendWeights, texcoords: [] };
  if (fvf & D3DFVF.NORMAL) { L.normal = o; o += 12; }
  if (fvf & D3DFVF.PSIZE) { L.psize = o; o += 4; }
  if (fvf & D3DFVF.DIFFUSE) { L.diffuse = o; o += 4; }
  if (fvf & D3DFVF.SPECULAR) { L.specular = o; o += 4; }
  const nTex = (fvf & D3DFVF.TEXCOUNT_MASK) >> D3DFVF.TEXCOUNT_SHIFT;
  for (let i = 0; i < nTex; i++) {
    const fmt = (fvf >>> (16 + i * 2)) & 3;
    const size = fmt === 0 ? 2 : fmt === 1 ? 3 : fmt === 2 ? 4 : 1;
    L.texcoords.push({ offset: o, size });
    o += size * 4;
  }
  L.stride = o;
  return L;
}

// ---------------------------------------------------------------------------
// KSM

export interface KsmMaterial {
  diffuse: Float32Array; // r g b a
  ambient: Float32Array;
  specular: Float32Array;
  emissive: Float32Array;
  power: number;
  texture?: string;
}

export interface KsmBone {
  offset: Float32Array; // D3DXMATRIX
  frame: number;
  vertices: Uint32Array;
  weights: Float32Array;
}

export interface KsmMeshContainer {
  name?: string;
  fvf: number;
  options: number;
  layout: FvfLayout;
  materials: KsmMaterial[];
  numVertices: number;
  /** Raw vertex buffer (numVertices * layout.stride bytes). */
  vertices: Uint8Array;
  numFaces: number;
  /** Triangle list, 3 * numFaces. */
  indices: Uint16Array | Uint32Array;
  /** Attribute (material) id per face. */
  attributes: Uint32Array;
  bones: KsmBone[];
  numPaletteEntries: number;
}

export interface KsmFrame {
  index: number;
  name?: string;
  matrix: Float32Array;
  boundingRadius: number;
  sibling: number;
  firstChild: number;
  mesh?: KsmMeshContainer;
}

export interface KsmFile {
  center: [number, number, number];
  maxBoundingRadius: number;
  /** frames[0] is the root. */
  frames: KsmFrame[];
  animation?: KacController;
}

function material(m: Mem, o: number): KsmMaterial {
  const tex = m.u32(o + 68);
  return {
    diffuse: m.f32s(o, 4),
    ambient: m.f32s(o + 16, 4),
    specular: m.f32s(o + 32, 4),
    emissive: m.f32s(o + 48, 4),
    power: m.f32(o + 64),
    texture: tex ? m.dupString(tex, "KSMMaterial texture filename") : undefined,
  };
}

function readMeshContainer(m: Mem, off: number, numFrames: number): KsmMeshContainer {
  const o = m.access(off, SIZEOF_KSM_MESHCONTAINER, "KSMMeshContainer");
  const f = (i: number) => m.u32(o + i * 4);
  const [nameOff, fvf, options, numMaterials, materialsOff, numVertices, verticesOff, numFaces, indicesOff, attribsOff, numBones, bonesOff, numPalette] =
    [f(0), f(1), f(2), f(3), f(4), f(5), f(6), f(7), f(8), f(9), f(10), f(11), f(12)];
  const name = nameOff ? m.dupString(nameOff, "KSMMeshContainer name") : undefined;
  if (numMaterials === 0 || materialsOff === 0) throw new KsmError("ksm: mesh container without materials");
  m.access(materialsOff, (SIZEOF_KSM_MATERIAL * numMaterials) >>> 0, "KSMMaterial array");
  const materials = Array.from({ length: numMaterials }, (_, i) => material(m, materialsOff + i * SIZEOF_KSM_MATERIAL));

  const layout = fvfLayout(fvf);
  if (numVertices === 0 || verticesOff === 0) throw new KsmError("ksm: mesh container without vertices");
  const vbytes = (numVertices * layout.stride) >>> 0;
  m.access(verticesOff, vbytes, "KSMMeshContainer vertices");
  const vertices = m.b.slice(verticesOff, verticesOff + vbytes);

  if (numFaces === 0 || indicesOff === 0) throw new KsmError("ksm: mesh container without faces");
  const idx32 = (options & D3DXMESH_32BIT) !== 0;
  const isz = idx32 ? 4 : 2;
  m.access(indicesOff, (numFaces * 3 * isz) >>> 0, "KSMMeshContainer indices");
  const indices = idx32 ? new Uint32Array(numFaces * 3) : new Uint16Array(numFaces * 3);
  for (let i = 0; i < numFaces * 3; i++) indices[i] = idx32 ? m.u32(indicesOff + i * 4) : m.dv.getUint16(indicesOff + i * 2, true);

  if (attribsOff === 0) throw new KsmError("ksm: mesh container without attributes");
  m.access(attribsOff, (numFaces * 4) >>> 0, "KSMMeshContainer attributes");
  const attributes = new Uint32Array(numFaces);
  for (let i = 0; i < numFaces; i++) attributes[i] = m.u32(attribsOff + i * 4);

  const bones: KsmBone[] = [];
  if (numBones > 0) {
    if (bonesOff === 0) throw new KsmError("ksm: invalid bones offset");
    m.access(bonesOff, (numBones * SIZEOF_KSM_BONE) >>> 0, "KSMBone array");
    for (let i = 0; i < numBones; i++) {
      const b = bonesOff + i * SIZEOF_KSM_BONE;
      const frame = m.i32(b + 64);
      if (frame < 0 || frame >= numFrames) throw new KsmError("ksm: invalid bone frame index");
      const n = m.u32(b + 68);
      const io = m.u32(b + 72);
      const vertices = new Uint32Array(n);
      const weights = new Float32Array(n);
      if (n > 0) {
        if (io === 0) throw new KsmError("ksm: invalid influences offset");
        m.access(io, (8 * n) >>> 0, "KSMBone influences");
        for (let k = 0; k < n; k++) {
          vertices[k] = m.u32(io + k * 4);
          weights[k] = m.f32(io + n * 4 + k * 4);
        }
      }
      bones.push({ offset: m.f32s(b, 16), frame, vertices, weights });
    }
  }
  return { name, fvf, options, layout, materials, numVertices, vertices, numFaces, indices, attributes, bones, numPaletteEntries: numBones > 0 ? numPalette : 0 };
}

export function isKsm(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x4b && b[1] === 0x53 && b[2] === 0x4d && b[3] === 0x20;
}

export function parseKsm(bytes: Uint8Array): KsmFile {
  const m = new Mem(bytes);
  m.access(0, SIZEOF_KSM_HEADER, "KSMHeader");
  if (m.u32(0) !== KSM_MAGIC) throw new KsmError("ksm: bad magic");
  if (m.u32(4) !== KSM_VERSION) throw new KsmError("ksm: bad version");
  const acOff = m.u32(8);
  const center: [number, number, number] = [m.f32(12), m.f32(16), m.f32(20)];
  const maxBoundingRadius = m.f32(24);
  const n = m.u32(28);
  if (n > MAX_FRAME_NUM) throw new KsmError("ksm: too many frames");
  m.access(SIZEOF_KSM_HEADER, n * SIZEOF_KSM_FRAME, "KSMFrame array");

  const frames: KsmFrame[] = [];
  for (let i = 0; i < n; i++) {
    const o = SIZEOF_KSM_HEADER + i * SIZEOF_KSM_FRAME;
    const nameOff = m.u32(o);
    frames.push({
      index: i,
      name: nameOff ? m.dupString(nameOff, "KSMFrame name") : undefined,
      matrix: m.f32s(o + 4, 16),
      boundingRadius: m.f32(o + 68),
      sibling: m.i32(o + 76),
      firstChild: m.i32(o + 80),
    });
  }
  // Tree validation: frame 0 unreferenced, every other frame referenced exactly once.
  const refs = new Uint32Array(Math.max(n, 1));
  for (const f of frames) {
    for (const link of [f.sibling, f.firstChild]) {
      if (link < 0) continue;
      if (link >= n) throw new KsmError("ksm: frame link out of range");
      refs[link]!++;
    }
  }
  if (n > 0 && refs[0] !== 0) throw new KsmError("ksm: root frame is referenced");
  for (let i = 1; i < n; i++) if (refs[i] !== 1) throw new KsmError("ksm: frame hierarchy is not a tree");

  for (let i = 0; i < n; i++) {
    const mc = m.u32(SIZEOF_KSM_HEADER + i * SIZEOF_KSM_FRAME + 72);
    if (mc) frames[i]!.mesh = readMeshContainer(m, mc, n);
  }

  let animation: KacController | undefined;
  if (acOff) {
    const size = (m.size - acOff) >>> 0;
    m.access(acOff, size, "animation controller");
    animation = parseKac(bytes.subarray(acOff, acOff + size), n);
  }
  return { center, maxBoundingRadius, frames, animation };
}

/** Children of a frame, following firstChild / sibling links. */
export function ksmChildren(k: KsmFile, f: KsmFrame): KsmFrame[] {
  const out: KsmFrame[] = [];
  for (let i = f.firstChild; i >= 0; i = k.frames[i]!.sibling) out.push(k.frames[i]!);
  return out;
}

// ---------------------------------------------------------------------------
// KAC

export const enum KacSetType {
  Keyframed = 0,
  Compressed = 1,
}

/** Key track: times[i] and values[i*stride .. +stride]. Quaternions are D3DXQUATERNION x,y,z,w. */
export interface KacTrack { times: Float32Array; values: Float32Array }

export interface KacAnimation {
  frame: number;
  scales: KacTrack; // stride 3
  translations: KacTrack; // stride 3
  rotations: KacTrack; // stride 4
}

export interface KacAnimationSet {
  name?: string;
  type: KacSetType;
  ticksPerSecond: number;
  /** D3DXPLAYBACK_TYPE: 0 loop, 1 once, 2 ping-pong. */
  playbackType: number;
  animations: KacAnimation[];
  /** For compressed sets: the D3DX compressed animation buffer (opaque). */
  compressed?: Uint8Array;
}

export interface KacController {
  version: number;
  sets: KacAnimationSet[];
}

const KEYTYPE = {
  XS: 1, YS: 2, ZS: 4, XT: 8, YT: 16, ZT: 32, ROT: 64, NOCHANGE_NOKEY: 128,
} as const;

/** _UnpackKeys: delta-packed SRT keys. */
export function unpackKeys(m: Mem, off: number, numKeys: number, size: number): Omit<KacAnimation, "frame"> {
  const tmp = (size - SIZEOF_KAC_KEY * numKeys) >>> 0;
  const dataSize = Math.floor(tmp / 4);
  if (dataSize * 4 !== tmp) throw new KsmError("kac: invalid packed keys format");
  const fdata = off + SIZEOF_KAC_KEY * numKeys;
  let sx = 1, sy = 1, sz = 1, tx = 0, ty_ = 0, tz = 0, qx = 0, qy = 0, qz = 0, qw = 1;
  const st = new Float32Array(numKeys), sv = new Float32Array(numKeys * 3);
  const tt = new Float32Array(numKeys), tv = new Float32Array(numKeys * 3);
  const rt = new Float32Array(numKeys), rv = new Float32Array(numKeys * 4);
  let ns = 0, nt = 0, nr = 0;
  let idx = 0;
  const next = () => {
    // The client only ASSERTs on overrun (debug builds); bound it here and fail below.
    if (idx >= dataSize) { idx++; return 0; }
    return m.f32(fdata + 4 * idx++);
  };
  for (let k = 0; k < numKeys; k++) {
    const time = m.f32(off + k * SIZEOF_KAC_KEY);
    const ty = m.b[off + k * SIZEOF_KAC_KEY + 4]!;
    if (ty & KEYTYPE.XS) sx = next();
    if (ty & KEYTYPE.YS) sy = next();
    if (ty & KEYTYPE.ZS) sz = next();
    if (ty & KEYTYPE.XT) tx = next();
    if (ty & KEYTYPE.YT) ty_ = next();
    if (ty & KEYTYPE.ZT) tz = next();
    if (ty & KEYTYPE.ROT) { qx = next(); qy = next(); qz = next(); qw = next(); }
    const keyAll = !(ty & KEYTYPE.NOCHANGE_NOKEY);
    if (keyAll || ty & (KEYTYPE.XS | KEYTYPE.YS | KEYTYPE.ZS)) { st[ns] = time; sv.set([sx, sy, sz], ns++ * 3); }
    if (keyAll || ty & (KEYTYPE.XT | KEYTYPE.YT | KEYTYPE.ZT)) { tt[nt] = time; tv.set([tx, ty_, tz], nt++ * 3); }
    if (keyAll || ty & KEYTYPE.ROT) { rt[nr] = time; rv.set([qx, qy, qz, qw], nr++ * 4); }
  }
  const out: Omit<KacAnimation, "frame"> = {
    scales: { times: st.slice(0, ns), values: sv.slice(0, ns * 3) },
    translations: { times: tt.slice(0, nt), values: tv.slice(0, nt * 3) },
    rotations: { times: rt.slice(0, nr), values: rv.slice(0, nr * 4) },
  };
  if (idx !== dataSize) throw new KsmError("kac: invalid packed keys format");
  return out;
}

function readAnimationSet(m: Mem, off: number, numFrames: number): KacAnimationSet {
  m.access(off, SIZEOF_KAC_ANIMSET, "KACAnimationSet");
  const nameOff = m.u32(off);
  const type = m.u32(off + 4);
  const ticksPerSecond = m.f64(off + 8);
  const playbackType = m.u32(off + 16);
  if (type === KacSetType.Keyframed) {
    m.access(off, SIZEOF_KAC_KEYFRAMED_SET, "KACKeyframedAnimationSet");
    const numAnims = m.u32(off + 20);
    m.access(off, (SIZEOF_KAC_KEYFRAMED_SET + 4 * numAnims) >>> 0, "KACKeyframedAnimationSet sizes");
    const name = nameOff ? m.dupString(nameOff, "KACAnimationSet name") : undefined;
    let p = off + SIZEOF_KAC_KEYFRAMED_SET + 4 * numAnims;
    const animations: KacAnimation[] = [];
    for (let a = 0; a < numAnims; a++) {
      const size = m.u32(off + SIZEOF_KAC_KEYFRAMED_SET + 4 * a);
      m.access(p, size, "KACKeyframedAnimation");
      const frame = m.i32(p);
      if (!(frame >= 0 && frame < numFrames)) throw new KsmError("kac: invalid frame index");
      const numKeys = m.u32(p + 4);
      animations.push({ frame, ...unpackKeys(m, p + SIZEOF_KAC_KEYFRAMED_ANIM, numKeys, size - SIZEOF_KAC_KEYFRAMED_ANIM) });
      p = (p + size) >>> 0;
    }
    return { name, type, ticksPerSecond, playbackType, animations };
  }
  if (type === KacSetType.Compressed) {
    m.access(off, 24, "KACCompressedAnimationSet");
    const n = m.u32(off + 20);
    m.access(off + 24, n, "KACCompressedAnimationSet data");
    const name = nameOff ? m.dupString(nameOff, "KACAnimationSet name") : undefined;
    return { name, type, ticksPerSecond, playbackType, animations: [], compressed: m.b.slice(off + 24, off + 24 + n) };
  }
  throw new KsmError(`kac: unknown animation set type ${type}`);
}

export function parseKac(bytes: Uint8Array, numFrames: number): KacController {
  const m = new Mem(bytes);
  m.access(0, SIZEOF_KAC_HEADER, "KACHeader");
  if (m.u32(0) !== KAC_MAGIC) throw new KsmError("kac: bad magic");
  const version = m.u32(4);
  if (version > KAC_VERSION) throw new KsmError("kac: bad version");
  const numSets = m.u32(8);
  if (numSets === 0) throw new KsmError("kac: no animation sets");
  // The client range-checks only 4 * sizeof(DWORD) bytes here regardless of the set count.
  m.access(SIZEOF_KAC_HEADER, 16, "KAC animation set offsets");
  const sets: KacAnimationSet[] = [];
  for (let i = 0; i < numSets; i++) sets.push(readAnimationSet(m, m.u32(SIZEOF_KAC_HEADER + 4 * i), numFrames));
  return { version, sets };
}

// ---------------------------------------------------------------------------
// KME ("Kog Mesh", .y files starting with 'KME '): CKTDXDeviceXMesh::XMeshProxy::LoadKMEMesh.

export const KME_MAGIC = 0x20454d4b; // 'KME '
export const KME_VERSION = 0x0200;
/** D3DFVF_MESHVERTEX = XYZ | NORMAL | DIFFUSE | TEX1 (36 bytes). */
export const D3DFVF_MESHVERTEX = D3DFVF.XYZ | D3DFVF.NORMAL | D3DFVF.DIFFUSE | 0x100;
const SIZEOF_KME_HEADER = 60;

export interface KmeFile {
  fvf: number;
  options: number;
  layout: FvfLayout;
  materials: KsmMaterial[];
  numVertices: number;
  vertices: Uint8Array;
  numFaces: number;
  indices: Uint16Array | Uint32Array;
  attributes: Uint32Array;
  center: [number, number, number];
  radius: number;
}

export function isKme(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x4b && b[1] === 0x4d && b[2] === 0x45 && b[3] === 0x20;
}

/**
 * The client then welds (zero epsilons) and optimises (ATTRSORT | VERTEXCACHE) the mesh; that
 * changes vertex/face order only, not the rendered result.
 */
export function parseKme(bytes: Uint8Array): KmeFile {
  const m = new Mem(bytes);
  m.access(0, SIZEOF_KME_HEADER, "KMEHeader");
  const f = (i: number) => m.u32(i * 4);
  if (f(0) !== KME_MAGIC) throw new KsmError("kme: bad magic");
  if (f(1) !== KME_VERSION) throw new KsmError("kme: bad version");
  const [fvf, options, numMaterials, materialsOff, numVertices, verticesOff, numFaces, indicesOff, attribsOff] = [f(2), f(3), f(4), f(5), f(6), f(7), f(8), f(9), f(10)];
  if (fvf !== D3DFVF_MESHVERTEX) throw new KsmError("kme: unexpected FVF");
  if (numMaterials === 0 || materialsOff === 0) throw new KsmError("kme: no materials");
  if (numVertices === 0 || verticesOff === 0) throw new KsmError("kme: no vertices");
  if (numFaces === 0 || indicesOff === 0) throw new KsmError("kme: no faces");
  if (attribsOff === 0) throw new KsmError("kme: no attributes");
  const center: [number, number, number] = [m.f32(44), m.f32(48), m.f32(52)];
  const radius = m.f32(56);
  m.access(materialsOff, (SIZEOF_KSM_MATERIAL * numMaterials) >>> 0, "KMEMaterial array");
  const materials = Array.from({ length: numMaterials }, (_, i) => material(m, materialsOff + i * SIZEOF_KSM_MATERIAL));
  const layout = fvfLayout(fvf);
  const vbytes = (numVertices * layout.stride) >>> 0;
  m.access(verticesOff, vbytes, "KME vertices");
  const idx32 = (options & D3DXMESH_32BIT) !== 0;
  m.access(indicesOff, (numFaces * 3 * (idx32 ? 4 : 2)) >>> 0, "KME indices");
  const indices = idx32 ? new Uint32Array(numFaces * 3) : new Uint16Array(numFaces * 3);
  for (let i = 0; i < numFaces * 3; i++) indices[i] = idx32 ? m.u32(indicesOff + i * 4) : m.dv.getUint16(indicesOff + i * 2, true);
  m.access(attribsOff, (numFaces * 4) >>> 0, "KME attributes");
  const attributes = new Uint32Array(numFaces);
  for (let i = 0; i < numFaces; i++) attributes[i] = m.u32(attribsOff + i * 4);
  return { fvf, options, layout, materials, numVertices, vertices: bytes.slice(verticesOff, verticesOff + vbytes), numFaces, indices, attributes, center, radius };
}

export type { Mem as KsmMemory };
