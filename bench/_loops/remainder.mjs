// A Number carried through a remainder by a constant: checksums over 65,536 pseudo-random bytes, and a cursor's
// step by one and by seven around 441 slots.
export default {
  n: 65536, reps: 100,
  pre: `const N = 65536
const a = new Uint8Array(N)
export let init = () => { let s = 12345; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) >>> 0; a[i] = s >>> 24 } }`,
  kernels: {
    'h = (h + a[i]) % 1000': 'let h = 0; for (let i = 0; i < N; i++) h = (h + a[i]) % 1000; return h',
    'adler: x, y % 65521': 'let x = 1, y = 0; for (let i = 0; i < N; i++) { x = (x + a[i]) % 65521; y = (y + x) % 65521 } return y * 65536 + x',
    'h = (h * 31 + a[i]) % 65521': 'let h = 1; for (let i = 0; i < N; i++) h = (h * 31 + a[i]) % 65521; return h',
    'p = (p + 1) % 441': 'let p = 0, s = 0; for (let i = 0; i < N; i++) { s += a[p]; p = (p + 1) % 441 } return s',
    'p = (p + 7) % 441': 'let p = 0, s = 0; for (let i = 0; i < N; i++) { s += a[p]; p = (p + 7) % 441 } return s',
  },
}
