// An f64 local that holds integers is carried in an integer register
// (src/optimize/int-narrow.js), by the intervals src/optimize/int-range.js reads off
// the control flow: below 2^53 the integers are exact in f64, so their sums, products,
// remainders and truncated quotients are the integers' own. Every value is a
// differential against the host; the WAT shows where the arithmetic runs.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { agree, alike, funcWat, jzWat, oracle, run, wat } from './util.js'
import { belowOpt, levels, ownedLevels } from './_matrix.js'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'
import { narrowInts, narrowWrappedWords, narrowBoxedLocals } from '../src/optimize/int-narrow.js'
import { intRanges } from '../src/optimize/int-range.js'
import { guardDefinitions } from '../src/optimize/guard-defs.js'

const count = (text, op) => (text.match(new RegExp(`\\(${op.replace('.', '\\.')}[\\s)]`, 'g')) || []).length
const shapes = (src, check) => { if (!belowOpt(2)) check(wat(src)) }
const ARGS = [0, 1, 2, 3, 5, 7, -1, -3, 16, 100, 2147483647, -2147483648, 0.5, NaN]

test('int-narrow: short-circuit conditions retain path bounds and current values', () => {
  for (const truth of [false, true]) for (const saved of [false, true]) for (const changed of [false, true]) {
    const range = changed
      ? '(f64.lt (local.get $x) (local.tee $x (f64.const 100)))'
      : '(i32.and (f64.ge (local.get $x) (f64.const -8)) (f64.le (local.get $x) (f64.const 7)))'
    const selected = truth ? range : `(i32.eqz ${range})`
    const other = saved ? '(local.get $gate)' : `(i32.const ${truth ? 0 : 1})`
    const ir = parseWat(`(module (func $f (export "f") (param $x f64) (param $mode i32) (result f64)
      (local $gate i32)
      (if (result f64)
        (if (result i32) (local.tee $gate (local.get $mode))
          (then ${truth ? selected : other}) (else ${truth ? other : selected}))
        (then ${truth ? '(local.get $x)' : '(f64.const nan)'})
        (else ${truth ? '(f64.const nan)' : '(local.get $x)'}))))`)
    const fn = ir[1], outer = fn.at(-1), read = outer[truth ? 3 : 4][1]
    const facts = intRanges(fn, fn.indexOf(outer)).av.get(read)
    if (changed) ok(!facts || facts.lo <= 100 && facts.hi >= 100, 'a selected-arm write cannot donate bounds for the earlier value')
    else is([facts.lo, facts.hi], [-8, 7], 'the selected short-circuit arm supplies its magnitude bounds')
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(fn)
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const mode of [0, 1, -1]) for (const x of [0, 0, 2, -0, NaN, -8, 7, 7.5, -8.5, 100, 2147483648, -(2 ** 32), 2 ** 52, Infinity, -Infinity, 0])
      ok(Object.is(after(x, mode), before(x, mode)), 'short-circuit values, zero signs and repeated calls agree')
  }
})

test('int-narrow: entry assumptions retain established magnitude and zero facts', () => {
  const wide = { lo: -(2 ** 51), hi: 2 ** 51, int: true, nz: false, nan: false }
  for (const [value, assumption, expected] of [
    ['(f64.convert_i32_s (local.get $arg))', wide, [-2147483648, 2147483647, false, false]],
    ['(f64.const 0)', wide, [0, 0, false, false]],
    ['(f64.const -0)', { ...wide, nz: true }, [-0, -0, true, false]],
    ['(f64.const nan)', { ...wide, nan: true }, [Infinity, -Infinity, false, true]],
    ['(f64.const 7)', null, null],
    ['(f64.const 7)', undefined, null],
  ]) {
    const ir = parseWat(`(module (func $f (export "f") (param $arg i32) (result f64) (local $x f64)
      (local.set $x ${value}) (block $assume (result f64) (local.get $x))))`)
    const fn = ir[1], region = fn.at(-1), read = region.at(-1), assume = new Map([[region, new Map([['$x', assumption]])]])
    const v = intRanges(fn, fn.indexOf(region) - 1, assume).av.get(read)
    is(v ? [v.lo, v.hi, v.nz, v.nan] : null, expected, 'the entry certificate intersects the live numeric fact')
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(fn, assume)
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const arg of [0, 0, 1, -1, 2147483647, -2147483648, 0])
      ok(Object.is(after(arg), before(arg)), 'intersected assumptions preserve boundary values across reuse')
  }
})

// What the speed tier's ToInt32 lowering reads after watr (optimize/to-int32.js), where
// inlined bodies sit inside the loops of their callers: an outer counter, a number the
// collection forwards into itself, a NaN test saved for the arm of an `||`.
test('int-range: bounds survive nested passes, a forward and a saved NaN test', () => {
  const read = (src, op) => {
    const ir = parseWat(src), fn = ir.find(n => n[0] === 'func' && n[1] === '$f')
    let at = 2
    while (Array.isArray(fn[at]) && ['export', 'param', 'result', 'local'].includes(fn[at][0])) at++
    const find = n => !Array.isArray(n) ? null : n[0] === op ? n : n.reduce((r, c) => r ?? find(c), null)
    const v = intRanges(fn, at)?.av.get(find(fn)[1])
    return v ? [v.lo, v.hi, v.int, v.nan] : null
  }
  // (each loop runs inside one of its own that restarts it, as a collecting loop's
  // compaction arm does: the outer counter, written only outside, keeps its test's bound)
  is(read(`(module (func $f (param $n i32) (result f64) (local $y i32) (local $x i32) (local $k i32) (local $s f64)
    (block $out (loop $again (block $o0 (loop $l0
      (br_if $o0 (i32.gt_u (local.get $k) (local.get $n)))
      (br_if $out (i32.ge_s (local.get $y) (i32.const 96)))
      (local.set $x (i32.const 0))
      (block $o1 (loop $again1 (block $p1 (loop $l1
        (br_if $p1 (i32.gt_u (local.get $k) (local.get $n)))
        (br_if $o1 (i32.ge_s (local.get $x) (i32.const 96)))
        (local.set $s (f64.add (local.get $s) (f64.convert_i32_s (local.get $y))))
        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (br $l1)))
        (local.set $k (i32.const 0))
        (br $again1)))
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br $l0)))
      (local.set $k (i32.const 0))
      (br $again)))
    (local.get $s)))`, 'f64.convert_i32_s'), [0, 95, true, false], 'an outer counter keeps its bound through loops nested in it')
  is(read(`(module (func $__gc_fwd (param i64) (result i64) (local.get 0))
    (func $f (param $n i32) (param $y i32) (result f64) (local $v f64) (local $i i32) (local $s f64)
    (local.set $v (f64.mul (f64.convert_i32_u (i32.and (local.get $y) (i32.const 255))) (f64.const 0.5)))
    (block $out (loop $l
      (br_if $out (i32.ge_s (local.get $i) (local.get $n)))
      (if (i32.and (local.get $i) (i32.const 7)) (then
        (local.set $v (f64.reinterpret_i64 (call $__gc_fwd (i64.reinterpret_f64 (local.get $v)))))))
      (local.set $s (f64.add (local.get $s) (f64.floor (local.get $v))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (local.get $s)))`, 'f64.floor'), [0, 127.5, false, false], 'a number the collection forwards into itself keeps its interval')
  is(read(`(module (func $f (param $x f64) (result f64) (local $t i32)
    (if (result f64)
      (if (result i32) (local.tee $t (f64.ne (local.get $x) (local.get $x)))
        (then (local.get $t)) (else (f64.gt (local.get $x) (f64.const 700))))
      (then (local.get $x))
      (else (if (result f64) (f64.lt (local.get $x) (f64.const -700)) (then (f64.const 0))
        (else (f64.trunc (local.get $x))))))))`, 'f64.trunc'), [-700, 700, false, false], 'a NaN test saved for the arm of an `||` leaves a number')
})

test('int-range: a sum is NaN only of two opposite infinities, a difference of two alike', () => {
  // (x == x holds: x is a Number that is no NaN, of any magnitude)
  const read = (expr) => {
    const ir = parseWat(`(module (func $f (param $x f64) (param $y f64) (result f64)
      (if (result f64) (i32.and (f64.eq (local.get $x) (local.get $x)) (f64.eq (local.get $y) (local.get $y)))
        (then (f64.trunc ${expr})) (else (f64.const 0)))))`)
    const fn = ir[1], find = n => !Array.isArray(n) ? null : n[0] === 'f64.trunc' ? n : n.reduce((r, c) => r ?? find(c), null)
    return intRanges(fn, 4)?.av.get(find(fn)[1])?.nan
  }
  is(read('(f64.add (local.get $x) (f64.const 1))'), false, 'an infinity and a finite number: no NaN')
  is(read('(f64.sub (f64.const 1) (local.get $x))'), false, 'a finite number less an infinity: no NaN')
  is(read('(f64.add (local.get $x) (local.get $y))'), true, 'two infinities of opposite signs make a NaN')
  is(read('(f64.sub (local.get $x) (local.get $y))'), true, 'two infinities of one sign make a NaN')
  is(read('(f64.mul (local.get $x) (f64.const 0.5))'), true, 'an infinity times zero, the product left as it was')
})

// A sign as a word, `-(n & 1) | 1` (decode-alac's residual): an `or` with a word that may
// be negative is negative where either is, and then no lower than it; two words within
// [-2^k, 2^k) agree in every bit from k up, so their `xor` stays there. The walk's
// interval against every pair of operand values, then the product the sign bounds:
// stored to a typed array, a word multiply, whether the sign is a local (the walk's,
// optimize/int-range.js) or formed in place (the ring's leaf, ir/numeric.js wordMag),
// and a loop of it lifts to words; returned as a Number, its -0 kept.
test('int-range: an or or xor of words that may be negative', () => {
  const span = ([lo, hi]) => `(i32.add (i32.const ${lo}) (i32.rem_u (local.get $x) (i32.const ${hi - lo + 1})))`
  const read = (op, a, b) => {
    const fn = parseWat(`(module (func $f (param $x i32) (result f64) (f64.convert_i32_s (${op} ${a} ${b}))))`)[1]
    const v = intRanges(fn, 4)?.av.get(fn[4][1])
    return v ? [v.lo, v.hi] : null
  }
  is(read('i32.or', '(i32.sub (i32.const 0) (i32.and (local.get $x) (i32.const 1)))', '(i32.const 1)'), [-1, 1], 'a sign as a word is -1 or 1')
  const spans = [[-8, -1], [-5, 6], [-1, 0], [0, 7], [1, 1], [-3, -3], [2, 9], [-16, 15], [-2147483648, -2147483630], [2147483630, 2147483647]]
  for (const op of ['i32.or', 'i32.xor']) for (const a of spans) for (const b of spans) {
    const r = read(op, span(a), span(b))
    let lo = Infinity, hi = -Infinity
    for (let x = a[0]; x <= a[1]; x++) for (let y = b[0]; y <= b[1]; y++) {
      const v = op === 'i32.or' ? x | y : x ^ y
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
    ok(r && r[0] <= lo && hi <= r[1], `${op} of [${a}] and [${b}]: [${lo}, ${hi}] within [${r}]`)
  }
  const src = `export let f = (n) => {
    const a = new Int32Array(n), pc = new Int32Array(n)
    for (let i = 0; i < n; i++) a[i] = i * 7 - 50
    for (let i = 0; i < n; i++) {
      let nd = a[i] + (i & 3)
      let mult = -(nd & 1) | 1
      pc[i] = (nd + 1 >> 1) * mult
    }
    let s = 0
    for (let i = 0; i < n; i++) s = s * 31 + pc[i] | 0
    return s
  }
  export let g = (x) => (x + 1 >> 1) * (-(x & 1) | 1)`
  for (const optimize of ownedLevels(false, true, 2, 3, 'size')) {
    const built = jzWat(src, { optimize })
    for (const n of [0, 1, 7, 1000]) agree(built, 'f', [n])
    for (const x of [-1, 0, 1, 2, -2, 2147483647, -2147483648]) {
      const g = built.fresh().exports.g
      ok(Object.is(g(x), (x + 1 >> 1) * (-(x & 1) | 1)), `g(${x}): the product a Number reads keeps its zero's sign`)
    }
    if (optimize !== false) {
      const f = built.wat.match(/\(func \$f[\s\S]*?(?=\n {2}\(func|\n {2}\(export|$)/)[0]
      ok(/i32\.mul/.test(f) && !/f64\.convert_i32_s\s*\(i32\.or/.test(f), 'the stored product is a word multiply')
    }
  }
  const ring = `const w = new Int32Array(64), out = new Int32Array(64)
  export let v = (s) => {
    for (let i = 0; i < 64; i++) w[i] = (i << 26) ^ s
    for (let i = 0; i < 64; i++) { const n = w[i]; out[i] = (n + 1 >> 1) * (-(n & 1) | 1) }
    let h = 0
    for (let i = 0; i < 64; i++) h = h * 31 + out[i] | 0
    return h
  }
  export let h = (x, y) => ((x + 1 >> 1) * (-(y & 1) | 1)) | 0
  export let k = (x, y) => ((x >> 20) * ((x & 7) ^ -(y & 3))) | 0
  export let m = (x, y) => ((x >> 1) * ((x | y) >> 29)) | 0`
  const X = [0, 1, -1, 2, -2, 7, -7, 1023, -1024, 2147483647, -2147483648, 1 << 30, -(1 << 30), 123456789, -987654321, 0.5, NaN]
  for (const optimize of ownedLevels(false, true, 2, 3, 'size')) {
    const built = jzWat(ring, { optimize }), want = oracle(ring), got = built.fresh().exports
    for (const s of [0, 1, -1, 7, 2147483647, -2147483648, 65537]) is(got.v(s), want.v(s), `v(${s})`)
    for (const name of ['h', 'k', 'm']) {
      let same = true
      for (const x of X) for (const y of X) same &&= Object.is(got[name](x, y), want[name](x, y))
      ok(same, `${name} agrees with Node on every pair`)
    }
    const fn = name => built.wat.match(new RegExp(`\\(func \\$${name}[\\s\\S]*?(?=\\n {2}\\(func|\\n {2}\\(export|$)`))[0]
    ok(!/f64x?2?\.mul/.test(fn('v')) && !/f64\.mul/.test(fn('h')), 'a sign formed in place multiplies as a word, in a loop and alone')
  }
})

test('int-narrow: a Number names no memory a call made, where the store asks', () => {
  // (the speculated copy of a loop knows the element a Number: its sum is one, and the store asks nothing)
  const src = `(module
    (func $__esc_new (param $v f64) (result i32) (i32.eqz (f64.eq (local.get $v) (local.get $v))))
    (func $f (export "f") (param $x f64) (result i32)
      (if (result i32) (f64.eq (local.get $x) (local.get $x))
        (then (call $__esc_new (f64.add (local.get $x) (f64.const 1))))
        (else (i32.const 2)))))`
  const ir = parseWat(src), fn = ir.find(n => n[0] === 'func' && n[1] === '$f')
  const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  narrowInts(fn)
  ok(!JSON.stringify(fn).includes('$__esc_new'), 'the question is answered: no call')
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  for (const x of [0, -0, 1, -1.5, 2 ** 60, Infinity, -Infinity, NaN]) is(after(x), before(x), `x=${x}`)
})

test('int-narrow: a store\'s helper is not called for a Number', () => {
  // (a store asks first whether its value is a number, then the one call that asks the rest and lowers the flag,
  // module/core.js `__esc_put`: where the ranges prove the number, the test and the call go)
  const src = `(module
    (global $n (mut i32) (i32.const 0))
    (func $__esc_put (param $v f64) (param $r f64) (global.set $n (i32.add (global.get $n) (i32.const 1))))
    (func $f (export "f") (param $x f64) (param $r f64) (result i32)
      (local $v f64)
      (global.set $n (i32.const 0))
      (if (f64.eq (local.get $x) (local.get $x))
        (then (local.set $v (f64.add (local.get $x) (f64.const 1))) (if (f64.ne (local.get $v) (local.get $v)) (then (call $__esc_put (local.get $v) (local.get $r)))))
        (else (if (f64.ne (local.get $x) (local.get $x)) (then (call $__esc_put (local.get $x) (local.get $r))))))
      (global.get $n)))`
  const ir = parseWat(src), fn = ir.find(n => n[0] === 'func' && n[1] === '$f')
  narrowInts(fn)
  is((JSON.stringify(fn).match(/\$__esc_put/g) ?? []).length, 1, 'the call for a value proven a Number is gone, the one for what may be none stays')
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  is([after(1.5, 0), after(-0, 0), after(Infinity, 0), after(NaN, 0)], [0, 0, 0, 1], 'a Number asks nothing; NaN, which a pointer\'s bits read as, is asked')
})

test('int-narrow: nested fast loops reuse the established Number bound', () => {
  const source = `export function f(n) { let s=0
    for(let i=0;i<n;i++) for(let j=0;j<n;j++) s=(s+i)|0
    return s }`
  shapes(source, text => {
    const loops = []
    const walk = n => { if (!Array.isArray(n)) return; if (n[0] === 'loop') loops.push(n); n.forEach(walk) }
    walk(parseWat(text))
    const nested = n => Array.isArray(n) && (n[0] === 'loop' || n.some(nested))
    ok(loops.some(loop => loop.some(nested) && !/"(?:f64\.(?:lt|le|gt|ge)|i64\.(?:lt|le|gt|ge)_s)"/.test(JSON.stringify(loop))),
      'a nested integer fast path repeats no Number or wide-integer bound guards')
  })
  const actual = run(source), expected = oracle(source)
  for (const n of [0, 0, 1, 4, 3.5, -0, -1, NaN, 7, 0, 4])
    is(actual.f(n), expected.f(n), `the guarded path and Number fallback agree for ${n}`)
})

test('int-narrow: nested guarded loops retain wide bounds and final counter values', () => {
  const source = `export function f(n) { let i=0,j=0,sum=0,steps=0
    for(;i<n;i++) {
      for(j=0;j<n;j++) { sum=(sum+i+j)|0; steps++; if(j===2)break }
      if(i===2)break
    }
    return [sum,steps,i,j,n]
  }`
  const expected = oracle(source)
  for (const optimize of ownedLevels(0, 1, 2, 3, 'size')) {
    const actual = run(source, { optimize })
    for (const n of [0,0,4,3.5,0.5,-0,-1,NaN,2147483647,2147483648,2 ** 32 + 0.5,2 ** 52,Infinity,-Infinity,4,0])
      is(actual.f(n), expected.f(n), `O${optimize}: A → A → changed bound → A, ${n}`)
  }
})

test('int-narrow: removing selected bits closes a signed-word recurrence', () => {
  for (const saved of [false, true]) for (const commuted of [false, true]) {
    const word = '(i32.trunc_sat_f64_s (local.get $v))'
    const mask = `(i32.and ${commuted ? '(local.get $mask)' : word} ${commuted ? word : '(local.get $mask)'})`
    const ir = parseWat(`(module (func $f (export "f") (param $x i32) (param $mask i32) (param $n i32)
      (result f64) (local $v f64) (local $bits i32) (local $i i32)
      (local.set $v (f64.convert_i32_s (local.get $x)))
      (block $done (loop $again
        (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
        ${saved ? `(local.set $bits ${mask})` : ''}
        (local.set $v (f64.sub (local.get $v) (f64.convert_i32_s ${saved ? '(local.get $bits)' : mask})))
        (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $again))) (local.get $v)))`)
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    const fn = ir.find(n => n[0] === 'func')
    narrowInts(fn)
    ok(fn.some(n => n[0] === 'local' && n[1] === '$v' && n[2] === 'i32'), 'the recurrence has a proved complete signed-word hull')
    ok(!JSON.stringify(fn).includes('f64.sub'), 'bit removal computes in an integer register')
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const x of [0, 0, 1, -1, 2147483647, -2147483648, -2147483647, 0x55555555])
      for (const mask of [0, 1, -1, -2147483648, 0x55555555]) for (const n of [0, 1, 3])
        is(after(x, mask, n), before(x, mask, n), `saved=${saved}, commuted=${commuted}: ${x}, ${mask}, ${n}`)
  }
})

test('int-narrow: bit removal preserves wide inputs, zero signs and changed reads', () => {
  const sources = [
    `export function f(x,m) { return x - (x & m) }`,
    `export function f(x,m) { const b = x & -x; return x - b }`,
    `export function f(k,m) { let x=k|0; return [x - ((x=7) & x), x] }`,
    `export function f(k,m) { let x=k|0; const b=x&(x=7); x=x-b; return x }`,
    `export function f(k,m) { let x=k|0; const b=x&((x=-2147483648),1); x=x-b; return x }`,
    `export function f(k,m) { let x=k|0, b=x&m; x=2147483647; x=x-b; return x }`,
    `export function f(k,m) { let x=k|0, b=0; if(m) b=x&m; x=x-b; return x }`,
    `export function f(k,m) { let x=k|0, events=0; const mask=()=>{events++;x=7;return m};
      const b=x&mask(); return [x-b, events, x] }`,
  ]
  for (const src of sources) {
    const host = oracle(src).f
    for (const optimize of ownedLevels(0, 1, 2, 3, 'size')) {
      const f = run(src, { optimize: { level: optimize, sourceInline: false } }).f
      for (const [x, mask] of [[0,0], [0,0], [-0,-1], [1,-1], [-1,1], [2147483647,-1], [-2147483648,7],
        [2147483648,-1], [-2147483649,1], [4294967296,-1], [0.5,1], [NaN,1], [Infinity,1], [-Infinity,-1], [0,0]])
        is(f(x,mask), host(x,mask), `O${optimize}: ${x}, ${mask}`)
    }
  }
})

test('int-narrow: a shared subtraction node does not acquire another occurrence\'s mask', () => {
  const ir = parseWat(`(module (func $f (export "f") (param $x i32) (result f64) (local $v f64) (local $bits i32)
    (local.set $v (f64.convert_i32_s (local.get $x)))
    (block (result f64)
      (local.set $bits (i32.and (i32.trunc_sat_f64_s (local.get $v)) (i32.const 1)))
      (local.set $v (f64.sub (local.get $v) (f64.convert_i32_s (local.get $bits))))
      (local.set $v (f64.const -2147483648)) (local.set $bits (i32.const 1))
      (local.set $v (f64.sub (local.get $v) (f64.convert_i32_s (local.get $bits))))
      (local.get $v))))`)
  const fn = ir.find(n => n[0] === 'func'), block = fn.find(n => n[0] === 'block')
  block[6] = block[3] // identical node, distinct occurrences with different preceding writes
  const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  narrowInts(fn)
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  for (const x of [0,0,1,-1,2147483647,-2147483648,0])
    is(after(x), before(x), 'the later occurrence preserves -2147483649')
})

test('int-narrow: low-bit scans retain exact iteration counts and source effects', () => {
  const src = `function scan(k) {
    let x=k|0, count=0, checksum=0
    while(x!==0) { const b=x&-x; x=x-b; count++; checksum=(checksum^b)|0 }
    return [count, checksum, x]
  }
  export function f(k) { return scan(k) }`
  const host = oracle(src).f
  for (const optimize of ownedLevels(0, 1, 2, 3, 'size')) {
    const f = run(src, { optimize: { level: optimize, sourceInline: false } }).f
    for (const k of [0,0,1,7,-1,-2147483648,2147483647,0x55555555,0xaaaaaaaa,0])
      is(f(k), host(k), `O${optimize}: zero-work / A → A → B → A, ${k}`)
  }
})

test('int-narrow: decided readback guards retain saved values and operand order', () => {
  const comparisons = [
    '(f64.eq (f64.convert_i32_s (local.tee $saved (call $tick (local.get $x)))) (f64.convert_i32_s (local.get $saved)))',
    '(f64.ne (f64.convert_i32_u (local.tee $saved (call $tick (local.get $x)))) (f64.convert_i32_u (local.get $saved)))',
    '(i32.eq (local.tee $saved (call $tick (local.get $x))) (local.get $saved))',
    '(i32.lt_s (i32.and (call $tick (i32.const 1)) (i32.const 255)) (i32.add (i32.and (call $tick (i32.const 2)) (i32.const 255)) (i32.const 512)))',
  ]
  for (const cmp of comparisons) {
    const ir = parseWat(`(module (global $events (mut i32) (i32.const 0))
      (func $tick (param $v i32) (result i32)
        (global.set $events (i32.add (i32.mul (global.get $events) (i32.const 10)) (local.get $v))) (local.get $v))
      (func $f (export "f") (param $x i32) (result i32) (local $saved i32) (local $answer i32)
        (global.set $events (i32.const 0)) (local.set $answer ${cmp})
        (i32.add (i32.mul (local.get $answer) (i32.const 10)) (local.get $saved)))
      (func (export "events") (result i32) (global.get $events)))`)
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports
    const fn = ir.find(n => n[0] === 'func' && n[1] === '$f')
    narrowInts(fn)
    ok(!JSON.stringify(fn).includes(cmp.slice(1, cmp.indexOf(' '))), 'the decided comparison is removed')
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports
    for (const x of [0, 0, 1, -1, 2147483647, -2147483648, 0]) {
      is(after.f(x), before.f(x), 'saved tee value survives A → A → B → A')
      is(after.events(), before.events(), 'each operand executes once in order')
    }
  }
})

test('int-narrow: reciprocal guards distinguish positive, negative and unknown zero', () => {
  const denominators = [
    ['i32', '(f64.convert_i32_s (i32.and (local.get $x) (i32.const 7)))', true],
    ['f64', '(local.get $x)', false],
    ['f64', '(local.tee $copy (local.get $x))', false],
    ['f64', '(f64.neg (f64.abs (local.get $x)))', false],
  ]
  for (const [type, denominator, decided] of denominators) {
    const ir = parseWat(`(module (func $f (export "f") (param $x ${type}) (result i32) (local $copy f64)
      (f64.gt (f64.div (f64.const 1) ${denominator}) (f64.const 0))))`)
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    const fn = ir.find(n => n[0] === 'func')
    narrowInts(fn)
    is(JSON.stringify(fn).includes('f64.gt'), !decided, 'only a proved positive reciprocal loses its predicate')
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const x of [0, 0, -0, 1, -1, 0.25, -0.25, Number.MIN_VALUE, -Number.MIN_VALUE, 2147483647, -2147483648, Infinity, -Infinity, NaN, 0])
      is(after(x), before(x), `zero sign, finite boundary and nonfinite input: ${x}`)
  }
})

test('int-narrow: interval division retains an interior zero divided by zero', () => {
  const ir = parseWat(`(module (func $f (export "f") (param $x i32) (param $y i32) (result i32) (local $v f64)
    (f64.eq (local.tee $v (f64.div (f64.convert_i32_s (local.get $x))
      (f64.convert_i32_s (i32.and (local.get $y) (i32.const 7))))) (local.get $v))))`)
  const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  narrowInts(ir.find(n => n[0] === 'func'))
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  for (const [x, y] of [[0, 0], [0, 0], [-1, 0], [1, 0], [0, 1], [-1, 7], [1, 7], [2147483647, 1], [-2147483648, 0], [0, 0]])
    is(after(x, y), before(x, y), `interior zero, endpoints and reuse: ${x}/${y & 7}`)
})

test('int-narrow: an interior quotient may underflow to negative zero', () => {
  const ir = parseWat(`(module (memory 1) (func $f (export "f") (param $x f64) (result f64)
    (i32.store8 (i32.const 0) (i32.const 0)) (i32.store8 (i32.const 1) (i32.const -1))
    (if (result f64) (i32.and (f64.ge (local.get $x) (f64.const 0)) (f64.le (local.get $x) (f64.const 2)))
      (then (f64.add (f64.mul (f64.convert_i32_s (i32.load8_s (i32.const 0)))
        (f64.convert_i32_s (i32.load8_s (i32.const 1))))
        (f64.div (f64.sub (local.get $x) (f64.const 1)) (f64.const 1e308))))
      (else (local.get $x)))))`)
  const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  narrowInts(ir.find(n => n[0] === 'func'))
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  for (const x of [1 - Number.EPSILON / 2, 1 - Number.EPSILON / 2, 0, 1, 2, 1 + Number.EPSILON, NaN, -0])
    ok(Object.is(after(x), before(x)), `the sum retains its zero sign: ${x}`)
})

test('int-narrow: finite word guards reject special exponents without rejecting floats', () => {
  for (const type of ['i32', 'f64']) for (const mask of [null, '0x7FF0000000000000', '0xFFF0000000000000']) {
    const value = type === 'i32' ? '(f64.convert_i32_s (local.get $x))' : '(local.get $x)'
    const bits = `(i64.reinterpret_f64 ${value})`
    const ir = parseWat(`(module (func $f (export "f") (param $x ${type}) (result i32)
      (i64.eq ${mask ? `(i64.and ${bits} (i64.const ${mask}))` : bits}
        (i64.const ${mask ?? '0x7FF8000000000000'}))))`)
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    const fn = ir.find(n => n[0] === 'func')
    narrowInts(fn)
    is(JSON.stringify(fn).includes('i64.eq'), type !== 'i32', 'only the finite word excludes every special exponent')
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const x of [0, 0, -0, 1, -1, 2147483647, -2147483648, Infinity, -Infinity, NaN, 0])
      is(after(x), before(x), `special bits, type ${type}, mask ${mask}, value ${x}`)
  }
})

test('int-narrow: late word guards preserve recursive values across reuse', () => {
  const src = `function count(n) {
    if (n <= 0) return 1
    let s = 0, i = 0
    while (i < n) { s += count(n - 1 - i); i++ }
    return s & 0x3ffffff
  }
  export function value(k) { return count(k & 7) }`
  const host = oracle(src).value
  for (const optimize of ownedLevels(0, 1, 2, 3, 'size')) {
    const f = run(src, { optimize: { level: optimize, sourceInline: false } }).value
    for (const x of [0, 0, 1, 7, 3, -1, 2147483647, -2147483648, 0])
      is(f(x), host(x), `O${optimize}: recursive zero-work / A → A → B → A, ${x}`)
  }
})

test('int-narrow: constant comparisons retain traps and later operand writes', () => {
  for (const value of [
    '(i32.load8_u (local.get $x))',
    '(i32.and (i32.div_s (i32.const 1) (local.get $x)) (i32.const 255))',
    '(i32.and (i32.rem_s (i32.const 1) (local.get $x)) (i32.const 255))',
    '(i32.and (i32.trunc_f64_s (f64.div (f64.const 1) (f64.convert_i32_s (local.get $x)))) (i32.const 255))',
  ]) {
    const ir = parseWat(`(module (memory 1) (func $f (export "f") (param $x i32) (result i32)
      (i32.eq ${value} (i32.const 256))))`)
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(ir.find(n => n[0] === 'func'))
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    const bad = value.includes('load') ? 65536 : 0
    throws(() => before(bad), WebAssembly.RuntimeError, 'original traps')
    throws(() => after(bad), WebAssembly.RuntimeError, 'decided comparison retains the trap')
    is(after(1), before(1), 'successful call after trap')
  }
  const conditional = parseWat(`(module (memory 1) (func $f (export "f") (param $x i32) (result i32)
    (i32.eq (if (result i32) (local.get $x)
      (then (i32.load8_u (i32.const 65536))) (else (i32.const 0))) (i32.const 256))))`)
  narrowInts(conditional.find(n => n[0] === 'func'))
  const f = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(conditional))).exports.f
  is(f(0), 0, 'untaken conditional load does not trap')
  throws(() => f(1), WebAssembly.RuntimeError, 'taken conditional load still traps')
  is(f(0), 0, 'zero-work call after trap')
  for (const type of ['i32', 'f64']) {
    const cv = x => type === 'i32' ? `(f64.convert_i32_s ${x})` : x
    const ir = parseWat(`(module (func $f (export "f") (param $x ${type}) (param $y ${type}) (result i32)
      (f64.eq ${cv('(local.get $x)')} ${cv('(local.tee $x (local.get $y))')})))`)
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(ir.find(n => n[0] === 'func'))
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const [x, y] of [[0, 0], [0, 1], [1, 0], [-0, 0], [NaN, NaN], [Infinity, Infinity], [2147483647, -2147483648]])
      is(after(x, y), before(x, y), 'a later assignment is not a read of the saved value')
  }
})

// A counter whose reads are mostly f64 stays f64; its bound narrowed only for the
// comparison would truncate the counter on every pass, where the f64 form converts
// nothing (alac's `while (c < numSamples)` in a specialized copy).
test('int-narrow: a comparison with an f64 counter keeps the f64 form of its bound', () => {
  const ir = parseWat(`(module (func $f (export "f") (param $n f64) (param $x f64) (result f64)
    (local $ns f64) (local $c f64) (local $s f64)
    (if (i32.eqz (i32.and (f64.ge (local.get $n) (f64.const 0)) (f64.le (local.get $n) (f64.const 1000000))))
      (then (return (f64.const -1))))
    (local.set $ns (f64.trunc (local.get $n)))
    (block $out (loop $l
      (br_if $out (i32.eqz (f64.lt (local.get $c) (local.get $ns))))
      (local.set $s (f64.add (local.get $s) (f64.mul (local.get $c) (local.get $x))))
      (local.set $s (f64.add (local.get $s) (f64.div (local.get $c) (local.get $x))))
      (local.set $s (f64.sub (local.get $s) (f64.mul (local.get $c) (f64.const 0.5))))
      (local.set $c (f64.add (local.get $c) (f64.const 1)))
      (br $l)))
    (local.get $s)))`)
  const fn = ir.find(n => n[0] === 'func')
  const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  narrowInts(fn)
  const text = JSON.stringify(fn)
  ok(text.includes('["f64.lt",["local.get","$c"],["local.get","$ns"]]'), 'the bound stays f64 beside the f64 counter')
  ok(!text.includes('"i64.trunc_sat_f64_s",["local.get","$c"]'), 'the counter is not truncated on every pass')
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  for (const [n, x] of [[0, 1], [5, 3], [5.5, 0.25], [-1, 1], [NaN, 1], [1000000, 2], [17, -0]])
    ok(Object.is(after(n, x), before(n, x)), `the counted sum agrees at ${n}, ${x}`)
})

test('int-narrow: bounded products narrow only when their sum erases zero sign', () => {
  for (const [loadA, loadB, fits] of [['8_s', '8_s', true], ['16_s', '16_u', true], ['16_u', '16_u', false]]) {
    const product = `(f64.mul (f64.convert_i32_s (i32.load${loadA} (i32.const 0)))
      (f64.convert_i32_s (i32.load${loadB} (i32.const 4))))`
    for (const [other, safe] of [['(f64.const 0)', true], ['(f64.const -0)', false],
      ['(local.get $z)', false], ['(f64.abs (local.get $z))', false],
      ['(f64.abs (f64.convert_i32_s (local.get $x)))', true]]) for (const left of [false, true]) {
      const src = `(module (memory 1)
        (func $f (export "f") (param $x i32) (param $y i32) (param $z f64) (result f64)
          (i32.store (i32.const 0) (local.get $x)) (i32.store (i32.const 4) (local.get $y))
          (f64.add ${left ? other : product} ${left ? product : other})))`
      const ir = parseWat(src), fn = ir.find(n => n[0] === 'func')
      const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
      narrowInts(fn)
      is(JSON.stringify(fn).includes('i32.mul'), fits && safe, `${loadA}/${loadB}, ${other}, left=${left}`)
      const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
      for (const [x, y] of [[0, -1], [-1, 0], [0, 0], [-128, 127], [-32768, 65535], [65535, 65535]])
        for (const z of [-0, 0, -1, 1, NaN, Infinity, -Infinity])
          ok(Object.is(after(x, y, z), before(x, y, z)), 'exact Number result, including both zero signs')
    }
    const ir = parseWat(`(module (memory 1) (func $f (export "f") (result f64) ${product}))`)
    narrowInts(ir.find(n => n[0] === 'func'))
    ok(!JSON.stringify(ir).includes('i32.mul'), 'a bare product retains its potentially observable zero sign or wide magnitude')
  }
})

// `x == x ? sum : other`, x a number that is never NaN: the sum. Its integer form was refused for the arm
// never taken, and the sum computed as a float and truncated.
test('int-narrow: a conditional whose test is decided is its arm, as an integer too', () => {
  for (const [cmp, first] of [['f64.eq', true], ['f64.ne', false]]) {
    const sum = '(f64.add (f64.mul (f64.convert_i32_s (local.get $x)) (f64.const 3)) (f64.convert_i32_s (local.get $y)))', other = '(call $other (f64.const 0.5))'
    const ir = parseWat(`(module (global $events (mut i32) (i32.const 0))
      (func $tick (param $v i32) (result i32) (global.set $events (i32.add (global.get $events) (i32.const 1))) (local.get $v))
      (func $other (param $v f64) (result f64) (local.get $v))
      (func $f (export "f") (param $x i32) (param $y i32) (result i32) (local $n f64) (local $b f64)
        (local.set $b (if (result f64) (${cmp} (local.tee $n (f64.convert_i32_s (call $tick (local.get $x)))) (local.get $n))
          (then ${first ? sum : other}) (else ${first ? other : sum})))
        (i32.wrap_i64 (i64.trunc_sat_f64_s (local.get $b))))
      (func (export "events") (result i32) (global.get $events)))`)
    const fn = ir.find(n => n[0] === 'func' && n[1] === '$f')
    narrowInts(fn)
    const text = JSON.stringify(fn)
    ok(!text.includes('trunc_sat') && !text.includes('$other'), `${cmp}: no float is truncated, and the arm never taken is gone`)
    const { f, events } = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports
    let k = 0
    for (const [x, y] of [[0, 0], [5, -7], [-3, 2], [2147483647, 2147483647], [-2147483648, -1]]) is([f(x, y), events()], [Number(BigInt.asIntN(32, BigInt(x) * 3n + BigInt(y))), ++k], `${cmp}: f(${x}, ${y})`)
  }
})

test('int-narrow: NaN written to a local every read truncates is its zero, as the value of the write too', () => {
  const ir = parseWat(`(module (func $f (export "f") (param $i i32) (param $j f64) (result i32) (local $a i32) (local $c f64)
      (local.set $c (f64.convert_i32_u (i32.shr_u (i32.wrap_i64 (i64.trunc_sat_f64_s (local.get $j))) (local.get $i))))
      (if (i32.gt_s (local.get $i) (i32.const 3)) (then
        (local.set $a (i32.add (i32.const 5) (i32.wrap_i64 (i64.trunc_sat_f64_s (local.tee $c (f64.const nan))))))))
      (i32.add (i32.mul (local.get $a) (i32.const 31)) (i32.wrap_i64 (i64.trunc_sat_f64_s (local.get $c))))))`)
  narrowInts(ir[1])
  ok(!JSON.stringify(ir).includes('"$c","f64"'), 'the local is an integer')
  const { f } = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports
  for (const [i, j] of [[0, 9], [3, -1], [4, 77], [31, -5]]) is(f(i, j), i > 3 ? 155 : j >>> i | 0, `f(${i}, ${j})`)
  const src = `export const f = (i, j) => { let a = null, c = j; c >>>= i; a = c = NaN; return (a | 0) + ':' + i }`
  for (const optimize of levels(0, 2, 'size', 'speed')) is(run(src, { optimize }).f(3, 5), '0:3', `${optimize}`)
})

test('int-narrow: a fraction past a word, every read of its name truncating, is its integer', () => {
  for (const v of ['10000000000.5', '-10000000000.5', '4294967296.25', '2147483648.5', '-4294967297.75', '4503599627370495.5', '-0.5', '1e15']) {
    const src = `let m = 1\nexport const f = (c) => { m = ${v}; for (let i = 0; i < c; i++) m = i > 1 ? ${v} : m ^ i; return m | 0 }`, ref = oracle(src).f
    for (const optimize of levels(0, 2, 'size', 'speed')) { const { f } = run(src, { optimize }); for (const c of [0, 1, 2, 3]) is(f(c), ref(c), `${v}, ${c} rounds at ${optimize}`) }
  }
})

test('int-narrow: a narrowed sum evaluates its operands once in order', () => {
  for (const left of [false, true]) {
    const other = '(f64.convert_i32_s (call $tick (i32.const 3)))'
    const product = `(f64.mul
      (f64.convert_i32_s (i32.load8_s (call $tick (i32.const 1))))
      (f64.convert_i32_s (i32.load8_s (call $tick (i32.const 2)))))`
    const ir = parseWat(`(module (memory 1) (global $events (mut i32) (i32.const 0))
      (func $tick (param $v i32) (result i32)
        (global.set $events (i32.add (i32.mul (global.get $events) (i32.const 10)) (local.get $v))) (local.get $v))
      (func $f (export "f") (param $x i32) (param $y i32) (result f64)
        (global.set $events (i32.const 0))
        (i32.store8 (i32.const 1) (local.get $x)) (i32.store8 (i32.const 2) (local.get $y))
        (f64.add ${left ? other : product} ${left ? product : other}))
      (func (export "events") (result i32) (global.get $events)))`)
    const fn = ir.find(n => n[0] === 'func' && n[1] === '$f')
    narrowInts(fn)
    ok(JSON.stringify(fn).includes('i32.mul'), 'the product narrows even with effectful addresses')
    const run = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports
    for (const [x, y] of [[0, -1], [0, -1], [-3, 7], [127, -128], [0, -1]]) {
      is(run.f(x, y), 3 + x * y, 'A → A → B → A values')
      is(run.events(), left ? 312 : 123, 'each operand executes once, in source order')
    }
  }
})

test('int-narrow: an index made of an element, its remainders and its quotient', () => {
  const src = `export function f(n) {
  const table = new Int32Array(64)
  for (let i = 0; i < 64; i++) table[i] = i % 5 ? (i * 7 + n) | 0 : 0
  let s = 0
  for (let slot = 0; slot < 64; slot++) {
    if (table[slot]) {
      const edge = table[slot] - 1
      const edgeEnd = edge - edge % 3 + (edge + 1) % 3
      s += edgeEnd * 3 + (edge / 3 | 0) + (edge / -7 | 0)
    }
  }
  return s
}`
  shapes(src, w => {
    ok(count(w, 'i32.rem_s') + count(w, 'i64.rem_s') >= 2, 'the remainders are the integers\'')
    ok(count(w, 'i32.div_s') + count(w, 'i64.div_s') >= 2, 'the quotients are the integers\'')
    ok(count(w, 'f64.div') === 0, 'no division is left in f64')
  })
  const srcBuilt = jzWat(src)
  for (const n of ARGS) agree(srcBuilt, 'f', [n])
})

test('int-narrow: a product of an element past the i32 range', () => {
  const src = `export function f(n) {
  const a = new Int32Array(4), v = new Int32Array(16)
  a[0] = 2147483647; a[1] = -2147483648; a[2] = n; a[3] = 65536
  for (let i = 0; i < 16; i++) v[i] = i * i - 40
  let s = 0
  for (let i = 0; i < 4; i++) {
    const f = a[i], base = f * 3, corner = base + 2
    s = s * 3 + (corner > 4294967296 ? 1 : 0) + (base === f + f + f ? 2 : 0) + v[(corner % 16 + 16) % 16]
  }
  return s
}`
  shapes(src, w => ok(count(w, 'i64.mul') + count(w, 'i64.add') >= 1, 'the product is carried in i64'))
  const srcBuilt = jzWat(src)
  for (const n of ARGS) agree(srcBuilt, 'f', [n])
})

test('int-narrow: the zero of a negative remainder keeps its sign where a division reads it', () => {
  const src = `export function f(n) {
  const a = new Int32Array(8)
  for (let i = 0; i < 8; i++) a[i] = i * 3 - n
  let s = 0, m = 0
  for (let i = 0; i < 8; i++) {
    const b = a[i] * 3 + 3, r = b % 3
    const q = 1 / r
    s += q === -Infinity ? 1 : q === Infinity ? 100 : 10000
    m += (b + 7) % 5
  }
  return s * 1000 + m
}`
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 3, 4, 9, 12, 21, 100, -6]) agree(srcBuilt, 'f', [n])
})

test('int-narrow: a remainder by a loop\'s own bound is the integers\' where the counter starts at 0 or above', () => {
  // `i < n` with `i` no less than 0 leaves `n` 1 or more in the body: a divisor that is no zero
  // under a dividend that is no negative, so the remainder is no NaN and keeps no sign of its own
  // (src/compile/flow-types.js refineIntCompareRange: a word bounded by the end of another word)
  const src = `export function f(n) {
  n = n | 0
  const a = new Int32Array(16)
  let t = 0
  for (let rep = 0; rep < 9; rep++) for (let i = 0; i < n; i++) { t = (t + (i * 7 + rep) % n) | 0; a[i & 15] = (i * 5 + rep) % n }
  return t * 31 + a[3]
}`
  shapes(src, w => {
    is(count(w, 'f64.copysign'), 0, 'no sign is kept for a dividend that is no negative')
    ok(count(w, 'i64.rem_s') + count(w, 'i32.rem_s') + count(w, 'i64.rem_u') + count(w, 'i32.rem_u') >= 2, 'the remainders are the integers\'')
  })
  const sizes = [0, 1, 2, 3, 5, 7, 16, 100, -1, -3, 0.5, NaN]
  const srcBuilt = jzWat(src)
  for (const n of sizes) agree(srcBuilt, 'f', [n])
  // where the test proves less, the remainder answers what JavaScript does: NaN by a bound that is 0, the sign of a zero
  const loose = {
    'a counter that starts below 0': `export function f(n) { n = n | 0; let s = 0; for (let i = -3; i < n; i++) s += (i + 5) % n; return s }`,
    'a bound the counter may equal': `export function f(n) { n = n | 0; let s = 0; for (let i = 0; i <= n; i++) s += 7 % n; return s }`,
    'a bound the body writes': `export function f(n) { n = n | 0; let s = 0; for (let i = 0; i < n; i++) { n = n - 1; s += 9 % n } return s }`,
    'a dividend below 0': `export function f(n) { n = n | 0; let s = 0; for (let i = 0; i < n; i++) s += 1 / ((i - 3) % n) > 0 ? 1 : 100; return s }`,
    'an unsigned bound': `export function f(n) { n = n >>> 0; let s = 0; for (let i = 0; i < n && i < 40; i++) s += (i * 3) % n; return s }`,
    'a while': `export function f(n) { n = n | 0; let s = 0, i = 0; while (i < n) { s += (i * 7 + 2) % n; i++ } return s }`,
    'two tests of an if': `export function f(n) { n = n | 0; let s = 0; for (let j = -2; j < 6; j++) { if (j >= 0 && j < n) s += (j + 9) % n; else s += 100 % n } return s }`,
    'a counter going down to a bound': `export function f(n) { n = n | 0; let s = 0; for (let i = 12; i > n; i--) s += (i * 3) % (n + 1) + 13 % n; return s }`,
    'a bound a call writes': `let m = 0
const cut = () => { m = 0 }
export function f(n) { m = n | 0; let s = 0; for (let i = 0; i < m; i++) { if (i === 2) cut(); s += 11 % m } return s }`,
  }
  for (const [what, loop] of Object.entries(loose)) {
    const built = jzWat(loop)
    for (const n of sizes) agree(built, 'f', [n], undefined, `${what} at ${n}`)
  }
})

test('int-narrow: minimum, maximum, magnitude and negation of integers', () => {
  const src = `export function f(n) {
  const a = new Int32Array(6)
  a[0] = n; a[1] = -2147483648; a[2] = 2147483647; a[3] = 0; a[4] = -n; a[5] = 7
  let h = 0
  for (let i = 0; i < 5; i++) {
    const lo = Math.min(a[i], a[i + 1]), hi = Math.max(a[i], a[i + 1])
    h = Math.imul(h ^ lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca6b)
    h = (h + Math.abs(lo) - -hi) | 0
  }
  return h
}`
  const srcBuilt = jzWat(src)
  for (const n of ARGS) agree(srcBuilt, 'f', [n])
})

test('int-narrow: a value that may pass 2^53 stays a number', () => {
  const src = `export function f(n) {
  const a = new Int32Array(2)
  a[0] = n
  let x = a[0] + 9007199254740000, s = 0
  for (let k = 0; k < 8; k++) {
    const y = x + 1
    s = s * 4 + (y === x ? 1 : 0) + (y - x)
    x = x + 300
  }
  return s + x % 1024
}`
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, -1, 7, 991, 992, 993, 1000, -100000, 2147483647, -2147483648]) agree(srcBuilt, 'f', [n])
})

test('int-narrow: a fraction truncated where it is read', () => {
  const src = `export function f(n) {
  const a = new Int32Array(8)
  for (let i = 0; i < 8; i++) a[i] = i * 5 - n
  let s = 0
  for (let i = 0; i < 8; i++) { const e = a[i] - 1, t = e / 3, k = t | 0; s = (s * 31 + k + (t * 2 | 0)) | 0 }
  return s
}`
  const srcBuilt = jzWat(src)
  for (const n of ARGS) agree(srcBuilt, 'f', [n])
})

test('int-narrow: a value that may be missing stays as it is', () => {
  const src = `export function f(n) {
  const a = new Int32Array(4)
  a[0] = 1; a[1] = 2; a[2] = 3; a[3] = 4
  let s = 0
  for (let i = 0; i < 6; i++) { const e = a[i + n] - 1; s += e % 3 === 0 ? 1 : e !== e ? 100 : 10 }
  return s
}`
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 2, 3, 5, 7, -1, -3, 16, 100]) agree(srcBuilt, 'f', [n])
})

test('int-narrow: a slot that holds any value is no number', () => {
  const src = `export let f = (n) => {
  let [x, y] = [, 7]
  let row = [n, undefined, null, 'a']
  let s = (x == null) + y
  for (let i = 0; i < 4; i++) s = s * 3 + (row[i] == null ? 1 : row[i] === n ? 2 : 0)
  return s
}`
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, -1, 0.5]) agree(srcBuilt, 'f', [n])
})

test('int-narrow: a word of flags stays a word', () => {
  const src = `export function f(n) {
  const flags = new Uint8Array(8), area = new Float32Array(8)
  for (let i = 0; i < 8; i++) area[i] = (i - n) / 4
  let s = 0
  for (let i = 0; i < 8; i++) {
    flags[i] = 4 | (area[i] > 0 ? 8 : 0)
    if (area[i] * area[i] > 0.2) flags[i] &= ~4
    s = s * 16 + flags[i]
  }
  return s
}`
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 3, 5, 9]) agree(srcBuilt, 'f', [n])
})

// Two values the emitter could not type compare through the runtime; two
// numbers compare as numbers do: -0 equals 0, NaN equals nothing, and a miss
// (undefined) equals another miss.
test('int-narrow: strict equality of values that are numbers where they are read', () => {
  const src = `export function f(n, at, other) {
  const a = new Float64Array(8), b = new Int32Array(8), c = new Float64Array(8)
  for (let i = 0; i < 8; i++) { a[i] = i % 3 === 0 ? -0 : i % 3 === 1 ? NaN : i * 0.5; b[i] = i % 3 === 0 ? 0 : i; c[i] = i % 3 === 2 ? i * 0.5 : i % 3 === 1 ? NaN : 0 }
  let same = 0, differ = 0
  for (let i = 0; i < n; i++) {
    const x = a[(i + at) & 15], y = c[(i + other) & 15], z = b[(i + at) & 15]
    if (x === y) same++
    else differ++
    if (z === x) same += 10
    if (y !== z) differ += 100
    if (x === undefined) same += 1000
  }
  return same * 1e6 + differ
}`
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 8, 16, 40]) for (const at of [0, 1, 5, 8]) for (const other of [0, 3, 9]) agree(srcBuilt, 'f', [n, at, other])
})

// A shift by a count that is not known leaves anything from the value down to
// zero; an assignment inside an operand is made before the operand after it.
test('int-narrow: a shift by a count the intervals do not know', () => {
  const src = `export function f(n, k) {
  let s = 0
  for (let i = 0; i < n; i++) {
    let x = i & 7
    const a = (x = 5) >>> x, b = x >>> (x = (i & 3)), c = (i + 40) >>> (k & 31), d = (x = 9) >> x, e = (x = 2) << x
    s = (s * 31 + a + b * 3 + c * 5 + d * 7 + e * 11 + x) | 0
    if ((x = 1) >>> x !== 0) s += 1000
    if ((i + 1000) >>> k > 3) s += 7
  }
  return s
}`
  const srcBuilt = jzWat(src)
  for (const n of [0, 5, 9, 20]) for (const k of [0, 1, 3, 33, -1]) agree(srcBuilt, 'f', [n, k])
})

// A number the intervals know is truthy where it is not zero: no call to the
// runtime's kind chain for a flag carried as an integer.
test('int-narrow: the truthiness of a number the intervals know', () => {
  const src = `export function f(n) {
  let split = false, total = 0
  for (let g = 0; g < n; g++) {
    for (let i = 0; i < 4 && !split; i++) if ((g + i) % 7 === 3) split = true
    const size = split ? 0 : 8
    for (let j = 0; split && j < 8; j++) total += j
    total += size + (g % 5 ? 1 : 2)
    split = false
  }
  return total
}`
  shapes(src, w => ok(!w.includes('$__is_truthy'), 'no truthiness through the runtime'))
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 5, 20, 100]) agree(srcBuilt, 'f', [n])
})

// A typed array the function makes and keeps to itself holds what the function
// stores into it: an index read from one is bounded by those stores, and its
// arithmetic stays in i32 where the bound says so.
test('int-narrow: elements bounded by what the function stores', () => {
  const src = `export function f(n) {
  const stack = new Int32Array(n + 1), seen = new Int32Array(n)
  let top = 0, s = 0
  stack[top++] = 0
  while (top > 0) {
    const f = stack[--top]
    const base = f * 3
    s += base
    if (f < n && seen[f] === 0) { seen[f] = 1; stack[top++] = (f * 7 + 1) & 0xffff; if (top < n) stack[top++] = (f + 1) & 0xffff }
  }
  return s
}`
  shapes(src, w => { const copy = w.slice(w.search(/\(loop \$[^\s)]*\.f\d+[\s)]/)); ok(!/i64\.mul/.test(copy.slice(0, copy.indexOf('(br $'))), 'the product of an element the stores bound is an i32') })
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 2, 5, 16, 100]) agree(srcBuilt, 'f', [n])
})

test('int-narrow: an element written where the function cannot see it is any word', () => {
  // a fill (a call handed the array's box) and a closure's capture write elements the stores do not show
  const src = `export function f(k) {
  const index = new Int32Array(4), low = new Int32Array(4)
  index.fill(-1)
  const mark = (j) => { if (j < 4) { low[j] = -1; mark(j + 2) } }
  mark(k & 1)
  let n = 0
  for (let v = 0; v < 4; v++) { if (index[v] === -1) n++; if (low[v] === -1) n += 10 }
  return n
}`
  const srcBuilt = jzWat(src)
  for (const k of [0, 1, 2, 3, 6]) agree(srcBuilt, 'f', [k])
  // the pass itself: the box handed to a call that writes through it, and a store of two elements at once
  for (const [label, write] of [
    ['a call given its box', '(call $sink (f64.reinterpret_i64 (i64.or (i64.const 0x7FF9800400000000) (i64.extend_i32_u (local.get $a)))))'],
    ['an i64 store', '(i64.store (local.get $a) (i64.const -1))'],
  ]) {
    const ir = parseWat(`(module (memory 1)
      (func $__alloc_hdr_n (param i32) (result i32) (i32.const 64))
      (func $sink (param $p f64) (i32.store (i32.wrap_i64 (i64.reinterpret_f64 (local.get $p))) (i32.const -1)))
      (func $f (export "f") (result f64) (local $a i32)
        (local.set $a (call $__alloc_hdr_n (i32.const 4)))
        ${write}
        (f64.convert_i32_s (i32.load (local.get $a)))))`)
    const fn = ir.find(n => n[0] === 'func' && n[1] === '$f'), start = fn.findIndex(n => n[0] === 'local.set')
    const read = fn.at(-1)[1]
    ok(intRanges(fn, start).av.get(read)?.lo !== 0, `${label}: the load is not the zero the array was made with`)
    narrowInts(fn)
    is(new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f(), -1, `${label}: reads what was written`)
  }
})

test('int-narrow: i64 comparisons retain bits beyond exact Number integers', () => {
  const pairs = [
    ['9007199254740992', '9007199254740993'],
    ['-9007199254740992', '-9007199254740993'],
    ['9223372036854775806', '9223372036854775807'],
    ['-9223372036854775808', '-9223372036854775807'],
    ['0x7ff8000000000000', '0x7ff8000000000001'],
  ]
  for (const [a, b] of pairs) for (const op of ['eq', 'ne', 'lt_s', 'le_s', 'gt_s', 'ge_s']) {
    const src = `(module (func $f (export "f") (param $c i32) (result i32) (local $x i64)
      (local.set $x (select (i64.const ${a}) (i64.const ${b}) (local.get $c)))
      (if (result i32) (i64.${op} (local.get $x) (i64.const ${a})) (then (i32.const 7)) (else (i32.const 9)))))`
    const ir = parseWat(src), before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(ir[1])
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const c of [0, 0, 1, 0]) is(after(c), before(c), `${a}, ${b}, ${op}, c=${c}`)
  }
})

test('int-narrow: saturating i64 conversions keep their actual magnitude', () => {
  for (const n of ['1e30', '-1e30', 'inf', '-inf', 'nan', '4503599627370496', '-4503599627370496', '0']) {
    const src = `(module (func $f (export "f") (result i32)
      (f64.gt (f64.abs (f64.convert_i64_s (i64.trunc_sat_f64_s (f64.const ${n})))) (f64.const 1e25))))`
    const ir = parseWat(src), before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(ir[1])
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    is(after(), before(), `saturated magnitude, ${n}`)
  }
  const src = `(module (func $f (export "f") (param $c i32) (result i32) (local $x f64)
    (local.set $x (select (f64.const 1e30) (f64.const -1e30) (local.get $c)))
    (f64.gt (f64.abs (f64.convert_i64_s (i64.trunc_sat_f64_s (local.get $x)))) (f64.const 1e25))))`
  const ir = parseWat(src), before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  narrowInts(ir[1])
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  for (const c of [0, 0, 1, 0]) is(after(c), before(c), `saturated magnitude, c=${c}`)
})

test('int-narrow: wide integer indices saturate without a floating round trip', () => {
  for (const [op, by] of [['add', 1], ['sub', 1], ['mul', 3], ['add', 4294967296]]) {
    const src = `(module (global $calls (mut i32) (i32.const 0))
      (func $f (export "f") (param $n i32) (result i32)
        (i32.trunc_sat_f64_s (block (result f64)
          (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
          (f64.${op} (f64.convert_i32_s (local.get $n)) (f64.const ${by})))))
      (func (export "calls") (result i32) (global.get $calls)))`
    for (const expand of [true, false]) {
      const ir = parseWat(src), before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports
      const fn = ir.find(n => n[0] === 'func' && n[1] === '$f')
      narrowInts(fn, null, expand)
      is(JSON.stringify(fn).includes('trunc_sat_f64'), !expand, `${op} ${by}: compact saturation retained only without expansion`)
      const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports
      for (const n of [0, 0, 1, -1, 2, -2, 715827882, 715827883, -715827882, -715827883, 2147483646, 2147483647, -2147483647, -2147483648]) {
        is(after.f(n), before.f(n), `${op} ${by}, n=${n}, expand=${expand}`)
        is(after.calls(), before.calls(), `${op} ${by}, n=${n}, expand=${expand}: operand evaluated once`)
      }
    }
  }
})

test('int-narrow: guard refinements follow later operand writes', () => {
  const bodies = [
    'if (x < (x = (n + 1) & 7)) return x === 7; return 3',
    'return x < (x = (n + 1) & 7) ? x === 7 : 3',
    'if (x > (x = (n - 1) & 7)) return x === 0; return 3',
    'if (!((x < 3) & (x = (n + 5) & 7))) return x; return x === 7',
    'if ((x > 3) | (x = (n + 2) & 7)) return x; return x === 0',
    'if ((x = (n + 1) & 7) < 7) return x === 7; return x',
  ]
  for (const body of bodies) {
    const src = `export function f(n) { let x = n & 7; ${body} }`, host = oracle(src).f
    for (const optimize of ownedLevels(0, 1, 2, 3, 'size')) {
      const f = run(src, { optimize }).f
      for (const n of [6, 6, 0, 6, -1, 1, 2, 7, 8, 14, 2147483647, -2147483648])
        is(f(n), host(n), `${body}, ${optimize}, ${n}`)
    }
  }
})

test('int-narrow: eager compound guards keep refinements on current reads', () => {
  const guards = [
    '(i32.lt_s (local.get $x) (local.tee $x (i32.and (i32.add (local.get $n) (i32.const 1)) (i32.const 7))))',
    '(i32.and (i32.lt_s (local.get $x) (i32.const 3)) (local.tee $x (i32.and (i32.add (local.get $n) (i32.const 5)) (i32.const 7))))',
    '(i32.eqz (i32.or (i32.gt_s (local.get $x) (i32.const 3)) (local.tee $x (i32.and (i32.add (local.get $n) (i32.const 2)) (i32.const 7)))))',
  ]
  for (const guard of guards) {
    const src = `(module (func $f (export "f") (param $n i32) (result i32) (local $x i32)
      (local.set $x (i32.and (local.get $n) (i32.const 7)))
      (if (result i32) ${guard}
        (then (i32.eq (local.get $x) (i32.const 7)))
        (else (i32.eq (local.get $x) (i32.const 0))))))`
    const ir = parseWat(src), before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(ir[1])
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const n of [6, 6, 0, 6, -1, 1, 2, 3, 4, 5, 7, 8, 14]) is(after(n), before(n), `${guard}, n=${n}`)
  }
})

test('int-narrow: saved checked indices close the fast counter recurrence', () => {
  for (const change of ['', 'value', 'word', 'choice']) {
    const ir = parseWat(`(module
      (func $f (export "f") (param $seed i32) (param $n i32) (param $other f64) (result f64 i32)
        (local $v f64) (local $ix f64) (local $word i32) (local $valid i32)
        (local $choice i32) (local $address i32) (local $present i32) (local $i i32) (local $sum i32)
        (local.set $v ${change ? '(f64.convert_i32_s (local.get $seed))' : '(f64.const 1)'})
        (block $done (loop $again
          (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
          (br_if $done (f64.eq (local.get $v) (f64.const 0)))
          (local.set $ix (local.tee $v (f64.sub (local.get $v) (f64.const 1))))
          (local.set $valid (f64.eq (f64.convert_i32_s (local.tee $word
            (i32.wrap_i64 (i64.trunc_sat_f64_s (local.get $ix))))) (local.get $ix)))
          ${change === 'value' ? '(local.set $v (local.get $other))' : ''}
          ${change === 'word' ? '(local.set $word (i32.const 0))' : ''}
          (local.set $choice ${change === 'choice' ? '(i32.const 0)' : '(local.get $valid)'})
          (local.set $address (select (local.get $word) (i32.const ${change === 'choice' ? '0' : '-1'}) (local.get $${change === 'choice' ? 'choice' : 'valid'})))
          ${change === 'choice' ? '(local.set $choice (i32.const 1))' : ''}
          (local.set $present (i32.and (local.get $valid) (i32.lt_u (local.get $address) (i32.const 16))))
          (br_if $done (i32.eqz (local.get $present)))
          (local.set $sum (i32.add (local.get $sum) (i32.wrap_i64 (i64.trunc_sat_f64_s (local.get $v)))))
          (local.set $v (f64.add (local.get $v) (f64.const 2)))
          (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $again)))
        (local.get $v) (local.get $sum)))`)
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    const fn = ir[1]
    narrowInts(fn)
    if (!change) ok(fn.some(n => n[0] === 'local' && n[1] === '$v' && n[2] === 'i32'), 'the guarded recurrence has complete word storage')
    else ok(!fn.some(n => n[0] === 'local' && n[1] === '$v' && n[2] === 'i32'), `${change}: stale bounds cannot narrow the counter`)
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const seed of [0, 1, -1, 16, 2147483647, -2147483648]) for (const n of [0, 1, 2, 7, 7, 0, 30])
      for (const other of [0, -0, 0.25, 2 ** 32, Infinity, NaN])
        ok(after(seed, n, other).every((value, i) => Object.is(value, before(seed, n, other)[i])), `${change || 'stable'}, seed=${seed}, n=${n}, other=${other}`)
  }
})

test('int-narrow: saved guards do not refine overwritten or conditional values', () => {
  const patterns = [
    ['(local.set $saved (f64.eq (local.get $v) (local.get $v))) (local.set $v (local.get $other))', '(local.get $saved)'],
    ['(local.set $saved (f64.eq (local.get $v) (local.get $v))) (if (local.get $n) (then (local.set $v (local.get $other))))', '(local.get $saved)'],
    ['(local.set $saved (f64.eq (local.get $v) (local.get $v)))', '(local.tee $saved (i32.const 1))'],
    ['(local.set $saved (f64.eq (local.get $v) (local.get $v)))', '(i32.and (local.get $saved) (i32.eqz (i32.trunc_sat_f64_s (local.tee $v (local.get $other)))))'],
    ['(local.set $saved (f64.eq (local.get $v) (local.get $v))) (block $done (loop $again (br_if $done (i32.eqz (local.get $n))) (local.set $v (local.get $other)) (local.set $n (i32.sub (local.get $n) (i32.const 1))) (br $again)))', '(local.get $saved)'],
  ]
  for (const [setup, guard] of patterns) {
    const ir = parseWat(`(module (func $f (export "f") (param $x f64) (param $other f64) (param $n i32) (result f64)
      (local $v f64) (local $saved i32)
      (local.set $v (local.get $x)) ${setup}
      (if (result f64) ${guard}
        (then (f64.div (f64.const 1) (local.get $v))) (else (f64.const 7)))))`)
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(ir[1])
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const x of [0, -0, 1, -1, 2147483648, Infinity, NaN]) for (const other of [0, -0, 0.5, -1, Infinity, NaN])
      for (const n of [0, 1, 2, 2, 0]) ok(Object.is(after(x, other, n), before(x, other, n)), `${setup}, ${x}, ${other}, ${n}`)
  }
})

test('int-narrow: saved predicate lookup tolerates shared IR and bounded exhaustion', () => {
  for (const shared of [false, true]) {
    const steps = Array.from({ length: 300 }, (_, i) => `(local.set $p${i} (local.get $${i ? 'p' + (i - 1) : 'saved'}))`).join('\n')
    const locals = Array.from({ length: 300 }, (_, i) => `(local $p${i} i32)`).join(' ')
    const ir = parseWat(`(module (func $f (export "f") (param $x f64) (param $other f64) (result f64)
      (local $v f64) (local $saved i32) ${locals}
      (local.set $v (local.get $x))
      (local.set $saved (f64.eq (local.get $v) (local.get $v)))
      ${steps}
      (if (local.get $saved) (then (local.set $v (local.get $other))))
      (if (result f64) (local.get $p299)
        (then (f64.div (f64.const 1) (local.get $v))) (else (f64.const 7)))))`)
    if (shared) {
      const value = ['local.get', '$v']
      const visit = n => {
        if (!Array.isArray(n)) return
        for (let i = 1; i < n.length; i++) {
          if (n[i]?.[0] === 'local.get' && n[i][1] === '$v') n[i] = value
          else visit(n[i])
        }
      }
      visit(ir)
    }
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(ir[1])
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const x of [0, -0, 1, NaN, Infinity]) for (const other of [0, -0, 1, -1, NaN, Infinity])
      ok(Object.is(after(x, other), before(x, other)), `shared=${shared}, x=${x}, other=${other}`)
  }
})

test('int-narrow: a shared write has distinct reaching occurrences', () => {
  for (const sameParent of [false, true]) {
    const ir = parseWat(`(module (func $f (export "f") (param $n f64) (result i32)
      (local $arg f64) (local $x f64) (local $copy f64) (local $saved i32)
      (local.set $arg (f64.const 1))
      (drop (local.tee $x (local.get $arg)))
      (local.set $saved (f64.lt (local.get $x) (f64.const 10)))
      (local.set $arg (local.get $n))
      (local.set $copy (local.tee $x (local.get $arg)))
      (if (result i32) (local.get $saved)
        (then (f64.eq (local.get $x) (f64.const 20))) (else (i32.const 0)))))`)
    const fn = ir[1], first = fn.find(n => n[0] === 'drop')
    const at = fn.findIndex(n => n[0] === 'local.set' && n[1] === '$copy')
    if (sameParent) fn[at] = first
    else fn[at][2] = first[1]
    const branch = fn[fn.length - 1]
    is(guardDefinitions().saved('$saved', [fn, branch], branch[2]), null, 'the saved predicate cannot describe a different execution of the shared writer')
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    narrowInts(fn)
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
    for (const n of [0, -0, 1, 20, 20, -1, 0.5, Infinity, NaN, 2147483648]) is(after(n), before(n), `shared writer, same parent=${sameParent}, n=${n}`)
  }
})


test('int-narrow: a saved select condition can be negative or zero', () => {
  const ir = parseWat(`(module (func $f (export "f") (param $n i32) (param $v i32) (result i32)
    (local $choice i32) (local $value i32) (local $saved i32)
    (block (result i32)
      (local.set $choice (select (i32.const -1) (i32.const 0) (local.get $n)))
      (local.set $value (select (i32.const 0) (local.get $v) (local.get $choice)))
      (local.set $saved (i32.lt_s (local.get $value) (i32.const 10)))
      (if (result i32) (local.get $saved)
        (then (local.get $v)) (else (i32.const 30))))))`)
  const fn = ir[1], start = fn.findIndex(n => n[0] === 'block')
  const read = fn[start].at(-1).find(n => n[0] === 'then')[1]
  is(intRanges(fn, start).av.get(read).hi, 2147483647, '[-1, 0] does not establish the false arm')
  const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  narrowInts(fn)
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  for (const n of [0, 1, -1]) for (const v of [-2147483648, -1, 0, 9, 10, 20, 2147483647])
    is(after(n, v), before(n, v), `n=${n}, v=${v}`)
})


test('int-narrow: a wide integer read only for its low word is that word', () => {
  // An interpreter's instruction offset `o = pc * 3`, its counter loaded from an
  // element (a range the intervals leave past i32): its reads all index memory,
  // so the word arithmetic is the product's own and each field reads off one base.
  // (A sum of the base, or an offset where every value `pc` takes is proved not below
  // zero: `code[o + 1]` at o = -1 is code[0], the address a sum wraps to and an offset
  // does not. test/address-offsets.js)
  const src = `const run = (code, reg) => {
    let pc = 0
    while (pc < 4) {
      const o = pc * 3
      const op = code[o], a = code[o + 1], b = code[o + 2]
      if (op === 1) { reg[a & 3] = Math.imul(reg[a & 3] + 1, b); pc = pc + 1 }
      else if (op === 2) { if (reg[a & 3] !== 0) { reg[a & 3] = (reg[a & 3] - 1) | 0; pc = b } else pc = pc + 1 }
      else pc = 4
    }
    return reg[0]
  }
  export let main = (n) => {
    const code = new Int32Array(12), reg = new Int32Array(4)
    const p = [1, 0, 1103515245, 1, 1, 7, 2, 1, 2, 0, 0, 0]
    for (let i = 0; i < 12; i++) code[i] = p[i] | 0
    code[5] = n & 1023
    return run(code, reg)
  }`
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 2, 5, 1023]) agree(srcBuilt, 'main', [n])
  shapes(src, text => {
    is(count(text, 'i64.mul'), 0, 'the offset multiplies in a word')
    // (the speed tier's: the loop's jump pointer, optimize/jump-pointers.js, is the fields' one
    // base; the copy of `p` before the loop is written out, its reads at offsets of their own)
    if (belowOpt(3)) return
    const loop = text.slice(text.indexOf('(loop', text.indexOf('(func $main')))
    const base = (k) => loop.match(new RegExp(`\\(i32\\.load\\s*\\(i32\\.add\\s*\\(local\\.get (\\$[^\\s()]+)\\)\\s*\\(i32\\.const ${k}\\)`))?.[1] ??
      loop.match(new RegExp(`\\(i32\\.load offset=${k}\\s*\\(local\\.get (\\$[^\\s()]+)\\)`))?.[1]
    ok(base(4) != null && base(4) === base(8), `the fields read off one base (${base(4)}, ${base(8)})`)
  })
  // The low word of each operation, a wide literal's included; a read of the
  // whole i64 keeps it.
  const ir = parseWat(`(module (func $f (export "f") (param $a i32) (result i32)
    (local $o i64) (local $k i64) (local $w i64)
    (local.set $o (i64.mul (i64.extend_i32_s (local.get $a)) (i64.const 0x100000003)))
    (local.set $k (i64.add (local.get $o) (i64.const -5)))
    (local.set $w (i64.extend_i32_u (local.get $a)))
    (i32.add (i32.add (i32.wrap_i64 (local.get $o)) (i32.wrap_i64 (i64.shl (local.get $k) (i64.const 2))))
      (i32.wrap_i64 (i64.shr_u (i64.shl (local.get $w) (i64.const 40)) (i64.const 33))))))`)
  const fn = ir[1]
  const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  ok(narrowWrappedWords(fn), 'the low-word locals narrow')
  is(fn.filter(n => n[0] === 'local').map(n => n[2]).join(), 'i32,i32,i64', 'a shifted-down read keeps the wide local')
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f
  for (const a of [0, 1, -1, 7, 123456789, -2147483648, 2147483647]) is(after(a), before(a), `a=${a}`)
})

// A select picks its first operand where its condition holds, its second where it
// fails: an operand the condition compares lies within the comparison there.
test('int-range: a clamp\'s operand is within its bounds, so the recurrence through it is integer', () => {
  const src = (T) => `const T = ${T}, B = new Uint8Array(256)
    for (let i = 0; i < 256; i++) B[i] = (i * 37) & 255
    export const f = () => { let acc = 0
      for (let p = 0; p < B.length; p++) { let r = acc + T[B[p] & 7]; acc = r < -300 ? -300 : r > 300 ? 300 : r }
      return acc }`
  for (const T of ['new Int32Array([30, -30, 100, -100, 180, -180, 280, -280])', 'Int32Array.from([30, -30, 100, -100, 180, -180, 280, -280])', 'new Int32Array([2147483647, -2147483648, 7, 9, 1, 2, 3, 4])']) {
    agree(src(T), 'f', [], undefined, `the clamped sum over ${T.slice(0, 24)}`)
    shapes(src(T), text => {
      const f = text.split(/\n(?=  \(func )/).find(s => /\(export "f"\)/.test(s)) ?? ''
      ok(!/\(f64\.(add|lt|gt)\b/.test(f), `no float sum or test over ${T.slice(0, 24)}`)
    })
  }
})

// A local whose reads all truncate it holds the truncation (`early`): a NaN written there is the
// zero it truncates to, an undefined a bare `let` holds in a loop's every pass among them.
test('int-narrow: a NaN written to a local every read truncates is its zero', () => {
  const src = `const A = new Uint32Array(64)
  export let words = () => A
  export let f = (n) => {
    let s = 0
    for (let i = 0; i < n; i++) {
      let w
      if (i & 1) w = A[i]
      else w = A[i] >>> 1
      s = (s + (w >>> 24)) | 0
    }
    return s
  }`
  const host = oracle(src)
  for (const optimize of ownedLevels(false, 1, 2, 3, { level: 'speed' }, { level: 'size' })) {
    const m = run(src, { optimize })
    for (const o of [m, host]) { const a = o.words(); for (let i = 0; i < 64; i++) a[i] = Math.imul(i + 1, 2654435761) >>> 0 }
    for (const n of [0, 1, 5, 64, 70]) is(m.f(n), host.f(n), `f(${n}) at ${JSON.stringify(optimize)}`)
  }
})

// The copies a box takes decide with its reads: into a local read as bits it is held as bits, a local
// with no other read of its own too; into one read as a Number it stays the Number it is copied as.
test('int-narrow: a box copied into a local read as bits is held as bits, one copied into a Number is not', () => {
  const build = (use, from = '(f64.load (local.get $a))') => parseWat(`(module (memory (export "mem") 1) (func $f (export "f") (param $a i32) (result f64) (local $x f64) (local $y f64)
    (local.set $x ${from})
    (local.set $y (local.get $x))
    ${use}))`)
  const typeOf = (ir, name) => ir.find(n => n[0] === 'func').find(n => Array.isArray(n) && n[0] === 'local' && n[1] === name)[2]
  const run = (ir, v) => { const m = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports; new Float64Array(m.mem.buffer)[1] = v; return m.f(8) }
  const cases = [
    ['bits', '(f64.convert_i64_s (i64.shr_u (i64.reinterpret_f64 (local.get $y)) (i64.const 52)))', 'i64', 'i64'],
    ['both', '(f64.convert_i64_s (i64.add (i64.shr_u (i64.reinterpret_f64 (local.get $y)) (i64.const 52)) (i64.shr_u (i64.reinterpret_f64 (local.get $x)) (i64.const 60))))', 'i64', 'i64'],
    ['a Number', '(f64.add (local.get $y) (f64.convert_i64_s (i64.shr_u (i64.reinterpret_f64 (local.get $x)) (i64.const 52))))', 'f64', 'f64'],
    // (a copy written by a tee whose value a Number reads: the locals are held as bits, the tee's value boxed again)
    ['bits, its tee as a Number', '(f64.add (local.tee $y (local.get $x)) (f64.convert_i64_s (i64.shr_u (i64.reinterpret_f64 (local.get $y)) (i64.const 52))))', 'i64', 'i64'],
    // (a source no write of which is a load: held as bits it would only move the reinterpretation to its write)
    ['bits, its source computed', '(f64.convert_i64_s (i64.shr_u (i64.reinterpret_f64 (local.get $y)) (i64.const 52)))', 'f64', 'i64', '(f64.neg (f64.load (local.get $a)))'],
  ]
  for (const [label, use, x, y, from] of cases) {
    const want = [1.5, -2, 1e300].map(v => run(build(use, from), v))
    const ir = build(use, from)
    narrowBoxedLocals(ir.find(n => n[0] === 'func'))
    is(typeOf(ir, '$x') + ' ' + typeOf(ir, '$y'), x + ' ' + y, `the copy read as ${label}: the source and the copy`)
    ;[1.5, -2, 1e300].forEach((v, i) => is(run(ir, v), want[i], `the copy read as ${label}: f at ${v}`))
  }
})

// A box the function reads only as bits is held as its bits (narrowBoxedLocals): a copy of it into a
// local held so too is no other read. A loop that follows a pointer and stores through it copies the
// pointer into the store's receiver: the pointer stayed a float, and each hop loaded it into a float
// register and moved it to an integer one, where the loop that only reads loaded the integer.
test('int-narrow: a pointer a loop follows and stores through is held as its bits', () => {
  const src = `class P { constructor(x, vx) { this.x = x; this.vx = vx; this.next = null } }
    let head = null; for (let i = 15; i >= 0; i--) { const p = new P(i * 0.5, i % 7 - 3); p.next = head; head = p }
    export const step = () => { for (let p = head; p !== null; p = p.next) { p.x += p.vx }; return head.x }
    export const sum = () => { let s = 0; for (let p = head; p !== null; p = p.next) s += p.x; return s }
    export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += step(); return s + sum() }`
  for (const optimize of ownedLevels(false, 1, 2, 3, { level: 'speed' }, { level: 'size' })) agree(src, 'f', [3], { optimize }, `the list at ${JSON.stringify(optimize)}`)
  shapes(src, text => {
    for (const name of ['step', 'sum']) {
      const at = text.indexOf(`(func $${name}`), body = text.slice(at, text.indexOf('\n  (func ', at + 1))
      ok(/\(local \$p i64\)/.test(body) && !/\(local \$p f64\)/.test(body), `${name} holds the pointer as its bits`)
      ok(/local\.(set|tee) \$p\s*\(i64\.load/.test(body), `${name} loads the next pointer as an integer`)
    }
  })
})

// Two integers of any magnitude sum past every double: an infinity, which is no integer, and whose
// difference with itself is NaN. A counter doubled a round reaches it in 1,024 rounds; the intervals
// held it an integer at every bound, and folded the NaN test of what was made of it to false.
test('int-range: a sum of two integers of any magnitude may be an infinity', () => {
  const forms = {
    'a doubled counter less itself': `let i = 1; for (let j = 0; j < n; j++) i += i; i -= i; return i !== i ? 1 : 0`,
    'in a name of its own': `let i = 1; for (let j = 0; j < n; j++) i += i; const z = i - i; return z !== z ? 1 : 0`,
    'asked by isNaN': `let i = 1; for (let j = 0; j < n; j++) i += i; return isNaN(i - i) ? 1 : 0`,
    'a sum of the two before': `let a = 1, b = 1; for (let j = 0; j < n; j++) { const c = a + b; a = b; b = c } return b - b === 0 ? 1 : b !== b ? 2 : 3`,
    'a difference of two that grow apart': `let a = 1, b = -1; for (let j = 0; j < n; j++) { a += a; b += b } const d = a + b; return d !== d ? 1 : d === 0 ? 2 : 3`,
    'the sum itself': `let i = 1; for (let j = 0; j < n; j++) i += i; return i === Infinity ? 1 : i > 1e300 ? 2 : 3`,
  }
  for (const [label, body] of Object.entries(forms)) {
    const src = `export let f = (n) => { ${body} }`, host = oracle(src)
    for (const optimize of ownedLevels(0, 1, 2, 3, 'size', 'speed')) {
      const f = run(src, { optimize }).f
      for (const n of [0, 3, 60, 1000, 1023, 1024, 1100, 1600]) is(f(n), host.f(n), `${label}, f(${n}) at ${optimize}`)
    }
  }
  // the rule, read off the intervals: a local doubled a round is no integer, one stepped by a literal is
  const fn = parseWat(`(func $g (param $n i32) (local $x f64) (local $y f64) (local $j i32)
    (local.set $x (f64.const 1)) (local.set $y (f64.const 1))
    (block $out (loop $l
      (br_if $out (i32.ge_s (local.get $j) (local.get $n)))
      (local.set $x (f64.add (local.get $x) (local.get $x)))
      (local.set $y (f64.add (local.get $y) (f64.const 1)))
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br $l))))`)
  const sums = [], av = intRanges(fn, 6).av
  const walk = (n) => { if (!Array.isArray(n)) return; if (n[0] === 'f64.add') sums.push(av.get(n)); for (let i = 1; i < n.length; i++) walk(n[i]) }
  walk(fn)
  is(sums.length, 2, 'two sums')
  is(sums[0]?.int, false, 'a sum of a widened integer with itself is no integer')
  is(sums[1]?.int, true, 'a widened integer and a literal sum to an integer')
  is(sums[1]?.hi, Infinity, 'of any magnitude')
})

// An unsigned remainder by a positive constant is below it, whatever word the dividend is; of a
// dividend no less than zero and below the divisor it is the dividend. A divisor past 2^31 reads
// as a negative literal, and one no constant names bounds nothing.
test('int-range: an unsigned remainder by a positive constant is below it', () => {
  const read = (expr) => {
    const ir = parseWat(`(module (func $f (param $x i32) (param $b i32) (result i32) (i32.popcnt ${expr})))`)
    const fn = ir[1], find = n => !Array.isArray(n) ? null : n[0] === 'i32.popcnt' ? n : n.reduce((r, c) => r ?? find(c), null)
    const v = intRanges(fn, 5)?.av.get(find(fn)[1])
    return v ? [v.lo, v.hi] : null
  }
  const word = [-2147483648, 2147483647]
  is(read('(i32.rem_u (local.get $x) (i32.const 1000))'), [0, 999], 'any word by 1000')
  is(read('(i32.rem_u (i32.and (local.get $x) (i32.const 255)) (i32.const 1000))'), [0, 255], 'a dividend below the divisor')
  // (-5 read unsigned is 4294967291, whose remainder is 291: a signed interval's end is no bound)
  is(read('(i32.rem_u (i32.sub (i32.and (local.get $x) (i32.const 7)) (i32.const 5)) (i32.const 1000))'), [0, 999], 'a dividend that may be negative')
  is(read('(i32.rem_u (local.get $x) (i32.const -7))'), word, 'a divisor past 2^31')
  is(read('(i32.rem_u (local.get $x) (local.get $b))'), word, 'a divisor no constant names')
})

// A `br_table` leaves to each of its labels from one point. Each way out holds the intervals of
// that point, whatever the code a label's join starts then writes: a dispatch the tail makes a
// table of (optimize/guard-tables.js, watr's chainTable), each arm setting `x` before it leaves,
// keeps `x` as it came on the way no key takes. Before each exit took a stretch of its own, the
// arms wrote into the one the table handed every label, the way past the table read the last arm's
// literal, and the remainder of `x` became unsigned (optimize/unsigned-div.js): -1 for Node's -3.
const tableAgrees = (src, rows) => {
  const host = oracle(src).f
  for (const optimize of ownedLevels(true, 'speed')) {
    const f = run(src, { optimize }).f
    for (const args of rows) is(f(...args), host(...args), `${optimize}: ${args}`)
  }
}
test('int-range: the way no key of a table takes keeps what the arms write before they leave', () => {
  tableAgrees(`export let f = (s, x) => { s = s | 0; x = x | 0; let r = 0;
    if (s === 0) { x = 1; r = 2 } else if (s === 1) { x = 2; r = 3 } else if (s === 2) { x = 3; r = 5 }
    else if (s === 3) { x = 4; r = 7 } else if (s === 4) { x = 5; r = 11 } else if (s === 5) { x = 6; r = 13 }
    return r + x % 4 }`, [[9, -7], [9, 7], [2, -7], [-1, -13], [5, -1]])
})
// (the same run of arms leaving a loop's pass: the pass no key takes read the `x` an arm wrote, 20 for Node's 0)
test('int-range: a pass no key of a table takes keeps the value an arm wrote on a pass before', () => {
  tableAgrees(`export let f = (n, x) => { x = x | 0; let t = 0; for (let i = 0; i < n; i++) { const s = (i * 7) & 15;
    if (s === 0) { x = 1; continue } if (s === 1) { x = 2; continue } if (s === 2) { x = 3; continue }
    if (s === 3) { x = 4; continue } if (s === 4) { x = 5; continue }
    t = (t + x % 4) | 0; x = (x - 9) | 0 } return t }`, [[20, -7], [20, 7], [5, -100], [1, -3]])
})
// The engine alone: a counter stepped by -(2^31 - 1) from 0 wraps to 2 on its second pass. A table in
// the loop's body leaves to the store of 256 or past it, so the step reads a counter below zero too.
test('int-range: a table\'s labels each keep the counter the table saw', () => {
  const ir = parseWat(`(module (func $f (param $a i32) (result i32) (local $j i32)
    (block $out (loop $l
      (br_if $out (i32.eqz (i32.ne (i32.sub (local.get $j) (i32.const 2147483647)) (i32.const 2147483632))))
      (local.set $j (i32.sub (local.get $j) (i32.const 2147483647)))
      (block $skip (block $store (br_table $store $skip $store (i32.and (local.get $a) (i32.const 3))))
        (local.set $j (i32.const 256)))
      (br $l)))
    (local.get $j)))`)
  const fn = ir[1], step = (n) => !Array.isArray(n) ? null : n[0] === 'local.set' ? n : n.reduce((r, c) => r ?? step(c), null)
  const v = intRanges(fn, 5)?.av.get(step(fn)[2][1])
  ok(v && v.lo <= -2147483647 && v.hi >= 256, `the step reads [${v?.lo}, ${v?.hi}], which holds -2147483647 and 256`)
})

// A slice's sample loop bounded by a length declared before the loop around it (QOA's frame: `n =
// min(SLICE, samples - s)`, declared in the channel loop or, once plan/loop-invariants.js moved it,
// one loop out): its counter lies below the length's 20, and `57 - 3 * i` is an i32. Three ways the
// length reached the counter's test with its 20 lost, each a rule of int-range.js:
//   - the loop-invariant hoist took the version's word of the length (`$__li = (i32.wrap_i64 n)`)
//     and its test ahead of the loop between: a read where the write that reaches it computes from
//     locals unchanged since holds what that computation gives there, under the guard tested since;
//   - an integral copy's entry test `n === (n$ = n | 0)` bounded `n` and not its word `n$`, which
//     the test holds equal to it;
//   - the word, ToInt32's `select(w, 0, n ≠ n)`, read back through its NaN arm where the test holds.
test('int-range: a length declared one loop out bounds the counter it limits', () => {
  const src = (slice, channels) => `export let f = (samples, hi, lo, channels) => {
    let h = 0
    for (let s = 0; s < samples; s += 20) {
      ${slice ? 'let n = Math.min(20, samples - s)' : ''}
      for (let c = 0; c < ${channels}; c++) {
        ${slice ? '' : 'let n = Math.min(20, samples - s)'}
        for (let i = 0; i < n; i++) { let sh = 57 - 3 * i; h = (h * 31 + (sh >= 32 ? hi >>> sh - 32 & 7 : lo >>> sh & 7) + c) | 0 }
      }
    }
    return h
  }`
  const args = [[45, 0x12345678, -0x5555, 2], [7, -1, 3, 1], [0, 1, 2, 3], [61, 9, 9, 3], [40.5, 5, 6, 2], [-3, 1, 1, 1]]
  for (const slice of [false, true]) for (const channels of ['2', 'channels']) {
    const code = src(slice, channels), host = oracle(code).f, label = `${slice ? 'slice' : 'channel'} length, ${channels} channels`
    for (const optimize of ownedLevels(0, 2, 3, 'speed', { level: 'speed', loopInvariants: false })) {
      const f = run(code, { optimize }).f
      for (const a of args) is(f(...a), host(...a), `${label}: f(${a}) at ${JSON.stringify(optimize)}`)
    }
    if (belowOpt(2)) continue
    for (const optimize of ['speed', { level: 'speed', loopInvariants: false }])
      is(count(wat(code, { optimize }), 'i64.mul'), 0, `${label} at ${JSON.stringify(optimize)}: the sample's shift in an i32`)
  }
})

// A helper that reads a word of an array at an index every caller keeps inside it returns a word: the callers'
// ranges stand while its result is told (compile/narrow/results.js), as they do in the body it compiles to.
test('int-narrow: a word read at an index the callers bound is returned as one', () => {
  const src = (index) => `const words = new Int32Array(64)
    const at = (p, by) => { const w = words[p]; words[p] = w + by | 0; return w }
    export const f = (n, seed) => { let h = seed | 0; for (let i = 0; i < n; i++) h = Math.imul(h, 31) + at(${index}, h) | 0; return h }`
  const kept = { level: 2, sourceInline: false, inlineFns: false }
  for (const [index, word] of [['i & 63', true], ['i % 64', true], ['i & 127', false]]) {
    const code = src(index)
    for (const optimize of [...levels(0, 2, 'speed'), kept]) {
      const g = run(code, { optimize }), host = oracle(code)
      for (const [n, seed] of [[0, 1], [70, 3], [200, -5]]) is(g.f(n, seed), host.f(n, seed), `at(${index}): f(${n}, ${seed}) at ${JSON.stringify(optimize)}`)
    }
    if (!belowOpt(2)) is(/\(result i32\)/.test(funcWat(wat(code, { optimize: kept }), 'at').split('(local ')[0]), word, `at(${index}) returns ${word ? 'a word' : 'a number that may be missing'}`)
  }
})

// A word less one, kept in a name and handed to the index of the next round (`f = next`, a walk over
// indices that count from 1), leaves the word at one value alone: it is carried in an i64, though the
// integer form converts as often as the f64 one, the element once against the copy once. The f64 form
// put a conversion, a subtraction and a truncation in the chain each round waits for.
test('int-narrow: a difference integers alone read is one, at as many conversions either way', () => {
  const src = (off) => `const mk = (n) => { const a = [0]; for (let i = 0; i < n; i++) a.push((i * 7 + 3) % n + ${off}); return a }
    export const f = (n, from) => { const q = mk(n); let f = from, s = 0; for (let k = 0; k < 40; k++) { const next = q[f + ${off}] - ${off}; q[f + ${off}] = f + ${off}; s = s * 3 + f | 0; f = next } return s + f }`
  for (const off of [1, 2]) {
    const code = src(off), host = oracle(code).f
    for (const optimize of levels(0, 2, 'speed', 'size')) { const g = run(code, { optimize }).f; for (const [n, from] of [[11, 0], [64, 5], [10, 9], [3, 7]]) is(g(n, from), host(n, from), `off ${off}: f(${n}, ${from}) at ${optimize}`) }
  }
  // ($w stays an f64 for its square roots; $next converts it once either way, and only a truncation reads $next)
  const ir = parseWat(`(module (func $f (export "f") (param $n i32) (result f64) (local $w f64) (local $next f64)
    (local.set $w (f64.convert_i32_s (local.get $n)))
    (local.set $next (f64.sub (local.get $w) (f64.const 1)))
    (f64.add (f64.convert_i64_s (i64.trunc_sat_f64_s (local.get $next)))
      (f64.add (f64.sqrt (local.get $w)) (f64.add (f64.sqrt (local.get $w)) (f64.sqrt (local.get $w)))))))`), fn = ir[1]
  const made = () => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ir))).exports.f, before = made()
  narrowInts(fn)
  const text = JSON.stringify(fn), after = made()
  ok(text.includes('["local","$next","i64"]') && !text.includes('f64.sub'), 'the difference is an i64')
  ok(text.includes('["local","$w","f64"]'), 'what the square roots read is not')
  for (const n of [0, 1, 5, 2147483647, -1, -2147483648]) ok(Object.is(after(n), before(n)), `n=${n}`)
})

// A test holds of every word but 0: of one between -1 and 0 it is not known, of one below 0 it holds (the core
// specification's `if` and `br_if`, 4.4.8: taken unless the operand is 0).
test('int-range: a condition that is a negative word holds', () => alike([
  ['-1 or 0', 'const h = (a) => (((a & 1) ^ 1) * -1 ? 9007199254740991 : (0 << a))\nexport const f = (u) => h(u) | 0', 0],
  ['-1 or 0, of a name of the module', `let g
    const h1 = () => { let z = (g & 1); return ((z ^ 1) * -1) }
    const h0 = (a) => (h1() ? 9007199254740991 : (0 << a))
    export const f = (u) => h0(u) | 0`, 0],
  ['below 0', 'export const f = (u) => { let s = 0; for (let i = 0; i < 4; i++) { const t = ((u + i) & 3) - 9; s += (t ? 9007199254740991 : i) | 0; if (t) s += 10 } return s }', 2],
], levels(0, 1, 2, true, 3, 'speed')))
