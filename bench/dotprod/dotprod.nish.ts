// dotprod.nish.ts: nish port of dotprod.js (same vectors, passes and checksum):
// a scalar f64 multiply-accumulate reduction over integer-valued data, each dot
// product folded into an FNV hash as `dot | 0`.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 8192
const N_ITERS: i32 = 200
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const dot = (a: f64[], b: f64[]): f64 => {
  const n = a.length
  if (n > b.length) {
    panic("dot: b shorter than a")
  }
  let s: f64 = 0.0
  for (let i = 0; i < n; i++) {
    s += a[i] * b[i]
  }
  return s
}

const init = (a: f64[], b: f64[]): void => {
  // Small integers: the sum of products is exact in f64 in any summation order.
  if (a.length < N || b.length < N) {
    panic("init: vectors shorter than N")
  }
  for (let i = 0; i < N; i++) {
    a[i] = toF64((i % 13) - 6)
    b[i] = toF64(((i * 7) % 11) - 5)
  }
}

const runKernel = (a: f64[], b: f64[]): u32 => {
  let h: u32 = 0x811c9dc5
  // Each pass reads what the one before left: it cannot be taken once for all.
  for (let i = 0; i < N_ITERS; i++) {
    a[0] = toF64(h & 7)
    h = mix(h, toU32(toI32(dot(a, b))))
  }
  return h
}

export const main = (): i32 => {
  const a = new Array<f64>(N)
  const b = new Array<f64>(N)
  init(a, b)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(a, b)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(a, b)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), 2, N_RUNS)
  return 0
}
