/**
 * Differential tests: fixtures/*.luac were compiled and executed by reference LuaJIT 2.0.2 on
 * Linux/glibc (test/lua/regen.sh). The TS VM must reproduce the output byte-for-byte when the
 * CRT emulation is switched to glibc behaviour.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { crt } from "../../src/shared/lua/index.ts";
import { runChunk } from "./harness.ts";

const dir = new URL("./fixtures/", import.meta.url);
const saved = { ...crt };
beforeAll(() => {
  crt.msvcExponent = false;
  crt.exactRounding = true;
});
afterAll(() => Object.assign(crt, saved));

for (const name of ["semantics", "tables", "errors", "errors_g"]) {
  test(`${name}.lua matches reference LuaJIT`, async () => {
    const bytes = new Uint8Array(await Bun.file(new URL(`${name}.luac`, dir)).arrayBuffer());
    const expected = await Bun.file(new URL(`${name}.expected`, dir)).text();
    const { out, error } = runChunk(bytes, `@fixtures/${name}.luac`);
    expect(error).toBeUndefined();
    expect(out.join("\n") + "\n").toBe(expected);
  });
}
