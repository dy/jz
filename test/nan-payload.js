// A NaN's payload (kind/payload.js): a Number read as raw bits (a typed array's element, a data
// view, a call's result, an exact Number slot, a parameter) may be a NaN whose bits spell a box:
// undefined's, a pointer's. Whatever reads a box off a value's bits meets it normalized, so each
// consumer answers a Number as the host does. Every source into every consumer, against the host.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

// X is the Number, set by `set(hi, lo)` to the NaN of those bits; `box[i]` is a value of open kind.
const SOURCES = {
  'a float64 element': ['', 'f[0]'],
  'a float32 element': ['', 'g32[0]'],
  'a data view': ['', 'dv.getFloat64(0, true)'],
  'a call': ['', 'raw()'],
  'a Number slot': ['', 'pn.x'],
  'a numeric array element': ['', 'na[1]'],
  'a sum': ['', '(f[0] + 1)'],
  'a negation': ['', '(-f[0])'],
  'a local': ['const t = f[0];', 't'],
  'a parameter': null,   // the consumer's own, called through a table
  // A read that may miss joins its Number to undefined there (ir/sentinels.js canonicalNumberIR).
  'a float64 element that may miss': ['', 'f[i >> 3]'],
  'a float32 element that may miss': ['', 'g32[i >> 3]'],
  'a numeric array element that may miss': ['', 'na[(i >> 3) + 1]'],
  'an element at': ['', 'f.at(i >> 3)'],
  'an element of an open receiver': ['const rcv = rs[i >> 3];', 'rcv[0]'],
}
const CONSUMERS = {
  sumOpen: 'String(box[i] + X)',
  sumOpenReversed: 'String(X + box[i])',
  sumKept: '{ const o = [box[i] + X, 1]; return typeof o[0] + String(o[0]) }',
  strictEq: 'String(box[i] === X) + String(X === box[i]) + String(box[i] !== X)',
  looseEq: 'String(box[i] == X) + String(X == box[i]) + String(box[i] != X)',
  string: "String(X) + (X + '') + `${X}` + ('' + X) + `a${X}b${box[i]}`",
  concatMethods: "'a'.concat(X) + (X).toString() + (X).toFixed(1) + [X, 'b'].join('-')",
  stringify: 'JSON.stringify([X]) + JSON.stringify({ a: X }) + JSON.stringify(X)',
  typeofTruth: 'typeof X + String(X ?? 5) + String(X || 7) + String(!X) + String(X ? 1 : 2) + String(Boolean(X))',
  missing: 'String(X === undefined) + String(X !== undefined) + String(X == null) + String(X != null) + String(X !== X) + String(X === X)',
  sameValue: 'String(Object.is(X, NaN)) + String(isNaN(X)) + String(Number.isNaN(X)) + String(Object.is(X, box[i])) + String(Object.is(X, undefined))',
  includes: 'String([1, 2].includes(X)) + String([NaN, 1].includes(X)) + String(box.includes(X)) + String(box.indexOf(X)) + String([X].includes(NaN)) + String([X, "a"].includes(undefined)) + String([X, "a"].indexOf(undefined))',
  setMap: '{ const s = new Set(); s.add(X); const m = new Map(); m.set(X, 4); return String(s.has(NaN)) + String(s.has(undefined)) + String(m.get(NaN)) + String(m.get(undefined)) + String(s.size) + String(m.has(X)) }',
  mapValue: "{ const m = new Map(); m.set('k', X); const v = m.get('k'); return typeof v + String(v) + String(v === undefined) }",
  openParam: '{ const h = [(v, w) => typeof v + String(v) + String(v === w) + String(v == null)]; return h[0](X, box[i]) }',
  restArgs: '{ const r = (...xs) => typeof xs[0] + String(xs.length) + String(xs[0]); return r(X, 1) }',
  conditional: "{ const v = i & 1 ? 'a' : X; return typeof v + String(v) + String(v == null) }",
  openLocal: '{ let v = box[i]; if (i < 9) v = X; return typeof v + String(v) + String(v === undefined) + String(v ?? 3) }',
  literals: "{ const o = { a: X, b: 'x' }, p = { ...o }, q = [X, 'x'], r = [...q]; return typeof o.a + typeof p.a + typeof q[0] + typeof r[0] + String(Object.values(o)[0]) + String(Object.entries(p)[0][1]) }",
  arrayMethods: "{ const q = ['s']; q.push(X); q.unshift(X); const c = q.concat([X]), d = q.slice(0); d.splice(1, 0, X); const e = ['z', 'y'].fill(X, 1); return [typeof q[0], typeof q[2], typeof c[3], typeof d[1], typeof e[1], typeof Array.of(X, 's')[0], typeof q.map(v => v)[0], typeof q.pop(), String(q.findIndex(v => v !== v))].join() }",
  destructure: '{ const [x = 5] = [X, "s"], { a = 6 } = { a: X, b: "s" }; return typeof x + String(x) + typeof a + String(a) }',
  openField: "{ const p = ps[0]; p.x = X; const k = 'x'; return typeof p.x + typeof p[k] + String(p.x) + JSON.stringify(p) }",
  openFieldSum: "{ const p = ps[0]; p.x = 1; p.x += X; ps[1].x = 's'; ps[1].x += X; const k = 'x'; return typeof p.x + typeof p[k] + String(p.x) + JSON.stringify(p) + String(ps[1].x) }",
  keyedStore: "{ const o = {}, k = 'k' + i; o[k] = X; return typeof o[k] + String(o[k]) + JSON.stringify(o) }",
  key: "{ const o = {}; o[X] = 1; const q = ['s', 't']; return Object.keys(o)[0] + String(q[X]) + String('abc'[X]) + String('abc'.charAt(X)) + 'abc'.slice(X) + String('abc'.indexOf('c', X)) }",
  // (a key with a call in it is held in a temp for the update: compile/emit/assignment.js stagedReference)
  keyHeld: "{ const o = { NaN: 1, undefined: 2, null: 3 }, q = [5, 6]; o[Math.abs(X)]++; o[Math.abs(X)] += 10; q[Math.abs(X)] += 1; return JSON.stringify(o) + q.join() + String(q[Math.abs(X)]) }",
  capture: '{ let v = box[i]; const get = () => v; v = X; const fs = [get]; return typeof fs[0]() + String(fs[0]()) }',
  arithmetic: "{ const o = [X * 2, -X, X - 1, X / 3, Math.max(X, 1), Math.abs(X), X % 2, +X, X ** 2, Math.sqrt(X), Math.round(X), X | 0, X >>> 0, Math.sign(X), Number(X), parseFloat(X), Math.min(X, 2), Math.hypot(X, 1), 's']; let s = ''; for (let j = 0; j < o.length - 1; j++) s += typeof o[j] + String(o[j]); return s }",
  compare: "{ let r = ''; switch (X) { case undefined: r = 'u'; break; case null: r = 'n'; break; default: r = 'd' } return r + String(X < 1) + String(X >= box[i]) + String(box[i] > X) }",
  thrown: '{ try { throw X } catch (e) { return typeof e + String(e) + String(e === undefined) } }',
  sorted: "{ const q = ['b', X, 'a']; q.sort(); return q.join() + String([3, X, 1].sort().join()) }",
  toHost: '[X, "s"]',
  toHostObject: '({ a: X, b: "s" })',
}
// The float32 view takes the same payload's top bits (its 23 of the 52).
const head = `const f = new Float64Array(2), u = new Uint32Array(f.buffer), g32 = new Float32Array(2), u32 = new Uint32Array(g32.buffer), dv = new DataView(f.buffer)
class P { constructor(x, y) { this.x = x; this.y = y } }
class N { constructor(x) { this.x = x } }
const box = [undefined, 'a', 1, null, true], pn = new N(0), na = [1.5, 2.5, 3.5], rs = [f, g32]
const raw = () => f[0]
export let set = (hi, lo) => { u[1] = hi; u[0] = lo; u32[0] = (hi & 0x80000000) | 0x7F800000 | ((hi & 0xFFFFF) << 3); pn.x = f[0]; na[1] = f[0]; return 0 }
`
const program = (source) => {
  let out = head
  const spec = SOURCES[source]
  for (const [name, body] of Object.entries(CONSUMERS)) {
    const own = (text) => text.replaceAll('ps[', `ps_${name}[`), fill = (x) => own(body.replaceAll('X', x))
    out += `const ps_${name} = [new P(1, 2), new P('s', 4)]\n`
    if (!spec) out += `const in_${name} = [(num, i) => ${fill('num')}]\nexport let ${name} = (i) => in_${name}[0](f[0], i)\n`
    else if (body[0] === '{') out += `export let ${name} = (i) => { ${spec[0]} ${fill(spec[1]).slice(1)}\n`
    else out += `export let ${name} = (i) => ${spec[0] ? `{ ${spec[0]} return ${fill(spec[1])} }` : fill(spec[1])}\n`
  }
  return out
}
const show = (v) => typeof v === 'string' ? v
  : Array.isArray(v) ? '[' + v.map(x => typeof x + String(x)).join() + ']'
  : v && typeof v === 'object' ? '{' + Object.entries(v).map(([k, x]) => k + ':' + typeof x + String(x)).join() + '}'
  : typeof v + String(v)
// The high words of quiet NaNs: the canonical one, the atoms' and the pointers' tags, a negative one.
const HIGH = [0x7FF80000, 0x7FF80001, 0x7FF80002, 0x7FF90000, 0x7FFA0000, 0x7FFB0000, 0x7FFC0000, 0x7FFD0000, 0x7FFE0000, 0xFFF80002]

for (const source of Object.keys(SOURCES)) test(`nan payload: ${source} enters every consumer as a Number`, () => {
  const src = program(source)
  for (const optimize of levels(0, 2, 3, 'speed')) {
    // (a consumer keeps what it stored: the host's copy starts where the module's does)
    const host = oracle(src), m = run(src, { optimize })
    for (const name of Object.keys(CONSUMERS)) {
      let got = '', want = ''
      for (const hi of HIGH) for (let i = 0; i < 5; i++) {
        host.set(hi, 16); m.set(hi, 16)
        want += show(host[name](i)) + ' '; got += show(m[name](i)) + ' '
      }
      is(got, want, `${name} at ${optimize}`)
    }
  }
})

// The runtime's `+` beside a value of open kind (compile/emit/arithmetic.js knownSide): in a program
// with no object whose conversion a user wrote, the Number goes to the concatenation, the sum and
// the helper as its side's temp holds it, and the sum is stored as it comes.
const SUMS = {
  'beside a value of open kind': `const f = new Float64Array(2), u = new Uint32Array(f.buffer), box = [undefined, 'a', 1, null, true]
export let set = (hi, lo) => { u[1] = hi; u[0] = lo; return 0 }
export let g = (i) => String(box[i] + f[0]) + '|' + String(f[0] + box[i])`,
  'stored into a field of open kind': `const f = new Float64Array(2), u = new Uint32Array(f.buffer)
class P { constructor(x, y) { this.x = x; this.y = y } }
const ps = [new P(1, 2), new P(3, 4)]
export let put = (k, v) => { ps[1][k] = v; return ps[1][k] }
export let set = (hi, lo) => { u[1] = hi; u[0] = lo; return 0 }
export let g = (i) => { const p = ps[0]; p.x = i; p.x += f[0]; const t = p.y + f[0]; p.y = t; const k = 'x'; return typeof p.x + typeof p[k] + typeof p.y + JSON.stringify(p) }`,
}

for (const [name, src] of Object.entries(SUMS)) test(`nan payload: a sum ${name} is a Number's`, () => {
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const host = oracle(src), m = run(src, { optimize })
    let got = '', want = ''
    for (const hi of HIGH) for (let i = 0; i < 5; i++) {
      host.set(hi, 16); m.set(hi, 16)
      want += host.g(i) + ' '; got += m.g(i) + ' '
    }
    is(got, want, `at ${optimize}`)
  }
})

// A loop over raw storage whose bound is a module's binding: its reads may miss where it is
// written, and a version of the loop inside the bounds (compile/plan, optimize/specialize.js)
// reads them as present Numbers, whose NaN may spell a box. A sum whose operand's canon
// optimize/nan-canon.js drops goes into an array of raw Numbers (compile/numeric-arrays.js):
// that array's read is raw storage too. Every NaN quiet, each tag in its payload.
const LOOPS = `const u = new Uint32Array(32), f = new Float32Array(u.buffer), w = new Uint32Array(64), d = new Float64Array(w.buffer)
let N = 0
for (let k = 0; k < 16; k++) { u[N] = (0x7fc00000 | (k << 18)) >>> 0; w[2 * N] = k; w[2 * N + 1] = (0x7ff80000 | (k << 15)) >>> 0; N++ }
export let types = () => { let c = 0; for (let i = 0; i < N; i++) if (typeof f[i] === 'number' && typeof d[i] === 'number') c++; return c }
export let names = () => { let s = ''; for (let i = 0; i < N; i++) s += typeof f[i] + typeof d[i]; return s }
export let missing = () => { let c = 0; for (let i = 0; i < N; i++) if (f[i] === undefined || d[i] == null || f[i] === f[i] || (d[i] ?? 0) === 0) c++; return c }
export let pushed = () => { const a = []; let s = 0; for (let i = 0; i < N; i++) { const v = f[i], x = d[i]; s += v + x; a.push(v + 1, x * 2) } let c = 0; for (let i = 0; i < a.length; i++) if (typeof a[i] === 'number' && a[i] !== undefined && String(a[i]) === 'NaN') c++; return c + (s !== s ? 0.5 : 0) }
export let at = (i) => typeof f[i] + typeof d[i] + String(f[i] === undefined) + String(d[i] !== d[i]) + String(d[i])
export let found = (i) => { const x = f.find((v, j) => j === i), y = d.findLast((v, j) => j === i); return typeof x + typeof y + String(x) + String(y) + String(y === undefined) }`

test('nan payload: a loop\'s element, present or missing, is a Number or undefined', () => {
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const host = oracle(LOOPS), m = run(LOOPS, { optimize })
    for (const name of ['types', 'names', 'missing', 'pushed']) is(m[name](), host[name](), `${name} at ${optimize}`)
    for (const i of [0, 3, 15, 16, -1, 1.5]) for (const name of ['at', 'found']) is(m[name](i), host[name](i), `${name}(${i}) at ${optimize}`)
  }
})

// A typed element handed on: to a callback's parameter, a pair of entries(), a comparator, a
// joined string. Each takes it a Number with the one NaN: the runtime read of a receiver of open
// kind (module/typedarray.js __typed_get_idx), a static kind's element a callback takes
// (staticElemArg), and the inline read a speed build's loop makes of an open receiver
// (optimize/typed-decode.js), `__str_join`'s among them.
const HANDED = `const u = new Uint32Array(16), f = new Float32Array(u.buffer), w = new Uint32Array(32), d = new Float64Array(w.buffer)
for (let k = 0; k < 16; k++) { u[k] = (0x7fc00000 | (k << 18)) >>> 0; w[2 * k + 1] = (0x7ff80000 | (k << 15)) >>> 0 }
const rs = [f, d, new Int8Array(2)]
const t = (v) => typeof v + (v === undefined) + (v == null) + (v !== v) + ','
const nan = (v) => typeof v === 'number' && v !== undefined && v !== v
export let each = (i) => { let s = ''; rs[i].forEach(v => { s += t(v) }); return s }
export let summed = (i) => rs[i].reduce((a, x) => a + (typeof x === 'number' ? 1 : 0), 0)
export let sorted = (i) => { let ok = true; rs[i].slice().sort((a, b) => { ok = ok && nan(a) && nan(b); return 0 }); return ok }
export let sortedStatic = () => { let ok = true; f.slice().sort((a, b) => { ok = ok && nan(a) && nan(b); return 0 }); d.slice().sort((a, b) => { ok = ok && nan(a); return 0 }); return ok }
export let mapped = () => { const m = f.map(v => v), n = d.filter(v => typeof v === 'number'); return t(m[3]) + t(m[9]) + n.length }
export let pairs = () => { let s = ''; for (const [i, x] of d.entries()) s += t(x); for (const [i, x] of f.entries()) s += t(x); return s }
export let joined = () => f.join() + d.join('|') + String(rs[1])`

test('nan payload: a typed element handed on is a Number', () => {
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const host = oracle(HANDED), m = run(HANDED, { optimize })
    for (const name of ['sortedStatic', 'mapped', 'pairs', 'joined']) is(m[name](), host[name](), `${name} at ${optimize}`)
    for (const i of [0, 1]) for (const name of ['each', 'summed', 'sorted']) is(m[name](i), host[name](i), `${name}(${i}) at ${optimize}`)
  }
})

// A temp is what the expression it holds is (summary/query.js alias): a key of integers held for
// its call carries no payload, and enters the store as the same key under a name does.
test('nan payload: a held key that carries none is taken as it is', () => {
  if (onKernel()) return
  const f = (update) => funcWat(wat(`export let f = (a, n) => { for (let i = 0; i < n; i++) { ${update} } return a[0] }`, { optimize: false }), 'f', 'f$exp')
  const normalized = (text) => (text.match(/f64\.ne/g) || []).length
  is(normalized(f('a[Math.floor(i * 0.5)] += 1')), normalized(f('const k = Math.floor(i * 0.5); a[k] += 1')), 'no normalization the named key has none of')
})

// A float element is raw ingress to every reader, so a float store takes the NaN it is given: a
// root's, a negation's, whose sign the hardware or the operator chose (module/typedarray.js
// rawFloat), with no step that folds it to the one NaN. Each read of it then answers as the host.
const STORED = `const x = new Float64Array(8)
for (let k = 0; k < 8; k++) x[k] = k - 4
export let fill = (n) => { const d = new Float64Array(n), g = new Float32Array(n)
  for (let i = 0; i < n; i++) { d[i] = Math.sqrt(x[i & 7]); g[i] = -Math.sqrt(x[i & 7] * 3) }
  const box = [d[0], 's', g[1]], o = { a: d[2], b: g[3] }, m = new Map([[d[0], 1]])
  return [typeof d[0], typeof g[1], String(d[0]), String(g[1] === g[1]), String(Object.is(d[0], NaN)), typeof box[0], typeof box[2],
    String(box[2] === undefined), JSON.stringify(o), String(m.get(NaN)), String(d.includes(NaN)), String(g.indexOf(NaN)), [...g].join(), d.join('|'),
    String(d[1] ?? 5), String([d[3], 's'].includes(NaN))].join() }`

test('nan payload: a float store takes the NaN it is given, and every read answers as the host', () => {
  const host = oracle(STORED)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(STORED, { optimize })
    for (const n of [1, 4, 8, 16]) is(m.fill(n), host.fill(n), `fill(${n}) at ${optimize}`)
  }
  if (onKernel()) return
  const text = funcWat(wat(`const a = new Float64Array(64)
    for (let k = 0; k < 64; k++) a[k] = k - 9
    export let f = (n) => { const d = new Float64Array(n), g = new Float32Array(n)
      for (let i = 0; i < n; i++) { d[i] = Math.sqrt(a[i & 63] - 1); g[i] = -a[i & 63] } return d[1] + g[2] }`, { optimize: 2 }), 'f', 'f$exp')
  is((text.match(/f64\.ne\b/g) || []).length, 0, 'no NaN folded before a float store')
})
