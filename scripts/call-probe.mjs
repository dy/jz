// A call from the host timed under two builds of the compiler and as Node's own function, a case a line: ns a call.
//
//   node scripts/call-probe.mjs [--base=<dir>] [--cases=gain,tick] [--rounds=7]
//
// The bench corpus times a `main` that builds its own data: what a call of an export costs the host that makes it
// moves no case of it. The cases are the calls a program makes of a module: a few numbers, a filter's sample with
// its state in the module, a block of 128 or 1024 frames in host arrays (what an audio callback is handed) and in
// buffers of the module's own. Each is driven from a loop of its own process, since a loop that has called two
// callees calls neither inline: one process a case a tree, the least of its rounds. The scripts/loop-probe.mjs of
// the boundary.
import { spawnSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const arg = (name, def) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? def
const HERE = resolve(import.meta.dirname, '..')

// name → [source, the call (r the loop's counter; I, O the arrays), frames a block or 0]
const GAIN = 'export let f = (inp, out, g) => { for (let i = 0; i < inp.length; i++) out[i] = inp[i] * g }'
const SCALE = 'export let f = (buf, g) => { for (let i = 0; i < buf.length; i++) buf[i] *= g }'
const POLE = 'let y1 = 0\nexport let f = (inp, out, a) => { let y = y1; for (let i = 0; i < inp.length; i++) { y += a * (inp[i] - y); out[i] = y } y1 = y }'
const PEAK = 'export let f = (inp) => { let m = 0; for (let i = 0; i < inp.length; i++) { const v = Math.abs(inp[i]); if (v > m) m = v } return m }'
const SUM = 'export let f = (x) => { let s = 0; for (let i = 0; i < x.length; i++) s += x[i]; return x[x.length - 1] + s }'
const CASES = {
  'two numbers': ['export let f = (a, b) => a * b', 'f(r, 1.5)', 0],
  'nine numbers': ['export let f = (a, b, c, d, e, g, h, i, j) => a + b * c + d * e + g * h * i * j', 'f(r, 1, 2, 3, 4, 5, 6, 7, 8)', 0],
  'sine': ['export let f = (x) => Math.sin(x) * 0.5', 'f(r * 1e-3)', 0],
  'table read': ['const t = new Float64Array(256); for (let i = 0; i < 256; i++) t[i] = Math.sin(i)\nexport let f = (i, k) => t[i & 255] * k', 'f(r, 1.5)', 0],
  'tick, state in a variable': ['let phase = 0\nexport let f = () => { phase += 0.01; if (phase > 1) phase -= 1; return phase * 2 - 1 }', 'f()', 0],
  'biquad sample, state in a buffer': ['const s = new Float64Array(4)\nexport let f = (x) => { const y = 0.2 * x + 0.3 * s[0] + 0.2 * s[1] - 0.1 * s[2] - 0.05 * s[3]; s[1] = s[0]; s[0] = x; s[3] = s[2]; s[2] = y; return y }', 'f(r & 7)', 0],
  'ring write': ['const buf = new Float64Array(256)\nlet w = 0\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w = (w + 1) & 255; return old }', 'f(r)', 0],
  'gain 128': [GAIN, 'f(I, O, 0.5)', 128], 'gain 1024': [GAIN, 'f(I, O, 0.5)', 1024],
  'gain 128 f32': [GAIN, 'f(I, O, 0.5)', 128, Float32Array],
  'scale in place 128': [SCALE, 'f(I, 0.999)', 128],
  'one-pole 128': [POLE, 'f(I, O, 0.1)', 128], 'one-pole 1024': [POLE, 'f(I, O, 0.1)', 1024],
  'peak 128': [PEAK, 'f(I)', 128], 'peak 1024': [PEAK, 'f(I)', 1024],
  'sum and last 128': [SUM, 'f(I)', 128],
  // the arrays a program has before it has typed ones: plain, of numbers
  'gain 16, plain arrays': [GAIN, 'f(I, O, 0.5)', 16, Array], 'gain 128, plain arrays': [GAIN, 'f(I, O, 0.5)', 128, Array], 'gain 1024, plain arrays': [GAIN, 'f(I, O, 0.5)', 1024, Array],
  'scale in place 128, a plain array': [SCALE, 'f(I, 0.999)', 128, Array],
  'sum and last 128, a plain array': [SUM, 'f(I)', 128, Array],
  'gain 128, the module\'s buffers': [GAIN, 'f(I, O, 0.5)', 128, Float64Array, true],
  'scale in place 128, the module\'s buffer': [SCALE, 'f(I, 0.999)', 128, Float64Array, true],
  // an export the module also calls: itself, and a kernel a second export runs twice
  'fib(10), an export that calls itself': ['export let f = (n) => n < 2 ? n : f(n - 1) + f(n - 2)', 'f(10)', 0],
  'twice 128, a kernel another export calls': ['export let g = (inp, out, k) => { for (let i = 0; i < inp.length; i++) out[i] = inp[i] * k }\nexport let f = (inp, out) => { g(inp, out, 0.5); g(out, out, 2) }', 'f(I, O)', 128],
}

// One case by one tree's compiler (or `node`, the same source as Node's function): ns a call, as JSON on the last line.
if (process.argv.includes('--one')) {
  const [src, call, n, C = Float64Array, own = false] = CASES[arg('case')], tree = arg('tree')
  let f, memory = null
  if (tree === 'node') f = new Function(src.replace(/export let (\w) =/g, 'const $1 =') + '\nreturn f')()
  else { const r = (await import(pathToFileURL(join(resolve(tree), 'index.js')))).default(src); f = r.exports.f; memory = r.memory }
  let I = new C(n), O = new C(n)
  for (let i = 0; i < n; i++) I[i] = Math.sin(i * 0.37)
  if (own && memory) { I = memory[C.name](I); O = memory[C.name](n) }
  const calls = n ? Math.max(2000, Math.round(2.5e6 / n)) : 2e6
  const drive = new Function('f', 'I', 'O', 'calls', `let s = 0; for (let r = 0; r < calls; r++) s += ${call} ?? 0; return s`)
  let best = Infinity
  for (let k = 0; k < +arg('rounds', '7'); k++) { const t = performance.now(); drive(f, I, O, calls); best = Math.min(best, performance.now() - t) }
  console.log(JSON.stringify({ ns: best * 1e6 / calls }))
  process.exit(0)
}

const base = arg('base'), only = arg('cases')?.split(',')
const trees = [['node', 'node'], ...(base ? [['base', resolve(base)]] : []), ['here', HERE]]
const one = (name, tree) => {
  const r = spawnSync(process.execPath, [import.meta.filename, '--one', `--case=${name}`, `--tree=${tree}`, `--rounds=${arg('rounds', '7')}`], { encoding: 'utf8' })
  if (r.status !== 0) return NaN
  return JSON.parse(r.stdout.trim().split('\n').pop()).ns
}
const fmt = (ns) => Number.isNaN(ns) ? 'failed' : ns < 10 ? ns.toFixed(2) : ns.toFixed(0)
console.log(`ns a call (${trees.map(([label]) => label).join(', ')}; here over node)`)
let failed = false
for (const name of Object.keys(CASES)) {
  if (only && !only.some(o => name.includes(o))) continue
  const ns = trees.map(([, tree]) => one(name, tree))
  if (ns.some(Number.isNaN)) failed = true
  console.log(`${name.padEnd(42)} ${ns.map(v => fmt(v).padStart(8)).join(' ')}   ${(ns[ns.length - 1] / ns[0]).toFixed(2)}x`)
}
process.exit(failed ? 1 : 0)
