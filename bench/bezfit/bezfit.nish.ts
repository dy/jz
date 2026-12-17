// bezfit.nish.ts: nish port of bezfit.js (same strokes, fit, passes and checksum):
// Schneider least-squares cubic Bezier fit per point run, one Newton-Raphson
// reparameterization, a second fit. The JS `rnd` closure is a class `Rng` here.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const RUNS: i32 = 256 // digitized strokes
const K: i32 = 48 // points per stroke
const N_ITERS: i32 = 6
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// XorShift32 over a u32 state: the `rnd` closure of the JS.
class Rng {
  s: u32
  constructor(seed: u32) {
    this.s = seed
  }
  next(): u32 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return s
  }
}

// deterministic wobbly strokes: cubic polynomial paths + small xorshift jitter
const buildRuns = (pts: f64[]): void => {
  const rng = new Rng(0x9b3f017)
  for (let r = 0; r < RUNS; r++) {
    const ax = toF64(rng.next() % 1000) * 0.1
    const ay = toF64(rng.next() % 1000) * 0.1
    const bx = toF64(toI32(rng.next() % 2000) - 1000) * 0.05
    const by = toF64(toI32(rng.next() % 2000) - 1000) * 0.05
    const cx = toF64(toI32(rng.next() % 2000) - 1000) * 0.003
    const cy = toF64(toI32(rng.next() % 2000) - 1000) * 0.003
    for (let i = 0; i < K; i++) {
      const t = toF64(i) / toF64(K - 1)
      const j = toF64(toI32(rng.next() % 100) - 50) * 0.002
      const p = (r * K + i) * 2
      pts[p] = ax + bx * t * 10.0 + cx * t * t * 100.0 + j
      pts[p + 1] = ay + by * t * 10.0 + cy * t * t * t * 100.0 - j
    }
  }
}

// Bernstein basis
const b0 = (t: f64): f64 => {
  const u = 1.0 - t
  return u * u * u
}
const b1 = (t: f64): f64 => {
  const u = 1.0 - t
  return 3.0 * t * u * u
}
const b2 = (t: f64): f64 => {
  const u = 1.0 - t
  return 3.0 * t * t * u
}
const b3 = (t: f64): f64 => t * t * t

// fit one run [o, o+K) given parameter values u[]; writes 8 control values into ctrl at co
const fitOnce = (pts: f64[], o: i32, u: f64[], ctrl: f64[], co: i32): void => {
  const first = o * 2
  const last = (o + K - 1) * 2
  const x0 = pts[first]
  const y0 = pts[first + 1]
  const x3 = pts[last]
  const y3 = pts[last + 1]
  // end tangents from first/last chords, normalized
  const second = (o + 1) * 2
  let t1x = pts[second] - x0
  let t1y = pts[second + 1] - y0
  let l = Math.sqrt(t1x * t1x + t1y * t1y)
  if (l < 1e-12) {
    l = 1.0
  }
  t1x /= l
  t1y /= l
  const penult = (o + K - 2) * 2
  let t2x = pts[penult] - x3
  let t2y = pts[penult + 1] - y3
  l = Math.sqrt(t2x * t2x + t2y * t2y)
  if (l < 1e-12) {
    l = 1.0
  }
  t2x /= l
  t2y /= l
  // normal equations for alpha1, alpha2 (Schneider): A_i = tangent . basis
  let c00: f64 = 0.0
  let c01: f64 = 0.0
  let c11: f64 = 0.0
  let xr1: f64 = 0.0
  let xr2: f64 = 0.0
  for (let i = 0; i < K; i++) {
    const t = u[i]
    const a1x = t1x * b1(t)
    const a1y = t1y * b1(t)
    const a2x = t2x * b2(t)
    const a2y = t2y * b2(t)
    const p = (o + i) * 2
    const sx = pts[p] - (x0 * (b0(t) + b1(t)) + x3 * (b2(t) + b3(t)))
    const sy = pts[p + 1] - (y0 * (b0(t) + b1(t)) + y3 * (b2(t) + b3(t)))
    c00 += a1x * a1x + a1y * a1y
    c01 += a1x * a2x + a1y * a2y
    c11 += a2x * a2x + a2y * a2y
    xr1 += a1x * sx + a1y * sy
    xr2 += a2x * sx + a2y * sy
  }
  let det = c00 * c11 - c01 * c01
  if (det < 1e-12 && det > -1e-12) {
    det = 1e-12
  }
  const alpha1 = (xr1 * c11 - xr2 * c01) / det
  const alpha2 = (xr2 * c00 - xr1 * c01) / det
  ctrl[co] = x0
  ctrl[co + 1] = y0
  ctrl[co + 2] = x0 + t1x * alpha1
  ctrl[co + 3] = y0 + t1y * alpha1
  ctrl[co + 4] = x3 + t2x * alpha2
  ctrl[co + 5] = y3 + t2y * alpha2
  ctrl[co + 6] = x3
  ctrl[co + 7] = y3
}

// one Newton-Raphson step per point: move u_i toward the curve's closest approach
const reparam = (pts: f64[], o: i32, u: f64[], ctrl: f64[], co: i32): void => {
  const p0x = ctrl[co]
  const p0y = ctrl[co + 1]
  const p1x = ctrl[co + 2]
  const p1y = ctrl[co + 3]
  const p2x = ctrl[co + 4]
  const p2y = ctrl[co + 5]
  const p3x = ctrl[co + 6]
  const p3y = ctrl[co + 7]
  for (let i = 1; i < K - 1; i++) {
    const t = u[i]
    const qx = p0x * b0(t) + p1x * b1(t) + p2x * b2(t) + p3x * b3(t)
    const qy = p0y * b0(t) + p1y * b1(t) + p2y * b2(t) + p3y * b3(t)
    const un = 1.0 - t
    const d1x = 3.0 * (un * un * (p1x - p0x) + 2.0 * un * t * (p2x - p1x) + t * t * (p3x - p2x))
    const d1y = 3.0 * (un * un * (p1y - p0y) + 2.0 * un * t * (p2y - p1y) + t * t * (p3y - p2y))
    const d2x = 6.0 * (un * (p2x - 2.0 * p1x + p0x) + t * (p3x - 2.0 * p2x + p1x))
    const d2y = 6.0 * (un * (p2y - 2.0 * p1y + p0y) + t * (p3y - 2.0 * p2y + p1y))
    const p = (o + i) * 2
    const dx = qx - pts[p]
    const dy = qy - pts[p + 1]
    const num = dx * d1x + dy * d1y
    const den = d1x * d1x + d1y * d1y + dx * d2x + dy * d2y
    if (den > 1e-12 || den < -1e-12) {
      let nu = t - num / den
      if (nu < 0.0) {
        nu = 0.0
      }
      if (nu > 1.0) {
        nu = 1.0
      }
      u[i] = nu
    }
  }
}

const runKernel = (pts: f64[], u: f64[], ctrl: f64[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    for (let r = 0; r < RUNS; r++) {
      const o = r * K
      // chord-length parameterization
      u[0] = 0.0
      for (let i = 1; i < K; i++) {
        const p = (o + i) * 2
        const q = (o + i - 1) * 2
        const dx = pts[p] - pts[q]
        const dy = pts[p + 1] - pts[q + 1]
        u[i] = u[i - 1] + Math.sqrt(dx * dx + dy * dy)
      }
      const inv = 1.0 / u[K - 1]
      for (let i = 1; i < K; i++) {
        u[i] *= inv
      }
      const co = r * 8
      fitOnce(pts, o, u, ctrl, co)
      reparam(pts, o, u, ctrl, co)
      fitOnce(pts, o, u, ctrl, co)
    }
  }
}

export const main = (): i32 => {
  const pts = new Array<f64>(RUNS * K * 2)
  const u = new Array<f64>(K)
  const ctrl = new Array<f64>(RUNS * 8)
  buildRuns(pts)

  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(pts, u, ctrl)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(pts, u, ctrl)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(ctrl), toI64(RUNS) * toI64(K) * toI64(N_ITERS), 3, N_RUNS)
  return 0
}
