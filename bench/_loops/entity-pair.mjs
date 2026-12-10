// Records of four numbers {x, y, vx, vy} in a plain array, built and moved 32 steps in place (entity's shape; the
// records packed at a stride of 32 bytes as in jz's build of entity, the step loop written out 4 records a round).
// As written, jz reads vy alone and builds the pair (vx, vy') a lane at a time: `f64.load` vy, `global.get` G*DT,
// `f64.add`, `v128.load` (x, y), `v128.load64_zero` vx, `f64x2.replace_lane 1`, then `f64x2.mul; f64x2.add;
// v128.store` and `f64.store` vy: three loads and two stores a record. The second spelling adds zero to vx beside
// vy's step: `v128.load` (vx, vy), `f64x2.add` of a constant pair held in a local, `v128.store` (vx, vy), then
// `v128.load` (x, y) and the pair read back by `v128.load` from the store just made, `f64x2.mul; f64x2.add;
// v128.store`: three loads (one forwarded from a store of the same width) and two stores, no lane built. Besides
// the lane building it changes the constant's home (a register, not a global) and stores vx back; the Rust rival's
// form (two loads, the pair kept in a register, `extract_lane` for vy) is no spelling of jz's today. vx is never
// -0 here, so `vx + 0` is vx and the answers agree. 2 MB of records, as entity's.
// If the second spelling is faster on x64 by more than 5% and entity-const.mjs's second is not, the lane-built pair
// is a cause of entity's gap.
const run = (step) => `const ps = []
for (let i = 0; i < N; i++) ps.push({ x: 0, y: 0, vx: 0, vy: 0 })
let s = 7
const r = () => { s = (Math.imul(s, 1664525) + 1013904223) | 0; return (s >>> 0) / 4294967296 * 2 - 1 }
for (let i = 0; i < ps.length; i++) { const p = ps[i]; p.x = r(); p.y = r(); p.vx = r(); p.vy = r() }
for (let f = 0; f < STEPS; f++) for (let i = 0; i < ps.length; i++) { const p = ps[i]; ${step} }
let t = 0
for (let i = 0; i < N; i += 997) t += ps[i].x + ps[i].y
return t`
export default {
  n: 65536 * 32, reps: 4,
  pre: `const N = 65536, STEPS = 32, DT = 0.015625, G = -9.8`,
  kernels: {
    'nvy = p.vy + G * DT; p.vy = nvy': run('const nvy = p.vy + G * DT; p.x = p.x + p.vx * DT; p.y = p.y + nvy * DT; p.vy = nvy'),
    'p.vx = p.vx + 0; p.vy = p.vy + G * DT': run('p.vx = p.vx + 0; p.vy = p.vy + G * DT; p.x = p.x + p.vx * DT; p.y = p.y + p.vy * DT'),
  },
}
