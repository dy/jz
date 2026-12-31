import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, compileInProcess, funcWat, jzWat, wat } from './util.js'
import parseWat from 'watr/parse'
import { walk } from '../scripts/wat-probe.mjs'
import { cseLoads } from '../src/compile/cse-load.js'

const kernel = `const a = [1, 2, 3], out = new Float64Array(3)
export const f = (n) => {
  let s = 0
  for (let i = 0; i < n; i++) {
    out[0] = a[0] + a[1]
    out[1] = a[1] + a[2]
    out[2] = a[2] + a[0]
    s += out[0] + out[1] + out[2]
    a[0] = s * 0.001
  }
  return s
}`

test('array load cse: plain numeric elements survive writes to typed storage', () => {
  for (const optimize of levels(0, 2, 3)) agree(kernel, 'f', [7], { optimize })
  if (belowOpt(2)) return
  const loads = loadCSE => {
    // The reads alone: no store forwarded, and `out` kept in memory (a static array
    // only constants index is registers, and so is a Float64Array's constant-index
    // element a loop stores numbers into, which leaves the plain reads to any CSE);
    // nor shared once lowered, by the addresses the two arrays stand at (reuseLoads), or held
    // in locals through the loop (keepLocations).
    const text = wat(kernel, { optimize: { level: 2, loadCSE, forwardStores: false, staticScratch: false, vectorizeLaneLocal: false, promoteLoopFields: false, reuseLoads: false, keepLocations: false } })
    const counts=[]
    walk(parseWat(funcWat(text, 'f$exp', 'f')),n=>{
      if(n[0]==='loop')counts.push((JSON.stringify(n).match(/f64\.load/g)||[]).length)
    })
    return counts
  }
  const cached = loads(true)
  ok(cached.length>0,'the loop paths remain present')
  for(const count of cached)ok(count <= 6, `${count} loads in one loop: the three shared plain-array reads stay eliminated`)
  ok(cached.reduce((a,b)=>a+b,0) < loads(false).reduce((a,b)=>a+b,0), 'the shared plain-array reads are eliminated before lowering')
})

test('array load cse: aliases, resizing, misses, effects and branches retain JS answers', () => {
  const rows = [
    `const a = [2, 3], b = a; const x = a[0]; b[0] = 7; return x * 10 + a[0]`,
    `const a = [2, 3], b = a; const x = a[0]; b[1] = 7; return x * 10 + a[0]`,
    `const a = [2, 3], b = a; const x = a[0]; b.length = 0; return x + a[0]`,
    `const a = [2, 3], b = a; const x = a[0]; delete b[n - 1]; return x * 10 + (a[0] === undefined ? 1 : 0)`,
    `const a = [2, 3]; const x = a[4]; a[4] = 7; return x === undefined ? a[4] : -1`,
    `const a = [2, 3]; const x = a[0]; a.push(4, 5, 6, 7, 8); return x + a[0]`,
    `const a = [2, 3]; const bump = () => { a[0] = 7; return 1 }; return a[0] + bump() + a[0]`,
    `const a = [2, 3]; const x = a[0]; if (n) a[0] = 7; return x + a[0]`,
    `const a = [2, 3]; let b = a; const x = b[0]; b = [7, 8]; return x + b[0]`,
    `let a = [2, 3]; const b = a, x = b[0]; a = [7, 8]; return x + a[0] + b[0]`,
    `const rows = [[2, 3], [7, 8]]; const a = rows[n - 1], x = a[0]; rows[n - 1] = rows[1]; const b = rows[n - 1]; return x + a[0] + b[0]`,
    `const rows = [[2, 3]]; const a = rows[n - 1], x = a[0]; const b = rows[n - 1]; b[0] = 7; return x + a[0]`,
    `const a = [2, 3]; const x = a[0]; const b = n ? (a[0] = 7) : 3; return x + a[0] + b`,
    `const a = [2, 3]; let x = 0; if (n) x = a[0]; else x = a[0] + 1; return x + a[0]`,
    `const a = [2, 3], other = [7, 8], b = n ? a : other; const x = a[0]; b[0] = 11; return x + a[0]`,
    `const a = [2n, 3n], b = [7, 8]; const x = a[n + 2]; b[0] = 2; const y = a[n + 2]; return x === y`,
  ]
  for (const body of rows) for (const optimize of levels(0, 2, 3))
    agree(`export const f = n => { ${body} }`, 'f', [1], { optimize }, `${body} at ${optimize}`)
})

test('array load cse: a missing nested receiver still throws at the first read', () => {
  const src = `const rows = [[2, 3]], out = [0]
    export const f = i => { try { const a = rows[i]; const x = a[0]; out[0] = 7; const b = rows[i]; return x + b[0] }
    catch (e) { return e.name === 'TypeError' ? 9 : 0 } }`
  for (const optimize of levels(0, 2, 3)) { const built = jzWat(src, { optimize }); for (const i of [0, 1]) agree(built, 'f', [i]) }
})

test('array load cse: nested receivers survive distinct scratch stores and scalar branches', () => {
  const src = `const rows = [[1, 2], [3, 4]], scratch = [0, 0]
    export const f = () => { let s = 0; for (let i = 0; i < 2; i++) {
      const p = rows[i], x = p[0]; scratch[0] = x
      let scale = 1; if (i) scale = Math.sqrt(4)
      const q = rows[i]; s += x + q[0] * scale + scratch[0]
    } return s }`
  for (const optimize of levels(0, 2, 3)) agree(src, 'f', [], { optimize })
  if (belowOpt(2)) return
  const loads = loadCSE => {
    const text = wat(src, { optimize: { level: 2, loadCSE, forwardStores: false } })
    // (an element's box held as its bits loads as i64: int-narrow.js narrowBoxedLocals)
    return (funcWat(text, 'f$exp', 'f')).match(/(?:f64|i64)\.load/g)?.length || 0
  }
  const cached = loads(true)
  ok(cached <= 6, `${cached} loads: the containing slot and its element stay shared`)
  ok(cached < loads(false), 'the two names for one element reuse its loaded value')
})

// An update's target is its operand too, one node: `a[k]++` is `a[k] = a[k] + 1` over one `a[k]`.
// A key that is itself a cached read (an element of an array of Numbers) was counted at that one
// place twice, and the cache written into it twice left the temp alone there: the load was gone,
// the temp its initial 0, and the update went to element 0 (a NaN among a module array's elements,
// so no constant stood in the key's place: 11 where 10, at every level that caches).
test('array load cse: a key read in an update is one read, at the place the update reads it', () => {
  const rows = [
    `const KS = [0, NaN]; export const f = () => { const a = [10, 11, 12, 13]; a[KS[1]]++; return a[0] + '|' + a[KS[1]] }`,
    `const KS = [0, NaN]; export const f = () => { const a = [10, 11, 12, 13]; a[KS[1]]--; --a[KS[1]]; return a[0] + '|' + a[KS[1]] }`,
    `const KS = [0, NaN]; export const f = () => { const a = new Float64Array([10, 11, 12, 13]); a[KS[1]]++; return a[0] + '|' + a[KS[1]] }`,
    `const KS = [0, NaN, 2]; export const f = () => { const a = [10, 11, 12, 13]; a[KS[1]]++; const k = KS[1]; return a[0] + '|' + (k !== k) + '|' + a[KS[2]] }`,
  ]
  for (const src of rows) for (const optimize of levels(0, 2, 3, 'size')) agree(src, 'f', [], { optimize })
})

// The second read of an element is a copy of what the first's temp holds, and what the body does with
// each is asked of the body as the cache left it. Of the body as it was, the first name's reads alone
// (`b | 0`, blind to a missing element) said what the temp may hold: a word, 0 where the element is
// missing, and the second name's `c === undefined` was false past the array's end.
test('array load cse: a second read past the end is still undefined, however the first is read', () => {
  const bodies = [
    'let b = o[i], c = o[i]; return c === undefined ? 1 : b | 0', 'let b = 0, c = 0; b = o[i]; c = o[i]; return (b | 0) + ":" + (c === undefined)',
    'const b = o[i] ^ 5, c = o[i], d = o[i]; return b + ":" + c + ":" + (d == null)', 'let b = o[i], c = o[i], d = o[i]; return (b << 1) + ":" + (c + 1) + ":" + typeof d',
    'let s = 0; for (let k = 0; k < 3; k++) { const b = o[i + k], c = o[i + k]; s = s + (b | 0) | 0; if (c === undefined) s = s + 100 | 0 } return s',
  ]
  const src = `const o = new Int16Array(8); for (let q = 0; q < 8; q++) o[q] = q * 77 - 200\n${bodies.map((b, n) => `export const f${n} = (i) => { i = i | 0; ${b} }`).join('\n')}`
  for (const optimize of levels(0, 2, 3, 'size')) for (let n = 0; n < bodies.length; n++) for (const x of [0, 6, 7, 8, 100, -1]) agree(src, 'f' + n, [x], { optimize })
})

// A loop in two copies, one proven in bounds, has a temp in each: the proof is the fast copy's alone.
test('array load cse: a sum of a missing element is NaN in the loop\'s checked copy', () => {
  const bodies = ['a = o[i]; d = o[i]; d -= 0; g = d + 1', 'a = o[i + k]; d = o[i + k]; d -= 1; g = d * 2', 'a = o[i]; d = o[i] - 0; g = +a']
  const src = `const o = new Int32Array(8); for (let q = 0; q < 8; q++) o[q] = q * 77 - 200\n${bodies.map((b, n) => `export const f${n} = (i) => { i = i | 0; let a, d, g; for (let k = 1; k < 3; k++) { ${b} } return [a, d, g].join() }`).join('\n')}`
  for (const optimize of levels(0, 2, 3, 'size')) for (let n = 0; n < bodies.length; n++) for (const x of [0, 5, 6, 8, 100, -1, -2]) agree(src, 'f' + n, [x], { optimize })
})

// What an arm that leaves for good did, nothing after it sees: a guard's `throw new Error(…)`, a call, does not end the
// run. One that leaves a label comes to what stands past the label, with what it stored and without what it skipped.
test('array load cse: a field read ahead of an arm that leaves is the one read after it', () => {
  compileInProcess('export const f = () => 1')   // (the pass by itself reads the caches of a compile)
  const field = () => ['.', 'o', 'v'], at = (i) => ['[]', field(), i], call = ['()', 'h', 't'], store = ['=', ['.', 'o', 'v'], 't']
  const reads = (...list) => { const body = JSON.parse(JSON.stringify([';', ...list])); cseLoads(body, () => 'untyped', () => 'c', () => false, null, null, () => true); return JSON.stringify(body).split('[".","o","v"]').length - 1 }
  const first = ['const', ['=', 't', at('a')]], again = () => ['=', ['[]', field(), 'b'], 't'], test = ['===', 't', [null, null]]
  is(reads(first, again()), 1, 'one read of two')
  for (const [arm, name] of [[['throw', call], 'a throw of what a call makes'], [['{}', [';', call, ['return', 't']]], 'a call, then a return'], [['{}', [';', store, ['continue']]], 'a store of the field, then a continue']])
    is(reads(first, ['if', test, arm], again()), name.startsWith('a store') ? 2 : 1, name)
  is(reads(first, ['if', test, call], again()), 2, 'an arm that comes back')
  is(reads(first, ['if', test, ['return', 't'], call], again()), 2, 'the arm that comes back is the other')
  is(reads(first, ['label', 'L', ['{}', [';', ['if', test, ['{}', [';', store, ['break', 'L']]]], ['=', 't', at('b')]]]], again()), 3, 'past a label its break stores ahead of')
})

test('array load cse: a read a break skipped is made past the label', () => {
  const text = (made) => `const xs = ${made}; const g = (c) => { let s = 0, i = c & 3; L: { if (c > 2) break L; s = xs[i] } const y = xs[i]; return s * 10 + y }
    export const f = (n) => { let r = ''; for (let c = 0; c < n; c++) r += g(c) + ','; return r }`
  for (const optimize of levels(0, 2, 3, 'size')) for (const made of ['[3, 4, 5, 6]', 'new Float64Array([3, 4, 5, 6])', "['a', 'b', 'c', 'd']"]) agree(text(made), 'f', [9], { optimize })
})
