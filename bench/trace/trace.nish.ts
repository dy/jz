// trace.nish.ts: nish port of trace.js (same bitmap, passes and checksum): square
// tracing with chain codes. The JS closure `rnd` is a class with a u32 state, the
// hash state is u32 throughout, and traceLoop copies its `nc` parameter to a local.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const W: i32 = 512
const H: i32 = 512
const N_ITERS: i32 = 4
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5
const MAXCODES: i32 = 1 << 18

class Rng {
  s: u32 = 0x51ce7a3

  next(): u32 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return s
  }
}

// bitmap: union of deterministic circles (xorshift placement), islands and punched
// lakes, so the tracer meets outer and inner contours; 1px empty frame guaranteed
const buildBitmap = (bmp: u8[]): void => {
  const rnd = new Rng()
  for (let i = 0; i < bmp.length; i++) {
    bmp[i] = 0
  }
  for (let c = 0; c < 42; c++) {
    const cx = 44 + toI32(rnd.next() % toU32(W - 88))
    const cy = 44 + toI32(rnd.next() % toU32(H - 88))
    const r = 8 + toI32(rnd.next() % 33)
    const r2 = r * r
    const fill: u8 = c % 5 === 4 ? 0 : 1 // every 5th circle punches a lake
    for (let y = cy - r; y <= cy + r; y++) {
      const dy = y - cy
      for (let x = cx - r; x <= cx + r; x++) {
        const dx = x - cx
        if (dx * dx + dy * dy <= r2) {
          bmp[y * W + x] = fill
        }
      }
    }
  }
}

// square tracing from (sx,sy) entering northward: on ink turn left, on paper turn
// right, then step. dx/dy per dir: 0=E 1=S 2=W 3=N. Marks traced ink in `visited`.
const traceLoop = (bmp: u8[], visited: u8[], codes: u8[], nc0: i32, sx: i32, sy: i32): i32 => {
  let nc = nc0
  let x = sx
  let y = sy
  let dir = 3 // entered heading north
  let steps = 0
  while (steps < MAXCODES) {
    const inside = x >= 0 && x < W && y >= 0 && y < H && bmp[y * W + x] === 1
    if (inside) {
      visited[y * W + x] = 1
      dir = (dir + 3) & 3 // turn left
    } else {
      dir = (dir + 1) & 3 // turn right
    }
    if (nc < MAXCODES) {
      codes[nc] = toU8(dir)
      nc++
    }
    if (dir === 0) {
      x++
    } else if (dir === 1) {
      y++
    } else if (dir === 2) {
      x--
    } else {
      y--
    }
    steps++
    if (x === sx && y === sy && dir === 3) {
      break
    }
  }
  return nc
}

const traceAll = (bmp: u8[], visited: u8[], codes: u8[]): u32 => {
  let nc = 0
  let h: u32 = 0
  for (let i = 0; i < visited.length; i++) {
    visited[i] = 0
  }
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      // boundary start: ink with paper to the west, not already traced
      if (bmp[y * W + x] === 1 && bmp[y * W + x - 1] === 0 && visited[y * W + x] === 0) {
        const start = nc
        nc = traceLoop(bmp, visited, codes, nc, x, y)
        h = mix(h, toU32(nc - start))
      }
    }
  }
  return mix(h, toU32(nc))
}

const runKernel = (bmp: u8[], visited: u8[], codes: u8[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    h = mix(h, traceAll(bmp, visited, codes))
  }
  return h
}

export const main = (): i32 => {
  const bmp = new Array<u8>(W * H)
  const visited = new Array<u8>(W * H)
  const codes = new Array<u8>(MAXCODES)
  buildBitmap(bmp)

  let acc: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    acc = mix(acc, runKernel(bmp, visited, codes))
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    acc = mix(acc, runKernel(bmp, visited, codes))
    samples[i] = nowMs() - t0
  }
  let h: u32 = 0x811c9dc5
  h = mix(h, acc)
  for (let i = 0; i < codes.length; i += 64) {
    h = mix(h, toU32(codes[i]))
  }
  printResult(medianUs(samples), h, toI64(W * H * N_ITERS), 1, N_RUNS)
  return 0
}
