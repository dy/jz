/**
 * Error object construction — the `new Error(msg)`/`Error(msg)` family (Error,
 * TypeError, RangeError, …): a real `PTR.OBJECT` with schema `['message','name']`
 * plus ES 20.5.1.1 message coercion (ToString with jz's provable-closed-world
 * exceptions for BOOL/closed-object-literal/open-object receivers).
 *
 * @module core/error-object
 */
import { slotStored } from '../schema.js'
import print from 'watr/print'
import { typed, asF64, asI64, temp, tempI32, isErrorIR, isUndef, truthyIR, toStrI64, mkPtrIR, NULL_NAN, UNDEF_NAN } from '../../src/ir.js'
import { emit, storedValue } from '../../src/bridge.js'
import { valTypeOf } from '../../src/kind.js'
import { TO_PRIMITIVE_METHODS } from '../../src/member-uses.js'
import { literalNumber, literalProps } from '../../src/ast.js'
import { K, tagsOf, NO_OPTIONS } from '../../src/summary/kind.js'
import { causeOf } from '../../src/kind/shape.js'
import { VAL } from '../../src/reps.js'
import { ctx, err, inc, LAYOUT, PTR } from '../../src/ctx.js'
import { dataLen } from '../../src/static-data.js'
import { errorCodeLiteral, ERR, ERR_CLASS_NAMES } from '../../err-codes.js'
import { nanPrefixHex, nanPrefixMaskHex, i64Hex, encodePtrHi } from '../../layout.js'

// Runtime receiver checks use the private error-code transport. They must not
// register a schema merely because a dynamic access might throw. A read or a
// store throws what an inline access of a nullish receiver throws
// (src/ir/sentinels.js throwTypeErrorIR); a delete passes Object.keys's code.
export function requireReceiverWat(value, code = ERR.PROPERTY_NULLISH) {
  const bits = errorCodeLiteral(code)
  // Two bit compares in place of a helper call: this guard opens every
  // generic read (`value` is a local read, evaluated twice for free).
  return `(if (i32.or (i64.eq ${value} (i64.const ${NULL_NAN})) (i64.eq ${value} (i64.const ${UNDEF_NAN})))
    (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${bits})))
      (throw $__jz_err (f64.const ${bits}))))`
}

// A primitive holds no property of its own and strict code cannot give it one:
// a store on a Number (a real number or a NaN), a String, a Boolean or a
// BigInt throws. `value` is an i64 local read; `type` its i32 tag local. Nullish
// receivers take requireReceiverWat's throw first. A Number's negative or
// signaling NaN payload may contain any tag; only the complete prefix is a box.
export function requireObjectWat(value, type) {
  const code = errorCodeLiteral(ERR.PRIMITIVE_PROPERTY)
  return `(if (i32.or (i64.ne (i64.and ${value} (i64.const ${nanPrefixMaskHex()})) (i64.const ${nanPrefixHex()}))
      (i32.or (i32.eq ${type} (i32.const ${PTR.ATOM}))
        (i32.or (i32.eq ${type} (i32.const ${PTR.STRING})) (i32.eq ${type} (i32.const ${PTR.BIGINT})))))
    (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${code})))
      (throw $__jz_err (f64.const ${code}))))`
}

// Shared lazy runtime throw: ordinary branded Error storage and transport.
// Track literal data so dead helpers leave no strings in the final module.
export function throwErrorWat(ctx, name, className, message) {
  ctx.module.include('string')
  // Owned-memory literals occupy static data; dead helpers can reclaim them.
  // Shared-memory literals use the pool initialized after template realization.
  const strWat = text => print(ctx.core.emit['str'](text))
  const sid = ctx.schema.errorSid(className)
  ctx.schema.namedUses.push({ sid, funcName: name })
  ctx.runtime.throwHelpers.add('$' + name)
  const slots = ctx.abi.object.ops.allocSlots(2)
  const start = dataLen()
  const msgWat = strWat(message), nameWat = strWat(className)
  if (dataLen() > start) ctx.runtime.reclaimSpans.push({ fn: '$' + name, start, end: dataLen() })
  return `(func $${name}
    (local $p i32) (local $e f64)
    (local.set $p (call $__alloc_hdr (i32.const 0) (i32.const ${slots})))
    (f64.store (local.get $p) ${msgWat})
    (f64.store (i32.add (local.get $p) (i32.const 8)) ${nameWat})
    (local.set $e (f64.reinterpret_i64 (i64.or (i64.const ${i64Hex(BigInt(encodePtrHi(PTR.OBJECT, sid) >>> 0) << 32n)}) (i64.extend_i32_u (local.get $p)))))
    (global.set $__jz_last_err_bits (i64.reinterpret_f64 (local.get $e)))
    (throw $__jz_err (local.get $e)))`
}

/** A shared thrower of one runtime error by its code (err-codes.js): the throw
 *  allocates nothing, a catch materializes the Error of the code's class and
 *  message (src/ir/sentinels.js catchErrorFunc) and the host decodes the code,
 *  so a path that can only fail this way keeps a fixed-memory export's proof. */
export function throwCodeWat(ctx, name, code) {
  ctx.runtime.throwHelpers.add('$' + name)
  const bits = errorCodeLiteral(code)
  return `(func $${name}
    (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${bits})))
    (throw $__jz_err (f64.const ${bits})))`
}

/** The shared thrower of one error code (throwCodeWat), registered on first use. */
export function throwCodeName(ctx, code) {
  const name = `__throw_${code}`
  if (!ctx.core.stdlib[name]) ctx.core.stdlib[name] = () => throwCodeWat(ctx, name, code)
  return name
}

/** The shared thrower of one constant error, registered on first use: every
 *  site calls it, and the allocation, the stores and the two literals live
 *  once (watr's 230 `[...x]` sites each carried their own `not iterable`). */
export function throwHelperName(ctx, className, message) {
  const name = `__throw_${className}_${message.replace(/[^A-Za-z0-9]+/g, '_')}`
  if (!ctx.core.stdlib[name]) ctx.core.stdlib[name] = () => throwErrorWat(ctx, name, className, message)
  return name
}

export const registerErrorClasses = () => {
  // (a `[Symbol.toPrimitive]` key is `@@toPrimitive`, ToString's first method)
  const conversionKey = (key) => TO_PRIMITIVE_METHODS.includes(key)
  // Object-literal AST shape with NO 'toString'/'valueOf' key: a DEFINITIVE
  // (not merely unproven) empty OrdinaryToPrimitive method chain — a spread
  // makes the key set open (an unknown source might carry either at runtime),
  // so a spread-bearing literal is conservatively NOT closed.
  const isClosedObjLiteralNoStringMethod = (node) => {
    if (!Array.isArray(node) || node[0] !== '{}') return false
    const items = node.length === 2 && Array.isArray(node[1]) && node[1][0] === ','
      ? node[1].slice(1) : node.slice(1)
    for (const p of items) {
      if (Array.isArray(p) && p[0] === '...') return false
      const key = Array.isArray(p) && p[0] === ':' ? p[1] : (typeof p === 'string' ? p : null)
      if (conversionKey(key)) return false
    }
    return true
  }

  // Same "closed OrdinaryToPrimitive chain" fact as above, generalized from
  // "AST is literally a `{}` node" to "a bound name whose OWN declaration
  // schema is closed" (.work/archive/todo.md §deletion-sweep finding-2: `let o = {}; new
  // Error(o).message` fell through the literal-only check to toStrI64's
  // generic OBJECT path, which — unlike the Error-schema arm right above it
  // — has no case for a plain user OBJECT and mis-renders it, a pre-existing,
  // documented, out-of-scope bug (§Consequence: `${anyDynamicObject}` → "").
  // Fixed the SAME way Finding 1 fixed Object.assign's target-provenance gap:
  // extend the literal-AST fact to the schema-BINDING fact a `let`/`const`
  // already carries, instead of touching the shared toStrI64 primitive.
  // Closed-world requires the schema to be the COMPLETE key set — a HASH-kind
  // binding, one with a computed write (`ctx.types.dynKeyVars`), or an
  // out-of-schema literal write (`ctx.types.literalWriteKeys`) could carry a
  // 'toString'/'valueOf' key the static schema doesn't list — those fall
  // through to the generic (still broken, still out-of-scope) toStrI64
  // OBJECT path unchanged.
  //
  // Gate on the SCHEMA ID directly (`ctx.schema.idOf`), not `valTypeOf(node)
  // === VAL.OBJECT` (audit-#11): the two are usually redundant, but a truly
  // EMPTY `let o = {}` is the one binding shape where they can come apart —
  // `ctx.schema.vars`/`idOf` (bound by prepare for a non-empty literal;
  // by src/compile/analyze.js's dict-aware decl scan for an empty `{}` —
  // see that file for why prepare itself can't safely bind that case) is a
  // durable, single-writer fact, while `.val` for this exact shape is ALSO
  // written by a second, independent, non-schema-aware body-fact pass
  // (compile/index.js's `bodyFacts.valTypes` loop) that can race/disagree and
  // poison-clear the field — observed live: `.val` read back `null` for a
  // provably-empty, provably-closed `o` despite the schema resolving fine.
  // `idOf` alone is exactly the fact this function needs (a real, closed,
  // non-Error prop list) and carries none of that fragility. Excluding an
  // Error-class sid is still required: `new Error(new TypeError('x')).message`
  // must NOT take this shortcut — that value needs Error.prototype.toString's
  // real "name: message" format (toStrI64's own Error-schema arm), not the
  // literal string '[object Object]'.
  const isClosedObjNoStringMethod = (node) => {
    if (isClosedObjLiteralNoStringMethod(node)) return true
    if (typeof node !== 'string') return false
    const sid = ctx.schema.idOf?.(node)
    if (sid == null || ctx.schema.isErrorSid?.(sid)) return false
    const schema = ctx.schema.list[sid]
    if (!schema || schema.some(conversionKey)) return false
    if (ctx.types.dynKeyVars?.has(node)) return false
    const w = ctx.types.literalWriteKeys?.get(node)
    if (w) for (const k of w) if (!schema.includes(k)) return false
    return true
  }

  const hasKnownObjPrimitiveHook = (node) => {
    if (Array.isArray(node) && node[0] === '{}') {
      const items = node.length === 2 && Array.isArray(node[1]) && node[1][0] === ','
        ? node[1].slice(1) : node.slice(1)
      return items.some(p => {
        const key = Array.isArray(p) && p[0] === ':' ? p[1] : (typeof p === 'string' ? p : null)
        return conversionKey(key)
      })
    }
    if (typeof node !== 'string' || ctx.types.dynKeyVars?.has(node)) return false
    const sid = ctx.schema.idOf?.(node), schema = sid == null ? null : ctx.schema.list[sid]
    if (!schema || !schema.some(conversionKey)) return false
    const writes = ctx.types.literalWriteKeys?.get(node)
    if (writes) for (const key of writes) if (!schema.includes(key)) return false
    return true
  }

  const unsupportedErrorMessage = () => {
    ctx.module.include('collection')
    ctx.runtime.throws = true
    return ['block',
      ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.ERROR_MESSAGE_OBJECT)]]],
      ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.ERROR_MESSAGE_OBJECT)]]]
  }

  // Error constructor message coercion — ES 20.5.1.1: argument absent OR its
  // VALUE is `undefined` → '' ; otherwise ToString(message). Routes through
  // toStrI64 (the same chokepoint String()/template literals use) for every
  // kind it already proves correctly (STRING identity, NUMBER, our own
  // Error-schema arm, the generic __to_str dispatch for atoms it special-
  // cases — NULL_NAN/UNDEF_NAN/TRUE_NAN/FALSE_NAN all format correctly
  // PROVIDED the operand reaches it already boxed). Three gaps toStrI64 does
  // NOT close by itself, all handled here at the call site — matching every
  // other direct toStrI64 caller's own established convention (module/
  // string.js's per-leaf template formatter, src/compile/emit.js's `+`-concat
  // strOperand at ~4796-4797), not a toStrI64-internal change:
  //   (1) BOOL: jz keeps a statically-proven boolean in the cheap unboxed 0/1
  //       carrier for arithmetic. Handing that raw i32 straight to toStrI64
  //       hits its i32-provable-NUMBER fast path and stringifies the CARRIER
  //       ("0"/"1"), not the boolean (audit-#9 P1: `new Error(false).message`
  //       read "0"). Box through the same true/false select every other BOOL-
  //       aware caller already uses instead.
  //   (2) A message that's PROVABLY a plain object literal with no toString/
  //       valueOf (e.g. `new Error({})`) has a closed, empty method chain —
  //       toStrI64's generic OBJECT arm can't make that closed-world claim
  //       for an arbitrary (possibly dynamic) receiver, so it falls through
  //       to __to_str's raw-pointer-bits fallback (.work/archive/todo.md §deletion-sweep's
  //       "Consequence" section, a PRE-EXISTING gap for any dynamic object,
  //       left as-is). The literal shape alone is enough to prove it here.
  //   (3) A genuinely dynamic dict (VAL.HASH — JSON.parse or a computed-key
  //       object) has no closed schema, so the compiler cannot prove whether
  //       runtime `valueOf`/`toString` hooks exist. Treating them as absent
  //       silently returned "[object Object]" for an accepted object whose own
  //       hook returned something else. Until dynamic callable-property
  //       invocation is represented here, reject this unprovable conversion;
  //       correct-or-reject outranks a plausible default string.
  const errorMessageIR = (msg) => {
    if (msg == null) return asF64(emit(['str', '']))
    const vt = valTypeOf(msg)
    if (vt === VAL.BOOL)
      return typed(['select', asF64(emit(['str', 'true'])), asF64(emit(['str', 'false'])), truthyIR(emit(msg))], 'f64')
    if (vt === VAL.HASH)
      err('Error message conversion from a dynamic-key object is not supported because valueOf/toString hooks cannot be proven; convert the message explicitly with String(...) before constructing the Error')
    if (isClosedObjNoStringMethod(msg)) return asF64(emit(['str', '[object Object]']))
    if (vt === VAL.OBJECT) {
      if (!hasKnownObjPrimitiveHook(msg))
        err('Error message conversion from an open object is not supported because valueOf/toString hooks cannot be proven; convert the message explicitly with String(...) before constructing the Error')
    }
    if (vt === VAL.TYPED || vt === VAL.BUFFER || vt === VAL.SET || vt === VAL.MAP ||
        vt === VAL.CLOSURE || vt === VAL.DATE)
      err('Error message conversion from this object kind is not supported; convert the message explicitly with String(...) before constructing the Error')

    const boxed = asF64(emit(msg))
    const probe = isUndef(boxed)
    if (vt != null && Array.isArray(probe) && probe[0] === 'i32.const')
      return probe[1] ? asF64(emit(['str', ''])) : typed(['f64.reinterpret_i64', toStrI64(msg, boxed)], 'f64')

    const mt = temp('emsgv'), tt = tempI32('emsgt')
    const mtGet = () => typed(['local.get', `$${mt}`], 'f64')
    // A fully dynamic value may still be a primitive or ARRAY (all supported
    // by __to_str), but every other pointer family requires object
    // ToPrimitive hooks this runtime path cannot invoke. Reject those tags at
    // runtime rather than returning the decoded object/pointer as `.message`.
    const objectish = vt == null
      ? ['block', ['result', 'i32'],
          ['local.set', `$${tt}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', mtGet()]]],
          ['i32.and', ['f64.ne', mtGet(), mtGet()],
            ['i32.and', ['i32.ne', ['local.get', `$${tt}`], ['i32.const', PTR.ATOM]],
              ['i32.and', ['i32.ne', ['local.get', `$${tt}`], ['i32.const', PTR.ARRAY]],
                ['i32.and', ['i32.ne', ['local.get', `$${tt}`], ['i32.const', PTR.STRING]],
                  ['i32.ne', ['local.get', `$${tt}`], ['i32.const', PTR.BIGINT]]]]]]]
      : ['i32.const', 0]
    if (vt == null) inc('__ptr_type')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${mt}`, boxed],
      ['if', objectish, ['then', unsupportedErrorMessage()]],
      ['if', ['result', 'f64'], isUndef(mtGet()),
        ['then', asF64(emit(['str', '']))],
        ['else', ['f64.reinterpret_i64', toStrI64(msg, mtGet())]]]], 'f64')
  }

  // Error(msg)/new Error(msg) — a real PTR.OBJECT, schema ['message','name']
  // (audit-#9 P0-2 brand redesign, .work/archive/todo.md §deletion-sweep §1). Class identity
  // lives in the SCHEMA ID (module/schema.js's ctx.schema.errorSid — one
  // DISTINCT id per class, minted with the class name as an internal dedupe
  // salt that never becomes a property), not in any slot: no hidden marker to
  // filter out of enumeration/dyn-dispatch/JSON, nothing to un-spell — the two
  // slots this object carries are the two ordinary, fully public properties a
  // real Error has (three where it was made with a cause, `makeError`). Construction reuses the exact runtime object-literal path
  // (module/object.js: $__alloc_hdr + one store per slot + mkPtrIR) — no new
  // allocation primitive, no new heap pointer tag. Reachability-gated like
  // every stdlib emitter: minting the schema and emitting this block only
  // happens when a program actually calls one of these 7 ctors, so an
  // Error-free module pays nothing.
  const buildErrorObject = (className, msgIR, cause = null) => {
    inc('__alloc_hdr')
    const sid = ctx.schema.errorSid(className, cause !== null)
    const t = tempI32('errp'), store = (slot, value) => ctx.abi.object.ops.store(['local.get', `$${t}`], slot, value)
    const nameIR = asF64(emit(['str', className]))
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, ['call', '$__alloc_hdr', ['i32.const', 0], ['i32.const', ctx.abi.object.ops.allocSlots(cause === null ? 2 : 3)]]],
      store(0, msgIR), store(1, nameIR), ...(cause === null ? [] : [store(2, slotStored(sid, 'cause', cause))]),
      mkPtrIR(PTR.OBJECT, sid, ['local.get', `$${t}`])], 'f64')
  }
  const isObject = (name) => {
    const value = () => ['local.get', `$${name}`], tag = tempI32('errt')
    inc('__ptr_type')
    return ['if', ['result', 'i32'], ['f64.ne', value(), value()], ['then', ['block', ['result', 'i32'],
      ['local.set', `$${tag}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', value()]]],
      [PTR.ATOM, PTR.STRING, PTR.BIGINT].map(t => ['i32.ne', ['local.get', `$${tag}`], ['i32.const', t]]).reduce((a, b) => ['i32.and', a, b])]],
      ['else', ['i32.const', 0]]]
  }
  // `Error(message, options)`: the `cause` of the options, where they are an object that has one, is the error's own
  // property, which no enumeration lists (InstallErrorCause, ES2024 20.5.8.1): the third slot of a layout of its own.
  // Options the summary knows for no object, those a class without a constructor passes on of a call that gave none,
  // are evaluated and asked nothing.
  const makeError = (className, msg, options) => {
    if (options == null) return buildErrorObject(className, errorMessageIR(msg))
    const cause = causeOf(options), alone = cause != null && literalProps(options).length === 1
    const kinds = tagsOf(ctx.summary?.at(ctx.func.current)?.kindOfExpr(options) ?? K.ANY)
    const m = temp('errm'), text = typed(['local.get', `$${m}`], 'f64'), said = ['local.set', `$${m}`, errorMessageIR(msg)]
    if (alone) return typed(['block', ['result', 'f64'], said, buildErrorObject(className, text, storedValue(cause))], 'f64')
    if (cause === undefined || (kinds & ~NO_OPTIONS) === 0)
      return typed(['block', ['result', 'f64'], said, ['drop', asF64(emit(options))], buildErrorObject(className, text)], 'f64')
    const o = temp('erro'), held = ['local.set', `$${o}`, asF64(emit(options))]
    ctx.module.include('collection')
    return typed(['block', ['result', 'f64'], said, held,
      ['if', ['result', 'f64'], ['if', ['result', 'i32'], isObject(o), ['then', emit(['in', ['str', 'cause'], o])], ['else', ['i32.const', 0]]],
        ['then', buildErrorObject(className, text, storedValue(['.', o, 'cause']))],
        ['else', buildErrorObject(className, text)]]], 'f64')
  }
  // `__error_text(e, slot, v)`: the message (0) or the name (1) a class over an error answers with a getter
  // (jzify/classes.js givesText), stored where the instance holds it. A message given to the base is the
  // instance's own, ahead of the prototype's. Of any other object, nothing.
  ctx.core.emit.__error_text = (obj, slot, value) => {
    const t = temp('erro'), v = temp('errv'), get = () => typed(['local.get', `$${t}`], 'f64'), at = literalNumber(slot)
    const off = () => ['i32.wrap_i64', ['i64.and', asI64(get()), ['i64.const', LAYOUT.OFFSET_MASK]]]
    if (!ctx.features.error) return typed(['block', ['result', 'f64'], ['drop', asF64(emit(obj))], ['drop', asF64(emit(value))], ['f64.const', 0]], 'f64')
    const free = at === 1 ? isErrorIR(get()) : ['if', ['result', 'i32'], isErrorIR(get()), ['then', ['i64.eq', ctx.abi.object.ops.loadBits(off(), 0), asI64(emit(['str', '']))]], ['else', ['i32.const', 0]]]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, asF64(emit(obj))],
      ['local.set', `$${v}`, asF64(storedValue(value))],
      ['if', free, ['then', ctx.abi.object.ops.store(off(), at, ['local.get', `$${v}`])]],
      ['f64.const', 0]], 'f64')
  }

  // `new Error(x)`/`Error(x)` (with or without `new`) both route here: Error is
  // absent from includeForRuntimeCtor (src/autoload.js), so prepare's `new`
  // handler falls to the generic "unknown ctor → plain call" path — the same
  // ctx.core.emit['Error'] key a bare call resolves to. Correct per spec:
  // `Error(x)` without `new` also constructs a fresh Error.
  for (const cls of ERR_CLASS_NAMES)
    ctx.core.emit[cls] = ctx.core.emit['new.' + cls] = (msg, options) => makeError(cls, msg, options)
}
