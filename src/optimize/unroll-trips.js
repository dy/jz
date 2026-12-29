/**
 * An innermost loop of a few iterations known at compile time is its body
 * written out once per iteration (speed tier).
 *
 * A stencil's taps, a box window, a fixed-arity reduction run a loop whose
 * counter starts at a literal and stops at one, often only once a function is
 * specialized for its arguments (`for (let k = -r; k <= r; k++)` with r = 4,
 * nine taps). V8 unrolls such a loop fully only below four iterations, and
 * partially otherwise with its exit test kept in every copy, so each tap paid a
 * compare, a branch and the counter's step on the chain of its sums. Written
 * out, the counter is a literal in every copy, an address that moves with it a
 * displacement from one pointer (optimize/unroll-rounds.js `pointersOf`), and
 * the engine folds the counter into the tests it reaches.
 *
 * A loop qualifies where
 *   - its body is straight-line work: no loop, no branch, no `if`, no handler
 *     (a body that branches keeps its branches in every copy, while what the
 *     copies save, the exit test and the counter's step, is the same; a box
 *     blur's clamped edge loops grew its module by a tenth for nothing measurable),
 *     and it has no result;
 *   - it is a top-test loop `(block $b … (loop $l (br_if $b C) BODY (br $l)))`,
 *     the last statement of its block, or a bottom-test loop
 *     `(loop $l BODY (br_if $l C))`;
 *   - C compares an i32 counter with a literal (in a bottom-test loop C may
 *     step it: `(local.tee $k (i32.add (local.get $k) (i32.const s)))`), every
 *     other write of the counter in the loop is one step
 *     `(local.set $k (i32.add (local.get $k) (i32.const s)))` among BODY's own
 *     statements, and the counter is set to a literal by the last write of it
 *     on the straight path before the loop, inside any loop enclosing both;
 *   - its trip count, counted as the wasm words wrap, is at least 4 (below
 *     that V8 writes it out itself) and at most 16, and its body written out
 *     that many times holds at most 300 instructions: LLVM's full-unroll
 *     threshold at -O3, the toolchain whose code jz's is measured against.
 * Labels the body's blocks declare are named afresh in each copy.
 *
 * It runs after watr, on the loops as the passes before it left them (the
 * vectorizer's tap loops among them), and before the passes that read a
 * counted loop's counter (`ringLaps`, `pointerExits`).
 *
 * @module optimize/unroll-trips
 */
import { wordOf } from './address.js'
import { readLoop, readTest, stepOf } from './vectorize/addr-model.js'
import { copyOf, pointersOf, stepsOf } from './unroll-rounds.js'
import { liveSeq } from './liveness.js'

const isArr = Array.isArray
export const MIN_TRIPS = 4, MAX_TRIPS = 16, MAX_SIZE = 300
const LISTS = new Set(['func', 'block', 'loop', 'then', 'else'])
const LABELLED = new Set(['block', 'loop', 'if', 'try', 'try_table'])
const HEADER = new Set(['param', 'result', 'local', 'export', 'type'])
const WRAPPER = new Set(['then', 'else', 'result', 'param', 'type', 'local', 'export'])
const CMP = {
  'i32.lt_s': (a, b) => a < b, 'i32.le_s': (a, b) => a <= b, 'i32.gt_s': (a, b) => a > b, 'i32.ge_s': (a, b) => a >= b,
  'i32.lt_u': (a, b) => (a >>> 0) < (b >>> 0), 'i32.le_u': (a, b) => (a >>> 0) <= (b >>> 0),
  'i32.gt_u': (a, b) => (a >>> 0) > (b >>> 0), 'i32.ge_u': (a, b) => (a >>> 0) >= (b >>> 0),
  'i32.eq': (a, b) => a === b, 'i32.ne': (a, b) => a !== b,
}

// `(i32.add (local.get $k) (i32.const s))`: s, else null (the forms of a step this pass takes of stepOf's)
const stepBy = (k, v) => { const s = stepOf(k, v); return s && s.op === 'i32.add' && !s.swapped && s.by != null ? s.by : null }
/** The instructions of `n`. */
export const size = (n) => { if (!isArr(n)) return 0; let s = typeof n[0] === 'string' && !WRAPPER.has(n[0]) ? 1 : 0; for (let i = 1; i < n.length; i++) s += size(n[i]); return s }
const some = (n, f) => isArr(n) && (f(n) || n.some((c, i) => i > 0 && some(c, f)))
const writes = (n, k) => some(n, m => (m[0] === 'local.set' || m[0] === 'local.tee') && m[1] === k)

// An i32 operation of two words, as wasm computes it, or undefined.
const ARITH = {
  'i32.add': (a, b) => (a + b) | 0, 'i32.sub': (a, b) => (a - b) | 0, 'i32.mul': (a, b) => Math.imul(a, b),
  'i32.and': (a, b) => a & b, 'i32.or': (a, b) => a | b, 'i32.xor': (a, b) => a ^ b,
  'i32.shl': (a, b) => a << (b & 31), 'i32.shr_s': (a, b) => a >> (b & 31), 'i32.shr_u': (a, b) => (a >>> (b & 31)) | 0,
}
// what a body written out may not hold: it is straight-line work
const STRAIGHT_OUT = new Set(['loop', 'if', 'br', 'br_if', 'br_table', 'return', 'throw', 'throw_ref', 'rethrow', 'try', 'try_table', 'return_call', 'return_call_indirect', 'return_call_ref'])
const CALLS = new Set(['call', 'call_indirect', 'call_ref'])
const HANDLER = new Set(['try', 'try_table', 'catch', 'catch_all', 'catch_ref', 'catch_all_ref', 'delegate'])
const FLOW = new Set(['if', 'block', 'loop', 'br', 'br_if', 'br_table', 'return', 'unreachable', 'try', 'try_table', 'throw', 'return_call', 'return_call_indirect'])

/** The literal values of locals on the straight path into a point: `at(path, x)` is the word
 *  local `x` holds just before the child `path` ends at (the ancestors, each with the index of
 *  the child on the way), or null. The path is followed back to the last statement that writes
 *  x, which runs straight through (no branch, no conditional arm): its evaluation, from the
 *  words it reads there, gives the value; above the head of a loop another iteration's value
 *  arrives. */
const entryValues = () => {
  const memo = new Map()
  const at = (path, x, depth = 0) => {
    if (depth > 8) return null
    for (let d = path.length - 1; d >= 0; d--) {
      const [list, i0] = path[d]
      const listy = LISTS.has(list[0])
      // (what a handler resumes after is unknown)
      if (HANDLER.has(list[0])) return null
      for (let i = i0 - 1; i >= 1; i--) {
        const s = list[i]
        // (an arm runs alone: an else arm's path passes the test, not the then arm)
        if (list[0] === 'if' && isArr(s) && (s[0] === 'then' || s[0] === 'else')) continue
        if (!writes(s, x)) continue
        // (an earlier operand of an instruction ran before, as an earlier statement did; so did a
        // br_if's operands, and the way on is the one it did not take: a loop's guard that sets
        // its counter, `(br_if $b (i32.ge_s (local.tee $k (i32.const 0)) …))`)
        if ((s[0] === 'br_if' ? s.slice(2) : [s]).some(o => some(o, m => FLOW.has(m[0])))) return null
        const key = s
        let env = memo.get(key)
        if (!env) {
          env = new Map()
          const before = path.slice(0, d).concat([[list, i]])
          const ev = (n) => {
            if (!isArr(n)) return null
            const op = n[0]
            if (op === 'i32.const') return wordOf(n)
            if (op === 'local.get') return env.has(n[1]) ? env.get(n[1]) : at(before, n[1], depth + 1)
            if (op === 'local.set' || op === 'local.tee') { const v = n.length === 3 ? ev(n[2]) : null; env.set(n[1], v); return op === 'local.tee' ? v : null }
            const vs = []
            for (let j = 1; j < n.length; j++) if (isArr(n[j])) vs.push(ev(n[j]))
            return ARITH[op] && vs.length === 2 && vs[0] != null && vs[1] != null ? ARITH[op](vs[0], vs[1]) : null
          }
          ev(s)
          memo.set(key, env)
        }
        return env.get(x) ?? null
      }
      // (above a loop's head another iteration's value arrives; a function's start: a parameter)
      if (listy && (list[0] === 'loop' || list[0] === 'func')) return null
    }
    return null
  }
  return at
}

// the tests this pass takes of readTest's: an i32 comparison of the counter itself, no `i32.eqz` over it
const takes = (t) => !!t && t.type === 'i32' && !t.flips && !t.shift
/** The test of `cond`: { k, step, test(k) } where C compares the counter with a word `bound`
 *  gives (a literal, a local the loop does not write), possibly through the counter's own step:
 *  the counter on the left, but where the right reads as one and the left is no such word. */
const testOf = (cond, bound) => {
  const left = readTest(cond, 'left'), right = readTest(cond, 'right')
  const t = takes(left) && !(takes(right) && bound(left.bound) == null) ? left : right
  const c = takes(t) ? bound(t.bound) : null
  if (c == null) return null
  const f = CMP[t.op], test = t.side === 'left' ? v => f(v, c) : v => f(c, v)
  if (!t.tee) return { k: t.counter, step: null, test }
  const s = stepBy(t.counter, t.tee)
  return s == null ? null : { k: t.counter, step: s, test }
}

/** Write out the qualifying loops of every function in `module`. */
export function unrollTrips(module) {
  if (!isArr(module)) return module
  for (const fn of module) {
    if (!isArr(fn) || fn[0] !== 'func' || !some(fn, n => n[0] === 'loop')) continue
    const taken = new Set(), at = entryValues(), decls = [], names = new Set()
    let past = null, head = 1
    for (let i = 1; i < fn.length; i++) if (isArr(fn[i]) && HEADER.has(fn[i][0])) { head = i + 1; if (typeof fn[i][1] === 'string') names.add(fn[i][1]) }
    // the pointers of a loop written out, and whether a local is live past it as the function came (optimize/liveness.js)
    const pointer = () => { let i = decls.length, p; do p = `$__tp${i++}`; while (names.has(p)); names.add(p); decls.push(['local', p, 'i32']); return p }
    const outsideOf = (loop) => {
      if (!past) {
        past = new Map()
        some(fn, n => { if (n[0] === 'loop') past.set(n, null); return false })
        liveSeq(['func', ...fn.slice(head)], new Set(), new Map(), new Map(), past)
      }
      const live = past.get(loop)
      return (name) => !live || live.has(name)
    }
    some(fn, n => { if (LABELLED.has(n[0]) && typeof n[1] === 'string') taken.add(n[1]); return false })
    const visit = (n, path) => {
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!isArr(c)) continue
        path.push([n, i])
        visit(c, path)
        path.pop()
        if (c[0] === 'loop' && LISTS.has(n[0])) {
          const out = unrollAt(c, n, i, path, taken, at, outsideOf, pointer)
          if (out) { n.splice(i, 1, ...out); i += out.length - 1 }
        }
      }
    }
    visit(fn, [])
    if (decls.length) fn.splice(head, 0, ...decls)
  }
  return module
}

// The statements that replace `loop` (child `pos` of the statement list `list`, `path` its
// ancestors), or null. `at` reads a local's word on the way in, `outsideOf` says what is live past
// a loop, `pointer` names a local for an address.
function unrollAt(loop, list, pos, path, taken, at, outsideOf, pointer) {
  const label = typeof loop[1] === 'string' && loop[1][0] === '$' ? loop[1] : null
  if (!label) return null
  const body = loop.slice(2)
  if (body.some(s => isArr(s) && (s[0] === 'result' || s[0] === 'param' || s[0] === 'type'))) return null
  // (a top test leaves to the block the loop ends)
  const r = readLoop(loop), shape = r?.form
  if (!r || shape === 'top' && !(list[0] === 'block' && list[1] === r.out && pos === list.length - 1)) return null
  const cond = loop[r.at][2], inner = shape === 'top' ? body.slice(1, -1) : body.slice(0, -1)
  // straight-line work: no inner loop, no branch, no choice, no handler
  if (inner.some(s => some(s, m => STRAIGHT_OUT.has(m[0])))) return null
  const into = path.concat([[list, pos]])
  // a bound: a literal, or a local the loop leaves alone that holds a word on the way in
  const bound = (b) => wordOf(b) ?? (isArr(b) && b[0] === 'local.get' && typeof b[1] === 'string' && !writes(loop, b[1]) ? at(into, b[1]) : null)
  const t = testOf(cond, bound)
  if (!t || (shape === 'top' && t.step != null)) return null
  const { k } = t
  // the counter's writes: its steps among the body's own statements, the step of the test
  let step = t.step
  for (const s of inner) {
    if (isArr(s) && s[0] === 'local.set' && s[1] === k && s.length === 3 && stepBy(k, s[2]) != null && !writes(s[2], k)) {
      if (step != null) return null
      step = stepBy(k, s[2])
    } else if (writes(s, k)) return null
  }
  if (!step) return null
  const k0 = at(into, k)
  if (k0 == null) return null
  // the trips, as the words wrap
  let trips = 0, v = k0
  if (shape === 'top') { while (!t.test(v)) { if (++trips > MAX_TRIPS) return null; v = (v + step) | 0 } }
  else { for (;;) { if (++trips > MAX_TRIPS) return null; v = (v + step) | 0; if (!t.test(v)) break } }
  if (trips < MIN_TRIPS) return null
  if (trips * inner.reduce((s, x) => s + size(x), 0) > MAX_SIZE) return null
  // A round of every trip (optimize/unroll-rounds.js): a local a trip steps once is the word it holds there or a
  // constant past what it came with, an access whose address it moves a displacement from one pointer. (Not where
  // the body calls: a callee may write a global an address reads, or throw to a handler that reads the counter.)
  const calls = inner.some(s => some(s, m => CALLS.has(m[0]))), stride = new Map(), steps = calls ? stride : stepsOf(inner)
  const work = inner.filter((st, i) => st[0] !== 'local.set' || steps.get(st[1])?.[1] !== i)
  for (const [name, [d]] of steps) stride.set(name, d)
  if (t.step != null) {
    if (calls) work.push(['local.set', k, ['i32.add', ['local.get', k], ['i32.const', String(step)]]])
    else stride.set(k, step)
  }
  const outside = outsideOf(loop), { at: sites, inits, idle } = pointersOf(work, stride, outside, pointer, trips)
  const out = [...inits], word = (i) => ['i32.const', (k0 + i * step) | 0]
  for (let i = 0; i < trips; i++) {
    const ahead = new Map()
    for (const [name, d] of stride) ahead.set(name, name === k ? word(i) : i * d)
    for (const st of work) if (!idle.has(st)) out.push(copyOf(st, ahead, i, taken, sites, null))
  }
  for (const [name, d] of stride) if (outside(name)) out.push(['local.set', name, name === k ? word(trips) : ['i32.add', ['local.get', name], ['i32.const', trips * d]]])
  return out
}
