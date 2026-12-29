// poly.nish.ts: nish port of poly.js (same arrays, passes and checksum): one
// `sum` over a Float64Array and an Int32Array. JS's polymorphic call site is a
// generic function, specialised per element type; the sum is an f64 as in JS.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 8192
const N_ITERS: i32 = 80
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const sum = <T>(arr: T[]): f64 => {
  let s: f64 = 0.0
  for (let i = 0; i < arr.length; i++) {
    s += toF64(arr[i])
  }
  return s
}

const init = (f64: f64[], i32: i32[]): void => {
  for (let i = 0; i < N; i++) {
    f64[i] = toF64(i % 251) * 0.25
    i32[i] = (i * 17) & 1023
  }
}

const runKernel = (f64: f64[], i32: i32[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let i = 0; i < N_ITERS; i++) {
    // Each pass reads what the one before left: it cannot be taken once for all.
    f64[0] = toF64(h & 255) * 0.25
    i32[0] = toI32(h & 1023)
    const a = sum(f64)
    const b = sum(i32)
    h = mix(h, toU32(toI32(a)))
    h = mix(h, toU32(toI32(b)))
  }
  return h
}

export const main = (): i32 => {
  const f64 = new Array<f64>(N)
  const i32 = new Array<i32>(N)
  init(f64, i32)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(f64, i32)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(f64, i32)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS) * 2, 2, N_RUNS)
  return 0
}
