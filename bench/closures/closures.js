// closures.js – function values that each hold an environment, called through
// arrays: 128 adders and 128 two-argument accumulators that each captured a
// constant, 128 counters that each captured a variable they assign, and a loop
// that calls one of each a turn. tsn's bench/closures/main.ts
// (https://github.com/typenoon/tsn at 46cdf39, MIT or Apache-2.0): where
// `callback` hands one closure to `map` and `dispatch` calls through a table of
// functions that capture nothing, every call here is indirect and reads, or
// writes, what its function captured.
//
// tsn's functions and loop as it wrote them, types removed, its top level one
// function. The harness's timing (median of N_RUNS runs after N_WARMUP)
// replaces the process's wall time; a run is 3 million turns where tsn's is
// 30 million.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over what tsn's program
// prints of every run: the sum modulo 1e9+7 and the sum (its low 32 bits, then
// the rest).

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const TURNS = 3000000
const N_RUNS = 21
const N_WARMUP = 5

function makeAdder(k) {
  return (x) => x + k
}

function makeCounter(start) {
  let v = start
  return () => {
    v = v + 1
    return v
  }
}

function makeAccum(scale) {
  return (a, b) => a * scale + b
}

const once = (h) => {
  const adders = []
  const counters = []
  const accums = []
  for (let i = 0; i < 128; i++) {
    adders.push(makeAdder(i))
    counters.push(makeCounter(i))
    accums.push(makeAccum(i + 1))
  }

  let sum = 0
  for (let r = 0; r < TURNS; r++) {
    const i = r % 128
    sum += adders[i](r) + counters[i]() + accums[i](i, r)
  }
  return mix(mix(mix(h, sum % 1000000007), sum), sum / 4294967296)
}

export let main = () => {
  for (let i = 0; i < N_WARMUP; i++) once(0)

  let h = 0x811c9dc5 | 0
  const samples = new Float64Array(N_RUNS)
  for (let i = 0; i < N_RUNS; i++) {
    const t0 = performance.now()
    h = once(h)
    samples[i] = performance.now() - t0
  }
  printResult(medianUs(samples), h >>> 0, TURNS * 3, 3, N_RUNS)
}
