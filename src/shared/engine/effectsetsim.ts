/**
 * CX2EffectSet instances (X2Lib/X2EffectSet.cpp): PlayEffectSet, then per frame
 * OnFrameMove_CreateEffect / _DeleteEffect / _UpdateEffect / _StartCameraShake.
 *
 * Effects are created on the mesh players and particle systems of an XMeshEngine / ParticleEngine;
 * camera shakes go to a CameraShake. The owner is an EffectUnit (CX2GameUnit's position, facing,
 * bones and skin-anim clock).
 *
 * Ported: ESTT_ANIM / ESTT_CUSTOM start times, hyper names, LIMIT_DISTANCE (against the "my unit"
 * position), GetEffectPosition (bone / _HEAD_BONE / weapon bone / land / position + SetEffectSetOffset
 * along the unit's dir / Z vectors), GetEffectRotation (rotateRel + unit rotation + local),
 * GetEffectScale (SCALE, SCALE_ON_LEFT, instance scale), TRACE / TRACE_MORE re-positioning,
 * TRACE_MATRIX on skin meshes (SetUseDXMatrix = the bone's combined matrix), BONE_TRACE_TARGET_MESH
 * (later effects take bones from the target mesh), lifetime, DELETE_SHAKE_COUNT (no-op without
 * direction changes), PASSIVE_EFFECT and the destruction of remaining effects with the set.
 * ET_DAMAGE_EFFECT goes to a DamageEffectEngine (CX2DamageEffect) when one is given (else it is
 * counted in `unsupported`): CreateInstance with the set's power rate, SetScale, SetPos on trace,
 * SetUseDXMatrix on its main mesh for TRACE_MATRIX, DestroyInstance with the set.
 * Not ported: sub attack lists, TRACE_MATRIX on particles, pets / square units / riding pets.
 */
import type { Mat4, Vec3 } from "../render/math.ts";
import { CameraShake, ShakeType } from "./camerashake.ts";
import type { DamageEffect, DamageEffectEngine } from "./damageeffectsim.ts";
import { EffectType, EffectSetTimerType, IGNORE_DISTANCE, type CameraShakeData, type EffectData, type EffectSetData, type EffectSetId, type EffectSets } from "./effectsets.ts";
import type { ParticleSystemId } from "./particles.ts";
import type { ParticleEngine, SequenceInstance } from "./particlesim.ts";
import type { XMeshPlayerId } from "./xmeshplayers.ts";
import type { XMeshEngine, XMeshInstance } from "./xmeshsim.ts";

/** The parts of CX2GameUnit an effect set reads. */
export interface EffectUnit {
  pos: Vec3;
  landPos: Vec3;
  isRight: boolean;
  /** GetDirVector (unit length, along the line the unit stands on) */
  dirVector: Vec3;
  /** GetRotateDegree */
  rotateDegree: Vec3;
  scaleByUnit: Vec3;
  /** GetBonePos( name, OUT ): undefined when the frame does not exist */
  bonePos(name: string): Vec3 | undefined;
  /** GetCombineMatrixFromBoneName */
  boneMatrix?(name: string): Mat4 | undefined;
  /** GetHeadBonePos: Bip01_Head + 70 in y */
  headBonePos(): Vec3;
  /** GetWeaponBonePos */
  weaponBonePos?(weaponIndex: number, name: string, modelIndex: number): Vec3;
  /** m_pXSkinAnim->GetNowAnimationTime(); undefined when the unit has no skin anim */
  animTime(): number | undefined;
  /** GetPowerRate (damage effects of a set played without a power rate); default 1 */
  powerRate?: number;
}

/** CX2GameUnit::GetZVector */
export function unitZVector(dir: Vec3): Vec3 {
  const z: Vec3 = [-dir[2], 0, dir[0]];
  if (dir[1] !== 0) {
    const l = Math.hypot(z[0], z[2]);
    if (l > 0) { z[0] /= l; z[2] /= l; }
  }
  return z;
}

const MESH_PLAYER: Partial<Record<EffectType, XMeshPlayerId>> = {
  [EffectType.ET_MESH_PLAYER_UI_MAJOR]: "uiMajor", [EffectType.ET_MESH_PLAYER_UI_MINOR]: "uiMinor",
  [EffectType.ET_MESH_PLAYER_GAME_MAJOR]: "gameMajor", [EffectType.ET_MESH_PLAYER_GAME_MINOR]: "gameMinor",
};
const PARTICLE_SYSTEM: Partial<Record<EffectType, ParticleSystemId>> = {
  [EffectType.ET_PARTICLE_UI_MAJOR]: "uiMajor", [EffectType.ET_PARTICLE_UI_MINOR]: "uiMinor",
  [EffectType.ET_PARTICLE_GAME_MAJOR]: "gameMajor", [EffectType.ET_PARTICLE_GAME_MINOR]: "gameMinor",
};
export function effectTarget(t: EffectType): { kind: "mesh"; id: XMeshPlayerId } | { kind: "particle"; id: ParticleSystemId } | { kind: "damage" } | undefined {
  const m = MESH_PLAYER[t];
  if (m) return { kind: "mesh", id: m };
  const p = PARTICLE_SYSTEM[t];
  if (p) return { kind: "particle", id: p };
  return t === EffectType.ET_DAMAGE_EFFECT ? { kind: "damage" } : undefined;
}

/** CX2EffectSet::EffectInstance */
export interface EffectInstance {
  data: EffectData;
  mesh?: XMeshInstance;
  seq?: SequenceInstance;
  damage?: DamageEffect;
  alive: boolean;
}

export interface PlayOptions {
  hyper?: boolean;
  powerRate?: number;
  powerRateScale?: number;
  /** m_fLifeTime: > 0 deletes the set after this many seconds */
  lifeTime?: number;
  /** m_vScale (SetEffectScale) */
  scale?: Vec3;
  /** bCustomPosition: position / rotation instead of the unit's */
  custom?: { position: Vec3; rotationDegree?: Vec3 };
  /** SetUseAnimationTiming(false): ESTT_ANIM sets time by elapsed time */
  useAnimationTiming?: boolean;
}

const isZero = (v: Vec3) => v[0] === 0 && v[1] === 0 && v[2] === 0;

/** CX2EffectSet::EffectSetInstance */
export class EffectSetInstance {
  readonly created: boolean[];
  readonly shakeDone: boolean[];
  readonly effects: EffectInstance[] = [];
  hyper = false;
  powerRate = 0;
  /** m_fPowerRateScale */
  powerRateScale = 1;
  lifeTime = 0;
  scale: Vec3 = [1, 1, 1];
  customPosition = false;
  position: Vec3;
  rotationDegree: Vec3 = [0, 0, 0];
  localRotateDegree: Vec3 = [0, 0, 0];
  delayTime = 0;
  elapsed = 0;
  useAnimationTiming = true;
  currDeleteShakeCount = 0;
  /** BONE_TRACE_TARGET_MESH: m_hTargetMesh / m_bIsTargetMesh */
  targetMesh?: XMeshInstance;
  isTargetMesh = false;
  boneTraceTargetMeshScale: Vec3 = [1, 1, 1];
  alive = true;

  constructor(readonly set: EffectSetId, readonly data: EffectSetData, readonly unit: EffectUnit) {
    this.created = data.effects.map(() => false);
    this.shakeDone = data.cameraShakes.map(() => false);
    this.position = [...unit.pos];
  }

  /** the target mesh while it lives (GetMeshInstanceByTargetMesh) */
  private liveTarget(): XMeshInstance | undefined {
    return this.targetMesh && this.targetMesh.alive ? this.targetMesh : undefined;
  }

  /**
   * GetEffectPositionByTargetMesh: the target mesh's bone (BONE_NAME or WEAPON_BONE_NAME; a missing
   * frame leaves (0,0,0)), else its position. undefined without a live target mesh.
   */
  private targetMeshPosition(e: EffectData): Vec3 | undefined {
    if (!this.targetMesh || e.traceUserTargetForce) return undefined;
    const t = this.liveTarget();
    if (!t) return undefined;
    const bone = e.boneName || e.weaponBoneName;
    if (bone) return t.bonePosition(bone) ?? [0, 0, 0];
    if (e.ridingPetBoneName) return [0, 0, 0];
    return [...t.pos];
  }

  /** SetEffectSetOffset (game unit branch) */
  offset(pos: Vec3, off: Vec3): Vec3 {
    const u = this.unit;
    const p: Vec3 = [...pos];
    if (off[0] !== 0) {
      let d: Vec3 = [...u.dirVector];
      if (d[1] !== 0) {
        d[1] = 0;
        const l = Math.hypot(d[0], d[2]);
        d = l > 0 ? [d[0] / l, 0, d[2] / l] : [0, 0, 0];
      }
      const k = u.isRight ? off[0] : -off[0];
      p[0] += d[0] * k; p[1] += d[1] * k; p[2] += d[2] * k;
    }
    if (off[1] !== 0) p[1] += off[1];
    if (off[2] !== 0) {
      const z = unitZVector(u.dirVector);
      p[0] += z[0] * off[2]; p[1] += z[1] * off[2]; p[2] += z[2] * off[2];
    }
    return p;
  }

  /** GetEffectPosition (ESM_GAME with the owner unit) */
  effectPosition(e: EffectData): Vec3 {
    const tb = this.targetMeshPosition(e);
    if (tb) return this.offset(tb, e.positionOffset);
    if (this.customPosition) return this.offset(this.position, e.positionOffset);
    const u = this.unit;
    let p: Vec3;
    if (e.boneName) {
      if (e.boneName === "_HEAD_BONE") p = u.headBonePos();
      else p = u.bonePos(e.boneName) ?? u.headBonePos();
    } else if (e.weaponBoneName) {
      p = u.weaponBonePos?.(e.weaponIndex, e.weaponBoneName, e.modelIndex) ?? u.bonePos(e.weaponBoneName) ?? [...u.pos];
    } else {
      p = e.landPosition ? [...u.landPos] : [...u.pos];
    }
    return this.offset(p, e.positionOffset);
  }

  /** GetUnitRotation */
  unitRotation(): Vec3 {
    return this.customPosition ? [...this.rotationDegree] : [...this.unit.rotateDegree];
  }

  /** GetEffectRotation */
  effectRotation(e: EffectData): Vec3 {
    let r: Vec3 = [...e.rotateRel];
    if (e.applyUnitRotation) {
      const t = this.targetMesh && !e.traceUserTargetForce ? this.liveTarget() : undefined;
      const add = this.targetMesh && !e.traceUserTargetForce ? (t ? t.rotate : [0, 0, 0]) : this.unitRotation();
      r = [r[0] + add[0]!, r[1] + add[1]!, r[2] + add[2]!];
    }
    return [r[0] + this.localRotateDegree[0], r[1] + this.localRotateDegree[1], r[2] + this.localRotateDegree[2]];
  }

  /** GetEffectScale */
  effectScale(e: EffectData): Vec3 {
    const s: Vec3 = [1, 1, 1];
    if (e.scale[0] !== 0) for (let k = 0; k < 3; k++) s[k]! *= e.scale[k]!;
    if (e.scaleOnLeft[0] !== 0 && !this.unit.isRight) for (let k = 0; k < 3; k++) s[k]! *= e.scaleOnLeft[k]!;
    if (e.applyInstanceScale && e.type !== EffectType.ET_DAMAGE_EFFECT) for (let k = 0; k < 3; k++) s[k]! *= this.scale[k]!;
    return s;
  }

  /** the timer an event start time is compared with (ESTT_ANIM falls back to custom without a skin anim) */
  timerReached(start: number): boolean {
    let type = this.data.timerType;
    if (!this.useAnimationTiming && type === EffectSetTimerType.ESTT_ANIM) type = EffectSetTimerType.ESTT_CUSTOM;
    if (type === EffectSetTimerType.ESTT_CUSTOM) return this.elapsed >= start + this.delayTime;
    const t = this.unit.animTime();
    return t === undefined || t >= start + this.delayTime;
  }
}

export interface EffectSetStats {
  /** effects created on a mesh player / particle system */
  created: number;
  /** CreateInstance / CreateSequence returned NULL (unknown templet or unopened mesh) */
  failed: number;
  /** ET_DAMAGE_EFFECT entries reached without a damage-effect engine */
  unsupported: number;
  /** damage effects created on the damage-effect engine */
  damage: number;
  shakes: number;
  /** names of templets that failed */
  missing: Set<string>;
}

/** CX2EffectSet (one of the UI / game sets) driving the engines. */
export class EffectSetEngine {
  readonly instances: EffectSetInstance[] = [];
  readonly stats: EffectSetStats = { created: 0, failed: 0, unsupported: 0, damage: 0, shakes: 0, missing: new Set() };

  constructor(
    readonly sets: EffectSets,
    readonly particles: ParticleEngine,
    readonly xmeshes: XMeshEngine,
    readonly camera: CameraShake = new CameraShake(),
    /** g_pX2Game->GetMyUnit()->GetPos() for LIMIT_DISTANCE (undefined: no my unit) */
    readonly myUnitPos: () => Vec3 | undefined = () => undefined,
    /** g_pX2Game->GetDamageEffect() (undefined: damage effects are only counted) */
    readonly damage?: DamageEffectEngine,
  ) {}

  templet(set: EffectSetId, name: string): EffectSetData | undefined {
    return this.sets.sets[set].get(name);
  }

  /** PlayEffectSet: undefined when the templet does not exist */
  play(set: EffectSetId, name: string, unit: EffectUnit, o: PlayOptions = {}): EffectSetInstance | undefined {
    const data = this.templet(set, name);
    if (!data) return undefined;
    const inst = new EffectSetInstance(set, data, unit);
    inst.hyper = o.hyper ?? false;
    inst.powerRate = o.powerRate ?? -1;
    inst.powerRateScale = o.powerRateScale ?? 1;
    inst.lifeTime = o.lifeTime ?? -1;
    inst.scale = o.scale ? [...o.scale] : [1, 1, 1];
    inst.useAnimationTiming = o.useAnimationTiming ?? true;
    if (o.custom) {
      inst.customPosition = true;
      inst.position = [...o.custom.position];
      inst.rotationDegree = [...(o.custom.rotationDegree ?? [0, 0, 0])];
    } else inst.position = [...unit.pos];
    this.instances.push(inst);
    return inst;
  }

  /** StopEffectSet / deleting the instance: its effects are destroyed (~EffectInstance) */
  stop(inst: EffectSetInstance): void {
    this.destroy(inst);
    const i = this.instances.indexOf(inst);
    if (i >= 0) this.instances.splice(i, 1);
  }

  private destroy(inst: EffectSetInstance): void {
    inst.alive = false;
    for (const e of inst.effects) {
      if (e.mesh && e.mesh.alive) this.xmeshes.destroy(e.mesh);
      if (e.seq && !e.seq.deleted) this.particles.destroy(e.seq);
      if (e.damage && this.damage) this.damage.destroy(e.damage);
      e.alive = false;
    }
  }

  /** CX2EffectSet::OnFrameMove */
  step(dt: number): void {
    this.createEffects(dt);
    this.deleteEffects();
    this.updateEffects();
    this.startCameraShakes();
  }

  private createEffects(dt: number): void {
    for (const inst of [...this.instances]) {
      inst.elapsed += dt;
      inst.data.effects.forEach((e, i) => {
        if (inst.created[i]) return;
        if (e.startTime + inst.delayTime !== 0 && !inst.timerReached(e.startTime)) return;
        inst.created[i] = true;
        if (e.limitDistanceSq > 0) {
          const my = this.myUnitPos();
          if (my) {
            const d = [my[0] - inst.position[0], my[1] - inst.position[1], my[2] - inst.position[2]];
            if (d[0]! * d[0]! + d[1]! * d[1]! + d[2]! * d[2]! > e.limitDistanceSq) return;
          }
        }
        this.createEffect(inst, e);
      });
    }
  }

  private createEffect(inst: EffectSetInstance, e: EffectData): void {
    const target = effectTarget(e.type);
    if (!target) return;
    if (target.kind === "damage" && !this.damage) { this.stats.unsupported++; return; }
    const pos = inst.effectPosition(e);
    const rot = inst.effectRotation(e);
    const scale = inst.effectScale(e);
    const name = inst.hyper && e.hyperName ? e.hyperName : e.name;
    const u = inst.unit;
    const s: Vec3 = e.traceMatrix
      ? [0, 1, 2].map((k) => scale[k]! / u.scaleByUnit[k]! / inst.boneTraceTargetMeshScale[k]!) as Vec3
      : scale;
    if (target.kind === "damage") {
      const power = (inst.powerRate < 0 ? u.powerRate ?? 1 : inst.powerRate) * inst.powerRateScale;
      const d = this.damage!.create(u, name, power, pos, rot, rot);
      if (!d) { this.stats.failed++; this.stats.missing.add(`damage/${name}`); return; }
      this.stats.created++;
      this.stats.damage++;
      d.setScale(s);
      inst.effects.push({ data: e, damage: d, alive: true });
      if (e.boneTraceTargetMesh && !inst.targetMesh && d.mesh) {
        inst.targetMesh = d.mesh;
        inst.isTargetMesh = true;
        inst.boneTraceTargetMeshScale = e.scale[0] === 0 ? [1, 1, 1] : [...e.scale];
      }
    } else if (target.kind === "mesh") {
      const m = this.xmeshes.create(target.id, name, pos, { angleDegree: rot, moveAxisDegree: rot });
      if (!m) { this.stats.failed++; this.stats.missing.add(`${target.id}/${name}`); return; }
      this.stats.created++;
      m.scale = s;
      if (m.templet.setLandHeightOnStart) m.landPosition = u.landPos[1];
      inst.effects.push({ data: e, mesh: m, alive: true });
      if (e.boneTraceTargetMesh && !inst.targetMesh) {
        inst.targetMesh = m;
        inst.isTargetMesh = true;
        inst.boneTraceTargetMeshScale = e.scale[0] === 0 ? [1, 1, 1] : [...e.scale];
      }
    } else {
      const q = this.particles.create(target.id, name, pos);
      if (!q) { this.stats.failed++; this.stats.missing.add(`${target.id}/${name}`); return; }
      this.stats.created++;
      if (!isZero(rot)) { q.axisAngleDegree = [...rot]; q.addRotate = [...rot]; }
      q.scaleFactor = s;
      if (q.templet.useLand) q.landPosition = u.landPos[1];
      inst.effects.push({ data: e, seq: q, alive: true });
    }
  }

  private deleteEffects(): void {
    for (const inst of [...this.instances]) {
      let remove = false;
      // the BONE_TRACE_TARGET_MESH mesh is gone
      if (inst.isTargetMesh && !(inst.targetMesh && inst.targetMesh.alive)) remove = true;
      else if (inst.data.deleteShakeCount > 0 && inst.currDeleteShakeCount >= inst.data.deleteShakeCount) remove = true;
      else if (inst.lifeTime > 0 && inst.elapsed > inst.lifeTime) remove = true;
      else {
        let alive = inst.created.some((c) => !c);
        for (const e of inst.effects) {
          if (!e.alive) continue;
          if (e.damage ? !this.damage?.isLive(e.damage) : e.mesh ? !e.mesh.alive : e.seq ? e.seq.deleted : true) e.alive = false;
          if (e.alive && !e.data.passiveEffect) alive = true;
        }
        if (!alive) remove = true;
      }
      if (remove) this.stop(inst);
    }
  }

  private updateEffects(): void {
    for (const inst of this.instances) {
      for (const fx of inst.effects) {
        const e = fx.data;
        if (!e.trace && !e.traceMore && !e.traceMatrix) continue;
        if (!fx.alive) continue;
        const pos = inst.effectPosition(e);
        if (inst.isTargetMesh && !e.traceUserTargetForce && !(inst.targetMesh && inst.targetMesh.alive)) break;
        if (fx.damage) fx.damage.setPos(pos);
        else if (fx.mesh) fx.mesh.pos = pos;
        else if (fx.seq) fx.seq.setPosition(pos, e.traceMore, e.traceMore);
        const tm = fx.damage ? fx.damage.mesh : fx.mesh;
        if (e.traceMatrix && tm) {
          const m = this.combineMatrix(inst, e);
          if (m) tm.dxMatrix = m;
        }
      }
    }
  }

  /** EffectSetInstance::GetCombineMatrix */
  private combineMatrix(inst: EffectSetInstance, e: EffectData): Mat4 | undefined {
    if (e.boneName) {
      const t = inst.targetMesh && !e.traceUserTargetForce ? inst.targetMesh : undefined;
      if (t) return t.alive ? t.boneMatrix?.(e.boneName) : undefined;
      return inst.unit.boneMatrix?.(e.boneName);
    }
    if (e.weaponBoneName) return inst.unit.boneMatrix?.(e.weaponBoneName);
    return undefined;
  }

  private startCameraShakes(): void {
    for (const inst of this.instances) {
      inst.data.cameraShakes.forEach((c, i) => {
        if (inst.shakeDone[i]) return;
        // the camera shake ignores SetUseAnimationTiming
        if (c.startTime + inst.delayTime !== 0) {
          const saved = inst.useAnimationTiming;
          inst.useAnimationTiming = true;
          const ok = inst.timerReached(c.startTime);
          inst.useAnimationTiming = saved;
          if (!ok) return;
        }
        inst.shakeDone[i] = true;
        const my = this.myUnitPos();
        const inRange = my
          ? (my[0] - inst.position[0]) ** 2 + (my[1] - inst.position[1]) ** 2 + (my[2] - inst.position[2]) ** 2 < c.limitDistanceSq
          : false;
        if (inRange || c.limitDistanceSq === IGNORE_DISTANCE) {
          this.stats.shakes++;
          applyShake(this.camera, c);
        }
      });
    }
  }

  /** every effect instance still alive (for HUDs) */
  liveEffects(): EffectInstance[] {
    return this.instances.flatMap((i) => i.effects.filter((e) => e.alive));
  }
}

/** OnFrameMove_StartCameraShake's switch */
export function applyShake(cam: CameraShake, c: CameraShakeData): void {
  switch (c.shakeType as ShakeType) {
    case ShakeType.DECT_UP: cam.upCrash(c.oneDirSpeed, c.oneDirAccel); break;
    case ShakeType.DECT_DOWN: cam.downCrash(c.oneDirSpeed, c.oneDirAccel); break;
    case ShakeType.DECT_UP_DOWN: cam.shakeUpDown(c.twoDirGap, c.twoDirTime, c.twoDirTimeGap); break;
    case ShakeType.DECT_UP_DOWN_NO_RESET: cam.upDownCrashNoReset(c.twoDirGap, c.twoDirTime); break;
    case ShakeType.DECT_LEFT: cam.leftCrash(c.oneDirSpeed, c.oneDirAccel); break;
    case ShakeType.DECT_RIGHT: cam.rightCrash(c.oneDirSpeed, c.oneDirAccel); break;
    case ShakeType.DECT_LEFT_RIGHT: cam.shakeLeftRight(c.twoDirGap, c.twoDirTime, c.twoDirTimeGap); break;
    case ShakeType.DECT_LEFT_RIGHT_NO_RESET: cam.leftRightCrashNoReset(c.twoDirGap, c.twoDirTime); break;
    case ShakeType.DECT_RANDOM:
      cam.shakeRandom(c.eyeShakeCount, c.eyeMoveSpeed[0], c.eyeMoveSpeed[1], c.eyeMoveRange[0], c.eyeMoveRange[1],
        c.lookAtShakeCount, c.lookAtMoveSpeed[0], c.lookAtMoveSpeed[1], c.lookAtMoveRange[0], c.lookAtMoveRange[1], c.fixedLookVec);
      break;
  }
}
