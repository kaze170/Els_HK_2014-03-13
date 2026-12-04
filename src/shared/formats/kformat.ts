/**
 * Helpers shared by the preprocessed KTDX binary formats (TET/XET), which are produced by
 * KFileSerializer: little-endian, packed structs, strings stored as
 * WORD length (in UTF-16 units) + UTF-16LE text + UTF-16 NUL.
 */

export function fourcc(s: string): number {
  return (s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24)) >>> 0;
}

export class KBuffer {
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get size(): number {
    return this.bytes.byteLength;
  }
  u16(o: number): number {
    return this.view.getUint16(o, true);
  }
  u32(o: number): number {
    return this.view.getUint32(o, true);
  }
  f32(o: number): number {
    return this.view.getFloat32(o, true);
  }

  /**
   * GetString(dwOffset) exactly as CKTDXDeviceTET/XET_Preprocessing implement it, including the
   * byte-vs-character bounds check (`offset + 2 + length + 1 <= size`) and the NUL check on
   * pwszString[length]; any failure yields "".
   */
  string(offset: number): string {
    if (offset === 0) return "";
    if (offset + 2 > this.size) return "";
    const len = this.u16(offset);
    if (len === 0) return "";
    if (offset + 2 + len + 1 > this.size) return "";
    const end = offset + 2 + len * 2;
    // Reading pwszString[len] past the buffer is undefined in C++; treat it as invalid.
    if (end + 2 > this.size || this.u16(end) !== 0) return "";
    let s = "";
    for (let o = offset + 2; o < end; o += 2) s += String.fromCharCode(this.u16(o));
    return s;
  }
}

/** wcscmp: UTF-16 code unit order. */
export function wcscmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** MSVC _wcsicmp in the "C" locale: only ASCII A-Z fold (to lower case). */
export function wcsicmp(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x >= 0x41 && x <= 0x5a) x += 0x20;
    if (y >= 0x41 && y <= 0x5a) y += 0x20;
    if (x !== y) return x - y;
  }
  return a.length - b.length;
}

/** std::lower_bound over [0, count) with a less(index, key) predicate. */
export function lowerBound(count: number, less: (i: number) => boolean): number {
  let first = 0, len = count;
  while (len > 0) {
    const half = len >>> 1, mid = first + half;
    if (less(mid)) {
      first = mid + 1;
      len -= half + 1;
    } else len = half;
  }
  return first;
}

/** MakeUpperCase (KTDXCommonFunc.h): towupper per unit; MSVC's "C" locale folds only a-z. */
export function makeUpperCase(s: string): string {
  return s.replace(/[a-z]+/g, (m) => m.toUpperCase());
}
