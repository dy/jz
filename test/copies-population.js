// A population of loops whose pass does one thing to two, four or eight elements side by side, a pixel's channels or a
// point's coordinates, each answering what Node answers: values of the copies' own and shared ones, tests of each
// copy's and of the pass's, inner loops that gather a window, indices clamped or one pass's own, elements read and
// written in place, a slot apart from their like, copies that differ in one place (another operator, constant, slot or
// order), a statement they share that reads one copy's local. Strips run one copy for all where they are alike (src/optimize/vectorize/reroll.js); the counts leave part of
// a strip, and the arrays may be one.
import test from 'tst'
import { population, sampled } from './_population.js'
import { mkRng } from './_fuzz.js'

const CONFIGS = [0, 2, 'size', { level: 'speed', relaxedFloat: false }]

const HEAD = `const q = new Uint8Array(320), r = new Uint8Array(320), p = new Int32Array(320), z = new Int32Array(320), a = new Float64Array(320), b = new Float64Array(320), s = new Float32Array(320), h = new Int16Array(320), c = new Uint8ClampedArray(320)
const w = new Float64Array(8), W = 9
const init = () => { for (let i = 0; i < 320; i++) { q[i] = i * 57 + 3; r[i] = i; p[i] = Math.imul(i + 1, 0x9e3779b1) >> 7; z[i] = i; a[i] = ((i * 37) % 23 - 11) * 0.375; b[i] = i * 0.5; s[i] = ((i * 29) % 19 - 9) * 0.5; h[i] = i * 911; c[i] = i * 3 } for (let i = 0; i < 8; i++) w[i] = ((i * 7) % 5 - 2) * 0.5 }
const near = (v, n) => v < 0 ? 0 : v >= n ? n - 1 : v`
const TAIL = 'let e = 0; for (let i = 0; i < 320; i++) e = (e * 31 + q[i] + r[i] * 3 + p[i] * 5 + z[i] * 7 + a[i] * 8 + b[i] * 16 + s[i] * 2 + h[i] + c[i]) % 1000003; return e + l'
const WORDS = ['q', 'p', 'h', 'c'], FLOATS = ['a', 's'], INTO = { q: ['r', 'q', 'c', 'z'], p: ['z', 'p'], h: ['h', 'z'], c: ['c', 'r'], a: ['b', 'a', 's'], s: ['s', 'b'] }

// One copy, at the slot `o + j`: `t` its locals' names, `x` the element's index
const copyOf = (g, float) => {
  const src = g.pick(float ? FLOATS : WORDS), into = g.pick(INTO[src]), shared = g.pick(float ? ['g', '0.5', 'w[1]', 'i * 0.25'] : ['g', '3', 'i', 'n']), gap = g.pick([0, 0, 0, 0, 'M', '-M', 1])
  const ops = float ? [(v) => `${v} * ${shared}`, (v) => `${v} + ${shared}`, (v) => `${v} - 1.5`, (v) => `Math.sqrt(Math.abs(${v}))`, (v) => `(${v} > 1 ? 1 : ${v})`, (v) => `Math.min(${v}, 3)`]
    : [(v) => `(${v} * ${shared}) | 0`, (v) => `(${v} + ${shared}) | 0`, (v) => `(${v} >> 1)`, (v) => `(${v} / 9 | 0)`, (v) => `(${v} > 99 ? 99 : ${v})`, (v) => `(${v} ^ 0x55)`, (v) => `(${v} & 63)`]
  const chain = Array.from({ length: 1 + g.int(3) }, () => g.pick(ops)), form = g.int(6), index = g.pick(['x', 'x', 'x', 'y'])
  const value = (v) => chain.reduce((e, f) => f(e), v)
  return { src, into, gap, form, index, value }
}
// (where one copy is unlike the rest)
const program = (seed) => {
  const g = mkRng(seed), M = g.pick([2, 4, 4, 4, 8]), float = g.chance(0.4), of = copyOf(g, float), odd = g.chance(0.25) ? { at: g.int(M), how: g.int(4) } : null
  const order = Array.from({ length: M }, (_, j) => j)
  if (odd?.how === 0) [order[0], order[1]] = [order[1], order[0]]
  const by = (j) => { const k = odd?.how === 1 && odd.at === j ? (j + 1) % M : j; return `${k ? ' + ' + k : ''}${of.gap ? of.gap === 1 ? ' + 1' : of.gap === 'M' ? ` + ${M}` : ` - ${M}` : ''}` }
  const load = (j) => `${of.src}[${of.index}${by(j)}]`, last = (j, v) => odd?.how === 2 && odd.at === j ? `(${v}) + 1` : v
  const store = (j, v) => `${of.into}[x${j ? ' + ' + j : ''}] = ${last(j, v)}`
  const lines = order.map(j => {
    const v = of.value(load(j))
    switch (of.form) {
      case 0: return { body: store(j, v) }
      case 1: return { pre: `const t${j} = ${load(j)}`, body: store(j, of.value(`t${j}`)) }
      case 2: return { pre: `let t${j} = ${v}`, body: `if (t${j} > ${odd?.how === 3 && odd.at === j ? 6 : 5}) t${j} = 5; ${store(j, `t${j}`)}` }
      case 3: return { pre: `let t${j} = 0`, trip: `t${j} += ${of.src}[v${by(j)}]${float ? ' * w[k]' : ''}`, body: store(j, float ? `t${j} * 0.2` : `t${j} / 5 | 0`) }
      case 4: return { body: `if (${load(j)} > ${float ? 0 : 40}) ${store(j, v)}` }
      default: return { pre: `let t${j} = ${load(j)}`, mid: `t${j} = ${of.value(`t${j}`)}`, body: store(j, `t${j}`) }
    }
  })
  const row = g.pick(['', '', ` + m * ${M}`]), y = g.pick([`near(i - 1, n) * ${M}`, `(i * 5 % 16) * ${M}`, `(near(i + m, n)) * ${M} + ${M}`])
  const parts = [`const x = i * ${M}${row}`, ...of.index === 'y' ? [`const y = ${y}`] : [], ...lines.flatMap(l => l.pre ?? []), g.chance(0.5) ? '' : 'const g0 = i']
  const mid = lines.flatMap(l => l.mid ?? [])
  if (mid.length) parts.push(g.chance(0.4) ? `if (m > 1) { ${mid.join('; ')} }` : g.chance(0.4) ? `if (i & 1) { ${mid.join('; ')} }` : mid.join('; '))
  if (of.form === 3) parts.push(`for (let k = 0; k < ${g.pick(['5', '5', 'm', '3'])}; k++) { const v = (${g.pick([`near(i + k - 2, n)`, `i + k`])}) * ${M}${row}; ${lines.map(l => l.trip).join('; ')} }`)
  // (what one copy's local gives all of them, and a local beside them)
  const own = mkRng(seed * 7919), t = [1, 2, 3, 5].includes(of.form) ? `t${own.int(M)}` : null, given = t && own.chance(0.15)
  if (given) parts.push(`const u = ${t} * 2`)
  parts.push(...lines.map((l, j) => given ? l.body.replace(/^(.*) = ([^;]*)$/, float ? '$1 = $2 + u' : '$1 = ($2) + u | 0') : l.body))
  if (t && own.chance(0.15)) parts.push(own.pick([`l += ${t}`, `l = ${t}`, `l = Math.max(l, ${t})`]))
  if (g.chance(0.15)) parts.push(g.pick(['l += i', 'l = x', 'if (i > 2) l = 7']))
  return { name: `copies ${seed}`, args: ARGS, src: `${HEAD}\nexport let f = (n, m, g) => { init(); let l = 0; for (let i = ${g.pick(['0', '0', '1'])}; i < n; i++) { ${parts.filter(Boolean).join('; ')} } ${TAIL} }` }
}
const ARGS = [[0, 1, 3], [1, 2, 3], [2, 0, -2], [3, 1, 5], [5, 2, 3], [8, 1, 7], [17, 3, 2], [25, 1, 3]]
const P = Array.from({ length: 150 }, (_, i) => program(i + 1))

test(sampled('copies population: 150 loops whose pass does one thing side by side, 4 configurations'), () => population('copies', P, { configs: CONFIGS, own: ['init', 'near', 'q', 'r', 'p', 'z', 'a', 'b', 's', 'h', 'c', 'w', 'W'], chunk: 1 }))
