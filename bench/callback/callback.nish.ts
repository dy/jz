// callback.nish.ts: nish port of callback.js (same input, passes and checksum):
// `a.map(x => x * scale + i)` each pass, a new array, then a dense consumer.
// The arrow reads the pass number through a `const` (nish arrows read no `let`).

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 4096
const N_ITERS: i32 = 64
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const init = (): f64[] => {
  const a: f64[] = []
  for (let i = 0; i < N; i++) {
    a.push(toF64((i % 97) - 48))
  }
  return a
}

const runKernel = (a: f64[], scale: f64): u32 => {
  let h: u32 = 0x811c9dc5
  for (let i = 0; i < N_ITERS; i++) {
    const fi = toF64(i)
    const b = a.map((x) => x * scale + fi)
    for (let j = 0; j < b.length; j++) {
      h = mix(h, toU32(toI32(b[j])))
    }
  }
  return h
}

export const main = (): i32 => {
  const a = init()
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(a, 2.0)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(a, 2.0)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), 2, N_RUNS)
  return 0
}
