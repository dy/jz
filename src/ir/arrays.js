/**
 * Array-layout IR helpers routed through the array carrier (abi/array.js):
 * slot/elem loads and stores, the arrayLoop scaffold, and allocPtr (header
 * allocation for Array/Set/Map/typed-buffer construction).
 *
 * @module ir/arrays
 */

import { ctx, inc, PTR } from '../ctx.js'
import { typed } from './tag.js'
import { temp, tempI32, freshId } from './locals.js'
import { mkPtrIR, fwdOffsetIR, lenWord } from './pointers.js'
import { asF64 } from './numeric.js'
import { isPureIR } from './classify.js'
import { UNDEF_NAN, TOMB_NAN } from './sentinels.js'
import { dataAlign, dataPush, dataLen, dataRecord, pushStaticSlots } from '../static-data.js'

/** Read a boxed array cell as a value: an absent cell answers undefined.
 *  The speed tier (the one that inlines functions) tests in place: a holey
 *  array's every read pays the call otherwise, which the engine keeps. The
 *  cell as stored rides along (`holeRead`): a numeric read tests it once for
 *  NaN (ir/coerce.js missToNaN), the hole being a NaN like undefined. */
export function arrayValue(value, holeFree = false) {
  let out
  // (a cell the summary holds free of holes: the value as stored)
  if (holeFree) return typed(value, 'f64')
  if (!ctx.transform.optimize?.inlineFns) {
    inc('__arr_value')
    out = typed(['call', '$__arr_value', value], 'f64')
  } else {
    const t = temp('av')
    out = typed(['select', ['f64.reinterpret_i64', ['i64.const', UNDEF_NAN]], ['local.tee', `$${t}`, value],
      ['i64.eq', ['i64.reinterpret_f64', ['local.get', `$${t}`]], ['i64.const', TOMB_NAN]]], 'f64')
  }
  out.holeRead = typed(value, 'f64')
  return out
}

/** Slot address: element `idx` off `baseLocal`. Constant idx folds the `*8`. */
export function slotAddr(baseLocal, idx) {
  return ctx.abi.array.ops.addr(['local.get', `$${baseLocal}`], idx)
}

/** Load f64 element from array data at ptr + i*8. ptr/i are local name strings. */
export function elemLoad(ptr, i) {
  return ctx.abi.array.ops.load(['local.get', `$${ptr}`], ['local.get', `$${i}`])
}

/** Store f64 val at array data ptr + i*8. ptr/i are local name strings. */
export function elemStore(ptr, i, val) {
  return ctx.abi.array.ops.store(['local.get', `$${ptr}`], ['local.get', `$${i}`], val)
}

/** The counted walk of every loop an emitter builds over the indices of an
 *  array or a typed array: `i` from `start` (0, or `len - 1` walking down)
 *  while `i < len` (`i >= 0` down), the visit, a step of one. It is a source
 *  loop's form as the `for` emitter writes it (compile/emit/control-flow.js),
 *  the test negated at the top and the step at the bottom, so whatever reads a
 *  counted loop reads this one. `len` is a pure i32 expression, read at each
 *  test; a visit leaves the walk by `(br $brk<id>)`. Two statements. */
export function walk(i, len, visit, { reverse = false, start, id = freshId(ctx) } = {}) {
  const at = () => ['local.get', `$${i}`]
  return [
    ['local.set', `$${i}`, start ?? (reverse ? ['i32.sub', len, ['i32.const', 1]] : ['i32.const', 0])],
    ['block', `$brk${id}`, ['loop', `$loop${id}`,
      ['br_if', `$brk${id}`, ['i32.eqz', reverse ? ['i32.ge_s', at(), ['i32.const', 0]] : ['i32.lt_s', at(), len]]],
      ...visit,
      ['local.set', `$${i}`, [reverse ? 'i32.sub' : 'i32.add', at(), ['i32.const', 1]]],
      ['br', `$loop${id}`]]]]
}

/** Emit a loop iterating over array elements. Returns IR instruction list.
 *  bodyFn(ptr, len, i, item) should return an array of IR instructions.
 *  ARRAY-only — elemLoad assumes f64-stride data layout. After __ptr_offset
 *  resolves forwarding, len lives at ptr-8, so skip the second __len call
 *  (which would re-walk forwarding + dispatch on type).
 *
 *  Optional `lenLocal`: caller already has the array length in an i32 local
 *  (e.g. from sizing the output before the loop). Reuses it instead of
 *  re-loading from ptr-8.
 *  Optional `ptrLocal`: caller already has the resolved ARRAY data pointer in
 *  an i32 local. Reuses it instead of calling __ptr_offset again.
 *  `callbacks` refreshes storage and presence per step while keeping the
 *  initial length (`kept`: the step makes no array shorter, so every index of
 *  the walk is present; `fixed`: it moves none either). Missing indices are skipped, visited as undefined, or
 *  passed to onMissing (map preserves its result length). */
export function arrayLoop(arrExpr, bodyFn, lenLocal, ptrLocal, reverse, from, callbacks) {
  const refresh = callbacks && !callbacks.fixed
  const arr = ptrLocal && !refresh ? null : temp('aa'), ptr = ptrLocal ?? tempI32('ap'), i = tempI32('ai'), item = temp('av')
  const len = lenLocal ?? tempI32('al')
  const id = freshId(ctx)
  const setup = []
  if (arr) setup.push(['local.set', `$${arr}`, asF64(arrExpr)])
  // A node per position: the setup's resolve and a refreshing loop's are two
  // places a later pass may rewrite one of (optimize/forward-hops.js). The
  // walk reads an ARRAY, so its resolve is an array read's own hop
  // (fwdOffsetIR): `__ptr_offset` asks the tag, the bounds of the heap and
  // then the header, per step where a callback may move the block
  // (`list.findIndex(e => key(e) > t)`); the size tier keeps the call.
  const lean = ctx.transform.optimize?.leanRuntime
  const resolve = () => ['local.set', `$${ptr}`, lean
    ? ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${arr}`]]]
    : fwdOffsetIR(typed(['local.get', `$${arr}`], 'f64'))]
  if ((!ptrLocal || refresh) && lean) inc('__ptr_offset')
  if (!ptrLocal) setup.push(resolve())
  if (!lenLocal) setup.push(
    ['local.set', `$${len}`, lenWord(['local.get', `$${ptr}`])])
  // Forward: i 0→len-1. Reverse (findLast*): i len-1→0, same elem indices.
  // Optional `from`: an i32 expression for the first index (indexOf's
  // fromIndex, already resolved against the length by the caller).
  const body = bodyFn(ptr, len, i, typed(['local.get', `$${item}`], 'f64'))
  const load = ['local.set', `$${item}`, elemLoad(ptr, i)]
  let visit = [load, ...body]
  if (callbacks) {
    const read = [load, ...(callbacks.dense ? body : [['if',
      ['i64.ne', ['i64.reinterpret_f64', ['local.get', `$${item}`]], ['i64.const', TOMB_NAN]],
      ['then', ...body], ...(callbacks.onMissing ? [['else', ...callbacks.onMissing(i)]] : [])]])]
    const present = callbacks.kept ? null : ['i32.lt_u', ['local.get', `$${i}`],
      lenWord(['local.get', `$${ptr}`])]
    if (callbacks.visitMissing) {
      const value = callbacks.dense ? elemLoad(ptr, i) : arrayValue(elemLoad(ptr, i))
      visit = [...(refresh ? [resolve()] : []), ['local.set', `$${item}`, refresh && present
        ? ['if', ['result', 'f64'], present, ['then', value], ['else', ['f64.reinterpret_i64', ['i64.const', UNDEF_NAN]]]]
        : value], ...body]
    } else visit = refresh
      ? [resolve(), ...(present ? [['if', present, ['then', ...read], ...(callbacks.onMissing ? [['else', ...callbacks.onMissing(i)]] : [])]] : read)]
      : read
  } else visit = [['local.set', `$${item}`, arrayValue(elemLoad(ptr, i))], ...body]
  setup.push(...walk(i, ['local.get', `$${len}`], visit, { reverse, start: from, id }))
  return setup
}

/** Build a NaN-boxed pointer from a header allocation.
 *  type/aux may be JS numbers; len/cap/stride may be JS numbers or IR.
 *  Returns { local, init, ptr } where:
 *    local — i32 name pointing to data start (post-header)
 *    init  — IR statement that allocates and sets `local`
 *    ptr   — f64 IR expression: __mkptr(type, aux, local).
 *  Caller emits init, fills via local, then uses ptr (or local for further work). */
export function allocPtr({ type, aux = 0, len, cap, stride = 8, tag = 'ap', fill = true }) {
  // stride=8 (f64 slots — Array/HASH/OBJECT) hits the specialized __alloc_hdr which
  // hardcodes the multiply and fills nothing (a slot is written before it is read).
  // Everything else (a raw byte block: 1) and every Set's or Map's table, whose empty
  // buckets are zeros (a Set's stride is 8 at the speed tier, collection/ordered.js
  // ordStride), goes through the generic __alloc_hdr_n(len, cap, stride), which fills.
  const local = tempI32(tag)
  const irOf = v => typeof v === 'number' ? ['i32.const', v] : v
  let capture
  if (cap == null && typeof len !== 'number' && !isPureIR(len)) {
    // The default capacity is the same evaluated length, not a second
    // evaluation of a coercion/call/load used to compute that length.
    const n = tempI32('len')
    capture = ['local.set', `$${n}`, len]
    len = ['local.get', `$${n}`]
  }
  const args = [irOf(len), irOf(cap == null ? len : cap)]
  let allocate
  if (!fill && stride === 1 && isPureIR(args[0]) && isPureIR(args[1])) {
    // A byte block nothing reads before writing (plan/read-buffers.js): __alloc_hdr_n's
    // header, without its fill, a word at least past it. The bytes are the allocator's: zeros
    // or a rewound block's.
    inc('__alloc')
    const at = ['local.get', `$${local}`], cap = args[1]
    const room = cap[0] === 'i32.const' ? ['i32.const', Math.max(1, Number(cap[1]))] : ['i32.or', cap, ['i32.eqz', cap]]
    allocate = ['block',
      ['local.set', `$${local}`, ['call', '$__alloc', ['i32.add', ['i32.const', 16], room]]],
      ['i64.store', at, ['i64.const', 0]],
      ['i32.store', 'offset=8', at, args[0]],
      ['i32.store', 'offset=12', at, args[1]],
      ['local.set', `$${local}`, ['i32.add', at, ['i32.const', 16]]]]
  } else {
    let helper
    if (stride === 8 && type !== PTR.SET && type !== PTR.MAP) helper = '__alloc_hdr'
    else { helper = '__alloc_hdr_n'; args.push(typeof stride === 'number' ? ['i32.const', stride] : stride) }
    inc(helper)
    allocate = ['local.set', `$${local}`, ['call', '$' + helper, ...args]]
  }
  const init = capture ? ['block', capture, allocate] : allocate
  const ptr = mkPtrIR(type, aux, ['local.get', `$${local}`])
  return { local, init, ptr }
}

/** Pack literal i64 slots as a static ARRAY into the data segment, returning a
 *  folded ARRAY pointer to the first slot. The 16-byte header MUST match
 *  __alloc_hdr (core.js): a zeroed dyn-props word at off-16, then len/cap at
 *  off-8/-4. Heap arrays get that props word zeroed for free; a static array with
 *  only an 8-byte header left off-16 pointing at adjacent data-segment bytes, so
 *  for-in / named-prop lookup (which read off-16 as the props-sidecar pointer)
 *  walked garbage → OOB (test262 built-ins/Object/keys sparse-array). */
export function staticArrayPtr(slots) {
  dataAlign(8)
  const headerOff = dataLen()
  const len = slots.length
  const hdr = new Uint8Array(16); const dv = new DataView(hdr.buffer)
  dv.setInt32(8, len, true); dv.setInt32(12, len, true)  // off-8: len, off-4: cap (props word at 0..7 stays 0)
  dataPush(hdr)
  pushStaticSlots(slots)
  dataRecord(headerOff, dataLen(), false)
  const ptr = mkPtrIR(PTR.ARRAY, 0, headerOff + 16)
  // Compile-time identity of the literal's static data: a const global bound to it
  // is registered with its base and length (compile/emit/dispatch.js), which the
  // array readers take as literals instead of the __ptr_offset call + header load.
  ptr.staticOff = headerOff + 16
  ptr.staticLen = len
  return ptr
}
