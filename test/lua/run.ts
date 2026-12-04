/** Run a compiled chunk on the TS VM: bun test/lua/run.ts file.luac [--linux-crt] */
import { crt } from "../../src/shared/lua/index.ts";
import { runChunk } from "./harness.ts";

const file = process.argv[2]!;
if (process.argv.includes("--linux-crt")) {
  crt.msvcExponent = false;
  crt.exactRounding = true;
}
const { out, error } = runChunk(new Uint8Array(await Bun.file(file).arrayBuffer()), "@" + file);
for (const l of out) console.log(l);
if (error) console.error("LuaError:", error);
