// A population of loops whose passes do nothing but where what they read says so, each answering what Node answers: a
// search, a scan that walks from the elements it finds, marks them or others ahead of it and behind, leaves the loop,
// goes on to the next pass, keeps the best so far. The lanes ask a strip of passes at once and the loop as written
// runs from the first that acts (src/optimize/vectorize/idle.js), so what an act changes is what the passes after it
// find. Elements of every width against constants, the pass's own values and a Number of the caller's: whole, a
// fraction, past the element's range, NaN. Rows end inside a strip, before one, and past the array.
import test from 'tst'
import { population, sampled } from './_population.js'
import { mkRng } from './_fuzz.js'

const CONFIGS = [0, 2, 'size', 'speed']

const HEAD = `const q = new Uint8Array(96), sb = new Int8Array(96), h = new Uint16Array(96), sh = new Int16Array(96), k = new Int32Array(96), wd = new Uint32Array(96), w = new Float32Array(96), a = new Float64Array(96), out = new Int32Array(96)
const init = (s) => { let r = s * 7919 + 17; const d = [97, 40, 13, 5, 2, 1][s % 6]; for (let i = 0; i < 96; i++) { r = (Math.imul(r, 1103515245) + 12345) | 0; const on = (r >>> 8) % d === 0 ? 1 : 0; q[i] = on * 7; sb[i] = on * -3; h[i] = on * 40000; sh[i] = on * -300 + 1; k[i] = on * (i + 1) * 100000; wd[i] = on * 4294967295; w[i] = on * 2.5; a[i] = on * ((r >>> 4) % 1000) * 0.25; out[i] = 0 } }
const sum = () => { let t = 0; for (let i = 0; i < 96; i++) t = (t * 31 + q[i] * 3 + sb[i] * 5 + h[i] + sh[i] * 7 + k[i] % 1013 + wd[i] % 1019 + w[i] * 8 + a[i] * 4 + out[i]) % 1000003; return t }
const walk = (i, n) => { let t = 0; for (let j = i; j < n && j < i + 5; j++) t = (t * 31 + q[j] + j) | 0; return t }`

const ELEMENTS = ['q', 'sb', 'h', 'sh', 'k', 'wd', 'w', 'a']
const leaf = (g, i = 'i') => {
  const x = g.pick(ELEMENTS), at = g.pick([i, i, i, `${i} + 1`, `${i} - 1`, `${i} + 40`])
  return g.pick([
    () => `${x}[${at}] === ${g.pick(['m', '7', '-3', '40000', '2.5', '1', '4294967295', '0.5'])}`,
    () => `${x}[${at}] ${g.pick(['<', '<=', '>', '>=', '!=='])} ${g.pick(['m', 'm', '3', '-1', '39999.5', '0'])}`,
    () => `m ${g.pick(['<', '>=', '!==', '==='])} ${x}[${at}]`,
    () => `${x}[${at}] > 0`,
    () => `q[${at}]`,
    () => `q[${at}] + sb[${at}] === 4`,
    () => `(k[${at}] & 32) !== 0`,
    () => `Math.abs(a[${at}] - m) < 0.5`,
    () => `v > m`,
  ])()
}
const cond = (g) => g.pick([
  () => leaf(g), () => leaf(g), () => leaf(g),
  () => `${leaf(g)} && ${leaf(g)}`,
  () => `${leaf(g)} && ${g.pick(['i > 5', 'i !== 33', '(i & 3) !== 1'])}`,
  () => `${leaf(g)} && walk(i, n) % 3 !== 1`,
  () => `${leaf(g)} || ${leaf(g)}`,
  () => `!(${leaf(g)} || ${leaf(g)})`,
  () => `${leaf(g)} && (${leaf(g)} || i > 50)`,
])()
const act = (g) => g.pick([
  () => 't = (t * 33 + walk(i, n)) | 0',
  () => `t = (t * 33 + walk(i, n)) | 0; ${g.pick(ELEMENTS)}[${g.pick(['i', '(i + 1) % 96', '(i + 3) % 96', '(i + 20) % 96', '(i + 95) % 96'])}] = ${g.pick(['0', '7', 'i', 'm'])}`,
  () => `for (let j = i; j < n; j += ${g.pick(['i + 1', '7', '1'])}) { ${g.pick(ELEMENTS)}[j] = ${g.pick(['1', '7', 'j', '0'])} }`,
  () => 'break', () => 'return i * 2 + t', () => `t += i; break`,
  () => `out[c] = i; c++; t = (t + walk(i, n)) | 0`,
  () => `if (${leaf(g)}) { t = (t + walk(i, n)) | 0; ${g.pick(['', 'q[(i + 2) % 96] = 0', 'break'])} } ${g.pick(['', 'else break', 'else { c += 2; t ^= walk(i, n) }'])}`,
  () => `if (v > best) { best = v; at = i; t ^= walk(i, n) }`,
  () => `best = v; at = i; t = (t + walk(at, n)) | 0`,
  () => `t += 1`,
])()
const program = (seed) => {
  const g = mkRng(seed), down = g.chance(0.2), v = g.pick(['q[i]', 'a[i]', 'k[i] * 0.5', 'w[i] + h[i]', 'sh[i]'])
  const one = () => g.pick([() => `if (${cond(g)}) { ${act(g)} }`, () => `if (${cond(g)}) { ${act(g)} }`, () => `if (!(${cond(g)})) continue; ${act(g)}`, () => `if (${cond(g)}) ${g.pick(['break', 'return t - i', 'continue'])}`, () => `if (${leaf(g)}) { ${act(g)} } else if (${leaf(g)}) { ${act(g)} }`])()
  const parts = Array.from({ length: g.pick([1, 1, 1, 2]) }, one)
  const beside = g.pick(['', '', '', 'last = v; ', 'last = i; ', 'p += 3; ']), way = g.pick(['', '', '', 'if (i > 70) break; '])
  const reads = g.pick(['', '', 'if (q[p % 96] === 7) t += 2; '])
  const pass = `const v = ${v}; ${beside}${way}${parts.join('; ')}${g.pick(['', '', '; ' + reads])}`
  const search = !down && g.chance(0.2)
  const loop = search ? `while (i < n && ${g.pick([leaf(g), `!(${leaf(g)})`])}) i++; last = i` : down ? `for (let i = n - 1; i >= 0; i--) { ${pass} }` : `for (let i = ${g.pick(['0', '0', '1', 's'])}; i < n; i++) { ${pass} }`
  return { name: `idle passes ${seed}`, args: ARGS, src: `${HEAD}\nconst f0 = (n, s, m) => { let t = 0, c = 0, best = -1, at = 0, last = 0, p = 0${search ? ', i = 0; const v = m' : ''}; ${loop}; return t * 1.5 + c * 7 + best * 3 + at * 11 + last * 13 + p }\nexport let f = (n, s, m) => { init(s); return f0(n, s, m) * 1.25 + sum() }` }
}
const ARGS = [[0, 0, 0], [1, 1, 7], [15, 0, 7], [16, 2, 1], [17, 3, -3], [33, 1, 2.5], [64, 0, 256], [95, 2, NaN], [96, 0, -300], [96, 1, 40000], [96, 3, 0], [96, 4, 6.5], [96, 5, 255], [90, 2, 4294967295], [96, 0, 0.5], [101, 1, -1], [80, 1, 100000]]
const P = Array.from({ length: 180 }, (_, i) => program(i + 1))

test(sampled('idle passes population: 180 loops that act where what they read says so, 4 configurations'), () => population('idle passes', P, { configs: CONFIGS, own: ['init', 'sum', 'walk', 'f0', 'q', 'sb', 'h', 'sh', 'k', 'wd', 'w', 'a', 'out'], chunk: 1 }))
