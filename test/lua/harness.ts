/** Shared helper: run a compiled chunk on the TS VM and capture print() output. */
import { LuaVM, openStdlib, LuaError } from "../../src/shared/lua/index.ts";

export function runChunk(bytes: Uint8Array, chunkname: string): { out: string[]; error?: string } {
  const vm = new LuaVM();
  const out: string[] = [];
  openStdlib(vm, { print: (l) => out.push(l) });
  try {
    vm.call(vm.load(bytes, chunkname), []);
  } catch (e) {
    if (e instanceof LuaError) return { out, error: e.message + "\n" + vm.traceback() };
    throw e;
  }
  return { out };
}
