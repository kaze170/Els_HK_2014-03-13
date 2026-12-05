/**
 * CX2DamageEffect instances (X2Lib/X2DamageEffect.cpp) — the visual side only.
 *
 * DamageEffectEngine = CX2DamageEffect (CreateInstance / DestroyInstance / OnFrameMove over the live
 * list), DamageEffect = CEffect (constructor, OnFrameMove, SetDieDamageEffect, SetParticleData, SetPos,
 * SetScale, destructor). Each effect owns a main mesh on the game-major XMeshPlayer and drives
 * particles on the game-major particle system.
 *
 * Ported: MAIN_EFFECT_NAME / MAIN_EFFECT_TIME, START_ / PASSIVE_ / TIME_PARTICLE (positions BONE /
 * UNIT_BONE / IMPACT_POINT / POS, rotated offsets, ROTATE_*, MOVE_ANGLE_*_PER_FRAME, SCALE_*, TRACE /
 * TRACE_MORE, SCALE_BY_MAINEFFECT_SCALE_Y, SHOW_INNER_LANDHEIGHT, REVERSE_Y, SHOW_LEVEL, USE_GLOBAL_TIME,
 * FORCE_DIE), CAMERA (UNIT_SELECT, every CRASH_TYPE), SCREEN (to a callback), CREATE_DAMAGE_EFFECT and
 * DIE_DAMAGE_EFFECT (children are new instances of this engine; LAND_CRASH_ONLY / LIFE_TIME_ONLY),
 * SIN_MOVE_DATA, the crash-land / REFRESH_LAND_POS refresh against a land provider (default: a flat line
 * map at the effect's land height), SET_LAND_HEIGHT_ON_START, SetPos and SetUseDXMatrix for CX2EffectSet.
 *
 * Hits (when the engine has `hitTargets` and the owner an `attacker`): DAMAGE_DATA is read from the
 * templet with the instance's power rate (SetDamageDataFromLUA( ..., m_fPowerRate )); while the
 * main mesh's animation time (global time with USE_GLOBAL_TIME) is in [ATTACK_TIME_START,
 * ATTACK_TIME_END) DamageCheck -> EffectToUnit tests the mesh's attack boxes (XMeshInstance
 * attackBoxes, from the drawer) against the targets' collision boxes, skipping the owner's team
 * (unless ATTACK_ALL_TEAM), dead units and the hit list (HIT_GAP, decaying with RE_ATTACK); a hit
 * runs the defender's DamageReact, then AttackResult: the owner's share (owner.effectHit: MP,
 * stop time), SetHitParticle (HIT_PARTICLE at the impact point) and SetHitDamageEffect
 * (HIT_DAMAGE_EFFECT). DAMAGE_DATA_CHANGE_TIME(_GLOBAL_TIME) switches to DAMAGE_DATA_NEXT
 * (CLEAR_HIT_UNIT_ON_DAMAGE_DATA_CHANGE).
 *
 * Not ported (no line map): LOCK_ON_DATA, BLACKHOLE_DATA, FOLLOW_LINE, SOUND, AFTER_IMAGE, scale by
 * unit, reserved (delayed) instances, parabolic instances; hits on other damage effects, reflect.
 */
import type { Mat4, Vec3 } from "../render/math.ts";
import { BillboardType } from "../formats/particle.ts";
import { CameraShake, ShakeType } from "./camerashake.ts";
import {
  DamagePositionType, DamageUnitSelect, OptionLevel,
  type DamageCameraData, type DamageEffectData, type DamageEffectTemplet, type DamageParticleData, type DamageScreenData,
} from "./damageeffects.ts";
import type { ParticleEngine, SequenceInstance } from "./particlesim.ts";
import type { XMeshEngine, XMeshInstance } from "./xmeshsim.ts";
import { damageCheck, damageDataFromPlain, HitUnitList, type DamageData, type HitAttacker, type HitResult, type HitTarget } from "./npchit.ts";
import type { CombatUnit } from "./combatstat.ts";

/** X2GameUnit.h LINE_RADIUS */
export const LINE_RADIUS = 30;

/** The parts of CX2GameUnit a damage effect reads (an EffectUnit has all of them). */
export interface DamageEffectOwner {
  isRight: boolean;
  landPos: Vec3;
  rotateDegree: Vec3;
  /** GetBonePos( name ): undefined when the frame does not exist (the game then gets (0,0,0)) */
  bonePos(name: string): Vec3 | undefined;
  /** GetPos (the attacker position a defender's DamageReact sees; default: the effect's) */
  pos?: Vec3;
  /** what DamageCheck needs of the owner as the attacker (no attacker: the effect never hits) */
  attacker?: { team: number; atkPhysic: number; atkMagic: number; level: number; combat?: CombatUnit };
  /** the owner's part of CEffect's AttackResult for one hit (MP, stop time, ...) */
  effectHit?(effect: DamageEffect, data: DamageData, hit: HitResult): void;
}

/** CKTDGLineMap::GetLandPosition( pos, radius, &lineIndex ) */
export type LandProvider = (pos: Vec3, radius: number, landPos: number) => { pos: Vec3; lineIndex: number };

/** A flat line map everywhere at the effect's own land height. */
export const flatLand: LandProvider = (pos, _r, landPos) => ({ pos: [pos[0], landPos, pos[2]], lineIndex: 0 });

export interface DamageEffectEngineOptions {
  camera?: CameraShake;
  /** GameOption m_bDynamicCamera (CAMERA entries are dropped when off) */
  dynamicCamera?: boolean;
  /** GameOption m_eEffect: particles with SHOW_LEVEL below it are not loaded */
  effectLevel?: OptionLevel;
  /** IsMyUnit / IsFocusUnit of an owner (default: true — a preview's only unit) */
  isMyUnit?: (o: DamageEffectOwner) => boolean;
  isFocusUnit?: (o: DamageEffectOwner) => boolean;
  /** CKTDGManager::ClearScreen( count, color ) */
  clearScreen?: (count: number, color: [number, number, number, number]) => void;
  land?: LandProvider;
  /** CX2GameUnit::GetRandomFloat ([0, 1)) */
  random?: () => number;
  /** the units damage effects can hit (g_pX2Game's unit list); none: no DamageCheck */
  hitTargets?: () => Iterable<HitTarget>;
}

export interface DamageEffectStats {
  created: number;
  /** CreateInstance returned NULL (no templet / no main mesh) */
  failed: number;
  missing: Set<string>;
  particles: number;
  children: number;
  shakes: number;
  screens: number;
  /** SOUND entries reached (not played) */
  sounds: number;
  /** DamageCheck hits */
  hits: number;
}

interface ParticleInst {
  d: DamageParticleData;
  /** the instance's vScale (SetPassiveParticle multiplies it by the passive particle scale) */
  scale: Vec3;
  seq?: SequenceInstance;
}

const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/**
 * The APPLY_ROTATED_OFFSET block shared by CREATE / DIE damage effects and BONE particles: x along the
 * main mesh's flattened direction, y up, z along (-dir.z, 0, dir.x).
 */
export function rotatedOffset(pos: Vec3, dirVec: Vec3, off: Vec3): Vec3 {
  let d: Vec3 = [...dirVec];
  if (d[1] !== 0) {
    d[1] = 0;
    const l = Math.hypot(d[0], d[2]);
    d = l > 0 ? [d[0] / l, 0, d[2] / l] : [0, 0, 0];
  }
  const p: Vec3 = [...pos];
  if (off[0] !== 0) { p[0] += d[0] * off[0]; p[1] += d[1] * off[0]; p[2] += d[2] * off[0]; }
  if (off[1] !== 0) p[1] += off[1];
  if (off[2] !== 0) {
    const z: Vec3 = [-d[2], 0, d[0]];
    p[0] += z[0] * off[2]; p[2] += z[2] * off[2];
  }
  return p;
}

/** CX2DamageEffect::CEffect */
export class DamageEffect {
  live = true;
  firstFrame = true;
  mesh?: XMeshInstance;
  pos: Vec3;
  readonly angleDegree: Vec3;
  readonly moveAxisDegree: Vec3;
  landPos: number;
  /** m_vMainEffectAxisAngleDegree / m_vMainEffectPosition (the mesh's matrix as of the last frame) */
  mainEffectAxisAngleDegree: Vec3 = [0, 0, 0];
  mainEffectPosition: Vec3 = [0, 0, 0];
  landPositionOnLineMap: Vec3 = [0, 0, 0];
  /** m_DamageData.impactPoint (the last hit's) */
  impactPoint: Vec3 = [0, 0, 0];
  /** m_DamageData (undefined: the templet has no DAMAGE_DATA) */
  damageData?: DamageData;
  readonly hitList = new HitUnitList();
  private damageDataChangeTime: number;
  private damageDataChangeTimeGlobal: number;
  hitCount = 0;
  passiveParticleScale: Vec3 = [1, 1, 1];
  dieDamageScale: Vec3 = [1, 1, 1];
  moveAngle: Vec3 = [0, 0, 0];
  /** SetUseDXMatrix (CX2EffectSet TRACE_MATRIX), re-applied to the main mesh every frame */
  dxMatrix?: Mat4;
  startParticles: ParticleInst[] = [];
  passiveParticles: ParticleInst[] = [];
  timeParticles: ParticleInst[] = [];
  cameras: DamageCameraData[] = [];
  screens: DamageScreenData[] = [];
  creates: DamageEffectData[] = [];
  sin?: { time: number; move: number; current: number };
  /** set by DestroyInstance while the engine is iterating (_SetDead) */
  dead = false;

  constructor(
    readonly engine: DamageEffectEngine,
    readonly templet: DamageEffectTemplet,
    readonly owner: DamageEffectOwner | undefined,
    readonly powerRate: number,
    pos: Vec3, angleDegree: Vec3, moveAxisDegree: Vec3, landPos: number, meshPlayerIndex = 0,
  ) {
    this.pos = [...pos];
    this.angleDegree = [...angleDegree];
    this.moveAxisDegree = [...moveAxisDegree];
    this.landPos = landPos;
    const t = templet;
    if (t.damageData) this.damageData = damageDataFromPlain(t.damageData, powerRate);
    this.damageDataChangeTime = t.damageDataChangeTime;
    this.damageDataChangeTimeGlobal = t.damageDataChangeTimeGlobalTime;
    const meshName = t.mainEffectNames[meshPlayerIndex] ?? "";
    const m = engine.xmeshes.create("gameMajor", meshName, this.pos, { angleDegree: this.angleDegree, moveAxisDegree: this.moveAxisDegree });
    if (!m) this.live = false;
    else {
      this.mesh = m;
      if (t.mainEffectTime > -1) m.maxLifeTime = t.mainEffectTime;
      m.landPosition = landPos;
      this.mainEffectAxisAngleDegree = m.matrixRotateDegree();
      this.mainEffectPosition = [...m.matPos];
    }
    if (t.sinMove) {
      const s = t.sinMove;
      if (owner) {
        const r = engine.random();
        this.sin = { time: (s.timeMax - s.timeMin) * r + s.timeMin, move: (s.moveMax - s.moveMin) * r + s.moveMin, current: 0 };
      } else this.sin = { time: (s.timeMin + s.timeMax) / 2, move: (s.moveMin + s.moveMax) / 2, current: 0 };
    }
  }

  get name(): string { return this.templet.name; }

  /** the main mesh while its handle is live (IsLiveInstanceHandle) */
  private liveMesh(): XMeshInstance | undefined {
    return this.mesh && this.mesh.alive ? this.mesh : undefined;
  }

  /** SetScale: main mesh, passive particles, hit / die damage effects */
  setScale(s: Vec3): void {
    const m = this.liveMesh();
    if (m) m.scale = [...s];
    this.passiveParticleScale = [...s];
    this.dieDamageScale = [...s];
  }

  /** SetPos: the main mesh and the DEPT_POS passive particles */
  setPos(p: Vec3): void {
    this.pos = [...p];
    const m = this.liveMesh();
    if (m) m.pos = [...p];
    for (const q of this.passiveParticles) {
      if (q.seq && !q.seq.deleted && q.d.posType === DamagePositionType.DEPT_POS) q.seq.setPosition(p);
    }
  }

  /** CEffect::OnFrameMove */
  frameMove(dt: number): void {
    const eng = this.engine;
    let m = this.liveMesh();
    if (!m || m.dyingByCrash) { this.die(); return; }
    if (this.dxMatrix) m.dxMatrix = this.dxMatrix;
    this.mainEffectAxisAngleDegree = m.matrixRotateDegree();
    this.mainEffectPosition = [...m.matPos];

    for (const p of this.passiveParticles) this.setParticleData(p);

    for (const p of this.timeParticles) {
      if (p.seq) {
        if (!p.seq.deleted && p.d.trace) this.setParticleData(p);
        else p.seq = undefined;
      } else if (p.d.useGlobalTime ? m.eventTimerGlobal(p.d.eventTime) : (m.skin?.eventTimer(p.d.eventTime) ?? false)) {
        p.seq = eng.particles.create("gameMajor", p.d.particleName, [0, 0, 0], { triggerCount: p.d.triggerCount, triggerTime: p.d.triggerTime });
        if (p.seq) { eng.stats.particles++; p.seq.landPosition = this.landPos; }
        this.setParticleData(p);
      }
    }

    const owner = this.owner;
    if (owner) {
      const selected = (u: DamageUnitSelect) =>
        !(u === DamageUnitSelect.DEUS_FOCUS && !eng.isFocusUnit(owner)) && !(u === DamageUnitSelect.DEUS_MY && !eng.isMyUnit(owner));
      for (let i = 0; i < this.cameras.length; i++) {
        const c = this.cameras[i]!;
        if (!m.skin?.eventTimer(c.eventTime)) continue;
        if (!selected(c.unitSelect)) continue;
        eng.stats.shakes++;
        applyDamageShake(eng.camera, c);
        this.cameras.splice(i--, 1);
      }
      for (let i = 0; i < this.screens.length; i++) {
        const s = this.screens[i]!;
        if (!m.skin?.eventTimer(s.eventTime)) continue;
        if (!selected(s.unitSelect)) continue;
        eng.stats.screens++;
        eng.clearScreen?.(s.clearCount, s.color);
        this.screens.splice(i--, 1);
      }
    }

    for (let i = 0; i < this.creates.length; i++) {
      const d = this.creates[i]!;
      if (!m.eventTimerGlobal(d.eventTime)) continue;
      if (owner) this.createChild(m, d);
      this.creates.splice(i--, 1);
    }

    this.damageFrame(m, dt);

    m = this.liveMesh();
    if (!m || m.dyingByCrash) { this.die(); return; }

    if (this.damageDataChangeTime !== -1 && m.skin?.eventTimer(this.damageDataChangeTime)) {
      this.damageDataChangeTime = -1;
      this.setDamageDataNext();
    }
    if (this.damageDataChangeTimeGlobal !== -1 && m.eventTimerGlobal(this.damageDataChangeTimeGlobal)) {
      this.damageDataChangeTimeGlobal = -1;
      this.setDamageDataNext();
    }

    if (this.firstFrame) {
      const level = eng.effectLevel;
      const shown = (list: DamageParticleData[]) => list.filter((d) => d.showLevel >= level);
      for (const d of shown(this.templet.startParticles)) {
        const p: ParticleInst = { d, scale: [...d.scale] };
        this.createParticle(p);
        this.startParticles.push(p);
      }
      for (const d of shown(this.templet.passiveParticles)) {
        const p: ParticleInst = { d, scale: [...d.scale] };
        this.createParticle(p);
        for (let k = 0; k < 3; k++) p.scale[k]! *= this.passiveParticleScale[k]!;
        this.passiveParticles.push(p);
      }
      this.timeParticles = shown(this.templet.timeParticles).map((d) => ({ d, scale: [...d.scale] }));
      if (eng.dynamicCamera) this.cameras = [...this.templet.cameras];
      this.screens = [...this.templet.screens];
      eng.stats.sounds += this.templet.sounds.length;
      this.creates = [...this.templet.createDamageEffects];
      this.firstFrame = false;
    }

    if (this.sin) {
      const s = this.sin;
      const p: Vec3 = [...m.pos];
      p[1] -= s.move * Math.sin((s.current / s.time) * 3.141592 * 2);
      s.current += dt;
      if (s.current > s.time) {
        s.current -= s.time;
        const d = this.templet.sinMove!;
        if (owner) {
          const r = eng.random();
          s.time = (d.timeMax - d.timeMin) * r + d.timeMin;
          s.move = (d.moveMax - d.moveMin) * r + d.moveMin;
        } else { s.time = (d.timeMin + d.timeMax) / 2; s.move = (d.moveMin + d.moveMax) / 2; }
      }
      p[1] += s.move * Math.sin((s.current / s.time) * 3.141592 * 2);
      m.pos = p;
    }

    const before: Vec3 = [...m.pos];
    const ex = m.data.elasticCoeffX;
    if (!(ex[0] === 0 && ex[1] === 0) && this.templet.refreshLandPos) {
      const l = eng.land(before, LINE_RADIUS, this.landPos);
      m.landPosition = l.pos[1];
    }
    if (m.data.crashLand && this.templet.refreshLandPos) {
      const l = eng.land(before, LINE_RADIUS * 3, this.landPos);
      m.landPosition = l.pos[1];
      this.landPositionOnLineMap = [...l.pos];
    }
  }

  /** the hit-list decay and the ATTACK_TIME window's DamageCheck */
  private damageFrame(m: XMeshInstance, dt: number): void {
    const dd = this.damageData;
    if (!dd) return;
    if (dd.reAttack) this.hitList.decay(dt);
    const t = this.templet;
    const time = t.useGlobalTime ? m.globalTime : (m.skin?.currTime ?? m.aniTime);
    if (!(t.attackTime[0] <= time && t.attackTime[1] > time)) return;
    const targets = this.engine.hitTargets, o = this.owner, a = o?.attacker;
    if (!targets || !o || !a) return;
    const boxes = m.attackBoxes?.();
    if (!boxes || !boxes.length) return;
    const attacker: HitAttacker = {
      team: a.team, pos: o.pos ?? [...m.matPos], right: o.isRight, atkPhysic: a.atkPhysic, atkMagic: a.atkMagic, level: a.level, combat: a.combat,
      attackBoxes: () => boxes,
    };
    for (const h of damageCheck(attacker, dd, this.hitList, targets())) this.attackResult(dd, h);
  }

  /** CEffect::AttackResult for one hit: the owner's part, SetHitParticle, SetHitDamageEffect */
  private attackResult(dd: DamageData, h: HitResult): void {
    const eng = this.engine;
    this.impactPoint = [...h.impact];
    this.hitCount++;
    eng.stats.hits++;
    this.owner?.effectHit?.(this, dd, h);
    const m = this.liveMesh();
    for (const d of this.templet.hitParticles) {
      if (d.showLevel < eng.effectLevel) continue;
      const seq = eng.particles.create("gameMajor", d.particleName, [...h.impact], { triggerCount: d.triggerCount, triggerTime: d.triggerTime });
      if (!seq) { eng.stats.missing.add(`particle/${d.particleName}`); continue; }
      eng.stats.particles++;
      seq.landPosition = this.landPos;
      if (d.applyRotate && m) { const r = add3(m.matrixRotateDegree(), d.rotateDegree); seq.axisAngleDegree = [...r]; seq.addRotate = [...r]; }
      seq.scaleFactor = [...d.scale];
    }
    if (!this.owner) return;
    for (const d of this.templet.hitDamageEffects) {
      const axis: Vec3 = d.applyRotate && m ? m.matrixRotateDegree() : [...d.rotateDegree];
      const pos = d.applyRotatedOffset && m ? rotatedOffset(h.impact, m.dirVec(), d.offset) : add3(h.impact, d.offset);
      const e = eng.create(this.owner, d.damageEffectName, this.powerRate, pos, axis, axis, this.landPos);
      if (e) eng.stats.children++;
    }
  }

  /** SetDamageDataNext: DAMAGE_DATA_NEXT replaces the data (the hit list is kept unless CLEAR_HIT_UNIT_ON_DAMAGE_DATA_CHANGE) */
  private setDamageDataNext(): void {
    if (!this.templet.damageDataNext) return;
    this.damageData = damageDataFromPlain(this.templet.damageDataNext, this.powerRate);
    if (this.templet.clearHitUnitOnDamageDataChange) this.hitList.clear();
  }

  /** the "mesh gone or crashed" branch: die effects, PlayEnd, handle invalid, m_bLive = false */
  private die(): void {
    this.setDieDamageEffect();
    if (this.mesh && this.mesh.alive) this.mesh.playEnd();
    this.mesh = undefined;
    this.live = false;
  }

  /** SetParticleTable( pData, bCreate = true ) */
  private createParticle(p: ParticleInst): void {
    const eng = this.engine;
    p.seq = eng.particles.create("gameMajor", p.d.particleName, [0, 0, 0], { triggerCount: p.d.triggerCount, triggerTime: p.d.triggerTime });
    if (!p.seq) { eng.stats.missing.add(`particle/${p.d.particleName}`); return; }
    eng.stats.particles++;
    p.seq.landPosition = this.landPos;
    this.setParticleData(p);
  }

  /** CEffect::SetParticleData */
  private setParticleData(p: ParticleInst): void {
    const seq = p.seq;
    if (!seq) return;
    if (seq.deleted) { p.seq = undefined; return; }
    const m = this.liveMesh();
    if (!m) return;
    const d = p.d;
    this.moveAngle = add3(this.moveAngle, d.moveAnglePerFrame);
    switch (d.posType) {
      case DamagePositionType.DEPT_BONE: {
        let a = add3(m.matrixRotateDegree(), d.rotateDegree);
        if (d.applyRotate) {
          a = add3(a, this.moveAngle);
          seq.axisAngleDegree = [...a];
          seq.addRotate = [...a];
        }
        let fp: Vec3 = m.bonePosition(d.boneName) ?? [0, 0, 0];
        fp = d.applyRotatedOffset ? rotatedOffset(fp, m.dirVec(), d.offset) : add3(fp, d.offset);
        seq.setPosition(fp, d.traceMore, d.traceMore);
        if (d.showLandHeight <= 50000) {
          const l = this.engine.land(fp, 3, this.landPos);
          seq.showObject = !(l.lineIndex < 0 || fp[1] - l.pos[1] > d.showLandHeight);
        }
        break;
      }
      case DamagePositionType.DEPT_UNIT_BONE: {
        const o = this.owner;
        if (!o) break;
        const a = add3(add3(o.rotateDegree, d.rotateDegree), this.moveAngle);
        seq.axisAngleDegree = [...a];
        if (d.applyRotate) seq.addRotate = [...a];
        seq.setPosition(o.bonePos(d.boneName) ?? [0, 0, 0], d.traceMore, d.traceMore);
        break;
      }
      case DamagePositionType.DEPT_IMPACT_POINT:
        seq.setPosition(this.impactPoint);
        break;
      case DamagePositionType.DEPT_POS: {
        let a = add3(m.matrixRotateDegree(), d.rotateDegree);
        if (d.applyRotate) {
          a = add3(a, this.moveAngle);
          seq.axisAngleDegree = [...a];
          seq.addRotate = [...a];
        }
        seq.setPosition(m.matPos, d.traceMore, d.traceMore);
        break;
      }
    }
    seq.scaleFactor = [...p.scale];
    if (d.scaleByMainEffectScaleY) {
      const sy = m.scale[1];
      seq.scaleFactor = [sy, sy, 1];
    }
    if (d.reverseY && seq.billboardType !== BillboardType.BT_NONE && this.owner && !this.owner.isRight) seq.reverseY = true;
  }

  /** the position / rotation switch of OnFrameMove's CREATE_DAMAGE_EFFECT loop */
  private createChild(m: XMeshInstance, d: DamageEffectData): void {
    let axis: Vec3 = [0, 0, 0], rot: Vec3 = [0, 0, 0], pos: Vec3 = [0, 0, 0];
    const pick = (applied: Vec3) => {
      if (d.applyRotateOrigin) { axis = [...this.angleDegree]; rot = axis; }
      else if (d.applyRotate) { axis = applied; rot = axis; }
      else { axis = [...d.rotateDegree]; rot = axis; }
    };
    switch (d.posType) {
      case DamagePositionType.DEPT_BONE:
        pick(m.matrixRotateDegree());
        pos = m.bonePosition(d.boneName) ?? [0, 0, 0];
        break;
      case DamagePositionType.DEPT_UNIT_BONE:
        if (this.owner) {
          axis = [...this.owner.rotateDegree];
          if (d.applyRotateOrigin) { axis = [...this.angleDegree]; rot = axis; }
          else if (d.applyRotate) rot = axis;
          pos = this.owner.bonePos(d.boneName) ?? [0, 0, 0];
        }
        break;
      case DamagePositionType.DEPT_IMPACT_POINT: pos = [...this.impactPoint]; break;
      case DamagePositionType.DEPT_DIE_POS: pos = [...this.landPositionOnLineMap]; break;
      case DamagePositionType.DEPT_POS:
        pick(m.matrixRotateDegree());
        pos = [...m.matPos];
        break;
    }
    pos = d.applyRotatedOffset ? rotatedOffset(pos, m.dirVec(), d.offset) : add3(pos, d.offset);
    const e = this.engine.create(this.owner, d.damageEffectName, this.powerRate, pos, rot, axis, this.landPos);
    if (e) this.engine.stats.children++;
  }

  /** SetDieDamageEffect -> CreateDieDamageEffect (needs an owner) */
  setDieDamageEffect(): void {
    const o = this.owner;
    if (!o) return;
    for (const d of this.templet.dieDamageEffects) {
      let axis: Vec3 = [0, 0, 0], rot: Vec3 = [0, 0, 0], pos: Vec3 = [0, 0, 0];
      switch (d.posType) {
        case DamagePositionType.DEPT_BONE: {
          const m = this.liveMesh();
          if (!m) return;
          axis = d.applyRotate ? m.matrixRotateDegree() : [...d.rotateDegree];
          rot = axis;
          pos = m.bonePosition(d.boneName) ?? [0, 0, 0];
          break;
        }
        case DamagePositionType.DEPT_UNIT_BONE:
          axis = [...o.rotateDegree];
          if (d.applyRotate) rot = axis;
          pos = o.bonePos(d.boneName) ?? [0, 0, 0];
          break;
        case DamagePositionType.DEPT_IMPACT_POINT:
          if (d.applyRotateOrigin) { axis = [...this.angleDegree]; rot = axis; }
          pos = [...this.impactPoint];
          break;
        case DamagePositionType.DEPT_DIE_POS:
          if (this.mesh) {
            pos = [...this.landPositionOnLineMap];
            if (pos[1] < 0) continue;
            axis = d.applyRotate ? [...this.mainEffectAxisAngleDegree] : [...d.rotateDegree];
            rot = axis;
          } else pos = [0, -1, 0];
          break;
        case DamagePositionType.DEPT_POS:
          axis = d.applyRotate ? [...this.mainEffectAxisAngleDegree] : [...d.rotateDegree];
          rot = axis;
          pos = [...this.mainEffectPosition];
          break;
      }
      if (d.applyRotatedOffset) {
        // without the mesh the game takes the direction of the line under the effect (not ported: no offset)
        const m = this.liveMesh();
        pos = rotatedOffset(pos, m ? m.dirVec() : [0, 0, 0], d.offset);
      } else pos = add3(pos, d.offset);
      const landPos = Math.min(this.landPos, pos[1]);
      if (d.landCrashOnly || d.lifeTimeOnly) {
        const crashed = !!this.mesh?.dyingByCrash;
        if (!((d.landCrashOnly && crashed) || (d.lifeTimeOnly && !crashed))) continue;
      }
      const e = this.engine.create(o, d.damageEffectName, this.powerRate, pos, rot, axis, landPos);
      if (e) {
        this.engine.stats.children++;
        e.setScale(this.dieDamageScale);
      }
    }
  }

  /** ~CEffect: the main mesh goes; particles are destroyed (FORCE_DIE) or left to die out */
  dispose(): void {
    const eng = this.engine;
    if (this.mesh && this.mesh.alive) eng.xmeshes.destroy(this.mesh);
    this.mesh = undefined;
    for (const p of [...this.startParticles, ...this.passiveParticles, ...this.timeParticles]) {
      if (p.seq && !p.seq.deleted) {
        if (p.d.forceDie) eng.particles.destroy(p.seq);
        else p.seq.setAutoDie();
      }
      p.seq = undefined;
    }
  }
}

/** OnFrameMove's camera switch (DECT_UP_DOWN = UpDownCrashCamera = ShakeUpDown( gap, time, 0.05 )) */
export function applyDamageShake(cam: CameraShake, c: DamageCameraData): void {
  switch (c.crashType as ShakeType) {
    case ShakeType.DECT_UP: cam.upCrash(c.speed, c.accel); break;
    case ShakeType.DECT_DOWN: cam.downCrash(c.speed, c.accel); break;
    case ShakeType.DECT_UP_DOWN: cam.shakeUpDown(c.gap, c.time, 0.05); break;
    case ShakeType.DECT_UP_DOWN_NO_RESET: cam.upDownCrashNoReset(c.gap, c.time); break;
    case ShakeType.DECT_LEFT: cam.leftCrash(c.speed, c.accel); break;
    case ShakeType.DECT_RIGHT: cam.rightCrash(c.speed, c.accel); break;
    case ShakeType.DECT_LEFT_RIGHT: cam.shakeLeftRight(c.speed, c.accel, 0.05); break;
    case ShakeType.DECT_LEFT_RIGHT_NO_RESET: cam.leftRightCrashNoReset(c.speed, c.accel); break;
    case ShakeType.DECT_RANDOM:
      cam.shakeRandom(15, c.speed * 0.8, c.speed * 1.2, c.gap * 0.8, c.gap * 1.2, 15, c.speed * 0.8, c.speed * 1.2, c.gap * 0.8, c.gap * 1.2, true);
      break;
  }
}

/** CX2DamageEffect (the manager X2Game owns) */
export class DamageEffectEngine {
  readonly live: DamageEffect[] = [];
  readonly stats: DamageEffectStats = { created: 0, failed: 0, missing: new Set(), particles: 0, children: 0, shakes: 0, screens: 0, sounds: 0, hits: 0 };
  readonly camera: CameraShake;
  readonly dynamicCamera: boolean;
  readonly effectLevel: OptionLevel;
  readonly isMyUnit: (o: DamageEffectOwner) => boolean;
  readonly isFocusUnit: (o: DamageEffectOwner) => boolean;
  readonly clearScreen?: (count: number, color: [number, number, number, number]) => void;
  readonly land: LandProvider;
  readonly random: () => number;
  hitTargets?: () => Iterable<HitTarget>;
  private inLoop = false;

  constructor(
    readonly templets: Map<string, DamageEffectTemplet>,
    readonly particles: ParticleEngine,
    readonly xmeshes: XMeshEngine,
    o: DamageEffectEngineOptions = {},
  ) {
    this.camera = o.camera ?? new CameraShake();
    this.dynamicCamera = o.dynamicCamera ?? true;
    this.effectLevel = o.effectLevel ?? OptionLevel.OL_HIGH;
    this.isMyUnit = o.isMyUnit ?? (() => true);
    this.isFocusUnit = o.isFocusUnit ?? (() => true);
    this.clearScreen = o.clearScreen;
    this.land = o.land ?? flatLand;
    this.random = o.random ?? Math.random;
    this.hitTargets = o.hitTargets;
  }

  /** CreateInstance (not reserved): undefined without a templet or a main mesh */
  create(owner: DamageEffectOwner | undefined, name: string, powerRate: number, pos: Vec3, angleDegree: Vec3, moveAxisDegree: Vec3, landPos = 0): DamageEffect | undefined {
    const t = this.templets.get(name);
    if (!t) { this.stats.failed++; this.stats.missing.add(name); return undefined; }
    const e = new DamageEffect(this, t, owner, powerRate, pos, angleDegree, moveAxisDegree, landPos);
    if (!e.live) {
      e.dispose();
      this.stats.failed++;
      this.stats.missing.add(`mesh/${t.mainEffectNames[0]}`);
      return undefined;
    }
    this.stats.created++;
    this.live.push(e);
    const m = e.mesh!;
    if (m.templet.setLandHeightOnStart && owner) {
      m.landPosition = owner.landPos[1];
      e.landPositionOnLineMap = [...owner.landPos];
    }
    return e;
  }

  /** IsLiveInstance */
  isLive(e: DamageEffect): boolean {
    return e.live && !e.dead && this.live.includes(e);
  }

  /** DestroyInstance( pInstance, bSilently ) */
  destroy(e: DamageEffect, silently = false): void {
    const i = this.live.indexOf(e);
    if (i < 0) return;
    if (!silently && e.live && !e.dead) e.setDieDamageEffect();
    if (this.inLoop) { e.dead = true; e.live = false; return; }
    this.live.splice(this.live.indexOf(e), 1);
    e.dispose();
  }

  /** CX2DamageEffect::OnFrameMove: every live effect (including ones created this frame), then the dead go */
  step(dt: number): void {
    this.inLoop = true;
    for (let i = 0; i < this.live.length; i++) {
      const e = this.live[i]!;
      if (!e.live || e.dead) continue;
      e.frameMove(dt);
    }
    this.inLoop = false;
    let w = 0;
    for (const e of this.live) {
      if (e.live && !e.dead) this.live[w++] = e;
      else e.dispose();
    }
    this.live.length = w;
  }

  /** DeleteAllEffect-like: drop everything silently */
  clear(): void {
    for (const e of this.live) e.dispose();
    this.live.length = 0;
  }
}
