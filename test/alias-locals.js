// Locals written together are one local (src/optimize/alias-locals.js): every write of
// either is a write of both, of one value. Each function runs before the merge and after
// it over the same arguments; the count of its locals shows what merged.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'
import { mergeAliases } from '../src/optimize/alias-locals.js'
import { jzWat, agree, compile } from './util.js'
import { belowOpt, OPT_LEVEL } from './_matrix.js'
import { T } from '../src/ast.js'

const ARGS = [[0, 0], [1.5, 1], [1.5, 5], [-2, 3], [NaN, 2], [-0, 4], [7, 9]]
// `locals` and `body` of a function of (x f64, n i32) → f64, merged: the locals left and what changed
const merged = (locals, body, assume = null) => {
  const ast = parseWat(`(module (memory 1) (func $f (export "f") (param $x f64) (param $n i32) (result f64) ${locals} ${body}))`)
  const instantiate = () => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(structuredClone(ast)))).exports.f
  const before = instantiate(), fn = ast.find(n => Array.isArray(n) && n[0] === 'func')
  const changed = mergeAliases(fn, assume), after = instantiate()
  for (const [x, n] of ARGS) ok(Object.is(after(x, n), before(x, n)), `f(${x}, ${n}) as before the merge`)
  return { changed, fn, left: fn.filter(n => Array.isArray(n) && n[0] === 'local').map(n => n[1]), text: JSON.stringify(fn) }
}
// a loop of n rounds around `round`
const rounds = (round) => `(block $out (loop $l
  (br_if $out (i32.ge_s (local.get $k) (local.get $n)))
  ${round}
  (local.set $k (i32.add (local.get $k) (i32.const 1)))
  (br $l)))`
const AB = '(local $a f64) (local $b f64) (local $k i32)'
const SUM = '(f64.add (local.get $a) (f64.mul (local.get $b) (f64.const 3)))'

test('alias locals: one value written to two', () => {
  const r = merged(AB, rounds('(local.set $b (local.tee $a (f64.add (local.get $a) (local.get $x))))') + SUM)
  ok(r.changed, 'the two merge')
  is(r.left, ['$a', '$k'], 'the first declared stays')
  ok(!/local\.tee/.test(r.text), 'a value written to one local twice is written once')
})

test('alias locals: a copy, and the value again, in one run of statements', () => {
  const copy = merged(AB, rounds(`(local.set $a (f64.add (local.get $a) (local.get $x)))
    (local.set $k (i32.add (local.get $k) (i32.const 0)))
    (local.set $b (local.get $a))`) + SUM)
  is(copy.left, ['$a', '$k'], 'a copy after another write')
  const again = merged(AB, rounds(`(local.set $a (f64.add (local.get $a) (local.get $x)))
    (local.set $b (f64.add (local.get $b) (local.get $x)))`) + SUM)
  is(again.left, ['$a', '$k'], 'the same step of each')
  const teed = merged(AB + ' (local $c f64)', rounds(`(local.set $a (local.tee $c (f64.add (local.get $a) (local.get $x))))
    (local.set $b (local.get $c))`) + `(f64.add ${SUM} (local.get $c))`)
  is(teed.left, ['$a', '$k'], 'the read of a local the value went through')
})

test('alias locals: two rounds of the same steps in one run of statements', () => {
  // (a loop of two rounds copied out: a write that ends one writing of both begins no other)
  const step = (...names) => names.map(v => `(local.set $${v} (f64.add (local.get $${v}) (local.get $x)))`).join('\n    ')
  const twice = merged(AB, rounds(step('a', 'b', 'a', 'b')) + SUM)
  is(twice.left, ['$a', '$k'], 'the two merge')
  is((twice.text.match(/"local\.set","\$a"/g) || []).length, 2, 'both steps stay')
  is(merged(AB, rounds(step('a', 'b', 'b', 'a', 'a', 'b')) + SUM).left, ['$a', '$k'], 'in any order')
  const three = '(local $a f64) (local $b f64) (local $c f64) (local $k i32)'
  is(merged(three, rounds(step('a', 'b', 'c', 'a', 'b', 'c')) + `(f64.add ${SUM} (local.get $c))`).left, ['$a', '$k'], 'three of them')
  is(merged(AB, rounds(step('a', 'b', 'a')) + SUM).left.length, 3, 'a step of one alone keeps them apart')
})

// Random runs of writes, in a loop and under a test, each function before the merge and after it.
test('alias locals: random runs of writes', () => {
  let seed = 7
  const pick = (n) => (seed = (seed * 48271) % 2147483647) % n
  const names = ['a', 'b', 'c'], get = (v) => `(local.get $${v})`
  const values = [() => get(names[pick(3)]), () => get('x'), () => '(f64.const 2)', () => `(f64.add ${get(names[pick(3)])} ${get('x')})`,
    () => `(f64.add ${get(names[pick(3)])} (f64.const 1))`, () => `(local.tee $${names[pick(3)]} (f64.add ${get(names[pick(3)])} (f64.const 1)))`]
  // (steps that come in rounds, one name after another, or any writes at all)
  const inRounds = () => {
    const step = pick(2) ? '(f64.const 1)' : get('x'), used = names.slice(0, 2 + pick(2)), out = []
    for (let i = 0, n = used.length * (1 + pick(3)) + (pick(3) ? 0 : 1); i < n; i++) out.push(`(local.set $${used[i % used.length]} (f64.add ${get(used[i % used.length])} ${step}))`)
    return out
  }
  const anyWrites = () => { const out = []; for (let i = pick(6); i >= 0; i--) out.push(`(local.set $${names[pick(3)]} ${values[pick(6)]()})`); return out }
  const list = () => (pick(4) ? inRounds() : anyWrites()).join(' ')
  let changed = 0
  for (let k = 0; k < 400; k++) {
    const arms = pick(3) ? '' : `(if (i32.and (local.get $k) (i32.const 1)) (then ${list()}) (else ${list()}))`
    const all = '(f64.add (f64.mul (local.get $a) (f64.const 7)) (f64.add (f64.mul (local.get $b) (f64.const 3)) (local.get $c)))'
    if (merged('(local $a f64) (local $b f64) (local $c f64) (local $k i32)', rounds(list() + arms) + all).changed) changed++
  }
  ok(changed > 100, `${changed} of 400 merged`)
})

test('alias locals: pairs that hold by other pairs, and fall with them', () => {
  // (the copies a loop's copy takes where it starts and hands back where it ends)
  const round = `(local.set $a2 (local.get $a)) (local.set $b2 (local.get $b))
    (local.set $a2 (f64.mul (local.get $a2) (f64.const 0.5))) (local.set $b2 (f64.mul (local.get $b2) (f64.const 0.5)))
    (local.set $a (f64.add (local.get $a2) (local.get $x))) (local.set $b (f64.add (local.get $b2) (local.get $x)))`
  const four = '(local $a f64) (local $b f64) (local $a2 f64) (local $b2 f64) (local $k i32)'
  const held = merged(four, rounds(round) + SUM)
  is(held.left, ['$a', '$a2', '$k'], 'each pair merges')
  const fell = merged(four, rounds(round + '(if (f64.gt (local.get $a) (f64.const 4)) (then (local.set $b (f64.const 1))))') + SUM)
  ok(!fell.changed, 'a write of one alone keeps both pairs apart')
  is(fell.left.length, 5)
})

test('alias locals: what is no write of both', () => {
  const apart = (round, why, locals = AB) => { const r = merged(locals, rounds(round) + SUM); ok(!r.changed, why); is(r.left.length, locals.split('(local ').length - 1) }
  apart(`(local.set $a (f64.add (local.get $a) (local.get $x)))
    (local.set $x (f64.add (local.get $x) (local.get $b)))
    (local.set $b (f64.add (local.get $b) (local.get $x)))`, 'the second is read between the two writes')
  apart(`(local.set $a (f64.add (local.get $c) (f64.const 1)))
    (local.set $c (f64.add (local.get $c) (local.get $x)))
    (local.set $b (f64.add (local.get $c) (f64.const 1)))`, 'the value again reads what was written since', AB + ' (local $c f64)')
  apart(`(local.set $a (f64.add (local.get $a) (f64.const 1)))
    (local.set $b (f64.add (local.get $b) (f64.const 2)))`, 'two steps')
  apart(`(local.set $a (f64.add (local.get $a) (local.get $x)))
    (local.set $b (f64.div (local.get $x) (f64.load (i32.const 0))))`, 'a value that reads memory')
  apart(`(local.set $a (f64.add (local.get $a) (f64.const 1)))
    (local.set $x (local.get $a))`, 'a parameter')
  const kinds = merged('(local $a f64) (local $b i32) (local $k i32)', rounds(`(local.set $a (f64.add (local.get $a) (f64.const 1)))
    (local.set $b (i32.trunc_sat_f64_s (f64.add (local.get $a) (f64.const 0))))`) + '(f64.add (local.get $a) (f64.convert_i32_s (local.get $b)))')
  ok(!kinds.changed, 'two types')
  // (and two the program happens to step alike are one)
  const counts = merged('(local $a f64) (local $b i32) (local $k i32)', rounds(`(local.set $a (f64.add (local.get $a) (local.get $x)))
    (local.set $b (i32.add (local.get $b) (i32.const 1)))`) + '(f64.add (local.get $a) (f64.convert_i32_s (local.get $b)))')
  is(counts.left, ['$a', '$b'], 'a count of the rounds beside their counter')
})

test('alias locals: a test of both is a test of one, and a fact follows its local', () => {
  const site = {}, assume = new Map([[site, new Map([['$b', { lo: 0, hi: 9, int: true, nz: false, nan: false }]])]])
  const r = merged(AB, rounds(`(br_if $out (i32.and (f64.gt (local.get $a) (f64.const 6)) (f64.gt (local.get $b) (f64.const 6))))
    (local.set $a (f64.add (local.get $a) (f64.const 1))) (local.set $b (f64.add (local.get $b) (f64.const 1)))`) + SUM, assume)
  is(r.left, ['$a', '$k'])
  is((r.text.match(/"f64\.gt"/g) || []).length, 1, 'one test')
  is([...assume.get(site).keys()], ['$a'], 'the fact is the kept local\'s')
})

// A local that may hold a missing value keeps its number beside it (compile/num-shadow.js): in the
// copy of a loop, which reads no missing value, the two are one register.
test('alias locals: a local and the number kept beside it are one in a loop\'s copy', () => {
  const src = `export const f = (n, b) => {
  const keys = []
  let seed = 12345
  for (let k = 0; k < n; k++) { seed = (seed * 48271) % 2147483647; keys.push(seed % 1000) }
  const stack = []
  for (let k = 0; k < 256; k++) stack.push(0)
  let top = 0
  stack[top] = b
  top++
  stack[top] = n - 1
  top++
  while (top > 0) {
    top--
    const hi = stack[top]
    top--
    const lo = stack[top]
    if (lo >= hi) continue
    let i = lo
    let j = hi
    const pivot = keys[Math.floor((lo + hi) / 2)]
    while (i <= j) {
      while (keys[i] < pivot) i++
      while (keys[j] > pivot) j--
      if (i <= j) {
        const tk = keys[i]
        keys[i] = keys[j]
        keys[j] = tk
        i++
        j--
      }
    }
    if (lo < j) { stack[top] = lo; top++; stack[top] = j; top++ }
    if (i < hi) { stack[top] = i; top++; stack[top] = hi; top++ }
  }
  let s = 0
  for (let k = 0; k < n; k++) s = (s * 31 + keys[k]) % 1000000007
  return s
}`
  if (!belowOpt(2)) {
    const wat = compile(src, { wat: true, optimize: { level: OPT_LEVEL, watr: false } })
    const own = [...wat.matchAll(/\(local (\$[^\s)]*\.f\d+[^\s)]*) (?:i32|i64|f64)\)/g)].map(m => m[1])
    ok(own.length > 0, 'the loops have copies')
    is(own.filter(name => name.includes(T + 'num')), [], 'no number beside a local in a copy')
  }
  const built = jzWat(src)
  for (const n of [0, 1, 2, 9, 100, 1000]) for (const b of [0, 1, 5, -0, NaN, 2 ** 30, 'x', undefined]) agree(built, 'f', [n, b])
})
