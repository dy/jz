// resample.nish.ts: nish port of resample.js (same input, rates, output counts
// and checksum): 4-point Hermite (Catmull-Rom) resampling, an upsample then a
// downsample per pass. The JS closure `rnd` is written out in the fill loop.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 16 // input samples
const STEP_UP: f64 = 0.7317314443021356 // rate < 1: output longer (upsample)
const STEP_DN: f64 = 1.3186248722190522 // rate > 1: output shorter (downsample)
const M_UP: i32 = 89000 // fixed output counts (fit within phase range)
const M_DN: i32 = 49000
const N_ITERS: i32 = 5
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const buildInput = (input: f64[]): void => {
  let s: u32 = 0x6d2f4b1
  for (let i = 0; i < N; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    input[i] = (toF64(s) / 4294967296.0) * 2.0 - 1.0
  }
}

// 4-point, 3rd-order Hermite (Catmull-Rom): y(f) around x1 with neighbours x0..x3
const resamplePass = (input: f64[], out: f64[], m: i32, step: f64): void => {
  let phase: f64 = 1.0
  for (let k = 0; k < m; k++) {
    const idx = toI32(phase) // exact truncation: phase stays well below 2^31
    const f = phase - toF64(idx)
    const x0 = input[idx - 1]
    const x1 = input[idx]
    const x2 = input[idx + 1]
    const x3 = input[idx + 2]
    const c0 = x1
    const c1 = 0.5 * (x2 - x0)
    const c2 = x0 - 2.5 * x1 + 2.0 * x2 - 0.5 * x3
    const c3 = 0.5 * (x3 - x0) + 1.5 * (x1 - x2)
    out[k] = ((c3 * f + c2) * f + c1) * f + c0
    phase += step
  }
}

const runKernel = (input: f64[], up: f64[], dn: f64[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    resamplePass(input, up, M_UP, STEP_UP)
    resamplePass(up, dn, M_DN, STEP_DN)
  }
}

export const main = (): i32 => {
  const input = new Array<f64>(N)
  const up = new Array<f64>(M_UP)
  const dn = new Array<f64>(M_DN)
  buildInput(input)

  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(input, up, dn)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(input, up, dn)
    samples[i] = nowMs() - t0
  }
  let h = checksumF64(up)
  h = h ^ checksumF64(dn)
  printResult(medianUs(samples), h, toI64(M_UP + M_DN) * toI64(N_ITERS), 2, N_RUNS)
  return 0
}
