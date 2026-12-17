// hash.nish.ts: nish port of hash.js (same buffer, seed, passes and checksum):
// MurmurHash3 x86_32 over a byte buffer, body only, the multiply/rotate/xor
// chain in u32 (JS's Math.imul and `| 0` wrapping).

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 16384 // buffer length in bytes (multiple of 4: no murmur tail)
const N_ITERS: i32 = 700 // hash passes over the whole buffer per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const C1: u32 = 0xcc9e2d51
const C2: u32 = 0x1b873593
const SEED: u32 = 0x9747b28c

const initBuf = (buf: u8[]): void => {
  let x: u32 = 0x12345678
  for (let i = 0; i < buf.length; i++) {
    x = x * 1103515245 + 12345
    buf[i] = toU8((x >>> 16) & 0xff)
  }
}

// MurmurHash3 x86_32, body-only (N is a multiple of 4, so no tail bytes).
const murmur3 = (buf: u8[], n: i32, seed: u32): u32 => {
  let h = seed
  for (let i = 0; i + 4 <= n; i += 4) {
    let k = toU32(buf[i]) | (toU32(buf[i + 1]) << 8) | (toU32(buf[i + 2]) << 16) | (toU32(buf[i + 3]) << 24)
    k = k * C1
    k = (k << 15) | (k >>> 17)
    k = k * C2
    h ^= k
    h = (h << 13) | (h >>> 19)
    h = h * 5 + 0xe6546b64
  }
  h ^= toU32(n)
  h ^= h >>> 16
  h = h * 0x85ebca6b
  h ^= h >>> 13
  h = h * 0xc2b2ae35
  h ^= h >>> 16
  return h
}

const runKernel = (buf: u8[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    h = mix(h, murmur3(buf, N, SEED))
    const j = it % N
    buf[j] = buf[j] + 1 // perturb so the hash can't be hoisted out of the loop
  }
  return h
}

export const main = (): i32 => {
  const buf = new Array<u8>(N)
  initBuf(buf)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(buf)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(buf)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), 1, N_RUNS)
  return 0
}
