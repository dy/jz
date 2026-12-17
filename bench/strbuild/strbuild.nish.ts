// strbuild.nish.ts: nish port of strbuild.js (same rows, passes and checksum):
// each record formatted as an `id,name,value\n` line and its bytes folded. The line
// is a template literal (nish refuses string + number); NAMES is built in main and
// passed to runKernel (a nish module constant is a number or a string, not an array).

import { wrappingAdd } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 4096 // rows per pass
const N_ITERS: i32 = 4 // passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic row stream: XorShift32, identical per target; low bits pick
// the name, the rest is the (signed) value column.
const fill = (code: i32[], vals: i32[]): void => {
  let s: u32 = 0x1234abcd
  for (let i = 0; i < code.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    code[i] = toI32(s & 15)
    vals[i] = toI32(s) >> 4
  }
}

const runKernel = (code: i32[], vals: i32[], names: string[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < N_ITERS; it++) {
    for (let i = 0; i < N; i++) {
      const line = `${i},${names[code[i]]},${wrappingAdd(vals[i], it)}\n`
      for (let j = 0; j < line.length; j++) {
        h = mix(h, toU32(line.charCodeAt(j)))
      }
    }
  }
  return h
}

export const main = (): i32 => {
  // Small name table: the string field of each row.
  const NAMES: string[] = ["alpha", "bravo", "carol", "delta", "echo", "fox", "golf", "hotel",
    "india", "jazz", "kilo", "lima", "mike", "nova", "oscar", "papa"]
  const code = new Array<i32>(N)
  const vals = new Array<i32>(N)
  fill(code, vals)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(code, vals, NAMES)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(code, vals, NAMES)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), 3, N_RUNS)
  return 0
}
