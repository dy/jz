// lorenz.nish.ts: nish port of lorenz.js (same initial state, step, samples and
// checksum): classical RK4 integration of the Lorenz ODEs, a loop-carried scalar
// f64 recurrence, x + y + z recorded every SUBSTEPS steps.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N_SAMPLES: i32 = 1 << 16 // 65,536 points recorded along the trajectory
const SUBSTEPS: i32 = 16 // integration steps between recorded samples
const DT: f64 = 0.002
const SIGMA: f64 = 10.0
const RHO: f64 = 28.0
const BETA: f64 = 8.0 / 3.0
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Classical RK4 over the 3 Lorenz ODEs, the four stage derivatives in scalar
// locals. Loop-carried: the next state depends entirely on this one.
const integrate = (xs: f64[]): void => {
  const H = DT * 0.5
  const S = DT / 6.0
  let x: f64 = 0.1
  let y: f64 = 0.0
  let z: f64 = 0.0
  for (let s = 0; s < xs.length; s++) {
    for (let i = 0; i < SUBSTEPS; i++) {
      const k1x = SIGMA * (y - x)
      const k1y = x * (RHO - z) - y
      const k1z = x * y - BETA * z
      const ax = x + k1x * H
      const ay = y + k1y * H
      const az = z + k1z * H
      const k2x = SIGMA * (ay - ax)
      const k2y = ax * (RHO - az) - ay
      const k2z = ax * ay - BETA * az
      const bx = x + k2x * H
      const by = y + k2y * H
      const bz = z + k2z * H
      const k3x = SIGMA * (by - bx)
      const k3y = bx * (RHO - bz) - by
      const k3z = bx * by - BETA * bz
      const cx = x + k3x * DT
      const cy = y + k3y * DT
      const cz = z + k3z * DT
      const k4x = SIGMA * (cy - cx)
      const k4y = cx * (RHO - cz) - cy
      const k4z = cx * cy - BETA * cz
      x = x + S * (k1x + 2.0 * k2x + 2.0 * k3x + k4x)
      y = y + S * (k1y + 2.0 * k2y + 2.0 * k3y + k4y)
      z = z + S * (k1z + 2.0 * k2z + 2.0 * k3z + k4z)
    }
    xs[s] = x + y + z
  }
}

export const main = (): i32 => {
  const xs = new Array<f64>(N_SAMPLES)

  for (let i = 0; i < N_WARMUP; i++) {
    integrate(xs)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    integrate(xs)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(xs), toI64(N_SAMPLES) * toI64(SUBSTEPS), SUBSTEPS, N_RUNS)
  return 0
}
