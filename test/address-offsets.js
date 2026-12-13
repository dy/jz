// An index's constant and the offset of its access.
//
// An access's offset adds to its address without wrapping, where a sum of words wraps: the
// constant of `a[i + K]` is the access's offset only where the address without it, `a + i * w`,
// is still inside memory. For i at least zero it is. For i below zero it stands K elements below
// the array, and below zero itself where the array stands low in memory, as a module's first
// arrays do: the word wraps to the top, the offset is added past the end of memory, and the read
// traps where JS reads `a[0]`. So a constant above zero leaves an index only where the rest of
// the index is proven at least zero (the emitter's mark `rest0`, compile/emit/dispatch.js
// `markRest`; optimize/rules.js `leaves`), and one below zero leaves always: its rest is the
// index and more.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel, levels, ownedLevels } from './_matrix.js'
import { jz, oracle, compile, funcWat } from './util.js'
import { TABLE, rulesOf, rewriteBy } from '../src/optimize/rules.js'
import { refoldMemargs } from '../src/optimize/peephole.js'
import { parse, has } from '../scripts/wat-probe.mjs'

// Each program's first typed array is the module's lowest (its elements from address 16).
const FILL = `for (let i = 0; i < 256; i++) a[i] = (i * 7 + 3) % 101`
const BELOW = {
  // (bounds the compiler knows: the index is proven inside the array, and nothing tests it)
  'a counter from -3 to a literal': `const a = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -3; i < 253; i++) s += a[i + 3]; return s + n }`,
  'a counter from -9 to a literal, its constant first': `const a = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -9; i < 247; i++) s += a[9 + i]; return s + n }`,
  'bytes from -40 to a literal': `const a = new Uint8Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -40; i < 216; i++) s += a[i + 40]; return s + n }`,
  'a read and a store from -1000 to a literal': `const a = new Float64Array(256), c = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -1000; i < -744; i++) { s += a[i + 1000]; c[i + 1000] = s } return c[255] + c[0] + n }`,
  'a Float64Array read three above a counter from -3': `const a = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -3; i < n - 3; i++) s += a[i + 3]; return s }`,
  'a Float64Array read a thousand above a counter from -1000': `const a = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -1000; i < n - 1000; i++) s += a[i + 1000]; return s }`,
  'a read and a store beside it': `const a = new Float64Array(256), c = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -9; i < n - 9; i++) { s += a[i + 9]; c[i + 9] = s } return n ? c[n - 1] + c[0] : 0 }`,
  'bytes read forty above a counter from -40': `const a = new Uint8Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -40; i < n - 40; i++) s += a[i + 40]; return s }`,
  'words read two apart': `const a = new Int32Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -8; i < n - 9; i++) s += a[i + 8] - a[i + 9]; return s }`,
  'a counter the loop bounds on both sides': `const a = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -5; i < 251; i++) s += a[i + 5] * (i < n ? 1 : 2); return s }`,
  'a record of four fields from an offset below zero': `const a = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let o = -16; o + 16 + 3 < n; o += 4) s += a[o + 16] + a[o + 17] * a[o + 18] - a[o + 19]; return s }`,
  'a constant beside a sum that is at least zero': `const a = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -5; i < n - 8; i++) s += a[(i + 5) + 3] - a[3 + (5 + i)]; return s }`,
  'a constant ahead of its counter': `const a = new Float64Array(256), c = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = -9; i < n - 9; i++) { s += a[9 + i]; c[9 + i] = s } return n ? c[n - 1] + c[0] : 0 }`,
  'an array of numbers': `const a = []; for (let i = 0; i < 256; i++) a.push((i * 7 + 3) % 101)
export let run = (n) => { let s = 0; for (let i = -6; i < n - 6; i++) s += a[i + 6]; return s }`,
  'a start the caller gives': `const a = new Float64Array(256); ${FILL}
const sum = (lo, n) => { let s = 0; for (let i = lo; i < lo + n; i++) s += a[i + 12]; return s }
export let run = (n) => sum(-12, n)`,
  // (the guard proves the cursor's start at least -5 alone: the fast arm keeps the constants)
  'a cursor stepped by a block from a start below zero': `const a = new Float64Array(256); ${FILL}
const dot = (n, o) => { let s = 0, ix = o; for (let i = 0; i < n; i += 4) { s += a[ix + 5] * a[ix + 6] - a[ix + 7] + a[ix + 8]; ix += 4 } return s }
export let run = (n) => dot(n - (n % 4) - 8, -5)`,
}

test('an index constant stays beside a counter that runs below zero', () => {
  for (const [name, src] of Object.entries(BELOW)) {
    const want = oracle(src).run
    for (const optimize of new Set([...levels(0, 1, 2, 3, 'size'), 'speed'])) {
      const got = jz(src, { optimize }).exports.run
      for (const n of [0, 1, 2, 7, 64, 255, 256]) is(got(n), want(n), `${name} at ${JSON.stringify(optimize)}: run(${n})`)
    }
  }
})

// A counter from zero keeps what it had: the neighbour's constant in the offset, one address for both.
test('an index constant above a counter from zero is the access\'s offset', () => {
  if (onKernel()) return
  const src = `const a = new Float64Array(256); ${FILL}
export let run = (n) => { let s = 0; for (let i = 0; i < n - 2; i++) s += a[i] * a[i + 1] - a[i + 2]; return s }`
  const want = oracle(src).run
  for (const optimize of ownedLevels(2, 3)) {
    const text = funcWat(compile(src, { optimize, wat: true }), 'run')
    ok(/f64\.load offset=\d+/.test(text), `at ${optimize}: a neighbour is read at an offset`)
    ok(!/\(i32\.add\s*\(local\.get \$[^\s()]+\)\s*\(i32\.const [12]\)\s*\)\s*\(i32\.const 3\)/.test(text), `at ${optimize}: no index is summed with its constant first`)
    is(jz(src, { optimize }).exports.run(256), want(256), `at ${optimize}: run(256)`)
    // one step below zero is below zero: the constant stays in the sum
    const below = funcWat(compile(`const a = new Float64Array(256); ${FILL}
export let run = () => { let s = 0; for (let i = -1; i < 253; i++) s += a[i + 3]; return s }`, { optimize, wat: true }), 'run')
    ok(/\(i32\.add\s*\(local\.get \$[^\s()]+\)\s*\(i32\.const 3\)\s*\)/.test(below), `at ${optimize}: a counter from -1 keeps its neighbour's constant in the index`)
  }
})

// An index written as a constant is its bytes: `te[10]` of an array of sixteen numbers is offset 80
// from the array's data, the displacement the memarg fold takes (optimize/rules.js `shl-const`). The
// emitter scales an index by a shift, and a shift of two constants was folded by watr alone, after the
// fold: V8 computed each such address with an add of its own. And a pointer an element holds, read
// once, loads as a word after watr as before it (rules.js LATE): watr's propagation sets a load under
// a cast, where V8 loads a float and moves its bits, or eight bytes to keep four.
const ROWS16 = `class M { constructor(k) { this.e = [k, 0, 0, 0, k * 2, 1, 0, k % 5, 0, 0, 1, 0, 0, 0, 0, 1] }
  set(a, b) { const te = this.e; te[0] = a; te[5] = b; te[10] = a * b + te[4] * te[7]; return this } }
const ms = []
for (let i = 0; i < 100; i++) ms.push(new M(i))
export let run = (x) => { let s = 0; for (let i = 0; i < 100; i++) s += ms[i].set(x + i, x - i).e[10]; return s + ms[99].e[10] }`

test('an element at a constant index is read at its offset, and a pointer read once loads as a word', () => {
  const want = oracle(ROWS16).run
  for (const optimize of new Set([...levels(0, 1, 2, 3, 'size'), 'speed'])) {
    const run = jz(ROWS16, { optimize }).exports.run
    for (const x of [0, 1.5, -3, 1e9]) is(run(x), want(x), `at ${JSON.stringify(optimize)}: run(${x})`)
  }
  if (onKernel()) return
  const access = (n) => typeof n[0] === 'string' && /^[fi](32|64)\.(load|store)/.test(n[0])
  const summed = (n) => { const a = n.find((x, i) => i > 0 && Array.isArray(x)); return a?.[0] === 'i32.add' && a[2]?.[0] === 'i32.const' && Number(a[2][1]) > 0 }
  const cast = (n) => (n[0] === 'i32.wrap_i64' && n[1]?.[0] === 'i64.load') || (n[0] === 'i64.reinterpret_f64' && n[1]?.[0] === 'f64.load')
  for (const optimize of ownedLevels(2, 3, 'size')) {
    const run = parse(ROWS16, optimize).find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$run')
    ok(run && !has(run, n => access(n) && summed(n)), `at ${optimize}: no constant is summed beside an access`)
    ok(has(run, n => access(n) && n.includes('offset=80')), `at ${optimize}: te[10] is read at offset 80`)
    ok(!has(run, cast), `at ${optimize}: no load under a cast`)
  }
})

// A state's elements updated at constant indices are offsets of one base, so the packer takes two
// neighbours as one f64x2 (optimize/vectorize, its SLP), as it does a record's fields. While a shift
// of two constants stayed unfolded (rules.js `shl-const`), each address was a sum of its own and no
// two were neighbours.
const STATE4 = `const f = (st, out, n) => { for (let i = 0; i < n; i++) { st[0] += 0.5; st[1] += 1.5; st[2] += 2.5; st[3] += 3.5; out[i] = st[0] + st[3] } }
export let run = (n) => { const st = new Float64Array(4), out = new Float64Array(n); f(st, out, n); return st[2] + (n ? out[n - 1] : 0) }`

test('a state\'s updates at constant indices pack in pairs at speed', () => {
  const want = oracle(STATE4).run
  for (const optimize of new Set([...levels(0, 1, 2, 3, 'size'), 'speed'])) {
    const run = jz(STATE4, { optimize }).exports.run
    for (const n of [0, 1, 7, 100]) is(run(n), want(n), `at ${JSON.stringify(optimize)}: run(${n})`)
  }
  if (onKernel()) return
  for (const optimize of ownedLevels(3)) {
    const text = compile(STATE4, { optimize, wat: true })
    ok((text.match(/\(f64x2\.add/g) || []).length >= 2, `at ${optimize}: the four updates are two f64x2 adds`)
  }
})

// A cursor stepped by a block from a start the caller gives (stdlib's ddot): the plan writes it
// `c + 5·k` (compile/plan/counted-loops.js), and the versioned loop's guard tests each array's
// least index at least zero, `c ≥ 0`. The fast arm reads that as c's least value
// (compile/emit/control-flow.js), so the rest of `x[ix + 3]` is at least zero there and its 3
// is the access's offset, one address for the five reads.
const BLOCK = `const a = new Float64Array(256), b = new Float64Array(256)
for (let i = 0; i < 256; i++) { a[i] = (i * 7 + 3) % 101; b[i] = (i * 5 + 1) % 37 }
const dot = (n, x, y, ox, oy) => {
  let s = 0, ix = ox, iy = oy
  const m = n % 5
  for (let i = 0; i < m; i++) { s += x[ix] * y[iy]; ix += 1; iy += 1 }
  for (let i = m; i < n; i += 5) {
    s += x[ix] * y[iy] + x[ix + 1] * y[iy + 1] + x[ix + 2] * y[iy + 2] + x[ix + 3] * y[iy + 3] + x[ix + 4] * y[iy + 4]
    ix += 5
    iy += 5
  }
  return s
}
export let run = (n, o) => dot(n, a, b, o, o + 3)`

test('a cursor stepped by a block reads its neighbours at offsets where the guard proves it at least zero', () => {
  const want = oracle(BLOCK).run, exact = { level: 'speed', relaxedFloat: false }
  for (const optimize of [...new Set([...levels(0, 1, 2, 3, 'size'), 'speed']), exact]) {
    const got = jz(BLOCK, { optimize }).exports.run
    for (const [n, o] of [[0, 0], [7, 0], [13, 240], [100, 50], [200, 3], [250, 0]])
      is(got(n, o), want(n, o), `at ${JSON.stringify(optimize)}: run(${n}, ${o})`)
  }
  if (onKernel()) return
  for (const optimize of [2, exact]) {
    const text = funcWat(compile(BLOCK, { optimize, wat: true }), 'dot')
    ok(!/\(f64\.load\s*\(i32\.add\s*\(local\.get \$[^\s()]+\)\s*\(i32\.const (8|16|24|32)\)\s*\)\s*\)/.test(text), `at ${JSON.stringify(optimize)}: no neighbour is read past a sum of its constant`)
    ok((text.match(/f64\.load offset=32 /g) || []).length >= 2, `at ${JSON.stringify(optimize)}: the fifth neighbours are read at an offset`)
  }
})

// The rows that move a constant toward an address's root, and the fold of a narrowed address.
const x = ['local.get', '$x'], y = ['local.get', '$y'], c = (k) => ['i32.const', k]
const sum = (k, mark, left = false) => { const s = left ? ['i32.add', c(k), x] : ['i32.add', x, c(k)]; if (mark) s.rest0 = true; return s }
const text = (n) => Array.isArray(n) ? '(' + n.map(text).join(' ') + ')' : String(n)
const MOVES = rulesOf(TABLE.filter(r => /^(shl-add|add-const-assoc)/.test(r[0])))

test('a constant above zero leaves only a sum marked with a rest at least zero', () => {
  for (const left of [false, true]) {
    is(rewriteBy(MOVES, ['i32.shl', sum(3, false, left), c(3)]), null, `a scaled sum, unmarked${left ? ', constant first' : ''}`)
    const out = rewriteBy(MOVES, ['i32.shl', sum(3, true, left), c(3)])
    is(text(out), '(i32.add (i32.shl (local.get $x) (i32.const 3)) (i32.const 24))', `a scaled sum, marked${left ? ', constant first' : ''}`)
    ok(out.rest0 === true, 'the scaled sum is marked in its turn')
    is(text(rewriteBy(MOVES, ['i32.shl', sum(-3, false, left), c(3)])), '(i32.add (i32.shl (local.get $x) (i32.const 3)) (i32.const -24))', 'a constant below zero leaves')
    ok(rewriteBy(MOVES, ['i32.shl', sum(-3, false, left), c(3)]).rest0 !== true, 'and marks nothing')
    is(rewriteBy(MOVES, ['i32.add', y, sum(3, false, left)]), null, `a sum beside a base, unmarked${left ? ', constant first' : ''}`)
    is(text(rewriteBy(MOVES, ['i32.add', y, sum(3, true, left)])), '(i32.add (i32.add (local.get $y) (local.get $x)) (i32.const 3))', 'marked')
    is(text(rewriteBy(MOVES, ['i32.add', y, sum(-3, false, left)])), '(i32.add (i32.add (local.get $y) (local.get $x)) (i32.const -3))', 'below zero')
    is(rewriteBy(MOVES, ['i32.add', sum(3, false, left), y]), null, `a sum ahead of a base, unmarked${left ? ', constant first' : ''}`)
    is(text(rewriteBy(MOVES, ['i32.add', sum(3, true, left), y])), '(i32.add (i32.add (local.get $x) (local.get $y)) (i32.const 3))', 'marked')
  }
})

test('the fold of a narrowed address takes a constant above zero only out of a marked sum', () => {
  const fold = (addr) => { const fn = ['func', '$f', ['param', '$x', 'i32'], ['param', '$y', 'i32'], ['result', 'f64'], ['f64.load', addr]]; refoldMemargs(fn); return text(fn.at(-1)) }
  is(fold(['i32.add', y, ['i32.shl', sum(3, false), c(3)]]), '(f64.load (i32.add (local.get $y) (i32.shl (i32.add (local.get $x) (i32.const 3)) (i32.const 3))))', 'unmarked: as written')
  is(fold(['i32.add', y, ['i32.shl', sum(3, true), c(3)]]), '(f64.load offset=24 (i32.add (local.get $y) (i32.shl (local.get $x) (i32.const 3))))', 'marked: the offset')
  is(fold(['i32.add', y, ['i32.shl', sum(-3, false), c(3)]]), '(f64.load (i32.add (i32.add (local.get $y) (i32.shl (local.get $x) (i32.const 3))) (i32.const -24)))', 'below zero: a sum at the root, no offset')
  is(fold(['i32.add', y, sum(5, false)]), '(f64.load (i32.add (local.get $y) (i32.add (local.get $x) (i32.const 5))))', 'an unscaled index, unmarked')
  is(fold(['i32.add', y, sum(5, true)]), '(f64.load offset=5 (i32.add (local.get $y) (local.get $x)))', 'an unscaled index, marked')
  is(fold(['i32.add', y, c(8)]), '(f64.load offset=8 (local.get $y))', 'a constant at the root is a displacement')
})
