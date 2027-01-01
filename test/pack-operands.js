// The operands of one statement's arithmetic that are one tree over two adjacent Numbers are the lanes of one vector
// (optimize/pack-operands.js): a sum written out over adjacent elements. Each form is run against the statement as
// written over the same memory; the forms that must stay are held as written; then sums through the compiler.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import { packOperands } from '../src/optimize/pack-operands.js'
import { levels, onKernel } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

const g = n => ['local.get', n], f = v => ['f64.const', v]
const ld = (k, p = '$p') => k ? ['f64.load', `offset=${k}`, g(p)] : ['f64.load', g(p)]
const st = (k, v, p = '$p') => k ? ['f64.store', `offset=${k}`, g(p), v] : ['f64.store', g(p), v]
const fn = (...body) => ['module', ['memory', ['export', '"m"'], 1],
  ['func', '$f', ['export', '"f"'], ['param', '$p', 'i32'], ['param', '$q', 'i32'], ['param', '$a', 'f64'], ['param', '$b', 'f64'], ['local', '$t', 'f64'], ['local', '$n', 'i32'], ...body]]
const inst = (m) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports
// the memory after f(p, q, a, b), from the same fill
const after = (m, args) => {
  const e = inst(m), cells = new Float64Array(e.m.buffer)
  for (let i = 0; i < 64; i++) cells[i] = i % 7 === 3 ? -0 : (i * 37 % 19 - 9) / 4
  cells[5] = NaN; cells[6] = Infinity; cells[9] = -Infinity
  e.f(...args)
  return [...new BigUint64Array(e.m.buffer, 0, 64)].join()
}
const ARGS = [[0, 64, 1.5, -2], [8, 16, 0, -0], [16, 0, NaN, 3], [24, 8, Infinity, -Infinity], [40, 48, 1e300, 1e-300], [32, 32, -0.5, 0.25]]
const count = (m, op) => JSON.stringify(m).split(`"${op}`).length - 1

test('pack operands: the operands of a sum written out over adjacent Numbers are the lanes of one vector', () => {
  const mul = (i, j) => ['f64.mul', ld(i), ld(j)], add = (x, y) => ['f64.add', x, y]
  // three rounds of `body`, then the local stored
  const rounds = (...body) => [['local.set', '$n', ['i32.const', 3]], ['local.set', '$t', g('$a')],
    ['loop', '$l', ...body, ['br_if', '$l', ['local.tee', '$n', ['i32.sub', g('$n'), ['i32.const', 1]]]]], st(256, g('$t'))]
  const FORMS = {
    'two products': [st(256, add(mul(0, 32), mul(8, 40)))],
    'five products added to a local': [st(256, add(g('$a'), add(add(add(add(mul(0, 32), mul(8, 40)), mul(16, 48)), mul(24, 56)), mul(32, 64))))],
    'the second and third of a sum': [st(256, add(add(g('$b'), mul(0, 32)), mul(8, 40)))],
    'two squares': [st(256, add(mul(0, 0), mul(8, 8)))],
    'a difference of quotients': [st(256, ['f64.sub', ['f64.div', ld(0), ld(16)], ['f64.div', ld(8), ld(24)]])],
    'operands crossed': [st(256, add(mul(0, 32), mul(40, 8)))],
    'a least of two sums': [['local.set', '$t', ['f64.min', add(ld(0), ld(32)), add(ld(8), ld(40))]], st(256, g('$t'))],
    'in a test': [['if', ['f64.gt', add(mul(0, 32), mul(8, 40)), g('$a')], ['then', st(256, g('$b'))]]],
    'a sum carried round a loop': rounds(['local.set', '$t', add(g('$t'), add(mul(0, 32), mul(8, 40)))]),
  }
  for (const [name, body] of Object.entries(FORMS)) {
    const written = fn(...structuredClone(body)), packed = fn(...structuredClone(body))
    packOperands(packed)
    const vectors = count(packed, 'local.tee","$pairv')
    is([vectors > 0, count(packed, 'f64x2.extract_lane')], [true, 2 * vectors], `${name}: a vector, a lane each`)
    for (const args of ARGS) is(after(packed, args), after(written, args), `${name}: f(${args})`)
  }
  const five = fn(...structuredClone(FORMS['five products added to a local']))
  packOperands(five)
  is([count(five, 'f64x2.mul'), count(five, 'f64.mul'), count(five, 'f64.add')], [2, 1, 5], 'five products: two multiplies of two lanes and one of one, the five additions in their order')
  const KEPT = {
    'one read and a local each': [st(256, add(['f64.mul', ld(0), g('$a')], ['f64.mul', ld(8), g('$a')]))],
    'two reads': [st(256, add(ld(0), ld(8)))],
    'reads a slot apart': [st(256, add(mul(0, 32), mul(16, 48)))],
    'two bases': [st(256, add(mul(0, 32), ['f64.mul', ld(8, '$q'), ld(40, '$q')]))],
    'a slot just stored': [st(8, g('$a')), st(256, add(mul(0, 32), mul(8, 40)))],
    'a local set in an operand': [st(256, add(['f64.mul', ld(0), ['local.tee', '$t', ld(32)]], ['f64.mul', ld(8), ld(40)]))],
    // a store of the loop may be any round's: the two slots read are the two the last rounds stored
    'a loop that stores Numbers': rounds(st(16, add(mul(0, 32), mul(8, 40))), ['local.set', '$t', ld(16)]),
    'a loop that calls': [['local.set', '$n', ['i32.const', 2]], ['loop', '$l', ['local.set', '$t', add(mul(0, 32), mul(8, 40))], ['if', ['i32.eqz', g('$n')], ['then', ['call', '$f', g('$p'), g('$q'), g('$a'), g('$b')]]], ['br_if', '$l', ['local.tee', '$n', ['i32.sub', g('$n'), ['i32.const', 1]]]]]],
  }
  for (const [name, body] of Object.entries(KEPT)) {
    const m = fn(...structuredClone(body)), text = JSON.stringify(m)
    packOperands(m)
    is(JSON.stringify(m), text, name)
  }
})

test('pack operands: a sum written out over adjacent elements answers what the host answers', () => {
  // (fractions: the order of the additions shows in the last bits; whole numbers for the levels that reorder a sum)
  const data = `const mk = (n, k, whole) => { const a = new Float64Array(n + 8); let s = 0x1234abcd + k | 0; for (let i = 0; i < a.length; i++) { s = Math.imul(s, 1664525) + 1013904223 | 0; const v = s / 2097152 + 1 / (i + 3); a[i] = whole ? Math.round(v) : v } if (k === 2 && n > 6) { a[3] = Infinity; a[5] = -0; a[6] = NaN } return a }\n`
  const KERNELS = {
    'a dot product unrolled by five': `const dot = (x, y, n) => { let s = 0; const m = n % 5; for (let i = 0; i < m; i++) s += x[i] * y[i]; for (let i = m; i < n; i += 5) s += x[i] * y[i] + x[i + 1] * y[i + 1] + x[i + 2] * y[i + 2] + x[i + 3] * y[i + 3] + x[i + 4] * y[i + 4]; return s }
      export let run = (n, k, whole) => dot(mk(n, k, whole), mk(n, k + 1, whole), n)`,
    'products of three by pairs, weighed': `const tri = (x, y, z, n) => { let s = 0; for (let i = n % 2; i < n; i += 2) s = s * 0.75 + (x[i] * y[i] * z[i] + x[i + 1] * y[i + 1] * z[i + 1]); return s }
      export let run = (n, k, whole) => tri(mk(n, k, whole), mk(n, k + 1, whole), mk(n, k + 2, whole), n)`,
    // each round reads the two elements the last two stored
    'a recurrence over its own last two': `const rec = (y, c, n) => { for (let i = 2; i < n; i++) y[i] = c[0] * y[i - 2] + c[1] * y[i - 1]; return y[n - 1] + y[n >> 1] }
      export let run = (n, k, whole) => { const y = mk(n, k, whole), c = new Float64Array(2); c[0] = whole ? -1 : -0.81; c[1] = whole ? 1 : 1.8; return n < 2 ? 0 : rec(y, c, n) }`,
  }
  const exact = { level: 'speed', relaxedFloat: false }
  for (const [name, src] of Object.entries(KERNELS)) {
    const want = oracle(data + src).run
    for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels(exact, { ...exact, packOperands: false }, { ...exact, simd: false })])) {
      const got = jz(data + src, { optimize }).exports.run
      for (const n of [0, 1, 2, 4, 5, 9, 10, 23, 64]) for (const k of [0, 1, 2]) {
        is(got(n, k, 1), want(n, k, 1), `${name} at ${JSON.stringify(optimize)}: run(${n}, ${k}) over whole numbers`)
        if (optimize !== 'speed' && optimize !== 3) is(got(n, k, 0), want(n, k, 0), `${name} at ${JSON.stringify(optimize)}: run(${n}, ${k})`)
      }
    }
  }
  if (onKernel()) return
  // (products of two lanes: what makes the data has some of its own)
  const paired = (name, optimize) => compile(data + KERNELS[name], { optimize, wat: true }).split('(f64x2.mul').length - 1
  const more = (name) => paired(name, exact) - paired(name, { ...exact, packOperands: false })
  for (const name of ['a dot product unrolled by five', 'products of three by pairs, weighed']) ok(more(name) > 0, `${name}: its terms are lanes at JavaScript's floats`)
  is(more('a recurrence over its own last two'), 0, 'a recurrence: its two elements read one by one')
})

// A chain of sums whose operands are no pair (a running hash of loads) is walked once a pair of
// trees: an operator that commutes pairs its operands both ways, and a tree beside one of another
// form is padded a level at a time, so a walk that met each pair anew was eight times the work a
// level (eight levels: 16 million calls, twelve: the compile of a loop of eight such trips never
// ended). The statement stays as written, and its tree a tree: no node in two places.
test('pack operands: a deep chain of sums no pair of whose operands packs is walked once a pair', () => {
  const chain = (depth) => {
    let t = g('$a')
    for (let k = 0; k < depth; k++) t = ['f64.add', ['f64.add', ['f64.mul', t, f(3)], ld(k * 8)], ['f64.add', ld(k * 8 + 320), ld(k * 8 + 640)]]
    return ['func', '$f', ['param', '$p', 'i32'], ['param', '$a', 'f64'], ['result', 'f64'], ['local.set', '$a', t], g('$a')]
  }
  for (const depth of [8, 40]) {
    const f0 = chain(depth), was = JSON.stringify(f0), at = performance.now()
    packOperands([f0])
    ok(performance.now() - at < 5000, `${depth} levels in under five seconds`)
    is(JSON.stringify(f0), was, `${depth} levels: as written`)
  }
  // (a chain that does pack: the lanes it takes hold each node once)
  let t = ['f64.mul', ld(0), ld(800)]
  for (let k = 1; k < 24; k++) t = ['f64.add', t, ['f64.mul', ld(k * 8), ld(800 + k * 8)]]
  const sum = ['func', '$f', ['param', '$p', 'i32'], ['param', '$a', 'f64'], ['result', 'f64'], ['local.set', '$a', t], g('$a')]
  packOperands([sum])
  const met = new Set()
  let twice = 0
  const once = (n) => { if (!Array.isArray(n)) return; if (met.has(n)) twice++; met.add(n); n.forEach(once) }
  once(sum)
  ok(count(sum, 'f64x2.mul') >= 12, 'the products in lanes')
  is(twice, 0, 'no node in two places')
})
