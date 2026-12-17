// shapes.nish.ts: nish port of shapes.js (same record stream, passes and
// checksum): records of 8 shapes, a discriminated union of 8 interfaces tagged
// by `k` (an enum whose members are JS's 0..7); `measure` tests the tag.

import { wrappingAdd, wrappingMul, wrappingSub } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 14 // records
const NSHAPES: i32 = 8 // distinct record shapes
const N_ITERS: i32 = 48 // record-stream passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

enum K {
  Point,
  Circle,
  Rect,
  Line,
  Tri,
  Prism,
  Arc,
  Poly,
}

interface Point {
  readonly k: K.Point
  x: i32
  y: i32
}
interface Circle {
  readonly k: K.Circle
  r: i32
}
interface Rect {
  readonly k: K.Rect
  w: i32
  h: i32
}
interface Line {
  readonly k: K.Line
  x0: i32
  y0: i32
  x1: i32
  y1: i32
}
interface Tri {
  readonly k: K.Tri
  a: i32
  b: i32
  c: i32
}
interface Prism {
  readonly k: K.Prism
  w: i32
  h: i32
  d: i32
}
interface Arc {
  readonly k: K.Arc
  r: i32
  s: i32
}
interface Poly {
  readonly k: K.Poly
  n: i32
  s: i32
}

type Row = Point | Circle | Rect | Line | Tri | Prism | Arc | Poly

// Deterministic heterogeneous record stream: XorShift32 picks each record's
// variant and integer fields (masked small, so every product stays exact i32).
const initRows = (): Row[] => {
  const rows: Row[] = []
  let s: u32 = 0x1234abcd
  for (let i = 0; i < N; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    const k = toI32(s) & (NSHAPES - 1)
    const a = toI32((s >>> 3) & 1023)
    const b = toI32((s >>> 13) & 1023)
    const c = toI32((s >>> 23) & 511)
    if (k === 0) {
      const o: Point = { k: K.Point, x: a, y: b }
      rows.push(o)
    } else if (k === 1) {
      const o: Circle = { k: K.Circle, r: a }
      rows.push(o)
    } else if (k === 2) {
      const o: Rect = { k: K.Rect, w: a, h: b }
      rows.push(o)
    } else if (k === 3) {
      const o: Line = { k: K.Line, x0: a, y0: b, x1: c, y1: (a ^ b) & 511 }
      rows.push(o)
    } else if (k === 4) {
      const o: Tri = { k: K.Tri, a: a, b: b, c: c }
      rows.push(o)
    } else if (k === 5) {
      const o: Prism = { k: K.Prism, w: a, h: b, d: c }
      rows.push(o)
    } else if (k === 6) {
      const o: Arc = { k: K.Arc, r: a, s: b }
      rows.push(o)
    } else {
      const o: Poly = { k: K.Poly, n: c, s: b }
      rows.push(o)
    }
  }
  return rows
}

// One measure per variant: every access site here sees all 8 shapes.
const measure = (o: Row): i32 => {
  if (o.k === K.Point) {
    return wrappingAdd(o.x, o.y)
  } else if (o.k === K.Circle) {
    return wrappingMul(o.r, wrappingMul(o.r, 3))
  } else if (o.k === K.Rect) {
    return wrappingMul(o.w, o.h)
  } else if (o.k === K.Line) {
    const dx = wrappingSub(o.x1, o.x0)
    const dy = wrappingSub(o.y1, o.y0)
    return wrappingAdd(dx < 0 ? -dx : dx, dy < 0 ? -dy : dy)
  } else if (o.k === K.Tri) {
    return wrappingAdd(wrappingAdd(o.a, o.b), o.c)
  } else if (o.k === K.Prism) {
    return wrappingSub(wrappingMul(o.w, o.h), o.d)
  } else if (o.k === K.Arc) {
    return wrappingAdd(wrappingMul(o.r, o.s), o.r)
  }
  return wrappingMul(o.n, wrappingMul(o.s, o.s))
}

const runKernel = (rows: Row[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < N_ITERS; it++) {
    let sum: i32 = it
    for (let i = 0; i < rows.length; i++) {
      sum = wrappingAdd(sum, measure(rows[i]))
    }
    h = mix(h, toU32(sum))
  }
  return h
}

export const main = (): i32 => {
  const rows = initRows()
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(rows)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(rows)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(N_ITERS), NSHAPES, N_RUNS)
  return 0
}
