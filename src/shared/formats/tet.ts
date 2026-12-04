/**
 * .TET: UI texture atlas ("texture element table"), preprocessed form written by
 * CKTDXDeviceTET_Preprocessing::TETProxy::PostProcess (KTDXLIB/KTDXDeviceTET_Preprocessing.*).
 *
 *   KTETFormatHeader { DWORD magic 'TET '; DWORD version 0x100; DWORD numTextureUV }
 *   DWORD keyOffset[num]                       keys sorted by wcscmp (std::map<wstring>)
 *   KTETFormatTextureUV uv[num]                5 x D3DXVECTOR2, in texels
 *   strings: WORD len, UTF-16LE, NUL           keys are upper-cased (MakeUpperCase)
 *
 * The client also accepts the source form (a Lua script calling m_pTEX:AddRect), but the
 * shipped data contains only the preprocessed form.
 */
import { fourcc, KBuffer, lowerBound, wcscmp } from "./kformat.ts";

export const TET_MAGIC = fourcc("TET ");
export const TET_VERSION = 0x100;
const HEADER = 12;
const UV_SIZE = 40;

export interface Vec2 { x: number; y: number }
export interface TexUV {
  leftTop: Vec2;
  rightBottom: Vec2;
  leftBottom: Vec2;
  rightTop: Vec2;
  rectSize: Vec2;
}

export class TetFile {
  private buf: KBuffer;
  readonly count: number;

  /** CKTDXDeviceTET_Preprocessing::OpenFile validation; throws where the client returns false. */
  constructor(bytes: Uint8Array) {
    this.buf = new KBuffer(bytes);
    if (bytes.byteLength < HEADER) throw new Error("TET: truncated header");
    if (this.buf.u32(0) !== TET_MAGIC || this.buf.u32(4) !== TET_VERSION) {
      throw new Error("TET: not a preprocessed TET (Lua source form is not supported)");
    }
    this.count = this.buf.u32(8);
    if (bytes.byteLength < HEADER + this.count * (4 + UV_SIZE)) throw new Error("TET: truncated tables");
  }

  static is(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 8 && new KBuffer(bytes).u32(0) === TET_MAGIC;
  }

  keyAt(i: number): string {
    return i < this.count ? this.buf.string(this.buf.u32(HEADER + 4 * i)) : "";
  }

  uvAt(i: number): TexUV | undefined {
    if (i >= this.count) return undefined;
    const o = HEADER + this.count * 4 + i * UV_SIZE;
    const v = (k: number): Vec2 => ({ x: this.buf.f32(o + k * 8), y: this.buf.f32(o + k * 8 + 4) });
    return { leftTop: v(0), rightBottom: v(1), leftBottom: v(2), rightTop: v(3), rectSize: v(4) };
  }

  /** GetTexUV(key): case-sensitive binary search (callers upper-case keys first). */
  indexOf(key: string): number {
    if (!key) return -1;
    const i = lowerBound(this.count, (j) => wcscmp(this.keyAt(j), key) < 0);
    if (i === this.count || wcscmp(key, this.keyAt(i)) < 0) return -1;
    return i;
  }

  get(key: string): TexUV | undefined {
    const i = this.indexOf(key);
    return i < 0 ? undefined : this.uvAt(i);
  }

  entries(): [string, TexUV][] {
    return Array.from({ length: this.count }, (_, i) => [this.keyAt(i), this.uvAt(i)!]);
  }
}
