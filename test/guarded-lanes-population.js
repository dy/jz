// A population of loops whose accesses stand under a test of the counter, each answering what Node answers: a pixel
// of a row by its Number index (`y * W + x`, the sum of two such, a fraction beside it), an element past its array but
// for the test, a small function of statements called, one arm inside another, long arms and short, stores into bytes,
// words and singles. Lanes read and store such an arm whole where memory holds every place the loop would sweep
// (src/optimize/vectorize/superword.js): counts far past the arrays' ends are among the arguments.
import test from 'tst'
import { population, sampled } from './_population.js'
import { mkRng } from './_fuzz.js'

const CONFIGS = [0, 2, 'size', { level: 'speed', relaxedFloat: false }]

const HEAD = `const a = new Float64Array(80), s = new Float32Array(80), p = new Int32Array(80), q = new Uint8Array(80), px = new Uint32Array(80), out = new Float64Array(80), oq = new Uint8Array(80)
let W = 16, half = 0.5
const init = () => { for (let i = 0; i < 80; i++) { a[i] = ((i * 37) % 23 - 11) * 0.375; s[i] = ((i * 29) % 19 - 9) * 0.5; p[i] = (i * 41) % 13 - 4; q[i] = i * 57; px[i] = i * 2654435; out[i] = 0; oq[i] = i } }
const clamp = (v) => { if (v < 0) return 0; return v > 1 ? 1 : v }
const smooth = (lo, hi, v) => { let t = (v - lo) / (hi - lo); if (t < 0) t = 0; if (t > 1) t = 1; return t * t * (3 - 2 * t) }
const lit = (u, v) => { let r = u > 0 ? 0.1 + u * 0.05 : 0.04 - u * 0.02; const c = u * 0.6 - v * 0.8; if (c > 0.5) { const c2 = c * c; r += c2 * c2 * 1.5 } return r + smooth(-1, 1, v) }
const grey = (v) => { const c = (clamp(v) * 255) | 0; return (255 << 24) | (c << 16) | (c << 8) | c }`
const TAIL = 'let h = 0; for (let i = 0; i < 80; i++) h = (h * 31 + out[i] * 7 + oq[i] * 3 + (px[i] % 1009) + p[i]) % 1000003; return h'

// (an index a test of the counter keeps inside its 80 elements)
const INDEX = [
  ['y * W + x', 'x < 16 && y < 5'], ['x + y * W', 'x < W && y < 5'], ['y * W + x + 1', 'x < 15 && y < 5'], ['x', 'x < 80'], ['x + y', 'x < 70 && y < 9'],
  ['y * W + half + x - half', 'x < 16 && y < 5'], ['79 - x', 'x < 80'], ['2 * x + 1', 'x < 40'], ['x + 3', 'x > 2 && x < 77'], ['(y * W + x) | 0', 'x < 16 && y < 5'], ['y * W + x - 4', 'x >= 4 && x < 16 && y < 5'],
]
const cond = (g) => g.pick(['v > 0', 'u * u + v * v < 9', 'x > 3', 'x !== 5', 'v < u', '(x & 3) === 1', 'u > -2 && v < 4', 'x < n - 2', 'y > 1', 'x * 0.5 > v'])
const value = (g) => g.pick(['u * v', 'u + 0.5', 'lit(u * 0.2, v * 0.1)', 'smooth(-4, 4, u)', 'Math.sqrt(u * u + v * v)', 'v < 0 ? -v : v', 'clamp(v * 0.3)', 'x * 0.25', 'Math.log2(u * u + 1)', 't + u'])
const arm = (g, depth) => {
  const [at, test] = g.pick(INDEX), n = 1 + g.int(3), of = []
  const act = () => g.pick([
    `out[${at}] = ${value(g)}`, `out[${at}] += ${value(g)}`, `px[${at}] = grey(${value(g)})`, `{ const o = px[${at}] & 255, c = (o + (${value(g)} * 200 - o) * 0.5) | 0; px[${at}] = (255 << 24) | (c << 8) | c }`,
    `oq[${at}] = q[${at}] + 3`, `t = a[${at}] * 0.5`, `t += s[${at}]`, `if (${cond(g)}) t = ${value(g)}`, `p[${at}] = p[${at}] ^ x`, `c = c + q[${at}]`,
  ])
  for (let i = 0; i < n; i++) of.push(act())
  if (depth && g.chance(0.4)) of.push(arm(g, 0))
  const other = g.chance(0.3) ? ` else { ${g.pick(['t = v', 't = -1', 'c = c + 1'])} }` : ''
  return g.chance(0.5) ? `if (${cond(g)}) { if (${test}) { ${of.join('; ')} }${other} }` : `if (${test}${g.chance(0.4) ? ' && ' + cond(g) : ''}) { ${of.join('; ')} }${other}`
}
const program = (seed) => {
  const g = mkRng(seed)
  const pre = `const u = ${g.pick(['x * 0.375 - 3', '(x + 0.5 - 7) / 3', 'x - y'])}, v = ${g.pick(['y * 0.5 - u', 'u * u - 4', 'y - 2 + x * 0.125'])}; let t = ${g.pick(['0', 'u', 'v * 2'])}, c = 0`
  const arms = Array.from({ length: 1 + g.int(2) }, () => arm(g, 1)).join('; ')
  const [at, test] = g.pick(INDEX), end = g.pick([`if (${test}) out[${at}] = t`, `if (${test}) out[${at}] += c`, `if (${test} && t > 0) oq[${at}] = t * 9`, ''])
  const rows = g.chance(0.6), row = `for (let x = ${g.pick(['0', '0', '1', 'x0'])}; x < n; x++) { ${pre}; ${arms}; ${end} }`
  return { name: `guarded ${seed}`, args: rows ? ROWS : ARGS,
    src: `${HEAD}\nexport let f = (n, m, x0) => { init(); ${rows ? `for (let y = 0; y < m; y++) ${row}` : `const y = m; ${row}`}; ${TAIL} }` }
}
const ROWS = [[0, 5, 0], [1, 5, 0], [5, 3, 1], [16, 5, 0], [15, 5, 2], [40, 6, 0], [90, 7, 3], [300, 2, 0]]
const ARGS = [...ROWS, [60000, 1, 0], [400000, 3, 5]]
const P = Array.from({ length: 150 }, (_, i) => program(i + 1))

test(sampled('guarded lanes population: 150 loops whose accesses a test of the counter guards, 4 configurations'), () => population('guarded lanes', P, { configs: CONFIGS, own: ['init', 'a', 's', 'p', 'q', 'px', 'out', 'oq', 'W', 'half', 'clamp', 'smooth', 'lit', 'grey'], chunk: 1 }))
