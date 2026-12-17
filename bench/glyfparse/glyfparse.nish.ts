// glyfparse.nish.ts: nish port of glyfparse.js (same stream, glyphs, passes and
// checksum): TrueType glyf-style flag runs and coordinate deltas decoded to absolute
// positions. The JS closure `rnd` over `s` is a class XorShift with one method.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const NG: i32 = 600 // glyphs
const MAXPTS: i32 = 120
const STREAM_CAP: i32 = 1 << 19
const N_ITERS: i32 = 12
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

// flag bits (TrueType): 0x01 on-curve, 0x02 x-short, 0x04 y-short, 0x08 repeat,
// 0x10 x-same/positive, 0x20 y-same/positive
const buildStream = (stream: u8[], glyphOff: i32[], glyphPts: i32[]): i32 => {
  const rnd = new XorShift(0x8e1d3a5)
  let w = 0
  const flags = new Array<u8>(MAXPTS)
  for (let g = 0; g < NG; g++) {
    glyphOff[g] = w
    const np = 20 + toI32(rnd.next() % toU32(MAXPTS - 20 + 1))
    glyphPts[g] = np
    // decide per-point flags first
    for (let p = 0; p < np; p++) {
      const dxKind = rnd.next() % 3 // 0 short, 1 long, 2 same
      const dyKind = rnd.next() % 3
      let f = rnd.next() & 1 // on-curve
      if (dxKind === 0) {
        f |= ((rnd.next() & 1) << 4) | 0x02
      } else if (dxKind === 2) {
        f |= 0x10
      }
      if (dyKind === 0) {
        f |= ((rnd.next() & 1) << 5) | 0x04
      } else if (dyKind === 2) {
        f |= 0x20
      }
      flags[p] = toU8(f)
    }
    // write flags with REPEAT compression
    let p = 0
    while (p < np) {
      let run = 1
      while (p + run < np && flags[p + run] === flags[p] && run < 255) {
        run++
      }
      if (run > 1) {
        stream[w] = flags[p] | 0x08
        w++
        stream[w] = toU8(run - 1)
        w++
      } else {
        stream[w] = flags[p]
        w++
      }
      p += run
    }
    // x deltas
    for (let p2 = 0; p2 < np; p2++) {
      const f = flags[p2]
      if ((f & 0x02) !== 0) {
        stream[w] = toU8(rnd.next() % 256)
        w++
      } else if ((f & 0x10) === 0) {
        const d = rnd.next() & 0xffff
        stream[w] = toU8(d >>> 8)
        w++
        stream[w] = toU8(d & 255)
        w++
      }
    }
    // y deltas
    for (let p2 = 0; p2 < np; p2++) {
      const f = flags[p2]
      if ((f & 0x04) !== 0) {
        stream[w] = toU8(rnd.next() % 256)
        w++
      } else if ((f & 0x20) === 0) {
        const d = rnd.next() & 0xffff
        stream[w] = toU8(d >>> 8)
        w++
        stream[w] = toU8(d & 255)
        w++
      }
    }
  }
  return w
}

// decode every glyph: flags (expanding repeats), then x accumulation, then y
const parseAll = (stream: u8[], glyphOff: i32[], glyphPts: i32[], flagBuf: u8[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let g = 0; g < NG; g++) {
    let r = glyphOff[g]
    const np = glyphPts[g]
    let p = 0
    while (p < np) {
      const f = stream[r]
      r++
      flagBuf[p] = f
      p++
      if ((f & 0x08) !== 0) {
        let rep = stream[r]
        r++
        while (rep > 0) {
          flagBuf[p] = f
          p++
          rep--
        }
      }
    }
    let x = 0
    let onCount = 0
    for (let i = 0; i < np; i++) {
      const f = flagBuf[i]
      if ((f & 0x02) !== 0) {
        const d = toI32(stream[r])
        r++
        x = (f & 0x10) !== 0 ? x + d : x - d
      } else if ((f & 0x10) === 0) {
        const hi = toI32(stream[r])
        const lo = toI32(stream[r + 1])
        x = x + ((((hi << 8) | lo) << 16) >> 16)
        r += 2
      }
      h = mix(h, toU32(x))
      onCount += toI32(f & 1)
    }
    let y = 0
    for (let i = 0; i < np; i++) {
      const f = flagBuf[i]
      if ((f & 0x04) !== 0) {
        const d = toI32(stream[r])
        r++
        y = (f & 0x20) !== 0 ? y + d : y - d
      } else if ((f & 0x20) === 0) {
        const hi = toI32(stream[r])
        const lo = toI32(stream[r + 1])
        y = y + ((((hi << 8) | lo) << 16) >> 16)
        r += 2
      }
      h = mix(h, toU32(y))
    }
    h = mix(h, toU32(onCount))
  }
  return h
}

const runKernel = (stream: u8[], glyphOff: i32[], glyphPts: i32[], flagBuf: u8[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    h = mix(h, parseAll(stream, glyphOff, glyphPts, flagBuf))
  }
  return h
}

export const main = (): i32 => {
  const stream = new Array<u8>(STREAM_CAP)
  const glyphOff = new Array<i32>(NG)
  const glyphPts = new Array<i32>(NG)
  const flagBuf = new Array<u8>(MAXPTS)
  buildStream(stream, glyphOff, glyphPts)

  let acc: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    acc = mix(acc, runKernel(stream, glyphOff, glyphPts, flagBuf))
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    acc = mix(acc, runKernel(stream, glyphOff, glyphPts, flagBuf))
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), acc, toI64(NG) * toI64(N_ITERS), 1, N_RUNS)
  return 0
}
