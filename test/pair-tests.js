// Tests of one shape joined by `|` or `&` run two to a vector
// (src/optimize/pair-tests.js), a test of a choice between literals is the
// choice between its answers (src/optimize/tested-choices.js), and an `and` whose
// second test grew float tests runs it where the first holds (src/optimize/short-ands.js).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { oracle, jz, compile, funcWat } from './util.js'
import parseWat from 'watr/parse'
import { pairTests } from '../src/optimize/pair-tests.js'
import { foldTestedChoices } from '../src/optimize/tested-choices.js'
import { shortAnds } from '../src/optimize/short-ands.js'

const g = (n) => ['local.get', n], f = (v) => ['f64.const', v]
const plane = (a, c) => ['f64.lt', ['f64.add', ['f64.mul', g(a), g('$x')], g(c)], g('$r')]
const or = (...t) => t.reduce((a, b) => ['i32.or', a, b])
const fn = (cond) => ['func', '$f', ['param', '$x', 'f64'], ['param', '$r', 'f64'], ...['$a0', '$a1', '$a2', '$a3', '$c0', '$c1', '$c2', '$c3'].map(n => ['param', n, 'f64']),
  ['local', '$v', 'i32'], ['loop', '$L', ['local.set', '$v', cond], ['br_if', '$L', g('$v')]]]

test('pairTests: four tests of one shape join as two vector tests, their lanes packed ahead of the loop', () => {
  const out = pairTests(['module', fn(or(plane('$a0', '$c0'), plane('$a1', '$c1'), plane('$a2', '$c2'), plane('$a3', '$c3')))])[1]
  const loop = out.find(n => Array.isArray(n) && n[0] === 'loop')
  const set = loop[2]
  is(set[2][0], 'v128.any_true', 'the join is a vector test')
  is(set[2][1][0], 'v128.or', 'of two pairs')
  ok(out.filter(n => Array.isArray(n) && n[0] === 'local.set' && Array.isArray(n[2]) && n[2][0] === 'f64x2.replace_lane').length === 4, 'each pair\'s multipliers and addends packed once ahead')
  ok(JSON.stringify(set).includes(JSON.stringify(['f64x2.splat', g('$x')])), 'the shared leaf a splat')
})

test('pairTests: tests of two shapes, a join of three, and a tee read past the join keep their scalars', () => {
  const kept = (cond, why) => { const m = ['module', fn(cond)], before = JSON.parse(JSON.stringify(m)); is(pairTests(m), before, why) }
  kept(or(plane('$a0', '$c0'), ['f64.gt', g('$x'), g('$r')], plane('$a2', '$c2'), plane('$a3', '$c3')), 'two shapes')
  kept(or(plane('$a0', '$c0'), plane('$a1', '$c1'), plane('$a2', '$c2')), 'three tests')
  const teed = ['f64.lt', ['local.tee', '$t', ['f64.add', ['f64.mul', g('$a0'), g('$x')], g('$c0')]], g('$r')]
  const m = ['module', ['func', '$f', ['param', '$x', 'f64'], ['param', '$r', 'f64'], ...['$a0', '$a1', '$a2', '$a3', '$c0', '$c1', '$c2', '$c3'].map(n => ['param', n, 'f64']),
    ['local', '$v', 'i32'], ['local', '$t', 'f64'], ['loop', '$L', ['local.set', '$v', or(teed, plane('$a1', '$c1'), plane('$a2', '$c2'), plane('$a3', '$c3'))], ['br_if', '$L', ['f64.lt', g('$t'), g('$r')]]]]]
  const before = JSON.parse(JSON.stringify(m))
  is(pairTests(m), before, 'a tee the loop reads after the join')
  is(pairTests(['module', fn(or(plane('$a0', '$c0'), plane('$a1', '$c1'), plane('$a2', '$c2'), plane('$a3', '$c3')))], { simd: false })[1], fn(or(plane('$a0', '$c0'), plane('$a1', '$c1'), plane('$a2', '$c2'), plane('$a3', '$c3'))), 'without SIMD')
})

test('testedChoices: a test of a choice between literals is the choice between its answers', () => {
  const c = ['f64.lt', g('$x'), g('$r')]
  const fold = (e) => foldTestedChoices(['module', ['func', '$f', ['param', '$x', 'f64'], ['param', '$r', 'f64'], ['drop', e]]])[1][4][1]
  is(fold(['f64.ne', ['select', f(0), f(1), c], f(0)]), ['i32.eqz', c], 'zero where the test holds: the test inverted')
  is(fold(['f64.ne', ['select', f(1), f(0), c], f(0)]), ['i32.ne', c, ['i32.const', 0]], 'one where it holds: the test')
  is(fold(['f64.lt', f(0.5), ['select', f(1), f(2), c]]), ['i32.const', 1], 'answers that agree')
  is(fold(['f64.ne', ['select', f(0), g('$x'), c], f(0)]), ['f64.ne', ['select', f(0), g('$x'), c], f(0)], 'an arm that is no literal')
  // (0.1 and 0.10000000001 are one f32: f32.lt of them is false, as a double's test is not)
  const f32 = (v) => ['f32.const', v]
  is(fold(['f32.lt', ['select', f32(0.1), f32(1), c], f32(0.10000000001)]), ['i32.const', 0], 'f32 literals compared as f32s')
})

// Joins of every shape over values of every float kind, the host's answers.
const JOINS = `
export let run = (s, mode) => {
  const a = new Float64Array(8), c = new Float64Array(8)
  for (let k = 0; k < 8; k++) { a[k] = Math.sin(s + k); c[k] = mode === 1 && k === 3 ? NaN : Math.cos(s * k) - 0.5 }
  const a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3], a4 = a[4], c0 = c[0], c1 = c[1], c2 = c[2], c3 = c[3], c4 = c[4]
  let any = 0, all = 0, odd = 0
  for (let i = 0; i < 64; i++) {
    const x = mode === 2 && i % 9 === 0 ? -0 : (i - 32) / 8, r = i % 5 - 2
    if ((a0 * x + c0 < r) | (a1 * x + c1 < r) | (a2 * x + c2 < r) | (a3 * x + c3 < r)) any++
    if ((a0 * x - c0 >= r) & (a1 * x - c1 >= r) & (a2 * x - c2 >= r) & (a3 * x - c3 >= r)) all++
    if ((a0 * x + c0 < r) | (a1 * x + c1 < r) | (a2 * x + c2 < r) | (a3 * x + c3 < r) | (a4 * x + c4 < r)) odd++
  }
  return any + '/' + all + '/' + odd
}`

test('pairTests: paired joins agree with the host with and without the vectors', () => {
  const native = oracle(JOINS).run
  for (const optimize of [...levels(0, 2, 3, 'size'), { level: 'speed', pairTests: false, testedChoices: false }]) {
    const wasm = jz(JOINS, { optimize }).exports.run
    for (const mode of [0, 1, 2]) for (const s of [0, 0.7, 2.3]) is(wasm(s, mode), native(s, mode), `${JSON.stringify(optimize)}: mode ${mode}, s ${s}`)
  }
})

test('shortAnds: an and whose second test holds float tests of its own runs it where the first holds', () => {
  const lt = (a) => ['f64.lt', g(a), f(0)], ne = (a, b) => ['i32.ne', lt(a), lt(b)]
  const run = (e) => shortAnds(['module', ['func', '$f', ['param', '$x', 'f64'], ['param', '$r', 'f64'], ['drop', e]]])[1][4][1]
  is(run(['i32.and', ne('$x', '$r'), ne('$r', '$x')]), ['if', ['result', 'i32'], ne('$x', '$r'), ['then', ne('$r', '$x')], ['else', ['i32.const', 0]]], 'two inequalities of four float tests')
  is(run(['i32.and', ['i32.eq', g('$i'), g('$j')], ne('$r', '$x')]), ['if', ['result', 'i32'], ['i32.eq', g('$i'), g('$j')], ['then', ne('$r', '$x')], ['else', ['i32.const', 0]]], 'a word test first')
  const kept = (e, why) => is(run(e), JSON.parse(JSON.stringify(e)), why)
  kept(['i32.and', lt('$x'), lt('$r')], 'a second test that is one float test: a range stays one word')
  kept(['i32.or', ne('$x', '$r'), ne('$r', '$x')], 'an or')
  kept(['i32.and', ne('$x', '$r'), ['i32.ne', ['local.tee', '$t', lt('$r')], lt('$x')]], 'a second test that writes a local')
  kept(['i32.and', ne('$x', '$r'), ['i32.ne', ['f64.lt', ['call', '$g'], f(0)], lt('$x')]], 'a second test that calls')
  kept(['i32.and', ne('$x', '$r'), ['i32.ne', ['f64.lt', ['f64.convert_i32_s', ['memory.grow', ['i32.const', 1]]], f(0)], lt('$x')]], 'a second test that grows the memory')
  kept(['i32.and', g('$n'), ne('$r', '$x')], 'a first operand that is no test: its word may be neither 0 nor 1')
  kept(['i32.and', ne('$x', '$r'), ['i32.wrap_i64', ['i64.const', 3]]], 'a second operand that is no test')
  kept(['i32.and', ne('$x', '$r'), ['i32.add', lt('$r'), lt('$x')]], 'a second operand that counts its two float tests: 2 is no answer of an and')
  kept(['i32.and', ne('$x', '$r'), ['i32.or', g('$n'), ne('$r', '$x')]], 'a second operand that joins a word that is no test')
  kept(['i32.and', ['i32.eq', g('$i'), g('$j')], ['i32.ne', ['i32.lt_s', g('$i'), g('$j')], ['i32.eqz', g('$j')]]], 'word tests alone')
  // (a function of the runtime's is left as its author wrote it)
  const helper = () => ['module', ['func', '$__helper', ['param', '$x', 'f64'], ['param', '$r', 'f64'], ['drop', ['i32.and', ne('$x', '$r'), ne('$r', '$x')]]]]
  is(shortAnds(helper(), { user: (name) => !name.startsWith('$__') }), helper(), 'a function that is not the program\'s')
})

// A crossing test as a geometry library writes it: four signs named, two inequalities of them joined. The
// emitter joins the two bitwise (four locals compared), and the forwarding writes the four float tests inside.
const CROSS = `
const area2 = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
function crosses(ax, ay, bx, by, cx, cy, dx, dy) {
  const l1 = area2(ax, ay, bx, by, cx, cy) < 0, l2 = area2(ax, ay, bx, by, dx, dy) < 0
  const l3 = area2(cx, cy, dx, dy, ax, ay) < 0, l4 = area2(cx, cy, dx, dy, bx, by) < 0
  return l1 !== l2 && l3 !== l4
}
const P = new Float64Array(96)
for (let i = 0; i < 96; i++) P[i] = (i * 37) % 23 - 11 + ((i * 5) % 4) / 4
export let count = (n, step) => { let c = 0; for (let i = 0; i + 7 < n; i += step) if (crosses(P[i], P[i + 1], P[i + 2], P[i + 3], P[i + 4], P[i + 5], P[i + 6], P[i + 7])) c++; return c }`

test('shortAnds: a crossing test of four signs branches on its first inequality', () => {
  const native = oracle(CROSS).count
  for (const optimize of [...levels(0, 2, 3, 'size'), 'speed', { level: 'speed', shortAnds: false }]) {
    const wasm = jz(CROSS, { optimize }).exports.count
    for (const [n, step] of [[96, 2], [96, 1], [40, 3], [8, 2], [7, 2], [0, 1]]) is(wasm(n, step), native(n, step), `${JSON.stringify(optimize)}: count(${n}, ${step})`)
  }
  // the shape: no `and` whose second operand holds two float tests, where the switch off leaves one
  const floats = (n) => !Array.isArray(n) ? 0 : (typeof n[0] === 'string' && n[0].startsWith('f64.') && ['eq', 'ne', 'lt', 'gt', 'le', 'ge'].includes(n[0].slice(4)) ? 1 : 0) + n.reduce((a, c) => a + floats(c), 0)
  const heavy = (optimize) => { let k = 0; const w = (n) => { if (!Array.isArray(n)) return; if (n[0] === 'i32.and' && n.length === 3 && floats(n[2]) >= 2) k++; n.forEach(w) }; w(parseWat(funcWat(compile(CROSS, { wat: true, optimize }), 'count', 'count$exp'))); return k }
  ok(heavy({ level: 'speed', shortAnds: false }) > 0, 'with the pass off, an and holds the float tests of its second half')
  is(heavy('speed'), 0, 'with it, none does')
  // a helper of the runtime's keeps its own: its author wrote the `and` as it stands (the keyed
  // reads' helpers have one, which of them by the host; the settled tests, off here, would decide it)
  const KEYED = 'export let put = (o, k, v) => { o[k] = v; return o[k] }\nexport let get = (o, k) => o[k]'
  const helpers = (optimize) => new Map(parseWat(compile(KEYED, { wat: true, optimize })).filter(f => Array.isArray(f) && f[0] === 'func' && typeof f[1] === 'string' && f[1].startsWith('$__')).map(f => [f[1], f]))
  const ands = (n) => !Array.isArray(n) ? 0 : (n[0] === 'i32.and' && n.length === 3 && floats(n[2]) >= 2 ? 1 : 0) + n.reduce((a, c) => a + ands(c), 0)
  const tier = { level: 'speed', settledTests: false }, on = helpers(tier), off = helpers({ ...tier, shortAnds: false })
  ok([...on.values()].some(f => ands(f) > 0), 'a helper of a keyed read holds such an and at the speed tier')
  for (const [name, f] of on) if (ands(f) > 0) is(f, off.get(name), `${name} is the same text with the pass off`)
})
