// spectral.js – the spectral norm of the infinite matrix A(i, j) = 1 / ((i + j)(i + j + 1) / 2
// + i + 1), its n×n corner by ten power iterations: every entry computed in the inner loop
// by a call, integer arithmetic turned into a division of doubles, summed against a
// Float64Array. The Computer Language Benchmarks Game's spectral-norm, Node.js #1 (Ian
// Osgood, modified by Isaac Gouy; revised BSD, Copyright (c) 2004-2008 Brent Fulgham,
// 2005-2025 Isaac Gouy), the program nish's bench/spectral.ts adapts
// (https://github.com/amritk/nish, MIT).
//
// The Benchmarks Game's program as it wrote it, its loops over `u.length`; a run takes
// n = 500 where nish's takes 3,000 and the Game's 5,500.
//
// Reports: median µs across N_RUNS, FNV-1a checksum at single precision (benchlib's
// checksumF64Near) over each run's norm and every value of u: its sums are of fractions,
// so a sum added in another order (lanes and accumulators, jz at 'speed') moves their
// last bits, which the hash leaves out, and nothing else.

import { checksumF64Near, medianUs, mix, printResult } from '../_lib/benchlib.js'

const N = 500
const N_RUNS = 21
const N_WARMUP = 5

const A = (i, j) => 1 / ((i + j) * (i + j + 1) / 2 + i + 1)

const Au = (u, v) => {
  for (let i = 0; i < u.length; ++i) {
    let t = 0
    for (let j = 0; j < u.length; ++j) t += A(i, j) * u[j]
    v[i] = t
  }
}

const Atu = (u, v) => {
  for (let i = 0; i < u.length; ++i) {
    let t = 0
    for (let j = 0; j < u.length; ++j) t += A(j, i) * u[j]
    v[i] = t
  }
}

const AtAu = (u, v, w) => {
  Au(u, w)
  Atu(w, v)
}

const norm = (u, v, w) => {
  for (let i = 0; i < u.length; ++i) u[i] = 1
  for (let i = 0; i < 10; ++i) {
    AtAu(u, v, w)
    AtAu(v, u, w)
  }
  let vBv = 0, vv = 0
  for (let i = 0; i < u.length; ++i) {
    vBv += u[i] * v[i]
    vv += v[i] * v[i]
  }
  return Math.sqrt(vBv / vv)
}

export let main = () => {
  const u = new Float64Array(N), v = new Float64Array(N), w = new Float64Array(N)
  const out = new Float64Array(1)
  for (let i = 0; i < N_WARMUP; i++) norm(u, v, w)

  let h = 0x811c9dc5 | 0
  const samples = new Float64Array(N_RUNS)
  for (let i = 0; i < N_RUNS; i++) {
    const t0 = performance.now()
    out[0] = norm(u, v, w)
    samples[i] = performance.now() - t0
    h = mix(h, checksumF64Near(out))
  }
  printResult(medianUs(samples), mix(h, checksumF64Near(u)) >>> 0, N * N, 40, N_RUNS)
}
