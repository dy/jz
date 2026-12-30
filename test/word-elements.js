// An array of Numbers whose elements the program indexes by keeps its whole numbers as words (src/compile/word-elements.js,
// src/ir/word-slot.js). Every kind of a Number a cell tells apart, stored and read back by bits against Node; which arrays
// keep words; and what a loop over a permutation makes of them.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { ownedLevels } from './_matrix.js'
import { jz, oracle, wat, funcWat } from './util.js'

const LEVELS = [0, 2, true, 3, 'size', 'speed']
const keeps = (src, optimize = 'speed') => /\$__word_(value|number|key|slot)|i64\.extend_i32_s/.test(funcWat(wat(src, { optimize: { level: optimize, watr: false, specializeLoops: false } }), 'f'))
const say = (x) => x === undefined ? 'undefined' : Object.is(x, -0) ? '-0' : String(x)
/** What each call answers at every level against Node, by bits (a -0 told from 0). */
const same = (src, calls, label) => {
  for (const optimize of ownedLevels(...LEVELS)) {
    const f = jz(src, { optimize }).exports.f, js = oracle(src).f, ask = (g, a) => { try { return say(g(...a)) } catch (e) { return 'threw ' + e.constructor.name } }
    const wrong = []
    for (const a of calls) { const got = ask(f, a), want = ask(js, a); if (got !== want) wrong.push(`f(${a.map(say)}): ${got} for ${want}`) }
    is(wrong.slice(0, 4), [], `${label}, optimize: ${JSON.stringify(optimize)}`)
  }
}

// The ends of a word and one past them; what has a word's low half or its bits: a NaN, the least subnormals (IEEE 754
// binary64: the bits 1, 2^31 - 1, 2^31), whose cells carry a mark above them.
const least = (bits) => new Float64Array(new BigUint64Array([BigInt(bits)]).buffer)[0]
const NUMBERS = [0, -0, 1, -1, 7, 0.5, -2.5, NaN, Infinity, -Infinity, 2 ** 31 - 1, -(2 ** 31), 2 ** 31, -(2 ** 31) - 1, 2 ** 32, 2 ** 32 - 1, 2 ** 53, 1e300,
  least(1), least(2 ** 31 - 1), least(2 ** 31), least(2 ** 32), -least(1), least(2 ** 31 - 2)]

test('word elements: a cell gives back the Number it was given, by bits', () => {
  is(NUMBERS.slice(18, 21).map(String), ['5e-324', '1.060997895e-314', '1.0609978955e-314'], 'the subnormals next to a word')
  const by = (put, take) => `export let f = (y, k) => { const x = +y, i = k | 0, p = [3, 1, 0, 2], q = []; ${put}; return ${take} }`
  const ways = { 'a store': 'p[i] = x', 'a push': 'p.length = 0; for (let j = 0; j < 4; j++) p.push(x)', 'a store past the end': 'p[i + 4] = x; p[i] = p[i + 4]', 'a fill': 'p.fill(x)',
    'a literal': 'const r = [x, x, x, x]; p[i] = r[(r.length - 1 + p[1]) % 4]; if (p[1] > 90) p[r[2]] = 1', 'another array': 'q.push(0, x); p[i] = q[p[1]]', 'a swap': 'p[1] = x; const u = p[i]; p[i] = p[1]; p[1] = u' }
  for (const [name, put] of Object.entries(ways)) {
    const src = by(put, 'p.length > 90 ? p[p[1]] : p[i]')
    ok(keeps(src), `${name}: the array keeps words`)
    same(src, NUMBERS.flatMap((x) => [[x, 0], [x, 2]]), name)
  }
})

test('word elements: what names an element, and what names a property', () => {
  // (a -0 names element 0; a fraction, a negative, a NaN, undefined name properties of the array)
  same(`const T = new Int32Array([5, 6, 7]), S = 'abc'
    export let f = (y, n) => { const x = +y, p = [2, 0, 1, x], q = [10, 11, 12, 13]; let h = 0
      for (let i = 0; i < 4; i++) { const a = q[p[i]], b = T[p[i]], c = K[p[i]], d = S.charCodeAt(p[i]); h = h * 31 + (a === undefined ? 1 : a) + (b === undefined ? 2 : b) + (c === undefined ? 3 : c) + (d === d ? d : 4) }
      return h * 10 + (p[p[p[n | 0]]] ?? 9) }
    const K = ['1', '2', '3'].map((s) => +s)`, NUMBERS.flatMap((x) => [[x, 0], [x, 3], [x, 9], [x, -1]]), 'an element as an index')
  same(`export let f = (y, z) => { const x = +y, p = [2, 0, 1, 3], q = [x, +z]; p[q[0]] = 7; p[q[1]] = p[q[0]]; p[q[5]] = 4; let h = 0; for (let i = 0; i < p.length && i < 9; i++) h = h * 10 + (p[i] ?? 5); return h + p[q[1]] * 100 + p[q[7]] * 1000 }`,
    [0, -0, 0.5, -1, NaN, 5, 3].flatMap((x) => [[x, 1], [x, x], [x, -2], [1, x]]), 'a store under an element')
  same(`export let f = (y, n) => { const x = +y, p = [1, 2, 3, 7], q = [x, x + 1, 3, 1]; let k = 0, h = 0; for (let i = 0; i < (n | 0); i++) { p[x] = i + 5; h += p[k]; k = p[i] } return p[q[1]] * 100 + k + h / 1000 }`,
    [[NaN, 4], [0.5, 4], [1, 4], [-1, 3], [0, 4]], 'a property written in a loop')
})

test('word elements: constants, and what the ranges know of a value stored', () => {
  // (an argument among them: elements the summary bounds past the words, or to fractions, keep doubles)
  same(`export let f = (n, w) => { const i = n | 0, p = [-0, 5e-324, 1.060997895e-314, 1.0609978955e-314, 0, +w], q = [1, 2, 0, +w]; if (w > 2) q[i % 3] = -0; else if (w > 1) q[i % 3] = 1.060997895e-314; else q[1] = i > 1 ? q[2] : -0
    return i < 5 ? p[i] : i < 8 ? q[i - 5] : p[i > 9 ? q[2] : -0] }`, [0, 1, 2, 3, 4, 5, 6, 7, 8, 10].flatMap((n) => [[n, 0], [n, 2], [n, 3]]), 'constants')
  const least = `export let f = (n) => { const i = n | 0, p = [5e-324, 1.060997895e-314, 1.0609978955e-314, 1, 0, +n], q = [7, 8]; return (q[p[i]] ?? 9) * 4 + (p[i] > 0.5 ? 2 : p[i] > 0 ? 1 : 0) }`
  ok(keeps(least), 'constants whose bits are a word\'s, in an array of words')
  same(least, [[0], [1], [2], [3], [4], [5]], 'the least subnormals')
  const flags = `export let f = (n) => { const p = [], q = [3, 2, 1, 0]; let h = 0; for (let i = 0; i < 4; i++) p.push(((3 - i) | (i & 1 ? 0x80000000 : 0)) >>> 0); for (let i = 0; i < (n | 0); i++) h = h * 5 + (q[p[i] & 7] ?? 4); return h }`
  ok(!keeps(flags), 'flags in the 32nd bit: no word of a sign')
  same(flags, [[1], [4], [6]], 'flags in the 32nd bit')
  const sum = `const c = [3, 0, 2, 1, 5, 4]; export let f = (n) => { let s = 0; for (let i = 0; i < 6; i++) s += c[i]; return (c[(s + n) & 7] ?? 9) * 100 + s }`
  ok(!keeps(sum), 'elements a running sum alone takes to an index')
  same(sum, [[0], [1], [5]], 'a running sum')
  // (elements of words where one is there: the low half of the cell under a bitwise operation, a hole's 0)
  same(`export let f = (n, k) => { const m = 6 + (n & 1), p = new Array(m), q = [5, 6, 7, 8]; for (let i = 0; i < m; i++) if (i !== (k | 0)) p[i] = (i * 5 & 7) - 3; let h = 0; for (let i = 0; i < 9; i++) h = (h * 3 + (p[i] | 0) + (q[p[i] & 3] ?? 9)) | 0; return h }`, [[0, 9], [1, 9], [1, 2], [0, 0]], 'a hole under a bitwise operation')
  // (each a whole number of a word but for a zero's sign)
  same(`export let f = (n) => { const p = [], q = [3, 2, 1, 0]; for (let i = 0; i < 4; i++) p.push(-i); for (let i = 0; i < 4; i++) p[i + 4] = i * -2; let h = 0; for (let i = 0; i < 8; i++) h = h * 2 + (1 / p[i] < 0 ? 1 : 0); return h * 10 + q[p[n | 0]] }`, [[0], [1], [4], [9]], 'a sign of zero')
  same(`export let f = (y) => { const x = +y, q = [2, x], p = [40, 30, 20], T = new Uint8Array([4, 3, 2]); return (p[q[1]] ?? 1) + (T[q[1]] ?? 2) * 100 + 'abc'.charCodeAt(q[1]) * 1000 }`, NUMBERS.map((x) => [x]), 'an index that is there')
})

test('word elements: a receiver that may be another value, a key that may be missing', () => {
  same(`const T = new Float64Array([0.5, 2, 1, 7]); export let f = (n, w) => { const p = [3, 2, 1, 0], a = w > 0 ? p : T; let h = 0; for (let i = 0; i < (n | 0); i++) { h = h * 7 + a[i] + p[p[i]]; a[i] = i + 0.5 } return h }`, [[4, 0], [4, 1], [2, 1], [1, 0]], 'an array or a typed one')
  same(`export let f = (n, w) => { const p = [3, 2, 1, 0]; const a = w > 0 ? p : null; let h = 0; for (let i = 0; i < (n | 0); i++) h = h * 7 + (a ? a[i] : 5) + p[p[i]]; return h }`, [[4, 0], [4, 1], [2, 1], [1, 0]], 'an array or null')
  // (an element whose bits are undefined's box, in an array of raw Numbers a missing index reads)
  same(`export let f = (n) => { const t = new Float64Array(1), w = new Uint32Array(t.buffer); w[1] = 0x7FF80002; const r = [0.5, 1.5, t[0]], q = [2, 0, 1]; let h = 0; for (let i = 0; i < (n | 0); i++) { const x = r[q[i]]; h = h * 4 + (x === undefined ? 1 : x !== x ? 2 : 3); r[q[i]] = x } return h }`, [[1], [3], [4], [6]], 'a NaN beside a miss')
})

test('word elements: holes, undefined and null beside the Numbers', () => {
  const src = `export let f = (n, w) => { const p = new Array(6), q = [undefined, 2, null, 0]; for (let i = 0; i < (n | 0); i++) p[i] = (i * 5 + 1) % 6
    p[8] = 3; const kind = (x) => x === undefined ? 1 : x === null ? 2 : x === 0 ? 3 : 4
    let h = p.length; for (let i = 0; i < p.length; i++) h = h * 5 + kind(p[i]); for (let i = 0; i < 4; i++) { p[i] = q[i]; h = h * 5 + kind(p[i]) }
    h = h * 5 + kind(p[p[1]]) + (p[q[w | 0]] ?? 7) + (q[p[8]] || 6); p.length = 2; p[4] = 1; return h * 3 + kind(p[3]) + p.length + (p[0] == null ? 1 : 0) + (p[2] + 1 === p[2] + 1 ? 100 : 200) }`
  ok(keeps(src), 'an array with holes keeps words')
  same(src, [0, 3, 6].flatMap((n) => [[n, 0], [n, 1], [n, 2], [n, 3], [n, 9]]), 'kinds')
})

test('word elements: an array filled from another whole takes its elements as they lie', () => {
  const HEAD = 'const X = [3, 1, 0, 2, 5, 4], T = new Uint8Array([5, 1, 3])', SEEN = 'let h = p.length; for (let i = 0; i < p.length; i++) h = h * 7 + (p[p[i]] ?? 9) + p[i]; return h'
  for (const made of ['const p = [...X]', 'const p = [2, ...X, 1]', 'const p = [...T, 0]', 'const p = [1]; p.push(...X)', 'const p = [1]; p.push(0, ...X, 2)', 'const p = [2]; p.push(...T)', 'const p = [2, 0, 1]; p.push(...p)',
    'const q = [2, 0, 1], p = [q[q[0]], ...q]', 'const q = [2, 0, 1], p = [q[q[1]]]; p.push(...q)', 'const p = [1], a = n > 0 ? p : [2]; a.push(...X)', 'const p = [1]; ((a, b) => { a.push(...b) })(p, X)'])
    same(`${HEAD}\nexport let f = (n) => { ${made}; ${SEEN} }`, [[0], [1]], made)
})

test('word elements: which arrays keep words', () => {
  const PERM = `let x = 1; export let set = (v) => { x = +v }; const p = [], c = []; for (let i = 0; i < 8; i++) { p.push(x); c.push(0) }`
  const F = (body, top = PERM) => `${top}\nexport let f = (n) => { let h = 0; for (let i = 0; i < (n | 0); i++) { ${body} } return h }`
  ok(keeps(F('h += c[p[i & 7]]; c[i & 7] = i')), 'one whose elements index another')
  ok(keeps(F('const k = p[i & 7]; const j = k + 1; if (j < 8) h += c[j]; c[i & 7] = i')), 'one read into a name a sum goes through')
  ok(!keeps(F('h += p[i & 7] * 0.5; p[i & 7] = x * 0.25')), 'not one whose elements index nothing: its Numbers lie raw')
  ok(!keeps(F(`h += c[p[i & 7]]; c[i & 7] = i; if (h > 1e9) h = JSON.stringify(p).length`)), 'not one the runtime reads')
  ok(!keeps(F('h += c[p[i & 7]]; c[i & 7] = i').replace('p.push(x)', "p.push(i > 90 ? 'x' : x)")), 'not one that holds text')
  for (const optimize of [2, 'size']) ok(!/__word_/.test(wat(F('h += c[p[i & 7]]; c[i & 7] = i'), { optimize })), `none at ${optimize}`)
})

test('word elements: a copy of a loop over a permutation makes no double', () => {
  const src = `const p = [], q = []; for (let i = 0; i < 12; i++) { q.push((i * 7 + 5) % 12); p.push(0) }
    const flips = () => { for (let i = 0; i < 12; i++) p[i] = q[i]; let n = 0, k = p[0]; while (k !== 0) { for (let i = 0, j = k; i < j; i++, j--) { const t = p[i]; p[i] = p[j]; p[j] = t } n++; k = p[0] } return n }
    export let f = (r) => { let h = 0; for (let m = 0; m < (r | 0); m++) { const t = q[m % 12]; q[m % 12] = q[(m * 5 + 1) % 12]; q[(m * 5 + 1) % 12] = t; h = h * 3 % 100003 + flips() } return h }`
  same(src, [[0], [1], [5], [40]], 'flips')
  // the least loop that swaps two cells: its two loads and stores, and no conversion between them
  const text = wat(src, { optimize: { level: 'speed', pairIterations: false } }), loops = []
  const read = (at) => { let d = 0, i = at; do { if (text[i] === '(') d++; else if (text[i] === ')') d--; i++ } while (d > 0); return text.slice(at, i) }
  for (let at = text.indexOf('(loop'); at >= 0; at = text.indexOf('(loop', at + 1)) { const loop = read(at); if (!loop.includes('(loop', 1) && (loop.match(/i64\.load/g) ?? []).length === 2 && (loop.match(/i64\.store/g) ?? []).length === 2) loops.push(loop) }
  ok(loops.some((l) => !/f64\./.test(l) && !/call/.test(l)), 'a swap of words alone')
})

test('word elements: an array made in a loop the compiler copies is stored as it is read', () => {
  const HEAD = 'const w = [3, 1, 4, 1, 5]\n'
  // the rounds of a count, written out by the emitter
  same(`let n = 0\n${HEAD}export let f = () => { n = 0; let r = 0; for (let i = 0; i < 4; i++) r = r * 7 + w[[n++, 1][1]]; return r }`, [[]], 'four rounds of a literal read at once')
  // the loop as written beside the one that holds its three cells, run where `src` ends first (27 rounds of three, 80 elements)
  same(`let n = 1
    ${HEAD}const one = (out, src, k, h, at) => { let r = 0; for (let i = 0; i < k; i++) { const q = [0, 1, 2]; q[i & 1] = q[2]; r = w[q[0]] + w[q[1]] * 2; for (let c = 0; c < 3; c++) out[c] += src[i * 3 + c] * r } n++ }
    export let f = (k, at) => { n = 1; const out = new Int32Array(40), src = new Int32Array(80); for (let i = 0; i < 80; i++) src[i] = i % 5; one(out, src, k, 3, at); one(out, out, k & 3, 2, at + 3); let s = 0; for (let i = 0; i < 40; i++) s = s * 3 + out[i]; return s % 1000003 }`,
  [[0, 0], [5, 0], [27, 0], [30, 0]], 'cells held over rounds that make an array')
})
