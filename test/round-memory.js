// A round that keeps nothing gives its memory back, wherever it stands: in a loop of a closure held as a value, in a
// loop round a `try`, in the callback of a builtin that walks. The frame census (compile/analyze/frame-effects.js)
// proves it of a closure's body as of a function's: the closure has a frame that restores the heap's top as it returns
// (optimize/arena-rewind.js), its loops restore it at each round, and a callback run in the walk that calls it is a
// round of its own (module/array/callback.js `roundFrame`, optimize/loop-rewind.js). Each stood in the heap till the
// call ended: 64 MB for 200,000 rounds of a few objects. What a round keeps is test/callback-rounds-population.js's.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, stressed } from './_matrix.js'
import { jz, oracle } from './util.js'

const PRE = `class P { constructor(x) { this.x = x; this.t = [x, x + 1] } }
const made = (i) => { const p = new P(i); return p.x + p.t.length }
`
const FEW = 3000, MANY = 60000, SLACK = 1 << 20
// The rounds of MANY take what those of FEW took, beside the `own` bytes a round of the list walked takes.
const still = (name, src, own = 0) => {
  const want = oracle(src)
  for (const optimize of levels(2, 3, 'speed')) {
    const { exports, memory } = jz(src, { optimize })
    is(exports.f(FEW), want.f(FEW), `${name}, O${optimize}: f(${FEW})`)
    const few = memory.buffer.byteLength
    is(exports.f(MANY), want.f(MANY), `${name}, O${optimize}: f(${MANY})`)
    // (under the stress form a walk stands at every chance, and what it lays above the heap grows the memory)
    if (!stressed()) ok(memory.buffer.byteLength - few <= own * MANY + SLACK, `${name}, O${optimize}: ${MANY} rounds grow ${memory.buffer.byteLength - few} bytes`)
  }
}

const BODY = {
  'an object': 'const p = new P(i); s += p.x + p.t.length', 'an array that grows': 'const a = []; for (let j = 0; j < 9; j++) a.push(i + j); s += a.length',
  'a text': "const t = 'a longer text ' + i; s += t.length", 'a call that makes': 's += made(i)',
}
const rounds = b => `let s = 0; for (let i = 0; i < n; i++) { ${b} } return s`
const PLACE = {
  'a held closure': b => `const H = [(n) => { ${rounds(b)} }, (n) => { let s = 1; for (let i = 0; i < n; i++) s += i & 1; return s }]; export const f = (n) => H[n > 1 ? 0 : 1](n)`,
  'a loop round a try': b => `export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) { try { ${b}; if (i % 1000 === 7) throw i } catch (e) { s -= e } } return s }`,
  'a closure called each round': b => `const G = [(i) => { let s = 0; ${b}; return s }, (i) => i]; export const f = (n) => { let r = 0; for (let k = 0; k < n; k++) r += G[k % 9 === 8 ? 1 : 0](k); return r }`,
}
for (const [place, at] of Object.entries(PLACE)) test(`round memory: ${place} that keeps nothing runs in the memory of a round`, () => {
  for (const [name, b] of Object.entries(BODY)) still(`${place}, ${name}`, PRE + at(b))
})

const C = "const p = new P(i), t = 'a longer text ' + i;", V = 'p.x + p.t.length + t.length'
const WALK = {
  forEach: `R.forEach((v, i) => { ${C} s += ${V} })`, map: `s += R.map((v, i) => { ${C} return ${V} }).length`, filter: `s += R.filter((v, i) => { ${C} return ${V} > 40 }).length`,
  reduce: `s += R.reduce((a, v, i) => { ${C} return a + ${V} }, 0)`, reduceRight: `s += R.reduceRight((a, v, i) => { ${C} return a + ${V} }, 0)`,
  some: `s += R.some((v, i) => { ${C} return ${V} < 0 }) ? 1 : 0`, every: `s += R.every((v, i) => { ${C} return ${V} > 0 }) ? 1 : 0`,
  find: `s += R.find((v, i) => { ${C} return ${V} < 0 }) === undefined ? 1 : 0`, findIndex: `s += R.findIndex((v, i) => { ${C} return ${V} < 0 })`,
  findLast: `s += R.findLast((v, i) => { ${C} return ${V} < 0 }) === undefined ? 1 : 0`, findLastIndex: `s += R.findLastIndex((v, i) => { ${C} return ${V} < 0 })`,
  sort: `s += R.sort((x, y) => { const i = x | 0; ${C} return x - y + ${V} * 0 })[0]`,
}
const LISTS = { 'an array': 'new Array(n).fill(0)', 'a typed array': 'new Float64Array(n)' }
// (a list of the walk's own, and the one `map` and `filter` answer, `sort` a copy to merge into: four words an element at most)
for (const [list, make] of Object.entries(LISTS)) test(`round memory: a callback over ${list} that keeps nothing gives back each round`, () => {
  for (const [name, e] of Object.entries(WALK)) still(`${name} over ${list}`, `${PRE}export const f = (n) => { const R = ${make}; let s = 0; ${e}; return s }`, 40)
})

test('round memory: a callback over what is no array gives back each round', () => {
  const over = (make, e) => `${PRE}export const f = (n) => { ${make} let s = 0; ${e}; return s }`
  still('Array.from', over('', `s += Array.from({ length: n }, (v, i) => { ${C} return ${V} }).length`), 40)
  still('flatMap', over('const R = new Array(n).fill(0);', `s += R.flatMap((v, i) => { ${C} return ${V} }).length`), 60)
  still('Map.forEach', over('const M = new Map(); for (let i = 0; i < n; i++) M.set(i, i);', `M.forEach((v, i) => { ${C} s += ${V} })`), 120)
  still('Set.forEach', over('const Z = new Set(); for (let i = 0; i < n; i++) Z.add(i);', `Z.forEach((i) => { ${C} s += ${V} })`), 120)
})

test('round memory: what a comparator keeps of a round stands after the sort', () => {
  // (how often a sort calls its comparator is the engine's own: what is read back is that the kept ones are whole)
  const src = `${PRE}let G = null; const A = [], D = { v: null }
    export const f = (n) => { const R = []; for (let i = 0; i < n; i++) R.push((i * 7919) % n)
      let c = null
      const S = R.slice().sort((x, y) => { const p = new P(x), t = 'a longer text ' + y; if (x % 5 === 3) G = p; if (y % 5 === 2) D.v = p; if (x === 4) c = [p, t]; if (A.length < 20) A.push(p.t); return p.x - y + t.length * 0 })
      const after = []; for (let i = 0; i < 200; i++) after.push([i, i, i, i, i, i], 'filler ' + i)
      return S.every((v, i) => v === i) && G.t[1] === G.x + 1 && G.x % 5 === 3 && D.v.t[1] === D.v.x + 1 && c[0].x === 4 && c[0].t[1] === 5 && c[1].startsWith('a longer text ') && A.length === 20 && A.every(t => t[1] === t[0] + 1) && after.length === 400 }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) for (const n of [40, 300]) is(jz(src, { optimize }).exports.f(n), true, `O${optimize}: f(${n})`)
})
