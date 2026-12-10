// Probe only, never landed: times a hand-edited pair of jz modules, <name>.a.wasm against <name>.b.wasm.
// Both answer run() alike after init(); the least ns an element of 11 batches, rounds alternating.
//   node bench/_loops/_pair/pair.mjs <name> <n> <reps> [rounds=5]
import { readFileSync } from 'node:fs'
import { instantiate } from '../../../interop.js'
const [name, n, reps, rounds = 5] = process.argv.slice(2), dir = import.meta.dirname
const ex = ['a', 'b'].map(v => { const e = instantiate(readFileSync(`${dir}/${name}.${v}.wasm`)).exports; e.init?.(); return e })
const ans = ex.map(e => e.run())
if (ans[0] !== ans[1]) throw new Error(`answers differ: ${ans}`)
const best = [Infinity, Infinity]
for (let r = 0; r < rounds; r++) ex.forEach((e, i) => {
  for (let b = 0; b < 11; b++) { const t0 = performance.now(); for (let k = 0; k < reps; k++) e.run(); best[i] = Math.min(best[i], (performance.now() - t0) / reps) }
})
console.log(`${name}: answer ${ans[0]}; ns an element: a ${(best[0] * 1e6 / n).toFixed(3)}, b ${(best[1] * 1e6 / n).toFixed(3)}, b/a ${(best[1] / best[0]).toFixed(3)}`)
