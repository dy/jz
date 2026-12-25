// Arithmetic of 32-bit words as hashes and ciphers write it, 4,096 words a call: a value every read of which
// converts it, given to a helper, handed back by one or kept in a variable of the module; helpers whose count is
// a literal at each call; rotates; and words read off an array by an index nothing bounds, so that each may be
// missing; a carry kept as the Boolean of its comparison. The seed and the offset are read from an array, so neither is a constant the compiler could fold.
const each = (body, pre = 'let a = 1, b = 2, c = 3, d = 4') => `const p = P[0], k = P[1]; ${pre}; for (let i = 0; i < 4096; i++) { ${body} } return (a ^ b ^ c ^ d) >>> 0`
export default {
  n: 4096, reps: 600,
  pre: `const P = new Int32Array(2), W = new Int32Array(4128), S = new Int32Array(16)
let hi = 0
export let init = () => { P[0] = 3; P[1] = 77; let x = 12345; for (let i = 0; i < W.length; i++) { x = Math.imul(x, 1103515245) + 12345 | 0; W[i] = x } }
const mix = (v, w) => { let s = 0; for (let j = 0; j < 4; j++) { s = s + (v ^ w >>> j) | 0; s ^= s << 5 } return s }
const half = (v) => { let s = v ^ 5; for (let j = 0; j < 4; j++) s = Math.imul(s, 31) + (v >>> j) | 0; return s * 0.5 }
const rot = (v, n) => { n &= 31; return n ? v << n | v >>> 32 - n : v }
const rot64 = (l, h, n) => { let t = 0; if ((n &= 63) >= 32) { t = l; l = h; h = t; n -= 32 } if (n) { t = l << n | h >>> 32 - n; h = h << n | l >>> 32 - n; l = t } hi = h; return l }
const add64 = (al, ah, bl, bh) => { const l = al + bl | 0; hi = (ah + bh | 0) + (l >>> 0 < al >>> 0 ? 1 : 0) | 0; return l }
const load64 = (q) => { hi = W[q + 1 | 0]; return W[q] | 0 }
`,
  kernels: {
    'a fraction given to a helper that reads its word': each('a = a + mix(i * 1.5, a) | 0'),
    'a sum past 2^31 given to it': each('a = mix(a + 2147483648, i)'),
    'a result read by its word': each('a = a ^ half(a + i | 0)'),
    'rot(a, 7), a helper of literal counts': each('a = a + b | 0; d = rot(d ^ a, 16); c = c + d | 0; b = rot(b ^ c, 12); a = a + i | 0; d = rot(d ^ a, 8); b = rot(b ^ c, 7)'),
    'a pair rotated, its high half in a variable': each('a = rot64(a ^ i, b, 24); b = hi; c = rot64(c ^ a, d ^ b, 16); d = hi; a = rot64(a ^ c, b ^ d, 63); b = hi'),
    'x << 7 | x >>> 25': each('a = a + b | 0; d ^= a; d = d << 16 | d >>> 16; c = c + d | 0; b ^= c; b = b << 12 | b >>> 20; a = a + i | 0; d ^= a; d = d << 8 | d >>> 24; b ^= c; b = b << 7 | b >>> 25'),
    'x << (n & 31)': each('a = a + b | 0; b = b << (i & 31) | b >>> (32 - i & 31); a = a >>> (b & 31) ^ i'),
    'words kept off an unbounded index': each('const x = W[p + i], y = W[k + (i & 1023)], z = W[p + (i & 2047) + 1]; a = a + x + y | 0; b = (b ^ a) + z | 0; c = c + (x ^ y) | 0; d = d + z + x | 0'),
    'a round over eight kept words': each('let e = W[p + i], f = W[k + (i & 1023)]; a = a + e | 0; f = f ^ a; f = f << 16 | f >>> 16; e = e + f | 0; b = b ^ e; b = b << 12 | b >>> 20; e = e + b | 0; f = f + e | 0; d = d ^ f'),
    'a pair added, its high half in a variable': each('a = add64(a, b, c, d); b = hi; c = load64(p + i | 0); d = hi; a = a ^ d; b = b + 1 | 0'),
    'a carry in a variable of numbers': each('let t = a + W[p + i] | 0; k2 = t >>> 0 < a >>> 0; a = t; b = b + k2 | 0; k2 = b & 255; t = c + b | 0; d = d + (k2 = t >>> 0 < c >>> 0) | 0; c = t ^ k2; k2 = d ^ i', 'let a = 1, b = 2, c = 3, d = 4, k2 = 0'),
    'a round with one sum in fractions': each('let e = W[p + i], f = W[k + (i & 1023)]; a = a + e | 0; f = f ^ a; f = f << 16 | f >>> 16; e = e + f | 0; b = b ^ e; b = b << 12 | b >>> 20; e = e + b | 0; f = f + e | 0; d = d ^ f; x = x + e * 0.5', 'let a = 1, b = 2, c = 3, d = 4, x = 0').replace('return (', 'return (x ^ '),
  },
}
