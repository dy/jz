// wordcount.nish.ts: nish port of wordcount.js (same words, tokens, probes and
// checksum): token-frequency counting over a skewed word stream. The JS object
// with computed string keys is a nish Map<string, i32> (nish has no dynamic keys).

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const NWORDS: i32 = 512 // distinct words in the vocabulary
const N: i32 = 1 << 14 // tokens per pass
const NPROBES: i32 = 64 // fixed lookups folded into the checksum
const N_ITERS: i32 = 16 // passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic vocabulary: 512 words of 3-8 lowercase chars from XorShift32,
// identical per target.
const buildWords = (): string[] => {
  const words: string[] = []
  let s: u32 = 0x1234abcd
  for (let i = 0; i < NWORDS; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    const len = 3 + toI32((s >>> 8) % 6)
    let w = ""
    let x: u32 = s
    for (let j = 0; j < len; j++) {
      x = x * 0x9e3779b1 + toU32(j)
      w = w + String.fromCharCode(97 + toI32((x >>> 16) % 26))
    }
    words.push(w)
  }
  return words
}

// Skewed token stream: half the traffic hits 16 hot words (Zipf-ish),
// the rest spreads over the whole vocabulary.
const fillTokens = (toks: i32[]): void => {
  let s: u32 = 0x2545f491
  for (let i = 0; i < toks.length; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    toks[i] = (s & 8) === 0 ? toI32((s >>> 4) & 15) : toI32((s >>> 4) & toU32(NWORDS - 1))
  }
}

const runKernel = (words: string[], toks: i32[], probes: string[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < N_ITERS; it++) {
    const counts = new Map<string, i32>()
    for (let i = 0; i < toks.length; i++) {
      const w = words[toks[i]]
      counts.set(w, (counts.get(w) ?? 0) + 1)
    }
    for (let j = 0; j < probes.length; j++) {
      h = mix(h, toU32(counts.get(probes[j]) ?? 0))
    }
  }
  return h
}

export const main = (): i32 => {
  const words = buildWords()
  const toks = new Array<i32>(N)
  fillTokens(toks)
  // Probe every 8th word plus 8 absent keys: a missing count reads 0.
  const probes: string[] = []
  for (let j = 0; j < NPROBES - 8; j++) {
    const k = (j * 8) & (NWORDS - 1)
    probes.push(words[k])
  }
  for (let j = 0; j < 8; j++) {
    probes.push(`zz${j}`)
  }
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(words, toks, probes)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(words, toks, probes)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), NWORDS, N_RUNS)
  return 0
}
