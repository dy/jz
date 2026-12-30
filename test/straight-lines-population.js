// A population of straight lines that do one thing to several elements side by side, each answering what Node answers:
// two to sixteen stores of an expression a step further on in each copy, every width of element, read in place, turned
// round, from one element or a local of the copy's own, the copies in order, out of it, two lines through one another,
// with a copy that does another thing, a store or a local set again between them. The packer reads the copies back into
// one pass over a counter of lanes (src/optimize/vectorize/abreast.js), so what may go wrong is what two copies share:
// the bytes one stores and another reads (one array handed in twice, two views of one buffer, a step apart), a local
// that holds another value further on, a value read past the line.
import test from 'tst'
import { population, sampled } from './_population.js'
import { mkRng } from './_fuzz.js'

const CONFIGS = [2, true, 'size', 'speed']

// Each array a program names: its declaration, what fills an element (`v` a word below 1000, `r` any), its length
const ARRAYS = {
  A: ['new Float64Array(48)', 'v * 0.25 - 100', 48], B: ['new Float64Array(48)', 'v % 7 === 0 ? -0 : 50 - v * 0.125', 48],
  F: ['new Float32Array(48)', 'v * 0.5 - 200', 48], G: ['new Float32Array(48)', 'v % 9 === 0 ? 0 : v * 0.0625', 48],
  K: ['new Int32Array(48)', 'r', 48], L: ['new Uint32Array(48)', 'r >>> 1', 48], H: ['new Uint16Array(48)', 'r', 48], S: ['new Int16Array(48)', 'r >> 3', 48], Q: ['new Uint8Array(48)', 'r >> 5', 48], P: ['new Uint8Array(48)', 'v', 48],
  V: ['new Float64Array(buf, 0, 40)', 'i * 1.5 - 9', 40], W: ['new Float64Array(buf, 24, 40)', '30 - i * 0.75', 40], I: ['new Int32Array(buf, 64, 90)', 'r', 90],
  R: ['Array.from({ length: 48 }, (_, i) => i * 0.5)', 'v * 0.75 - 300', 48], N: ['Array.from({ length: 48 }, (_, i) => i)', 'v % 5 === 0 ? -0 : 20 - v', 48],
}
const FIELD = { x: 's', y: '1 - s', z: 's * 0.5', w: '7', vx: '0.5 * s', vy: '-0', vz: '3', vw: 's - 4' }
const head = (text) => {
  const names = Object.keys(ARRAYS).filter(n => new RegExp(`\\b${n}\\b`).test(text)), record = /\bo\./.test(text), fields = Object.keys(FIELD)
  return `${names.some(n => 'VWI'.includes(n)) ? 'const buf = new ArrayBuffer(512)\n' : ''}${names.map(n => `const ${n} = ${ARRAYS[n][0]}`).join('\n')}${record ? `\nconst o = { ${fields.map((f, i) => `${f}: ${i}`).join(', ')} }` : ''}
const init = (s) => { let r = s * 7919 + 17; for (let i = 0; i < 90; i++) { r = (Math.imul(r, 1103515245) + 12345) | 0; const v = (r >>> 8) % 1000; ${names.map(n => `if (i < ${ARRAYS[n][2]}) ${n}[i] = ${ARRAYS[n][1]}`).join('; ')} } ${record ? fields.map(f => `o.${f} = ${FIELD[f]}`).join('; ') : ''} }
const add = (t, v) => (t * 31 + (v === v ? v * 8 : 5)) % 1000003
const sum = () => { let t = 0; for (let i = 0; i < 90; i++) { ${names.map(n => `if (i < ${ARRAYS[n][2]}) t = add(t, ${n}[i])`).join('; ')} } ${record ? fields.map(f => `t = add(t, o.${f})`).join('; ') + '; ' : ''}return t }`
}

// Arrays by what their elements are read as; a line of `T` reads its own kind most, of the others now and then
// (`shared`: two views of one buffer among them, whose elements may be anyone's)
const kinds = (shared) => { const reals = shared ? ['A', 'V', 'W', 'R'] : ['A', 'B', 'R', 'N'], singles = ['F', 'G']; return { reals, singles, all: [reals, reals, reals, singles, singles, shared ? ['K', 'I'] : ['K', 'L'], ['H', 'S'], ['Q', 'P']] } }
const FIELDS = [['x', 'y', 'z', 'w'], ['vx', 'vy', 'vz', 'vw']]

/** An expression of a line over `own` arrays, `(k) => text` for copy k. `locals` collects the copies' own ahead of it. */
const expr = (g, own, whole, w, depth, locals) => {
  const sub = () => expr(g, own, whole, w, depth - 1, locals)
  const leaf = () => g.pick([
    ...Array(6).fill(() => { const x = g.pick(own), b = g.pick([0, 0, 4, 8, 1, 3, 12]), i = g.pick(['', '', 'p + ']); return (k) => `${x}[${i}${b + k}]` }),
    () => { const x = g.pick(own), b = g.pick([0, 4, 8]), turn = g.pick([(k) => w - 1 - k, (k) => k ^ 1, (k) => k * 2, (k) => k >> 1, (k) => (k + 1) % w]); return (k) => `${x}[${b + turn(k)}]` },
    () => { const x = g.pick(own), b = g.pick([0, 5, 9]); return () => `${x}[${b}]` },
    () => { const c = Array.from({ length: 16 }, () => g.pick(whole ? [0, 1, 3, -7, 255, 65535] : [0, 1, 0.5, -0.25, 1.75, 100, -3])); return (k) => c[k] < 0 ? `(${c[k]})` : `${c[k]}` },
    () => { const c = g.pick(whole ? ['5', '1', '13', 'n'] : ['0.5', 'm', 'm', '1', '0', '(-0)']); return () => c },
    () => { const id = locals.length, x = g.pick(own), b = g.pick([0, 0, 4, 8]), of = sub0(g, x, b, whole); locals.push(of); return (k) => `l${id}_${k}` },
    () => { const f = g.pick(FIELDS); return whole ? () => 'n' : (k) => `o.${f[k & 3]}` },
  ])()
  if (depth <= 0) return leaf()
  if (whole) return g.pick([
    () => { const a = sub(), b = sub(), op = g.pick(['+', '-', '&', '|', '^', '*']); return (k) => `(${a(k)} ${op} ${b(k)})` },
    () => { const a = sub(), n = g.pick([1, 3, 8]), op = g.pick(['<<', '>>', '>>>']); return (k) => `(${a(k)} ${op} ${n})` },
    () => { const a = sub(), b = sub(), op = g.pick(['<', '>', '===']); return (k) => `(${a(k)} ${op} ${b(k)} ? ${a(k)} : ${b(k)})` },
    leaf,
  ])()
  return g.pick([
    ...Array(4).fill(() => { const a = sub(), b = sub(), op = g.pick(['+', '-', '*', '*', '+', '/']); return (k) => `(${a(k)} ${op} ${b(k)})` }),
    () => { const a = sub(), f = g.pick(['Math.abs', 'Math.sqrt', 'Math.floor', 'Math.trunc', '-', 'Math.ceil', 'Math.fround']); return (k) => `${f}(${a(k)})` },
    () => { const a = sub(), b = sub(), op = g.pick(['<', '>=', '===']); return (k) => `(${a(k)} ${op} ${b(k)} ? ${a(k)} : ${b(k)})` },
    () => { const a = sub(), b = sub(), f = g.pick(['Math.min', 'Math.max']); return (k) => `${f}(${a(k)}, ${b(k)})` },
    leaf,
  ])()
}
const sub0 = (g, x, b, whole) => { const c = g.pick(whole ? ['', ' + 1', ' & 1023'] : ['', '', ' * m', ' + 0.5']); return (k) => `${x}[${b + k}]${c}` }

const line = (g, tag, { reals, singles, all }) => {
  const kind = g.pick(all), whole = kind !== reals && kind !== singles, w = g.pick(kind === reals ? [2, 2, 3, 4, 4, 8] : whole && kind.includes('Q') ? [4, 8, 16] : [2, 4, 4, 8]), locals = []
  const field = kind === reals && g.chance(0.2) ? g.pick(FIELDS) : null, own = g.chance(0.8) ? kind : [...kind, ...g.pick(all)]
  const t = g.pick(kind), b = g.pick([0, 0, 4, 8, 1, 2]), at = g.pick(['', '', 'p + ']), e = expr(g, own, whole, field ? Math.min(w, 4) : w, g.pick([0, 1, 1, 2, 2]), locals)
  const n = field ? Math.min(w, 4) : w, odd = g.chance(0.15) ? g.pick([0, 1, n - 1]) : -1, other = expr(g, own, whole, n, 1, locals), op = g.pick(['=', '=', '=', '=', '+='])
  const to = (k) => field ? `o.${field[k]}` : `${t}[${at}${b + k}]`
  const stores = Array.from({ length: n }, (_, k) => `${to(k)} ${op} ${(k === odd ? other : e)(k)}`)
  const heads = locals.flatMap((of, id) => Array.from({ length: 16 }, (_, k) => k).filter(k => stores.some(s => new RegExp(`\\bl${id}_${k}\\b`).test(s))).map(k => [`l${id}_${k}`, of(k)]))
  const name = (s) => s.replace(/\bl(\d+)_(\d+)\b/g, `l${tag}$1_$2`)
  return { heads: heads.map(([v, x]) => [name(v), name(x)]), stores: stores.map(name) }
}
const shuffled = (g, a) => { const o = [...a]; for (let i = o.length - 1; i > 0; i--) { const j = g.pick(Array.from({ length: i + 1 }, (_, k) => k)); [o[i], o[j]] = [o[j], o[i]] } return o }
const program = (seed) => {
  const g = mkRng(seed), of = kinds(g.chance(0.2)), REALS = of.reals, one = line(g, 'a', of), two = g.chance(0.4) ? line(g, 'b', of) : { heads: [], stores: [] }
  let body = g.pick([() => [...one.stores, ...two.stores], () => [...one.stores, ...two.stores], () => shuffled(g, one.stores).concat(two.stores), () => Array.from({ length: Math.max(one.stores.length, two.stores.length) }, (_, k) => [one.stores[k], two.stores[k]]).flat().filter(Boolean)])()
  const heads = [...one.heads, ...two.heads], names = heads.map(h => h[0]), some = names.length ? g.pick(names) : null
  const between = g.pick(['', '', '', `${g.pick(REALS)}[${g.pick([0, 1, 5])}] = m`, `if (m > 0.5) ${g.pick(REALS)}[2] = 3`, `t += ${g.pick(REALS)}[${g.pick([0, 1, 4])}]`, some ? `${some} = ${g.pick(['1', some + ' + 1'])}` : '', some ? `if (n & 1) ${some} = 2` : '', some ? `t += ${some}` : '',
    // (arms within arms, a path through them that sets nothing: what the local held stands)
    `if (n & 1) t = 2; else if (m > 0) t = 3`, some ? `if (n & 1) ${some} = 2; else if (m > 0) ${some} = 3` : '', some ? `if (n & 1) { if (m > 0) { ${some} = 2; t += 1 } } else { t -= 1; if (n > 2) ${some} = m }` : ''])
  if (between) body.splice(g.pick([0, 1, 2, body.length - 1, body.length]), 0, between)
  const lets = names.map((v, i) => `${v} = ${heads[i][1]}`), tail = some && g.chance(0.3) ? `t += ${some}` : ''
  const text = [lets.length ? `let ${lets.join(', ')}` : '', ...body, tail].filter(Boolean).join('; ')
  const run = g.pick([() => text, () => text, () => `for (let j = 0; j < 3; j++) { ${text}; t = t * 0.5 + j }`, () => `for (let q = 0; q < 3; q++) { const p = q * ${g.pick([2, 4, 8])}; ${text} }`])()
  // (the same line over arrays handed in, one of them twice)
  const handed = g.chance(0.3), swap = handed ? (s) => s.replace(/\bA\[/g, 'aa[').replace(/\b[BV]\[/g, 'bb[') : (s) => s
  const calls = handed ? `f0(${g.pick(of.reals.includes('V') ? ['A, V', 'V, W', 'W, V'] : ['A, B', 'A, A', 'B, A'])}, p, n, m) + f0(${g.pick(of.reals.includes('V') ? ['W, W', 'V, V', 'V, A'] : ['A, B', 'B, B'])}, p, n, m)` : 'f0(p, n, m)'
  const own = `const f0 = (${handed ? 'aa, bb, ' : ''}p, n, m) => { let t = 0; ${swap(run)}; return t === t ? t : -1 }\nexport let f = (s, p, n, m) => { init(s); return ${calls} * 1.25 + sum() }`
  return { name: `straight lines ${seed}`, args: ARGS, src: `${head(own)}\n${own}` }
}
const ARGS = [[1, 0, 1, 0.5], [2, 1, 2, -0.25], [3, 4, 3, 3], [4, 8, 40000, 0], [5, 3, 7, -0], [6, 2, 0, 1e9], [7, 5, 255, NaN]]
const LINES = Array.from({ length: 300 }, (_, i) => program(i + 1))

test(sampled('straight lines population: 300 lines of stores side by side, 4 configurations'), () => population('straight lines', LINES, { configs: CONFIGS, own: ['init', 'sum', 'add', 'f0', 'A', 'B', 'F', 'G', 'K', 'L', 'H', 'S', 'Q', 'P', 'V', 'W', 'I', 'R', 'N', 'o', 'buf'], chunk: 5 }))
