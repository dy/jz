// bytebeat.nish.ts: nish port of bytebeat.js (same song, length and checksum):
// two classic integer bytebeat voices of the sample index t, summed into an
// 8-bit PCM buffer.

import { checksumU8, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 21 // 2,097,152 samples (~262 s @ 8 kHz): the whole song
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// One bytebeat sample: pure integer ops on the index; every intermediate stays
// below 2^31, so i32 arithmetic agrees with JS bit for bit.
const sample = (t: i32): i32 => {
  const v1 = (t * 5 & t >> 7) | (t * 3 & t >> 10)
  const v2 = t * (((t >> 12) | (t >> 8)) & (63 & (t >> 4)))
  return (v1 + v2) & 255
}

const render = (buf: u8[], n: i32): void => {
  for (let t = 0; t < n; t++) {
    buf[t] = toU8(sample(t))
  }
}

export const main = (): i32 => {
  const buf = new Array<u8>(N)
  for (let i = 0; i < N_WARMUP; i++) {
    render(buf, N)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    render(buf, N)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumU8(buf), toI64(N), 1, N_RUNS)
  return 0
}
