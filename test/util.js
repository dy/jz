// Test utilities. Thin pass-throughs to jz / compile — no preset gating.
// Internal representation is analysis-driven; tests assert behaviour and IR
// shape, not preset names. Boundary variants belong on `opts.host`.
import './_env.js'
import './_facts-guard.js'
import publicJz, { instantiate } from '../index.js'
import { linkedMemory } from '../interop.js'
import { compileInProcess as compileNative, compileInternal } from '../src/compiler.js'
import { foldOptions } from '../src/options.js'
import jzify from '../jzify/index.js'
import { is } from 'tst/assert.js'
import parseWat from 'watr/parse'
import printWat from 'watr/print'
import watrCompile from 'watr/compile'
import { onKernel, relaxes } from './_matrix.js'

/** The compiler as the tests drive it: the public options beside the internal
 *  flags (numeric levels, pass toggles, `strict`, `inspect`, `host: 'native'` …,
 *  src/options.js foldOptions), through the selected compile target. The public
 *  entry, which refuses those, is index.js's `compile`. */
export const compile = (code, opts = {}) => compileInternal(code, opts, jzify)

/** `jz()` over that compiler: compile with the internal flags, instantiate with the
 *  same options (imports, memory, WASI stdio), and the `inspect` flag's analysis on
 *  the result. A template literal is the public tag's. */
export function jz(code, ...args) {
  if (Array.isArray(code)) return publicJz(code, ...args)
  const opts = foldOptions(args[0])
  const out = compile(code, opts)
  const inspected = out && typeof out === 'object' && 'wasm' in out
  const result = start(inspected ? out.wasm : out, opts)
  if (inspected) result.inspect = out.inspect
  return result
}
jz.memory = publicJz.memory

const start = (wasm, opts) => {
  const run = { imports: opts.imports, wasi: opts.wasi }
  const linked = linkedMemory(opts, wasm)
  if (linked) run.memory = linked
  return instantiate(wasm, run)
}

// What instantiation takes beside the bytes, a callback, what the bytes carry beyond
// the module the text prints (a name section, a source map), what a compile returns
// beside them: a source compiled with any of these goes through wat() and jz(). So
// does the init snapshot, whose bytes may keep its probe's type section
// (src/snapshot.js bakeBinary).
const NOT_ONCE = ['imports', 'memory', 'wasi', 'warnings', 'names', 'sourceMap', 'inspect', 'profile']

/** `wat()` and `jz()` of one source from one compile: `{ src, wat, exports, memory,
 *  instance, module, fresh }`. The text is compiled the first time it or an instance
 *  is asked for; the instance is made from watr's encoding of the text the first
 *  time `exports`, `memory`, `instance` or `module` is read; `fresh()` makes another
 *  from the same bytes, as a jz() per input would. That encoding is the bytes compile() returns for the source
 *  (test/wat-bytes.js). The hosted compiler encodes its own bytes: on its leg they are
 *  the one compile of the instances, and the text a compile of its own. */
export function jzWat(code, opts = {}) {
  const kept = NOT_ONCE.find(k => opts[k] != null) ?? (opts.optimize?.snapshotInit ? 'snapshotInit' : null)
  if (kept) throw new Error(`jzWat: '${kept}' takes wat() and jz()`)
  let text, bytes, first
  const read = () => text ??= compile(code, { ...opts, wat: true })
  const fresh = () => start(bytes ||= onKernel() ? compile(code, opts) : watrCompile(read()), foldOptions(opts))
  const one = () => first ||= fresh()
  return {
    src: code, fresh,
    get wat() { return read() },
    get exports() { return one().exports },
    get memory() { return one().memory },
    get instance() { return one().instance },
    get module() { return one().module },
  }
}

/** The in-process compiler past any test compile target, for tests that read analysis state. */
export const compileInProcess = (code, opts = {}) => compileNative(code, opts, jzify)

/** Evaluate a JS expression via jz → WASM. */
export async function evaluate(code) {
  return jz(`export let main = () => ${code}`).exports.main()
}

/** Compile, instantiate, and wrap exports. */
export const run = (code, opts = {}) => jz(code, opts).exports

/** Compile-only — returns wasm bytes or WAT text. */
export const compileSrc = (code, opts = {}) => compile(code, opts)

/** Distance between two f64s in ULPs, via the standard monotonic bit-ordinal mapping
 *  (Bruce Dawson's "Comparing Floating Point Numbers"): map each f64's bit pattern to
 *  a same-signed 64-bit ordinal so ordinal order matches value order, then diff. NaN
 *  pairs (both NaN) are 0 apart; a NaN vs a non-NaN is Infinity apart. */
export function ulpDiff(a, b) {
  if (Object.is(a, b)) return 0
  if (Number.isNaN(a) || Number.isNaN(b)) return Infinity
  const buf = new ArrayBuffer(8)
  const f64v = new Float64Array(buf), u64v = new BigUint64Array(buf)
  const ord = (x) => { f64v[0] = x; const u = u64v[0]; return u < 0x8000000000000000n ? u + 0x8000000000000000n : 0xFFFFFFFFFFFFFFFFn - u }
  const oa = ord(a), ob = ord(b)
  return Number(oa > ob ? oa - ob : ob - oa)
}

/** Decimals beside the halves between doubles, every digit written: the half
 *  (2M + 1)·2^(E-1) between M·2^E and the next double, and one unit below and above it in
 *  its last digit, as integers past 2^53 up to the half above the largest double (Infinity's),
 *  as fractions below one, and among the subnormals down to 2^-1075 (between 0 and the least).
 *  A half's decimal ends in 5: a binary fraction terminates in decimal. The halves of 2^50 to
 *  2^54 have 19 significant digits or fewer; the rest are longer. */
export function halfDecimals() {
  const plain = (m, e) => {
    if (e >= 0) return (m << BigInt(e)).toString()
    const t = (m * 5n ** BigInt(-e)).toString().padStart(1 - e, '0')
    return t.slice(0, e) + '.' + t.slice(e)
  }
  const unit = (s, d) => {
    const f = s.includes('.') ? s.length - s.indexOf('.') - 1 : 0
    const t = (BigInt(s.replace('.', '')) + d).toString().padStart(f + 1, '0')
    return f ? t.slice(0, -f) + '.' + t.slice(-f) : t
  }
  const out = [], add = (M, E) => { const h = plain(2n * M + 1n, E - 1); out.push(unit(h, -1n), h, unit(h, 1n)) }
  for (const p of [50, 51, 52, 53, 54, 64, 80, 200, 1000, 1023, 0, -1, -20, -100, -1022])
    for (const M of [1n << 52n, (1n << 52n) + 1n, (1n << 52n) + 0x5a5a5a5a5a5an, (1n << 53n) - 1n]) add(M, p - 52)
  for (const M of [0n, 1n, 0x5a5a5a5a5n, (1n << 52n) - 1n]) add(M, -1074)
  return out
}

/** The significant digits of a decimal literal's text. */
export const sigDigits = (s) => s.replace(/^[-+]/, '').replace(/e.*$/i, '').replace('.', '').replace(/^0+/, '').length

/** How many doubles apart a and b stand (0: the same double; Infinity for a NaN). */
export const ulpsApart = (a, b) => {
  if (Number.isNaN(a) || Number.isNaN(b)) return Infinity
  const f = new Float64Array(1), u = new BigInt64Array(f.buffer)
  const ord = (x) => { f[0] = x; return u[0] < 0n ? -(u[0] & 0x7fffffffffffffffn) : u[0] }
  const d = ord(a) - ord(b)
  return Number(d < 0n ? -d : d)
}

/** A plain decimal in exponent form, d.ddd…e±n. */
export const expForm = (s) => {
  const [i, f = ''] = s.split('.'), all = i + f, d = all.replace(/^0+/, '')
  return d[0] + '.' + (d.slice(1) || '0') + 'e' + (i.length - 1 - (all.length - d.length))
}

/** Compile to WAT text. */
export const wat = (code, opts = {}) => compile(code, { ...opts, wat: true })

/** The same module evaluated by the host: every `export` binding of `src`, as
 *  Node computes it. The differential oracle — "valid jz = valid JS". */
export function oracle(src) {
  const pairs = [...src.matchAll(/\bexport\s+(?:async\s+)?(?:let|const|var|function\s*\*?|class)\s+([\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*)/gu)].map(m => [m[1], m[1]])
  for (const m of src.matchAll(/\bexport\s*\{([^}]*)\}/g))
    for (const part of m[1].split(',')) { const as = part.trim().split(/\s+as\s+/); if (as[0]) pairs.push([as[as.length - 1], as[0]]) }
  const body = src.replace(/\bexport\s*\{[^}]*\}\s*;?/g, '').replace(/\bexport\s+default\s+/g, '').replace(/\bexport\s+(?=(?:async\s+)?(?:let|const|var|function|class)\b)/g, '')
  return new Function(`"use strict";\n${body}\nreturn { ${pairs.map(([k, v]) => k === v ? k : k + ': ' + v).join(', ')} }`)()
}

/** Assert that jz and the host answer the same of `body`, a function's body, as sloppy code: a script that prints what
 *  the function answers. (A source with an export is a module, and a module is strict.) */
export const agreeScript = (body, opts = {}, label = body) => {
  const src = `console.log(String((function () { ${body}\n})()))`
  const said = (run) => {
    const out = [], log = console.log
    console.log = (...a) => { out.push(a.join(' ')) }
    try { run(out) } finally { console.log = log }
    return out.join('\n').trimEnd()
  }
  const want = said(() => new Function(src)())
  is(said(out => jz(src, { ...opts, wasi: { write: (fd, text) => { out.push(text) } } })), want, label)
  return want
}

// The last program `instanceOf` compiled: one asked over many arguments at a level is compiled once there.
let asked = null
/** A new instance of a program, its exports: `run`, but for the compile the same source at the same level just had.
 *  (Under any option but the level it is `run`: what else a compile or an instance takes is told by no text.) */
const instanceOf = (code, opts = {}) => {
  if (Object.keys(opts).some(k => k !== 'optimize')) return run(code, opts)
  const level = JSON.stringify(opts.optimize), folded = foldOptions(opts)
  if (asked?.code !== code || asked.level !== level) asked = { code, level, wasm: compile(code, folded) }
  return start(asked.wasm, folded).exports
}

/** Assert that jz and the host agree on `exports[name](...args)`; returns the value. Each call has an instance of its
 *  own, the calls of one source at one level one compile. `src` may be a jzWat() result. */
export const agree = (src, name, args = [], opts, label) => {
  const built = typeof src === 'string' ? null : src, code = built ? built.src : src
  const want = oracle(code)[name](...args), got = (built ? built.fresh().exports : instanceOf(code, opts))[name](...args)
  is(got, want, label || `${name}(${args.map(String).join(', ')}): ${code.replace(/\s+/g, ' ').trim().slice(0, 72)}`)
  return got
}

/** Each program of `rows`, `[label, src, ...args]`, answers `f(...args)` as the host at every level of `at`, asked twice
 *  over one instance: what the first call stores the second reads. */
export const alike = (rows, at) => {
  for (const [label, src, ...args] of rows) for (const optimize of at) {
    const got = run(src, { optimize }), want = oracle(src)
    for (const nth of ['first', 'second']) is(got.f(...args), want.f(...args), `${label}, the ${nth} call at ${JSON.stringify(optimize)}`)
  }
}

/** Whether `got`, an answer a float sum carries, is the host's `want` at `optimize`: its bits, or at a level whose
 *  floats are relaxed within what README's "Float results at `'speed'`" gives a sum, n·2^-52 of its terms' total
 *  magnitude for n terms. `total`: n times that magnitude, at most. */
export const sums = (got, want, optimize, total = 2048 * Math.abs(want)) =>
  Object.is(got, want) || typeof got === 'number' && relaxes(optimize) && Math.abs(got - want) <= total * 2 ** -52
/** Assert it. */
export const isSum = (got, want, optimize, label, total) => is(sums(got, want, optimize, total) ? want : got, want, label)

/** One module for several single-function programs — each an arrow source, or a
 *  whole `export let f = <arrow>` program with nothing else in it — returning their
 *  compiled functions in order. One compile where each would have been one. */
export const batch = (srcs, opts) => {
  const fns = run(srcs.map((s, i) => `export let c${i} = ${s.replace(/^\s*export\s+let\s+f\s*=\s*/, '')}`).join('\n'), opts)
  return srcs.map((_, i) => fns[`c${i}`])
}

/** A table of programs as one compile. Each row is [label, src, want, ...args]:
 *  `src` is an arrow, batched with the other arrow rows, or a whole program
 *  beginning with `export`, compiled alone (its export `f` is called).
 *  Asserts `f(...args)` equals `want` under `label`. */
export const cases = (rows, opts) => {
  const arrow = (src) => !/^\s*export\b/.test(src)
  const shared = batch(rows.filter(([, src]) => arrow(src)).map(([, src]) => src), opts)
  let k = 0
  for (const [label, src, want, ...args] of rows) {
    const f = arrow(src) ? shared[k++] : run(src, opts).f
    is(f(...args), want, label)
  }
}

const isArr = Array.isArray
const op = (n, name) => isArr(n) && n[0] === name
// (the speed tier reads a float literal from an immutable global, optimize `poolFloats`: the
// global's initializer is the literal)
let pooled = new Map()
const konst = (n, type, ...vals) => {
  if (op(n, 'global.get') && pooled.has(n[1])) n = pooled.get(n[1])
  return op(n, type + '.const') && vals.some(v => String(n[1]) === String(v))
}
const MAGIC = n => konst(n, 'f64', 6755399441055744)            // 1.5·2^52
const BIAS = n => konst(n, 'i64', '0x4338000000000000', '4841369599423283200')
const NEAR = n => konst(n, 'f64', 2 ** 51, 2 ** 31)
const INF = n => konst(n, 'f64', 'inf', 'Infinity', '+inf')
const local = n => isArr(n) && (n[0] === 'local.get' || n[0] === 'local.tee') ? n[1] : null
const sameLocal = (a, b) => local(a) != null && local(a) === local(b)
// (the word of a number is the word of its truncation)
const word = x => ['word', op(x, 'f64.trunc') ? x[1] : x]
// What a sum of 1.5·2^52 adds it to: `r + 1.5·2^52`, or `1.5·2^52 - r'(-x)` with r' the
// rounding r mirrors under negation (optimize/to-int32.js `rounded`), as r of x. Else null.
const MIRROR = { 'f64.trunc': 'f64.trunc', 'f64.nearest': 'f64.nearest', 'f64.floor': 'f64.ceil', 'f64.ceil': 'f64.floor' }
const summand = n => op(n, 'f64.add') && MAGIC(n[2]) ? n[1]
  : op(n, 'f64.sub') && MAGIC(n[1]) && isArr(n[2]) && MIRROR[n[2][0]] && op(n[2][1], 'f64.neg') ? [MIRROR[n[2][0]], n[2][1][1]] : null
const foldWord = n => {
  if (!isArr(n)) return n
  n = n.map(foldWord)
  // the add: the truncation plus 1.5·2^52 read as bits, its low word or its 64 bits less the bias
  const bits = op(n, 'i32.wrap_i64') ? n[1] : op(n, 'i64.sub') && BIAS(n[2]) ? n[1] : null
  if (op(bits, 'i64.reinterpret_f64') && summand(bits[1])) return word(summand(bits[1]))
  // the saturating truncations (the low word of a word is the word)
  if (op(n, 'i32.trunc_sat_f64_s') || op(n, 'i64.trunc_sat_f64_s')) return word(n[1])
  if (op(n, 'i32.wrap_i64') && op(n[1], 'word')) return n[1]
  // ToInt32 exact: the word, Infinity taken to zero
  if (op(n, 'select') && n.length === 4 && op(n[1], 'word') && konst(n[2], 'i32', 0) &&
      op(n[3], 'f64.ne') && INF(n[3][2]) && sameLocal(n[1][1], n[3][1])) return word(n[1][1])
  // the magnitude guard: one form within the range, the other past it
  if (op(n, 'if') && op(n[1], 'result') && op(n[2], 'f64.lt') && op(n[2][1], 'f64.abs') && NEAR(n[2][2]) &&
      op(n[3], 'then') && op(n[3][1], 'word') && op(n[4], 'else') && op(n[4][1], 'word') &&
      sameLocal(n[2][1][1], n[3][1][1]) && sameLocal(n[2][1][1], n[4][1][1])) return word(n[2][1][1])
  // the add tested by its own exponent (52 within the range), its bits the word, the other form past it
  const sum = op(n, 'if') && op(n[1], 'result') && op(n[2], 'i64.eq') && op(n[2][1], 'i64.shr_u') && konst(n[2][1][2], 'i64', 52) &&
    konst(n[2][2], 'i64', 1075, '0x433') && op(n[2][1][1], 'local.tee') && op(n[2][1][1][2], 'i64.reinterpret_f64') ? n[2][1][1][2][1] : null
  if (summand(sum) && op(n[3], 'then') && op(n[4], 'else') && op(n[4][1], 'word')) {
    const r = summand(sum), x = op(r, 'f64.trunc') ? r[1] : r
    const bits = n[2][1][1][1], held = op(n[3][1], 'i32.wrap_i64') ? n[3][1][1] : op(n[3][1], 'i64.sub') && BIAS(n[3][1][2]) ? n[3][1][1] : null
    if (op(held, 'local.get') && held[1] === bits && sameLocal(x, n[4][1][1])) return word(x)
  }
  return n
}
/** A module's text with each number many functions share read where it stands: a
 *  constant the size-minded levels keep in a global of the module's (`$__fcN`) is
 *  written back at its reads, so a pin sees one spelling at every level. */
export const unpooled = wat => {
  const pool = new Map([...wat.matchAll(/\(global \$(__fc\d+) \w+\s*(\(\w+\.const [^)]*\))\s*\)/g)].map(m => [m[1], m[2]]))
  return wat.replace(/\(global\.get \$(__fc\d+)\)/g, (all, n) => pool.get(n) ?? all)
}

/** The WAT with every integer word taken from a number folded to `(word x)`,
 *  whatever lowering the tier chose (optimize/int-narrow.js `words`,
 *  optimize/to-int32.js): the saturating truncations, the add of 1.5·2^52 read
 *  as bits (or its negation's rounding subtracted), ToInt32's exact form and the
 *  magnitude or exponent test around either. A pin
 *  then counts crossings from the number to its word, not the instructions of
 *  one lowering. Takes WAT text or its parsed tree and answers in kind. */
export const foldWords = wat => {
  const tree = typeof wat === 'string' ? parseWat(wat) : wat
  pooled = new Map()
  if (op(tree, 'module')) for (const g of tree)
    if (op(g, 'global') && typeof g[2] === 'string' && isArr(g[3]) && /\.const$/.test(g[3][0])) pooled.set(g[1], g[3])
  const out = foldWord(tree)
  return typeof wat === 'string' ? printWat(out) : out
}

// Where `$name` begins in a WAT module, or its ABI entry `$name$exp` (a function used only
// by an export can keep its body there); -1 when the module defines neither.
const funcAt = (text, name) => {
  const escaped = name.replace(/[$]/g, '\\$')
  const m = new RegExp(`\\(func \\$${escaped}(?=[\\s)])`).exec(text) ||
    new RegExp(`\\(func \\$${escaped}\\$exp(?=[\\s)])`).exec(text)
  return m ? m.index : -1
}

/** Whether the module defines any of `names` (or its `$exp` entry). */
export const hasFunc = (text, ...names) => names.some(name => funcAt(text, name) >= 0)

/** One function's text out of a WAT module: the first of `names` the module defines, by
 *  paren matching, its own body and no more (a slice to the next `(func`, or to the end,
 *  reads the functions after it as its body). A module that defines none of them throws,
 *  so a pin cannot pass on a function that is not there; a pin that also holds where the
 *  function is gone (inlined, never emitted) asks hasFunc first. */
export function funcWat(text, ...names) {
  for (const name of names) {
    const at = funcAt(text, name)
    if (at < 0) continue
    let depth = 0
    for (let i = at; i < text.length; i++) {
      if (text[i] === '(') depth++
      else if (text[i] === ')' && --depth === 0) return text.slice(at, i + 1)
    }
    return text.slice(at)
  }
  throw new Error(`funcWat: the module defines no ${names.map(n => '$' + n).join(' or ')}`)
}

/** The lane truncations of a WAT text whose value no word test asks after. A saturating or
 *  relaxed `i32x4.*trunc*` is the exact integer conversion only of a lane strictly inside
 *  ±2³¹ (a NaN's is 0 or the lowest word). The vectorizer asks one of two ways, and converts
 *  the others lane by lane: the values ahead of the truncation, `if (all_true(abs(x) < bound))`
 *  with the truncation its `then`, or the words after it,
 *  `if (any_true(word is one of the ends))` over the local that holds them, set anew in the
 *  arm (vectorize/superword.js guarded). Any other occurrence saturates a value the scalar
 *  program wraps. */
export function unguardedSaturations(text) {
  const tree = parseWat(text)
  const SAT = /^i32x4\.(?:relaxed_trunc|trunc_sat)_f(64x2|32x4)_[su]/
  const has = (n, test) => Array.isArray(n) && (test(n) || n.some(c => has(c, test)))
  const wordTest = (cond) => has(cond, n => n[0] === 'i32x4.all_true' && has(n, m => /^f(64x2|32x4)\.lt$/.test(m[0]) && has(m, a => /^f(64x2|32x4)\.abs$/.test(a[0]))))
  // the words an `any_true` asks after: signed `word + 1 < lowest + 2`, unsigned `word == -1`
  const isSet = (n) => (n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3
  const asked = (cond) => {
    const words = []
    const ends = (n) => {
      if (!Array.isArray(n)) return
      if (n[0] === 'i32x4.lt_s' && n[1]?.[0] === 'i32x4.add') words.push(n[1][1])
      else if (n[0] === 'i32x4.eq') words.push(n[1])
      else n.forEach(ends)
    }
    if (has(cond, n => n[0] === 'v128.any_true')) ends(cond)
    return words
  }
  // an `if` that sets again, in its arm, the words it asks after
  const tested = new Set(), collect = (n) => {
    if (!Array.isArray(n)) return
    if (n[0] === 'if') for (const w of asked(n[1])) {
      const name = isSet(w) || w[0] === 'local.get' ? w[1] : null
      if (name && has(n[2], m => isSet(m) && m[1] === name)) tested.add(name)
    }
    n.forEach(collect)
  }
  collect(tree)
  let count = 0
  const walk = (n, guarded) => {
    if (!Array.isArray(n)) return
    if (typeof n[0] === 'string' && SAT.test(n[0]) && !guarded) count++
    if (isSet(n) && tested.has(n[1])) return walk(n[2], true)
    if (n[0] === 'if') {
      let i = 1
      while (typeof n[i] === 'string' || (Array.isArray(n[i]) && (n[i][0] === 'result' || n[i][0] === 'param'))) i++
      const cond = n[i], inWord = wordTest(cond)
      walk(cond, guarded)
      for (let j = i + 1; j < n.length; j++) walk(n[j], guarded || (inWord && Array.isArray(n[j]) && n[j][0] === 'then'))
      return
    }
    for (const c of n) walk(c, guarded)
  }
  walk(tree, false)
  return count
}

// ---- The lanes of a module's text ----

/** The form that opens at `k` in a module's text. */
const formAt = (w, k) => {
  let d = 0, e = k
  for (; e < w.length; e++) { if (w[e] === '(') d++; else if (w[e] === ')' && --d === 0) break }
  return w.slice(k, e + 1)
}
/** The forms that open where `opens` matches. */
export const formsOf = (w, opens) => [...w.matchAll(opens)].map(m => formAt(w, m.index))
/** The loops that hold no loop, each as its own text. */
export const innermostLoops = (w) => formsOf(w, /\(loop/g).filter(loop => loop.indexOf('(loop', 1) < 0)
/** The loops that run several passes a round, in lanes. */
export const stripsOf = (w) => formsOf(w, /\(loop \$\S*__simd_loop/g)
/** The loops a strip's passes run side by side, each till its last lane is through: what a step of them does whatever
 *  its lanes take, their arms left out. */
export const orbitSteps = (w) => stripsOf(w).flatMap(strip => formsOf(strip, /\(loop \$\S*__nest/g)).map(loop => {
  for (let k; (k = loop.indexOf('(then')) >= 0;) loop = loop.replace(formAt(loop, k), '')
  return loop
})
/** Orbits in lanes: a lane that is through keeps its outcome in the arm it leaves by, and no step selects for it. */
export const orbits = (w) => { const steps = orbitSteps(w); return steps.length > 0 && steps.every(step => !/v128\.bitselect/.test(step)) }
