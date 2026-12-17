// lz.nish.ts: nish port of lz.js (same input, format, passes and checksum):
// LZSS greedy longest-match compress over a sliding window, then a byte-exact
// inflate, the round-trip match folded into the checksum.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 4096 // input bytes
const WINDOW: i32 = 1024 // max match distance (distance-1 fits 10 of 12 bits)
const MIN_MATCH: i32 = 3
const MAX_MATCH: i32 = 18 // length - MIN_MATCH fits 4 bits (0..15)
const CAP: i32 = N * 2 + 64 // compressed buffer headroom (incompressible worst case)
const N_ITERS: i32 = 5 // compress+inflate passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic, compressible input: an LCG byte stream with injected
// back-copies from the recent past, so real matches of varied length appear.
const initBuf = (buf: u8[]): void => {
  let x: u32 = 0x12345678
  for (let i = 0; i < buf.length; i++) {
    x = x * 1103515245 + 12345
    if (i > 64 && (x & 0x70) === 0) {
      const back = 1 + toI32((x >>> 8) & 63)
      buf[i] = buf[i - back]
    } else {
      buf[i] = toU8((x >>> 16) & 0xff)
    }
  }
}

const compress = (src: u8[], n: i32, out: u8[]): i32 => {
  let op = 0
  let ip = 0
  while (ip < n) {
    const ctrlPos = op
    op++
    let ctrl = 0
    for (let b = 0; b < 8 && ip < n; b++) {
      let start = ip - WINDOW
      if (start < 0) {
        start = 0
      }
      let maxLen = n - ip
      if (maxLen > MAX_MATCH) {
        maxLen = MAX_MATCH
      }
      let bestLen = 0
      let bestDist = 0
      // Scan nearest-first (j descending) so the first match of a given length
      // wins (the smallest distance), making ties deterministic.
      for (let j = ip - 1; j >= start; j--) {
        let len = 0
        while (len < maxLen && src[j + len] === src[ip + len]) {
          len++
        }
        if (len > bestLen) {
          bestLen = len
          bestDist = ip - j
          if (len >= maxLen) {
            break
          }
        }
      }
      if (bestLen >= MIN_MATCH) {
        ctrl |= 1 << b
        const code = ((bestDist - 1) << 4) | (bestLen - MIN_MATCH)
        out[op] = toU8((code >>> 8) & 0xff)
        out[op + 1] = toU8(code & 0xff)
        op += 2
        ip += bestLen
      } else {
        out[op] = src[ip]
        op++
        ip++
      }
    }
    out[ctrlPos] = toU8(ctrl)
  }
  return op
}

const inflate = (inp: u8[], clen: i32, dst: u8[]): i32 => {
  let ip = 0
  let op = 0
  while (ip < clen) {
    const ctrl = toI32(inp[ip])
    ip++
    for (let b = 0; b < 8 && ip < clen; b++) {
      if ((ctrl & (1 << b)) !== 0) {
        const code = (toI32(inp[ip]) << 8) | toI32(inp[ip + 1])
        ip += 2
        const dist = (code >>> 4) + 1
        const len = (code & 0x0f) + MIN_MATCH
        for (let k = 0; k < len; k++) {
          dst[op] = dst[op - dist] // byte-by-byte so overlapping (run) matches work
          op++
        }
      } else {
        dst[op] = inp[ip]
        op++
        ip++
      }
    }
  }
  return op
}

const runKernel = (src: u8[], comp: u8[], dec: u8[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    const clen = compress(src, N, comp)
    const dlen = inflate(comp, clen, dec)
    let ok: u32 = dlen === N ? 1 : 0
    for (let i = 0; i < N; i++) {
      if (dec[i] !== src[i]) {
        ok = 0
      }
    }
    h = mix(h, toU32(clen))
    for (let i = 0; i < clen; i++) {
      h = mix(h, toU32(comp[i]))
    }
    h = mix(h, ok)
    const j = it % N
    src[j] = src[j] + 1 // perturb so the compress can't be hoisted out of the loop
  }
  return h
}

export const main = (): i32 => {
  const src = new Array<u8>(N)
  const comp = new Array<u8>(CAP)
  const dec = new Array<u8>(N)
  initBuf(src)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(src, comp, dec)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(src, comp, dec)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), 1, N_RUNS)
  return 0
}
