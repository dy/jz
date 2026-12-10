// entity-pair.mjs's records and step as written, the spellings differing only in where the velocity's constant
// increment G*DT comes from: a literal jz folds and pools into an immutable global (`global.get` at each record,
// optimize/pool-floats.js: a memory operand on x64), or a value read from a Float64Array once before the loops
// (`local.get`: a register). By the WAT nothing else in the loops differs.
// If the second spelling is faster on x64 by more than 5%, the pooled constant is a cause of entity's gap (and
// pool-floats' premise, that a global folds into the add as a memory operand at no cost, fails there).
const run = (step, head = '') => `${head}const ps = []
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
  pre: `const N = 65536, STEPS = 32, DT = 0.015625, G = -9.8
const K = new Float64Array(1)
export let init = () => { K[0] = G }`,
  kernels: {
    'p.vy + G * DT (a constant)': run('const nvy = p.vy + G * DT; p.x = p.x + p.vx * DT; p.y = p.y + nvy * DT; p.vy = nvy'),
    'p.vy + g (g = K[0] * DT, a local)': run('const nvy = p.vy + g; p.x = p.x + p.vx * DT; p.y = p.y + nvy * DT; p.vy = nvy', 'const g = K[0] * DT\n'),
  },
}
