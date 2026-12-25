// What a name holds is every value some write gives it. Two writes a reader of the text may pass over: one by a
// closure the loop calls through a value (a module's name, an element, a field, a callback), of a fraction, a number past
// the word, `-0`, a text or nothing at all, where the loop's own writes are int32s; and `-0` among the integers a name is
// given, which no integer hull holds (`7 % -0` is NaN, `1 / -0` is -Infinity: ECMA-262 6.1.6.1.6, 6.1.6.1.5). Each
// program has one of them and reads the name one way; Node has the answer.
import test from 'tst'
import { population, sampled } from './_population.js'

const VALUES = ['0.5', '2147483648', '2147483647', '-0', 'NaN', '-3', 'undefined', 'null', "'7'", '5']
// How the loop reaches the closure `h`: [the module's text, what keeps it, the call].
const HOLDERS = {
  "a module's name": ['let keep = null', 'keep = h', 'keep()'],
  'an element': ['const fs = []', 'fs[0] = h', 'fs[0]()'],
  'a field': ['const o = { h: null }', 'o.h = h', 'o.h()'],
  'a callback': ['', '', '[1].forEach(h)'],
}
// What a round does with the name `d`: [its declaration, the statement].
const READS = {
  'a sum': ['let d = x[0]', 'const s = d + 1; out += s'],
  'a sum beside an element': ['let d = x[0]', 'const v = x[i & 7]; const s = d + 1; const m = v + 1; y[i & 7] = s + m; out += s * m'],
  "a row's cell": ['let d = x[0]', 'const up = x[i & 7]; const s = d + (up & 1); let m = up + 1; if (s < m) m = s; d = up; out = out * 3 % 65521 + m'],
  'an index': ['let d = 1', 'const v = x[d]; out += v === undefined ? 1000 : v'],
  "an index's sum": ['let d = 1', 'const v = x[d + i]; out += v === undefined ? 1000 : v'],
  "a store's index": ['let d = 1', 'x[d] = i; out += x[1] + x[2]'],
  'a product': ['let d = 3', 'const v = x[(d * i) & 7]; out += v + d * i'],
  'a divisor of a remainder': ['let d = 3', 'const r = i % d; out += r === r ? r : 100'],
  'a divisor': ['let d = 4', 'const q = i / d; out += q === Infinity ? 77 : q === q ? q : 100'],
  'a bound': ['let d = 6', 'for (let j = 0; j < d && j < 9; j++) out += x[j & 7] + j'],
  'a stride': ['let d = 1', 'for (let j = 0, k = 0; j < 8 && k < 9; j += d, k++) { const v = x[j]; out += v === undefined ? 500 : v }'],
  'a test': ['let d = 3', 'if (i < d) out += 1; else out += 10; if (d) out += 100'],
  'a word': ['let d = 3', 'out += (d << 2) ^ i; out += d >>> 1'],
  'a step': ['let d = 0', 'out += d; d++'],
  'its sign': ['let d = 0', 'const q = 1 / d; out += q > 0 ? 1 : q < 0 ? 20 : 300'],
  'its type': ['let d = 2', "out += typeof d === 'number' ? 1 : typeof d === 'string' ? 20 : d == null ? 300 : 4000"],
}
const ORDERS = [(read, call) => `${read}; ${call}`, (read, call) => `${call}; ${read}`, (read, call) => `${read}; if (i === 3) ${call}`]
const LOOPS = [b => `for (let i = 1; i < n; i++) { ${b} }`, b => `let i = 1\n  while (i < n) { ${b}; i++ }`, b => `for (let k = 0; k < 2; k++) for (let i = 1; i < n; i++) { ${b} }`]
// (every read by every value and holder, the order and the loop in turn)
const closures = Object.entries(READS).flatMap(([read, [decl, body]], r) => VALUES.flatMap((value, v) => Object.entries(HOLDERS).map(([holder, [text, held, called]], h) => ({
  name: `${read} of a name ${holder}'s closure gives ${value}, order ${(r + v + h) % 3}, loop ${(r + h) % 3}`, args: [[1], [2], [7]], src: `${text}
export const f = (n) => { const x = new Int32Array(8), y = new Float64Array(8); for (let i = 0; i < 8; i++) x[i] = i * 3 + 2
  ${decl}
  let out = 0
  const h = () => { d = ${value}; return 1 }
  ${held}
  ${LOOPS[(r + h) % 3](ORDERS[(r + v + h) % 3](body, called))}
  return out }`,
}))))
test(sampled('a name a closure writes, read by a loop that shows no such write'), () => population('closures', closures, { configs: [2, 'speed'], own: ['keep', 'fs', 'o'], chunk: 40 }))

// `-0` beside 3 and 2 through each storage of a name, read each way.
const OF = {
  'a remainder': '7 % d', 'a reciprocal': '1 / d', 'its sign': 'Object.is(d, -0) ? 1 : 2', 'a word': 'd | 0', 'an index': 'x[d]', 'a product': '1 / (d * 5)', 'a sum': '1 / (d + -0)',
  'a least': '1 / Math.min(d, 0)', 'its negation': '1 / -d', 'a start': '(() => { let s = 0, k = 0; for (let j = d; j < 3 && k < 9; j++, k++) s += 1 / j; return s })()', 'a quotient': '(9 / d) | 0', 'a dividend': '(d - 4) % 4', 'its text': '`${d}`.length',
}
const STORAGE = {
  "a module's name, written by a function": e => `let d = 3\nexport const f = (n) => { d = n > 1 ? 3 : 2; if (n > 1) go(); return ${e} }\nconst go = () => { d = -0 }`,
  "a module's name": e => `let d = 3\nexport const f = (n) => { d = 3; if (n > 1) d = -0; else if (n) d = 2; return ${e} }`,
  'a local': e => `export const f = (n) => { let d = 3; if (n > 1) d = -0; else if (n) d = 2; return ${e} }`,
  "a round's": e => `export const f = (n) => { let d = 3, out = 0; for (let i = 0; i <= n; i++) { const v = ${e}; out = out * 3 + (v === v ? v === Infinity ? 1000 : v === -Infinity ? 2000 : v : 100); d = i ? -0 : 2 } return out }`,
  'a parameter': e => `const g = (d) => ${e}\nexport const f = (n) => n > 1 ? g(-0) : n ? g(2) : g(3)`,
  'a field': e => `export const f = (n) => { const o = { d: 3 }; if (n > 1) o.d = -0; else if (n) o.d = 2; const d = o.d; return ${e} }`,
  'an element': e => `export const f = (n) => { const o = [3, 2, -0]; const d = o[n]; return ${e} }`,
}
const zeros = Object.entries(STORAGE).flatMap(([storage, form]) => Object.entries(OF).map(([read, e]) => ({ name: `${read} of ${storage} given -0`, args: [[0], [1], [2]], src: `const x = new Int32Array([5, 6, 7, 8])\n${form(e)}` })))
test(sampled('a name given -0 among integers'), () => population('minus zero', zeros, { configs: [0, 2, 'size', 'speed'], own: ['x', 'd', 'go'], chunk: 7 }))
