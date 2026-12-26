// The identities a 64-bit value kept as two words is joined by (src/optimize/word-values.js, word-pairs.js), a row each and
// each alone: what the two words are computed as, and the value they are the halves of, in BigInt. A row is checked three
// ways over random words and the ends of their range, the value taken once, twice and three times over: the spelling answers
// what BigInt does (the identity holds), the joined function answers the same, and it holds the 64-bit operator the row names.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { compile as assemble } from 'watr'
import { joinWordPairs } from '../src/optimize/word-pairs.js'

// ---- a spelling, over the words of three values A, B and C ----
const c = (k) => ['i32.const', k], op = (name) => (x, y) => [`i32.${name}`, x, y]
const add = op('add'), sub = op('sub'), xor = op('xor'), or = op('or'), and = op('and'), mul = op('mul'), below = op('lt_u'), above = op('gt_u')
const shl = (x, k) => op('shl')(x, c(k)), shr = (x, k) => op('shr_u')(x, c(k)), sar = (x, k) => op('shr_s')(x, c(k))
const NAMES = ['$al', '$ah', '$bl', '$bh', '$cl', '$ch'], [al, ah, bl, bh, cl, ch] = NAMES.map(name => () => ['local.get', name])
const pick = (x, y, t) => ['select', x, y, t], none = c(0)
const half = (x) => and(x, c(65535)), top = (x) => shr(x, 16)
// the products of the half words of x and y, summed with their carries: the high word of x * y, and its low word of the same sums
const twice = () => shl(al(), 1), partial = (x, y) => add(mul(top(x()), half(y())), top(mul(half(x()), half(y()))))
const crossed = (x, y) => add(mul(half(x()), top(y())), half(partial(x, y)))
const high = (x, y) => add(add(mul(top(x()), top(y())), top(partial(x, y))), top(crossed(x, y)))
const low = (x, y) => or(shl(crossed(x, y), 16), half(mul(half(x()), half(y()))))

// (C added to the value of the words l and h)
const plus = (l, h) => [add(l, cl()), add(add(h, ch()), below(add(l, cl()), cl()))]

// (that value rotated right by 7)
const turned = (l, h) => [or(shr(l, 7), shl(h, 25)), or(shr(h, 7), shl(l, 25))]

const J = (l, h) => BigInt(h) << 32n | BigInt(l)
const M = (1n << 64n) - 1n, W = (1n << 32n) - 1n
const sum = () => add(al(), bl()), highs = () => add(ah(), bh()), carried = () => add(highs(), below(sum(), al())), diff = () => sub(al(), bl()), borrowed = () => sub(sub(ah(), bh()), below(al(), bl()))
const turn = (v, k) => (v << k | v >> 64n - k) & M
// [what it is, the low word, the high word, the value, the operator]
const ROWS = [
  ['a sum, its carry against the first word', sum(), carried(), (a, b) => a + b, 'i64.add'],
  ['a sum, its carry against the second', sum(), add(highs(), below(sum(), bl())), (a, b) => a + b, 'i64.add'],
  ['a sum, its carry by the word above', sum(), add(highs(), above(al(), sum())), (a, b) => a + b, 'i64.add'],
  ['a sum, its carry chosen', sum(), pick(add(highs(), c(1)), highs(), below(sum(), al())), (a, b) => a + b, 'i64.add'],
  ['a sum, its carry by the arms of a choice', sum(), ['if', ['result', 'i32'], below(sum(), al()), ['then', add(highs(), c(1))], ['else', highs()]], (a, b) => a + b, 'i64.add'],
  ['a sum of three', add(sum(), cl()), add(add(carried(), ch()), below(add(sum(), cl()), cl())), (a, b, d) => a + b + d, 'i64.add'],
  ['a carry told by a word that is no sum, C added, turned', ...turned(...plus(xor(al(), bl()), add(ah(), below(xor(al(), bl()), bl())))), (a, b, d) => turn(J(b & W, a >> 32n) + ((a ^ b) - b & W) + d & M, 57n), 'i64.add'],
  ['a sum with a constant', add(al(), c(0x3c6ef372)), add(add(ah(), c(0xa54ff53a | 0)), below(add(al(), c(0x3c6ef372)), al())), (a) => a + 0xa54ff53a3c6ef372n, 'i64.add'],
  ['a difference and its borrow', diff(), borrowed(), (a, b) => a - b, 'i64.sub'],
  ['a difference, the borrow taken with the high word', diff(), sub(ah(), add(bh(), below(al(), bl()))), (a, b) => a - b, 'i64.sub'],
  ['an exclusive or of a sum', xor(sum(), cl()), xor(carried(), ch()), (a, b, d) => (a + b) ^ d, 'i64.xor'],
  ['an and of a sum and a difference', and(sum(), diff()), and(carried(), borrowed()), (a, b) => (a + b) & (a - b), 'i64.and'],
  ['an or of a sum and a difference', or(sum(), diff()), or(carried(), borrowed()), (a, b) => (a + b) | (a - b), 'i64.or'],
  ['a rotate', or(shr(al(), 7), shl(ah(), 25)), or(shr(ah(), 7), shl(al(), 25)), (a) => turn(a, 57n), 'i64.rotr'],
  ['a rotate of a sum, by 32 and more', or(shr(carried(), 7), shl(sum(), 25)), or(shr(sum(), 7), shl(carried(), 25)), (a, b) => turn(a + b & M, 25n), 'i64.rotr'],
  ['a rotate, its shifts added', add(shr(al(), 7), shl(ah(), 25)), xor(shr(ah(), 7), shl(al(), 25)), (a) => turn(a, 57n), 'i64.rotr'],
  ['a right shift', or(shr(al(), 7), shl(ah(), 25)), shr(ah(), 7), (a) => a >> 7n, 'i64.shr_u'],
  ['a right shift of a signed value', or(shr(al(), 7), shl(ah(), 25)), sar(ah(), 7), (a) => BigInt.asIntN(64, a) >> 7n & M, 'i64.shr_s'],
  ['a left shift', shl(al(), 7), or(shl(ah(), 7), shr(al(), 25)), (a) => a << 7n & M, 'i64.shl'],
  ['a product of two words, of its half words', low(al, bl), high(al, bl), (a, b) => (a & W) * (b & W), 'i64.mul'],
  ['a product added to a value, its low word an i32.mul', ...plus(mul(al(), bl()), high(al, bl)), (a, b, d) => (a & W) * (b & W) + d, 'i64.mul'],
  ['a product of a word doubled', ...plus(mul(twice(), bl()), add(high(twice, bl), mul(shr(al(), 31), bl()))), (a, b, d) => (a & W) * 2n * (b & W) + d, 'i64.shl'],
  ['a product of two values', ...plus(mul(al(), bl()), add(add(high(al, bl), mul(al(), bh())), mul(ah(), bl()))), (a, b, d) => a * b + d, 'i64.mul'],
]

const EDGES = [0, 1, 2, 0x7fff, 0x8000, 0xffff, 0x10000, 0x7fffffff, 0x80000000, 0x80000001, 0xffff0000, 0xfffffffe, 0xffffffff]
let seed = 0x2545F491
const word = () => { seed = Math.imul(seed, 1664525) + 1013904223 | 0; return seed & 3 ? (seed ^ seed >>> 15) >>> 0 : EDGES[(seed >>> 8) % EDGES.length] }
const clone = (n) => Array.isArray(n) ? n.map(clone) : n
const holds = (n, name) => Array.isArray(n) && (n[0] === name || n.some(x => holds(x, name)))
// the function that reads the words of A, B and C from memory, gives A the row's two words as often as asked and leaves it there
const written = (lo, hi) => ['func', '$f', ['export', '"f"'], ['param', '$n', 'i32'], ...[...NAMES, '$l', '$h'].map(name => ['local', name, 'i32']),
  ...NAMES.map((name, i) => ['local.set', name, ['i32.load', `offset=${4 * i}`, none]]),
  ['loop', '$r', ['local.set', '$l', clone(lo)], ['local.set', '$h', clone(hi)], ['local.set', '$al', ['local.get', '$l']], ['local.set', '$ah', ['local.get', '$h']],
    ['br_if', '$r', ['local.tee', '$n', sub(['local.get', '$n'], c(1))]]],
  ['i32.store', 'offset=24', none, al()], ['i32.store', 'offset=28', none, ah()]]
const made = (fn) => {
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(assemble(['module', ['memory', ['export', '"m"'], 1], fn])))
  const m = new Uint32Array(exports.m.buffer)
  return (w, n) => { m.set(w); exports.f(n); return BigInt(m[7]) << 32n | BigInt(m[6]) }
}

test('word identities: each alone, against BigInt', () => {
  for (const [name, lo, hi, value, joins] of ROWS) {
    const fn = written(lo, hi), words = made(clone(fn))
    ok(joinWordPairs(fn) && holds(fn, joins), `${name}: ${joins}`)
    const pair = made(fn)
    let wrong = ''
    for (let i = 0; i < 4000 && !wrong; i++) {
      const w = Array.from({ length: 6 }, word), n = 1 + i % 3
      let want = J(w[0], w[1])
      for (let k = 0; k < n; k++) want = value(want, J(w[2], w[3]), J(w[4], w[5])) & M
      if (words(w, n) !== want) wrong = `the words of ${w}, ${n} times, are ${words(w, n)}, not ${want}`
      else if (pair(w, n) !== want) wrong = `the pair of ${w}, ${n} times, is ${pair(w, n)}, not ${want}`
    }
    is(wrong, '', name)
  }
})
