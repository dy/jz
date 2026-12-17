// immutable.nish.ts: nish port of immutable.js (same particles, steps, runs and
// checksum): every step stores a fresh {x, y, vx, vy} record into each slot;
// in nish the array of records is one block, so the store writes the slot.

import { wrappingAdd, wrappingMul } from "nish:unsafe"
import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const N: i32 = 4096 // particles
const STEPS: i32 = 32 // steps per pass (one fresh object per particle per step)
const LIM: i32 = 1023 // box bound
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

interface Particle {
  x: i32
  y: i32
  vx: i32
  vy: i32
}

// Deterministic initial state: XorShift32 positions in [0, LIM], velocities
// in [-8, 8] forced nonzero, identical per target.
const initParticles = (): Particle[] => {
  const ps: Particle[] = []
  let s: u32 = 0x1234abcd
  for (let i = 0; i < N; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    const vx = toI32((s >>> 4) & 15) - 8
    const vy = toI32((s >>> 8) & 15) - 8
    ps.push({
      x: toI32(s >>> 12) & LIM,
      y: toI32(s >>> 20) & LIM,
      vx: vx === 0 ? 1 : vx,
      vy: vy === 0 ? 1 : vy,
    })
  }
  return ps
}

const runKernel = (ps: Particle[]): u32 => {
  let h: u32 = 0x811c9dc5
  for (let it = 0; it < STEPS; it++) {
    let sum: i32 = it
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i]
      const nx = wrappingAdd(p.x, p.vx)
      const ny = wrappingAdd(p.y, p.vy)
      const hitX = nx < 0 || nx > LIM
      const hitY = ny < 0 || ny > LIM
      const x = hitX ? p.x : nx
      const y = hitY ? p.y : ny
      const vx = hitX ? -p.vx : p.vx
      const vy = hitY ? -p.vy : p.vy
      ps[i] = { x: x, y: y, vx: vx, vy: vy }
      sum = wrappingAdd(wrappingAdd(sum, x), wrappingMul(y, 31))
    }
    h = mix(h, toU32(sum))
  }
  return h
}

export const main = (): i32 => {
  let cs: u32 = 0
  // Fresh particle set per run: the kernel mutates the array, so timing runs
  // must not compound each other's motion.
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(initParticles())
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const ps = initParticles()
    const t0 = nowMs()
    cs = runKernel(ps)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(N) * toI64(STEPS), 1, N_RUNS)
  return 0
}
