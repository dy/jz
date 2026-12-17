// gainclass.nish.ts: nish port of gainclass.js (same input, chain, runs and
// checksum): a class with an f64[] field and a scalar field, instances built in
// a loop, the hot loop a method called through an array of instances.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N_SAMPLES: i32 = 65536
const N_NODES: i32 = 8
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// XorShift32: deterministic per-target. Output is in [-1, 1).
const mkInput = (n: i32): f64[] => {
  const out = new Array<f64>(n)
  let s: u32 = 0x1234abcd
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    out[i] = (toF64(s) / 4294967296.0) * 2.0 - 1.0
  }
  return out
}

class Gain {
  buf: f64[]
  gain: f64

  constructor(n: i32, gain: f64) {
    this.buf = new Array<f64>(n)
    this.gain = gain
  }

  process(input: f64[]): f64[] {
    const b = this.buf
    const g = this.gain
    for (let i = 0; i < b.length; i++) {
      b[i] = input[i] * g
    }
    return b
  }
}

const mkChain = (n: i32, count: i32): Gain[] => {
  const nodes: Gain[] = []
  for (let k = 0; k < count; k++) {
    nodes.push(new Gain(n, 0.9 + toF64(k) * 0.01))
  }
  return nodes
}

// Hot path: every node scales the previous node's output.
const render = (input: f64[], nodes: Gain[]): f64[] => {
  let x = input
  for (let k = 0; k < nodes.length; k++) {
    x = nodes[k].process(x)
  }
  return x
}

const run = (): void => {
  const input = mkInput(N_SAMPLES)
  const nodes = mkChain(N_SAMPLES, N_NODES)

  for (let i = 0; i < N_WARMUP; i++) {
    render(input, nodes)
  }

  const samples = new Array<f64>(N_RUNS)
  let out = input
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    out = render(input, nodes)
    samples[i] = nowMs() - t0
  }

  printResult(medianUs(samples), checksumF64(out), toI64(N_SAMPLES), N_NODES, N_RUNS)
}

export const main = (): i32 => {
  run()
  return 0
}
