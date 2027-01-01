// The two halves of one word shifted past each other and joined are a rotate, and a mask that
// clears only bits its shift drops, or keeps every bit its count is read by, is none
// (src/optimize/rules.js, ROTATES and MASKED, each row checked over the grid of words in
// test/rules.js). Here the spellings a program writes them in: every value a differential
// against the host running the same source, the operators left read from the WAT.
import test from 'tst'
import { is } from 'tst/assert.js'
import { oracle, run, wat } from './util.js'
import { levels } from './_matrix.js'

const WORDS = [0, 1, -1, 2, 77, -78, 0x12345678, 0x80000000 | 0, 0x7fffffff, 0xff00ff00 | 0, 0x00ffff00]
const agrees = (src) => {
  const f = oracle(src).f, want = WORDS.flatMap(a => WORDS.map(b => f(a, b)))
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const got = run(src, { optimize }).f, at = want.findIndex((w, i) => !Object.is(got(WORDS[i / WORDS.length | 0], WORDS[i % WORDS.length]), w))
    is(at < 0 ? '' : `${got(WORDS[at / WORDS.length | 0], WORDS[at % WORDS.length])}, not ${want[at]}`, '', `${optimize}: ${src.slice(0, 80)}`)
  }
}
const count = (src, op, optimize) => wat(src, { optimize }).match(new RegExp(`\\(i32\\.(?:${op})\\b`, 'g'))?.length ?? 0
const f = (body) => `export const f = (a, b) => { a |= 0; b |= 0; ${body} }`

test('rotates: two halves of a word joined by any operator of disjoint bits', () => {
  for (const [body, turns] of [
    ['return (a << 7) | (a >>> 25)', 1],
    ['return (a >>> 25) | (a << 7)', 1],
    ['return (a << 7) ^ (a >>> 25)', 1],
    ['return (a << 7) + (a >>> 25) | 0', 1],
    // the word an expression makes, held by a name or by none
    ['const x = a ^ b; return (x << 13) | (x >>> 19)', 1],
    ['let x = a; x = x + b | 0; x = (x << 13) | (x >>> 19); x = x ^ b; x = (x >>> 7) | (x << 25); return x', 2],
    // each half masked first, a rotate written for a count of zero too
    ['return ((a & 63) << 26) | ((a & -64) >>> 6)', 1],
    ['return ((4095 & a) << 20) | ((-4096 & a) >>> 12)', 1],
    // and each half held by a name, as a helper that builds both masks from its count holds them
    ['const p = a & 63, q = a & -64; return (p << 26) | (q >>> 6)', 1],
    ['const x = a ^ b, p = 4095 & x, q = -4096 & x; return (p << 20) | (q >>> 12)', 1],
    // a count past the word's 32
    ['return (a << 39) | (a >>> 57)', 1],
    // a count of the run, joined by `or`: at 0 and at 32 each half is the whole word
    ['return (a << b) | (a >>> 32 - b)', 1],
    ['return (a >>> 32 - b) | (a << b)', 1],
    ['return (a >>> b) | (a << 32 - b)', 1],
    ['return (a << 64 - b) | (a >>> b)', 1],
    ['return (a >>> (b & 31)) | (a << (-b & 31))', 1],
    ['a = a ^ 77; b = b + 3 | 0; return (a << b) | (a >>> -b)', 1],
    // the count masked in both halves
    ['return (a << (b & 31)) | (a >>> (32 - (b & 31)))', 1],
    ['return (a >>> (31 & b)) | (a << (32 - (31 & b)))', 1],
  ]) { const src = f(body); agrees(src); for (const l of ['size', 'speed']) is(count(src, 'rot[lr]', l), turns, `${l}: ${body}`) }
})

test('rotates: what only looks like one', () => {
  for (const body of [
    'return (a << 7) | (a >>> 24)', 'return (a << 7) | (a >> 25)', 'return (a << 7) | (b >>> 25)', 'return (a << 0) | (a >>> 0)',
    'return (a << 7) | ((a = b) >>> 25)', 'return ((a & 31) << 26) | ((a & -64) >>> 6)', 'return (a << 7) & (a >>> 25)', 'return (a << 7) - (a >>> 25) | 0',
    'return (a << b) ^ (a >>> 32 - b)', 'return (a << b) + (a >>> 32 - b) | 0', 'return (a << b) | (a >>> 31 - b)', 'return (a << b) | (b >>> 32 - b)', 'return (a << b) | (a >> 32 - b)',
  ]) { const src = f(body); agrees(src); is(count(src, 'rot[lr]', 'speed'), 0, body) }
})

test('shifts: a mask of the bits the shift drops goes, and one of a count past the five it takes; one that keeps fewer stays', () => {
  for (const [body, masks] of [
    ['return (a & 63) << 26', 0], ['return (a & 0xffff) << 16', 0], ['return (a & -64) >>> 6', 0], ['return (a & -65536) >> 16', 0], ['return (a & 0xffffffc0) >> 6', 0],
    ['return (a & 62) << 26', 1], ['return (a & -128) >>> 6', 1], ['return (a & 0x7fffffc0) >> 6', 1], ['return (a & 0x7fffffc0) >>> 6', 1],
    ['return a << (b & 31)', 0], ['return 1 << (31 & b)', 0], ['return a >>> (b & 63)', 0], ['return a >> (b & 0xff)', 0], ['return a << (b & 15)', 1], ['return a >>> (b & 30)', 1],
  ]) { const src = f(body); agrees(src); is(count(src, 'and', 'speed'), masks, body) }
})
