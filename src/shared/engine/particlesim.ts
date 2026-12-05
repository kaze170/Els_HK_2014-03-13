/**
 * CKTDGParticleSystem simulation (KTDXLIB/KTDGParticleSystem.cpp/.h), the instance side of the
 * templets compiled by formats/particle.ts. Ported with the defines of this build:
 *   X2OPTIMIZE_PARTICLE_AND_ETC_SIMULATION (+ _VELOCITY_ACCUM_BUG_FIX), X2OPTIMIZE_PARTICLE_AND_ETC_HANDLE,
 *   PARTICLE_EMIT_REGION_TEST, PARTICLE_SPHERICAL_EMIT_TEST, PARTICLE_STRETCH_TEST,
 *   PARTICLE_NOTAPPLY_UNITSCALE, GIANT_UNIT_GIANT_EFFECT_TEST, SKINMESH_PARTICLE_TEST;
 *   STOP_UNIT_STOP_EFFECT_TEST is off.
 *
 * Templet ("compile-time") rolls: ProcessEventSequenceBlock stores one GetRandomNumInRange() of
 * TRIGGERCOUNT, TRIGGERTIME, DRAWCOUNT, LANDPOS, BLACKHOLEPOS, LIGHTPOS, ADDROTATEREL and
 * SPHERICAL_EMITROTATION (degrees -> radians) on the templet, so every instance of a templet shares
 * them for the life of the process. ParticleEngine rolls each templet once (templetRolls).
 *
 * GetCloneSequence copies the templet and opens its resources by the type at clone time:
 * PT_MESH -> OpenMesh, PT_SKINMESH -> OpenSkinMesh, otherwise OpenTexture, which maps the index of
 * each TEXTURE event in the templet event list to its texture (m_TextureMap) and gives that event
 * the same id. A particle starts with texture id 0. OnFrameRender_VERTEX_PARTICLE draws, per entry of
 * m_TextureMap, the particles whose id matches: particles of a sequence without TEXTURE events, or
 * with a type changed after the clone (SetParticleType), draw nothing.
 *
 * Randomness: `Rand` returns MSVC rand() values in [0, RAND_MAX = 0x7fff]; msvcRand(seed) is the
 * CRT generator (deterministic tests and snapshots), defaultRand uses Math.random.
 */
import type { ParticleSequence, ParticleEvent, Range, Vec3Range, Vec2Range, ColorRange } from "../formats/particle.ts";
import { ParticleType, BillboardType } from "../formats/particle.ts";
import type { ParticleSystemId, ParticleSystems } from "./particles.ts";
import { invert, mul, rotationYawPitchRoll, transformPoint, identity, cross, norm, type Mat4, type Vec3 } from "../render/math.ts";

export const RAND_MAX = 0x7fff;
export type Rand = () => number;

/** MSVC CRT rand(): holdrand = holdrand * 214013 + 2531011; return (holdrand >> 16) & 0x7fff. */
export function msvcRand(seed = 1): Rand {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 214013) + 2531011) >>> 0;
    return (s >>> 16) & 0x7fff;
  };
}
export const defaultRand: Rand = () => Math.floor(Math.random() * (RAND_MAX + 1));

/** RandomNumber(float, float) (MinMax.cpp) */
export function randomNumber(rand: Rand, lo: number, hi: number): number {
  if (lo === hi) return lo;
  return (rand() / RAND_MAX) * Math.abs(hi - lo) + lo;
}
const rnd = (rand: Rand, r: Range) => randomNumber(rand, r[0], r[1]);
function rndV<T extends number[]>(rand: Rand, r: [T, T]): T {
  return r[0].map((lo, i) => randomNumber(rand, lo, r[1][i]!)) as T;
}
/** RandomFloat (KTDXCommonFunc.h): rand() % 10001 / 10000 */
function randomFloat(rand: Rand, lo: number, hi: number): number {
  if (lo === hi) return lo;
  return ((rand() % 10001) / 10000) * (hi - lo) + lo;
}

const DEG = Math.PI / 180;
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const isZero = (a: ArrayLike<number>) => a[0] === 0 && a[1] === 0 && a[2] === 0;
const lerpTo = <T extends number[]>(cur: T, fin: T, k: number): T => cur.map((v, i) => v + (fin[i]! - v) * k) as T;
/** D3DXVec3Transform / TransformCoord by D3DXMatrixRotationYawPitchRoll(yaw, pitch, roll) */
function rotateYPR(v: Vec3, yaw: number, pitch: number, roll: number): Vec3 {
  const m = rotationYawPitchRoll(new Float32Array(16), yaw, pitch, roll);
  const r = transformPoint(m, v[0], v[1], v[2]);
  return [r[0], r[1], r[2]];
}
const rotateDeg = (v: Vec3, deg: Vec3) => rotateYPR(v, deg[1] * DEG, deg[0] * DEG, deg[2] * DEG);

/** Values ProcessEventSequenceBlock rolls once into the templet. */
export interface TempletRolls {
  triggerCount: number;
  triggerTime: number;
  drawCount: number;
  landPosition: number;
  blackHolePosition: Vec3;
  lightPos: Vec3;
  addRotateRel: Vec3;
  /** radians */
  sphericalEmitRotation: Vec3;
}

export function rollTemplet(t: ParticleSequence, rand: Rand): TempletRolls {
  return {
    triggerCount: Math.trunc(rnd(rand, t.triggerCount)),
    triggerTime: rnd(rand, t.triggerTime),
    drawCount: Math.trunc(rnd(rand, t.drawCount)),
    landPosition: rnd(rand, t.landPosition),
    blackHolePosition: rndV(rand, t.blackHolePosition),
    lightPos: rndV(rand, t.lightPos),
    addRotateRel: rndV(rand, t.addRotateRel),
    sphericalEmitRotation: t.sphericalEmitRotation ? scale(rndV(rand, t.sphericalEmitRotation), Math.PI / 180) : [0, 0, 0],
  };
}

/** CKTDGParticleSystem::CParticle */
export class Particle {
  lifetime = 1;
  age = 0;
  eventTimer = 0;
  eventTimerOld = 0;
  eventTimerVelocity = 0;
  color: [number, number, number, number] = [1, 1, 1, 1];
  colorFinal: [number, number, number, number] = [1, 1, 1, 1];
  size: Vec3 = [1, 1, 1];
  sizeFinal: Vec3 = [1, 1, 1];
  posOld: Vec3 = [0, 0, 0];
  stretchScale = 1;
  stretchScaleFinal = 1;
  pos: Vec3 = [0, 0, 0];
  posOrg: Vec3 = [0, 0, 0];
  velocity: Vec3 = [0, 0, 0];
  noVelocityToAccumPos = false;
  velocityToAccumPos: Vec3 = [0, 0, 0];
  velocityFinal: Vec3 = [0, 0, 0];
  positionGap: Vec3 = [0, 0, 0];
  positionFinal: Vec3 = [0, 0, 0];
  uv: [[number, number], [number, number], [number, number]] = [[0, 0], [0, 0], [0, 0]];
  uvFinal: [[number, number], [number, number], [number, number]] = [[0, 0], [0, 0], [0, 0]];
  axisRotateDegree: Vec3 = [0, 0, 0];
  rotate: Vec3 = [0, 0, 0];
  rotateFinal: Vec3 = [0, 0, 0];
  rotateLocal: Vec3 = [0, 0, 0];
  dirSpeed = 0;
  dirSpeedFinal = 0;
  blackHoleSpeed: Vec3 = [0, 0, 0];
  blackHoleTime = 0;
  resetCrash = 0.01;
  nowResetCrash = 0;
  crash: Vec3 = [0, 0, 0];
  textureID = 0;
  screwValue = -1;
  screwRotateSpeed = 10;
  traceSeqs: SequenceInstance[] = [];
  /** PT_SKINMESH: m_pXSkinAnim's matrix (set on each OnFrameMove; undefined before the first) and play time */
  skinMatrix?: Mat4;
  skinTime = 0;

  /** SetVelocity(v, bInvalidateAccumPos) */
  setVelocity(v: Vec3, invalidate = true): void {
    this.velocity = v;
    if (invalidate) { this.velocityToAccumPos = [0, 0, 0]; this.noVelocityToAccumPos = true; }
  }
  resetVelocityToAccumPos(): void { this.velocityToAccumPos = [0, 0, 0]; this.noVelocityToAccumPos = false; }
  /** UpdateVelocityAccumPosAndEventTimer (_VELOCITY_ACCUM_BUG_FIX) */
  updateVelocityAccum(time: number): void {
    if (this.eventTimerVelocity < time) this.velocityToAccumPos = add(this.velocityToAccumPos, scale(this.velocity, time - this.eventTimerVelocity));
    this.eventTimerVelocity = time;
  }
  clearTraceSeqList(): void {
    for (const s of this.traceSeqs) if (!s.deleted) s.setAutoDie();
    this.traceSeqs = [];
  }

  /** CParticle::OnFrameMove: false when the particle died. */
  onFrameMove(dt: number, master: SequenceInstance): boolean {
    this.age += dt;
    this.eventTimerOld = this.eventTimer;
    this.eventTimerVelocity = this.eventTimer;
    this.eventTimer += dt;
    this.nowResetCrash += dt;
    if (this.noVelocityToAccumPos) {
      this.noVelocityToAccumPos = false;
      this.velocityToAccumPos = add(this.velocityToAccumPos, scale(this.velocity, dt));
    }
    this.posOld = [...this.pos];
    if (this.age >= this.lifetime) {
      this.clearTraceSeqList();
      return false;
    }
    if (isZero(this.axisRotateDegree)) {
      this.pos = add(this.pos, this.velocityToAccumPos);
      this.resetVelocityToAccumPos();
    } else {
      const gap = this.velocityToAccumPos;
      this.resetVelocityToAccumPos();
      this.pos = add(this.pos, rotateDeg(gap, this.axisRotateDegree));
    }
    this.pos = add(this.pos, this.positionGap);
    if (this.dirSpeed !== 0) {
      const dir = rotateDeg([1, 0, 0], add(this.rotate, this.rotateLocal));
      this.pos = add(this.pos, scale(dir, this.dirSpeed * dt));
    }
    this.pos = add(this.pos, scale(this.blackHoleSpeed, dt));
    // PT_SKINMESH (SKINMESH_PARTICLE_TEST, GIANT_UNIT_GIANT_EFFECT_TEST): the particle's CKTDGXSkinAnim
    // gets Rotate(rotate + rotateLocal) / Move(pos + crash) / Scale(size * scaleFactor * scaleByUnit),
    // then OnFrameMove (XAP_LOOP of animation 0)
    if (master.particleType === ParticleType.PT_SKINMESH) {
      const posCrash = add(this.pos, this.crash);
      this.crash = [0, 0, 0];
      const rot = add(this.rotate, this.rotateLocal);
      const S: Vec3 = [0, 1, 2].map((k) => this.size[k]! * master.scaleFactor[k]! * master.scaleByUnit[k]!) as Vec3;
      this.skinMatrix = srtMatrix(S, rotationYawPitchRoll(new Float32Array(16), rot[1] * DEG, rot[0] * DEG, rot[2] * DEG), posCrash);
      this.skinTime += dt;
    }
    this.traceSeqs = this.traceSeqs.filter((s) => !s.deleted);
    for (const s of this.traceSeqs) s.setPosition(this.pos);
    return true;
  }
}

/** Fade ratio of the optimized event OnFrameMove: (new - max(old, min)) / (max - max(old, min)), clamped. */
function fadeRatio(oldT: number, newT: number, t: Range): number {
  const o = oldT < t[0] ? t[0] : oldT;
  const r = (newT - o) / (t[1] - o);
  return Math.max(0, Math.min(1, r));
}

/** CParticleEvent_*::OnFrameMove (optimized simulation). */
export function runEventOnParticle(e: ParticleEvent, eventIndex: number, p: Particle, rand: Rand): void {
  const fOld = p.eventTimerOld, fNew = p.eventTimer, t = e.time;
  // generic "set / fade toward Final" pattern of Color, Size, Tex*UV, Rotate, DirSpeed, Stretch
  const fadeGeneric = <T>(roll: () => T, get: () => T, set: (v: T) => void, getFinal: () => T, setFinal: (v: T) => void, lerp: (cur: T, fin: T, k: number) => T) => {
    if (!e.fade) { set(roll()); return; }
    if (fOld <= t[0]) setFinal(roll());
    if (t[1] <= fNew) set(getFinal());
    else set(lerp(get(), getFinal(), fadeRatio(fOld, fNew, t)));
  };
  const lerpN = (c: number, f: number, k: number) => c + (f - c) * k;
  switch (e.name) {
    case "COLOR":
      fadeGeneric(() => rndV(rand, e.value as ColorRange), () => p.color, (v) => { p.color = v; }, () => p.colorFinal, (v) => { p.colorFinal = v; }, lerpTo);
      break;
    case "SIZE":
      fadeGeneric(() => rndV(rand, e.value as Vec3Range), () => p.size, (v) => { p.size = v; }, () => p.sizeFinal, (v) => { p.sizeFinal = v; }, lerpTo);
      break;
    case "SCALE": {
      const s = () => rnd(rand, e.value as Range);
      if (!e.fade) { p.size = scale(p.size, s()); break; }
      if (fOld <= t[0]) p.sizeFinal = scale(p.size, s());
      if (t[1] <= fNew) p.size = [...p.sizeFinal];
      else p.size = lerpTo(p.size, p.sizeFinal, fadeRatio(fOld, fNew, t));
      break;
    }
    case "VELOCITY": {
      const v = e.value as Vec3Range;
      if (!e.fade) {
        p.updateVelocityAccum(t[0]);
        p.setVelocity(rndV(rand, v), false);
        break;
      }
      if (fOld <= t[0]) {
        p.updateVelocityAccum(t[0]);
        p.velocityFinal = rndV(rand, v);
      }
      const fOld2 = Math.max(p.eventTimerVelocity, t[0]);
      const fNew2 = Math.min(fNew, t[1]);
      if (fOld2 < fNew2) {
        const ratio = Math.max(0, Math.min(1, (fNew2 - fOld2) / (t[1] - fOld2)));
        const remain = sub(p.velocityFinal, p.velocity);
        p.setVelocity(add(p.velocity, scale(remain, ratio * 0.5)), false);
        p.updateVelocityAccum(fNew2);
        // GetVelocity() already includes the half step above
        p.setVelocity(add(p.velocity, scale(remain, ratio)), false);
      }
      if (t[1] <= fNew) p.setVelocity([...p.velocityFinal], false);
      break;
    }
    case "POSITION": {
      const v = e.value as Vec3Range;
      if (!e.fade) { p.pos = rndV(rand, v); p.positionGap = [0, 0, 0]; break; }
      if (fOld <= t[0]) p.positionFinal = rndV(rand, v);
      if (t[1] <= fNew) {
        // a fresh roll, not PositionFinal
        p.pos = rndV(rand, v);
        p.positionGap = [0, 0, 0];
      } else {
        p.positionGap = scale(sub(p.positionFinal, p.pos), fadeRatio(fOld, fNew, t));
      }
      break;
    }
    case "TEX0UV": case "TEX1UV": case "TEX2UV": {
      const k = Number(e.name[3]);
      fadeGeneric(() => rndV(rand, e.value as Vec2Range), () => p.uv[k]!, (v) => { p.uv[k] = v; }, () => p.uvFinal[k]!, (v) => { p.uvFinal[k] = v; }, lerpTo);
      break;
    }
    case "ROTATE":
      fadeGeneric(() => rndV(rand, e.value as Vec3Range), () => p.rotateLocal, (v) => { p.rotateLocal = v; }, () => p.rotateFinal, (v) => { p.rotateFinal = v; }, lerpTo);
      break;
    case "DIRSPEED":
      fadeGeneric(() => rnd(rand, e.value as Range), () => p.dirSpeed, (v) => { p.dirSpeed = v; }, () => p.dirSpeedFinal, (v) => { p.dirSpeedFinal = v; }, lerpN);
      break;
    case "STRETCH":
      fadeGeneric(() => rnd(rand, e.value as Range), () => p.stretchScale, (v) => { p.stretchScale = v; }, () => p.stretchScaleFinal, (v) => { p.stretchScaleFinal = v; }, lerpN);
      break;
    case "BLACKHOLETIME":
      p.blackHoleTime = rnd(rand, e.value as Range);
      break;
    case "CRASH":
      if (p.nowResetCrash < p.resetCrash) return;
      p.nowResetCrash = 0;
      if (t[0] > p.eventTimer || t[1] < p.eventTimer) p.crash = [0, 0, 0];
      else p.crash = rndV(rand, e.value as Vec3Range);
      break;
    case "RESETCRASH":
      p.resetCrash = rnd(rand, e.value as Range);
      break;
    case "TEXTURE":
      p.textureID = eventIndex;
      break;
    case "EVENTTIMER":
      p.updateVelocityAccum(t[0]);
      p.eventTimer = rnd(rand, e.value as Range);
      break;
  }
}

export interface CreateOptions {
  /** -1 keeps the templet emit rate */
  minEmitRate?: number;
  maxEmitRate?: number;
  drawCount?: number;
  triggerCount?: number;
  triggerTime?: number;
  cullCheck?: boolean;
  latency?: number;
  /** bNextFrame: start in the next system frame (the ready list) */
  nextFrame?: boolean;
}

/** CKTDGParticleSystem::CParticleEventSequence (an instance cloned from a templet). */
export class SequenceInstance {
  readonly name: string;
  /** CKTDGObject::SetOverUI: drawn after the dialogs (CKTDGManager::FrontUIRender's OverUI chain) */
  overUI = false;
  /** SetResolutionConvert (undefined: the templet's RESOLUTION_CONVERT) */
  resolutionConvert?: boolean;
  particleType: ParticleType;
  /** particle type at clone time (which resources GetCloneSequence opened) */
  readonly openedAs: ParticleType;
  /** m_TextureMap: templet event index -> texture name (OpenTexture) */
  readonly textures = new Map<number, string>();
  emitRate: Range;
  position: Vec3 = [0, 0, 0];
  oldPosition: Vec3 = [0, 0, 0];
  velocity: Vec3 = [0, 0, 0];
  axisAngleDegree: Vec3 = [0, 0, 0];
  triggerCount: number;
  triggerTime: number;
  drawCount: number;
  billboardType: BillboardType;
  time = 0;
  elapsed = 0;
  count = 0;
  numNewPartsExcess = 0;
  latency = 0;
  cullCheck = true;
  showObject = true;
  triggerWait = false;
  deleted = false;
  /** m_fLandPosition (the templet roll; SetLandPosition overrides it) */
  landPosition: number;
  scaleFactor: Vec3 = [1, 1, 1];
  scaleByUnit: Vec3 = [1, 1, 1];
  addRotate: Vec3 = [0, 0, 0];
  boundingRadius = 0;
  /** m_bReverseY (ARA_CHANGE_CLASS_FIRST), never set for world particles */
  reverseY = false;
  /** SetTrace( b ): overrides the templet's TRACE (the hyper boost handles turn it on) */
  traceOverride?: boolean;
  particles: Particle[] = [];

  constructor(readonly templet: ParticleSequence, readonly rolls: TempletRolls, readonly engine: ParticleEngine, readonly system: ParticleSystemId) {
    this.name = templet.name;
    this.particleType = templet.particleType;
    this.openedAs = templet.particleType;
    this.emitRate = [...templet.emitRate];
    this.triggerCount = rolls.triggerCount;
    this.triggerTime = rolls.triggerTime;
    this.drawCount = rolls.drawCount;
    this.landPosition = rolls.landPosition;
    this.billboardType = templet.billboardType;
    if (this.openedAs !== ParticleType.PT_MESH && this.openedAs !== ParticleType.PT_SKINMESH) {
      templet.events.forEach((e, i) => { if (e.name === "TEXTURE") this.textures.set(i, e.value as string); });
    }
  }

  get layer(): number { return this.templet.layer; }
  /** m_bTrace */
  get trace(): boolean { return this.traceOverride ?? this.templet.trace; }
  get forceLayer(): boolean { return this.templet.forceLayer; }

  /** SetPosition (EQUIP_ATTACHED_PARTICLE_TRACE_TEST): bUpdateParticlePos moves the live particles along. */
  setPosition(p: Vec3, updateOld = false, updateParticles = false): void {
    if (updateParticles) {
      const d = sub(p, this.position);
      for (const q of this.particles) q.pos = add(q.pos, d);
    }
    this.position = [...p];
    if (updateOld) this.oldPosition = [...p];
  }
  setEmitRate(min: number, max: number): void { this.emitRate = [min, max]; }
  /** ChangeTexForce: every m_TextureMap entry becomes `texture` (the particles keep their texture ids) */
  changeTexForce(texture: string): void {
    for (const k of [...this.textures.keys()]) this.textures.set(k, texture);
  }
  setTriggerCount(n: number): void { this.triggerCount = n; this.count = 0; }
  setTriggerTime(t: number): void { this.triggerTime = t; this.time = 0; }
  setAutoDie(): void { this.setEmitRate(0, 0); this.setTriggerTime(0); }
  /** ClearAllParticle: every particle goes (the sequence stays) */
  clearAllParticle(): void { this.particles = []; }

  /** CParticleEventSequence::OnFrameMove */
  onFrameMove(dt: number): void {
    if (this.latency > 0) { this.latency -= dt; return; }
    const t = this.templet;
    let gapPos: Vec3 = [0, 0, 0];
    if (this.trace) {
      gapPos = sub(this.position, this.oldPosition);
      this.oldPosition = [...this.position];
    }
    if (!isZero(this.velocity)) this.position = add(this.position, rotateDeg(scale(this.velocity, dt), this.axisAngleDegree));
    if (this.triggerTime !== -1 && this.triggerTime <= this.time) {
      this.setEmitRate(0, 0);
      if (!this.triggerWait && this.particles.length === 0) this.deleted = true;
    }
    if (this.triggerCount !== -1 && this.triggerCount <= this.count) {
      this.setEmitRate(0, 0);
      if (!this.triggerWait && this.particles.length === 0) this.deleted = true;
    }
    this.time += dt;
    this.elapsed = dt;
    this.boundingRadius = 0;
    const rand = this.engine.rand;
    const alive: Particle[] = [];
    for (const p of this.particles) {
      if (!p.onFrameMove(dt, this)) {
        for (const name of t.finalSeqNames) this.engine.create(this.system, name, p.pos, { cullCheck: true, nextFrame: true });
        continue;
      }
      if (this.trace) {
        p.pos = add(p.pos, gapPos);
        p.axisRotateDegree = [...this.axisAngleDegree];
      }
      const g = rndV(rand, t.gravity);
      p.velocity = add(p.velocity, scale(g, dt));
      p.velocityToAccumPos = add(p.velocityToAccumPos, scale(g, 0.5 * dt * dt));
      if (p.blackHoleTime > 0) p.blackHoleSpeed = scale(sub(this.rolls.blackHolePosition, p.pos), 1 / p.blackHoleTime);
      this.runEvents(p);
      if (t.useLand && p.pos[1] < this.landPosition) {
        p.pos[1] = this.landPosition;
        if (p.velocity[1] < 0) {
          if (p.velocity[1] >= -50 && p.velocity[1] <= 50) {
            p.velocity[1] = 0;
            p.velocityToAccumPos[1] = 0;
          } else {
            p.velocity[1] *= -0.5;
            p.velocityToAccumPos[1] = p.velocity[1] * dt;
          }
        }
      }
      if (this.cullCheck && this.particleType !== ParticleType.PT_2D_PLANE) {
        const r = Math.hypot(p.pos[0], p.pos[1], p.pos[2]);
        if (this.boundingRadius < r) this.boundingRadius = r;
      }
      alive.push(p);
    }
    this.particles = alive;
    // create particles
    const rate = rnd(rand, this.emitRate);
    let n = Math.trunc(rate * dt);
    this.numNewPartsExcess += rate * dt - n;
    if (this.numNewPartsExcess > 1) {
      n += Math.trunc(this.numNewPartsExcess);
      this.numNewPartsExcess -= Math.trunc(this.numNewPartsExcess);
    }
    for (let q = 0; q < n; q++) {
      if (!(t.maxParticles > this.particles.length)) break;
      if (this.triggerCount !== -1 && !(this.triggerCount > this.count)) break;
      this.createNewParticle(this.position);
    }
  }

  /** RunEvent: templet events with the fade / instant trigger rules, then the velocity accumulation. */
  runEvents(p: Particle): void {
    const rand = this.engine.rand;
    this.templet.events.forEach((e, i) => {
      const fOld = p.eventTimerOld, fNew = p.eventTimer;
      if (e.fade) {
        if (fNew >= e.time[0] && fOld < e.time[1]) runEventOnParticle(e, i, p, rand);
      } else if ((fOld < e.time[0] && fNew >= e.time[0]) || (e.time[0] === 0 && fOld === 0)) {
        runEventOnParticle(e, i, p, rand);
      }
    });
    p.updateVelocityAccum(p.eventTimer);
  }

  /** CreateNewParticle */
  createNewParticle(sysPos: Vec3): Particle {
    const t = this.templet, rand = this.engine.rand;
    const p = new Particle();
    p.screwValue = t.screwValue;
    p.screwRotateSpeed = t.screwRotateSpeed;
    p.lifetime = rnd(rand, t.lifetime);
    if (t.sphericalEmitRadius && t.sphericalEmitRadius[1] !== 0) {
      const radial = rnd(rand, t.sphericalEmitRadius);
      const azimuth = rnd(rand, t.sphericalEmitAzimuth ?? [0, 0]);
      const polar = rnd(rand, t.sphericalEmitPolar ?? [0, 0]);
      let off: Vec3 = [radial * Math.cos(azimuth) * Math.cos(polar), radial * Math.sin(polar), radial * Math.sin(azimuth) * Math.cos(polar)];
      const sr = this.rolls.sphericalEmitRotation;
      if (!isZero(sr)) off = rotateYPR(off, sr[1], sr[0], sr[2]);
      if (!isZero(this.axisAngleDegree)) off = rotateDeg(off, this.axisAngleDegree);
      p.pos = add(sysPos, off);
    } else {
      const R = t.emitRadius, Rm = t.emitRadiusMin;
      let off: Vec3;
      if (!isZero(Rm[0]) || !isZero(Rm[1])) {
        off = [0, 1, 2].map((k) => (rand() % 2 === 0 ? randomFloat(rand, R[0][k]!, Rm[0][k]!) : randomFloat(rand, Rm[1][k]!, R[1][k]!))) as Vec3;
      } else {
        off = rndV(rand, R);
      }
      if (!isZero(this.axisAngleDegree)) off = rotateDeg(off, this.axisAngleDegree);
      p.pos = add(sysPos, off);
    }
    p.posOrg = [...p.pos];
    p.axisRotateDegree = [...this.axisAngleDegree];
    t.events.forEach((e, i) => { if (e.time[0] === 0) runEventOnParticle(e, i, p, rand); });
    p.rotate = add(add(p.rotate, this.addRotate), this.rolls.addRotateRel);
    for (const name of t.traceSeqNames) {
      const s = this.engine.create(this.system, name, p.pos, { cullCheck: true, nextFrame: true });
      if (s) p.traceSeqs.push(s);
    }
    this.count++;
    this.particles.push(p);
    return p;
  }
}

/** The four particle systems plus their live / ready instance lists. */
export class ParticleEngine {
  private readonly rolls = new Map<ParticleSequence, TempletRolls>();
  readonly live: Record<ParticleSystemId, SequenceInstance[]> = { uiMajor: [], uiMinor: [], gameMajor: [], gameMinor: [] };
  private readonly ready: Record<ParticleSystemId, SequenceInstance[]> = { uiMajor: [], uiMinor: [], gameMajor: [], gameMinor: [] };

  constructor(readonly systems: ParticleSystems, readonly rand: Rand = defaultRand) {}

  templetRolls(t: ParticleSequence): TempletRolls {
    let r = this.rolls.get(t);
    if (!r) this.rolls.set(t, (r = rollTemplet(t, this.rand)));
    return r;
  }

  /** CKTDGParticleSystem::CreateSequence: undefined when the templet does not exist. */
  create(system: ParticleSystemId, name: string, pos: Vec3, o: CreateOptions = {}): SequenceInstance | undefined {
    const t = this.systems.systems[system].get(name);
    if (!t) return undefined;
    const s = new SequenceInstance(t, this.templetRolls(t), this, system);
    (o.nextFrame ? this.ready : this.live)[system].push(s);
    const min = o.minEmitRate ?? -1, max = o.maxEmitRate ?? -1;
    if (max !== -1 && min !== -1) s.setEmitRate(min, max);
    s.setPosition(pos);
    if ((o.triggerCount ?? -1) !== -1) s.setTriggerCount(o.triggerCount!);
    if ((o.triggerTime ?? -1) !== -1) s.setTriggerTime(o.triggerTime!);
    if ((o.drawCount ?? -1) !== -1) s.drawCount = o.drawCount!;
    s.cullCheck = o.cullCheck ?? true;
    s.latency = o.latency ?? 0;
    return s;
  }

  /** CKTDGParticleSystem::OnFrameMove for every system: delete, move, then promote the ready list. */
  step(dt: number): void {
    for (const id of Object.keys(this.live) as ParticleSystemId[]) {
      const list = this.live[id];
      const keep: SequenceInstance[] = [];
      for (let i = 0; i < list.length; i++) {
        const s = list[i]!;
        if (s.deleted) continue;
        s.onFrameMove(dt);
        keep.push(s);
      }
      this.live[id] = keep;
      if (this.ready[id].length) {
        this.live[id].push(...this.ready[id].filter((s) => !s.deleted));
        this.ready[id] = [];
      }
    }
  }

  /** Every live instance (draw order is decided by the scene). */
  instances(): SequenceInstance[] {
    return Object.values(this.live).flat();
  }

  destroy(s: SequenceInstance): void { s.deleted = true; }
}

// ---------------------------------------------------------------------------
// Drawing: OnFrameRender_VERTEX_PARTICLE (PT_3D_PLANE)

/** One DrawPrimitive of a sequence: the particles of one texture, `drawCount` times. */
export interface ParticleBatch {
  texture: string;
  /** 6 vertices per particle: x y z (float32) + colour (D3DCOLOR as rgba bytes) + u v (float32), 24 bytes */
  vertices: ArrayBuffer;
  count: number;
  drawCount: number;
}

export const PARTICLE_VERTEX_STRIDE = 24;

/** (DWORD)D3DXCOLOR: each channel clamped to [0, 1], * 255 + 0.5. */
function colorByte(v: number): number {
  return v >= 1 ? 255 : v <= 0 ? 0 : Math.trunc(v * 255 + 0.5);
}

/** CKTDGMatrix::GetMatrix(BT_NONE): S * R * T. */
export function srtMatrix(scaleV: Vec3, R: Mat4, pos: Vec3): Mat4 {
  const S = identity(new Float32Array(16));
  S[0] = scaleV[0]; S[5] = scaleV[1]; S[10] = scaleV[2];
  const M = mul(new Float32Array(16), S, R);
  M[12] += pos[0]; M[13] += pos[1]; M[14] += pos[2];
  return M;
}

/**
 * OnFrameRenderMesh_Draw: the world matrix of a PT_MESH particle, Move(pos + crash) /
 * RotateDegree(rotate + rotateLocal) / Scale(size * scaleFactor * scaleByUnit) /
 * GetMatrix(billboardType). Consumes the CRASH offset like the C++ (SetCrash(0)).
 */
export function meshParticleMatrix(s: SequenceInstance, p: Particle, view: Mat4): Mat4 {
  const posCrash = add(p.pos, p.crash);
  p.crash = [0, 0, 0];
  const rot = add(p.rotate, p.rotateLocal);
  const R = rotationYawPitchRoll(new Float32Array(16), rot[1] * DEG, rot[0] * DEG, rot[2] * DEG);
  const S = identity(new Float32Array(16));
  S[0] = p.size[0] * s.scaleFactor[0] * s.scaleByUnit[0];
  S[5] = p.size[1] * s.scaleFactor[1] * s.scaleByUnit[1];
  S[10] = p.size[2] * s.scaleFactor[2] * s.scaleByUnit[2];
  return billboardMatrix(s.billboardType, mul(new Float32Array(16), S, R), posCrash, view);
}

/** CKTDGMatrix::GetMatrix(billboardType, pRotationMatrix): S(1) * R * bill * T. */
export function billboardMatrix(bt: BillboardType, R: Mat4, pos: Vec3, view: Mat4): Mat4 {
  const T = identity(new Float32Array(16));
  T[12] = pos[0]; T[13] = pos[1]; T[14] = pos[2];
  const V = (r: number, c: number) => view[(r - 1) * 4 + (c - 1)]!;
  let bill: Mat4 | undefined;
  if (bt !== BillboardType.BT_NONE) {
    const b = identity(new Float32Array(16));
    const set = (r: number, c: number, v: number) => { b[(r - 1) * 4 + (c - 1)] = v; };
    switch (bt) {
      case BillboardType.BT_ALL:
        set(1, 1, V(1, 1)); set(1, 2, V(2, 1)); set(1, 3, V(3, 1));
        set(2, 1, V(1, 2)); set(2, 2, V(2, 2)); set(2, 3, V(3, 2));
        set(3, 1, V(1, 3)); set(3, 2, V(2, 3)); set(3, 3, V(3, 3));
        bill = b;
        break;
      case BillboardType.BT_X:
        set(2, 2, V(2, 2)); set(2, 3, V(2, 3)); set(3, 2, V(3, 2)); set(3, 3, V(3, 3));
        bill = invert(new Float32Array(16), b);
        break;
      case BillboardType.BT_Y:
        set(1, 1, V(1, 1)); set(1, 3, V(1, 3)); set(3, 1, V(3, 1)); set(3, 3, V(3, 3));
        bill = invert(new Float32Array(16), b);
        break;
      case BillboardType.BT_Z:
        set(1, 1, V(1, 1)); set(1, 2, V(1, 2)); set(2, 1, V(2, 1)); set(2, 2, V(2, 2));
        bill = invert(new Float32Array(16), b);
        break;
    }
  }
  const RB = bill ? mul(new Float32Array(16), R, bill) : R;
  return mul(new Float32Array(16), RB, T);
}

/**
 * Vertex batches of one PT_3D_PLANE sequence for the camera `view`, in m_TextureMap order.
 * Like the C++ this consumes each particle's CRASH offset (SetCrash(0) after use).
 */
export function buildParticleBatches(s: SequenceInstance, view: Mat4): ParticleBatch[] {
  if (s.particleType !== ParticleType.PT_3D_PLANE || s.latency > 0 || s.particles.length === 0 || s.drawCount <= 0) return [];
  const out: ParticleBatch[] = [];
  const keys = [...s.textures.keys()].sort((a, b) => a - b);
  for (const texID of keys) {
    const parts = s.particles.filter((p) => p.textureID === texID);
    if (!parts.length) continue;
    const buf = new ArrayBuffer(parts.length * 6 * PARTICLE_VERTEX_STRIDE);
    const f = new Float32Array(buf), u8 = new Uint8Array(buf);
    let v = 0;
    for (const p of parts) {
      const partPos = add(p.pos, p.crash);
      p.crash = [0, 0, 0];
      let M: Mat4;
      if (p.stretchScale !== 1) {
        let y: Vec3 = [0, 1, 0];
        let dir = sub(p.pos, p.posOld);
        let z = norm(cross(y, dir));
        if (isZero(cross(y, dir))) z = [0, 0, 0];
        y = cross(dir, z);
        dir = Math.hypot(...dir) ? norm(dir) : [0, 0, 0];
        y = Math.hypot(...y) ? norm(y) : [0, 0, 0];
        const R = identity(new Float32Array(16));
        R.set([dir[0], dir[1], dir[2]], 0); R.set([y[0], y[1], y[2]], 4); R.set([z[0], z[1], z[2]], 8);
        M = billboardMatrix(s.billboardType, R, partPos, view);
      } else {
        let rot: Vec3;
        switch (s.billboardType) {
          case BillboardType.BT_X: rot = add(p.rotate, p.rotateLocal); rot[0] = p.rotateLocal[0]; break;
          case BillboardType.BT_Y: rot = add(p.rotate, p.rotateLocal); rot[1] = p.rotateLocal[1]; break;
          case BillboardType.BT_Z: rot = add(p.rotate, p.rotateLocal); rot[2] = p.rotateLocal[2]; break;
          case BillboardType.BT_NONE: rot = add(p.rotate, p.rotateLocal); break;
          default: rot = [...p.rotateLocal]; rot[1] += s.reverseY ? 180 : 0; break;
        }
        const R = rotationYawPitchRoll(new Float32Array(16), rot[1] * DEG, rot[0] * DEG, rot[2] * DEG);
        M = billboardMatrix(s.billboardType, R, partPos, view);
      }
      const sx = 0.5 * p.size[0] * s.scaleFactor[0] * p.stretchScale * s.scaleByUnit[0];
      const sy = 0.5 * p.size[1] * s.scaleFactor[1] * s.scaleByUnit[1];
      const c = [colorByte(p.color[0]), colorByte(p.color[1]), colorByte(p.color[2]), colorByte(p.color[3])];
      const uv = p.uv[0];
      const corner = (x: number, y: number, tu: number, tv: number) => {
        const q = transformPoint(M, x, y, 0);
        const o = v * (PARTICLE_VERTEX_STRIDE / 4);
        f[o] = q[0]; f[o + 1] = q[1]; f[o + 2] = q[2];
        u8.set(c, (o + 3) * 4);
        f[o + 4] = tu + uv[0]; f[o + 5] = tv + uv[1];
        v++;
      };
      corner(-sx, sy, 0, 0);
      corner(-sx, -sy, 0, 1);
      corner(sx, sy, 1, 0);
      corner(sx, sy, 1, 0);
      corner(-sx, -sy, 0, 1);
      corner(sx, -sy, 1, 1);
    }
    out.push({ texture: s.textures.get(texID)!, vertices: buf, count: parts.length, drawCount: s.drawCount });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Drawing: OnFrameRender_VERTEX_PARTICLE_RHW (PT_2D_PLANE)

/** the UI's design resolution (CKTDXApp::m_ResolutionScale = viewport / 1024 x 768) */
export const UI_WIDTH = 1024, UI_HEIGHT = 768;

/**
 * Vertex batches of one PT_2D_PLANE sequence in screen pixels (D3DFVF_XYZRHW, y down) for a
 * `screen`-sized viewport, in m_TextureMap order:
 *   partPos = pos + crash (consumed); RESOLUTION_CONVERT: partPos.xy x resolution scale; the size
 *   is always converted; Move( partPos ) RotateDegree( rotate + rotateLocal ) GetMatrix( BT_NONE );
 *   corners ±0.5 size x scaleFactor x scaleByUnit, (int)x - 0.5 / (int)y - 0.5, z kept;
 *   (-x, +y) samples v = 1 (the bottom of the texture lands lower on the screen).
 */
export function buildScreenParticleBatches(s: SequenceInstance, screen: readonly [number, number] = [UI_WIDTH, UI_HEIGHT]): ParticleBatch[] {
  if (s.particleType !== ParticleType.PT_2D_PLANE || s.latency > 0 || s.particles.length === 0 || s.drawCount <= 0) return [];
  const rx = screen[0] / UI_WIDTH, ry = screen[1] / UI_HEIGHT;
  const out: ParticleBatch[] = [];
  const keys = [...s.textures.keys()].sort((a, b) => a - b);
  for (const texID of keys) {
    const parts = s.particles.filter((p) => p.textureID === texID);
    if (!parts.length) continue;
    const buf = new ArrayBuffer(parts.length * 6 * PARTICLE_VERTEX_STRIDE);
    const f = new Float32Array(buf), u8 = new Uint8Array(buf);
    let v = 0;
    for (const p of parts) {
      const partPos = add(p.pos, p.crash);
      p.crash = [0, 0, 0];
      if (s.resolutionConvert ?? s.templet.resolutionConvert) { partPos[0] *= rx; partPos[1] *= ry; }
      const rot = add(p.rotate, p.rotateLocal);
      const R = rotationYawPitchRoll(new Float32Array(16), rot[1] * DEG, rot[0] * DEG, rot[2] * DEG);
      const M = srtMatrix([1, 1, 1], R, partPos);
      const hx = 0.5 * p.size[0] * rx * s.scaleFactor[0] * s.scaleByUnit[0];
      const hy = 0.5 * p.size[1] * ry * s.scaleFactor[1] * s.scaleByUnit[1];
      const c = [colorByte(p.color[0]), colorByte(p.color[1]), colorByte(p.color[2]), colorByte(p.color[3])];
      const uv = p.uv[0];
      const corner = (x: number, y: number, tu: number, tv: number) => {
        const q = transformPoint(M, x, y, 0);
        const o = v * (PARTICLE_VERTEX_STRIDE / 4);
        f[o] = Math.trunc(q[0]) - 0.5; f[o + 1] = Math.trunc(q[1]) - 0.5; f[o + 2] = q[2];
        u8.set(c, (o + 3) * 4);
        f[o + 4] = tu + uv[0]; f[o + 5] = tv + uv[1];
        v++;
      };
      corner(-hx, hy, 0, 1);
      corner(-hx, -hy, 0, 0);
      corner(hx, hy, 1, 1);
      corner(hx, hy, 1, 1);
      corner(-hx, -hy, 0, 0);
      corner(hx, -hy, 1, 0);
    }
    out.push({ texture: s.textures.get(texID)!, vertices: buf, count: parts.length, drawCount: s.drawCount });
  }
  return out;
}

/**
 * The D3D-style row-major matrix that takes RHW pixel positions to clip space for a viewport of
 * `screen` pixels: D3D9 puts pixel centres on integers (hence the -0.5 above), WebGPU on
 * half-integers, so x + 0.5 lands where the C++ draws; z is dropped (no z test for RHW here).
 */
export function screenViewProj(screen: readonly [number, number] = [UI_WIDTH, UI_HEIGHT]): Mat4 {
  const [w, h] = screen;
  const m = new Float32Array(16);
  m[0] = 2 / w; m[5] = -2 / h; m[10] = 0; m[15] = 1;
  m[12] = 1 / w - 1; m[13] = 1 - 1 / h; m[14] = 0;
  return m;
}

// ---------------------------------------------------------------------------
// CX2WorldObjectParticle

/** A world particle object (engine/world.ts WorldParticle) driving its sequence instance. */
export class WorldParticleObject {
  seq?: SequenceInstance;
  private pos: Vec3 = [0, 0, 0];
  private cullCheck = false;

  constructor(
    readonly engine: ParticleEngine,
    readonly system: ParticleSystemId | undefined,
    readonly sequence: string,
    private delay: number,
    calls: { method: string; args: unknown[] }[],
  ) {
    // constructor: with a delay the sequence is created later and only the position / cull check are kept
    if (system && !(delay > 0)) this.seq = engine.create(system, sequence, [0, 0, 0], { drawCount: 1, cullCheck: false, latency: 0 });
    for (const c of calls) this.call(c.method, c.args);
  }

  /** The Lua-bound setters (X2WorldObjectParticle.h): ignored while there is no sequence. */
  call(method: string, args: unknown[]): void {
    const n = (i: number) => Number(args[i]);
    const s = this.seq;
    switch (method) {
      case "SetParticlePos": {
        const v = args[0] as Vec3;
        if (!s) { this.pos = [...v]; return; }
        s.setPosition(v);
        return;
      }
      case "SetCullCheck":
        this.cullCheck = !!args[0];
        if (s) s.cullCheck = !!args[0];
        return;
      case "SetEmitMinMax":
        if (s && n(0) !== -1 && n(1) !== -1) s.setEmitRate(n(0), n(1));
        return;
      case "SetTriggerCount":
        if (s && n(0) !== -1) s.setTriggerCount(Math.trunc(n(0)));
        return;
      case "SetTriggerTime":
        if (s && n(0) !== -1) s.setTriggerTime(n(0));
        return;
      case "SetDrawCount":
        if (s && n(0) !== -1) s.drawCount = Math.trunc(n(0));
        return;
      case "SetLatency":
        if (s) s.latency = n(0);
        return;
      case "SetParticleType":
        if (s) s.particleType = Math.trunc(n(0));
        return;
    }
  }

  /** CX2WorldObjectParticle::OnFrameMove (delayed creation). */
  onFrameMove(dt: number): void {
    if (this.delay > 0) {
      this.delay -= dt;
      if (this.delay < 0) {
        this.delay = 0;
        if (!this.seq && this.system) {
          this.seq = this.engine.create(this.system, this.sequence, [0, 0, 0], { drawCount: 1, cullCheck: false, latency: 0 });
          this.call("SetParticlePos", [this.pos]);
          this.call("SetCullCheck", [this.cullCheck]);
        }
      }
    }
  }
}
