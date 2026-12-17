// radixsort.nish.ts: nish port of radixsort.js (same keys, passes, sorts and
// checksum): LSD radix sort of u32 keys in 4 stable 8-bit counting passes,
// ping-ponging between two buffers.

import { checksumU32, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 14 // 16384 keys
const RADIX: i32 = 256 // 8-bit digit
const PASSES: i32 = 4 // 32-bit keys / 8-bit digits
const N_ITERS: i32 = 40 // sorts per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic u32 keys: XorShift32, identical per target.
const fill = (out: u32[]): void => {
  let s: u32 = 0x1234abcd
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    out[i] = s
  }
}

// LSD radix sort: 4 stable counting-sort passes over 8-bit digits, ping-ponging
// a -> b. PASSES is even, so the sorted result lands back in `src`.
const radixSort = (src: u32[], tmp: u32[], count: i32[]): void => {
  let a = src
  let b = tmp
  for (let shift: u32 = 0; shift < 32; shift += 8) {
    for (let i = 0; i < count.length; i++) {
      count[i] = 0
    }
    for (let i = 0; i < a.length; i++) {
      const d = toI32((a[i] >>> shift) & 0xff)
      count[d] = count[d] + 1
    }
    let sum = 0
    for (let i = 0; i < count.length; i++) {
      const c = count[i]
      count[i] = sum
      sum += c
    }
    for (let i = 0; i < a.length; i++) {
      const d = toI32((a[i] >>> shift) & 0xff)
      b[count[d]] = a[i]
      count[d] = count[d] + 1
    }
    const t = a
    a = b
    b = t
  }
}

const runKernel = (a: u32[], base: u32[], tmp: u32[], count: i32[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    for (let i = 0; i < a.length; i++) {
      a[i] = base[i] + toU32(it)
    }
    radixSort(a, tmp, count)
  }
}

export const main = (): i32 => {
  const base = new Array<u32>(N)
  const a = new Array<u32>(N)
  const tmp = new Array<u32>(N)
  const count = new Array<i32>(RADIX)
  fill(base)
  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(a, base, tmp, count)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(a, base, tmp, count)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumU32(a), toI64(N) * toI64(N_ITERS), PASSES, N_RUNS)
  return 0
}
