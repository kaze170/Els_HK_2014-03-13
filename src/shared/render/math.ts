/**
 * D3DX-convention math: row-major 4x4 matrices with row vectors (v' = v * M), stored as
 * Float32Array(16) with m[row * 4 + col] — the exact memory layout of D3DXMATRIX. Read as
 * column-major (WGSL mat4x4f), the same array is the column-vector form, so it uploads as-is.
 * Quaternions are D3DXQUATERNION order [x, y, z, w].
 */

export type Mat4 = Float32Array;
export type Quat = [number, number, number, number];
export type Vec3 = [number, number, number];

export function identity(out: Mat4 = new Float32Array(16)): Mat4 {
  out.fill(0);
  out[0] = out[5] = out[10] = out[15] = 1;
  return out;
}

/** out = a * b (apply a, then b). `out` may alias neither input. */
export function mul(out: Mat4, a: Mat4, b: Mat4): Mat4 {
  for (let r = 0; r < 4; r++) {
    const a0 = a[r * 4]!, a1 = a[r * 4 + 1]!, a2 = a[r * 4 + 2]!, a3 = a[r * 4 + 3]!;
    for (let c = 0; c < 4; c++) out[r * 4 + c] = a0 * b[c]! + a1 * b[4 + c]! + a2 * b[8 + c]! + a3 * b[12 + c]!;
  }
  return out;
}

/** D3DXMatrixRotationQuaternion. */
export function fromQuat(out: Mat4, q: Quat | Float32Array, o = 0): Mat4 {
  const x = q[o]!, y = q[o + 1]!, z = q[o + 2]!, w = q[o + 3]!;
  out[0] = 1 - 2 * (y * y + z * z); out[1] = 2 * (x * y + z * w); out[2] = 2 * (x * z - y * w); out[3] = 0;
  out[4] = 2 * (x * y - z * w); out[5] = 1 - 2 * (x * x + z * z); out[6] = 2 * (y * z + x * w); out[7] = 0;
  out[8] = 2 * (x * z + y * w); out[9] = 2 * (y * z - x * w); out[10] = 1 - 2 * (x * x + y * y); out[11] = 0;
  out[12] = 0; out[13] = 0; out[14] = 0; out[15] = 1;
  return out;
}

/** S * R * T (D3DXMatrixTransformation without centres / scaling rotation). */
export function compose(out: Mat4, s: ArrayLike<number>, q: ArrayLike<number>, t: ArrayLike<number>): Mat4 {
  fromQuat(out, q as Float32Array);
  for (let c = 0; c < 3; c++) { out[c] *= s[0]!; out[4 + c] *= s[1]!; out[8 + c] *= s[2]!; }
  out[12] = t[0]!; out[13] = t[1]!; out[14] = t[2]!;
  return out;
}

/**
 * D3DXMatrixRotationYawPitchRoll: roll about Z, then pitch about X, then yaw about Y
 * (row vectors: R = Rz(roll) * Rx(pitch) * Ry(yaw)).
 */
export function rotationYawPitchRoll(out: Mat4, yaw: number, pitch: number, roll: number): Mat4 {
  const sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(pitch), cp = Math.cos(pitch), sr = Math.sin(roll), cr = Math.cos(roll);
  out[0] = cr * cy + sr * sp * sy; out[1] = sr * cp; out[2] = sr * sp * cy - cr * sy; out[3] = 0;
  out[4] = cr * sp * sy - sr * cy; out[5] = cr * cp; out[6] = sr * sy + cr * sp * cy; out[7] = 0;
  out[8] = cp * sy; out[9] = -sp; out[10] = cp * cy; out[11] = 0;
  out[12] = 0; out[13] = 0; out[14] = 0; out[15] = 1;
  return out;
}

/** D3DXMatrixDecompose (scale, rotation, translation); rows are the scaled basis vectors. */
export function decompose(m: ArrayLike<number>): { s: Vec3; q: Quat; t: Vec3 } {
  const t: Vec3 = [m[12]!, m[13]!, m[14]!];
  const len = (r: number) => Math.hypot(m[r * 4]!, m[r * 4 + 1]!, m[r * 4 + 2]!);
  const s: Vec3 = [len(0), len(1), len(2)];
  const r = new Float32Array(16);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i * 4 + j] = s[i] ? m[i * 4 + j]! / s[i]! : 0;
  // mirrored basis: flip one axis so the rotation is proper
  const det = r[0]! * (r[5]! * r[10]! - r[6]! * r[9]!) - r[1]! * (r[4]! * r[10]! - r[6]! * r[8]!) + r[2]! * (r[4]! * r[9]! - r[5]! * r[8]!);
  if (det < 0) { s[0] = -s[0]; for (let j = 0; j < 3; j++) r[j] = -r[j]!; }
  return { s, q: quatFromRotation(r), t };
}

/** D3DXQuaternionRotationMatrix (inverse of fromQuat). */
export function quatFromRotation(m: ArrayLike<number>): Quat {
  const m00 = m[0]!, m11 = m[5]!, m22 = m[10]!;
  const tr = m00 + m11 + m22;
  let x: number, y: number, z: number, w: number;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    w = s / 4; x = (m[6]! - m[9]!) / s; y = (m[8]! - m[2]!) / s; z = (m[1]! - m[4]!) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    x = s / 4; w = (m[6]! - m[9]!) / s; y = (m[1]! + m[4]!) / s; z = (m[2]! + m[8]!) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    y = s / 4; w = (m[8]! - m[2]!) / s; x = (m[1]! + m[4]!) / s; z = (m[6]! + m[9]!) / s;
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    z = s / 4; w = (m[1]! - m[4]!) / s; x = (m[2]! + m[8]!) / s; y = (m[6]! + m[9]!) / s;
  }
  return [x, y, z, w];
}

/** D3DXQuaternionSlerp (shortest path). Writes 4 floats at out[o]. */
export function slerp(out: Float32Array | number[], o: number, a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number, t: number): void {
  let bx = b[bo]!, by = b[bo + 1]!, bz = b[bo + 2]!, bw = b[bo + 3]!;
  const ax = a[ao]!, ay = a[ao + 1]!, az = a[ao + 2]!, aw = a[ao + 3]!;
  let cos = ax * bx + ay * by + az * bz + aw * bw;
  if (cos < 0) { cos = -cos; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  let k0: number, k1: number;
  if (1 - cos > 1e-6) {
    const om = Math.acos(cos), sin = Math.sin(om);
    k0 = Math.sin((1 - t) * om) / sin; k1 = Math.sin(t * om) / sin;
  } else { k0 = 1 - t; k1 = t; }
  out[o] = k0 * ax + k1 * bx; out[o + 1] = k0 * ay + k1 * by; out[o + 2] = k0 * az + k1 * bz; out[o + 3] = k0 * aw + k1 * bw;
}

export function invert(out: Mat4, m: Mat4): Mat4 {
  const a = m;
  const b00 = a[0]! * a[5]! - a[1]! * a[4]!, b01 = a[0]! * a[6]! - a[2]! * a[4]!, b02 = a[0]! * a[7]! - a[3]! * a[4]!;
  const b03 = a[1]! * a[6]! - a[2]! * a[5]!, b04 = a[1]! * a[7]! - a[3]! * a[5]!, b05 = a[2]! * a[7]! - a[3]! * a[6]!;
  const b06 = a[8]! * a[13]! - a[9]! * a[12]!, b07 = a[8]! * a[14]! - a[10]! * a[12]!, b08 = a[8]! * a[15]! - a[11]! * a[12]!;
  const b09 = a[9]! * a[14]! - a[10]! * a[13]!, b10 = a[9]! * a[15]! - a[11]! * a[13]!, b11 = a[10]! * a[15]! - a[11]! * a[14]!;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return identity(out);
  det = 1 / det;
  out[0] = (a[5]! * b11 - a[6]! * b10 + a[7]! * b09) * det;
  out[1] = (a[2]! * b10 - a[1]! * b11 - a[3]! * b09) * det;
  out[2] = (a[13]! * b05 - a[14]! * b04 + a[15]! * b03) * det;
  out[3] = (a[10]! * b04 - a[9]! * b05 - a[11]! * b03) * det;
  out[4] = (a[6]! * b08 - a[4]! * b11 - a[7]! * b07) * det;
  out[5] = (a[0]! * b11 - a[2]! * b08 + a[3]! * b07) * det;
  out[6] = (a[14]! * b02 - a[12]! * b05 - a[15]! * b01) * det;
  out[7] = (a[8]! * b05 - a[10]! * b02 + a[11]! * b01) * det;
  out[8] = (a[4]! * b10 - a[5]! * b08 + a[7]! * b06) * det;
  out[9] = (a[1]! * b08 - a[0]! * b10 - a[3]! * b06) * det;
  out[10] = (a[12]! * b04 - a[13]! * b02 + a[15]! * b00) * det;
  out[11] = (a[9]! * b02 - a[8]! * b04 - a[11]! * b00) * det;
  out[12] = (a[5]! * b07 - a[4]! * b09 - a[6]! * b06) * det;
  out[13] = (a[0]! * b09 - a[1]! * b07 + a[2]! * b06) * det;
  out[14] = (a[13]! * b01 - a[12]! * b03 - a[14]! * b00) * det;
  out[15] = (a[8]! * b03 - a[9]! * b01 + a[10]! * b00) * det;
  return out;
}

/** D3DXMatrixLookAtLH. */
export function lookAtLH(out: Mat4, eye: Vec3, at: Vec3, up: Vec3): Mat4 {
  const z = norm([at[0] - eye[0], at[1] - eye[1], at[2] - eye[2]]);
  const x = norm(cross(up, z));
  const y = cross(z, x);
  out.set([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
  return out;
}

/** D3DXMatrixPerspectiveFovLH (depth 0..1, which is also WebGPU's clip range). */
export function perspectiveFovLH(out: Mat4, fovy: number, aspect: number, zn: number, zf: number): Mat4 {
  const ys = 1 / Math.tan(fovy / 2), xs = ys / aspect;
  out.fill(0);
  out[0] = xs; out[5] = ys; out[10] = zf / (zf - zn); out[11] = 1; out[14] = (-zn * zf) / (zf - zn);
  return out;
}

export function transformPoint(m: ArrayLike<number>, x: number, y: number, z: number): [number, number, number, number] {
  return [
    x * m[0]! + y * m[4]! + z * m[8]! + m[12]!,
    x * m[1]! + y * m[5]! + z * m[9]! + m[13]!,
    x * m[2]! + y * m[6]! + z * m[10]! + m[14]!,
    x * m[3]! + y * m[7]! + z * m[11]! + m[15]!,
  ];
}

export function cross(a: Vec3, b: Vec3): Vec3 { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
export function dot(a: Vec3, b: Vec3): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
export function norm(a: Vec3): Vec3 { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
