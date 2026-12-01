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
  kept(fn(set('$p', ['select', k(0), ['local.tee', '$t', ['i32.add', g('$p'), g('$m')]], ['i32.ge_s', g('$t'), k(1024)]])), 'a step by a local stays')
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

// The programs: a table read by a stepped phase, a delay line under the conditional, at every level against Node;
// at the levels that optimize for time the wrap is a branch, at 'size' the select it was.
test('branchWraps: a phase and a ring wrap by a branch at levels 2 and speed', () => {
  const src = `const tab = new Float64Array(1024), buf = new Float64Array(441)
    export const fill = () => { for (let i = 0; i < 1024; i++) tab[i] = i * 0.25 }
    export function phase(n) { let ph = 0, s = 0; for (let i = 0; i < n; i++) { s += tab[ph] * (i & 7); ph += 37; if (ph >= 1024) ph -= 1024 } return [s, ph] }
    export function delay(n) { let p = 0, s = 0; for (let i = 0; i < n; i++) { s += buf[p] * 0.5 + i; buf[p] = i; p = p + 1 === 441 ? 0 : p + 1 } return [s, p] }
    export function clamp(n) { let x = 128, s = 0; for (let i = 0; i < n; i++) { x += (i * 37 & 63) - 31; if (x > 255) x = 255; if (x < 0) x = 0; s += tab[x] } return [s, x] }`
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    // (the delay line keeps its samples from call to call: an instance of each for a level)
    const m = run(src, { optimize }), want = oracle(src)
    m.fill(); want.fill()
    for (const name of ['phase', 'delay', 'clamp']) for (const n of [0, 1, 27, 28, 441, 442, 5000]) is(m[name](n), want[name](n), `${name}(${n}) at ${optimize}`)
  }
  if (belowOpt(2) || onWasi()) return
  const body = (optimize, name) => { const s = String(compile(src, { wat: true, optimize })), at = s.indexOf(`(func $${name}`); return s.slice(at, s.indexOf('\n  (func ', at + 5)) }
  // (a select into the wrapped local, whatever a copy of the loop named it: `$ph`, `$phint3`)
  const selected = (text, x) => text.split('(local.set $' + x).slice(1).some(rest => /^\w*\s+\(select/.test(rest))
  for (const optimize of levels(2, 'speed')) {
    ok(!selected(body(optimize, 'phase'), 'ph'), `the phase's wrap at ${optimize}: no select`)
    ok(!selected(body(optimize, 'delay'), 'p'), `the ring's reset at ${optimize}: no select`)
  }
  ok(selected(body({ level: 'speed', branchWraps: false }, 'phase'), 'ph'), 'branchWraps: false keeps the select the optimizer made')
  // (the wraps are taken after the rounds are written: a round is of passes that are statements and no test)
  ok(/\$__round/.test(body('speed', 'phase')), 'the phase\'s loop at speed is in rounds all the same')
  ok(selected(body('size', 'phase'), 'ph'), 'the size tier keeps its select')
})
