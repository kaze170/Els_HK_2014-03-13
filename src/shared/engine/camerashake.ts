/**
 * CKTDGCamera's shake state (KTDXLIB/KTDGCamera.cpp): DownCrashCamera / UpCrashCamera /
 * ShakeUpDown / UpDownCrashCameraNoReset / Left/RightCrashCamera / ShakeLeftRight /
 * LeftRightCrashCameraNoReset / ShakeRandom, advanced by UpdateCameraShake.
 *
 * CX2Camera re-Points the camera (eye / lookAt from the tracked unit) every frame before
 * UpdateCamera, so the MoveRel / LookAtRel calls of one UpdateCameraShake are that frame's
 * displacement; `update` returns them as offsets to add to the frame's eye and look-at.
 */
import { defaultRand, randomNumber, type Rand } from "./particlesim.ts";
import type { Vec3 } from "../render/math.ts";

export enum ShakeType {
  DECT_INVALID = 0, DECT_UP, DECT_DOWN, DECT_UP_DOWN, DECT_UP_DOWN_NO_RESET,
  DECT_LEFT, DECT_RIGHT, DECT_LEFT_RIGHT, DECT_LEFT_RIGHT_NO_RESET, DECT_RANDOM,
}

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scl = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
function normalize(a: Vec3): Vec3 {
  const l = len(a);
  return l > 0 ? scl(a, 1 / l) : [0, 0, 0];
}

/** GetRightVec: cross((0,1,0), normalize(lookAt - eye)) (not normalised) */
export function rightVec(eye: Vec3, lookAt: Vec3): Vec3 {
  const l = normalize([lookAt[0] - eye[0], lookAt[1] - eye[1], lookAt[2] - eye[2]]);
  return [1 * l[2] - 0 * l[1], 0 * l[0] - 0 * l[2], 0 * l[1] - 1 * l[0]];
}

export interface ShakeOffset { eye: Vec3; lookAt: Vec3 }

export class CameraShake {
  downCrashGap = 0; downCrashSpeed = 0; downCrashAccel = 0;
  upCrashGap = 0; upCrashSpeed = 0; upCrashAccel = 0;
  upDownCrashPositive = false; upDownCrashGap = 0; upDownCrashTime = 0; upDownCrashTimeGap = 0; upDownCrashTimeGapInit = 0;
  leftCrashGap = 0; leftCrashSpeed = 0; leftCrashAccel = 0;
  rightCrashGap = 0; rightCrashSpeed = 0; rightCrashAccel = 0;
  leftRightCrashPositive = false; leftRightCrashGap = 0; leftRightCrashTime = 0; leftRightCrashTimeGap = 0; leftRightCrashTimeGapInit = 0;
  random = {
    fixedLookVec: false,
    eyeShakeCount: 0, eyeMoveSpeed: [0, 0] as [number, number], eyeMoveRange: [0, 0] as [number, number],
    eyeMove: [0, 0, 0] as Vec3, eyeMoveDir: [0, 0, 0] as Vec3, eyeMoveTimeLeft: 0, eyeSpeed: 0,
    lookAtShakeCount: 0, lookAtMoveSpeed: [0, 0] as [number, number], lookAtMoveRange: [0, 0] as [number, number],
    lookAtMove: [0, 0, 0] as Vec3, lookAtMoveDir: [0, 0, 0] as Vec3, lookAtMoveTimeLeft: 0, lookAtSpeed: 0,
  };

  constructor(readonly rand: Rand = defaultRand) {}

  /** RandomFloat: (rand() % 10001) / 10000 * (max - min) + min */
  private randomFloat(lo: number, hi: number): number {
    if (lo === hi) return lo;
    return ((this.rand() % 10001) / 10000) * (hi - lo) + lo;
  }

  downCrash(speed: number, accel: number): void { this.downCrashGap = 0; this.downCrashSpeed = speed; this.downCrashAccel = accel; }
  upCrash(speed: number, accel: number): void { this.upCrashGap = 0; this.upCrashSpeed = speed; this.upCrashAccel = accel; }
  shakeUpDown(gap = 10, time = 0.2, timeGap = 0.05): void {
    this.upDownCrashGap = gap; this.upDownCrashTime = time; this.upDownCrashTimeGap = timeGap; this.upDownCrashTimeGapInit = timeGap;
  }
  upDownCrashNoReset(gap: number, time: number): void { this.upDownCrashGap = gap; this.upDownCrashTime = time; }
  leftCrash(speed: number, accel: number): void { this.leftCrashGap = 0; this.leftCrashSpeed = speed; this.leftCrashAccel = accel; }
  rightCrash(speed: number, accel: number): void { this.rightCrashGap = 0; this.rightCrashSpeed = speed; this.rightCrashAccel = accel; }
  shakeLeftRight(gap = 10, time = 0.2, timeGap = 0.05): void {
    this.leftRightCrashGap = gap; this.leftRightCrashTime = time; this.leftRightCrashTimeGapInit = timeGap; this.leftRightCrashTimeGap = timeGap;
  }
  leftRightCrashNoReset(gap: number, time: number): void { this.leftRightCrashGap = gap; this.leftRightCrashTime = time; }
  shakeRandom(eyeCount: number, eyeSpeedMin: number, eyeSpeedMax: number, eyeRangeMin: number, eyeRangeMax: number,
    lookCount: number, lookSpeedMin: number, lookSpeedMax: number, lookRangeMin: number, lookRangeMax: number, fixedLookVec: boolean): void {
    const r = this.random;
    r.fixedLookVec = fixedLookVec;
    r.eyeShakeCount = eyeCount; r.eyeMoveSpeed = [eyeSpeedMin, eyeSpeedMax]; r.eyeMoveRange = [eyeRangeMin, eyeRangeMax];
    r.lookAtShakeCount = lookCount; r.lookAtMoveSpeed = [lookSpeedMin, lookSpeedMax]; r.lookAtMoveRange = [lookRangeMin, lookRangeMax];
    r.eyeMove = [0, 0, 0]; r.eyeMoveDir = [0, 0, 0]; r.eyeMoveTimeLeft = 0; r.eyeSpeed = 0;
    r.lookAtMove = [0, 0, 0]; r.lookAtMoveDir = [0, 0, 0]; r.lookAtMoveTimeLeft = 0; r.lookAtSpeed = 0;
  }

  /** Any shake still running (for previews that want to know when to stop) */
  get active(): boolean {
    return this.downCrashAccel !== 0 || this.upCrashAccel !== 0 || this.upDownCrashTime > 0 || this.leftCrashAccel !== 0 ||
      this.rightCrashAccel !== 0 || this.leftRightCrashTime > 0 || this.random.eyeShakeCount > 0 || this.random.lookAtShakeCount > 0;
  }

  /** UpdateCameraShake for a camera pointed at (eye, lookAt): this frame's MoveRel / LookAtRel sums */
  update(dt: number, eye: Vec3, lookAt: Vec3): ShakeOffset {
    let e: Vec3 = [0, 0, 0], l: Vec3 = [0, 0, 0];
    const both = (v: Vec3) => { e = add(e, v); l = add(l, v); };
    // GetRightVec / GetEye use the camera as moved so far this frame
    const right = () => rightVec(add(eye, e), add(lookAt, l));

    if (this.downCrashGap <= 0 && this.downCrashAccel !== 0) {
      this.downCrashGap += this.downCrashSpeed * dt;
      this.downCrashSpeed += this.downCrashAccel * dt;
      both([0, this.downCrashGap, 0]);
    } else { this.downCrashGap = 0; this.downCrashSpeed = 0; this.downCrashAccel = 0; }

    if (this.upCrashGap >= 0 && this.upCrashAccel !== 0) {
      this.upCrashGap += this.upCrashSpeed * dt;
      this.upCrashSpeed += this.upCrashAccel * dt;
      both([0, this.upCrashGap, 0]);
    } else { this.upCrashGap = 0; this.upCrashSpeed = 0; this.upCrashAccel = 0; }

    if (this.upDownCrashTime > 0) {
      this.upDownCrashTime -= dt;
      this.upDownCrashTimeGap -= dt;
      if (this.upDownCrashTimeGap <= 0) {
        this.upDownCrashTimeGap = this.upDownCrashTimeGapInit;
        this.upDownCrashPositive = !this.upDownCrashPositive;
        both([0, this.upDownCrashPositive ? -this.upDownCrashGap : this.upDownCrashGap, 0]);
      }
    } else { this.upDownCrashTime = 0; this.upDownCrashTimeGap = 0; }

    if (this.leftCrashGap >= 0 && this.leftCrashAccel !== 0) {
      const r = right();
      this.leftCrashGap += this.leftCrashSpeed * dt;
      this.leftCrashSpeed += this.leftCrashAccel * dt;
      both(scl(r, -this.leftCrashGap));
    } else { this.leftCrashGap = 0; this.leftCrashSpeed = 0; this.leftCrashAccel = 0; }

    if (this.rightCrashGap <= 0 && this.rightCrashAccel !== 0) {
      const r = right();
      this.rightCrashGap += this.rightCrashSpeed * dt;
      this.rightCrashSpeed += this.rightCrashAccel * dt;
      both(scl(r, this.rightCrashGap));
    } else { this.rightCrashGap = 0; this.rightCrashSpeed = 0; this.rightCrashAccel = 0; }

    if (this.leftRightCrashTime > 0) {
      this.leftRightCrashTime -= dt;
      this.leftRightCrashTimeGap -= dt;
      if (this.leftRightCrashTimeGap <= 0) {
        const r = right();
        this.leftRightCrashTimeGap = this.leftRightCrashTimeGapInit;
        this.leftRightCrashPositive = !this.leftRightCrashPositive;
        both(scl(r, this.leftRightCrashPositive ? this.leftRightCrashGap : -this.leftRightCrashGap));
      }
    } else { this.leftRightCrashTime = 0; this.leftRightCrashTimeGap = 0; }

    const R = this.random;
    if (R.eyeShakeCount > 0 || R.lookAtShakeCount > 0) {
      const pick = (range: [number, number], speed: [number, number], move: Vec3): { dir: Vec3; speed: number; time: number } => {
        const r = right();
        let target = normalize(add([0, this.randomFloat(-1, 1), 0], scl(r, this.randomFloat(-1, 1))));
        target = scl(target, randomNumber(this.rand, range[0], range[1]));
        let dir: Vec3 = [target[0] - move[0], target[1] - move[1], target[2] - move[2]];
        const dist = len(dir);
        if (dist !== 0) dir = scl(dir, 1 / dist);
        const sp = randomNumber(this.rand, speed[0], speed[1]);
        return { dir, speed: sp, time: dist / sp };
      };
      if (R.eyeMoveTimeLeft >= 0) {
        R.eyeMoveTimeLeft -= dt;
        if (R.eyeMoveTimeLeft < 0) {
          R.eyeShakeCount -= 1;
          const p = pick(R.eyeMoveRange, R.eyeMoveSpeed, R.eyeMove);
          R.eyeMoveDir = p.dir; R.eyeSpeed = p.speed; R.eyeMoveTimeLeft = p.time;
        }
        R.eyeMove = add(R.eyeMove, scl(R.eyeMoveDir, R.eyeSpeed * dt));
      }
      if (R.fixedLookVec) {
        R.lookAtShakeCount = 0;
        R.lookAtMove = [...R.eyeMove];
      } else if (R.lookAtMoveTimeLeft >= 0) {
        R.lookAtMoveTimeLeft -= dt;
        if (R.lookAtMoveTimeLeft < 0) {
          R.lookAtShakeCount -= 1;
          const p = pick(R.lookAtMoveRange, R.lookAtMoveSpeed, R.lookAtMove);
          R.lookAtMoveDir = p.dir; R.lookAtSpeed = p.speed; R.lookAtMoveTimeLeft = p.time;
        }
        R.lookAtMove = add(R.lookAtMove, scl(R.lookAtMoveDir, R.lookAtSpeed * dt));
      }
      if (R.eyeShakeCount <= 0 && R.lookAtShakeCount <= 0) { R.eyeMove = [0, 0, 0]; R.lookAtMove = [0, 0, 0]; }
      e = add(e, R.eyeMove);
      l = add(l, R.lookAtMove);
    }
    return { eye: e, lookAt: l };
  }
}

