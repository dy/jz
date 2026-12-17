// base64.nish.ts: nish port of base64.js (same buffer, alphabet, passes and
// checksum): table-driven Base64 encode + decode round-trip over a byte buffer,
// the round-trip match folded into the checksum.

import { checksumU8, medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 24576 // input bytes (3 * 8192: clean 3->4 packing, no padding)
const ENC_LEN: i32 = (N / 3) * 4 // encoded length
const N_ITERS: i32 = 64 // encode+decode passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Standard Base64 alphabet (A-Z a-z 0-9 + /) as char codes.
const buildEnc = (enc: u8[]): void => {
  let i = 0
  for (let c = 65; c <= 90; c++) {
    enc[i] = toU8(c) // A-Z
    i++
  }
  for (let c = 97; c <= 122; c++) {
    enc[i] = toU8(c) // a-z
    i++
  }
  for (let c = 48; c <= 57; c++) {
    enc[i] = toU8(c) // 0-9
    i++
  }
  enc[i] = 43 // +
  enc[i + 1] = 47 // /
}

const buildDec = (enc: u8[], dec: u8[]): void => {
  for (let i = 0; i < dec.length; i++) {
    dec[i] = 0
  }
  for (let i = 0; i < enc.length; i++) {
    dec[toI32(enc[i])] = toU8(i)
  }
}

const initBuf = (buf: u8[]): void => {
  let x: u32 = 0x12345678
  for (let i = 0; i < buf.length; i++) {
    x = x * 1103515245 + 12345
    buf[i] = toU8((x >>> 16) & 0xff)
  }
}

const encode = (src: u8[], n: i32, enc: u8[], out: u8[]): i32 => {
  let op = 0
  for (let i = 0; i + 3 <= n; i += 3) {
    const a = toI32(src[i])
    const b = toI32(src[i + 1])
    const c = toI32(src[i + 2])
    const k0 = a >>> 2
    const k1 = ((a & 3) << 4) | (b >>> 4)
    const k2 = ((b & 15) << 2) | (c >>> 6)
    const k3 = c & 63
    out[op] = enc[k0]
    out[op + 1] = enc[k1]
    out[op + 2] = enc[k2]
    out[op + 3] = enc[k3]
    op += 4
  }
  return op
}

const decode = (src: u8[], n: i32, dec: u8[], out: u8[]): i32 => {
  let op = 0
  for (let i = 0; i + 4 <= n; i += 4) {
    const a = toI32(dec[toI32(src[i])])
    const b = toI32(dec[toI32(src[i + 1])])
    const c = toI32(dec[toI32(src[i + 2])])
    const d = toI32(dec[toI32(src[i + 3])])
    out[op] = toU8(((a << 2) | (b >>> 4)) & 0xff)
    out[op + 1] = toU8((((b & 15) << 4) | (c >>> 2)) & 0xff)
    out[op + 2] = toU8((((c & 3) << 6) | d) & 0xff)
    op += 3
  }
  return op
}

const runKernel = (src: u8[], enc: u8[], dec: u8[], b64: u8[], back: u8[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    encode(src, N, enc, b64)
    decode(b64, ENC_LEN, dec, back)
    let ok: u32 = 1
    for (let i = 0; i < N; i++) {
      if (back[i] !== src[i]) {
        ok = 0
      }
    }
    h = mix(mix(h, checksumU8(b64)), ok)
    const j = it % N
    src[j] = src[j] + 1 // perturb so the codec can't be hoisted out of the loop
  }
  return h
}

export const main = (): i32 => {
  const src = new Array<u8>(N)
  const enc = new Array<u8>(64)
  const dec = new Array<u8>(256)
  const b64 = new Array<u8>(ENC_LEN)
  const back = new Array<u8>(N)
  buildEnc(enc)
  buildDec(enc, dec)
  initBuf(src)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(src, enc, dec, b64, back)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(src, enc, dec, b64, back)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), 1, N_RUNS)
  return 0
}
