/**
 * An `and` of two tests whose second has grown float tests of its own is the first test,
 * and the second where it holds (after the forwarding):
 *
 *   (i32.and A (i32.ne (f64.lt x 0) (f64.lt y 0)))  →  (if (result i32) A (then …) (else (i32.const 0)))
 *
 * The emitter joins two cheap tests bitwise, both run (emit/shared.js eagerSelectOK): two
 * locals compared are as cheap as a test gets. The source of a crossing test names four
 * such answers (`const l1 = area2(…) < 0`) and joins two inequalities of them, `l1 !== l2
 * && l3 !== l4`; the optimizer's forwarding then writes each float test where its one
 * reader stands, inside the `and`. V8 makes a word of every float test it does not branch
 * on (a compare and a `cset`, then the words' own compare): four made and joined before one
 * branch, where a compiler of C branches on the first inequality. A loop of crossing tests
 * (test/pair-tests.js CROSS) took 6,960 ns a pass where it takes 5,522 (an Apple M4, the
 * median of nine processes each way), and pmath's ear clipping, which makes that test of its
 * every edge, 1.03 to 1.06 times as long (bench/polytri, fifteen paired rounds, twice).
 *
 * Judged where the second operand holds two float tests or more; an `and` of two single
 * tests (a range, `lo <= x && x <= hi`) stays one word, which measured no slower. The
 * second operand writes nothing, so running it only where the first holds changes no value;
 * both are tests (0 or 1), so the `else` arm's 0 is the `and`'s own. In the program's
 * functions alone (`user`): an `and` of the runtime's is one its author wrote as it stands.
 *
 * @module optimize/short-ands
 */
const isArr = Array.isArray
// (sets, not patterns: the compiler compiles itself, and its source keeps to plain string tests)
const FLOAT_TESTS = new Set(['f64.eq', 'f64.ne', 'f64.lt', 'f64.gt', 'f64.le', 'f64.ge', 'f32.eq', 'f32.ne', 'f32.lt', 'f32.gt', 'f32.le', 'f32.ge'])
const WORD_TESTS = new Set(['i32.eqz', 'i64.eqz', 'i32.eq', 'i32.ne', 'i32.lt_s', 'i32.lt_u', 'i32.gt_s', 'i32.gt_u', 'i32.le_s', 'i32.le_u', 'i32.ge_s', 'i32.ge_u',
  'i64.eq', 'i64.ne', 'i64.lt_s', 'i64.lt_u', 'i64.gt_s', 'i64.gt_u', 'i64.le_s', 'i64.le_u', 'i64.ge_s', 'i64.ge_u'])
const JOINS = new Set(['i32.and', 'i32.or'])
// what the second operand may not do, since it no longer runs every time: write, call, leave
const WRITES = new Set(['local.set', 'local.tee', 'global.set', 'call', 'call_indirect', 'call_ref', 'return_call', 'br', 'br_if', 'br_table', 'return',
  'unreachable', 'throw', 'memory.grow', 'memory.copy', 'memory.fill', 'block', 'loop', 'if', 'try', 'try_table'])

/** A value that is 0 or 1: a comparison, or tests joined. */
const test = (n) => isArr(n) && (FLOAT_TESTS.has(n[0]) || WORD_TESTS.has(n[0]) || JOINS.has(n[0]) && n.length === 3 && test(n[1]) && test(n[2]))
const quiet = (n) => !isArr(n) || !(WRITES.has(n[0]) || typeof n[0] === 'string' && n[0].includes('.store')) && n.every(quiet)
const floatTests = (n) => { if (!isArr(n)) return 0; let k = FLOAT_TESTS.has(n[0]) ? 1 : 0; for (let i = 1; i < n.length; i++) k += floatTests(n[i]); return k }

/** Run the second half of each such `and` where the first holds, in the program's functions of `ast` (a module). */
export function shortAnds(ast, { user = () => true } = {}) {
  if (!isArr(ast)) return ast
  const walk = (n) => {
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!isArr(c)) continue
      walk(c)
      if (c[0] === 'i32.and' && c.length === 3 && test(c[1]) && test(c[2]) && quiet(c[2]) && floatTests(c[2]) >= 2)
        n[i] = ['if', ['result', 'i32'], c[1], ['then', c[2]], ['else', ['i32.const', 0]]]
    }
  }
  for (const fn of ast) if (isArr(fn) && fn[0] === 'func' && typeof fn[1] === 'string' && user(fn[1])) walk(fn)
  return ast
}
