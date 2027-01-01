// The local rewrites of WAT (src/optimize/rules.js, the table, and the rules that stay code
// beside it). First, programs whose rewrite answered wrong, each against Node at the
// configurations it was wrong at (their classes' populations: test/rules-population.js).
// Then the checker: every row of the table, its two trees assembled with watr for each tuple
// of constants its condition admits and run over a grid of arguments, compared by the row's
// relation; and every rule that stays code, its own function run on patterns and the tree it
// leaves compared the same way. Checked means run on that grid, not proven.
import test from 'tst'
import { ok, is } from 'tst/assert.js'
import { compile as assemble } from 'watr'
import * as watr from 'watr/optimize'
import { agree, compileInProcess } from './util.js'
import { ctx } from '../src/ctx.js'
import { resetTape, fromWat, toWat } from '../src/ir/tape.js'
import { TABLE, EXACT, NAN, FEWER_TRAPS, NO_WRAP, AFTER_TRAP, rulesOf, rewriteBy, immediate } from '../src/optimize/rules.js'
import { fusedRewrite, boolConvertToSelect, foldV128Memargs, refoldMemargs, foldLoadCasts, holdWordNumbers, lowerToInt32Tails } from '../src/optimize/peephole.js'
import { guardToInt32 } from '../src/optimize/to-int32.js'
import { foldWrappedWords, narrowInts } from '../src/optimize/int-narrow.js'
import { joinReads } from '../src/optimize/byte-reads.js'
import { fold } from '../src/optimize/fold.js'
import { truncChoice } from '../src/optimize/trunc-choice.js'
import { maskOperands } from '../src/optimize/mask-operands.js'
import { foldShiftRemainder } from '../src/optimize/shift-remainder.js'
import { unsignedDivision } from '../src/optimize/unsigned-div.js'
import { selectBits } from '../src/optimize/select-bits.js'
import { selectArms } from '../src/optimize/select-arms.js'
import { foldCheckedCompares } from '../src/optimize/tested-choices.js'
import { numberValues, CHECKED } from '../src/optimize/numbering.js'
import { narrowFloat32 } from '../src/optimize/float32.js'
import { stripDeadCanons } from '../src/optimize/nan-canon.js'
import { ownedLevels, onKernel } from './_matrix.js'
import { parse, has } from '../scripts/wat-probe.mjs'

const CONFIGS = ownedLevels(false, 2, 'size', 'speed')

test('rules: two shifts left merge with each count taken mod 32', () => {
  // (x << -1) << 1 is (x << 31) << 1, 0 at x = 1; the counts summed raw were 0, a shift by nothing
  const src = 'export let f = (x) => { x = x | 0; return ((x << -1) << 1) | 0 }'
  for (const optimize of CONFIGS) for (const x of [1, -1, 3]) agree(src, 'f', [x], { optimize })
  const src2 = 'export let f = (x) => { x = x | 0; return ((x << 2) << -1) | 0 }'
  for (const optimize of CONFIGS) agree(src2, 'f', [5], { optimize })
})

test('rules: a Boolean added to -0 gives +0', () => {
  // -0 + (a < b) is +0 where the test fails; the speed tier's select kept the -0
  const src = 'export let f = (x, a, b) => { a = a | 0; b = b | 0; return x + (a < b) }'
  for (const optimize of CONFIGS) for (const args of [[-0, 1, 0], [-0, 0, 1], [0, 1, 0]]) agree(src, 'f', args, { optimize })
})

test('rules: a byte teed in a test the loop goes on by is the next round\'s', () => {
  // the digits of a decimal, the next one read by the test that ends them: the join after the optimizer
  // took the tee out of the test, dead past it, where the loop's head reads it (-46 for 10)
  const src = `const H = new Uint8Array(64)
    export const f = (k) => { H[4] = 49; H[5] = 48 + k; H[6] = 44; let p = 4, a = 0, b = H[p], n = 0
      while (true) { b = (b & 255) - 48 | 0; a = b + a | 0; n = n + 1 | 0; b = H[p + n | 0]; if ((b - 58 & 255) >>> 0 > 245) continue; break } return a }`
  for (const optimize of CONFIGS) for (const k of [0, 9]) agree(src, 'f', [k], { optimize })
})

test('rules: a ternary of a Boolean and a Number under a constant condition, compared', () => {
  // the unrolled counter makes `i % 2^32` a literal; the arm taken was compared by its bits unboxed
  const src = 'export let f = (c) => { let r = 0; for (let i = 0; i < 3; i++) { r += (((i % 4294967296) ? (c !== i) : 0.5) !== 1) } return r }'
  for (const optimize of CONFIGS) for (const c of [1, 2, NaN]) agree(src, 'f', [c], { optimize })
})

test('rules: a product by a one that a store left is the value', () => {
  // a transform composed into one array, its last row 0 and 1, then multiplied: the stores are forwarded
  // into the products, and `x * 1` is x (the mul-one rows, where watr's propagation set the one beside
  // the operator). `x * 0` stays: NaN, the infinities and the zero's sign keep it. At the speed tier:
  // below it watr's pool of constants has taken the literal into a global before the fold runs
  const src = `const compose = (te, x, y) => { te[0] = x; te[1] = y; te[2] = 0; te[3] = 1 }
  const mul = (out, a, b) => { const a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3], b0 = b[0], b1 = b[1], b2 = b[2], b3 = b[3]
    out[0] = a0 * b0 + a2 * b1; out[1] = a1 * b0 + a3 * b1; out[2] = a0 * b2 + a2 * b3; out[3] = a1 * b2 + a3 * b3 }
  export let f = (n, u, v) => { const loc = new Float64Array(4), par = new Float64Array(4), out = new Float64Array(4)
    par[0] = 1; par[1] = u; par[2] = v; par[3] = 2; let s = 0
    for (let i = 0; i < n; i++) { compose(loc, i * 0.25, u); mul(out, par, loc); s += out[0] + out[1] + 1 / out[2] + out[3] }
    return s }`
  for (const optimize of CONFIGS) for (const args of [[9, 1.5, 0.5], [9, -0, -0], [3, NaN, 1], [3, Infinity, -Infinity], [5, 2, 0]]) agree(src, 'f', args, { optimize })
  if (onKernel()) return
  // (a float literal of the module may stand in a global of its own: a one is the literal or a read of that global)
  for (const optimize of ['speed']) {
    const tree = parse(src, optimize), ones = new Set()
    const lit = (n) => Array.isArray(n) && n[0] === 'f64.const' && Number(n[1]) === 1
    for (const g of tree) if (Array.isArray(g) && g[0] === 'global' && g[2] === 'f64' && lit(g[3])) ones.add(g[1])
    const one = (n) => lit(n) || (Array.isArray(n) && n[0] === 'global.get' && ones.has(n[1]))
    ok(!has(tree, n => (n[0] === 'f64.mul' && (one(n[1]) || one(n[2]))) || (n[0] === 'f64.div' && one(n[2]))), `at ${optimize} no product by one is left`)
  }
})

// the grids

let seed = 0x2545F491
const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296
const POW2 = Array.from({ length: 32 }, (_, k) => 2 ** k)
const I32 = [...new Set([0, 1, -1, 2, -2, 3, 7, 15, 17, 31, 33, 63, 127, 255, 256, 65535, 65536, 0x7fffffff, -0x80000000, 0x7ffffffe, -0x7fffffff, 0x12345678, 0xdeadbeef | 0,
  ...POW2.map(p => p | 0), ...POW2.map(p => (p - 1) | 0), ...POW2.map(p => -p | 0)])]
const randI32 = () => rnd() < 0.5 ? (rnd() * 4294967296) | 0 : ((rnd() * 2000) | 0) - 1000
const I64 = [0n, 1n, -1n, 2n, 255n, 0x7fffffffn, 0x80000000n, 0xffffffffn, 0x100000000n, -0x80000000n, 0x7fffffffffffffffn, -0x8000000000000000n,
  0x4338000000000000n, 1n << 52n, 0x7ff8000000000000n, -0x0008000000000000n, 0x7ff0000000000000n, 0x123456789abcdefn]
const randI64 = () => BigInt.asIntN(64, (BigInt((rnd() * 4294967296) >>> 0) << 32n) | BigInt((rnd() * 4294967296) >>> 0))
const f64 = new Float64Array(1), i64 = new BigInt64Array(f64.buffer)
const bitsOf = (x) => (f64[0] = x, i64[0])
// (a float travels as its bits, so a NaN's payload and sign are inputs too)
const F64 = [...[0, -0, 1, -1, 0.5, -0.5, 1.5, -1.5, 2, 3, 2 ** 31, 2 ** 31 - 1, -(2 ** 31), 2 ** 32, 2 ** 32 - 1, 2 ** 52, 2 ** 53, 2 ** 63, -(2 ** 63),
  5e-324, -5e-324, 1.7976931348623157e308, Infinity, -Infinity, 0.1, 6755399441055744, 4294967295.5].map(bitsOf),
  0x7ff8000000000000n, -0x0008000000000000n, 0x7ff0000000000001n, 0x7ff8000100000000n, 0x7ffc000000000123n]
const randF64 = () => bitsOf(rnd() < 0.5 ? (rnd() - 0.5) * 2 ** (rnd() * 80 - 20) : ((rnd() * 4294967296) | 0) + (rnd() < 0.5 ? 0 : 0.5))
// (an address: the ends of the one page of memory, and past them)
const ADDR = [0, 1, 4, 7, 8, 1024, 65524, 65528, 65529, 65531, 65532, 65533, 65535, 65536, -1, -4, -8, 0x7fffffff, -0x80000000]
// (a NaN box: null, undefined, a pointer of each tag)
const BOX = [...I64, 0x7ff8000100000000n, 0x7ff8000200000000n,
  ...Array.from({ length: 16 }, (_, t) => BigInt.asIntN(64, 0x7ff8000000000000n | (BigInt(t) << 47n) | (0x1234n << 32n) | 0x100n))]
const GRID = { i32: [I32, randI32], i64: [I64, randI64], f64: [F64, randF64], addr: [ADDR, randI32], box: [BOX, randI64] }
// The argument tuples of a parameter list (`only`: a parameter's edges instead of its type's):
// every combination of the edges where they are few, else of their first few, then random tuples.
function* args(types, only) {
  const all = types.map((t, i) => only?.[i] ?? GRID[t][0]), n = all.reduce((a, s) => a * s.length, 1)
  const sets = n <= 3000 ? all : all.map(s => s.slice(0, Math.max(4, Math.floor(3000 ** (1 / types.length)))))
  const idx = sets.map(() => 0), total = sets.reduce((a, s) => a * s.length, 1)
  for (let c = 0; c < total; c++) {
    yield idx.map((k, i) => sets[i][k])
    for (let i = idx.length - 1; i >= 0; i--) { if (++idx[i] < sets[i].length) break; idx[i] = 0 }
  }
  for (let e = 0; e < (types.length ? 64 : 0); e++) yield types.map((t, i) => only?.[i] ? only[i][(rnd() * only[i].length) | 0] : GRID[t][1]())
}
// The spellings a constant's immediate takes, as the compiler's IR holds them (numbers, and the
// strings a parsed helper keeps: a sign, hex, `_`, a word spelled past 2^31).
const SPELLED = {
  'i32.const': [0, 1, -1, 2, 3, 4, 5, 7, 8, 16, 24, 30, 31, 32, 33, 63, 64, -31, -32, -33, 255, 256, 511, 65535, 65536, 0x7fffffff, -0x80000000,
    0x40000000, 0x12345678, 4294967295, 2147483648, 4294967264, '0xffffffff', '0x80000000', '-1', '1_000'],
  'i64.const': [0n, 1n, -1n, 0x7ff8000000000000n, -0x0008000000000000n, 0x100000000n, 0xffffffffn, 0x7ff8000100000001n, '0x7FF8000000000000', '0x4338000000000000', '-0x8000000000000000', '18442240474082181120'],
  'f64.const': [0, -0, 1, 2, -2, 0.5, 2 ** 31, Infinity, '2', 'nan:0x7ff8000000000001', 'inf', '-0'],
}

// instances of a pattern

const isHole = (p) => typeof p === 'string' && p[0] === '?'
// The type of operand `i` of `op` (`addr` an address, `box` a NaN box a helper reads).
const operandType = (op, i) => {
  if (op === 'call') return 'box'
  const t = op.slice(0, 3), name = op.slice(4)
  if (/load|store/.test(name)) return i === 1 ? 'addr' : t
  const conv = name.match(/_(i32|i64|f32|f64)(?:_[su])?$/)
  return conv ? conv[1] : t
}
const resultType = (op) => op === 'call' ? 'i32' : /\.(eqz|eq|ne|lt|gt|le|ge)(_[su])?$/.test(op) ? 'i32' : op.slice(0, 3)
// Where a pattern has a subtree hole of a type: a parameter of it, and the shapes a row's
// condition reads (an extended word under an i64 or, a float constant under a doubling).
const SHAPES = {
  i32: [['$p', 'i32']], addr: [['$p', 'addr']], box: [['$p', 'box']],
  i64: [['$p', 'i64'], ['i64.extend_i32_s', ['$p', 'i32']], ['i64.extend_i32_u', ['$p', 'i32']]],
  f64: [['$p', 'f64'], ['f64.const', 0.5], ['f64.const', -0]],
}
const MEMARGS = [[], ['offset=8'], ['offset=65532'], ['align=4'], ['offset=4', 'align=8']]
// (a memarg's alignment is at most the access's bytes: the others are no module)
const bytesOf = (op) => { const m = /(8|16|32)(?:_[su])?$/.exec(op); return m ? m[1] / 8 : op.startsWith('i32') || op.startsWith('f32') ? 4 : 8 }
const memargs = (op) => MEMARGS.filter(m => m.every(a => !a.startsWith('align=') || a.slice(6) <= bytesOf(op)))
// Every instance of pattern `p` at a position of `type`: holes filled with parameters, shapes and constants.
const expand = (p, type) => {
  if (isHole(p)) return SHAPES[type]
  if (!Array.isArray(p)) return [p]
  if (isHole(p[0])) return expand(p[1], type)
  const op = p[0]
  if (SPELLED[op] && isHole(p[1])) return SPELLED[op].map(k => [op, k])
  // (a local the pattern names twice is one parameter; one it writes, a parameter it may write)
  if (op === 'local.get') return [['$p', type, p[1]]]
  if (op === 'local.tee') return expand(p[2], type).map(e => ['$tee', type, p[1], e])
  let out = [[op]]
  for (let i = 1; i < p.length; i++) {
    const c = p[i]
    const subs = isHole(c) && c[1] === '*' ? memargs(op).map(m => [...m, ['$p', 'addr']])
      : typeof c === 'string' && c[0] === '$' ? [[c]] : expand(c, operandType(op, i)).map(s => [s])
    out = out.flatMap(x => subs.map(s => [...x, ...s]))
  }
  return out
}
// An instance with its parameters numbered: `$p` placeholders become reads of `$x0`, `$x1`..., those of one named
// local (`?t`) reads of one, a `$tee` its write.
const numbered = (inst) => {
  const params = [], named = new Map()
  const local = (type, name) => {
    if (name === undefined || name === '?' || !named.has(name)) { params.push(type); if (name !== undefined) named.set(name, `$x${params.length - 1}`); return `$x${params.length - 1}` }
    return named.get(name)
  }
  const walk = (n) => !Array.isArray(n) ? n : n[0] === '$p' ? ['local.get', local(n[1], n[2])] : n[0] === '$tee' ? ['local.tee', local(n[1], n[2]), walk(n[3])] : n.map(walk)
  return { tree: walk(inst), params }
}
// (a copy keeps the emitter's marks a code rule reads: `wordOf`, the operand a truncation
// truncates, the 32-bit one's or the 64-bit one's under its low word; `numHull`, a bound)
const clone = (n) => {
  if (!Array.isArray(n)) return n
  const m = n.map(clone)
  if (n.wordOf !== undefined && n.wordOf === n[1]) m.wordOf = m[1]
  else if (n.wordOf !== undefined && Array.isArray(n[1]) && n.wordOf === n[1][1]) m.wordOf = m[1][1]
  if (n.numHull) m.numHull = n.numHull
  return m
}

// running two trees over the grid

// A function of parameters `params` returning `tree` as integer bits: a float parameter
// arrives as its bits, a float result leaves as its bits.
const WIRE = { i32: 'i32', addr: 'i32', i64: 'i64', box: 'i64', f64: 'i64', f32: 'i32' }
const PLAIN = { i32: 'i32', addr: 'i32', i64: 'i64', box: 'i64', f64: 'f64', f32: 'f32' }
const FROM_BITS = { f64: 'f64.reinterpret_i64', f32: 'f32.reinterpret_i32' }, TO_BITS = { f64: 'i64.reinterpret_f64', f32: 'i32.reinterpret_f32' }
const func = (name, params, result, tree, locals = []) => ['func', `$${name}`, ['export', `"${name}"`],
  ...params.map((t, i) => ['param', FROM_BITS[t] ? `$w${i}` : `$x${i}`, WIRE[t]]), ...(result ? [['result', WIRE[result]]] : []),
  ...params.flatMap((t, i) => FROM_BITS[t] ? [['local', `$x${i}`, t]] : []), ...locals,
  ...params.flatMap((t, i) => FROM_BITS[t] ? [['local.set', `$x${i}`, [FROM_BITS[t], ['local.get', `$w${i}`]]]] : []),
  TO_BITS[result] ? [TO_BITS[result], tree] : tree]
// The runtime's helpers by name, as jz writes them (module/core.js).
let runtime = null
const helperText = (names) => {
  if (!runtime) { compileInProcess('export let f = (x) => x', {}); runtime = ctx.core.stdlib }
  return names.map(h => typeof runtime[h] === 'function' ? runtime[h]() : runtime[h]).join('\n')
}
const DATA = '"' + Array.from({ length: 64 }, (_, i) => '\\' + ((i * 37 + 11) & 255).toString(16).padStart(2, '0')).join('') + '"'
const printTree = (n) => Array.isArray(n) ? '(' + n.map(printTree).join(' ') + ')' : typeof n === 'bigint' ? String(n) : Object.is(n, -0) ? '-0' : n === Infinity ? 'inf' : n === -Infinity ? '-inf' : String(n)
// One module of functions (each `[name, params, result, tree, locals]`) over one page of memory
// holding a pattern at its two ends, beside the runtime helpers named.
const instance = (funcs, helpers = []) => {
  const parts = [['memory', 1], ['export', '"memory"', ['memory', 0]], ['data', ['i32.const', 65472], DATA], ['data', ['i32.const', 0], DATA],
    ['global', '$g', ['mut', 'i32'], ['i32.const', 0]], ...funcs.map(([n, p, r, t, l]) => func(n, p, r, clone(t), clone(l)))]
  const wat = `(module ${helperText(helpers)} ${parts.map(printTree).join(' ')})`
  return new WebAssembly.Instance(new WebAssembly.Module(assemble(wat))).exports
}
// Pairs of trees as one module: `[params, result, a, b, localsA, localsB]` each, exported as a<i>, b<i>.
const instantiate = (pairs, helpers) => instance(pairs.flatMap(([p, r, a, b, la, lb], i) => [[`a${i}`, p, r, a, la], [`b${i}`, p, r, b, lb ?? la]]), helpers)
const call = (f, a) => { try { return { v: f(...a) } } catch (e) { if (e instanceof WebAssembly.RuntimeError) return { trap: true }; throw e } }
const nanBits = (v, result) => result === 'f64' ? typeof v === 'bigint' && (v & 0x7ff0000000000000n) === 0x7ff0000000000000n && (v & 0xfffffffffffffn) !== 0n
  : result === 'f32' && ((v >>> 0) & 0x7f800000) === 0x7f800000 && (v & 0x7fffff) !== 0
// Whether outcomes `x` (pattern) and `y` (replacement) agree by `relation`; a removed trap is counted.
const agrees = (relation, result, x, y, count) => {
  if (relation === FEWER_TRAPS && x.trap && !y.trap) { count.removed++; return true }
  if (x.trap || y.trap) return !!x.trap === !!y.trap
  return x.v === y.v || (relation === NAN && nanBits(x.v, result) && nanBits(y.v, result))
}
// The first input of pair `i` on which its trees disagree, or null; `admit` restricts the inputs.
const differs = (ex, i, relation, params, result, count, only, admit) => {
  for (const a of args(params, only)) {
    if (admit && !admit(a)) { count.outside++; continue }
    count.inputs++
    if (!agrees(relation, result, call(ex[`a${i}`], a), call(ex[`b${i}`], a), count)) return a
  }
  return null
}
const counts = () => ({ inputs: 0, removed: 0, outside: 0 })

// the table

const show = (n) => printTree(n)
const RUNTIME = ['__ptr_type', '__ptr_aux', '__is_null', '__is_nullish']
for (const row of TABLE) {
  const [name, relation, match] = row
  test(`rules: the table's row ${name} (${relation})`, () => {
    const result = resultType(match[0])
    const one = rulesOf([row]), free = rulesOf([[...row.slice(0, 4), null, row[5]]])
    const admitted = [], refused = []
    for (const inst of expand(match, result)) {
      const { tree, params } = numbered(inst)
      const out = rewriteBy(one, clone(tree))
      if (out !== null) { admitted.push([params, result, tree, out]); continue }
      const any = rewriteBy(free, clone(tree))
      if (Array.isArray(any)) refused.push([params, result, tree, any])
    }
    ok(admitted.length > 0, `${name}: ` + (admitted.length ? 'instances on the grid admitted' : 'no instance on the grid admitted'))
    const helpers = match[0] === 'call' ? RUNTIME : [], count = counts()
    const ex = instantiate(admitted, helpers)
    for (let i = 0; i < admitted.length; i++) {
      const [params, , a, b] = admitted[i], bad = differs(ex, i, relation, params, result, count)
      ok(bad === null, `${name}: ${show(a)} => ${show(b)}` + (bad === null ? '' : ` differs at (${bad})`))
      if (bad !== null) break
    }
    // (a tuple the condition refuses where both sides agree: reported, not failed)
    let agreeing = 0
    if (refused.length) {
      let rx = null
      try { rx = instantiate(refused, helpers) } catch {}
      if (rx) for (let i = 0; i < refused.length; i++) if (differs(rx, i, relation, refused[i][0], result, counts()) === null) agreeing++
    }
    ok(true, `${name}: ${admitted.length} instances admitted over ${count.inputs} inputs` + (count.removed ? `, a trap removed on ${count.removed}` : '') +
      (refused.length ? `; the condition refuses ${refused.length}, of which ${agreeing} agree on the grid` : ''))
    if (agreeing) console.log(`# rules: ${name}'s condition refuses ${agreeing} of ${refused.length} instances on which both trees agree`)
  })
}

// A rule stands once: in watr, which a walk of jz's asks at a node, or here. A row of which watr's own
// single-node rules make the same of every instance is theirs.
test('rules: no row stands in watr too', () => {
  const passes = [watr.fold, watr.identity, watr.strength, watr.peephole]
  const settled = (tree) => {
    let m = ['module', ['func', '$f', ['drop', clone(tree)]]]
    for (let round = 0; round < 3; round++) for (const pass of passes) m = pass(m) ?? m
    return printTree(m)
  }
  const both = TABLE.filter((row) => {
    const one = rulesOf([row])
    let same = 0
    for (const inst of expand(row[2], resultType(row[2][0]))) {
      const { tree } = numbered(inst), out = rewriteBy(one, clone(tree))
      if (out === null) continue
      if (printTree(out) === printTree(tree) || settled(tree) !== settled(out)) return false
      same++
    }
    return same > 0
  })
  is(both.map(r => r[0]).join(' '), '')
})

// the rules that stay code

// A rule that stays code, run on patterns: `pass` rewrites `(func $f (param $x0 …) … body)` in
// place (with `module`, a module holding it), and each body is compared with what the pass
// leaves of it, by `relation`, over the grid of the parameters' types (`only`: the edges of
// each parameter instead; `admit`, of the tree the pass leaves, the inputs its relation compares). A result of
// null is a body of stores: its memory is compared where neither side traps (AFTER_TRAP).
const HEADER = new Set(['param', 'result', 'local', 'export', 'type'])
const code = (name, relation, pass, params, result, bodies, opts = {}) => test(`rules: the code rule ${name} (${relation})`, () => {
  const { locals = [], module = false, helpers = [], only, admit } = opts
  const pairs = []
  for (const [label, body] of bodies) {
    const fn = ['func', '$f', ...params.map((t, i) => ['param', `$x${i}`, PLAIN[t]]), ...(result ? [['result', PLAIN[result]]] : []), ...clone(locals), clone(body)]
    const m = ['module', fn]
    pass(module ? m : fn)
    const out = module ? m.find(x => Array.isArray(x) && x[0] === 'func') : fn
    const stmts = out.filter((x, i) => i >= 2 && !(Array.isArray(x) && HEADER.has(x[0]))), decls = out.filter(x => Array.isArray(x) && x[0] === 'local')
    const after = stmts.length === 1 ? stmts[0] : ['block', ...(result ? [['result', PLAIN[result]]] : []), ...stmts]
    if (printTree(after) === printTree(body) && printTree(decls) === printTree(locals)) continue
    pairs.push([params, result, body, after, locals, decls, label])
  }
  ok(pairs.length > 0, `${name}: ` + (pairs.length ? 'patterns rewritten' : 'no pattern rewritten'))
  const count = counts()
  if (result === null) {
    // (a body of stores: each side an instance of its own, its memory's two ends compared after each call)
    for (const [p, , a, b, la, lb, label] of pairs) {
      const A = instance([['f', p, null, a, la]]), B = instance([['f', p, null, b, lb]])
      let bad = null
      for (const x of args(p, only)) {
        const ma = new Uint8Array(A.memory.buffer), mb = new Uint8Array(B.memory.buffer)
        ma.fill(0xAA, 0, 64); mb.fill(0xAA, 0, 64); ma.fill(0xAA, 65472); mb.fill(0xAA, 65472)
        const ra = call(A.f, x), rb = call(B.f, x)
        count.inputs++
        if (!!ra.trap !== !!rb.trap || (!ra.trap && (ma.some((v, k) => v !== mb[k])))) { bad = x; break }
      }
      ok(bad === null, `${name} (${label}): ${show(a)} => ${show(b)}` + (bad === null ? '' : ` differs at (${bad})`))
    }
  } else {
    const ex = instantiate(pairs, helpers)
    for (let i = 0; i < pairs.length; i++) {
      const [p, r, a, b, , , label] = pairs[i], bad = differs(ex, i, relation, p, r, count, only, admit?.(b, label))
      ok(bad === null, `${name} (${label}): ${show(a)} => ${show(b)}` + (bad === null ? '' : ` differs at (${bad})`))
      if (bad !== null) break
    }
  }
  ok(true, `${name}: ${pairs.length} of ${bodies.length} patterns rewritten, over ${count.inputs} inputs` + (count.outside ? ` (${count.outside} outside the relation's domain)` : '') + (count.removed ? `, a trap removed on ${count.removed}` : ''))
})
const g = (i) => ['local.get', `$x${i}`], c = (k) => ['i32.const', k], f = (k) => ['f64.const', k]
const table = (fn) => { const out = []; fn((label, body) => out.push([label, body])); return out }
const walk = (fn) => fusedRewrite(fn)
const F32 = [0, -0, 1, -1, 0.5, 1.5, 3.4028234663852886e38, -3.4028234663852886e38, 1e-45, -1e-45, 1.1754943508222875e-38, 16777216, 16777217, 0.1, Infinity, -Infinity, NaN, 2 ** 31]
const f32Bits = (x) => { const b = new Float32Array([x]); return new Int32Array(b.buffer)[0] }
GRID.f32 = [F32.map(f32Bits).concat([0x7fc00001, 0x7f800001 | 0, 0xffc00000 | 0]), () => f32Bits(Math.fround((rnd() - 0.5) * 2 ** (rnd() * 60 - 30)))]

// fusedRewrite's walk asks watr's rules of a node ahead of the table's rows
test('rules: a shift by zero is its operand, a sum under it whole', () => {
  // (the index of a byte, `u8[i + 1]`: taken apart first, it stood as `(x << 0) + 1`)
  const sum = ['i32.add', g(0), c(1)], fn = ['func', '$f', ['param', '$x0', 'i32'], ['result', 'i32'], ['i32.shl', clone(sum), c(0)]]
  walk(fn)
  is(printTree(fn.at(-1)), printTree(sum))
})
test('rules: the bits of a literal stay bits', () => {
  // (a static array's box: decoded to a number, a loop over two of them asked each round whether they are one; made of a
  // number, the missing value of a lookup was a number a loop computes with, and the loop had a copy for it)
  const box = ['i32.wrap_i64', ['i64.reinterpret_f64', f('nan:0x7FFB000000000400')]], missing = ['f64.reinterpret_i64', ['i64.const', '0x7FF8000200000000']]
  const a = ['func', '$f', ['result', 'i32'], clone(box)], b = ['func', '$g', ['result', 'f64'], clone(missing)]
  walk(a); walk(b)
  is(printTree(a.at(-1)), printTree(box))
  is(printTree(b.at(-1)), printTree(missing))
})

// fusedRewrite's walk: two tests of one word against a range's ends, every spelling of each end
{
  const CS = [0, 1, -1, 5, 65, 90, 255, 0x7fffffff, -0x80000000, -100]
  const lows = (A) => [['i32.ge_s', g(0), c(A)], ['i32.gt_s', g(0), c(A - 1)], ['i32.le_s', c(A), g(0)], ['i32.lt_s', c(A - 1), g(0)]]
  const highs = (B) => [['i32.le_s', g(0), c(B)], ['i32.lt_s', g(0), c(B + 1)], ['i32.ge_s', c(B), g(0)], ['i32.gt_s', c(B + 1), g(0)]]
  const near = [...new Set([...I32.slice(0, 30), ...CS.flatMap(k => [(k - 1) | 0, k, (k + 1) | 0])])]
  code('range checks (foldRangeChecks)', EXACT, walk, ['i32'], 'i32', table(a => {
    for (const A of CS) for (const B of CS) for (const l of lows(A)) for (const h of highs(B)) a(`[${A}, ${B}]`, ['i32.and', l, h])
    for (const A of [0, -5]) a(`chain ${A}`, ['i32.and', ['i32.and', ['i32.ge_s', g(0), c(A)], ['i32.lt_s', g(0), c(10)]], ['i32.ne', g(0), c(3)]])
  }), { only: [near] })
  const le = (A, W) => ['i32.le_u', ['i32.sub', g(0), c(A)], c(W)]
  const AS = [0, 1, 8, 32, 65, 97, 128, 48, 0x7ffffff0], WS = [0, 1, 7, 25, 31]
  code('range unions (foldRangeUnions)', EXACT, walk, ['i32'], 'i32', table(a => {
    for (const A of AS) for (const W of WS) for (const A2 of AS) for (const W2 of WS) a(`[${A}, +${W}] | [${A2}, +${W2}]`, ['i32.or', le(A, W), le(A2, W2)])
    for (const C of [1, 8, 32]) for (const A2 of AS) a(`< ${C} | [${A2}, +${C - 1}]`, ['i32.or', ['i32.lt_u', g(0), c(C)], le(A2, C - 1)])
  }), { only: [[...I32.slice(0, 20), ...Array.from({ length: 200 }, (_, i) => i), 0x7ffffff0, 0x7fffffff]] })
}
// fusedRewrite's walk: a comparison of converted words as a word comparison (ir/numeric.js foldIntCompare)
{
  const cv = (s, e) => [s ? 'f64.convert_i32_s' : 'f64.convert_i32_u', e]
  const words = [['plain', g(1)], ['load8_u', ['i32.load8_u', c(0)]], ['and', ['i32.and', g(1), c(0x7fffffff)]], ['shr_u 1', ['i32.shr_u', g(1), c(1)]],
    ['shr_u 32', ['i32.shr_u', g(1), c(32)]], ['const 5', c(5)], ['const -5', c(-5)], ['const 2^31', c(-0x80000000)], ['const 4294967295', c(4294967295)]]
  code('integer comparison (foldIntCompare)', EXACT, walk, ['i32', 'i32'], 'i32', table(a => {
    for (const op of ['eq', 'ne', 'lt', 'gt', 'le', 'ge']) for (const s1 of [true, false]) for (const s2 of [true, false]) for (const [wn, w] of words) {
      a(`f64.${op} ${s1 ? 's' : 'u'}(x) ${s2 ? 's' : 'u'}(${wn})`, [`f64.${op}`, cv(s1, g(0)), cv(s2, w)])
      a(`f64.${op} ${s2 ? 's' : 'u'}(${wn}) ${s1 ? 's' : 'u'}(x)`, [`f64.${op}`, cv(s2, w), cv(s1, g(0))])
    }
    for (const op of ['eq', 'lt', 'ge']) for (const s of [true, false]) for (const K of [0, -1, 2147483648, 4294967295, 0.5, -0, NaN, 4294967296])
      a(`f64.${op} ${s ? 's' : 'u'}(x) ${K}`, [`f64.${op}`, cv(s, g(0)), f(K)])
  }), { only: [I32.slice(0, 40), I32.slice(0, 40)] })
}
// fusedRewrite's walk: an f64 `if` of pure arms as a select; a test that says which arm ran
{
  const arms = [['neg', ['f64.neg', g(0)]], ['x', g(0)], ['sum', ['f64.add', g(0), g(1)]], ['conv', ['f64.convert_i32_s', g(2)]], ['const', f(3)]]
  const conds = [['bit', ['i32.and', g(2), c(1)]], ['lt', ['f64.lt', g(0), g(1)]]]
  code('if to select', EXACT, walk, ['f64', 'f64', 'i32'], 'f64', table(a => {
    for (const [an, A] of arms) for (const [bn, B] of arms) for (const [cn, C] of conds) a(`${cn} ? ${an} : ${bn}`, ['if', ['result', 'f64'], C, ['then', A], ['else', B]])
  }), { only: [F64.slice(0, 16), F64.slice(0, 16), [0, 1, -1, 2]] })
  const sset = (v) => ['global.set', '$g', ['i32.add', ['global.get', '$g'], c(v)]]
  code('a test of which arm ran', EXACT, walk, ['i32'], 'i32', table(a => {
    for (const last of [1, 2, -1, 0]) for (const other of [0, 1])
      a(`last ${last} else ${other}`, ['block', ['result', 'i32'], ['global.set', '$g', c(0)], ['if', ['if', ['result', 'i32'], g(0), ['then', sset(1), c(last)], ['else', c(other)]], ['then', sset(10)]], ['global.get', '$g']])
  }))
}
// fusedRewrite's walk: ToInt32 of an integer expression as its word, the exact conversion's guard
// dropped where a range shows |x| < 2^63 (random f64 trees over words and a float)
{
  const T = ['local.get', '$t']
  const forms = {
    exact: (E) => ['select', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', ['local.tee', '$t', E]]], c(0), ['f64.ne', T, f(Infinity)]],
    call: (E) => ['call', '$__to_int32', E],
    guarded: (E) => ['if', ['result', 'i32'], ['f64.lt', ['f64.abs', ['local.tee', '$t', E]], f(2 ** 63)], ['then', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', T]]], ['else', ['call', '$__to_int32', T]]],
  }
  const R = (n) => (rnd() * n) | 0
  const leaves = [() => ['f64.convert_i32_s', g(0)], () => ['f64.convert_i32_u', g(1)], () => ['f64.convert_i32_s', g(1)], () => ['f64.const', [0, 1, -1, 3, 0.5, 2 ** 31, 2 ** 32, 1e15, 2 ** 53, -0][R(10)]],
    () => ['f64.convert_i32_u', ['i32.and', g(0), c(255)]], () => g(2)]
  const tree = (d) => {
    if (d === 0 || rnd() < 0.2) return leaves[R(leaves.length)]()
    const k = R(9), sub = () => tree(d - 1)
    return k < 3 ? [['f64.add', 'f64.sub', 'f64.mul'][k], sub(), sub()] : k === 3 ? ['f64.neg', sub()] : k === 4 ? [['f64.floor', 'f64.ceil', 'f64.trunc', 'f64.nearest'][R(4)], sub()]
      : k === 5 ? ['f64.div', sub(), f([3, -3, 2, 0.5][R(4)])] : k === 6 ? ['select', sub(), sub(), ['i32.lt_s', g(0), g(1)]]
      : k === 7 ? ['if', ['result', 'f64'], ['i32.and', g(0), c(1)], ['then', sub()], ['else', sub()]] : [['f64.min', 'f64.max'][R(2)], sub(), sub()]
  }
  for (const [form, mk] of Object.entries(forms))
    code(`ToInt32 folds, ${form} form`, EXACT, walk, ['i32', 'i32', 'f64'], 'i32', Array.from({ length: 250 }, (_, i) => [`#${i}`, mk(tree(4))]),
      { locals: [['local', '$t', 'f64']], helpers: ['__to_int32'], only: [I32.slice(0, 12), I32.slice(0, 8), [0, -0, 1, -1, 2 ** 31, 1e19, 2 ** 63, 2.5, NaN, Infinity].map(bitsOf)] })
}
// The domain of NO_WRAP for the tree a memarg fold leaves: the inputs where its access adds
// the offset to the address below 2^32 (an address of parameters, constants, sums and shifts).
const value = (n, a) => n[0] === 'local.get' ? a[Number(n[1].slice(2))] | 0 : n[0] === 'i32.const' ? immediate('i32.const', n[1])
  : n[0] === 'i32.add' ? (value(n[1], a) + value(n[2], a)) | 0 : n[0] === 'i32.shl' ? value(n[1], a) << value(n[2], a) : NaN
const access = (n) => !Array.isArray(n) ? null : /\.(load|store)/.test(n[0]) ? n : n.slice(1).map(access).find(Boolean) ?? null
const noWrap = (tree) => {
  const n = access(tree)
  let k = 1, offset = 0
  for (; typeof n[k] === 'string'; k++) if (n[k].startsWith('offset=')) offset = Number(n[k].slice(7))
  return (a) => (value(n[k], a) >>> 0) + offset < 2 ** 32
}
// fusedRewrite's walk: the constant of an address in its memarg, equal where the address sum does not wrap
{
  const KS = [0, 1, 4, 8, 100, 65528, 65535, 65536, 0x7fffffff, 4294967295, 2147483648, -4]
  const LOADS = ['i32.load', 'i64.load', 'f64.load', 'i32.load8_u', 'i32.load16_s']
  for (const ld of LOADS) {
    const result = ld.slice(0, 3)
    code(`memarg offset of ${ld}`, NO_WRAP, walk, ['addr'], result, table(a => {
      for (const K of KS) { a(K, [ld, ['i32.add', g(0), c(K)]]); a(K, [ld, ['i32.add', c(K), g(0)]]) }
      a('offset 8', [ld, 'offset=8', ['i32.add', g(0), c(16)]])
    }), { admit: noWrap })
  }
}
// fusedRewrite: byte stores of one word as its wider store, equal up to memory after a trap
{
  const W = g(1), at = (k) => ['i32.add', g(0), c(k)]
  code('merged byte stores (mergeByteStores)', AFTER_TRAP, walk, ['addr', 'i32'], null, [
    ['2 x store8', ['block', ['i32.store8', g(0), W], ['i32.store8', at(1), ['i32.shr_u', W, c(8)]]]],
    ['2 x store8 offset', ['block', ['i32.store8', 'offset=2', g(0), W], ['i32.store8', 'offset=3', g(0), ['i32.shr_u', W, c(8)]]]],
    ['4 x store8', ['block', ['i32.store8', g(0), W], ['i32.store8', at(1), ['i32.shr_u', W, c(8)]], ['i32.store8', at(2), ['i32.shr_u', W, c(16)]], ['i32.store8', at(3), ['i32.shr_u', W, c(24)]]]],
    ['4 x store8 masked', ['block', ['i32.store8', g(0), ['i32.and', W, c(255)]], ['i32.store8', at(1), ['i32.and', ['i32.shr_u', W, c(8)], c(255)]], ['i32.store8', at(2), ['i32.and', ['i32.shr_u', W, c(16)], c(255)]], ['i32.store8', at(3), ['i32.and', ['i32.shr_u', W, c(24)], c(255)]]]],
    ['2 x store16', ['block', ['i32.store16', g(0), W], ['i32.store16', at(2), ['i32.shr_u', W, c(16)]]]],
    ['2 x store8 shr_s', ['block', ['i32.store8', g(0), W], ['i32.store8', at(1), ['i32.shr_s', W, c(8)]]]],
    ['shl address', ['block', ['i32.store8', ['i32.shl', g(0), c(2)], W], ['i32.store8', ['i32.add', ['i32.shl', g(0), c(2)], c(1)], ['i32.shr_u', W, c(8)]]]],
  ])
}
// fusedRewrite's walk: bytes read at consecutive addresses, each in its place, as the wide read
{
  // (a byte's place is its memarg's: an address summed with a constant is the memarg fold's, equal where the sum does not wrap)
  const rd = (ld, k) => k ? [ld, `offset=${k}`, g(0)] : [ld, g(0)]
  const b = (k, ld = 'i32.load8_u') => rd(ld, k), sh = (n, k) => ['i32.shl', n, c(k)]
  const h = (k, ld = 'i32.load16_u') => rd(ld, k)
  const at = (k) => ['i32.add', g(0), c(k)]
  const T = ['local.get', '$t']
  const joined = table(a => {
    for (const op of ['i32.or', 'i32.add', 'i32.xor']) {
      a(`2 bytes ${op}`, [op, b(0), sh(b(1), 8)])
      a(`2 bytes ${op}, the high first`, [op, sh(b(1), 8), b(0)])
      a(`4 bytes ${op}`, [op, [op, [op, b(0), sh(b(1), 8)], sh(b(2), 16)], sh(b(3), 24)])
      a(`4 bytes ${op}, nested to the right`, [op, b(0), [op, sh(b(1), 8), [op, sh(b(2), 16), sh(b(3), 24)]]])
      a(`4 bytes ${op}, two pairs`, [op, [op, b(0), sh(b(1), 8)], [op, sh(b(2), 16), sh(b(3), 24)]])
      a(`4 bytes ${op}, from the top`, [op, [op, [op, sh(b(3), 24), sh(b(2), 16)], sh(b(1), 8)], b(0)])
      a(`4 bytes ${op}, shuffled`, [op, [op, [op, sh(b(2), 16), b(0)], sh(b(3), 24)], sh(b(1), 8)])
    }
    a('3 bytes', ['i32.or', ['i32.or', b(0), sh(b(1), 8)], sh(b(2), 16)])
    a('the upper half', ['i32.or', sh(b(2), 16), sh(b(3), 24)])
    a('the middle', ['i32.or', sh(b(5), 8), sh(b(6), 16)])
    a('a signed top byte', ['i32.or', ['i32.or', ['i32.or', b(0), sh(b(1), 8)], sh(b(2), 16)], sh(b(3, 'i32.load8_s'), 24)])
    a('a signed top byte of two', ['i32.or', sh(b(2), 16), sh(b(3, 'i32.load8_s'), 24)])
    a('two halves', ['i32.or', h(0), sh(h(2), 16)])
    a('two halves, the top signed', ['i32.or', h(0), sh(h(2, 'i32.load16_s'), 16)])
    a('a half and two bytes', ['i32.or', ['i32.or', h(0), sh(b(2), 16)], sh(b(3), 24)])
    a('at memory\'s end', ['i32.or', ['i32.or', ['i32.or', ['i32.load8_u', 'offset=65532', g(0)], sh(['i32.load8_u', 'offset=65533', g(0)], 8)], sh(['i32.load8_u', 'offset=65534', g(0)], 16)], sh(['i32.load8_u', 'offset=65535', g(0)], 24)])
    a('a shifted base', ['i32.or', ['i32.load8_u', ['i32.shl', g(0), c(1)]], sh(['i32.load8_u', 'offset=1', ['i32.shl', g(0), c(1)]], 8)])
    a('a base named where the first byte is read', ['i32.or', ['i32.or', ['i32.or', ['i32.load8_u', ['local.tee', '$t', at(4)]], sh(['i32.load8_u', 'offset=1', T], 8)], sh(['i32.load8_u', 'offset=2', T], 16)], sh(['i32.load8_u', 'offset=3', T], 24)])
    a('a base named where the high byte is read', ['i32.or', sh(['i32.load8_u', 'offset=1', ['local.tee', '$t', at(4)]], 8), ['i32.load8_u', T]])
    a('beside other terms', ['i32.or', ['i32.or', ['i32.or', g(1), b(0)], ['i32.and', g(1), c(0xff0000)]], sh(b(1), 8)])
    a('beside a read', ['i32.add', ['i32.add', b(0), ['i32.load', 'offset=8', g(0)]], sh(b(1), 8)])
    a('places off the byte', ['i32.or', sh(b(0), 4), sh(b(1), 12)])
    a('four bytes three bits up', ['i32.or', ['i32.or', ['i32.or', sh(b(0), 3), sh(b(1), 11)], sh(b(2), 19)], sh(b(3), 27)])
  })
  test('rules: fusedRewrite\'s walk joins the bytes', () => {
    const reads = (n) => printTree(n).split('i32.load').length - 1
    for (const [label, body] of joined) {
      const fn = ['func', '$f', ['param', '$x0', 'i32'], ['param', '$x1', 'i32'], ['result', 'i32'], ['local', '$t', 'i32'], clone(body)]
      walk(fn)
      ok(reads(fn.at(-1)) < reads(body), `${label}: ${printTree(fn.at(-1))}`)
    }
  })
  code('joined byte loads (joinByteLoads)', EXACT, walk, ['addr', 'i32'], 'i32', joined, { locals: [['local', '$t', 'i32']] })
  // addresses summed with their places: joined by the sums' constants, equal where no sum wraps
  const s = (k, ld = 'i32.load8_u') => [ld, k ? at(k) : g(0)]
  code('joined byte loads at summed addresses (joinByteLoads)', NO_WRAP, walk, ['addr'], 'i32', table(a => {
    a('2 bytes', ['i32.or', s(0), sh(s(1), 8)])
    a('4 bytes', ['i32.or', ['i32.or', ['i32.or', s(0), sh(s(1), 8)], sh(s(2), 16)], sh(s(3), 24)])
    a('the upper half', ['i32.or', sh(s(2), 16), sh(s(3), 24)])
    a('a sum and a memarg', ['i32.or', ['i32.load8_u', 'offset=1', at(1)], sh(['i32.load8_u', at(3)], 8)])
    a('a sum of the other order', ['i32.or', ['i32.load8_u', ['i32.add', c(4), g(0)]], sh(['i32.load8_u', ['i32.add', g(0), c(5)]], 8)])
  }), { admit: () => (a) => (a[0] >>> 0) + 8 < 2 ** 32 })
  // what is no wide read stays as written
  const set = ['block', ['result', 'i32'], ['i32.store8', 'offset=1', g(0), c(7)], c(0)]
  const alone = table(a => {
    a('bytes in the other order', ['i32.or', sh(b(0), 8), b(1)])
    a('a gap', ['i32.or', b(0), sh(b(2), 8)])
    a('one address twice', ['i32.or', b(0), sh(b(0), 8)])
    a('a place skipped', ['i32.or', b(0), sh(b(1), 16)])
    a('a signed low byte', ['i32.or', b(0, 'i32.load8_s'), sh(b(1), 8)])
    a('a signed byte below the top', ['i32.or', b(0), sh(b(1, 'i32.load8_s'), 8)])
    a('a half past the word', ['i32.or', sh(h(0), 8), sh(h(2), 24)])
    a('another base', ['i32.or', b(0), sh(['i32.load8_u', 'offset=1', g(1)], 8)])
    a('a store between', ['i32.or', ['i32.or', b(0), set], sh(b(1), 8)])
    a('a base named where the later byte is read', ['i32.or', ['i32.load8_u', T], sh(['i32.load8_u', 'offset=1', ['local.tee', '$t', at(4)]], 8)])
    a('a base named between', ['i32.or', ['i32.or', ['i32.load8_u', T], ['local.tee', '$t', at(4)]], sh(['i32.load8_u', 'offset=1', T], 8)])
    a('and', ['i32.and', b(0), sh(b(1), 8)])
    a('a name set after the base it was read into', ['i32.or', ['i32.or', ['i32.or', ['i32.load8_u', ['local.tee', '$t', ['i32.add', g(0), g(1)]]], ['local.tee', '$x1', ['i32.add', g(1), c(4)]]], sh(['i32.load8_u', 'offset=1', T], 8)], sh(['i32.load8_u', 'offset=2', ['i32.add', g(0), g(1)]], 16)])
    a('an address that reads the name it sets', ['i32.or', ['i32.load8_u', ['i32.add', g(0), T]], sh(['i32.load8_u', 'offset=1', ['i32.add', ['local.tee', '$t', g(0)], T]], 8)])
    a('a later byte whose address names a base', ['i32.add', ['i32.or', ['i32.load8_u', 'offset=4', g(0)], sh(['i32.load8_u', 'offset=1', ['local.tee', '$t', ['i32.add', g(0), c(4)]]], 8)], T])
  })
  // joinReads, after the optimizer: a byte bound to a name ahead of the statement that joins it, or teed where it is read
  const L = (name) => ['local.get', name], S = (name, v) => ['local.set', name, v], R = ['result', 'i32']
  const NAMES = [['local', '$t', 'i32'], ['local', '$lo', 'i32'], ['local', '$hi', 'i32'], ['local', '$b2', 'i32'], ['local', '$b3', 'i32'], ['local', '$h', 'i32']]
  const base = ['i32.load8_u', ['local.tee', '$t', ['i32.add', g(0), c(4)]]], off = (k) => ['i32.load8_u', `offset=${k}`, T]
  code('bytes bound to names (joinReads)', EXACT, joinReads, ['addr', 'i32'], 'i32', table(a => {
    a('a byte bound before its statement', ['block', R, S('$lo', b(0)), ['i32.or', L('$lo'), sh(b(1), 8)]])
    a('two bytes bound', ['block', R, S('$lo', b(0)), S('$hi', b(1)), ['i32.or', L('$lo'), sh(L('$hi'), 8)]])
    a('two bytes bound, the high first', ['block', R, S('$hi', b(1)), S('$lo', b(0)), ['i32.add', L('$lo'), sh(L('$hi'), 8)]])
    a('four bytes, three bound, the first naming the base', ['block', R, S('$lo', base), S('$b2', off(2)), S('$b3', off(3)), ['i32.or', ['i32.or', ['i32.or', L('$lo'), sh(off(1), 8)], sh(L('$b2'), 16)], sh(L('$b3'), 24)]])
    a('bound bytes joined inside a statement', ['block', R, S('$lo', base), S('$hi', off(1)), S('$h', ['i32.add', ['i32.mul', g(1), c(31)], ['i32.or', L('$lo'), sh(L('$hi'), 8)]]), L('$h')])
    a('a signed halfword of bound bytes', ['block', R, S('$lo', b(0)), S('$hi', b(1)), ['i32.extend16_s', ['i32.or', L('$lo'), sh(L('$hi'), 8)]]])
    a('a signed halfword by shifts', ['block', R, S('$lo', b(0)), ['i32.shr_s', ['i32.shl', ['i32.or', L('$lo'), sh(b(1), 8)], c(16)], c(16)]])
    a('a tee of a byte nothing reads', ['i32.or', ['local.tee', '$lo', b(0)], sh(b(1), 8)])
    a('a tee of a byte naming the base', ['i32.or', ['i32.or', ['i32.or', ['local.tee', '$lo', base], sh(off(1), 8)], sh(off(2), 16)], sh(off(3), 24)])
    a('a bound byte beside one that stays', ['block', R, S('$lo', b(0)), S('$hi', b(1)), ['i32.add', ['i32.or', L('$lo'), sh(b(1), 8)], ['i32.mul', L('$hi'), L('$hi')]]])
    // (a slot that serves two values: the byte is read at an address the name's last value gives, and the name read once after)
    a('a bound byte whose address reads the name it binds', ['block', R, S('$lo', ['i32.and', g(1), c(3)]), S('$lo', ['i32.load8_u', ['i32.add', g(0), L('$lo')]]), ['i32.or', L('$lo'), sh(b(9), 8)]])
    // (the second byte goes to its read; the first, which its address reads, stays bound)
    a('a bound byte another bound byte\'s address reads', ['block', R, S('$lo', b(0)), S('$hi', ['i32.load8_u', 'offset=1', ['i32.add', g(0), ['i32.and', L('$lo'), c(3)]]]), ['i32.or', L('$lo'), sh(L('$hi'), 8)]])
  }), { locals: NAMES })
  const kept = table(a => {
    a('a name read past the statement', ['block', R, S('$lo', b(0)), S('$h', ['i32.or', L('$lo'), sh(b(1), 8)]), ['i32.add', L('$h'), L('$lo')]])
    a('a name read twice in the statement', ['block', R, S('$lo', b(0)), ['i32.add', ['i32.or', L('$lo'), sh(b(1), 8)], L('$lo')]])
    a('a store in the statement', ['block', R, S('$lo', b(0)), ['i32.or', L('$lo'), sh(['block', R, ['i32.store8', 'offset=1', g(0), c(7)], b(1)], 8)]])
    a('a base read ahead of the byte that names it', ['block', R, S('$lo', base), ['i32.or', sh(off(1), 8), L('$lo')]])
    a('a byte that stays reads the base a byte that would go names', ['block', R, S('$lo', base), S('$hi', off(1)), ['i32.add', ['i32.or', L('$lo'), sh(off(2), 16)], ['i32.mul', L('$hi'), L('$hi')]]])
    a('a tee of a byte read later in the statement', ['i32.add', ['i32.or', ['local.tee', '$lo', b(0)], sh(b(1), 8)], L('$lo')])
    a('a tee of a byte read past the statement', ['block', R, S('$h', ['i32.or', ['local.tee', '$lo', b(0)], sh(b(1), 8)]), ['i32.add', L('$h'), L('$lo')]])
    a('a name read in a loop the statement stands in', ['block', R, ['loop', '$l', S('$h', ['i32.add', L('$h'), L('$lo')]), S('$lo', b(0)), S('$h', ['i32.add', L('$h'), ['i32.or', L('$lo'), sh(b(1), 8)]]), ['br_if', '$l', ['i32.lt_u', L('$h'), c(9)]]], L('$h')])
    // (read where a branch of the statement lands, not past the statement: optimize/liveness.js)
    const less = ['i32.lt_u', L('$h'), c(9)], count = S('$h', ['i32.add', L('$h'), L('$lo')])
    a('a tee of a byte the next round reads', ['block', R, ['loop', '$l', count, ['br_if', '$l', ['i32.and', less, ['i32.or', ['local.tee', '$lo', b(0)], sh(b(1), 8)]]]], L('$h')])
    a('a tee of a byte a case of the statement\'s table reads', ['block', R, ['block', '$out', ['block', '$one', ['block', '$two', ['br_table', '$two', '$one', '$out', ['i32.or', ['local.tee', '$lo', b(0)], sh(b(1), 8)]]], S('$lo', c(1)), S('$h', L('$lo')), ['br', '$out']], count], L('$h')])
    a('a tee of a byte the handler of the statement reads', ['block', R, ['block', '$caught', S('$h', ['try_table', R, ['catch_all', '$caught'], ['i32.add', ['local.tee', '$lo', b(0)], ['call', '$may']]]), S('$lo', c(0))], ['i32.add', L('$h'), L('$lo')]])
    a('a name a branch of its statement reads', ['block', R, ['loop', '$l', count, S('$lo', b(0)), ['br_if', '$l', ['i32.and', less, ['i32.or', L('$lo'), sh(b(1), 8)]]]], L('$h')])
    a('a bound word that is no term of a chain', ['block', R, S('$lo', b(0)), ['i32.mul', L('$lo'), ['i32.or', g(1), sh(b(1), 8)]]])
    // (after the optimizer no walk folds a sum into a memarg: the wide read would stand a byte below the first read's address)
    a('a sum whose first read is the higher', ['i32.or', sh(['i32.load8_u', at(3)], 8), ['i32.load8_u', at(2)]])
  })
  test('rules: what the join after the optimizer may not take stays as written', () => {
    for (const [label, body] of kept) {
      const fn = ['func', '$f', ['param', '$x0', 'i32'], ['param', '$x1', 'i32'], R, ...clone(NAMES), clone(body)]
      joinReads(fn)
      ok(printTree(fn.at(-1)) === printTree(body), `${label}: ${printTree(fn.at(-1))}`)
    }
  })
  test('rules: bytes that are no wide read stay as written', () => {
    for (const [label, body] of alone) {
      const fn = ['func', '$f', ['param', '$x0', 'i32'], ['param', '$x1', 'i32'], ['result', 'i32'], ['local', '$t', 'i32'], clone(body)]
      walk(fn)
      const reads = (n) => printTree(n).split('i32.load').length - 1
      ok(reads(fn.at(-1)) === reads(body), `${label}: ${printTree(fn.at(-1))}`)
    }
  })
}
// fusedRewrite's walk: the runtime's truthiness, inline (valueTruthyIR), against its body
code('truthiness inline', EXACT, walk, ['box'], 'i32', [['local', ['block', ['result', 'i32'], ['local.set', '$v', ['f64.reinterpret_i64', g(0)]], ['call', '$__is_truthy', ['i64.reinterpret_f64', ['local.get', '$v']]]]]],
  { locals: [['local', '$v', 'f64']], helpers: ['__is_truthy'], only: [[...BOX, ...F64, 0x7ff8000000000000n | (4n << 47n), 0x7ff8000000000000n | (4n << 47n) | 0x100n]] })
// fusedRewrite's walk: the low word of a pointer made by $__mkptr, as the offset it was made from (abi/number.js)
code('mkptr offset (nanboxF64.peephole)', EXACT, walk, ['i32', 'i32'], 'i32', [
  ['call', ['i32.wrap_i64', ['i64.reinterpret_f64', ['call', '$__mkptr', c(4), g(1), g(0)]]]],
  ['block', ['i32.wrap_i64', ['i64.reinterpret_f64', ['block', ['result', 'f64'], ['global.set', '$g', g(1)], ['call', '$__mkptr', c(1), c(0), g(0)]]]]],
], { helpers: ['__mkptr'] })
// watr's simplifyNode, which the walk asks: an operator by its operands
code('one operator by its operands (simplifyNode)', EXACT, walk, ['i32', 'i64'], 'i32', table(a => {
  const x = g(0), box = 0x7ffc000000000000n, K = [0, 1, 2, 8, 24, 31, 32, 33, -1, 0x40000000, -0x80000000]
  for (const k of K) {
    for (const op of ['add', 'or', 'mul', 'shl', 'shr_u']) { a(`x ${op} ${k}`, [`i32.${op}`, x, c(k)]); a(`${k} ${op} x`, [`i32.${op}`, c(k), x]); a(`4 ${op} ${k}`, [`i32.${op}`, c(4), c(k)]) }
    for (const j of K) { a(`x << ${k} << ${j}`, ['i32.shl', ['i32.shl', x, c(k)], c(j)]); a(`(x | ${k}) | ${j}`, ['i32.or', ['i32.or', x, c(k)], c(j)]) }
  }
  for (const e of [['i64.extend_i32_u', x], ['i64.extend_i32_s', x], g(1)]) for (const h of [box, 0x100000000n, 0xffffffffn, 1n])
    for (const op of ['i64.or', 'i64.and']) { a(`low word of ${h} ${op}`, ['i32.wrap_i64', [op, ['i64.const', h], e]]); a(`low word, ${op} ${h}`, ['i32.wrap_i64', [op, e, ['i64.const', h]]]) }
}))
// watr's simplifyCast, which it asks for a cast: round trips of depth two over every type
{
  const CASTS = { i32: ['i64.extend_i32_s', 'i64.extend_i32_u', 'f64.convert_i32_s', 'f64.convert_i32_u', 'f32.reinterpret_i32', 'f64.convert_i32_u'],
    i64: ['i32.wrap_i64', 'f64.reinterpret_i64', 'f64.convert_i64_s'], f64: ['i64.reinterpret_f64', 'i32.trunc_sat_f64_s', 'i32.trunc_sat_f64_u', 'i64.trunc_sat_f64_s', 'f32.demote_f64', 'f64.floor', 'f64.trunc'],
    f32: ['i32.reinterpret_f32', 'f64.promote_f32'] }
  const out = (op) => op.slice(0, 3)
  for (const t of ['i32', 'f64']) {
    const trees = []
    for (const a of CASTS[t]) for (const b of CASTS[out(a)] || []) trees.push([`${b}(${a})`, [b, [a, g(0)]], out(b)])
    for (const r of ['i32', 'i64', 'f64']) {
      const of = trees.filter(x => x[2] === r)
      if (of.some(([, b]) => { const fn = ['func', '$f', ['param', '$x0', t], ['result', r], clone(b)]; fusedRewrite(fn); return printTree(fn[4]) !== printTree(b) }))
        code(`cast round trips from ${t} to ${r} (simplifyCast)`, EXACT, walk, [t], r, of.map(([l, b]) => [l, b]))
    }
  }
}
// boolConvertToSelect: a Boolean added or subtracted as a select of the two sums
{
  const conds = [['lt', ['i32.lt_s', g(1), g(2)]], ['eqz', ['i32.eqz', g(1)]], ['f64.lt', ['f64.lt', g(0), f(1)]]]
  code('a Boolean addend as a select (boolConvertToSelect)', NAN, boolConvertToSelect, ['f64', 'i32', 'i32'], 'f64', table(a => {
    for (const [cn, C] of conds) for (const cv of ['f64.convert_i32_s', 'f64.convert_i32_u']) {
      a(`x - ${cn}`, ['f64.sub', g(0), [cv, C]]); a(`x + ${cn}`, ['f64.add', g(0), [cv, C]]); a(`${cn} + x`, ['f64.add', [cv, C], g(0)])
    }
  }), { only: [F64, [0, 1, -1, 2], [0, 1, -1, 2]] })
}
// foldV128Memargs and refoldMemargs: the memarg fold of the lane lift's accesses and of narrowed addresses
code('memarg offset of a v128 access (foldV128Memargs)', NO_WRAP, foldV128Memargs, ['addr'], 'i32', table(a => {
  for (const K of [0, 4, 16, 65520, 4294967295, -16]) { a(K, ['i32x4.extract_lane', 1, ['v128.load', ['i32.add', g(0), c(K)]]]); a(K, ['i32x4.extract_lane', 2, ['v128.load', ['i32.add', c(K), g(0)]]]) }
}), { admit: noWrap })
{
  const KS = [0, 1, 4, 8, 100, -1, -4, -8, 0x7fffffff, -0x80000000, 4294967295, 65528], SS = [0, 2, 3, 31]
  const trees = []
  for (const ld of ['i32.load', 'f64.load']) for (const K of KS) for (const S of SS) {
    const scaled = ['i32.shl', ['i32.add', g(0), c(K)], c(S)]
    trees.push([`(x + ${K}) << ${S}`, [ld, scaled]], [`((x + ${K}) << ${S}) + y`, [ld, ['i32.add', scaled, g(1)]]], [`y + ((x + ${K}) << ${S}) + ${K}`, [ld, ['i32.add', ['i32.add', g(1), scaled], c(K)]]])
  }
  for (const r of ['i32', 'f64'])
    code(`memarg offset of a narrowed address, ${r} (refoldMemargs)`, NO_WRAP, refoldMemargs, ['addr', 'addr'], r, trees.filter(([, t]) => t[0].startsWith(r)), { admit: noWrap })
}
// foldLoadCasts: an f64 local only loaded and read as bits, an i64 local
code('a local of loaded bits (foldLoadCasts)', EXACT, foldLoadCasts, ['addr', 'addr'], 'i64', [
  ['loaded, read as bits', ['block', ['result', 'i64'], ['local.set', '$l', ['f64.load', g(0)]], ['i64.add', ['i64.reinterpret_f64', ['local.get', '$l']], ['i64.reinterpret_f64', ['local.get', '$l']]]]],
  ['two loads', ['block', ['result', 'i64'], ['local.set', '$l', ['f64.load', g(0)]], ['if', ['i32.eqz', g(1)], ['then', ['local.set', '$l', ['f64.load', 'offset=8', g(1)]]]], ['i64.reinterpret_f64', ['local.get', '$l']]]],
], { locals: [['local', '$l', 'f64']] })
// holdWordNumbers: an i32 local of exact word truncations read only converted back, the number (emit's mark `wordOf`, supplied)
{
  const word = (x) => { const t = ['i32.trunc_sat_f64_s', x]; t.wordOf = x; return t }
  // (below level 2 the emitter writes the low word of the 64-bit truncation, ir/numeric.js memoryWord)
  const wide = (x) => { const t = ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]; t.wordOf = x; return t }
  code('a word held as its number (holdWordNumbers)', EXACT, holdWordNumbers, ['f64', 'f64'], 'f64', [
    ['one write', ['block', ['result', 'f64'], ['local.set', '$w', word(g(0))], ['f64.add', ['f64.convert_i32_s', ['local.get', '$w']], f(0.25)]]],
    ['two writes', ['block', ['result', 'f64'], ['local.set', '$w', word(g(0))], ['if', ['f64.lt', g(1), f(0)], ['then', ['local.set', '$w', word(g(1))]]], ['f64.convert_i32_s', ['local.get', '$w']]]],
  ], { locals: [['local', '$w', 'i32']], only: [[0, 1, -1, 7, 2 ** 31 - 1, -(2 ** 31), 100000].map(bitsOf), [0, -1, 3, -(2 ** 31)].map(bitsOf)] })
  code('a word of the 64-bit truncation held as its number (holdWordNumbers)', EXACT, holdWordNumbers, ['f64', 'f64'], 'f64', [
    ['one write', ['block', ['result', 'f64'], ['local.set', '$w', wide(g(0))], ['f64.mul', ['f64.convert_i32_s', ['local.get', '$w']], f(0.5)]]],
    ['beside the 32-bit one', ['block', ['result', 'f64'], ['local.set', '$w', wide(g(0))], ['if', ['f64.lt', g(1), f(0)], ['then', ['local.set', '$w', word(g(1))]]], ['f64.convert_i32_s', ['local.get', '$w']]]],
  ], { locals: [['local', '$w', 'i32']], only: [[0, 1, -1, 7, 2 ** 31 - 1, -(2 ** 31), 100000].map(bitsOf), [0, -1, 3, -(2 ** 31)].map(bitsOf)] })
}
// lowerToInt32Tails: the exact conversion inline below 2^63, the runtime's kernel past it
code('ToInt32 tails inline (lowerToInt32Tails)', EXACT, lowerToInt32Tails, ['f64'], 'i32', [
  ['leaf', ['call', '$__to_int32', g(0)]], ['expression', ['call', '$__to_int32', ['f64.mul', g(0), f(3)]]],
], { helpers: ['__to_int32'] })
// guardToInt32 (to-int32.js): the truncations in their magnitude and their 1.5·2^52 forms
for (const add of [false, true]) {
  const x = g(0), MAGIC = f(6755399441055744)
  const pass = (m) => guardToInt32(m, add)
  // (the exact form holds for |x| < 2^63, README "Bitwise operands under 2^63")
  code(`ToInt32 exact form, ${add ? 'add' : 'magnitude'} mode (guardToInt32)`, EXACT, pass, ['f64'], 'i32', [
    ['exact', ['select', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]], c(0), ['f64.ne', x, f(Infinity)]]],
  ], { module: true, admit: () => (a) => { i64[0] = a[0]; return !(Math.abs(f64[0]) >= 2 ** 63) } })
  if (add) code('ToInt32 truncations, add mode (guardToInt32)', EXACT, pass, ['f64'], 'i32', [
    ['wide', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]],
    ['key test', ['f64.eq', ['f64.convert_i32_s', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]], x]],
  ], { module: true })
  // (a NaN's sign and payload aside: the sum's low word is read only where the test of its exponent passes, no NaN's)
  if (add) code('ToInt32 rounding plus 1.5·2^52, add mode (guardToInt32)', NAN, pass, ['f64'], 'f64', ['f64.trunc', 'f64.floor', 'f64.ceil', 'f64.nearest'].map(o => [o, ['f64.add', [o, x], MAGIC]]), { module: true })
}
// foldWrappedWords (int-narrow.js): a wrapped word operation, a word rounded back through 1.5·2^52
{
  const e = (k) => ['i64.extend_i32_s', g(k)], eu = (k) => ['i64.extend_i32_u', g(k)], MAGIC = f(6755399441055744)
  code('wrapped word operations (foldWrappedWords)', EXACT, foldWrappedWords, ['i32', 'i32'], 'i32', table(a => {
    for (const op of ['i64.add', 'i64.sub', 'i64.mul']) {
      a(`${op} s s`, ['i32.wrap_i64', [op, e(0), e(1)]]); a(`${op} s u`, ['i32.wrap_i64', [op, e(0), eu(1)]])
      for (const k of [0, 1, -1, 0x7fffffff, -0x7fffffff, 2147483648, 4294967295, -2147483648]) a(`${op} s ${k}`, ['i32.wrap_i64', [op, e(0), ['i64.const', k]]])
    }
  }), { module: true })
  const cs = [['s', ['f64.convert_i32_s', g(0)]], ['u', ['f64.convert_i32_u', g(0)]], ['trunc s', ['f64.trunc', ['f64.convert_i32_s', g(0)]]]]
  code('a word rounded back (foldWrappedWords)', EXACT, foldWrappedWords, ['i32'], 'i32', cs.map(([n, k]) => [n, ['i32.wrap_i64', ['i64.reinterpret_f64', ['f64.add', k, MAGIC]]]]), { module: true })
  code('a wide word rounded back (foldWrappedWords)', EXACT, foldWrappedWords, ['i32'], 'i64', cs.slice(0, 2).map(([n, k]) => [n, ['i64.sub', ['i64.reinterpret_f64', ['f64.add', k, MAGIC]], ['i64.const', '0x4338000000000000']]]), { module: true })
  // (a whole literal added to it, before the addend or folded into it; one past the word, or no whole number, is left)
  for (const [r, name] of [['i32', 'a word'], ['i64', 'a wide word']]) code(`${name} and a literal rounded back (foldWrappedWords)`, EXACT, foldWrappedWords, ['i32'], r, table(a => {
    const bits = (sum) => r === 'i32' ? ['i32.wrap_i64', ['i64.reinterpret_f64', sum]] : ['i64.sub', ['i64.reinterpret_f64', sum], ['i64.const', '0x4338000000000000']]
    for (const [n, x] of cs) for (const k of [1, -1, 7, 0x7fffffff, -0x7fffffff, 0x80000000, -0x80000000, 0.5]) {
      a(`${n} + ${k}`, bits(['f64.add', ['f64.add', x, f(k)], MAGIC])); a(`${n} - ${k}`, bits(['f64.add', ['f64.sub', x, f(k)], MAGIC]))
      if (r === 'i64' && k !== 0.5) a(`${n}, ${k} in the bias`, ['i64.sub', ['i64.reinterpret_f64', ['f64.add', x, MAGIC]], ['i64.const', `0x${(0x4338000000000000n + BigInt(k)).toString(16)}`]])
      if (k !== 0.5) for (const big of [2 ** 53 - 1, 2 ** 51, 2 ** 40]) a(`${n} + ${big} - ${big} + ${k}`, bits(['f64.add', ['f64.sub', ['f64.add', x, f(big)], f(big)], f(6755399441055744 + k)]))
      a(`${n} folded ${k}`, bits(['f64.add', x, f(6755399441055744 + k)])); a(`${n} - 3 folded ${k}`, bits(['f64.add', ['f64.sub', x, f(3)], f(6755399441055744 + k)]))
    }
  }), { module: true })
}
// fold (fold.js), on the tape: constant comparisons, a finite value against NaN or an infinity, and/or/eqz/select of constants
{
  const onTape = (fn) => { resetTape(); const id = fromWat(fn); fold(id); const out = toWat(id); fn.length = 0; fn.push(...out) }
  const KS = [0, -0, 1, -1, 2.5, NaN, Infinity, -Infinity, 1e300, 5e-324]
  code('constant comparisons (fold)', EXACT, onTape, [], 'i32', table(a => { for (const op of ['eq', 'ne', 'lt', 'gt', 'le', 'ge']) for (const x of KS) for (const y of KS) a(`${op} ${x} ${y}`, [`f64.${op}`, f(x), f(y)]) }))
  code('a finite value against NaN or an infinity (fold)', EXACT, onTape, ['i32', 'f64'], 'i32', table(a => {
    for (const op of ['f64.eq', 'f64.ne']) for (const k of [Infinity, -Infinity, NaN, 'nan:0x7ff8000200000000']) for (const v of [['f64.convert_i32_s', g(0)], ['f64.convert_i32_u', g(0)], f(3), g(1), f(Infinity)]) {
      a(`${op} ${printTree(v)} ${k}`, [op, v, f(k)]); a(`${op} ${k} ${printTree(v)}`, [op, f(k), v])
    }
  }))
  code('and, or, eqz and select of constants (fold)', EXACT, onTape, ['i32', 'i32'], 'i32', table(a => {
    for (const op of ['i32.and', 'i32.or']) for (const k of [0, -1, 1, 255]) for (const x of [g(0), ['i32.lt_s', g(0), c(0)], ['i32.eqz', g(0)], ['i32.load8_u', c(0)]]) { a(`${op} x ${k}`, [op, x, c(k)]); a(`${op} ${k} x`, [op, c(k), x]) }
    for (const k of [0, 1, -1]) { a(`eqz ${k}`, ['i32.eqz', c(k)]); a(`select ${k}`, ['select', g(0), g(1), c(k)]); a(`select of a division ${k}`, ['select', ['i32.div_s', g(0), g(1)], g(1), c(k)]); a(`select of a remainder ${k}`, ['select', g(0), ['i32.rem_u', g(0), g(1)], c(k)]) }
  }))
}
// the passes after watr: trunc-choice, mask-operands, shift-remainder, unsigned division by intervals
{
  const x = g(0)
  for (const t of ['f64', 'f32']) code(`a rounding chosen by sign as the truncation, ${t} (truncChoice)`, EXACT, truncChoice, [t], t, table(a => {
    for (const cmp of ['lt', 'le', 'gt', 'ge']) for (const [A, B] of [['ceil', 'floor'], ['floor', 'ceil'], ['trunc', 'floor']]) {
      a(`select ${cmp} ${A}/${B}`, ['select', [`${t}.${A}`, x], [`${t}.${B}`, x], [`${t}.${cmp}`, x, [`${t}.const`, 0]]])
      a(`if ${cmp} ${A}/${B}`, ['if', ['result', t], [`${t}.${cmp}`, x, [`${t}.const`, 0]], ['then', [`${t}.${A}`, x]], ['else', [`${t}.${B}`, x]]])
    }
  }), { module: true })
  const ys = [['byte', ['i32.and', g(1), c(255)]], ['load8_u', ['i32.load8_u', c(0)]], ['flag', ['i32.lt_s', g(1), g(2)]], ['shr_u 24', ['i32.shr_u', g(1), c(24)]], ['plain', g(1)], ['const 0x1ff', c(0x1ff)], ['const -1', c(-1)]]
  code('mask operands ((x op y) & M, maskOperands)', EXACT, maskOperands, ['i32', 'i32', 'i32'], 'i32', table(a => {
    for (const op of ['i32.xor', 'i32.or']) for (const M of [255, 65535]) for (const [yn, y] of ys) for (const [zn, z] of ys) { a(`(x ${op} ${yn}) & ${M}`, ['i32.and', [op, x, y], c(M)]); a(`${M} & (${yn} ${op} ${zn})`, ['i32.and', c(M), [op, y, z]]) }
  }), { module: true })
  code('a remainder by a power of two (foldShiftRemainder)', EXACT, foldShiftRemainder, ['i32', 'i32'], 'i32', table(a => {
    for (const sh of ['i32.shr_u', 'i32.shr_s']) for (const k of [1, 8, 24, 31]) {
      a(`${sh} ${k}`, ['i32.sub', x, ['i32.shl', [sh, x, c(k)], c(k)]]); a(`mul ${sh} ${k}`, ['i32.sub', x, ['i32.mul', [sh, x, c(k)], c(2 ** k | 0)]])
      a(`mismatched ${sh} ${k}`, ['i32.sub', x, ['i32.shl', [sh, x, c(k)], c(k - 1)]])
      a(`quotient held ${sh} ${k}`, ['block', ['result', 'i32'], ['local.set', '$q', [sh, x, c(k)]], ['i32.sub', x, ['i32.shl', ['local.get', '$q'], c(k)]]])
      a(`x written between ${sh} ${k}`, ['block', ['result', 'i32'], ['local.set', '$q', [sh, x, c(k)]], ['local.set', '$x0', ['i32.add', x, c(1)]], ['i32.sub', x, ['i32.shl', ['local.get', '$q'], c(k)]]])
    }
  }), { locals: [['local', '$q', 'i32']] })
  const xs = [['x & 0x7fffffff', ['i32.and', x, c(0x7fffffff)]], ['load8_u', ['i32.load8_u', c(0)]], ['shr_u 1', ['i32.shr_u', x, c(1)]], ['plain', x], ['shr_u 32', ['i32.shr_u', x, c(32)]]]
  const ds = [['3', c(3)], ['1', c(1)], ['-3', c(-3)], ['0', c(0)], ['(y & 255) | 1', ['i32.or', ['i32.and', g(1), c(255)], c(1)]], ['plain', g(1)], ['2^31', c(-0x80000000)]]
  code('a division of non-negative words as unsigned (unsignedDivision)', EXACT, unsignedDivision, ['i32', 'i32'], 'i32', table(a => {
    for (const op of ['i32.div_s', 'i32.rem_s']) for (const [xn, X] of xs) for (const [dn, D] of ds) a(`${xn} ${op} ${dn}`, [op, X, D])
  }), { module: true })
  // a checked signed word (or NaN, the element missing) against an integral literal, each side, alone and yielded by a
  // block; a literal of no integer, -0, one past the word and an unsigned word's conversion stay floats
  const read = (conv = 'f64.convert_i32_s') => ['if', ['result', 'f64'], g(0), ['then', [conv, g(1)]], ['else', f('nan')]]
  code('a checked word tested against an integral literal (foldCheckedCompares)', EXACT, foldCheckedCompares, ['i32', 'i32'], 'i32', table(a => {
    for (const op of ['lt', 'le', 'gt', 'ge', 'eq', 'ne']) for (const k of [0, 4, -1, 7, 2147483647, -2147483648, 0.5, -0, 2147483648, NaN]) {
      a(`${op} read ${k}`, [`f64.${op}`, read(), f(k)]); a(`${op} ${k} read`, [`f64.${op}`, f(k), read()])
      a(`${op} block ${k}`, [`f64.${op}`, ['block', ['result', 'f64'], ['nop'], read()], f(k)])
    }
    a('unsigned', ['f64.ge', read('f64.convert_i32_u'), f(4)])
  }), { module: true })
  // the walk's guard facts (optimize/numbering.js CHECKED): what a then arm loaded or stored, read again in an arm of the
  // same test (or a conjunction holding it); not past a store that may reach it, a write of what the test reads, a block a
  // branch leaves before the arm, another test or an else arm, nor a load whose address writes a local. The bodies a fact
  // cannot reach are left as they are
  const T = ['i32.lt_s', g(0), c(5)], A = g(2), B = g(3), t = ['local.get', '$t'], set = (v) => ['local.set', '$t', v]
  const first = ['if', T, ['then', set(['i32.load', A])]], again = (test = T) => ['if', test, ['then', set(['i32.add', t, ['i32.load', A]])]]
  const body = (...s) => ['block', ['result', 'i32'], set(c(0)), ...s, t]
  code('a load under a test that held before (numberValues CHECKED)', EXACT, (fn) => numberValues(fn, CHECKED), ['i32', 'i32', 'addr', 'addr'], 'i32', [
    ['again', body(first, again())],
    ['a conjunction', body(first, again(['i32.and', g(1), T]))],
    ['the arm\'s store', body(['if', T, ['then', ['i32.store', A, g(1)]]], again())],
    ['a float store', body(['if', T, ['then', ['f64.store', A, ['f64.convert_i32_s', g(1)]]]], ['if', T, ['then', set(['i32.trunc_sat_f64_s', ['f64.load', A]])]])],
    ['nested in the arm', body(['if', T, ['then', ['if', g(1), ['then', ['nop']]], set(['i32.load', A])]], again())],
    ['a block of no store between', body(first, ['block', '$b', ['br_if', '$b', g(1)], ['local.set', '$u', c(3)]], again())],
    ['a store between', body(first, ['i32.store', B, c(9)], again())],
    ['the test written between', body(first, ['local.set', '$x0', ['i32.add', g(0), c(1)]], again())],
    ['a branch past the arm', body(['block', '$b', ['br_if', '$b', g(1)], first], again())],
    ['another test', body(first, again(['i32.lt_s', g(0), c(6)]))],
    ['the else arm', body(['if', T, ['then', ['nop']], ['else', set(['i32.load', A])]], again())],
    ['an arm of an inner test', body(['if', T, ['then', ['if', g(1), ['then', set(['i32.load', A])]]]], again())],
    ['an address that writes a local', body(first, ['if', T, ['then', set(['i32.add', t, ['i32.load', ['local.tee', '$u', A]]])]], set(['i32.add', t, ['local.get', '$u']]))],
  ], { locals: [['local', '$t', 'i32'], ['local', '$u', 'i32']] })
}
// select-bits and select-arms (after watr): a float select as an integer one, two arms as one tree over selects
{
  const conds = [['bit', ['i32.and', g(2), c(1)]], ['lt', ['f64.lt', g(0), g(1)]], ['ge', ['f64.ge', g(0), g(1)]], ['ne', ['f64.ne', g(0), g(1)]]]
  const arms = [['x, y', g(0), g(1)], ['y, x', g(1), g(0)], ['x, -x', g(0), ['f64.neg', g(0)]], ['x, 0.5', g(0), f(0.5)], ['-0, y', f(-0), g(1)]]
  for (const simd of [true, false]) code(`a float select by its bits, simd ${simd} (selectBits)`, EXACT, (m) => selectBits(m, { simd }), ['f64', 'f64', 'i32'], 'f64', table(a => {
    for (const [cn, C] of conds) for (const [an, A, B] of arms) a(`${cn} ? ${an}`, ['select', A, B, C])
  }), { module: true, only: [F64, F64.slice(0, 20), [0, 1, 2]] })
  const R = (n) => (rnd() * n) | 0, leaves = [g(0), g(1), f(0.5), f(-0.5), f(0), f(-0), f(3.25)]
  const pair = (d, holes) => {
    if (d === 0 || rnd() < 0.25) { if (rnd() < 0.5 && holes.n < 2) { holes.n++; return [leaves[R(7)], leaves[R(7)]] } const l = leaves[R(7)]; return [l, l] }
    const k = R(6), [a1, b1] = pair(d - 1, holes)
    if (k < 3) { const op = ['f64.add', 'f64.sub', 'f64.mul'][k], [a2, b2] = pair(d - 1, holes); return [[op, a1, a2], [op, b1, b2]] }
    if (k === 3) { const o = ['f64.trunc', 'f64.floor', 'f64.neg', 'f64.abs', 'f64.sqrt'][R(5)]; return [[o, a1], [o, b1]] }
    if (k === 4) { const kk = [0.5, 1, 0, -0][R(4)]; return [['f64.add', a1, f(-kk)], ['f64.sub', b1, f(kk)]] }
    return [['f64.ceil', a1], ['f64.floor', b1]]
  }
  code('two arms as one tree over selects (selectArms)', EXACT, selectArms, ['f64', 'f64'], 'f64', Array.from({ length: 600 }, (_, i) => {
    const [A, B] = pair(3, { n: 0 }), C = [['f64.lt', g(0), f(0)], ['f64.gt', g(0), g(1)], ['i32.and', ['i32.trunc_sat_f64_s', g(1)], c(1)]][R(3)]
    return [`#${i}`, ['if', ['result', 'f64'], C, ['then', A], ['else', B]]]
  }), { module: true, only: [F64.slice(0, 24), F64.slice(0, 24)] })
}
// narrowInts (int-narrow.js): Number arithmetic its intervals show integral as integer arithmetic, a
// test they answer as its answer, a truncation they bound without its guard, an f64 local of integers
// as an integer local. The facts are the pass's own intervals of the function, over random trees of
// words (masked to bound them, or whole), sums, differences, products, selects and tests of them.
for (const words of ['wide', 'add']) {
  const R = (n) => (rnd() * n) | 0
  const leaf = () => [['f64.convert_i32_s', ['i32.and', g(0), c([255, 65535, 7][R(3)])]], ['f64.convert_i32_u', ['i32.shr_u', g(1), c([1, 8, 20][R(3)])]],
    ['f64.convert_i32_s', g(0)], ['f64.convert_i32_s', g(1)], f([0, 1, -1, 3, 1000, 2 ** 31, 2 ** 40][R(7)]), ['local.get', '$a']][R(6)]
  const num = (d) => {
    if (d === 0 || rnd() < 0.25) return leaf()
    const k = R(6), sub = () => num(d - 1)
    return k < 3 ? [['f64.add', 'f64.sub', 'f64.mul'][k], sub(), sub()] : k === 3 ? ['select', sub(), sub(), test(d - 1)]
      : k === 4 ? ['if', ['result', 'f64'], test(d - 1), ['then', sub()], ['else', sub()]] : ['f64.neg', sub()]
  }
  const test = (d) => [['f64.lt', 'f64.ge', 'f64.eq', 'f64.ne'][R(4)], num(Math.min(d, 1)), num(Math.min(d, 1))]
  const tops = [
    (e) => ['block', ['result', 'f64'], ['local.set', '$a', ['f64.convert_i32_s', ['i32.and', g(1), c(1023)]]], e],
    (e) => ['block', ['result', 'i32'], ['local.set', '$a', ['f64.convert_i32_s', ['i32.and', g(1), c(1023)]]], ['i32.wrap_i64', ['i64.trunc_sat_f64_s', e]]],
    (e) => ['block', ['result', 'i32'], ['local.set', '$a', ['f64.convert_i32_s', ['i32.and', g(1), c(1023)]]], ['i32.trunc_sat_f64_s', e]],
    (e) => ['block', ['result', 'i32'], ['local.set', '$a', ['f64.convert_i32_s', ['i32.and', g(1), c(1023)]]], test(2)],
  ]
  tops.forEach((top, t) => code(`integer arithmetic of Numbers, ${['a Number', 'a wide truncation', 'a word truncation', 'a test'][t]}, words ${words} (narrowInts)`, EXACT,
    (fn) => narrowInts(fn, null, true, words), ['i32', 'i32'], t ? 'i32' : 'f64', Array.from({ length: 150 }, (_, i) => [`#${i}`, top(num(3))]),
    { locals: [['local', '$a', 'f64']], only: [I32.slice(0, 30), I32.slice(0, 30)] }))
}
// narrowInts over a number read off memory the emitter bounded (int-narrow.js provenForm): the
// truncation the level's words give it, by the mark it carries (supplied: `wordOf` on the
// truncation, an integer of the word; `numHull` on the operand, a bound, and with `raw` a
// missing value's NaN besides), over inputs inside the mark, with the intervals' plan and
// without one (a `local.get` by index, which int-range.js does not read).
{
  const marked = (t, x, mark) => Object.assign(t, mark.wordOf ? { wordOf: x } : {}), hull = (x, lo, hi, int, raw) => Object.assign(x, { numHull: { lo, hi, int, raw: raw ? x : null } })
  const narrow = (x, mark = {}) => marked(['i32.trunc_sat_f64_s', x], x, mark), low = (x) => ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]
  const NANS = [0x7ff8000000000000n, -0x0008000000000000n, 0x7ff8000100000000n, 0x7ff87fffffffffffn, 0x7ffc000000000123n]
  const kinds = [
    ['a word', 'i32', () => narrow(g(0), { wordOf: true }), [0, -0, 1, -1, 7, -48, 2 ** 31 - 1, -(2 ** 31), 100000].map(bitsOf)],
    ['a bound fraction', 'i32', () => narrow(hull(g(0), -(2 ** 31) - 0.5, 2 ** 31 - 0.25, false)), [0, -0, 0.5, -0.5, 2.75, -7.25, 2 ** 31 - 0.25, -(2 ** 31) - 0.5, 1e9 + 0.5].map(bitsOf)],
    ['a bound integer or a missing value', 'i32', () => narrow(hull(g(0), -(2 ** 31), 2 ** 31 - 1, true, true)), [...[0, -0, 3, -1, 2 ** 31 - 1, -(2 ** 31)].map(bitsOf), ...NANS]],
    ['a bound fraction or a missing value', 'i32', () => narrow(hull(g(0), -100.5, 100.5, false, true)), [...[0, -0, 0.5, -0.5, 99.75, -100.5].map(bitsOf), ...NANS]],
    ['the low word of a bound past the word or a missing value', 'i32', () => low(hull(g(0), -(2 ** 40), 2 ** 45, true, true)), [...[0, 2 ** 40, -(2 ** 40), 2 ** 31, 2 ** 32 + 5, -(2 ** 31) - 1, 2 ** 45].map(bitsOf), ...NANS]],
    ['the 64 bits of a bound fraction', 'i64', () => ['i64.trunc_sat_f64_s', hull(g(0), -(2 ** 50), 2 ** 50, false)], [0, 0.5, -0.5, 2 ** 50, -(2 ** 50), 2 ** 33 + 0.75].map(bitsOf)],
    ['the 64 bits of a bound integer or a missing value', 'i64', () => ['i64.trunc_sat_f64_s', hull(g(0), -(2 ** 50), 2 ** 50, true, true)], [...[0, -0, 2 ** 50, -(2 ** 50), 2 ** 33 + 1].map(bitsOf), ...NANS]],
  ]
  // (the 64-bit truncation is the wide words' own form: it rewrites only under 'add')
  for (const words of ['wide', 'add']) for (const [label, w, tree, only] of kinds) for (const plan of [true, false])
    if (words === 'add' || tree()[0] === 'i32.trunc_sat_f64_s') code(`a truncation of ${label} read off memory, words ${words}${plan ? '' : ', no plan'} (narrowInts)`, EXACT, (fn) => narrowInts(fn, null, true, words), ['f64'], w,
      [[label, plan ? tree() : ['block', ['result', w], ['drop', ['local.get', 0]], tree()]]], { only: [only] })
}
// selectBits' running minimum: a minimum of values of no sign held as an integer, compared unsigned
{
  const steps = (valueOf, init) => {
    const body = [['local.set', '$m', init]]
    for (let i = 0; i < 4; i++) body.push(['local.set', '$d', valueOf(i)], ['local.set', '$m', ['select', ['local.get', '$d'], ['local.get', '$m'], ['f64.lt', ['local.get', '$d'], ['local.get', '$m']]]])
    return ['block', ['result', 'f64'], ...body, ['local.get', '$m']]
  }
  const sq = (i) => ['f64.mul', g(i), g(i)]
  code('a running minimum of values of no sign (selectBits)', EXACT, (m) => selectBits(m, { simd: true }), ['f64', 'f64', 'f64', 'f64'], 'f64', [
    ['squares', steps(sq, f(Infinity))], ['magnitudes', steps((i) => ['f64.abs', g(i)], f(Infinity))], ['sums of squares', steps((i) => ['f64.add', sq(i), sq((i + 1) % 4)], f(Infinity))],
    ['roots of squares', steps((i) => ['f64.sqrt', sq(i)], f(1e300))], ['plain values', steps((i) => g(i), f(Infinity))],
  ], { module: true, locals: [['local', '$m', 'f64'], ['local', '$d', 'f64']], only: [F64, F64.slice(0, 12), F64.slice(0, 12), F64.slice(0, 12)] })
}
// narrowFloat32's locals: an f64 local written only exact f32s and read only by demotions, an f32 local
{
  const P = (i) => ['f64.promote_f32', g(i)]
  const body = (op) => ['block', ['result', 'f32'], ['local.set', '$l0', P(0)], ['local.set', '$l1', [`f64.${op}`, ['local.get', '$l0'], P(1)]], ['f32.demote_f64', ['local.get', '$l1']]]
  code('an f64 local of f32s (narrowFloat32)', NAN, narrowFloat32, ['f32', 'f32'], 'f32', ['add', 'sub', 'mul', 'div'].map(op => [op, body(op)]), { locals: [['local', '$l0', 'f64'], ['local', '$l1', 'f64']] })
}
// narrowFloat32: a float operation on promoted f32s, demoted, as the f32 operation
{
  const P = (i) => ['f64.promote_f32', g(i)]
  code('f32 arithmetic through f64 (narrowFloat32)', NAN, narrowFloat32, ['f32', 'f32'], 'f32', table(a => {
    for (const op of ['add', 'sub', 'mul', 'div', 'min', 'max', 'copysign']) a(op, ['f32.demote_f64', [`f64.${op}`, P(0), P(1)]])
    for (const op of ['sqrt', 'neg', 'abs', 'floor', 'ceil', 'trunc', 'nearest']) a(op, ['f32.demote_f64', [`f64.${op}`, P(0)]])
    for (const op of ['add', 'mul']) for (const k of [0.5, 0.1, 3, 1e39, 16777217, NaN]) a(`${op} ${k}`, ['f32.demote_f64', [`f64.${op}`, P(0), f(k)]])
    for (const o1 of ['add', 'mul', 'div']) for (const o2 of ['add', 'sub']) a(`${o2}(${o1})`, ['f32.demote_f64', [`f64.${o2}`, [`f64.${o1}`, P(0), P(1)], P(0)]])
  }), {})
  code('f32 comparisons through f64 (narrowFloat32)', EXACT, narrowFloat32, ['f32', 'f32'], 'i32', ['eq', 'ne', 'lt', 'gt', 'le', 'ge'].map(op => [op, [`f64.${op}`, P(0), P(1)]]))
}
// stripDeadCanons (nan-canon.js): a NaN's canonicalization dropped where no consumer reads its bits
{
  const L = (n) => ['local.get', n], X = ['f64.reinterpret_i64', g(0)], bits = (e) => ['i64.reinterpret_f64', e]
  const canon = (e, t) => ['block', ['result', 'f64'], ['local.set', t, e], ['select', f('nan'), L(t), ['f64.ne', L(t), L(t)]]]
  const trees = []
  for (const op of ['f64.add', 'f64.mul', 'f64.min']) trees.push([`canon(${op}(canon x, y))`, bits(canon([op, canon(X, '$t1'), g(1)], '$t2'))])
  for (const op of ['f64.neg', 'f64.abs', 'f64.floor']) trees.push([`${op}(canon x)`, bits([op, canon(X, '$t1')])])
  trees.push(['copysign(canon x, y)', bits(['f64.copysign', canon(X, '$t1'), g(1)])], ['lt(canon x, y)', ['i64.extend_i32_u', ['f64.lt', canon(X, '$t1'), g(1)]]],
    ['trunc(canon x)', ['i64.trunc_sat_f64_s', canon(X, '$t1')]], ['through a local', ['block', ['result', 'i64'], ['local.set', '$u', canon(X, '$t1')], bits(canon(['f64.add', L('$u'), g(1)], '$t2'))]])
  code('canonical NaNs no consumer reads (stripDeadCanons)', EXACT, stripDeadCanons, ['box', 'f64'], 'i64', trees,
    { locals: [['local', '$t1', 'f64'], ['local', '$t2', 'f64'], ['local', '$u', 'f64']], only: [[...BOX, BigInt.asIntN(64, 0xfff8000000000001n), 0x7ff4000000000000n], F64.slice(0, 12)] })
}
