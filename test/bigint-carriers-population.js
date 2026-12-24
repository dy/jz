// A BigInt of either sign in every place that holds one, read by every operator and builtin that
// takes any value, against Node. jz carries it as its 64 bits or as a box: the bits of a negative
// one spell a NaN, so a reader that asks them as a Number calls it false, unequal to itself or
// missing, and a box read as bits is the number of its address. The populations of
// bigint-values-population.js hold a BigInt beside another kind; here it is what a name, a
// member, a call, an accessor or a wrapper answers for certain.
//
// Four populations: each holder under each reader; what a getter answers, and the value of a store
// through a setter (ECMA-262 13.15.2: what was assigned, not what the getter then answers); what a
// callable handed the callable that makes the value hands back; and `-`, `~`, `++` and `--` of a
// BigInt that may be missing (13.5.5, 13.5.6 and 13.4: ToNumeric of undefined is NaN, of null 0).
//
// On the tree before the fixes this came with (main 8c483470a), of the wider grids these are taken
// from: every negative BigInt was false; 4,256 of 7,200 answers differed through an accessor; 1,366 of
// 9,000 of an assignment's value; 1,918 of 8,960 of a unary operator over one that may be missing.
//
// Not here, and open (.work/architecture.md): a step of a name that holds a null, `-` of what an
// array's `pop` or a typed array's end answers, each of the missing operand alone.
import test from 'tst'
import { levels } from './_matrix.js'
import { modules, sampled } from './_population.js'

const configs = levels(0, true, 3, 'size')
const exportsOf = (uses, form) => Object.entries(uses).map(([name, use], k) => `export const f${k} = (i) => ${form(use, name)}`).join('\n')
const SHOW = "const show = (v) => typeof v + ' ' + String(v)\n"

const HOLDER = {   // [before the read, the read, of the module]
  local: ['const v = BigInt(i);', 'v'], let: ['let v = 0n; v = BigInt(i);', 'v'], call: ['', 'BigInt(i)'], own: ['', 'own(i)', 'const own = (i) => BigInt(i)\n'],
  literal: ['', '(i < 0 ? -7n : 7n)'], neg: ['const v = BigInt(-i);', '(-v)'], not: ['const v = BigInt(-i - 1);', '(~v)'], sum: ['const v = BigInt(i);', '(v + 0n)'], shift: ['const v = BigInt(i);', '(v << 1n)'],
  rest: ['const v = BigInt(i);', '(v % 1000n)'], element: ['const xs = [BigInt(i), 1n];', 'xs[0]'], typed: ['const xs = new BigInt64Array(2); xs[0] = BigInt(i);', 'xs[0]'], field: ['const o = { p: BigInt(i) };', 'o.p'],
  'far field': ['const o = mk(i);', 'o.p', 'const mk = (i) => ({ p: BigInt(i), q: 1 })\n'], arm: ['const v = BigInt(i);', '(i < 100 ? v : 1n)'], or: ['const v = BigInt(i);', '(v || 0n)'], and: ['const v = BigInt(i);', '(1n && v)'],
  mixed: ['const v = i > 90 ? 1 : BigInt(i);', 'v'], maybe: ['const v = i > 90 ? null : BigInt(i);', 'v'], module: ['g = BigInt(i);', 'g', 'let g = 0n\n'], map: ["const m = new Map([['a', BigInt(i)]]);", "m.get('a')"],
  captured: ['let v = 0n; const set = () => { v = BigInt(i) }; set();', 'v'], 'as int': ['', 'BigInt.asIntN(64, BigInt(i))'], id: ['', 'id(BigInt(i))', 'const id = (v) => v\n'], argument: ['', null],
  static: ['S.v = BigInt(i);', 'S.v', 'class S { static v = 5n }\n'],
}
const READER = [
  'V ? 1 : 2', '!V', '!!V', 'V && 5', 'V || 5', 'V ?? 5', 'Boolean(V)', '(() => { if (V) return 1; return 2 })()', '(() => { let n = 0; while (V) { if (n++ > 2) break } return n })()', '[V].some(Boolean)', '[V, 0n].filter((x) => x).length', '[V].some((x) => !x)',
  'V === V', 'V == V', 'V !== V', 'V === BigInt(i)', 'V == i', 'V === i', 'V < 0', 'V > 0n', 'V <= V', 'V == null', 'V === null', 'V === undefined', '((x) => x === x)(V)', '[V, V].every((x) => x === V)',
  'Object.is(V, V)', 'Number.isNaN(V)', 'Number.isInteger(V)', 'Number.isFinite(V)', 'Array.isArray(V)', '[V].includes(V)', '[V].indexOf(V)', '[1n, V].lastIndexOf(V)', 'new Set([V, V]).size', 'new Map([[V, 1]]).get(V)', '[V].find((x) => x < 100n)',
  'typeof V', 'String(V)', '`${V}`', 'V + ""', 'V.toString()', '[V].join()', 'String([V, V])', 'Number(V)', 'BigInt(V)', 'BigInt.asIntN(8, V)', 'BigInt.asUintN(8, V)', 'parseInt(V)', 'parseFloat(V)', '-V', '~V', 'V * 2n + 1n',
]
const read = ([before, V, decl = '']) => SHOW + decl + exportsOf(READER, r => V === null ? `{ const h = (V) => show(${r}); return h(BigInt(i)) }` : `{ ${before} return show(${r.replace(/\bV\b/g, V)}) }`)
const held = Object.entries(HOLDER).map(([name, parts]) => ({ name: `a BigInt of a ${name}`, src: read(parts) }))
test(sampled(`bigint carriers: ${held.length} modules of a BigInt in each holder under ${READER.length} readers, against Node`), () => modules('bigint carriers, held', held, { configs, args: [[3], [0], [-3]] }))

const PAIR = '{ constructor(w) { this.w = w } get p() { return this.w } set p(v) { this.w = v } }'
const ACCESSOR = {
  literal: 'const mk = (i) => { let w = BigInt(i); return { get p() { return w }, set p(v) { w = v }, z: 1 } }', constant: 'const mk = (i) => { let w = 0n; return { get p() { return 5n }, set p(v) { w = v }, z: 1 } }',
  class: `class C ${PAIR}\nconst mk = (i) => new C(BigInt(i))`, mixed: `class C ${PAIR}\nconst mk = (i) => new C(i ? BigInt(i) : 's')`, either: `class C ${PAIR}\nconst mk = (i) => i > 0 ? new C(BigInt(i)) : { p: 's' }`,
  private: 'class C { #w; constructor(w) { this.#w = w } get #q() { return this.#w } set #q(v) { this.#w = v } get p() { return this.#q } set p(v) { this.#q = v } }\nconst mk = (i) => new C(BigInt(i))',
  static: 'class S { static v = 5n; static get p() { return S.v } static set p(x) { S.v = x } }\nconst mk = (i) => (S.v = 5n, S)', silent: "class C { constructor() { this.w = 'none' } get p() { return undefined } set p(v) { this.w = v } }\nconst mk = (i) => new C()",
}
const USE = {
  read: 'o.p', assign: 'o.p = 7n', chain: 'x = o.p = 7n', nullish: 'o.p ??= 9n',
  sum: 'o.p + 4n', negation: '-o.p', add: 'o.p += 4n', inc: 'o.p++', pre: '++o.p', or: 'o.p ||= 9n',   // (of a BigInt alone)
}
const TAKE = {
  show: e => `show(${e})`, kept: e => `(() => { const v = ${e}; return show(v) })()`, held: e => `(y = ${e}, show(y))`, element: e => `show([${e}, 1][i - i])`, field: e => `show({ q: ${e} }.q)`, text: e => '`${' + e + '}`',
  equal: e => `String((${e}) === 7n) + ((${e}) == 7n)`, truth: e => `((${e}) ? 1 : 2) + ''`, typeof: e => `typeof (${e})`, module: e => `(g0 = ${e}, show(g0))`, id: e => `show(id(${e}))`,
}
const accessed = Object.entries(ACCESSOR).flatMap(([who, decl]) => Object.entries(USE).filter(([, e]) => who !== 'silent' || !/[-+*|&?]/.test(e)).map(([how, e]) => ({
  name: `${how} through a ${who} accessor`, src: `${decl}\n${SHOW}const id = (v) => v\nlet g0 = null\n` + exportsOf(TAKE, take => `{ const o = mk(i); let x = null, y = null; const r = ${take(e)}; return r + ', ' + show(o.p) + ', ' + show(x) }`) })))
test(sampled(`bigint carriers: ${accessed.length} modules of a BigInt through an accessor, against Node`), () => modules('bigint carriers, accessors', accessed, { configs, args: [[3], [7]] }))

const VALUE = { bigint: 'BigInt(i)', negative: 'BigInt(-i)', missing: '(i > 5 ? 5n : undefined)', mixed: '(i > 2 ? 5n : 1.5)', number: 'i + 0.5', boolean: 'i > 2', string: '"s" + i', null: 'null' }
const WRAP = {
  arrow: 'const run = (g) => g()', local: 'const run = (g) => { const r = g(); return r }', chosen: 'const run = (g) => i > 2 ? g() : g()', counted: 'let n = 0; const run = (g) => { n++; const r = g(); n--; return r }',
}
const HANDED = [
  'String(V)', 'typeof V', '(V === V) + "" + (V == null)', 'V ? "t" : "f"', '!V', '`<${V}>`', 'typeof V === "bigint" || typeof V === "number" ? -V : 0', 'String([V][0])', 'String({ p: V }.p)', 'String(V || "z")', 'String(V && "z")', 'String(V ?? "z")',
]
const wrapped = Object.entries(WRAP).flatMap(([how, wrap]) => Object.entries(VALUE).map(([kind, v]) => ({
  name: `a ${kind} ${how} hands back`, src: HANDED.flatMap((r, k) => [v, '"q"'].flatMap((other, t) => [
    `export const c${k}${t} = (i) => { ${wrap}; const out = ${r.replaceAll('V', `run(() => ${v})`)}; return out + '|' + String(run(() => ${other})) }`,
    `export const h${k}${t} = (i) => { ${wrap}; const V = run(() => ${v}); const out = ${r}; return out + '|' + String(run(() => ${other})) }`])).join('\n') })))
test(sampled(`bigint carriers: ${wrapped.length} modules of what a wrapper hands back, against Node`), () => modules('bigint carriers, wrappers', wrapped, { configs, args: [[3], [7]] }))

const MISSING = {   // [of the module, the read, whether a step of it is asked]
  map: ['const m = new Map([[1, 5n], [2, -7n]])', 'm.get(i)', true], dictionary: ["const d = { a: 5n, b: -7n }; const ks = ['z', 'a', 'b', 'q']", 'd[ks[i]]', true], element: ['const xs = [5n, -7n]', 'xs[i]', true], at: ['const xs = [5n, -7n]', 'xs.at(i)', true],
  'late field': ['const mk = (i) => { const o = { z: 1 }; if (i < 2) o.v = 5n; return o }', 'mk(i).v', true], 'field of one': ['const mk = (i) => i < 2 ? { v: 5n } : { w: 1 }', 'mk(i).v', true], found: ['const xs = [5n, 7n]', 'xs.find((v) => v === (i < 2 ? 7n : 9n))', true],
  null: ['const pick = (i) => i < 2 ? 5n : null', 'pick(i)'], undefined: ['const pick = (i) => i < 2 ? -5n : undefined', 'pick(i)'], 'typed element': ['const xs = new BigInt64Array([5n, -7n])', 'xs[i]'],
  static: ['class S { static v = 5n }', 'S.v', true], 'static of a call': ['class S { static v = 5n }\nconst mk = (i) => S', 'mk(i).v', true], 'static getter': ['class S { static get v() { return 5n } }', 'S.v', true],
}
const OP = { neg: e => `-${e}`, not: e => `~${e}`, twice: e => `-(-${e})` }
const STEP = { inc: e => `(() => { let v = ${e}; v++; return v })()`, dec: e => `(() => { let v = ${e}; return --v })()`, post: e => `(() => { let v = ${e}; return v++ })()`, kept: e => `(() => { const v = ${e}; return -v })()` }
const ANSWER = {
  text: e => `String(${e})`, kind: e => `typeof ${e}`, joined: e => '`${' + e + '}`', truth: e => `(${e} ? 'y' : 'n')`, equal: e => `String(${e} === -5n)`, held: e => `(() => { const r = ${e}; return show(r) })()`, field: e => `String({ q: ${e} }.q)`, element: e => `String([${e}, 1][i - i])`, passed: e => `show(${e})`,
}
const unary = Object.entries(MISSING).flatMap(([from, [decl, e, steps]]) => Object.entries(steps ? { ...OP, ...STEP } : OP).map(([how, op]) => ({
  name: `${how} of a BigInt or nothing, ${from}`, src: `${decl}\n${SHOW}${exportsOf(ANSWER, answer => answer(op(e)))}` })))
test(sampled(`bigint carriers: ${unary.length} modules of a unary operator over a BigInt that may be missing, against Node`), () => modules('bigint carriers, unary', unary, { configs, args: [[0], [1], [2], [3]] }))
