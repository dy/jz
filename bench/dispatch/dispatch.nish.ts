// dispatch.nish.ts: nish port of dispatch.js (same stream, operators, passes and
// checksum): one data-indexed call through a table of 8 function references.
// The table is built in main and passed down (a module const holds no reference).

import { wrappingAdd, wrappingMul, wrappingSub } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 14 // opcode stream length
const NOPS: i32 = 8 // distinct operators in the table
const N_ITERS: i32 = 48 // stream passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

type Op = (x: i32, k: i32) => i32

const opAdd = (x: i32, k: i32): i32 => wrappingAdd(x, k)
const opXor = (x: i32, k: i32): i32 => x ^ k
const opMul = (x: i32, k: i32): i32 => wrappingMul(x, k | 1)
const opRsub = (x: i32, k: i32): i32 => wrappingSub(k, x)
const opShr = (x: i32, k: i32): i32 => x ^ (x >>> 7) ^ k
const opM31 = (x: i32, k: i32): i32 => wrappingAdd(wrappingSub(x << 5, x), k)
const opRot = (x: i32, k: i32): i32 => ((x << 13) | (x >>> 19)) ^ k
const opAnd = (x: i32, k: i32): i32 => (x & k) ^ (x >>> 11)

// Deterministic unpredictable opcode/operand stream: XorShift32, identical per
// target; low 3 bits pick the operator, the rest is the operand.
const fill = (code: i32[], ks: i32[]): void => {
  let s: i32 = 0x1234abcd
  for (let i = 0; i < code.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    code[i] = s & (NOPS - 1)
    ks[i] = s >> 3
  }
}

const runKernel = (ops: Op[], code: i32[], ks: i32[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < N_ITERS; it++) {
    let x = wrappingAdd(0x2545f491, it)
    for (let i = 0; i < code.length; i++) {
      x = ops[code[i]](x, ks[i])
    }
    h = mix(h, toU32(x))
  }
  return h
}

export const main = (): i32 => {
  const ops: Op[] = [opAdd, opXor, opMul, opRsub, opShr, opM31, opRot, opAnd]
  const code = new Array<i32>(N)
  const ks = new Array<i32>(N)
  fill(code, ks)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(ops, code, ks)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(ops, code, ks)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), NOPS, N_RUNS)
  return 0
}
