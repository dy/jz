// A local that may hold undefined or null and is read numerically in a loop
// carries its ToNumber in a shadow local (compile/num-shadow.js): the loop
// reads the shadow, a read of the local itself still sees undefined or null.
// A recursion seeded from a checked read (`let z = s[0]`, the state on a
// parameter object in audiojs's filters) converted its seed on every iteration.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, oracle, run, wat } from './util.js'

const src = `let proc = (x, s) => { let z = s[0], a = 0.5; for (let i = 0; i < x.length; i++) z = z * 0.5 + x[i] * a; return z }
let fill = (n, v) => new Float32Array(n).fill(v)
export let seeded = () => [proc(fill(4, 1), new Float64Array(0)), proc(fill(0, 1), new Float64Array(0)), proc(fill(3, 2), new Float64Array(1).fill(4)), proc(fill(0, 1), new Float64Array(1).fill(4))].map(String).join()
let steps = (n, init) => { let v = init; for (let i = 0; i < n; i++) { v = v - 1; if (v < -2) v++ } return v }
export let fromNull = () => [steps(0, null), steps(3, null), steps(0, undefined), steps(2, undefined), steps(4, 1)].map(String).join()
let counted = (n, arr) => { let c = arr[0]; for (let i = 0; i < n; i++) c++; return c }
export let updates = () => [counted(0, []), counted(2, []), counted(2, [5]), counted(0, [null])].map(String).join()
let late = (x) => { let m; for (let i = 0; i < x.length; i++) m = m > x[i] ? m : x[i]; return m }
export let uninit = () => [late([]), late([3, 1, 4]), late([NaN])].map(String).join()`
const calls = [['seeded', []], ['fromNull', []], ['updates', []], ['uninit', []]]

for (const optimize of levels(0, 2, 3, 'size'))
  test(`num shadow: a maybe-missing number read in a loop keeps its identity at ${optimize}`, () => {
    for (const [name, args] of calls) agree(src, name, args, { optimize }, `${name}() at ${optimize}`)
  })

// In a copy of a loop whose reads all hit, the local and its shadow are one Number, written together: the lanes hold
// one and set the other past them (optimize/vectorize/twins.js). `let m = a[0]` of an empty array starts the two
// apart, undefined and NaN; a read past the end parts them on the way.
const folds = {
  max: 'let m = -1; for (let i = 0; i < n; i++) if (a[i] > m) m = a[i]; return m',
  from: 'let m = a[0]; for (let i = 1; i < n; i++) if (a[i] > m) m = a[i]; return m',
  least: 'let m = a[0]; for (let i = 1; i < n; i++) if (a[i] < m) m = a[i]; return m',
  upTo: 'let m = a[0]; for (let i = 0; i < n; i++) if (a[i] >= m) m = a[i]; return m',
  choice: 'let m = -1; for (let i = 0; i < n; i++) m = a[i] > m ? a[i] : m; return m',
  named: 'let m = a[0]; for (let i = 0; i < n; i++) { const v = a[i]; if (v > m) m = v } return m',
  both: 'let lo = a[0], hi = a[0]; for (let i = 1; i < n; i++) { if (a[i] < lo) lo = a[i]; if (a[i] > hi) hi = a[i] } return [lo, hi]',
  where: 'let m = a[0], k = 0; for (let i = 1; i < n; i++) if (a[i] > m) { m = a[i]; k = i } return [m, k]',
  sum: 'let s = a[0]; for (let i = 1; i < n; i++) s += a[i]; return s',
  mixed: 'let m = a[0], s = 0; for (let i = 1; i < n; i++) { s += a[i] * 2; if (a[i] > m) m = a[i] } return [m, s]',
  reset: 'let m = a[0]; for (let i = 1; i < n; i++) { if (a[i] > m) m = a[i]; if (a[i] === 3) m = 0 } return m',
  held: 'let m = a[0]; const o = new Float64Array(40); for (let i = 0; i < n && i < 40; i++) { if (a[i] > m) m = a[i]; o[i] = m } return [m, o[0], o[5], o[33]]',
  outer: 'let m = a[0]; for (let r = 0; r < 3; r++) for (let i = r; i < n; i++) if (a[i] > m) m = a[i]; return m',
}
const TYPES = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint8Array'], KINDS = 8, SIZES = [0, 1, 2, 7, 8, 33, 100]
const makers = TYPES.map((T, t) => `const made${t} = (kind, n) => {
  const a = new ${T}(n)
  for (let i = 0; i < n; i++) a[i] = kind === 0 ? i : kind === 1 ? (i * 37 % 101) * 0.5 : kind === 2 ? -1 - i : kind === 3 ? (i % 5 === 2 ? NaN : i * 7 % 13)
    : kind === 4 ? NaN : kind === 5 ? (i % 2 ? -0 : 0) : kind === 6 ? (i === 0 ? NaN : i % 4) : n - i
  return a
}`).join('\n')
// (a caller for each element type: one array type a site, as a program holds it)
const program = Object.entries(folds).map(([name, body]) => TYPES.map((T, t) => `const ${name}${t} = (a, n) => { ${body} }
export let ${name}_${t} = (kind, size, n) => { const r = ${name}${t}(made${t}(kind, size), n); return typeof r === 'object' ? r.map(String).join() : Object.is(r, -0) ? '-0' : String(r) }`).join('\n')).join('\n')
// (README "Float results at 'speed'": the greatest of two zeros may take either sign there)
const unsigned = (r) => r.replace(/-0(?![.\d])/g, '0')
for (const optimize of levels(0, 2, true, 3, 'size').flatMap(o => o === 3 ? [3, { level: 3, relaxedFloat: false }] : [o]))
  test(`num shadow: a fold's Number and its shadow are one past the lanes at ${JSON.stringify(optimize)}`, () => {
    const got = run(makers + '\n' + program, { optimize }), want = oracle(makers + '\n' + program)
    const wrong = []
    for (const name of Object.keys(folds)) for (let t = 0; t < TYPES.length; t++) for (let kind = 0; kind < KINDS; kind++) for (const size of SIZES) for (const n of [size, size - 1, size + 3, size + 40]) {
      const g = got[`${name}_${t}`](kind, size, n), w = want[`${name}_${t}`](kind, size, n)
      if (g !== w && (optimize !== 3 || unsigned(g) !== unsigned(w))) wrong.push(`${name} ${TYPES[t]} ${kind} ${size} ${n}: ${g} for ${w}`)
    }
    is(wrong.slice(0, 5), [])
  })

test('num shadow: an extreme and a sum over a parameter are found in lanes', () => {
  if (belowOpt(2)) return
  const of = (body, T = 'Int32Array', optimize = 2) => wat(`const fold = (a, n) => { ${body} }
    export let f = (n) => { const a = new ${T}(n); for (let i = n - 1; i >= 0; i--) a[i] = i ^ 5; return fold(a, n) }`, { optimize })
  for (const name of ['max', 'from', 'least', 'choice', 'named']) ok(/i32x4\.(max|min)_s/.test(of(folds[name])), `${name}: words`)
  ok(/f64x2\.pmax/.test(of(folds.from, 'Float64Array', 3)), 'Numbers at speed, more accumulators than one')
  ok(!/f64x2\.p(max|min)/.test(of(folds.from, 'Float64Array')), 'one accumulator of two waits longer than the branch, which is foretold')
})
