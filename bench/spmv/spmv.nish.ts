// spmv.nish.ts: nish port of spmv.js (same CSR matrix, vector, passes and
// checksum): y = A·x with the indirect gather x[col[k]]. The JS closure `next`
// over the XorShift32 state is a class with a u32 state.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const ROWS: i32 = 4096
const NPR: i32 = 16 // nonzeros per row
const NNZ: i32 = ROWS * NPR
const N_ITERS: i32 = 80 // SpMV passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

class Rng {
  s: u32 = 0x1234abcd

  next(): u32 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return s
  }
}

// Build a deterministic CSR matrix (fixed nonzeros/row) + dense x from one
// XorShift32 stream. rowPtr is the regular [0, NPR, 2·NPR, ...] partition.
const build = (rowPtr: i32[], colIdx: i32[], values: f64[], x: f64[]): void => {
  const rng = new Rng()
  for (let r = 0; r <= ROWS; r++) {
    rowPtr[r] = r * NPR
  }
  for (let k = 0; k < NNZ; k++) {
    colIdx[k] = toI32(rng.next() % toU32(ROWS))
    values[k] = toF64(toI32(rng.next() % 9) - 4) // small int in [-4, 4]
  }
  for (let i = 0; i < ROWS; i++) {
    x[i] = toF64(toI32(rng.next() % 7) - 3) // small int in [-3, 3]
  }
}

const spmv = (rowPtr: i32[], colIdx: i32[], values: f64[], x: f64[], y: f64[]): void => {
  for (let r = 0; r < ROWS; r++) {
    let sum: f64 = 0.0
    const end = rowPtr[r + 1]
    for (let k = rowPtr[r]; k < end; k++) {
      sum += values[k] * x[colIdx[k]]
    }
    y[r] = sum
  }
}

const runKernel = (rowPtr: i32[], colIdx: i32[], values: f64[], x: f64[], y: f64[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    spmv(rowPtr, colIdx, values, x, y)
    for (let i = 0; i < ROWS; i++) {
      x[i] = x[i] + 1.0 // bounded integer drift: each pass distinct, all products stay exact
    }
  }
}

export const main = (): i32 => {
  const rowPtr = new Array<i32>(ROWS + 1)
  const colIdx = new Array<i32>(NNZ)
  const values = new Array<f64>(NNZ)
  const x = new Array<f64>(ROWS)
  const y = new Array<f64>(ROWS)
  build(rowPtr, colIdx, values, x)
  for (let i = 0; i < N_WARMUP; i++) {
    build(rowPtr, colIdx, values, x)
    runKernel(rowPtr, colIdx, values, x, y)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    build(rowPtr, colIdx, values, x)
    const t0 = nowMs()
    runKernel(rowPtr, colIdx, values, x, y)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(y), toI64(NNZ) * toI64(N_ITERS), 2, N_RUNS)
  return 0
}
