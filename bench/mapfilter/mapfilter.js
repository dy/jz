// mapfilter.js – an array of records through the array methods: filter, map
// and reduce chained, a filter counted, forEach into twelve buckets, a map to
// sort keys scanned for its extremes, then some, every, slice, concat and
// indexOf once each. tsn's bench/mapfilter/main.ts
// (https://github.com/typenoon/tsn at 46cdf39, MIT or Apache-2.0): where
// `callback` maps one closure over numbers, each step here takes a callback
// over 200,000 three-field objects and most return a new array.
//
// tsn's program as it wrote it, types removed, its top level one function. The
// harness's timing (median of N_RUNS runs after N_WARMUP) replaces the
// process's wall time; a run is 4 rounds over the records where tsn's is 32.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over what tsn's program
// prints of every run, in its order.

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const N = 200000
const ROUNDS = 4
const N_RUNS = 21
const N_WARMUP = 5

const once = (h) => {
  const emps = []
  for (let i = 0; i < N; i++) {
    emps.push({ id: i, dept: i % 12, salary: 30000 + ((i * 7919) % 70000) })
  }

  let r1 = 0
  let r2 = 0
  let r3 = 0
  let r4 = 0
  let r5 = 0

  for (let round = 0; round < ROUNDS; round++) {
    // filter -> map -> reduce: the sum of doubled salaries for high earners, and the count
    r1 += emps.filter((e) => e.salary >= 70000).map((e) => e.salary * 2).reduce((a, v) => a + v, 0)
    r2 += emps.filter((e) => e.dept === 3).length

    // forEach grouping and summing (12 departments, a fixed-length array as buckets)
    const sums = []
    for (let d = 0; d < 12; d++) sums.push(0)
    emps.forEach((e) => {
      sums[e.dept] = sums[e.dept] + e.salary
    })
    r3 += sums[round % 12]

    // Pre-sort processing: compute sort keys, scan once for the max, the min and
    // the count of "key not increasing" occurrences
    const keys = emps.map((e) => e.salary * 1000 + e.id)
    let mx = keys[0]
    let mn = keys[0]
    let drops = 0
    for (let i = 1; i < keys.length; i++) {
      if (keys[i] > mx) mx = keys[i]
      if (keys[i] < mn) mn = keys[i]
      if (keys[i] < keys[i - 1]) drops++
    }
    r4 += (mx - mn) % 1000000007
    r5 += drops
  }

  // some / every / slice / concat / indexOf each once
  const anyHigh = emps.some((e) => e.salary > 99900)
  const allAbove = emps.every((e) => e.salary >= 30000)
  const head = emps.slice(0, 1000)
  const larger = head.concat(head)
  const ids = larger.map((e) => e.id)
  const idx = ids.indexOf(ids[17])

  h = mix(mix(mix(mix(mix(h, r1 % 1000000007), r2), r3 % 1000000007), r4), r5)
  return mix(mix(mix(mix(mix(h, anyHigh ? 1 : 0), allAbove ? 1 : 0), larger.length), idx), emps.length)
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
  printResult(medianUs(samples), h >>> 0, N * ROUNDS, 5, N_RUNS)
}
