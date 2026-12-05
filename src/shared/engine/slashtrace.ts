/**
 * CKTDGSlashTrace (KTDGSlashTrace.cpp) and the weapon side of CX2GameUnit::Weapon that feeds it
 * (X2GameUnit.cpp Weapon::LoadDataForUser / OnFrameMove / AddSlashTraceByType): the sword trails.
 *
 * A slash trace is a ring of `vertexNum` D3DFVF_XYZ | DIFFUSE vertices drawn as one triangle strip
 * (X2OPTIMIZE_DYNAMICVB_SUPPORT_SPLIT_DATA: DrawPrimitive_SplitData from m_iSlashVertexList_StartIndex,
 * wrapping), `vertexNum - 2` triangles, m_DrawCount times. Each AddSlashData pushes one or more
 * (up, down) pairs in front of the ring (start index -= 2):
 *  - the first visible call (alpha > 0) after the trace went invisible seeds the 4-point spline
 *    buffers with the pair and collapses every vertex onto `up` with colour 0;
 *  - CT_SMOOTH_CURVE (the default; no weapon changes it): with alpha 0 it pushes the third spline
 *    point; else if the up point moved <= 20 (MAGIC_GAP_THRESHOLD) between spline points 2 and 3 it
 *    pushes point 3, otherwise min( (int)( dist / 20 ) + 1, 50 ) (SLASH_TRACE_BUG_FIX) Catmull-Rom
 *    samples between points 2 and 3 (so the trail lags the blade by a frame or two);
 *  - CT_TOUGH_CURVE / CT_STRAIGHT_LINE as in the C++ (the tough curve's down spline really takes
 *    the up buffer's 4th point).
 * PushRenderBuffer: up = colour, down = colour with alpha / 10 (bColorGradation), both alpha 1 with
 * m_bHighLight. The colours are D3DCOLORs (bytes): OnFrameMove subtracts dt / m_DisableTime from
 * every alpha > 0 (byte -> float -> byte with D3DXCOLOR's +0.5 rounding) and the trace is drawn
 * while any of them stays above 0 (m_bHasVisibleVertex).
 *
 * The textured variant (TEXTURED_SLASH_TRACE_TEST: the double-master enchant traces and
 * CUSTOM_SLASH_TRACE_TEXTURE) is not ported: plain weapons never create it.
 *
 * Weapon (user, X2GameUnit.cpp:8602 LoadDataForUser with the class script's globals — Elsword's
 * script sets none, so the defaults hold): per weapon model one trace of 400 vertices (my unit;
 * others 150), disable time 0.4, draw count 1, and one tip trace of 400 / 150, 0.5, draw count 3;
 * the frames are SLASH_TRACE_TOP_BONE / BOTTOM_BONE (TRACE_START0 / TRACE_END0) of the weapon
 * model; the colours are ItemTemplet::GetSlashTraceColors (0xcc5555ff / 0xcc5555ff, hyper
 * 0xccff3333 / 0xffff3333 unless the item overrides them).
 * Every frame (Weapon::OnFrameMove, also during the hit stop) both traces fade, then
 *   up = TRACE_START0, down = TRACE_END0, tipDown = up + normalize( down - up ) x SLASH_TRACE_TIP_WIDE
 *   (the state's, default 4) and AddSlashTraceByType( state SLASH_TRACE type while
 *   start <= animation time < end, else STT_NONE ):
 *   STT_DEFAULT: trace ( up, down, colour ), tip ( up, tipDown, tip colour ) (hyper colours in hyper
 *   mode); STT_NONE: both with colour 0 (the ring keeps moving, invisibly); STT_CONSTANT_WIDTH /
 *   STT_CIRCULAR: the main trace only, through AddSlashDataConstantWidth / AddSlashDataCircular
 *   (circle centre Bip01_Spine, threshold 50, no gradation).
 */
import type { Vec3 } from "./linemap.ts";

export enum CurveType { CT_SMOOTH_CURVE, CT_TOUGH_CURVE, CT_STRAIGHT_LINE }
export enum SlashTraceType { STT_DEFAULT, STT_CONSTANT_WIDTH, STT_CIRCULAR, STT_DOUBLE_TIP, STT_CUSTOM_TEXTURE, STT_NONE }

/** D3DXCOLOR: r, g, b, a in 0..1 */
export type TraceColor = readonly [number, number, number, number];

/** SLASH_TRACE_MAX_SPLIT (SLASH_TRACE_BUG_FIX) */
export const SLASH_TRACE_MAX_SPLIT = 50;
/** MAGIC_GAP_THRESHOLD */
export const SLASH_TRACE_GAP = 20;

/** D3DCOLOR (ARGB) -> D3DXCOLOR */
export function argbColor(argb: number): TraceColor {
  const f = (s: number) => Math.fround(((argb >>> s) & 0xff) * Math.fround(1 / 255));
  return [f(16), f(8), f(0), f(24)];
}

/** D3DXCOLOR -> D3DCOLOR byte (clamped, +0.5 rounding) */
function colorByte(v: number): number {
  return v >= 1 ? 255 : v <= 0 ? 0 : Math.trunc(Math.fround(Math.fround(v * 255) + 0.5));
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const normalize = (a: Vec3): Vec3 => { const l = len(a); return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]; };
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** D3DXVec3CatmullRom: between v1 and v2 for s in 0..1 */
export function catmullRom(v0: Vec3, v1: Vec3, v2: Vec3, v3: Vec3, s: number): Vec3 {
  const s2 = s * s, s3 = s2 * s;
  const o: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    o[i] = 0.5 * (2 * v1[i]! + (v2[i]! - v0[i]!) * s + (2 * v0[i]! - 5 * v1[i]! + 4 * v2[i]! - v3[i]!) * s2 + (3 * v1[i]! - v0[i]! - 3 * v2[i]! + v3[i]!) * s3);
  }
  return o;
}

/** CKTDGSlashTrace (untextured) */
export class SlashTrace {
  readonly vertexNum: number;
  /** positions (x, y, z per vertex) and D3DCOLOR bytes (r, g, b, a per vertex) of the ring */
  readonly positions: Float32Array;
  readonly colors: Uint8Array;
  /** m_iSlashVertexList_StartIndex: the newest pair */
  start = 0;
  hasVisibleVertex = false;
  disableTime = 0;
  drawCount = 1;
  highLight = false;
  curveType = CurveType.CT_SMOOTH_CURVE;
  /** SetLayer( XL_EFFECT_0 ) */
  layer = 14;
  showObject = true;
  private up: Vec3[] = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
  private down: Vec3[] = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
  private oldCenter: Vec3 = [0, 0, 0];
  private oldCircleRadius = 0;

  constructor(vertexNum: number) {
    if (vertexNum < 2) vertexNum = 2;
    if (vertexNum & 1) vertexNum++;
    this.vertexNum = vertexNum;
    this.positions = new Float32Array(vertexNum * 3);
    this.colors = new Uint8Array(vertexNum * 4);
  }

  /** OnFrameMove: fade every visible alpha by dt / disableTime */
  onFrameMove(dt: number): void {
    if (!this.hasVisibleVertex) return;
    this.hasVisibleVertex = false;
    const step = Math.fround(dt / this.disableTime);
    for (let i = 0; i < this.vertexNum; i++) {
      const b = this.colors[i * 4 + 3]!;
      if (b === 0) continue;
      let a = Math.fround(Math.fround(b * Math.fround(1 / 255)) - step);
      if (a < 0) a = 0;
      else this.hasVisibleVertex = true;
      this.colors[i * 4 + 3] = colorByte(a);
    }
  }

  /** AddSlashData */
  addSlashData(posUp: Vec3, posDown: Vec3, color: TraceColor, colorGradation = true): void {
    const U = this.up, D = this.down;
    if (!this.hasVisibleVertex) {
      if (color[3] === 0) return;
      for (let i = 0; i < 4; i++) { U[i] = [...posUp]; D[i] = [...posDown]; }
      for (let i = 0; i < this.vertexNum; i++) {
        this.positions.set(posUp, i * 3);
        this.colors.fill(0, i * 4, i * 4 + 4);
      }
      this.hasVisibleVertex = true;
    } else {
      U.shift(); U.push([...posUp]);
      D.shift(); D.push([...posDown]);
    }
    switch (this.curveType) {
      case CurveType.CT_SMOOTH_CURVE: {
        if (color[3] === 0) { this.push(U[2]!, D[2]!, color, colorGradation); break; }
        const dist = len(sub(U[1]!, U[2]!));
        if (dist <= SLASH_TRACE_GAP) { this.push(U[2]!, D[2]!, color, colorGradation); break; }
        const split = Math.min(Math.trunc(dist / SLASH_TRACE_GAP) + 1, SLASH_TRACE_MAX_SPLIT);
        const gap = Math.fround(1 / split);
        for (let i = 0; i < split; i++) {
          this.push(catmullRom(U[0]!, U[1]!, U[2]!, U[3]!, i * gap), catmullRom(D[0]!, D[1]!, D[2]!, D[3]!, i * gap), color, colorGradation);
        }
        break;
      }
      case CurveType.CT_TOUGH_CURVE: {
        if (color[3] === 0) { this.push(U[3]!, D[3]!, color, colorGradation); break; }
        const dist = len(sub(U[2]!, U[3]!));
        if (dist <= SLASH_TRACE_GAP) { this.push(U[3]!, D[3]!, color, colorGradation); break; }
        const split = Math.min(Math.trunc(dist / SLASH_TRACE_GAP) + 1, SLASH_TRACE_MAX_SPLIT);
        const gap = Math.fround(1 / split);
        for (let i = 0; i < split; i++) {
          // (sic) the down spline's last point is m_SplineBufUp4
          this.push(catmullRom(U[1]!, U[2]!, U[3]!, U[3]!, i * gap), catmullRom(D[1]!, D[2]!, D[3]!, U[3]!, i * gap), color, colorGradation);
        }
        break;
      }
      case CurveType.CT_STRAIGHT_LINE:
        this.push(posUp, posDown, color, colorGradation);
        break;
    }
  }

  /** PushRenderBuffer */
  private push(posUp: Vec3, posDown: Vec3, color: TraceColor, colorGradation: boolean): void {
    let up = color;
    let down: TraceColor = colorGradation ? [color[0], color[1], color[2], Math.fround(color[3] / 10)] : color;
    if (this.highLight) { up = down = [down[0], down[1], down[2], 1]; }
    this.start = (this.start + this.vertexNum - 2) % this.vertexNum;
    const i = this.start;
    this.positions.set(posUp, i * 3);
    this.positions.set(posDown, (i + 1) * 3);
    for (let k = 0; k < 4; k++) { this.colors[i * 4 + k] = colorByte(up[k]!); this.colors[(i + 1) * 4 + k] = colorByte(down[k]!); }
  }

  /** AddSlashDataConstantWidth: the pair re-oriented across the motion, half its length each side */
  addSlashDataConstantWidth(posUp: Vec3, posDown: Vec3, color: TraceColor, lineDir: Vec3, colorGradation = false): void {
    const center: Vec3 = [(posUp[0] + posDown[0]) * 0.5, (posUp[1] + posDown[1]) * 0.5, (posUp[2] + posDown[2]) * 0.5];
    const dir = sub(center, this.oldCenter);
    this.oldCenter = center;
    const radius = len(sub(posUp, posDown)) * 0.5;
    const look = cross(lineDir, [0, 1, 0]);
    const dx = dot(dir, lineDir);
    const projected: Vec3 = [dx * lineDir[0], dir[1], dx * lineDir[2]];
    const c = normalize(cross(projected, look));
    this.addSlashData(
      [center[0] + c[0] * radius, center[1] + c[1] * radius, center[2] + c[2] * radius],
      [center[0] - c[0] * radius, center[1] - c[1] * radius, center[2] - c[2] * radius], color, colorGradation);
  }

  /** AddSlashDataCircular: the pair put on a circle around `circleCenter` (radius kept within `threshold`) */
  addSlashDataCircular(circleCenter: Vec3, posUp: Vec3, posDown: Vec3, color: TraceColor, lineDir: Vec3, threshold = 50, colorGradation = true): void {
    const pos: Vec3 = [(posUp[0] + posDown[0]) * 0.5, (posUp[1] + posDown[1]) * 0.5, (posUp[2] + posDown[2]) * 0.5];
    let r = sub(pos, circleCenter);
    let circleRadius = len(r);
    const width = len(sub(posUp, posDown));
    if (Math.abs(circleRadius - this.oldCircleRadius) > threshold) this.oldCircleRadius = circleRadius;
    else circleRadius = this.oldCircleRadius;
    r = normalize(r);
    const at = (k: number): Vec3 => [circleCenter[0] + r[0] * k, circleCenter[1] + r[1] * k, circleCenter[2] + r[2] * k];
    this.addSlashData(at(circleRadius + width * 0.5), at(circleRadius - width * 0.5), color, colorGradation);
  }

  /** whether OnFrameRender_Draw draws anything */
  get drawable(): boolean { return this.showObject && this.hasVisibleVertex && this.vertexNum > 2; }

  /**
   * The strip in draw order (DrawPrimitive_SplitData: from the start index to the end, then from
   * 0): interleaved float32x3 position + 4 colour bytes (r, g, b, a), 16 bytes per vertex.
   */
  stripVertices(out?: ArrayBuffer, byteOffset = 0): ArrayBuffer {
    const buf = out ?? new ArrayBuffer(this.vertexNum * 16);
    const f = new Float32Array(buf, byteOffset, this.vertexNum * 4);
    const u8 = new Uint8Array(buf, byteOffset, this.vertexNum * 16);
    for (let k = 0; k < this.vertexNum; k++) {
      const i = (this.start + k) % this.vertexNum;
      f[k * 4] = this.positions[i * 3]!; f[k * 4 + 1] = this.positions[i * 3 + 1]!; f[k * 4 + 2] = this.positions[i * 3 + 2]!;
      u8.set(this.colors.subarray(i * 4, i * 4 + 4), k * 16 + 12);
    }
    return buf;
  }

  /** the number of vertices with alpha > 0 (tests / logs) */
  visibleVertexCount(): number {
    let n = 0;
    for (let i = 0; i < this.vertexNum; i++) if (this.colors[i * 4 + 3]! > 0) n++;
    return n;
  }
}

/** SLASH_TRACE_TOP_BONE / SLASH_TRACE_BOTTOM_BONE defaults */
export const SLASH_TRACE_TOP_BONE = "TRACE_START0";
export const SLASH_TRACE_BOTTOM_BONE = "TRACE_END0";

/** a state's SLASH_TRACE / SLASH_TRACE%d entry: animation time window and type */
export interface SlashTraceTime { start: number; end: number; type: SlashTraceType }

/** GetSlashTraceColors (ARGB) */
export interface SlashTraceColors { normal: number; tip: number; hyper: number; hyperTip: number }
export const DEFAULT_SLASH_TRACE_COLORS: SlashTraceColors = { normal: 0xcc5555ff, tip: 0xcc5555ff, hyper: 0xccff3333, hyperTip: 0xffff3333 };

export interface WeaponSlashTraceOptions {
  myUnit?: boolean;
  colors?: Partial<SlashTraceColors>;
  /** the class script's SLASH_TRACE_* globals (defaults: 0.4 / 0.5 / 1 / 3) */
  disableTime?: number;
  tipDisableTime?: number;
  drawCount?: number;
  tipDrawCount?: number;
}

/** CX2GameUnit::Weapon's trace pair for one weapon model */
export class WeaponSlashTrace {
  readonly trace: SlashTrace;
  readonly tip: SlashTrace;
  readonly colors: SlashTraceColors;
  /** frames added inside a SLASH_TRACE window (logs) */
  visibleFrames = 0;

  constructor(opt: WeaponSlashTraceOptions = {}) {
    const n = opt.myUnit === false ? 150 : 400;
    this.trace = new SlashTrace(n);
    this.trace.disableTime = opt.disableTime ?? 0.4;
    this.trace.drawCount = opt.drawCount ?? 1;
    this.tip = new SlashTrace(n);
    this.tip.disableTime = opt.tipDisableTime ?? 0.5;
    this.tip.drawCount = opt.tipDrawCount ?? 3;
    this.colors = { ...DEFAULT_SLASH_TRACE_COLORS, ...opt.colors };
  }

  get traces(): SlashTrace[] { return [this.trace, this.tip]; }

  /**
   * Weapon::OnFrameMove's trace part: fade, then add this frame's blade (`up` / `down`: the
   * TRACE_START0 / TRACE_END0 world positions; undefined when the frames are missing).
   */
  frameMove(dt: number, f: {
    up?: Vec3; down?: Vec3; animTime: number; window?: SlashTraceTime; tipWide: number;
    hyper?: boolean; visible?: boolean; lineDir?: Vec3; spinePos?: () => Vec3;
  }): void {
    this.trace.onFrameMove(dt);
    this.tip.onFrameMove(dt);
    if (!f.up || !f.down) return;
    const dirTip = normalize(sub(f.down, f.up));
    const tipDown: Vec3 = [f.up[0] + dirTip[0] * f.tipWide, f.up[1] + dirTip[1] * f.tipWide, f.up[2] + dirTip[2] * f.tipWide];
    const w = f.window;
    const type = w && w.start <= f.animTime && w.end > f.animTime ? w.type : SlashTraceType.STT_NONE;
    if (f.visible === false) return; // GetShowObject / GetAbsoluteInvisibility
    this.addByType(type, f.up, f.down, tipDown, f);
  }

  /** AddSlashTraceByType */
  addByType(type: SlashTraceType, up: Vec3, down: Vec3, tipDown: Vec3, f: { hyper?: boolean; lineDir?: Vec3; spinePos?: () => Vec3 } = {}): void {
    const color = argbColor(f.hyper ? this.colors.hyper : this.colors.normal);
    const tipColor = argbColor(f.hyper ? this.colors.hyperTip : this.colors.tip);
    const none: TraceColor = [0, 0, 0, 0];
    switch (type) {
      case SlashTraceType.STT_NONE:
        this.trace.addSlashData(up, down, none);
        this.tip.addSlashData(up, tipDown, none);
        return;
      case SlashTraceType.STT_CONSTANT_WIDTH:
        this.trace.addSlashDataConstantWidth(up, down, color, normalize(f.lineDir ?? [1, 0, 0]));
        this.visibleFrames++;
        return;
      case SlashTraceType.STT_CIRCULAR:
        this.trace.addSlashDataCircular(f.spinePos?.() ?? up, up, down, color, normalize(f.lineDir ?? [1, 0, 0]), 50, false);
        this.visibleFrames++;
        return;
      default:
        // STT_DEFAULT (and the Ara / custom-texture types, not ported, drawn as the default)
        this.trace.addSlashData(up, down, color);
        this.tip.addSlashData(up, tipDown, tipColor);
        this.visibleFrames++;
    }
  }
}
