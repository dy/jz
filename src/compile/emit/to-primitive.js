/**
 * ToPrimitive (ECMA-262 7.1.1) and OrdinaryToPrimitive (7.1.1.1) shared by
 * known and unknown receivers, synthesized as prepared functions, one for each
 * hint, that the runtime coercion kernels (`__to_str`, `__to_num`, `__eq`, the
 * dynamic `+`) call by name: an own `toString`/`valueOf` slot is probed and
 * called, a class instance reaches its class function, and a method that
 * returns an object falls through to the next method or the TypeError the spec
 * requires. The inherited Object.prototype.toString resolves to `[object Object]`, an Error's to its text.
 *
 * A program that defines or stores a `[Symbol.toPrimitive]` (jzify spells the
 * key `@@toPrimitive`) looks it up first, once (GetMethod): undefined or null
 * goes on to OrdinaryToPrimitive, anything else not callable is a TypeError,
 * and a callable one is called with the hint string, its object result a
 * TypeError. Only such a program has a third function, the default hint's
 * (`+`, `==`): elsewhere no method can tell it from the number hint, a Date
 * aside, which the kernel `__to_prim_dflt` takes in its own arm.
 *
 * A program with no user `toString`/`valueOf`/`[Symbol.toPrimitive]` anywhere
 * synthesizes nothing; the kernels keep their constant arm. The functions are
 * runtime roots (`ctx.funcs.runtimeRoots`): address-taken, so they keep the
 * boxed ABI the kernels call with.
 *
 * Implicit coercions retain surrounding catches, since method calls only become explicit during
 * emission.
 *
 * @module compile/emit/to-primitive
 */
import { ctx, inc, PTR } from '../../ctx.js'
import { createFunction } from '../../function.js'
import { ACCESSOR_GET, ACCESSOR_SET, callNode } from '../../ast.js'
import { typed, asF64, asI64, isErrorIR, ptrTypeEq, boxedPtrTypeEq, isNullish, UNDEF_NAN, TOMB_NAN, TO_PRIMITIVE } from '../../ir.js'
import { emit } from '../../bridge.js'
import { errorCodeLiteral, ERR } from '../../../err-codes.js'
import { stringHash } from '../../string-data.js'
import { heldMember, openFn } from './open-objects.js'
import { memberUses, definesToPrimitive, definesExoticToPrimitive, owningTags, mayHoldConversion, TO_PRIMITIVE_METHODS } from '../../member-uses.js'
import { setFuncBody } from '../analyze/body-facts.js'

const T = '__jz_tp_'
/** Hint string: `toString`, then `valueOf`. */
const TO_PRIM_STR = TO_PRIMITIVE.string
/** Hint number and default: `valueOf`, then `toString`. */
const TO_PRIM_NUM = TO_PRIMITIVE.number
/** Hint default: the number order, but the string one for a Date. */
const TO_PRIM_DFLT = TO_PRIMITIVE.default
const EXOTIC = '@@toPrimitive'
const R = T + 'r', V = T + 'v', M = T + 'm'

const classes = () => ctx.transform.classes
const depth = (e) => { let d = 0; for (let c = e; c.base; c = classes().get(c.base)) d++; return d }
/** Classes with a method `name`, most derived first, so an override wins its base. */
const classesWith = (name) => classes()
  ? [...classes().values()].filter(e => ['', ACCESSOR_GET, ACCESSOR_SET].some(s => membersOf(e).has(name + s)))
    .sort((a, b) => depth(b) - depth(a)) : []
/** A class's members (a class over a typed array holds its own apart, compile/typed-classes.js). */
const membersOf = (e) => e.members ?? e.methods

/** The calls of an own method where no value holds a function under the name, taken out of the converters: what else
 *  stands there is passed over, as the language has it, and the converter runs the program's code by a class alone. The
 *  summary knows what is held once the program is whole, so the calls stand till then. */
export const dropAbsentCalls = () => {
  let changed = false
  const settled = (n) => {
    if (!Array.isArray(n) || n[0] === 'str') return n
    if (n[0] === ';' && n.length === 3 && n[1][0] === '=' && Array.isArray(n[1][2]) && n[1][2][0] === '__tp_get' && !mayHoldConversion(n[1][2][2][1])) {
      const [, , [test, missing, inherited, own]] = n
      if (own[0] === 'if' && own[1][0] === '__tp_callable') { changed = true; return [';', n[1], [test, missing, settled(inherited), ...own.slice(3)]] }
    }
    return n.map(settled)
  }
  for (const name of [TO_PRIM_STR, TO_PRIM_NUM, TO_PRIM_DFLT]) {
    const f = ctx.funcs.runtimeRoots.has(name) ? ctx.funcs.map.get(name) : null
    changed = false
    const body = f && settled(f.body)
    if (changed) setFuncBody(f, body)
  }
}

/** The prelude adds direct class calls and intrinsic property probes, not new
 * source member accesses, so the shared census remains valid after synthesis. */
export function synthesizeToPrimitive() {
  if (ctx.funcs.list.some(f => f.name === TO_PRIM_STR)) return
  if (!definesToPrimitive(memberUses())) return
  const exotic = definesExoticToPrimitive(memberUses())
  // Preserve absence as TOMB: an own undefined/null/non-callable value
  // shadows the class/prototype method just as a callable own property does.
  ctx.core.emit.__tp_get = (r, propLit) => {
    ctx.module.include('collection')
    ctx.module.include('string')
    ctx.runtime.schemaTblConsumed = true
    inc('__dyn_get_t_hm', '__dyn_get_t_h', '__ptr_type')
    const recv = asI64(emit(r))
    const args = [recv, asI64(emit(propLit)), ['call', '$__ptr_type', recv], ['i32.const', stringHash(propLit[1])]]
    if (ctx.transform.open) return heldMember(r, propLit, typed(['f64.reinterpret_i64', ['call', '$__dyn_get_t_hm', ...args]], 'f64'))
    // Presence preserves an absent method separately from an own undefined.
    // The value lookup must then invoke any accessor, exactly once.
    return typed(['f64.reinterpret_i64', ['if', ['result', 'i64'],
      ['i64.eq', ['call', '$__dyn_get_t_hm', ...args], ['i64.const', TOMB_NAN]],
      ['then', ['i64.const', TOMB_NAN]],
      ['else', ['call', '$__dyn_get_t_h', ...args]]]], 'f64')
  }
  ctx.core.emit.__tp_missing = (v) => typed(['i64.eq', asI64(emit(v)), ['i64.const', TOMB_NAN]], 'i32')
  ctx.core.emit.__tp_callable = (v) => boxedPtrTypeEq(asF64(emit(v)), PTR.CLOSURE)
  // (a `[Symbol.toPrimitive]` takes the hint, the other two methods nothing)
  ctx.core.emit.__tp_call = (v, r, hint) => ctx.closure.call
    ? ctx.closure.call(typed(asF64(emit(v)), 'f64'), hint === undefined ? [] : [hint], false, false, asF64(emit(r)))
    : typed(['f64.reinterpret_i64', ['i64.const', UNDEF_NAN]], 'f64')
  ctx.core.emit.__tp_nullish = (v) => typed(isNullish(asF64(emit(v))), 'i32')
  ctx.core.emit.__isprim = (v) => { inc('__is_object'); return typed(['i32.eqz', ['call', '$__is_object', asI64(asF64(emit(v)))]], 'i32') }
  const raise = (err) => {
    ctx.runtime.throws = true
    const code = ['f64.const', errorCodeLiteral(err)]
    return typed(['block', ['result', 'f64'],
      ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', code]],
      ['throw', '$__jz_err', code]], 'f64')
  }
  ctx.core.emit.__tperr = () => raise(ERR.TO_PRIMITIVE)
  ctx.core.emit.__tpnotfn = () => raise(ERR.TO_PRIMITIVE_METHOD)
  // Date's inherited methods participate only after an own method is absent.
  // Both hints use this same chain; the order remains the caller's choice.
  const date = ctx.module.demanded.has('date')
  if (date) {
    const sid = ctx.schema.ensureDateSid()
    ctx.core.emit.__tp_isdate = r => {
      inc('__ptr_aux')
      const value = asF64(emit(r))
      return typed(['i32.and', ptrTypeEq(value, PTR.OBJECT),
        ['i32.eq', ['call', '$__ptr_aux', asI64(value)], ['i32.const', sid]]], 'i32')
    }
    ctx.core.emit.__tp_date_value = ctx.core.emit['.date:valueOf']
    ctx.core.emit.__tp_date_string = ctx.core.emit['.date:toString']
  }
  const regex = ctx.module.demanded.has('regex')
  if (regex) {
    ctx.core.emit.__tp_isregex = r => { inc('__is_regexp'); return typed(['call', '$__is_regexp', asI64(emit(r))], 'i32') }
    ctx.core.emit.__tp_regex_string = r => { inc('__regex_string'); return typed(['f64.reinterpret_i64', ['call', '$__regex_string', asI64(emit(r))]], 'f64') }
  }
  // An Error's inherited toString is its class's own (ECMA-262 20.5.3.4).
  const error = ctx.features.error
  if (error) {
    ctx.core.emit.__tp_iserror = r => isErrorIR(asF64(emit(r)))
    ctx.core.emit.__tp_error_string = r => { inc('__err_str'); return typed(['f64.reinterpret_i64', ['call', '$__err_str', asI64(emit(r))]], 'f64') }
  }
  // The kernels hand on an array, a Map, a function where the program gives one of its kind a method: where this one has none,
  // its text is the builtin's.
  ctx.core.emit.__tp_isbuiltin = r => {
    if (!owningTags(TO_PRIMITIVE_METHODS)) return typed(['i32.const', 0], 'i32')
    inc('__ptr_type')
    return typed(['i32.eqz', ['i32.and', ['i32.shr_u', ['i32.const', 1 << PTR.OBJECT | 1 << PTR.HASH], ['call', '$__ptr_type', asI64(asF64(emit(r)))]], ['i32.const', 1]]], 'i32')
  }
  ctx.core.emit.__tp_builtin_string = r => { inc('__builtin_str'); return typed(['f64.reinterpret_i64', ['call', '$__builtin_str', asI64(asF64(emit(r)))]], 'f64') }
  const call = (fn, arg) => callNode(fn, arg)
  const block = (...stmts) => ['{}', [';', ...stmts]]
  const accept = (value) => block(['=', V, value], ['if', ['__isprim', V], ['return', V]])
  const step = (prop) => {
    // Only absence reaches inherited methods. A non-callable own slot skips
    // this method; an object result proceeds to the next lookup, after effects.
    let inherited = prop !== 'toString' ? block() : ['return', ctx.transform.openMembers?.has('@@toStringTag') ? callNode(openFn('__o_tag'), R) : ['str', '[object Object]']]
    if (regex && prop === 'toString') inherited = ['if', ['__tp_isregex', R], ['return', call('__tp_regex_string', R)], inherited]
    if (error && prop === 'toString') inherited = ['if', ['__tp_iserror', R], ['return', call('__tp_error_string', R)], inherited]
    if (date) inherited = ['if', ['__tp_isdate', R],
      ['return', call(prop === 'toString' ? '__tp_date_string' : '__tp_date_value', R)], inherited]
    if (prop === 'toString') inherited = ['if', ['__tp_isbuiltin', R], ['return', call('__tp_builtin_string', R)], inherited]
    for (const e of classesWith(prop).reverse()) {
      const members = membersOf(e), getter = members.get(prop + ACCESSOR_GET)
      const method = getter ? block(['=', M, call(getter, R)],
        ['if', ['__tp_callable', M], accept(['__tp_call', M, R])])
        : members.has(prop + ACCESSOR_SET) ? block() : accept(call(members.get(prop), R))
      inherited = ['if', ['instanceof', R, e.brand], method, inherited]
    }
    return block(['=', M, ['__tp_get', R, ['str', prop]]],
      ['if', ['__tp_missing', M], inherited,
        ['if', ['__tp_callable', M], accept(['__tp_call', M, R])]])
  }
  // ToPrimitive step 1.b: the method's result if a primitive, else the TypeError.
  const answer = (value) => block(['=', V, value], ['if', ['__isprim', V], ['return', V]], ['return', ['__tperr']])
  // GetMethod: undefined and null mean no method, any other value not callable throws.
  const exoticCall = (hint) => ['if', ['__tp_nullish', M], block(),
    ['if', ['__tp_callable', M], answer(['__tp_call', M, R, ['str', hint]]), ['return', ['__tpnotfn']]]]
  const exoticStep = (hint) => {
    let inherited = block()
    for (const e of classesWith(EXOTIC).reverse()) {
      const members = membersOf(e), getter = members.get(EXOTIC + ACCESSOR_GET)
      const method = getter ? block(['=', M, call(getter, R)], exoticCall(hint))
        : members.has(EXOTIC + ACCESSOR_SET) ? block() : answer(['()', members.get(EXOTIC), [',', R, ['str', hint]]])
      inherited = ['if', ['instanceof', R, e.brand], method, inherited]
    }
    return block(['=', M, ['__tp_get', R, ['str', EXOTIC]]], ['if', ['__tp_missing', M], inherited, exoticCall(hint)])
  }
  const ordinary = (order) => [...order.map(step), ['return', ['__tperr']]]
  const STRING = ['toString', 'valueOf'], NUMBER = ['valueOf', 'toString']
  const hints = [[TO_PRIM_STR, 'string', ordinary(STRING)], [TO_PRIM_NUM, 'number', ordinary(NUMBER)]]
  // Date.prototype [ %Symbol.toPrimitive% ] reads the default hint as the string one.
  if (exotic) {
    const body = ordinary(NUMBER)
    if (date) body.unshift(['if', ['__tp_isdate', R], block(...ordinary(STRING))])
    hints.push([TO_PRIM_DFLT, 'default', body])
  }
  for (const [name, hint, body] of hints) {
    if (exotic) body.unshift(exoticStep(hint))
    ctx.funcs.list.push(createFunction(name,
      block(['let', M, V], ...body),
      { params: [{ name: R, type: 'f64' }], results: ['f64'], dispatcher: true, language: true }))
    ctx.funcs.runtimeRoots.add(name)
  }
}
