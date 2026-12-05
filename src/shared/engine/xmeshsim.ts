/**
 * CKTDGXMeshPlayer instances (KTDXLIB/KTDGXMeshPlayer.cpp) with the HK build's active paths:
 * X2OPTIMIZE_PARTICLE_AND_ETC_SIMULATION (+ _VELOCITY_ACCUM_BUG_FIX: no IS_DYING state, die events
 * never run), FIX_XMESH_PLAYER_GRAVITY_ERROR_TEST (gravity applied in the move-axis frame),
 * LOCAL_ROTATE_EFFECT (ROTATE events write m_vRotateLocal), EVENT_SCENE (POSITION event, crash
 * offset), FIX_TEMP_MESH_BILLBOARD, GIANT_UNIT_GIANT_EFFECT_TEST (scale by unit = 1 here).
 *
 * Per frame (CXMeshInstance::OnFrameMove): PlayProcess (life / play count, reads the skin anim's
 * state from the previous frame) -> RunEvent (anim-time then global-time events; `final` ends at the
 * animation length / m_fFinalTime) -> position gap, black hole, gravity + accumulated velocity in the
 * move-axis frame, land bounce, DIRSPEED along the rotated +X axis -> matrix (rotate + rotateLocal,
 * pos, size) -> the skin anim gets the same matrix (plus the crash offset) and advances by
 * dt * ANISPEED.
 *
 * Both PlayProcess and RunEvent return at once without a skin anim, so X_MESH instances never run
 * events and never end by themselves (as in the client).
 */
import { LifeType, MeshType, type AniPlayType, type XMeshEvent, type XMeshTemplet } from "../formats/xmeshplayer.ts";
import type { ColorRange, Range, Vec2Range, Vec3Range } from "../formats/particle.ts";
import { invert, mul, rotationYawPitchRoll, transformPoint, identity, type Mat4, type Vec3 } from "../render/math.ts";
import type { Clip } from "../render/model.ts";
import { defaultRand, randomNumber, type Rand } from "./particlesim.ts";
import type { XMeshPlayerId, XMeshPlayers } from "./xmeshplayers.ts";
import type { CollisionData } from "./npchit.ts";

const DEG = Math.PI / 180;
type Vec2 = [number, number];
type Color = [number, number, number, number];
const rnd = (rand: Rand, r: Range) => randomNumber(rand, r[0], r[1]);
function rndV<T extends number[]>(rand: Rand, r: [T, T]): T {
  return r[0].map((lo, i) => randomNumber(rand, lo, r[1][i]!)) as T;
}
/** RandomNumber(int, int): rand() % (|max - min| + 1) + min */
function rndInt(rand: Rand, r: Range): number {
  const lo = Math.trunc(r[0]), hi = Math.trunc(r[1]);
  if (lo === hi) return lo;
  return (rand() % (Math.abs(hi - lo) + 1)) + lo;
}
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const isZero = (a: ArrayLike<number>) => a[0] === 0 && a[1] === 0 && a[2] === 0;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
/** IsSamef: |a - b| <= 0.0009 */
const isSame = (a: number, b: number) => Math.abs(a - b) <= 0.0009;
function transformCoord(m: Mat4, v: Vec3): Vec3 {
  const r = transformPoint(m, v[0], v[1], v[2]);
  return [r[0] / r[3], r[1] / r[3], r[2] / r[3]];
}
const yprDeg = (d: Vec3) => rotationYawPitchRoll(new Float32Array(16), d[1] * DEG, d[0] * DEG, d[2] * DEG);

// ---------------------------------------------------------------------------
// CKTDGXSkinAnim (the parts the mesh player drives)

export enum XAnimState { XAS_STOP = 0, XAS_PLAYING, XAS_WAIT }

/**
 * The skin anim's play state. ChangeAnim(name) defaults to transition = true: the new D3DX track
 * starts at position 0 with speed 0 and its speed is keyed linearly to m_fPlaySpeed over
 * m_fTransitionTime / m_fPlaySpeed (the transition time of the *previous* animation); afterwards
 * m_fTransitionTime = max(period / 10, 0.03) (no ANIXET data). m_fAnimCurrTime is the track
 * position clamped to [0, period]. The cross-fade of the pose from the old track is not blended
 * here (the new track's pose is used at full weight).
 */
export class XSkinAnim {
  state = XAnimState.XAS_STOP;
  playType: AniPlayType = "XAP_LOOP";
  animEnd = false;
  /** m_fAnimCurrTime / m_fAnimBeforeTime / m_fAnimMaxTime / m_fTransitionTime (seconds) */
  currTime = 0;
  beforeTime = 0;
  maxTime = 0;
  transition = 0.1;
  playSpeed = 1;
  nowPlayCount = 0;
  /** m_fOneshotTime: the furthest m_fAnimBeforeTime reached since Play / ResetOneshot (EventTimerOneshot) */
  oneshotTime = 0;
  clip?: Clip;
  clipIndex = 0;
  /** animation-controller time since ChangeAnim, and the speed ramp keyed at ChangeAnim */
  private acTime = 0;
  private ramp = 0;
  private base = 0;
  private s0 = 0;
  /** SetPlaySpeed keyed a speed change since ChangeAnim */
  private keyed = false;
  /** at least one OnFrameMove ran (GetProcessFrameMove) */
  processed = false;
  /**
   * The move bone ("Bip01", m_bMoveBone): its frame index and its rest local translation x/z (used
   * when a clip has no track for it). UpdateAnimationFrame takes the bone's local _41/_43 each
   * frame: m_MotionOffset = now - back. With m_bApplyMotionOffset the renderer zeroes the bone's
   * local x/z (the unit's position carries the motion instead); without it the offset is 0.
   */
  moveBone?: { frame: number; rest: [number, number] };
  /** m_bApplyMoveBone (CX2GUNPC: the state's APPLY_MOVEBONE) */
  applyMoveBone = true;
  /** m_bApplyMotionOffset */
  applyMotionOffset = true;
  /** m_MotionOffset (x, z; y is always 0) and m_MotionMoveNow / m_MotionMoveBack */
  readonly motionOffset: [number, number] = [0, 0];
  private moveNow: [number, number] = [0, 0];

  constructor(readonly clips: Clip[]) {}

  /** the move bone's local translation x/z in the current clip at the current time */
  moveBoneLocal(): [number, number] {
    const mb = this.moveBone, c = this.clip;
    if (!mb || !c) return [0, 0];
    const tr = c.tracks.find((t) => t.frame === mb.frame);
    if (!tr || !tr.translations.times.length) return mb.rest;
    const ticks = Math.min(this.currTime * c.ticksPerSecond, c.period);
    const ts = tr.translations.times, v = tr.translations.values, n = ts.length;
    if (ticks <= ts[0]!) return [v[0]!, v[2]!];
    if (ticks >= ts[n - 1]!) return [v[(n - 1) * 3]!, v[(n - 1) * 3 + 2]!];
    let i = 0;
    while (i + 1 < n && ts[i + 1]! < ticks) i++;
    const a = ts[i]!, b = ts[i + 1]!, f = b > a ? (ticks - a) / (b - a) : 0;
    return [v[i * 3]! + (v[(i + 1) * 3]! - v[i * 3]!) * f, v[i * 3 + 2]! + (v[(i + 1) * 3 + 2]! - v[i * 3 + 2]!) * f];
  }
  /** UpdateAnimationFrame's move-bone step */
  private updateMoveBone(): void {
    if (!this.applyMoveBone || !this.moveBone) return;
    const back = this.moveNow;
    const now = this.moveBoneLocal();
    this.motionOffset[0] = now[0] - back[0];
    this.motionOffset[1] = now[1] - back[1];
    if (this.applyMotionOffset) this.moveNow = [now[0], now[1]];
    else { this.motionOffset[0] = this.motionOffset[1] = 0; this.moveNow = [0, 0]; }
  }

  /**
   * D3DX track position (unclamped): `base` plus the integral of the track speed since the last
   * speed key, the speed going linearly from `s0` to playSpeed over `ramp` seconds.
   */
  get trackPosition(): number {
    const s = this.playSpeed, g = this.acTime, d = this.ramp;
    if (!this.keyed) {
      if (d <= 0) return s * g;
      return g <= d ? (s * g * g) / (2 * d) : s * (g - d / 2);
    }
    if (d <= 0) return this.base + s * g;
    const s0 = this.s0;
    return g <= d ? this.base + s0 * g + ((s - s0) * g * g) / (2 * d) : this.base + ((s0 + s) * d) / 2 + s * (g - d);
  }
  /** the track's current speed (m_fAnimCurrSpeed) */
  get currSpeed(): number {
    const d = this.ramp, g = this.acTime;
    return d > 0 && g < d ? this.s0 + ((this.playSpeed - this.s0) * g) / d : this.playSpeed;
  }
  /** GetMaxAnimationTime */
  get maxAnimationTime(): number { return this.maxTime - this.transition; }

  changeAnimByName(name: string, transition = true): boolean {
    const i = this.clips.findIndex((c) => c.name === name);
    return i >= 0 && this.changeAnim(i, transition);
  }
  /**
   * SetPlaySpeed: KeyTrackSpeed(now track, speed, ..., m_fTransitionTime / speed) — the speed ramps
   * from the current track speed to the new one (the key is taken to start now).
   */
  setPlaySpeed(speed: number): void {
    if (speed === this.playSpeed && this.currSpeed === speed) return;
    const pos = this.trackPosition, cur = this.currSpeed;
    this.base = pos;
    this.s0 = cur;
    this.acTime = 0;
    this.playSpeed = speed;
    this.ramp = speed > 0 ? this.transition / speed : 0;
    this.keyed = true;
  }
  /** UpdateBeforeAnimationTime: m_fAnimBeforeTime = m_fAnimCurrTime */
  updateBeforeAnimationTime(): void { this.beforeTime = this.currTime; }
  /**
   * ChangeAnim(index, transition): with transition the new track's speed is keyed from 0 to
   * m_fPlaySpeed over m_fTransitionTime / m_fPlaySpeed, without it over 0.00001 s.
   */
  changeAnim(index: number, transition = true): boolean {
    const clip = this.clips[index];
    if (!clip) return false;
    this.clip = clip;
    this.clipIndex = index;
    this.acTime = 0;
    this.base = 0;
    this.s0 = 0;
    this.keyed = false;
    this.moveNow = [0, 0];
    this.currTime = 0;
    this.beforeTime = 0;
    if (transition) this.ramp = this.transition / this.playSpeed;
    else {
      // the same D3DX track is reused: its speed (the previous m_fPlaySpeed) is keyed to
      // m_fPlaySpeed over 0.00001 s
      this.ramp = 0.00001;
      this.keyed = true;
      this.s0 = this.playSpeed;
    }
    this.maxTime = clip.ticksPerSecond > 0 ? clip.period / clip.ticksPerSecond : 0;
    this.transition = Math.max(this.maxTime / 10, 0.03);
    return true;
  }
  play(type: AniPlayType): void {
    this.state = XAnimState.XAS_PLAYING;
    this.playType = type;
    this.nowPlayCount = 0;
    this.oneshotTime = 0;
  }
  /** ResetOneshot */
  resetOneshot(): void { this.oneshotTime = 0; }
  private update(dt: number): void {
    this.acTime += dt;
    this.beforeTime = this.currTime;
    this.currTime = Math.min(Math.max(this.trackPosition, 0), this.maxTime);
    this.oneshotTime = Math.max(this.oneshotTime, this.beforeTime);
    this.updateMoveBone();
  }
  /** CKTDGXSkinAnim::EventTimer: m_fAnimBeforeTime < t <= m_fAnimCurrTime */
  eventTimer(t: number): boolean {
    return this.beforeTime < t && this.currTime >= t;
  }
  /**
   * EventTimerOneshot: EventTimer that fires once per Play / ResetOneshot even when a looping clip
   * passes t again (m_fOneshotTime only grows).
   */
  eventTimerOneshot(t: number): boolean {
    return this.beforeTime < t && this.currTime >= t && this.oneshotTime < t;
  }
  frameMove(dt: number): void {
    if (this.state === XAnimState.XAS_PLAYING) {
      this.animEnd = false;
      this.update(dt);
      if (this.currTime > this.maxTime - this.transition) {
        this.animEnd = true;
        if (this.playType === "XAP_LOOP") { this.changeAnim(this.clipIndex); this.nowPlayCount++; }
        else { this.state = this.playType === "XAP_ONE" ? XAnimState.XAS_STOP : XAnimState.XAS_WAIT; this.nowPlayCount = 1; }
      }
    } else if (this.state === XAnimState.XAS_WAIT) {
      this.update(0);
    } else {
      this.beforeTime = this.currTime;
      this.oneshotTime = Math.max(this.oneshotTime, this.beforeTime);
    }
    this.processed = true;
  }
}

// ---------------------------------------------------------------------------
// CXMeshInstance

export enum XMeshState { IS_PLAY = 0, IS_DIE, IS_DYING_BY_CRASH }

/** What CreateInstance needs from the device manager: did the mesh open, and its animation sets. */
export interface XMeshAssetInfo { clips: Clip[] }
export type XMeshResolver = (t: XMeshTemplet) => XMeshAssetInfo | undefined;

export class XMeshInstance {
  state = XMeshState.IS_PLAY;
  /** m_TempletData: a per-instance copy (RENDER_TYPE events and elasticCoeffX writes go here) */
  readonly data: XMeshTemplet;
  layer: number;
  readonly skin?: XSkinAnim;

  elapsed = 0;
  globalTime = 0;
  globalTimeBefore = 0;
  globalTimeVelocity = 0;
  aniTime = 0;
  aniTimeBefore = 0;
  finalTime = 0;
  aniPlaySpeed = 1;

  pos: Vec3;
  posBefore: Vec3;
  readonly angleDegree: Vec3;
  /** m_vMoveAxisAngleDegree (SetMoveAxisAngleDegree) */
  moveAxisDegree: Vec3;
  manualDirDegree: Vec3;

  nowPlayCount = 0;
  readonly maxPlayCount: number;
  nowLifeTime = 0;
  /** m_fMaxLifeTime (SetMaxLifeTime) */
  maxLifeTime: number;
  readonly lightPos: Vec3;
  readonly outLineWide: number;
  readonly lightFlowWide: number;
  readonly drawCount: number;
  gravity: Vec3;
  readonly blackHolePosition: Vec3;
  /** m_fLandPosition (SetLandPosition overrides the templet roll) */
  landPosition: number;

  color: Color = [1, 1, 1, 1];
  colorFinal: Color = [1, 1, 1, 1];
  outLineColor: Color = [1, 1, 1, 1];
  outLineColorFinal: Color = [1, 1, 1, 1];
  size: Vec3 = [1, 1, 1];
  sizeFinal: Vec3 = [1, 1, 1];
  positionGap: Vec3 = [0, 0, 0];
  positionFinal: Vec3 = [0, 0, 0];
  velocity: Vec3 = [0, 0, 0];
  velocityFinal: Vec3 = [0, 0, 0];
  velocityToAccumPos: Vec3 = [0, 0, 0];
  tex0UV: Vec2 = [0, 0];
  tex0UVFinal: Vec2 = [0, 0];
  tex1UV: Vec2 = [0, 0];
  tex1UVFinal: Vec2 = [0, 0];
  tex2UV: Vec2 = [0, 0];
  tex2UVFinal: Vec2 = [0, 0];
  rotateLocal: Vec3 = [0, 0, 0];
  rotate: Vec3 = [0, 0, 0];
  rotateFinal: Vec3 = [0, 0, 0];
  dirSpeed = 0;
  dirSpeedFinal = 0;
  lightFlowImpact = 0;
  lightFlowImpactFinal = 0;
  lightFlowPoint: Vec3 = [0, 0, 0];
  lightFlowPointFinal: Vec3 = [0, 0, 0];
  blackHoleSpeed: Vec3 = [0, 0, 0];
  blackHoleTime = 0;
  resetCrash = 0.01;
  nowResetCrash = 0;
  crash: Vec3 = [0, 0, 0];
  slashTrace = false;
  delayTime = 0;

  /** GetMatrix(): rotation (radians, YawPitchRoll order y, x, z) / position / scale */
  matRotate: Vec3;
  matPos: Vec3;
  matScale: Vec3 = [1, 1, 1];
  /** m_vScale (SetScale, e.g. by CX2EffectSet) */
  scale: Vec3 = [1, 1, 1];
  /** SetUseDXMatrix: a skin mesh's root matrix replaced by this (CX2EffectSet TRACE_MATRIX) */
  dxMatrix?: Mat4;
  /** GetCloneFrame( name )->combineMatrix, provided by whoever holds the mesh's frames (the drawer) */
  boneMatrix?: (name: string) => Mat4 | undefined;
  /** the skin anim's attack data (ATTACK_SPHERE / ATTACK_LINE frames) in world space, from the drawer */
  attackBoxes?: () => readonly CollisionData[];
  /** the skin anim's matrix (= GetMatrix() but moved to pos + crash) */
  skinPos: Vec3;

  constructor(readonly player: XMeshPlayerId, readonly templet: XMeshTemplet, info: XMeshAssetInfo, pos: Vec3, angleDegree: Vec3, moveAxisDegree: Vec3, readonly rand: Rand) {
    this.data = { ...templet };
    this.layer = templet.layer;
    this.pos = [...pos];
    this.posBefore = [...pos];
    this.angleDegree = [...angleDegree];
    this.moveAxisDegree = [...moveAxisDegree];
    this.manualDirDegree = [...angleDegree];
    const t = templet;
    this.maxPlayCount = rndInt(rand, t.playCount);
    this.maxLifeTime = rnd(rand, t.lifeTime);
    rndInt(rand, t.diePlayCount);
    rnd(rand, t.dieLifeTime);
    this.lightPos = rndV(rand, t.lightPos);
    this.outLineWide = rnd(rand, t.outLineWide);
    this.lightFlowWide = rnd(rand, t.lightFlowWide);
    this.drawCount = rndInt(rand, t.drawCount);
    this.gravity = rndV(rand, t.gravity);
    this.blackHolePosition = rndV(rand, t.blackHolePosition);
    this.landPosition = rnd(rand, t.landPosition);
    if (t.meshType === MeshType.X_SKIN_MESH) this.skin = new XSkinAnim(info.clips);
    this.matPos = [...this.pos];
    this.skinPos = [...this.pos];
    if (!t.useMeshBillBoard) this.rotate = [...angleDegree];
    this.matRotate = scale(angleDegree, DEG);
    this.runEvent();
  }

  get alive(): boolean { return this.state !== XMeshState.IS_DIE; }
  /** CKTDGXMeshPlayer::IsDyingByCrash */
  get dyingByCrash(): boolean { return this.state === XMeshState.IS_DYING_BY_CRASH; }
  /** PlayEnd: IS_DIE (the die events are not used) */
  playEnd(): void { this.state = XMeshState.IS_DIE; }

  /**
   * EventTimerGlobal (ELSWORD_SHEATH_KNIGHT): m_fGlobalTimeBefore <= t < m_fGlobalTime, or a t
   * inside the first frame. Needs per-frame simulation (every instance here is).
   */
  eventTimerGlobal(t: number): boolean {
    if (this.globalTimeBefore <= t && this.globalTime > t) return true;
    return t >= 0 && t < this.elapsed && this.globalTimeBefore - this.elapsed <= t;
  }

  /** GetDirVec (LOCAL_ROTATE_EFFECT): +X rotated by m_vRotate + m_vRotateLocal */
  dirVec(): Vec3 {
    const d = transformPoint(yprDeg(add(this.rotate, this.rotateLocal)), 1, 0, 0);
    return [d[0], d[1], d[2]];
  }

  /** GetMatrix().GetRotateDegree() (the skin anim's matrix has the same rotation) */
  matrixRotateDegree(): Vec3 {
    return scale(this.matRotate, 1 / DEG);
  }

  /** GetBonePos( name, OUT ): undefined when the frame is unknown (or no frames are attached) */
  bonePosition(name: string): Vec3 | undefined {
    const m = this.boneMatrix?.(name);
    return m ? [m[12]!, m[13]!, m[14]!] : undefined;
  }

  /** CXMeshInstance::OnFrameMove (every frame is the final frame of the simulation loop) */
  frameMove(dt: number): void {
    this.elapsed = dt;
    this.posBefore = [...this.pos];
    if (this.delayTime > 0) { this.delayTime -= dt; return; }
    this.aniTimeBefore = this.aniTime;
    this.globalTimeBefore = this.globalTime;
    this.globalTimeVelocity = this.globalTime;
    if (this.state === XMeshState.IS_PLAY) this.playProcess();
    this.runEvent();
    const t = this.data;

    this.pos = add(this.pos, this.positionGap);
    if (this.blackHoleTime > 0) this.blackHoleSpeed = scale(sub(this.blackHolePosition, this.pos), 1 / this.blackHoleTime);

    if (isZero(this.moveAxisDegree)) {
      this.velocity = add(this.velocity, scale(this.gravity, dt));
      this.velocityToAccumPos = add(this.velocityToAccumPos, scale(this.gravity, 0.5 * dt * dt));
      this.pos = add(this.pos, this.velocityToAccumPos);
      this.velocityToAccumPos = [0, 0, 0];
    } else {
      const mDir = yprDeg(this.moveAxisDegree);
      const inv = invert(new Float32Array(16), mDir);
      const g = transformCoord(inv, this.gravity);
      this.velocity = add(this.velocity, scale(g, dt));
      this.velocityToAccumPos = add(this.velocityToAccumPos, scale(g, 0.5 * dt * dt));
      const gap = transformCoord(mDir, this.velocityToAccumPos);
      this.velocityToAccumPos = [0, 0, 0];
      this.pos = add(this.pos, gap);
    }

    if (t.useLand && this.nowLifeTime > t.notCheckLandTime && this.pos[1] < this.landPosition) {
      this.pos[1] = this.landPosition;
      if (!t.crashLand) {
        if (this.velocity[1] < 0) {
          if (this.velocity[1] >= -50 && this.velocity[1] <= 50) { this.velocity[1] = 0; this.velocityToAccumPos[1] = 0; }
          else { this.velocity[1] *= -rnd(this.rand, t.elasticCoeff); this.velocityToAccumPos[1] = this.velocity[1] * dt; }
        }
        if (!isSame(rnd(this.rand, t.elasticCoeffX), 0) && !isSame(this.velocity[0], 0)) {
          if (this.velocity[0] >= -10 && this.velocity[0] <= 10) {
            this.velocity[0] = 0;
            t.elasticCoeffX = [0, 0];
            this.velocityToAccumPos[0] = 0;
          } else {
            this.velocity[0] *= rnd(this.rand, t.elasticCoeffX);
            this.velocityToAccumPos[0] = this.velocity[0] * dt;
          }
          if (this.skin) this.aniPlaySpeed *= rnd(this.rand, t.elasticCoeffX);
        }
      }
    }

    if (this.dirSpeed !== 0) {
      const dir = transformPoint(yprDeg(add(this.rotate, this.rotateLocal)), 1, 0, 0);
      this.pos = add(this.pos, scale([dir[0], dir[1], dir[2]], this.dirSpeed * dt));
    } else {
      const d = sub(this.pos, this.posBefore);
      const l = Math.hypot(d[0], d[1], d[2]);
      this.manualDirDegree = l > 0 ? scale(d, 1 / l / DEG) : [0, 0, 0];
    }
    this.pos = add(this.pos, scale(this.blackHoleSpeed, dt));

    const rot = scale(add(this.rotate, this.rotateLocal), DEG);
    this.matRotate = rot;
    this.matPos = [...this.pos];
    // Scale( m_vSize * m_vScale ) (GIANT_UNIT_GIANT_EFFECT_TEST's GetScaleByUnit is 1 without an owner)
    this.matScale = [this.size[0] * this.scale[0], this.size[1] * this.scale[1], this.size[2] * this.scale[2]];
    this.pos = add(this.pos, this.crash);
    if (this.skin) {
      this.skinPos = [...this.pos];
      this.skin.frameMove(dt * this.aniPlaySpeed);
    }
    this.pos = sub(this.pos, this.crash);
    this.crash = [0, 0, 0];
  }

  /** CXMeshInstance::PlayProcess */
  private playProcess(): void {
    const s = this.skin;
    if (!s) return;
    const t = this.data;
    this.globalTime += this.elapsed;
    this.nowResetCrash += this.elapsed;
    switch (t.lifeType) {
      case LifeType.LT_PLAY_COUNT:
        this.aniTime = s.currTime;
        if (t.crashLand && this.aniTime > t.notCheckLandTime && this.pos[1] <= this.landPosition) {
          this.nowPlayCount = this.maxPlayCount;
          this.state = XMeshState.IS_DYING_BY_CRASH;
        }
        if (s.animEnd) {
          this.nowPlayCount++;
          if (this.nowPlayCount === this.maxPlayCount) this.state = XMeshState.IS_DIE;
        }
        this.finalTime = (s.maxAnimationTime / this.aniPlaySpeed) * this.maxPlayCount;
        break;
      case LifeType.LT_TIME:
        if (this.nowLifeTime >= this.maxLifeTime) this.state = XMeshState.IS_DIE;
        else if (t.crashLand && this.nowLifeTime > t.notCheckLandTime && this.pos[1] <= this.landPosition) {
          this.nowLifeTime = this.maxLifeTime;
          this.state = XMeshState.IS_DYING_BY_CRASH;
        } else this.nowLifeTime += this.elapsed;
        this.finalTime = this.maxLifeTime;
        break;
      case LifeType.LT_MANUAL:
        this.finalTime = 999999;
        break;
    }
  }

  /** CXMeshInstance::RunEvent */
  private runEvent(): void {
    const s = this.skin;
    if (!s) return;
    if (this.state === XMeshState.IS_PLAY) {
      const animFinal = s.maxAnimationTime;
      for (const e of this.templet.animTimeEvents) {
        const min = e.time[0], max = e.final ? animFinal : e.time[1];
        if (e.fade) {
          if (this.aniTime >= min && this.aniTimeBefore < max) this.eventFrameMove(e, min, max, this.aniTimeBefore, this.aniTime, true);
        } else if ((this.aniTimeBefore < min && this.aniTime >= min) || (min === 0 && this.aniTimeBefore === 0)) {
          this.eventFrameMove(e, min, max, this.aniTimeBefore, this.aniTime, true);
        }
      }
      for (const e of this.templet.globalTimeEvents) {
        const min = e.time[0], max = e.final ? this.finalTime : e.time[1];
        if (e.fade) {
          if (this.globalTime >= min && this.globalTimeBefore < max) this.eventFrameMove(e, min, max, this.globalTimeBefore, this.globalTime, false);
        } else if ((this.globalTimeBefore < min && this.globalTime >= min) || (min === 0 && this.globalTime === 0)) {
          this.eventFrameMove(e, min, max, this.globalTimeBefore, this.globalTime, false);
        }
      }
    }
    this.updateVelocityAccumPos(this.globalTime, false);
  }

  /** GetAniTimeVelocity */
  private aniTimeVelocity(): number {
    if (this.globalTimeBefore <= this.globalTime && this.aniTimeBefore <= this.aniTime) {
      const r = clamp01((this.globalTimeVelocity - this.globalTimeBefore) / (this.globalTime - this.globalTimeBefore));
      return this.aniTimeBefore * (1 - r) + this.aniTime * r;
    }
    return this.aniTime;
  }

  /** UpdateVelocityAccumPosAndEventTimer */
  private updateVelocityAccumPos(time: number, aniTime: boolean): void {
    if (aniTime) {
      if (this.aniTimeBefore <= time && time <= this.aniTime && this.globalTimeBefore <= this.globalTime) {
        const r = clamp01((time - this.aniTimeBefore) / (this.aniTime - this.aniTimeBefore));
        const g = this.globalTimeBefore * (1 - r) + r * this.globalTime;
        if (this.globalTimeVelocity < g) this.velocityToAccumPos = add(this.velocityToAccumPos, scale(this.velocity, g - this.globalTimeVelocity));
        this.globalTimeVelocity = g;
      }
    } else {
      if (this.globalTimeVelocity < time) this.velocityToAccumPos = add(this.velocityToAccumPos, scale(this.velocity, time - this.globalTimeVelocity));
      this.globalTimeVelocity = time;
    }
  }

  /** CXMeshEvent_*::OnFrameMove (X2OPTIMIZE_PARTICLE_AND_ETC_SIMULATION) */
  private eventFrameMove(e: XMeshEvent, min: number, max: number, oldTime: number, nowTime: number, aniTime: boolean): void {
    const rand = this.rand;
    /** the shared fade pattern: set, or capture the final value at the start and close the gap */
    const fade = <T extends number[]>(roll: () => T, get: () => T, set: (v: T) => void, getFinal: () => T, setFinal: (v: T) => void) => {
      if (!e.fade) { set(roll()); return; }
      if (oldTime <= min) setFinal(roll());
      if (max <= nowTime) set([...getFinal()] as T);
      else {
        const o = oldTime < min ? min : oldTime;
        const r = clamp01((nowTime - o) / (max - o));
        const cur = get(), fin = getFinal();
        set(cur.map((v, i) => v + (fin[i]! - v) * r) as T);
      }
    };
    switch (e.name) {
      case "ANINAME":
        if (this.skin) { this.skin.changeAnimByName(e.value as string); this.skin.play(e.playType ?? "XAP_LOOP"); }
        break;
      case "ANISPEED": this.aniPlaySpeed = rnd(rand, e.value as Range); break;
      case "SLASHTRACE": this.slashTrace = e.value as boolean; break;
      case "RENDER_TYPE": this.data.renderType = e.value as number; break;
      case "BLACKHOLETIME": this.blackHoleTime = rnd(rand, e.value as Range); break;
      case "RESETCRASH": this.resetCrash = rnd(rand, e.value as Range); break;
      case "SOUND": break;
      case "COLOR":
        fade(() => rndV(rand, e.value as ColorRange), () => this.color, (v) => (this.color = v), () => this.colorFinal, (v) => (this.colorFinal = v));
        break;
      case "OUTLINECOLOR":
        fade(() => rndV(rand, e.value as ColorRange), () => this.outLineColor, (v) => (this.outLineColor = v), () => this.outLineColorFinal, (v) => (this.outLineColorFinal = v));
        break;
      case "SIZE":
        fade(() => rndV(rand, e.value as Vec3Range), () => this.size, (v) => (this.size = v), () => this.sizeFinal, (v) => (this.sizeFinal = v));
        break;
      case "TEX0UV":
        fade(() => rndV(rand, e.value as Vec2Range), () => this.tex0UV, (v) => (this.tex0UV = v), () => this.tex0UVFinal, (v) => (this.tex0UVFinal = v));
        break;
      case "TEX1UV":
        fade(() => rndV(rand, e.value as Vec2Range), () => this.tex1UV, (v) => (this.tex1UV = v), () => this.tex1UVFinal, (v) => (this.tex1UVFinal = v));
        break;
      case "TEX2UV":
        fade(() => rndV(rand, e.value as Vec2Range), () => this.tex2UV, (v) => (this.tex2UV = v), () => this.tex2UVFinal, (v) => (this.tex2UVFinal = v));
        break;
      case "ROTATE":
        fade(() => rndV(rand, e.value as Vec3Range), () => this.rotateLocal, (v) => (this.rotateLocal = v), () => this.rotateFinal, (v) => (this.rotateFinal = v));
        break;
      case "DIRSPEED":
        fade(() => [rnd(rand, e.value as Range)], () => [this.dirSpeed], (v) => (this.dirSpeed = v[0]!), () => [this.dirSpeedFinal], (v) => (this.dirSpeedFinal = v[0]!));
        break;
      case "LIGHTFLOWIMPACT":
        fade(() => [rnd(rand, e.value as Range)], () => [this.lightFlowImpact], (v) => (this.lightFlowImpact = v[0]!), () => [this.lightFlowImpactFinal], (v) => (this.lightFlowImpactFinal = v[0]!));
        break;
      case "LIGHTFLOWPOINT":
        fade(() => rndV(rand, e.value as Vec3Range), () => this.lightFlowPoint, (v) => (this.lightFlowPoint = v), () => this.lightFlowPointFinal, (v) => (this.lightFlowPointFinal = v));
        break;
      case "POSITION": {
        const r = e.value as Vec3Range;
        if (!e.fade) { this.pos = rndV(rand, r); this.positionGap = [0, 0, 0]; break; }
        if (oldTime <= min) this.positionFinal = rndV(rand, r);
        if (max <= nowTime) { this.pos = rndV(rand, r); this.positionGap = [0, 0, 0]; }
        else {
          const o = oldTime < min ? min : oldTime;
          const k = clamp01((nowTime - o) / (max - o));
          this.positionGap = scale(sub(this.positionFinal, this.pos), k);
        }
        break;
      }
      case "VELOCITY": {
        const r = e.value as Vec3Range;
        if (!e.fade) {
          this.updateVelocityAccumPos(min, aniTime);
          this.velocity = rndV(rand, r);
          break;
        }
        if (oldTime <= min) {
          this.updateVelocityAccumPos(min, aniTime);
          this.velocityFinal = rndV(rand, r);
        }
        const old2 = Math.max(aniTime ? this.aniTimeVelocity() : this.globalTimeVelocity, min);
        const now2 = Math.min(nowTime, max);
        if (old2 < now2) {
          const k = clamp01((now2 - old2) / (max - old2));
          const remain = sub(this.velocityFinal, this.velocity);
          const vOld = this.velocity;
          this.velocity = add(this.velocity, scale(remain, k * 0.5));
          this.updateVelocityAccumPos(now2, aniTime);
          this.velocity = add(vOld, scale(remain, k));
        }
        if (max <= nowTime) this.velocity = [...this.velocityFinal];
        break;
      }
      case "CRASH": {
        if (this.nowResetCrash < this.resetCrash) break;
        this.nowResetCrash = 0;
        this.crash = max <= nowTime ? [0, 0, 0] : rndV(rand, e.value as Vec3Range);
        break;
      }
    }
  }

  /** OnFrameRender_Prepare: anything to draw this frame */
  get visible(): boolean {
    if (this.state === XMeshState.IS_DIE || this.delayTime > 0 || this.drawCount <= 0) return false;
    if (this.skin) return this.skin.processed && this.skin.state !== XAnimState.XAS_STOP;
    return true;
  }

  /** S * R of the draw matrix (CKTDGMatrix scale then YawPitchRoll(y, x, z)) */
  scaleRotate(): Mat4 {
    const S = identity(new Float32Array(16));
    S[0] = this.matScale[0]; S[5] = this.matScale[1]; S[10] = this.matScale[2];
    return mul(new Float32Array(16), S, rotationYawPitchRoll(new Float32Array(16), this.matRotate[1], this.matRotate[0], this.matRotate[2]));
  }
  /** world position of the draw matrix (the skin anim includes the crash offset) */
  drawPosition(): Vec3 { return this.skin ? this.skinPos : this.matPos; }
}

export interface XMeshCreateOptions {
  angleDegree?: Vec3;
  moveAxisDegree?: Vec3;
  /** SetLayer override (-1 keeps the templet layer) */
  layer?: number;
}

/** CKTDGXMeshPlayer instance management (CreateInstance / OnFrameMove). */
export class XMeshEngine {
  readonly instances: XMeshInstance[] = [];
  /** called for every created instance (e.g. to attach bone lookups) */
  onCreate?: (inst: XMeshInstance) => void;

  constructor(readonly players: XMeshPlayers, readonly resolve: XMeshResolver, readonly rand: Rand = defaultRand) {}

  templet(player: XMeshPlayerId, name: string): XMeshTemplet | undefined {
    return this.players.players[player]?.get(name);
  }

  /** CreateInstance: NULL when the templet is unknown or its mesh does not open. */
  create(player: XMeshPlayerId, name: string, pos: Vec3, opts: XMeshCreateOptions = {}): XMeshInstance | undefined {
    const t = this.templet(player, name);
    if (!t) return undefined;
    const info = this.resolve(t);
    if (!info) return undefined;
    const inst = new XMeshInstance(player, t, info, pos, opts.angleDegree ?? [0, 0, 0], opts.moveAxisDegree ?? [0, 0, 0], this.rand);
    inst.frameMove(0.0001);
    if (opts.layer !== undefined && opts.layer !== -1) inst.layer = opts.layer;
    this.onCreate?.(inst);
    this.instances.push(inst);
    return inst;
  }

  /** DestroyInstanceHandle */
  destroy(inst: XMeshInstance): void {
    inst.state = XMeshState.IS_DIE;
    const i = this.instances.indexOf(inst);
    if (i >= 0) this.instances.splice(i, 1);
  }

  /** CKTDGXMeshPlayer::OnFrameMove: drop dead instances, advance the rest, drop the newly dead. */
  step(dt: number): void {
    let w = 0;
    for (const inst of this.instances) {
      if (inst.state === XMeshState.IS_DIE) continue;
      inst.frameMove(dt);
      if (!inst.alive) continue;
      this.instances[w++] = inst;
    }
    this.instances.length = w;
  }
}
