/** Read-only summary queries. This module has no access to solver transfers.
 *
 * A parameter assigned anywhere, including by a closure, cannot supply its incoming hull to another
 * call.
 */
import { ACCESSOR_GET, ACCESSOR_SET, BIND, COMPOUND_OPS, EXACT_MATH, STATIC_BASE, isBrand, isPrivate, schemaKey, isArrayIndexKey, isSpread, siteArgs, spreadExclusions } from '../ast.js'
import { ctorFromElemAux, intElemSpan, TYPED_ELEM_VIEW_FLAG, TYPED_ELEM_ANY_VIEW_FLAG } from '../../layout.js'
import { ATOMICS_VALUE_OPS, builtinCalleeVal, methodValType } from '../kind-traits.js'
import { VAL } from '../reps.js'
import { isStartLoop } from '../function.js'
import { typedElementKey } from '../typed-provenance.js'
import { NONE_CONTRACT, readContract } from './contract.js'
import { SPAN_BINARY, spanBinary } from './span.js'
import { nrWord } from './num-range.js'
import { ITER_RECORD_KEYS } from '../std/iter-helpers.js'

import {
  K, kind, tagOf, paramOf, isNullable, hasTag, join, valOf, valBesidePresence, kindOfVal, core, UNKNOWN,
  ANY, NUMBER, STRING, BOOL, BIGINT, NULLISH, orAbsent, plus, arith, typedStore, typedAux, typedCtorsOf, typedElemKind, typedMethodKind, logicalMask, selectKind, lengthTop,
  typedMade, DATA_VIEW, isCount, ARRAY_METHODS, FUNCTION_MEMBERS, OBJECT_PROTO_METHODS, objectProtoResult, refusesMethod, NUMBER_OPS, BOOL_OPS, bitOf, TAGS, NULL_BITS, outsideKind, emptySpreadKind, primArray, UNION_TAGS, builtinUnion, unionPart, primitiveLacks, ABSENT, canonicalNumeric, keyKind, OWNERS, BUILTIN_OWNERS, mayOwn, mayOwnHere, mayName, unknownKind } from './kind.js'
const NO_LITERALS = new Set()
// The names the keys that are no Number and no text spell.
const ATOM_KEYS = ['undefined', 'null', 'true', 'false']
// Names every object has from its prototype: a read of one is never undefined.
const INHERITED = new Set(['constructor', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toString', 'toLocaleString', 'valueOf',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__', '__proto__', 'length'])

/** `view` answering in a rewritten body's names: `orig(e)` is the expression as the summary saw it (a copy's binding
 *  holds what the binding it copies holds on some pass), and `number(e)`, where given, says what the reader itself
 *  holds to a Number. */
export const viewThrough = (view, orig, number = null) => ({
  kindOfExpr: e => number !== null && number(e) ? NUMBER : view?.kindOfExpr(orig(e)) ?? 0,
  shapesOfExpr: e => view?.shapesOfExpr(orig(e)) ?? null, sitesOfExpr: e => view?.sitesOfExpr(orig(e)) ?? null,
  typedPayloadCtorOfExpr: e => view?.typedPayloadCtorOfExpr(orig(e)) ?? null, fixedLenOfExpr: e => view?.fixedLenOfExpr(orig(e)) ?? null, keptLenOf: e => view?.keptLenOf(orig(e)) ?? null,
  arrayDenseOfExpr: e => view?.arrayDenseOfExpr(orig(e)) ?? false, arrayCellOf: e => view?.arrayCellOf(orig(e)) ?? null,
  layoutSlot: (sid, p) => view.layoutSlot(sid, p), layoutMember: (sid, p) => view.layoutMember(sid, p),
  layoutSide: (sid, p) => view.layoutSide(sid, p), elemOfKind: k => view.elemOfKind(k),
})

export function summaryQueries(facts, internal = false) {
  const { byProp, membersByName, kinds, incoming, internalIncoming, fields, slotLits, results, receivers, closures, closuresByBody, declared, parent, nameKeys, forwards, siteResults, madeAt,
    scopeOfSig, scopeOfBody, scopeOfParams, cellUp, elems, ownElems, elemNums, elemShapes, tuples, lens, stores, built, grown, short, unknown, builtLens, lengthsRead, presentReads, builtReads, presentStores, indexKeys, risingKeys, steadyStores, spreadSources, paramRanges, cellProps, cellWild, cellNumeric, hostArrays, retainedArrays, closureSets, closureSetIds, cells, jsonKinds, unions, shapeUnions,
    schemas, layouts, sitesByLayout, foldedLayouts, objectKinds, methods, sidByKey, funcNames, imports, numeric, strung, computed, asked, elemsOf, ownNames, ownCalled, wildCells, lostCells, causedErrors, typedReadPresent: solverTypedReadPresent, typedLengths, scalarValues, scalarFields, typedProps, typedPropsByAux, openSchemas, indexedSchemas,
    sideProps, sideWild, wildStore, keyedCells, cellShapes, cellLostObject, shapeCells, closureProps, closureWild, escaped, iterSites, reached, defaultRuns, boolKeys, storeBits, paramKeys, fnAssigned, mixed, exitJoins, hulls, indexBounds, strayProps, propArrays, mapKeys, heldKeys, absentStored, recast } = facts
  // The solver owns union-find compression; querying a root never writes it.
  const cell = id => { while (cellUp[id] !== id) id = cellUp[id]; return id }
  const MIXABLE_TAGS = bitOf(K.HASH) | bitOf(K.OBJECT) | bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT) | bitOf(K.TYPED)
  const PRIM_BITS = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT)
  const dictOrObject = k => paramOf(k) !== UNKNOWN && hasTag(k, K.HASH) && tagOf(k) === K.ANY && (k & TAGS & ~NULL_BITS & ~MIXABLE_TAGS) === 0
  const celled = k => (tagOf(k) === K.ARRAY || tagOf(k) === K.MAP || tagOf(k) === K.HASH || tagOf(k) === K.SET || dictOrObject(k)) && paramOf(k) !== UNKNOWN
  // A primitive beside an array (index.js `primArray`) holds the array's cell:
  // its reads stay ANY here, but its cell is canonical and reaches what it holds.
  const holdsCell = k => celled(k) || primArray(k)
  const canon = k => holdsCell(k) ? (k & ~UNKNOWN) | cell(paramOf(k)) : k
  const elemOf = k => celled(k) ? elems[cell(paramOf(k))] : ANY
  const keysOf = k => celled(k) ? mapKeys?.get(cell(paramOf(k))) ?? K.NONE : ANY
  // The length of the array a value holds, where no array it can be changes
  // length (index.js `lens`): the literals' count, every stored index under it.
  const fixedLen = k => {
    if (tagOf(core(k)) !== K.ARRAY || paramOf(k) === UNKNOWN) return null
    const c = cell(paramOf(k)), n = lens[c]
    return n >= 0 && !(stores.get(c) >= n) ? n : null
  }
  // The array cells a Map's or a Set's key may be (`anyKey`: one whose kind names
  // arrays of no cell): the collections hash an array by its address
  // (module/collection.js `__map_hash`).
  let keyCells = null, anyKey = false
  const arrayKeyCells = () => {
    if (keyCells) return keyCells
    keyCells = new Set()
    const note = kk => {
      if (kk == null || !hasTag(kk, K.ARRAY)) return
      if (tagOf(kk) === K.ARRAY && paramOf(kk) !== UNKNOWN) keyCells.add(cell(paramOf(kk)))
      else anyKey = true
    }
    for (const kk of mapKeys?.values() ?? []) note(kk)
    for (const ks of heldKeys?.values() ?? []) for (const kk of ks) note(kk)
    return keyCells
  }
  const NO_SLOTS = []
  const slots = sid => fields[sid] ?? NO_SLOTS   // a schema never stored to has every slot at NONE
  const slotKind = (sid, i) => fields[sid]?.[i] ?? K.NONE
  const SET_BASE = 1 << 15
  const singles = []   // the same immutable one-member lists used throughout this query view
  const membersOf = id => id >= SET_BASE ? closureSets[id - SET_BASE] : singles[id] ?? (singles[id] = [id])
  // A shape set (index.js unionShapes) shares the closure sets' records.
  const shapesOf = membersOf
  // The set of the construction sites a guard leaves of a binding's (`hold`): interned
  // beside the solver's sets, whose work is done. A pair it is one of, no join named: unknown.
  let heldSets = null
  const siteSet = sites => {
    if (sites.length === 1) return sites[0]
    const key = sites.join(',')
    let id = (heldSets ??= new Map()).get(key)
    if (id === undefined) heldSets.set(key, id = SET_BASE + closureSets.length < UNKNOWN ? SET_BASE + closureSets.push(sites) - 1 : UNKNOWN)
    return id
  }
  /** The one shape of an object kind, or UNKNOWN for a set or an unknown shape. */
  const sidOf = k => tagOf(k) === K.OBJECT && paramOf(k) < SET_BASE ? paramOf(k) : UNKNOWN
  /** Project construction identities to a layout; sets retain a layout only when all agree. */
  const layoutOf = k => {
    if (tagOf(k) !== K.OBJECT || paramOf(k) === UNKNOWN) return UNKNOWN
    if (paramOf(k) < SET_BASE) return layouts[paramOf(k)]
    let layout = UNKNOWN
    for (const sid of shapesOf(paramOf(k))) {
      if (layout !== UNKNOWN && layout !== layouts[sid]) return UNKNOWN
      layout = layouts[sid]
    }
    return layout
  }
  const NO_BOUNDS = new Map()
  const pub = k => internal ? k : tagOf(k) === K.OBJECT ? (k & ~UNKNOWN) | layoutOf(k) : tagOf(k) === K.TYPED ? (k & ~UNKNOWN) | typedAux(k) : k
  // An iterator record the solver minted (index.js iterSite): its site, or its layout once folded.
  const iterRecord = sid => iterSites?.has(sid) || iterSites?.has(layouts[sid])
  const publicSid = k => internal ? sidOf(k) : layoutOf(k)
  // Two closures (or two shapes) joined are the set the solver interned for
  // the pair (index.js unionClosures/unionShapes): a query joins the same pair
  // through that record, never minting one. A pair the solver never joined is unknown.
  // A dictionary or a shape beside primitives keeps its cell beside a kind that
  // holds no object (the solver's merge, whose objects the cell names): bottom,
  // a primitive, a nullish value.
  const merge = (a, b) => {
    a = canon(a); b = canon(b)
    if ((tagOf(a) === K.CLOSURE || tagOf(a) === K.OBJECT) && tagOf(a) === tagOf(b) && paramOf(a) !== UNKNOWN && paramOf(b) !== UNKNOWN && paramOf(a) !== paramOf(b)) {
      const id = (tagOf(a) === K.CLOSURE ? unions : shapeUnions).get(paramOf(a) * 65536 + paramOf(b))
      if (id !== undefined && id !== UNKNOWN) { a = (a & ~UNKNOWN) | id; b = (b & ~UNKNOWN) | id }
    }
    if (dictOrObject(a) && ((b & TAGS & ~PRIM_BITS & ~NULL_BITS) === 0 || dictOrObject(b) && paramOf(a) === paramOf(b))) return a | (b & TAGS)
    if (dictOrObject(b) && (a & TAGS & ~PRIM_BITS & ~NULL_BITS) === 0) return b | (a & TAGS)
    return join(a, b)
  }
  // A closure's own property, joined, for a derived class, with what its base
  // holds under the name (the solver's closureMemberProp).
  const closureMemberProp = (id, prop, depth = 0) => {
    const own = closureProps.get(id)
    let k = merge(own?.get(prop) ?? K.NONE, closureWild.get(id) ?? K.NONE)
    const base = prop === STATIC_BASE || isPrivate(prop) ? undefined : own?.get(STATIC_BASE)
    if (base === undefined) return k
    if (tagOf(base) !== K.CLOSURE || paramOf(base) === UNKNOWN || depth > 64) return merge(k, ANY)
    for (const b of membersOf(paramOf(base))) k = merge(k, escaped.has(b) ? ANY : closureMemberProp(b, prop, depth + 1))
    return k
  }
  // The accessor a function's table names, or its base's (the solver's closureAccessor).
  const closureAccessor = (id, slot, depth = 0) => {
    const own = closureProps.get(id), base = own?.get(STATIC_BASE), held = own?.get(slot) ?? K.NONE
    if (held !== K.NONE) return tagOf(core(held)) === K.NONE ? K.NONE : held
    let k = K.NONE
    if (base !== undefined && tagOf(base) === K.CLOSURE && paramOf(base) !== UNKNOWN && depth <= 64) for (const b of membersOf(paramOf(base))) if (!escaped.has(b)) k = merge(k, closureAccessor(b, slot, depth + 1))
    return k
  }
  // The one named function a function's own property holds (a class's
  // static, a parser's table): every store into it the solver saw stored
  // that function, through the function's name, an alias, a parameter or a
  // computed key, and the function reached no code that may store another
  // (closureProps, closureWild, escaped). A derived class's name it never
  // stores itself holds what its base's does (jzify/classes.js STATIC_BASE).
  // Null where it may hold anything else.
  const propFunction = (fn, prop, depth = 0) => {
    if (escaped.has(fn)) return null
    const props = closureProps.get(fn), own = props?.get(prop), wild = closureWild.get(fn) ?? K.NONE
    if (own === undefined) {
      const base = prop === STATIC_BASE || isPrivate(prop) || wild !== K.NONE || depth > 64 ? undefined : props?.get(STATIC_BASE)
      if (base === undefined || tagOf(base) !== K.CLOSURE || paramOf(base) === UNKNOWN || base !== kind(K.CLOSURE, paramOf(base))) return null
      const bases = membersOf(paramOf(base))
      return bases.length === 1 && typeof bases[0] === 'string' ? propFunction(bases[0], prop, depth + 1) : null
    }
    const k = merge(own, wild)
    if (tagOf(k) !== K.CLOSURE || paramOf(k) === UNKNOWN || k !== kind(K.CLOSURE, paramOf(k))) return null
    const members = membersOf(paramOf(k))
    return members.length === 1 && typeof members[0] === 'string' ? members[0] : null
  }
  // A callable's result away from a call site: a forwarded argument's result is unknown here.
  const resultOfId = (id) => join(results.get(id) ?? K.NONE, forwards.get(id)?.size ? ANY : K.NONE)
  const closureResult = id => {
    let result = K.NONE
    for (const member of membersOf(id)) result = merge(result, canon(resultOfId(member)))
    return result
  }
  const getsHere = (c, prop) => cellProps.get(c)?.has(getterOf(prop)) === true   // (an accessor's half kept in a cell: the solver's)
  const propOf = (arr, prop) => { const c = cell(paramOf(arr)); if (getsHere(c, prop)) return ANY; return merge(merge(isArrayIndexKey(prop) ? elemOf(arr) : cellProps.get(c)?.get(prop) ?? K.NONE, String(+prop) === prop ? cellNumeric.get(c) ?? K.NONE : K.NONE), cellWild.get(c) ?? K.NONE) }
  const numericPropsOf = (arr, own = false) => { const c = cell(paramOf(arr)); if (!own && hostArrays.has(c) && retainedArrays.has(c)) return ANY; let k = merge(cellNumeric.get(c) ?? K.NONE, cellWild.get(c) ?? K.NONE); for (const [name, pk] of cellProps.get(c) ?? []) if (String(+name) === name) k = merge(k, pk); return k }
  const anyPropOf = arr => { const c = cell(paramOf(arr)); let k = merge(merge(elemOf(arr), cellNumeric.get(c) ?? K.NONE), cellWild.get(c) ?? K.NONE); for (const pk of cellProps.get(c)?.values() ?? []) k = merge(k, pk); return k }
  // A keyed dictionary's entry by name: the solver's hashPropOf.
  const hashPropOf = (h, prop) => { const c = cell(paramOf(h)); if (getsHere(c, prop)) return ANY; if (!keyedCells.has(c)) return elemOf(h); return join(cellProps.get(c)?.get(prop) ?? K.NONE, cellWild.get(c) ?? K.NONE) }
  // Solver bottom means an index has no evidence, not that an emitted read is
  // absent. Unlike the solver's pending transfer, a query must retain entries.
  // (the solver's entryOf otherwise: a number that may be missing, or a key only
  // missing, names an element or the property "undefined" or "null", never
  // length or a method)
  const entryOf = (arr, ik) => {
    if (paramOf(arr) === UNKNOWN) return ANY
    if (ik === NUMBER) return merge(elemOf(arr), numericPropsOf(arr))
    if (core(ik) === NUMBER || tagOf(ik) === K.NULLISH || tagOf(ik) === K.ABSENT) return anyPropOf(arr)
    return merge(anyPropOf(arr), merge(NUMBER, kind(K.CLOSURE)))
  }
  // The array cells a value of the solver's kind `k` may hold at any depth: its
  // own, its elements' and properties', a map's keys, an object's slots and the
  // properties beside them. A value of a kind with no parameter holds none: a
  // join that loses a cell escapes it, and an escaped cell's elements are ANY.
  const reachCells = (k, out, seen) => {
    if (k == null || paramOf(k) === UNKNOWN) return
    if (holdsCell(k)) {
      const c = cell(paramOf(k))
      if (seen.has(-1 - c)) return
      seen.add(-1 - c); out.add(c)
      reachCells(elems[c], out, seen)
      for (const v of tuples.get(c) ?? []) reachCells(v, out, seen)
      for (const v of cellProps.get(c)?.values() ?? []) reachCells(v, out, seen)
      reachCells(cellNumeric.get(c), out, seen); reachCells(cellWild.get(c), out, seen)
      reachCells(mapKeys?.get(c), out, seen)
      for (const v of heldKeys?.get(c) ?? []) reachCells(v, out, seen)
      for (const sid of cellShapes.get(c) ?? []) reachCells(kind(K.OBJECT, sid), out, seen)
    } else if (tagOf(k) === K.OBJECT) for (const sid of shapesOf(paramOf(k))) {
      if (seen.has(sid)) continue
      seen.add(sid)
      for (const s of slots(sid)) reachCells(s, out, seen)
      for (const v of sideProps.get(sid)?.values() ?? []) reachCells(v, out, seen)
      reachCells(sideWild.get(sid), out, seen)
    } else if (tagOf(k) === K.CLOSURE) for (const id of membersOf(paramOf(k))) {
      if (seen.has(-1 - SET_BASE - id)) continue
      seen.add(-1 - SET_BASE - id)
      for (const v of closureProps.get(id)?.values() ?? []) reachCells(v, out, seen)
      reachCells(closureWild.get(id), out, seen)
    }
  }
  // An array construction whose arrays the emitter makes itself and can tag
  // (compile/numeric-arrays.js): a literal of no hole, `new Array()`, `new Array(n)`,
  // `Array.from(…)`, and an array's `map` (its census holds the receiver to an array).
  const taggedConstruction = (n) => Array.isArray(n) && (n[0] === '[' && n.every((e, i) => i === 0 || e != null) ||
    n[0] === '()' && (n[1] === 'new.Array' ? n.length === 2 || n.length === 3 && !(Array.isArray(n[2]) && (n[2][0] === ',' || n[2][0] === '...'))
      : n[1] === 'Array.from' || Array.isArray(n[1]) && n[1][0] === '.' && n[1][2] === 'map'))
  const classMember = (recv, name) => { const sid = layoutOf(recv); return sid !== UNKNOWN ? methods.get(sid)?.get(name) ?? null : null }
  // A property's accessor and binder names, built once per property.
  const getterNames = new Map(), binderNames = new Map()
  const named = (m, name, suffix) => { let s = m.get(name); if (s === undefined) m.set(name, s = name + suffix); return s }
  const getterOf = prop => named(getterNames, prop, ACCESSOR_GET), binderOf = fn => named(binderNames, fn, BIND)
  const memberMayBeOwn = prop => ((ownNames.get(prop) ?? 0) & bitOf(K.OBJECT)) !== 0
  const holds = prop => byProp.has(prop) || membersByName.has(prop), objectHolds = prop => holds(prop) || holds(getterOf(prop))
  const lostSchema = sid => facts.opaqueSchemas.has(sid) || facts.hostSchemas.has(sid)
  // an accessor's half installed beside the slots (the solver's)
  const halfBeside = (sid, half) => sideProps.get(sid)?.get(half) ?? K.NONE
  const installedRead = (sid, prop) => { const g = core(halfBeside(sid, getterOf(prop))); return tagOf(g) === K.NONE ? K.NONE : tagOf(g) === K.CLOSURE && paramOf(g) !== UNKNOWN ? closureResult(paramOf(g)) : ANY }
  // Names stored beside a shape's slots: the solver's sideOf/anySideOf.
  const sideOf = (sid, prop) => merge(sideProps.get(sid)?.get(prop) ?? K.NONE, sideWild.get(sid) ?? K.NONE)
  const anySideOf = sid => { let k = lostSchema(sid) ? merge(wildStore.any, sideWild.get(sid) ?? K.NONE) : sideWild.get(sid) ?? K.NONE; for (const pk of sideProps.get(sid)?.values() ?? []) k = merge(k, pk); return k }
  const mayOwnMember = (k, prop) => mayOwnHere(ownNames, wildCells, lostCells, cell, prop, k), mayCallOwn = (k, prop) => mayOwnHere(ownCalled, wildCells, lostCells, cell, prop, k)
  const builtinMayOwn = (k, prop) => (bitOf(tagOf(k)) & BUILTIN_OWNERS) !== 0 && mayCallOwn(k, prop)
  // The names some object holds in a slot that may be a function, or behind a getter: read off the layouts once, and again
  // where one was added (a layout the walk never saw may hold anything).
  let calledSlots = null, layoutsRead = 0
  const slotMayCall = (prop) => {
    if (calledSlots === null || layoutsRead !== schemas.length) {
      calledSlots = new Set(); layoutsRead = schemas.length
      for (let sid = 0; sid < schemas.length; sid++) for (let i = 0; i < schemas[sid].length; i++) {
        const p = schemas[sid][i], k = fields[sid] === undefined ? ANY : slotKind(sid, i)
        if (typeof p !== 'string') continue
        if (p.endsWith(ACCESSOR_GET)) calledSlots.add(p.slice(0, -ACCESSOR_GET.length))
        if (hasTag(k, K.CLOSURE) && (tagOf(k) === K.CLOSURE || facts.loose)) calledSlots.add(p)
      }
    }
    return calledSlots.has(prop)
  }
  // The named properties a typed receiver may carry: its element type's cell
  // and the cell of receivers of unknown type; an unknown type joins every cell.
  const typedPropsOf = recv => {
    let out = elems[typedProps]
    if (typedAux(recv) === UNKNOWN) { for (const c of typedPropsByAux.values()) out = join(out, elems[c]) }
    else { const c = typedPropsByAux.get(typedAux(recv) & ~(TYPED_ELEM_VIEW_FLAG | TYPED_ELEM_ANY_VIEW_FLAG)); if (c !== undefined) out = join(out, elems[c]) }
    return out
  }
  const builtinMethodResult = (recv, name) => {
    const v = valOf(core(recv))
    return v == null || v === VAL.OBJECT || v === VAL.HASH || v === VAL.CLOSURE ? ANY : kindOfVal(methodValType(name, null, v, null))
  }
  const ARRAY_CALLBACK_RESULT = new Map([
    ['map', (r, id) => id === undefined ? kind(K.ARRAY) : canon(kind(K.ARRAY, id))],
    ['flatMap', (r, id) => id === undefined ? kind(K.ARRAY) : canon(kind(K.ARRAY, id))],
    ['filter', r => r], ['find', r => orAbsent(elemOf(r))], ['findLast', r => orAbsent(elemOf(r))],
    ['findIndex', () => NUMBER], ['findLastIndex', () => NUMBER], ['forEach', () => NULLISH],
    ['some', () => BOOL], ['every', () => BOOL],
  ])
  const literalKind = v => v == null ? NULLISH : typeof v === 'number' ? NUMBER : typeof v === 'string' ? STRING : typeof v === 'boolean' ? BOOL : typeof v === 'bigint' ? BIGINT : ANY
  const args = a => a == null ? [] : Array.isArray(a) && a[0] === ',' ? a.slice(1) : [a]
  const builtinResult = (name, count) => {
    if (name.startsWith('new.')) {
      const made = typedMade(name, count)
      if (made !== null) return made
      if (name === 'new.RegExp') return kind(K.REGEX)
      if (name === 'new.ArrayBuffer' || name === 'new.SharedArrayBuffer') return kind(K.BUFFER)
      if (name === 'new.DataView') return DATA_VIEW
    }
    if (name === 'Array' || name === '__keys_ro' || name === '__keys_dyn') return kind(K.ARRAY)
    if (name === '__re_make') return kind(K.REGEX)
    if (name === '__iter_arr') return K.NONE
    const v = builtinCalleeVal(name)
    if (v != null && v !== VAL.TYPED) return kindOfVal(v)
    if (name === 'String' || name.startsWith('String.')) return STRING
    if (name === 'Number' || name.startsWith('Math.') || name.startsWith('Number.')) return NUMBER
    return ANY
  }
  // The union of the kinds the program names or makes: its bindings', its calls', the containers it builds (one handed straight
  // to a parameter of open kind stands in no binding of its own kind). The unknown kind names nothing.
  const ALL_TAGS = TAGS & ~NULL_BITS
  let kindUnion = facts.cellTags
  const names = k => { if (k != null && (k & ALL_TAGS) !== ALL_TAGS) kindUnion |= k }
  for (const k of kinds) names(k)
  for (const k of siteResults.values()) names(k)
  // Memoized literal hulls belong to this reader, not the solver's traversal.
  let points = null
  const point = value => {
    points ??= new Map()
    let range = points.get(value)
    if (!range) points.set(value, range = [value, value])
    return range
  }
  const scalar = (n, keyOf) => {
    if (typeof n === 'number') return n
    if (typeof n === 'string') {
      const key = keyOf(n)
      return typeof nameKeys.get(n) === 'number' && nameKeys.get(n) === key ? facts.held.get(n) ?? null : scalarValues?.get(key) ?? null
    }
    if (!Array.isArray(n)) return null
    if (n[0] == null) return typeof n[1] === 'number' ? n[1] : null
    if (n[0] === '.' && typeof n[1] === 'string') return scalarFields?.get(keyOf(n[1]))?.get(n[2]) ?? null
    if (n[0] !== '()' || n.length !== 3 || !EXACT_MATH.has(n[1])) return null
    const values = []
    for (const arg of args(n[2])) {
      const value = scalar(arg, keyOf)
      if (value === null) return null
      values.push(value)
    }
    const value = EXACT_MATH.get(n[1])(...values)
    return value === value ? value : null
  }
  const span = (n, keyOf) => {
    if (Array.isArray(n)) {
      if (n[0] === '(' || n[0] === '()' && n.length === 2) return span(n[1], keyOf)
      if (n[0] === '.' && n[2] === 'length' && typeof n[1] === 'string') {
        const length = typedLengths?.get(keyOf(n[1]))
        return length == null ? null : point(length)
      }
      if (n.length === 3 && SPAN_BINARY.has(n[0])) return spanBinary(n[0], span(n[1], keyOf), span(n[2], keyOf))
    }
    const value = scalar(n, keyOf)
    return Number.isInteger(value) ? point(value) : null
  }
  const typedReadPresent = (scope, n, keyOf) => {
    if (internal) return solverTypedReadPresent(scope, n)
    if (typeof n[1] !== 'string') return false
    const length = typedLengths.get(keyOf(n[1]))
    if (length == null) return false
    const range = span(n[2], keyOf)
    return range !== null && range[0] >= 0 && range[1] < length
  }
  // The record of the length the arrays of a kind were built to (index.js steadyOf), undefined where they have none.
  const builtOf = k => tagOf(k) !== K.ARRAY || isNullable(k) || paramOf(k) === UNKNOWN ? undefined : builtLens.get(cell(paramOf(k)))
  const views = new Map()
  const view = scope => {
    let cached = views.get(scope)
    if (!cached) { cached = createView(scope); views.set(scope, cached) }
    return cached
  }
  // A cache hit needs no closure environment. Keep the closures in a separate
  // factory so repeated queries do not allocate its captured locals at entry.
  const createView = scope => {
    // The start's own code, a loop of it in its function: it meets a module's array as it grows.
    const starting = scope === '' || typeof scope === 'string' && isStartLoop(scope)
    // A name's key in this scope, resolved once: the demand pass and the
    // emitters ask at every read.
    const keys = new Map()   // name → key, or null for a name from outside the program
    const keyOf = name => {
      let key = keys.get(name)
      if (key !== undefined) return key
      key = null
      for (let s = scope; ; s = parent.get(s) ?? '') {
        const found = declared.get(s)?.get(name)
        if (found !== undefined) { key = found; break }
        if (s === '') break
      }
      keys.set(name, key)
      return key
    }
    // Unscoped analysis joins a binding's source and specialized variants.
    const keyOfAnywhere = name => {
      const key = keyOf(name)
      if (key !== null || scope !== '') return key
      return nameKeys.get(name) ?? null
    }
    const readKey = key => { if (key === null) return K.NONE; if (typeof key === 'number') return canon(kinds[key] ?? K.NONE); let k = K.NONE; for (const kk of key) k = join(k, canon(kinds[kk] ?? K.NONE)); return k }
    // An emission temp standing for the present value of an expression (a
    // receiver past its guard): its kind is the expression's, without the
    // nullishness the guard excluded.
    const aliases = new Map()   // an emission temp → { e, present, key }: the expression it holds, present or as it is, or the parameter binding of key ≥ 0
    // What a guard proved of a name on the path being emitted (flow-types.js
    // withRefinements): the kind it reads there, without its nullish part where it
    // is present, of the construction sites a test of its tag left.
    const guarded = new Map()
    const aliasKind = a => a.key >= 0 ? readKey(a.key) : a.present ? core(kindOfExpr(a.e)) : kindOfExpr(a.e)
    const readKind = name => guarded.get(name) ?? (aliases.has(name) ? aliasKind(aliases.get(name)) : readKey(keyOfAnywhere(name)))
    // The binding a name is: where a callback runs in place, one it declares, or the parameter a local of the walk holds
    // (aliasDeclared, aliasParam); any other name's by its scope.
    const bindingKey = name => { const a = aliases.get(name); return a !== undefined && a.key >= 0 ? a.key : keyOfAnywhere(name) }
    const release = (name, prev) => { if (prev === undefined) guarded.delete(name); else guarded.set(name, prev) }
    // (a temp named anew holds another value: what a guard proved of the last waits till `unalias`)
    const aliased = (name, e, present, key) => { aliases.set(name, { e, present, key, prev: aliases.get(name), held: guarded.get(name) }); guarded.delete(name) }
    const kindOfExpr = n => selectedExpr(n, 7)
    // The numbers of a dense numeric array's elements (index.js `elemNums`).
    const elemNumsOf = (node, present = false) => {
      const k = kindOfExpr(node)
      if (tagOf(core(k)) !== K.ARRAY || paramOf(k) === UNKNOWN) return null
      const c = cell(paramOf(k)), r = elemNums?.[c]
      // (`present`: the Numbers among elements that may also be missing: a hole, undefined, null)
      const only = present ? hasTag(elems[c], K.NUMBER) && (elems[c] & TAGS & ~(bitOf(K.NUMBER) | NULL_BITS)) === 0 : elems[c] === NUMBER
      return only && r && Number.isFinite(r.lo) ? r : null
    }
    // The count of every typed array an element of the array `node` is (index.js `elemShapes`):
    // a missing or nullish element is no array, and a read through it throws.
    const elemTypedLenOf = (node) => {
      const k = kindOfExpr(node)
      if (tagOf(core(k)) !== K.ARRAY || paramOf(k) === UNKNOWN) return null
      const c = cell(paramOf(k)), s = elemShapes?.[c]
      return tagOf(core(elems[c])) === K.TYPED && s !== undefined && s.len >= 0 ? s.len : null
    }
    const spreadSourceKind = (e, site) => canon(spreadSources.get(site) ?? kindOfExpr(e))
    // A literal's lone source whose copy is a clone of its representation
    // (module/object.js `__obj_clone`): surely a dictionary, or an object no
    // layout of which a spread recasts (index.js `recast`; a lost layout may be
    // any). A copy of any other is built of what the source enumerates, as the
    // solve types it (`dynamicLiteral`).
    const clones = k => !isNullable(k) && (tagOf(k) === K.HASH || tagOf(k) === K.OBJECT &&
      !(paramOf(k) === UNKNOWN ? recast.size > 0 : shapesOf(paramOf(k)).some(sid => recast.has(layouts[sid]))))
    // Only an unseen object literal needs a captured name builder. Keeping it
    // here avoids a closure environment on every ordinary expression query.
    const literalKindOf = n => {
      const names = []
      let brand = null
      const add = name => { if (!names.includes(name)) names.push(name) }
      for (let i = 1; i < n.length; i++) {
        const p = n[i]
        if (typeof p === 'string') add(p)
        else if (Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string') { if (isBrand(p[1])) brand = p[1]; else add(p[1]) }
        else if (Array.isArray(p) && p[0] === '...') {
          const source = spreadSourceKind(p[1], p), sid = layoutOf(source), skip = spreadExclusions(p)
          if (p[1]?.[0] === '&&' || isNullable(source) || sid === UNKNOWN || shapesOf(paramOf(source)).some(site => openSchemas.has(site)) || !schemas[sid] || skip?.exprs.length) return kind(K.HASH)
          for (const name of schemas[sid]) if (!skip?.names.includes(name)) add(name)
        } else return kind(K.HASH)
      }
      const sid = sidByKey.get(schemaKey(names, brand))
      if (sid === undefined) return names.length === 0 ? kind(K.OBJECT) : kind(K.HASH)
      if (facts.untracked.has(sid)) return kind(K.OBJECT)   // (some literal of the layout found no site left to be told by)
      let k = K.NONE
      for (const site of sitesByLayout.get(sid) ?? []) k = merge(k, kind(K.OBJECT, site))
      return k === K.NONE ? kind(K.OBJECT) : k
    }
    const selectedExpr = (n, mask) => {
      const logical = Array.isArray(n) ? logicalMask(n[0]) : 0
      if (mask !== 7 && !logical) return selectKind(kindOfExpr(n), mask)
      if (typeof n === 'string') {
        if (aliases.has(n)) return readKind(n)
        const key = keyOfAnywhere(n)
        if (key === null) return funcNames.has(n) ? kind(K.CLOSURE, closureSetIds.get(n) ?? UNKNOWN) : outsideKind(n)
        const k = guarded.get(n) ?? readKey(key)
        // a top-level `let f = (…) => …` is the function `f` (the walker's rule)
        return funcNames.has(n) && (tagOf(k) === K.NONE || (tagOf(k) === K.CLOSURE && paramOf(k) === UNKNOWN)) ? kind(K.CLOSURE, closureSetIds.get(n) ?? UNKNOWN) : k
      }
      if (typeof n === 'number') return NUMBER
      if (!Array.isArray(n)) return ANY
      const op = n[0]
      if (op == null) return literalKind(n[1])
      if (op === 'str' || op === 'strcat' || op === '`') return STRING
      if (op === '__key') return keyKind(kindOfExpr(n[1]))
      if (op === 'this') return escaped.has(scope) ? ANY : receivers.get(scope) ?? K.NONE
      if (op === 'bool') return BOOL
      if (op === 'nan') return NUMBER   // the solver's rule (summary/index.js): NaN's own literal
      if (op === 'bigint') return BIGINT
      if (op === '//') return kind(K.REGEX)
      // What the walk found the node to make (index.js `madeAt`): a call's array, Map or Set (`xs.slice(1)`, `new Map`,
      // `Object.keys(o)`), the object of a literal with a spread. An array literal's construction owns its cell
      // (the solver's cellOf).
      if ((op === '()' || op === '{}') && madeAt.has(n)) return canon(madeAt.get(n))
      if (op === '[') { const c = cells.get(n); return c === undefined || c >= UNKNOWN ? kind(K.ARRAY) : canon(kind(K.ARRAY, c)) }
      if (op === '{}' && n.length === 2 && n[1]?.[0] === '...' && !spreadExclusions(n[1])) {
        const source = spreadSourceKind(n[1][1], n[1]), t = tagOf(source)
        if (t === K.NONE) return K.NONE
        if (clones(source)) return source
      }
      if (op === '{}' && objectKinds.has(n)) return objectKinds.get(n)
      if (op === '()' && n[1] === 'JSON.parse' && jsonKinds.has(n)) return canon(jsonKinds.get(n))
      if (op === '=>') { const id = closures.get(n) ?? closuresByBody.get(n[2]) ?? (Array.isArray(n[1]) ? scopeOfParams.get(n[1]) : undefined); return id === undefined || id >= UNKNOWN ? kind(K.CLOSURE) : kind(K.CLOSURE, id) }
      if (op === '{}' && n.length > 1 && n.slice(1).every(p => typeof p === 'string' || Array.isArray(p) && (p[0] === ':' || p[0] === '...'))) return literalKindOf(n)
      if (op === '(' || op === '()' && n.length === 2) return kindOfExpr(n[1])
      if (op === '.') {
        const r = kindOfExpr(n[1])
        return typeof n[2] === 'string' ? memberOf(r, n[2]) : ANY
      }
      if (op === '[]') {
        const r = kindOfExpr(n[1]), t = tagOf(r)
        if (Array.isArray(n[2]) && (n[2][0] == null || n[2][0] === 'str') && typeof n[2][1] === 'string') return kindOfExpr(['.', n[1], n[2][1]])
        // `o[1]` on an object is the property "1"
        if (t === K.OBJECT && (typeof n[2] === 'number' || Array.isArray(n[2]) && n[2][0] == null && typeof n[2][1] === 'number'))
          return kindOfExpr(['.', n[1], String(typeof n[2] === 'number' ? n[2] : n[2][1])])
        if (t === K.ARRAY && paramOf(r) !== UNKNOWN) {
          const row = tuples.get(cell(paramOf(r))), idx = n[2]
          const i = typeof idx === 'number' ? idx : Array.isArray(idx) && idx[0] == null ? idx[1] : null
          if (row && Number.isInteger(i) && i >= 0) return row[i] ?? kind(K.ABSENT)
          // An index the fixed length holds reads an element, never past the end:
          // a literal under it, or a read the solver's walk found inside it.
          // (an array its call is still building: the elements the program stored, index.js buildingRead)
          const own = builtReads.has(n)
          if ((Number.isInteger(i) && i >= 0 && i < fixedLen(r)) || presentReads.has(n)) return own ? ownElems[cell(paramOf(r))] : elemOf(r)
          // (the key's kind taken once: nested reads `a[a[…]]` ask it at every level)
          if (own) { const ik = kindOfExpr(n[2]); return orAbsent(ik === NUMBER ? merge(ownElems[cell(paramOf(r))], numericPropsOf(r, true)) : entryOf(r, ik)) }
        }
        if (t === K.OBJECT && paramOf(r) !== UNKNOWN) { let k = K.NONE; for (const sid of shapesOf(paramOf(r))) k = merge(k, merge(keyedSlots(sid), anySideOf(sid))); return orAbsent(k) }
        if (t === K.TYPED) return !typedElementKey(n[2], kindOfExpr(n[2]) === NUMBER) ? core(kindOfExpr(n[2])) === NUMBER ? orAbsent(merge(typedElemKind(r), typedPropsOf(r))) : ANY
          : typedReadPresent(scope, n, keyOf) || presentReads.has(n) ? typedElemKind(r) : orAbsent(typedElemKind(r))
        return t === K.HASH ? orAbsent(elemOf(r)) : t === K.ARRAY ? orAbsent(entryOf(r, kindOfExpr(n[2]))) : t === K.STRING ? orAbsent(mayName(kindOfExpr(n[2])) ? join(STRING, NUMBER) : STRING) : ANY
      }
      if (op === '()' && typeof n[1] === 'string') {
        const made = n[1].startsWith('new.') ? typedMade(n[1], args(n[2]).length) : null
        if (made !== null) return made
        const key = keyOf(n[1])
        if (key === null && funcNames.has(n[1])) return siteResults.get(n) ?? (results.has(n[1]) ? resultOfId(n[1]) : ANY)
        const k = key === null ? undefined : kinds[key]
        if (k !== undefined) {
          if (tagOf(k) !== K.CLOSURE || paramOf(k) === UNKNOWN) return ANY
          const at = siteResults.get(n)
          if (at !== undefined) return at
          let r = K.NONE
          for (const id of membersOf(paramOf(k))) r = merge(r, results.has(id) ? resultOfId(id) : ANY)
          return r
        }
        if (n[1] === 'Object.assign') { const t = kindOfExpr(args(n[2])[0]); if ((tagOf(t) === K.ARRAY || tagOf(t) === K.HASH || tagOf(t) === K.OBJECT) && paramOf(t) !== UNKNOWN) return t }   // the solver's rule: the target
        if (ATOMICS_VALUE_OPS.has(n[1])) {
          const recv = kindOfExpr(args(n[2])[0])
          return tagOf(recv) === K.NONE ? K.NONE : tagOf(recv) === K.TYPED ? typedElemKind(recv) : join(NUMBER, BIGINT)
        }
        // a Set's or a Map's for…of cursor (the solver's rule, summary/index.js)
        if (n[1] === '__coll_start') return kindOfExpr(args(n[2])[0])
        if (n[1] === '__coll_next') return BOOL
        if (n[1] === '__coll_key' || n[1] === '__coll_val') {
          const src = kindOfExpr(args(n[2])[0]), t = tagOf(src)
          return t === K.MAP ? n[1] === '__coll_key' ? keysOf(src) : elemOf(src) : t === K.SET ? elemOf(src) : t === K.NONE ? K.NONE : ANY
        }
        return imports.has(n[1]) ? kindOfVal(imports.get(n[1])) : builtinResult(n[1], args(n[2]).length)
      }
      if (op === '()' && Array.isArray(n[1]) && n[1][0] === '.' && typeof n[1][2] === 'string') {
        const r = kindOfExpr(n[1][1])
        return methodResult(r, n[1][2], n)
      }
      // A call through any other callee expression (`TABLE[k](…)`, a call's
      // result called): the join of the closure set's results (the solver's call).
      if (op === '()' && n.length === 3) {
        const ck = kindOfExpr(n[1])
        return tagOf(ck) === K.NONE ? K.NONE : tagOf(ck) === K.CLOSURE && paramOf(ck) !== UNKNOWN ? closureResult(paramOf(ck)) : ANY
      }
      // An assignment's value is its right side, less what a typed element's conversion rejects (the solver's assign).
      if (op === '=') {
        const v = kindOfExpr(n[2]), t = n[1]
        if (!Array.isArray(t) || t[0] !== '[]' || Array.isArray(t[2]) && t[2][0] == null && typeof t[2][1] === 'string') return v
        const r = kindOfExpr(t[1])
        return tagOf(r) === K.TYPED && typedElementKey(t[2], kindOfExpr(t[2]) === NUMBER) ? typedStore(typedElemKind(r), v) : v
      }
      // (`a += b` is the sum it stores)
      const compound = COMPOUND_OPS.get(op)
      if (compound) return compound === '+' ? plus(kindOfExpr(n[1]), kindOfExpr(n[2])) : arith(compound, kindOfExpr(n[1]), kindOfExpr(n[2]))
      // (the arm alone that a test the solve decided takes, as the solve walked it)
      if (op === '?' || op === '?:') { const t = facts.decisions?.get(n); return t != null ? kindOfExpr(n[t ? 2 : 3]) : merge(kindOfExpr(n[2]), kindOfExpr(n[3])) }
      if (logical) {
        // The right side where the left one lets it run, as the solver's walk takes it: told by the left's
        // kind where the left is no such choice itself (a chain of them would be walked twice a level).
        const own = !Array.isArray(n[1]) || !logicalMask(n[1][0]), k = own ? kindOfExpr(n[1]) : ANY
        const left = own ? selectKind(k, mask & logical) : selectedExpr(n[1], mask & logical)
        return own && selectKind(k, 7 ^ logical) === K.NONE ? left : merge(left, selectedExpr(n[2], mask))
      }
      if (op === ',') return kindOfExpr(n[n.length - 1])
      if (op === 'postfix') return kindOfExpr(n[1])
      if (op === '+') return plus(kindOfExpr(n[1]), kindOfExpr(n[2]))
      if (NUMBER_OPS.has(op) || op === 'u-') { let k = n.length > 2 ? kindOfExpr(n[1]) : arith(op, kindOfExpr(n[1])); for (let i = 2; i < n.length; i++) k = arith(op, k, kindOfExpr(n[i])); return k }
      if (op === '+1' || op === '-1') return arith(op, kindOfExpr(n[1]))
      if (op === 'u+') return NUMBER
      if (BOOL_OPS.has(op)) return BOOL
      if (op === 'typeof') return STRING
      return ANY
    }
    /** A field read through a receiver of kind `r`: the solver's `member`. */
    // What a key known only at run time may read of a shape (the solver's keyedSlots): a getter a literal defines answers.
    const keyedSlots = sid => {
      let k = K.NONE
      slots(sid).forEach((slot, i) => { const p = schemas[sid][i]; k = merge(k, typeof p === 'string' && p.endsWith(ACCESSOR_GET) ? memberOf(kind(K.OBJECT, sid), p.slice(0, -ACCESSOR_GET.length)) : slot) })
      return k
    }
    const memberOfShape = (r, prop) => {
      if (iterRecord(paramOf(r))) return ITER_RECORD_KEYS.includes(prop) ? kind(K.CLOSURE) : NULLISH
      const i = schemas[paramOf(r)].indexOf(prop)
      if (i >= 0) {
        // (a slot under a member's name: what the instance holds there, or where it holds nothing the member bound, or what a
        // getter answers: the solver's shadowedBy)
        const own = slotKind(paramOf(r), i), method = classMember(r, prop), fn = method ? binderOf(method) : classMember(r, getterOf(prop))
        if (!fn) return own
        const told = !method || tagOf(core(own)) === K.NONE || tagOf(core(own)) === K.CLOSURE && paramOf(own) !== UNKNOWN
        return told && results.has(fn) ? merge(own, resultOfId(fn)) : ANY
      }
      const gi = schemas[paramOf(r)].indexOf(getterOf(prop))
      if (gi >= 0) {
        if (facts.deletable?.has(paramOf(r))) return ANY
        const slot = slotKind(paramOf(r), gi), g = core(slot)
        const value = tagOf(g) === K.CLOSURE && paramOf(g) !== UNKNOWN ? closureResult(paramOf(g)) : tagOf(g) === K.NONE ? K.NONE : ANY
        return g === slot ? value : merge(value, besideShape(r, prop))
      }
      const getter = classMember(r, getterOf(prop)), fn = getter ?? (classMember(r, prop) ? binderOf(classMember(r, prop)) : null)
      if (fn) return memberMayBeOwn(prop) ? ANY : results.has(fn) ? resultOfId(fn) : ANY
      return besideShape(r, prop)
    }
    const besideShape = (r, prop) => {
      // a lost shape also holds what receivers the summary cannot name stored (the solver's `member`)
      const side = merge(NULLISH, sideOf(paramOf(r), prop))
      if (!lostSchema(paramOf(r))) return side
      return memberMayBeOwn(prop) ? ANY : merge(side, canonicalNumeric(prop) ? wildStore.indexed : wildStore.values)
    }
    const memberOf = (r, prop) => {
      const t = tagOf(r)
      if (t === K.NONE) return K.NONE
      if (t === K.OBJECT && paramOf(r) !== UNKNOWN) {
        if (paramOf(r) >= SET_BASE) { let k = K.NONE; for (const sid of shapesOf(paramOf(r))) k = merge(k, memberOf(kind(K.OBJECT, sid), prop)); return k }
        return merge(memberOfShape(r, prop), installedRead(paramOf(r), prop))
      }
      if (t === K.HASH) return orAbsent(hashPropOf(r, prop))
      if (dictOrObject(r)) {
        const c = cell(paramOf(r))
        if (cellLostObject.has(c)) return ANY
        let k = orAbsent(hashPropOf(r, prop))
        for (const sid of cellShapes.get(c) ?? []) k = merge(k, memberOf(kind(K.OBJECT, sid), prop))
        // a primitive whose prototypes lack the name reads it undefined
        for (const tag of [K.NUMBER, K.STRING, K.BOOL, K.BIGINT, K.TYPED]) if (hasTag(r, tag)) k = merge(k, primitiveLacks(tag, prop) ? ABSENT : ANY)
        return k
      }
      if (isCount(prop, r)) return NUMBER
      if (t === K.ARRAY && paramOf(r) !== UNKNOWN && !ARRAY_METHODS.has(prop)) return orAbsent(propOf(r, prop))
      // A closure's own property (the solver's closureRead): the join over the
      // set's members, undefined where one stored none, a getter's answer where
      // its table holds one; an escaped member or a Function.prototype name
      // reads as anything.
      if (t === K.CLOSURE && paramOf(r) !== UNKNOWN && !FUNCTION_MEMBERS.has(prop) && !membersOf(paramOf(r)).some(id => escaped.has(id))) {
        let k = K.NONE
        for (const id of membersOf(paramOf(r))) {
          const own = closureMemberProp(id, prop), held = closureAccessor(id, getterOf(prop)), g = core(held)
          k = merge(k, held === K.NONE ? orAbsent(own) : merge(g === held ? own : orAbsent(own), tagOf(g) === K.CLOSURE && paramOf(g) !== UNKNOWN ? closureResult(paramOf(g)) : ANY))
        }
        return k
      }
      return prop === 'buffer' && t === K.TYPED ? kind(K.BUFFER) : ANY
    }
    /** A method call's result on a receiver of kind `r`: the solver's `method`. */
    const methodResult = (r, name, n) => {
      const t = tagOf(r)
      if (t === K.NONE || refusesMethod(t, name)) return K.NONE
      if ((t === K.HASH || dictOrObject(r) || (t === K.OBJECT && paramOf(r) === UNKNOWN)) && OBJECT_PROTO_METHODS.has(name) && !(hasTag(r, K.OBJECT) && objectHolds(name)) && !memberMayBeOwn(name) && !mayOwnMember(r, name))
        return objectProtoResult(r, name)
      if (t === K.OBJECT && paramOf(r) !== UNKNOWN && paramOf(r) >= SET_BASE) { let k = K.NONE; for (const sid of shapesOf(paramOf(r))) k = merge(k, methodResult(kind(K.OBJECT, sid), name, n)); return k }
      if (t === K.OBJECT && paramOf(r) !== UNKNOWN && iterRecord(paramOf(r))) return siteResults.get(n) ?? ANY
      const fn = classMember(r, name)
      let result
      {
        if (fn) result = !memberMayBeOwn(name) ? results.has(fn) ? resultOfId(fn) : ANY : ANY
        else if (builtinMayOwn(r, name)) result = ANY
        else if (t === K.OBJECT && paramOf(r) !== UNKNOWN) {
          const i = schemas[paramOf(r)].indexOf(name), getter = schemas[paramOf(r)].includes(getterOf(name)) || halfBeside(paramOf(r), getterOf(name)) !== K.NONE
          const fk = i >= 0 ? slotKind(paramOf(r), i) : getter ? memberOf(r, name) : K.NONE
          const beside = i < 0 && !getter && (memberMayBeOwn(name) || mayOwnMember(r, name) && tagOf(core(merge(sideOf(paramOf(r), name), lostSchema(paramOf(r)) ? wildStore.values : K.NONE))) !== K.NONE)
          result = beside ? ANY : i < 0 && !getter && OBJECT_PROTO_METHODS.has(name)
            ? objectProtoResult(r, name)
            : tagOf(fk) === K.CLOSURE && paramOf(fk) !== UNKNOWN ? closureResult(paramOf(fk)) : tagOf(fk) === K.NONE ? K.NONE : ANY
          if (facts.deletable?.has(paramOf(r)) && OBJECT_PROTO_METHODS.has(name)) result = merge(result, objectProtoResult(r, name))
        }
        else if (t === K.MAP && name === 'get') result = orAbsent(elemOf(r))
        else if (t === K.TYPED && typedMethodKind(name, r) !== null) result = typedMethodKind(name, r)
        else if (t === K.TYPED && (name === 'at' || name === 'find' || name === 'findLast')) result = orAbsent(typedElemKind(r))
        else if ((t === K.TYPED || t === K.ARRAY) && (name === 'reduce' || name === 'reduceRight')) {
          // The fixpoint has already solved callback recurrence. A query may
          // combine results, but must not bind even a hypothetical argument.
          const as = args(n[2]).map(kindOfExpr), cb = as[0]
          result = tagOf(cb) !== K.CLOSURE || paramOf(cb) === UNKNOWN ? ANY
            : join(as.length > 1 ? as[1] : t === K.TYPED ? typedElemKind(r) : elemOf(r), closureResult(paramOf(cb)))
        }
        // The solver bound the callback and, for `map`/`flatMap`, filled the call's own cell.
        else if (t === K.ARRAY && paramOf(r) !== UNKNOWN && ARRAY_CALLBACK_RESULT.has(name)) result = ARRAY_CALLBACK_RESULT.get(name)(r, cells.get(n))
        // (`fill` returns its receiver: the solver's rule, summary/index.js. A reader of the call reads that array.)
        else if (t === K.ARRAY && name === 'fill') result = r
        else if (t === K.ARRAY && (name === 'pop' || name === 'shift' || name === 'at')) result = orAbsent(elemOf(r))
        else if (t === K.STRING && name === 'at') result = orAbsent(STRING)
        else if (t === K.STRING && name === 'codePointAt') result = orAbsent(NUMBER)
        else if (builtinUnion(core(r))) {
          result = K.NONE
          for (const tag of UNION_TAGS) {
            const part = unionPart(core(r), tag, name)
            if (part === ANY) { result = ANY; break }
            if (part !== K.NONE) result = merge(result, methodResult(part, name, n))
          }
        }
        else result = builtinMethodResult(r, name)
      }
      return result
    }
    /** The callable a call reaches: a function name, a closure or closure-set
     *  id, or null for a builtin, an import, an own-member shadow or a callee
     *  the summary cannot name. The same resolution `kindOfExpr` reads a call by. */
    const calleeOf = n => {
      if (!Array.isArray(n) || n[0] !== '()' || n.length !== 3) return null
      const callee = n[1]
      let ck
      if (typeof callee === 'string') {
        const key = keyOf(callee)
        if (key === null) return funcNames.has(callee) ? callee : null
        ck = kinds[key] ?? K.NONE
      } else if (Array.isArray(callee) && callee[0] === '.' && typeof callee[2] === 'string') {
        const r = kindOfExpr(callee[1]), name = callee[2], fn = classMember(r, name)
        if (fn) return memberMayBeOwn(name) ? null : fn
        if (builtinMayOwn(r, name) || tagOf(r) !== K.OBJECT || paramOf(r) === UNKNOWN) return null
        ck = K.NONE
        for (const sid of shapesOf(paramOf(r))) { const i = schemas[sid].indexOf(name); ck = merge(ck, i < 0 ? K.NONE : slotKind(sid, i)) }
      } else ck = kindOfExpr(callee)
      return tagOf(ck) === K.CLOSURE && paramOf(ck) !== UNKNOWN ? paramOf(ck) : null
    }
    // Solver readers keep construction identities and use only these queries.
    // Public emission helpers close over this scope too; create them only for
    // published readers, after the solver has settled the facts.
    if (internal) return { kindOfExpr, calleeOf, keyOfName: keyOf }
    // No object of the site ever holds the name: a plain literal (no class, no accessor, no iterator
    // record) the summary keeps whole, whose layout lacks it and which no store under it, under a
    // computed name or from code the summary cannot see reaches; nor does an object inherit it.
    const siteLacks = (site, prop) => !INHERITED.has(prop) && !memberMayBeOwn(prop) &&
      !schemas[site].includes(prop) && !schemas[site].includes(getterOf(prop)) &&
      !methods.get(site)?.size && !methods.get(layouts[site])?.size && !iterRecord(site) && !lostSchema(site) &&
      !indexedSchemas?.has(site) && !openSchemas.has(site) && tagOf(sideOf(site, prop)) === K.NONE && !facts.foldedLayouts.has(layouts[site])
    // The literals every store into the slot a site's objects hold the name in was, a Set (none where they never hold it); null where one was no literal.
    const siteLiterals = (site, prop) => {
      const i = schemas[site]?.indexOf(prop) ?? -1
      if (i < 0) return siteLacks(site, prop) ? NO_LITERALS : null
      // (a getter of the name answers in the slot's place)
      return lostSchema(site) || schemas[site].includes(getterOf(prop)) || halfBeside(site, getterOf(prop)) !== K.NONE || getterAt(site, prop) ? null : slotLits?.[site]?.[i] ?? null
    }
    const bothLiterals = (a, b) => a === null || b === null ? null : a === b || b.size === 0 ? a : a.size === 0 ? b : new Set([...a, ...b])
    // The length a module `const`'s array has once the start has filled it (index.js `built`, `grown`, `unknown`,
    // `short`): what it was built with plus the elements the start's counted loops pushed through this very name,
    // which holds the array's last pointer from then on. Null to the start's own code, and where anything else resized
    // the array, the pushes went through another name, or a function the initializers run before the last push holds it.
    const frozenLen = name => {
      const key = starting ? null : keyOf(name)
      if (key === null || key !== declared.get('')?.get(name)) return null
      const k = readKind(name)
      if (tagOf(core(k)) !== K.ARRAY || paramOf(k) === UNKNOWN) return null
      const c = cell(paramOf(k)), n = built[c], g = grown.get(c)
      if (!(n >= 0) || unknown.has(c) || short.has(c) || g && !(g.steady && g.name === name)) return null
      const len = n + (g?.n ?? 0)
      return stores.get(c) >= len ? null : len
    }
    const presentTyped = n => Array.isArray(n) && n[0] === '[]' && tagOf(kindOfExpr(n[1])) === K.TYPED && typedElementKey(n[2], kindOfExpr(n[2]) === NUMBER) && (typedReadPresent(scope, n, keyOf) || presentReads.has(n))
    return {
      kindOf: name => pub(readKind(name)), kindOfExpr: e => pub(kindOfExpr(e)), calleeOf, keyOfName: keyOf,
      // a binding that mixes a primitive with an array (the solver's lazy join): a loop reading it versions on the array
      isMixed: name => { const key = keyOf(name); return key !== null && mixed?.has(key) === true },
      // the hull a versioned declaration's guard proves and every assignment keeps (index.js noteHull)
      hullOf: name => hulls?.get(name) ?? null,
      // the array binding a versioned index stays below the length of (index.js noteHull, keepHull)
      indexBoundOf: name => indexBounds?.get(name) ?? null,
      indexBounds: () => indexBounds ?? NO_BOUNDS,
      // the kind the conditional `node` leaves `name` with for the reads after it, or null where it assigns no such name
      exitKindAt: (node, name) => { const key = keyOf(name), rec = exitJoins?.get(node); if (key === null || !rec) return null; for (let i = 0; i < rec.length; i += 2) if (rec[i] === key) return pub(rec[i + 1]); return null },
      // An emission temp holding the value of `e` (see `aliases`), present
      // (a receiver past its guard) or as `e` reads (a
      // callback's element parameter), for the span of its continuation: temp
      // names recur across the closure bodies this scope covers, so an alias
      // never outlives its use.
      alias: (name, e, present = true) => { aliased(name, e, present, -1) },
      // (the expression a temp holds, for a rule read off the expression itself: kind/payload.js)
      heldBy: (name) => aliases.get(name)?.e ?? null,
      // An emission temp holding parameter `p` of the closure with parameter
      // node `params` (an inlined callback's argument): it reads as that
      // binding. False, and no alias, where no call the solve walked bound it.
      aliasParam: (name, params, p) => {
        const s = scopeOfParams.get(params), key = s === undefined ? undefined : declared.get(s)?.get(p)
        if (typeof key !== 'number' || !paramKeys.has(key) || readKey(key) === K.NONE) return false
        aliased(name, null, false, key)
        return true
      },
      // A binding the body of that closure declares, read where the body runs in
      // place (module/array/callback.js): its own name reads as that binding.
      aliasDeclared: (name, params) => {
        const s = scopeOfParams.get(params), key = s === undefined ? undefined : declared.get(s)?.get(name)
        if (typeof key !== 'number') return false
        aliased(name, null, false, key)
        return true
      },
      elemTypedLenOf,
      /** The expression the emission temp `name` holds (`alias`), else null. */
      heldExpr: (name) => aliases.get(name)?.e ?? null,
      // (an alias nests: a temp an inner callback reads as its parameter reads as before once that callback is emitted)
      unalias: (name) => {
        const a = aliases.get(name)
        if (a === undefined) return
        if (a.prev) aliases.set(name, a.prev); else aliases.delete(name)
        release(name, a.held)
      },
      /** On the path being emitted `name` is what a guard proved (`fact`, flow-types.js): present
       *  (`notNullish`), an object of the layouts `schemaIds`. Its reads take the kind that leaves.
       *  Returns what `release` puts back when the path ends. */
      hold: (name, fact) => {
        const prev = guarded.get(name)
        let k = readKind(name)
        if (fact.notNullish) k = core(k)
        if (fact.schemaIds && tagOf(core(k)) === K.OBJECT && paramOf(k) !== UNKNOWN) {
          const all = shapesOf(paramOf(k)), left = all.filter(site => fact.schemaIds.includes(layouts[site])), set = left.length && left.length < all.length ? siteSet(left) : UNKNOWN
          if (set !== UNKNOWN) k = (k & ~UNKNOWN) | set
        }
        guarded.set(name, k)
        return prev
      },
      release,
      // The result contract of the callable a call reaches, or null (contract.js).
      calleeContract: n => { const c = calleeOf(n); return c === null ? null : resultContract(c) },
      sidOf: name => { const k = readKind(name); return tagOf(k) === K.OBJECT && !isNullable(k) && publicSid(k) !== UNKNOWN ? publicSid(k) : null },
      // The one layout an object expression's value has when it is not missing; null when unknown or open.
      targetSidOfExpr: e => { const k = core(kindOfExpr(e)), sid = publicSid(k); return tagOf(k) === K.OBJECT && sid !== UNKNOWN && !shapesOf(paramOf(k)).some(site => openSchemas.has(site)) ? sid : null },
      // The representation a literal's lone source hands its copy (`clones`), or null.
      spreadCloneOfExpr: (e, site) => { const k = spreadSourceKind(e, site); return clones(k) ? valOf(k) : null },
      emptySpreadOfExpr: (e, site) => emptySpreadKind(spreadSourceKind(e, site)),
      // A literal merging a source (`merged`: not its lone, exclusion-free copy)
      // reads a lost layout's keys at run time, as the solve types it (dynamicLiteral).
      spreadSidOfExpr: (e, site, merged = false) => { const k = spreadSourceKind(e, site), sid = publicSid(k); return tagOf(k) === K.OBJECT && !isNullable(k) && sid !== UNKNOWN && !shapesOf(paramOf(k)).some(site => openSchemas.has(site) || facts.deletable?.has(site) || (merged || facts.deleteReach?.unknown) && lostSchema(site)) ? sid : null },
      // The member shapes of an object expression, a set's or the one shape, for a
      // guarded slot access; null when the shape is unknown or not an object.
      /** A function or closure a walk reached: the program runs it; the rest keep no kind. */
      reaches: id => reached?.has(id) === true,
      /** A function or closure of the program's that no walk reached: it never runs. False of one the summary does not
       *  know (a copy made after it), and of the compiler's own modules, whose calls it may answer without a walk. */
      unreached: id => {
        if (reached === undefined || reached.has(id) || typeof id === 'string' && !funcNames.has(id)) return false
        let owner = id
        while (typeof owner === 'number') owner = parent.get(owner)
        return owner !== undefined && !facts.stdNames.has(owner)
      },
      shapesOfExpr: e => { const k = kindOfExpr(e); return tagOf(core(k)) === K.OBJECT && paramOf(k) !== UNKNOWN ? [...new Set(shapesOf(paramOf(k)).map(sid => layouts[sid]))] : null },
      // Construction identities stay private to the summary. Distinct layouts
      // are not needed: two literals with the same fields can be disjoint.
      objectsDisjoint: (a, b) => {
        const ak = core(kindOfExpr(a)), bk = core(kindOfExpr(b))
        if (tagOf(ak) !== K.OBJECT || tagOf(bk) !== K.OBJECT || paramOf(ak) === UNKNOWN || paramOf(bk) === UNKNOWN) return false
        const as = shapesOf(paramOf(ak)), bs = shapesOf(paramOf(bk))
        if (as.some(lostSchema) || bs.some(lostSchema)) return false
        return as.every(x => bs.every(y => x !== y &&
          (layouts[x] !== layouts[y] || !foldedLayouts.has(layouts[x]))))
      },
      // The literals `e.prop` reads, strings and integers, by layout: a Set where
      // every store into the slot of each construction site of `e` was one, none
      // where its objects never hold the name, null for a layout whose slot took
      // another value. Null where `e` may hold anything but objects of named
      // sites, or a layout of them may hold the name beside its slots.
      slotLiteralsOfExpr: (e, prop) => {
        const k = kindOfExpr(e)
        if (tagOf(core(k)) !== K.OBJECT || paramOf(k) === UNKNOWN) return null
        const out = new Map()
        for (const site of shapesOf(paramOf(k))) {
          if (!schemas[site]?.includes(prop) && !siteLacks(site, prop)) return null
          const layout = layouts[site], lits = siteLiterals(site, prop)
          out.set(layout, out.has(layout) ? bothLiterals(out.get(layout), lits) : lits)
        }
        return out
      },
      // Those of a layout's slot, over every site that builds it; null where one of its objects may hold another value there.
      fieldLiterals: (sid, prop) => {
        if (!(sid < facts.layoutCount) || facts.untracked.has(sid)) return null
        let out = NO_LITERALS
        for (const site of sitesByLayout.get(sid) ?? [sid]) if ((out = bothLiterals(out, siteLiterals(site, prop))) === null) break
        return out
      },
      // The values of an expression that may be a primitive or an object of a
      // few shapes (a record stored into an array of numbers, merge's cell of a
      // shape beside primitives): the layouts of its objects, the primitive tags
      // and whether it may be missing (1 undefined, 2 null too), every value
      // named. Null where it may be anything else: a dictionary, a typed array,
      // an object of a shape the summary lost.
      mixedLayoutsOfExpr: e => {
        const k = kindOfExpr(e)
        if (!dictOrObject(k) || hasTag(k, K.TYPED)) return null
        const c = cell(paramOf(k)), sites = cellShapes.get(c)
        if (!shapeCells?.has(c) || cellLostObject.has(c) || !sites?.size) return null
        const out = []
        for (const site of sites) if (!out.includes(layouts[site])) out.push(layouts[site])
        const prims = []
        for (const tag of [K.NUMBER, K.STRING, K.BOOL, K.BIGINT]) if (hasTag(k, tag)) prims.push(tag)
        return { layouts: out, prims, missing: hasTag(k, K.NULLISH) ? 2 : hasTag(k, K.ABSENT) ? 1 : 0 }
      },
      // The construction sites an object expression's value comes from; null when unknown. Two values of disjoint sites are two objects.
      sitesOfExpr: e => { const k = kindOfExpr(e); return tagOf(core(k)) === K.OBJECT && paramOf(k) !== UNKNOWN ? shapesOf(paramOf(k)) : null },
      // Payload queries preserve identity independently of nullish presence.
      objectSidOfExpr: e => { const k = kindOfExpr(e); return tagOf(core(k)) === K.OBJECT && publicSid(k) !== UNKNOWN ? publicSid(k) : null },
      // The object's layout is known and NOT certified closed: a store outside it
      // that only the summary sees (a flattened namespace's property, a bundled
      // initializer, an alias), or a nullable receiver. A static enumeration
      // from a per-name census stands down there — presence is a runtime fact.
      // The names a layout's objects gain after their literal, every one a
      // literal key of some store, over the receiver's construction sites (a
      // layout's facts are per site: two literals of one layout keep their own);
      // null when a store under a computed or a number key reaches a site (its
      // keys are then runtime facts).
      sideKeysOfExpr: e => {
        const k = kindOfExpr(e)
        if (tagOf(core(k)) !== K.OBJECT || paramOf(k) === UNKNOWN) return null
        const keys = new Set()
        for (const site of shapesOf(paramOf(k))) {
          if (indexedSchemas?.has(site) || (sideWild.get(site) ?? K.NONE) !== K.NONE) return null
          for (const key of sideProps.get(site)?.keys() ?? []) keys.add(key)
        }
        return [...keys]
      },
      // A member no object the receiver may be ever holds (siteLacks): the read is undefined.
      absentMember: (e, prop) => {
        if (typeof prop !== 'string') return false
        const k = kindOfExpr(e)
        if (tagOf(k) !== K.OBJECT || paramOf(k) === UNKNOWN || isNullable(k)) return false
        return shapesOf(paramOf(k)).every(site => siteLacks(site, prop))
      },
      // absentMember's test of a layout: no object of any site of it ever
      // holds the name (a layout registered after the summary may hold any).
      layoutLacks: (sid, prop) => typeof prop === 'string' &&
        sid < facts.layoutCount && !facts.untracked.has(sid) && (sitesByLayout.get(sid) ?? [sid]).every(site => siteLacks(site, prop)),
      openSidOfExpr: e => { const k = kindOfExpr(e), sid = publicSid(k); return tagOf(core(k)) === K.OBJECT && sid !== UNKNOWN && (isNullable(k) || shapesOf(paramOf(k)).some(site => openSchemas.has(site))) ? sid : null },
      typedCtorOf: name => { const k = readKind(name); return tagOf(k) === K.TYPED && typedAux(k) !== UNKNOWN && !isNullable(k) ? ctorFromElemAux(typedAux(k)) : null },
      // The fixed length of the array a name or an expression holds; null when it may change or differ.
      fixedLenOf: name => fixedLen(readKind(name)),
      fixedLenOfExpr: e => fixedLen(kindOfExpr(e)),
      // Distinct array cells cannot hold the same allocation. Assignment,
      // arguments and container stores unify aliases in the solver; an open
      // receiver keeps UNKNOWN and proves nothing. Typed views do not use cells.
      arrayCellOf: e => { const k = kindOfExpr(e); return tagOf(k) === K.ARRAY && paramOf(k) !== UNKNOWN ? cell(paramOf(k)) : null },
      // The array cells the value of `e` may hold at any depth (reachCells).
      arrayCellsReachedByExpr: e => { const out = new Set(); reachCells(kindOfExpr(e), out, new Set()); return out },
      // Whether the array the value of `e` holds may be a Map's or a Set's key (`arrayKeyCells`).
      arrayMayBeKeyExpr: e => { const k = kindOfExpr(e), cs = arrayKeyCells(); return anyKey || tagOf(k) !== K.ARRAY || paramOf(k) === UNKNOWN || cs.has(cell(paramOf(k))) },
      // The arrays a receiver may be, for their record layout (compile/array-records.js):
      // its cell, -1 for arrays whose cell is unknown, null for no array.
      arrayRecordOf: e => { const k = kindOfExpr(e); return !hasTag(k, K.ARRAY) ? null : tagOf(k) === K.ARRAY && paramOf(k) !== UNKNOWN ? cell(paramOf(k)) : -1 },
      // The length the array `e` holds keeps from here on, at the block its pointer names: its fixed length, or
      // that of a module `const`'s array once the start has filled it (`frozenLen`). Another name may hold a block
      // such an array left as it grew: what compares two arrays by their bits asks for the fixed length alone.
      keptLenOf: e => fixedLen(kindOfExpr(e)) ?? (typeof e === 'string' ? frozenLen(e) : null),
      // The length an array has once the function building it has it (index.js
      // `builds`, `steadyOf`): its literal's count plus the pushes, for every mention of
      // it but the pushes' own; null where anything else resizes it.
      builtLenOf: e => { const st = builtOf(kindOfExpr(e)); return st === undefined || st.init ? null : st.len },
      // The same with the module's arrays, for the code of this scope: the module's functions meet one
      // built, where none runs ahead of its last push (index.js steadyAt); its own statements meet it as it grows.
      steadyLenOf: e => { const st = builtOf(kindOfExpr(e)); return st === undefined || st.init && starting ? null : st.len },
      // The same for a store at the target `node`: an array a loop fills is as long as that once the loop has run, so a store
      // in it is inside the length where the walk found this very one there (`steadyStores`), never one the walk did not meet.
      storeLenOf: (e, node) => { const st = builtOf(kindOfExpr(e)); return st === undefined || st.init && starting || st.fills && !steadyStores.has(node) ? null : st.len },
      // The finite interval each parameter of a function receives over every
      // call the walk binds (index.js `argRanges`), null per position a call
      // leaves unbounded; null for a function the host or a dispatcher may call.
      paramRangesOf: name => paramRanges.get(name)?.ranges ?? null,
      // The hull at one position where every call hands it a word: an integer of 32 bits, never -0; else null.
      paramWordOf: (name, i) => {
        const at = paramRanges.get(name), r = at?.ints[i] > 1 ? at.ranges[i] : null
        return r && r[0] >= -0x80000000 && r[1] <= 0x7fffffff ? r : null
      },
      // A typed element read the summary holds inside the array's count: its
      // index needs no bounds test and its value is never the undefined of a miss.
      presentTypedRead: presentTyped,
      // The integers such a read finds in an array of integers of one width
      // (layout.js intElemSpan): `[lo, hi]`, never -0; null for any other read.
      typedReadRange: n => presentTyped(n) ? intElemSpan(typedAux(kindOfExpr(n[1]))) : null,
      // An array element read the summary holds inside the array's length (a
      // counter its loop bounds by that length, the length left alone or grown):
      // no bounds test, no miss.
      presentArrayRead: n => presentReads.has(n),
      // an element store at an index the walk found a span of integers, where the receiver keeps its length: by the
      // walk every store of such an array is inside it (one at 7 into an array of three opens it, and is no such store)
      // An array's element read or stored under a key that is an index (index.js noteIndex): 2 one below 2^31, 1 a count
      // whose end is not known, 0 a key that may be none.
      indexKey: n => indexKeys.has(n) ? 2 : risingKeys.has(n) ? 1 : 0,
      presentArrayStore: n => presentStores.has(n) && fixedLen(kindOfExpr(n[1])) != null,
      // (or inside the length its array was built to, for the code that meets it built: a loop saves such an array
      // for the reset once, ahead of itself, where it has no range of its counter yet, emit/control-flow.js durableLoopArrays)
      builtArrayStore: n => steadyStores.has(n),
      // A store that is its array's own build: `x[i] = v` in the loop that fills, from 0, an array its function builds (index.js fillSites)
      // or the module makes (`grown`).
      arrayFill: n => facts.fillStores?.has(n) === true,
      // The elements the array a name builds will hold once built (index.js builds): what its literal reserves. Its pushes and
      // its fill are counted, through this name alone and in its builder alone, so each of them lands in that room.
      buildCapOf: name => { const key = keyOfAnywhere(name); return typeof key === 'number' ? facts.buildCaps?.get(key) ?? null : null },
      // The element cell's own kind: presence included, no absent member for a read past the end.
      elemKindOf: name => { const k = readKind(name); return celled(k) ? pub(elemOf(k)) : null },
      // What a builtin that lists a value's elements finds there: an array's or a Set's by its cell, text's units, anything in a
      // Map or an object. Null where nothing is known of them: an array the host hands over, one the program lost sight of.
      listElemOf: node => {
        const k = kindOfExpr(node), has = tag => hasTag(k, tag)
        if (unknownKind(k)) return null
        if (has(K.MAP) || has(K.OBJECT) || has(K.HASH)) return ANY
        const own = (tagOf(k) === K.ARRAY || tagOf(k) === K.SET) && paramOf(k) !== UNKNOWN || primArray(k)
        if (!own && (has(K.ARRAY) || has(K.SET))) return null
        const of = own ? elems[cell(paramOf(k))] : K.NONE
        return pub(has(K.STRING) ? join(of, STRING) : of)
      },
      arrayDenseOfExpr: node => {
        const k = kindOfExpr(node), e = elemOf(k)
        return tagOf(k) === K.ARRAY && e !== K.NONE && !hasTag(e, K.ABSENT)
      },
      // The numbers a dense array of Numbers holds (index.js `elemNums`,
      // num-range.js): `{ lo, hi, int, nz, gap }` for every element a read
      // inside its length finds, null where a store the summary cannot bound,
      // a hole or another value may be there.
      elemNumsOfExpr: node => elemNumsOf(node),
      // The numbers the elements that are Numbers hold, where the others are
      // only missing (a hole, undefined, null), which ToInt32 takes to 0 as it does NaN.
      elemNumsPresentOfExpr: node => elemNumsOf(node, true),
      // A read the summary holds inside the length of a dense array of words
      // (presentArrayRead, elemNumsOfExpr): an integer of one signed word,
      // never -0, `[lo, hi]` of every element; null for any other read.
      wordReadRange: n => {
        if (!Array.isArray(n) || n[0] !== '[]' || n.length !== 3 || !presentReads.has(n)) return null
        const r = elemNumsOf(n[1])
        return nrWord(r) ? [r.lo, r.hi] : null
      },
      // The array's elements are Numbers where they are present: a hole, a
      // miss and a stored undefined or null aside, every element is a Number.
      arrayNumberElemsOfExpr: node => {
        const k = kindOfExpr(node)
        return tagOf(k) === K.ARRAY && tagOf(core(elemOf(k))) === K.NUMBER
      },
      // The array's every element is a box of a present value (a string, an object, an array, a function, a
      // Boolean): no hole, no stored undefined or null, and no Number or BigInt, whose bits are their own.
      arrayPresentElemsOfExpr: node => {
        const k = kindOfExpr(node), e = elemOf(k)
        return tagOf(k) === K.ARRAY && (e & TAGS) !== 0 && (e & (NULL_BITS | bitOf(K.NUMBER) | bitOf(K.BIGINT))) === 0
      },
      // The one schema of the array's records, a hole, an undefined or a null
      // element aside (a field store through one of those throws): the slot
      // censuses' receiver of an element read (program-facts/shared.js).
      heldElemSidOf: name => { const k = readKind(name); if (tagOf(k) !== K.ARRAY || paramOf(k) === UNKNOWN) return null; const e = core(elemOf(k)); return tagOf(e) === K.OBJECT && publicSid(e) !== UNKNOWN ? publicSid(e) : null },
      arrayElemSidOf: name => { const k = readKind(name); if (tagOf(k) !== K.ARRAY || paramOf(k) === UNKNOWN) return null; const e = elemOf(k); return tagOf(e) === K.OBJECT && !isNullable(e) && publicSid(e) !== UNKNOWN ? publicSid(e) : null },
      /** The name's value is read as a string somewhere it flows: through a copy, a call, a sum. */
      // The count a typed array binding of one definition holds for its life (index.js typedShapeOf).
      typedLenOf: name => { const key = keyOfAnywhere(name); return typeof key === 'number' ? typedLengths?.get(key) ?? null : null },
      stringDemand: name => { const key = bindingKey(name); return key !== null && (typeof key === 'number' ? strung.has(key) : key.some(k => strung.has(k))) },
      // the program computes with the elements of what `name` holds, somewhere they flow, and nowhere asks what one is
      // (the ruling's evidence: index.js `computed`, `asked`)
      computesElements: name => {
        const key = keyOfAnywhere(name), keys = key === null ? [] : typeof key === 'number' ? [key] : key, of = set => keys.some(k => set.has(elemsOf.get(k)))
        return of(computed) && !of(asked)
      },
      numericDemand: name => { const key = bindingKey(name), isNumeric = k => numeric.get(k) === 2; return key !== null && (typeof key === 'number' ? isNumeric(key) : key.every(isNumeric)) },
      numericStorage: name => { const key = keyOf(name), k = readKind(name); return key !== null && numeric.get(key) === 2 && tagOf(core(k)) === K.NUMBER && hasTag(k, K.ABSENT) && !hasTag(k, K.NULLISH) },
      // The binding's own kind, on every path: no guard's presence, no expression a temp stands for.
      bindingKindOf: name => pub(readKey(bindingKey(name))),
      // The same by the scope alone: none of a local the emitter made, whatever a callback run in place calls it. What a
      // local holds of a BigInt (its bits or a box) is settled where it is made.
      placeKindOf: name => pub(readKey(keyOfAnywhere(name))),
      // A Boolean reaches the binding (a store, a definition or an argument of
      // a kind naming BOOL, or one Boolean by its syntax): bit 1; one of its
      // stores may be another value by its syntax: bit 2.
      // A module binding a function assigns: any call may run that function.
      fnAssigns: name => { const key = keyOfAnywhere(name); return key !== null && fnAssigned != null && (typeof key === 'number' ? fnAssigned.has(key) : key.some(k => fnAssigned.has(k))) },
      boolStores: name => {
        const key = bindingKey(name), bits = k => (boolKeys?.has(k) ? 1 : 0) | (storeBits?.[k] ?? 0) & 3
        if (key === null) return 0
        if (typeof key === 'number') return bits(key)
        let b = 0
        for (const k of key) b |= bits(k)
        return b
      },
      isParam: name => { const key = bindingKey(name); return key !== null && (typeof key === 'number' ? paramKeys?.has(key) : key.some(k => paramKeys?.has(k))) === true },
      // The demand pass denied the binding a number: a read of it neither converts nor is compatible (a container store, a return), so its value keeps JS semantics for every kind the host may pass.
      numericDenied: name => { const key = bindingKey(name), denied = k => numeric.get(k) === false; return key !== null && (typeof key === 'number' ? denied(key) : key.some(denied)) },
      // Incoming arguments/defaults before any reassignment in the body.
      paramKindOf: name => { const key = keyOf(name); return key === null ? K.NONE : pub(canon(incoming[key] ?? K.NONE)) },
      // The same of the program's own calls alone, the host's seed aside (none where only the host calls).
      internalParamKindOf: name => { const key = keyOf(name); return key === null ? K.NONE : pub(canon(internalIncoming?.[key] ?? K.NONE)) },
      // Whether some call lets the parameter's default run (a missing or possibly undefined argument, an unseen caller).
      defaultMayRun: name => { const key = keyOf(name); return key === null || !defaultRuns || defaultRuns.has(key) },
      // Named storage supplies producer provenance, not the complete read
      // kind: an unknown key can also select a builtin or be absent.
      elemOfKind: (k, properties = false) => {
        if (properties) {
          if (tagOf(k) === K.TYPED) return pub(merge(typedElemKind(k), typedPropsOf(k)))
          if (tagOf(k) === K.ARRAY && paramOf(k) !== UNKNOWN) return pub(anyPropOf(k))
        }
        return pub(elemOf(k))
      },
      // The layouts an object kind lists; null when it lists none.
      layoutsOfKind: k => tagOf(core(k)) === K.OBJECT && paramOf(k) !== UNKNOWN ? [...new Set(shapesOf(paramOf(k)).map(sid => layouts[sid]))] : null,
      valOf: name => valOf(readKind(name)),
      // A layout's class member by slot name (`x`, `x__get`, `x__set`); null when its class has none or it is no class's.
      layoutMember: (sid, name) => methods.get(sid)?.get(name) ?? null,
      // Whether the layout's schema declares the slot (an object literal's accessor closure lives in one).
      layoutSlot: (sid, name) => schemas[sid]?.includes(name) === true,
      // Whether a name may be stored beside the layout's slots at any of its construction sites (a dynamic property).
      layoutSide: (sid, name) => (sitesByLayout.get(sid) ?? [sid]).some(site => tagOf(sideOf(site, name)) !== K.NONE),
      // One non-nullish class receiver, with no possible own-member shadow: a
      // getter's is a property of its name, stored where the class has no setter to take the store.
      // `missing`: a receiver that may also be null or undefined, whose present value is one.
      classCallee: (recv, name, missing = false) => {
        const r = kindOfExpr(recv)
        if (tagOf(r) !== K.OBJECT || paramOf(r) === UNKNOWN || isNullable(r) && !missing) return null
        const fn = classMember(r, name)
        if (!fn || memberMayBeOwn(name)) return null
        const prop = name.endsWith(ACCESSOR_GET) ? name.slice(0, -ACCESSOR_GET.length) : null
        return prop !== null && memberMayBeOwn(prop) && !classMember(r, prop + ACCESSOR_SET) ? null : fn
      },
      // The one function of the module the slot `name` holds in every shape of the receiver, never
      // missing and no closure with an environment (a field every constructor sets to it, a property
      // every literal gives it): its name. A shape without the slot answers the read some other way
      // (an accessor, a class's method, undefined), and the read is then no slot's.
      heldCallee: (recv, name) => {
        const r = core(kindOfExpr(recv))
        if (tagOf(r) !== K.OBJECT || paramOf(r) === UNKNOWN) return null
        let k = K.NONE
        for (const sid of shapesOf(paramOf(r))) {
          const i = schemas[sid]?.indexOf(name) ?? -1
          if (i < 0) return null
          k = merge(k, slotKind(sid, i))
        }
        if (tagOf(k) !== K.CLOSURE || k !== core(k) || paramOf(k) === UNKNOWN) return null
        const members = membersOf(paramOf(k))
        return members.length === 1 && typeof members[0] === 'string' ? members[0] : null
      },
      // valOf deliberately declines nullable kinds; payload queries do not.
      valOfExpr: e => valOf(kindOfExpr(e)),
      // Whether the function `e` names may hold a property of its own: one stored on it, or, where any code may have
      // reached it, a program that stores one on some function.
      functionHolds: e => {
        const k = kindOfExpr(e), ids = tagOf(k) === K.CLOSURE && paramOf(k) !== UNKNOWN ? membersOf(paramOf(k)) : null
        if (ids?.some(id => closureProps.get(id)?.size > 0 || closureWild.has(id))) return true
        return (!ids || ids.some(id => escaped.has(id))) && [...ownNames.values()].some(tags => (tags & bitOf(K.CLOSURE)) !== 0)
      },
      // Whether a key `at` that is no index names nothing on the array or string `e`: a Number, a truth value or a
      // missing one spells a number, "true", "false", "null" or "undefined", and no store of the program's put a
      // property under any (none stays on a string).
      missesKey: (e, at) => {
        const k = core(kindOfExpr(e)), named = kindOfExpr(at) & TAGS
        if (named === 0 || (named & ~(bitOf(K.NUMBER) | bitOf(K.BOOL) | NULL_BITS)) !== 0) return false
        if (tagOf(k) === K.STRING) return true
        return tagOf(k) === K.ARRAY && paramOf(k) !== UNKNOWN && numericPropsOf(k) === K.NONE && ATOM_KEYS.every(name => propOf(k, name) === K.NONE)
      },
      arrayNumericPropertiesAbsent: e => { const k = core(kindOfExpr(e)); return tagOf(k) === K.ARRAY && paramOf(k) !== UNKNOWN && numericPropsOf(k) === K.NONE },
      mayBeNullishExpr: e => { const k = kindOfExpr(e); return hasTag(k, K.NULLISH) || hasTag(k, K.ABSENT) },
      // The most `n`, a read `x.length`, answers where it stands (kind.js lengthTop), or null: by what x holds, or held at
      // that read (index.js lengthsRead).
      lengthTop: n => lengthTop(kindOfExpr(n[1])) ?? (lengthsRead.has(n) ? lengthTop(lengthsRead.get(n)) : null),
      // Whether the slot `obj.prop` reads may hold a nullish a store put there, in a shape of
      // the receiver that holds the field (a shape without it is not read through the slot);
      // null where the receiver names no shape holding it.
      slotMayBeNullish: (obj, prop) => {
        const r = core(kindOfExpr(obj))
        if (tagOf(r) !== K.OBJECT || paramOf(r) === UNKNOWN) return null
        let held = false
        for (const sid of shapesOf(paramOf(r))) {
          const i = schemas[sid]?.indexOf(prop) ?? -1
          if (i < 0) continue
          held = true
          const k = slotKind(sid, i)
          if (hasTag(k, K.NULLISH) || hasTag(k, K.ABSENT)) return true
        }
        return held ? false : null
      },
      typedCtorOfExpr: e => { const k = kindOfExpr(e); return tagOf(k) === K.TYPED && typedAux(k) !== UNKNOWN && !isNullable(k) ? ctorFromElemAux(typedAux(k)) : null },
      typedPayloadCtorOfExpr: e => { const k = kindOfExpr(e); return tagOf(core(k)) === K.TYPED && typedAux(k) !== UNKNOWN ? ctorFromElemAux(typedAux(k)) : null },
      // The constructors a typed array of several may be of: a Float32Array or a Float64Array; null where unknown.
      typedCtorsOfExpr: e => { const k = kindOfExpr(e); return tagOf(core(k)) === K.TYPED ? typedCtorsOf(k) : null },
      // A call of a name that holds one of several functions (`colors[c](n)`): the
      // typed array constructor each of them returns, null for one that returns another kind.
      callResultCtors: e => {
        if (!Array.isArray(e) || e[0] !== '()') return null
        const k = kindOfExpr(e[1])
        if (tagOf(k) !== K.CLOSURE || paramOf(k) === UNKNOWN) return null
        return membersOf(paramOf(k)).map(id => { const r = resultOfId(id); return tagOf(core(r)) === K.TYPED && typedAux(r) !== UNKNOWN ? ctorFromElemAux(typedAux(r)) : null })
      },
    }
  }
  // A callable identity: a function name or signature, a closure id or its
  // parameter node (its stable identity through emission), a frame carrying
  // the parameter node as `scope`; null for none.
  const identityOf = x => typeof x === 'string' || typeof x === 'number' ? x
    : x == null ? null : scopeOfParams.get(x) ?? scopeOfSig.get(x) ?? (x.scope != null ? scopeOfParams.get(x.scope) : undefined) ?? null
  // The frozen result contract of a callable (contract.js); an unknown one never completes.
  const resultContract = x => { const f = facts.contracts?.get(identityOf(x)); if (!f) return NONE_CONTRACT; const c = readContract(f); if (!internal && tagOf(c.kind) === K.TYPED) c.kind = pub(c.kind); return c }
  // Storage is shared by layout. Project once at publication, not at every
  // emitter lookup; analysis reads continue to use each construction's slots.
  const storage = internal ? fields : []
  if (!internal) for (let sid = 0; sid < fields.length; sid++) {
    const values = fields[sid]
    if (!values) continue
    const layout = layouts[sid]
    const row = storage[layout] ??= new Array(values.length).fill(K.NONE)
    for (let i = 0; i < values.length; i++) row[i] = pub(join(row[i], pub(values[i])))
  }
  // What a read of `prop` takes from the slot of a value of schema `sid`. Under a name its class answers
  // through a getter the read is no slot's: the instance's slot where a store put one, else what the getter
  // answers (kindOfExpr's member rule), and the slot's kind alone says neither.
  const getterAt = (sid, prop) => { const g = getterOf(prop); return methods.get(sid)?.has(g) === true || methods.get(layouts[sid])?.has(g) === true }
  const fieldKind = (sid, prop) => getterAt(sid, prop) ? K.NONE : storage[sid]?.[schemas[sid]?.indexOf(prop)] ?? K.NONE
  let arrowOfClosure = null
  const arrowsById = () => { const a = []; for (const [node, id] of closures) a[id] = node; return a }
  let deletableLayouts = null
  const hostLayouts = new Set([...facts.hostSchemas].map(sid => layouts[sid]))
  const opaqueLayouts = new Set([...facts.opaqueSchemas].map(sid => layouts[sid]))
  // A bulk field copy keeps the shape, but the copied payload must stand on
  // its own in an array, dictionary or another layout. Source and destination
  // layouts therefore agree on tagged BigInt slots before either is emitted.
  const copiedLayouts = new Set([...facts.copiedSchemas].map(sid => layouts[sid]))
  // Joined receivers can reach generic reads, so their BigInt slots stay tagged.
  for (const id of shapeUnions.values()) if (id !== UNKNOWN)
    for (const sid of shapesOf(id)) opaqueLayouts.add(layouts[sid])
  // A value stored beside a shape's slots is read generically too.
  const sideShapes = k => { if (tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN) for (const sid of shapesOf(paramOf(k))) opaqueLayouts.add(layouts[sid]) }
  for (const m of sideProps.values()) for (const k of m.values()) sideShapes(k)
  for (const k of sideWild.values()) sideShapes(k)
  for (const s of cellShapes.values()) for (const sid of s) opaqueLayouts.add(layouts[sid])
  return {
    ...view(''),
    // Named function/signature, closure id/parameter identity, a function's or
    // closure's block body, or module. A one-parameter arrow's parameter
    // identity is its name (`v => …`): the closure's scope, not a function's.
    at: x => view(scopeOfParams.has(x) ? scopeOfParams.get(x) : typeof x === 'string' || typeof x === 'number' ? x
      : scopeOfSig.get(x) ?? scopeOfBody.get(x) ?? closuresByBody.get(x) ?? (x?.scope != null ? scopeOfParams.get(x.scope) : undefined) ?? ''),
    // The cell of the arrays the construction `n` makes, null for no construction the walk met; and a copy of one makes them too
    // (type/clone.js): what stores its elements and what reads them ask the one cell.
    madeCell: n => cells.has(n) ? cell(cells.get(n)) : null,
    copiedConstruction: (from, to) => { if (cells.has(from)) cells.set(to, cells.get(from)) },
    // Code `to` copied from `from` node for node, run where `from` stood, each name it replaced a value the name takes there (a
    // loop's body the emitter copies out, its counter a literal): what the walk found at a node holds at its copy.
    copied: (from, to) => {
      const walk = (a, b) => {
        if (a === b || !Array.isArray(a) || !Array.isArray(b)) return
        if (siteResults.has(a)) siteResults.set(b, siteResults.get(a))
        if (madeAt.has(a)) madeAt.set(b, madeAt.get(a))
        if (cells.has(a)) cells.set(b, cells.get(a))
        if (objectKinds.has(a)) objectKinds.set(b, objectKinds.get(a))
        if (jsonKinds.has(a)) jsonKinds.set(b, jsonKinds.get(a))
        if (facts.decisions?.has(a)) facts.decisions.set(b, facts.decisions.get(a))
        if (lengthsRead.has(a)) lengthsRead.set(b, lengthsRead.get(a))
        if (a[0] === '[]') for (const found of [presentReads, builtReads, presentStores, indexKeys, risingKeys, steadyStores, facts.fillStores]) if (found.has(a)) found.add(b)
        for (let i = 1; i < a.length; i++) walk(a[i], b[i])
      }
      walk(from, to)
    },
    resultContract,
    valOfKind: valOf,
    valBesidePresence,
    /** The value type of a kind without its nullish part (a guard proved presence). */
    coreValOfKind: k => valOf(core(k)),
    fieldKind,
    hostSchema: sid => hostLayouts.has(sid),
    // Whether the walk met every construction of the layout: not one laid out past it, or constructed past the sites it holds.
    tracked: sid => sid < facts.layoutCount && !facts.untracked.has(sid) && sitesByLayout.has(sid),
    // Whether the program reads one of the layout's names off a value it does not know the shape of.
    readLost: sid => schemas[sid].some(name => facts.lostReads.has(name)),
    // Whether the program makes or names a value of this tag: a runtime arm for
    // a kind it never holds is dead weight.
    holdsKind: tag => hasTag(kindUnion, tag),
    // The names that hold one number for good: name → the number.
    held: facts.held,
    /** name → the literal it holds for good, null, undefined or a truth value (index.js `heldAtoms`). */
    heldAtoms: facts.heldAtoms,
    // Whether dictionaries are all the module's binding `name` holds: each is allocated as one and read as one.
    dictGlobal: name => facts.dictGlobals.has(name),
    // The names a builtin stores into its target object (`Object.assign`).
    assignedProps: facts.assignedProps,
    opaqueSchema: sid => opaqueLayouts.has(sid),
    copiedSchema: sid => copiedLayouts.has(sid),
    // Whether an object of the layout may gain a property beyond its slots: a
    // key stored beside them, a computed store, or a hand-off to code the
    // summary cannot see (a lost shape).
    grownSchema: sid => (sitesByLayout.get(sid) ?? [sid]).some(site => (sideProps.get(site)?.size ?? 0) > 0 ||
      (sideWild.get(site) ?? K.NONE) !== K.NONE || openSchemas.has(site) || facts.opaqueSchemas.has(site)),
    // Whether a store under a key only the run knows may have put a property beside an object of the layout.
    keyedSchema: sid => (sitesByLayout.get(sid) ?? [sid]).some(site => (sideWild.get(site) ?? K.NONE) !== K.NONE || lostSchema(site) && wildStore.all),
    // A layout a `delete` can reach: a deleted receiver's, or any lost layout
    // once a delete went through a receiver of unknown shape.
    deletableSchema: sid => { deletableLayouts ??= new Set([...facts.deletable ?? []].map(s => layouts[s])); return deletableLayouts.has(sid) || (facts.deleteReach?.unknown === true && (opaqueLayouts.has(sid) || hostLayouts.has(sid))) },
    // Whether a delete goes through a receiver of unknown kind, which an Error is.
    deletesUnknown: () => facts.deleteReach?.unknown === true,
    // Construction sites (plan/declare-unseen-keys.js): the ones a literal
    // node makes, whether an object of one can hold a key before its first
    // store unseen (every holder is one the summary names, nothing asks it
    // for its keys or deletes one, no store under a computed name reaches it),
    // the names stored beside its layout in the order the walk met them, and
    // the sets of sites values join (a shape set, a cell's shapes).
    literalSites: node => { const k = objectKinds.get(node); return k !== undefined && tagOf(core(k)) === K.OBJECT && paramOf(k) !== UNKNOWN ? shapesOf(paramOf(k)) : [] },
    // Whether a reader of the view tables (src/wat/assemble/start-fn.js) may
    // meet an object of the layout: a site whose keys an operation lists or
    // tests, or a deep reader reaches, or whose shape the summary loses (at a
    // join, to the host), which code it cannot see may enumerate. A layout no
    // walked code constructs has no objects; one registered after the summary,
    // or constructed past the site capacity, may have any.
    enumerable: sid => sid >= facts.layoutCount || facts.untracked.has(sid) || (sitesByLayout.get(sid) ?? []).some(s =>
      facts.keysSeen.has(s) || facts.deepRead.has(s) || facts.opaqueSchemas.has(s) || facts.hostSchemas.has(s)),
    keysUnseen: sid => !facts.keysSeen.has(sid) && !facts.deepRead.has(sid) && !facts.opaqueSchemas.has(sid) && !facts.hostSchemas.has(sid) && !facts.deletable.has(sid) &&
      !indexedSchemas.has(sid) && (sideWild.get(sid) ?? K.NONE) === K.NONE && !facts.foldedLayouts.has(layouts[sid]),
    sideKeys: sid => [...(sideProps.get(sid)?.keys() ?? [])],
    siteLayout: sid => layouts[sid],
    // The construction sites that may meet, by the class `classOf` says a layout is of: for each class, the sets of its
    // sites one binding, slot, element, property or result holds. `inside(scope)` says the classes a function's own
    // bindings are not asked of (a method's receiver holds every instance), or null for a function not asked at all.
    // What an unknown value holds is not among them (plan/maker-copies.js).
    sitesMet: (classOf, inside) => {
      const out = new Map(), seen = new Set(), NONE = new Set()
      const note = (k, apart) => {
        if (k == null || paramOf(k) === UNKNOWN || !hasTag(k, K.OBJECT)) return
        const id = tagOf(core(k)) === K.OBJECT ? paramOf(k) : holdsCell(k) ? -1 - cell(paramOf(k)) : null
        if (id === null || seen.has(id)) return
        if (apart.size === 0) seen.add(id)
        const by = new Map()
        for (const site of id >= 0 ? shapesOf(id) : cellShapes.get(-1 - id) ?? []) {
          const c = classOf(layouts[site])
          if (c === undefined || apart.has(c)) continue
          const l = by.get(c)
          if (l) l.push(site); else by.set(c, [site])
        }
        for (const [c, sites] of by) if (sites.length > 1) { const l = out.get(c); if (l) l.push(sites); else out.set(c, [sites]) }
      }
      const apart = (scope) => { let s = scope; while (parent.get(s) !== undefined) s = parent.get(s); return inside(s) }
      for (const [scope, names] of declared) { const own = apart(scope); if (own !== null) for (const key of names.values()) note(kinds[key], own) }
      for (const [scope, k] of results) { const own = apart(scope); if (own !== null) note(k, own) }
      for (const slots of fields) for (const k of slots ?? []) note(k, NONE)
      for (const k of elems) note(k, NONE)
      for (const props of [cellProps, sideProps, closureProps]) for (const m of props.values()) for (const k of m.values()) note(k, NONE)
      for (const wild of [cellWild, sideWild, closureWild]) for (const k of wild.values()) note(k, NONE)
      if (mapKeys) for (const k of mapKeys.values()) note(k, NONE)
      return out
    },
    layoutOfSite: site => layouts[site],
    /** Whether an unknown value may be an instance of the layout. */
    layoutLost: layout => (sitesByLayout.get(layout) ?? []).some(lostSchema),
    joinedSites: () => {
      const out = []
      for (const id of shapeUnions.values()) if (id >= SET_BASE && id !== UNKNOWN) out.push(shapesOf(id))
      for (const s of cellShapes.values()) out.push([...s])
      return out
    },
    fieldVal: (sid, prop) => valOf(fieldKind(sid, prop)),
    fieldTypedCtor: (sid, prop) => { const k = fieldKind(sid, prop); return tagOf(k) === K.TYPED && typedAux(k) !== UNKNOWN && !isNullable(k) ? ctorFromElemAux(typedAux(k)) : null },
    fieldSid: (sid, prop) => { const k = fieldKind(sid, prop); return tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN && !isNullable(k) ? paramOf(k) : null },
    resultOf: name => pub(resultOfId(name)),
    resultVal: name => valOf(resultOfId(name)),
    closureResultOf: id => pub(closureResult(id)),
    // the array cell, by root, every result of a function is an array of, or null
    resultCellOf: name => { const k = resultOfId(name); return tagOf(k) === K.ARRAY && paramOf(k) !== UNKNOWN ? cell(paramOf(k)) : null },
    // whether an array of cell `c` (by root) may hold a stored value that is missing, the
    // undefined box itself, beside the holes a construction, a growth or a deletion leaves
    cellStoresAbsent: c => { for (const id of absentStored ?? []) if (cell(id) === c) return true; return false },
    // The closures a closure or closure-set id (calleeOf) names, and a
    // closure's arrow: what a call through a resolved binding runs.
    closureMembers: id => membersOf(id),
    // The one named function a function's own property holds (above).
    propFunction: (fn, prop) => propFunction(fn, prop),
    // The one named function every store the solver saw into a function's own
    // property stored, whatever code it never saw may do; null otherwise.
    storedFunction: (fn, prop) => {
      const own = closureProps.get(fn)?.get(prop)
      if (own === undefined) return null
      const k = merge(own, closureWild.get(fn) ?? K.NONE)
      if (tagOf(k) !== K.CLOSURE || paramOf(k) === UNKNOWN || k !== kind(K.CLOSURE, paramOf(k))) return null
      const members = membersOf(paramOf(k))
      return members.length === 1 && typeof members[0] === 'string' ? members[0] : null
    },
    closureIdOfBody: body => closuresByBody.get(body),
    closureArrow: id => (arrowOfClosure ??= arrowsById())[id] ?? null,
    memberMayBeOwn,
    // Whether some value of the kind `val` may own the member `prop` by one of the program's stores; `mayOwn`: whether one
    // an expression of kind `k` holds may, beside the slots its layout names. `callMayBeOwnOn`, `mayCallOwn`: whether it may
    // own a function there, which a call of the name reaches in the builtin's place; `slotMayCall`: some object by a slot.
    memberMayBeOwnOn: (prop, val) => mayOwn(ownNames, prop, kindOfVal(val) & BUILTIN_OWNERS),
    callMayBeOwnOn: (prop, val) => mayOwn(ownCalled, prop, kindOfVal(val) & BUILTIN_OWNERS),
    mayOwn: (prop, k) => mayOwnMember(k, prop),
    mayCallOwn: (prop, k) => mayCallOwn(k, prop),
    slotMayCall,
    // Whether any value of the program may hold a function under the name, stored on it or in a slot of its layout.
    anyMayCall: prop => mayOwn(ownCalled, prop, OWNERS) || slotMayCall(prop),
    // Whether some object of the program holds a member of the name itself: a field, a getter, a class's method.
    objectHolds,
    // Whether the host may call a function of the program it was handed: one the walk saw reach it, or any that left the
    // walk's sight where a value it knows nothing of did.
    hostCalls: () => facts.hostClosures.size > 0 || facts.hostUnseen && escaped.size > 0,
    causedErrors,
    typedPropertiesAbsent: () => elems[typedProps] === K.NONE && [...typedPropsByAux.values()].every(c => elems[c] === K.NONE),
    hasTypedFields: fields.some(a => a?.some(k => tagOf(k) === K.TYPED && typedAux(k) !== UNKNOWN && !isNullable(k))),
    escaped: facts.escaped,
    // The names the program stores on the arrays of a cell, or on arrays of
    // unknown cell (-1), by a literal key: a computed key's name is the
    // dynamic path's (compile/array-records.js).
    arrayRecordNames: c => c < 0 ? [...strayProps ?? []] : [...(cellProps.get(c)?.keys() ?? [])],
    // The array cells holding a named property, each by its root once.
    arrayRecordCells: () => { const out = new Set(); for (const c of propArrays ?? []) out.add(cell(c)); return [...out] },
    // The array cells, by root, whose arrays may keep their elements as raw
    // Numbers (compile/numeric-arrays.js): every element a Number and none a
    // hole (the cell's kind is NUMBER alone), every array of the cell made by a
    // construction the emitter tags, none handed to the host. The uses the
    // census reads decide the rest.
    // Returns the constructions, node → cell, of every candidate.
    // `words`: those that may keep whole ones as words (compile/word-elements.js), a hole, undefined
    // or null among the Numbers, each made by a literal or `new Array` of no spread, which copies
    // another array's elements as they are.
    numericArrayCandidates: (words = false) => {
      const whole = (n) => (n[0] === '[' ? n.slice(1) : n[1] === 'new.Array' ? siteArgs(n) : null)?.some(isSpread) === false
      // (elements bounded past a signed word, flags in the 32nd bit among them, or bounded fractions are none)
      const holdsWords = (c) => { const r = elemNums?.[c]; return !r || !Number.isFinite(r.lo) || !Number.isFinite(r.hi) || r.int && r.lo >= -2147483648 && r.hi <= 2147483647 }
      const bad = new Set(), out = new Map()
      for (const [node, id] of cells) {
        const c = cell(id)
        if (bad.has(c)) continue
        const tags = (words ? core(elems[c]) : elems[c]) & TAGS
        if (!taggedConstruction(node) || words && !(whole(node) && holdsWords(c)) || tags !== bitOf(K.NUMBER) || hostArrays.has(c)) bad.add(c)
        else out.set(node, c)
      }
      for (const [node, c] of out) if (bad.has(c)) out.delete(node)
      return out
    },
    /** The truth an `if` or `?:` test has on every run, or null. */
    decisionOf: n => facts.decisions?.get(n) ?? null,
    /** The statement reads through a receiver held only missing on every path through it: it always throws (index.js missingReads). */
    alwaysThrows: n => facts.throws?.has(n) === true,
  }
}
