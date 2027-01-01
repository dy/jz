// Frame effects (src/compile/analyze/frame-effects.js) and the arena rewind
// they gate (src/optimize/arena-rewind.js). A rewind restores the heap pointer
// at return; it is sound only when no allocation made during the call outlives
// the frame. An escape lowers the escape flag, where it runs, to the address
// it wrote into, and a frame restores when the flag stands at or above its own
// mark: what was written into is the frame's own, and goes with it.
import { LOOP } from '../layout.js'
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { resetTape, fromWat, toWat } from '../src/ir/tape.js'
import { arenaRewind } from '../src/optimize/arena-rewind.js'
import { listedBuiltin, transitiveFrameEffects } from '../src/compile/analyze/frame-effects.js'
import { includeAllMods } from '../src/autoload.js'
import { ctx } from '../src/ctx.js'
import { levels, onKernel, onWasi, belowOpt, stressed } from './_matrix.js'
import { oracle, compileInProcess, jz, compile, funcWat } from './util.js'
import { bounded } from './_bounded.js'

const TAPE = { optimize: { watr: false } }   // the pass's own output, before watr folds dead allocations away
const rewinds = (src, opts = {}) => /heap_save/.test(funcWat(compile(src, { wat: true, ...TAPE, ...opts }), 'f'))
// A frame that restores the heap only on a call no escape site ran in.
const flagged = (src, opts = {}) => /esc_save/.test(funcWat(compile(src, { wat: true, ...TAPE, ...opts }), 'f'))
const whyNot = (src, opts = {}) => { const why = []; compile(src, { ...TAPE, ...opts, whyNotRewind: (n, r) => why.push([n, r]) }); return why.find(([n]) => n === '$f')?.[1] ?? null }
// Heap growth over `calls` calls of `call`, after `settle` calls that make first-call state.
const growth = (memory, call, calls = 200, settle = 1) => { for (let i = 0; i < settle; i++) call(); const used = memory.used; for (let i = 0; i < calls; i++) call(); return memory.used - used }
// Each `(loop …)` span of a body, by its parentheses. Not the names of its
// locals, which the temp pool hands to later values too.
const ESC_CHECK = /\$__esc|\(global\.get \$__heap\)/
const loopSpans = (wat) => [...wat.matchAll(/\(loop/g)].map(({ index }) => { let d = 0, j = index; do { d += wat[j] === '(' ? 1 : wat[j] === ')' ? -1 : 0; j++ } while (d > 0); return wat.slice(index, j) })

test('frame effects: census scratch survives nested walks, errors and changed programs', () => {
  if (onKernel()) return
  const src = `let kept;
    export function f(n) { const a=[]; const add=()=>a.push(n); add(); kept=a; return a[0] }
    export function clean(n) { let s=0; for(let i=0;i<n;i++){const a=new Float64Array(i);s+=a.length} return s }`
  compileInProcess(src, { optimize: { level: 2, sourceInline: false } })
  const funcs = ctx.funcs.list, summary = ctx.summary
  const facts = result => [...result].map(([name, f]) => [name, f.writesOuter, f.arenaUnsafe,
    f.keeps, f.flagged, f.unsited, f.allocates, f.callsUnknown, [...f.callees], [...f.sites],
    [...f.loops], [...f.freshObjects ?? []]])
  const retained = transitiveFrameEffects(funcs), expected = facts(retained)
  let nested = false
  ctx.summary = { ...summary, at(scope) {
    const view = summary.at(scope)
    return { ...view, kindOfExpr(n) {
      if (!nested) {
        nested = true
        is(facts(transitiveFrameEffects(funcs)), expected, 'nested census has independent scratch')
      }
      return view.kindOfExpr(n)
    } }
  } }
  try { is(facts(transitiveFrameEffects(funcs)), expected, 'outer census resumes after the nested walk') }
  finally { ctx.summary = summary }
  ok(nested, 'the query reentered an active census')
  ctx.summary = { ...summary, at() { return { kindOfExpr() { throw Error('census probe') } } } }
  try { throws(() => transitiveFrameEffects(funcs), /census probe/, 'query errors release census scratch') }
  finally { ctx.summary = summary }
  is(facts(transitiveFrameEffects(funcs)), expected, 'A repeats after a failed census')
  compileInProcess('export const f=n=>n+1')
  transitiveFrameEffects(ctx.funcs.list)
  is(facts(retained), expected, 'B preserves published facts from A')
  is(transitiveFrameEffects([]).size, 0, 'empty function list has no effects')
  compileInProcess(src, { optimize: { level: 2, sourceInline: false } })
  is(facts(transitiveFrameEffects(ctx.funcs.list)), expected, 'A repeats after B and an empty census')
})

test('frame effects: planning omits loop proofs without changing function effects', () => {
  if (onKernel()) return
  const src = `let kept = 0;
    function touch(n) { kept = n }
    function pure(n) { const a = new Float64Array(n); return a.length }
    export function clean(n) { let s = 0; for (let i=0;i<n;i++) s += pure(i); return s }
    export function write(n) { for (let i=0;i<n;i++) touch(i); return kept }
    export function callback(f, n) { for (let i=0;i<n;i++) f?.(i) }
    export function accessor(n) { const o = {get x(){touch(n);return n}}; return o.x }`
  compileInProcess(src, { optimize: { level: 2, sourceInline: false } })
  const full = transitiveFrameEffects(ctx.funcs.list), planning = transitiveFrameEffects(ctx.funcs.list, null, false)
  is([...planning.keys()], [...full.keys()], 'both modes cover the same functions')
  for (const [name, f] of full) {
    const p = planning.get(name)
    for (const key of ['writesOuter', 'callsUnknown', 'runsAccessor', 'allocates', 'arenaUnsafe', 'keeps', 'flagged', 'unsited'])
      is(p[key], f[key], `${name}: ${key}`)
    is([...p.callees], [...f.callees], `${name}: direct call edges`)
    is(p.loops.size, 0, `${name}: planning requests no iteration proof`)
  }
  ok(full.get('clean').loops.size > 0, 'the final census still proves the allocating loop can rewind')
  ok(planning.get('write').writesOuter, 'transitive outer writes remain visible')
  ok(planning.get('callback').callsUnknown, 'an optional callback retains unknown effects')
  ok(planning.get('accessor').runsAccessor, 'implicit calls remain visible')
})

test('frame effects: delete operand calls and key conversion retain published storage', () => {
  for (const operation of ['delete out[key]', 'delete receiver()[key]', 'delete out[makeKey()]']) {
    const src=`let kept;
      function save(n){kept=new Float64Array([n,n+1])}
      export function f(mode){const out={x:1};
        const key=${operation.includes('receiver()') ? "mode?'missing':'x'" : "{toString(){save(mode+7);if(mode===2)throw 7;return 'x'}}"};
        function receiver(){save(mode+17);return out}
        function makeKey(){save(mode+27);return 'x'}
        try{${operation};return out.x}catch(e){return e}}
      export function churn(n){return new Float64Array(n).length}
      export function peek(i){return kept[i]}`
    for (const optimize of levels(0,1,2,3,'size')) {
      const got=jz(src,{optimize}).exports, want=oracle(src)
      for (const mode of [0,0,1,2,0,2]) {
        is(got.f(mode),want.f(mode),`${operation} O${optimize}, ${mode}`)
        got.churn(128)
        is(got.peek(0),want.peek(0),'published first element survives churn')
        is(got.peek(1),want.peek(1),'published second element survives churn')
      }
    }
  }
})

// A delete's site names the object it deletes from, `box.c` of `delete box.c[k]`, as the census
// reads it (a delete as prepared is ['delete', receiver, key]). The emitter read it as a member and
// named `box`: a local record held as its fields' locals has no such name, and the module was
// refused ("'box' is not in scope"); one held whole had its flag lowered by the wrong object.
test('frame effects: a delete through a member names the object it deletes from', () => {
  const src = `export const f = (k) => { const box = { c: { a: 1, b: 2 } }; delete box.c[k]; return Object.keys(box.c).join() }
export const g = (k) => { const box = { c: [1, 2, 3] }; delete box.c[k]; return box.c.length + (box.c[k] === undefined ? 10 : 0) }
export const h = (k) => { const box = { c: { d: { a: 1 } } }; delete box.c.d[k]; return Object.keys(box.c.d).length }
const kept = { c: { a: 1, b: 2 } }
export const m = (k) => { const box = { c: kept.c }; delete box.c[k]; return Object.keys(kept.c).join() }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize }).exports, want = oracle(src)
    is([got.f('a'), got.g(1), got.h('a'), got.m('b')].join(' '), [want.f('a'), want.g(1), want.h('a'), want.m('b')].join(' '), `O${optimize}`)
  }
})

// A store's site names its receiver, and one held as its fields' locals (a literal, a tuple call's
// result, where nothing else names it) has no such name: the store writes a local and there is
// no flag to lower. The module was refused ("'a' is not in scope") where the value stored could
// be a pointer: a bare parameter below the level that proves it a Number.
test('frame effects: a store into a binding held as its fields\' locals lowers no flag', () => {
  const src = `const mka = () => [1, 2, 3, 4]
const mko = () => ({ p: 1, q: 2 })
const id = (v) => v
export const st1 = (x) => { const a = mka(); a[0] = x; return 7 }
export const st2 = (x) => { const a = mka(); a[0] = x; return a[0] + a[1] }
export const st3 = (x) => { const a = [1, 2, 3, 4]; a[0] = x; return a[0] + a[3] }
export const st4 = (x) => { const o = { p: 1, q: 2 }; o.p = x; return o.p + o.q }
export const st5 = (x) => { const o = mko(); o.p = x; return o.p + o.q }
export const st6 = (x) => { const o = { p: 1, q: 2 }; o['q'] = x; return o.p + o.q }
export const st7 = (x) => { const a = mka(); a[1] = id(x); return a[1] }
export const st8 = (x) => { const a = mka(); const y = [x, x]; a[2] = y; return a[2][1] + a[0] }
export const st9 = (x) => { const o = { p: 1, q: 2 }; const y = { r: x }; o.p = y; return o.p.r + o.q }
export const st10 = (x) => { const a = [1, 2, 3, 4]; let s = 0; for (let i = 0; i < 3; i++) { a[1] = x; s += a[1] + i } return s }
export const st11 = (x) => { const a = mka(); a[0] = a[1] = x; return a[0] + a[1] }
export const st12 = (x) => { const a = mka(); a[3] ??= x; a[0] ||= x; return a[3] + a[0] }
export const st13 = (x) => { const a = mka(); a[0] += x; a[1]++; return a[0] + a[1] }
export const st14 = (x) => { const o = { p: null, q: 2 }; o.p = [x]; return o.p[0] + o.q }`
  const want = oracle(src)
  for (const optimize of levels(0, 1, 2, 3)) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](3), want[name](3), `${name} at O${optimize}`)
  }
})

test('frame effects: optional mutations retain grown collection storage', () => {
  for (const [init, method, args, size, read] of [
    ['new Set()', 'add', 'k', 'size', 'has(k)'],
    ['new Map()', 'set', 'k,k+1', 'size', 'get(k)'],
    ['[]', 'push', 'k', 'length', 'at(k)'],
  ]) for (const call of [
    `state.items?.${method}(${args})`, `state.items.${method}?.(${args})`, `state.items?.${method}?.(${args})`,
    `state.items?.[method](${args})`, `state.items[method]?.(${args})`, `state.items?.[method]?.(${args})`,
    `(state.items?.${method})(${args})`, `(state.items?.[method])(${args})`, `(state.items?.[method])?.(${args})`,
  ]) {
    const source = `const state={items:${init}}, method="${method}";
      export function add(k){${call}}
      export function size(){return state.items.${size}}
      export function read(k){return state.items.${read}}
      export function churn(n){const a=new Float64Array(n);a[0]=3;return a[0]}`
    for (const optimize of [{ level: 1, arenaRewind: true }, ...levels(2, 3)]) {
      const { exports: m } = jz(source, { optimize }), ref = oracle(source)
      for (let i = 0; i < 40; i++) {
        m.add(i); ref.add(i)
        m.churn(100)
        is(m.size(), ref.size(), `${call}: count survives scratch allocation, ${i}`)
        is(m.read(i), ref.read(i), `${call}: latest value survives scratch allocation, ${i}`)
      }
    }
  }
})

test('frame effects: array length coercion does not retain local storage', () => {
  const source = `let saved = null
    export function f(n) { const a = new Array(8).fill(1), key = n >= 0 ? 'length' : 'x'; a[key] = n; return a.length }
    export function keep(n) {
      const a = [], key = n >= 0 ? 'length' : 'x'
      a[key] = { valueOf() { saved = [n, n + 1]; return n } }
      return a.length
    }
    export function read() { return saved[1] }
    export function churn(n) { return new Float64Array(n).length }`
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(source, { optimize }), ref = oracle(source)
    for (const n of [0, 2, 8, 40, -1]) {
      is(m.f(n), ref.f(n), `dynamic property at ${n}, O${optimize}`)
      is(growth(memory, () => m.f(n), 20), 0, `local resize releases its storage at ${n}, O${optimize}`)
    }
    for (const n of [2, 40]) {
      is(m.keep(n), ref.keep(n), `coercing length at O${optimize}`)
      m.churn(1024)
      is(m.read(), ref.read(), 'coercion still retains the allocation it publishes')
    }
  }
})

test('frame effects: SIMD registers do not escape, but their argument calls do', () => {
  const plain = `export function f(x) { const v=f32x4.splat(x); return f32x4.lane(f32x4.add(v,v),0) }`
  if (!onKernel()) ok(!funcWat(compile(plain, { wat: true, ...TAPE }), 'f').includes('global.set $__esc'),
    'register operations need no heap escape flag')
  const src = `let saved;
    function keep(x) { saved=new Float64Array([x,x+1]); return x }
    export function f(x) { return f32x4.lane(f32x4.splat(keep(x)),0) }
    export function churn(n) { return new Float64Array(n).length }
    export function peek(i) { return saved[i] }`
  for (const optimize of levels(0, 2, 'speed')) {
    const { f, churn, peek } = jz(src, { optimize }).exports
    for (const x of [7, 19, -3]) {
      is(f(x), x)
      is(churn(32), 32)
      is(peek(0), x, 'the argument call keeps its published allocation')
      is(peek(1), x+1)
    }
  }
})

test('frame effects: own builtin-named methods retain their call effects', () => {
  for (const [init, method] of [['new Map()', 'get'], ['[1,2]', 'slice'], ['{}', 'get']]) {
    const src = `let a=new Float64Array([1]);let o=${init};
      o.${method}=()=>{a[0]=5;return 0};
      function g(n){return n>0?g(n-1):o.${method}(0)}
      export function f(){a[0]=1;let x=a[0];g(0);let y=a[0];return x+y}`
    for (const optimize of levels(0, 2, 3)) {
      const f = jz(src, { optimize }).exports.f
      is(f(), 6, `${init}.${method}, O${optimize}`)
      is(f(), 6, 'the override still writes on a repeated call')
    }
  }
})

// The storage of the running call (the census's freshObjects, which a store reads to keep no record
// for the reset: module/collection/durable.js madeByCall): a literal, the array the built-in
// constructor makes, and what a binding declared from such a name holds while that name keeps it.
test("frame effects: the constructor's array and a binding declared from it are the call's storage", () => {
  if (onKernel()) return
  // (a name declared from a name is the receiver a run of element accesses reads once: the compiler
  // writes `const a1 = a` there, plan/element-runs.js; one the program writes is read as the name it copies)
  const SHIFT = (a) => `let i = 0; while (i < r) { const j = i + 1; ${a}[i] = ${a}[j]; i = j }`
  const src = `const G = [1, 2, 3]
    const pick = () => G
    export function made(n, r) { const a = new Array(n), b = Array(n); ${SHIFT('a')}; b[0] = 2; return a.length + b.length }
    export function lost(n, r) { let a = new Array(n); for (let k = 0; k < 2; k++) { ${SHIFT('a')}; a = G } return 0 }
    export function other(n, r) { const a = G, d = pick(), e = new Float64Array(n); ${SHIFT('a')}; d[0] = 2; e[0] = 3; return 0 }`
  compileInProcess(src, { optimize: { level: 'speed', sourceInline: false } })
  // (names as the source wrote them: a scope's suffix off, the run's receiver as `<name>.ra`)
  const plainName = (name) => name.replace(/f\d+_\d+/, '').replace(/[^\x20-\x7e]+ra\d+$/, '.ra').replace(/[^\x20-\x7e]/g, '')
  const fresh = new Map([...transitiveFrameEffects(ctx.funcs.list)].map(([name, f]) => [name, [...new Set([...f.freshObjects ?? []].map(plainName))].sort().join(' ')]))
  is(fresh.get('made'), 'a a.ra b', 'the two spellings of the constructor, and the name a run declares from one')
  is(fresh.get('lost'), '', 'a name the loop gives a module binding takes the name declared from it along')
  is(fresh.get('other'), '', "a module binding, the name a run declares from it, a call's result and a typed array are none")
})

// What the census holds the stores read: one into the call's storage keeps no record for the reset, at a
// literal key, a Number, a key of any kind, and through the name a run of accesses declares. The same
// stores into a module's array keep theirs (test/reset-population.js reads them after a reset).
test("frame effects: a store into the call's own array keeps no record for the reset", () => {
  if (onKernel() || belowOpt(2)) return
  const body = (a) => `${a}[0] = 1; ${a}[r] = 2; ${a}[K[1]] = 3; let i = 0; while (i < r) { const j = i + 1; ${a}[i] = ${a}[j]; i = j }`
  const src = `const G = [1, 2, 3, 4], K = [1, 'x']
    export function own(n, r) { const a = new Array(n); ${body('a')}; return a.length }
    export function kept(n, r) { ${body('G')}; return G.length }`
  // (as the emitter wrote them: watr's tail splices the runtime's own stores, records and all, into their callers)
  const text = compile(src, { wat: true, optimize: { level: 'speed', watr: false, sourceInline: false } })
  const records = (name) => funcWat(text, name).split('(call $__durable_arr_snap').length - 1
  is(records('own'), 0, 'none for the constructed array')
  ok(records('kept') >= 4, `one a store for the module's (${records('kept')})`)
})

test('frame effects: a fresh object stored into a module field survives the call', () => {
  const src = `const st = { last: null }
    export function f() { st.last = { x: 1 }; return 1 }
    export const h = () => ({ x: 2 })
    export function g() { return st.last.x }`
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize })
    m.exports.f(); m.exports.h()
    is(m.exports.g(), 1, `O${optimize}: the stored object is not overwritten by the next allocation`)
  }
  is(whyNot(src), 'kept on a call that runs an escape: heap value into st', 'the census names the escaping store')
})

test('frame effects: an empty literal kept in a module binding survives the call', () => {
  // taken for `undefined`, the literal was no value: the frame rewound and the next array took its place
  for (const [init, use, read] of [['[]', 'cache.push(n)', 'cache.length + ":" + cache[0]'], ['{}', 'cache.k = n', '"k:" + cache.k']]) {
    const src = `let cache = null
      export function f(n) { if (!cache) cache = ${init}; const t = [n, n]; return t.length }
      export function g(n) { const z = [7, 8, 9, n]; ${use}; return z.length }
      export let read = () => ${read}`
    for (const optimize of levels(0, 2, 3)) {
      const m = jz(src, { optimize }).exports, js = oracle(src)
      for (const x of [m, js]) { x.f(1); x.g(5); x.f(2); x.g(6) }
      is(m.read(), js.read(), `${init} at O${optimize}`)
    }
  }
})

test('frame effects: a fresh object pushed into a module array, and a string, survive the call', () => {
  const pushed = `const st = { last: null }
    export function f() { st.last = { x: 1 }; return 1 }
    export function g() { const a = []; for (let i = 0; i < 4; i++) a.push({ x: 2 }); return st.last.x + a.length }`
  const str = `const st = { last: null }
    export function f() { st.last = { x: 1 }; return 1 }
    export function g(s) { const t = 'ab' + s + s; return st.last.x + t.length }`
  for (const optimize of levels(0, 2, 3)) {
    let m = jz(pushed, { optimize }); m.exports.f(); is(m.exports.g(), 5, `O${optimize}: array growth after the store`)
    m = jz(str, { optimize }); m.exports.f(); is(m.exports.g('cd'), 7, `O${optimize}: string allocation after the store`)
  }
})

test('frame effects: a value the call surely made, stored into storage older than the call, escapes on every call', () => {
  // The frame a host calls reads the flag all the same: it keeps what the store reaches (module/core/reach.js).
  const kept = 'kept on a call that runs an escape: '
  const param = 'export function f(o, n) { o.x = { y: n }; const t = new Array(n).fill(0); return t.length }'
  ok(whyNot(param).startsWith(kept + 'heap value into o'), 'through a parameter (the prepared name of `o`)')
  const walks = compile(param, { wat: true, ...TAPE })
  ok(flagged(param) && /\$__frame_give/.test(funcWat(walks, 'f')) && /\$__survive/.test(funcWat(walks, '__frame_give')), 'its frame walks from what it wrote into (its release out of line)')
  is(whyNot('const reg = []; function keep(o) { reg.push(o) } export function f(n) { const o = { x: n }; keep(o); return 1 }'), kept + 'heap value into reg', 'through a callee that pushes it into module state')
  is(whyNot('let last = null; export function f(n) { last = [n, n]; return last.length }'), kept + 'outer binding last', 'into a module binding')
  // A function of the module's own keeps whole: the frame around it decides for both.
  const inner = []
  compile('const reg = []; function keep(o) { reg.push(o); return o.x > 0 ? keep({ x: o.x - 1 }) : 0 } export function f(n) { const o = { x: n }; keep(o); return 1 }',
    { ...TAPE, whyNotRewind: (n, r) => inner.push(n + ': ' + r) })
  ok(inner.includes('$keep: escape: heap value into reg'), 'a callee no host calls: ' + inner.join(' | '))
  // A host handed a value may keep it, and names no address: no call restores.
  const host = 'import { log } from "env"; export function f(n) { const o = { x: n }; log(o); const t = new Array(n).fill(0); return t.length }'
  is(whyNot(host, { imports: { env: { log() {} } } }), 'calls log, the host\'s', 'a host import may keep what it receives')
  ok(!rewinds(host, { imports: { env: { log() {} } } }), 'no rewind emitted')
})

test('frame effects: a call that ran an escape keeps what the escape reaches', () => {
  // A thousand temporaries beside the one value kept: the heap goes back to the end of what the value reaches.
  const churn = `export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
  const big = 'const t = []; for (let i = 0; i < 1000; i++) t.push([i, i + n])'
  const cases = {
    'a module binding': [`let kept = null
      export function f(n) { kept = [n, n + 1]; ${big}; return t.length }`, 'kept.join()'],
    'an entry of a Map made at start': [`const cache = new Map()
      export function f(n) { cache.set(n & 3, new Float64Array([n, n * 2])); ${big}; return t.length }`, '[...cache.keys()].sort().map(k => k + ":" + cache.get(k)[1]).join()'],
    'a nested value in a state object': [`const st = { cur: null, n: 0 }
      export function f(n) { st.cur = { a: [n, { deep: 'v' + n + 'zzzzzzzzzzzzzzzzzzzz' }], b: new Float64Array([n]) }; st.n = n; ${big}; return t.length }`,
      'st.cur.a[0] + ":" + st.cur.a[1].deep + ":" + st.cur.b[0] + ":" + st.n'],
    'a closure, the cell and the array it captured': [`const st = { next: null }
      export function f(n) { let c = n; const arr = [n, n + 1]; st.next = () => { c += arr[1]; return c }; ${big}; return t.length }`, 'st.next() + ":" + st.next()'],
    'a view, a Set, a BigInt, a slice, a Map': [`const st = { view: null, set: null, big: null, str: null, map: null }
      export function f(n) { const b = new Float64Array(16); b[3] = n; st.view = b.subarray(2, 8); st.set = new Set([n, 'w' + n + 'zzzzzzzzzzzzzzzzzzzz']); st.big = BigInt(n) * 1000000007n
        st.str = ('a string long enough to live in the heap ' + n).slice(3, 30); st.map = new Map([[n, { deep: [n] }]]); ${big}; return t.length }`,
      'st.view[1] + ";" + [...st.set].join() + ";" + String(st.big) + ";" + st.str + ";" + st.map.get([...st.map.keys()][0]).deep[0]'],
    'an array made at start that the call grows': [`const log = [0]
      export function f(n) { for (let i = 0; i < 40; i++) log.push({ v: n + i }); ${big}; return t.length }`, 'log.length + ":" + log[log.length - 1].v + ":" + log[1].v'],
    'a property an object made at start takes': [`const p = { a: 1 }
      export function f(n) { p['k' + (n & 3) + '_a_key_too_long_to_pack'] = [n, 'v' + n + 'zzzzzzzzzzzzzzzzzzzz']; ${big}; return t.length }`,
      'Object.keys(p).sort().map(k => k.slice(0, 2) + ":" + p[k]).join(";")'],
  }
  for (const [what, [body, read]] of Object.entries(cases)) for (const optimize of levels(2, 3)) {
    const src = `${body}\n export let read = () => ${read}\n ${churn}`
    const { exports: m, memory } = jz(src, { optimize }), js = oracle(src), kept = []
    for (let i = 1; i <= 8; i++) {
      const used = memory.used
      m.f(i); js.f(i)
      kept.push(memory.used - used)
      m.churn(40); js.churn(40)
      is(m.read(), js.read(), `${what}: what call ${i} kept reads back at ${optimize}`)
    }
    // the first calls make a table's first entries and the durable log, one time each; an array that grows moves whole
    ok(Math.max(...kept.slice(4)) < 8192, `${what}: a call keeps what it stored, not the 48 KB beside it, at ${optimize}: ${kept}`)
  }
  // Below the highest block reached everything stays: a value stored last keeps what the call made before it.
  const late = `let kept = null
    export function f(n) { ${big}; kept = [n, t.length]; return t.length }
    export let read = () => kept.join()\n ${churn}`
  // The frame keeps all where an escape names no address (a host handed a value), and where the log is full.
  const host = `import { take } from 'env'
    const st = { cur: null }
    export function f(n) { st.cur = [n]; take([n, n + 1]); ${big}; return t.length }
    export let read = () => st.cur.join()\n ${churn}`
  const full = `const slots = []; for (let i = 0; i < 200; i++) slots.push({ v: null })
    export function f(n) { for (let i = 0; i < 200; i++) slots[i].v = [n, i]; ${big}; return t.length }
    export let read = () => slots[0].v.join() + ';' + slots[199].v.join()\n ${churn}`
  for (const [what, src, opts] of [['a value stored last', late], ['a host handed a value', host, { imports: { env: { take() {} } } }], ['more receivers than the log holds', full]]) for (const optimize of levels(2, 3)) {
    const { exports: m, memory } = jz(src, { optimize, ...opts }), js = oracle(src.replace(/import[^\n]*\n/, 'const take = () => {}\n'))
    for (let i = 1; i <= 3; i++) {
      const used = memory.used
      m.f(i); js.f(i)
      // (the host walks at every return under the stress form: what a call keeps is the walk's)
      if (!stressed()) ok(memory.used - used > 40000, `${what}: call ${i} keeps all at ${optimize}`)
      m.churn(40); js.churn(40)
      is(m.read(), js.read(), `${what}: what call ${i} kept reads back at ${optimize}`)
    }
  }
})

test('frame effects: a block that many words name waits once on the walk', () => {
  // One object in every slot of an array the call files. The walk kept a word on its stack, above the heap's top, for
  // each slot that named the object (1.6 MB for 200,000) and the memory grew by it: a block met before does not wait again.
  const src = `let kept = null
    export function f(n) { const one = { v: n }, a = new Array(200000).fill(one); kept = a; return a.length }
    export let read = () => kept.length + ':' + kept[0].v + ':' + kept[199999].v + ':' + (kept[7] === kept[123456])`
  for (const optimize of levels(2, 3)) {
    const { exports: m, memory } = jz(src, { optimize }), js = oracle(src), size = memory.buffer.byteLength, used = memory.used
    for (let i = 1; i <= 2; i++) { is(m.f(i), js.f(i), `the call at ${optimize}`); is(m.read(), js.read(), `what it filed at ${optimize}`) }
    const grown = memory.buffer.byteLength - size, held = memory.used - used
    if (!stressed()) ok(grown - held < 1 << 20, `two calls hold ${held} bytes and the memory grew ${grown} at ${optimize}: no word of the walk's stack for a slot`)
  }
})

test('frame effects: a block with no payload, the last its call made, stays with what names it', () => {
  // an empty typed array is a header alone: its pointer names the heap's top as the call returns
  const src = `let a
    export function reset(n) { const b = new Int32Array(n + 2); b[0] = n; a = new Int32Array(n); for (let i = 0; i < n; i++) a[i] = i + 7; return b[0] }
    export function read(n, k) { let s = 0; for (let i = 0; i < n; i++) s += a[k] | 0; return s }
    export function write(n, k) { for (let i = 0; i < n; i++) a[k] = (a[k] | 0) + 1; return a.length }
    export function churn(n) { const t = new Int32Array(n); t.fill(-1); return t.length }
    let e = null, s = null
    export function empties() { e = []; s = new Set(); return 1 }
    export let sizes = () => e.length + ':' + s.size`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    for (const n of [0, 3, 0, 1, 0]) {
      is(m.reset(n), js.reset(n)); is(m.churn(64), js.churn(64))
      for (const k of [0, n]) { is(m.write(2, k), js.write(2, k), `O${optimize}: length ${n}, a write at ${k}`); is(m.read(3, k), js.read(3, k), `O${optimize}: length ${n}, a read at ${k}`) }
    }
    is(m.empties(), js.empties()); is(m.churn(64), js.churn(64))
    is(m.sizes(), js.sizes(), `O${optimize}: an empty array and an empty Set`)
  }
})

test('frame effects: the log of what the escapes wrote into is made as the module starts', () => {
  const src = `let kept = null
    export function f(i) { const t = new Float64Array(64); t[1] = i; kept = [i, t[1]]; return t.length }
    export let read = () => kept.join()`
  const js = oracle(src)
  for (const optimize of levels(2, 3)) {
    const { exports: m, memory } = jz(src, { optimize }), held = []
    for (let i = 0; i < 4; i++) { const used = memory.used; is(m.f(i), js.f(i)); held.push(memory.used - used) }
    is(m.read(), js.read())
    if (stressed()) continue
    is(held[0], held[3], `O${optimize}: the first call keeps what the last does: ${held}`)
    ok(held[0] > 0 && held[0] < 64, 'the pair it stored, none of its temporary')
  }
  if (belowOpt(2)) return
  ok(!/call \$__alloc/.test(funcWat(compile(src, { wat: true, ...TAPE }), '__root')), 'no store allocates the log')
})

test('frame effects: the host keeps the mark of a frame that runs around its call', () => {
  // `__jz_base` answers the mark it replaced: the host puts an older one back, and the log starts empty only where none stood.
  const src = `const st = { cur: null }
    export function f(xs, n) { st.cur = [xs.length, n]; const t = [n, n]; return t.length }
    export let read = () => st.cur.join()`
  const { instance, exports: m } = jz(src, { optimize: 2 })
  const base = instance.exports.__jz_base
  ok(typeof base === 'function' && typeof instance.exports.__jz_survive === 'function', 'the module hands the host its mark and its walk')
  is(base(-1) >>> 0, 0xFFFFFFFF, 'no frame reads the flag between calls')
  is(base(4096) >>> 0, 0xFFFFFFFF, 'a mark set where none stood')
  is(base(8192) >>> 0, 4096, 'the mark it replaces is the answer: the older one, to put back')
  is(base(4096) >>> 0, 8192)
  is(base(-1) >>> 0, 4096, 'and the call returns it to none')
  is(m.f([1, 2, 3], 5), 2); is(m.read(), '3,5', 'a call between reads what it stored')
})

test('frame effects: a module that allocates nothing walks no durable log', () => {
  // A module typed array an export rebinds keeps the walk; nothing allocates, so no heap mark is declared and the walk reads none.
  const src = `let W = 64, H = 48
    let out = new Float64Array(64 * 48)
    let seed = new Float64Array(2), other = seed
    export let render = (k, pick) => { seed = pick > 0 ? out : other; for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) { let a = (px - W * 0.5) / W, b = (py - H * 0.5) / H; if (a * a + b * b < 0.2 + k) { let n = 0; while (n < 40) n++; out[py * W + px] = n + seed[0] } } }
    export let cs = () => { let h = 0x811c9dc5 | 0; for (let i = 0; i < W * H; i++) h = ((h ^ out[i]) * 0x01000193) | 0; return h >>> 0 }`
  for (const optimize of levels(0, 2, 'speed')) {
    const want = oracle(src), { exports: m } = jz(src, { optimize })
    for (const pick of [0, 1]) { m.render(0.3, pick); want.render(0.3, pick); is(m.cs(), want.cs(), `O${optimize}: pick ${pick}`) }
  }
})

test('frame effects: what a walked call kept of a receiver made at start goes at a reset', () => {
  // The durable log a store into such a receiver writes lies in the call's memory: the walk counts it live.
  const src = `const log = [0], st = { n: 0 }
    export function f(n) { log.push(n); st.n = n; const t = []; for (let i = 0; i < 1000; i++) t.push([i, i + n]); return t.length }
    export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }
    export let read = () => log.join()`
  for (const optimize of levels(2, 3)) {
    const { exports: m, memory } = jz(src, { optimize })
    for (let round = 0; round < 3; round++) {
      for (let i = 1; i <= 5; i++) { m.f(i); m.churn(20) }
      is(m.read(), '0,1,2,3,4,5', `round ${round}: the array as the calls left it at ${optimize}`)
      memory.reset()
      is(m.read(), '0', `round ${round}: and as the module started, past the reset`)
      m.churn(60)
    }
  }
})

// The records the reset's log makes lie in the running frame, linked where a global names them
// (module/core/durable-log.js): the function that makes one lowers the flag, whatever path called
// it. A delete anywhere sends every field store of an object made at start through the dynamic
// store, whose arm saves the object's mask of deleted fields and lowered nothing: a frame storing
// numbers restored over its records, the next frame's records, made at the same addresses,
// linked to them in a cycle, and the walk of the log as a frame that ran an escape returned
// never ended. And the log's bitmap, made in the first such frame, was freed with it: the bits a
// later call set landed in the strings it made, and a read of one trapped.
test('frame effects: a frame that logs a receiver made at start keeps what the log names, from every path', () => {
  if (onWasi() || onKernel()) return
  const cycle = `const N = 2
const ps0 = []
for (let i = 0; i < N; i++) ps0.push({ x: i })
export const f0 = (k) => { ps0[1] = ps0[1]; return 0 }
const ps1 = []
for (let i = 0; i < N; i++) ps1.push({ x: i })
export const f1 = (k) => { for (let i = 0; i < N; i++) ps1[i].x = i; return 0 }
const ps2 = []
for (let i = 0; i < N; i++) ps2.push({ x: i })
export const f2 = (k) => { for (let i = 0; i < N; i++) ps2[i].x = i; ps2[1] = ps2[1]; return 0 }
export const f3 = (k) => { if (k > 100) delete ps2[k]['x']; return 0 }`
  const bits = `const N = 64
const ps = []
for (let i = 0; i < N; i++) ps.push({ x: i * 0.5, y: i + 1 })
export const f0 = () => { for (let i = 0; i < N; i++) { const p = ps[i]; p.x = i * 0.5; p.y = i + 1 } return 0 }
const qs = []
for (let i = 0; i < N; i++) qs.push({ x: i * 0.5, y: i + 1 })
export const f1 = (k) => { qs[k].x = 'x'; let h = 0; for (let i = 0; i < N; i++) h = h + (qs[i].x === qs[i].x ? qs[i].x : 0) + qs[i].y; return h }
export const f2 = (k, w) => { if (k > 100) delete qs[k][w]; return 0 }`
  const cases = {
    'a cycle the walk followed': [cycle, [['f0', [0]], ['f1', [0]], ['f2', [0]]]],
    'a bitmap freed under the strings': [bits, [...Array(20).fill(['f0', []]), ...[0, 1, 2, 3].flatMap(() => [0, 1, 2, 5, 16].map(k => ['f1', [k]]))]],
  }
  for (const [name, [src, calls]] of Object.entries(cases)) {
    const m = oracle(src), want = calls.map(([f, a]) => String(m[f](...a))).join()
    // in a worker stopped at a limit: a walk that never ends fails here, not the suite
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
      const out = bounded({ src, optimize, runs: [calls] }, 60000)
      is(out.hung ? `no answer in 60 s at call ${out.hung[1]}` : out.results[0].join(), want, `${name}, at ${optimize}`)
    }
  }
})

test('frame effects: the log of escapes holds through resets and through more receivers than it takes', () => {
  // Its table is memory no reset restores, its count a global: they agree round after round.
  const src = `const slots = []; for (let i = 0; i < 300; i++) slots.push({ v: null })
    export function f(from, n) { for (let i = 0; i < n; i++) slots[(from + i) % 300].v = [from, i]; const t = []; for (let i = 0; i < 200; i++) t.push([i]); return t.length }
    export let read = (i) => { const v = slots[i].v; return v === null ? 'null' : v.join() }`
  const js = oracle(src)
  for (const optimize of levels(2, 3)) {
    const { exports: m, memory } = jz(src, { optimize })
    for (let round = 0; round < 12; round++) {
      const fresh = oracle(src)
      for (const [from, n] of [[round * 37, 90], [round * 11, 5], [round * 53, 200], [round, 1]]) {
        is(m.f(from, n), fresh.f(from, n))
        for (const i of [from % 300, (from + n - 1) % 300, (from + n) % 300]) is(m.read(i), fresh.read(i), `round ${round}: slot ${i} after ${n} stores from ${from} at ${optimize}`)
      }
      memory.reset()
      is(m.read(round), js.read(round), `round ${round}: as the module started, past the reset`)
    }
  }
})

test('frame effects: an escape that may not run on a call keeps the call that runs it', () => {
  for (const [src, where] of [
    ['export function f(o, n) { if (n > 3) o.x = { y: n }; const t = new Array(n).fill(0); return t.length }', 'an if arm'],
    ['let cache = null; export function f(n) { const t = new Array(n).fill(0); if (cache !== null) return t.length + cache[0]; cache = new Float64Array(2); return t.length }', 'past an early return'],
    ['let st = null; export function f(n) { st ??= new Float64Array(2); const t = new Array(n).fill(0); return t.length + st[0] }', 'a logical assignment\'s store'],
    ['const kept = []; export function f(n) { const t = new Array(n).fill(0); for (let i = 0; i < n; i++) kept.push([i]); return t.length }', 'a loop\'s body, which runs no times as well as many'],
  ]) {
    ok(/^kept on a call that runs an escape: /.test(whyNot(src)), `${where}: ${whyNot(src)}`)
    ok(flagged(src), `${where}: the frame restores by the escape flag`)
  }
  // the call that makes the state keeps its memory, every later one is released
  const lazy = `let cache = null
    export function f(n) { const t = new Array(n).fill(1); if (cache === null) cache = new Float64Array(4); cache[0] += t.length; return cache[0] }`
  const want = oracle(lazy)
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(lazy, { optimize }), js = oracle(lazy)
    is(growth(memory, () => m.f(9)), 0, `a state made on the first call: later calls keep nothing at ${optimize}`)
    for (let i = 0; i <= 200; i++) js.f(9)
    is(m.f(9), js.f(9), `the state kept its values at ${optimize}`)
  }
  ok(want.f(1) === 1)
})

// A memo: `if (hit) return hit`, then the value built and filed. Its first return stands ahead of
// anything the frame makes (a Map's `get` makes nothing), and every call past it files what it
// built in storage older than the frame: no call of it has anything to give back, so it takes no
// mark and reads no flag, as a frame that files on every call does. Not so where something is
// made ahead of that return, by the function or by one it calls, or where the filing stands
// under a test of its own: there a call may end holding what nothing reaches.
test('frame effects: a frame that returns what it holds, or files what it builds, restores on no call', () => {
  // (`h` calls it outside any loop: a frame whose every call is a loop's round may leave the little an arm made to the loop)
  const drive = `export let g = (n) => { let s = 0; for (let i = 0; i < n; i++) s += f(i & 7); return s }
    export let h = (k) => f(k & 7) + f(k & 3)`
  const own = { optimize: { watr: false, sourceInline: false } }
  const keeps = [
    ['a memo over a module Map', `const made = new Map()
      function f(k) { let c = made.get(k); if (c !== undefined) return c.v; c = { v: k * 2, w: [k] }; made.set(k, c); return c.v }`],
    ['a function that makes nothing called ahead of the return', `const made = new Map(); const norm = (k) => (k | 0) & 7
      function f(k) { const s = norm(k); let c = made.get(s); if (c !== undefined) return c.v; c = { v: s * 2 }; made.set(s, c); return c.v }`],
  ]
  const waits = [
    ['an array made ahead of the return', `const made = new Map()
      function f(k) { const t = [k, k]; let c = made.get(k); if (c !== undefined) return c.v + t.length; c = { v: k * 2, w: t }; made.set(k, c); return c.v }`],
    ['a function that makes a string called ahead of it', `const made = new Map(); const key = (k) => [k, 'k'].join('')
      function f(k) { const s = key(k); let c = made.get(s); if (c !== undefined) return c.v; c = { v: k * 2 }; made.set(s, c); return c.v }`],
    ['a closure a binding holds called ahead of it', `const made = new Map(); let pick = (k) => [k, k]
      export let swap = () => { pick = (k) => [k] }
      function f(k) { const s = pick(k).length; let c = made.get(k); if (c !== undefined) return c.v + s; c = { v: k * 2 }; made.set(k, c); return c.v + s }`],
    ['a function that calls a closure it is handed ahead of it', `const made = new Map(); let pick = (k) => [k, k]
      export let swap = () => { pick = (k) => [k] }
      const fire = (h, k) => k > 100 ? fire(h, k - 100) : h(k)
      function f(k) { const s = fire(pick, k).length; let c = made.get(k); if (c !== undefined) return c.v + s; c = { v: k * 2 }; made.set(k, c); return c.v + s }`],
    ['a store past the return into what may be the frame\'s own', `const made = new Map()
      function f(k) { let c = made.get(k); if (c !== undefined) return c.v; const t = { w: [] }; t.w.push([k]); return t.w.length + k }`],
    ['an escape with no address past the return', `const made = new Map(), fns = new Map()
      function f(k) { let c = made.get(k); if (c !== undefined) return c.v; c = { v: k * 2 }; fns.set(k, () => c); const t = { w: [] }; t.w.push([k]); return c.v + t.w.length }`],
    ['the filing under a test of its own', `const made = new Map()
      function f(k) { let c = made.get(k); if (c !== undefined) return c.v; c = { v: k * 2, w: [k] }; if (k > 2) made.set(k, c); return c.v }`],
  ]
  for (const [what, body] of keeps) {
    const src = body + drive
    if (!onKernel()) {
      ok(!rewinds(src, own) && !flagged(src, own), `${what}: no mark and no flag read`)
      is(whyNot(src, own), 'escape: heap value into made', what)
    }
    for (const optimize of levels(0, 2, 3, 'size')) {
      const { exports: m, memory } = jz(src, { optimize }), js = oracle(src)
      for (const n of [0, 3, 40, 40]) is(m.g(n), js.g(n), `${what}: g(${n}) at ${optimize}`)
      if (!stressed()) is(growth(memory, () => m.g(40)), 0, `${what}: a call that only finds what is filed keeps nothing at ${optimize}`)
    }
  }
  for (const [what, body] of waits) {
    const src = body + drive
    if (!onKernel()) ok(flagged(src, own), `${what}: the frame waits for the flag`)
    for (const optimize of levels(0, 2, 3, 'size')) is(jz(src, { optimize }).exports.g(40), oracle(src).g(40), `${what}: g(40) at ${optimize}`)
  }
})

test('frame effects: a store that holds no heap value escapes only where it allocates', () => {
  // A scratch array in a module binding: it grows to its capacity once.
  const scratch = `const scratch = []
    export function f(n) { scratch.length = 0; for (let i = 0; i < n; i++) scratch.push(i * 2); let s = 0; for (let i = 0; i < scratch.length; i++) s += scratch[i]; const t = [s, s]; return t[0] }
    export function churn(n) { const x = []; for (let i = 0; i < n; i++) x.push([i, i]); return x.length }
    export let read = () => scratch.length * 1000 + scratch[7]`
  const want = oracle(scratch)
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(scratch, { optimize })
    is(m.f(64), want.f(64), `the sum at ${optimize}`)
    is(growth(memory, () => m.f(64)), 0, `refilled within its capacity, a call keeps nothing at ${optimize}`)
    m.f(300); m.churn(64); want.f(300); want.churn(64)
    is(m.read(), want.read(), `the call in which it outgrew its capacity kept its storage at ${optimize}`)
  }
  is(whyNot(scratch), 'kept on a call that runs an escape: grows scratch')
  // a number into a slot of unknown kind, an index past the end of a module array
  const slot = `const W = [0, 0], st = { v: null }
    export function f(n) { const t = new Array(8).fill(n); W[n] = t.length; st.v = n; return t.length }
    export function churn(n) { const x = []; for (let i = 0; i < n; i++) x.push([i, i]); return x.length }
    export let read = () => W.length * 100 + W[40] + st.v`
  const wantSlot = oracle(slot)
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(slot, { optimize })
    is(growth(memory, () => m.f(1)), 0, `stores within the array: a call keeps nothing at ${optimize}`)
    m.f(40); m.churn(64); wantSlot.f(1); wantSlot.f(40); wantSlot.churn(64)
    is(m.read(), wantSlot.read(), `the store that grew the array kept it at ${optimize}`)
  }
})

// A property new to a receiver keeps its key's string. Where the key was made by a call
// still running and the table had room for the entry, the store allocated nothing, its
// site lowered no flag, the frame gave the string back and the table named memory the
// next call wrote over: a class's static stored through a bundler's helpers read
// undefined at level 2 and above, a dictionary keyed by a slice or a concatenation made
// in a helper at 'size' (1.0.3 as well). A key new to the receiver is growth that
// allocates nothing: the kernels note the keys they insert, and the check of the store's
// growth asks the note (module/core.js __ink_note, emit/dispatch.js keyNoted).
test('frame effects: a key a store inserts is the receiver\'s, and a frame that made it keeps it', () => {
  const CHURN = `const junk = []; for (let k = 0; k < 2000; k++) junk.push('filler' + k)`
  const programs = {
    // static fields as esbuild writes them below ES2022: the class, the key as a string, the value
    'a class\'s static through a bundler\'s helpers': `var __defProp = Object.defineProperty
      var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value
      var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== 'symbol' ? key + '' : key, value)
      var Strength = class _Strength { constructor(v) { this.v = v } static of(i) { return _Strength.constants[i] } }
      __publicField(Strength, 'constants', [new Strength(7), new Strength(11)])
      __publicField(Strength, 'absoluteWeakest', Strength.of(1))
      export function f(n) { ${CHURN}; return Strength.absoluteWeakest.v + Strength.of(0).v + n + junk.length }`,
    'a static of a class that has a static method': `const inner = (obj, key, value) => { obj[key] = value }
      const put = (obj, key, value) => inner(obj, key + '', value)
      class A { static twice() { return A.absoluteWeakest * 2 } }
      put(A, 'absoluteWeakest', 5)
      export function f(n) { ${CHURN}; return A.absoluteWeakest + A.twice() + n + junk.length }`,
    'a slice of a text, counted in a helper': `const add = (counts, text, a, b) => { const w = text.slice(a, b); counts[w] = (counts[w] || 0) + 1 }
      export function f(n) { const counts = { first: 0 }, text = 'alphabetical betatesting gammaradiation deltablueness'
        for (let r = 0; r < n; r++) { add(counts, text, 0, 12); add(counts, text, 13, 24); add(counts, text, 25, 39) }
        ${CHURN}; return counts.alphabetical * 100 + counts.betatesting * 10 + counts.gammaradiation + junk.length }`,
    // (one read and one store of the slot, fused into one probe: compile/slot-update.js)
    'the word count\'s own form': `const counts = {}
      const count = (text, a, b) => { const w = text.slice(a, b); counts[w] = (counts[w] | 0) + 1 }
      export function f(n) { const text = 'alphabetical betatesting gammaradiation deltablueness'
        for (let r = 0; r < n; r++) { count(text, 0, 12); count(text, 13, 24); count(text, 25, 39); count(text, 0, 12) }
        ${CHURN}; return counts.alphabetical * 100 + counts.betatesting * 10 + counts.gammaradiation + junk.length }`,
    'a concatenation, into a module\'s dictionary': `const table = {}
      const put = (name, value) => { const k = name + 'Strength'; table[k] = value }
      export function f(n) { for (let r = 0; r < n; r++) { put('weakest', 1 + r); put('strongest', 2 + r) }
        ${CHURN}; return table.weakestStrength * 10 + table.strongestStrength + junk.length }`,
    'a key the caller made, stored by a callee': `const table = { first: 0 }
      const file = (key, value) => { table[key] = value }
      const put = (name, value) => { file(name + 'Strength', value) }
      export function f(n) { for (let r = 0; r < n; r++) { put('weakest', 1 + r); put('strongest', 2 + r) }
        ${CHURN}; return table.weakestStrength * 10 + table.strongestStrength + junk.length }`,
    'a compound store and a logical one': `const table = { first: 0 }
      const bump = (name) => { const k = name + 'Count'; table[k] ??= 0; table[k] += 2 }
      export function f(n) { for (let r = 0; r < n; r++) { bump('weakest'); bump('strongest'); bump('weakest') }
        ${CHURN}; return table.weakestCount * 10 + table.strongestCount + junk.length }`,
    // (several keys before one check; the one inserted last is the module's own, at an address below those the frame made)
    'keys an array holds, stored by a loop': `const table = { first: 0 }
      const put = (text, base) => { const names = text.split(' '); names.push('requiredStrength'); for (let i = 0; i < names.length; i++) table[names[i]] = base + i }
      export function f(n) { for (let r = 0; r < n; r++) { put('weakestStrength alphaStrength', r); put('strongestStrength betaStrength', r * 10) }
        ${CHURN}; return table.weakestStrength * 100 + table.strongestStrength * 10 + table.requiredStrength + table.alphaStrength + table.betaStrength + junk.length }`,
    // (the value is asked whether a running call made it, and none did)
    'a key the frame made, for a value older than it': `const table = { first: 0 }, shared = { v: 7 }
      const put = (name) => { const k = name + 'Strength'; table[k] = shared }
      export function f(n) { for (let r = 0; r < n; r++) { put('weakest'); put('strongest') }
        ${CHURN}; return table.weakestStrength.v * 10 + table.strongestStrength.v + junk.length }`,
  }
  // (a module with a dictionary is asked once at each count, a fresh instance each)
  for (const [label, src] of Object.entries(programs))
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) for (const n of [1, 3])
      is(jz(src, { optimize }).exports.f(n), oracle(src).f(n), `${label}, f(${n}) at ${optimize}`)
  // a key the table holds already is not kept again: a call that only counts gives its string back
  const counted = `const counts = { first: 0 }
    const add = (text, a, b) => { const w = text.slice(a, b); counts[w] = (counts[w] || 0) + 1; return counts[w] }
    export function f(n) { const text = 'alphabetical betatesting gammaradiation'; let s = 0; for (let r = 0; r < n; r++) s += add(text, 0, 12) + add(text, 13, 24); return s }`
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(counted, { optimize })
    is(m.f(4), oracle(counted).f(4), `the counts at ${optimize}`)
    is(growth(memory, () => m.f(50)), 0, `a call that inserts no key keeps nothing at ${optimize}`)
    // (and within one call: the note of the two insertions is read once, so the counts after them give their strings back.
    //  That is the helper's frame: at level 3 the helper is spliced into the loop and has none, and the loop's own
    //  compaction bounds the strings, at 17 pages more on the JS host and 3 under WASI whatever the count)
    if (stressed() || optimize === 3) continue
    const one = jz(counted, { optimize }), size = one.memory.buffer.byteLength
    one.exports.f(100000)
    is(one.memory.buffer.byteLength, size, `two hundred thousand counts in the memory of the first at ${optimize}`)
  }
  // where a growth's check stands around a quiet loop, the note is asked there, once
  if (!onKernel()) {
    const quiet = `const table = {}
      export function f(names, base) { for (let i = 0; i < names.length; i++) table[names[i]] = base + i; return 0 }`
    const body = funcWat(compile(quiet, { wat: true, ...TAPE }), 'f')
    ok(/\$__ink/.test(body) && loopSpans(body).length > 0 && !loopSpans(body).some(l => /\$__ink/.test(l)), 'a quiet loop\'s check asks the note after the loop')
  }
  // a key short enough to live in its pointer names no memory: a call that inserts one gives its 4 KB back,
  // or the loop it is spliced into does (up to its slack of 2 MB between two walks, module/core/reach.js WALK_SLACK)
  const short = `const table = {}
    const tag = (i) => { const tmp = new Array(512).fill(i); const k = 'k' + i; table[k] = tmp.length + i; return table[k] }
    export function f(n) { let s = 0; for (let i = 0; i < n; i++) s += tag(i); return s }`
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(short, { optimize }), size = memory.buffer.byteLength
    is(m.f(10000), oracle(short).f(10000), `ten thousand short keys at ${optimize}`)
    // (the JS host's memory doubles as it grows)
    if (!stressed()) ok(memory.buffer.byteLength - size <= 8 << 20, `ten thousand calls of 4 KB grow ${memory.buffer.byteLength - size} bytes at ${optimize}, not the 40 MB they made`)
  }
})

test('frame effects: a growth\'s check stands around the loop that holds its receiver and allocates nothing else', () => {
  // `t` may be an array the store grows: one check per call, outside the loop
  const once = 'export function f(a, b, k, n) { const s = new Array(4).fill(0); const t = k === 1 ? a : b; for (let i = 0; i < n; i = i + 1) t[i] = i + s[0]; return s.length }'
  const body = funcWat(compile(once, { wat: true, ...TAPE }), 'f')
  ok(flagged(once) && /\$__esc/.test(body) && loopSpans(body).length && !loopSpans(body).some(l => ESC_CHECK.test(l)), 'the check is outside every loop')
  const want = oracle(once), m = jz(once).exports
  for (const [a, b] of [[[1, 2], [3]], [new Float64Array(4), [0]]]) is(m.f(a, b, 1, 6), want.f([...a], [...b], 1, 6), 'a growing array and a typed one')
  // a row the outer loop binds anew is the same through the inner loop: its check runs once per row
  const rows = 'export function f(rows, n) { const s = new Array(4).fill(0); for (let i = 0; i < n; i++) { const row = rows[i]; for (let j = 0; j < n; j++) row[j] = j + s[0] } return s.length }'
  const loops = loopSpans(funcWat(compile(rows, { wat: true, ...TAPE }), 'f')), innermost = loops.filter(l => l.indexOf('(loop', 5) < 0)
  ok(flagged(rows) && loops.some(l => /\$__esc/.test(l)) && !innermost.some(l => ESC_CHECK.test(l)), 'the check runs per row, outside the inner loop')
  // a loop that allocates besides its stores checks each store: what the loop made is no growth of the receiver
  const noisy = `const out = [0, 0, 0, 0]
    export function f(n, k) { for (let i = 0; i < k; i++) { const c = 'k' + n + i; out[i] = c.length } return out[3] }`
  ok(loopSpans(funcWat(compile(noisy, { wat: true, ...TAPE }), 'f')).some(l => /\$__esc/.test(l)), 'the check stands at the store')
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: x, memory } = jz(noisy, { optimize })
    is(x.f(5, 4), oracle(noisy).f(5, 4)); is(growth(memory, () => x.f(5, 4)), 0, `the temporaries of the loop go with the call at ${optimize}`)
  }
})

test('frame effects: receivers one loop stores into each keep theirs', () => {
  // an FDN's stereo block: `L[i] = …` and `R[i] = …`, one check around the loop for both
  const src = `let A = [], B = [], TA = new Float64Array(64), TB = new Float64Array(64)
    export function f(k, n) { const s = new Array(4).fill(0); const a = k === 1 ? A : TA, b = k === 1 ? B : TB; for (let i = 0; i < n; i++) { a[i] = i + s[0]; b[i] = i * 2 } return s.length }
    export function churn(n) { const x = []; for (let i = 0; i < n; i++) x.push([i, i]); return x.length }
    export let read = () => A.length * 1000 + A[7] * 10 + B[7]`
  const want = oracle(src)
  for (const optimize of levels(2, 'size')) {
    const { exports: m, memory } = jz(src, { optimize })
    m.f(0, 8); const used = memory.used
    for (let i = 0; i < 100; i++) m.f(0, 8)
    is(memory.used, used, `two typed receivers: every call released at ${optimize}`)
    is(m.f(1, 8), want.f(1, 8)); m.churn(64); want.churn(64)
    is(m.read(), want.read(), `two growing arrays read back at ${optimize}`)
  }
})

test('frame effects: what escaped through a callback, a return from inside a loop, a named arrow, stays', () => {
  const kept = `let store = [], typed = new Float64Array(8)
    export function f(k, n) { const s = new Array(4).fill(0); const t = k === 1 ? store : typed; for (let i = 0; i < n; i++) { t[i] = i + s[0]; if (i === 2) return s.length } return s.length }
    export function g(k, xs) { const s = new Array(4).fill(0); const t = k === 1 ? store : typed; xs?.forEach((x, i) => { t[i + 4] = x + s[0] }); return s.length }
    export function e(k) { const s = new Array(4).fill(0); const t = k === 1 ? store : typed; const xs = [k, k + 1, k + 2]; xs.forEach((x, i) => { t[i + 12] = x + s[0] }); return s.length }
    export function h(k, n) { const s = new Array(4).fill(0); const pick = (node) => { for (let j = 0; j < 3; j++) node[j + 8] = j + s[0] }; for (let i = 0; i < n; i++) pick(k === 1 ? store : typed); return s.length }
    export function g2(c, k) { const s = new Array(4).fill(0); const t = k === 1 ? store : typed; const put = (i) => { for (let j = 0; j < 2; j++) t[i + j] = j + s[0] }; if (c) { for (let i = 0; i < 3; i++) put(i) } put(20); return s.length }
    export function j(k, n) { const s = new Array(4).fill(0); const t = k === 1 ? store : typed; rows: for (let r = 0; r < 2; r++) { for (let i = 0; i < n; i++) { t[i + 30] = i + s[0]; if (i === 1) break rows } } return s.length }
    export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push([i, i]); return a.length }
    export let read = () => store.length * 1000 + store[2] * 100 + (store[5] ?? 0) + (store[13] ?? 0) + (store[21] ?? 0) * 10 + (store[31] ?? 0)`
  // a loop a `return` or a jump to a label leaves has no check after it: the store
  // checks itself. Kept out of line, the arrows stay arrows.
  const want = oracle(kept)
  for (const optimize of [...levels(2, 'size'), { level: 2, inlineFns: false, sourceInline: false }]) {
    const m = jz(kept, { optimize }).exports
    for (const [fn, args] of [['f', [1, 6]], ['g', [1, [7, 8]]], ['e', [1]], ['f', [0, 6]], ['h', [1, 2]], ['g2', [0, 1]], ['j', [1, 4]]]) is(m[fn](...args), want[fn](...args), `${fn} at ${optimize}`)
    m.churn(64); is(m.read(), want.read(), `the grown array reads back after other allocations at ${optimize}`)
  }
})

test('frame effects: a call the census cannot name is no escape: what it runs lowers the flag itself', () => {
  // A stream made once, written every block: its method is a closure in a slot, its state a cell.
  const stream = `const make = () => { let g = 0; return { write(chunk) { const out = new Float32Array(chunk.length); for (let i = 0; i < chunk.length; i++) { g = g * 0.5 + chunk[i]; out[i] = g } return out } } }
    let chans = [], inp = new Float32Array(64), out = new Float32Array(64)
    export function start() { chans = [make(), make()]; for (let i = 0; i < 64; i++) inp[i] = i % 7 }
    export function f(c) { out.set(chans[c].write(inp)); return 0 }
    export let read = (i) => out[i]`
  // A temporary built of closures, a cell and a buffer it regrows, made and dropped within the call.
  const temp = `const stream = () => { let buf = new Float64Array(4), len = 0
      const grow = (n) => { if (n > buf.length) { const b = new Float64Array(n * 2); b.set(buf); buf = b } }
      return { push(x) { grow(len + 1); buf[len++] = x }, sum() { let s = 0; for (let i = 0; i < len; i++) s += buf[i]; return s } } }
    export function f(n) { const s = stream(); for (let i = 0; i < n; i++) s.push(i); return s.sum() }`
  // A callback handed to a helper, a method of a receiver of unknown kind.
  const helper = `const each = (xs, visit) => { for (let i = 0; i < xs.length; i++) visit(xs[i], i) }
    const tail = (a) => a.slice(1)
    export function f(n) { const xs = [1, 2, 3, n]; let s = 0; each(xs, (x, i) => { s += x * i }); return s + tail(xs).length }`
  for (const optimize of levels(2, 3, 'size')) {
    let { exports: m, memory } = jz(stream, { optimize }), js = oracle(stream)
    m.start(); js.start()
    is(growth(memory, () => m.f(1)), 0, `a block through a stream's method keeps nothing at ${optimize}`)
    for (let i = 0; i <= 200; i++) js.f(1)
    for (const i of [0, 5, 63]) is(m.read(i), js.read(i), `the stream's state carried from block to block at ${optimize}`)
    ;({ exports: m, memory } = jz(temp, { optimize })); js = oracle(temp)
    for (const n of [3, 10, 1000]) is(m.f(n), js.f(n), `a temporary stream of ${n} at ${optimize}`)
    is(growth(memory, () => m.f(1000)), 0, `it goes with the call at ${optimize}`)
    ;({ exports: m, memory } = jz(helper, { optimize })); js = oracle(helper)
    is(m.f(4), js.f(4)); is(growth(memory, () => m.f(4)), 0, `a callback and an unnamed method keep nothing at ${optimize}`)
  }
  // An unproven receiver may be an array the push grows, or an object with a push of its own.
  const pushes = `const bag = { n: 0, push(x) { this.n += x; return this.n } }, arr = [1]
    export function f(k, x) { const t = [x, x]; const r = k === 1 ? arr : bag; r.push(t.length); return k === 1 ? arr.length : bag.n }
    export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push([i, i]); return a.length }
    export let read = () => arr.length * 100 + arr[arr.length - 1] + bag.n`
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(pushes, { optimize }).exports, want = oracle(pushes)
    for (let i = 0; i < 40; i++) is(m.f(i & 1, i), want.f(i & 1, i))
    m.churn(64); is(m.read(), want.read(), `the grown array and the object's count at O${optimize}`)
  }
})

test('frame effects: a stored value no running call made lowers nothing', () => {
  // Two buffers swapped every block, a string of the module's own, a number where any value may go.
  const swap = `let cur = new Float64Array(16), prev = new Float64Array(16)
    const p = { type: 'none', gain: null }, kinds = ['lowpass', 'highpass']
    export function f(k, x) { const t = [x, x + 1]; const was = cur; cur = prev; prev = was; p.type = kinds[k]; p.gain = x; cur[0] = t[0] + prev[0]; return cur[0] }
    export let read = () => p.type + ':' + p.gain + ':' + cur[0] + ':' + prev[0]`
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(swap, { optimize }), js = oracle(swap)
    is(growth(memory, () => m.f(1, 3)), 0, `a call keeps nothing at ${optimize}`)
    for (let i = 0; i <= 200; i++) js.f(1, 3)
    is(m.f(0, 4), js.f(0, 4)); is(m.read(), js.read(), `what it stored reads back at ${optimize}`)
  }
  // The same stores of values the call made keep them.
  const made = `let cur = null
    const p = { type: 'none', tags: null }
    export function f(k, x) { cur = new Float64Array(4); cur[0] = x; p.type = 'k' + k; p.tags = [k, x]; return cur[0] }
    export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('s' + i + 'xxxxxxxxxxxx'); return a.length }
    export let read = () => p.type + ':' + p.tags[1] + ':' + cur[0]`
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(made, { optimize }).exports, js = oracle(made)
    m.f(3, 7); m.churn(64); js.f(3, 7); js.churn(64)
    is(m.read(), js.read(), `O${optimize}`)
  }
})

// The for-in enumeration caches are validated by an epoch; a frame that fills
// one, or reaches a callee that does, moves the epoch as it restores, so the
// cache never answers from memory the frame gave back (optimize/arena-rewind.js
// ENUMC). With two layouts at one site and the object at the same address on
// every call, a cache kept across the rewind would answer the other layout's count.
test('arena rewind: a frame that reaches a for-in cache fill restores its heap and moves the enumeration epoch', () => {
  const src = `const mk = (i) => i & 1 ? { a: 1, b: 2, c: 3 } : { a: 1, b: 2 }
    const g = (i) => { const o = mk(i); let n = 0; for (const k in o) n++; return n }
    export let f = (i) => g(i) + 0
    export let main = () => { let s = ''; for (let i = 0; i < 12; i++) s += f(i); return s }`
  for (const optimize of levels(1, 2, 3)) {
    is(jz(src, { optimize }).exports.main(), oracle(src).main(), `O${optimize}: the count alternates with the layout`)
    const wat = compile(src, { wat: true, optimize })
    // every function: whether it fills a cache, moves the epoch, restores its heap to the mark it
    // saved (arena-rewind.js `heap_save`; an inlined allocation also writes $__heap), and whom it calls
    const funcs = new Map()
    for (const m of wat.matchAll(/\(func (\$[^ )]+)/g)) {
      const j = wat.indexOf('\n  (func', m.index + 1), body = wat.slice(m.index, j < 0 ? undefined : j)
      funcs.set(m[1], { fill: /global\.set \$__enumc_(off|arr)/.test(body), bump: /global\.set \$__enumc_epoch/.test(body), restore: /global\.set \$__heap \(local\.get \$\S*heap_save\d+\)/.test(body), calls: [...body.matchAll(/\(call (\$[^ )]+)/g)].map(c => c[1]) })
    }
    // a frame reaches a fill through its calls (the fixpoint the pass runs)
    const reaches = new Set([...funcs].filter(([, f]) => f.fill).map(([n]) => n))
    for (let grew = true; grew;) { grew = false; for (const [n, f] of funcs) if (!reaches.has(n) && f.calls.some(c => reaches.has(c))) { reaches.add(n); grew = true } }
    const user = [...funcs.keys()].filter(n => /^\$(f|g|main)/.test(n))
    is(user.filter(n => funcs.get(n).restore && reaches.has(n) && !funcs.get(n).bump).join(' '), '', `O${optimize}: a frame that restores and reaches a fill moves the epoch`)
    is(user.filter(n => funcs.get(n).bump && !funcs.get(n).restore).join(' '), '', `O${optimize}: the epoch moves only where a frame restores`)
    if (optimize >= 2) ok(user.some(n => funcs.get(n).restore && reaches.has(n) && funcs.get(n).bump), `O${optimize}: a frame that reaches the fill is rewound, with the epoch moved`)
  }
})

// The phase checkpoint's verdict (module/core.js `__park_mark` to `__park_end`,
// scripts/self.js checkpointPhase): the escape flag read over a phase as a
// rewound frame reads it over a call.
test('phase checkpoint: the escape flag says whether a phase wrote into nothing older than itself', () => {
  const src = `const keep = []
    const pure = (n) => { const m = new Map(); for (let i = 0; i < n; i++) m.set('k' + i, [i, i + 1]); return m.size }
    const keyed = (n) => { let len = 0; for (let i = 0; i < n; i++) len += JSON.stringify([i, [i + 1]]).length; return len }
    const sorted = (n) => { const lists = new Map(); let t = 0; for (let i = 0; i < n; i++) { lists.set(i & 3, [i, n - i]); (lists.get(i & 3) ?? []).push(i); t += [n - i, i].slice().sort((a, b) => a - b)[0] } return t }
    const files = (n) => { const a = [n, n + 1]; keep.push(a); return a.length }
    const guarded = (n) => { let s = 0; try { s = pure(n) } finally { s += 1 } return s }
    const over = (run, n) => { const mark = __park_mark(), esave = __park_enter(), lsave = __park_low_enter(), bsave = __park_base_enter(mark); const r = run(n); const safe = __park_safe(mark); __park_end(esave, bsave, lsave); return safe * 10 + (r > 0 ? 1 : 0) }
    export let verdictPure = (n) => over(pure, n)
    export let verdictFiles = (n) => over(files, n)
    export let verdictGuarded = (n) => over(guarded, n)
    export let verdictKeyed = (n) => over(keyed, n)
    export let verdictSorted = (n) => over(sorted, n)
    export let nested = (n) => { const mark = __park_mark(), esave = __park_enter(), lsave = __park_low_enter(), bsave = __park_base_enter(mark); const inner = over(files, n); const safe = __park_safe(mark); __park_end(esave, bsave, lsave); return safe * 100 + inner }`
  for (const optimize of levels(1, 2, 3)) {
    const ex = jz(src, { optimize }).exports
    is(ex.verdictPure(50), 11, `O${optimize}: a phase allocating for its result alone is safe`)
    is(ex.verdictFiles(5), 1, `O${optimize}: a phase filing a value into older storage is not`)
    is(ex.nested(5), 1, `O${optimize}: nor is the phase around it`)
    is(ex.verdictPure(50), 11, `O${optimize}: and the flag is handed back: a safe phase after an unsafe one`)
    is(ex.verdictGuarded(50), 11, `O${optimize}: a handler inside the phase takes the lowest since the mark, not the lows before it`)
    is(ex.verdictKeyed(20), 11, `O${optimize}: the JSON writer's buffers are the call's own: stringifying is no escape`)
    is(ex.verdictSorted(20), 11, `O${optimize}: a store into a receiver read once into a local names the receiver (plan/site-receivers.js)`)
  }
})

// A checkpoint taken inside a phase (scripts/self.js checkpointPhase within an
// assemble phase, a solve within the summary) parks its result into the lane
// above the heap, rewinds and reads it back: the lane's cursors are scratch
// and its writers keep nothing, so the phase around it stays safe.
test('phase checkpoint: a checkpoint taken inside a phase is no escape of the phase', () => {
  const src = `const over = (run, n) => { const mark = __park_mark(), esave = __park_enter(), lsave = __park_low_enter(), bsave = __park_base_enter(mark); const r = run(n); const safe = __park_safe(mark); __park_end(esave, bsave, lsave); return safe * 10 + (r > 0 ? 1 : 0) }
    const taken = (n) => {
      const mark = __park_mark(), state = __durable_state(), esave = __park_enter(), lsave = __park_low_enter(), bsave = __park_base_enter(mark)
      const made = []
      for (let i = 0; i < n; i++) made.push([i, i * 2])
      let out = made
      if (__park_safe(mark)) {
        __park_begin(); __park_write_u32(made.length)
        for (let i = 0; i < made.length; i++) { __park_write_u32(made[i][0]); __park_write_f64(made[i][1] + 0.5) }
        __park_finish(); __park_rewind_to(mark, state)
        const len = __park_read_u32()
        out = []
        for (let i = 0; i < len; i++) out.push([__park_read_u32(), __park_read_f64()])
      }
      __park_end(esave, bsave, lsave)
      let s = 0
      for (const [a, b] of out) s += a + b
      return s
    }
    export let outer = (n) => over(taken, n)`
  for (const optimize of levels(1, 2, 3)) {
    is(jz(src, { optimize }).exports.outer(40), 11, `O${optimize}: the phase around a taken checkpoint is safe`)
  }
})

// A postfix update of a member or an outer binding is the census's site, and
// the emitter steps it through its reference, not through `emit`: the site is
// marked and flagged there (emit/incdec.js), never left for the pass to zero
// the flag at the frame's entry.
test('frame effects: a postfix member update is a flagged site, not an escape at the frame\'s entry', () => {
  const shapes = {
    'a computed index': 'const serial = [0, 0]\nexport const mint = (name) => name + serial[serial.length - 1]++\nexport const main = () => mint("a").length',
    'a nested member': 'const ctx = { names: { prepare: 0 } }\nexport const fresh = () => ctx.names.prepare++\nexport const main = () => fresh() + fresh()',
    'an outer binding in an expression': 'let idx = 0\nexport const step = (s) => s.charCodeAt(idx++)\nexport const main = () => step("ab") + step("ab")',
    'a member beside BigInts': 'const o = { n: 0 }\nlet big = 1n\nexport const fresh = () => o.n++\nexport const main = () => { big = big + 1n; return fresh() + fresh() }',
  }
  for (const [what, src] of Object.entries(shapes)) for (const optimize of levels(1, 2)) {
    const why = []
    is(jz(src, { optimize, whyNotRewind: (name, reason) => why.push(name + ': ' + reason) }).exports.main(), oracle(src).main(), `O${optimize}: ${what} steps as JS does`)
    is(why.filter(w => /left unflagged|at entry/.test(w)).join('; '), '', `O${optimize}: ${what} leaves no site unflagged`)
  }
})

// The sweep keeps a statement's meaning: an optional chain short-circuits as a
// whole, a receiver read once is the one the statement would have evaluated.
test('plan/site-receivers: a hoisted receiver keeps the statement\'s meaning, and an optional chain stays whole', () => {
  const src = `const readers = new Map([['a', { sites: [] }]])
    const readerFor = (p) => readers.get(p)
    export let note = (p, n) => { readerFor(p)?.sites.push(n); const r = readerFor(p); return r ? r.sites.length : -1 }
    const lists = new Map()
    export let add = (k, v) => { (lists.get(k) ?? lists.set(k, []).get(k)).push(v); return lists.get(k).length }
    export let last = (xs) => { xs[xs.length - 1].n = (xs[xs.length - 1].n ?? 0) + 1; return xs[xs.length - 1].n }
    export let main = () => note('a', 1) * 100 + note('b', 2) * 10 + add('k', 1) + add('k', 2) + last([{ n: 0 }, { n: 4 }])`
  for (const optimize of levels(1, 2, 3)) is(jz(src, { optimize }).exports.main(), oracle(src).main(), `O${optimize}`)
})

// A receiver the emitter cannot read again (an element a collection hands
// out, an element at a computed index, a call's result) is kept as the site
// evaluates it, and the flag goes down to the storage it named: a frame
// restores where that storage was its own, and keeps what it stored where it
// was older.
test('frame effects: a receiver the emitter cannot read again is kept as it is evaluated', () => {
  const src = `const store = { lists: [[], []] }
    const table = new Map([['k', []]])
    const fresh = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a }
    export let older = (n) => { n >= 0 && store.lists[n % 2].push({ v: n }); return store.lists[n % 2].length }
    export let elem = (n) => { n >= 0 && table.get('k').push({ v: n }); return table.get('k').length }
    export let ownCall = (n) => { n >= 0 && fresh(n).push({ v: n }); return n }
    export let ownElem = (n) => { const m = new Map(); m.set('k', []); for (let i = 0; i < n; i++) m.get('k').push({ v: i }); return m.get('k').length }
    export let init = (n) => { let idx = null; for (let i = 0; i < n; i++) if (i % 3) (idx ??= []).push({ v: i }); return idx ? idx.length : 0 }
    export let sum = () => { let s = 0; for (const o of store.lists[0]) s += o.v; for (const o of store.lists[1]) s += o.v; for (const o of table.get('k')) s += o.v; return s }`
  const calls = ['older', 'elem', 'ownCall', 'ownElem', 'init']
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }), js = oracle(src)
    for (let i = 0; i < 40; i++) for (const f of calls) is(m.exports[f](i), js[f](i), `O${optimize}: ${f}(${i})`)
    is(m.exports.sum(), js.sum(), `O${optimize}: what the calls stored into older receivers they evaluated stays`)
    if (!optimize) continue
    const heap = () => m.instance.exports.__jz_heap?.value ?? 0
    for (const f of ['ownCall', 'ownElem', 'init']) {
      m.exports[f](20)
      const before = heap()
      for (let i = 0; i < 20; i++) m.exports[f](20)
      is(heap(), before, `O${optimize}: ${f} restores the heap, its receivers its own`)
    }
  }
  const wat = compile(src, { wat: true, ...TAPE })
  for (const name of calls) ok(!/\(global\.set \$__esc \(i32\.const 0\)\)/.test(funcWat(wat, name)), `${name}: no store lowers the flag to zero`)
})

test('frame effects: a builtin called by name is listed by what it keeps', () => {
  // One the census does not list is an escape with no address at every call of it: the calls it sits in keep their memory.
  compileInProcess('export let f = () => 1')
  includeAllMods()
  // what the emitter dispatches by these names is syntax, no callee
  const SYNTAX = new Set(['let', 'const', 'export', 'block', 'throw', 'catch', 'finally', 'return', 'u+', 'u-', 'postfix', 'instanceof', 'void', 'if', 'for', 'while', 'label', 'unreachable',
    'break', 'continue', 'this', 'typeof', 'str', 'strcat', 'delete', 'in', '__key', 'navigator.hardwareConcurrency'])
  // the host keeps the callback it schedules and what a request or a file is handed; the rest the emitter alone calls
  const KEEPS = new Set(['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch', 'fs.read', 'fs.write',
    '__ptr_is', '__throw_method_receiver', '__raw_prop', '__stored_prop', '__data_prop', '__data_key', '__raw_local', '__iter_arr_ctor', '__typed_len',
    // a host global and the host's construct, instanceof and typeof of one (module/web.js): calls of the host
    '__host_global', '__host_typeof', '__host_new', '__host_instanceof'])
  // the park lane's writers and readers keep nothing: a checkpoint taken inside a phase leaves it safe
  ok(['__park_begin', '__park_finish', '__park_rewind', '__park_rewind_to', ...['u8', 'u32', 'f64', 'i64', 'str', 'ref', 'bytes'].flatMap(t => ['__park_write_' + t, '__park_read_' + t])]
    .every(listedBuiltin), 'the park lane is listed')
  const names = Object.keys(ctx.core.emit).filter(k => !k.includes(':') && /^[A-Za-z_$]/.test(k) && !SYNTAX.has(k))
  ok(names.length > 200, `the runtime's names are read: ${names.length}`)
  is(names.filter(n => !listedBuiltin(n) && !KEEPS.has(n)).join(' '), '', 'every name is listed, or kept on purpose')
  is([...KEEPS].filter(n => listedBuiltin(n) || ctx.core.emit[n] == null).join(' '), '', 'and no name is kept that is listed, or gone')
  ok(listedBuiltin('\uE000key'), 'canonical property-key conversion keeps only its conversion effects')
  // Each of these kept a call's memory while the census took it for an escape.
  const kept = {
    'a lane operation': `export function f(n) { const t = [n, n + 1, 'k' + n + 'zzzzzzzzzzzzzzzzzz']; let x = f32x4.splat(n); x = f32x4.add(x, x); return (f32x4.lane(x, 0) + t[2].length) | 0 }`,
    'a random identifier': `export function f(n) { const s = crypto.randomUUID(); return s.length | 0 }`,
    'random bytes': `export function f(n) { const a = new Uint8Array(16); crypto.getRandomValues(a); return a.length | 0 }`,
    'an error of a kind the list left out': `export function f(n) { const e = new URIError('x' + n + 'zzzzzzzzzzzzzzzzzz'); return e.message.length | 0 }`,
    'a text encoder': `export function f(n) { const b = new TextEncoder().encode('x' + n + 'zzzzzzzzzzzzzzzzzz'); return b.length | 0 }`,
    'a text decoder': `export function f(n) { const s = new TextDecoder().decode(new Uint8Array([104, 105, 48 + n])); return s.length | 0 }`,
    'a derived class marking its members': `class A { constructor(x) { this.x = x } a() { return this.x } }
      class B extends A { constructor(x) { super(x); this.y = x + 1 } b() { return this.y + this.a() } }
      export function f(n) { const vs = [new B(n), new B(n + 1)]; return vs[n & 1].b() | 0 }`,
  }
  // (two of the class's objects, one picked by the argument: one object built and read where it stands is never built, and its module has no memory)
  for (const [what, src] of Object.entries(kept)) for (const optimize of levels(2, 3)) {
    const { exports: m, memory } = jz(src, { optimize })
    is(growth(memory, () => m.f(3), 20), 0, `${what} keeps nothing at ${optimize}`)
  }
})

test('frame effects: a call that opens the runtime\'s iterator records keeps nothing past the first of a round', () => {
  // The records are made as the module starts (src/std/iter.js): a call that made one kept all it allocated beside
  // it.
  const first = (src, args, optimize) => {
    const { exports: m, memory } = jz(src, { optimize }), js = oracle(src), kept = [], reset = []
    for (let i = 0; i < 3; i++) { const used = memory.used; is(m.f(...args, i), js.f(...args, i), `call ${i} at ${optimize}`); kept.push(memory.used - used) }
    memory.reset()
    for (let i = 0; i < 2; i++) { const used = memory.used; is(m.f(...args, i), js.f(...args, i), `call ${i} past a reset at ${optimize}`); reset.push(memory.used - used) }
    return [kept, reset]
  }
  const pair = 'export function f(x, n) { const t = [n, n + 1, n + 2]; const [a, b] = x; return (a | 0) + (b | 0) + t.length }'
  const set = 'export function f(x, n) { const t = [n, n + 1]; const [a, b] = new Set([n, n + 5]); return (a | 0) + (b | 0) + t.length }'
  // five patterns open at once: one record more than the module made
  const deep = 'export function f(x, n) { const t = [n, n + 1]; const [[[[[a]]]], b] = x; return (a | 0) + (b | 0) + t.length }'
  const once = ([kept, reset]) => kept[0] > 0 && kept[0] < 512 && kept[1] === 0 && kept[2] === 0 && reset[0] > 0 && reset[0] < 512 && reset[1] === 0
  const none = ([kept, reset]) => [...kept, ...reset].every(n => n === 0)
  for (const optimize of levels(0, 2, 3)) {
    const over = first(pair, [[3, 4]], optimize), set2 = first(set, [0], optimize)
    // (an array argument is read by position behind Array.isArray, no iterator record opening,
    // where the pattern's version runs: `versionArrayPatterns`, off at level 0 and the size tier)
    if (optimize === 0) ok(once(over), `a pattern over an array argument at 0 opens a record once: ${over.join(' | ')}`)
    else ok(none(over), `a pattern over an array argument keeps nothing at ${optimize}: ${over.join(' | ')}`)
    ok(once(set2), `a pattern over a Set at ${optimize}: ${set2.join(' | ')}`)
    const [kept, reset] = first(deep, [[[[[[7]]]], 2]], optimize)
    ok(kept[0] > 0 && kept[1] === 0 && kept[2] === 0, `a record past the module's is made once at ${optimize}: ${kept}`)
    ok(reset[0] > 0 && reset[1] === 0, `and once more past a reset, which took it: ${reset}`)
  }
})

test('frame effects: what a store\'s operand allocates is no growth of its receiver', () => {
  // The check of a store that escapes only where it allocates stands past its operands.
  const churn = `export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
  const quiet = {
    'an element of a module array': [`const out = [0, 0]
      export function f(n) { out[0] = [n, 2, 3].length + n; return 1 }`, 'out.join()'],
    'a property made by the first store': [`const p = {}
      export function f(n) { p.size = [n, 2, 3].length + n; return 1 }`, '"p" + p.size'],
    'an argument of a method that stores': [`const out = []
      export function f(n) { if (out.length < 4) out.push([n, 2].length + n); else out[n & 3] = [n].length + n; return 1 }`, 'out.join()'],
    'a compound store': [`const out = [0, 0]
      export function f(n) { out[1] += [n, 2].length; return 1 }`, 'out.join()'],
  }
  for (const [what, [body, read]] of Object.entries(quiet)) {
    const src = `${body}\n export let read = () => ${read}\n ${churn}`
    for (const optimize of levels(0, 2, 3, 'size')) {
      const { exports: m, memory } = jz(src, { optimize }), js = oracle(src)
      for (let i = 0; i < 20; i++) { m.f(i); m.churn(3); js.f(i); js.churn(3) }
      const used = memory.used
      for (let i = 20; i < 40; i++) { m.f(i); js.f(i) }
      is(memory.used - used, 0, `${what}: a call keeps nothing at ${optimize}`)
      m.churn(8); js.churn(8)
      is(m.read(), js.read(), `${what}: what it stored reads back at ${optimize}`)
    }
  }
  // The store that does grow, and the key made a string before the operand, keep the call.
  const kept = {
    'a store past the end': [`const out = []
      export function f(n) { out[n] = [n, 2, 3].length + n; return 1 }`, 'out.join()'],
    'a key made a string': [`const o = {}
      export function f(n) { o['a_key_too_long_to_pack_' + (n & 7)] = [n, 2].length + n; return 1 }`, 'Object.keys(o).sort().map(k => k + ":" + o[k]).join()'],
    'an operand that grows the receiver itself': [`const out = []
      export function f(n) { out[0] = out.push(n) * 2 + [n].length; return 1 }`, 'out.join()'],
    'an operand that is the value kept': [`const out = [0, 0, 0, 0]
      export function f(n) { out[n & 3] = [n, [n + 1, 'v' + n + 'zzzzzzzzzzzzzzzz']]; return 1 }`, 'out.map(x => x[0] + ":" + x[1][1]).join()'],
  }
  for (const [what, [body, read]] of Object.entries(kept)) {
    const src = `${body}\n export let read = () => ${read}\n ${churn}`
    for (const optimize of levels(0, 2, 3, 'size')) {
      const m = jz(src, { optimize }).exports, js = oracle(src)
      for (let i = 0; i < 40; i++) { m.f(i); m.churn(3); js.f(i); js.churn(3) }
      is(m.read(), js.read(), `${what}: what it stored reads back at ${optimize}`)
    }
  }
})

test('frame effects: a value read off the receiver it is stored into is no escape', () => {
  // The receiver held the value already: the store hands it nothing, and asks nothing.
  // (a store asks its value by `__esc_new`, or by the one call that asks it and lowers, `__esc_put`)
  const asks = (src) => (funcWat(compile(src, { wat: true, ...TAPE }), 'f').match(/__esc_(new|put)/g) ?? []).length
  const copy = 'export function f(a, n) { for (let i = 0; i < n; i++) a[i] = a[i + 1] }'
  const swap = 'export function f(a, n) { for (let i = 0, j = n - 1; i < j; i++, j--) { const t = a[i]; a[i] = a[j]; a[j] = t } }'
  const path = 'export function f(o, n) { for (let i = 0; i < n; i++) o.list[i] = o.list[n - i] }'
  is(asks(copy), 0, 'an element of the receiver')
  is(asks(swap), 0, 'a local bound once to an element of it')
  is(asks(path), 0, 'a path read twice with nothing run between')
  // Another receiver's element, a receiver rebound, a local written twice, a key that runs a call: asked.
  ok(asks('export function f(a, b, n) { for (let i = 0; i < n; i++) a[i] = b[i] }') > 0, 'an element of another receiver')
  ok(asks('export function f(a, b, n) { const t = a[0]; a = b; a[1] = t }') > 0, 'the receiver rebound since the read')
  ok(asks('export function f(a, b, n) { let t = a[0]; t = b[0]; a[1] = t }') > 0, 'a local written again')
  ok(asks('export function f(a, b) { const t = a[0]; { const a = b; a[1] = t } }') > 0, 'a receiver of the same name in a block of its own')
  ok(asks('export function f(a, b) { { const t = a[0]; b[0] = 1 } { const t = b[0]; a[1] = t } }') > 0, 'a local of the same name bound to another read')
  ok(asks('function k(n) { return n > 0 ? k(n - 1) : 0 }\n export function f(a, n) { a[k(n)] = a[n] }') > 0, 'a key that runs a call')
  const src = `let keep = [0, 0, 0]
    export function rev(a, n) { for (let i = 0, j = n - 1; i < j; i++, j--) { const t = a[i]; a[i] = a[j]; a[j] = t } return n }
    export function f(n) { const u = [{ v: n }, { v: n + 1 }, 's' + n + 'xxxxxxxxxxxxxxxx']; for (let i = 0; i < 3; i++) keep[i] = u[i]; rev(keep, 3); return keep.length }
    export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }
    export let read = () => keep[0] + ':' + keep[1].v + ':' + keep[2].v`
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports, js = oracle(src)
    for (const x of [m, js]) { x.f(3); x.churn(64); x.f(5); x.churn(64) }
    is(m.read(), js.read(), `values another receiver held stay, O${optimize}`)
  }
  // A getter makes the value it yields: the receiver never held it.
  const made = `const box = { kept: null, get fresh() { return { v: 7 } } }
    export function f(k, name) { box[k] = box[name]; return 1 }
    export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }
    export let read = () => 'v' + box.kept.v`
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(made, { optimize }).exports, js = oracle(made)
    for (const x of [m, js]) { x.f('kept', 'fresh'); x.churn(64); x.f('kept', 'fresh'); x.churn(64) }
    is(m.read(), js.read(), `a getter's value read by a computed key stays, O${optimize}`)
  }
})

test('frame effects: an element store writes no binding, and a runtime import keeps nothing it is handed', () => {
  const fill = 'export function f(n) { const a = []; for (let i = 0; i < n; i++) a[i] = i * 2; let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s }'
  // The checked twin also accepts counters beyond the array-index domain.
  // Its property-table store requires the escape flag; numeric-index calls
  // still release all their temporary storage.
  ok(rewinds(fill), 'the local array frame can restore its heap')
  for (const optimize of levels(1, 2, 3, 'size')) {
    const { exports: m, memory } = jz(fill, { optimize }), js = oracle(fill)
    for (const n of [0, 0, 1, 20, 2.5, -1, NaN, 1]) {
      is(m.f(n), js.f(n), `local fill at ${n}, O${optimize}`)
      is(growth(memory, () => m.f(n), 20), 0, `local fill releases storage at ${n}, O${optimize}`)
    }
  }
  const log = 'export function f(n) { const t = new Array(n).fill(0); console.log(t.length); return t.length }'
  ok(rewinds(log) && !flagged(log), 'console.log decodes its arguments: a plain rewind')
})

test('frame effects: a function only its own body names has no frame, and no body', () => {
  // `clone` is never called, only named by its own `node.map(clone)`: nothing
  // runs it (compile/plan/unreached.js), so no frame asks its result, of
  // which the summary saw no value.
  const wat = compile(`import { twice } from './util.js'
    export let f = (x) => { const t = [x, x]; return twice(t[0] + t[1]) }`, { ...TAPE, wat: true, modules: {
    './util.js': 'export const clone = (node) => Array.isArray(node) ? node.map(clone) : node; export const twice = (x) => x * 2' } })
  ok(!wat.includes('clone'), 'it left nothing')
})

test('frame effects: arrays a parameter default pushes into the caller keep their values', () => {
  // the rewind freed them, and the next call's temporary overwrote them (63/0 at O2)
  const src = `const f = (out, n, x = out.push([n, n + 1])) => n
    const g = (n) => [n, n, n, n, n, n, n, n].length
    export let run = (n) => { const out = []; let s = 0; for (let i = 0; i < n; i++) s += f(out, i) + g(i); let t = 0; for (const p of out) t += p[0] * 10 + p[1]; return s + '/' + t }`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.run(6), oracle(src).run(6), `O${optimize}`)
})

test('frame effects: a local a closure made in a declaration rebinds is no fresh local', () => {
  // the census stopped at `const alias = …` and took `buf` for fresh storage: the
  // rewind freed the pushed pair, and g's arrays overwrote it (NaN at O2)
  const src = `const keep = []
    export function f(n) { let buf = []; const alias = () => { buf = keep; return () => 0 }; alias(); buf.push([n, n + 1]); return keep.length }
    export function g(m) { const z = []; for (let i = 0; i < m; i++) z.push([i * 100, i * 100 + 1]); let s = 0; for (const p of z) s += p[0]; return keep[0][0] * 10 + keep[0][1] + s }`
  const js = oracle(src); js.f(3)
  for (const optimize of levels(0, 2, 3)) { const m = jz(src, { optimize }).exports; m.f(3); is(m.g(8), js.g(8), `O${optimize}`) }
  ok(/^kept on a call that runs an escape: grows buf/.test(whyNot(src)), 'the push into what the closure rebound is a store into storage of unknown age')
})

test('frame effects: a function with parameters rewinds when its allocations stay in the frame', () => {
  ok(rewinds('export function f(a, p) { const t = new Float64Array(a.length); for (let i = 0; i < a.length; i++) t[i] = a[i] * p; let s = 0; for (let i = 0; i < t.length; i++) s += t[i]; return s }'), 'a typed temporary sized by a parameter')
  ok(rewinds('const out = new Float64Array(8); export function f(n) { const t = new Float64Array(n); for (let i = 0; i < n; i++) t[i] = i; for (let i = 0; i < 8; i++) out[i] = t[i] * 2; return out[0] }'), 'numbers stored into a module typed buffer')
  ok(rewinds('const st = { t: 0 }; export function f(dt, n) { const tmp = new Array(n).fill(1); st.t = st.t + dt * tmp.length; return st.t }'), 'a number stored into a module object field')
  ok(rewinds('export function f(n) { const a = []; for (let i = 0; i < n; i++) a.push({ v: i }); return a.length }'), 'growth of a fresh local array')
  ok(rewinds('export function f(s, n) { let t = ""; for (let i = 0; i < n; i++) t += s; return t.length }'), 'a string built in the frame, its length read through a kernel tail call')
  ok(rewinds('export function f(n) { const m = new Map(); for (let i = 0; i < n; i++) m.set(i, i * 2); return m.size }'), 'a fresh Map')
  ok(rewinds('export function f(s, n) { const o = { name: s + "!", n }; return o.name.length + o.n }'), 'a fresh object holding a fresh string')
})

test('frame effects: a rewound function with parameters computes the same values as JS, and the heap stays put', () => {
  const src = `export function f(a, p) { const t = new Float64Array(a.length); for (let i = 0; i < a.length; i++) t[i] = a[i] * p; let s = 0; for (let i = 0; i < t.length; i++) s += t[i]; return s }
    export function g(n) { const a = []; for (let i = 0; i < n; i++) a.push({ v: i }); let s = 0; for (let i = 0; i < a.length; i++) s += a[i].v; return s }
    export function h(s, n) { let t = ""; for (let i = 0; i < n; i++) t += s; return t.length }`
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize })
    const heap = () => m.instance.exports.__jz_heap?.value ?? 0
    for (let r = 0; r < 50; r++) {
      is(m.exports.f(new Float64Array([1, 2, 3]), 2), 12, `O${optimize} round ${r}: f`)
      is(m.exports.g(10), 45, `O${optimize} round ${r}: g`)
      is(m.exports.h('abc', 100), 300, `O${optimize} round ${r}: h`)
    }
    const before = heap()
    for (let r = 0; r < 50; r++) { m.exports.g(10); m.exports.h('abc', 100) }
    if (optimize) is(heap(), before, `O${optimize}: fifty more calls allocate nothing that outlives them`)
  }
})

// restores the heap pointer at the top of each iteration (optimize/loop-rewind.js).

test('frame effects: a loop building a temporary per iteration runs in constant memory, and an escaping one keeps its values', () => {
  const src = `export function temps(n) { let s = 0; for (let i = 0; i < n; i++) { const m = new Map(); m.set('k', i); s += m.get('k') } return s }
    export function carried(n) { let prev = null, s = 0; for (let i = 0; i < n; i++) { const cur = [i, i * 2]; if (prev) s += prev[1]; prev = cur } return s + prev[0] }
    export function pushed(n) { const out = []; for (let i = 0; i < n; i++) { const t = [i]; out.push(t) } let s = 0; for (const t of out) s += t[0]; return s }
    export function returned(n) { for (let i = 0; i < n; i++) { const t = [i, i]; if (i === 3) return t[1] } return -1 }
    export function joined(n) { let s = ''; for (let i = 0; i < n; i++) { const t = 'ab' + i; s += t } return s.length }
    export function kept(n) { const fs = []; for (let i = 0; i < n; i++) { const t = [i]; fs.push(() => t[0]) } let s = 0; for (const f of fs) s += f(); return s }`
  const want = { temps: 200 * 199 / 2, carried: (() => { let prev = null, s = 0; for (let i = 0; i < 200; i++) { const cur = [i, i * 2]; if (prev) s += prev[1]; prev = cur } return s + prev[0] })(), pushed: 200 * 199 / 2, returned: 3, joined: 'ab'.length * 200 + [...Array(200).keys()].join('').length, kept: 200 * 199 / 2 }
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize })
    for (const [name, value] of Object.entries(want)) is(m.exports[name](200), value, `O${optimize}: ${name}`)
    const heap = () => m.instance.exports.__jz_heap?.value ?? 0
    const before = heap(); m.exports.temps(200); if (optimize >= 2) is(heap(), before, `O${optimize}: the Map temporaries never accumulate`)
  }
  const wat = compile(src, { wat: true, optimize: 2 })
  ok(/lrw\d/.test(funcWat(wat, 'temps')), 'the temporary loop carries the rewind marker')
  for (const name of ['carried', 'pushed', 'returned', 'joined', 'kept']) ok(!/lrw\d/.test(funcWat(wat, name)), `${name}: an iteration whose allocation escapes is not rewound`)
})

test('frame effects: whyNotRewind reports no allocation and the vetoing callee', () => {
  is(whyNot('export function f(x) { return x * 2 }'), 'no allocation')
  // A recursive callee is not inlined, so the census reaches it through the call graph.
  const viaCallee = whyNot('const cache = []; function keep(v) { cache.push(v); return v > 0 ? keep(v - 1) : 0 } export function f(n) { const t = new Array(n).fill(0); keep(t.length); return t.length }')
  is(viaCallee, 'kept on a call that runs an escape: calls keep: grows cache', 'the transitive census names the callee and its reason')
  const every = whyNot('let last = null; function keep(v) { last = [v]; return v > 0 ? keep(v - 1) : 0 } export function f(n) { const t = new Array(n).fill(0); keep(t.length); return t.length }')
  is(every, 'kept on a call that runs an escape: calls keep: outer binding last', 'a callee escaping on every call, called on every call')
})

const onTape = (m, fn) => { resetTape(); const root = fromWat(m); fn(root); return toWat(root) }
const src = (n) => JSON.stringify(n)
// What the pass made of `$f`: a restore on the escape flag, a plain restore, or none.
const mode = (s) => /esc_save/.test(s) ? 'flag' : /heap_save/.test(s) ? 'rewind' : 'none'
const alloc = ['call', '$__alloc', ['i32.const', 8]]
// What a frame gives back: a thing made and dropped (what is returned or stored is kept, and asks for no frame).
const garbage = [['drop', alloc], ['i32.const', 0]]
// The heap pointer: a module without one has no allocator, and the pass rewinds nothing.
const HEAP = ['global', '$__heap', ['mut', 'i32'], ['i32.const', 1024]]
// a loop's call past its due (module/core/reach.js `__loop_due`), of one that releases its rounds (layout.js LOOP)
const DUE = ['call', '$__loop_due', ['i32.const', 0], ['i32.const', LOOP.RELEASES], ['i32.const', 0], ['i32.const', 0]]
const DUE_FUNC = ['func', '$__loop_due', ...['$due', '$kind', '$win', '$hold'].map(n => ['param', n, 'i32']), ['result', 'i32'], ['local.get', '$due']]

test('arena rewind on the tape: the unsafe set vetoes a candidate and every caller of an unsafe function', () => {
  const m = ['module', HEAP,
    ['func', '$leak', ['result', 'i32'], alloc],
    ['func', '$f', ['result', 'i32'], ['drop', ['call', '$leak']], ...garbage],
    ['func', '$g', ['result', 'i32'], ...garbage],
  ]
  const why = []
  const out = onTape(m, root => arenaRewind(root, { rewindable: new Map([['$leak', 'i32'], ['$f', 'i32'], ['$g', 'i32']]), heapAddr: null, unsafe: new Set(['$leak']), report: (n, r) => why.push(`${n}: ${r}`) }))
  ok(!/heap_save/.test(src(out[3])), 'a caller of an unsafe function does not rewind')
  ok(/heap_save/.test(src(out[4])), 'an unrelated candidate rewinds')
  is(why.join(' | '), '$leak: escape | $f: calls $leak: escape', 'the report names the vetoing callee')
})

test('arena rewind on the tape: a user import vetoes, handed anything or nothing; an interop read or the clock does not', () => {
  const m = (callee, args) => ['module', HEAP,
    ['import', '"env"', '"x"', ['func', callee, ['param', 'f64'], ['result', 'f64']]],
    ['import', '"env"', '"now"', ['func', '$__now', ['result', 'f64']]],
    ['func', '$f', ['result', 'i32'], ['drop', ['call', callee, ...args]], ['drop', ['call', '$__now']], ...garbage],
  ]
  const run = (callee, args) => /heap_save/.test(src(onTape(m(callee, args), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null, keepsNothing: new Set(['$__now']) }))))
  ok(!run('$env.x', [['f64.const', 1]]), 'a user import with an argument may keep it')
  ok(!run('$__ext_call', [['f64.const', 1]]), 'a host function jz calls may keep its arguments')
  ok(run('$__ext_method', [['f64.const', 1]]), 'an unbound host property read hands the host nothing')
  ok(run('$__ext_get', [['f64.const', 1]]), 'a property read with the native container codec hands the host nothing')
  ok(!run('$__ext_invoke', [['f64.const', 1]]), 'calling the captured function may keep its arguments')
  ok(!run('$env.x', []), 'an import without arguments may call an export back, whose allocations the module keeps')
  ok(run('$__now', []), 'an import that keeps nothing and calls nothing back does not')
})

test('arena rewind on the tape: a kernel storing through a module-wide table vetoes, one storing into its own allocation or its parameter does not', () => {
  const m = (kernel) => ['module',
    ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
    ['global', '$__fc0', 'f64', ['f64.const', 1.5]],
    ['global', '$__heap', ['mut', 'i32'], ['i32.const', 1024]],
    ['func', '$__k', ['param', '$p', 'i32'], ['result', 'i32'], ['local', '$t', 'i32'], ...kernel],
    ['func', '$f', ['result', 'i32'], ['drop', ['call', '$__k', ['i32.const', 0]]], ...garbage],
  ]
  const run = (kernel) => /heap_save/.test(src(onTape(m(kernel), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null }))))
  ok(!run([['i32.store', ['global.get', '$__tab'], ['local.get', '$p']], ['i32.const', 0]]), 'a store through a global table')
  ok(!run([['local.set', '$t', ['i32.load', ['global.get', '$__tab']]], ['i32.store', ['local.get', '$t'], ['local.get', '$p']], ['i32.const', 0]]), 'a store through a local a table reached')
  ok(run([['i32.store', ['local.get', '$p'], ['i32.const', 1]], ['i32.const', 0]]), 'a store through the parameter is the caller\'s business')
  ok(run([['local.set', '$t', alloc], ['i32.store', ['local.get', '$t'], ['i32.const', 1]], ['local.get', '$t']]), 'a store into its own allocation is fresh memory')
  ok(run([['local.set', '$t', ['i32.trunc_f64_s', ['global.get', '$__fc0']]], ['i32.store', ['local.get', '$t'], ['i32.const', 1]], ['i32.const', 0]]), 'an immutable global is a constant, not a table')
  ok(run([['local.set', '$t', ['global.get', '$__heap']], ['i32.store', ['local.get', '$t'], ['i32.const', 1]], ['global.set', '$__heap', ['i32.add', ['local.get', '$t'], ['i32.const', 8]]], ['local.get', '$t']]), 'a bump at the heap pointer is an allocation')
})

test('arena rewind on the tape: array growth derives storage from its receiver, not capacity', () => {
  for (const grow of ['$__arr_grow', '$__arr_grow_known']) for (const held of [false, true]) {
    const m = ['module', HEAP,
      ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
      ['func', grow, ['param', '$p', 'i64'], ['param', '$n', 'i32'], ['result', 'f64'], ['f64.reinterpret_i64', ['local.get', '$p']]],
      ['func', '$__resize', ['param', '$p', 'i64'], ['result', 'i32'], ['local', '$q', 'f64'],
        ['local.set', '$q', ['call', grow,
          held ? ['i64.extend_i32_u', ['global.get', '$__tab']] : ['local.get', '$p'],
          ['i32.load', ['global.get', '$__tab']]]],
        ['i32.store', ['i32.wrap_i64', ['i64.reinterpret_f64', ['local.get', '$q']]], ['i32.const', 1]], ['i32.const', 0]],
      ['func', '$f', ['result', 'i32'], ['drop', ['call', '$__resize', ['i64.const', 0]]], ...garbage],
    ]
    const out = onTape(m, root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null }))
    is(/heap_save/.test(src(out)), !held, `${grow}: ${held ? 'table receiver retains' : 'table capacity releases'}`)
  }
})

test('arena rewind on the tape: an escape in a branch of user code raises the flag, one on every call vetoes, a kernel\'s rare path alone keeps the frame', () => {
  const m = (body) => ['module', HEAP,
    ['import', '"env"', '"x"', ['func', '$env.x', ['param', 'f64'], ['result', 'f64']]],
    ['import', '"env"', '"print"', ['func', '$__print', ['param', 'f64'], ['result', 'f64']]],
    ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
    ['func', '$__k', ['param', '$p', 'i32'], ['result', 'i32'], ['if', ['local.get', '$p'], ['then', ['global.set', '$__tab', ['local.get', '$p']]]], ['i32.const', 0]],
    ['func', '$f', ['param', '$c', 'i32'], ['result', 'i32'], body, ...garbage],
  ]
  const call = (callee) => ['drop', ['call', callee, callee === '$__k' ? ['local.get', '$c'] : ['f64.const', 1]]]
  const branch = (x) => ['if', ['local.get', '$c'], ['then', x]]
  const run = (body, opts = {}) => mode(src(onTape(m(body), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null, censused: new Set(['$f']), ...opts }))))
  is(run(branch(call('$env.x'))), 'flag', 'a user import called in a branch raises the flag where it runs')
  is(run(['block', branch(['return', ['i32.const', 0]]), call('$env.x')]), 'flag', 'past a return it may not run either')
  is(run(call('$env.x')), 'none', 'one called on every call keeps the frame')
  // a branch leaves the instruction it stands in only for a label outside it
  const loop = (label) => ['block', '$out', ['loop', '$l', ['br_if', label, ['local.get', '$c']]]]
  is(run(['block', loop('$l'), call('$env.x')]), 'none', 'past a loop branching to its own head it runs on every call')
  is(run(['block', '$far', loop('$far'), call('$env.x')]), 'flag', 'past a branch out of the block around both it may not run')
  // a label by depth: 0 the loop, 1 the block around it, 2 the block around both
  is(run(['block', loop(1), call('$env.x')]), 'none', 'a depth inside the instruction stays in it')
  is(run(['block', loop(2), call('$env.x')]), 'flag', 'a depth past it leaves')
  is(run(['block', '$far', ['block', '$near', ['br_table', '$near', '$far', ['local.get', '$c']]], call('$env.x')]), 'flag', 'a table with one label outside leaves')
  is(run(['block', ['block', '$near', ['br_table', '$near', '$near', ['local.get', '$c']]], call('$env.x')]), 'none', 'a table of labels inside stays')
  is(run(call('$__print'), { keepsNothing: new Set(['$__print']) }), 'rewind', 'a runtime import that keeps nothing it is handed is no escape')
  is(run(call('$__k')), 'none', 'a kernel escaping on a rare path: an inner frame keeps, and no call pays the protocol')
  is(run(call('$__k'), { conditional: new Map([['$f', 'outer binding x']]) }), 'flag', 'a frame with a site of its own restores by the flag the kernel lowers')
  is(run(call('$__k'), { exported: new Set(['$f']) }), 'flag', 'so does a frame the host calls')
  // the raise is a statement of its own: a pass rewriting the store reads its one operand
  const store = src(onTape(m(branch(['global.set', '$__tab', ['local.get', '$c']])), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null, censused: new Set(['$f']) })))
  ok(store.includes('["global.set","$__esc",["i32.const",0]],["global.set","$__tab",["local.get","$c"]]'), 'the flag rises before the store: ' + store.slice(store.indexOf('"then"'), store.indexOf('"then"') + 120))
})

test('arena rewind on the tape: a check no frame reads goes, what it kept staying where later code reads it', () => {
  // A growth site as emit/dispatch.js leaves it: the receiver and the heap's top kept, the store, the check.
  const site = (hold, mark) => [
    ['local.set', hold, ['local.get', '$x']],
    ['local.set', mark, ['global.get', '$__heap']],
    ['f64.store', ['i32.const', 64], ['local.get', '$x']],
    ['if', ['i32.ne', ['global.get', '$__heap'], ['local.get', mark]], ['then', ['call', '$__esc_val', ['local.get', hold]]]]]
  const m = (tail) => ['module',
    ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]],
    ['global', '$__heap', ['mut', 'i32'], ['i32.const', 1024]],
    ['func', '$__esc_val', ['param', '$v', 'f64'], ['global.set', '$__esc', ['i32.wrap_i64', ['i64.reinterpret_f64', ['local.get', '$v']]]]],
    ['func', '$__ptr_type', ['param', '$p', 'i64'], ['result', 'i32'], ['i32.wrap_i64', ['i64.shr_u', ['local.get', '$p'], ['i64.const', 47]]]],
    ['func', '$g', ['param', '$x', 'f64'], ['result', 'f64'], ['local', '$\uE000esch0', 'f64'], ['local', '$\uE000esch1', 'i32'], ['local', '$pt', 'i32'],
      ...site('$\uE000esch0', '$\uE000esch1'),
      // a test that sets a local later code reads, as optimize/numbering.js shares a receiver's type
      ['if', ['i32.ne', ['local.tee', '$pt', ['call', '$__ptr_type', ['i64.reinterpret_f64', ['local.get', '$x']]]], ['i32.const', 3]], ['then', ['global.set', '$__esc', ['i32.const', 0]]]],
      ['drop', ['local.get', '$pt']],
      tail],
  ]
  const run = (tail) => src(onTape(m(tail), root => arenaRewind(root, { rewindable: new Map(), heapAddr: null }))[5])
  const gone = run(['local.get', '$x'])
  ok(!/"\$__esc/.test(gone) && !/esch/.test(gone.replace(/\["local","[^"]*","\w+"\],?/g, '')), 'the check, the lowering and what they kept are gone: ' + gone)
  ok(/"f64.store"/.test(gone), 'the store stays')
  ok(/"local.tee","\$pt"/.test(gone), 'the test that sets $pt stays, dropped')
  // a pass before this one read the receiver once into the site's local: its write stays
  const read = run(['local.get', '$\uE000esch0'])
  ok(/"local.set","\$\uE000esch0"/.test(read) && !/"\$__esc/.test(read), 'the local later code reads keeps its write: ' + read)
})

test('arena rewind on the tape: a lowering stays only where a frame or the host reads the flag', () => {
  // `$f` runs an escape in a branch and allocates nothing: no frame of the module restores by the flag.
  const m = (body) => ['module', HEAP,
    ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]],
    ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
    ['func', '$f', ['param', '$c', 'i32'], ['result', 'i32'],
      ['if', ['local.get', '$c'], ['then', ['global.set', '$__esc', ['i32.const', 0]], ['global.set', '$__tab', ['local.get', '$c']]]], ...body],
  ]
  const run = (body, opts = {}) => src(onTape(m(body), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null, censused: new Set(['$f']), userGlobals: new Set(['__tab']),
    conditional: new Map([['$f', 'outer binding tab']]), ...opts }))[4])
  ok(!/"\$__esc"/.test(run([['i32.const', 0]])), 'a frame that allocates nothing restores nothing: the lowering goes')
  ok(/"global.set","\$__esc",\["i32.const",0\]/.test(run(garbage)), 'a frame that restores by the flag keeps it')
  ok(/"global.set","\$__esc",\["i32.const",0\]/.test(run([['i32.const', 0]], { exportInner: new Map([['f', '$f']]) })), 'so does a function whose calls the host releases')
})

test('arena rewind on the tape: the log made at start goes where no frame walks from it', () => {
  const m = (body) => ['module', HEAP,
    ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]], ['global', '$__base', ['mut', 'i32'], ['i32.const', -1]],
    ['global', '$__roots', ['mut', 'i32'], ['i32.const', 0]], ['global', '$__rootn', ['mut', 'i32'], ['i32.const', 0]],
    ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
    ['func', '$__survive', ['param', '$mark', 'i32'], ['result', 'i32'], ['global.get', '$__heap']],
    ['func', '$__root_reset', ['global.set', '$__rootn', ['i32.const', 0]]],
    ['func', '$__start', ['global.set', '$__roots', ['call', '$__alloc', ['i32.const', 2048]]], ['global.set', '$__tab', ['i32.const', 1]]],
    ['func', '$f', ['param', '$c', 'i32'], ['result', 'i32'],
      ['if', ['local.get', '$c'], ['then', ['global.set', '$__esc', ['i32.const', 0]], ['global.set', '$__tab', ['local.get', '$c']]]], ...body],
  ]
  const run = (body) => { const out = onTape(m(body), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null, censused: new Set(['$f']), userGlobals: new Set(['__tab']),
    conditional: new Map([['$f', 'outer binding tab']]) }))
    // the frame's release past the result's question is out of line: the kernel walks
    const give = out.find(n => n[1] === '$__frame_give'), f = src(out.find(n => n[1] === '$f'))
    return [src(out.find(n => n[1] === '$__start')), /"call","\$__frame_give"/.test(f) && give && /"call","\$__survive"/.test(src(give)) ? f : '']
  }
  const [kept, walked] = run(garbage)
  ok(/"global.set","\$__roots"/.test(kept) && walked !== '', 'a frame that walks keeps the log')
  const [gone] = run([['i32.const', 0]])
  ok(!/\$__roots/.test(gone) && /"global.set","\$__tab"/.test(gone), 'with no frame to walk the allocation goes, and the start keeps the rest')
})

test('arena rewind on the tape: a mark moved past an operand goes with the check no frame reads', () => {
  // A growth site as emit/dispatch.js leaves it around an operand that allocates.
  const mark = '$\uE000esch0', body = [
    ['local.set', mark, ['global.get', '$__heap']],
    ['f64.store', ['i32.const', 64], ['block', ['result', 'f64'],
      ['if', ['i32.ne', ['global.get', '$__heap'], ['local.get', mark]], ['then', ['local.set', mark, ['i32.const', -1]]]],
      ['local.set', '$\uE000escv0', ['local.get', '$x']],
      ['if', ['i32.ne', ['local.get', mark], ['i32.const', -1]], ['then', ['local.set', mark, ['global.get', '$__heap']]]],
      ['local.get', '$\uE000escv0']]],
    ['if', ['i32.ne', ['global.get', '$__heap'], ['local.get', mark]], ['then', ['global.set', '$__esc', ['i32.const', 0]]]]]
  const m = ['module',
    ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]],
    ['global', '$__heap', ['mut', 'i32'], ['i32.const', 1024]],
    ['func', '$g', ['param', '$x', 'f64'], ['result', 'f64'], ['local', mark, 'i32'], ['local', '$\uE000escv0', 'f64'], ...body, ['local.get', '$x']]]
  const out = src(onTape(m, root => arenaRewind(root, { rewindable: new Map(), heapAddr: null }))[3])
  ok(!/"\$__esc"|"\$__heap"/.test(out) && !/"local.(set|get)","\$\uE000esch0"/.test(out), 'the mark, its moves and the check are gone: ' + out)
  ok(/"f64.store"/.test(out) && /"local.set","\$\uE000escv0"/.test(out), 'the store and its value stay')
})

test('arena rewind on the tape: acyclic safe tail calls return through cleanup; recursive tail calls veto', () => {
  const m = (callee) => ['module', HEAP,
    ['func', '$__len', ['param', '$p', 'i32'], ['result', 'i32'], ['local.get', '$p']],
    ['func', '$user', ['param', '$p', 'i32'], ['result', 'i32'], ['local.get', '$p']],
    ['func', '$f', ['result', 'i32'], ['drop', alloc], ['return_call', callee, ['i32.const', 3]]],
  ]
  const kernel = src(onTape(m('$__len'), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null }))[4])
  ok(/heap_save/.test(kernel) && !/return_call/.test(kernel) && /"call","\$__len"/.test(kernel), 'the kernel tail call is a plain call under the restore')
  const user = src(onTape(m('$user'), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null }))[4])
  ok(/heap_save/.test(user) && !/return_call/.test(user), 'a safe user leaf returns through cleanup')
  const recursive = m('$user')
  recursive[3] = ['func', '$user', ['param', '$p', 'i32'], ['result', 'i32'], ['return_call', '$f']]
  const cycle = src(onTape(recursive, root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null }))[4])
  ok(!/heap_save/.test(cycle) && /return_call/.test(cycle), 'mutual recursion retains frame elision')
  const self = src(onTape(m('$f'), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null }))[4])
  ok(!/heap_save/.test(self) && /return_call/.test(self), 'self recursion retains frame elision')
})

test('arena rewind on the tape: a tail call is a call: what its callee lowers or keeps, the frames above it read', () => {
  const m = (call, callee) => ['module', HEAP,
    ['table', '$tbl', 1, 'funcref'], ['type', '$sig', ['func', ['param', 'i32'], ['result', 'i32']]], ['elem', ['i32.const', 0], 'func', '$__k'],
    ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
    ['func', '$__k', ['param', '$p', 'i32'], ['result', 'i32'], ['if', ['local.get', '$p'], ['then', ['global.set', '$__tab', ['local.get', '$p']]]], ['i32.const', 0]],
    ['func', '$leak', ['param', '$p', 'i32'], ['result', 'i32'], alloc],
    ['func', '$mid', ['param', '$p', 'i32'], ['result', 'i32'],
      call.endsWith('indirect') ? [call, '$tbl', ['type', '$sig'], ['local.get', '$p'], ['i32.const', 0]] : [call, callee, ['local.get', '$p']]],
    ['func', '$f', ['param', '$c', 'i32'], ['result', 'i32'], ['drop', ['call', '$mid', ['local.get', '$c']]], alloc],
  ]
  const run = (call, callee, opts = {}) => {
    const why = []
    const out = src(onTape(m(call, callee), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null, exported: new Set(['$f']), report: (n, r) => why.push(`${n}: ${r}`), ...opts })).find(n => n[1] === '$f'))
    return `${mode(out)}: ${why.join(' | ')}`
  }
  is(run('call', '$__k'), 'flag: $f: kept on a call that runs an escape: calls $mid: calls $__k: global.set $__tab', 'the frame above restores by the flag the kernel lowers')
  is(run('return_call', '$__k'), run('call', '$__k'), 'reached by a tail call as well')
  is(run('call_indirect'), run('call', '$__k'), 'through the table')
  is(run('return_call_indirect'), run('call_indirect'), 'and by a tail call through it')
  const unsafe = { unsafe: new Set(['$leak']) }
  is(run('call', '$leak', unsafe), 'none: $f: calls $mid: calls $leak: escape', 'a callee that keeps on every call keeps every caller')
  is(run('return_call', '$leak', unsafe), run('call', '$leak', unsafe), 'reached by a tail call as well')
})

test('frame effects: what a callee reached by a tail call stored into a module binding survives the frames above it', () => {
  // `f` leaves by a tail call of `g`; `g` makes the module's array on its first call.
  const src = `let keep = null
    function g(n, k) {
      if (!keep) keep = new Float64Array(n)
      const out = new Float64Array(n)
      for (let i = 0; i < keep.length; i++) { keep[i] += i * k; out[i] = keep[i] * 2 }
      for (let i = 0; i < out.length; i++) out[i] += Math.sqrt(Math.abs(keep[i]))
      return out
    }
    function f(n) { return g(n, 1) }
    export let h = (n) => g(n, 2)[1]
    export let go = (n) => { const tmp = new Float64Array(16); tmp.fill(n + 1); const r = f(n); return r[3] + tmp[1] + keep.length * 1000 + keep[2] }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const m = jz(src, { optimize }).exports, js = oracle(src)
    for (let i = 0; i < 4; i++) is(m.go(40), js.go(40), `${optimize}, call ${i}: the array the first call made holds what every call added`)
    is(m.h(40), js.h(40), `${optimize}: and by a call of its own`)
  }
})

test('arena rewind on the tape: a frame whose result may be a heap value restores unless the result is of its making', () => {
  const made = ['func', '$__made', ['param', '$v', 'f64'], ['param', '$mark', 'i32'], ['result', 'i32'], ['i32.const', 0]]
  const m = (kernel, type, value) => ['module', HEAP,
    ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]], ['global', '$__base', ['mut', 'i32'], ['i32.const', -1]],
    ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
    ...(kernel ? [made] : []),
    ['func', '$f', ['param', '$c', 'i32'], ['result', type],
      ['if', ['local.get', '$c'], ['then', ['global.set', '$__esc', ['i32.const', 0]], ['global.set', '$__tab', ['local.get', '$c']]]], ['drop', alloc], value],
  ]
  const run = (kernel, type, value, opts = {}) => { const why = []; return [src(onTape(m(kernel, type, value), root => arenaRewind(root, { rewindable: new Map([['$f', type]]), asked: new Set(['$f']), heapAddr: null,
    censused: new Set(['$f']), userGlobals: new Set(['__tab']), report: (n, r) => why.push(`${n}: ${r}`), ...opts })).find(n => n[1] === '$f')), why.join(' | ')] }
  const [boxed] = run(true, 'f64', ['f64.const', 1])
  ok(/\["if",\["call","\$__made",\["local.get","\$[^"]*arena_ret0"\],\["local.get","\$[^"]*heap_save0"\]\],\["then"\],\["else",/.test(boxed), 'a tagged result is asked by the kernel, and the heap goes back in the other arm: ' + boxed.slice(0, 300))
  const [address] = run(false, 'i32', ['i32.const', 8])
  ok(/\["if",\["i32.ge_u",\["local.get","\$[^"]*arena_ret0"\],\["local.get","\$[^"]*heap_save0"\]\],\["then"\],\["else",/.test(address), 'an address is asked as it is')
  const [cond] = run(true, 'f64', ['f64.const', 1], { conditional: new Map([['$f', 'outer binding tab']]) })
  ok(/"\$__made"/.test(cond) && /esc_save/.test(cond), 'a frame that restores by the flag asks its result first')
  ok(cond.indexOf('"$__made"') < cond.lastIndexOf('"global.set","$__base"'), 'and puts the flag and the mark back whatever the result')
  // A call that left nothing above its mark gives back nothing: the comparison comes before the question.
  const above = /\["if",\["i32.gt_u",\["global.get","\$__heap"\],\["local.get","\$[^"]*heap_save0"\]\],\["then",\["if",\["call","\$__made"/
  ok(above.test(boxed) && above.test(cond), 'the result is asked only where the heap stands above the mark')
  const [lean] = run(true, 'f64', ['f64.const', 1], { optimize: { rewindGuard: false } })
  ok(!/"i32.gt_u"/.test(lean) && /"\$__made"/.test(lean), 'the size tier asks at once: no comparison at each return')
  // The release past the question is out of line.
  ok(/"call","\$__frame_give"/.test(cond) && !/"\$__survive"/.test(cond), 'a conditional frame calls the release: ' + cond.slice(0, 200))
  const [none, why] = run(false, 'f64', ['f64.const', 1])
  ok(!/heap_save/.test(none), 'with no kernel to ask a tagged result the frame keeps its heap')
  is(why, '$f: result: may hold a heap value', 'by name')
})

test('arena rewind on the tape: a frame inside another finds the base at or below its mark and does no more as it is entered', () => {
  // The base all ones (no frame reading the flag runs) stands above every mark: one
  // comparison of the mark with the base decides whether the frame is the outermost
  // reader (it starts the log, then sets the base) or one inside another (nothing).
  const m = ['module', HEAP,
    ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]], ['global', '$__base', ['mut', 'i32'], ['i32.const', -1]],
    ['global', '$__roots', ['mut', 'i32'], ['i32.const', 0]], ['global', '$__rootn', ['mut', 'i32'], ['i32.const', 0]],
    ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
    ['func', '$__survive', ['param', '$mark', 'i32'], ['result', 'i32'], ['global.get', '$__heap']],
    ['func', '$__root_reset', ['global.set', '$__rootn', ['i32.const', 0]]],
    ['func', '$f', ['param', '$c', 'i32'], ['result', 'i32'],
      ['if', ['local.get', '$c'], ['then', ['global.set', '$__esc', ['i32.const', 0]], ['global.set', '$__tab', ['local.get', '$c']]]], ...garbage],
  ]
  const f = src(onTape(m, root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null, censused: new Set(['$f']), userGlobals: new Set(['__tab']),
    conditional: new Map([['$f', 'outer binding tab']]) })).find(n => n[1] === '$f'))
  ok(/\["if",\["i32.lt_u",\["local.get","\$[^"]*heap_save0"\],\["local.tee","\$[^"]*esc_base0",\["global.get","\$__base"\]\]\],\["then",\["if",\["i32.eq",\["local.get","\$[^"]*esc_base0"\],\["i32.const",-1\]\],\["then",\["call","\$__frame_outer"\]\]\],\["global.set","\$__base",\["local.get","\$[^"]*heap_save0"\]\]\]\]/.test(f),
    'the outermost test and the base\'s lowering stand behind one comparison: ' + f.slice(0, 600))
  ok(!/"select"/.test(f), 'no select of the base at entry')
})

test('arena rewind on the tape: mutually recursive clean kernels are safe callees, and allocation counts through them', () => {
  const m = ['module', HEAP,
    ['func', '$__a', ['param', '$n', 'i32'], ['result', 'i32'], ['if', ['result', 'i32'], ['local.get', '$n'], ['then', ['call', '$__b', ['i32.sub', ['local.get', '$n'], ['i32.const', 1]]]], ['else', alloc]]],
    ['func', '$__b', ['param', '$n', 'i32'], ['result', 'i32'], ['call', '$__a', ['local.get', '$n']]],
    ['func', '$f', ['result', 'i32'], ['call', '$__b', ['i32.const', 3]]],
  ]
  const f = src(onTape(m, root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null }))[4])
  ok(/heap_save/.test(f), 'a cycle with no unsafe member is safe, and the allocation inside it makes the caller rewind')
})

test('frame effects: a cached typed-array load survives a call to a read-only callee and not a writing one', () => {
  if (onKernel()) return
  const mk = (callee) => `const a = new Float64Array(8)
    const buf = new Float64Array(4)
    function g(k) { return k <= 0 ? 0 : a[k & 7] + g(k - 1) }
    function h(k) { buf[0] = a[1]; a[0] = k + 1; return k <= 0 ? 0 : h(k - 1) }
    export function f(i, k) { const x = a[i]; const y = ${callee}(k); const z = a[i]; return x + y + z }`
  const loads = (callee) => (funcWat(compile(mk(callee), { wat: true, ...TAPE }), 'f').match(/f64\.load/g) || []).length
  is(loads('g'), 1, 'the second a[i] reuses the first across the read-only call')
  is(loads('h'), 2, 'a callee that writes a typed array forces a reload')
  const m = jz(mk('h'))
  is(m.exports.f(0, 2), 0 + 0 + 1, 'the reloaded value is the written one')
})

test('frame effects: a cached load survives a callback that stores nothing and not one that may store', () => {
  if (onKernel()) return
  const mk = (body) => `const a = new Float64Array(8)
    const cbs = [(v) => { a[0] = v + 1; return v }]
    function h(k) { ${body}; return k <= 0 ? 0 : h(k - 1) }
    export function f(i, k) { const x = a[i]; const y = h(k); const z = a[i]; return x + y + z }`
  const loads = (src) => (funcWat(compile(src, { wat: true, ...TAPE }), 'f').match(/f64\.load/g) || []).length
  const swap = 'let cb = (v) => v; const swap = () => { cb = (v) => { a[0] = v + 1; return v } }; swap()'
  is(loads(mk('Array.from([k], (v) => v + 1)')), 1, 'a map function that stores nothing keeps the load')
  for (const [what, body] of [
    // taken for a builtin that reads its arguments only
    ['an Array.from map function', 'Array.from([k], (v) => { a[0] = v + 1; return v })'],
    ['a map function the census cannot see', 'Array.from([k], cbs[0])'],
    // the census walked the arrow `cb` is declared with, not the one swap stores
    ['a rebound callback', swap + '; [k].forEach(cb)'],
    ['a rebound call', swap + '; cb(k)'],
  ]) {
    const src = mk(body)
    is(loads(src), 2, `${what}: the second a[i] reloads`)
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(0, 2), oracle(src).f(0, 2), `${what} O${optimize}`)
  }
})

// The census names what a member reaches instead of declaring it unknown: an
// accessor-named read on a kind that is no object is the array's own, a
// method on a receiver that may be nullish reaches the class's function (the
// read throws for null before any call), a constructor called plainly is
// fresh storage, a choice between fresh values is fresh. Each function here
// rewinds; before, every one was declined.
test('frame effects: members resolve through the receiver, and fresh values through a choice', () => {
  if (onKernel()) return
  const length = `class Buf { #n; constructor(n) { this.#n = n } get length() { return this.#n } }
    export let mk = (n) => new Buf(n)
    export function f(n) { const xs = [n | 0, 2, 3]; let s = 0; for (let i = 0; i < xs.length; i++) { const o = { v: xs[i] }; s += o.v } return s }`
  ok(rewinds(length), 'an array\'s length reads plainly beside a class getter of that name: ' + whyNot(length))
  is(jz(length, { optimize: 'speed' }).exports.f(1), 6)
  const nullish = `class A { w(x) { return x + 1 } }
    let make = (k) => k ? new A() : null
    export function f(k) { const o = make(k); const r = { v: o.w(k | 0) }; return r.v }`
  ok(rewinds(nullish), 'a method of a receiver that may be nullish is a callee: ' + whyNot(nullish))
  const m = jz(nullish, { optimize: 'speed' })
  is(m.exports.f(1), 2)
  let threw = null
  try { m.exports.f(0) } catch (e) { threw = e }
  ok(threw instanceof TypeError, 'the nullish receiver throws')
  const thrown = `export function f(x) { if (x < 0) throw TypeError('negative'); const o = { v: x | 0 }; return o.v }`
  ok(rewinds(thrown), 'a constructor called plainly is fresh storage: ' + whyNot(thrown))
  const choice = `export function f(c) { const r = c ? [1, 2] : [3]; r.push(4); return r.length + r[0] }`
  ok(rewinds(choice), 'a choice between fresh literals is a fresh local: ' + whyNot(choice))
  is(jz(choice, { optimize: 'speed' }).exports.f(0), 5)
})

// An object literal's getter is a closure in a declared slot: reading the
// name through a receiver of that layout runs it, and what it stores
// outward escapes the frame.
test('frame effects: a literal\'s getter is code the census cannot name', () => {
  if (onKernel()) return
  const src = `let keep = null
    const src = [{ get x() { keep = { v: 1 }; return 1 } }, { x: 2 }]
    export function f(i) { const o = src[i]; const r = { v: o.x }; return r.v }
    export function g() { const z = { v: 9 }; return keep.v + z.v }`
  ok(flagged(src), 'the frame restores by the flag the getter lowers: ' + whyNot(src))
  const m = jz(src, { optimize: 'speed' })
  is(m.exports.f(0), 1); is(m.exports.f(1), 2)
  is(m.exports.g(), 10, 'the getter\'s store survives the call')
  const used = m.memory.used
  for (let i = 0; i < 100; i++) m.exports.f(1)
  is(m.memory.used, used, 'a call that runs no getter keeps nothing')
})

// A static pair lives on the class value: reading its name through the
// class runs the getter, and what it stores outward escapes the frame.
test('frame effects: a static getter on a class value is code the census cannot name', () => {
  if (onKernel()) return
  const src = `let keep = null
    class K { static get tag() { keep = { v: 1 }; return 42 } }
    export function f() { const r = { v: K.tag }; return r.v }
    export function g() { const z = { v: 9 }; return keep.v + z.v }`
  ok(flagged(src), 'the frame restores by the flag: ' + whyNot(src))
  const m = jz(src, { optimize: 'speed' })
  is(m.exports.f(), 42)
  is(m.exports.g(), 10, 'the getter\'s store survives the call')
})

// An optional call runs its callee when present: the census and load CSE saw
// no call there, so a typed element cached before `o.f?.()` or `h?.(buf)` read
// the value from before the callee's store.
test('frame effects: an optional call is a call', () => {
  const src = (between) => `const g = (buf, o, h) => { const a = buf[0]; ${between}; const b = buf[0]; return a * 100 + b }
const via = (o, h, buf) => { o.f?.(); return h?.(buf) }
export const entry = () => { const buf = new Float64Array(2); buf[0] = 1; const o = { f: () => { buf[0] = 7; return 1 } }; return g(buf, o, (b) => { b[0] = 8; return 1 }) }`
  for (const between of ['const v = o.f?.()', 'const v = h?.(buf)', 'const v = o?.f?.()', 'const v = via(o, h, buf)'])
    for (const optimize of levels(0, 2, 3)) is(jz(src(between), { optimize }).exports.entry(), oracle(src(between)).entry(), `${between} O${optimize}`)
})


test('frame effects: Map entry getters retain their writes and published values', () => {
  const src = `const a = new Float64Array([1]); let saved, fail = false;
    const entries = [['first', 1], {get 0(){a[0] = 7; saved = {x: 9}; return 'key'}, get 1(){if (fail) throw new Error('entry');return 2}}];
    function seed(){return new Map(entries).size}
    export function plain(){return new Map([['key', 2]]).size}
    export function copy(){const source = new Map([['key', 2]]); return new Map(source).size}
    export function f(mode){fail = !!mode; a[0] = 1; const before = a[0];
      try {const n = seed(); return [before, n, a[0]]} catch(e){return [before, e.message, a[0]]}}
    export function churn(){const b = new Float64Array(32); return saved.x + b.length}`
  if (!onKernel()) {
    compileInProcess(src, { sourceInline: false })
    const frames = transitiveFrameEffects(ctx.funcs.list), facts = frames.get('seed')
    ok(facts.writesOuter && facts.runsAccessor, 'constructor entry reads contribute implicit getter effects')
    for (const name of ['plain', 'copy']) ok(!frames.get(name).runsAccessor, `${name} keeps its direct constructor path`)
  }
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize, sourceInline: false }).exports, want = oracle(src)
    for (const mode of [0, 0, 1, 0]) {
      is(got.f(mode), want.f(mode), `O${optimize}: entry getter invalidates the old load`)
      is(got.churn(), want.churn(), 'a published getter allocation survives later allocation')
    }
  }
})

test('frame effects: computed collection readers retain fallback getter effects', () => {
  const src = `let saved;
    export function f(n,key){key=String(key);const obj=n?{get other(){saved=[n,n+1];return n}}:new Map();return obj[key]}
    export function read(){return saved[1]}
    export function churn(){return new Float64Array(100).length}`
  if(!onKernel()){
    compileInProcess(src,{optimize:0,sourceInline:false})
    const reader=ctx.funcs.builtinMethodReaders.get(null)
    const effects=transitiveFrameEffects(ctx.funcs.list).get(reader.name)
    ok(effects.writesOuter && effects.runsAccessor, 'raw computed fallback retains accessor effects')
    compileInProcess(`function read(obj,key){return obj[key]}
      export function f(obj,key){key=String(key);return read(obj,key)}
      export function native(){return read(new Map(),'size')}`,{optimize:0,sourceInline:false})
    const hostReader=ctx.funcs.builtinMethodReaders.get(null)
    const hostEffects=transitiveFrameEffects(ctx.funcs.list).get(hostReader.name)
    if(ctx.transform.targetProfile.envImports)
      ok(hostEffects.writesOuter && hostEffects.runsAccessor, 'an unknown receiver retains host getter effects without a source getter')
  }
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize,sourceInline:false}).exports,want=oracle(src)
    for(const n of [1,1,3,7,1]){
      is(got.f(n,'other'),want.f(n,'other'),`getter O${optimize}, ${n}`)
      got.churn();want.churn()
      is(got.read(),want.read(),`saved getter allocation O${optimize}, ${n}`)
    }
  }
})

test('frame effects: inactive native readers do not manufacture source effects', () => {
  if(onKernel()) return
  compileInProcess(`export function f(i){const a=[1,2];return a[i|0]}`,{optimize:0})
  is(ctx.runtime.userThrows,false,'runtime brand guards are not user-authored throws')
  is(ctx.plans.bigint,false,'runtime tag predicates are not source typeof probes')
})

test('frame effects: a call that never returns does not make its frame allocate', () => {
  // `s.charCodeAt(i)` on a value that may be nullish throws an error the
  // runtime builds: allocation only on the path the exception leaves by.
  if (onKernel()) return
  const src = `let cur, idx = 0
    export function f() { let c; while ((c = cur.charCodeAt(idx)) <= 32) idx++; return c }
    export function g(s) { cur = s; idx = 0; return f() }`
  ok(!rewinds(src), 'the scan pays no rewind')
  ok(/__throw/.test(compile(src, { wat: true, ...TAPE })), 'the nullish path still throws')
  is(jz(src).exports.g('   x'), 120)
})

// `cur` may hold a host object the host passed `g` (method-dispatch
// hostReceiverFork): its method of the name is the host's. A call with up to
// four primitive arguments passes them inline (interop.js
// __ext_invoke_inline), handing the host nothing it can keep, so the call is
// no escape and the frame keeps its flag; its result converts to the builtin's
// Number, so `c` stays one and the scan above allocates nothing.
test('frame effects: a host method call with primitive arguments is no escape', () => {
  if (onKernel() || onWasi()) return  // wasi: host objects
  const src = `let cur
    export function f(i) { const t = [i, i + 1]; return cur.charCodeAt(i | 0) + t[1] }
    export function g(s) { cur = s; return f(0) }`
  const body = funcWat(compile(src, { wat: true, ...TAPE }), 'f')
  ok(/__ext_invoke_inline/.test(body), 'the host call passes its argument inline')
  ok(!/\(global\.set \$__esc \(i32\.const 0\)\)/.test(body), 'no store lowers the flag to zero')
  const m = jz(src).exports
  is(m.g('ab'), 98)
  is(m.g({ charCodeAt: (i) => i + 5 }), 6)
})

// The census reads a name inside the arm of a type test as the emitter does
// (flow-types.js typeTests): a method on it is the builtin's, so a loop over a
// string a `typeof` proves calls nothing unknown, allocates nothing and keeps
// no compaction or release site; a predicate (`Array.isArray`) is a boolean.
test('frame effects: a type test makes a method on the name its builtin; a predicate allocates nothing', () => {
  if (onKernel()) return
  const guard = `export function f(x) { if (typeof x === 'string') { let h = 0; for (let i = 0; i < x.length; i++) h = (h * 31 + x.charCodeAt(i)) | 0; return h } return Array.isArray(x) ? x.length : 0 }`
  const body = funcWat(compile(guard, { wat: true, ...TAPE }), 'f')
  ok(body && !/__gc_begin|__ibase/.test(body), 'the string loop keeps no compaction or release site')
  const host = oracle(guard), m = jz(guard).exports
  for (const x of ['abc', 'aéz', [1, 2], 5]) is(m.f(x), host.f(x), `f(${JSON.stringify(x)})`)
  // (counted by `n++`: `n += xs[i].length` may join text, the element's kind being unknown, and its loop gives that back)
  const predicate = (then) => `export function f(xs) { let n = 0; for (let i = 0; i < xs.length; i++) if (Array.isArray(xs[i])) ${then}; return n }`
  ok(!/__gc_begin|__ibase/.test(funcWat(compile(predicate('n++'), { wat: true, ...TAPE }), 'f')), 'a loop of predicates allocates nothing')
  for (const [then, answer] of [['n++', 2], ['n += xs[i].length', 3]]) is(jz(predicate(then)).exports.f([[1, 2], 3, [4]]), answer, then)
})

// A frame whose one way to allocate is growing storage older than itself (a
// parameter's array taking a property) gives nothing back at its return: the
// growth lowers the flag below its mark, and without one it made nothing.
test('frame effects: a frame that only grows storage older than itself pays no protocol', () => {
  if (onKernel()) return
  const src = `const loc = (node, at) => (Array.isArray(node) && (node.loc = at), node)
    export function f(n) { const a = loc([n, n], n | 0); return a.loc + a.length }
    export function g(n) { let s = 0; for (let i = 0; i < n; i++) s += loc([i], i).loc; return s }`
  const opts = { ...TAPE, optimize: { watr: false, sourceInline: false, inlineFns: false } }
  const why = []
  const text = compile(src, { ...opts, wat: true, whyNotRewind: (n, r) => why.push([n, r]) })
  is(why.find(([n]) => n === '$loc')?.[1], 'escape: grows only storage older than the frame')
  ok(!/heap_save|esc_save/.test(funcWat(text, 'loc')), 'no save at entry, no restore at return')
  const host = oracle(src)
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(src, { optimize })
    is([m.f(4), m.g(50)], [host.f(4), host.g(50)], `results at ${optimize}`)
    is(growth(memory, () => m.g(50)), 0, `the caller releases what the arrays took at ${optimize}`)
  }
})

// The same of a frame that calls: one whose ways to allocate, and its callees', are all the
// growth of storage older than itself. A store through a member (`o.v[i] = x`) grows older
// storage there too, the frame and its callees making nothing; a recursion holds itself.
// The frame around them that makes the storage reads the flag and gives it back.
test('frame effects: a frame whose callees only grow older storage pays no protocol either', () => {
  if (onKernel()) return
  const src = `const put = (o, i, x) => { o.v[i] = x * 2 }
    const fill = (o, n) => { for (let i = 0; i < n; i++) put(o, i, i) }
    const down = (o, n) => { put(o, n, n); if (n > 0) down(o, n - 1) }
    const made = (o, n) => { const t = [n, o, n]; put(o, 0, t.length); return t }
    export function f(n) { const o = { v: [] }; fill(o, n); down(o, n + 3); return o.v.length + o.v[n - 1] + made(o, n).length }
    export function g(n) { const o = { v: [1, 2] }; let s = 0; for (let k = 0; k < n; k++) { fill(o, 40); s += o.v.length } return s }`
  const opts = { ...TAPE, optimize: { watr: false, sourceInline: false, inlineFns: false } }
  const why = new Map()
  const text = compile(src, { ...opts, wat: true, whyNotRewind: (n, r) => why.set(n, r) })
  for (const name of ['$put', '$fill', '$down']) is(why.get(name), 'escape: grows only storage older than the frame', name)
  ok(why.get('$made') !== 'escape: grows only storage older than the frame', `a frame that makes storage of its own keeps its verdict: ${why.get('$made')}`)
  for (const name of ['fill', 'down']) ok(!/heap_save|esc_save/.test(funcWat(text, name)), `${name}: no save at entry, no restore at return`)
  const host = oracle(src)
  for (const optimize of levels(2, 3, 'size')) {
    const { exports: m, memory } = jz(src, { optimize })
    is([m.f(6), m.f(40), m.g(5)], [host.f(6), host.f(40), host.g(5)], `results at ${optimize}`)
    is(growth(memory, () => m.g(5)), 0, `the export gives back what the growths took at ${optimize}`)
  }
})

// A union of scalars is a scalar to the census (`tagOf` reads any union as
// ANY): a module counter stepped by a number, a boolean or null holds no heap
// value, and the step logs nothing.
test('frame effects: a union of numbers, booleans and nullish stores no heap value', () => {
  if (onKernel()) return
  const src = `let idx = 0
    const step = (c) => c > 64 ? 1 : c === 0 ? null : false
    export function f(s) { idx = 0; let l; while (l = step(s.charCodeAt(idx))) idx += l; return idx }`
  ok(!/__esc_root/.test(funcWat(compile(src, { wat: true, ...TAPE }), 'f')), 'the step logs no root')
  is(jz(src).exports.f('ABC!'), oracle(src).f('ABC!'))
})

// A method a record holds, the summary typing the field as closures it names
// (a reader's `next` a factory returned), runs those closures: the census reads
// their sites, as a call through a binding holding them, not unknown code.
test('frame effects: a call through a record field names the closures it runs', () => {
  const src = `const make = (buf) => { let pos = 0; const next = () => buf[pos++] | 0; return { next } }
    const rs = [make(new Uint8Array([1, 2, 3])), make(new Uint8Array([4, 5]))]
    export function f(k) { const t = new Float64Array(k + 2); t[0] = rs[k & 1].next(); return t[0] + t[1] }`
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }), host = oracle(src)
    for (const k of [0, 1, 2, 3, 4]) is(m.exports.f(k), host.f(k), `O${optimize}: f(${k})`)
  }
  compileInProcess(src, { optimize: 2 })
  const frame = ctx.funcs.list.find(f => f.name === 'f').frame
  ok(!/cannot name/.test(frame.siteWhy ?? ''), `no unknown call: ${frame.siteWhy}`)
  is(frame.closures.size, 1, 'the field\'s closure runs here')
})

// An arrow called in place (`o ?? (() => { throw TypeError(…) })()`) runs here
// and nowhere else: its sites are the frame's, no computed callee.
test('frame effects: a function that fills the array it made and returns it takes no frame', () => {
  // a store to an element writes no name: the array a name was declared with is the one it returns.
  // Read as a write of the name, it gave the builder a frame that asked at each return whether its result was its own
  const src = `const build = (d) => { if (d === 1) return new Array(3); const a = new Array(4); for (let i = 0; i < 4; i++) a[i] = build(d - 1); return a }
    export function f(n) { let c = 0; for (let k = 0; k < n; k++) c += build(4).length + build(2)[k & 3].length; return c }`
  const want = oracle(src)
  for (const optimize of levels(true, 2, 3, 'size')) {
    const { exports: m, memory } = jz(src, { optimize })
    is(m.f(9), want.f(9), `the count at ${optimize}`)
    if (!stressed()) is(growth(memory, () => m.f(9)), 0, `a call keeps nothing at ${optimize}`)
    const why = []
    compile(src, { optimize, whyNotRewind: (name, reason) => why.push([name, reason]) })
    is(why.find(([name]) => name === '$build')?.[1], 'result: made in the frame on every return', `the builder at ${optimize}`)
  }
})

test('frame effects: a class function no call reaches asks nothing of the runtime', () => {
  // `bench` is spliced into the loop that calls it, and no member access of a function that runs
  // names it: emitted all the same, its store into a receiver no call hands it brought the dynamic
  // property runtime into the module, an array's growth then moved properties, and no iteration
  // around a method that fills an array gave anything back.
  const tree = `class S { constructor() { this.count = 0 }
      bench() { this.count = 0; this.build(6); return this.count }
      build(d) { this.count++; if (d === 1) return new Array(3); const a = new Array(4); for (let i = 0; i < 4; i++) a[i] = this.build(d - 1); return a } }
    const s = new S()
    export let f = (n) => { let c = 0; for (let i = 0; i < n; i++) c += s.bench(); return c }`
  // the same under a base class's loop, the receiver of the method a field of no one function
  const harness = `class R { constructor() { this.seed = 74755 } next() { this.seed = this.seed * 1309 + 13849 & 65535; return this.seed } }
    class B { inner(n) { for (let i = 0; i < n; i += 1) { if (!this.verify(this.bench(), n)) return false } return true }
      bench() { throw new Error('subclass responsibility') } verify() { throw new Error('subclass responsibility') } }
    class S extends B { constructor() { super(); this.count = 0 }
      bench() { this.count = 0; this.build(6, new R()); return this.count }
      build(d, random) { this.count++; if (d === 1) return new Array(random.next() % 10 + 1); const a = new Array(4); for (let i = 0; i < 4; i++) a[i] = this.build(d - 1, random); return a }
      verify(r) { return r === 1365 } }
    const s = new S()
    export let f = (n) => s.inner(n) ? n * 1365 : 0`
  for (const [what, src] of [['a method', tree], ["a base class's loop", harness]]) {
    const want = oracle(src)
    for (const optimize of levels(true, 2, 3, 'size')) {
      const { exports: m, memory } = jz(src, { optimize })
      is(m.f(10), want.f(10), `${what}: the count at ${optimize}`)
      const pages = memory.buffer.byteLength
      is(m.f(2000), want.f(2000), `${what}: the count of 2000 rounds at ${optimize}`)
      is(memory.buffer.byteLength, pages, `${what}: 2000 rounds take the memory of 10 at ${optimize}`)
      const dropped = []
      compile(src, { optimize, whyNotRewind: (name, why) => dropped.push(why) })
      is(dropped.filter(why => why.includes('__dyn_')).length, 0, `${what}: no release is given up for a dynamic property at ${optimize}`)
    }
  }
})

test('frame effects: an array grows where the receiver may be an instance whose class has a getter of the name', () => {
  // The census ended at the getter, a call it cannot name, and filed no growth of the array the
  // same call may meet: the frame gave back the storage the array had just moved to.
  for (const [what, call] of [['push', 'x.push(7, 8, 9)'], ['unshift', 'x.unshift(7, 8, 9)'], ['splice', 'x.splice(1, 0, 7, 8, 9)']]) {
    const src = `class K { constructor(v) { this.v = v } ${what}(a, b, c) { return a } }
      class G { constructor(v) { this.v = v } get ${what}() { return (...a) => a.length + 3000 } }
      const make = (i) => i === 0 ? [1, 2] : i === 1 ? new K(1) : new G(1)
      const go = (x) => ${call}
      export let f = (i) => { const x = make(i), r = go(x), y = [i, i, i, i, i, i]; return String(Array.isArray(x) ? x.join() : r) + y.length }`
    const want = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      for (const i of [0, 1, 2, 0]) is(f(i), want.f(i), `O${optimize}: ${what} on receiver ${i}`)
    }
  }
})

// An array's growth moves the array's dynamic properties where the module's table holds them
// (module/array.js maybeDynMoveIR): a write of that table, which a loop that restores at every
// iteration may not make. One dynamic property written anywhere in a module put the move into
// every growth, and every loop that grew an array of its own kept each iteration for good (17 MB
// over 20,000 rounds of a 40-element array). The move writes only for an array the table names:
// one older than the loop, whose growth is an escape the census sees, or one a kernel that writes
// the table filed there in the same iteration, a reason of its own. So a growth's call of the
// move is no reason against the iterations (optimize/arena-rewind.js `loopFlag`).
test('frame effects: a loop that grows arrays of its own gives its iterations back beside a dynamic write elsewhere', () => {
  const fill = `const b = []; for (let i = 0; i < 40; i++) b.push(i * r); s += b[39] + b.length`
  const src = `export let tag = (o, k, v) => { o[k] = v; return o[k] }
    export let f = (n) => { let s = 0; for (let r = 0; r < n; r++) { ${fill} } return s }`
  const want = oracle(src)
  for (const optimize of levels(true, 2, 3, 'size')) {
    const { exports: m, memory } = jz(src, { optimize })
    is(m.f(10), want.f(10), `the sum at ${optimize}`)
    const bytes = memory.buffer.byteLength
    is(m.f(20000), want.f(20000), `the sum of 20000 rounds at ${optimize}`)
    is(memory.buffer.byteLength, bytes, `20000 rounds take the memory of 10 at ${optimize}`)
    const dropped = []
    compile(src, { optimize, whyNotRewind: (name, why) => { if (why.startsWith('loop:')) dropped.push(why) } })
    is(dropped.filter(why => why.includes('__dyn_move')).length, 0, `no iteration is kept for the move of an array's properties at ${optimize}`)
  }
  // Where the table does name an array, its growth is the census's or a kernel's own reason, and every answer is the host's:
  // an array older than the loop with properties a shift filed there, grown in the loop, through a call, and after it; an
  // array of the iteration given properties and shifted there; a table of sixty such arrays read back after the loops.
  const SHIFTED = `const a = [1, 2, 3]; a.tag = 'x'; a.shift()`
  for (const [name, body] of [
    ['an older array grown in the loop', `${SHIFTED}\n let s = 0\n for (let r = 0; r < n; r++) { ${fill}; a.push(r) }\n return s + a.length + (a.tag === 'x' ? 1000 : 0) + (n ? a[a.length - 1] : 0)`],
    ['an older array grown after the loop', `${SHIFTED}\n let s = 0\n for (let r = 0; r < n; r++) { ${fill} }\n for (let k = 0; k < 50; k++) a.push(k)\n return s + a.length + (a.tag === 'x' ? 1000 : 0)`],
    ['an older array grown through a call', `${SHIFTED}\n let s = 0\n for (let r = 0; r < n; r++) { ${fill}; s += grow(a, r) }\n return s + (a.tag === 'x' ? 1000 : 0)`],
    ['an array of the iteration with properties, shifted and grown', `let s = 0\n for (let r = 0; r < n; r++) { const a = [r, 1, 2]; a.tag = 'k' + (r % 7); a.shift(); for (let i = 0; i < 40; i++) a.push(i); s += a.length + a.tag.length }\n return s`],
    ['a table of sixty arrays read back after the loops', `const all = []\n for (let k = 0; k < 60; k++) { const a = [k, k + 1, k + 2]; a.tag = k; a.shift(); all.push(a) }\n let s = 0\n for (let r = 0; r < n; r++) { ${fill} }\n for (let k = 0; k < 60; k++) { all[k].push(k); s += all[k].tag + all[k].length }\n return s`],
  ]) {
    const prog = `const grow = (a, v) => { a.push(v); return a.length }\nexport let f = (n) => {\n ${body}\n}`
    const host = oracle(prog)
    for (const optimize of levels(0, true, 3, 'size')) {
      const m = jz(prog, { optimize }).exports
      for (const n of [0, 1, 7, 300, 3000]) is(m.f(n), host.f(n), `${name}: ${n} rounds at ${optimize}`)
    }
  }
})

// A `catch` of a body that throws nothing is dropped with the stores in it, which keep nothing of an iteration: the
// loop gives its iterations back as it does with no handler. One that may run keeps what it stored.
test('frame effects: a handler that never runs costs its loop no release', () => {
  const src = (body) => `const o = { v: [0] }
    export let f = (n) => { let t = 0; for (let i = 0; i < n; i++) { const s = 'a longer text ' + i + ' and ' + (i + 1); ${body} } if (n < 0) o.v = [n]; return t + o.v[0] }`
  const never = src('try { t += s.length } catch (e) { o.v = [i] }'), may = src('try { if (i % 7 === 3) throw 1; t += s.length } catch (e) { o.v = [i, s] }')
  for (const optimize of ['size', ...levels(2, 3)]) {
    const { exports: m, memory } = jz(never, { optimize })
    is(m.f(200000), oracle(never).f(200000), `the lengths at ${optimize}`)
    ok(memory.buffer.byteLength <= 64 * 65536, `200000 texts of 36 bytes stand in ${memory.buffer.byteLength / 65536} pages at ${optimize}`)
    for (const n of [0, 5, 3000]) is(jz(may, { optimize }).exports.f(n), oracle(may).f(n), `one that runs, ${n} rounds at ${optimize}`)
  }
})

test('frame effects: an arrow called where it stands is walked in the frame', () => {
  const src = `export function f(k, o) { const t = new Float64Array(k + 2); const v = o ?? (() => { throw TypeError('missing') })(); t[0] = v.a + v.b; return t[0] }
    export function g(k, o) { const t = new Float64Array(k + 2); let { a, b } = o; t[0] = a + b; return t[0] }`
  // wasi: js-object arg (the frame's census below holds on every host)
  if (!onWasi()) for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    for (const name of ['f', 'g']) {
      is(m[name](1, { a: 2, b: 3 }), 5, `O${optimize}: ${name} present`)
      let threw = null
      try { m[name](1, undefined) } catch (e) { threw = e }
      ok(threw instanceof TypeError, `O${optimize}: ${name} throws TypeError for a missing value`)
    }
  }
  compileInProcess(src, { optimize: 2 })
  for (const name of ['f', 'g']) {
    const frame = ctx.funcs.list.find(f => f.name === name).frame
    is(frame.callsUnknown, false, `${name}: no unknown call: ${frame.siteWhy}`)
  }
})

// A store of a value that may be a pointer asks it and lowers the escape flag to its receiver in
// one call (module/core.js `__esc_put`), which answers first what two tests can: a number names
// no memory, and a value made no later than its receiver opens no way in. Into an object of the
// module's own it asks the reset's log, which answers at once for the field it was asked last
// (module/core/durable-log.js). A scheduler passing its tasks between fields made three calls a
// store for those answers. What the tests ask is that everything stored still reads back once
// the memory around it is reused.
const SETTLED_CHURN = `export function churn(n) { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
const SETTLED = {
  'one old receiver, a field stored again and again': [`const keep = { cur: null, n: 0 }
    export function f(n) { for (let i = 0; i < 6; i++) keep.cur = { v: n + i, s: 'k' + i + 'zzzzzzzzzzzzzzzz' }; return 1 }`, 'keep.cur.v + keep.cur.s'],
  'two old receivers by turns': [`const a = { cur: null }, b = { cur: null }
    export function f(n) { for (let i = 0; i < 6; i++) { a.cur = { v: n + i }; b.cur = [n, i, 'q' + i + 'zzzzzzzzzzzzzzzz'] } return 1 }`, 'a.cur.v + ":" + b.cur.join()'],
  'a value made before the receiver it is filed in': [`const keep = { cur: null }
    function box() { return { x: null, y: 0 } }
    export function f(n) { const v = { v: n, s: 'v' + n + 'zzzzzzzzzzzzzzzz' }; const h = box(); h.x = v; h.y = n; keep.cur = h; return 1 }`, 'keep.cur.x.v + keep.cur.x.s + keep.cur.y'],
  'a value made after its receiver, the receiver filed first': [`const keep = { cur: null }
    function box() { return { x: null, y: 0 } }
    export function f(n) { const h = box(); keep.cur = h; const v = { v: n, s: 'w' + n + 'zzzzzzzzzzzzzzzz' }; h.x = v; return 1 }`, 'keep.cur.x.v + keep.cur.x.s'],
  'a row an outer loop makes, filled by an inner one': [`const keep = { rows: [null, null, null] }
    export function f(n) { for (let r = 0; r < 3; r++) { const row = { cells: [null, null, null, null], id: r }; for (let c = 0; c < 4; c++) row.cells[c] = { v: n + r * 4 + c, s: 'r' + r + 'c' + c + 'zzzzzzzzzzzzzz' }; keep.rows[r] = row } return 1 }`,
    'keep.rows.map(r => r.id + ":" + r.cells.map(c => c.v + c.s).join()).join("|")'],
  'a receiver of two layouts': [`class A { constructor() { this.x = null; this.k = 1 } }
    class B { constructor() { this.k = 2; this.x = null } }
    const a = new A(), b = new B()
    function put(o, v) { o.x = v }
    export function f(n) { put(a, { v: n }); put(b, ['b' + n + 'zzzzzzzzzzzzzzzz', n]); return 1 }`, 'a.x.v + ":" + b.x.join()'],
  'a list linked through old and new nodes': [`const head = { next: null, v: -1 }
    export function f(n) { let p = head; while (p.next !== null) p = p.next; if (n % 5 === 4) head.next = null; else p.next = { next: null, v: n }; return 1 }`,
    '(() => { let s = "", p = head; while (p !== null) { s += p.v + ","; p = p.next } return s })()'],
  'a receiver the caller made, filled by a callee that makes the value': [`const keep = { cur: null }
    function box() { return { x: null, y: 0 } }
    function fill(h, n) { let s = 0; for (let i = 0; i < 3; i++) { const t = [n, i, 't' + i + 'zzzzzzzzzzzzzzzz']; s += t.length } const v = { v: n, s: 'f' + n + 'zzzzzzzzzzzzzzzz' }; h.x = v; return s }
    function noise(n) { const t = [n, n + 1, 'n' + n + 'zzzzzzzzzzzzzzzz', 'm' + n + 'zzzzzzzzzzzzzzzz']; return t.length }
    export function f(n) { const h = box(); let s = fill(h, n); s += noise(n) + noise(n + 1) + noise(n + 2); if (n % 3 === 0) s += fill(box(), n + 7); keep.cur = h; return s }`, 'keep.cur.x.v + keep.cur.x.s'],
  'records made before a loop that releases its iterations, handed to functions held in fields': [`class Slow { constructor() { this.pending = null; this.n = 0 } }
    class Fast { constructor() { this.n = 0; this.pending = null } }
    class Task { constructor(fn, rec) { this.fn = fn; this.rec = rec } }
    const tasks = [null, null]
    export function f(n) {
      if (tasks[0] === null || n % 9 === 0) { tasks[0] = new Task((r, v) => { r.pending = v; r.n++; return r.n }, new Slow()); tasks[1] = new Task((r, v) => { if (v !== null) r.pending = v; r.n += 2; return r.n }, new Fast()) }
      let s = 0
      for (let i = 0; i < 240; i++) { const t = tasks[i & 1], junk = new Array(128).fill(i); s += junk.length; if (i % 29 < 2) s += t.fn(t.rec, { v: n + i, s: 'p' + i + 'zzzzzzzzzzzzzzzz' }) }
      return s
    }`, 'tasks[0].rec.pending.v + tasks[0].rec.pending.s + ":" + tasks[1].rec.pending.v + tasks[1].rec.pending.s + ":" + tasks[0].rec.n + ":" + tasks[1].rec.n'],
  // (The store into the older receiver comes first: the flag then stands below the local's, and the log alone
  // names it. Both values are handed in, so each store asks its own, and the older receiver's is the one made
  // first: the walk from the log keeps all below the highest block it reaches, which is then not the local's.
  // And the loop goes on to release what it made after.)
  'a receiver a local alone holds through a loop that releases its iterations': [`const keep = { cur: null, note: null }
    function box() { return { x: null, y: 0 } }
    class Task { constructor(fn) { this.fn = fn } }
    export function f(n) {
      const row = box()
      const mine = [new Task((r, i, lo, v) => { const t = new Array(96).fill(i + n); if (i === 6) { keep.note = lo; r.x = v } return t.length }), new Task((r, i, lo, v) => { const t = new Array(64).fill(i + 1); return t[3] - i + (lo[0] + v.v) * 0 })]
      let s = 0
      for (let i = 0; i < 300; i++) { const t = mine[i & 1], lo = [i, n], v = { v: n + i, s: 'x' + i + 'zzzzzzzzzzzzzzzz' }; s += t.fn(row, i, lo, v) }
      keep.cur = row
      return s
    }`, 'keep.cur.x.v + keep.cur.x.s + keep.note.join()'],
  'a queue whose packets pass between tasks older and younger than they': [`class Task { constructor(id) { this.id = id; this.input = null; this.held = null } }
    class Packet { constructor(v) { this.v = v; this.link = null } }
    const sched = { first: null, second: null, current: null, moved: 0 }
    export function f(n) {
      if (sched.first === null || n % 7 === 0) { const p = new Packet(n); sched.first = new Task(1); const q = new Packet(n + 100); sched.second = new Task(2); sched.first.input = p; sched.second.input = q; p.link = q }
      for (let i = 0; i < 9; i++) {
        const from = (i & 1) === 0 ? sched.first : sched.second, to = (i & 1) === 0 ? sched.second : sched.first
        sched.current = from
        const p = from.input
        if (p !== null) { from.input = p.link; p.link = to.held; to.held = p; sched.moved++ }
        const h = from.held
        if (h !== null) { from.held = h.link; h.link = from.input; from.input = h }
      }
      return 1
    }`, '(() => { const walk = (p) => { let s = ""; for (let k = 0; p !== null && k < 9; k++, p = p.link) s += p.v + ","; return s }; return sched.current.id + ":" + sched.moved + ":" + walk(sched.first.input) + "/" + walk(sched.first.held) + "/" + walk(sched.second.input) + "/" + walk(sched.second.held) })()'],
}
test('frame effects: a store that asks its value and its receiver in one call keeps all it files', () => {
  for (const [what, [body, read]] of Object.entries(SETTLED)) {
    const src = `${body}\n export let read = () => ${read}\n ${SETTLED_CHURN}`
    const js = oracle(src), want = []
    for (let i = 0; i < 40; i++) { js.f(i); js.churn(3); if (i % 13 === 12 || i === 39) want.push(js.read()) }
    for (const optimize of [...levels(0, 2, 3, 'size'), 'speed', { level: 2, arenaReach: false }]) {
      const m = jz(src, { optimize }).exports, got = []
      for (let i = 0; i < 40; i++) { m.f(i); m.churn(3); if (i % 13 === 12 || i === 39) got.push(m.read()) }
      is(got, want, `${what}: at ${JSON.stringify(optimize)}`)
    }
  }
})

test('frame effects: a host\'s object keeps what a store hands it', () => {
  if (onKernel() || onWasi()) return  // wasi: host objects
  const src = `let cur
    export function g(o) { cur = o; return 1 }
    export function f(n) { cur.x = [n, n + 1, 'h' + n + 'zzzzzzzzzzzzzzzz']; cur.n = n; return 1 }
    ${SETTLED_CHURN}`
  for (const optimize of [...levels(0, 2, 3, 'size'), 'speed']) {
    const m = jz(src, { optimize }).exports, o = {}
    m.g(o)
    for (let i = 0; i < 20; i++) { m.f(i); m.churn(4) }
    is([o.n, String(o.x)], [19, '19,20,h19zzzzzzzzzzzzzzzz'], `the host reads what the last call stored, at ${JSON.stringify(optimize)}`)
  }
})

test('frame effects: the reset takes back a field stored again in a later round', () => {
  if (onKernel()) return
  // The log is asked for a field once a round: the field asked last asks nothing, and the reset
  // forgets which that was. A reset that kept it would leave the second round's last field
  // unlogged, holding memory the round's end released.
  const src = `const state = { cur: null, other: null, n: 0 }
    export function f(n) { for (let i = 0; i < 4; i++) state.cur = { v: n + i, s: 's' + i + 'zzzzzzzzzzzzzzzz' }; state.other = [n, 'o' + n + 'zzzzzzzzzzzzzzzz']; state.n = n; return state.cur.v }
    export function g(n) { state.other = [n, 'g' + n + 'zzzzzzzzzzzzzzzz']; return n }
    export let read = () => (state.cur === null ? 'null' : state.cur.v + state.cur.s) + ':' + (state.other === null ? 'null' : state.other.join())
    ${SETTLED_CHURN}`
  for (const optimize of [...levels(0, 2, 3, 'size'), 'speed']) {
    const { exports: m, memory } = jz(src, { optimize })
    for (const n of [1, 5, 9]) {
      is(m.f(n), n + 3, `round of ${n} at ${JSON.stringify(optimize)}`)
      m.churn(3)
      is(m.read(), `${n + 3}s3zzzzzzzzzzzzzzzz:${n},o${n}zzzzzzzzzzzzzzzz`, 'both fields read back within the round')
      memory.reset(); m.churn(5)
      is(m.read(), 'null:null', 'and are what they were once it ends')
    }
    // a round whose one store is into the field the round before asked last
    for (const n of [2, 6]) {
      m.g(n); m.churn(3)
      is(m.read(), `null:${n},g${n}zzzzzzzzzzzzzzzz`, `a round of one store, ${n}`)
      memory.reset(); m.churn(5)
      is(m.read(), 'null:null', 'is taken back too')
    }
  }
})

// Where a conditional frame enters (optimize/arena-rewind.js `placed`, the walk of its states in each frame's
// rewrite). A place is an allocation, a call of what allocates and gives nothing back, and a lowering told ahead of
// its value (a store's receiver is noted before its operand is made). The program's place enters where the entry
// is free, every return its path reaches past it: the body past an early return, an arm that leaves the function,
// an arm past which only the function's tail runs (the arm runs a copy and leaves by it); no test stands anywhere.
// The runtime's place, one in an arm that does nothing of the program's (an operation's slow path, a barrier's note
// of a store outside it), enters in its arm by the kernel's call, and a return the paths meet ahead of tests the
// mark. Where the program's arm runs on into more of the body (a store it wrote and the
// note at its head are the program's), or a place stands in a loop or under a handler, the entry goes ahead of the
// innermost statement every such path runs through: past an early return, or at the frame's top where nothing
// leaves ahead of it. The frame keeps its top where a place runs on every call, and at the size tier.
const LATE = `class Cell { constructor(v) { this.v = v; this.next = null } }
  const bag = { head: null, n: 0, sum: 0, last: null, items: [] }
  let kept = [], views = []
  // makes nothing on most calls; keeps a cell on some, a scratch array on others
  function step(b, i) {
    if (i % 7 === 0) { const c = new Cell(i); c.next = b.head; b.head = c; b.n++ }
    else if (i % 5 === 0) { const t = new Float64Array(i % 4 + 1); t[0] = i; b.sum += t[0] + t.length }
    else b.sum += i
    return b.sum
  }
  // a place on every call, past a store in an arm: the frame enters at its top
  function add(b, i) {
    if (i % 6 === 0) kept.push(null)
    const c = new Cell(i), t = new Float64Array(i % 3 + 1); b.items.push(c); b.sum += t.length; return b.items.length
  }
  function link(b, i) {
    const v = add(b, i), c = b.items[v - 1]
    if (i % 3 === 0) { const d = new Cell(-i); c.next = d; b.last = c }
    if (i % 4 === 0) { const s = new Float64Array(i % 3 + 1); s[0] = c.v; b.sum += s[0] - i + s.length }
    return v
  }
  // the receiver is told before the value is made: the frame has entered by then
  function note(b, i) { if (i % 2 === 0) kept.push(i % 3 === 0 ? new Cell(new Float64Array(i % 4 + 1).length) : b.head); return kept.length }
  // a loop whose iterations are released
  function loop(b, n) { for (let i = 0; i < n; i++) if (i % 3 === 0) { const c = new Cell(i + n); if (i % 2 === 0) { c.next = b.head; b.head = c } else b.sum += c.v } return b.sum }
  // a place in a loop: scratch each turn, by a function that keeps a cell on some calls
  function chain(b, n) {
    let s = 0
    for (let i = 0; i < n; i++) if (i % 3 === 0) { const t = new Float64Array(i % 4 + 1); t[0] = i + n; s += t[0] + t.length }
    if (n % 5 === 0) { const c = new Cell(s); c.next = b.head; b.head = c }
    return s
  }
  // most calls leave ahead of the first place of the body, which every later instruction runs past
  function far(b, i) {
    if (i % 4 !== 0) return b.sum
    const c = new Cell(i); c.next = b.head; b.head = c
    for (let k = 0; k < i % 5; k++) { const t = new Float64Array(k + 1); t[0] = i; b.sum += t[0] + t.length }
    return b.n
  }
  // the body's first place inside an expression: a pair made at every link of a list but its end
  class Link { constructor(v, next) { this.v = v; this.next = next } }
  let list = null, some = []
  function pair(link, out) {
    if (link === null) return 0
    const p = [link.v, link.v + 1]
    if (link.v % 4 === 0) out.push(p)
    return p[1] + pair(link.next, out)
  }
  // a loop's place past an entry in its arm: inside the frame by then
  function rows(b, i) {
    if (i % 6 === 0) {
      const c = new Cell(i); c.next = b.head; b.head = c
      for (let k = 0; k < i % 4; k++) { const t = new Float64Array(k + 1); t[0] = k; b.sum += t[0] + t.length }
    }
    return b.sum
  }
  // an arm that ends in a throw, and one that runs on
  function check(b, i) {
    if (i % 97 === 0) throw new RangeError('ninety-seven')
    if (i % 7 === 0) { const c = new Cell(-i); if (i % 2 === 0) { c.next = b.head; b.head = c } }
    return b.n
  }
  // an arm that runs on and whose place is a call of the program's function; one that throws what such a call made
  const make = (b, i) => { const c = new Cell(i); if (i % 2 === 0) { c.next = b.head; b.head = c } return c }
  function via(b, i) { let s = b.sum; if (i % 3 === 0) s += make(b, i).v; return s }
  function strict(b, i) { if (i % 89 === 0) throw make(b, -i); return b.n }
  // the program's store in an arm that runs on, the note at its head: as often as the data has it
  function both(b, i) { if (i % 2 === 0) kept.push(new Cell(new Float64Array(i % 4 + 1).length)); if (i % 97 === 0) throw new RangeError('ninety-seven'); return kept.length }
  // and past a branch
  function skip(b, i) { out: { if (i % 3 === 0) break out; kept.push(null); const t = new Float64Array(i % 4 + 1); b.sum += t.length } if (i % 95 === 0) throw new RangeError('ninety-five'); return kept.length }
  // an arm that throws, then two stores of an older cell, each barrier's note in an arm of the runtime's (an
  // entry by the kernel in each, the second behind the mark's test), then an arm that makes one and keeps it on some calls
  function hang(b, cell, i) { if ((cell.v + i) % 89 === 0) throw new RangeError('eighty-nine'); cell.next = b.head; b.last = cell; if (i % 5 === 0) { const c = new Cell(i); if (i % 2 === 0) b.head = c; else b.sum += c.v } return cell.v }
  // a store in a loop
  function many(b, n) { for (let k = 0; k < n % 4; k++) kept.push(new Cell(k)); if (n % 91 === 0) throw new RangeError('ninety-one'); return kept.length }
  // an arm that returns, and more of the body than a tail past it
  function leaf(b, i) {
    if (i % 6 === 0) { const c = new Cell(i); if (i % 4 === 0) { c.next = b.head; b.head = c } return b.n }
    let s = 0
    for (let k = 0; k < i % 3; k++) s += k
    return s + b.sum
  }
  // past the entry, an arm with the program's place and one without meet inside the frame
  function mixed(b, i) {
    if (i % 4 === 0) return 0
    b.items.push(i % 3 === 0 ? new Cell(i) : b.items[0])
    const t = new Float64Array(i % 3 + 1); t[0] = i
    return b.items.length + t[0] + t.length
  }
  // the function's last statement too long for an arm to copy
  function wide(b, i) { if (i % 6 === 0) { const c = new Cell(i); if (i % 4 === 0) { c.next = b.head; b.head = c } } return b.n * 3 + b.sum * 5 + b.items.length * 7 + kept.length * 11 + 13 }
  // an arm that throws under the function's own handler
  function caught(b, i) {
    try { if (i % 13 === 0) throw new RangeError('thirteen'); b.sum += risky(i) } catch (e) { b.n += e.message.length }
    return b.sum
  }
  // past an early return, an arm that runs on into more than a tail, and a loop with such an arm
  function turn(b, i) {
    if (i % 4 === 0) return b.sum
    let s = i
    if (i % 3 === 0) { const c = new Cell(i); if (i % 2 === 0) { c.next = b.head; b.head = c } s += c.v }
    for (let k = 0; k < i % 5; k++) s += k
    return s + b.n
  }
  function spin(b, i) {
    if (i % 4 === 0) return b.n
    let s = i
    for (let k = 0; k < i % 7; k++) { if (k % 3 === 1) { const c = new Cell(k), t = new Float64Array(k + 1); t[0] = k; if (i % 2 === 0) { c.next = b.head; b.head = c } s += t[0] + t.length } s += k }
    return s + b.sum
  }
  // a place under a handler
  const risky = (i) => { if (i % 11 === 0) throw new Error('eleven'); return i }
  function tried(b, i) {
    try { if (i % 3 === 0) { const t = new Float64Array(i % 7 + 1); b.sum += t.length } b.sum += risky(i) } catch (e) { b.n += e.message.length }
    return b.sum
  }
  const walk = (b) => {
    let s = 0
    // (a bound: a list read out of memory given back may close on itself)
    for (let c = b.head, k = 0; c !== null && k < 100000; c = c.next, k++) s = (s * 31 + c.v) | 0
    for (let k = 0; k < b.items.length; k++) { const c = b.items[k]; s = (s * 17 + c.v + (c.next === null ? 0 : c.next.v)) | 0 }
    for (let k = 0; k < kept.length; k++) s = (s * 13 + (kept[k] === null ? 1 : kept[k].v)) | 0
    for (let k = 0; k < some.length; k++) s = (s * 7 + some[k][0] + some[k][1]) | 0
    return s + b.n + b.sum + (b.last === null ? 0 : b.last.next.v)
  }
  export let run = (n) => {
    let s = 0
    for (let i = 1; i <= n; i++) {
      s = (s + step(bag, i)) | 0
      if (i % 2 === 0) s = (s + link(bag, i)) | 0
      try { s = (s + check(bag, i)) | 0 } catch (e) { s = (s + e.message.length) | 0 }
      try { s = (s + strict(bag, i)) | 0 } catch (e) { s = (s + e.v) | 0 }
      if (i % 5 === 0) {
        try { s = (s + both(bag, i) + many(bag, i)) | 0 } catch (e) { s = (s + e.message.length) | 0 }
        s = (s + leaf(bag, i) + mixed(bag, i) + wide(bag, i) + caught(bag, i)) | 0
        try { s = (s + skip(bag, i) + hang(bag, bag.items[i % 3], i)) | 0 } catch (e) { s = (s + e.message.length) | 0 }
      }
      if (i % 50 === 0) { list = new Link(i, list); s = (s + pair(list, some)) | 0 }
      if (i % 9 === 0) s = (s + note(bag, i) + loop(bag, i % 13) + chain(bag, i % 17) + far(bag, i) + rows(bag, i) + tried(bag, i) + via(bag, i)) | 0
      if (i % 11 < 5) s = (s + turn(bag, i) + spin(bag, i)) | 0
    }
    return s + walk(bag)
  }
  // the receiver told with no test around it, in a function the host calls
  export let keep = (n) => { views.push(new Float64Array(n)); return views.length }
  // (a second site each: a function called from one place is written into it)
  export let once = (i) => hang(bag, bag.items[i % 3], i) + step(bag, i) + link(bag, i) + add(bag, i) + note(bag, i) + loop(bag, i) + chain(bag, i) + far(bag, i) + rows(bag, i) + pair(list, some) + check(bag, i) + tried(bag, i) + via(bag, i) + turn(bag, i) + spin(bag, i) + strict(bag, i) + both(bag, i) + skip(bag, i) + many(bag, i) + leaf(bag, i) + mixed(bag, i) + wide(bag, i) + caught(bag, i)`
// How a function's frame enters: 'none' with no flag to read, 'top', or the count of its entries written in line,
// of the kernel's calls, of the entries behind the mark's test and of the returns that test the mark.
const lateEntry = (text, name) => {
  const f = funcWat(text, name), count = (re) => (f.match(re) ?? []).length
  if (!/esc_save/.test(f)) return 'none'
  // (a later pass may give the mark another local's name: the entry at a top reads the heap or the flag first)
  if (/^\s*\(local\.(set|tee) \$\S+\s*\(global\.get \$__(heap|esc)\)\)/.test(f.replace(/^\s*\(func[^\n]*\n(\s*\((param|result|local) [^\n]*\n)*/, ''))) return 'top'
  return [count(/\(global\.set \$__esc\s*\(i32\.const -1\)\)/g), count(/\(call \$__frame_late\)/g),
    count(/\(if\s*\(i32\.eqz\s*\(local\.get \$\S*heap_save0\)\)/g), count(/\(if\s*\(local\.get \$\S*heap_save0\)\s*\(then/g)].join('/')
}
test('frame effects: a frame enters where it first has work', () => {
  if (onKernel()) return
  const WANT = {
    step: '2/0/0/0',     // the program's arms, then the function's tail: each arm leaves by a copy of it (what one keeps, a store past the entry may still reach)
    add: 'top',          // a place on every call, past a store in an arm
    link: 'top',         // the program's arm runs on into more of the body
    note: 'top',         // so does one whose first place is its store's note
    loop: 'top',         // a loop whose iterations are released: every call runs one of its two copies
    chain: 'top',        // a place in a loop
    far: '1/0/0/0',      // the body past an early return, a loop after the entry
    pair: '1/0/0/0',     // the body's first place inside an expression
    rows: '1/0/0/0',     // a loop in the arm, past its entry
    check: '1/0/0/0',    // an arm that throws enters nothing; one the tail follows
    via: '1/0/0/0',      // the arm's place a call of the program's function
    strict: 'none',      // nothing but an arm that throws what such a call made
    both: 'top',         // a store in an arm that runs on: the program's, as often as the data has it
    skip: 'top',         // and past a branch
    hang: '0/3/2/1',     // past an arm that throws two barriers' notes and an arm that makes: by the kernel, the later two and the return testing the mark
    many: 'none',        // a store in a loop, all of it kept: the little a call loses is a round's of the loop around
    leaf: '1/0/0/0',     // an arm that returns
    mixed: '1/0/0/0',    // past the entry, the program's place in one arm of two
    wide: 'top',         // the function's last statement too long to copy
    caught: 'top',       // an arm that throws under the function's own handler
    tried: 'top',        // a place under a handler
    turn: '1/0/0/0',     // past an early return, ahead of an arm that runs on
    spin: '1/0/0/0',     // and ahead of a loop with one
    keep: 'top',         // the receiver told on every call, ahead of the value
  }
  // (pair's last call a call: as rounds of a loop, optimize/recursion-loops.js, its places are one frame's)
  const flags = { watr: false, sourceInline: false, inlineFns: false, recursionLoops: false }
  for (const level of [2, 3, 'speed']) {
    const text = compile(LATE, { wat: true, optimize: { level, ...flags } })
    for (const name in WANT) is(lateEntry(text, name), WANT[name], `${name} at ${level}`)
  }
  const small = compile(LATE, { wat: true, optimize: { level: 'size', ...flags } })
  for (const name in WANT) is(lateEntry(small, name), WANT[name] === 'none' ? 'none' : 'top', `${name} at the size tier`)
  const wat2 = compile(LATE, { wat: true, optimize: { level: 2, ...flags } })
  const count = (f, re) => (f.match(re) ?? []).length
  const step = funcWat(wat2, 'step')
  is(count(step, /__frame_give/g), 2, 'an arm that entered gives back as it leaves')
  ok(!/__frame_give|heap_save0/.test(step.slice(step.lastIndexOf('(return'))), 'and the function\'s own end, reached with no frame, stays as written')
  const far = funcWat(wat2, 'far'), enters = far.search(/\(local\.set \$\S*heap_save0\s*\(global\.get \$__heap\)/)
  ok(enters > 0 && far.slice(0, enters).includes('(return') && !/local\.get \$\S*heap_save0|__frame_give/.test(far.slice(0, enters)), 'a return ahead of the entry leaves as written')
  ok(/__frame_give/.test(far.slice(enters)), 'a return past it gives back')
  // (watr 5.13.9 removes a dead `local.set` fed from the stack and leaves its value there: the kernel yields one
  // result, each local set by an operand of its own, whatever the tail makes of the frame around it)
  for (const level of [2, 'speed']) {
    const text = compile(LATE, { wat: true, optimize: level })
    const calls = (text.match(/\(call \$__frame_late\)/g) ?? []).length
    ok(calls > 0 && calls === (text.match(/\(local\.set \$\S+\s*\(call \$__frame_late\)\)/g) ?? []).length, `every entry's mark is its call's one result at ${level}`)
  }
})

test('frame effects: a frame entered late keeps what it stored and gives back the rest', () => {
  if (onKernel()) return
  const host = oracle(LATE)
  const want = [host.run(3000), host.once(12), host.once(35), host.once(42), host.keep(16), host.run(700)]
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const { exports: m, memory } = jz(LATE, { optimize })
    const got = [m.run(3000), m.once(12), m.once(35), m.once(42)]
    const used = memory.used
    got.push(m.keep(16))
    ok(memory.used - used >= 16 * 8, `a view the host's call kept counts at ${optimize}`)
    got.push(m.run(700))
    is(got, want, `what the frames kept reads as Node's at ${optimize}`)
  }
})

// The host's own call of a frame that enters late: it sets the base around the call and reads the flag after it
// (link/sections.js `jz:release`), whether the frame entered or left ahead of its entry.
const LATE_HOST = `let views = [], cells = []
  class Cell { constructor(v) { this.v = v; this.next = null } }
  export let maybe = (n) => { if (n % 2 === 0) return views.length; views.push(new Float64Array(n)); return views.length }
  export let arm = (n) => {
    let s = n
    if (n % 3 === 0) { const c = new Cell(n); cells.push(c); s += cells.length }
    else if (n % 3 === 1) { const t = new Float64Array(n % 5 + 1); t[0] = n; s += t[0] + t.length }
    return s
  }
  export let sum = () => { let s = 0; for (let i = 0; i < views.length; i++) s += views[i].length; for (let i = 0; i < cells.length; i++) s += cells[i].v; return s }`
test('frame effects: a frame the host calls enters late, keeps what it stored and gives back the rest', () => {
  if (onKernel()) return
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const host = oracle(LATE_HOST), { exports: m, memory } = jz(LATE_HOST, { optimize })
    for (let n = 1; n <= 40; n++) {
      const before = memory.used
      is(m.maybe(n), host.maybe(n), `maybe(${n}) at ${optimize}`)
      const kept = memory.used - before
      ok(n % 2 === 0 ? kept === 0 : kept >= n * 8, `maybe(${n}) keeps ${n % 2 === 0 ? 'nothing' : 'its view'} at ${optimize}: ${kept} bytes`)
      const mid = memory.used
      is(m.arm(n), host.arm(n), `arm(${n}) at ${optimize}`)
      const made = memory.used - mid
      ok(n % 3 === 0 ? made > 0 : made === 0, `arm(${n}) ${n % 3 === 0 ? 'keeps its cell' : 'gives back what it made'} at ${optimize}: ${made} bytes`)
    }
    is(m.sum(), host.sum(), `what the host's calls kept reads as Node's at ${optimize}`)
  }
  if (belowOpt(2)) return
  const text = compile(LATE_HOST, { wat: true, optimize: { level: 2, watr: false, sourceInline: false, inlineFns: false } })
  is(lateEntry(text, 'maybe'), '1/0/0/0', 'an export enters past its early return at the default level')
  ok(/^0\/\d+\/\d+\/1$/.test(lateEntry(text, 'arm')), 'and one in the arms a number of any kind sends it to')
})

// Past an early return, a place in a `try`: the entry stands ahead of the mark the `try` saves, not between it and the
// handler, whose catch puts the mark back. There the frame the host called lost its own, and a cell made past the
// catch and kept went with the frame.
const LATE_CAUGHT = `class Cell { constructor(v) { this.v = v; this.next = null } }
  const bag = { head: null, last: null, sum: 0 }
  const risky = (i) => { if (i % 3 === 0) throw new Error('three'); return i }
  function held(b, i) {
    if (i % 4 === 0) return b.sum
    let s = 0
    try { const t = new Float64Array(i % 5 + 1); t[0] = i; s += t[0] + t.length + risky(i) } catch (e) { s += e.message.length }
    const c = new Cell(i); c.next = b.head; b.head = c
    for (let k = 0; k < i % 3; k++) s += k * i
    return s + c.v
  }
  function ends(b, i) {
    if (i % 4 === 0) return b.sum
    let s = 0
    for (let k = 0; k < 2; k++) {
      try { const t = new Float64Array(i % 5 + 1); t[0] = i; s += t[0] + t.length; if (i % 5 === 0) continue; s += risky(i + k) } catch (e) { const d = new Cell(-i); d.next = b.last; b.last = d; s += e.message.length } finally { s += new Float64Array(i % 7 + 1).length }
      const c = new Cell(i + k); c.next = b.head; b.head = c
    }
    return s + b.head.v
  }
  const walk = (c) => { let s = 0; for (let k = 0; c !== null && k < 100000; c = c.next, k++) s = (s * 31 + c.v) | 0; return s }
  export let run = (n) => { let s = 0; for (let i = 1; i <= n; i++) { s = (s + held(bag, i)) | 0; if (i % 2) s = (s + ends(bag, i)) | 0 } return s + walk(bag.head) + walk(bag.last) }
  export let holds = (i) => {
    if (i % 4 === 0) return bag.sum
    let s = 0
    try { const t = new Float64Array(i % 5 + 1); t[0] = i; s += t[0] + t.length + risky(i) } catch (e) { s += i }
    const c = new Cell(i); c.next = bag.head; bag.head = c
    s += new Float64Array(i % 3 + 1).length
    return s + c.v
  }
  export let end = (i) => {
    if (i % 4 === 0) return bag.sum
    let s = 0
    try { try { const t = new Float64Array(i % 5 + 1); t[0] = i; s += t[0] + t.length + risky(i) } finally { s += new Float64Array(i % 7 + 1).length } } catch (e) { const d = new Cell(-i); d.next = bag.last; bag.last = d }
    const c = new Cell(i); c.next = bag.head; bag.head = c
    s += new Float64Array(i % 3 + 1).length
    return s + bag.head.v
  }
  export let sum = () => walk(bag.head) + walk(bag.last)
  export let once = (i) => held(bag, i) + ends(bag, i) + walk(bag.head) + walk(bag.last)`
test('frame effects: a frame entered ahead of a try keeps what it stored past the catch', () => {
  if (onKernel()) return
  const ask = (m) => {
    const got = []
    for (let i = 1; i < 60; i++) got.push(m.holds(i), m.end(i), m.sum())
    return [...got, m.run(500), m.once(9), m.once(10), m.run(77), m.sum()]
  }
  const want = ask(oracle(LATE_CAUGHT))
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) is(ask(jz(LATE_CAUGHT, { optimize }).exports), want, `as Node's at ${optimize}`)
})

// The same rule on functions written by hand, the tape pass alone: each a conditional frame of two parameters.
test('arena rewind on the tape: where a conditional frame enters', () => {
  const c = ['local.get', '$c'], d = ['local.get', '$d']
  // a note of the flag and the store it is of, the escape that makes the frame a conditional one: `E`, the
  // program's store with the note at its head; `N` alone in an arm, a barrier's note of a store `S` outside it;
  // `P`, an allocation and its store; `G`, the runtime's helper that allocates
  const N = ['global.set', '$__esc', ['i32.const', 0]], S = ['global.set', '$__tab', c], E = [N, S]
  const P = [['drop', alloc], ...E], G = ['drop', ['call', '$__grow']]
  const ret = (v) => ['return', ['i32.const', v]], zero = ['i32.const', 0], work = ['local.set', '$d', ['i32.add', d, ['i32.const', 1]]]
  const more = ['loop', '$l', work, ['br_if', '$l', d]]   // more of the body than a tail
  const long = (n) => n === 0 ? d : ['i32.add', long(n - 1), ['i32.const', n]]
  const CASES = [
    ['an arm that returns', [['if', c, ['then', ...P, ret(1)]], more, zero], '1/0/0/0'],
    ['an arm that traps', [['if', c, ['then', ...P, ['unreachable']]], more, zero], 'none'],
    ['an arm that traps past a branch out of it', [['block', '$b', ['if', c, ['then', ...P, ['br_if', '$b', d], ['unreachable']]]], more, zero], 'top'],
    ['a trap past the arm\'s end', [['block', '$b', ['br_if', '$b', d], ['if', c, ['then', ...P]], work, ['unreachable']], more, zero], 'none'],
    ['an arm the function\'s tail follows', [['if', c, ['then', ...P]], work, zero], '1/0/0/0'],
    ['an arm in an arm, the tail past both', [['if', c, ['then', work, ['if', d, ['then', ...P], ['else', work]]], ['else', work]], zero], '1/0/0/0'],
    ['the program\'s arm running on into more of the body', [['if', c, ['then', ...P]], ['if', d, ['then', work]], zero], 'top'],
    ['a tail too long to copy', [['if', c, ['then', ...P]], long(9)], 'top'],
    ['the body past an early return', [['if', c, ['then', ret(1)]], ...P, zero], '1/0/0/0'],
    ['a place on every call', [work, ...P, zero], 'top'],
    ['the runtime\'s places in an arm', [['if', c, ['then', G, N]], S, more, zero], '0/1/0/1'],
    ['the runtime\'s arm, then one that traps', [['if', c, ['then', G, N]], S, ['if', d, ['then', ['drop', alloc], ['unreachable']]], more, zero], '0/1/0/1'],
    ['the runtime\'s arm, then a place on every call', [['if', c, ['then', N]], S, ['drop', alloc], zero], 'top'],
    ['each arm of two the runtime\'s inside the program\'s arm, its place after', [['if', c, ['then', ['if', d, ['then', G], ['else', N]], S, ['drop', alloc]]], more, zero], 'top'],
    ['an arm of the runtime\'s and one of the program\'s: entered either way, once ahead of both', [['if', c, ['then', G], ['else', ...P]], more, zero], 'top'],
    ['each arm of two the runtime\'s, then the program\'s place: entered by then, once ahead of both', [['if', c, ['then', G], ['else', N]], S, ['drop', alloc], more, zero], 'top'],
    ['the program\'s store in an arm that runs on, the note at its head and a helper\'s call ahead', [['if', c, ['then', G, ...E]], more, zero], 'top'],
    ['the program\'s store in an arm the function\'s tail follows', [['if', c, ['then', G, ...E]], work, zero], '1/0/0/0'],
    ['an allocation alone in an arm that runs on: the program\'s', [['if', c, ['then', ['drop', alloc]]], ['if', d, ['then', N]], S, more, zero], 'top'],
    ['the runtime\'s arm inside an arm of the program\'s', [['if', c, ['then', ['i32.store', ['i32.const', 64], d], ['if', d, ['then', G, N]]]], S, more, zero], '0/1/0/1'],
    ['a helper\'s call beside a store to memory in one arm: the program\'s', [['if', c, ['then', G, ['i32.store', ['i32.const', 64], d]]], ['if', d, ['then', N]], S, more, zero], 'top'],
    ['past the entry, the program\'s place in one arm of two', [['if', c, ['then', ret(1)]], ...E, ['if', d, ['then', ['drop', alloc]], ['else', work]], more, zero], '1/0/0/0'],
    ['a branch past the runtime\'s arm', [['block', '$b', ['br_if', '$b', c], ['if', d, ['then', G, N]], S], more, zero], '0/1/0/1'],
    ['a branch past two arms of the runtime\'s: entered once ahead of both, or not, where the block ends', [['block', '$b', ['br_if', '$b', c], ['if', d, ['then', G], ['else', N]], S], more, zero], '1/0/0/1'],
    ['a branch past the program\'s store', [['block', '$b', ['br_if', '$b', c], G, ...E], more, zero], 'top'],
    ['past the entry, the program\'s place in one arm of two, the tail after', [['if', c, ['then', ret(1)]], ...E, ['if', d, ['then', ['drop', alloc]], ['else', work]], zero], '1/0/0/0', 1],
    ['a loop that passes the program\'s place on a turn, left ahead of it on a later one', [['block', '$b', ['br_if', '$b', c], ['if', d, ['then', G], ['else', N]], S, ['loop', '$l', ['br_if', '$b', d], ['drop', alloc], work, ['br', '$l']]], more, zero], 'top'],
    ['a branch past the program\'s place', [['block', '$b', ['br_if', '$b', c], ...P], more, zero], 'top'],
    ['the runtime\'s arm in a loop', [['loop', '$l', ['if', c, ['then', G, N]], S, work, ['br_if', '$l', d]], zero], 'top'],
    ['an arm that returns, in a loop', [['loop', '$l', ['if', c, ['then', ...P, ret(1)]], work, ['br_if', '$l', d]], zero], '1/0/0/0'],
    ['an arm that returns, under a handler', [['block', '$h', ['try_table', ['catch_all', '$h'], ['if', c, ['then', ...P, ret(1)]], work]], more, zero], 'top'],
  ]
  const m = (body) => ['module', HEAP,
    ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]], ['global', '$__base', ['mut', 'i32'], ['i32.const', -1]],
    ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
    ['func', '$__grow', ['result', 'i32'], alloc],
    ['func', '$f', ['param', '$c', 'i32'], ['param', '$d', 'i32'], ['result', 'i32'], ['local', '$b0', 'i32'], ['local', '$b1', 'i32'], ...body]]
  const entry = (f) => {
    const s = src(f), count = (re) => (s.match(re) ?? []).length
    if (!/esc_save/.test(s)) return 'none'
    const first = f.find((n, i) => i > 1 && Array.isArray(n) && !['param', 'result', 'local'].includes(n[0]))
    if (/^\["local\.(set|tee)","\$[^"]*(heap_save0|esc_save0)"/.test(src(first))) return 'top'
    return [count(/\["global\.set","\$__esc",\["i32\.const",-1\]\]/g), count(/\["call","\$__frame_late"\]/g),
      count(/\["if",\["i32\.eqz",\["local\.get","\$[^"]*heap_save0"\]\]/g), count(/\["if",\["local\.get","\$[^"]*heap_save0"\],\["then"/g)].join('/')
  }
  const run = (body, opts = {}) => onTape(m(body), root => arenaRewind(root, { rewindable: new Map([['$f', 'i32']]), heapAddr: null, censused: new Set(['$f']),
    conditional: new Map([['$f', 'outer binding tab']]), userGlobals: new Set(['__tab']), ...opts })).find(n => n[1] === '$f')
  for (const [what, body, want, returns] of CASES) {
    const f = run(body)
    is(entry(f), want, what)
    if (returns !== undefined) is((src(f).match(/\["return"/g) ?? []).length, returns, `${what}: no copy of the tail where the paths may meet`)
    is(entry(run(body, { optimize: { rewindGuard: false } })), want === 'none' ? 'none' : 'top', `${what}, at the size tier`)
  }
  // Past a way out, a place whose own entry would meet a path that has not entered: the entry goes ahead of the
  // innermost statement both paths run through. `path`: the statements the entry stands in, by their place in each
  // sequence, the headers counted out.
  const early = ['if', c, ['then', ret(1)]], P1 = ['if', d, ['then', ...P]]
  const OUTWARD = [
    ['an arm that runs on into more of the body', [early, work, P1, more, zero], '2'],
    ['a branch past the program\'s place', [early, ['block', '$b', ['br_if', '$b', d], ...P], more, zero], '1'],
    ['a block a value leaves early', [early, ['local.set', '$d', ['block', '$b', ['result', 'i32'], ['drop', ['br_if', '$b', zero, d]], ...P, ['i32.const', 2]]], more, zero], '1'],
    ['an arm in a loop', [early, work, ['loop', '$l', P1, work, ['br_if', '$l', d]], zero], '2'],
    ['a loop in a loop', [early, ['loop', '$k', work, ['loop', '$l', P1, work, ['br_if', '$l', d]], ['br_if', '$k', d]], zero], '1'],
    ['a way out in the loop alone', [['loop', '$l', early, P1, work, ['br_if', '$l', d]], zero], 'top'],
    ['a place under a handler', [early, ['block', '$h', ['try_table', ['catch_all', '$h'], ...P]], more, zero], '1/0'],
    // (what a `try` writes: the mark saved ahead of its handler, and put back by the catch)
    ['a place under a handler that puts a mark back', [early, ['block', '$o', ['local.set', '$b0', ['global.get', '$__base']],
      ['block', '$h', ['try_table', ['catch_all', '$h'], ...P], ['br', '$o']], ['global.set', '$__base', ['local.get', '$b0']], work], more, zero], '1/0'],
    ['the same with its block gone', [early, ['local.set', '$b0', ['global.get', '$__base']],
      ['block', '$h', ['try_table', ['catch_all', '$h'], ...P], ret(2)], ['global.set', '$__base', ['local.get', '$b0']], work, more, zero], '1'],
    ['an arm past the catch that puts it back', [early, ['local.set', '$b0', ['global.get', '$__base']],
      ['block', '$h', ['try_table', ['catch_all', '$h'], work], ret(2)], ['global.set', '$__base', ['local.get', '$b0']], P1, more, zero], '4'],
    ['a handler in a handler, each with its mark', [early, ['local.set', '$b0', ['global.get', '$__base']],
      ['block', '$h', ['try_table', ['catch_all', '$h'], ['local.set', '$b1', ['global.get', '$__base']],
        ['block', '$g', ['try_table', ['catch_all', '$g'], ...P], ret(3)], ['global.set', '$__base', ['local.get', '$b1']]], ret(2)], ['global.set', '$__base', ['local.get', '$b0']], work, more, zero], '1'],
    ['a mark put back that no statement saves', [early, ['block', '$h', ['try_table', ['catch_all', '$h'], ...P], ret(2)], ['global.set', '$__base', ['local.get', '$b0']], more, zero], 'top'],
    ['two ways out, the arm between them', [early, P1, ['if', d, ['then', ret(2)]], more, zero], '1'],
    ['an arm of an arm, more after the inner one', [['if', c, ['then', ['if', d, ['then', ret(1)]], P1, work, ret(3)]], more, zero], '0/1/1'],
    ['the runtime\'s arm ahead of the program\'s', [early, ['if', d, ['then', G, N]], S, P1, more, zero], '1/1/2 3'],   // (the kernel's entry: the flag, the base, the mark)
  ]
  // Every path through a statement enters: once ahead of it, not in each of its arms.
  OUTWARD.push(
    ['each arm of two the program\'s', [early, work, ['if', d, ['then', ...P], ['else', work, ...P]], more, zero], '2'],
    ['an arm that returns, the other running on', [early, ['if', d, ['then', ...P, ret(2)], ['else', ...P]], more, zero], '1'],
    ['two arms the program\'s, a way out ahead of one', [early, ['if', d, ['then', ...P, ret(2)], ['else', ['if', c, ['then', ret(3)]], ...P]], more, zero], '1/1/0 1/2/1'],
    ['a block a path leaves for the statement after', [early, ['block', '$b', ['if', d, ['then', ['block', '$i', ['br_if', '$b', c], ...P, ret(2)]]], ...P, ret(3)], more, zero], '1/0/1/0/1 1/1'],
  )
  const headers = new Set(['param', 'result', 'local'])
  const paths = (seq, at = []) => seq.filter(n => Array.isArray(n) && !headers.has(n[0])).flatMap((n, i) => {
    const s = src(n), here = [...at, i]
    if (/^\["local\.set","\$[^"]*heap_save0"/.test(s) || /^\["if",\["i32\.eqz",\["local\.get","\$[^"]*heap_save0"/.test(s)) return [here.join('/')]
    return /heap_save0",\["global/.test(s) || /heap_save0",\["call/.test(s) ? paths(n.slice(1), here) : []
  })
  for (const [what, body, want] of OUTWARD) {
    const f = run(body)
    is(entry(f) === 'top' ? 'top' : paths(f.slice(2)).join(' '), want, `past a way out, ${what}`)
    is(entry(run(body, { optimize: { rewindGuard: false } })), 'top', `past a way out, ${what}, at the size tier`)
  }
})

test('arena rewind on the tape: a frame with no place of its own takes none', () => {
  const c = ['local.get', '$c'], call = (name) => ['call', name, c]
  // `E`, an escape in an arm: what makes each of these frames one that restores by the flag
  const E = ['if', c, ['then', ['global.set', '$__esc', ['i32.const', 0]], ['global.set', '$__tab', c]]]
  const fn = (name, ...body) => ['func', name, ['param', '$c', 'i32'], ['result', 'i32'], ...body]
  const FUNCS = {
    $overRelay: [['drop', call('$relay')], c],       // what it calls is asked, and has no place: written before its callee
    $leaf: [E, ['drop', alloc], c],                   // makes, and gives back
    $asks: [E, ['drop', alloc], c],                   // asked: leaves what it made where its result names it
    $through: [['drop', call('$leaf')], c],           // calls a frame that gives back
    $above: [['drop', call('$through')], ['drop', call('$leaf')], c],
    $round: [['if', c, ['then', ['drop', ['call', '$round', ['i32.sub', c, ['i32.const', 1]]]], ['drop', call('$leaf')]]], c],   // itself, and the frame
    $overAsked: [['drop', call('$asks')], c],         // a place: the callee leaves what its result names
    $relay: [['drop', call('$leaf')], c],             // asked, with nothing made to name
    $noted: [['global.set', '$__esc', ['i32.const', 0]], ['global.set', '$__tab', c], ['drop', call('$leaf')], c],   // told of a value ahead of it
    $direct: [['drop', call('$leaf')], ['drop', alloc], c],
    $byTable: [['drop', ['call_indirect', ['param', 'i32'], ['result', 'i32'], c, ['i32.const', 0]]], c],   // the table holds a function that leaves what it made
    $shown: [['drop', call('$leaf')], c],             // the host's: it releases by the frame
    $looped: [['drop', DUE], ['drop', call('$leaf')], ['call', '$__loop_close', c], c],   // a loop that gives memory back: a scope of its own
    $bare: [['drop', alloc], c],                      // no frame, in the table
    $throws: [E, ['if', c, ['then', ['drop', alloc], ['unreachable']]], c],   // makes what it throws, and that alone
    $overThrows: [['drop', call('$throws')], c],
    $caught: [E, ['block', '$h', ['try_table', ['catch_all', '$h'], ['drop', alloc], ['unreachable']]], c],   // its own handler takes it: the call goes on
    $byKey: [E, ['drop', ['call', '$__arr_prop']], ['drop', ['call', '$__arr_set_idx_ptr']], c],   // an array's, older than the frame
    $grown: [E, ['drop', alloc], ['drop', ['call', '$__arr_set_idx_ptr']], c],   // an array it made, grown
  }
  const run = (names, table, opts = {}) => {
    const frames = names.filter(n => n !== '$bare'), why = new Map()
    const m = ['module', HEAP,
      ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]], ['global', '$__base', ['mut', 'i32'], ['i32.const', -1]],
      ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
      ['table', '$t', 2, 'funcref'], ['elem', ['i32.const', 0], 'func', ...table],
      DUE_FUNC, ['func', '$__loop_close', ['param', '$due', 'i32']],
      ['func', '$__arr_prop', ['result', 'i32'], alloc], ['func', '$__arr_set_idx_ptr', ['result', 'i32'], alloc],
      ...names.map(n => fn(n, ...FUNCS[n]))]
    const out = onTape(m, root => arenaRewind(root, { rewindable: new Map(frames.map(n => [n, 'i32'])), asked: new Set(['$asks', '$relay']), heapAddr: null,
      censused: new Set(frames), conditional: new Map(frames.map(n => [n, 'outer binding tab'])), userGlobals: new Set(['__tab']),
      exported: new Set(['$shown']), report: (n, r) => why.set(n, r), ...opts }))
    return { framed: (name) => /heap_save/.test(src(out.find(n => n[1] === name))), why }
  }
  const WANT = { $leaf: true, $asks: true, $through: false, $above: false, $round: false, $overAsked: true, $relay: false, $overRelay: false,
    $noted: true, $direct: true, $byTable: true, $shown: true, $looped: false,
    $throws: false, $overThrows: false, $caught: true, $byKey: false, $grown: true }
  for (const [tier, opts] of [['', {}], [' at the size tier', { optimize: { rewindGuard: false } }]]) {
    const { framed, why } = run(Object.keys(FUNCS), ['$bare', '$leaf'], opts)
    for (const name in WANT) is(framed(name), WANT[name], `${name}${tier}`)
    is(why.get('$through'), 'no place: what it calls gives back all it made', 'by name')
    // a table of a frame that gives back and an asked one with nothing made to name, read before that one is known
    const own = run(['$byTable', '$leaf', '$relay'], ['$relay', '$leaf'], opts)
    is([own.framed('$byTable'), own.framed('$leaf'), own.framed('$relay')], [false, true, false], `a call through a table none of whose functions leaves what it made${tier}`)
  }
})

test('arena rewind on the tape: a function that keeps or hands back all it makes takes no frame, and one that may lose some does', () => {
  const c = ['local.get', '$c'], x = ['local.get', '$x'], call = (name, arg = c) => ['call', name, arg], store = (v, at = c) => ['i32.store', at, v], make = ['local.set', '$x', alloc]
  const E = ['if', c, ['then', ['global.set', '$__esc', ['i32.const', 0]], ['global.set', '$__tab', c]]]   // what makes it a frame that restores by the flag
  const when = (...body) => ['if', c, ['then', ...body]]
  const FUNCS = {
    $hands: [E, alloc],                                    // its result
    $stores: [E, make, store(x), c],                       // in storage it was handed
    $tagged: [E, make, ['i64.store', c, ['i64.or', ['i64.extend_i32_u', x], ['i64.const', 1]]], c],
    $either: [E, make, ['if', c, ['then', store(x)], ['else', ['return', x]]], c],   // on both paths
    $throwing: [E, make, when(['unreachable']), store(x), c],   // or the call does not end
    $files: [E, make, ['drop', ['call', '$keeper', c, x]], c],   // by a function that stores it on every path
    $passes: [E, ['drop', ['call', '$keeper', c, call('$hands')]], c],   // what a function handed back
    $relays: [E, call('$hands')],
    $filesRare: [E, make, ['drop', ['call', '$rarely', c, x]], c],   // by one that may not
    $onlyWhen: [E, make, when(store(x)), c],               // on one path of two
    $leaves: [E, make, when(['return', c]), store(x), c],  // past a return
    $jumps: [E, make, ['block', '$b', ['br_if', '$b', c], store(x)], c],   // past a branch
    $loops: [E, make, ['loop', '$l', store(x), ['br_if', '$l', c]], c],
    $over: [E, make, ['local.set', '$x', ['i32.const', 0]], store(x), c],   // the local written again
    $reads: [E, make, store(['i32.load', x]), c],          // what it held, not itself
    $loses: [E, ['drop', call('$hands')], c],              // what a function handed back, dropped
    $address: [E, make, store(c, x), c],                   // written into, and dropped
    $two: [E, make, store(x), ['drop', alloc], c],         // one kept, one not
    $before: [E, make, ['block', '$h', ['try_table', ['catch_all', '$h'], ['drop', call('$plainly')]]], store(x), c],   // a handler run in between
    $under: [E, ['block', '$h', ['try_table', ['catch_all', '$h'], make, ['drop', call('$plainly')], store(x)]], c],   // a throw past the place goes on in the handler
  }
  const WANT = { $hands: false, $stores: false, $tagged: false, $either: false, $throwing: false, $files: false, $passes: false, $relays: false, $loops: false,
    $before: false, $under: true, $filesRare: true, $onlyWhen: true, $leaves: true, $jumps: true, $over: true, $reads: true, $loses: true, $address: true, $two: true }
  const run = (funcs, opts = {}) => {
    const names = Object.keys(funcs)
    const m = ['module', HEAP,
      ['global', '$__esc', ['mut', 'i32'], ['i32.const', -1]], ['global', '$__base', ['mut', 'i32'], ['i32.const', -1]], ['global', '$__tab', ['mut', 'i32'], ['i32.const', 0]],
      DUE_FUNC,
      ['func', '$plainly', ['param', '$v', 'i32'], ['result', 'i32'], ['local.get', '$v']],
      ['func', '$keeper', ['param', '$to', 'i32'], ['param', '$v', 'i32'], ['result', 'i32'], ['i32.store', ['local.get', '$to'], ['local.get', '$v']], ['i32.const', 0]],
      ['func', '$rarely', ['param', '$to', 'i32'], ['param', '$v', 'i32'], ['result', 'i32'], ['if', ['local.get', '$to'], ['then', ['i32.store', ['local.get', '$to'], ['local.get', '$v']]]], ['i32.const', 0]],
      ...names.map(n => ['func', n, ...(n === '$main' ? [['export', '"main"']] : []), ['param', '$c', 'i32'], ['result', 'i32'], ['local', '$x', 'i32'], ...funcs[n]])]
    const out = onTape(m, root => arenaRewind(root, { rewindable: new Map(names.map(n => [n, 'i32'])), heapAddr: null, censused: new Set([...names, '$keeper', '$rarely']),
      conditional: new Map(names.map(n => [n, 'outer binding tab'])), userGlobals: new Set(['__tab']), exported: new Set(['$main']), ...opts }))
    return (name) => /heap_save/.test(src(out.find(n => n[1] === name)))
  }
  for (const [tier, opts] of [['', {}], [' at the size tier', { optimize: { rewindGuard: false } }]]) {
    const framed = run(FUNCS, opts)
    for (const name in WANT) is(framed(name), WANT[name], `${name}${tier}`)
    // Garbage an arm makes: a loop that gives its rounds back frees it where every call is one of its rounds', whatever frame
    // stands around the loop; a call from anywhere else, or a place on every call, and the function has its own.
    // At the size tier a loop that only releases is no such loop (arena-rewind.js `idles`): it gives back by a frame around it.
    const rare = [E, when(['drop', alloc]), c]
    for (const [does, gives] of [[LOOP.RELEASES | LOOP.COMPACTS, true], [LOOP.RELEASES, !tier]]) {
    const loop = (...body) => ['loop', '$l', ['drop', DUE.with(3, ['i32.const', does])], ...body, ['br_if', '$l', c]]
    const rounds = run({ $main: [E, loop(['drop', call('$rare')], ['drop', call('$through')], ['drop', call('$always')], ['drop', call('$both')]), ['drop', call('$both')], ['drop', call('$inner')], ['loop', '$k', ['drop', call('$plain')], ['br_if', '$k', c]], c],
      $rare: rare, $through: [['drop', call('$under')], c], $under: rare, $always: [E, ['drop', alloc], c], $both: rare, $plain: rare,
      $inner: [loop(['drop', call('$deep')]), c], $deep: rare }, opts)
    for (const [name, want] of Object.entries({ $main: true, $rare: !gives, $through: false, $under: !gives, $always: true, $both: true, $plain: true, $inner: false, $deep: !gives })) is(rounds(name), want, `rounds: ${name}${tier}, the loop's kind ${does}`)
    }
  }
})

// Methods that keep what they make, called a round at a time and in a recursion, and one that leaves a little on a path few
// of a loop's rounds take: a frame none of them takes, and what they left goes with the rounds.
const KEEPS = `class Cell { constructor(k, v, n) { this.k = k; this.v = v; this.next = n } }
  class Table {
    constructor(n) { this.cells = new Array(n).fill(null); this.count = 0; this.log = null }
    at(k) { let c = this.cells[k % this.cells.length]; while (c !== null && c.k !== k) c = c.next; return c }
    put(k, v) { const c = this.at(k); if (c !== null) { c.v = v; return c } const i = k % this.cells.length; this.count++; return this.cells[i] = new Cell(k, v, this.cells[i]) }
    need(k) { const c = this.at(k); return c === null ? this.put(k, new Cell(k, null, null)) : c }
    trace(k, v) { if (k % 3 === 0) { const t = []; for (let i = 0; i < 4; i++) t.push(i + v); this.count += t.length - 4 } const c = new Cell(k, v, null); this.log = c; return this.count }
    drop(k) { const i = k % this.cells.length; let c = this.cells[i], p = null; while (c !== null && c.k !== k) { p = c; c = c.next } if (c === null) return 0; if (p === null) this.cells[i] = c.next; else p.next = c.next; this.count--; return 1 }
  }
  const down = (t, d, i) => d === 0 ? t.need(i).k : down(t, d - 1, i) + t.put(i + d, d).v
  export const run = (n) => {
    const t = new Table(16); let s = 0
    for (let i = 0; i < n; i++) { t.put(i % 90, i); s += t.need(i % 97 + 3).k + t.trace(i, s & 7) + t.drop((i * 7) % 90) + down(t, 3, i % 50) }
    for (const list = [1, 2, 3], q = { n: 0 }; q.n < 3; q.n++) list.forEach((e) => { s += t.put(e + q.n, e).k })
    for (const c of t.cells) for (let p = c; p !== null; p = p.next) s = (s * 31 + p.k + (typeof p.v === 'number' ? p.v : 1)) | 0
    return s + t.log.k + t.count
  }`
test('frame effects: methods that keep what they make take no frame, and the rounds around them give back the little they lose', () => {
  const want = oracle(KEEPS)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const { exports: m, memory } = jz(KEEPS, { optimize })
    for (const n of [7, 1000, 60000, 60000]) is(m.run(n), want.run(n), `run(${n}) at ${optimize}`)
    if (optimize !== 0 && optimize !== 1 && optimize !== 'size' && !belowOpt(2)) ok(memory.buffer.byteLength <= 6 << 20, `${memory.buffer.byteLength} bytes at ${optimize}`)
  }
  if (onKernel()) return
  const text = compile(KEEPS, { wat: true, optimize: { level: 'speed', watr: false, sourceInline: false, inlineFns: false } })
  const names = [...text.matchAll(/\(func \$(Table[^\s()]*(?:put|need|trace|at|drop))[\s)]/g)].map(m => m[1])
  ok(names.length >= 4, 'the methods stand: ' + names.join(' '))
  is(names.filter(n => /esc_save|heap_save/.test(funcWat(text, n))), [], 'and none takes a frame')
})

// What a frame would give back, and what none could: over many calls the module's memory stands still either way.
const SPARED = `class Disk { constructor(size) { this.size = size; this.next = null } }
  class Piles {
    constructor() { this.piles = [null, null, null]; this.moves = 0 }
    put(x, k, d) { if (d > 0) { this.put(x, k, d - 1); return 0 } const top = this.piles[k]; if (top && top.size > 9) throw new Error('past ' + k); x.next = null; this.piles[k] = x; return ++this.moves }
    read(k, d) { if (d > 0) { this.read(k, d - 1); return 0 } return this.piles[k] === undefined ? 1 : 2 }
  }
  const filled = (n, d) => { if (d > 0) { filled(n, d - 1); return 0 } const a = []; for (let i = 0; i < n; i++) a[i] = i; return a.length }
  const strict = (k, d) => { if (d > 0) { strict(k, d - 1); return 0 } if (k > 2) throw new RangeError('past ' + k); return k }
  const more = (a, b, d) => { if (d > 0) { more(a, b, d - 1); return 0 } return a > b ? 1 : a * 2 > 9 ? 2 : 3 }
  const kinds = ['a text of its own', 7, '12', 5, 'b', 2.5]
  const p = new Piles(), disks = [new Disk(1), new Disk(2), new Disk(3), new Disk(4)]
  export const run = (n, k) => { let s = 0; for (let i = 0; i < n; i++) { s += p.put(disks[i & 3], k, i & 1) + p.read(k, i & 1) + filled(20 + (i & 3), i & 1) + more(kinds[i % 6], kinds[(i + k * 2) % 6], i & 1); try { s += strict(k + (i & 1), i & 1) } catch (e) { s += e.message.length } } return s }`
test('frame effects: a frame that could give nothing back is none, and memory stands still over what its calls leave', () => {
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) for (const k of [1, 2, 1.5]) {
    const { exports: m, memory } = jz(SPARED, { optimize }), want = oracle(SPARED)
    is(m.run(2000, k), want.run(2000, k), `key ${k}, O${optimize}`)
    is(m.run(40000, k), want.run(40000, k), `key ${k}, twenty times the rounds, O${optimize}`)
    // (a loop collects what its rounds leave from level 2 on, the size tier apart)
    if (optimize !== 0 && optimize !== 1 && optimize !== 'size' && !belowOpt(2)) ok(memory.buffer.byteLength <= 6 << 20, `key ${k}: ${memory.buffer.byteLength} bytes, O${optimize}`)
  }
  if (onKernel()) return
  const text = compile(SPARED, { wat: true, optimize: { level: 'speed', watr: false, sourceInline: false, inlineFns: false, recursionLoops: false, recursionUnroll: false } })
  const method = (name) => text.match(new RegExp(`\\(func \\$(Piles[^\\s()]*${name})[\\s)]`))[1]
  is([method('put'), method('read'), 'strict', 'more'].map(n => /esc_save|heap_save/.test(funcWat(text, n))), [false, false, false, false], 'no frame')
})

// A converter calls the method its value holds, a class's, and the builtins of the kinds beside them: where no value of the
// program may hold one of its own, nothing it runs is unknown to the census; and the text of a date is joined by copies.
test('frame effects: a loop over what the runtime converts gives back what the conversions made', () => {
  const TEXT = `class Text { constructor(v) { this.v = v } valueOf() { const parts = [this.v, 'of', this.v + 1]; return parts.length + this.v } toString() { return ['t', this.v].join('-') } }`
  for (const [what, kinds, body] of [
    ['a text', `[new Text(1), new Date(7), new Text(5)]`, `String(l[i % 3]).length`],
    ['a number', `[new Text(1), new Date(7), new Text(5), 3, '12']`, `l[i % 5] * 2`],
    ['a comparison', `[new Text(1), new Date(7), new Text(5), 3, '12']`, `(l[i % 5] > l[(i + 1) % 5] ? 1 : 2)`],
    ['a text of an error', `[new Text(1), new Error('a message'), new Text(5)]`, `('' + l[i % 3]).length`],
  ]) {
    const src = `${TEXT} const l = ${kinds}; export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += ${body}; return s }`
    for (const optimize of levels(2, 3, 'size', 'speed')) {
      const { exports: m, memory } = jz(src, { optimize })
      m.f(100000)
      if (!belowOpt(2)) ok(memory.buffer.byteLength <= 2 << 20, `${what}: ${memory.buffer.byteLength} bytes, O${optimize}`)
    }
  }
})

// Results a function found and functions that make nothing of their own. Each helper makes storage in its frame
// (`mk`, whose result is its own making) beside what it returns, so a frame that gives back what its caller
// goes on to read is read after it.
const FOUND = `const mk = (n) => { const a = []; a.push(n, n + 1, n + 2, n + 3); return a }
  class Disk { constructor(size) { this.size = size; this.next = null } }
  class Box {
    constructor(v) { this.v = v; this.kids = []; this.last = null; this.name = 'box' + v; this.big = 5n; this.bigs = [7n, 9n]; this.f = new Float64Array(4); this.spare = null }
    get first() { const pad = mk(this.v); return pad.length ? this.kids[0] : null }
    twice() { return this.v * 2 }
  }
  class Wide extends Box { constructor(v) { super(v); this.w = v } get made() { return mk(this.w) } get spare() { return mk(this.w) } set spare(x) {} }
  class Holder { constructor(b) { this.buffer = b } }
  const lit = { n: 3, get g() { return mk(this.n) } }
  // disks between piles: the one taken off was found on its pile, so the move between makes nothing
  const push = (piles, disk, k) => { const top = piles[k]; if (top !== null && disk.size >= top.size) throw new Error('a larger disk on a smaller'); disk.next = top; piles[k] = disk }
  const pop = (piles, k) => { const top = piles[k]; if (top === null) throw new Error('an empty pile'); piles[k] = top.next; top.next = null; return top }
  const moveTop = (piles, from, to) => { push(piles, pop(piles, from), to); return 1 }
  const move = (piles, n, from, to) => n === 1 ? moveTop(piles, from, to) : move(piles, n - 1, from, 3 - from - to) + moveTop(piles, from, to) + move(piles, n - 1, 3 - from - to, to)
  // made in the frame, kept by a store, found again
  const keepFound = (box, v) => { const made = new Box(v); const junk = mk(v); box.last = made; return junk.length ? box.last : null }
  // the old value found, a made one put in its place
  const swap = (box, v) => { const old = box.last; box.last = new Box(v); const junk = mk(v); return junk.length ? old : null }
  const early = (box, v) => { const was = box.last; const junk = mk(v); box.last = new Box(v + junk.length); return was }
  // a parameter given back, one of two fields, a view, a string a field holds
  const same = (box, v) => { const junk = mk(v); return junk[0] === v ? box : null }
  const either = (a, b, v) => { const junk = mk(v); return junk[0] & 1 ? a.last : b.last }
  const viewOf = (box, i) => { const junk = mk(i); return junk.length ? box.f : null }
  const nameOf = (box) => { const junk = mk(box.v); return junk.length ? box.name : '' }
  // not found: a local written again, a made value in one arm, an accessor's result (a class's, a derived
  // class's, a literal's), a method read as a value, a character of a string, what a key that is no number names,
  // a BigInt (boxed where it is returned), a default and a rest. (A receiver its function may keep is passed
  // whole; one read field by field has the read in its caller, and the value comes as a parameter.)
  const whole = []
  const rebound = (box, v) => { let cur = box.last; const junk = mk(v); if (junk.length > 9) cur = new Box(-5); return cur }
  const fresh = (box, v) => { let cur = box.last; const junk = mk(v); if (junk.length === 4) cur = new Box(v); return cur }
  const orNew = (box, v) => { const junk = mk(v); return junk.length > 9 ? box.last : new Box(v) }
  const firstOf = (box) => { const junk = mk(box.v); return junk.length ? box.first : null }
  const madeOf = (wide) => { const junk = mk(1); return junk.length ? wide.made : null }
  // a slot of the base's layout a derived class's accessor stands over; one a typed array has a property of
  const spareOf = (box) => { const junk = mk(1); if (junk.length > 9) whole.push(box); return junk.length ? box.spare : null }
  const bufOf = (x) => { const junk = mk(1); return junk.length ? x.buffer : null }
  const litOf = (o) => { const junk = mk(1); return junk.length ? o.g : null }
  const keyed = (kids, k) => { const junk = mk(1); return junk.length ? kids[k] : null }
  const method = (box) => { const junk = mk(box.v); if (junk.length > 9) whole.push(box); return junk.length ? box.twice : null }
  const charOf = (s, i) => { const junk = mk(i); return s[i + junk.length - 4] }
  const bigOf = (box, i) => { const junk = mk(i); return junk.length > 9 ? box.bigs[0] : box.big }
  const bigAt = (box, i) => { const junk = mk(i); return box.bigs[junk.length - 4 + (i & 1)] }
  const dflt = (box, alt = new Box(-1)) => { const junk = mk(box.v); return junk.length ? alt : box }
  const rest = (...xs) => { const junk = mk(1); return junk.length ? xs : null }
  // the host's call: the view it was handed, given back
  export let pass = (buf, n) => { const junk = mk(n); buf[0] = junk.length; return buf }
  // nothing of their own: each callee gives back, one by a result it found
  const relay = (box, v) => swap(box, v)
  const relay2 = (box, v) => { const a = relay(box, v); const b = same(a, v); return b }
  const chain = (box, n) => { let s = 0; for (let i = 0; i < n; i++) { const o = relay2(box, i); s += o.v + keepFound(box, i).v } return s }
  export let run = (n) => {
    const piles = [null, null, null]
    for (let i = 9; i >= 0; i--) push(piles, new Disk(i), 0)
    let s = move(piles, 10, 0, 1) * 3 + piles[1].size
    const a = new Box(1), b = new Box(2), w = new Wide(4)
    a.last = new Box(10); b.last = new Box(20); a.kids.push(new Box(30))
    for (let i = 0; i < n; i++) {
      const k = keepFound(a, i), o = swap(b, i), m = same(a, i), e = early(a, i)
      const fill = [i, i, i, i, i, i, i, i, i, i]
      s += k.v + o.v + m.v + e.v + either(a, b, i).v + viewOf(a, i).length + nameOf(b.last).length + fill.length
      const r = rebound(a, i), fr = fresh(b, i), f1 = firstOf(a), c = charOf('the quick brown fox jumps over', i % 20)
      const fill2 = [i, i + 1, i + 2, i + 3, i + 4, i + 5, i + 6, i + 7, i + 8, i + 9]
      s += r.v + fr.v + f1.v + c.charCodeAt(0) + fill2.length + Number(bigOf(a, i) + bigAt(a, i)) + dflt(a).v + dflt(a, b).v + rest(i, 2, 3).length
      s += (typeof method(a) === 'function' ? 1 : 0) + orNew(a, i).v + madeOf(w).length + litOf(lit).length + keyed(a.kids, 'length')
      s += spareOf(w).length + (spareOf(a) === null ? 1 : 0) + (typeof bufOf(a.f) === 'object' ? 1 : 0) + bufOf(new Holder(a)).v + pass(a.f, i)[0]
    }
    return s + chain(a, n) + b.last.v
  }`
test('frame effects: a result the function found is asked nothing, and a function that makes nothing of its own takes no frame', () => {
  if (onKernel()) return
  const WANT = {
    mk: 'none',          // its result is its own making on every return
    push: 'none', pop: 'none',   // an error made to be thrown, and nothing else
    moveTop: 'none', move: 'none',
    keepFound: 'frame', swap: 'frame', early: 'frame', same: 'frame', either: 'frame', viewOf: 'frame', nameOf: 'frame',
    pass: 'frame',
    rebound: 'asked', fresh: 'asked', orNew: 'asked', firstOf: 'asked', madeOf: 'asked', spareOf: 'asked', bufOf: 'asked', litOf: 'asked', method: 'asked',
    charOf: 'asked', keyed: 'asked', bigOf: 'asked', bigAt: 'asked', dflt: 'asked', rest: 'asked',
    relay: 'none', relay2: 'none',
    chain: 'none',       // a number, of callees that make: each gives back its own, in a loop inside `run`'s frame
  }
  // An address asked against the mark: a comparison whose second operand is the mark.
  const asksAddress = (f) => {
    for (let at = f.indexOf('(i32.ge_u'); at >= 0; at = f.indexOf('(i32.ge_u', at + 1)) {
      let depth = 0, end = at
      for (; end < f.length; end++) if (f[end] === '(') depth++; else if (f[end] === ')' && --depth === 0) break
      if (/\(local\.get \$\S*heap_save0\)\s*\)$/.test(f.slice(at, end + 1))) return true
    }
    return false
  }
  const frameOf = (text, name) => {
    const f = funcWat(text, name, name + '$lanes')
    return !/heap_save/.test(f) ? 'none' : /\$__made/.test(f) || asksAddress(f) ? 'asked' : 'frame'
  }
  for (const level of [2, 3, 'speed', 'size']) {
    const text = compile(FOUND, { wat: true, optimize: { level, watr: false, sourceInline: false, inlineFns: false } })
    for (const name in WANT) is(frameOf(text, name), WANT[name], `${name} at ${level}`)
  }
  const seq = (m) => [m.run(3), m.run(40), [...m.pass(new Float64Array([9, 8, 7, 6]), 2)], m.run(500), m.run(7)]
  const want = seq(oracle(FOUND))
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    is(seq(jz(FOUND, { optimize: { level: optimize, sourceInline: false, inlineFns: false } }).exports), want, `what each frame gave back was its own at ${optimize}, its functions out of line`)
    is(seq(jz(FOUND, { optimize }).exports), want, `and written into their callers at ${optimize}`)
  }
})

test('frame effects: a conversion that makes a builtin\'s text keeps nothing', () => {
  // `own` alone has a method: any other value converts as the builtin it is, inside the kernel the program's methods run in
  const program = (made) => `const own = [1]; own.valueOf = () => 'own'
    const text = (v) => '' + v, any = (i) => i === -1 ? own : ${made}
    const pass = (i) => { const pad = new Float64Array(512); pad[0] = i; return text(any(i)).length + pad[0] }
    export let f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += pass(i); return s }
    export let g = () => text(any(-1))`
  for (const made of ['[i, i + 1]', '/a+/', "new Error('e' + i)", 'new Map([[i, 1]])']) for (const optimize of levels(2, 3, 'size', 'speed')) {
    const src = program(made), { exports: m, memory } = jz(src, { optimize }), want = oracle(src)
    is(m.f(2000), want.f(2000), `${made} at ${optimize}`)
    // (what the first passes grow is room the later ones use again)
    const size = memory.buffer.byteLength
    is([m.f(5000), m.g()], [want.f(5000), 'own'], `${made}, five thousand passes at ${optimize}`)
    if (!stressed()) is(memory.buffer.byteLength - size, 0, `${made} at ${optimize}: five thousand passes of 4 KB grow nothing`)
  }
})

// (its garbage is the loop's around its calls to free where a call may pass it by; a loop's rounds pass nothing by)
test('frame effects: a function that allocates on each round of its own loop gives it back, called in a loop that releases or not', () => {
  if (stressed()) return   // (the walk's scratch grows the memory)
  const src = `const keep = { last: null }
    const row = (i, k) => { const a = [i, k, i + k, i * k]; if (i === -1) keep.last = a; return a }
    const kernel = (out, n, k) => { for (let i = 0; i < n; i++) { const a = row(i, k); out[i & 63] = (out[i & 63] + a[2] + a[3]) | 0 } }
    const sweep = (out, n) => { ${Array.from({ length: 40 }, (_, k) => `kernel(out, n, ${k})`).join('; ')} }
    export let f = (n) => { const out = new Int32Array(64); for (let r = 0; r < 3; r++) sweep(out, n); let h = 0; for (let i = 0; i < 64; i++) h = (h * 31 + out[i]) | 0; return h }`
  // (at the speed tier the kernel is spliced into the sweep, where nothing gives back between its copies)
  for (const optimize of levels(2, 'size')) {
    const { exports, memory } = jz(src, { optimize, memory: 64 }), at = memory.buffer.byteLength
    is(exports.f(9000), oracle(src).f(9000), `forty kernels at ${optimize}`)
    is(memory.buffer.byteLength, at, `forty kernels of 430 KB each in the memory of one at ${optimize}`)
  }
})
