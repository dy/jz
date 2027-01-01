// A parameter, a result or a module's variable whose every read converts it by ToInt32 or
// ToUint32 holds its word, converted once at the write (src/compile/number-reads.js,
// narrow/words.js, plan/scope.js inferModuleIntGlobals). The conversions are idempotent
// (ECMA-262 7.1.6, 7.1.7), so the word taken at the write is the word each read would have
// taken from the number, a fraction's or NaN's included. A slot some read of the program
// takes as a number keeps it, but where the number is an int32, its own word.
// Every value is a differential against the host running the same source; what holds a slot
// is read from the WAT.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { oracle, run, wat, funcWat } from './util.js'
import { belowOpt, levels } from './_matrix.js'

// Enough of a body that the call stays one, whose word is the same at every call.
const LOOP = `let _s = 0; for (let _i = 0; _i < 9; _i++) { _s = _s * 3 + _i | 0; _s ^= _s >>> 5 }`
const A = [0, 1, -1, 2.5, -7.25, 2 ** 31, 2 ** 31 - 1, -(2 ** 31), 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 3, 1e10 + 0.5, -(2 ** 40) - 9, NaN, Infinity, -Infinity, -0]
const B = [0, 1, -1, 2.5, -7.25, 77, 2 ** 20 + 1, 2 ** 32 - 1, NaN, Infinity, -0]
// (past 2^63 the source's own `| 0` saturates, word or number: src/ir/numeric.js toI32)
const GRID = [...A.flatMap(a => B.map(b => [a, b])), ...A.flatMap(a => B.map(b => [b, a]))].filter(([a, b]) => !(Math.abs(a * b) > 2 ** 60) || Math.abs(a * b) === Infinity)

const agrees = (src) => {
  const want = GRID.map(oracle(src).f.length ? (f => ([a, b]) => f(a, b))(oracle(src).f) : null)
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const { f } = run(src, { optimize }), at = GRID.findIndex(([a, b], i) => !Object.is(f(a, b), want[i]))
    is(at < 0 ? '' : `f(${GRID[at]}) = ${f(...GRID[at])}, not ${want[at]}`, '', `${optimize}: ${src.slice(0, 60)}`)
  }
}
/** What holds each parameter of `fn`, then its result: `i32 f64 -> i32`. */
const slots = (src, fn = 'h', opts) => {
  const text = funcWat(wat(src, opts), fn).split('(local ')[0]
  return `${[...text.matchAll(/\(param \$\S+ (\w+)\)/g)].map(m => m[1]).join(' ')} -> ${text.match(/\(result (\w+)\)/)?.[1]}`
}
/** What holds the module's variable `name`. */
const held = (src, name) => wat(src).match(new RegExp(`\\(global \\$${name}\\s+\\(mut (\\w+)\\)`))?.[1]
const h = (params, body, f) => `const h = (${params}) => { ${LOOP} ${body} }; export const f = (a, b) => ${f}`
// (what holds a slot is asked from level 2 up: below it a call's arguments and a result are not followed as far, and a slot
// may stay a number. The answers are asked at every level)
const holds = (got, want, src) => { if (!belowOpt(2)) is(got(), want, src) }
const spellings = (table) => { for (const [src, want, fn] of table) { holds(() => slots(src, fn), want, src.replace(LOOP, '').slice(0, 90)); agrees(src) } }

test('held words: a parameter every read of which converts it, whatever it is given', () => spellings([
  [h('v', 'return (v >>> 3) ^ _s ^ (v & 77) ^ Math.imul(v, 3)', 'h(a) + h(a * b) + h(a + b)'), 'i32 -> i32'],
  [h('v, n', 'for (; n > 0; n--) { v = (v << 1) ^ n; if (n & 1) v ^= n * 1.5; else v = n * 0.5 } return v ^ _s', 'h(a, 5) + h(a * b, 2) + h(b, 0)'), 'i32 i32 -> i32'],
  // an argument of another such parameter, through a recursion
  [`const p = (v) => { ${LOOP} return v ^ _s }; const h = (v, k) => { ${LOOP} return k > 0 ? h(v << 1, k - 1) : p(v) }; export const f = (a, b) => h(a, 2) + h(b * a, 1)`, 'i32 i32 -> i32'],
  // the conversion at the write is the one the reads made: a Boolean's number, 0 for a missing value
  [`const pick = (c, a) => { if (c > 3) return true; if (c > 2) return null; if (c > 1) return undefined; return a }; ${h('v', 'return (v | 0) ^ _s ^ (v << 2)', 'h(a > b ? true : a) + h(pick(b, a))')}`, 'i32 -> i32'],
  // so is the one of a value the body gives it, whatever name takes it to the read
  [`let g; const X = [true, 2.5, null, undefined, false, 4294967299]; const h = (v, c) => { ${LOOP} { if (c !== 7) v = c } for (let i = 0; i < 2; i++) g = v; return _s }; export const f = (a, b) => h(a * 1, X[b & 7]) + h(b * 1, X[a & 7]) + (g | 0)`, 'i32 f64 -> i32'],
  // the steps of an argument that is a sequence run once
  [h('v', 'return (_s++, v) ^ (v, _s)', 'h((b++, a * 1.5)) + h(b * 1)'), 'i32 -> i32'],
]))

// An object converts once a read, and what it does then happens as often; a text by a rule of its own. What the body
// writes to a parameter's name is one of the values it is given, as its calls' are.
test('held words: a parameter its body writes an object or a text to keeps what it is given', () => {
  const twice = (v) => `let n = 0; const h = (v, c) => { ${LOOP} if (c > 1) v = ${v}; let r = _s & 0; for (let i = 0; i < 2; i++) r += v | 0; return r }; export const f = (a, b) => { n = 0; const r = h(a, b) + h(b, 0); return r * 100 + n }`
  const once = (v) => `let n = 0; const h = (v, c) => { ${LOOP} let r = _s & 0; if (c > 1) { v = ${v} } else r = v | 0; return r }; export const f = (a, b) => { n = 0; const r = h(a, b) + h(b, 0); return r * 100 + n }`
  for (const v of ['{ valueOf() { n++; return 3 } }', "'7'", "'1' + c", '[c]', "{ toString() { n += 2; return '12' } }"]) for (const src of [twice(v), once(v)]) {
    holds(() => slots(src).split(' ')[0], 'f64', `${v}, ${src === once(v) ? 'never read' : 'read twice'}`)
    agrees(src)
  }
})

test('held words: a read that takes the number keeps it', () => spellings([
  [h('v', 'return v > 5 ? _s : v | 0', 'h(a) + h(b * a)'), 'f64 -> i32'],
  [h('v, w', `return (typeof v === 'number' ? 1 : 2) + (w === 2.5 ? 4 : 8) + (v | 0) + (w | 0) ^ _s`, 'h(a, b) + h(b, a)'), 'f64 f64 -> i32'],
  [h('v, q', 'q.push(v); return (v | 0) ^ _s', '{ const q = []; const r = h(a, q) + h(b, q); return r + q[0] }'), 'f64 f64 -> i32'],
  // one that converts after the arithmetic: 0.5 + b rounds to zero from either side of it
  [h('v, w', 'return (v + w | 0) ^ _s', 'h(a, b) + h(a >>> 0, 0.5) + h(b * 0.5, a)'), 'f64 f64 -> i32'],
  // the demand goes back through a call
  [`const p = (v) => { ${LOOP} return v > 5 ? _s : 1 }; const h = (v, k) => { ${LOOP} return k > 0 ? h(v * 1.5, k - 1) : p(v) }; export const f = (a, b) => h(a, 2) + h(b * a, 1)`, 'f64 i32 -> i32'],
  // the host's own argument, however the body writes its name
  [`export const f = (p, b) => { ${LOOP} if (b > 0) p = b | 0; const x = p + 1 | 0; return (x ^ _s) + (p + b | 0) }`, 'f64 f64 -> f64', 'f'],
  [h('v', 'return (v + 1 | 0) ^ _s', '{ if (b > 0) a = 5; return h(a) }'), 'f64 -> i32'],
  // a closure's write, and its read
  [h('v, n', 'const g = (k) => { v = v * 1.5; return v ^ k }; const x = g(1); v = n * 2 ** 20; return x ^ g(2) ^ _s', 'h(a, b) + h(a * b, 1)'), 'f64 f64 -> i32'],
]))

test('held words: a sum of integers near zero read as a word is one of their words', () => spellings([
  [h('v, w', 'return (v + w | 0) + (v - 5 | 0) ^ _s', 'h(a | 0, b >>> 0) + h(a >>> 0, 7) + h(b << 3, a >>> 0)'), 'i32 i32 -> i32'],
  [h('v, w', 'return (v * 65536 + w | 0) + (v * 3 | 0) ^ _s', 'h(a >>> 0, b >>> 0) + h(a | 0, 7)'), 'i32 i32 -> i32'],
  // a Boolean is an integer near zero
  [h('v, w', 'return (v + w | 0) ^ _s', 'h(a >>> 0, a > b) + h((a >>> 0) + 5 < (b >>> 0), b | 0) + h(!a, !b)'), 'i32 i32 -> i32'],
  // a product past 2^53 rounds, which its factors' words would not
  [h('v, w', 'return (v * 1234567 * 3 + w | 0) + (v * (w >>> 4) | 0) ^ _s', 'h(a >>> 0, b >>> 0) + h(a | 0, 7)'), 'f64 f64 -> i32'],
  // NaN makes the sum 0
  [h('v, w', 'return (v + w | 0) ^ _s', 'h(a >>> 0, b > 0 ? 3 : NaN) + h(a >>> 0, 1)'), 'f64 f64 -> i32'],
  // and so does a missing element: that name keeps its number, the others of the sum their words
  [`const m = new Int32Array(4); const h = (v, w, x) => { ${LOOP} return (v + w + x | 0) ^ _s ^ (w << 1) }; export const f = (a, b) => { m[1] = a; m[2] = b; return h(m[a & 7], b >>> 0, 9) + h(m[1], m[1], a | 0) }`, 'f64 i32 i32 -> i32'],
  [h('v, w', 'return (v + w | 0) ^ _s', '{ const l = [a | 0]; return h(...l) + h(b | 0, 1) + h(b >>> 0) }'), 'f64 f64 -> i32'],
]))

test('held words: a test of truth reads the word of an integer near zero', () => spellings([
  [h('v, w', 'let r = _s; if (v) r ^= 1; if (!w) r ^= 2; r += v ? 4 : 8; while (w) { r += 16; w = w >>> 9 } return r ^ (v && 32)', 'h(a | 0, b >>> 0) + h(a >>> 0, a > b)'), 'i32 i32 -> i32'],
  // a missing element is false, as 0 is
  [`const m = new Int32Array(4); ${h('v, w', 'let r = _s; if (v) r ^= 1; if (!w) r ^= 2; return r ^ (v | 0) ^ (w | 0)', '{ m[1] = a; m[2] = b; return h(m[a & 7], m[b & 7]) + h(m[1], m[-1]) }')}`, 'i32 i32 -> i32'],
  // 0.5 is true and 2^32 is, whose words are 0
  [h('v, w', 'let r = _s; if (v) r ^= 1; if (!w) r ^= 2; return r ^ (v | 0) ^ (w | 0)', 'h(a, b * 2 ** 20) + h(a * 0.5, b)'), 'f64 f64 -> i32'],
]))

test('held words: an int32 is its own word, however it is read', () => spellings([
  [h('v, w', `return (v > w ? v : w / 2) + v * w + (typeof v === 'number' ? 1 : 0) + (_s & 1)`, 'h(a | 0, b >>> 1) + h(a ^ b, Math.imul(a, b)) + h(-5, 7)'), 'i32 i32 -> f64'],
  [`const m = new Int16Array([5, -6, 7, 8]); ${h('v, k', 'let r = v / 2; v = m[k & 3]; r += v / 2; return r + (_s & 1)', 'h(a >> 3, b | 0) + h(9, a >>> 0)')}`, 'i32 i32 -> f64'],
  // past it, and -0, are not
  [h('v', 'return v / 2 + (_s & 1)', 'h(a | 0) + h(b >>> 0)'), 'f64 -> f64'],
  [h('v', 'return 1 / v + (_s & 1)', 'h(a | 0) + h(-(b | 0))'), 'f64 -> f64'],
]))

// (compile/narrow/param-abi.js startAtWord: the body's name is a local that starts at the word)
test('held words: a parameter every caller gives a word, its name written with more', () => {
  const body = 'for (let k = 0; k < 4; k++) { _s = _s + v * 0.5 | 0; v = v / 3 + w } return v + _s'
  const table = `const h = (v, w) => { ${LOOP} ${body} }; const t = [(x, y) => h(x | 0, 5) + y * 0.5, (x, y) => { x |= 0; return h(x, y | 0) - 1 }]; `
  const f = 'export const f = (a, b) => t[b & 1](a, b)'
  // the calls in closures, which are functions of a table, here and in a module linked in
  holds(() => slots(`import { t } from './t.js'; ${f}`, '__t_js$h', { modules: { './t.js': `${table}export { t }` } }), 'i32 i32 -> f64', 'a module linked in')
  spellings([
    [table + f, 'i32 i32 -> f64'],
    [h('v, w', body, 'h(a | 0, 5) + h(b | 0, a >> 1)'), 'i32 i32 -> f64'],
    // a caller that gives a fraction
    [h('v, w', body, 'h(a | 0, 5) + h(b * 0.5, a >> 1)'), 'f64 i32 -> f64'],
    // its own caller, which gives what the name holds by then
    [h('v, w', 'const up = () => { v = v * 1.5 + 3000000000 }; up(); return w > 0 ? h(v, w - 1) : v + _s', 'h(a | 0, 2) + h(b | 0, a & 1)'), 'f64 i32 -> f64'],
    // a default runs ahead of the body, and may write the name
    [h('v, w, x = (v = v * 0.5)', `${body} + x`, 'h(a | 0, 5) + h(b | 0, a >> 1, 2)'), 'f64 i32 f64 -> f64'],
  ])
})

test('held words: a Boolean beside an int32 is told from its number', () => {
  agrees(h('v', 'return (v === true ? 1 : 2) + (_s & 1)', 'h(a | 0) + h(a > b)'))
  agrees(h('v', `return ('' + v).length + (_s & 1)`, 'h(a | 0) + h(a > b)'))
})

test('held words: a result its reads convert', () => spellings([
  [h('v', 'if (v > 3) return v * 1.5; if (v < -3) return v + 2 ** 33; return v / 3 + _s * 0', '(h(a) | 0) + (h(b) >>> 1) + (h(a * b) ^ 5)'), 'f64 -> i32'],
  [h('v, n', 'return n > 0 ? h(v * 1.5, n - 1) : v / 3 + (_s & 0)', '(h(a, 3) | 0) + (h(b, 2) >>> 2)'), 'f64 i32 -> i32'],
  // one read of the number, the callee's own through a recursion included
  [h('v', 'return v * 1.5 + _s * 0', '(h(a) | 0) + h(b)'), 'f64 -> f64'],
  [h('v, n', 'let c = v * 1.5; if (n > 0) c = h(c, n - 1); if (c > 100) return 1; return c + _s * 0', '(h(a, 3) | 0) + (h(b, 2) >>> 2)'), 'f64 i32 -> f64'],
]))

test('held words: a module\'s variable, written by a parameter or a result', () => {
  const put = `let s = 0; const put = (v) => { ${LOOP} s = v; if (v > 2) s = v + 2 ** 32; return _s };`
  for (const [src, want] of [
    [`${put} export const f = (a, b) => { put(a * 1.5); const x = s ^ 1; put(b); s ^= x; put(a * b); return (s >>> 3) + x }`, 'i32'],
    // (a read of the number in another function than the one that writes it by a word's local)
    [`${put} export const f = (a, b) => { put(a * 1.5); const x = s ^ 1; put(b); return x + (s > 3 ? 1 : 0) }`, 'f64'],
    // (one given an element that may be missing: its word, 0 while it is; in a sum, which shows it, the number)
    [`const m = new Int32Array(4); let s = 0; const put = (k) => { ${LOOP} s = m[k & 7]; return _s }; export const f = (a, b) => { m[1] = a; let r = put(a); r ^= s << 1; s = b | 0; put(b); return r + (s ^ 1) }`, 'i32'],
    [`const m = new Int32Array(4); let s = 0; const put = (k) => { ${LOOP} s = m[k & 7]; return _s }; export const f = (a, b) => { m[1] = a; let r = put(a); r ^= s + 1 | 0; s = b | 0; put(b); return r + (s ^ 1) }`, 'f64'],
  ]) { holds(() => held(src, 's'), want, src.slice(-90)); agrees(src) }
})

// A number its range proves a word but some read takes as a number (`s + 0.5`): a word where each value it is
// given is one, a number where they are not. A word there took a conversion of each value and gave one back to
// each read, and the loop's lanes were lost.
test('held words: a number in a word\'s range that is read as one stays as its values are', () => {
  const src = `const a = new Float64Array(64); export const f = (n) => { let s = 0; for (let i = 0; i < 64; i++) s += a[i]; return s + n * 0.5 }`
  if (!belowOpt(2)) for (const optimize of [2, 'size', 'speed']) ok(!/trunc_sat|local \$s\S* i32/.test(funcWat(wat(src, { optimize }), 'f').replace(/\$n\b.*/g, '')), `no conversion in the sum at ${optimize}`)
  agrees(src.replace('=> { let s', '=> { a[3] = n; let s'))
  agrees(`const m = new Int32Array(64); export const f = (n) => { let s = 0; for (let i = 0; i < 64; i++) { m[i] = i * n; s = m[i] ^ s } return s + n * 0.5 }`)
})

// A name its range bounds holds its number all the same, where it is no word: in a closure's cell a sum of words
// would stand 2^32 off it.
test('held words: a sum of words kept in a closure\'s cell is its number', () => {
  const sum = 'const y = (a & 3) + 4294967290; let x = y - 4294967290;'
  for (const body of ['const fs = [() => x / 3, () => x + 1]; return fs[b & 1]()', 'const fs = [() => x ? 1 : 2, () => x & 1]; return fs[b & 1]()', 'const put = (v) => { x = v }; if (b > 5) put(b); return x / 2'])
    agrees(`export const f = (a, b) => { ${sum} ${body} }`)
})

// An integer element's store converts exactly where `| 0` saturates past 2^63 (ECMA-262 7.1.6;
// src/ir/numeric.js toI32): a slot one reads converts at its write as the store does.
test('held words: a slot an integer element\'s store reads converts exactly', () => {
  const src = `const u = new Uint8Array(8), w = new Int32Array(8); let g = 0
    const st = (p, v) => { ${LOOP} u[p & 7] = v; w[p & 7] = v; return _s & 0 }
    const r = (v) => { ${LOOP} return v * 3 + (_s & 0) }
    export const f = (a) => { let x = a * 1.5, s = st(1, a) + st(2, x); u[3] = x; w[3] = r(a); g = a * 5; w[4] = g; for (let i = 0; i < 8; i++) s = (s * 31 + u[i] | 0) ^ w[i]; return s }`
  is(slots(src, 'st'), 'i32 i32 -> i32')
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const { f } = run(src, { optimize }), want = oracle(src).f
    for (const a of [1.5, -7, 2 ** 31, 2 ** 40 + 3, 2 ** 53 + 2, 2 ** 63, -(2 ** 63), 2 ** 64 + 2 ** 13, -(2 ** 65) + 2 ** 14, 1e30, NaN, Infinity]) is(f(a), want(a), `${optimize}: ${a}`)
  }
})
