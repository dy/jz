// A function whose parameter is only called runs, for a call passing a named
// function there, as a copy calling that function by name (plan/called-args.js):
// the calls are direct, typed and inlinable, with the same results.
import test from 'tst'
import { ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { oracle, wat, jz } from './util.js'
import { T } from '../src/ast.js'

const res = (f) => { try { return f() } catch (e) { return 'throws ' + e.constructor.name } }
const agrees = (src, calls) => {
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const js = oracle(src), m = jz(src, { optimize }).exports
    for (const [name, ...args] of calls) {
      const a = res(() => js[name](...args)), b = res(() => m[name](...args))
      ok(Object.is(a, b) || a === b, `${name}(${args.join(', ')}) at ${optimize}: ${b} for ${a}`)
    }
  }
}

// the band-limited step's shape: a residual summed over the discontinuities around a phase
const blep = `const K = 4
const lookup = (x) => x * 0.5 + 1
const step = x => x <= -K || x >= K ? 0 : lookup(x) - (x >= 0 ? 1 : 0)
const ramp = x => x <= -K || x >= K ? 0 : lookup(x) * x
function around (t, dt, at, f) {
  let p = t - at, s = 0
  if (p < 0) p += 1
  for (let x = p / dt; x < K; x += 1 / dt) s += f(x)
  for (let x = (p - 1) / dt; x > -K; x -= 1 / dt) s += f(x)
  return s
}
export let wave = (t, dt, sq) => sq ? around(t, dt, 0, step) - around(t, dt, 0.5, step) : around(t, dt, 0.5, ramp) - around(t, dt, 0, ramp)
export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) s += wave((i * 0.013) % 1, 0.37, i & 1); return s }`

test('called args: a function given as an argument it only calls is called directly', () => {
  agrees(blep, [['run', 100], ['wave', 0.3, 0.2, 1], ['wave', 0.9, 0.05, 0]])
  if (!belowOpt(2)) ok(!/call_indirect/.test(wat(blep, { optimize: 2 })), 'no indirect call')
})

// The copies pass `undefined` where the function was: step and ramp are no values
// then, and each (a leaf over a leaf, lookup, that both call) splices into the sums.
test('called args: the function a copy calls splices into its loops', () => {
  if (belowOpt(2)) return
  const w = wat(blep, { optimize: 2 })
  ok(!/\(call \$(step|ramp|lookup)\b/.test(w), 'step, ramp and lookup spliced')
  ok(!/\(elem/.test(w), 'no function table')
})

test('called args: a parameter used otherwise, or a name that may change, keeps the value', () => {
  // the parameter is also read as a value
  agrees(`const a = x => x + 1, b = x => x * 2
    function ap (f, x) { return f === a ? f(x) + 100 : f(x) }
    export let run = (x) => ap(a, x) + ap(b, x)`, [['run', 3]])
  // the function name is assigned elsewhere
  agrees(`let g = x => x + 1
    function ap (f, x) { return f(x) }
    export let run = (x, c) => { if (c) g = y => y * 10; return ap(g, x) }`, [['run', 3, 0], ['run', 3, 1]])
  // a local of the callee shadows the argument's name
  agrees(`const h = x => x + 1
    function ap (f, x) { let h = 7; return f(x) + h }
    export let run = (x) => ap(h, x)`, [['run', 3]])
  // passed along, recursively
  agrees(`const inc = x => x + 1
    function rep (f, x, n) { return n ? rep(f, f(x), n - 1) : x }
    export let run = (x) => rep(inc, x, 5)`, [['run', 3]])
  // a default fills the parameter
  agrees(`const inc = x => x + 1, dec = x => x - 1
    function ap (x, f = dec) { return f(x) }
    export let run = (x) => ap(x, inc) + ap(x)`, [['run', 3]])
})

test('called args: other parameter defaults can read, capture or reassign the specialized argument', () => {
  for (const params of ['x = f(3)', 'x = (f = dec)(3)']) agrees(`
    function inc(x) { return x + 1 }
    function dec(x) { return x - 1 }
    function ap(f, ${params}) { return f(x) }
    export function run(supplied) { return supplied ? ap(inc, 7) : ap(inc) }`,
  [['run', 0], ['run', 0], ['run', 1], ['run', 0]])
  for (const value of ['f', 'x => f(x)']) agrees(`
    function inc(x) { return x + 1 }
    function ap(f, other = ${value}) { return f(2) + other(3) }
    export function probe() { return ap(inc) }`, [['probe'], ['probe']])
  agrees(`function pick(mode, x = (mode = 'b')) { return mode === 'a' ? 1 : 2 }
    export function run(supplied) { return supplied ? pick('a', 7) : pick('a') }`,
  [['run', 0], ['run', 0], ['run', 1], ['run', 0]])
})

test('called args: nested closures keep captured argument values and writes', () => {
  for (const [getter, call] of [['() => [f][0]', 'get()(3)'], ['() => () => f', 'get()()(3)']]) agrees(`
    function inc(x) { return x + 1 }
    function ap(f) { const get = ${getter}; return f(2) + ${call} }
    export function probe() { return ap(inc) }`, [['probe'], ['probe']])
  agrees(`function pick(mode) {
      const change = () => { mode = 'b' }
      if (mode === 'a') change()
      return mode === 'b' ? 2 : 1
    }
    export function probe() { return pick('a') }`, [['probe'], ['probe']])
})

// A reader and a writer handed down through the functions that only pass them on
// (a Native Messaging host's `runNmHost(read, write) → runRechunk → readFillExact`):
// each copy names the function to its callee, whose own copy calls it directly.
const handedDown = `function sq (x) { return x * x }
function inc (x) { return x + 1 }
function fill (read, buf, n) { let got = 0; while (got < n) { buf[got] = read(got); got++ } return got }
function serve (read, write, n) {
  const buf = new Float64Array(n)
  fill(read, buf, n)
  let s = 0
  for (let i = 0; i < n; i++) s += write(buf[i])
  return s
}
function host (read, write, n) { return serve(read, write, n) + serve(read, write, n >> 1) }
export let run = (n) => host(sq, inc, n) + host(inc, sq, n)`

test('called args: a function passed on through further calls reaches its callee by name', () => {
  agrees(handedDown, [['run', 0], ['run', 1], ['run', 10]])
  if (!belowOpt(2)) ok(!/call_indirect/.test(wat(handedDown, { optimize: 2 })), 'no indirect call')
  // passed on to a function that compares it, the value stays the function's
  agrees(`function sq (x) { return x * x }
    function tag (f) { return f === sq ? 1 : 2 }
    function host (f, x) { return tag(f) * 100 + f(x) }
    export let run = (x) => host(sq, x)`, [['run', 3]])
})

// A mode string per call site: the copy reads the literal, its tests decide and
// the arms they rule out go (the band-limited `wave(type, t, dt)` of synth-osc).
const modes = `const around = (t, dt) => t * dt
function wave (type, t, dt) {
  if (type === 'sine') return Math.sin(2 * Math.PI * t)
  let bl = dt > 0
  if (type === 'sawtooth') return 1 - 2 * t + (bl ? 2 * around(t, dt) : 0)
  if (type === 'square') return (t < 0.5 ? 1 : -1) + (bl ? 2 * (around(t, dt) - around(t - 0.5, dt)) : 0)
  if (type === 'triangle' || type === 'tri') return (t < 0.5 ? 1 - 4 * t : 4 * t - 3)
  throw new RangeError('wave: unknown type ' + type)
}
export let run = (n, k) => { let s = 0; for (let i = 0; i < n; i++) { let t = (i * 0.013) % 1; s += k === 0 ? wave('square', t, 0.01) : k === 1 ? wave('sawtooth', t, 0.01) : k === 2 ? wave('tri', t, 0.01) : wave('saw', t, 0.01) } return s }
export let tone = (t) => { try { return Math.round(wave('sine', t, 0) * 1e9) } catch (e) { return -1 } }`

test('called args: a string a function tests its parameter against settles in a copy', () => {
  agrees(modes, [['run', 100, 0], ['run', 100, 1], ['run', 100, 2], ['tone', 0.3], ['run', 3, 3]])
  if (belowOpt(2)) return
  // (the compare's tail is reached only through its head, which `__key_eq` splices)
  ok(!/call \$__str_eq(?!_tail\b)/.test(wat(modes, { optimize: 2 })), 'no string test left where every mode is a literal')
})

test('called args: a parameter written, seen by a closure, or given many strings keeps its body', () => {
  agrees(`function f (m, x) { if (m === 'a') m = 'b'; return m === 'b' ? x + 1 : x }
    export let run = (x) => f('a', x) + f('b', x) + f('c', x)`, [['run', 3]])
  agrees(`function f (m, x) { let g = () => m === 'a' ? 1 : 2; return g() + x }
    export let run = (x) => f('a', x) + f('b', x)`, [['run', 3]])
  const many = Array.from({ length: 9 }, (_, i) => `f('m${i}', x)`).join(' + ')
  agrees(`function f (m, x) { return m === 'm3' ? x * 3 : m === 'm7' ? x * 7 : x }
    export let run = (x) => ${many}`, [['run', 2]])
})

test('called args: a copy runs the defaults its own calls leave to run', () => {
  // the copy's calls are its own: one passing the mode alone runs the default
  // after it, however the other copies' calls pass it
  agrees(`const check = (body, kind, names = []) => { let n = 0; for (const x of body) { if (kind === 'global') n += 100; if (names.includes(x)) n += 10; n++ } return n }
    export let run = (k) => check(['a', 'b'], 'global') + check(['a'], 'function', ['a']) + (k ? check(['c'], 'block') : 0)`, [['run', 0], ['run', 1]])
  agrees(`const step = (n, kind, k = 7) => { let s = 0; for (let i = 0; i < n; i++) s += kind === 'up' ? k : -k; return s }
    export let run = (n) => step(n, 'up') + step(n, 'down', 3)`, [['run', 0], ['run', 4]])
  agrees(`function sq (x) { return x * x } function cube (x) { return x * x * x }
    const apply = (f, x, k = 5) => f(x) + k
    export let run = (x) => apply(sq, x) + apply(cube, x, 1)`, [['run', 2], ['run', -3]])
})

// A parameter called or read through, given different closures by different
// calls, gets a copy per set of them (plan/called-args.js splitByClosureArgs):
// decode-wav's `samples(raw, T, n)`, given Uint16Array at one call and
// Float64Array or Float32Array at another, builds a view of one kind per copy
// where the shared body built any of three, read by kind at run time.
const views = `const samples = (raw, T, n) => { let w = T.BYTES_PER_ELEMENT; if (raw.byteOffset % w) raw = raw.slice(0, n * w); return new T(raw.buffer, raw.byteOffset, n) }
export let ints = (src, k) => { let raw = src instanceof Uint8Array ? src : new Uint8Array(src), s = samples(raw, Uint16Array, raw.length >> 1), t = 0
  for (let i = k; i < s.length; i += 2) t += s[i]; return t }
export let floats = (src, wide, k) => { let raw = src instanceof Uint8Array ? src : new Uint8Array(src), n = raw.length >> (wide ? 3 : 2)
  let s = samples(raw, wide ? Float64Array : Float32Array, n), t = 0
  for (let i = k; i < s.length; i += 2) t += s[i]; return t }`

test('called args: a copy per set of closures a parameter is given', () => {
  const bytes = new Uint8Array(64); for (let i = 0; i < 64; i++) bytes[i] = (i * 37) & 0x3f
  agrees(views, [['ints', bytes, 0], ['ints', bytes, 1], ['floats', bytes, 0, 0], ['floats', bytes, 1, 1]])
  if (!belowOpt(2)) {
    const ints = wat(views, { optimize: 2 }).split(/\n(?=  \(func )/).find(f => f.startsWith('  (func $ints'))
    ok(ints && !/__typed_idx_tagged/.test(ints), 'the Uint16Array copy reads its elements by their kind')
  }
})

// A function that calls itself (watr's template `walk(node, fn)`) recurses in
// each copy into the copy, its parameter passed on: had the copy called the
// original, the two would call each other, the parameter the join again, and
// the program around it compiled for minutes.
const walker = `const walk = (n, fn) => { fn(n); if (Array.isArray(n)) for (const c of n) walk(c, fn) }
export let count = (t) => { let k = 0; walk(t, () => k++); return k }
export let sum = (t) => { let s = 0; walk(t, (x) => { if (typeof x === 'number') s += x }); return s }`

test('called args: a function that calls itself recurses into its copy', () => {
  agrees(walker, [['count', [1, [2, [3]], 4]], ['sum', [1, [2, [3]], 4]]])
  if (belowOpt(2)) return
  const fns = wat(walker, { optimize: 2 }).split(/\n(?=  \(func )/).filter(f => f.startsWith(`  (func $walk`))
  ok(fns.length && fns.every(f => f.startsWith(`  (func $walk${T}k`)), 'the calls run copies')
  ok(fns.every(f => [...f.matchAll(/\(call \$(walk\S*)/g)].every(m => f.startsWith(`  (func $${m[1]}\n`))), 'each copy calls only itself')
})

// A function that passes itself another closure at a split parameter reaches
// another set from its copy: it keeps its one body.
const relay = `const walk = (n, fn) => { fn(n); if (Array.isArray(n)) for (const c of n) walk(c, (x) => fn(x)) }
export let count = (t) => { let k = 0; walk(t, () => k++); return k }
export let sum = (t) => { let s = 0; walk(t, (x) => { if (typeof x === 'number') s += x }); return s }`

test('called args: a function passing itself another closure keeps one body', () => {
  agrees(relay, [['count', [1, [2, [3]], 4]], ['sum', [1, [2, [3]], 4]]])
  if (!belowOpt(2)) ok(!wat(relay, { optimize: 2 }).includes(`walk${T}k`), 'no copy of the walker')
})

test('called args: a function that calls itself with other strings: a copy a string, whichever round makes it', () => agrees(`const walk = (kind, n) => { let t = 0; for (let i = 0; i < n; i++) t += kind === 'leaf' ? 1 : kind === 'node' ? 10 : 100; return kind === 'root' ? t + walk('node', n) : kind === 'node' ? t + walk('leaf', n) : t }
export const run = () => walk('root', 3)`, [['run']]))

test('called args: three modes each calling the next', () => agrees(`const f = (mode, n) => { let s = 0; for (let i = 0; i < n; i++) s += mode === 'a' ? 1 : mode === 'b' ? 2 : 3; return n < 1 ? 'end' : mode === 'a' ? s + f('b', n - 1) : mode === 'b' ? s + f('c', n - 1) : 'c' + s + f('a', n - 1) }
export const run = () => f('a', 5)`, [['run']]))

test('called args: one function passed at two places, each a copy of its own', () => agrees(`const g = (x) => x + 1
const app = (a, b, v) => { let s = 0; for (let i = 0; i < 3; i++) s += a(v + i) * 100 + b(v + i); return s }
export const run = () => { const ks = [2, 3], u = (x) => x * ks[x & 1]; return app(g, u, 1) + ',' + app(u, g, 1) }`, [['run']]))
