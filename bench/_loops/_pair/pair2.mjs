// times a hand-edited pair of jz modules, <name>.a.wasm against <name>.b.wasm (wat2wasm --enable-all <name>.{a,b}.wat):
// both answer run() alike after init(); the least ns an element of 11 batches, rounds alternating. node pair.mjs <name> <n> <reps> [rounds=3]
import { readFileSync } from 'node:fs'
const { instantiate } = await import((process.env.TREE ?? '/Users/div/projects/jz/.claude/worktrees/p12/') + 'interop.js')
const [name, n, reps, rounds = 3] = process.argv.slice(2), dir = import.meta.dirname
const ex = ['a', 'b'].map(v => { const e = instantiate(readFileSync(`${dir}/${name}.${v}.wasm`), { imports: hostImports(readFileSync(`${dir}/${name}.${v}.wasm`)) }).exports; e.init?.(); return e })
const ans = ex.map(e => e.run()); if (ans[0] !== ans[1]) throw new Error(`answers differ: ${ans}`)
const best = [Infinity, Infinity]
for (let r = 0; r < rounds; r++) ex.forEach((e, i) => { for (let b = 0; b < 11; b++) { const t0 = performance.now(); for (let k = 0; k < reps; k++) e.run(); best[i] = Math.min(best[i], (performance.now() - t0) / reps) } })
console.log(`${name}: answer ${ans[0]}; ns an element: a ${(best[0] * 1e6 / n).toFixed(3)}, b ${(best[1] * 1e6 / n).toFixed(3)}, b/a ${(best[1] / best[0]).toFixed(3)}`)

// the host functions a bench module imports beyond the interop's own: a no-op each, the clock the host's
function hostImports(bytes) {
  const imports = { env: { logResult: () => {} }, performance: { now: () => performance.now() } }
  for (const { module: m, name, kind } of WebAssembly.Module.imports(new WebAssembly.Module(bytes)))
    if (kind === 'function' && !imports[m]?.[name] && !(m === 'env' && /^(?:__ext_|parseInt$|parseFloat$|print$)/.test(name))) (imports[m] ??= {})[name] = () => undefined
  return imports
}
