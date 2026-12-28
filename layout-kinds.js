/**
 * Compact value-identity authority shared by equality and collection hashing.
 * Descriptive per-kind documentation lives in layout-kinds-doc.js; this leaf
 * contains only fields consumed by production generators.
 */
import { PTR, LAYOUT, ATOM, STR_INTERN_BIT, STR_HCACHE_BIT } from './layout.js'

/** @typedef {{tag:number|null, aux:number|string|null, identity:'value'|'content'|'pointer-bits'|'exact-bits', identityArm?:{kind:'content', order:number}}} KindEntry */
/** @type {Record<string, KindEntry>} */
export const KIND_REGISTRY = {
  NUMBER: { tag: null, aux: null, identity: 'value' },
  STRING: { tag: PTR.STRING, aux: null, identity: 'content', identityArm: { kind: 'content', order: 1 } },
  ARRAY: { tag: PTR.ARRAY, aux: 'rawElements', identity: 'pointer-bits' },
  OBJECT: { tag: PTR.OBJECT, aux: 'schemaId', identity: 'pointer-bits' },
  HASH: { tag: PTR.HASH, aux: 0, identity: 'pointer-bits' },
  SET: { tag: PTR.SET, aux: 0, identity: 'pointer-bits' },
  MAP: { tag: PTR.MAP, aux: 0, identity: 'pointer-bits' },
  TYPED: { tag: PTR.TYPED, aux: 'elemTypeCode', identity: 'pointer-bits' },
  BUFFER: { tag: PTR.BUFFER, aux: 0, identity: 'pointer-bits' },
  CLOSURE: { tag: PTR.CLOSURE, aux: 'fnTableIndex', identity: 'pointer-bits' },
  EXTERNAL: { tag: PTR.EXTERNAL, aux: 'reserved', identity: 'pointer-bits' },
  RECORD: { tag: PTR.RECORD, aux: 'layoutId', identity: 'pointer-bits' },
  BIGINT: { tag: PTR.BIGINT, aux: 0, identity: 'content', identityArm: { kind: 'content', order: 0 } },
  'ATOM.NULL': { tag: PTR.ATOM, aux: ATOM.NULL, identity: 'exact-bits' },
  'ATOM.UNDEFINED': { tag: PTR.ATOM, aux: ATOM.UNDEF, identity: 'exact-bits' },
  'ATOM.BOOLEAN': { tag: PTR.ATOM, aux: `${ATOM.FALSE}|${ATOM.TRUE}`, identity: 'exact-bits' },
  'ATOM.SYMBOL': { tag: PTR.ATOM, aux: 'symbolId', identity: 'exact-bits' },
}

// ============================================================================
// Identity-dispatch arm generation (Heap-kind registry Slice 3,
// .work/evidence.md §Heap-kind registry — "3 $__eq/$__map_hash arms generated").
// module/core.js's $__eq and module/collection.js's $__same_value_zero/
// $__map_hash each hand-roll a tag-dispatch chain that special-cases the
// CONTENT-identity kinds — every other kind needs no arm at all, relying on
// the caller's own bit-equality fast path (pointer-bits identity IS bit
// equality). Which kinds get an arm, and in what order, is data: the
// `identityArm` column on KIND_REGISTRY.STRING/BIGINT above (every other
// row has no identityArm, so none is seeded).
//
// NOT a single generic WAT-synthesis template: $__eq and $__same_value_zero
// realize the SAME STRING content-identity fact with ONE remaining real
// textual difference (an interned-vs-interned short-circuit, present in
// $__eq, absent in $__same_value_zero — pure perf, __str_eq already decides
// that case correctly on its own). The per-operand NaN re-guard used to be a
// second difference; audit re-derivation found it load-bearing (not
// defense-in-depth as originally presumed — a genuine finite f64 whose
// mantissa aliases the STRING tag reaches __str_eq and OOB-traps without it,
// reproduced in test/layout-kinds.js) and it now ships in BOTH generators —
// see sameValueZeroIdentityChain's own comment and layout-kinds-doc.js's
// FINDINGS[identity-arm-divergence] for the closed writeup. Each consumer
// still keeps its own generator function below, hand-authored and guarded
// (assertContentOrder) rather than synthesized from a shared template: with
// only two content-identity kinds and one remaining textually-different
// STRING arm across consumers, a shared-template rewrite would change the
// generated WAT text by construction — byte-identity with the existing
// generated output wins over a marginal iteration-count reduction from 2 to
// "a loop of 2".
// ============================================================================

export const CONTENT_IDENTITY_ORDER = Object.keys(KIND_REGISTRY)
  .filter(k => KIND_REGISTRY[k].identityArm?.kind === 'content')
  .sort((a, b) => KIND_REGISTRY[a].identityArm.order - KIND_REGISTRY[b].identityArm.order)

// Every generator below hand-encodes CONTENT_IDENTITY_ORDER === ['BIGINT', 'STRING']
// in its own nesting (BIGINT checked first) — this assert fires closed instead of
// silently drifting if the registry's content-identity kind set or order ever
// changes without the generator text being revisited.
const assertContentOrder = (fnName) => {
  if (CONTENT_IDENTITY_ORDER.length !== 2 || CONTENT_IDENTITY_ORDER[0] !== 'BIGINT' || CONTENT_IDENTITY_ORDER[1] !== 'STRING')
    throw new Error(`${fnName}: KIND_REGISTRY's content-identity kinds changed (${CONTENT_IDENTITY_ORDER.join(',')}) — this hand-authored arm text needs updating to match`)
}

/** $__eq's (module/core.js) content-identity tag-dispatch chain, spliced in right
 *  after $ta/$tb are extracted: BIGINT payload compare, else STRING (guarded
 *  per-operand against a non-NaN false-tag alias, with an interned-vs-interned
 *  short-circuit), else unequal. Verbatim source of truth for that span — see
 *  test/layout-kinds.js's byte-identity proof. `samePayload` compares two payloads: a wide program's
 *  are no plain words (src/ir/bigint.js payloadEqWat). */
export function eqIdentityChain(samePayload = 'i64.eq') {
  assertContentOrder('eqIdentityChain')
  return `(if (result i32)
              (i32.and (i32.eq (local.get $ta) (i32.const ${PTR.BIGINT})) (i32.eq (local.get $tb) (i32.const ${PTR.BIGINT})))
              (then (${samePayload}
                (i64.load (call $__ptr_offset (local.get $a)))
                (i64.load (call $__ptr_offset (local.get $b)))))
              (else
            (if (result i32)
              (i32.and
                (i32.and (f64.ne (local.get $fa) (local.get $fa)) (i32.eq (local.get $ta) (i32.const ${PTR.STRING})))
                (i32.and (f64.ne (local.get $fb) (local.get $fb)) (i32.eq (local.get $tb) (i32.const ${PTR.STRING}))))
              (then
                ;; both canonical interned (bit-ne already known) ⇒ unequal —
                ;; skip the __str_eq call entirely (see STR_INTERN_BIT, layout.js)
                (if (result i32)
                  (i32.and
                    (i32.eq (i32.and (i32.wrap_i64 (i64.shr_u (local.get $a) (i64.const ${LAYOUT.AUX_SHIFT}))) (i32.const ${LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT | STR_INTERN_BIT})) (i32.const ${STR_INTERN_BIT}))
                    (i32.eq (i32.and (i32.wrap_i64 (i64.shr_u (local.get $b) (i64.const ${LAYOUT.AUX_SHIFT}))) (i32.const ${LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT | STR_INTERN_BIT})) (i32.const ${STR_INTERN_BIT})))
                  (then (i32.const 0))
                  (else (call $__str_eq (local.get $a) (local.get $b)))))
              (else (i32.const 0)))))`
}

/** $__same_value_zero's (module/collection.js) content-identity chain — same
 *  BIGINT arm as eqIdentityChain (byte-identical text). STRING arm carries the
 *  SAME per-operand NaN re-guard as eqIdentityChain (audit: FINDINGS[identity-
 *  arm-divergence] closed — the guard is load-bearing, not defense-in-depth:
 *  an ordinary finite f64 whose mantissa bits 47-50 alias PTR.STRING can reach
 *  this arm on a genuine hash collision against a real heap string, and
 *  without the guard $__str_eq dereferences the number's low 32 bits as a
 *  string offset — a real OOB trap, reproduced in test/layout-kinds.js).
 *  Intentionally OMITS eqIdentityChain's interned-vs-interned short-circuit —
 *  that half of the divergence stays: both operands are already proven real
 *  STRING pointers past the guard, so skipping it is pure perf (__str_eq
 *  itself decides interned-vs-interned correctly), not a soundness gap. */
export function sameValueZeroIdentityChain(samePayload = 'i64.eq') {
  assertContentOrder('sameValueZeroIdentityChain')
  return `(if (result i32)
              (i32.and (i32.eq (local.get $ta) (i32.const ${PTR.BIGINT})) (i32.eq (local.get $tb) (i32.const ${PTR.BIGINT})))
              (then (${samePayload}
                (i64.load (call $__ptr_offset (local.get $a)))
                (i64.load (call $__ptr_offset (local.get $b)))))
              (else
            (if (result i32)
              (i32.and
                (i32.and (f64.ne (local.get $fa) (local.get $fa)) (i32.eq (local.get $ta) (i32.const ${PTR.STRING})))
                (i32.and (f64.ne (local.get $fb) (local.get $fb)) (i32.eq (local.get $tb) (i32.const ${PTR.STRING}))))
              (then (call $__str_eq (local.get $a) (local.get $b)))
              (else (i32.const 0)))))`
}

/** $__map_hash's STRING arm: the packed short string mixes in place and a
 *  filled lazy hash cell loads in place, exactly as __str_hash computes them
 *  (module/collection.js); an interned static or a walk calls it. A string
 *  key costs the probe one call, not two. Size mode keeps the call.
 *  The caller has already classified the value as a NaN box. */
export function mapHashStringArm(lean = false) {
  if (lean) return `(if (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
      (then (return (call $__str_hash (local.get $v)))))`
  return `(if (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
      (then
        (local.set $aux (i32.wrap_i64 (i64.and (i64.shr_u (local.get $v) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))))
        (local.set $off (i32.wrap_i64 (i64.and (local.get $v) (i64.const ${LAYOUT.OFFSET_MASK}))))
        (if (i32.shr_u (local.get $aux) (i32.const 14))
          (then
            (local.set $h (i32.mul
              (i32.xor (local.get $off) (i32.mul (i32.xor (i32.and (local.get $aux) (i32.const 0x1FFF)) (i32.const 0x9E3779B9)) (i32.const 0x85EBCA6B)))
              (i32.const 0xC2B2AE35)))
            (local.set $h (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 15))))
            (return (if (result i32) (i32.le_u (local.get $h) (i32.const 1))
              (then (i32.add (local.get $h) (i32.const 2)))
              (else (local.get $h))))))
        (if (i32.eq (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_BIT | STR_HCACHE_BIT})) (i32.const ${STR_HCACHE_BIT}))
          (then
            (local.set $h (i32.load (i32.sub (local.get $off) (i32.const 8))))
            (if (local.get $h) (then (return (local.get $h))))))
        (return (call $__str_hash (local.get $v)))))`
}

/** $__map_hash's BIGINT content-identity arm — hashes the payload cell via
 *  __hash, folding away the two reserved sentinel buckets (0/1).
 *  The caller has already classified the value as a NaN box. */
export function mapHashBigintArm(payload = '(i64.load (call $__ptr_offset (local.get $v)))') {
  return `(if (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))
      (then (local.set $h (call $__hash ${payload}))
        (return (if (result i32) (i32.le_u (local.get $h) (i32.const 1))
          (then (i32.add (local.get $h) (i32.const 2)))
          (else (local.get $h))))))`
}
