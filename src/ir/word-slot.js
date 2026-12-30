/**
 * The two forms of an array's cell that keeps whole Numbers as words (compile/word-elements.js says which arrays, and
 * what the forms are), in the instructions that read and write one.
 *
 *   read   (if (result f64) (i64.eq (i64.extend_i32_s (i32.wrap_i64 (local.tee $w (i64.load …)))) (local.get $w))
 *            (then (f64.convert_i32_s (i32.wrap_i64 (local.get $w))))
 *            (else (call $__word_value (local.get $w))))
 *   write  (if (result i64) (i64.eq (i64.reinterpret_f64 (f64.convert_i32_s (i32.trunc_sat_f64_s v))) (i64.reinterpret_f64 v))
 *            (then (i64.extend_i32_s (i32.trunc_sat_f64_s v)))
 *            (else (call $__word_slot v)))
 *
 * A read that is used as a word is never made a double: an index takes the word (`wordKey`: -1 for what names no
 * element, 0 for a -0), an element stored into another such array keeps its bits (`wordBits` of the read). The calls are the runtime's (module/array.js).
 *
 * @module ir/word-slot
 */
import { inc } from '../ctx.js'
import { i64Hex, TOMB_NAN } from '../../layout.js'
import { typed } from './tag.js'
import { temp, tempI64 } from './locals.js'
import { extractF64Bits } from './pointers.js'

const isArr = Array.isArray
const is = (n, op, length) => isArr(n) && n[0] === op && n.length === length
const get = (name) => ['local.get', name]
const isWord = (w, value) => ['i64.eq', ['i64.extend_i32_s', ['i32.wrap_i64', value]], get(w)]
const WORD_TOP = 0x7fffffffn
/** What stands above the bits of a subnormal a word's would be taken for. */
export const LEAST = '0xfffe000000000000'

// What reads a cell that is no word: its value, that value where a Number is asked, the index it names.
const READS = new Set(['$__word_value', '$__word_number', '$__word_key'])
/** The read of a cell whose 64 bits are `load`, kept in `w`: a word by `then`, anything else by the runtime's `helper`. */
const cell = (w, load, type, then, helper) => (inc(helper), typed(['if', ['result', type], isWord(w, ['local.tee', w, load]),
  ['then', then], ['else', ['call', '$' + helper, get(w)]]], type))

/** The value of a cell, `load` its 64 bits. */
export const wordValue = (load) => {
  const w = `$${tempI64('wr')}`, read = (helper) => cell(w, load, 'f64', ['f64.convert_i32_s', ['i32.wrap_i64', get(w)]], helper)
  const out = read('__word_value')
  // (where a Number is asked: a hole and undefined are NaN, ir/coerce.js missToNaN)
  out.holeRead = Object.assign(read('__word_number'), { numberCanonical: true })
  return out
}

/** ToInt32 of a cell whose Numbers are words: its low half, 0 for a -0, undefined and null too; `missing`: a hole may stand there, whose low half is not. */
export const wordInt = ({ w, load }, missing) => missing
  ? typed(['select', ['i32.const', 0], ['i32.wrap_i64', ['local.tee', w, load]], ['i64.eq', get(w), ['i64.const', TOMB_NAN]]], 'i32')
  : typed(['i32.wrap_i64', load], 'i32')

/** The cell `n` reads, `{ w, load, key }`, where it is the read of one, its value or (`key`) the index it names; else null. */
export const wordRead = (n) => {
  if (!is(n, 'if', 5) || !is(n[2], 'i64.eq', 3) || !is(n[2][1], 'i64.extend_i32_s', 2) || !is(n[2][1][1], 'i32.wrap_i64', 2)) return null
  const set = n[2][1][1][1]
  if (!is(set, 'local.tee', 3) || !is(n[2][2], 'local.get', 2) || n[2][2][1] !== set[1] || !is(n[4], 'else', 2) ||
    !is(n[4][1], 'call', 3) || !READS.has(n[4][1][1])) return null
  return { w: set[1], load: set[2], key: n[4][1][1] === '$__word_key' }
}

/** `v`, a Number read of a cell or a miss of one, with `f` of each read in place of it, `lit` of each constant and
 *  `other` of what is neither beside them (a key that may be missing reads a property); null where no arm is a read or
 *  a constant, or where `v` has no arms and is neither. */
const arms = (v, type, f, lit, other) => {
  const read = wordRead(v)
  if (read) return f(read)
  if (extractF64Bits(v) !== null) return lit(v)
  if (is(v, 'if', 5) && v[1]?.[0] === 'result' && v[1][1] === 'f64' && v[3].length === 2 && v[4].length === 2) {
    const a = arms(v[3][1], type, f, lit, other), b = arms(v[4][1], type, f, lit, other)
    const rest = (arm) => other(arm.type == null ? typed(arm, 'f64') : arm)
    const out = (a || b) && typed(['if', ['result', type], v[2], ['then', a ?? rest(v[3][1])], ['else', b ?? rest(v[4][1])]], type)
    if (out && v.slowElse) out.slowElse = true   // (a loop's copy leaves where the runtime's arm would run, optimize/specialize.js)
    return out
  }
  if (isArr(v) && v[0] === 'block' && v[1]?.[0] === 'result' && v[1][1] === 'f64') {
    const last = arms(v[v.length - 1], type, f, lit, other)
    return last && typed(['block', ['result', type], ...v.slice(2, -1), last], type)
  }
  return null
}

/** Whether `v` is a read of a cell or has one for an arm. */
const readsCell = (v) => wordRead(v) !== null ||
  (is(v, 'if', 5) && v[3].length === 2 && v[4].length === 2 ? readsCell(v[3][1]) || readsCell(v[4][1])
    : isArr(v) && v[0] === 'block' && readsCell(v[v.length - 1]))

/** The array index a read of a cell names, -1 for none (ir/numeric.js keyIndex, `other` of what is no read beside
 *  one); null where `v` reads none. */
export const wordKey = (v, other) => !readsCell(v) ? null : arms(v, 'i32',
  ({ w, load }) => cell(w, load, 'i32', ['i32.wrap_i64', get(w)], '__word_key'),
  (v) => typed(['i32.const', Object.is(v[1], -0) ? 0 : wordConst(v) ?? -1], 'i32'), other)

/** The word a constant is, or null. */
const wordConst = (v) => v[0] === 'f64.const' && typeof v[1] === 'number' && (v[1] | 0) === v[1] && !Object.is(v[1], -0) ? v[1] : null

/** The bits a cell keeps of the constant `v`, in hex. */
const constSlot = (v) => {
  const word = wordConst(v)
  if (word !== null) return i64Hex(BigInt.asUintN(64, BigInt(word)))
  const hex = extractF64Bits(v), bits = BigInt(hex)
  return bits > 0n && bits <= WORD_TOP ? i64Hex(bits | BigInt(LEAST)) : hex
}

/** The bits a cell keeps of `v`, a value normalized as any array's (ir/sentinels.js canonicalNumberIR). */
export const wordBits = (v) => {
  if (v.type === 'i32' && !v.unsigned && v.ptrKind == null) return typed(['i64.extend_i32_s', v], 'i64')
  if (is(v, 'f64.convert_i32_s', 2)) return typed(['i64.extend_i32_s', v[1]], 'i64')
  // (a hole too: what could tell it from undefined, `in`, a method that skips it, keeps the array's cells boxed)
  const moved = arms(v, 'i64', ({ load }) => typed(load, 'i64'), (v) => typed(['i64.const', constSlot(v)], 'i64'), wordBits)
  if (moved) return moved
  const t = is(v, 'local.get', 2) ? null : `$${temp('wv')}`, value = () => t === null ? v.slice() : get(t)
  inc('__word_slot')
  // (the word written out twice: a test that writes nothing folds with its reads, optimize/int-narrow.js)
  const out = typed(['if', ['result', 'i64'],
    ['i64.eq', ['i64.reinterpret_f64', ['f64.convert_i32_s', ['i32.trunc_sat_f64_s', value()]]], ['i64.reinterpret_f64', value()]],
    ['then', ['i64.extend_i32_s', ['i32.trunc_sat_f64_s', value()]]],
    ['else', ['call', '$__word_slot', value()]]], 'i64')
  return t === null ? out : typed(['block', ['result', 'i64'], ['local.set', t, v], out], 'i64')
}
