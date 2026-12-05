/**
 * The dungeon script's trigger functions (TRIGGER_LIST CONDITION_FUNC / REACT_FUNC) for a
 * DungeonFlow: CX2DungeonSubStage::ProcessTrigger calls
 *   lua_tinker::call<bool>(L, func, g_pKTDXApp, g_pX2Game (the CX2DungeonGame), this)
 * on the shared state, where CX2Dungeon::OpenScriptFile's LoadLuaTinker defined them.
 *
 * Bound here: CX2DungeonGame ClearSubStage / GetDungeon / SetClearEffect, the clear check's
 * counters on it (LiveActiveNPCNum, LiveKeyCodeNPCNum, LiveNPCNumType_LUA, IsKillNPCKeyCode_LUA:
 * the game's NPC list), CX2Dungeon GetNowStage, CX2DungeonStage GetNowSubStage / StartGoEffect /
 * StopGoEffect / IsGoEffectOn and CX2DungeonSubStage ClearSubStage / GetCheckedClearSubStage /
 * GetDoneClearSubStage / GetStarted / Get|SetWinWhenTimeOut. The rest of CX2Game is whatever the
 * host has (engine/npclua.ts binds the unit queries); unbound calls return the C++ defaults.
 */
import { LuaClosure, LuaError, LuaNative, type LuaValue } from "../lua/types.ts";
import type { ClearType, GoType } from "./dungeon.ts";
import type { DungeonFlow, SubStageRun } from "./dungeonflow.ts";
import { decodeLuaString, EngineObject, type LuaHost } from "./luahost.ts";

export class DungeonFlowLua {
  /** function name -> calls */
  readonly calls = new Map<string, number>();
  /** error message -> count */
  readonly errors = new Map<string, number>();
  readonly game: EngineObject;
  private readonly dungeonObj: EngineObject;
  private readonly stageObj: EngineObject;
  private readonly subObjs = new WeakMap<SubStageRun, EngineObject>();
  private flow?: DungeonFlow;

  constructor(readonly host: LuaHost) {
    this.game = new EngineObject("CX2DungeonGame", { lua: this });
    this.dungeonObj = new EngineObject("CX2Dungeon", {});
    this.stageObj = new EngineObject("CX2DungeonStage", {});
    const F = () => this.flow;
    const sub = (self: EngineObject) => (self.impl as { sub?: SubStageRun }).sub;
    host.implement("CX2DungeonGame", {
      ClearSubStage: (_s, [ct, st, ss]) => F()?.clearSubStage(ct as ClearType, st as number, ss as number),
      GetDungeon: () => this.dungeonObj,
      SetClearEffect: () => undefined,
      LiveActiveNPCNum: () => F()?.liveActiveNPCNum() ?? 0,
      LiveKeyCodeNPCNum: (_s, [k]) => F()?.liveKeyCodeNPCNum(k as number) ?? 0,
      LiveNPCNumType_LUA: (_s, [id]) => F()?.liveNPCNumType(id as number) ?? 0,
      IsKillNPCKeyCode_LUA: (_s, [k]) => F()?.isKillNPCKeyCode(k as number) ?? false,
    });
    host.implement("CX2Dungeon", { GetNowStage: () => this.stageObj });
    host.implement("CX2DungeonStage", {
      GetNowSubStage: () => { const n = F()?.now; return n && this.subObject(n); },
      StartGoEffect: (_s, [t]) => F()?.startGoEffect(t as GoType),
      StopGoEffect: () => F()?.stopGoEffect(),
      IsGoEffectOn: () => F()?.goEffect !== undefined,
    });
    host.implement("CX2DungeonSubStage", {
      ClearSubStage: (self, [ct, st, ss]) => { if (sub(self) === F()?.now) F()?.clearSubStage(ct as ClearType, st as number, ss as number); },
      GetCheckedClearSubStage: (self) => !!sub(self)?.checkedClear,
      GetDoneClearSubStage: (self) => !!sub(self)?.doneClear,
      GetStarted: (self) => !!sub(self)?.started,
      GetWinWhenTimeOut: (self) => !!sub(self)?.winWhenTimeOut,
      SetWinWhenTimeOut: (self, [b]) => { const s = sub(self); if (s) s.winWhenTimeOut = !!b; },
    });
  }

  /** the flow these bindings act on (one at a time) */
  attach(flow: DungeonFlow): void { this.flow = flow; }

  subObject(s: SubStageRun): EngineObject {
    let o = this.subObjs.get(s);
    if (!o) this.subObjs.set(s, (o = new EngineObject("CX2DungeonSubStage", { sub: s })));
    return o;
  }

  /** DungeonFlowHooks.trigger: call `func` (a global of the dungeon script); its bool result */
  trigger(func: string, s: SubStageRun): boolean | undefined {
    this.calls.set(func, (this.calls.get(func) ?? 0) + 1);
    const vm = this.host.vm;
    const f = vm.globals.getStr(func);
    if (!(f instanceof LuaClosure || f instanceof LuaNative)) { this.error(`${func}: attempt to call a nil value`); return undefined; }
    const app = vm.globals.getStr("g_pKTDXApp") ?? this.host.wrap(new EngineObject("CKTDXApp"));
    const depth = vm.callStack.length;
    try {
      const r: LuaValue = vm.call(f, [app, this.host.wrap(this.game), this.host.wrap(this.subObject(s))])[0];
      return this.host.fromLua(r, "bool") === true;
    } catch (e) {
      if (!(e instanceof LuaError)) throw e;
      vm.callStack.length = depth;
      this.error(`${func}: ${decodeLuaString(e.message)}`);
      return undefined;
    }
  }

  private error(msg: string): void {
    const n = this.errors.get(msg) ?? 0;
    this.errors.set(msg, n + 1);
    if (n === 0) this.host.options.onError?.(msg);
  }
}
