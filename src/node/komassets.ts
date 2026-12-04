/**
 * AssetSource reading members straight out of data/*.kom (no extraction step), with the
 * client's flat, case-insensitive name lookup (KGCMassFileManager keys members by upper-cased
 * file name; names are unique across all archives). Only archive directories are read up
 * front; member payloads are read with positioned reads on demand.
 */
import { closeSync, openSync, readdirSync, readSync, fstatSync } from "node:fs";
import { join } from "node:path";
import type { AssetSource } from "../shared/engine/luahost.ts";
import { parseKom, readKomEntry, type KomArchive, type KomEntry } from "../shared/formats/kom.ts";

interface Member { archive: KomArchive; fd: number; file: string; entry: KomEntry }

export class KomAssets implements AssetSource {
  private readonly members = new Map<string, Member>();
  private readonly fds: number[] = [];

  constructor(readonly dataDir = "data") {
    for (const f of readdirSync(dataDir).filter((f) => f.toLowerCase().endsWith(".kom")).sort()) {
      const fd = openSync(join(dataDir, f), "r");
      this.fds.push(fd);
      const size = fstatSync(fd).size;
      const head = new Uint8Array(Math.min(size, 72));
      readSync(fd, head, 0, head.length, 0);
      // v0.3: XML directory length at 68; older versions use fixed 72-byte member headers.
      const dv = new DataView(head.buffer);
      const v3 = head[23] === 0x30 && head[25] === 0x33;
      const need = v3 ? 72 + dv.getUint32(68, true) : 60 + 72 * dv.getUint32(52, true);
      const dir = new Uint8Array(Math.min(size, need));
      readSync(fd, dir, 0, dir.length, 0);
      const archive = parseKom(dir);
      for (const entry of archive.entries) if (!this.members.has(entry.key)) this.members.set(entry.key, { archive, fd, file: f, entry });
    }
  }

  names(): string[] {
    return [...this.members.values()].map((m) => m.entry.name);
  }

  entries(): { name: string; size: number; kom: string }[] {
    return [...this.members.values()].map((m) => ({ name: m.entry.name, size: m.entry.size, kom: m.file }));
  }

  has(name: string): boolean {
    return this.members.has(baseKey(name));
  }

  read(name: string): Uint8Array | undefined {
    const m = this.members.get(baseKey(name));
    if (!m) return undefined;
    const raw = new Uint8Array(m.entry.compressedSize);
    readSync(m.fd, raw, 0, raw.length, m.entry.offset);
    return readKomEntry(m.archive, raw, { ...m.entry, offset: 0 });
  }

  close(): void {
    for (const fd of this.fds) closeSync(fd);
    this.fds.length = 0;
  }
}

function baseKey(name: string): string {
  return name.replace(/^.*[\\/]/, "").toUpperCase();
}
