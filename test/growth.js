// The speed tier's copies stop growing a function once it is large (src/growth.js),
// all but the versions of its kernel loops: a kernel keeps every copy, a large
// function keeps its loops that call as written and versions those that call
// nothing. The optimizer's copies are weighed on the IR, the plan's on the source.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'
import { belowOpt } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'
import { specializeLoops } from '../src/optimize/specialize.js'
import { IR_FULL, SOURCE_FULL, irSize } from '../src/growth.js'

// Loops the specializer copies (test/specialize.js): a remainder of a counter
// carried in a float, which the integer copy holds in a register.
const kernel = (pad, call = false) => {
  const stmts = Array.from({ length: Math.ceil(pad / 4) }, (_, k) => `(drop (i32.add (i32.const ${k}) (local.get $k)))`).join('\n')
  return parseWat(`(module
    (memory 1)
    (func $half (param $v f64) (result f64) (f64.mul (local.get $v) (f64.const 0.5)))
    (func $__ptr_offset_fwd (param $off i32) (result i32) (i32.load (i32.sub (local.get $off) (i32.const 8))))
    (func $f (export "f") (param $x f64) (param $n f64) (result f64)
      (local $k i32) (local $i f64) (local $s f64) (local $p f64)
      ${stmts}
      (local.set $s (local.get $x))
      (local.set $p (f64.const 7))
      (block $end (loop $outer
        (br_if $end (i32.ge_s (local.get $k) (i32.const 3)))
        (local.set $i (f64.const 0))
        (block $stop (loop $inner
          (br_if $stop (i32.eqz (f64.lt (local.get $i) (local.get $n))))
          (local.set $p (f64.convert_i32_s (i32.rem_s (i32.trunc_sat_f64_s (f64.add (local.get $p) (f64.const 3))) (i32.const 7))))
          (local.set $s (f64.add (local.get $s) ${call === 'fwd'
            ? '(f64.add (local.get $p) (f64.convert_i32_s (if (result i32) (i32.eq (i32.load (i32.const 12)) (i32.const -1)) (then (call $__ptr_offset_fwd (i32.const 16))) (else (i32.const 16)))))'
            : call ? '(call $half (local.get $p))' : '(local.get $p)'}))
          (local.set $i (f64.add (local.get $i) (f64.const 1)))
          (br $inner)))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br $outer)))
      (f64.add (f64.mul (local.get $s) (f64.const 10)) (local.get $p))))`)
}
const funcOf = (mod) => mod.find(n => n[0] === 'func' && n[1] === '$f')
const copied = (fn) => /\.f\d/.test(JSON.stringify(fn))
// specialize `mod`'s $f in place: whether it made a copy, and whether f answers as before
const specialize = (mod, make) => {
  const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(make()))).exports.f
  const fn = funcOf(mod), made = specializeLoops(fn) != null
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(mod))).exports.f
  for (const [x, n] of [[0, 9], [1.5, 20], [-3, 0], [0, 2.5]]) is(after(x, n), before(x, n), `f(${x}, ${n})`)
  return made && copied(fn)
}

test('growth: the specializer copies a loop that calls where its function stays within the budget', () => {
  ok(specialize(kernel(0, true), () => kernel(0, true)), 'a kernel\'s loop has its copy')
  // the copy would take the function past the budget: the loop stays as written
  const size = irSize(funcOf(kernel(0, true))), make = () => kernel(IR_FULL - size - 8, true)
  ok(irSize(funcOf(make())) <= IR_FULL, 'the function alone is within the budget')
  ok(!specialize(make(), make), 'its copy is not, and is not made')
  ok(!specialize(kernel(IR_FULL, true), () => kernel(IR_FULL, true)), 'a function past the budget keeps its loop as written')
})

test('growth: the specializer copies a kernel loop past the budget', () => {
  ok(specialize(kernel(0), () => kernel(0)), 'within the budget')
  ok(irSize(funcOf(kernel(IR_FULL))) > IR_FULL, 'the function is past the budget')
  ok(specialize(kernel(IR_FULL), () => kernel(IR_FULL)), 'its loop, calling nothing, has its copy')
})

// The chase runs only where a header says its array moved: a loop reading a typed
// array or an array it may not have moved spends no round in it (decode-wav's MS
// ADPCM loop, the only call in it this chase, in a function its integral versions
// took past the budget).
test('growth: past the budget a loop whose one call chases a moved array is a kernel\'s', () => {
  ok(irSize(funcOf(kernel(IR_FULL, 'fwd'))) > IR_FULL, 'the function is past the budget')
  ok(specialize(kernel(IR_FULL, 'fwd'), () => kernel(IR_FULL, 'fwd')), 'its loop has its copy')
})

// Calls ahead of a loop take its function past the source budget.
const calls = Math.ceil(SOURCE_FULL / 4) + 50   // `tick(k)` weighs four source nodes
const pad = Array.from({ length: calls }, (_, k) => `  tick(${k})`).join('\n')

// A loop testing a name it never writes, copied for each answer (plan/unswitch-loops.js),
// alone and behind the calls; `calling`: the loop calls `tick` too.
const mix = (name, padded, calling) => `export const ${name} = (stereo, g) => {
  let acc = 0
${padded ? pad : ''}
  for (let i = 0; i < data.length; i++) {
    let x = stereo ? data[i] * 0.5 : data[i] * 2
    acc = acc * g + x${calling ? '\n    tick(i)' : ''}
  }
  return acc
}`
const src = `let ticks = 0
const data = [1, 2, 3, 4]
export const tick = (k) => { ticks += k }
export const count = () => ticks
${mix('small', false, true)}
${mix('large', true, true)}
${mix('kernel', true, false)}`

test('growth: past the source budget a kernel loop is unswitched, a loop that calls is kept as written', () => {
  const host = oracle(src), m = run(src)
  for (const [stereo, g] of [[1, 0.5], [0, 0.5], [1, 2]]) for (const name of ['small', 'large', 'kernel'])
    is(m[name](stereo, g), host[name](stereo, g), `${name}(${stereo}, ${g})`)
  is(m.count(), host.count(), 'the calls ahead of the large loops all ran')
  if (belowOpt(2)) return
  // unswitching's copies alone (test/unswitch-loops.js), the exported `tick` a call still: the copy the
  // exports' loops would call of it (narrow/param-abi.js splitHostWorld) is a function they splice
  const alone = { level: 2, splitLoopKinds: false, versionIntegralLoops: false, specializeLoops: false, splitHostWorld: false }
  const text = wat(src, { optimize: alone })
  const loops = (name) => (funcWat(text, name).match(/\(loop /g) || []).length
  is(loops('small'), 2, 'a copy for each answer in a function within the budget')
  is(loops('large'), 1, 'the loop that calls as written past it')
  is(loops('kernel'), 2, 'the kernel loop\'s copies past it')
})

// A loop indexing an Int32Array under a bound of unknown integrality, versioned
// over int32 names (plan/integral-loops.js), alone and behind the calls.
const count = (name, padded, calling) => `export const ${name} = () => {
  const a = new Int32Array(16)
  let i = 0, s = 0, n = N
${padded ? pad : ''}
  while (i < n) { s += a[i] + i;${calling ? ' tick(i);' : ''} i++ }
  return s
}`
const integral = `let N = 0, ticks = 0
export const set = (n) => { N = n }
export const tick = (k) => { ticks += k }
export const ticked = () => ticks
${count('small', false, true)}
${count('large', true, true)}
${count('kernel', true, false)}`

test('growth: past the source budget a kernel loop takes its integral version, a loop that calls none', () => {
  const host = oracle(integral), m = run(integral)
  for (const n of [0, 5, 16, 2.5, -1]) {
    host.set(n); m.set(n)
    for (const name of ['small', 'large', 'kernel']) is(m[name](), host[name](), `${name}() at N = ${n}`)
  }
  is(m.ticked(), host.ticked(), 'every call ran')
  if (belowOpt(2)) return
  // (watr off: the source names of the version's int32 counter stay readable)
  const text = wat(integral, { optimize: { level: 3, watr: false } })
  const versioned = (name) => /\(local \$i\S*int\d+ i32\)/.test(funcWat(text, name))
  ok(versioned('small'), 'a loop that calls, in a function within the budget')
  ok(!versioned('large'), 'none for the loop that calls past it')
  ok(versioned('kernel'), 'the kernel loop\'s version past it')
})

// A shared body (four sites) spliced into a kernel, kept as a call past the source budget.
const shared = `let ticks = 0
export const tick = (k) => { ticks += k }
const scale = (x, g) => x * g + 1
export const near = (x, g) => scale(x, g) + scale(g, x)
export const far = (x, g) => {
${pad}
  return scale(x, g) + scale(g, x)
}`

test('growth: a shared body splices into a kernel, a caller past the source budget calls it', () => {
  const host = oracle(shared), m = run(shared)
  for (const [x, g] of [[2, 3], [0.5, -1]]) {
    is(m.near(x, g), host.near(x, g), `near(${x}, ${g})`)
    is(m.far(x, g), host.far(x, g), `far(${x}, ${g})`)
  }
  if (belowOpt(2)) return
  // (watr off: its own inliner would move the one body left into its last caller)
  const text = wat(shared, { optimize: { level: 2, watr: false } })
  is((funcWat(text, 'near').match(/call \$scale\b/g) || []).length, 0, 'spliced at both sites')
  is((funcWat(text, 'far').match(/call \$scale\b/g) || []).length, 2, 'called at both sites')
})

// A body of 190 nodes, four sites bound by patterns in a caller two splices deep, in a function
// `pad` statements long: the sites reach the loop on the splicer's last pass.
const nested = (pad) => `let acc = 0
export const total = () => acc
const t = new Float64Array(64)
for (let i = 0; i < 64; i++) t[i] = ((i * 37) % 17 - 8) / 4
const cell = (i, c) => {
  const a = t[i] * c + t[i + 1] * (1 - c), b = t[i + 2] * c + t[i + 3] * (1 - c)
  const u = (a + b) * 0.5 + (a - b) * c, v = (a - b) * 0.5 - (a + b) * c
  const p = u * u + v * v > 1 ? u / (u * u + v * v) : u, q = u * u + v * v > 1 ? v / (u * u + v * v) : v
  const g = (p + q) * (a - u) + (p - q) * (b - v), h = (p - q) * (a + u) - (p + q) * (b + v)
  return [p + q * c + g * (1 - c), q - p * c + h * (1 - c)]
}
const four = (i, c) => {
  const [ax, ay] = cell(i, c), [bx, by] = cell(i + 1, c)
  const [cx, cy] = cell(i + 2, 1 - c), [dx, dy] = cell(i + 3, 1 - c)
  return [(ax + bx) * (cy + dy), (ay + by) * (cx + dx)]
}
const turn = (i, c) => { const [x, y] = four(i, c * 0.5 + 1); return [x + y * c, y - x * c] }
export const quad = (n) => {
${Array.from({ length: pad }, (_, k) => `  acc += ${k}`).join('\n')}
  let s = 0
  for (let i = 0; i + 8 <= n; i++) { const [x, y] = turn(i, 0.25); s += x - y }
  return s
}`

test('growth: a body bound by a pattern counts once in its caller', () => {
  // (the splicer asks whether a pattern's statements would splice, then splices them: weighed at
  // both, a body left a caller within a body of the budget as full, and its last sites calls.
  // 548 statements put the caller within that body's size of the budget: 528 to 568 by the scan)
  const within = nested(548), past = nested(628)
  const host = oracle(within), m = run(within)
  for (const n of [0, 8, 9, 40, 64]) is(m.quad(n), host.quad(n), `quad(${n})`)
  is(m.total(), host.total(), 'every statement ran')
  if (belowOpt(2)) return
  const kept = (src) => /\(func \$cell\b/.test(wat(src, { optimize: { level: 3, watr: false } }))
  ok(!kept(within), 'a caller within the budget takes all four sites')
  ok(kept(past), 'a caller past it keeps the call')
})
