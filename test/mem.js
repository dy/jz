// jz.memory API tests: JS↔WASM interop constructors, read, write
import test from 'tst'
import { is, ok, almost, throws } from 'tst/assert.js'
import { i64ToF64, instantiate, codecOf } from '../interop.js'
import { onWasi, onKernel, adaptI64, levels, belowOpt, ownedLevels } from './_matrix.js'
import { oracle, agree, funcWat, jz, compile } from './util.js'
import { bounded } from './_bounded.js'
import { readFileSync } from 'node:fs'

// interop's instantiate (not raw WebAssembly.instantiate): a module whose
// unproven-receiver reads pull the env external machinery declares imports —
// interop supplies them; the tests still consume the RAW instance exports
// (i64 BigInt carriers), not the wrapped ones.
async function run(code, opts) {
  const r = instantiate(compile(code, opts))
  return { module: r.module, memory: r.memory, instance: { exports: adaptI64(r.module, r.instance.exports) } }
}

test('mem.read: regular number passthrough', async () => {
  const r = await run('export let f = () => [1]')
  const m = r.memory
  is(m.read(42), 42)
  is(m.read(0), 0)
  is(m.read(-1.5), -1.5)
  is(m.read(Infinity), Infinity)
})

test('mem.read: NaN passthrough (falls through type dispatch, returns NaN)', async () => {
  const r = await run('export let f = () => [0]')
  const m = r.memory
  ok(isNaN(m.read(NaN)))
})

test('mem.Array: write + read roundtrip', async () => {
  const r = await run(`
    export let get = (a, i) => a[i]
    export let len = (a) => a.length
  `)
  const m = r.memory
  const ptr = m.Array([10, 20, 30])
  ok(typeof ptr === 'bigint')  // box is the i64 carrier (BigInt), not an f64 NaN-box
  is(r.instance.exports.get(ptr, 0), 10)
  is(r.instance.exports.get(ptr, 1), 20)
  is(r.instance.exports.get(ptr, 2), 30)
  is(r.instance.exports.len(ptr), 3)
})

test('mem.read: WASM array → JS array', async () => {
  const r = await run(`export let make = () => { let a = [1, 2, 3]; return a }`)
  const m = r.memory
  const ptr = r.instance.exports.make()
  const arr = m.read(ptr)
  ok(Array.isArray(arr))
  is(arr.length, 3)
  is(arr[0], 1); is(arr[1], 2); is(arr[2], 3)
})

test('mem.write: update array in place', async () => {
  const r = await run(`
    export let make = () => { let a = [0, 0, 0]; return a }
    export let get = (a, i) => a[i]
  `)
  const m = r.memory
  const ptr = r.instance.exports.make()
  m.write(ptr, [7, 8, 9])
  is(r.instance.exports.get(ptr, 0), 7)
  is(r.instance.exports.get(ptr, 1), 8)
  is(r.instance.exports.get(ptr, 2), 9)
})

test('mem.write: capacity overflow throws', async () => {
  const r = await run(`export let get = (a, i) => a[i]`)
  const m = r.memory
  const ptr = m.Array([1, 2])  // cap=2, allocated by JS side (hdr(n,n,...))
  let threw = false
  try { m.write(ptr, [1, 2, 3, 4]) } catch (e) { threw = true }
  ok(threw)
})

test('mem.write: a typed array takes its own element kind', () => {
  const m = jz.memory()
  const f64 = m.Float64Array([0, 0])
  m.write(f64, [1.5, -2.25])
  is([...m.read(f64)], [1.5, -2.25])
  if (!globalThis.Float16Array || !DataView.prototype.setFloat16) return
  const f16 = m.Float16Array([0, 0])
  m.write(f16, [1.5, -2.25])
  is([...m.read(f16)], [1.5, -2.25], 'f16 elements, not their integer parts')
})

test('mem.String: SSO roundtrip', async () => {
  const r = await run(`export let len = (s) => s.length`)
  const m = r.memory
  const ptr = m.String('hi')
  ok(typeof ptr === 'bigint')  // box is the i64 carrier (BigInt), not an f64 NaN-box
  is(r.instance.exports.len(ptr), 2)
})

test('mem.String: heap roundtrip', async () => {
  const r = await run(`export let len = (s) => s.length`)
  const m = r.memory
  const ptr = m.String('hello world')
  ok(typeof ptr === 'bigint')  // box is the i64 carrier (BigInt), not an f64 NaN-box
  is(r.instance.exports.len(ptr), 11)
})

test('mem.read: WASM SSO string → JS string', async () => {
  const r = await run(`export let make = () => { let s = "hi"; return s }`)
  const m = jz.memory()   // the module has no memory: a short string lives in its box, which any memory reads
  const ptr = r.instance.exports.make()
  is(m.read(ptr), 'hi')
})

test('mem.read: WASM heap string → JS string', async () => {
  const r = await run(`export let make = () => { let s = "hello world"; return s }`)
  const m = r.memory
  const ptr = r.instance.exports.make()
  is(m.read(ptr), 'hello world')
})

test('mem.String: SSO boundary (4 chars)', async () => {
  const r = await run(`export let len = (s) => s.length`)
  const m = r.memory
  is(r.instance.exports.len(m.String('abcd')), 4)  // exactly 4 = SSO
  is(r.instance.exports.len(m.String('abcde')), 5) // 5 = heap
})

// Object: JS → WASM → JS roundtrip

test('mem.Object: auto schema lookup', async () => {
  const r = await run(`
    export let getX = (o) => o.x
    export let getY = (o) => o.y
    export let make = (a, b) => { let o = {x: a, y: b}; return o }
  `)
  const m = r.memory
  const ptr = m.Object({ x: 3, y: 4 })
  ok(typeof ptr === 'bigint')  // box is the i64 carrier (BigInt), not an f64 NaN-box
  is(r.instance.exports.getX(ptr), 3)
  is(r.instance.exports.getY(ptr), 4)
})

test('mem.Object: key order independence', async () => {
  const r = await run(`
    export let getX = (o) => o.x
    export let getY = (o) => o.y
    export let make = (a, b) => { let o = {x: a, y: b}; return o }
  `)
  const m = r.memory
  // Keys in reverse order — should still find schema
  const ptr = m.Object({ y: 10, x: 20 })
  is(r.instance.exports.getX(ptr), 20)
  is(r.instance.exports.getY(ptr), 10)
})

test('mem.Object: ambiguous schemas throws', async () => {
  if (onKernel()) return  // kernel: host {memory: pages} option doesn't reach the single-source self-compile
  // { memory: 1 } forces owned memory: the two object literals fold to scalars (their
  // only reads are `a.x`/`b.y`), so nothing lands on the heap and the module is otherwise
  // memoryless — but this test marshals host objects in via the registered schemas, which
  // needs a memory to allocate into.
  const r = await run(`export let f = () => {
    let a = {x: 1, y: 2}
    let b = {y: 3, x: 4}
    return a.x + b.y
  }`, { memory: 1 })
  const m = r.memory
  // Exact order match works
  is(r.instance.exports.f(), 4)  // a.x=1 + b.y=3
  const ptrA = m.Object({ x: 10, y: 20 })
  is(m.read(ptrA).x, 10)
  // Unknown key set (neither schema matches) — marshals as a first-class HASH
  // (identity-preserving dyn object) instead of throwing / External reflection.
  const h = m.Object({ a: 1, b: 2 })
  is(m.read(h), { a: 1, b: 2 }, 'unknown schema marshals as hash, round-trips')
})

test('mem.Object: unknown schema marshals as first-class hash', async () => {
  // Schema-less plain objects become real jz HASHes: wasm-side dyn reads, NEW-prop
  // writes, and nested-container mutation all keep identity. (The old External
  // fallback decode/re-marshaled per access, so `params.P[i][i] = v` landed on a
  // marshaling copy and vanished — the digital-filter rls.js covariance repro.)
  const r = jz(`export default function f (params) {
    let N = params.order
    params.P = new Array(N)
    for (let i = 0; i < N; i++) {
      params.P[i] = new Float64Array(N)
      params.P[i][i] = params.delta
    }
    let P = params.P
    let sum = 0
    for (let i = 0; i < N; i++) sum += P[i][i]
    return sum
  }`)
  is(Number(r.exports.default(r.memory.Object({ order: 4, delta: 100 }))), 400, 'nested rows on a marshaled params bag')
  const h = r.memory.Object({ z: 1, w: 2 })
  is(r.memory.read(h), { z: 1, w: 2 }, 'round-trips through mem.read')
})

// mem.Object's inline marshal loop, and mem.write's array/object in-place
// update branches, used to hand-roll their own null/string/array dispatch
// and fall through to bare `bits(v)` for everything else — a plain
// (non-isBox) BigInt value silently stored raw, unmarked i64 bits instead
// of going through mem.wrapVal's typed post-C4b throw (interop.js, the
// `isBox(v)` check). mem.Array/mem.Hash already routed every element/value
// through mem.wrapVal; mem.Object/mem.write now do too — one dispatch,
// same C4b doctrine everywhere a host value crosses into jz memory.

test('mem.Object: plain BigInt property value throws (post-C4b doctrine, mirrors mem.wrapVal)', async () => {
  const r = await run(`
    export let getX = (o) => o.x
    export let make = (a, b) => { let o = {x: a, y: b}; return o }
  `)
  const m = r.memory
  let threw = null
  try { m.Object({ x: 5n, y: 1 }) } catch (e) { threw = e }
  ok(threw, 'plain BigInt property value throws')
  ok(threw && /no BigInt evidence/.test(threw.message) && /mem\.BigInt/.test(threw.message),
    'message names mem.BigInt as the fix')
})

test('mem.Object: boxed BigInt (mem.BigInt) property value round-trips', async () => {
  const r = await run(`
    export let getX = (o) => o.x
    export let make = (a, b) => { let o = {x: a, y: b}; return o }
  `)
  const m = r.memory
  const ptr = m.Object({ x: m.BigInt(5n), y: 1 })
  is(m.read(ptr).x, 5n, 'isBox BigInt property value round-trips through mem.read')
})

test('mem.write: plain BigInt array element throws (same class as mem.Object)', async () => {
  const r = await run(`export let make = () => { let a = [0, 0]; return a }`)
  const m = r.memory
  const ptr = r.instance.exports.make()
  let threw = null
  try { m.write(ptr, [1, 2n]) } catch (e) { threw = e }
  ok(threw, 'plain BigInt array element throws')
  ok(threw && /no BigInt evidence/.test(threw.message) && /mem\.BigInt/.test(threw.message),
    'message names mem.BigInt as the fix')
})

test('mem.write: plain BigInt object property throws (same class as mem.Object)', async () => {
  const r = await run(`export let make = (a, b) => { let o = {x: a, y: b}; return o }`)
  const m = r.memory
  const ptr = r.instance.exports.make(1, 2)
  let threw = null
  try { m.write(ptr, { x: 9n }) } catch (e) { threw = e }
  ok(threw, 'plain BigInt object property value throws')
  ok(threw && /no BigInt evidence/.test(threw.message) && /mem\.BigInt/.test(threw.message),
    'message names mem.BigInt as the fix')
})

test('mem.write: boxed BigInt (mem.BigInt) array element round-trips', async () => {
  const r = await run(`export let make = () => { let a = [0, 0]; return a }`)
  const m = r.memory
  const ptr = r.instance.exports.make()
  m.write(ptr, [1, m.BigInt(5n)])
  is(m.read(ptr)[1], 5n, 'isBox BigInt element round-trips through mem.read')
})

test('mem.write: boxed BigInt (mem.BigInt) object property round-trips', async () => {
  const r = await run(`export let make = (a, b) => { let o = {x: a, y: b}; return o }`)
  const m = r.memory
  const ptr = r.instance.exports.make(1, 2)
  m.write(ptr, { x: m.BigInt(9n) })
  is(m.read(ptr).x, 9n, 'isBox BigInt property round-trips through mem.read')
})

// Null through mem bridge

test('mem.Array: null elements preserved', async () => {
  const r = await run('export let f = (a) => a[0]')
  const m = r.memory
  const ptr = m.Array([null, 1, 2])
  // the null element crosses as the null box, not 0
  const result = r.instance.exports.f(ptr)
  is(m.read(result), null, 'null element reads back null')
})

// Shared memory: no data collision

test('shared memory: no static string collision', async () => {
  if (onKernel()) return  // kernel: host shared {memory} option doesn't reach the single-source self-compile
  const memory = new WebAssembly.Memory({ initial: 1 })
  const a = jz('export let f = () => "hello"', { memory })
  // The raw instance export returns the i64 box, the pointer memory.read takes
  // (a.exports.f() would decode to "hello").
  const aPtr = a.instance.exports.f()
  const aVal = a.memory.read(aPtr)
  is(aVal, 'hello')

  // Instantiate B on same memory — should not corrupt A's string
  const b = jz('export let f = () => "world"', { memory })
  // Re-read A's pointer — should still be "hello"
  is(a.memory.read(aPtr), 'hello')
})

test('shared decimal powers: parser and formatter instances keep separate table bases', () => {
  if (onKernel()) return  // shared host memory wiring is outside the single-source kernel API
  const memory = new WebAssembly.Memory({ initial: 1 })
  const a = jz('let text="5e-324"; let boot=Number(text); export const initial=()=>boot; export const num=s=>Number(s)', { memory })
  is(a.exports.initial(), 5e-324, 'decimal conversion during module initialization')
  is(a.exports.num('1e200'), 1e200, 'parser before another instance initializes')
  const b = jz('export const text=n=>String(n)', { memory })
  for (const input of ['5e-324', '2.2250738585072014e-308', '3e23', '1.7976931348623157e308']) {
    is(b.exports.text(Number(input)), String(Number(input)), 'formatter after shared-memory initialization')
    is(a.exports.num(input), Number(input), 'parser table survives formatter initialization and calls')
  }
  const own = jz('export const num=s=>Number(s); export const text=n=>String(n)')
  for (let i = 0; i < 3; i++) {
    is(own.exports.num('5e-324'), 5e-324, 'subnormal parsing after clear')
    is(own.exports.text(1e200), '1e+200', 'formatting after clear')
    own.instance.exports.__jz_clear()
  }
})

test('mem.read: WASM object → JS object', async () => {
  const r = await run(`export let make = (a, b) => { let o = {x: a, y: b}; return o }`)
  const m = r.memory
  const ptr = r.instance.exports.make(7, 11)
  const obj = m.read(ptr)
  ok(typeof obj === 'object')
  is(obj.x, 7)
  is(obj.y, 11)
})

test('mem.write: partial object update', async () => {
  const r = await run(`
    export let make = (a, b) => { let o = {x: a, y: b}; return o }
    export let getX = (o) => o.x
    export let getY = (o) => o.y
  `)
  const m = r.memory
  const ptr = r.instance.exports.make(1, 2)
  m.write(ptr, { x: 99 })  // partial update — y unchanged
  is(r.instance.exports.getX(ptr), 99)
  is(r.instance.exports.getY(ptr), 2)
})

// TypedArray: JS → WASM → JS roundtrip

test('mem.Float64Array: write + read roundtrip', async () => {
  const r = await run(`
    export let get = (a, i) => a[i]
    export let len = (a) => a.length
  `)
  const m = r.memory
  const ptr = m.Float64Array([1.1, 2.2, 3.3])
  ok(typeof ptr === 'bigint')  // box is the i64 carrier (BigInt), not an f64 NaN-box
  almost(r.instance.exports.get(ptr, 0), 1.1)
  almost(r.instance.exports.get(ptr, 1), 2.2)
  is(r.instance.exports.len(ptr), 3)
})

test('mem.Float64Array: write roundtrip', async () => {
  const r = await run(`
    export let make = (n) => { let a = new Float64Array(n); return a }
    export let get = (a, i) => a[i]
  `)
  const m = r.memory
  const ptr = r.instance.exports.make(3)
  m.write(ptr, [10, 20, 30])
  almost(r.instance.exports.get(ptr, 0), 10)
  almost(r.instance.exports.get(ptr, 2), 30)
})

test('mem.read: WASM TypedArray → JS typed array', async () => {
  const r = await run(`export let make = () => { let a = new Float64Array(3); a[0]=1; a[1]=2; a[2]=3; return a }`)
  const m = r.memory
  const ptr = r.instance.exports.make()
  const arr = m.read(ptr)
  ok(arr instanceof Float64Array, 'returns Float64Array')
  is(arr.length, 3)
  almost(arr[0], 1); almost(arr[1], 2); almost(arr[2], 3)
})

// write: unsupported types throw

test('mem.write: string pointer throws', async () => {
  const r = await run(`export let make = () => { let s = "hello world"; return s }`)
  const m = r.memory
  const ptr = r.instance.exports.make()
  let threw = false
  try { m.write(ptr, 'new value') } catch (e) { threw = true }
  ok(threw)
})

// jz.memory() API

// The memory's own enumerable surface is index.d.ts JzMemory, member for member:
// the codec behind it (schemas, allocator, host references) stays in the runtime.
test('jz.memory(): its keys are the JzMemory members of index.d.ts', () => {
  const decl = readFileSync(new URL('../index.d.ts', import.meta.url), 'utf8')
  const body = decl.slice(decl.indexOf('export interface JzMemory'), decl.indexOf('\n}', decl.indexOf('export interface JzMemory')))
  const members = [...body.matchAll(/^  (?:readonly )?([A-Za-z0-9]+)[(:]/gm)].map(m => m[1]).sort()
  ok(members.length > 10, 'read the declaration')
  const memory = jz.memory()
  ok(memory instanceof WebAssembly.Memory, 'instanceof WebAssembly.Memory')
  is(Object.keys(memory).sort(), members, 'a made memory')
  const r = jz('export let s = (x) => "ab" + x')
  is(Object.keys(r.memory).sort(), members, 'an instance\'s memory')
  ok(Array.isArray(codecOf(memory).schemas), 'the codec holds the tables')
})

test('jz.memory(raw): patches and returns same object', () => {
  const raw = new WebAssembly.Memory({ initial: 1 })
  const enhanced = jz.memory(raw)
  ok(enhanced === raw, 'same object identity')
  ok(typeof enhanced.read === 'function', 'patched with .read()')
})

test('jz.memory(): idempotent — double-call returns same object', () => {
  const memory = jz.memory()
  const again = jz.memory(memory)
  ok(memory === again, 'idempotent')
})

test('jz.memory(): JS-side allocator works before compilation', () => {
  const memory = jz.memory()
  // Can write strings before any WASM module is compiled
  const ptr = memory.String('hello')
  is(memory.read(ptr), 'hello')
})

test('jz.memory(): JS-side Array + read roundtrip', () => {
  const memory = jz.memory()
  const ptr = memory.Array([10, 20, 30])
  const arr = memory.read(ptr)
  is(arr[0], 10); is(arr[1], 20); is(arr[2], 30)
})

test('jz({ memory }): auto-wraps raw WebAssembly.Memory', () => {
  const raw = new WebAssembly.Memory({ initial: 1 })
  const inst = jz('export let f = (n) => [n, n + 1]', { memory: raw })
  ok(typeof raw.read === 'function', 'raw is now enhanced')
  ok(inst.memory === raw, 'inst.memory is the same raw object')
  is(inst.exports.f(1), [1, 2])
  // a module the optimizer leaves without a memory imports none: it links nothing, and says so
  const mem = jz.memory(), none = jz('export let f = () => 42', { memory: mem })
  const links = WebAssembly.Module.imports(none.module).some(i => i.kind === 'memory')
  is(none.memory, links ? mem : null, 'a memory claimed only where the module imports it')
})

test('jz({ memory: pages }): creates owned memory with initial page count', () => {
  if (onKernel()) return  // kernel: host {memory: pages} option doesn't reach the single-source self-compile
  const inst = jz('export let f = () => [1, 2]', { memory: 2 })
  ok(inst.memory instanceof WebAssembly.Memory, 'has memory')
  is(inst.memory.buffer.byteLength, 2 * 65536)
  ok(!WebAssembly.Module.imports(inst.module).some(i => i.module === 'env' && i.name === 'memory'), 'does not import memory')
  is(inst.memory.read(inst.instance.exports.f())[0], 1)
})

test('compile({ memory: pages }): emits owned memory with initial page count', () => {
  if (onKernel()) return  // kernel: host {memory: pages} option doesn't reach the single-source self-compile
  const wasm = compile('export let f = () => [1, 2]', { memory: 3 })
  const mod = new WebAssembly.Module(wasm)
  ok(!WebAssembly.Module.imports(mod).some(i => i.module === 'env' && i.name === 'memory'), 'does not import memory')
  const inst = new WebAssembly.Instance(mod)
  is(inst.exports.memory.buffer.byteLength, 3 * 65536)
})

test('allocator: page boundaries, exact-growth fallback, and unsigned overflow', () => {
  if (onKernel()) return // memory limits are host compile options
  // the growth arithmetic alone: a large block's placement gap (allocation.js) off
  const { instance } = instantiate(compile('export let f=n=>new Uint8Array(n)', { memory: 1, maxMemory: 3, optimize: { placeLargeBlocks: false } }))
  const { __jz_alloc: _alloc, __jz_heap: __heap, memory } = instance.exports
  const start = __heap.value
  is(_alloc(0), start)
  is(__heap.value, start, 'zero work leaves the heap unchanged')
  _alloc(65536 - start - 8)
  is(memory.buffer.byteLength, 65536)
  _alloc(8)
  is(memory.buffer.byteLength, 65536, 'allocation ending at a page boundary needs no growth')
  _alloc(8)
  is(memory.buffer.byteLength, 2 * 65536)
  _alloc(65536)
  is(memory.buffer.byteLength, 3 * 65536, 'geometric growth retries the exact delta at the declared maximum')
  const saved = __heap.value
  throws(() => _alloc(65536), WebAssembly.RuntimeError)
  is(__heap.value, saved, 'failed growth preserves the bump pointer')
  __heap.value = -8 // 0xfffffff8: test byte-address overflow without reserving 4 GiB
  throws(() => _alloc(8), WebAssembly.RuntimeError)
  is(__heap.value, -8)
  __heap.value = saved
  is(_alloc(0), saved, 'allocator remains usable after failure')
  // a large block's placement gap wrapping past 4 GiB traps too, the heap unmoved
  const placed = instantiate(compile('export let f=n=>new Uint8Array(n)', { memory: 1, maxMemory: 3 })).instance.exports
  placed.__jz_heap.value = -16
  throws(() => placed.__jz_alloc(4096), WebAssembly.RuntimeError)
  is(placed.__jz_heap.value, -16)
})

test('allocator: geometric growth changes at the documented page thresholds', () => {
  if (onKernel()) return
  const src = 'export let f=n=>new Uint8Array(n)'
  for (const pages of [2047, 2048, 4095, 4096]) {
    const { instance } = instantiate(compile(src, { memory: pages, maxMemory: 8192 }))
    const { __jz_alloc: _alloc, __jz_heap: __heap, memory } = instance.exports
    // Reserve address space only: no large array is filled or read.
    __heap.value = pages * 65536 - 8
    _alloc(16)
    const floor = pages < 2048 ? pages : pages < 4096 ? pages >>> 1 : pages >>> 4
    is(memory.buffer.byteLength / 65536, pages + floor)
  }
})

test('shared memory: inst.memory is the same object passed in', () => {
  const memory = jz.memory()
  const a = jz('export let f = (n) => ({ n })', { memory })
  ok(a.memory === memory, 'same object')
})

test('shared memory: a module binds its schemas at the ids it compiled with, or is rejected', () => {
  if (onKernel()) return  // kernel: host shared {memory} option doesn't reach the single-source self-compile
  const memory = jz.memory()
  const a = jz('export let make = () => { let o = {x: 1, y: 2}; return o }', { memory })
  is(codecOf(memory).schemas.length, 1, 'one schema after the first compile')
  // another program's shape would bind as schema 1 while its pointers carry id 0:
  // rejected before the memory's tables change
  throws(() => jz('export let make2 = () => { let p = {name: 0, age: 0}; return p }', { memory }), /schema 0 \{name, age\} of this module binds as schema 1/)
  is(codecOf(memory).schemas.length, 1, 'the rejected module left no schema behind')
  // the same program again shares the memory: its schema is the memory's schema 0
  const b = jz('export let make = () => { let o = {x: 1, y: 2}; return o }', { memory })
  is(codecOf(memory).schemas.length, 1, 'one schema after the same program again')
  for (const m of [a, b]) { const obj = memory.read(m.exports.make()); is(obj.x, 1); is(obj.y, 2) }
})

test('shared memory: cross-instance object passing', () => {
  if (onWasi() || onKernel()) return  // wasi/kernel: shared-memory host orchestration not on the single-source self-compile
  const memory = jz.memory()
  const a = jz('export let make = () => { let o = {x: 10, y: 20}; return o }', { memory })
  const b = jz('export let read = (o) => o.x + o.y', { memory })
  is(b.exports.read(a.exports.make()), 30)
})

test('shared memory: duplicate schemas not re-added', () => {
  const memory = jz.memory()
  jz('export let f = () => { let o = {a: 1, b: 2}; return o }', { memory })
  jz('export let g = () => { let o = {a: 3, b: 4}; return o }', { memory })
  is(codecOf(memory).schemas.length, 1, 'same schema not duplicated')
})

test('one-off: inst.memory works without shared memory', () => {
  if (onKernel()) return  // kernel: host {memory: pages} option doesn't reach the single-source self-compile
  // { memory: 1 } requests owned (non-shared) memory. A ≤8-element array return now
  // comes back as a multi-value tuple with no heap at all, so without the explicit
  // request this module would be memoryless — and there'd be no `inst.memory` to test.
  const inst = jz('export let f = () => [1, 2, 3]', { memory: 1 })
  ok(inst.memory instanceof WebAssembly.Memory, 'memory is WebAssembly.Memory')
  const arr = inst.memory.read(inst.instance.exports.f())
  is(arr[0], 1); is(arr[1], 2); is(arr[2], 3)
})

test('memory.reset(): own memory keeps page count flat across allocating calls', () => {
  const { exports, memory, instance } = jz`
    export let f = (n) => { let xs = []; for (let i = 0; i < n; i++) xs.push(i); return xs.length }
  `
  ok(typeof memory.reset === 'function', 'memory.reset is a function')
  ok(typeof instance.exports.__jz_clear === 'function', '_clear export is present')
  const before = memory.buffer.byteLength
  for (let i = 0; i < 500; i++) { exports.f(100); memory.reset() }
  is(memory.buffer.byteLength, before, 'no growth across 500 reset cycles')
})

test('memory.reset(): module-global heap values survive a reset (rewind to post-init mark)', () => {
  // A top-level `let o = {…}` is allocated during module init, ABOVE the static-data
  // end. reset() must rewind to the post-init high-water mark, not the static-data end,
  // or the next allocation overwrites the module global (was: OOB / wrong value).
  const { exports, memory } = jz`
    let o = { a: 11, b: 22, c: 33, d: 44 }
    let ks = ['a', 'b', 'c', 'd']
    export let get = (i) => o[ks[i & 3]]
    export let alloc = (n) => { let t = []; for (let i = 0; i < n; i++) t.push(i * 7); return t.length }
  `
  is(exports.get(0), 11, 'module global readable before reset')
  memory.reset()
  exports.alloc(64)                 // a per-batch allocation after reset
  is(exports.get(0), 11, 'module global intact after reset + realloc')
  is(exports.get(2), 33, 'all module-global slots intact')
})

// A closure the module builds as it starts keeps its captured bindings in
// cells made then, below the post-init mark: module state, as a global is.
test('memory.reset(): a module-level closure\'s captured binding returns to what the module started with', () => {
  const src = `const make = () => { let st = null, list = [0]; return { set: (n) => { st = [n, n + 1]; list.push(n) }, get: () => st === null ? -1 : st[0] + st[1], last: () => list[list.length - 1] + list.length } }
    const api = make()
    export const set = (n) => api.set(n)
    export const get = () => api.get()
    export const last = () => api.last()
    export const churn = (n) => { let s = 0; for (let i = 0; i < n; i++) { const a = [i, i * 2, 'x' + i, { i }]; s += a.length } return s }`
  for (const optimize of levels(0, 1, 2)) {
    const { exports, memory } = jz(src, { optimize })
    is(exports.get(), -1, `O${optimize}: as the module started`)
    exports.set(5)
    is(exports.get(), 11, `O${optimize}: the call's value`)
    for (let i = 0; i < 20; i++) exports.set(i)
    memory.reset()
    is(exports.get(), -1, `O${optimize}: the reset restores the cell`)
    exports.churn(500)
    is(exports.get(), -1, `O${optimize}: and nothing reads the reused memory through it`)
    is(exports.last(), 1, `O${optimize}: the grown array is the one the module started with`)
  }
})

test('memory.reset(): own memory grows without reset', () => {
  // The typed array is returned as a view of the module's memory: the host holds it, so the call keeps it.
  const { exports, memory } = jz`
    export let f = (n) => { let xs = new Float64Array(n); for (let i = 0; i < n; i++) xs[i] = i; return xs }
  `
  const before = memory.buffer.byteLength
  for (let i = 0; i < 500; i++) exports.f(100)
  ok(memory.buffer.byteLength > before, 'grows when reset is omitted')
})

test('memory.reset(): shared memory rewinds heap pointer to 1024', () => {
  if (onKernel()) return  // kernel: host shared {memory} option doesn't reach the single-source self-compile
  const memory = jz.memory()
  // a typed array returned is a view the host holds: the call keeps it
  const { exports } = jz('export let f = (n) => { let xs = new Float64Array(n); for (let i = 0; i < n; i++) xs[i] = i; return xs }', { memory })
  exports.f(100)
  const dv = () => new DataView(memory.buffer)
  ok(dv().getInt32(1020, true) > 1024, 'heap advanced after allocations')
  memory.reset()
  is(dv().getInt32(1020, true), 1024, 'heap rewound to 1024')
})

test('memory.reset(): JS-side fallback works before any module compile', () => {
  const memory = jz.memory()
  ok(typeof memory.reset === 'function', 'JS-side reset wired with no module')
  memory.String('hello world')
  memory.Array([1, 2, 3, 4, 5])
  const dv = () => new DataView(memory.buffer)
  ok(dv().getInt32(1020, true) > 1024, 'heap advanced after JS writes')
  memory.reset()
  is(dv().getInt32(1020, true), 1024, 'JS-side reset rewinds')
})

test('memory.reset(): JS writes valid after reset (WASM reads new pointer)', () => {
  const { exports, memory } = jz`export let len = (s) => s.length`
  is(exports.len(memory.String('hello world')), 11)
  memory.reset()
  is(exports.len(memory.String('hi')), 2, 'fresh allocation works after reset')
})

test('memory.reset(): wires up after compile when memory was JS-only', () => {
  const memory = jz.memory()
  // JS-side reset is present immediately
  ok(typeof memory.reset === 'function')
  const { exports } = jz('export let f = (n) => { let xs = []; for (let i = 0; i < n; i++) xs.push(i); return xs.length }', { memory })
  // After compile, reset stays the JS-side rewind (to the post-init heap mark, so
  // module globals survive) — it does NOT switch to the wasm _clear constant rewind.
  ok(typeof memory.reset === 'function', 'reset still callable after compile')
  exports.f(100)
  memory.reset()
  is(new DataView(memory.buffer).getInt32(1020, true), 1024)
})

test('pure scalar module exposes no memory and no allocator exports', () => {
  const r = jz`export let add = (a, b) => a + b`
  ok(!r.memory, 'no memory on pure scalar module')
  ok(!('__jz_alloc' in r.instance.exports), 'no _alloc export')
  ok(!('__jz_clear' in r.instance.exports), 'no _clear export')
})

test('_clear() rewinds to the post-init heap mark, preserving module-init state', () => {
  // `table` is a heap-allocated typed array filled in __start; `probe` allocates a
  // fresh scratch buffer per call. If _clear rewound below `table` (the old bug — it
  // reset to the static-data end, into the module's own init allocations), the next
  // probe's scratch would overwrite `table` and the sum would be wrong. This is the
  // self-compile arena-reuse corruption reduced to one module.
  const { exports, memory } = jz(`
    let table = new Float64Array(5)
    for (let i = 0; i < 5; i++) table[i] = (i + 1) * 10
    export let probe = (n) => {
      let scratch = new Float64Array(n)
      for (let i = 0; i < n; i++) scratch[i] = i * 1.0
      return table[0] + table[4]
    }`, { optimize: false })
  is(exports.probe(256), 60, 'baseline: 10 + 50')
  memory.reset()
  is(exports.probe(256), 60, 'table survives one _clear')
  memory.reset(); exports.probe(256); memory.reset()
  is(exports.probe(256), 60, 'table survives repeated _clear + alloc cycles')
})

test('_clear() restores runtime-written module globals to their post-init snapshot', () => {
  // The warm-reuse landmine class: a module-level lazy cache holds an ARENA pointer;
  // `__jz_clear` rewinds the arena; the next round's `if (!CACHE)` sees a stale truthy
  // handle and dereferences whatever now lives at that offset (watr's in-kernel NCLS
  // dict, json's __jbuf — every one was this shape). The contract that kills the whole
  // class: _clear restores every runtime-written module global to its post-__start
  // value — warm behaves as fresh, minus the init cost. `churn` reuses the freed arena
  // between rounds so a dangling read is REAL garbage, not accidentally-intact bytes.
  const { exports, memory } = jz(`
    let CACHE = null
    let hits = 0
    const get = () => { if (!CACHE) { CACHE = [7,8,9]; hits = hits + 1 }; return CACHE[1] }
    export let churn = (n) => { let a = [n + 0.5, n * 2, n * 3]; return a[0] }
    export let main = () => get()
    export let hitCount = () => hits`, { optimize: false })
  is(exports.main(), 8, 'round 1 builds the cache')
  is(exports.hitCount(), 1)
  memory.reset()
  exports.churn(999)   // overwrite the arena the stale CACHE pointed into
  is(exports.main(), 8, 'round 2 rebuilds — no dangling read through the stale handle')
  is(exports.hitCount(), 1, 'scalar warm state restores too (fresh-instance semantics: hits back to 0, then 1)')
})

test('_clear() heals ephemeral values written into DURABLE collection slots', () => {
  // The durable-interior sibling of the global sweep above: the dict itself is
  // init-created (const binding — the sweep rightly skips it), but a round-1 memo
  // write stores a round-arena array INTO its durable slot. Without the table's
  // save (__durable_tbl_snap, healed at the reset), round 2's cache hit returns the
  // stale handle and reads churned garbage — the corpus-wide warm trap (a durable
  // literal-text→node dict handing round-1 arrays into round-2's tree).
  const { exports, memory } = jz(`
    const CACHE = new Map()
    let builds = 0
    const memo = (k) => {
      let v = CACHE.get(k)
      if (v === undefined) { v = [k.length, 7]; CACHE.set(k, v); builds = builds + 1 }
      return v[1]
    }
    export let churn = (n) => { let a = [n + 0.5, n * 2, n * 3, n * 4]; return a[0] }
    export let main = () => memo('nan:0x7FF8000200000000')
    export let buildCount = () => builds`, { optimize: false })
  is(exports.main(), 7, 'round 1 builds and caches')
  is(exports.main(), 7, 'same-round cache hit')
  is(exports.buildCount(), 1)
  memory.reset()
  exports.churn(999); exports.churn(123)   // reuse the arena the stale entry pointed into
  is(exports.main(), 7, 'round 2: healed entry reads undefined → memo rebuilds, no stale read')
})

test('fused Map updates clear ephemeral keys and values across reset', () => {
  const src = `
    const cache = new Map([['seed', 'initial long string'], ['value', undefined]])
    export function update(n) {
      cache.set('value', (cache.get('value') || '') + 'long runtime update')
      for (let i = 0; i < n; i++) {
        const k = 'key' + i
        cache.set(k, (cache.get(k) || '') + 'long runtime value')
      }
      return cache.size
    }
    export let seed = () => cache.get('seed')
    export let existing = () => cache.get('value')
    export let value = () => cache.get('key0')
    export let size = () => cache.size
    export let churn = n => new Float64Array(n).length
  `
  for (const optimize of levels(1, 2, 3)) for (const _compactCollections of [false, true]) {
    const { exports: e, memory: m } = jz(src, { optimize, _compactCollections })
    for (const n of [0, 1, 6, 7, 64, 64, 0]) {
      is(e.update(n), n + 2, 'update inserts each missing key once')
      is(e.update(n), n + 2, 'a second update retains size')
      is(e.existing(), 'long runtime updatelong runtime update', 'existing entry gets both updates')
      is(e.value(), n ? 'long runtime valuelong runtime value' : undefined, 'new string gets both updates')
      m.reset()
      e.churn(1024)
      is(e.size(), 2, 'reset removes inserted entries across table growth')
      is(e.seed(), 'initial long string', 'reset preserves the untouched initial value')
      is(e.existing(), undefined, 'reset clears the overwritten ephemeral value')
      is(e.value(), undefined, 'reset leaves no pointer into the reused arena')
      m.reset()
    }
  }
})

test('Map copies retain only live durable entries across reset and arena reuse', () => {
  const src = `
    const source = new Map([['seed', [7]]])
    export function update(n) {
      for (let i = 0; i < n; i++) source.set('key' + i, [i])
      for (let i = 1; i < n; i += 2) source.delete('key' + i)
      return snapshot()
    }
    export function snapshot() {
      const copy = new Map(source)
      let count = 0, sum = 0
      for (const [k, v] of copy) { count++; sum += v[0] }
      return copy.size + ':' + count + ':' + sum
    }
    export let churn = n => new Float64Array(n).length
  `
  for (const optimize of levels(0, 1, 2, 3, 'size')) for (const _compactCollections of [false, true]) {
    const { exports: e, memory: m } = jz(src, { optimize, _compactCollections })
    for (const n of [0, 1, 7, 64, 64, 0, 7]) {
      const count = Math.ceil(n / 2)
      const expected = `${count + 1}:${count + 1}:${7 + count * (count - 1)}`
      is(e.update(n), expected, `n=${n}: forwarded source with deleted entries`)
      is(e.snapshot(), expected, 'another copy of the same source')
      m.reset(); e.churn(1024)
      is(e.snapshot(), '1:1:7', 'reset removes ephemeral entries before copying')
      m.reset()
    }
  }
})

test('durable slot log reuses repeated writes and cancelled entries before _clear', () => {
  const source = `
    const cache = new Map([['seed', [7]]])
    export function write(n, remove) {
      for (let i = 0; i < n; i++) {
        cache.set('key', [i])
        if (remove) cache.delete('key')
      }
      return cache.size
    }
    export let seed = () => cache.get('seed')[0]
    export let last = () => cache.get('key')[0]
    export let size = () => cache.size
  `
  for (const optimize of levels(false, 2, 3)) {
    const { exports: e, memory: m } = jz(source, { optimize })
    for (let round = 0; round < 2; round++) {
      is(e.write(4096, false), 2, 'repeated overwrites use one pending heal per slot')
      is(e.last(), 4095, 'the last write remains visible before reset')
      is(e.write(4096, true), 1, 'deleted entries leave reusable log slots')
      is(e.seed(), 7, 'unrelated durable entry survives')
      is(e.write(4096, false), 2, 'a cancelled slot can be logged again')
      m.reset()
      is(e.size(), 1, 'reset removes the runtime entry exactly once')
      is(e.seed(), 7, 'reset preserves the initial entry')
    }
  }
})

// The reset's log grows with the round: a value written into each of thousands
// of entries of a Map built at init, and hundreds of collections built at init
// each grown into new storage, one record each (a table saved whole at its
// round's first write, module/core/durable-log.js `__durable_tbl_snap`), where
// the entries' own logs' first buffers (1024 heals, 256 relocations) trapped
// at their end. The values read as they started.
test('durable logs grow past their first buffers before _clear', () => {
  const source = `
    const cache = new Map(), maps = []
    const fill = (k) => cache.set('k' + k, [k])
    const make = () => maps.push(new Map())
    for (let k = 0; k < 3000; k++) fill(k)
    for (let k = 0; k < 300; k++) make()
    export function write(n) { for (let i = 0; i < n; i++) cache.set('k' + i, [i + 1]); return cache.size }
    export function grow(n) { for (const m of maps) for (let i = 0; i < n; i++) m.set(i, i); return maps.length }
    export let value = (i) => cache.has('k' + i) ? (cache.get('k' + i) === undefined ? -1 : cache.get('k' + i)[0]) : -2
    export let sizes = () => { let s = 0; for (const m of maps) s += m.size; return s }
    export let size = () => cache.size
  `
  for (const optimize of levels(false, 2, 3)) {
    const { exports: e, memory } = jz(source, { optimize })
    for (let round = 0; round < 2; round++) {
      is(e.write(2000), 3000, 'two thousand values written into entries made at init')
      is(e.value(1999), 2000, 'the last write reads back')
      is(e.grow(20), 300, 'three hundred collections made at init grown')
      is(e.sizes(), 6000, 'every grown collection holds its entries')
      memory.reset()
      is(e.size(), 3000, 'the reset keeps every entry made at init')
      is(e.value(5), 5, 'a value the round wrote reads as it started after the reset')
      is(e.value(2500), 2500, 'a value the round left keeps its init value')
      is(e.sizes(), 0, 'the grown collections return to their init storage')
    }
  }
})

test('_clear() heals a durable array header past IN-PLACE growth, not just relocation', () => {
  // `site.length` read 154 instead of 150 after one push-grow-clear-regrow round.
  // `let site = []` gets a __start capacity of 4 — the first 4 pushes of a round
  // fit IN PLACE (len bumped 0→1→2→3→4 directly on the durable header, no
  // relocation, so arrGrow's own durableFwdLogIR — gated on off/newOff crossing
  // the durable/ ephemeral boundary — never fires). Only the 5th push crosses into
  // a fresh ephemeral block and finally logs, but by then it reads len=4 off the
  // header, not the header's true post-__start value of 0. `__durable_fwd_heal`
  // then "restored" the header to a length it never had: healed len 4 + this
  // round's 150 real pushes = 154.
  const { exports, memory } = jz(`
    let site = []
    export let grow = (n) => { for (let i = 0; i < n; i++) site.push(i + '|' + i); return site.length }`,
    { optimize: false })
  is(exports.grow(150), 150, 'round 1: 150 real pushes')
  memory.reset()
  is(exports.grow(150), 150, 'round 2: healed length is exactly 150, not 154')
  memory.reset()
  is(exports.grow(150), 150, 'round 3: still exactly 150 — the fix is not a one-shot coincidence')
})

// A push of several values writes its elements and the length inline, not
// through `__arr_push1`: the array made at init is saved for the reset before
// that first store as well, whether the push fits its storage or grows it.
test('_clear() heals a durable array a push of several values filled', () => {
  const source = `
    let kept = [], rows = [[0, 'a']]
    export let fill = (n) => { for (let i = 0; i < n; i++) kept.push(i, i + 1, i + 2, i + 3); return kept.length }
    export let add = (i) => { rows.push([i, 'r' + i], [i + 1, 'r' + (i + 1)]); return rows.length }
    export let sum = () => { let s = 0; for (const v of kept) s += v; return s + ':' + rows.length + ':' + rows[0][1] }`
  for (const optimize of levels(false, 2, 3)) {
    const { exports: e, memory: m } = jz(source, { optimize })
    for (let round = 0; round < 3; round++) {
      is(e.fill(1), 4, `round ${round}: one push of four into the storage made at init`)
      is(e.add(1), 3, `round ${round}: one push of two arrays`)
      is(e.fill(5), 24, `round ${round}: pushes past the storage grow it`)
      m.reset()
      is(e.sum(), '0:1:a', `round ${round}: the reset returns both arrays to their init state`)
    }
  }
})

test('_clear() heals in-place length writes on the OTHER durable-array length sites', () => {
  // durableLenLogIR (module/collection.js) is called from every site that can
  // write a durable array header's `len` word without relocating — not just
  // __arr_push1 (the test above): __arr_set_idx_ptr (index assignment past the
  // current length), __arr_set_length (`.length =`), __arr_unshift, and
  // core.js's __set_len (`.pop()`). Each gets its own durable array here, grown/
  // shrunk once, `_clear()`d, then repeated — the SAME operation must read back
  // the SAME result both rounds if the header truly reset to its post-__start
  // state.
  const { exports, memory } = jz(`
    let idx = [1, 2]
    export let setIdx = (n) => { idx[n] = 9; return idx.length }
    let len = [1, 2]
    export let setLen = (n) => { len.length = n; return len.length }
    let uns = [1, 2]
    export let unshift = (n) => { for (let i = 0; i < n; i++) uns.unshift(i); return uns.length }
    let pp = [1, 2, 3, 4, 5]
    export let pop = (n) => { let v; for (let i = 0; i < n; i++) v = pp.pop(); return pp.length }`,
    { optimize: false })
  is(exports.setIdx(5), 6, 'round 1: index-assign grows past length in place')
  memory.reset()
  is(exports.setIdx(5), 6, 'round 2: same result — no leaked round-1 length')

  is(exports.setLen(6), 6, 'round 1: .length = grows within/past capacity')
  memory.reset()
  is(exports.setLen(6), 6, 'round 2: same result')

  is(exports.unshift(3), 5, 'round 1: unshift grows in place')
  memory.reset()
  is(exports.unshift(3), 5, 'round 2: same result')

  is(exports.pop(2), 3, 'round 1: pop shrinks in place')
  memory.reset()
  is(exports.pop(2), 3, 'round 2: same result — the original popped elements are back')
})

// `$__heap_reset` is only captured to its TRUE post-init watermark as the LAST thing
// `__start` does — while `__start` is still running its OWN body, the global still
// reads its declared constant (HEAP.START, the static-data-end address). A
// compile-time-constant literal (array/hash/set/map built entirely from literals)
// gets folded BELOW that address — so any in-place header mutation reachable from
// module-level (non-function) init code, e.g. `let a = [1,2,3,4,5,6,7,8]; a.length =
// 5` as top-level statements, reads its own low static address as "< __heap_reset"
// and wrongly logs itself as a this-round mutation to heal AWAY — even though it's
// establishing the module's own post-__start baseline. `_clear()` then "heals" the
// array back to its PRE-init-truncation content, corrupting the very state
// `_clear()` exists to restore TO.
test('_clear() does not corrupt a durable array whose header is mutated by MODULE-LEVEL (non-function) init code', () => {
  const { exports, memory } = jz(`
    let a = [1,2,3,4,5,6,7,8]
    a.length = 5
    export let dump = () => a.join(',')`,
    { optimize: false })
  is(exports.dump(), '1,2,3,4,5', 'post-init: the top-level truncate already ran')
  memory.reset()
  is(exports.dump(), '1,2,3,4,5', 'a bare _clear() with no other call must not revert past the top-level truncate')
  memory.reset()
  is(exports.dump(), '1,2,3,4,5', 'repeated bare _clear() — not a one-shot coincidence')
})

// splice-heal-2026-08-13: the length fix above heals the HEADER (len/cap) but a
// durable array has no per-ELEMENT heal at all — in-place mutations of EXISTING
// cells (arr[i]= on an in-bounds index, splice/copyWithin/unshift's memory.copy
// shifts, reverse/sort's swaps, fill's overwrite, and a `.length=` grow-in-place
// refill re-entering indices a same-round shrink narrowed past) leak round 1's
// bytes into round 2 even though the LENGTH reads back correct (`a.splice(1,2)` on
// `[1,2,3,4,5]` gave `3` both rounds, length healed, but the SURVIVING elements
// differed round to round). Each case below: mutate a durable array, `_clear()`,
// re-run the exact same operation — a correct heal means round 2 gives the SAME
// answer as round 1 (starting from the same restored [1,2,3,4,5] baseline both
// times), not round 1's leftover data feeding into round 2's computation.
test('_clear() heals a durable array\'s ELEMENT DATA, not just its header, across every in-place mutator', () => {
  const { exports, memory } = jz(`
    let a1 = [1,2,3,4,5]
    export let idx = () => { a1[1] = 99; return a1.join(',') }
    let a2 = [1,2,3,4,5]
    export let splice = () => { a2.splice(1,2); return a2.join(',') }
    let a3 = [1,2,3,4,5]
    export let spliceIns = () => { a3.splice(1,2,99); return a3.join(',') }
    let a4 = [1,2,3,4,5]
    export let copyWithin = () => { a4.copyWithin(0,3); return a4.join(',') }
    let a5 = [1,2,3,4,5]
    export let reverse = () => { a5.reverse(); return a5.join(',') }
    let a6 = [5,3,1,4,2]
    export let sort = () => { a6.sort(); return a6.join(',') }
    let a7 = [1,2,3,4,5]
    export let fill = () => { a7.fill(9,1,3); return a7.join(',') }
    let a8 = [1,2,3,4,5,6,7,8]
    a8.length = 5
    export let unshiftInPlace = () => { a8.unshift(9); return a8.join(',') }`,
    { optimize: false })
  const ops = {
    idx: '1,99,3,4,5', splice: '1,4,5', spliceIns: '1,99,4,5', copyWithin: '4,5,3,4,5',
    reverse: '5,4,3,2,1', sort: '1,2,3,4,5', fill: '1,9,9,4,5', unshiftInPlace: '9,1,2,3,4,5',
  }
  for (const [name, expect] of Object.entries(ops)) is(exports[name](), expect, `${name}: round 1`)
  memory.reset()
  for (const [name, expect] of Object.entries(ops)) is(exports[name](), expect, `${name}: round 2 — same answer as round 1, not round 1's leftover data`)
  memory.reset()
  for (const [name, expect] of Object.entries(ops)) is(exports[name](), expect, `${name}: round 3 — not a one-shot coincidence`)
})

// A `.length=` shrink-then-grow WITHIN one round re-enters indices a prior same-round
// truncate narrowed past — the undefined-fill loop for the grow overwrites TRUE
// original data with `undefined` unless the array-wide snapshot was taken before
// EITHER length write this round (not just the second one).
test('_clear() heals a durable array\'s data past a same-round shrink-then-grow `.length=` pair', () => {
  const { exports, memory } = jz(`
    let a = [1,2,3,4,5]
    export let f = () => { a.length = 2; a.length = 5; return a.join(',') }`,
    { optimize: false })
  is(exports.f(), '1,2,,,', 'round 1')
  memory.reset()
  is(exports.f(), '1,2,,,', 'round 2 — same answer, not a further-eroded array')
})

// The snapshot log is sized by the data: a simulation writes every one of its
// state vectors each step, far past any fixed count of touched arrays.
test('_clear() heals thousands of durable arrays written in one round', () => {
  const src = `
    const N = 4096
    const ps = []
    for (let i = 0; i < N; i++) ps.push([i, i * 2, i * 3])
    export let step = (k) => {
      let s = 0
      for (let i = 0; i < N; i++) { const p = ps[i]; p[0] += k; p[1] += k; p[2] += k; s += p[0] + p[1] + p[2] }
      return s
    }`
  const want = (rounds) => { let s = 0; for (let i = 0; i < 4096; i++) s += i * 6 + 3 * rounds; return s }
  for (const optimize of levels(false, 2)) {
    const { exports, memory } = jz(src, { optimize })
    is(exports.step(1), want(1), 'first step of round 1')
    is(exports.step(1), want(2), 'a second step builds on the first')
    memory.reset()
    is(exports.step(1), want(1), 'round 2 starts from the state module init left')
    memory.reset()
    is(exports.step(1), want(1), 'round 3 likewise')
  }
})

// An array made at start that a call shifts reads as it started after a reset (README,
// Memory). A shift moves the live header up a slot and forwards the base to it
// (layout.js arrBaseWat): the round's state, as a store is. This test pinned the shift
// persisting through the reset, a round shorter each time, until 2026-11. The array
// shifted as the module started is saved from its base: its forward is one a call's
// shift rewrites (module/core/durable-log.js `__durable_arr_snap`).
test('reset: an array made at start that a call shifts reads as it started', () => {
  for (const optimize of levels(false, 2, 3)) {
    const { exports, memory } = jz(`
      let a = [1, 2, 3, 4, 5]
      const c = [0, 1, 2, 3]
      c.shift()
      export let f = () => a.shift()
      export let g = () => { c.shift(); c.shift(); return c.length }
      export let dump = () => a.join(',') + ' ' + c.join(',')`,
      { optimize })
    is(exports.f(), 1, 'round 1: shift returns the first element')
    is(exports.dump(), '2,3,4,5 1,2,3', 'round 1: the rest')
    memory.reset()
    is(exports.dump(), '1,2,3,4,5 1,2,3', 'after the reset: as the module started')
    is(exports.f(), 1, 'round 2: the first element again')
    is(exports.g(), 1, 'round 2: the array shifted as the module started, shifted twice more')
    memory.reset()
    is(exports.dump(), '1,2,3,4,5 1,2,3', 'after the second reset: both as the module started')
  }
})

// Relocation-forwarding bound check (layout.js followForwardingWat/ptrOffsetFwdWat):
// every ARRAY/SET/MAP/HASH pointer dereference validates its offset against
// "memory.size() * 65536" before trusting a cap=-1 forwarding sentinel. That bound
// used to be computed as `i32.shl(memory.size, 16)` — sound for every page count
// EXCEPT the wasm32 ceiling itself (memory.size()==65536 pages / 4 GiB), where
// 65536*65536 == 2^32 overflows i32 to exactly 0, making the bound "offset <= 0" —
// unsatisfiable for any real offset, so the forward-chase silently stops running for
// the rest of execution. A large-offset RUNTIME repro needs an actual ~4 GiB memory
// (exercised by the warm-kernel stress above, which drives a real build to that
// ceiling); this is the fast, host-level structural pin: the fix computes the same
// bound in i64 against a cached $__heap_end64 global (module/core.js, kept in sync by
// __memgrow) instead of recomputing the overflowing i32 shift at every dereference.
// Both counts are exact, not just "present" — 1 legitimate i32.shl(memory.size,16)
// survives (module/core.js's own $__heap_end assignment, whose wraparound is benign:
// __alloc's consumer just slow-paths one extra call, __memgrow re-derives everything
// fresh in i64 — see that file's comment); a regression back to the inline i32 bound
// at any forwarding site would push this count above 1.
test('followForwardingWat/ptrOffsetFwdWat bound check is i64 (not i32.shl(memory.size,16), which overflows to 0 at the wasm32 4GiB ceiling)', () => {
  const wat = compile(
    `export let f = (n) => { let xs = []; for (let i = 0; i < n; i++) xs.push(i); const m = new Map(); m.set(1, 2); return xs.length + m.size }`,
    { wat: true, optimize: 2 },
  )
  const shlMemSize = wat.match(/i32\.shl[\s\S]{0,3}\(memory\.size\)/g) || []
  is(shlMemSize.length, 1, 'exactly one i32.shl(memory.size,16) survives — __memgrow\'s own benign $__heap_end assignment')
  ok(/\$__heap_end64/.test(wat), 'forwarding-chase bound reads the cached i64 global')
  ok(/i64\.extend_i32_u/.test(wat), 'offset is widened to i64 before the bound compare')
})

// The same bound from instantiation: seeded 0, it followed no forward before the module's
// first allocation grew the memory, so a queue of the static data drained at the top level
// read its forward as its header after the first shift and never ended (1.0.3 too). The
// memory's initial size seeds it (wat/assemble/stdlib-pull.js); a worker bounds the start.
test('a queue drained as the module starts ends, its forwards followed before any allocation', () => {
  for (const optimize of levels(false, 2, 3)) {
    const src = `const q = [1, 2, 3, 4, 5]
      let s = 0
      while (q.length > 2) s += q.shift()
      const b = [2, 3, 5, 7]
      b.shift(); b.shift(); b.push(9)
      export let f = () => s * 1000 + q[0] * 10 + q.length
      export let g = () => b[0] * 1000 + b[2] * 10 + b.length`
    const out = bounded({ src, optimize, runs: [[['f', []], ['g', []]]] }, 30000)
    is(out.hung ? 'no answer in 30 s' : out.results[0].join(' '), '6042 5093', `the queue and the array shifted twice then grown, at ${JSON.stringify(optimize)}`)
  }
})


test('host allocator: odd-sized mixed allocations never overlap', () => {
  const mem = jz.memory(), saved = []
  for (let i = 1; i < 12; i++) {
    const p = mem.Uint8Array(new Uint8Array(i).fill(i))
    saved.push([p, new Array(i).fill(i)])
    mem.String('non-ascii \u03bb' + i)
    mem.Float64Array([i + .5])
    for (const [ptr, expected] of saved) is([...mem.read(ptr)], expected)
  }
  const before = codecOf(mem).alloc(0)
  for (const size of [-1, 1.5, NaN, Infinity, 2 ** 32]) throws(() => codecOf(mem).alloc(size), RangeError)
  is(codecOf(mem).alloc(0), before, 'failed allocations do not advance the heap')
})

test('host allocator: odd allocation survives Wasm allocator handoff', () => {
  if (onWasi() || onKernel()) return
  const mem = jz.memory(), p = mem.Uint8Array([123])
  const m = jz('export const alloc = () => new Uint8Array([45, 46, 47])', { memory: mem })
  m.exports.alloc()
  is([...mem.read(p)], [123])
  mem.Uint8Array([99])
  is([...mem.read(p)], [123])
})

test('shared string pools include literals emitted by runtime helpers', () => {
  if (onWasi() || onKernel()) return
  const source = n => `const make = () => new Float64Array(${n});
    export function read(key) { key = '' + key; const a = make(); return a[key]; }
    export function sliced(key) { return read(('!' + key + '!').slice(1, -1)); }`
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const memory = jz.memory()
    const first = jz(source(3), { optimize, memory })
    for (const name of ['read', 'sliced']) {
      for (const [key, value] of [['byteLength', 24], ['byteLength', 24], ['byteOffset', 0],
        ['length', 3], ['', undefined], ['byteLength\0', undefined], ['byteLength', 24]])
        is(first.exports[name](key), value, `O${optimize}: ${name}(${key})`)
    }
    const second = jz(source(0), { optimize, memory })
    is(second.exports.read('byteLength'), 0, `O${optimize}: empty receiver in the next module`)
    is(first.exports.read('byteLength'), 24, `O${optimize}: prior module retains its pool`)
  }
})

test('memory.write: growth and a failed marshal preserve destination atomicity', () => {
  const mem = jz.memory(), array = mem.Array([1, 2]), large = 'x'.repeat(70000)
  codecOf(mem).schemas.push(['a', 'b'])
  const object = mem.Object({ a: 1, b: 2 })
  mem.write(array, [large, 3])
  is(mem.read(array), [large, 3])
  mem.write(object, { a: large + large, b: [large] })
  is(mem.read(object), { a: large + large, b: [large] })
  throws(() => mem.write(array, ['y'.repeat(300000), 17n]), TypeError)
  is(mem.read(array), [large, 3], 'failed array staging leaves contents and length intact')
  throws(() => mem.write(object, { a: 'z'.repeat(300000), b: 17n }), TypeError)
  is(mem.read(object), { a: large + large, b: [large] }, 'failed object staging is not a partial write')
})

test('host fields: typed layout, nullable and nested contracts survive every tier', () => {
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(`
      const child = { buf: new Float32Array([1, 2]) }
      const o = { child, optional: null, count: 1 }
      export const setup = () => { o.optional = new Float32Array([2]) }
      export const get = () => o
      export const value = () => o.child.buf[0] + (o.optional === null ? 0 : o.optional[0]) + o.count
    `, { optimize })
    const p = m.instance.exports.get()
    m.memory.write(p, { child: { buf: new Float32Array([3]) }, optional: new Float32Array([4]), count: 2 })
    is(m.exports.value(), 9, 'compatible nested and nullable writes')
    m.memory.write(p, { optional: null })
    is(m.exports.value(), 5)
    for (const change of [
      { child: { buf: new Float64Array([3]) } }, { child: { buf: 'abc' } },
      { child: null }, { optional: new Int32Array([3]) }, { count: 3.5 },
      { count: 2 ** 31 }, { count: -0 }, { count: '3' },
    ]) {
      throws(() => m.memory.write(p, change), TypeError)
      is(m.exports.value(), 5, 'rejected write leaves the object usable')
    }
    throws(() => m.memory.Object({ buf: new Float64Array([3]) }), TypeError, 'structured ingress shares the write contract')
  }
})


test('host fields: scalar carriers decode and update consistently', () => {
  for (const optimize of levels(0, 2, 3)) {
    const m = jz('const o={x:1n,yes:true};export const get=()=>o;export const value=()=>o.x', { optimize })
    const p = m.instance.exports.get()
    is(m.memory.read(p), { x: 1n, yes: true })
    m.memory.write(p, { x: m.memory.BigInt(-3n), yes: false })
    is(m.exports.value(), -3n)
    is(m.memory.read(p), { x: -3n, yes: false })
  }
})

test('host fields: shared shapes keep BigInts and numbers distinct', () => {
  for (const optimize of levels(0, 2, 3)) {
    const m = jz('const a={x:1n};const b={x:2};export const get=()=>a;export const other=()=>b;export const value=()=>a.x', { optimize })
    const p = m.instance.exports.get()
    is(m.memory.read(p), { x: 1n })
    is(m.exports.other(), { x: 2 })
    m.memory.write(p, { x: 3 })
    is(m.exports.value(), 3)
    m.memory.write(p, { x: m.memory.BigInt(-3n) })
    is(m.exports.value(), -3n)
    const n = jz('export const make=x=>({x})', { optimize })
    is(n.exports.make(3), { x: 3 }, 'generic tagged fields remain supported')
    is(n.exports.make('abc'), { x: 'abc' })
  }
})

// An object the host holds may take another tag: a test of the tag names no shape of it, and what the test guards reads as JavaScript does.
test('host fields: a tag the host writes anew is the one a test reads', () => {
  const programs = {
    'two bindings': "const a={tag:0,x:3};const b={tag:1,y:4};export const get=()=>a;export const value=()=>{const o=get();return (o.tag===0?o.x:o.y)+(b.tag===1?b.y:0)}",
    'a string': ["const a={tag:'p',x:3};const b={tag:'q',y:4};export const get=()=>a;export const value=()=>{let s=0;for(const o of [a,b])s+=o.tag==='p'?o.x:o.y;return s}", 'q'],
    'a stream': "const rows=[];for(let i=0;i<4;i++)rows.push(i&1?{tag:1,y:i}:{tag:0,x:i+1});export const get=()=>rows[0];export const value=()=>{let s=0;for(let i=0;i<rows.length;i++){const o=rows[i];if(o.tag===0)s+=o.x;else s+=o.y*10}return s}",
    'a parameter': "const make=(i)=>i&1?{tag:1,y:i}:{tag:0,x:i+1};const kept=make(0),other=make(1);const read=(o)=>{switch(o.tag){case 0:return o.x;case 1:return o.y}return -1};export const get=()=>kept;export const value=()=>read(kept)*10+read(other)",
  }
  for (const [name, program] of Object.entries(programs)) {
    const [src, tag] = Array.isArray(program) ? program : [program, 1]
    const js = new Function(src.replaceAll('export ', '') + '\nreturn { get, value }')()
    const before = js.value()
    Object.assign(js.get(), { tag })
    const after = js.value()
    for (const optimize of levels(0, 2, 3)) {
      const m = jz(src, { optimize })
      is(m.exports.value(), before, name)
      m.memory.write(m.instance.exports.get(), { tag })
      is(m.exports.value(), after, `${name}, written`)
    }
  }
})

// memory.Object laid its slots straight on the heap, where every object of the program's own carries a header of its
// properties: a key only the run knows was read of whatever stood ahead of the object, and written over it.
test('host fields: an object the host makes answers keys only the run knows, and keeps what stands ahead of it', () => {
  const written = () => ({ s: [1e300, 7.25, 9.5], x: { k: 7 } })
  const uses = { index: 'typeof a.x[i]', presence: 'i in a.x', keys: 'Object.keys(a.x).join()', store: "(a.x[i] = 5, a.s.join() + ':' + a.x[i])" }
  for (const [name, use] of Object.entries(uses)) {
    const src = `const a = { s: [1.5, 2.5], x: [1, 2] }, b = { s: [1.5, 2.5], x: { k: 5 } }
      export const get = () => a
      export const other = () => b
      export const f = (i) => ${use}`
    const js = oracle(src)
    Object.assign(js.get(), written())
    const want = js.f('someotherkey')
    for (const optimize of levels(0, 1, 2, 'size', 3)) {
      const m = jz(src, { optimize })
      m.memory.write(m.instance.exports.get(), written())
      is(m.exports.f('someotherkey'), want, `${name} at ${optimize}`)
    }
  }
})

test('host array handles: element writes invalidate closed element proofs', () => {
  for (const optimize of levels(0, 2, 3)) {
    const m = jz('const a=[1,2];export const get=()=>a;export const value=()=>a[0]+1', { optimize })
    m.memory.write(m.instance.exports.get(), ['abc'])
    is(m.exports.value(), 'abc1')
    const n = jz('const o={a:[1,2]};export const get=()=>o;export const value=()=>o.a[0]+1', { optimize })
    n.memory.write(n.instance.exports.get(), { a: ['xyz'] })
    is(n.exports.value(), 'xyz1')
    const c = jz('let read;export const make=()=>{const a=[1,2];read=()=>a[0]+1;return a};export const value=()=>read()', { optimize })
    c.memory.write(c.instance.exports.make(), ['captured'])
    is(c.exports.value(), 'captured1')
  }
})


// The host may write into what a result holds.
test('host array handles: a fresh result\'s arrays keep their element proofs, a retained one\'s open', () => {
  const src = `export const decode = (n) => {
    const ch = Array.from({ length: 2 }, () => new Float32Array(n))
    for (let c = 0; c < 2; c++) for (let x = ch[c], i = 0; i < n; i++) x[i] = i * 0.5 + c
    return { channelData: ch, sampleRate: 44100 }
  }`
  ok(!/call \$__arr_typed_obj_set_idx/.test(compile(src, { wat: true })), 'the channel stores are typed')
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }), kept = []
    for (const n of [0, 1, 3, 3, 5, 0, 1]) {
      const got = m.exports.decode(n)
      for (let c = 0; c < 2; c++)
        is([...got.channelData[c]], Array.from({length:n}, (_, i) => i * 0.5 + c), `channel ${c}, length ${n}`)
      is(got.sampleRate, 44100)
      kept.push([got, n])
    }
    for (const [got, n] of kept) for (let c = 0; c < 2; c++)
      is([...got.channelData[c]], Array.from({length:n}, (_, i) => i * 0.5 + c), 'later calls preserve earlier fresh results')
    const r = jz('let last=null;export const make=()=>{const o={a:[1,2]};last=o;return o};export const value=()=>last.a[0]+1', { optimize })
    r.memory.write(r.instance.exports.make(), { a: ['late'] })
    is(r.exports.value(), 'late1', 'an object a module binding keeps opens its arrays')
  }
})

// Joined with a module's array, a fresh one shares its cell, which opens as the
// host holds the module's between calls; the call still building the fresh one
// reads only what it stored there. A read of the module's array stays open.
test('host array handles: an array its call is still building keeps its proofs beside a retained one', () => {
  const src = `function frame(n) {
    const ch = Array.from({ length: 2 }, () => new Float32Array(n))
    for (let c = 0; c < 2; c++) { const x = ch[c]; for (let i = 0; i < n; i++) x[i] = i / n + c }
    return ch
  }
  const EMPTY = [new Float32Array(1)]
  const decode = (n) => n ? frame(n) : EMPTY
  export const main = (n) => decode(n)
  export const empty = () => EMPTY
  export const first = () => decode(0)[0]
  export const sum = (n) => { const d = decode(n); let s = 0; for (let c = 0; c < d.length; c++) for (let i = 0; i < d[c].length; i++) s += d[c][i]; return s }`
  ok(!/call \$__arr_typed_obj_set_idx/.test(compile(src, { wat: true })), 'the channel stores are typed')
  for (const n of [0, 1, 4, 7]) agree(src, 'sum', [n])
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize })
    is([...m.exports.main(4)[1]], [1, 1.25, 1.5, 1.75], `O${optimize}: a built channel`)
    m.memory.write(m.instance.exports.empty(), ['late'])
    is(m.exports.first(), 'late', `O${optimize}: the module's array reads what the host wrote`)
    is(m.exports.sum(2), oracle(src).sum(2), `O${optimize}: a later call builds its own`)
  }
})

// The retention walk takes each value a retained object holds beside its slots
// on its own: the parameter object of K-weighting keeps its coefficient pair and
// its state list side by side, and joined they would share one element kind.
test('host array handles: a retained object\'s side properties keep their own kinds', () => {
  const src = `let k = { fs: 44100 }, out = new Float64Array(1)
    let design = (p) => { if (!p._sos) p._sos = [{ b0: 0.5, a1: 0.25 }, { b0: 0.75, a1: 0.125 }]; return p }
    let step = (x) => { let [c, d] = design(k)._sos, st = k.states ??= [], s = st[0] ??= new Float64Array(2), y = 0
      for (let i = 0; i < x.length; i++) { y = c.b0 * x[i] - c.a1 * s[0] + d.b0; s[0] = y }
      out[0] = y; return out }
    export let f = () => step(new Float64Array([1, 2, 3]))[0]`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), 1.890625, `O${optimize}`)
  if (!belowOpt(2)) ok(!/call \$__add_slow/.test(compile(src, { wat: true })), 'the coefficients stay numbers')
})

test('host allocator: alignment preserves unsigned addresses above 2 GiB', () => {
  const memory = new WebAssembly.Memory({ initial: 32769, maximum: 32769 })
  const mem = jz.memory(memory)
  new DataView(memory.buffer).setUint32(1020, 0x80000001, true)
  is(codecOf(mem).alloc(1), 0x80000008)
  is(codecOf(mem).alloc(3), 0x80000010)
})

test('host fields: a matching typed constructor is adapted to a view descriptor', () => {
  const m = jz('const o={a:new Float32Array(new ArrayBuffer(8))};export const get=()=>o;export const value=()=>o.a[0]')
  m.memory.write(m.instance.exports.get(), { a: new Float32Array([7]) })
  is(m.exports.value(), 7)
})


test('stateful DSP: reset reclaims block scratch while preserving filter state', () => {
  const m = jz(`
    const state = new Float64Array(1)
    export const process = input => {
      const output = new Float64Array(input.length)
      for (let i = 0; i < input.length; i++) {
        state[0] = state[0] * 0.5 + input[i]
        output[i] = state[0]
      }
      return output
    }
  `)
  let carry = 0, pages
  for (let block = 0; block < 200; block++) {
    const input = Float64Array.from({ length: 128 }, (_, i) => ((block * 17 + i * 13) % 31 - 15) / 16)
    const expected = Array.from(input, x => carry = carry * .5 + x)
    is(Array.from(m.exports.process(input)), expected)
    m.memory.reset()
    pages ??= m.memory.buffer.byteLength
    is(m.memory.buffer.byteLength, pages, 'block scratch does not accumulate')
  }
})


test('host fields: returned literals have independent mutable storage', () => {
  for (const optimize of levels(0, 2, 3)) {
    const m = jz('export const make=()=>({a:1,b:2})', { optimize })
    const first = m.instance.exports.make()
    m.memory.write(first, { a: 7 })
    is(m.exports.make(), { a: 1, b: 2 })
    is(m.memory.read(first), { a: 7, b: 2 })
  }
})

test('host fields: tagged unions preserve arithmetic domains', () => {
  for (const optimize of levels(0, 2, 3)) {
    const m = jz('const a={x:1n};const b={x:2};export const get=()=>a;export const other=()=>b;export const add=()=>a.x+1n', { optimize })
    is(m.exports.add(), 2n)
    m.memory.write(m.instance.exports.get(), { x: 3 })
    throws(() => m.exports.add(), TypeError)
  }
})

test('host memory: boolean tags survive structured construction and writes', () => {
  const mem = jz.memory()
  const p = mem.Array([true, false, 1, 0])
  is(mem.read(p), [true, false, 1, 0])
  mem.write(p, [false, true, 0, 1])
  is(mem.read(p), [false, true, 0, 1])
})

// A render loop allocates a block per iteration and lets nothing escape: the
// per-iteration arena rewind (compile/analyze/frame-effects.js,
// optimize/loop-rewind.js) restores the heap pointer at the top of every
// iteration, so the memory holds flat over any number of blocks. Two things
// once defeated it: a store into a typed-array parameter the export boundary
// types read as a store that could grow it (fixed storage cannot grow), and the
// loop was found by a node the peephole walk had copied away (its label
// survives).
const rewoundLoops = wat => [...wat.matchAll(/\(loop (\$[^\s()]+)\n\s*\(global\.set \$__heap \(local\.get \$[^\s()]+\)\)/g)].map(m => m[1])
const loopRestores = wat => rewoundLoops(wat).length
// A literal-length block a function keeps to itself is static storage
// (test/static-locals.js), which allocates nothing to rewind: the rewind
// fixtures below that make one take the heap path.
const REWOUND = { level: 'speed', staticLocals: false }

test('arena: a per-iteration rewind holds a render loop flat', () => {
  const src = `export function render(out, blocks) {
    let acc = 0
    for (let b = 0; b < blocks; b++) {
      const blk = new Float64Array(128)
      for (let i = 0; i < 128; i++) blk[i] = Math.sin(i * 0.01 + b)
      for (let i = 0; i < 128; i++) out[i] = blk[i]
      acc += out[7]
    }
    return acc
  }`
  const warnings = []
  const wat = compile(src, { optimize: REWOUND, wat: true, why: true, warnings: w => warnings.push(w) })
  is(warnings.filter(e => e.code === 'rewind-why-not').map(e => e.message), [], 'the loop and the function rewind')
  ok(loopRestores(wat) > 0, 'the loop restores the heap pointer per iteration')
  ok(!/global\.set \$__heap \(local\.get \$[^\s()]+\)\)\s*\(global\.set \$__heap \(local\.get \$[^\s()]+\)/.test(wat), 'a loop met through its block restores once')
  const inst = jz(src, { optimize: REWOUND })
  const out = new Float64Array(128)
  const before = inst.memory.buffer.byteLength
  const acc = inst.exports.render(out, 20000)
  is(inst.memory.buffer.byteLength, before, 'twenty thousand blocks grow nothing')
  let expect = 0
  for (let b = 0; b < 20000; b++) expect += Math.sin(7 * 0.01 + b)
  almost(acc, expect, 1e-6)
  const placed = jz(src, { optimize: 'speed' }), at = placed.memory.buffer.byteLength
  almost(placed.exports.render(out, 20000), expect, 1e-6)
  is(placed.memory.buffer.byteLength, at, 'by default the block is static storage: nothing grows either')
  ok(!funcWat(compile(src, { optimize: 'speed', wat: true }), 'render').includes('__alloc'), 'and nothing is allocated')
})

// Loop labels count from zero in every function, so a rewind is registered
// under its function: a loop retaining its allocations never takes the rewind
// proved for a loop of the same label in another function, in either
// declaration order (the marker then went to the retaining loop, where the
// link pass stripped it, and the proved loop grew).
test('arena: a per-iteration rewind stays with the function whose loop proved it', () => {
  const render = `export function render(out, blocks) {
    let acc = 0
    for (let b = 0; b < blocks; b++) {
      const blk = new Float64Array(128)
      for (let i = 0; i < 128; i++) blk[i] = Math.sin(i * 0.01 + b)
      for (let i = 0; i < 128; i++) out[i] = blk[i]
      acc += out[7]
    }
    return acc
  }`
  // (loops ahead of the retaining one number its labels on)
  const keep = (ahead) => `const kept = []
  export function keep(n) {
    let z = 0
    ${'while (z > 9) z--\n'.repeat(ahead)}
    for (let b = 0; b < n; b++) {
      const blk = new Float64Array(4)
      blk[0] = b * 2
      kept.push(blk)
    }
    let s = 0
    for (let b = 0; b < kept.length; b++) s += kept[b][0]
    return s
  }`
  for (const order of [k => render + '\n' + k, k => k + '\n' + render]) {
    // Labels are each function's own: the first program where a rewound loop and
    // one of the retaining function's carry one label.
    let src, fn
    const collides = (ahead) => {
      const wat = compile(src = order(keep(ahead)), { optimize: REWOUND, wat: true })
      fn = name => funcWat(wat, name, name + '$exp')
      const kept = [...fn('keep').matchAll(/\(loop (\$[^\s()]+)/g)].map(m => m[1])
      return rewoundLoops(fn('render')).some(label => kept.includes(label))
    }
    ok([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].some(collides), 'a rewound and a retaining loop carry one label')
    ok(loopRestores(fn('render')) > 0, 'the render loop rewinds')
    is(loopRestores(fn('keep')), 0, 'the retaining loop does not')
    const inst = jz(src, { optimize: REWOUND })
    const out = new Float64Array(128), before = inst.memory.buffer.byteLength
    is(inst.exports.render(out, 0), 0, 'zero blocks do no work')
    is(inst.exports.keep(0), 0, 'zero retained blocks start empty')
    inst.exports.render(out, 20000)
    is(inst.memory.buffer.byteLength, before, 'twenty thousand blocks grow nothing')
    is(inst.exports.keep(1000), 999000, 'the retained blocks keep their values')
    is(inst.exports.keep(0), 999000, 'zero further work preserves every retained block')
    is(inst.exports.keep(3), 999006, 'another call retains new blocks beside the old ones')
  }
})

// A loop whose iteration destructures a callee's fresh tuple rewinds: the
// tuple is read by index (no cursor record from the protocol's pool), the
// callee's allocation belongs to the iteration, and the census counts it.
test('arena: a loop destructuring a callee\'s tuple runs in constant memory', () => {
  const src = `let ends = (e, i) => e.ramp ? [e.end, e.value] : [e.start + i, e.value * 2]
    export function sum(n) {
      const e = { ramp: false, start: 1, end: 2, value: 3 }
      let s = 0
      for (let i = 0; i < n; i++) { const [t, v] = ends(e, i); s += t + v }
      return s
    }`
  const warnings = []
  const wat = compile(src, { optimize: 'speed', wat: true, why: true, warnings: w => warnings.push(w) })
  ok(!/__it_open/.test(wat), 'the tuple is read by index')
  ok(loopRestores(wat) > 0, 'the loop rewinds per iteration')
  const inst = jz(src, { optimize: 'speed' })
  const before = inst.memory.buffer.byteLength
  const s = inst.exports.sum(200000)
  is(inst.memory.buffer.byteLength, before, 'two hundred thousand tuples grow nothing')
  let expect = 0
  for (let i = 0; i < 200000; i++) expect += 1 + i + 6
  is(s, expect)
})

// A loop's callee allocations belong to the iteration: a method of a class
// receiver the summary knows but cannot prove non-nullish (the read throws
// for null before any call), a class getter inside it, a typed block built
// per call.
test('arena: a loop rewinds around a method of a class receiver that may be nullish, beside an indirect call', () => {
  const src = `class Source {
    #gain; constructor(gain) { this.#gain = gain }
    get gain() { return this.#gain }
    block(i) { const b = new Float64Array(128); for (let k = 0; k < 128; k++) b[k] = this.gain * (i + k); return b }
  }
  let make = (w) => w ? new Source(2) : null
  export function sum(w, n, cb) {
    const src = make(w)
    let s = 0
    if (cb) cb(n)
    for (let i = 0; i < n; i++) { const blk = src.block(i); s += blk[3] }
    return s
  }`
  const warnings = []
  const wat = compile(src, { optimize: 'speed', wat: true, why: true, warnings: w => warnings.push(w) })
  ok(loopRestores(wat) > 0, 'the loop rewinds per iteration')
  ok(/call_indirect/.test(wat), 'the function itself calls through a table')
  is(warnings.filter(e => e.code === 'rewind-why-not' && /loop:/.test(e.message)).map(e => e.message), [], 'no loop marker was dropped')
  const inst = jz(src, { optimize: 'speed' })
  const before = inst.memory.buffer.byteLength
  const s = inst.exports.sum(1, 20000, null)
  is(inst.memory.buffer.byteLength, before, 'twenty thousand blocks grow nothing')
  let expect = 0
  for (let i = 0; i < 20000; i++) expect += 2 * (i + 3)
  is(s, expect)
  throws(() => inst.exports.sum(0, 3, null), TypeError, 'the nullish receiver throws')
})

// A dropped loop marker names its reason: the loop's own tape reaches a
// write to a module global (the census passes a number into a module binding
// that may also hold a string; the tape pass keeps the heap's globals, the
// property caches and bindings that only ever hold numbers alone).
test('arena: a loop marker dropped at link reports the loop\'s reason', () => {
  const warnings = []
  compile(`let count = 0
    export const label = () => { count = 'n/a' }
    const tick = () => ++count
    export function each(n) {
      let s = 0
      for (let i = 0; i < n; i++) { const b = new Float64Array(128); for (let k = 0; k < 128; k++) b[k] = i + k; s += b[1] + tick() }
      return s
    }`, { optimize: REWOUND, why: true, warnings: w => warnings.push(w) })
  const loop = warnings.filter(e => e.code === 'rewind-why-not' && /^each: loop:/.test(e.message)).map(e => e.message)
  ok(loop.length > 0 && loop.every(m => /loop: tape: .*global\.set/.test(m)), 'the loop\'s tape is the reason: ' + loop.join(' | '))
})

// A parameter is the function's storage, outside every iteration: a block
// kept in one outlives the iteration that built it, so the loop keeps its
// allocations.
test('arena: a loop keeping a block in a parameter does not rewind', () => {
  const src = `export function last(prev, prev2, n) {
    for (let i = 0; i < n; i++) {
      const blk = new Float64Array(128)
      for (let k = 0; k < 128; k++) blk[k] = i + k
      prev2 = prev
      prev = blk
    }
    return prev2 ? prev2[0] : -1
  }`
  const wat = compile(src, { optimize: 'speed', wat: true })
  is(loopRestores(wat), 0, 'no per-iteration restore')
  is(jz(src, { optimize: 'speed' }).exports.last(null, null, 5), 3, 'the block of the iteration before the last keeps its values')
})

// These compiler-only streams live at the top of wasm32 memory. Moving the
// exported bump pointer reserves address space without filling a 4 GiB heap.
test('checkpoint lane: every write checks its full width before the wasm32 boundary', () => {
  if (onWasi() || onKernel()) return
  const END = 0xfffffff0, GAP = 64 * 1024 * 1024
  const source = `
    export let begin = () => __park_begin()
    export let finish = () => __park_finish()
    export let rewind = () => __park_rewind()
    export let byte = x => __park_write_u8(x)
    export let word = x => __park_write_u32(x)
    export let float = x => __park_write_f64(x)
    export let integer = () => __park_write_i64(123n)
    export let string = s => __park_write_str(s)
    export let readByte = () => __park_read_u8()
    export let readWord = () => __park_read_u32()
    export let readFloat = () => __park_read_f64()
    export let readInteger = () => __park_read_i64()
    export let readString = () => __park_read_str()`
  for (const optimize of levels(0, 1, 2, 3)) {
    const empty = jz(`export let begin = () => __park_begin()
      export let finish = () => __park_finish()
      export let rewind = () => __park_rewind()
      export let read = () => __park_read_u8()`, { optimize, memory: 65536 }).exports
    for (let i = 0; i < 2; i++) {
      empty.begin(); empty.finish(); empty.rewind()
      throws(() => empty.read(), /unreachable/, 'an empty-only module owns a reset mark without an allocating helper')
    }
    const k = jz(source, { optimize, memory: 65536 })
    const raw = k.instance.exports, ex = k.exports
    const initialHeap = raw.__jz_heap.value
    const start = () => { raw.__jz_heap.value = END - 8 - GAP; ex.begin() }
    throws(() => ex.byte(0), /unreachable/, 'a writer requires an initialized lane')
    start(); raw.__jz_heap.value = END - 7
    throws(() => ex.byte(0), /unreachable/, 'serializer allocation cannot silently collide with its lane')
    throws(() => ex.finish(), /unreachable/, 'finish also rejects a collision after the last write')
    start(); ex.byte(7); ex.finish(); ex.rewind(); raw.__jz_heap.value = END - 7
    throws(() => ex.readByte(), /unreachable/, 'a reader detects allocation into unread bytes')
    raw.__jz_heap.value = initialHeap
    const near = k.memory.String('ab')
    start(); raw.string(near); ex.finish(); ex.rewind(); raw.__jz_heap.value = END - 8
    throws(() => ex.readString(), /unreachable/, 'string output cannot overwrite its unread input')
    for (const [write, read, width, value] of [
      ['byte', 'readByte', 1, 37], ['word', 'readWord', 2, 12345],
      ['float', 'readFloat', 8, -12.5], ['integer', 'readInteger', 8, 123n],
    ]) {
      const put = () => write === 'integer' ? ex.integer() : ex[write](value)
      start()
      for (let i = 0; i < 8 / width; i++) put()
      const low = new Uint8Array(raw.memory.buffer, 0, 256).slice()
      const tail = new Uint8Array(raw.memory.buffer, END - 8, 24).slice()
      throws(put, /unreachable/, `${write}: one whole value past the end`)
      is(new Uint8Array(raw.memory.buffer, 0, 256), low, 'a failed write cannot wrap into static data')
      is(new Uint8Array(raw.memory.buffer, END - 8, 24), tail, 'a failed write changes no lane byte')
      ex.finish(); ex.rewind()
      for (let i = 0; i < 8 / width; i++) is(read === 'readInteger' ? raw[read]() : ex[read](), value, `${read}: exact boundary round trip`)
      throws(() => ex[read](), /unreachable/, `${read}: the finished stream is its bound`)
      start()
      for (let i = 0; i < 7; i++) ex.byte(i)
      if (width > 1) {
        const partial = new Uint8Array(raw.memory.buffer, END - 8, 24).slice()
        throws(put, /unreachable/, `${write}: a split before the final byte is rejected`)
        is(new Uint8Array(raw.memory.buffer, END - 8, 24), partial, 'a rejected partial write changes no lane byte')
        ex.byte(37); ex.finish(); ex.rewind()
        is(Array.from({ length: 8 }, () => ex.readByte()), [0, 1, 2, 3, 4, 5, 6, 37], 'the rejected write preserves the cursor for a final-byte write')
      }
    }
    for (const value of [0, 1, 127, 128, 16383, 16384, 2097151, 2097152, 268435455, 268435456, 0x7fffffff, 0x80000000, 0xffffffff]) {
      const width = Math.max(1, Math.ceil((32 - Math.clz32(value)) / 7))
      start()
      for (let i = width; i < 8; i++) ex.byte(0)
      ex.word(value)
      throws(() => ex.byte(0), /unreachable/, 'variable-length integer ends exactly at the boundary')
      ex.finish(); ex.rewind()
      for (let i = width; i < 8; i++) ex.readByte()
      is(ex.readWord() >>> 0, value, 'all five integer widths preserve every unsigned bit')
      throws(() => ex.readByte(), /unreachable/, 'variable-length reader consumes exactly its encoded bytes')
    }
    for (const bytes of [[128], [128, 128], [128, 128, 128], [128, 128, 128, 128], [128, 128, 128, 128, 16], [128, 128, 128, 128, 128]]) {
      start(); for (const b of bytes) ex.byte(b); ex.finish(); ex.rewind()
      throws(() => ex.readWord(), /unreachable/, 'truncated and overflowing integer encodings trap')
    }
    for (const read of ['readFloat', 'readInteger']) {
      start(); for (let i = 0; i < 7; i++) ex.byte(i); ex.finish(); ex.rewind()
      throws(() => ex[read](), /unreachable/, `${read}: a missing final byte is rejected`)
      is(ex.readByte(), 0, 'a rejected fixed-width read preserves the cursor')
    }
    // Empty → empty, A → A → different B, with a failed oversized write
    // between begin and each successful string. Rewind retains the stream end.
    for (const text of ['', '', 'ab', 'ab', 'π']) {
      raw.__jz_heap.value = initialHeap
      const oversized = k.memory.String('too long'), p = k.memory.String(text)
      start()
      throws(() => raw.string(oversized), /unreachable/, 'string size is checked before its length header is written')
      raw.string(p); ex.finish(); ex.rewind()
      is(ex.readString(), text, 'the complete string survives failed write → valid write → rewind')
      throws(() => ex.readString(), /unreachable/, 'string reader rejects a missing length header')
    }
    start(); ex.finish(); ex.rewind()
    throws(() => ex.readByte(), /unreachable/, 'zero-work checkpoint has no readable byte')
    start(); for (const b of [0, 0, 0, 128]) ex.byte(b); ex.finish(); ex.rewind()
    throws(() => ex.readString(), /unreachable/, 'UTF-16 byte length is checked before a 32-bit shift could wrap')
    for (const bytes of [[2, 0, 0, 0, 97], [2, 0, 0, 0, 97, 0, 98]]) {
      start(); for (const b of bytes) ex.byte(b); ex.finish(); ex.rewind()
      throws(() => ex.readString(), /unreachable/, 'a complete header followed by a partial character cannot read past the stream')
    }
  }
})

// A function's properties have no header slot to live in: they are keyed in
// the global property table, which `memory.reset()` returns to what init left
// (the snapshot sweep, wat/assemble/stdlib-pull.js). The table's one-slot
// cache holds 1 while empty: -1 would be the first function's own key.
test('reset: a function\'s init-time properties survive it, in a bundled module too', () => {
  if (onWasi()) return  // memory.reset is the js host's
  const single = `const f = (x) => x + 1\nf.tag = 'XYZ'\nconst get = () => { return f }\nexport let r = () => (f.tag === 'XYZ' ? 1 : 0) + (get() === f ? 10 : 0)`
  const modules = { './e.js': `class E { constructor(o = E.D) { this._o = o } self() { return E } }\nE.D = 'XYZ'\nconst f = (x) => x + 1\nf.n = 7\nconst get = () => { return f }\nexport { E, f, get }` }
  const bundled = `import { E, f } from './e.js'\nexport let r = () => (E.D === 'XYZ' ? 1 : 0) + (new E()._o === 'XYZ' ? 10 : 0) + f.n * 100`
  for (const [label, src, opts, want] of [['one module', single, {}, 11], ['bundled', bundled, { modules }, 711]]) {
    for (const optimize of levels(0, 2)) {
      const m = jz(src, { ...opts, optimize })
      for (let round = 0; round < 3; round++) { is(m.exports.r(), want, `${label}, O${optimize}, round ${round}`); m.memory.reset() }
    }
  }
})

// A field of an object the module made as it started, overwritten by a call
// with a value the call made, named after a reset memory the reset had freed:
// it read the next allocations, or trapped.
test('reset: an object made at start reads as it started, whatever a call stored into it', () => {
  if (onWasi()) return  // memory.reset is the js host's
  const show = `v => v === null ? 'null' : v === undefined ? 'undefined' : typeof v === 'object' ? 'object v=' + v.v + ' s=' + v.s : typeof v + ' ' + v`
  const made = `{ v: n, s: 'kept-' + n + '-zzzzzzzzzzzzzzzz' }`
  const cases = {
    'a slot by name': `const st = { cur: null, n: 1 }
      export function f(n) { st.cur = ${made}; st.n = n; return 1 }
      export let read = () => (${show})(st.cur)`,
    'a slot by a literal key': `const st = { cur: null }
      export function f(n) { st['cur'] = ${made}; return 1 }
      export let read = () => (${show})(st.cur)`,
    'a slot by a computed key': `const st = { cur: null }, k = ['cur']
      export function f(n) { st[k[0]] = ${made}; return 1 }
      export let read = () => (${show})(st.cur)`,
    'a slot of an object held in another': `const st = { in: { cur: 'start' } }
      export function f(n) { st.in.cur = ${made}; return 1 }
      export let read = () => (${show})(st.in.cur)`,
    'slots copied by Object.assign': `const st = { cur: null, other: 'start' }
      export function f(n) { Object.assign(st, { cur: ${made}, other: 'o' + n + 'zzzzzzzzzzzzzzzzzzz' }); return 1 }
      export let read = () => (${show})(st.cur) + ' ' + st.other`,
    'a field a method of its class stores': `class S { constructor() { this.cur = null } set(n) { this.cur = ${made} } }
      const st = new S()
      export function f(n) { st.set(n); return 1 }
      export let read = () => (${show})(st.cur)`,
    'a slot stored through a parameter': `const st = { cur: null }
      const put = (o, n) => { o.cur = ${made} }
      export function f(n) { put(st, n); return 1 }
      export let read = () => (${show})(st.cur)`,
    'a string a field accumulates': `const st = { s: 'start-of-a-string-too-long-to-pack' }
      export function f(n) { st.s += '-more-' + n; return 1 }
      export let read = () => st.s`,
  }
  const churn = `\nexport function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
  for (const [what, src] of Object.entries(cases)) for (const optimize of levels(0, 2, 3)) {
    const { exports: m, memory } = jz(src + churn, { optimize })
    const start = m.read()
    for (let round = 0; round < 3; round++) {
      m.f(7 + round); m.f(8 + round)
      ok(m.read() !== start, `${what}: round ${round} stored at O${optimize}`)
      memory.reset()
      m.churn(30)   // what the reset freed is taken again
      is(m.read(), start, `${what}: round ${round} reads as the module started at O${optimize}`)
    }
  }
})

// A call's first store of a round into an array made as the module started saves the array for
// the reset in a record the round's log holds (module/core/durable-log.js `__durable_arr_snap`).
// Run in a worker stopped at a limit.
test('reset: the record of an array a call first stores a number into is the round\'s, whatever frame stored it', () => {
  if (!onWasi()) {
    const healed = `let b = [2, 3, 5]
let s = 'bc'
export let w2 = () => { b[0] = b[0] + 2; s = s + 'x'; return 1 }
let keep = null
export let fill = () => { keep = [11, 12, 13, 14, 15, 16, 17, 18]; return keep.length }
export let read = () => b[0] * 100 + b[1] * 10 + b[2]`
    for (const optimize of levels(0, 2, 3, 'speed')) {
      const out = bounded({ src: healed, optimize, runs: [[['w2', []], ['fill', []], ['@reset', []], ['read', []]]] }, 60000)
      is(out.hung ? 'no answer' : out.results[0].join(' '), '1 8 reset 235', `w2(), fill(), memory.reset(), read() at ${optimize}`)
    }
  }
  const src = `let a = [7, 1, 5]
export let w1 = () => { a[0] = a[0] + 1; return 1 }
let b = [2, 3, 5]
let s = 'bc'
export let w2 = () => { b[0] = b[0] + 2; s = s + 'x'; return 1 }
let c = [4, 8, 4]
let o = { a: 4, b: 4 }
export let w3 = () => { c[0] = c[0] + 6; o = { a: 1, b: o.b + 1 }; return c[0] + c[1] + o.a + o.b }`
  const want = oracle(src), calls = [['w1', []], ['w2', []], ['w3', []], ['w3', []]]
  const expected = calls.map(([n]) => String(want[n]()))
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const out = bounded({ src, optimize, runs: [calls] }, 60000)
    is(out.hung ? `no answer at ${calls[out.hung[1]][0]}()` : out.results[0].join(' '), expected.join(' '), `w1(), w2(), w3(), w3() at ${optimize}`)
  }
})

// The record a store saves is the round's, whatever frame the store ran in:
// one that allocates and restores, a store a kernel makes (a key read as it
// runs, a receiver of no one layout), a value older than the call.
test('reset: what a store saved for it outlives the frame that stored', () => {
  if (onWasi()) return  // memory.reset is the js host's
  const show = `v => v === null ? 'null' : v === undefined ? 'undefined' : typeof v === 'object' ? 'object ' + v.length + ':' + v[0] : typeof v + ' ' + v`
  const cases = {
    'an argument': `const st = { cur: null, n: 1 }
      export function f(x, n) { const t = [n, n + 1, n + 2]; st.cur = x; return t.length }
      export let read = () => (${show})(st.cur)`,
    'a value an earlier call kept': `const st = { cur: null }
      let held = null
      export function f(x, n) { const t = [n, n + 1, n + 2]; if (n & 1) held = [n, n + 1, n + 2]; else st.cur = held; return t.length }
      export let read = () => (${show})(st.cur)`,
    'a key read as the store runs': `const st = { cur: null, n: 1 }, keys = ['cur', 'n']
      export function f(x, n) { const t = [n, n + 1, n + 2]; st[keys[0]] = x; return t.length }
      export let read = () => (${show})(st.cur)`,
    'a receiver of two layouts': `const a = { cur: null }, b = { cur: null, other: 2 }
      const put = (o, v) => { o.cur = v }
      export function f(x, n) { const t = [n, n + 1, n + 2]; put(n & 1 ? a : b, x); return t.length }
      export let read = () => (${show})(a.cur) + '|' + (${show})(b.cur)`,
    'a pattern over an argument': `const st = { cur: null }
      export function f(x, n) { const t = [n, n + 1, n + 2]; const [a, b] = x; st.cur = x; return (a | 0) + (b | 0) + t.length }
      export let read = () => (${show})(st.cur)`,
  }
  const churn = `\nexport function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
  for (const [what, src] of Object.entries(cases)) for (const optimize of levels(0, 2, 3)) {
    const { exports: m, memory } = jz(src + churn, { optimize })
    const start = m.read()
    for (let round = 0; round < 3; round++) {
      const js = oracle(src)   // a module back at its start
      for (let i = 1; i <= 4; i++) { is(m.f([i, round], i), js.f([i, round], i)); m.churn(10); is(m.read(), js.read(), `${what}: call ${i} of round ${round} at O${optimize}`) }
      memory.reset()
      m.churn(30)   // what the reset freed is taken again
      is(m.read(), start, `${what}: round ${round} reads as the module started at O${optimize}`)
    }
  }
})

// A number names no memory, and a store of one saves nothing: the call keeps
// nothing, and the field keeps the last it took through a reset, in an object
// the reset puts a field of back as well.
test('reset: a store of a number into an object made at start saves nothing', () => {
  if (onWasi()) return
  const src = `const st = { cur: 5, s: 'start' }, keys = ['cur', 's']
    export function f(x, n) { const t = [n, n + 1, n + 2]; st[keys[0]] = x; st.cur = n; return t.length }
    export let read = () => st.cur + st.s`
  const mixed = `const st = { count: 0, cur: null }
    export function f(x, n) { const t = [n, n + 1, n + 2]; st.count++; st.cur = x; st.count++; return t.length }
    export let read = () => st.count + ':' + (st.cur === null ? 'null' : st.cur.length)`
  for (const optimize of levels(0, 2, 3)) {
    const { exports: m, memory } = jz(src, { optimize })
    const kept = []
    for (let i = 0; i < 3; i++) { const used = memory.used; m.f(i, i); kept.push(memory.used - used) }
    is(kept.join(), '0,0,0', `O${optimize}`)
    is(m.read(), '2start')
    memory.reset()
    is(m.read(), '2start', `O${optimize}: the number stays through a reset`)
    const x = jz(mixed, { optimize })
    for (let round = 1; round <= 3; round++) {
      x.exports.f([1, 2, 3], 0); x.exports.f([1, 2], 0)
      is(x.exports.read(), round * 4 + ':2', `O${optimize}, round ${round}: both fields as the calls left them`)
      x.memory.reset()
      is(x.exports.read(), round * 4 + ':null', `O${optimize}, round ${round}: the count stays, the field that named the round's memory reads as before`)
    }
  }
})

test('reset: local object aliases retain undo records when they can name older storage', () => {
  if (onWasi()) return
  const holders = {
    branch: `let o = { cur: null }; if (n) o = st; o.cur = [n]`,
    capture: `let o = { cur: null }; const choose = () => { o = st }; choose(); o.cur = [n]`,
    factory: `const get = () => st; const o = get(); o.cur = [n]`,
    nested: `const o = { inner: st }; o.inner.cur = [n]`,
    shadow: `let o = { cur: null }; { const o = st; o.cur = [n] }; o.cur = [0]`,
  }
  for (const [name, holder] of Object.entries(holders)) for (const optimize of levels(0, 1, 2, 3)) {
    const src = `const st = { cur: null }
      export const put = n => { ${holder}; return n }
      export const read = () => st.cur === null ? -1 : st.cur[0]
      export const churn = n => { const a = new Float64Array(64); a.fill(n); return a[0] }`
    const m = jz(src, { optimize })
    for (let n = 1; n <= 3; n++) {
      is(m.exports.put(n), n)
      m.exports.churn(n)
      is(m.exports.read(), n, `${name} keeps the field before reset at O${optimize}`)
      m.memory.reset()
      m.exports.churn(100)
      is(m.exports.read(), -1, `${name} restores the field at O${optimize}`)
    }
  }
})

// A raw BigInt may have exactly a boxed pointer's bits. Reset must inspect
// only fields that received heap values, leaving neighboring raw cells alone.
test('reset: object undo records preserve neighboring raw BigInt fields', () => {
  if (onWasi()) return
  const initial = 9222386874436448256n
  const src = `const st = { cur: null, b: ${initial}n }
    export function f(n) { st.cur = [n]; return n }
    export function change() { st.b += 1n; return st.b }
    export function bigint() { return st.b }
    export function read() { return st.cur === null ? 0 : st.cur[0] }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const m = jz(src, { optimize })
    for (let round = 1; round <= 3; round++) {
      is(m.exports.f(round), round)
      is(m.exports.change(), initial + BigInt(round))
      m.memory.reset()
      is(m.exports.read(), 0)
      is(m.exports.bigint(), initial + BigInt(round), `raw bits survive reset at ${optimize}`)
    }
  }
})

// A module whose static data ends between the host allocator's pointer cell
// (HEAP.PTR_ADDR, layout.js) and HEAP.START (the exponentials' 1024-byte table,
// module/math/trig-tables.js EXP2_TAB, is the one such table) exports a heap of its
// own, so a host allocation leaves the data intact: it wrote its pointer over the
// table's last tail, and Math.exp moved by an ulp on 71 of these 400 arguments.
test('mem: a host allocation leaves static data up to HEAP.START intact', async () => {
  const { exports, memory, module } = instantiate(compile(`export let f = (a, o, n) => { for (let i = 0; i < n; i++) o[i] = Math.exp(a[i]) }
export let g = (x) => Math.exp(x)`))
  // the arguments that read the table's last entry, 2^(63/64)
  const xs = Array.from({ length: 400 }, (_, i) => (62.5 + i / 400) * Math.LN2 / 64)
  const before = xs.map(x => exports.g(x))
  const n = 4096, a = memory.Float64Array(new Float64Array(n).fill(0.5)), o = memory.Float64Array(new Float64Array(n))
  exports.f(a, o, n)
  memory.reset()
  memory.Float64Array(new Float64Array(n))
  const moved = xs.filter((x, i) => !Object.is(exports.g(x), before[i]))
  is(moved.length, 0, `exp after a host allocation differs at ${moved.slice(0, 3).join(', ')}`)
  ok(WebAssembly.Module.exports(module).some(e => e.name === '__jz_heap'), 'the module keeps its heap pointer in a global of its own')
})
