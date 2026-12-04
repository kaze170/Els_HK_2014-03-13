/**
 * The NPC script's Lua hooks run against the engine: CX2GUNPC, CX2GameUnit, CX2Game,
 * CX2EffectSet, CKTDGLineMap, ... method bodies bound (LuaHost.implement) to NPCSim instances and
 * a small game world, so LUA_STATE_START_FUNC / LUA_FRAME_MOVE_FUNC / LUA_STATE_END_FUNC /
 * COMMON_FRAME_FUNC and CONDITION_FUNCTION predicates behave as in the client.
 *
 * Call points (X2GUNPC.cpp, HK build): CommonStateStart ends with
 *   lua_tinker::call<void>(L, generalRef, m_iLua_StateStartRefID, g_pKTDXApp, g_pX2Game, this)
 * CommonFrameMove calls m_iLua_CommonFrameMoveRefID then the state's m_iLua_FrameMoveRefID,
 * CommonStateEnd m_iLua_StateEndRefID, CommonEventProcess the event's
 * m_iLua_CustomConditionRefID through lua_tinker::call<bool>. The functions are looked up by name
 * in the script's KLuaManager environment (MakeFunctionReference), falling back to the globals.
 * lua_tinker::call runs under pcall: an error is printed (_ALERT) and the call returns the
 * default value (false / nothing); the NPC carries on.
 *
 * Method bodies follow the C++ (X2GUNPC.h / X2GUNPC.cpp / X2GameUnit.h / X2Game.cpp); the ones a
 * renderer must provide (effect sets, particles, mesh players, damage effects, bone positions)
 * go through NPCLuaWorld callbacks and return opaque handles when absent. Methods not bound here
 * stay LuaHost stubs (recorded, C++ default result).
 *
 * Handles: the KHandleType<int, ...> classes (CX2EffectSetHandle, CXMeshInstanceHandle,
 * CParticleEventSequenceHandle, CParticleHandle) are class_add'ed with IsEqual only; a handle is an
 * EngineObject of that class whose impl.h is the instance id, compared by IsEqual. Pointer returns
 * the C++ can leave NULL (GetTargetNPC, GetHitter, GetKeyCodeNPC, ...) are bound explicitly and
 * push nil, since a stub would hand back an object and send `if p ~= nil then` down the wrong path.
 */
import { decodeLuaString, EngineObject, LuaHost, objectVec, vec3Object, type MethodImpl } from "./luahost.ts";
import { lineDirDegree } from "./dungeon.ts";
import type { LineMap, Vec3 } from "./linemap.ts";
import { LINE_RADIUS, LineQuery } from "./linequery.ts";
import type { NPCLuaHooks, NPCSim, NPCTargetUnit } from "./npcsim.ts";
import { getRandomInt } from "./randomtable.ts";
import type { DamageEffect } from "./damageeffectsim.ts";
import type { SequenceInstance } from "./particlesim.ts";
import type { XMeshInstance } from "./xmeshsim.ts";
import { LuaClosure, LuaError, LuaNative, LuaTable, type LuaValue } from "../lua/types.ts";

/** what the NPCs' world provides; the render-side callbacks are optional */
export interface NPCLuaWorld {
  lineMap: LineMap;
  lq?: LineQuery;
  npcs(): readonly NPCSim[];
  users(): readonly NPCTargetUnit[];
  /** game time (CX2Game::GetGameTime) */
  time(): number;
  /** CX2GameUnit::GetBonePos (world space); default: the unit position */
  bonePos?(npc: NPCSim, bone: string): Vec3 | undefined;
  /**
   * g_pX2Game's effect set / particle systems / mesh players / damage effect (engine/npceffects.ts).
   * Without it the calls only return opaque handles that stay "alive".
   */
  effects?: NPCLuaEffects;
  /** sounds and other cues the bindings only report */
  note?(npc: NPCSim | undefined, kind: string, text: string): void;
}

/** The game's effect managers as the bindings use them; instances are the engine's own objects. */
export interface NPCLuaEffects {
  /** CX2EffectSet::PlayEffectSet (custom position when `pos` is given); undefined: no such templet */
  playEffectSet(name: string, npc: NPCSim | undefined, pos?: Vec3): object | undefined;
  stopEffectSet(h: object): void;
  /** CKTDGParticleSystem::CreateSequence( owner, name, pos, emitRate.x, emitRate.y, -1, trigger.x, trigger.y ) */
  createParticle(name: string, pos: Vec3, major: boolean, o: { minEmitRate: number; maxEmitRate: number; triggerCount: number; triggerTime: number }, npc?: NPCSim): SequenceInstance | undefined;
  destroyParticle(s: SequenceInstance): void;
  isLiveParticle(s: SequenceInstance): boolean;
  /** CKTDGXMeshPlayer::CreateInstance( NULL, name, pos, angleDegree, moveAxisDegree, layer ) */
  createXMesh(name: string, pos: Vec3, angleDegree: Vec3, moveAxisDegree: Vec3, layer: number, major: boolean): XMeshInstance | undefined;
  destroyXMesh(m: XMeshInstance): void;
  isLiveXMesh(m: XMeshInstance): boolean;
  /** CX2DamageEffect::CreateInstance( unit, name, powerRate, pos, rot, rot, landPos ) */
  createDamageEffect(name: string, npc: NPCSim | undefined, pos: Vec3, landPos: number, rotateDegree?: Vec3): DamageEffect | undefined;
  destroyDamageEffect(e: DamageEffect): void;
  isLiveDamageEffect(e: DamageEffect): boolean;
}

const EFFECT_SET_HANDLE = "KHandleType<int,CX2EffectSet_EffectSetInstance_TAG>";
const MESH_HANDLE = "KHandleType<int,CKTDGXMeshPlayer_CXMeshInstance_TAG>";
const SEQ = "CKTDGParticleSystem::CParticleEventSequence";
const MESH_INST = "CKTDGXMeshPlayer::CXMeshInstance";
const DMG_EFFECT = "CX2DamageEffect::CEffect";

type Impl = Record<string, unknown>;
const v3 = (o: unknown): Vec3 => objectVec(o, 3) as Vec3;
const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const userAlive = (u: NPCTargetUnit) => !u.dead;

/** One per LuaHost: binds the engine classes on that host to a world of NPCSims. */
export class NPCLua {
  readonly app: EngineObject;
  readonly game: EngineObject;
  readonly lineMapObj: EngineObject;
  readonly effectSet = new EngineObject("CX2EffectSet");
  readonly majorParticle = new EngineObject("CKTDGParticleSystem", { major: true });
  readonly minorParticle = new EngineObject("CKTDGParticleSystem", { major: false });
  readonly majorXMesh = new EngineObject("CKTDGXMeshPlayer", { major: true });
  readonly minorXMesh = new EngineObject("CKTDGXMeshPlayer", { major: false });
  readonly damageEffect = new EngineObject("CX2DamageEffect");
  /** script errors: message -> count (each distinct message is also noted on the NPC once) */
  readonly errors = new Map<string, number>();
  /** hook calls made (function name -> count) */
  readonly calls = new Map<string, number>();
  private npcObjs = new WeakMap<NPCSim, EngineObject>();
  private userObjs = new WeakMap<NPCTargetUnit, EngineObject>();
  private skinObjs = new WeakMap<NPCSim, EngineObject>();
  private nextHandle = 1;
  private lqCache = new WeakMap<LineMap, LineQuery>();

  constructor(readonly host: LuaHost, readonly world: NPCLuaWorld, objects?: Map<string, EngineObject>) {
    this.app = objects?.get("g_pKTDXApp") ?? new EngineObject("CKTDXApp");
    this.game = objects?.get("g_pX2Game") ?? new EngineObject("CX2Game");
    this.lineMapObj = objects?.get("g_pLineMap") ?? new EngineObject("CKTDGLineMap");
    if (!objects?.has("g_pX2Game")) host.decl("g_pX2Game", this.game);
    if (!objects?.has("g_pKTDXApp")) host.decl("g_pKTDXApp", this.app);
    host.decl("g_pLineMap", this.lineMapObj);
    this.bindNPC();
    this.bindUnit();
    this.bindGame();
    this.bindEffects();
    this.bindLineMap();
    host.defineFunction("GetDistance_LUA", ([a, b]) => dist(v3(a), v3(b)));
  }

  /** the world's line queries (world.lq, or one built for world.lineMap; the world may change maps) */
  get lq(): LineQuery {
    if (this.world.lq) return this.world.lq;
    let q = this.lqCache.get(this.world.lineMap);
    if (!q) this.lqCache.set(this.world.lineMap, (q = new LineQuery(this.world.lineMap)));
    return q;
  }

  /** the CX2GUNPC object scripts see for `sim` */
  npcObject(sim: NPCSim): EngineObject {
    let o = this.npcObjs.get(sim);
    if (!o) this.npcObjs.set(sim, (o = new EngineObject("CX2GUNPC", { sim })));
    return o;
  }
  userObject(u: NPCTargetUnit): EngineObject {
    let o = this.userObjs.get(u);
    if (!o) this.userObjs.set(u, (o = new EngineObject("CX2GUUser", { user: u })));
    return o;
  }

  /** NPCSim hooks running `env`'s functions (env: the script's KLuaManager environment) */
  hooks(env: LuaTable): NPCLuaHooks {
    return {
      call: (fn, npc) => { this.run(env, fn, npc); },
      condition: (fn, npc) => this.host.fromLua(this.run(env, fn, npc), "bool") === true,
    };
  }

  /** lua_tinker::call(L, func, g_pKTDXApp, g_pX2Game, npc): the first result, undefined on error */
  run(env: LuaTable, fn: string, npc: NPCSim): LuaValue {
    this.calls.set(fn, (this.calls.get(fn) ?? 0) + 1);
    const f = lookup(env, fn) ?? lookup(this.host.vm.globals, fn);
    if (!(f instanceof LuaClosure || f instanceof LuaNative)) {
      this.error(npc, `${fn}: attempt to call a nil value`);
      return undefined;
    }
    const vm = this.host.vm, depth = vm.callStack.length;
    try {
      return vm.call(f, [this.host.wrap(this.app), this.host.wrap(this.game), this.host.wrap(this.npcObject(npc))])[0];
    } catch (e) {
      if (!(e instanceof LuaError)) throw e;
      vm.callStack.length = depth;
      this.error(npc, `${fn}: ${decodeLuaString(e.message).replace('[string "lua_tinker::dobuffer()"]', npc.script.file)}`);
      return undefined;
    }
  }

  private error(npc: NPCSim, msg: string): void {
    const n = this.errors.get(msg) ?? 0;
    this.errors.set(msg, n + 1);
    if (n === 0) {
      npc.log.push({ time: npc.time, kind: "lua", text: `error: ${msg}` });
      this.host.options.onError?.(msg);
    }
  }

  private note(npc: NPCSim | undefined, kind: string, text: string): void {
    if (npc) {
      npc.log.push({ time: npc.time, kind: "lua", text: `${kind} ${text}` });
      if (npc.log.length > 200) npc.log.splice(0, npc.log.length - 200);
    }
    this.world.note?.(npc, kind, text);
  }

  private handle(cls: string, h: unknown): EngineObject {
    return new EngineObject(cls, { h: h ?? this.nextHandle++ });
  }

  // -------------------------------------------------------------------------
  // CX2GUNPC

  private bindNPC(): void {
    const N = (self: EngineObject) => (self.impl as { sim: NPCSim }).sim;
    const slot = (sim: NPCSim, kind: string, i: number) => sim.luaSlots.get(`${kind}${i}`);
    const setSlot = (sim: NPCSim, kind: string, i: number, v: unknown) => sim.luaSlots.set(`${kind}${i}`, v);
    const user = (u: NPCTargetUnit | undefined) => (u ? this.userObject(u) : undefined);
    const nearestUser = (sim: NPCSim) => {
      let best: NPCTargetUnit | undefined, bd = 500000;
      for (const u of this.world.users()) {
        const d = dist(sim.pos, u.pos);
        if (d < bd) { bd = d; best = u; }
      }
      return best;
    };
    const stateId = (sim: NPCSim, name: unknown) => (typeof name === "string" ? sim.script.stateIds[name] ?? 0 : 0);
    const inRange = (i: number) => i >= 0 && i < 10;
    this.host.implement("CX2GUNPC", guarded({
      GetPos: (s) => vec3Object(N(s).pos),
      GetLandPosition_LUA: (s) => vec3Object(N(s).landPos),
      GetBonePos_LUA: (s, [bone]) => vec3Object(this.world.bonePos?.(N(s), String(bone ?? "")) ?? N(s).pos),
      GetIsRight: (s) => N(s).right,
      // SetIsRight writes syncData.bIsRight only (the model is not turned)
      SetIsRight: (s, [b]) => { N(s).right = !!b; },
      GetRotateDegree: (s) => vec3Object(N(s).dirDegree),
      GetXRotateDegree: (s) => N(s).dirDegree[0],
      GetYRotateDegree: (s) => N(s).dirDegree[1],
      GetZRotateDegree: (s) => N(s).dirDegree[2],
      GetZVector: (s) => vec3Object(zVector(N(s).dirVector)),
      GetSpeedX: (s) => N(s).speed.x,
      GetSpeedY: (s) => N(s).speed.y,
      SetSpeedX: (s, [x]) => { N(s).speed.x = x as number; },
      SetSpeedY: (s, [y]) => { N(s).speed.y = y as number; },
      SetPassiveSpeed: (s, [x, y]) => { N(s).passive = { x: x as number, y: y as number }; },
      SetGAccel: (s, [g]) => { N(s).gAccel = g as number; },
      SetPosition: (s, [p, right]) => setPosition(N(s), this.lq, v3(p), !!right),
      SetPositionForce: (s, [p]) => { N(s).pos = v3(p); },
      GetStateTime: (s) => N(s).stateTime,
      GetNowAnimationTime: (s) => N(s).anim.currTime,
      GetNowAnimTime_LUA: (s) => N(s).anim.currTime,
      GetMotionEnd: (s) => N(s).anim.animEnd,
      // X2OPTIMIZE_NPC_ADAPTIVE_FRAME_MOVE: AnimEventTimer_LUA = XSkinAnim::EventTimerOneshot
      AnimEventTimer_LUA: (s, [t]) => N(s).anim.eventTimerOneshot(t as number),
      AnimTimer_LUA: (s, [t]) => N(s).anim.eventTimer(t as number),
      EventTimer: (s, [t]) => N(s).stateTimeBack < (t as number) && N(s).stateTime >= (t as number),
      StateChange_LUA: (s, [name]) => N(s).stateChange(stateId(N(s), name)),
      StateChangeForce: (s, [id]) => N(s).stateChange(id as number),
      GetStateID_LUA: (s, [name]) => stateId(N(s), name),
      GetNowStateID: (s) => N(s).nowState,
      GetNextStateID_LUA: (s) => N(s).pendingState || N(s).nowState,
      GetStartState: (s) => N(s).script.stateTypes.START_STATE ?? 0,
      SetFlag_LUA: (s, [i, b]) => { N(s).flags[i as number] = !!b; },
      GetFlag_LUA: (s, [i]) => N(s).flags[i as number] ?? false,
      SetAllFlag_LUA: (s, [b]) => { N(s).flags.fill(!!b); },
      SetInt_LUA: (s, [i, v]) => { N(s).ints[i as number] = v as number; },
      GetInt_LUA: (s, [i]) => N(s).ints[i as number] ?? 0,
      SetVector_LUA: (s, [i, v]) => { N(s).vecs[i as number] = v3(v); },
      GetVector_LUA: (s, [i]) => vec3Object(N(s).vecs[i as number] ?? [0, 0, 0]),
      SetNumber_LUA: (s, [i, v]) => { N(s).numbers[i as number] = v as number; },
      GetNumber_LUA: (s, [i]) => N(s).numbers[i as number] ?? 0,
      // GetRandomInt(iOffset): CKTDXRandomNumbers::GetRandomInt(m_usRandomTableIndex + iOffset)
      GetRandVal: (s, [off]) => getRandomInt(N(s).randomTableIndex + (off as number)),
      SetTimerRestart: (s, [i]) => { if (inRange(i as number)) N(s).timers[i as number]!.restart(); },
      GetTimerElapsedTime: (s, [i]) => (inRange(i as number) ? N(s).timers[i as number]!.time : -1),
      SetTimerPause: (s, [i]) => { if (inRange(i as number)) N(s).timers[i as number]!.resumed = false; },
      SetTimerResume: (s, [i]) => { if (inRange(i as number)) N(s).timers[i as number]!.resumed = true; },
      GetTimerResumed: (s, [i]) => (inRange(i as number) ? N(s).timers[i as number]!.resumed : false),
      TimerEventTrigger: (s, [i, t]) => (inRange(i as number) ? N(s).timers[i as number]!.eventTimer(t as number) : false),
      SetNowHP_LUA: (s, [v]) => { N(s).nowHP = Math.min(v as number, N(s).maxHP); },
      GetNowHP_LUA: (s) => N(s).nowHP,
      GetNearestUserPos: (s) => vec3Object(nearestUser(N(s))?.pos ?? [0, 0, 0]),
      GetNearestUserLandPos: (s) => vec3Object(nearestUser(N(s))?.pos ?? [0, 0, 0]),
      GetNearestGUUser: (s) => user(nearestUser(N(s))),
      GetTargetUser: (s) => user(N(s).ai?.target),
      HasTarget: (s) => !!N(s).ai && !N(s).ai!.lost && !!N(s).ai!.target,
      GetAITargetPos: (s) => vec3Object(N(s).ai?.target?.pos ?? N(s).ai?.dest ?? [0, 0, 0]),
      IsRightTarget_LUA: (_s, [npc, p]) => {
        const sim = npc instanceof EngineObject ? (npc.impl as { sim?: NPCSim }).sim : undefined;
        return sim ? isRightTarget(sim, v3(p)) : true;
      },
      GetHardLevel: (s) => N(s).hardLevel,
      GetKeyCode: (s) => N(s).keyCode,
      SetKeyCode: (s, [k]) => { N(s).keyCode = k as number; },
      GetUID: (s) => N(s).uid,
      GetLastTouchLineIndex: (s) => N(s).lastTouchLine,
      IsOnSomething_LUA: (s) => N(s).footOnLine,
      GetDamagedThisFrame: (s) => { const d = N(s).damagedThisFrame; N(s).damagedThisFrame = false; return d; },
      SetShow: (s, [b]) => { N(s).show = !!b; },
      GetXSkinAnim: (s) => {
        let o = this.skinObjs.get(N(s));
        if (!o) this.skinObjs.set(N(s), (o = new EngineObject("CKTDGXSkinAnim", { sim: N(s) })));
        return o;
      },
      SetEffectSet_LUA: (s, [i, h]) => { setSlot(N(s), "es", i as number, h); },
      GetEffectSet_LUA: (s, [i]) => slot(N(s), "es", i as number) ?? this.handle(EFFECT_SET_HANDLE, 0),
      // m_hEffectSetHandle[i] = INVALID_EFFECTSET_HANDLE (the set keeps playing)
      ClearEffectSet_LUA: (s, [i]) => { N(s).luaSlots.delete(`es${i}`); },
      SetDamageEffect_LUA: (s, [i, e]) => { setSlot(N(s), "de", i as number, e); },
      GetDamageEffect_LUA: (s, [i]) => slot(N(s), "de", i as number),
      ClearDamageEffect_LUA: (s, [i]) => { N(s).luaSlots.delete(`de${i}`); },
      SetMajorParticle_LUA: (s, [i, h]) => { setSlot(N(s), "mp", i as number, h); },
      SetMinorParticle_LUA: (s, [i, h]) => { setSlot(N(s), "np", i as number, h); },
      // GetInstanceSequence( m_hMajorSeqList[i] ): NULL once the sequence is gone
      GetMajorParticle_LUA: (s, [i]) => this.liveSeq(seqOf(slot(N(s), "mp", i as number))),
      GetMinorParticle_LUA: (s, [i]) => this.liveSeq(seqOf(slot(N(s), "np", i as number))),
      ClearMajorParticle_LUA: (s, [i]) => { N(s).luaSlots.delete(`mp${i}`); },
      ClearMinorParticle_LUA: (s, [i]) => { N(s).luaSlots.delete(`np${i}`); },
      GetLineGroupStartPos: (s) => vec3Object(lineGroupEnds(this.lq, N(s).lastTouchLine)?.[0] ?? [0, 0, 0]),
      GetLineGroupEndPos: (s) => vec3Object(lineGroupEnds(this.lq, N(s).lastTouchLine)?.[1] ?? [0, 0, 0]),
      SetAIEnable: (s, [b]) => { N(s).aiEnabled = !!b; },
      SetAddRotateDegree_LUA: (s, [x, y, z]) => { N(s).addRotateDegree = [x as number, y as number, z as number]; },
      IsUnitID: (s, [id]) => N(s).npcId === id,
      // relations between units the sim does not model: NULL
      GetConsultNpc: () => undefined,
      GetConsultNearNPC_LUA: () => undefined,
      GetOnlyConsultNPC_LUA: () => undefined,
      GetOnlyConsultedNPC_LUA: () => undefined,
      GetHitter: () => undefined,
      GetLastAttackGameUnit: () => undefined,
      GetLastAttackUnit: () => undefined,
      GetRideUnit_LUA: () => undefined,
      GetTargetNPC: () => undefined,
      GetOwnerGameUnit: () => undefined,
      GetNearestUnitPosByOwnerUnit: () => undefined,
    }));
  }

  // -------------------------------------------------------------------------
  // CX2GameUnit (NPCs and the stand-in users) / CX2GUUser

  private bindUnit(): void {
    const sim = (s: EngineObject) => (s.impl as { sim?: NPCSim }).sim;
    const usr = (s: EngineObject) => (s.impl as { user?: NPCTargetUnit }).user;
    const pos = (s: EngineObject): Vec3 => sim(s)?.pos ?? usr(s)?.pos ?? [0, 0, 0];
    const userHP = (u: NPCTargetUnit | undefined) => (u && !u.dead ? 1000 : 0);
    const slot = (s: EngineObject, _k: string) => sim(s)?.luaSlots;
    this.host.implement("CX2GameUnit", {
      GetPos: (s) => vec3Object(pos(s)),
      GetDirVector: (s) => vec3Object(sim(s)?.dirVector ?? this.lq.line(usr(s)?.lineIndex ?? -1)?.dirVector ?? [1, 0, 0]),
      GetNowHP: (s) => sim(s)?.nowHP ?? userHP(usr(s)),
      GetMaxHP: (s) => sim(s)?.maxHP ?? 1000,
      SetNowHP: (s, [v]) => { const n = sim(s); if (n) n.nowHP = Math.min(v as number, n.maxHP); },
      GetNowMP: (s) => sim(s)?.nowMP ?? 0,
      GetMaxMP: (s) => sim(s)?.maxMP ?? 300,
      SetNowMP: (s, [v]) => { const n = sim(s); if (n) n.nowMP = Math.max(0, Math.min(v as number, n.maxMP)); },
      GetDistanceFrom: (s, [p]) => dist(v3(p), pos(s)),
      GetXDistanceFrom: (s, [x]) => Math.abs((x as number) - pos(s)[0]),
      PlaySound_LUA: (s, [name]) => { this.note(sim(s), "sound", String(name ?? "")); },
      StopSound_LUA: () => {},
      SetShowGage: (s, [b]) => { const n = sim(s); if (n) n.showGage = !!b; },
      ClearHitUnitList_LUA: () => {},
      SetDamageData_LUA: (s, [name]) => { this.note(sim(s), "damage", String(name ?? "")); },
      SetMajorMeshPlayer_LUA: (s, [i, m]) => { slot(s, "")?.set(`mm${i}`, m); },
      SetMinorMeshPlayer_LUA: (s, [i, m]) => { slot(s, "")?.set(`nm${i}`, m); },
      // GetMeshInstance( m_hMajorMeshPlayer[i] ): NULL once the instance is gone
      GetMajorMeshPlayer_LUA: (s, [i]) => this.liveMesh(slot(s, "")?.get(`mm${i}`)),
      GetMinorMeshPlayer_LUA: (s, [i]) => this.liveMesh(slot(s, "")?.get(`nm${i}`)),
      GetMajorMeshPlayerHandle: (s, [i]) => meshHandleOf(slot(s, "")?.get(`mm${i}`)),
      GetMinorMeshPlayerHandle: (s, [i]) => meshHandleOf(slot(s, "")?.get(`nm${i}`)),
      ClearMajorMeshPlayer_LUA: (s, [i]) => { slot(s, "")?.delete(`mm${i}`); },
      ClearMinorMeshPlayer_LUA: (s, [i]) => { slot(s, "")?.delete(`nm${i}`); },
    });
    this.host.implement("CX2GUUser", {
      GetIsRight: () => true,
      GetLandPosition_LUA: (s) => vec3Object(pos(s)),
      GetRotateDegree: (s) => vec3Object([0, 0, 0].map((_, k) => (k === 1 ? lineYaw(this.lq, usr(s)?.lineIndex) : 0))),
    });
  }

  // -------------------------------------------------------------------------
  // CX2Game

  private bindGame(): void {
    const W = this.world;
    const npcs = () => W.npcs();
    const users = () => W.users();
    const npcAlive = (n: NPCSim) => n.nowHP > 0 && n.gameState !== 4; // GUSI_DIE
    const nearestNPC = (p: Vec3, maxR: number, pred: (n: NPCSim) => boolean) => {
      let best: NPCSim | undefined, bd = maxR;
      for (const n of npcs()) {
        if (!pred(n) || !npcAlive(n)) continue;
        const d = dist(p, n.pos);
        if (d < bd) { bd = d; best = n; }
      }
      return best && this.npcObject(best);
    };
    this.host.implement("CX2Game", {
      LiveUserUnitNum: () => users().filter(userAlive).length,
      // IsActiveMonster: alive and in play (every simulated NPC is on the monster team)
      LiveActiveNPCNum: () => npcs().filter(npcAlive).length,
      LiveNPCNumType_LUA: (_s, [id]) => npcs().filter((n) => n.npcId === id).length,
      GetNPCUnitListSize: () => npcs().length,
      GetNPCUnitNum: () => npcs().length,
      GetNPCUnitNumByNPCID: (_s, [id]) => npcs().filter((n) => n.npcId === id && npcAlive(n)).length,
      GetNPCUnit: (_s, [i]) => { const n = npcs()[i as number]; return n && this.npcObject(n); },
      GetNPCUnitByType: (_s, [id]) => { const n = npcs().find((x) => x.npcId === id); return n && this.npcObject(n); },
      GetNPCUnitByUID: (_s, [uid]) => { const n = npcs().find((x) => x.uid === uid); return n && this.npcObject(n); },
      GetUserUnitListSize: () => users().length,
      GetUserUnitNum_LUA: () => users().length,
      GetUserUnit: (_s, [i]) => { const u = users()[i as number]; return u && this.userObject(u); },
      GetMyUnit: () => { const u = users()[0]; return u && this.userObject(u); },
      GetFocusUnitPos_LUA: () => vec3Object(users()[0]?.pos ?? [-9999, -9999, -9999]),
      AnyUserUnitInRange: (_s, [p, r]) => users().some((u) => userAlive(u) && dist(v3(p), u.pos) < (r as number)),
      GetNearestUserUnitPos_LUA: (_s, [p, minR, maxR]) => {
        let best: Vec3 = [0, 0, 0], bd = maxR as number;
        for (const u of users()) {
          if (!userAlive(u)) continue;
          const d = dist(v3(p), u.pos);
          if (d < bd && d > (minR as number)) { best = u.pos; bd = d; }
        }
        return vec3Object(best);
      },
      GetFarthestUserUnitPos_LUA: (_s, [p, minR, maxR]) => {
        let best: Vec3 = [0, 0, 0], bd = minR as number;
        for (const u of users()) {
          if (!userAlive(u)) continue;
          const d = dist(v3(p), u.pos);
          if (d > bd && d < (maxR as number)) { best = u.pos; bd = d; }
        }
        return vec3Object(best);
      },
      GetNearestUserUnit_LUA: (_s, [p]) => {
        let best: NPCTargetUnit | undefined, bd = Infinity;
        for (const u of users()) { const d = dist(v3(p), u.pos); if (userAlive(u) && d < bd) { bd = d; best = u; } }
        return best && this.userObject(best);
      },
      GetNearNPCUnitUID_LUA: (_s, [p, id, maxR]) => {
        let uid = 0, bd = maxR as number;
        for (const n of npcs()) {
          if (n.npcId !== id || !npcAlive(n)) continue;
          const d = dist(v3(p), n.pos);
          if (d < bd) { uid = n.uid; bd = d; }
        }
        return uid;
      },
      GetNearestNPCUnitPos_LUA: (_s, [p, minR, maxR]) => {
        let best: Vec3 = [0, 0, 0], bd = maxR as number;
        for (const n of npcs()) {
          if (!npcAlive(n)) continue;
          const d = dist(v3(p), n.pos);
          if (d < bd && d > (minR as number)) { best = n.pos; bd = d; }
        }
        return vec3Object(best);
      },
      GetDist_LUA: (_s, [a, b]) => dist(v3(a), v3(b)),
      IsHost: () => true,
      GetGameTime: () => W.time(),
      GetLineMap: () => this.lineMapObj,
      GetEffectSet: () => this.effectSet,
      GetMajorParticle: () => this.majorParticle,
      GetMinorParticle: () => this.minorParticle,
      GetMajorXMeshPlayer: () => this.majorXMesh,
      GetMinorXMeshPlayer: () => this.minorXMesh,
      GetDamageEffect: () => this.damageEffect,
      GetNPCUnitByKeyCode: (_s, [k]) => { const n = npcs().find((x) => x.keyCode === k); return n && this.npcObject(n); },
      GetKeyCodeNPC: (_s, [k]) => { const n = npcs().find((x) => x.keyCode === k); return n && this.npcObject(n); },
      GetNearNPCUnitInStart_LUA: (_s, [p, id, maxR]) => nearestNPC(v3(p), maxR as number, (n) => n.npcId === id),
      GetNearestNpcInSpecificRangeByNpcId_LUA: (_s, [p, id, maxR]) => nearestNPC(v3(p), maxR as number, (n) => n.npcId === id),
      GetNearestUserUnitInSpecificRange_LUA: (_s, [p, minR, maxR]) => {
        let best: NPCTargetUnit | undefined, bd = maxR as number;
        for (const u of users()) {
          const d = dist(v3(p), u.pos);
          if (userAlive(u) && d < bd && d > (minR as number)) { bd = d; best = u; }
        }
        return best && this.userObject(best);
      },
      GetUnitNum: () => users().length + npcs().length,
      GetUnit: (_s, [i]) => {
        const k = i as number, us = users();
        if (k >= 0 && k < us.length) return this.userObject(us[k]!);
        const n = npcs()[k - us.length];
        return n && this.npcObject(n);
      },
      GetUserUnitByUID: () => undefined,
      GetNearestUnit_LUA: () => undefined,
      GetNearestNPCUnitOnSameDirection_LUA: () => undefined,
      GetNearestNpcInSpecificRangeAndExceptUnitUID_LUA: () => undefined,
      LiveKeyCodeNPCNum: (_s, [k]) => npcs().filter((n) => n.keyCode === k).length,
      // CX2StateDungeonGame::m_iStartSecretStageEnteringEvent: no secret-stage entry under way
      GetStartSecretStageEnteringEvent: () => 0,
    });
  }

  // -------------------------------------------------------------------------
  // CX2EffectSet / CKTDGParticleSystem / CKTDGXMeshPlayer / CX2DamageEffect

  /** a particle-sequence object whose sequence is still alive (else undefined = NULL) */
  private liveSeq(o: EngineObject | undefined): EngineObject | undefined {
    const fx = this.world.effects, seq = (o?.impl as Impl | undefined)?.seq as SequenceInstance | undefined;
    if (!o || !fx || !seq) return o;
    return fx.isLiveParticle(seq) ? o : undefined;
  }
  private liveMesh(o: unknown): EngineObject | undefined {
    if (!(o instanceof EngineObject)) return undefined;
    const fx = this.world.effects, m = (o.impl as Impl).mesh as XMeshInstance | undefined;
    if (!fx || !m) return o;
    return fx.isLiveXMesh(m) ? o : undefined;
  }

  private bindEffects(): void {
    const unitSim = (u: unknown) => (u instanceof EngineObject ? (u.impl as { sim?: NPCSim }).sim : undefined);
    const str = (x: unknown) => String(x ?? "");
    const v2 = (o: unknown): [number, number] => objectVec(o, 2) as [number, number];
    const fx = () => this.world.effects;
    const seqOfObj = (o: unknown) => (o instanceof EngineObject ? (o.impl as Impl).seq as SequenceInstance | undefined : undefined);
    const meshOfObj = (o: unknown) => (o instanceof EngineObject ? (o.impl as Impl).mesh as XMeshInstance | undefined : undefined);
    const dmgOfObj = (o: unknown) => (o instanceof EngineObject ? (o.impl as Impl).effect as DamageEffect | undefined : undefined);
    // a created instance: NULL (nil) when the effects are simulated and the templet / mesh is missing
    const made = <T extends object>(cls: string, name: string, key: string, inst: T | undefined): EngineObject | undefined => {
      if (fx() && !inst) return undefined;
      return new EngineObject(cls, { name, h: inst ?? this.nextHandle++, [key]: inst });
    };
    const playSet = (name: string, n: NPCSim | undefined, p?: Vec3) => {
      this.note(n, "effectset", name);
      const f = fx();
      if (!f) return this.handle(EFFECT_SET_HANDLE, undefined);
      // an unknown templet gives INVALID_EFFECTSET_HANDLE (0)
      return this.handle(EFFECT_SET_HANDLE, f.playEffectSet(name, n, p) ?? 0);
    };
    this.host.implement("CX2EffectSet", {
      PlayEffectSet_LUA: (_s, [name, unit]) => playSet(str(name), unitSim(unit)),
      PlayEffectSetWithCustomPos_LUA: (_s, [name, unit, p]) => playSet(str(name), unitSim(unit), v3(p)),
      StopEffectSet_LUA: (_s, [h]) => {
        const x = h instanceof EngineObject ? (h.impl as Impl).h : undefined;
        if (x && typeof x === "object") fx()?.stopEffectSet(x);
      },
    });
    const createSeq = (s: EngineObject, unit: unknown, name: unknown, p: unknown, rate: unknown, trig: unknown) => {
      const major = !!(s.impl as Impl).major, n = unitSim(unit);
      if (n) this.note(n, "particle", str(name));
      const [r0, r1] = rate === undefined ? [-1, -1] : v2(rate);
      const [t0, t1] = trig === undefined ? [-1, -1] : v2(trig);
      const seq = fx()?.createParticle(str(name), v3(p), major, { minEmitRate: r0, maxEmitRate: r1, triggerCount: Math.trunc(t0), triggerTime: t1 }, n);
      return made(SEQ, str(name), "seq", seq);
    };
    this.host.implement("CKTDGParticleSystem", {
      CreateSequence_LUA: (s, [name, p, rate, trig]) => createSeq(s, undefined, name, p, rate, trig),
      GameUnitCreateSequence_LUA: (s, [unit, name, p, rate, trig]) => createSeq(s, unit, name, p, rate, trig),
      IsLiveInstance: (_s, [o]) => {
        const seq = seqOfObj(o), f = fx();
        if (!f || !seq) return o instanceof EngineObject && o.cls === SEQ;
        return f.isLiveParticle(seq);
      },
      DestroyInstance: (_s, [o]) => { const seq = seqOfObj(o); if (seq) fx()?.destroyParticle(seq); },
    });
    this.host.implement(SEQ, {
      SetPosition: (o, [p, updateOld, updateParticles]) => { seqOfObj(o)?.setPosition(v3(p), !!updateOld, !!updateParticles); },
      GetPosition: (o) => vec3Object(seqOfObj(o)?.position ?? [0, 0, 0]),
      SetAddRotate: (o, [r]) => { const q = seqOfObj(o); if (q) q.addRotate = v3(r); },
      SetAxisAngle: (o, [r]) => { const q = seqOfObj(o); if (q) q.axisAngleDegree = v3(r); },
      SetLandPosition: (o, [y]) => { const q = seqOfObj(o); if (q) q.landPosition = y as number; },
      SetScaleFactor: (o, [v]) => { const q = seqOfObj(o); if (q) q.scaleFactor = v3(v); },
      SetDrawCount: (o, [n]) => { const q = seqOfObj(o); if (q) q.drawCount = n as number; },
      SetAutoDie: (o) => { seqOfObj(o)?.setAutoDie(); },
      GetHandle: (o) => new EngineObject("KHandleType<int,CKTDGParticleSystem_CParticleEventSequence_TAG>", { h: (o.impl as Impl).h }),
    });
    this.host.implement("CKTDGXMeshPlayer", {
      CreateInstance_LUA: (s, [name, p, angle, moveAxis, layer]) => {
        const m = fx()?.createXMesh(str(name), v3(p), v3(angle), v3(moveAxis), layer === undefined ? -1 : (layer as number), !!(s.impl as Impl).major);
        return made(MESH_INST, str(name), "mesh", m);
      },
      IsLiveInstance: (_s, [o]) => {
        const m = meshOfObj(o), f = fx();
        if (!f || !m) return o instanceof EngineObject && o.cls === MESH_INST;
        return f.isLiveXMesh(m);
      },
      DestroyInstance: (_s, [o]) => { const m = meshOfObj(o); if (m) fx()?.destroyXMesh(m); },
    });
    this.host.implement(MESH_INST, {
      SetPos: (o, [p]) => { const m = meshOfObj(o); if (m) m.pos = v3(p); },
      SetRotateDegree: (o, [r]) => { const m = meshOfObj(o); if (m) m.rotate = v3(r); },
      SetMoveAxisAngleDegree: (o, [r]) => { const m = meshOfObj(o); if (m) m.moveAxisDegree = v3(r); },
      SetScale_LUA: (o, [x, y, z]) => { const m = meshOfObj(o); if (m) m.scale = [x as number, y as number, z as number]; },
    });
    const createDamage = (unit: unknown, name: unknown, p: unknown, land: unknown, rot?: unknown) => {
      const n = unitSim(unit);
      this.note(n, "damageeffect", str(name));
      const e = fx()?.createDamageEffect(str(name), n, v3(p), (land as number) ?? 0, rot === undefined ? undefined : v3(rot));
      return made(DMG_EFFECT, str(name), "effect", e);
    };
    this.host.implement("CX2DamageEffect", {
      CreateInstance_LUA: (_s, [u, name, p, land]) => createDamage(u, name, p, land),
      CreateInstance_LUA2: (_s, [u, name, p, land, rot]) => createDamage(u, name, p, land, rot),
      IsLiveInstance: (_s, [e]) => {
        const d = dmgOfObj(e), f = fx();
        if (!f || !d) return e instanceof EngineObject && e.cls === DMG_EFFECT;
        return f.isLiveDamageEffect(d);
      },
      DestroyInstance: (_s, [e]) => { const d = dmgOfObj(e); if (d) fx()?.destroyDamageEffect(d); },
    });
    this.host.implement("CX2DamageEffect::CEffect", {
      GetPos: (e) => vec3Object(dmgOfObj(e)?.pos ?? [0, 0, 0]),
      SetPos: (e, [p]) => { const d = dmgOfObj(e); if (d) d.pos = v3(p); },
      GetMainEffect: (e) => {
        const d = dmgOfObj(e);
        if (fx() && d) return d.mesh ? new EngineObject(MESH_INST, { name: d.name, h: d.mesh, mesh: d.mesh }) : undefined;
        return new EngineObject(MESH_INST, { name: (e.impl as Impl).name, h: (e.impl as Impl).h });
      },
    });
    // KHandleType<...>::IsEqual
    for (const cls of [EFFECT_SET_HANDLE, MESH_HANDLE, "KHandleType<int,CKTDGParticleSystem_CParticleEventSequence_TAG>", "KHandleType<int,CX2DamageEffect_CEffect_TAG>"]) {
      this.host.implement(cls, { IsEqual: (a, [b]) => b instanceof EngineObject && (a.impl as Impl).h === (b.impl as Impl).h });
    }
  }

  // -------------------------------------------------------------------------
  // CKTDGLineMap

  private bindLineMap(): void {
    const map = () => this.world.lineMap;
    this.host.implement("CKTDGLineMap", {
      GetStartPosition: (_s, [i]) => vec3Object(map().startPos.get(i as number)?.pos ?? [0, 0, 0]),
      GetStartLineIndex: (_s, [i]) => map().startPos.get(i as number)?.lineIndex ?? -1,
      GetNumLineData_LUA: () => map().lines.length,
      GetLandPosition_LUA: (_s, [p]) => vec3Object(this.lq.landPosition(v3(p), LINE_RADIUS).pos),
      GetNearest_LUA: (_s, [p]) => vec3Object(this.lq.nearestLine(v3(p)).pos ?? v3(p)),
    });
  }
}

/** CX2GUNPC methods on an object that is not a simulated NPC (a stub's CX2GUNPC*) stay stubs */
function guarded(methods: Record<string, MethodImpl>): Record<string, MethodImpl> {
  const out: Record<string, MethodImpl> = {};
  for (const [k, f] of Object.entries(methods)) out[k] = (s, a, r) => ((s.impl as { sim?: NPCSim }).sim ? f(s, a, r) : undefined);
  return out;
}

/** the start / end of the line group holding `line` (KTDGLineMap::GetLineGroupStartPos / EndPos) */
function lineGroupEnds(lq: LineQuery, line: number): [Vec3, Vec3] | undefined {
  const l0 = lq.line(line);
  if (!l0) return undefined;
  const g = lq.groupOf(line);
  let first = line, last = line;
  for (let i = 0, b = lq.line(first)?.beforeLine ?? -1; i < 4096 && b >= 0 && lq.groupOf(b) === g && b !== line; i++) { first = b; b = lq.line(b)?.beforeLine ?? -1; }
  for (let i = 0, n = lq.line(last)?.nextLine ?? -1; i < 4096 && n >= 0 && lq.groupOf(n) === g && n !== line; i++) { last = n; n = lq.line(n)?.nextLine ?? -1; }
  return [[...lq.line(first)!.startPos], [...lq.line(last)!.endPos]];
}

/** a dotted function name looked up from `t` (rawget per level) */
function lookup(t: LuaTable, name: string): LuaValue {
  let v: LuaValue = t;
  for (const part of name.split(".")) {
    if (!(v instanceof LuaTable)) return undefined;
    v = v.getStr(part);
  }
  return v;
}

/** CX2GameUnit::GetZVector: the dir vector turned 90 degrees about y (when it has a y part) */
export function zVector(d: Vec3): Vec3 {
  let v: Vec3 = [...d];
  if (v[1] !== 0) {
    v = [-v[2], 0, v[0]];
    const l = Math.hypot(v[0], v[1], v[2]);
    if (l > 0) v = [v[0] / l, v[1] / l, v[2] / l];
  } else {
    v = [-d[2], 0, d[0]];
  }
  return v;
}

function lineYaw(lq: LineQuery, i: number | undefined): number {
  const l = lq.line(i ?? -1);
  return l ? lineDirDegree(l.dirVector)[1] : 0;
}

/** CX2GUNPC::SetPosition: snap to the line map (GetLandPosition + IsOnLine), take the line's direction */
function setPosition(sim: NPCSim, lq: LineQuery, p: Vec3, right: boolean): boolean {
  const land = lq.landPosition(p, LINE_RADIUS);
  const on = lq.isOnLine(p, LINE_RADIUS, land.line, true);
  const li = on?.line ?? land.line;
  const line = lq.line(li);
  if (!line) return false;
  sim.pos = on ? [...on.pos] : [...p];
  sim.dirVector = [...line.dirVector];
  sim.dirDegree = lineDirDegree(line.dirVector);
  sim.landPos = [...land.pos];
  sim.lastTouchLine = li;
  sim.right = true; // ROBUST_NPC_ROTATION: bIsRight = true, then SetIsRightNow(bIsRight)
  sim.setIsRightNow(right);
  return true;
}

/** CX2GUNPC::IsRightTarget_LUA: is `pos` to the right along the NPC's current line */
function isRightTarget(sim: NPCSim, pos: Vec3): boolean {
  const line = sim.line;
  if (!line) return false;
  const d: Vec3 = [pos[0] - sim.pos[0], pos[1] - sim.pos[1], pos[2] - sim.pos[2]];
  const l = Math.hypot(d[0], d[1], d[2]) || 1;
  const r = line.dirVector, rl = Math.hypot(r[0], r[1], r[2]) || 1;
  return (r[0] * d[0] + r[1] * d[1] + r[2] * d[2]) / (l * rl) > 0;
}

function seqOf(h: unknown): EngineObject | undefined {
  return h instanceof EngineObject ? new EngineObject(SEQ, { ...(h.impl as Impl) }) : undefined;
}

function meshHandleOf(m: unknown): EngineObject {
  return new EngineObject(MESH_HANDLE, { h: m instanceof EngineObject ? (m.impl as Impl).h : 0 });
}
