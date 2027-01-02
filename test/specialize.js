// A loop is compiled twice (src/optimize/specialize.js): a copy for reads that hit
// and integers that are integers, where the values are carried in integer registers,
// and the loop as written for everything else. A read that misses leaves the copy
// for the loop as written, which goes on from the first statement of the stretch
// the read is in: what the round stored before is not stored again. Every value
// is a differential against the host, over arguments that stay in the arrays and
// arguments that leave them; the WAT shows the copy.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { agree, compile, isSum, oracle, run, jzWat, unpooled } from './util.js'
import { belowOpt, onWasi } from './_matrix.js'
import { runEntered } from './_loop-ops.js'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'
import { specializeLoops } from '../src/optimize/specialize.js'
import { narrowInts } from '../src/optimize/int-narrow.js'
import { T } from '../src/ast.js'

const count = (text, op) => (text.match(new RegExp(`\\(${op.replace('.', '\\.')}[\\s)]`, 'g')) || []).length
const copies = (text) => (text.match(/\(loop \$[^\s)]*\.f\d+[\s)]/g) || []).length
// A loop carried in integer registers by either mechanism: the optimizer's copy
// (`.f0`), or the plan's integral copy (plan/integral-loops.js), whose own
// continue test reads a counter copy (`i·int3`) — the speed tier versions the
// loops there first, so the optimizer's copy has nothing left to narrow and drops.
const integerCopies = (text) => {
  let n = 0
  const walk = (x) => {
    if (!Array.isArray(x)) return
    if (x[0] === 'loop' && typeof x[1] === 'string') {
      const test = x.find(c => Array.isArray(c) && c[0] === 'br_if' && c[1] === x[1])
      if (/\.f\d+$/.test(x[1]) || (test && new RegExp(`\\$[^"]*${T}int\\d+`).test(JSON.stringify(test)))) n++
    }
    x.forEach(walk)
  }
  walk(parseWat(text))
  return n
}
const shapes = (built, check) => { if (!belowOpt(2)) check(built.wat) }
const SIZES = [0, 1, 2, 3, 5, 7, 16, 100]
const ANY = [...SIZES, -1, -3, 0.5, 2.75, NaN, -0, 1e9]

test('specialize: impossible byte extents do not hide reachable nested loops', () => {
  for (const ctor of ['Int32Array', 'Float32Array', 'Float64Array']) {
    const src = `export function f(n, view) {
      const storage = new ${ctor}(n + 2)
      const a = view ? storage.subarray(1, n + 1) : new ${ctor}(n); a[0] = 3
      let s = 0
      for (let r = 0; r < 3; r++) {
        let j = 0
        for (let i = 0; i < n; i++) { s += a[j]; j = (j + 1) & 2147483647 }
      }
      return s
    }`
    const built = jzWat(src)
    shapes(built, w => ok(integerCopies(w) > 0, `${ctor}: reachable loops retain integer copies`))
    const actual = run(src), expected = oracle(src)
    for (const n of [0, 1, 8, 8, 3.5, NaN, 2, 8, -0]) for (const view of [false, true])
      ok(Object.is(actual.f(n, view), expected.f(n, view)), `${ctor}, view=${view}, length=${n}`)
  }
})

test('specialize: nested copies restore all live values on outward branches', () => {
  // (each copy is earned: the outer one's by the counter and its bound, which enters as any number, the inner one's by its read)
  const condition = `(f64.gt (local.tee $p (f64.convert_i32_s
    (i32.rem_s (i32.trunc_sat_f64_s (f64.add (local.get $p) (f64.const 3)))
      (i32.const 7)))) (local.get $x))`
  const read = `(if (result f64) (i32.lt_u (i32.trunc_sat_f64_s (local.get $i)) (i32.const 4))
    (then (f64.load (i32.shl (i32.trunc_sat_f64_s (local.get $i)) (i32.const 3)))) (else (f64.const nan:0x7FF8000200000000)))`
  for (const jump of [`(br_if $out ${condition})`, `(if ${condition} (then (br $out)))`]) {
    const ast = parseWat(`(module
      (memory 1) (data (i32.const 0) "\\00\\00\\00\\00\\00\\00\\f0\\3f\\00\\00\\00\\00\\00\\00\\00\\40")
      (func $f (export "f") (param $x f64) (param $n f64) (result f64)
        (local $k i32) (local $i f64) (local $s f64) (local $p f64)
        (local.set $s (local.get $x))
        (local.set $p (f64.const 7))
        (block $out (block $end (loop $outer
          (br_if $end (i32.ge_s (local.get $k) (i32.const 3)))
          (local.set $i (f64.const 0))
          (block $stop (loop $inner
            (br_if $stop (i32.eqz (f64.lt (local.get $i) (local.get $n))))
            (br_if $out (f64.lt (local.get $x) (f64.const 0)))
            ${jump}
            (local.set $s (f64.add (local.get $s) (f64.add (local.get $p) ${read})))
            (local.set $i (f64.add (local.get $i) (f64.const 1)))
            (br $inner)))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br $outer))))
        (f64.add (f64.mul (local.get $s) (f64.const 10)) (local.get $p))))`)
    const instantiate = () => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ast))).exports.f
    const before = instantiate(), fn = ast.find(n => n[0] === 'func')
    const assumptions = specializeLoops(fn)
    ok(/\.f\d+\.f\d+/.test(JSON.stringify(fn)), 'the regression exercises a copy inside another copy')
    const copied = instantiate()
    narrowInts(fn, assumptions)
    const narrowed = instantiate()
    for (const [x, n] of [[0, 6], [0, 6], [4, 3], [20, 5], [0, 0], [0, -1], [0, 6],
      [-1, 1], [0.5, 2.5], [-0, 1], [NaN, 3], [3, NaN], [Infinity, 1]]) {
      ok(Object.is(copied(x, n), before(x, n)), `copy: ${x}, ${n}`)
      ok(Object.is(narrowed(x, n), before(x, n)), `narrowed: ${x}, ${n}`)
    }
    is(narrowed(0, 6), 3, 'the first taken branch publishes its tee assignment')
  }
})

test('specialize: labelled break and continue keep nested copy state across calls', () => {
  for (const jump of ['break', 'continue']) {
    const source = `export function f(x,n) { let s=x,p=0
      out: for(let k=0;k<3;k++) { for(let i=0;i<n;i++) {
        p=(p+3)%7; if(p>x) ${jump} out; s+=p
      }} return s*10+p }`
    const actual = run(source), expected = oracle(source)
    for (const [x, n] of [[0, 6], [0, 6], [4, 3], [20, 5], [0, 0], [0, -1], [0, 6], [0.5, 2.5]])
      is(actual.f(x, n), expected.f(x, n), `${jump}, ${x}/${n}`)
  }
})

test('specialize: a counter that starts from a number', () => {
  const src = `export function f(n) {
  const a = new Int32Array(16)
  for (let e = n - 1; e >= 0; e--) { const base = e - e % 3, end = base + (e + 1) % 3; a[e & 15] += end }
  let s = 0
  for (let i = 0; i < 16; i++) s = s * 3 + a[i]
  return s
}`
  const built = jzWat(src)
  shapes(built, w => {
    // (the plan's copy, compile/plan/counted-loops.js wordStart: the counter a word from its start on, tested as
    // one, and nothing left for the optimizer's copy, which would carry it in 64 bits, to narrow)
    ok(/\(br_if \$\S+ \(i32\.lt_s \(local\.get \$[^\s)]*\) \(i32\.const 0\)\)/.test(w.replace(/\s+/g, ' ')) || copies(w) >= 1, 'the loop has a copy over an integer counter')
    // (unsigned where the counter is proven no less than zero: optimize/unsigned-div.js)
    ok(count(w, 'i64.rem_s') + count(w, 'i32.rem_s') + count(w, 'i64.rem_u') + count(w, 'i32.rem_u') >= 2, 'its remainders are the integers\'')
  })
  for (const n of [...SIZES, -1, 0.5, 2.75, NaN, -0, 1000.5]) agree(built, 'f', [n])
})

test('specialize: an index read from an array, until it leaves', () => {
  const src = `export function f(n, to) {
  const m = (n & 15) + 16
  const next = new Int32Array(m), v = new Int32Array(m)
  for (let i = 0; i < m; i++) { next[i] = i + 1; v[i] = i * i - 40 }
  next[m - 1] = -1
  next[7] = to
  let s = 0, steps = 0
  for (let o = 0; o !== -1 && steps < 50; o = next[o], steps++) s = s * 3 + v[o] + (o % 3)
  return s
}`
  const built = jzWat(src)
  shapes(built, w => ok(copies(w) >= 1, 'the loop has a copy'))
  for (const n of [0, 5, 15]) for (const to of [8, 0, 3, -1, -2, 16, 31, 32, 1000, 2147483647, -2147483648]) agree(built, 'f', [n, to])
})

test('specialize: what the copy counted goes on where a read leaves', () => {
  const src = `export function f(n, bad) {
  const m = (n & 15) + 16
  const idx = new Int32Array(m), v = new Float64Array(m), w = new Int32Array(m)
  for (let i = 0; i < m; i++) { idx[i] = (i * 7) % m; v[i] = i / 8; w[i] = i * 3 }
  idx[bad & 31] = m + (bad >> 5)
  let s = 0, k = 0, last = -1, seen = 0
  for (let i = 0; i < m; i++) {
    const j = idx[i], x = v[j], y = w[j]
    if (x === undefined) { seen++; continue }
    k += y % 5
    last = j
    s = s * 1.25 + x + y
  }
  return s + k * 1000 + last * 1e6 + seen * 1e9
}`
  const built = jzWat(src)
  for (const n of [0, 3, 15]) for (const bad of [0, 1, 9, 31, 40, 100, 1000]) agree(built, 'f', [n, bad])
})

test('specialize: reads after a store in their iteration', () => {
  const src = `export function f(n) {
  const m = (n & 15) + 16
  const flags = new Uint8Array(m), members = new Int32Array(m), orig = new Int32Array(m), out = new Float32Array(m * 4)
  for (let i = 0; i < m; i++) { members[i] = (i * 7 + n) % m; orig[i] = (i * 5) % m; flags[i] = i & 3 }
  let s = 0
  for (let i = 0; i < m; i++) {
    const f = members[i] / 3 | 0
    let k = 0
    for (let j = 0; j < m; j++) if (flags[j] & 1) members[k++] = j
    const corner = members[i]
    const dst = (orig[f] * 3 + corner % 3) * 4
    out[dst] = k
    s += dst + flags[f] + out[dst + 1]
  }
  return s
}`
  const built = jzWat(src)
  for (const n of SIZES) agree(built, 'f', [n])
})

test('specialize: an index taken before its source moved on', () => {
  const src = `export function f(n, step) {
  const m = (n & 15) + 16
  const v = new Int32Array(m), out = new Int32Array(m)
  for (let i = 0; i < m; i++) v[i] = i * 3 - 7
  let x = n & 7, s = 0
  for (let k = 0; k < m; k++) {
    out[k] = k
    const t = x
    x = x * step + 1
    if (x > m + 9) x = x % 5
    const a = v[t], b = v[x]
    s = (s * 3 + (a === undefined ? 1000 : a) + (b === undefined ? 5000 : b)) | 0
  }
  return s + out[m - 1]
}`
  const built = jzWat(src)
  for (const n of [0, 3, 9]) for (const step of [1, 2, 5, 7]) agree(built, 'f', [n, step])
})

test('specialize: a read an earlier test keeps from an index it does not take', () => {
  const src = `export function f(n) {
  const m = (n & 15) + 16
  const next = new Int32Array(m), v = new Int32Array(m)
  for (let i = 0; i < m; i++) { next[i] = i % 4 === 3 ? -1 : (i + n) % m; v[i] = i * 3 }
  let s = 0
  for (let i = 0; i < m; i++) {
    const o = next[i]
    v[i] = s & 1023
    if (o < 0) continue
    s += v[o] + o % 3
  }
  return s
}`
  const built = jzWat(src)
  for (const n of SIZES) agree(built, 'f', [n])
})

test('specialize: loops in a loop that stores, each with a copy of its own', () => {
  const src = `export function f(n) {
  const m = (n & 15) + 16
  const tv = new Int32Array(m * 3), done = new Uint8Array(m * 3), nb = new Int32Array(m * 3), stack = new Int32Array(m + 1), group = new Int32Array(m)
  for (let i = 0; i < m * 3; i++) { tv[i] = (i * 5 + n) % m; nb[i] = i % 7 === 0 ? -1 : (i * 11 + 3) % m }
  let s = 0
  for (let seed = 0; seed < m * 3; seed++) {
    if (done[seed]) continue
    const rep = tv[seed]
    let size = 0, sp = 0
    stack[sp++] = seed / 3 | 0
    while (sp) {
      const f = stack[--sp], base = f * 3
      const c = tv[base] === rep ? 0 : tv[base + 1] === rep ? 1 : 2
      const corner = base + c
      if (done[corner]) continue
      done[corner] = 1
      if (size < m) group[size++] = corner
      const left = nb[corner], right = nb[base + (c + 2) % 3]
      if (right >= 0 && sp < m) stack[sp++] = right
      if (left >= 0 && sp < m) stack[sp++] = left
    }
    for (let i = 0; i < size; i++) { const corner = group[i]; s = (s * 31 + corner % 3 + tv[corner - corner % 3] + (corner / 3 | 0)) | 0 }
  }
  return s
}`
  const built = jzWat(src)
  shapes(built, w => ok(copies(w) >= 2, 'the loops have copies'))
  for (const n of SIZES) agree(built, 'f', [n])
})

test('specialize: a branch that leaves past the loop, and what is read after it', () => {
  const src = `export function f(n, stop) {
  const m = (n & 15) + 16
  const a = new Int32Array(m), b = new Int32Array(m)
  for (let i = 0; i < m; i++) { a[i] = (i * 7 + n) % (m + 2); b[i] = i * 2 - 5 }
  let s = 0, last = 0.5, hits = 0
  outer: for (let r = 0; r < 4; r++) {
    b[r] = s & 255
    for (let i = r; i < m; i++) {
      const j = a[i], x = b[j]
      if (x === undefined) { hits++; continue outer }
      if (j === stop) break outer
      last = j * 3 + 1
      s = s * 3 + x % 7
    }
    s += last
  }
  return s + last * 1e6 + hits * 1e9
}`
  const built = jzWat(src)
  for (const n of [0, 3, 14, 15]) for (const stop of [-1, 0, 5, 17]) agree(built, 'f', [n, stop])
})

test('specialize: a return inside the copy', () => {
  const src = `export function f(n, want) {
  const m = (n & 15) + 16
  const a = new Int32Array(m)
  for (let i = 0; i < m; i++) a[i] = (i * 7 + n) % m
  let at = n & 3, steps = 0
  while (steps < 40) {
    const v = a[at]
    if (v === want) return at * 100 + steps
    if (v === undefined) return -1 - steps
    at = v + (steps & 1) * m
    steps++
  }
  return -1000
}`
  const built = jzWat(src)
  for (const n of [0, 5, 15]) for (const want of [0, 3, 9, 100]) agree(built, 'f', [n, want])
})

test('specialize: floats that are no integers keep the loop as written', () => {
  const src = `export function f(n, start) {
  const m = (n & 15) + 16
  const v = new Float32Array(m)
  for (let i = 0; i < m; i++) v[i] = i / 4
  let s = 0
  for (let x = start; x < m; x += 1) s = s * 1.5 + v[x | 0] + x % 3
  return s
}`
  const built = jzWat(src)
  for (const n of [0, 7]) for (const start of ANY) agree(built, 'f', [n, start])
})

// The loop as written goes on in the middle of a round: a store the copy made
// is made once, a count it stepped is stepped once.
test('specialize: a read that leaves after the round has stored', () => {
  const src = `export function f(n, bad) {
  const m = 16, a = new Int32Array(m), b = new Float64Array(m), idx = new Int32Array(m)
  for (let i = 0; i < m; i++) { idx[i] = (i * 5) % m; b[i] = i / 4 }
  idx[bad & 15] = m + (bad >> 4)
  let s = 0, steps = 0
  for (let i = 0; i < n; i++) {
    const j = idx[i & 15]
    a[i & 15] = i
    steps++
    const x = b[j]
    a[(i + 1) & 15] += 1
    const y = a[j]
    const z = b[j + 1]
    s = s * 1.0001 + (x === undefined ? -1 : x) + (y === undefined ? -2 : y) + (z === undefined ? -3 : z)
  }
  return s + a[3] * 1000 + steps * 1e6
}`
  const built = jzWat(src)
  shapes(built, w => ok(copies(w) >= 1, 'the loop has a copy'))
  for (const n of [0, 1, 5, 16, 40]) for (const bad of [0, 3, 15, 16, 100, 255]) agree(built, 'f', [n, bad])
})

test('specialize: a count stepped inside the statement that reads', () => {
  const src = `export function f(n, deep) {
  const st = new Int32Array(8), v = new Float64Array(8)
  for (let i = 0; i < 8; i++) { st[i] = i * 3 - 4; v[i] = i + 0.5 }
  let sp = deep, s = 0, r = 0
  while (sp > 0 && r++ < n) {
    s = s * 3 + st[--sp] + (v[sp + 3] === undefined ? 1000 : v[sp + 3])
    if (s > 1e6) s %= 97
  }
  return s + sp * 1e7
}`
  const built = jzWat(src)
  for (const n of [0, 1, 4, 12]) for (const deep of [0, 1, 5, 8, 9, 12, -1]) agree(built, 'f', [n, deep])
})

test('specialize: reads under a test, after a store, in either arm', () => {
  const src = `export function f(n, bad) {
  const m = 16, a = new Int32Array(m), b = new Int32Array(m), c = new Float32Array(m)
  for (let i = 0; i < m; i++) { a[i] = (i * 11 + 3) % m; b[i] = i * i; c[i] = i / 2 }
  a[bad & 15] = m + 1 + (bad >> 4)
  let s = 0
  for (let i = 0; i < n; i++) {
    const j = a[i & 15]
    c[i & 15] = s
    if (i & 1) {
      b[(i + 3) & 15] = i
      const x = b[j]
      s += x === undefined ? 7 : x
    } else {
      const y = c[j]
      b[i & 15] += 2
      s += (y === undefined ? 9 : y) + b[j & 15]
    }
    s = s % 100003
  }
  return s + b[5] + c[6]
}`
  const built = jzWat(src)
  for (const n of [0, 2, 9, 33]) for (const bad of [0, 1, 6, 15, 16, 47]) agree(built, 'f', [n, bad])
})

// An index a test computes on its way: the local it sets is set where the
// read leaves as well.
test('specialize: an index set inside the test of its read', () => {
  const src = `export function f(n) {
  const a = new Float64Array(8)
  for (let i = 0; i < 8; i++) a[i] = i * 1.5
  let s = 0
  for (let i = 0; i < n; i++) { const k = a[(i * 7) % 11]; s += k === undefined ? 100 : k }
  return s
}`
  const built = jzWat(src)
  for (const n of [0, 1, 3, 8, 30]) agree(built, 'f', [n])
})

// A value tested for its kind before the runtime is asked: the copy keeps
// the arm a number takes, the loop as written has the other.
test('specialize: a key that stops being an index', () => {
  const src = `export function f(n, to) {
  const m = 16, next = new Int32Array(m), tv = new Int32Array(m), nb = new Int32Array(m)
  for (let i = 0; i < m; i++) { next[i] = i % 5 === 4 ? -1 : (i * 3 + 1) % m; tv[i] = (i * 7) % 5; nb[i] = -1 }
  next[6] = to
  let found = 0
  for (let e = 0; e < n; e++) {
    if (nb[e & 15] !== -1) continue
    const a = tv[e & 15], b = tv[(e + 1) & 15]
    let steps = 0
    for (let other = next[e & 15]; other !== -1 && steps < 20; other = next[other], steps++) {
      if (nb[other] !== -1) continue
      const obase = other - other % 3
      if (a === tv[obase + (other + 1) % 3] && b === tv[other]) {
        nb[e & 15] = obase / 3
        nb[other] = e
        found++
        break
      }
    }
  }
  let s = found
  for (let i = 0; i < m; i++) s = s * 3 + nb[i]
  return s
}`
  const built = jzWat(src)
  for (const n of [0, 4, 16, 30]) for (const to of [2, -1, 15, 16, 40, -7]) agree(built, 'f', [n, to])
})

// A read is a number where the emitter marked it one (a typed element): an
// array's slot holds any value, and a hole reads as undefined inside the array.
test('specialize: the slots of an array hold any value, a hole among them', () => {
  const src = `export function f(n) {
  const a = new Array(8), b = [1, 'x', null, undefined, 2.5, -0, NaN, 7]
  a.length = 9
  a[3] = 5
  a[8] = 'end'
  let holes = 0, strings = 0, s = 0
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i], z = a[i + 1]
    if (x === undefined) holes++
    if (typeof y === 'string') strings++
    if (z !== undefined && typeof z !== 'string') s += z
    if (y === null) s += 100
  }
  return holes * 10000 + strings * 1000 + s
}`
  const built = jzWat(src)
  for (const n of [0, 3, 8, 9, 12]) agree(built, 'f', [n])
  const holes = `let a = []
  export function f(count) {
    a = new Array(count)
    a.length = count + 1
    for (let i = 0; i <= count; i++) if (a[i] !== undefined) return -1 - i
    a[count] = 31
    let s = 0
    for (let i = 0; i <= count; i++) s = s * 3 + (a[i] === undefined ? 1 : a[i])
    return s
  }`
  const holed = jzWat(holes)
  for (const count of [0, 1, 4, 5, 16, 17]) agree(holed, 'f', [count])
})

// An array of Numbers whose cells may be holes (a store the summary cannot bound,
// a store past the end): its read tests the cell for a hole.
test('specialize: a sum over an array of mixed values leaves where a side is no Number', () => {
  // (the arm of a side that is no Number asks whether it is text: either answer calls the runtime)
  const src = `const make = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); a[n >> 1] = { v: 7 }; a[(n >> 1) + 1] = 'a text of some length'; return a }
    export let f = (n, from) => { const a = make(n); let s = ''; for (let k = 0; k < 3; k++) for (let i = from; i < n; i++) a[i] = a[i] + 1; for (let i = 0; i < n; i++) s += String(a[i]) + ';'; return s }`
  const built = jzWat(src, { optimize: 'speed' })
  for (const args of [[40, 0], [40, 21], [40, 22], [3, 0], [2, 0]]) agree(built, 'f', args)
  if (belowOpt(2) || onWasi()) return
  const loops = built.wat.split('(loop ').filter(l => /^\S*\.f\d/.test(l))
  const body = (l) => l.slice(0, l.lastIndexOf(`(br_if ${/^\S+/.exec(l)[0]}`))
  ok(loops.some(l => /f64\.add/.test(body(l)) && /f64\.store/.test(body(l)) && !/__is_str_key|__str_concat|__add_slow/.test(body(l))), 'the copy adds Numbers alone')
})

test('specialize: the cells of an array of Numbers that may hold holes', () => {
  const src = `const fill = (a, n) => { for (let k = 0; k < n; k++) a[k] = k % 4 === 3 ? NaN : k % 3 }
const same = (a) => { let c = 0; for (let i = 0; i < a.length; i++) if (a[i] === a[i + 1]) c++; return c }
export function f(n, gap) {
  const a = []
  fill(a, n)
  if (gap > 0) a.length = n + gap
  if (gap === -1) a[1] = null
  if (gap === -2) a[2] = undefined
  return same(a)
}`
  // (the speed tier inlines the hole test the copy reads)
  const loops = []
  const walk = (x) => { if (!Array.isArray(x)) return; if (x[0] === 'loop' && /\.f\d+$/.test(x[1])) loops.push(x); x.forEach(walk) }
  const fast = jzWat(src, { optimize: 'speed' })
  walk(parseWat(fast.wat))
  const self = (c) => Array.isArray(c) && c[0] === 'f64.ne' && (c[1]?.[0] === 'local.get' || c[1]?.[0] === 'local.tee') && c[2]?.[0] === 'local.get' && c[1][1] === c[2][1]
  const leaves = (x) => Array.isArray(x) && (x[0] === 'br_if' && self(x[2]) || x.some(leaves))
  const bare = loops.filter(l => !JSON.stringify(l).includes('0x7FF87FFFFFFFFFFF') && leaves(l))
  ok(bare.length >= 1, 'a copy reads its cells with no hole test, leaving where a cell holds a NaN')
  const host = oracle(src), speed = fast.exports, plain = run(src)
  for (const n of [0, 1, 2, 5, 12]) for (const gap of [0, 1, 3, -1, -2]) {
    is(speed.f(n, gap), host.f(n, gap), `speed f(${n}, ${gap})`)
    is(plain.f(n, gap), host.f(n, gap), `f(${n}, ${gap})`)
  }
})

// A cell handed to a local the copy reads as an integer (an index, a bound) leaves where it is
// no word: the local is an integer from the read on, and the loop inside it, entered once a
// round, tests nothing where it starts (a permutation's flips: `k = a[0]`, then `a[lo]` and
// `a[hi]` from `hi = k`).
test('specialize: a cell handed to a local read as an integer leaves where it is no word', () => {
  const src = `const fill = (a, n) => { for (let k = 0; k < n; k++) a[k] = (k * 7 + 3) % n }
const flips = (a) => {
  let c = 0, k
  while ((k = a[0]) !== 0) {
    let lo = 0, hi = k
    while (lo < hi) { const t = a[lo]; a[lo] = a[hi]; a[hi] = t; lo++; hi-- }
    c++
    if (c > 40) break
  }
  return c
}
export function f(n, odd) {
  const a = []
  fill(a, n)
  if (odd === 1) a[0] = -0
  if (odd === 2) a[0] = NaN
  if (odd === 3) a[0] = -1
  if (odd === 4) a[0] = 2.5
  const c = flips(a)
  let h = 0
  for (let i = 0; i < n; i++) h = (h * 31 + (a[i] === a[i] ? a[i] : 7)) % 1000003
  return c * 1000000 + h + (1 / a[0] === -Infinity ? 0.5 : 0)
}`
  // The same over slots of any kind (`new Array(n)` of a length no range bounds: an element may be
  // missing, and a store of one read carries that on), the read a statement of its own and its
  // Number taken by the next: `k = perm[0]`, then `(k + 1) >> 1` and `perm[k - i]`.
  const slots = `export function f(m, odd) {
  const n = +m
  const perm = new Array(n), perm1 = new Array(n), count = new Array(n)
  let maxFlips = 0, permCount = 0, checksum = 0
  for (let i = 0; i < n; i++) perm1[i] = i
  if (odd === 4) perm1[n - 1] = 2.5
  let r = n
  while (true) {
    while (r !== 1) { count[r - 1] = r; r-- }
    for (let i = 0; i < n; i++) perm[i] = perm1[i]
    let flips = 0, k = perm[0]
    while (k !== 0) {
      const k2 = (k + 1) >> 1
      for (let i = 0; i < k2; i++) { const t = perm[i]; perm[i] = perm[k - i]; perm[k - i] = t }
      flips++
      if (flips > 60) break
      k = perm[0]
    }
    if (flips > maxFlips) maxFlips = flips
    checksum += permCount % 2 === 0 ? flips : -flips
    while (true) {
      if (r === n) return checksum * 1000 + maxFlips
      const perm0 = perm1[0]
      let i = 0
      while (i < r) { const j = i + 1; perm1[i] = perm1[j]; i = j }
      perm1[r] = perm0
      count[r] = count[r] - 1
      if (count[r] > 0) break
      r++
    }
    permCount++
  }
}`
  for (const [what, program] of [['cells', src], ['slots', slots]]) {
    const fast = jzWat(program, { optimize: 'speed' })
    const host = oracle(program), speed = fast.exports, plain = run(program)
    for (const n of what === 'slots' ? [1, 2, 5, 7] : [1, 2, 5, 9, 16]) for (const odd of what === 'slots' ? [0, 4] : [0, 1, 2, 3, 4]) {
      is(speed.f(n, odd), host.f(n, odd), `${what}: speed f(${n}, ${odd})`)
      is(plain.f(n, odd), host.f(n, odd), `${what}: f(${n}, ${odd})`)
    }
    const loops = []
    const walk = (x) => { if (!Array.isArray(x)) return; if (x[0] === 'loop' && /\.f\d+$/.test(x[1])) loops.push(x); x.forEach(walk) }
    walk(parseWat(fast.wat))
    const text = loops.map(l => JSON.stringify(l))
    ok(text.some(t => t.includes('["f64.convert_i32_s",["i32.trunc_sat_f64_s"')), `${what}: a copy reads the element back through a word`)
    // (a copy's test of an integer it assumes leaves by its `s` label, which an inlined function's
    // prefix stands ahead of. Over slots two loops inside the copy still start with one: the
    // counters' on `r`, the flips' on `k`)
    const starts = new Set(text.flatMap(t => [...t.matchAll(/\["br_if","(\$\w*__sp\.f\d+s)"/g)].map(m => m[1])))
    ok(starts.size <= (what === 'cells' ? 0 : 2), `${what}: loops inside it that test an integer where they start: ${[...starts]}`)
    // Lanes ahead of a loop weigh nothing where its copy is: the same loops are copied without them.
    const copies = (optimize) => [...compile(program, { wat: true, optimize }).matchAll(/\(loop (\$\S+\.f\d+)\s/g)].filter(m => !/simd|round/.test(m[1])).length
    is(copies({ level: 'speed' }), copies({ level: 'speed', noSimd: true }), `${what}: the loops copied, with lanes and without`)
  }
})

// A read handed to a local by the value of a block or of a conditional's arm, not by the write
// itself: a checked read whose key is computed first (`hi = stack[top]`, the stack holding what
// it read back off itself), and either read of `k = c ? a[i] : b[i]`.
test('specialize: a read handed to a local through a block or an arm leaves where it is no word', () => {
  const stack = `export function f(n, odd) {
  const keys = [], st = []
  for (let i = 0; i < n; i++) keys.push((i * 7919) % 1000)
  for (let k = 0; k < 256; k++) st.push(0)
  let top = 0, s = 0
  st[top] = odd === 1 ? -0 : odd === 2 ? 0.5 : odd === 3 ? NaN : odd === 4 ? -2 : 0; top++
  st[top] = n - 1; top++
  while (top > 0) {
    top--
    const hi = st[top]
    top--
    const lo = st[top]
    if (!(lo < hi) || top > 200) continue
    const mid = Math.floor((lo + hi) / 2)
    s += (keys[mid] ?? 1) + (keys[lo] ?? 3) - (keys[hi] ?? 5) + (1 / lo === -Infinity ? 0.25 : 0)
    st[top] = lo; top++
    st[top] = mid; top++
    st[top] = mid + 1; top++
    st[top] = hi; top++
  }
  return s
}`
  const arms = `export function f(n, odd) {
  const a = [], b = []
  for (let i = 0; i < n; i++) { a.push((i * 31) % (n || 1)); b.push((i * 17 + 3) % (n || 1)) }
  if (odd === 1) a[1] = -0
  if (odd === 2) a[1] = 0.5
  if (odd === 3) b[0] = NaN
  if (odd === 4) b[0] = -2
  let s = 0
  for (let i = 0; i < n; i++) {
    const k = i & 1 ? a[i] : b[i]
    s += (a[k] ?? 7) * 3 + (b[k] ?? 5) + (1 / k === -Infinity ? 0.25 : 0)
  }
  return s
}`
  for (const [what, program] of [['stack', stack], ['arms', arms]]) {
    // (the elements as doubles: an array that keeps its whole Numbers as words hands a word over, test/word-elements.js)
    const fast = jzWat(program, { optimize: { level: 'speed', wordElements: false } })
    const host = oracle(program), speed = fast.exports, words = run(program, { optimize: 'speed' }), plain = run(program)
    for (const n of [0, 1, 2, 3, 5, 7, 7.5, 16, 100, -3, NaN]) for (const odd of [0, 1, 2, 3, 4]) {
      is(speed.f(n, odd), host.f(n, odd), `${what}: speed f(${n}, ${odd})`)
      is(words.f(n, odd), host.f(n, odd), `${what}: speed, words, f(${n}, ${odd})`)
      is(plain.f(n, odd), host.f(n, odd), `${what}: f(${n}, ${odd})`)
    }
    const loops = []
    const walk = (x) => { if (!Array.isArray(x)) return; if (x[0] === 'loop' && /\.f\d+$/.test(x[1])) loops.push(x); x.forEach(walk) }
    walk(parseWat(fast.wat))
    const back = (JSON.stringify(loops).match(/\["f64\.convert_i32_s",\["i32\.trunc_sat_f64_s"/g) || []).length
    ok(back >= 2, `${what}: a copy reads both elements back through a word (${back})`)
  }
})

// A loop the emitter versioned on its extents keeps its checked twin in the
// loop as written alone: the copy leaves where the extents fail.
test('specialize: extents that fail inside a copy', () => {
  const src = `export function f(n, len) {
  const a = new Float64Array(len), idx = new Int32Array(8), seen = new Int32Array(8), w = []
  for (let i = 0; i < len; i++) a[i] = i + 0.5
  for (let i = 0; i < 8; i++) { idx[i] = (i * 3) % 8; w.push(i * 0.25) }
  let s = 0
  for (let r = 0; r < n; r++) {
    const m = idx[r & 7] + r
    seen[r & 7] += 1
    let t = w[m % 8] + w[r % 5] * w[(r * 3) % 8] - w[(r + m) % 7]
    for (let j = 0; j < m; j++) t += a[j] === undefined ? 100 : a[j]
    const x = a[idx[r & 7] * 3], y = a[seen[(r + 1) & 7] + m]
    s = s * 1.01 + t + (x === undefined ? 7 : x) + (y === undefined ? 9 : y)
  }
  return s + seen[3] * 1e6
}`
  const built = jzWat(src)
  shapes(built, w => ok(copies(w) >= 1, 'the loop has a copy'))
  for (const n of [0, 1, 5, 9, 20]) for (const len of [0, 4, 12, 24, 64]) agree(built, 'f', [n, len])
})

// The twin is no gain of the copy's own: the arm the extents choose runs as fast
// in the loop as written.
test('specialize: a versioned loop alone buys no copy', () => {
  const src = `let fold = (re, n) => {
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1
    for (let i = 0; i < n; i += len) {
      for (let j = 0; j < half; j++) {
        const a = i + j, b = a + half
        const x = re[b]
        re[b] = re[a] - x
        re[a] = re[a] + x
      }
    }
  }
}
export function f(n) {
  const N = n | 0
  const re = new Float64Array(N)
  for (let i = 0; i < N; i++) re[i] = (i * 37) % 11 - 5.5
  fold(re, N)
  let h = 0
  for (let i = 0; i < N; i++) h = h * 3 + re[i]
  return h
}`
  const built = jzWat(src)
  shapes(built, w => ok(copies(w) === 0, 'the loops have their one form'))
  for (const n of [0, 1, 2, 3, 4, 8, 64, 100]) agree(built, 'f', [n])
})

// A copy is worth what it holds past the loop as written: integers the plan carries in integer
// registers there too are no gain of the copy's, and one that tests nothing is that loop over again.
test('specialize: integers the loop as written holds buy no copy', () => {
  const make = (bound) => parseWat(`(module
    (func $f (export "f") (param $x f64) (param $m i32) (param $n f64) (result f64)
      (local $i f64) (local $s f64) (local $p f64) (local $k i32)
      (local.set $p (f64.const 7))
      (block $end (loop $outer
        (br_if $end (i32.ge_s (local.get $k) (i32.const 3)))
        (local.set $i (f64.const 0))
        (block $stop (loop $inner
          (br_if $stop (i32.eqz (f64.lt (local.get $i) ${bound})))
          (local.set $p (f64.convert_i32_s (i32.rem_s (i32.trunc_sat_f64_s (f64.add (local.get $p) (f64.const 3))) (i32.const 7))))
          (local.set $s (f64.add (local.get $s) (f64.mul (local.get $x) (f64.convert_i32_s (i32.trunc_sat_f64_s (local.get $p))))))
          (local.set $i (f64.add (local.get $i) (f64.const 1)))
          (br $inner)))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br $outer)))
      (local.get $s)))`)
  const made = (bound) => {
    const ast = make(bound), fn = ast.find(n => n[0] === 'func'), at = (m) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports.f
    const before = at(ast), assumptions = specializeLoops(fn), copied = /\.f\d+/.test(JSON.stringify(fn))
    narrowInts(fn, assumptions)
    const after = at(ast)
    for (const [x, m] of [[1.5, 9], [-0.25, 0], [NaN, 3], [3, 20]]) ok(Object.is(after(x, m, m + 0.5), before(x, m, m + 0.5)), `${bound}: ${x}, ${m}`)
    return copied
  }
  is(made('(f64.convert_i32_s (local.get $m))'), false, 'each integer of the loop is one as written')
  is(made('(local.get $n)'), true, 'a bound of any kind is an integer in a copy alone')
})

// A word the loop carries (a generator's state, a hash, a checksum) is one from its
// first round on, whatever it entered as: the copy assumes a word of its sign, where
// an integer of any size would be none at the loop's head, and is kept for the path
// one round hands the next, whatever the count of its conversions.
// (each stays under 2^63 through the kernels' products: README, "Bitwise operands under 2^63")
const WORD_SEEDS = [0, 1, 7, -5, 2147483647, -2147483648, 2147483648, 4294967295, 4294967296, 0.5, -0.5, -0, NaN, Infinity, -Infinity, 2 ** 40 + 0.25, -(2 ** 40), 2 ** 33, 1234567.75]
const truncations = (text) => {
  let n = 0
  const inCopy = (x, copy) => {
    if (!Array.isArray(x)) return
    if (copy && /trunc_sat_f64/.test(x[0])) n++
    x.forEach(c => inCopy(c, copy || x[0] === 'loop' && /\.f\d+$/.test(x[1])))
  }
  inCopy(parseWat(text), false)
  return n
}
test('specialize: a word the loop carries from an entry of any kind', () => {
  const kernels = {
    // a sum under `| 0`: an adder's chain
    sum: 'let s = b; for (let i = 0; i < n; i++) { s = (s + (i ^ (i >>> 3))) | 0 } return s',
    // a Weyl sequence through a mixer, its draws tested as floats
    draws: 'let w = b, c = 0; for (let i = 0; i < n; i++) { w = (w + 0x9E3779B9) | 0; const h = Math.imul(w ^ w >>> 16, 0x21f0aaad), u = (h >>> 16) / 65536, v = (h & 0xffff) / 65536; if (u * u + v * v < 1) c++ } return c',
    // a generator feeding a float sum
    noise: 'let w = b, s = 0; for (let i = 0; i < n; i++) { w = (w * 1664525 + 1013904223) | 0; s += w / 2147483648 } return s',
    // two states handed round
    pair: 'let x = b, y = b + 1, s = 0; for (let i = 0; i < n; i++) { const t = (x + y) | 0; x = y; y = t; s += t & 7 } return s',
    // a state only bit operators write, stored as a number
    stored: 'const o = new Float64Array(16); let s = b; for (let i = 0; i < n; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; o[i & 15] = s } return o[7] + o[8]',
    // unsigned states
    fnv: 'let h = b; for (let i = 0; i < n; i++) { h = Math.imul(h ^ (i & 255), 16777619) >>> 0 } return h',
    djb: 'let h = b; for (let i = 0; i < n; i++) { h = (h * 33 + (i & 255)) >>> 0 } return h',
  }
  for (const [name, body] of Object.entries(kernels)) {
    const built = jzWat(`export function f(n, b) { ${body} }`)
    shapes(built, w => {
      ok(copies(w) >= 1, `${name}: the loop has its copy`)
      is(truncations(w), 0, `${name}: the copy converts no float to a word`)
    })
    for (const b of WORD_SEEDS) for (const n of [0, 1, 2, 500]) agree(built, 'f', [n, b])
  }
})

test('specialize: a state written as a word of either sign is no word', () => {
  const built = jzWat(`export function f(n, b) {
  let h = b, s = 0
  for (let i = 0; i < n; i++) { h = (i & 1) ? (h + 7) | 0 : (h * 3) >>> 0; s += h }
  return s
}`)
  for (const b of WORD_SEEDS) for (const n of [0, 1, 2, 500]) agree(built, 'f', [n, b])
})

// A counter the loop carries, steps and decides its rounds by (a partition's scans, a walk
// from an entry of any value to another) is a word from the head of each round on, where the
// copy tests it for a magnitude the round's steps keep a word: the copy steps it in an
// integer register, and a counter past the test goes on in the loop as written, as does any
// number that is no integer. A number the loop's test does not read (a stack pointer under a
// dispatch) takes no test: nothing waits on its step. (each counter tested: its offset into the
// range [-2^30, 2^30), the test of the range one unsigned comparison, optimize/range-tests.js)
// (the bound is a number of the module's where its level pools one: read where it stands)
const headTests = (text, end = 1073741824) => (unpooled(text).match(new RegExp(`\\((i32|i64)\\.(sub \\(local\\.get \\$[^\\s)]*\\) \\(\\1\\.const -${end}\\)|add \\(local\\.get \\$[^\\s)]*\\) \\(\\1\\.const ${end}\\))\\)`, 'g')) || []).length
test('specialize: a counter the loop decides its rounds by is a word from the head of each round', () => {
  const kernels = {
    // a scan from an entry of any value, across 2^30 where it starts below it
    walk: [`export function f(n, b) {
  const keys = []
  for (let k = 0; k < n; k++) keys.push((k * 7919) % 101)
  let i = b, s = 0
  while (keys[i - b] < 90) { s += i % 7; i++ }
  return s * 4096 + (i - b)
}`, [0, 1, 6, 20], [0, 7, -5, 2 ** 30 - 3, 2 ** 30, -(2 ** 30) - 3, 2 ** 31 - 2, 0.5, -0, NaN, Infinity]],
    // a partition's scans, from bounds read off an array of any values
    scan: [`export function f(n, b) {
  const keys = [], bounds = [0, n - 1]
  for (let k = 0; k < n; k++) keys.push((k * 7919) % 101)
  bounds[0] = b
  let s = 0
  for (let rep = 0; rep < 3; rep++) {
    let i = bounds[0], j = bounds[1]
    while (i <= j) {
      while (keys[i] < 50) i++
      while (keys[j] > 50) j--
      if (i <= j) { s += i * 3 + j; i++; j-- }
    }
  }
  return s
}`, [0, 9, 100], [0, 1, 7, -3, 0.5, -0, NaN, 2 ** 30, 2 ** 31, Infinity, 'x']],
  }
  for (const [name, [src, firsts, seconds]] of Object.entries(kernels)) {
    const built = jzWat(src)
    shapes(built, w => ok(headTests(w) >= 1, `${name}: a copy tests its counter at the head of each round`))
    for (const a of firsts) for (const b of seconds) agree(built, 'f', [a, b])
  }
  // a stack pointer stepped under a dispatch, entered as any number: the loop's test reads the count alone
  const stack = jzWat(`export function f(n, b) {
  const st = [5, 3, 8, 1, 9, 2, 7, 4]
  let sp = b, s = 0
  for (let k = 0; k < n; k++) {
    const op = k % 4
    if (op === 0) sp = sp + 1
    else if (op === 1) sp = sp - 2
    else if (op === 2) { const v = st[sp]; if (v !== undefined) s = s + v; else s = s - 1 }
    else sp = sp + 3
  }
  return s * 4096 + sp
}`)
  shapes(stack, w => is(headTests(w), 0, 'stack: the pointer takes no test at the head of each round'))
  for (const b of [0, 1, 7, -5, 2 ** 30, 2 ** 31, 0.5, -0, NaN, undefined]) for (const n of [0, 1, 2, 9, 100]) agree(stack, 'f', [n, b])
  // a round that calls a function of the program waits on the call: the walk's counter takes no test
  const calls = jzWat(`function fib(k) { return k < 2 ? k : fib(k - 1) + fib(k - 2) }
export function f(n, b) {
  const keys = []
  for (let k = 0; k < n; k++) keys.push((k * 7919) % 101)
  let i = b, s = 0
  while (keys[i - b] < 90) { s += fib(i & 3); i++ }
  return s * 4096 + (i - b)
}`)
  shapes(calls, w => is(headTests(w), 0, 'calls: the counter takes no test at the head of each round'))
  for (const n of [0, 6, 20]) for (const b of [0, 7, -5, 2 ** 30 - 3, 2 ** 30, 0.5, -0, NaN, Infinity]) agree(calls, 'f', [n, b])
})

// The operators `ops` in the copies (`.fN`), the loops they hold among them.
const inCopies = (text, ops) => {
  let n = 0
  const walk = (x, inside) => {
    if (!Array.isArray(x)) return
    const copy = inside || (x[0] === 'loop' && typeof x[1] === 'string' && /\.f\d+/.test(x[1]))
    if (copy && ops.includes(x[0])) n++
    for (const c of x) walk(c, copy)
  }
  walk(parseWat(text), false)
  return n
}
// A key's test for an index reads the key back through its truncation, `convert(w = trunc(k)) == k`
// (ir/numeric.js keyIndex): where the copy holds the key a word the test is answered, and the index
// is the word, with no choice between it and a miss.
test('specialize: a key the copy holds a word takes no test for an index', () => {
  const built = jzWat(`export function f(n, p, s) {
  const keys = []
  for (let k = 0; k < n; k++) keys.push((k * 7919) % 1000)
  const st = [0, 0, 0, 0]
  st[1] = s
  let i = st[1]
  while (keys[i] < p) i++
  return i * 1
}`)
  shapes(built, w => is(inCopies(w, ['select']), 0, 'the index is the counter'))
  for (const n of [0, 6, 50]) for (const p of [0, 500, 2000]) for (const s of [0, 3, -1, 0.5, -0, NaN, 2 ** 31, 'x', undefined]) agree(built, 'f', [n, p, s])
})

// A stack pointer under a dispatch decides no round, and each arm reads it as an index, itself or a
// constant away: indexed at more places than it is stepped, it is tested at the head of each round, and
// the copy holds it a word, each element's address with no conversion. (Read at one place and stepped
// at three, it takes no test: `stack`, above.)
test('specialize: a number the rounds index by is a word from the head of each round', () => {
  // (the pointer's steps in each spelling: stepped both ways it is no counter, whatever writes the step)
  for (const [inc, dec, add] of [['sp = sp + 1', 'sp = sp - 1', 's = s + st[sp]'], ['sp += 1', 'sp -= 1', 's += st[sp]'], ['sp++', 'sp--', 's += st[sp]']]) {
    const built = jzWat(`export function f(n, b) {
  const st = [0, 0, 0, 0, 0, 0, 0, 0]
  let sp = b, s = 0
  for (let k = 0; k < n; k++) {
    const op = (k + 4) % 5
    if (op === 0) { st[sp] = k; ${inc} }
    else if (op === 1) { st[sp] = st[sp - 1] + 1; ${inc} }
    else if (op === 2) { ${dec}; st[sp - 1] = st[sp - 1] + st[sp] }
    else if (op === 3) { const t = st[sp - 1]; st[sp - 1] = st[sp - 2]; st[sp - 2] = t }
    else { ${dec}; ${add} }
  }
  return s * 4096 + sp
}`)
    shapes(built, w => {
      ok(headTests(w) >= 1, `${inc}: the pointer is tested at the head of each round`)
      is(inCopies(w, ['i32.trunc_sat_f64_s', 'i64.trunc_sat_f64_s', 'i32.trunc_f64_s']), 0, `${inc}: and no arm truncates it`)
    })
    for (const b of [1, 2, 3, 0, 7, 9, -5, 0.5, -0, NaN, undefined]) for (const n of [0, 1, 2, 5, 9, 100]) agree(built, 'f', [n, b])
    // (past the test's range the round leaves at its head; the first arm reads, and a store that far
    // would ask a dense array of its length)
    for (const b of [2 ** 30, 2 ** 30 + 1, 2 ** 31, -(2 ** 30) - 1]) for (const n of [0, 1]) agree(built, 'f', [n, b])
  }
  // a machine each round of a loop around starts anew: the pointer, which nothing reads past the
  // dispatch, is that loop's own, and the loop around it has no copy for its test
  const nest = jzWat(`export function f(n, b) {
  const st = [0, 0, 0, 0, 0, 0, 0, 0], prog = [0, 1, 0, 2, 1, 3, 2, 4, 4]
  let s = 0
  for (let r = 0; r < n; r++) {
    let sp = b, pc = 0
    while (pc < prog.length) {
      const op = prog[pc]
      pc = pc + 1
      if (op === 0) { st[sp] = r; sp = sp + 1 }
      else if (op === 1) { st[sp] = st[sp - 1] + 1; sp = sp + 1 }
      else if (op === 2) { sp = sp - 1; st[sp - 1] = st[sp - 1] + st[sp] }
      else if (op === 3) { const t = st[sp - 1]; st[sp - 1] = st[sp - 2]; st[sp - 2] = t }
      else { sp = sp - 1; s = s + st[sp] }
    }
  }
  return s
}`)
  shapes(nest, w => {
    ok(headTests(w) >= 1, 'nest: the pointer is tested at the head of each round')
    is(inCopies(w, ['i32.trunc_sat_f64_s', 'i64.trunc_sat_f64_s', 'i32.trunc_f64_s']), 0, 'nest: and no arm truncates it')
    is((w.match(/\(loop \$[^\s)]*\.f\d/g) || []).length, 1, 'nest: one copy, the dispatch loop\'s')
  })
  for (const b of [0, 1, 2, 3, -5, 0.5, -0, NaN, undefined]) for (const n of [0, 1, 2, 9]) agree(nest, 'f', [n, b])
})

// A loop inside a copy steps a counter the copy reads after it (a partition's scans): the copy tests
// it at the head of that loop's rounds, and holds it a word across the loop, where it took a float
// from each scan and truncated it for the next read.
// A number taken to the next round by a whole multiple of itself: the product and its sum are the path the rounds
// wait on, half as long of an integer, so it is held one from the head of each round, tested below the magnitude its
// multiple keeps exact (2^47 under ten, 2^50 under two). Past it, or of a fraction, the loop as written goes on.
test('specialize: a number read digit by digit is an integer from the head of each round', () => {
  const STARTS = [0, 5, -3, 2 ** 30, 2 ** 47 - 1, 2 ** 47, -(2 ** 47), -(2 ** 47) - 1, 2 ** 53, 1e300, 0.5, -0, NaN, Infinity, undefined]
  const TEXTS = ['', '0', '7,', '12,34', '12,345,6789,0,10', ' 7;8', '140737488355327,14073748835532,140737488355328,3', '4503599627370495,4503599627370497,9',
    '9007199254740993,1,18446744073709551617,2', '9'.repeat(40) + ',5', '-12,30', '\uffff\uffff\uffff,1', '12,345\u0416,6']
  const digits = jzWat(`export function f(raw, b) {
  const text = '' + raw, len = text.length
  let n = b, sum = 0, fields = 0
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    if (c === 44) { sum = (sum + n) % 1000000007; fields++; n = 0 }
    else n = n * 10 + (c - 48)
  }
  return sum * 7 + fields + n
}`)
  shapes(digits, w => {
    is(headTests(w, 2 ** 47), 1, 'a copy tests the number at the head of each round')
    ok(inCopies(w, ['i64.mul', 'i32.mul']) >= 1, 'its product is an integer one')
    ok(!/\$ccsso/.test(w.slice(w.search(/\(loop \$[^\s)]*\.f\d+/)).split('\n').slice(0, 40).join('\n')), 'the copy asks no unit whether the text is packed')
  })
  for (const text of TEXTS) for (const b of STARTS) agree(digits, 'f', [text, b])
  // a power, a sum beside it, the multiple on either side
  const power = jzWat(`export function f(n, b) {
  let p = b, s = 0
  for (let i = 0; i < n; i++) { s = (s + p) % 1021; p = 3 * p - 1 }
  return s * 4096 + p
}`)
  shapes(power, w => is(headTests(w, 2 ** 49), 1, 'power: tested below the magnitude three times it is exact'))
  for (const n of [0, 1, 5, 29, 30, 31, 40, 700]) for (const b of STARTS) agree(power, 'f', [n, b])
  // a multiple with a fraction, or one the run alone knows, is a float's
  for (const [name, step] of [['half', 'n * 0.5 + c'], ['held', 'n * b + c']]) {
    const other = jzWat(`export function f(raw, b) {
  const text = '' + raw, len = text.length
  let n = 1, s = 0
  for (let i = 0; i < len; i++) { const c = text.charCodeAt(i); if (c === 44) { s += n; n = 1 } else n = ${step} }
  return s + n
}`)
    shapes(other, w => is(headTests(w), 0, `${name}: no test at the head of each round`))
    for (const text of TEXTS) for (const b of [0, 2, 10, 0.25, NaN]) agree(other, 'f', [text, b])
  }
})

test('specialize: a counter a loop inside the copy carries is a word across it', () => {
  const built = jzWat(`export function f(n, b) {
  const keys = [], bounds = [0, n - 1]
  for (let k = 0; k < n; k++) keys.push((k * 7919) % 101)
  bounds[0] = b
  let s = 0
  for (let rep = 0; rep < 3; rep++) {
    let i = bounds[0], j = bounds[1]
    while (i <= j) {
      while (keys[i] < 50) i++
      while (keys[j] > 50) j--
      if (i <= j) { s += i * 3 + j; i++; j-- }
    }
  }
  return s
}`)
  shapes(built, w => {
    ok(copies(w) >= 3, 'the partition and its scans each have a copy')
    is(inCopies(w, ['i32.trunc_sat_f64_s', 'i64.trunc_sat_f64_s', 'i32.trunc_f64_s']), 0, 'no copy truncates a float')
  })
  for (const n of [0, 9, 100]) for (const b of [0, 1, 7, -3, 0.5, -0, NaN, 2 ** 30 - 2, 2 ** 30, 2 ** 31, Infinity, 'x']) agree(built, 'f', [n, b])
})

// The rounds one call of `f` runs in the copies (`.fN`) and in the loops they copy, as written
// (test/_loop-ops.js runEntered).
const copyRounds = (text, args) => {
  const { runs } = runEntered(parseWat(text), [['f', args]], true)
  const by = new Map()
  for (const [loop, n] of runs[0].loops) if (typeof loop[1] === 'string') by.set(loop[1], (by.get(loop[1]) ?? 0) + n)
  let copy = 0, written = 0
  for (const label of new Set([...text.matchAll(/\(loop (\$[^\s)]+\.f\d+)[\s)]/g)].map(m => m[1]))) {
    copy += by.get(label) ?? 0
    written += by.get(label.replace(/\.f\d+$/, '')) ?? 0
  }
  return { copy, written }
}
// An integer is assumed of a local the loop computes with. One it reads only to hand on, the
// program array of an interpreter's loop handed to the runtime where its key is no number, took
// a test for an integer at the copy's entry that every array failed: the copy never ran.
test('specialize: a loop that hands an array to the runtime runs its copy', () => {
  const built = jzWat(`export function f(rounds, entry) {
  const prog = [1, 4, 0, 1, 7, 0, 2, 1, 9, 2]
  let s = 0
  for (let r = 0; r < rounds; r++) {
    let pc = entry
    while (pc < prog.length) {
      const op = prog[pc]
      pc = pc + 1
      if (op === 1) pc = prog[pc]
      s += op
    }
  }
  return s
}`)
  shapes(built, w => {
    if (onWasi()) return
    const { copy, written } = copyRounds(w, [3, 0])
    ok(copy > 0 && written === 0, `the copy runs every round: ${copy} in the copy, ${written} in the loop as written`)
  })
  for (const rounds of [0, 1, 3]) for (const entry of [0, 1, 3, 8, 9, 10, -1, -0, 0.5, NaN, undefined, 2 ** 31]) agree(built, 'f', [rounds, entry])
})

// A loop in the other arm of a conditional is a loop of its own, whatever the first arm holds:
// the checked twin of a loop versioned on its extents is the arm the emitter marks. Told apart
// by counting the arms' loops, the loop of the second arm of `if (c) for … else for …`, of
// `if (sg > 0) for … else if (sg < 0) for …` in a decoder's loop, ran as written.
test('specialize: a loop in either arm of a conditional has a copy of its own', () => {
  const walk = sign => `for (let o = 0; o !== -1 && steps < 50; o = next[o], steps++) s = (s * 3 ${sign} v[o] + (o % 3)) % 1000003`
  const kernel = (body, params) => `export function f(n, to, ${params}) {
  const m = (n & 15) + 16
  const next = new Int32Array(m), v = new Int32Array(m)
  for (let i = 0; i < m; i++) { next[i] = i + 1; v[i] = i * i - 40 }
  next[m - 1] = -1
  next[7] = to
  let s = 0, steps = 0
  ${body}
  return s
}`
  const kernels = {
    // the arms of a function's statement: a call runs one, `c` falsy the second
    arms: [kernel(`if (c) ${walk('-')}\n  else ${walk('+')}`, 'c'), [[1], [0]]],
    // the arms of a statement in a loop: a round runs one, the first round the second
    rounds: [kernel(`for (let r = 0; r < rounds; r++) {\n    steps = 0\n    if (r & 1) ${walk('-')}\n    else ${walk('+')}\n  }`, 'rounds'), [[1], [4]]],
  }
  for (const [name, [src, calls]] of Object.entries(kernels)) {
    const built = jzWat(src)
    shapes(built, w => {
      if (onWasi()) return
      for (const last of calls) {
        const { copy, written } = copyRounds(w, [5, 8, ...last])
        ok(copy > 0 && written === 0, `${name}, f(5, 8, ${last}): the arm's copy runs: ${copy} in the copies, ${written} in the loops as written`)
      }
    })
    for (const n of [0, 5, 15]) for (const to of [8, 0, 3, -1, -2, 31, 1000, 2 ** 31 - 1]) for (const last of [0, 1, 4, 0.5, NaN, undefined]) agree(built, 'f', [n, to, last])
  }
})

// An interpreter's loop: the opcode and the counter read off the program they walk, a
// jump's target the element at the counter, and a counter past the program reading
// undefined. Where the reads hit, each is an element of a dense array of integers, never
// -0, read through a key that may be missing (a target past the end): the copy holds both
// in integer registers. A store in one arm of the dispatch leaves the reads of the others
// in the copy, which leave at a miss as a read in the first arm does.
const wordIn = (text, name) => new RegExp(`\\(local \\$(?:[^\\s)]*_)?${name}${T}[^\\s)]*\\.f\\d+ i32\\)`).test(text)
test('specialize: a counter read off the program it walks is a word', () => {
  const walk = (dispatch) => `export function f(rounds, entry) {
  const prog = [1, 4, 0, 1, 7, 0, 2, 1, 9, 2]
  let s = 0
  for (let r = 0; r < rounds; r++) {
    let pc = entry
    while (pc < prog.length) {
      const op = prog[pc]
      pc = pc + 1
      ${dispatch}
    }
  }
  return s
}`
  const kernels = {
    // a jump, no store in the round
    jump: [walk('if (op === 1) pc = prog[pc]\n      s += op'), 'pc'],
    // the opcode, tested against each case
    opcode: [walk('if (op === 1) pc = prog[pc]\n      else if (op === 2) s += 3\n      else s += 1'), 'op'],
    // a store in the first arm, the jump in another
    stored: [`export function f(rounds, entry) {
  const prog = [0, 7, 1, 4, 0, 9, 2, 0, 3]
  const st = []
  for (let k = 0; k < 4; k++) st.push(0)
  let total = 0
  for (let r = 0; r < rounds; r++) {
    let pc = entry, sp = 0
    while (pc < prog.length) {
      const op = prog[pc]
      pc = pc + 1
      if (op === 0) { st[sp & 3] = prog[pc]; sp++; pc = pc + 1 }
      else if (op === 1) pc = prog[pc]
      else if (op === 2) { total += st[(sp - 1) & 3]; pc = pc + 1 }
      else pc = prog.length
    }
  }
  return total
}`, 'pc'],
  }
  for (const [name, [src, local]] of Object.entries(kernels)) {
    const built = jzWat(src)
    shapes(built, w => {
      ok(wordIn(w, local), `${name}: the copy holds ${local} in an integer register`)
      if (onWasi()) return
      const { copy, written } = copyRounds(w, [3, 0])
      ok(copy > 0 && written === 0, `${name}: the copy runs every round: ${copy} in the copy, ${written} in the loop as written`)
    })
    for (const rounds of [0, 1, 3]) for (const entry of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, -1, -0, 0.5, NaN, undefined, 2 ** 31]) agree(built, 'f', [rounds, entry])
  }
})

// A product of two integers past 2^53 is rounded to a double, so integer registers can't hold it in
// general. An engine holds it as a small integer and checks the multiply for overflow; the copy
// tests the product's magnitude where it computes it, and leaves past 2^51. An adaptive mean (ALAC's
// `mb`, decode-alac) is the shape: a factor read in, a mean carried round to round, and their
// product the mean steps by under a truncation.
test('specialize: a product of integers is tested where a double would round it', () => {
  const built = jzWat(`export function f(n, pb, m0) {
  const x = new Uint8Array(64)
  for (let k = 0; k < 64; k++) x[k] = (k * 37) % 251
  let mb = m0, s = 0
  for (let i = 0; i < n; i++) {
    const v = x[i & 63]
    s = s + (mb >>> 9) + v | 0
    mb = pb * v + mb - (pb * mb >> 9)
  }
  return s * 4096 + mb
}`)
  shapes(built, w => {
    ok(/\(f64\.abs\s+\(f64\.mul/.test(w), 'the copy tests the magnitude of the product')
    ok(/\(local \$[^\s)]*mb[^\s)]*\.f\d+ i64\)/.test(w), 'the copy holds the mean in an integer register')
  })
  // (factors whose products leave at the first round and after many, none past 2^63, where a bitwise
  // operand reads as -1: README's divergence)
  for (const n of [0, 1, 5, 64, 200]) for (const pb of [40, 0, -3, 2 ** 20, 0.5, NaN, Infinity])
    for (const m0 of [0, 4096, 2 ** 30, 2 ** 40, -(2 ** 33), 0.25]) agree(built, 'f', [n, pb, m0])
})

// A test costs a multiply, and pays only where the product it lets the copy hold as an integer is one
// the copy asks an integer of. An index's is not: past 2^53 a double is out of bounds as well, its
// truncation saturating, so the tap loop of a convolution reads `a[yy * W + xx]` as a double and
// tests nothing; the row's offset `y * W`, which the copy carries as an integer, is tested once a row.
// And a product of an operand the plan keeps a double (a plotted point's `iy * W`, W a global
// assumed an integer and read as a number) is put back as it was.
const STATE = { taps: [`let W = 0, H = 0
let a, b, kx, ky, kw
export let resize = (w, h, n) => {
  W = w; H = h; a = new Float64Array(w * h); b = new Float64Array(w * h)
  kx = new Int32Array(n); ky = new Int32Array(n); kw = new Float64Array(n)
  for (let i = 0; i < n; i++) { kx[i] = (i % 5) - 2; ky[i] = ((i / 5) | 0) - 2; kw[i] = 1 / n }
  for (let i = 0; i < w * h; i++) a[i] = (i * 7) % 13
}
export let frame = () => {
  let y = 0
  while (y < H) {
    let x = 0
    while (x < W) {
      let u = 0.0, k = 0
      while (k < kw.length) {
        let xx = x + kx[k], yy = y + ky[k]
        if (xx < 0) xx = xx + W; else if (xx >= W) xx = xx - W
        if (yy < 0) yy = yy + H; else if (yy >= H) yy = yy - H
        u = u + kw[k] * a[yy * W + xx]
        k++
      }
      b[y * W + x] = u
      x++
    }
    y++
  }
}
export let sum = () => { let s = 0; for (let i = 0; i < W * H; i++) s = s + b[i] * (i % 7); return s }`, [25, 9]],
  plot: [`let W = 0, H = 0, e = new Float32Array(16)
let hx = new Float64Array(64), hy = new Float64Array(64), hn = 0
export let resize = (w, h, n) => { W = w; H = h; e = new Float32Array(w * h); for (let i = 0; i < n; i++) push((i * 13) % w + 0.5, (i * 7) % h + 0.25) }
let push = (x, y) => { hx[hn & 63] = x; hy[hn & 63] = y; if (hn < 64) hn = hn + 1 }
let dep = (ix, iy) => {
  if (ix < 1 || ix >= W - 1 || iy < 1 || iy >= H - 1) return
  let c = iy * W + ix
  e[c] = e[c] + 1
  e[c - 1] = e[c - 1] + 0.5
  e[c + 1] = e[c + 1] + 0.5
  e[c - W] = e[c - W] + 0.5
  e[c + W] = e[c + W] + 0.5
}
let line = (x0, y0, x1, y1) => {
  let dx = x1 - x0, dy = y1 - y0
  let n = Math.max(Math.abs(dx), Math.abs(dy))
  if (n < 1) { dep(x0, y0); return }
  let ux = dx / n, uy = dy / n, fx = x0 + 0.0, fy = y0 + 0.0, s = 0
  while (s <= n) { dep(fx | 0, fy | 0); fx = fx + ux; fy = fy + uy; s++ }
}
export let frame = (sc) => {
  let px = 0, py = 0
  for (let j = 0; j < hn; j++) {
    let x = (hx[j] * sc) | 0, y = (hy[j] * sc) | 0
    if (j > 0) line(px, py, x, y)
    else dep(x, y)
    px = x; py = y
  }
}
export let sum = () => { let s = 0; for (let i = 0; i < W * H; i++) s = s + e[i] * (i % 7); return s }`, [1]] }
// (the loops no loop is inside of)
const innermost = (node, out = []) => {
  if (!Array.isArray(node)) return out
  const inner = n => Array.isArray(n) && (n[0] === 'loop' || n.some(inner))
  if (node[0] === 'loop' && !node.slice(1).some(inner)) out.push(node)
  else node.forEach(c => innermost(c, out))
  return out
}
const productTest = n => Array.isArray(n) && (n[0] === 'f64.abs' && n[1]?.[0] === 'f64.mul' || n.some(productTest))
test('specialize: a product is tested where the copy asks an integer of it, and nowhere else', () => {
  for (const [name, [src, args]] of Object.entries(STATE)) {
    const built = jzWat(src)
    shapes(built, w => {
      if (name === 'taps') ok(!innermost(parseWat(w)).some(productTest), 'taps: the loop over the taps tests no product')
      else ok(!/\(f64\.abs\s+\(f64\.mul/.test(w), 'plot: no product is tested')
    })
    for (const [w, h, n] of [[3, 2, 5], [17, 9, 25], [40, 31, 64], [1, 1, 3]]) {
      const got = built.fresh().exports, want = oracle(built.src)
      got.resize(w, h, n); want.resize(w, h, n)
      got.frame(...args); want.frame(...args)
      isSum(got.sum(), want.sum(), undefined, `${name}: ${w}×${h}, ${n}`)
    }
  }
})

test('specialize: no way into a copy stands between a call of two values and what takes them', () => {
  // The call leaves both results on the stack; the loop as written is entered after the statement that
  // takes the last of them (a set with no value of its own, or a drop where a pattern skips one).
  const uses = {
    both: 'const [r, size] = decode(s, at); q.v = q.v + r + w[at]; at = at + size',
    second: 'const [, size] = decode(s, at); q.v = q.v + w[at]; at = at + size',
    first: 'const [r] = decode(s, at); q.v = q.v + r + w[at]; at = at + 1',
  }
  for (const [name, use] of Object.entries(uses)) agree(`const decode = (s, at) => {
      const c = s[at], bad = (k) => at + k >= s.length || (s[at + k] & 192) !== 128
      if (c < 128) return [c, 1]
      if (c < 224) return bad(1) ? [-1, 1] : [((c & 31) << 6) | (s[at + 1] & 63), 2]
      if (bad(1) || bad(2) || (c === 224 && s[at + 1] < 160)) return [-1, 1]
      return [((c & 15) << 12) | ((s[at + 1] & 63) << 6) | (s[at + 2] & 63), 3]
    }
    const scan = (s, w, q, end) => { let at = 0; while (at < end) { ${use} } return q.v }
    const count = (s) => { let at = 0, n = 0; while (at < s.length) { at += decode(s, at)[1]; n++ } return n }
    const max = (s) => { let m = 0; for (let i = 0; i < s.length; i++) { const [r] = decode(s, i); if (r > m) m = r } return m }
    export const f = (n) => {
      const s = [], w = []
      for (let i = 0; i < 80; i++) { s.push(i % 3 === 0 ? 0xC3 : i % 3 === 1 ? 0x80 + i % 60 : 65); w.push(i * 3) }
      let h = count(s) + decode(s, 3)[0] + max(s)
      for (let k = 0; k < n; k++) h = h * 31 + scan(s, w, { v: k }, 57 - k) | 0
      return h
    }`, 'f', [5], undefined, name)
})

// A read's guard may go ahead of the copy (optimize/guards.js), and with it the way into the loop as written: what a test
// between the two says of the round (`m > 5`) holds there no more, and the loop as written asks it itself.
const HEADS = {
  'a part of the head': (t) => `while (${t} && q < 2) {`, 'a break': (t) => `while (q < 2) { if (!(${t})) break;`,
  'a continue': (t) => `while (q < 3) { if (!(${t})) { q++; continue }`, 'an arm': (t) => `while (q < 2) { if (${t})`,
}
for (const [name, head] of Object.entries(HEADS)) test(`specialize: a guard that goes ahead of a test, ${name}, leaves the test to the loop as written`, () => {
  for (const [t, at] of [['m > 5', 'm - 4'], ['m < 3', '1 - m'], ['m === 7', '9'], ['on', 'm - 4']]) for (const read of ['T[j] ?? -1', '(F[j + q] ?? -3) + (F[j + q + 1] ?? -4)'])
    agree(`const T = [5, 6, 7, 8], F = new Float64Array([1, 2, 3, 4, 5])
      export const f = (k) => { let r = 0; for (let m = 0; m < k + 9; m++) { const j = ${at}, on = m === 4 || m === 8; let q = 0; ${head(t)} r += ${read}; q++ } r = r * 3 + q } return r }`, 'f', [3], undefined, `${t}, ${read}`)
})
