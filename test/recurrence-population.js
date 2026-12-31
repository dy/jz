// A loop whose round reads what the round before stored (`a[i] = a[i - 1] * 2 + 1`) keeps the cell in a scalar from the
// store to the next read (src/compile/loop-recurrence.js carryRecurrences). The scalar stands for the cell while nothing
// else writes it and the read finds what was stored: a second store of the cell in the round, one by another name of the
// array or a view of its bytes, code the loop runs, an element type that converts, an end the loop runs past. Each program
// has one of them; Node has the answer.
import test from 'tst'
import { population, sampled } from './_population.js'

const CONFIGS = [2, 'speed']   // the levels that carry a cell
const TYPED = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint32Array', 'Uint8Array', 'Int16Array', 'Uint8ClampedArray']
const PLAIN = '[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]'
const make = (kind) => kind === 'plain' ? PLAIN : `new ${kind}(16)`

// What the round does with its cell, over an array `X`.
const ROUNDS = {
  'the store': 'X[i] = X[i - 1] * 2 + 1',
  'its value named': 'const v = X[i - 1] * 2 + 1; X[i] = v; s += v',
  'its value read out': 'const v = X[i - 1] + 1; X[i] = v; s = s * 3 % 1000003 + v',
  'the cell read back': 'X[i] = X[i - 1] * 2 + 1; s = s * 3 % 1000003 + X[i]',
  'the cell before, another stored': 's = s * 3 % 1000003 + X[i - 1]; X[i] = i * 2.5',
  'the cell before, twice': 's = s * 3 % 1000003 + X[i - 1]; X[i] = X[i - 1] + i * 2.5',
  'a sum into it after': 'X[i] = X[i - 1] * 2 + 1; X[i] += 5',
  'a step of it after': 'X[i] = X[i - 1] * 2 + 1; X[i]++',
  'a store under a test after': 'X[i] = X[i - 1] * 2 + 1; if (i % 3 === 0) X[i] = 7',
  'a store under a test before': 'if (i % 3 === 0) X[i] = 7; X[i] = X[i - 1] * 2 + 1',
  'a store in a value': 'X[i] = X[i - 1] * 2 + 1; const t = (X[i] = 5); s += t',
  'a store past an &&': 'X[i] = X[i - 1] * 2 + 1; i & 1 && (X[i] = 5)',
  'a store in a choice': 'X[i] = X[i - 1] * 2 + 1; const t = i & 1 ? (X[i] = 5) : 2; s += t',
  'a fold back': 'X[i] = X[i - 1] * 2 + 1; if (X[i] > 50) X[i] -= 50',
  'a clamp': 'X[i] = X[i - 1] * 2 + 1; if (X[i] > 50) { X[i] = 50; s++ }',
  'its value steps it': 'X[i] = X[i - 1] + (X[i] += 1)',
  'a break': 'X[i] = X[i - 1] * 2 + 1; if (X[i] > 50) break',
  'a store at a text': "X[i] = X[i - 1] * 2 + 1; X['3'] = 5",
  'a store at another name of the index': 'X[i] = X[i - 1] * 2 + 1; const k = i; X[k] = 5',
  'a length': 'X[i] = X[i - 1] * 2 + 1; if (i === 5) X.length = 3',
}
// (`run` calls itself: it keeps its parameters)
const cells = Object.entries(ROUNDS).flatMap(([round, body], r) => [...TYPED, 'plain'].flatMap((kind, k) => {
  if (round === 'a length' && kind !== 'plain') return []
  return [0, 1].map(form => {
    const param = form === (r + k & 1), x = param ? 'x' : 'A', to = r + form & 1 ? 'i < n' : 'i <= m'
    return { name: `${round} | ${kind}${param ? ', a parameter' : ''}, ${to}`, args: [[12], [16], [20], [41]], src: `const A = ${make(kind)}
let s = 0
const run = (${param ? 'x, ' : ''}n, w) => { if (w > 0) return run(${param ? 'x, ' : ''}n, w - 1); const m = n - 1; for (let i = 1; ${to}; i++) { ${body.replaceAll('X', x)} } return 0 }
export let f = (n) => { for (let i = 0; i < 16; i++) A[i] = i; s = 0; run(${param ? 'A, ' : ''}n, 2); let h = s; for (let i = 0; i < 16; i++) h = h * 3 % 1000003 + (A[i] || 0); return h }` }
  })
}))

// What else writes the cell: [the module's text, the parameter it comes by, its argument, the statement].
const OTHERS = {
  'nothing': ['', '', '', ''],
  'a parameter': ['', 'b', 'A', 'b[i] = 5'],
  'a parameter, one behind': ['', 'b', 'A', 'b[i - 1] = 5'],
  'a parameter, at a literal': ['', 'b', 'A', 'b[3] = 5'],
  'a parameter, a sum': ['', 'b', 'A', 'b[i] += 5'],
  'a parameter, a step': ['', 'b', 'A', 'b[i]++'],
  "a name of the module's": ['const B = A', '', '', 'B[i] = 5'],
  'a local': ['', '', '', 'c[i] = 5'],
  'a view': ['const B = A.subarray(0, 16)', '', '', 'B[i] = 5'],
  'a view of the bytes': ['const B = new Uint8Array(A.buffer)', '', '', 'B[i * 4 + 1] = 5'],
  'a row': ['const R = [A]', '', '', 'R[0][i] = 5'],
  'a field': ['const R = { a: A }', '', '', 'R.a[i] = 5'],
  'fill': ['', 'b', 'A', 'b.fill(5, i, i + 1)'],
  'set': ['const T = [5]', 'b', 'A', 'b.set(T, i)'],
  'copyWithin': ['', 'b', 'A', 'b.copyWithin(i, 0, 1)'],
  'push': ['', 'b', 'A', 'b.push(i)'],
  'reverse': ['', 'b', 'A', 'b.reverse()'],
  'a method': ['const o = { go(w) { if (w > 0) return o.go(w - 1); A[3] = 50; return 1 } }', '', '', 's += o.go(2)'],
  "a class's method": ['class P { constructor(v) { this.v = v } go(w) { if (w > 0) return this.go(w - 1); A[3] = 50; return this.v } }\nconst o = new P(1)', '', '', 's += o.go(2)'],
  'a function of a table': ['const hs = [(w) => { A[3] = 50; return w }, (w) => w + 1]', '', '', 's += hs[i & 1](1)'],
  'a function a parameter holds': ['const h1 = (w) => { A[3] = 50; return w }', 'h', 'h1', 's += h(1)'],
}
const TYPED_ONLY = new Set(['a view', 'a view of the bytes', 'fill', 'set', 'copyWithin']), PLAIN_ONLY = new Set(['push'])
const others = Object.entries(OTHERS).flatMap(([other, [text, p, a, st]]) => ['Float64Array', 'Int32Array', 'plain'].flatMap(kind => {
  if ((kind === 'plain' ? TYPED_ONLY : PLAIN_ONLY).has(other)) return []
  return ['after', 'before'].flatMap(where => [true, false].map(param => {
    const x = param ? 'x' : 'A', more = p ? ', ' + p : '', cell = `${x}[i] = ${x}[i - 1] * 2 + 1`
    return { name: `${other} | ${kind}${param ? ', a parameter' : ''}, ${where}`, args: [[12]], src: `const A = ${make(kind)}
${text}
let s = 0
const run = (${param ? 'x, ' : ''}n${more}, w) => { if (w > 0) return run(${param ? 'x, ' : ''}n${more}, w - 1); const c = ${x}; for (let i = 1; i < n; i++) { ${where === 'after' ? `${cell}; ${st}` : `${st}; ${cell}`} } return 0 }
export let f = (n) => { for (let i = 0; i < 16; i++) A[i] = i; s = 0; run(${param ? 'A, ' : ''}n${a ? ', ' + a : ''}, 2); let h = s; for (let i = 0; i < 16; i++) h = h * 3 % 1000003 + A[i]; return h }` }
  }))
}))

test(sampled("a recurrence's cell, written again in its round"), () => population('cells', cells, { configs: CONFIGS, own: ['A', 's', 'run'], chunk: 8 }))
test(sampled("a recurrence's cell, written by another way"), () => population('others', others, { configs: CONFIGS, chunk: 1 }))

// A round that steps one element of an array (`v[i] = v[i] * x + c[j]`): at speed the element lives in a local
// through the loop, made the one NaN past it (src/optimize/keep-locations.js, nan-canon.js). A round that never
// runs, or that leaves before its store, leaves the element what it was, a text or a hole of the values with it.
const STEPS = {
  'a sum of products': 'v[i] = v[i] * x + c[j]', 'a sum': 'v[i] += c[j]', 'a product': 'v[i] = c[j] * v[i]', 'a difference, turned': 'v[i] = c[j] - v[i]',
  'two in a round': '{ v[i] = v[i] * x + c[j]; v[i] = v[i] - x }', 'a store alone': 'v[i] = c[j] * x', 'a copy': 'v[i] = c[j]', 'a copy, stepped': '{ v[i] = c[j]; v[i] = v[i] + x }',
  'a magnitude': 'v[i] = Math.abs(v[i] - c[j])', 'an extreme': 'v[i] = Math.max(v[i], c[j])', 'a break after': '{ v[i] = v[i] * x + c[j]; if (c[j] > 40) break }',
  'a break before': '{ if (c[j] > 4) break; v[i] = v[i] * x + c[j] }', 'under a test': '{ if (c[j] > 4) v[i] = v[i] * x + c[j] }', 'read by another': '{ v[i] = v[i] * x + c[j]; w[i] += v[i] }',
}
const HEADS = {
  'counted': b => `for (let j = 0; j < n; j++) ${b}`, 'from where the caller says': b => `for (let j = k; j < n; j++) ${b}`, 'counted down': b => `for (let j = n - 1; j >= 0; j--) ${b}`,
  'a while': b => `let j = 0; while (j < n) { ${b}; j++ }`, 'a do': b => `let j = 0; do { ${b}; j++ } while (j < n)`,
}
const HELD = { 'Numbers': '[1.5, 2.5, -0, 1e300]', 'values of every kind': "['str', undefined, null, 7]", 'values that convert': "[NaN, '7', true, 3]" }
const TERMS = { 'small': '[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 41, 42]', 'NaN and the infinities': '[NaN, 0.5, -0, 1e308, 1e308, 3, Infinity, -Infinity, 1, 1, 1, 1]' }
const steps = Object.entries(STEPS).flatMap(([step, body]) => Object.entries(HEADS).flatMap(([head, loop]) => Object.entries(HELD).flatMap(([held, v], h) => Object.entries(TERMS).map(([terms, c]) => ({
  name: `${step} | ${head} | ${held} | ${terms}`,
  args: [0, 1, 3, 12].flatMap(n => [0, 1, 2, 3].map(i => [i, n, 1.25, head === 'from where the caller says' && n === 12 ? 5 : 0])),
  src: `let v = [], w = [], c = []
const run = (i, n, x, k) => { ${loop(body)} }
const kind = (e) => typeof e === 'number' ? (1 / e === -Infinity ? 'n-0' : 'n' + e) : typeof e + e
export let f = (i, n, x, k) => { v = ${v}; w = [0, 0, 0, 0]; c = ${c}; run(i, n, x, k); return kind(v[0]) + ' ' + kind(v[1]) + ' ' + kind(v[2]) + ' ' + kind(v[3]) + ' ' + w[i] }`,
})))))
test(sampled("an element a loop steps, what no round stores left as it was"), () => population('steps', steps, { configs: CONFIGS, own: ['v', 'w', 'c', 'run', 'kind'], chunk: 8 }))
