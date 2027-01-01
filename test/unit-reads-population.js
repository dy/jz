// One unit of a string, however a program spells the read: an index, `charAt`, `at`, a `substring`,
// `slice` or `substr` of one unit (src/string-units.js), and the ranges beside them that are none.
// Each program reads ten texts (none, inline, in the heap, past ASCII, a view of another, built) at 32
// indices (fractions, NaN, -0, below zero, past the end, past 2^31 and 2^32) and puts what it read to one
// use, compared with Node. Of 40,448 programs, those that meet every pair of a spelling, a source of the
// text, a source of the index and a use.
import test from 'tst'
import { levels } from './_matrix.js'
import { everyPair, modules, sampled } from './_population.js'

const HEAD = `const show = (v) => v === undefined ? 'U' : v === null ? 'N' : typeof v === 'string' ? '"' + v + '"' : String(v)
const long = (n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(97 + i % 26); return s }
const TX = ['', 'a', 'abc', 'b"a\\n5 ', 'h\\u00e9llo w\\u00f6rld, ab', long(30), 'x\\ud83d\\ude00ybz12', long(60).slice(10, 30), long(9).slice(2, 7), 'true']
const AT = [0, 1, 2, 5, 6, 7, 14, 29, 30, -0, -1, -2, -3, -6, -31, 0.5, 1.5, -0.5, -1.5, -2.5, 0.9999999999999999, NaN, Infinity, -Infinity, 1e10, 4294967296, 4294967297, 2147483647, 2147483648, -2147483648, -4294967295, 9007199254740992]
const MIX = [0, 1, '1', null, undefined, true, '2', 2.5, 'x']
const KEYS = { a: 1, b: 2, '"': 3, '': 4 }
const MAP = new Map([['a', 1], ['b', 2], [' ', 3], ['', 4]])
let hits = 0, kept = '', at = 0
const give = (s) => { hits++; return s }
const next = () => { hits++; return at }
class Reader { constructor(s) { this.s = s; this.i = 0; this.c = '' } }
class Counted { constructor(i) { this.k = i } get i() { hits++; return this.k } }
`

// The text: how the read names it, and what stands ahead.
const TEXTS = {
  param: ['s', ''], field: ['q.s', 'const q = new Reader(s);'], call: ['give(s)', ''], list: ['TX[t]', ''], lit: ['"abcdefgh"', ''],
  kept: ['kept', 'kept = s;'], maybe: ['m', 'let m; if (j >= 0) m = s;'], view: ['w', 'const w = s.slice(1);'],
}
// The index, the same way: a name, an element, a field, one that only rises, an accessor, a call.
const INDICES = {
  elem: ['i', 'const i = AT[j];'], direct: ['AT[j]', ''], field: ['o.i', 'const o = new Reader(s); o.i = AT[j];'], sum: ['(i + k)', 'const i = AT[j], k = 1;'],
  word: ['i', 'const i = AT[j] | 0;'], whole: ['i', 'const i = Math.trunc(AT[j]);'], got: ['g.i', 'const g = new Counted(AT[j]);'], call: ['next()', 'at = AT[j];'],
  mixed: ['v', 'const v = MIX[j % 9];'], lit0: ['0', ''], lit2: ['2', ''], neg1: ['-1', ''], step: ['r.i', 'const r = new Reader(s); for (let n = 0; n < (j & 7); n++) r.i += 1;'],
}
const READS = {
  index: (s, i) => `${s}[${i}]`, charAt: (s, i) => `${s}.charAt(${i})`, at: (s, i) => `${s}.at(${i})`, substr: (s, i) => `${s}.substr(${i}, 1)`,
  substring: (s, i) => `${s}.substring(${i}, ${i} + 1)`, added: (s, i) => `${s}.substring(${i}, 1 + ${i})`, slice: (s, i) => `${s}.slice(${i}, ${i} + 1)`,
  back: (s, i) => `${s}.substring(${i} - 1, ${i})`, sliced: (s, i) => `${s}.slice(${i} - 1, ${i})`,
  two: (s, i) => `${s}.substring(${i}, ${i} + 2)`, rest: (s, i) => `${s}.slice(${i})`, swapped: (s, i) => `${s}.substring(${i} + 1, ${i})`, more: (s, i) => `${s}.slice(${i}, ${i} + 1, hits++)`,
  last: (s) => `${s}.charAt(${s}.length - 1)`, end: (s) => `${s}.slice(-1)`, none: (s) => `${s}.charAt()`,
}
const USES = {
  value: (e) => `return show(${e})`, name: (e) => `const c = ${e}; return show(c)`, eq: (e) => `return show(${e} === 'b')`, ne: (e) => `return show(${e} !== 'b')`, loose: (e) => `return show(${e} == 'a')`,
  nameq: (e) => `const c = ${e}; return show(c === 'a' || c === '"' || c === '\\n')`, range: (e) => `const c = ${e}; return show(c >= 'a' && c <= 'f')`, less: (e) => `return show(${e} < 'b')`,
  orders: (e) => `const c = ${e}; return show(c < 'b') + show(c > 'b') + show(c <= 'b') + show(c >= 'b')`, other: (e) => `const c = ${e}, d = 'abc'.charAt(j & 3); return show(c === d) + show(c < d)`,
  test: (e) => `return ${e} ? 'y' : 'n'`, testn: (e) => `const c = ${e}; if (c) return 'y'; return 'n'`, not: (e) => `const c = ${e}; return show(!c)`,
  empty: (e) => `const c = ${e}; return show(c === '') + show(c === undefined) + show(c == null) + show(c !== '')`, or: (e) => `return show(${e} || 'none')`,
  code: (e) => `const c = ${e} || 'z'; return show(c.charCodeAt(0))`, codes: (e) => `const c = ${e}; return show(c ? c.charCodeAt(0) : -5)`, length: (e) => `const c = ${e}; return show(c ? c.length : 'none')`,
  joined: (e) => `return 'x' + ${e}`, twice: (e) => `const c = ${e}; return c + c`, both: (e) => `const c = ${e}; return c === 'a' ? 'A' : 'x' + c`, same: (e) => `return show(${e} === ${e})`,
  cases: (e) => `switch (${e}) { case 'a': return 'A'; case 'b': return 'B'; case '"': return 'Q'; case '': return 'E'; default: return 'D' }`,
  map: (e) => `return show(MAP.get(${e}))`, key: (e) => `return show(KEYS[${e}])`, list: (e) => `const l = [${e}, 'b']; return show(l[0]) + l.indexOf('b')`, type: (e) => `return typeof ${e}`,
  kept: (e) => `kept = ${e}; return show(kept)`, later: (e) => `let c = 'q'; if (j & 1) c = ${e}; return show(c === 'a') + show(c)`, padded: (e) => `const c = ${e}; return c ? c.padStart(3, '-') : 'none'`,
}
const WHOLE = new Set(['last', 'end', 'none']), ORDERS = new Set(['range', 'less', 'orders', 'other'])

const programs = []
for (const [r, read] of Object.entries(READS)) for (const [t, [text, pre]] of Object.entries(TEXTS)) for (const [x, [index, lead]] of Object.entries(INDICES)) for (const [u, use] of Object.entries(USES)) {
  // (the last unit and the first take no index; `undefined < 'b'` is false, and jz still orders the two as strings)
  if (WHOLE.has(r) && x !== 'elem' || ORDERS.has(u) && (r === 'index' || r === 'at')) continue
  programs.push({ sides: [r, t, x, u], src: (f) => `const ${f}_at = (s, t, j) => { ${pre} ${lead} ${use(read(text, index))} }
export const ${f} = () => { let out = ''; hits = 0; for (let t = 0; t < TX.length; t++) for (let j = 0; j < AT.length; j++) out += ${f}_at(TX[t], t, j) + ' '; return out + hits }` })
}

test(sampled('one unit of a string: every spelling, source and use answers as Node does'), () => {
  const kept = everyPair(programs), all = []
  for (let k = 0; k < kept.length; k += 16) {
    const part = kept.slice(k, k + 16)
    all.push({ name: `programs ${k} to ${k + part.length - 1}`, src: HEAD + part.map((p) => p.src(p.sides.join('_'))).join('\n') })
  }
  modules('one unit of a string', all, { configs: levels(0, 2, 'size', 'speed') })
})
