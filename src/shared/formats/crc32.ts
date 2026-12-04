/**
 * CRC-32 (reflected, polynomial 0x04C11DB7) and the KOG "XORCRC" stream cipher.
 *
 * Port of KTDXLIB/CRC_32.h and KTDXLIB/KTDXCommonFunc.h::XORCRCDecrypt
 * (X2OPTIMIZE_ENFORCE_IMPORTANT_DATA_ENCRYPTION). The cipher chains every byte
 * through the CRC state, seeded by a CRC over (lowercased filename + byte size).
 */

export const CRC32_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** Plain CRC-32 as computed by CRC_32::Calculate (no final xor applied by caller unless desired). */
export function crc32Update(crc: number, data: Uint8Array): number {
  for (let i = 0; i < data.length; i++) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ data[i]) & 0xff];
  return crc >>> 0;
}

// KTDXCommonFunc.h key constants used by XORCRCDecrypt / XORDecrypt.
const XOR_KEY14 = 0xcf4235de;
const XOR_KEY22 = 0xde34bd78;
const XOR_KEY30 = 0xcc3d4ffb;
const XOR_KEY40 = 0x52b34a75;
const XOR_KEY42 = 0x593cdeaf;
const XOR_KEY49 = 0x38d2dfa4;

const KEY_SIZE = 20;
/** abyXORKey1 = { KEY30, KEY42, KEY14, KEY22, KEY40 } ^ KEY49, little-endian bytes. */
const BASE_KEY: Uint8Array = (() => {
  const k = new Uint8Array(KEY_SIZE);
  const dv = new DataView(k.buffer);
  [XOR_KEY30, XOR_KEY42, XOR_KEY14, XOR_KEY22, XOR_KEY40].forEach((v, i) =>
    dv.setUint32(i * 4, (v ^ XOR_KEY49) >>> 0, true),
  );
  return k;
})();

/**
 * Mirrors the prefix construction of XORCRCDecrypt: every UTF-16 code unit of the
 * lowercased filename contributes its low byte and (only if non-zero) its high byte,
 * followed by the little-endian bytes of the buffer size until it becomes zero.
 */
function buildPrefix(fileName: string, size: number): number[] {
  const out: number[] = [];
  const n = Math.min(260 /* MAX_PATH */, fileName.length);
  for (let i = 0; i < n; i++) {
    // std::tolower(wchar_t, std::locale("C")) only folds ASCII A-Z.
    let u = fileName.charCodeAt(i);
    if (u >= 0x41 && u <= 0x5a) u += 0x20;
    out.push(u & 0xff);
    if (u >> 8) out.push((u >> 8) & 0xff);
  }
  let s = size >>> 0;
  for (let i = 0; i < 4 && s !== 0; i++) {
    out.push(s & 0xff);
    s >>>= 8;
  }
  return out;
}

/** In-place XORCRC decryption. `fileName` is the bare member name as passed to the loader. */
export function xorCrcDecrypt(buf: Uint8Array, fileName: string): Uint8Array {
  if (buf.length === 0 || fileName.length === 0) return buf;
  const prefix = buildPrefix(fileName, buf.length);
  let crc = 0xffffffff;
  for (let i = 0; i < prefix.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ prefix[i] ^ BASE_KEY[i % KEY_SIZE]) & 0xff];
  }
  const rot = prefix.length % KEY_SIZE;
  const key = new Uint8Array(KEY_SIZE);
  for (let i = 0; i < KEY_SIZE; i++) key[i] = BASE_KEY[(i + rot) % KEY_SIZE];

  let xi = 0;
  for (let i = 0; i < buf.length; i++) {
    const comp = (crc & 0xff) ^ key[xi];
    const stored = buf[i] ^ 0xff ^ comp;
    const enc = CRC32_TABLE[stored];
    buf[i] = (enc & 0xff) ^ comp;
    crc = ((crc >>> 8) ^ ((enc & 0xffffff00) | stored)) >>> 0;
    if (++xi === KEY_SIZE) xi = 0;
  }
  return buf;
}

/**
 * Legacy XORDecrypt (non-CRC) from KTDXCommonFunc.h, applied on 4-byte words
 * with key index cycling. Kept for completeness (Algorithm="1" members, if any).
 */
export function xorDecryptLegacy(src: Uint8Array): Uint8Array {
  const keys = [XOR_KEY30, XOR_KEY42, XOR_KEY14, XOR_KEY22, XOR_KEY40];
  const out = new Uint8Array(src);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let ki = 0;
  let i = 0;
  for (; i + 4 <= out.length; i += 4) {
    dv.setInt32(i, dv.getInt32(i, true) ^ (keys[ki] ^ XOR_KEY49), true);
    if (++ki >= keys.length) ki = 0;
  }
  // Trailing partial word: XOR with the low bytes of the current key (little-endian).
  const k = (keys[ki] ^ XOR_KEY49) >>> 0;
  for (let j = 0; i < out.length; i++, j++) out[i] ^= (k >>> (8 * j)) & 0xff;
  return out;
}
