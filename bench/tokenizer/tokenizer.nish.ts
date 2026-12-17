// tokenizer.nish.ts: nish port of tokenizer.js (same source, prefixes and checksum):
// a branch-heavy lexer folding numbers, identifier starts and punctuation into a
// hash. The JS 0/1 flags `inNumber` and `inIdent` are booleans (nish has no truthiness).

import { wrappingAdd, wrappingMul } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const BASE: string = "let alpha_12 = beta + 12345; if (alpha_12 >= 99) { total = total + alpha_12; }\n"
const N_REPEAT: i32 = 512
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

const makeSource = (): string => {
  let s = ""
  for (let i = 0; i < N_REPEAT; i++) {
    s = s + BASE
  }
  return s
}

const isAlpha = (c: i32): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95

const scan = (src: string, len: i32): u32 => {
  let h: u32 = 0x811c9dc5
  let number = 0
  let inNumber = false
  let inIdent = false
  let tokens = 0
  for (let i = 0; i < len; i++) {
    const c = src.charCodeAt(i)
    if (c >= 48 && c <= 57) {
      number = wrappingAdd(wrappingMul(number, 10), c - 48)
      inNumber = true
    } else {
      if (inNumber) {
        h = mix(h, toU32(number))
        tokens++
        number = 0
        inNumber = false
      }
      if (isAlpha(c)) {
        if (!inIdent) {
          h = mix(h, toU32(c))
          tokens++
        }
        inIdent = true
      } else {
        if (c > 32) {
          h = mix(h, toU32(c))
          tokens++
        }
        inIdent = false
      }
    }
  }
  if (inNumber) {
    h = mix(h, toU32(number))
    tokens++
  }
  h = mix(h, toU32(tokens))
  return h
}

export const main = (): i32 => {
  const src = makeSource()
  const n = src.length
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = scan(src, n - (i & 7))
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = scan(src, n - (i & 7))
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(n), 5, N_RUNS)
  return 0
}
