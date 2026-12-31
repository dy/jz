/** Shared iterator records for binding patterns, plus spread materialization.
 * @module std/iter
 */

export default `
// Binding records are private and closed exactly once; never retain a user's
// iterator. The records stay in \`pool\` for good, each marked while it is
// open: opening and closing one stores no pointer, so a call that uses
// records made before it keeps nothing, and a reset leaves no chain to mend.
// The module makes the first records as it starts: a call that made one
// would keep all it allocated beside it. A pattern nested deeper than they
// reach makes the next one, once. The iterator a record holds from its
// opening to its close is no value kept: the frame census counts no store
// into it (compile/analyze/frame-effects.js SCRATCH).
const record = () => ({ iterator: undefined, next: undefined, index: 0, done: false, busy: false })
const pool = [record(), record(), record(), record()]
const recycle = r => { r.iterator = undefined; r.next = undefined; r.busy = false }
export let __it_open = (v) => {
  if (v == null) throw new TypeError('value is not iterable')
  let w = v
  let indexed = false
  let method = w['@@iterator']
  if (method != null) {
    if (typeof method !== 'function') throw new TypeError('iterator method is not callable')
    w = method.call(w)
    if (w == null || typeof w !== 'object' && typeof w !== 'function') throw new TypeError('iterator is not an object')
  } else {
    if (__holds_member(v, '@@iterator')) throw new TypeError('value is not iterable')
    // Native collection methods expose snapshot views (see README.md).
    if (v instanceof Map) w = v.entries()
    else if (v instanceof Set) w = v.values()
    indexed = Array.isArray(w) || (ArrayBuffer.isView(w) && !(w instanceof DataView)) || typeof w === 'string'
    if (!indexed) throw new TypeError('value is not iterable')
  }
  // Read next before borrowing: a throwing getter must not lose a record.
  const next = indexed ? undefined : w.next
  let r = null
  for (let i = 0; i < pool.length && r === null; i++) if (!pool[i].busy) r = pool[i]
  if (r === null) { r = record(); pool.push(r) }
  r.busy = true
  // A nonnegative index is an indexed cursor; -1 is a protocol iterator.
  r.iterator = w; r.next = next; r.index = indexed ? 0 : -1; r.done = false
  return r
}
export let __it_pull = (r, value) => {
  if (r.done) return undefined
  // Leave done set if next(), done or value access throws.
  r.done = true
  if (r.index >= 0) {
    let v = r.iterator, i = r.index
    let result
    // Each cursor kind is guarded by its own test so its length and element
    // reads compile to that kind's direct form.
    if (Array.isArray(v)) {
      if (i >= v.length) return undefined
      if (value) result = v[i]
      i++
    } else if (typeof v === 'string') {
      if (i >= v.length) return undefined
      let cp = v.codePointAt(i)
      if (value) result = String.fromCodePoint(cp)
      i += cp > 65535 ? 2 : 1
    } else {
      if (i >= v.length) return undefined
      if (value) result = v[i]
      i++
    }
    r.index = i; r.done = false
    return result
  }
  let next = r.next
  if (typeof next !== 'function') throw new TypeError('iterator next is not callable')
  let step = next.call(r.iterator)
  if (step == null || typeof step !== 'object' && typeof step !== 'function') throw new TypeError('iterator result is not an object')
  if (step.done) return undefined
  let v = value ? step.value : undefined
  r.done = false
  return v
}
export let __it_step = (r) => __it_pull(r, true)
export let __it_skip = (r) => __it_pull(r, false)
export let __it_rest = (r) => {
  let a = []
  while (!r.done) { let v = __it_step(r); if (!r.done) a.push(v) }
  return a
}
export let __it_close = (r, abrupt) => {
  if (r.done || r.index >= 0) { recycle(r); return }
  r.done = true
  try {
    let close = r.iterator.return
    if (close != null) {
      if (typeof close !== 'function') throw new TypeError('iterator return is not callable')
      let result = close.call(r.iterator)
      if (!abrupt && (result == null || typeof result !== 'object' && typeof result !== 'function')) throw new TypeError('iterator return is not an object')
    }
  } catch (e) { recycle(r); if (!abrupt) throw e; return }
  // A user return() can destructure again: release after it completes.
  recycle(r)
}
export let __it_drain = (v) => {
  if (v == null) throw new TypeError('value is not iterable')
  if (typeof v === 'object' || typeof v === 'function') {
    if (v['@@iterator'] != null) v = v['@@iterator']()
    else if (__holds_member(v, '@@iterator')) throw new TypeError('value is not iterable')
  }
  if (typeof v !== 'object' || v.next == null) return v
  let r = v.next(), a = []
  while (!r.done) { a.push(r.value); r = v.next() }
  return a
}

const nativeIterable = v => !__holds_member(v, '@@iterator') &&
  (Array.isArray(v) || v instanceof Map || v instanceof Set || typeof v === 'string' ||
    ArrayBuffer.isView(v) && !(v instanceof DataView))
export let __it_map = (source) => {
  if (source == null || nativeIterable(source)) return new Map(source)
  return __it_map_into(new Map(), source)
}
export let __it_map_into = (out, source) => {
  if (source == null) return out
  const adder = out.set
  if (typeof adder !== 'function') throw new TypeError('collection adder is not callable')
  const r = __it_open(source)
  try {
    while (!r.done) {
      const entry = __it_step(r)
      if (r.done) break
      if (entry == null || typeof entry !== 'object' && typeof entry !== 'function') throw new TypeError('iterator entry is not an object')
      adder.call(out, entry[0], entry[1])
    }
  } catch (e) { __it_close(r, true); throw e }
  __it_close(r, false)
  return out
}
export let __it_set = (source) => {
  if (source == null || nativeIterable(source)) return new Set(source)
  return __it_set_into(new Set(), source)
}
export let __it_set_into = (out, source) => {
  if (source == null) return out
  const adder = out.add
  if (typeof adder !== 'function') throw new TypeError('collection adder is not callable')
  const r = __it_open(source)
  try {
    while (!r.done) {
      const value = __it_step(r)
      if (!r.done) adder.call(out, value)
    }
  } catch (e) { __it_close(r, true); throw e }
  __it_close(r, false)
  return out
}

// GroupBy consumes each item before asking for the next one. Callback and
// key-conversion failures close an unfinished iterator; step failures have
// already marked the shared record done and must not call return().
const group = (source, callback, map) => {
  if (source == null) throw new TypeError('value is not iterable')
  if (typeof callback !== 'function') throw new TypeError('group callback is not callable')
  const r = __it_open(source)
  const out = map ? new Map() : Object.create(null)
  let i = 0
  try {
    while (!r.done) {
      if (i >= 9007199254740991) throw new TypeError('too many iterator values')
      const value = __it_step(r)
      if (r.done) break
      const selected = callback(value, i++)
      const key = map ? selected : __to_property_key(selected)
      let bucket = map ? out.get(key) : out[key]
      if (bucket === undefined) {
        bucket = []
        if (map) out.set(key, bucket)
        else out[key] = bucket
      }
      bucket.push(value)
    }
  } catch (e) { __it_close(r, true); throw e }
  __it_close(r, false)
  return out
}
export let __it_group_object = (source, callback) => group(source, callback, false)
export let __it_group_map = (source, callback) => group(source, callback, true)
`
