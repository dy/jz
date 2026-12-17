// nqueens.nish.ts: nish port of nqueens.js (same board sizes, queries, runs and
// checksum): bitmask N-Queens, a recursive count over the available-columns mask.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const NMIN: i32 = 8
const NSPAN: i32 = 4 // board sizes drawn from [NMIN, NMIN+NSPAN) = [8, 12)
const NQ: i32 = 20 // independent count queries per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic per-query board sizes: XorShift32, identical per target.
const fillSizes = (out: i32[]): void => {
  let s: u32 = 0x1234abcd
  for (let q = 0; q < out.length; q++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    out[q] = NMIN + toI32(s % toU32(NSPAN))
  }
}

// Count placements that complete the board. `cols/d1/d2` are occupied-column and
// the two diagonal masks; `avail` isolates the legal squares of the current row,
// `b = avail & -avail` walks them lowest-bit first.
const solve = (all: i32, cols: i32, d1: i32, d2: i32): i32 => {
  if (cols === all) {
    return 1
  }
  let cnt = 0
  let avail = all & ~(cols | d1 | d2)
  while (avail !== 0) {
    const b = avail & -avail
    avail = avail - b
    cnt = cnt + solve(all, cols | b, (d1 | b) << 1, (d2 | b) >> 1)
  }
  return cnt
}

const countN = (n: i32): i32 => solve((1 << n) - 1, 0, 0, 0)

const runKernel = (sizes: i32[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let q = 0; q < sizes.length; q++) {
    h = mix(h, toU32(countN(sizes[q])))
  }
  return h
}

export const main = (): i32 => {
  const sizes = new Array<i32>(NQ)
  fillSizes(sizes)
  let total = 0
  for (let q = 0; q < sizes.length; q++) {
    total = total + countN(sizes[q])
  }

  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(sizes)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(sizes)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(total), NMIN + NSPAN - 1, N_RUNS)
  return 0
}
