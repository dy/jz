/**
 * A loop indexing by numbers the program cannot prove integers runs, when
 * they are integers, as a copy that names each of them afresh from its int32.
 *
 * A ring buffer's cursor read back from its state record (`let p = st.p`), a
 * tap count from a parameter (`N = params.taps || 65`): a number of unknown
 * integrality, so every `buf[idx]` converts it and tests the conversion,
 * `idx - 1` and `(p + 1) % N` stay float arithmetic, and `%` a call. The
 * same loop over names written from `x | 0` gets what a counter written from
 * literals gets: i32 arithmetic and a whole index. Where each such name holds
 * an int32 (`x === (x | 0)`, and not -0: no NaN, fraction or value past 2^31), a
 * copy of the loop runs over fresh names `let x$ = x | 0`, equal to the
 * originals, and the originals take what the copy wrote after it; the loop
 * itself is the other arm. The values, and so what the program does, are
 * the same in both.
 *
 * The names: those whose values reach an element index in the loop through
 * sums, differences, products, remainders, conditionals and bitwise operators, directly
 * (`buf[p]`) or through a name the loop writes (`idx = p`, `idx = idx === 0 ?
 * N - 1 : idx - 1`), and that the loop reads from before it: locals of the
 * function (a parameter or a declaration outside the loop) no closure names.
 * A loop with a closure, a label or a suspension in it is left alone, and one
 * too large to copy twice, and one a `try` guards: a throw from the copy
 * would leave the handler reading the originals, never what the copy wrote.
 *
 * A number of unknown kind is the same case one step earlier: a filter state
 * read back from storage of mixed kinds (`let z1 = s[0]`, `s` a Float64Array
 * or a plain list), a field of a record the summary lost. Every `+` of it
 * asks whether it is a string, and every name it reaches through the loop's
 * writes asks too. Where the loop carries such a name and reads it as a
 * number (an operand of arithmetic or a comparison), writing it only with
 * numbers where its names are numbers, the copy runs where each holds a
 * Number (`typeof x === 'number'`) over fresh names read from the originals,
 * which the guard holds to Numbers: its sums add.
 *
 * So does storage that may be missing: a field of state added on first use
 * (`let keys = state.keys`, a Float64Array or undefined as far as the summary
 * knows) that the loop reads through (`keys[i]`, `keys.length`) and never
 * assigns, or a record it only reads fields of. Every access tests it; where
 * each is present (`x != null`), the copy's fresh names are the storage alone.
 *
 * A cursor the loop steps up by literals (`j++` per pixel, `si = si + 1`),
 * resetting it to a literal or not, advances over the loop by at most its trips
 * times one run's steps: where its entry plus that fits i32, the copy steps its
 * own word. A ring (`qHead++; if (qHead >= QN) qHead = 0`) stays below its bound
 * whatever the trips. A loop under a literal bound counts its trips without a
 * guard of the bound, and a cursor entering from a literal, from the hull a
 * copy just before left it in, or from a declaration of the counters of the
 * loops around it (`let x = sx`, an inlined call's argument, `sx` a `for` counter
 * its loop alone steps: an int32 within the counter's range, never -0) needs no
 * test: such a copy stands alone. A module
 * binding the loop steps, where the loop runs no user code and nothing in it can
 * throw, is a cursor too: the copy steps its word and stores it back after
 * (one the loop resets before every step of it is its scratch, not a cursor:
 * its entry value, perhaps undefined, is never stepped and gets no test).
 * A cursor entering from no literal (`let r = off[g]`, a stream position), or
 * from one under a bound of no int32 hull (`out[o++] = v` under `i < n`, n a
 * Number: the loop as written runs any count of times, so the emitter holds
 * no word of it), counts a step inside a statement's expression too (`const
 * f = stream[r++]`): the copy moves it after the statement, as a step of the
 * word. A cursor stepped by expressions with a literal hull, up or down (`x =
 * x + d` over a byte `d`, `x = (f & 16) ? x + d : x - d`, a 16-bit `x + (w <<
 * 16 >> 16)`), advances over
 * one run by the sum of its steps' hulls, one in an arm of an `if` from zero
 * to its step (the arm runs or not): where its entry plus the least and the
 * most of that, times the trips, fit i32, the copy steps its word, the guard
 * testing both ends (a square-tracing walk's `x++`/`x--` under a literal step
 * count: a word of the copy, the loop as written beside it); a literal
 * entry under literal trips needs no copy, the emitter proves such ends itself.
 * A while's counter stepped inside an index (`flags[p++] = f`) and again in a
 * nested run over a byte (`while (rep > 0) { flags[p++] = f; rep-- }`) advances
 * by at most 256 a round: the guard holds the bound below the word's top by
 * that, the copy's counter is a word stepped as wraps, and the stream cursor
 * beside it a word with its budget over the rounds.
 *
 * A counter tested at the offset of a name the loop only reads (`i + lag < n`,
 * `taps + i <= n`, a lag, a delay or a tap count given) is tested against the
 * bound rounded as for the counter alone less the name (`i < ceil(n) - lag`),
 * a word declared before the copy: where the name is an int32, the sum is an
 * integer, and an integer is below n where it is below ceil(n), so the test
 * is exact while the difference is a word, which the guard tests after
 * holding both to Numbers. The name is a word of the copy by its own test (a
 * fraction, -0 or NaN as the offset takes the loop as written), or one by
 * construction; a bound that is an int32 as written (a length, `m | 0`) is not
 * rounded, and two int32s whose difference the emitter holds within the word
 * take no copy.
 *
 * A while counting down (`while (x > n)`, every write of x a decrement, one
 * every time round) is the mirror of one counting up: its counter lies between
 * the bound and its entry, and the guard holds the bound above the word's
 * floor by the loop's descent, so no step of the copy's word wraps. A bound
 * that is a word as written (`n | 0`, a literal) bounds a counter entering
 * from no literal the same way: the counter's own test is the guard, as where
 * a walk to an end tested by equality left the loop under `<` or `>`
 * (plan/counted-loops.js unitWalks; fannkuch's count down to 1 and its carry
 * up to `n`).
 *
 * A cursor stepped inside a nested loop is the copy's whatever its entry and the
 * trips (the emitter's own cursor proofs read the loop's body alone): a loop
 * entered under the round's own test (`for (b < 8 && ip < n)` under `while (ip <
 * n)`) runs at least once, so a rise of at least one in it is the round's, and
 * the while has its trips; a guard `x >= K` floors a step by `x` at K. A nested
 * loop's trips a name of the loop's cannot give (`for (k < len)` over a round's
 * own `len`) come from the round's advance budget, which reads the count off the
 * round's declarations (a code's field, `(code & 15) + 3`) and an inner version
 * as its loop as written. LZ's compressor and inflater step their output
 * cursors so; the copies run them in words.
 *
 * A derived integer the loop declares once from the counter and from names the
 * guard holds to int32s (`rowC = y * w`, `c = rowC + x`, `xW = x === 0 ? w - 1 :
 * x - 1`), reaching an element index, is a word of the copy where its hull over
 * the loop fits i32; so is an index with a product in it (`hmap[yi * W + xi]`),
 * and an element of an integer typed array at an index the guard proves within
 * its length. A walk of the body in order keeps each name's hull: a test refines
 * its arm, an arm that leaves its sequel with the negation, a conditional
 * assignment joins its arms, a rounding (`Math.floor(fx)`) is an integer where a
 * hull holds it finite. A float the walk holds within a hull (`ysf = y + offY`
 * clamped into [0, H - 1]) truncates to a word within the hull's ends (`ysf |
 * 0`), its stable names held to Numbers; a name visibly a fraction (`lpy /
 * adx`, `0.95`, a float element, a parameter a call passes one) is never held
 * to an int32. An end at the type's extreme (any int32 element, a bit
 * operation's result) stands for no bound: moved by a name it opens, and the
 * hull is none, rather than guarded by a test that holds for a width at most
 * zero and leaves the loop as written, cold. The guard tests every hull's ends
 * and every product's; the copy writes each product as an `imul`, exact
 * there. An index whose hull reaches the extreme (`(row + xi) << 2`) is no
 * element of the proof: a test of it against the length would hold on no run.
 * The typed-bounds versioning then reads an affine index of words, and
 * proves a word of the copy in range, which narrows its arithmetic.
 *
 * A parameter every call of the program's own passes an integer of no name,
 * or an immutable integer module binding (`hblur(img, tmp, W, H, R)` under
 * `const W = 512`), is an integer already; so is a local every write of which
 * selects among such (`r < w ? r : w`, a peel's segment end), which the emitter
 * holds to an int32 as written. A loop under a bound of that kind takes no
 * copy for it: the copy would guard what the emitter proves, and leave the
 * loop as written cold beside it. A sum or difference of integers the emitter
 * may widen, so a bound of one still takes the copy's word.
 *
 * A walk over links (`let j = head[c]; while (j >= 0) { … j = next[j] }` over
 * int32 arrays, the name dead after the loop) is a word of the copy too: every
 * write of it is an integer or a miss, undefined, which ends the walk as
 * written; the copy reads a missed link as -1 and ends there alike.
 *
 * An inner version whose names are int32s of the copy (its words, cursors and
 * guarded names, a name within a hull the guard tests) needs no test of them:
 * the copy holds its fast arm alone, each such alias declared from its name's
 * word (the name's own representation may be wider). A test of its own over
 * what this loop varies (a product of the counter, `py * W + W - 1 <= 2^31 -
 * 1`) is tested at the counter's ends in this guard, and only what no hull
 * answers stays inside. A loop's size counts each inner version as its loop as
 * written.
 *
 * A sum or difference of int32s no hull holds within int32 (`up + 1` over an
 * int32 element, a DP row's cell; `diag + (… ? 0 : 1)` over a name every write
 * of which is an element) is a word of the copy under a test of its wide side
 * before the statement: where the result would leave the word (`up >
 * 2147483646`), the copy leaves for the loop as written, resumed at the copy's
 * counter over the names the copy wrote (a bail, as a JIT deoptimizes), and
 * under the test the sum is exact in the word (`(up + 1) | 0`). The round runs
 * nothing before the test it could not run again: no call but math, no store,
 * no write of a name declared outside, no loop, no user conversion; the
 * statement nothing before the sum but reads. The test reads the wide side as
 * a name (an element read hoists to a declaration before the statement)
 * against the narrow side's literal hull (a literal's, an element's, a mask's or
 * a shift's), within half a word; two wide sides have no such test. The
 * recurrence pairs (loop-recurrence.js) are made after, of the copy: a test in
 * the second cell saves the counter one on.
 *
 * A wide side that is a name a round hands the next (`diag`, written `diag =
 * up` each round; a recurrence's cell, carried in a scalar before this pass
 * reads the loop) takes no test a round where a seed holds it: the ends the
 * sum takes it within, tested once where the loop is entered, and held by
 * every round, which the walk shows by the name's hull where each round ends
 * (the end of the body, every `continue`) under that seed at its start. A
 * tested name lies within its test's ends for the rest of the round, so `diag
 * = up` past the test of `up` hands on a word the next round's `diag + 1`
 * takes. Where a round leaves a seeded name a little past its seed (`left =
 * m`, `m` the least of `up + 1` and two more, one over what `left + 1` takes),
 * the tests of wide sides stand that much inside the word (`up > 2147483645`)
 * and the walk shows the seeds again; a name no reading holds to a seed is
 * tested each round. A DP row's cell so tests one sum of its three.
 *
 * An integer a while writes itself by other than literal steps (rfft's
 * strides: `ix = 2 * (id - 1)`, `id *= 4`, `i0 += id`), of unknown size as
 * written and reaching an index, has no proof of its width: it grows until a
 * test of another name stops it, and for some inputs it does leave the word.
 * The copy holds it as a word while it lies in a box, [0, 2^k - 1], with the
 * names it is computed from and those the loop's indices and tests read
 * without writing them, the bound among them, in the box too: each an int32
 * of the copy, tested once. A test at each head where a round can carry a
 * held name out of the box (`if (id > 2^k - 1) { bail = 1; break }`), none on
 * the side the loop's own test bounds, one at entry where every write of the
 * round keeps it in: the interval proof of the copy's round under those tests
 * (type/interval-proof.js, the walk the emitter's analysis runs) shows each
 * write of a held name a word, so the copy takes it as one (`| 0`, the
 * identity there), k the widest for which it does, inner loops included.
 * Where a head's test fails, the copy leaves for the loop as written at that
 * head, over the names it wrote back: a head is a state both forms share, and
 * the loop's test, pure, runs there once either way. A name the loop reads and
 * does not write is tested into the box once and read as its own value
 * elsewhere: `y * W` under `y < H` is tested as `W * min(n - 1, H - 1)`, not as
 * the box's top times a name, which no ordinary value passes.
 * The box is a tier above what the planner builds with no box, never in its
 * place. A loop with a box, or with an inner version that has one, is built
 * twice, with no box and with the boxes. Where both build a copy, the box's
 * guard selects its own and the other arm is the copy with no box, one cold
 * loop below both: the loop as written past the guards, which runs where the
 * other guard fails and resumes where the box's copy left (a `for` with an
 * init keeps a resumption of its own: the loop as written would run the init
 * again). Where only the box builds one, the loop past its guard stands as the
 * planner with no box leaves it, not cold, its inner copies in place: where
 * the box's guard fails, the loop runs as with no box. An enclosing loop reads
 * an inner box the same two ways, and a head read in another form (a `for`
 * over several counters, a negated test) with no box.
 * A name of the box read as written is tested for -0 where a write of it may
 * be one: the proof reads the names of the box as no -0. A length read as
 * written is a count of an array, a string or a typed array alone: another
 * receiver's is what it holds, `{ length: 2.5 }`'s a fraction. A loop that runs
 * user code takes no box, nor one whose integers the program holds within
 * 2^52 as written (`child = 2 * i + 1` under `child < n` over a length:
 * optimize/int-narrow.js carries those as they are).
 *
 * A closure's loops are versioned in its own body, its parameters and
 * declarations its locals: the callback a factory returns runs the per-frame
 * loops.
 *
 * @module compile/plan/integral-loops
 */
import { ctx, getFactStore } from '../../ctx.js'
import { frameNode } from '../../function.js'
import { includeModule } from '../../autoload.js'
import { T, I32_MIN, I32_MAX, MUTATE_OPS, FLIPPED, NEGATED, TRY, TYPEOF, REFS_THROUGH_ARROWS, numberGuard, some, walkAst, cloneNode, extractParams, collectParamName, collectAssignedNames, isReassigned, callArgs, refsName, nodeKey, nodeEqual, callNode, alwaysLeaves, isArgList } from '../../ast.js'
import { freshId } from '../../ir.js'
import { cloneWithSubst } from '../../type.js'
import { collectBindings, nodeSize, landing } from './common.js'
import { SOURCE_FULL, kernelLoop } from '../../growth.js'
import { occursOutside } from './counted-loops.js'
import { closureCensus } from '../loop-model.js'
import { isExported } from '../func-exports.js'
import { constIntExpr, counterInit, forCounterRange, intExprRange, int32, nameShift } from '../../static.js'
import { isExactDivision, markExactDivisions, scanIntervalIdx } from '../../type/interval-proof.js'
import { repOfGlobal } from '../../reps.js'
import { enterActiveFunction, restoreActiveFunction } from '../active-function.js'
import { nrWord } from '../../summary/num-range.js'
import { MAX_SMALL_FOR_UNROLL } from '../../type/loop-unroll.js'
import { maxAdvanceBudget, minAdvanceBudget, maxMovementBudget } from '../../type/canonical-bounds.js'
import { runsImplicitly, runsCode, pureMath } from '../../evaluation-effects.js'
import { K, core, hasTag, tagOf, NUMBER } from '../../summary/kind.js'
import { viewThrough } from '../../summary/query.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'

const LOOPS = new Set(['for', 'while'])
const CLOSED = new Set(['+', '-', '*', '%', 'u-'])
const BITWISE = new Set(['|', '&', '^', '<<', '>>', '>>>', '~'])
const STEPS = new Set(['+=', '-=', '*=', '%='])
const MAX_SIZE = 800
// how far inside the word's ends a tested sum is held for a carried name's seed, and the readings of a loop the seeds take
const MAX_SLACK = 2 ** 16, MAX_SEED_TRIES = 4

/** Whether `e` is an integer wherever the names in it are (an int32 result, an
 *  integer literal, a length, an element of an integer typed array by
 *  `intArray`, and sums, differences, products, remainders and conditionals
 *  of them); its names go to `out`. */
const integral = (e, out, intArray = NO_ARRAY) => {
  if (typeof e === 'string') { out.add(e); return true }
  if (!Array.isArray(e)) return false
  const op = e[0]
  if (op == null) return typeof e[1] === 'number' && Number.isInteger(e[1])
  if (BITWISE.has(op) || (op === '.' && e[2] === 'length')) return true
  if (op === '[]' && e.length === 3 && intArray(e[1])) return true
  if (op === '()' && e.length === 2) return integral(e[1], out, intArray)
  if (op === '?:') { const a = integral(e[2], out, intArray), b = integral(e[3], out, intArray); return a && b }
  // a quotient under a test of its remainder (`if (srcIdx % up === 0) xi = srcIdx / up`) is exact: an integer of integers
  if (op === '/' && e.length === 3 && isExactDivision(e)) { const a = integral(e[1], out, intArray), b = integral(e[2], out, intArray); return a && b }
  if (!CLOSED.has(op)) return false
  let all = true
  for (let i = 1; i < e.length; i++) if (!integral(e[i], out, intArray)) all = false
  return all
}
const NO_ARRAY = () => false
/** Whether an integer by `integral` holds a remainder by a divisor `nonzero` does not
 *  hold away from zero: NaN there, where a bit operation does not take it to a word. */
const remainsNaN = (e, nonzero) => Array.isArray(e) && e[0] != null && !BITWISE.has(e[0]) && e[0] !== '.' && e[0] !== '[]' &&
  (e[0] === '%' && e.length === 3 && !nonzero(e[2]) || e.some((c, i) => i > (e[0] === '?:' ? 1 : 0) && remainsNaN(c, nonzero)))
/** The ends an integer a call hands lies between, read off the argument as written (`integral`
 *  of immutable integer module bindings), or null where it names none: a literal, a module
 *  constant, a bit operation (a word; a mask or an unsigned shift by a literal its own), a
 *  length, a selection, and sums, differences and products of such (a product of none below
 *  zero: no -0). A parameter is a word where every call's ends are inside one; `(n | 0) - 1`
 *  leaves it by one, and the parameter stays a float. */
const handedHull = (e) => {
  const c = constIntExpr(e)
  if (c != null) return Object.is(c, -0) ? null : [c, c]
  if (typeof e === 'string') { const v = ctx.scope.globals.get(e)?.init; return Number.isInteger(v) && !Object.is(v, -0) ? [v, v] : null }
  if (!Array.isArray(e)) return null
  const op = e[0]
  if (op === '()' && e.length === 2) return handedHull(e[1])
  if (op === '.' && e[2] === 'length') return [0, I32_MAX]
  if (op === '>>>') return isLitShift(e) ? [0, 2 ** (32 - (int32(e[2][1]) & 31)) - 1] : null
  if (op === '&' && e.length === 3) { const m = constIntExpr(e[1]) ?? constIntExpr(e[2]); if (m != null && m >= 0) return [0, m] }
  if (BITWISE.has(op)) return [I32_MIN, I32_MAX]
  if (e.length !== (op === '?:' ? 4 : 3)) return null
  const a = handedHull(e[e.length - 2]), b = a && handedHull(e[e.length - 1])
  if (!b) return null
  return op === '?:' ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])]
    : op === '+' ? [a[0] + b[0], a[1] + b[1]]
    : op === '-' ? [a[0] - b[1], a[1] - b[0]]
    : op === '*' && a[0] >= 0 && b[0] >= 0 ? [a[0] * b[0], a[1] * b[1]]
    : null
}
/** The name a counter's test adds to it (`i + lag`, `lag + i`) and the counter's place in the sum, or null. */
const offsetName = (e, counter) => !Array.isArray(e) || e[0] !== '+' || e.length !== 3 ? null
  : e[1] === counter && typeof e[2] === 'string' && e[2] !== counter ? { name: e[2], at: 1 }
  : e[2] === counter && typeof e[1] === 'string' ? { name: e[1], at: 2 } : null
/** The names a bound made of names and literals by sums, differences and
 *  products reads (`h - 1`, `2 * n`), or null for any other expression: with
 *  each name a Number, it runs no user code. */
const boundTerms = (e, out = []) => {
  if (typeof e === 'string') { out.push(e); return out }
  if (!Array.isArray(e)) return null
  if (e[0] == null) return typeof e[1] === 'number' ? out : null
  if (e[0] === '()' && e.length === 2) return boundTerms(e[1], out)
  if ((e[0] === '+' || e[0] === '-' || e[0] === '*') && e.length === 3) return boundTerms(e[1], out) && boundTerms(e[2], out)
  return null
}
const INT_ELEMENTS = /^(Int8|Uint8|Uint8Clamped|Int16|Uint16|Int32|Uint32)Array$/
// the hull of an element of each integer typed array whose every value is an int32
const ROUNDINGS = new Set(['math.floor', 'math.ceil', 'math.round', 'math.trunc'])
// (a Math function of literals by name, each dispatched in place: jz holds no Math object to index)
const mathOf = (name, a) => name === 'math.floor' ? Math.floor(a[0]) : name === 'math.ceil' ? Math.ceil(a[0]) : name === 'math.round' ? Math.round(a[0]) : name === 'math.trunc' ? Math.trunc(a[0])
  : name === 'math.abs' ? Math.abs(a[0]) : name === 'math.min' ? Math.min(...a) : name === 'math.max' ? Math.max(...a) : null
// what is a fraction for most of its domain: a quotient, a root, a transcendental
const FRACTIONAL = new Set(['math.sqrt', 'math.cbrt', 'math.sin', 'math.cos', 'math.tan', 'math.asin', 'math.acos', 'math.atan', 'math.atan2', 'math.sinh', 'math.cosh', 'math.tanh',
  'math.asinh', 'math.acosh', 'math.atanh', 'math.exp', 'math.expm1', 'math.log', 'math.log2', 'math.log10', 'math.log1p', 'math.pow', 'math.hypot', 'math.random'])
const ELEMENT_RANGES = { Int8Array: [-128, 127], Uint8Array: [0, 255], Uint8ClampedArray: [0, 255], Int16Array: [-32768, 32767], Uint16Array: [0, 65535], Int32Array: [-2147483648, 2147483647] }

/** The values the writes in `node` store, by name (`++`'s is integral), null
 *  for a value it cannot name: one walk answers every name's question. */
const writesIn = (node) => {
  const out = new Map()
  const add = (name, v) => { const l = out.get(name); if (l) l.push(v); else out.set(name, [v]) }
  walkAst(node, { enter: (n, parent) => {
    if (n[0] === '=>') return false
    if (n[0] === 'let' || n[0] === 'const') { for (let i = 1; i < n.length; i++) { const d = n[i]; if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') add(d[1], d[2]) } return }
    if (parent?.[0] === 'let' || parent?.[0] === 'const') return
    if (typeof n[1] !== 'string' || !MUTATE_OPS.has(n[0])) return
    // (`w %= len` as its remainder: NaN where the divisor is zero, whatever the name held)
    add(n[1], n[0] === '=' ? n[2] : n[0] === '%=' ? ['%', n[1], n[2]] : STEPS.has(n[0]) ? n[2] : n[0] === '++' || n[0] === '--' || n[0] === '+1' || n[0] === '-1' ? [null, 1] : BITWISE.has(n[0].slice(0, -1)) ? [null, 0] : null)
  } })
  return out
}
const NO_WRITES = []
/** The writes in `root` that run ahead of `loop` in it: none of another arm of a choice around it, or of what stands after. */
const writesAhead = (root, loop) => {
  const ahead = [';'], walk = (n) => {
    if (n === loop) return true
    if (!Array.isArray(n) || !some(n, m => m === loop)) { ahead.push(n); return false }
    const arms = n[0] === 'if' || n[0] === '?:' ? n.slice(1).filter((c, i) => i === 0 || c === loop || some(c, m => m === loop)) : n.slice(1)
    return arms.some(walk)
  }
  walk(root)
  return writesIn(ahead)
}

const COUNTS = new Set(['++', '--', '+1', '-1'])
/** The literal `name` is stepped up by in `n` (`c++`, `c += k`, `c = c + k`, k ≥ 0), or null. */
const litStep = (n, name) => {
  if (!Array.isArray(n) || n[1] !== name) return null
  if (n[0] === '++' || n[0] === '+1') return 1
  const k = n[0] === '+=' ? n[2] : n[0] === '=' && Array.isArray(n[2]) && n[2][0] === '+' && n[2].length === 3 ? n[2][1] === name ? n[2][2] : n[2][2] === name ? n[2][1] : null : null
  return Array.isArray(k) && k[0] == null && Number.isInteger(k[1]) && k[1] >= 0 ? k[1] : null
}
/** Whether the operand `i` of `n` stands as a statement, its value dropped. */
const stands = (n, i, stood) => n[0] === ';' || n[0] === '{}' || n[0] === 'if' && i > 1 || n[0] === 'for' && i !== 2 || n[0] === 'while' && i === 2 || n[0] === ',' && (stood || i < n.length - 1)
/** Whether anything in `n` reads `name` but its steps by a literal that stand as statements (`xs[r++]` reads what it
 *  steps): a count read past the loop alone is no index of it. */
const readWithin = (n, name, stood = true) => n === name || Array.isArray(n) && n[0] != null && n[0] !== 'str' &&
  !(stood && litStep(n[0] === 'postfix' ? n[1] : n, name) != null) && n.some((c, i) => i > 0 && readWithin(c, name, stands(n, i, stood)))
/** The int32 literal `n` assigns to `name` (`si = 0`, a ring counter's reset), or null. */
const litReset = (n, name) => Array.isArray(n) && n[0] === '=' && n[1] === name && Array.isArray(n[2]) && n[2][0] == null &&
  Number.isInteger(n[2][1]) && Math.abs(n[2][1]) <= 0x7fffffff && !Object.is(n[2][1], -0) ? n[2][1] : null
/** Whether a step of `name` in `node` advances its entry value: one no reset of it
 *  (`qt = 0`) comes before in the same run (`qt = 0; q[qt] = s; qt++` in a loop
 *  whose other rounds leave `qt` alone steps nothing the loop enters with). */
const entryStepped = (node, name, reset = false) => {
  if (!Array.isArray(node) || node[0] === '=>') return false
  if (node[0] === 'postfix') return entryStepped(node[1], name, reset)
  if (node[0] === ';' || node[0] === '{}') {
    let r = reset
    for (let i = 1; i < node.length; i++) { const st = node[i]?.[0] === 'postfix' ? node[i][1] : node[i]; if (entryStepped(st, name, r)) return true; if (litReset(st, name) != null) r = true }
    return false
  }
  if (litStep(node, name) != null) return !reset
  if (litReset(node, name) != null) return false
  for (let i = 1; i < node.length; i++) if (entryStepped(node[i], name, reset)) return true
  return false
}
const BOUND_TESTS = new Set(['<', '<=', '>', '>='])
const ALL_LOOPS = new Set(['for', 'while', 'do', 'for-in', 'for-of'])
const LEAVES = new Set(['break', 'continue', 'return', 'throw'])

/** `e | 0` where a version's guard holds `e` inside a word: the number it was (summary/index.js `rises`). */
const sameWord = (e) => { const word = ['|', e, [null, 0]]; word.guarded = true; return word }

const CHOICES = new Set(['&&', '||', '??', '?:'])
/** Every step of a word of `root`, a loop's copy (`words`: names it holds int32s in, each step inside the word by the
 *  copy's guard), as the word's own assignment, `w = (w + k) | 0`: the analyses read a word off it.
 *  A statement that is a step (`stepped`) is that assignment. A literal step inside a statement follows it where every
 *  run of the statement takes it, what the statement reads of the word from there on being the word and the step:
 *  `b[i++] = i` is `b[i] = i + 1; i = (i + 1) | 0`. One that some runs pass by (an arm of a choice, the right of a
 *  logical operator), or that no statement follows (a nested loop's test, a value returned, a `try`'s own list, which
 *  a throw may leave anywhere), is the assignment where it stands. The steps of an `if`'s test follow the `if` where
 *  neither arm reads the word nor leaves, and open both its arms otherwise. Those of a `for`'s head, which runs once,
 *  stand ahead of the loop: `for (let j = 0, v = r++; …)` is `r = (r + 1) | 0; for (let j = 0, v = r - 1; …)`. The
 *  statements `root`'s own head leaves so are the answer. */
const wordSteps = (root, words, stepped) => {
  const by = (n) => litStep(n, n[1]) ?? (n[0] === '--' || n[0] === '-1' ? -1 : null)
  const sum = (e, k) => k > 0 ? ['+', e, [null, k]] : k < 0 ? ['-', e, [null, -k]] : e
  const step = (w, k) => ['=', w, sameWord(sum(w, k))]
  const after = (off) => [...off].filter(([, k]) => k).map(([w, k]) => step(w, k))
  const block = (list) => list.length === 1 ? list[0] : ['{}', [';', ...list]]
  // (its words are written by literal steps alone, each by steps of one sign: no sum on the way leaves the word)
  const literal = (e) => {
    const signs = new Map()
    return !some(e, n => {
      if (!MUTATE_OPS.has(n[0]) || !words.has(n[1])) return false
      const k = by(n)
      if (k == null || k * (signs.get(n[1]) ?? 0) < 0) return true
      if (k) signs.set(n[1], k)
      return false
    })
  }
  // `holder[i]`, an expression: `off` holds the steps taken on the way every run takes (`sure`), its value read (`used`) or not
  const rewrite = (holder, i, off, sure, used) => {
    const e = holder[i]
    if (typeof e === 'string') { if (off.get(e)) holder[i] = sum(e, off.get(e)); return }
    if (!Array.isArray(e) || e[0] === '=>') return
    const n = e[0] === 'postfix' ? e[1] : e
    if (Array.isArray(n) && MUTATE_OPS.has(n[0]) && words.has(n[1])) {
      const w = n[1], k = by(n), before = off.get(w) ?? 0, read = n !== e && used ? before : before + k
      if (sure) { off.set(w, before + k); holder[i] = sum(w, read) }
      else holder[i] = used ? sum(step(w, k), read - k) : step(w, k)
      return
    }
    const choice = CHOICES.has(e[0])
    for (let j = 1; j < e.length; j++) rewrite(e, j, off, sure && !(choice && j > 1), choice ? used || j === 1 : e[0] === ',' ? used && (j === e.length - 1 || isArgList(holder, i)) : true)
  }
  const inPlace = (n, i, used) => { if (n[i] != null && literal(n[i])) rewrite(n, i, new Map(), false, used) }
  // the steps of the head of `loop` ahead of it: the head reads each word past them all, less those still to come
  const headSteps = (loop, tried) => {
    if (loop[0] !== 'for' || loop[1] == null || !literal(loop[1])) return []
    if (tried) { inPlace(loop, 1, false); return [] }
    const off = new Map()
    rewrite([null, cloneNode(loop[1])], 1, off, true, false)
    const steps = after(off)
    for (const [w, k] of off) off.set(w, -k)
    rewrite(loop, 1, off, true, false)
    return steps
  }
  /** The statements `st` is, in a list a throw may leave anywhere (`tried`) or not. */
  const statement = (st, tried) => {
    if (!Array.isArray(st)) return [st]
    const op = st[0], arm = (i) => { if (st[i] != null) st[i] = block(statement(st[i], tried)) }
    const one = stepped(st)
    if (one) return [one]
    if (op === ';') { st.splice(1, st.length - 1, ...st.slice(1).flatMap(s => statement(s, tried))); return [st] }
    if (op === '{}') { if (st.length > 1) { const list = statement(st[1], tried); st[1] = list.length === 1 ? list[0] : [';', ...list] } return [st] }
    if (op === 'label') { arm(2); return [st] }
    if (TRY.has(op)) { for (let i = 1; i < st.length; i++) if (Array.isArray(st[i])) st[i] = block(statement(st[i], true)); return [st] }
    if (op === 'while') { inPlace(st, 1, true); arm(2); return [st] }
    if (op === 'for') { const steps = headSteps(st, tried); inPlace(st, 2, true); arm(4); return [...steps, st] }
    if (ALL_LOOPS.has(op)) return [st]
    if (op === 'if') {
      const off = new Map()
      if (literal(st[1])) rewrite(st, 1, off, !tried, true)
      arm(2); arm(3)
      if (!after(off).length) return [st]
      const arms = st.slice(2)
      if (!arms.some(a => some(a, n => LEAVES.has(n[0])) || [...off.keys()].some(w => refsName(a, w)))) return [st, ...after(off)]
      st[2] = block([...after(off), st[2]])
      if (st.length === 3 && alwaysLeaves(st[2])) return [st, ...after(off)]
      st[3] = block(st.length > 3 ? [...after(off), st[3]] : after(off))
      return [st]
    }
    const off = new Map(), own = [null, st]
    if (literal(st)) rewrite(own, 1, off, !tried && !LEAVES.has(op), false)
    return [own[1], ...after(off)]
  }
  root[root[0] === 'for' ? 4 : 2] = block(statement(root[root[0] === 'for' ? 4 : 2], false))
  return headSteps(root, false)
}
/** A `for` whose head declares a cursor beside its counter, a name the loop
 *  steps in its update or in its body (`for (let x = ch[c], i = 0, k = c * 3;
 *  i < n; i++, k += s)`, `for (let i = 0, off = 0; …)` over an inner loop's `off
 *  += 4`), as the loop over its counter alone: the other declarations in a block
 *  around it, before it, and the other steps the last statements of its body, a
 *  cursor the pass reads. (A head whose other names the loop only reads, a bound
 *  a lowering wrote, `min(len, src.length)`, keeps its form.) The same
 *  program where no closure sees the head's bindings (the pass copies no loop
 *  with one), no `continue` of the loop's own skips to the steps, the counter
 *  enters from a literal or a name no declaration after its own may write (its
 *  start is read past them), and neither the steps moved nor the other
 *  declarations read it. `{ wrap, loop }`, or null for any other loop. */
/** A loop's negated test in the one form where neither of its sides is NaN (`!(i >= n)` and `!(n <= i)`
 *  are `i < n`): { loop, at, orig, test }, else null. */
const negatedTest = (loop) => {
  const at = loop[0] === 'for' ? 2 : 1, orig = loop[at], c = Array.isArray(orig) && orig[0] === '!' ? orig[1] : null
  if (!Array.isArray(c) || c.length !== 3 || !BOUND_TESTS.has(c[0])) return null
  // (where the test is the loop's one exit: a loop that breaks too, an escape or a search, has no
  // trips for the copy to count, and as written its passes run in lanes, which hold one inner loop
  // where a copy makes two: optimize/vectorize/nest.js)
  if (some(loop[loop.length - 1], n => n[0] === 'break' || n[0] === 'return' || n[0] === 'throw')) return null
  const written = collectAssignedNames(loop, new Set())
  const moves = (e) => typeof e === 'string' ? written.has(e) : Array.isArray(e) && e.some((x, i) => i > 0 && moves(x))
  const op = NEGATED.get(c[0]), a = cloneNode(c[1]), b = cloneNode(c[2])
  return { loop, at, orig, test: moves(b) && !moves(a) ? [FLIPPED.get(op), b, a] : [op, a, b] }
}

const canonicalHead = (loop, view, shared) => {
  if (loop[0] !== 'for' || !Array.isArray(loop[1]) || (loop[1][0] !== 'let' && loop[1][0] !== 'const')) return null
  const [, head, test, update, body] = loop
  const counter = Array.isArray(test) && BOUND_TESTS.has(test[0]) && typeof test[1] === 'string' ? test[1] : null
  const decls = head.slice(1)
  if (!counter || !decls.every(d => Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string')) return null
  const at = decls.findIndex(d => d[1] === counter)
  const steps = update == null ? [] : Array.isArray(update) && update[0] === ',' ? update.slice(1) : [update]
  if (at < 0 || steps.length < 2 && !decls.some((d, i) => i !== at && isReassigned(body, d[1]))) return null
  const init = decls[at][2]
  const mayWrite = (e) => isReassigned(e, init) || shared(init) && runsCode(view, e)
  if (!(typeof init === 'string' && !decls.some((d, i) => d[1] === init || i > at && mayWrite(d[2])) || Array.isArray(init) && init[0] == null && typeof init[1] === 'number')) return null
  const target = (st) => { const n = st?.[0] === 'postfix' ? st[1] : st; return Array.isArray(n) && MUTATE_OPS.has(n[0]) ? n[1] : null }
  const own = steps.filter(st => target(st) === counter)
  const moved = steps.filter(st => target(st) !== counter)
  if (own.length > 1 || moved.some(st => refsName(st, counter)) || decls.some((d, i) => i !== at && refsName(d[2], counter))) return null
  let leaves = false
  const walk = (n, inLoop) => {
    if (leaves || !Array.isArray(n) || n[0] === '=>') return
    if (n[0] === 'continue' && !inLoop) leaves = true
    for (let i = 1; i < n.length; i++) walk(n[i], inLoop || ALL_LOOPS.has(n[0]))
  }
  walk(body, false)
  if (leaves) return null
  const list = (b) => b == null ? [] : Array.isArray(b) && b[0] === ';' ? b.slice(1) : Array.isArray(b) && b[0] === '{}' ? list(b[1]) : [b]
  const canon = ['for', [head[0], decls[at]], test, own[0] ?? null, [';', ...list(body), ...moved]]
  const others = decls.filter((_, i) => i !== at)
  return { wrap: ['{}', [';', ...(others.length ? [[head[0], ...others]] : []), canon]], loop: canon }
}
/** Place an arm at `p[i]`: a block arm in a block's single-statement slot (`for (…) { for (…) … }`,
 *  prepared as a block holding the loop) is its statement list there, not a block in a block
 *  (which no emitter reads as a block). */
const place = (p, i, node) => { p[i] = Array.isArray(p) && p[0] === '{}' && i === 1 && Array.isArray(node) && node[0] === '{}' ? node[1] : node }
/** The value the declaration `st` leaves `name` with, or null (its declarators run in turn: of
 *  `let i = 0, v = i++` none). */
const declared = (st, name) => st[0] === 'let' || st[0] === 'const' ? counterInit(st, name) : null
/** The int32 literal `name` holds where `list[at]` runs: its declaration earlier
 *  in the list (`let j = 0, py = 0`), with nothing between writing it. */
const literalEntry = (list, at, name) => {
  if (!Array.isArray(list) || (list[0] !== ';' && list[0] !== '{}')) return null
  for (let i = at - 1; i >= 1; i--) {
    const st = list[i]
    if (!Array.isArray(st)) continue
    const e = declared(st, name)
    if (e != null) return litReset(['=', name, e], name)
    if (some(st, n => n[0] === '=>' || MUTATE_OPS.has(n[0]) && n[1] === name)) return null
  }
  return null
}
/** The names a loop tests its counter against (`i < n`, `k + i <= n`: every
 *  name of the side the counter is not on), where the counter is a `for`'s
 *  init name stepped by a constant, or a name a `while` steps by constants alone. */
const boundNames = (loop) => {
  const out = new Set()
  let i = null, test = null
  if (loop[0] === 'for' && loop.length === 5) {
    const [, init, t, step] = loop
    i = Array.isArray(init) && (init[0] === 'let' || init[0] === 'var') && Array.isArray(init[1]) && init[1][0] === '=' ? init[1][1] : null
    if (typeof i !== 'string' || !Array.isArray(step) || step[1] !== i || !(COUNTS.has(step[0]) || step[0] === '+=' || step[0] === '-=')) return out
    test = t
  } else if (loop[0] === 'while') test = loop[1]
  else return out
  if (!Array.isArray(test) || !BOUND_TESTS.has(test[0])) return out
  const names = (e) => { const found = new Set(); integral(e, found); return found }
  const left = names(test[1]), right = names(test[2])
  // a while's counter: the one name of its side the loop writes, by constant steps alone
  if (i == null) {
    const stepped = side => [...side].filter(n => some(loop, m => MUTATE_OPS.has(m[0]) && m[1] === n) && counted(loop, n))
    const l = stepped(left), r = stepped(right)
    i = l.length === 1 && !r.length ? l[0] : r.length === 1 && !l.length ? r[0] : null
    if (i == null) return out
  }
  const side = left.has(i) && !right.has(i) ? right : right.has(i) && !left.has(i) ? left : null
  if (side) for (const n of side) out.add(n)
  return out
}
/** The constant `n` steps `name` by (`x++` 1, `x -= 2` -2), 0 where it writes the name another way, null where it does not write it. */
const stepBy = (n, name) => !MUTATE_OPS.has(n[0]) || n[1] !== name ? null
  : n[0] === '++' ? 1 : n[0] === '--' ? -1
  : (n[0] === '+=' || n[0] === '-=') && Array.isArray(n[2]) && n[2][0] == null && Number.isInteger(n[2][1]) ? (n[0] === '+=' ? n[2][1] : -n[2][1]) : 0
/** Whether every write of `name` in `loop` steps it by a constant (`x++`, `x += 2`). */
const counted = (loop, name) => !some(loop, n => stepBy(n, name) === 0)
/** Whether `loop` counts by `name`: every write a constant step, all of them one way. A name
 *  stepped both ways (a stack's pointer, pushed and popped) is a cursor: no counter's bound holds it. */
const counts = (loop, name) => {
  let up = false, down = false
  return !some(loop, n => {
    const by = stepBy(n, name)
    if (by === null) return false
    if (by > 0) up = true
    else if (by < 0) down = true
    return by === 0 || (up && down)
  })
}

/** The names whose values reach an element index in `loop` as integers:
 *  read in an index directly, or through a name the loop writes (`writes`,
 *  its writesIn) only with integral values of such names. The names an
 *  index reads, and those their writes read, are gathered first; then a
 *  name with a write that is no integer of the names left goes, until none
 *  does (a name leaving can take its readers with it, never bring one back). */
const indexNames = (loop, writes, intArray) => {
  const names = new Set(), reads = new Map()   // name → the names its writes read, or null for a write no integer
  walkAst(loop, { enter: (n) => { if (n[0] === '[]' && n.length === 3) { const found = new Set(); if (integral(n[2], found)) for (const x of found) names.add(x) } } })
  const work = [...names]
  while (work.length) {
    const name = work.pop(), found = new Set()
    const all = (writes.get(name) ?? NO_WRITES).every(v => v !== null && integral(v, found, intArray))
    reads.set(name, all ? found : null)
    if (all) for (const x of found) if (!names.has(x)) { names.add(x); work.push(x) }
  }
  for (let left = true; left;) {
    left = false
    for (const name of names) {
      const r = reads.get(name)
      if (r === null || [...r].some(x => !names.has(x))) { names.delete(name); left = true }
    }
  }
  return names
}

/** The names a remainder or a truncated quotient reaching an element index
 *  divides by (`buf[(i % w) * ch + ~~(i / w)]`, through a name the loop writes
 *  as well), each with the dividends it divides: above zero in the copy, a
 *  word's division there is the hardware's, with no zero to test and no float
 *  to round. */
const TRUNCATING = new Set(['~', '|', '&', '^', '<<', '>>', '>>>'])
const divisorNames = (loop, writes, reaching) => {
  const out = new Map()
  const visit = (e, trunc) => {
    if (!Array.isArray(e) || e[0] === '=>') return
    const op = e[0]
    if (e.length === 3 && typeof e[2] === 'string' && (op === '%' || op === '/' && trunc)) { const l = out.get(e[2]); if (l) l.push(e[1]); else out.set(e[2], [e[1]]) }
    const t = TRUNCATING.has(op) || op === '()' && (e[1] === 'math.floor' || e[1] === 'math.trunc')
    for (let i = 1; i < e.length; i++) visit(e[i], t)
  }
  walkAst(loop, { enter: (n) => { if (n[0] === '=>') return false; if (n[0] === '[]' && n.length === 3) visit(n[2], false) } })
  for (const name of reaching) for (const v of writes.get(name) ?? NO_WRITES) visit(v, false)
  return out
}

const ARITH = new Set(['-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>'])
const OPERATED = new Set([...ARITH, '+', 'u-', 'u+', '~', '!', '<', '>', '<=', '>=', '==', '===', '!=', '!==', 'typeof'])
const OPERANDS = new Set([...ARITH, '+', '<', '>', '<=', '>=', 'u-', 'u+', '~'])
// The kinds a `+` or a conversion takes as a Number: no string, no object, no BigInt.
const NOT_NUMERIC = [K.STRING, K.BIGINT, K.TYPED, K.ARRAY, K.OBJECT, K.CLOSURE, K.MAP, K.SET, K.DATE, K.REGEX, K.HASH, K.BUFFER]
const numberish = (k) => k !== 0 && !NOT_NUMERIC.some(t => hasTag(k, t))

const bigintOperand = (e, kindOfExpr) => (Array.isArray(e) && e[0] === 'bigint') || tagOf(core(kindOfExpr(e) ?? 0)) === K.BIGINT

/** Whether `e` is a Number wherever `num` holds for the names it reads (a
 *  Math result, a unary plus, an arithmetic result one Number operand keeps
 *  from being a BigInt, a sum of two Numbers, a conditional of them, a read
 *  the summary holds to a Number: `kindOfExpr`). */
const numeric = (e, num, kindOfExpr) => {
  if (typeof e === 'string') return num(e)
  if (!Array.isArray(e)) return false
  const op = e[0]
  if (op == null) return typeof e[1] === 'number'
  if (op === 'u+') return true
  if (op === '()') return e.length === 2 ? numeric(e[1], num, kindOfExpr) : typeof e[1] === 'string' && e[1].startsWith('math.')
  if (op === '?:') return numeric(e[2], num, kindOfExpr) && numeric(e[3], num, kindOfExpr)
  if (op === '+') return numeric(e[1], num, kindOfExpr) && numeric(e[2], num, kindOfExpr)
  if (op === 'u-' || op === '~') return numeric(e[1], num, kindOfExpr)
  // beside a BigInt (`n >> 7n`) a Number throws: the loop is a BigInt's, no Number's to copy
  if (ARITH.has(op)) return !bigintOperand(e[1], kindOfExpr) && !bigintOperand(e[2], kindOfExpr) &&
    (numeric(e[1], num, kindOfExpr) || numeric(e[2], num, kindOfExpr))
  if (op === '[]' || op === '.') return numberish(kindOfExpr(e))
  return false
}

/** The names the loop reads as numbers (an arithmetic or relational operand)
 *  whose kind the summary cannot hold to a Number, and whose writes in the
 *  loop are Numbers where they are: a state read back from storage of mixed
 *  kinds (`let z1 = s[0]` of a Float64Array or a plain list), a field of a
 *  record the summary lost. Where each holds a Number, a copy of the loop
 *  over fresh names adds and compares them as Numbers. `kindOf` reads the
 *  summary's kind of a name; `outerOk` admits a name the copy can rename. */
const numberNames = (loop, writes, inner, kindOf, kindOfExpr, outerOk) => {
  const used = new Set()
  walkAst(loop, { enter: (n) => { if (n[0] === '=>') return false; if (OPERANDS.has(n[0]) || n[0] === '+=' || n[0] === '-=') for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string') used.add(n[i]) } })
  const names = new Set([...used].filter(n => outerOk(n) && !numberish(kindOf(n)) && hasTag(kindOf(n), K.NUMBER)))
  if (!names.size) return names
  const numbers = new Set([...names, ...inner])   // assumed Numbers until a write shows otherwise
  const num = (n) => numbers.has(n) || (!inner.has(n) && numberish(kindOf(n)))
  for (let left = true; left;) {
    left = false
    for (const n of numbers) {
      const values = writes.get(n) ?? NO_WRITES
      if (values.every(v => v !== null && numeric(v, num, kindOfExpr))) continue
      numbers.delete(n); left = true
    }
  }
  return new Set([...names].filter(n => numbers.has(n)))
}

/** The names the loop reads through (`x[i]`, `x.f`) that may be missing: a
 *  field of state added on first use (`let keys = state.heapKeys`), a typed
 *  array or a list, or null or undefined; or a record the loop only reads
 *  fields of (`c.b0 * x`: an alias of one it wrote through or handed on would
 *  hide its slots). Where each is present, the copy's fresh name is that
 *  storage alone: no test per access. */
const presentNames = (loop, writes, kindOf, outerOk) => {
  const seen = new Set(), recordUse = new Set()   // a record read other than by a field read
  walkAst(loop, { enter: (n, parent, idx) => {
    if (n[0] === '=>') return false
    if ((n[0] === '[]' || n[0] === '.') && typeof n[1] === 'string' && !writes.has(n[1]) && outerOk(n[1])) seen.add(n[1])
    for (let i = 1; i < n.length; i++) {
      if (typeof n[i] !== 'string') continue
      const field = n[0] === '.' && i === 1 && !(parent && (MUTATE_OPS.has(parent[0]) && idx === 1 || parent[0] === '()' && idx === 1))
      if (!field) recordUse.add(n[i])
    }
  } })
  const out = new Set()
  for (const n of seen) {
    const k = kindOf(n), t = tagOf(core(k))
    if (!hasTag(k, K.NULLISH) && !hasTag(k, K.ABSENT)) continue
    if (t === K.TYPED || t === K.ARRAY || (t === K.OBJECT && !recordUse.has(n))) out.add(n)
  }
  return out
}

/** What each write in `node` stores (type/interval-proof.js `written`, by
 *  node) where each name of `entry` holds its integer hull, walked in the
 *  frame of `func` as the emitter's analysis walks it. */
const writtenUnder = (node, entry, func) => {
  const written = new Map()
  const prev = enterActiveFunction(ctx, { sig: func.sig, body: func.body })
  try { scanIntervalIdx(node, () => null, { entry, written }) } finally { restoreActiveFunction(ctx, prev) }
  return written
}
/** What the calls of `func` pass its parameters, as the walk's entry: a hull, or null where it knows none. */
export const callersEntry = (func) => {
  const hulls = ctx.summary?.paramRangesOf?.(func.name)
  return new Map(func.sig.params.map((p, i) => [p.name, hulls?.[i] ?? null]))
}
/** The statements of a loop body or a block, as a list. */
const stmtsOf = (b) => b == null ? [] : Array.isArray(b) && b[0] === '{}' ? stmtsOf(b[1]) : Array.isArray(b) && b[0] === ';' ? b.slice(1) : [b]
/** The nodes of `copy` by the node of `orig` each was cloned from (cloneWithSubst keeps the shape). */
const clonedFrom = (orig, copy, out = new Map()) => {
  if (!Array.isArray(orig) || !Array.isArray(copy) || orig.length !== copy.length) return out
  out.set(copy, orig)
  for (let i = 0; i < orig.length; i++) clonedFrom(orig[i], copy[i], out)
  return out
}
// The widest box the walk tries, its narrowest, and the pure operators a box loop's test may hold.
const BOX_TOP = 30, BOX_FLOOR = 15
const PURE_TEST = new Set(['<', '<=', '>', '>=', '===', '!==', '==', '!=', '&&', '||', '!', '+', '-', '*', '|', '&', '^', '<<', '>>', '>>>', '()'])
// (an unsigned shift by a literal count of 1 to 31: an int32 however large its operand)
const isLitShift = (e) => Array.isArray(e[2]) && e[2][0] == null && Number.isInteger(e[2][1]) && (int32(e[2][1]) & 31) >= 1
const isLitIn = (e, lo, hi) => Array.isArray(e) && e[0] == null && typeof e[1] === 'number' && e[1] >= lo && e[1] <= hi
// the compound assignments whose result is a word, and the typed arrays whose length is a count
const WORD_COMPOUND = new Set(['|=', '&=', '^=', '<<=', '>>='])
const TYPED_CTOR = /^(Int8|Uint8|Uint8Clamped|Int16|Uint16|Int32|Uint32|Float32|Float64|BigInt64|BigUint64)Array$/

/** Version the loops of one body, a function's or a closure's
 *  (`params`, the names it binds; `view`, the summary's scope for it; `func`,
 *  the function whose calls bind them, null for a closure): whether any was
 *  rewritten. A closure inside the body is a body of its own. */
const versionBody = (body, params, view, func, programFacts, frame = func ? frameNode(func) : body) => {
  markExactDivisions(body)
  // A closure created by a default or the body can read or write where the
  // copy cannot see. Both belong to this function's capture census.
  // The names a closure assigns are a census of their own: one closures only
  // read (`Array.from(…, () => new Float32Array(frames))`) holds one value
  // through a loop that does not write it, whatever those closures run.
  const { mentioned: captured, assigned: closureAssigned } = closureCensus(frame)
  const locals = new Set(params)
  collectBindings(body, locals)
  // a loop a `try` of the body guards: a throw from the copy would hand the
  // handler the originals, never what the copy wrote under names of its own
  const guarded = new Set()
  walkAst(body, { enter: (n) => {
    if (n[0] === '=>') return false
    if (TRY.has(n[0]) && Array.isArray(n[1])) walkAst(n[1], { enter: (m) => { if (m[0] === '=>') return false; if (LOOPS.has(m[0])) guarded.add(m) } })
  } })
  const loops = [], stack = []
  walkAst(body, { enter: node => { if (node[0] === '=>') return false; if (ALL_LOOPS.has(node[0])) stack.push(node) }, exit: (node, parent, idx) => {
    if (!ALL_LOOPS.has(node[0])) return
    stack.pop()
    // Inner copies settle first; the existing size budget includes them when
    // an outer counter needs its own guarded domain.
    // (`enclosing`: the loop around it, which runs it again, reading what it wrote)
    if (LOOPS.has(node[0]) && parent && !guarded.has(node)) loops.push([node, parent, idx, stack[stack.length - 1] ?? null, stack.slice()])
  } })
  // a parameter only the program's own calls bind, each to an integer of no name (`off | 0`)
  const sites = func ? programFacts?.callSites.filter(cs => cs.callee === func.name) ?? [] : []
  const integralEntry = (n) => {
    if (!func) return false
    const at = func.sig.params.findIndex(p => p.name === n)
    if (at < 0 || !sites.length || isExported(func) || programFacts.addressTakenNames.has(func.name) || func.defaults?.[n] != null) return false
    return sites.every(cs => { const found = new Set(); return at < cs.argList.length && integral(cs.argList[at], found) && [...found].every(x => moduleInt(x, cs)) })
  }
  // (and each of them inside a word as written: the parameter is one the emitter keeps an int32.
  // A sum that may leave the word, `(n | 0) - 1`, is an integer in a float.)
  const wordEntry = (n) => {
    if (!integralEntry(n)) return false
    const at = func.sig.params.findIndex(p => p.name === n)
    return sites.every(cs => { const h = handedHull(cs.argList[at]); return h != null && h[0] >= I32_MIN && h[1] <= I32_MAX })
  }
  // (an argument of an immutable integer module binding the caller leaves unbound, `hblur(img, tmp, W, H, R)` under `const W = 512`: an integer by its value)
  const callerBindings = new Map()
  const moduleInt = (n, cs) => {
    const g = ctx.scope.globals.get(n)
    if (!g || g.mut || !Number.isInteger(g.init)) return false
    const caller = cs.callerFunc
    if (!caller) return true
    let bound = callerBindings.get(caller)
    if (!bound) { bound = new Set((caller.sig?.params ?? []).map(p => p.name)); if (caller.body) collectBindings(caller.body, bound); callerBindings.set(caller, bound) }
    return !bound.has(n)
  }
  // (a parameter some call passes a visible fraction: a float element, a quotient, `0.95`)
  const fractionalEntry = (n, fractional) => {
    if (!func) return false
    const at = func.sig.params.findIndex(p => p.name === n)
    return at >= 0 && sites.some(cs => at < cs.argList.length && fractional(cs.argList[at]))
  }
  // A copy's fresh name holds the value of the name it copies (an int32 the
  // guard proved equal, a Number, present storage, a binding of the copy's
  // own): the summary answers for it as for that name, which the summary saw.
  const origin = new Map()
  const unrenamed = (e) => typeof e === 'string' ? origin.get(e) ?? e : origin.size && Array.isArray(e) ? cloneWithSubst(e, new Map(), origin) : e
  // an element of an integer typed array is an integer (undefined past its end reads NaN, which the copy computes alike)
  // (the summary names a constructor as `new.Int32Array`)
  const ctorOf = (e) => (view?.typedPayloadCtorOfExpr(unrenamed(e)) ?? '').replace(/^new\./, '')
  const intArray = (e) => typeof e === 'string' && INT_ELEMENTS.test(ctorOf(e))
  const origins = viewThrough(view, unrenamed), kindOfExpr = origins.kindOfExpr, kindOf = (n) => view?.kindOf(unrenamed(n)) ?? 0
  let bodyWrites = null   // the body's writes, indexed once; a copy adds its own, a closure's is of a value and at a time unknown
  const allWrites = () => { const out = writesIn(body); for (const n of closureAssigned) out.set(n, [...out.get(n) ?? NO_WRITES, null]); return out }
  let bare = null         // the names the body declares with no value
  const declaredBare = () => { const out = new Set(); walkAst(body, { enter: (n) => { if (n[0] === 'let') for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string') out.add(n[i]) } }); return out }
  // the names a step or a compound assignment moves other than to a word (`n++`, `s += k`; not
  // `h |= b`), a closure's writes among them; read again after a copy, which adds its own
  let moved = null
  const movedNames = () => {
    const out = new Set()
    walkAst(body, { enter: (n) => { if (MUTATE_OPS.has(n[0]) && n[0] !== '=' && typeof n[1] === 'string' && !WORD_COMPOUND.has(n[0]) && !(n[0] === '>>>=' && isLitShift(n))) out.add(n[1]) } })
    return out
  }
  let storedAsIs = null   // what each write of the body stores as written (the interval proof's walk), for a box's gain
  const fresh = new Set()  // the copies' own Numbers: int32 aliases and rounded bounds
  // The guards this pass made, by their `if`: a test of names alone (no alias it
  // captures), with its fast arm. An enclosing copy takes the test as its own
  // where the names hold through the loop, and keeps the fast arm alone: the
  // copies of a nest are one, not one per level squared.
  const versions = new Map()
  let rewrote = false
  // a body past its growth budget versions its kernel loops alone (src/growth.js)
  let grown = nodeSize(body)
  // (a loop read over its counter alone, kept so where the pass copied it, its head restored where not,
  // before a loop around reads it: a later pass reads the head as written, in a copy around too)
  const tentative = []
  // (a negated test read in the one form: the loop's own test again once the copy took the form, or did not)
  let trial = null
  const settleTrial = () => { if (trial) { trial.loop[trial.at] = trial.orig; trial = null } }
  const settle = () => {
    for (const t of tentative.splice(0)) {
      const list = t.wrap[1]
      if (list[list.length - 1] === t.loop && t.parent[t.idx] === t.wrap) t.parent[t.idx] = t.orig
    }
    settleTrial()
  }
  const retried = new Set()
  // What a loop's sums demand of the names a round hands the next (`sumSite`), kept while the loop is
  // read again: `held`, name → the ends it enters each round within; `drop`, the names no reading
  // held so; `slack`, how far inside the word's ends, below and above, a tested sum stays.
  const seeding = new Map()
  const seedOf = (loop) => { let s = seeding.get(loop); if (!s) seeding.set(loop, s = { held: new Map(), drop: new Set(), slack: [0, 0], tries: 0, off: false }); return s }
  // Where a box adds to a loop the planner copies without one, it is a tier above that copy,
  // never in its place. A loop with a box of its own, or with an inner version that has one, is
  // built twice: once as the planner builds it with no box, each inner node that has one read as
  // what stands below its box, then with the boxes. Where both build a version, the box's guard
  // selects its copy and the other arm is the copy with no box, the loop as written below both
  // (one cold loop: where the other copy's guard fails and where the box's copy leaves). Where
  // only the boxes build one, it stands on the loop as written as the planner left it, its inner
  // versions in place and nothing cold: where the box's guard fails, the loop runs as with no box.
  // No input then runs a slower form than with no box, but for the box's tests (and from a head
  // the box's copy leaves at, the loop as written); an enclosing loop, built twice the same way,
  // falls to the copies with no box where an inner box's tests, lifted into its guard, fail.
  const stash = new Map()        // loop → what its pass with no box built, or null
  const boxPass = new Set()      // the loops whose next pass reads the boxes
  let pending = null             // the pass under way: { k, loop, parent, idx, passB, tiered, swaps, needB, done }
  let passB = true               // whether the pass under way reads the boxes
  // (each inner node with a box as what stands below it, for a pass with no box: a tier as the copy
  // with no box, its other arm the loop as written again; a version only the boxes made as its loop,
  // which stands as the planner with no box left it; `boxes`, whether any inner node has a box)
  const toBase = (loop) => {
    const swaps = []
    let boxes = false
    walkAst(loop, { enter: (n, p, i) => {
      if (n[0] === '=>') return false
      const v = versions.get(n)
      if (!v) return
      if (v.box) boxes = true
      if (v.box && p) {
        const t = v.tier
        if (t?.slot) t.slot[0][t.slot[1]] = t.real
        swaps.push([p, i, n, t]); p[i] = t ? t.wrapped : v.loop
      }
      return false
    } })
    return { swaps, boxes }
  }
  const fromBase = (swaps) => { for (const [p, i, n, t] of swaps.reverse()) { p[i] = n; if (t?.slot) t.slot[0][t.slot[1]] = t.bail } }
  // (every inner version in a loop as written its loop as written; one only the boxes made, its loop, read so within)
  const writtenIn = (loop) => walkAst(loop, { enter: (n, p, i) => {
    if (n[0] === '=>') return false
    const v = versions.get(n)
    if (!v) return
    if (v.box && !v.tier && p) { p[i] = v.loop; writtenIn(v.loop) } else place(p, i, v.asWritten)
    return false
  } })
  // (the loop as written the other arm: so, cold, with every loop in it)
  const finalize = (loop) => {
    writtenIn(loop)
    walkAst(loop, { enter: (n) => { if (n[0] === '=>') return false; if (ALL_LOOPS.has(n[0])) { n.cold = true; const b = n[n[0] === 'for' ? 4 : n[0] === 'while' ? 2 : 1]; if (Array.isArray(b)) b.cold = true } } })
  }
  const commit = (r, parent, idx, loop) => {
    parent[idx] = r.node
    grown += nodeSize(r.node) - nodeSize(loop)
    for (const [node, record] of r.records) versions.set(node, record)
    for (const version of r.versions) for (const [n, values] of writesIn(version)) { const l = bodyWrites.get(n); if (l) l.push(...values); else bodyWrites.set(n, values) }
    // (the copy's names are the body's locals now: an enclosing loop's copy reads them so)
    for (const own of r.owns) for (const [n, m] of own) { locals.add(m); origin.set(m, origin.get(n) ?? n) }
    for (const d of r.boundDecls) locals.add(d[1])
    moved = null
    rewrote = true
  }
  // The box's guard selects its copy; the other arm is the copy with no box, the loop as written
  // below both: where the box's copy leaves (its flag, set too where the other copy's guard fails),
  // or, where the box's copy keeps a resumption of its own, the other copy's arm alone.
  const combine = (b, a) => {
    const decls = b.aliases.length ? [['let', ...b.aliases.map(x => ['=', x, [null, 0]])]] : []
    let node, bail
    if (b.merged) {
      bail = ['{}', [';', ['=', b.bailFlag, [null, 1]]]]
      if (a.slot) a.slot[0][a.slot[1]] = bail
      node = ['{}', [';', ...decls, ['if', b.test, b.fast, a.node], ['if', b.bailFlag, b.asWritten]]]
    } else {
      bail = a.asWritten
      node = ['{}', [';', ...decls, ['if', b.test, b.record.version, a.node]]]
    }
    const record = { ...b.record, box: true, tier: { wrapped: a.node, record: a.record, slot: a.slot, real: a.asWritten, bail } }
    return { node, records: [[node, record], ...a.records], versions: [...a.versions, ...b.versions], owns: [...a.owns, ...b.owns], boundDecls: [...a.boundDecls, ...b.boundDecls] }
  }
  // (a pass that ended at no version: one with no box hands over to the box's, one with the box commits
  // what the first built; the index to run next, or null)
  const flush = () => {
    const p = pending
    pending = null
    if (!p || p.done) return null
    if (!p.passB) {
      fromBase(p.swaps)
      if (!p.needB) return null
      stash.set(p.loop, null); boxPass.add(p.loop)
      return p.k
    }
    boxPass.delete(p.loop)
    const a = stash.get(p.loop)
    stash.delete(p.loop)
    if (a) { finalize(p.loop); commit(a, p.parent, p.idx, p.loop) }
    return null
  }
  for (let k = 0; k <= loops.length; k++) {
    const next = flush()
    if (next != null) { k = next - 1; continue }
    if (k === loops.length) break
    let [loop, parent, idx, enclosing, around] = loops[k]
    settle()
    if (grown > SOURCE_FULL && !kernelLoop(loop)) continue
    if (parent[idx] !== loop) continue
    // (a loop a version left as written, here or in prepare/split-bindings.js: not copied again)
    if (loop.cold === true) continue
    const canon = canonicalHead(loop, view, n => !locals.has(n) || closureAssigned.has(n))
    if (canon) {
      tentative.push({ parent, idx, orig: loop, wrap: canon.wrap, loop: canon.loop })
      parent[idx] = canon.wrap
      parent = canon.wrap[1]; idx = parent.length - 1; loop = canon.loop
    }
    // A test the front end left negated (`!(i >= n)`, `while (true)` over a leading
    // break, n a parameter: NaN there runs the loop on) is `i < n` where neither side
    // is NaN (src/normalize.js): the loop reads in that form, and the copy keeps it
    // where its guard holds each side to a word, the rest as written.
    if (!retried.has(loops[k][0])) trial = negatedTest(loop)
    if (trial) loop[trial.at] = trial.test
    // (the pass: with no box first, then the boxes', where either the loop or an inner node has one;
    // a head read in another form is read once, with no box)
    const tiered = !canon && !trial
    passB = tiered && boxPass.has(loop)
    const b = passB ? { swaps: [], boxes: false } : toBase(loop)
    pending = { k, loop, parent, idx, passB, tiered, swaps: b.swaps, needB: tiered && b.boxes, done: false }
    let size = nodeSize(loop)
    walkAst(loop, { enter: (n) => { if (n[0] === '=>') return false; const v = versions.get(n); if (v) { size -= nodeSize(n) - nodeSize(v.asWritten); return false } } })
    if (size > MAX_SIZE) continue
    // a name the loop around declares anew each time round is dead after this loop
    // unless read after it; one from outside carries to the next time round
    const carried = new Set()
    if (enclosing) collectBindings(enclosing[enclosing[0] === 'for' ? 4 : enclosing[0] === 'while' ? 2 : 1], carried)
    const readAfter = (n) => {
      if (ctx.scope.globals.has(n) && !locals.has(n)) return true
      if (enclosing == null) return occursOutside(body, loop, n)
      if (!carried.has(n)) return true
      // (declared anew each time round: a later statement of the round reads it, or none does)
      const list = enclosing[enclosing[0] === 'for' ? 4 : enclosing[0] === 'while' ? 2 : 1]
      if (parent !== list && !(Array.isArray(list) && list[0] === '{}' && list[1] === parent)) return occursOutside(body, loop, n)
      for (let k = idx + 1; k < parent.length; k++) if (refsName(parent[k], n, REFS_THROUGH_ARROWS)) return true
      return false
    }
    // The writes the loop may find in a name: its own and, of a name declared anew each time the loop is met, those
    // that ran ahead of it (the other arm of a version writes what this one does, and hands it nothing).
    let ahead = null
    const reachingWrites = (n) => enclosing && !carried.has(n) || closureAssigned.has(n) ? bodyWrites.get(n) ?? NO_WRITES
      : [...(ahead ??= writesAhead(enclosing ? enclosing[enclosing[0] === 'for' ? 4 : enclosing[0] === 'while' ? 2 : 1] : body, loop)).get(n) ?? NO_WRITES, ...loopWrites.get(n) ?? NO_WRITES]
    // a jump to a label outside (`continue out`) leaves the copy past what it writes back
    if (some(loop, n => n[0] === '=>' || n[0] === 'label' || n[0] === 'yield' || n[0] === 'await' ||
      ((n[0] === 'break' || n[0] === 'continue') && typeof n[1] === 'string'))) continue
    const inner = new Set()
    collectBindings(loop, inner)
    const loopWrites = writesIn(loop)
    bodyWrites ??= allWrites()
    // A value visibly a fraction for most of its domain (`lpy / adx`, `0.5`,
    // `math.sqrt(d)`, a sum, difference, product or arm with one in it), or a
    // name any write of which is: the guard holds no such name to an int32,
    // as its test would fail where the loop runs.
    // (`foreign`: an argument of a call to this function, in its caller's scope: a
    // local there is another binding, unknown here; a module binding is the same)
    const fractional = (e, seen = new Set(), foreign = false) => {
      if (typeof e === 'string') {
        if (!locals.has(e)) { const g = ctx.scope.globals.get(e); return g != null && typeof g.init === 'number' && !Number.isInteger(g.init) }
        if (foreign || seen.has(e)) return false
        seen.add(e)
        if (params.has(e)) return fractionalEntry(e, (a) => fractional(a, seen, true))
        return (bodyWrites.get(e) ?? NO_WRITES).some(v => v != null && fractional(v, seen))
      }
      if (!Array.isArray(e)) return false
      const op = e[0]
      if (op == null) return typeof e[1] === 'number' && !Number.isInteger(e[1])
      if (op === '/') return true
      if (op === '[]' && e.length === 3 && typeof e[1] === 'string') return /^(new\.)?Float(32|64)Array$/.test(view?.typedPayloadCtorOfExpr(unrenamed(e[1])) ?? '')
      if (op === '()' && e.length === 2) return fractional(e[1], seen, foreign)
      if (op === '()' && e.length === 3 && typeof e[1] === 'string') return FRACTIONAL.has(e[1]) || (e[1] === 'math.abs' || e[1] === 'math.min' || e[1] === 'math.max') && (e[2]?.[0] === ',' ? e[2].slice(1) : [e[2]]).some(a => fractional(a, seen, foreign))
      if (op === '+' || op === '-' || op === '*' || op === 'u-') return e.slice(1).some(a => fractional(a, seen, foreign))
      if (op === '?:') return fractional(e[2], seen, foreign) || fractional(e[3], seen, foreign)
      return false
    }
    // a name every write of which, anywhere, is an integer of such names is
    // one already; so is a parameter every call passes an integer of none, and
    // a module constant of one word (`p = (p + 1) % M` as `% 16`)
    // (a remainder by what the program does not hold away from zero is NaN there, no integer:
    // `w = (w + 1) % len` over a length that may be none)
    const already = (n, seen = new Set()) => {
      if (seen.has(n)) return true
      seen.add(n)
      // (a module binding: by every write of the program and the value it starts with, plan/scope.js inferModuleIntGlobals)
      if (!locals.has(n)) return constIntExpr(n) != null || ctx.scope.globals.get(n)?.type === 'i32' || repOfGlobal(n)?.intCertain === true
      const values = bodyWrites.get(n) ?? NO_WRITES, found = new Set()
      if (params.has(n) ? !integralEntry(n) : values.length === 0) return false
      return values.every(v => v !== null && integral(v, found, intArray) && !remainsNaN(v, nonzero)) && [...found].every(x => already(x, seen))
    }
    // (by the emitter's range of it, by the summary's hull, or above zero by the guard of the version that
    // declares it: `const m = mem.length` under `mem.length > 0`, prepare/split-bindings.js)
    const nonzero = (d) => [intExprRange(d), typeof d === 'string' ? view?.hullOf?.(d) : null].some(r => r != null && (r[0] >= 1 || r[1] <= -1)) || typeof d === 'string' && notedLo(d) >= 1
    // The least a versioned declaration's guard holds a name at (its `lo` note: the summary's hull of
    // the name, which is not solved where the plan stands), every declaration of the name noting one.
    let los = null
    const notedLo = (n) => {
      if (!los) {
        los = new Map()
        walkAst(body, { enter: (m) => {
          if (m[0] === '=>') return false
          if (m[0] !== 'let' && m[0] !== 'const') return
          for (let i = 1; i < m.length; i++) { const d = m[i]; if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') los.set(d[1], d.lo == null || los.get(d[1]) === null ? null : Math.min(d.lo, los.get(d[1]) ?? d.lo)) }
        } })
      }
      return los.get(n) ?? null
    }
    // A name the emitter holds to an int32 on every run, which the copy may take as one: a
    // parameter every call passes an integer of none, a module binding the program stores
    // as a word (plan/scope.js), a local every write of which selects among such (a peel's
    // segment end, `r < w ? r : w`) or is an int32 by construction, and which no step moves
    // (`n++` grows past what it started from); a sum or difference of them it may widen, and
    // an element it holds only where it proves the read present, so a bound of either takes
    // the copy's word. `loose`: a name that reads as one as written, every write of it a
    // literal, a bit operation, a length or a selection of such, steps and all: no proof,
    // only what the planner with no bound tier leaves to the emitter.
    const int32Held = (n, loose = false, seen = new Set()) => {
      if (seen.has(n)) return true
      seen.add(n)
      if (params.has(n)) return wordEntry(n)
      if (!loose && !locals.has(n)) return ctx.scope.globals.get(n)?.type === 'i32'
      const values = bodyWrites.get(n) ?? NO_WRITES
      return values.length > 0 && (loose || !(moved ??= movedNames()).has(n)) && values.every(v => selects(v, loose, seen))
    }
    // (an int32 by construction: a bit operation but an unsigned shift of any count, the
    // length of an array, a string or a typed array; another receiver's `length` is what
    // it holds, `{ length: 2.5 }`'s a fraction)
    const selects = (e, loose, seen) => typeof e === 'string' ? int32Held(e, loose, seen)
      : !Array.isArray(e) ? false
      : e[0] == null ? Number.isInteger(e[1]) && e[1] >= I32_MIN && e[1] <= I32_MAX
      : e[0] === '?:' && e.length === 4 ? selects(e[2], loose, seen) && selects(e[3], loose, seen)
      : e[0] === '()' && e.length === 3 && (e[1] === 'math.min' || e[1] === 'math.max') && e[2]?.[0] === ',' && e[2].length === 3 ? selects(e[2][1], loose, seen) && selects(e[2][2], loose, seen)
      : e[0] === '()' && e.length === 2 ? selects(e[1], loose, seen)
      : BITWISE.has(e[0]) ? loose || e[0] !== '>>>' || isLitShift(e)
      : e[0] === '.' && e[2] === 'length' && (loose || e.length === 3 && countedLength(e[1]))
    const readsHeld = (n) => int32Held(n, true)
    const countedLength = (r) => {
      const t = tagOf(core(kindOfExpr(r)))
      return t === K.ARRAY || t === K.STRING || t === K.TYPED && TYPED_CTOR.test(ctorOf(r))
    }
    // a name the summary knows holds no number (an object key) is never an int32
    const mayBeNumber = (n) => { const k = view?.kindOfExpr(unrenamed(n)); return k == null || hasTag(k, K.NUMBER) || tagOf(core(k)) === K.ANY }
    const isNumberKind = (n) => { const k = view?.kindOfExpr(unrenamed(n)); return k != null && k !== 0 && tagOf(core(k)) === K.NUMBER && !hasTag(k, K.ABSENT) && !hasTag(k, K.NULLISH) }
    const outerOk = (n) => locals.has(n) && !inner.has(n) && !captured.has(n) && !ctx.funcs.names.has(n)
    // (a local the loop only reads, which no closure assigns: one value through the loop, the one a closure reads too)
    const readOk = (n) => outerOk(n) || locals.has(n) && !inner.has(n) && !loopWrites.has(n) && !closureAssigned.has(n) && !ctx.funcs.names.has(n)
    // The names the copy's guard holds to Numbers (`typeof x === 'number'`):
    // the stable names the loop converts, whose conversion then runs no user
    // code. Null where the loop can run code no such guard rules out (a call,
    // `new`, a getter, a conversion of anything else).
    let quiet
    const quietNames = () => {
      if (quiet !== undefined) return quiet
      // (an operator's result is a primitive, so are a typed element and a local of the body
      // only operators write: converting one runs no user code)
      const operated = n => locals.has(n) && !params.has(n) && !captured.has(n) &&
        !!bodyWrites.get(n)?.every(v => Array.isArray(v) && (v[0] == null || OPERATED.has(v[0])))
      const primitive = e => typeof e === 'string' ? g.has(e) || fresh.has(e) || operated(e)
        : Array.isArray(e) && (OPERATED.has(e[0]) || e[0] === '[]' && e.length === 3 && tagOf(core(kindOfExpr(e[1]))) === K.TYPED)
      const g = new Set(), held = viewThrough(view, unrenamed, primitive)
      const guardable = x => typeof x === 'string' && !g.has(x) && !loopWrites.has(x) && !inner.has(x) && mayBeNumber(x) &&
        (outerOk(x) || ctx.scope.globals.has(x) && !locals.has(x) && !captured.has(x))
      for (;;) {
        let found = null
        some(loop, e => {
          const call = e[0] === '()' && e.length > 2
          const math = call && e[0] === '()' && typeof e[1] === 'string' && e[1].startsWith('math.')
          if (e[0] === 'new' || call && !math) { found = false; return true }
          if (math ? callArgs(e).every(arg => core(held.kindOfExpr(arg)) === NUMBER) : !runsImplicitly(held, e)) return false
          found = (math ? callArgs(e) : e.slice(1)).filter(guardable)
          return true
        })
        if (found === null) return quiet = g
        if (!found?.length) return quiet = null
        for (const x of found) g.add(x)
      }
    }
    // A module binding supplies the same snapshot as a local only when the
    // whole loop cannot run code that changes it between comparisons.
    const stableBound = n => readOk(n) || typeof n === 'string' && ctx.scope.globals.has(n) && !locals.has(n) && !loopWrites.has(n) && quietNames() != null
    // A counter's integer-valued updates do not prove its magnitude. Where a
    // stable numeric bound fits i32, round that bound once in a private copy;
    // the shared counter-range proof then includes its final increment. The
    // original bound stays unchanged for uses in the body (including fractions).
    // a bound of stable names, each held to a Number by the guard: one value through the loop
    // (an expression of them, where some term's integrality is unknown: of integers it is one already)
    const stableTerms = (n) => {
      const ns = boundTerms(n)
      return ns?.length && ns.every(x => stableBound(x) && !loopWrites.has(x)) &&
        (typeof n === 'string' || ns.some(x => !already(x) && !intExprRange(x))) ? ns : null
    }
    // the range of a counter of a `for` around this loop, its own step its one write
    const aroundCounter = (n) => {
      if (captured.has(n)) return null
      for (let k = around.length - 1; k >= 0; k--) {
        const a = around[k]
        if (a[0] !== 'for' || a[1]?.[0] !== 'let' || a[1].length !== 2 || a[1][1]?.[0] !== '=' || a[1][1][1] !== n) continue
        if (isReassigned(a[4], n) || isReassigned(a[2], n)) return null
        return forCounterRange(a[1], a[2], a[3], n, undefined, a[4])
      }
      return null
    }
    // The hull of a name the function shows: a counter of a `for` around this loop, or a local it
    // writes once, declaring it, of names with hulls (`const e = m - lag`, `m = n >> 6`, `lag < 64`).
    const declaredHull = (n, seen = new Set()) => {
      const c = aroundCounter(n), v = bodyWrites.get(n)
      if (c || params.has(n) || seen.has(n) || v?.length !== 1 || v[0] == null || isReassigned(body, n)) return c
      seen.add(n)
      return intExprRange(v[0], x => declaredHull(x, seen))
    }
    // Whether an array's length is one value through the loop: a text's, and a typed array's but where
    // the loop may run code that resizes the buffer under it. A plain array's moves with a push, or with
    // a store past its end.
    const lengthLasts = (a) => { const t = tagOf(core(kindOfExpr(a))); return t === K.STRING || t === K.TYPED && (!ctx.features.resizable || quietNames() != null) }
    // An int32 as written that is one value through the loop: a name the emitter holds to one, or bit
    // operations, sums and such lengths of Numbers the loop does not write. (An element and a field move
    // with a store, a call's answer with anything; a name that reads as an int32 as written may be a
    // fraction, `{ length: 2.5 }`'s, and an operand that is no Number runs its valueOf on every trip.)
    const steadyInt = (e) => typeof e === 'string' ? stableBound(e) && !loopWrites.has(e) && (int32Held(e) || isNumberKind(e))
      : !Array.isArray(e) ? false : e[0] == null ? typeof e[1] === 'number'
      : e[0] === '.' ? e[2] === 'length' && e.length === 3 && typeof e[1] === 'string' && stableBound(e[1]) && !loopWrites.has(e[1]) && lengthLasts(e[1])
      : (BITWISE.has(e[0]) || e[0] === '+' || e[0] === '-' || e[0] === '*') && e.length === 3 && steadyInt(e[1]) && steadyInt(e[2])
    // (the names whose values reach an element index: indexNames)
    const reaching = indexNames(loop, loopWrites, intArray)
    let counterBound = null
    if (loop[0] === 'for' && loop[1]?.[0] === 'let' && loop[1].length === 2 &&
        loop[1][1]?.[0] === '=' && typeof loop[1][1][1] === 'string' &&
        BOUND_TESTS.has(loop[2]?.[0])) {
      const n = loop[2][2], counter = loop[1][1][1], init = loop[1][1][2]
      const up = loop[2][0][0] === '<', inclusive = loop[2][0].length === 2
      const comparison = up ? '<' : '>', adjust = inclusive ? up ? 1 : -1 : 0
      const direction = up !== inclusive ? 'ceil' : 'floor'
      const rounded = callNode(`math.${direction}`, n)
      const bound = ['>>', adjust ? ['+', rounded, [null, adjust]] : rounded, [null, 0]]
      // A counter entering from names (`for (let j = lim; j < num; j++)`) starts at
      // an int32 where each is one: a name an int32 by construction as it is, any
      // other the loop only reads under the copy's test of its word (`lim === (lim$ =
      // lim | 0)`). Its start then ranges over the words', the rounded bound the rest.
      const entryNames = init?.[0] == null ? [] : boundTerms(init)
      const entryWords = entryNames?.filter(x => !int32Held(x)) ?? []
      const entryOk = entryNames != null && entryWords.every(x => outerOk(x) && !loopWrites.has(x) && mayBeNumber(x))
      // (a start past the word at an end, `cy - 1`, is held within it by a test of its own)
      const wordRange = e => intExprRange(e, x => entryNames.includes(x) ? [I32_MIN, I32_MAX] : null)
      const from = entryOk ? wordRange(init) : null, starts = []
      if (from?.[0] < I32_MIN) starts.push(['>=', cloneNode(init), [null, I32_MIN]])
      if (from?.[1] > I32_MAX) starts.push(['<=', cloneNode(init), [null, I32_MAX]])
      const entryRange = e => e === init && starts.length ? [Math.max(from[0], I32_MIN), Math.min(from[1], I32_MAX)] : wordRange(e)
      // A counter tested at a literal offset (`i + 1 < n`) or stepped by more than one (`i += 2`)
      // passes the bound by the offset and the step's excess: the guard holds the bound that much
      // inside the word, so the counter and its tested sum stay int32s of the copy.
      const test = loop[2][1], shift = nameShift(test, counter)
      const cond = [comparison, test, bound]
      const range0 = entryOk && shift != null ? forCounterRange(loop[1], cond, loop[3], counter, entryRange) : null
      const past = !range0 ? 0 : up ? Math.max(range0.test[1], range0.test[1] + shift) - I32_MAX : I32_MIN - Math.min(range0.test[0], range0.test[0] + shift)
      const min = -2147483648 - Math.min(0, adjust) + (!up && past > 0 ? past : 0), max = 2147483647 - Math.max(0, adjust) - (up && past > 0 ? past : 0)
      const range = past > 0 ? forCounterRange(loop[1], cond, loop[3], counter, e => e === bound ? [min + adjust, max + adjust] : entryRange(e)) : range0
      const fits = range && Math.min(range.test[0], range.test[0] + shift) >= I32_MIN && Math.max(range.test[1], range.test[1] + shift) <= I32_MAX
      // (a counter its bound's hull keeps in a word takes no copy for the bound)
      const knownBound = intExprRange(n, declaredHull)
      const counted = knownBound && forCounterRange(loop[1], loop[2], loop[3], counter, e => e === n ? knownBound : intExprRange(e, declaredHull), loop[4])
      const alreadyBounded = counted && Math.min(counted.test[0], counted.test[0] + (shift ?? 0)) >= I32_MIN && Math.max(counted.test[1], counted.test[1] + (shift ?? 0)) <= I32_MAX
      const terms = stableTerms(n)
      // (the trips: a literal start, a unit step up, a Number's `++i`: src/normalize.js; the counter itself tested)
      const counts = up && init?.[0] == null && Number.isInteger(init[1]) && COUNTS.has(loop[3]?.[0]) && !/^-/.test(loop[3][0])
      if (terms && !captured.has(counter) && !writesIn(loop[4]).has(counter) && fits &&
          !alreadyBounded && !intExprRange(n) && !(typeof n === 'string' && readsHeld(n)))
        counterBound = { name: n, terms, bound, comparison, testAt: 2, min, max, words: entryWords, starts,
          trip: counts && shift === 0 ? { n, adj: inclusive ? 1 : 0, entry: init[1] } : null }
      // A counter tested at the offset of a name the loop only reads (`i + lag < n`): against the bound
      // rounded less the name, a word by the guard's test (the file's header).
      const by = shift == null && entryOk ? offsetName(test, counter) : null
      const c = by?.name
      if (c != null && c !== n && stableBound(c) && !loopWrites.has(c) && mayBeNumber(c) && !captured.has(counter) && !writesIn(loop[4]).has(counter)) {
        const heldC = int32Held(c)
        const nRange = typeof n === 'string' ? null : intExprRange(n)
        const intN = typeof n === 'string' ? int32Held(n) && steadyInt(n) : !!nRange && nRange[0] >= I32_MIN && nRange[1] <= I32_MAX && steadyInt(n)
        const nTerms = intN ? [] : stableTerms(n)
        const diff = nTerms && ['-', intN ? cloneNode(n) : callNode(`math.${direction}`, cloneNode(n)), c]
        const shifted = diff && ['>>', adjust ? ['+', diff, [null, adjust]] : diff, [null, 0]]
        const span = shifted && forCounterRange(loop[1], [comparison, counter, shifted], loop[3], counter, e => e === shifted ? [min + adjust, max + adjust] : entryRange(e))
        // (two int32s whose difference the emitter holds within the word need no copy)
        const rn = intN ? intExprRange(n) : null, rc = heldC ? intExprRange(c) : null
        const narrow = rn && rc && rn[0] - rc[1] >= I32_MIN && rn[1] - rc[0] <= I32_MAX
        if (span && span.test[0] >= I32_MIN && span.test[1] <= I32_MAX && !narrow)
          counterBound = { name: diff, terms: [...nTerms, ...heldC ? [] : [c]], bound: shifted, comparison, testAt: 2, min, max, starts,
            words: [...entryWords, ...heldC ? [] : [c]], offsetAt: by.at, label: c,
            trip: counts && !intN ? { n: ['-', cloneNode(n), c], adj: inclusive ? 1 : 0, entry: init[1] } : null }
      }
    }
    // A while counter has an observable entry outside the loop. Capture its
    // word only behind the same exact-entry guard, then reserve room for every
    // positive step before the next comparison (including the final landing).
    // (an element of an integer typed array ranges over its type, and a sum, difference or
    // literal product of such over theirs: a byte read bounds a down-counting inner loop's
    // trips, a run of a byte plus one a counter's step)
    // (`held`: of a value that is a Number whatever a read in it finds, which a step's is: a read that
    // misses is no Number, and a sum, a difference or a product of it none, so the name it steps is NaN
    // as written where a word would step by nothing; under a mask or a shift it is an int32 either way.
    // A count may be no Number: the loop it bounds runs no round)
    const elementRange = (e, held = false) => {
      if (!Array.isArray(e)) return intExprRange(e)
      if (e[0] === '[]' && e.length === 3 && typeof e[1] === 'string' && intArray(e[1])) return held ? null : ELEMENT_RANGES[ctorOf(e[1])] ?? null
      if ((e[0] === '+' || e[0] === '-') && e.length === 3) { const a = elementRange(e[1], held), b = elementRange(e[2], held); return a && b ? (e[0] === '+' ? [a[0] + b[0], a[1] + b[1]] : [a[0] - b[1], a[1] - b[0]]) : null }
      if (e[0] === '*' && e.length === 3) { const k = constIntExpr(e[1]) ?? constIntExpr(e[2]); const a = k != null ? elementRange(constIntExpr(e[1]) != null ? e[2] : e[1], held) : null; return a && k != null ? (k >= 0 ? [a[0] * k, a[1] * k] : [a[1] * k, a[0] * k]) : null }
      // (a mask, an unsigned shift, a conditional of such: a code's field, `(code & 15) + 3`)
      if (e[0] === '&' && e.length === 3) { const m = constIntExpr(e[1]) ?? constIntExpr(e[2]); return m != null && m >= 0 && m <= 0x7fffffff ? [0, m] : null }
      if (e[0] === '>>>' && e.length === 3) { const k = constIntExpr(e[2]); return k != null && (k & 31) >= 1 ? [0, 2 ** (32 - (k & 31)) - 1] : null }
      if (e[0] === '?:' && e.length === 4) { const a = elementRange(e[2], held), b = elementRange(e[3], held); return a && b ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])] : null }
      return intExprRange(e)
    }
    const heldRange = (e) => elementRange(e, true)
    // (the round's own test: a nested loop entered under it runs at least once, canonical-bounds.js)
    const budget = { constInt: constIntExpr, evRange: elementRange, stepRange: heldRange, closureWrites: captured, roundTest: loop[0] === 'while' ? loop[1] : loop[0] === 'for' ? loop[2] : null }
    // whether every completed round of the `while` moves its counter by one or more, up or down: it runs
    // at most its bound's count of times, and within the body lies between its entry and the bound
    const steps = (loop, counter, down = false) => minAdvanceBudget(loop[2], counter, { ...budget, roundTest: loop[1], down }) >= 1
    // (a counter entering as a literal needs no test of its own word: the copy takes it as read)
    const entryOf = (counter) => typeof counter === 'string' && already(counter) ? literalEntry(parent, idx, counter) : null
    // A bound that is a word as written (`n | 0`, a literal) holds a counter entering from no literal to a
    // word as a bound of unknown integrality does: the counter's own test (`r === (r$ = r | 0)`, a
    // permutation's carry, which other loops step down and up) is what the copy needs, and the bound, its
    // own word, is tested only within the word by the loop's advance. A literal entry the emitter proves.
    const wordBound = (counter, n) => {
      if (typeof counter !== 'string' || entryOf(counter) != null || !reaching.has(counter)) return false
      if (typeof n === 'string') return int32Held(n) && steadyInt(n)
      const r = steadyInt(n) ? intExprRange(n) : null
      return !!r && r[0] >= I32_MIN && r[1] <= I32_MAX
    }
    // (the copy's word of such a bound is the bound, named after it, a literal's 'word')
    // (and its range, which the guard tests no further than the copy needs: a literal, not at all)
    const wordLabel = (n) => ({ label: typeof n === 'string' ? n : 'word', range: intExprRange(n) ?? [I32_MIN, I32_MAX] })
    if (loop[0] === 'while' && (loop[1]?.[0] === '<' || loop[1]?.[0] === '<=')) {
      const counter = loop[1][1], n = loop[1][2], inclusive = loop[1][0] === '<='
      const word = wordBound(counter, n), terms = word ? [] : stableTerms(n)
      if (typeof counter === 'string' && outerOk(counter) && mayBeNumber(counter) && terms && (word || !intExprRange(n) && !(typeof n === 'string' && readsHeld(n)))) {
        const advance = maxAdvanceBudget(loop[2], counter, budget)
        if (advance > 0 && advance <= 2147483647) {
          const rounded = word ? n : callNode(inclusive ? 'math.floor' : 'math.ceil', n)
          const entry = entryOf(counter)
          counterBound = { name: n, terms, counter, entry, testAt: 1, comparison: '<', ...(word ? wordLabel(n) : {}),
            bound: ['>>', inclusive ? ['+', rounded, [null, 1]] : rounded, [null, 0]],
            min: -2147483648, max: 2147483647 - advance + (inclusive ? 0 : 1),
            // (the trips: a literal start, a step up every time round)
            trip: entry != null && steps(loop, counter) ? { n, adj: inclusive ? 1 : 0, entry } : null }
        }
      }
    }
    // Counting down (`while (x > n)`, every write of x a decrement): the same, mirrored. For an
    // integer x, `x > n` is `x > floor(n)` and `x >= n` is `x > ceil(n) - 1`; the guard holds
    // that bound above the word's floor by the loop's descent, so no step of it wraps.
    if (loop[0] === 'while' && (loop[1]?.[0] === '>' || loop[1]?.[0] === '>=')) {
      const counter = loop[1][1], n = loop[1][2], inclusive = loop[1][0] === '>='
      const word = wordBound(counter, n), terms = word ? [] : stableTerms(n)
      if (typeof counter === 'string' && outerOk(counter) && mayBeNumber(counter) && terms && (word || !intExprRange(n) && !(typeof n === 'string' && readsHeld(n))) &&
          steps(loop, counter, true)) {
        const descent = maxMovementBudget(loop[2], counter, budget)
        if (descent > 0 && descent <= 2147483647) {
          const rounded = word ? n : callNode(inclusive ? 'math.ceil' : 'math.floor', n)
          counterBound = { name: n, terms, counter, entry: null, testAt: 1, comparison: '>', ...(word ? wordLabel(n) : {}),
            bound: ['>>', inclusive ? ['-', rounded, [null, 1]] : rounded, [null, 0]],
            min: -2147483648 + descent - (inclusive ? 0 : 1), max: 2147483647, trip: null }
        }
      }
    }
    // State/presence copies belong to leaf loops. A surrounding scan may
    // still need a bounded counter, or its cursors' words, even when its work
    // contains another loop (the trips decide below).
    const nested = some(loop, n => n !== loop && LOOPS.has(n[0]))
    // a module binding the loop cannot change reads as a local would: the copy snapshots it
    // (one the program already holds to an integer range, a constant, needs no copy)
    const stableGlobal = (n) => !outerOk(n) && !inner.has(n) && !locals.has(n) && ctx.scope.globals.has(n) && !intExprRange(n) && stableBound(n)
    const indexed = [...reaching].filter(n => (outerOk(n) || stableGlobal(n)) && !already(n) && mayBeNumber(n))
    // the names a counter is tested against (`i < n`, n read from a parameter): the
    // counter is an int32 only where they are
    // (not an export's own parameter: the host's value there keeps the boundary's representation;
    // nor a module binding only the counter's test reads: its rounded bound answers that test)
    const testOnly = n => counterBound?.terms.includes(n) && !loop.some((part, i) => i > 0 && i !== counterBound.testAt && refsName(part, n))
    const bounds = [...boundNames(loop)].filter(n => (outerOk(n) || stableGlobal(n) && !testOnly(n)) && !loopWrites.has(n) && !already(n) && mayBeNumber(n) &&
      !(func && isExported(func) && params.has(n)))
    // a cursor the loop moves other than by a constant step (`p = (p + 1) % N`), or a
    // counter's bound of unknown integrality: an index made of names the loop only reads
    // or counts, under a bound that is an integer, is affine over its counters, which the
    // typed-bounds versioning already proves; nor is such an index a Number to copy for
    // a divisor of an index's remainder or truncated quotient the program does not hold above zero
    // (one dividing only fractions, `(x / cell) | 0` over a float element, buys no word's
    // division: the quotient stays a float's whatever the divisor, and a test holding the
    // divisor to an int32 would fail where the loop runs)
    const allDivisors = [...divisorNames(loop, loopWrites, reaching)].filter(([n, dividends]) => (outerOk(n) || stableGlobal(n)) && !loopWrites.has(n) && !inner.has(n) && mayBeNumber(n) &&
      !(intExprRange(n)?.[0] >= 1) && !(view?.hullOf?.(n)?.[0] >= 1) && !(func && isExported(func) && params.has(n)) &&
      dividends.some(a => !fractional(a))).map(([n]) => n)
    // (one an int32 by construction, a length, needs no word of its own: the copy tests it above zero as it is,
    // and keeps what an enclosing guard proved of it)
    const divisors = allDivisors.filter(n => !readsHeld(n)), heldDivisors = allDivisors.filter(n => readsHeld(n))
    const names = bounds.length || allDivisors.length || indexed.some(n => loopWrites.has(n) && !counts(loop, n)) ? [...new Set([...indexed, ...bounds, ...divisors])] : []
    // A walk over links: `while (c >= 0)` over a local the loop writes only as an
    // element of one int32 array (`j = gnext[j]`, a cell's chain of next
    // pointers), last in its round, declared before the loop and dead after it.
    // Its writes are integers or a miss, undefined, which ends the walk as
    // written; the copy's word reads a missed element as -1 and ends there too.
    const linkWalk = (() => {
      if (loop[0] !== 'while' || !Array.isArray(loop[1]) || loop[1].length !== 3 || !Array.isArray(parent) || (parent[0] !== ';' && parent[0] !== '{}')) return null
      const [op, c, lim] = loop[1]
      if (typeof c !== 'string' || !outerOk(c) || !mayBeNumber(c) || !Array.isArray(lim) || lim[0] != null || !(op === '>=' && lim[1] === 0 || op === '>' && lim[1] === -1)) return null
      const list = loop[2]?.[0] === '{}' ? loop[2][1] : loop[2]
      if (!Array.isArray(list) || list[0] !== ';') return null
      const values = loopWrites.get(c)
      if (!values?.length) return null
      let A = null
      for (const v of values) {
        if (!Array.isArray(v) || v[0] !== '[]' || v.length !== 3 || typeof v[1] !== 'string' || !intArray(v[1]) || loopWrites.has(v[1]) || !(outerOk(v[1]) || !locals.has(v[1]) && ctx.scope.globals.has(v[1])) || (A != null && A !== v[1])) return null
        const found = new Set()
        if (!integral(v[2], found) || ![...found].every(x => x === c || already(x))) return null
        A = v[1]
      }
      // (the one write, a statement of the round after which nothing reads the name)
      const at = list.findIndex((st, k) => k > 0 && Array.isArray(st) && st[0] === '=' && st[1] === c)
      if (at < 0 || values.length !== 1 || list.slice(at + 1).some(st => refsName(st, c, REFS_THROUGH_ARROWS))) return null
      if (!parent.slice(1, idx).some(st => Array.isArray(st) && (st[0] === 'let' || st[0] === 'const') && st.slice(1).some(d => Array.isArray(d) && d[0] === '=' && d[1] === c))) return null
      if (parent.slice(idx + 1).some(st => refsName(st, c, REFS_THROUGH_ARROWS))) return null
      return { c, A }
    })()
    if (linkWalk && !names.includes(linkWalk.c)) names.push(linkWalk.c)
    const counters = counterBound?.counter && counterBound.entry != null ? [counterBound.counter] : []
    if (counterBound?.counter && !counters.length && !names.includes(counterBound.counter)) names.push(counterBound.counter)
    for (const x of counterBound?.words ?? []) if (!names.includes(x)) names.push(x)
    let numbers = [...numberNames(loop, loopWrites, inner, kindOf, kindOfExpr, outerOk)].filter(n => !indexed.includes(n))
    // a Number the loop carries (`z1 = x - a1 * y`): what it only reads converts once per use, as it would
    if (!numbers.some(n => loopWrites.has(n))) numbers = []
    const present = [...presentNames(loop, loopWrites, kindOf, outerOk)]
    // (a module array that may be missing: tested once where a cursor or a word of the copy needs the loop to run without a throw)
    const presentGlobals = [...presentNames(loop, loopWrites, kindOf, n => !outerOk(n) && stableGlobal(n))]
    let needPresence = false
    // The trips of a loop as an expression at this loop's entry, where its
    // counter starts at a literal, steps up by one or more every time round and
    // tests a bound of names the loop holds: `max(0, ceil(n) + adj - entry)`,
    // a k-th of that rounded up where a `for` steps by a literal k (a frame's
    // slices, `s += 20`, around its channels). Null where the loop may run on
    // past any such count.
    const tripNames = new Set()
    const tripsOf = (trip) => {
      if (!trip) return null
      const ns = boundTerms(trip.n)
      if (!ns || !ns.every(x => !loopWrites.has(x) && stableBound(x))) return null
      for (const x of ns) tripNames.add(x)
      if (typeof trip.entry !== 'number') for (const x of boundTerms(Array.isArray(trip.entry) && trip.entry[0] === 'u-' ? trip.entry[1] : trip.entry) ?? []) tripNames.add(x)
      const span = ['-', ['+', callNode('math.ceil', trip.n), [null, trip.adj]], typeof trip.entry === 'number' ? [null, trip.entry] : cloneNode(trip.entry)]
      const count = trip.by > 1 ? ['()', 'math.ceil', ['/', span, [null, trip.by]]] : span
      return ['()', 'math.max', [',', [null, 0], count]]
    }
    const tripOfLoop = (node, p, i) => {
      if (node[0] === 'while' && (node[1]?.[0] === '<' || node[1]?.[0] === '<=') && typeof node[1][1] === 'string') {
        const c = node[1][1], entry = already(c) ? literalEntry(p, i, c) : null
        return entry != null && steps(node, c)
          ? { n: node[1][2], adj: node[1][0] === '<=' ? 1 : 0, entry, counter: c } : null
      }
      // (a conjunction runs at most as often as its conjunct on the counter allows: `b < 8 && ip < n`)
      const counterTest = (cond, iv) => Array.isArray(cond) && cond[0] === '&&' && cond.length === 3 ? counterTest(cond[1], iv) ?? counterTest(cond[2], iv)
        : Array.isArray(cond) && (cond[0] === '<' || cond[0] === '<=') && cond[1] === iv ? cond : null
      const test = node[0] === 'for' && node[1]?.[0] === 'let' && Array.isArray(node[1][1]) && typeof node[1][1][1] === 'string' ? counterTest(node[2], node[1][1][1]) : null
      // (a bound the head declares beside the counter, `for (let i = 0, l = data.length; i < l; i++)`: the trips read its value)
      const headBound = (bound) => {
        if (typeof bound !== 'string') return bound
        for (let k = 2; k < node[1].length; k++) { const d = node[1][k]; if (Array.isArray(d) && d[0] === '=' && d[1] === bound && !writesIn(node[4]).has(bound)) return d[2] }
        return bound
      }
      if (node[0] === 'for' && node.length === 5 && node[1]?.[0] === 'let' && node[1].length >= 2 && node[1][1]?.[0] === '=' &&
          typeof node[1][1][1] === 'string' && (node[1][1][2]?.[0] == null && Number.isInteger(node[1][1][2][1]) || stableEntry(node[1][1][2])) &&
          test && !writesIn(node[4]).has(node[1][1][1]) &&
          // (a declaration beside the counter that reads it, `saved = i--`, moves its entry: no trips)
          node[1].slice(2).every(d => Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && !writesIn(node[4]).has(d[1]) && !refsName(d[2], node[1][1][1], REFS_THROUGH_ARROWS))) {
        const step = node[3]?.[0] === 'postfix' ? node[3][1] : node[3]
        const init = node[1][1][2], bound = headBound(test[2])
        // (a step by a literal k runs a k-th of a unit step's trips, rounded up: `for (s = 0; s < n; s += 20)` ceil(n / 20) times)
        const by = step?.[0] === '++' || step?.[0] === '+1' ? 1 : step?.[0] === '+=' && step[2]?.[0] == null && Number.isInteger(step[2][1]) && step[2][1] >= 1 ? step[2][1] : null
        // (an entry of stable names is the trips' expression: `for (let k = -r; k <= r; k++)` runs 2r + 1 times)
        return by != null && step[1] === node[1][1][1] && (typeof bound !== 'string' || !node[1].slice(2).some(d => d[1] === bound))
          ? { n: bound, adj: test[0] === '<=' ? 1 : 0, entry: init[0] == null ? init[1] : init, counter: node[1][1][1], by } : null
      }
      return null
    }
    // an entry of stable names and literals by sums, differences, products and a leading minus
    const stableEntry = (e) => { const ns = boundTerms(Array.isArray(e) && e[0] === 'u-' && e.length === 2 ? e[1] : e); return !!ns && ns.length > 0 && ns.every(x => !loopWrites.has(x) && stableBound(x)) }
    const sum = (terms) => terms.reduce((a, b) => ['+', a, b])
    let resets = null   // the literal resets of the cursor whose advance is being read
    const stepOf = (n) => litStep(n, n[1])
    // A step of `c` inside an expression of the statement `st` (`buf[w++] = v`,
    // `const d = a[r++]`, `const a = s[r++], b = s[r++]`) moves after the
    // statement in the copy, as one step of its word (a step the word's own
    // storage reads as its `| 0`), each occurrence reading the word plus the
    // steps before it: a declaration, an assignment or an expression statement
    // every occurrence of `c` in which is a literal step, none under a
    // conditional operator (an arm may not run) and none in a closure.
    const hoistableStep = (st, c) => {
      const n = Array.isArray(st) && st[0] === 'postfix' ? st[1] : st
      if (!Array.isArray(n) || n[0] === ';' || n[0] === '{}' || n[0] === 'if' || n[0] === 'label' || ALL_LOOPS.has(n[0]) || LEAVES.has(n[0]) || n[0] === 'switch' || TRY.has(n[0])) return false
      let refs = 0, steps = 0, ok = true
      const walk = (m, cond) => {
        if (!Array.isArray(m)) return
        if (m[0] === '=>') { if (refsName(m, c, REFS_THROUGH_ARROWS)) ok = false; return }
        const branch = m[0] === '&&' || m[0] === '||' || m[0] === '??' || m[0] === '?:'
        for (let k = 1; k < m.length; k++) {
          if (m[k] === c) { refs++; if (cond) ok = false }
          walk(m[k], cond || (branch && k > 1))
        }
        if (MUTATE_OPS.has(m[0]) && m[1] === c) { steps++; if (litStep(m, c) == null) ok = false }
      }
      walk(n, false)
      return ok && steps >= 1 && refs === steps
    }
    // A cursor's step by a stride the loop holds (`k += nCh * 3`, a record's channel
    // count): an integral expression of stable names the loop does not write. The
    // guard holds it to a non-negative int32, so the cursor advances by it at every
    // step, and the copy steps by its word, read once before the loop.
    const strideOf = (n, c) => {
      if (!Array.isArray(n) || n[0] !== '+=' || n[1] !== c || constIntExpr(n[2]) != null) return null
      const found = new Set()
      return integral(n[2], found, intArray) && found.size && !fractional(n[2]) && [...found].every(x => x !== c && !loopWrites.has(x) && stableBound(x) && mayBeNumber(x)) ? n[2] : null
    }
    let strided = null   // the stride steps of the cursor whose advance is being read: [node, stride]
    // What `c` advances by over one run of `node`, as terms, or null: a step
    // by a non-negative literal, a statement or (`wide`: a cursor entering from
    // no literal, which the emitter's own cursor proofs cannot type) inside one
    // the copy can move it after; a nested loop, its head's and its trips times
    // its body's (a version, by the loop as written), none in its test or step;
    // nothing else.
    const inHead = (l, c, wide) => l[0] === 'for' ? perIteration(l[1], c, l, 1, true, l[1], wide) : []
    const perIteration = (node, c, p = null, i = 0, stmt = false, host = null, wide = false) => {
      if (!Array.isArray(node)) return []
      if (node[0] === '=>') return refsName(node, c) ? null : []
      const v = versions.get(node)
      if (v) {
        const t = tripsOf(v.trip)
        if (!t) return refsName(node, c) ? null : []
        const head = inHead(v.loop, c, wide)
        const inner = v.advances.get(c) ?? (loopWrites.has(c) ? perIteration(v.loop[v.loop[0] === 'for' ? 4 : 2], c, null, 0, true, null, wide) : [])
        return head && inner && inner !== RING ? inner.length ? [...head, ['*', t, sum(inner)]] : head : null
      }
      if (LOOPS.has(node[0])) {
        // (a step in the loop's own test or step runs as often as the test does)
        if (refsName(node[node[0] === 'for' ? 2 : 1], c) || node[0] === 'for' && refsName(node[3], c)) return null
        const head = inHead(node, c, wide), lb = node[node[0] === 'for' ? 4 : 2], t = tripsOf(tripOfLoop(node, p, i))
        if (!t) return refsName(lb, c) ? null : head
        const single = Array.isArray(lb) && lb[0] !== ';' && lb[0] !== '{}'
        const inner = perIteration(lb, c, null, 0, true, single ? lb : null, wide)
        return head && inner ? inner.length ? [...head, ['*', t, sum(inner)]] : head : null
      }
      if (node[0] === 'postfix') return perIteration(node[1], c, p, i, stmt, host, wide)
      // (a reset to a literal: no advance, a floor the budget starts from)
      const reset = litReset(node, c)
      if (reset != null) { resets?.push(reset); return [] }
      if (MUTATE_OPS.has(node[0]) && node[1] === c) {
        const k = stepOf(node)
        const e = k == null && stmt && strided ? strideOf(node, c) : null
        if (e != null) { strided.push([node, e]); return [e] }
        return k != null && (stmt || wide && host != null && hoistableStep(host, c)) ? k ? [[null, k]] : [] : null
      }
      const list = node[0] === ';' || node[0] === '{}'
      const out = []
      for (let k = 1; k < node.length; k++) {
        // (an arm of an `if` that is one statement hosts a step inside it, which moves after it, for a wide cursor)
        const arm = node[0] === 'if' && k >= 2
        const terms = perIteration(node[k], c, node, k, list || wide && arm, list || arm ? node[k] : host, wide)
        if (!terms) return null
        out.push(...terms)
      }
      return out
    }
    // Cursors: a local declared outside the loop that the loop only steps up
    // by literals (`j++` per pixel), integral by every write of it. Its advance
    // over the loop is the trips times one run's; where the entry plus that
    // fits i32, the copy steps its own word (every step a `| 0`, so its
    // storage is the word). A step inside an inner loop counts that loop's
    // trips: an inner copy's, which recorded them, or a loop as written.
    // (a loop under a literal bound counts its trips too: its cursors need no guard of the bound)
    const ownTrip = counterBound?.trip ?? tripOfLoop(loop, parent, idx)
    // Integers a while writes itself by other than literal steps (`ix = 2 *
    // (id - 1)`, `id *= 4`, `i0 += id`): no proof bounds them, as they grow
    // until a test of another name stops them, and for some inputs they do
    // leave the word. The copy holds them as words while they lie in a box,
    // [0, 2^k - 1]: tested at each head where a round can carry one out of it
    // (`if (id > 2^k - 1) leave`), once at entry where every write of a round
    // keeps it in, and not at all on the side the loop's own test bounds; the
    // names they are computed from, and the names its indices and tests read
    // that it does not write, the bound among them, lie in the box too, tested
    // once, each an int32 of the copy. The interval proof of the copy's round
    // under those tests (type/interval-proof.js, the walk the emitter's
    // analysis runs) shows every write of a held name a word, so the copy takes
    // it as one (`| 0`, the identity there); k is the widest for which it does,
    // inner loops included. Where a head's test fails, the copy leaves for the
    // loop as written at that head, over the names it wrote back: a head is a
    // state both forms share, and the loop's test, pure, runs once there either way.
    const boxFound = (() => {
      if (!func || !pending.tiered || counterBound || loop[0] !== 'while' || !Array.isArray(loop[1]) || !Array.isArray(parent) || (parent[0] !== ';' && parent[0] !== '{}')) return null
      if (some(loop[1], n => n[0] != null && (!PURE_TEST.has(n[0]) || n[0] === '()' && n.length !== 2))) return null
      // (a loop that runs user code is its calls' time, and a copy of it doubles them: no box)
      if (quietNames() == null) return null
      // the loops inside, the names their tests and the loop's read, and each statement of a round that writes a name
      // (one inside a nested loop, an inner version or an expression is no statement of the round: not held)
      const nestTests = new Set(), writes = new Map(), off = new Set()
      walkAst(['', loop[1]], { enter: m => { for (let i = 1; i < m.length; i++) if (typeof m[i] === 'string') nestTests.add(m[i]) } })
      const slot = (p, i) => p[0] === ';' && i >= 1 || p[0] === 'if' && i >= 2 || p[0] === '{}' && i === 1 || p[0] === 'while' && i === 2
      const visit = (n, p, i, round) => {
        if (!Array.isArray(n) || n[0] === '=>' || n[0] === 'str') return
        if (versions.has(n) || n !== loop && ALL_LOOPS.has(n[0])) {
          round = false
          const t = n[0] === 'for' ? n[2] : n[0] === 'while' ? n[1] : null
          if (t) walkAst(['', t], { enter: m => { for (let k = 1; k < m.length; k++) if (typeof m[k] === 'string') nestTests.add(m[k]) } })
        }
        const w = n[0] === 'postfix' ? n[1] : n
        if (Array.isArray(w) && MUTATE_OPS.has(w[0]) && typeof w[1] === 'string') {
          if (!round || !slot(p, i) || w !== n && !COUNTS.has(w[0])) off.add(w[1])
          else { const l = writes.get(w[1]); const at = { p, i, node: w }; if (l) l.push(at); else writes.set(w[1], [at]) }
          if (w !== n) return
          for (let k = 2; k < w.length; k++) visit(w[k], w, k, false)
          return
        }
        for (let k = 1; k < n.length; k++) visit(n[k], n, k, round)
      }
      visit(loop[2], loop, 2, true)
      const candidate = [...locals].filter(n => writes.has(n) && !off.has(n) && outerOk(n) && mayBeNumber(n) && n !== linkWalk?.c &&
        n !== counterBound?.counter && loopWrites.get(n).every(v => v !== null && integral(v, new Set(), intArray)))
      // (those an index reads, written other than by literal steps and resets: a name only so written
      // is a cursor's, a ring's among them, under its budget with no test per round; and a loop that
      // indexes nothing by them, `while (x >= w) x -= w`, buys nothing for its guard; then those a
      // held name is computed from, and those the loop's test reads)
      const cursorLike = (n) => writes.get(n).every(({ node }) => litStep(node, n) != null || litReset(node, n) != null || COUNTS.has(node[0]))
      const held = candidate.filter(n => !cursorLike(n) && reaching.has(n))
      if (!held.length) return null
      // (a name under a bit operation among them: `(q << 1) - st`)
      const take = (e) => walkAst(['', e], { enter: m => { for (let i = 1; i < m.length; i++) if (candidate.includes(m[i]) && !held.includes(m[i])) held.push(m[i]) } })
      take(loop[1])
      for (let k = 0; k < held.length; k++) for (const v of loopWrites.get(held[k])) take(v)
      // the names the box reads: what the held names are computed from, what an index or a test of the nest reads
      const reads = new Set([...reaching, ...nestTests])
      for (const w of held) for (const v of loopWrites.get(w)) integral(v, reads, intArray)
      // (a word as written: every write of it a literal, a bit operation or a length, none a step)
      const asWord = (n) => locals.has(n) && !params.has(n) && some(body, m => (m[0] === 'let' || m[0] === 'const') && m.slice(1).some(d => Array.isArray(d) && d[0] === '=' && d[1] === n)) &&
        !some(body, m => MUTATE_OPS.has(m[0]) && m[1] === n && m[0] !== '=') && (bodyWrites.get(n) ?? NO_WRITES).every(v => selects(v, false, new Set([n])))
      const stable = [...reads].filter(n => typeof n === 'string' && !held.includes(n) && !inner.has(n) && !loopWrites.has(n) && (outerOk(n) || stableGlobal(n)) &&
        mayBeNumber(n) && !intExprRange(n) && !fractional(n))
      // every name the loop's test reads is held, in the box, or a literal: its test reads no conversion
      if (some(loop[1], m => m.some((x, i) => i > 0 && typeof x === 'string' && !held.includes(x) && !stable.includes(x)))) return null
      // Each held name's value where the loop is entered: a literal, a word an operator made of names
      // the box holds (`id = n2 << 1`), the copy's word of it read as written; else a word its test shows.
      const entries = new Map()
      for (const w of held) {
        for (let i = idx - 1; i >= 1; i--) {
          const st = parent[i]
          if (!Array.isArray(st)) continue
          const e = declared(st, w) ?? (st[0] === '=' && st[1] === w ? st[2] : null)
          if (e != null) {
            if (Array.isArray(e) && e[0] == null && Number.isInteger(e[1]) && e[1] >= I32_MIN && e[1] <= I32_MAX && !Object.is(e[1], -0)) entries.set(w, { lit: e[1] })
            // (its names unchanged since: the walk reads it over theirs, in the box)
            else if (Array.isArray(e) && BITWISE.has(e[0]) && (e[0] !== '>>>' || isLitShift(e)) && !parent.slice(i + 1, idx).some(s => some(s, m => m[0] === '=>' || MUTATE_OPS.has(m[0]) && typeof m[1] === 'string' && refsName(e, m[1]))))
              entries.set(w, { word: e })
            break
          }
          if (some(st, m => m[0] === '=>' || MUTATE_OPS.has(m[0]) && m[1] === w)) break
        }
      }
      // The proof's copy: the held names and the stable ones the copy aliases under names of their
      // own, a test of both ends of each held name at each head, the word entries assigned before.
      const ownWord = new Set(stable.filter(asWord))
      // (never -0 as written: a literal other than -0, a bit operation, a length, a choice among such, a
      // local so written; `const z = -0`, `Math.min(0, -0)` and a parameter, which is what its calls pass,
      // may be -0, and such a word of the box is tested for it)
      const plusZero = (e, seen = new Set()) => typeof e === 'string'
        ? locals.has(e) && !params.has(e) && (seen.has(e) || (seen.add(e), (bodyWrites.get(e) ?? NO_WRITES).length > 0 && bodyWrites.get(e).every(v => v != null && plusZero(v, seen))))
        : Array.isArray(e) && (e[0] == null ? typeof e[1] === 'number' && !Object.is(e[1], -0)
          : e[0] === '?:' && e.length === 4 ? plusZero(e[2], seen) && plusZero(e[3], seen)
          : e[0] === '()' && e.length === 2 ? plusZero(e[1], seen)
          : e[0] === '()' && e.length === 3 && (e[1] === 'math.min' || e[1] === 'math.max') && e[2]?.[0] === ',' ? e[2].slice(1).every(a => plusZero(a, seen))
          : BITWISE.has(e[0]) || e[0] === '.' && e[2] === 'length')
      const zeroTested = new Set([...ownWord].filter(n => !plusZero(n)))
      const P = new Map([...held, ...stable.filter(n => !ownWord.has(n))].map(n => [n, `${n}${T}box`]))
      const clone = cloneWithSubst(loop, new Map(), P), from = clonedFrom(loop, clone), rounds = stmtsOf(clone[2])
      const pre = [...entries].filter(([, e]) => e.word).map(([w, e]) => ['=', P.get(w), cloneWithSubst(e.word, new Map(), P)])
      const leave = ['{}', [';', ['break']]]
      const cache = new Map()
      const run = (k) => {
        if (cache.has(k)) return cache.get(k)
        const top = 2 ** k - 1, entry = new Map()
        for (const n of stable) entry.set(P.get(n) ?? n, [0, top])
        for (const w of held) { const e = entries.get(w); entry.set(P.get(w), e?.lit != null ? [e.lit, e.lit] : e?.word ? null : [I32_MIN, I32_MAX]) }
        const heads = held.flatMap(w => [['if', ['<', P.get(w), [null, 0]], leave], ['if', ['>', P.get(w), [null, top]], leave]])
        const written = writtenUnder([';', ...pre, ['while', clone[1], [';', ...heads, ...rounds]]], entry, func)
        const vals = new Map()
        for (const [node, v] of written) vals.set(from.get(node) ?? node, v)
        const ok = held.every(w => writes.get(w).every(({ node }) => nrWord(vals.get(node))))
        let words = 0
        for (const v of vals.values()) if (nrWord(v)) words++
        const r = { top, vals, ok, words }
        cache.set(k, r)
        return r
      }
      const floor = run(BOX_FLOOR)
      if (!floor.ok) return null
      // A box gains where some write of the round, an inner loop's among them, is an integer of
      // unknown size as written and a word under it: `i0 += id` under `i0 < N`. A word as written
      // (`t >>= 1`) gains nothing, nor an integer the program holds within 2^52 (`child = 2 * i + 1`
      // under `child < n` over a length), which optimize/int-narrow.js carries as it is.
      // (the function's own walk, once: each write in its context, a length before the loop among it)
      // (and each parameter the hull its calls pass: `i += len` under `i < n` for the 2048 every call hands on)
      storedAsIs ??= writtenUnder(body, callersEntry(func), func)
      const sized = (v) => !!v && v.int && !v.nan && v.lo >= -(2 ** 52) && v.hi <= 2 ** 52
      let gain = false
      for (const [node, v] of floor.vals) if (nrWord(v) && storedAsIs.has(node) && !sized(storedAsIs.get(node))) { gain = true; break }
      if (!gain) return null
      // the widest box under which every write the narrowest makes a word is one
      let lo = BOX_FLOOR, hi = BOX_TOP
      while (lo < hi) { const mid = (lo + hi + 1) >> 1, r = run(mid); if (r.ok && r.words >= floor.words) lo = mid; else hi = mid - 1 }
      const { top, vals } = run(lo)
      // The ends each held name needs tested: none where the loop's test bounds it (`ix < N`,
      // N in the box), once at entry where every write keeps it within, else at each head.
      const conj = []
      const flat = (c) => { if (Array.isArray(c) && c[0] === '&&') { flat(c[1]); flat(c[2]) } else conj.push(c) }
      flat(loop[1])
      const boundBy = (w, up) => conj.some(c => Array.isArray(c) && c.length === 3 && (
        (up ? c[0] === '<' || c[0] === '<=' : c[0] === '>' || c[0] === '>=') && c[1] === w && (stable.includes(c[2]) || isLitIn(c[2], 0, top)) ||
        (up ? c[0] === '>' || c[0] === '>=' : c[0] === '<' || c[0] === '<=') && c[2] === w && (stable.includes(c[1]) || isLitIn(c[1], 0, top))))
      const heads = [], entryTests = []
      for (const w of held) {
        const vs = writes.get(w).map(({ node }) => vals.get(node)), e = entries.get(w)
        const at = e?.lit != null ? [e.lit, e.lit] : e?.word ? (() => { const v = vals.get(pre.find(p => p[1] === P.get(w))); return v ? [v.lo, v.hi] : null })() : null
        for (const up of [false, true]) {
          if (boundBy(w, up)) continue
          const kept = vs.every(v => up ? v.hi <= top : v.lo >= 0)
          if (!kept) heads.push(up ? ['>', w, [null, top]] : ['<', w, [null, 0]])
          // (a literal entry outside the box: the copy would never run)
          else if (e?.lit != null && !(up ? e.lit <= top : e.lit >= 0)) return null
          else if (!(at && (up ? at[1] <= top : at[0] >= 0))) entryTests.push(up ? ['<=', w, [null, top]] : ['>=', w, [null, 0]])
        }
      }
      return { held, stable, ownWord, zeroTested, entries, writes, top, heads, entryTests, k: lo }
    })()
    // (a pass with no box builds as the planner does without one, and hands over to the box's where one was found)
    if (boxFound) pending.needB = true
    const box = passB ? boxFound : null
    if (!counterBound && nested && !ownTrip && !box) continue
    // (a held name entering from no literal and no word, and a name of the box the copy aliases: an int32 its test shows)
    if (box) for (const n of [...box.held.filter(w => !box.entries.has(w)), ...box.stable.filter(s => !box.ownWord.has(s))]) if (!names.includes(n)) names.push(n)
    const boxed = (n) => !!box?.held.includes(n)
    // whether `c` is declared from an integer literal anywhere in the body
    const literalDecl = (c) => some(body, n => (n[0] === 'let' || n[0] === 'var') && n.slice(1).some(d => Array.isArray(d) && d[0] === '=' && d[1] === c && Array.isArray(d[2]) && d[2][0] == null && Number.isInteger(d[2][1])))
    // the trips as a number where their names are module constants (`for (kx < K)` under `const K = 3`)
    const literalTrips = (e) => {
      const sub = (n) => {
        if (typeof n === 'string') { const g = locals.has(n) ? null : ctx.scope.globals.get(n); return g && !g.mut && typeof g.init === 'number' ? [null, g.init] : n }
        return Array.isArray(n) ? n.map((c, i) => i ? sub(c) : c) : n
      }
      return e == null ? null : numOf(sub(e))
    }
    const trips = tripsOf(ownTrip)
    const cursors = new Map(), cursorTests = [], cursorHulls = new Map(), cursorRange = new Map()
    const cursorEntry = new Map()   // a cursor entering from one literal: the copy's word is declared from it
    // The hull `name` holds within where `list[at]` runs: a literal it was declared
    // or assigned (`let j = 0`), or the hull a version just before left it in (a
    // cursor's floor and its budget's top), with no statement between writing it.
    const entryHull = (list, at, name) => {
      if (!Array.isArray(list) || (list[0] !== ';' && list[0] !== '{}')) return null
      for (let i = at - 1; i >= 1; i--) {
        const st = list[i]
        if (!Array.isArray(st)) continue
        const h = versions.get(st)?.cursorHulls.get(name)
        if (h) return h
        const e = declared(st, name), k = litReset(e != null ? ['=', name, e] : st, name)
        if (k != null) return [k, k]
        if (some(st, n => n[0] === '=>' || MUTATE_OPS.has(n[0]) && n[1] === name)) return null
      }
      return null
    }
    // The hull an entry declared from integers holds (`let x = sx` under a
    // scan `for (let sx = 1; sx < W - 1; sx++)` around it, an inlined call's
    // argument): where its names are counters of the loops around, stepped by
    // their loops alone, the declaration's value is an int32 within their
    // ranges, so the entry needs no test of its own. Sums and differences of
    // them and of integer literals alone: a product or a negation of zero is -0.
    const heldHull = (list, at, name) => entryHull(list, at, name) ?? declHull(list, at, name)
    const sumOfCounters = (e) => typeof e === 'string' ? aroundCounter(e) != null
      : Array.isArray(e) && (e[0] == null ? Number.isInteger(e[1]) && !Object.is(e[1], -0)
        : e[0] === '()' && e.length === 2 ? sumOfCounters(e[1])
        : (e[0] === '+' || e[0] === '-') && e.length === 3 && sumOfCounters(e[1]) && sumOfCounters(e[2]))
    const declHull = (list, at, name) => {
      if (!Array.isArray(list) || (list[0] !== ';' && list[0] !== '{}')) return null
      for (let i = at - 1; i >= 1; i--) {
        const st = list[i]
        if (!Array.isArray(st)) continue
        const e = declared(st, name)
        if (e != null) {
          const r = sumOfCounters(e) ? intExprRange(e, aroundCounter) : null
          return r && Number.isInteger(r[0]) && Number.isInteger(r[1]) && r[0] >= I32_MIN && r[1] <= I32_MAX ? r : null
        }
        if (some(st, n => n[0] === '=>' || MUTATE_OPS.has(n[0]) && n[1] === name)) return null
      }
      return null
    }
    // The number `e` comes to where its parts are literals, or null.
    const numOf = (e) => {
      if (!Array.isArray(e)) return null
      if (e[0] == null) return typeof e[1] === 'number' ? e[1] : null
      if (e[0] === '()' && e.length === 2) return numOf(e[1])
      if (e[0] === '()' && e.length === 3 && typeof e[1] === 'string' && e[1].startsWith('math.')) {
        const args = e[2]?.[0] === ',' ? e[2].slice(1).map(numOf) : [numOf(e[2])]
        return args.every(v => v != null) ? mathOf(e[1], args) : null
      }
      if (e.length !== 3) return null
      const a = numOf(e[1]), b = numOf(e[2])
      return a == null || b == null ? null : e[0] === '+' ? a + b : e[0] === '-' ? a - b : e[0] === '*' ? a * b : null
    }
    // Whether the guard `from + trips * by` within the word passes no second trip: a copy that
    // runs one trip at most is no loop, and the loop as written would go cold for every run of two.
    const oneTrip = (from, by) => from != null && by != null && (from + 2 * by > I32_MAX || from + 2 * by < I32_MIN)
    // A ring: every step of `c` in the loop (`c++`, `c += k`, `c = c + k`) is the
    // statement before `if (c >= B) c = L`, B of stable names, L an int32 literal
    // (`qHead++; if (qHead >= QN) qHead = 0`). Whatever the trips, an int32 below B
    // at entry stays within [min(entry, least), B + k), `least` and `most` the ends of
    // what its resets give it, L among them, each below B.
    const RING = []
    const ring = (c) => {
      let B = null, L = null, k = null, bad = false, least = Infinity, most = -Infinity
      const handled = new Set()
      walkAst(loop, { enter: (n) => {
        if (bad || n[0] === '=>') return false
        if (n[0] !== ';' && n[0] !== '{}') {
          if (!MUTATE_OPS.has(n[0]) || n[1] !== c || handled.has(n)) return
          const to = litReset(n, c)
          if (to == null) bad = true
          else { least = Math.min(least, to); most = Math.max(most, to) }
          return
        }
        for (let i = 1; i < n.length; i++) {
          const st = n[i]?.[0] === 'postfix' ? n[i][1] : n[i], step = Array.isArray(st) ? litStep(st, c) : null
          if (step == null) continue
          handled.add(st); handled.add(n[i])
          const next = n[i + 1]
          const arm = Array.isArray(next) && next[0] === 'if' && next.length === 3 && Array.isArray(next[1]) && next[1][0] === '>=' && next[1][1] === c ? next[2] : null
          const r = arm == null ? null : litReset(arm, c) ?? (Array.isArray(arm) && arm[0] === '{}' && arm[1]?.[0] === ';' && arm[1].length === 2 ? litReset(arm[1][1], c) : null)
          const ns = r != null ? boundTerms(next[1][2]) : null
          if (step < 1 || r == null || (k != null && k !== step) || (L != null && L !== r) || (B != null && !nodeEqual(B, next[1][2])) ||
              !ns || !ns.every(x => stableBound(x) && !loopWrites.has(x))) { bad = true; return false }
          k = step; L = r; B = next[1][2]
        }
      } })
      return !bad && k != null ? { k, least, most, B } : null
    }
    // A module binding the loop steps while it runs no user code and nothing in
    // it can throw: the copy steps its own word and stores it back after the loop.
    const SAFE_OPS = new Set([';', '{}', 'let', 'const', 'if', 'while', 'for', 'do', 'break', 'continue', 'postfix', '?:', '&&', '||', '__eager&&', '__eager||', '!', '~', 'u-', 'u+',
      '+', '-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>', '<', '>', '<=', '>=', '==', '===', '!=', '!==', '=', '+=', '-=', '*=', '/=', '%=', '|=', '&=', '^=', '<<=', '>>=', '>>>=', '++', '--', '+1', '-1', 'typeof', '[]', '.', '()', 'str'])
    const cannotThrow = () => quietNames() != null && !some(loop, n => {
      if (n[0] == null || n[0] === 'str') return false
      if (!SAFE_OPS.has(n[0])) return true
      if (n[0] === '()') return !(typeof n[1] === 'string' && n[1].startsWith('math.')) && n.length !== 2
      if (n[0] === '.') return n[2] !== 'length' || typeof n[1] !== 'string'
      if (n[0] === '[]') { const k = typeof n[1] === 'string' ? kindOf(n[1]) : 0; return !(typeof n[1] === 'string' && (present.includes(n[1]) || presentGlobals.includes(n[1]) || view?.typedPayloadCtorOfExpr(unrenamed(n[1])) && !hasTag(k, K.NULLISH) && !hasTag(k, K.ABSENT))) }
      return false
    })
    const globalCursor = (g) => !locals.has(g) && !inner.has(g) && loopWrites.has(g) && !captured.has(g) && !ctx.funcs.names.has(g) && mayBeNumber(g)
    const own_ = loop[0] === 'for' ? loop[1]?.[1]?.[1] : counterBound?.counter ?? ownTrip?.counter
    // (integral by every write of it, a stride of its steps in this loop among them)
    const steppedBy = (c) => {
      const by = new Set()
      walkAst(loop, { enter: (n) => { if (n[0] === '=>') return false; const e = strideOf(n, c); if (e != null) by.add(e) } })
      if (!by.size) return false
      return (bodyWrites.get(c) ?? NO_WRITES).every(v => by.has(v) || v !== null && (() => { const f = new Set(); return integral(v, f, intArray) && [...f].every(x => already(x)) })())
    }
    const strides = []   // [cursor, step node, stride] of the cursors taken
    for (const c of [...locals, ...(some(loop, n => MUTATE_OPS.has(n[0]) && typeof n[1] === 'string' && ctx.scope.globals.has(n[1]) && !locals.has(n[1])) && cannotThrow() ? [...ctx.scope.globals.keys()].filter(globalCursor) : [])]) {
      const global = !locals.has(c)
      // (a name the copy would test as an integer, an index, stepped by a stride: its cursor's word instead, one test of its ends)
      const byStride = !global && !already(c) && names.includes(c) && steppedBy(c)
      if (!loopWrites.has(c) || !(global || outerOk(c)) || c === own_ || boxed(c) || names.includes(c) && !byStride || !(global || already(c) || byStride) || !mayBeNumber(c)) continue
      // (a module binding every step of which follows a reset is the loop's scratch, not what it enters with)
      if (global && !entryStepped(loop[loop[0] === 'for' ? 4 : 2], c)) continue
      resets = []
      // (a stride buys a cursor its integrality alone: one integral already the emitter types itself, the loop as written)
      strided = byStride ? [] : null
      // an int32 at entry, and not -0, with room for its advance: an entry within a
      // hull answers that itself, a reset puts the floor at the higher of the two
      const entry = global ? null : heldHull(parent, idx, c)
      // (a tally that enters from what the copy would test each time: it steps as cheaply as it is)
      if (!global && !entry && !byStride && !readWithin(loop, c)) continue
      // (a cursor declared from a literal is an int32 of the emitter's own where its
      // steps are literals: a copy for its steps inside expressions would change
      // nothing; a loop of literal trips unrolls or proves its own ends at emission,
      // where a guard per entry would only stand between its taps. Trips that only
      // the copy's rounded bound holds in a word are the plan's: a `for` or a while
      // under a Number bound (`i < n`, n of no int32 hull), whose loop as written
      // runs any count of times, gives the emitter no cursor of it to hold)
      const budgeted = counterBound != null
      // (a cursor stepped inside a nested loop, or inside an expression there, is the plan's whatever its entry and the
      // trips: the emitter's own cursor proofs read the loop's body alone)
      const nestedStep = some(loop, n => n !== loop && ALL_LOOPS.has(n[0]) && isReassigned(n, c))
      const wide = !global && (literalTrips(trips) == null || nestedStep) && (budgeted || (!entry && !literalDecl(c)) || nestedStep)
      // (a step in a nested loop whose trips no name of the loop's gives, `for (k < len)` over a round's
      // own `len`: the round's advance by the budget, which reads the trips off the round's declarations;
      // an inner version stands as its loop as written for the reading)
      // (a count that is a bare element read keeps the walk's path, which tests the element present)
      const masked = (e) => Array.isArray(e) && e[0] === '[]' ? null : elementRange(e)
      const rounds = () => {
        if (!wide || global) return null
        const swaps = []
        walkAst(loop, { enter: (n, p, i) => { if (n[0] === '=>') return false; const v = versions.get(n); if (v && p) { swaps.push([p, i, n]); p[i] = v.loop; return false } } })
        const a = maxAdvanceBudget(loop[loop[0] === 'for' ? 4 : 2], c, { ...budget, evRange: masked })
        for (const [p, i, n] of swaps.reverse()) p[i] = n
        return a != null && a <= 2147483647 ? a ? [[null, a]] : [] : null
      }
      // (what the loop's own head moves it by, once, ahead of the rounds)
      const head = inHead(loop, c, wide)
      const terms = head && (perIteration(loop[loop[0] === 'for' ? 4 : 2], c, null, 0, true, null, wide) ?? rounds())
      const budgeted2 = trips && terms?.length ? true : false, r = budgeted2 ? null : ring(c)
      if (!budgeted2 && !r) continue
      if (refsName(loop[loop[0] === 'for' ? 2 : 1], c) || loop[0] === 'for' && refsName(loop[3], c)) continue
      const floor = resets.length ? Math.max(...resets) : null
      if (entry && entry[0] === entry[1]) cursorEntry.set(c, entry[0])
      if (r) {
        for (const x of boundTerms(r.B)) tripNames.add(x)
        // (an entry at the greatest reset or past it, itself below B, answers for the resets)
        if (!(entry && entry[0] >= r.most)) cursorTests.push(['<', [null, r.most], r.B])
        cursorTests.push(['<', c, r.B], ['<=', ['+', r.B, [null, r.k]], [null, 2147483647]])
        cursorRange.set(c, [entry ? [null, Math.min(entry[0], r.least)] : ['()', 'math.min', [',', c, [null, r.least]]], ['-', callNode('math.ceil', r.B), [null, 1]]])
      } else {
        const base = entry ? [null, floor != null ? Math.max(entry[1], floor) : entry[1]] : floor != null ? ['()', 'math.max', [',', c, [null, floor]]] : c
        // (module constants count as their values: `MAXCODES` trips from an entry of a hull is a number)
        const from = sum([base, ...head]), top = ['+', from, ['*', trips, sum(terms)]], at = literalTrips(top)
        if (at != null && at > 2147483647 || at == null && oneTrip(numOf(from), numOf(sum(terms)))) continue
        cursorRange.set(c, [entry ? [null, floor != null ? Math.min(entry[0], floor) : entry[0]] : floor != null ? ['()', 'math.min', [',', c, [null, floor]]] : c, top])
        if (at == null) cursorTests.push(['<=', top, [null, 2147483647]])
        // (what the loop leaves the cursor within, for a loop after it)
        if (entry && at != null) cursorHulls.set(c, [floor != null ? Math.min(entry[0], floor) : entry[0], at])
      }
      cursors.set(c, terms ?? RING)
      if (names.includes(c)) names.splice(names.indexOf(c), 1)
      for (const [n, e] of strided ?? []) {
        strides.push([c, n, e])
        for (const x of boundTerms(e) ?? []) tripNames.add(x)
        cursorTests.push(['&&', ['===', e, ['|', e, [null, 0]]], ['>=', e, [null, 0]]])
      }
      // (its writes integral only by the guard, a cursor by a stride enters whatever the loop as written left it: an integer tested)
      if (byStride && !entry) cursorTests.push(['===', c, ['|', c, [null, 0]]])
      if (global) needPresence = true
      if (global) cursorTests.push(['&&', numberGuard(c), ['&&', ['===', c, ['|', c, [null, 0]]], ['||', ['!==', c, [null, 0]], ['>', ['/', [null, 1], c], [null, 0]]]]])
      else if (!entry) cursorTests.push(['&&', ['>=', c, [null, -2147483648]], ['||', ['!==', c, [null, 0]], ['>', ['/', [null, 1], c], [null, 0]]]])
    }
    resets = null; strided = null
    // Derived integers: a name the loop declares once from the counter, from
    // stable names the guard holds to int32s and from such names before it, by
    // sums, differences, products, remainders and conditionals, reaching an
    // element index (`rowC = y * w`, `c = rowC + x`, `xW = x === 0 ? w - 1 :
    // x - 1`); and an index of such names with a product in it (`hmap[yi * W +
    // xi]`). A walk of the body in order keeps each name's hull where it runs,
    // an expression of what the guard reads: the counter from its entry to the
    // bound less one, a stable name as itself, a word within one signed word, a
    // conditional's arms by their least and most, a product by its corners; a
    // test refines its arm (`if (row >= 0 && row < H)`), an arm that leaves
    // the sequel with its negation (`if (xi < 1 || xi >= W - 1) break`), a
    // conditional assignment joins its arms (`if (x1 > W - 1) x1 = W - 1`), a
    // nested loop loses what it writes. Where the hull fits i32 the copy takes
    // the name or the index as its word (`| 0`, the identity there), each
    // product in it an `imul` (exact there), so its storage is i32 and an index
    // of words is affine in the counter for the typed-bounds versioning. The
    // guard tests the ends of every such hull and of every product in it.
    // (no element of a typed array: one past the end reads NaN, which a word takes to zero;
    // an invariant product, `py * w` in an element loop, stays the versioning's slot)
    const lit = (v) => [null, v], isLit = (e) => Array.isArray(e) && e[0] == null && typeof e[1] === 'number'
    const same = (a, b) => nodeEqual(a, b)
    // An end at the type's extreme (an int32 element's, a bit operation's) stands
    // for no bound: moved by anything but a literal it is open, and the hull is
    // none (a test of it would hold for a width of one at most). Moved by a
    // literal past the extreme (`g - 1` under `if (g >= w) g = w - 1`, its floor
    // `min(w - 1, -2^31)`) it is none too: a test of it would hold for no value.
    // The top of a box is such an end: `top * W` or `top + j` tested holds for no
    // ordinary value, where the box's own proof answers for the names it holds.
    const open = (x, hi) => isLit(x) ? (hi ? x[1] >= I32_MAX || !!box && x[1] >= box.top : x[1] <= I32_MIN)
      : Array.isArray(x) && x[0] === '()' && (x[1] === 'math.max' || x[1] === 'math.min') && ((x[1] === 'math.max') === hi ? open(x[2][1], hi) || open(x[2][2], hi) : open(x[2][1], hi) && open(x[2][2], hi))
    const opened = (a, b) => a == null || b == null || !isLit(a) && (open(b, true) || open(b, false)) || !isLit(b) && (open(a, true) || open(a, false))
    const past = (a, k) => k !== 0 && !isLit(a) && open(a, k > 0)
    const add = (a, b) => isLit(a) && isLit(b) ? lit(a[1] + b[1]) : isLit(b) && b[1] === 0 ? a : isLit(a) && a[1] === 0 ? b
      : opened(a, b) || isLit(b) && past(a, b[1]) || isLit(a) && past(b, a[1]) ? null : ['+', a, b]
    const sub = (a, b) => isLit(a) && isLit(b) ? lit(a[1] - b[1]) : isLit(b) && b[1] === 0 ? a : opened(a, b) || isLit(b) && past(a, -b[1]) ? null : ['-', a, b]
    const mul = (a, b) => isLit(a) && isLit(b) ? lit(a[1] * b[1]) : isLit(a) && a[1] === 0 || isLit(b) && b[1] === 0 ? lit(0) : isLit(a) && a[1] === 1 ? b : isLit(b) && b[1] === 1 ? a : opened(a, b) ? null : ['*', a, b]
    const neg = (a) => a == null ? null : isLit(a) ? lit(-a[1]) : ['u-', a]
    // An end as another and the literal it stands from it at: `n - 1` is n and -1.
    const apart = (a) => Array.isArray(a) && (a[0] === '+' || a[0] === '-') && a.length === 3 && isLit(a[2]) ? [a[1], a[0] === '+' ? a[2][1] : -a[2][1]] : [a, 0]
    // the end of a name's hull a step of `k` on (an integer's by one literal; a float's sums round one by one)
    const on = (a, k, int) => {
      const [x, j] = int ? apart(a) : [a, 0], by = j + k
      return by < 0 ? sub(x, lit(-by)) : add(x, lit(by))
    }
    // (the extreme absorbs the least of ends above the floor, the most below the ceiling)
    // (a literal end the other's span answers is the least or most itself: `min(0, max(x, 0))` is 0)
    const least = (a, b) => a == null || b == null ? null : isLit(a) && isLit(b) ? lit(Math.min(a[1], b[1])) : same(apart(a)[0], apart(b)[0]) ? apart(a)[1] <= apart(b)[1] ? a : b
      : isLit(a) && span(b)[0] >= a[1] ? a : isLit(b) && span(a)[0] >= b[1] ? b : isLit(a) && span(b)[1] <= a[1] ? b : isLit(b) && span(a)[1] <= b[1] ? a : ['()', 'math.min', [',', a, b]]
    const most = (a, b) => a == null || b == null ? null : isLit(a) && isLit(b) ? lit(Math.max(a[1], b[1])) : same(apart(a)[0], apart(b)[0]) ? apart(a)[1] >= apart(b)[1] ? a : b
      : isLit(a) && span(b)[1] <= a[1] ? a : isLit(b) && span(a)[1] <= b[1] ? b : isLit(a) && span(b)[0] >= a[1] ? b : isLit(b) && span(a)[0] >= b[1] ? a : ['()', 'math.max', [',', a, b]]
    const whole = (h) => h != null && h[0] != null && h[1] != null
    const point = (h) => whole(h) && same(h[0], h[1])
    const counter = own_
    // the counter runs from its entry to the bound less one (a literal bound's trips stand for it)
    const counterHull = () => {
      if (typeof counter !== 'string') return null
      if (counterBound) {
        // (to the bound less one, or to the bound itself under `<=`)
        // (counting down: from the bound plus one to its entry)
        if (counterBound.comparison === '>') return steps(loop, counter, true) ? [add(cloneNode(counterBound.bound), lit(1)), counter] : null
        if (counterBound.comparison !== '<' && counterBound.comparison !== '<=') return null
        const entry = counterBound.trip ? lit(counterBound.trip.entry) : loop[0] === 'while' && steps(loop, counter) ? counter : null
        return entry == null ? null : [entry, counterBound.comparison === '<' ? sub(cloneNode(counterBound.bound), lit(1)) : cloneNode(counterBound.bound)]
      }
      if (!ownTrip) return null
      const n = intExprRange(ownTrip.n)
      return n && typeof ownTrip.entry === 'number' ? [lit(ownTrip.entry), lit(n[1] + ownTrip.adj - 1)] : null
    }
    const env = new Map()   // name → its hull where the walk stands, null for none known
    // A write of a name is judged, for a read of the name elsewhere, where it stands itself (`where`, null where the walk
    // stands): AHEAD of the loop, where a name the loop writes has no hull of the walk's; or in the ROUND, where a cursor
    // has its range, a name the loop writes once (`once`) that write's hull, and the counter its own past the test that
    // bounds it, ahead of the first statement that moves it (EARLY).
    const AHEAD = 1, ROUND = 2, EARLY = 3
    let where = null, unmoved = null
    const once = new Map()
    const early = (v) => {
      if (!unmoved) {
        const body = loop[loop[0] === 'for' ? 4 : 2], list = body?.[0] === '{}' && body.length === 2 && body[1]?.[0] === ';' ? body[1] : [';', body]
        const at = list.findIndex((st, i) => i > 0 && writesIn(st).has(counter))
        const bounds = (c) => BOUND_TESTS.has(c?.[0]) && c[1] === counter, past = []
        let test = loop[loop[0] === 'for' ? 2 : 1]
        unmoved = [';']
        if (!writesIn(test).has(counter)) {
          for (; test?.[0] === '&&' && !bounds(test[2]); test = test[1]) past.push(test[2])
          unmoved.push(...at < 0 ? list.slice(1) : list.slice(1, at), ...bounds(test?.[0] === '&&' ? test[2] : test) ? past : [])
        }
      }
      return some(unmoved, n => n === v)
    }
    // the hull of a name the loop writes where it is read; undefined for another
    const standing = (e) => where && (e === counter || loopWrites.has(e) || inner.has(e))
      ? where === AHEAD ? null : e === counter ? where === EARLY ? counterHull() : null : cursorRange.get(e) ?? once.get(e) ?? null
      : env.has(e) ? env.get(e) : e === counter ? counterHull() : undefined
    const words = new Map(), used = new Set(), prods = [], floats = new Set()   // decl name → hull; guard names the hulls read; product hulls; names hulls read as floats
    // (a name a copy minted is declared in that copy's block: no guard out here reads it)
    const guardable = (n) => !loopWrites.has(n) && !inner.has(n) && !origin.has(n) && mayBeNumber(n) && (outerOk(n) || stableGlobal(n)) && !(func && isExported(func) && params.has(n))
    // An int32 of the copy: the counter, a cursor, a word, a name the guard holds
    // to one, an i32 module binding, or a local every write of which is an
    // integer of such names (no typed element: one past the end is NaN).
    // `leaves` collects the stable names the guard must hold for that.
    const intHere = (n, leaves, seen) => {
      if (n === counter || names.includes(n) || cursors.has(n) || words.has(n) || used.has(n) || boxed(n) || box?.stable.includes(n)) return true
      if (!locals.has(n) && ctx.scope.globals.get(n)?.type === 'i32') return true
      // (a counter of a loop around, stepped by its loop alone: an int32 there, no test of its own)
      if (aroundCounter(n)) return true
      if (guardable(n)) { if (fractional(n)) return false; leaves?.add(n); return true }
      if (!locals.has(n)) return false
      if (seen.has(n)) return true
      seen.add(n)
      const values = bodyWrites.get(n) ?? NO_WRITES, found = new Set()
      if (params.has(n) ? !integralEntry(n) : values.length === 0) return false
      // (a rounding of any number is an integer or not finite: a hull the walk
      // bounds, a test's arm, holds the name finite there)
      if (!values.every(v => v !== null && (rounding(v) || integral(v, found)))) return false
      for (const x of found) if (!intHere(x, leaves, seen)) return false
      return true
    }
    const rounding = (v) => Array.isArray(v) && v[0] === '()' && v.length === 3 && ROUNDINGS.has(v[1])
    const isIntName = (n, leaves = null) => intHere(n, leaves instanceof Set ? leaves : null, new Set())
    const guardLeaves = (leaves) => { for (const x of leaves) if (!names.includes(x) && !used.has(x)) used.add(x) }
    const intExpr = (e) => { const f = new Set(); return integral(e, f) && [...f].every(isIntName) }
    const varies = (e) => { let v = false; walkAst(e, { enter: n => { for (const x of n) if (typeof x === 'string' && (x === counter || loopWrites.has(x) || inner.has(x))) v = true } }); return v }
    // (every read of `name` an element index, or affine in one)
    const onlyIndexed = (name, decl) => {
      let ok = true
      const walk = (n, inIdx) => {
        if (!ok || n === decl) return
        if (n === name) { if (!inIdx) ok = false; return }
        if (!Array.isArray(n) || n[0] === 'str') return
        if (n[0] === '[]' && n.length === 3) { walk(n[1], false); walk(n[2], true); return }
        if (n[0] === '=>') { if (refsName(n, name, REFS_THROUGH_ARROWS)) ok = false; return }
        const affine = inIdx && (n[0] === '+' || n[0] === '-') && n.length === 3
        for (let i = 1; i < n.length; i++) walk(n[i], affine)
      }
      walk(loop[loop[0] === 'for' ? 4 : 2], false)
      return ok
    }
    const invariantProduct = (e) => Array.isArray(e) && (e[0] === '*' && e.length === 3 && !isLit(e[1]) && !isLit(e[2]) && !varies(e) ||
      e.slice(1).some(invariantProduct))
    const hasProduct = (e) => Array.isArray(e) && (e[0] === '*' && e.length === 3 && !isLit(e[1]) && !isLit(e[2]) || e.slice(1).some(hasProduct))
    // A name every write of which leaves an int32 (`int32Valued`, below), by no test of the guard's,
    // holds one within the hull of its last write, where the walk has one.
    const asking = new Set()
    const wordName = (e) => {
      if (env.get(e) == null || asking.has(e)) return false
      asking.add(e)
      const tests = [], yes = int32Valued(e, tests) && !tests.length
      asking.delete(e)
      return yes
    }
    // the hull of `e`, its products' hulls to `ps`
    const hullOf = (e, ps = null) => {
      if (typeof e === 'string') {
        const h = standing(e)
        if (h !== undefined) return h && (isIntName(e) || wordName(e)) ? h : null
        if (loopWrites.has(e) || inner.has(e)) return null
        const r = intExprRange(e)
        if (r && Number.isFinite(r[0]) && Number.isFinite(r[1]) && !loopWrites.has(e)) return [lit(r[0]), lit(r[1])]
        return isIntName(e) ? [e, e] : null
      }
      if (!Array.isArray(e)) return null
      const op = e[0]
      if (op == null) return Number.isInteger(e[1]) && e[1] >= I32_MIN && e[1] <= I32_MAX ? [e, e] : null
      if (op === '()' && e.length === 2) return hullOf(e[1], ps)
      // (an element of an integer typed array the guard proves present: its index within the length)
      if (op === '[]' && e.length === 3 && typeof e[1] === 'string' && intArray(e[1]) && !loopWrites.has(e[1]) && (outerOk(e[1]) || !locals.has(e[1]) && ctx.scope.globals.has(e[1]))) {
        const k = kindOf(e[1])
        if ((hasTag(k, K.NULLISH) || hasTag(k, K.ABSENT)) && !present.includes(e[1]) && !presentGlobals.includes(e[1])) return null
        const range = ELEMENT_RANGES[ctorOf(e[1])], ix = hullOf(e[2], ps)
        if (!range || !whole(ix)) return null
        // (an index whose hull reaches an int32's extreme, `(row + xi) << 2`, is no element the guard can prove: no test that cannot hold)
        if (span(ix[0])[1] < 0 || span(ix[1])[0] >= I32_MAX) return null
        if (!(span(ix[0])[0] >= 0)) ps?.push(['test', ['>=', ix[0], lit(0)]])
        ps?.push(['test', ['<', ix[1], ['.', e[1], 'length']], e])
        return [lit(range[0]), lit(range[1])]
      }
      if (op === 'u-' && e.length === 2) { const a = hullOf(e[1], ps); return a && [neg(a[1]), neg(a[0])] }
      // (the least and most of two hulls; a rounding of a hull's ends, monotone; an imul as a product; a whole hull through `>> 0`)
      if (op === '()' && e.length === 3 && typeof e[1] === 'string') {
        if ((e[1] === 'math.min' || e[1] === 'math.max') && e[2]?.[0] === ',' && e[2].length === 3) {
          const a = hullOf(e[2][1], ps), b = hullOf(e[2][2], ps)
          return whole(a) && whole(b) ? e[1] === 'math.min' ? [least(a[0], b[0]), least(a[1], b[1])] : [most(a[0], b[0]), most(a[1], b[1])] : null
        }
        if (ROUNDINGS.has(e[1])) { const a = hullOf(e[2], ps), r = (x) => isLit(x) ? lit(mathOf(e[1], [x[1]]) + 0) : callNode(e[1], x); return whole(a) ? [r(a[0]), r(a[1])] : null }
        if (e[1] === 'math.imul' && e[2]?.[0] === ',' && e[2].length === 3) return hullOf(['*', e[2][1], e[2][2]], ps)
        return null
      }
      if (op === '>>' && e.length === 3 && isLit(e[2]) && e[2][1] === 0) { const a = hullOf(e[1], ps); return whole(a) && fits(a) ? a : [lit(I32_MIN), lit(I32_MAX)] }
      // (a signed shift right by k of any int32 lies within 32 - k bits: `x << 16 >> 16` is an int16)
      if (op === '>>' && e.length === 3 && isLit(e[2]) && (int32(e[2][1]) & 31) >= 1) { const k = int32(e[2][1]) & 31; return [lit(I32_MIN >> k), lit(I32_MAX >> k)] }
      // (a cursor stepped inside an expression, `a[r++]`: the hull its budget holds it within)
      if (op === 'postfix' && e.length === 2 && Array.isArray(e[1]) && typeof e[1][1] === 'string' && cursors.has(e[1][1]) && litStep(e[1], e[1][1]) != null) return hullOf(e[1][1], ps)
      if ((op === '++' || op === '+1' || op === '+=') && typeof e[1] === 'string' && cursors.has(e[1]) && litStep(e, e[1]) != null) { const a = hullOf(e[1], ps); return whole(a) ? [add(a[0], lit(litStep(e, e[1]))), add(a[1], lit(litStep(e, e[1])))] : null }
      if (op === '~' && e.length === 2) return [lit(I32_MIN), lit(I32_MAX)]
      if (op === '?:' && e.length === 4) { const a = hullOf(e[2], ps), b = hullOf(e[3], ps); return a && b ? [least(a[0], b[0]), most(a[1], b[1])] : null }
      if (e.length !== 3) return null
      if (op === '&') { const m = isLit(e[1]) ? e[1][1] : isLit(e[2]) ? e[2][1] : null; return m != null && m >= 0 && m <= I32_MAX ? [lit(0), lit(m)] : [lit(I32_MIN), lit(I32_MAX)] }
      // (the truncation of a word within literal ends is the word: no name held to an int32 for it, `x | 0` truncates any Number)
      if (op === '|' && isLit(e[2]) && e[2][1] === 0) { const a = hullOf(e[1]); if (whole(a) && isLit(a[0]) && isLit(a[1]) && fits(a)) return a }
      // (a truncated float the walk holds within a hull, `(ysf | 0)` after `if (ysf < 0.0) ysf = 0.0; if (ysf > H - 1) ysf = H - 1`:
      // the ends truncated, each tested within int32 where the guard can; else any int32)
      if (op === '|' && isLit(e[2]) && e[2][1] === 0 && ps) {
        const a = floatHull(e[1]), tr = (x) => isLit(x) ? lit(Math.trunc(x[1]) + 0) : callNode('math.trunc', x)
        const h = whole(a) ? [tr(a[0]), tr(a[1])] : null
        if (h && fits(h)) {
          if (!(span(h[0])[0] >= I32_MIN)) ps.push(['test', ['>=', h[0], lit(I32_MIN)]])
          if (!(span(h[1])[1] <= I32_MAX)) ps.push(['test', ['<=', h[1], lit(I32_MAX)]])
          return h
        }
      }
      if (op === '|' || op === '^' || op === '<<' || op === '>>') return [lit(I32_MIN), lit(I32_MAX)]
      if (op === '>>>') { const k = isLit(e[2]) ? int32(e[2][1]) & 31 : 0; return k >= 1 ? [lit(0), lit(2 ** (32 - k) - 1)] : null }
      const a = hullOf(e[1], ps), b = hullOf(e[2], ps)
      if (!a || !b) return null
      if (op === '+') return [add(a[0], b[0]), add(a[1], b[1])]
      if (op === '-') return [sub(a[0], b[1]), sub(a[1], b[0])]
      // (a remainder keeps the dividend's sign, within the divisor's magnitude: a literal's, or the most of a hull's ends)
      if (op === '%') {
        if (!whole(b)) return null
        const m = isLit(b[0]) && isLit(b[1]) ? lit(Math.max(Math.abs(b[0][1]), Math.abs(b[1][1])) - 1) : sub(most(callNode('math.abs', b[0]), callNode('math.abs', b[1])), lit(1))
        return a[0] && isLit(a[0]) && a[0][1] >= 0 ? [lit(0), m] : [neg(m), m]
      }
      if (op !== '*' || !whole(a) || !whole(b)) return null
      let h
      if (point(a) && isLit(a[0])) h = a[0][1] >= 0 ? [mul(a[0], b[0]), mul(a[0], b[1])] : [mul(a[0], b[1]), mul(a[0], b[0])]
      else if (point(b) && isLit(b[0])) h = b[0][1] >= 0 ? [mul(b[0], a[0]), mul(b[0], a[1])] : [mul(b[0], a[1]), mul(b[0], a[0])]
      else {
        const corners = point(a) ? [mul(a[0], b[0]), mul(a[0], b[1])] : point(b) ? [mul(b[0], a[0]), mul(b[0], a[1])]
          : [mul(a[0], b[0]), mul(a[0], b[1]), mul(a[1], b[0]), mul(a[1], b[1])]
        h = [corners.reduce(least), corners.reduce(most)]
      }
      if (ps && !(isLit(e[1]) || isLit(e[2]))) ps.push(h)
      return h
    }
    // A float's hull: a literal, a name's where the walk stands (an integer's is one),
    // sums and differences by their ends, the least and most of a conditional's arms
    const floatHull = (e) => {
      if (typeof e === 'string') {
        const h = standing(e)
        if (h !== undefined) return h
        if (loopWrites.has(e) || inner.has(e)) return null
        const r = intExprRange(e)
        if (r && Number.isFinite(r[0]) && Number.isFinite(r[1])) return [lit(r[0]), lit(r[1])]
        // (a stable Number, one the summary holds to a Number already: a value of unknown kind
        // would read through a coercion in the guard)
        // (nor an export's own parameter: the host's value keeps the boundary's representation)
        if (!(!inner.has(e) && isNumberKind(e) && (outerOk(e) || stableGlobal(e))) || func && isExported(func) && params.has(e)) return null
        // (its hull is itself, as a float, unless an int32 already)
        if (!(names.includes(e) || cursors.has(e) || words.has(e) || used.has(e) || !locals.has(e) && ctx.scope.globals.get(e)?.type === 'i32' || locals.has(e) && already(e))) floats.add(e)
        return [e, e]
      }
      if (!Array.isArray(e)) return null
      const op = e[0]
      if (op == null) return typeof e[1] === 'number' && Number.isFinite(e[1]) ? [e, e] : null
      if (op === '()' && e.length === 2) return floatHull(e[1])
      if (op === '()' && e.length === 3 && (e[1] === 'math.min' || e[1] === 'math.max') && e[2]?.[0] === ',' && e[2].length === 3) {
        const a = floatHull(e[2][1]), b = floatHull(e[2][2])
        return a && b ? e[1] === 'math.min' ? [least(a[0], b[0]), least(a[1], b[1])] : [most(a[0], b[0]), most(a[1], b[1])] : null
      }
      if (op === '?:' && e.length === 4) { const a = floatHull(e[2]), b = floatHull(e[3]); return a && b ? [least(a[0], b[0]), most(a[1], b[1])] : null }
      if (op === 'u-' && e.length === 2) { const a = floatHull(e[1]); return a && [neg(a[1]), neg(a[0])] }
      if ((op === '+' || op === '-' || op === '*') && e.length === 3) {
        const a = floatHull(e[1]), b = floatHull(e[2])
        if (!a || !b) return null
        if (op === '+') return [add(a[0], b[0]), add(a[1], b[1])]
        if (op === '-') return [sub(a[0], b[1]), sub(a[1], b[0])]
        if (!whole(a) || !whole(b)) return null
        const corners = [mul(a[0], b[0]), mul(a[0], b[1]), mul(a[1], b[0]), mul(a[1], b[1])]
        return [corners.reduce(least), corners.reduce(most)]
      }
      // (a quotient by a literal: the ends divided, in order)
      if (op === '/' && e.length === 3 && isLit(e[2]) && e[2][1] !== 0 && Number.isFinite(e[2][1])) {
        const a = floatHull(e[1]), d = e[2][1], div = (x) => isLit(x) ? lit(x[1] / d) : ['/', x, lit(d)]
        return whole(a) ? d > 0 ? [div(a[0]), div(a[1])] : [div(a[1]), div(a[0])] : null
      }
      // (an integer by construction: a word, a remainder, an element, a rounding)
      if (BITWISE.has(op) || op === '%' || op === '[]' || op === '()' && ROUNDINGS.has(e[1])) return hullOf(e)
      return null
    }
    const fits = (h) => h?.[0] === 'test' || whole(h) && !(isLit(h[0]) && h[0][1] < I32_MIN) && !(isLit(h[1]) && h[1][1] > I32_MAX)
    // the guard holds every stable name a hull reads to an int32, unless it is one already
    // (a float read by a hull is held to a Number)
    const accept = (hs) => {
      const take = (x) => {
        if (typeof x !== 'string') return
        if (floats.has(x)) { if (!numbers.includes(x) && !names.includes(x) && !used.has(x)) numbers.push(x); return }
        if (guardable(x) && !(names.includes(x) || cursors.has(x) || locals.has(x) && !ctx.scope.globals.has(x) && already(x))) used.add(x)
      }
      for (const h of hs) walkAst(h, { enter: n => { if (n[0] === '()') { walkAst(n[2], { enter: m => { for (const x of m) take(x) } }); return false } for (const x of n) take(x) } })
    }
    // a test's refinement of a name's hull in the arm it holds in
    const refine = (c, truth) => {
      if (!Array.isArray(c)) return
      const op = c[0]
      if (op === '!' && c.length === 2) return refine(c[1], !truth)
      if (/&&$/.test(op) && c.length === 3) { if (truth) { refine(c[1], true); refine(c[2], true) } return }
      if (/\|\|$/.test(op) && c.length === 3) { if (!truth) { refine(c[1], false); refine(c[2], false) } return }
      if (c.length !== 3) return
      let o = truth ? op : NEGATED.get(op)
      if (!BOUND_TESTS.has(o) && o !== '===' && o !== '==') return
      let [, x, y] = c
      if (!(typeof x === 'string' && env.has(x))) { if (!(typeof y === 'string' && env.has(y))) return; [x, y] = [y, x]; o = FLIPPED.get(o) }
      // (an integer's bound is the next integer within; a float's, the bound itself)
      const int = isIntName(x), b = int ? hullOf(y) : floatHull(y)
      if (!b) return
      const exact = intExpr(y), ceil = (e) => exact ? e : callNode('math.ceil', e), floor = (e) => exact ? e : callNode('math.floor', e)
      const h = env.get(x) ?? [null, null]
      let lo = h[0], hi = h[1]
      if (o === '<') { if (b[1]) { const t = int ? sub(ceil(b[1]), lit(1)) : b[1]; hi = hi ? least(hi, t) : t } }
      else if (o === '<=') { if (b[1]) { const t = int ? floor(b[1]) : b[1]; hi = hi ? least(hi, t) : t } }
      else if (o === '>') { if (b[0]) { const t = int ? add(floor(b[0]), lit(1)) : b[0]; lo = lo ? most(lo, t) : t } }
      else if (o === '>=') { if (b[0]) { const t = int ? ceil(b[0]) : b[0]; lo = lo ? most(lo, t) : t } }
      else { lo = b[0] ? (lo ? most(lo, b[0]) : b[0]) : lo; hi = b[1] ? (hi ? least(hi, b[1]) : b[1]) : hi }
      env.set(x, [lo, hi])
    }
    // (a test an int32 answers already is left out: a word's end, the least of
    // ends above the range's floor, the most of ends below its ceiling)
    const span = (e) => {
      // (a name of the box lies within it, as the guard tests: a test that range answers is left out)
      if (typeof e === 'string') return e === counter ? [counterHull()?.[0]?.[1] ?? -Infinity, I32_MAX] : box?.stable.includes(e) ? [0, box.top]
        : names.includes(e) || used.has(e) || words.has(e) || cursors.has(e) ? [I32_MIN, I32_MAX] : [-Infinity, Infinity]
      if (!Array.isArray(e)) return [-Infinity, Infinity]
      if (e[0] == null) return [e[1], e[1]]
      if (e[0] === '>>' || e[0] === '|') return [I32_MIN, I32_MAX]
      if (e[0] === '()' && e.length === 3 && e[2]?.[0] === ',' && (e[1] === 'math.min' || e[1] === 'math.max')) {
        const a = span(e[2][1]), b = span(e[2][2])
        return e[1] === 'math.min' ? [Math.min(a[0], b[0]), Math.min(a[1], b[1])] : [Math.max(a[0], b[0]), Math.max(a[1], b[1])]
      }
      if (e[0] === '()' && e.length === 3 && (e[1] === 'math.ceil' || e[1] === 'math.floor' || e[1] === 'math.trunc')) return span(e[2])
      if (e[0] === '+' && e.length === 3) { const a = span(e[1]), b = span(e[2]); return [a[0] + b[0], a[1] + b[1]] }
      if (e[0] === '-' && e.length === 3) { const a = span(e[1]), b = span(e[2]); return [a[0] - b[1], a[1] - b[0]] }
      if (e[0] === 'u-' && e.length === 2) { const a = span(e[1]); return [-a[1], -a[0]] }
      return [-Infinity, Infinity]
    }
    const wraps = []   // [node, index, the expression as written]: what the copy takes as a word
    // An inner version whose names are int32s of this copy (its words, cursors
    // and guarded names, a name within a hull the guard tests) needs no test of
    // them: the copy holds its fast arm reading those names, and tests the rest
    // (presence, hulls) where any is left. An index entering nonnegative is read
    // off its hull's floor, tested once here.
    const absorbs = new Map()   // version node → { subst: alias → name, extra: tests of this copy }
    // (a name the guard tests that the loop writes is an int32 where the copy enters, not where an
    // inner version stands: `p += 2` in an arm of the round takes it past 2^31 - 1 between them)
    const int32Now = (n) => {
      if (n === counter || names.includes(n) && !loopWrites.has(n) || used.has(n) || cursors.has(n) || words.has(n) || !locals.has(n) && ctx.scope.globals.get(n)?.type === 'i32') return true
      // (a held name is in its box where no write of the round has moved it: the walk's hull)
      if (boxed(n)) { const h = env.get(n); return !!h && fits(h) && isLit(h[0]) && isLit(h[1]) }
      const leaves = new Set()
      if (!isIntName(n, leaves)) return false
      const h = env.has(n) ? env.get(n) : loopWrites.has(n) || inner.has(n) ? null : hullOf(n)
      if (!h || !fits(h)) return false
      prods.push(h); accept([h]); guardLeaves(leaves)
      return true
    }
    const absorb = (s, v) => {
      if (!v.test || !v.conj) return
      const subst = new Map(), extra = []
      for (const t of v.conj.nameTests) { if (!int32Now(t.n)) return; subst.set(t.alias, t.n) }
      for (const t of [...v.conj.numberTests, ...v.conj.typeTests]) if (!int32Now(t.n)) return
      for (const t of v.conj.movingTests) {
        const h = env.has(t.n) ? env.get(t.n) : hullOf(t.n)
        if (!h?.[0] || !int32Now(t.n)) return
        if (!(span(h[0])[0] >= 0)) extra.push(['>=', h[0], lit(0)])
      }
      // a bound and a divisor the inner copy holds above zero: this guard holds them so
      for (const t of [...v.conj.boundPosTests, ...v.conj.divisorTests]) {
        const h = hullOf(t.n)
        if (!h?.[0] || !int32Now(t.n)) return
        if (!(span(h[0])[0] > 0)) extra.push(['>', h[0], lit(0)])
      }
      // A residual test of the inner copy (a hull's end within int32, an index
      // within a length) over what this loop varies holds for every round where
      // it holds at the ends of its hull here: tested once in this guard, by this
      // loop's stable names. The copy then holds the inner copy alone, one nest
      // for every later pass (the typed-bounds versioning reads a nest, not a
      // test between its loops).
      const lift = (t, out) => {
        // (a test capturing an alias declared around the inner copy stays with it)
        if (!Array.isArray(t) || some(t, n => MUTATE_OPS.has(n[0]))) return false
        // (one the box already holds, over a name of it: `N <= 2^30 - 1` beside `N <= 2^28 - 1`)
        if (!varies(t)) {
          const held = box && t.length === 3 && box.stable.includes(t[1]) && isLit(t[2]) &&
            (t[0] === '<=' ? box.top <= t[2][1] : t[0] === '<' ? box.top < t[2][1] : t[0] === '>=' ? t[2][1] <= 0 : t[0] === '>' && t[2][1] < 0)
          if (!held) out.push(t)
          return true
        }
        if (t.length !== 3 || !BOUND_TESTS.has(t[0]) || varies(t[2])) return false
        const ps = [], h = hullOf(t[1], ps)
        if (!whole(h)) return false
        // (a hull's end names the counter for its entry value, which the guard reads)
        const moves = (e) => { let v = false; walkAst(e, { enter: n => { for (const x of n) if (typeof x === 'string' && x !== counter && (loopWrites.has(x) || inner.has(x))) v = true } }); return v }
        const end = t[0] === '<=' || t[0] === '<' ? h[1] : h[0]
        if (moves(end)) return false
        const more = []
        // (a product in it within int32 at its corners; an element's index within its length)
        for (const p of ps) {
          if (p[0] === 'test') { if (moves(p[1])) return false; more.push(p[1]); continue }
          if (!whole(p) || moves(p[0]) || moves(p[1])) return false
          more.push(['>=', p[0], lit(I32_MIN)], ['<=', p[1], lit(I32_MAX)])
        }
        more.push([t[0], end, t[2]])
        for (const m of more) {
          if (isLit(m[2])) { const sp = span(m[1]), k = m[2][1]; if (m[0] === '<=' ? sp[1] <= k : m[0] === '<' ? sp[1] < k : m[0] === '>=' ? sp[0] >= k : sp[0] > k) continue }
          // (a test of two literals that fails holds on no run: no absorption, rather than a guard never taken)
          if (isLit(m[1]) && isLit(m[2])) return false
          out.push(m)
        }
        return true
      }
      const rest = [], lifted = [], seen = new Set(extra.map(t => nodeKey(t)))
      for (const t of v.conj.rest) if (!lift(cloneWithSubst(t, new Map(), subst), lifted)) rest.push(t)
      for (const t of lifted) { const k = nodeKey(t); if (!seen.has(k)) { seen.add(k); extra.push(t) } }
      for (const t of extra) accept([t])
      absorbs.set(s, { subst, extra, rest })
    }
    // How far the steps of `name` inside the expression `e` have moved it, least and most: at its reads in `e`, and past
    // `e` (one in an arm runs or not); null where `e` writes it otherwise.
    const drift = (e, name) => {
      const reads = [0, 0], past = [0, 0]
      const go = (n, arm) => {
        if (n === name) { reads[0] = Math.min(reads[0], past[0]); reads[1] = Math.max(reads[1], past[1]); return true }
        if (!Array.isArray(n) || n[0] == null || n[0] === 'str' || n[0] === '=>') return true
        if (n[1] === name && MUTATE_OPS.has(n[0])) {
          const k = n[0] === '--' || n[0] === '-1' ? -1 : litStep(n, name)
          if (k == null) return false
          go(name)
          past[0] += arm ? Math.min(0, k) : k; past[1] += arm ? Math.max(0, k) : k
          return true
        }
        return n.every((c, i) => i === 0 || go(c, arm || i > 1 && CHOICES.has(n[0])))
      }
      return go(e, false) ? { reads, past } : null
    }
    // The names the expression `e` steps (`a[i++]`): each lies where its reads in `e` see it while the walk reads `e`, and
    // past its steps after (`exit`). A cursor's range over the loop holds its steps already.
    const enter = (e) => {
      const after = []
      if (Array.isArray(e)) for (const n of writesIn(e).keys()) {
        const h = env.get(n), d = h ? drift(e, n) : null, range = cursorRange.get(n) ?? []
        const int = isIntName(n), at = ([lo, hi]) => [lo < 0 && same(h[0], range[0]) ? h[0] : on(h[0], lo, int), hi > 0 && same(h[1], range[1]) ? h[1] : on(h[1], hi, int)]
        after.push([n, d && at(d.past)])
        env.set(n, d && at(d.reads))
      }
      return after
    }
    const exit = (after) => { for (const [n, h] of after) env.set(n, h) }
    const forget = (s) => { for (const n of writesIn(s).keys()) env.set(n, null) }
    const join = (a, b) => {
      if (!a) return b; if (!b) return a
      const out = new Map()
      for (const k of new Set([...a.keys(), ...b.keys()])) { const x = a.get(k), y = b.get(k); out.set(k, x && y && a.has(k) && b.has(k) ? [least(x[0], y[0]), most(x[1], y[1])] : null) }
      return out
    }
    // the words of an expression in index position: one with a product in it
    const indexWords = (e) => {
      walkAst(e, { enter: (n, p, i) => {
        if (n[0] === '=>') return false
        // (an invariant product in an index is the typed-bounds versioning's slot, as in a declaration)
        if (n[0] !== '[]' || n.length !== 3 || !Array.isArray(n[2]) || BITWISE.has(n[2][0]) || !hasProduct(n[2]) || invariantProduct(n[2]) || !intArray(n[1]) && !view) return
        const found = new Set(), leaves = new Set()
        if (!integral(n[2], found) || ![...found].every(x => isIntName(x, leaves))) return
        const ps = [], h = hullOf(n[2], ps)
        if (!fits(h) || !ps.every(fits)) return
        wraps.push([n, 2, n[2]]); prods.push(...ps); accept([h, ...ps]); guardLeaves(leaves)
      } })
    }
    // A cursor the loop moves by expressions with a literal hull, up or down
    // (`x = x + d` over a byte `d`, `x -= d`, `x = (f & 16) ? x + d : x - d`, a
    // 16-bit `x + (w << 16 >> 16)`): its advance over one run is the sum of its
    // steps' hulls, each a statement of the body (one in an arm of an `if` runs
    // or not: from zero to its step), and over the loop that times the trips
    // (a count the emitter would unroll takes no cursor). Where its entry
    // plus the least and the most of that fit i32 (the guard tests both), the
    // copy steps its word (every step a `| 0`). A step in a nested loop, in the
    // loop's test, or inside another expression ends the candidacy. Each step
    // reads the walk's hulls where it stands: an element it reads is a word
    // whose presence the guard tests.
    const stepCands = new Map()   // name → { lo, hi }: the advance so far over one run
    const stepFeeds = new Set()   // the names the candidates' steps read: declared once from an element, words of the copy
    if (trips) for (const c of locals) {
      if (!loopWrites.has(c) || !outerOk(c) || c === own_ || boxed(c) || names.includes(c) || cursors.has(c) || !mayBeNumber(c) || !already(c)) continue
      if (refsName(loop[loop[0] === 'for' ? 2 : 1], c) || loop[0] === 'for' && (refsName(loop[3], c) || isReassigned(loop[1], c))) continue
      // (literal trips from a literal entry, stepped in the loop's own body: the emitter unrolls the loop or
      // proves the ends itself, a guard per entry would only stand between the taps of an unrolled nest; from
      // an entry of a range, or stepped inside a nested loop, the copy's word)
      const steppedNested = some(loop, n => n !== loop && ALL_LOOPS.has(n[0]) && isReassigned(n, c))
      if (literalTrips(trips) != null && (literalTrips(trips) <= MAX_SMALL_FOR_UNROLL || entryHull(parent, idx, c) != null && !steppedNested)) continue
      if (!heldHull(parent, idx, c) && !readWithin(loop, c)) continue
      stepCands.set(c, { lo: 0, hi: 0 })
      for (const v of loopWrites.get(c)) if (v != null) walkAst(v, { enter: (n) => { if (n[0] === '=>') return false; for (const x of n) if (typeof x === 'string' && inner.has(x)) stepFeeds.add(x) } })
    }
    const endCands = (node) => { if (stepCands.size) for (const n of writesIn(node).keys()) stepCands.delete(n) }
    // the change a write makes to `c`: a literal step, `c + e`, `e + c`, `c - e`, a conditional of such, `c` itself
    const delta = (rhs, c) => rhs === c ? lit(0) : !Array.isArray(rhs) ? null
      : rhs[0] === '+' && rhs.length === 3 ? rhs[1] === c ? rhs[2] : rhs[2] === c ? rhs[1] : null
      : rhs[0] === '-' && rhs.length === 3 && rhs[1] === c ? ['u-', rhs[2]]
      : rhs[0] === '?:' && rhs.length === 4 ? (() => { const a = delta(rhs[2], c), b = delta(rhs[3], c); return a && b ? ['?:', rhs[1], a, b] : null })() : null
    const stepHull = (st, c) => {
      const n = st[0] === 'postfix' ? st[1] : st
      const k = litStep(n, c)
      if (k != null) return [k, k]
      if (n[0] === '--' || n[0] === '-1') return [-1, -1]
      const e = n[0] === '+=' ? n[2] : n[0] === '-=' ? ['u-', n[2]] : n[0] === '=' ? delta(n[2], c) : null
      if (e == null) return null
      const ps = [], h = hullOf(e, ps)
      if (!whole(h) || !isLit(h[0]) || !isLit(h[1]) || !ps.every(fits)) return null
      // (a step of half a word or more, a truncation of any number: no budget of two such fits)
      if (h[1][1] - h[0][1] >= 2 ** 31) return null
      if (ps.length) { prods.push(...ps); accept(ps); if (ps.some(x => x[0] === 'test')) needPresence = true }
      return [h[0][1], h[1][1]]
    }
    // A sum or difference of int32s no hull holds within int32 (`up + 1` over an
    // int32 element, `diag + (… ? 0 : 1)` over a name every write of which is an
    // element): the copy tests the wide side before the statement and leaves for
    // the loop as written where the result would leave the word (`if (up >
    // 2147483646) { j$ = j; bail = 1; break }`), then takes the word (`(up + 1) |
    // 0`, exact under the test). The loop as written resumes at the copy's
    // counter, over the names the copy wrote back: so the round runs nothing
    // before the test it could not run again (no call but math, no store, no
    // write of a name declared outside, no loop, no user conversion or accessor),
    // and the statement nothing before the sum but reads. The test reads the wide
    // side as a name (an expression hoists to a declaration before the statement)
    // against the narrow side's literal hull, within half a word; two wide sides
    // have no such test. Under `optimize.coldTrap` the resumption throws too.
    const bails = []   // { list, at, pre: statements before `list[at]`, swaps: [node, i, name, as written] }
    const siteSums = new Set()
    const seed = seedOf(loops[k][0])
    const demands = new Map()       // name → the ends this walk's sums take it within
    const continues = []            // the hulls at each `continue`: a round ends there too
    const headWrites = new Set((loop[0] === 'for' ? [loop[1], loop[2], loop[3]] : [loop[1]]).flatMap(h => Array.isArray(h) ? [...writesIn(h).keys()] : []))
    // A name open to a seed where a sum reads it: a local of the function's own, declared outside the loop, that
    // the loop's head does not write. The round has written it nowhere before the sum: a sum is taken only
    // where the round has written no name declared outside (`prefixImpure`).
    const carriedOpen = (n) => !seed.off && !seed.drop.has(n) && outerOk(n) && !headWrites.has(n)
    let slot = null, prefixImpure = false, bailFlag = null, bailSave = null
    const counterName = loop[0] === 'for' && loop[1]?.[0] === 'let' && Array.isArray(loop[1][1]) ? loop[1][1][1] : null
    const bailable = loop[0] === 'while' || loop[0] === 'for' && (loop[1] == null || MUTATE_OPS.has(loop[1]?.[0]) ||
      typeof counterName === 'string' && loop[1].length === 2 && loop[1][1][0] === '=' && !writesIn(loop[4]).has(counterName))
    const impure = (st, target = null) => some(st, n => n[0] === '=>' || n[0] === 'new' || n[0] === 'yield' || n[0] === 'await' || n[0] === 'delete' ||
      n[0] === '()' && n.length === 3 && !pureMath(n[1]) ||
      MUTATE_OPS.has(n[0]) && n !== target && !(typeof n[1] === 'string' && inner.has(n[1])) ||
      ALL_LOOPS.has(n[0]) || LEAVES.has(n[0]) || runsImplicitly(origins, n))
    const FULL = () => [lit(I32_MIN), lit(I32_MAX)]
    // an int32 as every write leaves it: a literal, an element of an int array the guard proves
    // present (one read before the loop at a literal index), a bit operation, a conditional, a
    // minimum or a maximum of such, a sum the copy tests, or a name so written
    const int32Valued = (e, ps, seen = new Set()) => {
      if (typeof e === 'string') {
        if (e === counter || names.includes(e) || cursors.has(e) || words.has(e) || used.has(e)) return true
        if (!locals.has(e)) { const g = ctx.scope.globals.get(e); return g != null && (g.type === 'i32' || !g.mut && Number.isInteger(g.init) && g.init >= I32_MIN && g.init <= I32_MAX) }
        if (params.has(e)) return integralEntry(e)
        if (seen.has(e)) return true
        seen.add(e)
        // (a name declared with no value holds undefined until a write of it runs: no int32 where a read may come first)
        if ((bare ??= declaredBare()).has(e) && !isNumberKind(e)) return false
        const values = reachingWrites(e), inLoop = loopWrites.get(e) ?? NO_WRITES
        return values.length > 0 && values.every(v => v !== null && valuedThere(v, ps, seen, inLoop.includes(v)))
      }
      if (!Array.isArray(e)) return false
      const op = e[0]
      if (op == null) return Number.isInteger(e[1]) && e[1] >= I32_MIN && e[1] <= I32_MAX
      if (op === '()' && e.length === 2) return int32Valued(e[1], ps, seen)
      if (op === '[]') {
        if (where === AHEAD) { const ix = e.length === 3 ? hullOf(e[2]) : null; if (!whole(ix) || !isLit(ix[0]) || !isLit(ix[1])) return false }
        const h = hullOf(e, ps)
        return whole(h) && fits(h)
      }
      if (op === '?:' && e.length === 4) return int32Valued(e[2], ps, seen) && int32Valued(e[3], ps, seen)
      if (op === '()' && e.length === 3 && (e[1] === 'math.min' || e[1] === 'math.max') && e[2]?.[0] === ',' && e[2].length === 3) return int32Valued(e[2][1], ps, seen) && int32Valued(e[2][2], ps, seen)
      if ((op === '+' || op === '-') && e.length === 3) return siteSums.has(e) || wordHull(e, ps, seen) != null
      return BITWISE.has(op) && (op !== '>>>' || isLit(e[2]) && (int32(e[2][1]) & 31) >= 1)
    }
    // (a write `v` of a name read elsewhere, judged where it stands)
    const valuedThere = (v, ps, seen, round = true) => {
      const was = where
      where = !round ? AHEAD : early(v) ? EARLY : ROUND
      const yes = int32Valued(v, ps, seen)
      where = was
      return yes
    }
    // the hull of a word the copy reads, its ends literal: a word of the copy within its hull, a literal,
    // an element the guard proves present, a name every write of which is an int32, a conditional, a sum or a difference of such within int32
    const wordHull = (e, ps, seen = new Set()) => {
      if (typeof e === 'string') {
        const h = hullOf(e)
        if (whole(h) && fits(h) && isLit(h[0]) && isLit(h[1])) return h
        return int32Valued(e, ps, seen) ? FULL() : null
      }
      if (!Array.isArray(e)) return null
      const op = e[0]
      if (op == null) return Number.isInteger(e[1]) && e[1] >= I32_MIN && e[1] <= I32_MAX ? [e, e] : null
      if (op === '()' && e.length === 2) return wordHull(e[1], ps, seen)
      if (op === '[]') { const h = hullOf(e, ps); return whole(h) && fits(h) && isLit(h[0]) && isLit(h[1]) ? h : null }
      if (op === '?:' && e.length === 4) { const a = wordHull(e[2], ps, seen), b = wordHull(e[3], ps, seen); return a && b ? [least(a[0], b[0]), most(a[1], b[1])] : null }
      if ((op === '+' || op === '-') && e.length === 3) {
        const a = wordHull(e[1], ps, seen), b = wordHull(e[2], ps, seen)
        if (!a || !b) return null
        const h = op === '+' ? [add(a[0], b[0]), add(a[1], b[1])] : [sub(a[0], b[1]), sub(a[1], b[0])]
        return whole(h) && fits(h) ? h : null
      }
      // (a bit operation within literal ends: a mask, a shift by a literal)
      if (BITWISE.has(op)) { const h = hullOf(e); if (whole(h) && fits(h) && isLit(h[0]) && isLit(h[1])) return h }
      return int32Valued(e, ps, seen) ? FULL() : null
    }
    // `p[i]`, a sum or difference of `st`: its hull within int32 as the copy's word, with the test
    // of its wide side before the statement where the hull leaves int32; null for no word.
    // A wide side that is a name a round hands the next (declared outside the loop, an int32 as
    // every write leaves it, read here before the round writes it) takes no test a round: the sum
    // demands a range of it, a seed the loop is read again under. The name enters each round
    // within its seed where it enters the loop there (one test in the guard) and every round
    // leaves it there, by the end of the body and by every `continue` (`diag = up` past the test
    // of `up`). Where a round leaves it a little past (`left = m`, `m` a tested sum's result, one
    // over what `left + 1` takes), the loop is read once more with every test of a wide side that
    // much inside the word; a name no reading holds to its seed is tested each round, as written here.
    const sumSite = (st, p, i) => {
      const e = p[i]
      if (!bailable || !slot || prefixImpure || dead || !Array.isArray(e) || (e[0] !== '+' && e[0] !== '-') || e.length !== 3) return null
      if (impure(st, st[0] === 'let' || st[0] === 'const' ? p : st)) return null
      const ps = [], a = wordHull(e[1], ps), b = wordHull(e[2], ps)
      if (!a || !b || !ps.every(fits)) return null
      const h = e[0] === '+' ? [add(a[0], b[0]), add(a[1], b[1])] : [sub(a[0], b[1]), sub(a[1], b[0])]
      if (!whole(h) || !isLit(h[0]) || !isLit(h[1])) return null
      const take = () => { siteSums.add(e); prods.push(...ps); accept(ps); if (ps.some(x => x[0] === 'test')) needPresence = true }
      // (within int32 by the hulls the walk holds its int32s in: the word, no test)
      if (fits(h)) { take(); return h }
      // (the narrow side: the literal hull of the smaller span; the other is tested)
      const width = (x) => x[1][1] - x[0][1]
      const right = width(b) <= width(a)
      const [nl, nu] = right ? [b[0][1], b[1][1]] : [a[0][1], a[1][1]], wi = right ? 1 : 2, wide = e[wi], wh = right ? a : b
      if (nu - nl > 2 ** 30) return null
      const top = h[1][1] > I32_MAX, bottom = h[0][1] < I32_MIN
      const open = typeof wide === 'string' && carriedOpen(wide)
      const hi = I32_MAX - (open ? 0 : seed.slack[1]), lo = I32_MIN + (open ? 0 : seed.slack[0])
      // the wide side's ends for the sum within the word
      // (`W + N`: lo - Nl ≤ W ≤ hi - Nu; `W - N`: lo + Nu ≤ W ≤ hi + Nl; `N - W`: Nu - hi ≤ W ≤ Nl - lo)
      let wl = null, wu = null
      if (e[0] === '+') { if (top) wu = hi - nu; if (bottom) wl = lo - nl }
      else if (right) { if (top) wu = hi + nl; if (bottom) wl = lo + nu }
      else { if (top) wl = nu - hi; if (bottom) wu = nl - lo }
      const held = [wl == null ? wh[0][1] : Math.max(wh[0][1], wl), wu == null ? wh[1][1] : Math.min(wh[1][1], wu)]
      if (held[0] > held[1]) return null
      const out = [lit(bottom ? Math.max(h[0][1], lo) : h[0][1]), lit(top ? Math.min(h[1][1], hi) : h[1][1])]
      // (every sum of the name in the round demands of the one seed)
      if (open) { const d = demands.get(wide); demands.set(wide, d ? [Math.max(d[0], held[0]), Math.min(d[1], held[1])] : held); take(); return out }
      const w = typeof wide === 'string' ? wide : `wide${T}${freshId(ctx)}`
      const tests = [...(wu == null ? [] : [['>', w, lit(wu)]]), ...(wl == null ? [] : [['<', w, lit(wl)]])]
      if (!bailFlag) {
        bailFlag = `bail${T}${freshId(ctx)}`
        bailSave = counterName ? `${counterName}${T}at${freshId(ctx)}` : null
        locals.add(bailFlag); if (bailSave) locals.add(bailSave)
      }
      const pre = [], swaps = []
      if (w !== wide) { pre.push(['const', ['=', w, cloneNode(wide)]]); swaps.push([e, wi, w, wide]); locals.add(w) }
      pre.push(['if', tests.reduce((x, y) => ['||', x, y]), ['{}', [';', ...(bailSave ? [['=', bailSave, counterName]] : []), ['=', bailFlag, [null, 1]], ['break']]]])
      bails.push({ list: slot[0], at: slot[1], pre, swaps })
      // (past its test the name lies where the sum takes it, until the round writes it)
      if (w === wide && env.has(wide)) env.set(wide, [lit(held[0]), lit(held[1])])
      take()
      return out
    }
    let dead = false, arms = 0   // (the arms of `if`s the walk stands in: a step there runs or not)
    const step = (s) => {
      if (dead || !Array.isArray(s)) return
      const op = s[0], v = versions.get(s)
      if (v || ALL_LOOPS.has(op)) {
        // (a tier's copy with no box too, as the other arm where the box's test stays)
        if (v) { absorb(s, v); if (v.tier) absorb(v.tier.wrapped, v.tier.record) }
        for (const n of writesIn(s).keys()) env.set(n, v?.cursorHulls.get(n) ? [lit(v.cursorHulls.get(n)[0]), lit(v.cursorHulls.get(n)[1])] : null)
        endCands(s)
        prefixImpure = true
        return
      }
      if (op === ';' || op === '{}') { for (let i = 1; i < s.length; i++) { slot = [s, i]; step(s[i]) } return }
      if (LEAVES.has(op)) { enter(s[1]); if (s[1] != null) indexWords(s[1]); endCands(s); if (op === 'continue') continues.push(new Map(env)); dead = true; return }
      if (op === 'if') {
        const after = enter(s[1])
        indexWords(s[1])
        endCands(s[1])
        if (impure(s[1])) prefixImpure = true
        const before = new Map(env)
        arms++
        refine(s[1], true); exit(after); step(s[2])
        const a = dead ? null : new Map(env); dead = false
        env.clear(); for (const [k, h] of before) env.set(k, h)
        refine(s[1], false); exit(after); if (s[3] != null) step(s[3])
        arms--
        const b = dead ? null : new Map(env); dead = false
        const out = join(a, b)
        env.clear()
        if (out) for (const [k, h] of out) env.set(k, h); else dead = true
        return
      }
      if (op === 'let' || op === 'const') {
        endCands(s)
        for (let i = 1; i < s.length; i++) {
          const d = s[i]
          if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string') { if (typeof d === 'string') env.set(d, null); continue }
          const name = d[1], e = d[2], after = enter(e)
          const holds = (h) => { exit(after); env.set(name, h); if (loopWrites.get(name)?.length === 1) once.set(name, h) }
          indexWords(e)
          const found = new Set(), leaves = new Set(), ok = (Array.isArray(e) || typeof e === 'string') && integral(e, found, intArray) && [...found].every(x => isIntName(x, leaves))
          const trunc = Array.isArray(e) && e[0] === '|' && e.length === 3 && isLit(e[2]) && e[2][1] === 0
          const ps = [], h = ok || trunc ? hullOf(e, ps) : null
          // (a sum no hull holds within int32: the copy tests its wide side and takes the word, an int32
          // of the copy where every other write of the name is one)
          const site = h && fits(h) && ps.every(fits) ? null : sumSite(s, d, 2)
          if (site) {
            holds(site); wraps.push([d, 2, e])
            const more = []
            if ((loopWrites.get(name) ?? NO_WRITES).every(v => v === e || v !== null && valuedThere(v, more)) && more.every(fits)) { words.set(name, site); prods.push(...more); accept(more) }
            continue
          }
          // (a truncation holds its hull by the tests on it, taken here: its name is an int32 already)
          const tested = trunc && h && ps.length > 0, untested = tested && !ps.every(fits)
          if (tested && !untested) { prods.push(...ps); accept(ps) }
          holds(untested ? FULL() : h ?? (ok ? null : floatHull(e)))
          // (a word where the name would otherwise be a Number: a product in it, a word or a guarded name read, an element)
          const needs = hasProduct(e) || e[0] === '[]' || [...found].some(x => x !== counter && (names.includes(x) || words.has(x) || cursors.has(x) || used.has(x) || guardable(x) && !(locals.has(x) && !ctx.scope.globals.has(x) && already(x))))
          if (!h || !needs || !inner.has(name) || !reaching.has(name) && !stepFeeds.has(name) || captured.has(name) || loopWrites.get(name)?.length !== 1 || !mayBeNumber(name) ||
              BITWISE.has(e[0]) || !fits(h) || !ps.every(fits)) continue
          words.set(name, h); wraps.push([d, 2, e]); prods.push(...ps); accept([h, ...ps]); guardLeaves(leaves)
          if (ps.some(x => x[0] === 'test')) needPresence = true
        }
        if (impure(s)) prefixImpure = true
        return
      }
      if (MUTATE_OPS.has(op) && typeof s[1] === 'string') {
        const after = enter(s[2])
        if (s[2] != null) indexWords(s[2])
        // (a sum no hull holds within int32, assigned: the copy tests its wide side and takes the word)
        const held = () => { if (boxed(s[1])) return true; const f = new Set(), h = integral(s[2], f) && [...f].every(isIntName) ? hullOf(s[2]) : null; return whole(h) && fits(h) }
        const site = op === '=' && !stepCands.has(s[1]) && !cursors.has(s[1]) && !held() ? sumSite(s, s, 2) : null
        if (impure(s)) prefixImpure = true
        if (site) { exit(after); env.set(s[1], site); wraps.push([s, 2, s[2]]); return }
        const cand = stepCands.get(s[1])
        if (cand) {
          const h = (writesIn(s).get(s[1])?.length ?? 0) === 1 ? stepHull(s, s[1]) : null
          // (a step in an arm runs or not: its advance from zero to the step's)
          if (h) { cand.lo += arms ? Math.min(0, h[0]) : h[0]; cand.hi += arms ? Math.max(0, h[1]) : h[1] } else stepCands.delete(s[1])
        }
        if (s[2] != null) for (const n of writesIn(s[2]).keys()) stepCands.delete(n)
        const cur = env.get(s[1]), k = op === '--' || op === '-1' ? -1 : litStep(s, s[1]), r = litReset(s, s[1]), f = new Set()
        const h = r != null ? [lit(r), lit(r)] : k != null ? cur && [on(cur[0], k, isIntName(s[1])), on(cur[1], k, isIntName(s[1]))]
          : op === '=' ? integral(s[2], f) && [...f].every(isIntName) ? hullOf(s[2]) : floatHull(s[2]) : null
        exit(after)
        env.set(s[1], h)
        return
      }
      if (op === 'postfix') return step(s[1])
      if (impure(s)) prefixImpure = true
      // (a store or a call steps the names in it; any other statement may not run what it writes)
      const after = MUTATE_OPS.has(op) || op === '()' ? enter(s) : forget(s)
      indexWords(s)
      endCands(s)
      if (after) exit(after)
    }
    for (const n of loopWrites.keys()) env.set(n, null)
    // (a seeded name enters each round within its seed)
    for (const [n, [lo, hi]] of seed.held) env.set(n, [lit(lo), lit(hi)])
    // (a held name enters each round in its box)
    for (const w of box?.held ?? []) env.set(w, [lit(0), lit(box.top)])
    // (and lies below what the loop's own test bounds it by: `i0 < N` leaves it at most N - 1)
    if (box) refine(loop[1], true)
    if (typeof counter === 'string') env.set(counter, counterHull())
    for (const [c, r] of cursorRange) env.set(c, r)
    // (past the steps of the loop's own test, `i < n && s[i++] > 32`)
    exit(enter(loop[loop[0] === 'for' ? 2 : 1]))
    // (a version in the body, a loop in it: the prefix is impure from there, as `step` reads)
    step(loop[loop[0] === 'for' ? 4 : 2])
    // The seeds. A demand past the seeds the walk ran under: the loop again, under it. Else each seed is
    // held where every round leaves its name within it, by the end of the body and by every `continue`;
    // one a round leaves a little past: the loop again with that slack in every test of a wide side, once;
    // one no reading holds: the loop again without it, its sums tested each round.
    if (demands.size || seed.held.size) {
      let again = false
      for (const [n, d] of demands) {
        const h = seed.held.get(n)
        if (!h || d[0] > h[0] || d[1] < h[1]) { seed.held.set(n, h ? [Math.max(h[0], d[0]), Math.min(h[1], d[1])] : d); again = true }
      }
      if (!again) {
        const lost = new Set(), past = [0, 0]
        for (const [n, [lo, hi]] of seed.held) for (const at of dead ? continues : [env, ...continues]) {
          const h = at.get(n), below = whole(h) && isLit(h[0]) ? lo - h[0][1] : Infinity, above = whole(h) && isLit(h[1]) ? h[1][1] - hi : Infinity
          if (below <= 0 && above <= 0) continue
          lost.add(n); past[0] = Math.max(past[0], below); past[1] = Math.max(past[1], above)
        }
        if (lost.size) {
          again = true
          if (!seed.slack[0] && !seed.slack[1] && past[0] <= MAX_SLACK && past[1] <= MAX_SLACK) seed.slack = past
          else { seed.slack = [0, 0]; for (const n of lost) { seed.held.delete(n); seed.drop.add(n) } }
        }
      }
      if (again) {
        if (++seed.tries > MAX_SEED_TRIES) { seed.off = true; seed.held.clear(); seed.slack = [0, 0] }
        pending.needB = false
        k--; continue
      }
    }
    // (the stepped cursors the walk kept: their ends over the loop, tested where not literal)
    for (const [c, { lo, hi }] of stepCands) {
      if (lo === 0 && hi === 0) continue
      const entry = heldHull(parent, idx, c)
      const top = hi > 0 ? ['+', entry ? lit(entry[1]) : c, ['*', trips, lit(hi)]] : entry ? lit(entry[1]) : c
      const bottom = lo < 0 ? ['+', entry ? lit(entry[0]) : c, ['*', trips, lit(lo)]] : entry ? lit(entry[0]) : c
      const atTop = literalTrips(top), atBottom = literalTrips(bottom)
      if (atTop != null && atTop > I32_MAX || atBottom != null && atBottom < I32_MIN) continue
      if (entry && (oneTrip(entry[1], hi) || oneTrip(entry[0], lo))) continue
      if (atTop == null) cursorTests.push(['<=', top, lit(I32_MAX)])
      if (atBottom == null) cursorTests.push(['>=', bottom, lit(I32_MIN)])
      if (!entry) cursorTests.push(['||', ['!==', c, lit(0)], ['>', ['/', lit(1), c], lit(0)]])
      cursorRange.set(c, [bottom, top])
      if (entry && entry[0] === entry[1]) cursorEntry.set(c, entry[0])
      if (entry && atTop != null && atBottom != null) cursorHulls.set(c, [atBottom, atTop])
      cursors.set(c, RING)   // (no terms for a loop around: its ends are the tests' alone)
    }
    // (a loop around others takes a copy for a bound, for its cursors' words, for
    // names the loops inside leave alone, or for names it steps itself that the
    // loops inside only read: a ring cursor the round steps between them,
    // `ptr = (ptr + 1) % m`, a bound, a start or an index of the taps' loops.
    // A name a loop inside writes is that loop's own copy's to hold.)
    const innerLoops = []; walkAst(loop, { enter: (n) => { if (n[0] === '=>') return false; if (n !== loop && LOOPS.has(n[0])) innerLoops.push(n) } })
    const leftAlone = names.every(n => innerLoops.every(l => !refsName(l, n, REFS_THROUGH_ARROWS)))
    const steppedAround = names.some(n => loopWrites.has(n)) && names.every(n => innerLoops.every(l => !isReassigned(l, n)))
    if (!counterBound && nested && !cursors.size && !box && !(names.length && (leftAlone || steppedAround))) continue
    for (const n of used) names.push(n)
    const presenceTests = needPresence ? presentGlobals.filter(n => !present.includes(n)).map(n => ['!=', n, [null, null]]) : []
    const wordTests = [], seenTests = new Set()
    for (const [lo, hi] of [...words.values(), ...prods, ...[...absorbs.values()].flatMap(a => a.extra.map(t => ['test', t]))]) for (const t of lo === 'test' ? [hi] : [span(lo)[0] >= I32_MIN ? null : ['>=', lo, lit(I32_MIN)], span(hi)[1] <= I32_MAX ? null : ['<=', hi, lit(I32_MAX)]]) {
      if (!t) continue
      const k = nodeKey(t)
      if (!seenTests.has(k)) { seenTests.add(k); wordTests.push(t) }
    }
    if (!names.length && !heldDivisors.length && !numbers.length && !present.length && !counterBound && !cursors.size && !wraps.length && !box) continue
    // (each side of a test read in the one form a word of the copy, or a sum or difference of two: a name an int32
    // by its test or entering as a literal, a literal, the counter of a `for` whose bound the guard holds in range,
    // and that bound, whatever computes it; else the loop again, as written)
    const iv = counterBound?.testAt === 2 ? loop[1][1][1] : null
    const word = (e) => typeof e === 'string' ? e === iv || names.includes(e) || counters.includes(e) : Array.isArray(e) && e[0] == null && Number.isFinite(e[1])
    const side = (e) => word(e) || Array.isArray(e) && (e[0] === '+' || e[0] === '-') && e.length === 3 && word(e[1]) && word(e[2])
    if (trial && !(side(trial.test[1]) && (counterBound?.testAt === trial.at || side(trial.test[2])))) { retried.add(loops[k][0]); k--; continue }
    // A Number the copy writes gets a name of its own too: a local has one
    // representation, and the original loop keeps the float values the copy
    // does not. The copy's own declarations also get fresh names. Fixed
    // nonnumeric outer values keep their binding, so copying a loop creates
    // no alias of a private string builder. A
    // number (every write an integer) is read by `+`: a plain read would
    // count as an integer use of the loop's own name. A name a write gives a
    // BigInt, no Number (`c ? null : BigInt(i)`, `a[0] + a[1]`), is no Number
    // the copy writes: it keeps its binding, whose kind says how it holds one
    // (ir/bigint.js holdsBits), and a copy has none.
    bodyWrites ??= allWrites()
    const bigintKind = (k) => tagOf(core(k)) === K.BIGINT
    const holdsBigint = (n) => bigintKind(kindOf(n)) || (bodyWrites.get(n) ?? NO_WRITES).some(v => v != null && bigintKind(kindOfExpr(v)))
    const written = [...locals].filter(n => loopWrites.has(n) && !inner.has(n) && !captured.has(n) && !ctx.funcs.names.has(n) && mayBeNumber(n) && !holdsBigint(n) && !already(n) && !boxed(n))
    const outer = [...new Set([...names, ...counters, ...numbers, ...present, ...written, ...box?.held ?? []])]
    const own = new Map([...outer, ...inner].map(n => [n, `${n}${T}int${freshId(ctx)}`]))
    for (const n of [...names, ...numbers]) fresh.add(own.get(n))
    // A non-counted index recurrence gets the nonnegative index domain;
    // a positive count closes wrap/decrement recurrences. Readonly offsets
    // retain signed entries. Subsequent writes still need a complete hull.
    const moving = names.filter(n => indexed.includes(n) && loopWrites.has(n) && !counts(loop, n))
    for (const c of cursors.keys()) if (!own.has(c)) { const m = `${c}${T}int${freshId(ctx)}`; own.set(c, m); outer.push(c) }
    // An inner guard whose names the loop holds (its own locals it does not
    // write, module bindings it cannot change, a cursor the loop budgets) is
    // decided once out here: the copy holds the inner fast arm alone, and the
    // loop, the other arm now, the inner loop as written (where the test fails
    // on the loop's own terms the inner copy could still run: that arm is for
    // the values, not the time, and one version of a nest is what every later
    // pass reads).
    // (an alias the inner test captures is declared around it: the copy declares
    // it around this loop instead, under the name the copy gives it)
    const innerTests = [], swapped = [], hoistedAliases = []
    // (where each inner version stands as the pass reads it, to restore if the pass hands over)
    const innerAt = []
    walkAst(loop, { enter: (n, p, i) => { if (n[0] === '=>') return false; if (versions.has(n) && p) { innerAt.push([p, i, p[i]]); return false } } })
    // (an inner box's tier taken in, and the slots of copies below boxes read as their loops for the copy)
    let tookBox = false
    const below = []
    // (a Number the inner copy wrote under a name of its own, for the loop as
    // written beside it: alone in this copy, it writes the name itself)
    const fastOf = (v) => {
      if (!v.undo.size) return v.version
      const fast = cloneWithSubst(v.version, new Map(), v.undo)
      const list = fast[1], decl = list[1]
      const self = (d) => Array.isArray(d) && d[0] === '=' && (d[2] === d[1] || Array.isArray(d[2]) && d[2][0] === 'u+' && d[2][1] === d[1])
      for (let k = decl.length - 1; k >= 1; k--) if (self(decl[k])) decl.splice(k, 1)
      if (decl.length === 1) list.splice(1, 1)
      for (let k = list.length - 1; k >= 1; k--) if (self(list[k])) list.splice(k, 1)
      return fast
    }
    // (an absorbed version: its tests this copy leaves, over its fast arm and `other`; an alias a
    // dropped test captured is declared from its name's word: the name is an int32 here, and the
    // alias keeps that representation where the name's own may be wider; the other aliases stay
    // declared around)
    const takeIn = (v, ab, other) => {
      const fast = fastOf(v), rest = ab.rest
      const kept = v.aliases.filter(a => !ab.subst.has(a))
      const guarded = rest.length ? ['if', rest.reduce((a, b) => ['&&', a, b]), fast, other] : fast
      const decls = [...kept.map(a => ['=', a, [null, 0]]), ...[...ab.subst].map(([a, n]) => ['=', a, ['|', n, [null, 0]]])]
      return decls.length ? ['{}', [';', ['let', ...decls], guarded]] : guarded
    }
    walkAst(loop, { enter: (n, p, i) => {
      if (n[0] === '=>') return false
      const v = versions.get(n)
      if (!v) return
      // (a cursor of this copy is an int32 every round, not the value an inner test captured
      // into an alias where the copy enters: a version capturing one is absorbed, its alias
      // taken from the cursor's word each round)
      const captured = new Set(v.conj?.nameTests.map(t => t.n))
      const hoist = v.names.every(x => (!loopWrites.has(x) && stableBound(x)) || cursors.has(x) && !captured.has(x)), ab = hoist ? null : absorbs.get(n)
      if (!hoist && !ab) return false
      if (hoist) {
        if (v.test) innerTests.push(v.aliases.length ? cloneWithSubst(v.test, new Map(), own) : v.test)
        for (const a of v.aliases) hoistedAliases.push(own.get(a) ?? a)
      }
      if (v.box) tookBox = true
      // (where a test of a box stays, its other arm is the copy below the box, as the box's guard has
      // it: taken in as this copy takes any inner version, where it can be, else with its guard)
      const t = v.tier, tab = t && absorbs.get(t.wrapped)
      const fast = !ab ? fastOf(v) : takeIn(v, ab, !t ? v.asWritten : tab ? takeIn(t.record, tab, t.record.asWritten)
        : (t.slot && (t.slot[0][t.slot[1]] = t.real, below.push(t)), t.wrapped))
      swapped.push([p, i, p[i]]); place(p, i, fast)
      return false
    } })
    // (the copy takes each derived integer and each such index as its word, every product in it an imul)
    const imulify = (e) => !Array.isArray(e) || e[0] === 'str' || e[0] === '[]' ? e : e[0] === '*' && e.length === 3 ? ['()', 'math.imul', [',', imulify(e[1]), imulify(e[2])]]
      : e[0] === '?:' && e.length === 4 ? ['?:', e[1], imulify(e[2]), imulify(e[3])] : e.map((x, i) => i ? imulify(x) : x)
    // (an element the guard proves present is read bare in the copy: its clones keep the proof, the loop as written has none)
    const held = getFactStore().guardProven, provenReads = prods.filter(p => p[2] != null && !held.has(p[2])).map(p => p[2])
    for (const n of provenReads) held.add(n)
    for (const b of bails) for (const [n, i, w] of b.swaps) n[i] = w
    // (each write of a held name the copy's word: `| 0`, the identity where the proof holds; a step as its sum)
    const boxWraps = []
    for (const w of box?.held ?? []) for (const { p, i, node } of box.writes.get(w)) {
      const op = node[0], e = op === '=' ? node[2] : op === '++' || op === '+1' ? ['+', w, [null, 1]] : op === '--' || op === '-1' ? ['-', w, [null, 1]] : [op.slice(0, -1), w, node[2]]
      if (Array.isArray(e) && BITWISE.has(e[0])) continue
      const wrapped = ['=', w, sameWord(e)]
      boxWraps.push([p, wrapped, p[i]]); p[i] = wrapped
    }
    for (const [n, i, e] of wraps) n[i] = sameWord(imulify(cloneWithSubst(e, new Map())))
    // (later statements first, so each position stays as the walk saw it)
    for (const b of [...bails].sort((x, y) => y.at - x.at)) b.list.splice(b.at, 0, ...b.pre)
    // (the copy steps a cursor by its stride's word, read once before the loop: the guard held it to an int32)
    const strideDecls = []
    for (const [c, n, e] of strides) {
      const w = `${c}${T}stride${freshId(ctx)}`
      fresh.add(w); locals.add(w)
      strideDecls.push(['=', w, sameWord(e)]); n[2] = w
    }
    const copy = cloneWithSubst(loop, new Map(), own)
    for (const n of provenReads) held.delete(n)
    for (const t of below) t.slot[0][t.slot[1]] = t.bail
    // (by identity: a bail's statements may have moved it in its list)
    for (const [p, wrapped, st] of boxWraps) p[p.indexOf(wrapped)] = st
    // (the box's tests at each head, a held name the copy's word: the round leaves for the loop as written where one fails)
    if (box?.heads.length) {
      if (!bailFlag) { bailFlag = `bail${T}${freshId(ctx)}`; locals.add(bailFlag) }
      const leave = ['{}', [';', ['=', bailFlag, [null, 1]], ['break']]]
      const tests = box.heads.map(([op, w, k]) => ['if', [op, own.get(w), k], cloneNode(leave)])
      const b = copy[2], list = Array.isArray(b) && b[0] === '{}' && Array.isArray(b[1]) && b[1][0] === ';' ? b[1] : Array.isArray(b) && b[0] === ';' ? b : null
      if (list) list.splice(1, 0, ...tests); else copy[2] = [';', ...tests, b]
    }
    settleTrial()
    for (const [, n, e] of strides) n[2] = e
    // (the walk's word reads a missed link as -1)
    if (linkWalk) {
      const w = own.get(linkWalk.c), a = own.get(linkWalk.A) ?? linkWalk.A
      walkAst(copy, { enter: (n) => {
        if (n[0] === '=>') return false
        if (n[0] === '=' && n[1] === w && Array.isArray(n[2]) && n[2][0] === '[]' && n[2][1] === a) {
          const e = n[2][2]
          n[2] = ['?:', ['&&', ['>=', cloneNode(e), [null, 0]], ['<', cloneNode(e), ['.', a, 'length']]], ['|', n[2], [null, 0]], [null, -1]]
        }
      } })
    }
    for (const [n, i, e] of wraps) n[i] = e
    for (const b of [...bails].sort((x, y) => x.at - y.at)) { b.list.splice(b.at, b.pre.length); for (const [n, i, , e] of b.swaps) n[i] = e }
    for (const [p, i, n] of swapped) p[i] = n
    // (a version only the boxes build stands on the loop as the planner with no box leaves it,
    // nothing cold: each inner node with a box what stands below it, for good)
    const solo = passB && !stash.get(loop)
    // (the loop as written is the other arm now: every inner version in it is
    // its loop as written too, the fast arm there would run as rarely)
    if (solo) toBase(loop)
    else writtenIn(loop)
    // the copy steps each cursor's word, and a while's counter's: the guard holds its
    // bound below the word's top by the loop's advance, so no step of it wraps
    let headSteps = []
    if (cursors.size || (loop[0] === 'while' && counters.length)) {
      const words = new Set([...cursors.keys(), ...(loop[0] === 'while' ? counters : [])].map(c => own.get(c)))
      // (a statement stepping a word: by a literal, by an expression, a conditional of such)
      headSteps = wordSteps(copy, words, (st) => {
        const n = st[0] === 'postfix' ? st[1] : st
        if (!Array.isArray(n) || !words.has(n[1])) return null
        if (stepOf(n) != null) return ['=', n[1], sameWord(['+', n[1], [null, stepOf(n)]])]
        if (n[0] === '--' || n[0] === '-1') return ['=', n[1], sameWord(['-', n[1], [null, 1]])]
        if (n[0] === '+=' || n[0] === '-=') return ['=', n[1], sameWord([n[0][0], n[1], n[2]])]
        if (n[0] === '=' && delta(n[2], n[1]) != null) return ['=', n[1], sameWord(n[2])]
        return null
      })
    }
    const boundDecl = []
    if (counterBound || cursorTests.length || wordTests.length || wraps.length) includeModule('math')
    if (counterBound) {
      const bound = `${counterBound.label ?? counterBound.terms[0]}${T}bound${freshId(ctx)}`
      fresh.add(bound)
      boundDecl.push(['=', bound, counterBound.bound])
      copy[counterBound.testAt][0] = counterBound.comparison
      copy[counterBound.testAt][2] = bound
      // (a start the guard holds within the word is one in the copy)
      if (counterBound.starts?.length) copy[1][1][2] = ['|', copy[1][1][2], [null, 0]]
      // (a counter tested at a name's offset: the counter alone, the name taken into the bound)
      if (counterBound.offsetAt) copy[counterBound.testAt][1] = copy[counterBound.testAt][1][counterBound.offsetAt]
    }
    // Capture the word in its fresh alias inside the type-guarded equality.
    // Its exact assignment is visible to flow analysis and is evaluated once.
    // A number, an int32 and not -0: `typeof x === 'number' && x === (x$ = x | 0) && (x !== 0 || 1 / x > 0)`;
    // the type first, so the test converts no object (a key's valueOf runs where the loop reads it);
    // a Number alone: `typeof x === 'number'`, the form whose arm the summary reads as a Number;
    // present: `x != null`
    // (a module binding read for the copy takes the guard of every name the loop converts)
    const quietGuards = [...names, ...counterBound?.terms ?? [], ...tripNames].some(n => !outerOk(n)) ? [...quiet ?? []] : []
    const boundTest = counterBound && !(counterBound.range?.[0] >= counterBound.min && counterBound.range[1] <= counterBound.max) ? [['&&', ['>=', counterBound.name, [null, counterBound.min]], ['<=', counterBound.name, [null, counterBound.max]]]] : []
    // (an inner test comes after the aliases this one captures: it reads them by the copy's names)
    const startTests = counterBound?.starts ?? []
    const typeNames = [...new Set([...counterBound?.terms ?? [], ...tripNames, ...quietGuards])]
    // (a name of the box within it: its word as written, or the alias its test captured; a held name's entry)
    // (a word as written that may be -0 is within [0, top] by comparison, and the proof reads a name of
    // the box as no -0, so `(i + 1) * z` a word where it is -0: the test an alias takes of its name)
    const notMinusZero = (n) => ['||', ['!==', n, [null, 0]], ['>', ['/', [null, 1], n], [null, 0]]]
    const boxTests = box ? [...box.stable.flatMap(n => box.ownWord.has(n) ? [['>=', n, [null, 0]], ['<=', n, [null, box.top]], ...(box.zeroTested.has(n) ? [notMinusZero(n)] : [])]
      : [['>=', own.get(n), [null, 0]], ['<=', own.get(n), [null, box.top]]]),
      ...box.entryTests.filter(([op, w]) => !(op === '>=' && moving.includes(w))).map(([op, w, k]) => [op, names.includes(w) ? own.get(w) : w, k])] : []
    // (a seeded name enters the loop within its seed: an int32 as every write leaves it, its ends the test)
    // A ring's cursor, a moving name every write of which in the loop is a remainder by one divisor the guard holds
    // above zero (`w = (w + 1) % len`), enters below its divisor, where every round leaves it: the copy's word of
    // it lies in the ring over the whole of its lifetime, and a step of it is a sum inside the word.
    const ringOf = (n) => {
      const vs = loopWrites.get(n), d = Array.isArray(vs[0]) && vs[0][0] === '%' && vs[0].length === 3 ? vs[0][2] : null
      return typeof d === 'string' && allDivisors.includes(d) && vs.every(v => Array.isArray(v) && v[0] === '%' && v.length === 3 && v[2] === d) ? d : null
    }
    const ringTests = moving.flatMap(n => { const d = ringOf(n); return d == null ? [] : [['<', own.get(n), divisors.includes(d) ? own.get(d) : d]] })
    const seedTests = [...seed.held].flatMap(([n, [lo, hi]]) => [...(lo > I32_MIN ? [['>=', n, [null, lo]]] : []), ...(hi < I32_MAX ? [['<=', n, [null, hi]]] : [])])
    const conj = {
      typeTests: typeNames.map(n => ({ n, test: numberGuard(n) })),
      nameTests: names.map(n => ({ n, alias: own.get(n), test: ['&&', ['&&', numberGuard(n), ['===', n, ['=', own.get(n), ['|', n, [null, 0]]]]], ['||', ['!==', n, [null, 0]], ['>', ['/', [null, 1], n], [null, 0]]]] })),
      movingTests: moving.map(n => ({ n, alias: own.get(n), test: ['>=', own.get(n), [null, 0]] })),
      boundPosTests: moving.length ? bounds.map(n => ({ n, alias: own.get(n), test: ['>', own.get(n), [null, 0]] })) : [],
      divisorTests: [...divisors.map(n => ({ n, alias: own.get(n), test: ['>', own.get(n), [null, 0]] })), ...heldDivisors.map(n => ({ n, test: ['>', n, [null, 0]] }))],
      numberTests: numbers.map(n => ({ n, test: ['===', ['typeof', n], [null, TYPEOF.number]] })),
      rest: [...boundTest, ...startTests, ...present.map(n => ['!=', n, [null, null]]), ...presenceTests, ...innerTests, ...cursorTests, ...wordTests, ...boxTests, ...seedTests, ...ringTests],
    }
    const tests = [...conj.typeTests.map(t => t.test), ...boundTest, ...conj.nameTests.map(t => t.test), ...conj.movingTests.map(t => t.test), ...conj.boundPosTests.map(t => t.test), ...conj.divisorTests.map(t => t.test),
      ...conj.numberTests.map(t => t.test), ...startTests, ...present.map(n => ['!=', n, [null, null]]), ...presenceTests, ...innerTests, ...cursorTests, ...wordTests, ...boxTests, ...seedTests, ...ringTests]
    const test = tests.length ? tests.reduce((a, b) => ['&&', a, b]) : null
    // (a counter enters as its literal; a cursor as its word, an int32 by the guard)
    // (the loop as written runs for the values the guard rejects: cold, with every loop in it;
    // a mark on the node and its body, which a clone carries: type/clone.js carrySite)
    const marked = []
    if (!solo) walkAst(loop, { enter: (n) => {
      if (n[0] === '=>') return false
      if (!ALL_LOOPS.has(n[0])) return
      if (!n.cold) { n.cold = true; marked.push(n) }
      const b = n[n[0] === 'for' ? 4 : n[0] === 'while' ? 2 : 1]
      if (Array.isArray(b) && !b.cold) { b.cold = true; marked.push(b) }
    } })
    // (`optimize.coldTrap`: the loop as written throws its version's number instead of
    // running, a diagnostic that finds a guard failing on an input the copy was meant for)
    const trap = () => ['{}', [';', ['throw', [null, (ctx.transform.coldTraps = (ctx.transform.coldTraps ?? 0) + 1)]]]]
    // The loop as written again, where the copy left for it: from the copy's counter, over the
    // names the copy wrote; its declarations under names of its own, as any copy's.
    const resumption = () => {
      if (ctx.transform.optimize?.coldTrap) return trap()
      const ren = new Map([...inner].map(n => [n, `${n}${T}cold${freshId(ctx)}`]))
      for (const [n, m] of ren) { locals.add(m); origin.set(m, origin.get(n) ?? n) }
      const r = cloneWithSubst(loop, new Map(), ren)
      if (r[0] === 'for') r[1] = bailSave ? ['let', ['=', ren.get(counterName), bailSave]] : null
      return ['{}', [';', ...outer.filter(n => loopWrites.has(n) && !readAfter(n)).map(n => landing(['=', n, own.get(n)], r)), r]]
    }
    // A word the guard holds within ends that the copy writes (a moving index, at 0 or above; a ring's cursor,
    // below its divisor), and a divisor it holds above zero, is a binding of the arm from there on, declared
    // from what the guard read: the numbers it holds over its lifetime are then the guard's ends and what each
    // write leaves it (type/interval-proof.js), none from before the test. A remainder by the divisor is a
    // word's there, and a ring's step a sum inside the word, which the emitter takes by a compare.
    // (declared as the word it is, `| 0`: an enclosing copy reads the binding's writes for an int32's)
    // (a divisor its own declaration's guard holds above zero is that already: the summary's hull of it, and its length's alias)
    const arm = new Map([...moving.map(n => own.get(n)), ...divisors.map(n => own.get(n)), ...heldDivisors.filter(n => !(notedLo(n) >= 1))].map(c => [c, `${c}${T}arm${freshId(ctx)}`]))
    for (const a of arm.values()) fresh.add(a)
    const inArm = (node) => arm.size ? cloneWithSubst(node, new Map(), arm) : node
    // (the declarations first: an enclosing copy reads them there, plan/integral-loops.js `undo`)
    const decl = ['let', ...[...arm].map(([c, a]) => ['=', a, ['|', c, [null, 0]]]), ...[...boundDecl, ...strideDecls, ...outer.filter(n => !names.includes(n)).map(n => ['=', own.get(n), counters.includes(n) ? [null, counterBound.entry] : cursors.has(n) ? cursorEntry.has(n) ? [null, cursorEntry.get(n)] : sameWord(n) :
      boxed(n) ? box.entries.get(n).lit != null ? [null, box.entries.get(n).lit] : ['|', n, [null, 0]] : already(n) ? ['u+', n] : n])].map(inArm)]
    // what the copy wrote under a name of its own, where the body reads it after the loop
    // or a loop around runs it again (a Number every write keeps an integer is renamed too: its sum is the copy's)
    const back = outer.filter(n => loopWrites.has(n) && readAfter(n)).map(n => inArm(landing(['=', n, own.get(n)], loop)))
    const inCopy = [...headSteps, copy].map(inArm)
    const version = ['{}', [';', decl, ...(bailFlag ? [['=', bailFlag, [null, 0]]] : []), ...inCopy, ...back, ...(bailFlag ? [['if', bailFlag, inArm(resumption())]] : [])]]
    // (nothing to test, a cursor from a literal: the copy alone, the loop as written for an enclosing version's other arm)
    const asWritten = ctx.transform.optimize?.coldTrap ? trap() : ['{}', [';', loop]]
    // A copy that can leave a while for the loop as written, standing alone, leaves to the loop as
    // written past its guard: one cold loop resumes it and runs where the guard fails (the flag set
    // until the copy starts). An enclosing copy that takes its fast arm takes it with its own resumption.
    // (a `for` with an init is no resumption of itself: the loop as written would run `z += 5` again)
    const merged = bailFlag && test && !bailSave && (loop[0] === 'while' || loop[1] == null) && !ctx.transform.optimize?.coldTrap
    const rest = merged ? outer.filter(n => loopWrites.has(n) && !readAfter(n)).map(n => inArm(landing(['=', n, own.get(n)], loop))) : null
    const guarded = !test ? [version] : !merged ? [['if', test, version, asWritten]]
      : [['if', test, ['{}', [';', decl, ['=', bailFlag, [null, 0]], ...inCopy, ...back, ...(rest.length ? [['if', bailFlag, ['{}', [';', ...rest]]]] : [])]]], ['if', bailFlag, asWritten]]
    const aliases = [...names.map(n => own.get(n)), ...hoistedAliases, ...(bailFlag ? [bailFlag, ...(bailSave ? [bailSave] : [])] : [])]
    const wrapped = aliases.length ? ['{}', [';', ['let', ...aliases.map(a => ['=', a, [null, merged && a === bailFlag ? 1 : 0]])], ...guarded]] : guarded[0]
    const found = new Set()
    if (test) walkAst(test, { enter: n => { if (n[0] === 'str') return false; for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string' && n[0] !== '()' && !aliases.includes(n[i])) found.add(n[i]) } })
    const undo = new Map(written.filter(n => !names.includes(n) && !counters.includes(n) && !cursors.has(n) && !numbers.includes(n) && !present.includes(n)).map(n => [own.get(n), n]))
    const record = { test, version, asWritten, loop, names: [...found], aliases, undo, trip: counterBound?.trip ?? null, advances: cursors, cursorHulls, conj, box: !!box || tookBox }
    // (the slot of the loop as written in this version: where a copy with a box above takes the other arm)
    const otherAt = !test ? null : merged ? [guarded[1], 2] : [guarded[0], 3]
    const built = { node: wrapped, records: [[wrapped, record]], versions: [version], owns: [own, arm], boundDecls: [boundDecl], record, test, asWritten, slot: otherAt, aliases, merged, bailFlag, fast: merged ? guarded[0][2] : null }
    pending.done = true
    if (!passB && pending.needB) {
      // (the pass with no box hands over to the boxes': the loop as it found it; the mark is
      // set false, not removed: every reader tests it, and the compiler, compiled by jz,
      // removes no field of a node)
      for (const n of marked) n.cold = false
      for (const [p, i, v] of innerAt) p[i] = v
      fromBase(pending.swaps)
      stash.set(loop, built); boxPass.add(loop)
      k--; continue
    }
    let final = built
    if (passB) {
      boxPass.delete(loop)
      const a = stash.get(loop)
      stash.delete(loop)
      // (a version only the boxes made stands on the loop as the planner left it; one that adds no
      // box is the other pass's again; one that needs no guard stands alone)
      if (!a) record.box = true
      else if (!record.box) final = a
      else if (test) final = combine(built, a)
    }
    commit(final, parent, idx, loop)
  }
  settle()
  return rewrote
}

export const versionIntegralLoops = (programFacts) => {
  if (ctx.transform.optimize?.versionIntegralLoops === false) return false
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const own = new Set((func.sig?.params ?? []).map(p => p.name))
    let rewrote = versionBody(func.body, own, ctx.summary?.at(func.sig), func, programFacts)
    // A closure's loops are its own (a callback a factory returns runs the
    // per-frame work): its parameters and declarations are its locals, and so
    // is a binding of the function it captures that nothing writes (a tap
    // count the factory destructured, `const { C, tables } = st`): what the
    // copy reads of it once is what every read of it is.
    let stable = null
    walkAst(func.body, { exit: (n) => {
      if (n[0] !== '=>' || !Array.isArray(n[2]) || n[2][0] !== '{}') return
      if (!stable) {
        const bound = new Set(own), written = new Set()
        collectBindings(func.body, bound)
        // (a declaration's `=` binds its name, it writes none)
        const writes = (m) => {
          if (!Array.isArray(m) || m[0] === 'str') return
          if (m[0] === 'let' || m[0] === 'const') { for (let i = 1; i < m.length; i++) writes(Array.isArray(m[i]) && m[i][0] === '=' ? m[i][2] : m[i]); return }
          if (MUTATE_OPS.has(m[0]) && typeof m[1] === 'string') written.add(m[1])
          for (let i = 1; i < m.length; i++) writes(m[i])
        }
        writes(frameNode(func))
        stable = new Set([...bound].filter(x => !written.has(x)))
      }
      const params = new Set()
      for (const p of extractParams(n[1])) collectParamName(p, params)
      walkAst(n[2], { enter: (m) => { for (let i = 1; i < m.length; i++) if (typeof m[i] === 'string' && stable.has(m[i])) params.add(m[i]) } })
      if (versionBody(n[2], params, ctx.summary?.at(n[1]), null, programFacts, [';', n[1], n[2]])) rewrote = true
    } })
    // rewritten in place: the facts cached for the body describe what it was
    if (rewrote) { invalidateProgramFactsCache(func.body); invalidateBodies([func.body]); changed = true }
  }
  return changed
}
