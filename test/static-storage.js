// Static typed storage: a constant-length typed array constructed once at module
// scope lives in the data segment. No allocator, no start-time construction; the
// base is an immutable global the static-prefix strip rebases; `.length` and
// `.byteLength` fold to constants. The retired compact prototype's typed row (287 bytes)
// was this placement; production carried ~330 bytes of allocator around the same
// loops.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { instantiate } from '../interop.js'
import { onKernel, levels } from './_matrix.js'
import parse from 'watr/parse'
import { walkAst } from '../src/ast.js'
import { jz, compile, oracle } from './util.js'

const DSP = `const a = new Float64Array(64); const b = new Float64Array(64)
export let f = (x) => {
  for (let i = 0; i < a.length; i++) a[i] = x + i
  for (let j = 0; j < b.length; j++) b[j] = a[j] * 2 + 1
  let sum = 0
  for (let k = 0; k < b.length; k++) sum += b[k]
  return sum
}`

test('static storage: module-scope constant-length typed arrays need no allocator', () => {
  const wat = compile(DSP, { optimize: 'size', alloc: false, wat: true })
  ok(!/\$__alloc/.test(wat), 'no allocator')
  ok(!/global \$__heap\b/.test(wat), 'no heap global')
  ok(!/__alloc_hdr/.test(wat), 'no header construction at start')
  const bytes = compile(DSP, { optimize: 'size', alloc: false })
  ok(bytes.length <= 300, `typed row is ${bytes.length} bytes; the prototype's was 287`)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { exports } = instantiate(compile(DSP, { optimize }))
    is(exports.f(3), 4480, `optimize ${optimize}`)
    is(exports.f(0), 4096)
  }
})

test('static storage: bases stay 16-byte aligned through the prefix strip', () => {
  const wat = compile(DSP, { optimize: 'size', wat: true })
  ok(!/\$__start/.test(wat), 'no start function: the bindings are constants')
  ok(!/global\.get/.test(wat), 'no global reads: static bases are immediates')
  const offsets = []
  walkAst(parse(wat), { enter: n => {
    if (n[0] !== 'f64.load' && n[0] !== 'f64.store') return
    const memarg = n.find(x => typeof x === 'string' && x.startsWith('offset='))
    if (memarg) { offsets.push(Number(memarg.slice(7))); return }
    // Wrapping address arithmetic stays explicit without an independent range proof.
    const addr = n[n.length - (n[0] === 'f64.store' ? 2 : 1)]
    const base = addr?.[0] === 'i32.add' && addr.slice(1).find(x => x[0] === 'i32.const')
    if (base) offsets.push(Number(base[1]))
  } })
  ok(offsets.length >= 4, `static bases: ${offsets.join(' ')}`)
  for (const off of offsets) is(off % 16, 0, `base ${off}`)
})

test('static storage: every element kind, with length and byteLength folded', () => {
  const src = `const i8 = new Int8Array(3); const u8 = new Uint8Array(5); const c8 = new Uint8ClampedArray(2)
    const i16 = new Int16Array(4); const u16 = new Uint16Array(4)
    const i32 = new Int32Array(8); const u32 = new Uint32Array(2)
    const f32 = new Float32Array(6); const f64 = new Float64Array(7)
    export let put = (i, v) => { i8[i] = v; u8[i] = v; c8[i & 1] = v; i16[i] = v; u16[i] = v; i32[i] = v; u32[i] = v; f32[i] = v; f64[i] = v }
    export let get = (i) => i8[i] + u8[i] + c8[i & 1] + i16[i] + u16[i] + i32[i] + u32[i] + f32[i] + f64[i]
    export let bytes = () => i8.byteLength + u8.byteLength + c8.byteLength + i16.byteLength + u16.byteLength + i32.byteLength + u32.byteLength + f32.byteLength + f64.byteLength
    export let lens = () => i8.length + u8.length + c8.length + i16.length + u16.length + i32.length + u32.length + f32.length + f64.length`
  const wat = compile(src, { optimize: 'size', wat: true })
  ok(!/\$__alloc/.test(wat), 'no allocator')
  ok(!/\$__len\b/.test(wat), 'no runtime length read')
  const { exports } = instantiate(compile(src))
  exports.put(1, 300)
  is(exports.get(1), 44 + 44 + 255 + 300 + 300 + 300 + 300 + 300 + 300)
  is(exports.bytes(), 3 + 5 + 2 + 8 + 8 + 32 + 8 + 24 + 56)
  is(exports.lens(), 3 + 5 + 2 + 4 + 4 + 8 + 2 + 6 + 7)
})

test('static storage: a module-level loop constructs distinct arrays', () => {
  const { exports } = jz(`const bufs = []
    for (let i = 0; i < 3; i++) bufs.push(new Float64Array(4))
    let k = 0
    const more = []
    while (k < 2) { more.push(new Int32Array(2)); k++ }
    export let f = () => { bufs[0][0] = 9; more[0][1] = 5; return bufs[1][0] * 10 + more[1][1] }`)
  is(exports.f(), 0)
})

test('static storage: a literal a module-level loop or callback runs is a fresh array each round', () => {
  // A literal runs once a round in an inlined callback as in a loop: one data segment for
  // every round made every element one array (Array.from of tables, a map of rows).
  const src = `const t = Array.from({ length: 2 }, () => new Float32Array(4))
    const u = [1, 2].map(() => [0])
    const v = []; for (const x of [1, 2]) v.push([0, 1])
    const w = []; [1, 2].forEach(() => w.push([0]))
    const r = Array.from({ length: 2 }, () => { const a = [0]; return a })
    export let f = () => {
      t[0][0] = 1; u[0][0] = 2; v[0][0] = 3; w[0][0] = 4; r[0][0] = 5
      let same = 0
      if (t[0] === t[1]) same += 1; if (u[0] === u[1]) same += 2; if (v[0] === v[1]) same += 4
      if (w[0] === w[1]) same += 8; if (r[0] === r[1]) same += 16
      return same * 100000 + t[1][0] + u[1][0] * 10 + v[1][0] * 100 + w[1][0] * 1000 + r[1][0] * 10000
    }`
  const want = new Function(src.replace(/export /g, '') + '; return f')()()
  is(want, 0)
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) is(jz(src, { optimize }).exports.f(), want, `optimize ${optimize}`)
})

test('static storage: a record literal a function, a loop or a callback runs again is a new record each time', () => {
  // One data segment for every evaluation made each evaluation the same record: equal to the last,
  // one key of a Set or a Map, found by includes. Reference: ECMA-262, Object Initializer,
  // Runtime Semantics: Evaluation (OrdinaryObjectCreate at each evaluation), and IsStrictlyEqual
  // (two objects are equal where they are the same object); every answer is Node's.
  const src = `const mk = () => ({ a: 0, b: 1 })
    const mkn = () => ({ p: { q: 1, r: 2 }, s: 3 })
    const mks = () => ({ s: 'x', t: 'y' })
    export const same = () => mk() === mk()
    export const differ = () => mk() !== mk()
    export const loose = () => mk() == mk()
    export const isSame = () => Object.is(mk(), mk())
    export const inSet = (n) => { const s = new Set(); for (let i = 0; i < n; i++) s.add(mk()); return s.size }
    export const inMap = (n) => { const m = new Map(); for (let i = 0; i < n; i++) m.set({ a: 0, b: 1 }, i); return m.size }
    export const found = () => { const a = [mk(), mk()]; return a.indexOf(a[1]) + (a.includes(mk()) ? 10 : 0) }
    export const nested = () => { const a = mkn(), b = mkn(); return (a === b ? 1 : 0) + (a.p === b.p ? 2 : 0) }
    export const strs = () => mks() === mks()
    export const inLoop = (n) => { const out = []; for (let i = 0; i < n; i++) out.push({ a: 0, b: 1 }); return (out[0] === out[1] ? 1 : 0) + (out[1] === out[2] ? 2 : 0) }
    export const viaMap = () => { const out = [1, 2, 3].map(() => ({ a: 0, b: 1 })); return out[0] === out[2] }
    export const self = () => { const a = mk(); return a === a }
    export const reads = () => { const a = mk(), b = mk(); return a.a + b.b + mkn().p.r + mkn().s }
    const top = [0, 1, 2].map(() => ({ a: 0, b: 1 }))
    export const topSame = () => top[0] === top[1]
    const once = { a: 0, b: 1 }
    export const onceSame = () => once === once
    const lp = []
    for (let i = 0; i < 3; i++) lp.push({ a: 0, b: 1 })
    export const lpSame = () => (lp[0] === lp[1] ? 1 : 0) + (lp[1] === lp[2] ? 2 : 0)`
  const want = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](3), want[name](3), `${name} at ${optimize}`)
  }
})

test('static storage: a rewritten typed global drops its declaration facts', () => {
  const { exports } = jz(`let cur = new Float64Array(4)
    export let grow = () => { cur = new Float64Array(8); return cur.length }
    export let len = () => cur.length
    export let bytes = () => cur.byteLength`)
  is(exports.len(), 4)
  is(exports.bytes(), 32)
  is(exports.grow(), 8)
  is(exports.len(), 8)
  is(exports.bytes(), 64)
  const kind = jz(`let cur = new Float64Array(2)
    cur[0] = 1.5
    export let swap = () => { cur = new Int32Array(2); cur[0] = 7 }
    export let read = () => cur[0]`).exports
  is(kind.read(), 1.5)
  kind.swap()
  is(kind.read(), 7)
})

// A function's writes to a typed global are no length fact for that function:
// the read before them (`cur.length`, a cache's growth test) and the reads
// elsewhere see the header.
test('static storage: a typed global rewritten inside a function keeps no per-function length', () => {
  const src = `const T = { syms: ['', 'a', 'b'] }
    let cur = new Int8Array(0), built = null
    let grows = 0
    const fit = (n) => {
      if (built !== T.syms) { cur = new Int8Array(0); built = T.syms }
      if (n >= cur.length) { grows++; const g = new Int8Array(Math.max(n + 1, 8) * 2).fill(-1); g.set(cur); cur = g }
      return cur[n]
    }
    export let get = (n) => fit(n)
    export let len = () => cur.length
    export let count = () => grows`
  for (const optimize of levels(0, 1, 2)) {
    const { exports } = jz(src, { optimize })
    is(exports.len(), 0)
    is(exports.get(3), -1); is(exports.get(3), -1); is(exports.get(5), -1)
    is(exports.count(), 1, `one growth at O${optimize}`)
    is(exports.len(), 16)
    is(exports.get(20), -1); is(exports.count(), 2); is(exports.len(), 42)
  }
})

test('static storage: an export parameter stored into or indexing a typed array stays numeric', () => {
  if (onKernel()) return
  const src = `const buf = new Int32Array(8)
    export let put = (i, v) => { buf[i] = v }
    export let get = (i) => buf[i]`
  const bytes = compile(src, { optimize: 'size' })
  ok(bytes.length < 400, `${bytes.length} bytes: no ToNumber runtime for a typed store or index`)
  const { exports } = instantiate(bytes)
  exports.put(3, 300)
  is(exports.get(3), 300)
  exports.put('2', '7')
  is(exports.get(2), 7)
})

test('static storage: larger than the cap or dynamic in length still allocates', () => {
  const big = compile(`const t = new Float64Array(65536); export let f = (i) => { t[i] = i; return t[i] }`, { optimize: 'size', wat: true })
  ok(/\$__alloc/.test(big), 'over the 64 KiB cap: heap')
  const dyn = compile(`let n = 4; export let mk = () => new Float64Array(n).length`, { optimize: 'size', wat: true })
  ok(/\$__alloc/.test(dyn), 'runtime length: heap')
  const { exports } = instantiate(compile(`const t = new Float64Array(65536); export let f = (i) => { t[i] = i; return t[i] }`))
  is(exports.f(65535), 65535)
})

test('static storage: byte counts cannot wrap into the static-placement cap', () => {
  // These counts shift to a negative size, zero, or eight bytes in i32
  // arithmetic. All exceed JZ's allocation ceiling and must reach its runtime
  // size guard, without requesting a huge backing store during the test: the
  // RangeError of a length no memory holds (module/typedarray.js TYPED_LENGTH),
  // which the host reads off the failed initialization.
  for (const length of [268435456, 536870912, 536870913]) for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = compile(`const a=new Float64Array(${length}); export function read(i){return a[i]}`, { optimize })
    let err = null
    try { instantiate(wasm) } catch (e) { err = e }
    ok(err instanceof RangeError && /Invalid typed array length/.test(err.message), `${optimize}: reject ${length} elements during initialization (${err})`)
  }
})
