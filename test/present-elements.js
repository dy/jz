// An element read of an array whose every element is a present value (a string, an object, an
// array, a function: summary/query.js `arrayPresentElemsOfExpr`) is marked `presentHit`
// (module/array.js), and a specialized loop's copy, which leaves at the read's miss, drops the
// tests of the element for undefined and null (optimize/specialize.js `missingOf`). Every program
// answers as Node does, a throw among the answers; the export's text says which tests are left.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel } from './_matrix.js'
import { oracle, funcWat, jz, compile } from './util.js'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'
import { specializeLoops } from '../src/optimize/specialize.js'

// (a throw is an answer, and `where`, where the program exports it, says how far the walk came)
const answer = (x, a) => { let r; try { r = x.run(...a) } catch (e) { r = 'throws' } return x.where ? `${r} at ${x.where()}` : r }
const same = (src, calls = [[0], [1], [4], [9]], what = '') => {
  const want = oracle(src)
  for (const optimize of [undefined, 'speed', 'size']) {
    const got = jz(src, optimize === undefined ? {} : { optimize }).exports
    for (const a of calls) is(answer(got, a), answer(want, a), `${what}${JSON.stringify(optimize) ?? 'the leg'}: run(${a.join(', ')})`)
  }
}
// The copies of the export's loops at 'speed' that leave at a read's miss (a branch to a `$__sp` label
// of their own), each with its tests for a missing value: compares against the undefined box and the null box,
// and an address's word against zero (src/ir/sentinels.js isMissing).
const TESTS = /\(i64\.const 0x7FF80002[0]{8}\)|\(i64\.const 0x7FF80001[0]{8}\)|\(i32\.eqz\s*\(i32\.wrap_i64/g
const copies = (src) => {
  // (a test whose arm throws is spelled another way in the text the engine gets: optimize/cold-arms.js)
  const f = funcWat(compile(src, { optimize: { level: 'speed', coldArms: false }, wat: true }), 'run'), out = []
  for (const m of f.matchAll(/\(loop (\$\S+\.f\d+)\n/g)) {
    let depth = 0, end = m.index
    do { const c = f[end++]; if (c === '(') depth++; else if (c === ')') depth-- } while (depth > 0)
    const text = f.slice(m.index, end), inner = text.indexOf('(loop ', 1)
    // (its own statements: up to the first loop inside it)
    const own = inner < 0 ? text : text.slice(0, inner)
    if (own.includes('(br_if $__sp')) out.push({ name: m[1], tests: (own.match(TESTS) ?? []).length })
  }
  return out
}

// Points in an array, each handed to a helper whose first statement does not read it: the element
// is bound, then tested where its first field is read. `fill` builds the array; `walk` is the loop's
// body, a sum into `s` of what it reads of `ps[i]`. No `try` stands around the walk, which would keep
// the helper a call: the test catches the throw and asks `where` the walk was.
const POINTS = (fill, walk = 's += inside(ps[i], k)', bound = 'n') => `class P { constructor(x, y, r) { this.x = x; this.y = y; this.r = r } }
const mk = (i) => new P(i * 0.25, 3 - i, i & 3)
const inside = (p, k) => { const kk = k * 0.5; const c = p.x * kk; return c + p.y - p.r > 0 ? 1 : 0 }
let at = -1
export let where = () => at
export let run = (n) => {
  const ps = []
  at = -1
  ${fill}
  let s = 0
  for (let k = 0; k < 4; k++) for (let i = 0; i < ${bound}; i++) { at = k * 100 + i; ${walk} }
  return s
}`
const FILL = 'for (let i = 0; i < n; i++) ps.push(mk(i))'
// Instances read past their push: the array keeps its objects (one of fresh instances is carried
// inline, its elements addresses with nothing to test: compile/analyze/struct-inline.js)
const HELD = 'for (let i = 0; i < n; i++) { const p = mk(i); ps.push(p); at = p.r }'

test('present elements: a loop over an array of objects answers as Node does, and its copy tests no element', () => {
  same(POINTS(FILL))
  same(POINTS(HELD))
  if (onKernel()) return
  const mine = copies(POINTS(HELD))
  ok(mine.length > 0 && mine.every(c => c.tests === 0), `a copy leaves at the read's miss and tests no element (${mine.map(c => `${c.name}: ${c.tests}`).join(', ')})`)
  // the same program with a store of undefined the summary cannot rule out keeps the test of each element
  const control = POINTS(HELD + '\n  if (n < 0) ps.push(undefined)')
  same(control)
  const theirs = copies(control)
  ok(theirs.length > 0 && theirs.every(c => c.tests > 0), `where undefined may be stored the copy tests each element (${theirs.map(c => `${c.name}: ${c.tests}`).join(', ')})`)
})

test('present elements: the element bound to a name, read through an expression, a string, an array, a function', () => {
  same(POINTS(FILL, 'const p = ps[i]; const kk = k * 0.5; s += p.x * kk + p.r'))
  same(POINTS(FILL, 'let p = ps[i]; s += k; s += p.y'))
  same(POINTS(FILL, 's += (ps[i]).r + ps[i].x'))
  same(POINTS(FILL, 'const p = ps[i]; if (p == null) s -= 1000; else s += p.r'))
  same(POINTS(FILL, 'const p = ps[i]; s += p === undefined ? -1000 : p.r'))
  same(`const len = (w, k) => { const kk = k + 1; return w.length * kk }
export let run = (n) => {
  const ws = []
  for (let i = 0; i < n; i++) ws.push('w' + 'x'.repeat(i & 3))
  let s = 0
  for (let k = 0; k < 3; k++) for (let i = 0; i < n; i++) s += len(ws[i], k)
  return s
}`)
  same(`const head = (row, k) => { const kk = k + 1; return row[0] * kk + row.length }
export let run = (n) => {
  const rows = []
  for (let i = 0; i < n; i++) rows.push([i, i + 1, i & 1])
  let s = 0
  for (let k = 0; k < 3; k++) for (let i = 0; i < n; i++) s += head(rows[i], k)
  return s
}`)
  same(`const call = (f, k) => { const kk = k + 1; return f(kk) }
export let run = (n) => {
  const fs = []
  for (let i = 0; i < n; i++) fs.push(i & 1 ? (v) => v * 3 + i : (v) => v - i)
  let s = 0
  for (let k = 0; k < 3; k++) for (let i = 0; i < n; i++) s += call(fs[i], k)
  return s
}`)
})

test('present elements: a read past the end leaves the copy and throws where the loop as written does', () => {
  same(POINTS(FILL, undefined, 'n + 1'))
  same(POINTS(FILL, undefined, 'n + (k === 2 ? 1 : 0)'))
  // the array shortened inside the walk
  same(POINTS(FILL, 'if (k === 1 && i === 2) ps.pop(); s += inside(ps[i], k)'))
  same(POINTS(FILL, 'if (k === 2 && i === 1) ps.length = 1; s += inside(ps[i], k)'))
})

// Each way a missing value comes into the array: the summary's kind of the elements names it, the
// read is not marked, and the element's test stands. The walk runs two past `n`, a bound that is not
// the array's length, so each read is one that may miss: it throws at the first missing value.
const WAYS = {
  'a store of undefined': FILL + '\n  if (n > 2) ps[2] = undefined',
  'a store of null': FILL + '\n  if (n > 2) ps[2] = null',
  'a push of undefined': FILL + '\n  if (n > 3) ps.push(undefined)',
  'a push of null': 'for (let i = 0; i < n; i++) ps.push(i === 3 ? null : mk(i))',
  'a push of what a helper may answer': 'const maybe = (i) => i === 3 ? undefined : mk(i)\n  for (let i = 0; i < n; i++) ps.push(maybe(i))',
  'a length past the elements': FILL + '\n  if (n > 3) ps.length = n + 1',
  'a store past the end': FILL + '\n  if (n > 3) ps[n + 1] = mk(1)',
  'a store through another name': FILL + '\n  const qs = ps\n  if (n > 2) qs[1] = undefined',
  'a store in a helper': 'const poke = (a, n) => { if (n > 2) a[1] = undefined }\n  ' + FILL + '\n  poke(ps, n)',
  'an element read past the end, stored': FILL + '\n  if (n > 3) ps[1] = ps[n + 2]',
  'a swap with an element past the end': FILL + '\n  if (n > 3) { const t = ps[0]; ps[0] = ps[n]; ps[n - 1] = t }',
  'a fill': FILL + '\n  if (n > 3) ps.fill(undefined, 1, 2)',
  'an unshift of null': FILL + '\n  if (n > 3) ps.unshift(null)',
}
test('present elements: an array a missing value may come into keeps the test of each element', () => {
  for (const [how, fill] of Object.entries(WAYS)) {
    same(POINTS(fill, undefined, 'n + 2'), [[0], [2], [4], [9]], how + ', ')
  }
  // an array made of another's elements, some of them dropped
  same(`class P { constructor(x, r) { this.x = x; this.r = r } }
const inside = (p, k) => { const kk = k * 0.5; return p.x * kk + p.r }
export let run = (n) => {
  const ps = []
  for (let i = 0; i < n; i++) ps.push(new P(i, i & 3))
  const qs = ps.map(p => p.r > 1 ? p : undefined), rs = [...ps, undefined], ts = ps.concat([null])
  let s = 0, at = 0
  for (const list of [qs, rs, ts]) {
    try { for (let k = 0; k < 2; k++) for (let i = 0; i < list.length; i++) { at++; s += inside(list[i], k) } } catch (e) { s -= at * 1000 }
  }
  return s
}`)
})

// The pass alone, on a loop written by hand: `ps` holds boxes of objects (their cells' reads marked
// `presentHit`), `qs` holds undefined at 2 and at 5, and a statement after the reads asks a local for
// undefined and fails where it holds it. The counter is a Number, as a program's is, which the copy
// carries as an integer: the copy must do what the loop as written does, on walks that stay in the
// arrays and walks that leave them, and the copy's text says whether it still asks.
const UNDEF = '0x7FF8000200000000', NULL = '0x7FF8000100000000'
const IX = '(i32.trunc_sat_f64_s (local.get $i))'
const READ = (of, i = IX) => `(if (result f64) (i32.lt_u ${i} (local.get $${of}l)) (then (f64.load (i32.add (local.get $${of}a) (i32.shl ${i} (i32.const 3))))) (else (f64.const nan:0x8000200000000)))`
const BITS = (x) => `(i64.reinterpret_f64 (local.get $${x}))`
const ASK = (x, box = UNDEF) => `(if (i64.eq ${BITS(x)} (i64.const ${box})) (then (call $__fail)))`
const FIELD = (x) => `(f64.load (i32.wrap_i64 ${BITS(x)}))`
const ADD = (v) => `(local.set $s (f64.add (local.get $s) ${v}))`
const ODD = `(i32.and ${IX} (i32.const 1))`
const LOOP = (body) => `(module
  (memory (export "mem") 1)
  (global $at (export "at") (mut i32) (i32.const -1))
  (func $__fail (unreachable))
  (func $f (export "f") (param $n f64) (param $pa i32) (param $pl i32) (param $qa i32) (param $ql i32) (result f64)
    (local $i f64) (local $j i32) (local $s f64) (local $p f64) (local $q f64) (local $pb i64)
    (block $end (loop $walk
      (br_if $end (i32.eqz (f64.lt (local.get $i) (local.get $n))))
      (global.set $at ${IX})
      ${body}
      (local.set $i (f64.add (local.get $i) (f64.const 1)))
      (br $walk)))
    (local.get $s)))`
// The module as written and with the pass run over `$f`, the reads of `ps` marked: what each answers
// for a walk of `n` rounds over arrays of six, and the copy's compares against a missing value.
const PA = 4096, QA = 8192, LEN = 6
const built = (body) => {
  const ast = parseWat(LOOP(body)), fn = ast.find(n => n[0] === 'func' && n[1] === '$f')
  const run = () => {
    const x = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ast))).exports, f64 = new Float64Array(x.mem.buffer), u64 = new BigUint64Array(x.mem.buffer)
    // an object is a field at 1024 + 8k; a box of it is a NaN whose low word is the field's address
    for (let k = 0; k < 2 * LEN; k++) f64[128 + k] = k * 1.5 + 1
    for (let k = 0; k < LEN; k++) { u64[PA / 8 + k] = 0x7FFA000000000000n | BigInt(1024 + 8 * k); u64[QA / 8 + k] = k === 2 || k === 5 ? BigInt(UNDEF) : 0x7FFA000000000000n | BigInt(1024 + 8 * (LEN + k)) }
    return (n) => { let r; try { r = x.f(n, PA, LEN, QA, LEN) } catch (e) { r = 'fails' } return `${r} at ${x.at.value}` }
  }
  const written = run()
  const mark = (n) => { if (!Array.isArray(n)) return; if (n[0] === 'if' && JSON.stringify(n[2]).includes('$pl')) n.presentHit = true; n.forEach(mark) }
  mark(fn)
  specializeLoops(fn)
  let asks = -1
  const text = (n) => JSON.stringify(n, (k, v) => typeof v === 'bigint' ? '0x' + v.toString(16).toUpperCase() : v)
  // (the walk's own copy: a loop inside it is a copy too)
  const find = (n) => { if (!Array.isArray(n) || asks >= 0) return; if (n[0] === 'loop' && /\.f\d+$/.test(n[1])) asks = text(n).split(/0x7FF8000[12]00000000/i).length - 1; else n.forEach(find) }
  find(fn)
  return { written, copied: run(), asks }
}
const holds = (name, body, asks) => {
  const b = built(body)
  ok(b.asks >= 0, `${name}: the loop has a copy`)
  for (const n of [0, 1, 3, 6, 7, 9]) is(b.copied(n), b.written(n), `${name}: a walk of ${n}`)
  is(b.asks > 0, asks, `${name}: the copy ${asks ? 'asks' : 'asks nothing'}`)
}

test('present elements: the copy asks nothing of a local that holds a read of a marked array', () => {
  if (onKernel()) return
  holds('a local set to the read', `(local.set $p ${READ('p')}) ${ASK('p')} ${ADD(FIELD('p'))}`, false)
  holds('asked for either missing value', `(local.set $p ${READ('p')}) (if (i32.or (i64.eq ${BITS('p')} (i64.const ${NULL})) (i64.eq ${BITS('p')} (i64.const ${UNDEF}))) (then (call $__fail))) ${ADD(FIELD('p'))}`, false)
  holds('a copy of the local', `(local.set $p ${READ('p')}) (local.set $q (local.get $p)) ${ASK('q')} ${ADD(FIELD('q'))}`, false)
  holds('the bits of the read', `(local.set $pb (i64.reinterpret_f64 ${READ('p')})) (if (i64.eq (local.get $pb) (i64.const ${UNDEF})) (then (call $__fail))) ${ADD('(f64.load (i32.wrap_i64 (local.get $pb)))')}`, false)
  holds('a block whose value is the read', `(local.set $p (block (result f64) (local.set $j ${IX}) ${READ('p', '(local.get $j)')})) ${ASK('p')} ${ADD(FIELD('p'))}`, false)
  // the test sets the local it asks: the write stays
  holds('a test that sets its local', `(if (i64.eq (local.tee $pb (i64.reinterpret_f64 ${READ('p')})) (i64.const ${UNDEF})) (then (call $__fail))) ${ADD('(f64.load (i32.wrap_i64 (local.get $pb)))')}`, false)
  // both arms set it to a read of the marked array
  holds('set on both arms', `(if ${ODD} (then (local.set $p ${READ('p')})) (else (local.set $p ${READ('p', '(i32.const 0)')}))) ${ASK('p')} ${ADD(FIELD('p'))}`, false)
})

test('present elements: the copy still asks a local another write may have reached', () => {
  if (onKernel()) return
  const P = `(local.set $p ${READ('p')})`, Q = `(local.set $p ${READ('q')})`, USE = `${ASK('p')} ${ADD(FIELD('p'))}`
  holds('a read of the other array', `${Q} ${USE}`, true)
  holds('written again', `${P} ${Q} ${USE}`, true)
  holds('written again on one arm', `${P} (if ${ODD} (then ${Q})) ${USE}`, true)
  holds('set on one arm alone', `${Q} (if ${ODD} (then ${P})) ${USE}`, true)
  holds('set on one arm, written on the other', `(if ${ODD} (then ${P}) (else ${Q})) ${USE}`, true)
  holds('written on one arm, set on the other', `(if ${ODD} (then ${Q}) (else ${P})) ${USE}`, true)
  // written in a loop inside a statement, where the walk does not follow the writes
  holds('written in a loop inside a statement', `${P} (drop (block (result i32) (local.set $j (i32.const 0)) (loop $in ${Q} (br_if $in (i32.lt_s (local.tee $j (i32.add (local.get $j) (i32.const 1))) (i32.const 2)))) (i32.const 0))) ${USE}`, true)
  // the same loop and the test in one statement, which no new stretch stands between
  holds('written in a loop ahead of the test, in one statement', `${P} ${ADD(`(block (result f64) (local.set $j (i32.const 0)) (loop $in ${Q} (br_if $in (i32.lt_s (local.tee $j (i32.add (local.get $j) (i32.const 1))) (i32.const 2)))) ${ASK('p')} ${FIELD('p')})`)}`, true)
  // the value of a labeled block is what a branch to its end carries, too
  holds('the value of a labeled block', `(local.set $p (block $pick (result f64) (drop (br_if $pick ${READ('q')} ${ODD})) ${READ('p')})) ${USE}`, true)
  // set past a branch to the end of a labeled block inside a statement
  holds('set past a branch out of a block', `${Q} (drop (block $skip (result i32) (drop (br_if $skip (i32.const 0) ${ODD})) ${P} (i32.const 1))) ${USE}`, true)
  // set past a branch to a conditional's own label (the walk follows it, optimize/int-range.js, so the
  // loop has its copy): no present one, as past the block's
  holds('set past a branch to a conditional\'s label', `${Q} (if $skip (f64.lt (local.get $i) (f64.const 100)) (then (br_if $skip ${ODD}) ${P})) ${USE}`, true)
  // a conditional with another arm keeps both; a test of two locals is of neither
  holds('a test with another arm', `${P} (if (i64.eq ${BITS('p')} (i64.const ${UNDEF})) (then (call $__fail)) (else ${ADD('(f64.const 100)')})) ${ADD(FIELD('p'))}`, true)
  holds('a test of two locals', `${P} (local.set $q ${READ('q')}) (if (i32.or (i64.eq ${BITS('p')} (i64.const ${NULL})) (i64.eq ${BITS('q')} (i64.const ${UNDEF}))) (then (call $__fail))) ${ADD(FIELD('q'))}`, true)
})
