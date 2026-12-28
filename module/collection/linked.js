/**
 * What an object inherits from, and the reads and the stores that go there: the
 * runtime of a program whose prototypes are values (src/std/open.js).
 *
 * An object names the one it inherits from under `LINK`, a property no listing
 * shows; an accessor is a value in its property's own place. A read asks the
 * object, then each it inherits from (ECMA-262 10.1.8.1 OrdinaryGet); a store
 * asks them for a setter before it makes a property of the object's own
 * (10.1.9.2). An object of no layout, as every instance is, keeps its properties
 * in the table its header names: `__linked_own` reads that itself, and leaves any
 * other receiver to the runtime's own lookup (collection.js `__dyn_get_own`).
 *
 * @module collection/linked
 */
import print from 'watr/print'
import { ctx, inc, PTR, setLinkDemand } from '../../src/ctx.js'
import { deps, emit, storedValue } from '../../src/bridge.js'
import { TOMB_NAN, UNDEF_NAN, NULL_NAN, asF64, asI64, temp, typed } from '../../src/ir.js'
import { HIDDEN_PROPERTY_SEQ, OBJECT_SCHEMA_HI_MASK, TYPED_ELEM_VIEW_FLAG, encodePtrHi, i64Hex, objectSchemaGuardHex, ptrBits, ptrIsWat } from '../../layout.js'
import { LINK, isAccessorIR, openFn } from '../../src/compile/emit/open-objects.js'
import { ssoEncode } from '../string.js'
import { viewsOn } from '../schema.js'
import { collectionLaneBytes } from './upsert.js'

const linkKey = () => { const e = ssoEncode(LINK); return i64Hex((BigInt(encodePtrHi(PTR.STRING, e.aux) >>> 0) << 32n) | BigInt(e.offset)) }
// the layout of no property, `{}`'s (-1: the program makes none)
const bareLayout = () => ctx.schema.list.findIndex((keys, sid) => !keys.length && ctx.schema.brandOf(sid) == null)
const isAccessor = (v) => print(isAccessorIR(['local.get', v]))
const nullish = (v) => `(i32.or (i64.eq (local.get ${v}) (i64.const ${UNDEF_NAN})) (i64.eq (local.get ${v}) (i64.const ${NULL_NAN})))`

// The table of `$obj`'s own properties into `$props`, 0 for one that has none, where nothing else holds any `$key` may name:
// a dictionary, and an object of the heap whose layout has no such name. Any other leaves by `$other`. (A durable object
// whose word's low bit is set has properties in the table of offsets too, collection.js `__dyn_set_own`.)
const ownTable = (ofKey) => {
  const bare = bareLayout(), regexes = ctx.schema.regexSids.size > 0
  const isBare = bare < 0 ? '(i32.const 0)' : `(i64.eq (i64.and (local.get $obj) (i64.const ${OBJECT_SCHEMA_HI_MASK})) (i64.const ${objectSchemaGuardHex(bare)}))`
  const lacks = viewsOn() || !ofKey ? '(i32.const 0)' : `(if (result i32) ${ptrIsWat(PTR.OBJECT, '(local.get $obj)')}
          (then ${regexes ? '(if (result i32) (call $__is_regexp (local.get $obj)) (then (i32.const 0)) (else ' : ''}(i32.lt_s (call $__schema_slot_h (local.get $obj) (local.get $key) (local.get $h)) (i32.const 0))${regexes ? '))' : ''}) (else (i32.const 0)))`
  return `(if ${ptrIsWat(PTR.HASH, '(local.get $obj)')} (then (local.set $props (local.get $obj)))
      (else
        (br_if $other (i32.eqz (if (result i32) ${isBare} (then (i32.const 1)) (else ${lacks}))))
        (local.set $off (i32.wrap_i64 (local.get $obj)))
        (br_if $other (i32.lt_u (local.get $off) (global.get $__heap_start)))
        (local.set $props (i64.load (i32.sub (local.get $off) (i32.const 16))))
        (br_if $other (i32.and (i32.wrap_i64 (local.get $props)) (i32.const 1)))))`
}

// Whether an object `$obj` inherits from holds an accessor under `$key`.
const heldAbove = () => `(block (result i32) (local.set $held (call $__linked_up (local.get $obj) (local.get $key) (local.get $h))) ${isAccessor('$held')})`

/** `linkHash`: the hash of `LINK` as a key; `entry`: the bytes of a table's entry. */
export default function registerLinked(linkHash, entry) {
  deps({
    __linked_new: ['__alloc_hdr', '__alloc_hdr_n', '__mkptr'],
    __link: ['__hash_get_local_h', '__dyn_get_own', '__ptr_type'],
    __linked_own: () => ['__hash_get_local_hm', '__schema_slot_h', '__dyn_get_own_m', '__ptr_type', ...(ctx.schema.regexSids.size ? ['__is_regexp'] : [])],
    __linked_up: ['__link', '__linked_own'],
    __linked_value: ['__linked_up', '__str_hash'],
    __linked_set: () => ['__linked_own', '__linked_up', '__hash_get_local_hm', '__hash_set_local_h', '__schema_slot_h', '__dyn_set_own', '__dyn_set_any', '__str_hash', ...(ctx.schema.regexSids.size ? ['__is_regexp'] : [])],
  })

  // A new object that inherits from `p`, in a table with room for `size` properties beside that (undefined: two): the link
  // is its first entry, unlisted.
  ctx.core.emit.__o_fresh = (p, size) => {
    setLinkDemand('hiddenMembers')
    inc('__linked_new')
    ctx.schema.register([])
    const n = temp('fs')
    return typed(['block', ['result', 'f64'], ['local.set', `$${n}`, asF64(emit(size))],
      ['call', '$__linked_new', asI64(storedValue(p)), ['i32.trunc_sat_f64_s', ['local.get', `$${n}`]]]], 'f64')
  }
  ctx.core.stdlib.__linked_new = () => `(func $__linked_new (param $proto i64) (param $size i32) (result f64)
    (local $off i32) (local $cap i32) (local $at i32) (local $slot i32)
    (local.set $cap (i32.const 4))
    (block $fits (loop $more
      (br_if $fits (i32.lt_s (i32.mul (local.get $size) (i32.const 4)) (i32.mul (local.get $cap) (i32.const 3))))
      (local.set $cap (i32.shl (local.get $cap) (i32.const 1)))
      (br $more)))
    (local.set $off (call $__alloc_hdr (i32.const 0) (i32.const ${ctx.abi.object.ops.allocSlots(0)})))
    (local.set $at (call $__alloc_hdr_n (i32.const 1) (local.get $cap) (i32.const ${entry + collectionLaneBytes()})))
    (local.set $slot (i32.and (i32.const ${linkHash}) (i32.sub (local.get $cap) (i32.const 1))))
    ${collectionLaneBytes() ? `(i32.store (i32.add (i32.add (local.get $at) (i32.mul (local.get $cap) (i32.const ${entry}))) (i32.shl (local.get $slot) (i32.const 2))) (i32.const ${linkHash}))` : ''}
    (local.set $slot (i32.add (local.get $at) (i32.mul (local.get $slot) (i32.const ${entry}))))
    (i32.store (local.get $slot) (i32.const ${linkHash}))
    (i32.store offset=4 (local.get $slot) (i32.const ${HIDDEN_PROPERTY_SEQ | 0}))
    (i64.store offset=8 (local.get $slot) (i64.const ${linkKey()}))
    (i64.store offset=16 (local.get $slot) (local.get $proto))
    (i64.store (i32.sub (local.get $off) (i32.const 16)) (i64.reinterpret_f64 (call $__mkptr (i32.const ${PTR.HASH}) (i32.const 0) (local.get $at))))
    (call $__mkptr (i32.const ${PTR.OBJECT}) (i32.const ${bareLayout()}) (local.get $off)))`
  ctx.core.emit.__o_linked = (o) => { inc('__link'); return typed(['f64.reinterpret_i64', ['call', '$__link', asI64(storedValue(o))]], 'f64') }

  // What `obj` inherits from: undefined where it names none, null where it names null.
  ctx.core.stdlib.__link = () => `(func $__link (param $obj i64) (result i64)
    (local $off i32) (local $props i64)
    (block $other
      ${ownTable(false)}
      (if (i64.eqz (local.get $props)) (then (return (i64.const ${UNDEF_NAN}))))
      (return (call $__hash_get_local_h (local.get $props) (i64.const ${linkKey()}) (i32.const ${linkHash}))))
    ;; a typed array of its own bytes, a Map or a Set whose header names no properties
    (if (i32.and (i32.ge_u (local.tee $off (i32.wrap_i64 (local.get $obj))) (global.get $__heap_start))
          (i32.or (i64.eq (i64.and (local.get $obj) (i64.const ${i64Hex(ptrBits(15, TYPED_ELEM_VIEW_FLAG))})) (i64.const ${i64Hex(ptrBits(PTR.TYPED))}))
            (i32.or ${ptrIsWat(PTR.MAP, '(local.get $obj)')} ${ptrIsWat(PTR.SET, '(local.get $obj)')})))
      (then (if (i64.eqz (i64.load (i32.sub (local.get $off) (i32.const 16)))) (then (return (i64.const ${UNDEF_NAN}))))))
    (call $__dyn_get_own (local.get $obj) (i64.const ${linkKey()}) (call $__ptr_type (local.get $obj)) (i32.const ${linkHash})))`

  // The property `key` of `obj`'s own, as it is stored: TOMB for none.
  ctx.core.stdlib.__linked_own = () => `(func $__linked_own (param $obj i64) (param $key i64) (param $h i32) (result i64)
    (local $off i32) (local $props i64)
    (block $other
      ${ownTable(true)}
      (if (i64.eqz (local.get $props)) (then (return (i64.const ${TOMB_NAN}))))
      (return (call $__hash_get_local_hm (local.get $props) (local.get $key) (local.get $h))))
    (call $__dyn_get_own_m (local.get $obj) (local.get $key) (call $__ptr_type (local.get $obj)) (local.get $h)))`

  // The property `key` of the nearest object `obj` inherits from that has one, as it is stored: TOMB for none.
  ctx.core.stdlib.__linked_up = () => `(func $__linked_up (param $obj i64) (param $key i64) (param $h i32) (result i64)
    (local $val i64)
    (loop $up
      (local.set $obj (call $__link (local.get $obj)))
      (if ${nullish('$obj')} (then (return (i64.const ${TOMB_NAN}))))
      (br_if $up (i64.eq (local.tee $val (call $__linked_own (local.get $obj) (local.get $key) (local.get $h))) (i64.const ${TOMB_NAN}))))
    (local.get $val))`

  // `obj[key]`, `val` its own answer (TOMB for none), `none` what the read of nothing gives, `h` the key's hash (0: not
  // known): a getter answers for an accessor.
  ctx.core.stdlib.__linked_value = () => `(func $__linked_value (param $obj i64) (param $key i64) (param $val i64) (param $none i64) (param $h i32) (result i64)
    (if (i64.eq (local.get $val) (i64.const ${TOMB_NAN}))
      (then
        (local.set $val (call $__linked_up (local.get $obj) (local.get $key) (if (result i32) (local.get $h) (then (local.get $h)) (else (call $__str_hash (local.get $key))))))
        (if (i64.eq (local.get $val) (i64.const ${TOMB_NAN})) (then (return (local.get $none))))))
    (if (result i64) ${isAccessor('$val')}
      (then (i64.reinterpret_f64 (call $${openFn('__o_ask')} (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $val)))))
      (else (local.get $val))))`

  // `obj[key] = val`, the key a property's: a setter takes it, or it is a property of `obj`'s own.
  ctx.core.stdlib.__linked_set = () => `(func $__linked_set (param $obj i64) (param $key i64) (param $val i64) (result i64)
    (local $off i32) (local $h i32) (local $props i64) (local $held i64)
    (local.set $h (call $__str_hash (local.get $key)))
    (block $other
      ${ownTable(true)}
      (local.set $held (if (result i64) (i64.eqz (local.get $props)) (then (i64.const ${TOMB_NAN}))
        (else (call $__hash_get_local_hm (local.get $props) (local.get $key) (local.get $h)))))
      (if (i64.eq (local.get $held) (i64.const ${TOMB_NAN}))
        (then
          (if (i32.eqz ${heldAbove()})
            (then (return (call $__dyn_set_own (local.get $obj) (local.get $key) (local.get $val))))))
        (else (if (i32.eqz ${isAccessor('$held')})
          (then
            (drop (call $__hash_set_local_h (local.get $props) (local.get $key) (local.get $h) (local.get $val)))
            (return (local.get $val)))))))
    (local.set $held (call $__linked_own (local.get $obj) (local.get $key) (local.get $h)))
    (if (if (result i32) (i64.eq (local.get $held) (i64.const ${TOMB_NAN})) (then ${heldAbove()}) (else ${isAccessor('$held')}))
      (then (if (f64.ne (call $${openFn('__o_write')} (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $val))) (f64.const 0))
        (then (return (local.get $val))))))
    (call $__dyn_set_any (local.get $obj) (local.get $key) (local.get $val)))`
}
