// An integer element read past the array's end is `undefined`, so the local that keeps one is a
// number or a box; read by conversions and by sums that are converted, it is its word and whether
// it is missing (src/optimize/missing-words.js). Every value is a differential against the host
// running the same source, over indices inside, at the ends of and past the array; the registers
// are read from the WAT.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { oracle, run, wat, funcWat } from './util.js'
import { levels } from './_matrix.js'

// eight elements, the ends of each kind among them
const DATA = { Int32Array: [-2147483648, 2147483647, -1, 0, 5, 1 << 30, -77, 12345], Uint32Array: [4294967295, 2147483648, 2147483647, 0, 1, 3000000000, 77, 65536], Uint8Array: [255, 0, 1, 128, 7, 200, 99, 254], Int16Array: [-32768, 32767, -1, 0, 1, 300, -300, 9] }
const heap = (type = 'Int32Array') => `const o = new ${type}(${JSON.stringify(DATA[type])}), m = new Int32Array(16);`
const AT = [-1, 0, 1, 3, 5, 7, 8, 9, 100, -2147483648, 2147483647]
const GRID = AT.flatMap(a => AT.map(b => [a, b]))
/** `body`, a function of two indices, answers as the host's at every level. */
const agrees = (src, note = src) => {
  const f = oracle(src).f, want = GRID.map(([a, b]) => f(a, b))
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const got = run(src, { optimize }).f, at = GRID.findIndex(([a, b], i) => !Object.is(got(a, b), want[i]))
    is(at < 0 ? '' : `f(${GRID[at]}) = ${got(...GRID[at])}, not ${want[at]}`, '', `${optimize}: ${note.slice(0, 90)}`)
  }
}
const fn = (body, type) => `${heap(type)} export const f = (i, j) => { i = i | 0; j = j | 0; ${body} }`
/** The floating-point sums `f` makes, whatever its wrapper was spliced into. */
const floats = (src, optimize = 'speed') => (funcWat(wat(src, { optimize }), 'f').match(/f64\.(add|mul)\b/g) ?? []).length

test('missing words: elements kept in names, added and converted', () => {
  for (const [body, type] of [
    ['let a = o[i], b = o[j], c = o[i + 1 | 0]; a = a + b | 0; c = c ^ a; b = b + c | 0; return (a ^ b) + (c >>> 3)'],
    ['const a = o[i], b = o[j]; return (a + b | 0) + (a - b | 0) * 3 + (a >>> 7) + (b << 2) + (a - 5 | 0)'],
    ['const a = o[i], b = o[j]; const c = a, d = c; return (c + d + b | 0) ^ (d - 1 - b | 0)'],
    ['const a = o[i], b = o[j]; return (a + b | 0) + (a + 4000000000 | 0) + (-a | 0) + (b * 3 | 0)', 'Uint32Array'],
    ['const a = o[i], b = o[j]; return (a + b | 0) + (a * b | 0) + (a << 24) - (b * 255 - a | 0)', 'Uint8Array'],
    ['const a = o[i], b = o[j]; return Math.imul(a, b) + (a * b + 1 | 0) + (a - -b | 0)', 'Int16Array'],
  ]) agrees(fn(body, type))
})

test('missing words: a checked read in the sum itself', () => {
  for (const type of Object.keys(DATA)) for (const body of [
    'return (i + o[j] | 0) + (o[i] - o[j] | 0) * 3 + (o[i + 1 | 0] - 7 + o[j - 1 | 0] | 0)',
    'let s = 9; s = s + o[i] | 0; s = o[j] + s | 0; m[1] = s + o[i]; m[2] = m[1] - o[j]; return s + m[1] + m[2]',
  ]) agrees(fn(body, type))
})

test('missing words: a round over state read where nothing bounds it', () => {
  const round = `let a = o[i], b = o[i + 1 | 0], c = o[j], d = o[j + 1 | 0]; const x = a, y = b, z = c, w = d
    for (let n = 6; n > 0; n = n - 2 | 0) { a = a + b | 0; d ^= a; d = d << 16 | d >>> 16; c = c + d | 0; b ^= c; b = b << 12 | b >>> 20 }
    m[i & 15] = a + x; m[j & 15] = b + y | 0; return (c + z | 0) ^ (d + w | 0) - m[i & 15] ^ m[j & 15]`
  agrees(fn(round))
  agrees(fn(round, 'Uint32Array'))
  is(floats(fn(round)), 0, 'the state is words')
  is(floats(fn(round), 'size'), 0, 'at the size tier')
})

test('missing words: a loop that runs off the end and back', () => {
  for (const type of ['Int32Array', 'Uint8Array', 'Uint32Array']) for (const body of [
    'let s = 0, last = 0; for (let k = -2; k < 11; k++) { const a = o[k]; s = s + a | 0; last = a; s ^= last + k } return s + (last | 0)',
    'let p = 0, s = 1; for (let k = 0; k < 24; k++) { const a = o[(k * 7 + i & 15) - 2]; s = (s + a | 0) + (p - a | 0) | 0; p = a } return s',
    'let a = 3, s = 0; for (let k = 0; k < 20; k++) { s = a + s | 0; a = k & 3 ? o[k ^ j & 3] : k } return s',
  ]) agrees(fn(body, type))
})

test('missing words: chosen by a test', () => {
  for (const body of [
    'const a = i > 3 ? o[i] : o[j], b = j > 3 ? 7 : o[i]; return (a + b | 0) + (a | 0)',
    'let a = o[i]; if (j > 2) a = o[j]; else if (j < 0) a = 12; return (a + 1 | 0) ^ a',
    'let a = 0, b; if (i > 0) { a = o[i]; b = a } else b = o[j]; return (a + 3 | 0) * 2 + (b + a | 0)',
    'const a = o[i], b = o[j]; return ((i & 1 ? a : b) + (j & 1 ? b + 1 : a - 1) | 0) + (a | 0)',
  ]) { agrees(fn(body)); agrees(fn(body, 'Uint32Array')) }
})

test('missing words: written again inside the sum that reads it', () => {
  for (const body of [
    'let a = o[i]; const s = a + (a = o[j]) + a | 0; return s + (a | 0)',
    'let a = o[i], b = o[j], t = 0; const s = (t = a, a = b, b = t, a) + b * 2 + (a = o[i + j | 0]) | 0; return s + (a + b | 0)',
    'let a = o[i], b = 1; b = b + a + (a = o[b]) | 0; b = a - (a = o[b & 7], a) + b | 0; return b ^ a',
    'let a = o[i]; a = o[a]; a = o[a & 7] ; return (a + (a = 4) | 0) + a',
  ]) agrees(fn(body))
})

test('missing words: compared, tested, and read as what it is', () => {
  for (const type of ['Int32Array', 'Uint32Array']) for (const body of [
    'const a = o[i], b = o[j]; return (a > b ? 1 : 0) + (a < b ? 2 : 0) + (a >= b ? 4 : 0) + (a <= b ? 8 : 0) + (a === b ? 16 : 0) + (a !== b ? 32 : 0) + (a + b | 0)',
    'const a = o[i], b = o[j]; return (a ? 1 : 0) + (b ? 0 : 2) + (!a && b ? 4 : 0) + (a > 0 ? 8 : 0) + (b != 5 ? 16 : 0) + (a - b | 0)',
    'const a = o[i], b = o[j]; return (a + b | 0) + (a === undefined ? 100 : 0) + (typeof b === "number" ? 0 : 7)',
    'const a = o[i], b = o[j]; const s = a + b | 0; return s > 3 ? a : s < -3 ? b : a + b',
    'const a = o[i], b = o[j], q = [a, b, a + b | 0]; return q[0] === undefined ? q[2] : q[0] + (q[1] ?? 9)',
    'const a = o[i], b = o[j]; return String(a) + (a + b | 0) + `${b}`',
    // (two words come to 2^32 or to -2^32, whose word is 0 and which is true)
    'const a = o[i], b = o[j], c = a + b; return (c ? 1 : 0) + (!c ? 2 : 0) + (c | 0) + (a - b | 0)',
    'let a = o[i]; if (j > 3) a = 4294967296; return (a ? 1 : 0) + (a ^ 5) + (a + 1 | 0)',
  ]) agrees(fn(body, type))
})

// One read among many takes the number: a fraction, a comparison with one, a rounding, a store of a float.
test('missing words: a number read once is made again there', () => {
  const round = (last) => `let a = o[i], b = o[j], c = o[i + 1 | 0], d = o[j + 1 | 0], x = 0; for (let k = 0; k < 9; k++) {
    a = a + b | 0; d ^= a; d = d << 16 | d >>> 16; c = c + d | 0; b ^= c; b = b << 12 | b >>> 20; a = a + b | 0; d = d ^ a; d = d << 8 | d >>> 24; c = c + d | 0; b = b ^ c; b = b << 7 | b >>> 25
    ${last} } return x + (a ^ b ^ c ^ d)`
  for (const [last, most] of [['x = x + a * 0.5', 3], ['if (b < 2.5) x++', 1], ['x = Math.max(x, d)', 1], ['x += a / 3', 2], ['h[k] = c * 0.25', 1]]) {
    const src = `const h = new Float64Array(9); ${fn(round(last))}`
    agrees(src, last)
    ok(floats(src) <= most, `${last}: the rest of the round is words`)
  }
  // (read before the round's writes, each miss is still one)
  for (const last of ['x = x + (a * 0.5)', 'x = a > 0.5 ? x + 1 : x - 1', 'x = -a + x']) agrees(fn(`const a = o[i], b = o[j]; let x = 0; ${last}; return x + (a + b | 0) + (a - b | 0) + (a ^ b) + (a << 3) + (a >>> 3) + (a + 1 | 0) + (a + 2 | 0) + (a + 3 | 0) + (a & 15)`), last)
})

// The word of -0 is 0: a name that may hold one (a difference from zero, a product by a negative) stays the number a read of it tells.
test('missing words: a minus zero keeps its sign where the number is read', () => {
  const words = '(a | 0) + (a >>> 1) + (a ^ 3) + (a + 1 | 0) + (a + 2 | 0) + (a + 3 | 0) + (a & 15) + (a << 2) + (a >> 3) + (a ^ 77) + (a + 9 | 0) + (a & 255)'
  for (const made of ['-(j & 255)', '(j & 255) * -3', '-(j & 255) - 0', '(j & 7) * (i & 7) * -1', '-o[j & 1]', '3 * -(j & 255)', '(j & 255) * 3', '(j & 255) - 5'])
    for (const into of ['let a = o[i]; if (i < 1) a = MADE', 'let a = i > 1 ? o[i] : MADE', 'let a = 0; for (let k = 0; k < 3; k++) a = k === i ? MADE : o[k + i]'])
      agrees(fn(`${into.replace('MADE', made)}; return [${words}, 1 / a].join()`), `${into}: ${made}`)
})

// One read may tell a missing one from NaN, or hand it on: it reads `undefined` where the element was, null where null was, NaN where a sum was.
test('missing words: a value handed out once is what it was', () => {
  const words = '(a + b | 0) + (a - b | 0) + (a ^ b) + (a << 3) + (a >>> 3) + (a + 1 | 0) + (a + 2 | 0) + (a + 3 | 0) + (a & 15) + (b & 7) + (b - 3 | 0) + (b << 1) + (b >> 2) + (b | 4)'
  for (const last of ['a', '[a].concat(b).join()', 'a === undefined ? 1 : b !== undefined ? 2 : 3', 'typeof a', '`${a} ${b}`', 'a == null', 'a ?? b', 'keep(a) + "" + keep(b)', 'String(b)', '(t.push(a, b), t.length = 2, t.join())', 'JSON.stringify([a, b])', 'a + ""'])
    for (const kept of ['a = o[i], b = o[j]', 'a = i > 3 ? o[i] : 7, b = o[j] + 1', 'c = o[j], a = c, b = o[i] - c', 'a = j & 1 ? o[i] : o[j] * 2, b = i > 2 ? undefined : 3', 'a = i > 3 ? null : 5, b = o[j]', 'a = i > 3 ? null : o[i], b = i > 2 ? NaN : 3'])
      agrees(`const t = [0]; let calls = 0; const keep = (v) => { calls++; for (let k = 0; k < 3; k++) calls += k; return calls > 1e9 ? 0 : v }; ${fn(`const ${kept}; let s = ${words}; s = s * 3 | 0; return [s, ${last}].join(':')`)}`, `${last} of ${kept}`)
})

test('missing words: a parameter given words and written elements', () => {
  // (three sites, a body past the inliner: the parameter crosses a call)
  const mix = Array.from({ length: 12 }, (_, k) => `g = g + ${k * 77} | 0; s = s + (g ^ s >>> ${k + 1}) | 0; if ((s & 7) === ${k & 7}) g = o[s & 15]; m[g & 15] = g + s;`).join('\n')
  const src = `${heap()} let depth = 0
  const h = (g, n) => { let s = g ^ n; ${mix} if ((n & 3) === 1 && depth < 3) { depth = depth + 1 | 0; s = s + h(g + s | 0, n + 1 | 0) | 0; depth = depth - 1 | 0 } return s + (g | 0) | 0 }
  export const f = (i, j) => { i = i | 0; j = j | 0; m.fill(0); return h(i, j) + h(j, 5) * 3 + h(i + j | 0, i) + h(-3, 7) }`
  agrees(src)
})

test('missing words: beside a call of two results, and in calls the module makes as it starts', () => {
  // (the second result is a write with no value of its own in the tree; a body past the inliner)
  const big = Array.from({ length: 14 }, (_, k) => `z = Math.imul(z ^ i + ${k * 77}, 31) + (z >>> ${k + 1}) | 0; if ((z & 15) === ${k}) z = z + o[z & 7] | 0;`).join(' ')
  const words = '(a + b | 0) + (a - b | 0) + (a ^ b) + (a << 3) + (a >>> 3) + (a + 1 | 0) + (a + 2 | 0) + (b ^ 5) + (b << 2) + (b + 7 | 0) + (b >> 1) + (b + 9 | 0)'
  agrees(`const pair = (i) => { let z = 5; ${big} return [z, z * 0.5 + i] }; ${fn(`const [c, d] = pair(i), [e, g] = pair(j); const a = o[i], b = o[j]; const s = ${words}; return [s, a, b, c, d, e, g].join()`)}`, 'two results')
  const rounds = `for (let k = 0; k < 6; k++) { ${Array.from({ length: 5 }, (_, k) => `g = g + ${k * 77} | 0; s = s + (g ^ s >>> ${k + 1}) | 0; if ((s & 7) === ${k & 7}) g = o[s & 15];`).join(' ')} }`
  agrees(`${heap()} const log = []; const h = (g, n) => { let s = n; ${rounds} log.push(s); if (g < 5) s = s + 1 | 0; return s + (g | 0) | 0 }; h(5, 1); h(log.length, 2); h(7, log[0] & 3); h(9, 4)
  export const f = (i, j) => { i = i | 0; j = j | 0; let s = 0; for (const v of log) s = s * 31 + v | 0; log.length = 4; return s + ':' + h(i, j) }`, 'calls as the module starts')
})

/** What holds the module's variable `name` in `src`: a number or a word. */
const holds = (src, name) => wat(src, { optimize: 'speed' }).match(new RegExp(`\\(global \\$${name}\\s+\\(mut (\\w+)\\)`))?.[1]
// (past the inliner, so that the variable crosses a call)
const PAD = 'let z = 0; for (let q = 0; q < 5; q++) { z = z * 3 + q | 0; z ^= z >>> 5 }'

// A parameter takes the element on the way to another name, or a conversion keeps its operand in it: it holds what was written.
test('missing words: an element a parameter takes on its way elsewhere is written there', () => {
  for (const body of [
    'if (a) ; else b = (a = o[b & 15]) + 0; return a',
    'let c = a = o[b & 15]; m[2] = 0 + c; return [a, m[2]].join()',
    'b = (a = o[a & 15]); m[3] = a * 5; const r = m[3]; return [(a = 0) | 0, r].join()',
    'b = (a = o[b & 15]) - 1; m[1] = a + 1; return [b | 0, a, m[1]].join()',
    'const c = b > 3 ? (a = o[b]) : 7; return [c + 1 | 0, a].join()',
  ]) agrees(`${heap()} const h = (a, b) => { ${PAD}; m[9] = z; ${body} }\nexport const f = (i, j) => { i = i | 0; j = j | 0; return [h(0, i), h(i, j), h(undefined, j), h(j, 3), h(2.5, i)].join(';') }`, body)
})

test('missing words: a second result handed back in a variable of the module', () => {
  const get = `const get = (p) => { ${PAD} hi = o[p + 1 | 0]; return o[p] ^ z ^ z }`
  const table = [
    // read by conversions alone, through copies: the word, 0 for a missing one
    [`let hi = 0; ${get}; const f0 = (i, j) => { const l = get(i), h = hi, k = get(j); return (l ^ h) + (k ^ hi) + (h >>> 3) }`, 'i32'],
    // in a sum, which shows whether it is there: the number
    [`let hi = 0; ${get}; const f0 = (i, j) => { const l = get(i), h = hi, k = get(j); return (h + hi + (l >>> 0 > k >>> 0 ? 1 : 0) | 0) ^ (l + h * 3 | 0) }`, 'f64'],
    [`let hi = 0; ${get}; const add = (a, b, c, d) => { ${PAD} const l = a + b | 0; hi = (c + d | 0) + (l >>> 0 < a >>> 0 ? 1 : 0) | 0; return l ^ z ^ z }
      const f0 = (i, j) => { const l = get(i), h = hi, k = get(j), r = add(l, k, h, hi); return r ^ (hi + 7 | 0) }`, 'f64'],
    // written again before the sum that read it ends, by a call and in place
    [`let hi = 0; ${get}; const f0 = (i, j) => { get(i); const s = hi + get(j) | 0; return s ^ (hi + 1 | 0) }`, 'f64'],
    [`let hi = 0; ${get}; const f0 = (i, j) => { get(i); const s = hi + (hi = o[j], 2) + hi | 0; return s ^ (3 + (get(i), hi) + hi | 0) }`, 'f64'],
    // unassigned till the first write, and tested
    [`let hi; ${get}; const f0 = (i, j) => { const s = hi + 1 | 0; const l = i > 3 ? get(i) : 0, t = hi ? 2 : 4; get(j); return s + l + t + (hi + i | 0) }`, 'f64'],
    [`let hi = 5; ${get}; const f0 = (i, j) => { let s = 0; for (let k = i; k < 10 && k > -3; k++) { s = s + get(k) | 0; s = s ^ hi + (k | 0); if (!hi) s = s + 100 | 0 } hi = i; hi = hi + j | 0; return s + (hi + 1 | 0) }`, 'f64'],
    // read as what it is, by name or by copy
    [`let hi = 0; ${get}; const f0 = (i, j) => { const l = get(i), h = hi; return h === undefined ? l : (h + l | 0) + (hi + j | 0) }`, 'f64'],
    [`let hi = 0; ${get}; const f0 = (i, j) => { get(i); const h = hi; get(j); return (h ?? 7) + (hi + 1 | 0) }`, 'f64'],
    [`let hi = 0; ${get}; const f0 = (i, j) => { get(i); const s = typeof hi; get(j); return (s === 'number' ? 3 : 5) + (hi + 1 | 0) }`, 'f64'],
    [`let hi = 0; ${get}; const f0 = (i, j) => { get(i); return hi * 0.5 + (hi + j | 0) }`, 'f64'],
    // null adds as 0
    [`let hi = null; ${get}; const f0 = (i, j) => { const s = hi + 3 | 0; get(i); const t = hi + 1 | 0; if (j > 5) hi = null; return s + t + (hi + j | 0) }`, 'f64'],
    // a fraction among what it is given
    [`let hi = 0; ${get}; const f0 = (i, j) => { get(i); const s = hi + j | 0; hi = i * 0.5; return s + (hi + 1.5 | 0) }`, 'f64'],
  ]
  for (const [body, want] of table) {
    const src = `${heap()} ${body}; export const f = (i, j) => f0(i | 0, j | 0)`
    agrees(src, body.replace(PAD, ''))
    is(holds(src, 'hi'), want, body.replace(PAD, '').slice(0, 160))
  }
})

test('missing words: given to a parameter and handed back by a function', () => {
  // each a function `h` past the inliner and its caller, whether every sum of the program is of words, the elements' type
  for (const [body, words, type] of [
    // a parameter given an element, written or not, passed on, through a recursion
    [`const h = (v, w) => { ${PAD} return (v + w | 0) ^ z ^ (v - 3 | 0) }; const f0 = (i, j) => h(o[i], o[j]) ^ h(o[j], i) << 2 ^ h(5, o[i + j | 0])`, true],
    [`const h = (v, n) => { ${PAD} if (n > 0) v = o[v + n & 15]; z = z ^ v + n; return n > 0 ? h(v, n - 1 | 0) + z | 0 : (v ? 3 : 4) + z | 0 }; const f0 = (i, j) => { const a = o[i]; return h(a, 3) ^ (a + j | 0) ^ h(o[j], 2) }`, true],
    [`const g = (v) => { ${PAD} return v + 1 ^ z }; const h = (v, w) => { ${PAD} return g(v) + g(w) + (v + w | 0) ^ z }; const f0 = (i, j) => h(o[i], o[j]) ^ g(o[i])`, true, 'Uint32Array'],
    // a result is a number: by its last expression, by a return in a branch, handed on by another
    [`const h = (p) => { ${PAD} m[z & 7] = p; return o[p] }; const f0 = (i, j) => { const a = h(i), b = h(j); return (a + b | 0) ^ (h(i + j | 0) + a + 1 | 0) ^ (a ? 1 : 2) }`],
    [`const h = (p) => { ${PAD} m[z & 7] = p; if (p > 6) return o[p]; if (p < 0) { let a = o[p + 3 | 0]; a = a + 7 | 0; return a } const b = o[p - 1 | 0]; return b }; const f0 = (i, j) => (h(i) + h(j) | 0) ^ (h(i + 1 | 0) - j | 0)`],
    [`const g = (p) => { ${PAD} m[z & 7] = p; return o[p] }; const h = (p, q) => { ${PAD} m[z & 3] = q; return q > 4 ? g(p) : g(q) }; const f0 = (i, j) => { let s = 0; for (let k = 0; k < 4; k++) { const a = h(i + k | 0, j); s = s + a ^ k } return s }`, false, 'Int16Array'],
    // one read as what it is keeps its number, and a Boolean and null add as theirs
    [`const h = (v, w) => { ${PAD} return v === undefined ? w | 0 : (v + w | 0) ^ z }; const f0 = (i, j) => h(o[i], o[j]) + h(o[j], i)`],
    [`const h = (p) => { ${PAD} m[z & 7] = p; return o[p] }; const f0 = (i, j) => { const a = h(i), b = h(j); return (a + b | 0) + (a ?? 9) }`],
    [`const h = (v, w) => { ${PAD} return (v + w | 0) ^ z }; const f0 = (i, j) => h(i > 3 ? null : o[i], o[j]) + h(o[j], i)`],
    [`const h = (p) => { ${PAD} m[z & 7] = p; return p > 5 ? p > 7 : o[p] }; const f0 = (i, j) => (h(i) + h(j) | 0) + (h(j) + 1 | 0)`],
    [`const h = (v, w = o[3]) => { ${PAD} return (v + w | 0) ^ z }; const f0 = (i, j) => h(o[i]) + h(o[j], o[i]) + h(undefined, 3)`],
  ]) {
    const src = `${heap(type)} ${body}; export const f = (i, j) => f0(i | 0, j | 0)`, name = body.replaceAll(PAD, '')
    agrees(src, name)
    if (words) is(wat(src, { optimize: 'speed' }).match(/f64\.(add|mul)\b/g)?.length ?? 0, 0, `sums of numbers: ${name.slice(0, 140)}`)
  }
})
