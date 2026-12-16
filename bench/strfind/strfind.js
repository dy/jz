// strfind.js – a megabyte of text searched and sliced: twelve needles, each
// found at every occurrence by indexOf from the last hit, twelve characters
// sliced at each and hashed by their ends; then startsWith, lastIndexOf,
// split, toUpperCase and replace once each. tsn's bench/strfind/main.ts
// (https://github.com/typenoon/tsn at 46cdf39, MIT or Apache-2.0): the scan
// inside indexOf and the allocation of a slice, where `tokenizer` and
// `csvparse` read one character a turn.
//
// tsn's program as it wrote it, types removed, its top level one function. The
// harness's timing (median of N_RUNS runs after N_WARMUP) replaces the
// process's wall time; a run is 3 rounds of the twelve needles where tsn's is
// 30.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over what tsn's program
// prints of every run, in its order, the upper-cased needle by its length and
// its first character.

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const REPEAT = 20000
const ROUNDS = 3
const N_RUNS = 21
const N_WARMUP = 5

const once = (h) => {
  const base = "the quick brown fox jumps over the lazy dog and then naps "
  const text = base.repeat(REPEAT)
  const len = text.length

  const needles = ["the", "quick", "brown", "fox", "jumps", "over", "lazy", "dog", "naps", "and", "hen", "ox"]

  let hits = 0
  let hash = 0
  for (let round = 0; round < ROUNDS; round++) {
    for (let n = 0; n < needles.length; n++) {
      const nd = needles[n]
      let pos = 0
      while (true) {
        const k = text.indexOf(nd, pos)
        if (k < 0) break
        hits++
        const frag = text.slice(k, k + 12)
        hash = (hash + frag.charCodeAt(0) * 31 + frag.length + frag.charCodeAt(frag.length - 1)) % 1000000007
        pos = k + nd.length
      }
    }
  }

  // Then one each of: startsWith / lastIndexOf / split / toUpperCase / replace
  const starts = text.startsWith("the") ? 1 : 0
  const lastFox = text.lastIndexOf("fox")
  const words = base.split(" ")
  const upper = needles[1].toUpperCase()
  const replaced = text.slice(0, 2000).replace("the", "THE")

  h = mix(mix(mix(mix(mix(h, hits), hash), len), starts), lastFox)
  return mix(mix(mix(mix(mix(h, words.length), upper.length), upper.charCodeAt(0)), replaced.length), replaced.charCodeAt(0))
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
  printResult(medianUs(samples), h >>> 0, 12 * ROUNDS, 5, N_RUNS)
}
