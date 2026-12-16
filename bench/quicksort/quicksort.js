// quicksort.js – an iterative quicksort of a plain array of numbers: the keys
// taken out of an array of records, a median-of-three pivot, the ranges still
// to sort on an explicit stack that is itself a plain array, and a second
// array permuted with the keys. tsn's bench/quicksort/main.ts
// (https://github.com/typenoon/tsn at 46cdf39, MIT or Apache-2.0): where `sort`
// heapsorts a Float64Array, every element here is a number only because every
// push of it was one, and each index comes off the stack array.
//
// tsn's program as it wrote it, types removed, its top level one function. The
// harness's timing (median of N_RUNS runs after N_WARMUP) replaces the
// process's wall time; a run builds and sorts 100,000 records where tsn's
// sorts 800,000.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over what tsn's program
// prints of every run: whether the keys ended sorted, the first and last key,
// its weighted sum of the keys modulo 1e9+7 and the length of the ids.

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const N = 100000
const N_RUNS = 21
const N_WARMUP = 5

const once = (h) => {
  const items = []
  let seed = 12345
  for (let i = 0; i < N; i++) {
    seed = (seed * 48271) % 2147483647
    items.push({ id: i, key: seed % 1000000 })
  }

  // Pre-sort processing: extract the keys into a separate array
  const keys = []
  const ids = []
  for (let i = 0; i < N; i++) {
    keys.push(items[i].key)
    ids.push(items[i].id)
  }

  // Iterative quicksort: the stack holds [lo, hi] pairs in a fixed-size array
  const stack = []
  for (let k = 0; k < 4096; k++) stack.push(0)
  let top = 0
  stack[top] = 0
  top++
  stack[top] = N - 1
  top++
  while (top > 0) {
    top--
    const hi = stack[top]
    top--
    const lo = stack[top]
    if (lo >= hi) continue
    let i = lo
    let j = hi
    const mid = Math.floor((lo + hi) / 2)
    const a = keys[lo]
    const b = keys[mid]
    const c = keys[hi]
    let pivot = a
    if ((a <= b && b <= c) || (c <= b && b <= a)) pivot = b
    else if ((b <= a && a <= c) || (c <= a && a <= b)) pivot = a
    else pivot = c
    while (i <= j) {
      while (keys[i] < pivot) i++
      while (keys[j] > pivot) j--
      if (i <= j) {
        const tk = keys[i]
        keys[i] = keys[j]
        keys[j] = tk
        const ti = ids[i]
        ids[i] = ids[j]
        ids[j] = ti
        i++
        j--
      }
    }
    if (lo < j) {
      stack[top] = lo
      top++
      stack[top] = j
      top++
    }
    if (i < hi) {
      stack[top] = i
      top++
      stack[top] = hi
      top++
    }
  }

  let sorted = true
  let checksum = 0
  for (let i = 1; i < N; i++) {
    if (keys[i] < keys[i - 1]) sorted = false
  }
  for (let i = 0; i < N; i++) {
    checksum = (checksum + keys[i] * ((i % 97) + 1)) % 1000000007
  }
  return mix(mix(mix(mix(mix(h, sorted ? 1 : 0), keys[0]), keys[N - 1]), checksum), ids.length)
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
  printResult(medianUs(samples), h >>> 0, N, 1, N_RUNS)
}
