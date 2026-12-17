// alpha.nish.ts: nish port of alpha.js (same images, opacity, passes and
// checksum): constant-opacity "over" blend of two RGBA8 images, per byte
// out = (src*A + dst*(255-A) + 127) >> 8 in i32 fixed point.

import { checksumU8, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const W: i32 = 512
const H: i32 = 512
const N: i32 = W * H * 4 // RGBA8
const A: i32 = 160 // source opacity, 0..255
const IA: i32 = 255 - A // dest weight
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic RGBA noise: XorShift32, identical per target.
const mkImage = (n: i32, seed: u32): u8[] => {
  const out = new Array<u8>(n)
  let s: u32 = seed
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    out[i] = toU8(s & 255)
  }
  return out
}

// Per-byte fixed-point blend: src[i]/dst[i] (u8) widen to i32 for the multiply,
// then the result narrows back to a byte.
const blend = (src: u8[], dst: u8[], out: u8[], n: i32): void => {
  if (n > out.length || n > src.length || n > dst.length) {
    panic("blend: buffer shorter than n")
  }
  for (let i = 0; i < n; i++) {
    out[i] = toU8((toI32(src[i]) * A + toI32(dst[i]) * IA + 127) >> 8)
  }
}

export const main = (): i32 => {
  const src = mkImage(N, 0x1234abcd)
  const dst = mkImage(N, 0x7e1f93b5)
  const out = new Array<u8>(N)
  for (let i = 0; i < N_WARMUP; i++) {
    blend(src, dst, out, N)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    blend(src, dst, out, N)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumU8(out), toI64(N), 1, N_RUNS)
  return 0
}
