// arraynumeric.nish.ts: nish port of arraynumeric.js (Perry's
// bench_numeric_array_numeric.ts, https://github.com/PerryTS/perry, MIT; same
// array, passes and checksum): JS's array of numbers is an f64[] grown by push.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const SIZE: i32 = 250000
const ITERATIONS: i32 = 25
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 3

// x | 0 for the integers these sums hold
const i32of = (x: f64): u32 => toU32(toI32(x))

const buildNumericArray = (): f64[] => {
  const arr: f64[] = []
  for (let i = 0; i < SIZE; i++) {
    arr.push(toF64(i))
  }
  return arr
}

const mutateNumericArray = (arr: f64[]): f64 => {
  let checksum: f64 = 0.0

  for (let iter = 0; iter < ITERATIONS; iter++) {
    for (let i = 0; i < arr.length; i++) {
      arr[i] = arr[i] + 1.0
    }
    checksum = checksum + arr[0] + arr[arr.length - 1]
  }

  return checksum + toF64(arr.length)
}

const runNumericArray = (): f64 => mutateNumericArray(buildNumericArray())

const fold = (h0: u32, arr: f64[]): u32 => {
  let h = h0
  for (let i = 0; i < arr.length; i++) {
    h = mix(h, i32of(arr[i]))
  }
  return h
}

export const main = (): i32 => {
  for (let i = 0; i < N_WARMUP; i++) {
    runNumericArray()
  }

  let h: u32 = 0x811c9dc5
  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    const cs = runNumericArray()
    samples[i] = nowMs() - t0
    h = mix(h, i32of(cs))
  }

  const arr = buildNumericArray()
  h = mix(h, i32of(mutateNumericArray(arr)))
  printResult(medianUs(samples), fold(h, arr), toI64(SIZE), 2, N_RUNS)
  return 0
}
