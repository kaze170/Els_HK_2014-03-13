/**
 * KOG "MASSFILE" (.kom) archive reader.
 *
 * Port of KTDXLIB/KGCMassFileManager.cpp (CMassFile::LoadMassFile / _GetMemberFile).
 *
 *   struct MASSFILE_HEADER { char strVersionInfo[50]; UINT iTotalFileNo; bool bCompressed; }  // sizeof = 60
 *   v1/v2: MASSFILE_MEMBERFILEHEADER[iTotalFileNo] { char name[60]; long RealSize, CompressSize, offSet; } // 72 each
 *   v3   : DWORD filetime; DWORD adler32; DWORD headersize; char xml[headersize]; <Files><File .../></Files>
 *
 * Member payloads are zlib streams. With X2OPTIMIZE_ENCRYPT_AFTER_COMPRESS, members whose
 * XML `Algorithm` is 2 were XORCRC-encrypted *after* compression and must be decrypted
 * (keyed by member name + compressed size) before inflating.
 */
import { inflateSync } from "node:zlib";
import { xorCrcDecrypt, xorDecryptLegacy } from "./crc32.ts";

export const MASSFILE_HEADER_SIZE = 60;
export const MASSFILE_MEMBER_HEADER_SIZE = 72;
export const MASSFILE_NAMESIZE = 60;

export const enum KomAlgorithm {
  /** zlib only */
  Plain = 0,
  /** legacy XORDecrypt after compress */
  Xor = 1,
  /** XORCRCDecrypt after compress */
  XorCrc = 2,
}

export interface KomEntry {
  /** Name as stored in the archive (original case). */
  name: string;
  /** Upper-case key used by the original MakeUpperCase lookup. */
  key: string;
  size: number;
  compressedSize: number;
  /** Absolute byte offset of the payload inside the .kom file. */
  offset: number;
  algorithm: KomAlgorithm;
  checksum?: string;
  fileTime?: string;
}

export interface KomArchive {
  version: number;
  versionString: string;
  compressed: boolean;
  fileTime?: number;
  adler32?: number;
  entries: KomEntry[];
}

const latin1 = new TextDecoder("latin1");

function readCString(bytes: Uint8Array, start: number, max: number): string {
  let end = start;
  while (end < start + max && bytes[end] !== 0) end++;
  return latin1.decode(bytes.subarray(start, end));
}

function decodeXmlEntities(s: string): string {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_m, e: string) => {
    switch (e) {
      case "lt": return "<";
      case "gt": return ">";
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
      default:
        return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    }
  });
}

/** Parse the archive directory. `bytes` may be the full file or at least its header region. */
export function parseKom(bytes: Uint8Array): KomArchive {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const versionString = readCString(bytes, 0, 50);
  if (!versionString.startsWith("KOG GC TEAM MASSFILE")) throw new Error(`Not a KOM archive: "${versionString}"`);
  // m_iFileVersion = (strVersionInfo[23]-'0')*10 + strVersionInfo[25]-'0'   ("KOG GC TEAM MASSFILE V.0.3.")
  const version = (bytes[23] - 0x30) * 10 + (bytes[25] - 0x30);
  const total = dv.getUint32(52, true);
  const compressed = bytes[56] !== 0;
  const entries: KomEntry[] = [];

  if (version === 1 || version === 2) {
    const dataStart = MASSFILE_HEADER_SIZE + MASSFILE_MEMBER_HEADER_SIZE * total;
    for (let i = 0; i < total; i++) {
      const p = MASSFILE_HEADER_SIZE + i * MASSFILE_MEMBER_HEADER_SIZE;
      const name = readCString(bytes, p, MASSFILE_NAMESIZE);
      entries.push({
        name,
        key: name.toUpperCase(),
        size: dv.getInt32(p + 60, true),
        compressedSize: dv.getInt32(p + 64, true),
        offset: dataStart + dv.getInt32(p + 68, true),
        algorithm: KomAlgorithm.Plain,
      });
    }
    return { version, versionString, compressed, entries };
  }

  if (version === 3) {
    const fileTime = dv.getUint32(60, true);
    const adler32 = dv.getUint32(64, true);
    const headerSize = dv.getUint32(68, true);
    const xml = latin1.decode(bytes.subarray(72, 72 + headerSize));
    let offset = 72 + headerSize;
    for (const m of xml.matchAll(/<File\s+([^>]*?)\/?>/g)) {
      const attrs: Record<string, string> = {};
      for (const a of m[1].matchAll(/(\w+)\s*=\s*"([^"]*)"/g)) attrs[a[1]] = decodeXmlEntities(a[2]);
      const name = (attrs.Name ?? "").slice(0, MASSFILE_NAMESIZE - 1);
      const compressedSize = parseInt(attrs.CompressedSize ?? "0", 10);
      entries.push({
        name,
        key: name.toUpperCase(),
        size: parseInt(attrs.Size ?? "0", 10),
        compressedSize,
        offset,
        algorithm: (parseInt(attrs.Algorithm ?? "0", 10) || 0) as KomAlgorithm,
        checksum: attrs.Checksum,
        fileTime: attrs.FileTime,
      });
      offset += compressedSize;
    }
    return { version, versionString, compressed, fileTime, adler32, entries };
  }

  throw new Error(`Unsupported KOM version ${version}`);
}

/** Decode one member payload to its real bytes. */
export function readKomEntry(archive: KomArchive, file: Uint8Array, e: KomEntry): Uint8Array {
  const raw = file.slice(e.offset, e.offset + e.compressedSize);
  if (!archive.compressed) return raw;
  let payload: Uint8Array = raw;
  if (e.algorithm === KomAlgorithm.XorCrc) payload = xorCrcDecrypt(raw, e.name);
  else if (e.algorithm === KomAlgorithm.Xor) payload = xorDecryptLegacy(raw);
  const out = inflateSync(payload);
  if (out.length !== e.size) throw new Error(`${e.name}: size mismatch ${out.length} != ${e.size}`);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}
