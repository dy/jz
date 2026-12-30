// A population of loops whose pass is lanes' work but for what it must do in the loop's order, each answering what Node
// answers: an element stored at a computed place, a bin added to, the elements a test takes gathered to the front of an
// array, a recurrence fed by the pass's arithmetic, the last pass a test took, a store of every pass's own beside them.
// The lanes run the arithmetic, and what is left of the pass follows them pass by pass
// (src/optimize/vectorize/superword.js tailOf), or for the passes a test takes alone. The arrays are module bindings, or
// parameters and views two of which may be one buffer; rows end inside a strip, before one and at an array's end.
import test from 'tst'
import { population, sampled } from './_population.js'
import { mkRng } from './_fuzz.js'

const CONFIGS = [0, 2, 'size', { level: 'speed', relaxedFloat: false }]

const HEAD = `const a = new Float64Array(72), b = new Float64Array(72), w = new Float32Array(72), k = new Int32Array(72), q = new Uint8Array(72), e = new Float64Array(72), z = new Float64Array(72), bin = new Float64Array(16), cnt = new Int32Array(16), px = new Uint32Array(72), oq = new Uint8Array(72), lo = new Uint32Array(z.buffer), hi = new Int32Array(z.buffer)
const init = (s) => { for (let i = 0; i < 72; i++) { a[i] = ((i * 37 + s) % 23 - 11) * 0.375; b[i] = ((i * 29 + s) % 19 - 9) * 0.5; w[i] = ((i * 31) % 17 - 8) * 0.25; k[i] = (i * 41 + s) % 16; q[i] = i * 57 + s; e[i] = i * 0.5; z[i] = 1; px[i] = i; oq[i] = i * 3 } for (let i = 0; i < 16; i++) { bin[i] = i * 0.25; cnt[i] = i } }
const sum = () => { let h = 0; for (let i = 0; i < 72; i++) h = (h * 31 + a[i] * 11 + b[i] * 5 + e[i] * 7 + z[i] * 13 + (px[i] % 1009) + oq[i] + w[i] * 4) % 1000003; for (let i = 0; i < 16; i++) h = (h * 31 + bin[i] * 3 + cnt[i]) % 1000003; return h }`

const value = (g) => g.pick(['u * v', 'u + v * 0.5', 'Math.sqrt(u * u + v * v)', 'u < v ? u : v', 'Math.abs(u) - v', '(u - v) * (u - v) + 0.25', 'u * u * u - v', 'i * 0.25 + u', 'd * 0.5 + u', 'Math.floor(u * 3) + v', 'w[i] * u', 'q[i] * 0.125 - v', 'x + v', 'x * 0.25', 'z[5] * 0.5 + u'])
const cond = (g) => g.pick(['u > v', 'd > 2', 'd > 40', 'u > 0', 'q[i] === 7', 'q[i] < 60', '(i & 3) === 1', 'u * v > 1 && d < 9', 'k[i] > 11', 'v !== 1.5', 'd > 0 || u < 0', 'i > 5', 'i % 5 === 2', 'w[i] >= u', 'x > u'])
const place = (g) => g.pick([['bin', 'k[i]'], ['bin', '(i * 5) & 15'], ['bin', '(Math.abs(u) % 6 * 4) | 0'], ['z', '(i * 7) % 72'], ['z', '(u % 11 * 3 + 34) | 0'], ['e', 'k[i] * 4'], ['bin', 'k[i] + 3'], ['z', 'i * i % 71'], ['e', 'k[i]']])
// (what each keeps of the pass before it, or stores at a place of its own)
const serial = (g, n) => g.pick([
  () => { const [at, by] = place(g); return ['', `${at}[${by}] ${g.pick(['=', '+=', '-=', '+='])} ${value(g)}`] },
  () => { const [at, by] = place(g); return ['', `if (${cond(g)}) ${at}[${by}] = ${value(g)}`] },
  () => { const [at, by] = place(g); return ['', `{ const j = ${by}; if (j >= 0 && j < 60) { ${at}[j] = ${value(g)}; ${at}[j + 1] += ${value(g)} } }`] },
  () => ['', `cnt[${g.pick(['k[i]', 'q[i] & 15', '(d % 99 * 2) & 15'])}]${g.pick(['++', ' += i', ' ^= q[i]'])}`],
  () => ['', `px[(i * 11) % 72] = ${g.pick(['(255 << 24) | ((u % 99 * 9) & 255)', 'q[i] * 257', 'px[(i * 11) % 72] + 5'])}`],
  () => [`let m${n} = 0`, `if (${cond(g)}) { ${g.pick(['e', 'z', 'e', 'a'])}[m${n}] = ${g.pick(['d', 'u', 'i', value(g)])}; m${n}++ }`, `m${n}`],
  () => [`let y${n} = ${g.pick(['0', '1.5'])}`, `y${n} = y${n} * ${g.pick(['0.5', '0.875'])} + ${value(g)}${g.pick([`; e[i] = y${n}`, '', `; if (y${n} > 3) y${n} = 0`])}`, `y${n}`],
  () => [`let l${n} = -1`, `if (${cond(g)}) l${n} = ${g.pick(['i', 'd', 'u'])}`, `l${n}`],
  () => [`let c${n} = 7`, `c${n} = (Math.imul(c${n}, 31) + ${g.pick(['q[i]', 'k[i]', 'i'])}) | 0`, `c${n}`],
  () => [`let p${n} = 0`, `{ const o = p${n}; p${n} = ${g.pick(['u', 'd'])}; ${g.pick(['z', 'e'])}[i] = o + d }`, `p${n}`],
  () => ['', g.pick([`z[5] = ${value(g)}`, `t += z[5]; z[5] = u`, `{ const o = z[5]; z[5] = o * 0.5 + u; e[i] = o }`, `if (${cond(g)}) z[5] = d`, `t = t + lo[5]; lo[5] = i`, `z[4] = u; t += lo[8] + hi[9]`])],
  () => ['', `if (${cond(g)}) { ${g.pick(['oq[i]', 'oq[(i + 9) % 72]'])} = d % 99 * 9; ${g.chance(0.5) ? `z[k[i]] = ${value(g)}` : ''} }`],
])()
const beside = (g) => g.pick(['', '', `e[i] = ${value(g)}`, 't += d', 't += d; e[i] = u', `oq[i] = d % 99 * 4`, `if (${cond(g)}) t += u`, `w[i] = ${value(g)}`, `z[i] = z[i] + ${value(g)}`])

const program = (seed) => {
  const g = mkRng(seed), n = 1 + (g.chance(0.35) ? 1 : 0), own = Array.from({ length: n }, (_, i) => serial(g, i)), by = beside(g)
  const u = g.pick(['a[i]', 'a[i] * 0.5', 'w[i]', 'q[i] * 0.0625 - 3', 'a[i] - i * 0.125']), v = g.pick(['b[i]', 'b[i] + 1', '-b[i]', 'k[i]', 'b[71 - i]'])
  const parts = [...own.map(o => o[1]), by].filter(Boolean)
  if (g.chance(0.5)) parts.reverse()
  const pass = `const u = ${u}, v = ${v}, d = ${g.pick(['u * u + v * v', 'Math.sqrt(Math.abs(u * v))', 'u * 2 - v'])}; let x = ${g.pick(['0', 'v', 'u * 0.5'])}; ${g.pick(['', 'x = x + u', 'if (u > v) x = d', 'x = x * 0.5 + 1; if (d > 2) { x = x + v; x = x * 0.5 }', 'if (i > 9 && u < 0) x = 1; else x = x - v'])}; ${parts.join('; ')}`
  const loop = g.pick([`for (let i = 0; i < n; i++)`, `for (let i = s; i < n; i++)`, `for (let i = 0; i < n; i++)`, `for (let i = n - 1; i >= 0; i--)`, `for (let i = 0; i < n; i += 2)`])
  const starts = ['let t = 0', ...own.map(o => o[0]).filter(Boolean)].join('; '), ends = ['t', ...own.map(o => o[2]).filter(Boolean)].map(x => `r = r * 1.5 + ${x}`).join('; ')
  // (`e` and `z` by names of a caller's, which may be one array, another the loop reads, or a view into it)
  const named = g.chance(0.4)
  const pairs = ['e, z', 'e, e', 'a, z', 'e, b', 'e, e.subarray(1)', 'e.subarray(3), e', 'a, a.subarray(2)']
  const kernel = `const f0 = (n, s${named ? ', e, z' : ''}) => { ${starts}; ${loop} { ${pass} } let r = 0; ${ends}; return r }`
  const call = named ? pairs.map((p, i) => `if (way === ${i}) r = f0(n, s, ${p})`).join('; ') : 'r = f0(n, s)'
  return { name: `serial ends ${seed}`, args: named ? NAMED : ARGS, src: `${HEAD}\n${kernel}\nexport let f = (n, s, way) => { init(s); let r = 0; ${call}; return r + sum() }` }
}
const ARGS = [[0, 0, 0], [1, 0, 0], [2, 1, 0], [7, 2, 0], [16, 0, 0], [33, 3, 0], [64, 1, 0], [72, 0, 0], [71, 5, 0]]
const NAMED = [0, 1, 2, 3, 4, 5, 6].flatMap(way => [[5, 1, way], [16, 0, way], [59, 2, way]])
const P = Array.from({ length: 150 }, (_, i) => program(i + 1))

test(sampled('serial ends population: 150 loops whose pass ends in work of its own order, 4 configurations'), () => population('serial ends', P, { configs: CONFIGS, own: ['init', 'sum', 'f0', 'a', 'b', 'w', 'k', 'q', 'e', 'z', 'bin', 'cnt', 'px', 'oq', 'lo', 'hi'], chunk: 1 }))
