/**
 * CX2WorldManager / CX2World script loading (X2Lib/X2WorldManager.cpp, X2World.cpp and the
 * world object classes), producing a plain description of a world that a renderer can draw.
 *
 * CX2Data::ResetWorldManager(L"WorldData.lua"): decl g_pWorldManager, LoadLuaTinker;
 * every `g_pWorldManager:AddWorldData{ worldID, worldName, dataFileName }` is appended (all three
 * keys required, no duplicate check: CreateWorld takes the first entry with the id).
 *
 * CX2WorldManager::CreateWorld(id) -> new CX2World -> OpenScriptFile(dataFileName): decl g_pWorld
 * (and g_pMajorParticle / g_pMinorParticle = the game particle systems inside a game, the UI ones
 * otherwise; openWorld({ inGame })), then
 * LoadAndDoMemory on the shared state. The script builds the world through
 *   g_pWorld:SetLightPos / SetOriginColor_LUA / SetLineMap / SetBGM / SetFogWorld / SetProjection
 *   g_pWorld:CreateObjectMesh() -> SetXMesh, SetLayer, SetPos, SetColorFactor, GetRenderParam() ...
 *   g_pWorld:CreateObjectSkinMesh() / CreateSkyDome() / CreateWorldLayer() / CreateObjectParticle()
 *
 * The per-frame colour logic (CX2World::OnFrameMove, CX2WorldObjectMesh::OnFrameRender_Prepare /
 * _Draw) is reproduced by `drawState` for a steady frame (fades finished, nothing hidden).
 */
import type { LuaValue } from "../lua/types.ts";
import { KLuaManager } from "./kluamanager.ts";
import { bindLineMap, newLineMap, vec3, type LineMap, type Vec3 } from "./linemap.ts";
import { EngineObject, plain, type LuaHost } from "./luahost.ts";
import { XRENDER_TYPES } from "../formats/xmeshplayer.ts";

export type Color4 = [number, number, number, number];

export interface WorldData { worldID: number; worldName: string; dataFileName: string }

/** CKTDGXRenderer::RenderParam, under its C++ member names (scripts write them directly). */
export interface RenderParamState {
  renderType: number;
  cartoonTexType: number;
  lightPos: unknown;
  fOutLineWide: number;
  outLineColor: unknown;
  color: unknown;
  fLightFlowWide: number;
  fLightFlowImpact: number;
  lightFlowPoint: unknown;
  texOffsetStage0: unknown;
  texOffsetStage1: unknown;
  texOffsetStage2: unknown;
  bAlphaBlend: boolean;
  bZWriteEnable: boolean;
  bZEnable: boolean;
  cullMode: number;
  srcBlend: number;
  destBlend: number;
  bFog: boolean;
  bFogShow: boolean;
  fogColor: Color4;
  fogNearX: number;
  fogFarX: number;
  fogNearY: number;
  fogFarY: number;
  fogDensity: number;
  bAlphaTestEnable: boolean;
}

/** CKTDGXRenderer::RENDER_TYPE (enum order; index = value) */
export const RENDER_TYPES = XRENDER_TYPES;
export const RT_REAL_COLOR = 0, RT_CARTOON_BLACK_EDGE = 1;
/** D3DCULL_CCW, D3DBLEND_SRCALPHA, D3DBLEND_INVSRCALPHA */
const D3DCULL_CCW = 3, D3DBLEND_SRCALPHA = 5, D3DBLEND_INVSRCALPHA = 6;

/** RenderParam::Init() */
export function initRenderParam(): RenderParamState {
  return {
    renderType: RT_REAL_COLOR, cartoonTexType: 0, lightPos: [0, 0, 0], fOutLineWide: 0, outLineColor: [1, 1, 1, 1],
    color: [1, 1, 1, 1], fLightFlowWide: 0, fLightFlowImpact: 0, lightFlowPoint: [0, 0, 0],
    texOffsetStage0: [0, 0], texOffsetStage1: [0, 0], texOffsetStage2: [0, 0],
    bAlphaBlend: false, bZWriteEnable: true, bZEnable: true, cullMode: D3DCULL_CCW,
    srcBlend: D3DBLEND_SRCALPHA, destBlend: D3DBLEND_INVSRCALPHA,
    bFog: false, bFogShow: true, fogColor: d3dColor(0xd8e3fe), fogNearX: 0, fogFarX: 0, fogNearY: 0, fogFarY: 0, fogDensity: 0,
    bAlphaTestEnable: false,
  };
}

export interface FogParams { nearX: number; farX: number; nearY: number; farY: number; color: Color4; density: number }

interface ObjectBase {
  /** Creation order (m_ObjectList / object chain order). */
  index: number;
  name?: string;
  layer: number;
  /** CKTDGObject::m_bAlphaObject as the script left it (Prepare recomputes it every frame). */
  alphaObject: boolean;
  forceLayer: boolean;
  overUI: boolean;
  /** CKTDGMatrix: m_Pos, m_Rotate (radians, from D3DXToRadian of the degrees), m_Scale. */
  pos: Vec3;
  rotate: Vec3;
  scale: Vec3;
  renderParam: RenderParamState;
}

export interface WorldObjectState extends ObjectBase {
  lightPos: Vec3;
  /** m_coColor as set by the script (OnFrameMove overwrites it when useWorldColor). */
  coColor: Color4;
  coOriginalColor: Color4;
  useWorldColor: boolean;
  hideDistance: number;
  hideNearDistance: number;
  forceShow: boolean;
  canHide: boolean;
  anyCamera: boolean;
  billboardType: number;
  tex0UVSpeed: [number, number];
  tex1UVSpeed: [number, number];
  tex2UVSpeed: [number, number];
  multiTexXET?: string;
  changeTexXET?: string;
}

export interface WorldMesh extends WorldObjectState {
  kind: "mesh";
  xmesh?: string;
  xmeshLOD?: string;
  notRenderWhenHidden: boolean;
}

/** WORLD_OBJECT_SKIN_MESH_PLAY_TYPE */
export enum SkinPlayType { ONE = 0, ONE_WAIT, LOOP, PINGPONG, OCCASIONAL_ONE, OCCASIONAL_ONE_WAIT }

export interface WorldSkinMesh extends WorldObjectState {
  kind: "skin";
  motion?: string;
  models: string[];
  /** m_PlayList */
  anims: string[];
  playType: SkinPlayType;
  transition: boolean;
  animSpeed: number;
  animAniXET?: string;
  meshAniXET?: string;
  occasionalPlayRate: number;
  occasionalEventTime: number;
  localInterval: number;
}

export interface WorldSkyDome extends ObjectBase {
  kind: "sky";
  domeMesh?: string;
  rotationSpeed: number;
  viewTrace: boolean;
  viewTraceXZ: boolean;
  viewRotation: boolean;
  useWorldColor: boolean;
  skyDomeColor: Color4;
  tex0UVSpeed: [number, number];
  tex1UVSpeed: [number, number];
  tex2UVSpeed: [number, number];
  multiTexXET?: string;
  changeTexXET?: string;
}

export interface WorldLayer extends ObjectBase {
  kind: "layer";
  layerId: number;
  tex?: string;
  /** SetPos(x, y, width, height) in screen space */
  rect?: [number, number, number, number];
  color?: Color4;
  blendType?: number;
  texUV?: [number, number];
  feedBackUV?: [number, number];
  initShow?: boolean;
}

export interface WorldParticle {
  kind: "particle";
  index: number;
  /** the particle system object passed in (see engine/particles.ts): game systems only inside a game */
  system: "gameMajor" | "gameMinor" | "uiMajor" | "uiMinor" | "unknown";
  sequence: string;
  delay: number;
  /** Setter calls on the particle object, in order (not rendered yet). */
  calls: { method: string; args: unknown[] }[];
}

/** CX2WorldObjectLightFlow (CKTDGXLightFlowRenderer, RT_LIGHT_FLOW_LOCAL_Y): recorded, not rendered yet. */
export interface WorldLightFlow extends WorldObjectState {
  kind: "lightflow";
  xmesh?: string;
  flowMin: number;
  flowMax: number;
  flowSpeed: number;
  nowPoint: number;
  wide: number;
  lightFlowRenderType?: number;
}

export type WorldObject = WorldLightFlow | WorldMesh | WorldSkinMesh | WorldSkyDome | WorldLayer | WorldParticle;

export interface World {
  data: WorldData;
  ok: boolean;
  lightPos: Vec3;
  lightColor: Color4;
  originColor: Color4;
  /** the game's m_NowColor / m_FadeColor (SetWorldColor / FadeWorldColor at run time; absent: the origin colour) */
  colorFade?: WorldColorFade;
  lineMapFile?: string;
  lineMap?: LineMap;
  bgm?: string;
  effectBGM: { file: string; pos?: [number, number, number, number] }[];
  /** SetFogWorld: used for units standing in the world (bFog / bFogShow). */
  fog?: FogParams & { density: number };
  /** SetProjection (MODIFY_FRUSTUM): near, far, D3DX_PI / perspective is the fov. */
  projection: { near: number; far: number; perspective: number; baseDistance: number; steps: [number, number, number] };
  worldCamera?: string;
  objects: (WorldMesh | WorldSkinMesh)[];
  skyDomes: WorldSkyDome[];
  layers: WorldLayer[];
  particles: WorldParticle[];
  lightFlows: WorldLightFlow[];
  /** CKTDGLensFlare (LensFlare_Halo.dds, LensFlare_01..03.dds): recorded, not rendered yet. */
  lensFlares: (ObjectBase & { kind: "lensflare"; lightPosition?: Vec3 })[];
  monsters: unknown[];
  /** Other recorded calls (world camera, square camera, ...). */
  other: { method: string; args: unknown[] }[];
}

export function d3dColor(argb: number): Color4 {
  return [((argb >>> 16) & 255) / 255, ((argb >>> 8) & 255) / 255, (argb & 255) / 255, ((argb >>> 24) & 255) / 255].map(Math.fround) as Color4;
}

/** D3DXCOLOR argument / member value as a tuple. */
export function color4(v: unknown, def: Color4 = [1, 1, 1, 1]): Color4 {
  if (Array.isArray(v)) return v as Color4;
  const o = v instanceof EngineObject ? (v.impl as { r?: number; g?: number; b?: number; a?: number }) : (v as { r?: number } | undefined);
  if (!o || typeof o !== "object") return [...def];
  const c = o as { r?: number; g?: number; b?: number; a?: number };
  return [c.r ?? 0, c.g ?? 0, c.b ?? 0, c.a ?? 0];
}

function vec2(v: unknown): [number, number] {
  if (Array.isArray(v)) return v as [number, number];
  const o = v instanceof EngineObject ? (v.impl as { x?: number; y?: number }) : (v as { x?: number; y?: number } | undefined);
  return o && typeof o === "object" ? [o.x ?? 0, o.y ?? 0] : [0, 0];
}

const RAD = Math.fround(Math.PI / 180);

function objectBase(index: number): ObjectBase {
  return { index, layer: 0, alphaObject: false, forceLayer: false, overUI: false, pos: [0, 0, 0], rotate: [0, 0, 0], scale: [1, 1, 1], renderParam: initRenderParam() };
}

function worldObject(index: number, lightPos: Vec3): WorldObjectState {
  return {
    ...objectBase(index), lightPos: [...lightPos], coColor: [1, 1, 1, 1], coOriginalColor: [1, 1, 1, 1], useWorldColor: true,
    hideDistance: 0, hideNearDistance: 0, forceShow: false, canHide: false, anyCamera: false, billboardType: 0,
    tex0UVSpeed: [0, 0], tex1UVSpeed: [0, 0], tex2UVSpeed: [0, 0],
  };
}

export class WorldManager {
  readonly worlds: WorldData[] = [];
  private current?: World;

  constructor(readonly host: LuaHost) {
    bindLineMap(host);
    const kl = (self: EngineObject, raw: LuaValue[]) => KLuaManager.forCall(host.vm, host.wrap(self), raw);
    host.implement("CX2WorldManager", {
      AddWorldData: (self, _a, raw) => {
        const L = kl(self, raw);
        const worldID = L.int("worldID"), worldName = L.string("worldName"), dataFileName = L.string("dataFileName");
        if (worldID === undefined || worldName === undefined || dataFileName === undefined) return false;
        this.worlds.push({ worldID, worldName, dataFileName });
        return true;
      },
    });
    this.bindWorld();
  }

  /** ResetWorldManager(L"WorldData.lua") */
  load(file = "WorldData.lua"): boolean {
    this.host.decl("g_pWorldManager", new EngineObject("CX2WorldManager"));
    return this.host.loadLuaTinker(file);
  }

  worldData(id: number): WorldData | undefined {
    return this.worlds.find((w) => w.worldID === id);
  }

  /** CreateWorld(worldID): undefined when the id has no WorldData. */
  createWorld(id: number, opts: { inGame?: boolean } = {}): World | undefined {
    const d = this.worldData(id);
    return d ? this.openWorld(d, opts) : undefined;
  }

  /** new CX2World(data) + OpenScriptFile(data.dataFileName) */
  openWorld(data: WorldData, opts: { inGame?: boolean } = {}): World {
    const w: World = {
      data, ok: false, lightPos: [0, 0, 0], lightColor: [1, 1, 1, 1], originColor: [1, 1, 1, 1], effectBGM: [],
      // MODIFY_FRUSTUM: OpenScriptFile first sets near 10, far 50000, perspective 4
      projection: { near: 10, far: 50000, perspective: 4, baseDistance: 0, steps: [0, 0, 0] },
      objects: [], skyDomes: [], layers: [], particles: [], lightFlows: [], lensFlares: [], monsters: [], other: [],
    };
    const h = this.host;
    const prev = this.current;
    this.current = w;
    h.decl("g_pWorld", new EngineObject("CX2World", { world: w }));
    // CX2World::OpenScriptFile: the game particle systems when g_pX2Game exists, else the UI ones
    h.decl("g_pMajorParticle", new EngineObject("CKTDGParticleSystem", { which: opts.inGame ? "gameMajor" : "uiMajor" }));
    h.decl("g_pMinorParticle", new EngineObject("CKTDGParticleSystem", { which: opts.inGame ? "gameMinor" : "uiMinor" }));
    h.decl("g_pUIMajorParticle", new EngineObject("CKTDGParticleSystem", { which: "uiMajor" }));
    h.decl("g_pUIMinorParticle", new EngineObject("CKTDGParticleSystem", { which: "uiMinor" }));
    try {
      w.ok = h.loadLuaTinker(data.dataFileName);
    } finally {
      this.current = prev;
    }
    return w;
  }

  private bindWorld(): void {
    const h = this.host;
    const W = (self: EngineObject) => (self.impl as { world: World }).world;
    const O = <T>(self: EngineObject) => {
      const o = (self.impl as { obj?: T }).obj;
      if (!o) throw new Error(`world object of class ${self.cls} was not created by CX2World`);
      return o;
    };
    const nextIndex = (w: World) => w.objects.length + w.skyDomes.length + w.layers.length + w.particles.length + w.lightFlows.length;
    const other = (name: string) => (self: EngineObject, args: unknown[]) => { W(self).other.push({ method: name, args: args.map((a) => (a instanceof EngineObject ? { ...a.impl } : a)) }); };

    h.implement("CX2World", {
      SetLightPos: (self, [x, y, z]) => { W(self).lightPos = [x as number, y as number, z as number]; },
      SetLightColor_LUA: (self, [r, g, b]) => { const c = W(self).lightColor; c[0] = r as number; c[1] = g as number; c[2] = b as number; },
      SetOriginColor_LUA: (self, [r, g, b]) => { const c = W(self).originColor; c[0] = r as number; c[1] = g as number; c[2] = b as number; },
      SetWorldColor: (self, [c]) => { W(self).originColor = color4(c); },
      SetLineMap: (self, [file]) => {
        const w = W(self);
        if (typeof file !== "string") return false;
        w.lineMapFile = file;
        const map = newLineMap(file);
        h.decl("g_pLineMap", new EngineObject("CKTDGLineMap", { map }));
        const ok = h.loadLuaTinker(file);
        if (ok) w.lineMap = map;
        return ok;
      },
      SetBGM: (self, [file]) => { if (typeof file === "string") W(self).bgm = file; },
      AddEffectBGM_LUA: (self, [file]) => { if (typeof file === "string") W(self).effectBGM.push({ file }); },
      Add3DEffectBGM_LUA: (self, [file, a, b, c, d]) => { if (typeof file === "string") W(self).effectBGM.push({ file, pos: [a, b, c, d] as [number, number, number, number] }); },
      SetFogWorld: (self, [nearX, farX, nearY, farY, density, color]) => {
        W(self).fog = { nearX: nearX as number, farX: farX as number, nearY: nearY as number, farY: farY as number, density: density as number, color: color4(color) };
      },
      SetProjection: (self, [near, far, persp, base, s1, s2, s3]) => {
        W(self).projection = { near: near as number, far: far as number, perspective: persp as number, baseDistance: base as number, steps: [s1 as number, s2 as number, s3 as number] };
      },
      SetWorldCamera: (self, [file]) => { if (typeof file === "string") W(self).worldCamera = file; return true; },
      AddWorldMonster_LUA: (self, _a, raw) => { W(self).monsters.push(plain(raw.length ? raw[raw.length - 1] : undefined)); },
      SetSquareCameraSetting: other("SetSquareCameraSetting"),
      SetSquareCameraType: other("SetSquareCameraType"),
      SetGravityAndSpeedRate: other("SetGravityAndSpeedRate"),
      SetUnitAnimSpeedRate: other("SetUnitAnimSpeedRate"),
      SetTriggerCamera: other("SetTriggerCamera"),
      SetEye: other("SetEye"),
      SetLookAt: other("SetLookAt"),
      CreateObjectMesh: (self) => {
        const w = W(self);
        const obj: WorldMesh = { kind: "mesh", ...worldObject(nextIndex(w), w.lightPos), notRenderWhenHidden: false };
        // mesh: fOutLineWide 1.5 / CARTOON_OUTLINE_WIDTH, outline red
        obj.renderParam.fOutLineWide = 1.5;
        obj.renderParam.outLineColor = [1, 0, 0, 1];
        w.objects.push(obj);
        return new EngineObject("CX2WorldObjectMesh", { obj });
      },
      CreateObjectSkinMesh: (self) => {
        const w = W(self);
        const obj: WorldSkinMesh = {
          kind: "skin", ...worldObject(nextIndex(w), [1000, 1000, 1000]), models: [], anims: [], playType: SkinPlayType.ONE_WAIT,
          transition: true, animSpeed: 1, occasionalPlayRate: 0, occasionalEventTime: 0, localInterval: 0,
        };
        obj.renderParam.bAlphaBlend = true;
        obj.renderParam.fOutLineWide = 1.5;
        obj.renderParam.outLineColor = [1, 0, 0, 1];
        obj.lightPos = [...w.lightPos]; // CreateObjectSkinMesh: SetLightPos(GetLightPos())
        w.objects.push(obj);
        return new EngineObject("CX2WorldObjectSkinMesh", { obj });
      },
      CreateSkyDome: (self) => {
        const w = W(self);
        const obj: WorldSkyDome = {
          kind: "sky", ...objectBase(nextIndex(w)), rotationSpeed: 0, viewTrace: true, viewTraceXZ: false, viewRotation: true,
          useWorldColor: true, skyDomeColor: [1, 1, 1, 1], tex0UVSpeed: [0, 0], tex1UVSpeed: [0, 0], tex2UVSpeed: [0, 0],
        };
        obj.forceLayer = true;
        w.skyDomes.push(obj);
        return new EngineObject("CKTDGSkyDome", { obj });
      },
      CreateWorldLayer: (self) => {
        const w = W(self);
        const obj: WorldLayer = { kind: "layer", ...objectBase(nextIndex(w)), layerId: w.layers.length };
        w.layers.push(obj);
        return new EngineObject("CX2WorldLayer", { obj });
      },
      CreateObjectParticle: (self, [sys, seq]) => this.particle(W(self), sys, seq, 0),
      CreateObjectParticleDelay: (self, [sys, seq, delay]) => this.particle(W(self), sys, seq, delay as number),
      CreateObjectLightFlow: (self) => {
        const w = W(self);
        const obj: WorldLightFlow = { kind: "lightflow", ...worldObject(nextIndex(w), [1000, 1000, 1000]), flowMin: 0, flowMax: 0, flowSpeed: 0, nowPoint: 0, wide: 0 };
        obj.renderParam.bAlphaBlend = true;
        w.lightFlows.push(obj);
        return new EngineObject("CX2WorldObjectLightFlow", { obj });
      },
      CreateLensFlare: (self) => {
        const w = W(self);
        const obj = { ...objectBase(nextIndex(w)), kind: "lensflare" as const };
        w.lensFlares.push(obj);
        return new EngineObject("CKTDGLensFlare", { obj });
      },
    });

    // ---- CKTDGLensFlare (KTDGLensFlare.h: SetLightPosition( D3DXVECTOR3 pos ) { m_LightPosition = pos; })
    h.implement("CKTDGLensFlare", {
      SetLightPosition: (self, [v]) => { O<World["lensFlares"][number]>(self).lightPosition = vec3(v); },
    });

    // ---- CKTDGObject / CX2WorldObject (shared by mesh, skin, sky, layer)
    const base = (self: EngineObject) => O<ObjectBase>(self);
    h.implement("CKTDGObject", {
      SetLayer: (self, [l]) => { base(self).layer = l as number; },
      SetAlphaObject: (self, [b]) => { base(self).alphaObject = !!b; },
      SetForceLayer: (self, [b]) => { base(self).forceLayer = !!b; },
      SetOverUI: (self, [b]) => { base(self).overUI = !!b; },
      SetScale: (self, [v]) => { base(self).scale = vec3(v); },
    });
    const wo = (self: EngineObject) => O<WorldObjectState>(self);
    h.implement("CX2WorldObject", {
      SetName: (self, [n]) => { if (typeof n === "string") wo(self).name = n; },
      SetPos: (self, [v]) => { wo(self).pos = vec3(v); },
      SetAngleDegree: (self, [v]) => { const d = vec3(v); wo(self).rotate = [Math.fround(d[0] * RAD), Math.fround(d[1] * RAD), Math.fround(d[2] * RAD)]; },
      SetScale: (self, [v]) => { wo(self).scale = vec3(v); },
      // COLORFACTOR_FOR_EVERY_WORLDMESH: m_coColor = c * m_coOriginalColor (component-wise)
      SetColorFactor: (self, [c]) => { const o = wo(self), v = color4(c); o.coColor = v.map((x, i) => Math.fround(x * o.coOriginalColor[i]!)) as Color4; },
      SetOriginalColorFactor: (self, [c]) => { wo(self).coOriginalColor = color4(c); },
      SetUseWorldColor: (self, [b]) => { wo(self).useWorldColor = !!b; },
      SetHideDistance: (self, [d]) => { wo(self).hideDistance = d as number; },
      SetHideNearDistance: (self, [d]) => { wo(self).hideNearDistance = d as number; },
      SetForceShow: (self, [b]) => { wo(self).forceShow = !!b; },
    });
    const rp = (self: EngineObject) => new EngineObject("CKTDGXRenderer::RenderParam", O<ObjectBase>(self).renderParam);
    const fog = (self: EngineObject, [xn, xf, yn, yf, c, d]: unknown[]) => {
      const p = O<ObjectBase>(self).renderParam;
      Object.assign(p, { bFog: true, bFogShow: true, fogNearX: xn, fogFarX: xf, fogNearY: yn, fogFarY: yf, fogColor: color4(c), fogDensity: d });
    };
    const uv = (k: "tex0UVSpeed" | "tex1UVSpeed" | "tex2UVSpeed") => (self: EngineObject, [x, y]: unknown[]) => { (O<WorldObjectState>(self))[k] = [x as number, y as number]; };
    const str = (k: string) => (self: EngineObject, [s]: unknown[]) => { if (typeof s === "string") (O<Record<string, unknown>>(self))[k] = s; };

    h.implement("CX2WorldObjectMesh", {
      SetXMesh: str("xmesh"),
      SetXMeshLOD: str("xmeshLOD"),
      SetMultiTexXET: str("multiTexXET"),
      SetChangeTexXET: str("changeTexXET"),
      GetRenderParam: rp,
      SetCanHide: (self, [b, any]) => { const o = O<WorldMesh>(self); o.canHide = !!b; o.anyCamera = !!any; },
      SetNotRenderWhenHidden: (self, [b]) => { O<WorldMesh>(self).notRenderWhenHidden = !!b; },
      SetBillboardType: (self, [t]) => { O<WorldMesh>(self).billboardType = t as number; },
      SetTex0UVSpeed: uv("tex0UVSpeed"), SetTex1UVSpeed: uv("tex1UVSpeed"), SetTex2UVSpeed: uv("tex2UVSpeed"),
      SetFog: fog,
    });
    h.implement("CX2WorldObjectSkinMesh", {
      SetXSkinMotion: str("motion"),
      AddXSkinModel: (self, [s]) => { if (typeof s === "string") O<WorldSkinMesh>(self).models.push(s); },
      // AddAnim_LUA: empty names are ignored
      AddAnim: (self, [s]) => { if (typeof s === "string" && s) O<WorldSkinMesh>(self).anims.push(s); },
      PlayAnim: (self, [t, tr]) => { const o = O<WorldSkinMesh>(self); o.playType = t as number; o.transition = !!tr; return false; },
      SetAnimSpeed: (self, [s]) => { O<WorldSkinMesh>(self).animSpeed = s as number; },
      SetAnimAniXET: str("animAniXET"),
      SetMeshAniXET: str("meshAniXET"),
      SetMultiTexXET: str("multiTexXET"),
      SetChangeTexXET: str("changeTexXET"),
      GetRenderParam: rp,
      SetCanHide: (self, [b, any]) => { const o = O<WorldSkinMesh>(self); o.canHide = !!b; o.anyCamera = !!any; },
      SetBillboardType: (self, [t]) => { O<WorldSkinMesh>(self).billboardType = t as number; },
      SetCartoonRender: (self) => { const p = O<WorldSkinMesh>(self).renderParam; p.renderType = RT_CARTOON_BLACK_EDGE; p.cartoonTexType = 0; p.fOutLineWide = 1.5; },
      SetOccasionalPlayRate: (self, [r]) => { O<WorldSkinMesh>(self).occasionalPlayRate = r as number; },
      SetOccasionalEventTime: (self, [t]) => { O<WorldSkinMesh>(self).occasionalEventTime = t as number; },
      PlayLocalInterval: (self, [t]) => { O<WorldSkinMesh>(self).localInterval = t as number; },
      SetTex0UVSpeed: uv("tex0UVSpeed"), SetTex1UVSpeed: uv("tex1UVSpeed"), SetTex2UVSpeed: uv("tex2UVSpeed"),
      SetFog: fog,
    });
    const sky = (self: EngineObject) => O<WorldSkyDome>(self);
    h.implement("CKTDGSkyDome", {
      SetDomeMesh: (self, [s]) => { if (typeof s === "string") sky(self).domeMesh = s; },
      SetPos: (self, [x, y, z]) => { sky(self).pos = [x as number, y as number, z as number]; },
      SetRotationSpeed: (self, [s]) => { sky(self).rotationSpeed = s as number; },
      SetViewTrace: (self, [b]) => { sky(self).viewTrace = !!b; },
      SetViewTraceXZ: (self, [b]) => { sky(self).viewTraceXZ = !!b; },
      SetViewRotation: (self, [b]) => { sky(self).viewRotation = !!b; },
      SetUseWorldColor: (self, [b]) => { sky(self).useWorldColor = !!b; },
      SetSkyDomeColor: (self, [c]) => { sky(self).skyDomeColor = color4(c); },
      SetMultiTexXET: str("multiTexXET"),
      SetChangeTexXET: str("changeTexXET"),
      GetRenderParam: rp,
      SetTex0UVSpeed: (self, [x, y]) => { sky(self).tex0UVSpeed = [x as number, y as number]; },
      SetTex1UVSpeed: (self, [x, y]) => { sky(self).tex1UVSpeed = [x as number, y as number]; },
      SetTex2UVSpeed: (self, [x, y]) => { sky(self).tex2UVSpeed = [x as number, y as number]; },
      SetFog: fog,
    });
    const lay = (self: EngineObject) => O<WorldLayer>(self);
    h.implement("CX2WorldLayer", {
      SetTex: (self, [s]) => { if (typeof s === "string") lay(self).tex = s; },
      SetPos: (self, [x, y, w, hh]) => { lay(self).rect = [x, y, w, hh] as [number, number, number, number]; },
      SetColor: (self, [c]) => { lay(self).color = color4(c); },
      SetBlendType: (self, [t]) => { lay(self).blendType = t as number; },
      SetTexUV: (self, [u, v]) => { lay(self).texUV = [u as number, v as number]; },
      SetFeedBackUV: (self, [u, v]) => { lay(self).feedBackUV = [u as number, v as number]; },
      SetInitShow: (self, [b]) => { lay(self).initShow = !!b; },
      SetLayerId: (self, [i]) => { lay(self).layerId = i as number; },
    });
    const lf = (k: "flowMin" | "flowMax" | "flowSpeed" | "nowPoint" | "wide") => (self: EngineObject, [v]: unknown[]) => { O<WorldLightFlow>(self)[k] = v as number; };
    h.implement("CX2WorldObjectLightFlow", {
      SetXMesh: str("xmesh"),
      GetRenderParam: rp,
      SetFlowMin: lf("flowMin"), SetFlowMax: lf("flowMax"), SetFlowSpeed: lf("flowSpeed"), SetNowPoint: lf("nowPoint"), SetWide: lf("wide"),
      SetRenderType: (self, [t]) => { O<WorldLightFlow>(self).lightFlowRenderType = t as number; },
    });
    const rec = (method: string) => (self: EngineObject, args: unknown[]) => { O<WorldParticle>(self).calls.push({ method, args: args.map((a) => (a instanceof EngineObject ? vec3(a) : a)) }); };
    h.implement("CX2WorldObjectParticle", Object.fromEntries(
      ["SetCanHide", "SetCullCheck", "SetDrawCount", "SetEmitMinMax", "SetParticlePos", "SetParticleType", "SetTriggerCount", "SetTriggerTime"].map((m) => [m, rec(m)]),
    ));
  }

  private particle(w: World, sys: unknown, seq: unknown, delay: number): EngineObject {
    const which = sys instanceof EngineObject ? ((sys.impl as { which?: WorldParticle["system"] }).which ?? "unknown") : "unknown";
    const obj: WorldParticle = { kind: "particle", index: w.objects.length + w.skyDomes.length + w.layers.length + w.particles.length + w.lightFlows.length, system: which, sequence: typeof seq === "string" ? seq : "", delay, calls: [] };
    w.particles.push(obj);
    return new EngineObject("CX2WorldObjectParticle", { obj });
  }
}

// ---------------------------------------------------------------------------
// Steady-state frame (CX2World::OnFrameMove + Prepare/Draw of each object)

/** CX2World::m_NowColor: the run-time colour when a WorldColorFade drives it, else the origin colour (m_bDistanceColor is never set in this build). */
export function worldNowColor(w: World): Color4 {
  return w.colorFade ? [...w.colorFade.now] : [...w.originColor];
}

/** a D3DCOLOR (0xAARRGGBB) as D3DXCOLOR [r, g, b, a] */
export function argbColor(c: number): Color4 {
  return [((c >>> 16) & 255) / 255, ((c >>> 8) & 255) / 255, (c & 255) / 255, ((c >>> 24) & 255) / 255];
}

/**
 * CX2World's world colour at run time: SetWorldColor( c ) sets m_NowColor = m_FadeColor = c and
 * stops the fade; FadeWorldColor( c, t ) moves m_NowColor linearly to c over t seconds
 * (OnFrameMove: now += (fade - now) / fadeTime * dt; fadeTime -= dt; at <= 0 now = fade).
 * The units call SetWorldColor( 0xff222222 / 0xffff0000 ) in their skills and hyper mode and
 * FadeWorldColor( GetOriginColor(), 1 ) in CommonStateEnd.
 */
export class WorldColorFade {
  now: Color4;
  fade: Color4;
  fadeTime = 0;
  constructor(readonly origin: () => Color4) {
    this.now = [...origin()];
    this.fade = [...this.now];
  }
  set(c: Color4): void { this.now = [...c]; this.fade = [...c]; this.fadeTime = 0; }
  fadeTo(c: Color4, t: number): void { this.fade = [...c]; this.fadeTime = t; }
  fadeToOrigin(t: number): void { this.fadeTo(this.origin(), t); }
  frameMove(dt: number): void {
    if (this.fadeTime === 0 || this.now.every((x, i) => x === this.fade[i])) return;
    for (let i = 0; i < 4; i++) this.now[i] = this.now[i]! + ((this.fade[i]! - this.now[i]!) / this.fadeTime) * dt;
    this.fadeTime -= dt;
    if (this.fadeTime <= 0) this.now = [...this.fade];
  }
}

export interface DrawState {
  /** RenderParam.color handed to CKTDGXRenderer for this object. */
  color: Color4;
  /** CKTDGObject::IsAlphaObject() after Prepare: decides the alpha group and the blend state. */
  alpha: boolean;
  renderType: number;
  lightPos: Vec3;
  fog?: FogParams;
  zEnable: boolean;
  zWrite: boolean;
  alphaTest: boolean;
  cullMode: number;
  srcBlend: number;
  destBlend: number;
  texOffset0: [number, number];
}

/**
 * Mesh / skin mesh: OnFrameMove sets m_coColor = NowColor * m_coOriginalColor when useWorldColor;
 * Prepare clamps m_fNowAlpha to RenderParam.color.a * m_coColor.a and sets the alpha object
 * flag from RenderParam.bAlphaBlend (the script's SetAlphaObject is overwritten); Draw passes
 * color.rgb = m_coColor.rgb * RenderParam.color.rgb, color.a = m_fNowAlpha and, for static
 * meshes, bAlphaBlend = IsAlphaObject(). `t` advances the UV scroll (texOffsetStage0 += speed * dt).
 */
export function drawState(o: WorldMesh | WorldSkinMesh, w: World, t = 0): DrawState {
  const rp = o.renderParam;
  const rc = color4(rp.color);
  let co = o.coColor;
  if (o.useWorldColor) {
    const now = worldNowColor(w);
    co = now.map((x, i) => Math.fround(x * o.coOriginalColor[i]!)) as Color4;
  }
  const full = Math.fround(rc[3] * co[3]);
  const nowAlpha = Math.min(1, full); // m_fNowAlpha starts at 1 and is clamped down to `full`
  const alpha = nowAlpha >= full ? !!rp.bAlphaBlend : true;
  const off = vec2(rp.texOffsetStage0);
  return {
    color: [Math.fround(co[0] * rc[0]), Math.fround(co[1] * rc[1]), Math.fround(co[2] * rc[2]), nowAlpha],
    alpha,
    renderType: rp.renderType,
    lightPos: o.lightPos,
    fog: rp.bFog && rp.bFogShow ? { nearX: rp.fogNearX, farX: rp.fogFarX, nearY: rp.fogNearY, farY: rp.fogFarY, color: color4(rp.fogColor), density: rp.fogDensity } : undefined,
    zEnable: rp.bZEnable !== false,
    zWrite: rp.bZWriteEnable !== false,
    alphaTest: !!rp.bAlphaTestEnable,
    cullMode: rp.cullMode,
    srcBlend: rp.srcBlend,
    destBlend: rp.destBlend,
    texOffset0: [off[0] + o.tex0UVSpeed[0] * t, off[1] + o.tex0UVSpeed[1] * t],
  };
}

/** CKTDGSkyDome: OnFrameMove SetColorFactor(NowColor) and SetAlphaObject(RenderParam.bAlphaBlend); force layer. */
export function skyDrawState(s: WorldSkyDome, w: World, t = 0): DrawState {
  const rp = s.renderParam;
  const now = worldNowColor(w);
  const color: Color4 = s.useWorldColor ? (now.map((x, i) => Math.fround(x * s.skyDomeColor[i]!)) as Color4) : [...s.skyDomeColor];
  const off = vec2(rp.texOffsetStage0);
  return {
    color,
    alpha: !!rp.bAlphaBlend,
    renderType: rp.renderType,
    lightPos: vec3(rp.lightPos),
    fog: rp.bFog && rp.bFogShow ? { nearX: rp.fogNearX, farX: rp.fogFarX, nearY: rp.fogNearY, farY: rp.fogFarY, color: color4(rp.fogColor), density: rp.fogDensity } : undefined,
    zEnable: rp.bZEnable !== false,
    zWrite: rp.bZWriteEnable !== false,
    alphaTest: !!rp.bAlphaTestEnable,
    cullMode: rp.cullMode,
    srcBlend: rp.srcBlend,
    destBlend: rp.destBlend,
    texOffset0: [off[0] + s.tex0UVSpeed[0] * t, off[1] + s.tex0UVSpeed[1] * t],
  };
}

/** CKTDGManager::MapLayerGroup */
export function layerGroup(layer: number): number {
  if (layer <= 26) return layer;
  if (layer <= 100) return 27;
  if (layer <= 200) return 28;
  if (layer <= 300) return 29;
  if (layer <= 400) return 30;
  return 31;
}
