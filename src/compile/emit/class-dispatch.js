/**
 * Class dispatch: a class lowered to a schema with identity and functions
 * taking the receiver (jzify/classes.js, `ctx.transform.classes` by brand).
 * A member access on a receiver the summary knows as one class is a direct
 * call; on a receiver it does not, a compare of the pointer's schema id per
 * class that has the member, then whatever the access would otherwise be.
 * `o instanceof C` is the same compare over C and the classes deriving from it.
 *
 * @module compile/emit/class-dispatch
 */

import { OBJECT_SCHEMA_HI_MASK, objectSchemaGuardHex, TYPED_ELEM_VIEW_FLAG, encodePtrHi, encodeTypedElemAux } from '../../../layout.js'

// The bits of the Number 1: a generator mark's value (jzify/generators.js genMark).
const ONE_BITS = '0x3FF0000000000000'
import { ctx, inc, PTR, LAYOUT, setLinkDemand } from '../../ctx.js'
import { DBG_INVARIANTS } from '../../debug.js'
import { TYPED_CTORS } from '../../std/typed.js'
import { createFunction, keyName } from '../../function.js'
import { argCount, memberUses } from '../../member-uses.js'
import { BIND, CLASS_T, ACCESSOR_GET, ACCESSOR_SET, T, isAccessorSlot, isPrivate, callNode, trapValue } from '../../ast.js'
import { asF64, asI64, boolBoxIR, boxedPtrTypeEq, isBits, isNullish, isUndef, passedOn, ptrOffsetIR, rawBigInt, taggedBigint, temp, tempI32, throwCodeIR, throwTypeErrorIR, typed } from '../../ir.js'
import { hasDurableReset } from '../../../module/collection/durable.js'
import { valTypeOf } from '../../kind.js'
import { VAL } from '../../reps.js'
import { K, tagOf, isNullable } from '../../summary/index.js'
import { instanceIds, typedInstance } from '../../summary/kind.js'
import { emit, storedValue } from '../../bridge.js'
import { dataLen } from '../../static-data.js'
import print from 'watr/print'
import { isPresentArrayElement } from './shared.js'
import { ERR } from '../../../err-codes.js'


const classes = () => ctx.transform.classes
/** The class registered under a schema id, or null. */
const classOfSid = (sid) => { const brand = ctx.schema.brandOf?.(sid); return brand ? classes()?.get(brand) ?? null : null }
/** Every class with a method `name`, own or inherited, in declaration order. */
export const classesWith = (name) => classes() ? [...classes().values()].filter(e => e.methods.has(name)) : []
const sidOf = (entry) => ctx.schema.sidOfBrand(entry.brand)

/** The receiver's classes when the summary names its layouts and every one is
 *  a class's (a method inherited by several classes sees each): `{ entries,
 *  nullable }`, else null. An element read the interval prover puts in bounds
 *  is exactly the element's kind. */
/** A name the emitter refined to one schema: a receiver staged in a temp for a
 *  compound member write (assignment.js `stage`), a local under an instanceof
 *  guard. Its class resolution and its layouts come from there, not the summary. */
const refinedOf = (obj) => typeof obj === 'string' ? ctx.func.refinements?.get(obj) : null
const layoutsOf = (view, obj) => { const sid = refinedOf(obj)?.schemaId; return sid != null ? [sid] : view?.shapesOfExpr(obj) }
const receiverClass = (obj) => {
  const refined = refinedOf(obj)
  if (refined?.schemaId != null) { const e = classOfSid(refined.schemaId); return e ? { entries: [e], nullable: !refined.notNullish } : null }
  const view = ctx.summary?.at(ctx.func.current), k = view?.kindOfExpr(obj)
  if (k == null || tagOf(k) !== K.OBJECT) return null
  const entries = view.shapesOfExpr(obj)?.map(classOfSid)
  if (!entries?.length || !entries.every(e => e)) return null
  return { entries, nullable: isNullable(k) && !isPresentArrayElement(obj) }
}
/** Whether the summary lists the receiver's member layouts and no class owns any of them. */
const knownNonInstance = (obj) => {
  const layouts = layoutsOf(ctx.summary?.at(ctx.func.current), obj)
  return !!layouts?.length && layouts.every(sid => classOfSid(sid) == null)
}
/** Whether the summary rules the receiver out as a class instance: a kind other than an object. */
const notAnObject = (obj) => { const k = ctx.summary?.at(ctx.func.current).kindOfExpr(obj); return k != null && tagOf(k) !== K.OBJECT && tagOf(k) !== K.ANY && tagOf(k) !== K.NONE }
/** Whether the summary lists the receiver's layouts and none holds `slot`
 *  (an accessor's), as a slot of its schema or as a member of its class: the
 *  access is then plain, and keeps the receiver's own type (a `this` of the
 *  class, a field read). A derived class installs an accessor on the base
 *  instance dynamically (jzify/classes.js recordAccessor): where the summary
 *  admits such a store the slot may be present. */
export const lacksSlot = (obj, slot) => {
  const view = ctx.summary?.at(ctx.func.current), layouts = layoutsOf(view, obj)
  if (!layouts?.length) return false
  const prop = slot.endsWith(ACCESSOR_GET) ? slot.slice(0, -ACCESSOR_GET.length) : slot.slice(0, -ACCESSOR_SET.length)
  if (ctx.transform.dynamicAccessorNames?.has(prop)) { const k = view.kindOfExpr(['.', obj, slot]); if (k == null || tagOf(k) !== K.NONE) return false }
  return layouts.every(sid => !ctx.schema.list[sid]?.includes(slot) && !classOfSid(sid)?.methods.has(slot))
}

/** The slot a field `name` takes in every one of the classes' layouts, or -1:
 *  a field under a member's name holds the own property that shadows it. */
const ownSlot = (entries, name) => {
  // (one of BigInts in their bits has no undefined to ask for: module/schema.js slotBits)
  const at = (e) => { const sid = sidOf(e); return sid == null || ctx.schema.slotBits(sid, name) ? -1 : ctx.schema.list[sid].indexOf(name) }
  const i = at(entries[0])
  return i >= 0 && entries.every(e => at(e) === i) ? i : -1
}
const local = (name) => typed(['local.get', `$${name}`], 'f64')
/** The keys an own property `prop` may be stored under: the name, a data property's, then the slot
 *  of each half of an accessor the summary admits a store of (a derived class's, installed on its
 *  base's instance: jzify/classes.js recordAccessor). */
const ownKeys = (prop) => [prop, ...[prop + ACCESSOR_GET, prop + ACCESSOR_SET].filter(k => ctx.summary.memberMayBeOwn(k))]

// Whether the object in local `t` holds no property outside its layout: an
// object of this round keeps those in its properties word (module/collection.js
// dynGetBody), zero where it has none.
export const noOwnProps = (t, val = VAL.OBJECT) => {
  const off = tempI32('own'), at = ['local.get', `$${off}`]
  return ['if', ['result', 'i32'],
    ['i32.and', ['i32.ge_u', ['local.tee', `$${off}`, ptrOffsetIR(local(t), val)], ['i32.const', 16]],
      ['i32.ge_u', at, hasDurableReset() ? ['global.get', '$__heap_reset'] : ['i32.const', 0]]],
    ['then', ['i64.eqz', ['i64.and', ['i64.load', ['i32.sub', at, ['i32.const', 16]]], ['i64.const', -2]]]],
    ['else', ['i32.const', 0]]]
}

/** The test that the f64 `x` points at an object of the layout `sid`. */
export const isLayout = (x, sid) => ['i64.eq', ['i64.and', ['i64.reinterpret_f64', x], ['i64.const', OBJECT_SCHEMA_HI_MASK]], ['i64.const', objectSchemaGuardHex(sid)]]
const tagEq = (recv, sid) => isLayout(['local.get', `$${recv}`], sid)

/** The test that the f64 `x()` points at an object of one of the layouts `sids`. Ids within a word's width of the
 *  first are told together: the high word holds the tag over the id, so its distance from the first one's is below the
 *  run's span for an object of the ids between alone, and a mask says which of those are of the set. */
export function isOneLayout(x, sids) {
  const ids = [...new Set(sids)].sort((a, b) => a - b), tests = []
  for (let i = 0, j = 0; i < ids.length; i = j) {
    for (j = i + 1; j < ids.length && ids[j] - ids[i] < 32;) j++
    const span = ids[j - 1] - ids[i] + 1, whole = span === j - i
    if (j - i < (whole ? 2 : 3)) { for (let k = i; k < j; k++) tests.push(isLayout(x(), ids[k])); continue }
    const from = ['i32.sub', ['i32.wrap_i64', ['i64.shr_u', ['i64.reinterpret_f64', x()], ['i64.const', 32]]], ['i32.const', encodePtrHi(PTR.OBJECT, ids[i]) | 0]]
    if (whole) { tests.push(['i32.lt_u', from, ['i32.const', span]]); continue }
    const at = tempI32('sid')
    let mask = 0
    for (let k = i; k < j; k++) mask |= 1 << (ids[k] - ids[i])
    tests.push(['i32.and', ['i32.lt_u', ['local.tee', `$${at}`, from], ['i32.const', span]], ['i32.shr_u', ['i32.const', mask], ['local.get', `$${at}`]]])
  }
  return typed(tests.reduce((a, b) => ['i32.or', a, b]), 'i32')
}

/**
 * A member of the receiver's class: `fnOf(entry)` names the function taking
 * the receiver (null when the class lacks the member), `build(fn, recv)` emits
 * the access through it, `rest(recv)` the access on any other receiver, and
 * `dispatcher` the shared function for a receiver the summary cannot name
 * (`held` names a local the caller has already set to the receiver's value),
 * `own(value, recv)` the access through the own property a field of the
 * member's name holds (`value` names the local it was read into).
 * Returns undefined when the receiver is no class instance.
 */
const VIA = '\0dispatcher'   // `fnOf`'s answer for a class whose access is its dispatcher's arm, no function to call
// A dispatcher the emitter may ask for: one the function table holds. Armed (JZ_DEBUG_INVARIANTS), one it lacks
// though some class answers the access (`fnOf`) is a fault, the class's function passed over without a word, and so
// is one the index does not reach: an access the program writes names its member where the census and the reach read
// it (member-uses.js, compile/program-index.js), and a read the emitter writes itself asks no class (module/core.js
// `__stored_prop`).
// (null: an access none is made for)
const there = (dispatcher, fnOf) => {
  if (dispatcher === null) return false
  if (!ctx.funcs.names.has(dispatcher)) {
    if (DBG_INVARIANTS && [...classes().values()].some(e => fnOf(e) != null))
      throw new Error(`class dispatch: '${dispatcher}' was not made, though a class answers the access`)
    return false
  }
  if (DBG_INVARIANTS && ctx.plans?.programIndex?.reachableForLowering(ctx.funcs.map.get(dispatcher)) === false)
    throw new Error(`class dispatch: '${dispatcher}' is asked for where the index does not reach it`)
  return true
}
function dispatch(obj, name, fnOf, build, rest, dispatcher, held, own) {
  if (inDispatcher()) return undefined
  // a scalar-replaced literal (SRoA, no heap presence) is never an instance
  if (typeof obj === 'string' && ctx.func.flatObjects?.has(obj)) return undefined
  const known = receiverClass(obj)
  // A receiver of one named layout that is no class's is no instance either
  // (an element read `const e = evs[i]` of a literal's shape): a class
  // elsewhere with a member of this name is no reason to dispatch its reads.
  if (!known) return notAnObject(obj) || knownNonInstance(obj) || !there(dispatcher, fnOf) ? undefined : dispatcher
  const fns = known.entries.map(fnOf), fn = fns[0]
  // (a class that answers the access as only the dispatcher writes it out: a call of what its getter answers)
  if (fns.includes(VIA)) return there(dispatcher, fnOf) ? dispatcher : undefined
  if (fns.every(f => f == null)) return rest(held ?? obj)
  // The classes resolve the member to different functions (an override among them). They are all the
  // receiver's classes: a compare of its schema id per function but the last, each arm the class's
  // function called directly, and no arm for any other receiver. A class without the member, or an own
  // property that may shadow it, keeps the dispatcher, which tests every class of the program and then
  // takes the access as it is.
  if (fns.some(f => f !== fn)) {
    if (fns.every(f => f != null) && !ctx.summary.memberMayBeOwn(name)) return closedArms(known, fns, build, held, obj)
    return there(dispatcher, fnOf) ? dispatcher : undefined
  }
  // An own property stored under the member's name shadows it: probe it
  // first and take the ordinary path on a hit (the class contract).
  // (its value and the class's join as a slot of any kind holds them)
  const slot = own && ctx.summary.memberMayBeOwn(name) ? ownSlot(known.entries, name) : -1
  const boxed = (ir) => asF64(taggedBigint(ir))
  const member = (t) => {
    if (!ctx.summary.memberMayBeOwn(name)) return asF64(build(fn, t))
    // the field's slot, read in place: undefined where the instance stored none
    if (slot >= 0) {
      const v = temp('own')
      return ['block', ['result', 'f64'],
        ['local.set', `$${v}`, typed(ctx.abi.object.ops.load(ptrOffsetIR(local(t), VAL.OBJECT), slot), 'f64')],
        ['if', ['result', 'f64'], isUndef(local(v)), ['then', boxed(build(fn, t))], ['else', boxed(own(v, t))]]]
    }
    inc('__dyn_get_expr', '__ptr_type')
    const absent = (key) => isUndef(['f64.reinterpret_i64', ['call', '$__dyn_get_expr', ['i64.reinterpret_f64', ['local.get', `$${t}`]], asI64(emit(['str', key]))]])
    const probe = ownKeys(name).map(absent).reduce((a, b) => ['i32.and', a, b])
    // Where none of the receiver's layouts holds the name, an own property of
    // it is one outside the layout: none there, the member is the class's
    // without the probe's lookup.
    const layouts = layoutsOf(ctx.summary?.at(ctx.func.current), obj)
    const outside = !!layouts?.length && !ctx.transform.dynamicAccessorNames?.has(name) &&
      layouts.every(sid => ctx.schema.list[sid] && !ctx.schema.list[sid].includes(name) && !ctx.schema.list[sid].includes(name + ACCESSOR_GET))
    return ['if', ['result', 'f64'],
      outside ? ['if', ['result', 'i32'], noOwnProps(t), ['then', ['i32.const', 1]], ['else', probe]] : probe,
      ['then', boxed(build(fn, t))], ['else', boxed(rest(t))]]
  }
  if (!known.nullable && !ctx.summary.memberMayBeOwn(name)) return build(fn, held ?? obj)
  const t = held ?? temp('cls')
  const hold = held ? [] : [['local.set', `$${t}`, asF64(emit(obj))]]
  // the summary admits nullish besides the class: JS throws on the read
  return passedOn(member(t), v => typed(['block', ['result', 'f64'], ...hold,
    known.nullable ? ['if', ['result', 'f64'], isNullish(['local.get', `$${t}`], obj), ['then', throwTypeErrorIR('read')], ['else', v]] : v], 'f64'))
}

/** The member through each of the receiver's classes, `fns[i]` the function of `known.entries[i]`:
 *  the receiver held once, a missing one the read's TypeError, then a test of its schema id per
 *  function, the last function's classes untested. */
function closedArms(known, fns, build, held, obj) {
  const t = held ?? temp('cls'), groups = new Map()
  known.entries.forEach((e, i) => { const g = groups.get(fns[i]); if (g) g.push(sidOf(e)); else groups.set(fns[i], [sidOf(e)]) })
  const arms = [...groups].map(([f, sids]) => [build(f, t), sids])
  // (a BigInt every function hands back in its bits joins as one, else each is in its box)
  const bits = arms.every(([ir]) => isBits(ir)), arm = (i) => asF64(bits ? arms[i][0] : taggedBigint(arms[i][0]))
  let chain = arm(arms.length - 1)
  for (let i = arms.length - 2; i >= 0; i--)
    chain = ['if', ['result', 'f64'], isOneLayout(() => local(t), arms[i][1]), ['then', arm(i)], ['else', chain]]
  const out = typed(['block', ['result', 'f64'], ...(held ? [] : [['local.set', `$${t}`, asF64(emit(obj))]]),
    known.nullable ? ['if', ['result', 'f64'], isNullish(['local.get', `$${t}`], obj), ['then', throwTypeErrorIR('read')], ['else', chain]] : chain], 'f64')
  return bits ? rawBigInt(out) : out
}

/** Whether a call of `obj.method` lowers its arguments in more than one arm: the receiver's classes answer it by several
 *  functions, or an own property may shadow the one. */
export function forksByClass(obj, method) {
  const known = !classes() || inDispatcher() || typeof obj === 'string' && ctx.func.flatObjects?.has(obj) ? null : receiverClass(obj)
  return known != null && (ctx.summary.memberMayBeOwn(method) || known.entries.some(e => e.methods.get(method) !== known.entries[0].methods.get(method)))
}

/** The class function's result in the representation the access `node` has
 *  to its readers: a BOOL result stays the raw 0/1 only where the reader's
 *  own valTypeOf proves the access BOOL (a receiver of one named class);
 *  where the readers cannot type the receiver it carries its atom. A
 *  dispatcher's result is tagged already (emit-func.js). */
const carried = (node, call) => {
  const ir = emit(call)
  return valTypeOf(call) === VAL.BOOL && valTypeOf(node) !== VAL.BOOL ? boolBoxIR(ir) : ir
}

/** `obj.method(args)` through the class's function; `rest(recv)` dispatches any other receiver. */
export function classMethodCall(obj, method, args, rest) {
  // (an accessor's slot no call of the program names is called by the emitter's own probe, the classes asked before it:
  // the function an object's layout holds there, module/core.js slotAccessorRead, emit-assign.js accessorStore)
  if (!classes() || isAccessorSlot(method) && !memberUses().called.has(method)) return undefined
  const node = callNode(['.', obj, method], ...args), count = argCount(args)
  // an own property is called as the closure it holds, a spread through the ordinary path
  const own = ctx.closure.call && count >= 0
    ? (v, recv) => ctx.closure.call(local(v), args, false, true, local(recv)) : (v, recv) => rest(recv)
  // (a class whose `method` is a getter is called through what the getter answers: the dispatcher's arm; an accessor's
  // slot is called by name in a constructor alone, for its error's text, jzify/classes.js givesText)
  const r = dispatch(obj, method, e => e.methods.get(method) ?? (e.methods.has(method + ACCESSOR_GET) ? VIA : null),
    (fn, recv) => carried(node, callNode(fn, recv, ...args)), rest, isAccessorSlot(method) ? null : callDispatcher(method, count), undefined, own)
  return typeof r === 'string' ? emit(callNode(r, obj, ...(count < 0 ? [['[', ...args]] : args))) : r
}

/** `obj.method` read as a value: the method bound to the receiver. */
export function classMethodValue(obj, method, rest) {
  if (!classes() || isAccessorSlot(method) || !classesWith(method).length) return undefined
  const r = dispatch(obj, method, e => e.methods.has(method) ? e.methods.get(method) + BIND : null, (fn, recv) => emit(callNode(fn, recv)), rest, dispatcherName(method, 'read'), undefined, local)
  return typeof r === 'string' ? emit(callNode(r, obj)) : r
}

/** `obj.prop` through the class's getter `prop__get`, or `obj.prop = v` through
 *  its setter with `args = [v]`; `held` names a local already holding the receiver. */
export function classAccessor(obj, slot, args, rest, held) {
  if (!classes() || !classesWith(slot).length) return undefined
  const prop = slot.endsWith(ACCESSOR_GET) ? slot.slice(0, -ACCESSOR_GET.length) : slot.slice(0, -ACCESSOR_SET.length)
  const node = args.length ? ['=', ['.', obj, prop], args[0]] : ['.', obj, prop]
  const r = dispatch(obj, prop, e => e.methods.get(slot) ?? null, (fn, recv) => carried(node, callNode(fn, recv, ...args)), rest, dispatcherName(slot, 'call'), held)
  return typeof r === 'string' ? emit(callNode(r, held ?? obj, ...args)) : r
}

/** `'name' in o` for a class member `name` (a method or an accessor): true of
 *  every instance of a class with the member, as of a prototype's in JS. The
 *  test over the classes with it, folded where the summary names the
 *  receiver's classes; undefined when no class has the member. */
const memberHolders = (name) => classesWith(name).concat(classesWith(name + ACCESSOR_GET), classesWith(name + ACCESSOR_SET))
/** Whether some class has a member `name` (a method or an accessor). */
export const classHasMember = (name) => memberHolders(name).length > 0
export function classMemberIn(obj, name) {
  const holders = memberHolders(name)
  if (!holders.length) return undefined
  const known = receiverClass(obj)
  if (known && !known.nullable) {
    const has = known.entries.map(e => holders.includes(e))
    if (has.every(h => h === has[0])) return typed(['block', ['result', 'i32'], ['drop', asF64(emit(obj))], ['i32.const', has[0] ? 1 : 0]], 'i32')
  }
  const sids = [...new Set(holders.map(sidOf).filter(sid => sid != null))]
  if (!sids.length || notAnObject(obj)) return typed(['block', ['result', 'i32'], ['drop', asF64(emit(obj))], ['i32.const', 0]], 'i32')
  const t = temp('inm')
  return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, asF64(emit(obj))], isOneLayout(() => local(t), sids)], 'i32')
}

/** Where a read of `obj.name` that is only tested finds a class's method: `sids` the layouts of the classes with it,
 *  `every` where the receiver is an instance of one of them for certain, `alone` where no other receiver holds anything
 *  under the name, a missing one apart (`nullable`). Null where no class answers the read alone: none has the method or may be
 *  the receiver's, an own property may shadow it, an accessor shares the name. */
export function methodHolders(obj, name) {
  if (!classes() || isAccessorSlot(name) || inDispatcher() || typeof obj === 'string' && ctx.func.flatObjects?.has(obj)) return null
  const holders = classesWith(name)
  if (!holders.length || ctx.summary?.memberMayBeOwn(name) !== false || memberHolders(name).length > holders.length) return null
  const known = receiverClass(obj)
  if (known === null && (notAnObject(obj) || knownNonInstance(obj))) return null
  const having = known === null ? holders : known.entries.filter(e => holders.includes(e))
  return { sids: [...new Set(having.map(sidOf).filter(sid => sid != null))], nullable: known?.nullable !== false,
    alone: known !== null && known.entries.every(e => having.includes(e) || !ctx.schema.list[sidOf(e)]?.includes(name)),
    every: known !== null && !known.nullable && having.length === known.entries.length }
}

/** The classes that are `entry` or derive from it. */
const family = (entry) => [...classes().values()].filter(e => { for (let c = e; c; c = c.base ? classes().get(c.base) : null) if (c === entry) return true; return false })
/** The numbers a view's descriptor names an instance of `entry`, a class over a typed array, by. */
const viewClasses = (entry) => instanceIds(classes(), entry)

/** `a instanceof C`: the pointer carries the schema id of C or of a class deriving from C; the instance of a class over a
 *  typed array is a view whose descriptor names one of them (module/typedarray.js `$__class_of_view`). */
export function classInstanceof(a, brand) {
  const entry = classes()?.get(brand)
  if (entry?.typed) {
    const k = ctx.summary?.at(ctx.func.current).kindOfExpr(a), ids = viewClasses(entry)
    const known = k == null ? undefined : typedInstance(k, entry.typed, ids)
    if (known !== undefined) return typed(['block', ['result', 'i32'], ['drop', asF64(emit(a))], ['i32.const', known ? 1 : 0]], 'i32')
    ctx.module.include('typedarray')
    setLinkDemand('typedarray')
    inc('__class_of_view')
    const id = ['call', '$__class_of_view', ['i64.reinterpret_f64', asF64(storedValue(a))]]
    if (ids.length === 1) return typed(['i32.eq', id, ['i32.const', ids[0]]], 'i32')
    const t = tempI32('vcls')
    return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, id],
      ids.map(n => ['i32.eq', ['local.get', `$${t}`], ['i32.const', n]]).reduce((x, y) => ['i32.or', x, y])], 'i32')
  }
  if (entry?.nominal) {
    ctx.module.include('collection')
    ctx.module.include('string')
    inc('__is_object', '__dyn_get_any')
    const t = temp('inst')
    return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, asF64(emit(a))],
      ['if', ['result', 'i32'], ['call', '$__is_object', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
        ['then', ['i64.eq', ['call', '$__dyn_get_any', ['i64.reinterpret_f64', ['local.get', `$${t}`]], asI64(emit(['str', entry.nominal]))],
          ['i64.reinterpret_f64', ['f64.const', 1]]]],
        ['else', ['i32.const', 0]]]], 'i32')
  }
  const derives = (e) => { for (let c = e; c; c = c.base ? classes().get(c.base) : null) if (c === entry) return true; return false }
  const sids = entry ? family(entry).map(sidOf).filter(sid => sid != null) : []
  const t = temp('inst')
  const known = receiverClass(a)
  if (known && !known.nullable && known.entries.every(e => derives(e) === derives(known.entries[0])))
    return typed(['block', ['result', 'i32'], ['drop', asF64(emit(a))], ['i32.const', derives(known.entries[0]) ? 1 : 0]], 'i32')
  if (!sids.length || notAnObject(a)) return typed(['block', ['result', 'i32'], ['drop', asF64(emit(a))], ['i32.const', 0]], 'i32')
  return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, asF64(emit(a))], isOneLayout(() => local(t), sids)], 'i32')
}

/** `v instanceof R` for a constructor a variable or parameter holds (jzify): the
 *  host answers for one of the host's, as for a host global (module/web.js); a
 *  function of the program answers by its table entry, resolved once the table
 *  is whole (`__closure_instanceof`), as OrdinaryHasInstance does with its
 *  `prototype` (ECMA-262 7.3.22): a class's instance carries its layout or a
 *  deriving class's, a generator's object its mark (jzify/generators.js
 *  genMark), a typed array the element kind of the constructor `jz:typed`
 *  makes a function of; a function with no `prototype` (an arrow, a method,
 *  an async function) throws the TypeError for an object; any other function
 *  has no instance among the module's values (`new` of one calls it), and a
 *  primitive is no instance of any. A value that is no function throws. */
export function valueInstanceof(val, ctor) {
  const v = temp('viv'), c = temp('vic')
  const bits = (n) => ['i64.reinterpret_f64', ['local.get', `$${n}`]]
  ctx.core.stdlib.__closure_instanceof ??= () => closureInstanceof().wat
  ctx.core.stdlibDeps.__closure_instanceof ??= () => closureInstanceof().deps
  inc('__closure_instanceof', '__ptr_type', '__ptr_aux')
  let test = ['if', ['result', 'i32'], boxedPtrTypeEq(['local.get', `$${c}`], PTR.CLOSURE),
    ['then', ['call', '$__closure_instanceof', bits(v), bits(c)]],
    ['else', ['block', ['result', 'i32'], ['drop', throwCodeIR(ERR.INSTANCEOF_CALLABLE)], ['i32.const', 0]]]]
  if (ctx.transform.targetProfile.envImports) {
    setLinkDemand('external')
    inc('__ext_instanceof')
    test = ['if', ['result', 'i32'], boxedPtrTypeEq(['local.get', `$${c}`], PTR.EXTERNAL),
      ['then', ['call', '$__ext_instanceof', bits(v), bits(c)]], ['else', test]]
  }
  return typed(['block', ['result', 'i32'],
    ['local.set', `$${v}`, asF64(storedValue(val))],
    ['local.set', `$${c}`, asF64(emit(ctor))], test], 'i32')
}

// A generator factory's mark: the `__gen_mark` its body runs on the object it returns.
const genMarkOf = (body) => {
  const stmts = Array.isArray(body) && body[0] === '{}' && Array.isArray(body[1]) && body[1][0] === ';' ? body[1].slice(1) : []
  for (const st of stmts) {
    if (!Array.isArray(st) || st[0] !== '()' || st[1] !== '__gen_mark') continue
    const args = st.length > 3 ? st.slice(2) : Array.isArray(st[2]) && st[2][0] === ',' ? st[2].slice(1) : [st[2]]
    if (Array.isArray(args[1]) && args[1][0] === 'str') return args[1][1]
  }
  return null
}
// A class's method read as a value: the closure its binder makes, `(…a) =>
// m(self, …a)` (jzify/classes.js), whose function is the method's; null for
// any other body. The method is the value (ECMA-262 7.3.22 follows a bound
// function to its target): one with no `prototype`, or a generator's.
const boundMethod = (body) => {
  const value = trapValue(body)
  if (value !== undefined) return value?.[0] === 'str' ? ctx.funcs.map.get(value[1]) ?? null : null
  if (Array.isArray(body) && body[0] === '{}' && Array.isArray(body[1]) && body[1][0] === ';' && body[1].length === 2 && Array.isArray(body[1][1]) && body[1][1][0] === 'return') body = body[1][1][1]
  if (!Array.isArray(body) || body[0] !== '()' || typeof body[1] !== 'string') return null
  for (const e of classes()?.values() ?? []) for (const fn of e.methods.values()) if (fn === body[1]) return ctx.funcs.map.get(fn) ?? null
  return null
}
// The table's answers, realized once the table is whole (the WAT and its demand alike).
const closureInstanceof = () => {
  if (ctx.closure.instanceofArms) return ctx.closure.instanceofArms
  const tramp = T + 'tramp_', byFactory = new Map(), arms = [], deps = new Set()
  for (const e of classes()?.values() ?? []) if (!e.nominal) byFactory.set(e.factory, e)
  const bodies = new Map((ctx.closure.bodies ?? []).map(b => [b.name, b.body]))
  const schema = (sid) => `(i64.eq (i64.and (local.get $v) (i64.const ${OBJECT_SCHEMA_HI_MASK})) (i64.const ${objectSchemaGuardHex(sid)}))`
  const start = dataLen()
  let noProto = null
  ;(ctx.closure.table ?? []).forEach((name, idx) => {
    const top = name.startsWith(tramp), fn = top ? name.slice(tramp.length) : name
    const e = byFactory.get(fn), typedName = fn.startsWith('jz_typed$__') ? fn.slice(11) : null
    let test = null
    if (e?.typed) {
      deps.add('__class_of_view')
      test = viewClasses(e).map(id => `(i32.eq (call $__class_of_view (local.get $v)) (i32.const ${id}))`).reduce((a, b) => `(i32.or ${a} ${b})`)
    } else if (e) {
      const sids = family(e).map(sidOf).filter(sid => sid != null)
      test = sids.length ? sids.map(schema).reduce((a, b) => `(i32.or ${a} ${b})`) : '(i32.const 0)'
    } else if (typedName && TYPED_CTORS.has(typedName))
      test = `(if (result i32) (i32.and (f64.ne (f64.reinterpret_i64 (local.get $v)) (f64.reinterpret_i64 (local.get $v)))
          (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.TYPED})))
        (then (i32.eq (i32.and (call $__ptr_aux (local.get $v)) (i32.const ${~TYPED_ELEM_VIEW_FLAG})) (i32.const ${encodeTypedElemAux(typedName, false)})))
        (else (i32.const 0)))`
    else {
      const own = top ? ctx.funcs.map.get(fn)?.body : bodies.get(name), method = top ? null : boundMethod(own)
      const mark = genMarkOf(method ? method.body : own)
      if (mark) {
        deps.add('__is_object').add('__dyn_get_any')
        test = `(if (result i32) (call $__is_object (local.get $v))
        (then (i64.eq (call $__dyn_get_any (local.get $v) (i64.reinterpret_f64 ${print(ctx.core.emit['str'](mark))})) (i64.const ${ONE_BITS})))
        (else (i32.const 0)))`
      } else if (method && !ctx.transform.openMembers || (top ? ctx.funcs.noProto.has(fn) : ctx.closure.noProto?.has(idx))) {
        // (in the open model a function that reads its receiver may be a constructor's: std/open.js `__o_has` has asked its prototype)
        ctx.runtime.throws = true
        noProto ??= ctx.core.throwCode(ERR.INSTANCEOF_PROTOTYPE)
        deps.add('__is_object').add(noProto)
        test = `(if (result i32) (call $__is_object (local.get $v)) (then (call $${noProto}) (unreachable)) (else (i32.const 0)))`
      }
    }
    if (test) arms.push(`(if (i32.eq (local.get $i) (i32.const ${idx})) (then (return ${test})))`)
  })
  if (dataLen() > start) ctx.runtime.reclaimSpans.push({ fn: '$__closure_instanceof', start, end: dataLen() })
  return ctx.closure.instanceofArms = { deps: [...deps], wat: `(func $__closure_instanceof (param $v i64) (param $c i64) (result i32) (local $i i32)
    (local.set $i (i32.wrap_i64 (i64.and (i64.shr_u (local.get $c) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))))
    ${arms.join('\n    ')}
    (i32.const 0))` }
}

/** `['__own', r, ['str', prop], brand]`: whether `r` carries an own property `prop` where the
 *  summary admits one stored under that name (the class contract); false
 *  otherwise, folding the probe away. Shared with the ToPrimitive prelude.
 *  With `brand`, `r` is an instance of that class: where its pointer carries
 *  the class's layout, the own property is the layout's field of the name,
 *  read in place, or, where the layout holds none, one outside it, which an
 *  object with no properties outside its layout holds nowhere; any other
 *  layout (a class deriving from it) asks the generic lookup, and so does an
 *  instance of a class over a typed array, which has none. */
function defineOwnProbe() {
  ctx.core.emit.__own = (r, propLit, brand) => {
    const typedClass = brand != null && classes().get(brand)?.typed != null
    if (!(typedClass ? ctx.summary.memberMayBeOwnOn(propLit[1], VAL.TYPED) : ctx.summary.memberMayBeOwn(propLit[1]))) return typed(['i32.const', 0], 'i32')
    inc('__dyn_get_expr', '__ptr_type')
    const probe = (v) => typed(['i32.eqz', isUndef(['f64.reinterpret_i64', ['call', '$__dyn_get_expr', ['i64.reinterpret_f64', v], asI64(emit(propLit))]])], 'i32')
    const sid = brand == null ? null : ctx.schema.sidOfBrand(brand), keys = sid == null ? null : ctx.schema.list[sid]
    if (!keys || ctx.types.anyDelete || ctx.transform.dynamicAccessorNames?.has(propLit[1]) || keys.includes(propLit[1] + ACCESSOR_GET)) return probe(asF64(emit(r)))
    const t = temp('own'), slot = keys.indexOf(propLit[1])
    const inLayout = slot >= 0
      ? ctx.schema.slotBits(sid, propLit[1]) ? ['i32.const', 1] : ['i32.eqz', isUndef(typed(ctx.abi.object.ops.load(ptrOffsetIR(local(t), VAL.OBJECT), slot), 'f64'))]
      : ['if', ['result', 'i32'], noOwnProps(t), ['then', ['i32.const', 0]], ['else', probe(local(t))]]
    return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, asF64(emit(r))],
      ['if', ['result', 'i32'], tagEq(t, sid), ['then', inLayout], ['else', probe(local(t))]]], 'i32')
  }
}

// A dispatcher: one function per member the program accesses on receivers
// the summary cannot name, so every such site is one call and the schema-id
// compares exist once per member rather than once per site.
const DISPATCH = CLASS_T + 'dispatch' + CLASS_T
/** Whether the function `name` is a dispatcher: it hands on what it is handed, and stays where a call names no class. */
export const isDispatcher = (name) => name.startsWith(DISPATCH)
const dispatcherName = (key, use) => DISPATCH + keyName(key) + (use === 'call' ? '' : CLASS_T + use)
/** The dispatcher of a member's calls with `count` arguments, taken each in a parameter, or in one array (-1, a
 *  spread among them). How many there are is part of the call: a rest parameter, a builtin's method and a host's
 *  function read a missing one apart from one that is undefined. */
const callDispatcher = (key, count) => DISPATCH + keyName(key) + CLASS_T + (count < 0 ? 'spread' : count)
/** Whether the function being emitted is a dispatcher (its signature says so): class dispatch is off inside it. */
const inDispatcher = () => !!ctx.func?.current?.dispatcher

/**
 * Synthesize the dispatchers as prepared functions before the summary runs
 * (compile/index.js): for a member `m` the program calls, reads or stores on
 * some receiver, a function of the receiver and the arguments that tests
 * `r instanceof C` for each class with the member, most derived first, and
 * calls the class's function; any other receiver takes the access as it is,
 * with class dispatch off. An own property stored under the member's name
 * is probed first, in each class's test by the class's layout (the class
 * contract, jzify/classes.js).
 */
export function synthesizeClassDispatchers() {
  if (!classes()?.size) return
  const { called, read, written, passed } = memberUses()
  const byName = new Map()
  for (const f of ctx.funcs.list) byName.set(f.name, f)
  const depth = (e) => { let d = 0; for (let c = e; c.base; c = classes().get(c.base)) d++; return d }
  const entries = [...classes().values()].sort((a, b) => depth(b) - depth(a))   // most derived first
  const keys = new Set()
  for (const e of entries) for (const k of e.methods.keys()) keys.add(k)
  const R = CLASS_T + 'r', A = (i) => CLASS_T + 'a' + i
  const params = (n) => Array.from({ length: n }, (_, i) => A(i))
  defineOwnProbe()
  // `arm(e)`: the access through class e's member, null where e has none
  const define = (name, arity, arm, fallback, prop) => {
    if (byName.has(name)) return
    // (an accessor a derived class installs on the instance, jzify/classes.js recordAccessor, is an
    // own property of the name too, under the slot of each half)
    const own1 = (key, brand) => brand ? ['__own', R, ['str', key], brand] : ['__own', R, ['str', key]]
    const owns = (brand) => ctx.transform.dynamicAccessorNames?.has(prop)
      ? ['||', ['||', own1(prop, brand), own1(prop + ACCESSOR_GET, brand)], own1(prop + ACCESSOR_SET, brand)] : own1(prop, brand)
    // each class's own property of the name first, by its layout, an instance owning one taking the
    // access as it is, as a receiver of no class does: one copy of it, after the tests (the size tier
    // asks the generic lookup once, before the tests: one probe, not one a class)
    // (a class without the member whose base has it, a field of the name declared in its place, takes the
    // access as it is: it is an instance of the base too)
    const inherits = (e) => { for (let c = classes().get(e.base); c; c = classes().get(c.base)) if (arm(c) != null) return true; return false }
    const arms = entries.filter(e => arm(e) != null || inherits(e))
    let stmts
    if (ctx.transform.optimize?.leanRuntime) stmts = [['if', owns(), ['return', fallback]],
      ...arms.map(e => ['if', ['instanceof', R, e.brand], ['return', arm(e) ?? fallback]]), ['return', fallback]]
    else {
      let chain = null
      for (let i = arms.length - 1; i >= 0; i--) {
        const e = arms[i], own = arm(e) == null ? ['return', fallback] : ['if', ['!', owns(e.brand)], ['return', arm(e)]]
        chain = chain ? ['if', ['instanceof', R, e.brand], own, chain] : ['if', ['instanceof', R, e.brand], own]
      }
      stmts = [...(chain ? [chain] : []), ['return', fallback]]
    }
    const body = ['{}', [';', ...stmts]]
    const func = createFunction(name, body, { params: [R, ...params(arity)].map(name => ({ name, type: 'f64' })), results: ['f64'], dispatcher: true, ofClasses: true })
    ctx.funcs.list.push(func); byName.set(name, func)
  }
  // A read of a name is a class's getter or its method bound, whichever the
  // class has (its own descriptor replaces an inherited one, jzify/classes.js):
  // one dispatcher of a read answers both, so a receiver of a class with the
  // method reads it where a class elsewhere has a getter of the name, and one
  // of a class with the getter where another has the method.
  const readOf = (prop) => (e) => e.methods.has(prop + ACCESSOR_GET) ? callNode(e.methods.get(prop + ACCESSOR_GET), R)
    : e.methods.has(prop) ? callNode(e.methods.get(prop) + BIND, R) : null
  const of = (key, call) => (e) => e.methods.has(key) ? call(e.methods.get(key)) : null
  // A call of a name is a class's method, or what its getter answers called on the receiver: one
  // dispatcher of the call answers both, whether or not any class has the method (a name every
  // class answers through a getter is called through it all the same).
  const callOf = (key) => {
    for (const count of passed.get(key)) {
      const args = count < 0 ? [['...', A(0)]] : params(count)
      define(callDispatcher(key, count), Math.abs(count), (e) => e.methods.has(key) ? callNode(e.methods.get(key), R, ...args)
        : e.methods.has(key + ACCESSOR_GET) ? callNode(['.', callNode(e.methods.get(key + ACCESSOR_GET), R), 'call'], R, ...args) : null,
        callNode(['.', R, key], ...args), key)
    }
  }
  for (const key of keys) {
    const isGet = key.endsWith(ACCESSOR_GET), isSet = key.endsWith(ACCESSOR_SET)
    const prop = isGet ? key.slice(0, -ACCESSOR_GET.length) : isSet ? key.slice(0, -ACCESSOR_SET.length) : key
    if (isGet) {
      if (read.has(prop)) define(dispatcherName(key, 'call'), 0, readOf(prop), ['.', R, prop], prop)
      if (called.has(prop)) callOf(prop)
      continue
    }
    if (isSet) { if (written.has(prop)) define(dispatcherName(key, 'call'), 1, of(key, fn => callNode(fn, R, A(0))), ['=', ['.', R, prop], A(0)], prop); continue }
    if (called.has(key)) callOf(key)
    if (read.has(key)) define(dispatcherName(key, 'read'), 0, readOf(key), ['.', R, key], key)
  }
}

/** The dispatchers made again, over the classes there are now (plan/maker-copies.js): an arm for each. */
export function remakeClassDispatchers() {
  const { funcs } = ctx, made = (f) => f.sig?.ofClasses === true
  for (const f of funcs.list) if (made(f)) { funcs.map.delete(f.name); funcs.names.delete(f.name) }
  funcs.list = funcs.list.filter(f => !made(f))
  synthesizeClassDispatchers()
  for (const f of funcs.list) if (made(f)) { funcs.map.set(f.name, f); funcs.names.add(f.name) }
}

/**
 * A class the entry exports (an export naming a class's factory) reaches a JS
 * host as a constructor of handles on the module's instances (interop.js,
 * `jz:class`); a class deriving from one that it does not export, as a
 * prototype of its own for its instances the host is handed. Each member a
 * class defines anew (none of its base's does the same) is an export of its
 * own, synthesized before the dispatchers: a function of the receiver and the
 * arguments that tests `r instanceof C`, under which the access is the class's
 * function (flow-types.js refines the receiver to C's layout) while the
 * summary calls each class's member with its own receiver. A static of an
 * exported class is a function of the arguments that reads or calls it on the
 * class. A private member (`#x`) stays inside. Each export is named
 * `⟨tag⟩<letter><key>`: a member (m method, g getter, s setter) or a static (M
 * method, V and W a field's read and write, G getter, S setter); the tag is
 * the class's export, or its brand where the host only holds its instances.
 */
export function synthesizeClassExports() {
  ctx.transform.hostClasses = null
  if (!classes()?.size || !ctx.transform.targetProfile.envImports) return
  const byFactory = new Map(), byName = new Map(), pubOf = new Map()
  for (const e of classes().values()) if (!e.nominal && !e.typed) byFactory.set(e.factory, e)
  for (const f of ctx.funcs.list) byName.set(f.name, f)
  for (const pub of Object.keys(ctx.funcs.exports)) {
    const v = ctx.funcs.exports[pub], e = byFactory.get(v === true ? pub : v)
    if (e && !pubOf.has(e.brand)) pubOf.set(e.brand, pub)
  }
  if (!pubOf.size) return
  // a class the host holds: one the entry exports, or one deriving from such
  const held = (e) => { for (let c = e; c; c = c.base ? classes().get(c.base) : null) if (pubOf.has(c.brand)) return true; return false }
  const R = CLASS_T + 'r', A = (i) => CLASS_T + 'a' + i
  // the parameters a function of `fn`'s takes past its first `skip`: its arguments, the last a rest where fn has one
  const paramsOf = (fn, skip) => {
    const f = byName.get(fn)
    if (!f) return { names: [A(0)], rest: A(0) }
    const n = f.sig.params.length - skip, names = Array.from({ length: Math.max(0, n) }, (_, i) => A(i))
    return { names, rest: f.rest != null && n > 0 ? names[n - 1] : null }
  }
  const argsOf = (p) => p.names.map(a => a === p.rest ? ['...', a] : a)
  const hosted = []
  for (const e of classes().values()) {
    if (e.nominal || !held(e)) continue
    const pub = pubOf.get(e.brand) ?? null, base = e.base ? classes().get(e.base) : null
    const entry = { pub, brand: e.brand, name: e.name, base: base && held(base) ? base.brand : null, members: [], statics: [] }
    const tag = pub ?? e.brand
    const define = (into, key, kind, names, rest, access) => {
      const name = CLASS_T + tag + CLASS_T + kind + key
      if (byName.has(name)) return
      const params = names.map(n => ({ name: n, type: 'f64' }))
      const func = createFunction(name, ['{}', [';', access]], { params, results: ['f64'] }, false, null, rest)
      ctx.funcs.list.push(func); byName.set(name, func)
      // an ABI export: the host takes it onto the class (interop.js hostClasses)
      ctx.funcs.exports['__jz_' + name.slice(CLASS_T.length)] = name
      into.push([key, kind])
    }
    const guarded = (access) => ['if', ['instanceof', R, e.brand], ['return', access]]
    for (const [key, fn] of e.methods) {
      if (key === 'constructor' || isPrivate(key) || key.startsWith(CLASS_T)) continue
      // a member the base the host holds resolves to the same function is the base's
      if (entry.base && base.methods.get(key) === fn) continue
      if (key.endsWith(ACCESSOR_GET)) { const prop = key.slice(0, -ACCESSOR_GET.length); if (!isPrivate(prop)) define(entry.members, prop, 'g', [R], null, guarded(['.', R, prop])); continue }
      if (key.endsWith(ACCESSOR_SET)) { const prop = key.slice(0, -ACCESSOR_SET.length); if (!isPrivate(prop)) define(entry.members, prop, 's', [R, A(0)], null, guarded(['=', ['.', R, prop], A(0)])); continue }
      const p = paramsOf(fn, 1)
      define(entry.members, key, 'm', [R, ...p.names], p.rest, guarded(callNode(['.', R, key], ...argsOf(p))))
    }
    // a field reads (V) and writes (W) on the class, a getter (G) and a setter (S) run the class's own
    if (pub != null) for (const [key, kind] of e.statics ?? []) {
      if (isPrivate(key)) continue
      if (kind === 'field') {
        define(entry.statics, key, 'V', [], null, ['return', ['.', e.factory, key]])
        define(entry.statics, key, 'W', [A(0)], null, ['=', ['.', e.factory, key], A(0)])
      } else if (kind === 'get') define(entry.statics, key, 'G', [], null, ['return', ['()', ['.', e.factory, key + ACCESSOR_GET], null]])
      else if (kind === 'set') define(entry.statics, key, 'S', [A(0)], null, callNode(['.', e.factory, key + ACCESSOR_SET], A(0)))
      else {
        const p = paramsOf(e.factory + '$' + key, 0)
        define(entry.statics, key, 'M', p.names, p.rest, ['return', callNode(['.', e.factory, key], ...argsOf(p))])
      }
    }
    hosted.push(entry)
  }
  ctx.transform.hostClasses = hosted
}

/** `jz:class`, what the host builds each class it holds from: its export (null
 *  for a class it only holds instances of), name, the tag its member exports
 *  carry, layout, the position of its base in the table, and the members' and
 *  statics' `[key, letter]`. Null when the entry exports no class. */
export function hostClassTable() {
  const hosted = ctx.transform.hostClasses
  if (!hosted) return null
  const at = new Map(hosted.map((h, i) => [h.brand, i]))
  return hosted.map(h => ({ name: h.pub, cls: /^[A-Za-z_$][\w$]*$/.test(h.name) ? h.name : h.pub ?? 'Object',
    tag: h.pub ?? h.brand, sid: sidOf(classes().get(h.brand)), base: h.base ? at.get(h.base) ?? null : null, members: h.members, statics: h.statics }))
}

/**
 * The class functions a member access reaches, by the member's name and the
 * access's position (`called`, `read`, `written`): the member's dispatcher,
 * and each dispatcher's targets through it; `coerced`, what a conversion calls
 * with no access written out. A class function a resolved site calls is
 * reached as any direct callee. Null where the program has no class.
 */
export function classMemberTargets() {
  if (!classes()?.size) return null
  const called = new Map(), read = new Map(), written = new Map(), coerced = []
  const to = (map, prop, fns) => { const l = map.get(prop); if (l) l.push(...fns); else map.set(prop, fns) }
  for (const entry of classes().values()) for (const [m, fn] of entry.methods) {
    // ToPrimitive reaches toString/valueOf through coercion, never a call site
    if (m === 'toString' || m === 'valueOf') coerced.push(fn)
    if (m.endsWith(ACCESSOR_GET)) {
      const prop = m.slice(0, -ACCESSOR_GET.length)
      to(read, prop, [fn, dispatcherName(m, 'call')])
      // (a call of the member reads it too: the call's dispatcher runs the getter, which it reaches, and calls what it answers)
      to(called, prop, [])
    }
    else if (m.endsWith(ACCESSOR_SET)) to(written, m.slice(0, -ACCESSOR_SET.length), [fn, dispatcherName(m, 'call')])
    else { to(called, m, [fn]); to(read, m, [fn, fn + BIND, dispatcherName(m, 'read')]) }
  }
  return { called, read, written, coerced }
}

/** The class functions the member uses `uses` (src/member-uses.js) reach through `targets`. */
export function classFunctionsOf(uses, targets) {
  const out = []
  for (const m of uses.called) { const l = targets.called.get(m); if (l) { out.push(...l); for (const count of uses.passed.get(m)) out.push(callDispatcher(m, count)) } }
  for (const m of uses.read) { const l = targets.read.get(m); if (l) out.push(...l) }
  for (const m of uses.written) { const l = targets.written.get(m); if (l) out.push(...l) }
  return out
}

/** Every class function a member access of the program, wherever it stands, or a conversion reaches. */
export function classRootNames() {
  const targets = classMemberTargets()
  return targets ? [...targets.coerced, ...classFunctionsOf(memberUses(), targets)] : []
}
