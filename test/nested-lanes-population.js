// A population of loops whose pass holds loops, each answering what Node answers: inner loops of a count every pass
// shares and loops each pass leaves by its own test, one beside another, one inside another and under a test, over
// accumulators, recurrences, minima, counts and locals the pass set, with a store or two after them. Lanes run several
// passes of the outer loop side by side (src/optimize/vectorize/nest.js); the counts of either loop arrive at run time
// around a strip's and an inner loop of no trip among them, and the locals a pass leaves are read past the loop.
import test from 'tst'
import { population, sampled } from './_population.js'
import { mkRng } from './_fuzz.js'

const CONFIGS = [0, 2, 'size', { level: 'speed', relaxedFloat: false }]

const HEAD = `const a = new Float64Array(96), w = new Float64Array(16), s = new Float32Array(96), p = new Int32Array(96), q = new Uint8Array(96), out = new Float64Array(48), oi = new Int32Array(48), of = new Float32Array(48)
const init = () => { for (let i = 0; i < 96; i++) { a[i] = ((i * 37) % 23 - 11) * 0.375; s[i] = ((i * 29) % 19 - 9) * 0.5; p[i] = (i * 41) % 13 - 4; q[i] = i * 57 } for (let i = 0; i < 16; i++) w[i] = ((i * 7) % 5 - 2) * 0.5; for (let i = 0; i < 48; i++) { out[i] = 0; oi[i] = 0; of[i] = 0 } }`
const TAIL = 'let h = 0; for (let i = 0; i < 48; i++) h = (h * 31 + out[i] * 7 + oi[i] * 3 + of[i]) % 1000003; return h'

// What a pass holds: doubles x, u, z, words c, d, a local the inner loops may share, v
const statement = (g, k, far) => g.pick([
  `u += a[i + ${k}] * w[${k}]`, `u += w[${k}] * x`, `x = x * 0.5 + w[${k}]`, `x = x * x * 0.125 - z + ${k}`, `z = Math.min(z, x - u)`, `z = z + x * 0.25`,
  `if (x > ${g.pick(['1', 'u', 'w[' + k + ']'])}) u += ${g.pick(['1', 'z', '0.5 * ' + k])}`, `if (w[${k}] > 0) ${g.pick(['u -= x', 'v = v + 1', 'c++'])}`,
  `c += p[${k}]`, `c = (c * 3 + ${k}) | 0`, `d = c ^ ${k}`, `c += x < z ? 1 : 0`, `v += w[${k}]`, `v = w[${k}] + ${k}`, `u += v`, `u += s[i + ${k}]`, `d += q[i + ${k}] * 3`, `z -= y * ${k}`,
  ...far ? [`u += a[(i + ${k} * 2) & 63]`, `d += p[q[i] & 15]`] : [],
])
const body = (g, k, n) => Array.from({ length: n }, () => statement(g, k, g.chance(0.2))).join('; ')
const out = (g) => g.pick(['x * x > 40', 'u > 6', 'c > 9', 'x + z < -4', 'Math.abs(u - x) > 12'])
let label = 0
const loop = (g, depth) => {
  const k = `k${label++}`, inner = depth && g.chance(0.35) ? '; ' + loop(g, 0) : '', n = 1 + g.int(3)
  switch (g.int(6)) {
    case 0: return `for (let ${k} = 0; ${k} < m; ${k}++) { ${body(g, k, n)}${inner} }`
    case 1: return `for (let ${k} = ${g.int(3)}; ${k} < ${3 + g.int(9)}; ${k}++) { ${body(g, k, n)}${inner} }`
    case 2: return `for (let ${k} = 0; ${k} < ${8 + g.int(6)}; ${k}++) { ${body(g, k, n)}; if (${out(g)}) break; ${body(g, k, 1)}${inner} }`
    case 3: return `{ let ${k} = 0; while (${k} < 12 && !(${out(g)})) { ${body(g, k, n)}${inner}; ${k}++ } ${g.pick(['c += ' + k, 'd = ' + k, 'u += ' + k + ' * 0.5'])} }`
    case 4: return `for (let ${k} = 0; ${k} < m; ${k}++) { if (${g.pick(['w[' + k + '] === 0', 'x > 3', k + ' === 2'])}) continue; ${body(g, k, n)}${inner} }`
    default: return `{ let ${k} = 0; do { ${body(g, k, n)}${inner}; ${k}++ } while (${k} < ${2 + g.int(9)}${g.chance(0.5) ? ` && u < 9` : ''}) }`
  }
}
const program = (seed) => {
  const g = mkRng(seed)
  const pre = `let x = ${g.pick(['a[i]', 's[i]', 'i * 0.25 - 3', 'a[i] + y'])}, u = ${g.pick(['0', '0', 'a[i + 3]', 'y'])}, z = ${g.pick(['Infinity', '1', 'a[i] * 0.5', 'y'])}, c = ${g.pick(['0', 'p[i]', 'i'])}, d = 0, v = ${g.pick(['0', '1.5'])}`
  const loops = Array.from({ length: 1 + g.int(2) }, () => {
    const l = loop(g, 1)
    return g.chance(0.15) ? `if (${g.pick(['m > 3', 'y > 0', 'x > 0'])}) { ${l} }${g.chance(0.5) ? ` else { ${loop(g, 0)} }` : ''}` : l
  }).join('; ')
  const stores = [g.pick(['out[i] = u', 'out[i] = u + x * 0.5', 'if (u > 1) out[i] = z; else out[i] = u', 'of[i] = u']), ...g.chance(0.7) ? [g.pick(['oi[i] = c', 'oi[i] = c + d', 'oi[i] = d'])] : [], ...g.chance(0.5) ? [g.pick(['of[i] = x', 'of[i] = v + z'])] : []].join('; ')
  const last = g.chance(0.3) ? g.pick(['l = u', 'l = v', 'l = c']) : ''
  return { name: `nest ${seed}`, args: ARGS,
    src: `${HEAD}\nexport let f = (n, m, y) => { init(); let l = 0; for (let i = 0; i < n; i++) { ${pre}; ${loops}; ${stores}; ${last} } ${TAIL.replace('return h', 'return h + l')} }` }
}
const ARGS = [[0, 5, 0.5], [1, 5, 0.5], [2, 3, -0.25], [3, 0, 1], [7, 1, 0.5], [16, 5, -1.5], [33, 8, 0.75], [40, 2, 0], [17, 9, -0.5]]
const P = Array.from({ length: 120 }, (_, i) => program(i + 1))

test(sampled('nested lanes population: 120 loops that hold loops, 4 configurations'), () => population('nested lanes', P, { configs: CONFIGS, own: ['init', 'a', 'w', 's', 'p', 'q', 'out', 'oi', 'of'], chunk: 1 }))
