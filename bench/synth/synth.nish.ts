// synth.nish.ts: nish port of synth.js (same notes, envelope, filter and
// checksum): polynomial oscillator, ADSR envelope, biquad lowpass. The module
// array FREQS is built once in main and passed to render (module consts are scalars).

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const SR: f64 = 44100.0
const N_NOTES: i32 = 64
const NOTE_LEN: i32 = 8192
const N: i32 = N_NOTES * NOTE_LEN // 524288 samples (~11.9 s @ 44.1 kHz)
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// ADSR segment lengths (samples) and sustain level: linear segments.
const ATTACK: i32 = 400
const DECAY: i32 = 1600
const RELEASE: i32 = 2400
const SUSTAIN: f64 = 0.6

// Fixed stable lowpass biquad (direct form 1), coefficients as literals.
const B0: f64 = 0.0675
const B1: f64 = 0.135
const B2: f64 = 0.0675
const A1: f64 = -1.143
const A2: f64 = 0.412

// sin(2π·ph) for cycle-phase ph in [0,1), transcendental-free: octant reduction
// to [-π/4, π/4] + Taylor sin/cos polynomials (Horner).
const sinTau = (ph: f64): f64 => {
  const q = ph * 4.0
  const m = Math.floor(q + 0.5)
  const phi = (q - m) * 1.5707963267948966
  const p2 = phi * phi
  const sp = phi * (1.0 + p2 * (-0.16666666666666666 + p2 * (0.008333333333333333 + p2 * (-0.0001984126984126984 + p2 * (2.7557319223985893e-06 + p2 * -2.505210838544172e-08)))))
  const cp = 1.0 + p2 * (-0.5 + p2 * (0.041666666666666664 + p2 * (-0.001388888888888889 + p2 * (2.48015873015873e-05 + p2 * -2.7557319223985894e-07))))
  const r = toI32(m) & 3
  return r === 0 ? sp : r === 1 ? cp : r === 2 ? -sp : -cp
}

const render = (out: f64[], freqs: f64[]): void => {
  // biquad state, carried across notes
  let x1: f64 = 0.0
  let x2: f64 = 0.0
  let y1: f64 = 0.0
  let y2: f64 = 0.0
  for (let note = 0; note < N_NOTES; note++) {
    const fi = (note * 3 + 1) & 7
    const freq = freqs[fi] * (((note >> 2) & 1) !== 0 ? 2.0 : 1.0)
    const dph = freq / SR
    let ph: f64 = 0.0
    const off = note * NOTE_LEN
    for (let t = 0; t < NOTE_LEN; t++) {
      const env = t < ATTACK ? toF64(t) / toF64(ATTACK)
        : t < ATTACK + DECAY ? 1.0 - (1.0 - SUSTAIN) * toF64(t - ATTACK) / toF64(DECAY)
        : t < NOTE_LEN - RELEASE ? SUSTAIN
        : toF64(NOTE_LEN - t) / toF64(RELEASE) * SUSTAIN
      const s = sinTau(ph) * env
      ph += dph
      if (ph >= 1.0) {
        ph -= 1.0
      }
      const y = B0 * s + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2
      x2 = x1
      x1 = s
      y2 = y1
      y1 = y
      out[off + t] = y
    }
  }
}

export const main = (): i32 => {
  // C-major-ish note table (Hz)
  const freqs: f64[] = [261.63, 293.66, 329.63, 349.23, 392.0, 440.0, 493.88, 523.25]
  const out = new Array<f64>(N)
  for (let i = 0; i < N_WARMUP; i++) {
    render(out, freqs)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    render(out, freqs)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(out), toI64(N), N_NOTES, N_RUNS)
  return 0
}
