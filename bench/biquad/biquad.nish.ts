// biquad.nish.ts: nish port of biquad.js (same input, coefficients, passes and
// checksum): an 8-stage cascade of direct-form-1 biquads per sample,
// y = b0*x + b1*x1 + b2*x2 - a1*y1 - a2*y2, state and coefficients in flat f64 arrays.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N_SAMPLES: i32 = 480000 // 10 s @ 48 kHz mono
const N_STAGES: i32 = 8
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// XorShift32: deterministic per target. Output is in [-1, 1).
const mkInput = (n: i32): f64[] => {
  const out = new Array<f64>(n)
  let s: u32 = 0x1234abcd
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    out[i] = (toF64(s) / 4294967296.0) * 2.0 - 1.0
  }
  return out
}

// Stable lowpass-ish coeffs varied per stage so the optimizer can't fold the cascade.
// Layout: [b0, b1, b2, a1, a2] x N_STAGES.
const mkCoeffs = (n: i32): f64[] => {
  const out = new Array<f64>(n * 5)
  for (let i = 0; i < n; i++) {
    const c = i * 5
    out[c + 0] = 0.10 + toF64(i) * 0.001
    out[c + 1] = 0.20 - toF64(i) * 0.0005
    out[c + 2] = 0.10
    out[c + 3] = -1.50 + toF64(i) * 0.01
    out[c + 4] = 0.60 - toF64(i) * 0.005
  }
  return out
}

// Hot path. Scalar: vectorization left to the compiler.
const processCascade = (x: f64[], coeffs: f64[], state: f64[], nStages: i32, out: f64[]): void => {
  const n = x.length
  if (n > out.length) {
    panic("processCascade: out shorter than x")
  }
  for (let i = 0; i < n; i++) {
    let v = x[i]
    for (let s = 0; s < nStages; s++) {
      const c = s * 5
      const sb = s * 4
      const b0 = coeffs[c + 0]
      const b1 = coeffs[c + 1]
      const b2 = coeffs[c + 2]
      const a1 = coeffs[c + 3]
      const a2 = coeffs[c + 4]
      const x1 = state[sb + 0]
      const x2 = state[sb + 1]
      const y1 = state[sb + 2]
      const y2 = state[sb + 3]
      const y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
      state[sb + 0] = v
      state[sb + 1] = x1
      state[sb + 2] = y
      state[sb + 3] = y1
      v = y
    }
    out[i] = v
  }
}

const run = (): void => {
  const x = mkInput(N_SAMPLES)
  const coeffs = mkCoeffs(N_STAGES)
  const state = new Array<f64>(N_STAGES * 4)
  const out = new Array<f64>(N_SAMPLES)

  for (let i = 0; i < N_WARMUP; i++) {
    for (let j = 0; j < state.length; j++) {
      state[j] = 0.0
    }
    processCascade(x, coeffs, state, N_STAGES, out)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    for (let j = 0; j < state.length; j++) {
      state[j] = 0.0
    }
    const t0 = nowMs()
    processCascade(x, coeffs, state, N_STAGES, out)
    samples[i] = nowMs() - t0
  }

  printResult(medianUs(samples), checksumF64(out), toI64(N_SAMPLES), N_STAGES, N_RUNS)
}

export const main = (): i32 => {
  run()
  return 0
}
