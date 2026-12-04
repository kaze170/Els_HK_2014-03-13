/**
 * .xet: per-mesh texture/animation override table for XMesh/XSkinMesh, preprocessed form
 * written by CKTDXDeviceXET_Preprocessing::XETProxy::PostProcess
 * (KTDXLIB/KTDXDeviceXET_Preprocessing.*). Packed, little-endian:
 *
 *   header (36 bytes): magic 'XET ', version 0x100, numChangeTexture, numAniData,
 *                      numAniEventTexChange, multiStage1 {blendTex, colorOP}, multiStage2
 *   ChangeTexture  { orgTex, changeTex }                      x numChangeTexture
 *   AniData        { aniName, transition f32, maxTime f32, WORD numEvents, WORD firstEvent }
 *   AniTexChangeEvent { orgTex, changeTex, start f32, end f32 }
 *   strings (WORD len + UTF-16LE + NUL)
 *
 * Texture names are upper-cased; animation names keep their case, yet every lookup uses
 * _wcsicmp over arrays sorted case-sensitively, exactly like the client (so a lookup can miss
 * when names differ only around the case-folding boundary; this is reproduced, not fixed).
 */
import { fourcc, KBuffer, lowerBound, wcsicmp } from "./kformat.ts";

export const XET_MAGIC = fourcc("XET ");
export const XET_VERSION = 0x100;
const HEADER = 36;
const CHANGE_TEX = 8, ANI_DATA = 16, ANI_EVENT = 16;

export interface XetMultiStage { blendTex: string; colorOp: number }
export interface XetAniData {
  index: number;
  name: string;
  transitionTime: number;
  aniMaxTime: number;
  numEvents: number;
  firstEvent: number;
}
export interface XetAniEvent { orgTex: string; changeTex: string; start: number; end: number }

export class XetFile {
  private buf: KBuffer;
  readonly numChangeTexture: number;
  readonly numAniData: number;
  readonly numAniEvent: number;
  readonly multiStage1: XetMultiStage;
  readonly multiStage2: XetMultiStage;

  constructor(bytes: Uint8Array) {
    const b = (this.buf = new KBuffer(bytes));
    if (bytes.byteLength < HEADER) throw new Error("XET: truncated header");
    if (b.u32(0) !== XET_MAGIC || b.u32(4) !== XET_VERSION) {
      throw new Error("XET: not a preprocessed XET (Lua source form is not supported)");
    }
    this.numChangeTexture = b.u32(8);
    this.numAniData = b.u32(12);
    this.numAniEvent = b.u32(16);
    this.multiStage1 = { blendTex: b.string(b.u32(20)), colorOp: b.u32(24) };
    this.multiStage2 = { blendTex: b.string(b.u32(28)), colorOp: b.u32(32) };
    if (bytes.byteLength < this.fixedPartSize) throw new Error("XET: truncated tables");
  }

  static is(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 8 && new KBuffer(bytes).u32(0) === XET_MAGIC;
  }

  private get aniDataOffset(): number {
    return HEADER + this.numChangeTexture * CHANGE_TEX;
  }
  private get aniEventOffset(): number {
    return this.aniDataOffset + this.numAniData * ANI_DATA;
  }
  get fixedPartSize(): number {
    return this.aniEventOffset + this.numAniEvent * ANI_EVENT;
  }

  changeTextureAt(i: number): { orgTex: string; changeTex: string } {
    const o = HEADER + i * CHANGE_TEX;
    return { orgTex: this.buf.string(this.buf.u32(o)), changeTex: this.buf.string(this.buf.u32(o + 4)) };
  }

  aniDataAt(i: number): XetAniData {
    const o = this.aniDataOffset + i * ANI_DATA, b = this.buf;
    return {
      index: i,
      name: b.string(b.u32(o)),
      transitionTime: b.f32(o + 4),
      aniMaxTime: b.f32(o + 8),
      numEvents: b.u16(o + 12),
      firstEvent: b.u16(o + 14),
    };
  }

  aniEventAt(i: number): XetAniEvent {
    const o = this.aniEventOffset + i * ANI_EVENT, b = this.buf;
    return { orgTex: b.string(b.u32(o)), changeTex: b.string(b.u32(o + 4)), start: b.f32(o + 8), end: b.f32(o + 12) };
  }
  private aniEventOrgOffset(i: number): number {
    return this.buf.u32(this.aniEventOffset + i * ANI_EVENT);
  }

  /** FindChangeTextureIndex */
  findChangeTexture(tex: string): number {
    if (!tex) return -1;
    const n = this.numChangeTexture;
    const i = lowerBound(n, (j) => wcsicmp(this.changeTextureAt(j).orgTex, tex) < 0);
    if (i === n || wcsicmp(tex, this.changeTextureAt(i).orgTex) < 0) return -1;
    return i;
  }

  /** The replacement texture for `tex`, if any (CKTDXDeviceXMesh change-texture lookup). */
  changeTexture(tex: string): string | undefined {
    const i = this.findChangeTexture(tex);
    return i < 0 ? undefined : this.changeTextureAt(i).changeTex;
  }

  /** FindAniDataIndex */
  findAniData(name: string): number {
    if (!name) return -1;
    const n = this.numAniData;
    const i = lowerBound(n, (j) => wcsicmp(this.aniDataAt(j).name, name) < 0);
    if (i === n || wcsicmp(name, this.aniDataAt(i).name) < 0) return -1;
    return i;
  }

  /** FindAniTexChangeEventIndex: absolute event index active at `time` for texture `tex`. */
  findAniTexChangeEvent(ani: XetAniData, time: number, tex: string): number {
    if (!tex || ani.numEvents === 0) return -1;
    if (ani.firstEvent >= this.numAniEvent || ani.firstEvent + ani.numEvents > this.numAniEvent) return -1;
    const base = ani.firstEvent, end = base + ani.numEvents;
    let i = base + lowerBound(ani.numEvents, (j) => wcsicmp(this.aniEventAt(base + j).orgTex, tex) < 0);
    if (i === end || wcsicmp(tex, this.aniEventAt(i).orgTex) < 0) return -1;
    // XET strings are pooled (AppendWideString(bShort, bNoMap=false)), so events for the same
    // texture share one string offset; the client scans that run by offset equality.
    const org = this.aniEventOrgOffset(i);
    for (; i < end && this.aniEventOrgOffset(i) === org; i++) {
      const e = this.aniEventAt(i);
      const t = Math.fround(time);
      if (e.start <= t && e.end > t) return i;
    }
    return -1;
  }

  toJSON() {
    return {
      changeTexture: Array.from({ length: this.numChangeTexture }, (_, i) => this.changeTextureAt(i)),
      aniData: Array.from({ length: this.numAniData }, (_, i) => {
        const a = this.aniDataAt(i);
        return { ...a, events: Array.from({ length: a.numEvents }, (_, k) => this.aniEventAt(a.firstEvent + k)) };
      }),
      multiStage1: this.multiStage1,
      multiStage2: this.multiStage2,
    };
  }
}

/**
 * The XETs bound to one model of a CKTDGXSkinAnim (AddModelXSkinMesh / SetAnimXSkinMesh):
 *   aniXet     per-model AniXET → m_pModelAniDataList[i] = aniXet.GetAniData(nowAnimName)
 *   texChange  per-model TexChange XET
 *   animAniXet the skin anim's own AniXET (m_pAnimAniXET), consulted only when neither of the above
 */
export interface XetBinding { aniXet?: XetFile; texChange?: XetFile; animAniXet?: XetFile }

/**
 * CKTDGXRenderer::_SetNowTexture, stage 0: the texture actually drawn for material texture `org`.
 * `loaded(name)` says whether OpenTexture(name) succeeded; a change texture that failed to load
 * is NULL in the client's m_vecTexture and falls back exactly like a missing entry.
 * `time` is GetNowAnimationTime(): seconds into the current animation (restarts on loop).
 */
export function resolveStage0Texture(org: string, b: XetBinding, animName: string, time: number, loaded: (name: string) => boolean): string {
  if (!org) return org;
  const tex = (name: string | undefined) => (name && loaded(name) ? name : undefined);
  const aniTexture = (xet: XetFile, ani: XetAniData) => {
    const e = xet.findAniTexChangeEvent(ani, time, org);
    return e < 0 ? undefined : tex(xet.aniEventAt(e).changeTex);
  };
  const aniIdx = b.aniXet ? b.aniXet.findAniData(animName) : -1;
  let result: string | undefined;
  if (aniIdx >= 0) result = aniTexture(b.aniXet!, b.aniXet!.aniDataAt(aniIdx)) ?? org;
  if (b.texChange) {
    if (result !== undefined) result = tex(b.texChange.changeTexture(result)) ?? result;
    else result = tex(b.texChange.changeTexture(org)) ?? org;
  }
  if (aniIdx < 0 && !b.texChange) {
    const a = b.animAniXet ? b.animAniXet.findAniData(animName) : -1;
    result = a >= 0 ? aniTexture(b.animAniXet!, b.animAniXet!.aniDataAt(a)) ?? org : org;
  }
  return result ?? org;
}

/** Every texture a binding can switch to (to preload before drawing). */
export function xetTextureNames(b: XetBinding): string[] {
  const out = new Set<string>();
  for (const x of [b.aniXet, b.texChange, b.animAniXet]) {
    if (!x) continue;
    for (let i = 0; i < x.numChangeTexture; i++) { const t = x.changeTextureAt(i).changeTex; if (t) out.add(t); }
    for (let i = 0; i < x.numAniEvent; i++) { const t = x.aniEventAt(i).changeTex; if (t) out.add(t); }
  }
  return [...out];
}
