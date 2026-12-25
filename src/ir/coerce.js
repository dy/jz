/**
 * ToNumber/ToString/ToPrimitive coercion: toNumF64/toStrI64 (the two big
 * dispatch chains), the OrdinaryToPrimitive method-fallback machinery
 * (objectToPrimitive), the nullish-sentinel
 * coercion pair (coerceNullishToNum/Str), the Error-schema toString special
 * case (coerceRest/errToStringIR/ssoStrI64), and cloneIR (the IR-aliasing-safe
 * duplication these all lean on).
 *
 * @module ir/coerce
 */

import { TO_PRIMITIVE } from '../evaluation-effects.js'
import { ctx, inc, PTR, LAYOUT, OPTF } from '../ctx.js'
import { ERR_CLASS_NAMES, ERR, errorCodeLiteral } from '../../err-codes.js'
import { ptrBits, i64Hex, OBJECT_SCHEMA_HI_MASK, objectSchemaGuardHex } from '../../layout.js'
import { VAL, repOf, numericStorage, mayBeUndefined, intCertainOf } from '../reps.js'
import { valTypeOf, censusMaybeUndefined, censusMaybeUndefinedKind, numericDenied, boolTagged, mixedBoolKind, payloadFree, hasAmbiguousBoolMerge, isPresentNumber } from '../kind.js'
import { intExprRange } from '../static.js'
import { K, bitOf, hasTag, tagOf, NULL_BITS, TAGS, NUMBER_OPS } from '../summary/kind.js'
import { COMPOUND_NUMERIC_OPS } from '../kind-traits.js'
import { COMPARE_OPS, literalNumber, callNode } from '../ast.js'
import { typed } from './tag.js'
import { temp, tempI32, tempI64 } from './locals.js'
import { asF64, asI64 } from './numeric.js'
import { isPlanTaggedBigint, isPlanRawBigint, materializeDeferredBigint, readI64 } from './bigint.js'
import { NULL_NAN, UNDEF_NAN, TRUE_NAN, FALSE_NAN, truthyIR, nullableBoolBoxIR, isNullish, numberCarrierIR, numberOfCanonIR } from './sentinels.js'
import { PURE_F64_OPS, isLit, isNumericIR } from './classify.js'

/** Object coercion uses the same prepared OrdinaryToPrimitive functions as
 * runtime kernels. A program without user methods needs only the inherited
 * conversion: Object.prototype's tag, but under the string hint RegExp.prototype's
 * source and flags for an object of a regex literal's layout, which a program
 * that makes regexes tests for at run time (a regex held in an array or a field
 * reads as an OBJECT). Under the number hint both convert to NaN. */
const inheritedObjectTag = () => { ctx.module.include('string'); return asI64(ctx.core.emit['str']('[object Object]')) }
function inheritedObjectString(value, hint) {
  if (hint !== 'string' || !ctx.module.demanded.has('regex'))
    return typed(['block', ['result', 'i64'], ['drop', asF64(value)], inheritedObjectTag()], 'i64')
  ctx.module.include('regex')
  inc('__is_regexp', '__regex_string')
  const t = tempI64('ots'), get = () => ['local.get', `$${t}`]
  return typed(['block', ['result', 'i64'], ['local.set', `$${t}`, asI64(value)],
    ['if', ['result', 'i64'], ['call', '$__is_regexp', get()],
      ['then', ['call', '$__regex_string', get()]],
      ['else', inheritedObjectTag()]]], 'i64')
}

/** The prepared OrdinaryToPrimitive functions (compile/emit/to-primitive.js), by hint:
 *  runtime roots only in a program that defines toString or valueOf. */
export { TO_PRIMITIVE } from '../evaluation-effects.js'

export function objectToPrimitive(v, hint) {
  const name = hint === 'string' ? TO_PRIMITIVE.string : TO_PRIMITIVE.number
  if (!ctx.funcs.runtimeRoots.has(name)) return inheritedObjectString(v, hint)
  const recv = temp('tpr')
  return typed(['block', ['result', 'i64'], ['local.set', `$${recv}`, asF64(v)],
    asI64(ctx.bridge.emit(callNode(name, recv)))], 'i64')
}

/** Structural clone of an already-emitted IR node. Two DIFFERENT positions in the
 *  final tree must never share one node object: a later pass (CSE, peephole, local
 *  renumbering) that walks the tree and mutates/tags a node in place only sees ONE
 *  of the two logical occurrences and silently mutates both — the exact "IR-aliasing"
 *  hazard multiple emit sites must avoid when a value is READ into more than one
 *  branch of an if/else or more than one argument position. If both occurrences
 *  can execute, the caller must prove duplication safe; mutually exclusive
 *  branches or a replacement clone may contain effects. Does not preserve `.type`/
 *  `.ptrKind` (a plain array map): every consumer of a cloned node already re-derives
 *  those from context (`node?.type ? node : typed(node, 'f64')`). Schema liveness
 *  is different: the linker needs the producer's tag after emission, so each
 *  cloned occurrence retains it even when its original becomes unreachable. */
export const cloneIR = (n) => {
  if (!Array.isArray(n)) return n
  const copy = n.map(cloneIR)
  if (n.schemaSid != null) copy.schemaSid = n.schemaSid
  return copy
}

/** ToNumber for a runtime value that may carry a nullish sentinel: null→+0, undefined→NaN,
 *  anything else → itself. `valIR` must be side-effect-free (a local read) — it is duplicated,
 *  so each occurrence gets a fresh clone. Used for bindings flagged in ctx.func.maybeNullish;
 *  a real number isn't either sentinel, so it falls through the `else` unchanged (`there`: what
 *  a value that is no nullish converts to, itself unless said). */
export const coerceNullishToNum = (valIR, there = cloneIR(valIR)) => typed(
  ['if', ['result', 'f64'],
    ['i64.eq', ['i64.reinterpret_f64', cloneIR(valIR)], ['i64.const', NULL_NAN]],
    ['then', ['f64.const', 0]],
    ['else', ['if', ['result', 'f64'],
      ['i64.eq', ['i64.reinterpret_f64', cloneIR(valIR)], ['i64.const', UNDEF_NAN]],
      ['then', ['f64.const', 'nan']],
      ['else', there]]]],
  'f64')

// Runtime helpers whose result is a number whatever they read.
const NUMERIC_HELPERS = new Set(['$__time_ms', '$__len', '$__str_len', '$__length', '$__to_num', '$__ptr_type', '$__ptr_offset', '$__to_int32', '$__rem'])

/** Whether the value `v` yields may be the undefined a read answers for a miss:
 *  a constant arm (an index past the end of an array), or a runtime reader's
 *  result (an element of open kind, an empty array's `pop`, a missing key).
 *  A local the expression itself sets answers by what it was set to. The kind
 *  of such a read names its elements, so a numeric consumer would otherwise
 *  take the undefined box as a number and carry its payload to the result. */
export const mayYieldUndef = (v, scope = v) => {
  if (!Array.isArray(v)) return false
  const op = v[0]
  if (op === 'f64.const') return v[1] === `nan:${UNDEF_NAN}`
  if (op === 'block' || op === 'then' || op === 'else') return v.length > 1 && mayYieldUndef(v[v.length - 1], scope)
  if (op === 'if') return v.some(c => Array.isArray(c) && (c[0] === 'then' || c[0] === 'else') && mayYieldUndef(c, scope))
  if (op === 'select') return mayYieldUndef(v[1], scope) || mayYieldUndef(v[2], scope)
  if (op === 'local.tee') return mayYieldUndef(v[2], scope)
  if (op === 'f64.reinterpret_i64') return mayYieldUndef(v[1], scope)
  if (op === 'call') return typeof v[1] === 'string' && v[1].startsWith('$__') && !NUMERIC_HELPERS.has(v[1])
  if (op === 'local.get' && scope !== v) {
    const name = v[1]
    const sets = (n) => Array.isArray(n) && ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === name && mayYieldUndef(n[2], n[2]) || n.some(sets))
    return sets(scope)
  }
  return false
}

/** Whether the value `v` of the expression `node` shows the undefined of a
 *  miss (`mayYieldUndef`), read against the expression that made it: a sum's
 *  helper calls return its result, never a miss. */
export const mayYieldUndefOf = (node, v) => mayMissValue(node, v, false)
// Operators whose result is their own: a sum or a concatenation, a product, a
// comparison, a `typeof`. Their operands convert where they are read.
const OWN_RESULT_OPS = new Set([...NUMBER_OPS, ...COMPOUND_NUMERIC_OPS, ...COMPARE_OPS, '+', '+=', 'u-', 'u+', '!', 'typeof', 'in', 'instanceof', '`', 'str'])
const armTail = (v, tag) => { const a = v.find(c => Array.isArray(c) && c[0] === tag); return a && a.length > 1 ? a[a.length - 1] : null }
/** Whether the summary lets the expression `node` be missing, and its value
 *  `v` is no shape that is a number by construction (arithmetic, a conversion,
 *  the load of an element or a field slot that never holds a stored nullish,
 *  made without a bounds test): a `find` that matched nothing, a key a Map does
 *  not hold. A slot holds what was stored there: a field the kind holds absent
 *  only for a shape without it reads its slot as a number where it is read
 *  that way, and a slot or a captured binding's cell that a missing value was
 *  stored into holds the box. A conditional answers by its arms, each
 *  with its own value, where the value keeps the arms apart: the kind of the
 *  whole joins what any arm may be on any path, while the emitter knows how it
 *  loaded each (`a[i] > m ? a[i] : m` over an index in range is two numbers).
 *  A binding that is an arm answers by what it holds: one that normalizes on
 *  write, or that a guard or its definition holds present, is a number. */
export const mayMissValue = (node, v, byKind = true) => {
  // A canonicalized Number (sentinels.js canonicalNumberIR) holds no box.
  if (!Array.isArray(v) || v.numberCanonical) return false
  if (Array.isArray(node) && OWN_RESULT_OPS.has(node[0])) return false
  if (Array.isArray(node) && node[0] === '?:' && node.length === 4) {
    if (v[0] === 'select' && v.length === 4) return mayMissValue(node[2], v[1], byKind) || mayMissValue(node[3], v[2], byKind)
    const hit = v[0] === 'if' ? armTail(v, 'then') : null, miss = hit && armTail(v, 'else')
    if (miss) return mayMissValue(node[2], hit, byKind) || mayMissValue(node[3], miss, byKind)
  }
  if (typeof node === 'string' && (v[0] === 'local.get' || v[0] === 'local.tee' || v[0] === 'global.get') && v[1] === `$${node}`) {
    if (v[0] === 'local.tee') return mayMissValue(node, v[2], byKind)
    if (numericStorage(node) || ctx.func.refinements?.get(node)?.notNullish) return false
    if (ctx.func.maybeNullish?.has(node) || mayBeUndefined(node)) return true
  }
  return mayYieldUndef(v) || byKind && !(v[0] === 'f64.load' && (storedElement(node) || storedSlot(node)) || isNumericIR(v)) &&
    ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(node) === true
}
// A field read (`o.x`, `o['x']`) whose slot no store left a nullish in, in every
// shape of the receiver that holds the field (summary slotMayBeNullish); null for any other.
const storedSlot = (n) => {
  if (!Array.isArray(n) || n.length !== 3 || (n[0] !== '.' && n[0] !== '[]')) return null
  const prop = n[0] === '.' ? n[2] : Array.isArray(n[2]) && (n[2][0] == null || n[2][0] === 'str') ? n[2][1] : null
  return typeof prop === 'string' && ctx.summary?.at(ctx.func.current)?.slotMayBeNullish?.(n[1], prop) === false ? n : null
}

/** `v` with the undefined box taken to NaN: one compare and a select. */
// A cell read as stored, alone or as a bounds-checked read's hit arm.
const asStored = (v) => {
  if (v.holeRead) return v.holeRead
  const hit = v[0] === 'if' && v.length === 5 && v[3]?.[0] === 'then' && v[3].length === 2 && v[4]?.[0] === 'else' ? v[3][1] : null
  return hit?.holeRead ? typed([...v.slice(0, 3), ['then', hit.holeRead], v[4]], 'f64') : v
}

// An element whose cell holds a Number or a hole, never the undefined box: a
// typed array's, or a plain array's into which no value that may be missing is
// stored (summary cellStoresAbsent; a hole is a NaN, not the box). The element
// read itself, or the one an assignment's value is (a load of a field or of a
// boxed binding may hold the box); null for any other.
export const storedElement = (n) => {
  if (!Array.isArray(n)) return null
  if (n[0] === '=') return storedElement(n[2])
  if (n[0] !== '[]') return null
  if (valTypeOf(n[1]) === VAL.TYPED) return n
  const c = ctx.summary?.at(ctx.func.current)?.arrayCellOf(n[1])
  return c == null || ctx.summary.cellStoresAbsent?.(c) !== false ? null : n
}
// Such an element read as it lies in memory (the cell as stored, `holeRead`, or
// the load), alone or as a bounds-checked read's hit arm whose miss is the
// undefined box, that box taken to NaN: no test at all. Null for any other value.
const storedCell = (v) => v.holeRead ?? (v[0] === 'f64.load' || v[0] === 'local.tee' && v[2]?.[0] === 'f64.load' ? v : null)
const cellAsNumber = (node, v) => {
  if (!storedElement(node)) return null
  const cell = storedCell(v)
  if (cell) return asF64(cell)
  const hit = v[0] === 'if' && v.length === 5 && v[3]?.[0] === 'then' && v[3].length === 2 && v[4]?.[0] === 'else' && v[4].length === 2 ? storedCell(v[3][1]) : null
  if (!hit || !(v[4][1]?.[0] === 'f64.const' && v[4][1][1] === `nan:${UNDEF_NAN}`)) return null
  return typed([...v.slice(0, 3), ['then', hit], ['else', ['f64.const', 'nan']]], 'f64')
}

// ToNumber of a Number that may be undefined: undefined converts to NaN. An
// array cell read as stored (ir/arrays.js arrayValue `holeRead`) skips the test
// that maps its hole to undefined, the hole being a NaN as well: one test maps
// every NaN to the canonical one, keeping the value where it equals itself (a
// conversion out of the boxed space, not the Number canonicalization
// optimize/nan-canon.js drops before arithmetic).
export const missToNaN = (v) => {
  const t = temp('miss'), get = ['local.get', `$${t}`]
  const stored = asStored(v)
  if (stored === v) return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(v)],
    ['select', ['f64.const', 'nan'], get, ['i64.eq', ['i64.reinterpret_f64', get], ['i64.const', UNDEF_NAN]]]], 'f64')
  const out = typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(stored)],
    ['select', get, ['f64.const', 'nan'], ['f64.eq', get, get]]], 'f64')
  out.numberCanonical = true
  return out
}

/** ToNumber for a runtime value that is a Number or an atom (a closure's
 *  result in a program without `__to_num`): true→1, false/null→0, any other
 *  NaN-box→NaN, a real number itself. `valIR` is duplicated (a local read). */
export const coerceAtomsToNum = (valIR) => {
  const bits = () => ['i64.reinterpret_f64', cloneIR(valIR)]
  return typed(['if', ['result', 'f64'],
    ['f64.eq', cloneIR(valIR), cloneIR(valIR)],
    ['then', cloneIR(valIR)],
    ['else', ['select',
      ['f64.const', 1],
      ['select', ['f64.const', 0], ['f64.const', 'nan'],
        ['i32.or', ['i64.eq', bits(), ['i64.const', FALSE_NAN]], ['i64.eq', bits(), ['i64.const', NULL_NAN]]]],
      ['i64.eq', bits(), ['i64.const', TRUE_NAN]]]]], 'f64')
}

/** String payloads need only the possible sentinel spellings. The caller
 * captures the value once before these tests. */
const coerceNullishToStr = (valIR, nullable = false) => {
  inc('__static_str')
  const present = nullable ? ['if', ['result', 'i64'],
    ['i64.eq', cloneIR(valIR), ['i64.const', NULL_NAN]],
    ['then', ssoStrI64('null')], ['else', cloneIR(valIR)]] : cloneIR(valIR)
  return typed(
    ['if', ['result', 'i64'],
      ['i64.eq', cloneIR(valIR), ['i64.const', UNDEF_NAN]],
      ['then', typed(['i64.reinterpret_f64', ['call', '$__static_str', ['i32.const', 6]]], 'i64')],
      ['else', present]],
    'i64')
}

// ToNumber of a Date or an object that is there: a Date no conversion of the program's
// answers for is its time. An OBJECT operand coerces through the `OrdinaryToPrimitive`
// method chain [valueOf, toString] (number hint): `valueOf` is tried first, and when it
// yields a non-primitive `toString` is tried; if both yield non-primitives a TypeError
// is thrown. The chosen primitive still flows through `__to_num` so a string return
// ("−7") is parsed. An abrupt completion (throwing method) propagates through the
// closure call.
const heapToNum = (vt, v) => {
  if (vt === VAL.DATE && !ctx.funcs.runtimeRoots.has(TO_PRIMITIVE.number))
    return typed(['f64.load', v.ptrKind === VAL.DATE ? v : ['i32.wrap_i64', ['i64.reinterpret_f64', asF64(v)]]], 'f64')
  // A user conversion can return any primitive, including BigInt or an
  // undefined/boolean atom. Module presence is not a numeric proof.
  ctx.module.include('number')
  inc('__to_num')
  return typed(['call', '$__to_num', objectToPrimitive(v, 'number')], 'f64')
}

/** Coerce an emitted IR value to a plain f64 Number per JS `ToNumber`.
 *  Skips coercion when static type proves the value is already numeric
 *  (i32 node, compile-time literal, known VAL.NUMBER). BigInt is rejected.
 *  When the full
 *  string-parsing `__to_num` isn't loaded (no string module → no strings can
 *  exist) nullish *literals* still fold statically (null→+0, undefined→NaN);
 *  non-literal values pass through uncoerced — except bindings flagged
 *  maybeNullish, which get a runtime nullish coerce (null-flow correctness).
 *  `word`: the Number only feeds a 32-bit word conversion (ToInt32, ToUint32),
 *  which takes every NaN to 0 as it takes undefined and null to 0: a Number
 *  that may be missing or nullish converts as it lies (a hole, a miss's or a
 *  stored box being a NaN), with no test mapping it to the canonical NaN. */
// `x || c`, `x ?? c` of a literal `c` that is no nullish: a value whatever `x` is.
const fallsBackPresent = (n) => Array.isArray(n) && (n[0] === '||' || n[0] === '??') && n.length === 3 &&
  (Array.isArray(n[2]) && (n[2][0] == null && n[2].length === 2 && n[2][1] != null || n[2][0] === 'str') || fallsBackPresent(n[2]))

export function toNumF64(node, v, word = false) {
  // Source literals stay constant even when emit interns their sentinel in
  // a global. Recognize them before asking whether a runtime helper is loaded.
  if (Array.isArray(node) && node[0] == null && node.length === 2 && node[1] == null)
    return typed(['f64.const', node[1] === null ? 0 : 'nan'], 'f64')
  if (numericStorage(node)) return asF64(v)
  // Only a read of the current local may use its numeric shadow. A captured
  // value can outlive a later write to that local and must convert itself.
  const shadow = typeof node === 'string' && v[0] === 'local.get' && v[1] === `$${node}`
    ? ctx.func.numShadow?.get(node) : null
  if (shadow) { const r = typed(['local.get', `$${shadow}`], 'f64'); r.valKind = VAL.NUMBER; return r }
  // An i32 node carrying `.ptrKind` is an *unboxed pointer* (object/array local),
  // not a number — skipping coercion would reinterpret pointer bits as an f64.
  // Only a plain i32 (loop counter, `x|0`) is genuinely already-numeric.
  if ((v.type === 'i32' && v.ptrKind == null) || isLit(v)) return asF64(v)
  // A DIRECT sentinel const (a statically-proven-OOB read folds straight to
  // UNDEF, no if-form) coerces per ToNumber before the vt fast-outs below —
  // valTypeOf claims NUMBER from the receiver's element type, blind to the
  // OOB path, and the raw payload would ride f64 arithmetic out as `undefined`.
  if (Array.isArray(v) && v[0] === 'f64.const' && typeof v[1] === 'string') {
    if (v[1] === `nan:${UNDEF_NAN}`) return typed(['f64.const', 'nan'], 'f64')
    if (v[1] === `nan:${NULL_NAN}`) return typed(['f64.const', 0], 'f64')
  }
  // Checked typed-array read (`.typed:[]` tags checkedNumRead): number|undefined
  // with the undefined confined to a CONSTANT miss arm. ToNumber of that arm
  // folds statically (undefined → canonical NaN) — the hit arm is already a
  // plain-number load. Without the fold the UNDEF sentinel enters f64 arithmetic
  // as a "number" (valTypeOf claims NUMBER from the ELEMENT type, blind to the
  // OOB path — checked BEFORE the vt fast-outs below for exactly that reason),
  // and hardware NaN propagation carries its PAYLOAD to the escape, where the
  // boundary decodes it back as `undefined` (JS: NaN).
  if (v.checkedNumRead && Array.isArray(v)) {
    const foldArm = (n) => Array.isArray(n) && n[0] === 'f64.const' && n[1] === `nan:${UNDEF_NAN}`
      ? ['f64.const', 'nan'] : n
    // (the hit normalized beside undefined is exactly a Number here, its NaN of any
    // bits: the step is taken back, sentinels.js canonicalNumberIR)
    const hitArm = (n) => numberOfCanonIR(n) ?? n
    // (a word conversion takes the miss's undefined to 0 as it would NaN: the read
    // stays checked, its hit arm converted alone, ir/numeric.js i32CheckedRead)
    if (word) return v
    if (v[0] === 'if')   // (if (result f64) cond (then load) (else UNDEF))
      return typed(v.map(c => Array.isArray(c) && c[0] === 'else' && c.length === 2 ? ['else', foldArm(c[1])]
        : Array.isArray(c) && c[0] === 'then' && c.length === 2 ? ['then', hitArm(c[1])] : c), 'f64')
    if (v[0] === 'block') {   // (block (result f64) …sets (select load UNDEF in))
      const tail = v[v.length - 1]
      if (tail?.checkedNumRead)
        return typed([...v.slice(0, -1), toNumF64(node, tail)], 'f64')
      if (Array.isArray(tail) && tail[0] === 'select')
        return typed([...v.slice(0, -1), ['select', hitArm(tail[1]), foldArm(tail[2]), tail[3]]], 'f64')
    }
  }
  // Number|absent needs only undefined→NaN, including values carried through
  // aliases and callback parameters. The settled kind excludes null, booleans,
  // strings and objects, whose numeric conversion has other behavior.
  // (a fused update's old value is its read's, compile/slot-update.js)
  const read = typeof node === 'string' ? ctx.func.slotReads?.get(node) ?? node : node
  const readKind = ctx.summary?.at(ctx.func.current).kindOfExpr(read) ?? K.NONE
  if ((readKind & TAGS) === (bitOf(K.NUMBER) | bitOf(K.ABSENT)) ||
      Array.isArray(node) && node[0] === '[]' && typeof node[1] === 'string' && repOf(node[1])?.arrayHoles) {
    if (v.presentNumRead || !mayMissValue(node, v)) return asF64(v)
    if (word && (readKind & TAGS) === (bitOf(K.NUMBER) | bitOf(K.ABSENT))) return asF64(asStored(v))
    // An element whose cell holds a Number or a hole (storedElement) with no
    // proof of no payload (kind/payload.js: a holey array's, a float typed
    // array's) is normalized where it leaves for a generic slot, and so is
    // every sum of it: here it is the Number it lies as in memory, the hole a
    // NaN, and a bounds-checked read's miss, the undefined box, the canonical
    // NaN in place. The box itself must not reach arithmetic: its exact bits
    // would read as undefined where a Number crosses to the host as it is
    // (interop.js numberRet).
    if (!payloadFree(node)) { const cell = cellAsNumber(node, v); if (cell) return cell }
    return missToNaN(v)
  }
  const vt = valTypeOf(node)
  if (vt === VAL.BIGINT || vt == null && isPlanRawBigint(node)) {
    if (!v.bigintRaw && (censusMaybeUndefined(node) || ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(node) === true)) {
      ctx.module.include('number')
      inc('__to_num')
      return typed(['call', '$__to_num', asI64(materializeDeferredBigint(v))], 'f64')
    }
    ctx.runtime.throws = true
    const code = errorCodeLiteral(ERR.BIGINT_TO_NUMBER)
    return typed(['block', ['result', 'f64'], ['drop', asF64(v)],
      ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', code]]],
      ['throw', '$__jz_err', ['f64.const', code]]], 'f64')
  }
  if (vt === VAL.BOOL) {
    if (!mayMissValue(node, v)) return typed(['f64.convert_i32_s', truthyIR(v)], 'f64')
    const t = temp('atom')
    return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(v)],
      coerceAtomsToNum(typed(['local.get', `$${t}`], 'f64'))], 'f64')
  }
  // Slice 7 widening (.work/archive/todo.md §deletion-sweep §14/§15's own
  // honest-boundary gap): `vt` stays permanently null for a decl/param/capture-
  // hopped census-NUMBER claim (§14 point 3 — `val` never carries a census
  // claim, by construction) even though `presentVal` (Slice 6, kind.js
  // `censusMaybeUndefinedKind`) already proves the exact same "every value
  // ever WRITTEN was NUMBER" fact the branch below already trusts once
  // `valTypeOf` itself happens to prove it (currently only the param case,
  // where `val` IS `vt`'s own source — see that function's own doc comment).
  // Consult it directly instead of waiting on `vt`, strictly for NUMBER.
  const censusNum = vt == null && censusMaybeUndefinedKind(node) === VAL.NUMBER
  if (vt === VAL.NUMBER || censusNum) {
    // maybeUndefined join (.work/archive/todo.md §deletion-sweep §1a): a dict-census
    // NUMBER claim is a "every value ever WRITTEN" fact, not a "this key
    // exists" proof — an absent key reads real `undefined` at runtime. Gated
    // on VAL.NUMBER only. censusMaybeUndefined short-circuits on
    // node[0] before touching ctx.func.localReps, so every proven-NUMBER
    // site that isn't a dict-mode `[]`/`.` read (loop counters, schema slots,
    // the overwhelming hot-path case) pays zero new cost — same node object,
    // same asF64(v) call, no new branch taken.
    if ((vt === VAL.NUMBER || censusNum) &&
        (typeof node === 'string' && (ctx.func.maybeNullish?.has(node) || mayBeUndefined(node) || mayMissValue(node, v)) || censusMaybeUndefined(node))) {
      if (word) return asF64(v)
      // A computed read can invoke a key's conversion hook; even a pure
      // Map/dictionary probe is costly to repeat. Evaluate every expression
      // once, then duplicate only its local read in the sentinel branches.
      if (typeof node !== 'string') {
        const t = temp('cnn')
        return typed(['block', ['result', 'f64'],
          ['local.set', `$${t}`, asF64(v)],
          coerceNullishToNum(typed(['local.get', `$${t}`], 'f64'))], 'f64')
      }
      // An array miss adds undefined, not null. The settled parameter kind
      // keeps that distinction across calls even without a local flow guard.
      const flow = ctx.func.localValTypesOverlay?.get(node) ?? ctx.summary?.at(ctx.func.current)?.kindOfExpr(node)
      if (typeof flow === 'number' && tagOf(flow) === K.NUMBER && !hasTag(flow, K.NULLISH))
        return typed(['select', ['f64.const', 'nan'], asF64(v),
          ['i64.eq', ['i64.reinterpret_f64', asF64(v)], ['i64.const', UNDEF_NAN]]], 'f64')
      return coerceNullishToNum(asF64(v))
    }
    // The kind names what a read finds; a read that finds nothing answers undefined.
    // (an element read as it lies in memory takes its miss to NaN in place, as above;
    // `x || 0`, `x ?? 1` answer their literal where `x` is missing)
    if (typeof node !== 'string' && !fallsBackPresent(node) && (mayYieldUndef(v) || mayMissValue(node, v)))
      return word ? asF64(asStored(v)) : cellAsNumber(node, v) || missToNaN(v)
    return asF64(v)
  }
  if (vt === VAL.DATE || vt === VAL.OBJECT) {
    if (v.ptrKind != null || !mayMissValue(node, v)) return heapToNum(vt, v)
    // One that may be missing converts where it is there: null is 0, undefined NaN.
    const t = temp('obj'), get = () => typed(['local.get', `$${t}`], 'f64')
    return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(v)], coerceNullishToNum(get(), heapToNum(vt, get()))], 'f64')
  }
  // Integer-valued definitions may include booleans. Identity-observed locals
  // retain their atoms and still need ToNumber at a numeric use.
  if (typeof node === 'string' && intCertainOf(node) && !numericDenied(node)) return asF64(v)
  // intCertain schema slot reads `o.x`: every observed write is integer-shaped,
  // so the loaded f64 is a plain number — same justification as the local case.
  if (Array.isArray(node) && node[0] === '.' && typeof node[1] === 'string' && typeof node[2] === 'string') {
    if (ctx.schema.slotIntCertainAt?.(node[1], node[2]) === true) return asF64(v)
  }
  // Guarded schema-slot read whose ONE schema censuses the slot NUMBER
  // (emitSchemaSlotGuarded's stamp): SINK the coercion into the arms — the
  // guard-HIT raw load is already a plain number; only the dyn-miss arm pays
  // __to_num. The shapes-dispatch pattern (`measure(o)` over 8 schemas) drops
  // a per-field ToNumber call from every hot read this way.
  if (v.guardedNumSlot && Array.isArray(v) && v[0] === 'if') {
    const out = v.map((c, i) => {
      if (Array.isArray(c) && c[0] === 'else' && c.length === 2) {
        if (!ctx.core.stdlib['__to_num']) return c
        inc('__to_num')
        return ['else', typed(['call', '$__to_num', asI64(typed(c[1], 'f64'))], 'f64')]
      }
      return c
    })
    return typed(out, 'f64')
  }
  // IR-level shapes that produce real f64 numbers (never NaN-boxed pointers):
  // i32→f64 conversions, stdlib clock helper, length/ptr helpers.
  // Skip the __to_num call wrapper for these — they always return plain f64.
  if (Array.isArray(v)) {
    if (v[0] === 'f64.convert_i32_s' || v[0] === 'f64.convert_i32_u') return v
    if (v[0] === 'call' && v[1] === '$__time_ms') return v
    // __len/__str_len return numeric lengths. Raw __length.value is ordinary
    // property Get and may return any JS value; select the sibling numeric
    // helper so only its ordinary-property arm pays ToNumber.
    if (v[0] === 'call' && (v[1] === '$__len' || v[1] === '$__str_len')) return v
    if (v[0] === 'call' && v[1] === '$__length.value') {
      inc('__length')
      return typed(['call', '$__length', v[2]], 'f64')
    }
    // The inline array-length arm over the ordinary helper (module/core.js
    // emitLengthAccess): the same arms over the numeric helper.
    if (typeof v.numericLength === 'function') {
      inc('__length')
      return v.numericLength()
    }
    // __ptr_type returns i32 tag, __ptr_offset returns i32 offset — both numeric.
    if (v[0] === 'call' && (v[1] === '$__ptr_type' || v[1] === '$__ptr_offset')) return v
  }
  // f64 arithmetic ops and math intrinsics never produce NaN-boxed pointers — the
  // result is always a plain f64 number. Skip __to_num for these, eliminating the
  // call overhead that dominates tight numeric kernels (floatbeats, matrix loops).
  // A `block`/`if` qualifies only when its value-producing tail is provably numeric
  // (`isNumericIR`): `cond ? n*2 : n*3` skips, but `o.a?.b` (block yielding a
  // property value / undef sentinel) does NOT — else `o.a?.b > 6` would compare the
  // boxed string's NaN bits (NaN > 6 → false). User function calls are excluded too
  // (may return dynamic-property strings); only $math.* is provably numeric.
  if (v.type === 'f64' && Array.isArray(v) && (
    PURE_F64_OPS.has(v[0]) ||
    (v[0] === 'call' && typeof v[1] === 'string' && v[1].startsWith('$math.')) ||
    ((v[0] === 'block' || v[0] === 'if') && isNumericIR(v))
  )) return v
  // A possible nonnumeric value still converts when no earlier proof applied.
  // The summary decides between full ToNumber and a fold of nullish/boolean
  // atoms; a demand for numeric use alone says nothing about stored values.
  const atoms = !ctx.core.stdlib['__to_num'] && ctx.summary != null &&
    (typeof node === 'string' ? boolTagged(node) : mixedBoolKind(ctx.summary.at(ctx.func.current).kindOfExpr(node)))
  if (!ctx.core.stdlib['__to_num'] && ctx.summary) {
    const k = ctx.summary.at(ctx.func.current).kindOfExpr(node)
    const nonNumeric = k & ~(bitOf(K.NUMBER) | bitOf(K.BOOL) | NULL_BITS) & TAGS
    // Numeric use does not prove numeric storage: a Number/object union
    // still invokes valueOf, even if every read asks for a number.
    if (nonNumeric !== 0) ctx.module.include('number')
    else if (atoms || numericDenied(node) && (k & (bitOf(K.BOOL) | NULL_BITS)) !== 0) {
      const t = temp('atom')
      return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(v)], coerceAtomsToNum(typed(['local.get', `$${t}`], 'f64'))], 'f64')
    }
  }
  if (!ctx.core.stdlib['__to_num']) {
    // No full ToNumber helper loaded — the program provably has no strings.
    // A nullish *literal* still coerces (null→+0, undefined→NaN) — fold it
    // statically so `Math.log10(null)` & friends are correct at zero cost.
    // Non-literal values fall through to `asF64`: an untyped runtime value
    // *could* be a nullish sentinel, but blanket per-use coercion taxes every
    // numeric kernel (fib, math loops) — nullable-param coercion belongs once
    // at the function boundary (null-flow inference), not at each use site.
    const f = asF64(v)
    if (typeof node === 'string' && ctx.func.maybeNullish?.has(node)) return coerceAtomsToNum(f)
    if (Array.isArray(f) && f[0] === 'f64.const' && typeof f[1] === 'string') {
      const lit = f[1]
      if (lit.startsWith('nan:'))                           // NaN-boxed sentinel/pointer
        return typed(['f64.const', lit.slice(4) === NULL_NAN ? 0 : 'nan'], 'f64')
    }
    // An expression the summary lets be missing converts where it is used:
    // null is 0 and undefined NaN, a number itself.
    if (mayYieldUndef(f) || mayMissValue(node, f)) {
      const t = temp('miss')
      return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, f], coerceNullishToNum(typed(['local.get', `$${t}`], 'f64'))], 'f64')
    }
    return f
  }
  // A Number, a Boolean or a missing value and nothing else is told in place, as a sum's operand is (emit/arithmetic.js).
  if ((ctx.transform.optFlags & OPTF.inlineToNum) && (readKind & bitOf(K.BOOL)) !== 0 && (readKind & TAGS & ~(bitOf(K.NUMBER) | bitOf(K.BOOL) | NULL_BITS)) === 0) {
    const t = temp('atom')
    return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(v)], coerceAtomsToNum(typed(['local.get', `$${t}`], 'f64'))], 'f64')
  }
  inc('__to_num')
  // Inline number fast path (the engines' move): every non-NaN f64 IS its own
  // ToNumber — only NaN bit patterns (all NaN-boxed pointers + sentinels, plus
  // genuine NaN) take the call. One self-compare against a call per site; the
  // dictionary-count idiom (`o[k] | 0` on a number-or-undefined slot) drops a
  // per-token call this way. Optimize-gated: the O0 tier keeps the compact call.
  // RepresentationPlan boxes BigInt before any dynamically-kinded ToNumber
  // edge, so every non-NaN raw f64 is a Number. Tagged values take __to_num.
  if ((ctx.transform.optFlags & OPTF.inlineToNum)) {
    const t = temp('tnum')
    const get = () => ['local.get', `$${t}`]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, asF64(v)],
      ['if', ['result', 'f64'],
        ['f64.eq', get(), get()],
        ['then', get()],
        ['else', ['call', '$__to_num', ['i64.reinterpret_f64', get()]]]]], 'f64')
  }
  return typed(['call', '$__to_num', asI64(v)], 'f64')
}

/** Normalize a NUMBER|ABSENT value for a local whose reads all coerce it. */
export function numberStorageValue(v) {
  if (v.type === 'i32' || isNumericIR(v)) return asF64(v)
  const t = temp('num')
  return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(v)],
    ['select', ['f64.const', 'nan'], ['local.get', `$${t}`],
      ['f64.ne', ['local.get', `$${t}`], ['local.get', `$${t}`]]]], 'f64')
}

/** Coerce an emitted IR value to a jz string per JS `ToString`, returning an
 *  i64 string value. The mirror of `toNumF64` for the string hint: an OBJECT
 *  operand coerces through `OrdinaryToPrimitive(string)` — method chain
 *  [toString, valueOf], `toString` first with fallback to `valueOf`, TypeError
 *  if both yield non-primitives. The chosen primitive still flows through
 *  `__to_str` so a numeric return is rendered. A throwing method propagates as
 *  an abrupt completion through the closure call. */
export function toStrI64(node, v) {
  // A number literal's ToString is its digits, taken at compile time (the
  // host's Number::toString: -0 is "0", 1e21 "1e+21").
  const lit = literalNumber(node)
  if (lit != null) { ctx.module.include('string'); return asI64(ctx.core.emit['str'](String(lit))) }
  const vt = valTypeOf(node)
  const summaryKind = ctx.summary?.at(ctx.func.current).kindOfExpr(node) ?? K.NONE
  const summaryNullable = (summaryKind & NULL_BITS) !== 0
  // Container element kinds describe stored values; a checked read may still
  // answer undefined. Preserve that absence before taking scalar shortcuts.
  const missing = censusMaybeUndefined(node) || mayMissValue(node, v)
  const censusStr = vt == null && (censusMaybeUndefinedKind(node) === VAL.STRING ||
    tagOf(summaryKind) === K.STRING)
  if (vt === VAL.STRING || censusStr) {
    if (!missing && !summaryNullable) return asI64(v)
    const t = tempI64('cns')
    return typed(['block', ['result', 'i64'],
      ['local.set', `$${t}`, asI64(v)],
      coerceNullishToStr(typed(['local.get', `$${t}`], 'i64'), summaryNullable)], 'i64')
  }
  if (vt === VAL.BOOL) {
    if (!missing && !summaryNullable)
      return typed(['select', ssoStrI64('true'), ssoStrI64('false'), truthyIR(v)], 'i64')
    inc('__to_str')
    return typed(['call', '$__to_str', asI64(nullableBoolBoxIR(v))], 'i64')
  }
  // A Number that is there is formatted as one: $__to_str reads a box off its bits, and a NaN's
  // payload may spell one (kind/payload.js). A word keeps its own formatter (coerceRest).
  if (vt === VAL.NUMBER && v.type !== 'i32' && !hasAmbiguousBoolMerge(node) && isPresentNumber(ctx, node)) {
    ctx.module.include('string')
    inc('__ftoa')
    return typed(['i64.reinterpret_f64', ['call', '$__ftoa', asF64(v), ['i32.const', 0], ['i32.const', 0]]], 'i64')
  }
  // A statically-proven BigInt may deliberately use the raw i64 carrier.
  // Generic __to_str cannot infer that carrier from its f64 interpretation
  // (7n looks like the finite subnormal 3.5e-323), so format the mathematical
  // payload directly. A nullable census stays on the dynamic path so its
  // undefined arm still renders "undefined".
  if (vt === VAL.BIGINT && !censusMaybeUndefined(node) && !summaryNullable) {
    inc('__radix_str')
    return typed(['i64.reinterpret_f64',
      ['call', '$__radix_str', readI64(node, v), ['i32.const', 10]]], 'i64')
  }
  // A mixed Number/BigInt value uses RepresentationPlan's tagged carrier:
  // keep the tag. $__to_str formats a box's payload (its BIGINT arm, module/
  // string.js) and keeps its normal semantics for every other tag and a raw
  // Number; a checked read's deferred box materializes here.
  if (isPlanTaggedBigint(node) || vt === VAL.BIGINT ||
      censusMaybeUndefinedKind(node) === VAL.BIGINT || typeof v?.bigintBox === 'function') {
    inc('__to_str')
    return typed(['call', '$__to_str', asI64(materializeDeferredBigint(v))], 'i64')
  }
  // Error-schema special case (.work/archive/todo.md §deletion-sweep §Consequence): `${e}`/
  // String(e) on a real Error object must format via spec's Error.prototype.toString
  // (name if message empty / message if name empty / name+': '+message otherwise /
  // 'Error' if both empty — ECMA-262 20.5.3.4), not the generic OBJECT
  // objectToPrimitive below (which knows nothing about Error, and Error exposes no
  // toString/valueOf slot for it to find) nor __to_str's fallback (raw pointer bits
  // reinterpreted as a string — wrong for every OBJECT kind __to_str
  // doesn't special-case, e.g. `${anyDynamicObject}` → "").
  // Gated on ctx.features.error (prepare's whole-program "is an Error class ever
  // constructed" scan, order-independent for the same reason ctx.features.bigint
  // is a prescan, not a during-emit flag — see toNumF64 above): a program that never
  // constructs an Error takes NONE of this, zero added bytes. Narrowed further to
  // vt == null (unknown/dynamic) || vt === VAL.OBJECT: a provably-non-OBJECT operand
  // (NUMBER/ARRAY/MAP/…) can never be our Error schema, so even an Error-using
  // program's non-Error toStrI64 call sites pay nothing extra.
  if (ctx.features.error && (vt == null || vt === VAL.OBJECT)) {
    const used = ctx.features.errorClasses
    const t = temp('everr')
    const get = () => typed(['local.get', `$${t}`], 'f64')
    // Brand model: each Error class carries its OWN sid, so
    // recognizing "this is SOME Error object" (any of the 7) needs one masked-
    // i64 guard per class the program actually constructs, OR'd together —
    // ERR_CLASS_NAMES' fixed order (not Set insertion order) so the emitted
    // chain depends only on WHICH classes exist, never incidental AST-walk
    // order. Same masked-i64-compare shape as module/core.js's
    // emitSchemaSlotGuarded / objectSchemaGuardHex (shared via layout.js) per
    // arm: proves "is an OBJECT" AND "is exactly this class's schema" in one
    // compare each.
    const guard = ERR_CLASS_NAMES.filter(c => used.has(c))
      .map(c => ['i64.eq',
        ['i64.and', asI64(get()), ['i64.const', OBJECT_SCHEMA_HI_MASK]],
        ['i64.const', objectSchemaGuardHex(ctx.schema.errorSid(c))]])
      .reduce((x, y) => ['i32.or', x, y])
    const off = ['i32.wrap_i64', ['i64.and', asI64(get()), ['i64.const', LAYOUT.OFFSET_MASK]]]
    return typed(['block', ['result', 'i64'],
      ['local.set', `$${t}`, asF64(v?.type ? v : typed(v, 'f64'))],
      ['if', ['result', 'i64'],
        guard,
        ['then', errToStringIR(off)],
        ['else', coerceRest(node, get(), vt, objectNullable(node, v, summaryKind))]]], 'i64')
  }
  return coerceRest(node, v, vt, objectNullable(node, v, summaryKind))
}

// An object operand that may be null or undefined: the summary's presence, or,
// where the summary names no kind, the value's shape (a helper's result may be
// a miss). A literal or a construction the summary kinds is present.
const objectNullable = (node, v, kind) => (kind & NULL_BITS) !== 0 || censusMaybeUndefined(node) ||
  kind === K.NONE && mayMissValue(node, v)

/** Everything toStrI64 did before the Error-schema special case existed — split
 *  out so that arm's runtime-guard "else" branch (a non-Error OBJECT, or any
 *  other kind, once the guard has already proven it isn't our Error schema)
 *  falls to EXACTLY this, unchanged. When ctx.features.error is false (no Error
 *  ever constructed) toStrI64 calls this directly with no wrapping at all — the
 *  zero-cost path for every Error-free program. */
function coerceRest(node, v, vt, nullable = false) {
  // An empty closed object literal may use the dictionary carrier because it
  // has no schema slots, but its JS ToString is still the inherited ordinary-
  // object tag, never the dictionary's JSON-like debug rendering.
  if (Array.isArray(node) && node[0] === '{}' && node.length === 1)
    return inheritedObjectString(v)
  // A fresh literal has no own conversion override or observable identity.
  if (Array.isArray(node) && node[0] === '//')
    return asI64(ctx.core.emit['.regex:toString'](node))
  if (vt === VAL.OBJECT || vt === VAL.REGEX) {
    // An object that may be null or undefined prints that value as such:
    // ToPrimitive runs for the object only (7.1.17: null is "null").
    if (nullable) {
      const t = temp('ots'), get = () => typed(['local.get', `$${t}`], 'f64')
      inc('__to_str')
      return typed(['block', ['result', 'i64'], ['local.set', `$${t}`, asF64(v)],
        ['if', ['result', 'i64'], isNullish(get()),
          ['then', ['call', '$__to_str', ['i64.reinterpret_f64', get()]]],
          ['else', ['call', '$__to_str', objectToPrimitive(get(), 'string')]]]], 'i64')
    }
    const prim = objectToPrimitive(v, 'string')
    if (prim) {
      inc('__to_str')
      return typed(['call', '$__to_str', prim], 'i64')
    }
  }
  // Provably-integer operand → render with the i32-only formatter, bypassing __to_str's
  // float machinery (__ftoa/__ftoa_shortest, ~2 KB). A raw i32 value (`n|0`, a bitwise
  // result, a loop counter) carries no NaN-box, so its ToString is just digits + sign.
  // ptrKind != null means it's an unboxed pointer (i32 offset), NOT a number — exclude.
  // (an unsigned word is past the signed formatter from 2^31: the Number path prints it)
  if (v.type === 'i32' && v.ptrKind == null && !v.unsigned) {
    const range = intExprRange(node)
    // A proven decimal digit uses the existing inline-string encoding and
    // needs neither a formatter nor an allocation. Evaluate the value once.
    if (range && range[0] >= 0 && range[1] <= 9)
      return typed(['i64.add', ssoStrI64('0'), ['i64.extend_i32_u', v]], 'i64')
    inc('__i32_to_str')
    return typed(['i64.reinterpret_f64', ['call', '$__i32_to_str', v]], 'i64')
  }
  ctx.module.include('string')
  inc('__to_str')
  // The carrier goes through as it is: $__to_str's own tag dispatch formats a
  // boxed BigInt's payload (a tagged local, an array element, a closure
  // result). Unboxing here would hand it the raw i64 as a subnormal Number.
  // A proven BigInt never reaches this point: toStrI64's own arms above
  // format it. A Number that may be missing enters with its Number normalized.
  return typed(['call', '$__to_str', asI64(vt === VAL.NUMBER ? numberCarrierIR(node, v) : v)], 'i64')
}

/** Spec's Error.prototype.toString (20.5.3.4) for a proven Error-schema object,
 *  given `off` — an i32 IR expr for its payload byte offset (cloned per use: the
 *  emitted tree references it three times, and IR-aliasing corrupts a later
 *  local-lifetime pass — see cloneIR's doc). Loads message (slot 0) / name (slot
 *  1) once each, then: both empty → "Error"; message empty → name; name empty →
 *  message; else → name + ": " + message, via the same $__str_concat_fresh the
 *  ordinary `+` string-concat operator itself calls (not a new primitive). Every
 *  built-in class's `name` is a non-empty static literal (module/core.js's
 *  buildErrorObject) — the nameEmpty arm only fires if a caught Error's `.name`
 *  was reassigned to `''` after construction. */
function errToStringIR(off) {
  inc('__str_length', '__str_concat_fresh')
  const tm = tempI64('emsg'), tn = tempI64('ename')
  const ml = tempI32('emlen'), nl = tempI32('enlen')
  return typed(['block', ['result', 'i64'],
    ['local.set', `$${tm}`, ctx.abi.object.ops.loadBits(cloneIR(off), 0)],
    ['local.set', `$${tn}`, ctx.abi.object.ops.loadBits(cloneIR(off), 1)],
    ['local.set', `$${ml}`, ['call', '$__str_length', ['local.get', `$${tm}`]]],
    ['local.set', `$${nl}`, ['call', '$__str_length', ['local.get', `$${tn}`]]],
    ['if', ['result', 'i64'],
      ['i32.eqz', ['local.get', `$${ml}`]],
      ['then', ['if', ['result', 'i64'],
        ['i32.eqz', ['local.get', `$${nl}`]],
        ['then', ssoStrI64('Error')],
        ['else', ['local.get', `$${tn}`]]]],
      ['else', ['if', ['result', 'i64'],
        ['i32.eqz', ['local.get', `$${nl}`]],
        ['then', ['local.get', `$${tm}`]],
        ['else', ['i64.reinterpret_f64', ['call', '$__str_concat_fresh',
          ['i64.reinterpret_f64', ['call', '$__str_concat_fresh', ['local.get', `$${tn}`], ssoStrI64(': ')]],
          ['local.get', `$${tm}`]]]]]]]], 'i64')
}

/** Pack a ≤6-char ALL-ASCII compile-time-known literal directly into an SSO
 *  NaN-boxed string i64 constant — no heap, no runtime call. This file has a
 *  NO-EMIT contract (see module header): module/string.js's `emit(['str', …])`
 *  path isn't reachable here (module/string.js imports FROM this file — the
 *  reverse import would cycle), so this duplicates the packing arithmetic of
 *  module/string.js's `ssoEncode` (the single runtime source of truth for
 *  user string literals) for the two FIXED literals errToStringIR needs
 *  ("Error", ": ") rather than import it. Both fit MAX_SSO=6 with room to
 *  spare; not a general-purpose literal builder. */
function ssoStrI64(str) {
  let offset = 0, auxChars = 0
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i), bit = i * 7
    if (bit <= 24) offset |= c << bit
    else if (bit < 32) { offset |= (c & 0xF) << 28; auxChars |= c >> 4 }
    else auxChars |= c << (bit - 32)
  }
  const aux = LAYOUT.SSO_BIT | (str.length << 10) | auxChars
  return typed(['i64.const', i64Hex(ptrBits(PTR.STRING, aux, offset >>> 0))], 'i64')
}

/** Convert already-emitted WASM node to i32 boolean. NaN is falsy (like JS).
 *  Peepholes: i32 → as-is; `f64.convert_i32_*(x)` → x (i32 conversion never NaN);
 *  nested `__is_truthy(x)` → x (already 0/1); literal f64 const folds to 0/1. */
