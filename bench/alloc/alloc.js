// alloc.js – small records made and dropped a batch at a time: 64 four-field
// objects pushed into an array, read back once to aggregate, and the whole
// batch left behind; one number a batch is kept. tsn's bench/alloc/main.ts
// (https://github.com/typenoon/tsn at 46cdf39, MIT or Apache-2.0): the cost of
// a small object's allocation and of its batch's lifetime, which a collector
// pays in its nursery, a region allocator at the function's return, and a
// compiler that keeps the record in the array's own storage not at all.
//
// tsn's functions and loop as it wrote them, types removed. The harness's
// timing (median of N_RUNS runs after N_WARMUP) replaces the process's wall
// time; a run is 60,000 batches where tsn's is 600,000.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over what tsn's program
// prints of every run: the total modulo 1e9+7, the kept count and the last
// kept number.

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const BATCHES = 60000
const BATCH = 64
const N_RUNS = 21
const N_WARMUP = 5

function makeRec(i) {
  return { id: i, a: i * 3, b: i * 5, tag: i % 7 }
}

function batch(start, n, keep) {
  const recs = []
  for (let i = 0; i < n; i++) {
    recs.push(makeRec(start + i))
  }
  let acc = 0
  for (let i = 0; i < n; i++) {
    const r = recs[i]
    if (r.tag === 3) {
      acc += r.a - r.b
    } else {
      acc += r.id + r.tag
    }
  }
  keep.push(acc)
  return acc
}

const once = (h) => {
  const keep = []
  let total = 0
  for (let b = 0; b < BATCHES; b++) {
    total += batch(b * BATCH, BATCH, keep)
  }
  return mix(mix(mix(h, total % 1000000007), keep.length), keep[keep.length - 1])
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
  printResult(medianUs(samples), h >>> 0, BATCHES * BATCH, 1, N_RUNS)
}
