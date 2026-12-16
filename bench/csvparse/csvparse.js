// csvparse.js – a megabyte of CSV built, then scanned a character at a time:
// 200 rows of six numbers joined into a chunk, the chunk repeated, and one loop
// over charCodeAt that splits columns on commas and rows on newlines and
// parses each number by hand. tsn's bench/csvparse/main.ts
// (https://github.com/typenoon/tsn at 46cdf39, MIT or Apache-2.0): no split and
// no parseInt, the character-by-character path of a parser over a string it
// was handed whole, where `tokenizer` classifies the bytes of a typed array.
//
// tsn's program as it wrote it, types removed, its top level one function. The
// harness's timing (median of N_RUNS runs after N_WARMUP) replaces the
// process's wall time; a run repeats the chunk 1,500 times (8.8 MB of text)
// where tsn's repeats it 15,000 times.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over what tsn's program
// prints of every run: rows, fields, the sum of the fields and of each row's
// first one modulo 1e9+7, the text's length and the chunk's.

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const CHUNK_ROWS = 200
const COLS = 6
const REPEAT = 1500
const N_RUNS = 21
const N_WARMUP = 5

const once = (h) => {
  const rowsText = []
  let seed = 7
  for (let r = 0; r < CHUNK_ROWS; r++) {
    const fields = []
    for (let c = 0; c < COLS; c++) {
      seed = (seed * 48271) % 2147483647
      fields.push("" + (seed % 10000))
    }
    rowsText.push(fields.join(","))
  }
  const chunk = rowsText.join("\n") + "\n"
  const text = chunk.repeat(REPEAT)
  const len = text.length

  let rows = 0
  let fields = 0
  let sum = 0
  let num = 0
  let neg = 0
  let firstCol = 0
  let checksum = 0
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    if (c === 44) {
      // ','
      if (neg === 1) sum = (sum - num) % 1000000007
      else sum = (sum + num) % 1000000007
      fields++
      num = 0
      neg = 0
    } else if (c === 10) {
      // '\n'
      if (neg === 1) sum = (sum - num) % 1000000007
      else sum = (sum + num) % 1000000007
      fields++
      if (firstCol === 0) firstCol = num
      checksum = (checksum + firstCol) % 1000000007
      rows++
      num = 0
      neg = 0
      firstCol = 0
    } else if (c === 45) {
      // '-'
      neg = 1
    } else {
      num = num * 10 + (c - 48)
    }
  }
  return mix(mix(mix(mix(mix(mix(h, rows), fields), sum), checksum), len), chunk.length)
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
  printResult(medianUs(samples), h >>> 0, CHUNK_ROWS * COLS * REPEAT, 1, N_RUNS)
}
