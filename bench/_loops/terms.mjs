// Sums written out over adjacent elements of Float64Arrays, 4,096 long. Where each term reads its elements once,
// the terms two by two are the lanes of one vector (optimize/pack-pairs.js packOperands): one multiply of two wide
// reads, each product read from its lane, the additions in the order written. The loops are ones no lane sum
// takes at JavaScript's floats: a dot product unrolled by five as the BLAS loops are, a sum weighed each round
// (`s = s * k + (…)`, whose own chain is what a round waits for), each pair's sum stored into a third array. The last
// reads the two elements its last two rounds stored a Number each: read as one vector they would wait for both
// stores to retire, and a loop that stores Numbers is left as written, the third array's among them. One kernel reads
// records: a product of two fields beside the product of the next two (a position by a velocity).
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096
const x = new Float64Array(N + 8), y = new Float64Array(N + 8), z = new Float64Array(N + 8)
const ps = []
export let init = () => {
  let s = 1
  for (let i = 0; i < N + 8; i++) { s = Math.imul(s, 1664525) + 1013904223 | 0; x[i] = s / 4294967296; y[i] = (s >> 7) / 16777216; z[i] = 0 }
  if (ps.length === 0) for (let i = 0; i < N; i++) ps.push({ x: x[i], y: y[i], vx: 1 + (i & 3), vy: 2 })
}`,
  kernels: {
    'a dot product by fives': 'let s = 0; for (let i = 0; i < N - 1; i += 5) s += x[i] * y[i] + x[i + 1] * y[i + 1] + x[i + 2] * y[i + 2] + x[i + 3] * y[i + 3] + x[i + 4] * y[i + 4]; return s',
    'products by pairs, the sum weighed': 'let s = 0; for (let i = 0; i < N; i += 2) s = s * 0.5 + (x[i] * y[i] + x[i + 1] * y[i + 1]); return s',
    'products of three by pairs': 'let s = 0; for (let i = 0; i < N; i += 2) s = s * 0.5 + (x[i] * y[i] * x[i + 2] + x[i + 1] * y[i + 1] * x[i + 3]); return s',
    'quotients by pairs, their difference': 'let s = 0; for (let i = 0; i < N; i += 2) s = s * 0.5 + (x[i] / y[i] - x[i + 1] / y[i + 1]); return s',
    'two fields of a record by two others': 'let s = 0; for (let i = 0; i < ps.length; i++) { const p = ps[i]; s += p.x * p.vx + p.y * p.vy } return s',
    'each pair\'s sum stored': 'for (let i = 0; i < N; i += 2) z[i >> 1] = x[i] * y[i] + x[i + 1] * y[i + 1]; return z[7]',
    // (its two weights the array's first elements: read each round, the array being stored into)
    'a recurrence over its last two': 'z[0] = -0.81; z[1] = 1.8; z[2] = 1; z[3] = 0.5; for (let i = 4; i < N; i++) z[i] = z[0] * z[i - 2] + z[1] * z[i - 1]; return z[N - 1]',
  },
}
