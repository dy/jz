/**
 * Result-type tagging for emitted IR nodes — the single foundational primitive
 * every other src/ir/* module builds on. No dependencies, by design: everything
 * downstream (numeric coercions, pointer construction, sentinels, ...) needs this,
 * so it must not need any of them back (see .work/archive/ir-split.md's dependency-order note).
 *
 * Native kind predicates on unknown carriers use the full positive NaN-box prefix and pointer tag.
 * Tag extraction alone cannot distinguish a pointer from finite Numbers or negative NaN payloads.
 *
 * @module ir/tag
 */

/** Tag a WASM node with its result type. */
export const typed = (node, type) => (node.type = type, node)

/** Mark `ir`, an f64, a BigInt's bits as it stands (ir/bigint.js). */
export const rawBigInt = (ir) => (ir.bigintRaw = true, ir)

// The facts that say what an emitted value's bits are (named, not enumerated: the self-hosted compiler lists no named
// property of an array).
const VALUE_FACTS = ['ptrKind', 'ptrAux', 'srcPtrKind', 'schemaSid', 'valKind', 'bigintRaw', 'unsigned']
export const sameFacts = (a, b) => VALUE_FACTS.every(k => a[k] === b[k]) && a.bigintFork === b.bigintFork
/** `to`, another read of the value `from` emits, with its facts. */
export function factsOf(from, to) {
  for (const k of VALUE_FACTS) if (from[k] !== undefined) to[k] = from[k]
  return to
}

// The i64 operators whose answer is a 64-bit word, whatever it was made of (a box is put together by `i64.or` alone).
const WORD_OPS = new Set(['i64.add', 'i64.sub', 'i64.mul', 'i64.div_s', 'i64.div_u', 'i64.rem_s', 'i64.rem_u', 'i64.xor', 'i64.and',
  'i64.shl', 'i64.shr_s', 'i64.shr_u', 'i64.extend_i32_s', 'i64.extend_i32_u'])
export const isWordOp = (op) => WORD_OPS.has(op)

/** `held`, the locals of the function `fn` (by `$name`) known to hold a BigInt's bits, with those its code gives some: a
 *  value marked so, a copy of one, an operator's word over one, and an i64 local that is given words alone. */
export function bitLocals(fn, held) {
  const types = new Map(), given = new Map()
  for (const h of fn) if (Array.isArray(h) && (h[0] === 'local' || h[0] === 'param') && (h[2] === 'f64' || h[2] === 'i64')) types.set(h[1], h[2])
  const gather = (n) => {
    if (!Array.isArray(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && types.has(n[1])) (given.get(n[1]) ?? given.set(n[1], []).get(n[1])).push(n[2])
    for (let i = 1; i < n.length; i++) gather(n[i])
  }
  gather(fn)
  const bits = (n) => {
    if (!Array.isArray(n)) return false
    if (n.bigintRaw === true) return true
    const op = n[0]
    if (op === 'local.get') return held.has(n[1])
    if (op === 'local.tee') return held.has(n[1]) || bits(n[2])
    if (op === 'block' || op === 'then' || op === 'else') return bits(n[n.length - 1])
    if (op === 'if') return n.some(arm => Array.isArray(arm) && (arm[0] === 'then' || arm[0] === 'else') && bits(arm))
    if (op === 'select' || op === 'i64.or' || WORD_OPS.has(op)) return bits(n[1]) || bits(n[2])
    return (op === 'f64.reinterpret_i64' || op === 'i64.reinterpret_f64') && bits(n[1])
  }
  const word = (n) => Array.isArray(n) && (n[0] === 'i64.const' || WORD_OPS.has(n[0]))
  for (let more = true; more;) {
    more = false
    for (const [name, values] of given) {
      if (held.has(name) || !values.some(bits) && !(types.get(name) === 'i64' && values.every(v => word(v) || bits(v)))) continue
      held.add(name)
      more = true
    }
  }
  return held
}

/** `v` without the canonical-NaN step the emitter put on a value that may mint a NaN (`canonOf`: a minimum,
 *  a maximum, a root, a negation): what a consumer that reads every NaN alike takes, a math call's
 *  argument or a float slot of raw storage. */
export const uncanonIR = (v) => v && v.canonOf != null ? typed(v.canonOf, 'f64') : v
