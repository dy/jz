// entity.nish.ts: nish port of entity.js (same seed, integrator, frames and
// checksum): an array of {x, y, vx, vy} records, one contiguous block, updated
// in place. The XorShift32 closure `r` is a class with a `next` method.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 1 << 16 // 65,536 entities
const STEPS: i32 = 256 // frames integrated per run
const DT: f64 = 0.015625 // 1/64 s: exact in f64, keeps the cascade bit-stable
const G: f64 = -9.8 // gravity (units/s²)
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

interface Entity {
  x: f64
  y: f64
  vx: f64
  vy: f64
}

const mkEntities = (n: i32): Entity[] => {
  const ps: Entity[] = []
  const zero: f64 = 0.0 // a literal in an object property is an i32
  for (let i = 0; i < n; i++) {
    ps.push({ x: zero, y: zero, vx: zero, vy: zero })
  }
  return ps
}

// XorShift32 mapped to [-1, 1).
class Rng {
  s: u32 = 0x1234abcd

  next(): f64 {
    let s = this.s
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    this.s = s
    return (toF64(s) / 4294967296.0) * 2.0 - 1.0
  }
}

// Deterministic initial state, written in place.
const seedState = (ps: Entity[]): void => {
  const r = new Rng()
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i]
    p.x = r.next()
    p.y = r.next()
    p.vx = r.next()
    p.vy = r.next()
  }
}

// One integration frame: semi-implicit Euler, each entity updated in place.
const step = (ps: Entity[]): void => {
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i]
    const nvy = p.vy + G * DT
    p.x = p.x + p.vx * DT
    p.y = p.y + nvy * DT
    p.vy = nvy
  }
}

const run = (ps: Entity[]): void => {
  for (let f = 0; f < STEPS; f++) {
    step(ps)
  }
}

export const main = (): i32 => {
  const ps = mkEntities(N)

  for (let i = 0; i < N_WARMUP; i++) {
    seedState(ps)
    run(ps)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    seedState(ps)
    const t0 = nowMs()
    run(ps)
    samples[i] = nowMs() - t0
  }

  const px = new Array<f64>(N)
  const py = new Array<f64>(N)
  for (let i = 0; i < ps.length; i++) {
    px[i] = ps[i].x
    py[i] = ps[i].y
  }
  printResult(medianUs(samples), checksumF64(py) ^ checksumF64(px), toI64(N) * toI64(STEPS), STEPS, N_RUNS)
  return 0
}
