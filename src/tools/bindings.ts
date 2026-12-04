/**
 * Extract the Lua binding surface compiled into the shipped client from the Hex-Rays output
 * data/x2.exe.c. The C++ sources are full of #ifdefs; the decompiled binary shows exactly what
 * the 2014-03-13 HK build registers with lua_tinker.
 *
 *   bun src/tools/bindings.ts [data/x2.exe.c] [src/shared/engine/bindings.json] [data/x2.exe]
 *
 * Recognised registrations, both out-of-line calls and the inlined forms:
 *   class_add<T>(L, "Name")       / _strcpy_s(class_name<T>::name::temp, 0x100u, "Name")
 *   class_inh<T, Base>(L)
 *   class_def<T, Sig>(L, "name", &T::Fn)  / meta_push(class_name<T>) ... pushstring "name" ...
 *                                           mem_functor<T, Args...>::invoke<Ret>
 *   class_mem<T, Base, V>(L, "name", &T::m) / pushstring "name" ... mem_var<T, V>::`vftable'
 *   class_con<T>(L, constructor<Args...>)   / creator<T>::invoke<constructor<Args...>>
 *   def(L, "name", fn)            -> pushstring, pushlightuserdata(fn), functor<Args...>::invoke<Ret>
 *   decl(L, "name", T* obj)       -> pushstring ... ptr2user<T>::`vftable' ... settable(GLOBALSINDEX)
 *   decl(L, "name", number)       -> pushstring, pushnumber, settable(GLOBALSINDEX)
 *
 * Every entry records the enclosing decompiled function, so per-subsystem registration
 * (e.g. CX2ItemManager registering g_pItemManager before running Item.lua) stays visible.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { PeImage } from "../shared/formats/pe.ts";

const src = process.argv[2] ?? "data/x2.exe.c";
const dst = process.argv[3] ?? "src/shared/engine/bindings.json";
const exe = process.argv[4] ?? "data/x2.exe";
const pe = new PeImage(new Uint8Array(await Bun.file(exe).arrayBuffer()));
const resolved: Record<string, string> = {};
/**
 * Hex-Rays sometimes names a string literal after the preceding symbol, e.g.
 * (const char *)&CX2State::`vftable'[95] for "g_pMain". Resolve those through the PE image
 * (vftables are found via RTTI) and substitute the literal when it is a plausible identifier.
 */
function resolveStrings(t: string): string {
  const lit = (addr: number | undefined, expr: string) => {
    if (addr === undefined) return expr;
    const str = pe.cstring(addr);
    if (str === undefined || !/^[\x20-\x7e]{1,200}$/.test(str)) return expr;
    resolved[expr] = str;
    return JSON.stringify(str);
  };
  t = t.replace(/\(const char \*\)&([\w:<>, *]+?)::`vftable'\[(\d+)\]/g, (e, c: string, i: string) => {
    const v = pe.vftable(c);
    return lit(v === undefined ? undefined : v + 4 * Number(i), e);
  });
  t = t.replace(/\(const char \*\)&?(?:byte|word|dword|unk|asc|stru|xmmword)_([0-9A-F]{8})\b/g, (e, a: string) => lit(parseInt(a, 16), e));
  return t;
}
const text = resolveStrings(await Bun.file(src).text());

interface Method { cpp: string; ret: string; args: string[]; fn: string; const?: boolean }
interface ClassInfo {
  name?: string;
  parent?: string;
  methods: Record<string, Method>;
  members: Record<string, { type: string; fn: string }>;
  ctor?: string[];
  registeredIn: string[];
}
const classes: Record<string, ClassInfo> = {};
const globalsFn: Record<string, { cpp: string; ret: string; args: string[]; fn: string }> = {};
const globalsObj: Record<string, { cls: string; fn: string }[]> = {};
const globalsNum: Record<string, number> = {};
const unresolved: { kind: string; fn: string; detail: string }[] = [];

const cls = (t: string): ClassInfo => (classes[t] ??= { methods: {}, members: {}, registeredIn: [] });
const touch = (t: string, fn: string) => {
  const c = cls(t);
  if (!c.registeredIn.includes(fn)) c.registeredIn.push(fn);
};

/** Split a template argument list at top-level commas. */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "<" || c === "(") depth++;
    else if (c === ">" || c === ")") depth--;
    else if (c === "," && depth === 0) {
      out.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (s.slice(start).trim()) out.push(s.slice(start).trim());
  return out;
}

/** Index of the '>' closing the '<' at `open`. */
function closeAngle(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "<") depth++;
    else if (c === ">") {
      // skip "->"
      if (s[i - 1] === "-") continue;
      if (--depth === 0) return i;
    }
  }
  return -1;
}

const stripVoid = (a: string[]) => {
  const r = a.slice();
  while (r.length && r[r.length - 1] === "void") r.pop();
  return r;
};

/** Parse "Ret (__thiscall T::*)(A,B)const" */
function parseSig(sig: string): { ret: string; args: string[]; isConst: boolean } {
  const m = /^(.*?) \(__thiscall [^)]*::\*\)\((.*)\)(const)?$/.exec(sig.trim());
  if (!m) return { ret: "?", args: [sig], isConst: false };
  const args = m[2] === "void" ? [] : splitArgs(m[2]);
  return { ret: m[1].trim(), args, isConst: !!m[3] };
}

/** Function name from a Hex-Rays definition header: the token before the top-level '('. */
function headerName(h: string): string {
  let depth = 0, start = 0;
  for (let i = 0; i < h.length; i++) {
    const c = h[i];
    if (c === "<") depth++;
    else if (c === ">") depth--;
    else if (c === " " && depth === 0) start = i + 1;
    else if (c === "(" && depth === 0) return h.slice(start, i).replace(/^[*&]+/, "").replace(/@<\w+>$/, "");
  }
  return h.slice(start);
}

const lines = text.split("\n");
let fn = "?";
// Rolling state for inlined registrations.
let lastClass = "", lastString = "", lastString2 = "", lastFunc = "", lastLight = "", lastNumber: number | null = null;
let lastObjClass = "";
let prevKind = "";
let inhCandidate: { child: string; parent: string } | undefined;
// Join multi-line statements: accumulate until ';' or '{' or '}' at end.
let stmt = "";
for (let li = 0; li < lines.length; li++) {
  const raw = lines[li];
  if (raw.length && raw[0] !== " " && raw[0] !== "{" && raw[0] !== "}" && raw[0] !== "/" && raw[0] !== "#") {
    // Top-level line: possibly a function header.
    if (!raw.endsWith(";") && !raw.includes(" = ")) {
      fn = headerName(raw);
      lastClass = lastString = lastFunc = lastLight = lastObjClass = "";
      lastNumber = null;
    }
    continue;
  }
  if (raw.startsWith("//")) continue;
  stmt += (stmt ? " " : "") + raw.trim();
  const t = stmt.trimEnd();
  if (!(t.endsWith(";") || t.endsWith("{") || t.endsWith("}") || t.endsWith(")") && /^(if|else|while|for)\b/.test(t))) {
    if (stmt.length < 4000) continue;
  }
  const s = stmt;
  stmt = "";
  if (!s.includes("lua") && !s.includes("(unsigned int)") && !s.includes("vftable")) continue;
  if (fn.startsWith("lua_tinker::")) continue; // template bodies, not registrations
  const kindBefore = prevKind;
  prevKind = "";

  let m: RegExpExecArray | null;
  // class name assignment (inline class_add)
  if ((m = /_strcpy_s\(\s*`lua_tinker::class_name<(.+?)>::name'::`2'::temp, 0x100u, "([^"]*)"\)/.exec(s))) {
    cls(m[1]).name = m[2];
    touch(m[1], fn);
    continue;
  }
  if ((m = /lua_tinker::class_add<(.+?)>\([^,]*, [^,]*, "([^"]*)"\)/.exec(s))) {
    cls(m[1]).name = m[2];
    touch(m[1], fn);
    continue;
  }
  let i = s.indexOf("lua_tinker::class_inh<");
  if (i >= 0) {
    const o = i + "lua_tinker::class_inh".length;
    const [a, b] = splitArgs(s.slice(o + 1, closeAngle(s, o)));
    cls(a).parent = b;
    continue;
  }
  i = s.indexOf("lua_tinker::class_def<");
  if (i >= 0 && !s.startsWith("void __usercall")) {
    const o = i + "lua_tinker::class_def".length;
    const c = closeAngle(s, o);
    const [t1, ...rest] = splitArgs(s.slice(o + 1, c));
    const sig = parseSig(rest.join(","));
    const call = /^\(\s*[^,]+,\s*[^,]+,\s*(?:"([^"]*)"|([^,]+)),\s*(.*)\);$/.exec(s.slice(c + 1));
    if (!call) { unresolved.push({ kind: "class_def", fn, detail: s.slice(0, 300) }); continue; }
    const name = call[1];
    let cpp = call[3].trim().replace(/^\([^()]*(\([^()]*\))*[^()]*\)\s*/, "");
    if (name === undefined) { unresolved.push({ kind: "class_def-name", fn, detail: `${t1} ${call[2]} ${cpp}` }); continue; }
    touch(t1, fn);
    cls(t1).methods[name] = { cpp, ret: sig.ret, args: sig.args, fn, ...(sig.isConst ? { const: true } : {}) };
    continue;
  }
  i = s.indexOf("lua_tinker::class_mem<");
  if (i >= 0 && !/^\w.*__usercall/.test(s) && s.includes('"')) {
    const o = i + "lua_tinker::class_mem".length;
    const c = closeAngle(s, o);
    const args = splitArgs(s.slice(o + 1, c));
    const nm = /"([^"]*)"/.exec(s.slice(c));
    if (nm) {
      touch(args[0], fn);
      cls(args[0]).members[nm[1]] = { type: args[args.length - 1], fn };
    }
    continue;
  }
  if ((m = /lua_tinker::meta_push\([^;]*`lua_tinker::class_name<(.+?)>::name'/.exec(s))) {
    // Inlined class_inh<T, P>: meta_push(T); pushstring("__parent"); meta_push(P); rawset(-3).
    // (Hex-Rays often mislabels the "__parent" literal, so the shape is matched instead.)
    if (kindBefore === "pushstring" && lastClass) {
      inhCandidate = { child: lastClass, parent: m[1] };
      prevKind = "meta_push_parent";
      continue;
    }
    lastClass = m[1];
    prevKind = "meta_push";
    continue;
  }
  if (inhCandidate) {
    if (/^lua_rawset\([^;]*, -3\);$/.test(s)) cls(inhCandidate.child).parent = inhCandidate.parent;
    inhCandidate = undefined;
  }
  if (/^lua_pushstring\(/.test(s) && !/^lua_pushstring\([^,]+, "([^"]*)"\);$/.test(s)) {
    prevKind = "pushstring";
    continue;
  }
  if ((m = /^lua_pushstring\([^,]+, "([^"]*)"\);$/.exec(s))) {
    prevKind = "pushstring";
    lastString2 = lastString;
    lastString = m[1];
    lastNumber = null;
    lastObjClass = "";
    continue;
  }
  if ((m = /lua_tinker::ptr2user<(.+?)>::`vftable'/.exec(s)) && !s.startsWith("void (")) {
    lastObjClass = m[1];
    continue;
  }
  if ((m = /\(unsigned int\)(.+);$/.exec(s)) && s.includes("gcptr32")) {
    lastFunc = m[1].replace(/^\([^()]*(\([^()]*\))*[^()]*\)\s*/, "");
    continue;
  }
  if ((m = /^lua_pushlightuserdata\([^,]+, (.+)\);$/.exec(s))) {
    lastLight = m[1].replace(/^\([^()]*(\([^()]*\))*[^()]*\)\s*/, "");
    continue;
  }
  if ((m = /^lua_pushnumber\([^,]+, (-?[\d.e+]+)\);$/.exec(s))) {
    lastNumber = Number(m[1]);
    continue;
  }
  i = s.indexOf("lua_tinker::mem_functor<");
  if (i >= 0 && s.includes("lua_pushcclosure")) {
    const o = i + "lua_tinker::mem_functor".length;
    const c = closeAngle(s, o);
    const [t1, ...args] = splitArgs(s.slice(o + 1, c));
    const io = s.indexOf("::invoke", c) + "::invoke".length;
    const ret = s.slice(io + 1, closeAngle(s, io)).trim();
    if (lastClass && lastClass !== t1) {
      // method inherited through a base class pointer; record on the metatable's class
    }
    const target = lastClass || t1;
    touch(target, fn);
    cls(target).methods[lastString] = { cpp: lastFunc, ret, args: stripVoid(args), fn };
    continue;
  }
  i = s.indexOf("lua_tinker::functor<");
  if (i >= 0 && s.includes("lua_pushcclosure")) {
    const o = i + "lua_tinker::functor".length;
    const c = closeAngle(s, o);
    const args = stripVoid(splitArgs(s.slice(o + 1, c)));
    const io = s.indexOf("::invoke", c) + "::invoke".length;
    const ret = s.slice(io + 1, closeAngle(s, io)).trim();
    globalsFn[lastString] = { cpp: lastLight, ret, args, fn };
    continue;
  }
  i = s.indexOf("lua_tinker::creator<");
  if (i >= 0) {
    const o = i + "lua_tinker::creator".length;
    const c = closeAngle(s, o);
    const t1 = s.slice(o + 1, c);
    const k = s.indexOf("constructor<", c);
    const ko = k + "constructor".length;
    cls(t1).ctor = stripVoid(splitArgs(s.slice(ko + 1, closeAngle(s, ko))));
    continue;
  }
  if ((m = /lua_tinker::mem_var<(.+)>::`vftable'/.exec(s)) && !s.startsWith("void (")) {
    const args = splitArgs(m[1]);
    const target = lastClass || args[0];
    touch(target, fn);
    cls(target).members[lastString] = { type: args[args.length - 1], fn };
    continue;
  }
  if (/lua_settable\([^;]*, -10002\);$/.test(s) || /lua_setfield\([^;]*, -10002/.test(s)) {
    if (lastNumber !== null) globalsNum[lastString] = lastNumber;
    else if (lastObjClass) (globalsObj[lastString] ??= []).push({ cls: lastObjClass, fn });
    lastNumber = null;
    lastObjClass = "";
    continue;
  }
  i = s.indexOf("lua_tinker::decl<");
  if (i >= 0 && s.includes("(")) {
    const o = i + "lua_tinker::decl".length;
    const c = closeAngle(s, o);
    const t1 = s.slice(o + 1, c).replace(/\s*\*$/, "");
    const nm = /"([^"]*)"/.exec(s.slice(c));
    if (nm) (globalsObj[nm[1]] ??= []).push({ cls: t1, fn });
    else unresolved.push({ kind: "decl-name", fn, detail: s.slice(c, c + 200) });
  }
}

// Names Hex-Rays left in registers (lua_pushstring(L, (const char *)v178)), taken from the C++
// sources at the cited lines.
const REGISTER_NAMES: Record<string, string> = {
  "CX2World::OpenScriptFile|CX2World": "g_pWorld", // X2Lib/X2World.cpp:703
  "CX2Main::CX2Main|CX2Main": "g_pMain", // X2Lib/X2Main.cpp:3078
};
for (const o of globalsObj[""] ?? []) {
  const n = REGISTER_NAMES[`${o.fn}|${o.cls}`];
  if (n) (globalsObj[n] ??= []).push(o);
  else unresolved.push({ kind: "decl-register-name", fn: o.fn, detail: o.cls });
}
delete globalsObj[""];

// Sort for stable output.
const sortObj = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
for (const c of Object.values(classes)) {
  c.methods = sortObj(c.methods);
  c.members = sortObj(c.members);
}
const out = {
  source: "data/x2.exe.c (Elsword HK client 2014-03-13), generated by src/tools/bindings.ts",
  classes: sortObj(classes),
  functions: sortObj(globalsFn),
  objects: sortObj(globalsObj),
  numbers: globalsNum,
  resolvedStrings: resolved,
  unresolved,
};
mkdirSync(dirname(dst), { recursive: true });
await Bun.write(dst, JSON.stringify(out, null, 1) + "\n");
const nMethods = Object.values(classes).reduce((n, c) => n + Object.keys(c.methods).length, 0);
const nMembers = Object.values(classes).reduce((n, c) => n + Object.keys(c.members).length, 0);
console.log(
  `classes ${Object.keys(classes).length}, methods ${nMethods}, members ${nMembers}, ` +
    `functions ${Object.keys(globalsFn).length}, objects ${Object.keys(globalsObj).length}, ` +
    `numbers ${Object.keys(globalsNum).length}, unresolved ${unresolved.length} -> ${dst}`,
);
