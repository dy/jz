// A truth value stays one wherever it is handed: to a parameter the body gives another kind too, through a function
// held as a value, spread, applied, bound or passed, out of a function as its result, a field, an element or a name of
// the module. Raw 0 and 1 stand for it only where nothing beside it is a number.
import test from 'tst'
import { population, sampled } from './_population.js'

const READS = ['typeof t', 'String(t)', 't === true', 't === 1', 't == 1', '!t', 't + 1', "t + 'x'", '+t', 't ? 7 : 8', 't', '[t][0]', '({ q: t }).q', 'JSON.stringify(t)', 'id(t)', "typeof t === 'boolean'", '(i > 5 ? 1 : t)',
  't || 5', 't && 5', 't ?? 5', 't === s', 't < 2', '`${t}`', '(t++, t)', '(t = t, typeof t)', '({ true: 3, 1: 4 })[t]', '~t', '(t = !t, t)', '(i > 5 && (t = 1), typeof t)']
// what the body gives the parameter
const GIVES = [['a number', 'if (i > 5) t = 1'], ['a string', "if (i > 5) t = 'r'"], ['an array', 'if (i > 5) t = [2]'], ['null', 'if (i > 5) t = null'], ['undefined', 'if (i > 5) t = undefined'], ['a BigInt', 'if (i > 5) t = 7n'],
  ['a number where false', 'if (!t) t = 1'], ['a truth value', 'if (i > 5) t = i > 6'], ['nothing', ''], ["a loop's counter", 'for (let k = 0; k < i; k++) t = k']]
// [name, what stands beside, the calls: an expression or a body]
const CALLS = [
  ['a literal', '', 'g(true, i, s)'], ['a comparison', '', 'g(i > 1, i, s)'], ['a negation', '', 'g(!i, i, s)'], ['a number beside', 'const o1 = (i, s) => g(3, i, s)', '[g(i > 1, i, s), o1(i, s)]'], ['a string beside', "const o1 = (i, s) => g('q', i, s)", '[g(i > 1, i, s), o1(i, s)]'],
  ['held in a table', 'const tb = [g, (t, i, s) => 5]', 'tb[i > 90 ? 1 : 0](i > 1, i, s)'], ['a missing one beside', '', '[g(i > 1, i, s), g(undefined, i, s)]'], ['a wrapper', 'const w = (i, s) => g(i > 1, i, s)', 'w(i, s)'],
  ['a spread', '', 'g(...[i > 1, i, s])'], ["a call's spread", 'const a = (i, s) => [i > 1, i, s]', 'g(...a(i, s))'], ['apply', '', 'g.apply(null, [i > 1, i, s])'], ['bind', '', 'g.bind(null, i > 1)(i, s)'], ['a callback', '', '[i > 1, i > 8].map((t) => g(t, i, s))[0]'],
  ['a member', 'const o = { m: g }', 'o.m(i > 1, i, s)'], ['passed on', 'const ap = (h, t, i, s) => h(t, i, s)', 'ap(g, i > 1, i, s)'], ['a default', 'const k = (i, s, t = i > 1) => g(t, i, s)', 'k(i, s)'], ['a result', 'const r = (i) => i > 8 ? 3 : i > 1', 'g(r(i), i, s)'],
  ['a field', 'const o = { p: true, q: 1 }', '{ o.p = i > 1; return g(o.p, i, s) }'], ['an element', 'const a = [true, 5, false]', 'g(a[i % 3], i, s)'], ['a local', '', '{ let b = i > 1; if (i > 90) b = 4; return g(b, i, s) }'], ["the module's", 'let b = false', '{ b = i > 1; return g(b, i, s) }'],
  ['a pattern', 'const k = ([t, i, s]) => g(t, i, s)', 'k([i > 1, i, s])'], ['a rest', 'const k = (...r) => g(r[0], r[1], r[2])', 'k(i > 1, i, s)'], ['a recursion', 'const k = (n, t, i, s) => n > 0 ? k(n - 1, !t, i, s) : g(t, i, s)', 'k(3, i > 1, i, s)'],
  ['a method', 'class C { constructor() { this.z = 1 } m(t, i, s) { return g(t, i, s) } }\nconst c = new C()', 'c.m(i > 1, i, s)'], ['too few', '', 'g(i > 1)'],
]
const ARGS = [[0, true], [2, 1], [2, true], [7, true], [7, 1]]
const all = []
CALLS.forEach(([call, beside, E], a) => GIVES.forEach(([gives, G], b) => READS.forEach((R, c) => {
  if ((a + 3 * b + c) % 13) return
  // (a step of a name whose kind nothing bounds takes a Number: a BigInt there throws)
  if (R === '(t++, t)' && gives === 'a BigInt') return
  all.push({ name: `\`${R}\` where the body gives ${gives}, handed by ${call}`, args: ARGS, src: `const id = (x) => x\nconst g = (t, i, s) => { ${G}; return ${R} }\n${beside}\nexport const f = (i, s) => ${E}` })
})))

// [name, a function and what it reads, how it is called]
const RESULTS = [
  ['a parameter given another', '(t, i) => { if (i > 5) t = i > 6; return t }', 'g(i > 1, i)'], ['a local of it', '(t, i) => { let u = t; if (i > 5) u = i > 6; return u }', 'g(i > 1, i)'], ['itself', '(t) => t', 'g(i > 1)'],
  ['past a loop', '(t) => { let k = 0; while (k < 9) k++; return t }', 'g(i > 1)'], ['flipped by a loop', '(t, i) => { for (let k = 0; k < i; k++) t = !t; return t }', 'g(i > 1, i)'], ["a set's", '(x) => S.has(x)', 'g(i)'], ["a map's", '(x) => M.get(x)', 'g(i)'],
  ["an array's", '(x) => A[x]', 'g(i)'], ["a field's", '() => O.p', '(O.p = i > 2, g())'], ["the module's", '() => v', '(v = i > 2, g())'], ["an instance's", '(i) => { const a = new B(i > 2); return a.flip() }', 'g(i)'],
]
const USES = [(E) => E, (E) => `typeof ${E}`, (E) => `String(${E})`, (E) => `${E} === true`, (E) => `[${E}, 3][0]`, (E) => `${E} === (i > 1)`]
const results = []
for (const [name, G, E] of RESULTS) for (const [n, U] of USES.entries()) for (const beside of ['', G.startsWith('(t') ? '\nexport const g = (i) => g0(3, i)' : ''].slice(0, G.startsWith('(t') ? 2 : 1))
  results.push({ name: `${name}, read ${n}${beside && ', a number beside'}`, args: [[0], [1], [2], [4], [6], [7]], src: `const S = new Set([1, 2]), M = new Map([[1, true], [2, false]]), A = [true, false, true], O = { p: true, q: 1 }\nlet v = true\nclass B { constructor(b) { this.b = b } flip() { this.b = !this.b; return this.b } }\nconst g0 = ${G}\nexport const f = (i) => ${U(E.replaceAll('g(', 'g0('))}${beside}` })

test(sampled('a truth value handed to a parameter: as Node'), () => population('a boolean parameter', all, { configs: [2], chunk: 1 }))
test(sampled('a truth value handed to a parameter, at the other levels: as Node'), () => population('a boolean parameter, by level', all.filter((_, i) => i % 4 === 1), { configs: [0, 'speed'], chunk: 1 }))
test(sampled('a truth value a function answers: as Node'), () => population('a boolean result', results, { configs: [0, 2, 'speed'], chunk: 1 }))
