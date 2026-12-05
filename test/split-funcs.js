// A large function's conditional arms become functions of their own (optimize/split-funcs.js):
// what V8 never runs it never compiles. The arms move with their locals by liveness and keep
// their exits; these pin the moves on hand-written modules, then the speed tier end to end.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import compileWat from 'watr/compile'
import { splitFuncs, loopPasses } from '../src/optimize/split-funcs.js'
import { onKernel, ownedLevels } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

const FORCE = { fnMin: 0, armMin: 1 }
/** The module of `wat` split with `opts`, instantiated, and the functions it made. */
const split = (wat, opts = FORCE) => {
  const mod = parseWat(wat)
  const made = splitFuncs(mod, opts)
  return { made, exports: new WebAssembly.Instance(new WebAssembly.Module(compileWat(mod))).exports, mod }
}
const plain = (wat) => new WebAssembly.Instance(new WebAssembly.Module(compileWat(parseWat(wat)))).exports

// a call of its own makes an arm movable: one more is proportionate
const G = '(func $g (param $v i32) (result i32) (i32.add (local.get $v) (i32.const 1)))'

test('split funcs: an arm takes the locals live at its entry and returns those live after it', () => {
  const wat = `(module ${G} (func $f (export "f") (param $n i32) (param $k i32) (result i32)
    (local $a i32) (local $b i32) (local $t i32)
    (local.set $a (i32.const 3))
    (if (i32.gt_s (local.get $n) (i32.const 0))
      (then
        (local.set $t (call $g (i32.mul (local.get $n) (local.get $a))))
        (local.set $b (i32.add (local.get $t) (local.get $k)))
        (if (i32.gt_s (local.get $k) (i32.const 5)) (then (local.set $a (call $g (i32.const 99))))))
      (else (local.set $b (call $g (i32.sub (local.get $k) (local.get $n))))))
    (i32.add (i32.mul (local.get $a) (i32.const 1000)) (local.get $b))))`
  const ref = plain(wat), { made, exports, mod } = split(wat)
  is(made, 3, 'the three arms moved')
  for (const [n, k] of [[0, 0], [2, 3], [2, 9], [-4, 7], [5, 5]]) is(exports.f(n, k), ref.f(n, k), `f(${n}, ${k})`)
  // $t is written before it is read on every path: the arm declares it, the function drops it
  const f = mod.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$f')
  ok(!f.some(n => Array.isArray(n) && n[0] === 'local' && n[1] === '$t'), 'a local only the arm used leaves the function')
})

test('split funcs: an arm with a value and an arm ending in a branch out keep both', () => {
  const wat = `(module ${G} (func $f (export "f") (param $n i32) (result i32)
    (local $x i32)
    (block $out (result i32)
      (local.set $x
        (if (result i32) (i32.lt_s (local.get $n) (i32.const 10))
          (then (call $g (i32.mul (local.get $n) (i32.const 7))))
          (else
            (local.set $x (call $g (local.get $n)))
            (br $out (i32.mul (local.get $x) (i32.const 2))))))
      (i32.add (local.get $x) (i32.const 1)))))`
  const ref = plain(wat), { made, exports } = split(wat)
  is(made, 2, 'both arms moved')
  for (const n of [0, 3, 9, 10, 25, -1]) is(exports.f(n), ref.f(n), `f(${n})`)
})

test('split funcs: an arm ending in return returns the call', () => {
  const wat = `(module ${G} (func $f (export "f") (param $n i32) (result i32)
    (local $acc i32)
    (if (i32.eqz (local.get $n)) (then (local.set $acc (call $g (i32.const 40))) (return (i32.add (local.get $acc) (i32.const 1)))))
    (i32.mul (local.get $n) (i32.const 3))))`
  const ref = plain(wat), { made, exports } = split(wat)
  is(made, 1, 'the arm moved')
  for (const n of [0, 1, 7]) is(exports.f(n), ref.f(n), `f(${n})`)
})

test('split funcs: a chain of else-if gives up its cases and keeps its tests', () => {
  const wat = `(module ${G} (func $f (export "f") (param $n i32) (result i32)
    (local $r i32)
    (if (i32.eq (local.get $n) (i32.const 0)) (then (local.set $r (call $g (i32.const 10))))
      (else (if (i32.eq (local.get $n) (i32.const 1)) (then (local.set $r (call $g (i32.const 20))))
        (else (if (i32.eq (local.get $n) (i32.const 2)) (then (local.set $r (call $g (i32.const 30))))
          (else (local.set $r (call $g (local.get $n)))))))))
    (local.get $r)))`
  const ref = plain(wat), { made, exports, mod } = split(wat)
  is(made, 4, 'one piece per case')
  for (const p of pieces(mod)) ok(!JSON.stringify(p).includes('"if"'), `${p[1]} holds a case, not the chain`)
  for (const n of [0, 1, 2, 3, 9]) is(exports.f(n), ref.f(n), `f(${n})`)
})

test('split funcs: an arm of arithmetic stays, as does one calling only the math runtime', () => {
  const wat = `(module
    (func $math.sin (param $x f64) (result f64) (local.get $x))
    (func $f (export "f") (param $n f64) (result f64)
      (if (result f64) (f64.gt (local.get $n) (f64.const 0))
        (then (f64.mul (local.get $n) (f64.const 3)))
        (else (call $math.sin (f64.sub (local.get $n) (f64.const 1)))))))`
  const { made, exports } = split(wat)
  is(made, 0, 'nothing moved')
  is(exports.f(2), 6)
})

test('split funcs: an arm calling only in its own fallback stays, one calling on every path moves', () => {
  // a test whose rare miss calls a slow path: the common path is arithmetic, and so is a dispatch
  // whose one case calls
  const wat = `(module ${G} (func $f (export "f") (param $n i32) (param $k i32) (result i32)
    (local $x i32)
    (if (i32.gt_s (local.get $n) (i32.const 0))
      (then
        (local.set $x (i32.mul (local.get $n) (i32.const 3)))
        (if (i32.gt_s (local.get $x) (i32.const 1000)) (then (local.set $x (call $g (local.get $x)))))
        (local.set $x (i32.add (local.get $x) (i32.const 7))))
      (else
        (local.set $x (call $g (local.get $n)))
        (local.set $x (i32.sub (local.get $x) (i32.const 2)))))
    (if (i32.gt_s (local.get $k) (i32.const 0))
      (then
        (block $c1 (block $c0 (br_table $c0 $c1 (local.get $k)))
          (local.set $x (call $g (local.get $x))))
        (local.set $x (i32.xor (local.get $x) (i32.const 11)))))
    (local.get $x)))`
  const ref = plain(wat), { made, exports, mod } = split(wat)
  const f = JSON.stringify(mod.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$f'))
  ok(f.includes('["i32.const","7"]'), 'the arm calling only in its fallback stays')
  ok(f.includes('["i32.const","11"]'), 'the arm calling only in a dispatch case stays')
  ok(!f.includes('["i32.const","2"]'), 'the arm calling on every path moved')
  is(made, 3, 'that arm, the fallback and the case moved')
  for (const n of [0, 5, 400, -3]) for (const k of [0, 1, 2]) is(exports.f(n, k), ref.f(n, k), `f(${n}, ${k})`)
})

// a loop over cases: the arm for each is a small share of the loop
const DISPATCH = (arms) => `(module
  (func $g (param $v i32) (result i32) (i32.add (local.get $v) (i32.const 1)))
  (func $f (export "f") (param $n i32) (result i32)
    (local $i i32) (local $acc i32) (local $carry i32)
    (block $done (loop $next
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      ${arms}
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (local.get $acc)))`
const CASE = (k, body) => `(if (i32.eq (i32.rem_u (local.get $i) (i32.const 5)) (i32.const ${k})) (then ${body}))`

test('split funcs: inside a loop an arm with a call moves when it is one case of several', () => {
  const wat = DISPATCH([
    CASE(0, '(local.set $acc (i32.add (local.get $acc) (local.get $carry))) (local.set $carry (call $g (local.get $i)))'),
    CASE(1, '(local.set $acc (i32.add (local.get $acc) (i32.const 2)))'),
    CASE(2, '(local.set $acc (i32.sub (local.get $acc) (i32.const 1)))'),
    CASE(3, '(local.set $acc (i32.mul (local.get $acc) (i32.const 3)))'),
    CASE(4, '(local.set $acc (i32.xor (local.get $acc) (local.get $i)))'),
  ].join(' '))
  const ref = plain(wat), { made, exports } = split(wat)
  is(made, 1, 'only the arm with a call moved')
  for (const n of [0, 1, 2, 5, 10, 23]) is(exports.f(n), ref.f(n), `f(${n})`)
})

test('split funcs: the main path of a loop stays, call or not', () => {
  const wat = DISPATCH(CASE(0, '(local.set $acc (i32.add (local.get $acc) (local.get $carry))) (local.set $carry (call $g (local.get $i)))'))
  const ref = plain(wat), { made, exports } = split(wat)
  is(made, 0, 'nothing moved')
  for (const n of [0, 6, 11]) is(exports.f(n), ref.f(n), `f(${n})`)
})

test('split funcs: an arithmetic arm inside a loop stays, as does an arm branching out mid-way', () => {
  const wat = `(module (func $f (export "f") (param $n i32) (result i32)
    (local $i i32) (local $acc i32)
    (block $exit (result i32)
      (block $done (loop $next
        (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
        (if (i32.and (local.get $i) (i32.const 1))
          (then (local.set $acc (i32.add (local.get $acc) (i32.mul (local.get $i) (local.get $i))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $next)))
      (if (i32.gt_s (local.get $acc) (i32.const 100))
        (then (drop (br_if $exit (i32.const -1) (i32.gt_s (local.get $acc) (i32.const 1000)))) (local.set $acc (i32.const 100))))
      (local.get $acc))))`
  const ref = plain(wat), { made, exports } = split(wat)
  is(made, 0, 'nothing moved')
  for (const n of [5, 20, 30]) is(exports.f(n), ref.f(n), `f(${n})`)
})

// a handler reading a local the arm writes, then a call that throws to it
const HANDLED = (tag, payload, catchClause, handler) => `(module
  (tag $e ${tag})
  (func $boom (param $v i32) (if (local.get $v) (then (throw $e ${payload}))))
  (func $f (export "f") (param $n i32) (result i32)
    (local $x i32) (local $y i32)
    (block $caught ${tag ? '(result f64)' : ''}
      (try_table ${catchClause}
        (if (local.get $n) (then
          (local.set $x (i32.const 7))
          (call $boom (i32.sub (local.get $n) (i32.const 1)))
          (local.set $x (i32.const 9))))
        (if (i32.gt_s (local.get $n) (i32.const 5)) (then
          (local.set $y (i32.mul (local.get $n) (i32.const 3)))
          (call $boom (i32.const 0)))))
      (return (i32.add (local.get $x) (local.get $y))))
    ${handler}))`
const pieces = (mod) => mod.filter(n => Array.isArray(n) && n[0] === 'func' && String(n[1]).startsWith('$f$s'))

test('split funcs: an arm writing what a handler around it reads hands it over through the throw', () => {
  // the handler reads $x as the throw left it: the function catches the tag, returns $x with
  // the payload, and the call throws again once $x is set
  for (const wat of [
    HANDLED('', '', '(catch $e $caught)', '(i32.add (local.get $x) (i32.const 100))'),
    HANDLED('(param f64)', '(f64.const 2.5)', '(catch $e $caught)', '(i32.trunc_f64_s (f64.mul (f64.const 10))) (i32.add (local.get $x))'),
  ]) {
    const ref = plain(wat), { exports, mod } = split(wat)
    is(pieces(mod).length, 2, 'both arms moved')
    ok(JSON.stringify(pieces(mod)).includes('try_table'), 'the arm writing $x catches the tag')
    for (const n of [0, 1, 2, 6]) is(exports.f(n), ref.f(n), `f(${n})`)
  }
})

test('split funcs: under a handler that takes any exception the arm writing its local stays', () => {
  const wat = HANDLED('', '', '(catch_all $caught)', '(i32.add (local.get $x) (i32.const 100))')
  const ref = plain(wat), { exports, mod } = split(wat)
  is(pieces(mod).length, 1, 'only the arm writing what no handler reads moved')
  ok(JSON.stringify(pieces(mod)).includes('$y') && !JSON.stringify(pieces(mod)).includes('$x'), 'the moved arm is the second')
  for (const n of [0, 1, 2, 6]) is(exports.f(n), ref.f(n), `f(${n})`)
})

test('split funcs: a br_table case body moves and keeps its exit', () => {
  const wat = `(module ${G} (func $f (export "f") (param $k i32) (param $v i32) (result i32)
    (local $r i32)
    (block $end (result i32)
      (block $c2 (block $c1 (block $c0
        (br_table $c0 $c1 $c2 (local.get $k)))
        (local.set $r (call $g (i32.mul (local.get $v) (i32.const 3))))
        (br $end (i32.add (local.get $r) (i32.const 1))))
        (local.set $r (call $g (i32.sub (local.get $v) (i32.const 4))))
        (br $end (local.get $r)))
      (i32.const -1))))`
  const ref = plain(wat), { made, exports } = split(wat)
  is(made, 2, `the case bodies moved`)
  for (const k of [0, 1, 2, 9]) for (const v of [0, 5, -3]) is(exports.f(k, v), ref.f(k, v), `f(${k}, ${v})`)
})

// a straight run of calls, the shape of a module assembler: no arm to give up
const RUN = (n) => Array.from({ length: n }, (_, i) =>
  `(local.set $acc (i32.add (local.get $acc) (call $g (i32.add (local.get $k) (i32.const ${i})))))`).join(' ')

test('split funcs: a function past the bound with no arm gives up runs of whole statements', () => {
  const wat = `(module ${G} (func $f (export "f") (param $k i32) (result i32)
    (local $acc i32)
    ${RUN(12)}
    (i32.mul (local.get $acc) (i32.const 3))))`
  const ref = plain(wat), { made, exports, mod } = split(wat, { fnMin: 40, armMin: 1 })
  ok(made >= 2, `runs moved (${made})`)
  const f = mod.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$f')
  ok(JSON.stringify(f).includes('["i32.const","3"]'), 'the value the function returns stays in it')
  for (const k of [0, 7, -100]) is(exports.f(k), ref.f(k), `f(${k})`)
})

test('split funcs: a run stops at a statement that takes its operand from the stack', () => {
  // the pair's values are set by two statements that take them off the stack: a run must hold the
  // call and both sets or none of them
  const wat = `(module ${G}
    (func $pair (param $v i32) (result i32 i32) (local.get $v) (i32.mul (local.get $v) (i32.const 2)))
    (func $f (export "f") (param $k i32) (result i32)
      (local $acc i32) (local $a i32) (local $b i32)
      ${RUN(4)}
      (call $pair (local.get $acc))
      (local.set $b)
      (local.set $a)
      ${RUN(4)}
      (i32.add (i32.mul (local.get $a) (i32.const 1000)) (i32.add (local.get $b) (local.get $acc)))))`
  const ref = plain(wat), { made, exports } = split(wat, { fnMin: 30, armMin: 1 })
  ok(made >= 1, `runs moved (${made})`)
  for (const k of [0, 3, -9]) is(exports.f(k), ref.f(k), `f(${k})`)
})

// an operand of 4n - 1 nodes: a statement it fills is a run by itself under a bound of 40
const WIDE = (n) => Array.from({ length: n }, (_, i) => `(i32.mul (local.get $k) (i32.const ${i + 1}))`).reduce((a, b) => `(i32.add ${a} ${b})`)

test('split funcs: a run hands the run above it a local nothing else reads', () => {
  // two statements past one run's size together: the lower writes $t, the upper alone reads it.
  // What is live after the lower run is what the call that took the upper one's place takes.
  const wat = `(module ${G} (func $f (export "f") (param $k i32) (result i32)
    (local $acc i32) (local $t i32)
    (local.set $t (call $g ${WIDE(6)}))
    (local.set $acc (call $g (i32.add (local.get $t) ${WIDE(5)})))
    (i32.add (local.get $acc) ${WIDE(8)})))`
  const ref = plain(wat), { made, exports } = split(wat, { fnMin: 40, armMin: 1 })
  is(made, 2, 'each statement is a run')
  for (const k of [0, 3, -7]) is(exports.f(k), ref.f(k), `f(${k})`)
})

test('split funcs: a run moves by a call anywhere in it', () => {
  // the call is the upper statement's; the lower, arithmetic alone, moves with it
  const wat = `(module ${G} (func $f (export "f") (param $k i32) (result i32)
    (local $acc i32) (local $u i32)
    (local.set $u (i32.mul (local.get $k) (i32.const 3)))
    (local.set $acc (call $g (local.get $u)))
    (i32.add (local.get $acc) ${WIDE(10)})))`
  const ref = plain(wat), { made, exports, mod } = split(wat, { fnMin: 40, armMin: 1 })
  is(made, 1, 'one run')
  const pieces = mod.filter(n => Array.isArray(n) && n[0] === 'func' && /\$s\d+$/.test(n[1]))
  ok(JSON.stringify(pieces).includes('"i32.mul"'), 'the piece holds the arithmetic')
  for (const k of [0, 3, -7]) is(exports.f(k), ref.f(k), `f(${k})`)
})

test('split funcs: an arm that returns mid-way stays, and the run ahead of its return reads the arm\'s own list', () => {
  // the arm cannot be a function (its `return` is this function's), and no run holds the
  // statement that returns: the one ahead of it moves alone. $w, which it writes, is read after
  // the `if` and by nothing in the arm: live after the run by the arm's liveness, not by that of
  // the function's own list, whose run moved first
  const wat = `(module ${G} (func $f (export "f") (param $k i32) (result i32)
    (local $acc i32) (local $w i32) (local $z i32)
    (if (i32.gt_s (local.get $k) (i32.const -5)) (then
      (local.set $w (call $g (i32.add (local.get $k) (i32.const 7))))
      (if (i32.eq (local.get $k) (i32.const 99)) (then (return (i32.const -1))))))
    (local.get $w)
    (local.set $z)
    ${RUN(1)}
    (i32.add (i32.mul (local.get $z) (i32.const 1000)) (local.get $acc))))`
  const ref = plain(wat), { made, exports } = split(wat, { fnMin: 20, armMin: 1 })
  is(made, 2, "the function's run and the arm's")
  for (const k of [0, 4, 99, -9]) is(exports.f(k), ref.f(k), `f(${k})`)
})

test('split funcs: a statement holding a loop ends a run and stays', () => {
  // a driver's unrolled rounds: each round's loop would be a piece entered once, compiled again
  // for nothing once its loop spends its budget
  const ROUND = (k) => `(block $r${k} (local.set $i (i32.const 0)) (loop $l${k}
      (br_if $r${k} (i32.ge_s (local.get $i) (local.get $k)))
      (local.set $acc (i32.add (local.get $acc) (call $g (local.get $i))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l${k})))`
  const wat = `(module ${G} (func $f (export "f") (param $k i32) (result i32)
    (local $acc i32) (local $i i32)
    ${RUN(6)} ${ROUND(0)} ${RUN(6)} ${ROUND(1)}
    (local.get $acc)))`
  const ref = plain(wat), { made, exports, mod } = split(wat, { fnMin: 40, armMin: 1 })
  ok(made >= 1, `the straight runs moved (${made})`)
  const pieces = mod.filter(n => Array.isArray(n) && n[0] === 'func' && /\$s\d+$/.test(n[1]))
  ok(!JSON.stringify(pieces).includes('"loop"'), 'no piece holds a loop')
  for (const k of [0, 3, 7]) is(exports.f(k), ref.f(k), `f(${k})`)
})

test('split funcs: a run that is most of a loop stays in it', () => {
  const wat = `(module ${G} (func $f (export "f") (param $n i32) (param $k i32) (result i32)
    (local $i i32) (local $acc i32)
    (block $done (loop $next
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      (block $body ${RUN(6)})
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (local.get $acc)))`
  const ref = plain(wat), { made, exports } = split(wat, { fnMin: 40, armMin: 1 })
  is(made, 0, 'nothing moved')
  for (const n of [0, 3]) is(exports.f(n, 2), ref.f(n, 2), `f(${n})`)
})

test('split funcs: thresholds leave small functions and small arms whole', () => {
  const wat = `(module (func $f (export "f") (param $n i32) (result i32)
    (if (result i32) (local.get $n) (then (i32.const 1)) (else (i32.const 2)))))`
  is(split(wat, { fnMin: 1000, armMin: 1 }).made, 0, 'function under the bound')
  is(split(wat, { fnMin: 0, armMin: 1000 }).made, 0, 'arms under the bound')
})

// A dispatch over the kinds a value may hold, early returns, a loop over dynamic values, a
// handler: the shapes the speed tier grows, each arm a piece under forced bounds.
const SRC = `
const kind = (v) => {
  if (typeof v === 'string') return v.length > 3 ? 'long:' + v.slice(0, 3) : 'short:' + v
  if (Array.isArray(v)) {
    let s = 0
    for (const x of v) { if (typeof x === 'number') s += x; else if (typeof x === 'string') s += x.length; else s -= 1 }
    return 'arr:' + s
  }
  if (v && typeof v === 'object') { const ks = Object.keys(v); return 'obj:' + ks.join('|') + ':' + ks.length }
  if (typeof v === 'number') { if (v !== v) return 'nan'; return v > 0 ? 'pos:' + (v * 2) : 'neg:' + (-v) }
  return 'other'
}
export let run = (n) => {
  const vals = ['ab', 'abcdef', [1, 'xyz', 3, null], { a: 1, b: 2 }, 5, -7, NaN, null, [], 'q']
  let out = '', count = 0
  for (let i = 0; i < n; i++) {
    const v = vals[i % vals.length]
    let k
    try { k = kind(v); if (k === 'other' && i > 50) throw new Error('late ' + i) }
    catch (e) { k = 'caught:' + e.message }
    if (k.length > 6) { out += k[0]; count += k.length }
    else { out += '.'; count -= 1; if (count < -5) break }
  }
  return out + ':' + count
}
`

test('split funcs: the speed tier answers as the source does, whole and split to its arms', () => {
  const native = oracle(SRC).run
  const opts = ownedLevels({ level: 'speed' }, { level: 'speed', splitFn: 0, splitArm: 8 }, { level: 'speed', splitFn: 0, splitArm: 1 })
  for (const optimize of opts) {
    const run = jz(SRC, { optimize }).exports.run
    for (const n of [0, 1, 9, 10, 23, 60, 200]) is(run(n), native(n), `${JSON.stringify(optimize)}: run(${n})`)
  }
  if (onKernel()) return
  const wat = compile(SRC, { optimize: { level: 'speed', splitFn: 0, splitArm: 8 }, wat: true })
  ok(/\(func \$[^\s()]*\$s\d+/.test(wat), 'forced bounds make pieces')
})

test('split funcs: the default and size tiers keep their functions whole', () => {
  if (onKernel()) return
  for (const level of ownedLevels(2, 'size'))
    ok(!/\(func \$[^\s()]*\$s\d+/.test(compile(SRC, { optimize: { level, splitFn: 0, splitArm: 1 }, wat: true })), `${level}`)
})

// Each pass of a loop of a few passes that runs a loop, in a function that runs once, is a
// call (loopPasses): V8 replaces a function's code between calls only.
const NEST = (inner, rows = '(i32.const 40)', entry = '') => `(func $f (export "f") (param $n i32) (result i32)
    (local $i i32) (local $j i32) (local $acc i32) (local $row i32)
    ${entry}
    (block $done (loop $rows
      (br_if $done (i32.ge_s (local.get $i) ${rows}))
      (local.set $row (i32.mul (local.get $i) (i32.add (local.get $n) (i32.const 3))))
      (local.set $j (i32.const 0))
      (block $cols (loop $col
        (br_if $cols (i32.ge_s (local.get $j) (local.get $i)))
        (local.set $acc (i32.add (local.get $acc) (i32.xor (local.get $row) ${inner})))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $col)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $rows)))
    (i32.add (local.get $acc) (local.get $i)))`
const passes = (wat) => {
  const mod = parseWat(wat)
  const made = loopPasses(mod, { user: name => !name.startsWith('$__') })
  return { made, exports: new WebAssembly.Instance(new WebAssembly.Module(compileWat(mod))).exports, mod }
}

test('loop passes: a nest in an export gives its outer loop\'s pass, carried locals in and out', () => {
  const wat = `(module ${NEST('(local.get $j)')})`
  const ref = plain(wat), { made, exports, mod } = passes(wat)
  is(made, 1, 'the outer pass moved')
  for (const n of [0, 1, 2, 7, 30]) is(exports.f(n), ref.f(n), `f(${n})`)
  const piece = mod.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$f$s0')
  ok(piece && piece.some(n => Array.isArray(n) && n[0] === 'result'), 'the piece returns what the loop carries')
})

// The pass is long where every run of it meets a loop. A loop under one arm of an `if` is the arm's:
// a store that kept its growing arm holds the loop that fills its gap, spliced from the runtime, and
// a kernel of 256 elements is no nest for it (the passes that stay in bounds would pay a call each).
const ARMED = (other) => `(func $f (export "f") (param $n i32) (result i32)
    (local $i i32) (local $j i32) (local $acc i32)
    (block $done (loop $rows
      (br_if $done (i32.ge_s (local.get $i) (i32.const 40)))
      (local.set $acc (i32.add (local.get $acc) (i32.mul (local.get $i) (i32.const 3))))
      (if (i32.gt_s (local.get $i) (local.get $n))
        (then
          (local.set $j (i32.const 0))
          (block $cols (loop $col
            (br_if $cols (i32.ge_s (local.get $j) (local.get $i)))
            (local.set $acc (i32.add (local.get $acc) (local.get $j)))
            (local.set $j (i32.add (local.get $j) (i32.const 1)))
            (br $col))))
        (else ${other}))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $rows)))
    (local.get $acc))`
test('loop passes: a loop under one arm of an `if` is the arm\'s, and its passes stay; one in each arm is the pass\'s', () => {
  const one = `(module ${ARMED('(local.set $acc (i32.xor (local.get $acc) (i32.const 5)))')})`
  const both = `(module ${ARMED(`(local.set $j (local.get $i))
          (block $back (loop $down
            (br_if $back (i32.le_s (local.get $j) (i32.const 0)))
            (local.set $acc (i32.sub (local.get $acc) (local.get $j)))
            (local.set $j (i32.sub (local.get $j) (i32.const 2)))
            (br $down)))`)})`
  is(passes(one).made, 0, 'a loop one arm holds: no pass moves')
  is(passes(both).made, 1, 'a loop in each arm: the pass moves')
  // two runs of statements with an exit between them: the arm's loop, the larger, and a loop every pass meets
  const two = `(module (func $f (export "f") (param $n i32) (result i32)
    (local $i i32) (local $j i32) (local $acc i32)
    (block $done (loop $rows
      (br_if $done (i32.ge_s (local.get $i) (i32.const 40)))
      (if (i32.gt_s (local.get $i) (local.get $n))
        (then
          (local.set $j (i32.const 0))
          (block $cols (loop $col
            (br_if $cols (i32.ge_s (local.get $j) (local.get $i)))
            (local.set $acc (i32.add (i32.mul (local.get $acc) (i32.const 3)) (i32.xor (local.get $j) (i32.shl (local.get $i) (i32.const 2)))))
            (local.set $acc (i32.and (i32.add (local.get $acc) (i32.mul (local.get $j) (local.get $j))) (i32.const 0xFFFFF)))
            (local.set $j (i32.add (local.get $j) (i32.const 1)))
            (br $col)))))
      (br_if $done (i32.gt_s (local.get $acc) (i32.const 2000000000)))
      (local.set $j (i32.const 0))
      (block $back (loop $down
        (br_if $back (i32.ge_s (local.get $j) (i32.const 4)))
        (local.set $acc (i32.add (local.get $acc) (local.get $j)))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $down)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $rows)))
    (local.get $acc)))`
  const split = passes(two), text = (name) => JSON.stringify(split.mod.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === name) ?? null)
  is(split.made, 1, 'the run every pass meets a loop in moves')
  ok(/"if"/.test(text('$f')) && !/"if"/.test(text('$f$s0')), 'the arm stays where it was')
  for (const wat of [one, both, two]) for (const n of [-1, 0, 7, 39, 50]) is(passes(wat).exports.f(n), plain(wat).f(n), `f(${n})`)
})

test('loop passes: a kernel whose store keeps its growing arm calls nothing per element at the speed tier', () => {
  const src = `const N = 256
    const a = []; for (let i = 0; i < N; i++) a.push(i * 0.5)
    const c = []; for (let i = 0; i < N; i++) c.push(0)
    export let prefix = () => { let s = 0; for (let i = 0; i < N; i++) { s += a[i]; c[i] = s } return c[N - 1] }`
  const want = oracle(src).prefix()
  for (const optimize of ownedLevels({ level: 'speed' }, { level: 'speed', loopPasses: false })) is(jz(src, { optimize }).exports.prefix(), want, JSON.stringify(optimize))
  if (onKernel()) return
  ok(!/\(func \$prefix[^\s)]*\$s\d/.test(compile(src, { optimize: { level: 'speed' }, wat: true })), 'no pass of the kernel\'s loop is a function')
})

// The loop a pass is long by is the program's own (its label carries the id its maker gave it), or
// a helper's that counts its passes: a branch of its own tests a local it steps by a constant,
// against a bound or down to zero. A helper's search is neither, and its passes are few: a keyed
// read's probe, spliced where the read was, made each of 256 lookups a call. And the run meets
// the loop on every run: a sweep standing after an exit by branch (a spliced insert's, which
// leaves where the key is found, the rehash of its table after it) is met on some; a loop's own
// test ahead of its first pass is no such exit. The labels here are a helper's, written by hand.
const PASS = (inner) => `(func $f (export "f") (param $n i32) (result i32)
    (local $i i32) (local $j i32) (local $k i32) (local $acc i32)
    (block $done (loop $rows
      (br_if $done (i32.ge_s (local.get $i) (i32.const 40)))
      (local.set $acc (i32.add (local.get $acc) (i32.mul (local.get $i) (i32.const 3))))
      ${inner}
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $rows)))
    (local.get $acc))`
const SUM = `(local.set $acc (i32.add (local.get $acc) (i32.xor (local.get $j) (local.get $n))))`
const SWEEPS = {
  'a test ahead of the first pass and one at the end': `(local.set $j (i32.const 0))
      (block $none (br_if $none (i32.ge_s (local.get $j) (local.get $i)))
        (loop $col ${SUM} (br_if $col (i32.lt_s (local.tee $j (i32.add (local.get $j) (i32.const 1))) (local.get $i)))))`,
  'a count down to zero': `(local.set $j (i32.const 6))
      (loop $col ${SUM} (br_if $col (local.tee $j (i32.sub (local.get $j) (i32.const 1)))))`,
  'a count up to a bound it must not equal': `(local.set $j (i32.const 0))
      (loop $col ${SUM} (br_if $col (i32.ne (local.tee $j (i32.add (local.get $j) (i32.const 1))) (i32.const 6))))`,
}
const SEARCHES = {
  'a probe that steps by one under a mask': `(local.set $j (local.get $i))
      (block $hit (loop $probe
        (br_if $hit (i32.eqz (i32.and (i32.add (local.get $acc) (local.get $j)) (i32.const 3))))
        (local.set $j (i32.and (i32.add (local.get $j) (i32.const 1)) (i32.const 63)))
        (br $probe)))
      ${SUM}`,
  'a scan that steps by one and leaves on what it reads': `(local.set $j (i32.const 0))
      (block $found (loop $scan
        (br_if $found (i32.eq (i32.and (i32.mul (i32.add (local.get $j) (local.get $i)) (i32.const 7)) (i32.const 15)) (i32.const 3)))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $scan)))
      ${SUM}`,
  'a probe holding a sweep under one arm': `(local.set $j (local.get $i))
      (block $hit (loop $probe
        (br_if $hit (i32.eqz (i32.and (i32.add (local.get $acc) (local.get $j)) (i32.const 3))))
        (if (i32.gt_s (local.get $j) (i32.const 1000)) (then
          (local.set $k (i32.const 0))
          (loop $fill (local.set $acc (i32.add (local.get $acc) (local.get $k))) (br_if $fill (i32.lt_s (local.tee $k (i32.add (local.get $k) (i32.const 1))) (i32.const 4))))))
        (local.set $j (i32.and (i32.add (local.get $j) (i32.const 1)) (i32.const 63)))
        (br $probe)))
      ${SUM}`,
  'a probe that stops where it has gone round': `(local.set $j (local.get $i))
      (block $round (loop $probe
        (local.set $acc (i32.add (local.get $acc) (i32.const 1)))
        (local.set $j (i32.and (i32.add (local.get $j) (i32.const 1)) (i32.const 7)))
        (br_if $round (i32.eq (local.get $j) (i32.and (local.get $i) (i32.const 7))))
        (br $probe)))`,
  'a sweep after an exit the data decides': `(block $skip
        (br_if $skip (i32.and (local.get $i) (i32.const 1)))
        (local.set $j (i32.const 0))
        (loop $col ${SUM} (br_if $col (i32.lt_s (local.tee $j (i32.add (local.get $j) (i32.const 1))) (i32.const 6)))))`,
}
test('loop passes: the pass moves for a loop that counts its passes and every run meets, and stays for a search or a sweep past an exit', () => {
  for (const [name, inner] of Object.entries(SWEEPS)) is(passes(`(module ${PASS(inner)})`).made, 1, `${name}: the pass moves`)
  for (const [name, inner] of Object.entries(SEARCHES)) is(passes(`(module ${PASS(inner)})`).made, 0, `${name}: the pass stays`)
  for (const [name, inner] of Object.entries({ ...SWEEPS, ...SEARCHES })) {
    const wat = `(module ${PASS(inner)})`
    for (const n of [-1, 0, 7, 39]) is(passes(wat).exports.f(n), plain(wat).f(n), `${name}: f(${n})`)
  }
})

// The same searches under the program's labels move: a `while` the data ends is long as the data.
const OWN = {
  'a scan of the program\'s': SEARCHES['a scan that steps by one and leaves on what it reads'].replace(/\$scan\b/g, '$loop7'),
  'one spliced from a function of the program\'s': SEARCHES['a scan that steps by one and leaves on what it reads'].replace(/\$scan\b/g, '$__inl3L_loop2'),
  'one behind its own test': `(local.set $j (local.get $i))
      (block $brk4 (br_if $brk4 (i32.eqz (i32.and (i32.add (local.get $acc) (local.get $j)) (i32.const 3))))
        (loop $loop4
          (local.set $j (i32.and (i32.add (local.get $j) (i32.const 1)) (i32.const 63)))
          (br_if $loop4 (i32.and (i32.add (local.get $acc) (local.get $j)) (i32.const 3)))))
      ${SUM}`,
  'a lifted one': SWEEPS['a count down to zero'].replace(/\$col\b/g, '$__simd_loop0'),
}
test('loop passes: the program\'s own loop moves its pass however it ends, a helper\'s search spliced beside it does not', () => {
  for (const [name, inner] of Object.entries(OWN)) {
    const wat = `(module ${PASS(inner)})`
    is(passes(wat).made, 1, `${name}: the pass moves`)
    for (const n of [-1, 0, 7, 39]) is(passes(wat).exports.f(n), plain(wat).f(n), `${name}: f(${n})`)
  }
  is(passes(`(module ${PASS(SEARCHES['a scan that steps by one and leaves on what it reads'].replace(/\$scan\b/g, '$__inl3L_probe'))})`).made, 0, 'a helper\'s search spliced in: the pass stays')
  // under one arm of an `if` it is the arm's, as a helper's is
  const armed = (wat) => wat.replace(/\$col\b/g, '$loop5').replace(/\$down\b/g, '$loop6')
  is(passes(armed(`(module ${ARMED('(local.set $acc (i32.xor (local.get $acc) (i32.const 5)))')})`)).made, 0, 'the program\'s loop one arm holds: no pass moves')
  is(passes(armed(`(module ${ARMED(`(local.set $j (local.get $i))
          (block $back (loop $down
            (br_if $back (i32.le_s (local.get $j) (i32.const 0)))
            (local.set $acc (i32.sub (local.get $acc) (local.get $j)))
            (local.set $j (i32.sub (local.get $j) (i32.const 2)))
            (br $down)))`)})`)).made, 1, 'one in each arm: the pass moves')
  // through the compiler: a nest entered once whose inner loop the data ends keeps its pass a function
  const src = `export let main = (n) => { let s = 0; for (let r = 0; r < 40; r++) { let x = r + 1.5, k = 0; while (x > 0.01) { x *= 0.9; k++ } s += k } return s + n }`
  const want = oracle(src).main
  for (const optimize of ownedLevels({ level: 'speed' }, { level: 'speed', loopPasses: false })) for (const n of [0, 3]) is(jz(src, { optimize }).exports.main(n), want(n), `main(${n}) at ${JSON.stringify(optimize)}`)
  if (onKernel()) return
  ok(/\(func \$main\$s\d/.test(compile(src, { optimize: { level: 'speed' }, wat: true })), 'the pass of a nest whose inner loop the data ends is a function')
})

// The runtime's hand-written loops carry no id: the rule above reads a loop as the program's by one.
test('loop passes: no loop of the runtime\'s is labelled as the program\'s are', () => {
  const src = `const m = new Map(), s = new Set(), d = {}
    export let f = (k) => { m.set(k, [k, 'a' + k]); s.add('x' + k); d['k' + k] = k; const a = Array.from(m.keys()).concat([...s].map(x => x.length)); a.sort(); return JSON.stringify(a.slice(1)) + a.join().split(',').length + Object.keys(d).length }`
  const wat = compile(src, { optimize: 0, wat: true })
  const own = wat.split(/\n(?=  \(func )/).filter(fn => /^  \(func \$__/.test(fn)).flatMap(fn => [...fn.matchAll(/\(loop (\$[^\s()]+)/g)].map(m => `${fn.match(/\(func (\S+)/)[1]} ${m[1]}`)).filter(l => /loop\d+$/.test(l.split(' ')[1]))
  is(own.join(', '), '', 'the runtime\'s loops by label')
})

test('loop passes: a keyed read of each of 256 elements calls nothing per element at the speed tier', () => {
  const src = `const N = 256, K = 37
    const qs = new Int32Array(N); for (let i = 0; i < N; i++) qs[i] = 1000 + 17 * ((i * 5) % (K + 5))
    const m = new Map(); for (let i = 0; i < K; i++) m.set(1000 + 17 * i, i + 1)
    const names = new Map(); for (let i = 0; i < K; i++) names.set('k' + i, i + 1)
    const ws = []; for (let i = 0; i < N; i++) ws.push('k' + (i * 5) % (K + 5))
    export let lookup = () => { let s = 0; for (let i = 0; i < N; i++) { const k = qs[i]; s += m.get(k) || 0 } return s }
    export let member = () => { let s = 0; for (let i = 0; i < N; i++) if (m.has(qs[i])) s++; return s }
    export let named = () => { let s = 0; for (let i = 0; i < N; i++) s += names.get(ws[i]) || 0; return s }`
  const want = oracle(src)
  for (const optimize of ownedLevels({ level: 'speed' }, { level: 'speed', loopPasses: false })) {
    const got = jz(src, { optimize }).exports
    for (const k of ['lookup', 'member', 'named']) is(got[k](), want[k](), `${k} at ${JSON.stringify(optimize)}`)
  }
  if (onKernel()) return
  ok(!/\(func \$(lookup|member|named)[^\s)]*\$s\d/.test(compile(src, { optimize: { level: 'speed' }, wat: true })), 'no pass of a kernel\'s loop is a function')
})

test('loop passes: a loop of passes a runtime value counts, of many passes, or entered at an unknown count keeps them', () => {
  // its passes may be short (a frame's loop over its rows): a call each would cost
  const kept = {
    'a runtime count': NEST('(local.get $j)', '(local.get $n)'),
    'many passes': NEST('(local.get $j)', '(i32.const 100000)'),
    'a count entered from a parameter': NEST('(local.get $j)', '(i32.const 40)', '(local.set $i (local.get $n))'),
  }
  for (const [label, fn] of Object.entries(kept)) {
    const wat = `(module ${fn})`, { made, exports } = passes(wat)
    is(made, 0, label)
    for (const n of [0, 3, 20]) is(exports.f(n), plain(wat).f(n), `${label}: f(${n})`)
  }
  const set = `(module ${NEST('(local.get $j)', '(i32.const 40)', '(local.set $i (i32.const 2))')})`
  is(passes(set).made, 1, 'a count set to a constant before the loop moves')
  for (const n of [0, 3, 20]) is(passes(set).exports.f(n), plain(set).f(n), `set: f(${n})`)
})

test('loop passes: a function called once from one that runs once gives its pass; one called in a loop, or the runtime\'s, keeps it', () => {
  const callee = (name) => NEST('(local.get $j)').replace('$f (export "f")', name)
  const once = `(module ${callee('$k')} (func $f (export "f") (param $n i32) (result i32) (call $k (local.get $n))))`
  const looped = `(module ${callee('$k')} (func $f (export "f") (param $n i32) (result i32) (local $s i32) (local $r i32)
    (block $b (loop $l (br_if $b (i32.ge_s (local.get $r) (i32.const 3)))
      (local.set $s (i32.add (local.get $s) (call $k (local.get $n))))
      (local.set $r (i32.add (local.get $r) (i32.const 1))) (br $l)))
    (local.get $s)))`
  const runtime = `(module ${NEST('(local.get $j)').replace('$f (export "f")', '$__walk (export "f")')})`
  const r1 = passes(once), r2 = passes(looped), r3 = passes(runtime)
  is(r1.made, 1, 'called once: moved')
  is(r2.made, 0, 'called in a loop: kept')
  is(r3.made, 0, 'the runtime\'s export: kept')
  for (const n of [0, 3, 12]) { is(r1.exports.f(n), plain(once).f(n), `once f(${n})`); is(r2.exports.f(n), plain(looped).f(n), `looped f(${n})`) }
})

test('loop passes: a pass that branches out of itself, or that compacts, stays', () => {
  const out = `(module ${NEST('(local.get $j)').replace('(local.set $j (i32.add (local.get $j) (i32.const 1)))', '(br_if $done (i32.gt_s (local.get $acc) (i32.const 1000))) (local.set $j (i32.add (local.get $j) (i32.const 1)))')})`
  const { made, exports } = passes(out)
  // the inner block is the only window holding the loop, and it branches to $done
  is(made, 0, 'a branch out keeps the pass')
  for (const n of [0, 5, 60]) is(exports.f(n), plain(out).f(n), `f(${n})`)
  const gc = `(module (func $__gc_begin (param i32) (result i32) (local.get 0)) ${NEST('(call $__gc_begin (local.get $j))')})`
  is(passes(gc).made, 0, 'a compaction keeps the pass')
})

// A loop that keeps what its passes allocate sits in a compaction's loop (optimize/loop-compact.js):
// an exit past the threshold opens each pass, and the loop around enters it again at the same pass.
const WRAPPED = ({ reset = '', mid = '' } = {}) => `(func $f (export "f") (param $n i32) (result i32)
    (local $i i32) (local $j i32) (local $acc i32) (local $row i32) (local $p i32) (local $th i32) (local $w i32)
    (local.set $th (i32.const 50))
    (block $done (loop $again
      ${reset}
      (block $out (loop $rows
        (br_if $out (i32.gt_s (local.get $acc) (local.get $th)))
        (br_if $done (i32.ge_s (local.get $i) (i32.const 40)))
        (local.set $row (i32.mul (local.get $i) (i32.add (local.get $n) (i32.const 3))))
        (local.set $j (i32.const 0))
        (block $cols (loop $col
          (br_if $cols (i32.ge_s (local.get $j) (local.get $i)))
          (local.set $acc (i32.add (local.get $acc) (i32.and (i32.xor (local.get $row) (local.get $j)) (i32.const 255))))
          (local.set $j (i32.add (local.get $j) (i32.const 1)))
          (br $col)))
        ${mid}
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (local.set $p (i32.add (local.get $p) (i32.const 8)))
        (br $rows)))
      (local.set $th (i32.add (local.get $acc) (i32.const 900)))
      (local.set $w (i32.add (local.get $w) (i32.const 1)))
      (br $again)))
    (i32.add (i32.add (local.get $acc) (local.get $p)) (i32.mul (local.get $w) (i32.const 100003))))`

test('loop passes: a pass inside a compaction\'s loop moves, exits opening it and inductions beside its counter', () => {
  const wat = `(module ${WRAPPED()})`
  const ref = plain(wat), { made, exports } = passes(wat)
  is(made, 1, 'the pass moved')
  for (const n of [0, 1, 7, 30]) is(exports.f(n), ref.f(n), `f(${n})`)
  ok(ref.f(7) > 100003, 'the loop around entered the pass again')
})

test('loop passes: a loop around that starts the count over, or a pass going back before its end, keeps the passes', () => {
  // each pass of the loop around runs every pass again: the calls multiply
  const reset = `(module ${WRAPPED({ reset: '(local.set $i (i32.const 0))' }).replace('(br_if $done (i32.ge_s (local.get $i) (i32.const 40)))', '(br_if $done (i32.ge_s (local.get $w) (local.get $n))) (br_if $out (i32.ge_s (local.get $i) (i32.const 40)))')})`
  // a pass that goes on to the next skipping the step: the count bounds nothing
  const mid = `(module ${WRAPPED({ mid: '(br_if $rows (i32.eq (i32.and (local.get $acc) (i32.const 7)) (i32.const 3)))' })})`
  for (const [label, wat] of [['a count started over', reset], ['a branch back mid-pass', mid]]) {
    const ref = plain(wat), { made, exports } = passes(wat)
    is(made, 0, label)
    for (const n of [0, 2, 9]) is(exports.f(n), ref.f(n), `${label}: f(${n})`)
  }
})

const NEST_SRC = (rounds = 12) => `export let main = (n) => {
  const xs = new Float64Array(64)
  for (let i = 0; i < 64; i++) xs[i] = (i * 7) % 13 - 6
  let total = 0
  for (let r = 0; r < ${rounds}; r++) {
    let s = 0
    for (let i = 0; i < 64; i++) s += xs[i] * (r + n)
    total += s
  }
  return total
}
`

test('loop passes: the speed tier moves a driver\'s rounds and answers as the source does', () => {
  for (const rounds of [12, 'n']) {
    const src = NEST_SRC(rounds), native = oracle(src).main
    const main = jz(src, { optimize: { level: 'speed' } }).exports.main
    for (const n of [0, 1, 5, 40]) is(main(n), native(n), `${rounds} rounds: main(${n})`)
  }
  if (onKernel()) return
  ok(/\(func \$main\$s\d+/.test(compile(NEST_SRC(), { optimize: { level: 'speed' }, wat: true })), 'the rounds\' pass is a function')
  ok(!/\(func \$main\$s\d+/.test(compile(NEST_SRC('n'), { optimize: { level: 'speed' }, wat: true })), 'rounds a runtime value counts stay')
  for (const level of ownedLevels(2, 'size'))
    ok(!/\(func \$main\$s\d+/.test(compile(NEST_SRC(), { optimize: { level }, wat: true })), `${level} keeps it`)
})

// A void export crosses through its boundary wrapper (`$main$exp`, compile/boundary-wrap.js),
// which the body it calls once is inlined into: the wrapper is the function that runs once.
const VOID_SRC = `const out = new Float64Array(12)
export let main = (n) => {
  const xs = new Float64Array(64)
  for (let i = 0; i < 64; i++) xs[i] = (i * 7) % 13 - 6
  for (let r = 0; r < 12; r++) {
    let s = 0
    for (let i = 0; i < 64; i++) s += xs[i] * (r + n)
    out[r] = s
  }
}
export let read = (r) => out[r]
`

test('loop passes: a void export\'s rounds move out of its boundary wrapper', () => {
  const native = oracle(VOID_SRC), { exports } = jz(VOID_SRC, { optimize: { level: 'speed' } })
  for (const n of [0, 3, 40]) {
    is(exports.main(n), native.main(n), `main(${n}) returns undefined`)
    for (const r of [0, 5, 11]) is(exports.read(r), native.read(r), `n=${n}: read(${r})`)
  }
  if (onKernel()) return
  // (a body the lane lift took is kept from watr's inliner, pass-table.js vectorizedFns: its rounds
  // come off the body, which runs once a call as the wrapper does, `$main$s0`)
  ok(/\(func \$main(\$exp)?\$s\d+/.test(compile(VOID_SRC, { optimize: { level: 'speed' }, wat: true })), 'the rounds\' pass is a function')
})

// Rounds that keep what they allocate (a kernel returning a fresh array, held past the round)
// compact it in place: optimize/loop-compact.js wraps them in a loop of its own (`$…lrcNagain`),
// and the strength reduction steps the sums' pointer beside the counter (pcmconvert's driver).
const KEPT_SRC = `const scale = (xs, k) => {
  const out = new Float64Array(xs.length)
  for (let i = 0; i < xs.length; i++) out[i] = xs[i] * k
  return out
}
export let main = (n) => {
  const xs = new Float64Array(256)
  for (let i = 0; i < 256; i++) xs[i] = (i * 7) % 13 - 6
  const sums = new Float64Array(12)
  let out = xs
  for (let r = 0; r < 12; r++) {
    out = scale(out, 1 + (r + n) / 64)
    sums[r] = out[r]
  }
  return out[3] + sums[11]
}
`

test('loop passes: rounds that keep what they allocate move out of the compaction around them', () => {
  const native = oracle(KEPT_SRC).main, main = jz(KEPT_SRC, { optimize: { level: 'speed' } }).exports.main
  for (const n of [0, 1, 9]) is(main(n), native(n), `main(${n})`)
  if (onKernel()) return
  // the compaction is the JS host's (module/core/stub-log.js compactOn), so the shape is read there
  const wat = compile(KEPT_SRC, { optimize: { level: 'speed' }, wat: true, host: 'js' })
  ok(/\(loop \$\S*lrc\d+again/.test(wat), 'the rounds compact what they keep')
  ok(/\(func \$main\$s\d+/.test(wat), 'the rounds\' pass is a function')
})

// A round storing its sample into a small typed array (a timing loop) indexes the array by the
// counter, which a copy per round would make literal (plan/literals.js unrollTypedArrayLoops):
// eleven copies of the inlined kernel, no rounds left to make calls of.
const SAMPLED_SRC = `const kernel = (xs, out, k) => { for (let i = 0; i < xs.length; i++) out[i] = xs[i] * k + out[i] * 0.5 }
export let main = (n) => {
  const xs = new Float64Array(64), out = new Float64Array(64)
  for (let i = 0; i < 64; i++) xs[i] = (i * 7) % 13 - 6
  const samples = new Float64Array(11)
  for (let r = 0; r < 11; r++) { kernel(xs, out, r + n); samples[r] = out[r] }
  let s = 0
  for (let r = 0; r < 11; r++) s += samples[r] * (r + 1)
  return s
}
`
const CHANNEL_SRC = `export let main = (n) => {
  const src = new Float64Array(96)
  for (let i = 0; i < 96; i++) src[i] = (i * 5) % 11 - 3
  const acc = new Float64Array(3)
  for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) acc[c] += src[(i * 3 + c) % 96]
  return acc[0] * 100 + acc[1] * 10 + acc[2]
}
`

test('loop passes: rounds storing a sample each stay a loop and move; an accumulator per channel unrolls', () => {
  for (const src of [SAMPLED_SRC, CHANNEL_SRC]) {
    const native = oracle(src).main, main = jz(src, { optimize: { level: 'speed' } }).exports.main
    for (const n of [0, 2, 40]) is(main(n), native(n), `main(${n})`)
  }
  if (onKernel()) return
  ok(/\(func \$main\$s\d+/.test(compile(SAMPLED_SRC, { optimize: { level: 'speed' }, wat: true })), 'the rounds\' pass is a function')
  const channels = (o) => compile(CHANNEL_SRC, { optimize: { level: 'speed', ...o }, wat: true })
  ok(channels() !== channels({ scalarTypedLoopUnroll: 0 }), 'the channels unroll')
})
