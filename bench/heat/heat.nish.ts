// heat.nish.ts: nish port of heat.js (same field, coefficient, steps and checksum):
// explicit-Euler 5-point Laplacian stencil over a 258x258 f64 grid with a fixed
// border, ping-ponged between two buffers.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const W: i32 = 258 // 256x256 interior + a 1-cell fixed (Dirichlet) border
const H: i32 = 258
const K: f64 = 0.125 // diffusion coefficient (<= 1/4: stable); 1/8 is exact in f64
const STEPS: i32 = 100 // even: after the ping-pong the field lands back in `a`
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic integer field 0..255 (XorShift32), identical per target.
const seed = (a: f64[]): void => {
  let s: u32 = 0x1234abcd
  for (let i = 0; i < a.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    a[i] = toF64(s & 255)
  }
}

// One diffusion sweep over the interior: dst = src + K*(laplacian of src). Reads only
// src, writes only dst; border cells are never written (stay fixed).
const step = (src: f64[], dst: f64[], w: i32, h: i32): void => {
  for (let y = 1; y < h - 1; y++) {
    const row = y * w
    for (let x = 1; x < w - 1; x++) {
      const c = row + x
      dst[c] = src[c] + K * (src[c - 1] + src[c + 1] + src[c - w] + src[c + w] - 4.0 * src[c])
    }
  }
}

// Ping-pong without reference-swapping: a to b then b to a, STEPS even.
const run = (a: f64[], b: f64[]): void => {
  for (let s = 0; s < STEPS; s += 2) {
    step(a, b, W, H)
    step(b, a, W, H)
  }
}

export const main = (): i32 => {
  const a = new Array<f64>(W * H)
  const b = new Array<f64>(W * H)
  for (let i = 0; i < N_WARMUP; i++) {
    seed(a)
    seed(b)
    run(a, b)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    seed(a) // borders identical in both buffers; re-seed per run
    seed(b)
    const t0 = nowMs()
    run(a, b)
    samples[i] = nowMs() - t0
  }
  const updates = toI64(W - 2) * toI64(H - 2) * toI64(STEPS)
  printResult(medianUs(samples), checksumF64(a), updates, 6, N_RUNS)
  return 0
}
