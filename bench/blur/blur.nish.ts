// blur.nish.ts: nish port of blur.js (same image, radius, passes and checksum):
// separable edge-clamped box blur of an RGBA8 image, horizontal then vertical.
// The JS `(sum / win) | 0` on a non-negative sum is the i32 division here.

import { checksumU8, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const W: i32 = 512
const H: i32 = 512
const R: i32 = 4 // blur radius: 9-tap window per axis
const WIN: i32 = 2 * R + 1
const N: i32 = W * H * 4
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic RGBA noise: XorShift32 bytes, identical per target.
const mkImage = (n: i32): u8[] => {
  const out = new Array<u8>(n)
  let s: u32 = 0x1234abcd
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    out[i] = toU8(s & 255)
  }
  return out
}

// Horizontal box blur: each output pixel = mean of [x-R, x+R], edge-clamped.
const hblur = (src: u8[], dst: u8[], w: i32, h: i32, r: i32): void => {
  const win = 2 * r + 1
  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      let sr = 0
      let sg = 0
      let sb = 0
      let sa = 0
      for (let k = -r; k <= r; k++) {
        let xi = x + k
        if (xi < 0) {
          xi = 0
        } else if (xi >= w) {
          xi = w - 1
        }
        const p = (row + xi) << 2
        sr += toI32(src[p])
        sg += toI32(src[p + 1])
        sb += toI32(src[p + 2])
        sa += toI32(src[p + 3])
      }
      const o = (row + x) << 2
      dst[o] = toU8(sr / win)
      dst[o + 1] = toU8(sg / win)
      dst[o + 2] = toU8(sb / win)
      dst[o + 3] = toU8(sa / win)
    }
  }
}

// Vertical box blur: each output pixel = mean of [y-R, y+R], edge-clamped.
const vblur = (src: u8[], dst: u8[], w: i32, h: i32, r: i32): void => {
  const win = 2 * r + 1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sr = 0
      let sg = 0
      let sb = 0
      let sa = 0
      for (let k = -r; k <= r; k++) {
        let yi = y + k
        if (yi < 0) {
          yi = 0
        } else if (yi >= h) {
          yi = h - 1
        }
        const p = (yi * w + x) << 2
        sr += toI32(src[p])
        sg += toI32(src[p + 1])
        sb += toI32(src[p + 2])
        sa += toI32(src[p + 3])
      }
      const o = (y * w + x) << 2
      dst[o] = toU8(sr / win)
      dst[o + 1] = toU8(sg / win)
      dst[o + 2] = toU8(sb / win)
      dst[o + 3] = toU8(sa / win)
    }
  }
}

export const main = (): i32 => {
  const img = mkImage(N)
  const tmp = new Array<u8>(N)
  const out = new Array<u8>(N)
  for (let i = 0; i < N_WARMUP; i++) {
    hblur(img, tmp, W, H, R)
    vblur(tmp, out, W, H, R)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    hblur(img, tmp, W, H, R)
    vblur(tmp, out, W, H, R)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumU8(out), toI64(W) * toI64(H), WIN, N_RUNS)
  return 0
}
