/**
 * Static scan of the client's compiled Lua scripts: which globals each script reads and
 * writes, and which methods/fields it accesses on globals (g_pItemManager:AddItemTemplet ...).
 * Cross-referenced with the binding table extracted from the client binary, this shows which
 * engine bindings the shipped data actually needs, and which scripts reference globals that
 * nothing defines (dead or tool-only scripts).
 *
 *   bun src/tools/luascan.ts [--raw assets/raw] [--bindings src/shared/engine/bindings.json] [--json out.json]
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { readBytecode, Op, type Proto } from "../shared/lua/bytecode.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const rawDir = opt("--raw") ?? "assets/raw";
const bindingsPath = opt("--bindings") ?? "src/shared/engine/bindings.json";
const jsonOut = opt("--json");

interface ScriptInfo { reads: Set<string>; writes: Set<string>; access: Set<string> }
const scripts = new Map<string, ScriptInfo>();

function scan(p: Proto, info: ScriptInfo): void {
  const regGlobal = new Map<number, string>();
  for (let pc = 1; pc < p.bc.length; pc++) {
    const ins = p.bc[pc];
    const op = ins & 0xff, a = (ins >>> 8) & 0xff;
    switch (op) {
      case Op.GGET: {
        const name = p.kgc[ins >>> 16] as string;
        info.reads.add(name);
        regGlobal.set(a, name);
        continue;
      }
      case Op.GSET:
        info.writes.add(p.kgc[ins >>> 16] as string);
        break;
      case Op.TGETS: case Op.TSETS: {
        const g = regGlobal.get(ins >>> 24);
        if (g !== undefined) info.access.add(`${g}${op === Op.TGETS ? "." : "="}${p.kgc[(ins >>> 16) & 0xff] as string}`);
        break;
      }
    }
    // Any instruction writing register A invalidates the tracked global (conservative).
    regGlobal.delete(a);
  }
  for (const k of p.kgc) if (typeof k === "object" && k !== null && "bc" in k) scan(k as Proto, info);
}

let bad = 0;
for (const f of readdirSync(rawDir).sort()) {
  if (!f.toLowerCase().endsWith(".lua")) continue;
  const bytes = new Uint8Array(await Bun.file(join(rawDir, f)).arrayBuffer());
  const info: ScriptInfo = { reads: new Set(), writes: new Set(), access: new Set() };
  try {
    scan(readBytecode(bytes, "@" + f), info);
  } catch (e) {
    bad++;
    console.error(f, (e as Error).message);
    continue;
  }
  scripts.set(f, info);
}

const bindings = await Bun.file(bindingsPath).json();
const stdlib = new Set(["_G", "_VERSION", "assert", "collectgarbage", "dofile", "error", "gcinfo", "getfenv", "getmetatable",
  "ipairs", "load", "loadfile", "loadstring", "module", "newproxy", "next", "pairs", "pcall", "print", "rawequal", "rawget",
  "rawset", "require", "select", "setfenv", "setmetatable", "tonumber", "tostring", "type", "unpack", "xpcall",
  "string", "table", "math", "os", "bit", "io", "coroutine", "debug", "package", "jit"]);
const engine = new Set<string>([...Object.keys(bindings.functions), ...Object.keys(bindings.objects), ...Object.keys(bindings.numbers)]);
for (const c of Object.values<any>(bindings.classes)) if (c.name) engine.add(c.name);

const definedBy = new Map<string, string[]>();
for (const [f, s] of scripts) for (const w of s.writes) (definedBy.get(w) ?? definedBy.set(w, []).get(w)!).push(f);

const undefinedReads = new Map<string, string[]>();
const engineUse = new Map<string, Map<string, number>>();
for (const [f, s] of scripts) {
  for (const r of s.reads) {
    if (stdlib.has(r) || definedBy.has(r)) continue;
    if (engine.has(r)) continue;
    (undefinedReads.get(r) ?? undefinedReads.set(r, []).get(r)!).push(f);
  }
  for (const a of s.access) {
    const m = /^([^.=]+)[.=](.*)$/.exec(a)!;
    if (!engine.has(m[1])) continue;
    const u = engineUse.get(m[1]) ?? engineUse.set(m[1], new Map()).get(m[1])!;
    u.set(m[2], (u.get(m[2]) ?? 0) + 1);
  }
}

// Which accessed members are not bound on the object's class (or its bases)?
const classOf = (obj: string): string[] => (bindings.objects[obj] ?? []).map((o: any) => o.cls);
const hasMember = (cls: string, k: string): boolean => {
  for (let c: string | undefined = cls; c; c = bindings.classes[c]?.parent) {
    const ci = bindings.classes[c];
    if (ci && (k in ci.methods || k in ci.members)) return true;
  }
  return false;
};

console.log(`scripts ${scripts.size} (bad ${bad})`);
console.log(`\n== engine globals used by scripts (object: member x uses) ==`);
const missing: string[] = [];
for (const [obj, uses] of [...engineUse].sort()) {
  const cls = classOf(obj);
  const items = [...uses].sort((a, b) => b[1] - a[1]);
  console.log(`${obj} [${[...new Set(cls)].join("|") || "fn/const"}] ${items.length} members`);
  for (const [k] of items) if (cls.length && !cls.some((c) => hasMember(c, k))) missing.push(`${obj}.${k}`);
}
console.log(`\n== members accessed but not bound (${missing.length}) ==\n${missing.join("\n")}`);
console.log(`\n== globals read but defined by no script and not bound (${undefinedReads.size}) ==`);
for (const [g, fs] of [...undefinedReads].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`${g}  (${fs.length}: ${fs.slice(0, 4).join(", ")}${fs.length > 4 ? ", ..." : ""})`);
}
if (jsonOut) {
  await Bun.write(jsonOut, JSON.stringify({
    engineUse: Object.fromEntries([...engineUse].map(([k, v]) => [k, Object.fromEntries(v)])),
    missing,
    undefinedReads: Object.fromEntries(undefinedReads),
    definedBy: Object.fromEntries(definedBy),
  }, null, 1));
}
