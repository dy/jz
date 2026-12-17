// slices.nish.ts: nish port of slices.js (same schedule, passes and checksum):
// one-pole smoothing over runtime sub-views of an input arena, accumulated into a
// bus. The JS closure `rnd` over `s` is a class XorShift with one method.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 18 // arena halves: input signal + mix bus
const NB: i32 = 4096 // scheduled blocks per pass
const N_ITERS: i32 = 3 // passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

class XorShift {
  s: u32

  constructor(seed: u32) {
    this.s = seed
  }

  next(): u32 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return s
  }
}

// deterministic schedule + input (xorshift32, the suite's idiom)
const buildWorld = (input: f64[], bus: f64[], inOff: i32[], busOff: i32[], len: i32[]): void => {
  const rnd = new XorShift(0x2f6e2b1)
  for (let i = 0; i < input.length; i++) {
    input[i] = (toF64(rnd.next()) / 4294967296.0) * 2.0 - 1.0
  }
  for (let i = 0; i < bus.length; i++) {
    bus[i] = 0.0
  }
  for (let b = 0; b < NB; b++) {
    const l = 64 + toI32(rnd.next() % 257) // 64..320 samples per block
    len[b] = l
    inOff[b] = toI32(rnd.next() % toU32(N - l))
    busOff[b] = toI32(rnd.next() % toU32(N - l))
  }
}

// one pass: every block smooths its input view and accumulates into its bus view
const runPass = (input: f64[], bus: f64[], inOff: i32[], busOff: i32[], len: i32[], gain: f64): void => {
  for (let b = 0; b < NB; b++) {
    const io = inOff[b]
    const bo = busOff[b]
    const l = len[b]
    let sm: f64 = 0.0
    for (let i = 0; i < l; i++) {
      sm = sm * 0.995 + input[io + i] * 0.005
      bus[bo + i] = bus[bo + i] + sm * gain
    }
  }
}

const runKernel = (input: f64[], bus: f64[], inOff: i32[], busOff: i32[], len: i32[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    runPass(input, bus, inOff, busOff, len, 0.25 + toF64(it) * 0.125)
  }
}

export const main = (): i32 => {
  const input = new Array<f64>(N)
  const bus = new Array<f64>(N)
  const inOff = new Array<i32>(NB)
  const busOff = new Array<i32>(NB)
  const len = new Array<i32>(NB)
  buildWorld(input, bus, inOff, busOff, len)

  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(input, bus, inOff, busOff, len)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(input, bus, inOff, busOff, len)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(bus), toI64(NB) * toI64(N_ITERS), N_ITERS, N_RUNS)
  return 0
}
