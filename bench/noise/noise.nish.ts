// noise.nish.ts: nish port of noise.js (same permutation table, grid, octaves
// and checksum): 2-D Perlin gradient noise summed over five octaves of fBm.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const W: i32 = 256
const H: i32 = 256
const OCT: i32 = 5 // fBm octaves
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Permutation table (512 = 256 doubled), built by a deterministic XorShift
// Fisher-Yates shuffle of 0..255.
const buildPerm = (perm: i32[]): void => {
  for (let i = 0; i < 256; i++) {
    perm[i] = i
  }
  let s: u32 = 0x1234abcd
  for (let i = 255; i > 0; i--) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    const j = toI32(s % toU32(i + 1))
    const t = perm[i]
    perm[i] = perm[j]
    perm[j] = t
  }
  for (let i = 0; i < 256; i++) {
    perm[256 + i] = perm[i]
  }
}

const fade = (t: f64): f64 => t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
const lerp = (a: f64, b: f64, t: f64): f64 => a + t * (b - a)

// 2-D gradient: low 2 bits of the hash select one of four diagonal gradients.
const grad = (hash: i32, x: f64, y: f64): f64 => {
  const h = hash & 3
  const u = (h & 1) === 0 ? x : -x
  const v = (h & 2) === 0 ? y : -y
  return u + v
}

const perlin = (perm: i32[], x: f64, y: f64): f64 => {
  const xi = Math.floor(x)
  const yi = Math.floor(y)
  const xf = x - xi
  const yf = y - yi
  const X = toI32(xi) & 255
  const Y = toI32(yi) & 255
  const u = fade(xf)
  const v = fade(yf)
  const aa = perm[perm[X] + Y]
  const ab = perm[perm[X] + Y + 1]
  const ba = perm[perm[X + 1] + Y]
  const bb = perm[perm[X + 1] + Y + 1]
  const x1 = lerp(grad(aa, xf, yf), grad(ba, xf - 1.0, yf), u)
  const x2 = lerp(grad(ab, xf, yf - 1.0), grad(bb, xf - 1.0, yf - 1.0), u)
  return lerp(x1, x2, v)
}

const fbm = (perm: i32[], x: f64, y: f64): f64 => {
  let sum: f64 = 0.0
  let amp: f64 = 0.5
  let freq: f64 = 1.0
  for (let o = 0; o < OCT; o++) {
    sum = sum + amp * perlin(perm, x * freq, y * freq)
    freq = freq * 2.0
    amp = amp * 0.5
  }
  return sum
}

const render = (perm: i32[], field: f64[]): void => {
  for (let py = 0; py < H; py++) {
    const y = toF64(py) * 0.03125 // /32: smooth coordinate
    for (let px = 0; px < W; px++) {
      const x = toF64(px) * 0.03125
      field[py * W + px] = fbm(perm, x, y)
    }
  }
}

export const main = (): i32 => {
  const perm = new Array<i32>(512)
  buildPerm(perm)
  const field = new Array<f64>(W * H)
  for (let i = 0; i < N_WARMUP; i++) {
    render(perm, field)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    render(perm, field)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(field), toI64(W * H), OCT, N_RUNS)
  return 0
}
