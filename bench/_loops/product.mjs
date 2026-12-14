// Products of 4×4 matrices over 1,024 instances, three.js's Matrix4.multiplyMatrices (bench/threescene): the sixteen
// elements of each operand read before any of the result's is written, as they must be where the result is an
// operand. Read that way, the first row's stores wait with every operand held, 32 floats, and a register file of
// 16 (x64) or 32 (an Apple M4) spills them; the elements of two literal indices of one array never meet, so each
// row's four reads go just ahead of its stores (optimize/early-stores.js). The result is a third matrix, or the
// first factor (`m.mul(m, r)`, r a rotation, so the round's values stay where they were), or a product whose
// factor's elements were stored the statement before (compose, then multiply: twelve of them forwarded), or a
// chain whose every eighth link starts from a root (`(i & 7) === 0 ? p : out[i - 1]`, the scene graph's parent:
// the arm that reads `out[i - 1]` has `i` at 1 or more, so the read is tested against no length and the loop
// needs no copy for one past it, src/compile/flow-types.js refineBitField).
const at = (r, c) => c * 4 + r
let mul = 'mul(a, b) { const ae = a.e, be = b.e, te = this.e\n'
for (const m of ['a', 'b']) for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) mul += `const ${m}${r}${c} = ${m}e[${at(r, c)}]\n`
for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) mul += `te[${at(r, c)}] = ${[0, 1, 2, 3].map(k => `a${r}${k} * b${k}${c}`).join(' + ')}\n`
mul += 'return this }'
export default {
  n: 1024, reps: 400,
  pre: `const N = 1024
class Mat {
  constructor() { this.e = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }
  ${mul}
  compose(x, y, z, s) { const te = this.e
    te[0] = s; te[1] = 0; te[2] = 0; te[3] = 0; te[4] = 0; te[5] = s; te[6] = 0; te[7] = 0
    te[8] = 0; te[9] = 0; te[10] = s; te[11] = 0; te[12] = x; te[13] = y; te[14] = z; te[15] = 1
    return this }
}
const ms = [], out = [], p = new Mat(), r = new Mat()
for (let i = 0; i < N; i++) { ms.push(new Mat()); out.push(new Mat()) }
export let init = () => {
  const c = Math.cos(0.001), s = Math.sin(0.001)
  r.e[0] = c; r.e[1] = s; r.e[4] = -s; r.e[5] = c
  p.compose(1, 2, 3, 0.5)
  for (let i = 0; i < N; i++) ms[i].compose(i * 0.25, -i, 1, 1 + (i & 7) * 0.125)
}`,
  kernels: {
    'into a third matrix': 'let t = 0; for (let i = 0; i < N; i++) t += out[i].mul(p, ms[i]).e[13]; return t',
    'into the first factor': 'let t = 0; for (let i = 0; i < N; i++) t += ms[i].mul(ms[i], r).e[12]; return t',
    'a chain from a root each eighth': 'let t = 0; for (let i = 0; i < N; i++) t += out[i].mul((i & 7) === 0 ? p : out[i - 1], ms[i]).e[13]; return t',
    'of a factor just composed': 'let t = 0; for (let i = 0; i < N; i++) t += out[i].mul(p, ms[i].compose(i, 1, 2, 1.5)).e[14]; return t',
  },
}
