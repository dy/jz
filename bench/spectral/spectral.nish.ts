// spectral.nish.ts: nish port of spectral.js, A(i, j) as nish's own bench/spectral.ts
// writes it: the denominator in i32 arithmetic, exact as the JavaScript's doubles are
// (the largest product, 998 * 999, fits), then a division of f64s.

import { checksumF64Near, medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 500
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const A = (i: i32, j: i32): f64 => {
  const ij = i + j
  return 1.0 / toF64((ij * (ij + 1)) / 2 + i + 1)
}

const Au = (u: f64[], v: f64[]): void => {
  for (let i = 0; i < u.length; i++) {
    let t: f64 = 0.0
    for (let j = 0; j < u.length; j++) {
      t += A(i, j) * u[j]
    }
    v[i] = t
  }
}

const Atu = (u: f64[], v: f64[]): void => {
  for (let i = 0; i < u.length; i++) {
    let t: f64 = 0.0
    for (let j = 0; j < u.length; j++) {
      t += A(j, i) * u[j]
    }
    v[i] = t
  }
}

const AtAu = (u: f64[], v: f64[], w: f64[]): void => {
  Au(u, w)
  Atu(w, v)
}

const norm = (u: f64[], v: f64[], w: f64[]): f64 => {
  for (let i = 0; i < u.length; i++) {
    u[i] = 1.0
  }
  for (let i = 0; i < 10; i++) {
    AtAu(u, v, w)
    AtAu(v, u, w)
  }
  let vBv: f64 = 0.0
  let vv: f64 = 0.0
  for (let i = 0; i < u.length && i < v.length; i++) {
    vBv += u[i] * v[i]
    vv += v[i] * v[i]
  }
  return Math.sqrt(vBv / vv)
}

export const main = (): i32 => {
  const u = new Array<f64>(N)
  const v = new Array<f64>(N)
  const w = new Array<f64>(N)
  const out = new Array<f64>(1)
  for (let i = 0; i < N_WARMUP; i++) {
    norm(u, v, w)
  }

  let h: u32 = 2166136261
  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    out[0] = norm(u, v, w)
    samples[i] = nowMs() - t0
    h = mix(h, checksumF64Near(out))
  }
  printResult(medianUs(samples), mix(h, checksumF64Near(u)), toI64(N * N), 40, N_RUNS)
  return 0
}
