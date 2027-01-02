/**
 * An object that is its slots alone.
 *
 * An OBJECT's block starts with a header of two words (`__alloc_hdr`): the
 * dictionary of the properties it holds beside its layout's slots, and the
 * mask of the slots a `delete` emptied, over its capacity. Where no store puts
 * a property beside the slots of a layout and no `delete` reaches one
 * (module/schema.js `bare`), the header says nothing on every run: an object of
 * it is made without one, its slots and nothing before them. A tree of nodes of
 * three fields takes 24 bytes a node for 40, and a walk reads as much less.
 *
 * The layout says which, never the object: the runtime's readers of a header
 * (a lookup by a key only the run knows, an enumeration, a copy, the two heap
 * walks) ask the table of the layouts here, by the id the pointer holds. An
 * object of a bare layout made with a header (a host's, a parsed one's) is read
 * the same, its header's words no one's.
 *
 * @module core/bare
 */
import { ctx, inc, PTR } from '../../src/ctx.js'
import { LAYOUT, encodePtrHi, i64Hex } from '../../layout.js'

// JZ_DEBUG_POISON=1: what stands where a header would be names memory there is none of, every slot deleted, so a reader
// that asks no table fails; and a store beside the slots, or a `delete` of one, traps.
const DBG_POISON = typeof process !== 'undefined' && process.env?.JZ_DEBUG_POISON === '1'

const encodedHash = () => i64Hex(BigInt(encodePtrHi(PTR.HASH, 0) >>> 0) << 32n | 0xFFFFFFF0n)

/** Whether an object of some layout is made without a header. */
export const bareOn = () => ctx.schema.bareSids().length > 0
/** The edge of a helper that asks. */
export const bareDeps = () => bareOn() ? ['__bare'] : []

/** WAT i32: the slots of the OBJECT the i64 `bits` names where they are all its block holds, 0 where a header stands before them. */
export const bareWat = (bits) => bareOn() ? `(call $__bare ${bits})` : '(i32.const 0)'
/** WAT i32: whether a header stands before them. */
export const headedWat = (bits) => bareOn() ? `(i32.eqz (call $__bare ${bits}))` : '(i32.const 1)'
/** The same as IR, of an i64 node. */
export const headedIR = (bits) => bareOn() ? ['i32.eqz', ['call', '$__bare', bits]] : ['i32.const', 1]

/** IR: the block of a new object of the layout `sid`, its address where the slots start. */
export const objectBlock = (sid) => {
  const n = ctx.schema.list[sid].length
  if (!ctx.schema.bare(sid)) return ['call', '$__alloc_hdr', ['i32.const', 0], ['i32.const', ctx.abi.object.ops.allocSlots(n)]]
  if (DBG_POISON) inc('__alloc_bare')
  return ['call', DBG_POISON ? '$__alloc_bare' : '$__alloc', ['i32.const', n * 8]]
}
/** WAT: the trap of a store or a `delete` no layout without a header may meet (JZ_DEBUG_POISON). */
export const neverBareWat = (test) => DBG_POISON && bareOn() ? `(if ${test} (then (unreachable)))` : ''

/** The table `__bare` reads: for each layout id up to the last bare one, the slots of an object of it, 0 for one with a header. */
export function bareTableBytes() {
  const sids = ctx.schema.bareSids(), bytes = new Uint8Array((sids[sids.length - 1] + 1) * 2), view = new DataView(bytes.buffer)
  for (const sid of sids) view.setUint16(sid * 2, ctx.schema.list[sid].length, true)
  return bytes
}

export const registerBare = () => {
  ctx.core.stdlibDeps.__alloc_bare = ['__alloc']
  ctx.core.stdlib['__alloc_bare'] = `(func $__alloc_bare (param $bytes i32) (result i32)
    (local $p i32)
    (local.set $p (call $__alloc (i32.add (i32.const 16) (local.get $bytes))))
    (i64.store (local.get $p) (i64.const ${DBG_POISON ? encodedHash() : 0}))
    (i64.store offset=8 (local.get $p) (i64.const -1))
    (i32.add (local.get $p) (i32.const 16)))`
  ctx.core.stdlib['__bare'] = () => `(func $__bare (param $bits i64) (result i32)
    (local $sid i32)
    (local.set $sid (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bits) (i64.const ${LAYOUT.AUX_SHIFT}))) (i32.const ${LAYOUT.AUX_MASK})))
    (if (result i32) (i32.lt_u (local.get $sid) (i32.const ${bareTableBytes().length / 2}))
      (then (i32.load16_u (i32.add (global.get $__bare_tbl) (i32.shl (local.get $sid) (i32.const 1)))))
      (else (i32.const 0))))`
}
