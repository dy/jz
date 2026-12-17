// nbody.nish.ts: nish port of nbody.js (same bodies, steps, force law and
// checksum): direct-summation softened gravity over struct-of-arrays, kick then
// drift. The JS closure `r` over the XorShift32 state is a class with a u32
// state; the closures `init` and `runAll` are written out at their calls.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1024 // bodies
const STEPS: i32 = 8 // integration steps per run
const DT: f64 = 0.01
const EPS2: f64 = 0.05 // softening², avoids the i==j singularity (self-force = 0)
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// XorShift32 in [-1, 1).
class Rng {
  s: u32 = 0x1234abcd

  next(): f64 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return (toF64(s) / 4294967296.0) * 2.0 - 1.0
  }
}

// Deterministic initial state: positions and velocities from the RNG, masses in [0.5, 2.5).
const seedState = (px: f64[], py: f64[], pz: f64[], vx: f64[], vy: f64[], vz: f64[], m: f64[], n: i32): void => {
  const r = new Rng()
  for (let i = 0; i < n; i++) {
    px[i] = r.next()
    py[i] = r.next()
    pz[i] = r.next()
    vx[i] = r.next() * 0.1
    vy[i] = r.next() * 0.1
    vz[i] = r.next() * 0.1
    m[i] = r.next() + 1.5
  }
}

// One step: accumulate softened-gravity acceleration on every body from every
// other, kick the velocities, then drift the positions.
const step = (px: f64[], py: f64[], pz: f64[], vx: f64[], vy: f64[], vz: f64[], m: f64[], n: i32): void => {
  for (let i = 0; i < n; i++) {
    const xi = px[i]
    const yi = py[i]
    const zi = pz[i]
    let ax: f64 = 0.0
    let ay: f64 = 0.0
    let az: f64 = 0.0
    for (let j = 0; j < n; j++) {
      const dx = px[j] - xi
      const dy = py[j] - yi
      const dz = pz[j] - zi
      const r2 = dx * dx + dy * dy + dz * dz + EPS2
      const inv = 1.0 / (r2 * Math.sqrt(r2)) // r2^-1.5
      const f = m[j] * inv
      ax += dx * f
      ay += dy * f
      az += dz * f
    }
    vx[i] += ax * DT
    vy[i] += ay * DT
    vz[i] += az * DT
  }
  for (let i = 0; i < n; i++) {
    px[i] += vx[i] * DT
    py[i] += vy[i] * DT
    pz[i] += vz[i] * DT
  }
}

export const main = (): i32 => {
  const px = new Array<f64>(N)
  const py = new Array<f64>(N)
  const pz = new Array<f64>(N)
  const vx = new Array<f64>(N)
  const vy = new Array<f64>(N)
  const vz = new Array<f64>(N)
  const m = new Array<f64>(N)

  for (let i = 0; i < N_WARMUP; i++) {
    seedState(px, py, pz, vx, vy, vz, m, N)
    for (let s = 0; s < STEPS; s++) {
      step(px, py, pz, vx, vy, vz, m, N)
    }
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    seedState(px, py, pz, vx, vy, vz, m, N)
    const t0 = nowMs()
    for (let s = 0; s < STEPS; s++) {
      step(px, py, pz, vx, vy, vz, m, N)
    }
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(px) ^ checksumF64(vx), toI64(N) * toI64(N) * toI64(STEPS), STEPS, N_RUNS)
  return 0
}
