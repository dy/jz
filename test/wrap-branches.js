// A counter's wrap as a branch (src/optimize/wrap-branches.js): a local stepped by a constant and taken back
// where the step reaches a bound comes to the tail as a select, the source's conditional or the one-armed test
// the optimizer folded, and stands as a test of the step with the wrap under it.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import parseWat from 'watr/parse'
import { branchWraps } from '../src/optimize/wrap-branches.js'
import { compile, run, oracle } from './util.js'
import { levels, belowOpt, onWasi } from './_matrix.js'

test('branchWraps: a select that wraps a local stepped by a constant is a test of the step', () => {
  const g = (n) => ['local.get', n], k = (v) => ['i32.const', v], set = (x, v) => ['local.set', x, v]
  const tee = (t, c = 1, op = 'i32.add') => ['local.tee', t, [op, g('$p'), k(c)]]
  // f(n, m, p0): the cursor stepped n times from p0, what it holds hashed each pass; `extra` reads the temporary
  const fn = (stmt, extra = []) => ['func', '$f', ['param', '$n', 'i32'], ['param', '$m', 'i32'], ['param', '$p0', 'i32'], ['result', 'i32'],
    ['local', '$i', 'i32'], ['local', '$p', 'i32'], ['local', '$s', 'i32'], ['local', '$t', 'i32'],
    set('$p', g('$p0')),
    ['block', '$B', ['br_if', '$B', ['i32.ge_s', g('$i'), g('$n')]],
      ['loop', '$L', set('$s', ['i32.add', ['i32.mul', g('$s'), k(31)], g('$p')]), stmt, ...extra,
        ['br_if', '$L', ['i32.lt_s', ['local.tee', '$i', ['i32.add', g('$i'), k(1)]], g('$n')]]]],
    ['i32.add', ['i32.mul', g('$s'), k(7)], g('$p')]]
  const one = (f) => branchWraps(['module', f])[1]
  const exported = (f) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(['module', [...f.slice(0, 2), ['export', '"f"'], ...f.slice(2)]]))).exports.f
  const readT = [set('$s', ['i32.xor', g('$s'), g('$t')])]
  const shapes = {
    'zero at a constant bound, the step in a temporary': fn(set('$p', ['select', k(0), tee('$t'), ['i32.eq', g('$t'), k(16)]])),
    'the temporary read after': fn(set('$p', ['select', k(0), tee('$t'), ['i32.eq', g('$t'), k(16)]]), readT),
    'the step in the local itself': fn(set('$p', ['select', k(0), tee('$p'), ['i32.eq', g('$p'), k(16)]])),
    'the bound on the left of an equality': fn(set('$p', ['select', k(0), tee('$t'), ['i32.eq', k(16), g('$t')]])),
    'a bound that is a local, a step of one': fn(set('$p', ['select', k(0), tee('$t'), ['i32.ge_u', g('$t'), g('$m')]])),
    'the step less the bound, a step of three in sixty-four': fn(set('$p', ['select', ['i32.sub', tee('$p', 3), k(64)], g('$p'), ['i32.ge_s', g('$p'), k(64)]])),
    'the step while it is below the bound': fn(set('$p', ['select', tee('$t'), k(0), ['i32.lt_s', g('$t'), k(16)]])),
    'the step unless it is the bound': fn(set('$p', ['select', tee('$t'), k(0), ['i32.ne', g('$t'), k(16)]])),
    'down, the top added where it passes zero': fn(set('$p', ['select', ['i32.add', tee('$p', 1, 'i32.sub'), k(16)], g('$p'), ['i32.lt_s', g('$p'), k(0)]])),
    'down, to a local less one': fn(set('$p', ['select', ['i32.add', tee('$t', 1, 'i32.sub'), g('$m')], g('$t'), ['i32.lt_s', g('$t'), k(0)]])),
    'another place than zero': fn(set('$p', ['select', k(4), tee('$t'), ['i32.eq', g('$t'), k(12)]])),
    'a step by a local the loop leaves alone': fn(set('$p', ['select', k(0), ['local.tee', '$t', ['i32.add', g('$p'), g('$m')]], ['i32.ge_s', g('$t'), k(1024)]])),
    'a step by a local, the bound another the loop leaves alone': fn(set('$p', ['select', ['i32.sub', ['local.tee', '$p', ['i32.add', g('$p'), g('$m')]], g('$p0')], g('$p'), ['i32.ge_s', g('$p'), g('$p0')]])),
  }
  const grid = []
  for (const n of [0, 1, 5, 16, 17, 33, 100]) for (const m of [1, 2, 7, 16, 0, -3]) for (const p0 of [0, 1, m - 1, m, m + 3, 6, 15, -1, 63, 2147483647]) grid.push([n, m, p0])
  for (const [why, f] of Object.entries(shapes)) {
    const before = JSON.stringify(f), after = one(JSON.parse(before)), text = JSON.stringify(after)
    ok(text !== before && !text.includes('"select"'), `${why}: no select`)
    ok(/\["if",\["i32\.[a-z_]+",\["local\.tee","\$p"/.test(text), `${why}: a test of the step, teed into the local`)
    let bad = 0
    const rewritten = exported(after), written = exported(JSON.parse(before))
    for (const args of grid) if (!Object.is(rewritten(...args), written(...args))) bad++
    is(bad, 0, `${why}: the same answer over ${grid.length} counts, bounds and entries`)
  }
  // a temporary something else reads is still written, and one nothing else reads is not
  ok(JSON.stringify(one(JSON.parse(JSON.stringify(shapes['the temporary read after'])))).includes('["local.tee","$t"'), 'a temporary read after the wrap is written in the test')
  ok(!JSON.stringify(one(JSON.parse(JSON.stringify(shapes['zero at a constant bound, the step in a temporary'])))).includes('"$t",["i32.add"'), 'a temporary nothing reads is not')

  // (the copy is taken first: the pass writes into the tree it is handed)
  const kept = (f, why) => { const before = JSON.parse(JSON.stringify(f)); is(one(f), before, why) }
  kept(fn(set('$p', ['select', k(255), g('$p'), ['i32.gt_s', g('$p'), k(255)]])), 'a clamp, no step in it, stays a select')
  // (a step by an amount the loop moves is data: `$s` is written every pass, `$i` is the loop's counter)
  kept(fn(set('$p', ['select', k(0), ['local.tee', '$t', ['i32.add', g('$p'), g('$s')]], ['i32.ge_s', g('$t'), k(1024)]])), 'a step by a local the loop writes stays')
  kept(fn(set('$p', ['select', k(0), ['local.tee', '$t', ['i32.add', g('$p'), g('$m')]], ['i32.ge_s', g('$t'), g('$i')]])), 'a step by a local against a bound the loop writes stays')
  kept(fn(set('$p', ['select', ['i32.sub', ['local.tee', '$p', ['i32.add', g('$p'), g('$m')]], g('$s')], g('$p'), ['i32.ge_s', g('$p'), k(1024)]])), 'a step by a local taken back by an amount the loop writes stays')
  // (outside a loop nothing is handed round: the select stays)
  const flat = ['func', '$f', ['param', '$m', 'i32'], ['result', 'i32'], ['local', '$p', 'i32'], ['local', '$t', 'i32'],
    set('$p', ['select', k(0), ['local.tee', '$t', ['i32.add', g('$p'), g('$m')]], ['i32.ge_s', g('$t'), k(1024)]]), g('$p')]
  kept(flat, 'a step by a local outside any loop stays')
  kept(fn(set('$p', ['select', k(0), tee('$t', 3), ['i32.ge_s', g('$t'), k(16)]])), 'a wrap oftener than a pass in eight stays')
  kept(fn(set('$p', ['select', k(0), tee('$t', 2), ['i32.ge_s', g('$t'), g('$m')]])), 'a step of two against a bound that is a local stays')
  kept(fn(set('$p', ['select', k(0), tee('$t'), ['i32.eq', g('$s'), k(16)]])), 'a test of another local stays')
  kept(fn(set('$p', ['select', g('$t'), tee('$t'), ['i32.eq', g('$t'), k(16)]])), 'a step read before it is made stays')
  // (the first operand is evaluated ahead of the second's step: what it reads is the pass before's)
  kept(fn(set('$p', ['select', ['i32.sub', g('$t'), k(16)], tee('$t'), ['i32.ge_s', g('$t'), k(16)]])), 'a temporary read under a difference before the step is made stays')
  kept(fn(set('$p', ['select', ['i32.sub', g('$p'), k(16)], tee('$p'), ['i32.ge_s', g('$p'), k(16)]])), 'the local read under a difference before its step is made stays')
  // (a select evaluates both of its operands every pass: one that may trap is not put under a test)
  kept(fn(set('$p', ['select', ['i32.load', k(0)], tee('$t'), ['i32.eq', g('$t'), k(16)]])), 'a wrap that reads memory stays')
  kept(fn(set('$p', ['select', ['i32.div_u', g('$m'), g('$n')], tee('$t'), ['i32.eq', g('$t'), k(16)]])), 'a wrap that divides stays')
  kept(fn(set('$p', ['select', k(0), tee('$t'), ['i32.lt_s', k(16), g('$t')]])), 'a bound on the left of a test of order stays')
  kept(fn(set('$p', ['select', ['i32.mul', tee('$t'), k(3)], g('$t'), ['i32.eq', g('$t'), k(16)]])), 'a wrap that is no sum of the step stays')
  kept(fn(set('$p', ['select', k(0), tee('$t'), ['i32.eq', g('$t'), ['i32.add', g('$m'), k(1)]]])), 'a bound that is no constant or local stays')
  kept(fn(set('$p', ['select', k(0), tee('$t'), ['i32.eq', g('$t'), g('$t')]])), 'a bound that is the step stays')
  kept(fn(set('$s', ['select', k(0), tee('$t'), ['i32.eq', g('$t'), k(16)]])), 'a select into another local than the one stepped stays')
  kept(fn(set('$p', ['select', k(0), ['local.tee', '$t', ['i32.and', g('$p'), k(1)]], ['i32.eq', g('$t'), k(16)]])), 'a recurrence that is no step stays')
})

test('branchWraps: a phase stepped by an amount its loop leaves alone is a test of the step', () => {
  // An oscillator's phase, `ph += dph; if (ph >= 1) ph -= 1`: the step is no constant, and the wrap is on the
  // phase's own period all the same. `f(n, d, lim, p0)` steps the phase n times and sums what it holds.
  const g = (n) => ['local.get', n], set = (x, v) => ['local.set', x, v], G = (n) => ['global.get', n]
  const add = (t, by) => ['local.tee', t, ['f64.add', g('$p'), by]]
  const mod = (stmt, loopExtra = []) => ['module', ['global', '$one', 'f64', ['f64.const', 1]], ['global', '$moved', ['mut', 'f64'], ['f64.const', 1]],
    ['func', '$bump', ['global.set', '$moved', ['f64.add', G('$moved'), ['f64.const', 0.25]]]],
    ['func', '$f', ['export', '"f"'], ['param', '$n', 'i32'], ['param', '$d', 'f64'], ['param', '$lim', 'f64'], ['param', '$p0', 'f64'], ['result', 'f64'],
      ['local', '$i', 'i32'], ['local', '$p', 'f64'], ['local', '$s', 'f64'], ['local', '$t', 'f64'],
      set('$p', g('$p0')),
      ['block', '$B', ['br_if', '$B', ['i32.ge_s', g('$i'), g('$n')]],
        ['loop', '$L', set('$s', ['f64.add', ['f64.mul', g('$s'), ['f64.const', 0.5]], g('$p')]), stmt, ...loopExtra,
          ['br_if', '$L', ['i32.lt_s', ['local.tee', '$i', ['i32.add', g('$i'), ['i32.const', 1]]], g('$n')]]]],
      ['f64.add', g('$s'), g('$p')]]]
  const instance = (m) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports.f
  const copy = (m) => JSON.parse(JSON.stringify(m))
  const shapes = {
    'the phase less its bound where it reaches it': mod(set('$p', ['select', ['f64.sub', add('$p', g('$d')), g('$lim')], g('$p'), ['f64.ge', g('$p'), g('$lim')]])),
    'the step in a temporary': mod(set('$p', ['select', ['f64.sub', add('$t', g('$d')), g('$lim')], g('$t'), ['f64.ge', g('$t'), g('$lim')]])),
    'the phase while it is below its bound': mod(set('$p', ['select', add('$t', g('$d')), ['f64.sub', g('$t'), g('$lim')], ['f64.lt', g('$t'), g('$lim')]])),
    'a bound that is a constant global': mod(set('$p', ['select', ['f64.sub', add('$p', g('$d')), G('$one')], g('$p'), ['f64.ge', g('$p'), G('$one')]])),
    'a bound that is a global the loop leaves alone': mod(set('$p', ['select', ['f64.sub', add('$p', g('$d')), G('$moved')], g('$p'), ['f64.ge', g('$p'), G('$moved')]])),
    'a step that is a constant global, a call in the loop': mod(set('$p', ['select', ['f64.sub', add('$p', G('$one')), g('$lim')], g('$p'), ['f64.ge', g('$p'), g('$lim')]]), [['call', '$bump']]),
    'stepping down, the bound added below zero': mod(set('$p', ['select', ['f64.add', ['local.tee', '$p', ['f64.sub', g('$p'), g('$d')]], g('$lim')], g('$p'), ['f64.lt', g('$p'), ['f64.const', 0]]])),
  }
  // (a NaN fails every test: where the select keeps the step under its test, the branch wraps where the test fails)
  const grid = []
  for (const n of [0, 1, 7, 100]) for (const d of [0.01, 0.37, 1.5, -0.25, 0, NaN, Infinity]) for (const lim of [1, 0.5, 0, -2, NaN, Infinity]) for (const p0 of [0, 0.999, 1, 5.5, -0.5, NaN]) grid.push([n, d, lim, p0])
  for (const [why, m] of Object.entries(shapes)) {
    const before = JSON.stringify(m), after = branchWraps(copy(m)), text = JSON.stringify(after)
    ok(text !== before && !text.includes('"select"'), `${why}: no select`)
    ok(/\["if",\[("i32\.eqz",\[)?"f64\.[a-z]+",\["local\.tee","\$p"/.test(text), `${why}: a test of the step, teed into the local`)
    const rewritten = instance(after), written = instance(copy(m))
    let bad = 0
    for (const args of grid) if (!Object.is(rewritten(...args), written(...args))) bad++
    is(bad, 0, `${why}: the same answer over ${grid.length} counts, steps, bounds and entries, NaN among them`)
  }
  const kept = (m, why) => { const before = copy(m); is(branchWraps(m), before, why) }
  kept(mod(set('$p', ['select', ['f64.sub', add('$p', g('$s')), g('$lim')], g('$p'), ['f64.ge', g('$p'), g('$lim')]])), 'a step by a local the loop writes stays')
  kept(mod(set('$p', ['select', ['f64.sub', add('$p', g('$d')), g('$s')], g('$p'), ['f64.ge', g('$p'), g('$lim')]])), 'a wrap by an amount the loop writes stays')
  kept(mod(set('$p', ['select', ['f64.sub', add('$p', g('$d')), g('$lim')], g('$p'), ['f64.ge', g('$p'), g('$s')]])), 'a bound the loop writes stays')
  kept(mod(set('$p', ['select', ['f64.sub', add('$p', g('$d')), G('$moved')], g('$p'), ['f64.ge', g('$p'), G('$moved')]]), [['global.set', '$moved', g('$s')]]), 'a bound that is a global the loop sets stays')
  kept(mod(set('$p', ['select', ['f64.sub', add('$p', g('$d')), G('$moved')], g('$p'), ['f64.ge', g('$p'), G('$moved')]]), [['call', '$bump']]), 'a bound that is a global, a call in the loop, stays')
  kept(mod(set('$p', ['select', ['f64.mul', add('$p', g('$d')), g('$lim')], g('$p'), ['f64.ge', g('$p'), g('$lim')]])), 'a wrap that is no sum of the step stays')
  kept(mod(set('$p', ['select', ['f64.sub', add('$p', g('$d')), g('$lim')], g('$p'), ['f64.eq', g('$p'), g('$lim')]])), 'an equality of floats stays')
})

// The programs: a table read by a stepped phase, a delay line under the conditional, at every level against Node;
// at the levels that optimize for time the wrap is a branch, at 'size' the select it was.
test('branchWraps: a phase and a ring wrap by a branch at levels 2 and speed', () => {
  const src = `const tab = new Float64Array(1024), buf = new Float64Array(441)
    export const fill = () => { for (let i = 0; i < 1024; i++) tab[i] = i * 0.25 }
    export function phase(n) { let ph = 0, s = 0; for (let i = 0; i < n; i++) { s += tab[ph] * (i & 7); ph += 37; if (ph >= 1024) ph -= 1024 } return [s, ph] }
    export function delay(n) { let p = 0, s = 0; for (let i = 0; i < n; i++) { s += buf[p] * 0.5 + i; buf[p] = i; p = p + 1 === 441 ? 0 : p + 1 } return [s, p] }
    export function clamp(n) { let x = 128, s = 0; for (let i = 0; i < n; i++) { x += (i * 37 & 63) - 31; if (x > 255) x = 255; if (x < 0) x = 0; s += tab[x] } return [s, x] }
    export function osc(n, dph) { let ph = 0, s = 0; for (let i = 0; i < n; i++) { s += ph * (i & 7); ph += dph; if (ph >= 1) ph -= 1 } return [s, ph] }
    export function notes(n, base) { let s = 0; for (let k = 0; k < 4; k++) { const dph = base * (k + 1); let ph = 0; for (let i = 0; i < n; i++) { s += ph * (i & 3); ph += dph; if (ph >= 1) ph -= 1 } } return s }`
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    // (the delay line keeps its samples from call to call: an instance of each for a level)
    const m = run(src, { optimize }), want = oracle(src)
    m.fill(); want.fill()
    for (const name of ['phase', 'delay', 'clamp']) for (const n of [0, 1, 27, 28, 441, 442, 5000]) is(m[name](n), want[name](n), `${name}(${n}) at ${optimize}`)
    for (const dph of [0.01, 0.37, 1.5, 0, -0.25, NaN]) for (const n of [0, 1, 100, 5000]) is(m.osc(n, dph), want.osc(n, dph), `osc(${n}, ${dph}) at ${optimize}`)
    for (const base of [0.01, 0.3, NaN]) for (const n of [0, 1, 500]) is(m.notes(n, base), want.notes(n, base), `notes(${n}, ${base}) at ${optimize}`)
  }
  if (belowOpt(2) || onWasi()) return
  const body = (optimize, name) => { const s = String(compile(src, { wat: true, optimize })), at = s.indexOf(`(func $${name}`); return s.slice(at, s.indexOf('\n  (func ', at + 5)) }
  // (a select into the wrapped local, whatever a copy of the loop named it: `$ph`, `$phint3`)
  const selected = (text, x) => text.split('(local.set $' + x).slice(1).some(rest => /^\w*\s+\(select/.test(rest))
  for (const optimize of levels(2, 'speed')) {
    ok(!selected(body(optimize, 'phase'), 'ph'), `the phase's wrap at ${optimize}: no select`)
    ok(!selected(body(optimize, 'delay'), 'p'), `the ring's reset at ${optimize}: no select`)
  }
  // (the default level's optimizer folds no one-armed test: the oscillator's wrap is the branch it was written as)
  ok(!selected(body('speed', 'osc'), 'ph'), 'the oscillator\'s wrap at speed: no select')
  ok(selected(body({ level: 'speed', branchWraps: false }, 'osc'), 'ph'), 'branchWraps: false keeps the oscillator\'s select')
  // (the step is the loop around's to write, a note's pitch, and this loop's to leave alone)
  ok(!selected(body('speed', 'notes'), 'ph'), 'a phase whose step the loop around writes wraps by a branch at speed')
  ok(selected(body({ level: 'speed', branchWraps: false }, 'notes'), 'ph'), 'and by the select with the pass off')
  ok(selected(body({ level: 'speed', branchWraps: false }, 'phase'), 'ph'), 'branchWraps: false keeps the select the optimizer made')
  // (the wraps are taken after the rounds are written: a round is of passes that are statements and no test)
  ok(/\$__round/.test(body('speed', 'phase')), 'the phase\'s loop at speed is in rounds all the same')
  ok(selected(body('size', 'phase'), 'ph'), 'the size tier keeps its select')
})

test('branchWraps: a fold of a value the loop reads an element at is a test, a clamp and a least stay selects', () => {
  const g = (n) => ['local.get', n], k = (v) => ['i32.const', v], set = (x, v) => ['local.set', x, v]
  // f(n, w, x): n reads of a table of w words at x + (i * 5 % 9 - 4), the index folded by `fold`
  const fn = (fold, read = ['i32.load', ['i32.shl', g('$v'), k(2)]]) => ['func', '$f', ['param', '$n', 'i32'], ['param', '$w', 'i32'], ['param', '$x', 'i32'], ['result', 'i32'],
    ['local', '$i', 'i32'], ['local', '$v', 'i32'], ['local', '$s', 'i32'], ['local', '$m', 'i32'],
    ['block', '$B', ['br_if', '$B', ['i32.ge_s', g('$i'), g('$n')]],
      ['loop', '$L',
        set('$v', ['i32.add', g('$x'), ['i32.sub', ['i32.rem_u', ['i32.mul', g('$i'), k(5)], k(9)], k(4)]]),
        ...fold,
        set('$s', ['i32.add', ['i32.mul', g('$s'), k(31)], read]),
        ['br_if', '$L', ['i32.lt_s', ['local.tee', '$i', ['i32.add', g('$i'), k(1)]], g('$n')]]]],
    g('$s')]
  const below = ['i32.lt_s', g('$v'), k(0)], past = ['i32.ge_s', g('$v'), g('$w')]
  const up = ['i32.add', g('$v'), g('$w')], down = ['i32.sub', g('$v'), g('$w')]
  const one = (f) => branchWraps(['module', JSON.parse(JSON.stringify(f))])[1]
  const exec = (f, n, w, x) => {
    const m = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(['module', ['memory', '$m', ['export', '"m"'], 1], [...f.slice(0, 2), ['export', '"f"'], ...f.slice(2)]])))
    const mem = new Int32Array(m.exports.m.buffer, 0, 64)
    for (let i = 0; i < 64; i++) mem[i] = i * 7919 + 13
    return m.exports.f(n, w, x)
  }
  const selects = (f) => JSON.stringify(f).split('"select"').length - 1
  const folds = {
    'two one-armed tests': [set('$v', ['select', up, g('$v'), below]), set('$v', ['select', down, g('$v'), past])],
    'a conditional whose other arm is the second fold': [set('$v', ['if', ['result', 'i32'], below, ['then', up], ['else', ['select', down, g('$v'), past]]])],
    'the value on the left of the select': [set('$v', ['select', up, g('$v'), below]), set('$v', ['select', g('$v'), down, ['i32.lt_s', g('$v'), g('$w')]])],
  }
  for (const [name, fold] of Object.entries(folds)) {
    const before = fn(fold), after = one(before)
    is(selects(after), 0, `${name}: no select left`)
    for (const [n, w, x] of [[0, 16, 3], [1, 16, 0], [40, 16, 0], [40, 16, 15], [40, 16, 8], [200, 32, 30], [200, 9, 4]]) is(exec(after, n, w, x), exec(before, n, w, x), `${name}: f(${n}, ${w}, ${x})`)
  }
  const kept = (f, why) => is(JSON.stringify(one(f)), JSON.stringify(f), why)
  kept(fn([set('$v', ['select', k(0), g('$v'), below]), set('$v', ['select', ['i32.sub', g('$w'), k(1)], g('$v'), past])]), 'a value held at its bounds stays')
  kept(fn([set('$v', ['select', k(0), g('$v'), below])]), 'a value held at zero stays')
  kept(fn([set('$m', ['select', g('$v'), g('$m'), ['i32.lt_s', g('$v'), g('$m')]])]), 'a least stays')
  kept(fn([set('$v', ['select', up, g('$v'), ['i32.lt_s', g('$v'), g('$s')]])]), 'a test against a local the loop writes stays')
  kept(fn([set('$v', ['select', ['i32.add', g('$v'), g('$s')], g('$v'), below])]), 'a fold by an amount the loop writes stays')
  kept(fn([set('$v', ['select', ['i32.mul', g('$v'), g('$w')], g('$v'), below])]), 'a product is no fold')
  // (the folded value is summed and indexes nothing: no edge is tested)
  kept(fn([set('$v', ['select', up, g('$v'), below]), set('$v', ['select', down, g('$v'), past])], g('$v')), 'a fold of a value that indexes nothing stays')
})

test('branchWraps: a neighbourhood on a torus folds by branches at speed', () => {
  const taps = (name, fx, fy) => `export function ${name}(n) { let s = 0
      for (let p = 0; p < n; p++) { const x = (p * 13) & 15, y = (p * 29) & 15; let u = 0
        for (let k = 0; k < T; k++) { let xx = x + kx[k], yy = y + ky[k]
          ${fx}
          ${fy}
          u += kw[k] * a[yy * W + xx] }
        s += u }
      return s }`
  const src = `const W = 16, H = 16, T = 12
    const a = new Float64Array(W * H), kx = new Int32Array(T), ky = new Int32Array(T), kw = new Float64Array(T)
    export const fill = () => { for (let i = 0; i < W * H; i++) a[i] = (i * 7 % 13) * 0.25; for (let k = 0; k < T; k++) { kx[k] = (k * 5 % 9) - 4; ky[k] = (k * 7 % 9) - 4; kw[k] = 1 / (k + 1) } }
    ${taps('torus', 'if (xx < 0) xx = xx + W; else if (xx >= W) xx = xx - W', 'if (yy < 0) yy = yy + H; else if (yy >= H) yy = yy - H')}
    ${taps('border', 'if (xx < 0) xx = 0; else if (xx >= W) xx = W - 1', 'if (yy < 0) yy = 0; else if (yy >= H) yy = H - 1')}`
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(src, { optimize }), want = oracle(src)
    m.fill(); want.fill()
    for (const n of [0, 1, 7, 64, 300]) { is(m.torus(n), want.torus(n), `torus(${n}) at ${optimize}`); is(m.border(n), want.border(n), `border(${n}) at ${optimize}`) }
  }
  if (belowOpt(2) || onWasi()) return
  const body = (optimize, name) => { const s = String(compile(src, { wat: true, optimize })), at = s.indexOf(`(func $${name}`); return s.slice(at, s.indexOf('\n  (func ', at + 5)) }
  // (a select whose first operand adds or subtracts: the fold's, whatever the copies of the loop named its local)
  const folded = (text) => /\(select\s+\((?:i32|i64|f64)\.(?:add|sub)\s/.test(text)
  ok(!folded(body('speed', 'torus')), 'the torus folds by branches at speed')
  ok(folded(body({ level: 'speed', branchWraps: false }, 'torus')), 'branchWraps: false keeps the selects')
  ok(/\(select/.test(body('speed', 'border')), 'a border\'s clamp keeps its selects')
})
