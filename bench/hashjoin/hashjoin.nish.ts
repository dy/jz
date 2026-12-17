// hashjoin.nish.ts: nish port of hashjoin.js (same relations, table, passes and
// checksum): build an open-addressing table on a small relation, then stream a
// large one through it and sum the matched payloads.

import { wrappingAdd } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const CAP: i32 = 1 << 14 // slot count (power of two): mask = CAP-1
const MASK: i32 = CAP - 1
const BUILD: i32 = CAP >> 1 // 8192 build rows: load factor 0.5
const PROBE: i32 = 1 << 16 // 65536 probe rows: probe-dominated (8x build)
const EMPTY: i32 = -1 // sentinel; keys forced non-negative so never collide
const N_ITERS: i32 = 24 // build+probe passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic positive keys: XorShift32 masked to 31 bits, identical per target.
const fill = (out: i32[], n: i32, seed: u32): void => {
  let s = seed
  for (let i = 0; i < n; i++) {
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

// Idiomatic probe: the SAME slot keys[h] is read by the guard and the match test.
const probe = (keys: i32[], vals: i32[], k: i32): i32 => {
  let h = hash(k)
  while (keys[h] !== EMPTY) {
    if (keys[h] === k) {
      return vals[h]
    }
    h = (h + 1) & MASK
  }
  return 0
}

const runKernel = (keys: i32[], vals: i32[], build: i32[], probes: i32[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < N_ITERS; it++) {
    for (let i = 0; i < keys.length; i++) {
      keys[i] = EMPTY // clear table
    }
    for (let i = 0; i < build.length; i++) {
      insert(keys, vals, build[i], wrappingAdd(build[i], it))
    }
    let sum: i32 = 0
    for (let i = 0; i < probes.length; i++) {
      sum = wrappingAdd(sum, probe(keys, vals, probes[i]))
    }
    h = mix(h, toU32(sum))
  }
  return h
}

export const main = (): i32 => {
  const keys = new Array<i32>(CAP)
  const vals = new Array<i32>(CAP)
  const build = new Array<i32>(BUILD)
  const probes = new Array<i32>(PROBE)
  fill(build, BUILD, 0x1234abcd)
  // Half the probes are real build keys (hits with full probe chains), half are a
  // disjoint stream (mostly misses that walk to an EMPTY slot): a realistic ~50%
  // join selectivity that keeps the probe-chain branch unpredictable.
  fill(probes, PROBE, 0x9e3779b9)
  for (let i = 0; i < PROBE; i += 2) {
    const j = (i >>> 1) & (BUILD - 1)
    probes[i] = build[j]
  }

  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(keys, vals, build, probes)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(keys, vals, build, probes)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(PROBE) * toI64(N_ITERS), 2, N_RUNS)
  return 0
}
