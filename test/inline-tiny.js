// A function of a few instructions joins every caller at the speed tier (optimize/inline-tiny.js):
// V8's baseline tier pays a frame for every call and inlines nothing. These pin the splice on
// hand-written modules, then the speed tier end to end.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import compileWat from 'watr/compile'
import { inlineTiny } from '../src/optimize/inline-tiny.js'
import { onKernel, ownedLevels } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

const run = (mod) => new WebAssembly.Instance(new WebAssembly.Module(compileWat(mod))).exports
const funcs = (mod) => mod.filter(n => Array.isArray(n) && n[0] === 'func').map(n => n[1])

const WAT = `(module
  (func $box (param $o i32) (result f64)
    (f64.reinterpret_i64 (i64.or (i64.const 0x7FF8800000000000) (i64.extend_i32_u (local.get $o)))))
  (func $low (param $x f64) (result i32) (i32.wrap_i64 (i64.reinterpret_f64 (local.get $x))))
  (func $sum (param $n i32) (result i32) (local $i i32) (local $s i32)
    (block $done (loop $next
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      (local.set $s (i32.add (local.get $s) (local.get $i)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (local.get $s))
  (func $f (export "f") (param $n i32) (result i32)
    (i32.add (call $low (call $box (local.get $n))) (call $sum (local.get $n))))
  (func $g (export "g") (param $n i32) (result i32)
    (call $low (call $box (i32.mul (local.get $n) (i32.const 3))))))`

test('inline tiny: a helper of a few instructions joins every caller and leaves', () => {
  const ref = run(parseWat(WAT))
  const mod = inlineTiny(parseWat(WAT), { max: 16 })
  const names = funcs(mod)
  ok(!names.includes('$box') && !names.includes('$low'), 'both helpers spliced and gone')
  ok(names.includes('$sum'), 'a function with a loop stays')
  const out = run(mod)
  for (const n of [0, 1, 7, 1000]) { is(out.f(n), ref.f(n), `f(${n})`); is(out.g(n), ref.g(n), `g(${n})`) }
})

test('inline tiny: a bound below a helper, a pin and an export keep it whole', () => {
  is(funcs(inlineTiny(parseWat(WAT), { max: 2 })).filter(n => n === '$box' || n === '$low').length, 2, 'bodies past the bound stay')
  ok(funcs(inlineTiny(parseWat(WAT), { max: 16, pin: ['$box'] })).includes('$box'), 'a pinned helper stays')
  const exported = WAT.replace('(func $low (param $x f64)', '(func $low (export "low") (param $x f64)')
  ok(funcs(inlineTiny(parseWat(exported), { max: 16 })).includes('$low'), 'an exported helper stays')
})

// An element's value read (`__arr_value`) and a join's element: the runtime's few-instruction
// helpers a dynamic program calls for every value it reads or makes.
const SRC = `
const make = (k, v) => ({ k, v: [v, v + 1] })
export let main = (n) => {
  const all = []
  for (let i = 0; i < n; i++) all.push(make('k' + (i % 5), i))
  let s = 0
  for (const o of all) s += o.v[1] - o.v[0] + o.k.length + o.v.join().length
  return s
}
`

// A helper of a few instructions joins every caller only where `tinyNodes` gives the bound. The
// speed tier gives none: the engine inlines such a helper by how often its call runs, within a
// budget the caller's size sets, and a copy at every site spends that budget on the sites that
// never run (optimize/inline-tiny.js, its header). The helpers are whichever the program links:
// those it calls without the pass and no longer calls under the bound.
const helpersOf = (optimize) => new Set([...compile(SRC, { optimize, wat: true }).matchAll(/\(call (\$__[\w$]+)/g)].map(m => m[1]))
const joinedByBound = () => { const bound = helpersOf({ level: 'speed', tinyNodes: 16 }); return [...helpersOf({ level: 'speed', inlineTiny: false })].filter(h => !bound.has(h)) }
test('inline tiny: a helper of a few instructions joins every caller where `tinyNodes` asks, and the speed tier does not ask', () => {
  const native = oracle(SRC).main
  for (const optimize of ownedLevels({ level: 'speed' }, { level: 'speed', tinyNodes: 16 }, { level: 'speed', inlineTiny: false })) {
    const main = jz(SRC, { optimize }).exports.main
    for (const n of [0, 1, 9, 100]) is(main(n), native(n), `${JSON.stringify(optimize)}: main(${n})`)
  }
  if (onKernel()) return
  const joined = joinedByBound()
  ok(joined.length > 0, 'the bound splices a helper the program calls without the pass into every caller')
  const speed = helpersOf({ level: 'speed' })
  ok(joined.some(h => speed.has(h)), `the speed tier leaves one a call: ${joined.join(' ')}`)
})

test('inline tiny: the default tier keeps its calls', () => {
  if (onKernel()) return
  const two = helpersOf({ level: 2 })
  ok(joinedByBound().some(h => two.has(h)), 'a helper the bound would splice is called')
})

// A runtime helper past the tiny bound joins the calls a program's loop makes on every iteration
// (the larger `loop` bound) where that loop calls only the runtime, through a copy only those
// sites take: a call outside a loop keeps the function, as do a loop of a function the `user`
// predicate leaves out, a loop that calls the program, and a call in an arm within the loop;
// a function only loops called goes.
const DIGITS = `(module
  (func $digits (param $v i32) (result i32)
    (if (result i32) (i32.lt_u (local.get $v) (i32.const 100))
      (then (select (i32.const 1) (i32.const 2) (i32.lt_u (local.get $v) (i32.const 10))))
      (else (if (result i32) (i32.lt_u (local.get $v) (i32.const 10000))
        (then (select (i32.const 3) (i32.const 4) (i32.lt_u (local.get $v) (i32.const 1000))))
        (else (i32.const 5))))))
  (func $sum (export "sum") (param $n i32) (result i32) (local $i i32) (local $s i32)
    (block $done (loop $next
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      (local.set $s (i32.add (local.get $s) (call $digits (i32.mul (local.get $i) (local.get $i)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (local.get $s))
  (func $once (export "once") (param $n i32) (result i32) (call $digits (local.get $n))))`

const USER = n => n === '$sum' || n === '$once'
const callsTo = (mod, fn, callee) => JSON.stringify(mod.find(n => Array.isArray(n) && n[1] === fn)).split(`"call","${callee}"`).length - 1

test('inline tiny: a loop\'s call takes the larger bound, through a copy only it takes', () => {
  const ref = run(parseWat(DIGITS))
  is(callsTo(inlineTiny(parseWat(DIGITS), { max: 16, user: USER }), '$sum', '$digits'), 1, 'without the loop bound the loop calls')
  const mod = inlineTiny(parseWat(DIGITS), { max: 16, loop: 90, user: USER })
  is(callsTo(mod, '$sum', '$digits'), 0, 'the loop\'s call is spliced')
  is(callsTo(mod, '$once', '$digits'), 1, 'a call outside a loop stays')
  ok(funcs(mod).includes('$digits') && !funcs(mod).some(n => n.endsWith('$loop')), 'the function stays, no copy is left')
  const out = run(mod)
  for (const n of [0, 1, 12, 150]) { is(out.sum(n), ref.sum(n), `sum(${n})`); is(out.once(n * 77), ref.once(n * 77), `once(${n * 77})`) }
  const loopOnly = DIGITS.replace(/\(func \$once[^\n]*\)\)$/, ')')
  ok(!funcs(inlineTiny(parseWat(loopOnly), { max: 16, loop: 90, user: USER })).includes('$digits'), 'a function only a loop called goes')
})

test('inline tiny: a loop of the runtime\'s, a loop calling the program and a call in an arm keep the call', () => {
  const kept = (wat, user = USER) => callsTo(inlineTiny(parseWat(wat), { max: 16, loop: 90, user }), '$sum', '$digits')
  is(kept(DIGITS, n => n === '$once'), 1, 'a loop of a function the predicate leaves out')
  const callsProgram = DIGITS.replace('(local.set $i (i32.add', '(drop (call $once (local.get $i)))\n      (local.set $i (i32.add')
  is(kept(callsProgram), 1, 'a loop that also calls the program')
  const step = '(local.set $s (i32.add (local.get $s) (call $digits (i32.mul (local.get $i) (local.get $i)))))'
  const inArm = DIGITS.replace(step, () => `(if (i32.and (local.get $i) (i32.const 1)) (then ${step}))`)
  ok(inArm !== DIGITS, 'the arm is written')
  is(kept(inArm), 1, 'a call in an arm the loop may skip')
  const ref = run(parseWat(inArm)), out = run(inlineTiny(parseWat(inArm), { max: 16, loop: 90, user: USER }))
  for (const n of [0, 12, 150]) is(out.sum(n), ref.sum(n), `sum(${n})`)
})

test('inline tiny: a copy the inliner cannot lift goes back to the function', () => {
  // (a tail call is past watr's liftability contract)
  const TAIL = DIGITS.replace('(else (i32.const 5))', '(else (return_call $five))')
    .replace('(func $sum', '(func $five (result i32) (i32.const 5))\n  (func $sum')
  const ref = run(parseWat(TAIL))
  const mod = inlineTiny(parseWat(TAIL), { max: 0, loop: 90, user: USER })
  is(callsTo(mod, '$sum', '$digits'), 1, 'the loop calls the function again')
  ok(!funcs(mod).some(n => n.endsWith('$loop')), 'the copy is gone')
  const out = run(mod)
  for (const n of [0, 12, 150]) is(out.sum(n), ref.sum(n), `sum(${n})`)
})

// Per-record formatting: each row of integer and string fields becomes a line by concatenation,
// its characters folded.
const ROWS = `
const NAMES = ['alpha', 'bravo', 'carol', 'echo']
export let main = (seed) => {
  const code = new Int32Array(64), vals = new Int32Array(64)
  for (let i = 0; i < 64; i++) { code[i] = i & 3; vals[i] = Math.imul(i + seed, -1640531535) }
  let h = 0
  for (let i = 0; i < 64; i++) {
    const line = i + ',' + NAMES[code[i]] + ',' + ((vals[i] + seed) | 0) + '\\n'
    for (let j = 0; j < line.length; j++) h = Math.imul(h ^ line.charCodeAt(j), 16777619)
  }
  return h
}
`
const HELPERS = ['$__ilen', '$__itoa_sn', '$__str_length', '$__str_copy_over']

test('inline tiny: a loop formatting records splices the runtime it calls per row', () => {
  const native = oracle(ROWS).main
  for (const optimize of ownedLevels({ level: 'speed' }, { level: 'speed', loopNodes: 16 }, { level: 2 })) {
    const main = jz(ROWS, { optimize }).exports.main
    for (const s of [0, 1, 7, -3]) is(main(s), native(s), `${JSON.stringify(optimize)}: main(${s})`)
  }
  if (onKernel()) return
  const called = (optimize) => HELPERS.filter(h => new RegExp(`\\(call \\${h}\\b`).test(compile(ROWS, { optimize, wat: true })))
  is(called({ level: 'speed', loopNodes: 16 }), HELPERS, 'past the tiny bound each is a call')
  is(called({ level: 'speed' }), [], 'the speed tier splices each into the loop')
  is(called({ level: 2 }), HELPERS, 'the default tier keeps its calls')
})

// A math kernel (optimize/pure-funcs.js) past the loop bound joins each call a kernel loop makes, in
// an arm of an `if` too, through a copy of its own the single-caller inliner dissolves: V8 grows a
// loop's function past 640 bytes by a tenth at most, less than a sine.
const horner = (depth) => depth ? `(f64.add (f64.const ${(depth * 0.37) % 1}) (f64.mul (local.get $x) ${horner(depth - 1)}))` : '(f64.const 0.5)'
const KERNEL = `(module
  (func $math.k (param $x f64) (result f64)
    (if (f64.ne (local.get $x) (local.get $x)) (then (return (local.get $x))))
    ${horner(40)})
  (func $sum (export "sum") (param $n i32) (result f64) (local $i i32) (local $s f64)
    (block $done (loop $next
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      (if (i32.and (local.get $i) (i32.const 1))
        (then (local.set $s (f64.add (local.get $s) (call $math.k (f64.mul (f64.convert_i32_s (local.get $i)) (f64.const 0.01)))))))
      (local.set $s (f64.add (local.get $s) (call $math.k (f64.convert_i32_s (local.get $i)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (local.get $s))
  (func $once (export "once") (param $x f64) (result f64) (call $math.k (local.get $x))))`

test('inline tiny: a math kernel joins each call a kernel loop makes, an arm\'s too', () => {
  const ref = run(parseWat(KERNEL))
  is(callsTo(inlineTiny(parseWat(KERNEL), { max: 16, loop: 90, user: USER }), '$sum', '$math.k'), 2, 'past the loop bound the loop calls')
  const mod = inlineTiny(parseWat(KERNEL), { max: 16, loop: 90, kernel: 300, user: USER })
  is(callsTo(mod, '$sum', '$math.k'), 0, 'both of the loop\'s calls are spliced')
  is(callsTo(mod, '$once', '$math.k'), 1, 'a call outside a loop stays')
  ok(funcs(mod).includes('$math.k') && !funcs(mod).some(n => /\$at\d+$/.test(n)), 'the kernel stays, no copy is left')
  const out = run(mod)
  for (const n of [0, 1, 12, 150]) is(out.sum(n), ref.sum(n), `sum(${n})`)
  for (const x of [0.25, NaN, -3]) is(out.once(x), ref.once(x), `once(${x})`)
  const callsProgram = KERNEL.replace('(local.set $i (i32.add', '(drop (call $once (f64.const 1)))\n      (local.set $i (i32.add')
  is(callsTo(inlineTiny(parseWat(callsProgram), { max: 16, loop: 90, kernel: 300, user: USER }), '$sum', '$math.k'), 2, 'a loop that also calls the program keeps its calls')
  // a two-wide kernel calls the scalar one per lane past its fast path: it stays a call
  const wide = KERNEL.replace('(func $once', `(func $math.k_v (param $v v128) (result v128)
    (if (i32.eqz (v128.any_true (f64x2.ne (local.get $v) (local.get $v)))) (then (return (f64x2.mul (local.get $v) (local.get $v)))))
    (f64x2.replace_lane 1 (f64x2.splat (call $math.k (f64x2.extract_lane 0 (local.get $v)))) (call $math.k (f64x2.extract_lane 1 (local.get $v)))))
  (func $once`).replace('(local.set $i (i32.add', '(drop (call $math.k_v (f64x2.splat (local.get $s))))\n      (local.set $i (i32.add')
  // (past the loop bound too, as a lifted kernel's lanes and their checks make it)
  const wideMod = inlineTiny(parseWat(wide), { max: 16, loop: 16, kernel: 300, user: USER })
  is(callsTo(wideMod, '$sum', '$math.k_v'), 1, 'a two-wide kernel stays a call')
  is(callsTo(wideMod, '$sum', '$math.k'), 0, 'beside the scalar one spliced')
})

// three's Quaternion.slerpFlat over a buffer: an acos and three sines in an arm of the loop
const SLERP = `
export let main = (n, t) => {
  const a = new Float64Array(n * 4), b = new Float64Array(n * 4), out = new Float64Array(n * 4)
  for (let i = 0; i < n * 4; i++) { a[i] = Math.cos(i * 0.37); b[i] = Math.cos(i * 0.53 + 1) }
  let h = 0
  for (let i = 0; i < n; i++) {
    const o = i * 4
    let s = 1 - t, u = t
    const dot = a[o] * b[o] + a[o + 1] * b[o + 1] + a[o + 2] * b[o + 2] + a[o + 3] * b[o + 3]
    if (dot < 0.9995 && dot > -0.9995) {
      const theta = Math.acos(dot), sin = Math.sin(theta)
      s = Math.sin(s * theta) / sin
      u = Math.sin(u * theta) / sin
    }
    for (let k = 0; k < 4; k++) out[o + k] = a[o + k] * s + b[o + k] * u
    h += out[o] + out[o + 3]
  }
  return h
}
`

test('inline tiny: the speed tier splices the math kernels an arm of a loop calls', () => {
  // the splice is the kernel's own code: every tier answers the same bits, and the host within
  // the last bits its libm differs in
  const native = oracle(SLERP).main, ref = jz(SLERP, { optimize: { level: 'speed', kernelNodes: 0 } }).exports.main
  for (const optimize of ownedLevels({ level: 'speed' }, { level: 2 })) {
    const main = jz(SLERP, { optimize }).exports.main
    for (const [n, t] of [[0, 0.5], [1, 0.25], [64, 0.75], [300, 0.1]]) {
      is(main(n, t), ref(n, t), `${JSON.stringify(optimize)}: main(${n}, ${t})`)
      ok(Math.abs(main(n, t) - native(n, t)) <= 1e-12 * Math.max(1, Math.abs(native(n, t))), `main(${n}, ${t}) near the host's`)
    }
  }
  if (onKernel()) return
  const called = (optimize) => ['$math.acos', '$math.sin'].filter(k => new RegExp(`\\(call \\${k}\\b`).test(compile(SLERP, { optimize, wat: true })))
  is(called({ level: 'speed', kernelNodes: 0 }), ['$math.acos', '$math.sin'], 'without the kernel bound each is a call')
  is(called({ level: 'speed' }), [], 'the speed tier splices each into the loop')
  is(called({ level: 2 }), ['$math.acos', '$math.sin'], 'the default tier keeps its calls')
})

// The copies a loop calls are the sites this pass pointed at them: asked of each function for each
// candidate, a module of 8,000 small functions took seconds here (the compiler's own build, 16,887
// functions and 4,189 candidates, 23 minutes); the walk that points the sites is a few milliseconds.
test('inline tiny: the copies a loop calls are found in the walk that points at them', () => {
  const N = 8000
  const helpers = Array.from({ length: N }, (_, k) => `(func $h${k} (param $x i32) (result i32) (i32.add (i32.mul (local.get $x) (i32.const ${k + 2})) (i32.const 1)))`).join('\n')
  const wat = `(module ${helpers}
    (func $sum (export "sum") (param $n i32) (result i32) (local $i i32) (local $s i32)
      (block $done (loop $next
        (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
        (local.set $s (i32.add (local.get $s) (call $h1 (local.get $i))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $next)))
      (i32.add (local.get $s) (call $h${N - 1} (local.get $n)))))`
  const ref = run(parseWat(wat)).sum(9), mod = parseWat(wat)
  const t0 = performance.now()
  inlineTiny(mod, { max: 0, loop: 90, user: n => n === '$sum' })
  const ms = performance.now() - t0
  is(callsTo(mod, '$sum', '$h1'), 0, 'the loop\'s call is spliced')
  is(callsTo(mod, '$sum', `$h${N - 1}`), 1, 'a call outside the loop stays')
  is(run(mod).sum(9), ref, 'the same answer')
  ok(ms < 1500, `${N} candidates in ${ms.toFixed(0)} ms, under 1500`)
})
