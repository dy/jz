// Fields of records an array holds, a record read each round and its fields stepped by word arithmetic:
// bench/decode-tta's channels (`chans[c] = initChannel(…)`, `ch.sum0 = ch.sum0 + v - (ch.sum0 >>> 4) >>> 0`). An
// array filled a slot at a time at module scope, from the front or the back, may hold a hole as far as the summary
// can tell; the slot census reads the record as its layout's all the same, a hole's store throwing before it
// writes (program-facts/shared.js): its fields keep the integer levels their stores prove, a word of
// either sign among them (`>>> 0` beside `| 0`, slot-int-census.js), and a round tests none of its five floats
// (a float's exponent read before it is made a word). 4,096 rounds a call.
const step = (arr) => `let t = 0
    for (let i = 0; i < N; i++) { const ch = ${arr}[i & 1], v = x[i] + (ch.e >> 2) | 0
      ch.s = ch.s + v - (ch.s >>> 4) >>> 0; ch.e = v; ch.p = v + ((ch.p << 5) - ch.p >> 5) | 0; t = t + (ch.p ^ ch.s) | 0 }
    return t`
export default {
  n: 4096, reps: 1500,
  pre: `const N = 4096, C = 2
const make = () => ({ e: 0, s: 16, p: 0 })
const front = new Array(C), back = new Array(C)
for (let c = 0; c < C; c++) front[c] = make()
for (let c = C - 1; c >= 0; c--) back[c] = make()
const x = new Int32Array(N)
export let init = () => { let s = 12345; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; x[i] = (s >> 8) & 1023 } }`,
  kernels: {
    'records of an array filled from the front': step('front'),
    'records of an array filled from the back': step('back'),
  },
}
