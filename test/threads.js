// A large program's functions over threads (src/threads): the bytes, the text and the advisories are the ones a
// compile makes alone, and a thread that fails or never answers costs time and nothing else.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { compile } from './util.js'
import { onKernel } from './_matrix.js'
import { LIMITS } from '../src/threads/pool.js'
import { writer, reader } from '../src/threads/wire.js'
import { PASSES } from '../src/optimize/pass-table.js'

/** `run` with the threads `n`, every section theirs alone however small, and `limits`. */
const over = (n, run, limits = {}) => {
  const was = { ...LIMITS }, asked = process.env.JZ_THREADS
  Object.assign(LIMITS, { least: 0, batch: 200, own: false, answer: 60000 }, limits)
  process.env.JZ_THREADS = String(n)
  try { return run() } finally {
    Object.assign(LIMITS, was)
    if (asked === undefined) delete process.env.JZ_THREADS; else process.env.JZ_THREADS = asked
  }
}
const made = (source, opts) => {
  const warnings = [], out = compile(source, { ...opts, warnings: w => { warnings.push([w.code, w.message, w.line]) } })
  return [typeof out === 'string' ? out : Buffer.from(out).toString('hex'), warnings]
}

const PROGRAMS = {
  // lanes, a reduction that stays as written (an advisory), a sum over a view
  loops: `
    export let dot = (n) => { const a = new Float64Array(n), b = new Float64Array(n); for (let i = 0; i < n; i++) { a[i] = i; b[i] = n - i } let s = 0; for (let i = 0; i < n; i++) s += a[i] * b[i]; return s }
    export let gain = (n) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = a[i] * 0.5 + 1; return a[n - 1] }
    export let prefix = (n) => { const a = new Int32Array(n); for (let i = 1; i < n; i++) a[i] = a[i - 1] * 3 + i; return a[n - 1] }`,
  // records the program reads at run time: each read keeps a cache of its own, numbered over the program
  layouts: `
    const made = [{ k: 1, x: 2 }, { k: 2, y: 3, x: 4 }]
    export let sum = (s) => { const list = JSON.parse(s); let t = 0; for (const o of list) t += o.x + o.k; return t }
    export let first = (s) => JSON.parse(s).x
    export let both = (i) => made[i].x + made[i].k
    export let deep = (s) => { const o = JSON.parse(s); return o.a.b.c + o.a.b.d }`,
  // a table of arrows called by index: its dispatch takes the arrows as the stage left them
  dispatch: `
    const ops = [(a, k) => (a + k) | 0, (a, k) => (a ^ k) | 0, (a, k) => (a * k) | 0, (a) => (a >>> 1) | 0]
    export let run = (n) => { let x = 1; for (let i = 0; i < n; i++) x = ops[i & 3](x, i); return x }`,
  // strings, classes, closures, a handler
  objects: `
    class Point { constructor(x, y) { this.x = x; this.y = y } add(o) { return new Point(this.x + o.x, this.y + o.y) } get len() { return Math.hypot(this.x, this.y) } }
    export let walk = (n) => { let p = new Point(0, 0); for (let i = 0; i < n; i++) p = p.add(new Point(i, 1)); return p.len }
    export let words = (s) => { const seen = new Map(); for (const w of s.split(' ')) seen.set(w, (seen.get(w) ?? 0) + 1); return [...seen].map(([w, n]) => w + n).join() }
    export let safe = (n) => { try { if (n > 3) throw new Error('much ' + n); return 'few' } catch (e) { return e.message } }`,
}

for (const [name, source] of Object.entries(PROGRAMS)) test(`threads: the same program over threads, ${name}`, { skip: onKernel() }, () => {
  for (const opts of [{}, { wat: true, why: true }, { optimize: 'size' }, { optimize: 1 }]) {
    const alone = over(0, () => made(source, opts)), apart = over(2, () => made(source, opts))
    ok(alone[0] === apart[0], `the same ${opts.wat ? 'text' : 'bytes'}`)
    is(apart[1], alone[1], 'the same advisories, in the same order')
  }
})

test('threads: a thread that fails, or never answers, leaves its functions to the compile', { skip: onKernel() }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-threads-')), file = (name, text) => { const at = join(dir, name); writeFileSync(at, text); return pathToFileURL(at) }
  const armed = process.env.JZ_DEBUG_INVARIANTS
  try {
    const alone = over(0, () => made(PROGRAMS.loops))
    const signal = `const { port, signal } = process.getBuiltinModule('node:worker_threads').workerData; const tell = (m) => { port.postMessage(m); Atomics.add(signal, 0, 1); Atomics.notify(signal, 0) };`
    const ways = {
      'one that says it failed': [file('fails.mjs', `${signal} tell({ ready: true }); port.on('message', m => { if (m.words) tell({ batch: m.batch, failed: 'here' }) })`), {}],
      'one that says nothing': [file('mute.mjs', 'setInterval(() => {}, 1000)'), { own: true }],
      'one that starts and then says nothing': [file('stops.mjs', `${signal} tell({ ready: true }); port.on('message', () => {})`), { answer: 50 }],
      'one that does not load': [file('broken.mjs', 'import "./none.mjs"'), { own: true }],
    }
    // (an armed compile fails on each of them, by name: a fault of a pass shows there)
    if (!armed) for (const [name, [at, limits]] of Object.entries(ways)) is(over(2, () => made(PROGRAMS.loops), { file: at, ...limits }), alone, name)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('threads: a tree comes back as it went', () => {
  const shared = ['local.get', '$x'], cold = Object.assign(['then', shared], { cold: true, mem: 'e1@2', hull: { lo: -0, hi: NaN } })
  const loop = ['block', '$b', ['loop', '$l', cold, shared, ['i64.const', 1n << 70n], null, undefined, true, false, 1.5, -0, 2 ** 40, -(2 ** 28), 2 ** 28]]
  const tree = Object.assign(['func', '$f', loop], { names: new Set(['a', 'b']), ranges: new Map([['x', [0, 1]]]), ask: () => 1 })
  const links = new WeakMap([[loop, { plan: { trips: 4, dir: null }, lowering: { ivName: 'i' }, loc: 12 }]])
  const w = writer(), got = new WeakMap(), read = reader(w.strings)
  const back = read(w.write(tree, links), got)
  ok('ask' in back === false, 'a mark that is a function stays')
  delete tree.ask
  is(back, tree)
  is(Object.keys(back[2][2][2]), Object.keys(cold), 'the marks, in their order')
  ok(Object.is(back[2][2][2].hull.lo, -0) && Number.isNaN(back[2][2][2].hull.hi), 'a zero keeps its sign')
  ok(back[2][2][3] === back[2][2][2][1], 'one node at two places is one node')
  is(got.get(back[2]), links.get(loop), 'what is known of a loop is known of its copy')
  // (the table grows from tree to tree, and a string is sent once)
  const before = w.strings.length
  is(read(w.write(['local.get', '$x'])), shared)
  is(w.strings.length, before)
})

test('threads: a step marked its functions\' own is the tail\'s', () => {
  ok(PASSES.filter(p => p.own).length > 30)
  ok(PASSES.every(p => !p.own || p.at === 'tail'))
})
