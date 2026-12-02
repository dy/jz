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
import { levels, belowOpt, onWasi, ownedLevels } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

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
  const slotsOf = (code) => Object.fromEntries(JSON.parse(new TextDecoder().decode(
    WebAssembly.Module.customSections(new WebAssembly.Module(compile(code)), 'jz:i64exp')[0])).map(e => [e.name, e.t ?? {}]))
  const t = slotsOf(src)
  for (const name of ['biquad', 'fir']) {
    is(t[name]['0'], 'Float64Array', `${name}: the input it reads`)
    is(t[name]['1'], 'Float64Array+', `${name}: the output it stores into`)
    is(t[`__jz_${name}:Float32Array`]?.['0'], 'Float32Array', `${name}: its Float32Array variant`)
  }
  // What a carrier does with the element decides as the element's own use does. Each of these
  // has a numeric use beside the one that refuses; Node's answer over strings tells the two apart.
  const loose = `
    export let added = (x, n) => { let acc = 0, s = 0; for (let i = 0; i < n; i++) { acc = x[i]; acc += x[i]; s += acc * 1 } return s }
    export let kinds = (x, n) => { let p = 0, s = 0; for (let i = 0; i < n; i++) { p = x[i]; s += p * 1; p = typeof x[i] === 'string' ? 1 : 0; s += p * 1000 } return s }
    export let lastOf = (x, n) => { let last = 0, s = 0; for (let i = 0; i < n; i++) { last = x[i]; s += last * 1 } return last }
    export let asc = (x, n) => { let m = 0, c = 0; for (let i = 0; i < n; i++) { const v = x[i]; if (v < m) c++; m = v } return c }
    export let stepped = (x, n) => { let p = 0, s = 0; for (let i = 0; i < n; i++) { p = x[i]; p--; s += p } return s }
    export let doubled = (x, n) => { let p = 0, c = 0; for (let i = 0; i < n; i++) { p = x[i]; p *= 2; if (p === p) c++ } return c }
    export let chain = (x, n) => { let a = 0, s = 0, b = 0; for (let i = 0; i < n; i++) { a = x[i]; s += a * 1; b = (a = x[i]) } return s + (typeof b === 'string' ? 100 : 0) }
    let held = 0
    export let keep = (x, n) => { let s = 0; for (let i = 0; i < n; i++) { held = x[i]; s += held * 2 } return s }
    export let heldNow = () => held`
  const u = slotsOf(loose), want = oracle(loose)
  ok(!/^Float/.test(u.added?.['0'] ?? ''), 'added: `+=` on the carrier may join strings')
  ok(!/^Float/.test(u.kinds?.['0'] ?? ''), 'kinds: what else the carrier is given is read as any use is')
  ok(!/^Float/.test(u.lastOf?.['0'] ?? ''), 'lastOf: the carrier is returned')
  ok(!/^Float/.test(u.asc?.['0'] ?? ''), 'asc: a carrier that starts at a number proves nothing of what it is compared with')
  is(u.stepped['0'], 'Float64Array', 'stepped: a step reads the carrier as a number')
  is(u.doubled['0'], 'Float64Array', 'doubled: a compound product reads the carrier as a number, and is the one proof')
  ok(!/^Float/.test(u.keep?.['0'] ?? ''), 'keep: a binding of the module is no local, and another function reads it')
  ok(!/^Float/.test(u.chain?.['0'] ?? ''), 'chain: an assignment whose value is read hands the element on')
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { exports } = jz(loose, { optimize })
    is(exports.added(['1', '2'], 2), want.added(['1', '2'], 2), `O${optimize} added: '11' and '22' as numbers`)
    is(exports.kinds(['2', '3'], 2), want.kinds(['2', '3'], 2), `O${optimize} kinds: the strings are told`)
    is(exports.lastOf(['7', '8'], 2), want.lastOf(['7', '8'], 2), `O${optimize} lastOf: the string`)
    is(exports.asc(['b', 'a'], 2), want.asc(['b', 'a'], 2), `O${optimize} asc: strings compared as strings`)
    is(exports.stepped(['5', '9'], 2), want.stepped(['5', '9'], 2), `O${optimize} stepped: over strings of numbers`)
    is(exports.stepped(Float32Array.of(5.5, 9.25), 2), want.stepped(Float32Array.of(5.5, 9.25), 2), `O${optimize} stepped: over a Float32Array`)
    is(exports.doubled(Float64Array.of(1, NaN, 3), 3), want.doubled(Float64Array.of(1, NaN, 3), 3), `O${optimize} doubled: the elements that are numbers`)
    is(exports.chain(['1', '2'], 2), want.chain(['1', '2'], 2), `O${optimize} chain: the string the assignment handed on`)
    is(exports.keep(['3', '4'], 2), want.keep(['3', '4'], 2), `O${optimize} keep: the sum`)
    is(exports.heldNow(), want.heldNow(), `O${optimize} keep: the module's binding holds the string`)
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
    // (a helper the parameter is handed to takes it as an array of anything: so does the export,
    // whatever arithmetic of its own it has)
    check('peakOf strings', 'peakOf', () => [['pear', 'apple', 'quince', 'fig'], 4])
    check('both of numbers in strings', 'both', () => [['10', '9', '8'], 3])
    for (const X of kinds) check(`both(${X.name})`, 'both', () => [fill(X, 7, i => wave(i) * 30), 7])
    // a slot the body stores into and reads back beside an open one: each pairing has a body
    // (a Float32Array in place with a plain array at the open slot ran its own variant before
    // the open slot had any, and still does)
    for (const A of [Float64Array, Float32Array, Array]) for (const B of kinds)
      check(`mixr(${A.name}, ${B.name})`, 'mixr', () => [fill(A, 6, i => wave(i) * 3), fill(B, 3, i => i + 7), 6])
    check('mixr(Float32Array, strings)', 'mixr', () => [fill(Float32Array, 6, i => wave(i) * 3), ['first', 'second'], 6])
    check('copy of strings', 'copy', () => [['a', 'b', 'c'], [1, 2, 3], 3], false)
    check('first of strings', 'first', () => [['7', '8'], 2])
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
  for (const name of ['peak', 'copy', 'first', 'third']) {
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
  // the body that runs, by the runtime's own count of an element read that asks the array its kind
  // (helperCounters): a typed array of a variant's kind runs the variant; any other the function as written
  const counted = jz(open, { helperCounters: true }), asks = counted.instance.exports.__hc_typed_idx_tagged
  const asked = (call) => { const before = asks.value; call(); return Number(asks.value - before) }
  is(asked(() => counted.exports.peak(Float64Array.of(1, 9, 3, 4), 4)), 0, 'peak(Float64Array): its variant')
  is(asked(() => counted.exports.peak(Float32Array.of(1, 9, 3, 4), 4)), 0, 'peak(Float32Array): its variant')
  ok(asked(() => counted.exports.peak(Int16Array.of(1, 9, 3, 4), 4)) > 0, 'peak(Int16Array): the function as written')
  is(asked(() => counted.exports.gainr(Float64Array.of(1, 9, 3, 4), new Float64Array(4), 4, 2)), 0, 'gainr(Float64Array, Float64Array): its variant')
  ok(asked(() => counted.exports.gainr(Float64Array.of(1, 9, 3, 4), new Int16Array(4), 4, 2)) > 0, 'gainr(Float64Array, Int16Array): the function as written')
  // the size tier keeps the one body
  ok(!WebAssembly.Module.exports(new WebAssembly.Module(compile(open, { optimize: 'size' }))).some(e => e.name.startsWith('__jz_peak:')), 'no variant of an open slot at the size tier')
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
  if (onWasi()) return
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
  for (const name of ['lowpass', 'accum', 'largest', 'reverse', 'copy']) ok(of[name]?.v?.length >= 2, `${name}: a body for Float64Array and one for Float32Array`)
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
