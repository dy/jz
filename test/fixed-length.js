// An array whose length cannot change: every array of its cell is a literal of
// one count, nothing in the program resizes or deletes from any of them, no
// store names an index the count does not hold, no holder is out of the
// summary's sight (src/summary `lens`). Its reads and its stores inside the
// count are the cell's own load and store; every result is the host's.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
// These probes inspect the in-process summary; runtime checks still use the matrix target.
import { ctx } from '../src/ctx.js'
import { K, hasTag } from '../src/summary/index.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, oracle, run, wat, funcWat, compileInProcess as compile, jz } from './util.js'
import parseWat from 'watr/parse'
import { walk } from '../scripts/wat-probe.mjs'

// The fact as the summary holds it after a compile: `fixedLenOf` of a module
// binding, or of a function's binding by the name the source gave it.
const fixedLen = (src, scope, name) => {
  compile(src, { host: 'js', optimize: 0, imports: { host: { sink: () => 0 } } })
  const fn = scope == null ? null : ctx.funcs.map.get(scope)
  const spelled = fn ? JSON.stringify([fn.sig.params.map(p => p.name), fn.body]).match(new RegExp('"' + name + '[^"A-Za-z0-9_$][^"]*"'))?.[0] : null
  return ctx.summary.at(fn?.body).fixedLenOf(spelled ? JSON.parse(spelled) : name)
}

test('fixed length: a literal written inside its count keeps it', () => {
  is(fixedLen(`const a = [1, 2, 3], out = [0, 0, 0]
    export const f = (k) => { out[0] = a[0] * k; out[2] = k; return out[0] }`, null, 'out'), 3)
  is(fixedLen(`const out = [3, 1, 2]
    export const f = (k) => { out.fill(k); out.sort(); out.reverse(); return out[0] }`, null, 'out'), 3, 'fill, sort and reverse move elements only')
  is(fixedLen(`const out = [0, 0, 0]
    export const f = (k) => { out[0] += k; out[1]++; out['2'] = k; return out[0] }`, null, 'out'), 3, 'compound, update and index-key stores')
  is(fixedLen(`export const f = (k) => { const v = [k, k, k]; v[1] = 2; return v[0] + v[1] }`, 'f', 'v'), 3, 'a local literal')
})

// A construction's count is a literal, or a name that holds an integer for good (the plan folds
// such a name's reads to the integer, so the emitter builds the one array either way).
test('fixed length: a construction counted by a name that holds an integer for good has that count', () => {
  const made = (decl, make, body = 't[0] = k') => fixedLen(`${decl}\nconst t = ${make}\nexport const f = (k) => { ${body}; return t[7] }`, null, 't')
  is(made('const N = 8', 'new Array(N)'), 8, 'a module constant')
  is(made('const N = 8', 'Array(N)'), 8, 'called without new')
  is(made('let N = 8', 'new Array(N)'), 8, 'a binding nothing writes again')
  is(fixedLen(`export const f = (k) => { const n = 5; const t = new Array(n); t[0] = k; return t[4] }`, 'f', 't'), 5, 'a constant of the function')
  is(made('let N = 8', 'new Array(N)', 'N = k; t[0] = k'), null, 'a binding written again holds none')
  is(made('const N = 8', 'new Array(N)', 't.push(k)'), null, 'a push opens it, as a literal count\'s')
  is(made('const N = 8', 'new Array(N)', 't[8] = k'), null, 'and a store past it')
  // `Array.from` of an array-like that is its length alone
  is(made('const N = 8', 'Array.from({ length: N }, (_, i) => i * 2)'), 8, 'Array.from of a module constant')
  is(made('', 'Array.from({ length: 8 }, (_, i) => i * 2)'), 8, 'of a literal')
  is(made('', 'Array.from({ length: 8 })'), 8, 'without a callback')
  is(made('', 'Array.from({ length: 8.5 }, (_, i) => i * 2)'), null, 'a fraction makes fewer elements than a counter below it reads')
  is(made('', 'Array.from({ length: 8, 0: 5 }, (_, i) => i * 2)'), null, 'an array-like of more than its length is no count')
  is(fixedLen(`export const f = (n) => { const t = Array.from({ length: n }, (_, i) => i * 2); return t[4] }`, 'f', 't'), null, 'nor is a count the caller gives')
})

// Its elements are what the callback returns for an index below the count, so a gather through it
// stays inside both arrays; an array-like of more keys, a fraction and a missing callback read as Node.
const FROM = [
  ['a gather through it', `const N = 8\nconst idx = Array.from({ length: N }, (_, i) => (i * 3 + 1) % N), a = Array.from({ length: N }, (_, i) => i * 0.5)\nexport const f = () => { let s = 0; for (let i = 0; i < N; i++) s += u(a[idx[i]]); return s }`, 'in in'],
  ['read past its count', `const t = Array.from({ length: 6 }, (_, i) => i * 2)\nexport const f = () => { let s = 0; for (let i = 0; i < 8; i++) s += u(t[i]); return s }`, 'open'],
  ['without a callback', `const t = Array.from({ length: 6 })\nexport const f = () => { let s = 0; for (let i = 0; i < 6; i++) s += u(t[i]); return s }`, 'hole'],
  ['an array-like of more keys', `const t = Array.from({ length: 6, 0: 5, 2: 7 })\nexport const f = () => { let s = 0; for (let i = 0; i < 6; i++) s += u(t[i]); return s }`, 'open'],
  ['a fraction', `const t = Array.from({ length: 3.5 }, (_, i) => i * 2)\nexport const f = () => { let s = 0; for (let i = 0; i < 3.5; i++) s += u(t[i]); return s }`, 'open'],
]
test('fixed length: Array.from of a length has its callback\'s results below the count', () => {
  for (const [what, src, reads] of FROM) {
    is(present(`${U}\n${src}`, 'f'), reads, what)
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(`${U}\n${src}`, 'f', [], { optimize }, `${what} at ${optimize}`)
  }
})

// The length of an array of fixed length is its count: a literal where it is read, after the
// holder's test where the holder may be unset. An array of open length reads its header.
test('fixed length: the length reads as the count', () => {
  const f = (src, optimize) => funcWat(wat(src, { optimize }), 'f')
  const fixed = `const N = 8\nconst t = new Array(N).fill(0)\nexport const f = () => t.length`
  const unset = `let t\nexport const init = () => { t = new Array(8).fill(0); return 0 }\nexport const f = () => t.length`
  const open = `const t = []\nexport const g = (k) => { t.push(k); return 0 }\nexport const f = () => t.length`
  for (const optimize of [0, 2]) {
    ok(/\b(?:f64|i32)\.const 8\b/.test(f(fixed, optimize)) && !/\.load/.test(f(fixed, optimize)), `a constant holder at ${optimize}: the count, no load`)
    ok(/\b(?:f64|i32)\.const 8\b/.test(f(unset, optimize)) && !/\.load/.test(f(unset, optimize)), `a holder that may be unset at ${optimize}: the count past its test`)
    ok(/\.load/.test(f(open, optimize)), `an array of open length at ${optimize}: its header`)
  }
  const tries = `const tries = (h) => { try { return h() } catch (e) { return e instanceof TypeError ? 'TypeError' : 'other' } }`
  const calls = `${unset.replace('export const f', 'const f')}\n${tries}\nexport const main = () => { const out = [tries(f)]; init(); out.push(f()); return out.join() }`
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(calls, 'main', [], { optimize }, `unset, then set, at ${optimize}`)
})

// A loop bounded by an array's own length is one the for emitter may version where that length is
// the count for good. One that grows in the loop is no bound a guard can read at the entry: the
// typed reads beside it stay tested. (Through the bounding name the loop's own scan sees the
// push; through another name of the array, or in a call, only the summary does.)
test('fixed length: a loop bounded by a length that grows keeps its reads tested', () => {
  const body = (grow) => `let s = 0; for (let i = 0; i < arr.length; i++) { ${grow}; t[i] = i + 0.5; s += t[i] === undefined ? 100 : t[i] } return s * 10 + arr.length`
  const grows = {
    'through its own name': `export const f = () => { const arr = [1, 2]; ${body('if (arr.length < 8) arr.push(i)')} }`,
    'through another name': `export const f = () => { const arr = [1, 2], more = arr; ${body('if (more.length < 8) more.push(i)')} }`,
    'in a call': `const arr = [1, 2]\nconst grow = (i) => { if (arr.length < 8) arr.push(i); if (i > 99) return grow(i - 1); return 0 }\nexport const f = () => { ${body('grow(i)')} }`,
  }
  for (const [what, src] of Object.entries(grows)) for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(`const t = new Float64Array(4)\n${src}`, 'f', [], { optimize }, `${what} at ${optimize}`)
  // (no call in the loop and the typed array the function's own: the loop the scan would version,
  // its guard reading two for a bound that reaches eight)
  const local = `export const f = () => { const t = new Float64Array(4); const arr = [1, 2], more = arr; ${body('if (more.length < 8) more[more.length] = i')} }`
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(local, 'f', [], { optimize }, `by a store at its end through another name, at ${optimize}`)
})

test('fixed length: a resize, a store past the count or an unbounded index opens it', () => {
  const open = (body, why) => is(fixedLen(`const out = [0, 0, 0]\nexport const f = (k, i) => { ${body}; return out[0] }`, null, 'out'), null, why)
  open('out[3] = k', 'a store past the count')
  open(`out['7'] = k`, 'an index key past the count')
  open('out[i] = k', 'a store at an index nothing bounds')
  open('out.push(k)', 'push')
  open('out.pop()', 'pop')
  open('out.shift()', 'shift')
  open('out.unshift(k)', 'unshift')
  open('out.splice(0, 1)', 'splice')
  open('out.length = 1', 'a length store')
  open('delete out[i]', 'a deleted element')
  open('[out[0], out[5]] = [k, k]', 'a destructuring store past the count')
  open('Object.assign(out, [k, k, k, k])', 'a callee the summary cannot see through')
})

test('fixed length: a holder out of sight opens it', () => {
  is(fixedLen(`const out = [0, 0, 0]\nexport const f = (k) => { out[0] = k; return out }`, null, 'out'), null, 'returned to the host')
  is(fixedLen(`export const out = [0, 0, 0]\nexport const f = (k) => { out[0] = k; return out[0] }`, null, 'out'), null, 'an exported binding')
  is(fixedLen(`import { sink } from 'host'\nconst a = [1, 2, 3]\nexport const f = () => { sink(a); return a[0] }`, null, 'a'), null, 'passed to an import')
  is(fixedLen(`const a = [1, 2, 3]\nexport const f = (o) => { o.held = a; return a[0] }`, null, 'a'), null, 'stored under an unknown receiver')
  // A join with a primitive keeps the array's cell (summary `primArray`): the
  // count holds until a resize through the join reaches the cell.
  is(fixedLen(`const a = [1, 2, 3]\nexport const f = (c) => { const v = c ? a : 5; return v === 5 ? 0 : v[0] }`, null, 'a'), 3, 'joined with a number')
  is(fixedLen(`const a = [1, 2, 3]\nexport const f = (c) => { const v = c ? a : 5; if (v !== 5) v.push(1); return a[0] }`, null, 'a'), null, 'pushed through the join')
  is(fixedLen(`const a = [1, 2, 3]\nexport const f = (c) => { const v = c ? a : 'x'; if (typeof v !== 'string') v.length = 0; return a[0] }`, null, 'a'), null, 'resized through the join')
  is(fixedLen(`const a = [1, 2, 3]\nconst g = (v) => { if (Array.isArray(v)) v.pop(); return 0 }\nexport const f = (c) => g(c ? a : 7) + a[0]`, null, 'a'), null, 'popped by a callee the join reaches')
  is(fixedLen(`const a = [1, 2, 3]\nconst holder = []\nexport const f = (c) => { holder.push(c ? a : 'q'); const h = holder[0]; if (Array.isArray(h)) h.length = 1; return a[0] }`, null, 'a'), null, 'resized out of an element')
})

test('fixed length: arrays that meet share one count or none', () => {
  const two = `const a = [1, 2, 3], b = [4, 5, 6]
    const first = (v) => v[0]
    export const f = () => first(a) + first(b)`
  is(fixedLen(two, null, 'a'), 3)
  is(fixedLen(two, 'first', 'v'), 3, 'a parameter holds its arguments\' count')
  const mixed = `const a = [1, 2, 3], b = [1, 2, 3, 4]
    const first = (v) => v[0]
    export const f = () => first(a) + first(b)`
  is(fixedLen(mixed, null, 'a'), null, 'two counts in one parameter')
  is(fixedLen(mixed, 'first', 'v'), null)
  is(fixedLen(`const a = [1, 2, 3]\nconst b = [...a, 4], c = a.map(x => x * 2), d = Array.from(a)\nexport const f = () => b[0] + c[0] + d[0]`, null, 'a'), 3, 'a copy is an array of its own')
  is(fixedLen(`const a = [1, 2, 3]\nconst b = [...a, 4], c = a.map(x => x * 2), d = Array.from(a)\nexport const f = () => b[0] + c[0] + d[0]`, null, 'b'), 4, 'b: a copy by spread has its source\'s count and the elements beside it')
  is(fixedLen(`const a = [1, 2, 3]\nconst b = [...a, 4], c = a.map(x => x * 2), d = Array.from(a)\nexport const f = () => b[0] + c[0] + d[0]`, null, 'd'), null, 'd: built by something other than a plain literal')
  // (a map makes an element for each of its receiver's, test/element-numbers.js)
  is(fixedLen(`const a = [1, 2, 3]\nconst b = [...a, 4], c = a.map(x => x * 2), d = Array.from(a)\nexport const f = () => b[0] + c[0] + d[0]`, null, 'c'), 3, 'c: a map of an array of one count')
})

test('fixed length: a counted loop bounds the index it stores at', () => {
  is(fixedLen(`const n = [0, 0, 0]
    for (let axis = 0; axis < 3; axis++) n[axis] = axis * 2
    export const f = () => n[1]`, null, 'n'), 3, 'a counter under the count')
  is(fixedLen(`const n = [0, 0, 0]
    for (let axis = 0; axis <= 3; axis++) n[axis] = axis * 2
    export const f = () => n[1]`, null, 'n'), null, 'a counter reaching the count')
  is(fixedLen(`const N = 4
    const m = [0, 0, 0, 0, 0, 0, 0, 0]
    for (let r = 0; r < N; r++) { m[r * 2] = r; m[r * 2 + 1] = -r }
    export const f = () => m[3]`, null, 'm'), 8, 'a product and a sum of counters and constants')
  is(fixedLen(`const n = [0, 0, 0]
    for (let i = 0; i < 3; i++) { n[i] = 1; i = i + 1 }
    export const f = () => n[1]`, null, 'n'), null, 'a counter the body assigns is no bound')
})

const kernels = [
  ['vec3 add through a helper', `const a = [1, 2, 3], b = [4, 5, 6], out = [0, 0, 0]
    const add = (o, x, y) => { o[0] = x[0] + y[0]; o[1] = x[1] + y[1]; o[2] = x[2] + y[2]; return o }
    export const f = (k) => { add(out, a, b); add(out, out, a); return out[0] * k + out[1] + out[2] }`, [2]],
  ['an operand that is the output', `const v = [1, 2, 3]
    const scale = (o, x, s) => { o[0] = x[0] * s; o[1] = x[1] * s; o[2] = x[2] * s; return o }
    export const f = (k) => { scale(v, v, k); scale(v, v, k); return v[0] + v[1] + v[2] }`, [3]],
  ['a read past the count', `const a = [1, 2, 3]
    const g = (v, i) => v[i]
    export const f = (i) => { const x = g(a, i); return x === undefined ? -1 : x }`, [5]],
  ['a read at a negative index', `const a = [1, 2, 3]
    const g = (v, i) => v[i]
    export const f = (i) => { const x = g(a, i); return x === undefined ? -1 : x }`, [-1]],
  ['a literal read past the count', `const a = [1, 2, 3]\nexport const f = () => { const x = a[3]; return x === undefined ? -1 : x }`, []],
  ['the length', `const a = [1, 2, 3]\nconst n = (v) => v.length\nexport const f = () => n(a)`, []],
  ['a list of vec3 built by push', `const ps = []
    for (let i = 0; i < 8; i++) ps.push([i, i * 2, i * 3])
    export const f = (k) => { let s = 0; for (let i = 0; i < 8; i++) { const p = ps[i]; p[0] = p[0] + k; p[2] = p[1] * p[0]; s += p[0] + p[1] + p[2] } return s }`, [2]],
  ['a vec3 held by an object', `const pl = { normal: [0, 1, 0], constant: 2 }
    export const f = (x) => { pl.normal[0] = x; pl.normal[2] = pl.normal[0] * 2; return pl.normal[0] + pl.normal[1] + pl.normal[2] + pl.constant }`, [4]],
  ['strings', `const names = ['a', 'bb', 'ccc']\nconst pick = (v, i) => v[i]\nexport const f = () => pick(names, 1).length + names[2].length`, []],
  ['mixed kinds stored', `const box = [0, 0]\nexport const f = (k) => { box[0] = k; box[1] = 'x'; return typeof box[1] === 'string' ? box[0] + 1 : -1 }`, [5]],
  ['a closure writes the array it captures', `const state = [0, 0]
    const bump = () => { state[0] = state[0] + 1; state[1] = state[0] * 2 }
    export const f = () => { bump(); bump(); return state[0] + state[1] }`, []],
  ['NaN, infinities and negative zero', `const v = [0, 0, 0, 0]
    export const f = (k) => { v[0] = k / 0; v[1] = -k / 0; v[2] = 0 / 0; v[3] = -0; return (v[0] === Infinity ? 1 : 0) + (v[1] === -Infinity ? 10 : 0) + (v[2] !== v[2] ? 100 : 0) + (1 / v[3] === -Infinity ? 1000 : 0) }`, [1]],
  ['a counted loop over a matrix', `const create = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    const m = create(), n = create(), o = create()
    const mul = (out, a, b) => { for (let r = 0; r < 4; r++) { const b0 = b[r * 4], b1 = b[r * 4 + 1], b2 = b[r * 4 + 2], b3 = b[r * 4 + 3]; out[r * 4] = b0 * a[0] + b1 * a[4] + b2 * a[8] + b3 * a[12]; out[r * 4 + 1] = b0 * a[1] + b1 * a[5] + b2 * a[9] + b3 * a[13]; out[r * 4 + 2] = b0 * a[2] + b1 * a[6] + b2 * a[10] + b3 * a[14]; out[r * 4 + 3] = b0 * a[3] + b1 * a[7] + b2 * a[11] + b3 * a[15] } return out }
    export const f = (k) => { m[12] = k; n[13] = k * 2; mul(o, m, n); return o[12] + o[13] * 10 + o[0] }`, [3]],
]

test('fixed length: kernels over such arrays match the host', () => {
  for (const [name, src, args] of kernels)
    for (const optimize of levels(0, 1, 2, 3, 'size')) agree(src, 'f', args, { optimize }, `${name} at ${optimize}`)
})

test('fixed length: a store to a missing receiver throws as the host does', () => {
  const src = `const ps = [[1, 2], [3, 4]]
    const put = (p, k) => { p[0] = k; return p[0] }
    export const f = (i, k) => { try { return put(ps[i], k) } catch (e) { return e instanceof TypeError ? -1 : -2 } }`
  for (const optimize of levels(0, 2)) {
    agree(src, 'f', [1, 9], { optimize }, `an element that is there at ${optimize}`)
    agree(src, 'f', [5, 9], { optimize }, `an element that is not at ${optimize}`)
  }
})

test('fixed length: reads and stores inside the count call no helper', () => {
  const src = `const a = [1, 2, 3], b = [4, 5, 6], out = [0, 0, 0]
    const add = (o, x, y) => { o[0] = x[0] + y[0]; o[1] = x[1] + y[1]; o[2] = x[2] + y[2]; return o }
    export const f = () => { add(out, a, b); return out[0] + out[1] + out[2] }`
  for (const optimize of levels(2, 3)) {
    const body = funcWat(wat(src, { optimize }), 'f')
    ok(!/__arr_set_idx_ptr|__ptr_offset|__arr_idx/.test(body), `no store, forward or index helper at ${optimize}`)
    // Three element stores: two of them pack into one v128 store at the speed tiers (SLP).
    is((body.match(/f64\.store/g) || []).length + 2 * (body.match(/v128\.store/g) || []).length, 3, 'three stores, scalar or packed')
  }
})

// The reset keeps its meaning: a durable array stored to directly is saved
// before the round's first store and restored by `__jz_clear`.
test('fixed length: a reset restores a durable array stored to directly', () => {
  const src = `const out = [1, 2, 3]
    const ps = []
    for (let i = 0; i < 300; i++) ps.push([i, i])
    export const bump = (k) => { out[0] = out[0] + k; out[2] = out[2] * 2; let s = out[0] + out[2]; for (let i = 0; i < 300; i++) { const p = ps[i]; p[1] = p[1] + k; s += p[1] } return s }`
  let base = 0; for (let i = 0; i < 300; i++) base += i
  for (const optimize of levels(0, 2)) {
    const { exports, memory } = jz(src, { optimize })
    is(exports.bump(1), 2 + 6 + base + 300, `round 1 at ${optimize}`)
    is(exports.bump(1), 3 + 12 + base + 600, 'a second call builds on the first')
    memory.reset()
    is(exports.bump(1), 2 + 6 + base + 300, 'round 2 starts from what module init left')
  }
})

// A block storing a durable fixed-length array (three's Matrix4.compose: `const
// te = this.elements`, sixteen products, then `te[0] = …`) saves it where it
// binds it, before the products: the save's call no longer stands among their
// live values.
test('fixed length: a block saves its durable array where it binds it', () => {
  const src = `class M {
    constructor() { this.elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }
    scale(s, t) {
      const te = this.elements
      const a = te[0] * s, b = te[5] * s, c = te[10] * s, d = te[12] + t, e = te[13] + t
      te[0] = a; te[5] = b; te[10] = c; te[12] = d; te[13] = e
      return this
    }
  }
  const m = new M()
  export const f = (s, t) => { m.scale(s, t); const e = m.elements; return e[0] + e[5] + e[10] + e[12] + e[13] }`
  for (const optimize of levels(0, 2)) {
    const { exports, memory } = jz(src, { optimize })
    is(exports.f(2, 1), 2 + 2 + 2 + 1 + 1, `round 1 at ${optimize}`)
    is(exports.f(2, 1), 4 + 4 + 4 + 2 + 2, 'a second call builds on the first')
    memory.reset()
    is(exports.f(2, 1), 2 + 2 + 2 + 1 + 1, 'round 2 starts from what module init left')
  }
  if (belowOpt(2)) return
  // (the method spliced into `f`, or a function of its own; the save's test reads the bitmap of saved arrays)
  const text = wat(src, { optimize: 2 }), body = text.split(/\n(?=  \(func )/).find(fn => /f64\.mul/.test(fn) && /__durable_arr_seen/.test(fn)) ?? ''
  const save = body.indexOf('__durable_arr_seen'), product = body.indexOf('f64.mul')
  ok(save > 0 && product > save, 'the save comes before the first product')
})

// An array frozen after module init: built at a count and grown only by pushes
// at the module's top level through its own const name, inside counted loops.
// Its const binding holds the final pointer, so reads through it after init
// skip the forwarding follow and know the length.
// (the module's own statements meet it as it grows: they are told no length)
const frozenLen = (src, name) => { compile(src, { optimize: 0 }); is(ctx.summary.at(undefined).keptLenOf(name), null); return ctx.summary.at('f').keptLenOf(name) }

test('frozen length: counted top-level pushes through the binding fix the length', () => {
  is(frozenLen(`const ps = []\nfor (let i = 0; i < 100; i++) ps.push([i, i * 2, i * 3])\nexport const f = () => ps[3][1]`, 'ps'), 100)
  is(frozenLen(`const N = 4\nconst ps = []\nfor (let i = 0; i < N; i++) for (let j = 0; j < 3; j++) { ps.push(i * 10 + j); ps.push(-j) }\nexport const f = () => ps[5]`, 'ps'), 24, 'two pushes per pass of nested loops')
  is(frozenLen(`const ps = [7, 8]\nfor (let i = 0; i < 5; i++) ps.push(i)\nexport const f = () => ps[6]`, 'ps'), 7, 'a literal start counts')
  const none = (body, why) => is(frozenLen(`const ps = []\n${body}\nexport const f = (v) => ps[0]`, 'ps'), null, why)
  none('for (let i = 0; i < 10; i++) if (i % 2) ps.push(i)', 'a push under a condition')
  none('const add = (v) => ps.push(v)\nfor (let i = 0; i < 10; i++) add(i)', 'a push inside a function')
  none('for (let i = 0; i < 10; i++) ps.push(i)\nexport const g = (v) => ps.push(v)', 'a push at runtime')
  none('const alias = ps\nfor (let i = 0; i < 10; i++) alias.push(i)', 'pushes through another name')
  none('for (let i = 0; i < 10; i++) ps.push(i)\nps.pop()', 'a pop after the pushes')
  none('for (let i = 0; i < 10; i++) ps.push(...[i, i])', 'a spread push')
})

test('frozen length: reads through the binding match the host, past the length and across relocation', () => {
  const kernels = [
    ['vec3 list', `const ps = []
      for (let i = 0; i < 100; i++) ps.push([i, i * 2, i * 3])
      export const f = () => { let s = 0; for (let i = 0; i < 100; i++) { const p = ps[i]; s += p[0] + p[1] * p[2] } return s }`, []],
    ['a read past the length', `const ps = []
      for (let i = 0; i < 10; i++) ps.push(i)
      export const f = (k) => { const v = ps[k]; return v === undefined ? -1 : v }`, [12]],
    ['a thousand pushes relocate the array', `const ps = []
      for (let i = 0; i < 1000; i++) ps.push(i * 0.5)
      export const f = () => { let s = 0; for (let i = 0; i < 1000; i++) s += ps[i]; return s }`, []],
    ['elements written in place', `const ps = []
      for (let i = 0; i < 50; i++) ps.push([i, i])
      export const f = (k) => { for (let i = 0; i < 50; i++) { const p = ps[i]; p[1] = p[0] * k } let s = 0; for (let i = 0; i < 50; i++) s += ps[i][1]; return s }`, [3]],
  ]
  for (const [name, src, args] of kernels)
    for (const optimize of levels(0, 1, 2, 3, 'size')) agree(src, 'f', args, { optimize }, `${name} at ${optimize}`)
})

test('frozen length: a read through the binding follows no forward and loads no length', () => {
  const src = `const ps = []
    for (let i = 0; i < 100; i++) ps.push([i, i * 2, i * 3])
    export const f = () => { let s = 0; for (let i = 0; i < 100; i++) { const p = ps[i]; s += p[0] + p[1] * p[2] } return s }`
  for (const optimize of levels(2, 3)) {
    const body = funcWat(wat(src, { optimize }), 'f')
    // (a header read is a word below the pointer; a word at the list's own address is an element's
    // pointer, as a sum in lanes reads it)
    ok(!/__ptr_offset|i32\.load\s*\(i32\.sub|__throw_property_nullish/.test(body), `only element loads at ${optimize}`)
  }
})

// The length is a constant to whoever reads it through the binding, and a store a loop over it, a literal
// index or an index' range holds inside it is the element's own: no header is read and nothing is followed.
// Before, an element of such an array was read at the raw address while its length and each store of it
// followed the forward word (two tests and a load an element, in the loop that makes its records anew).
const FILLED = (n, value) => `const ps = []\nfor (let i = 0; i < ${n}; i++) ps.push(${value})`
const KEPT = [
  ['records made anew in a loop over the length', `${FILLED(40, '{ x: i, y: -i }')}\nexport const f = (k) => { for (let i = 0; i < ps.length; i++) ps[i] = { x: k + i, y: k }; let s = 0; for (let i = 0; i < ps.length; i++) s += ps[i].x * ps[i].y; return s }`],
  ['a literal index and a counted one', `${FILLED(12, 'i')}\nexport const f = (k) => { ps[11] = k; for (let i = 2; i < 9; i++) ps[i] += k; return ps.length * 1000 + ps[11] + ps[8] + ps[2] }`],
  ['a masked index', `${FILLED(16, 'i')}\nexport const f = (k) => { ps[(k * 7) & 15] = 100; let s = 0; for (let i = 0; i < ps.length; i++) s = s * 3 + ps[i]; return s }`],
  ['the last element by the length', `${FILLED(9, 'i * 2')}\nexport const f = (k) => { ps[8] = k; return ps.length * 100 + ps[ps.length - 1] - ps[ps.length - 2] }`],
]
// Each of these leaves the length open, or reads past it.
const LEFT_OPEN = [
  ['an array a function grows', `${FILLED(6, 'i')}\nconst add = (v) => { ps.push(v) }\nexport const f = (k) => { for (let i = 0; i < k; i++) add(i); for (let i = 0; i < ps.length; i++) ps[i] += 1; return ps.length * 100 + ps[ps.length - 1] }`],
  ['a store at its end', `${FILLED(6, 'i')}\nexport const f = (k) => { ps[ps.length] = k; ps[ps.length] = k + 1; return ps.length * 100 + ps[ps.length - 1] }`],
  ['a store past its end by an argument', `${FILLED(6, 'i')}\nexport const f = (k) => { ps[k] = k; return ps.length * 100 + (ps[k - 1] === undefined ? 50 : ps[k - 1]) + ps[k] }`],
  ['its length written', `${FILLED(6, 'i')}\nexport const f = (k) => { ps.length = 2; let s = 0; for (let i = 0; i < k; i++) s += ps[i] === undefined ? 10 : ps[i]; return ps.length * 100 + s }`],
  ['grown through another name', `${FILLED(6, 'i')}\nconst qs = ps\nexport const f = (k) => { for (let i = 0; i < 40; i++) qs.push(i); ps[3] = k; return ps.length * 100 + qs[3] + ps[45] }`],
  ['grown as an argument', `${FILLED(6, 'i')}\nconst add = (xs, v) => { xs.push(v) }\nexport const f = (k) => { for (let i = 0; i < 40; i++) add(ps, i); ps[3] = k; return ps.length * 100 + ps[3] + ps[45] }`],
  ['a binding given another array', `let ps = []\nfor (let i = 0; i < 6; i++) ps.push(i)\nexport const f = (k) => { const n = ps.length; ps = [k, k]; ps[1] = 7; return n * 100 + ps.length * 10 + ps[1] }`],
  ['a reader the pushes run', `const ps = []\nconst size = () => ps.length\nfor (let i = 0; i < 6; i++) ps.push(size() * 2)\nexport const f = (k) => { ps[2] = k; return ps.length * 100 + ps[5] + ps[2] + size() }`],
  ['a local of its name', `${FILLED(6, 'i')}\nexport const f = (k) => { const n = ps.length; { const ps = [k]; ps.push(1); ps[1] = 5; return n * 100 + ps.length * 10 + ps[1] } }`],
]
test('frozen length: the length is a constant, and a store inside it the element\'s own', () => {
  for (const [name, src] of KEPT) {
    ok(frozenLen(src, 'ps') > 0, name)
    for (const optimize of levels(2, 'speed')) {
      const body = funcWat(wat(src, { optimize }), 'f')
      ok(!/__ptr_offset|__arr_set|__arr_grow|i32\.load\s*\(i32\.sub/.test(body), `${name} at ${optimize}`)
    }
  }
  for (const [name, src] of [...KEPT, ...LEFT_OPEN])
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
      const { f } = run(src, { optimize }), host = oracle(src).f
      // (twice in one instance: the second call meets the array the first wrote)
      for (const k of [7, 9]) is(f(k), host(k), `${name} of ${k} at ${optimize}`)
    }
})

// The count is of the passes that push, not of the counter's reach: a pass a `break` or a `continue` cuts, a
// step, a start or an end of several values each make fewer. Counted as many as the bound allows, an element
// past the end was read out of memory, and the length answered so many.
const PASSES = {
  'a break': ['for (let i = 0; i < 6; i++) { if (i > 3) break; s.push(i + 10) }', null],
  'a continue': ['for (let i = 0; i < 6; i++) { if (i > 3) continue; s.push(i + 10) }', null],
  'a step of two': ['for (let i = 0; i < 7; i += 2) s.push(i + 10)', 4],
  'a step of three, to its end': ['for (let i = 1; i <= 7; i += 3) s.push(i)', 3],
  'a step of a half': ['for (let i = 0; i < 2; i += 0.5) s.push(i)', null],
  'a start by an outer counter': ['for (let j = 0; j < 3; j++) for (let i = j; i < 3; i++) s.push(i * 10 + j)', null],
  'an end a function moves': ['let n = 6; const to = (v) => { n = v }; to(4); for (let i = 0; i < n; i++) s.push(i + 10)', null],
  'one loop in another': ['for (let j = 0; j < 2; j++) for (let i = 0; i < 3; i++) s.push(i * 10 + j)', 6],
  'the break of a loop inside': ['for (let j = 0; j < 4; j++) { let k = 0; for (let i = 0; i < 9; i++) { if (i > j) break; k += i } s.push(k) }', 4],
  'a push under that break': ['for (let j = 0; j < 2; j++) { for (let i = 0; i < 9; i++) { if (i > j) break; s.push(i) } s.push(j) }', null],
  'a continue of the loop outside': ['a: for (let j = 0; j < 4; j++) { for (let i = 0; i < 3; i++) { if (i === j) continue a } s.push(j) }', null],
  'a break of the loop outside': ['a: for (let j = 0; j < 4; j++) { for (let i = 0; i < 3; i++) { if (i + j === 4) break a } s.push(j) }', null],
  'a block left': ['for (let i = 0; i < 5; i++) { b: { if (i & 1) break b; s.push(i) } }', null],
  'a switch': ['for (let i = 0; i < 5; i++) { let v; switch (i % 3) { case 0: v = 1; break; case 1: v = 2; break; default: v = 3 } s.push(v) }', 5],
  'no pass': ['for (let i = 5; i < 3; i++) s.push(i)', 0],
}
test('frozen length: the pushes are as many as the passes that made them', () => {
  const read = 'export const f = (x) => { let t = s.length + ":" + typeof s[x] + ":" + s[s.length - 1]; for (let i = 0; i < 9; i++) t += " " + s[i]; for (const v of s) t += "/" + v; return t }'
  for (const [name, [loop, count]] of Object.entries(PASSES)) {
    is(frozenLen(`const s = []\n${loop}\n${read}`, 's'), count, name)
    for (const [where, src] of [['in the module', `const s = []\n${loop}\n${read}`], ['in what builds it', `const make = () => { const s = []; ${loop}\nreturn s }\nconst s = make()\n${read}`]])
      for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
        const { f } = run(src, { optimize }), host = oracle(src).f
        for (const x of [0, 3, 5]) is(f(x), host(x), `${name}, ${where}, of ${x} at ${optimize}`)
      }
  }
})

// The count is the pushes' own: a store of the module's own statements at or past what the array
// was constructed with may make it longer by a number no push counts (summary `initStored`). Read
// by the constructed count, not by what the pushes gave so far: a loop's pushes are counted whole
// as its first is walked, ahead of a store in the same loop that the first round runs short of them.
// Before, `const ps = []; ps[3] = 1` and four pushes read as four elements: `ps[7]` was undefined.
const STORED = [
  ['a store before the pushes', `const ps = []\nps[3] = 1\nfor (let i = 0; i < 4; i++) ps.push(i)`, 7],
  ['a store between the pushes, past what they gave', `const ps = [1, 2]\nfor (let i = 0; i < 3; i++) ps.push(i)\nps[6] = 9\nfor (let i = 0; i < 3; i++) ps.push(i + 10)`, 9],
  ['a loop of stores between the pushes, from its third element on', `const ps = []\nfor (let i = 0; i < 4; i++) ps.push(i)\nfor (let i = 2; i < 8; i++) ps[i] = i * 3\nfor (let i = 0; i < 4; i++) ps.push(i)`, 11],
  ['a store in the loop that pushes, past its first rounds', `const ps = []\nfor (let i = 0; i < 4; i++) { ps.push(i); ps[3] = 0 }`, 6],
  ['a store ahead of the push of its round', `const ps = []\nfor (let i = 0; i < 4; i++) { ps[i] = 0; ps.push(7) }`, 4],
  ['a store by a key the walk cannot bound', `const ps = []\nlet k = 2\nk += k\nps[k] = 1\nfor (let i = 0; i < 4; i++) ps.push(i)`, 8],
]
test('frozen length: a store of the module\'s own statements past what the array was made with takes the count back', () => {
  for (const [name, body, last] of STORED) {
    const src = `${body}\nexport const f = () => { const v = ps[${last}]; return ps.length * 1000 + (v === undefined ? 500 : v) }`
    is(frozenLen(src, 'ps'), null, name)
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
  }
  is(frozenLen(`const ps = [1, 2, 3]\nps[1] = 9\nfor (let i = 0; i < 4; i++) ps.push(i)\nexport const f = () => ps[6]`, 'ps'), 7, 'a store inside the constructed count leaves it')
})

// The frozen length is the array's once the initializers are done with it. A
// function a statement runs before the last of the pushes reads the array short
// of that count, under whatever name it holds it: an index past what is pushed
// so far is undefined there (summary `short`, settleInitOrder). The module's own
// statements read the array by what it holds as they run.
const PEEK = `(k) => { const v = ps[k]; return v === undefined ? 1000 : v }`
const PUSHES = `for (let i = 0; i < 10; i++) ps.push(i)`
const readShort = [
  ['a function called before the pushes', `const ps = []\nconst g = ${PEEK}\nconst e = g(4)\n${PUSHES}\nexport const f = () => e + g(3)`],
  ['one the pushing statement calls', `const ps = []\nconst g = ${PEEK}\nfor (let i = 0; i < 10; i++) ps.push(g(9 - i) + i)\nexport const f = () => ps[0] + ps[9]`],
  ['one called between two runs of pushes', `const ps = []\nconst g = ${PEEK}\nfor (let i = 0; i < 5; i++) ps.push(i)\nconst e = g(7)\nfor (let i = 5; i < 10; i++) ps.push(i)\nexport const f = () => e + g(7)`],
  ['a literal start', `const ps = [1, 2]\nconst g = ${PEEK}\nconst e = g(1) * 10 + g(5)\n${PUSHES}\nexport const f = () => e + g(5)`],
  ['a function that calls the reader', `const ps = []\nconst g = ${PEEK}\nconst h = (k) => g(k) + 1\nconst e = h(4)\n${PUSHES}\nexport const f = () => e + h(3)`],
  ['a function handed it as an argument', `const ps = []\nconst g = (xs, k) => { const v = xs[k]; return v === undefined ? 1000 : v }\nconst e = g(ps, 4)\n${PUSHES}\nexport const f = () => e + g(ps, 3)`],
  ['a closure an array holds', `const ps = []\nconst cb = [${PEEK}]\nconst e = cb[0](4)\n${PUSHES}\nexport const f = () => e + cb[0](3)`],
  ['a closure an object holds', `const ps = []\nconst o = { peek: ${PEEK} }\nconst e = o.peek(4)\n${PUSHES}\nexport const f = () => e + o.peek(3)`],
  ['a callback handed to a function', `const ps = []\nconst g = ${PEEK}\nconst run = (fn) => fn(4)\nconst e = run(g)\n${PUSHES}\nexport const f = () => e + run(g)`],
  ['a method', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst e = p.at(4)\n${PUSHES}\nexport const f = () => e + p.at(3)`],
  ['a method the pushing statement calls', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nfor (let i = 0; i < 10; i++) ps.push(p.at(9 - i) + i)\nexport const f = () => ps[0] + ps[9]`],
  ['a constructor', `const ps = []\nclass P { constructor(k) { const v = ps[k]; this.v = v === undefined ? 1000 : v } }\nconst p = new P(4)\n${PUSHES}\nexport const f = () => p.v + new P(3).v`],
  ['a static method', `const ps = []\nclass P { static at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst e = P.at(4)\n${PUSHES}\nexport const f = () => e + P.at(3)`],
  ['a getter', `const ps = []\nclass P { get four() { const v = ps[4]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst e = p.four\n${PUSHES}\nexport const f = () => e + p.four`],
  ['a static getter', `const ps = []\nclass P { static get four() { const v = ps[4]; return v === undefined ? 1000 : v } }\nconst e = P.four\n${PUSHES}\nexport const f = () => e + P.four`],
  ['a getter a subclass inherits', `const ps = []\nclass B { get four() { const v = ps[4]; return v === undefined ? 1000 : v } }\nclass P extends B {}\nconst p = new P()\nconst e = p.four\n${PUSHES}\nexport const f = () => e + p.four`],
  ['a method a subclass inherits, called by one of its own', `const ps = []\nclass B { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nclass P extends B { twice(k) { return this.at(k) * 2 } }\nconst p = new P()\nconst e = p.twice(4)\n${PUSHES}\nexport const f = () => e + p.twice(3)`],
  ['a method under a computed name', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst name = 'at'\nconst e = p[name](4)\n${PUSHES}\nexport const f = () => e + p.at(3)`],
  ['a callback handed to an array\'s method', `const ps = []\nlet e = 0;\n[4, 5].forEach((k) => { const v = ps[k]; e += v === undefined ? 1000 : v })\n${PUSHES}\nexport const f = () => e + ps[4]`],
  ['a method taken as a value', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst m = p.at\nconst e = m(4)\n${PUSHES}\nexport const f = () => e + p.at(3)`],
  ['a method handed to a function', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst run = (fn) => fn(4)\nconst e = run(p.at)\n${PUSHES}\nexport const f = () => e + p.at(3)`],
  ['a method handed to an array\'s method', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst e = [4, 5].map(p.at)\n${PUSHES}\nexport const f = () => e[0] + e[1] + p.at(3)`],
  ['a method of an object a computed key reads', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst table = { go: null }\ntable.go = new P()\nconst key = ['go']\nconst e = table[key[0]].at(4)\n${PUSHES}\nexport const f = () => e + table.go.at(3)`],
  ['an iterator a loop walks', `const ps = []\nclass Bag { constructor() { this.n = 3 } [Symbol.iterator]() { let i = 0; const n = this.n; return { next: () => { const v = ps[i]; return i++ < n ? { done: false, value: v === undefined ? 1000 : v } : { done: true, value: undefined } } } } }\nconst b = new Bag()\nlet e = 0\nfor (const v of b) e += v\n${PUSHES}\nexport const f = () => e`],
  ['a generator a spread walks', `const ps = []\nclass Bag { constructor() { this.n = 3 } *[Symbol.iterator]() { for (let i = 0; i < this.n; i++) { const v = ps[i]; yield (v === undefined ? 1000 : v) } } }\nconst b = new Bag()\nconst got = [...b]\n${PUSHES}\nexport const f = () => got[0] + got[1] + got[2] + [...b][2]`],
  ['a conversion an operator runs', `const ps = [1, 2, 3, 4]\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } valueOf() { return this.at(4) + this.at(5) * 10 + this.at(6) * 100 + this.at(7) * 1000 } }\nconst p = new P()\nconst e = p * 2\n${PUSHES}\nexport const f = () => e + p.at(3)`],
  ['a conversion to a string', `const ps = [1, 2, 3, 4]\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } toString() { return 'x' + this.at(4) + this.at(5) } }\nconst p = new P()\nconst e = ('' + p).length\n${PUSHES}\nexport const f = () => e + p.at(3)`],
  ['a method among values of several kinds, called', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst mixed = [1, 'a', p.at]\nconst e = mixed[2](4)\n${PUSHES}\nexport const f = () => e + p.at(3)`],
  ['a method among values of several kinds, handed to an array\'s method', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst mixed = [1, 'a', p.at]\nconst e = [4, 5].map(mixed[2])\n${PUSHES}\nexport const f = () => e[0] + e[1] + p.at(3)`],
  ['a method a call answers, handed to an array\'s method', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst pick = () => p.at\nconst e = [4, 5].map(pick())\n${PUSHES}\nexport const f = () => e[0] + e[1] + p.at(3)`],
  ['a method behind a closure a stored member holds, called by the pushes', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst mixed = [1, 'a', p.at]\nconst o = {}\no.go = (k) => mixed[2](k)\nfor (let i = 0; i < 10; i++) ps.push(o.go(9 - i) + i)\nexport const f = () => ps[0] + ps[9]`],
  ['a closure an inline list holds, handed to a method of an array', `const ps = []\nconst g = ${PEEK}\nconst e = [4, 5].map([g][0])\n${PUSHES}\nexport const f = () => e[0] + e[1] + g(3)`],
  ['a method an inline list holds, handed to a method of an array', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst e = [4, 5].map([p.at][0])\n${PUSHES}\nexport const f = () => e[0] + e[1] + p.at(3)`],
  ['a getter of an object literal', `const ps = []\nconst o = { get four() { const v = ps[4]; return v === undefined ? 1000 : v } }\nconst e = o.four\n${PUSHES}\nexport const f = () => e + o.four`],
  ['a conversion of an object literal', `const ps = []\nconst o = { valueOf() { const v = ps[4]; return v === undefined ? 1000 : v } }\nconst e = o * 2\n${PUSHES}\nexport const f = () => e + o * 1`],
  ['an iterator of a class, walked through a value of any kind', `const ps = []\nclass Bag { [Symbol.iterator]() { let i = 0; return { next: () => { const v = ps[i]; return i++ < 3 ? { done: false, value: v === undefined ? 1000 : v } : { done: true, value: undefined } } } } }\nconst boxes = { any: null }\nboxes.any = new Bag()\nlet e = 0\nfor (const v of boxes.any) e += v\n${PUSHES}\nexport const f = () => e`],
  ['an iterator Array.from walks', `const ps = []\nclass Bag { [Symbol.iterator]() { let i = 0; return { next: () => { const v = ps[i]; return i++ < 3 ? { done: false, value: v === undefined ? 1000 : v } : { done: true, value: undefined } } } } }\nconst b = new Bag()\nconst got = Array.from(b)\n${PUSHES}\nexport const f = () => got[0] + got[1] + got[2]`],
  ['an iterator a Set is made from', `const ps = []\nclass Bag { [Symbol.iterator]() { let i = 0; return { next: () => { const v = ps[i]; return i++ < 3 ? { done: false, value: v === undefined ? 1000 : v } : { done: true, value: undefined } } } } }\nconst b = new Bag()\nconst got = new Set(b)\n${PUSHES}\nexport const f = () => got.size * 10000 + (got.has(1000) ? 1 : 0)`],
  ['an iterator a destructuring walks', `const ps = []\nclass Bag { [Symbol.iterator]() { let i = 0; return { next: () => { const v = ps[i]; return i++ < 3 ? { done: false, value: v === undefined ? 1000 : v } : { done: true, value: undefined } } } } }\nconst b = new Bag()\nconst [x, y] = b\n${PUSHES}\nexport const f = () => x + y`],
  ['a generator another delegates to', `const ps = []\nclass Bag { *[Symbol.iterator]() { for (let i = 0; i < 3; i++) { const v = ps[i]; yield (v === undefined ? 1000 : v) } } }\nconst b = new Bag()\nconst all = function* () { yield* b }\nlet e = 0\nfor (const v of all()) e += v\n${PUSHES}\nexport const f = () => e`],
  ['an iterator spread into the arguments of Math, through a value of any kind', `const ps = []\nclass Bag { [Symbol.iterator]() { let i = 0; return { next: () => { const v = ps[i]; return i++ < 3 ? { done: false, value: v === undefined ? 1000 : v } : { done: true, value: undefined } } } } }\nconst boxes = { any: null }\nboxes.any = new Bag()\nconst e = Math.max(...boxes.any)\n${PUSHES}\nexport const f = () => e`],
  ['a method behind a closure handed to a function', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst p = new P()\nconst m = (k) => p.at(k)\nconst run = (fn) => fn(4)\nconst e = run(m)\n${PUSHES}\nexport const f = () => e + m(3)`],
]
// Each of these keeps its count: what runs before the last push holds no such array.
const readWhole = [
  ['a function the pushes call that holds another array', `const qs = [3, 4]\nconst ps = []\nconst g = (k) => qs[k & 1] * k\nfor (let i = 0; i < 10; i++) ps.push(g(i))\nexport const f = () => { let s = 0; for (let i = 0; i < 10; i++) s += ps[i]; return s }`],
  ['a reader called once the pushes are done', `const ps = []\nconst g = ${PEEK}\n${PUSHES}\nconst e = g(4) + g(12)\nexport const f = () => e + g(3)`],
  ['a method the pushes call, beside one that reads the array and runs later', `const ps = []\nclass R { constructor() { this.s = 1 } next() { this.s = (this.s * 5 + 3) % 16; return this.s } at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst r = new R()\nfor (let i = 0; i < 10; i++) ps.push(r.next())\nexport const f = () => r.at(3) + r.at(12)`],
  ['a class\'s method of the name the pushes go by', `const ps = []\nclass Q { constructor() { this.n = 0 } push(k) { const v = ps[k]; this.n += v === undefined ? 1000 : v } }\n${PUSHES}\nconst q = new Q()\nq.push(3)\nq.push(12)\nexport const f = () => q.n`],
  ['a reader made before the pushes, which call a method of a class', `const ps = []\nclass R { constructor() { this.s = 1 } next() { this.s = (this.s * 5 + 3) % 16; return this.s } }\nconst r = new R()\nconst g = ${PEEK}\nfor (let i = 0; i < 10; i++) ps.push(r.next())\nexport const f = () => g(3) + g(12)`],
  ['a closure an object holds, never called, beside the pushes\' call of a class\'s method', `const ps = []\nclass R { constructor() { this.s = 1 } next() { this.s = (this.s * 5 + 3) % 16; return this.s } }\nconst r = new R()\nconst o = { peek: ${PEEK} }\nfor (let i = 0; i < 10; i++) ps.push(r.next())\nexport const f = () => o.peek(3) + o.peek(12)`],
  ['a getter of a class with no instance until the pushes are done', `const ps = []\nclass P { get four() { const v = ps[4]; return v === undefined ? 1000 : v } }\n${PUSHES}\nconst p = new P()\nexport const f = () => p.four + 1`],
  ['a call nothing names, beside a method never taken as a value', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nconst mixed = [1, 'a', (k) => k + 1]\nconst e = mixed[2](4)\n${PUSHES}\nconst p = new P()\nexport const f = () => e + p.at(3) + p.at(12)`],
  ['an iteration nothing names, beside a method taken as a value and not called', `const ps = []\nclass P { at(k) { const v = ps[k]; return v === undefined ? 1000 : v } }\nclass Bag { [Symbol.iterator]() { let i = 0; return { next: () => i++ < 2 ? { done: false, value: i } : { done: true, value: undefined } } } }\nconst p = new P()\nconst m = p.at\nlet e = 0\nfor (const v of new Bag()) e += v\n${PUSHES}\nexport const f = () => e + m(3) + m(12)`],
  ['Math handed what no kind names, beside a reader an object holds', `const ps = []\nconst o = { peek: ${PEEK} }\nconst h = (x) => Math.min(9, x[0])\nconst e = h([5, 6]) + h(new Float64Array(2))\n${PUSHES}\nexport const f = () => e + o.peek(3) + o.peek(12)`],
  ['a method of an array handed what a function of the module returns', `const ps = []\nconst o = { peek: ${PEEK} }\nconst fib = (n) => n < 2 ? n : fib(n - 1) + fib(n - 2)\nlet k = 3\nk += 1\nconst e = [1, 2, 3].indexOf(fib(k))\n${PUSHES}\nexport const f = () => e + o.peek(3) + o.peek(12)`],
  ['a method of an array handed what Math returns', `const ps = []\nconst o = { peek: ${PEEK} }\nlet k = 2.5\nk += 1\nconst e = [1, 2, 3].indexOf(Math.floor(k))\n${PUSHES}\nexport const f = () => e + o.peek(3) + o.peek(12)`],
  ['the module reading it as it grows', `const ps = []\nlet e = 0\nfor (let i = 0; i < 10; i++) { const v = ps[9 - i]; e += v === undefined ? 1000 : v; ps.push(i) }\nconst g = ${PEEK}\nexport const f = () => e + g(3) + g(11)`],
]

test('frozen length: an array a function holds before the last push is no frozen one', () => {
  for (const [name, src] of readShort) is(frozenLen(src, 'ps'), null, name)
  for (const [name, src] of readWhole) is(frozenLen(src, 'ps'), 10, name)
})

test('frozen length: a read before the last push is the host\'s, in a function and in the module', () => {
  for (const [name, src] of [...readShort, ...readWhole])
    for (const optimize of levels(0, 2, 3, 'size')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
})

// An array a function builds, a literal grown by pushes through its name alone,
// each inside counted loops of one trip count and named by nothing else until
// the pushes end, has that many elements wherever it is read
// (summary `builds`, query builtLenOf): the length of a design function's
// sections is a number, and a loop bounded by it runs that many times.
const builtLen = (src, scope, name) => {
  compile(src, { optimize: 0 })
  const fn = ctx.funcs.map.get(scope)
  const spelled = JSON.stringify(fn.body).match(new RegExp('"' + name + '[^"A-Za-z0-9_$][^"]*"'))?.[0]
  return ctx.summary.at(fn.body).builtLenOf(spelled ? JSON.parse(spelled) : name)
}
const use = `const use = (xs) => { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]; return s * 100 + xs.length }`
const built = [
  ['one push a pass', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i * 2); return out }
    ${use}\nexport const f = () => use(make(5))`, 5],
  ['nested loops, two arguments, a literal start', `const make = (n) => { const out = [7]; for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) out.push(i, j); return out }
    ${use}\nexport const f = () => use(make(4))`, 25],
  ['a bound the module holds', `const N = 6\nconst make = () => { const out = []; for (let i = 0; i <= N; i++) out.push(i); return out }
    ${use}\nexport const f = () => use(make())`, 7],
  ['a stride', `const make = (n) => { const out = []; for (let i = 0; i < n; i += 2) out.push(i); return out }\n${use}\nexport const f = () => use(make(5))`, 3],
  ['the break of a loop inside', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) { let j = 0; for (; j < 9; j++) if (j > i) break; out.push(j) } return out }\n${use}\nexport const f = () => use(make(5))`, 5],
]
const unbuilt = [
  ['a push under a condition', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) if (i % 2) out.push(i); return out }\n${use}\nexport const f = () => use(make(5))`],
  ['a loop that may leave early', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) { if (i > 2) break; out.push(i) } return out }\n${use}\nexport const f = () => use(make(5))`],
  ['a loop that may skip a push', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) { if (i === 1) continue; out.push(i) } return out }\n${use}\nexport const f = () => use(make(5))`],
  ['a stride of two sizes', `const make = (n, by) => { const out = []; for (let i = 0; i < n; i += by) out.push(i); return out }\n${use}\nexport const f = () => use(make(5, 2)) + use(make(5, 1))`],
  ['calls passing two counts', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i); return out }\n${use}\nexport const f = () => use(make(5)) + use(make(6))`],
  ['a count reassigned in the body', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) { out.push(i); n = n - 1 } return out }\n${use}\nexport const f = () => use(make(6))`],
  ['named before it is whole', `let held = null\nconst peek = () => held ? held.length : -1\nconst make = (n) => { const out = []; held = out; for (let i = 0; i < n; i++) out.push(peek()); return out }\n${use}\nexport const f = () => use(make(4))`],
  ['resized by its reader', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i); return out }
    const use = (xs) => { xs.push(9); let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]; return s * 100 + xs.length }\nexport const f = () => use(make(5))`],
  ['joined with another array', `const make = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i); return out }\n${use}\nexport const f = (c) => use(c > 0 ? make(5) : [1, 2])`],
]

test('built length: counted pushes before anything else names the array give its length to another function', () => {
  for (const [name, src, len] of built) is(builtLen(src, 'use', 'xs'), len, name)
  for (const [name, src] of unbuilt) is(builtLen(src, 'use', 'xs'), null, name)
  is(builtLen(built[0][1], 'make', 'out'), 5, 'the builder\'s own mentions of it follow the pushes')
  // (a function declared in the body stands ahead of the array, and an arrow may name a `const` declared after it)
  const between = (peek, after = '') => `const u = (v) => v === undefined ? 1000 : v\nconst make = (n) => {\n${peek}\nconst out = []\nlet seen = 0\nfor (let i = 0; i < n; i++) { seen += sum(); out.push(i) }\n${after}\nreturn seen + sum() + out.length }\nexport const f = () => make(5)`
  const SUMS = `{ let s = 0; for (let j = 0; j < 5; j++) s += u(out[j]); return s }`
  is(builtLen(between('', `function sum() ${SUMS}`), 'make', 'out'), null, 'a function declared in the body, called between the pushes')
  is(builtLen(between(`const sum = () => ${SUMS}`), 'make', 'out'), null, 'an arrow ahead of the array it names, called between the pushes')
})

test('built length: every kernel matches the host', () => {
  for (const [name, src] of [...built, ...unbuilt])
    for (const optimize of levels(0, 2, 3, 'size')) {
      const host = oracle(src).f, mod = run(src, { optimize }).f
      for (const c of [0, 1]) is(mod(c), host(c), `${name} at ${optimize}, ${c}`)
    }
})

// The length an array is built to is also the solver's own (summary `steady`,
// `steadyOf`, `solve`): a function's build for every reader but its builder, the
// module's for its functions where none runs ahead of the last push. An element
// read whose index the walk bounds below it is present, with no miss to answer
// for, and its span is its array's integers where they have one hull, for an
// index that is itself an element (`a[idx[i]]`). The solve runs once without the
// lengths and again with those it found given: a hole raised by a store walked
// before its array's builder is taken back by no later round.
// Each element read of a function in source order, a store's target aside: `in`
// where the summary holds it inside its array's length (query presentArrayRead),
// `hole` where it does and the element may still be one no store filled.
const present = (src, scope, optimize = 0) => {
  compile(src, { optimize })
  const fn = ctx.funcs.list.find(f => typeof scope === 'string' ? f.name === scope : scope.test(f.name)), view = ctx.summary.at(fn.body), out = []
  const read = (n, target) => {
    if (!Array.isArray(n)) return
    if (n[0] === '[]' && n.length === 3 && !target) out.push(!view.presentArrayRead(n) ? 'open' : hasTag(view.kindOfExpr(n), K.ABSENT) ? 'hole' : 'in')
    for (let i = 1; i < n.length; i++) read(n[i], n[0] === '=' && i === 1)
  }
  read(fn.body, false)
  return out.join(' ')
}
const U = `const u = (v) => v === undefined ? 1000 : v`
const MK = `const mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i); return out }`
const SUM = (n) => `(xs) => { let s = 0; for (let i = 0; i < ${n}; i++) s += u(xs[i]); return s }`
const VALS = `const vals = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i * 0.25); return out }`
const GATHER = (n) => `const g = (a, idx) => { let s = 0; for (let i = 0; i < ${n}; i++) s += u(a[idx[i]]); return s }`
// The module's array stored by index: [what, the statements that make it, how far the reader goes, its read]
const READ = (n) => `export const f = () => { let s = 0; for (let i = 0; i < ${n}; i++) s += u(xs[i]); return s }`
const APPENDED = [
  ['stored by index from empty at the top level', `const xs = []; for (let i = 0; i < 6; i++) xs[i] = i * 0.5`, 6, 'in'],
  ['and read past its rounds', `const xs = []; for (let i = 0; i < 6; i++) xs[i] = i * 0.5`, 7, 'open'],
  ['by a loop that may leave early', `const xs = []; for (let i = 0; i < 6; i++) { if (i === 4) break; xs[i] = i * 0.5 }`, 6, 'open'],
  ['by a loop that may skip a round', `const xs = []; for (let i = 0; i < 6; i++) { if (i === 2) continue; xs[i] = i * 0.5 }`, 6, 'open'],
  ['over a literal it outgrows', `const xs = [9, 9]; for (let i = 0; i < 6; i++) xs[i] = i * 0.5`, 6, 'in'],
  ['then pushed to twice', `const xs = []; for (let i = 0; i < 6; i++) xs[i] = i * 0.5\nxs.push(7); xs.push(8)`, 8, 'in'],
  ['after pushes it stays inside', `const xs = []; xs.push(7); xs.push(8); xs.push(9)\nfor (let i = 0; i < 2; i++) xs[i] = i * 0.5`, 3, 'in'],
  ['after pushes it outgrows', `const xs = []; xs.push(7); xs.push(8)\nfor (let i = 0; i < 6; i++) xs[i] = i * 0.5`, 6, 'in'],
  ['twice, the second the longer', `const xs = []; for (let i = 0; i < 4; i++) xs[i] = i\nfor (let i = 0; i < 6; i++) xs[i] = i * 0.5`, 6, 'in'],
  ['twice, the second the shorter', `const xs = []; for (let i = 0; i < 6; i++) xs[i] = i\nfor (let i = 0; i < 4; i++) xs[i] = i * 0.5`, 6, 'in'],
  ['under a test that fails', `const xs = []; if (xs.length === 1) for (let i = 0; i < 6; i++) xs[i] = i * 0.5`, 6, 'open'],
  ['inside a longer loop', `const xs = []; for (let r = 0; r < 8; r++) for (let i = 0; i < 6; i++) xs[i] = i * 0.5 + r`, 8, 'open'],
  ['through a second name, after a push through the first', `const xs = []; xs.push(7)\nconst ys = xs; for (let i = 0; i < 6; i++) ys[i] = i * 0.5`, 6, 'open'],
  ['from one', `const xs = []; for (let i = 1; i < 6; i++) xs[i] = i * 0.5`, 6, 'open'],
  ['by a function run ahead of a second loop', `const xs = []; for (let i = 0; i < 4; i++) xs[i] = i\nconst peek = () => u(xs[5])\nconst early = peek()\nfor (let i = 0; i < 6; i++) xs[i] = i * 0.5 + early`, 6, 'open'],
  ['between two loops of pushes', `const xs = []; for (let i = 0; i < 4; i++) xs.push(i)\nfor (let i = 0; i < 8; i++) xs[i] = i * 3\nfor (let i = 0; i < 4; i++) xs.push(i)`, 12, 'in'],
  // (rounds a loop may not run are no count: the pushes after it would be added to what it never stored)
  ['by a loop that may leave early, between pushes', `const xs = []; xs.push(1); xs.push(2)\nfor (let i = 0; i < 8; i++) { if (i === 6) break; xs[i] = i }\nfor (let i = 0; i < 8; i++) xs.push(9)`, 14, 'open'],
  // (a push of the loop's own adds rounds the stores do not: five elements after four rounds of both, not eight)
  ['by a loop that pushes after each store', `const xs = []; for (let i = 0; i < 4; i++) { xs[i] = i * 0.5; xs.push(7) }`, 8, 'open'],
  ['by a loop that pushes ahead of each store', `const xs = []; for (let i = 0; i < 4; i++) { xs.push(7); xs[i] = i * 0.5 }`, 6, 'open'],
  ['and at an index further on in the same loop', `const xs = []; for (let i = 0; i < 4; i++) { xs[i] = i * 0.5; xs[i + 4] = 1 }`, 9, 'open'],
].map(([what, make, n, reads]) => [what, `${U}\n${make}\n${READ(n)}`, 'f', reads])
// (a function's stores are no part of init: it may never run, or run after the read; beside a loop
// of the module's its rounds would be taken for the module's own)
APPENDED.push(['stored by index in a function', `${U}\nconst xs = []\nconst fillUp = () => { for (let i = 0; i < 6; i++) xs[i] = i * 0.5; return 0 }\nexport const f = () => { let s = 0; for (let i = 0; i < 6; i++) s += u(xs[i]); fillUp(); return s }`, 'f', 'open'])
APPENDED.push(['stored by index at the top level and further in a function', `${U}\nconst xs = []; for (let i = 0; i < 4; i++) xs[i] = i\nconst fillUp = () => { for (let i = 0; i < 6; i++) xs[i] = i * 0.5; return 0 }\nexport const f = () => { let s = 0; for (let i = 0; i < 6; i++) s += u(xs[i]); fillUp(); return s }`, 'f', 'open'])
// [what, source, the reading function, its reads]
const steady = [
  ['a build read by another function under its count', `${U}\n${MK}\nconst use = ${SUM(5)}\nexport const f = () => use(mk(5))`, 'use', 'in'],
  ['read past its count', `${U}\n${MK}\nconst use = ${SUM(6)}\nexport const f = () => use(mk(5))`, 'use', 'open'],
  ['built and read in one function, under its count and past it', `${U}\nexport const f = () => { const xs = []; for (let i = 0; i < 6; i++) xs.push(i * 0.5); let s = 0; for (let i = 0; i < 6; i++) s += u(xs[i]); for (let i = 0; i < 8; i++) s += u(xs[i]); return s }`, 'f', 'in open'],
  ['built, read, then pushed to again in one function', `${U}\nexport const f = () => { const xs = []; for (let i = 0; i < 6; i++) xs.push(i * 0.5); let s = 0; for (let i = 0; i < 6; i++) s += u(xs[i]); xs.push(9); for (let i = 0; i < 6; i++) s += u(xs[i]); return s }`, 'f', 'open open'],
  ['read by its builder as it grows', `${U}\nconst mk = (n) => { const out = []; let seen = 0; for (let i = 0; i < n; i++) { out.push(i); seen += u(out[n - 1 - i]) } return seen }\nexport const f = () => mk(6)`, 'mk', 'open'],
  ['stored to inside its count, then read', `${MK}\nconst use = (xs) => { for (let i = 0; i < 5; i++) xs[i] = xs[i] * 3 + 1; let s = 0; for (let i = 0; i < 5; i++) s += xs[i]; return s + xs.length }\nexport const f = () => use(mk(5))`, 'use', 'in in'],
  ['stored to inside its count by one function, read by another under its own length', `${MK}\nconst fill = (xs) => { for (let i = 0; i < 5; i++) xs[i] = i * 2 }\nconst use = (xs) => { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]; return s }\nexport const f = () => { const a = mk(5); fill(a); return use(a) }`, 'use', 'in'],
  ['a build and an empty literal through one reader', `${U}\n${MK}\nconst use = ${SUM(5)}\nexport const f = () => use(mk(5)) * 10000 + use([])`, 'use', 'open'],
  ['a hole stored inside its count', `${U}\n${MK}\nconst use = (xs) => { xs[2] = undefined; let s = 0; for (let i = 0; i < 5; i++) s += u(xs[i]); return s }\nexport const f = () => use(mk(5))`, 'use', 'in'],
  ['stored to past its count', `${U}\n${MK}\nconst use = (xs) => { xs[7] = 1; let s = 0; for (let i = 0; i < 5; i++) s += u(xs[i]); return s + xs.length }\nexport const f = () => use(mk(5))`, 'use', 'open'],
  ['a reader that pushes', `${U}\n${MK}\nconst use = (xs) => { xs.push(9); let s = 0; for (let i = 0; i < 5; i++) s += u(xs[i]); return s }\nexport const f = () => use(mk(5))`, 'use', 'open'],
  ['a reader that pops', `${U}\n${MK}\nconst use = (xs) => { xs.pop(); let s = 0; for (let i = 0; i < 5; i++) s += u(xs[i]); return s }\nexport const f = () => use(mk(5))`, 'use', 'open'],
  ['a reader that shifts', `${U}\n${MK}\nconst use = (xs) => { xs.shift(); let s = 0; for (let i = 0; i < 5; i++) s += u(xs[i]); return s }\nexport const f = () => use(mk(5))`, 'use', 'open'],
  ['a reader that splices', `${U}\n${MK}\nconst use = (xs) => { xs.splice(1, 2); let s = 0; for (let i = 0; i < 5; i++) s += u(xs[i]); return s }\nexport const f = () => use(mk(5))`, 'use', 'open'],
  ['a reader that cuts the length', `${U}\n${MK}\nconst use = (xs) => { xs.length = 2; let s = 0; for (let i = 0; i < 5; i++) s += u(xs[i]); return s }\nexport const f = () => use(mk(5))`, 'use', 'open'],
  ['two counts through one reader', `${U}\n${MK}\nconst use = ${SUM(5)}\nexport const f = () => use(mk(5)) * 10000 + use(mk(6))`, 'use', 'open'],
  ['a build and a literal through one reader', `${U}\n${MK}\nconst use = ${SUM(5)}\nexport const f = () => use(mk(5)) * 10000 + use([1, 2])`, 'use', 'open'],
  ['a push more under a condition', `${U}\nconst mk = (n, c) => { const out = []; for (let i = 0; i < n; i++) out.push(i); if (c) out.push(99); return out }\nconst use = ${SUM(5)}\nexport const f = () => use(mk(5, false)) * 10000 + use(mk(5, true))`, 'use', 'open'],
  ['a loop that may leave before its count', `${U}\nconst mk = (n, stop) => { const out = []; for (let i = 0; i < n; i++) { if (i === stop) break; out.push(i) } return out }\nconst use = ${SUM(5)}\nexport const f = () => use(mk(5, 3)) * 10000 + use(mk(5, 9))`, 'use', 'open'],
  ['a loop that may return before its count', `${U}\nconst mk = (n, stop) => { const out = []; for (let i = 0; i < n; i++) { if (i === stop) return out; out.push(i) } return out }\nconst use = ${SUM(5)}\nexport const f = () => use(mk(5, 2)) * 10000 + use(mk(5, 9))`, 'use', 'open'],
  ['a loop a throw may end, caught in the builder', `${U}\nconst check = (i) => { if (i === 3) throw new Error('stop') }\nconst mk = (n) => { const out = []; try { for (let i = 0; i < n; i++) { check(i); out.push(i) } } catch (e) {} return out }\nconst use = ${SUM(5)}\nexport const f = () => use(mk(5))`, 'use', 'open'],
  ['a loop a throw may end, the array in a holder', `${U}\nconst box = { list: [0] }\nconst check = (i) => { if (i === 3) throw new Error('stop') }\nconst mk = (n) => { const out = []; box.list = out; for (let i = 0; i < n; i++) { check(i); out.push(i) } return out }\nconst use = ${SUM(5)}\nexport const f = () => { try { mk(5) } catch (e) {} return use(box.list) }`, 'use', 'open'],
  ['handed to a reader before the last push', `${U}\nconst use = ${SUM(5)}\nconst mk = (n) => { const out = []; let seen = 0; for (let i = 0; i < n; i++) { seen += use(out); out.push(i) } return seen + use(out) }\nexport const f = () => mk(5)`, 'use', 'open'],
  ['held by an object before the pushes, read between them', `${U}\nconst use = (o) => { const xs = o.list; let s = 0; for (let i = 0; i < 5; i++) s += u(xs[i]); return s }\nconst mk = (n) => { const out = []; const o = { list: out }; let seen = 0; for (let i = 0; i < n; i++) { seen += use(o); out.push(i) } return seen + use(o) }\nexport const f = () => mk(5)`, 'use', 'open'],
  ['yielded before the last push', `${U}\nfunction* mk(n) { const out = []; for (let i = 0; i < n; i++) { yield out; out.push(i) } yield out }\nconst use = ${SUM(4)}\nexport const f = () => { let t = 0; for (const xs of mk(4)) t += use(xs); return t }`, 'use', 'open'],
  ['what a constructor built, read by a method', `${U}\nclass K { constructor() { const a = []; for (let i = 0; i < 6; i++) a.push(i * 2); this.a = a } sum(n) { let s = 0; for (let i = 0; i < n; i++) s += u(this.a[i]); return s } }\nexport const f = () => new K().sum(6)`, /sum$/, 'in'],
  ['what a constructor built, read past its count', `${U}\nclass K { constructor() { const a = []; for (let i = 0; i < 6; i++) a.push(i * 2); this.a = a } sum(n) { let s = 0; for (let i = 0; i < n; i++) s += u(this.a[i]); return s } }\nexport const f = () => new K().sum(8)`, /sum$/, 'open'],
  ['what a constructor built and a method grows', `${U}\nclass K { constructor() { const a = []; for (let i = 0; i < 6; i++) a.push(i * 2); this.a = a } sum(n) { let s = 0; for (let i = 0; i < n; i++) s += u(this.a[i]); return s } more() { this.a.push(1) } }\nexport const f = () => { const k = new K(); const a = k.sum(6); k.more(); return a * 100000 + k.sum(6) }`, /sum$/, 'open'],
  ['a constructor that stores it before the pushes and reads between them', `${U}\nclass K { constructor() { const a = []; this.a = a; this.seen = 0; for (let i = 0; i < 6; i++) { this.seen += this.sum(6); a.push(i * 2) } } sum(n) { let s = 0; for (let i = 0; i < n; i++) s += u(this.a[i]); return s } }\nexport const f = () => { const k = new K(); return k.seen * 100 + k.sum(6) }`, /sum$/, 'open'],
  ['the module\'s, through a name taken before the pushes', `const ps = []\nconst alias = ps\nfor (let i = 0; i < 200; i++) ps.push(i)\n${U}\nexport const f = () => { let s = 0; for (let i = 0; i < 200; i++) s += u(alias[i]); return s + alias.length }`, 'f', 'in'],
  ['the module\'s, through a holder made before the pushes', `const ps = []\nconst holder = { list: ps }\nfor (let i = 0; i < 200; i++) ps.push(i * 0.5)\n${U}\nexport const f = () => { const xs = holder.list; let s = 0; for (let i = 0; i < 200; i++) s += u(xs[i]); return s + xs.length }`, 'f', 'in'],
  ['the module\'s, pushed in two loops and a nest', `const ps = []\nfor (let i = 0; i < 3; i++) ps.push(i)\nfor (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) ps.push(i * 10 + j)\n${U}\nexport const f = () => { let s = 0; for (let i = 0; i < 7; i++) s += u(ps[i]); return s + ps.length }`, 'f', 'in'],
  ['the module\'s, pushed through a name that holds one of two arrays', `const a = [], b = []\nconst ps = Math.random() < 2 ? a : b\nfor (let i = 0; i < 4; i++) ps.push(i)\n${U}\nexport const f = () => { let s = 0; for (let i = 0; i < 4; i++) s += u(b[i]) * 10 + u(a[i]); return s }`, 'f', 'open open'],
  ['the module\'s, read past its count', `const ps = []\nfor (let i = 0; i < 3; i++) ps.push(i)\n${U}\nexport const f = () => { let s = 0; for (let i = 0; i < 4; i++) s += u(ps[i]); return s + ps.length }`, 'f', 'open'],
  ['the module\'s, read by a function between two loops of pushes', `const ps = []\n${U}\nconst use = () => { let s = 0; for (let i = 0; i < 6; i++) s += u(ps[i]); return s }\nfor (let i = 0; i < 3; i++) ps.push(i)\nconst mid = use()\nfor (let i = 0; i < 3; i++) ps.push(i + 5)\nexport const f = () => mid * 100000 + use()`, 'use', 'open'],
  ['the module\'s, which a function pushes to', `const ps = []\nfor (let i = 0; i < 4; i++) ps.push(i)\n${U}\nexport const f = () => { let s = 0; for (let i = 0; i < 4; i++) s += u(ps[i]); ps.push(50); for (let i = 0; i < 4; i++) s += u(ps[i]); return s }`, 'f', 'open open'],
  ['the module\'s, which a function empties', `const ps = []\nfor (let i = 0; i < 4; i++) ps.push(i + 1)\n${U}\nexport const f = () => { let s = 0; for (let i = 0; i < 4; i++) s += u(ps[i]); ps.length = 0; for (let i = 0; i < 4; i++) s += u(ps[i]); return s }`, 'f', 'open open'],
  ['a gather through a built index', `${U}\nconst mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push((i * 3 + 1) % n); return out }\n${VALS}\n${GATHER(16)}\nexport const f = () => g(vals(16), mk(16))`, 'g', 'in in'],
  ['a gather of a gather', `const mk = (n, k) => { const out = []; for (let i = 0; i < n; i++) out.push((i * k + 1) % n); return out }\nconst mk2 = (n, k) => { const out = []; for (let i = 0; i < n; i++) out.push((i * k + 2) % n); return out }\n${VALS}\nconst g = (a, p, q) => { let s = 0; for (let i = 0; i < 8; i++) s += a[p[q[i]]]; return s }\nexport const f = () => g(vals(8), mk(8, 3), mk2(8, 5))`, 'g', 'in in in'],
  ['a gather whose index reaches past the values', `${U}\nconst mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i * 2); return out }\n${VALS}\n${GATHER(8)}\nexport const f = () => g(vals(8), mk(8))`, 'g', 'open in'],
  ['a gather by fractions', `${U}\nconst mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i * 0.5); return out }\n${VALS}\n${GATHER(4)}\nexport const f = () => g(vals(4), mk(4))`, 'g', 'open in'],
  ['a gather by an index below zero', `${U}\nconst mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i - 2); return out }\n${VALS}\n${GATHER(4)}\nexport const f = () => g(vals(4), mk(4))`, 'g', 'open in'],
  ['a gather by an index one element of which is undefined', `${U}\n${MK}\n${VALS}\n${GATHER(4)}\nexport const f = () => { const idx = mk(4); idx[1] = undefined; return g(vals(4), idx) }`, 'g', 'open in'],
  ['a gather by a literal index with a hole', `${U}\n${VALS}\n${GATHER(4)}\nexport const f = () => g(vals(4), [2, , 1, 0])`, 'g', 'open hole'],
  ['a gather by a literal index a later function shortens', `${U}\nconst idx = [2, 0, 1, 3], vals = [10, 20, 30, 40]\nconst g = () => { let s = 0; for (let i = 0; i < 4; i++) s += u(vals[idx[i]]); return s }\nconst cut = () => { idx.pop() }\nexport const f = () => { cut(); return g() }`, 'g', 'open open'],
  ['a gather by a literal index a later function stores a fraction in', `${U}\nconst idx = [2, 0, 1, 3], vals = [10, 20, 30, 40]\nconst g = () => { let s = 0; for (let i = 0; i < 4; i++) s += u(vals[idx[i]]); return s }\nconst spoil = () => { idx[1] = 0.5 }\nexport const f = () => { spoil(); return g() }`, 'g', 'open in'],
  ['a gather by an index one element of which is a string', `${U}\n${MK}\n${VALS}\n${GATHER(4)}\nexport const f = () => { const idx = mk(4); idx[1] = 'length'; return g(vals(4), idx) }`, 'g', 'open in'],
  // (the module's stores by index from empty: a counter from 0 that each round stores at leaves the
  // array as long as the loop's rounds, a count added once at init as counted pushes add theirs)
  ...APPENDED,
]
// (programs whose reading code is a closure, or whose arrays meet other builtins: the answer alone)
const steadyRuns = [
  ['a function declared after the pushes, called between them', `${U}\nfunction mk(n) { const out = []; let seen = 0; for (let i = 0; i < n; i++) { seen += sum(); out.push(i) } return seen + sum(); function sum() { let s = 0; for (let j = 0; j < 5; j++) s += u(out[j]); return s } }\nexport const f = () => mk(5)`],
  ['an arrow ahead of the array it names, called between the pushes', `${U}\nconst mk = (n) => { const sum = () => { let s = 0; for (let j = 0; j < 5; j++) s += u(out[j]); return s }; const out = []; let seen = 0; for (let i = 0; i < n; i++) { seen += sum(); out.push(i) } return seen + sum() }\nexport const f = () => mk(5)`],
  ['a closure made in the builder before the last push', `${U}\nconst mk = (n) => { const out = []; const peek = (k) => u(out[k]); let seen = 0; for (let i = 0; i < n; i++) { seen += peek(n - 1); out.push(i) } return seen + peek(n - 1) }\nexport const f = () => mk(5)`],
  ['closures made in the builder after the last push, one of which grows it', `${U}\nconst mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i * 2); return { at: (k) => u(out[k]), grow: () => out.push(7) } }\nexport const f = () => { const o = mk(4); let s = 0; for (let i = 0; i < 6; i++) s += o.at(i); o.grow(); for (let i = 0; i < 6; i++) s += o.at(i); return s }`],
  ['a closure summing what its maker built', `const mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i * 2); return () => { let s = 0; for (let i = 0; i < 6; i++) s += out[i]; return s } }\nexport const f = () => mk(6)() + mk(6)()`],
  ['a recursive builder reading the array of the call below', `${U}\nconst mk = (d) => { const out = []; const below = d > 0 ? mk(d - 1) : out; let s = 0; for (let i = 0; i < 4; i++) { s += u(below[i]); out.push(i + d) } return d === 2 ? [s] : out }\nexport const f = () => mk(2)[0]`],
  ['sorted, reversed, filled, joined and cut by the builtins', `${U}\nconst mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(n - i); return out }\nconst use = (xs) => { let s = 0; for (let i = 0; i < 5; i++) s = s * 3 + u(xs[i]); return s }\nexport const f = () => { const c = mk(5); c.sort((x, y) => x - y); const d = mk(5); d.reverse(); const e = mk(5); e.fill(undefined, 1, 3); const b = c.concat(mk(5)), t = d.slice(1); return [use(c), use(d), use(e), use(b), use(t)].join() }`],
  ['the module\'s own statements reading it as it grows', `const ps = []\n${U}\nfor (let i = 0; i < 3; i++) ps.push(i)\nlet mid = 0\nfor (let i = 0; i < 6; i++) mid += u(ps[i])\nfor (let i = 0; i < 3; i++) ps.push(i + 5)\nexport const f = () => { let s = 0; for (let i = 0; i < 6; i++) s += u(ps[i]); return mid * 100000 + s }`],
  ['a function\'s build the module pushes further', `${MK}\nconst ps = mk(3)\nfor (let i = 0; i < 4; i++) ps.push(i + 10)\n${U}\nconst use = ${SUM(8)}\nexport const f = () => use(ps)`],
  ['a function\'s build another function pushes further', `${MK}\nconst more = (xs) => { for (let i = 0; i < 4; i++) xs.push(i + 10); return xs }\n${U}\nconst use = ${SUM(8)}\nexport const f = () => use(more(mk(3)))`],
  ['a scatter through a built index', `${U}\nconst mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push((i * 5 + 2) % n); return out }\nconst zeros = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(0); return out }\nconst scatter = (a, idx) => { for (let i = 0; i < 8; i++) a[idx[i]] = i + 1; let s = 0; for (let i = 0; i < 8; i++) s = s * 3 + u(a[i]); return s }\nexport const f = () => scatter(zeros(8), mk(8))`],
  ['a scatter whose index reaches past its target', `${U}\nconst mk = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i * 2); return out }\nconst zeros = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(0); return out }\nconst scatter = (a, idx) => { for (let i = 0; i < 6; i++) a[idx[i]] = i + 1; let s = 0; for (let i = 0; i < 12; i++) s = s * 3 + u(a[i]); return s + a.length }\nexport const f = () => scatter(zeros(6), mk(6))`],
]

test('built length: a read another function bounds below it is present, and only there', () => {
  for (const [name, src, fn, reads] of steady) is(present(src, fn), reads, name)
})

test('built length: a store inside it leaves no hole, where no read asks for the length either', () => {
  // (the stores run from the last element down, no append; the reader hands the elements to a callback,
  // with no index of its own: only the store's span meets the open count)
  const src = `${MK}\nconst fill = (xs) => { for (let i = 4; i >= 0; i--) xs[i] = i * 2 }\nconst use = (xs) => xs.reduce((s, v) => s + v, 0)\nexport const f = () => { const a = mk(5); fill(a); return use(a) }`
  compile(src, { optimize: 0 })
  const fn = ctx.funcs.map.get('use'), xs = JSON.parse(JSON.stringify(fn.sig.params.map(p => p.name)))[0]
  ok(!hasTag(ctx.summary.at(fn.body).elemKindOf(xs), K.ABSENT), 'the elements are all there')
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `at ${optimize}`)
})

test('built length: a read two statements share keeps its verdict in the one load it becomes', () => {
  // (compile/cse-load.js runs after the last summary and reads the element once for both: the load left is the first read's own node)
  const src = `${MK}\nconst A = mk(64)\nconst use = (xs, w) => { let s = 0, t = 0; for (let i = 0; i < 64; i++) { s += xs[i] * w; t += xs[i] + s } return s + t }\nexport const f = () => use(A, 2) + use(A, 3)`
  for (const optimize of levels(2, 'speed')) ok(/^in( in)*$/.test(present(src, 'use', optimize)), `every read left is inside the length at ${optimize}: ${present(src, 'use', optimize)}`)
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `at ${optimize}`)
})

// The second solve walks every function from its first round, where the first reaches a
// callee a round after its caller. A parameter's hull comes a round after its kind, so a
// function walked in the round that binds it read an element bounded by that hull as
// "maybe absent", for good: a read there waits for the round that binds the function, as
// its stores do (summary `runs`).
test('built length: a read in a function no call has bound yet waits for its parameter\'s hull', () => {
  const program = (p) => `${MK}\nconst idx = mk(8)\n${p}
    class V { constructor(x = 0, y = 0) { this.x = x; this.y = y } from(array, offset = 0) { this.x = array[offset]; this.y = array[offset + 1]; return this } len() { return this.x * this.x + this.y * this.y } }
    const a = new V(), b = new V()
    const count = () => { let s = 0; for (let i = 0; i < 8; i++) s += idx[i]; return s }
    const ray = (out) => { let s = 0; for (let k = 0; k < 4; k++) for (let i = 0; i < 4; i++) { a.from(p, i * 4); b.from(p, i * 4 + 2); s += a.len() + b.len() } out[1] = s }
    const run = (out) => { out[0] = count(); ray(out) }
    export let f = () => { const out = new Float64Array(3); for (let i = 0; i < 3; i++) run(out); return out[0] + out[1] }`
  const holders = {
    'a typed array': `const p = new Float32Array(16)\nfor (let i = 0; i < p.length; i++) p[i] = i * 0.5`,
    'an array of fixed length': `const p = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8]`,
  }
  for (const [name, p] of Object.entries(holders)) {
    const src = program(p)
    compile(src, { optimize: 0 })
    const fn = ctx.funcs.list.find(f => /len$/.test(f.name)), view = ctx.summary.at(fn.body), fields = []
    const read = (n) => { if (!Array.isArray(n)) return; if (n[0] === '.' && (n[2] === 'x' || n[2] === 'y')) fields.push(hasTag(view.kindOfExpr(n), K.ABSENT) ? 'maybe absent' : 'there'); for (let i = 1; i < n.length; i++) read(n[i]) }
    read(fn.body)
    is(fields.join(), 'there,there,there,there', `${name}: the fields it fills are Numbers`)
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
  }
})

test('built length: a build the module pushes further is neither\'s', () => {
  // (the module's counted pushes resize nothing by the summary's count of them: the build's length is not the array's)
  const src = `${MK}\nconst ps = mk(3)\nfor (let i = 0; i < 4; i++) ps.push(i + 10)\n${use}\nexport const f = () => use(ps)`
  is(builtLen(src, 'use', 'xs'), null)
  is(builtLen(`${MK}\n${use}\nexport const f = () => use(mk(3))`, 'use', 'xs'), 3, 'the build alone keeps its length')
  // (the module's own array is the frozen length's to answer, by name: its statements read it as it grows)
  compile(`const ps = []\nfor (let i = 0; i < 4; i++) ps.push(i)\nlet n = 0\nfor (let i = 0; i < ps.length; i++) n += ps[i]\nexport const f = () => n + ps.length`, { optimize: 0 })
  is(ctx.summary.at(undefined).builtLenOf('ps'), null, 'the module\'s own has none')
})

test('built length: every such program answers as the host', () => {
  for (const [name, src] of [...steady, ...steadyRuns])
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
})

// A store inside the length an array was built to is the cell's own store, as a read there is the
// cell's own load (query builtArrayStore): an index the walk holds a span of integers, from 0 up,
// below that length, in code that meets the array built. Nothing grows, so the store asks no
// length and calls no helper; the block may have moved while it was built, so the store goes by
// the hop its holder needs. Each element store of a function in source order: `in` where the
// summary holds it so.
const storedIn = (src, scope) => {
  compile(src, { optimize: 0 })
  const fn = ctx.funcs.list.find(f => f.name === scope), view = ctx.summary.at(fn.body), out = []
  const visit = (n) => {
    if (!Array.isArray(n)) return
    if (n[0] === '=' && Array.isArray(n[1]) && n[1][0] === '[]') out.push(view.builtArrayStore(n[1]) ? 'in' : 'open')
    for (let i = 1; i < n.length; i++) visit(n[i])
  }
  visit(fn.body)
  return out.join(' ')
}
const PS = (n) => `const ps = []\nfor (let i = 0; i < ${n}; i++) ps.push(i)`
// [what, source, the storing function, its stores]
const builtStores = [
  ['a build stored to by another function under its count', `${MK}\nconst fill = (xs) => { for (let i = 0; i < 5; i++) xs[i] = i * 2 + 1; return xs.length }\nexport const f = () => { const a = mk(5); return fill(a) * 1000 + a[0] + a[4] }`, 'fill', 'in'],
  ['built and stored to in one function', `export const f = () => { const xs = []; for (let i = 0; i < 6; i++) xs.push(i); for (let i = 0; i < 6; i++) xs[i] = xs[i] * 2 + 1; return xs[5] * 100 + xs.length }`, 'f', 'in'],
  ['stored to at a parameter every call keeps under its count', `${MK}\nconst put = (xs, k) => { xs[k] = 7; return xs.length }\nexport const f = () => { const a = mk(5); return put(a, 2) * 1000 + put(a, 4) * 100 + a[2] * 10 + a[4] }`, 'put', 'in'],
  ['stored to at a parameter one call puts at its count', `${MK}\nconst put = (xs, k) => { xs[k] = 7; return xs.length }\nexport const f = () => { const a = mk(5); return put(a, 2) * 1000 + put(a, 5) * 100 + a[2] * 10 + a[5] }`, 'put', 'open'],
  ['stored to at its count', `${MK}\nconst put = (xs) => { xs[5] = 7; return xs.length }\nexport const f = () => { const a = mk(5); return put(a) * 100 + a[5] }`, 'put', 'open'],
  ['stored to under and at its count', `${MK}\nconst fill = (xs) => { for (let i = 0; i < 6; i++) xs[i] = i + 1; return xs.length }\nexport const f = () => { const a = mk(5); return fill(a) * 100 + a[5] }`, 'fill', 'open'],
  ['stored to by a reader that pushes first', `${MK}\nconst fill = (xs) => { xs.push(9); for (let i = 0; i < 5; i++) xs[i] = 1; return xs.length }\nexport const f = () => { const a = mk(5); return fill(a) * 100 + a[5] + a[0] }`, 'fill', 'open'],
  ['stored to at a fraction of its count', `${MK}\nconst fill = (xs) => { for (let i = 0; i < 4; i++) xs[i * 0.5] = 9; return xs.length }\nexport const f = () => { const a = mk(5); return fill(a) * 10000 + a[0] * 100 + a[1] * 10 + a[2] }`, 'fill', 'open'],
  ['the module\'s, stored to by a function under its count', `${PS(8)}\nexport const f = () => { for (let i = 0; i < 8; i++) ps[i] = ps[i] * 2 + 1; let s = 0; for (let i = 0; i < 8; i++) s += ps[i]; return s * 100 + ps.length }`, 'f', 'in'],
  ['the module\'s, stored to at its count', `${PS(8)}\nexport const f = () => { ps[8] = 5; return ps.length * 100 + ps[8] }`, 'f', 'open'],
  // (a guard keeps the index below the length and says nothing of 0: `ps[-2]` names a property)
  ['the module\'s, stored to under a guard from below zero', `${PS(100)}\nexport const f = () => { for (let i = -2; i < 50; i++) if (i < ps.length) ps[i] = 7; return ps.length * 1000 + ps[0] + ps[49] + ps[50] }`, 'f', 'open'],
  // (a name taken before the pushes holds the block's first place, which forwards: the arrays pushed between move it)
  ['the module\'s, stored to through a name taken before it moved', `const ps = []\nlet alias = ps\nconst pad = []\nfor (let i = 0; i < 100; i++) { ps.push(i); pad.push([i, i]) }\nexport const swap = () => { alias = ps; return 0 }\nexport const f = () => { for (let i = 0; i < 100; i++) alias[i] = i * 2 + 1; return ps[99] * 1000 + ps.length + pad.length }`, 'f', 'in'],
]
// (stores of the module's own statements, which meet the array as it grows: the answer alone)
const builtStoreRuns = [
  ['the module\'s, stored to by its own statements past what it has', `const ps = []\nfor (let i = 0; i < 4; i++) ps.push(i)\nfor (let i = 0; i < 8; i++) ps[i] = i * 3\nfor (let i = 0; i < 4; i++) ps.push(i)\nexport const f = () => ps.length * 1000 + ps[7] + ps[11]`],
  ['the module\'s, stored to by its own statements between its pushes', `const ps = []\nfor (let i = 0; i < 4; i++) ps.push(i)\nfor (let i = 0; i < 4; i++) ps[i] = i * 3 + 1\nfor (let i = 0; i < 4; i++) ps.push(i)\nexport const f = () => ps.length * 1000 + ps[3] + ps[7]`],
]

test('built length: a store another function bounds below it is inside, and only there', () => {
  for (const [name, src, fn, stores] of builtStores) is(storedIn(src, fn), stores, name)
})

test('built length: a store inside it is the cell\'s own, with no helper and no test of the reset\'s save in its loop', () => {
  if (belowOpt(2)) return
  for (const [name, src, fn, stores] of builtStores) {
    if (stores !== 'in') continue
    // (a function spliced into its caller has no text of its own: the export's, which then holds its loop)
    const body = funcWat(wat(src, { optimize: 2 }), fn, 'f')
    ok(!/__arr_set_idx_ptr|__arr_set_num/.test(body), `${name}: no store helper`)
    // (a durable array is saved for the reset once, ahead of the loop that runs: the bitmap's test is not in it,
    // the loop's own text to its closing paren. An array the split's proof does not reach has a second loop
    // after it, for one shorter than the bound, and that loop's save stands between the two.)
    const loop = body.indexOf('(loop')
    let end = loop, depth = 0
    if (loop >= 0) do { depth += body[end] === '(' ? 1 : body[end] === ')' ? -1 : 0; end++ } while (depth > 0)
    ok(loop < 0 || !body.slice(loop, end).includes('__durable_arr_seen'), `${name}: the save's test is ahead of the loop`)
  }
})

test('built length: every program storing so answers as the host', () => {
  for (const [name, src] of [...builtStores, ...builtStoreRuns])
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
})

// A construction a loop fills whole holds no hole: the loop at once after it stores each index
// below the count, the count being the loop's bound by its own name, by the same integer, or as
// the array's own length; the value may read a count nothing writes again (summary/index.js
// covers, countBound).
const WHOLE = [
  ['the array\'s own length', `const t = new Array(8); for (let i = 0; i < t.length; i++) t[i] = i * 2`],
  ['the same integer', `const t = new Array(8); for (let i = 0; i < 8; i++) t[i] = i * 2`],
  ['a name that holds it', `const N = 8\nconst t = new Array(N); for (let i = 0; i < N; i++) t[i] = i * 2`],
  ['a name, and its integer as the bound', `const N = 8\nconst t = new Array(N); for (let i = 0; i < 8; i++) t[i] = i * 2`],
  ['a value that reads the count', `const N = 8\nconst t = new Array(N); for (let i = 0; i < N; i++) t[i] = (i * 3 + 1) % N`],
]
const HOLED = [
  ['a bound short of the count', `const t = new Array(8); for (let i = 0; i < 7; i++) t[i] = i * 2`],
  ['a name short of the count', `const N = 8, M = 7\nconst t = new Array(N); for (let i = 0; i < M; i++) t[i] = i * 2`],
  ['another array\'s length', `const w = new Array(7)\nconst t = new Array(8); for (let i = 0; i < w.length; i++) t[i] = i * 2`],
  ['a value that reads the array', `const t = new Array(8); for (let i = 0; i < 8; i++) t[i] = t[7 - i] === undefined ? 1 : 2`],
  ['a loop from one', `const t = new Array(8); for (let i = 1; i < 8; i++) t[i] = i * 2`],
]
const READS = `export const f = () => { let s = 0; for (let i = 0; i < 8; i++) s += u(t[i]); return s }`
// (a count the caller gives: read under the array's own length; one the value moves fills nothing)
const GIVEN = (count, value) => `export const f = (n) => { ${count}; const t = new Array(m); for (let i = 0; i < m; i++) t[i] = ${value}; let s = 0; for (let i = 0; i < t.length; i++) { const v = t[i]; s += v === undefined ? 1000 : v } return s }`
test('fixed length: a construction a loop fills whole holds no hole', () => {
  for (const [what, make] of WHOLE) is(present(`${U}\n${make}\n${READS}`, 'f'), 'in', what)
  for (const [what, make] of HOLED) is(present(`${U}\n${make}\n${READS}`, 'f'), 'hole', what)
  is(present(GIVEN('const m = n', '(i * 3 + 1) % m'), 'f'), 'in', 'a value that reads a count held for good')
  is(present(GIVEN('let m = n', '(m = 3)'), 'f'), 'hole', 'a value that moves the count')
  for (const [what, make] of [...WHOLE, ...HOLED]) for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(`${U}\n${make}\n${READS}`, 'f', [], { optimize }, `${what} at ${optimize}`)
  for (const [count, value] of [['const m = n', '(i * 3 + 1) % m'], ['let m = n', '(m = 3)']])
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) for (const n of [8, 0, 5]) agree(GIVEN(count, value), 'f', [n], { optimize }, `${count}, ${value}: f(${n}) at ${optimize}`)
})

// An element read whose counter the walk found inside the fixed length is
// present, by node: a field of it reads its slot, an element of it its cell.
test('fixed length: a counted read of an array of one shape reads slots and cells directly', () => {
  const src = `const planes = [{ normal: [0, 1, 0], constant: 2 }, { normal: [1, 0, 0], constant: -1 }, { normal: [0, 0, 1], constant: 3 }]
    export const f = (x, y, z) => { let s = 0; for (let i = 0; i < 3; i++) { const n = planes[i].normal; s += n[0] * x + n[1] * y + n[2] * z + planes[i].constant } return s }`
  for (const optimize of levels(0, 2, 3)) agree(src, 'f', [1, 2, 3], { optimize }, `at ${optimize}`)
  for (const optimize of levels(2, 3)) {
    const body = funcWat(wat(src, { optimize }), 'f')
    ok(!/__dyn_get|__ptr_offset|__throw_property_nullish/.test(body), `no lookup, follow or check at ${optimize}`)
  }
  const warnings = []
  compile(src, { warnings: w => warnings.push(w), optimize: 2 })
  ok(!warnings.some(e => e.code === 'deopt-prop-read'), 'no dynamic property read')
})

// A name a statement checked (an element or a field read threw for a missing
// receiver) holds an object for the rest of its block: the later reads check
// nothing, and a missing receiver still throws where the first read is.
test('present receiver: one check per block for the fields of a nullable element', () => {
  const src = `const bones = []
    for (let i = 0; i < 4; i++) bones.push({ start: [i, 0, 0], end: [i + 1, 0, 0], len: 1 })
    export const f = (k, n) => { let s = 0; for (let i = 0; i < n; i++) { const b = bones[i]; const st = b.start; const en = b.end; s += st[0] * k + en[0] + b.len } return s }
    export const g = (i) => { const b = bones[i]; try { return b.start[0] + b.end[0] } catch (e) { return e instanceof TypeError ? -1 : -2 } }`
  for (const optimize of levels(0, 2, 3)) {
    agree(src, 'f', [2, 4], { optimize }, `every bone at ${optimize}`)
    agree(src, 'g', [1], { optimize }, `a bone that is there at ${optimize}`)
    agree(src, 'g', [9], { optimize }, `a bone that is not at ${optimize}`)
  }
  for (const optimize of levels(2, 3)) {
    const body = funcWat(wat(src, { optimize }), 'f')
    let loops=0
    walk(parseWat(body),n=>{
      if(n[0]!=='loop')return
      loops++
      ok((JSON.stringify(n).match(/__throw_property_nullish/g) || []).length <= 1, `at most one check in each loop at ${optimize}`)
    })
    ok(loops>0,'the guarded loop paths remain present')
  }
})

// A call through a function's property (`m.assign = nz`, stdlib's out-buffer
// variants) or an alias of it is the function's own call (plan/scope.js
// devirtGlobalCalls rewrites the site; the summary reads the property's
// closure): the array passed keeps its count, the callee inlines, and the
// stores are the cell's own, as through the direct call.
test('fixed length: an out-buffer through a function property keeps its count', () => {
  const nz = `function nz(v, out, s, o) { out[o] = v; out[o + s] = 0; return out }
    function m(v) { return nz(v, [0, 0], 1, 0) }
    m.assign = nz
    const W = [0, 0]`
  const direct = nz + `\nexport const f = (x) => { nz(x * 2, W, 1, 0); return W[0] * 2 + W[1] }`
  const prop = nz + `\nexport const f = (x) => { m.assign(x * 2, W, 1, 0); return W[0] * 2 + W[1] }`
  const alias = nz + `\nconst nrm = m.assign\nexport const f = (x) => { nrm(x * 2, W, 1, 0); return W[0] * 2 + W[1] }`
  const held = nz + `\nconst keep = [m.assign]\nexport const f = (x) => { m.assign(x * 2, W, 1, 0); return W[0] * 2 + W[1] + keep.length }`
  is(fixedLen(prop, null, 'W'), 2, 'the property call passes W to nz')
  is(fixedLen(alias, null, 'W'), 2, 'the alias passes W to nz')
  for (const optimize of levels(0, 2, 3)) for (const [name, src] of Object.entries({ direct, prop, alias, held })) agree(src, 'f', [0.5], { optimize }, `${name} at ${optimize}`)
  if (belowOpt(2)) return
  const stores = (src) => (funcWat(wat(src, { optimize: 3 }), 'f') || '').match(/__arr_set_idx/g)?.length ?? 0
  is(stores(prop), stores(direct), 'the property call stores as the direct call does')
  is(stores(alias), stores(direct), 'the alias stores as the direct call does')
  is(stores(direct), 0, 'the direct call stores into the cell')
})

// A loop's test bounds its counter at every read ahead of the counter's first write: a `while`
// that ends in its step reads inside the array as the `for` it spells does (the read is the bare
// load at emit, so the lanes take the loop; module/array.js, emit/i32-bounds.js rangeHere).
// Past a write of the name the test says nothing: a
// read after the step, after a write in a branch, or in an inner loop that writes the name is
// tested, and one past the end answers undefined (`u` makes it 1000).
test('fixed length: a read under a while\'s test is inside the array until the counter is written', () => {
  const N = 67
  const head = `${U}
const N = ${N}
const a = []
for (let i = 0; i < N; i++) a.push(((i * 37 + 11) % 64) * 0.25 - 3)
const bytes = new Uint8Array([3, 200, 5, 250, 1, 9, 100, 2])
`
  // [name, body, in lanes at 'speed' (null: either: a read tested in lanes lifts too, vectorize/superword.js guarded)]
  const rows = [
    ['a while that ends in its step', `let s = 0, i = 0; while (i < N) { s += a[i]; i++ } return s`, true],
    ['a do-while that ends in its step', `let s = 0, i = 0; do { s += a[i]; i++ } while (i < N); return s`, true],
    ['from a start past zero, to a bound within', `let s = 0, i = 3; while (i <= N - 2) { s += a[i]; i += 1 } return s`, true],
    ['the read past the end, one cell on', `let s = 0, i = 0; while (i < N) { s += u(a[i + 1]); i++ } return s`, null],
    ['the read after the step', `let s = 0, i = 0; while (i < N) { i++; s += u(a[i]) } return s`, false],
    ['from a start below zero', `let s = 0, i = -2; while (i < N) { s += u(a[i]); i++ } return s`, null],
    ['a counter a closure steps', `let s = 0, i = 0; const bump = () => { i++ }; while (i < N) { bump(); s += u(a[i]) } return s`, false],
    ['a name of a byte\'s range, written in an inner loop', `let s = 0, k = 0, b = bytes[k++]; while (b < N) { for (let j = 0; j < 2; j++) { s += u(a[b]); b = bytes[k++ & 7] } if (k > 40) break } return s`, null],
    ['a name of a byte\'s range, written by an inner loop\'s step', `let s = 0, k = 0, b = bytes[k++]; while (b < N) { for (let j = 0; j < 2; j++, b = bytes[k++ & 7]) s += u(a[b]); if (k > 40) break } return s`, null],
    ['a name of a byte\'s range, written by an inner loop\'s test', `let s = 0, k = 0, b = bytes[k++]; while (b < N) { for (let j = 0; j < 2 && (b = bytes[k++ & 7]) < 300; j++) s += u(a[b]); if (k > 40) break } return s`, null],
    ['a name of a byte\'s range, written in a branch ahead of the read', `let s = 0, k = 0, b = bytes[k++]; while (b < N) { if (k & 1) b = bytes[k++ & 7]; s += u(a[b]); b = bytes[k++ & 7]; if (k > 40) break } return s`, null],
    ['a name of a byte\'s range, read ahead of its write', `let s = 0, k = 0, b = bytes[k++ & 7]; while (b < N) { s += a[b]; b = bytes[k++ & 7]; if (k > 40) break } return s`, null],
  ]
  for (const [name, body, lanes] of rows) {
    const src = `${head}export const f = () => { ${body} }`
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
    if (lanes !== null && !belowOpt(2)) is(/v128/.test(funcWat(wat(src, { optimize: 'speed' }), 'f')), lanes, `${name}: ${lanes ? 'in lanes' : 'no lanes'} at speed`)
  }
})

// (a test for a missing value is spelled as an index's is where an arm that throws stands last: optimize/cold-arms.js)
const PLAIN = { level: 'speed', coldArms: false }

// A test of a counter's bit field, `(i & 7) === 0`, leaves the counter on each arm the least and the
// greatest values of its hull that come out so: bench/threescene's `(i & 7) === 0 ? root : world[i - 1]`
// reads `world[i - 1]` with `i` at 1 or more, inside the array, and its loop needs no copy for a
// read past it. A counter from below zero, a field whose arm reaches past the count and a counter
// written on the arm keep their reads tested.
test('fixed length: an arm of a test of a counter\'s bit field reads inside the array', () => {
  const head = `${U}
const N = 64
const a = [], w = []
for (let i = 0; i < N; i++) { a.push(i * 0.5 - 3); w.push({ x: i }) }
const root = { x: -1 }
`
  // [name, body, tested at speed]
  const rows = [
    ['the arm that fails', `let s = 0; for (let i = 0; i < N; i++) s += (i & 7) === 0 ? 1 : a[i - 1]; return s`, false],
    ['the arm that holds', `let s = 0; for (let i = 0; i < N; i++) s += (i & 7) !== 0 ? a[i - 1] : 1; return s`, false],
    ['a record read through the arm', `let s = 0; for (let i = 0; i < N; i++) { const p = (i & 7) === 0 ? root : w[i - 1]; s += p.x } return s`, false],
    ['past a test that skips the round', `let s = 0; for (let i = 0; i < N; i++) { if ((i & 3) === 0) continue; s += a[i - 1] } return s`, false],
    ['a field of the low bits held', `let s = 0; for (let i = 0; i < N; i++) s += (i & 7) === 1 ? a[i - 1] : 0; return s`, false],
    ['from below zero', `let s = 0; for (let i = -9; i < N; i++) s += (i & 7) !== 0 ? u(a[i - 1]) : 1; return s`, true],
    ['an arm reaching past the count', `let s = 0; for (let i = 0; i <= N + 9; i++) s += (i & 7) === 1 ? u(a[i + 6]) : 0; return s`, true],
    ['a counter written on the arm', `let s = 0; for (let i = 0; i < N; i++) { let j = i; if ((j & 7) !== 0) { j -= 8; s += u(a[j - 1]) } } return s`, true],
  ]
  for (const [name, body, tested] of rows) {
    const src = `${head}export const f = () => { ${body} }`
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
    if (!belowOpt(2)) is(/i32\.(?:lt|ge)_u/.test(funcWat(wat(src, { optimize: PLAIN }), 'f')), tested, `${name}: ${tested ? 'tested' : 'no test'} at speed`)
  }
})

// An array method's loop walks an array inside the length it was built to as it walks one of
// fixed length (module/array/callback.js hoistArrayValue): no test of the index against the
// length at each element, no storage resolved again, so a fold of its elements is the loop
// the lanes take. A callback that resizes its receiver leaves it no built length, and the
// walk keeps its tests: an element pushed in the walk is not visited, one popped is skipped.
test('built length: an array method walks a built array as a fixed one', () => {
  const head = `${U}
const N = 67
const xs = []
for (let i = 0; i < N; i++) xs.push(((i * 37 + 11) % 64) * 0.25 - 3)
const grow = []
for (let i = 0; i < 8; i++) grow.push(i + 0.5)
const shrink = []
for (let i = 0; i < 8; i++) shrink.push(i + 0.5)
const made = () => { const out = []; for (let i = 0; i < 40; i++) out.push(i * 0.5 - 4); return out }
`
  // [name, body, in lanes at 'speed' (null: either)]
  const rows = [
    ['reduce', `return xs.reduce((s, x) => s + x, 0)`, true],
    ['reduce with no seed', `return xs.reduce((s, x) => s + x)`, null],
    ['forEach', `let s = 0; xs.forEach(x => { s += x }); return s`, true],
    ['map then a sum', `let s = 0; const m = xs.map(x => x * 2); for (let i = 0; i < m.length; i++) s += m[i]; return s + m.length`, null],
    ['filter', `const m = xs.filter(x => x > 2); return m.length * 1000 + m[0]`, null],
    ['some, every, findIndex', `return (xs.some(x => x > 12) ? 1 : 0) + (xs.every(x => x > -4) ? 10 : 0) + xs.findIndex(x => x === 5.5) * 100`, null],
    ['reduce over an array a function builds', `return made().reduce((s, x) => s + x, 0)`, null],
    ['forEach with the index and the array', `let s = 0; xs.forEach((x, i, a) => { s += x * i + a.length }); return s`, null],
    ['a callback that pushes to its receiver', `let s = 0; grow.forEach(x => { if (grow.length < 12) grow.push(x + 100); s += x }); return s * 1000 + grow.length`, null],
    ['a callback that pops its receiver', `let s = 0; shrink.forEach((x, i) => { if (i === 2) { shrink.pop(); shrink.pop() } s += u(x) }); return s * 1000 + shrink.length`, null],
  ]
  for (const [name, body, lanes] of rows) {
    const src = `${head}export const f = () => { ${body} }`
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
    if (lanes !== null && !belowOpt(2)) is(/v128\.load/.test(funcWat(wat(src, { optimize: 'speed' }), 'f')), lanes, `${name}: ${lanes ? 'in lanes' : 'no lanes'} at speed`)
  }
})

// An array a module binding holds once an init call has built it, `let xs` and
// `xs = []; for (…) xs.push(v)` in a function: the gallery's form. A reader meets the
// binding empty, and throws, or whole: the summary holds the built length for it where
// nothing can run between the assignment and the last push but the build itself
// (src/summary/index.js buildsLate), the read goes through the name (module/array.js,
// directArray), and its test of the name leaves a loop it holds in every pass
// (optimize/licm.js hoistLoopGuards), so the loop is the one over a module constant.
// Each program's calls answer as the host's, a throw for a throw.
test('built length: an array a module binding holds once an init call built it is read as one built', () => {
  const head = `${U}
const N = 67
let xs, idx, ys, zs, ws, keep, two, odd, own, mine, tmp, ra, rb, vs, more, sr
let st, sk, nm, ne, sf, sb, rc, rw, wf, bb
let bn = 1
let nul = null, maybe = null, from = null
let seen = -1, hits = 0
const out = new Float64Array(N)
export const fill = () => { xs = []; for (let i = 0; i < N; i++) xs.push(i * 0.5 - 3); idx = []; for (let i = 0; i < N; i++) idx.push((i * 37 + 11) % N); return 0 }
export const sum = () => { let s = 0; for (let i = 0; i < N; i++) s += xs[i]; return s }
export const gather = () => { let s = 0; for (let i = 0; i < N; i++) s += xs[idx[i]]; return s }
export const upTo = (n) => { let s = 0; for (let i = 0; i < n; i++) s += u(xs[i]); return s }
export const rows = (m) => { let s = 0; for (let j = 0; j < m; j++) for (let i = 0; i < N; i++) s += xs[i] * (j + 1); return s }
export const fillSum = () => { mine = []; for (let i = 0; i < N; i++) mine.push(i * 0.25); let s = 0; for (let i = 0; i < N; i++) s += mine[i]; return s }
const holesY = () => { let n = 0; for (let i = 0; i < N; i++) if (ys[i] === undefined) n++; return n }
export const spied = () => { ys = []; for (let i = 0; i < N; i++) { ys.push(i); if (i === 3) seen = holesY() } return seen * 1000 + holesY() }
const holesV = () => { let n = 0; for (let i = 0; i < N; i++) if (vs[i] === undefined) n++; return n }
const peekV = (i) => { if (i === 3) seen = holesV(); return 0 }
export const peeked = () => { vs = []; for (let i = 0; i < N; i++) vs.push(i + peekV(i)); return seen * 1000 + holesV() }
const holesZ = () => { let n = 0; for (let i = 0; i < N; i++) if (zs[i] === undefined) n++; return n }
const conv = { valueOf() { if (hits++ === 3) seen = holesZ(); return 2 } }
export const converted = () => { hits = 0; zs = []; for (let i = 0; i < N; i++) zs.push(conv * i); return seen * 1000 + holesZ() + zs[5] }
export const again = () => { if (ws) ws.push(99); ws = []; for (let i = 0; i < N; i++) ws.push(i); return ws.length }
export const kept = () => { again(); keep = ws; again(); let s = 0; for (let i = 0; i <= N; i++) s += u(keep[i]); return keep.length * 100000 + s }
export const short = () => { two = []; for (let i = 0; i < 5; i++) two.push(i); return 0 }
export const long = () => { two = []; for (let i = 0; i < N; i++) two.push(i); return 0 }
export const both = () => { let s = 0; for (let i = 0; i < N; i++) s += u(two[i]); return s }
export const halved = () => { odd = []; for (let i = 0; i < N; i++) if (i % 2) odd.push(i); let s = 0; for (let i = 0; i < N; i++) s += u(odd[i]); return s }
export const touched = () => { own = []; for (let i = 0; i < N; i++) { own.push(i); own[0] = own.length } let s = 0; for (let i = 0; i < N; i++) s += own[i]; return s }
export const tried = () => { let n = -1, s = 0; try { for (let i = 0; i < N; i++) { n = i; s += xs[i] } } catch (e) { return n } return s }
export const storing = () => { let s = 0; for (let i = 0; i < N; i++) { out[i] = i + 1; s += xs[i] } return s }
export const out0 = () => out[0]
const bump = () => { hits++; return 0 }
export const called = () => { hits = 0; let s = 0; try { for (let i = 0; i < N; i++) { s += bump() + xs[i] } } catch (e) { s = -1 } return s * 1000 + hits }
export const dot = () => { let s = 0; for (let i = 0; i < N; i++) s += xs[i] * ys[i]; return s }
export const mkMore = () => { more = []; for (let i = 0; i < N; i++) more.push(i); return 0 }
export const addMore = () => { more.push(7); return more.length }
export const readMore = () => { let s = 0; for (let i = 0; i <= N; i++) s += u(more[i]); return s }
export const selfRead = () => { sr = []; let n = 0; for (let i = 0; i < N; i++) { sr.push(i); if (sr[N - 1] === undefined) n++ } return n }
export const dropping = () => { tmp = [7, 8]; let s = 0; for (let i = 0; i < N; i++) { s += tmp[0]; tmp = undefined } return s }
export const mkNul = () => { nul = []; for (let i = 0; i < N; i++) nul.push(i * 0.25); return 0 }
export const sumNul = () => { let s = 0; for (let i = 0; i < N; i++) s += nul[i]; return s }
export const counts = () => { let n = 0, s = 0; for (let i = 0; i < N; i++) { if (seen < 1e9) n++; s += u(xs[0]) } return n * 100000 + s }
export const armed = () => { hits = 0; let s = 0; try { for (let i = 0; i < N; i++) { if (i === 0) bump(); s += xs[i] } } catch (e) { s = -1 } return s * 1000 + hits }
export const rebound = () => { ra = [10, 20]; rb = [30, 40]; return ra[(ra = rb, 1)] * 100 + ra[0] }
export const stopBuild = (at) => { st = []; for (let i = 0; i < N; i++) { if (i === at) throw 1; st.push(i + 1) } return 0 }
export const readStop = () => { let s = 0; for (let i = 0; i < N; i++) s += st[i] === undefined ? 1000 : st[i]; return s * 100 + st.length }
export const skipBuild = (skip) => { sk = []; if (skip) return 0; for (let i = 0; i < N; i++) sk.push(i + 1); return 1 }
export const readSkip = () => { let s = 0; for (let i = 0; i < N; i++) s += sk[i] === undefined ? 1000 : sk[i]; return s * 100 + sk.length }
export const setMaybe = (k) => { maybe = k ? { x: 2 } : null; return 0 }
export const memberBuild = () => { nm = []; for (let i = 0; i < N; i++) nm.push(maybe.x + i); return 0 }
export const readMember = () => { let s = 0; for (let i = 0; i < N; i++) s += nm[i] === undefined ? 1000 : nm[i]; return s * 100 + nm.length }
export const setFrom = (k) => { from = k ? [1, 2, 3] : null; return 0 }
export const elementBuild = () => { ne = []; for (let i = 0; i < N; i++) ne.push(from[i % 3] + i); return 0 }
export const readElement = () => { let s = 0; for (let i = 0; i < N; i++) s += ne[i] === undefined ? 1000 : ne[i]; return s * 100 + ne.length }
export const stopFill = (at) => { sf = []; for (let i = 0; i < N; i++) { if (i === at) throw 1; sf[i] = i + 1 } return 0 }
export const readFill = () => { let s = 0; for (let i = 0; i < N; i++) s += sf[i] === undefined ? 1000 : sf[i]; return s * 100 + sf.length }
export const blockBuild = (skip) => { sb = []; out: { if (skip) break out; for (let i = 0; i < N; i++) sb.push(i + 1) } return 0 }
export const readBlock = () => { let s = 0; for (let i = 0; i < N; i++) s += sb[i] === undefined ? 1000 : sb[i]; return s * 100 + sb.length }
export const setBn = (k) => { bn = k ? 10n : 1; return 0 }
export const bigBuild = () => { bb = []; for (let i = 0; i < N; i++) bb.push(bn * 2 + i); return 0 }
export const readBig = () => { let s = 0; for (let i = 0; i < N; i++) s += bb[i] === undefined ? 1000 : bb[i]; return s * 100 + bb.length }
export const ownRead = () => { const os = []; let n = 0; for (let i = 0; i < N; i++) { os.push(i); if (os[N - 1] === undefined) n++ } return n * 1000 + os.length }
export const ownStore = () => { const ot = []; for (let i = 0; i < N; i++) { ot.push(i); ot[0] = ot.length } let s = 0; for (let i = 0; i < N; i++) s += ot[i]; return s }
export const recBuild = () => { rc = []; for (let i = 0; i < N; i++) { const p = { x: i, y: i * 2 }; rc.push(p) } return 0 }
export const recSum = () => { let s = 0; for (let i = 0; i < N; i++) s += rc[i].x + rc[i].y; return s }
export const rowBuild = () => { rw = []; for (let i = 0; i < N; i++) rw.push([i, i + 1]); return 0 }
export const rowSum = () => { let s = 0; for (let i = 0; i < N; i++) s += rw[i][0] * rw[i][1]; return s }
export const wholeFill = () => { wf = []; for (let i = 0; i < N; i++) wf[i] = i * 0.5; return 0 }
export const wholeSum = () => { let s = 0; for (let i = 0; i < N; i++) s += wf[i]; return s }
`
  // [name, the calls in order, each an export and its arguments]
  const runs = [
    ['a reader ahead of the build throws', [['sum'], ['gather'], ['upTo', 3], ['rows', 2], ['dot']]],
    ['a loop of no pass over a missing array throws nothing', [['upTo', 0], ['rows', 0]]],
    ['a pass that can be seen ahead of the test is seen', [['tried'], ['storing'], ['out0'], ['called'], ['armed']]],
    ['a test that returns stays in its loop', [['fill'], ['counts']]],
    ['the build, then its readers', [['fill'], ['sum'], ['gather'], ['upTo', 5], ['upTo', 80], ['rows', 3], ['tried'], ['storing'], ['out0'], ['called']]],
    ['the build twice', [['fill'], ['fill'], ['sum'], ['gather']]],
    ['the builder reads what it built', [['fillSum'], ['fillSum']]],
    ['a reader the build calls between its pushes meets it short', [['spied']]],
    ['a reader a pushed value calls meets it short', [['peeked']]],
    ['a pushed value whose conversion reads the array meets it short', [['converted']]],
    ['a push ahead of the assignment grows the array before it', [['kept']]],
    ['two builds of one binding', [['short'], ['both'], ['long'], ['both'], ['short'], ['both']]],
    ['a push under a condition', [['halved']]],
    ['a store between the pushes', [['touched']]],
    ['a reader of two arrays, one missing', [['fill'], ['dot'], ['spied'], ['dot']]],
    ['a binding a pass of the loop empties', [['dropping']]],
    ['a binding that starts null', [['sumNul'], ['mkNul'], ['sumNul']]],
    ['a push through the binding in another function', [['mkMore'], ['readMore'], ['addMore'], ['readMore']]],
    ['a builder that reads between its pushes', [['selfRead']]],
    ['a key that gives the name another array', [['rebound']]],
    // (a build left early leaves the binding part built, or empty, to a reader that expects it whole)
    ['a build a throw stops', [['stopBuild', 9], ['readStop'], ['stopBuild', -1], ['readStop'], ['stopBuild', 0], ['readStop']]],
    ['a build a return skips', [['skipBuild', 1], ['readSkip'], ['skipBuild', 0], ['readSkip'], ['skipBuild', 1], ['readSkip']]],
    ['a build the member of a missing value stops', [['setMaybe', 0], ['memberBuild'], ['readMember'], ['setMaybe', 1], ['memberBuild'], ['readMember']]],
    ['a build the element of a missing array stops', [['setFrom', 0], ['elementBuild'], ['readElement'], ['setFrom', 1], ['elementBuild'], ['readElement']]],
    ['a fill a throw stops', [['stopFill', 9], ['readFill'], ['stopFill', -1], ['readFill']]],
    ['a build a labelled block is left ahead of', [['blockBuild', 1], ['readBlock'], ['blockBuild', 0], ['readBlock']]],
    ['a build a BigInt beside a Number stops', [['setBn', 0], ['bigBuild'], ['readBig'], ['setBn', 1], ['bigBuild'], ['readBig']]],
    ['a function\'s own array it reads or stores into between its pushes', [['ownRead'], ['ownStore']]],
    ['records, arrays and a fill, which stay', [['recBuild'], ['recSum'], ['rowBuild'], ['rowSum'], ['wholeFill'], ['wholeSum']]],
  ]
  const call = (m, [name, ...args]) => { try { return m[name](...args) } catch (e) { return 'throws' } }
  for (const optimize of levels(0, 2, 3, 'size', 'speed'))
    for (const [name, calls] of runs) {
      const got = run(head, { optimize }), want = oracle(head)
      is(JSON.stringify(calls.map(c => call(got, c))), JSON.stringify(calls.map(c => call(want, c))), `${name} at ${optimize}`)
    }
  if (belowOpt(2)) return
  // (the calls a function makes inside its loops, by name)
  const text = wat(head, { optimize: PLAIN })
  const inLoops = (name) => {
    const out = [], go = (n, looped) => { if (!Array.isArray(n)) return; if (n[0] === 'call' && looped) out.push(n[1]); for (const c of n) go(c, looped || n[0] === 'loop') }
    go(parseWat(funcWat(text, name)), false)
    return out
  }
  const THROW = '$__throw_property_nullish'
  ok(/v128\.load/.test(funcWat(text, 'sum')) && /v128\.load/.test(funcWat(text, 'sumNul')), 'the sum in lanes at speed, from a binding that starts undefined or null')
  is(inLoops('gather').join(' '), '', 'the gather calls nothing in its loop at speed')
  // (in its loops: ahead of them a Number's sum is asked whether it is whole, its words' lanes add as words)
  const gathers = []
  walk(parseWat(funcWat(text, 'gather')), n => { if (n[0] === 'loop') gathers.push(JSON.stringify(n)) })
  ok(gathers.length > 0 && !gathers.some(l => /f64\.eq|f64\.trunc/.test(l)), 'and reads its index as the word it is')
  ok(!inLoops('sum').includes(THROW) && !inLoops('rows').includes(THROW), 'the name is tested ahead of the loops')
  ok(inLoops('tried').includes(THROW) && inLoops('called').includes(THROW), 'and in the loop where a pass can be seen ahead of the test')
  // (the base a read follows, its array's forwarding word, is read ahead of the loop with the test: level 2 has no lanes to say so)
  const loads = [], held = (n, looped) => { if (!Array.isArray(n)) return; if (n[0] === 'i32.load' && looped) loads.push(n); for (const c of n) held(c, looped || n[0] === 'loop') }
  held(parseWat(funcWat(wat(head, { optimize: 2 }), 'sum')), false)
  is(loads.length, 0, 'the sum reads no header in its loop at level 2')
  // (`holesZ` is a function of its own or spliced into its callers: its loop is the last of `converted` then)
  const lastLoop = (...names) => { let last = null; const go = (n) => { if (!Array.isArray(n)) return; if (n[0] === 'loop') last = n; for (const c of n) go(c) }; go(parseWat(funcWat(text, ...names))); return JSON.stringify(last) }
  ok(/i32\.lt_u/.test(funcWat(text, 'both')) && /i32\.lt_u/.test(funcWat(text, 'holesY')) && /i32\.lt_u/.test(lastLoop('holesZ', 'converted')) && /i32\.lt_u/.test(funcWat(text, 'peeked')), 'a binding with no one built length keeps its reads\' tests')
  for (const reader of ['readStop', 'readSkip', 'readMember', 'readElement', 'readFill', 'readBlock', 'readBig'])
    ok(/i32\.lt_u/.test(funcWat(text, reader)), `${reader}: a build that may be left early has no built length, and its reader keeps its test`)
  for (const reader of ['recSum', 'rowSum', 'wholeSum'])
    ok(!/i32\.lt_u/.test(funcWat(text, reader)), `${reader}: a build of records, of arrays or by a fill stays, and its reader tests no index`)
})

// The length of such a binding's array is read through the name too (module/core.js): a loop
// bounded by `xs.length` tested the name and read the header every pass.
test('built length: a loop bounded by the length of an array a module binding may hold reads it once', () => {
  const src = `const N = 67
let xs
export const fill = () => { xs = []; for (let i = 0; i < N; i++) xs.push(i * 0.5 - 3); return 0 }
export const whole = () => { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]; return s }
export const count = () => xs.length
`
  const call = (m, name) => { try { return m[name]() } catch (e) { return 'throws' } }
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const got = run(src, { optimize }), want = oracle(src), calls = ['whole', 'count', 'fill', 'whole', 'count']
    is(JSON.stringify(calls.map(c => call(got, c))), JSON.stringify(calls.map(c => call(want, c))), `ahead of the build and after it at ${optimize}`)
  }
  if (belowOpt(2)) return
  ok(/v128\.load/.test(funcWat(wat(src, { optimize: 'speed' }), 'whole')), 'in lanes at speed')
})

// An array a function builds by a loop that fills it from 0, `const a = []; for (let i = 0; i < N;
// i++) a[i] = v`, has the loop's rounds for its length as one built by counted pushes has their
// count (src/summary/index.js buildsAlone `fillSites`, storeAt): held in a field of `this`,
// captured by a closure, or in a module binding an init call sets, its readers meet it whole.
// The store that fills it makes the length: it is no store inside it (query.js arrayFill), and
// the plan leaves its loop as written (plan/loops.js). Every program answers as the host.
test('built length: an array a loop fills from 0 has the loop\'s rounds', () => {
  // (each array read in the function that builds it, by a loop of its own: a shared reader's
  // parameter would join their cells, and a module binding that starts empty has no length by name)
  const READ = (n) => `let s = 0; for (let i = 0; i < ${n}; i++) s += u(a[i])`
  const head = `${U}
const N = 67
class K {
  constructor() { const a = []; for (let i = 0; i < N; i++) a[i] = i * 0.5 - 3; this.a = a; const idx = []; for (let i = 0; i < N; i++) idx[i] = (i * 37 + 11) % N; this.idx = idx }
  sum() { let s = 0; for (let i = 0; i < N; i++) s += this.a[i]; return s }
  gather() { let s = 0; for (let i = 0; i < N; i++) s += this.a[this.idx[i]]; return s }
}
const k = new K()
export const fieldSum = () => k.sum()
export const fieldGather = () => k.gather()
const mk = () => { const a = []; for (let i = 0; i < N; i++) a[i] = i * 0.25; return { sum: () => { let s = 0; for (let i = 0; i < N; i++) s += a[i]; return s } } }
const held = mk()
export const closureSum = () => held.sum()
let late, spy, seenF = -1
const holesF = () => { let n = 0; for (let i = 0; i < N; i++) if (spy[i] === undefined) n++; return n }
const peekF = (i) => { if (i === 3) seenF = holesF(); return i }
export const spied = () => { spy = []; for (let i = 0; i < N; i++) spy[i] = peekF(i); return seenF * 1000 + holesF() }
export const spiedBetween = () => { spy = []; for (let i = 0; i < 5; i++) spy[i] = i; seenF = holesF(); for (let i = 0; i < N; i++) spy[i] = i * 2; return seenF * 1000 + holesF() }
export const fillLate = () => { late = []; for (let i = 0; i < N; i++) late[i] = i + 0.5; return 0 }
export const lateSum = () => { let s = 0; for (let i = 0; i < N; i++) s += late[i]; return s }
export const wholeAfter = () => { const a = []; for (let i = 0; i < N; i++) a[i] = i; let s = 0; for (let i = 0; i < N; i++) s += a[i]; return s * 1000 + a.length }
export const fromOne = () => { const a = []; for (let i = 1; i < N; i++) a[i] = i; ${READ('N')}; return s * 1000 + a.length }
export const byTwo = () => { const a = []; for (let i = 0; i < N; i += 2) a[i] = i; ${READ('N')}; return s * 1000 + a.length }
export const farFirst = () => { const a = []; a[80] = 1; for (let i = 0; i < N; i++) a[i] = i; ${READ('90')}; return s * 1000 + a.length }
export const longThenShort = () => { const a = []; for (let i = 0; i < N; i++) a[i] = i; for (let i = 0; i < 5; i++) a[i] = -i; ${READ('N + 5')}; return s * 1000 + a.length }
export const shortThenLong = () => { const a = []; for (let i = 0; i < 5; i++) a[i] = -i; for (let i = 0; i < N; i++) a[i] = i; ${READ('N + 5')}; return s * 1000 + a.length }
export const fillThenPush = () => { const a = []; for (let i = 0; i < 5; i++) a[i] = i; for (let i = 0; i < N; i++) a.push(i); return a.reduce((s, x) => s + x, 0) * 1000 + a.length }
export const pushThenFill = () => { const a = []; for (let i = 0; i < 5; i++) a.push(i); for (let i = 0; i < N; i++) a[i] = i * 2; ${READ('N + 5')}; return s * 1000 + a.length }
export const selfFed = () => { const a = []; for (let i = 0; i < N; i++) a[i] = i ? a[i - 1] + 2 : 1; ${READ('N')}; return s * 1000 + a.length }
export const underATest = () => { const a = []; for (let i = 0; i < N; i++) if (i % 3) a[i] = i; ${READ('N')}; return s * 1000 + a.length }
export const withABreak = () => { const a = []; for (let i = 0; i < N; i++) { a[i] = i; if (i === 9) break } ${READ('N')}; return s * 1000 + a.length }
export const atAName = () => { const a = [], j = 3; for (let i = 0; i < N; i++) a[j] = i; ${READ('N')}; return s * 1000 + a.length }
export const pushedInside = () => { const a = []; for (let i = 0; i < N; i++) { a[i] = i; a.push(-1) } ${READ('N + 3')}; return s * 1000 + a.length }
const upTo = (n) => { const a = []; for (let i = 0; i < n; i++) a[i] = i; return a }
export const byCount = () => { const p = upTo(5), m = upTo(N); let s = 0; for (let i = 0; i < N; i++) s += u(p[i]) + 2 * u(m[i]); return s * 1000 + p.length + m.length }
`
  // [name, the calls in order]
  const runs = [
    ['held in a field', [['fieldSum'], ['fieldGather']]],
    ['captured by a closure', [['closureSum']]],
    ['in a module binding an init call sets', [['lateSum'], ['fillLate'], ['lateSum'], ['fillLate'], ['lateSum']]],
    ['filled with a value that calls a reader', [['spied']]],
    ['read by a call between two fills', [['spiedBetween']]],
    ['read by its builder past the fill', [['wholeAfter']]],
    ['filled from 1', [['fromOne']]],
    ['filled by two', [['byTwo']]],
    ['stored far ahead of its fill', [['farFirst']]],
    ['filled whole, then in part', [['longThenShort']]],
    ['filled in part, then whole', [['shortThenLong']]],
    ['filled, then pushed', [['fillThenPush']]],
    ['pushed, then filled', [['pushThenFill']]],
    ['fed its own elements', [['selfFed']]],
    ['filled under a test', [['underATest']]],
    ['filled by a loop that breaks', [['withABreak']]],
    ['pushed in the loop that fills it', [['pushedInside']]],
    ['stored at one name, not the counter', [['atAName']]],
    ['filled to a count its caller gives', [['byCount']]],
  ]
  const call = (m, [name, ...args]) => { try { return m[name](...args) } catch (e) { return 'throws' } }
  for (const optimize of levels(0, 2, 3, 'size', 'speed'))
    for (const [name, calls] of runs) {
      const got = run(head, { optimize }), want = oracle(head)
      is(JSON.stringify(calls.map(c => call(got, c))), JSON.stringify(calls.map(c => call(want, c))), `${name} at ${optimize}`)
    }
  if (belowOpt(2)) return
  const text = wat(head, { optimize: 'speed' })
  ok(/v128\.load/.test(funcWat(text, 'lateSum')), 'the sum over the module binding\'s array in lanes at speed')
  // (the method's own function, its name the class's and its own around a mark, or the export it was spliced into)
  const method = text.split('\n  (func ').find(f => /^\$K\S*sum\s/.test(f)) ?? funcWat(text, 'fieldSum')
  ok(/v128\.load/.test(method), 'and the one over the field\'s')
})

// A copy by spread, `[...xs]`, has the length `xs` has where the copy is made, which the summary
// holds for an array of fixed length, one met built, or, at the top level of the module's own
// statements, one grown so far by counted pushes (src/summary/index.js copyCount, lengthHere);
// and its elements' numbers. Every program answers as the host.
test('fixed length: a copy by spread has its source\'s length where it is made', () => {
  // (each array read by a loop of its own: a shared reader's parameter would join their cells, and their lengths with them)
  const READ = (name, n) => `let s = 0; for (let i = 0; i < ${n}; i++) s += u(${name}[i])`
  const head = `${U}
const N = 67
const s0 = []
for (let i = 0; i < N; i++) s0.push(i * 0.5 - 3)
const i0 = []
for (let i = 0; i < N; i++) i0.push((i * 37 + 11) % N)
const cp = [...s0], ci = [...i0], wide = [0.5, ...s0, 1.5], two = [...s0, ...s0]
const e0 = []
for (let i = 0; i < 5; i++) e0.push(i)
const early = [...e0]
for (let i = 0; i < N; i++) e0.push(i + 10)
let mid = null
const g0 = []
for (let i = 0; i < N; i++) { g0.push(i); if (i === 3) mid = [...g0] }
const h0 = []
for (let i = 0; i < N; i++) h0.push(i)
const addH = () => { h0.push(1); h0.push(2); h0.push(3) }
addH()
const hc = [...h0]
const j0 = []
for (let i = 0; i < N; i++) j0.push(i)
j0[N + 5] = 1
const jc = [...j0]
const made = () => { const t0 = []; for (let i = 0; i < N; i++) t0.push(i * 0.25); const t = [...t0]; return t }
const o0 = []
o0[3] = 1
for (let i = 0; i < 4; i++) o0.push(i + 10)
const oc = [...o0]
const r0 = []
for (let i = 0; i < N; i++) r0.push(i)
const far = () => { r0[N + 2] = 1 }
far()
const rc = [...r0]
const q0 = []
for (let i = 0; i < 5; i++) q0.push(i)
const snap = () => [...q0]
const qc = snap()
for (let i = 0; i < N; i++) q0.push(i + 10)
const mc = made()
export const sum = () => { let s = 0; for (let i = 0; i < N; i++) s += cp[i]; return s }
export const gather = () => { let s = 0; for (let i = 0; i < N; i++) s += cp[ci[i]]; return s }
export const counts = () => cp.length * 1e6 + wide.length * 1e3 + two.length
export const ends = () => { ${READ('wide', 'N + 3')}; const w = s; { ${READ('two', '2 * N + 1')}; return w * 1000 + s } }
export const before = () => { ${READ('early', 'N')}; return s * 1000 + early.length }
export const inside = () => { ${READ('mid', 'N')}; return s * 1000 + mid.length }
export const afterACall = () => { ${READ('hc', 'N + 5')}; return s * 1000 + hc.length }
export const pastAStore = () => { ${READ('jc', 'N + 8')}; return s * 1000 + jc.length }
export const inAFunction = () => { let s = 0; for (let i = 0; i < N; i++) s += mc[i]; return s * 1000 + mc.length }
export const storedAhead = () => { ${READ('oc', '10')}; return s * 1000 + oc.length }
export const storedByAFunction = () => { ${READ('rc', 'N + 5')}; return s * 1000 + rc.length }
export const byAFunctionAtInit = () => { ${READ('qc', 'N')}; return s * 1000 + qc.length }
`
  const names = ['sum', 'gather', 'counts', 'ends', 'before', 'inside', 'afterACall', 'pastAStore', 'inAFunction', 'byAFunctionAtInit', 'storedAhead', 'storedByAFunction']
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const got = run(head, { optimize }), want = oracle(head)
    for (const name of names) is(got[name](), want[name](), `${name} at ${optimize}`)
  }
  is(fixedLen(head, null, 'cp'), 67, 'the copy of a pushed array has its count')
  is(fixedLen(head, null, 'wide'), 69, 'with the elements beside the spread')
  is(fixedLen(head, null, 'two'), 134, 'and two spreads their sum')
  is(fixedLen(head, null, 'early'), 5, 'a copy made ahead of later pushes has what was pushed by then')
  is(fixedLen(head, null, 'hc'), null, 'none for a source a function pushed to')
  is(fixedLen(head, null, 'jc'), null, 'nor for one stored past its count')
  if (belowOpt(2)) return
  const text = wat(head, { optimize: 'speed' })
  ok(/v128\.load/.test(funcWat(text, 'sum')), 'the sum over the copy in lanes at speed')
  ok(!/\(call |f64\.eq|f64\.trunc/.test(funcWat(text, 'gather').match(/\(loop[\s\S]*/)?.[0] ?? '('), 'the gather over two copies calls nothing and reads its index as a word')
})

// A build's array takes its room at its literal: the length the summary holds for it once built
// (src/summary/query.js buildCapOf, src/reps.js builderCapacity), whatever binding it is built
// through. Its counted pushes then store with no test for room and its fill with no growth
// (module/array.js `.push`, src/compile/emit-assign.js storeFilledElement), so the loop that
// builds allocates nothing, and carries none of an allocating loop's machinery. A count the
// summary does not hold exact reserves nothing and keeps its tests. Every program answers as
// the host; an array built past its room would write over its neighbour.
test('built length: a build reserves its room at its literal and stores in it', () => {
  // (each array read by a loop of its own: a shared reader's parameter would join their cells, and no one of them would be a build)
  const SUM = (name, n) => `let s = 0; for (let i = 0; i < ${n}; i++) s += u(${name}[i]) * (i % 5 + 1)`
  const head = `${U}
const N = 67
let late, filled, pair, seeded, grown, beside, counted
export const fillLate = () => { late = []; for (let i = 0; i < N; i++) late.push(i * 0.5 - 3); return 0 }
export const fillFilled = () => { filled = []; for (let i = 0; i < N; i++) filled[i] = i + 0.5; return 0 }
export const fillPair = () => { pair = []; for (let i = 0; i < N; i++) pair.push(i, -i); return 0 }
export const fillSeeded = () => { seeded = [9, 8, 7]; for (let i = 0; i < N; i++) seeded.push(i); return 0 }
export const fillGrown = () => { grown = []; for (let i = 0; i < N; i++) grown.push(i); beside = [5, 6, 7, 8]; return 0 }
export const more = () => { for (let i = 0; i < 9; i++) grown.push(100 + i); return beside[0] * 1000 + beside[3] * 100 + beside.length * 10 + grown[grown.length - 1] - 100 }
export const grownSum = () => { let s = 0; for (let i = 0; i < grown.length; i++) s += grown[i] * (i % 5 + 1); return s * 1000 + grown.length }
export const lateSum = () => { ${SUM('late', 'N + 2')}; return s * 1000 + late.length }
export const filledSum = () => { ${SUM('filled', 'N + 2')}; return s * 1000 + filled.length }
export const pairSum = () => { ${SUM('pair', '2 * N + 2')}; return s * 1000 + pair.length }
export const seededSum = () => { ${SUM('seeded', 'N + 5')}; return s * 1000 + seeded.length }
export const local = () => { const xs = []; for (let i = 0; i < N; i++) xs.push(i * 2); let s = 0; for (let i = 0; i < N; i++) s += xs[i]; return s * 1000 + xs.length }
export const twoAtOnce = () => { const xs = [], ys = []; for (let i = 0; i < N; i++) { xs.push(i); ys.push(i * 3) } let s = 0; for (let i = 0; i < N; i++) s += xs[i] * 7 + ys[i]; return s * 1000 + xs.length + ys.length }
export const neighbours = () => { const xs = []; for (let i = 0; i < N; i++) xs.push(1); const ys = []; for (let i = 0; i < N; i++) ys.push(2); const zs = []; for (let i = 0; i < N; i++) zs[i] = 3; let s = 0; for (let i = 0; i < N; i++) s += xs[i] * 100 + ys[i] * 10 + zs[i]; return s * 1000 + xs.length + ys.length + zs.length }
export const nested = () => { const xs = []; for (let r = 0; r < 3; r++) for (let i = 0; i < N; i++) xs.push(r * 100 + i); let s = 0; for (let i = 0; i < 3 * N; i++) s += xs[i]; return s * 1000 + xs.length }
export const longThenShort = () => { const xs = []; for (let i = 0; i < N; i++) xs[i] = i; for (let i = 0; i < 5; i++) xs[i] = -i; let s = 0; for (let i = 0; i < N; i++) s += xs[i]; return s * 1000 + xs.length }
const deep = (d) => { const xs = []; for (let i = 0; i < 4; i++) xs.push(d > 0 ? deep(d - 1).length + i : i); return xs }
export const reentered = () => { const xs = deep(3); return xs[0] * 1000 + xs[3] * 10 + xs.length }
export const records = () => { const ps = []; for (let i = 0; i < N; i++) ps.push({ x: i, y: i * 0.5 }); let s = 0; for (let i = 0; i < N; i++) s += ps[i].x + ps[i].y; return s * 1000 + ps.length }
export const rows = () => { const rs = []; for (let i = 0; i < N; i++) rs.push([i, i + 1]); let s = 0; for (let i = 0; i < N; i++) s += rs[i][0] * rs[i][1]; return s * 1000 + rs.length }
export const filledRecords = () => { const ps = []; for (let i = 0; i < N; i++) ps[i] = { x: i, y: i * 0.5 }; let s = 0; for (let i = 0; i < N; i++) s += ps[i].x + ps[i].y; return s * 1000 + ps.length }
export const filledRows = () => { const rs = []; for (let i = 0; i < N; i++) rs[i] = [i, i + 1]; let s = 0; for (let i = 0; i < N; i++) s += rs[i][0] * rs[i][1]; return s * 1000 + rs.length }
export const stopped = () => { const xs = []; try { for (let i = 0; i < N; i++) { if (i === 9) throw 1; xs.push(i) } } catch (e) { return xs.length } return -1 }
export const uncounted = (n) => { const xs = []; for (let i = 0; i < n; i++) xs.push(i); let s = 0; for (let i = 0; i < n; i++) s += xs[i]; return s * 1000 + xs.length }
const made = () => { const xs = []; for (let i = 0; i < N; i++) xs.push(i * 0.5); return xs }
export const madeSum = () => { const xs = made(); let s = 0; for (let i = 0; i < N; i++) s += xs[i]; return s * 1000 + xs.length }
export const pushCount = () => { counted = [4, 5]; let n = 0, last = 0; for (let i = 0; i < N; i++) { last = counted.push(i * 2); n += last } return n * 1000 + last * 10 + counted.length % 10 }
const three = (i) => { const t = [i, i + 1, i + 2]; return t[0] + t[2] }
export const allocating = () => { const xs = []; for (let i = 0; i < 3000; i++) xs.push(three(i)); let s = 0; for (let i = 0; i < 3000; i++) s += xs[i]; return s * 10 + xs.length % 7 }
export const joined = () => { const xs = []; for (let i = 0; i < N; i++) xs.push(i % 3); return xs.join('').length * 1000 + xs.length }
`
  // [name, the calls in order]
  const runs = [
    ['a module binding an init call pushes', [['fillLate'], ['lateSum'], ['fillLate'], ['lateSum']]],
    ['one an init call fills', [['fillFilled'], ['filledSum'], ['fillFilled'], ['filledSum']]],
    ['two values a push', [['fillPair'], ['pairSum']]],
    ['a literal with elements, then pushes', [['fillSeeded'], ['seededSum']]],
    ['a function\'s own', [['local']]],
    ['two built in one loop', [['twoAtOnce']]],
    ['three built one after another', [['neighbours']]],
    ['pushes of a loop in a loop', [['nested']]],
    ['a fill, then a shorter one', [['longThenShort']]],
    ['a builder that enters itself', [['reentered']]],
    ['records', [['records']]],
    ['arrays', [['rows']]],
    ['records a fill stores', [['filledRecords']]],
    ['arrays a fill stores', [['filledRows']]],
    ['a build a throw stops', [['stopped']]],
    ['a count the caller gives', [['uncounted', 5], ['uncounted', 200], ['uncounted', 0]]],
    ['a binding another function pushes onto after its build', [['fillGrown'], ['more'], ['grownSum'], ['fillGrown'], ['more'], ['more'], ['grownSum']]],
    ['the count each push returns', [['pushCount'], ['pushCount']]],
    ['a builder a function returns', [['madeSum'], ['madeSum']]],
    ['a build whose values call a function that allocates', [['allocating']]],
    ['a build a generic reader reads', [['joined']]],
  ]
  const call = (m, [name, ...args]) => { try { return m[name](...args) } catch (e) { return 'throws' } }
  for (const optimize of levels(0, 2, 3, 'size', 'speed'))
    for (const [name, calls] of runs) {
      const got = run(head, { optimize }), want = oracle(head)
      is(JSON.stringify(calls.map(c => call(got, c))), JSON.stringify(calls.map(c => call(want, c))), `${name} at ${optimize}`)
    }
  if (belowOpt(2)) return
  // (the calls a function makes inside its loops, by name)
  const inLoops = (text, name) => {
    const out = [], go = (n, looped) => { if (!Array.isArray(n)) return; if ((n[0] === 'call' || n[0] === 'global.set') && looped) out.push(n[1]); for (const c of n) go(c, looped || n[0] === 'loop') }
    go(parseWat(funcWat(text, name)), false)
    return out
  }
  // (nor writes its binding there: the block the literal reserved is the one the binding holds throughout)
  for (const optimize of [2, 'speed']) {
    const text = wat(head, { optimize })
    for (const name of ['fillLate', 'fillFilled', 'fillPair', 'fillSeeded'])
      is(inLoops(text, name).join(' '), '', `${name} calls nothing and binds nothing in its loop at ${optimize}`)
  }
  // An array of Numbers is made at its built length (compile/numeric-arrays.js builtCount): its
  // pushes store at a counter of the function's own and its fill in place, so the loop that
  // builds reads and writes no header word, only its elements' stores.
  const headers = (text, name) => {
    const out = [], go = (n, looped) => { if (!Array.isArray(n)) return; if ((n[0] === 'i32.load' || n[0] === 'i32.store' || n[0] === 'i64.load') && looped) out.push(n[0]); for (const c of n) go(c, looped || n[0] === 'loop') }
    go(parseWat(funcWat(text, name)), false)
    return out
  }
  for (const optimize of [2, 'speed']) {
    const text = wat(head, { optimize })
    for (const name of ['fillLate', 'fillFilled', 'fillPair', 'fillSeeded', 'pushCount'])
      is(headers(text, name).join(' '), '', `${name} reads and writes no header in its loop at ${optimize}`)
  }
  // (the pass off: a builder a function returns keeps the room the plan gave it, and its pushes the header's count)
  const apart = { level: 2, sourceInline: false, watr: false }
  is(headers(wat(head, { optimize: apart }), 'made').join(' '), '', 'a returned builder reads no header in its loop')
  ok(headers(wat(head, { optimize: { ...apart, reserveBuilds: false } }), 'made').length > 0, 'and reads it with the pass off')
})
