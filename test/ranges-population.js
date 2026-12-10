// A population of the interval walk (src/optimize/int-range.js intRanges) on WAT it never saw:
// random functions of i32 and f64 locals, loops that step a counter up or down by 1 to 2^31 - 1
// under signed, unsigned and `ne` tests (at the head, at the foot, of a tee'd or a stepped value),
// bounds a loop moves, loops nested to three with bounds that read the outer counter, conditionals
// with branches to their own label, `br_table`, value-carrying branches out of nested blocks,
// float clamps over NaN, -0 and the infinities, copysign, the guarded remainder the emitter
// writes, and the i32 arithmetic, bit and division operators. Each function is walked in every
// mode `intRanges` takes, then run with every value the walk recorded passed through a host
// check: a value outside its interval (a NaN where none may be, a -0, a fraction of an integer),
// or a value of code the walk calls unreachable, is a failed assertion naming the function, the
// node, the interval and the value.
//
// The walk ends: past 24 rounds it answers nothing. A run ends: each loop's pass takes fuel from a
// global and traps when none is left, and the checks a call makes are counted to a limit, so no
// worker holds a seed. A function with a branch the walk does not follow (on 15f742490 a depth
// label, a conditional's own label) has no intervals and checks nothing.
//
// On 15f742490, with the stretch of its own each way out takes in `exitTo` taken back (a
// `br_table` handed its point's intervals to every label as one, which the first label's join
// wrote: a counter stepped past a table's store read [0, 256] where it took -2147483647), 33 of
// the 120 fail: seeds 1, 4, 6, 11, 14, 17, 18, 20, 25, 27, 33–37, 39, 45–47, 49, 50, 53, 54, 59
// and 60, and the loop-heavy seeds 12–14, 16, 23, 33, 58 and 60.
// JZ_RANGES_SEEDS=<a>-<b> runs those seeds in place of the file's.
import test from 'tst'
import { is } from 'tst/assert.js'
import parseWat from 'watr/parse'
import printWat from 'watr/print'
import compileWat from 'watr/compile'
import { intRanges } from '../src/optimize/int-range.js'
import { findBodyStart } from '../src/ir/control.js'
import { onKernel } from './_matrix.js'

const FUNCS = 64, CALLS = 6, FUEL = 4000, CHECKS = 150000
const isArr = Array.isArray

// ---- the grammar -----------------------------------------------------------------------------
/** Seed `seed`'s functions: [{ name, wat, inputs }]; `loopy` nests loops deeper and oftener. */
const generate = (seed, count, loopy) => {
  let s = (seed * 2654435761 + (loopy ? 97 : 13)) >>> 0 || 1
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296 }
  const pick = a => a[Math.floor(rnd() * a.length)]
  const P = p => rnd() < p
  const ILIT = [0, 1, 2, 3, 5, 7, 8, 15, 16, 31, 100, 255, 256, 1000, 65535, 0x3fffffff, 0x40000000, 0x7ffffff0, 0x7ffffffd, 0x7ffffffe, 0x7fffffff,
    -1, -2, -3, -8, -100, -0x40000000, -0x7ffffffe, -0x7fffffff, -0x80000000]
  const STEP = [1, 1, 1, 2, 3, 4, 7, 8, 100, 0x10000000, 0x40000000, 0x7fffffff, 0x7ffffffe]
  const FLIT = ['0', '-0', '1', '-1', '0.5', '2.5', '10', '-10', '255', '65535', '2147483647', '2147483648', '-2147483649', '4294967296', '1e300', '-1e300',
    'inf', '-inf', 'nan', '9007199254740992', '0x1p52', '-0x1p63', '0x1p63']
  const IL = ['$i', '$j', '$k', '$s', '$t', '$a', '$b'], FL = ['$v', '$w', '$x', '$y']
  const CMPI = ['i32.lt_s', 'i32.le_s', 'i32.gt_s', 'i32.ge_s', 'i32.eq', 'i32.ne', 'i32.lt_u', 'i32.le_u', 'i32.gt_u', 'i32.ge_u']
  const CMPF = ['f64.lt', 'f64.le', 'f64.gt', 'f64.ge', 'f64.eq', 'f64.ne']
  let labels = 0
  const deep = () => P(0.25)
  const ic = () => `(i32.const ${pick(ILIT)})`, fc = () => `(f64.const ${pick(FLIT)})`
  const iv = () => `(local.get ${pick(IL)})`, fv = () => `(local.get ${pick(FL)})`
  const iexp = (d = 0) => {
    if (d > 2 || P(0.3)) return P(0.6) ? iv() : ic()
    switch (Math.floor(rnd() * 16)) {
      case 0: return `(i32.add ${iexp(d + 1)} ${iexp(d + 1)})`
      case 1: return `(i32.sub ${iexp(d + 1)} ${iexp(d + 1)})`
      case 2: return `(i32.mul ${iexp(d + 1)} ${ic()})`
      case 3: return `(i32.and ${iexp(d + 1)} ${pick([ic(), iexp(d + 1)])})`
      case 4: return `(${pick(['i32.or', 'i32.xor'])} ${iexp(d + 1)} ${iexp(d + 1)})`
      case 5: return `(${pick(['i32.shl', 'i32.shr_s', 'i32.shr_u'])} ${iexp(d + 1)} ${pick([ic(), iexp(d + 1)])})`
      case 6: return `(${pick(['i32.rem_s', 'i32.div_s', 'i32.rem_u', 'i32.div_u'])} ${iexp(d + 1)} (i32.or ${iexp(d + 1)} (i32.const 1)))`
      case 7: return `(${pick(['i32.rem_s', 'i32.div_s', 'i32.rem_u', 'i32.div_u'])} ${iexp(d + 1)} (i32.const ${pick([1, 2, 3, 7, 16, 255, 1000, -3, 0x7fffffff, -2])}))`
      case 8: return `(${pick(['i32.trunc_sat_f64_s', 'i32.trunc_sat_f64_u'])} ${fexp(d + 1)})`
      case 9: return P(0.5) ? `(i32.wrap_i64 (i64.trunc_sat_f64_s ${fexp(d + 1)}))` : `(i32.wrap_i64 (${pick(['i64.extend_i32_s', 'i64.extend_i32_u'])} ${iexp(d + 1)}))`
      case 10: return `(select ${iexp(d + 1)} ${iexp(d + 1)} ${cond(d + 1)})`
      case 11: return cond(d + 1)
      case 12: return `(local.tee ${pick(['$t', '$k'])} ${iexp(d + 1)})`
      case 13: return `(${pick(['i32.clz', 'i32.popcnt', 'i32.eqz'])} ${iexp(d + 1)})`
      case 14: return `(i32.load8_u (i32.and ${iexp(d + 1)} (i32.const 1023)))`
      default: { const V = `$V${++labels}`; return `(block ${V} (result i32) (drop (br_if ${V} ${iexp(d + 1)} ${cond(d + 1)})) ${iexp(d + 1)})` }
    }
  }
  const fexp = (d = 0) => {
    if (d > 2 || P(0.3)) return P(0.6) ? fv() : fc()
    switch (Math.floor(rnd() * 12)) {
      case 0: return `(${pick(['f64.add', 'f64.sub', 'f64.mul', 'f64.div', 'f64.min', 'f64.max', 'f64.copysign'])} ${fexp(d + 1)} ${fexp(d + 1)})`
      case 1: return `(${pick(['f64.abs', 'f64.neg', 'f64.sqrt', 'f64.floor', 'f64.ceil', 'f64.trunc', 'f64.nearest'])} ${fexp(d + 1)})`
      case 2: return `(${pick(['f64.convert_i32_s', 'f64.convert_i32_u'])} ${iexp(d + 1)})`
      // (the remainder by a constant the emitter writes under its magnitude test, compile/emit/arithmetic.js)
      case 3: { const x = pick(FL), k = pick([3, 7, 10, 255, 2147483648]); return `(if (result f64) (f64.lt (f64.abs (local.get ${x})) (f64.const 9007199254740992)) (then (f64.copysign (f64.sub (local.get ${x}) (f64.mul (f64.trunc (f64.div (local.get ${x}) (f64.const ${k}))) (f64.const ${k}))) (local.get ${x}))) (else (f64.const nan)))` }
      case 4: return `(select ${fexp(d + 1)} ${fexp(d + 1)} ${cond(d + 1)})`
      case 5: return `(f64.convert_i64_s (i64.extend_i32_s ${iexp(d + 1)}))`
      default: return P(0.5) ? fv() : fc()
    }
  }
  const cond = (d = 0) => {
    const r = Math.floor(rnd() * 6)
    return r < 3 ? `(${pick(CMPI)} ${iexp(d + 1)} ${iexp(d + 1)})` : r < 5 ? `(${pick(CMPF)} ${fexp(d + 1)} ${fexp(d + 1)})` : `(i32.eqz ${iexp(d + 1)})`
  }
  const FUELED = `(global.set $fuel (i32.sub (global.get $fuel) (i32.const 1))) (if (i32.lt_s (global.get $fuel) (i32.const 0)) (then unreachable))`
  const stmts = (d, n = 1 + Math.floor(rnd() * 3)) => Array.from({ length: n }, () => stmt(d)).join(' ')
  const stmt = (d) => {
    if (loopy && d < 3 && P(0.35)) return loop(d)
    switch (Math.floor(rnd() * (d > 2 ? 4 : 11))) {
      case 0: case 1: return `(local.set ${pick(IL)} ${iexp()})`
      case 2: return `(local.set ${pick(FL)} ${fexp()})`
      case 3: {
        const x = pick(FL), k = pick(FLIT), nk = k.startsWith('-') ? k.slice(1) : '-' + k
        return P(0.5) ? `(if (f64.gt (local.get ${x}) (f64.const ${k})) (then (local.set ${x} (f64.const ${k}))) (else (if (f64.lt (local.get ${x}) (f64.const ${nk})) (then (local.set ${x} (f64.const ${nk}))))))`
          : `(local.set $s (i32.add (local.get $s) (i32.trunc_sat_f64_s (local.get ${x}))))`
      }
      case 4: case 5: case 6: return loop(d)
      // (a branch to a conditional's own label, by name or by depth, now and then: a walk that does not
      // follow one answers nothing for the function)
      case 7: { const L = `$I${++labels}`; return deep() ? `(if ${L} ${cond()} (then ${stmts(d + 1)} (br_if ${pick([L, '0'])} ${cond()}) ${stmts(d + 1)}) (else ${stmts(d + 1)} ${P(0.3) ? `(br ${L})` : ''}))`
        : `(if ${cond()} (then ${stmts(d + 1)}) (else ${stmts(d + 1)}))` }
      case 8: { const A = `$A${++labels}`, B = `$B${labels}`; return `(block ${A} (block ${B} (br_table ${B} ${A} ${B} (i32.and ${iexp()} (i32.const 3)))) ${stmts(d + 1)}) ${stmts(d + 1)}` }
      case 9: { const R = `$R${++labels}`; return `(local.set ${pick(IL)} (block ${R} (result i32) (block (result i32) ${stmts(d + 1)} (drop (br_if ${deep() ? '1' : R} ${iexp()} ${cond()})) ${iexp()})))` }
      default: return `(if ${cond()} (then ${stmts(d + 1)}))`
    }
  }
  const loop = (d) => {
    const c = pick(['$i', '$j', '$k']), K = pick(STEP), B = `$B${++labels}`, L = `$L${labels}`
    const bound = pick([ic(), ic(), '(local.get $a)', '(local.get $b)', '(local.get $i)', '(local.get $j)', `(i32.add (local.get $b) (i32.const ${pick([1, -1, 3])}))`])
    const down = P(0.3), step = `(${down ? 'i32.sub' : 'i32.add'} (local.get ${c}) (i32.const ${K}))`
    const rel = down ? pick(['i32.gt_s', 'i32.ge_s', 'i32.gt_u', 'i32.ne']) : pick(['i32.lt_s', 'i32.le_s', 'i32.lt_u', 'i32.le_u', 'i32.ne'])
    const init = `(local.set ${c} ${pick([ic(), '(local.get $a)', '(local.get $i)', '(i32.const 0)'])})`
    const moves = P(0.2) ? `(local.set ${pick(['$a', '$b'])} ${iexp()})` : ''
    const inner = d < (loopy ? 3 : 2) && P(loopy ? 0.6 : 0.4) ? loop(d + 1) : ''
    const body = `${stmts(d + 1)} ${moves} ${inner}`
    switch (Math.floor(rnd() * 4)) {
      case 0: return `${init} (block ${B} (loop ${L} ${FUELED} (br_if ${B} (i32.eqz (${rel} (local.get ${c}) ${bound}))) ${body} (local.set ${c} ${step}) (br ${L})))`
      case 1: return `${init} (loop ${L} ${FUELED} ${body} (br_if ${L} (${rel} (local.tee ${c} ${step}) ${bound})))`
      case 2: return `${init} (block ${B} (loop ${L} ${FUELED} (br_if ${B} (i32.eqz (${rel} ${step} ${bound}))) (local.set ${c} ${step}) ${body} (br ${L})))`
      default: return `${init} (block ${B} (loop ${L} ${FUELED} ${body} (local.set ${c} ${step}) (br_if ${B} (i32.eqz (${rel} (local.get ${c}) ${bound}))) (br ${deep() ? '0' : L})))`
    }
  }
  const IA = [0, 1, -1, 7, 100, 2147483647, -2147483648, 2147483646, -100, 65536, 1073741824]
  const FA = [0, -0, 1, -1, 0.5, 2.5, 1e300, -1e300, Infinity, -Infinity, NaN, 3e9, -7.5, 9007199254740993, 255.9]
  return Array.from({ length: count }, (_, j) => {
    labels = 0
    const wat = `(func $f (export "f") (param $a i32) (param $b i32) (param $x f64) (param $y f64) (result i32) (local $i i32) (local $j i32) (local $k i32) (local $s i32) (local $t i32) (local $v f64) (local $w f64)
    ${stmts(0, 3 + Math.floor(rnd() * 3))}
    (i32.add (local.get $s) (i32.add (local.get $i) (i32.add (local.get $t) (i32.trunc_sat_f64_s (local.get $v))))))`
    return { name: `${loopy ? 'loopy ' : ''}seed ${seed} function ${j}`, wat, inputs: Array.from({ length: CALLS }, () => [pick(IA), pick(IA), pick(FA), pick(FA)]) }
  })
}

// ---- the check -------------------------------------------------------------------------------
// The modes the walk takes beside its four arguments, read off its parameters (`numeric`: an f64
// is a Number, a box NaN; `words`: a word's bound rests at literals first): each combination.
const params = String(intRanges).slice(0, String(intRanges).indexOf(')'))
const MODES = [[], ...(params.includes('words') ? [[false, true]] : []), ...(params.includes('numeric') ? [[true, params.includes('words')]] : []),
  // (`once`: one walk, a loop's head knowing nothing of what it writes)
  ...(params.includes('once') ? [[true, true, false, true]] : [])]
const CMP = /\.(eqz?|ne|[lg][te](_[su])?)$/
// (the type a node leaves: a wasm operator's prefix, or i32 of a test; none of a store or an f32)
const typeOf = (n, locals) => {
  if (n[0] === 'local.get' || n[0] === 'local.tee') return locals.get(n[1])
  const m = typeof n[0] === 'string' && /^(i32|i64|f64)\./.exec(n[0])
  return !m || n[0].includes('.store') ? null : CMP.test(n[0]) ? 'i32' : m[1]
}
const UNREACHED = 'unreached'
const holds = (v, r, type) => {
  if (r === UNREACHED) return false
  if (!r || r.of) return true
  if (type === 'i64') v = Number(v)
  if (Number.isNaN(v)) return !!r.nan
  if (Object.is(v, -0) && !r.nz) return false
  if (!(v >= r.lo && v <= r.hi)) return false
  return !r.int || Number.isInteger(v) || (Math.abs(v) === Infinity && (r.lo === -Infinity || r.hi === Infinity))
}
const shown = v => typeof v === 'bigint' ? `${v}n` : Object.is(v, -0) ? '-0' : String(v)

/** The intervals `intRanges` records for function `c` in `mode`, against the values it takes: the violations. */
const violations = (c, mode) => {
  const fn = parseWat(`(module ${c.wat})`).find(n => isArr(n) && n[0] === 'func')
  const start = findBodyStart(fn), locals = new Map()
  for (let i = 2; i < start; i++) if (isArr(fn[i]) && (fn[i][0] === 'param' || fn[i][0] === 'local')) locals.set(fn[i][1], fn[i][2])
  const facts = intRanges(fn, start, null, null, ...mode)
  if (!facts) return []
  // every value node the walk recorded, or that it calls unreachable, passes through the host's check
  const table = []
  const wrap = (n, parent, at) => {
    if (!isArr(n)) return n
    const out = [n[0]]
    for (let i = 1; i < n.length; i++) out.push(wrap(n[i], n[0], i))
    const type = typeOf(n, locals)
    if (!type || n[0] === 'local.set' || n[0].endsWith('.const')) return out
    const r = facts.av.has(n) ? facts.av.get(n) : UNREACHED
    if (r === null) return out
    table.push({ r, type, node: printWat(n).replace(/\s+/g, ' ').slice(0, 160) })
    return ['call', `$check_${type}`, ['i32.const', String(table.length - 1)], out]
  }
  const body = fn.slice(start).map(n => wrap(n, 'func', 0))
  const module = ['module', ...['i32', 'i64', 'f64'].map(t => ['import', '"h"', `"${t}"`, ['func', `$check_${t}`, ['param', 'i32', t], ['result', t]]]),
    ['memory', '1'], ['global', '$fuel', ['export', '"fuel"'], ['mut', 'i32'], ['i32.const', '0']], [...fn.slice(0, start), ...body]]
  const found = new Map()
  let checks = 0
  const check = type => (id, v) => {
    if (++checks > CHECKS) throw new Error('checks')
    const e = table[id]
    if (!found.has(id) && !holds(v, e.r, type)) found.set(id, `${e.node}: ${e.r === UNREACHED ? 'the walk calls it unreachable' : `[${e.r.lo}, ${e.r.hi}]${e.r.int ? ' integer' : ''}${e.r.nan ? ' or NaN' : ''}${e.r.nz ? ' or -0' : ''}`}, the run takes ${shown(v)}`)
    return v
  }
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(compileWat(printWat(module))), { h: { i32: check('i32'), i64: check('i64'), f64: check('f64') } })
  for (const args of c.inputs) {
    exports.fuel.value = FUEL
    checks = 0
    try { exports.f(...args) } catch (e) { if (!(e instanceof WebAssembly.RuntimeError) && e.message !== 'checks') throw e }
  }
  return [...found.values()].map(v => `${c.name}, mode ${JSON.stringify(mode)}: ${v}`)
}

const run = (label, funcs) => {
  if (onKernel()) return
  const bad = []
  for (const c of funcs) for (const mode of MODES) bad.push(...violations(c, mode))
  is(bad.length, 0, `${label}: ${funcs.length} functions, ${MODES.length} modes${bad.length ? `, ${bad.length} values outside their intervals; the first:\n` + bad.slice(0, 3).join('\n') + '\n' + funcs.find(c => bad[0].startsWith(c.name + ','))?.wat : ''}`)
}

const RANGE = process.env.JZ_RANGES_SEEDS?.match(/^(\d+)-(\d+)$/)
const SEEDS = RANGE ? Array.from({ length: Math.max(0, RANGE[2] - RANGE[1] + 1) }, (_, i) => Number(RANGE[1]) + i) : Array.from({ length: 60 }, (_, i) => i + 1)
for (const seed of SEEDS) for (const loopy of [false, true])
  test(`ranges population: ${loopy ? 'loop-heavy ' : ''}seed ${seed}, ${FUNCS} functions, each value within the interval the walk recorded`,
    () => run(`${loopy ? 'loop-heavy ' : ''}seed ${seed}`, generate(seed, FUNCS, loopy)))

export { generate, violations }
