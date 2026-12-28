// A slot that can hold a BigInt beside null, undefined or a Number keeps a
// tagged carrier (ADR-0001: the tagged carrier is the crossing for any
// BigInt∪other storage edge; raw i64 only where every value is a BigInt).
// A literal's field or element the compiler keeps in a local of its own
// (analyze-scans.js flatObjectCandidate) is such a slot: written from a
// literal, from both arms of an `if`, in a loop the integral copy versions,
// or read into a local, it answers typeof, String, ===, == and relational
// comparison as JavaScript does. A slot holding BigInts alone stays raw.
// References: ECMA-262 13.5.3 typeof, 7.1.17 ToString, 7.2.13 IsLessThan
// (null is 0, undefined NaN beside a BigInt). The expected values are Node's
// (util.js oracle).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { run, oracle, wat, funcWat } from './util.js'

const loopsOf = (text) => {
  const out = []
  for (let at = text.indexOf('(loop'); at >= 0; at = text.indexOf('(loop', at + 1)) {
    let depth = 0, end = at
    do { const c = text[end++]; if (c === '(') depth++; else if (c === ')') depth-- } while (depth && end < text.length)
    out.push(text.slice(at, end))
  }
  return out
}

// What an export shows of `v`.
const R = v => `typeof ${v} + ':' + String(${v}) + ':' + (${v} === null) + ':' + (${v} == null)`
// How the BigInt or nullish value is made, for n = 0..3 (3 the nullish one).
const V = {
  tern: '(n > 2 ? null : BigInt(n))',
  ternUndefined: '(n > 2 ? undefined : BigInt(n))',
  call: 'g(n)',
  literal: '(n > 2 ? null : 5n)',
}
const HOLD = {
  field: v => `{ const o = { v: ${v} }; return ${R('o.v')} }`,
  fieldLocal: v => `{ const o = { v: ${v} }; const e = o.v; return ${R('e')} }`,
  fieldStore: v => `{ const o = { v: 0n }; o.v = ${v}; return ${R('o.v')} }`,
  fieldArms: () => `{ const o = { v: 0n }; if (n > 2) o.v = null; else o.v = 5n; return ${R('o.v')} }`,
  fieldArmsLocal: () => `{ const o = { v: 0n }; if (n > 2) o.v = null; else o.v = 5n; const e = o.v; return ${R('e')} }`,
  fieldAdded: v => `{ const o = {}; o.v = ${v}; return ${R('o.v')} }`,
  fieldUndefined: () => `{ const o = { v: undefined }; if (n < 3) o.v = BigInt(n); return ${R('o.v')} }`,
  fieldNumber: () => `{ const o = { v: 0 }; if (n > 1) o.v = BigInt(n); return ${R('o.v')} }`,
  fieldString: () => `{ const o = { v: 's' }; if (n > 1) o.v = BigInt(n); return ${R('o.v')} }`,
  fieldWide: () => `{ const o = { v: 0n }; if (n > 2) o.v = null; else o.v = 0x7FFA000000000010n; return ${R('o.v')} }`,
  element: v => `{ const a = [${v}]; const e = a[0]; return ${R('e')} }`,
  elementArms: () => `{ const a = [0n, 1n]; if (n > 2) a[1] = null; else a[1] = BigInt(n); return ${R('a[1]')} }`,
  destructured: v => `{ const { v } = { v: ${v} }; return ${R('v')} }`,
  loop: () => `{ const o = { v: null }; for (let i = 0; i < n; i++) o.v = i > 1 ? null : BigInt(i); return ${R('o.v')} }`,
  loopElement: () => `{ const a = [null]; for (let i = 0; i < n; i++) a[0] = i > 1 ? null : BigInt(i); return ${R('a[0]')} }`,
  compare: v => `{ const o = { v: ${v} }; return String(o.v === 2n) + String(o.v > 0n) + String(o.v < 1n) + String(o.v >= 0n) }`,
  arithmetic: v => `{ const o = { v: ${v} }; return o.v == null ? 'none' : String(o.v * 2n + 1n) }`,
  mapValue: () => `{ const m = new Map([[1, 0n]]); if (n > 2) m.set(1, null); else m.set(1, 5n); return ${R('m.get(1)')} }`,
  closureCell: v => `{ let c = 0n; const set = () => { c = ${v} }; set(); return ${R('c')} }`,
}
const G = `const g = (n) => { if (n > 2) return null; return BigInt(n) }`
// One module per way of making the value: an export per holder.
const program = (vn) => [G, ...Object.entries(HOLD).map(([name, h]) => `export let ${name} = (n) => ${h(V[vn])}`)].join('\n')

for (const optimize of levels(0, 1, 2, 3, 'size'))
  for (const vn of Object.keys(V))
    test(`bigint slots: ${vn} held beside null reads as JavaScript at ${optimize}`, () => {
      const src = program(vn), want = oracle(src), got = run(src, { optimize })
      for (const name of Object.keys(HOLD)) for (const n of [0, 1, 2, 3])
        is(got[name](n), want[name](n), `${vn} ${name}(${n}) at ${optimize}`)
    })

// A relational comparison of a BigInt with null or undefined: ToNumeric of
// the nullish side, then the mixed comparison (7.2.13 step 3-4).
const COMPARE = `export let local = (n) => { const v = n > 2 ? null : BigInt(n); return String(v > 0n) + String(v < 1n) + String(v >= 0n) }
export let undef = (n) => { const v = n > 2 ? undefined : BigInt(n); return String(v > 0n) + String(v < 1n) + String(v >= 0n) }
export let param = (n) => { const h = (v) => String(v > 0n) + String(v <= 1n); return h(n > 2 ? null : BigInt(n)) }
export let literal = (n) => String(null > 0n) + String(null < 1n) + String(undefined > 0n) + String(n > 9 ? 1n : null >= 0n)`
for (const optimize of levels(0, 1, 2, 3, 'size'))
  test(`bigint slots: a BigInt compared with null or undefined at ${optimize}`, () => {
    const want = oracle(COMPARE), got = run(COMPARE, { optimize })
    for (const name of Object.keys(want)) for (const n of [0, 1, 2, 3])
      is(got[name](n), want[name](n), `${name}(${n}) at ${optimize}`)
  })

// Two BigInts that may both be missing: null equals null, strictly the same of
// null and undefined, loosely either (7.2.15 IsStrictlyEqual, 7.2.14
// IsLooselyEqual steps 2-3), and neither a BigInt whose bits spell the sentinel.
const EQUAL = `const mk = (n, m) => n > 1 ? m : 6n
export let same = (n) => { const e = n > 1 ? null : 6n, q = n > 1 ? null : 6n; return [e === q, e !== q, e == q, e != q].join() }
export let either = (n) => { const e = n > 1 ? null : 6n, q = n > 1 ? undefined : 6n; return [e === q, e !== q, e == q, e != q].join() }
export let one = (n) => { const e = n > 1 ? null : 6n, q = BigInt(n) + 6n; return [e === q, q === e, e == q, q != e].join() }
export let field = (n) => { const o = { a: n > 1 ? null : 6n, b: n > 2 ? undefined : n > 1 ? null : 6n }; return [o.a === o.b, o.a == o.b].join() }
export let argument = (n) => { const eq = (a, b) => [a === b, a == b].join(); return eq(n > 1 ? null : 6n, n > 2 ? undefined : 6n) }
export let assigned = (n) => { let q = 5n; const e = (q = (n > 1 ? null : 6n)); return [e === q, e == q].join() }
export let typed = (n) => { const a = new BigInt64Array([1n, 2n]), b = new BigInt64Array([1n, 3n]); return [a[n] === b[n], a[n] == b[n], a[n] !== b[n]].join() }
export let sentinel = (n) => { const e = n > 1 ? null : 0x7FF8000100000000n, q = n > 2 ? undefined : 0x7FF8000100000000n + BigInt(n); return [e === q, e == q].join() }`
for (const optimize of levels(0, 1, 2, 3, 'size'))
  test(`bigint slots: two BigInts that may be missing compare as JavaScript at ${optimize}`, () => {
    const want = oracle(EQUAL), got = run(EQUAL, { optimize })
    for (const name of Object.keys(want)) for (const n of [0, 1, 2, 3]) is(got[name](n), want[name](n), `${name}(${n}) at ${optimize}`)
  })

// An assignment's value is what its target holds, in the target's carrier
// (13.15.2), and typeof asks an expression that may be missing at run time
// (every place and producer: bigint-values-population.js).
const VALUES = `let Q = 5n
export let set = (n) => { let q = 5n; return typeof (q = n > 1 ? null : 6n) + String(q = n > 1 ? null : 6n) }
export let sum = (n) => { let q = 5n; return String(q += 2n) + String(q++) + String(--q) + \`\${q *= 3n}\` }
export let logical = (n) => { const o = { v: n > 1 ? null : 5n }, a = [5n, 0]; return String(o.v ??= 7n) + typeof (a[0] ??= n > 1 ? null : 6n) + String(a[0] &&= 8n) + String(Q ||= 9n) }
export let read = (n) => { const a = new BigInt64Array([5n, 6n]), l = n > 1 ? [] : [7n]; return typeof a[n] + typeof a.at(n) + typeof l.pop() + String(a[n]) }
export let stored = (n) => { const o = { v: n > 1 ? 1.5 : BigInt(n), w: n > 2 ? 'x' : 3n }; const e = o.v, d = o.w; return typeof e + String(e) + typeof d + String(d) }`
for (const optimize of levels(0, 1, 2, 3, 'size'))
  test(`bigint slots: the value of an assignment, a read that may miss and a slot of two kinds at ${optimize}`, () => {
    const want = oracle(VALUES), got = run(VALUES, { optimize })
    for (const name of Object.keys(want)) for (const n of [0, 1, 2, 3]) is(got[name](n), want[name](n), `${name}(${n}) at ${optimize}`)
  })

// A name the program's summary gives no BigInt takes no BigInt's carrier, and a join that may hold one asks its left
// side by that side's own kind. A handler read from a table is a function or nothing, whatever the handlers answer
// (a parser's `(fn = table[c]) && fn(a, p) || null`): the reader is the same code beside a handler that answers a
// BigInt, and only the join's own value is asked for a BigInt's zero.
const HANDLERS = (v) => `const table = []
table[40] = (a, p) => a ? null : ['x', p]
table[41] = (a, p) => a ? ${v} : null
const pair = (n) => n > 40 ? [n] : null
const big = (a, p) => a ? ${v} : null
export let step = (a, p, c, fn) => ((fn = table[c]) && fn(a, p)) || null
export let read = (a, p, c) => { let fn; return ((fn = table[c | 0]) && fn(a, p)) || null }
export let left = (a, p, c) => { const h = pair(c); return (h && big(a, p)) || h }
export let other = (a, p, c) => { const h = pair(c); return (h || big(a, p)) && h }`
for (const optimize of levels(0, 1, 2, 3, 'size'))
  test(`bigint slots: a handler beside handlers that answer a BigInt at ${optimize}`, () => {
    const src = HANDLERS('BigInt(p)'), want = oracle(src), got = run(src, { optimize }), said = (v) => `${typeof v} ${v}`
    for (const name of Object.keys(want)) for (const a of [0, 1]) for (const p of [0, 5]) for (const c of [40, 41, 42])
      is(said(got[name](a, p, c)), said(want[name](a, p, c)), `${name}(${a}, ${p}, ${c}) at ${optimize}`)
  })
test('bigint slots: a handler holds no BigInt, and the test of one asks for nothing alone', () => {
  const text = (v, name) => funcWat(wat(HANDLERS(v), { optimize: 0 }), name, name + '$exp')
  is(text('BigInt(p)', 'step').length, text('[p]', 'step').length, 'the reader is the same code whatever the handlers answer')
  for (const name of ['read', 'left', 'other'])
    is(text('BigInt(p)', name).split('call $__is_truthy').length - 1, 1, `${name}: the join's own value alone takes the generic test`)
})

// A literal's fields and elements that hold BigInts alone keep the raw
// payload: no box is made for them, read or written (the values stay
// within jz's 64-bit BigInt, README FAQ).
test('bigint slots: a slot of BigInts alone stays raw', () => {
  const src = `export let fields = (n) => { const o = { v: BigInt(n), k: 0n }; for (let i = 0; i < n; i++) { o.v = o.v * 3n + 1n; o.k = o.k + o.v } return o.k }
export let elements = (n) => { const a = [1n, 2n]; for (let i = 0; i < n; i++) a[0] = a[0] + a[1]; return a[0] }`
  for (const optimize of levels(0, 2, 3)) {
    const want = oracle(src), got = run(src, { optimize })
    for (const n of [0, 5, 30]) for (const name of ['fields', 'elements']) is(got[name](n), want[name](n), `${name}(${n}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  const w = wat(src, { optimize: 'speed' })
  for (const name of ['fields', 'elements'])
    ok(loopsOf(funcWat(w, name, name + '$exp')).every(l => !/call \$__(alloc|mkptr|ptr_type)\b/.test(l)), `${name}: no box in its loop`)
})

// A side a guard proves a BigInt (`typeof n === 'bigint' && n > …`, watr's
// i64 encoder) compares its payload as before: no shared helper, no box of
// the literal; a side that may be null takes the helper and its answer.
test('bigint slots: a side a guard proves a BigInt compares its payload', () => {
  const src = `const enc = (n) => { if (typeof n === 'string') n = BigInt(n); else if (typeof n === 'number') n = BigInt(n); return typeof n === 'bigint' && n > 0x7fffffffffffffffn ? 1 : 0 }
export let guarded = (k) => enc(k > 2 ? undefined : k > 1 ? '5' : k > 0 ? 7 : 3n)
const ge = (n) => n >= 1n
export let nullable = (k) => String(ge(k > 2 ? null : BigInt(k)))`
  for (const optimize of levels(0, 2, 3)) {
    const want = oracle(src), got = run(src, { optimize })
    for (const name of ['guarded', 'nullable']) for (const n of [0, 1, 2, 3]) is(got[name](n), want[name](n), `${name}(${n}) at ${optimize}`)
    const w = wat(src, { optimize })
    ok(!w.split('(func ').some(f => /^\$(enc|guarded)/.test(f) && /call \$__cmp\b/.test(f)), `guarded: no helper at ${optimize}`)
  }
})

// A BigInt element read that may find nothing carries the box it is to be given; a body spliced
// into the caller ends in such a read, and the sequence it becomes is boxed as the read is. (String
// of it read the raw bits as a Number.)
test('BigInt: an element a spliced function reads last keeps its value', () => {
  const src = `const top = (s) => s[s.length - 1]
    const over = (s) => { const o = new BigUint64Array(new ArrayBuffer(s.length * 8), 0, s.length); o.set(s); return o }
    export let f = () => { const s = new BigUint64Array(4); s[3] = 77n; return String(top(s)) + '|' + String(top(over(s))) + '|' + typeof top(over(s)) + '|' + (top(over(s)) === 77n) }
    const at = (a, i) => { let k = i * 1; return (k++, a[k]) }
    export let g = () => { const s = new BigInt64Array(3), r = []; s[1] = -5n; for (let i = 0; i < 4; i++) { const v = at(s, i); r.push(typeof v, String(v), v === undefined, v === -5n, \`\${v}\`) } return r.join() }`
  const want = oracle(src)
  for (const optimize of levels(0, 2, 3)) { const got = run(src, { optimize }); is(got.f(), want.f(), `O${optimize}`); is(got.g(), want.g(), `O${optimize}`) }
})

// A parameter a guard proves a BigInt holds a box: what is copied from it (`let b = v`) or handed back is the word where the
// plan keeps words. The box's address was read as the BigInt.
test('bigint slots: a copy of a parameter a guard proves', () => {
  const rows = [
    ['a power', `const pw = (base, exponent) => { if (typeof base !== 'bigint') throw 1; let out = 1n, b = base, e = exponent; while (e > 0n) { if ((e & 1n) === 1n) out = out * b; e = e >> 1n; if (e > 0n) b = b * b } return out }; export let f = (b = 3n) => { let c = b; c = pw(c, 5n); return String(c) }`],
    ['an operator', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; return b * b }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['a negation', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; return -b }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['by a binding', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; const q = b * b; return q }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['bits', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; return b & b }; export let f = (b = 3n) => String(pw(b))`],
    ['under the guard', `const pw = (base) => { if (typeof base === 'bigint') { let b = base; return b * b } return 0n }; export let f = (b = 3n) => String(pw(b))`],
    ['handed on by a name', `const h = (x) => x * 2n, pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; const q = b * b; return h(q) }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['into a module binding', `let G = 0n; const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; G = b * b; return 1 }; export let f = (b = 3n) => { pw(b); return String(G + 1n) }`],
    ['handed on', `const h = (x) => x * 2n, pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; return h(b * b) }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['a second store', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; let o = 5n; o = b * b; return o }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['into a field', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; const o = { k: 1n }; o.k = b * b; return o.k + 1n }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['stepped', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; let s = b * b; s += 1n; s++; return s }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['into a typed array', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; const a = new BigInt64Array(1); a[0] = b * b; return a[0] }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['compared', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; const q = b * b; return q > 8n ? q : 0n }; export let f = (b = 3n) => { let c = pw(b); return String(c) }`],
    ['in a loop, of a binding stored twice', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base, i = 0; while (i < 2) { b = b * b; i++ } return b }; export let f = (b = 3n) => { let c = b; c = pw(c); return String(c) }`],
    ['an operator, of a binding stored twice', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; let b = base; return b * b }; export let f = (b = 3n) => { let c = b; c = pw(c); return String(c) }`],
    ['handed back', `const pw = (base) => { if (typeof base !== 'bigint') throw 1; return base }; export let f = (b = 3n) => { let c = b; c = pw(c); return String(c) }`],
  ]
  for (const optimize of levels(0, 2, 3)) for (const [name, src] of rows) is(run(src, { optimize }).f(), oracle(src).f(), `${name} at ${optimize}`)
})

test('bigint slots: a power', () => {
  const src = `export let f = (b = 3n) => { let c = b; c **= 5n; return String(c) + String(b ** 2n) }
export let g = (b = 3) => { try { return String(b ** 5n) } catch (e) { return e.name + ': ' + e.message } }
export let h = () => { let b = 3n; for (let i = 0; i < 3; i++) b = b ** 2n; return String(b) }`
  const want = oracle(src)
  for (const optimize of levels(0, 2, 3)) { const got = run(src, { optimize }); for (const k of ['f', 'g', 'h']) is(got[k](), want[k](), `${k} at ${optimize}`) }
})

// Where a BigInt meets another kind on its way: a Map's entry taken apart, an argument gathered into a rest parameter,
// a text it is joined with, the arm of a held function that answers one.
test('bigint slots: through a Map, a rest parameter, a text and the arms of a held function', () => {
  const rows = [
    `const m = new Map([[1n, 10n], [2n, -3n], ['k', 4n]]), s = new Set([5n, 6n, 5n])
export let f = () => { let t = 0n, r = []; for (const [k, v] of m) { if (typeof k === 'bigint') t += k; t += v; r.push(typeof k, v + 1n) } for (const x of s) t = t * 2n + x; m.forEach((v, k) => { r.push(k === 2n ? v * v : typeof v) }); return [t, ...r, [...m.keys()].length, [...s].map(x => x + 1n)].join() }`,
    `export let f = (a = 3) => { const m = new Map(); for (let i = 0; i < a; i++) m.set(BigInt(i), BigInt(i) * 7n); let t = 0n; for (const [k, v] of m) t += k * v; for (const v of m.values()) t -= v; for (const [i, k] of [...m.keys()].entries()) t += BigInt(i) * k; return String(t) + m.get(2n) }`,
    `export let f = (a = 255) => { const h = BigInt(a), w = 'n', p = (x) => x.toString(16) + w; return [h.toString(16) + w, h.toString() + h, w + h.toString(2), p(h), p(a), h.toString(16).padStart(6, '0') + 1] }`,
    `const sum = (...xs) => { let t = 0n; for (const x of xs) t += x; return t }, kinds = (h, ...xs) => xs.map(x => typeof x).join() + h
export let f = (a = 3) => { const b = BigInt(a); return [sum(b, b * 2n, b - 9n, 1n), sum(), kinds(b * b, b + 1n, a + 1, null, -b), sum(...[b, b * b])].join('|') }`,
    `const V = [3n, 2, 'x', -(1n << 20n), 0n, null], F = { a: function (a) { return typeof a === 'bigint' ? a * a : typeof a }, b: (a) => typeof a === 'bigint' && a * a, c: (a) => { let r = 1; r = (typeof a === 'bigint' ? null : 7) ?? 5n * 3n; const o = { r }; return o.r }, d: (a) => typeof a === 'bigint' ? ~a : a ? 1 : 'z', e: (a) => typeof a === 'bigint' ? (a > 2n ? a << 2n : 'small') : false }
export let f = () => { const r = []; for (const k of Object.keys(F)) for (const v of V) { const h = F[k], x = h(v); r.push(typeof x + x) } return r.join() }`,
  ]
  for (const src of rows) for (const optimize of levels(0, 2, 3)) is(run(src, { optimize }).f(), oracle(src).f(), `at ${optimize} of ${src}`)
})
