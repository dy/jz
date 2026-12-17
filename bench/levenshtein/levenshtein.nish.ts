// levenshtein.nish.ts: nish port of levenshtein.js (same strings, evaluations
// and checksum): edit distance by the rolling-row dynamic program, the
// upper-left cell carried in `diag`.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const LA: i32 = 512 // length of string A
const LB: i32 = 512 // length of string B
const ALPHA: i32 = 8 // small alphabet: realistic match/mismatch mix
const N_ITERS: i32 = 8 // distance evaluations per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic strings over a small alphabet: XorShift32, identical per target.
const fill = (out: u8[], n: i32, seed: u32): void => {
  let s = seed
  for (let i = 0; i < n; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    out[i] = toU8(s % toU32(ALPHA))
  }
}

// Edit distance with a single rolling row of size LB+1. `diag` carries the
// upper-left cell (dp[i-1][j-1]) across the inner loop so no second row is needed.
const levenshtein = (a: u8[], b: u8[], prev: i32[]): i32 => {
  for (let j = 0; j <= LB; j++) {
    prev[j] = j
  }
  for (let i = 1; i <= LA; i++) {
    let diag = prev[0]
    prev[0] = i
    const ai = a[i - 1]
    for (let j = 1; j <= LB; j++) {
      const up = prev[j]
      const sub = diag + (ai === b[j - 1] ? 0 : 1)
      let m = up + 1
      const ins = prev[j - 1] + 1
      if (ins < m) {
        m = ins
      }
      if (sub < m) {
        m = sub
      }
      diag = up
      prev[j] = m
    }
  }
  return prev[LB]
}

const runKernel = (a: u8[], b: u8[], prev: i32[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < N_ITERS; it++) {
    const j = it % LA
    a[j] = toU8((toI32(a[j]) + 1) % ALPHA) // perturb so the distance changes and the call can't be hoisted
    h = mix(h, toU32(levenshtein(a, b, prev)))
  }
  return h
}

export const main = (): i32 => {
  const a = new Array<u8>(LA)
  const b = new Array<u8>(LB)
  const prev = new Array<i32>(LB + 1)
  fill(a, LA, 0x1234abcd)
  fill(b, LB, 0x9e3779b9)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(a, b, prev)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(a, b, prev)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(LA) * toI64(LB) * toI64(N_ITERS), 2, N_RUNS)
  return 0
}
