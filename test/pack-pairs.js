// Two stores of Numbers into adjacent slots, their values one tree over two lanes, are one
// vector store (optimize/pack-pairs.js): a record's `x` and `y` stepped a statement each, a
// vector's parts. Each form is run against the statements as written over the same memory; the
// forms that must stay are held as written; then records through the compiler. The operands of
// one statement's arithmetic pack the same way: a sum written out over adjacent elements.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import { packOperands, packPairs } from '../src/optimize/pack-pairs.js'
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

test('pack pairs: two statements over adjacent Numbers are one over two lanes', () => {
  const step = (k, v) => st(k, ['f64.add', ld(k), ['f64.mul', v, f(0.015625)]])
  const FORMS = {
    'two fields stepped by two more': [step(0, ld(16)), step(8, ld(24))],
    'the second by a local': [step(0, ld(16)), step(8, g('$a'))],
    'the first by a local': [step(0, g('$a')), step(8, ld(24))],
    'the high slot first': [step(8, ld(24)), step(0, ld(16))],
    'one value for both': [st(0, ['f64.mul', ld(0), g('$a')]), st(8, ['f64.mul', ld(8), g('$a')])],
    'two literals': [st(0, ['f64.sub', ld(0), f(0.5)]), st(8, ['f64.sub', ld(8), f(-2)])],
    'operands crossed': [st(0, ['f64.add', ld(0), ld(32)]), st(8, ['f64.add', ld(40), ld(8)])],
    'one operand deep': [st(0, ['f64.neg', ['f64.sqrt', ['f64.abs', ld(0)]]]), st(8, ['f64.neg', ['f64.sqrt', ['f64.abs', ld(8)]]])],
    'a least and a most': [st(0, ['f64.min', ['f64.max', ld(0), g('$a')], g('$b')]), st(8, ['f64.min', ['f64.max', ld(8), g('$a')], g('$b')])],
    'a division and a floor': [st(0, ['f64.floor', ['f64.div', ld(0), g('$a')]]), st(8, ['f64.floor', ['f64.div', ld(8), g('$a')]])],
    'trees of no common form under one operator': [st(0, ['f64.add', ['f64.mul', ld(0), ld(16)], ['f64.mul', g('$a'), g('$b')]]), st(8, ['f64.add', ['f64.mul', ld(8), ld(24)], ['f64.sqrt', g('$a')]])],
    'a local set between pairs': [['local.set', '$t', ['f64.add', ld(24), f(-0.153125)]], step(0, ld(16)), step(8, g('$t')), st(24, g('$t'))],
    'two pairs in a row': [step(0, ld(32)), step(8, ld(40)), step(16, ld(48)), step(24, ld(56))],
    'reads a slot apart': [st(0, ['f64.sub', ld(0), ld(32)]), st(8, ['f64.sub', ld(8), ld(48)])],
    'a sum beside a bare read': [step(0, ld(16)), st(8, ['f64.add', ld(8), ['f64.mul', ['f64.add', ld(24), f(-0.153125)], f(0.015625)]])],
    // (the local's tree reads the local: its value before the statement, which no vector made there replaces)
    'a local stepped in place between pairs': [['local.set', '$t', ld(24)], ['local.set', '$t', ['f64.add', g('$t'), f(0.25)]], step(0, ld(16)), step(8, g('$t')), st(24, g('$t'))],
    'a local scaled in place, twice': [['local.set', '$t', ld(24)], ['local.set', '$t', ['f64.mul', g('$t'), f(0.5)]], ['local.set', '$t', ['f64.mul', g('$t'), g('$a')]], step(0, ld(16)), step(8, g('$t')), st(24, g('$t'))],
    'a product beside a bare read, crossed': [st(0, ['f64.add', ld(0), ['f64.mul', ['f64.mul', f(1.5), ld(16)], f(0.25)]]), st(8, ['f64.add', ld(8), ['f64.mul', ld(24), f(0.25)]])],
    'a quotient and a difference beside bare reads': [st(0, ['f64.mul', ld(0), ['f64.div', ld(16), g('$a')]]), st(8, ['f64.mul', ld(8), ld(24)]), st(16, ['f64.add', ld(16), ['f64.sub', ld(32), g('$b')]]), st(24, ['f64.add', ld(24), ld(40)])],
  }
  for (const [name, body] of Object.entries(FORMS)) {
    const written = fn(...structuredClone(body)), packed = fn(...structuredClone(body))
    packPairs(packed)
    ok(count(packed, 'v128.store') > 0, `${name}: packed`)
    for (const args of ARGS) is(after(packed, args), after(written, args), `${name}: f(${args})`)
  }
  const twice = fn(...structuredClone(FORMS['two pairs in a row']))
  packPairs(twice)
  is([count(twice, 'v128.store'), count(twice, 'f64.store')], [2, 0], 'four statements: two vector stores')
  const mixed = fn(...structuredClone(FORMS['the second by a local']))
  packPairs(mixed)
  is([count(mixed, 'v128.load64_zero'), count(mixed, 'f64x2.replace_lane')], [1, 1], 'a read beside a local: the read\'s lane, the local set into the other')
  // a read beside a sum of a constant: the read is the sum of -0, the two one add of adjacent slots
  for (const name of ['a sum beside a bare read', 'a local set between pairs']) {
    const m = fn(...structuredClone(FORMS[name]))
    packPairs(m)
    is([count(m, 'f64x2.replace_lane'), count(m, 'v128.load64_zero'), count(m, 'f64x2.add')], [0, 0, 2], `${name}: no lane set apart, the velocity one add`)
  }
  // under a sign operator the bare read is not padded (a sign keeps a NaN's payload): set apart
  const sign = fn(st(0, ['f64.add', ld(0), ['f64.neg', ld(16)]]), st(8, ['f64.add', ld(8), ['f64.neg', ['f64.add', ld(24), f(-0.5)]]]))
  const signWritten = structuredClone(sign)
  packPairs(sign)
  is([count(sign, 'f64x2.replace_lane'), JSON.stringify(sign).includes('"-0"')], [1, false], 'a bare read under a sign: set apart, not padded')
  for (const args of ARGS) is(after(sign, args), after(signWritten, args), `a bare read under a sign: f(${args})`)
  const local = fn(...structuredClone(FORMS['a local set between pairs']))
  packPairs(local)
  is([count(local, 'f64x2.extract_lane'), count(local, '$pairv0')], [1, 4], 'a local set to the sum: the vector made where it was set, the local its lane, the pair reading the vector')
})

test('pack pairs: what is no pair stays as written', () => {
  const step = (k, v) => st(k, ['f64.add', ld(k), ['f64.mul', v, f(0.015625)]])
  const KEPT = {
    'slots a slot apart': [step(0, ld(32)), step(16, ld(40))],
    'one slot twice': [step(0, ld(16)), step(0, ld(24))],
    'two bases': [step(0, ld(16)), st(8, ['f64.add', ld(8, '$q'), g('$a')], '$q')],
    'a statement between': [step(0, ld(16)), ['local.set', '$t', g('$a')], step(8, ld(24))],
    'the second reads what the first stores': [step(0, ld(16)), st(8, ['f64.add', ld(8), ['f64.mul', ld(0), f(2)]])],
    'the second reads through a base that may be the first\'s': [step(0, ld(16)), st(8, ['f64.add', ld(8), ld(0, '$q')])],
    'two bases, the values reading the first': [st(0, ['f64.add', ld(0), ld(16)]), st(8, ['f64.add', ld(8), ld(24)], '$q')],
    'a local set in a value': [st(0, ['f64.mul', ['f64.mul', ld(0), ld(16)], ['local.tee', '$t', g('$a')]]), st(8, ['f64.mul', ['f64.mul', ld(8), ld(24)], g('$t')])],
    'a store inside a value': [st(0, ['f64.mul', ['f64.mul', ld(0), ld(16)], ld(32)]), st(8, ['f64.mul', ['f64.mul', ld(8), ld(24)], ['block', ['result', 'f64'], st(48, g('$a')), ld(40)]])],
    'reads through another base': [st(0, ['f64.add', ld(0), ['f64.mul', ld(16), ld(0, '$q')]]), st(8, ['f64.add', ld(8), ['f64.mul', ld(24), ld(8, '$q')]])],
    'two copies': [st(0, g('$a')), st(8, g('$b'))],
    'one operator saved': [st(0, ['f64.neg', g('$a')]), st(8, ['f64.neg', g('$b')])],
    'single floats': [['f32.store', g('$p'), ['f32.demote_f64', g('$a')]], ['f32.store', 'offset=4', g('$p'), ['f32.demote_f64', g('$b')]]],
    // the bare value stored as it is: padded, its bits would go through arithmetic into memory
    'a bare read stored beside a sum': [st(0, ld(16)), st(8, ['f64.add', ld(24), f(-0.153125)])],
  }
  for (const [name, body] of Object.entries(KEPT)) {
    const m = fn(...structuredClone(body)), text = JSON.stringify(m)
    packPairs(m)
    is(JSON.stringify(m), text, name)
  }
  // the bare value's slot written between the local's statement and the pair: read where it is, apart
  const between = fn(['local.set', '$t', ['f64.add', ld(24), f(-0.153125)]], st(16, g('$b')), step(0, ld(16)), step(8, g('$t')), st(24, g('$t')))
  const asWritten = structuredClone(between)
  packPairs(between)
  is([count(between, 'f64x2.extract_lane'), count(between, 'f64x2.replace_lane')], [0, 1], 'the bare slot written after the local is set: no vector made there')
  for (const args of ARGS) is(after(between, args), after(asWritten, args), `the bare slot written between: f(${args})`)
  // a read of two slots one of which the list just stored as a Number is read slot by slot
  const stored = fn(st(16, g('$a')), st(0, ['f64.add', ld(0), ld(16)]), st(8, ['f64.add', ld(8), ld(24)]))
  const written = structuredClone(stored)
  packPairs(stored)
  is([count(stored, 'v128.store'), count(stored, 'v128.load"')], [1, 1], 'a slot just stored: the pair is packed, the two slots it was stored into read apart')
  for (const args of ARGS) is(after(stored, args), after(written, args), `a slot just stored: f(${args})`)
})

test('pack pairs: records stepped a field a statement answer what the host answers', () => {
  const mk = `const mk = (n) => { const ps = []; for (let i = 0; i < n; i++) ps.push({ x: i * 0.5, y: 1 - i, vx: (i & 3) - 1.5, vy: i % 5 }); return ps }\n`
  const sum = `let t = 0; for (let i = 0; i < ps.length; i++) t = t * 1.0625 + ps[i].x - ps[i].y * 0.5 + ps[i].vy; return t`
  const KERNELS = {
    'a particle under gravity': `const step = (ps) => { for (let i = 0; i < ps.length; i++) { const p = ps[i]; const nvy = p.vy - 0.153125; p.x = p.x + p.vx * 0.015625; p.y = p.y + nvy * 0.015625; p.vy = nvy } }
      export let run = (n) => { const ps = mk(n); for (let f = 0; f < 5; f++) step(ps); ${sum} }`,
    'positions scaled': `const scale = (ps, k) => { for (let i = 0; i < ps.length; i++) { const p = ps[i]; p.x = p.x * k; p.y = p.y * k } }
      export let run = (n) => { const ps = mk(n); scale(ps, 1.5); scale(ps, -0.25); ${sum} }`,
    'the second field reads the first': `const lean = (ps) => { for (let i = 0; i < ps.length; i++) { const p = ps[i]; p.x = p.x + p.vx; p.y = p.y + p.x } }
      export let run = (n) => { const ps = mk(n); lean(ps); lean(ps); ${sum} }`,
  }
  for (const [name, src] of Object.entries(KERNELS)) {
    const want = oracle(mk + src).run
    // (the pairs are the speed tier's: every leg runs it there, beside its own levels)
    for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels({ level: 'speed', packPairs: false }, { level: 'speed', simd: false })])) {
      const got = jz(mk + src, { optimize }).exports.run
      for (const n of [0, 1, 2, 3, 4, 5, 9, 40]) is(got(n), want(n), `${name} at ${JSON.stringify(optimize)}: run(${n})`)
    }
  }
  if (onKernel()) return
  const lanes = (src, optimize) => compile(mk + src, { optimize, wat: true }).includes('f64x2.replace_lane') || compile(mk + src, { optimize, wat: true }).includes('(v128.store')
  ok(lanes(KERNELS['a particle under gravity'], 'speed'), 'a particle under gravity: its position is one vector at speed')
  ok(lanes(KERNELS['positions scaled'], 'speed'), 'positions scaled: one vector')
  ok(!lanes(KERNELS['a particle under gravity'], { level: 'speed', packPairs: false }), 'none with the pass off')
  ok(!lanes(KERNELS['a particle under gravity'], { level: 'speed', simd: false }), 'none without SIMD')
  ok(!lanes(KERNELS['a particle under gravity'], 2), 'none at the default level')
})

test('pack pairs: a velocity stepped in one field beside both positions answers what the host answers', () => {
  // the shape of a record under constant acceleration: the velocity's step in a local, both positions
  // stepped by the velocity: the bare field's lane is the step's own operator with its identity.
  // The fields hold -0, NaN and the infinities: x + -0 is x for each, x + 0 is not (-0)
  // (the fields made by arithmetic: a read of an array's element may be undefined, and such fields
  // are read through a check no pair packs)
  const src = `const val = (k) => k % 5 === 0 ? -0 : k % 5 === 1 ? Infinity : k % 5 === 2 ? -Infinity : k % 7 === 6 ? NaN : k % 7 === 3 ? 1e308 : k * 0.75 - 3
  const mk = (n) => { const ps = []; for (let i = 0; i < n; i++) ps.push({ x: val(i), y: val(i + 1), vx: val(i + 2), vy: val(i + 3) }); return ps }
  const show = (v) => v === 0 ? (1 / v < 0 ? '-0' : '0') : String(v)
  const fall = (ps) => { for (let i = 0; i < ps.length; i++) { const p = ps[i]; const nvy = p.vy + -0.153125; p.x = p.x + p.vx * 0.5; p.y = p.y + nvy * 0.5; p.vy = nvy } }
  const rush = (ps) => { for (let i = 0; i < ps.length; i++) { const p = ps[i]; const nvy = p.vy - Infinity; p.x = p.x + p.vx * 0.25; p.y = p.y + nvy * 0.25; p.vy = nvy } }
  const scale = (ps) => { for (let i = 0; i < ps.length; i++) { const p = ps[i]; const nvx = p.vx * 1.5; p.x = p.x - nvx; p.y = p.y - p.vy; p.vx = nvx } }
  export let run = (n, k) => { const ps = mk(n); fall(ps); if (k & 1) rush(ps); if (k & 2) scale(ps); fall(ps); let s = ''; for (let i = 0; i < ps.length; i++) s += show(ps[i].x) + ',' + show(ps[i].y) + ',' + show(ps[i].vx) + ',' + show(ps[i].vy) + ';'; return s }
  // the bare field escapes: stored as it is beside the velocity's step, the rule does not apply
  export let copy = (n) => { const ps = mk(n); for (let i = 0; i < ps.length; i++) { const p = ps[i]; const nvy = p.vy + 0.25; p.x = p.vx; p.y = nvy; p.vy = nvy } let s = ''; for (let i = 0; i < ps.length; i++) s += show(ps[i].x) + ',' + show(ps[i].y) + ';'; return s }`
  const want = oracle(src)
  for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels({ level: 'speed', packPairs: false })])) {
    const got = jz(src, { optimize }).exports
    for (const n of [0, 1, 4, 10, 23]) for (const k of [0, 1, 2, 3]) is(got.run(n, k), want.run(n, k), `${JSON.stringify(optimize)}: run(${n}, ${k})`)
    for (const n of [0, 3, 10]) is(got.copy(n), want.copy(n), `${JSON.stringify(optimize)}: copy(${n})`)
  }
  if (onKernel()) return
  const wat = compile(src, { optimize: 'speed', wat: true })
  ok(!wat.includes('f64x2.replace_lane') && !wat.includes('v128.load64_zero'), 'at speed no pair is set a lane at a time')
  ok(wat.includes('f64x2.extract_lane'), 'at speed the velocity is a lane of the vector')
})

test('pack pairs: the operands of a sum written out over adjacent Numbers are the lanes of one vector', () => {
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

test('pack pairs: a sum written out over adjacent elements answers what the host answers', () => {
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
    for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels(exact, { ...exact, packPairs: false }, { ...exact, simd: false })])) {
      const got = jz(data + src, { optimize }).exports.run
      for (const n of [0, 1, 2, 4, 5, 9, 10, 23, 64]) for (const k of [0, 1, 2]) {
        is(got(n, k, 1), want(n, k, 1), `${name} at ${JSON.stringify(optimize)}: run(${n}, ${k}) over whole numbers`)
        if (optimize !== 'speed' && optimize !== 3) is(got(n, k, 0), want(n, k, 0), `${name} at ${JSON.stringify(optimize)}: run(${n}, ${k})`)
      }
    }
  }
  if (onKernel()) return
  const wat = (name, optimize) => compile(data + KERNELS[name], { optimize, wat: true })
  for (const name of ['a dot product unrolled by five', 'products of three by pairs, weighed']) {
    ok(wat(name, exact).includes('$pairv'), `${name}: its terms are lanes at JavaScript's floats`)
    ok(!wat(name, { ...exact, packPairs: false }).includes('$pairv'), `${name}: none with the pass off`)
  }
  ok(!wat('a recurrence over its own last two', exact).includes('$pairv'), 'a recurrence: its two elements read one by one')
})

// A chain of sums whose operands are no pair (a running hash of loads) is walked once a pair of
// trees: an operator that commutes pairs its operands both ways, and a tree beside one of another
// form is padded a level at a time, so a walk that met each pair anew was eight times the work a
// level (eight levels: 16 million calls, twelve: the compile of a loop of eight such trips never
// ended). The statement stays as written, and its tree a tree: no node in two places.
test('pack pairs: a deep chain of sums no pair of whose operands packs is walked once a pair', () => {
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
