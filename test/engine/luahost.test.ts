import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { DirAssets } from "../../src/node/assets.ts";
import { bindings, EngineObject, LuaHost } from "../../src/shared/engine/luahost.ts";
import { createClientLua } from "../../src/shared/engine/startup.ts";
import { LuaError, LuaUserdata } from "../../src/shared/lua/types.ts";

const RAW = "assets/raw";
const noAssets = { read: () => undefined };

describe("lua_tinker surface", () => {
  test("extracted bindings", () => {
    expect(Object.keys(bindings.classes).length).toBe(125);
    expect(bindings.numbers.NF_HK).toBe(769);
    expect(bindings.objects.g_pMain![0]!.cls).toBe("CX2Main");
    expect(bindings.objects.g_pWorld![0]!.cls).toBe("CX2World");
    expect(bindings.classes.CKTDGUIStatic!.parent).toBe("CKTDGUIControl");
    expect(bindings.classes.D3DXVECTOR3!.ctor).toEqual(["float", "float", "float"]);
  });

  test("meta_get / meta_set / parents", () => {
    const host = new LuaHost(noAssets);
    const vm = host.vm;
    const s = host.wrap(new EngineObject("CKTDGUIStatic"));
    // inherited from CKTDGUIControl through __parent
    expect(vm.index(s, "SetName")).toBeDefined();
    expect(() => vm.index(s, "NoSuchMethod")).toThrow(
      new LuaError("can't find 'NoSuchMethod' class variable. (forgot registering class variable ?)"),
    );
    // unknown keys are stored in the class metatable, shared by every instance
    vm.setIndex(s, "custom", 5);
    expect(vm.index(host.wrap(new EngineObject("CKTDGUIStatic")), "custom")).toBe(5);
  });

  test("read<T> conversions and stub recording", () => {
    const host = new LuaHost(noAssets);
    const main = new EngineObject("CX2Main");
    const u = host.wrap(main);
    const f = host.vm.index(u, "SetNationFlag");
    host.vm.call(f, [u, 769.9]);
    expect(host.calls.at(-1)).toMatchObject({ cls: "CX2Main", method: "SetNationFlag", args: [769] });
    host.implement("CX2Main", { SetNationFlag: (self, [flag]) => ((self.impl as { nf?: unknown }).nf = flag) });
    host.vm.call(f, [u, "1024"]);
    expect((main.impl as { nf?: unknown }).nf).toBe(1024);
  });

  test("value type constructor", () => {
    const host = new LuaHost(noAssets);
    const ctor = host.vm.globals.getStr("D3DXVECTOR3");
    const [v] = host.vm.call(ctor, [1, 2.1, "3"]) // __call(class, ...);
    expect(v).toBeInstanceOf(LuaUserdata);
    expect(host.vm.index(v, "y")).toBe(Math.fround(2.1));
    expect(host.vm.index(v, "z")).toBe(3);
  });
});

describe.skipIf(!existsSync(RAW))("client scripts", () => {
  test("LoadLuaEnum and Config_HK_SERVICE.lua", () => {
    const { host } = createClientLua(new DirAssets(RAW));
    expect(host.errors).toEqual([]);
    host.calls.length = 0;
    expect(host.loadManager("Config_HK_SERVICE.lua")).toBeDefined();
    const calls = host.calls.map((c) => [c.method, ...c.args]);
    expect(calls).toContainEqual(["SetNationFlag", 769]);
    expect(calls).toContainEqual(["AddChannelServerIP_LUA", "202.80.109.178", 9400]);
  });

  test("unregistered method aborts like the client", () => {
    const { host } = createClientLua(new DirAssets(RAW));
    expect(host.loadManager("Config.lua")).toBeUndefined();
    expect(host.errors[0]).toContain("can't find 'AddGameServerIPForCreateID_LUA' class variable.");
  });
});
