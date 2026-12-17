// sdf.nish.ts: nish port of sdf.js (same bitmap, passes and checksum): exact
// Euclidean distance transform (Felzenszwalb-Huttenlocher), columns then rows.
// The JS closure `rnd` over the XorShift32 state is a class with a u32 state.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const W: i32 = 384
const H: i32 = 384
const INF: f64 = 1e20
const N_ITERS: i32 = 4
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

class Rng {
  s: u32 = 0x77aa123

  next(): u32 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return s
  }
}

const buildBitmap = (bmp: u8[]): void => {
  const rnd = new Rng()
  for (let i = 0; i < bmp.length; i++) {
    bmp[i] = 0
  }
  for (let c = 0; c < 30; c++) {
    const cx = 20 + toI32(rnd.next() % toU32(W - 40))
    const cy = 20 + toI32(rnd.next() % toU32(H - 40))
    const r = 6 + toI32(rnd.next() % 25)
    const r2 = r * r
    const fill: u8 = c % 4 === 3 ? 0 : 1
    for (let y = cy - r; y <= cy + r; y++) {
      const dy = y - cy
      for (let x = cx - r; x <= cx + r; x++) {
        const dx = x - cx
        if (dx * dx + dy * dy <= r2) {
          bmp[y * W + x] = fill
        }
      }
    }
  }
}

// 1-D squared-distance transform of f[0..n) into d[0..n), scratch v (hull vertex
// positions, i32) and z (hull boundaries, f64 of length n+1)
const edt1d = (f: f64[], d: f64[], v: i32[], z: f64[], n: i32): void => {
  let k = 0
  v[0] = 0
  z[0] = -INF
  z[1] = INF
  for (let q = 1; q < n; q++) {
    let sMid = ((f[q] + toF64(q * q)) - (f[v[k]] + toF64(v[k] * v[k]))) / (2.0 * toF64(q) - 2.0 * toF64(v[k]))
    while (sMid <= z[k]) {
      k--
      sMid = ((f[q] + toF64(q * q)) - (f[v[k]] + toF64(v[k] * v[k]))) / (2.0 * toF64(q) - 2.0 * toF64(v[k]))
    }
    k++
    v[k] = q
    z[k] = sMid
    z[k + 1] = INF
  }
  k = 0
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < toF64(q)) {
      k++
    }
    const dq = q - v[k]
    d[q] = toF64(dq * dq) + f[v[k]]
  }
}

const transform = (bmp: u8[], dist: f64[], rowf: f64[], rowd: f64[], v: i32[], z: f64[]): void => {
  // seed: 0 on ink, INF on paper
  for (let i = 0; i < dist.length; i++) {
    dist[i] = bmp[i] === 1 ? 0.0 : INF
  }
  // columns
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      rowf[y] = dist[y * W + x]
    }
    edt1d(rowf, rowd, v, z, H)
    for (let y = 0; y < H; y++) {
      dist[y * W + x] = rowd[y]
    }
  }
  // rows
  for (let y = 0; y < H; y++) {
    const off = y * W
    for (let x = 0; x < W; x++) {
      rowf[x] = dist[off + x]
    }
    edt1d(rowf, rowd, v, z, W)
    for (let x = 0; x < W; x++) {
      dist[off + x] = rowd[x]
    }
  }
}

const runKernel = (bmp: u8[], dist: f64[], rowf: f64[], rowd: f64[], v: i32[], z: f64[]): void => {
  for (let it = 0; it < N_ITERS; it++) {
    transform(bmp, dist, rowf, rowd, v, z)
  }
}

export const main = (): i32 => {
  const bmp = new Array<u8>(W * H)
  const dist = new Array<f64>(W * H)
  const rowf = new Array<f64>(W > H ? W : H)
  const rowd = new Array<f64>(W > H ? W : H)
  const v = new Array<i32>(W > H ? W : H)
  const z = new Array<f64>((W > H ? W : H) + 1)
  buildBitmap(bmp)

  for (let i = 0; i < N_WARMUP; i++) {
    runKernel(bmp, dist, rowf, rowd, v, z)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    runKernel(bmp, dist, rowf, rowd, v, z)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(dist), toI64(W * H * N_ITERS), 2, N_RUNS)
  return 0
}
