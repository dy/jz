// Loops whose passes do nothing but where what they read says so, over 60,000 elements a taker's marks are strewn in at
// random. A search that finds at the row's end: a byte from either end, two bytes at once, a short, a word, a Number.
// A scan whose act is a walk of five elements, where none is marked, one in 256, one in 64, in 16, in 4 and every one,
// its condition one part, two of one row, and one no lane holds. And what is no such loop, whose timing is to stay:
// an act of one sum, the greatest of doubles and its place.
const scan = (name, cond, act) => `const ${name} = (a, n) => { let h = 0; for (let i = 1; i < n; i++) if (${cond}) ${act}; return h }`
const WALK = 'h = (h * 33 + walk(a, i, n)) | 0'
const marks = [['none', 0], ['1 in 256', 256], ['1 in 64', 64], ['1 in 16', 16], ['1 in 4', 4], ['every one', 1]]
export default {
  n: 60000, reps: 8,
  pre: `const N = 60016, at = [${marks.map(m => m[1])}], rows = [], s2 = new Int16Array(N), w4 = new Int32Array(N), f8 = new Float64Array(N), q1 = new Uint8Array(N), q2 = new Uint8Array(N)
let seed = 12345
const rand = () => { seed = (Math.imul(seed, 1103515245) + 12345) | 0; return seed >>> 8 }
export let init = () => {
  for (let k = 0; k < at.length; k++) { const a = new Uint8Array(N), d = at[k]; for (let i = 0; i < N; i++) a[i] = d > 0 && rand() % d === 0 ? 1 : 0; rows.push(a) }
  for (let i = 0; i < N; i++) { const v = rand() & 63; q1[i] = v; q2[i] = v; s2[i] = v; w4[i] = v; f8[i] = rand() / 16384 }
  q1[59990] = 200; q1[10] = 201; s2[59990] = -300; w4[59990] = 100000; f8[59990] = -1; q2[59990] = 99 }
const walk = (a, i, n) => { let s = 0; for (let k = i; k < n && k < i + 5; k++) s = (s * 31 + a[k] + k) | 0; return s }
const first = (a, n, m) => { for (let i = 0; i < n; i++) if (a[i] === m) return i; return -1 }
const last = (a, n, m) => { for (let i = n - 1; i >= 0; i--) if (a[i] === m) return i; return -1 }
const differs = (a, b, n) => { let i = 0; while (i < n) { if (a[i] !== b[i]) break; i++ } return i }
const short = (n) => { for (let i = 0; i < n; i++) if (s2[i] === -300) return i; return -1 }
const word = (n) => { for (let i = 0; i < n; i++) if (w4[i] > 99999) return i; return -1 }
const number = (n) => { for (let i = 0; i < n; i++) if (f8[i] < 0) return i; return -1 }
${scan('one', 'a[i] === 1', WALK)}
${scan('two', 'a[i] === 1 && a[i - 1] === 0', WALK)}
${scan('held', 'a[i] === 1 && walk(a, i, n) % 3 !== 1', WALK)}
${scan('light', 'a[i] === 1', 'h = (h * 33 + i) | 0')}
const best = (n) => { let m = -1, at = 0; for (let i = 0; i < n; i++) if (f8[i] > m) { m = f8[i]; at = i } return at + m }`,
  kernels: {
    'search: a byte': 'return first(q1, 60000, 200)',
    'search: a byte, from the end': 'return last(q1, 60000, 201)',
    'search: where two rows differ': 'q1[10] = q2[10]; const r = differs(q1, q2, 60000); q1[10] = 201; return r',
    'search: a short': 'return short(60000)',
    'search: a word': 'return word(60000)',
    'search: a Number': 'return number(60000)',
    ...Object.fromEntries(marks.map(([m], k) => [`scan, a walk: ${m}`, `return one(rows[${k}], 60000)`])),
    ...Object.fromEntries([1, 2, 3].map(k => [`scan, two of a row: ${marks[k][0]}`, `return two(rows[${k}], 60000)`])),
    ...Object.fromEntries([1, 3].map(k => [`scan, a part no lane holds: ${marks[k][0]}`, `return held(rows[${k}], 60000)`])),
    ...Object.fromEntries([0, 3, 5].map(k => [`scan, a sum: ${marks[k][0]}`, `return light(rows[${k}], 60000)`])),
    'the greatest and its place': 'return best(60000)',
  },
}
