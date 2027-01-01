// A call that writes literals where the function computes from them is weighed by what they
// leave of its body (src/compile/plan/site-body.js, inline.js `foldedAt`): a site left with no
// more operators than it is spared takes that body in place of the call, however many sites
// there are and whatever size the caller is. A site whose literals answer little keeps the call.
// Every value is a differential against the host running the same source; which sites call is
// read from the WAT.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { jz, oracle, run, wat, funcWat } from './util.js'
import { levels } from './_matrix.js'

const A = [0, 1, -1, 2.5, -7.25, 2 ** 31, -(2 ** 31), 2 ** 32 - 1, 2 ** 32 + 3, 1e10 + 0.5, NaN, Infinity, -0]
const GRID = A.flatMap(a => A.map(b => [a, b]))
const agrees = (src) => {
  const f = oracle(src).f, want = GRID.map(([a, b]) => f(a, b))
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const got = run(src, { optimize }).f, at = GRID.findIndex(([a, b], i) => !Object.is(got(a, b), want[i]))
    is(at < 0 ? '' : `f(${GRID[at]}) = ${got(...GRID[at])}, not ${want[at]}`, '', `${optimize}: ${src.slice(0, 70)}`)
  }
}
/** The calls of `name` (its copies by kind among them) that `fn` keeps. */
const calls = (src, name, fn = 'f', optimize = 'speed') => {
  const text = wat(src, { optimize })
  return [...text.matchAll(/\(func \$(\S+)/g)].filter(m => m[1].startsWith(fn)).reduce((n, m) => n + [...funcWat(text, m[1]).matchAll(/\(call \$(\S+)/g)].filter(c => c[1].startsWith(name)).length, 0)
}
const COUNTS = [1, 5, 7, 8, 11, 13, 16, 17, 19, 22, 23, 24, 25, 29, 31, 0, 32, 40]
// a straight line of calls of `h`, one for each count, and one count only the run knows
const line = (def, site, end = 'x | 0') => `${def}; export const f = (a, b) => { let x = a, y = b, z = 0
${COUNTS.map((k, i) => site(k, i)).join('\n')}
return ${end} }; export const vary = (a, k) => h(a, k)`
const mix = (k, i) => i & 1 ? `y = h(x ^ y, ${k}) + x | 0` : `x = h(x + y | 0, ${k}) ^ y`

test('folded calls: a rotate of a count written at the site, in each spelling', () => {
  for (const def of [
    'const h = (x, n) => { const m = n & 31, w = 0 - n & 31; return (-1 >>> m & x) << m | (-1 << w & x) >>> w }',
    'function h(x, n) { var g = 0; return (-1 >>> (g = 31 & n) & x) << g | ((g = x) & -1 << (x = 0 - n & 31)) >>> x }',
    'const h = (x, n) => { n &= 31; if (n === 0) return x | 0; const r = 32 - n; return (x << n) | ((x >>> r) & ((1 << n) - 1)) }',
    'const h = (x, n) => (n & 31) === 0 ? x | 0 : (x << (n & 31)) | (x >>> (32 - (n & 31)))',
    'const h = (x, n) => { let hi = 0, lo = 0; if (n > 31) { n -= 32 } if (n > 0) { hi = x << n; lo = x >>> 32 - n } else hi = x; return hi | lo }',
  ]) {
    const src = line(def, mix)
    agrees(src)
    is(calls(src, 'h'), 0, `no call: ${def.slice(0, 60)}`)
  }
})

test('folded calls: two words and a second result through the module', () => {
  const src = line(`let hi = 0; const pair = (l, h, n) => { let m = n & 63, k = 64 - m, x = 0, y = 0, p = 0, q = 0
  if (m >= 32) y = l << m - 32; else { x = l << m; y = m === 0 ? h : h << m | l >>> 32 - m }
  if (k >= 32) p = k === 64 ? 0 : h >>> k - 32; else { q = h >>> k; p = l >>> k | h << 32 - k }
  hi = y | q; return x | p }; const h = (x, n) => pair(x, 1, n)`, (k, i) => i & 1 ? `y = pair(y, x, ${k}); x = hi` : `x = pair(x ^ 77, y, ${k + 31}); y ^= hi`)
  agrees(src)
  is(calls(src, 'pair'), 0)
})

test('folded calls: a second result read in the expression that calls', () => {
  // the call writes what its neighbours read, so its statements run where it stood
  const pair = `let hi = 0; const pair = (l, h, n) => { let g = 0, k = 0; if (n &= 63) { if (n >= 32) { g = l << (n = n - 32); k = n ? h << n | l >>> 32 - n : h; l = n ? h >>> 32 - n : 0 } else { g = l << n; k = h << n | l >>> 32 - n; l = h >>> 32 - n } } else { g = l; k = h; l = 0 } hi = k; return g | l }`
  for (const [site, end = 'x + y + hi'] of [
    [k => `x = (hi ^ pair(x, y, ${k})) + hi | 0; y = hi + (x ^ y) | 0;`],
    [k => `y = pair(pair(x, hi, ${k}) ^ hi, y + hi | 0, ${63 - k}) - hi | 0; x ^= hi;`],
    [k => `x = hi + (hi = pair(y, x ^ hi, ${k}) + hi | 0) ^ hi; if ((hi & 1) === (pair(x, y, ${k + 9}) & 1) || hi > x) y = hi - x | 0;`],
    [k => `m[hi & 7] = (m[x & 7] ^ pair(m[y & 7], hi, ${k})) + m[hi & 7]; x = x > hi ? pair(x, y, ${k}) + hi | 0 : y - hi | 0; y = m[hi & 7];`],
    [k => `for (let i = pair(hi & 3, 0, 1) & 3; i < (pair(hi, i, ${k}) & 3); i++) x = x + hi | 0;`, 'x * 2 + y + hi'],
  ]) {
    const src = line(`const m = new Int32Array(8); ${pair}; const h = (x, n) => pair(x, 1, n)`, site, end)
    agrees(src)
    is(calls(src, 'pair'), 0, site(5))
  }
})

test('folded calls: a choice, a field and a scale written at the site', () => {
  for (const [def, site, name = 'h'] of [
    // one arm of several
    ['const h = (x, n) => { const op = n % 4; return op === 0 ? x + 1 : op === 1 ? x - n : op === 2 ? x * 3 : x / 2 }', mix],
    // a field of a word
    ['const bits = (x, at, n) => (x >>> at) & ((1 << n) - 1); const h = (x, n) => bits(x, n, 3) + (x >>> 1)', (k) => `x = x + bits(y, ${k & 15}, ${(k & 7) + 1}) | 0; y = bits(x, ${k & 7}, 32) ^ y`, 'bits'],
    // a power of ten, a sign and a fraction
    ['const h = (x, n) => { let s = 1; if (n < 0) { s = -1; n = 0 - n } const t = n > 16 ? 0.5 : n > 8 ? 2.5 : 10; return s * t * x + (s < 0 ? -0 : 0) }', (k, i) => `z += h(${i & 1 ? 'x' : 'y'}, ${k - 12}) - h(z, -${k}); x = z * 0.25`],
  ]) {
    const src = line(def, site, 'x + y + z')
    agrees(src)
    is(calls(src, name), 0, def.slice(0, 60))
  }
})

test('folded calls: wherever the call is written', () => {
  const H = 'const h = (x, n) => { const m = n & 31, w = 0 - n & 31; return (-1 >>> m & x) << m | (-1 << w & x) >>> w }'
  for (const body of [
    // in another's arguments, a test, an arm, both sides of an operator
    'let x = h(h(h(a, 3) + b, 9) ^ h(b, 4), 5); if (h(x, 1) > h(b, 2)) x = h(x, 6); return x + (h(a, 7) && h(b, 8)) + (a > b ? h(a, 10) : h(b, 11))',
    // a loop's test, its body and its step
    'let s = 0; for (let i = 1; h(i, 1) < 40; i = i + h(1, 1)) s = s + h(a ^ i, 5) | 0; while (h(s, 2) > 9) s = h(s, 3) >>> 5; return s + h(s, 12) + h(b, 13)',
    // in a closure, called and kept
    'const g = [a, b, 7].map(v => h(v, 5) ^ h(b, 6)); const k = (v) => h(v, 9) + h(a, 1); return g[0] + g[1] * 2 + k(3) + k(g[2]) + h(a, 14) + h(b, 15)',
    // an argument that steps what the next one reads; each runs once, in order
    'let i = 0; const q = []; const t = (v) => { q.push(v); return v + i }; let r = h(i++, 5) + h((i += 2, i), 6) + h(t(a), 7) * h(t(b), 8) + h(i, 9); return r + i + q[0] * 3 + q[1] + h(a, 16) + h(a, 17)',
    // a store the literal's value goes to, and one read back
    'const m = new Int32Array(8); m[h(1, 1)] = h(a, 5); m[3] += h(b, 6); m[4] = m[2] ^ h(m[3], 7); return m[2] + m[3] * 2 + m[4] + h(a, 18) + h(b, 19) + h(a, 20)',
  ]) {
    const src = `${H}; export const f = (a, b) => { ${body} }; export const vary = (a, k) => h(a, k)`
    agrees(src)
    is(calls(src, 'h'), 0, body.slice(0, 60))
  }
})

test('folded calls: in an imported module\'s own statements, a default and a closure', () => {
  // (a site no splice reached, a module's own statement, calls the function by its name again)
  const lib = `export const rot = (a, k) => { const n = k & 31, lo = a << n, hi = a >>> (32 - n & 31), mask = n === 0 ? 0 : -1; return lo | hi & mask }
    const s = 123456789; export const z = rot(s, 7); export let y = 0; for (let i = 0; i < 3; i++) y = y + rot(s + i, 13) | 0
    export const w = (v = rot(s, 3)) => v`
  const own = `const q = rot(z, 5); export const f = (a) => [z, y, q, w(), w(4), rot(a, 9), [1, 2, 3].map(x => rot(x, 11)).join('-'), a > 2 ? rot(a, 1) : rot(a, 2)].join()`
  const host = oracle(lib.replaceAll('export ', '') + '\n' + own).f
  for (const optimize of new Set([...levels(0, 2, 'size'), 'speed'])) {
    const got = jz(`import { rot, z, y, w } from './lib.js'\n${own}`, { optimize, modules: { './lib.js': lib } }).exports.f
    for (const a of [1, 5, -7]) is(got(a), host(a), `f(${a}) at ${optimize}`)
  }
})

test('folded calls: an argument left out, a zero of each sign, a function kept for its value', () => {
  // the default is what the body tests
  agrees(line('const h = (x, n, k) => { if (k === undefined) k = 3; const m = n * k & 31; return (-1 >>> m & x) << m | x >>> (32 - m & 31) }', (k, i) => i & 1 ? `y = h(x, ${k}) ^ y` : `x = h(y, ${k}, 5) + x | 0`))
  agrees(line('const h = (x, n) => { const s = 1 / n < 0 ? 3 : 5, t = n * 0 === 0 ? 7 : 9; return (x * s + (x > 9 ? t : s)) * (1 / n > 9 ? 2 : 1) }', (k, i) => `x = h(y, ${i & 1 ? '-0' : '0'}) - h(x, ${k}); y = x * 0.001`, 'x + y'))
  agrees(`export const h = (x, n) => { const m = n & 31, w = 0 - n & 31; return (-1 >>> m & x) << m | (-1 << w & x) >>> w }
    const pick = [h, (x, n) => x + n]; export const f = (a, b) => { let x = a; ${COUNTS.map(k => `x = h(x + b, ${k});`).join(' ')} return x + pick[b > 1 ? 1 : 0](a, 3) }`)
})

test('folded calls: a body whose names meet at a test the literals left open', () => {
  agrees(line('const h = (x, n) => { let s = n & 15, t = 0; if (x > 3) { s = s + 1; t = 2 } else if (x < -3) t = s; else s = 9; const u = s * 2; return (x << s) + t * u + (t > 0 ? (s = 4) : s) + s }', mix))
  agrees(line('let g = 0; const h = (x, n) => { let s = n & 7, t = s << 2; g = g + t | 0; if (x > g && (t = s + 1) > 3 || (s = 2) > n) g = g ^ s; return g + t * s + (x | 0) }', mix, 'x + y + g'))
})

test('folded calls: one body below the speed tier', () => {
  const src = line('const h = (x, n) => { const m = n & 31, w = 0 - n & 31; return (-1 >>> m & x) << m | (-1 << w & x) >>> w }', mix)
  is(calls(src, 'h', 'f', 'size'), COUNTS.length, 'the size tier calls it')
})

test('folded calls: a site whose literals answer little keeps the call', () => {
  const src = line(`const h = (x, n) => { let r = x | 0; ${[3, 5, 7, 11, 13, 17].map(k => `r = Math.imul(r ^ r >>> ${k}, ${k * 40503}); r = (r ^ n) + (r << ${k}) | 0;`).join(' ')} return r }`, mix)
  agrees(src)
  ok(calls(src, 'h') > 0, 'the call stays')
})
