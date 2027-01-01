// A function that calls itself and indexes by a Number nothing bounds has a copy for words
// (src/compile/plan/word-params.js).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { ownedLevels } from './_matrix.js'
import { jz, oracle, wat } from './util.js'

const copies = (src, optimize = 'speed') => [...wat(src, { optimize }).matchAll(/\(func \$([^\s()]*)\$word/g)].map((m) => m[1].replace(/[\u{E000}-\u{F8FF}]/gu, ''))
const HALF = 2 ** 29
// each end of the copy's test, and what no word is
const EDGES = [0, 1, 2, -1, -0, 0.5, 1.5, -0.5, NaN, Infinity, -Infinity, HALF - 1, HALF, HALF + 1, -HALF, -HALF - 1, 2 ** 31 - 1, 2 ** 31, 2 ** 32, 2 ** 32 + 1, 2 ** 53, 1e300, 5e-324]
/** The two answers to each call, by bits (a -0 told from 0). */
const same = (src, calls, optimize, label) => {
  const f = jz(src, { optimize }).exports, js = oracle(src), wrong = []
  const ask = (g, args) => { try { const r = g(...args); return Object.is(r, -0) ? '-0' : String(r) } catch (e) { return 'threw ' + e.message } }
  for (const [name, ...args] of calls) { const got = ask(f[name], args), want = ask(js[name], args); if (got !== want) wrong.push(`${name}(${args.map((a) => Object.is(a, -0) ? '-0' : a)}): ${got} for ${want}`) }
  is(wrong.slice(0, 4), [], label)
}

const TOWERS = `const piles = [[1, 2, 3], [4], [5, 6]]
let seen = 0
const see = (x) => { seen = (seen * 31 + (x === 0 ? 1 / x > 0 ? 7 : 11 : x !== x ? 13 : x % 9973)) % 1000003 }
const move = (n, from, to) => {
  if (n === 1) { see(from); see(to); const p = piles[from], q = piles[to]; if (p === undefined || q === undefined) see(-5); else if (p.length > 0) q.push(p.pop()) }
  else { const other = 3 - from - to; move(n - 1, from, other); move(1, from, to); move(n - 1, other, to) }
}
export let run = (n, a, b) => { seen = 0; move(n, +a, +b); return seen * 1000 + piles[0].length * 100 + piles[1].length * 10 + piles[2].length }`

test('word params: a recursion over indexes answers what it did, for every Number it may be handed', () => {
  for (const optimize of ownedLevels(0, 2, 3, true, 'size', 'speed')) {
    same(TOWERS, [['run', 6, 0, 1], ...EDGES.flatMap((a) => [['run', 3, a, 1], ['run', 3, 1, a], ['run', 4, a, a]])], optimize, `optimize: ${optimize}`)
    // grows past every word: from, to and what is left of them, each the sum of the last two
    same(TOWERS, [['run', 12, 1, -1], ['run', 14, -7, 5], ['run', 10, HALF - 1, HALF - 1], ['run', 10, -HALF, -HALF]], optimize, `growing, optimize: ${optimize}`)
  }
})

test('word params: where a copy is made', () => {
  is(copies(TOWERS), ['move'], 'an index the recursion bounds by nothing')
  for (const optimize of [0, 2, 'size']) is(copies(TOWERS, optimize), [], `none at optimize: ${optimize}`)
  is(copies(TOWERS.replace('3 - from - to;', '3 - from - to | 0;').replace('move(n, +a, +b)', 'move(n, a | 0, b | 0)')), [], 'none where every call hands on a word')
  is(copies(TOWERS.replace('if (n === 1) {', 'for (let i = 0; i < 1; i++) see(i); if (n === 1) {')), [], 'none of a function with a loop')
  is(copies(TOWERS.replace('move(n - 1, from, other);', 'move(n - 1, from, to);').replace('move(n - 1, other, to)', 'move(n - 1, from, to)')), [], 'none where the calls hand on the index they were handed')
  is(copies(TOWERS.replace('if (n === 1) {', 'if (n > 9) { from = from + 1; to = to + 1 } if (n === 1) {')), [], 'none of a parameter the body writes')
  // (the values given in the arm are read by nothing else: bindings of their own, prepare/split-lives.js)
  const apart = TOWERS.replace('const other = 3 - from - to;', 'from = from + 1; to = to + 1; const other = 3 - from - to;')
  is(copies(apart), ['move'], 'one where the values the body gives the names are apart from those it was handed')
  same(apart, EDGES.flatMap((a) => [['run', 3, a, 1], ['run', 3, 1, a], ['run', 4, a, a]]), 'speed', 'its answers')
  is(copies(TOWERS.replace('+a, +b', 'a, b')), [], 'none of a value that may be no Number: the test would convert it twice')
  is(copies(TOWERS.replace('const p = piles[from], q = piles[to];', 'const p = piles[n], q = piles[n];')), [], 'none of a Number that is no index')
})

test('word params: the arguments of a call run once, in order', () => {
  const src = `const a = [3, 1, 4, 1, 5, 9, 2, 6], log = []
const t = (x) => { log.push(x); return x }
const f = (d, i, j, s) => { if (d === 0) return a[i] * 100 + a[j] * 10 + s; return f(t(d - 1), t(7 - i), t(i + j - i), t(s + a[i])) }
const g = (d, i) => d > 0 ? a[i] + g(d - 1, 7 - i) * 2 : 0
export let run = (d, i, j) => { log.length = 0; const r = f(t(+d), t(+i), t(+j), t(0)); return r + ':' + log.join() }
export let arrow = (d, i) => g(+d, +i)`
  is(copies(src).sort(), ['f', 'g'])
  for (const optimize of ownedLevels(2, 3, true, 'speed')) same(src, [['run', 0, 1, 2], ['run', 5, 2, 7], ['run', 4, 1.5, 2], ['run', 4, 8, -1], ['run', 3, NaN, -0], ['arrow', 6, 3], ['arrow', 5, 0.5], ['arrow', 5, 2 ** 29]], optimize, `optimize: ${optimize}`)
})

// Recursions of random shape: how many indexes, what each call hands on, where the calls stand, what the body reads.
const population = (seed) => {
  let s = seed * 2654435761 >>> 0
  const r = (n) => (s = Math.imul(s ^ s >>> 15, 2246822519) + 0x9E3779B9 >>> 0, (s >>> 3) % n), pick = (...a) => a[r(a.length)]
  const N = 2 + r(3), names = ['i', 'j', 'k', 'l'].slice(0, N), one = () => pick(...names), small = () => String(r(7))
  const sum = (v = 'v') => pick(() => `${small()} - ${one()}`, () => `${one()} + ${one()} - ${one()}`, () => `${one()} - ${small()}`, () => `7 - ${one()} - ${one()}`, () => one(), () => `-${one()}`,
    () => `${one()} * ${pick(2, 3, -1)}`, () => `${one()} / 2`, () => v, () => `(${one()} + ${small()}) % 8`)()
  const read = () => `a[${pick(one(), `${one()} + 1`, `${one()} - ${small()}`, 'v')}]`
  const call = () => `f(d - 1${names.map(() => ', ' + sum()).join('')}, s + 1)`
  const bit = () => pick(`(${read()} ?? -3)`, `(${one()} === 0 ? 1 / ${one()} > 0 ? 5 : 6 : 1)`, `(b[${one()} & 7])`, `Math.abs(${one()}) % 1000`, `(${one()} | 0) % 77`)
  const body = pick(
    () => `const v = ${sum(one())}; if (d === 0) return ${bit()} + s; return (${call()} * 3 + ${bit()}) % 1000003`,
    () => `const v = ${sum(one())}; if (d <= 0) return ${bit()} * 2 + ${bit()}; const x = ${call()}; ${read()}; return (x + ${call()} * 7 + ${bit()}) % 1000003`,
    () => `const v = ${sum(one())}; if (d > 0 && ${read()} !== undefined) return (${call()} + ${bit()}) % 1000003; if (d > 2) { const y = ${call()}; return y + 1 } return s + ${bit()}`,
    () => `const v = ${sum(one())}; if (d === 0) return s; let y = 0; if (${read()} === undefined) y = ${call()}; else { y = ${call()}; y = (y + ${read()}) % 1000003 } return y + ${bit()}`)()
  return { N, src: `const a = [3, 1, 4, 1, 5, 9, 2, 6], b = new Int32Array([2, 7, 1, 8, 2, 8, 1, 8])
const f = (d, ${names.join(', ')}, s) => { ${body} }
export let run = (d${names.map((n) => ', ' + n).join('')}) => f(+d${names.map((n) => ', +' + n).join('')}, 0)
export let inner = (d) => { let t = 0; for (let q = 0; q < 6; q++) t = (t * 5 + f(d, ${names.map((_, i) => pick('q', small(), `q - ${i}`)).join(', ')}, q)) % 1000003; return t }` }
}

test('word params: calls in a default, a closure, a method, a try, each other', () => {
  const src = `const a = [3, 1, 4, 1, 5, 9, 2, 6]
const f = (d, i, j) => d <= 0 ? a[i] * 10 + a[j] : (f(d - 1, 7 - i, i + j - 3) * 3 + a[i]) % 9973
const late = (d, i, v = f(d, i, 2)) => v + i
class Walk { constructor(n) { this.a = a; this.n = n } step(d, i, j) { return d <= 0 ? this.a[i] + this.a[j] + this.n : this.step(d - 1, j, 7 - i - j) + this.a[j] } }
const w = new Walk(4)
export let dflt = (d, i) => late(+d, +i)
export let clos = (d, i) => [1, 2, 3].map((x) => f(+d, +i + x, x)).join()
export let meth = (d, i, j) => w.step(+d, +i, +j)
export let tri = (d, i) => { let r = 0; try { r = f(+d, +i, 1); if (r > 20) throw new Error('x' + r); r++ } catch (e) { r = e.message.length + f(+d, 1, +i) } finally { r += f(1, +i, +i) } return r }
export let nest = (d, i) => f(+d, f(0, +i, 1) % 8, f(1, 2, +i) % 8)`
  ok(copies(src).length >= 2, 'the function and the method')
  const at = [[0, 1], [3, 2], [5, 7], [4, -0], [3, 1.5], [2, NaN], [3, 2 ** 29], [6, 0]]
  for (const optimize of ownedLevels(2, 3, true, 'speed')) same(src, at.flatMap(([d, i]) => [['dflt', d, i], ['clos', d, i], ['meth', d, i, 3], ['meth', d, 2, i], ['tri', d, i], ['nest', d, i]]), optimize, `optimize: ${optimize}`)
})

test('word params: recursions of random shape', () => {
  const wrong = []
  let made = 0
  for (let seed = 1; seed <= 60; seed++) {
    const { N, src } = population(seed)
    made += copies(src).length
    let f
    try { f = jz(src, { optimize: 'speed' }).exports } catch (e) { wrong.push(`seed ${seed}: ${e.message.slice(0, 100)}`); continue }
    const js = oracle(src), same = (g, w) => Object.is(g, w)
    // (what a bitwise operator makes of a Number past 2^63 is not the host's: README, "Bitwise operands under 2^63")
    const edges = EDGES.filter((x) => !(Math.abs(x) > 2 ** 53 && x < Infinity)), at = (n) => edges[(n * 7 + seed) % edges.length]
    const calls = [[4], [0]].map((c) => ['inner', ...c])
    for (let n = 0; n < 24; n++) calls.push(['run', n % 5, ...Array.from({ length: N }, (_, i) => n < 8 ? (n + i * 3) % 8 : at(n * 3 + i))])
    for (const [name, ...args] of calls) if (!same(f[name](...args), js[name](...args))) { wrong.push(`seed ${seed}: ${name}(${args.join()}): ${f[name](...args)} for ${js[name](...args)}`); break }
  }
  is(wrong, [])
  ok(made >= 30, `${made} of 60 take a copy`)
})
