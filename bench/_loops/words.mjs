// Arithmetic of 32-bit words as hashes and ciphers write it, 4,096 words a call: a half of a pair handed back in a
// variable of the module, words read off an array by an index nothing bounds, so that each may be missing, and a
// carry kept as the Boolean of its comparison. The seed and the offset are read from an array, so neither is a
// constant the compiler could fold.
const each = (body, pre = 'let a = 1, b = 2, c = 3, d = 4') => `const p = P[0], k = P[1]; ${pre}; for (let i = 0; i < 4096; i++) { ${body} } return (a ^ b ^ c ^ d) >>> 0`
export default {
  n: 4096, reps: 600,
  pre: `const P = new Int32Array(2), W = new Int32Array(4128)
let hi = 0
export let init = () => { P[0] = 3; P[1] = 77; let x = 12345; for (let i = 0; i < W.length; i++) { x = Math.imul(x, 1103515245) + 12345 | 0; W[i] = x } }
const rot64 = (l, h, n) => { let t = 0; if ((n &= 63) >= 32) { t = l; l = h; h = t; n -= 32 } if (n) { t = l << n | h >>> 32 - n; h = h << n | l >>> 32 - n; l = t } hi = h; return l }
`,
  kernels: {
    'a pair rotated, its high half in a variable': each('a = rot64(a ^ i, b, 24); b = hi; c = rot64(c ^ a, d ^ b, 16); d = hi; a = rot64(a ^ c, b ^ d, 63); b = hi'),
    'a round over eight kept words': each('let e = W[p + i], f = W[k + (i & 1023)]; a = a + e | 0; f = f ^ a; f = f << 16 | f >>> 16; e = e + f | 0; b = b ^ e; b = b << 12 | b >>> 20; e = e + b | 0; f = f + e | 0; d = d ^ f'),
    'a carry in a variable of numbers': each('let t = a + W[p + i] | 0; k2 = t >>> 0 < a >>> 0; a = t; b = b + k2 | 0; k2 = b & 255; t = c + b | 0; d = d + (k2 = t >>> 0 < c >>> 0) | 0; c = t ^ k2; k2 = d ^ i', 'let a = 1, b = 2, c = 3, d = 4, k2 = 0'),
  },
}
