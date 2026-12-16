// stackvm.js – a stack machine's fetch-decode-execute loop over plain arrays:
// the program, the stack and the memory are arrays of numbers, each instruction
// a case of one switch, and a jump's target is read from the program itself.
// tsn's bench/vm/main.ts (https://github.com/typenoon/tsn at 46cdf39, MIT or
// Apache-2.0), the plain-array twin of `vm`, which keeps its program and its
// registers in typed arrays: here only the literal says an element is an
// integer, and the index of the next read is an element of the array it reads.
//
// tsn's machine, program and loop as it wrote them, types removed. The
// harness's timing (median of N_RUNS runs after N_WARMUP) replaces the
// process's wall time; a run is 3,000 rounds of the program where tsn's is
// 30,000, plus the run's index, so no two runs are one call.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over every run's total
// (its low 32 bits, then the rest).

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const ROUNDS = 3000
const N_RUNS = 21
const N_WARMUP = 5

// Instructions: 0 PUSH imm, 1 ADD, 2 MUL, 3 DUP, 4 SWAP, 5 DROP, 6 LOAD addr,
// 7 STORE addr, 8 JNZ addr, 9 SUB, 10 HALT, 11 JMP addr, 12 JLT addr (pop b,
// pop a, jump if a<b), 13 JGT addr (pop b, pop a, jump if a>b)
function run(prog, rounds) {
  const st = []
  for (let k = 0; k < 8; k++) st.push(0)
  const mem = []
  for (let k = 0; k < 4; k++) mem.push(0)
  let total = 0
  for (let r = 0; r < rounds; r++) {
    let sp = 0
    let pc = 0
    while (pc < prog.length) {
      const op = prog[pc]
      pc = pc + 1
      switch (op) {
        case 0: {
          st[sp] = prog[pc]
          pc = pc + 1
          sp = sp + 1
          break
        }
        case 1: {
          sp = sp - 1
          st[sp - 1] = st[sp - 1] + st[sp]
          break
        }
        case 2: {
          sp = sp - 1
          st[sp - 1] = st[sp - 1] * st[sp]
          break
        }
        case 3: {
          st[sp] = st[sp - 1]
          sp = sp + 1
          break
        }
        case 4: {
          const t = st[sp - 1]
          st[sp - 1] = st[sp - 2]
          st[sp - 2] = t
          break
        }
        case 5: {
          sp = sp - 1
          break
        }
        case 6: {
          st[sp] = mem[prog[pc]]
          pc = pc + 1
          sp = sp + 1
          break
        }
        case 7: {
          sp = sp - 1
          mem[prog[pc]] = st[sp]
          pc = pc + 1
          break
        }
        case 8: {
          sp = sp - 1
          if (st[sp] !== 0) pc = prog[pc]
          else pc = pc + 1
          break
        }
        case 9: {
          sp = sp - 1
          st[sp - 1] = st[sp - 1] - st[sp]
          break
        }
        case 10: {
          pc = prog.length
          break
        }
        case 11: {
          pc = prog[pc]
          break
        }
        case 12: {
          sp = sp - 2
          if (st[sp] < st[sp + 1]) pc = prog[pc]
          else pc = pc + 1
          break
        }
        case 13: {
          sp = sp - 2
          if (st[sp] > st[sp + 1]) pc = prog[pc]
          else pc = pc + 1
          break
        }
        default: {
          pc = prog.length
          break
        }
      }
    }
    total += mem[1]
  }
  return total
}

// fact = 5! = 120 is placed into mem[0] first; mem[1] is the accumulator; mem[2]
// is the loop variable, counting down from 200: each pass adds fact*i*i.
const prog = [
  0, 1, 0, 2, 2, 0, 3, 2, 0, 4, 2, 0, 5, 2, 7, 0,
  0, 0, 7, 1,
  0, 200, 7, 2,
  6, 0, 6, 2, 2, 6, 2, 2, 6, 1, 1, 7, 1,
  6, 2, 0, 1, 9, 7, 2,
  6, 2, 0, 0, 13, 24,
  10,
]

export let main = () => {
  for (let i = 0; i < N_WARMUP; i++) run(prog, ROUNDS + i)

  let h = 0x811c9dc5 | 0
  const samples = new Float64Array(N_RUNS)
  for (let i = 0; i < N_RUNS; i++) {
    const t0 = performance.now()
    const total = run(prog, ROUNDS + i)
    samples[i] = performance.now() - t0
    h = mix(mix(h, total), total / 4294967296)
  }
  printResult(medianUs(samples), h >>> 0, ROUNDS, prog.length, N_RUNS)
}
