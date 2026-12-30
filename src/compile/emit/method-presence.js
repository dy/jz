/**
 * A member read under a test, where its name is one a builtin has a method of: a condition (`x.slice ? … : …`),
 * a comparison with null or undefined (`x.at == null`, an optional call's test: prepare/conditionals.js),
 * `typeof x.getTime`; and the name asked for by itself (`'forEach' in x`). jz makes no function value of such a
 * method (kind/methods.js), so the receiver's kind answers for it, after an own property of the name where the
 * receiver may hold one. A class's method, which a read binds to its receiver in a closure made for the purpose, is
 * told by the receiver's layout. A test of a value that a comma, a conditional, `&&` or `||` passes on asks the part
 * the value comes from (`o?.get == null`, prepared `(o == null ? undefined : o.get) == null`).
 *
 * @module compile/emit/method-presence
 */
import { DATA_VIEW_FLAG, LAYOUT } from '../../../layout.js'
import { emit, emitIdentitySafe, emitVoid, storedValue, toBool } from '../../bridge.js'
import { PTR, ctx, inc } from '../../ctx.js'
import { asF64, asI64, boxedPtrTypeEq, cloneIR, isNullish, isNumberIR, isUndef, mkPtrIR, nullableBoolBoxIR, resolveValType, taggedBigint, temp, throwTypeErrorIR, truthyIR, typed, undefExpr } from '../../ir.js'
import { hasAmbiguousBoolMerge, valTypeOf } from '../../kind.js'
import { VAL, lookupValType } from '../../reps.js'
import { alwaysHasMethod, anyMethod, builtinGetter, builtinMethod, objectMethod, viewMethod } from '../../kind/methods.js'
import { staticPropertyKey } from '../../static.js'
import { ANY, K, NULL_BITS, bitOf, core, hasTag, isDataView, isTypedArray, tagsOf } from '../../summary/kind.js'
import { isOneLayout, methodHolders } from './class-dispatch.js'
import { copyReceiverFacts } from './shared.js'

// The kinds with methods of their own that a pointer's tag tells, and the others by the test that does.
const TAGGED = [[K.STRING, PTR.STRING], [K.BIGINT, PTR.BIGINT], [K.ARRAY, PTR.ARRAY], [K.BUFFER, PTR.BUFFER], [K.MAP, PTR.MAP], [K.SET, PTR.SET], [K.CLOSURE, PTR.CLOSURE]]
const OTHERS = [
  [K.NUMBER, builtinMethod, (x) => isNumberIR(x())],
  [K.TYPED, builtinMethod, (x) => boxedPtrTypeEq(x(), PTR.TYPED, DATA_VIEW_FLAG)],
  [K.TYPED, (_, name) => viewMethod(name), (x) => boxedPtrTypeEq(x(), PTR.TYPED, DATA_VIEW_FLAG, DATA_VIEW_FLAG)],
  [K.DATE, builtinMethod, (x) => boxedPtrTypeEq(x(), PTR.OBJECT, LAYOUT.AUX_MASK, ctx.schema.ensureDateSid())],
  [K.REGEX, builtinMethod, (x) => { inc('__is_regexp'); return ['call', '$__is_regexp', asI64(x())] }],
]
// The kinds `in` refuses: a primitive has no keys to ask for.
const PRIMITIVE = bitOf(K.STRING) | bitOf(K.BIGINT) | bitOf(K.NUMBER) | bitOf(K.BOOL)

// (code no call reaches has no kinds: its receivers may be anything)
export const kindOf = (e) => ctx.summary?.at(ctx.func.current).kindOfExpr(e) || ANY
// Which kinds of `k` have the method `name`. A typed array and a DataView share a tag: a kind that says which it is
// has the one's methods alone.
const holdersOf = (k, name) => ({
  tagged: TAGGED.filter(([tag]) => hasTag(k, tag) && builtinMethod(tag, name)),
  others: OTHERS.filter(([tag, has]) => hasTag(k, tag) && has(tag, name) &&
    !(tag === K.TYPED && (has === builtinMethod ? isDataView(k) : isTypedArray(k)))),
})
// (their tags, as one kind)
const tagsHeld = (holders) => holders.reduce((k, [tag]) => k | bitOf(tag), 0)
const either = (tests) => tests.length ? tests.reduce((a, b) => ['i32.or', a, b]) : null

// The test that `x()` is of one of these kinds, or null where there are none.
const isOneOf = (tagged, others, x) => {
  const tests = others.map(([, , test]) => test(x))
  if (tagged.length === 1) tests.push(boxedPtrTypeEq(x(), tagged[0][1]))
  else if (tagged.length) {
    inc('__ptr_type')
    tests.push(['i32.and', ['f64.ne', x(), x()], ['i32.and', ['i32.const', 1],
      ['i32.shr_u', ['i32.const', tagged.reduce((m, [, ptr]) => m | 1 << ptr, 0)], ['call', '$__ptr_type', asI64(x())]]]])
  }
  return either(tests)
}

// What a member read's receiver may have a method of the name in; null for a node that is no such read.
const methodAsked = (node) => {
  if (!Array.isArray(node) || node.length !== 3 || node[0] !== '.' && node[0] !== '[]') return null
  const name = node[0] === '.' ? node[2] : staticPropertyKey(node[2])
  if (typeof name !== 'string') return null
  const k = kindOf(node[1]), inherited = objectMethod(name), byClass = methodHolders(node[1], name)
  const { tagged, others } = holdersOf(k, name)
  return !tagged.length && !others.length && !inherited && byClass === null ? null : { name, k, inherited, byClass, tagged, others }
}

// The parts of an expression whose value it passes on.
const passedOn = (node) => !Array.isArray(node) ? [] : node[0] === ',' ? [node[node.length - 1]] : node[0] === '?:' ? [node[2], node[3]]
  : node[0] === '&&' || node[0] === '||' ? [node[1], node[2]] : []
/** Whether the value of `node` may be that of a member read a method answers for. */
export const passesMethod = (node) => methodAsked(node) !== null || passedOn(node).some(passesMethod)

/** `methodRead` of a tested value at the part of the expression it comes from; null where none is such a read. */
export function methodTest(node, there, read, type = 'i32') {
  if (!passedOn(node).some(passesMethod)) return methodRead(node, there, read, type)
  const [op, a, b] = node, at = (e) => methodTest(e, there, read, type) ?? read(asF64(storedValue(e)))
  const choose = (test, yes, no) => typed(['if', ['result', type], test, ['then', yes], ['else', no]], type)
  if (op === ',') return typed(['block', ['result', type], ...emitVoid(node.slice(0, -1)), at(node[node.length - 1])], type)
  if (op === '?:') return choose(toBool(a), at(b), at(node[3]))
  const held = temp('held'), get = () => typed(['local.get', `$${held}`], 'f64'), holds = (v) => truthyIR(typed(['local.tee', `$${held}`, v], 'f64'))
  if (op === '&&') return choose(methodTest(a, () => ['i32.const', 1], holds) ?? holds(asF64(storedValue(a))), at(b), read(get()))
  const first = (v) => choose(holds(v), read(get()), at(b))
  return methodTest(a, there, first, type) ?? first(asF64(storedValue(a)))
}

/** A member read whose name a builtin or a class has a method of: `there()` where the receiver has it, else `read` of
 *  what the member holds. Null for any other node. `type`: the word both answer in. */
export function methodRead(node, there, read, type = 'i32') {
  const asked = methodAsked(node)
  if (asked === null) return null
  const { name, k, inherited, byClass, tagged, others } = asked
  const own = ctx.summary?.mayOwn(name, tagsHeld([...tagged, ...others])) !== false
  const value = asF64(storedValue(node[1])), leaf = value[0] === 'local.get' || value[0] === 'global.get'
  const recv = leaf ? null : temp('method'), x = () => typed(leaf ? cloneIR(value) : ['local.get', `$${recv}`], 'f64')
  const from = (body) => typed(leaf ? body : ['block', ['result', type], ['local.set', `$${recv}`, value], body], type)
  if (byClass?.every || !own && alwaysHasMethod(k, name)) return from(there())
  if (!leaf) copyReceiverFacts(node[1], recv)
  let rest = byClass === null ? asF64(emit(leaf ? node : ['.', recv, name]))
    : !byClass.alone ? asF64(emit(['__raw_prop', leaf ? node[1] : recv, name]))
    : byClass.nullable ? typed(['if', ['result', 'f64'], isNullish(x(), node[1]), ['then', throwTypeErrorIR('read')], ['else', undefExpr()]], 'f64') : undefExpr()
  if (inherited) {
    // (Object.prototype's: under every value the read does not throw for, below what the value itself holds)
    const held = temp('own')
    rest = ['if', ['result', type], isUndef(typed(['local.tee', `$${held}`, rest], 'f64')), ['then', there()], ['else', read(typed(['local.get', `$${held}`], 'f64'))]]
  } else rest = read(rest)
  let builtin = isOneOf(tagged, others, x)
  if (builtin !== null && own) {
    ctx.module.include('collection')
    inc('__dyn_has')
    builtin = ['if', ['result', 'i32'], builtin, ['then', ['i32.eqz', ['call', '$__dyn_has', asI64(x()), asI64(emit(['str', name]))]]], ['else', ['i32.const', 0]]]
  }
  const has = either([...(builtin === null ? [] : [builtin]), ...(byClass?.sids.length ? [isOneLayout(x, byClass.sids)] : [])])
  return from(has === null ? rest : ['if', ['result', type], has, ['then', there()], ['else', rest]])
}

/** The values of kind `k`, none missing, a builtin's method `name` runs on. `every`: all of them, one of a name no
 *  kind's prototype alone holds among them. `kind`: the kinds that do, none where no value has it. `test(x)`: that the
 *  value `x()` reads is of one of them. */
export function methodReceivers(k, name) {
  if (!anyMethod(name) || objectMethod(name) || alwaysHasMethod(core(k), name)) return { every: true, kind: k }
  const { tagged, others } = holdersOf(k, name)
  return { every: false, kind: tagsHeld([...tagged, ...others]), test: (x) => isOneOf(tagged, others, x) }
}

// Object.prototype's, which every object has
const everyObjects = (name) => name === 'constructor' || objectMethod(name)
/** Whether every value of kind `k` is an object whose prototype gives it a member `name`. */
export const alwaysInherits = (k, name) => tagsOf(k) !== 0 && (k & (NULL_BITS | PRIMITIVE)) === 0 && (everyObjects(name) || alwaysHasMethod(k, name))

/** The test that the object the local `recv` holds is of a kind whose prototype gives it a member `name`, a method
 *  or a computed property; null where no builtin's does. */
export function inherits(recv, name) {
  if (everyObjects(name)) return typed(['i32.const', 1], 'i32')
  const k = kindOf(recv), may = (tag) => (bitOf(tag) & PRIMITIVE) === 0 && hasTag(k, tag)
  const tagged = TAGGED.filter(([tag]) => may(tag) && (builtinMethod(tag, name) || builtinGetter(tag, name)))
  const others = OTHERS.filter(([tag, has]) => may(tag) && (has(tag, name) || has === builtinMethod && builtinGetter(tag, name)))
  const test = isOneOf(tagged, others, () => typed(asF64(emit(recv)), 'f64'))
  return test && typed(test, 'i32')
}

/** The operand of `typeof` in a carrier that says its kind: a Boolean is its atom, beside a Number or a missing value
 *  too, a BigInt its box, and a method reads as a function's box, tested and never called. */
export const typeofOperand = (e) => methodTest(e, () => mkPtrIR(PTR.CLOSURE, 0, 0), (v) => v, 'f64') ??
  (hasAmbiguousBoolMerge(e) ? emitIdentitySafe(e) : resolveValType(e, valTypeOf, lookupValType) === VAL.BOOL ? nullableBoolBoxIR(emit(e)) : taggedBigint(emit(e)))
