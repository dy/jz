// Statements abreast (optimize/vectorize/abreast.js): a straight line that does one thing to several elements side by
// side stores its lanes. Each form is run against the statements as written over the same memory; then programs through
// the compiler against the host. (test/slp.js: what a view, an alias or a read of the bytes just stored refuses.)
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import { vectorizeLaneLocal } from '../src/optimize/vectorize/index.js'
import { packLines } from '../src/optimize/vectorize/abreast.js'
import { liveSeq } from '../src/optimize/liveness.js'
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

const pack = (m, opts = {}) => { vectorizeLaneLocal(m[2], { slp: true, ...opts }); return m }

test('straight lines: statements over elements side by side are one over their lanes', () => {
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
    'a product beside a bare read, crossed': [st(0, ['f64.add', ld(0), ['f64.mul', ['f64.mul', f(1.5), ld(16)], f(0.25)]]), st(8, ['f64.add', ld(8), ['f64.mul', ld(24), f(0.25)]])],
    'a quotient and a difference beside bare reads': [st(0, ['f64.mul', ld(0), ['f64.div', ld(16), g('$a')]]), st(8, ['f64.mul', ld(8), ld(24)]), st(16, ['f64.add', ld(16), ['f64.sub', ld(32), g('$b')]]), st(24, ['f64.add', ld(24), ld(40)])],
    'a statement between': [step(0, ld(16)), ['local.set', '$t', g('$a')], step(8, ld(24))],
    'a local set in a value': [st(0, ['f64.mul', ['f64.mul', ld(0), ld(16)], ['local.tee', '$t', g('$a')]]), st(8, ['f64.mul', ['f64.mul', ld(8), ld(24)], g('$t')])],
    'a store inside a value': [st(0, ['f64.mul', ['f64.mul', ld(0), ld(16)], ld(32)]), st(8, ['f64.mul', ['f64.mul', ld(8), ld(24)], ['block', ['result', 'f64'], st(48, g('$a')), ld(40)]])],
  }
  for (const [name, body] of Object.entries(FORMS)) {
    const written = fn(...structuredClone(body)), packed = pack(fn(...structuredClone(body)))
    ok(count(packed, 'v128.store') > 0, `${name}: packed`)
    for (const args of ARGS) is(after(packed, args), after(written, args), `${name}: f(${args})`)
  }
})

test('straight lines: a value of a copy\'s own that only later statements read comes out of its lane', () => {
  const step = (k, v) => st(k, ['f64.add', ld(k), ['f64.mul', v, f(0.015625)]]), set = (e) => ['local.set', '$t', e]
  const OUT = {
    'stored past the line': [set(['f64.add', ld(24), f(-0.153125)]), step(0, ld(16)), step(8, g('$t')), st(24, g('$t'))],
    'of the first copy': [set(['f64.mul', ld(16), g('$a')]), step(0, g('$t')), step(8, ['f64.mul', ld(24), g('$b')]), st(16, g('$t'))],
    'read twice': [set(['f64.sub', ld(24), g('$b')]), step(0, ['f64.sub', ld(16), g('$a')]), step(8, g('$t')), st(24, g('$t')), st(40, ['f64.neg', g('$t')])],
    'set again past its last read': [set(['f64.add', ld(24), f(-0.5)]), step(0, ld(16)), step(8, g('$t')), st(24, g('$t')), set(f(1)), st(56, g('$t'))],
  }
  for (const [name, body] of Object.entries(OUT)) {
    const written = fn(...structuredClone(body)), packed = pack(fn(...structuredClone(body)))
    ok(count(packed, 'v128.store') > 0 && count(packed, 'f64.load') === 0, `${name}: packed, nothing read twice`)
    for (const args of ARGS) is(after(packed, args), after(written, args), `${name}: f(${args})`)
  }
  const STAYS = {
    'read between the copies as well': [set(['f64.add', ld(24), f(-0.5)]), step(0, ld(16)), st(40, g('$t')), step(8, g('$t')), st(24, g('$t'))],
    'what a load alone makes': [set(ld(24)), step(0, ld(16)), step(8, g('$t')), st(40, g('$t'))],
  }
  for (const [name, body] of Object.entries(STAYS)) {
    const written = fn(...structuredClone(body)), packed = pack(fn(...structuredClone(body)))
    ok(count(packed, 'v128.store') > 0 && count(packed, 'f64.load') > 0, `${name}: packed, the local as written`)
    for (const args of ARGS) is(after(packed, args), after(written, args), `${name}: f(${args})`)
  }
})

test('straight lines: what is no row stays as written', () => {
  const step = (k, v) => st(k, ['f64.add', ld(k), ['f64.mul', v, f(0.015625)]])
  const KEPT = {
    'slots a slot apart': [step(0, ld(32)), step(16, ld(40))],
    'one slot twice': [step(0, ld(16)), step(0, ld(24))],
    'two bases': [step(0, ld(16)), st(8, ['f64.add', ld(8, '$q'), g('$a')], '$q')],
    'the second reads what the first stores': [step(0, ld(16)), st(8, ['f64.add', ld(8), ['f64.mul', ld(0), f(2)]])],
    'the second reads through a base that may be the first\'s': [step(0, ld(16)), st(8, ['f64.add', ld(8), ld(0, '$q')])],
    'two bases, the values reading the first': [st(0, ['f64.add', ld(0), ld(16)]), st(8, ['f64.add', ld(8), ld(24)], '$q')],
    'reads through another base': [st(0, ['f64.add', ld(0), ['f64.mul', ld(16), ld(0, '$q')]]), st(8, ['f64.add', ld(8), ['f64.mul', ld(24), ld(8, '$q')]])],
    'two copies': [st(0, g('$a')), st(8, g('$b'))],
    'one operator saved': [st(0, ['f64.neg', g('$a')]), st(8, ['f64.neg', g('$b')])],
    'single floats': [['f32.store', g('$p'), ['f32.demote_f64', g('$a')]], ['f32.store', 'offset=4', g('$p'), ['f32.demote_f64', g('$b')]]],
    // the bare value stored as it is: padded, its bits would go through arithmetic into memory
    'a bare read stored beside a sum': [st(0, ld(16)), st(8, ['f64.add', ld(24), f(-0.153125)])],
    // (the lanes save too little beside the local's own way)
    'a local scaled in place, twice': [['local.set', '$t', ld(24)], ['local.set', '$t', ['f64.mul', g('$t'), f(0.5)]], ['local.set', '$t', ['f64.mul', g('$t'), g('$a')]], step(0, ld(16)), step(8, g('$t')), st(24, g('$t'))],
  }
  for (const [name, body] of Object.entries(KEPT)) {
    const written = fn(...structuredClone(body)), packed = pack(fn(...structuredClone(body)))
    is(count(packed, 'v128.store'), 0, name)
    for (const args of ARGS) is(after(packed, args), after(written, args), `${name}: f(${args})`)
  }
})

test('straight lines: records stepped a field a statement answer what the host answers', () => {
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
    for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels({ level: 'speed', slp: false }, { level: 'speed', simd: false })])) {
      const got = jz(mk + src, { optimize }).exports.run
      for (const n of [0, 1, 2, 3, 4, 5, 9, 40]) is(got(n), want(n), `${name} at ${JSON.stringify(optimize)}: run(${n})`)
    }
  }
  if (onKernel()) return
  const lanes = (src, optimize) => compile(mk + src, { optimize, wat: true }).includes('f64x2.replace_lane') || compile(mk + src, { optimize, wat: true }).includes('(v128.store')
  ok(lanes(KERNELS['a particle under gravity'], 'speed'), 'a particle under gravity: its position is one vector at speed')
  ok(lanes(KERNELS['positions scaled'], 'speed'), 'positions scaled: one vector')
  ok(!lanes(KERNELS['a particle under gravity'], { level: 'speed', slp: false }), 'none with the pass off')
  ok(!lanes(KERNELS['a particle under gravity'], { level: 'speed', simd: false }), 'none without SIMD')
})

test('straight lines: a velocity stepped in one field beside both positions answers what the host answers', () => {
  // the shape of a record under constant acceleration: the velocity's step in a local, both positions
  // stepped by the velocity: the bare field's lane is the step's own operator with its identity.
  // The fields hold -0, NaN and the infinities: x + -0 is x for each, x + 0 is not (-0)
  // (the fields made by arithmetic: a read of an array's element may be undefined, and such fields
  // are read through a check no row packs)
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
  for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels({ level: 'speed', slp: false })])) {
    const got = jz(src, { optimize }).exports
    for (const n of [0, 1, 4, 10, 23]) for (const k of [0, 1, 2, 3]) is(got.run(n, k), want.run(n, k), `${JSON.stringify(optimize)}: run(${n}, ${k})`)
    for (const n of [0, 3, 10]) is(got.copy(n), want.copy(n), `${JSON.stringify(optimize)}: copy(${n})`)
  }
  if (onKernel()) return
  const wat = compile(src, { optimize: 'speed', wat: true })
  ok(!wat.includes('f64x2.replace_lane') && !wat.includes('v128.load64_zero'), 'at speed no pair is set a lane at a time')
})

// (gl-matrix's own spelling: every element by its number, the matrix read into locals or through its array. Elements are
// quarters, their products sixteenths: exact in either width)
test('straight lines: a module of matrices in either width answers what the host answers', () => {
  const MATRICES = (ctor) => `const N = 64, A = [], B = [], O = []
const make = (k) => { const m = new ${ctor}(16); for (let i = 0; i < 16; i++) m[i] = (i * 7 + k * 3) % 11 * 0.25 - 1; return m }
for (let i = 0; i < N; i++) { A.push(make(i)); B.push(make(i + 5)); O.push(make(0)) }
const mul = (out, a, b) => {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3], a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7]
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11], a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15]
  let b0 = b[0], b1 = b[1], b2 = b[2], b3 = b[3]
  out[0] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30
  out[1] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31
  out[2] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32
  out[3] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33
  b0 = b[4]; b1 = b[5]; b2 = b[6]; b3 = b[7]
  out[4] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30
  out[5] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31
  out[6] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32
  out[7] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33
  b0 = b[8]; b1 = b[9]; b2 = b[10]; b3 = b[11]
  out[8] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30
  out[9] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31
  out[10] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32
  out[11] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33
  b0 = b[12]; b1 = b[13]; b2 = b[14]; b3 = b[15]
  out[12] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30
  out[13] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31
  out[14] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32
  out[15] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33
}

const copy = (out, a) => {
  out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; out[3] = a[3]; out[4] = a[4]; out[5] = a[5]; out[6] = a[6]; out[7] = a[7]
  out[8] = a[8]; out[9] = a[9]; out[10] = a[10]; out[11] = a[11]; out[12] = a[12]; out[13] = a[13]; out[14] = a[14]; out[15] = a[15]
}
const add = (out, a, b, t) => {
  out[0] = a[0] + b[0] * t; out[1] = a[1] + b[1] * t; out[2] = a[2] + b[2] * t; out[3] = a[3] + b[3] * t
}
const point = (out, a, m) => {
  const x = a[0], y = a[1], z = a[2], w = a[3]
  out[0] = m[0] * x + m[4] * y + m[8] * z + m[12] * w
  out[1] = m[1] * x + m[5] * y + m[9] * z + m[13] * w
  out[2] = m[2] * x + m[6] * y + m[10] * z + m[14] * w
  out[3] = m[3] * x + m[7] * y + m[11] * z + m[15] * w
}
const identity = (out) => {
  out[0] = 1; out[1] = 0; out[2] = 0; out[3] = 0; out[4] = 0; out[5] = 1; out[6] = 0; out[7] = 0
  out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0; out[12] = 0; out[13] = 0; out[14] = 0; out[15] = 1
}
const scale = (out, a, x, y, z) => {
  out[0] = a[0] * x; out[1] = a[1] * x; out[2] = a[2] * x; out[3] = a[3] * x
  out[4] = a[4] * y; out[5] = a[5] * y; out[6] = a[6] * y; out[7] = a[7] * y
  out[8] = a[8] * z; out[9] = a[9] * z; out[10] = a[10] * z; out[11] = a[11] * z
  out[12] = a[12]; out[13] = a[13]; out[14] = a[14]; out[15] = a[15]
}
const lerp = (out, a, b, t) => { const ax = a[0], ay = a[1], az = a[2]; out[0] = ax + t * (b[0] - ax); out[1] = ay + t * (b[1] - ay); out[2] = az + t * (b[2] - az) }
const sum = () => { let s = 0; for (let j = 0; j < N; j++) for (let i = 0; i < 16; i++) s = s * 0.9 + O[j][i]; return s }
export let mul44 = (n) => { for (let i = 0; i < n; i++) { const k = i & 63; mul(O[k], A[k], B[(k + 7) & 63]) } return sum() }
export let inplace = (n) => { for (let i = 0; i < n; i++) { const k = i & 63; mul(O[k], O[k], B[(k + 7) & 63]); O[k][0] = 1; O[k][5] = 0.5; O[k][15] = i & 3 ? 0 : 0.25 } return sum() }
export let copy16 = (n) => { for (let i = 0; i < n; i++) { const k = i & 63; copy(O[k], A[(i * 3) & 63]) } return sum() }
export let add4 = (n) => { for (let i = 0; i < n; i++) { const k = i & 63; add(O[k], A[k], B[k], i & 7) } return sum() }
export let point4 = (n) => { for (let i = 0; i < n; i++) { const k = i & 63; point(O[k], A[k], B[(k + 7) & 63]) } return sum() }
export let ident = (n) => { for (let i = 0; i < n; i++) identity(O[i & 63]); return sum() }
export let scale3 = (n) => { for (let i = 0; i < n; i++) { const k = i & 63; scale(O[k], A[k], i & 7, 0.5, i & 3) } return sum() }
export let lerp3 = (n) => { for (let i = 0; i < n; i++) { const k = i & 63; lerp(O[k], A[k], B[k], (i & 7) * 0.125) } return sum() }`
  for (const ctor of ['Float32Array', 'Float64Array']) {
    const src = MATRICES(ctor), names = [...src.matchAll(/^export let (\w+)/gm)].map(m => m[1])
    is(names.length, 8)
    for (const optimize of levels(0, 2, true, 3, 'size')) {
      const e = jz(src, { optimize }).exports, host = oracle(src)
      for (const name of names) is(e[name](130), host[name](130), `${name} of ${ctor} at ${optimize}`)
    }
  }
})

// A branch further down the line whose arms may set nothing: what a local held before it is what it holds past it on
// that path, so the statement that set it stays.
test('straight lines: a local set ahead of arms within arms keeps its value', () => {
  const src = `
    export let switched = (c) => { let s = 1; const xs = [5, 6, 7, 8], i = c & 3; switch (c) { case 1: s = s * 3 + xs[i]; break; case 3: s = s * 3 + xs[i]; default: s += 1 } return s * 100 + xs[i] }
    export let nested = (c) => { const xs = [5, 6, 7, 8]; let k = 9; if (c > 2) { if (c > 4) k = 2 } else if (c === 1) k = 3; return k * 100 + xs[c & 3] }
    export let stored = (c) => { const xs = new Float64Array(4); let k = 9; xs[0] = c; xs[1] = c + 1; if (c === 1) k = 2; else { if (c > 3) { k = 3; xs[2] = 5 } } xs[2] += c; xs[3] += c; return k * 1000 + xs[0] + xs[1] * 3 + xs[2] * 5 + xs[3] * 7 }`
  for (const optimize of levels(0, 2, true, 3, 'size')) {
    const e = jz(src, { optimize }).exports, host = oracle(src)
    for (const name of ['switched', 'nested', 'stored']) for (const c of [0, 1, 2, 3, 4, 5, 7]) is(e[name](c), host[name](c), `${name}(${c}) at ${optimize}`)
  }
})

// (a program's start is a list of thousands of statements with a line in every few: the compiler built by itself keeps
// what each walk of it makes, and a walk a line ran it out of its 4 GB)
test('straight lines: what is read past the lines of a long list is asked for once, not a line at a time', () => {
  const walks = (lines) => {
    const body = []
    const line = (i, p) => [['call', '$h'], ...[0, 8].map(k => st(16 * i + k, ['f64.mul', ld(16 * i + k, p), g('$a')], p))]
    for (let i = 0; i < lines; i++) body.push(...line(i, '$p'), ['local.set', '$t', ['block', ['result', 'f64'], ...line(i, '$q'), g('$b')]])
    const f = ['func', '$f', ...body]
    let asked = 0
    packLines(f, 2, { types: new Map([['$p', 'i32'], ['$q', 'i32'], ['$a', 'f64'], ['$b', 'f64'], ['$t', 'f64']]), fresh: { next: 0 }, decls: [], consts: new Map(), singles: () => new Map(), pointer: () => false, views: false, skip: new Set(),
      live: (past) => { asked++; liveSeq(f, new Set(), new Map(), new Map(), past); return past } })
    is(count(f, 'v128.store'), 2 * lines, `${lines}: each line is packed`)
    return asked
  }
  const few = walks(4)
  is(walks(64), few, `as many walks for 64 lines as for 4 (${few})`)
})
