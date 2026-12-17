// mandelbrot.nish.ts: nish port of mandelbrot.js (same grid, iteration cap and
// checksum): escape-time iteration of z := z² + c per pixel, the count per
// pixel in a u32 buffer.

import { checksumU32, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const W: i32 = 256
const H: i32 = 256
const MAX_ITER: i32 = 256
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Plotting region covering the full set + escape annulus.
const X0: f64 = -2.0
const X1: f64 = 0.5
const Y0: f64 = -1.25
const Y1: f64 = 1.25

const render = (out: u32[]): void => {
  const dx = (X1 - X0) / toF64(W)
  const dy = (Y1 - Y0) / toF64(H)
  for (let py = 0; py < H; py++) {
    const cy = Y0 + toF64(py) * dy
    for (let px = 0; px < W; px++) {
      const cx = X0 + toF64(px) * dx
      let zx: f64 = 0.0
      let zy: f64 = 0.0
      let i = 0
      while (i < MAX_ITER) {
        const x2 = zx * zx
        const y2 = zy * zy
        if (x2 + y2 > 4.0) {
          break
        }
        zy = 2.0 * zx * zy + cy
        zx = x2 - y2 + cx
        i++
      }
      out[py * W + px] = toU32(i)
    }
  }
}

export const main = (): i32 => {
  const out = new Array<u32>(W * H)

  for (let i = 0; i < N_WARMUP; i++) {
    render(out)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    render(out)
    samples[i] = nowMs() - t0
  }

  printResult(medianUs(samples), checksumU32(out), toI64(W * H), MAX_ITER, N_RUNS)
  return 0
}
