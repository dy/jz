// mat4.nish.ts: nish port of mat4.js (same matrices, iterations and checksum):
// repeated 4x4 f64 matrix products, the inputs nudged by each result so no
// product can be hoisted.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N_ITERS: i32 = 200000
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const init = (a: f64[], b: f64[]): void => {
  for (let i = 0; i < 16; i++) {
    a[i] = toF64(i + 1) * 0.125
    b[i] = toF64(16 - i) * 0.0625
  }
}

const multiplyMany = (a: f64[], b: f64[], out: f64[], iters: i32): void => {
  for (let n = 0; n < iters; n++) {
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        let s: f64 = 0.0
        for (let k = 0; k < 4; k++) {
          s += a[r * 4 + k] * b[k * 4 + c]
        }
        out[r * 4 + c] = s + toF64(n) * 0.0000001
      }
    }
    const t = a[0]
    a[0] = out[15]
    a[5] = t + out[10] * 0.000001
    b[0] += out[0] * 0.00000000001
    b[5] -= out[5] * 0.00000000001
  }
}

export const main = (): i32 => {
  const a = new Array<f64>(16)
  const b = new Array<f64>(16)
  const out = new Array<f64>(16)
  init(a, b)
  for (let i = 0; i < N_WARMUP; i++) {
    multiplyMany(a, b, out, N_ITERS)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    init(a, b)
    const t0 = nowMs()
    multiplyMany(a, b, out, N_ITERS)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(out), toI64(N_ITERS) * 16, 4, N_RUNS)
  return 0
}
