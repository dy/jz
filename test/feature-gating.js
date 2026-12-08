// Feature gating: verify ctx.linkDemand.* (the DEMAND stratum — external,
// typedarray, set, map, closure, f16, clamped) flips on iff usage/producer site
// fires, and off-state code omits the gated imports/branches. WAT-level
// inspection — each probe asserts specific symbols present/absent. Test names
// below keep the pre-extraction "features.X" label — same behavior, same gate,
// just relocated on ctx.
import test from 'tst'
import { is, ok, any } from 'tst/assert.js'
import { onWasi, onKernel } from './_matrix.js'
import { compile, funcWat } from './util.js'

// Feature gating asks: did jz pull this stdlib in? watr's `inlineOnce` +
// `treeshake` then folds + erases helpers whose only caller has been inlined,
// so a presence-check on `(func $__set_add)` would conflate "jz didn't pull
// the stdlib" with "watr inlined & GC'd it." Compile without watr's post-pass.
const wat = (code, opts = {}) =>
  compile(code, { ...opts, wat: true, optimize: { ...opts.optimize, watr: false } })
const hasImport = (w, name) => new RegExp(`\\(import [^)]*"${name}"`).test(w)
const hasDef = (w, name) => new RegExp(`\\(func \\$${name}\\b`).test(w)
const hasCall = (w, name) => new RegExp(`\\(call \\$${name}\\b`).test(w)

// features.external

test('features.external OFF: pure scalar — no __ext_* imports', () => {
  const w = wat(`export let f = (x) => x + 1`)
  is(hasImport(w, '__ext_get'), false)
  is(hasImport(w, '__ext_has'), false)
  is(hasImport(w, '__ext_set'), false)
  is(hasImport(w, '__ext_call'), false)
  is(hasImport(w, '__ext_prop'), false)
  is(hasImport(w, '__ext_method'), false)
  is(hasImport(w, '__ext_invoke'), false)
})

test('features.external OFF: schema object — no __ext_* imports', () => {
  const w = wat(`export let f = () => { let p = {x:1, y:2}; return p.x + p.y }`)
  is(hasImport(w, '__ext_get'), false)
  is(hasImport(w, '__ext_set'), false)
})

test('features.external ON: erased indexable .length may be an external array-like', () => {
  if (onWasi()) return
  // An export used only as a numeric array-like takes the typed boundary
  // contract: the wrapper normalizes any host array-like (externals included)
  // to a Float64Array before the call, so the body needs no host read.
  const typed = wat(`export let s = (a) => {
    let t = 0
    for (let i = 0; i < a.length; i++) t += a[i]
    return t
  }`)
  is(hasImport(typed, '__ext_get'), false)
  // Handed a value the module kept from the host, the receiver stays erased and
  // may be an external array-like: the host read is present. (A value another
  // export forwards is that export's own argument, which its wrapper normalizes;
  // the module's call goes to a copy of the function, typed by what it is handed.)
  const w = wat(`export let s = (a) => {
    let t = 0
    for (let i = 0; i < a.length; i++) t += a[i]
    return t
  }
  let held = null
  export let keep = (x) => { held = x }
  export let g = () => s(held)`)
  is(hasImport(w, '__ext_get'), true)
  is(hasImport(w, '__ext_has'), false)
})

test('features.external ON: untyped .prop read — __ext_get import present', () => {
  if (onWasi()) return  // wasi: external object
  const w = wat(`export let f = (o) => o.x`)
  is(hasImport(w, '__ext_get'), true)
})

test('features.external: computed reads use receiver facts, not previous demand', () => {
  for (const expr of ['o[k]', 'o?.[k]']) {
    const w = wat(`export function f(o,k){return ${expr}}`)
    is(hasImport(w, '__ext_get'), !onWasi(), expr)
  }
  for (const init of ['{a:7}', 'new Float64Array([3,5])']) {
    const w = wat(`export function f(k){const o=${init};return o[k]}`)
    is(hasImport(w, '__ext_get'), false, init)
  }
  const numeric = wat(`export function f(a){let s=0;for(let i=0;i<a.length;i++)s+=a[i];return s}`)
  is(hasImport(numeric, '__ext_get'), false, 'numeric array boundary stays internal')
  const closed = wat(`export function f(){return /abc/.exec('xabcy')[0]}`)
  is(hasImport(closed, '__ext_get'), false, 'closed program has no host ingress')
  const again = wat(`export function f(o,k){return o[k]}`)
  is(hasImport(again, '__ext_get'), !onWasi(), 'ingress facts reset for the next compile')
})

test('features.external ON: untyped ?.prop read — __ext_get import present', () => {
  if (onWasi()) return  // wasi: external object
  // `?.` on an unknown receiver delegates to the SAME emitPropAccess arm the
  // plain `.` read uses (module/core.js) — same demand, same import. `o` itself
  // may BE the PTR.EXTERNAL host object reaching in through this very read, no
  // other access needed to put "externals in play" first (an exported function's
  // own untyped parameter is exactly this — see test/objects.js's marshalled-arg
  // regression).
  const w = wat(`export let f = (o) => o?.x`)
  is(hasImport(w, '__ext_get'), true)
})

test('features.external ON: untyped .prop write — __ext_set import present', () => {
  if (onWasi()) return  // wasi: external object
  const w = wat(`export let f = (o, v) => { o.x = v }`)
  is(hasImport(w, '__ext_set'), true)
})

test('features.external ON: untyped method call captures and invokes a host member', () => {
  if (onWasi()) return  // wasi: external object
  const w = wat(`export let f = (o) => o.m()`)
  is(hasImport(w, '__ext_method'), true)
  // no argument, or primitives alone, go inline; others in an array
  is(hasImport(w, '__ext_invoke_inline'), true)
  is(hasImport(wat(`export let f = (o) => o.m({ a: 1 })`), '__ext_invoke'), true)
})

test('features.external ON: HOST_GLOBALS reference — __ext_get import present', () => {
  if (onWasi()) return  // wasi: host import
  const w = wat(`export let f = () => globalThis.foo`)
  is(hasImport(w, '__ext_get'), true)
})

// Stdlib factory collapse (EXTERNAL off → shorter bodies)

test('features.external OFF: __dyn_get_any factory collapses (no __ext_get call in body)', () => {
  // Need __dyn_get_any in output but without EXTERNAL arm — force via `?.prop` on dyn-type var
  const w = wat(`export let f = () => {
    let a = [1,2,3]
    return a.x
  }`)
  if (hasDef(w, '__dyn_get_any')) {
    // body must not call __ext_get when external is off
    const body = w.match(/\(func \$__dyn_get_any[\s\S]*?\)\s*(?=\(func|\(export|\(start|$)/)[0]
    is(/__ext_get/.test(body), false)
  }
})

test('features.external ON: __dyn_get_any_t factory has EXTERNAL arm', () => {
  if (onWasi()) return  // wasi: external object
  // Literal key `.x` folds the FNV hash at compile time → prehashed `_h` variant.
  const w = wat(`export let f = (o) => o.x`)
  ok(hasDef(w, '__dyn_get_any_t_h'))
  const body = w.match(/\(func \$__dyn_get_any_t_h[\s\S]*?\)\s*(?=\(func|\(export|\(start|$)/)[0]
  is(/__ext_get/.test(body), true)
})

test('organic hash gating OFF: scalar-only — no hash substrate', () => {
  const w = wat(`export let f = (x) => x + 1`)
  is(hasDef(w, '__hash_get'), false)
  is(hasDef(w, '__hash_set'), false)
  is(hasDef(w, '__dyn_get'), false)
  is(hasDef(w, '__dyn_set'), false)
  is(hasDef(w, '__str_hash'), false)
})

test('organic hash gating ON: JSON.parse pulls schema substrate', () => {
  // KERNEL DEBT (2026-07-21a, BindingId wave): the kernel compiles
  // `JSON.parse(stringParam)` to the undefined stub — literal-arg parse and
  // every other namespace work; the divergence is isolated to STRING-PARAM
  // inference (same class as the preset-table skip in booleans.js).
  // Burn down with the string-param differential; do not widen this skip.
  if (onKernel()) return
  // JSON.parse builds OBJECT pointers via a runtime schema cache (__jp_obj
  // routes through __jp_schema_get); previously it emitted HASH and pulled
  // __hash_set_local. The schema substrate is what gets exercised now.
  const w = wat(`export let f = (s) => JSON.parse(s)`)
  ok(hasDef(w, '__jp_schema_get'))
})

test('array grow: plain push does not pull dynamic prop mover', () => {
  const w = wat(`export let f = () => {
    let a = []
    for (let i = 0; i < 8; i++) a.push(i)
    return a.length
  }`)
  ok(hasDef(w, '__arr_grow_known'))
  is(hasDef(w, '__dyn_move'), false)
  is(hasDef(w, '__ihash_set_local'), false)
})

test('array grow: dynamic props keep mover when arrays can grow', () => {
  const w = wat(`export let f = () => {
    let a = []
    a.name = 7
    for (let i = 0; i < 8; i++) a.push(i)
    return a.name
  }`)
  ok(hasDef(w, '__arr_grow_known'))
  ok(hasDef(w, '__dyn_move'))
})

test('organic regex gating OFF: scalar-only — no regex stdlibs', () => {
  const w = wat(`export let f = (x) => x + 1`)
  is(hasDef(w, '__regex_new'), false)
  is(hasDef(w, '__regex_exec'), false)
})

test('organic regex gating ON: regex literal pulls regex stdlibs', () => {
  const w = wat(`export let f = (s) => s.match(/a/)`)
  ok(/regex/i.test(w))
})

test('organic json gating OFF: scalar-only — no JSON stdlibs', () => {
  const w = wat(`export let f = (x) => x + 1`)
  is(hasDef(w, '__json_stringify'), false)
  is(hasDef(w, '__jp_val'), false)
})

test('organic json gating ON: JSON.stringify pulls json stdlibs', () => {
  const w = wat(`export let f = (x) => JSON.stringify(x)`)
  ok(/__json_|__js_/.test(w))
})

// TypedArrays don't have dedicated __typed_* stdlibs — they compile to raw
// f64.load/f32.load/etc. at header-offset addresses.

test('features.set OFF: scalar-only — no set stdlibs', () => {
  const w = wat(`export let f = (x) => x + 1`)
  is(hasDef(w, '__set_add'), false)
  is(hasDef(w, '__set_has'), false)
})

test('features.set ON: new Set pulls set stdlibs', () => {
  const w = wat(`export let f = () => { let s = new Set(); s.add(1); return s.has(1) }`)
  ok(hasDef(w, '__set_add'))
  ok(hasDef(w, '__set_has_h'))   // literal key 1 → prehashed probe (no __map_hash per access)
})

test('collection: literal keys prehash; probes bit-eq before the equality call', () => {
  // #1 prehash: a literal Map/Set key folds its hash at compile time → the `_h` probe, so
  // there is NO per-access __map_hash. Unicode keys are covered by the correctness suite.
  const g = wat(`export let f = (m) => m.get('k')`)
  ok(hasDef(g, '__map_get_h'))
  is(hasDef(g, '__map_hash'), false)
  const h = wat(`export let f = (m) => m.has('k')`)
  ok(hasDef(h, '__map_has_h'))
  is(hasDef(h, '__map_hash'), false)
  const flat = g.replace(/\s+/g, ' ').replace(/ \)/g, ')')
  // Local reuse may rename the slot address; its key word is still compared before the call.
  ok(/\(i64\.eq \(i64\.load offset=8 \(local\.(get|tee) \$[^\s()]+\b/.test(flat))
  ok(flat.includes('(then (i32.const 1)) (else (call $__same_value_zero') ||
    /\(br_if \$\S+ \(i32\.eqz \(call \$__same_value_zero\b/.test(flat) ||
    /\(br_if (\$\S+) \(i64\.eq \(i64\.load offset=8 \(local\.get \$[^\s()]+\)\) \(local\.get \$[^\s()]+\)\)\) \(br_if \1 \(call \$__same_value_zero\b/.test(flat))
})

test('collection: proven runtime string keys bypass generic hash dispatch', () => {
  const w=wat(`function probe(m,s,k){const key='field'+k;return m.get(key)+m.has(key)+s.has(key)}
    export function f(k){return probe(new Map(),new Set(),k)}`,{optimize:{sourceInline:false}})
  const body=funcWat(w,'probe')
  // (a present table's probe of a string takes the string form, which hashes the content itself: module/collection/forms.js)
  for(const name of ['__map_get','__map_has','__set_has'])ok(hasCall(body,name+'_h')||hasCall(body,name+'_os'),name)
  ok(hasCall(body,'__str_hash')||hasDef(w,'__ord_probe_s')||/\(func \$__map_get_os\b[^]*?call \$__str_hash\b/.test(w),'__str_hash')
  is(hasCall(body,'__map_hash'),false,'string proof removes the generic hash dispatcher')
  is(hasCall(w,'__map_hash'),false,'and so does every probe it calls')
})

test('features.map OFF: scalar-only — no map stdlibs', () => {
  const w = wat(`export let f = (x) => x + 1`)
  is(hasDef(w, '__map_get'), false)
  is(hasDef(w, '__map_set'), false)
})

test('features.map ON: new Map pulls map stdlibs', () => {
  const w = wat(`export let f = () => { let m = new Map(); m.set('k', 1); return m.get('k') }`)
  ok(hasDef(w, '__map_set'))
  ok(hasDef(w, '__map_get_h'))   // literal key 'k' → prehashed probe (no __map_hash per access)
})

// No GC → weakness is unobservable, so WeakMap/WeakSet rename to Map/Set in default
// mode (jzify canonSymbols — pure sugar, the core never sees the Weak ctors): they
// route through the very same stdlib (and so also accept primitive keys). strict
// skips jzify and rejects them in prepare — see test/errors.js.
test('WeakMap folds to Map: new WeakMap pulls map stdlibs', () => {
  const w = wat(`export let f = () => { let m = new WeakMap(); m.set('k', 1); return m.get('k') }`)
  ok(hasDef(w, '__map_set'))
  ok(hasDef(w, '__map_get_h'))   // literal key 'k' → prehashed probe
})

test('WeakSet folds to Set: new WeakSet pulls set stdlibs', () => {
  // bare `new WeakSet` (no parens) — the rename covers both ctor AST shapes
  const w = wat(`export let f = () => { let s = new WeakSet; s.add(1); return s.has(1) }`)
  ok(hasDef(w, '__set_add'))
  ok(hasDef(w, '__set_has_h'))   // literal key 1 → prehashed probe
})

test('alloc:false omits allocator helper exports', () => {
  if (onKernel()) return  // kernel: host {alloc:false} option doesn't reach the single-source self-compile
  // A genuinely-allocating array (dynamic push) — a const `[1,2,3]` whose only use is
  // `.length` now folds to the constant 3, leaving nothing on the heap, so it no longer
  // exercises the allocator this test is about.
  const src = `export let f = (n) => {
    let a = []
    for (let i = 0; i < n; i++) a.push(i)
    return a.length
  }`
  const w = wat(src, { alloc: false })
    is(/\(export "__jz_alloc"/.test(w), false)
    is(/\(export "__jz_clear"/.test(w), false)
    ok(/\(memory/.test(w))
})

// A module that asks the host for values is handed strings by it, which the host writes at the
// heap's top: with the top hidden the host wrote them at its own notion of it, where the module
// allocates. A fasta's lines built in a host Buffer and read back as strings answered a wrong
// checksum in the bench's build (`alloc: false`), another at each level.
test('alloc:false keeps the heap top where the module asks the host for values', async () => {
  if (onKernel() || onWasi()) return
  const src = `let h = 0
const put = (c) => { h = Math.imul(h ^ c, 16777619) }
const con = { log: (...args) => { const s = args.join(' ') + '\\n'; for (let i = 0; i < s.length; i++) put(s.charCodeAt(i)) } }
function repeat(n, seq) {
  var len = seq.length, k = 0, buf = Buffer.allocUnsafe(61)
  while (n > 0) {
    var m = n < 60 ? n : 60
    for (var i = 0; i < m; i++) { buf[i] = seq.charCodeAt(k); k++; if (k === len) k = 0 }
    con.log(buf.toString('ascii', 0, m))
    n -= m
  }
}
export let f = (n) => { h = 7; con.log('>ONE'); repeat(n, 'GGCCGGGCGCGGTGGCTCACGCCTGTAATCCCAGCACTTTGGGAGGCCGAGGCGGGCGGATCACCTGAGGTCAGGAGTTCGAGACCAGCC'); return h }`
  const { instantiate } = await import('../interop.js')
  const want = (await import('./util.js')).oracle(src)
  for (const optimize of [false, 'speed']) {
    const built = compile(src, { host: 'js', optimize, alloc: false })
    ok(WebAssembly.Module.exports(new WebAssembly.Module(built)).some(e => e.name === '__jz_heap'), `${optimize}: the heap top is the host's to read`)
    const { exports } = instantiate(new WebAssembly.Module(built), {})
    for (const n of [60, 4000, 40000]) is(exports.f(n), want.f(n), `${optimize}: f(${n})`)
  }
  // a module that asks the host nothing keeps its top to itself
  const own = compile(`export let f = (n) => { let a = []; for (let i = 0; i < n; i++) a.push(i); return a.length }`, { alloc: false })
  ok(!WebAssembly.Module.exports(new WebAssembly.Module(own)).some(e => e.name === '__jz_heap'), 'no host values: no top exported')
})

// __arr_grow_known's callers (__arr_push1, __arr_set_length, inline-len array store) have
// already proven the receiver ARRAY — same contract as __arr_idx_known vs __arr_idx.
test('__arr_grow_known: proven-ARRAY grow skips the generic __ptr_offset call', () => {
  if (onKernel()) return  // self-compile kernel codegen shape differs; in-process leg owns this
  // Was a single exported `f`'s own bare parameter (`(a) => { a.push(1); ... }`)
  // — its ONLY "proof" that `a` was ARRAY came from src/compile/infer.js's
  // methodEvidence source treating `.push` usage alone as certain (fix/
  // param-mutation-propagation found that unsound: a plain OBJECT/HASH value can
  // own a same-named closure property, so `.push` usage no longer induces ARRAY).
  const w = wat(`const g = (a) => { a.push(1); return a.length }; export const h1 = () => g([1]); export const h2 = () => g([2, 3])`)
  const body = w.match(/\(func \$__arr_grow_known\b[\s\S]*?\n  \)/)?.[0] || ''
  ok(body, 'expected __arr_grow_known to be emitted')
  is(hasCall(body, '__ptr_offset_fwd'), true)  // ARRAY still needs the forwarding chase
  is(/\(call \$__ptr_offset\b(?!_fwd)/.test(body), false, 'known-ARRAY grow should skip the generic tag-dispatch helper')
})

test('__arr_grow: defensive (unproven receiver) grow still calls generic __ptr_offset', () => {
  if (onKernel()) return
  // .unshift() routes through the defensive __arr_grow (not _known) — see arrayGrowDeps.
  // (level 2's form: the default inlines the offset's fast path into the helper)
  const w = wat(`export let f = (a, x) => { a.unshift(x); return a.length }`, { optimize: { level: 2 } })
  const body = w.match(/\(func \$__arr_grow\b[\s\S]*?\n  \)/)?.[0] || ''
  ok(body, 'expected __arr_grow to be emitted')
  is(/\(call \$__ptr_offset\b(?!_fwd)/.test(body), true, 'defensive grow (unproven receiver) must keep the generic tag-dispatch call')
})

test('features.closure OFF: no arrows — no closure table', () => {
  const w = wat(`export let f = (x) => x + 1`)
  // Single exported arrow is emitted as a plain wasm func, not a closure
  is(/\(table \d+ funcref\)/.test(w), false)
})

test('features.closure ON: first-class function — closure table present', () => {
  const w = wat(`
    export let apply = (fn, x) => fn(x)
    export let f = () => apply((y) => y * 2, 5)
  `)
  ok(/\(table[\s\S]*?funcref/.test(w))
})

// Runtime autowiring: passing a JS object to exported fn

test('autowire: JS object passed to exported fn reads via EXTERNAL', async () => {
  if (onWasi()) return  // wasi: external object / js-object arg
  // features.external must be on at compile time (untyped .prop triggers it),
  // and runtime wraps the JS object as EXTERNAL.
  const jz = (await import('../index.js')).default
  const { getProp } = jz(`export let getProp = (o) => o.nodeType`).exports
  is(getProp({ nodeType: 1 }), 1)
})

test('autowire: JS object method call via __ext_call', async () => {
  if (onWasi()) return  // wasi: external object / js-object arg
  const jz = (await import('../index.js')).default
  const { callMe } = jz(`export let callMe = (o) => o.greet('world')`).exports
  const obj = { greet(n) { return 'hi ' + n } }
  is(callMe(obj), 'hi world')
})

// A module whose own code touches no memory still takes host objects and gets any value back
// from their methods (a long string, the object itself): it keeps the memory the boundary
// codec carries those in (wat/assemble/stdlib-pull.js hostOps). It had one only while the
// TypeError of a call of a non-function was built on the heap.
test('autowire: a module that only calls a host object\'s methods exchanges any value with it', async () => {
  if (onWasi()) return  // wasi: external object / js-object arg
  const jz = (await import('../index.js')).default
  const obj = { greet(n) { return 'hello, ' + n }, self() { return this }, list() { return [1, 2, 3] } }
  const host = { o: () => obj }
  for (const optimize of [false, true, 'size', 'speed']) {
    is(jz(`export let f = (o) => o.greet('world')`, { optimize }).exports.f(obj), 'hello, world', `a long string, ${optimize}`)
    is(jz(`export let f = (o) => o.greet(5)`, { optimize }).exports.f(obj), 'hello, 5', `a number argument, ${optimize}`)
    is(jz(`export let f = (o) => o.self()`, { optimize }).exports.f(obj), obj, `the receiver, ${optimize}`)
    is(jz(`export let f = (o) => o.list()`, { optimize }).exports.f(obj), [1, 2, 3], `a list, ${optimize}`)
    is(jz(`import { o } from 'host'\nexport let f = () => o().greet('x')`, { optimize, imports: { host } }).exports.f(), 'hello, x', `on an import's result, ${optimize}`)
  }
})

test('autowire: JS object .prop write goes through __ext_set', async () => {
  if (onWasi()) return  // wasi: external object / js-object arg
  const jz = (await import('../index.js')).default
  const { setIt } = jz(`export let setIt = (o, v) => { o.x = v }`).exports
  const o = { x: 0 }
  setIt(o, 42)
  is(o.x, 42)
})
