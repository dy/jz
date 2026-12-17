// matmul.nish.ts: nish port of matmul.js (same matrices, passes and checksum):
// dense C = A·Bᵀ with B stored transposed, each output a contiguous dot product.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 256
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Small-integer A and Bᵀ: products land in [-30, 30], so C is exact in f64.
const init = (A: f64[], Bt: f64[]): void => {
  for (let i = 0; i < A.length; i++) {
    A[i] = toF64((i % 13) - 6)
    Bt[i] = toF64(((i * 7) % 11) - 5)
  }
}

// C = A·Bᵀ. Inner loop is a contiguous dot over row i of A and row j of Bᵀ.
const matmul = (A: f64[], Bt: f64[], C: f64[]): void => {
  for (let i = 0; i < N; i++) {
    const ai = i * N
    for (let j = 0; j < N; j++) {
      const bj = j * N
      let s: f64 = 0.0
      for (let k = 0; k < N; k++) {
        s += A[ai + k] * Bt[bj + k]
      }
      C[ai + j] = s
    }
  }
}

export const main = (): i32 => {
  const A = new Array<f64>(N * N)
  const Bt = new Array<f64>(N * N)
  const C = new Array<f64>(N * N)
  init(A, Bt)
  for (let i = 0; i < N_WARMUP; i++) {
    matmul(A, Bt, C)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    matmul(A, Bt, C)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(C), toI64(N) * toI64(N) * toI64(N), 2, N_RUNS)
  return 0
}
