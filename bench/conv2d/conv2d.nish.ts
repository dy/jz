// conv2d.nish.ts: nish port of conv2d.js (same tensors, layer, passes and checksum).
// nish has no i8: each Int8Array is a u8[] of the same two's-complement bytes, read
// through the sign-extending `s8`; the LCG's Math.imul is u32 arithmetic.

import { checksumU8, medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const CIN: i32 = 4
const COUT: i32 = 16
const H: i32 = 34
const W: i32 = 34
const K: i32 = 3
const OH: i32 = H - K + 1 // 32
const OW: i32 = W - K + 1 // 32
const IN_LEN: i32 = CIN * H * W
const WT_LEN: i32 = COUT * CIN * K * K
const OUT_LEN: i32 = COUT * OH * OW
const SHIFT: i32 = 11 // requant: acc >> SHIFT lands typical activations in 0..127
const N_ITERS: i32 = 24 // conv passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

/** The int8 value of a stored byte, as an Int8Array load reads it. */
const s8 = (b: u8): i32 => (toI32(b) << 24) >> 24

// Deterministic int8 fill via LCG: the high byte spans the full signed range.
const fillI8 = (arr: u8[], n: i32, seed: u32): void => {
  let x = seed
  for (let i = 0; i < n; i++) {
    x = x * 1103515245 + 12345
    arr[i] = toU8(x >>> 24) // x >> 24 truncated to 8 bits
  }
}

const fillBias = (arr: i32[], n: i32, seed: u32): void => {
  let x = seed
  for (let i = 0; i < n; i++) {
    x = x * 1103515245 + 12345
    arr[i] = toI32((x >>> 20) & 1023) // small positive int32 bias
  }
}

const conv = (inp: u8[], wt: u8[], bias: i32[], out: u8[]): void => {
  for (let oc = 0; oc < COUT; oc++) {
    const b = bias[oc]
    const ocBase = oc * OH * OW
    for (let oy = 0; oy < OH; oy++) {
      for (let ox = 0; ox < OW; ox++) {
        let acc = b
        for (let ic = 0; ic < CIN; ic++) {
          const inCh = ic * H * W
          const wCh = (oc * CIN + ic) * K * K
          for (let ky = 0; ky < K; ky++) {
            const irow = inCh + (oy + ky) * W + ox
            const wrow = wCh + ky * K
            for (let kx = 0; kx < K; kx++) {
              acc += s8(inp[irow + kx]) * s8(wt[wrow + kx])
            }
          }
        }
        let q = acc >> SHIFT // requantize (arithmetic shift, sign-preserving)
        if (q < 0) {
          q = 0 // ReLU
        }
        if (q > 127) {
          q = 127 // clamp to int8 range
        }
        out[ocBase + oy * OW + ox] = toU8(q)
      }
    }
  }
}

const runKernel = (inp: u8[], wt: u8[], bias: i32[], out: u8[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    conv(inp, wt, bias, out)
    h = mix(h, checksumU8(out))
    const j = it % IN_LEN
    inp[j] = inp[j] + 1 // perturb so the conv can't be hoisted out of the loop
  }
  return h
}

export const main = (): i32 => {
  const inp = new Array<u8>(IN_LEN)
  const wt = new Array<u8>(WT_LEN)
  const bias = new Array<i32>(COUT)
  const out = new Array<u8>(OUT_LEN)
  fillI8(inp, IN_LEN, 0x12345678)
  fillI8(wt, WT_LEN, 0x2bb3c1f7)
  fillBias(bias, COUT, 0x51e3a9d1)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(inp, wt, bias, out)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(inp, wt, bias, out)
    samples[i] = nowMs() - t0
  }
  const macs = toI64(COUT) * toI64(OH) * toI64(OW) * toI64(CIN) * toI64(K) * toI64(K) * toI64(N_ITERS)
  printResult(medianUs(samples), cs, macs, 1, N_RUNS)
  return 0
}
