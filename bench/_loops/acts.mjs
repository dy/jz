// Loops of 2,048 passes that do what no lanes hold only where a test of the pass's own holds, by how often it does, over
// data no core has seen (64 rows in turn) and over one row again and again, whose branches a core may learn: a bin added
// to where a word, a byte or a Number is below a limit, two elements swapped where the place one names is further on.
const often = { '1 in 64': 16, '1 in 16': 64, '1 in 4': 256, '1 in 2': 512, '7 in 8': 896 }
const bin = (x, k) => `const p = N * (turn = (turn + 1) & 63); for (let i = 0; i < N; i++) { if (${x}[p + i] < ${k}) c[k[i]]++ } return 0`
export default {
  n: 2048, reps: 200,
  pre: `const N = 2048, M = N * 64, w = new Int32Array(M), u = new Uint8Array(M), d = new Float64Array(M), q = new Uint32Array(M), k = new Int32Array(N), c = new Int32Array(256), re = new Float64Array(N), im = new Float64Array(N), rev = new Uint32Array(N)
let turn = 0
export let init = () => { let s = 12345; for (let i = 0; i < M; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; w[i] = (s >>> 7) & 1023; u[i] = s >>> 9; d[i] = (s >>> 11) & 1023; q[i] = (s >>> 5) & 2047 }
  for (let i = 0; i < N; i++) { k[i] = w[i] & 255; re[i] = i; im[i] = -i; let r = 0, v = i; for (let j = 0; j < 11; j++) { r = (r << 1) | (v & 1); v >>= 1 } rev[i] = r } }
const swap = (o, p) => { for (let i = 0; i < N; i++) { const j = o[p + i]; if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; const v = im[i]; im[i] = im[j]; im[j] = v } } }`,
  kernels: Object.fromEntries([
    ...Object.entries(often).map(([name, n]) => [`a word below a limit: ${name}`, bin('w', n)]),
    ...Object.entries(often).map(([name, n]) => [`a byte: ${name}`, bin('u', n / 4)]),
    ...Object.entries(often).map(([name, n]) => [`a Number: ${name}`, bin('d', n)]),
    ['a word, 1 in 4, one row', bin('w', 256).replace('(turn = (turn + 1) & 63)', '0')],
    ['a word, 1 in 2, one row', bin('w', 512).replace('(turn = (turn + 1) & 63)', '0')],
    ['a swap further on', 'swap(q, N * (turn = (turn + 1) & 63)); return 0'],
    ['a swap further on, one row', 'swap(q, 0); return 0'],
    ['a swap by the bits reversed', 'swap(rev, 0); return 0'],
  ]),
}
