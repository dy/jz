/**
 * Schema subsystem — object property layout registration, lookup, boxing.
 *
 * Owns: register, find, isBoxed, emitInner on ctx.schema.
 * Used by: core.js (property dispatch), object.js (literals), prepare.js (tracking).
 *
 * @module schema
 */

import { typed, asF64, asI64, canonicalNumberIR, fromI64, rawBigInt, unboxBigInt } from '../src/ir.js'
import { emit } from '../src/bridge.js'
import { BIGINT, K, NUMBER, NULL_BITS, tagOf } from '../src/summary/kind.js'
import { VAL, lookupValType, repOf } from '../src/reps.js'
import { ctx, inc, declGlobal } from '../src/ctx.js'
import { BRAND, isBrand, canonicalKeyOrder, isArrayIndexKey, schemaKey, layoutView, accessorOf, ACCESSOR_GET, ACCESSOR_SET } from '../src/ast.js'
import { ERR_CLASS_NAMES, ERR_SCHEMA_PROPS, CAUSED_ERR_PROPS } from '../err-codes.js'
import { PROMISE_KEYS } from '../src/std/async.js'

// A promise (std/async.js) keeps its state in slots, none its own property
// in JS (`then`, `catch` and `finally` are Promise.prototype's): own-property
// reflection sees none of them (ctx.schema.inherited), nor does enumeration
// (JSON.stringify gives `{}`) in a program whose code enumerates
// (`enumerates`); one that never does pays nothing.
const PROMISE_KEY = schemaKey(canonicalKeyOrder(PROMISE_KEYS))
// A class's private name (`#x`) is a slot of its instances' layout, no property.
const isPrivateName = (n) => typeof n === 'string' && n[0] === '#'
const hidePromise = () => {
  const names = ctx.schema.list[ctx.schema.promiseSid]
  ctx.schema.hidden.set(names, new Set(names))
  ctx.schema.hiddenViews = true
}

export { ENUM_DATA, ENUM_GET, ENUM_SET } from '../src/ast.js'

/** A layout's slot, loaded as `value`, for a consumer that takes a value of any kind: a slot of BigInts in their bits
 *  (ctx.schema.slotBits) gives a box; one of Numbers alone, which keeps each as it came, the one NaN for any
 *  (src/bridge.js storedFieldValue). Of an object `obj` whose layout is not known here the runtime asks
 *  (module/collection.js __schema_value). It takes no local of the frame: a read behind a layout's guard may be hoisted
 *  into another (module/core.js emitSchemaSlotGuardedMulti). */
export function schemaValueIR(obj, slot, value, sid = -1) {
  if (sid >= 0 && typeof slot === 'number') {
    const prop = ctx.schema.list[sid]?.[slot]
    if (ctx.schema.slotBits(sid, prop)) { inc('__box_bigint'); return typed(['call', '$__box_bigint', value], 'f64') }
    return ctx.summary?.fieldKind(sid, prop) === NUMBER ? canonicalNumberIR(typed(value, 'f64')) : value
  }
  // (its module: a program that reads no key by its text has not asked for it)
  ctx.module.include('collection')
  inc('__schema_value')
  return ['f64.reinterpret_i64', ['call', '$__schema_value', asI64(typed(obj, 'f64')),
    typeof slot === 'number' ? ['i32.const', slot] : slot, ['i64.reinterpret_f64', value]]]
}

/** `value`, as a place of any kind holds it, for the slot `prop` of the layout `sid`: out of its box where the slot holds
 *  BigInts in their bits. */
export const slotStored = (sid, prop, value) =>
  ctx.schema.slotBits(sid, prop) ? rawBigInt(fromI64(unboxBigInt(typed(value, 'f64')))) : value

/** The program's slots that hold BigInts in their bits, each its layout's id times 65,536 and its place in the layout:
 *  what the runtime's own reader and writer of a slot, which know the object alone, ask (module/collection.js
 *  __schema_bits). */
export const bitSlots = () => {
  const out = []
  if (ctx.plans.bigint) for (let sid = 0; sid < ctx.schema.list.length; sid++) {
    const names = ctx.schema.list[sid]
    for (let i = 0; i < names.length; i++) if (ctx.schema.slotBits(sid, names[i])) out.push(sid * 65536 + i)
  }
  return out
}

/** Enumeration's view of a layout in this program (src/ast.js layoutView):
 *  Object.keys, values and entries, for-in, spread, Object.assign,
 *  JSON.stringify see an object literal's accessor as the
 *  one property it defines, and none of the slots the layout hides
 *  (ctx.schema.hidden: an Error's `message` and `name`). Null for a layout
 *  with neither. `own` is own-name reflection's view instead: it retains the
 *  non-enumerable slots and leaves out those that are no own property
 *  (ctx.schema.inherited). */
export const enumView = (names, own = false) => layoutView(names, ctx.transform.literalAccessorNames, (own ? ctx.schema.inherited : ctx.schema.hidden).get(names))

/** Property lookup's view: every slot, an accessor by its name. */
export const memberView = (names) => layoutView(names, ctx.transform.literalAccessorNames, null)

/** A layout's row in a runtime view table (src/wat/assemble/start-fn.js, the
 *  host's `jz:views`): its view, less what its private names alone ask for
 *  where no reader of the table meets its objects (ctx.schema.unread). */
export const rowView = (names, own = false) => {
  if (!ctx.schema.unread.has(names)) return enumView(names, own)
  let rest = null
  for (const n of (own ? ctx.schema.inherited : ctx.schema.hidden).get(names) ?? []) if (!isPrivateName(n)) (rest ??= new Set()).add(n)
  return layoutView(names, ctx.transform.literalAccessorNames, rest)
}

/** Property lookup includes class accessors hidden from enumeration. */
export const accessorTable = () => ctx.transform.literalAccessorNames?.size && [...ctx.schema.hidden].some(([names, slots]) =>
  names.some(name => slots.has(name) && accessorOf(name, ctx.transform.literalAccessorNames)))
  ? '__schema_member_view' : '__schema_view'

/** Whether own-name reflection needs a view: some layout has an accessor or a
 *  slot that is no own property, beside the private names of one no reader
 *  meets (rowView). */
export const ownViewsOn = () => {
  if (ctx.schema.views) return true
  for (const [names, slots] of ctx.schema.inherited) {
    if (!ctx.schema.unread.has(names)) return true
    for (const n of slots) if (!isPrivateName(n)) return true
  }
  return false
}

/** Whether code the program lowers builds an object literal with an accessor:
 *  the runtime view table (`__schema_view`, src/wat/assemble/start-fn.js), every
 *  path that reads it (enumeration, JSON, the computed-key kernels, the data
 *  copy) and the data copy the module exports turn on with it, and a program
 *  without one, or with one only in code nothing reaches, pays nothing. Settled
 *  after the plan (settleViews). */
/** The layouts with rows in the per-layout side tables (the key index and the
 *  view tables, src/wat/assemble/start-fn.js): the program's own, laid out when
 *  the tables are, 0 before. A layout registered at run time (JSON.parse, past
 *  the program's) has no row, and a table its id would index ends before it. */
export const schemaRows = () => {
  if (!ctx.scope.globals.has('__schema_rows')) declGlobal('__schema_rows', 'i32', 0, { mut: false })
  return '__schema_rows'
}
/** WAT: whether layout id `sid` (an i32 expression) has a side-table row. */
export const hasSchemaRow = (sid) => `(i32.lt_u ${sid} (global.get $${schemaRows()}))`

export const viewsOn = () => ctx.schema.views === true

/** Whether enumeration may meet a view: an accessor's (viewsOn) or a layout's
 *  hidden slots, which an Error the program constructs or catches carries.
 *  Enumeration reads the view table then; the property kernels, which reach
 *  hidden slots as the slots they are, need no view for them. */
export const enumViewsOn = () => ctx.schema.views || ctx.schema.hiddenViews

/** Settle viewsOn and enumViewsOn over `roots`, the prepared bodies the program lowers. */
export function settleViews(roots) {
  const acc = ctx.transform.literalAccessorNames
  ctx.schema.views = !!acc?.size && roots.some(r => buildsView(r, acc))
  // A class's private names ask for a view of its layout where a reader of
  // the view tables may meet its objects (summary/query.js `enumerable`).
  const enumerable = ctx.summary?.enumerable, unread = ctx.schema.unread
  unread.clear()
  let privateViews = false
  ctx.schema.list.forEach((names, sid) => {
    if (!ctx.schema.brandOf(sid) || !names.some(isPrivateName)) return
    if (enumerable && !enumerable(sid)) unread.add(names)
    else privateViews = true
  })
  ctx.schema.hiddenViews = !!ctx.transform.classMembers?.size || roots.some(seesHidden) || privateViews
  ctx.schema.enumerates = roots.some(enumerates)
  if (ctx.schema.enumerates && ctx.schema.promiseSid != null) hidePromise()
}

// Code that lists an object's own keys: a for-in (prepared: its keys are
// `__keys_ro`'s), an object spread or rest, the builtins that enumerate.
const ENUMERATING = /^(JSON\.stringify|Object\.(keys|values|entries|assign|getOwnPropertyNames)|structuredClone|__keys_ro)$/
const enumerates = (n) => {
  if (!Array.isArray(n)) return false
  if (n[0] === 'for' && Array.isArray(n[1]) && n[1][0] === 'in') return true
  if (n[0] === '()' && typeof n[1] === 'string' && ENUMERATING.test(n[1])) return true
  if (n[0] === '{}' && n.slice(1).some(p => Array.isArray(p) && (p[0] === '...' || p[0] === ',' && p.slice(1).some(q => Array.isArray(q) && q[0] === '...')))) return true
  for (let i = 1; i < n.length; i++) if (enumerates(n[i])) return true
  return false
}

// A RegExp or Error the code constructs, or a bound catch which may hold
// an Error the runtime threw, carries non-enumerable own slots.
const seesHidden = (n) => {
  if (!Array.isArray(n)) return false
  if (n[0] === '//' || n[0] === '()' && ERR_CLASS_NAMES.includes(n[1])) return true
  if (n[0] === 'catch' && typeof n[2] === 'string') return true
  for (let i = 1; i < n.length; i++) if (seesHidden(n[i])) return true
  return false
}

// An object literal with an accessor's slot (`x__get`, `x__set`) in `n`.
const buildsView = (n, acc) => {
  if (!Array.isArray(n)) return false
  if (n[0] === '{}') {
    const props = n.length === 2 && Array.isArray(n[1]) && n[1][0] === ',' ? n[1].slice(1) : n.slice(1)
    if (props.some(p => Array.isArray(p) && p[0] === ':' && accessorOf(p[1], acc))) return true
  }
  for (let i = 1; i < n.length; i++) if (buildsView(n[i], acc)) return true
  return false
}

/** The keys a layout enumerates: its slots, or its view's (an accessor pair
 *  is the one key it defines, a hidden slot none). */
export const enumKeys = (names) => enumView(names)?.map(e => e.key) ?? names

// The property a slot holds: an accessor's slot holds its name's.
const slotKey = (n) => n.endsWith(ACCESSOR_GET) ? n.slice(0, -ACCESSOR_GET.length) : n.endsWith(ACCESSOR_SET) ? n.slice(0, -ACCESSOR_SET.length) : n

/** A layout's own properties, what hasOwnProperty answers for: the keys it
 *  enumerates and those it hides, an accessor's by its name, none of the
 *  slots that are no own property (ctx.schema.inherited). */
export const ownKeys = (names) => {
  const hidden = ctx.schema.hidden.get(names), inherited = ctx.schema.inherited.get(names)
  if (!hidden && !inherited) return enumKeys(names)
  const own = new Set(enumKeys(names))
  if (hidden) for (const n of names) if (hidden.has(n)) own.add(slotKey(n))
  if (inherited) for (const n of inherited) own.delete(slotKey(n))
  return [...own]
}

/** The keys `in` finds on a layout: its own and its prototype's members. */
export const presentKeys = (names) => {
  const inherited = ctx.schema.inherited.get(names)
  if (!inherited) return ownKeys(names)
  const keys = new Set(ownKeys(names))
  for (const n of inherited) if (!isPrivateName(n)) keys.add(slotKey(n))
  return [...keys]
}

/** The schema ids whose layouts hold the property `key` (its slot, or an
 *  accessor's) as no own property. */
export const inheritingSids = (key) => {
  const sids = []
  for (let sid = 0; sid < ctx.schema.list.length; sid++) {
    const inherited = ctx.schema.inherited.get(ctx.schema.list[sid])
    if (inherited && (inherited.has(key) || inherited.has(key + ACCESSOR_GET) || inherited.has(key + ACCESSOR_SET))) sids.push(sid)
  }
  return sids
}

/** Initialize schema helpers on ctx. Called once per compilation from core module. */
export function initSchema(ctx) {
  // key → schemaId for O(1) dedupe; prop → [{id, slot}] for O(matches) structural find.
  const byKey = new Map()
  const byProp = new Map()
  ctx.schema._byProp = byProp

  // `salt` (optional): forces a schema id DISTINCT from every other registration
  // of the identical prop list, without adding a source-visible property to
  // that list. Used by Error classes and user classes (ast.js BRAND).
  const brandBySid = new Map(), sidByBrand = new Map()   // a class brand and its schema id, both ways
  ctx.schema.register = (props, salt) => {
    // Slot order is enumeration order: array-index keys first, ascending.
    props = canonicalKeyOrder(props)
    const key = schemaKey(props, salt)
    const existing = byKey.get(key)
    if (existing != null) return existing
    const id = ctx.schema.list.push(props) - 1
    byKey.set(key, id)
    if (key === PROMISE_KEY) {
      ctx.schema.promiseSid = id
      ctx.schema.inherited.set(props, new Set(props))
      if (ctx.schema.enumerates) hidePromise()
    }
    for (let i = 0; i < props.length; i++) {
      const p = props[i]
      let bucket = byProp.get(p)
      if (!bucket) byProp.set(p, bucket = [])
      bucket.push({ id, slot: i })
    }
    // A class instance's literal salts with its brand (ast.js BRAND): the
    // schema is the class's own, found again from the id.
    if (salt && isBrand(salt)) {
      brandBySid.set(id, salt); sidByBrand.set(salt, id)
      // its members are the prototype's, its private names no property:
      // neither enumerates nor is an own property of the instance
      const members = ctx.transform.classMembers?.get(salt), privates = props.filter(isPrivateName)
      if (members || privates.length) {
        const slots = privates.length ? new Set([...(members ?? []), ...privates]) : members
        ctx.schema.hidden.set(props, slots)
        ctx.schema.inherited.set(props, slots)
        if (privates.length) ctx.schema.hiddenViews = true
      }
    }
    return id
  }
  /** Takes back the layouts registered since the list held `count`: none of them is a value's (plan/maker-copies.js). */
  ctx.schema.takeBack = (count) => {
    for (let id = ctx.schema.list.length; id-- > count;) {
      const props = ctx.schema.list.pop(), brand = brandBySid.get(id)
      byKey.delete(schemaKey(props, brand))
      for (const p of props) byProp.get(p).pop()
      ctx.schema.hidden.delete(props); ctx.schema.inherited.delete(props)
      if (brand !== undefined) { brandBySid.delete(id); sidByBrand.delete(brand) }
    }
  }
  /** The class brand a schema was registered under, or null for a plain shape. */
  ctx.schema.brandOf = (id) => brandBySid.get(id) ?? null
  /** Every (sid, class) pair as `Name#id`, unique within the compilation: the
   *  `jz:brand` section carries them, so interop keeps two classes of one
   *  field list apart (the id is the brand's; the name is for the host). */
  ctx.schema.brandEntries = () => [...brandBySid].map(([sid, brand]) => [sid, `${ctx.transform.classes?.get(brand)?.name ?? 'class'}#${brand.slice(BRAND.length)}`])
  /** The schema id of a class brand, or null while no instance literal has registered it. */
  ctx.schema.sidOfBrand = (brand) => sidByBrand.get(brand) ?? null

  // === Error-class brand (see .work/archive/todo.md §deletion-sweep redesign) ===
  //
  // Class identity lives in the SCHEMA ID itself — the NaN-box aux bits every
  // OBJECT pointer already carries — not in a source-visible/spellable slot.
  // Each of the 7 built-in Error classes gets its OWN sid via the `salt`
  // parameter above (all 7 share the identical PHYSICAL prop list
  // ['message','name'], so `.message`/`.name` dot-access, JSON.stringify, dyn
  // GET/SET/DELETE, and enumeration all see two perfectly ordinary schema
  // slots — no reserved name, nothing to filter, nothing to un-spell). Nothing
  // in source can forge or corrupt a pointer's own tag/aux bits (unlike a
  // memory slot, which a computed write can reach) — this is a REAL hidden
  // brand, not a property convention enforced by prepare-time rejection.
  // Idempotent per class name (register's own content+salt dedupe), so it
  // doesn't matter whether the constructor call site or an `instanceof`/
  // `toStrI64` check site runs first — whichever runs first mints the id, the
  // other reuses it.
  const errorSidByClass = new Map()   // className → sid
  const causedSidByClass = new Map()  // className → the sid of those made with a cause
  const errorClassBySid = new Map()   // sid → className (reverse index)
  ctx.schema.errorSid = (className, caused = false) => {
    const byClass = caused ? causedSidByClass : errorSidByClass
    let id = byClass.get(className)
    if (id == null) {
      const props = caused ? CAUSED_ERR_PROPS : ERR_SCHEMA_PROPS
      id = ctx.schema.register(props, className)
      // `message` and `cause` are an Error's own, `name` its class's; none enumerates
      ctx.schema.hidden.set(ctx.schema.list[id], new Set(props))
      ctx.schema.inherited.set(ctx.schema.list[id], new Set(['name']))
      byClass.set(className, id)
      errorClassBySid.set(id, className)
    }
    return id
  }
  /** The sids an Error of the class may have: its own, and that of one made with a cause where the program may make one. */
  ctx.schema.errorSids = (className) => ctx.summary?.causedErrors.has(className) || causedSidByClass.has(className)
    ? [ctx.schema.errorSid(className), ctx.schema.errorSid(className, true)] : [ctx.schema.errorSid(className)]
  /** True iff `id` is one of the (lazily minted) Error-class schema ids. */
  ctx.schema.isErrorSid = (id) => errorClassBySid.has(id)
  /** className for an Error-class sid, or null. */
  ctx.schema.errorClassOf = (id) => errorClassBySid.get(id) ?? null
  /** Every (sid, className) pair minted so far — src/compile/index.js's
   *  'jz:errcls' custom-section writer walks this to hand interop.js the
   *  host-side sid→class map it needs (a compiled module has no other way to
   *  recover compile-time schema-id semantics — see interop.js decodeThrown). */
  ctx.schema.errorSidEntries = () => errorClassBySid

  /** schemaId for a variable name: ValueRep first, then module-level ctx.schema.vars.
   *  Both paths exist because vars covers names without a per-function ValueRep
   *  (prepare-phase rest/destructure tracking, module-level autoboxes).
   *  Poisoned names (shape-disagreeing assignments, see prepare's
   *  bindSchema) resolve to NO schema regardless of store: a fixed-slot
   *  read against one literal's layout would misread the other sources. */
  ctx.schema.idOf = (name) => {
    // PROPERTY-KIND TRACING (§19/§20): a `.`-node receiver (`ctx.schema`, not
    // a bare name) chain-resolves through slotObjSids instead — see chainSid's
    // own doc comment above for the walk and its fail-closed discipline.
    if (typeof name !== 'string') return ctx.schema.chainSid(name, ctx.schema.idOf)
    // A branch-local runtime schema guard is stronger than durable flow facts:
    // inside its fast arm even a deliberately-poisoned union binding has one
    // exact layout. The guarded slow arm retains the ordinary dynamic path.
    const refined = ctx.func.refinements?.get(name)?.schemaId
    if (refined != null) return refined
    // The shared map holds prepare/module layouts. Specialized variants keep
    // the source's binding names, so inferred local layouts belong only in reps.
    return ctx.schema.poisoned?.has(name) ? undefined
      : repOf(name)?.schemaId ?? ctx.schema.vars.get(name)
  }

  /** Resolve variable name to its schema props array, or null. */
  ctx.schema.resolve = (varName) => {
    const id = ctx.schema.idOf(varName)
    return id != null ? ctx.schema.list[id] : null
  }

  /** Check if variable has a boxed schema (slot 0 = __inner__). */
  ctx.schema.isBoxed = (varName) => {
    const id = ctx.schema.idOf(varName)
    return id != null && ctx.schema.list[id]?.[0] === '__inner__'
  }

  /** Emit code to load the inner value (slot 0) of a boxed variable. */
  ctx.schema.emitInner = (varName) => {
    inc('__ptr_offset')
    return typed(['f64.load', ['call', '$__ptr_offset', ['i64.reinterpret_f64', asF64(emit(varName))]]], 'f64')
  }

  /** Find property index by variable schema or structural subtyping.
   *  Returns -1 to signal "use dynamic lookup" in four cases:
   *    1. Variable has precise schema but schema lacks the property
   *    2. Receiver is a string variable, but its valType is unknown or not OBJECT
   *    3. Receiver is not a string variable (varName == null) — no type evidence
   *    4. Structural search finds the property at inconsistent offsets across schemas
   *  Case 4 is a real ambiguity — the caller must route to runtime dispatch.
   *
   *  Named `slotOf`, not `find`: under self-compile the compiler calls this as
   *  `ctx.schema.find(...)` on the statically-untyped `ctx.schema` receiver, and
   *  `find` collides with `Array.prototype.find` — the method-call dispatcher
   *  hijacks it into a bogus array `find` (predicate scan), returning null. Every
   *  schema-slot property read then mis-resolved through jz.wasm (e.g. a boxed
   *  `Object.assign(arr, {p}); arr.p`). A non-builtin name dispatches correctly.
   *  Mirrors the abi string `concat`→`cat` rename for the same root cause. */
  ctx.schema.slotOf = (varName, prop) => {
    // A branch-local guarded schema UNION may not have one sid, but if every
    // member agrees on this field's slot the fixed offset is still exact.
    // (A slot answered for several layouts is one none of them holds in bits: those are read and written where the one
    // layout is known, idOf, or by the runtime.)
    const refined = ctx.func.refinements?.get(varName), among = refined?.schemaSlots?.get(prop)
    if (among != null && (refined.schemaId != null || !refined.schemaIds?.some(sid => ctx.schema.slotBits(sid, prop)))) return among
    // Precise: variable has known schema
    const id = ctx.schema.idOf(varName)
    if (id != null) return ctx.schema.list[id]?.indexOf(prop) ?? -1
    // CLOSED schema union (rep channel — `const o = rows[i]` over a proven
    // heterogeneous stream): when every member schema lays `prop` at ONE slot,
    // the fixed offset is exact with NO runtime guard — the union's closure is
    // the proof (the tag read `o.k` @ slot 0 across all variants). A member
    // lacking the prop, or slot disagreement, falls through to dynamic dispatch.
    if (typeof varName === 'string') {
      const set = repOf(varName)?.schemaIdSet
      if (set?.length) {
        let slot = null
        for (const sid of set) {
          const idx = ctx.schema.list[sid]?.indexOf(prop) ?? -1
          if (idx < 0 || (slot != null && slot !== idx) || ctx.schema.slotBits(sid, prop)) { slot = null; break }
          slot = idx
        }
        if (slot != null) return slot
      }
    }
    // Structural subtyping requires positive evidence the receiver is OBJECT.
    // Without it (varName is null, or its valType is unknown / not OBJECT) we
    // can match HASH/ARRAY/etc. values as if they had OBJECT layout, producing
    // slot reads on unrelated memory. Funnel those through dynamic dispatch.
    if (typeof varName !== 'string') return -1
    // Poisoned names hold objects of KNOWN-disagreeing shapes; the structural
    // closed-world bet (receiver is one of the schemas containing the prop) is
    // exactly wrong for them — its other shapes may lack the prop while another
    // value occupies the would-be slot. Always dynamic.
    if (ctx.schema.poisoned?.has(varName)) return -1
    const vt = lookupValType(varName)
    if (vt !== VAL.OBJECT) return -1
    // Structural subtyping — sound only under the FULL closed-world condition:
    // the prop lives at the SAME slot in EVERY registered schema, so whatever
    // sid this OBJECT receiver carries, the slot is right. Checking only the
    // schemas that CONTAIN the prop (the old form) bet that no other schema's
    // instance could flow here — wrong the moment two shapes share a binding:
    // `p.x` on a {z,w,q} receiver read z (slot 0 of a foreign schema), and the
    // write sibling `p.x = v` CORRUPTED z. Receivers with a genuinely unique
    // prop still devirtualize via guardedSlotOf's runtime-guarded path.
    const bucket = byProp.get(prop)
    if (!bucket || bucket.length !== ctx.schema.list.length) return -1
    const slot = bucket[0].slot
    for (let i = 0; i < bucket.length; i++) if (bucket[i].slot !== slot || ctx.schema.slotBits(bucket[i].id, prop)) return -1
    if (typeof process !== 'undefined' && process.env?.JZ_DBG_SLOTOF)
      console.error('[slotof-structural]', varName, '.', prop, 'slot', slot, 'bucket', bucket.length, 'of', ctx.schema.list.length, 'schemas')
    return slot
  }

  /** Devirtualization guard for a receiver whose static type is fully unknown
   *  (valTypeOf gives up entirely — no OBJECT proof at all, unlike `slotOf`'s
   *  structural fallback which *requires* one). Returns `{sid, slot}` when
   *  `prop` names a field on exactly ONE registered schema anywhere in the
   *  program — the subscript dispatch-descriptor pattern (`d.op`/`d.l`/`d.word`)
   *  and jz's own emit-table/IR-node reads under self-compile both flow through a
   *  parameter or array element the static analysis never pins to VAL.OBJECT,
   *  even though every value that ever reaches the read is, in practice, that
   *  one schema. Unlike `slotOf`, the caller MUST runtime-guard the read (a
   *  masked NaN-box compare proving tag==OBJECT && aux==sid at once — see
   *  module/core.js's emitSchemaSlotGuarded) rather than trusting it
   *  unconditionally: with no static OBJECT evidence, the receiver could
   *  legitimately be anything, and the guard is what makes that safe. Two or
   *  more distinct schemas sharing the name (bucket.length > 1) is left to
   *  dynamic dispatch — a multi-way guard chases diminishing returns the
   *  common case (a genuine program-wide-unique field name) doesn't need. */
  /** The {sid, slot} guards for `prop` over the member shapes of a receiver
   *  (summary shapesOfExpr): the shapes naming it, in set order. Null when no
   *  member names it or the set is too wide to test one by one. */
  ctx.schema.guardsFor = (shapes, prop) => {
    if (!shapes || shapes.length > 8) return null
    const guards = []
    for (const sid of shapes) { const slot = ctx.schema.list[sid]?.indexOf(prop) ?? -1; if (slot >= 0) guards.push({ sid, slot }) }
    return guards.length ? guards : null
  }
  /** The guards of a receiver that is one of a few layouts and nothing else: the summary holds
   *  it an object that is there and lists its layouts (`shapes`, or the expression's), and every
   *  one holds `prop`. The last then needs no test, and no dynamic arm stands behind the chain.
   *  Null otherwise, at the reference levels (pass `closedLayouts`), and at the size tier,
   *  which shares the dispatcher's call instead of a chain a read (module/core.js shapeGuardsOn). */
  ctx.schema.closedGuardsFor = (obj, prop, shapes = null) => {
    if (ctx.transform.optimize?.closedLayouts === false || ctx.transform.optimize?.leanRuntime) return null
    const view = ctx.summary?.at(ctx.func.current), k = view?.kindOfExpr(obj)
    if (k == null || tagOf(k) !== K.OBJECT || (k & NULL_BITS) !== 0) return null
    shapes ??= view.shapesOfExpr(obj)
    if (!shapes || shapes.length > 4) return null
    const guards = []
    for (const sid of shapes) { const slot = ctx.schema.list[sid]?.indexOf(prop) ?? -1; if (slot < 0) return null; guards.push({ sid, slot }) }
    return guards
  }
  ctx.schema.guardedSlotOf = (prop) => {
    const bucket = byProp.get(prop)
    if (!bucket || bucket.length !== 1) return null
    return { sid: bucket[0].id, slot: bucket[0].slot }
  }

  /** Resolve the monomorphic slot value-type for `varName.prop`, or null.
   *  Precise path only: requires the variable to have a bound `schemaId`
   *  (ValueRep or `ctx.schema.vars`). Structural-subtyping is intentionally
   *  off — without per-call-site flow inference, structural agreement on a
   *  slot can lead `analyzeValTypes` to bind locals as VAL.NUMBER (or other
   *  kinds) when in fact the holder isn't an object of any registered
   *  schema. That mistyping then routes downstream property accesses
   *  through __hash_get instead of __dyn_get_any, growing the binary. */
  // Post-census belt for every slot-fact reader: a sid registered AFTER the
  // censuses ran (the JSON emitters, spread/assign merge — extern slot
  // writers) or hazarded by the write scan answers null/false even though the
  // census maps never saw it. Census-time poisoning covers plan-known sids;
  // this covers emit-time registrations at O(1) per read.
  // `kindSafeOk` (slotVT only): kind-safe sids' sample KINDS were observed
  // into slotTypes at the census, so the kind reader may trust the map —
  // unless the entry is a null-kinds emit-belt fallback. Value-level readers
  // (intCertain, elem-ctors) always fail closed on kind-safe sids: the JSON
  // parser writes arbitrary doubles/values within the sample's kinds.
  const slotHazarded = (id, prop, kindSafeOk = false) => {
    if (ctx.schema.externSlotSids?.has(id)) return true
    const hz = ctx.schema.slotWriteHazards
    if (!hz) return false
    if (hz.kindSafeSids?.has(id) && (!kindSafeOk || hz.kindSafeSids.get(id) == null)) return true
    return hz.pointsTo === 'ALL' || hz.pointsTo.has(id) || hz.props.has(prop) ||
      (hz.numeric && /^(0|[1-9][0-9]*)$/.test(String(prop)))
  }

  // A chain follows the same settled slot shapes as every other reader.
  ctx.schema.chainSid = (node, resolveBare, depth = 0) => {
    if (typeof node === 'string') return resolveBare(node)
    if (depth > 32 || !Array.isArray(node) || node[0] !== '.' || typeof node[2] !== 'string') return null
    const parentSid = ctx.schema.chainSid(node[1], resolveBare, depth + 1)
    if (parentSid == null) return null
    return ctx.summary?.fieldSid(parentSid, node[2]) ?? null
  }

  /** Raw by-sid form for callers that resolve the receiver's schema themselves
   *  (narrow's per-call-site schema census — live refinements/reps aren't
   *  reachable there, same reason slotTypedCtorBySid exists below). No
   *  refinement-union branch: a call-site fact is one resolved sid, never a
   *  branch-local refinement's multi-sid union. */
  ctx.schema.slotVTBySid = (id, prop) => id == null ? null : ctx.summary?.fieldVal(id, prop) ?? null

  ctx.schema.slotVT = (varName, prop) => {
    const ids = ctx.func.refinements?.get(varName)?.schemaIds
    if (ids?.length) {
      let kind = null
      for (const id of ids) {
        if (slotHazarded(id, prop, true)) return null
        const k = ctx.schema.slotVTBySid(id, prop)
        if (k == null || (kind != null && kind !== k)) return null
        kind = k
      }
      return kind
    }
    return ctx.schema.slotVTBySid(ctx.schema.idOf(varName), prop)
  }

  /** Resolve the monomorphic typed-array ctor for `varName.prop`, or null.
   *  Same precise-path discipline as slotVT. Additionally gated on the prop
   *  never appearing as a WRITE target anywhere in the program
   *  (ctx.types.writtenProps): the ctor drives raw typed loads/stores, so a
   *  single `o.twRe = somethingElse` anywhere must keep the dynamic path —
   *  object-literal initial values are not writes and don't poison. */
  // `idOf` is a representation fact (this binding is a heap pointer of that
  // schema); the summary's `sidOf` is a kind fact (every value reaching the
  // binding has that shape, a parameter's arguments included). A slot's kind
  // follows the kind fact, whichever way the binding is materialized.
  ctx.schema.slotTypedCtorAt = (varName, prop) =>
    ctx.schema.slotTypedCtorBySid(ctx.schema.idOf(varName) ?? ctx.summary?.at(ctx.func.current).sidOf(varName), prop)

  /** Raw by-sid form for callers that resolve the receiver's schema themselves
   *  (narrow's per-caller localSids — live reps aren't trustworthy there). */
  ctx.schema.slotTypedCtorBySid = (id, prop) => id == null ? null : ctx.summary?.fieldTypedCtor(id, prop) ?? null

  /** Program-wide census ctor for a bare `.prop` read with NO receiver evidence
   *  — the SPECULATIVE sibling of slotTypedCtorBySid (guardedSlotOf's contract):
   *  every schema that declares `prop` must census the same typed ctor, and the
   *  consumer MUST runtime-guard the value (it could legitimately be anything).
   *  Feeds narrow's speculateTypedParams, never an unguarded load. */
  ctx.schema.slotTypedCtorByProp = (prop) => {
    if (!ctx.types.writtenProps || ctx.types.writtenProps.has(prop)) return null
    const bucket = byProp.get(prop)
    if (!bucket?.length) return null
    let ctor = null
    for (const b of bucket) {
      if (slotHazarded(b.id, prop)) return null
      const c = ctx.schema.slotTypedCtorBySid(b.id, prop)
      if (!c || (ctor && c !== ctor)) return null
      ctor = c
    }
    return ctor
  }

  /** The layout a `.prop` read of `name` reads a slot of: its bound schema,
   *  else the one the summary names past its nullish part (a parameter an
   *  array's element passes may be missing: the read throws there, so what it
   *  reads is that layout's slot). For the slot censuses' readers and an object
   *  proven there (ptr-eligibility.js unboxPointers), never for the address of
   *  a load nothing has tested. */
  ctx.schema.readSidOf = (name) => ctx.schema.idOf(name) ?? (typeof name === 'string' ? ctx.summary?.at(ctx.func.current)?.objectSidOfExpr(name) : null) ?? null

  /** Whether a fact of the slot census holds of a layout's slot (`mapOf`, the
   *  projection: schemaId → Array<boolean>), and of `varName.prop`: precise
   *  path only, a refined set of layouts, the bound one, or a closed union the
   *  rep names. The claim is per value, so the layouts need not agree on the
   *  slot, but the prop must exist in every one (a miss reads undefined, no
   *  integer). A wrong answer is a wrong value: every fail-closed belt applies. */
  const slotFactBySid = (mapOf) => (id, prop) => {
    if (id == null || slotHazarded(id, prop)) return false
    const idx = ctx.schema.list[id]?.indexOf(prop) ?? -1
    return idx >= 0 && mapOf().get(id)?.[idx] === true
  }
  const slotFactAt = (bySid) => (varName, prop) => {
    const holds = (id) => bySid(id, prop)
    const ids = ctx.func.refinements?.get(varName)?.schemaIds
    if (ids?.length) return ids.every(holds)
    const id = ctx.schema.readSidOf(varName)
    if (id != null) return holds(id)
    const set = repOf(varName)?.schemaIdSet
    return set?.length ? set.every(holds) : false
  }
  /** Every observed write to `varName.prop` is integer-shaped. Consumers
   *  (Math.floor elision, toNumF64 skip, intIndexIR) treat `false`/`null`
   *  identically (no narrowing). */
  ctx.schema.slotIntCertainAt = slotFactAt(slotFactBySid(() => ctx.schema.slotIntCertain))
  /** Every write is an integer of a word of either sign, never -0: the
   *  slot's ToInt32 is its low word (module/core.js, the load's `numHull`). */
  ctx.schema.slotEitherWordBySid = slotFactBySid(() => ctx.schema.slotEitherWord)
  ctx.schema.slotEitherWordAt = slotFactAt(ctx.schema.slotEitherWordBySid)
  /** Every write is exactly-int32 and never -0, so
   *  `i32.trunc_sat_f64_s(f64.load(slot))` is value-exact. Feeds raw i32 slot
   *  loads + i32 local typing. */
  ctx.schema.slotI32CertainBySid = slotFactBySid(() => ctx.schema.slotI32Certain)
  ctx.schema.slotI32CertainAt = slotFactAt(ctx.schema.slotI32CertainBySid)

  /** Whether the slot `prop` of the layout `sid` holds BigInts in their bits (src/ir/bigint.js): a BigInt is all the
   *  summary finds it given, never a missing one, and every object of the layout is known for one where it is read. A
   *  layout the host decodes, one a receiver shares with others or the summary lost sight of (`opaqueSchema`), one whose
   *  fields are copied (`copiedSchema`) and one a key the run alone knows reaches hold boxes: each such read would make
   *  one. So does a layout laid out past the summary. The runtime's own reader and writer of a slot ask too
   *  (module/collection.js __schema_bits). */
  ctx.schema.slotBits = (sid, prop) => sid != null && ctx.summary?.fieldKind(sid, prop) === BIGINT &&
    !ctx.summary.hostSchema(sid) && !ctx.summary.opaqueSchema(sid) && !ctx.summary.copiedSchema(sid) && !ctx.schema.schemaDynReach(sid)

  // An alias or helper parameter inherits writes to its schema even when its
  // own binding name never appears on the left of a property assignment.
  ctx.schema.mayGrow = (name) => {
    const hz = ctx.schema.slotWriteHazards, targets = hz?.pointsTo, sid = ctx.schema.idOf(name)
    return targets == null || targets === 'ALL' || sid == null || targets.has(sid)
      || hz.numeric && ctx.schema.list[sid].some(isArrayIndexKey)
  }

  /** Per-schema READ-reach (dyn-reach slice): true iff schema `sid` might be
   *  observed through a dyn-key READ (`obj[computedKey]`, `for-in`) ANYWHERE
   *  in the program — collectSlotWriteHazards' `hz.dynPointsTo`
   *  (program-facts.js), the sibling of the write-hazard `hz.pointsTo`, fed
   *  from the SAME visit() walk. Consumed by needsDynShadow (src/ir.js) in
   *  place of the whole-program `ctx.types.anyDynKey` bit: today anyDynKey
   *  alone shadows EVERY object literal in the program the instant any dyn-key
   *  access exists anywhere; schemaDynReach narrows that to the schemas a
   *  dyn-key read/for-in receiver can actually resolve to.
   *
   *  dynPointsTo resolves expression receivers too, via sidOf's chainSid
   *  fallback (`a.b.c[k]`, not just a bare `x[k]`).
   *
   *  Fail-closed, matching the module-wide slot-write hazard belt checks
   *  (slotHazarded above): hazards not yet computed (`dp == null` — should not
   *  happen by codegen time, defensive only) or the 'ALL' top sentinel (some
   *  dyn-key read/for-in receiver in the program couldn't be resolved to a
   *  single sid, and wasn't provably non-OBJECT either) ⇒ true for every sid.
   *  needsDynShadow itself ALSO fails closed on an unresolvable call-site sid
   *  before ever reaching here — this is the second, independent belt: a
   *  resolvable sid that simply isn't in the (non-'ALL') set answers false. */
  ctx.schema.schemaDynReach = (sid) => {
    const hz = ctx.schema.slotWriteHazards, dp = hz?.dynPointsTo
    if (dp == null || dp === 'ALL') return true
    if (sid == null) return false
    // a numeric read on an unnamed receiver (hz.dynNumeric) reaches the
    // integer-named schemas alone: `o[1]` is the field "1"
    return dp.has(sid) || (hz.dynNumeric && ctx.schema.list[sid].some(n => /^(0|[1-9][0-9]*)$/.test(String(n))))
  }
}
