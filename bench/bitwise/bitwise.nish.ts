// bitwise.nish.ts: nish port of bitwise.js (same state, rounds and checksum):
// xorshift fill, then rounds of shift/xor/multiply mixing over an Int32Array,
// the wrapping 32-bit arithmetic held in u32 locals.

import { checksumI32, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 65536
const N_ROUNDS: i32 = 128
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const init = (state: i32[]): void => {
  let s: u32 = 0x1234abcd
  for (let i = 0; i < state.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    state[i] = toI32(s)
  }
}

const runKernel = (state: i32[]): void => {
  for (let r = 0; r < N_ROUNDS; r++) {
    for (let i = 0; i < state.length; i++) {
      let x = toU32(state[i])
      x ^= x << 7
      x ^= x >>> 9
      x = x * 1103515245 + 12345
      state[i] = toI32(x ^ (x >>> 16))
    }
  }
}

export const main = (): i32 => {
  const state = new Array<i32>(N)
  init(state)
  for (let i = 0; i < N_WARMUP; i++) {
    init(state)
    runKernel(state)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    init(state)
    const t0 = nowMs()
    runKernel(state)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumI32(state), toI64(N) * toI64(N_ROUNDS), 3, N_RUNS)
  return 0
}
