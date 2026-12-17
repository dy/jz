// crc32.nish.ts: nish port of crc32.js (same buffer, table, passes and
// checksum): table-driven reflected CRC-32 over a byte buffer, the buffer
// perturbed after every pass.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 16384
const N_ITERS: i32 = 220
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5
const POLY: u32 = 0xedb88320

const buildTable = (table: u32[]): void => {
  for (let n = 0; n < table.length; n++) {
    let c: u32 = toU32(n)
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? POLY ^ (c >>> 1) : c >>> 1
    }
    table[n] = c
  }
}

const initBuf = (buf: u8[]): void => {
  let x: u32 = 0x12345678
  for (let i = 0; i < buf.length; i++) {
    x = x * 1103515245 + 12345
    buf[i] = toU8((x >>> 16) & 0xff)
  }
}

const crc32 = (buf: u8[], table: u32[]): u32 => {
  let c: u32 = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = table[toI32((c ^ toU32(buf[i])) & 0xff)] ^ (c >>> 8)
  }
  return c ^ 0xffffffff
}

const runKernel = (buf: u8[], table: u32[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    h = mix(h, crc32(buf, table))
    const j = it % N
    buf[j] = buf[j] + 1 // perturb the buffer so the CRC can't be hoisted out of the loop
  }
  return h
}

export const main = (): i32 => {
  const buf = new Array<u8>(N)
  const table = new Array<u32>(256)
  buildTable(table)
  initBuf(buf)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(buf, table)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(buf, table)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), 1, N_RUNS)
  return 0
}
