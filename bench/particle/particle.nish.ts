// particle.nish.ts: nish port of particle.js (same particles, frames and
// checksum): semi-implicit Euler under constant gravity over struct-of-arrays.
// The JS closure `r` over the XorShift32 state is a class with a u32 state.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 16 // 65,536 particles
const STEPS: i32 = 256 // frames integrated per run
const DT: f64 = 0.015625 // 1/64 s: exact in f64, keeps the cascade bit-stable
const G: f64 = -9.8 // gravity (units/s²)
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// XorShift32 mapped to [-1, 1).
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

const seedState = (px: f64[], py: f64[], vx: f64[], vy: f64[], n: i32): void => {
  const r = new Rng()
  for (let i = 0; i < n; i++) {
    px[i] = r.next()
    py[i] = r.next()
    vx[i] = r.next()
    vy[i] = r.next()
  }
}

// One integration frame: semi-implicit Euler. nvy is a per-particle local so no
// array element is read after it is written.
const step = (px: f64[], py: f64[], vx: f64[], vy: f64[], n: i32): void => {
  for (let i = 0; i < n; i++) {
    const nvy = vy[i] + G * DT
    px[i] = px[i] + vx[i] * DT
    py[i] = py[i] + nvy * DT
    vy[i] = nvy
  }
}

const run = (px: f64[], py: f64[], vx: f64[], vy: f64[]): void => {
  for (let f = 0; f < STEPS; f++) {
    step(px, py, vx, vy, N)
  }
}

export const main = (): i32 => {
  const px = new Array<f64>(N)
  const py = new Array<f64>(N)
  const vx = new Array<f64>(N)
  const vy = new Array<f64>(N)

  for (let i = 0; i < N_WARMUP; i++) {
    seedState(px, py, vx, vy, N)
    run(px, py, vx, vy)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    seedState(px, py, vx, vy, N)
    const t0 = nowMs()
    run(px, py, vx, vy)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(py) ^ checksumF64(px), toI64(N) * toI64(STEPS), STEPS, N_RUNS)
  return 0
}
