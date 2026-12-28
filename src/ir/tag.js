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

/** `v` without the canonical-NaN step the emitter put on a value that may mint a NaN (`canonOf`: a minimum,
 *  a maximum, a root, a negation): what a consumer that reads every NaN alike takes, a math call's
 *  argument or a float slot of raw storage. */
export const uncanonIR = (v) => v && v.canonOf != null ? typed(v.canonOf, 'f64') : v
