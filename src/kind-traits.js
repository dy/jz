/**
 * Declarative value-kind traits — tables consumed by kind.js valTypeOf.
 * @module kind-traits
 */

import { VAL } from './reps.js'
import { ctx } from './ctx.js'
import { ACCESSOR_GET } from './ast.js'
import { TO_PRIMITIVE_METHODS, typedClassDefines } from './member-uses.js'
import { TYPED_ELEM_CODE } from '../layout.js'
import { typedCtorName } from './typed-provenance.js'
import { summaryTypedCtor, typedStorageCtorFromContext } from './typed-context.js'
import { contractVal } from './summary/contract.js'
import { valOf } from './summary/kind.js'
import { mayHoldHostValue } from './compile/func-exports.js'
export { CMP_OPS, BOOL_OPS } from './summary/kind.js'

export const NUMERIC_BINARY_OPS = ['-', 'u-', '*', '/', '%', '&', '|', '^', '<<', '>>']
export const NUMERIC_UNARY_OPS = new Set(['**', '++', '--', '~', '>>>', 'u+'])
export const COMPOUND_NUMERIC_OPS = new Set([
  '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
])

// Heap kinds whose ToPrimitive (default hint) is a string: an operand of one makes `+` a
// concatenation. A kind that may carry a user's conversion method (mayConvert) joins them
// where none may run (compile/emit/arithmetic.js stringishOperand).
export const STRINGISH_KINDS = new Set([VAL.ARRAY, VAL.TYPED, VAL.MAP, VAL.SET, VAL.HASH, VAL.DATE, VAL.CLOSURE, VAL.BUFFER, VAL.REGEX])
const CONVERTING_KINDS = new Set([VAL.OBJECT, VAL.HASH, VAL.DATE])
/** Whether a value of kind `vt` may carry a user's conversion method: an object, and a typed array where a class over
 *  one converts itself. */
export const mayConvert = (vt) => CONVERTING_KINDS.has(vt) || vt === VAL.TYPED && typedClassDefines(TO_PRIMITIVE_METHODS)

const STRING_METHODS = new Set([
  'toUpperCase', 'toLowerCase', 'toLocaleLowerCase', 'trim', 'trimStart', 'trimEnd',
  'repeat', 'padStart', 'padEnd', 'replace', 'replaceAll', 'charAt', 'substring',
])

const NUMBER_METHODS = new Set([
  'charCodeAt', 'codePointAt',
  'getInt8', 'getUint8', 'getInt16', 'getUint16', 'getInt32', 'getUint32',
  'getFloat16', 'getFloat32', 'getFloat64',
])
const BIGINT_METHODS = new Set(['getBigInt64', 'getBigUint64'])

// Methods whose result is a boolean. Classifying them VAL.BOOL lets the export
// boundary materialize the 0/1 carrier as a real boolean (host sees true/false,
// not 1/0) and lets typeof/String/JSON observe it faithfully — internal branch/
// arithmetic positions still ride the cheap 0/1 carrier. (`has`/`delete` are
// guarded on a proven Map/Set receiver below, like `add`/`set`.)
const BOOL_METHODS = new Set([
  'includes', 'some', 'every', 'startsWith', 'endsWith', 'test', 'hasOwnProperty',
])

const CALLEE_VAL = {
  '__object_rest': VAL.HASH,
  'new.Set': VAL.SET,
  'new.Map': VAL.MAP,
  'new.Date': VAL.DATE,
  'new.ArrayBuffer': VAL.BUFFER,
  'new.Array': VAL.ARRAY,
  'String.fromCharCode': VAL.STRING,
  String: VAL.STRING,
  Boolean: VAL.BOOL,
  BigInt: VAL.BIGINT,
  'BigInt.asIntN': VAL.BIGINT,
  'BigInt.asUintN': VAL.BIGINT,
  // Number(x) is ToNumber (ES 21.1.1.1) — its result is ALWAYS a Number, for
  // every input kind including BigInt (Number(5n) is 5, not a throw — only
  // implicit/arithmetic BigInt↔Number mixing throws, an explicit cast doesn't).
  // Without this, calleeValType returned null for the bare `Number` callee
  // (unlike String/Boolean just above), so a `Number(x)` return tail was an
  // UNPROVEN result kind: narrowValResults never settled func.valResult, and
  // synthesizeBoundaryWrappers' resultDynamic fallback (compile/index.js) then
  // forced the whole export result onto the i64/BigInt boundary lane for a
  // value that's provably plain f64 — real, uncontested cost for every ordinary
  // caller, not just a missed optimization.
  Number: VAL.NUMBER,
  // Same ToNumber-shaped, always-Number gap: Number.parseInt/parseFloat (and
  // their bare global aliases) and Date.UTC/Date.parse (timestamp or NaN,
  // never a reference) were unmodeled for the identical reason — the callee
  // just wasn't in this table. Math.* siblings already covered generically
  // below (`callee.startsWith('math.')`).
  'Number.parseInt': VAL.NUMBER,
  'Number.parseFloat': VAL.NUMBER,
  parseInt: VAL.NUMBER,
  parseFloat: VAL.NUMBER,
  'Date.UTC': VAL.NUMBER,
  'Date.parse': VAL.NUMBER,
  'performance.now': VAL.NUMBER,
  'Date.now': VAL.NUMBER,
  // module/fs.js: the bytes a descriptor call moved, and a file's text.
  'fs.readSync': VAL.NUMBER,
  'fs.writeSync': VAL.NUMBER,
  'fs.read': VAL.STRING,
  // ES2024 groupBy: a dictionary (HASH) keyed by ToPropertyKey strings, and a
  // real Map keyed by SameValueZero — result reads dispatch to the right table.
  'Object.groupBy': VAL.HASH,
  'Map.groupBy': VAL.MAP,
  'RegExp.escape': VAL.STRING,
  // the text codecs (module/string/base64.js, module/string.js), a code point's string and a UUID
  atob: VAL.STRING, btoa: VAL.STRING,
  encodeURI: VAL.STRING, decodeURI: VAL.STRING, encodeURIComponent: VAL.STRING, decodeURIComponent: VAL.STRING,
  'String.fromCodePoint': VAL.STRING,
  'crypto.randomUUID': VAL.STRING,
  // the class of a value, `[object X]` (module/object.js; a held `Object.prototype.toString` calls it)
  __object_toString: VAL.STRING,
  // Predicate builtins return booleans (raw 0/1 carrier) — same classification
  // BOOL_METHODS gives includes/some/every: without it `isFinite(x) === false`
  // falls to the unknown-identity path and bit-compares 0.0 against the FALSE
  // atom (always false). typeof/String/JSON/host boundary observe it faithfully.
  isNaN: VAL.BOOL,
  isFinite: VAL.BOOL,
  'Array.isArray': VAL.BOOL,
  'Number.isNaN': VAL.BOOL,
  'Number.isFinite': VAL.BOOL,
  'Number.isInteger': VAL.BOOL,
  'Number.isSafeInteger': VAL.BOOL,
  'Object.is': VAL.BOOL,
  'Object.hasOwn': VAL.BOOL,
  __holds_member: VAL.BOOL,
  'Object.isFrozen': VAL.BOOL,
  'Object.isSealed': VAL.BOOL,
  'Object.isExtensible': VAL.BOOL,
  'ArrayBuffer.isView': VAL.BOOL,
  // A host class's instanceof and a host global's typeof (module/web.js).
  __host_instanceof: VAL.BOOL,
  __host_typeof: VAL.STRING,
  // Atomics (module/atomics.js): wait → result string, isLockFree → boolean,
  // notify → count. Value ops resolve by RECEIVER width in calleeValType below
  // (Int32Array → NUMBER, BigInt64Array → BIGINT).
  'Atomics.notify': VAL.NUMBER,
  'Atomics.wait': VAL.STRING, 'Atomics.isLockFree': VAL.BOOL,
}

export const ATOMICS_VALUE_OPS = new Set(['Atomics.load', 'Atomics.store', 'Atomics.add',
  'Atomics.sub', 'Atomics.and', 'Atomics.or', 'Atomics.xor', 'Atomics.exchange',
  'Atomics.compareExchange'])

/** The result kind of a builtin callee by its name alone (the table above, the typed
 *  constructors and `T.from`, `math.*`), or null: the program summary and the expression
 *  oracle below share it. */
export function builtinCalleeVal(callee) {
  // a function of the program named as a builtin (`const parseFloat = …` in the entry, whose
  // names stay unmangled) is called by that name too: its own contract answers, not the table
  if (ctx.funcs.names?.has(callee)) return null
  if (callee in CALLEE_VAL) return CALLEE_VAL[callee]
  if (callee.startsWith('new.')) return VAL.TYPED
  // `Int32Array.from(...)`/`Float64Array.from(...)` etc (module/typedarray.js
  // registers one `${name}.from` emitter per TYPED_ELEM_CODE ctor, ALWAYS
  // returning a fresh typed array of that ctor — allocPtr({type:PTR.TYPED,...})).
  // Unresolved before this, `Float64Array.from([5])[0]` fell through as an
  // UNKNOWN receiver at the call site, routing the immediate `[0]` index read
  // through the unproven-receiver runtime pointer-kind guard for no reason —
  // the ctor is a static fact, no different from `new Float64Array(...)`.
  if (callee.endsWith('.from') && callee.slice(0, -5) in TYPED_ELEM_CODE) return VAL.TYPED
  if (callee.startsWith('math.')) return VAL.NUMBER
  return null
}

export function calleeValType(callee, _args, ctx) {
  if (typeof callee !== 'string') return null
  // Atomics value ops: the result kind follows the receiver's element width —
  // a proven BigInt64Array receiver yields BIGINT (raw i64 carrier), else NUMBER.
  if (ATOMICS_VALUE_OPS.has(callee)) {
    // _args is the '()' node tail: [callee, argsNode] — the receiver is the
    // first real argument (unwrap a ','-group).
    const a1 = _args?.[1]
    const arr = Array.isArray(a1) && a1[0] === ',' ? a1[1] : a1
    return typedCtorName(typedStorageCtorFromContext(ctx, arr)) === 'BigInt64Array' ? VAL.BIGINT : VAL.NUMBER
  }
  const builtin = builtinCalleeVal(callee)
  if (builtin != null) return builtin
  const hostVT = ctx.module.hostImportValTypes?.get(callee)
  if (hostVT) return hostVT
  // A closure the frame dispatches directly: the summary's contract of the
  // callable the name reaches in this scope (a NUMBER claim lets toNumF64
  // skip the `__to_num` wrapper at the call site, as any kind unlocks its
  // own call-site fast path).
  if (ctx.func.directClosures?.has(callee)) {
    const c = ctx.summary?.at(ctx.func.current).calleeContract(['()', callee, _args?.[1]])
    const vt = c && contractVal(c)
    if (vt) return vt
  }
  // A global bound once to a function calls that function (plan/scope.js
  // devirtGlobalCalls): the call's result is the function's, in its representation.
  const name = ctx.funcs.map?.has(callee) ? callee : ctx.funcs.globalDevirt?.get(callee)
  const f = name == null ? null : ctx.funcs.map?.get(name)
  if (!f) return null
  // The contract published for the callable identity (ProgramIndex, from the
  // summary the plan read), then the live summary's own where the published
  // one names no single kind (a variant's own summary is the later one).
  const c = ctx.plans.programIndex?.resultContract(f) ?? ctx.summary?.resultContract(name)
  const vt = c && contractVal(c)
  if (vt) return vt
  return ctx.summary ? valOf(ctx.summary.resultContract(name).kind) : null
}

// The results a host method's value converts to where a call is typed as its
// builtin's (interop.js `invoke`, the `as` code `hostResultAs` names).
const HOST_RESULT_AS = new Map([[VAL.NUMBER, 1], [VAL.BOOL, 2], [VAL.STRING, 3]])

/** The conversion a host method's result takes for a call typed `vt`: 1 to a
 *  Number, 2 a Boolean, 3 a string, 0 none. */
export const hostResultAs = vt => HOST_RESULT_AS.get(vt) ?? 0

// Whether every class's method of the name answers a value of kind `vt`: a receiver that may be an instance
// answers as its class's does, whatever the builtin of the name would.
const classesAnswer = (method, vt, ctx) => {
  for (const e of ctx.transform.classes?.values() ?? []) {
    const fn = e.methods.get(method)
    if (fn !== undefined ? valOf(ctx.summary.resultContract(fn).kind) !== vt : e.methods.has(method + ACCESSOR_GET)) return false
  }
  return true
}

export function methodValType(method, obj, objType, ctx) {
  const vt = builtinMethodValType(method, obj, objType, ctx)
  if (vt != null && obj != null && ctx?.summary && (objType == null || objType === VAL.OBJECT || objType === VAL.HASH) && !classesAnswer(method, vt, ctx)) return null
  // A receiver of no known kind may be a host object the host handed the
  // module, which may own a method of any name: its result converts to the
  // primitive the builtin returns, and is anything otherwise.
  return vt == null || HOST_RESULT_AS.has(vt) || obj == null || objType != null || !ctx?.summary ||
    !mayHoldHostValue(ctx.summary.at(ctx.func.current).kindOfExpr(obj)) ? vt : null
}

function builtinMethodValType(method, obj, objType, ctx) {
  // A builtin-looking name is not a result-kind proof when this receiver
  // family can carry an own method with that name. Passing a null `obj` asks
  // specifically for the prototype builtin's contract (used by a fallback
  // arm after an explicit sidecar probe). Each family is asked what the emission
  // asks of it (compile/emit/method-dispatch.js tryGenericEmitter): one that ran the
  // builtin beside a kind that says unknown left its Boolean a raw 0 or 1.
  const ownSlot = obj != null && ctx?.summary?.at(ctx.func.current).shapesOfExpr(obj)?.some(sid =>
    ctx.schema.list[sid]?.some(p => p === method || p === method + ACCESSOR_GET))
  if (obj != null && (ownSlot || (objType === VAL.OBJECT || objType === VAL.HASH ? ctx?.summary?.memberMayBeOwn(method) : ctx?.summary?.memberMayBeOwnOn(method, objType))) &&
      (objType === VAL.ARRAY || objType === VAL.TYPED || objType === VAL.MAP ||
       objType === VAL.SET || objType === VAL.REGEX || objType === VAL.CLOSURE ||
       objType === VAL.OBJECT || objType === VAL.HASH)) return null
  // A receiver of no known kind may be an object of the program that owns the member.
  if (obj != null && objType == null && ctx?.summary && (ctx.summary.memberMayBeOwn(method) ||
      ctx.schema.list.some(s => s?.includes(method) || s?.includes(method + ACCESSOR_GET)))) return null
  // Element-returning typed methods inherit the receiver's storage domain.
  // In particular BigInt64Array#at yields raw i64 BigInt bits; classifying it
  // as unknown/Number sends Number(at(...)) through the NaN-box decoder and
  // turns 7n into the denormal 3.5e-323. Use the same constructor provenance
  // analysis and emission consume, including direct/chained expressions.
  if (method === 'at' && objType === VAL.TYPED) {
    const ctor = typedStorageCtorFromContext(ctx, obj) ?? summaryTypedCtor(ctx, obj)
    return typedCtorElemValType(ctor)
  }
  if (method === 'map' || method === 'filter') {
    if (objType === VAL.TYPED) return VAL.TYPED
    if (objType === VAL.ARRAY) return VAL.ARRAY
    return null
  }
  // push answers the array's new length
  if (method === 'push') return objType === VAL.ARRAY ? VAL.NUMBER : null
  if ((method === 'shift' || method === 'pop') && typeof obj === 'string') {
    const elemVt = ctx.func.localReps?.get(obj)?.arrayElemValType
    if (elemVt) return elemVt
  }
  // `.add`/`.set` return their receiver (Set/Map, chainable) — but only when the
  // receiver is *proven* that collection. An unknown receiver is NOT assumed
  // Set/Map: a plain object, user class, or the self-compile value-tracker `store`
  // carries an own `add`/`set` closure whose result is whatever it returns;
  // claiming SET/MAP would box that f64 result as a tagged pointer (corrupt read
  // on use). A genuine Map/Set value is proven VAL.MAP/SET and still chains; an
  // untyped Map's `.set` simply yields an untyped (but correct) pointer value.
  // Mirrors the objType guard on map/filter/slice/concat.
  if (method === 'add') return objType === VAL.SET ? VAL.SET : null
  if (method === 'set') return objType === VAL.MAP ? VAL.MAP : null
  // jz's valueOf is a receiver passthrough (module/string.js `.valueOf`), so the
  // result kind IS the receiver kind — `Boolean(x).valueOf() === true` needs it.
  // Date is the ONE exception (module/date.js emitDateGetTime): `.valueOf()`
  // returns the timestamp, a NUMBER, never the receiver itself — this static
  // fact was already true before the printer-trio fix (a PROVEN-Date
  // `d.valueOf() === n` folded unsound even then, since tryStaticDispatch's
  // `.date:valueOf` never went through this receiver-passthrough path's
  // premise), just latent: nothing exercised `===` against a `.valueOf()`
  // result until .work/archive/printer-trio.md's Item 3 pins did. A genuinely
  // unresolved objType (null) stays null here either way — this only
  // narrows the PROVEN-DATE case from a false receiver-kind claim to the
  // correct NUMBER one. Two if-statements (not a nested ternary) purely for
  // readability, matching this trait table's plain early-return style.
  if (method === 'valueOf') {
    if (objType === VAL.DATE) return VAL.NUMBER
    return objType ?? null
  }
  // an array's or typed array's text (the summary's solver rule for `join`, summary/index.js)
  if ((method === 'join' || method === 'toString' || method === 'toLocaleString') && (objType === VAL.ARRAY || objType === VAL.TYPED)) return VAL.STRING
  if (BOOL_METHODS.has(method)) return VAL.BOOL
  if ((method === 'has' || method === 'delete') && (objType === VAL.MAP || objType === VAL.SET)) return VAL.BOOL
  if (STRING_METHODS.has(method)) return VAL.STRING
  if (NUMBER_METHODS.has(method)) return VAL.NUMBER
  if (BIGINT_METHODS.has(method)) return VAL.BIGINT
  if (method === 'split') return VAL.ARRAY
  if (method === 'slice' && objType === VAL.BUFFER) return VAL.BUFFER
  if (method === 'slice' || method === 'concat') {
    if (objType === VAL.STRING || objType === VAL.ARRAY || objType === VAL.TYPED) return objType
    return null
  }
  // .subarray returns a typed-array view (no plain-array analog). The ES2023
  // change-by-copy trio return a fresh value of the RECEIVER's kind: a typed
  // array from a typed receiver, a plain array from a plain-array receiver.
  if (method === 'subarray') return objType === VAL.TYPED ? VAL.TYPED : null
  if (method === 'toReversed' || method === 'toSorted' || method === 'toSpliced' || method === 'with')
    return objType === VAL.TYPED ? VAL.TYPED : objType === VAL.ARRAY ? VAL.ARRAY : null
  // copyWithin mutates and returns the receiver.
  if (method === 'copyWithin') return objType === VAL.TYPED || objType === VAL.ARRAY ? objType : null
  return null
}

// Built-in PROPERTY val-types — the property-read mirror of methodValType.
// These are language invariants: `.length` is always a number on the sized
// value kinds, `.size` on Set/Map, `.byteLength`/`.byteOffset` on typed arrays.
// Without this, `arr.length + x` sees `.length` as untyped and routes `+`
// through the __is_str_key string-concat dispatch — even though `.length` can
// never be a string on a known sized kind. (Object schema slots override this
// earlier in VT['.'], so `{length:'x'}.length` keeps its true slot type.)
//
// Gate on a known objType: an untyped receiver could be an object with a
// string-valued shadow of the same name, so leave it null there (conservative).
// null-proto: user code reads `.valueOf`, `.toString` etc. — a plain `{}` would
// expose inherited Object.prototype members as bogus "numeric props".
const NUMERIC_PROPS = Object.assign(Object.create(null), {
  length: new Set([VAL.STRING, VAL.ARRAY, VAL.TYPED]),
  byteLength: new Set([VAL.TYPED, VAL.BUFFER]),
  byteOffset: new Set([VAL.TYPED]),
  size: new Set([VAL.SET, VAL.MAP]),
})
export function propValType(prop, objType, ctor) {
  if (objType == null) return null
  // TYPED includes DataView: an element constructor must prove array length.
  if (prop === 'length' && objType === VAL.TYPED && !typedCtorElemValType(ctor)) return null
  const kinds = NUMERIC_PROPS[prop]
  return kinds && kinds.has(objType) ? VAL.NUMBER : null
}

export function typedCtorElemValType(ctor) {
  if (!ctor) return null
  const name = typedCtorName(ctor)
  if (TYPED_ELEM_CODE[name] == null) return null
  return name === 'BigInt64Array' || name === 'BigUint64Array' ? VAL.BIGINT : VAL.NUMBER
}
