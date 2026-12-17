// setops.nish.ts: nish port of setops.js (same corpus, comparisons and checksum):
// near-duplicate detection with nish's Set<string>. Restated: the module-level
// generator is one XorShift passed to the builders, the result literal is a class,
// and `new Set(xs)` (refused in nish) is an empty Set filled by add in a loop.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const NWORDS: i32 = 1024
const NSTOP: i32 = 32 // the most common words are stop words
const NDOCS: i32 = 256
const WINDOW: i32 = 8 // documents compared after each one
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

class XorShift {
  s: u32

  constructor(seed: u32) {
    this.s = seed
  }

  next(): u32 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return s
  }
}

class Comparison {
  vocab: i32
  score: i32
  dupes: i32
  diff: i32

  constructor(vocab: i32, score: i32, dupes: i32, diff: i32) {
    this.vocab = vocab
    this.score = score
    this.dupes = dupes
    this.diff = diff
  }
}

const buildWords = (rnd: XorShift): string[] => {
  const words: string[] = []
  for (let i = 0; i < NWORDS; i++) {
    const len = 3 + toI32(rnd.next() % 7)
    let w = ""
    for (let j = 0; j < len; j++) {
      w = w + String.fromCharCode(97 + toI32(rnd.next() % 26))
    }
    words.push(`${w}${i}`)
  }
  return words
}

// a word index skewed toward common words: the minimum of two uniform draws
const pick = (rnd: XorShift): i32 => {
  const a = toI32(rnd.next() % toU32(NWORDS))
  const b = toI32(rnd.next() % toU32(NWORDS))
  return a < b ? a : b
}

const buildDocs = (words: string[], rnd: XorShift): string[][] => {
  const docs: string[][] = []
  for (let d = 0; d < NDOCS; d++) {
    const doc: string[] = []
    if (d % 8 === 7) {
      const prev = docs[d - 1]
      for (let k = 0; k < prev.length; k++) {
        doc.push(rnd.next() % 10 === 0 ? words[pick(rnd)] : prev[k])
      }
    } else {
      const len = 24 + toI32(rnd.next() % 73)
      for (let k = 0; k < len; k++) {
        doc.push(words[pick(rnd)])
      }
    }
    docs.push(doc)
  }
  return docs
}

const compare = (docs: string[][], stopWords: string[]): Comparison => {
  const stop = new Set<string>()
  for (const w of stopWords) {
    stop.add(w)
  }
  const vocab = new Set<string>()
  const sets: Set<string>[] = []
  for (let d = 0; d < docs.length; d++) {
    const doc = docs[d]
    const s = new Set<string>()
    for (let k = 0; k < doc.length; k++) {
      const w = doc[k]
      if (!stop.has(w)) {
        s.add(w)
      }
    }
    for (const w of s) {
      vocab.add(w)
    }
    sets.push(s)
  }
  let score = 0
  let dupes = 0
  let diff = 0
  for (let i = 0; i < sets.length; i++) {
    const a = sets[i]
    for (let j = i + 1; j <= i + WINDOW && j < sets.length; j++) {
      const b = sets[j]
      const small = a.size < b.size ? a : b
      const large = small === a ? b : a
      let inter = 0
      for (const w of small) {
        if (large.has(w)) {
          inter++
        }
      }
      const union = a.size + b.size - inter
      const jac = union === 0 ? 0 : (inter * 1000) / union
      score += jac
      if (jac >= 600) {
        dupes++
        const onlyA = new Set<string>()
        for (const w of a) {
          onlyA.add(w)
        }
        for (const w of b) {
          onlyA.delete(w)
        }
        const onlyB = new Set<string>()
        for (const w of b) {
          onlyB.add(w)
        }
        for (const w of a) {
          onlyB.delete(w)
        }
        diff += onlyA.size + onlyB.size
      }
    }
  }
  return new Comparison(vocab.size, score, dupes, diff)
}

export const main = (): i32 => {
  const rnd = new XorShift(0x6d2b79f5)
  const words = buildWords(rnd)
  const docs = buildDocs(words, rnd)
  const stopWords = words.slice(0, NSTOP)
  let r: Comparison | null = null
  for (let i = 0; i < N_WARMUP; i++) {
    r = compare(docs, stopWords)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    r = compare(docs, stopWords)
    samples[i] = nowMs() - t0
  }
  if (r === null) {
    return 1
  }
  const cs = mix(mix(mix(mix(0x811c9dc5, toU32(r.vocab)), toU32(r.score)), toU32(r.dupes)), toU32(r.diff))
  printResult(medianUs(samples), cs, toI64(NDOCS), 3, N_RUNS)
  return 0
}
