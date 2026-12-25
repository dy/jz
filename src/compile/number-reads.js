/**
 * Which names some read takes as a number, and which the reads take by their word alone.
 *
 * ToInt32 and ToUint32 agree on the low word and give it again when asked again (ECMA-262 7.1.6,
 * 7.1.7), so a name every read of which converts it may hold the word from its write on, whatever
 * was written: a fraction, NaN, an integer past 2^31. A read converts as an operand of a bitwise
 * operator or a shift, as an argument of Math.imul or Math.clz32, as the value stored to an integer
 * element, and as what another such name is given: an assignment, an argument, a return.
 *
 * What a name holds widens the reads that do. An int32 is its own word (`INT32`): every read of that name
 * does. An integer near zero (`WHOLE`, |v| < 2^32), or such an integer or a missing value (`MAYBE`, an
 * integer element's read), is taken by its word in two more. A sum read as a word: `a + b | 0` is one
 * word for a and for any integer congruent to it modulo 2^32, where the sum is exact. Not beside a
 * fraction (`0.5 + b | 0` rounds toward zero, from either side of it), and a missing term makes the
 * sum 0, which its word would not: that name keeps its number (`missing`), the others of the sum need
 * not. A product by an integer is a sum. And a test of truth: such an integer is 0 where its word is,
 * and a missing value false as 0 is.
 *
 * The two conversions differ past 2^63, where `| 0` saturates (ir/numeric.js toI32) and an element's
 * store is exact (toInt32): a name some store reads is told apart, for its writes to convert as that does.
 *
 * A Boolean is its number to a read that converts it so: arithmetic, a comparison, a test of truth, `==`
 * (which takes it for its number itself), Math's. Any other takes the value (`told`): `===`, `typeof`, a
 * sum that may join strings, a key, what the program does not show. The names no read does so may hold
 * the numbers of the Booleans they are given (plan/number-booleans.js).
 *
 * Every other read takes the number: a comparison, an index (`a[2 ** 32]` is no element), arithmetic
 * nothing converts, a closure the scan cannot name, the host. The demand goes back through what the
 * name was given, to a fixpoint: what is left when it settles is the greatest set of names that may
 * hold their words.
 *
 * @module compile/number-reads
 */
import { COMPARE_OPS, MUTATE_OPS, commaList, extractParams, classifyParam, collectParamName, PARAM_NAME, PARAM_DEFAULT, PARAM_PATTERN, isBlockBody } from '../ast.js'
import { constIntExpr } from '../static.js'
import { typedElemAux, TYPED_ELEM_CODE } from '../../layout.js'
import { K, TAGS, bitOf, NUMBER } from '../summary/kind.js'

/** What `paramKey` and a frame's `own` answer for a slot that is a word already: what is given to it
 *  is converted there, exactly where some read of the slot is an integer element's store. */
export const HELD_WORD = 1, HELD_EXACT = 2

/** The name the result of `fn` goes by among the others (no name of the program's has a '#'). */
export const resultName = (fn) => fn + '#'

/** What a name holds: any number, an integer near zero or a missing value, such an integer alone, an
 *  int32 (no -0, and no Boolean, which another read tells from its number). */
export const ANY_NUMBER = 0, MAYBE = 1, WHOLE = 2, INT32 = 3

const WORD_OPS = new Set(['&', '|', '^', '~', '<<', '>>', '>>>'])
const WORD_WRITES = new Set(['&=', '|=', '^=', '<<=', '>>=', '>>>='])
const WORD_FNS = new Set(['math.imul', 'math.clz32'])
const isWordFn = (callee) => typeof callee === 'string' && WORD_FNS.has(callee)
const SUMS = new Set(['+', '-', 'u-', 'u+'])
// what takes the number of each of its operands, and what answers one of them
const NUMBER_READS = new Set(['-', '*', '/', '%', '**', 'u-', 'u+', '<', '<=', '>', '>=', '==', '!=', '!', '++', '--', '-=', '*=', '/=', '%=', '**=', ...WORD_OPS, ...WORD_WRITES])
const ANSWERS_ONE = new Set(['&&', '||', '??'])
// how far from zero an integer near it reaches, and a sum that adds exactly
const TERM = 4294967295, EXACT = 9007199254740992, UINT32 = TYPED_ELEM_CODE.Uint32Array
// Operators over one or two expressions, a sequence in either a sequence and no list.
const OVER_EXPRESSIONS = new Set([...COMPARE_OPS, ...SUMS, '*', '/', '%', '**', '??', 'throw'])
const NUMERIC = bitOf(K.NUMBER) | bitOf(K.BOOL), MISSING = bitOf(K.ABSENT) | bitOf(K.NULLISH)
const isTruth = (e) => Array.isArray(e) && (COMPARE_OPS.has(e[0]) || e[0] === '!')
/** Whether a kind holds numbers alone (a Boolean the number it converts to), or those and what `beside` names. */
const isNumberKind = (kind, beside = 0) => kind != null && (kind & TAGS & ~(NUMERIC | beside)) === 0

/**
 * The names of `frames` that some read takes as a number (`numbers`); of the others, those a missing
 * value of which some sum shows (`missing`) and those an integer element's store reads (`stored`);
 * `ranged`, the excused ones a read takes as a number; `told`; `levelOf`, what a name holds. A frame is `{ body, view, own }`: its statements (or an expression
 * body, its value returned), the summary's view of it, and what stands for its result: its name, or
 * how a return converts where it is a word already.
 *
 * `paramKey(callee, k)` and `resultKey(callee)` name the slots a call passes through, a parameter by
 * its own name and a result by `resultName`; null where nothing is known of the slot, which reads
 * and gives a number, and for a parameter that is a word already how its argument converts. `excused(name)`: its number is its word (a range inside it). `known(name)`:
 * what a name holds where the caller proves it, undefined where what the frames show it given does.
 * `outside(name)`: code beside the frames reads it, so what they give it is read as a number.
 * `telling`: whether `told` is asked, the names some read of which tells a Boolean from its number.
 */
export function collectNumberReads(frames, { paramKey, resultKey, typedCtorOf, excused, known, outside = () => false, telling = false }) {
  const numbers = new Set(), missing = new Set(), stored = new Set(), ranged = new Set(), told = new Set(), queue = [], given = new Map()
  const read = new Set(), asked = [], tested = new Set() // the names read as numbers, the sums', and those a test of truth reads
  const unseen = new Set(), lacking = new Set()          // names given values no frame shows, and those a call leaves out
  let frame = null, inner = 0, collecting = true, sum = null

  const take = (name) => {
    if (collecting) { read.add(name); return }
    if (excused(name)) { ranged.add(name); return }
    if (numbers.has(name) || levelOf(name) === INT32) return
    numbers.add(name)
    queue.push(name, 'number')
  }
  const tell = (name) => { if (told.has(name)) return; told.add(name); if (!collecting) queue.push(name, 'value') }
  const lack = (name) => { if (numbers.has(name) || missing.has(name)) return; missing.add(name); queue.push(name, 'maybe') }
  const keep = (name) => { if (stored.has(name)) return; stored.add(name); queue.push(name, 'store') }
  const give = (name, value) => {
    if (!collecting) return
    let l = given.get(name)
    if (!l) given.set(name, l = [])
    l.push(value, frame)
  }
  // One term's name that is no integer leaves every other of its sum a number.
  const settle = (names) => {
    let least = INT32
    for (const name of names) least = Math.min(least, levelOf(name))
    for (const name of names) if (least === ANY_NUMBER) take(name); else if (levelOf(name) === MAYBE) lack(name)
  }
  const testName = (name) => { if (collecting) tested.add(name); else if (levelOf(name) === ANY_NUMBER) take(name) }
  // The element type of an integer view's element (an int32 but for Uint32Array's), -1 of another access.
  const intElement = (n) => {
    const aux = typeof n[1] === 'string' ? typedElemAux(typedCtorOf(n[1], frame)) : null
    return aux != null && (aux & 7) <= UINT32 && !(aux & (32 | 64)) ? aux & 7 : -1
  }

  // How far from zero `e` reaches where it is an integer or missing, each of its names taken for one;
  // Infinity where it may be another number.
  const reach = (e) => {
    if (typeof e === 'string') return TERM
    if (typeof e === 'number') return Number.isInteger(e) ? Math.abs(e) : Infinity
    if (!Array.isArray(e)) return Infinity
    const op = e[0]
    if (op == null) return typeof e[1] === 'number' && Number.isInteger(e[1]) ? Math.abs(e[1]) : Infinity
    if (WORD_OPS.has(op) || COMPARE_OPS.has(op) || op === '!' || op === '[]' && intElement(e) >= 0) return TERM
    if (op === '+' || op === '-') return reach(e[1]) + reach(e[2])
    if (op === 'u-' || op === 'u+') return reach(e[1])
    if (op === '*') { const a = reach(e[1]), b = reach(e[2]); return a === Infinity || b === Infinity ? Infinity : a * b }
    if (op === ',' || op === '(') return reach(e[e.length - 1])
    if (op === '=') return typeof e[1] === 'string' && reach(e[2]) <= TERM ? TERM : Infinity
    if (op === '?:') return Math.max(reach(e[2]), reach(e[3]))
    return op === '()' && (isWordFn(e[1]) || typeof e[1] === 'string' && resultKey(e[1]) !== null) ? TERM : Infinity
  }

  // An expression where one is read: the steps of a sequence ahead of its last are read by nothing.
  const expr = (n, mode) => {
    while (Array.isArray(n) && (n[0] === ',' || n[0] === '(')) { for (let i = 1; i < n.length - 1; i++) walk(n[i], 'none'); n = n[n.length - 1] }
    walk(n, mode)
  }
  // A test of truth: a name's own, and each side of a conjunction of them.
  const test = (n) => {
    while (Array.isArray(n) && (n[0] === ',' || n[0] === '(')) { for (let i = 1; i < n.length - 1; i++) walk(n[i], 'none'); n = n[n.length - 1] }
    if (typeof n === 'string') testName(n)
    else if (Array.isArray(n) && (n[0] === '&&' || n[0] === '||' || n[0] === '!')) for (let i = 1; i < n.length; i++) test(n[i])
    else if (Array.isArray(n) && n[0] === '=' && typeof n[1] === 'string') { walk(n, 'none'); testName(n[1]) }
    else {
      const key = Array.isArray(n) && n[0] === '()' && typeof n[1] === 'string' ? resultKey(n[1]) : null
      if (key !== null) { walk(n, 'none'); testName(key) } else walk(n, 'number')
    }
  }
  const slotMode = (slot) => slot === HELD_EXACT ? 'store' : 'word'
  // mode: how what `n` answers is read: 'none', 'word', 'store' (an integer element's), 'term' (of a sum
  // one of those two reads), 'maybe' (as an integer or missing) or 'number'
  const walk = (n, mode) => {
    if (typeof n === 'string') {
      if (mode === 'number') take(n)
      else if (mode === 'value') { if (telling) tell(n); take(n) }
      else if (mode === 'store') keep(n)
      else if (mode === 'term') sum.push(n)
      else if (mode === 'maybe') settle([n])
      return
    }
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op == null || op === 'str') return
    if (op === '=>') {
      inner++
      for (const p of extractParams(n[1])) {
        const c = classifyParam(p)
        collectParamName(c[PARAM_PATTERN] ?? c[PARAM_NAME], unseen)
        if (c[PARAM_DEFAULT] != null) expr(c[PARAM_DEFAULT], 'value')
        if (c[PARAM_PATTERN] != null) walk(c[PARAM_PATTERN], 'value')
      }
      if (isBlockBody(n[2])) walk(n[2], 'none'); else expr(n[2], 'value')
      inner--
      return
    }
    if (op === ';' || (op === '{}' || op === ',') && mode === 'none') { for (let i = 1; i < n.length; i++) walk(n[i], 'none'); return }
    if (op === 'if' || op === 'while') { test(n[1]); for (let i = 2; i < n.length; i++) walk(n[i], 'none'); return }
    if (op === 'for') { walk(n[1], 'none'); if (n.length > 3) test(n[2]); else walk(n[2], 'none'); walk(n[3], 'none'); walk(n[4], 'none'); return }
    if (op === 'return') {
      const own = inner ? null : frame.own
      if (own == null) expr(n[1], 'value')
      else { if (typeof own === 'string') give(own, n[1]); expr(n[1], slotMode(own)) }
      return
    }
    if (op === '.') { walk(n[1], 'value'); return }
    if (op === ':') { if (Array.isArray(n[1])) walk(n[1], 'value'); walk(n[2], mode); return }
    if (op === '!') { test(n[1]); return }
    if (op === '?:') { test(n[1]); expr(n[2], mode); expr(n[3], mode); return }
    if ((op === '&&' || op === '||') && mode !== 'number' && mode !== 'value') {
      if (mode === 'none') test(n[1]); else if (typeof n[1] === 'string') { walk(n[1], mode); testName(n[1]) } else expr(n[1], 'number')
      expr(n[2], mode)
      return
    }
    if (WORD_OPS.has(op)) { for (let i = 1; i < n.length; i++) expr(n[i], 'word'); return }
    if (op === '()') {
      const callee = n[1], args = commaList(n[2])
      if (isWordFn(callee)) { for (const a of args) walk(a, 'word'); return }
      if (typeof callee === 'string') {
        const key = mode === 'none' || mode === 'word' ? null : resultKey(callee)
        if (key !== null) walk(key, mode)
        // (what a list spread into the arguments gives, and what a call leaves out, no frame shows)
        const spread = args.findIndex(a => Array.isArray(a) && a[0] === '...'), shown = spread < 0 ? args.length : spread
        for (let k = 0; k < args.length; k++) {
          const p = k < shown ? paramKey(callee, k) : null
          if (p == null) { walk(args[k], callee.startsWith('math.') ? 'number' : 'value'); continue }
          if (typeof p === 'string') give(p, args[k])
          walk(args[k], slotMode(p))
        }
        for (let k = shown, p; typeof (p = paramKey(callee, k)) === 'string'; k++) if (spread < 0) lacking.add(p); else { unseen.add(p); if (telling) tell(p); take(p) }
        return
      }
    }
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < n.length; i++) {
        const d = n[i]
        if (typeof d === 'string') { if (!isNumberKind(frame.view?.kindOf(d))) lacking.add(d) }
        else if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') { give(d[1], d[2]); expr(d[2], 'word') }
        else walk(d, 'value')
      }
      return
    }
    if (op === '=' && typeof n[1] === 'string') {
      // (what an assignment answers is the number assigned, which the word its name holds is not)
      if (mode !== 'none' && mode !== 'word') walk(n[1], mode)
      give(n[1], n[2])
      expr(n[2], mode === 'none' ? 'word' : mode)
      return
    }
    if (op === '=' && Array.isArray(n[1]) && n[1][0] === '[]' && intElement(n[1]) >= 0 &&
        (constIntExpr(n[1][2]) != null || frame.view?.kindOfExpr(n[1][2]) === NUMBER)) {
      walk(n[1][2], 'value'); expr(n[2], mode === 'none' || mode === 'word' ? 'store' : mode)
      return
    }
    if (WORD_WRITES.has(op) && typeof n[1] === 'string') { expr(n[2], 'word'); return }
    // (a sum that may join strings reads each as it is)
    const joins = telling && (op === '+' || op === '+=') && !(isNumberKind(frame.view?.kindOfExpr(n[1]), MISSING) && isNumberKind(frame.view?.kindOfExpr(n[2]), MISSING))
    if (!joins && (SUMS.has(op) || op === '*') && mode !== 'none' && mode !== 'number' && mode !== 'value' && (mode === 'term' || reach(n) <= EXACT)) {
      const outer = sum, root = mode !== 'term'
      if (root) sum = []
      for (let i = 1; i < n.length; i++) expr(n[i], 'term')
      if (root) { if (collecting) asked.push(sum); else settle(sum); sum = outer }
      return
    }
    // (a step, a compound of arithmetic, a pattern, the head of a loop over a collection, a catch: values of any kind)
    if (MUTATE_OPS.has(op) || op === 'of' || op === 'in' || op === 'catch') collectParamName(op === 'catch' ? n[2] : n[1], unseen)
    const each = OVER_EXPRESSIONS.has(op) ? expr : walk
    const how = !joins && (op === '+' || op === '+=') || NUMBER_READS.has(op) || ANSWERS_ONE.has(op) && mode !== 'value' ? 'number' : 'value'
    for (let i = 1; i < n.length; i++) each(n[i], how)
  }

  // What each name holds: a greatest fixpoint over the names the reads ask of and those their values
  // name, a name that falls asking again for each that rests on it.
  const levels = new Map(), restOn = new Map(), asking = []
  const rests = (name, e) => {
    if (typeof e === 'string') {
      if (excused(e)) return INT32
      const k = known(e)
      if (k !== undefined) return k
      let r = restOn.get(e)
      if (!r) restOn.set(e, r = new Set())
      r.add(name)
      if (!levels.has(e)) { levels.set(e, INT32); asking.push(e) }
      return levels.get(e)
    }
    if (!Array.isArray(e) || e[0] == null) {
      const v = constIntExpr(e)
      return v !== null && v === (v | 0) && !Object.is(v, -0) ? INT32 : reach(e) <= TERM ? WHOLE : ANY_NUMBER
    }
    const op = e[0]
    if (op === '>>>') return (constIntExpr(e[2]) & 31) !== 0 ? INT32 : WHOLE
    if (WORD_OPS.has(op)) return INT32
    if (COMPARE_OPS.has(op) || op === '!') return WHOLE
    if (op === 'u+') return isTruth(e[1]) ? INT32 : rests(name, e[1])
    if (op === 'u-') return constIntExpr(e) ? INT32 : Math.min(rests(name, e[1]), WHOLE)
    if (op === ',' || op === '(') return rests(name, e[e.length - 1])
    if (op === '=') return typeof e[1] === 'string' ? rests(name, e[2]) : ANY_NUMBER
    if (op === '?:') return Math.min(rests(name, e[2]), rests(name, e[3]))
    if (op === '&&' || op === '||') return Math.min(rests(name, e[1]), rests(name, e[2]))
    if (op === '[]') {
      const elem = intElement(e), kind = elem < 0 ? null : frame.view?.kindOfExpr(e)
      return isNumberKind(kind) ? elem === UINT32 ? WHOLE : INT32 : isNumberKind(kind, MISSING) ? MAYBE : ANY_NUMBER
    }
    if (op !== '()') return ANY_NUMBER
    if (isWordFn(e[1])) return INT32
    const key = typeof e[1] === 'string' ? resultKey(e[1]) : null
    return key !== null ? rests(name, key) : ANY_NUMBER
  }
  const levelOf = (first) => {
    const was = frame, level = rests(null, first)
    if (!asking.length) return level
    while (asking.length) {
      const name = asking.pop(), values = given.get(name)
      let level = values === undefined || unseen.has(name) ? ANY_NUMBER : lacking.has(name) ? MAYBE : INT32
      for (let i = 0; level > ANY_NUMBER && i < values.length; i += 2) { frame = values[i + 1]; level = Math.min(level, rests(name, values[i])) }
      if (level >= levels.get(name)) continue
      levels.set(name, level)
      for (const r of restOn.get(name) ?? []) if (r !== null) asking.push(r)
    }
    frame = was
    return levels.get(first)
  }

  for (const f of frames) { frame = f; walk(f.own === undefined || isBlockBody(f.body) ? f.body : ['return', f.body], 'none') }
  collecting = false
  for (const name of told) queue.push(name, 'value')
  for (const name of given.keys()) if (outside(name)) { if (telling) tell(name); take(name) }
  for (const name of read) take(name)
  for (const names of asked) settle(names)
  for (const name of tested) testName(name)
  for (let i = 0; i < queue.length; i += 2) {
    const values = given.get(queue[i])
    if (values) for (let j = 0; j < values.length; j += 2) { frame = values[j + 1]; expr(values[j], queue[i + 1]) }
  }
  return { numbers, missing, stored, ranged, told, levelOf }
}
