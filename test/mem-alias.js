// What memory an access reaches (src/ir/mem-alias.js) and the passes that ask: a store
// forgets only what it may overwrite (src/optimize/numbering.js).
// The emitter marks an element access with its array's allocation cell, a field access
// with its slot and the receiver's layouts, a typed array's element as one, a variable
// closures share with its name; arrays of two cells, an array and an object, two fields
// at two slots or of two layouts, a buffer's bytes and any of these never share bytes.
// Every kernel answers what the host answers; what may be one memory keeps the round trip.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, funcWat, oracle, run, wat } from './util.js'
import { marksMeet as mayAlias } from '../src/optimize/address.js'
import { numberValues, STORED, LOAD_AT, narrowByteLoads } from '../src/optimize/numbering.js'
import { fusedRewrite } from '../src/optimize/peephole.js'
const forwardStores = (fn, fx) => numberValues(fn, STORED, fx)
const reuseLoads = (fn, fx) => numberValues(fn, LOAD_AT, fx)
import { runEntered } from './_loop-ops.js'
import { hoistInvariantLoop } from '../src/optimize/licm.js'
import { earlyStores } from '../src/optimize/early-stores.js'
import parseWat from 'watr/parse'
import { walk } from '../scripts/wat-probe.mjs'

const count = (n, re) => (JSON.stringify(n).match(re) || []).length
// The nodes of `ir` in source order whose op is `op`, to mark by position.
const nodes = (ir, op) => { const out = []; walk(ir, n => { if (n[0] === op) out.push(n) }); return out }

test('alias: the marks', () => {
  ok(!mayAlias('e1', 'e2'), 'arrays of two cells')
  ok(mayAlias('e1', 'e1'), 'one cell')
  ok(!mayAlias('e1', 'f0:3'), 'an array and an object')
  ok(!mayAlias('f0:3', 'f1:3'), 'two slots of one layout')
  ok(!mayAlias('f0:3', 'f0:4'), 'a slot of two layouts')
  ok(mayAlias('f0:3,4', 'f0:4,7'), 'a slot of a layout both may have')
  ok(mayAlias(undefined, 'e1') && mayAlias('f0:3', undefined), 'an unmarked access may reach anything')
  // elements of two literal indices of one cell: one array's two cells, or two arrays'
  ok(!mayAlias('e1@0', 'e1@4'), 'two literal indices of one cell')
  ok(mayAlias('e1@4', 'e1@4'), 'one literal index of one cell')
  ok(mayAlias('e1', 'e1@4') && mayAlias('e1@4', 'e1'), 'an index the emitter could not name may be any')
  ok(!mayAlias('e1@0', 'e2@0') && !mayAlias('e1@0', 'f0:3'), 'two cells, an object')
  // a typed array's element: a byte of some buffer, which two views may share
  ok(mayAlias('t', 't'), 'two typed arrays\' elements')
  for (const other of ['e1', 'e1@0', 'f0:3,4', 'h', 'c0:x']) ok(!mayAlias('t', other) && !mayAlias(other, 't'), `a typed array's element and ${other}`)
  // a variable closures share: a cell of its own, under a name of the function that reads it
  ok(mayAlias('c0:x', 'c0:x') && !mayAlias('c0:x', 'c0:y'), 'two variables of one function')
  ok(mayAlias('c0:x', 'c1:y') && mayAlias('c0:x', 'c1:x'), 'a name says nothing in another function')
  for (const other of ['e1', 'f0:3', 'h']) ok(!mayAlias('c0:x', other) && !mayAlias(other, 'c0:x'), `a variable's cell and ${other}`)
  ok(mayAlias('h', 'h'), 'two headers')
  ok(mayAlias(undefined, 't') && mayAlias('c0:x', undefined), 'an unmarked access may reach either')
})

// A method writes an object's elements, the next one reads them back through another name
// for the same object: three's `local.compose(…)` then `world.multiplyMatrices(parent,
// local)`.
const METHODS = `class M2 {
  constructor() { this.e = [1, 0, 0, 1] }
  rotate(c, s) { const t = this.e; t[0] = c; t[1] = s; t[2] = -s; t[3] = c; return this }
  mul(a, b) {
    const ae = a.e, be = b.e, t = this.e
    const a0 = ae[0], a1 = ae[1], a2 = ae[2], a3 = ae[3], b0 = be[0], b1 = be[1], b2 = be[2], b3 = be[3]
    t[0] = a0 * b0 + a2 * b1; t[1] = a1 * b0 + a3 * b1; t[2] = a0 * b2 + a2 * b3; t[3] = a1 * b2 + a3 * b3
    return this
  }
}
const N = 64, loc = [], wor = []
for (let i = 0; i < N; i++) { loc.push(new M2()); wor.push(new M2()) }
const root = new M2()`
const CHAIN = METHODS + `
export let f = (n) => {
  let s = 0
  for (let k = 0; k < n; k++) for (let i = 0; i < N; i++) {
    loc[i].rotate(1 - (i + k) * 1e-3, (i - k) * 1e-3)
    wor[i].mul(i === 0 ? root : wor[i - 1], loc[i])
    s += wor[i].e[1]
  }
  return s
}`

// The angle's sine and cosine between the reads: the math runtime touches no memory.
const TRIG = CHAIN.replace('loc[i].rotate(1 - (i + k) * 1e-3, (i - k) * 1e-3)', 'loc[i].rotate(Math.cos(i + k), Math.sin(i - k))')

test('alias: a method reads back what the method before it stored, through another name', () => {
  for (const [name, src] of [['the chain', CHAIN], ['the chain through sine and cosine', TRIG]]) {
    // (the runtime's sine and cosine may differ from the host's in the last bits)
    for (const optimize of levels(0, 2, 3)) for (const n of [0, 1, 3]) {
      if (src === CHAIN) { agree(src, 'f', [n], { optimize }, `${name} of ${n} at ${optimize}`); continue }
      const want = oracle(src).f(n), got = run(src, { optimize }).f(n)
      ok(Math.abs(got - want) <= 1e-12 * Math.max(1, Math.abs(want)), `${name} of ${n} at ${optimize}: ${got} for ${want}`)
    }
    if (belowOpt(2)) continue
    // a word's load in either carrier: a pointer the loop only follows is loaded as its bits
    const body = funcWat(wat(src, { optimize: 3 }), 'f'), loads = (t) => (t.match(/[fi]64\.load/g) || []).length
    ok(!/call \$[^\s)]*(rotate|mul)/.test(body), `${name}: both methods splice into the loop`)
    // the loop reads the local's four elements from the values the rotation stored, and
    // the local and its elements once: six loads fewer than the round trip, in each of
    // the two versions the loop is emitted in
    const without = loads(funcWat(wat(src, { optimize: { level: 3, forwardStores: false } }), 'f'))
    ok(loads(body) <= without - 12, `${name}: the local matrix's elements come from the values stored (${loads(body)} loads, ${without} without forwarding)`)
  }
})

// One object under two names, an array under two, a field of one object stored through
// another name: the stores may reach the loads, which read memory again.
const cases = [
  ['the same matrix as both factors, in place', METHODS + `
    export let f = (n) => { let s = 0; for (let i = 0; i < N; i++) { loc[i].rotate(i * 1e-2, n); loc[i].mul(loc[i], loc[i]); s += loc[i].e[0] + loc[i].e[2] } return s }`, [0.5]],
  ['one object in two arrays', METHODS + `
    for (let i = 0; i < N; i += 2) wor[i] = loc[i]
    export let f = (n) => { let s = 0; for (let i = 0; i < N; i++) { loc[i].rotate(i * 1e-2, n); wor[i].mul(root, root); s += loc[i].e[1] } return s }`, [0.25]],
  ['an array under two names', `const a = [1, 2, 3], b = [4, 5, 6]
    export let f = (c) => { const x = c > 0 ? a : b, y = a; x[0] = 7; y[0] = 9; return x[0] + y[0] + b[0] }`, [1]],
  ['a field stored through another name', `class P { constructor(x) { this.x = x; this.y = 0 } }
    const ps = [new P(1), new P(2)]
    export let f = (j) => { const p = ps[0], q = ps[j]; p.x = 3; q.x = 5; p.y = 1; return p.x + q.x + p.y }`, [0]],
  ['an array and an object it is the field of', `class H { constructor() { this.v = [0, 0]; this.n = 0 } }
    const hs = [new H(), new H()]
    export let f = (j) => { const h = hs[0], v = hs[j].v; h.v[0] = 2; v[0] = 4; h.n = h.v[0]; return h.n + v[0] }`, [0]],
]

test('alias: what may be one memory keeps the round trip', () => {
  for (const [name, src, args] of cases)
    for (const optimize of levels(0, 2, 3)) agree(src, 'f', args, { optimize }, `${name} at ${optimize}`)
  for (const [name, src] of cases.slice(2, 5)) for (const j of [0, 1]) agree(src, 'f', [j], { optimize: 3 }, `${name} (${j})`)
})

test('alias: a method of a receiver that may be missing tests it before its arguments run', () => {
  const src = `class P { constructor(x) { this.x = x } sum(k) { return this.x + k } }
    const ps = [new P(1), new P(2)]
    let side = 0
    const f1 = () => { side++; return 1 }
    export let f = (n) => { side = 0; let s = 0; try { for (let i = 0; i < n; i++) s += ps[i].sum(f1()) } catch (e) { return (e instanceof TypeError ? 1000 : 0) + side * 10 + s } return s }`
  for (const optimize of levels(0, 2, 3)) for (const n of [1, 2, 3]) agree(src, 'f', [n], { optimize }, `${n} calls at ${optimize}`)
  if (belowOpt(2)) return
  ok(!/call \$[^\s)]*sum/.test(funcWat(wat(src, { optimize: 3 }), 'f')), 'the method splices into the loop')
})

// three's Matrix4.multiplyMatrices, sixteen products of four. A loop calls it directly;
// another calls it on an element of an array. Where the element may be missing (the loop
// runs to a count the program is handed) its call stays a member call, and the first loop
// keeps its sole splice: a second direct call of a body this size would leave the method
// whole for both, its parameters the kinds of both sites. Where the element is known there
// (the arrays are built by counted pushes and the loop runs to that count) both calls are
// direct, and at the speed tier the body is spliced into both loops: a body whose two sites
// are both in loops is copied once more up to 600 nodes (plan/inline.js).
const MUL4 = (() => {
  const at = (p, r, c) => `${p}${r}${c}`, rows = [0, 1, 2, 3]
  const reads = (p, arr) => `const ${rows.flatMap(r => rows.map(c => `${at(p, r, c)} = ${arr}[${c * 4 + r}]`)).join(', ')}`
  const out = rows.flatMap(r => rows.map(c => `t[${c * 4 + r}] = ${rows.map(k => `${at('a', r, k)} * ${at('b', k, c)}`).join(' + ')}`))
  return `mul(a, b) { const ae = a.e, be = b.e, t = this.e; ${reads('a', 'ae')}; ${reads('b', 'be')}; ${out.join('; ')}; return this }`
})()
const HOT = `class M {
  constructor() { this.e = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }
  at(x, y) { const t = this.e; if (typeof x === 'object') { t[12] = x.e[0]; t[13] = x.e[1] } else { t[12] = x; t[13] = y } return this }
  ${MUL4}
}
const N = 16, loc = [], wor = []
for (let i = 0; i < N; i++) { loc.push(new M()); wor.push(new M()) }
export let view = (n) => { const proj = new M(), v = new M(), pv = new M(), eye = new M(); let s = 0
  for (let k = 0; k < n; k++) { eye.e[0] = k; v.at(eye); pv.mul(proj, v); s += pv.e[12] } return s }
export let chain = (n) => { let s = 0
  for (let k = 0; k < n; k++) for (let i = 0; i < N; i++) { wor[i].mul(i === 0 ? loc[0] : wor[i - 1], loc[i]); s += wor[i].e[1] } return s }`
// (the same with the element's loop run to a count the caller gives: `wor[i]` may be missing)
const HOT_OPEN = HOT.replace('export let chain = (n) => { let s = 0', 'export let chain = (n, m) => { let s = 0').replace('for (let i = 0; i < N; i++) { wor[i].mul', 'for (let i = 0; i < m; i++) { wor[i].mul')

test('alias: a loop that calls a method directly keeps its splice beside a receiver that may be missing', () => {
  for (const optimize of levels(0, 2, 3)) { agree(HOT_OPEN, 'view', [3], { optimize }, `view at ${optimize}`); agree(HOT_OPEN, 'chain', [3, 16], { optimize }, `chain at ${optimize}`) }
  if (belowOpt(2)) return
  ok(!/call \$[^\s)]*mul/.test(funcWat(wat(HOT_OPEN, { optimize: 3 }), 'view')), 'the direct call splices into its loop')
})

test('alias: a method two loops call directly is spliced into both at the speed tier', () => {
  for (const optimize of levels(0, 2, 3, 'speed')) for (const f of ['view', 'chain']) agree(HOT, f, [3], { optimize }, `${f} at ${optimize}`)
  for (const optimize of levels(3, 'speed')) for (const f of ['view', 'chain'])
    ok(!/call \$[^\s)]*mul/.test(funcWat(wat(HOT, { optimize }), f)), `${f}'s loop holds the body at ${optimize}`)
  // (below that tier the second copy is bytes the call saves: the body stays one function for both)
  for (const optimize of levels(2)) ok(/call \$[^\s)]*mul/.test(funcWat(wat(HOT, { optimize }), 'view')), 'the body stays a function at level 2')
})

// The passes on IR whose accesses carry the marks the emitter leaves.
const FN = (body) => parseWat(`(func $f (param $a i32) (param $b i32) (result f64) (local $x f64) (local $y f64) ${body})`)

test('alias: forwarding keeps a load across a store the marks keep apart, and forgets it across one they do not', () => {
  const body = `(local.set $x (f64.load (local.get $a))) (f64.store (local.get $b) (f64.const 1)) (local.set $y (f64.load (local.get $a))) (f64.add (local.get $x) (local.get $y))`
  for (const [store, kept] of [['e2', true], ['f0:3', true], ['t', true], ['c0:x', true], ['e1', false], [undefined, false]]) {
    const fn = FN(body), [l1, l2] = nodes(fn, 'f64.load'), [st] = nodes(fn, 'f64.store')
    l1.mem = l2.mem = 'e1'
    if (store) st.mem = store
    forwardStores(fn)
    is(count(fn, /"f64\.load"/g), kept ? 1 : 2, `a store marked ${store ?? 'nothing'} ${kept ? 'keeps' : 'forgets'} the load`)
  }
})

test('alias: forwarding reads through a local one write copies from another', () => {
  // LICM snaps one base into a local per access; both are the address the loop stores to and reads
  const fn = parseWat(`(func $f (param $p i32) (result f64) (local $s i32) (local $u i32) (local $v i32) (local $r f64)
    (local.set $s (local.get $p)) (local.set $u (local.get $s)) (local.set $v (local.get $s))
    (loop $l (f64.store (local.get $u) (f64.const 2)) (local.set $r (f64.load (local.get $v))) (br_if $l (f64.lt (local.get $r) (f64.const 1))))
    (local.get $r))`)
  forwardStores(fn)
  is(count(fn, /"f64\.load"/g), 0, 'the load reads the stored value')
  const branch = parseWat(`(func $f (param $p i32) (param $c i32) (result f64) (local $s i32) (local $u i32) (local $v i32) (local $r f64)
    (local.set $s (local.get $p)) (local.set $u (local.get $s))
    (if (local.get $c) (then (local.set $v (local.get $s))))
    (loop $l (f64.store (local.get $u) (f64.const 2)) (local.set $r (f64.load (local.get $v))) (br_if $l (f64.lt (local.get $r) (f64.const 1))))
    (local.get $r))`)
  forwardStores(branch)
  is(count(branch, /"f64\.load"/g), 1, 'a copy made in an arm is no copy where the arm did not run')
})

test('alias: a load is reused across a store the marks keep apart', () => {
  const body = `(local.set $x (f64.load (local.get $a))) (f64.store (local.get $b) (f64.const 1)) (local.set $y (f64.load (local.get $a))) (f64.add (local.get $x) (local.get $y))`
  for (const [load, stores] of [
    ['f1:4', [['e2', true], ['f0:4', true], ['t', true], ['c0:x', true], ['f1:4', false], [undefined, false]]],
    ['t', [['f0:4', true], ['e2', true], ['h', true], ['c0:x', true], ['t', false], [undefined, false]]],
    ['c0:x', [['c0:y', true], ['t', true], ['e2', true], ['c0:x', false], ['c1:y', false], [undefined, false]]],
  ]) for (const [store, reused] of stores) {
    const fn = FN(body), [l1, l2] = nodes(fn, 'f64.load'), [st] = nodes(fn, 'f64.store')
    l1.mem = l2.mem = load
    if (store) st.mem = store
    reuseLoads(fn)
    is(count(fn, /"f64\.load"/g), reused ? 1 : 2, `a store marked ${store ?? 'nothing'} ${reused ? 'keeps' : 'forgets'} the load marked ${load}`)
  }
})

// A pass that makes one access of several, or a narrower one of the same bytes, keeps the mark
// they carry (optimize/address.js carry): byte stores of one word, byte reads joined into one, the
// byte of a word load. Accesses of two marks are not joined.
test('alias: a merged store, a joined read and a narrowed read keep the mark of what they replace', () => {
  // (as the emitter writes them: numbers its constants)
  const a = () => ['local.get', '$a'], b = () => ['local.get', '$b'], w = () => ['local.get', '$w']
  const func = () => ['func', '$f', ['param', '$a', 'i32'], ['param', '$b', 'i32'], ['param', '$w', 'i32'], ['result', 'i32'],
    ['i32.store8', a(), w()], ['i32.store8', 'offset=1', a(), ['i32.shr_u', w(), ['i32.const', 8]]],
    ['i32.store', b(), ['i32.or', ['i32.load8_u', a()], ['i32.shl', ['i32.load8_u', 'offset=1', a()], ['i32.const', 8]]]],
    ['i32.and', ['i32.shr_u', ['i32.load', 'offset=4', a()], ['i32.const', 8]], ['i32.const', 255]]]
  for (const [second, joined] of [['t', true], ['e1', false], [undefined, false]]) {
    const fn = func(), stores = nodes(fn, 'i32.store8'), reads = nodes(fn, 'i32.load8_u')
    stores[0].mem = reads[0].mem = 't'
    if (second) stores[1].mem = reads[1].mem = second
    nodes(fn, 'i32.load')[0].mem = 't'
    fusedRewrite(fn)
    narrowByteLoads(fn)
    const [store] = nodes(fn, 'i32.store16'), [read] = nodes(fn, 'i32.load16_u'), bytes = nodes(fn, 'i32.load8_u')
    is([store?.mem, read?.mem], joined ? ['t', 't'] : [undefined, undefined], `accesses marked t and ${second ?? 'nothing'}: ${joined ? 'one of the mark' : 'two, as they were'}`)
    is(nodes(fn, 'i32.store8').length, joined ? 0 : 2, 'the stores')
    is(bytes[bytes.length - 1].mem, 't', 'the byte keeps its word load\'s mark')
  }
})

// A field's load reused across a typed array's store, a typed array's element across a field's
// store: an element is no field. Each a function of two call sites, so it stays one to count its
// loads in. The last array views what the caller hands it: a buffer the first array has too.
const REUSE = `class P { constructor(x, y) { this.x = x; this.y = y } }
const ps = [new P(1, 2), new P(3, 4)]
const t = new Float64Array(8), w = new Float64Array(t.buffer)
const reuseT = (p, xs, k, v) => { const a = xs[k]; p.x = v; return a + xs[k] }
const reuseF = (p, xs, k, v) => { const a = p.y; xs[k] = v; return a + p.y }
export let rt = (j, k, v) => reuseT(ps[j & 1], t, k & 7, v) + reuseT(ps[1 - (j & 1)], w, k & 7, v)
export let rf = (j, k, v) => reuseF(ps[j & 1], t, k & 7, v) + reuseF(ps[1 - (j & 1)], w, k & 7, v)
export let state = () => ps[0].x * 1000 + ps[0].y * 100 + ps[1].x * 10 + ps[1].y + t[3] + w[3] * 7`
const REUSE_CALLS = [['rt', 0, 3, 5], ['rf', 1, 3, 7], ['state'], ['rt', 1, 11, 2], ['rf', 0, 3, 4], ['state']]

test('alias: a field\'s load reused across a typed array\'s store, an element across a field\'s', () => {
  const answers = (x) => REUSE_CALLS.map(([f, ...a]) => x[f](...a))
  const want = answers(oracle(REUSE))
  for (const optimize of levels(0, 2, 3, 'speed')) is(answers(run(REUSE, { optimize })), want, `at ${optimize}`)
  for (const optimize of levels('speed')) {
    const text = wat(REUSE, { optimize }), loads = (name) => (funcWat(text, name).match(/f64\.load/g) || []).length
    is(loads('reuseF'), 1, 'the field read once, the element stored between')
    is(loads('reuseT'), 1, 'the element read once, the field stored between')
  }
})

// Three arguments over what is no buffer copy it, as in JavaScript: the element written is no
// slot of the object, no element of the array and no element of the other typed array.
test('alias: a typed array of three arguments over an array or a typed array is a copy', () => {
  const src = `const arr = [1, 2, 3, 4], ta = new Float64Array([5, 6, 7, 8])
  const put = (xs, k, v) => { const a = arr[k]; xs[k] = v; return a + arr[k] }
  export let f = (k, v) => { const c = new Float64Array(arr, 0, 2), d = new Float64Array(ta, 0, 2), e = new Float64Array(ta.buffer, 0, 2)
    return [put(c, k & 1, v), put(d, k & 1, v), arr[0], ta[0], put(e, k & 1, v), c[0], d[0], ta[0], ta[1], c.length, d.length, e.length] }`
  for (const [k, v] of [[0, 9], [1, 11]]) {
    const want = [...oracle(src).f(k, v)]
    for (const optimize of levels(0, 2, 3, 'speed')) is([...run(src, { optimize }).f(k, v)], want, `(${k}, ${v}) at ${optimize}`)
  }
})

test('alias: a tree of constants stays where it folds, out of a loop\'s hoists', () => {
  const fn = parseWat(`(func $f (param $p i32) (result f64) (local $i i32) (local $j i32) (local $s f64)
    (loop $o (local.set $j (i32.const 0))
      (loop $n (local.set $s (f64.add (local.get $s) (f64.load (i32.add (local.get $p) (i32.shl (i32.const 8) (i32.const 3))))))
        (br_if $n (i32.lt_s (local.tee $j (i32.add (local.get $j) (i32.const 1))) (i32.const 4))))
      (br_if $o (i32.lt_s (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 4))))
    (local.get $s))`)
  hoistInvariantLoop(fn)
  ok(!JSON.stringify(fn).includes('"i32.shl",["i32.const","8"]') || !/"local\.set","\$__li\d+",\["i32\.shl"/.test(JSON.stringify(fn)), 'no local holds the constant index')
  ok(!/"local\.set","\$__li\d+",\["i32\.(shl|const)"/.test(JSON.stringify(fn)), 'the constant stays in the address')
})


test('alias: a load read by several statements is read just ahead of the first, past stores its literal index keeps apart', () => {
  // ae[1] (offset 8) read by two statements after a store to te[0]; the store's mark decides
  const body = `(local.set $x (f64.load offset=8 (local.get $a))) (f64.store (local.get $b) (f64.const 1))
    (f64.store offset=16 (local.get $b) (f64.mul (local.get $x) (f64.const 2))) (f64.add (local.get $x) (local.get $x))`
  for (const [store, moved] of [['e1@0', true], ['e2', true], ['e1@1', false], ['e1', false], [undefined, false]]) {
    const fn = FN(body), [ld] = nodes(fn, 'f64.load'), [st, st2] = nodes(fn, 'f64.store')
    ld.mem = 'e1@1'
    st2.mem = 'e1@2'
    if (store) st.mem = store
    earlyStores(fn)
    const at = (n) => fn.findIndex(s => s === n || JSON.stringify(s).includes(JSON.stringify(n)))
    is(at(ld) > at(st), moved, `a store marked ${store ?? 'nothing'} ${moved ? 'lets the read past' : 'keeps it ahead'}`)
    ok(at(ld) < at(st2), 'the read stays ahead of its first reader')
  }
})

// three's multiplyMatrices with the result one of the factors, or sharing a factor's
// elements: each row's reads, moved down to the row's stores, must still read the
// factor before the row writes over it. (Every case answers what Node answers.)
const MULS = `class M {
  constructor() { this.e = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }
  ${MUL4}
}
const nan = new Float64Array(new BigUint64Array([0x7FF8000200000000n, 0x7FFC000100000010n]).buffer)
const make = (k) => { const m = new M(); for (let j = 0; j < 16; j++) m.e[j] = ((k * 16 + j) * 7 % 11) - 5 + j / 8; return m }
const sum = (m) => { let s = 0; for (let j = 0; j < 16; j++) s = s * 3 + m.e[j]; return s }
export let f = (c) => {
  const a = make(1), b = make(2), d = make(3)
  if (c === 0) a.mul(a, b)
  else if (c === 1) a.mul(b, a)
  else if (c === 2) a.mul(a, a)
  else if (c === 3) { d.e = a.e; d.mul(a, b) }
  else if (c === 4) { d.e = b.e; a.mul(d, b); d.mul(d, a) }
  else if (c === 5) { a.e[5] = nan[0]; b.e[2] = nan[1]; d.mul(a, b); return sum(d) + (d.e[0] === d.e[0] ? 1 : 0) }
  else if (c === 6) { const ms = [a, b]; ms[1].mul(ms[c - 6], ms[0]) }
  else if (c === 7) { const ms = [a]; d.mul(ms[1], b) }
  else d.mul(a, b)
  return sum(a) + 3 * sum(b) + 5 * sum(d)
}
export let g = (n) => {
  const ms = []
  for (let i = 0; i < 8; i++) ms.push(make(i))
  let s = 0
  for (let k = 0; k < n; k++) for (let i = 1; i < 8; i++) { ms[i].mul((i & 3) === 0 ? ms[0] : ms[i - 1], ms[(i * 5) & 7]); s += ms[i].e[(i + k) & 15] / 64 }
  return s
}
// elements the host made: an array of no cell the program knows
export let k = (arr) => { const a = new M(), d = make(4); a.e = arr; a.mul(a, d); d.mul(a, a); return sum(a) + 3 * sum(d) }
`
// (the product alone, of matrices whose elements are numbers the summary bounds: no NaN of any bits to canonicalize)
const MULH = `class M {
  constructor() { this.e = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }
  ${MUL4}
}
const make = (k) => { const m = new M(); for (let j = 0; j < 16; j++) m.e[j] = (k * 16 + j) % 11 - 5; return m }
export let h = (i) => { const p = make(i), q = make(i + 1), r = make(i + 2); r.mul(p, q); return r.e[0] + r.e[5] + r.e[10] * 3 + r.e[15] * 7 }`

test('alias: a product read row by row answers what Node answers when the result is a factor', () => {
  for (const optimize of levels(0, 2, 3, 'speed')) {
    for (let c = 0; c <= 8; c++) {
      if (c === 7) { let t = 0; try { run(MULS, { optimize }).f(7) } catch (e) { t = e instanceof TypeError ? 1 : 2 } is(t, 1, `a missing factor throws at ${optimize}`); continue }
      agree(MULS, 'f', [c], { optimize }, `case ${c} at ${optimize}`)
    }
    agree(MULS, 'g', [5], { optimize }, `the chain at ${optimize}`)
    const host = () => Array.from({ length: 16 }, (_, j) => j % 5 - 2 + j / 4)
    is(run(MULS, { optimize }).k(host()), oracle(MULS).k(host()), `a host's array at ${optimize}`)
  }
  // the straight product at the speed tier: the reads of rows 2 to 4 come after the stores of
  // the rows before them, twelve reads more between the function's stores than without the pass
  const between = (t) => { const s = t.indexOf('f64.store'), e = t.lastIndexOf('f64.store'); return (t.slice(s, e).match(/f64\.load/g) || []).length }
  if (!belowOpt(3)) {
    for (let i = 0; i < 3; i++) agree(MULH, 'h', [i], { optimize: 'speed' }, `the product of ${i}`)
    // (the statements one at a time: lanes take the whole product, test/straight-lines.js)
    const on = funcWat(wat(MULH, { optimize: { level: 'speed', slp: false } }), 'h'), off = funcWat(wat(MULH, { optimize: { level: 'speed', slp: false, earlyStores: false } }), 'h')
    ok(between(on) >= between(off) + 12, `the reads of rows 2 to 4 follow the stores before them (${between(on)} reads between the stores, ${between(off)} without the pass)`)
  }
})

// Lanes over one array walked from both ends need the ranges they touch apart (vectorize/alias.js):
// the halves of an array exchanged end for end meet in its middle and share no byte.
const ENDS = (T, body) => `const a = new ${T}(256)
export let f = (n, k) => {
  let m = 0
  for (let i = 0; i < 256; i++) a[i] = i * 7 % 101
  for (let i = 0; i < n; i++) { ${body} }
  let h = 0
  for (let i = 0; i < 256; i++) h = (h * 31 + a[i]) % 1000003
  return h
}`
test('alias: two halves of an array that meet in its middle run in lanes, ranges that share an element as written', () => {
  const swap = 'const t = a[i]; a[i] = a[k - i]; a[k - i] = t'
  for (const T of ['Float64Array', 'Int32Array', 'Uint8Array']) for (const [what, body] of [['swap', swap], ['copy', 'a[i] = a[k - i]'], ['late', 'm++; a[k + 1 - m] = a[i] + 1']]) {
    const src = ENDS(T, body), js = oracle(src)
    for (const optimize of levels(2, 'speed')) {
      const { f } = run(src, { optimize })
      for (const n of [1, 2, 7, 8, 9, 16, 17, 40, 64]) for (const d of [-3, -2, -1, 0, 1, 2, 30]) for (const k of [n + d, 2 * n + d])
        if (k - n >= -1) is(f(n, k), js.f(n, k), `${T} ${what} at ${optimize}: ${n} from the ends of ${k + 1}`)
    }
  }
  if (belowOpt(2)) return
  // rounds of the loops that hold lanes and a store
  const lanes = (n, k) => {
    const { runs } = runEntered(parseWat(wat(ENDS('Int32Array', swap), { optimize: 'speed' })), [['f', [0, 200]], ['f', [n, k]]])
    const count = ({ loops }) => { let c = 0; for (const [l, r] of loops) { const t = JSON.stringify(l); if (t.includes('"v128.store') && t.includes('i8x16.shuffle')) c += r } return c }
    return count(runs[1]) - count(runs[0])
  }
  ok(lanes(64, 127) > 0, 'an array of 128 turned end for end')
  ok(lanes(64, 128) > 0, 'and one of 129, its middle left')
  is(lanes(64, 126), 0, 'two ranges that share the element between them')
})
