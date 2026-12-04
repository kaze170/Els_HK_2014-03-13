/**
 * CKTDGLineMap's spatial queries (the HK build: X2OPTIMIZE_LINEMAP_LINEGROUP,
 * X2OPTIMIZE_LINEMAP_OPTIMIZE_AND_BUG_FIX, X2OPTIMIZE_KTDGLINEMAP_BUFFER_OVERRUN_BUG_FIX,
 * MONSTER_ROAD, UNIT_ROAD, FIX_LINE_TYPE_WALL), ported over linemap.ts's data:
 *
 *  - MakeLine's derived fields (min/max box, length) and ReBuildLineGroup's line groups
 *    (chains of enabled lines linked both ways through nextLine / beforeLine);
 *  - GetLandPosition, CanDown, CanPassUp, CrossedWall, IsOnLine (GetNearestWithBound),
 *    IsOnLineConnect, GetNearestLine (GetLengthToLine), VerifyLine;
 *  - KTDXCollision::LineToLine (closest points of two segments; "hit" when the Manhattan
 *    distance between them is below the radius).
 *
 * The client's quirks are kept on purpose (they decide where units land):
 *  - CanDown's "no touch" fallback compares a squared distance against the plain radius and
 *    only follows links > 0;
 *  - IsOnLineConnect checks the *current* line's type when accepting a neighbour;
 *  - GetLengthToLine verifies the line as a non-monster, so for monsters an enabled
 *    LT_MONSTER_ROAD line measures -1 and wins GetNearestLine.
 */
import { LineType, type LineData, type LineMap, type Vec3 } from "./linemap.ts";

/** LINE_RADIUS */
export const LINE_RADIUS = 30;

type V = Vec3 | readonly [number, number, number];

function dist(a: V, b: V): number { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
function distSq(a: V, b: V): number { const x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2]; return x * x + y * y + z * z; }
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const out01 = (v: number) => v < 0 || v > 1;

/** KTDXCollision::FindNearestPointOnLineSegment: point on A1 + p·L nearest to B. */
function nearestOnSegment(A1: V, L: V, B: V, infinite: boolean, eps: number): { p: Vec3; t: number | undefined } {
  const D = L[0] * L[0] + L[1] * L[1] + L[2] * L[2];
  if (D < eps) return { p: [A1[0], A1[1], A1[2]], t: undefined };
  let t = (L[0] * (B[0] - A1[0]) + L[1] * (B[1] - A1[1]) + L[2] * (B[2] - A1[2])) / D;
  if (!infinite) t = clamp01(t);
  return { p: [A1[0] + t * L[0], A1[1] + t * L[1], A1[2] + t * L[2]], t };
}

/**
 * KTDXCollision::LineToLine(L1Start, L1End, L2Start, L2End, radius, pointL1, pointL2)
 * (finite segments). Returns the closest points and whether |Δx|+|Δy|+|Δz| < radius.
 */
export function lineToLine(A1: V, A2: V, B1: V, B2: V, eps: number): { hit: boolean; a: Vec3; b: Vec3 } {
  const epsSq = eps * eps;
  const La: Vec3 = [A2[0] - A1[0], A2[1] - A1[1], A2[2] - A1[2]];
  const Lb: Vec3 = [B2[0] - B1[0], B2[1] - B1[1], B2[2] - B1[2]];
  const L11 = La[0] * La[0] + La[1] * La[1] + La[2] * La[2];
  const L22 = Lb[0] * Lb[0] + Lb[1] * Lb[1] + Lb[2] * Lb[2];
  let a: Vec3, b: Vec3;
  // (the helpers' "epsilon_squared" parameter receives the plain epsilon)
  if (L11 < epsSq) {
    a = [A1[0], A1[1], A1[2]];
    b = nearestOnSegment(B1, Lb, A1, false, eps).p;
  } else if (L22 < epsSq) {
    b = [B1[0], B1[1], B1[2]];
    a = nearestOnSegment(A1, La, B1, false, eps).p;
  } else {
    const AB: Vec3 = [B1[0] - A1[0], B1[1] - A1[1], B1[2] - A1[2]];
    const L12 = -(La[0] * Lb[0]) - La[1] * Lb[1] - La[2] * Lb[2];
    const det = L11 * L22 - L12 * L12;
    if (Math.abs(det) < eps) {
      // FindNearestPointOfParallelLineSegments
      const r0 = nearestOnSegment(A1, La, B1, true, eps);
      const r1 = nearestOnSegment(A1, La, B2, true, eps);
      const s0 = r0.t ?? 0, s1 = r1.t ?? 0;
      if (s0 < 0 && s1 < 0) {
        a = [A1[0], A1[1], A1[2]];
        b = s0 < s1 ? [B2[0], B2[1], B2[2]] : [B1[0], B1[1], B1[2]];
      } else if (s0 > 1 && s1 > 1) {
        a = [A2[0], A2[1], A2[2]];
        b = s0 < s1 ? [B1[0], B1[1], B1[2]] : [B2[0], B2[1], B2[2]];
      } else {
        const t = 0.5 * (clamp01(s0) + clamp01(s1));
        a = [A1[0] + t * La[0], A1[1] + t * La[1], A1[2] + t * La[2]];
        b = nearestOnSegment(B1, Lb, a, true, eps).p;
      }
    } else {
      const ra = La[0] * AB[0] + La[1] * AB[1] + La[2] * AB[2];
      const rb = -Lb[0] * AB[0] - Lb[1] * AB[1] - Lb[2] * AB[2];
      let t = (L11 * rb - ra * L12) / det;
      let s = (ra - L12 * t) / L11;
      a = [A1[0] + s * La[0], A1[1] + s * La[1], A1[2] + s * La[2]];
      b = [B1[0] + t * Lb[0], B1[1] + t * Lb[1], B1[2] + t * Lb[2]];
      if (out01(s) || out01(t)) {
        // AdjustNearestPoints
        if (out01(s) && out01(t)) {
          s = clamp01(s);
          a = [A1[0] + s * La[0], A1[1] + s * La[1], A1[2] + s * La[2]];
          const rB = nearestOnSegment(B1, Lb, a, true, eps);
          b = rB.p;
          if (rB.t !== undefined) t = rB.t;
          if (out01(t)) {
            t = clamp01(t);
            b = [B1[0] + t * Lb[0], B1[1] + t * Lb[1], B1[2] + t * Lb[2]];
            a = nearestOnSegment(A1, La, b, false, eps).p;
            b = nearestOnSegment(B1, Lb, a, false, eps).p;
          }
        } else if (out01(s)) {
          s = clamp01(s);
          a = [A1[0] + s * La[0], A1[1] + s * La[1], A1[2] + s * La[2]];
          b = nearestOnSegment(B1, Lb, a, false, eps).p;
        } else {
          t = clamp01(t);
          b = [B1[0] + t * Lb[0], B1[1] + t * Lb[1], B1[2] + t * Lb[2]];
          a = nearestOnSegment(A1, La, b, false, eps).p;
        }
      }
    }
  }
  const hit = Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]) + Math.abs(b[2] - a[2]) < eps;
  return { hit, a, b };
}

/** The coarse "outside on x AND y AND z" rejection the queries share. */
function outsideXYZ(p: V, s: V, e: V): boolean {
  return ((p[0] < s[0] && p[0] < e[0]) || (p[0] > s[0] && p[0] > e[0]))
    && ((p[1] < s[1] && p[1] < e[1]) || (p[1] > s[1] && p[1] > e[1]))
    && ((p[2] < s[2] && p[2] < e[2]) || (p[2] > s[2] && p[2] > e[2]));
}

const isMonsterBlocked = (t: number) => t === LineType.UNIT_ROAD || t === LineType.JUMP_UP_ABS || t === LineType.JUMP_UP_REL;

export interface LineExtra { min: Vec3; max: Vec3; length: number; group: number }

export class LineQuery {
  readonly lines: LineData[];
  readonly extra: LineExtra[];
  constructor(readonly map: LineMap) {
    this.lines = map.lines;
    this.extra = map.lines.map((l) => ({
      min: [Math.min(l.startPos[0], l.endPos[0]), Math.min(l.startPos[1], l.endPos[1]), Math.min(l.startPos[2], l.endPos[2])],
      max: [Math.max(l.startPos[0], l.endPos[0]), Math.max(l.startPos[1], l.endPos[1]), Math.max(l.startPos[2], l.endPos[2])],
      length: dist(l.startPos, l.endPos),
      group: -1,
    }));
    this.rebuildGroups();
  }

  line(i: number): LineData | undefined { return i >= 0 && i < this.lines.length ? this.lines[i] : undefined; }

  /** ReBuildLineGroup: group id = (start line, end line) of the chain; encoded as start*65536+end, -1 = none. */
  rebuildGroups(): void {
    const n = this.lines.length;
    const done = new Array<boolean>(n).fill(false);
    for (const e of this.extra) e.group = -1;
    for (let i = 0; i < n; i++) {
      const ld = this.lines[i];
      if (!ld.enable || done[i]) continue;
      const members = [i];
      let start = i, end = i;
      let tmp = ld, ti = i;
      for (;;) {
        const nx = tmp.nextLine;
        if (nx < 0 || nx >= n || done[nx]) break;
        const nd = this.lines[nx];
        if (!nd.enable) break;
        tmp = nd;
        if (tmp.beforeLine !== ti) break;
        done[nx] = true; end = nx; members.push(nx); ti = nx;
      }
      tmp = ld; ti = i;
      for (;;) {
        const bf = tmp.beforeLine;
        if (bf < 0 || bf >= n || done[bf]) break;
        const bd = this.lines[bf];
        if (!bd.enable) break;
        tmp = bd;
        if (tmp.nextLine !== ti) break;
        done[bf] = true; start = bf; members.push(bf); ti = bf;
      }
      const id = start * 65536 + end;
      for (const m of members) this.extra[m].group = id;
    }
  }

  /** GetLineGroupIncludesLineData(index) (-1: invalid line / no group) */
  groupOf(i: number): number { return i >= 0 && i < this.extra.length ? this.extra[i].group : -1; }

  /** VerifyLine */
  verifyLine(i: number, isMonster = false): boolean {
    const ld = this.line(i);
    if (!ld || !ld.enable) return false;
    if (!isMonster && ld.lineType === LineType.MONSTER_ROAD) return false;
    if (isMonster && isMonsterBlocked(ld.lineType)) return false;
    return ld.lineType !== LineType.WALL;
  }

  /** GetLengthToLine (endpoint-clamped; -1 when VerifyLine(i) fails) */
  lengthToLine(pos: V, i: number): { len: number; pos: Vec3 } {
    const ld = this.lines[i];
    if (!this.verifyLine(i)) return { len: -1, pos: [pos[0], pos[1], pos[2]] };
    const len = dist(ld.startPos, ld.endPos);
    const d = [ld.endPos[0] - ld.startPos[0], ld.endPos[1] - ld.startPos[1], ld.endPos[2] - ld.startPos[2]];
    const dl = Math.hypot(d[0], d[1], d[2]) || 1;
    const dir = [d[0] / dl, d[1] / dl, d[2] / dl];
    const proj = dir[0] * (pos[0] - ld.startPos[0]) + dir[1] * (pos[1] - ld.startPos[1]) + dir[2] * (pos[2] - ld.startPos[2]);
    let p: Vec3;
    if (proj <= 0) p = [...ld.startPos] as Vec3;
    else if (proj >= len) p = [...ld.endPos] as Vec3;
    else p = [dir[0] * proj + ld.startPos[0], dir[1] * proj + ld.startPos[1], dir[2] * proj + ld.startPos[2]];
    return { len: dist(pos, p), pos: p };
  }

  /** GetNearestLine (<= keeps the last tie) */
  nearestLine(pos: V, isMonster = false): { line: number; pos: Vec3 | undefined } {
    let line = -1, best = 9999999;
    let bp: Vec3 | undefined;
    for (let i = 0; i < this.lines.length; i++) {
      if (!this.verifyLine(i, isMonster)) continue;
      const r = this.lengthToLine(pos, i);
      if (r.len <= best) { line = i; best = r.len; bp = r.pos; }
    }
    return { line, pos: bp };
  }

  /** GetNearest(pos, out, lineIndex): projection onto one line within [0, length), else 999999. */
  nearestOnLine(pos: V, i: number): { len: number; pos: Vec3 | undefined } {
    const ld = this.lines[i];
    const dir = ld.dirVector;
    const proj = dir[0] * (pos[0] - ld.startPos[0]) + dir[1] * (pos[1] - ld.startPos[1]) + dir[2] * (pos[2] - ld.startPos[2]);
    if (proj >= 0 && proj < this.extra[i].length) {
      const p: Vec3 = [proj * dir[0] + ld.startPos[0], proj * dir[1] + ld.startPos[1], proj * dir[2] + ld.startPos[2]];
      return { len: dist(p, pos), pos: p };
    }
    return { len: 999999, pos: undefined };
  }

  /** GetNearestWithBound (search starts at *lineIndex and wraps) */
  nearestWithBound(pos: V, radius: number, lineIndex: number, isMonster = false): { line: number; pos: Vec3 } | undefined {
    const n = this.lines.length;
    let bound = radius, found: { line: number; pos: Vec3 } | undefined;
    const off = lineIndex >= 0 && lineIndex < n ? lineIndex : 0;
    for (let base = 0; base < n; base++) {
      let i = base + off;
      if (i >= n) i -= n;
      const ld = this.lines[i];
      if (!ld.enable) continue;
      if (!isMonster && ld.lineType === LineType.MONSTER_ROAD) continue;
      if (isMonster && isMonsterBlocked(ld.lineType)) continue;
      if (ld.lineType === LineType.WALL) continue;
      const { min, max, length } = this.extra[i];
      if ((pos[0] < min[0] || pos[0] > max[0]) && (pos[1] < min[1] || pos[1] > max[1]) && (pos[2] < min[2] || pos[2] > max[2])) continue;
      if (pos[0] + bound <= min[0] || max[0] + bound <= pos[0]) continue;
      if (pos[1] + bound <= min[1] || max[1] + bound <= pos[1]) continue;
      if (pos[2] + bound <= min[2] || max[2] + bound <= pos[2]) continue;
      const dir = ld.dirVector;
      const proj = dir[0] * (pos[0] - ld.startPos[0]) + dir[1] * (pos[1] - ld.startPos[1]) + dir[2] * (pos[2] - ld.startPos[2]);
      if (proj >= 0 && proj < length) {
        const p: Vec3 = [proj * dir[0] + ld.startPos[0], proj * dir[1] + ld.startPos[1], proj * dir[2] + ld.startPos[2]];
        const d = dist(p, pos);
        if (d < bound) { bound = d; found = { line: i, pos: p }; }
        if (d === 0) break;
      }
    }
    return found;
  }

  /** IsOnLine */
  isOnLine(pos: V, radius: number, lineIndex: number, isMonster = false): { line: number; pos: Vec3 } | undefined {
    return this.nearestWithBound(pos, radius, lineIndex, isMonster);
  }

  /** IsOnLineConnect: on the current line (< radius), else step onto the nearer end's enabled neighbour. */
  isOnLineConnect(pos: V, lineIndex: number, radius: number, isMonster = false): { line: number; pos: Vec3 } | undefined {
    const ld = this.line(lineIndex);
    if (!ld) return undefined;
    if (!isMonster && ld.lineType === LineType.MONSTER_ROAD) return undefined;
    if (isMonster && isMonsterBlocked(ld.lineType)) return undefined;
    if (ld.lineType === LineType.WALL) return undefined;
    const r = this.nearestOnLine(pos, lineIndex);
    if (r.len < radius) return { line: lineIndex, pos: r.pos! };
    const n = this.lines.length;
    const toStart = dist(pos, ld.startPos), toEnd = dist(pos, ld.endPos);
    const nb = toStart < toEnd ? ld.beforeLine : ld.nextLine;
    if (nb < 0 || nb >= n || !this.lines[nb].enable) return undefined;
    if (!isMonster && this.lines[nb].lineType === LineType.MONSTER_ROAD) return undefined;
    // (the client re-checks the current line's type here, not the neighbour's)
    if (isMonster && isMonsterBlocked(ld.lineType)) return undefined;
    if (ld.lineType === LineType.WALL) return undefined;
    const p = toStart < toEnd ? this.lines[nb].endPos : this.lines[nb].startPos;
    return { line: nb, pos: [p[0], p[1], p[2]] };
  }

  /**
   * GetLandPosition: the highest line point under pos (vertical segment pos -> y=0, radius r);
   * if none, the nearer endpoint of lineIndex; if that is invalid too, the line whose endpoint
   * is nearest (returning (0,-1,0)).
   */
  landPosition(pos: V, radius: number, lineIndex = -1): { pos: Vec3; line: number } {
    let ret: Vec3 = [0, -1, 0];
    let line = -1;
    const zero: Vec3 = [pos[0], 0, pos[2]];
    for (let i = 0; i < this.lines.length; i++) {
      const ld = this.lines[i];
      if (!ld.enable || ld.lineType === LineType.WALL) continue;
      if (pos[1] + radius < ld.startPos[1] && pos[1] + radius < ld.endPos[1]) continue;
      if (outsideXYZ(pos, ld.startPos, ld.endPos)) continue;
      const r = lineToLine(pos, zero, ld.startPos, ld.endPos, radius);
      if (r.hit && r.b[1] > ret[1]) { line = i; ret = r.b; }
    }
    if (line === -1) {
      line = lineIndex;
      const ld = this.line(line);
      if (ld) ret = dist(pos, ld.startPos) > dist(pos, ld.endPos) ? [...ld.endPos] as Vec3 : [...ld.startPos] as Vec3;
    }
    if (line === -1) {
      let near = 999999;
      for (let i = 0; i < this.lines.length; i++) {
        const ld = this.lines[i];
        if (!ld.enable) continue;
        const ds = dist(pos, ld.startPos), de = dist(pos, ld.endPos);
        if (ds < near) { near = ds; line = i; }
        if (de < near) { near = de; line = i; }
      }
    }
    return { pos: ret, line };
  }

  /**
   * CanDown(pos, r, &outPos, &lineIndex, bDownRadius, bIsMonster, bOnLine): is there a line under
   * pos? outPos / line are updated only on a touch (returned unchanged otherwise).
   */
  canDown(posIn: V, radius: number, outPos: Vec3, lineIndex: number | undefined, downRadius: boolean, isMonster: boolean, onLine = true): { ok: boolean; pos: Vec3; line: number | undefined } {
    const pos: Vec3 = [posIn[0], posIn[1], posIn[2]];
    if (downRadius) pos[1] -= radius + 1;
    if (onLine && lineIndex !== undefined) {
      const ld = this.lines[lineIndex];
      if (ld && !ld.canDown) return { ok: false, pos: outPos, line: lineIndex };
    }
    const zero: Vec3 = [pos[0], 0, pos[2]];
    let ret: Vec3 = [0, -1, 0];
    let line = -1, touch = false;
    const L = this.lines;
    for (let i = 0; i < L.length; i++) {
      const ld = L[i];
      if (!ld.enable) continue;
      if (ld.lineType === LineType.MONSTER_ROAD && !isMonster) continue;
      if (isMonsterBlocked(ld.lineType) && isMonster) continue;
      if (ld.lineType === LineType.WALL) continue;
      const s = ld.startPos, e = ld.endPos;
      if (pos[1] < s[1] && pos[1] < e[1]) continue;
      if (outsideXYZ(pos, s, e)) continue;
      const r = lineToLine(pos, zero, s, e, radius);
      if (!r.hit) continue;
      const p2 = r.b;
      if (p2[1] >= ret[1]) {
        if (distSq(p2, s) < 0.0001) {
          if (ld.beforeLine > -1 && L[ld.beforeLine].enable) {
            line = ld.beforeLine;
            ret = lineToLine(pos, zero, L[line].startPos, L[line].endPos, radius).b;
          } else if (!touch) { ret = p2; line = i; }
        } else if (distSq(p2, e) < 0.0001) {
          if (ld.nextLine > -1 && L[ld.nextLine].enable) {
            line = ld.nextLine;
            ret = lineToLine(pos, zero, L[line].startPos, L[line].endPos, radius).b;
          } else if (!touch) { ret = p2; line = i; }
        } else { ret = p2; line = i; }
      } else {
        if (line < 0 || line >= L.length) return { ok: false, pos: outPos, line: lineIndex };
        const pl = L[line];
        if (distSq(pl.startPos, ret) < 0.0001) {
          if (pl.beforeLine === -1) { line = i; ret = p2; }
          else if (pl.beforeLine > -1) {
            const b = L[pl.beforeLine];
            if (b && b.enable) { line = pl.beforeLine; ret = [...pl.endPos] as Vec3; }
            else { line = i; ret = p2; }
          }
        } else if (distSq(pl.endPos, ret) < 0.0001) {
          if (pl.nextLine === -1) { line = i; ret = p2; }
          else if (pl.nextLine > -1) {
            const nx = L[pl.nextLine];
            if (nx && nx.enable) { line = pl.nextLine; ret = [...pl.startPos] as Vec3; }
            else { line = i; ret = p2; }
          }
        }
      }
      touch = true;
    }
    if (!touch && lineIndex !== undefined && L[lineIndex]) {
      const ld = L[lineIndex];
      const d1 = distSq(ld.startPos, pos), d2 = distSq(ld.endPos, pos);
      if (d1 < d2) {
        if (ld.beforeLine > 0 && d1 < radius) { ret = [...ld.startPos] as Vec3; line = ld.beforeLine; touch = true; }
      } else if (ld.nextLine > 0 && d2 < radius) { ret = [...ld.endPos] as Vec3; line = ld.nextLine; touch = true; }
    }
    let resPos = outPos, resLine = lineIndex;
    if (touch) { resPos = ret; resLine = line; }
    if (pos[1] < 0) return { ok: false, pos: resPos, line: resLine };
    return { ok: touch, pos: resPos, line: resLine };
  }

  /** CanPassUp: false when a non-passable line lies within 50 above pos. */
  canPassUp(pos: V): boolean {
    const top: Vec3 = [pos[0], pos[1] + 50, pos[2]];
    let found = false;
    let ret: Vec3 = [0, -1, 0];
    for (const ld of this.lines) {
      if (!ld.enable || ld.canPass) continue;
      if (outsideXYZ(pos, ld.startPos, ld.endPos)) continue;
      const r = lineToLine(top, pos, ld.startPos, ld.endPos, 50);
      if (r.hit && r.b[1] > pos[1]) {
        if (!found) { ret = r.b; found = true; } else if (r.b[1] < ret[1]) ret = r.b;
      }
    }
    return !(found && distSq(pos, ret) < 2500);
  }

  /** CrossedWall: does old -> new cross an enabled wall line? */
  crossedWall(oldPos: V, newPos: V): boolean {
    for (const wi of this.map.walls) {
      const w = this.lines[wi];
      if (w && w.enable && lineToLine(oldPos, newPos, w.startPos, w.endPos, 1).hit) return true;
    }
    return false;
  }
}
