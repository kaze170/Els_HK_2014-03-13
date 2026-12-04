/** Filesystem AssetSource over an extracted KOM directory (assets/raw), case-insensitive like KGCMassFileManager. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssetSource } from "../shared/engine/luahost.ts";

export class DirAssets implements AssetSource {
  private byUpper = new Map<string, string>();
  constructor(readonly dir = "assets/raw") {
    for (const f of readdirSync(dir)) this.byUpper.set(f.toUpperCase(), f);
  }
  /** File names (as stored). */
  names(): string[] {
    return [...this.byUpper.values()];
  }
  read(name: string): Uint8Array | undefined {
    // The client resolves members by bare file name (paths are flattened in the KOM index).
    const base = name.replace(/^.*[\\/]/, "").toUpperCase();
    const f = this.byUpper.get(base);
    return f === undefined ? undefined : new Uint8Array(readFileSync(join(this.dir, f)));
  }
}
