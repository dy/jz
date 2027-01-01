/**
 * Wasm-type / pointer-ABI param specialization — narrows a function's f64
 * JS-boundary params to 'i32'/'v128' from call-site consensus, or to an
 * OBJECT/SET/MAP/BUFFER pointer's raw i32 offset (applyPointerParamAbi) /
 * a TYPED pointer's i32 offset + elem-type aux (applyTypedPointerParamAbi).
 *
 * @module compile/narrow/param-abi
 */

import { ctx } from '../../ctx.js'
import { withCurrentFunction } from '../flow-state.js'
import { findMutations, reanalyzeBody, clearBodyFacts, invalidateBodies, setFuncBody } from '../analyze.js'
import { bindingFlows, flowNumbers, WORD_VALUE } from '../../type/interval-proof.js'
import { typedElemAux } from '../../../layout.js'
import { VAL } from '../../reps.js'
import { PTR_ABI_KINDS } from './caller-ctx.js'
import { isExported, isProgramExport, isOpen } from '../func-exports.js'
import { paramArrayLike, paramArrayLikeList, paramAllUsesNumeric, paramArrayWritten, isListLit } from '../param-numeric.js'
import { ensureParamRep } from '../../param-reps.js'
import { K, NUMBER, UNKNOWN, tagOf, paramOf, isNullable } from '../../summary/kind.js'
import { answeredAtCall } from '../../runtime-names.js'
import { walkAst, refsName, REFS_IN_EXPR, T, isBlockBody, blockList } from '../../ast.js'
import { holdsBoolBeside } from '../../kind.js'
import { frameNode } from '../../function.js'
import { materializeVariant, twinNodes } from '../variant.js'
import { mixesNumericKinds } from '../numeric-mix.js'

// A mutable i32 parameter holds a signed word over its lifetime only where
// every write of it is one: `p++`, arithmetic, unsigned shifts and negation
// can exceed signed width or produce -0. The writes are the interval proof's,
// in the function and in each closure that writes it (type/interval-proof.js
// flowNumbers), under the hypothesis that the parameter is the word.
function isIntSafeMutatedParam(func, p) {
  const saved = p.type
  p.type = 'i32'
  const word = withCurrentFunction(func.sig, () => {
    const { flows, unvalued } = bindingFlows([{ body: frameNode(func), sig: func.sig }], new Set([p.name]))
    return !unvalued.has(p.name) && flowNumbers(flows, new Map([[p.name, WORD_VALUE]])).get(p.name) === WORD_VALUE
  })
  if (!word) { p.type = saved; return false }
  return true
}

// Cross-function self-consistency check for a mutated param whose caller-side
// evidence (paramReps' r.wasm) ISN'T already 'i32'. The cursor-through-helper
// shape narrowMutatedParams targets (`nc = traceLoop(..., nc, ...)`) is
// circular: the call-site lattice (built ONCE, before this narrowing) reads
// the caller's own local through the SAME not-yet-narrowed analyzeBody pass —
// which widens it to f64 because, at that time, this func's OWN result isn't
// narrowed either (the callee-result half of the very cycle narrowI32Results
// resolves, but only AFTER param specialization runs). Neither half can settle
// first from its own evidence alone.
//
// Mirrors narrowI32Results' own "tentatively assume the i32 result, re-analyze,
// keep only if self-consistent" idiom (see callsSelf handling above) one hop
// further out: hypothesize this func's RESULT i32 (the param is already
// optimistically i32 on `p`, set by isIntSafeMutatedParam just before this
// runs) and ask the caller's OWN, unmodified analyzeBody — the exact prover
// every other local classification in the program trusts — whether the
// feeding argument settles i32 under that hypothesis. Committed only when
// EVERY call site agrees; an argument that isn't even a bare name, a caller
// with no body (raw/unknown), or a caller whose OTHER evidence disagrees fails
// closed to f64 — never a miscompile, only a forgone optimization.
function callerArgSelfConsistentI32(func, k, sites) {
  const savedResults = func.sig.results
  func.sig.results = ['i32']
  const touched = new Set()
  let ok = true
  for (const cs of sites) {
    if (!ok) break
    const arg = cs.argList[k]
    const callerFunc = cs.callerFunc
    if (typeof arg !== 'string' || !callerFunc?.body) { ok = false; break }
    touched.add(callerFunc.body)
    const locals = withCurrentFunction(callerFunc.sig,
      () => reanalyzeBody(callerFunc.body).locals)
    if (locals.get(arg) !== 'i32') ok = false
  }
  func.sig.results = savedResults
  // The hypothesis tainted analyzeBody's cache for every touched caller body —
  // invalidate again so the next (real, non-hypothetical) read re-derives clean.
  clearBodyFacts(touched)
  return ok
}

// A parameter every caller gives a word, its name written with more in the body (`x = table[i]`,
// one name for an index and an element that may be missing): the word is the parameter, of a
// name of its own, and the body's name a local that starts at it. (Not beside a default, which
// runs ahead of the body's first statement and may write the name, nor where the function gives
// its name to itself: the callers' words were read past that call, narrow/index.js applySiteRules.)
function startAtWord(func, k, sites) {
  const p = func.sig.params[k], word = `${p.name}${T}w`
  if (!isBlockBody(func.body) || frameNode(func) !== func.body || sites.some(s => s.callerFunc === func && refsName(s.argList[k], p.name))) return
  func.sig.params[k] = { ...p, name: word, type: 'i32' }
  setFuncBody(func, ['{}', [';', ['let', ['=', p.name, word]], ...blockList(func.body[1]).slice(1)]])
}

/** The narrowing runs twice; `last`, the second, leaves a typed array's parameter to
 *  specialize.js and gives one its callers pass a word a name for it (startAtWord). */
export function applyI32ParamSpecialization(paramReps, addressTaken, sitesByCallee, last = false) {
  for (const func of ctx.funcs.list) {
    if (func.raw || addressTaken.has(func.name)) continue
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const restIdx = func.rest ? func.sig.params.length - 1 : -1
    // A narrowed param type is a CALLER-side contract; a body-written param
    // keeps it ONLY when narrowMutatedParams (isIntSafeMutatedParam /
    // callerArgSelfConsistentI32, above) proves every mutation fits signed i32
    // AND the caller side self-consistent — otherwise the reassignment's RHS
    // isn't provably representable as i32 and the param stays f64. The blanket
    // "never written" exclusion still applies unmodified to
    // validateTypedLenParams/validateIntConstParams/applyPointerParamAbi below:
    // those guard DIFFERENT contracts (a static length, a literal constant, a
    // pointer identity) that a value-preserving int mutation can still break,
    // so they are not int-safety questions this lever answers.
    let mutated = null
    const view = ctx.summary?.at(func.sig)
    for (const [k, r] of reps) {
      if (k === restIdx || k >= func.sig.params.length) continue
      const p = func.sig.params[k]
      // (a word every read of it takes one, whatever its callers pass: narrow/words.js)
      if (func.defaults?.[p.name] != null || p.word) continue
      // A Boolean beside a number, a read observing which, keeps the tagged
      // f64 (kind.js boolTagged): the integer carrier reads a Boolean as 0 or 1.
      if (view && holdsBoolBeside(p.name, view) && !view.numericDemand(p.name)) continue
      // Admit f64 evidence when mutations preserve signed-word values.
      if (r.wasm != null && r.wasm !== 'v128' && r.wasm !== 'i32' && r.wasm !== 'f64') continue
      if (r.wasm === 'i32' && p.type === 'i32') continue
      if (mutated === null) {
        mutated = new Set()
        if (func.body) findMutations(frameNode(func), new Set(func.sig.params.map(p => p.name)), mutated)
      }
      if (mutated.has(p.name)) {
        if (!func.body || r.wasm === 'v128') continue
        const given = r.wasm === 'i32', origType = p.type, sites = sitesByCallee.get(func.name) ?? []
        if (isIntSafeMutatedParam(func, p) && (given || r.wasm === 'f64' && callerArgSelfConsistentI32(func, k, sites))) continue
        p.type = origType
        if (last && given && r.val === VAL.NUMBER) startAtWord(func, k, sites)
        continue
      }
      // SIMD: a param passed a v128 (lane vector) at every call site is a v128 param.
      if (r.wasm === 'v128') { p.type = 'v128'; continue }
      if (r.wasm !== 'i32') continue
      if (last && r.val === VAL.TYPED) continue
      p.type = 'i32'
    }
  }
}

// typedLen rides the same safety rails as intConst: only module-local direct
// callees (not exported / value-used / raw), no rest/default positions, and a
// body that never writes the param. Additionally requires the SETTLED typedCtor
// — length evidence for a receiver that never proved typed is dead weight the
// `.length` fold must not trust.
export function validateTypedLenParams(paramReps, addressTaken) {
  for (const func of ctx.funcs.list) {
    const hostReachable = isExported(func) || func.raw || addressTaken.has(func.name)
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const restIdx = func.rest ? func.sig.params.length - 1 : -1
    let candidates = null
    for (const [k, r] of reps) {
      if (r.typedLen == null) continue
      if (hostReachable || !func.body || k === restIdx || k >= func.sig.params.length ||
          r.typedCtor == null) { r.typedLen = null; continue }
      const pname = func.sig.params[k].name
      if (func.defaults?.[pname] != null) { r.typedLen = null; continue }
      ;(candidates ||= new Map()).set(pname, r)
    }
    if (!candidates) continue
    const mutated = new Set()
    findMutations(frameNode(func), new Set(candidates.keys()), mutated)
    for (const name of mutated) candidates.get(name).typedLen = null
  }
}

// lenBoundOf rides similar safety rails to typedLen: module-local direct
// callees only (not exported/value-used/raw), no rest/default position on
// EITHER param (the bound-param k or the receiver-param r.lenBoundOf points
// at), and a body that never writes either name — the caller-side proof
// (summaries.js's boundedByCallerLength) is an entry-time fact about the
// values passed at the call; a body that reassigns either name could hold
// something else by the time a consumer relies on it. See
// ledger-performance.md §6.1 for the full soundness contract.
export function validateLenBoundOfParams(paramReps, addressTaken) {
  for (const func of ctx.funcs.list) {
    const hostReachable = isExported(func) || func.raw || addressTaken.has(func.name)
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const restIdx = func.rest ? func.sig.params.length - 1 : -1
    for (const [k, r] of reps) {
      if (r.lenBoundOf == null) continue
      const ri = r.lenBoundOf
      if (hostReachable || !func.body || k === restIdx || ri === restIdx ||
          k >= func.sig.params.length || ri >= func.sig.params.length) { r.lenBoundOf = null; continue }
      const pname = func.sig.params[k].name, recvName = func.sig.params[ri].name
      if (func.defaults?.[pname] != null || func.defaults?.[recvName] != null) { r.lenBoundOf = null; continue }
      const mutated = new Set()
      findMutations(frameNode(func), new Set([pname, recvName]), mutated)
      if (mutated.has(pname) || mutated.has(recvName)) r.lenBoundOf = null
    }
  }
}

export function validateIntConstParams(paramReps, addressTaken) {
  for (const func of ctx.funcs.list) {
    if (isExported(func) || func.raw || addressTaken.has(func.name)) continue
    if (!func.body) continue
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const restIdx = func.rest ? func.sig.params.length - 1 : -1
    let candidates = null
    for (const [k, r] of reps) {
      if (r.intConst == null || k === restIdx) continue
      if (k >= func.sig.params.length) { r.intConst = null; continue }
      const pname = func.sig.params[k].name
      if (func.defaults?.[pname] != null) { r.intConst = null; continue }
      ;(candidates ||= new Map()).set(pname, r)
    }
    if (!candidates) continue
    const mutated = new Set()
    findMutations(frameNode(func), new Set(candidates.keys()), mutated)
    for (const name of mutated) candidates.get(name).intConst = null
  }
}

// The positions of a node that hold a name without reading a binding: a member's
// name, a literal key, a string's text. A closure keeps its names: its body is
// compiled apart, with the constant as a fact of the binding (closure-emit.js).
const NAME_SLOTS = { '.': 2, ':': 1 }
const OPAQUE = new Set(['str', '=>', 'function', 'function*', 'class', 'import', 'export'])
const replaceReads = (node, subst) => {
  if (!Array.isArray(node) || OPAQUE.has(node[0])) return
  const skip = NAME_SLOTS[node[0]]
  for (let i = 1; i < node.length; i++) {
    const c = node[i]
    if (i === skip) continue
    if (typeof c === 'string') { const v = subst.get(c); if (v !== undefined) node[i] = [null, v] }
    else replaceReads(c, subst)
  }
}

/** A parameter every call fixes to one integer (`intConst`, validated: never
 *  written, no default, not the rest) reads as that integer in its body: an
 *  index, a stride, an offset the consumers then see as the literal they serve
 *  best (a store inside a fixed length, a folded sum), not as a name whose value
 *  a fact carries. The parameter stays in the signature: callers pass what the
 *  body no longer reads. In place, so every plan keyed by a node keeps its key. */
export function substituteIntConstParams(paramReps, addressTaken) {
  let changed = false
  for (const func of ctx.funcs.list) {
    if (isExported(func) || func.raw || addressTaken.has(func.name) || !func.body) continue
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const restIdx = func.rest ? func.sig.params.length - 1 : -1
    let subst = null
    for (const [k, r] of reps) {
      if (r.intConst == null || k === restIdx || k >= func.sig.params.length) continue
      const pname = func.sig.params[k].name
      if (func.defaults?.[pname] != null) continue
      ;(subst ??= new Map()).set(pname, r.intConst)
    }
    if (!subst) continue
    const view = ctx.summary.at(func.sig)
    // Keep unions: a later typeof guard can prove the BigInt arm at emission.
    if (mixesNumericKinds(frameNode(func), n => typeof n === 'string' && subst.has(n)
      ? NUMBER : view.kindOfExpr(n))) continue
    replaceReads(frameNode(func), subst)
    changed = true
  }
  return changed
}

export function applyPointerParamAbi(paramReps, addressTaken) {
  for (const func of ctx.funcs.list) {
    if (isExported(func) || func.raw || addressTaken.has(func.name)) continue
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const restIdx = func.rest ? func.sig.params.length - 1 : -1
    // A pointer-narrowed param is a CALLER-side contract (unboxed i32 offset,
    // reads rebox via ptrKind/ptrAux). The body keeps it only if it never
    // WRITES the param: a reassignment (`v = v['@@iterator']()`) stores a
    // boxed f64 into the i32 local — mixed views, wasm validation failure
    // (the recorded reassigned-param kind bug). Same rule the wasm-type
    // narrowing applies, for the same reason.
    let mutated = null
    for (const [k, r] of reps) {
      // The summary's kind: every argument at every site proves the same pointer kind.
      const hv = r.val
      if (!PTR_ABI_KINDS.has(hv)) continue
      if (r.mayBeUndefined) continue   // an i32 offset has no `undefined` (see applyTypedPointerParamAbi)
      if (k === restIdx) continue
      if (k >= func.sig.params.length) continue
      const p = func.sig.params[k]
      if (p.type === 'i32') continue
      if (func.defaults?.[p.name] != null) continue
      if (mutated === null) {
        mutated = new Set()
        if (func.body) findMutations(frameNode(func), new Set(func.sig.params.map(q => q.name)), mutated)
      }
      if (mutated.has(p.name)) continue
      // OBJECT is the one PTR_ABI_KINDS member whose unboxed i32 offset is
      // ambiguous without a schema id: SET/MAP/BUFFER have a fixed runtime layout
      // (aux always 0, per narrowPointerResults), but an OBJECT's payload slots are
      // laid out per-schema, and the offset alone can't tell a reader which schema
      // to rebox against. r.schemaId is the SAME hard (never-reset) call-site fact
      // narrowPointerResults' return-value arm trusts (param-reps.js: "schemaId ...
      // stay HARD"); demanding it here too, and skipping the narrow when it's absent
      // or conflicting, closes the gap this function used to leave: it set
      // p.ptrKind = VAL.OBJECT with no p.ptrAux, so every later reboxer of this
      // param — asF64's boxPtrIR defaults an omitted aux to 0 — stamped the offset
      // with WHATEVER schema happens to be id 0 program-wide (a live, unrelated
      // object's field layout, not this parameter's own). A fresh instance built
      // from that mistagged parameter (watr's own `normalize(opts)`, opts narrowed
      // this way with no callers.length>1 disagreement to save it) then reads as
      // if it belonged to schema 0 — the wild "phantom keys" class of miscompile.
      if (hv === VAL.OBJECT) {
        const aux = r.schemaId
        if (aux == null) continue
        p.ptrAux = aux
      }
      p.type = 'i32'
      p.ptrKind = hv
    }
  }
}

export function narrowableFuncs(addressTaken) {
  return ctx.funcs.list.filter(f =>
    !f.raw && !addressTaken.has(f.name) && f.sig.results.length === 1
  )
}

export function applyTypedPointerParamAbi(paramReps, addressTaken) {
  for (const func of ctx.funcs.list) {
    if (func.raw || addressTaken.has(func.name)) continue
    // An exported function narrows only the parameters the export contract
    // normalizes at entry (applyExportTypedArrayAbi); the host may pass anything
    // to the rest.
    const exported = isExported(func)
    if (exported && !func.sig.params.some(p => p.boundaryTyped)) continue
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const restIdx = func.rest ? func.sig.params.length - 1 : -1
    let mutated = null   // body-write guard — same contract as applyPointerParamAbi
    for (const [k, r] of reps) {
      const ctor = r.typedCtor
      if (ctor == null) continue
      // An argument absent on some path (an uninitialized `let` returned, a
      // record field assigned on the other path) keeps its constructor for the
      // body's reads, but an i32 offset has no `undefined`: the boxed carrier
      // stays, so `o instanceof Float32Array` and `o == null` can see it.
      if (r.mayBeUndefined) continue
      if (exported && !func.sig.params[k]?.boundaryTyped) continue
      if (k === restIdx) continue
      if (k >= func.sig.params.length) continue
      const p = func.sig.params[k]
      if (p.type === 'i32') continue
      if (func.defaults?.[p.name] != null) continue
      if (mutated === null) {
        mutated = new Set()
        if (func.body) findMutations(frameNode(func), new Set(func.sig.params.map(q => q.name)), mutated)
      }
      if (mutated.has(p.name)) continue
      const aux = typedElemAux(ctor)
      if (aux == null) continue
      p.type = 'i32'
      p.ptrKind = VAL.TYPED
      p.ptrAux = aux
    }
  }
}


/** The element kinds an export's typed slots take. The origin, under the public
 *  name, takes Float64Array at every slot; each variant, under a hidden export
 *  name (`<function>:<key>`), is the same body with its own kinds: Float32Array
 *  at every slot, or Float32Array at the in-place slots (stored into and read)
 *  and Float64Array at the others. The host calls the one its arguments fit
 *  exactly (interop.js), so an element the body stores and reads back rounds
 *  as the caller's own array rounds it, and a Float32Array block crosses as
 *  itself. */
const ORIGIN_KINDS = { inPlace: 'Float64Array', other: 'Float64Array' }
const KIND_VARIANTS = [
  { key: 'Float32Array', inPlace: 'Float32Array', other: 'Float32Array' },
  { key: 'mixed', inPlace: 'Float32Array', other: 'Float64Array' },
]
/** The variants that type an open slot too (one whose elements are numbers by the argument's
 *  kind alone, applyExportTypedArrayAbi): every typed slot of one float kind. The origin and the
 *  variants above leave such a slot as it comes; these come first in the list the host reads
 *  (`v`), and it calls one only where each open slot's argument is exactly the kind. */
const OPEN_VARIANTS = [
  { key: 'F64', inPlace: 'Float64Array', other: 'Float64Array', open: true },
  { key: 'F32', inPlace: 'Float32Array', other: 'Float32Array', open: true },
]


/** A slot takes the typed pointer ABI in `ctor`'s kind: the wrapper normalizes
 *  the host value at entry, the lattice sees a typed argument at every
 *  forward. The pointer narrowing itself waits for applyTypedPointerParamAbi,
 *  after the fixpoint: an i32 signature this early reads as a numeric i32 at
 *  every forward (applyI32ParamSpecialization) instead of a pointer. A
 *  trailing `+` asks the wrapper to copy the storage back after the call. */
function typeSlot(func, k, ctor, writes, inPlace, paramReps, strict = false, grows = null) {
  const p = func.sig.params[k], rep = ensureParamRep(paramReps, func.name, k)
  rep.val = VAL.TYPED
  ;(rep.possibleKinds ||= new Set()).add(VAL.TYPED)   // the boundary supplies this kind
  rep.typedCtor = 'new.' + ctor
  rep.recvArrTyped = true   // the receiver IS typed: no runtime kind probe at reads
  p.boundaryTyped = writes ? ctor + '+' : ctor
  if (inPlace) p.boundaryInPlace = true
  if (strict) p.boundaryStrict = true
  if (grows) p.boundaryGrows = grows
}

/** The kind variants an export's slots call for, each exported under its
 *  hidden name, minted once: Float32Array always, the mixed kinds only where
 *  an in-place slot and another stand side by side (otherwise they are the
 *  origin's, or Float32Array's). A variant minted after some slots took the
 *  origin's kinds takes them in its own. A variant calls what its origin
 *  calls, from its own body: those calls join the census, so every callee's
 *  lattice sees the kinds the variant passes (a callee fed two kinds splits
 *  per kind, specializeBimorphicTyped). */
function mintKindVariants(func, slots, paramReps, callSites) {
  // the slots the origin types: an open one is none of them, and a function of open slots alone
  // has no kinds of its own to vary
  const typed = func.sig.params.filter(p => p.boundaryTyped), closed = slots.filter(s => !s.open)
  const inPlace = typed.some(p => p.boundaryInPlace) || closed.some(s => s.inPlace)
  const other = typed.some(p => !p.boundaryInPlace) || closed.some(s => !s.inPlace)
  const own = callSites.filter(cs => cs.callerFunc === func)
  func.boundaryVariants ??= []
  for (const kinds of [...(slots.some(s => s.open) ? OPEN_VARIANTS : []), ...(typed.length || closed.length ? KIND_VARIANTS : [])]) {
    if (func.boundaryVariants.some(v => v.func.boundaryKinds === kinds)) continue
    if (kinds.inPlace !== kinds.other && !(inPlace && other)) continue
    const clone = materializeVariant({ origin: func, name: `${func.name}$${kinds.key}`, kind: 'boundary-kind', paramReps, eligibleSites: [], fallback: func })
    clone.boundaryKinds = kinds
    clone.boundaryOrigin = func.name
    // a slot copied typed keeps its in-place mark: it takes its kind in the variant's
    clone.sig.params.forEach((p, k) => { if (p.boundaryTyped) typeSlot(clone, k, p.boundaryInPlace ? kinds.inPlace : kinds.other, p.boundaryTyped.endsWith('+'), !!p.boundaryInPlace, paramReps) })
    const twin = twinNodes(func.body, clone.body), at = n => twin.get(n) ?? n
    for (const cs of own) {
      if (!twin.has(cs.node)) continue
      const argList = cs.argList.map(at), node = at(cs.node)
      callSites.push(cs.synthetic ? { callee: cs.callee, argList, callerFunc: clone, node, synthetic: true } : { callee: cs.callee, argList, callerFunc: clone, node })
    }
    const exportName = `__jz_${func.name}:${kinds.key}`
    ctx.funcs.exports[exportName] = clone.name
    // (the host reads the list in order: a variant that types an open slot before those that leave it)
    func.boundaryVariants.splice(kinds.open ? func.boundaryVariants.filter(v => v.func.boundaryKinds.open).length : func.boundaryVariants.length, 0, { exportName, func: clone })
  }
}

/** A function whose parameter is a list of numeric array-likes (a kernel's
 *  channels), called with lists of different typed kinds (`ms([X, Y])` over
 *  Float32Arrays beside `ms([P, Q])` over Float64Arrays, a Float32Array kind
 *  variant's `ms([l, r])` beside its origin's), takes a copy per kind: a call
 *  whose list literal holds one constructor calls the copy for it, the other
 *  calls keep the original. The solver joins every list a parameter receives
 *  into one cell, so one body would read each element behind a run-time kind
 *  test. A copy calls what its original calls, from its own body: those calls
 *  join the census, where a helper fed both kinds splits in turn. */
const MAX_LIST_KINDS = 4

// What a copy of a function by its calls can stand for: a body written in the source, whose calls
// name it. Not one with a rest parameter (its calls pack their arguments; specializeFixedRestCalls
// makes its copies, one a count), a raw one, or one whose result the summary answers at the call
// (the modeled results among them): the name is what those facts are keyed by.
const copyable = (f) => !!f.body && !f.raw && !f.rest && !answeredAtCall(f.name)

export function splitByListKinds(programFacts) {
  const { callSites, paramReps } = programFacts, addressTaken = programFacts.programIndex.addressTaken
  const sitesOf = new Map()
  for (const cs of callSites) {
    const list = sitesOf.get(cs.callee)
    if (list) list.push(cs); else sitesOf.set(cs.callee, [cs])
  }
  // The constructor every element of a call's list literal holds, or null.
  const listCtor = (cs, k) => {
    const a = cs.argList[k]
    if (!isListLit(a)) return null
    const q = ctx.summary.at(cs.callerFunc?.sig)
    let ctor = null
    for (let j = 1; j < a.length; j++) {
      const c = q.typedCtorOfExpr(a[j])
      if (c == null || (ctor != null && c !== ctor)) return null
      ctor = c
    }
    return ctor
  }
  let split = false
  for (const func of ctx.funcs.list.slice()) {
    if (isExported(func) || func.raw || !func.body || func.rest || addressTaken.has(func.name)) continue
    const sites = sitesOf.get(func.name)
    if (!sites) continue
    const ks = []
    func.sig.params.forEach((p, k) => {
      if (p.type === 'f64' && func.defaults?.[p.name] == null && paramArrayLikeList(func.body, p.name, new Set(), func.sig.params.map(q => q.name), func.sig)) ks.push(k)
    })
    if (!ks.length) continue
    const combos = sites.map(cs => { const c = ks.map(k => listCtor(cs, k)); return c.every(Boolean) ? c.join('|') : null })
    const kinds = new Set(combos.filter(Boolean))
    if (!kinds.size || kinds.size > MAX_LIST_KINDS || (kinds.size === 1 && !combos.includes(null))) continue
    const own = callSites.filter(cs => cs.callerFunc === func)
    for (const kind of kinds) {
      const ctors = kind.split('|')
      const clone = materializeVariant({
        origin: func, name: `${func.name}$${ctors.map(c => c.replace(/^new\./, '')).join('$')}`, kind: 'list-kind', paramReps,
        factOverrides: ks.map((k, i) => ({ k, patch: r => { r.arrayElemTypedCtor = ctors[i] } })),
        eligibleSites: sites.filter((_, i) => combos[i] === kind), fallback: func,
      })
      const twin = twinNodes(func.body, clone.body), at = n => twin.get(n) ?? n
      for (const cs of own) {
        if (!twin.has(cs.node)) continue
        const argList = cs.argList.map(at), node = at(cs.node)
        callSites.push(cs.synthetic ? { callee: cs.callee, argList, callerFunc: clone, node, synthetic: true } : { callee: cs.callee, argList, callerFunc: clone, node })
      }
    }
    split = true
  }
  return split
}

/** An export the module also calls is two functions: the host's, and the module's own copy.
 *  One body served both, so the host's arguments, which may be anything, were every caller's:
 *  `fib(n - 1)` passed a number to a parameter that had to take a string, a kernel a second
 *  export calls had no typed slot, and each inside call ran the path the host's needs. The
 *  module's calls go to a copy (`<name>$own`, its calls of itself too); nothing inside the
 *  module calls the export after, so the boundary's contracts are its own, and the copy is
 *  typed by the module's calls alone. Split where that tells something: a parameter the body
 *  uses as an array, or one every inside call hands a typed array, or a number where the
 *  body's own uses do not already make it one. Not one with a rest parameter. Every level
 *  splits, the level off and the size tier among them: the export's contracts are what the
 *  host may hand it, which must not turn on the level.
 *  A function taken as a value is open too (func-exports.js isOpen), its callers as unlisted
 *  as the host, but it is not split here, nor is an export the program also takes as a value:
 *  what a value's callers hand it is no contract a boundary settles, the open body takes it
 *  as it comes at every level, and the copy its calls by name go to decides only what those
 *  calls cost. That copy is the worlds' (`splitHostWorld`), ahead of the inliners, made where
 *  the level trades bytes for speed. */
export function splitHostEntries(programFacts) {
  // (the plan asks this of the facts as first collected: the names taken as values, no index of the program
  // yet, so no call the census makes up for a table of functions, which names no site to send elsewhere)
  const { callSites, paramReps } = programFacts, addressTaken = programFacts.addressTakenNames
  const sitesOf = new Map()
  for (const cs of callSites) {
    const list = sitesOf.get(cs.callee)
    if (list) list.push(cs); else sitesOf.set(cs.callee, [cs])
  }
  let split = false
  for (const func of ctx.funcs.list.slice()) {
    if (!isExported(func) || func.raw || !func.body || func.rest || addressTaken?.has(func.name) || !func.sig.params.length) continue
    const sites = sitesOf.get(func.name)
    if (!sites) continue
    const names = func.sig.params.map(q => q.name), body = frameNode(func), own = ctx.summary.at(func.sig)
    // (a parameter the body's own uses make a number is one at the boundary already: the host's
    // value is converted there, and the module's calls tell nothing more)
    const given = (k, tag) => sites.every(cs => { const kind = ctx.summary.at(cs.callerFunc?.sig).kindOfExpr(cs.argList[k]); return kind != null && tagOf(kind) === tag && !isNullable(kind) })
    const told = func.sig.params.some((p, k) => p.type === 'f64' && func.defaults?.[p.name] == null && (
      paramArrayLike(body, p.name, new Set(), names, func.sig) != null || given(k, K.TYPED) ||
      given(k, K.NUMBER) && !own.numericDemand(p.name) && !paramAllUsesNumeric(body, p.name)))
    if (!told) continue
    // the module's calls go to the copy, the copy's calls of the function among them
    const copy = materializeVariant({ origin: func, name: `${func.name}$own`, kind: 'own-copy', paramReps, eligibleSites: sites, fallback: func })
    const twin = twinNodes(func.body, copy.body)
    for (const cs of sites) if (cs.callerFunc === func && twin.has(cs.node)) twin.get(cs.node)[1] = copy.name
    split = true
  }
  return split
}

/** The host's world and the module's. An exported function the host may hand a value of
 *  unknown kind (a root) runs on it, and so does every function it calls with it. Where the
 *  module's own code calls those functions too, one body held the join of both: a helper the
 *  export hands the host's array and a second export hands an array of numbers read each
 *  element behind a test of what it holds, in the module's calls as in the host's, and the two
 *  arrays were one cell to the summary from then on. A function both worlds reach is two. Of a
 *  root, the module's calls go to a copy (`<name>$own`) and the host keeps the name; of any
 *  other function, the calls of the host's world go to a copy (`<name>$host`) and the module
 *  keeps the original. The host's world is the roots, the functions they alone reach and the
 *  `$host` copies; a call there of a root stays a call of the root, which takes anything
 *  (splitHostEntries, after the inliners, sends it to a copy where the root's contract asks).
 *  The module's functions are then called by the module alone, each the function the program
 *  would have with no host: ahead of the inliners, which count a function's sites, and a copy
 *  stands where its function does, so the passes that walk the functions in order meet a
 *  world's as the source wrote them.
 *  What the two worlds still share is the module's state: a scratch array both write holds
 *  what the host's world stores there.
 *  A function taken as a value that callers the summary cannot see reach (the host's through an
 *  export, any code's through a value that escapes it) is open as an export is, and its calls by
 *  name are listed all the same: one body served both, so a held `step(p, dt)` read an object
 *  its caller made as a value of any kind, twelve times slower. Its calls by name go to a copy
 *  (`<name>$own`) where they tell a parameter the body reads as anything one kind; the value keeps
 *  the name, with its identity (`f === keep[0]`), the members a namespace reads through it and a
 *  value of itself a body takes, and so do the calls of its own body, which the value's callers
 *  run. The open body stays where the one body was, a start of the module's world reading what it
 *  read, and is the root of the value's world by its calls alone: a function it hands one of those
 *  parameters, which the module's other calls hand a value of a known kind, is copied for it
 *  (`$host`, `adv(p, dt)` in a held `step(p, dt)`), and so on down what the copy hands them; what
 *  it calls with its own values, or with what the module hands anything too, is one function, as
 *  on main. A call of it in the host's world is the open body's, as a root's is, but where those
 *  calls tell a `$host` copy a kind.
 *  (A copy splits neither a member nor `this`: a member is read through the name, or is a module
 *  global already, flattenFuncNamespaces, ahead of here; and no function a name holds reads
 *  `this`, which prepare refuses outside a method, a method of an object literal being a closure,
 *  no name's.) Made a root, every held function with a parameter of a known kind was one, its open
 *  body left with no caller the summary walks once its calls by name went to the copy: what it
 *  called was copied for it and read its receivers as values of no kind, a property set
 *  dispatched over every class with a setter of that name (webaudio's node classes, held in an
 *  array for their prototypes: 24 KB at the speed tier).
 *  A copy more is bytes, made where the level trades them for speed (`splitHostWorld`): at the
 *  size tier a held function's copy was its body twice where the open body already reads its
 *  arguments as anything (three's Quaternion.slerpFlat, 2,886 bytes of threeanim's 65,974). */
export function splitHostWorld(programFacts) {
  const { callSites, paramReps } = programFacts, taken = programFacts.addressTakenNames
  // A root: an export of the program's own (the runtime's contract with the host is the runtime's, whatever it
  // takes) with a parameter its body reads that the summary holds no Number. A held one: a function taken as a
  // value that callers the summary cannot see reach, through the value or as an export, with a parameter of no
  // known kind. (`unknown`: the parameters of no known kind of each, by position)
  const roots = new Set(), held = new Set(), unknown = new Map()
  for (const f of ctx.funcs.list) {
    const value = taken?.has(f.name) === true
    if (!copyable(f) || !isProgramExport(f) && !(value && ctx.summary.escaped?.has(f.name))) continue
    const view = ctx.summary.at(f.sig), frame = frameNode(f), kindOf = (p) => refsName(frame, p.name, REFS_IN_EXPR) ? tagOf(view.kindOfExpr(p.name)) : K.NUMBER
    unknown.set(f.name, f.sig.params.map((p, k) => kindOf(p) === K.ANY ? k : -1).filter(k => k >= 0))
    if (value) { if (unknown.get(f.name).length) held.add(f.name) }
    else if (f.sig.params.some(p => kindOf(p) !== K.NUMBER)) roots.add(f.name)
  }
  if (!roots.size && !held.size) return false
  // who calls whom ('' the module's own code), and the calls of each function
  const callees = new Map(), sitesOf = new Map()
  const listed = (map, key) => { let l = map.get(key); if (!l) map.set(key, l = []); return l }
  for (const cs of callSites) if (ctx.funcs.map.has(cs.callee)) { listed(callees, cs.callerFunc?.name ?? '').push(cs.callee); listed(sitesOf, cs.callee).push(cs) }
  const reach = (from) => {
    const seen = new Set(), todo = from.flatMap(name => callees.get(name) ?? [])
    while (todo.length) { const name = todo.pop(); if (!seen.has(name)) { seen.add(name); todo.push(...callees.get(name) ?? []) } }
    return seen
  }
  // The module's world starts at its own code, at the exports that are no roots and at a function taken
  // as a value. (One a table alone reaches is neither world's by this count: the census makes up its calls,
  // which name no site to send elsewhere; it keeps its one body, and the calls it makes.)
  const starts = ['']
  for (const f of ctx.funcs.list) if (!roots.has(f.name) && isOpen(f, taken)) starts.push(f.name)
  const hosts = reach([...roots]), ours = reach(starts)
  for (const name of starts) ours.add(name)
  const valued = new Set()   // the held functions whose calls by name go to a copy: each open body the value's world's root
  const hostBody = (f) => f != null && (roots.has(f.name) || valued.has(f.name) || hosts.has(f.name) && !ours.has(f.name))
  // the calls of `name` a world's copy of it takes: the host's world's, or the module's; not those of a held
  // function's own body, which the value's callers run, nor the module's of a root's (the host's world's)
  const callsIn = (name, host) => (sitesOf.get(name) ?? []).filter(cs => !cs.synthetic && hostBody(cs.callerFunc) === host && (cs.callerFunc?.name !== name || host && !held.has(name)))
  // Where a copy tells something: a parameter of no known kind that every one of the calls hands a value of a
  // known kind (a string at one and a number at another are the copy's to split by, narrow/specialize.js
  // specializeValKindDichotomy, where an open function is not). One call that hands a value of any kind makes
  // the copy's parameter what the body's was: `fib(x)` in an exported `f(x)` beside `fib(n - 1)` made a copy
  // that read its `n` as before, 254 bytes more.
  const toldAt = (name, calls) => calls.length ? unknown.get(name).filter(k => calls.every(cs => {
    const kd = cs.argList[k] == null ? null : ctx.summary.at(cs.callerFunc?.sig).kindOfExpr(cs.argList[k])
    return kd != null && tagOf(kd) !== K.ANY && tagOf(kd) !== K.NONE
  })) : []
  const told = (name, calls) => toldAt(name, calls).length > 0
  // The value's world, by the calls: a held function's open body hands what it calls the anything its value's
  // callers hand it, where its copy hands the kinds its calls by name tell. A function it calls with one of
  // those parameters, which the module's other calls hand a value of a known kind, is copied for it (`$host`),
  // and so on down what that copy calls with them; nothing else is (what it calls with its own values, or with
  // what the module hands anything too, is one function as on main).
  const callsOf = new Map()
  for (const cs of callSites) if (cs.callerFunc && !cs.synthetic) listed(callsOf, cs.callerFunc.name).push(cs)
  const passed = new Map()   // a function the value's world calls → its parameters that world hands anything and the module a kind
  const pass = (name, params) => {
    const view = ctx.summary.at(ctx.funcs.map.get(name).sig)
    for (const cs of callsOf.get(name) ?? []) {
      const g = ctx.funcs.map.get(cs.callee)
      if (!g || roots.has(g.name) || held.has(g.name) || !copyable(g) || !ours.has(g.name)) continue
      const module = (sitesOf.get(g.name) ?? []).filter(s => !hostBody(s.callerFunc) && !passed.has(s.callerFunc?.name) && s.callerFunc?.name !== g.name)
      const ks = g.sig.params.map((q, j) => {
        const a = cs.argList[j]
        if (a == null || !params.some(p => refsName(a, p)) || tagOf(view.kindOfExpr(a)) !== K.ANY) return null
        return module.every(s => { const kd = s.argList[j] == null ? null : ctx.summary.at(s.callerFunc?.sig).kindOfExpr(s.argList[j]); return kd != null && tagOf(kd) !== K.ANY }) ? q.name : null
      }).filter(Boolean)
      const had = passed.get(g.name) ?? [], more = ks.filter(q => !had.includes(q))
      if (!more.length) continue
      passed.set(g.name, [...had, ...more])
      hosts.add(g.name)
      pass(g.name, [...had, ...more])
    }
  }
  for (const name of held) {
    const ks = toldAt(name, callsIn(name, false))
    if (!ks.length) continue
    valued.add(name)
    pass(name, ks.map(k => ctx.funcs.map.get(name).sig.params[k].name))
  }
  // Each copy is made of its function as written, beside it; the calls are turned once all are made
  // (a copy made after would take the turned calls of the body it copies: the host's copy of a
  // helper that calls a root would call the module's copy of the root).
  const copies = (names, suffix, kind) => new Map(names.map(name => {
    const f = ctx.funcs.map.get(name), list = ctx.funcs.list
    const copy = materializeVariant({ origin: f, name: name + suffix, kind, paramReps, fallback: f })
    list.splice(list.indexOf(copy), 1)
    list.splice(list.indexOf(f) + 1, 0, copy)
    return [name, copy]
  }))
  const own = copies([...[...roots].filter(name => ours.has(name)), ...valued], '$own', 'own-copy')
  // (a root the host's world calls is one of its copies too, where the copy tells something. A parameter the
  // host may hand anything, that the body uses as an array: the root proper is then the host's call alone,
  // whose contract the boundary settles ahead of the inliners. Or such a parameter the calls of the host's
  // world tell a kind: an array the host's world made, a polygon copied out of the host's and passed to an
  // exported `reverse`, would be one cell with whatever the host hands it, and `fib(n - 1)`'s number a value
  // of any kind. A root told nothing, a constructor handed the count its caller was handed, is one function.)
  const arrayLike = (name) => {
    const f = ctx.funcs.map.get(name), frame = frameNode(f), names = f.sig.params.map(q => q.name)
    return unknown.get(name).some(k => paramArrayLike(frame, names[k], new Set(), names, f.sig) != null)
  }
  // (and so is a held function the host's world calls: the open body takes anything already, and a copy is one
  // where those calls tell it a kind)
  const host = copies([...hosts].filter(name => (roots.has(name) || held.has(name) ? roots.has(name) && arrayLike(name) || told(name, callsIn(name, true)) : ours.has(name)) && copyable(ctx.funcs.map.get(name))), '$host', 'host-world')
  if (!own.size && !host.size) return false
  for (const world of [own, host]) {
    for (const [name, copy] of world) {
      materializeVariant({ origin: ctx.funcs.map.get(name), key: copy.name, name: copy.name, kind: world === host ? 'host-world' : 'own-copy', eligibleSites: callsIn(name, world === host), fallback: ctx.funcs.map.get(name) })
    }
    // a copy's own calls are its world's
    for (const copy of world.values()) walkAst(copy.body, { enter: n => { if (n[0] === '()' && typeof n[1] === 'string' && world.has(n[1])) n[1] = world.get(n[1]).name } })
  }
  return true
}

/** A function its callers hand arrays of different kinds is a copy for each kind. One body's
 *  parameter held the join: a typed array of one constructor here, of another there, a plain
 *  array at a third call. The summary names an array by the one cell its kind carries, and a
 *  kind of several tags carries none: the plain array was lost to it wherever it flowed (its
 *  elements anything, in its maker's loops too), and every read in the body asked the kind at run
 *  time. A copy is made for each combination of kinds the calls hand the parameters that
 *  disagree; a call that names no kind (a value of several, or of none known) keeps the function
 *  as written, which also keeps its first callers' kinds where every call names one. A copy's
 *  own calls hand its parameters on by the kind it was made for (`held`), so a chain of helpers
 *  splits in one pass, a recursion's calls of itself among them; the summary is taken once after.
 *  Ahead of the inliners, and the kind tests a copy decides are folded after it (plan/index.js): a
 *  copy made later would keep `if (Array.isArray(o)) o.push(v)` for a parameter carried as a
 *  pointer, an arm never taken that the emitter writes for a value. So the boundary's variants of
 *  other kinds, minted after the inliners, call what their origins call: a helper they hand their
 *  own kind is split one level by the typed constructors' pass, as before. A copy is bytes, made
 *  where the level trades them for speed (`splitArrayKinds`). */
const MAX_ARRAY_KINDS = 4
export function splitArrayKinds(programFacts) {
  const { callSites, paramReps } = programFacts, taken = programFacts.addressTakenNames
  const sitesOf = new Map(), callsOf = new Map()
  const listed = (map, key, v) => { const l = map.get(key); if (l) l.push(v); else map.set(key, [v]) }
  const census = (cs) => { listed(sitesOf, cs.callee, cs); if (cs.callerFunc) listed(callsOf, cs.callerFunc, cs) }
  for (const cs of callSites) census(cs)
  const held = new Map()   // a function all of whose calls now hand one kind → Map(parameter → that kind)
  const kindAt = (cs, k) => {
    const a = cs.argList[k], known = typeof a === 'string' ? held.get(cs.callerFunc)?.get(a) : undefined
    if (known !== undefined) return known
    const view = ctx.summary.at(cs.callerFunc?.sig), kd = a == null ? null : view.kindOfExpr(a)
    if (kd == null) return null
    // (a view and an array that owns its storage are one kind: the summary joins them, the bit read at run time)
    if (tagOf(kd) === K.TYPED) return view.typedCtorOfExpr(a)?.replace(/^new\.|\.view$/g, '') ?? null
    return tagOf(kd) === K.ARRAY && paramOf(kd) !== UNKNOWN ? 'Array' : null
  }
  // (a function that makes closures keeps its one body: a copy's closures are other closures, and a field
  // that held one, called directly, would hold one of two and call through the table)
  const makes = (f) => { let any = false; walkAst(f.body, { enter: (n) => { if (n[0] === '=>') any = true; if (any) return false } }); return any }
  let split = false
  for (const todo = ctx.funcs.list.slice(); todo.length;) {
    const func = todo.shift(), sites = sitesOf.get(func.name)
    if (!copyable(func) || isOpen(func, taken) || makes(func) || !sites || sites.length < 2 || sites.some(cs => cs.synthetic)) continue
    // the parameters whose calls name two kinds or more, each with its kind by call
    const ks = [], byParam = []
    func.sig.params.forEach((p, k) => {
      if (func.defaults?.[p.name] != null) return
      const at = sites.map(cs => kindAt(cs, k))
      if (new Set(at.filter(Boolean)).size > 1) { ks.push(k); byParam.push(at) }
    })
    if (!ks.length) continue
    const groups = new Map()
    sites.forEach((cs, s) => { const kinds = byParam.map(at => at[s]); if (kinds.every(Boolean)) listed(groups, kinds.join('$'), cs) })
    if (groups.size > MAX_ARRAY_KINDS) continue
    const whole = sites.every((cs, s) => byParam.every(at => at[s]))
    let first = whole
    for (const [key, group] of groups) {
      let target = func
      if (first) first = false   // (every call names a kind: the function keeps its first callers')
      else {
        const name = `${func.name}$${key}`, made = !ctx.funcs.map.has(name)
        target = materializeVariant({ origin: func, key: name, name, kind: 'array-kind', paramReps, eligibleSites: group, fallback: func })
        if (made) {
          // the copy calls what its function calls, from its own body
          const twin = twinNodes(func.body, target.body), at = n => twin.get(n) ?? n
          for (const cs of callsOf.get(func) ?? []) {
            if (!twin.has(cs.node)) continue
            const site = { callee: cs.callee, argList: cs.argList.map(at), callerFunc: target, node: at(cs.node) }
            if (cs.synthetic) site.synthetic = true
            callSites.push(site); census(site)
          }
        }
        // (the calls moved are the copy's now)
        sitesOf.set(func.name, sitesOf.get(func.name).filter(cs => !group.includes(cs)))
        for (const cs of group) listed(sitesOf, name, cs)
      }
      if (whole || target !== func) held.set(target, new Map(ks.map((k, i) => [func.sig.params[k].name, key.split('$')[i]])))
      // what it calls is handed its kinds: looked at again
      for (const cs of callsOf.get(target) ?? []) { const callee = ctx.funcs.map.get(cs.callee); if (callee) todo.push(callee) }
    }
    split = true
  }
  return split
}

/** Exported parameters used only as numeric array-likes (paramNumericArrayLike)
 *  take the typed pointer ABI (typeSlot, `jz:i64exp` `t`, the in-place slots in
 *  `k`), and the body reads typed storage. A round types an export's slots in
 *  the origin and in each kind variant (above) by its own kinds, so every
 *  round's summary sees them all. Seeded before the signature fixpoint so
 *  callees fed from the parameter inherit the kind. */
export function applyExportTypedArrayAbi(paramReps, callSites, addressTaken, open = false, variants = true) {
  const touched = []
  const calledInside = new Set()
  for (const cs of callSites) calledInside.add(cs.callee)
  // What the program computes with (paramArrayLike's `strict`) is asked once, of the program as the first
  // call here meets it, ahead of the inliners: the plan's own loop copies ask a value's kind too, and what
  // the host may hand an export must not turn on which of them a level makes. So is whether the body may
  // store into an array it is handed (`written`, what the host copies back: boundary-wrap.js), which a loop's
  // copies made the judgement say of an array nothing writes, at the levels that copy loops. And what
  // holds the stores into an array the body only writes (`growth`, paramArrayLike's `bounds`; null where
  // nothing does): the plan's loop copies count under names of their own.
  // A typed slot's storage has the argument's length for good, as a typed array has: a store past it is
  // dropped, where a plain array grows. So the bounds are written for the host (`g` of jz:i64exp), which
  // hands the typed body storage of the bound's length for a plain array shorter than it and puts back
  // the cells the body stored (interop.js kindDispatch): the array grows by those, with no body more.
  // A store nothing holds, or into an array the body reads too, stays a typed array's: dropped past the end.
  for (const func of ctx.funcs.list) {
    if (!isExported(func) || !func.body || func.raw) continue
    const view = ctx.summary.at(func.sig), frame = frameNode(func), names = func.sig.params.map(q => q.name)
    for (const p of func.sig.params) {
      p.computes ??= view.computesElements(p.name); p.written ??= paramArrayWritten(frame, p.name)
      if (p.growth === undefined) p.growth = paramArrayLike(frame, p.name, new Set(), names, func.sig)?.bounds ?? null
    }
  }
  // A copy: minting appends the variants, typed here with their origin.
  for (const func of ctx.funcs.list.slice()) {
    if (!isExported(func) || func.raw || !func.body || func.boundaryOrigin) continue
    // The contract holds at the boundary only: an internal caller or a value
    // use could hand the function any array, so such exports keep the dynamic path.
    if (calledInside.has(func.name) || addressTaken.has(func.name)) continue
    const restIdx = func.rest ? func.sig.params.length - 1 : -1
    const slots = []
    func.sig.params.forEach((p, k) => {
      if (k === restIdx || p.type !== 'f64' || p.ptrKind != null || p.jsstring || func.defaults?.[p.name] != null) return
      if (p.boundaryTyped) {
        // (a slot typed ahead of the inliners: the facts are collected anew after the sweeps, and the
        // parameter's kind is written into those too, with the variants minted then)
        if (ensureParamRep(paramReps, func.name, k).val !== VAL.TYPED) slots.push({ k, writes: p.boundaryTyped.endsWith('+'), inPlace: !!p.boundaryInPlace, open: false, strict: !!p.boundaryStrict })
        return
      }
      const use = paramArrayLike(frameNode(func), p.name, new Set(), func.sig.params.map(q => q.name), func.sig)
      // An element the body stores and reads back observes the element kind. A parameter
      // whose elements are not numbers by the body's own uses is an open slot: typed in the
      // variants a typed array of the kind takes (OPEN_VARIANTS) and left as it comes
      // elsewhere. Asked for (`open`) once, when the rounds have typed all they can: an
      // output's stores are numbers once its input is typed. A variant is a body more: where a loop's
      // copy for a kind is off (`splitLoopKinds`, the size tier and the level off), so is a
      // function's. A parameter whose element the body reads as text (`use.text`: one compared
      // with a string, asked its code) is a string to every caller that means it. And one the body
      // only hands on (`return x`), nothing in it looked at or stored, gains nothing by its kind.
      if (use && (use.numeric || open && ctx.transform.optimize?.splitLoopKinds !== false && !use.text && (use.seen || use.writes)))
        slots.push({ k, writes: use.writes, inPlace: use.writes && use.reads, open: !use.numeric, strict: use.strict, grows: use.numeric && p.growth || null })
    })
    if (!slots.length) continue
    if (variants) mintKindVariants(func, slots, paramReps, callSites)
    for (const target of [func, ...(func.boundaryVariants ?? []).map(v => v.func)]) {
      const kinds = target.boundaryKinds ?? ORIGIN_KINDS
      for (const { k, writes, inPlace, open, strict, grows } of slots) {
        // the origin and the variants of its own kinds take an open slot's argument as it comes
        if (open && !kinds.open) continue
        typeSlot(target, k, inPlace ? kinds.inPlace : kinds.other, writes, inPlace, paramReps, strict, grows)
      }
      touched.push(target.body)
    }
    // The typed readers live in the typedarray module, which only a source
    // constructor would otherwise pull in.
    ctx.module.include?.('typedarray')
  }
  // A settled signature fact: the bodies read their parameters' kinds (analyze.js seam).
  if (touched.length) invalidateBodies(touched)
  return touched.length > 0
}
