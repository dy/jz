// dict.nish.ts: nish port of dict.js (same keys, table, passes and checksum):
// open-addressing hash table with linear probing, rebuilt and probed each pass.

import { wrappingAdd } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const CAP: i32 = 1 << 14 // slot count (power of two) -> mask = CAP-1
const MASK: i32 = CAP - 1
const NKEYS: i32 = CAP >> 1 // 8192 keys -> load factor 0.5
const EMPTY: i32 = -1 // sentinel; keys are forced non-negative so never collide
const N_ITERS: i32 = 60 // build+probe passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic positive keys: XorShift32 masked to 31 bits, identical per target.
const fill = (out: i32[]): void => {
  let s: u32 = 0x1234abcd
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    out[i] = toI32(s & 0x7fffffff)
  }
}

const hash = (k: i32): i32 => toI32((toU32(k) * 0x9e3779b1) & toU32(MASK))

const insert = (keys: i32[], vals: i32[], k: i32, v: i32): void => {
  let h = hash(k)
  while (keys[h] !== EMPTY) {
    if (keys[h] === k) {
      vals[h] = v
      return
    }
    h = (h + 1) & MASK
  }
  keys[h] = k
  vals[h] = v
}

const lookup = (keys: i32[], vals: i32[], k: i32): i32 => {
  let h = hash(k)
  while (keys[h] !== EMPTY) {
    if (keys[h] === k) {
      return vals[h]
    }
    h = (h + 1) & MASK
  }
  return -1
}

const runKernel = (keys: i32[], vals: i32[], src: i32[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < N_ITERS; it++) {
    for (let i = 0; i < keys.length; i++) {
      keys[i] = EMPTY // clear table
    }
    for (let i = 0; i < src.length; i++) {
      insert(keys, vals, src[i], wrappingAdd(src[i], it))
    }
    for (let i = 0; i < NKEYS; i++) {
      const j = (i * 7) & (NKEYS - 1)
      const v = lookup(keys, vals, src[j])
      h = mix(h, toU32(v))
    }
  }
  return h
}

export const main = (): i32 => {
  const keys = new Array<i32>(CAP)
  const vals = new Array<i32>(CAP)
  const src = new Array<i32>(NKEYS)
  fill(src)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(keys, vals, src)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(keys, vals, src)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(NKEYS) * toI64(N_ITERS), 2, N_RUNS)
  return 0
}
