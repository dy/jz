// A 64-bit value kept as two words, its carry a comparison, its rotate four shifts, its product four products of
// half words: computed as the one value (src/optimize/word-pairs.js) where that takes fewer operations. A kernel a
// spelling, each a differential against the host over words at the ends of their ranges, the operators read from the WAT.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { funcWat, oracle, run, wat } from './util.js'
import { levels, belowOpt } from './_matrix.js'

const WORDS = [0, 1, -1, 2, 77, 0x7fffffff, 0x80000000 | 0, 0x80000001 | 0, 0x12345678, 0xffff0000 | 0, 65535]
const ROUNDS = [0, 1, 2, 5, 33]
const program = (body, pre = '') => `const M = new Int32Array(66); let HI = 0
const mul64 = (al, ah, bl, bh) => { const x = al & 65535, y = al >>> 16, z = bl & 65535, w = bl >>> 16; let t = Math.imul(z, x); const lo = t & 65535; t = Math.imul(z, y) + (t >>> 16) | 0; const u = t >>> 16; t = Math.imul(w, x) + (t & 65535) | 0; HI = (Math.imul(w, y) + u | 0) + (t >>> 16) + Math.imul(al, bh) + Math.imul(ah, bl) | 0; return lo | t << 16 }
const rotl64 = (l, h, n) => { let t = 0; if ((n &= 63) >= 32) { t = l; l = h; h = t; n -= 32 } if (n) { t = l << n | h >>> 32 - n; h = h << n | l >>> 32 - n; l = t } HI = h; return l }
${pre}
export const f = (n, p, q) => { n = n | 0; let al = p | 0, ah = q | 0, bl = Math.imul(q, 77), bh = p ^ 1234567, cl = bh * 3 | 0, ch = cl ^ 99, dl = ch - 7 | 0, dh = q | 0, t = 0, u = 0
for (let i = 0; i < 66; i++) M[i] = Math.imul(i + p | 0, -1640531535)
for (let i = 0; i < n; i++) { ${body} }
let v = 0; for (let i = 0; i < 66; i++) v = Math.imul(v ^ M[i], 16777619)
return v ^ Math.imul(al, 3) ^ Math.imul(ah, 5) ^ Math.imul(bl, 7) ^ Math.imul(bh, 11) ^ Math.imul(cl, 13) ^ Math.imul(ch, 17) ^ Math.imul(dl, 19) ^ Math.imul(dh, 23) }`
const agrees = (src) => {
  const f = oracle(src).f, grid = ROUNDS.flatMap(n => WORDS.flatMap(p => WORDS.map(q => [n, p, q]))), want = grid.map(a => f(...a))
  for (const optimize of levels(0, 1, 2, 'size', 'speed')) {
    const g = run(src, { optimize }).f, at = grid.findIndex((a, i) => g(...a) !== want[i])
    is(at < 0 ? '' : `f(${grid[at]}) is ${g(...grid[at])}, not ${want[at]}`, '', `${optimize}: ${src.slice(src.indexOf('i++) { ') + 7).slice(0, 80)}`)
  }
}
const code = (src, optimize) => funcWat(wat(src, { optimize }), 'f') || 'i32.lt_u i64.add'
const joined = (src, optimize, name) => ok(!/i32\.(lt|gt|le|ge)_u/.test(code(src, optimize)), `${name} at ${optimize}: no carry is compared`)
const check = (name, bodies) => test(`word pairs: ${name}`, () => {
  for (const body of bodies) {
    const src = program(body)
    agrees(src)
    if (!belowOpt(2)) for (const optimize of [2, 'speed']) joined(src, optimize, body.slice(0, 60))
  }
})
const SETTLE = ' bl = bl ^ al; bh = bh ^ ah;'

check('a sum, however its carry is counted', [
  't = al + bl | 0; ah = (ah + bh | 0) + (t >>> 0 < bl >>> 0 ? 1 : 0) | 0; al = t;' + SETTLE,
  't = al + bl | 0; ah = (ah + bh | 0) + (t >>> 0 < al >>> 0 ? 1 : 0) | 0; al = t;' + SETTLE,
  // (a word or one more, chosen: no other sign of a carry in the function, and the pass looks at none without one)
  't = al + bl | 0; u = ah + bh | 0; ah = t >>> 0 < al >>> 0 ? u + 1 | 0 : u; al = t;' + SETTLE,
  't = al + bl | 0; ah = ah + bh + (t >>> 0 < al >>> 0) | 0; al = t;' + SETTLE,
  // (a word stepped under the test: the same)
  't = al + bl | 0; ah = ah + bh | 0; if (bl >>> 0 > t >>> 0) ah = ah + 1 | 0; al = t;' + SETTLE,
  // a word added, its carry counted in another; a constant, one whose high word is not zero
  't = al + bl | 0; cl = cl + (t >>> 0 < al >>> 0 ? 1 : 0) | 0; al = t; bl = bl ^ 77;',
  't = al + 0x3c6ef372 | 0; ah = ah + 0xa54ff53a + (t >>> 0 < 0x3c6ef372) | 0; al = t;' + SETTLE,
])
check('sums of several', [
  't = al + bl | 0; ah = ah + bh + (t >>> 0 < al >>> 0 ? 1 : 0) | 0; al = t + cl | 0; ah = ah + ch + (al >>> 0 < cl >>> 0 ? 1 : 0) | 0; cl = cl ^ al; ch = ch ^ ah;',
  't = al + bl | 0; u = t + cl | 0; ah = ((ah + bh | 0) + (t >>> 0 < bl >>> 0) | 0) + ch + (u >>> 0 < cl >>> 0) | 0; al = u; cl = cl ^ al; ch = ch ^ ah;',
])
check('a difference and its borrow', [
  'ah = ah - bh - (al >>> 0 < bl >>> 0 ? 1 : 0) | 0; al = al - bl | 0;' + SETTLE,
  'ah = ah - (bh + (al >>> 0 < bl >>> 0) | 0) | 0; al = al - bl | 0;' + SETTLE,
  't = ah - (al >>> 0 < bl >>> 0) | 0; ah = t - bh | 0; al = al - bl | 0;' + SETTLE,
])
check('shifts and rotates among sums', [
  't = al + bl | 0; ah = ah + bh + (t >>> 0 < al >>> 0) | 0; al = t; t = bl >>> 7 | bh << 25; u = bh >>> 7 | bl << 25; bl = t ^ al; bh = u ^ ah;',
  't = al + bl | 0; ah = ah + bh + (t >>> 0 < al >>> 0) | 0; al = t; t = bl >>> 7 | bh << 25; u = bh >>> 7 | bl << 25; bl = u ^ al; bh = t ^ ah;',
  't = al + bl | 0; ah = ah + bh + (t >>> 0 < al >>> 0) | 0; al = t; t = bl >>> 7 ^ bh << 25; u = bh >>> 7; bl = t ^ al; bh = u ^ ah;',
  't = al + bl | 0; ah = ah + bh + (t >>> 0 < al >>> 0) | 0; al = t; t = (bl >>> 7) + (bh << 25) | 0; u = bh >> 7; bl = t ^ al; bh = u ^ ah;',
  't = al + bl | 0; ah = ah + bh + (t >>> 0 < al >>> 0) | 0; al = t; t = bh << 9 | bl >>> 23; bl = bl << 9 ^ al; bh = t ^ ah;',
  't = al + bl | 0; ah = ah + bh + (t >>> 0 < al >>> 0) | 0; al = t; t = bl ^ al; bl = bh ^ ah; bh = t;',
])
check('the step of a hash: four sums, four rotates', [
  `t = al + bl | 0; ah = (ah + bh | 0) + (t >>> 0 < al >>> 0) | 0; al = t; t = al + M[i & 62] | 0; ah = (ah + M[(i & 62) + 1] | 0) + (t >>> 0 < al >>> 0) | 0; al = t
t = dl ^ al; dl = dh ^ ah; dh = t; t = cl + dl | 0; ch = (ch + dh | 0) + (t >>> 0 < cl >>> 0) | 0; cl = t
t = bl ^ cl; u = bh ^ ch; bl = t >>> 24 | u << 8; bh = u >>> 24 | t << 8; t = al + bl | 0; ah = (ah + bh | 0) + (t >>> 0 < al >>> 0) | 0; al = t
t = dl ^ al; u = dh ^ ah; dl = t >>> 16 | u << 16; dh = u >>> 16 | t << 16; t = cl + dl | 0; ch = (ch + dh | 0) + (t >>> 0 < cl >>> 0) | 0; cl = t
t = bl ^ cl; u = bh ^ ch; bl = u >>> 31 | t << 1; bh = t >>> 31 | u << 1`,
  `t = al + bl | 0; ah = (ah + bh | 0) + (t >>> 0 < al >>> 0) | 0; al = t; dl = rotl64(dl ^ al, dh ^ ah, 32); dh = HI; t = cl + dl | 0; ch = (ch + dh | 0) + (t >>> 0 < cl >>> 0) | 0; cl = t; bl = rotl64(bl ^ cl, bh ^ ch, 40); bh = HI`,
])
check('a product of half words, its high word in a variable', [
  't = mul64(al, ah, bl, bh); u = HI; al = t + cl | 0; ah = u + ch + (al >>> 0 < cl >>> 0) | 0;' + SETTLE,
  't = mul64(al, al >> 31, bl, bl >> 31); u = HI; cl = cl + t | 0; ch = ch + u + (cl >>> 0 < t >>> 0) | 0; al = cl >>> 26 | ch << 6; bl = bl + al | 0;',
  't = mul64(al, 0, bl, 0); u = HI; al = al + t | 0; ah = ah + u + (al >>> 0 < t >>> 0) | 0; bl = al ^ i; bh = bh ^ ah;',
])
check('a doubled word times a word, added', [
  't = al + bl | 0; u = ah + bh | 0; u = t >>> 0 < bl >>> 0 ? u + 1 | 0 : u; const q = mul64(al << 1 & -2, 1 & (ah << 1 | al >>> 31), bl, 0); ah = HI + u | 0; al = q + t | 0; ah = al >>> 0 < q >>> 0 ? ah + 1 | 0 : ah; t = bl ^ al; u = bh ^ ah; bl = t >>> 24 | u << 8; bh = u >>> 24 | t << 8;',
])
const ADD = 't = al + cl | 0; ah = ah + ch + (t >>> 0 < al >>> 0 ? 1 : 0) | 0; al = t;'
check('what the arms of a choice and the ways out of a loop bring', [
  `if (al & 1) { t = al << 7 | ah >>> 25; ah = ah << 7 | al >>> 25; al = t } else { t = al ^ cl; u = ah ^ ch; al = t + cl | 0; ah = u + ch + (al >>> 0 < t >>> 0 ? 1 : 0) | 0 } ${ADD}`,
  `let k = 0; while (true) { ${ADD} if (al & 4) { t = al ^ dl; ah = ah ^ ch; al = t; break } if (++k > 3) break } t = al << 9 | ah >>> 23; ah = ah << 9 | al >>> 23; al = t;`,
  // a sum one of the ways out of a label passes by
  `far: { near: { if (i & 1) { if (al > bl) break near; ${ADD} } else { bl = bl ^ cl; bh = bh ^ ch } ${ADD} break far } bl = bl ^ al; bh = bh ^ ah; } t = al ^ bl; u = ah ^ bh; bl = t >>> 9 | u << 23; bh = u >>> 9 | t << 23;`,
])

// A product in a function of four words, its high word left in a variable, called more often than it is written out:
// the caller reads the call as the words it computes, and the call goes where a pair holds them all.
test('word pairs: a product a function computes', () => {
  const each = (n) => Array.from({ length: n }, (_, i) => `t = mul64(al, ah, bl + ${i} | 0, bh); u = HI; cl = cl + t | 0; ch = ch + u + (cl >>> 0 < t >>> 0 ? 1 : 0) | 0; al = al ^ cl; ah = ah ^ ch;`).join('\n')
  const joins = program(each(9))
  agrees(joins)
  // the high word alone taken, and the variable read by a function that is not inlined
  agrees(program(`mul64(al, 0, al, 0); mul64(bl, 0, HI, 0); bl = bl + HI | 0; al = al + 77777 | 0; ${each(4)}`))
  agrees(program(`t = mul64(al, ah, 19, 0); ch = high(t); al = t ^ ch; ${each(3)}`, 'const high = (v) => { let s = v; for (let j = 0; j < 5; j++) { for (let k = 0; k < 3; k++) s = s * 3 + (HI >>> k) | 0; s ^= j }; return s }'))
  if (!belowOpt(2)) for (const optimize of [2, 'speed']) ok(!/call \$mul64/.test(wat(joins, { optimize })), `no product is a call at ${optimize}`)
})

// (the comparison stays for the arms, whatever holds the sum)
test('word pairs: a carry chosen by arms that do something beside', () => {
  for (const arms of ['(cl = cl ^ 5, M[3] = u, u + 1 | 0) : (ch = u, u)', '(HI = t, u + 1 | 0) : (HI = u, u)', '(u = u + 1 | 0) : (cl = u)'])
    agrees(program(`t = al + bl | 0; u = ah + bh | 0; ah = t >>> 0 < al >>> 0 ? ${arms}; al = t;${SETTLE} dl = dl ^ HI;`))
  // (counted by the comparison's opposite, it is no carry: words, the values the same)
  agrees(program('t = al + bl | 0; ah = ah + bh + (t >>> 0 >= al >>> 0 ? 0 : 1) | 0; al = t;' + SETTLE))
})

// (an arm the program does not write brings no pair, nor one that leaves the word as the choice's own: words, the values the same)
test('word pairs: a value the arms leave in two forms', () => {
  for (const other of ['', ' else { al = al ^ dl; ah = ah ^ dh }'])
    agrees(program(`if (i & 1) { al = al + cl | 0; ah = ah + ch + (al >>> 0 < cl >>> 0 ? 1 : 0) | 0 }${other} t = al << 9 | ah >>> 23; ah = (ah << 9 | al >>> 23) ^ i; al = t ^ cl;`))
})

test('word pairs: words that are no halves stay words', () => {
  for (const body of [
    't = al + bl | 0; cl = cl ^ (t >>> 0 < al >>> 0 ? 3 : 5); al = t; bl = bl ^ 77;',
    't = al >>> 7 | bl << 25; al = t + i | 0; bl = bl ^ al;',
    't = al + bl | 0; bl = al; al = t; if (t >>> 0 < bl >>> 0) M[i & 63] = t;',
  ]) {
    const src = program(body)
    agrees(src)
    if (!belowOpt(2)) for (const optimize of [2, 'speed']) ok(!/i64\.(add|or|shl|extend)/.test(code(src, optimize)), `${body.slice(0, 40)} at ${optimize}: 32-bit words`)
  }
})

// (the sums beside it make the joining worth while, and the word only one half had was dropped)
test('word pairs: an exclusive or with a word more in one of its halves', () => {
  const sum = (z, l, h) => `t = ${z}l + ${l} | 0; ${z}h = ${z}h + ${h} + (t >>> 0 < ${z}l >>> 0 ? 1 : 0) | 0; ${z}l = t;`
  const sums = [sum('a', 'bl', 'bh'), sum('c', 'dl', 'dh'), sum('b', 77, 5), sum('d', 99, 3)].join(' ')
  for (const [low, high] of [['', ' ^ M[i]'], [' ^ M[i]', '']])
    agrees(program(`const lo = ((al ^ bl) ^ (cl ^ dl))${low}, hi = ((ah ^ ch) ^ (bh ^ dh))${high}; ${sums} al = lo >>> 7 | hi << 25; ah = hi >>> 7 | lo << 25;`))
  for (const [low, high] of [['', ' ^ M[i]'], [' ^ M[i]', '']])
    agrees(program(`${sums} const lo = (al ^ bl) ^ (cl ^ dl)${low}, hi = ((ah ^ ch) ^ (bh ^ dh))${high}; al = lo >>> 7 | hi << 25; ah = hi >>> 7 | lo << 25;`))
})

// (the helper that throws does not return, and what stood behind it owed its block a value)
test('word pairs: a pattern over what may be null beside them', () => {
  const list = 'const L = [{ x: 3, y: 4 }, null, { x: 5, y: 6 }, { x: 1, y: 2 }]'
  agrees(program(`const { x, y } = L[(i & 1) * 2]; ${ADD} ah = ah ^ x; cl = cl ^ y;`, list))
  agrees(`${list}
export const f = (n, p, q) => { let al = p | 0, ah = q | 0, t = 0; const { x, y } = L[(n & 1) * 2]; for (let i = 0; i < n; i++) { t = al + 77 | 0; ah = ah + 5 + (t >>> 0 < al >>> 0 ? 1 : 0) | 0; al = t >>> 9 | ah << 23; ah = ah >>> 9 | t << 23 } return al ^ ah ^ x ^ y }`)
})

// (computed where its parts are first known, a loop's sum ran ahead of the test the loop opens with: once more than its
// rounds, and no pass after wrote the rounds out four at a time)
test('word pairs: a loop opens with its test, not with the sum its rounds take', () => {
  for (const body of ['t = al + bl | 0; cl = cl + (t >>> 0 < al >>> 0 ? 1 : 0) | 0; al = t; bl = bl ^ 77 + i;', `${ADD} cl = cl ^ al; ch = ch ^ ah;`]) {
    const src = program(body)
    agrees(src)
    if (belowOpt(2)) continue
    const text = code(src, { level: 2, watr: false }), sum = text.indexOf('i64.add')
    ok(sum > 0 && text.slice(text.lastIndexOf('(loop', sum), sum).includes('br_if'), body.slice(0, 40))
  }
})
