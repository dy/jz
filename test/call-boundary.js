// Array arguments at the export boundary. An export whose parameter is used as
// a numeric array has kind variants (narrow/param-abi.js): Float64Array at every
// typed slot under its own name, Float32Array under a hidden one, and, where an
// in-place slot (stored into and read back) stands beside another, Float32Array
// there with Float64Array elsewhere. The host calls the one its arguments fit exactly
// (interop.js kindDispatch), so an element the body stores and reads back
// rounds as the caller's array rounds it; a conversion to Float64Array is taken
// only where it is exact. Whatever the call writes into an argument's copy
// comes back, read after the call (it may grow the memory).
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { levels, belowOpt, onWasi, onKernel, ownedLevels } from './_matrix.js'
import { oracle, jz, compile, funcWat, unpooled } from './util.js'
import { codecOf } from '../interop.js'

const src = `
export let readBack = (a) => { a[0] = 0.1; a[1] = 1.5; a[2] = 300; return a[0] + a[1] + a[2] }
export let gain = (buf, g) => { for (let i = 0; i < buf.length; i++) buf[i] = buf[i] * g; return buf.length }
export let iir = (x, c) => { let y1 = 0; for (let i = 0; i < x.length; i++) { const y = c[0] * x[i] + c[1] * y1; x[i] = y; y1 = x[i] } return x[x.length - 1] }
export let sum = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }
export let half = (a, b) => { for (let i = 0; i < a.length; i++) b[i] = a[i] * 0.5; return b.length }
export let open = (x) => { for (let i = 1; i < x.length; i++) x[i] = x[i] * 0.3 + x[i - 1] * 0.7; return x[x.length - 1] }
export let lag = (a, b, n) => { for (let i = 1; i < n; i++) a[i] = b[i - 1] + 1; return a[n - 1] }
export let lead = (a, b, n) => { for (let i = 1; i < n; i++) b[i] = a[i - 1] + 1; return b[n - 1] }
export let biquad = (x, y, n, b0, b1, b2, a1, a2) => { let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < n; i++) { const v = x[i], o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = v; y2 = y1; y1 = o; y[i] = o } return n }
export let fir = (x, y, n) => { let x1 = 0; for (let i = 0; i < n; i++) { y[i] = 0.5 * x[i] + 0.25 * x1; x1 = x[i] } return n }`

const fill = (K, n, f) => { const a = K === Array ? new Array(n) : new K(n); for (let i = 0; i < n; i++) a[i] = f(i); return a }
const wave = i => Math.sin(i * 0.7) * 3.3
const same = (a, b) => a.length === b.length && Array.prototype.every.call(a, (v, i) => Object.is(v, b[i]))
// Calls whose arguments each variant takes exactly, as [name, make-arguments].
const CALLS = [
  ...[Float64Array, Float32Array, Array].map(K => [`readBack(${K.name})`, 'readBack', () => [fill(K, 3, () => 0)]]),
  ...[Float64Array, Float32Array, Array].map(K => [`gain(${K.name})`, 'gain', () => [fill(K, 9, wave), 0.3]]),
  ...[Float64Array, Float32Array].map(K => [`iir(${K.name}, Array)`, 'iir', () => [fill(K, 17, wave), [0.3, 0.71]]]),
  ['iir(Float32Array, Float32Array)', 'iir', () => [fill(Float32Array, 17, wave), Float32Array.of(0.3, 0.71)]],
  ...[Float64Array, Float32Array, Int16Array, Uint8Array, Int32Array, Array].map(K => [`sum(${K.name})`, 'sum', () => [fill(K, 7, i => i * 1.7)]]),
  ['half(Float32Array, Float64Array)', 'half', () => [fill(Float32Array, 5, wave), new Float64Array(5)]],
  ['half(Float64Array, Int16Array)', 'half', () => [fill(Float64Array, 5, i => i * 91.7), new Int16Array(5)]],
  ['half(Float32Array, Float32Array)', 'half', () => [fill(Float32Array, 5, wave), new Float32Array(5)]],
  ['half(x, x): one array at two slots', 'half', () => { const x = fill(Float64Array, 5, wave); return [x, x] }],
  // one array at a slot that takes any kind and at a typed one: each store is read a step later
  ...[Float64Array, Float32Array, Array].flatMap(K => ['lag', 'lead'].map(name => [`${name}(x, x) of ${K.name}`, name, () => { const x = fill(K, 6, () => 0); return [x, x, 6] }])),
  ...[Float64Array, Float32Array, Int16Array].map(K => [`open(${K.name}), a slot the compiler left open`, 'open', () => [fill(K, 9, i => i * 10)]]),
  // a filter's delayed samples: the element a local carries from one pass to the next
  ...[[Float64Array, Float64Array], [Float32Array, Float32Array], [Float32Array, Float64Array], [Float64Array, Float32Array], [Array, Array], [Int16Array, Float64Array]].flatMap(([X, Y]) => [
    [`biquad(${X.name}, ${Y.name})`, 'biquad', () => [fill(X, 33, i => wave(i) * 100), fill(Y, 33, () => 0), 33, 0.2, 0.3, 0.2, -0.5, 0.1]],
    [`fir(${X.name}, ${Y.name})`, 'fir', () => [fill(X, 33, i => wave(i) * 100), fill(Y, 33, () => 0), 33]]]),
]

for (const optimize of levels(0, 2, 3, 'size'))
  test(`call boundary: results and arguments agree with the host at ${optimize}`, () => {
    const want = oracle(src), { exports } = jz(src, { optimize })
    for (const [label, name, make] of CALLS) {
      const a = make(), b = make()
      is(exports[name](...b), want[name](...a), `${label}: result at ${optimize}`)
      ok(a.every((x, i) => typeof x !== 'object' || same(x, b[i])), `${label}: arguments after the call at ${optimize}`)
    }
  })

test('call boundary: an in-place slot refuses a kind that would round otherwise', () => {
  const { exports } = jz(src)
  for (const K of [Int16Array, Uint8Array, Int32Array])
    throws(() => exports.gain(new K(4), 0.5), e => e instanceof TypeError && /reads it back/.test(e.message), `gain(${K.name})`)
  throws(() => exports.sum(null), e => e instanceof TypeError, 'sum(null)')
  // The mixed variant: the in-place slot takes Float32Array, the read one Float64Array.
  const want = oracle(src).iir(fill(Float32Array, 9, wave), Float64Array.of(0.3, 0.71))
  is(exports.iir(fill(Float32Array, 9, wave), Float64Array.of(0.3, 0.71)), want, 'iir(Float32Array, Float64Array)')
})

test('call boundary: one array at two slots, one of them stored, refuses a kind that would round', () => {
  const { exports } = jz(src)
  for (const name of ['lag', 'lead', 'half'])
    throws(() => exports[name](...(x => [x, x, 4])(new Int32Array(4))), e => e instanceof TypeError && /reads it back/.test(e.message), `${name}(x, x) of Int32Array`)
  // apart, the stored slot reads nothing back and converts exactly
  const want = oracle(src), a = [new Int32Array(4), new Int32Array([1, 2, 3, 4]), 4], b = [new Int32Array(4), new Int32Array([1, 2, 3, 4]), 4]
  is(exports.lag(...a), want.lag(...b), 'lag(Int32Array, Int32Array)')
  ok(same(a[0], b[0]), 'lag(Int32Array, Int32Array): the stored array')
})

test('call boundary: one jz buffer at two slots is one storage', () => {
  for (const optimize of levels(0, 2)) {
    const { exports, memory } = jz(src, { optimize })
    for (const K of ['Float64Array', 'Float32Array', 'Array']) for (const name of ['lag', 'lead']) {
      const box = memory[K](K === 'Array' ? [0, 0, 0, 0, 0] : new globalThis[K](5))
      is(exports[name](box, box, 5), 4, `${name}(x, x) of a ${K} buffer at ${optimize}`)
      ok(same(memory.read(box), [0, 1, 2, 3, 4]), `${name}(x, x): the ${K} buffer took every store at ${optimize}`)
    }
  }
})

test('call boundary: a jz buffer of the slot kind is the storage, another kind converts and comes back', () => {
  for (const optimize of levels(0, 2)) {
    const { exports, memory } = jz(src, { optimize })
    for (const K of ['Float64Array', 'Float32Array']) {
      const box = memory[K](new globalThis[K]([1, 2, 3, 4]))
      is(exports.gain(box, 0.5), 4, `gain(${K} buffer) at ${optimize}`)
      ok(same(memory.read(box), new globalThis[K]([0.5, 1, 1.5, 2])), `${K} buffer written in place at ${optimize}`)
    }
    // A view of this memory is copied like any host array; its writes go back into the region it spans.
    const parent = memory.Float64Array(new Float64Array([1, 2, 3, 4, 5, 6]))
    const sub = memory.read(parent).subarray(2, 5)
    is(exports.gain(sub, 2), 3, `gain(subarray view) at ${optimize}`)
    ok(same(memory.read(parent), new Float64Array([1, 2, 6, 8, 10, 6])), `writes land in the subarray's parent at ${optimize}`)
  }
})

test('call boundary: a call that grows the memory still writes back into the buffer it was given', () => {
  // An Int16Array buffer at a written Float64Array slot converts to a copy; the
  // call grows the memory (its views detach) and the write-back re-reads the
  // buffer after.
  const grow = `export let fill = (src, out, n) => { const t = new Float64Array(n); t[n - 1] = 1; for (let i = 0; i < out.length; i++) out[i] = src[i] + 1; return t[n - 1] + t.length }`
  const { exports, memory } = jz(grow)
  const box = memory.Int16Array(new Int16Array(3)), before = memory.buffer.byteLength
  is(exports.fill([1, 2, 3], box, 1 << 20), (1 << 20) + 1)
  ok(memory.buffer.byteLength > before, 'the call grew the memory')
  ok(same(memory.read(box), new Int16Array([2, 3, 4])), 'the Int16Array buffer took the writes')
})

test('call boundary: a helper the variants call runs typed in each kind', () => {
  // Each variant's call joins the census: the helper splits per kind rather than reading any array.
  const src = `function dot(w, t) { let s = 0; for (let i = 0; i < t.length; i++) s += w[i] * t[i]; return s }
    export let fit = (target) => { const w = new Float64Array(target.length); for (let i = 0; i < w.length; i++) w[i] = i; return dot(w, target) }`
  if (!belowOpt(2)) ok(!/\$__typed_idx|\$__to_num/.test(compile(src, { wat: true })), 'no generic element read')
  const want = oracle(src), { exports } = jz(src)
  // whole numbers: a float sum may add in lanes (README), these add exactly
  for (const K of [Float64Array, Float32Array, Array]) is(exports.fit(fill(K, 7, i => i * 3 - 5)), want.fit(fill(K, 7, i => i * 3 - 5)), `fit(${K.name})`)
})

test('call boundary: a variant is minted where its kinds differ', () => {
  const hidden = (fn, code = src) => WebAssembly.Module.exports(new WebAssembly.Module(compile(code))).map(e => e.name).filter(n => n.startsWith('__jz_' + fn + ':')).map(n => n.slice(5)).sort()
  is(hidden('sum').join(), 'sum:Float32Array', 'a read-only slot: the Float32Array kinds only')
  is(hidden('gain').join(), 'gain:Float32Array', 'an in-place slot alone: the mixed kinds are Float32Array\'s')
  const mix = 'export let mix = (out, src) => { for (let i = 0; i < out.length; i++) out[i] = out[i] * 0.5 + src[i]; return out.length }'
  is(hidden('mix', mix).join(), 'mix:Float32Array,mix:mixed', 'an in-place slot beside a read-only one: both')
  // `out` takes its kind a round after `acc`, whose elements it stores: the
  // mixed variant is minted then, `acc` taking its Float32Array there
  const late = 'export let late = (acc, out, n) => { for (let i = 0; i < n; i++) acc[i] = acc[i] * 0.5 + 1; for (let i = 0; i < n; i++) out[i] = acc[i] + acc[i] * 0.5; return n }'
  is(hidden('late', late).join(), 'late:Float32Array,late:mixed', 'minted in a later round')
  for (const [code, name, make] of [[mix, 'mix', () => [Float32Array.of(1, 2), Float64Array.of(0.1, 0.2)]], [late, 'late', () => [Float32Array.of(0.1, 0.2), new Float64Array(2), 2]]]) {
    const want = oracle(code)[name], { exports } = jz(code), a = make(), b = make()
    is(exports[name](...a), want(...b), name)
    ok(a.every((x, i) => typeof x !== 'object' || same(x, b[i])), `${name}: the mixed kinds round as JS rounds them`)
  }
})

// The channels idiom: an export gathers its host blocks into a list literal a
// kernel reads element by element.
const hiddenOf = (code, fn) => WebAssembly.Module.exports(new WebAssembly.Module(compile(code))).map(e => e.name).filter(n => n.startsWith('__jz_' + fn + ':')).map(n => n.slice(5)).sort().join()
// An element the program's own functions read or store by its kind at run time.
const byKind = (wat) => {
  let fn = ''
  for (const line of wat.split('\n')) {
    fn = line.match(/^  \(func \$(\S+)/)?.[1] ?? fn
    if (!fn.startsWith('__') && /call \$(__typed_idx|__dyn_get|__arr_typed_obj_set_idx)/.test(line)) return true
  }
  return false
}
test('call boundary: host arrays a kernel reads inside a list literal run typed in each kind', () => {
  const src = `let q16 = (ch, n, out) => { for (let c = 0; c < ch.length; c++) for (let x = ch[c], i = 0, o = c; i < n; i++, o += ch.length) { let s = x[i]; out[o] = Math.floor((s < -1 ? -1 : s > 1 ? 1 : s) * 0x7FFF + 0.5) } }
    let B = new Int16Array(64)
    export let run = (l, r) => { q16([l, r], l.length, B); let h = 0; for (let i = 0; i < 2 * l.length; i++) h = (h * 31 + B[i]) | 0; return h }`
  is(hiddenOf(src, 'run'), 'run:Float32Array', 'the list\'s elements take the typed slots')
  if (!belowOpt(2)) ok(!byKind(compile(src, { wat: true })), 'no element read by kind')
  const want = oracle(src), { exports } = jz(src)
  for (const K of [Float64Array, Float32Array, Array]) is(exports.run(fill(K, 16, wave), fill(K, 16, i => -wave(i))), want.run(fill(K, 16, wave), fill(K, 16, i => -wave(i))), `run(${K.name})`)
})

test('call boundary: a kernel callers feed lists of different kinds runs one copy per kind', () => {
  const src = `let ms = (chs) => { let q = 0; for (let c = 0; c < chs.length; c++) { let x = chs[c]; for (let i = 0; i < x.length; i++) q += x[i] * x[i] } return q }
    let X = new Float32Array(8), Y = new Float64Array(8)
    for (let i = 0; i < 8; i++) { X[i] = i * 0.25; Y[i] = i * 0.5 }
    export let own = () => ms([X, X]) + ms([Y, Y])
    export let host = (l, r) => ms([l, r])`
  if (!belowOpt(2)) ok(!byKind(compile(src, { wat: true })), 'no element read by kind')
  const want = oracle(src), { exports } = jz(src)
  is(exports.own(), want.own(), 'own lists')
  for (const K of [Float64Array, Float32Array, Array]) is(exports.host(fill(K, 5, i => i * 3 - 5), fill(K, 3, i => i)), want.host(fill(K, 5, i => i * 3 - 5), fill(K, 3, i => i)), `host(${K.name})`)
})

test('call boundary: a list reaches a function\'s property the program defines once', () => {
  // `kw.ms = function` at top level is the lifted `kw$ms`: its calls are direct calls of it
  const src = `let kw = function (d) { return d }
    kw.ms = function (chs, out) { for (let c = 0; c < chs.length; c++) { let x = chs[c], q = 0; for (let i = 0; i < x.length; i++) q += x[i] * x[i]; out[c] = q } return out }
    let o = new Float64Array(2)
    export let run = (l, r) => kw.ms([l, r], o)[0] + o[1]`
  is(hiddenOf(src, 'run'), 'run:Float32Array')
  if (!belowOpt(2)) ok(!byKind(compile(src, { wat: true })), 'no element read by kind')
  const want = oracle(src), { exports } = jz(src)
  for (const K of [Float64Array, Float32Array, Array]) is(exports.run(fill(K, 6, wave), fill(K, 4, i => i)), want.run(fill(K, 6, wave), fill(K, 4, i => i)), `run(${K.name})`)
})

test('call boundary: a slot that may be a written plain array takes any value and selects no variant', () => {
  // The compiler marks a parameter the body may store into as a plain array `Array+`
  // (boundary-wrap.js), and says so of more than it must: `n`, handed to subarray,
  // carries the mark beside the typed slot.
  const code = `export let head = (data, n) => { let h = data.subarray(0, n); let s = 0; for (let i = 0; i < h.length; i++) s += h[i]; return s }
    export let damp = (buf, n) => { const h = buf.subarray(0, n); for (let i = 0; i < buf.length; i++) buf[i] = buf[i] * 0.1; return buf[0] + buf[1] + h.length }`
  const slots = Object.fromEntries(JSON.parse(new TextDecoder().decode(
    WebAssembly.Module.customSections(new WebAssembly.Module(compile(code)), 'jz:i64exp')[0])).map(e => [e.name, e.t]))
  is(slots.head['1'], 'Array+', 'head: the number parameter carries the mark')
  is(slots.damp['1'], 'Array+', 'damp: beside an in-place typed slot')
  const want = oracle(code), { exports } = jz(code)
  is(exports.head([1, 2, 3, 4], 2), 3, 'head(Array, number): 1 + 2')
  is(exports.head(Float32Array.of(1, 2, 3, 4), 3), want.head(Float32Array.of(1, 2, 3, 4), 3), 'head(Float32Array, number)')
  // 0.1 stored into a Float32Array reads back 0.10000000149011612: the sum tells the variant that ran.
  for (const K of [Float32Array, Float64Array]) {
    const a = K.of(1, 2, 3), b = K.of(1, 2, 3)
    is(exports.damp(b, 2), want.damp(a, 2), `damp(${K.name}, number): the variant of its kind`)
    ok(same(a, b), `damp(${K.name}, number): the argument after the call`)
  }
})

// A local assigned an element (`x1 = v`, a filter's delayed sample) carries it: its uses are the
// element's, judged with it (compile/param-numeric.js paramAllUsesNumeric, the carriers). Such a
// local was a bare use of the element, and a direct-form filter's buffers crossed untyped: each
// read and store a dispatch on what the argument holds.
test('call boundary: an element a local carries to the next pass keeps its slot typed', () => {
  const entriesOf = (code) => JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(compile(code)), 'jz:i64exp')[0]))
  const slotsOf = (code) => Object.fromEntries(entriesOf(code).map(e => [e.name, e.t ?? {}]))
  const t = slotsOf(src)
  for (const name of ['biquad', 'fir']) {
    is(t[name]['0'], 'Float64Array', `${name}: the input it reads`)
    is(t[name]['1'], 'Float64Array+', `${name}: the output it stores into`)
    is(t[`__jz_${name}:Float32Array`]?.['0'], 'Float32Array', `${name}: its Float32Array variant`)
  }
  // What a carrier does with the element decides as the element's own use does. Each of these
  // has a numeric use beside one that hands the element on or reads it as it is. Where the
  // program computes with the elements and nowhere asks what one is, the array holds numbers by
  // the boundary's contract (the owner's ruling of 2026-12-04): typed, and an element that is
  // none refused by name (`s` of jz:i64exp), where a conversion would answer otherwise than
  // JavaScript does. Where it asks (`typeof`, a test against a string), or only compares, the
  // array is the argument's own to say, and Node's answer over strings is the function's.
  const loose = `
    export let added = (x, n) => { let acc = 0, s = 0; for (let i = 0; i < n; i++) { acc = x[i]; acc += x[i]; s += acc * 1 } return s }
    export let kinds = (x, n) => { let p = 0, s = 0; for (let i = 0; i < n; i++) { p = x[i]; s += p * 1; p = typeof x[i] === 'string' ? 1 : 0; s += p * 1000 } return s }
    export let lastOf = (x, n) => { let last = 0, s = 0; for (let i = 0; i < n; i++) { last = x[i]; s += last * 1 } return last }
    export let asc = (x, n) => { let m = 0, c = 0; for (let i = 0; i < n; i++) { const v = x[i]; if (v < m) c++; m = v } return c }
    export let stepped = (x, n) => { let p = 0, s = 0; for (let i = 0; i < n; i++) { p = x[i]; p--; s += p } return s }
    export let taken = (x, n) => { let s = 0; for (let i = 0; i < n; i++) { let p = x[i]; p--; s += p } return s }
    export let doubled = (x, n) => { let p = 0, c = 0; for (let i = 0; i < n; i++) { p = x[i]; p *= 2; if (p === p) c++ } return c }
    export let chain = (x, n) => { let a = 0, s = 0, b = 0; for (let i = 0; i < n; i++) { a = x[i]; s += a * 1; b = (a = x[i]) } return s + (typeof b === 'string' ? 100 : 0) }
    let held = 0
    export let keep = (x, n) => { let s = 0; for (let i = 0; i < n; i++) { held = x[i]; s += held * 2 } return s }
    export let heldNow = () => held`
  const u = slotsOf(loose), want = oracle(loose), strict = Object.fromEntries(entriesOf(loose).map(e => [e.name, e.s ?? []]))
  // computed with, and handed on: numbers, none converted
  for (const [name, why] of [['added', '`+=` on the carrier may join strings'], ['lastOf', 'the carrier is returned'], ['keep', 'a binding of the module another function reads']]) {
    is(u[name]['0'], 'Float64Array', `${name}: typed, though ${why}`)
    is(strict[name].join(), '0', `${name}: and takes numbers alone`)
  }
  // asked what it is, or only compared: the argument's own kind
  ok(!/^Float/.test(u.kinds?.['0'] ?? ''), 'kinds: the program asks what an element is')
  ok(!/^Float/.test(u.chain?.['0'] ?? ''), 'chain: the element an assignment hands on is asked what it is')
  ok(!/^Float/.test(u.asc?.['0'] ?? ''), 'asc: a carrier that starts at a number proves nothing of what it is compared with')
  // every use converts: the conversion at entry is JavaScript's own, and nothing is refused
  is(u.stepped['0'], 'Float64Array', 'stepped: a step reads the carrier as a number')
  is(u.doubled['0'], 'Float64Array', 'doubled: a compound product reads the carrier as a number, and is the one proof')
  is(u.taken['0'], 'Float64Array', 'taken: so does a step of a local declared with the element')
  is(strict.stepped.join() + strict.taken.join() + strict.doubled.join(), '', 'stepped, taken, doubled: converted, as each use would')
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { exports } = jz(loose, { optimize })
    for (const name of ['added', 'lastOf', 'keep']) {
      is(exports[name]([1.5, 2], 2), want[name]([1.5, 2], 2), `O${optimize} ${name}: over numbers`)
      is(exports[name](Float32Array.of(1.5, 2), 2), want[name](Float32Array.of(1.5, 2), 2), `O${optimize} ${name}: over a Float32Array`)
      is(exports[name](Int16Array.of(3, -2), 2), want[name](Int16Array.of(3, -2), 2), `O${optimize} ${name}: over an Int16Array`)
      throws(() => exports[name]([1, '2'], 2), new RegExp(`argument 0 of ${name}\\(\\) takes an array of numbers, and its element 1 is "2"`), `O${optimize} ${name}: a string among the numbers is refused by its place`)
    }
    is(exports.heldNow(), want.heldNow(), `O${optimize} keep: the module's binding holds the number`)
    throws(() => exports.added([1, , 3], 3), /element 1 is a hole/, `O${optimize} added: a hole is no number`)
    throws(() => exports.added([1, null], 2), /element 1 is null/, `O${optimize} added: nor is null`)
    throws(() => exports.added('12', 2), TypeError, `O${optimize} added: nor a string for the array`)
    is(exports.kinds(['2', '3'], 2), want.kinds(['2', '3'], 2), `O${optimize} kinds: the strings are told`)
    is(exports.asc(['b', 'a'], 2), want.asc(['b', 'a'], 2), `O${optimize} asc: strings compared as strings`)
    is(exports.stepped(['5', '9'], 2), want.stepped(['5', '9'], 2), `O${optimize} stepped: over strings of numbers`)
    is(exports.taken(['5', '9'], 2), want.taken(['5', '9'], 2), `O${optimize} taken: over strings of numbers`)
    is(exports.stepped(Float32Array.of(5.5, 9.25), 2), want.stepped(Float32Array.of(5.5, 9.25), 2), `O${optimize} stepped: over a Float32Array`)
    is(exports.doubled(Float64Array.of(1, NaN, 3), 3), want.doubled(Float64Array.of(1, NaN, 3), 3), `O${optimize} doubled: the elements that are numbers`)
    is(exports.chain(['1', '2'], 2), want.chain(['1', '2'], 2), `O${optimize} chain: the string the assignment handed on`)
  }
})

// A parameter the body reads and stores by index alone, whose elements are not numbers by what
// the body does with them (one is returned, compared with another, copied with no arithmetic),
// is the argument's own kind to say: an open slot. The function under the public name takes it
// as it comes; a variant of each float kind, hidden and listed first (`v` of jz:i64exp), types
// it, and the host calls one only where the argument is a typed array of exactly its kind
// (interop.js kindDispatch: any conversion costs more than the body that leaves the slot open).
// A plain array, a string, a typed array of another kind take a body that leaves it as it comes.
const open = `
export let gainr = (x, y, n, g) => { for (let i = 0; i < n; i++) y[i] = x[i] * g; return y[n - 1] }
export let biquadr = (x, y, n, b0, b1, b2, a1, a2) => { let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < n; i++) { const v = x[i], o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = v; y2 = y1; y1 = o; y[i] = o } return y[n - 1] }
export let peak = (x, n) => { let m = x[0]; for (let i = 1; i < n; i++) { const v = x[i]; if (v > m) m = v } return m }
export let copy = (x, y, n) => { for (let i = 0; i < n; i++) y[i] = x[i]; return n }
export let first = (x, n) => { let s = 0; for (let i = 0; i < n; i++) s += x[i] * 2; return x[0] }
export let swap = (x, i, j) => { const t = x[i]; x[i] = x[j]; x[j] = t; return x[i] }
export let third = (x) => x[2]
export let digits = (s) => { let i = 0, n = s.length; let peek = () => i < n ? s[i] : ''; let next = () => { let c = peek(); i++; return c }; let isDigit = (c) => c >= '0' && c <= '9'; let total = 0; while (i < n) { let c = next(); if (isDigit(c)) total = total * 10 + (c.charCodeAt(0) - 48) } return total }
export let pole = (x, y, n, a) => { let s = 0; for (let i = 0; i < n; i++) { s = s + a * (x[i] - s); y[i] = s } return n }
export let mixr = (a, b, n) => { for (let i = 0; i < n; i++) a[i] = a[i] * 0.5 + 0.1; return b[0] }
export let both = (x, n) => { let s = 0; for (let i = 0; i < n; i++) s += x[i] * 2; return top(x, n) + s }
export let leads = (x, n) => { let m = x[0]; for (let i = 1; i < n; i++) if (x[i] > m) m = x[i]; x[0] = m; return x }
const top = (a, n) => { let m = a[0]; for (let i = 1; i < n; i++) if (a[i] > m) m = a[i]; return m }
export let peakOf = (x, n) => top(x, n)`

for (const optimize of levels(0, 2, 3, 'size'))
  test(`call boundary: an argument takes the body of its own kind, at ${optimize}`, () => {
    const want = oracle(open), { exports } = jz(open, { optimize })
    // (a plain array takes its numbers back, and a string the body stored stays in the module:
    // interop.js backArray. `back` false leaves such an argument unread after the call.)
    const check = (label, name, make, back = true) => {
      const a = make(), b = make()
      is(exports[name](...b), want[name](...a), `${label}: result at ${optimize}`)
      if (back) ok(a.every((x, i) => typeof x !== 'object' || x === null || same(x, b[i])), `${label}: arguments after the call at ${optimize}`)
    }
    const kinds = [Float64Array, Float32Array, Array, Int16Array, Uint8Array]
    for (const X of kinds) for (const Y of kinds) {
      check(`gainr(${X.name}, ${Y.name})`, 'gainr', () => [fill(X, 9, i => wave(i) * 30), fill(Y, 9, () => 0), 9, 0.3])
      check(`biquadr(${X.name}, ${Y.name})`, 'biquadr', () => [fill(X, 17, i => wave(i) * 30), fill(Y, 17, () => 0), 17, 0.2, 0.3, 0.2, -0.5, 0.1])
      check(`copy(${X.name}, ${Y.name})`, 'copy', () => [fill(X, 7, i => wave(i) * 30), fill(Y, 7, () => 0), 7])
    }
    for (const X of kinds) {
      check(`peak(${X.name})`, 'peak', () => [fill(X, 11, i => wave(i) * 30), 11])
      check(`peakOf(${X.name})`, 'peakOf', () => [fill(X, 11, i => wave(i) * 30), 11])
      check(`first(${X.name})`, 'first', () => [fill(X, 5, i => wave(i) * 30), 5])
      check(`swap(${X.name})`, 'swap', () => [fill(X, 5, i => wave(i) * 30), 1, 3])
      check(`third(${X.name})`, 'third', () => [fill(X, 5, i => wave(i) * 30)])
    }
    // what a typed array's elements could never be: the function as written answers
    check('peak of strings', 'peak', () => [['pear', 'apple', 'quince', 'fig'], 4])
    check('peak of numbers in strings', 'peak', () => [['9', '10', '8'], 3])
    // (a helper the parameter is handed to takes it as an array of anything: so does the export)
    check('peakOf strings', 'peakOf', () => [['pear', 'apple', 'quince', 'fig'], 4])
    // (and one that computes with the elements beside it takes numbers, which no call converts)
    throws(() => exports.both(['10', '9', '8'], 3), /argument 0 of both\(\) takes an array of numbers, and its element 0 is "10"/, `both of numbers in strings is refused at ${optimize}`)
    throws(() => exports.first(['7', '8'], 2), /argument 0 of first\(\) takes an array of numbers, and its element 0 is "7"/, `first of strings is refused at ${optimize}`)
    for (const X of kinds) check(`both(${X.name})`, 'both', () => [fill(X, 7, i => wave(i) * 30), 7])
    // a slot the body stores into and reads back beside an open one: each pairing has a body
    // (a Float32Array in place with a plain array at the open slot ran its own variant before
    // the open slot had any, and still does)
    for (const A of [Float64Array, Float32Array, Array]) for (const B of kinds)
      check(`mixr(${A.name}, ${B.name})`, 'mixr', () => [fill(A, 6, i => wave(i) * 3), fill(B, 3, i => i + 7), 6])
    check('mixr(Float32Array, strings)', 'mixr', () => [fill(Float32Array, 6, i => wave(i) * 3), ['first', 'second'], 6])
    check('copy of strings', 'copy', () => [['a', 'b', 'c'], [1, 2, 3], 3], false)
    check('swap of strings and numbers', 'swap', () => [['one', 'two', 3, 4.5], 0, 3], false)
    check('third of a string', 'third', () => ['jazz'])
    check('digits of a string', 'digits', () => ['x12-y3'])
    check('gainr of strings', 'gainr', () => [['1', '2', 'c'], ['p', 'q', 'r'], 2, 2])
    // an argument the body returns is the host's own object: such a parameter has no variant
    for (const K of [Float64Array, Float32Array, Array]) {
      const a = fill(K, 5, i => wave(i) * 30), b = fill(K, 5, i => wave(i) * 30)
      ok(exports.leads(b, 5) === b, `leads(${K.name}): the argument itself comes back at ${optimize}`)
      ok(same(want.leads(a, 5), b), `leads(${K.name}): with what the body stored at ${optimize}`)
    }
    // one array at both slots is one storage in every body (a kind that would round where the
    // body reads back what it stored is refused, as the contract has it: the test above)
    for (const K of [Float64Array, Float32Array, Array]) check(`gainr(x, x) of ${K.name}`, 'gainr', () => { const x = fill(K, 6, i => i + 1); return [x, x, 6, 0.5] })
    for (const K of kinds) check(`copy(x, x) of ${K.name}`, 'copy', () => { const x = fill(K, 6, i => i + 1); return [x, x, 6] })
  })

test('call boundary: the slots of a body an argument alone types take no other kind', () => {
  if (belowOpt(2)) return   // (a body for the argument's kind is a copy: the levels that make copies)
  const entries = JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(compile(open)), 'jz:i64exp')[0]))
  const of = Object.fromEntries(entries.map(e => [e.name, e]))
  // gainr: the input is a numeric array by its product; the output, which is returned from, is open
  is(of.gainr.t['0'], 'Float64Array', 'gainr: the input converts, as before')
  ok(!/^Float/.test(of.gainr.t['1'] ?? ''), 'gainr: the public function leaves the output as it comes')
  is(of.gainr.x, undefined, 'gainr: no exact slot under the public name')
  is(JSON.stringify(of.gainr.v), JSON.stringify(['__jz_gainr:F64', '__jz_gainr:F32', '__jz_gainr:Float32Array']),
    'gainr: the variants that type the open slot come first, then the input\'s own kind')
  for (const [key, kind] of [['F64', 'Float64Array'], ['F32', 'Float32Array']]) {
    is(of[`__jz_gainr:${key}`].t['0'], kind, `gainr:${key}: the input`)
    is(of[`__jz_gainr:${key}`].t['1'], kind + '+', `gainr:${key}: the output typed`)
  }
  ok(!/^Float/.test(of['__jz_gainr:Float32Array'].t['1'] ?? ''), 'gainr:Float32Array, the input\'s variant, leaves the output open')
  // (swap's indices are parameters, a dictionary's keys for all the body shows: it has no variant;
  // digits reads its parameter as text, by the summary's demand: a typed array is no argument for it)
  ok(!of.swap.v, 'swap: no variant')
  ok(!of.digits?.v, 'digits: no variant for a parameter read as text')
  // (first computes with its elements and returns one: numbers, typed under the public name)
  is(of.first.t['0'], 'Float64Array', 'first: typed under the public name')
  is(JSON.stringify(of.first.s), '[0]', 'first: and held to numbers')
  is(JSON.stringify(of.first.v), JSON.stringify(['__jz_first:Float32Array']), 'first: its other kind a variant')
  for (const name of ['peak', 'copy', 'third']) {
    ok(!/^Float/.test(of[name]?.t?.['0'] ?? ''), `${name}: open under the public name`)
    is(JSON.stringify(of[name].v), JSON.stringify([`__jz_${name}:F64`, `__jz_${name}:F32`]), `${name}: a body for each float kind, and no other`)
    is(of[`__jz_${name}:F64`].t['0'].replace('+', ''), 'Float64Array', `${name}:F64 types it`)
  }
  // a typed body reads no kind at run time: its loop dispatches on nothing
  const wat = compile(open, { wat: true })
  for (const name of ['gainr$F64', 'peak$F64', 'copy$F32']) {
    const at = wat.indexOf(`(func $${name}`)
    ok(at >= 0, `${name} is a function of the module`)
    const body = wat.slice(at, wat.indexOf('\n  (func ', at + 1))
    ok(!/call \$__(dyn_|typed_idx_tagged|ihash)/.test(body), `${name} dispatches on no array's kind`)
  }
  // the size tier keeps the one body
  ok(!WebAssembly.Module.exports(new WebAssembly.Module(compile(open, { optimize: 'size' }))).some(e => e.name.startsWith('__jz_peak:')), 'no variant of an open slot at the size tier')
  // the body that runs, by the runtime's own count of an element read that asks the array its kind
  // (helperCounters, which the compiler built by itself does not take: test/_matrix.js onKernel):
  // a typed array of a variant's kind runs the variant; any other the function as written
  if (onKernel()) return
  const counted = jz(open, { helperCounters: true }), asks = counted.instance.exports.__hc_typed_idx_tagged
  const asked = (call) => { const before = asks.value; call(); return Number(asks.value - before) }
  is(asked(() => counted.exports.peak(Float64Array.of(1, 9, 3, 4), 4)), 0, 'peak(Float64Array): its variant')
  is(asked(() => counted.exports.peak(Float32Array.of(1, 9, 3, 4), 4)), 0, 'peak(Float32Array): its variant')
  ok(asked(() => counted.exports.peak(Int16Array.of(1, 9, 3, 4), 4)) > 0, 'peak(Int16Array): the function as written')
  is(asked(() => counted.exports.gainr(Float64Array.of(1, 9, 3, 4), new Float64Array(4), 4, 2)), 0, 'gainr(Float64Array, Float64Array): its variant')
  ok(asked(() => counted.exports.gainr(Float64Array.of(1, 9, 3, 4), new Int16Array(4), 4, 2)) > 0, 'gainr(Float64Array, Int16Array): the function as written')
  // a parameter whose stores are numbers once its input is typed is the contract's, not an open
  // slot: the open slots are asked for when the rounds have typed all they can
  is(of.pole.t['1'], 'Float64Array+', 'pole: the output is typed under the public name')
  is(JSON.stringify(of.pole.v), JSON.stringify(['__jz_pole:Float32Array']), 'pole: and has the one variant it had')
})

test('call boundary: a parameter a closure rebinds crosses as the number its arithmetic reads', () => {
  // The closure leaves the parameter no local rep, but the summary reads it as a
  // number and its arithmetic is emitted raw: the host's ToNumber has to reach it.
  const code = `export function f(k){const bump=()=>{k=k+1};bump();return k-1}
    export function g(a){let b=a;const w=()=>{a=[9]};w();b[0]=7;return a[0]}`
  const want = oracle(code)
  for (const optimize of ownedLevels(0, 1, 2, 'size')) {
    const { f, g } = jz(code, { optimize }).exports
    for (const x of [true, 1, '2', undefined, null]) is(f(x), want.f(+x), `O${optimize} f(${x})`)
    const mine = [1], theirs = [1]
    is(g(mine), want.g(theirs), `O${optimize} g: the rebound array`)
    is(mine[0], theirs[0], `O${optimize} g: the element written through the alias comes back`)
  }
})

test('call boundary: the variants stay hidden, their advisories speak once', () => {
  const warnings = []
  const { exports } = jz(src, { warnings: w => warnings.push(w) })
  is(Object.keys(exports).filter(k => k.includes(':')).length, 0, 'no variant among the exports')
  ok(!warnings.some(w => /\$(Float32Array|mixed)/.test(`${w.fn} ${w.message}`)), 'no advisory names a variant')
})

test('call boundary: a typed array the module keeps on a host object stays its storage', () => {
  if (onWasi()) return
  // interop.js __ext_set files a live view and wrapVal reads it back as the
  // module's own storage: state carried on a caller's options object accumulates.
  const src = `export let bag = (p, x) => { const s = p.state ??= new Float64Array(2); s[0] = s[0] * 0.5 + x; return s[0] }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const want = oracle(src), { exports } = jz(src, { optimize })
    const a = {}, b = {}
    for (let i = 0; i < 5; i++) is(exports.bag(b, 3), want.bag(a, 3), `call ${i} at ${optimize}`)
    is(b.state[0], a.state[0], `the host reads the module's state at ${optimize}`)
  }
})

// The boundary's ToNumber is the host's alone: an exported parameter the program's own call
// passes a string, or a value of a list that holds one, is that string there, as JavaScript has
// it (`n + 1` concatenates, a loop test converts it each round), not the NaN its bits would be.
test('call boundary: an exported parameter a call inside passes a string is that string', () => {
  const src = `export let f = (n) => { let c = 0; for (let i = 0; i + 1 < n; i++) c++; return c }
    export let a = () => { const xs = ['10', 7.5]; return [f(xs[0]), f(xs[1])] }
    export let c = () => f('10')
    export let g = (n) => n + 1
    export let h = () => g('10')
    export let k = (n) => { let c = 0; for (let i = 0; i + 1 < n; i++) c++; return [c, n + 1] }
    export let m = () => k('10')`
  const want = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const { exports } = jz(src, { optimize })
    for (const name of ['a', 'c', 'h', 'm']) is(exports[name](), want[name](), `${name} at ${optimize}`)
    is(exports.f(4), want.f(4), `f from the host at ${optimize}`)
    is(exports.g(5), want.g(5), `g from the host at ${optimize}`)
  }
})

// A kernel written the way JavaScript writes one, its loop bounded by its array's length. The
// parameter was read as text for that member alone (the summary's string demand counts `.length`
// against a number, which is another question), so no body was typed for a kind and a typed
// array ran the body that asks each element what it is. What says text is an element used as
// one (param-numeric.js elemText): compared with a string, joined to one, asked its code.
test('call boundary: a kernel bounded by its array\'s length has a body for each kind', () => {
  const src = `
    export let lowpass = (x) => { for (let i = 1; i < x.length; i++) x[i] = x[i] * 0.3 + x[i - 1] * 0.7; return x[x.length - 1] }
    export let accum = (x) => { for (let i = 1; i < x.length; i++) x[i] += x[i - 1] }
    export let largest = (a) => { let m = a[0]; for (let i = 1; i < a.length; i++) if (a[i] > m) m = a[i]; return m }
    export let reverse = (a) => { for (let i = 0, j = a.length - 1; i < j; i++, j--) { const t = a[i]; a[i] = a[j]; a[j] = t } }
    export let copy = (a, b) => { for (let i = 0; i < a.length; i++) b[i] = a[i] }
    export let join = (s) => { let out = ''; for (let i = 0; i < s.length; i++) out += s[i] + ','; return out }
    export let concat = (s) => { let out = ''; for (let i = 0; i < s.length; i++) out = out + s[i]; return out }
    export let lengths = (s) => { let n = 0; for (let i = 0; i < s.length; i++) n += s[i].length; return n }
    export let charAt = (s, k) => { const ch = k < s.length ? s[k] : ''; return ch }
    export let listed = (s) => { let out = ''; for (let i = 0; i < s.length; i++) out = \`\${out}\${s[i]};\`; return out }`
  const of = Object.fromEntries(JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(compile(src)), 'jz:i64exp')[0])).map(e => [e.name, e]))
  // (a body for the argument's kind is a copy: the levels that make copies)
  if (!belowOpt(2)) for (const name of ['lowpass', 'accum', 'largest', 'reverse', 'copy']) ok(of[name]?.v?.length >= 2, `${name}: a body for Float64Array and one for Float32Array`)
  // an element joined to a string's literal, to a string the body builds, asked a member,
  // answered beside a string, set in a template
  for (const name of ['join', 'concat', 'lengths', 'charAt', 'listed']) ok(!of[name]?.v, `${name}: none for a parameter whose element is read as text`)
  const want = oracle(src), { exports } = jz(src)
  for (const C of [Float64Array, Float32Array, Array, Int16Array]) {
    const make = () => C.from({ length: 9 }, (_, i) => Math.round(wave(i) * 30) / 4)
    for (const name of ['lowpass', 'accum', 'largest', 'reverse']) {
      const a = make(), b = make()
      is(exports[name](a), want[name](b), `${name}(${C.name}): result`)
      is([...a], [...b], `${name}(${C.name}): the array after the call`)
    }
    const a = make(), o1 = new C(9), o2 = new C(9)
    exports.copy(a, o1); want.copy(a, o2); is([...o1], [...o2], `copy(${C.name})`)
  }
  for (const name of ['join', 'concat', 'lengths', 'listed']) for (const arg of ['abc', ['x', 'yz']]) is(exports[name](arg), want[name](arg), `${name}(${JSON.stringify(arg)})`)
  is(exports.charAt('abc', 1), want.charAt('abc', 1)); is(exports.charAt('abc', 7), want.charAt('abc', 7))
})

// An export the module also calls. One body served the host and the module, so the host's
// argument, which may be anything, was every caller's: `fib(n - 1)` handed a number to a
// parameter that had to take a string, and a kernel a second export calls had no typed slot.
// The module's calls go to a copy of its own (narrow/param-abi.js splitHostEntries), typed by
// those calls; the export is the host's alone, and the boundary's contracts are its own. Where the
// level splits the host's world from the module's, ahead of the inliners (splitHostWorld), the
// calls the export's own body makes of it are the host's world's and go to that world's copy
// (`$host`): the same function, by the pass that makes it sooner.
test('call boundary: an export the module also calls is the host\'s, the module calling a copy of its own', () => {
  const src = `
    let calls = 0
    export let fib = (n) => n < 2 ? n : fib(n - 1) + fib(n - 2)
    export let countdown = (n) => { calls++; return n > 0 ? countdown(n - 1) : calls }
    export let gain = (inp, out, g) => { for (let i = 0; i < inp.length; i++) out[i] = inp[i] * g }
    export let twice = (inp, out, g) => { gain(inp, out, g); gain(out, out, 2) }
    function scaled(n) { return n < 1 ? n : scaled(n - 1) * 2 }
    export { scaled as doubling }
    export let tri = (n) => n < 1 ? n : n + tri(n - 1)
    export let applied = (n) => [1, 2, 3].map(tri).length + tri(3) + n
    export let fibn = (n) => { n = +n; return n < 2 ? n : fibn(n - 1) + fibn(n - 2) }
    export let nth = (v, n) => n < 1 ? (n === 0 ? v : n) : nth(v, n - 1)
    export let tag = (v, n) => n < 1 ? (typeof v === 'string' ? 'text' : v == null ? 'none' : n) : tag(v, n - 1)`
  // (the copies' forms, at the default level and up: a lower one leaves each as it was written)
  if (!belowOpt(2)) {
    // the fib the module calls is arithmetic alone: no value asked what it is, no helper called
    const wat = compile(src, { wat: true }), at = wat.indexOf('(func $fib$host\n'), own = wat.slice(at, wat.indexOf('\n  (func ', at + 1))
    ok(at >= 0, 'the module calls a fib of its own')
    ok(!/reinterpret|call \$__/.test(own), `the fib the module calls is arithmetic alone: ${own.match(/reinterpret|call \$__\w+/)?.[0]}`)
    // (an export the module also takes as a value: the value and the host keep the name, the module's calls
    // go to a copy; and one whose body makes its parameter a number is told nothing by the module's calls)
    ok(wat.includes('(func $tri$own'), 'a function the module also takes as a value: the module calls a copy of its own')
    ok(!/\(func \$fibn\$(own|host)/.test(wat), 'so does one whose body converts its parameter')
    ok(wat.includes('(func $nth$host'), 'the module calls an nth of its own')
    // (an export under another name: the name is the host's function's still, and the copy the module calls is arithmetic alone)
    const sat = wat.indexOf('(func $scaled$host\n'), scaled = wat.slice(sat, wat.indexOf('\n  (func ', sat + 1))
    ok(sat >= 0 && !/reinterpret|call \$__/.test(scaled), `the scaled the module calls is arithmetic alone: ${scaled.match(/reinterpret|call \$__\w+/)?.[0]}`)
  }
  const want = oracle(src), { exports } = jz(src)
  // the host's argument is the host's: a string comes back the string it was, as JavaScript's does
  for (const n of [0, 1, 2, 10, 20, '1', '0', '7', 2.5, -1]) is(exports.fib(n), want.fib(n), `fib(${JSON.stringify(n)})`)
  is(exports.countdown(5), want.countdown(5)); is(exports.countdown(3), want.countdown(3), 'what the function keeps is one state, whoever calls')
  for (const n of [4, 0.5, '0.5', '3']) is(exports.doubling(n), want.doubling(n), `an export under another name: doubling(${JSON.stringify(n)})`)
  is(exports.fibn('10'), want.fibn('10'))
  // what the host hands the export reaches the module's copy through the export's own calls
  for (const [v, n] of [['x', 3], ['x', 0], [7, 2], ['x', -1], [null, 1]]) is(exports.nth(v, n), want.nth(v, n), `nth(${JSON.stringify(v)}, ${n})`)
  // (a test of what the host handed is the export's to make, and the copy's in turn)
  for (const [v, n] of [['x', 2], ['x', 0], [7, 1], [undefined, 3], [null, 0], [7, -2]]) is(exports.tag(v, n), want.tag(v, n), `tag(${JSON.stringify(v)}, ${n})`)
  is(exports.applied(6), want.applied(6)); for (const n of [3, '1', '0']) is(exports.tri(n), want.tri(n), `tri(${JSON.stringify(n)})`)
  // the kernel is typed for the host though another export calls it
  const of = Object.fromEntries(JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(compile(src)), 'jz:i64exp')[0])).map(e => [e.name, e]))
  is(of.gain?.t?.[0], 'Float64Array', 'gain reads a typed slot'); ok(of.gain?.v?.length >= 1, 'and has a body for another kind')
  for (const C of [Float64Array, Float32Array, Array]) {
    const a = C.from({ length: 9 }, (_, i) => Math.round(wave(i) * 30) / 4), o1 = new C(9), o2 = new C(9)
    exports.gain(a, o1, 0.5); want.gain(a, o2, 0.5); is([...o1], [...o2], `gain(${C.name})`)
    exports.twice(a, o1, 0.5); want.twice(a, o2, 0.5); is([...o1], [...o2], `twice(${C.name})`)
  }
  // What the host may hand an export is one thing at every level: the kernel takes arrays of numbers
  // and refuses a string by name whether its calls inside were split, spliced or left as written.
  for (const optimize of [0, 1, 2, 'speed', 'size']) {
    const e = jz(src, { optimize }).exports, js = oracle(src)
    throws(() => e.gain('124', new Float64Array(3), 1), err => err instanceof TypeError && /argument 0 of gain\(\) must be an array of numbers/.test(err.message), `gain refuses a string at ${optimize}`)
    const a = Float64Array.of(1, 2, 3), o1 = new Float64Array(3), o2 = new Float64Array(3)
    e.twice(a, o1, 0.5); js.twice(a, o2, 0.5); is([...o1], [...o2], `twice at ${optimize}`)
    for (const n of [10, '7', 2.5]) is(e.fib(n), js.fib(n), `fib(${JSON.stringify(n)}) at ${optimize}`)
  }
})

test('call boundary: the copy the module calls is the function it would have with no export', () => {
  // The copy is typed by the module's calls, the summary taken again once the host is no caller
  // of it. At the speed tier it is then, names apart, the function the same program has where it
  // exports none; with the summary as it stood before the split it keeps the forms the host's
  // arguments ask for (the strip 9,772 characters where 8,787, the sum 11,242 where 10,664).
  if (belowOpt(2)) return
  const progs = {
    'a strip of two arrays': (exp) => `${exp}let scale = (d, s, n, g) => { for (let i = 0; i < n; i++) d[i] = s[i] * g; return d[0] }
      export let main = (nIn) => {
        const a = new Float64Array(64), b = new Float64Array(64)
        for (let i = 0; i < 64; i++) a[i] = i * 0.5 + 1
        return scale(b, a, nIn | 0, 3) + scale(a, b, nIn | 0, 0.5)
      }`,
    'a sum': (exp) => `${exp}let scale = (a, n) => { let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s }
      export let main = (n) => { const a = new Float64Array(32); for (let i = 0; i < 32; i++) a[i] = i; return scale(a, n | 0) + scale(a, 8) }`,
  }
  const shape = (src, name) => funcWat(compile(src, { wat: true, optimize: 'speed' }), name).replace(/\$[^\s()]+/g, '$')
  for (const [label, mk] of Object.entries(progs)) {
    const exported = mk('export '), own = shape(exported, 'scale$own'), alone = shape(mk(''), 'scale')
    ok(own === alone, `${label}: the copy is the module's function, names apart (${own.length} characters, ${alone.length})`)
    const want = oracle(exported), got = jz(exported, { optimize: 'speed' }).exports
    for (const n of [0, 1, 7, 33, 64]) is(got.main(n), want.main(n), `${label}: main(${n})`)
  }
})

test('call boundary: the helpers an export shares with the module are the module\'s, the host\'s world calling copies', () => {
  // A library's exported functions, a second export that drives them. A helper the export calls
  // with the host's value was the module's helper too: one body, its parameter anything, each
  // element read behind a test of what it holds (the three below 14 to 24 times slower exported
  // than not, on an Apple M4 at the speed tier). The host's world calls copies of what both
  // reach (narrow/param-abi.js splitHostWorld): what the driver runs is then, names apart, what
  // it runs in the same program with the `export` taken off.
  if (belowOpt(2)) return
  const data = `
    const A = [], B = [], O = []
    for (let i = 0; i < 64; i++) { A.push(i * 7 % 13 - 6); B.push(i * 5 % 11 - 5); O.push(0) }`
  const libs = {
    // (two sites: the loop stays a function, the module's and the host's)
    'a helper with a loop': [`
      function dot(v, w, n) { let s = 0; for (let i = 0; i < n; i++) s += v[i] * w[i]; return s }
      export function proj(v, w, n) { return dot(v, w, n) / (dot(w, w, n) + 1) }`, 'proj(A, B, 64)', ['dot']],
    'an element through a helper, its index read off a second array': [`
      const M = 0x0fffffff
      const vx = (v, ix, s) => v[(ix[s] & M) * 2]
      const vy = (v, ix, s) => v[(ix[s] & M) * 2 + 1]
      function cross(i, j, n, v, ix) { let c = 0; for (let k = 0; k < n; k++) { if (k === i || k === j) continue; c += (vx(v, ix, i) - vx(v, ix, k)) * (vy(v, ix, j) - vy(v, ix, k)) } return c }
      export function twist(v, n) {
        const ix = new Array(n)
        for (let i = 0; i < n; i++) ix[i] = n - 1 - i
        let t = 0
        for (let i = 0; i + 1 < n; i++) t += cross(i, i + 1, n, v, ix) + cross(i + 1, i, n, v, ix)
        return t
      }`, 'twist(A, 32)', []],
    'an output array': [`
      function scale(out, v, n, k) { for (let i = 0; i < n; i++) out[i] = v[i] * k; return n }
      export function both(out, v, n) { return scale(out, v, n, 2) + scale(out, v, n, 0.5) }`, 'both(O, A, 64)', ['scale']],
    // (a helper that calls itself, and one only the export reaches, which is the host's as it stands)
    'a helper that calls itself': [`
      function fold(v, lo, hi) { if (hi - lo < 2) return v[lo]; const mid = (lo + hi) >> 1; return fold(v, lo, mid) - fold(v, mid, hi) }
      function first(v) { return v[0] }
      export function ends(v, n) { return fold(v, 0, n) + first(v) }`, 'fold(A, 0, 64) + fold(B, 0, 16)', ['fold']],
    // (the module's own code calls the export as it loads; an export of numbers alone calls it too)
    'an export the module calls as it loads': [`
      function total(v, n) { let s = 0; for (let i = 0; i < n; i++) s += v[i]; return s }
      export function mean(v, n) { return total(v, n) / n }
      const seed = [3, 1, 4, 1, 5, 9, 2, 6]
      const kept = mean(seed, 8) + mean(seed, 4)
      export let held = (k) => kept * k + mean(seed, 2) + mean(seed, 6)`, 'mean(A, 64) + mean(B, 32) + kept', ['total', 'mean']],
  }
  const drive = (call) => `\n      export let run = (n) => { let t = 0; for (let i = 0; i < n; i++) t += ${call}; return t }`
  // names apart, a number many functions use (a global of the module's) read where it stands (`unpooled`),
  // and a function of the runtime's, which is one function for both worlds: where every site of a program
  // hands it one constant it takes the constant in (watr's `spec`) and its sites are an operand shorter, and
  // the host's copy, with a count of its own, is a site only the exporting program has (`new Array(n)`,
  // module/array.js `__arr_holes`). A parameter the other program's function has lost is read out of the sites.
  const params = (wat) => new Map([...wat.matchAll(/\(func (\$__[^\s()]+)((?:\s*\(param \$[^\s()]+ \w+\))*)/g)].map(m => [m[1], [...m[2].matchAll(/\(param (\$[^\s()]+)/g)].map(p => p[1])]))
  const tree = (text) => { const open = [[]]; for (const t of text.match(/[()]|[^\s()]+/g)) t === '(' ? open.push([]) : t === ')' ? open.at(-2).push(open.pop()) : open.at(-1).push(t); return open[0][0] }
  const shape = (wat, other, ...names) => {
    const here = params(wat), there = params(other)
    const kept = (n) => n[0] === 'call' && here.has(n[1]) && there.has(n[1]) ? n.filter((_, i) => i < 2 || there.get(n[1]).includes(here.get(n[1])[i - 2])) : n
    const read = (n) => Array.isArray(n) ? kept(n).map(read) : n[0] === '$' ? '$' : n
    return JSON.stringify(read(tree(funcWat(unpooled(wat), ...names))))
  }
  // (the driver is an export in both: where the host's functions may throw the module starts itself at an
  // export's first call, not as it loads, and the code after that call differs: an array the start may have
  // moved is found again. It calls the same functions beside.)
  const calls = (text) => [...new Set(text.match(/call \$[^\s()]+/g) ?? [])].map(c => c.replace(/\$own$/, '')).filter(c => c !== 'call $__start' && c !== 'call $__ptr_offset_fwd').sort().join(' ')
  const defined = (wat) => [...wat.matchAll(/\(func \$([^\s)]+)/g)].map(m => m[1]).filter(n => !n.startsWith('_') && !n.endsWith('$exp'))
  for (const [label, [lib, call, kept]] of Object.entries(libs)) {
    const exported = lib + data + drive(call), alone = lib.replace(/export function /g, 'function ') + data + drive(call)
    // (level 2 beside the default: there the export stays a function its driver calls, and it is what the
    // compiler compiled by itself takes `true` for)
    for (const optimize of [true, 'speed', 2]) {
      const mine = compile(exported, { wat: true, optimize }), bare = compile(alone, { wat: true, optimize })
      // every function of the program with no export is the module's here: an export's under its copy's name
      const names = defined(bare)
      for (const name of kept) ok(names.includes(name), `${label}, ${optimize}: ${name} stays a function`)
      for (const name of names) {
        if (name === 'run') { is(calls(funcWat(mine, 'run')), calls(funcWat(bare, 'run')), `${label}, ${optimize}: the driver calls what it calls in the program with no export`); continue }
        const a = shape(mine, bare, name + '$own', name), b = shape(bare, mine, name)
        ok(a === b, `${label}, ${optimize}: ${name} is the function of the program with no export (${a.length} characters, ${b.length})`)
      }
      const want = oracle(exported), got = jz(exported, { optimize }).exports
      for (const n of [0, 1, 3]) is(got.run(n), want.run(n), `${label}, ${optimize}: run(${n})`)
    }
  }
  // The host's world runs the same program: each export answers as JavaScript does for the
  // arrays the host hands it, a plain array, a typed one of either width, and the driver after.
  const of = (C, f) => C.from({ length: 64 }, (_, i) => f(i))
  for (const optimize of [true, 'speed']) {
    for (const C of [Array, Float64Array, Float32Array]) {
      const a = of(C, i => i * 7 % 13 - 6), b = of(C, i => i * 5 % 11 - 5)
      const run = (label, name, args) => {
        const src = libs[label][0] + data + drive(libs[label][1]), want = oracle(src), got = jz(src, { optimize }).exports
        const o1 = args(), o2 = args()
        is(got[name](...o1), want[name](...o2), `${label}, ${optimize}: ${name}(${C.name})`)
        ok(o1.every((x, i) => typeof x !== 'object' || same(x, o2[i])), `${label}, ${optimize}: ${name}(${C.name}) leaves the arrays as JavaScript does`)
        is(got.run(2), want.run(2), `${label}, ${optimize}: run after ${name}(${C.name})`)
      }
      run('a helper with a loop', 'proj', () => [a, b, 64])
      run('an element through a helper, its index read off a second array', 'twist', () => [a, 32])
      run('an output array', 'both', () => [new C(64), a, 64])
      run('a helper that calls itself', 'ends', () => [a, 64])
      run('an export the module calls as it loads', 'mean', () => [a, 64])
    }
  }
  // Which functions are two. A root is an export of the program's the host may hand anything; the
  // module's world is its own code, the exports that are no roots, a function taken as a value,
  // and what those call.
  const two = `
    function total(v, n) { let s = 0; for (let i = 0; i < n; i++) s += v[i]; return s }
    function norm(v, n) { return total(v, n) / n + deep(v) }
    function last(v, n) { return v[n - 1] }
    function mid(v, n) { return total(v, n) - last(v, n) }
    function tally(...xs) { return xs.length }
    const sq = (x) => x * x
    const cube = (x) => x * x * x
    function deep(v) { return v[0] }
    export { deep as bottom }
    export let half = (x) => x * 0.5
    export let third = (x) => x / 3
    export function count(...xs) { return xs.length }
    function edge(v) { return v[v.length - 1] }
    export function head(v) { return v[0] + edge(v) }
    export function inner(v, n) { return norm(v, n) + sq(v[1]) + deep(v) }
    export function outer(v, n) { return inner(v, n) + mid(v, n) + tally(...v) + third(n) + count(...v) + cube(v[0]) + edge(v) }
    const seed = [3, 1, 4, 1, 5, 9, 2, 6]
    const first = head(seed)
    export let run = (k) => norm(seed, 8) * k + inner(seed, 4) + half(k) + tally(...seed) + count(...seed) + [1, 2, 3].map(k < 0 ? cube : sq)[1] + first`
  {
    // (each function as written: nothing spliced, nothing the tail merges, and no copy for the kind of
    // array a call hands, which is another pass's: test/array-kinds.js)
    const text = compile(two, { wat: true, optimize: { level: 2, sourceInline: false, watr: false, splitArrayKinds: false } })
    const has = (name) => text.includes(`(func $${name}\n`) || text.includes(`(func $${name} `)
    const callsOf = (name) => [...new Set(funcWat(text, name).match(/call \$[^_\s()][^\s()]*/g) ?? [])].map(c => c.slice(6)).sort().join(' ')
    // what both worlds call: the module keeps the function, the host's world calls its copy
    ok(has('total') && has('total$host') && has('norm') && has('norm$host'), 'a helper both worlds call is two, and one it calls')
    is(callsOf('norm'), 'deep$own total', 'the module\'s calls the module\'s, and its copy of a root')
    is(callsOf('norm$host'), 'deep$host total$host', 'the copy calls the copies, the host\'s world\'s copy of a root among them, and none of the module\'s')
    // (a function taken as a value is the module's, a start of its world, as the root's call of it is the host's:
    // `map` calls the value with numbers, the module calls it nowhere else by name, and the host's world calls a
    // copy, as of any helper both reach)
    ok(has('sq') && has('sq$host') && !has('sq$own'), 'a function the module takes as a value is the module\'s, the host\'s world calling a copy')
    ok(has('cube') && has('cube$host'), 'and so where the module only takes it as a value, calling it nowhere by name')
    // a root the module calls: the module's calls go to a copy, an export's under another name too
    is(callsOf('run'), 'count half inner$own norm tally', 'the driver calls the module\'s functions, the export\'s copy among them')
    is(callsOf('inner$own'), 'deep$own norm sq', 'the module\'s copy of the export calls the module\'s helpers, and its copy of a root')
    // (a root's call of another root is the host's world's, and goes to that world's copy of it where
    // the root called has a parameter it uses as an array, or is handed a value of a known kind: the
    // root proper is then the host's call alone, whose contract the boundary settles ahead of the
    // inliners, and an array the host's world made and handed it is no cell of the host's)
    is(callsOf('inner'), 'deep$host norm$host sq$host', 'the export calls the host\'s copies, of a root too')
    is(callsOf('inner$host'), 'deep$host norm$host sq$host', 'as its own copy for that world does')
    is(callsOf('outer'), 'count cube$host edge$host inner$host mid tally third$host', 'and so does the export that calls it')
    // the module's own code is the module's world: what a root it calls as it loads reaches is the module's too
    is(callsOf('head$own'), 'edge', 'the copy of a root the module calls as it loads calls the module\'s helper')
    is(callsOf('head'), 'edge$host', 'and the root the host\'s copy')
    // the host's world alone reaches `last` and `mid`: one body each, calling the host's copies
    ok(!has('last$host') && !has('mid$host'), 'a helper the host\'s world alone reaches is one')
    is(callsOf('mid'), 'last total$host', 'and calls the host\'s copy of what both reach')
    ok(has('inner$host') && !has('outer$own') && !has('outer$host'), 'a root the host\'s world calls has a copy for that world, and one no function calls has none')
    // an export of a number is the module's: a root's call of it is a copy's, the module's the export's
    ok(!has('half$own') && !has('half$host'), 'an export the host hands a number, called by the module, is one')
    ok(has('third') && has('third$host') && !has('third$own'), 'one a root calls has a copy for that call')
    // a function with a rest parameter keeps its one body, an export or not
    ok(!has('tally$host') && !has('count$own') && !has('count$host'), 'a function with a rest parameter is one')
  }
  for (const optimize of [true, 'speed', 0, 'size']) {
    const want = oracle(two), got = jz(two, { optimize }).exports
    for (const [name, ...args] of [['run', 3], ['outer', [1, 2, 3, 4], 4], ['inner', new Float32Array([1.5, 2, 3]), 3], ['half', 5], ['third', 9], ['bottom', [4, 5]], ['head', [6, 7, 8]], ['count', 1, 2, 3], ['outer', new Float64Array([1, 2, 3, 4]), 3], ['inner', [7, 8], 2], ['run', 2]])
      is(got[name](...args), want[name](...args), `${optimize}: ${name}(${args.map(a => typeof a === 'object' ? a.constructor.name : a).join(', ')})`)
  }
  // What the host may hand an export is one thing at every level, the copies made or not: the same
  // answer, or the same refusal, for a string, an array of strings, nothing, an object of indexes.
  const said = (f) => { try { const r = f(); return typeof r === 'number' ? String(r) : JSON.stringify(r) } catch (e) { return `${e.constructor.name}: ${e.message}` } }
  const handed = [
    [two, [['inner', 'abc', 3], ['inner', ['1', '2', '3'], 3], ['outer', 'abcd', 2], ['head', 'ab'], ['head', [1, 'x']], ['bottom', 'q'], ['inner', null, 1], ['half', '4'], ['inner', { 0: 1, 1: 2, length: 2 }, 2]]],
    [libs['a helper with a loop'][0] + data + drive(libs['a helper with a loop'][1]), [['proj', 'abc', [1, 2, 3], 3], ['proj', ['1', '2'], ['3', '4'], 2], ['proj', [1, 2], 'ab', 2], ['proj', null, [1], 1]]],
    [libs['an output array'][0] + data + drive(libs['an output array'][1]), [['both', [0, 0], 'ab', 2], ['both', 'xy', [1, 2], 2], ['both', [0, 0], ['3', '4'], 2]]],
  ]
  for (const [src, calls] of handed) {
    const at = [0, 1, 2, 'speed', 'size'].map(optimize => jz(src, { optimize }).exports)
    for (const [name, ...args] of calls) {
      const answers = at.map(e => said(() => e[name](...args.map(a => Array.isArray(a) ? a.slice() : a))))
      ok(answers.every(a => a === answers[0]), `${name}(${JSON.stringify(args).slice(1, -1)}) is one answer at every level: ${[...new Set(answers)].join(' | ')}`)
    }
  }
  // The copies are the level's to make: the size tier and the level off keep one body of each.
  const src = libs['a helper with a loop'][0] + data + drive(libs['a helper with a loop'][1])
  ok(/\(func \$dot\$host/.test(compile(src, { wat: true, optimize: 'speed' })), 'the host\'s world calls a dot of its own at the speed tier')
  for (const optimize of ['size', 0]) ok(!/\$host/.test(compile(src, { wat: true, optimize })), `no copy at ${optimize}`)
  ok(!/\$host/.test(compile(src, { wat: true, optimize: { level: 2, splitHostWorld: false } })), 'no copy with the pass off')
})

// A function held as a value that the module also calls by name is open, as an export is: callers
// nobody lists reach it through the value. One body served both, so `step(p, 0.01)` read an object
// its caller made as a value of any kind, twelve times slower, and what `check(o)` returned was of
// no kind to the code that called it by name. Its calls by name go to a copy of its own
// (narrow/param-abi.js splitHostWorld) ahead of the inliners, which no value names, typed by those
// calls and spliced or kept by the inliners as any internal function is; the value keeps the open
// function. A helper the copy hands what it was told, which the open body hands anything, is the
// copy's to read by those calls: the open body calls a copy of it (`$host`). A copy is bytes, made
// where the level trades them for speed: the level off, level 1 and the size tier keep one body.
const DYN = /call \$__(dyn_|to_num|add_slow|str_concat|ext_|is_str_key)\w*/
const heldKernels = {
  'an object its caller made': [`const step = (p, dt) => { p.x += p.vx * dt; if (p.x > 1 || p.x < 0) p.vx = -p.vx; return p.x }
export const keep = [step]
export const f = (n) => { const p = { x: 0.1, vx: 0.3 }; let s = 0; for (let i = 0; i < n; i++) s += step(p, 0.01); return s }`, 'step', [1000]],
  'two typed arrays': [`const dot = (a, b, n) => { let s = 0; for (let i = 0; i < n; i++) s += a[i] * b[i]; return s }
export const api = { dot }
const A = new Float64Array(64).fill(1.5), B = new Float64Array(64).fill(2)
export const f = (r) => { let s = 0; for (let k = 0; k < r; k++) s += dot(A, B, 64); return s }`, 'dot', [20]],
  'a number to a recursion': [`const fib = (n) => n < 2 ? n : fib(n - 1) + fib(n - 2)
export const keep = [fib]
export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += fib(i % 12); return s }`, 'fib', [30]],
  'an object that may be missing, its result read': [`const check = (o) => o == null ? {} : o
export const keep = [check]
export const f = (x) => { const o = check(x > 0 ? { g: x } : null); return (o.g ?? 1) + 1 }`, 'check', [2]],
  'an object handed on to a helper': [`const adv = (p, dt) => { p.x += p.vx * dt; if (p.x > 1 || p.x < 0) p.vx = -p.vx; return p.x }
const step = (p, dt) => adv(p, dt) + p.y
export const keep = [step]
export const f = (n) => { const p = { x: 0.1, y: 0.2, vx: 0.3 }; let s = 0; for (let i = 0; i < n; i++) s += step(p, 0.01); return s }`, 'step', [1000]],
  'an object handed on to a helper that calls itself': [`const adv = (p, dt, d) => d > 0 ? adv(p, dt, d - 1) : (p.x += p.vx * dt, p.x > 1 || p.x < 0 ? (p.vx = -p.vx) : 0, p.x)
const step = (p, dt) => adv(p, dt, 2) + p.y
export const keep = [step]
export const f = (n) => { const p = { x: 0.1, y: 0.2, vx: 0.3 }; let s = 0; for (let i = 0; i < n; i++) s += step(p, 0.01); return s }`, 'step', [1000]],
}
const copies = (optimize) => optimize !== 0 && optimize !== 1 && optimize !== 'size'
test('call boundary: a function held as a value, called by name, is called as a typed copy of its own', () => {
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) for (const [label, [src, name, args]] of Object.entries(heldKernels)) {
    is(jz(src, { optimize }).exports.f(...args), oracle(src).f(...args), `${label}, ${optimize}`)
    const wat = compile(src, { wat: true, optimize })
    // (at the size tier a copy was its body twice: three's held Quaternion.slerpFlat, 2,886 bytes of threeanim)
    if (!copies(optimize)) { ok(!new RegExp(`\\(func \\$${name}\\$own\\b`).test(wat), `${label}, ${optimize}: one body, where the level keeps one`); continue }
    // the caller, and each function of the program it calls, reads nothing as a value of any kind
    const seen = new Set(), todo = ['f']
    while (todo.length) {
      const fn = todo.pop(), text = funcWat(wat, fn)
      ok(!DYN.test(text), `${label}, ${optimize}: ${fn} reads no value of any kind (${text.match(DYN)?.[0]})`)
      for (const [, callee] of text.matchAll(/call \$([^_\s()][^\s()]*)/g)) if (!seen.has(callee)) { seen.add(callee); todo.push(callee) }
    }
    ok(!seen.has(name), `${label}, ${optimize}: the call by name is no call of the held ${name}`)
    // (ahead of the inliners: a copy that tells the caller what it returns is spliced where an internal function is)
    if (name === 'check') ok(!seen.has('check$own'), `${label}, ${optimize}: the copy is spliced into its caller`)
  }
  // A constructor that calls a held `check(o)`: the copy is the constructor's to splice before what it
  // stores is weighed, so the barriers on its stores and the frames its callers hand on are the unheld
  // program's. (With one body, what `check` returned was of no kind: a barrier on each store, a frame
  // handed on at each call, 77 functions where 15.)
  const cls = `const check = (o) => o == null ? {} : o
export const keep = [check]
class Node { constructor(ctx, n) { this.ctx = ctx; this.n = n } tick() { return this.n } }
class Gain extends Node {
  constructor(ctx, o) { o = check(o); super(ctx, 1); this.g = o.g ?? 1; this.buf = new Float32Array(8) }
  tick() { let s = super.tick(); for (let i = 0; i < 8; i++) { this.buf[i] = i * this.g; s += this.buf[i] }; return s }
}
export let f = () => new Gain({ sr: 44100 }, { g: 0.5 }).tick()
export let g = () => new Gain({ sr: 48000 }).tick()`
  const bare = cls.replace('export const keep = [check]\n', ''), held = /\(func \$(__durable_obj_snap|__esc_val|__frame_give|__frame_outer)\b/g
  const machinery = (src, optimize) => [...String(compile(src, { wat: true, optimize })).matchAll(held)].map(m => m[1]).sort().join(' ')
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const got = jz(cls, { optimize }).exports, want = oracle(cls)
    is([got.f(), got.g()], [want.f(), want.g()], `a constructor that calls a held check, ${optimize}`)
    if (copies(optimize)) is(machinery(cls, optimize), machinery(bare, optimize), `a constructor that calls a held check, ${optimize}: what it stores is kept as where nothing holds check`)
  }
})

// What the value is and does is the open function's: its identity, a call through it with any
// arguments, the members a namespace reads through its name, and a value of itself its body takes.
const heldPrograms = {
  'the value is the function the name holds': [`const scale = (p, k) => p.x * k
export const keep = [scale], api = { scale }
export const same = () => keep[0] === scale && api.scale === scale && keep[0] === api.scale
export const run = (n) => { let s = 0; for (let i = 0; i < n; i++) s += scale({ x: i }, 2); return s }`, 'scale', [['same'], ['run', 5]]],
  'the value called with what the calls by name never hand': [`const max2 = (a, b) => a > b ? a : b
const scale = (p, k) => p.x * k + (p.y ?? 0)
export const keep = [max2, scale]
export const run = (n) => { let s = 0; for (let i = 0; i < n; i++) s += max2(i, 3) + scale({ x: i, y: 1 }, 3); return s }
export const text = () => keep[0]('10', '9') + keep[0]('a', 1)
export const shape = () => keep[1]({ z: 9, x: 5 }, 2) + keep[1]({ y: 4, q: 0, x: 1 }, 2)
export const missing = () => String(keep[0](undefined, 3)) + String(keep[1]({ x: 2 }))
export const few = () => String(keep[0](1)) + String(keep[0]())
export const many = () => keep[0](1, 3, 0.5, 9, 'x') + keep[1]({ x: 2, y: 1 }, 3, 4)`, 'max2', [['run', 6], ['text'], ['shape'], ['missing'], ['few'], ['many']]],
  'a default parameter': [`const g = (p, k = 2) => p.x * k
export const api = { g }
export const run = (n) => g({ x: n }) + g({ x: n }, 3)
export const through = () => api.g({ x: 1 }) + api.g({ y: 1, x: 2 }, 4) + ':' + api.g({ x: 3 }, undefined)`, 'g', [['run', 3], ['through']]],
  'a recursion': [`const depth = (t) => t == null ? 0 : 1 + Math.max(depth(t.l), depth(t.r))
export const keep = [depth]
const tree = { l: { l: null, r: { l: null, r: null } }, r: null }
export const run = () => depth(tree) + depth(tree.l)
export const through = () => keep[0](tree) + keep[0](undefined) + keep[0]({ l: tree, r: tree, x: 1 })
export const odd = () => keep[0]({ l: 'abc', r: 7 }) + keep[0]({ l: [1, 2], r: { l: 5, r: { l: 'x' } } }) + keep[0]('str') + keep[0]([{ l: 1 }])`, 'depth', [['run'], ['through'], ['odd']]],
  'a module variable and a member of the function itself': [`let total = 0
function tally(o) { tally.count++; total += o.v; return total + tally.count }
tally.count = 0
export const keep = [tally]
export const run = (n) => { let s = 0; for (let i = 0; i < n; i++) s += tally({ v: i }); return s + keep[0]({ v: 100 }) + tally.count + total }`, 'tally', [['run', 4], ['run', 2]]],
  // (the values run where the summary follows them, as callbacks of `map`, `sort` and `reduce`: each one body is
  // typed by every call, and no copy is made)
  'map, sort and reduce, and the calls by name': [`const pick = (o) => o.v * 2
const byV = (a, b) => a.v - b.v
const sum = (s, o) => s + o.v
export const run = (n) => {
  const xs = [{ v: 3 }, { v: n }, { v: 1 }]
  xs.sort(byV)
  return xs.map(pick).join() + ':' + xs.reduce(sum, 0) + ':' + pick({ v: n }) + byV({ v: 1 }, { v: n }) + sum(1, { v: 2 })
}`, null, [['run', 2], ['run', 5]], 'pick'],
  // (`map` in its own body runs the value where the summary follows it: the one body is typed by every call)
  'held only by its own body': [`const walk = (t) => t.kids.map(walk).reduce((a, b) => a + b, 0) + t.v
function self(o) { return o.k > 0 ? self : 'no' }
const tree = { v: 1, kids: [{ v: 2, kids: [] }, { v: 3, kids: [{ v: 4, kids: [] }] }] }
export const run = () => walk(tree) + walk(tree.kids[1])
export const same = () => self({ k: 1 }) === self({ k: 2 }) && self({ k: 1 })({ k: 0 }) === 'no'`, null, [['run'], ['same']], 'walk'],
  'a method of an object literal that reads this': [`const o = { x: 3, get(y) { return this.x + y.v } }
export const keep = [o.get]
export const run = (n) => o.get({ v: n }) + o.get({ v: 1 }) + keep[0].call({ x: 5 }, { v: 2 }) + keep[0].call(o, { v: n })`, null, [['run', 2]]],
  // (its calls pack their arguments, and its copies are specializeFixedRestCalls', one a count: no copy of the worlds)
  'a rest parameter': [`const total = (p, ...xs) => { let s = p.k; for (const x of xs) s += x * p.k; return s }
export const keep = [total]
export const run = (n) => total({ k: 2 }, n, 1) + total({ k: 3 }) + total({ k: 1 }, 1, 2, 3, n)
export const through = () => keep[0]({ k: 2 }, 4) + keep[0]({ k: 1, z: 0 }, '5') + keep[0]({ k: 3 })`, null, [['run', 2], ['through']], 'total'],
  // (the host's world calls it with the host's x and with `n - 1`: a copy for those calls reads its n as the open one does)
  'a recursion the host\'s world alone calls, one call with a value of any kind': [`const fib = (n) => n < 2 ? n : fib(n - 1) + fib(n - 2)
export const keep = [fib]
export const f = (x) => fib(x)
export const through = () => keep[0](10) + keep[0]('7') + ':' + keep[0](null) + ':' + keep[0](2.5)`, null, [['f', 15], ['f', 0], ['through']], 'fib'],
}
test('call boundary: a held function\'s value is the open function, whatever calls it', () => {
  const copy = (name) => new RegExp(`\\(func \\$${name}\\$(own|host)\\b`)
  for (const [label, [src, name, calls, one]] of Object.entries(heldPrograms)) {
    // (each program's calls by name reach a copy, which stands as made with nothing spliced. A method of an
    // object literal is a closure, no function a name holds, and `this` outside a method is refused: no copy
    // of a named function reads it)
    const wat = name || one ? compile(src, { wat: true, optimize: { level: 2, sourceInline: false, watr: false } }) : ''
    if (name) ok(copy(name).test(wat), `${label}: the calls by name go to a copy`)
    if (one) ok(!copy(one).test(wat), `${label}: ${one} keeps one body`)
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
      const got = jz(src, { optimize }).exports, want = oracle(src)
      for (const [fn, ...args] of calls) is(got[fn](...args), want[fn](...args), `${label}, ${optimize}: ${fn}(${args.join(', ')})`)
    }
  }
})

// A held function's copy is its calls' alone: what the open body calls is copied for it only where it hands
// on what its value's callers handed it and the copy's calls tell (above), not because it reaches it. Made a
// root of the host's world, a held function took what it reaches with it, every function the module also
// calls copied for it (`$host`), and one whose value no code it cannot see calls (`Gain`, held for its
// prototype) kept an open body no caller the summary walks reached once its calls by name went to the copy:
// the copies it called read their arguments as values of no kind, `o.ctx = c` a set by name over every
// class with a `ctx` setter (webaudio's node classes, 24 KB at the speed tier).
test('call boundary: a held function reaching what the module calls copies nothing on its account', () => {
  const src = `class Port { constructor(n) { this.n = n; this.c = null } set ctx(c) { this.c = c } get ctx() { return this.c } }
class Bus { constructor() { this.c = null; this.k = 2 } set ctx(c) { this.c = c } get ctx() { return this.c } }
const attach = (o, c) => { o.ctx = c; return o }
class Gain { constructor(c, g) { this.g = g; this.port = attach(new Port(1), c) } }
let held = null
const mark = (C) => { held = C }
for (const C of [Gain]) mark(C)
const level = (c, g) => attach(new Port(2), { sr: 3 }).ctx.sr * g + c.sr
export const keep = [level]
export const run = () => { const c = { sr: 4 }; const b = attach(new Bus(), c); return new Gain(c, 0.5).g + b.ctx.sr + b.k + level(c, 2) }
export const through = () => keep[0]({ sr: 'x' }, 3) + ':' + keep[0]({ y: 1, sr: 5 }, '2') + ':' + keep[0]({ sr: 2 }, 1.5)`
  const fns = (wat) => [...String(wat).replace(/[\uE000-\uF8FF]/g, '.').matchAll(/\n {2}\(func \$([^\s)]+)/g)].map(m => m[1])
  // (each function as written, nothing spliced or merged: the copies stand as made)
  const asMade = fns(compile(src, { wat: true, optimize: { level: 2, sourceInline: false, watr: false } }))
  is(asMade.filter(n => /\$host\b/.test(n)).join(' '), '', 'no function is copied for the held functions\' world')
  ok(asMade.includes('level$own'), 'the calls by name of the held level go to its copy')
  ok(!asMade.some(n => /^Gain\$own\b/.test(n)), 'and a held Gain whose value nothing it cannot see calls keeps one body')
  const l2 = String(compile(src, { wat: true, optimize: 2 }))
  ok(!fns(l2).includes('Bus.ctx__set') && !/call \$__dyn_set\b/.test(l2), 'the port\'s `o.ctx = c` is no set by name over every class with a ctx setter')
  const want = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const got = jz(src, { optimize }).exports
    is(got.run(), want.run(), `${optimize}: run()`)
    is(got.through(), want.through(), `${optimize}: the value called with a string, a number in a string, a fraction`)
  }
})

// A prototype read off a class a value holds is an empty object of the read's own (module/core.js `.closure:prototype`):
// what is defined on it under a name the run picks reaches no instance. Read as a value of no kind, the descriptor stored
// there could be a function under any class's method: webaudio's nodes, whose getters its index makes enumerable so, gave
// every sample array of theirs up for a value of any kind (2.85 times the operators a render runs).
test('call boundary: what a loop defines on the prototypes of a list of classes leaves their instances known', () => {
  const src = `class Node { constructor(n) { this.buf = new Float32Array(n); this.k = 0.5 } get gain() { return this.k } tick() { return this.buf } drop() { this.tick = () => new Float32Array(2) } }
class Gain extends Node { constructor(n) { super(n); this.src = null } tick() { const s = this.src.tick(), b = this.buf; for (let i = 0; i < b.length; i++) b[i] = s[i] * this.k; return b } }
class Osc extends Node { constructor(n) { super(n); this.at = 0 } get rate() { return 2 } tick() { const b = this.buf; for (let i = 0; i < b.length; i++) b[i] = this.at++ % 7; return b } }
const shown = (proto) => { for (const name of Object.getOwnPropertyNames(proto)) { const d = Object.getOwnPropertyDescriptor(proto, name); if (d.get && !d.enumerable) Object.defineProperty(proto, name, { ...d, enumerable: true }) } }
for (const C of [Gain, Osc]) shown(C.prototype)
const nodes = []
export const make = () => { const g = new Gain(64); g.src = new Osc(64); nodes.push(g); return nodes.length }
export const run = (n) => { const g = nodes[0]; let s = 0; for (let r = 0; r < n; r++) { const b = g.tick(); for (let i = 0; i < b.length; i++) s += b[i] } return s }
export const drop = () => { nodes[0].drop(); return nodes[0].tick().length }`
  for (const optimize of levels(2, 3, 'speed', 'size')) {
    const own = String(compile(src, { wat: true, optimize })).split(/\n(?= {2}\(func \$)/).filter(f => /^ {2}\(func \$(?!__)/.test(f)).join('\n')
    ok(!/call \$__(arr_typed_obj_set_idx|typed_idx_tagged)\b/.test(own), `${optimize}: the nodes' arrays are read and written as Float32Arrays`)
  }
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const got = jz(src, { optimize }).exports, want = oracle(src)
    for (const [fn, ...args] of [['make'], ['run', 3], ['run', 1], ['drop'], ['run', 2]]) is(got[fn](...args), want[fn](...args), `${optimize}: ${fn}(${args})`)
  }
})

// What is not copied keeps its one body, held and called by name. A function with a rest parameter: above. A
// raw function is none a program writes: its body is the runtime's WAT text (emit-func.js), no source a copy
// could be made of. One whose result the summary answers at the call is of jz's own modules, and no program
// holds it (src/runtime-names.js). A function of the program's own is another one whatever it is called: named
// `__awaited`, it was read as an await's settled value and took no copy, and `__it_close` as the pattern protocol's.
test('call boundary: a function of the program named as one of the runtime\'s helpers is the program\'s own', () => {
  const lib = `export const __awaited = (p, k) => p.x * k
export const __it_arr = (p, k) => p.x + k
export const __it_from = (v) => v.x + ''
export const __it_mk = (n) => n * 2
export const __it_drain = (n) => n - 1
export const __it_open = (xs) => xs.length
export const __it_step = (n) => n + 0.5
export const __it_skip = (n) => n * 3
export const __it_close = (n, m) => n + m
export const __p_all = (xs) => xs.length + 1
export const __p_done = (v) => v + 1
export const __p_reject = (v) => 'no' + v
export const __await = (v, h) => v * h
export const __async_ret = (p, v) => p + v
`
  const src = `import { __awaited, __it_arr, __it_from, __it_mk, __it_drain, __it_open, __it_step, __it_skip, __it_close, __p_all, __p_done, __p_reject, __await, __async_ret } from './h.js'
export const sum = (n) => __awaited({ x: n }, 2) + __it_arr({ x: n }, 3) + __it_mk(n) + __it_drain(n) + __p_all([n, n]) + __p_done(n) + __await(n, 3) + __async_ret(n, 1)
export const kinds = (n) => [typeof __awaited({ x: n }, 2), typeof __it_arr({ x: n }, 3), typeof __it_from({ x: n }), typeof __p_all([n, n]), typeof __p_done(n), typeof __p_reject(n), typeof __await(n, 3)].join()
export const walk = (n) => { const it = __it_open([n, n, n]); const a = __it_step(it), b = __it_step(it); __it_skip(it); const c = __it_close(it, a); return a + ':' + b + ':' + c + typeof it }`
  const held = `import { __awaited, __it_arr } from './h.js'
export const keep = [__awaited, __it_arr]
export const run = (n) => __awaited({ x: n }, 2) + __it_arr({ x: n }, 3)
export const through = () => keep[0]({ x: '4' }, 2) + ':' + keep[1]({ x: 'a' }, 1)`
  const modules = { './h.js': lib }, apart = src => lib + src.replace(/^import .*\n/, '')
  const made = String(compile(held, { wat: true, modules, optimize: { level: 2, sourceInline: false, watr: false } }))
  for (const name of ['__awaited', '__it_arr']) ok(new RegExp(`\\(func \\$\\S*${name}\\$(own|host)`).test(made), `${name}, held: its calls by name go to a copy, as another function's do`)
  for (const [program, calls] of [[src, { sum: [5], kinds: [5], walk: [5] }], [held, { run: [5], through: [] }]]) {
    const want = oracle(apart(program))
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
      const got = jz(program, { optimize, modules }).exports
      for (const [name, args] of Object.entries(calls)) is(got[name](...args), want[name](...args), `${optimize}: ${name}(${args})`)
    }
  }
})

// ── Typed lanes ──────────────────────────────────────────────────────────────
// A block-processing export called with host buffers, `process(inp, out, gain)` once a block:
// the general path made a copy of each array in the module's memory, a handle, a mark and a
// list a call, 450 to 900 ns before the kernel ran. An export of numbers and typed arrays that
// keeps nothing takes its arrays through one buffer a slot the host keeps in the module's
// memory (interop.js `staged`): a call allocates nothing on either side. Whatever is no host
// array of a slot's own kind takes the general path, with the answer it had.
const blocks = `
let y1 = 0
const kept = []
export let gain = (inp, out, g) => { for (let i = 0; i < inp.length; i++) out[i] = inp[i] * g }
export let scale = (buf, g) => { for (let i = 0; i < buf.length; i++) buf[i] *= g }
export let onepole = (inp, out, a) => { let y = y1; for (let i = 0; i < inp.length; i++) { y += a * (inp[i] - y); out[i] = y } y1 = y }
export let peak = (inp) => { let m = 0; for (let i = 0; i < inp.length; i++) { const v = Math.abs(inp[i]); if (v > m) m = v } return m }
export let mix = (a, b, out, ka, kb) => { for (let i = 0; i < out.length; i++) out[i] = a[i] * ka + b[i] * kb; return out.length }
export let firstNeg = (inp, out) => { for (let i = 0; i < inp.length; i++) { if (inp[i] < 0) throw 7; out[i] = inp[i] + 1 } return 1 }
export let keep = (n) => { kept.push([n, n + 1]); return kept.length }
export let keptSum = () => { let s = 0; for (let i = 0; i < kept.length; i++) s += kept[i][0] + kept[i][1]; return s }
export let tally = (s, c) => { let n = 0; for (let i = 0; i < s.length; i++) if (s[i] === 'a') n++; return n + c }
export let largest = (a) => { let m = a[0]; for (let i = 1; i < a.length; i++) if (a[i] > m) m = a[i]; return m }
export let lead = (x, n) => { let m = x[0]; for (let i = 1; i < n; i++) if (x[i] > m) m = x[i]; x[0] = m; return x }
export let wide = (x, a, b, c, d, e, f, g, h) => { for (let i = 0; i < x.length; i++) x[i] = x[i] * a + b; return c + d + e + f + g + h }
export let bias = (x, k) => { for (let i = 0; i < x.length; i++) x[i] = x[i] * 2 + k; return x }
export let into = (out, inp, g) => { for (let i = 0; i < inp.length; i++) out[i] = inp[i] * g }
export let doubled = (x, n) => { const t = []; for (let i = 0; i < n; i++) t.push(x[i] * 2); let s = 0; for (let i = 0; i < t.length; i++) s += t[i]; return s }
`
const sine = (C, n, k = 0.37) => { const a = new C(n); for (let i = 0; i < n; i++) a[i] = Math.sin(i * k) * 0.9; return a }

for (const optimize of levels(2, 3, 'size'))
  test(`call boundary: a block export's host arrays cross through the host's buffers, at ${optimize}`, () => {
    const want = oracle(blocks), { exports, memory } = jz(blocks, { optimize }), codec = codecOf(memory)
    const calls0 = codec.general
    for (const C of [Float64Array, Float32Array]) {
      // (lengths that grow, shrink and grow past the buffer made first: 64 bytes, then doubled)
      for (const n of [8, 0, 1, 7, 128, 9, 1024, 64, 4096, 4095]) {
        const a = sine(C, n), b = sine(C, n, 0.11), tag = `${C.name} of ${n}`
        const o1 = new C(n), o2 = new C(n)
        exports.gain(a, o1, 0.5); want.gain(a, o2, 0.5); is([...o1], [...o2], `gain: ${tag}`)
        const s1 = a.slice(), s2 = a.slice()
        exports.scale(s1, 0.999); want.scale(s2, 0.999); is([...s1], [...s2], `scale: ${tag}`)
        exports.onepole(a, o1, 0.1); want.onepole(a, o2, 0.1); is([...o1], [...o2], `onepole: ${tag}`)
        is(exports.peak(a), want.peak(a), `peak: ${tag}`)
        is(exports.mix(a, b, o1, 0.25, 0.75), want.mix(a, b, o2, 0.25, 0.75), `mix: ${tag}`); is([...o1], [...o2], `mix's output: ${tag}`)
        is([...a], [...sine(C, n)], `an array the body only reads is as it was: ${tag}`)
      }
      // an output longer and shorter than its input: what the body leaves alone stays the host's
      const a = sine(C, 16), long1 = new C(24).fill(3), long2 = new C(24).fill(3), short1 = new C(8).fill(3), short2 = new C(8).fill(3)
      exports.gain(a, long1, 2); want.gain(a, long2, 2); is([...long1], [...long2], `a longer output: ${C.name}`)
      exports.gain(a, short1, 2); want.gain(a, short2, 2); is([...short1], [...short2], `a shorter output: ${C.name}`)
      // a part of a host buffer
      const whole1 = sine(C, 32), whole2 = sine(C, 32)
      exports.scale(whole1.subarray(8, 20), 3); want.scale(whole2.subarray(8, 20), 3); is([...whole1], [...whole2], `a subarray: ${C.name}`)
    }
    is(codec.general, calls0, 'none of those calls took the general path')
    // an empty array at a slot, the memory grown, an empty array again: a view of no elements
    // made before the memory grew is one of the old buffer, and nothing is copied through it
    const none = new Float64Array(0)
    is(exports.peak(none), want.peak(none)); exports.scale(none, 2)
    memory.Float64Array(1 << 21)
    is(exports.peak(none), want.peak(none), 'an empty array after the memory grew'); exports.scale(none, 2)
    is(codec.general, calls0, 'staged as the rest')
    // A result that is an element, or none where there is none, and the argument itself, which
    // is the host's own array: bodies typed for the argument's kind alone, which the size tier
    // does not make (there the call is a general one, with the same answers).
    for (const C of [Float64Array, Float32Array]) for (const n of [0, 1, 9, 128]) {
      const a = sine(C, n), l1 = a.slice(), l2 = a.slice()
      is(exports.largest(a), want.largest(a), `largest: ${C.name} of ${n}`)
      is(exports.lead(l1, n), l1, `lead answers its argument: ${C.name} of ${n}`); want.lead(l2, n); is([...l1], [...l2], `lead: ${C.name} of ${n}`)
    }
    if (optimize !== 'size') is(codec.general, calls0, 'nor did those')
    // nine parameters are past what a call is written out for: the general path, by the kind
    for (const C of [Float64Array, Float32Array]) {
      const w1 = sine(C, 9), w2 = sine(C, 9)
      is(exports.wide(w1, 2, 1, 3, 4, 5, 6, 7, 8), want.wide(w2, 2, 1, 3, 4, 5, 6, 7, 8), `wide(${C.name})`); is([...w1], [...w2], `wide's array (${C.name})`)
    }
    is(exports.gain.length, 3, 'an export chosen by its arguments\' kinds has its own count of parameters')
    const calls1 = codec.general
    // nothing is allocated for a call once its buffers hold the longest argument
    const a = sine(Float64Array, 4096), o = new Float64Array(4096), used = memory.used
    for (let i = 0; i < 64; i++) { exports.gain(a, o, 0.5); exports.scale(o, 2); exports.peak(o) }
    is(memory.used, used, 'sixty-four blocks keep nothing')
    is(codec.general, calls1, 'and are staged')
    // (a kernel that allocates as it runs keeps nothing either, whichever path the lists give it;
    // its sum is taken in the order the level adds in)
    ok(Math.abs(exports.doubled(a, 64) - want.doubled(a, 64)) < 1e-9, 'doubled')
    const after = memory.used
    for (let i = 0; i < 64; i++) exports.doubled(a, 64)
    is(memory.used, after, 'nor do sixty-four calls of a kernel that allocates')
  })

test('call boundary: what is no host array of the slot\'s kind crosses as it did', () => {
  const want = oracle(blocks), { exports, memory } = jz(blocks), codec = codecOf(memory)
  const general = (call, what) => { const before = codec.general; const r = call(); ok(codec.general > before, `${what} takes the general path`); return r }
  // one array at two slots is one array in the module, as it is one in JavaScript
  const twice1 = sine(Float64Array, 16), twice2 = sine(Float64Array, 16)
  general(() => exports.gain(twice1, twice1, 0.5), 'one array at two slots'); want.gain(twice2, twice2, 0.5); is([...twice1], [...twice2], 'one array at two slots')
  // an array of another kind is converted
  const ints = new Int16Array([100, -200, 300])
  is(general(() => exports.peak(ints), 'an array of another kind'), want.peak(ints), 'an array of another kind')
  // a number that is none
  const a = sine(Float64Array, 8), o1 = new Float64Array(8), o2 = new Float64Array(8)
  general(() => exports.gain(a, o1, '0.5'), 'a string where a number goes'); want.gain(a, o2, '0.5'); is([...o1], [...o2], 'a string where a number goes')
  general(() => exports.gain(a, o1), 'a number left out'); want.gain(a, o2); is([...o1], [...o2], 'a number left out')
  general(() => exports.gain(a, o1, NaN), 'NaN'); want.gain(a, o2, NaN); is([...o1], [...o2], 'NaN')
  throws(() => exports.gain(a, o1, 1n), /BigInt argument at param 2 of gain\(\)/, 'a BigInt is refused by name')
  // a slot that takes any array (its element is compared with a string) is no typed lane
  const nums = new Float64Array([1, 2, 3])
  is(general(() => exports.tally(nums, 1), 'a slot that takes any array'), want.tally(nums, 1), 'a slot that takes any array')
  is(exports.tally(['a', 'b', 'a'], 1), want.tally(['a', 'b', 'a'], 1))
  // a view of the module's own memory
  const box = memory.Float64Array([1, 2, 3, 4]), view = memory.read(box)
  is(general(() => exports.peak(view), 'a view of the module\'s memory'), 4, 'a view of the module\'s memory')
  // the staged path again, after all of those
  const before = codec.general
  exports.gain(a, o1, 0.25); want.gain(a, o2, 0.25); is([...o1], [...o2], 'a staged call after them'); is(codec.general, before, 'which is staged')
})

// The owner's ruling of 2026-12-04: an array parameter the function does arithmetic on takes
// numbers, and a non-number element is refused by name. A parameter was typed only where every
// use of an element converts it, so that the conversion at entry is JavaScript's own; one use
// that hands an element on as it is (returned, compared with another, copied into an array the
// function returns) left the parameter anything, and the whole function the dynamic path's: a
// geometry library's `triangulate(out, vertices, n)` called by the host ran 5 times Node's time.
// Such a parameter is typed too, where the program computes with its elements somewhere they
// flow and nowhere asks what one is (the summary's evidence, src/summary/index.js `computed`
// and `asked`), and the host refuses an element that is no number instead of converting it.
const library = `
const M = 0x0fffffff
const at = (v, idx, s) => v[(idx[s] & M) * 2]
function cross(ax, ay, bx, by) { return ax * by - ay * bx }
export function area(v, n) { let a = 0; for (let i = 0, j = n - 1; i < n; j = i, i++) a += v[j * 2] * v[i * 2 + 1] - v[i * 2] * v[j * 2 + 1]; return a * 0.5 }
export function rev(out, v, n) { for (let i = 0; i < n; i++) { const j = n - 1 - i, x = v[i * 2], y = v[i * 2 + 1]; out[i * 2] = v[j * 2]; out[i * 2 + 1] = v[j * 2 + 1]; if (i >= j) break; out[j * 2] = x; out[j * 2 + 1] = y } return out }
function ccw(out, v, n) { for (let k = 0; k < n * 2; k++) out[k] = v[k]; if (area(out, n) < 0) rev(out, out, n); return out }
export function span(out, v, n) {
  const idx = new Array(n)
  for (let i = 0; i < n; i++) idx[i] = i
  let d = 0
  for (let i = 0; i < n; i++) { const a = at(v, idx, i), b = at(v, idx, (i + 1) % n); if (a === b) continue; out[d++] = cross(a, v[i * 2 + 1], b, v[((i + 1) % n) * 2 + 1]) }
  return d
}
export function hull(v, n) { const poly = ccw([], v, n), parts = []; let s = 0; for (let i = 0; i < n; i++) { s += poly[i * 2] * poly[i * 2 + 1]; if (s > 0) parts.push([poly[i * 2], poly[i * 2 + 1]]) } parts.push(poly); return parts }
export function words(v, n) { let s = 0; for (let i = 0; i < n; i++) s += typeof v[i] === 'string' ? v[i].length : v[i] * 2; return s }
export function head(v) { return v[0] }
const one = (v, i) => v[i * 2]
export function tip(v, n) { const a = one(v, n - 1); return a * 2 > 0 ? a : v[0] }
export function tipOf(v, n) { return tip(v, n) }
export function mean(v, n) { const c = []; for (let k = 0; k < n; k++) c[k] = v[k]; let s = 0; for (let i = 0; i < n; i++) { const x = c[i]; s += x * 2 } return s > 0 ? v[0] : s }
export function sized(v, n) { let s = 0; for (let i = 0; i < n; i++) s += (v[i].length ?? 0) + v[i] * 2; return v[0] }
export function sized2(v, n) { let s = 0; for (let i = 0; i < n; i++) { const c = v[i]; s += (c.length ?? 0) + c * 2 } return v[0] }
const lenAt = (a, i) => a[i].length ?? 0
export function sizes(v, n) { let s = 0; for (let i = 0; i < n; i++) s += lenAt(v, i) + v[i] * 2; return v[0] }
export function marks(v, n) { let s = 0; for (let i = 0; i < n; i++) { const c = v[i]; s += c === 'x' ? 1 : c * 2 } return v[0] }
export function label(v, n) { let s = '', t = 0; for (let i = 0; i < n; i++) { const c = v[i]; s = s + c + ','; t += c * 2 } return s + t }
const slot = (k) => (k * 7) % 5
export function lookup(table, k) { return table[slot(k)] * 2 + table[slot(k + 1)] }
export function below(v, n) { let c = 0, t = 0; for (let i = 0; i < n; i++) { const x = v[i]; if (x < 'm') c++; t += x * 2 } return c + t + v[0] }
function dup(out, v, n) { for (let k = 0; k < n; k++) out[k] = v[k]; return out }
export function via(v, n) { const c = dup([], v, n); let s = 0; for (let i = 0; i < n; i++) s += c[i] * c[(i + 1) % n]; return s > 0 ? v[0] : s }
export function piled(v, n) { const stack = [dup([], v, n)], out = []; let s = 0; while (stack.length > 0) { const c = stack.pop(); for (let i = 0; i < n; i++) s += c[i] * 2; out.push(c) } return out }
export function kept(v, n) { const c = []; for (let k = 0; k < n; k++) c[k] = v[k]; let s = 0, last = 0; for (let i = 0; i < n; i++) { const x = c[i]; s += x * 2; last = x } return s > 0 ? last : v[0] }
export function tally(v, n) { let m = v[0]; for (let i = 1; i < n; i++) m = m * 2 + v[i]; v[v.length] = m; return v[0] }`

test('call boundary: an array a function computes with holds numbers, and an element that is none is refused by name', () => {
  // What the host may hand each export, the same at every level: the typed slots and those held to numbers.
  const contract = (optimize) => Object.fromEntries(JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(compile(library, { optimize })), 'jz:i64exp')[0]))
    .filter(e => !e.name.startsWith('__jz_')).map(e => [e.name, JSON.stringify({ t: e.t ?? null, s: e.s ?? null })]))
  const held = contract({ level: 2 })
  // every use converts: typed, converted at entry as each use would
  is(held.area, '{"t":{"0":"Float64Array"},"s":null}', 'area: every use of an element converts it')
  // an element out of a helper's result, compared with another, an operand: numbers, none converted
  is(held.span, '{"t":{"0":"Array+","1":"Float64Array"},"s":[1]}', 'span: computed with and handed on, through a helper\'s result')
  // copied by a helper into an array the function computes with and returns
  is(held.hull, '{"t":{"0":"Float64Array"},"s":[0]}', 'hull: computed with through a copy the function returns')
  // moved, never computed with: the argument's own; asked what it is: the argument's own
  is(held.rev, '{"t":{"0":"Array+"},"s":null}', 'rev: elements moved are no numbers by anything the program does')
  is(held.words, '{"t":null,"s":null}', 'words: a program that asks what an element is takes what it is handed')
  is(held.head, '{"t":null,"s":null}', 'head: an element returned alone')
  // each way the evidence flows: out of a helper's result into a local; through a copy the function keeps to itself and a local
  is(held.tip, '{"t":{"0":"Float64Array"},"s":[0]}', 'tip: computed with through a helper\'s result alone')
  is(held.mean, '{"t":{"0":"Float64Array"},"s":[0]}', 'mean: computed with through a copy and a local')
  // (a helper that only copies, the copy another name's in its caller; copies taken off a stack; an element of a
  // copy computed with and handed on, which the demand denies and the evidence still carries)
  is(held.via, '{"t":{"0":"Float64Array"},"s":[0]}', 'via: computed with through a copy a helper made')
  is(held.piled, '{"t":{"0":"Float64Array"},"s":[0]}', 'piled: through copies kept on a stack and returned')
  is(held.kept, '{"t":{"0":"Float64Array"},"s":[0]}', 'kept: through a copy\'s element computed with and handed on')
  // an index that is a number by what the program computes, not by its spelling: typed as one that takes numbers alone,
  // never as one converted (an object keyed by numbers is no array for a conversion to read as an empty one)
  is(held.lookup, '{"t":{"0":"Float64Array"},"s":[0]}', 'lookup: read by a helper\'s result, held to numbers though every use converts')
  // a member asked of an element asks what it is; and an array the function stores into may grow, which typed storage does not
  is(held.sized, '{"t":null,"s":null}', 'sized: a member of an element is asked')
  // (asked through a local, in a helper, by a test against a string, by joining to one, by ordering against one)
  for (const name of ['sized2', 'sizes', 'marks', 'label', 'below']) { const { t, s } = JSON.parse(held[name]); ok(!/^Float/.test(t?.['0'] ?? '') && s === null, `${name}: the program asks what an element is, somewhere it flows: ${held[name]}`) }
  is(held.tally, '{"t":{"0":"Array+"},"s":null}', 'tally: an array the function stores into is the argument\'s own, grown as JavaScript grows it')
  for (const optimize of [{ level: 0 }, { level: 1 }, { level: 3 }, 'size', 'speed']) is(JSON.stringify(contract(optimize)), JSON.stringify(held), `one contract at ${JSON.stringify(optimize)}`)
  const want = oracle(library), sq = [0, 0, 4, 0, 4, 3, 0, 3], bow = [0, 0, 4, 3, 4, 0, 0, 3, 2, 5]
  const refuses = (f, at, what, label) => throws(f, new RegExp(`argument ${at[0]} of ${at[1]}\\(\\) takes an array of numbers, and its element ${at[2]} is ${what}`), label)
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const { exports } = jz(library, { optimize })
    // arrays of numbers answer as JavaScript does, whatever holds them, the output grown as JavaScript grows it
    for (const [C, pts] of [[Array, sq], [Array, bow], [Float64Array, sq], [Float32Array, bow], [Int16Array, bow]]) {
      const v = C.from(pts), n = pts.length / 2, o1 = [], o2 = []
      is(exports.area(v, n), want.area(v, n), `area(${C.name}) at ${optimize}`)
      is(exports.span(o1, v, n), want.span(o2, v, n), `span(${C.name}) at ${optimize}`); is(o1, o2, `span(${C.name}): the output it grew, at ${optimize}`)
      is(exports.hull(v, n), want.hull(v, n), `hull(${C.name}) at ${optimize}`)
    }
    // a number in a string is converted where every use would convert it, and refused where one would not
    is(exports.area(sq.map(String), 4), want.area(sq.map(String), 4), `area of numbers in strings at ${optimize}`)
    refuses(() => exports.hull(sq.map(String), 4), [0, 'hull', 0], '"0"', `hull of numbers in strings at ${optimize}`)
    refuses(() => exports.span([], sq.map(String), 4), [1, 'span', 0], '"0"', `span of numbers in strings at ${optimize}`)
    // each thing an element may be that is no number, by its place: through the buffers the host keeps (hull) and through the general path (span)
    for (const [what, hole, said] of [['a hole', () => { const a = [...sq]; delete a[3]; return a }, 'a hole'], ['undefined', () => sq.map((x, i) => i === 3 ? undefined : x), 'undefined'],
      ['null', () => sq.map((x, i) => i === 3 ? null : x), 'null'], ['a boolean', () => sq.map((x, i) => i === 3 ? true : x), 'a boolean'], ['an object', () => sq.map((x, i) => i === 3 ? [1] : x), 'an object'],
      ['a BigInt', () => sq.map((x, i) => i === 3 ? 4n : x), 'a bigint']]) {
      refuses(() => exports.hull(hole(), 4), [0, 'hull', 3], said, `hull: ${what} among the numbers at ${optimize}`)
      refuses(() => exports.span([], hole(), 4), [1, 'span', 3], said, `span: ${what} among the numbers at ${optimize}`)
    }
    // what is no array at all is refused as before, and a call after a refusal is whole
    for (const x of ['0123', 7, null, undefined, { length: 2 }]) throws(() => exports.hull(x, 2), TypeError, `hull(${JSON.stringify(x)}) at ${optimize}`)
    is(exports.hull(sq, 4), want.hull(sq, 4), `hull after the refusals at ${optimize}`)
    const o1 = [], o2 = []
    is(exports.span(o1, sq, 4), want.span(o2, sq, 4), `span after the refusals at ${optimize}`); is(o1, o2, `and its output at ${optimize}`)
    // the functions that take what they are handed still do
    is(exports.rev([], ['a', 'b', 'c', 'd'], 2), want.rev([], ['a', 'b', 'c', 'd'], 2), `rev of strings at ${optimize}`)
    is(exports.words(['ab', 3, 'c'], 3), want.words(['ab', 3, 'c'], 3), `words of strings and numbers at ${optimize}`)
    is(exports.head(['x']), want.head(['x']), `head of a string at ${optimize}`)
    is(exports.tip(sq, 4), want.tip(sq, 4), `tip at ${optimize}`); is(exports.mean(bow, 10), want.mean(bow, 10), `mean at ${optimize}`)
    is(exports.tipOf(sq, 4), want.tipOf(sq, 4), `tipOf at ${optimize}`)
    for (const name of ['via', 'piled', 'kept']) {
      is(exports[name](bow, 10), want[name](bow, 10), `${name} at ${optimize}`)
      refuses(() => exports[name]([1, '2', 3], 3), [0, name, 1], '"2"', `${name} of a string among the numbers at ${optimize}`)
    }
    refuses(() => exports.tipOf(['1', '2'], 1), [0, 'tipOf', 0], '"1"', `tipOf of strings at ${optimize}`)
    refuses(() => exports.tip(['1', '2'], 1), [0, 'tip', 0], '"1"', `tip of strings at ${optimize}`)
    refuses(() => exports.mean([1, '2'], 2), [0, 'mean', 1], '"2"', `mean of a string at ${optimize}`)
    is(exports.sized(['ab', 3], 2), want.sized(['ab', 3], 2), `sized of a string and a number at ${optimize}`)
    for (const C of [Array, Float64Array, Float32Array]) is(exports.lookup(C.from([3, 1, 4, 1, 5]), 2), want.lookup(C.from([3, 1, 4, 1, 5]), 2), `lookup(${C.name}) at ${optimize}`)
    throws(() => exports.lookup({ 0: 3, 1: 1, 2: 4, 4: 5 }, 2), /argument 0 of lookup\(\) takes an array of numbers \(got an object\)/, `lookup of an object keyed by numbers is refused by name at ${optimize}`)
    throws(() => exports.lookup(['3', 1, 4, 1, 5], 2), /argument 0 of lookup\(\) takes an array of numbers, and its element 0 is "3"/, `lookup of a string among the numbers at ${optimize}`)
    for (const name of ['sized2', 'sizes', 'marks', 'label', 'below']) for (const v of [['ab', 3], ['x', 'z'], [4, 5]])
      is(exports[name](v, 2), want[name](v, 2), `${name}(${JSON.stringify(v)}) at ${optimize}`)
    const t1 = [1, 2, 3], t2 = [1, 2, 3]
    is(exports.tally(t1, 3), want.tally(t2, 3), `tally at ${optimize}`); is(t1, t2, `tally: the array grown by one at ${optimize}`)
    const s1 = ['1', 2], s2 = ['1', 2]
    is(exports.tally(s1, 2), want.tally(s2, 2), `tally of a string at ${optimize}`); is(s1, s2, `and its array at ${optimize}`)
  }
})

test('call boundary: the contract is settled ahead of the inliners, and a root another root calls is that world\'s copy', () => {
  if (belowOpt(2)) return
  // A helper that reads an element of a parameter of several kinds is not spliced where the call hands it
  // several kinds too (plan/inline.js dispatchParams), and the host's array has one kind only once the
  // boundary says so: the slot is typed before the inliners run, so `at` is spliced into `span` as it is
  // into the same function of a program with no export.
  const text = compile(library, { wat: true })
  const has = (name) => text.includes(`(func $${name}\n`) || text.includes(`(func $${name} `)
  ok(!has('at') && !/call \$at\b/.test(text), 'the helper that reads the host\'s array is spliced')
  // (and so in an export another export calls with the array it was handed: that call goes to a copy, so the
  // export proper is the host's call alone and its slot is typed as soon)
  ok(!has('one') && !/call \$one\b/.test(text), 'an export another export calls is typed ahead too, its helper spliced')
  ok(!/call \$__typed_idx/.test(funcWat(text, 'span', 'span$exp')), 'and reads a Float64Array, asking nothing')
  // What the early pass says of a slot is said again of the facts the plan collects after its sweeps: the
  // parameter is a pointer in its body, narrowed once. (Dropped, it was carried as a number and its pointer
  // taken from it in the loop: two operations more a pass of the perf ratchet's nested kernel, and no test.)
  const kernel = 'export let f = (a, n) => { let acc = 0 | 0; for (let i = 0; i < n; i = i + 1) { for (let j = 0; j < n; j = j + 1) { acc = (acc + (a[j])) | 0 } } return acc | 0 }'
  for (const optimize of [2, 'speed', 'size']) ok(!/f64\.reinterpret_i64/.test(funcWat(compile(kernel, { wat: true, optimize }), 'f', 'f$exp')), `a typed parameter is carried as its pointer at ${optimize}`)
  // `ccw` hands the exported `area` and `rev` the array it made: the host's world's calls of a root go to a
  // copy, so that array is no cell of whatever the host may hand `rev`, and keeps its numbers.
  ok(has('area$host'), 'the root the host\'s world calls has a copy for those calls')
  const hull = funcWat(text, 'hull', 'hull$exp')
  ok(!/call \$__(add_slow|str_concat\w*|to_num|dyn_get\w*|typed_idx\w*)/.test(hull), `hull's own array holds numbers: ${hull.match(/call \$__(add_slow|str_concat\w*|to_num|dyn_get\w*|typed_idx\w*)/)?.[0]}`)
})

// A plain array an export writes past the end of grows, as JavaScript grows it. A typed slot's
// storage has the argument's length for good, as a typed array has, so `fill([], 4)` left the
// host's array empty (on v1.0.4 too): the stores past the length were dropped with no word. Where
// the body only writes the array and something the call gives holds its stores (a count, another
// array's length, a count the program fixes: `g` of jz:i64exp), the host hands the typed body
// storage of that length and puts back the cells it stored (interop.js kindDispatch). No body
// more, and nothing for a typed array or a plain one long enough. A store nothing holds, or into
// an array the body reads too, stays a typed array's: dropped past the end (the README's differences).
const growing = `
export let fill = (out, n) => { for (let i = 0; i < n; i++) out[i] = i * 2; return n }
export let gain = (inp, out, g) => { for (let i = 0; i < inp.length; i++) out[i] = inp[i] * g }
export let sparse = (out, inp, n) => { for (let i = 0; i < n; i++) if (inp[i] > 0) out[i] = inp[i] * 2 }
export let both = (a, b, n) => { for (let i = 0; i < n; i++) { a[i] = i; b[i] = i * 2 } }
export let two = (out, a, b) => { for (let i = 0; i < a.length; i++) out[i] = a[i] * 2; for (let i = 0; i < b.length; i++) out[i] = b[i] * 3 }
const BLOCK = 4
export let block = (out, g) => { for (let i = 0; i < BLOCK; i++) out[i] = i * g }
export let ring = (out, x, n) => { let h = 0; for (let i = 0; i < n; i++) { out[h & 7] = x[i] * 2; h = (h + 3) | 0 } }
export let wrap = (out, n) => { for (let i = 0; i < n; i++) out[(i * 5) % 6] = i }
function put(o, n) { for (let i = 0; i < n; i++) o[i] = i }
function mul(inp, o, k) { for (let i = 0; i < inp.length; i++) o[i] = inp[i] * k }
function give(o, n) { for (let i = 0; i < n; i++) o[i] = i * 4; return o }
export let lay = (out, n) => { put(out, n) }
export let five = (out) => { put(out, 5) }
export let half = (inp, out) => { mul(inp, out, 0.5) }
export let back = (out, n) => { for (let i = 0; i < n; i++) out[i] = i; return out }
export let pass = (out, n) => give(out, n)
export let handBack = (out, n) => { return give(out, n) }
export let drop = (out, n) => { give(out, n) }
function four(o) { for (let i = 0; i < 4; i++) o[i] = i + 1 }
export let viaFour = (out) => { four(out) }
export let echo = (buf, out) => { for (let i = 0; i < buf.length; i++) { buf[i] *= 2; out[i] = buf[i] + 1 } }
export let echoN = (buf, out) => { const n = buf.length; for (let i = 0; i < n; i++) { buf[i] *= 2; out[i] = buf[i] + 1 } }
export let echo2 = (buf, out) => { mul(buf, buf, 2); for (let i = 0; i < buf.length; i++) out[i] = buf[i] + 1 }
export let damp = (x, n) => { for (let i = 0; i < n; i++) x[i] = (x[i] - x[i + 1]) / 2 }
export let scaleTo = (buf, n, g) => { for (let i = 0; i < n; i++) buf[i] *= g }
export let twice = (out, n) => { for (let i = 0; i < n; i++) out[i * 2] = i }
export let pack = (out, inp, n) => { let d = 0; for (let i = 0; i < n; i++) if (inp[i] > 0) { out[d] = inp[i] * 2; d++ } return d }
export let fillTo = (out, n) => { if (n < 4) n = 4; for (let i = 0; i < n; i++) out[i] = i; return n }
export let spread = (out, src) => { src.push(7); for (let i = 0; i < src.length; i++) out[i] = src[i] * 2 }
export let hop = (out) => { for (let i = 0; i < out.length; i++) { i++; out[i] = 1 } }
export let skip = (out, n) => { for (let i = 0; i < n; i++) { i++; out[i] = 1 } }
export let outer = (out, n) => { put(out, n); return out.length }
export let capped = (out, n) => { for (let i = 0; i < n; i++) if (i % 2) out[i] = i; out.fill(7) }
export let wider = (out, n) => { put(out, n + 1) }
export let chain = (inp, out) => { mul(inp, out, 0.5); mul(out, out, 2) }
export let named = (out, n) => { const r = give(out, n); return r.length }
export let scale = (buf, g) => { for (let i = 0; i < buf.length; i++) buf[i] *= g }
export let scaleN = (buf, g) => { const n = buf.length; for (let i = 0; i < n; i++) buf[i] *= g }
export let self = (buf) => { mul(buf, buf, 3) }
export let peak = (x) => { let m = 0; for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > m) m = v } return m }`

test('call boundary: a plain array an export writes past the end of grows, as JavaScript grows it', () => {
  const entries = (optimize) => Object.fromEntries(JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(compile(growing, { optimize })), 'jz:i64exp')[0])).map(e => [e.name, e]))
  const of = entries({ level: 2 })
  // What holds each slot's stores: a count (the parameter's position), another array's length (the
  // position's complement), a count the program fixes ([n]: a literal, a module's constant, a mask or a
  // modulus). A callee's stores are its caller's, held by what the call hands the parameter that holds them
  // there. An array the function hands back is still one it only writes.
  const held = { fill: '{"0":[1]}', gain: '{"1":[-1]}', sparse: '{"0":[2]}', both: '{"0":[2],"1":[2]}', two: '{"0":[-2,-3]}', block: '{"0":[[4]]}', ring: '{"0":[[8]]}', wrap: '{"0":[[6]]}',
    lay: '{"0":[1]}', five: '{"0":[[5]]}', half: '{"1":[-1]}', back: '{"0":[1]}', pass: '{"0":[1]}', handBack: '{"0":[1]}', drop: '{"0":[1]}', viaFour: '{"0":[[4]]}',
    // (under the length of an array the body stores into within its own length, by a loop's bound, a `const` of
    // it, a callee's loop: that array's length is what it was)
    echo: '{"1":[-1]}', echoN: '{"1":[-1]}', echo2: '{"1":[-1]}' }
  for (const [name, g] of Object.entries(held)) is(JSON.stringify(of[name].g), g, `${name}: what holds its stores`)
  // None where the body sees the array's elements or asks its length (a read, a method, a callee's result
  // bound to a name), where nothing holds a store (an index that is no counter, a cursor, a count the body
  // assigns or the call computes, the length of an array the body grows, a counter the body moves), or where
  // the stores stay within the array's own length.
  for (const name of ['damp', 'scaleTo', 'twice', 'pack', 'fillTo', 'spread', 'hop', 'skip', 'outer', 'capped', 'wider', 'chain', 'named', 'scale', 'scaleN', 'self', 'peak'])
    ok(!of[name].g, `${name}: the host grows nothing`)
  // (no body is made for any of it, and the answer is the contract's: the same at every level)
  ok(Object.keys(of).every(name => !name.endsWith(':Array')), 'no body more')
  for (const optimize of [{ level: 0 }, { level: 1 }, { level: 3 }, 'size', 'speed']) {
    const at = entries(optimize)
    is(Object.keys(at).filter(name => !name.startsWith('__jz_')).map(name => name + JSON.stringify(at[name].g ?? null)).join(), Object.keys(of).filter(name => !name.startsWith('__jz_')).map(name => name + JSON.stringify(of[name].g ?? null)).join(), `one answer at ${JSON.stringify(optimize)}`)
  }
  const want = oracle(growing)
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const { exports, memory } = jz(growing, { optimize }), codec = codecOf(memory)
    const both = (label, f) => { const a = f(exports), b = f(want); ok(same(a, b) || JSON.stringify(a) === JSON.stringify(b), `${label} at ${optimize}: ${JSON.stringify(a)} for ${JSON.stringify(b)}`) }
    // the array grows from nothing, from too short, and is left where it is long enough; a count is read as
    // the body reads it; a cell the body left alone stays missing
    both('fill([], 4)', (e) => { const o = []; return [e.fill(o, 4), o] })
    both('fill([9], 4)', (e) => { const o = [9]; return [e.fill(o, 4), o] })
    both('fill of five, 4', (e) => { const o = [9, 9, 9, 9, 9]; return [e.fill(o, 4), o] })
    both('fill([9], 3.5)', (e) => { const o = [9]; return [e.fill(o, 3.5), o] })
    both('fill([9], "3")', (e) => { const o = [9]; return [e.fill(o, '3'), o] })
    both('fill([0], [5])', (e) => { const o = [0]; return [e.fill(o, [5]), o] })
    both('fill([], 0)', (e) => { const o = []; return [e.fill(o, 0), o] })
    both('fill([], NaN)', (e) => { const o = []; return [Number.isNaN(e.fill(o, NaN)), o] })
    both('gain into nothing', (e) => { const o = []; e.gain([1, 2, 3], o, 2); return o })
    both('gain into one', (e) => { const o = [7]; e.gain(Float32Array.of(1.5, 2, 3), o, 2); return o })
    both('gain of one array', (e) => { const o = [1, 2, 3]; e.gain(o, o, 2); return o })
    both('sparse into nothing', (e) => { const o = []; e.sparse(o, [1, -2, 3, -4], 4); return [o.length, 0 in o, 1 in o, 2 in o, 3 in o, o[0], o[2]] })
    both('sparse into one', (e) => { const o = [9]; e.sparse(o, [-1, -2, -3], 3); return [o.length, o] })
    both('both, one typed and short', (e) => { const a = [], b = new Float64Array(2); e.both(a, b, 3); return [a, [...b]] })
    both('both, one plain and short', (e) => { const a = [0, 0, 0], b = []; e.both(a, b, 3); return [a, b] })
    both('two, the first the longer', (e) => { const o = []; e.two(o, [1, 2, 3], [1]); return o })
    both('two, the second the longer', (e) => { const o = [9]; e.two(o, [1], [1, 2, 3]); return o })
    both('block into nothing', (e) => { const o = []; e.block(o, 2); return o })
    both('block into six', (e) => { const o = [9, 9, 9, 9, 9, 9]; e.block(o, 2); return o })
    both('ring into nothing', (e) => { const o = []; e.ring(o, [1, 2, 3], 3); return [o.length, 0 in o, 1 in o, 2 in o, 3 in o, o[0], o[3], o[6]] })
    both('wrap into two', (e) => { const o = [9, 9]; e.wrap(o, 4); return [o.length, 1 in o, 2 in o, o] })
    both('lay([], 3)', (e) => { const o = []; e.lay(o, 3); return o })
    both('five into two', (e) => { const o = [9, 9]; e.five(o); return o })
    both('half into nothing', (e) => { const o = []; e.half([2, 4, 6], o); return o })
    // (the array handed back is the host's own)
    both('back([], 3)', (e) => { const o = []; const r = e.back(o, 3); return [r === o, o] })
    both('pass([9], 3)', (e) => { const o = [9]; const r = e.pass(o, 3); return [r === o, o] })
    both('handBack([], 2)', (e) => { const o = []; const r = e.handBack(o, 2); return [r === o, o] })
    both('drop([], 3)', (e) => { const o = []; e.drop(o, 3); return o })
    both('viaFour([9])', (e) => { const o = [9]; e.viaFour(o); return o })
    for (const name of ['echo', 'echoN', 'echo2']) both(`${name} into nothing`, (e) => { const b = [1, 2, 3], o = []; e[name](b, o); return [b, o] })
    // a typed array never grows, in JavaScript or here
    both('fill(Float64Array(2), 4)', (e) => { const o = new Float64Array(2); return [e.fill(o, 4), [...o]] })
    both('gain into a Float32Array(2)', (e) => { const o = new Float32Array(2); e.gain([1, 2, 3], o, 2); return [...o] })
    // Every other export answers as JavaScript wherever no store passes the end of its array...
    both('damp of three', (e) => { const o = [1, 2, 3]; e.damp(o, 3); return [o.length, o[0], o[1], Number.isNaN(o[2])] })
    both('scaleTo of three, "3"', (e) => { const o = [1, 2, 3]; e.scaleTo(o, '3', 2); return o })
    both('twice of five', (e) => { const o = [9, 9, 9, 9, 9]; e.twice(o, 3); return o })
    both('pack of three', (e) => { const o = [0, 0, 0]; return [e.pack(o, [1, -2, 3], 3), o] })
    both('fillTo of four, 2', (e) => { const o = [9, 9, 9, 9]; return [e.fillTo(o, 2), o] })
    both('hop of four', (e) => { const o = [0, 0, 0, 0]; e.hop(o); return o })
    both('outer of three', (e) => { const o = [9, 9, 9]; return [e.outer(o, 3), o] })
    both('capped of five', (e) => { const o = [0, 0, 0, 0, 0]; e.capped(o, 5); return o })
    both('wider of four', (e) => { const o = [9, 9, 9, 9]; e.wider(o, 3); return o })
    both('chain of three', (e) => { const o = [9, 9, 9]; e.chain([1, 2, 3], o); return o })
    both('named of three', (e) => { const o = [9, 9, 9]; return [e.named(o, 3), o] })
    both('self', (e) => { const o = [1, 2, 3]; e.self(o); return o })
    both('both of one array long enough', (e) => { const o = [0, 0, 0]; e.both(o, o, 3); return o })
    // ...and past it holds the array to its length, as a typed array is held (the README's differences): the
    // store is dropped, where JavaScript grows the array. One array at two slots is among them, read at one
    // where it would be grown at the other.
    const kept = (label, call, o, text) => { call(o); is(JSON.stringify(o), text, `${label} holds the array to its length at ${optimize}`) }
    kept('twice([], 3)', (o) => exports.twice(o, 3), [], '[]')
    kept('skip([], 3)', (o) => exports.skip(o, 3), [], '[]')
    kept('scaleTo of two, 3', (o) => exports.scaleTo(o, 3, 2), [1, 2], '[2,4]')
    kept('pack into one', (o) => exports.pack(o, [1, 2, 3], 3), [0], '[2]')
    kept('wider of three, 3', (o) => exports.wider(o, 3), [9, 9, 9], '[0,1,2]')
    kept('both of one short array', (o) => exports.both(o, o, 3), [7, 7], '[0,2]')
    // The paths. A plain array long enough keeps the one a typed array takes (the buffers the host keeps,
    // where the level stages), and one the host grows crosses as a typed array too.
    const general = (call) => { const before = codec.general; call(); return codec.general - before }
    const typed = general(() => exports.gain(Float64Array.of(1, 2, 3), new Float64Array(3), 2))
    is(general(() => exports.gain([1, 2, 3], [0, 0, 0], 2)), typed, `a plain output long enough crosses as a typed one does at ${optimize}`)
    is(general(() => exports.gain([1, 2, 3], [0, 0, 0, 0], 2)), typed, `and a longer one at ${optimize}`)
    is(general(() => exports.gain([1, 2, 3], [0, 0], 2)), typed, `and one too short, grown by the host, at ${optimize}`)
    is(general(() => exports.gain([1, 2, 3], new Float64Array(2), 2)), typed, `a typed output shorter than the input is no array to grow at ${optimize}`)
    is(general(() => exports.scale([1, 2, 3], 2)), general(() => exports.scale(Float64Array.of(1, 2, 3), 2)), `scale in place crosses as a typed array does at ${optimize}`)
    is(general(() => exports.twice([9, 9, 9, 9, 9], 3)), general(() => exports.twice(new Float64Array(5), 3)), `a plain array nothing grows crosses as a typed one at ${optimize}`)
  }
})

test('call boundary: a plain array crosses through the lanes, its numbers in and back where the body stores', () => {
  // The call a program makes with the arrays it has: `gain([…], out, 0.5)`. A plain array at a
  // typed slot took the general path, where the engine makes a typed array of it and the
  // module a copy of that, with a handle, a mark and two lists a call: 1,224 ns a call of
  // `gain` over 16 numbers where a Float64Array's takes 75 (an Apple M4, the default level).
  // Its numbers are copied into the slot's buffer as a typed array's bytes are, one by one, and
  // back where the body stores: 147.
  const want = oracle(blocks), { exports, memory } = jz(blocks), codec = codecOf(memory)
  const lanes = (call, what) => { const before = codec.general; const r = call(); is(codec.general, before, `${what} is staged`); return r }
  const general = (call, what) => { const before = codec.general; const r = call(); ok(codec.general > before, `${what} takes the general path`); return r }
  const plain = (n) => Array.from({ length: n }, (_, i) => Math.round(Math.sin(i * 0.37) * 900) / 8)
  // read alone, stored in place, read and stored apart, beside a typed array either way
  for (const n of [0, 1, 7, 64, 300]) {
    is(lanes(() => exports.peak(plain(n)), `peak of ${n}`), want.peak(plain(n)), `peak of ${n}`)
    const a1 = plain(n), a2 = plain(n)
    lanes(() => exports.scale(a1, 0.5), `scale of ${n}`); want.scale(a2, 0.5); ok(same(a1, a2), `scale of ${n} stores into the host's array`)
    const o1 = new Array(n).fill(0), o2 = new Array(n).fill(0)
    lanes(() => exports.gain(plain(n), o1, 3), `gain of ${n}`); want.gain(plain(n), o2, 3); ok(same(o1, o2), `gain of ${n}`)
    const t1 = new Float64Array(n), t2 = new Float64Array(n)
    lanes(() => exports.gain(plain(n), t1, 3), `gain of ${n} into a typed array`); want.gain(plain(n), t2, 3); ok(same(t1, t2), `gain of ${n} into a typed array`)
    const p1 = new Array(n).fill(0), p2 = new Array(n).fill(0), src = Float64Array.from(plain(n))
    lanes(() => exports.gain(src, p1, 3), `gain of ${n} from a typed array`); want.gain(src, p2, 3); ok(same(p1, p2), `gain of ${n} from a typed array`)
  }
  // an array the call does not store into is left as it is, a hole a hole
  const holed = [1, 2, 3, 4]; delete holed[1]
  ok(Number.isNaN(lanes(() => exports.peak(holed), 'an array with a hole')) === Number.isNaN(want.peak(holed)) && !(1 in holed), 'a hole reads as JavaScript reads it, and stays one')
  // what the body returns of its argument is the host's own array, as JavaScript's is
  // (whether an export that hands its array back is a lane's is the level's and the module's to say:
  // a plain array takes the path a typed array of the slot's kind takes)
  const staged = (call) => { const before = codec.general; call(); return codec.general === before }
  const viaTyped = staged(() => exports.bias(Float64Array.of(3, 9, 4), 1))
  let back
  const biased = [3, 9, 4], viaPlain = staged(() => { back = exports.bias(biased, 1) })
  is(viaPlain, viaTyped, 'an array the body returns takes the path a typed array takes')
  ok(back === biased, 'the array handed is the array returned'); is(biased, want.bias([3, 9, 4], 1), 'with the body\'s stores in it')
  // a number an element is not: a numeric string as its number, a BigInt refused by the engine, and the next call whole
  is(lanes(() => exports.peak(['-7', 2, '3.5']), 'numeric strings'), 7, 'a numeric string is its number')
  throws(() => exports.peak([1, 2n, 3]), TypeError, 'a BigInt among the numbers is refused')
  throws(() => exports.gain([1, 2, 3], [0, 0n, 0], 2), TypeError, 'and in an array the body stores into')
  const after = [0, 0, 0]
  lanes(() => exports.gain([1, 2, 3], after, 2), 'the call after a refusal'); is(after, [2, 4, 6], 'the call after a refusal is whole')
  const typed = new Float64Array(3)
  lanes(() => exports.gain(Float64Array.of(1, 2, 3), typed, 2), 'a typed call after it'); is([...typed], [2, 4, 6], 'and so is a typed array\'s')
  // (the refused call had copied its first array in: a later call that hands that slot a buffer of the
  // module's own, which is copied nowhere, must not take the refused call's array for its own to store into)
  const held = ['9', 9, 9]
  throws(() => exports.into(held, [1, 2n, 3], 2), TypeError, 'a BigInt in the second array, the first copied in')
  ok(held[0] === '9', 'a refused call stores nothing back: the array is as the host made it')
  held[0] = 1
  const own = memory.Float64Array(3)
  lanes(() => exports.into(own, Float64Array.of(5, 6, 7), 2), 'a call into the module\'s own buffer'); is([...memory.read(own)], [10, 12, 14], 'which it stores into')
  is(held, [1, 9, 9], 'the refused call\'s array is the host\'s alone')
  // one array at two slots is one array in the module, as it is one in JavaScript: the general path's
  const twice1 = [1, 2, 3, 4], twice2 = [1, 2, 3, 4]
  general(() => exports.gain(twice1, twice1, 0.5), 'one plain array at two slots'); want.gain(twice2, twice2, 0.5); is(twice1, twice2, 'one plain array at two slots')
  // nothing is allocated by such a call
  const a = plain(64), o = new Array(64).fill(0)
  exports.gain(a, o, 0.5)
  const used = memory.used
  for (let i = 0; i < 64; i++) exports.gain(a, o, 0.5)
  is(memory.used, used, 'sixty-four calls with plain arrays allocate nothing')
})

test('call boundary: two views that overlap in one buffer are refused where the body stores into one', () => {
  // In JavaScript the two are one storage: a store through one shows in the other. Here each
  // crosses as a copy of its own, so `gain(a, a.subarray(1), g)` reads what it has not stored
  // yet (eight 1s through `d[i] = s[i] + 1` came back 1,2,2,2,2,2,2,2, Node's 1,2,3,4,5,6,7,8).
  // No body takes a view by its offset (a typed slot is where an allocation starts), so the
  // call is refused by name, as a kind a store would round is. Views apart in one buffer cross
  // staged as before, and views the body only reads cross as copies, whatever they share.
  const want = oracle(blocks), { exports, memory } = jz(blocks), codec = codecOf(memory)
  const refused = (call, f, what) => throws(call, e => e instanceof TypeError && e.message.includes(`of ${f}() are views that overlap in one buffer`) && /\.slice\(\)/.test(e.message), what)
  for (const C of [Float64Array, Float32Array, Int16Array]) {
    const a = sine(C, 16), b = sine(C, 16)
    refused(() => exports.gain(a, a.subarray(1), 0.5), 'gain', `${C.name}: the store behind the read`)
    refused(() => exports.gain(a.subarray(1), a, 0.5), 'gain', `${C.name}: the store ahead of the read`)
    refused(() => exports.gain(a.subarray(0), a, 0.5), 'gain', `${C.name}: two views of the same elements`)
    refused(() => exports.gain(a.subarray(4, 9), a.subarray(8), 0.5), 'gain', `${C.name}: one element shared`)
    refused(() => exports.mix(a, b, a.subarray(2, 6), 1, 1), 'mix', `${C.name}: the stored slot against the first read`)
    refused(() => exports.mix(b, a.subarray(3), a.subarray(2, 6), 1, 1), 'mix', `${C.name}: the stored slot against the second read`)
    is([...a], [...sine(C, 16)], `${C.name}: a refused call stores nothing`)
  }
  // the stored slot ahead of the read one in the list (`lag(a, b, n)` stores a)
  const lag = jz(src).exports.lag, v = sine(Float64Array, 8)
  refused(() => lag(v.subarray(1), v, 4), 'lag', 'the stored slot first, inside the read view')
  refused(() => lag(v, v.subarray(1), 4), 'lag', 'the stored slot first, the read view inside it')
  // two kinds over one buffer share its bytes as two views of one kind do
  const bytes = sine(Float64Array, 8)
  refused(() => exports.gain(bytes, new Float32Array(bytes.buffer, 8, 4), 0.5), 'gain', 'two kinds over the same bytes')
  // apart in one buffer, end to start: no byte is shared, and the call is staged
  const one1 = sine(Float64Array, 16), one2 = sine(Float64Array, 16)
  const before = codec.general
  exports.gain(one1.subarray(0, 8), one1.subarray(8), 0.5); want.gain(one2.subarray(0, 8), one2.subarray(8), 0.5)
  is([...one1], [...one2], 'two halves of one buffer'); is(codec.general, before, 'which is staged')
  // an empty view shares no byte
  exports.gain(one1.subarray(4, 4), one1, 0.5); want.gain(one2.subarray(4, 4), one2, 0.5); is([...one1], [...one2], 'an empty view inside the other')
  // views the body only reads may overlap: each a copy, the stored slot apart from both
  const r1 = sine(Float64Array, 16), r2 = sine(Float64Array, 16), o1 = new Float64Array(6), o2 = new Float64Array(6)
  is(exports.mix(r1.subarray(0, 8), r1.subarray(4, 12), o1, 0.5, 0.25), want.mix(r2.subarray(0, 8), r2.subarray(4, 12), o2, 0.5, 0.25), 'two read views that overlap')
  is([...o1], [...o2], 'two read views that overlap: the stored array')
  // views of the module's own memory are copies at a typed slot too
  const view = memory.read(memory.Float64Array(sine(Float64Array, 16)))
  refused(() => exports.gain(view, view.subarray(1), 0.5), 'gain', 'views of the module\'s memory')
  // one array at two slots is one array still, and the staged path is whole after the refusals
  const t1 = sine(Float64Array, 16), t2 = sine(Float64Array, 16)
  exports.gain(t1, t1, 0.5); want.gain(t2, t2, 0.5); is([...t1], [...t2], 'one array at two slots')
  const general = codec.general, s1 = new Float64Array(16), s2 = new Float64Array(16)
  exports.gain(t1, s1, 0.25); want.gain(t2, s2, 0.25); is([...s1], [...s2], 'a staged call after them'); is(codec.general, general, 'which is staged')
})

test('call boundary: a staged call that throws writes nothing back, and the next is whole', () => {
  const want = oracle(blocks), { exports, memory } = jz(blocks), codec = codecOf(memory)
  const good = sine(Float64Array, 12).map(Math.abs), bad = good.slice(); bad[5] = -1
  const o1 = new Float64Array(12).fill(9), o2 = new Float64Array(12).fill(9)
  is(exports.firstNeg(good, o1), want.firstNeg(good, o2)); is([...o1], [...o2], 'a call that returns')
  o1.fill(9)
  let thrown = null
  try { exports.firstNeg(bad, o1) } catch (e) { thrown = e }
  is(thrown, 7, 'the value the module threw')
  is([...o1], new Array(12).fill(9), 'the output is as it was')
  is(exports.firstNeg(good, o1), want.firstNeg(good, o2)); is([...o1], [...o2], 'the call after it')
})

test('call boundary: a reset frees the host\'s buffers, and the next call makes them again', () => {
  const want = oracle(blocks), { exports, memory } = jz(blocks), codec = codecOf(memory)
  const a = sine(Float64Array, 256), o1 = new Float64Array(256), o2 = new Float64Array(256)
  exports.gain(a, o1, 0.5)
  memory.reset()
  // what the module allocates after the reset stands where the buffers stood
  for (let i = 0; i < 40; i++) { exports.keep(i); want.keep(i) }
  const before = codec.general
  exports.gain(a, o1, 0.75); want.gain(a, o2, 0.75); is([...o1], [...o2], 'the call after a reset')
  is(codec.general, before, 'is staged')
  is(exports.keptSum(), want.keptSum(), 'and wrote over nothing the module made since')
  exports.onepole(a, o1, 0.2); want.onepole(a, o2, 0.2); is([...o1], [...o2], 'another slot\'s buffer')
  is(exports.keptSum(), want.keptSum())
})

// A buffer of the module's own, passed by its handle, is the storage itself: nothing is copied
// in or back, and the same call staged for host arrays takes it as it is.
test('call boundary: a buffer of the module\'s own crosses as itself', () => {
  const want = oracle(blocks), { exports, memory } = jz(blocks), codec = codecOf(memory)
  for (const C of [Float64Array, Float32Array]) {
    const a = sine(C, 128), o = new C(128), o1 = new C(128), twice = a.slice()
    const hin = memory[C.name](a), hout = memory[C.name](128), h2 = memory[C.name](twice)
    const calls = codec.general
    const round = (n) => {
      exports.gain(hin, hout, 0.5); want.gain(a, o, 0.5); is([...memory.read(hout)], [...o], `gain on ${C.name} buffers, round ${n}`)
      is(exports.peak(hout), want.peak(o), 'a result'); is([...memory.read(hin)], [...a], 'the input is as it was')
      // one buffer at two slots is one buffer, as one array is in JavaScript
      exports.gain(h2, h2, 3); want.gain(twice, twice, 3); is([...memory.read(h2)], [...twice], 'one buffer at two slots')
      // a host array beside a buffer
      exports.gain(hin, o1, 0.25); want.gain(a, o, 0.25); is([...o1], [...o], 'a buffer in, a host array out')
      exports.gain(a, hout, 2); want.gain(a, o, 2); is([...memory.read(hout)], [...o], 'a host array in, a buffer out')
      for (let i = 0; i < 16; i++) { exports.scale(hout, 0.5); want.scale(o, 0.5) }
      is([...memory.read(hout)], [...o], 'sixteen calls in place')
    }
    round(0)
    const used = memory.used
    round(1); round(2)
    is(memory.used, used, 'a round keeps nothing')
    is(codec.general, calls, `and none of the calls is a general one (${C.name})`)
  }
  // a handle that is no buffer of the slot's kind takes the general path, with its answer
  const before = codec.general
  const ints = memory.Int16Array([3, -9, 4]), list = memory.Array([1, 5, 2])
  is(exports.peak(ints), 9, 'a buffer of another kind'); is(exports.peak(list), 5, 'a list of the module\'s')
  ok(codec.general >= before + 2, 'both through the general path')
})

// A call made while another runs is the general path's: what it allocates is the running call's
// to release, so a buffer staged there would stand in memory the outer call frees.
test('call boundary: a block export called while another call runs takes the general path', () => {
  const src = `import { tap } from 'host'
    const kept = []
    export let gain = (inp, out, g) => { for (let i = 0; i < inp.length; i++) out[i] = inp[i] * g }
    export let shift = (inp, out, d) => { for (let i = 0; i < inp.length; i++) out[i] = inp[i] + d; tap(); return out.length }
    export let keep = (n) => { kept.push([n, n + 1]); return kept.length }
    export let keptSum = () => { let s = 0; for (let i = 0; i < kept.length; i++) s += kept[i][0] + kept[i][1]; return s }`
  const a = sine(Float64Array, 16)
  // (the call from inside is gain's first: its buffers would be made there; `'0.5'` sends the outer call down the general path)
  for (const d of [0.5, '0.5']) {
    const mid = new Float64Array(16), o = new Float64Array(16)
    let inside = null
    const tap = () => { const before = codec.general; exports.gain(a, mid, 2); inside = codec.general - before }
    const { exports, memory } = jz(src, { imports: { host: { tap } } }), codec = codecOf(memory)
    is(exports.shift(a, o, d), 16, `the outer call, its number ${JSON.stringify(d)}`)
    is(inside, 1, 'the call made from inside it is a general one')
    is([...mid], [...a].map(v => v * 2), 'its output is whole')
    is([...o], [...a].map(v => v + 0.5), 'as the outer one\'s is')
    // what the module allocates next stands where a buffer made inside the outer call would
    let sum = 0
    for (let i = 0; i < 40; i++) { exports.keep(i); sum += i + i + 1 }
    const before = codec.general
    exports.gain(a, o, 3); is([...o], [...a].map(v => v * 3), 'a staged call after it'); is(codec.general, before, 'which is staged')
    is(exports.keptSum(), sum, 'and wrote over nothing the module made since')
  }
})
