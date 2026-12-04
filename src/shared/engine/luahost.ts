/**
 * The client's Lua environment: one LuaJIT state shared by lua_tinker (KLuabinder) and the
 * KLuaManager script environments, with the engine classes and globals registered exactly as
 * the shipped binary registers them (see bindings.json, extracted from x2.exe by
 * src/tools/bindings.ts).
 *
 * lua_tinker semantics reproduced here (LuaCommon/lua_tinker.cpp):
 *  - class_add<T>(L, "Name") creates a global table "Name" used as the metatable of every
 *    T userdata, with __index = meta_get and __newindex = meta_set.
 *  - meta_get: rawget(meta, key); a member-variable accessor is invoked; nil falls back to the
 *    "__parent" chain; still nil raises "can't find '<key>' class variable. (forgot registering
 *    class variable ?)" with no position (lua_error from C). So calling a method the build does
 *    not register aborts the script, exactly like the client.
 *  - meta_set: unknown keys are rawset into the class metatable (shared by all instances).
 *  - Arguments are converted with read<T> (C casts of lua_tonumber, bool accepts numbers,
 *    const char* is lua_tostring) and results with push<T>.
 *  - lua_tinker::dobuffer runs a chunk under pcall with chunkname "lua_tinker::dobuffer()";
 *    errors are reported through _ALERT and the load reports failure.
 *
 * Method bodies are supplied per C++ class with implement(). A registered method without an
 * implementation is a stub: it records the call (see `calls`) and returns the default value of
 * its C++ return type, so data scripts can be run before every engine system is ported.
 */
import { LuaVM } from "../lua/vm.ts";
import { openStdlib, errorValue } from "../lua/lib/stdlib.ts";
import {
  LuaError, LuaNative, LuaTable, LuaUserdata, LuaClosure, type LuaValue,
} from "../lua/types.ts";
import bindingsJson from "./bindings.json" with { type: "json" };

export interface MethodBinding { cpp: string; ret: string; args: string[]; fn: string; const?: boolean }
export interface ClassBinding {
  name?: string;
  parent?: string;
  methods: Record<string, MethodBinding>;
  members: Record<string, { type: string; fn: string }>;
  ctor?: string[];
  registeredIn: string[];
}
export interface Bindings {
  classes: Record<string, ClassBinding>;
  functions: Record<string, { cpp: string; ret: string; args: string[]; fn: string }>;
  objects: Record<string, { cls: string; fn: string }[]>;
  numbers: Record<string, number>;
}
export const bindings = bindingsJson as unknown as Bindings;

/** Resolves a script or data file by name (the client's KGCMassFileManager: case-insensitive). */
export interface AssetSource {
  read(name: string): Uint8Array | undefined;
}

/** A C++ object exposed to Lua. `cls` is the C++ class name (bindings key). */
export class EngineObject {
  constructor(readonly cls: string, readonly impl: object = {}) {}
}

export type MethodImpl = (self: EngineObject, args: unknown[], raw: LuaValue[]) => unknown;

export interface RecordedCall {
  cls: string;
  method: string;
  args: unknown[];
  /** Script that was running (last dobuffer). */
  script: string;
}

export interface LuaHostOptions {
  /** Called with each script error line (lua_tinker::print_error -> _ALERT). */
  onError?(message: string): void;
  /** Record calls to unimplemented methods into `calls` (default true). */
  record?: boolean;
  print?(line: string): void;
}

// ---------------------------------------------------------------------------
// lua_tinker read<T>/push<T>

/** C (int) cast of a double as compiled by MSVC 2010 x86 (cvttsd2si: out of range -> INT_MIN). */
export function cInt(x: number): number {
  if (!(x > -2147483649 && x < 2147483648)) return -2147483648;
  return Math.trunc(x) | 0;
}

const CLASS_PTR = /^(?:const )?([\w:<>, ]+?) ?\*$/;

export class LuaHost {
  readonly vm = new LuaVM();
  readonly calls: RecordedCall[] = [];
  /** Implementations: cpp class -> method name -> body. */
  private impls = new Map<string, Map<string, MethodImpl>>();
  /** Class metatables by C++ class name. */
  private metas = new Map<string, LuaTable>();
  /** One userdata per EngineObject so identity (==, table keys) is stable. */
  private wrappers = new WeakMap<EngineObject, LuaUserdata>();
  currentScript = "";
  readonly errors: string[] = [];

  constructor(readonly assets: AssetSource, readonly options: LuaHostOptions = {}) {
    openStdlib(this.vm, {
      print: options.print,
      readFile: (n) => this.assets.read(n),
    });
    this.registerClasses();
    this.registerFunctions();
    for (const [name, v] of Object.entries(bindings.numbers)) this.vm.globals.setStr(name, v);
  }

  // -------------------------------------------------------------------------
  // Classes and objects

  private registerClasses(): void {
    const G = this.vm.globals;
    for (const [cpp, c] of Object.entries(bindings.classes)) {
      if (!c.name) continue; // never class_add'ed: no metatable in this build
      const meta = new LuaTable();
      this.metas.set(cpp, meta);
      if (c.name) G.setStr(c.name, meta);
      meta.setStr("__name", c.name ?? cpp);
      meta.setStr("__index", new LuaNative("meta_get", (a) => this.metaGet(a)));
      meta.setStr("__newindex", new LuaNative("meta_set", (a) => this.metaSet(a)));
      for (const [name, m] of Object.entries(c.methods)) meta.setStr(name, this.methodNative(cpp, name, m));
      for (const [name, v] of Object.entries(c.members)) meta.setStr(name, new LuaUserdata({ member: name, cls: cpp, type: v.type }));
    }
    // class_con<T>(L, constructor<...>): the class table gets a metatable whose __call builds a
    // val2user<T> (index 1 is the class table itself).
    for (const [cpp, fields] of Object.entries(CTOR_FIELDS)) {
      const c = bindings.classes[cpp], meta = this.metas.get(cpp);
      if (!c?.ctor || !meta) continue;
      const types = c.ctor;
      const call = new LuaTable();
      call.setStr("__call", new LuaNative("creator", (a) => {
        const impl: Record<string, unknown> = {};
        types.forEach((t, i) => (impl[fields[i]!] = this.fromLua(a[i + 1], t)));
        return [this.wrap(new EngineObject(cpp, impl))];
      }));
      meta.metatable = call;
    }
    for (const [cpp, c] of Object.entries(bindings.classes)) {
      const meta = this.metas.get(cpp), parent = c.parent && this.metas.get(c.parent);
      if (meta && parent) meta.setStr("__parent", parent);
    }
  }

  private metaGet(a: LuaValue[]): LuaValue[] {
    const [self, key] = a;
    const meta = this.vm.getMetatable(self);
    let v = meta?.get(key);
    if (v instanceof LuaUserdata && isMemberVar(v.data)) {
      const obj = self instanceof LuaUserdata ? (self.data as EngineObject) : undefined;
      return [this.toLua((obj?.impl as Record<string, unknown> | undefined)?.[v.data.member], v.data.type)];
    }
    if (v === undefined) {
      // invoke_parent: walk "__parent" metatables (rawget each level, recursively).
      for (let p = meta?.getStr("__parent"); p instanceof LuaTable && v === undefined; p = p.getStr("__parent")) {
        v = p.get(key);
        if (v instanceof LuaUserdata && isMemberVar(v.data)) {
          const obj = self instanceof LuaUserdata ? (self.data as EngineObject) : undefined;
          return [this.toLua((obj?.impl as Record<string, unknown> | undefined)?.[v.data.member], v.data.type)];
        }
      }
      if (v === undefined) {
        const k = typeof key === "string" || typeof key === "number" ? this.vm.tostring(key) : "(null)";
        throw new LuaError(`can't find '${k}' class variable. (forgot registering class variable ?)`, true);
      }
    }
    return [v];
  }

  private metaSet(a: LuaValue[]): LuaValue[] {
    const [self, key, value] = a;
    const meta = this.vm.getMetatable(self)!;
    const v = meta.get(key);
    if (v instanceof LuaUserdata && isMemberVar(v.data)) {
      const obj = self instanceof LuaUserdata ? (self.data as EngineObject) : undefined;
      if (obj) (obj.impl as Record<string, unknown>)[v.data.member] = this.fromLua(value, v.data.type);
    } else if (v === undefined) {
      meta.set(key, value);
    }
    return [];
  }

  private methodNative(cpp: string, name: string, m: MethodBinding): LuaNative {
    return new LuaNative(name, (a) => {
      const self = a[0] instanceof LuaUserdata && a[0].data instanceof EngineObject ? a[0].data : undefined;
      if (!self) throw new LuaError(`${cpp}::${name}: self is not a ${cpp} (called with '.' instead of ':'?)`, true);
      const args = m.args.map((t, i) => this.fromLua(a[i + 1], t));
      const impl = this.findImpl(self.cls, cpp, name);
      if (impl) return this.pushResult(impl(self, args, a.slice(1)), m.ret);
      if (this.options.record !== false) {
        // Many loaders take no C++ arguments and read the Lua table left on the stack through
        // KLuaManager (AddNPCTemplet() etc.), so extra Lua arguments are recorded as well.
        const rec = args.map((x, i) => (m.args[i] === "lua_tinker::table" || x === undefined ? plain(a[i + 1]) : x));
        for (let i = m.args.length + 1; i < a.length; i++) rec.push(plain(a[i]));
        this.calls.push({ cls: cpp, method: name, args: rec, script: this.currentScript });
      }
      return this.pushResult(this.stubResult(m.ret), m.ret);
    });
  }

  /**
   * Result of an unimplemented method: the C++ default for scalars; for class pointers and
   * value types a fresh placeholder object, so scripts building UI/world objects
   * (g_pStatic = g_pUIDialog:CreateStatic()) can carry on configuring them.
   */
  private stubResult(ret: string): unknown {
    const m = CLASS_PTR.exec(ret);
    // a class returned by reference (CKTDGCamera&) is pushed by value like any non-pointer
    const cls = (m ? m[1]! : ret).replace(/ ?&$/, "").replace(/^const /, "").trim();
    // value types (D3DXVECTOR3 ...) come back zeroed like a default-constructed D3DX struct
    if (!m && CTOR_FIELDS[cls]) return new EngineObject(cls, Object.fromEntries(CTOR_FIELDS[cls]!.map((f) => [f, 0])));
    if (this.metas.has(cls)) return new EngineObject(cls, {});
    return defaultFor(ret);
  }

  private findImpl(objCls: string, declCls: string, name: string): MethodImpl | undefined {
    for (let c: string | undefined = objCls; c; c = bindings.classes[c]?.parent) {
      const f = this.impls.get(c)?.get(name);
      if (f) return f;
    }
    return this.impls.get(declCls)?.get(name);
  }

  private pushResult(r: unknown, ret: string): LuaValue[] {
    if (ret === "void") return [];
    // push(L, expr) deduces T without reference/const, so a value type (even one returned as
    // `const D3DXVECTOR3&`) is pushed by val2user: Lua gets its own copy.
    const vt = valueType(ret);
    if (vt && r instanceof EngineObject) r = new EngineObject(r.cls, { ...(r.impl as object) });
    else if (vt && Array.isArray(r)) r = valueObject(vt, r as number[]);
    return [this.toLua(r, ret)];
  }

  /** Provide the body of a bound method (any class in the inheritance chain). */
  implement(cpp: string, methods: Record<string, MethodImpl>): void {
    const m = this.impls.get(cpp) ?? new Map<string, MethodImpl>();
    for (const [k, f] of Object.entries(methods)) {
      if (!this.hasMethod(cpp, k)) throw new Error(`${cpp}::${k} is not registered by the client`);
      m.set(k, f);
    }
    this.impls.set(cpp, m);
  }

  private hasMethod(cpp: string, name: string): boolean {
    for (let c: string | undefined = cpp; c; c = bindings.classes[c]?.parent) if (bindings.classes[c]?.methods[name]) return true;
    return false;
  }

  /** The Lua userdata for an engine object (ptr2user with the class metatable). */
  wrap(obj: EngineObject): LuaUserdata {
    let u = this.wrappers.get(obj);
    if (!u) {
      // A class without class_add has an empty class_name<T>::name, so meta_push finds no
      // metatable and the userdata is pushed bare: indexing it is a plain Lua type error.
      u = new LuaUserdata(obj, this.metas.get(obj.cls));
      this.wrappers.set(obj, u);
    }
    return u;
  }

  /** lua_tinker::decl(L, name, value). */
  decl(name: string, value: EngineObject | number | string | boolean | undefined): void {
    this.vm.globals.setStr(name, value instanceof EngineObject ? this.wrap(value) : value);
  }

  // -------------------------------------------------------------------------
  // Global functions (lua_tinker::def)

  private globalImpls = new Map<string, (args: unknown[]) => unknown>();

  private registerFunctions(): void {
    for (const [name, f] of Object.entries(bindings.functions)) {
      this.vm.globals.setStr(name, new LuaNative(name, (a) => {
        const args = f.args.map((t, i) => this.fromLua(a[i], t));
        const impl = this.globalImpls.get(name);
        if (impl) return this.pushResult(impl(args), f.ret);
        this.calls.push({ cls: "", method: name, args, script: this.currentScript });
        return this.pushResult(this.stubResult(f.ret), f.ret);
      }));
    }
    this.defineFunction("IncludeLua", ([file]) => {
      // IncludeLua_: ConvertUtf8ToWCHAR then CKTDXApp::LoadLuaTinker (KEM_ERROR68 on failure).
      if (typeof file !== "string") return false;
      return this.loadLuaTinker(file);
    });
  }

  defineFunction(name: string, impl: (args: unknown[]) => unknown): void {
    if (!bindings.functions[name]) throw new Error(`${name} is not registered by the client`);
    this.globalImpls.set(name, impl);
  }

  // -------------------------------------------------------------------------
  // Conversions

  /** read<T>(L, index) */
  fromLua(v: LuaValue, type: string): unknown {
    const t = type.replace(/ const &$| &$/, "").replace(/^const /, "");
    const num = () => this.vm.toNumber(v) ?? 0;
    switch (t) {
      case "char const *": case "char *": case "const char *":
        return typeof v === "string" ? v : typeof v === "number" ? this.vm.tostring(v) : undefined;
      case "bool":
        return typeof v === "boolean" ? v : num() !== 0;
      case "int": case "long": return cInt(num());
      case "unsigned int": case "unsigned long": return cInt(num()) >>> 0;
      case "short": return (cInt(num()) << 16) >> 16;
      case "unsigned short": return cInt(num()) & 0xffff;
      case "char": return (cInt(num()) << 24) >> 24;
      case "unsigned char": return cInt(num()) & 0xff;
      case "float": return Math.fround(num());
      case "double": return num();
      case "__int64": case "unsigned __int64": return Math.trunc(num());
      case "lua_tinker::table": return v;
    }
    if (v instanceof LuaUserdata) return v.data instanceof EngineObject ? v.data : v.data;
    if (v === undefined) return undefined;
    // Enums are passed as numbers.
    if (/^enum |::[A-Z_]+$|^[A-Z][A-Z0-9_]*$/.test(t) || typeof v === "number") return cInt(num());
    return v;
  }

  /** push<T>(L, value) */
  toLua(r: unknown, type: string): LuaValue {
    if (r === undefined || r === null) return undefined;
    if (r instanceof EngineObject) return this.wrap(r);
    if (typeof r === "boolean") return type === "bool" ? r : r ? 1 : 0;
    if (typeof r === "number") return type === "float" ? Math.fround(r) : r;
    if (typeof r === "string") return r;
    if (r instanceof LuaTable || r instanceof LuaUserdata || r instanceof LuaNative || r instanceof LuaClosure) return r;
    return new LuaUserdata(r, this.metas.get(type.replace(/ ?\*$/, "")));
  }

  // -------------------------------------------------------------------------
  // Script loading

  /** lua_tinker::dobuffer on the shared state (CKTDXApp::LoadLuaTinker). */
  loadLuaTinker(name: string): boolean {
    return this.doBuffer(name, this.vm.globals);
  }

  /**
   * KLuaManager(L, depth, bInNewEnv=true) + LoadAndDoMemory: run `name` in a fresh environment
   * whose __index is the global table. Returns that environment, or undefined on failure.
   */
  loadManager(name: string): LuaTable | undefined {
    const env = this.newEnv();
    return this.doBuffer(name, env) ? env : undefined;
  }

  newEnv(): LuaTable {
    const env = new LuaTable();
    const mt = new LuaTable();
    mt.setStr("__index", this.vm.globals);
    env.metatable = mt;
    return env;
  }

  /** DoMemoryNotEncrypt: bytecode, or UTF-8 text with a BOM (rejected: no compiler). */
  doBuffer(name: string, env: LuaTable): boolean {
    const bytes = this.assets.read(name);
    if (!bytes) {
      this.report(`KEM_ERROR72 ${name}: file not found`);
      return false;
    }
    let buf = bytes;
    if (buf[0] !== 0x1b) {
      if (buf.length < 3 || buf[0] !== 0xef || buf[1] !== 0xbb || buf[2] !== 0xbf) {
        this.report(`KEM_ERROR73 ${name}: not bytecode and no UTF-8 BOM`);
        return false;
      }
      buf = buf.subarray(3);
    }
    const prev = this.currentScript;
    this.currentScript = name;
    try {
      let fn: LuaClosure;
      try {
        fn = this.vm.load(buf, "lua_tinker::dobuffer()", env);
      } catch (e) {
        this.report(`${name}: ${String(errorValue(e))}`);
        return false;
      }
      try {
        this.vm.call(fn, []);
      } catch (e) {
        if (!(e instanceof LuaError)) throw e;
        this.report(`${name}: ${e.message}`);
        this.vm.callStack.length = 0;
        return false;
      }
      return true;
    } finally {
      this.currentScript = prev;
    }
  }

  private report(msg: string): void {
    this.errors.push(msg);
    this.options.onError?.(msg);
  }
}

/** Constructor argument -> member mapping for the value types registered with class_con. */
const CTOR_FIELDS: Record<string, string[]> = {
  D3DXVECTOR2: ["x", "y"],
  D3DXVECTOR3: ["x", "y", "z"],
  D3DXCOLOR: ["r", "g", "b", "a"],
};

/** the value type (class_con'ed D3DX struct) a C++ type names when not a pointer */
function valueType(type: string): string | undefined {
  const t = type.replace(/ const &$| &$/, "").replace(/^const /, "").trim();
  return CTOR_FIELDS[t] ? t : undefined;
}

/** a D3DX value-type object from its components ([x, y, z] / [r, g, b, a]) */
export function valueObject(cls: string, v: ArrayLike<number>): EngineObject {
  const fields = CTOR_FIELDS[cls];
  if (!fields) throw new Error(`${cls} is not a value type`);
  const impl: Record<string, number> = {};
  fields.forEach((f, i) => (impl[f] = Math.fround(v[i] ?? 0)));
  return new EngineObject(cls, impl);
}
export const vec3Object = (v: ArrayLike<number>) => valueObject("D3DXVECTOR3", v);

/** read<D3DXVECTOR3>: the components of a value-type argument (missing -> 0) */
export function objectVec(o: unknown, n = 3): number[] {
  const impl = o instanceof EngineObject ? (o.impl as Record<string, unknown>) : undefined;
  const keys = impl && "r" in impl ? CTOR_FIELDS.D3DXCOLOR! : ["x", "y", "z", "w"];
  return Array.from({ length: n }, (_, i) => {
    const v = impl?.[keys[i]!];
    return typeof v === "number" ? v : 0;
  });
}

interface MemberVar { member: string; cls: string; type: string }
function isMemberVar(d: unknown): d is MemberVar {
  return typeof d === "object" && d !== null && "member" in d;
}

function defaultFor(ret: string): unknown {
  if (ret === "void") return undefined;
  if (ret === "bool") return true;
  if (/^(unsigned )?(int|short|long|char|__int64)$|^float$|^double$|^enum |::[A-Z_]+$/.test(ret)) return 0;
  return undefined;
}

/** Deep-copy a Lua value into plain JS (tables -> objects/arrays) for recording. */
export function plain(v: LuaValue, depth = 0): unknown {
  if (v instanceof LuaTable) {
    if (depth > 32) return "<deep>";
    const n = v.length();
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, x] of v.entries()) {
      out[typeof k === "number" ? String(k) : String(k)] = plain(x, depth + 1);
      count++;
    }
    if (n > 0 && count === n) return Array.from({ length: n }, (_, i) => out[String(i + 1)]);
    return out;
  }
  if (v instanceof LuaUserdata) return v.data instanceof EngineObject ? `<${v.data.cls}>` : "<userdata>";
  if (v instanceof LuaNative || v instanceof LuaClosure) return "<function>";
  if (typeof v === "string") return decodeLuaString(v);
  return v;
}

const utf8 = new TextDecoder("utf-8");
/** Lua strings are byte strings (one char per byte); scripts store UTF-8 text. */
export function decodeLuaString(s: string): string {
  if (!/[\x80-\xff]/.test(s)) return s;
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return utf8.decode(b);
}
