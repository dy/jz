// A function that runs once stands at the module's level however its call is written (src/prepare/run-once.js),
// a sequence that comes first is statements (sequences.js), and a factory one module exports and another calls is
// declared there. Each spelling against Node, and against the plain spelling's bytes. (Over a population of
// frames: run-once-population.)
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { levels, onKernel } from './_matrix.js'
import { compile, jz, oracle, run } from './util.js'

const size = (src, opts) => compile(src, { optimize: 2, ...opts }).length
const host = (src) => { try { return oracle(src) } catch (e) { throw Error(`${e.message} in ${src}`) } }
const agree = (cases, args) => {
  for (const [name, src] of Object.entries(cases)) for (const optimize of levels(0, 2, 'size', 'speed')) {
    const want = host(src), got = run(src, { optimize })
    for (const a of args) is(got.f(...a), want.f(...a), `${name}: f(${a.join(', ')}) at ${optimize}`)
  }
}

// A builtin or a function handed on by a sequence, each beside the plain spelling it is the same as.
const PLAIN = 'const w = Math.imul; export const f = (a, b) => w(a, b)', OWN = 'const h = (a, b) => Math.imul(a, b) + 1 | 0; '
const HANDED = {
  'a declaration': ['const w = (0, Math.imul); export const f = (a, b) => w(a, b)', PLAIN],
  'a declaration past effects': ['let n = 0; const w = (n = 3, Math.imul); export const f = (a, b) => w(a, b) + n', 'let n = 0; n = 3; const w = Math.imul; export const f = (a, b) => w(a, b) + n'],
  'a declaration among others': ['let n = 0; const x = 1, w = (n = 3, Math.imul), y = n; export const f = (a, b) => w(a, b) + x + y', 'let n = 0; const x = 1; n = 3; const w = Math.imul; const y = n; export const f = (a, b) => w(a, b) + x + y'],
  'an assignment': ['let w; w = (0, Math.imul); export const f = (a, b) => w(a, b)', 'let w; w = Math.imul; export const f = (a, b) => w(a, b)'],
  'a call': ['export const f = (a, b) => (0, Math.imul)(a, b)', 'export const f = (a, b) => Math.imul(a, b)'],
  'a call past effects': ['let n = 0; export const f = (a, b) => { n = 0; return 1 + (n = 3, Math.imul)(a, b) + n }', 'let n = 0; export const f = (a, b) => { n = 0; return 1 + (n = 3, Math.imul(a, b)) + n }'],
  'in a function': ['export const f = (a, b) => { const w = (0, Math.imul); return w(a, b) }', 'export const f = (a, b) => { const w = Math.imul; return w(a, b) }'],
  'an argument': ['const go = (w, a, b) => w(a, b); export const f = (a, b) => go((0, Math.imul), a, b)', 'const go = (w, a, b) => w(a, b); export const f = (a, b) => go(Math.imul, a, b)'],
  'the namespace': ['const { imul: w } = (0, Math); export const f = (a, b) => w(a, b)', 'const { imul: w } = Math; export const f = (a, b) => w(a, b)'],
  'a function of its own': [`${OWN}const w = (0, h); export const f = (a, b) => w(a, b) + (0, h)(b, a)`, `${OWN}const w = h; export const f = (a, b) => w(a, b) + h(b, a)`],
}
test('sequences: a builtin or a function read through a comma is called as it is by name', () => {
  agree(Object.fromEntries(Object.entries(HANDED).map(([k, [src]]) => [k, src])), [[3, 4], [-7, 123456789], [2 ** 31, 3]])
  if (onKernel()) return
  for (const [name, [src, plain]] of Object.entries(HANDED)) is(size(src), size(plain), `${name}: the plain spelling's bytes`)
})

// What a statement evaluates first runs ahead of it; everything else a sequence is stays where it stood.
const SPELLED = {
  'a return': 'export const f = (a) => { let x = 0, y = 0; return x = a + 1, y = x * 2, x + y }',
  'an if and its arms': 'export const f = (a) => { let x = 0; if (x = a, x > 2) x++, x *= 2; else x = 9, x--; return x }',
  'an else if': 'export const f = (a) => { let x = 0; if (a > 3) x = 1; else if (x = a, x > 1) x += 5, x *= 2; return x }',
  'a throw': 'export const f = (a) => { let n = 0; try { throw n = 3, a } catch (e) { return n + e } }',
  'a switch, its clauses': 'export const f = (a) => { let n = 0; switch (n = a, n & 3) { case 0: n++, n *= 3; break; case 1: n = 7, n++; default: n += 2, n += 3 } return n }',
  'a labelled block': 'export const f = (a) => { let n = 0; L: { n = 2, n += a; if (a) break L; n = 9, n++ } return n }',
  'loops': 'export const f = (a) => { let n = 0, i, j; for (i = 0, j = 9; i < j; i++, j--) n += i, n ^= j; while (n = n - 3, n > 5) n--, n--; do n++, n++; while (n < 20); return n }',
  'a loop\'s head': 'export const f = (a) => { let n = 0, i = 7, j; for (n = a, n++, i = 0, j = 9; i < j; i++, j--) n += i; for (n *= 2, i = i * 10; i < 95; i++) n ^= i; for ((n--, i = n); i > 3; i = i >> 1) n++; for (n++, j--; j > 0; j -= 3) n += j; return n * 1000 + i * 10 + j }',
  'a labelled loop\'s head': 'export const f = (a) => { let n = 0, i, j; L: for (n = a, i = 0; i < 5; i++) { M: for (n++, j = 0; j < 5; j++) { if (j == a) continue L; if (i == 3) break L; if (n > 40) break M; n += j } n ^= 1 } return n * 100 + i * 10 + j }',
  'the head of a loop that is an arm': 'export const f = (a) => { let n = 0, i = 1; if (a > 1) for (n = a, i = 0; i < 3; i++) n += i; else for (n = 5, i = a; i < 9; i += 2) n -= i; do for (n++, i = 0; i < 2; i++) n *= 2; while (n > 0 && n < 50); return n * 10 + i }',
  'a loop\'s head of declarations': 'export const f = (a) => { let n = 0; for (var i = (n = a, n + 1), k = (n++, n); i < 9; i++) n += k; for (let j = (n++, 0), m = n; j < 3; j++) n += m; return n * 10 + i + k }',
  'a method called without its receiver': 'const o = { m() { return this === undefined ? -1 : 1 } }; export const f = (a) => { let n = 0; return (0, o.m)() * 100 + (n = 4, o.m)() * 10 + n + o.m() + (0, o.m)?.() }',
  'such a call that comes first': 'const o = { m(x) { return this === undefined ? -x : x } }; export const f = (a) => { let n = 0; (n = 1, o.m)(3); const r = (n = 2, o.m)(4); return r + n }',
  'a parameter named as a namespace': 'const make = (Math) => { let n = 0; return { f: (x) => (n++, (0, Math.imul)(x, 3)) } }; const m = make({ imul() { return this === undefined ? -1 : 1 } }); export const f = (a) => m.f(a)',
  'arguments and spreads': 'const h = (a, b) => a * 10 + b; export const f = (a) => { let n = 0; return h((n = 1, n + a), (0, 7)) + h(...[(1, 2), (3, a)]) }',
  'function bodies': 'export const f = (a) => { let n = 0; const g = (x) => (n += x, n * 2), k = (x) => { n += x, n *= 2 }; k(a); return g(a) + g(1) + n }',
  'objects': 'export const f = (a) => { let n = 0; const o = (n = 2, { a, b: n }); (n = 4, { a: 1 }); return (n = 3, o).b + o.a + n }',
  'functions and objects no one reads': 'const g = () => 7; export const f = (a) => { let n = 0; n = 2, function g() { n = 9 }; ({ n: 5 }), n += a, () => 1; (function g() {}, n++); return n + g() }',
  'new': 'class A { constructor(x) { this.x = x } } export const f = (a) => { let n = 0; return new (0, A)(a).x + new (n = 1, A)(4).x + n }',
  'a choice': 'export const f = (a) => { let n = 0; const r = (n = a, n > 2) ? (n++, n) : (n--, n); (n = a, n > 2) && (n = 7, n++); return r * 10 + n }',
  'an element\'s assignment': 'export const f = (a) => { let n = 0; const t = [1, 2, 3]; t[(n = 1, n)] = (n = 2, a); let q; q = (n++, t[1] + n); return q * 100 + t[1] + n }',
  'a class': 'class A { x = (1, 2); static y = (3, 4); get z() { let n; return n = 5, n + this.x } m(a) { return a = (1, a), a + A.y } } export const f = (a) => { const o = new A(); return o.z * 100 + o.m(a) }',
  'a list and a template': 'export const f = (a) => { let n = 0; const t = [(n = 1, n), n = 2, (n, 3)]; return t[0] + t[1] * 10 + t[2] * 100 + [a, (0, n)].length + `${n = 1, n + a}|${(2, n)}`.length }',
}
test('sequences: the operands ahead of the last run where they ran', () => agree(SPELLED, [[0], [1], [2], [5]]))

const BODY = 'let n = p; const step = (x) => { n = n + x | 0; return n }; ', MADE = '{ f: step, g: () => n }'
const FACTORY = `(p) => { ${BODY}return ${MADE} }`, ONCE = `const make = ${FACTORY}; const M = make(3); export const f = (x) => M.f(x)`
// (each as large as the module that spells the name twice)
const NAMED = {
  'a parameter of the name': `const e = ${FACTORY}; const M = e(3); export const f = (e) => M.f(e)`,
  'an arrow declared beside others': `const z = 1, e = ${FACTORY}, y = 2; const M = e(3); export const f = (e) => M.f(e)`,
}
const SCOPES = {
  'a let of the name': `const e = ${FACTORY}; const M = e(3); export const f = (x) => { let e = x; { const e = 4; x += e } return M.f(e) + x }`,
  'a var of the name': `function e(p) { ${BODY}return ${MADE} } const M = e(3); export const f = (x) => { if (x) { var e = x } return M.f(e | 0) + x }`,
  'a function of the name': `function e(p) { ${BODY}return ${MADE} } const M = e(3); export const f = (x) => { function e(y) { return y + 1 } return M.f(e(x)) }`,
  'loops of the name': `function e(p) { ${BODY}return ${MADE} } const M = e(3); export const f = (x) => { let s = 0; for (let e = 0; e < x; e++) s += M.f(e); for (const e of [1, 2]) s += e; return s }`,
  'a caught error of the name': `function e(p) { ${BODY}return ${MADE} } const M = e(3); export const f = (x) => { try { throw x } catch (e) { return M.f(e) } }`,
  'called twice': `function e(p) { ${BODY}return ${MADE} } const M = e(3), N = e(4); export const f = (x) => M.f(x) * 10 + N.f(x)`,
  'called by itself': `function e(p) { ${BODY}return { f: step, h: () => e(1) } } const M = e(3); export const f = (x) => M.f(x) + M.h().f(1)`,
  'called again by a function': `function e(p) { ${BODY}return ${MADE} } const M = e(3); export const f = (x) => M.f(x) + e(x).f(1)`,
  'a call that ends a sequence': `const log = []; const e = ${FACTORY}; const M = (log.push(1), log.push(2), e(3)); export const f = (x) => M.f(x) + log.length`,
  'a call within one': `const log = []; const e = ${FACTORY}; let M; const q = (log.push(1), M = e(3), 7); export const f = (x) => M.f(x) + log.length + q`,
  'a return of one': `const M = (function (A) { const g = [0, 0]; return g[0] = 6, g[1] = 1, function (A) { let n = A.k; return { f: (x) => (n += x, n + g[0]) } }(A) })({ k: 5 }); export const f = (x) => M.f(x)`,
}
// (a sloppy function expression's own name takes no write and says nothing; a strict one's throws)
test('sequences: a text behind a comma is no directive', () => {
  for (const [head, want] of [['0, "use strict";', 6], ['("use strict");', 6], ['a, "use strict";', 6]])
    is(run(`export let g = (x) => { const h = function q(a) { ${head} if (a > 5) return 0; q = 1; return a + 5 }; return h(x) }`).g(1), want, head)
  throws(() => run('export let g = (x) => { const h = function q(a) { "use strict"; if (a > 5) return 0; q = 1; return a + 5 }; return h(x) }').g(1), /immutable function name/)
})

test('run once: a call counts where the name is the module\'s, wherever another scope takes it', () => {
  agree({ ...NAMED, ...SCOPES }, [[1], [2], [5]])
  if (onKernel()) return
  for (const [name, src] of Object.entries(NAMED)) is(size(src), size(ONCE), `${name}: the bytes of a name the module spells twice`)
})

const CALL = 'const M = make(3); export const f = (x) => M.f(x)'
// Each graph with whether the factory comes to its caller: then it is as large as one module that declares it.
const GRAPHS = {
  'a const': [`import { make } from './b.js'; ${CALL}`, { 'b.js': `export const make = ${FACTORY}` }, ONCE],
  'a function under another name': [`import { mk as make } from './b.js'; ${CALL}`, { 'b.js': `export function mk(p) { ${BODY}return ${MADE} }` }, ONCE],
  'a list': [`import { mk as make } from './b.js'; ${CALL}`, { 'b.js': `const e = ${FACTORY}, z = 1; export { e as mk, z }` }, ONCE],
  'the default': [`import make from './b.js'; ${CALL}`, { 'b.js': `export default function (p) { ${BODY}return ${MADE} }` }, ONCE],
  'the default beside a name': [`import make, { k } from './b.js'; const M = make(k); export const f = (x) => M.f(x)`, { 'b.js': `const e = ${FACTORY}; export default e; export const k = 3` }, ONCE],
  'in a sequence': [`import { make } from './b.js'; const M = (0, make(3)); export const f = (x) => M.f(x)`, { 'b.js': `export const make = ${FACTORY}` }, ONCE],
  'a factory that calls another\'s': [`import { outer } from './b.js'; const M = outer(3); export const f = (x) => M.f(x)`,
    { 'b.js': `import { inner } from './c.js'; export const outer = (p) => { const i = inner(p + 1); let c = 0; return { f: (x) => (c++, i.f(x) * 10 + c) } }`, 'c.js': `const k = 4; export const inner = (p) => { let n = p * k; return { f: (x) => n += x } }` },
    `const k = 4; const inner = (p) => { let n = p * k; return { f: (x) => n += x } }; const outer = (p) => { const i = inner(p + 1); let c = 0; return { f: (x) => (c++, i.f(x) * 10 + c) } }; const M = outer(3); export const f = (x) => M.f(x)`],
  'names of its module': [`import { make } from './b.js'; const T = 7, seen = 2; const M = make(3); export const f = (x) => M.f(x) * T + seen`,
    { 'b.js': `const T = new Int32Array([1, 2, 3, 4]); let seen = 0; const mark = (v) => { seen += v; return seen }; export const make = (p) => { let n = p; return { f: (x) => (n += T[x & 3] + mark(x), n * 10 + seen) } }` }],
  'names its module imports': [`import { make } from './b.js'; ${CALL}`, { 'b.js': `import { T as K } from './c.js'; import * as ns from './c.js'; export const make = (p) => { let n = p; return { f: (x) => (n += K[x & 3] + ns.k, n) } }`, 'c.js': `export const T = [1, 2, 3, 4]; export const k = 9` }],
  'an object both hold': [`import { make, box } from './b.js'; const M = make(3); box.v = 5; export const f = (x) => M.f(x) + box.v`, { 'b.js': `export const box = { v: 1 }; export const make = (p) => { let n = p; return { f: (x) => (box.v += x, n += box.v) } }` }],
  'effects in their order': [`import './c.js'; import { make } from './b.js'; import { log } from './c.js'; log.push(3); const M = make(log.push(4)); export const f = (x) => M.f(x) * 1000 + log.join('').length * 100 + log[2]`,
    { 'b.js': `import { log } from './c.js'; log.push(1); export const make = (p) => { log.push(7); let n = p; return { f: (x) => (log.push(x), n += x) } }; log.push(2)`, 'c.js': `export const log = [0]` }],
  'it writes its module': [`import { make, seen } from './b.js'; const M = make(3); export const f = (x) => M.f(x) * 100 + seen`, { 'b.js': `export let seen = 0; export const make = (p) => { let n = p; return { f: (x) => (seen++, n += x) } }` }],
  'called twice': [`import { make } from './b.js'; const M = make(3), N = make(4); export const f = (x) => M.f(x) * 100 + N.f(x)`, { 'b.js': `export const make = ${FACTORY}` }],
  'called in a function': [`import { make } from './b.js'; const go = (x) => make(3).f(x); export const f = (x) => go(x) + go(1)`, { 'b.js': `export const make = ${FACTORY}` }],
  'two importers': [`import { make } from './b.js'; import { q } from './c.js'; const M = make(3); export const f = (x) => M.f(x) * 100 + q(x)`, { 'b.js': `export const make = ${FACTORY}`, 'c.js': `import { make } from './b.js'; const M = make(5); export const q = (x) => M.f(x)` }],
  'a namespace beside it': [`import { make } from './b.js'; import * as b from './b.js'; const M = make(3); export const f = (x) => M.f(x) * 100 + b.make(1).f(x)`, { 'b.js': `export const make = ${FACTORY}` }],
  're-exported': [`import { make } from './c.js'; ${CALL}`, { 'b.js': `export const make = ${FACTORY}`, 'c.js': `export { make } from './b.js'` }],
  'exported on': [`import { make } from './b.js'; export { make }; ${CALL}`, { 'b.js': `export const make = ${FACTORY}` }],
  'recursive': [`import { make } from './b.js'; const M = make(3); export const f = (x) => M.f(x) + M.h().f(1)`, { 'b.js': `export const make = (p) => { ${BODY}return { f: step, h: () => make(1) } }` }],
  'a name of the language\'s taken': [`import { make } from './b.js'; const Math = { imul: () => 5 }; const M = make(3); export const f = (x) => M.f(x) + Math.imul()`, { 'b.js': `export const make = (p) => { let n = p; return { f: (x) => n = Math.imul(n, x) } }` }],
}
// each graph's files in a directory of their own: Node caches a module by its path
const scratch = mkdtempSync(join(tmpdir(), 'jz-once-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))
const node = async (dir, at, entry, files) => {
  mkdirSync(join(scratch, dir), { recursive: true })
  // (an evaluation of its own a configuration: a query of Node's cache)
  for (const [name, src] of Object.entries({ ...files, [`main.js`]: entry })) writeFileSync(join(scratch, dir, name.replace('.js', `${at}.mjs`)), src.replace(/'\.\/(\w+)\.js'/g, `'./$1${at}.mjs'`))
  return import(pathToFileURL(join(scratch, dir, `main${at}.mjs`)))
}
test('run once: a factory one module exports and another calls once', async () => {
  let dir = 0
  for (const [name, [entry, files, alone]] of Object.entries(GRAPHS)) {
    const modules = Object.fromEntries(Object.entries(files).map(([k, v]) => [`./${k}`, v]))
    dir++
    for (const [at, optimize] of levels(0, 2, 'size', 'speed').entries()) {
      const want = await node(`${dir}`, at, entry, files), got = jz(entry, { modules, optimize }).exports
      for (const x of [1, 2, 5]) is(got.f(x), want.f(x), `${name}: f(${x}) at ${optimize}`)
    }
    if (alone && !onKernel()) is(size(entry, { modules }), size(alone), `${name}: the bytes of one module that declares it`)
  }
})
test('run once: a module reached by import() keeps its factory', () => {
  if (onKernel()) return
  const modules = { './b.js': `export const make = ${FACTORY}` }
  ok(compile(`import { make } from './b.js'; ${CALL}; export const g = async () => { const b = await import('./b.js'); return b.make(1).f(2) }`, { modules }).length > 0, 'the module still exports it')
})
