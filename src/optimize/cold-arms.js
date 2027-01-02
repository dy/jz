/**
 * An arm that never comes back, a throw's, stands past the code that runs (the last word on
 * every condition, after watr).
 *
 * V8 writes a function's blocks in reverse post-order of its graph: of a branch's two targets
 * the false one follows it, and the true one, where it does not come back, goes behind all that
 * the other reaches. A test against zero is taken off the condition by turning the two round,
 * and `ne` is `eq` against zero. So the arm of `(if (i32.eqz x) (then throw))` is written right
 * behind its branch, 28 instructions of arm64 for the exception's making, and the arm of `(if
 * (i32.lt_u x 1) (then throw))` at the function's end. A method that reads a few fields of
 * `this`, each asked whether it is there, is mostly such arms: placing queens (72 of them in
 * the inlined recursion) took 1.21 to 1.28 times as long with them in between, an Apple M4
 * under V8 13.6, 14.1 and 14.6.
 *
 * So the arm is the `then`, and its condition one V8 does not turn, of as many instructions: an
 * integer comparison inverted, a word asked to be under one, unequal words asked for a bit they
 * differ in. A float comparison stays as it is: its inverse is no comparison (NaN), and made a
 * word it costs two instructions more, which took what the place gives.
 *
 * And an arm that seldom runs is said to be one, by the branch hints of the WebAssembly metadata
 * specification (the section `metadata.code.branch_hint`; Firefox reads it from 127, V8 from
 * some version past 13.6 to 14.1): one that throws, and one where the runtime's own test found
 * its rare case, a pointer that has moved, a value that outlives its scope, an array to grow
 * (`RARE`). Such an arm comes back, so no order of blocks sets it apart; hinted, V8 writes it
 * past the function's end and keeps its registers' saving there: the towers' stand-in took 0.83
 * of its time, the queens' 0.88, the scheduler's 0.89 (an Apple M4, V8 14.6). A hint is about
 * four bytes. Text output holds none: a tool that reads none fails on an annotation.
 *
 * @module optimize/cold-arms
 */
import { TESTS, FLOAT_TESTS } from './op-sets.js'

const isArr = Array.isArray
const INVERSE = new Map(['i32', 'i64'].flatMap((t) => [['eq', 'ne'], ['lt_s', 'ge_s'], ['lt_u', 'ge_u'], ['gt_s', 'le_s'], ['gt_u', 'le_u']]
  .flatMap(([a, b]) => [[`${t}.${a}`, `${t}.${b}`], [`${t}.${b}`, `${t}.${a}`]])))

/** Whether a statement never ends: a throw, a trap, or an operation on one's value. */
const never = (n) => n === 'unreachable' || isArr(n) && (n[0] === 'unreachable' || n[0] === 'throw' || n[0] === 'throw_ref' ||
  n[0] !== 'if' && n[0] !== 'block' && n[0] !== 'loop' && n[0] !== 'try_table' && n.some((c, i) => i > 0 && isArr(c) && never(c)))
/** Whether an arm of statements never ends. */
export const leaves = (arm) => arm !== undefined && arm.some((c, i) => i > 0 && never(c))

// What the emitter calls past a test of its own that almost never holds.
const RARE = new Set(['$__ptr_offset_fwd', '$__esc_put', '$__esc_put_elem', '$__esc_elem', '$__frame_outer', '$__root', '$__memgrow', '$__arr_set_idx_ptr', '$__arr_set_num', '$__arr_set_num_word', '$__word_value', '$__word_number', '$__word_key', '$__word_slot'])
/** Whether an arm calls one of them each time it runs. */
export const rare = (n) => n[0] === 'call' ? RARE.has(n[1]) || n.some((c, i) => i > 1 && isArr(c) && rare(c))
  : n[0] !== 'if' && n[0] !== 'block' && n[0] !== 'loop' && n[0] !== 'try_table' && n.some((c, i) => i > 0 && isArr(c) && rare(c))
/** Whether `c` is the runtime's kind of test, of addresses, lengths and tags: the program's own are of its Numbers, or of what it knows. */
const asks = (c) => INVERSE.has(c[0]) || c[0] === 'i32.eqz' || c[0] === 'i64.eqz'
/** Whether `c` asks the escape log's word (optimize/quiet-receivers.js), past which a store seldom has anything to tell. */
const told = (c) => c[0] === 'i32.lt_u' && isArr(c[2]) && c[2][0] === 'global.get' && c[2][1] === '$__quiet'
// A number's own operation past the range its machine form holds: a remainder of 2^53 and more, a word of a number past
// the conversion's ends, a number of what is none. The emitter tests the number, writes the form, and calls the runtime
// for the rest; told that arm is the seldom one, V8 keeps the loop's numbers in registers across the call.
const PAST = new Set(['$__rem', '$__to_int32', '$__to_num'])
/** The arm of an `if` that calls the runtime for the number `c` found past its form: 1 the `then`, 0 the `else`, null neither.
 *  `literal`: the value of a constant, a pooled one's too. */
const past = (c, then, other, literal) => {
  if (!FLOAT_TESTS.has(c[0]) || !other) return null
  const named = (n) => isArr(n) && (n[0] === 'local.get' || n[0] === 'local.tee') ? n[1] : null
  const range = isArr(c[1]) && c[1][0] === 'f64.abs' && literal(c[2]) >= 2 ** 31
  const x = range ? named(c[1][1]) : c[0] === 'f64.eq' && named(c[1]) === named(c[2]) ? named(c[1]) : null
  if (x === null) return null
  const reads = (n) => isArr(n) && (n[0] === 'local.get' ? n[1] === x : n.length === 2 && reads(n[1]))
  const calls = (n) => isArr(n) && (n[0] === 'call' ? PAST.has(n[1]) && reads(n[2]) : n.length === 2 && calls(n[1]))
  const above = c[0] === 'f64.ge' || c[0] === 'f64.gt'
  return calls(above ? then : other) ? +above : null
}
export const HINT = '@metadata.code.branch_hint'

/** The condition `c` in a form V8 does not turn round; `c` itself where it has none. */
const straight = (c) => {
  if (c[0] === 'i32.eqz') return denied(c[1]) ?? c
  if (c[0] === 'i32.ne') return ['i32.xor', c[1], c[2]]
  if (c[0] === 'i64.ne') return ['i64.gt_u', ['i64.xor', c[1], c[2]], ['i64.const', 0]]
  return c
}
/** The condition that holds where `c` does not, straight; null where a float test stands in the way. */
const denied = (c) => {
  if (!isArr(c)) return null
  if (c[0] === 'i32.eqz') return straight(c[1])
  if (INVERSE.has(c[0])) return straight([INVERSE.get(c[0]), c[1], c[2]])
  if (FLOAT_TESTS.has(c[0])) return null
  if ((c[0] === 'i32.and' || c[0] === 'i32.or') && test(c[1]) && test(c[2])) {
    const a = opposite(c[1]), b = opposite(c[2])
    return a && b && [c[0] === 'i32.and' ? 'i32.or' : 'i32.and', a, b]
  }
  return ['i32.lt_u', c, ['i32.const', 1]]
}
const test = (n) => isArr(n) && (TESTS.has(n[0]) || (n[0] === 'i32.and' || n[0] === 'i32.or') && test(n[1]) && test(n[2]))
/** The test, 0 or 1, that holds where the test `c` does not. */
const opposite = (c) => {
  if (INVERSE.has(c[0])) return [INVERSE.get(c[0]), c[1], c[2]]
  if (c[0] === 'i32.eqz') return test(c[1]) ? c[1] : ['i32.ne', c[1], ['i32.const', 0]]
  if (c[0] === 'i64.eqz') return ['i64.ne', c[1], ['i64.const', 0]]
  if (FLOAT_TESTS.has(c[0])) return null
  const a = opposite(c[1]), b = opposite(c[2])
  return a && b && [c[0] === 'i32.and' ? 'i32.or' : 'i32.and', a, b]
}

/** Write each condition of `ast` (a module) that guards an arm which never comes back so that the arm stands
 *  last, and with `hints` say of each arm that seldom runs that it does. */
export function coldArms(ast, { hints = false } = {}) {
  const start = ast.find((n) => isArr(n) && n[0] === 'start')?.[1] ?? '$__start'
  let says = false
  const pooled = new Map(hints ? ast.filter((n) => isArr(n) && n[0] === 'global' && isArr(n[3]) && n[3][0] === 'f64.const').map((n) => [n[1], n[3]]) : [])
  const literal = (n) => isArr(n) && n[0] === 'f64.const' ? Number(n[1]) : isArr(n) && n[0] === 'global.get' && pooled.has(n[1]) ? Number(pooled.get(n[1])[1]) : NaN
  const walk = (n) => {
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) walk(n[i])
    if (n[0] !== 'if') return
    const e = isArr(n[n.length - 1]) && n[n.length - 1][0] === 'else' ? n.length - 1 : 0, t = (e || n.length) - 1, c = t - 1
    if (!isArr(n[t]) || n[t][0] !== 'then' || !isArr(n[c])) return
    const test = n[c]
    let a = leaves(n[t]), b = e > 0 && leaves(n[e])
    if (a && b) return
    if (a) n[c] = straight(test)
    else if (b) {
      const not = denied(test), then = n[t]
      if (not) {
        n[c] = not
        n[t] = ['then', ...n[e].slice(1)]
        n[e] = ['else', ...then.slice(1)]
        a = true; b = false
      }
    }
    if (!says) return
    if (!a && !b && asks(test)) { a = told(test) || rare(n[t]); b = e > 0 && rare(n[e]) }
    else if (!a && !b) { const far = past(test, n[t], e > 0 && n[e], literal); a = far === 1; b = far === 0 }
    // (in front of the `if` itself, past its condition: the instruction the hint is of)
    if (a !== b) n.splice(t, 0, [HINT, a ? '"\\00"' : '"\\01"'])
  }
  // (the module's start runs once, and may be spent before the module is: snapshot.js)
  for (const f of ast) if (isArr(f) && f[0] === 'func') { says = hints && f[1] !== start; walk(f) }
  return ast
}
