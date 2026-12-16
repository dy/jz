// nbodyaos.js – an n-body step over an array of records: 40 bodies, each a
// plain seven-field object, every pair's softened gravity summed into three
// plain arrays, then a symplectic Euler update of each body in place. tsn's
// bench/nbody/main.ts (https://github.com/typenoon/tsn at 46cdf39, MIT or
// Apache-2.0), the array-of-records twin of `nbody`, which keeps the same
// state in seven Float64Array columns: here the inner loop reads two records'
// fields through the array's elements.
//
// tsn's program as it wrote it, types removed, its top level one function
// (the generator's seed stays the module's, set again each run). The harness's
// timing (median of N_RUNS runs after N_WARMUP) replaces the process's wall
// time; a run is 4,000 steps where tsn's is 40,000.
//
// Reports: median µs across N_RUNS, FNV-1a checksum over what tsn's program
// prints of every run: the total, kinetic and potential energy, each times
// 1e6 and floored.

import { medianUs, mix, printResult } from '../_lib/benchlib.js'

const NB = 40
const STEPS = 4000
const DT = 0.001
const SOFT = 0.01
const G = 1.0
const N_RUNS = 21
const N_WARMUP = 5

let seed = 42
function rnd() {
  seed = (seed * 48271) % 2147483647
  return seed / 2147483647
}

const once = (h) => {
  seed = 42
  const bodies = []
  for (let i = 0; i < NB; i++) {
    const b = {
      x: rnd() * 2 - 1,
      y: rnd() * 2 - 1,
      z: rnd() * 2 - 1,
      vx: (rnd() - 0.5) * 0.1,
      vy: (rnd() - 0.5) * 0.1,
      vz: (rnd() - 0.5) * 0.1,
      mass: 0.5 + rnd(),
    }
    bodies.push(b)
  }

  // Acceleration buffer reused across steps to avoid allocating every step
  const ax = []
  const ay = []
  const az = []
  for (let i = 0; i < NB; i++) {
    ax.push(0)
    ay.push(0)
    az.push(0)
  }

  for (let s = 0; s < STEPS; s++) {
    for (let i = 0; i < NB; i++) {
      const bi = bodies[i]
      let sx = 0
      let sy = 0
      let sz = 0
      for (let j = 0; j < NB; j++) {
        if (i !== j) {
          const bj = bodies[j]
          const dx = bj.x - bi.x
          const dy = bj.y - bi.y
          const dz = bj.z - bi.z
          const d2 = dx * dx + dy * dy + dz * dz + SOFT
          const inv = 1 / (d2 * Math.sqrt(d2))
          sx += dx * inv * bj.mass
          sy += dy * inv * bj.mass
          sz += dz * inv * bj.mass
        }
      }
      ax[i] = sx * G
      ay[i] = sy * G
      az[i] = sz * G
    }
    for (let i = 0; i < NB; i++) {
      const b = bodies[i]
      b.vx = b.vx + ax[i] * DT
      b.vy = b.vy + ay[i] * DT
      b.vz = b.vz + az[i] * DT
      b.x = b.x + b.vx * DT
      b.y = b.y + b.vy * DT
      b.z = b.z + b.vz * DT
    }
  }

  let ke = 0
  let pe = 0
  for (let i = 0; i < NB; i++) {
    const b = bodies[i]
    ke += 0.5 * b.mass * (b.vx * b.vx + b.vy * b.vy + b.vz * b.vz)
    for (let j = i + 1; j < NB; j++) {
      const c = bodies[j]
      const dx = c.x - b.x
      const dy = c.y - b.y
      const dz = c.z - b.z
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz + SOFT)
      pe -= (b.mass * c.mass) / d
    }
  }

  const energy = ke + pe
  return mix(mix(mix(h, Math.floor(energy * 1000000)), Math.floor(ke * 1000000)), Math.floor(pe * 1000000))
}

export let main = () => {
  for (let i = 0; i < N_WARMUP; i++) once(0)

  let h = 0x811c9dc5 | 0
  const samples = new Float64Array(N_RUNS)
  for (let i = 0; i < N_RUNS; i++) {
    const t0 = performance.now()
    h = once(h)
    samples[i] = performance.now() - t0
  }
  printResult(medianUs(samples), h >>> 0, NB * NB * STEPS, STEPS, N_RUNS)
}
