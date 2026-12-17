// delayline.nish.ts: nish port of delayline.js (same input, LFO, passes and checksum):
// modulated feedback comb through a power-of-two ring buffer. The JS `rnd` closure is
// inlined into its one loop; the wrapping LFO phase `(lfo + step) & 0xffffffff` is u32.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 17 // samples per pass
const RB: i32 = 1 << 14 // ring size
const MASK: i32 = RB - 1
const DMIN: i32 = 96 // delay range, samples
const DSPAN: i32 = 2000
const N_ITERS: i32 = 4
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const buildInput = (input: f64[]): void => {
  let s: u32 = 0x3c91e57
  for (let i = 0; i < input.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    input[i] = (toF64(s) / 4294967296.0) * 2.0 - 1.0
  }
}

const runPass = (input: f64[], out: f64[], ring: f64[], fb: f64, lfoStep: u32): void => {
  if (input.length < N || out.length < N || ring.length < RB) {
    panic("runPass: buffer too short")
  }
  for (let i = 0; i < RB; i++) {
    ring[i] = 0.0
  }
  let head = 0
  let lfo: u32 = 0
  for (let i = 0; i < N; i++) {
    lfo = lfo + lfoStep
    const raw = toI32(lfo & 0x1ffff) // 17-bit phase
    const tri = raw < 0x10000 ? raw : 0x20000 - raw // triangle 0..0x10000
    const dq = DMIN * 65536 + tri * DSPAN // delay in q16 samples
    const dInt = dq / 65536
    const dFrac = toF64(dq - dInt * 65536) / 65536.0 // exact: divide by 2^16
    const i0 = (head - dInt) & MASK
    const i1 = (head - dInt - 1) & MASK
    const tap = ring[i0] + (ring[i1] - ring[i0]) * dFrac
    const y = input[i] + tap * fb
    const iw = head & MASK
    ring[iw] = y
    head = head + 1
    out[i] = y
  }
}

const runKernel = (input: f64[], out: f64[], ring: f64[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    runPass(input, out, ring, 0.6 + toF64(it) * 0.05, toU32(977 + it * 131))
  }
}

export const main = (): i32 => {
  const input = new Array<f64>(N)
  const out = new Array<f64>(N)
  const ring = new Array<f64>(RB)
  buildInput(input)

  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(input, out, ring)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(input, out, ring)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(out), toI64(N) * toI64(N_ITERS), N_ITERS, N_RUNS)
  return 0
}
