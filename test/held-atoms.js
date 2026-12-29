// A name that holds null, undefined or a truth value for good is read as that literal (src/compile/plan/held-atoms.js):
// a program that names its missing value (`const NO_TASK = null`) tests for null as one that writes `null` does.
// Every answer is Node's.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { jz, oracle, wat, funcWat } from './util.js'

const LIST = (decl, none, inside = '') => `${decl}
  class P { constructor(link) { this.link = link } }
  export let f = (n) => { ${inside}; let p = ${none}, c = 0; for (let i = 0; i < n; i++) p = new P(p); while (${none} !== p) { c++; p = p.link } return c }`

test('held atoms: a name for null is tested as null is', () => {
  const forms = {
    const: LIST('const NO = null', 'NO'), var: LIST('var NO = null', 'NO'), let: LIST('let NO = null', 'NO'),
    alias: LIST('const A = null; const NO = A', 'NO'), field: LIST('const K = { NO: null, n: 1 }', 'K.NO'), local: LIST('', 'NO', 'const NO = null'),
    late: LIST('let NO; NO = null', 'NO'), undefined: LIST('const NO = undefined', 'NO'),
  }
  for (const optimize of levels(2, 'speed')) {
    for (const [name, src] of Object.entries(forms)) {
      ok(!/call \$__eq/.test(funcWat(wat(src, { optimize }), 'f')), `${name} at ${optimize}: no comparison by the runtime`)
      is(jz(src, { optimize }).exports.f(5), 5, `${name} at ${optimize}`)
    }
    // what a function gives another value, or the host may, keeps its name
    const moved = jz(LIST('let NO = null; export let set = (v) => { NO = v }', 'NO'), { optimize }).exports
    is([moved.f(3), moved.set(undefined), moved.f(3)], [3, undefined, 3], `a name a function writes, at ${optimize}`)
  }
})

// The name in each place a value is read, held for good or not, against each value it may be compared with.
const VALUES = "null, undefined, false, true, 0, 1, '', 'null', NaN, { a: 1 }, [1]"
const READS = (N) => [`x === ${N} ? 1 : 0`, `${N} === x ? 1 : 0`, `${N} !== x ? 1 : 0`, `x == ${N} ? 1 : 0`, `${N} != x ? 1 : 0`, `${N} && x ? 1 : 0`, `(${N} || k)`,
  `(${N} ?? k)`, `!${N} ? 1 : 0`, `typeof ${N}`, '`${' + N + '}`', `'v' + ${N}`, `Number(${N})`, N, `[k, ${N}][1]`, `({ v: ${N} }).v`, `pick(${N})`, `def(undefined, k)`,
  `(() => ${N})()`, `[x, ${N}].filter((e) => e === ${N}).length`, `(${N} ? 3 : 4)`, `sw(x, ${N})`, `(${N} < 1 ? 1 : 0)`, `JSON.stringify({ v: ${N} })`]
const DECLS = {
  const: (l) => [`const NO = ${l}`, 'NO'], var: (l) => [`var NO = ${l}`, 'NO'], alias: (l) => [`const A = ${l}\nconst NO = A`, 'NO'], field: (l) => [`const K = { NO: ${l}, n: 1 }`, 'K.NO'],
  local: (l) => ['', 'NO', `const NO = ${l}`], late: (l) => [`let NO\nNO = ${l}`, 'NO'], shadowed: (l) => [`const NO = ${l}\nconst other = (NO) => NO === 3`, 'NO', 'if (other(k)) k = k'],
  'written by another': (l) => [`let NO = ${l}\nexport let set = (v) => { NO = v }`, 'NO'], 'written here': (l) => [`let NO = ${l}\nconst put = (v) => { NO = v }`, 'NO', 'if (k === 7) put(5)'],
}

test('held atoms: such a name answers as its value wherever it is read', () => {
  for (const [name, make] of Object.entries(DECLS)) for (const lit of ['null', 'undefined', 'true', 'false']) {
    const [mod, N, inside = ''] = make(lit)
    const src = `${mod}
      const pick = (v) => v === null ? 'n' : v === undefined ? 'u' : v
      const def = (a = ${inside ? lit : N}, b) => a === ${lit} ? b : -1
      const sw = (x, n) => { switch (x) { case n: return 'hit'; case 0: return 'zero'; default: return 'no' } }
      const vals = [${VALUES}]
      export let f = (k) => { ${inside}; const out = []; for (let i = 0; i < vals.length; i++) { const x = vals[i]; out.push(${READS(N).join(', ')}) } return out }`
    // (one of the names is written by a call: each level's module beside a host's of its own)
    for (const optimize of levels(0, 2, 3)) { const want = oracle(src).f, { f } = jz(src, { optimize }).exports; for (const k of [3, 0, 7]) is(f(k), want(k), `${name}, ${lit}, ${k} at ${optimize}`) }
  }
})

test('held atoms: a name read before it is given its value is missing there', () => {
  const programs = [
    `const seen = []\nconst look = () => { seen.push(NO === undefined ? 'u' : NO === null ? 'n' : 'x') }\nlook()\nvar NO = null\nlook()\nexport let f = (k) => { look(); return seen.join() + k }`,
    `export let f = (k) => { const look = () => NO === undefined ? 'u' : 'n'; const a = look(); var NO = null; return a + look() + k }`,
    `export let f = (k) => { let NO; if (k > 2) NO = null; return NO === undefined ? 1 : 2 }`,
    `const NO = null\nexport let f = (k) => { const g = (NO) => NO === null ? 1 : 2; try { throw k } catch (NO) { return NO === null ? 0 : NO * 10 + g(k) } }`,
  ]
  for (const src of programs) for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(3), oracle(src).f(3), `${src.slice(0, 40)} at ${optimize}`)
})
