/**
 * Effect-set preview: one CX2EffectSet templet played by a unit standing at the origin, facing
 * right (+X; dirDegree 0), with the game's mesh players / particle systems / camera shake.
 *
 * The unit (ModelUnit) is a motion .x (skeleton + its own meshes) playing one clip once from the
 * moment the set starts, which is what ESTT_ANIM start times are measured against
 * (GetNowAnimationTime). Without a model it is an invisible point whose "animation" clock is the
 * set's elapsed time and whose bones all resolve to GetHeadBonePos (pos + 170).
 * ET_DAMAGE_EFFECT entries run on a DamageEffectEngine when the damage templets are given
 * (opt.damage): their main meshes / particles / children / camera shakes, without damage checks.
 * The set is played again `pause` seconds after it ended (or after `maxTime`).
 */
import { CameraShake, type ShakeOffset } from "../engine/camerashake.ts";
import { damageEffectClosure, type DamageEffectTemplet } from "../engine/damageeffects.ts";
import { DamageEffectEngine } from "../engine/damageeffectsim.ts";
import { EffectSetEngine, effectTarget, type EffectSetInstance, type EffectUnit } from "../engine/effectsetsim.ts";
import type { EffectSetData, EffectSetId, EffectSets } from "../engine/effectsets.ts";
import type { ParticleSystemId, ParticleSystems } from "../engine/particles.ts";
import { defaultRand, ParticleEngine, type Rand } from "../engine/particlesim.ts";
import type { XMeshPlayerId, XMeshPlayers } from "../engine/xmeshplayers.ts";
import { XMeshEngine } from "../engine/xmeshsim.ts";
import type { XMeshTemplet } from "../formats/xmeshplayer.ts";
import type { XetFile } from "../formats/xet.ts";
import { unitViewerRenderParam, type GpuModel, type TextureSource, type XRenderer } from "./gpu.ts";
import { lookAtLH, mul, rotationYawPitchRoll, type Mat4, type Vec3 } from "./math.ts";
import { combine, sampleLocal, skinMeshDrawOrder, type Clip, type Model } from "./model.ts";
import { ParticleRenderer } from "./particles.ts";
import { drawSorted, loadParticleResources, particleDrawEntries, XL_UNIT_0, type DrawEntry, type WorldCamera, type WorldParticles } from "./world.ts";
import { XMeshDrawer } from "./xmesh.ts";

const DEG = Math.PI / 180;

/** A game unit stand-in: position / facing plus an optional motion model playing one clip. */
export class ModelUnit implements EffectUnit {
  pos: Vec3 = [0, 0, 0];
  landPos: Vec3 = [0, 0, 0];
  isRight = true;
  dirVector: Vec3 = [1, 0, 0];
  rotateDegree: Vec3 = [0, 0, 0];
  scaleByUnit: Vec3 = [1, 1, 1];
  /** seconds since the clip started */
  time = 0;
  readonly world: Float32Array;
  private readonly frameIndex = new Map<string, number>();

  constructor(readonly model?: Model, readonly clip?: Clip) {
    this.world = new Float32Array((model?.frames.length ?? 0) * 16);
    model?.frames.forEach((f, i) => { if (!this.frameIndex.has(f.name)) this.frameIndex.set(f.name, i); });
    this.setTime(0);
  }

  /** clip length in seconds (0 without a clip) */
  get duration(): number { return this.clip ? this.clip.period / this.clip.ticksPerSecond : 0; }

  /** the skin anim's root: Scale * RotateDegree(dirDegree) * Move(pos) */
  matrix(): Mat4 {
    const m = rotationYawPitchRoll(new Float32Array(16), this.rotateDegree[1] * DEG, this.rotateDegree[0] * DEG, this.rotateDegree[2] * DEG);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) m[r * 4 + c]! *= this.scaleByUnit[r]!;
    m[12] = this.pos[0]; m[13] = this.pos[1]; m[14] = this.pos[2];
    return m;
  }

  /** play the clip once (XAP_ONE: held on the last frame) */
  setTime(t: number): void {
    this.time = t;
    if (!this.model) return;
    const secs = Math.min(t, this.duration);
    combine(this.model, sampleLocal(this.model, this.clip, this.clip ? secs * this.clip.ticksPerSecond : 0), this.matrix(), this.world);
  }

  bonePos(name: string): Vec3 | undefined {
    const i = this.frameIndex.get(name);
    if (i === undefined) return undefined;
    return [this.world[i * 16 + 12]!, this.world[i * 16 + 13]!, this.world[i * 16 + 14]!];
  }
  boneMatrix(name: string): Mat4 | undefined {
    const i = this.frameIndex.get(name);
    return i === undefined ? undefined : this.world.slice(i * 16, i * 16 + 16);
  }
  /** CX2GUUser::GetHeadBonePos: Bip01_Head + 70 */
  headBonePos(): Vec3 {
    const h = this.bonePos("Bip01_Head");
    return h ? [h[0], h[1] + 70, h[2]] : [this.pos[0], this.pos[1] + 170, this.pos[2]];
  }
  animTime(): number | undefined {
    return this.clip ? Math.min(this.time, this.duration) : this.time;
  }
}

export type EffectModelLoader = (name: string) => Promise<Model | undefined>;
export type EffectTextureLoader = (name: string) => Promise<TextureSource | undefined> | TextureSource | undefined;
export type EffectXetLoader = (name: string) => Promise<XetFile | undefined>;

export interface EffectSetPreview {
  set: EffectSetId;
  name: string;
  data: EffectSetData;
  engine: EffectSetEngine;
  /** the damage effects of the set (undefined without damage templets) */
  damage?: DamageEffectEngine;
  xmeshes: XMeshEngine;
  particles: WorldParticles;
  drawer: XMeshDrawer;
  camera: CameraShake;
  unit: ModelUnit;
  /** the playing instance (undefined between loops) */
  inst?: EffectSetInstance;
  starts: number;
  time: number;
  /** this frame's camera shake */
  shake: ShakeOffset;
  missing: string[];
  step(dt: number): void;
  restart(): void;
  /** the camera moved by the current shake */
  shaken(cam: WorldCamera): WorldCamera;
  draw(pass: GPURenderPassEncoder, cam: WorldCamera): { drawn: number; meshes: number; particles: number };
  destroy(): void;
}

/**
 * Every mesh-player / particle templet a set can create (names and hyper names); with damage
 * templets also the game-major meshes / particles of its damage effects and their children.
 */
export function effectSetRefs(data: EffectSetData, damageTemplets?: Map<string, DamageEffectTemplet>): { meshes: { player: XMeshPlayerId; name: string }[]; particles: { system: ParticleSystemId; sequence: string }[]; damage: string[] } {
  const meshes: { player: XMeshPlayerId; name: string }[] = [];
  const particles: { system: ParticleSystemId; sequence: string }[] = [];
  const damage: string[] = [];
  for (const e of data.effects) {
    const t = effectTarget(e.type);
    for (const n of [e.name, e.hyperName].filter(Boolean)) {
      if (t?.kind === "mesh") meshes.push({ player: t.id, name: n });
      else if (t?.kind === "particle") particles.push({ system: t.id, sequence: n });
      else if (t?.kind === "damage") damage.push(n);
    }
  }
  if (damageTemplets) {
    const c = damageEffectClosure(damageTemplets, damage);
    for (const n of c.meshes) meshes.push({ player: "gameMajor", name: n });
    for (const n of c.particles) particles.push({ system: "gameMajor", sequence: n });
  }
  return { meshes, particles, damage };
}

export async function buildEffectSetPreview(
  r: XRenderer, sets: EffectSets, systems: ParticleSystems, players: XMeshPlayers, set: EffectSetId, name: string,
  loadModel: EffectModelLoader, loadTexture: EffectTextureLoader, loadXet: EffectXetLoader,
  opt: { unit?: { model: Model; clip?: string }; hyper?: boolean; pause?: number; maxTime?: number; rand?: Rand; damage?: Map<string, DamageEffectTemplet> } = {},
): Promise<EffectSetPreview | undefined> {
  const data = sets.sets[set].get(name);
  if (!data) return undefined;
  const rand = opt.rand ?? defaultRand;
  const refs = effectSetRefs(data, opt.damage);
  const drawer = new XMeshDrawer(r);
  const templets: XMeshTemplet[] = [];
  for (const m of refs.meshes) { const t = players.players[m.player].get(m.name); if (t) templets.push(t); }
  await drawer.preload(templets, loadModel, loadTexture, loadXet);
  const owned: GPUTexture[] = [];
  const tex = async (n: string) => {
    try {
      const src = await loadTexture(n);
      if (!src) return undefined;
      const g = r.texture(src);
      if (g !== src) owned.push(g);
      return g;
    } catch { return undefined; }
  };
  const res = await loadParticleResources(r, { systems, rand, xet: loadXet }, refs.particles, loadModel, loadTexture, tex);
  const missing = [...new Set([...drawer.missing, ...res.missing, ...[...res.textures].filter(([, g]) => !g).map(([n]) => n)])];

  // the unit
  const model = opt.unit?.model;
  const clip = model && opt.unit?.clip !== undefined ? model.clips.find((c) => c.name === opt.unit!.clip) : undefined;
  const unit = new ModelUnit(model, clip);
  let unitG: GpuModel | undefined;
  let unitOrder: number[] = [];
  if (model && model.meshes.length) {
    const names = new Set<string>();
    for (const m of model.meshes) for (const mat of m.materials) if (mat.texture) names.add(mat.texture);
    const got = new Map<string, TextureSource | undefined>();
    await Promise.all([...names].map(async (n) => { try { got.set(n.toUpperCase(), await loadTexture(n)); } catch { got.set(n.toUpperCase(), undefined); } }));
    unitG = r.upload(model, (n) => got.get(n.toUpperCase()), unitViewerRenderParam());
    unitOrder = skinMeshDrawOrder(model);
  }

  const particleEngine = new ParticleEngine(systems, rand);
  const xmeshes = new XMeshEngine(players, drawer.resolver, rand);
  xmeshes.onCreate = (inst) => { if (inst.skin) inst.boneMatrix = (n) => drawer.frameMatrix(inst, n); };
  const camera = new CameraShake(rand);
  // GetRandomFloat of the owner (sin moves): from the preview's generator
  const damage = opt.damage ? new DamageEffectEngine(opt.damage, particleEngine, xmeshes, { camera, random: () => (rand() % 32768) / 32768 }) : undefined;
  const engine = new EffectSetEngine(sets, particleEngine, xmeshes, camera, () => unit.pos, damage);
  const pause = opt.pause ?? 0.6, maxTime = opt.maxTime ?? 8;
  let wait = 0;
  let view = { eye: [0, 150, -1000] as Vec3, lookAt: [0, 100, 0] as Vec3 };
  const pv: EffectSetPreview = {
    set, name, data, engine, damage, xmeshes, drawer, camera, unit, starts: 0, time: 0, missing,
    shake: { eye: [0, 0, 0], lookAt: [0, 0, 0] },
    particles: {
      engine: particleEngine, objects: [], renderer: new ParticleRenderer(r.device, r.format, r.depthFormat, r.sampleCount),
      textures: res.textures, meshes: res.meshes, meshAssets: res.meshAssets, step: (dt) => pv.step(dt),
    },
    restart() {
      for (const i of [...engine.instances]) engine.stop(i);
      damage?.clear();
      for (const i of [...xmeshes.instances]) xmeshes.destroy(i);
      for (const s of particleEngine.instances()) particleEngine.destroy(s);
      particleEngine.step(0);
      camera.shakeRandom(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, false);
      unit.setTime(0);
      pv.inst = engine.play(set, name, unit, { hyper: opt.hyper });
      pv.starts++;
      pv.time = 0;
    },
    step(dt) {
      pv.time += dt;
      unit.setTime(unit.time + dt);
      engine.step(dt);
      damage?.step(dt);
      xmeshes.step(dt);
      particleEngine.step(dt);
      pv.shake = camera.update(dt, view.eye, view.lookAt);
      if (engine.instances.length === 0 || pv.time >= maxTime) {
        if (pv.inst && engine.instances.includes(pv.inst)) engine.stop(pv.inst);
        pv.inst = undefined;
        // let what the set left behind (particles without a set, finishing meshes) play out
        const leftovers = xmeshes.instances.length + particleEngine.instances().length + (damage?.live.length ?? 0);
        wait += dt;
        if ((leftovers === 0 && wait >= pause) || wait >= pause + 3) { wait = 0; pv.restart(); }
      }
    },
    shaken(cam) {
      view = { eye: [...cam.eye] as Vec3, lookAt: [...cam.lookAt] as Vec3 };
      const s = pv.shake;
      if (!s.eye.some((v) => v !== 0) && !s.lookAt.some((v) => v !== 0)) return cam;
      const eye: Vec3 = [cam.eye[0] + s.eye[0], cam.eye[1] + s.eye[1], cam.eye[2] + s.eye[2]];
      const lookAt: Vec3 = [cam.lookAt[0] + s.lookAt[0], cam.lookAt[1] + s.lookAt[1], cam.lookAt[2] + s.lookAt[2]];
      const v = lookAtLH(new Float32Array(16), eye, lookAt, [0, 1, 0]);
      return { ...cam, eye, lookAt, view: v, viewProj: mul(new Float32Array(16), v, cam.proj) };
    },
    draw(pass, cam) {
      const count = { instances: 0, particles: 0 };
      const entries: DrawEntry[] = [];
      if (unitG) {
        const g = unitG;
        r.pose(g, unit.world);
        const p = unit.pos;
        entries.push({
          layer: XL_UNIT_0, forceLayer: false, alpha: false, hint: [2, 1, 0],
          dist: Math.hypot(p[0] - cam.eye[0], p[1] - cam.eye[1], p[2] - cam.eye[2]),
          draw: () => { r.draw(pass, g, cam.viewProj, unitOrder); return 1; },
        });
      }
      entries.push(...drawer.entries(pass, xmeshes, cam, count));
      entries.push(...particleDrawEntries(pass, pv.particles, cam, count));
      const drawn = drawSorted(entries);
      return { drawn, meshes: count.instances, particles: count.particles };
    },
    destroy() {
      drawer.destroy();
      pv.particles.renderer.destroy();
      pv.particles.meshes.destroy();
      if (unitG) r.destroy(unitG);
      for (const g of owned) g.destroy();
    },
  };
  pv.restart();
  return pv;
}

