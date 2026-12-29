// A round that keeps nothing gives its memory back, wherever it stands: in a loop of a closure held as a value, in a
// loop round a `try`, in the callback of a builtin that walks. The frame census (compile/analyze/frame-effects.js)
// proves it of a closure's body as of a function's: the closure has a frame that restores the heap's top as it returns
// (optimize/arena-rewind.js), its loops restore it at each round, and a callback run in the walk that calls it is a
// round of its own (module/array/callback.js `roundFrame`, optimize/loop-rewind.js). Each stood in the heap till the
// call ended: 64 MB for 200,000 rounds of a few objects. What a round keeps is test/callback-rounds-population.js's.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel, stressed } from './_matrix.js'
import { agree, funcWat, jz, oracle, wat } from './util.js'

const PRE = `class P { constructor(x) { this.x = x; this.t = [x, x + 1] } }
const made = (i) => { const p = new P(i); return p.x + p.t.length }
`
const FEW = 3000, MANY = 60000, SLACK = 1 << 20
// The rounds of MANY take what those of FEW took, beside the `own` bytes a round of the list walked takes.
const still = (name, src, own = 0) => {
  for (const optimize of levels(2, 3, 'speed')) {
    // (a program may keep state between its calls: each level has an oracle of its own)
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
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

test('round memory: a table the round makes, a store beside elements and what a held closure hands out go with the round', () => {
  const over = (e, pre = '') => `${PRE}${pre}export const f = (n) => { const R = new Array(n).fill(0); let s = n * 0; ${e}; return s }`
  const loop = (b, pre = '') => `${PRE}${pre}export const f = (n) => { ${rounds(b)} }`
  // (a dictionary of the callback's own is one table, reused, as a loop's is)
  still('a dictionary a callback fills', over("R.forEach((v, i) => { const d = {}; d['a longer key ' + i] = i; d['k' + i % 5] = v; s += d['a longer key ' + i] })"), 40)
  still('a dictionary a nested callback fills', over("R.forEach((v, i) => { [1, 2].forEach(w => { const d = {}; d['a longer key ' + i] = w; s += d['a longer key ' + i] }) })"), 40)
  // (a key that is a text files a member beside a typed array's elements, wherever the array was made)
  still('a typed array older than the round, stored under a key that may be a text', loop('const p = new P(i); T[K[i % 3]] = p.x; s += p.t.length + T[1]', "const T = new Float64Array(4), K = ['x', '1', 'y']\n"))
  for (const [name, of] of Object.entries({ 'under a name': '(i) => { const p = new P(i); return p }', 'as made': '(i) => new P(i)', 'written once more': '(i) => { const p = new P(i); p.x = p.t; return p }' }))
    still(`an object a held closure hands out, ${name}`, loop('const p = H[i & 1](i); s += p.t.length + p.t[0]', `const H = [${of}, (i) => new P(i + 1)]\n`))
})

// A member beside an array's elements or a record's slots, a key taken away, a layout JSON.parse meets stand in tables of the
// runtime's own, longer than the round: such a round is given back once the tables let go of it (a compaction), not outright.
test('round memory: what the runtime files beside a value made in the round goes with it', () => {
  const FILED = {
    'a member of an array': 'const a = [i]; a.foo = i; s += a.foo', 'a member of an array by a key': 'const a = [3, 1, 2]; a[K[i % 3]] = i; s += a.length + a[1]',
    'a member of a record by a key': 'const o = { a: i }; o[K[i % 3]] = i; s += o.a + (o.two ?? 1)', 'a member taken away': 'const o = { a: i, b: 2 }; delete o.a; s += o.b + (o.a ?? 5)',
    'keys of a list': "const a = []; for (const k of ['1', '0', 'x']) a[k] = i; s += a.length + a.x", 'an index no array has': 'const a = [i, 2]; a[i % 3 - 1] = 7; s += a.length + (a[-1] ?? 0)',
    'half an index': 'const a = [i, 2]; a[(i % 3) / 2] = 7; s += a.length + (a[0.5] ?? 0)', 'a text parsed': `const o = JSON.parse('{"a":' + i + ',"b' + i % 3 + '":2}'); s += o.a + (o.b1 ?? 0)`,
  }
  for (const [name, b] of Object.entries(FILED)) still(name, `const K = ['zero', '1', 'two']\nexport const f = (n) => { ${rounds(b)} }`)
})

// `for (k in d)` reads the list of keys it made back by the table's address, while the caches' epoch stands: a round that
// gives its memory back gives the list back, and moves the epoch, whichever way it gives it back (the whole population is
// test/listed-tables-population.js).
test('round memory: a table listed in one round and another in the next are each listed by their own keys', () => {
  const MK = "const mk = (r, n) => { const d = {}; for (let i = 0; i < n; i++) d['k' + (i + r * n)] = i + 1; return d }\n", KEPT = 'const kept = []\n'
  const own = "const d = {}; for (let i = 0; i < n; i++) d['k' + (i + r * n)] = i + 1;", list = 'for (const k in d) s += d[k];', hand = 'if (r % 4 === 3) kept.push({ r, n });'
  const LISTED = {
    'outright, a literal filled': `export const f = (n) => { let s = 0; for (let r = 0; r < 5; r++) { ${own} ${list} } return s }`,
    'outright, a copy': `${MK}export const f = (n) => { let s = 0; for (let r = 0; r < 5; r++) { const d = { ...mk(r, n) }; ${list} } return s }`,
    'outright, an older one': `${MK}export const f = (n) => { const d = mk(0, n); let s = 0; for (let r = 0; r < 6; r++) { const t = []; for (let i = 0; i < n * (r + 1); i++) t.push({ a: i, b: r }); ${list} s += t[n - 1].a } return s }`,
    'a callback': `export const f = (n) => { let s = 0; const R = [0, 1, 2, 3, n]; R.forEach((r) => { ${own} ${list} }); return s }`,
    'by the flag': `${KEPT}export const f = (n) => { let s = 0; for (let r = 0; r < 6; r++) { const t = []; for (let i = 0; i < 9000; i++) t.push({ a: i, b: r }); ${own} ${list} ${hand} s += t[r].a } return s + kept.length }`,
    'by the flag, an older one': `${MK}${KEPT}export const f = (n) => { const d = mk(0, n); let s = 0; for (let r = 0; r < 6; r++) { const t = []; for (let i = 0; i < 3000 + 700 * r; i++) t.push({ a: i, b: r }); ${list} ${hand} s += t[r].a } return s + kept.length }`,
  }
  for (const [name, src] of Object.entries(LISTED)) for (const optimize of levels(0, 2, 'size', 'speed')) {
    const js = oracle(src), { exports } = jz(src, { optimize })
    for (const n of [3, 40]) is(exports.f(n), js.f(n), `${name}, O${optimize}: f(${n})`)
  }
  // An object given a member keeps the list at the loop itself, beside the epoch it was made in. Under WASI nothing the function calls
  // moves that epoch, and optimize/globals.js read it once, at the function's entry: the moves come at link (effects.js FRAME_STATE).
  const src = `const D = { a: 1, b: 2 }\nexport const put = (k, v) => { D[k] = v }
    export const f = (n) => { let s = 0; for (let r = 0; r < 6; r++) { const t = new Float64Array(n * (r + 1)).fill(r + 0.5); for (const k in D) s += k.length * 10; s += t[n - 1] } return s }`
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const js = oracle(src), { exports } = jz(src, { optimize, host: 'wasi' })
    for (const e of [js, exports]) { e.put('longer', 5); e.put('ab', 7) }
    for (const n of [3, 40]) is(exports.f(n), js.f(n), `an object given members, O${optimize}: f(${n})`)
  }
})

// An array filled by a count is given back with its round by the heap's top alone; one filled under a key that may be no
// index, a member beside its elements, waits for the runtime's table (`$lrw…` marks the first, emitted where the census says so).
test('round memory: an array filled at an index is given back outright, one under any key is not', () => {
  const fill = (b, pre = '') => `${pre}export const f = (n, m) => { let s = 0; for (let r = 0; r < m; r++) { const a = []; ${b}; s += a.length } return s }`
  const outright = (src) => /\$[^\s)]*lrw\d/.test(funcWat(wat(src, { optimize: { level: 2, watr: false } }), 'f'))
  const INDEX = {
    'a count': 'for (let i = 0; i < n; i++) a[i] = i * r', 'a count to a constant': 'for (let i = 0; i < 12; i++) a[i] = i * r', 'every second': 'for (let i = 0; i < n; i += 2) a[i] = i * r',
    'downward': 'for (let i = 11; i >= 0; i--) a[i] = i * r', 'the next one': 'for (let i = 0; i < n; i++) a[i + 1] = i * r', 'the one before': 'for (let i = 1; i < n; i++) a[i - 1] = i * r',
    'the outer count': 'a[r] = 1', 'a remainder': 'a[r % 12] = 1', 'a third, floored': 'a[Math.floor(r / 3)] = 1', 'a third by a word': 'a[(r / 3) | 0] = 1', 'a third unsigned': 'a[(r / 3) >>> 0] = 1',
    'its own length': 'for (let i = 0; i < 9; i++) a[a.length] = i * r', 'a second count': 'let d = 0; for (let i = 0; i < n; i++) if (i & 1) a[d++] = i * r', 'a copy of a count': 'let d = 0; for (let i = 0; i < n; i++) { const at = d; if (i & 1) { a[at] = i; d += 1 } }',
  }
  const ANY = { 'a parameter': ['a[n] = 1'], 'a field': ['for (let i = 0; i < 40; i++) a[ps[i].d] = 1', 'const ps = []; for (let i = 0; i < 40; i++) ps.push({ d: i % 12 - 0.5, w: i })\n'], 'a count below 0': ['for (let i = -2; i < n; i++) a[i] = i * r'], 'a half': ['a[r / 2] = 1'], 'no number': ['a[0 / 0] = 1; s += a[0 / 0]'], 'no number, made there': ['const z = r - r; a[z / z] = 1; s += a[z / z]'] }
  if (!onKernel()) {
    for (const [name, b] of Object.entries(INDEX)) ok(outright(fill(b)), `${name}: outright`)
    for (const [name, [b, pre]] of Object.entries(ANY)) ok(!outright(fill(b, pre)), `${name}: not outright`)
  }
  for (const [name, [b, pre]] of [...Object.entries(INDEX).map(([k, b]) => [k, [b]]), ...Object.entries(ANY)]) for (const n of [0, 5, 12, -1, 0.5]) agree(fill(b, pre), 'f', [n, 40], undefined, `${name} of ${n}`)
  // From 2 ** 32 - 1 a Number names a property, however the loop comes to it: what the round holds there is the array's own.
  const FAR = {
    'a count from past it': ['for (let i = 4294967290; i < 4294967300; i++) if (i > 4294967294) a[i] = i', 4294967297], 'a sum past it': ['for (let i = 0; i < 12; i++) a[i % 8 + 4294967296] = i', 4294967297],
    'a product over again': ['let p = 5; for (let i = 0; i < 8; i++) { if (p > 4294967295) a[p] = i; p = p * 100 }', 50000000000], 'the same by a constant': ['let p = 5; for (let i = 0; i < 8; i++) { if (p > 4294967295) a[p] = i; const q = p * 100; p = q }', 50000000000],
    'a sum of two over again': ['let p = 1, q = 1; for (let i = 0; i < 50; i++) { if (p > 4294967295) a[p] = i; const t = p + q; p = q; q = t }', 4807526976], 'all ones': ['for (let i = 0; i < 2; i++) a[(i - 1) >>> 0] = 7', 4294967295],
  }
  for (const [name, [b, at]] of Object.entries(FAR)) for (const optimize of [2, 'size', 'speed'])
    agree(`export const f = (m) => { let s = 0; for (let r = 0; r < m; r++) { const a = [1]; ${b}; s += a.length + (a[${at}] ?? 0.5) } return s }`, 'f', [40], { optimize }, `${name} at ${optimize}`)
})
