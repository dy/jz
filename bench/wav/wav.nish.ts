// wav.nish.ts: nish port of wav.js (same signal, header, passes and checksum):
// PCM-16 WAV encode, each f64 sample clamped, scaled, truncated toward zero and
// packed little-endian behind a 44-byte RIFF/WAVE header.

import { checksumU8, medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 131072 // mono samples
const SR: i32 = 44100 // sample rate
const HDR: i32 = 44 // RIFF/WAVE/fmt /data header bytes
const BYTES: i32 = HDR + N * 2
const N_ITERS: i32 = 16 // encode passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic pseudo-signal in ~[-1.2, 1.2): XorShift32 floats, slightly
// over-unity so ~17% of samples exercise the clamp rails.
const mkSamples = (s: f64[]): void => {
  let x: u32 = 0x1234abcd
  for (let i = 0; i < s.length; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    s[i] = ((toF64(x) / 4294967296.0) * 2.0 - 1.0) * 1.2
  }
}

const writeU32 = (b: u8[], off: i32, v: i32): void => {
  b[off] = toU8(v & 0xff)
  b[off + 1] = toU8((v >>> 8) & 0xff)
  b[off + 2] = toU8((v >>> 16) & 0xff)
  b[off + 3] = toU8((v >>> 24) & 0xff)
}

const writeU16 = (b: u8[], off: i32, v: i32): void => {
  b[off] = toU8(v & 0xff)
  b[off + 1] = toU8((v >>> 8) & 0xff)
}

const encode = (samples: f64[], n: i32, out: u8[]): i32 => {
  const dataBytes = n * 2
  out[0] = 82 // "RIFF"
  out[1] = 73
  out[2] = 70
  out[3] = 70
  writeU32(out, 4, 36 + dataBytes)
  out[8] = 87 // "WAVE"
  out[9] = 65
  out[10] = 86
  out[11] = 69
  out[12] = 102 // "fmt "
  out[13] = 109
  out[14] = 116
  out[15] = 32
  writeU32(out, 16, 16) // fmt chunk size
  writeU16(out, 20, 1) // PCM
  writeU16(out, 22, 1) // mono
  writeU32(out, 24, SR)
  writeU32(out, 28, SR * 2) // byte rate (sr * blockAlign)
  writeU16(out, 32, 2) // block align
  writeU16(out, 34, 16) // bits per sample
  out[36] = 100 // "data"
  out[37] = 97
  out[38] = 116
  out[39] = 97
  writeU32(out, 40, dataBytes)
  let op = HDR
  for (let i = 0; i < n; i++) {
    let v = samples[i] * 32767.0
    if (v > 32767.0) {
      v = 32767.0
    } else if (v < -32768.0) {
      v = -32768.0
    }
    const u = toI32(v) & 0xffff // truncate toward zero, keep low 16 bits
    out[op] = toU8(u & 0xff)
    out[op + 1] = toU8((u >>> 8) & 0xff)
    op += 2
  }
  return op
}

const runKernel = (samples: f64[], out: u8[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    encode(samples, N, out)
    h = mix(h, checksumU8(out))
    const j = it % N
    samples[j] = -samples[j] // perturb so the encode can't be hoisted out of the loop
  }
  return h
}

export const main = (): i32 => {
  const samples = new Array<f64>(N)
  const out = new Array<u8>(BYTES)
  mkSamples(samples)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(samples, out)
  }

  const s = new Array<f64>(N_RUNS)
  for (let i = 0; i < s.length; i++) {
    const t0 = nowMs()
    cs = runKernel(samples, out)
    s[i] = nowMs() - t0
  }
  printResult(medianUs(s), cs, toI64(N) * toI64(N_ITERS), 1, N_RUNS)
  return 0
}
