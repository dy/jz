// vm.nish.ts: nish port of vm.js (same program, runs and checksum): a
// fetch-decode-dispatch loop over an if/else chain, running an integer mixing
// recurrence from a register program held in an i32 code array.

import { wrappingAdd, wrappingMul, wrappingSub } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

// Opcodes: LOADI=0, MULI=1, ADDI=2, XORSHR=3, DEC=4, JNZ=5, HALT=6. Each
// instruction is three i32 cells: [op, a, b] (a=register, b=immediate/target).
const STEPS: i32 = 1 << 14 // inner loop trip count baked into the program
const NINSTR: i32 = 8 // instructions in the program
const N_ITERS: i32 = 64 // program runs per kernel pass
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// The program: r0 = seed; repeat STEPS times { r0 = (r0*A + C) ; r0 ^= r0>>>16 };
// the JNZ at instruction 6 loops back to instruction 2 until r1 hits zero.
const buildProgram = (code: i32[]): void => {
  const p: i32[] = [
    0, 0, 0, //            0 LOADI r0, seed   (b patched per run)
    0, 1, STEPS, //        1 LOADI r1, STEPS
    1, 0, 1103515245, //   2 MULI  r0, A
    2, 0, 12345, //        3 ADDI  r0, C
    3, 0, 16, //           4 XORSHR r0, 16
    4, 1, 0, //            5 DEC   r1
    5, 1, 2, //            6 JNZ   r1, 2
    6, 0, 0, //            7 HALT
  ]
  for (let i = 0; i < p.length; i++) {
    code[i] = p[i]
  }
}

const run = (code: i32[], reg: i32[]): i32 => {
  let pc = 0
  while (pc < NINSTR) {
    const o = pc * 3
    const op = code[o]
    const a = code[o + 1]
    const b = code[o + 2]
    if (op === 0) {
      reg[a] = b
      pc = pc + 1
    } else if (op === 1) {
      reg[a] = wrappingMul(reg[a], b)
      pc = pc + 1
    } else if (op === 2) {
      reg[a] = wrappingAdd(reg[a], b)
      pc = pc + 1
    } else if (op === 3) {
      reg[a] = reg[a] ^ (reg[a] >>> b)
      pc = pc + 1
    } else if (op === 4) {
      reg[a] = wrappingSub(reg[a], 1)
      pc = pc + 1
    } else if (op === 5) {
      if (reg[a] !== 0) {
        pc = b
      } else {
        pc = pc + 1
      }
    } else {
      pc = NINSTR
    }
  }
  return reg[0]
}

const runKernel = (code: i32[], reg: i32[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < N_ITERS; it++) {
    code[2] = 0x12345678 + it // patch the seed immediate -> non-hoistable
    h = mix(h, toU32(run(code, reg)))
  }
  return h
}

export const main = (): i32 => {
  const code = new Array<i32>(NINSTR * 3)
  const reg = new Array<i32>(4)
  buildProgram(code)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(code, reg)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(code, reg)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(STEPS) * toI64(N_ITERS), NINSTR, N_RUNS)
  return 0
}
