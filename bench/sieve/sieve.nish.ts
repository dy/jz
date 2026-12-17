// sieve.nish.ts: nish port of sieve.js (same limit, sieves and checksum):
// Sieve of Eratosthenes over a byte array, composites flagged 1.

import { checksumU8, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const LIMIT: i32 = 1 << 20 // sieve [0, ~1M)
const N_ITERS: i32 = 6 // sieves per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Mark composites: comp[k] = 1 if k is composite, 0 if prime (0 and 1 forced
// composite). The i*i start skips multiples already crossed by smaller primes.
const sieve = (comp: u8[]): void => {
  for (let i = 0; i < comp.length; i++) {
    comp[i] = 0
  }
  comp[0] = 1
  comp[1] = 1
  for (let i = 2; i * i < LIMIT; i++) {
    if (comp[i] === 0) {
      for (let j = i * i; j < comp.length; j += i) {
        comp[j] = 1
      }
    }
  }
}

const runKernel = (comp: u8[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    sieve(comp)
  }
}

export const main = (): i32 => {
  const comp = new Array<u8>(LIMIT)
  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(comp)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(comp)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumU8(comp), toI64(LIMIT) * toI64(N_ITERS), 1, N_RUNS)
  return 0
}
