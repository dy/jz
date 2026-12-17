// raytrace.nish.ts: nish port of raytrace.js (same scene, light, framebuffer
// and checksum): one primary ray per pixel, closest hit over eight spheres,
// Lambert diffuse plus ambient into an f64 framebuffer.

import { checksumF64, medianUs, nowMs, printResult } from "../_lib/bench.nish"

const W: i32 = 384
const H: i32 = 384
const NS: i32 = 8 // sphere count
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Scene built from integer arithmetic, so every target gets the identical f64 bits.
const buildScene = (sx: f64[], sy: f64[], sz: f64[], sr: f64[], cr: f64[], cg: f64[], cb: f64[]): void => {
  for (let i = 0; i < NS; i++) {
    sx[i] = toF64((i % 3) - 1) * 2.2
    sy[i] = toF64(toI32(i / 3) - 1) * 1.6
    sz[i] = -5.0 - toF64(i) * 1.3
    sr[i] = 0.7 + toF64(i % 4) * 0.18
    cr[i] = 0.30 + toF64(i % 5) * 0.14
    cg[i] = 0.25 + toF64(i % 3) * 0.24
    cb[i] = 0.40 + toF64(i % 7) * 0.08
  }
}

const render = (
  fb: f64[],
  sx: f64[],
  sy: f64[],
  sz: f64[],
  sr: f64[],
  cr: f64[],
  cg: f64[],
  cb: f64[],
  lx: f64,
  ly: f64,
  lz: f64,
): void => {
  for (let py = 0; py < H; py++) {
    const sv = 1.0 - (toF64(py) + 0.5) / toF64(H) * 2.0 // screen y in [-1, 1)
    for (let px = 0; px < W; px++) {
      const su = (toF64(px) + 0.5) / toF64(W) * 2.0 - 1.0 // screen x in [-1, 1)
      // primary ray direction (camera at origin, looking down -z), normalized
      let dx = su
      let dy = sv
      let dz: f64 = -1.0
      const dinv = 1.0 / Math.sqrt(dx * dx + dy * dy + dz * dz)
      dx = dx * dinv
      dy = dy * dinv
      dz = dz * dinv

      let tBest: f64 = 1e30
      let hit = -1
      for (let s = 0; s < NS; s++) {
        const ox = -sx[s] // origin(0) - center
        const oy = -sy[s]
        const oz = -sz[s]
        const b = ox * dx + oy * dy + oz * dz
        const c = ox * ox + oy * oy + oz * oz - sr[s] * sr[s]
        const disc = b * b - c
        if (disc > 0.0) {
          const t = -b - Math.sqrt(disc)
          if (t > 0.001 && t < tBest) {
            tBest = t
            hit = s
          }
        }
      }

      let r: f64 = 0.0
      let g: f64 = 0.0
      let bl: f64 = 0.0
      if (hit >= 0) {
        const hx = dx * tBest
        const hy = dy * tBest
        const hz = dz * tBest
        let nx = hx - sx[hit]
        let ny = hy - sy[hit]
        let nz = hz - sz[hit]
        const ninv = 1.0 / Math.sqrt(nx * nx + ny * ny + nz * nz)
        nx = nx * ninv
        ny = ny * ninv
        nz = nz * ninv
        let diff = nx * lx + ny * ly + nz * lz
        if (diff < 0.0) {
          diff = 0.0
        }
        const shade = 0.15 + 0.85 * diff // ambient + diffuse
        r = cr[hit] * shade
        g = cg[hit] * shade
        bl = cb[hit] * shade
      }
      const o = (py * W + px) * 3
      fb[o] = r
      fb[o + 1] = g
      fb[o + 2] = bl
    }
  }
}

export const main = (): i32 => {
  const sx = new Array<f64>(NS)
  const sy = new Array<f64>(NS)
  const sz = new Array<f64>(NS)
  const sr = new Array<f64>(NS)
  const cr = new Array<f64>(NS)
  const cg = new Array<f64>(NS)
  const cb = new Array<f64>(NS)
  buildScene(sx, sy, sz, sr, cr, cg, cb)
  const fb = new Array<f64>(W * H * 3)
  // normalize the light direction (-0.6, 1.0, 0.5) at runtime
  const llen = 1.0 / Math.sqrt(0.6 * 0.6 + 1.0 * 1.0 + 0.5 * 0.5)
  const lx = -0.6 * llen
  const ly = 1.0 * llen
  const lz = 0.5 * llen

  for (let i = 0; i < N_WARMUP; i++) {
    render(fb, sx, sy, sz, sr, cr, cg, cb, lx, ly, lz)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    render(fb, sx, sy, sz, sr, cr, cg, cb, lx, ly, lz)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), checksumF64(fb), toI64(W * H), NS, N_RUNS)
  return 0
}
