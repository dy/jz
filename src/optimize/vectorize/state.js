// What the vectorizer holds of the function it lifts and of the loop its lowerings are asked about, set around
// each vectorizeLaneLocal call (index.js).
import { walkAst } from '../../ast.js'
import { isArr } from './node-utils.js'

// The engine and the precision a function is lifted for, from the optimize config:
//   relaxF32      a Number's sum may take another order, a max kept by a test the lanes' own (relaxedFloat)
//   relaxedSimd   the engine runs relaxed SIMD: a truncation the word test holds takes its opcode
//   crPow         a constant exponent's power rounds correctly
// What a loop's verdict reads:
//   whyNotActive, whyNotReason   under --why-not-simd, the first refusal of the loop asked about
//   reasons       where a warnings sink asks, every lowering's refusal of it, `[kind, text]`: 'cost' (the
//                 lanes would cost more), 'carried' (a local carried from pass to pass), 'stride' (a record
//                 wider than a gather reads) or 'shape' (the rest)
// `fn`: the function; `words`: its locals that hold a word, taken on the first question (wordsOf).
export const vecState = { whyNotActive: false, whyNotReason: null, reasons: null, relaxF32: false, relaxedSimd: false, crPow: false, fn: null, words: null }
export const armVectorizer = (fn, whyNot, relaxedFloat, relaxedSimd, crPow) => {
  vecState.fn = fn
  vecState.words = null
  vecState.whyNotActive = whyNot
  vecState.whyNotReason = null
  vecState.reasons = null
  vecState.relaxF32 = relaxedFloat
  vecState.relaxedSimd = relaxedSimd
  vecState.crPow = crPow
}
/** Disarms it: ahead of every compile too (wat/assemble/optimize-module.js), for a lift that threw. */
export const disarmVectorizer = () => armVectorizer(null, false, false, false, false)

/** A lowering's refusal of the loop, recorded. */
export const refusedFor = (kind) => {
  vecState.reasons?.push([kind, null])
  if (kind === 'cost' && vecState.whyNotActive) vecState.whyNotReason ??= 'not profitable: vector cost/lane ≥ scalar cost'
  return null
}

const NO_NAMES = new Set()
// The f64 locals of the function being lifted that hold a word: every write of one converts an
// i32 (`f64.convert_i32_s`/`_u`), and it is no parameter (a local starts at 0, a word too). Its
// value is an integer within ±2^32, so it takes from or adds to a converted word exactly in f64,
// and the ToInt32 of that is the words' wrapping i32 add or subtract.
export function wordsOf() {
  if (vecState.words) return vecState.words
  const fn = vecState.fn
  if (!fn) return NO_NAMES
  const words = new Set(), not = new Set()
  for (const c of fn) if (isArr(c) && c[0] === 'param' && typeof c[1] === 'string') not.add(c[1])
  walkAst(fn, { enter: c => {
    if ((c[0] !== 'local.set' && c[0] !== 'local.tee') || typeof c[1] !== 'string') return
    const v = c[2]
    if (c.length === 3 && isArr(v) && (v[0] === 'f64.convert_i32_s' || v[0] === 'f64.convert_i32_u')) words.add(c[1])
    else not.add(c[1])
  } })
  for (const name of not) words.delete(name)
  return vecState.words = words
}
