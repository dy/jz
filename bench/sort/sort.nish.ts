// sort.nish.ts: nish port of sort.js (same keys, sorts and checksum): in-place
// heapsort of an f64 array, re-filled from the xorshift source before each sort.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 8192
const N_ITERS: i32 = 24
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const fill = (a: f64[]): void => {
  let s: u32 = 0x9e3779b9
  for (let i = 0; i < a.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    a[i] = toF64(s) / 4294967296.0
  }
}

const heapsort = (a: f64[]): void => {
  const n = a.length
  for (let root = (n >> 1) - 1; root >= 0; root--) {
    let i = root
    let child = 2 * i + 1
    while (child < n) {
      if (child + 1 < n && a[child] < a[child + 1]) {
        child++
      }
      if (a[i] >= a[child]) {
        break
      }
      const t = a[i]
      a[i] = a[child]
      a[child] = t
      i = child
      child = 2 * i + 1
    }
  }
  for (let end = n - 1; end > 0; end--) {
    const t = a[0]
    a[0] = a[end]
    a[end] = t
    let i = 0
    let child = 1
    while (child < end) {
      if (child + 1 < end && a[child] < a[child + 1]) {
        child++
      }
      if (a[i] >= a[child]) {
        break
      }
      const u = a[i]
      a[i] = a[child]
      a[child] = u
      i = child
      child = 2 * i + 1
    }
  }
}

const runKernel = (a: f64[], src: f64[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    for (let i = 0; i < a.length; i++) {
      a[i] = src[i] + toF64(it)
    }
    heapsort(a)
  }
}

export const main = (): i32 => {
  const src = new Array<f64>(N)
  const a = new Array<f64>(N)
  fill(src)
  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(a, src)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(a, src)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(a), toI64(N) * toI64(N_ITERS), 2, N_RUNS)
  return 0
}
