// aos.nish.ts: nish port of aos.js (same rows, passes and checksum): an array
// of {x, y, z} records, one contiguous block in nish, read field by field into
// three f64 columns.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 16384
const N_ITERS: i32 = 64
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

interface Row {
  x: f64
  y: f64
  z: f64
}

const initRows = (): Row[] => {
  const rows: Row[] = []
  for (let i = 0; i < N; i++) {
    rows.push({ x: toF64(i) * 0.5, y: toF64(i + 1), z: toF64((i & 7) - 3) })
  }
  return rows
}

const runKernel = (rows: Row[], xs: f64[], ys: f64[], zs: f64[]): void => {
  for (let r = 0; r < N_ITERS; r++) {
    for (let i = 0; i < rows.length; i++) {
      const p = rows[i]
      xs[i] = p.x + p.y * 0.25 + toF64(r)
      ys[i] = p.y - p.z * 0.5
      zs[i] = p.z + p.x * 0.125
    }
  }
}

export const main = (): i32 => {
  const rows = initRows()
  const xs = new Array<f64>(N)
  const ys = new Array<f64>(N)
  const zs = new Array<f64>(N)
  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(rows, xs, ys, zs)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(rows, xs, ys, zs)
    samples[i] = nowMs() - t0
  }
  const cs = checksumF64(xs) ^ checksumF64(ys) ^ checksumF64(zs)
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), 3, N_RUNS)
  return 0
}
