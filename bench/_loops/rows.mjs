// Rows of a dynamic program over 4,096 cells: a cell made from the cell above, the cell before and the diagonal,
// each a sum of an int32 the program cannot bound. The edit distance's row is the bench's levenshtein; the others
// are the same class under other recurrences: a common subsequence's (one sum, of the diagonal), a local
// alignment's (sums up and down, floored at zero), and a row whose cell is the least of two neighbours plus a byte.
// Each pass takes a fresh row and a fresh symbol out of 65,536 random values (the copy is a twentieth of a
// nanosecond a cell on an Apple M4): a row run again over its own result settles into a pattern a branch
// predictor learns, which no program's rows are, and a conditional update then reads as cheaper than it is.
const row = (cell) => `p = (p + 4099) % M; for (let j = 0; j <= N; j++) r[j] = src[p + j]; const ai = a[p & 4095]; let diag = r[0]; for (let j = 1; j <= N; j++) { const up = r[j]; ${cell} diag = up; r[j] = m } return r[N]`
export default {
  n: 4096, reps: 1500,
  pre: `const N = 4096, M = 65536
const a = new Uint8Array(N), b = new Uint8Array(N), r = new Int32Array(N + 1), src = new Int32Array(M + N + 1)
let p = 0
export let init = () => { let s = 0x1234abcd | 0; for (let i = 0; i < N; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; a[i] = (s >>> 0) % 8; b[i] = (s >>> 8) % 8 } for (let i = 0; i < M + N + 1; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; src[i] = (s >>> 4) % 64 } }`,
  kernels: {
    'edit distance': row('const sub = diag + (ai === b[j - 1] ? 0 : 1); let m = up + 1; const ins = r[j - 1] + 1; if (ins < m) m = ins; if (sub < m) m = sub;'),
    'common subsequence': row('const hit = diag + 1; let m = ai === b[j - 1] ? hit : up; const left = r[j - 1]; if (left > m) m = left;'),
    'local alignment': row('const s = diag + (ai === b[j - 1] ? 2 : -1); let m = up - 1; const l = r[j - 1] - 1; if (l > m) m = l; if (s > m) m = s; if (m < 0) m = 0;'),
    'least of two and a byte': row('let m = up + b[j - 1]; const left = r[j - 1] + 1; if (left < m) m = left;'),
  },
}
