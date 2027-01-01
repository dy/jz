// 64-bit values kept as two words, as a compiler without 64-bit integers writes them, 4,096 steps a call: sums with
// their carry, differences, rotates, the product of half words in place and in a function, a permutation of words read
// from memory. The seed is read from an array, so it is no constant the compiler could fold.
const each = (body, pre = '') => `let al = P[0], ah = P[1], bl = P[2], bh = P[3], cl = P[4], ch = P[5], dl = P[6], dh = P[7], t = 0, u = 0; ${pre} for (let i = 0; i < 4096; i++) { ${body} } return (al ^ ah ^ bl ^ bh ^ cl ^ ch ^ dl ^ dh) >>> 0`
const add = (z, x, y) => `t = ${x}l + ${y}l | 0; ${z}h = ${x}h + ${y}h + (t >>> 0 < ${x}l >>> 0 ? 1 : 0) | 0; ${z}l = t;`
const turn = (z, x, k) => k === 32 ? `t = ${z}l ^ ${x}l; ${z}l = ${z}h ^ ${x}h; ${z}h = t;` : `t = ${z}l ^ ${x}l; u = ${z}h ^ ${x}h; ${z}l = t >>> ${k} | u << ${32 - k}; ${z}h = u >>> ${k} | t << ${32 - k};`
const mix = (w) => `${add('a', 'a', 'b')} ${w} ${turn('d', 'a', 32)} ${add('c', 'c', 'd')} ${turn('b', 'c', 24)} ${add('a', 'a', 'b')} ${turn('d', 'a', 16)} ${add('c', 'c', 'd')} ${turn('b', 'c', 31)}`
export default {
  n: 4096, reps: 600,
  pre: `const P = new Int32Array(8), W = new Int32Array(256)
let hi = 0
export let init = () => { let x = 12345; for (let i = 0; i < 8; i++) { x = Math.imul(x, 1103515245) + 12345 | 0; P[i] = x } for (let i = 0; i < 256; i++) { x = Math.imul(x, 1103515245) + 12345 | 0; W[i] = x } }
const mul = (al, ah, bl, bh) => { const x = al & 65535, y = al >>> 16, z = bl & 65535, w = bl >>> 16; let t = Math.imul(z, x); const lo = t & 65535; t = Math.imul(z, y) + (t >>> 16) | 0; const u = t >>> 16; t = Math.imul(w, x) + (t & 65535) | 0; hi = (Math.imul(w, y) + u | 0) + (t >>> 16) + Math.imul(al, bh) + Math.imul(ah, bl) | 0; return lo | t << 16 }
`,
  kernels: {
    'a sum and its carry': each(`${add('a', 'a', 'b')} bl = bl ^ al; bh = bh ^ ah;`),
    'a difference and its borrow': each('ah = ah - bh - (al >>> 0 < bl >>> 0 ? 1 : 0) | 0; al = al - bl | 0; bl = bl ^ al; bh = bh ^ ah;'),
    'four sums, four rotates': each(mix('')),
    'the same with a word of a message': each(mix('t = al + W[i * 2 & 254] | 0; ah = ah + W[(i * 2 & 254) + 1] + (t >>> 0 < al >>> 0 ? 1 : 0) | 0; al = t;')),
    'a product in place': each(`t = mul(al, ah, bl, bh); ah = hi ^ ch; al = t ^ cl; ${add('b', 'b', 'a')}`),
    'products of a function': each(Array.from({ length: 8 }, (_, j) => `t = mul(al, ah, bl + ${j} | 0, bh); u = hi; cl = cl + t | 0; ch = ch + u + (cl >>> 0 < t >>> 0 ? 1 : 0) | 0; al = al ^ cl; ah = ah ^ ch;`).join(' ')),
    'the bits of three': each('t = al ^ ~bl & cl; u = ah ^ ~bh & ch; al = bl >>> 3 | bh << 29; ah = bh >>> 3 | bl << 29; bl = cl ^ i; bh = ch; cl = t; ch = u;'),
    'a carry of a word alone': each('t = al + bl | 0; cl = cl + (t >>> 0 < al >>> 0 ? 1 : 0) | 0; al = t; bl = bl ^ 77 + i;'),
  },
}
