/**
 * The numbers a function's locals hold, flow by flow: an abstract interpreter
 * whose environment holds the table's values (summary/num-range.js `{lo, hi,
 * int, nz, nan}`), every operator its transfer rule, loops by a widening join
 * and narrowing. It proves index, call-argument and store hulls and each
 * binding's numbers over its lifetime. Emission reads memoized per-body index
 * proofs through intervalProvenIdx/intervalIdxRanges; parameter analysis
 * supplies entry ranges and collects argument/store hulls.
 *
 * Its call hulls may authorize integer parameter storage, so negative-zero literals and
 * sign-changing transfers that can produce negative zero also become unknown; a magnitude bound
 * alone cannot preserve that value.
 *
 * No source-size threshold or special compiler-input policy controls these proofs. This proves
 * parameter width, not a bound on recursive result accumulation. This can remove a ToInt32
 * magnitude guard but never authorizes i32 storage.
 *
 * @module type/interval-proof
 */
import {
  I32_MIN, I32_MAX, isI32, isReassigned, MUTATE_OPS, FLIPPED, NEGATED, ASSIGN_OPS as WRITE_OPS,
  stmtList, walkAst, some, someDeep, REFS_THROUGH_ARROWS, REFS_IN_EXPR, refsName, callArgs, alwaysLeaves, collectAssignedNames, effectiveWriteValue, nodeEqual,
} from '../ast.js'
import { ctx, getFactStore } from '../ctx.js'
import { intLiteralValue, typedCtorRawOf, typedLengthCap, intExprRange, numsAt, staticObjectProps } from '../static.js'
import { typedElemAux, intElemSpan } from '../../layout.js'
import { nrBinary, nrUnary, nrMath, nrInts, nrPoint, nrValue, nrJoin, nrMeet as meet, nrEqual, nrSpan, nrWord, NR_WHOLE, NUMBER as ANY_NUMBER } from '../summary/num-range.js'
import { idxKey, collectRedeclared, collectDecls, maxAdvanceBudget, mostRounds, stepsWord, scanBoundedLoops } from './canonical-bounds.js'
import { K, NUMBER, core, hasTag } from '../summary/kind.js'
import { VAL, lookupValType, repOfGlobal } from '../reps.js'
import { propValType } from '../kind-traits.js'
import { runsImplicitly, ranImplicitly, runsCode, holdsImplicitCode } from '../evaluation-effects.js'
import { enterActiveFunction, restoreActiveFunction } from '../compile/active-function.js'
import { typedStorageNameCtor } from '../typed-context.js'

// === Static interval proof (typedIdxProven class 5) ===
// The conv2d/blur shape class: every dimension folds to a literal, every index is a
// chain of decls over ivs (`const irow = inCh+(oy+ky)*W+ox`), and the clamp idiom
// (`if(xi<0)xi=0; else if(xi>=w)xi=w-1`) bounds the tap. No runtime guard can help
// there (nest-level recognizers must see the BARE nest), and none is needed — the
// whole computation is static. Accesses whose idx interval fits a STATIC receiver
// length are recorded proven; everything else stays checked/versioned.

// The smallest 2^k − 1 covering a non-negative m: the top of m's bit field (integer
// arithmetic: a transcendental may differ in its last bit between the native and
// the self-hosted compiler, and a proof must not).
const fieldAbove = (m) => m <= 0 ? 0 : 2 ** (32 - Math.clz32(m)) - 1
const empty = (v) => v.lo > v.hi
// The edges where a value meets a pair: an index's span (a non-negative integer
// one word holds, never NaN; -0 reads element 0), and a hull that may authorize a
// signed word's storage (summary/num-range.js `nrWord`).
const indexSpan = (v) => v && !empty(v) && v.int && !v.nan && v.lo >= 0 && v.hi <= I32_MAX ? [v.lo, v.hi] : null
const wordSpan = (v) => nrWord(v) ? [v.lo, v.hi] : null
// The facts `a` states hold of every value `b` may be.
const within = (b, a) => !!b && (empty(b) && !b.nan || (empty(b) || b.lo >= a.lo && b.hi <= a.hi) &&
  (!a.int || b.int) && (!a.whole || b.whole) && (!a.nz || b.nz) && (a.nan || !b.nan))
// The widening join: an end the back edge moves past the entry's goes to the
// word's end while the back edge is inside the word, else it opens (the verify
// pass proves the word's end or widens on).
// A constant K the loop's test tests a name's truth against gives the name
// thresholds K - 1, K, K + 1: the nearest one the back edge has not passed
// comes first, the verify pass deciding.
const widen = (a, b, K = null) => nrValue(
  b.lo < a.lo ? (K != null && b.lo >= K - 1 ? Math.min(b.lo, K + 1, Math.max(K - 1, Math.floor(b.lo))) : b.lo >= 0 ? 0 : b.lo >= I32_MIN ? I32_MIN : -Infinity) : Math.min(a.lo, b.lo),
  b.hi > a.hi ? (K != null && b.hi <= K + 1 ? Math.max(b.hi, K - 1, Math.min(K + 1, Math.ceil(b.hi))) : b.hi <= 0 ? 0 : b.hi <= I32_MAX ? I32_MAX : Infinity) : Math.max(a.hi, b.hi),
  a.int && b.int, a.nz && b.nz, a.nan || b.nan, a.whole && b.whole)
const opened = (v) => v.lo === -Infinity || v.lo === I32_MIN || v.hi === Infinity || v.hi === I32_MAX
// A theorem that caps a name from above alone: no fact of its values but the cap.
const capOnly = (hi) => nrValue(-Infinity, hi, false, false, true)
const WORD_VALUE = nrInts(I32_MIN, I32_MAX), UWORD_VALUE = nrInts(0, 2 ** 32 - 1)
export const EITHER_WORD_VALUE = nrInts(I32_MIN, 2 ** 32 - 1)
export const WHOLE_VALUE = NR_WHOLE
// A carrier's word holds a number only where the summary holds the value to
// numbers: a test's word is a Boolean, which no arithmetic reads as its 0 or 1
// before converting it (`t[a < b]` reads the key "true").
const numeric = (e) => core(ctx.summary?.at(ctx.func.current)?.kindOfExpr(e) ?? K.NONE) === NUMBER
// What a call's carrier holds: a user function's word result (signed, or the
// unsigned word it is flagged to carry), a lane, and a code unit read in
// bounds (`inBounds`: the proof is of a string receiver's own method).
const I32_LANES = new Set(['i32x4.lane', 'v128.anyTrue', 'v128.allTrue'])
const callNumbers = (e, inBounds) => {
  const c = e[1]
  if (Array.isArray(c)) return c[0] === '.' && c[2] === 'charCodeAt' && inBounds(c) ? nrInts(0, 65535) : null
  if (typeof c !== 'string' || !numeric(e)) return null
  if (I32_LANES.has(c)) return WORD_VALUE
  const sig = ctx.funcs.map?.get(c)?.sig
  return sig?.results?.length === 1 && sig.results[0] === 'i32' && sig.ptrKind == null ? sig.unsignedResult ? UWORD_VALUE : WORD_VALUE : null
}
// What a member read's carrier holds: a sized property of a receiver its
// representation knows (`.length` of a string, `.size`, `.byteLength`: a
// count, read as the word `__len` gives), a field every store of which is a
// word, a word of either sign, or integral wherever finite, where the summary
// holds it to numbers (a Boolean field's word is none): the slot census's
// (`slot`, while it decides).
const memberNumbers = (e, slot) => {
  if (propValType(e[2], lookupValType(e[1]), e[2] === 'length' ? typedStorageNameCtor(ctx, e[1]) : null) === VAL.NUMBER) return WORD_VALUE
  const v = slot ? slot(e) : ctx.schema?.slotI32CertainAt?.(e[1], e[2]) ? WORD_VALUE : ctx.schema?.slotEitherWordAt?.(e[1], e[2]) ? EITHER_WORD_VALUE
    : ctx.schema?.slotIntCertainAt?.(e[1], e[2]) === true ? WHOLE_VALUE : null
  return v && numeric(e) ? v : null
}
// The one integer a value is, or null; whether a pair is inside one word.
const point = (v) => v && v.int && !v.nan && v.lo === v.hi ? v.lo : null
const inWord = (h) => h != null && h[0] >= I32_MIN && h[1] <= I32_MAX
// Initializer roots whose true result can carry range facts through a named const.
const RANGE_GUARD_OPS = new Set(['&&', '<', '<=', '>', '>=', '===', '!=='])

// A quotient under a test of its remainder (`if (srcIdx % up === 0) { const xi =
// srcIdx / up }`) is exact: an integer of operands integral wherever finite.
// Each operand reads no call, no member and no element, and neither the test
// nor the arm writes or redeclares a name it reads, so the quotient divides
// what the test divided; the walk reads one only of names no call can write.
const exactDivs = new WeakSet()
export const isExactDivision = (n) => exactDivs.has(n)
/** Mark every quotient of a body under a test of its remainder (plan/integral-loops.js reads them ahead of the walk). */
export const markExactDivisions = (body) => walkAst(body, { enter: n => { if (n[0] === 'if' && n.length >= 3) noteExactDivs(n[1], n[2]) } })
const plainOperand = (e) => !some(e, n => n[0] === '()' || n[0] === 'new' || n[0] === '.' || n[0] === '[]' || MUTATE_OPS.has(n[0]), REFS_THROUGH_ARROWS)
const writesAny = (node, names) => some(node, n => {
  const decl = n[0] === 'let' || n[0] === 'const'
  if (!decl && !MUTATE_OPS.has(n[0])) return false
  const targets = decl ? n.slice(1).map(d => Array.isArray(d) && d[0] === '=' ? d[1] : d) : [n[1]]
  return targets.some(t => someDeep(t, x => typeof x === 'string' && names.has(x)))
}, REFS_THROUGH_ARROWS)
function noteExactDivs(test, arm) {
  const conjuncts = []
  const split = (t) => { if (Array.isArray(t) && t[0] === '&&' && t.length === 3) { split(t[1]); split(t[2]) } else conjuncts.push(t) }
  split(test)
  for (const t of conjuncts) {
    if (!Array.isArray(t) || (t[0] !== '===' && t[0] !== '==') || t.length !== 3) continue
    const rem = Array.isArray(t[1]) && t[1][0] === '%' ? t[1] : Array.isArray(t[2]) && t[2][0] === '%' ? t[2] : null
    const zero = rem === t[1] ? t[2] : t[1]
    if (!rem || rem.length !== 3 || !(Array.isArray(zero) && zero[0] == null && zero[1] === 0)) continue
    if (!plainOperand(rem[1]) || !plainOperand(rem[2])) continue
    const names = new Set()
    someDeep(rem, x => { if (typeof x === 'string') names.add(x); return false })
    if (writesAny(test, names) || writesAny(arm, names)) continue
    walkAst(arm, { enter: n => { if (n[0] === '=>') return false; if (n[0] === '/' && n.length === 3 && nodeEqual(n[1], rem[1]) && nodeEqual(n[2], rem[2])) exactDivs.add(n) } })
  }
}

/** Walk one function body; lens(name) returns a static element count or null.
 *  What the walk collects, each a map the caller passes:
 *  - `calls`: the values of each call's arguments, and `stores`: the scalar
 *    hulls of stored values (integer pairs, a word's, `wordSpan`), under the
 *    `entry` ranges of the parameters. Those maps preseed requested AST nodes
 *    with undefined; null means unknown. Repeated structural keys join
 *    conservatively.
 *  - `values`: the value of each requested node, as values: an expression's,
 *    or the number a member write stores (`o.k += 1` stores `o.k + 1`).
 *  - `out`: a key string proven at every occurrence and each access NODE proven
 *    at its own position; `ranges`, the hull of each key no length discharged.
 *  - `bindings`: the numbers of each named local over its lifetime, as values;
 *    a read before a known definition and any unknown write poison the result
 *    (null).
 *  - `misses`: each unproven access of known length as [lo, hi, L], its hull
 *    over the walk (null bounds where unknown), for a guard to test.
 *  - `written`: what each write of a name stores, by node (a declarator, an
 *    assignment, a step), as values.
 *  - `places`: `held`, by node, the numbers each name is read as inside a
 *    statement, a test or an arm, where they are tighter than in what stands
 *    round it: what the emitter knows of a name there (static.js `standing`);
 *    `chosen`, what each choice answers, every arm under its own test.
 *  `present(node)` answers for element reads another prover holds in bounds;
 *  `assume(name)` gives the value of a name wherever the walk knows no more of
 *  it, a closure's writes or a call's notwithstanding: a hypothesis over every
 *  write of a binding other flows write too, which the caller verifies. `own`
 *  names the flow's own bindings besides its declarations (a closure's
 *  parameters); `slot(member)` answers a field read while the slot census
 *  decides. The emitter's branch refinements are no fact of the whole body:
 *  the walk reads none. */
export function scanIntervalIdx(body, lens, facts = {}) {
  const refinements = ctx.func.refinements
  ctx.func.refinements = null
  try { scanBody(body, lens, facts) } finally { ctx.func.refinements = refinements }
}
function scanBody(body, lens, { out = null, ranges = null, calls = null, entry = null, stores = null, misses = null, bindings = null, written = null, places = null, assume = null, present = null, own = null, values = null, slot = null }) {
  // Branches retain their completed map and resume the saved entry map.
  // Values are immutable, so unchanged ones can be shared at joins.
  // Missing map entries are unknown. Keep lexical/write ownership separately:
  // discarding an unknown interval must not reveal a same-named module constant.
  let env = new Map()   // name → the numbers it holds (num-range.js)
  // Each loop's fixpoint walks its body several times, and every walk reruns
  // the fixpoints of the loops inside it: a nest costs about 5^depth walks of
  // its innermost body. Past a budget of 512 visits per node of the body
  // (watr's compile peaks at 65, a five-deep nest of counted loops at 254), a
  // loop a discovery pass reaches takes the plain fixpoint: discovery, the
  // widening join and its verify, with a name that escapes it unknown. The
  // tightening trials only narrow a sound invariant, so leaving them out
  // loses no soundness, and a final pass keeps them: a nest then costs about
  // 3^depth.
  let steps = 0, budget = 50000
  walkAst(body, { enter: n => { budget += 512; if (n[0] === 'if' && n.length >= 3) noteExactDivs(n[1], n[2]) } })
  // The names each tree the walk asks about declares, collected once: a loop's
  // fixpoint asks its body about every name it steps, at every pass.
  let declaredBy = null
  const redeclares = (node, name) => {
    let names = declaredBy?.get(node)
    if (!names) (declaredBy ??= new Map()).set(node, names = collectRedeclared(node, new Set()))
    return names.has(name)
  }
  const declared = new Set()
  // (a closure's own parameter is none of the function's it shadows)
  const ownNames = own ? new Set(own) : null
  if (entry) for (const [name, value] of entry) {
    declared.add(name)
    if (value && !ownNames?.has(name)) env.set(name, nrInts(value[0], value[1]))
  }
  // Structural keys survive lowering clones, but each occurrence must prove
  // its own bounds. One unchecked twin permanently rejects the shared proof.
  // The access node itself carries its own occurrence's proof: a clone made
  // after this walk is a different node and keeps to the key's verdict, so a
  // provable read keeps its proof beside an unprovable twin.
  const rejected = out ? new Set() : null, rejectedNodes = out ? new Set() : null
  let guardProofContext = 0
  const underGuardProof = (guarded, fn) => {
    if (!guarded) return fn()
    guardProofContext++
    try { return fn() } finally { guardProofContext-- }
  }
  // While-body fixpoint passes walk EXPLORATORILY — env may be transiently too
  // narrow, so proof/hull recording is suppressed until the stable final pass.
  let recording = true
  // The step values of the writes an open loop bounds by its trips, joined over its passes.
  const stepLog = new Map(), stepSide = new Map()   // write → value; `x ± v` → [write, the side v is]
  const logStep = (write, v) => { if (!stepLog.has(write)) return; const p = stepLog.get(write); stepLog.set(write, p === undefined ? v ?? null : p && v ? nrJoin(p, v) : null) }
  const recordWrite = (n, value) => {
    if (!recording || !written) return
    const prev = written.get(n)
    written.set(n, prev === undefined ? value ?? null : prev && value ? nrJoin(prev, value) : null)
  }
  const joinValue = (prev, v) => prev === undefined ? v ?? null : prev && v ? nrJoin(prev, v) : null
  const recordValue = (n, v) => {
    if (!recording) return
    const prev = values.get(n)
    values.set(n, Array.isArray(v) ? v.map((x, k) => joinValue(prev === undefined ? undefined : prev?.[k] ?? null, x)) : joinValue(prev, v))
  }
  const recordBinding = (name, value) => {
    if (!recording || !bindings?.has(name)) return
    const prev = bindings.get(name)
    bindings.set(name, prev === undefined ? value ?? null : prev && value ? nrJoin(prev, value) : null)
  }
  // The place the walk stands in, a statement, a test or an arm, with what each name holds in
  // it, joined over its reads there; `inner`, the places in it that hold any.
  let place = null
  const hold = (name, v) => { if (place && recording) place.names.set(name, joinValue(place.names.get(name), v)) }
  // (a place keeps what the one round it does not say already)
  const closePlace = ({ names, inner }) => {
    for (const [n, held] of inner) {
      for (const [name, v] of held) if (!v || empty(v) || nrEqual(v, names.get(name))) held.delete(name)
      const prev = places.held.get(n)
      if (prev) for (const [name, v] of prev) { const w = held.get(name); if (w) prev.set(name, nrJoin(v, w)); else prev.delete(name) }
      else if (held.size) places.held.set(n, held)
    }
  }
  const at = (n, walkIt) => {
    if (!places || !recording || !Array.isArray(n)) return walkIt(n)
    const up = place, here = place = { names: new Map(), inner: [] }
    const v = walkIt(n)
    place = up
    closePlace(here)
    if (here.names.size) {
      for (const [name, held] of here.names) up.names.set(name, joinValue(up.names.get(name), held))
      up.inner.push([n, here.names])
    }
    return v
  }
  // Positive companion induction variables (`for (i += 3) { out[op] = …; op += 4 }`).
  // Unlike env's loop invariant, this hull is valid only BEFORE the companion's
  // direct increment in each iteration. Keeping that window explicit proves
  // codec/output cursors without pretending the post-increment value is in-bounds.
  const coupledEnv = new Map() // name → { h: value, incNode }
  // names written inside ANY closure in this body: a later call can change them at
  // any point — they never hold a trusted interval
  const closureWrites = new Set()
  const closureReads = new Set()   // of the names whose numbers are asked, those a closure in this body reads
  // the names the body declares: none of them is the module binding it may shadow
  const owned = new Set(own)
  if (own) for (const name of own) declared.add(name)
  const needed = !out && !written && !places && (calls || stores || bindings || values) ? new Set() : null
  const collectClosureWrites = (n, inClosure) => {
    if (typeof n === 'string') { const asked = bindings?.has(n) ?? false; if (asked && inClosure) closureReads.add(n); return asked }
    if (!Array.isArray(n)) return false
    const into = inClosure || n[0] === '=>'
    if (n[0] === 'let' || n[0] === 'const') for (let k = 1; k < n.length; k++) {
      const d = n[k]
      if (typeof d === 'string') { declared.add(d); owned.add(d) }
      else if (Array.isArray(d) && d[0] === '=') { collectNames(d[1], declared); collectNames(d[1], owned) }
    }
    if (MUTATE_OPS.has(n[0])) {
      if (typeof n[1] === 'string') declared.add(n[1])
      else if (Array.isArray(n[1]) && n[1][0] !== '[]' && n[1][0] !== '.') collectNames(n[1], declared)
    }
    if (into && MUTATE_OPS.has(n[0])) {
      if (typeof n[1] === 'string') closureWrites.add(n[1])
      // member writes (`o[i]=…`, `o.p=…`) rebind no name; only PATTERN targets do
      else if (Array.isArray(n[1]) && n[1][0] !== '[]' && n[1][0] !== '.')
        collectNames(n[1], closureWrites)
    }
    let used = calls?.has(n) || stores?.has(n) || values?.has(n)
    for (let k = 1; k < n.length; k++) if (collectClosureWrites(n[k], into)) used = true
    if (used && needed) needed.add(n)
    return used
  }
  const collectNames = (n, set) => someDeep(n, x => { if (typeof x === 'string') set.add(x); return false })
  collectClosureWrites(body, false)
  for (const name of ctx.func?.writtenElsewhere ?? []) closureWrites.add(name)
  // A name other code writes while this body runs, whatever a call, an accessor or a conversion reaches: a binding of
  // the module's, and in a closure's body one it shares with the functions round it, whose cell any of their closures
  // may write. The frame under emission names those (`boxed`); a closure walked alone (`own`) takes every name it does
  // not bind itself for one.
  const elsewhere = (name) => !!ctx.scope?.globalTypes?.has?.(name) || !owned.has(name) &&
    (own ? !ctx.scope?.globals?.has?.(name) : !!ctx.func?.boxed?.has?.(name))
  // Whether a loop writes a name it does not declare itself.
  const outerWrites = new Map()
  const writesOuter = (loop) => {
    let w = outerWrites.get(loop)
    if (w !== undefined) return w
    const own = new Set(), targets = []
    walkAst(loop, { enter: m => {
      if (m[0] === '=>') return false
      if (m[0] === 'let' || m[0] === 'const') for (let k = 1; k < m.length; k++) {
        const d = m[k]
        if (typeof d === 'string') own.add(d)
        else if (Array.isArray(d) && d[0] === '=') collectNames(d[1], own)
      }
      if (MUTATE_OPS.has(m[0]) && typeof m[1] === 'string') targets.push(m[1])
    } })
    w = targets.some(t => !own.has(t))
    outerWrites.set(loop, w)
    return w
  }
  const activeFacts = new Map()   // name → a theorem's value: a loop's cursor budget, a rewrite pass's stamp (peel)
  // What a name holds where the walk knows no more: the caller's hypothesis, or
  // what its carrier holds, as exprType reads it: a word parameter's or a word
  // module binding's word (a call can write the binding, never past its word),
  // and what the binding holds over every flow that writes it: a parameter
  // every call and every write gives an integral Number (compile/narrow/
  // int-params.js), a module binding every write of which is one (plan/scope.js).
  const params = ctx.func.current?.params, view = ctx.summary?.at(ctx.func.current)
  const numbered = (name) => view?.bindingKindOf(name) === NUMBER ? ANY_NUMBER : null
  const carries = new Map()
  const carried = (name) => { let v = carries.get(name); if (v === undefined) carries.set(name, v = carriedBy(name)); return v }
  const carriedBy = (name) => {
    if (closureWrites.has(name)) return null
    const p = params?.find(q => q.name === name)
    if (p && !owned.has(name)) return p.ptrKind != null || !numeric(name) ? null : p.type === 'i32' ? WORD_VALUE : p.intLevel ? WHOLE_VALUE : numbered(name)
    // (a pointer a word carries is no number)
    if (owned.has(name)) return ctx.func.locals?.get(name) === 'i32' && ctx.func.localReps?.get(name)?.ptrKind == null && numeric(name) ? WORD_VALUE : numbered(name)
    if (ctx.scope?.globalValTypes?.get(name) !== VAL.NUMBER) return null
    const held = ctx.scope.globalTypes?.get?.(name) === 'i32' ? WORD_VALUE : repOfGlobal(name)?.intCertain === true ? WHOLE_VALUE : null
    // (a module binding's hull is a fact of it wherever it is read: every write keeps it, summary keepHull;
    // so are the ends its writes prove over every flow, plan/scope.js inferModuleIntGlobals)
    const hull = view?.hullOf?.(name) ?? repOfGlobal(name)?.range
    return hull ? nrInts(hull[0], hull[1]) : held
  }
  const valueOf = (name) => env.get(name) ?? assume?.(name) ?? carried(name)
  // A parameter's entry: the range its callers prove, else what it carries.
  if (entry) for (const [name, range] of entry) if (!range) { const c = carried(name); if (c) env.set(name, c) }
  // (one a closure reads may be read before the body writes it: what it enters with is of its lifetime)
  if (entry) for (const name of closureReads) if (entry.has(name)) recordBinding(name, env.get(name))
  // The code unit reads this body's loops hold in bounds, as the walk finds
  // them: inBoundsCharCodeAt's per-body memo is emission's, and an analysis
  // ahead of a caller-proven length bound must not fill it.
  let codeUnits = null
  const inBoundsCode = (c) => {
    if (!codeUnits) { codeUnits = new Set(); scanBoundedLoops(body, codeUnits) }
    return codeUnits.has(c)
  }
  // Preserve range facts through an immutable named guard:
  // `const inside = x >= 0 && x < W; if (inside) out[x] = 1`.
  // A definition is usable only while every referenced binding is unchanged;
  // writes and potentially-mutating calls retire it before a later branch.
  const boolDefs = new Map()
  const invalidateBool = (name) => { for (const [k, e] of boolDefs) if (e.free.has(name)) boolDefs.delete(k) }
  // Do not replay an effectful initializer as a theorem: a call/update can
  // change a compared name after an earlier conjunct observed it. Typed reads
  // and fixed typed lengths are effect-free even when receivers alias.
  const stableRangeExpr = (def) => !some(def, n => {
    const op = n[0]
    if ((op === '()' && n.length !== 2) || op === 'new' || MUTATE_OPS.has(op) || implicit && runsImplicitly(view, n)) return true
    if (op === '[]') return typeof n[1] !== 'string' || !ctx.func.typedElem?.has(n[1])
    if (op === '.')
      return n[2] !== 'length' || typeof n[1] !== 'string' || !ctx.func.typedElem?.has(n[1])
    return false
  }, REFS_THROUGH_ARROWS)
  // (one a closure of this body writes holds no interval at all)
  const shared = (name) => !closureWrites.has(name) && (elsewhere(name) || !!ctx.func?.typedElem?.has?.(name))
  const setEnv = (name, v) => {
    invalidateBool(name)
    const f = activeFacts.get(name)
    if (closureWrites.has(name)) v = null
    // (a theorem holds every value the name takes: `++k` past it is capped)
    else if (f) v = v ? meet(v, f) : f
    if (v) env.set(name, v)
    else env.delete(name)
    recordBinding(name, v)
  }
  // What each name is assigned while an open loop fixpoint walks its loop,
  // innermost last: a value written by `=` hulls in, a step (`++`, `+=`)
  // marks the name as riding on itself (loopFixpoint's assigned hulls).
  const assigned = []
  // (and the constants each name is tested equal to there: loopFixpoint's tested points)
  const notePoint = (name, K) => {
    for (const a of assigned) { let s = a.points.get(name); if (!s) a.points.set(name, s = new Set()); s.add(K) }
  }
  const noteAssigned = (name, plain, way = 0) => {
    const v = env.get(name) ?? null
    for (const a of assigned) {
      // (a step, and the way it went: up, down, or either where its amount's sign is not known)
      if (!plain) { a.steps.add(name); if (way >= 0) a.rises.add(name); if (way <= 0) a.falls.add(name); continue }
      // (and the constants it was assigned, least and most: a reset's)
      if (v && v.int && v.lo === v.hi) { const r = a.resets.get(name); a.resets.set(name, r ? [Math.min(r[0], v.lo), Math.max(r[1], v.lo)] : [v.lo, v.lo]) }
      const p = a.values.get(name)
      a.values.set(name, p === undefined ? v : p && v ? nrJoin(p, v) : null)
    }
  }
  const constInt = (e) => {
    const n = intLiteralValue(e)
    if (n != null) return Object.is(n, -0) ? null : n
    if (typeof e === 'string' && !declared.has(e) && !env.has(e) && !closureWrites.has(e)) {
      const ci = ctx.scope?.constInts?.get?.(e)
      if (ci != null && isI32(ci)) return ci
    }
    return null
  }
  // A number the source writes, or a module constant no local shadows.
  const constNum = (e) => {
    const n = constInt(e)
    if (n != null) return nrPoint(n)
    if (Array.isArray(e) && e[0] == null && typeof e[1] === 'number') return nrPoint(e[1])
    if (typeof e === 'string' && !declared.has(e) && !env.has(e) && !closureWrites.has(e)) {
      const c = ctx.scope?.constNums?.get?.(e)
      if (typeof c === 'number') return nrPoint(c)
    }
    return null
  }
  const ARITH = new Set(['+', '-', '*', '/', '<<', '>>', '>>>', '&', '%', '|', '^'])
  // A bitwise operator makes a word of any Numbers, and a BigInt of BigInts (13.15.3): no number the table holds.
  const WORDED = new Set(['<<', '>>', '&', '|', '^', '~'])
  const mayBeBigint = (e) => hasTag(view?.kindOfExpr(e) ?? K.NONE, K.BIGINT)
  const ofBigints = (op, x, y) => ctx.plans.bigint && WORDED.has(op) && mayBeBigint(x) && (op === '~' || mayBeBigint(y))
  // Past a node that ran code where no call stands, a shared name holds what a callee may have left.
  const implicit = holdsImplicitCode()
  const ev = (e) => {
    const v = evaluate(e)
    if (implicit && Array.isArray(e) && ranImplicitly(view, e)) killShared()
    return v
  }
  const readOf = (name) => {
    const v = closureWrites.has(name) ? assume?.(name) ?? null : coupledEnv.get(name)?.h ?? valueOf(name)
    hold(name, v)
    return v
  }
  const evaluate = (e) => {
    if (typeof e === 'string') recordBinding(e, closureWrites.has(e) ? null : env.get(e))
    const c = constNum(e)
    if (c) return c
    if (typeof e === 'string') return readOf(e)
    if (!Array.isArray(e)) return null
    const [op, x, y] = e
    // An element read answers one of its elements' numbers, or misses. A typed array keeps nothing
    // under a number that is no index of it (ECMA-262, TypedArrayGetElement): a miss there is
    // undefined, which every number rule takes for NaN. An array may keep a property there.
    if (op === '[]' && e.length === 3 && typeof x === 'string') {
      const held = visit(e) || !!present?.(e)
      // (a read another prover holds in bounds: its element hull, a word's)
      const w = held ? null : numsAt(e)
      if (w) return w
      // (a receiver no frame fact types: the summary's constructor, a plan's walk ahead of emission)
      const ctor = typedCtorRawOf(x) ?? view?.typedCtorOf?.(x), r = ctx.func.localReps?.get(x)?.arrayElemRange
      const v = r ? nrInts(r[0], r[1]) : elementNumbers(ctor)
      if (held || !v) return v
      return ctor != null && view?.kindOfExpr(y) === NUMBER ? nrValue(v.lo, v.hi, v.int, v.nz, true, v.whole) : null
    }
    // `X.length` of a typed receiver with a known static length — the length-
    // identity atom: `const n = a.length` binds a singleton, `(a.length-1)>>1`
    // style index math evaluates exactly. Typed lengths are fixed for the
    // binding's lifetime (the tracker drops the entry on any rebinding).
    if (op === '.' && e.length === 3 && typeof x === 'string' && e[2] === 'length') {
      const L = lens(x)
      if (L != null) return nrPoint(L)
      // Any other array's, typed array's or string's length is a count of
      // its elements (a nullish receiver throws before it reads).
      const top = view?.lengthTop(e) ?? typedLengthCap(x)
      if (top != null) return nrInts(0, top)
    }
    // `Math`'s functions are pure: the table's rule over the arguments' numbers.
    if (op === '()' && e.length === 3 && typeof x === 'string' && x.startsWith('math.')) return nrMath(x.slice(5), callArgs(e).map(a => ev(a)))
    // Grouping and numeric conversion keep the numbers.
    // Load-CSE uses unary plus when its temporary needs a Number carrier.
    if (e.length === 2 && op === '()') return ev(x)
    if (e.length === 2 && (op === 'u+' || op === 'u-' || op === '-' || op === '~')) {
      const v = ev(x)
      return ofBigints(op, x) ? null : nrUnary(op === '-' ? 'u-' : op, v)
    }
    // prepare's member step (`++o.k` stores `+1 o.k`): the number one past, or before, it
    if (e.length === 2 && (op === '+1' || op === '-1')) return nrBinary(op[0], ev(x), nrPoint(1))
    // Save the old value before transferring a postfix update, exactly once.
    if (op === 'postfix' && Array.isArray(x) &&
        (x[0] === '++' || x[0] === '--') && typeof x[1] === 'string') {
      const before = ev(x[1])
      visit(x)
      const after = env.get(x[1])
      // A loop theorem can cap the updated cursor more tightly than its
      // incoming invariant. Exact integer transfer constrains the old value too.
      return before?.int && after?.int ? meet(before, nrBinary('-', after, nrPoint(x[0] === '++' ? 1 : -1))) : before
    }
    // Prefix updates yield the value after the mutation.
    if (e.length === 2 && (op === '++' || op === '--') && typeof x === 'string') {
      visit(e)
      return env.get(x) ?? null
    }
    // An assignment expression yields the value just written. Load-CSE puts
    // its first cached read here, including inside a dependent gather index.
    if (op === '=' && e.length === 3 && typeof x === 'string') {
      visit(e)
      return env.get(x) ?? null
    }
    if (op === '?:' && e.length === 4) {   // join of both arms, each under its refinement
      at(x, visit)
      const answer = (v) => { if (places && recording) places.chosen.set(e, joinValue(places.chosen.get(e), v)); return v }
      // An arm its test rules out from this state never runs, as an `if`'s: the other arm is the
      // value and the state. Asked on a settled pass alone, and both arms walked whatever the answer:
      // a loop's passes toward its hull take each arm's value and log its step and its reset
      // (`p = p > 0 ? p - 1 : M - 1` entered at 5 reaches the ring by the arm its first pass rules out).
      const thenDead = recording && impossible(x, false), elseDead = recording && !thenDead && impossible(x, true)
      const saved = new Map(env)
      // (every test that held holds in the then arm, as in an `if`: `i >= 0 && i < a.length ? a[i] : d`)
      const failed = refineAll(x, true)
      holdAll(refineAll(x, false))
      const a = at(e[2], ev)
      const afterThen = env
      env = saved
      holdAll(failed)
      const b = at(e[3], ev)
      if (thenDead) return answer(b)
      if (elseDead) { env = afterThen; return answer(a) }
      hullInto(afterThen)
      return answer(a && b ? nrJoin(a, b) : null)
    }
    // A short circuit is one of its operands, the right one where the left let
    // it run (its writes joined with the path that skipped it).
    if ((op === '&&' || op === '||' || op === '??') && e.length === 3) {
      const a = ev(x), save = new Map(env)
      if (op !== '??') holdAll(refineAll(x, op === '||'))
      const b = at(y, ev)
      hullInto(save)
      return a && b ? nrJoin(a, b) : null
    }
    if (op === '(') return ev(x)
    if (op === ',') { for (let k = 1; k < e.length - 1; k++) visit(e[k]); return ev(e[e.length - 1]) }
    // A call's and a member read's carrier (callNumbers, memberNumbers).
    if (op === '()' && e.length === 3) { visit(e); return callNumbers(e, inBoundsCode) }
    if (op === '.' && e.length === 3 && typeof x === 'string' && typeof e[2] === 'string') { visit(e); return memberNumbers(e, slot) }
    // any non-arithmetic node (assignment, indexing…) routes through visit so
    // its env effects and access proofs are processed, value unknown
    if (e.length !== 3 || !ARITH.has(op)) { visit(e); return null }
    // (a shift or a field reads each operand as its word, whatever it is: the table's rule)
    const A = ev(x), B = ev(y)
    const side = stepSide.get(e)
    if (side) logStep(side[0], side[1] === 2 ? B : A)
    // (an exact quotient of this flow's own names: a finite integer, the test having held)
    if (op === '/' && exactDivs.has(e) && A?.whole && B?.whole && ownOperand(x) && ownOperand(y)) {
      const q = nrBinary('/', A, B)
      return nrValue(q.lo, q.hi, true, q.nz, false)
    }
    return ofBigints(op, x, y) ? null : nrBinary(op, A, B)
  }
  // A quotient's operand only this flow writes: its own locals and parameters
  // (a closure walked alone holds its function's parameters as captures), no closure's.
  const ownOperand = (e) => !someDeep(e, x => typeof x === 'string' &&
    (closureWrites.has(x) || !!ctx.scope?.globals?.has?.(x) || !owned.has(x) && (own || !params?.some(p => p.name === x))))
  // condition refinement for if-arms: `name < K` / `name >= K` … over a known name.
  // The lhs also admits the AFFINE form `name ± c` (`inl_i + 3 <= N` — the strided
  // codec cursors): the comparison re-biases to `name OP K∓c`. The rhs admits any
  // ACCESS-FREE expression the evaluator folds to a singleton (`src.length | 0`).
  const pureExpr = (e) => !some(e,
    n => n[0] === '[]' || n[0] === '()' || n[0] === 'new' || n[0] === '?:' || n[0] === '=' || WRITE_OPS.has(n[0]),
    REFS_THROUGH_ARROWS)
  // What a test leaves of the name it compares: `[name, value]`, the value empty
  // where the test cannot come out so. Each conjunct refines alone; refineAll
  // meets them (`x >= 0` and `x < W`).
  const refineRaw = (c, negate) => {
    if (Array.isArray(c) && c[0] === '!' && c.length === 2) return refineRaw(c[1], !negate)
    const t = truthOf(c)
    if (t) {
      // A name's truth: no zero nor NaN where it held, a zero or NaN where it
      // failed; a postfix step tested the old value, exact in an integer, the
      // name one step on from it.
      const [name, K] = t, v = valueOf(name)
      if (!v || K && !v.int) return null
      if (negate) return [name, meet(v, nrValue(K, K, true, K !== 0, true))]
      return [name, v.int ? nrValue(v.lo === K ? K + 1 : v.lo, v.hi === K ? K - 1 : v.hi, true, v.nz, false) : nrValue(v.lo, v.hi, false, v.nz, false, v.whole)]
    }
    if (!Array.isArray(c) || c.length !== 3) return null
    let [op, l, r] = c
    // (a step of a name on the right of a constant, `0 < i--`: the comparison read the other way)
    if (FLIPPED.has(op) && steppedOf(r) && !steppedOf(l) && constNum(l)) { const t = l; l = r; r = t; op = FLIPPED.get(op) }
    // rhs: a literal or module constant, a body-known value (`xi >= ww`, or a
    // RANGE-valued name — `child < end` inside the extract loop, where end is
    // the enclosing downward iv: the sound bound is the range's op-side
    // endpoint, hi for </<=, lo for >/>=), or a folded access-free expression
    // (a name the walk holds no state of answers with what it holds wherever a walk knows no more: a module
    // binding's ends, a word parameter's word)
    let R = constNum(r) ?? (typeof r === 'string' ? valueOf(r) ?? null : null)
    if (!R && Array.isArray(r) && pureExpr(r)) R = ev(r)
    // (a NaN side fails every comparison: where one held, neither side was NaN)
    if (!R || empty(R)) return null
    // Bit-field discriminator: `(tag & MASK) === VALUE` narrows a bounded
    // integer source to the matching hull. Enumerating at most 65K values is a
    // compile-time-only, fail-closed operation and handles byte/word opcode
    // classes exactly (QOI's `(b0 & 0xc0) === 0` ⇒ b0 ∈ [0,63]).
    if (!negate && (op === '===' || op === '==') && R.lo === R.hi && R.int &&
        Array.isArray(l) && l[0] === '&' && l.length === 3) {
      const mask = intLiteralValue(l[1]) ?? intLiteralValue(l[2])
      const name = typeof l[1] === 'string' ? l[1] : typeof l[2] === 'string' ? l[2] : null
      const v = name != null ? env.get(name) : null, s = nrSpan(v)
      if (mask != null && mask >= 0 && s && s[1] - s[0] <= 65536) {
        let lo = null, hi = null
        for (let x = s[0]; x <= s[1]; x++) if ((x & mask) === R.lo) { if (lo == null) lo = x; hi = x }
        if (lo != null) return [name, meet(v, nrInts(lo, hi))]
      }
    }
    let bias = 0
    // A step of the name compared (`i-- > 0`, `--i >= 0`): the test read the name where a prefix step left it, and a
    // step back from there where the step is postfix, the name now one on. The state it refines is the one after.
    const stepped = steppedOf(l)
    if (stepped) { l = stepped[0]; bias = stepped[1] }
    else if (Array.isArray(l) && l.length === 3 && (l[0] === '+' || l[0] === '-')) {
      const cR = intLiteralValue(l[2]), cL = intLiteralValue(l[1])
      if (typeof l[1] === 'string' && cR != null) { bias = l[0] === '+' ? cR : -cR; l = l[1] }
      else if (l[0] === '+' && typeof l[2] === 'string' && cL != null) { bias = cL; l = l[2] }
    }
    // (a shared name read ahead of code the other side runs is where that code left it)
    if (typeof l !== 'string' || Array.isArray(r) && shared(l) && runsCode(view, r)) return null
    const v = valueOf(l)
    // (a name of known numbers against a number: `==` is `===` there, no conversion to run)
    if (v && (op === '==' || op === '!=')) op = op === '==' ? '===' : '!=='
    if (assigned.length && NEGATED.has(op) && R.int && R.lo === R.hi) notePoint(l, R.lo - bias)
    if (!v) return null
    if (bias) {
      // (exact in an integer alone: a fraction's sum rounds)
      if (!nrSpan(v) || Math.abs(v.lo) > 2 ** 52 || Math.abs(v.hi) > 2 ** 52) return null
      R = nrBinary('-', R, nrPoint(bias))
    }
    const relational = op === '<' || op === '<=' || op === '>' || op === '>='
    if (negate) {
      // (a NaN on the right fails the test whatever the name holds)
      if (relational && R.nan) return null
      op = NEGATED.get(op)
      if (!op) return null
    }
    // A test of `<` and the like failing leaves a NaN; `!==` holding does, and `===` where both
    // sides may be missing (`undefined === undefined`, which NaN is not).
    const nan = v.nan && (negate && relational || op === '!==' || op === '===' && R.nan)
    // (an integer wherever finite past a finite bound is an integer on that side: an infinity is beyond it)
    const lo = op === '>' ? (v.whole ? Math.floor(R.lo) + 1 : R.lo) : op === '>=' || op === '===' ? (v.whole ? Math.ceil(R.lo) : R.lo) : -Infinity
    const hi = op === '<' ? (v.whole ? Math.ceil(R.hi) - 1 : R.hi) : op === '<=' || op === '===' ? (v.whole ? Math.floor(R.hi) : R.hi) : Infinity
    if (op === '<' || op === '<=' || op === '>' || op === '>=' || op === '===')
      return [l, nrValue(Math.max(v.lo, lo), Math.min(v.hi, hi), v.int, v.nz, nan, v.whole)]
    // ≠K tightens only at an ENDPOINT (interior point removal keeps the hull) —
    // exactly the toroidal-wrap ternary (`y === 0 ? h-1 : y-1`); a constant integer alone
    if (op === '!==' && v.whole && R.int && R.lo === R.hi) {
      const K = R.lo
      return [l, nrValue(v.lo === K ? K + 1 : v.lo, v.hi === K ? K - 1 : v.hi, v.int, v.nz, nan, true)]
    }
    return null
  }
  // A step of a name as a comparison's operand: the name, and what the comparison read against where the step
  // left it: the same for a prefix step, one back for a postfix one (`i--` read the name plus one).
  const steppedOf = (e) => {
    // (a step by any amount, `(x += c) >= K`: its value is the name as it leaves it)
    if (Array.isArray(e) && e.length === 3 && (e[0] === '+=' || e[0] === '-=') && typeof e[1] === 'string') return [e[1], 0]
    if (!Array.isArray(e) || e.length !== 2) return null
    if ((e[0] === '++' || e[0] === '--') && typeof e[1] === 'string') return [e[1], 0]
    const s = e[0] === 'postfix' ? e[1] : null
    return Array.isArray(s) && s.length === 2 && (s[0] === '++' || s[0] === '--') && typeof s[1] === 'string' ? [s[1], s[0] === '--' ? 1 : -1] : null
  }
  const stepCompared = (c) => Array.isArray(c) && c.length === 3 && !!(steppedOf(c[1]) || steppedOf(c[2]))
  // The name a truth test reads and the value its truth turns on: a name and
  // a prefix step test the name's value against 0, a postfix step the old
  // value, the name then -1 (`x--`) or 1 (`x++`) where the old one was 0.
  const truthOf = (c) => {
    if (typeof c === 'string') return [c, 0]
    if (!Array.isArray(c)) return null
    if ((c[0] === '++' || c[0] === '--') && c.length === 2 && typeof c[1] === 'string') return [c[1], 0]
    if (c[0] === 'postfix' && Array.isArray(c[1]) && (c[1][0] === '++' || c[1][0] === '--') && typeof c[1][1] === 'string') return [c[1][1], c[1][0] === '--' ? -1 : 1]
    return null
  }
  // A refinement no execution reaches: no value, not even NaN.
  const unreachable = (v) => empty(v) && !v.nan
  // The tests that came out one way where `c` held, or `failed`, each `[test, failed]`: the
  // operands of a conjunction that held, those of a disjunction that failed, a negation's own.
  // `named`: a name of such a test, read through its definition.
  const testsOf = (c, failed, out = [], named = false) => {
    const op = Array.isArray(c) ? c[0] : null, def = named && typeof c === 'string' ? boolDefs.get(c)?.def : null
    if (def) return testsOf(def, failed, out, named)
    if (op === '!') return testsOf(c[1], !failed, out, named)
    if (failed ? op === '||' || op === '__eager||' : op === '&&' || op === '__eager&&') { testsOf(c[1], failed, out, named); return testsOf(c[2], failed, out, named) }
    out.push([c, failed])
    return out
  }
  const holdAll = (facts) => { for (const [name, v] of facts) if (!closureWrites.has(name)) env.set(name, v) }
  // Whether the test cannot come out `!failed` from the current state: a
  // comparison whose refinement of its name's known interval is empty (`k > 0`
  // with k = 0), alone or as one that must come out so with others (testsOf).
  // The code the test guards is unreachable from here, and walking it
  // would join states no execution has. The compared name must not be written
  // by the test itself.
  const impossible = (c, failed) => {
    for (const [t, f] of testsOf(c, failed)) {
      const r = Array.isArray(t) ? refineRaw(t, f) : null
      if (r && unreachable(r[1]) && !isReassigned(c, r[0])) return true
    }
    return false
  }
  // A relational comparison with undefined is false (undefined converts to
  // NaN), and an element read of a receiver of known length L (a typed array,
  // an array) is undefined wherever its index is not an element index. So
  // where `E op a[x ± c]` HELD (op one of < <= > >=), the read hit:
  // x ± c ∈ [0, L − 1], an integer. The
  // sentinel-terminated scans rely on it, e.g. the lower envelope's
  // `while (s <= z[k]) k--`, whose body never runs with z[k] missed. The index
  // must be a name, alone or with a literal offset, that E does not write, and
  // a number the walk already tracks (a known value or an i32 local):
  // a hit proves the index an element index, not that the name is a number.
  const readHit = (c) => {
    if (!Array.isArray(c) || c.length !== 3 || !(c[0] === '<' || c[0] === '<=' || c[0] === '>' || c[0] === '>=')) return null
    for (const [read, other] of [[c[1], c[2]], [c[2], c[1]]]) {
      if (!Array.isArray(read) || read[0] !== '[]' || read.length !== 3 || typeof read[1] !== 'string') continue
      const L = lens(read[1])
      if (L == null || L < 1) continue
      let x = read[2], bias = 0
      if (Array.isArray(x) && x.length === 3 && (x[0] === '+' || x[0] === '-') && typeof x[1] === 'string' && intLiteralValue(x[2]) != null) {
        bias = x[0] === '+' ? intLiteralValue(x[2]) : -intLiteralValue(x[2]); x = x[1]
      }
      else if (Array.isArray(x) && x.length === 3 && x[0] === '+' && typeof x[2] === 'string' && intLiteralValue(x[1]) != null) {
        bias = intLiteralValue(x[1]); x = x[2]
      }
      if (typeof x !== 'string' || closureWrites.has(x) || isReassigned(other, x)) continue
      const known = valueOf(x)
      // (a fraction beside one reaches an index by rounding: `1e-20 + 1`)
      if (!known || bias && !known.int) continue
      const v = nrValue(Math.max(known.lo, -bias), Math.min(known.hi, L - 1 - bias), true, known.nz, false)
      if (!empty(v)) return [x, v]
    }
    return null
  }
  // What a test that held, or `failed`, leaves of the names it compares: every test of
  // testsOf came out so. Intersect repeated facts for the same name: together
  // `x >= 0 && x < W` prove a valid index domain.
  const refineAll = (c2, failed, named = false) => {
    const out = []
    // (each conjunct refines from the same state: a name two of them bound takes both, no
    // write of it following either: `x === (x$ = x | 0) && x$ >= 0 && x$ < n`, a guard that
    // captures the word it then holds between ends)
    const still = !some(c2, n => MUTATE_OPS.has(n[0]))
    const take = (h) => {
      const i = out.findIndex(o => o[0] === h[0])
      if (i < 0) { out.push(h); return }
      const m = meet(out[i][1], h[1])
      if (!unreachable(m)) out[i] = [h[0], m]
    }
    const parts = testsOf(c2, failed, [], named)
    // A name a conjunct or a later one writes is where that write left it:
    // `i < n && s[i++]` holds `i` to n itself in the body, so a bound reaches
    // there only from a conjunct no write of the name follows. `after[i]` are
    // the names written from conjunct i on.
    let after = null
    if (!still) {
      after = new Array(parts.length)
      const seen = new Set()
      for (let i = parts.length - 1; i >= 0; i--) { collectAssignedNames(parts[i][0], seen); after[i] = new Set(seen) }
    }
    // (as a shared name is where the code a conjunct from there on runs left it)
    const moved = (i, name, writes) => writes?.has(name) || shared(name) && parts.some((p, k) => k >= i && runsCode(view, p[0]))
    for (let i = 0; i < parts.length; i++) {
      const [test, no] = parts[i], r = refineRaw(test, no)
      // (a truth test's own step, and a compared one's, is the write its refinement already takes)
      const own = !!r && !moved(i, r[0], truthOf(test) || stepCompared(test) ? after?.[i + 1] : after?.[i])
      if (own && !unreachable(r[1])) take(r)
      // A read's hit refines its index name, intersected with that name's other conjuncts.
      const h = no ? null : readHit(test)
      if (h && !moved(i, h[0], after?.[i])) take(h)
    }
    return out
  }
  // descend into closures too — capture-writes stay dead
  const killAssigned = (n) => walkAst(n, { enter: n2 => {
    if (MUTATE_OPS.has(n2[0])) {
      if (typeof n2[1] === 'string') { invalidateBool(n2[1]); env.delete(n2[1]) }
      else if (Array.isArray(n2[1]) && n2[1][0] !== '[]' && n2[1][0] !== '.') {
        const s = new Set(); collectNames(n2[1], s); for (const x of s) { invalidateBool(x); env.delete(x) }
      }
    }
  } })
  // What code the walk does not see may write, a callee's or a handler's way in.
  const killShared = () => {
    for (const [name, bd] of boolDefs) {
      for (const free of bd.free) if (elsewhere(free)) { boolDefs.delete(name); break }
    }
    for (const [k2] of env) if (shared(k2)) { invalidateBool(k2); env.delete(k2) }
  }
  // A canonical-iv range `iv ∈ [entry, B−1]` is a body-independent THEOREM only
  // while B is invariant: a body-written bound (`while (i < n) { …; n = 12 }`)
  // admits iv past the entry bound — the seed then "proved" raw OOB reads
  // (dist-reproduced on every canonical loop form). Every name the bound reads
  // must be unwritten AND undeclared in the body.
  // A callee, getter or coercion can write a shared binding without a write
  // node in this body. Loop theorems require an uncaptured local lifetime.
  const loopMutable = name => closureWrites.has(name) || elsewhere(name)
  const boundInvariant = (bexpr, body) => {
    if (bexpr == null) return false
    const s = new Set(); collectNames(bexpr, s)
    for (const bn of s) if (closureWrites.has(bn) || elsewhere(bn) && !ctx.scope?.consts?.has(bn) ||
        isReassigned(body, bn) || redeclares(body, bn)) return false
    return true
  }
  // ABRUPT EDGES. A `break` reaches the end of its statement and a `continue` the
  // step of its loop carrying the flow state AT the jump, which the fall-through
  // walk never sees (`if (c) { x = BIG; break } x = 0` exits with x = BIG). The open
  // loops and labelled statements, innermost last, each hold the states of the jumps
  // to them, joined where the jumps arrive: at the statement's end, ahead of the step.
  const targets = []
  // The finalizers a jump out of here runs on its way, innermost first.
  let finals = null
  const openTarget = (label) => { const t = { label, breaks: [], continues: [], finals }; targets.push(t); return t }
  // A bare jump goes to the innermost loop, `break L` to the end of L's statement,
  // `continue L` to the outermost loop open in it. (None open: the jump leaves the body walked.)
  const targetOf = (op, label) => {
    let k = targets.length - 1
    while (k >= 0 && targets[k].label !== label) k--
    if (k < 0 || label === null || op === 'break') return targets[k]
    return targets.find((t, i) => i > k && t.label === null)
  }
  const jump = (op, label) => {
    const t = targetOf(op, label), at = env
    if (!t) return
    env = new Map(at)
    // (what a finalizer on the way writes is unknown past it)
    for (let f = finals; f !== t.finals; f = f.up) { killAssigned(f.node); killShared() }
    ;(op === 'break' ? t.breaks : t.continues).push(env)
    env = at
  }
  // The states of the jumps that arrive where `body` ends: beside the one it falls through with, if it does.
  const arrive = (states, body) => {
    if (states.length && alwaysLeaves(body)) env = states.pop()
    for (const s of states) hullInto(s)
  }
  const hullInto = (snap) => {
    // A name known on just one edge is unknown at the join. Only the
    // intersection belongs in the map; unknown names remain in the census.
    for (const k2 of env.keys()) {
      const a = env.get(k2), b = snap.get(k2)
      if (!b) env.delete(k2)
      else if (a !== b) env.set(k2, nrJoin(a, b))
    }
  }
  const sameState = (a, b) => a.size === b.size && [...a].every(([k2, v2]) => nrEqual(b.get(k2), v2))
  // The loops inside the one being walked: each with the state its last silent visit entered it in, the invariant it
  // settled on there, and the loops inside it. The recorded pass that meets one again in that state starts from there.
  let settled = new Map()
  // LOOP FIXPOINT over the loop HEAD, the state where the condition is
  // evaluated: entry ∪ back edges (2-round widening). Each pass restores a
  // head state, re-applies the body-independent theorems (`seedFn`: wrap
  // cursors, cursor budgets), and walks `walkFn(afterCond)`: the condition is
  // visited on the head state itself (its reads get no help from its own
  // truth, so `while (a[i] > 0 && i < n)` keeps `a[i]` checked), then
  // `afterCond` refines by `condNode`, descending `&&` (both conjuncts hold
  // when the body runs), and the body walks. Pass A yields the back-edge
  // state; the JOIN hulls entry with it (a name known on only one edge →
  // null); pass B re-walks from the join and any name whose back edge
  // escapes it widens to unknown; the FINAL pass walks the stable head with
  // proof recording ON. The exit is the head invariant where the condition
  // failed, ∪ the break states.
  const loopFixpoint = (node, seedFn, walkFn, condNode, exitBodyEnd = false, tighten = null) => {
    // Refines by the test and reports whether the body can run from here.
    const applyCond = () => {
      if (condNode == null) return true
      if (impossible(condNode, false)) return false
      holdAll(refineAll(condNode, false))
      return true
    }
    const restore = (m) => { env.clear(); for (const [k2, v2] of m) env.set(k2, v2) }
    // every pass walks under the loop's own target; the jumps out of the loop are
    // the last pass's alone, the one that starts from the invariant
    const held = targets.map(t => [t.breaks.length, t.continues.length])
    let inner = new Map()
    const walkPass = () => {
      targets.forEach((t, k) => { t.breaks.length = held[k][0]; t.continues.length = held[k][1] })
      const loop = openTarget(null), around = settled
      settled = inner
      walkFn(applyCond, loop); targets.pop()
      settled = around
      return loop
    }
    // A walk from a head state, recording off, leaves what it left the last
    // time it started there (the passes it walks are sound either way): the
    // last walk's start and end are kept, and a pass that would start where it
    // did reads its end instead.
    let last = null
    const walkFrom = (m) => {
      if (last && sameState(m, last.from)) { restore(last.end); return last.loop }
      restore(m); seedFn()
      last = { from: new Map(m), loop: walkPass(), end: new Map(env) }
      return last.loop
    }
    // FINAL: record on the stable env. (A pass that records nothing is the last walk again where it starts there.)
    const finish = (joined) => {
      if (recording) last = null
      const lcF = walkFrom(joined)
      // exit state, where the condition failed:
      //  - default: the head invariant (joined) — sound for any trip count.
      //  - exitBodyEnd (caller proved ≥1 trip): the final walk's BODY-END state —
      //    the head state of the next test, tighter for defined-every-iteration
      //    names (an inlined preamble's `inl_i = 0` keeps [0,0] where the join
      //    would null it), and sound because the walk ran from the verified
      //    invariant, so its end state covers every real last-iteration state.
      //    Zero-trip loops must NOT use it: their real exit is the ENTRY state,
      //    which body-end doesn't cover.
      // Either way the failed condition refines it (`while (i < n)` exits i ≥ n).
      if (!exitBodyEnd) restore(joined)
      // (a test that writes leaves its writes on the exit edge: it runs there again)
      if (condNode != null && some(condNode, x => MUTATE_OPS.has(x[0]))) visit(condNode)
      if (condNode != null) holdAll(refineAll(condNode, true))
      // ∪ break-edge states (a break bypasses the loop condition and reaches the
      // exit mid-body; the caller's tighter iv/wrap exit forms stay sound — each
      // is an every-point invariant that covers break states)
      for (const s of lcF.breaks) hullInto(s)
    }
    const before = new Map(env), known = recording ? settled.get(node) : null
    if (known && sameState(before, known.from)) { inner = known.inner; return finish(known.joined) }
    // (the head's entry state is the seeded one: a seed is a theorem of every
    // head state, the first among them, so a seeded counter is no name the
    // join widens)
    seedFn()
    const entryEnv = new Map(env)
    const prevRec = recording
    const plain = !recording && steps > budget
    recording = false
    const writes = { values: new Map(), steps: new Set(), rises: new Set(), falls: new Set(), points: new Map(), resets: new Map() }
    assigned.push(writes)
    last = { from: entryEnv, loop: walkPass(), end: new Map(env) }   // pass A: discovery
    const stepEnv = last.end
    // WIDENING JOIN: an escaping bound goes to the word's end (past it, opens)
    // instead of taking the one-step hull; the pass-B seed's cond refinement then clamps it to the
    // loop bound. This is what turns `for (; x + 3 <= N; x += 3)` into the
    // invariant x ∈ [0, N−3] (the strided-accumulator class) rather than
    // null: hull(entry, one step) can never contain step №2, so without the
    // widen every advancing cursor escapes to unknown.
    // (a truth test's constant, per name: `--i` against 0, `i--` against -1; a
    // comparison's own refinement clamps where a truth test removes one point)
    let thresholds = null
    const constants = (c) => {
      if (Array.isArray(c) && (c[0] === '&&' || c[0] === '||') && c.length === 3) { constants(c[1]); constants(c[2]); return }
      if (Array.isArray(c) && c[0] === '!' && c.length === 2) { constants(c[1]); return }
      const t = truthOf(c)
      if (t) { (thresholds ??= new Map()).set(t[0], t[1]); return }
    }
    if (condNode != null) constants(condNode)
    // (`carried`: the names the widening took past both edges' hull, the
    // only ones a narrowing pass can tighten)
    const joined = new Map(), carried = new Set()
    const widenTo = (k2, a, b, K) => {
      const j = widen(a, b, K), h = nrJoin(a, b)
      if (j.lo < h.lo || j.hi > h.hi) carried.add(k2)
      joined.set(k2, j)
    }
    for (const k2 of entryEnv.keys()) {
      const a = entryEnv.get(k2), b = env.get(k2)
      if (b) widenTo(k2, a, b, thresholds?.get(k2))
    }
    // FIELD BOUNDS: a widened name may hold a bit-pattern invariant the linear
    // hull cannot express — `bit >>= 1` never leaves [0, bit₀], `j ^= bit`
    // never leaves the field below bit₀'s width — and the sentinel itself is
    // too open for the bit rules to verify. For every widened name whose edges
    // are both non-negative words, the field candidate is lo 0 and hi the smallest
    // 2^k − 1 covering both edges; the candidates verify together in one pass
    // after the sentinel pass, and a name adopts its field only when it holds.
    const fields = new Map()
    for (const [k2, j] of joined) {
      if (!opened(j)) continue
      const a = wordSpan(entryEnv.get(k2)), b = wordSpan(stepEnv.get(k2))
      if (!a || !b || a[0] < 0 || b[0] < 0) continue
      const f = nrInts(j.lo <= I32_MIN ? 0 : j.lo, j.hi >= I32_MAX ? fieldAbove(Math.max(a[1], b[1])) : j.hi)
      if (f.lo > j.lo || f.hi < j.hi) fields.set(k2, f)
    }
    walkFrom(joined)                                    // pass B: verify
    // the back edge returns to the head, where the condition is evaluated
    // again: the walk-end state itself must lie in the head invariant
    const holds = (k2, j) => !!j && within(env.get(k2), j)
    const failed = new Set()
    for (const [k2, j] of joined) if (j && !holds(k2, j)) failed.add(k2)
    // A name the discovery pass left where it entered, which the verify pass
    // moves, follows a name the join widened (`best = j` under `j < n`): its
    // invariant takes in what the verify pass left, and the pass verifies once
    // more; a name that still escapes widens the way the join widens, and one
    // the join carried past an end goes on to the next end at once.
    for (let round = 0; round < 2 && failed.size && !plain; round++) {
      let moved = false
      for (const k2 of failed) {
        const j = joined.get(k2), b = env.get(k2)
        if (!b) continue
        if (round || carried.has(k2)) widenTo(k2, j, b)
        else joined.set(k2, nrJoin(j, b))
        moved = true
      }
      if (!moved) break
      walkFrom(joined)
      failed.clear()
      for (const [k2, j] of joined) if (j && !holds(k2, j)) failed.add(k2)
    }
    if (fields.size && !plain) {
      // The trial state is the sentinel join with the fields substituted, so a
      // name that failed above only because a field name sat at its sentinel
      // (`j ^= bit` with bit widened negative) verifies here against its own
      // bound. The trial is inductive only as a whole: every field and every
      // failed name must hold, or nothing from it is adopted.
      const trial = new Map(joined)
      for (const [k2, f] of fields) trial.set(k2, f)
      walkFrom(trial)
      if ([...fields].every(([k2, f]) => holds(k2, f)) && [...failed].every(k2 => holds(k2, joined.get(k2)))) {
        for (const [k2, f] of fields) joined.set(k2, f)
        failed.clear()
      }
    }
    // TESTED POINTS: a name the loop tests against a constant and takes back by it: one it assigns, or steps both
    // ways (a ring's cursor, `p = p + 1 === M ? 0 : p + 1`, `p++; if (p >= M) p = 0`, `if (++p >= M) p -= M`; a
    // phase, `ph += 37; if (ph >= 1024) ph -= 1024`). The join opened such a name to the word's end, where it
    // holds and stays: a test of equality takes one point out of that hull, which clamps nothing, and a test of
    // order clamps the arm it guards and not the head. The hull that ends at the point, or one short of it, may
    // be closed under the loop. The candidates, the tighter first, two an end at most, are verified by walking
    // the loop from them.
    if (writes.points.size && !plain) {
      const ends = new Map()
      for (const [k2, j] of joined) {
        const points = writes.points.get(k2), e = wordSpan(before.get(k2)), b = wordSpan(stepEnv.get(k2))
        if (!j || !points || !e || !b || !(writes.values.has(k2) || writes.rises.has(k2) && writes.falls.has(k2))) continue
        const top = Math.max(e[1], b[1]), bottom = Math.min(e[0], b[0]), his = [], los = []
        for (const K of [...points].sort((x, y) => x - y)) {
          if (K - 1 >= top) his.push(K - 1)
          if (K >= top) his.push(K)
          if (K <= bottom) los.unshift(K)
          if (K + 1 <= bottom) los.unshift(K + 1)
        }
        // (an end no point stands beyond: the entry's own first, since the first pass walks an arm no entry reaches
        // too, `p === 0 ? M - 1 : p - 1` from 0; then the first pass's and the constants the loop assigned, a
        // reset below an entry inside its ring)
        const r = writes.resets.get(k2)
        if (!his.length) for (const x of [e[1], Math.max(top, r ? r[1] : top)]) if (!his.includes(x)) his.push(x)
        if (!los.length) for (const x of [e[0], Math.min(bottom, r ? r[0] : bottom)]) if (!los.includes(x)) los.push(x)
        ends.set(k2, { his, los })
      }
      // A failed name that takes no candidate is unknown from here on, as it is below; a pass holds the names
      // settled so far and the ones it tries, and a name that does not hold is dropped and the pass walked again,
      // so the names a pass settles were verified under one another and under nothing that failed. (A settled
      // name holds on: every later pass walks from hulls no wider than the ones it was verified under.)
      const base = new Map(joined), settled = new Map(), pending = new Map(ends)
      for (const k2 of failed) if (!ends.has(k2)) base.delete(k2)
      for (const [l, h] of ends.size ? [[0, 0], [0, 1], [1, 0], [1, 1]] : []) {
        const tried = new Map()
        for (const [k2, { his, los }] of pending) {
          if ((l || h) && l >= los.length && h >= his.length) continue
          const j = joined.get(k2), lo = Math.max(j.lo, los[Math.min(l, los.length - 1)]), hi = Math.min(j.hi, his[Math.min(h, his.length - 1)])
          if ((lo > j.lo || hi < j.hi) && lo <= hi && lo >= I32_MIN && hi <= I32_MAX) tried.set(k2, nrInts(lo, hi))
        }
        while (tried.size) {
          const trial = new Map(base)
          for (const k2 of pending.keys()) if (failed.has(k2) && !tried.has(k2)) trial.delete(k2)
          for (const [k2, t] of [...settled, ...tried]) trial.set(k2, t)
          walkFrom(trial)
          const lost = [...tried].filter(([k2, t]) => !holds(k2, t))
          if (!lost.length) { for (const [k2, t] of tried) { settled.set(k2, t); pending.delete(k2) } break }
          for (const [k2] of lost) tried.delete(k2)
        }
      }
      for (const [k2, t] of settled) { joined.set(k2, t); failed.delete(k2) }
    }
    for (const k2 of failed) joined.delete(k2)
    // ASSIGNED HULLS: a name the join widened (to a word's end, or to a bit
    // field), written only by `=` (`best = j` under a test), holds its entry
    // value or one it was assigned. The hull of those over the passes walked is
    // a candidate; the candidates verify together in one pass, and are adopted
    // where all hold.
    assigned.pop()
    const trial = new Map(joined)
    let candidates = false
    for (const [k2, j] of joined) {
      const a = entryEnv.get(k2), v = writes.values.get(k2)
      if (!j || !a || !v || writes.steps.has(k2) || (!opened(j) && !fields.has(k2))) continue
      const c = meet(j, nrJoin(a, v))
      if (c.lo > j.lo || c.hi < j.hi) { trial.set(k2, c); candidates = true }
    }
    if (candidates && !plain) {
      walkFrom(trial)
      if ([...trial].every(([k2, t]) => !t || holds(k2, t))) for (const [k2, t] of trial) joined.set(k2, t)
    }
    // NARROWING (≤2 decreasing passes): the widened invariant is sound but
    // loose — a name with no cond conjunct to re-clamp it sits at a word boundary even
    // when the loop's true range is finite (`i = child` copy chains: i only
    // ever receives root- or cond-clamped child-values, so hull(entry,
    // end-state) is the real invariant). Each pass recomputes the hull from
    // the stable state — every reachable back-edge state ⊆ F(joined), so
    // hull(entry, F(joined)) contains them all and only TIGHTENS
    // (meet with the previous invariant keeps the sequence decreasing).
    //
    // GATE (exact, not heuristic — a raw compile-time win jz.wasm pays for):
    // ONLY a name the widening carried past its edges' hull can narrow (a bit
    // field or an assigned hull it took since among them). The join gave every
    // other name its exact one-step hull (min/max of entry ∪ back-edge),
    // which is already the tightest interval containing both edges — a fresh
    // walk reproduces the same stable end-state, so the meet is a no-op there.
    // If NONE was carried, skip both extra body walks (the common case:
    // cond-clamped ivs never escape), and the first pass reads the last
    // verifying walk's end where no name moved since.
    for (let np = 0; np < 2 && !plain && carried.size; np++) {
      walkFrom(joined)
      let changed = false
      for (const [k2, j] of joined) {
        const a = entryEnv.get(k2), b = env.get(k2)
        if (!j || !a || !b) continue
        const c = meet(j, nrJoin(a, b))
        if (c.lo > j.lo || c.hi < j.hi) { joined.set(k2, c); changed = true }
      }
      if (!changed) break
    }
    // (the steps `tighten` reads are those of the last walk, the one from here; what it bounds, no walk has seen)
    let tightened = false
    if (tighten && !plain) { walkFrom(joined); tightened = tighten(joined) }
    if (tightened) { last = null; inner = new Map() }
    recording = prevRec
    if (!recording && !plain && !tightened) settled.set(node, { from: before, joined, inner })
    finish(joined)
  }
  // These helpers use the live scan environment, but their closures belong to
  // the scan, not each repeated visit of a for-loop during fixpoint iteration.
  // (a step written as its word, `x = (x + k) | 0`: the idiom, and the form a loop
  // version gives a cursor's steps)
  const unwrapped = (s) => s[0] === '=' && Array.isArray(s[2]) && s[2][0] === '|' && s[2].length === 3
    ? (constInt(s[2][2]) === 0 ? ['=', s[1], s[2][1]] : constInt(s[2][1]) === 0 ? ['=', s[1], s[2][2]] : s) : s
  /** What the statement `s` moves `name` by, a constant: up above zero, down below it. Null where it is no such step. */
  const stepDelta = (s, name) => {
    if (!Array.isArray(s)) return null
    if (s[0] === 'postfix') s = s[1]
    if (s[1] !== name) return null
    const [op, , v] = unwrapped(s)
    if (op === '++' || op === '--') return op === '++' ? 1 : -1
    const sum = op === '=' && Array.isArray(v) && v.length === 3 ? v : null, less = op === '-=' || sum?.[0] === '-'
    if (!less && op !== '+=' && sum?.[0] !== '+') return null
    const by = !sum ? v : sum[1] === name ? sum[2] : !less && sum[2] === name ? sum[1] : null, k = by == null ? null : constInt(by)
    return k == null ? null : less ? -k : k
  }
  // Multi-branch monotone cursor budget. A codec cursor often advances a
  // different number of times in mutually-exclusive arms (`ip++` once for
  // INDEX, five times for RGBA). Compute the MAXIMUM positive constant
  // advance along any one body path; over a literal-trip loop this gives a
  // whole-body invariant `entry <= cursor <= entry + trips*maxAdvance`.
  // Unknown writes, nested control loops, abrupt edges, or closures reject.
  // (the budgets read integer hulls a word holds, as pairs)
  const evWord = (e) => { const v = ev(e); return v && v.int && !v.nan && v.lo >= I32_MIN && v.hi <= I32_MAX ? [v.lo, v.hi] : null }
  const advanceBudget = (root, name, upperOnly = false) => maxAdvanceBudget(root, name, { constInt, evRange: evWord, closureWrites, upperOnly })
  // Two-counter amortized budget. Track `cursor + credit` path-sensitively
  // through one loop body. This proves buffered/RLE emitters where a rare
  // path writes K+1 bytes only after `credit > 0` and resets the credit:
  // the extra byte spends accumulated credit, so the per-iteration
  // potential still rises by at most K. Only positive constant cursor
  // advances and affine/zero credit writes are accepted; complex control
  // or state explosion fails closed.
  const potentialAdvance = (root, cursor, credit) => {
    const LIM = 128, INF = I32_MAX
    const norm = (xs) => {
      const m = new Map()
      for (const s of xs) {
        if (s.lo > s.hi) continue
        const k = `${s.mode},${s.rv},${s.lo},${s.hi}`
        const p = m.get(k)
        if (!p || s.c > p.c) m.set(k, s)
      }
      const out = [...m.values()]
      return out.length <= LIM ? out : null
    }
    const addC = (xs, d) => d != null && d > 0 ? xs.map(s => ({ ...s, c: s.c + d })) : null
    const setCredit = (xs, mode, rv) => xs.map(s => ({ ...s, mode, rv }))
    const cmp = (a, op2, b) => op2 === '<' ? a < b : op2 === '<=' ? a <= b : op2 === '>' ? a > b
      : op2 === '>=' ? a >= b : op2 === '===' || op2 === '==' ? a === b : a !== b
    const split = (xs, cond2, truth) => {
      if (!Array.isArray(cond2) || cond2.length !== 3 ||
          !['<', '<=', '>', '>=', '===', '==', '!==', '!='].includes(cond2[0])) return xs.map(s => ({ ...s }))
      let op2 = cond2[0], k = constInt(cond2[2])
      if (cond2[1] !== credit || k == null) {
        if (cond2[2] === credit && (k = constInt(cond2[1])) != null)
          op2 = op2 === '<' ? '>' : op2 === '<=' ? '>=' : op2 === '>' ? '<' : op2 === '>=' ? '<=' : op2
        else return xs.map(s => ({ ...s }))
      }
      if (!truth) op2 = op2 === '<' ? '>=' : op2 === '<=' ? '>' : op2 === '>' ? '<=' : op2 === '>=' ? '<'
        : op2 === '===' || op2 === '==' ? '!==' : '==='
      const out = []
      for (const s of xs) {
        if (s.mode === 'const') { if (cmp(s.rv, op2, k)) out.push({ ...s }); continue }
        const q = k - s.rv
        let lo = s.lo, hi = s.hi
        if (op2 === '<') hi = Math.min(hi, q - 1)
        else if (op2 === '<=') hi = Math.min(hi, q)
        else if (op2 === '>') lo = Math.max(lo, q + 1)
        else if (op2 === '>=') lo = Math.max(lo, q)
        else if (op2 === '===' || op2 === '==') { lo = Math.max(lo, q); hi = Math.min(hi, q) }
        // `!=` removes an interior point which an interval cannot express;
        // retain the wider interval (safe, merely less precise).
        if (lo <= hi) out.push({ ...s, lo, hi })
      }
      return out
    }
    const walk = (n, xs) => {
      if (!xs) return null
      if (!Array.isArray(n)) return xs
      const op2 = n[0]
      if (op2 === '=>') return isReassigned(n, cursor) || isReassigned(n, credit) ? null : xs
      if (MUTATE_OPS.has(op2) && (n[1] === cursor || n[1] === credit)) {
        // Evaluate embedded lhs/rhs effects first only when they are not the
        // direct recurrence itself; accepted recurrences contain no calls.
        if (n[1] === cursor) return addC(xs, stepDelta(n, cursor))
        if (op2 === '=' && constInt(n[2]) != null) return setCredit(xs, 'const', constInt(n[2]))
        const d = stepDelta(n, credit)
        if (d == null) return null
        return xs.map(s => ({ ...s, rv: s.rv + d }))
      }
      if (op2 === 'if') {
        let base = walk(n[1], xs)
        if (!base) return null
        const a = walk(n[2], split(base, n[1], true))
        const b = n.length > 3 ? walk(n[3], split(base, n[1], false)) : split(base, n[1], false)
        return a && b ? norm([...a, ...b]) : null
      }
      if (op2 === '?:') {
        let base = walk(n[1], xs)
        if (!base) return null
        const a = walk(n[2], split(base, n[1], true)), b = walk(n[3], split(base, n[1], false))
        return a && b ? norm([...a, ...b]) : null
      }
      if (op2 === '&&' || op2 === '||') {
        const left = walk(n[1], xs)
        if (!left) return null
        const right = walk(n[2], left)
        return right ? norm([...left, ...right]) : null // RHS may be skipped
      }
      if (op2 === 'break' || op2 === 'continue' || op2 === 'return' || op2 === 'throw') return null
      if (op2 === 'while' || op2 === 'for' ||
          op2 === 'catch' || op2 === 'finally')
        return isReassigned(n, cursor) || isReassigned(n, credit) ? null : xs
      let out = xs
      for (let j = 1; j < n.length; j++) { out = walk(n[j], out); if (!out) return null }
      return out
    }
    const end = walk(root, [{ c: 0, mode: 'rel', rv: 0, lo: 0, hi: INF }])
    if (!end?.length) return null
    let max = 0
    for (const s of end) {
      const creditLo = s.mode === 'rel' ? s.lo + s.rv : s.rv
      if (creditLo < 0 || s.c < 0) return null
      const d = s.mode === 'rel' ? s.c + s.rv : s.c + s.rv - s.lo
      if (!Number.isInteger(d)) return null
      max = Math.max(max, d)
    }
    return max
  }
  // ── a loop, in either form the tree has: `for (init; test; step) body`, `while (test) body` ──

  /** The counter a loop's test holds to an end: `name + bias < B`, or above one where `down`; `strict`, short of it.
   *  `move`: the constant one statement of the round steps it by, the loop's step or one of the body's own list, that
   *  every completed round runs; null where its writes are others. `word`: a write of it is the word of its sum, which
   *  steps it no further where the sum leaves the word. Null where the test holds no name to an end the round leaves
   *  alone, or writes a name itself (`i < m++`): a round is its body and its step. */
  let counters = null
  const counterOf = (loop, test, step, body) => {
    let c = counters?.get(loop)
    if (c !== undefined) return c
    c = null
    const down = Array.isArray(test) && (test[0] === '>' || test[0] === '>=')
    if (down || Array.isArray(test) && (test[0] === '<' || test[0] === '<=')) {
      let name = test[1], bias = 0
      if (!down && Array.isArray(name) && name.length === 3 && (name[0] === '+' || name[0] === '-')) {
        const r = constInt(name[2]), l = constInt(name[1])
        if (typeof name[1] === 'string' && r != null) { bias = name[0] === '+' ? r : -r; name = name[1] }
        else if (name[0] === '+' && typeof name[2] === 'string' && l != null) { bias = l; name = name[2] }
      }
      if (typeof name === 'string' && test[2] != null && !loopMutable(name) && !redeclares(body, name) && !some(test, m => MUTATE_OPS.has(m[0])) &&
          boundInvariant(test[2], body) && (step == null || boundInvariant(test[2], step))) {
        c = { name, bias, down, strict: test[0].length === 1, move: soleMove(name, body, step), word: stepsWord(body, step, name, constInt) }
      }
    }
    ;(counters ??= new Map()).set(loop, c)
    return c
  }
  const soleMove = (name, body, step) => {
    const late = step != null && isReassigned(step, name)
    if (late === isReassigned(body, name)) return null
    let move = null
    for (const s of late ? step[0] === ',' ? step.slice(1) : [step] : stmtList(body)) {
      // (a `continue` ahead of it passes it by)
      if (!isReassigned(s, name)) { if (!late && move == null && some(s, m => m[0] === 'continue')) return null; continue }
      if (move != null || (move = stepDelta(s, name)) == null) return null
    }
    return move
  }
  /** The rounds a loop runs, by its counter `c` from the numbers it enters with to the numbers of its end. Where it starts
   *  at a point, ends at one and moves by a constant: `range`, what the body's start sees, and their number. Else at most
   *  its distance over the least a completed round moves it. Null where neither bounds them. */
  const roundsOf = ({ name, bias, down, strict, move, word }, test, step, body, from, to) => {
    const A = point(from), B = point(to), short = strict ? 1 : 0
    if (A != null && B != null && move != null && (down ? move < 0 : move > 0)) {
      const last = down ? B + short : B - bias - short, range = down ? [last, A] : [A, last]
      if (range[0] > range[1]) return { trips: 0, range: null, head: null }
      const head = down ? [last + move, A] : [A, last + move]
      return word && !inWord(head) ? null : { trips: Math.floor((range[1] - range[0]) / Math.abs(move)) + 1, range, head }
    }
    // (a counter that enters as NaN fails the test: no round)
    if (!from || !to || to.nan) return null
    const trips = mostRounds((down ? from.hi - to.lo : to.hi - bias - from.lo) + 1 - short, to.hi - bias - short, body, step, name,
      { constInt, evRange: evWord, closureWrites, roundTest: test, down })
    return trips == null ? null : { trips, range: null, head: null }
  }
  /** The statements a round of a loop runs, its body's own and then its step's, as one list kept by the loop. */
  let roundLists = null
  const roundOf = (loop) => {
    if (loop[0] === 'while') return loop[2]
    const step = loop[3], body = loop[4]
    if (step == null) return body
    let round = (roundLists ??= new Map()).get(loop)
    if (!round) roundLists.set(loop, round = [';', ...stmtList(body), ...(step[0] === ',' ? step.slice(1) : [step])])
    return round
  }
  /** What the rounds bound of the cursors a loop steps, `trips` rounds of `round` at most. `coupled`: a name one
   *  statement of the round's own list steps up, and no other write moves, is bounded ahead of that step by the rounds
   *  before; a lexical window, so `out[op + k]` ahead of it is proven and a read past it stays checked. `budgeted`: one
   *  that feeds an index and only rises, by the most a way through the round moves it. `capped`: one that falls too,
   *  from above alone. */
  const cursorBudgets = (round, trips, counter) => {
    const coupled = [], budgeted = [], capped = []
    const writesTo = (root, name) => {
      let count = 0
      walkAst(root, { enter: x => {
        if (MUTATE_OPS.has(x[0])) {
          if (x[1] === name) count++
          else if (Array.isArray(x[1]) && x[1][0] !== '[]' && x[1][0] !== '.') {
            const names = new Set(); collectNames(x[1], names)
            if (names.has(name)) count++
          }
        }
      } })
      return count
    }
    for (const s of stmtList(round)) {
      const name = Array.isArray(s) && typeof s[1] === 'string' && MUTATE_OPS.has(s[0]) ? s[1] : null
      if (!name || name === counter || loopMutable(name) || redeclares(round, name)) continue
      const delta = stepDelta(s, name), entry = nrSpan(env.get(name))
      const h = entry && delta > 0 ? [entry[0], entry[1] + (trips - 1) * delta] : null
      if (inWord(h) && writesTo(round, name) === 1) coupled.push([name, nrInts(h[0], h[1]), s])
    }
    const changed = new Set()
    walkAst(round, { enter: x => {
      if (x[0] === '=>') return false
      if (MUTATE_OPS.has(x[0]) && typeof x[1] === 'string') changed.add(x[1])
    } })
    // Only build cursor budgets for names that actually feed a typed index
    // in this loop. The amortized path scanner is intentionally demand-
    // driven: running it for every pair of mutated scalar locals made the
    // compiler itself pay O(locals²) on unrelated arithmetic loops.
    const indexCaps = new Map()
    walkAst(round, { enter: x => {
      if (x[0] === '=>') return false
      if (x[0] === '[]' && typeof x[1] === 'string') {
        const L = lens(x[1])
        if (L != null) {
          const names = new Set(); collectNames(x[2], names)
          for (const name of names) if (changed.has(name)) {
            let a = indexCaps.get(name); if (!a) indexCaps.set(name, a = [])
            if (!a.includes(L)) a.push(L)
          }
        }
      }
    } })
    for (const [name, caps] of indexCaps) {
      if (name === counter || loopMutable(name) || redeclares(round, name)) continue
      const entry = nrSpan(env.get(name)), most = advanceBudget(round, name)
      let h = entry && entry[0] >= 0 && most > 0 ? [entry[0], entry[1] + trips * most] : null
      // Try every non-negative changed counter as an amortization credit;
      // keep only a strictly tighter, fully verified potential budget.
      if (h && caps.some(L => h[1] >= L)) for (const credit of changed) {
        if (credit === name || credit === counter || loopMutable(credit) || redeclares(round, credit)) continue
        const ce = nrSpan(env.get(credit))
        if (!ce || ce[0] < 0) continue
        const K = potentialAdvance(round, name, credit)
        const ph = K != null && K >= 0 ? [entry[0], entry[1] + ce[1] + trips * K] : null
        if (inWord(ph) && ph[1] < h[1]) h = ph
      }
      if (inWord(h)) budgeted.push([name, nrInts(h[0], h[1])])
      else if (entry) {
        // No decrement raises the cursor, so its rise stays budgeted when it also falls.
        const up = advanceBudget(round, name, true)
        const cap = up != null ? entry[1] + trips * up : null
        if (cap != null && cap <= I32_MAX) capped.push([name, capOnly(cap)])
      }
    }
    return { coupled, budgeted, capped }
  }
  /** The accumulators of a round run at most a known number of times: the names every write of which in `round` steps
   *  them, with the numbers they enter with, and those writes, whose steps the walk is to log. */
  const accumulatorsOf = (round, test, counter) => {
    const names = [], writes = []
    for (const name of collectAssignedNames(round, new Set())) {
      const entry = env.get(name)
      if (name === counter || loopMutable(name) || redeclares(round, name) || activeFacts.has(name) || isReassigned(test, name) ||
          !entry || entry.nan || !Number.isFinite(entry.lo) || !Number.isFinite(entry.hi)) continue
      walkAst(round, { enter: m => {
        if (m[0] === '=>') return false
        if (!MUTATE_OPS.has(m[0]) || m[1] !== name) return
        writes.push(m)
        // (`x = x ± v`, an arm of `x = c ? x + v : x - v`: v's numbers where the sum is taken)
        const arms = (r) => { if (!Array.isArray(r)) return; if (r[0] === '?:' && r.length === 4) { arms(r[2]); arms(r[3]) }
          else if (r.length === 3 && (r[0] === '+' || r[0] === '-') && (r[1] === name || r[0] === '+' && r[2] === name)) stepSide.set(r, [m, r[1] === name ? 2 : 1]) }
        if (m[0] === '=') arms(m[2])
      } })
      names.push([name, entry])
    }
    return { names, writes }
  }
  // Every fact of a loop's rounds is a theorem its body cannot break, seeded into each pass of the fixpoint; everything
  // else finds its invariant there: heapsort's `child` chains, a median's `samples[mid]`, a codec's strided cursors, an
  // interpreter's `while (pc < N)`.
  const visitLoop = (n) => {
    const own = n[0] === 'for', init = own ? n[1] : null, test = own ? n[2] : n[1], step = own ? n[3] : null, body = own ? n[4] : n[2]
    if (init != null) visit(init)
    // the counter enters the loop with what the whole head left it, not its own
    // initializer: `let i = 0, c = (i = -1)` starts at -1, and `let i = k--`
    // ran its decrement once, in the head walk above
    const c = counterOf(n, test, step, body), rounds = c && roundsOf(c, test, step, body, env.get(c.name), ev(test[2]))
    const trips = rounds?.trips ?? 0, name = c?.name, round = roundOf(n)
    const { coupled, budgeted, capped } = trips > 0 ? cursorBudgets(round, trips, name) : { coupled: [], budgeted: [], capped: [] }
    const theorems = [...budgeted, ...capped]
    // ACCUMULATORS: over a body that runs at most `trips` times, a name every
    // write of which steps it (`acc += a[i]`, `p = p + dx`) stays within its
    // entry and the trips times each way's most step; a Number stepped by
    // constants, on the binary grid their sums keep exact. Each step's numbers
    // are those of the walk from the head invariant, in flow (a read the walk
    // holds in bounds there is its element's); the bound meets the invariant
    // before the final pass, and caps that pass's writes too.
    const priorFacts = new Map(theorems.map(([x]) => [x, activeFacts.get(x)]))
    for (const [x, h] of theorems) activeFacts.set(x, h)
    const sums = trips > 0 ? accumulatorsOf(round, test, name) : null, bounded = new Map()
    const tighten = sums?.names.length ? (joined) => {
      for (const [x, entry] of sums.names) {
        const h = accumulatedHull(round, x, entry, trips, (v, write) => stepLog.get(write) ?? null)
        if (!h) continue
        const prior = activeFacts.get(x)
        joined.set(x, joined.has(x) ? meet(joined.get(x), h) : h)
        bounded.set(x, prior); activeFacts.set(x, prior ? meet(prior, h) : h)
      }
      return bounded.size > 0
    } : null
    // The test sees the counter's HEAD range, one step past the body's (the test that exits); the body, its own.
    const seeded = rounds?.range && inWord(rounds.range) && inWord(rounds.head)
    const headRange = seeded ? nrInts(rounds.head[0], rounds.head[1]) : null, bodyRange = seeded ? nrInts(rounds.range[0], rounds.range[1]) : null
    const priorCoupled = new Map(coupled.map(([x]) => [x, coupledEnv.get(x)]))
    loopFixpoint(n, () => {
      if (seeded) env.set(name, headRange)
      for (const [x, h, incNode] of coupled) coupledEnv.set(x, { h, incNode })
      for (const [x, h] of budgeted) setEnv(x, h)
    }, (afterTest, loop) => {
      if (sums) for (const w of sums.writes) stepLog.set(w, undefined)
      if (test != null) at(test, visit)
      if (seeded) env.set(name, bodyRange)
      if (afterTest()) { at(body, visit); arrive(loop.continues, body); if (step != null) at(step, visit) }
    }, test, seeded, tighten)
    for (const [x, prior] of [...bounded, ...priorFacts]) prior ? activeFacts.set(x, prior) : activeFacts.delete(x)
    if (sums?.writes.length) walkAst(round, { enter: m => { stepLog.delete(m); stepSide.delete(m) } })
    for (const [x, prior] of priorCoupled) prior ? coupledEnv.set(x, prior) : coupledEnv.delete(x)
    // (the names the loop's own declaration makes are its own: none outlives it)
    if (Array.isArray(init) && init[0] === 'let') { const names = new Map(); collectDecls(init, names); for (const x of names.keys()) env.delete(x) }
  }
  const visit = (n) => {
    const proven = walk(n)
    if (implicit && Array.isArray(n) && ranImplicitly(view, n)) killShared()
    return proven
  }
  const walk = (n) => {
    steps++
    if (typeof n === 'string') { recordBinding(n, closureWrites.has(n) ? null : env.get(n)); readOf(n); return }
    if (!Array.isArray(n) || n[0] === '=>') return
    if (n[0] == null || n[0] === 'str') return
    if (n[0] === '.') { visit(n[1]); return }
    if (n._rangeFacts) return visitWithFacts(n)
    const op = n[0]
    if (values?.has(n)) {
      // (an object literal's field values, in order; a member write's stored number)
      const parsed = op === '{}' ? staticObjectProps(n.slice(1)) : null
      if (parsed) { recordValue(n, parsed.values.map(v => ev(v))); return }
      if (MUTATE_OPS.has(op) && Array.isArray(n[1])) { visit(n[1]); recordValue(n, ev(effectiveWriteValue(op, n[1], n[2]))); return }
    }
    if (op === ';' || op === '{}' || op === ',') { for (let i = 1; i < n.length; i++) at(n[i], visit); return }
    // Scalar analysis has explicit consumers. An unrelated loop contributes
    // only unknown writes; do not allocate widening states that nobody reads.
    // A loop that writes a name declared outside it is no unrelated one: what
    // follows reads the value it leaves (the index a scan keeps, a cursor).
    if (needed && !needed.has(n) && (op === 'for' || op === 'while') && !writesOuter(n)) {
      killAssigned(n)
      killShared()
      coupledEnv.clear()
      // (a jump out of the loop arrives with what holds all through it)
      walkAst(n, { enter: m => { if ((m[0] === 'break' || m[0] === 'continue') && typeof m[1] === 'string') jump(m[0], m[1]) } })
      return
    }
    if (op === '[]' && n.length === 3 && typeof n[1] === 'string') {
      visit(n[1])
      const idxV = ev(n[2]), idx = indexSpan(idxV)
      const L = lens(n[1])
      const proven = L != null && !!idx && idx[1] < L
      if (!recording) return proven   // exploratory fixpoint pass: env effects only
      const k = out || ranges ? idxKey(n[1], n[2]) : null
      if (!proven) {
        if (out) { rejected.add(k); out.delete(k); rejectedNodes.add(n); out.delete(n) }
        if (misses && L != null) {
          const s = nrSpan(idxV), w = inWord(s) ? s : null
          const prev = misses.get(n), lo = w ? w[0] : null, hi = w ? w[1] : null
          misses.set(n, prev ? [prev[0] == null || lo == null ? null : Math.min(prev[0], lo), prev[1] == null || hi == null ? null : Math.max(prev[1], hi), L] : [lo, hi, L])
        }
      }
      else if (out) {
        if (!rejected.has(k)) out.add(k)
        if (!rejectedNodes.has(n)) out.add(n)
      }
      // A bounded idx against an UNKNOWN length is half a proof — export the hull
      // (joined over every sighting of this key) for the versioning guard to close
      // with a runtime `hi < len` conjunct (a ring's cursor over a table of the run's length).
      // Provisional guard-seeded hulls stay local; structural export would let
      // one guarded occurrence bless an unrelated same-key access.
      if (ranges) {
        const h = guardProofContext ? null : idx, prev = ranges.get(k)
        ranges.set(k, !ranges.has(k) ? h : !prev || !h ? null : [Math.min(prev[0], h[0]), Math.max(prev[1], h[1])])
      }
      return proven
    }
    if (op === 'let' || op === 'const') {
      for (let k = 1; k < n.length; k++) {
        const d = n[k]
        if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
          const v = ev(d[2])
          setEnv(d[1], v)
          recordWrite(d, v)
          // Bare-name conditions resolve through stable, single-assignment guards.
          if (op === 'const' && Array.isArray(d[2]) && RANGE_GUARD_OPS.has(d[2][0]) && stableRangeExpr(d[2])) {
            const free = new Set(); collectNames(d[2], free)
            if (![...free].some(f => closureWrites.has(f))) boolDefs.set(d[1], { def: d[2], free })
          }
        }
        // (a bare declaration holds undefined: no number, unless the summary holds
        // the binding to numbers, assigned on every path before a read: a read
        // before the walk knows a write poisons it then)
        else if (typeof d === 'string') { invalidateBool(d); env.delete(d); if (view?.bindingKindOf(d) !== NUMBER) recordBinding(d, null) }
        else if (Array.isArray(d)) { visit(d); const s = new Set(); collectNames(d[0] === '=' ? d[1] : d, s); for (const x of s) { invalidateBool(x); env.delete(x); recordBinding(x, null) } }
      }
      return
    }
    if (op === '=' && typeof n[1] === 'string') {
      if (coupledEnv.get(n[1])?.incNode === n) coupledEnv.delete(n[1])   // past the increment: window closed
      const v = ev(n[2])
      setEnv(n[1], v)
      recordWrite(n, v)
      if (assigned.length) noteAssigned(n[1], true)
      return
    }
    if (stores?.has(n) && op === '=' && Array.isArray(n[1]) && n[1][0] === '[]') {
      visit(n[1])
      const value = wordSpan(ev(n[2]))
      if (recording) {
        const prev = stores.get(n)
        stores.set(n, prev === undefined ? value : prev && value
          ? [Math.min(prev[0], value[0]), Math.max(prev[1], value[1])] : null)
      }
      return
    }
    if (MUTATE_OPS.has(op)) {
      if (typeof n[1] === 'string') {
        // (a cursor's window is open to its own step)
        const cur = readOf(n[1])
        if (coupledEnv.get(n[1])?.incNode === n) coupledEnv.delete(n[1])
        // `x += K` / `x -= K` / `x++` / `x--` transfer exactly — a strided
        // accumulator keeps a computable back-edge for the loop fixpoint
        // (cond-clamped by the widening join); anything else is unknown
        let nv = null, way = 0
        if (op === '++' || op === '--') { nv = cur && nrBinary(op === '++' ? '+' : '-', cur, nrPoint(1)); way = op === '++' ? 1 : -1 }
        else if (op === '+=' || op === '-=') {
          const v = ev(n[2]); logStep(n, v); nv = nrBinary(op[0], cur, v)
          way = !v || v.nan ? 0 : v.lo >= 0 ? (op === '+=' ? 1 : -1) : v.hi <= 0 ? (op === '+=' ? -1 : 1) : 0
        }
        else if (ARITH.has(op.slice(0, -1))) nv = ev([op.slice(0, -1), n[1], n[2]])
        else for (let k = 2; k < n.length; k++) visit(n[k])
        setEnv(n[1], nv)
        recordWrite(n, nv)
        if (assigned.length) noteAssigned(n[1], false, way)
      }
      else {
        visit(n[1])   // records the member-write access proof (`out[idx] = …`)
        for (let k = 2; k < n.length; k++) visit(n[k])
        if (Array.isArray(n[1]) && n[1][0] !== '[]' && n[1][0] !== '.') {
          const s = new Set(); collectNames(n[1], s); for (const x of s) { invalidateBool(x); env.delete(x); recordBinding(x, null) }
        }
      }
      return
    }
    if (op === 'break' || op === 'continue') {
      jump(op, typeof n[1] === 'string' ? n[1] : null)
      return
    }
    if (op === 'for' && n.length === 5 || op === 'while') return visitLoop(n)
    if (op === 'label') {
      const t = openTarget(n[1])
      visit(n[2]); targets.pop()
      arrive(t.breaks, n[2])
      return
    }
    if (op === 'catch' || op === 'finally') {
      // ('try' is the parser shape; prepare lowers it to 'catch'/'finally' nodes,
      // which is what this walk actually receives)
      killAssigned(n); killShared()   // no interval survives entry of a name the construct writes, or a callee may
      // Each child walks from the killed entry state and the construct EXITS at
      // it: an exception can leave a `try` child mid-statement — so neither a
      // sibling's nor the last child's flow state is the construct's. In-child
      // straight-line proofs (defined-before-use chains) still record.
      const killed = new Map(env)
      if (op === 'finally') finals = { node: n[2], up: finals }
      for (let k = 1; k < n.length; k++) {
        visit(n[k])
        if (op === 'finally' && k === 1) finals = finals.up
        env.clear(); for (const [k2, v2] of killed) env.set(k2, v2)
      }
      return
    }
    if (op === 'if') {
      const [, c, thenB, elseB] = n
      at(c, visit)
      const save = new Map(env)
      // every `&&` conjunct holds on the then path (`if (child+1 < n && a[child] <
      // a[child+1]) child++` — the ++ under BOTH bounds)
      const namedGuard = typeof c === 'string' && boolDefs.has(c)
      // An arm its test rules out from this state never runs: it is not walked
      // and the other arm's state is the exit.
      // (a step compared, `if (--w < 0)`: the test's own write is behind it here, and the refinement reads the
      // name as the step left it, so an arm it empties never runs either)
      const dead = (negate) => { if (impossible(c, negate)) return true; const r = stepCompared(c) ? refineRaw(c, negate) : null; return !!r && unreachable(r[1]) }
      const thenDead = dead(false), elseDead = !thenDead && dead(true)
      const thenRefs = thenDead ? [] : refineAll(c, false, namedGuard)
      holdAll(thenRefs)
      if (!thenDead) underGuardProof(namedGuard && thenRefs.length, () => at(thenB, visit))
      const afterThen = env
      env = save
      // the fall-through state refines by ¬cond whether or not an else arm exists
      // (`if (xi >= 64) xi = 63` leaves xi < 64 on the other path)
      if (!elseDead) holdAll(refineAll(c, true))
      if (elseB !== undefined && !elseDead) at(elseB, visit)
      // Only normally completing arms reach the following statement. A base
      // case's return/throw must not erase the recursive step's live guard, and
      // an arm that breaks or continues leaves its state where it jumps
      // (`if (k < 1) { …; break }` holds k >= 1 after it).
      if (thenDead || alwaysLeaves(thenB)) return
      if (elseDead || alwaysLeaves(elseB)) { env = afterThen; return }
      // join: both arms merge (min lo, max hi); known-in-one-arm-only joins unknown
      hullInto(afterThen)
      return
    }
    if (op === '?:') { ev(n); return }
    // Short-circuit operands evaluate under the left side's verdict: `&&`'s rhs
    // runs only where lhs HELD (`child + 1 < n && a[child] < a[child + 1]` — the
    // lookahead read is bounds-guarded by its sibling conjunct), `||`'s rhs only
    // where lhs FAILED. Reads inside the rhs prove under that refinement; writes
    // there ran conditionally, so the exit state joins both possibilities.
    if ((op === '&&' || op === '||' || op === '??') && n.length === 3) { ev(n); return }
    if (op === '()' || op === 'new') {   // a call may reassign module globals
      if (calls?.has(n) && op === '()') {
        visit(n[1])
        const args = []
        for (const arg of callArgs(n)) args.push(ev(arg))
        if (recording) {
          const prev = calls.get(n)
          calls.set(n, prev ? args.map((v, k) => v && prev[k] ? nrJoin(v, prev[k]) : null) : args)
        }
      } else for (let k = 1; k < n.length; k++) visit(n[k])
      killShared()
      return
    }
    for (let k = 1; k < n.length; k++) visit(n[k])
  }
  // the function root is itself an `=>` node — enter its body; only NESTED closures skip
  // A rewrite pass (peelClampedStencil) stamps `_rangeFacts` — theorems about names
  // inside the stamped subtree (`ci ∈ [0, bound-1]`, established by ITS soundness
  // argument). They intersect every env write of that name while the subtree walks.
  const visitWithFacts = (n) => {
    const popped = []
    for (const [name, boundName] of n._rangeFacts) {
      const B = boundName != null ? nrSpan(ev(boundName)) : null
      if (B && !activeFacts.has(name)) { activeFacts.set(name, nrInts(0, B[1] - 1)); popped.push(name) }
    }
    const facts = n._rangeFacts
    n._rangeFacts = null   // re-entry brake (the self-compile subset has no delete)
    visit(n)
    n._rangeFacts = facts
    for (const name of popped) activeFacts.delete(name)
  }
  const root = Array.isArray(body) && body[0] === '=>' ? body[body.length - 1] : body
  if (!places) return visit(root)
  // (the whole body is a place in one no name holds anything in)
  const outer = place = { names: new Map(), inner: [] }
  at(root, visit)
  for (const [n, held] of outer.inner) places.held.set(n, held)
}

/** Per-iteration motion of `name` in a loop body: P/N bound all its positive and
 *  negative steps, intermediate values among them. Each direction is bounded
 *  alone (a continue or a short circuit can skip an opposing step). Nested
 *  loops writing it, resets and shadows reject. `rangeOf(value, write)` gives a
 *  step's [lo, hi] over the loop. */
export function collectStepRange(node, name, rangeOf, unit = 1) {
  if (!Array.isArray(node)) return { P: 0, N: 0 }
  const op = node[0]
  if (MUTATE_OPS.has(op) && node[1] === name) {
    if (op === '++') return { P: unit, N: 0 }
    if (op === '--') return { P: 0, N: unit }
    if (op === '+=' || op === '-=') {
      if (refsName(node[2], name, REFS_IN_EXPR)) return null
      const r = rangeOf(node[2], node)
      if (!r) return null
      const lo = op === '+=' ? r[0] : -r[1], hi = op === '+=' ? r[1] : -r[0]
      return { P: Math.max(0, hi), N: Math.max(0, -lo) }
    }
    if (op === '=') return assignedStepRange(node[2], name, rangeOf, node)
    return null
  }
  if (op === 'let' || op === 'const') {
    let P = 0, N = 0
    for (let i = 1; i < node.length; i++) {
      const d = node[i]
      if (d === name) return null                                     // bare uninitialized shadow decl
      if (Array.isArray(d) && d[1] === name) return null               // shadow: a fresh `name` rebinds here
      if (Array.isArray(d) && d[0] === '=') {
        const s = collectStepRange(d[2], name, rangeOf, unit)
        if (s == null) return null
        P += s.P; N += s.N
      }
    }
    return { P, N }
  }
  if (op === 'if' || op === '?:') {
    const c = collectStepRange(node[1], name, rangeOf, unit)
    if (c == null || c.P || c.N) return null   // a write to `name` inside the CONDITION itself: reject, too exotic
    const t = collectStepRange(node[2], name, rangeOf, unit)
    const e = node.length > 3 && node[3] !== undefined ? collectStepRange(node[3], name, rangeOf, unit) : { P: 0, N: 0 }
    if (t == null || e == null) return null
    return { P: Math.max(t.P, e.P), N: Math.max(t.N, e.N) }
  }
  if (op === 'for' || op === 'while' || op === '=>')
    return refsName(node, name, REFS_IN_EXPR) ? null : { P: 0, N: 0 }
  let P = 0, N = 0
  for (let i = 1; i < node.length; i++) {
    const s = collectStepRange(node[i], name, rangeOf, unit)
    if (s == null) return null
    P += s.P; N += s.N
  }
  return { P, N }
}

// Assignment spelling of an additive recurrence. Every chosen arm must retain
// the old value exactly once; no reassignment or extra self-read may hide in
// the condition or the increment.
function assignedStepRange(node, name, rangeOf, write) {
  if (node === name) return { P: 0, N: 0 }
  if (!Array.isArray(node)) return null
  if (node[0] === '?:') {
    if (isReassigned(node[1], name)) return null
    const a = assignedStepRange(node[2], name, rangeOf, write), b = assignedStepRange(node[3], name, rangeOf, write)
    return a && b ? { P: Math.max(a.P, b.P), N: Math.max(a.N, b.N) } : null
  }
  const op = node[0], left = node[1] === name
  if (node.length !== 3 || !(op === '+' && (left || node[2] === name) || op === '-' && left)) return null
  const value = node[left ? 2 : 1]
  if (refsName(value, name, REFS_IN_EXPR)) return null
  const r = rangeOf(value, write)
  if (!r) return null
  const lo = op === '+' ? r[0] : -r[1], hi = op === '+' ? r[1] : -r[0]
  return { P: Math.max(0, hi), N: Math.max(0, -lo) }
}

// The numbers `name` takes in a loop body run at most `trips` times from
// `entry`, each write a step (collectStepRange): integers by integer steps
// exactly; a Number by constant steps on a binary grid. Rounded additions are
// monotone, and integral grid ends with outward-rounded steps stay exact while
// their scaled magnitude fits the safe integers, so the grid bounds the
// recurrence without replacing it by its start plus trips times its step.
function accumulatedHull(body, name, entry, trips, stepNumbers) {
  if (!Number.isSafeInteger(trips)) return null
  if (entry.int) {
    const s = collectStepRange(body, name, (n, w) => { const v = stepNumbers(n, w); return v && v.int && !v.nan && Number.isFinite(v.lo) && Number.isFinite(v.hi) ? [v.lo, v.hi] : null })
    if (s) {
      const lo = entry.lo - trips * s.N, hi = entry.hi + trips * s.P
      return Number.isSafeInteger(lo) && Number.isSafeInteger(hi) ? nrValue(lo, hi, true, entry.nz, false) : null
    }
  }
  const constant = (n, w) => { const v = stepNumbers(n, w); return v && !v.nan && v.lo === v.hi && Number.isFinite(v.lo) ? v.lo : null }
  const enclose = scale => {
    const s = collectStepRange(body, name, (n, w) => { const v = constant(n, w); return v == null ? null : [Math.floor(v * scale), Math.ceil(v * scale)] }, scale)
    if (!s) return null
    const down = trips * s.N, up = trips * s.P, lo = Math.floor(entry.lo * scale) - down, hi = Math.ceil(entry.hi * scale) + up
    return [down, up, lo, hi].every(Number.isSafeInteger) ? [lo / scale, hi / scale] : null
  }
  const coarse = enclose(1)
  if (!coarse) return null
  let scale = 1
  const magnitude = Math.max(1, Math.abs(coarse[0]), Math.abs(coarse[1]))
  while (scale < 0x100000000 && magnitude * scale < 2 ** 50) scale *= 2
  const h = enclose(scale)
  return h && nrValue(h[0], h[1], false, entry.nz, false)
}

// The numbers an integer element of a typed array holds: its width's, signed or not.
const elementNumbers = (ctor) => { const s = intElemSpan(typedElemAux(ctor)); return s && nrInts(s[0], s[1]) }

/** The element counts and the parameters' ranges of the current function: the
 *  lens and entry state of its walks. */
export const functionLens = (name) => ctx.func.typedLen?.get(name) ?? ctx.scope?.globalTypedLen?.get(name)
  ?? ctx.func.localReps?.get(name)?.arrayLen ?? null
export function paramEntry() {
  const entry = new Map()
  for (const p of ctx.func.current?.params || []) entry.set(p.name, ctx.func.localReps?.get(p.name)?.range ?? null)
  return entry
}

/** Memoized per-function set of interval-proven `recv[idx]` keys (AdHocMemo
 *  retirement — see inBoundsCharCodeAt's comment for the WeakMap idiom, here
 *  getFactStore().ipProven/ipRanges, always populated together). */
export function intervalProvenIdx(ctx) {
  const body = ctx.func?.body
  if (!Array.isArray(body)) return NO_INTERVAL_PROVEN
  const cache = getFactStore().ipProven
  const hit = cache.get(body)
  if (hit) return hit
  return collectIntervalProof(ctx, body, cache)
}

function collectIntervalProof(ctx, body, cache) {
  const out = new Set(), ranges = new Map(), places = { held: new Map(), chosen: new Map() }
  scanIntervalIdx(body, functionLens, { out, ranges, places, entry: paramEntry() })
  cache.set(body, out)
  getFactStore().ipRanges.set(body, ranges)
  getFactStore().ipPlaces.set(body, places)
  return out
}

/** What each statement, test and arm of the current body holds its names to (scanIntervalIdx
 *  `places`), which emission stands in as it walks them (static.js `standing`). */
export function bodyPlaces(ctx) {
  intervalProvenIdx(ctx)
  return getFactStore().ipPlaces.get(ctx.func.body) ?? null
}

/** The unproven access nodes of a function body (the current one by default)
 *  with their index hulls (scanIntervalIdx `misses`), from a fresh walk. */
export function intervalMisses(ctx, body = ctx.func?.body) {
  const misses = new Map()
  if (Array.isArray(body)) scanIntervalIdx(body, functionLens, { entry: paramEntry(), misses })
  return misses
}

/** What each write in `body` stores, by node, where every name `assume(name)`
 *  answers holds that value wherever the walk knows no more of it (`own`: the
 *  flow's own parameters, a closure's). A write the walk does not reach is absent. */
export function writtenNumbers(body, assume, own = null) {
  const written = new Map()
  scanIntervalIdx(body, () => null, { entry: paramEntry(), written, assume, own })
  return written
}

/** The numbers each local and parameter of `func` holds over its lifetime,
 *  walked in a frame of its own: a plan's question, ahead of emission. */
export function bindingNumbers(func) {
  const bindings = new Map()
  walkAst(func.body, { enter: n => {
    if (n[0] === '=>') return false
    if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) {
      const d = n[i], name = typeof d === 'string' ? d : Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[1] : null
      if (name) bindings.set(name, undefined)
    }
  } })
  for (const p of func.sig.params) bindings.set(p.name, undefined)
  const prev = enterActiveFunction(ctx, { sig: func.sig, body: func.body })
  try { scanIntervalIdx(func.body, () => null, { entry: paramEntry(), bindings }) } finally { restoreActiveFunction(ctx, prev) }
  return bindings
}

/** The flows the bindings `names` are written in, from `roots` ([{ body, sig,
 *  current }]: `current` walks in the active function's frame, with its local
 *  facts): each root, and each closure inside one (a flow of its own, which
 *  runs whenever it is called, its parameters its own), with the names it
 *  writes. `unvalued`: a name a pattern, a loop head or a closure's parameter
 *  default writes, which no walk values; `bare`: a name declared with no initializer (undefined until a
 *  write). A declaration of a name counts as a write of it (a shadow holds no less). */
export function bindingFlows(roots, names) {
  const flows = [], unvalued = new Set(), bare = new Set()
  const drop = (n) => someDeep(n, x => { if (typeof x === 'string' && names.has(x)) unvalued.add(x); return false })
  const gather = (root, sig, own, current) => {
    const writes = new Set()
    walkAst(root, { enter: n => {
      if (n[0] === '=>') {
        const params = []
        // (a parameter's default runs with the call, outside the body a walk values: its writes are unvalued)
        someDeep(n[1], x => {
          if (typeof x === 'string') params.push(x)
          else if (Array.isArray(x) && MUTATE_OPS.has(x[0]) && typeof x[1] === 'string' && names.has(x[1])) unvalued.add(x[1])
          return false
        })
        gather(n[2], sig, params, current)
        return false
      }
      if (MUTATE_OPS.has(n[0])) {
        if (typeof n[1] === 'string') { if (names.has(n[1])) writes.add(n[1]) }
        else if (Array.isArray(n[1]) && n[1][0] !== '[]' && n[1][0] !== '.') drop(n[1])
      }
      else if (n[0] === 'for' && Array.isArray(n[1]) && (n[1][0] === 'of' || n[1][0] === 'in')) drop(n[1][1])
      else if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) {
        const d = n[i]
        if (Array.isArray(d) && d[0] === '=') { if (typeof d[1] === 'string') { if (names.has(d[1])) writes.add(d[1]) } else drop(d[1]) }
        else if (typeof d === 'string' && names.has(d)) bare.add(d)
      }
    } })
    if (writes.size) flows.push({ body: root, sig, own, current, writes })
  }
  for (const { body, sig, current = false } of roots) gather(body, sig, null, current)
  return { flows, unvalued, bare }
}

/** The numbers each binding of `start` holds over every flow that writes it
 *  (`flows`, bindingFlows'), as a rung: a word (WORD_VALUE), an integer
 *  wherever finite (WHOLE_VALUE), or none (absent from the result). `start`
 *  maps each name to the highest rung it may take. A greatest fixpoint down
 *  that chain: every flow is walked under the hypothesis that each name still
 *  standing holds its rung wherever the walk knows no more of it (a call's or
 *  a closure's writes notwithstanding), and a write the walk values below a
 *  rung lowers it; a write no walk values is the caller's to remove first, and
 *  one of `exempt` stores no wider than its binding holds (a step a loop test
 *  bounds: type/bounded-counters.js). */
export function flowNumbers(flows, start, exempt = null) {
  const held = new Map(start)
  const assume = name => held.get(name)
  for (let lowered = true; lowered && held.size;) {
    lowered = false
    for (const { body, sig, own, current, writes } of flows) {
      let live = false
      for (const name of writes) if (held.has(name)) { live = true; break }
      if (!live) continue
      const prev = current ? null : enterActiveFunction(ctx, { sig, body })
      let written
      try { written = writtenNumbers(body, assume, own) } finally { if (!current) restoreActiveFunction(ctx, prev) }
      for (const [node, v] of written) {
        const name = node[1], h = held.get(name)
        if (!h || exempt?.has(node) || (h === WORD_VALUE ? nrWord(v) : !!v?.whole)) continue
        if (h === WORD_VALUE && v?.whole) held.set(name, WHOLE_VALUE)
        else held.delete(name)
        lowered = true
      }
    }
  }
  return held
}
export { WORD_VALUE }

/** The ends each binding of `names` stays within over every flow that writes it (`flows`,
 *  bindingFlows'), where its writes prove any: name -> [lo, hi], both int32s, the binding an
 *  integer between them and never -0. An inductive hull: a binding holds its guess wherever a
 *  walk knows no more of it (a function's entry, past a call), and the guess stands where every
 *  write under it stores inside it. The guess rises from what the module's own statements store
 *  by what each round's writes store under the round before; an end still rising after two
 *  rounds goes to the next mark past it, one of the integers the flows compare against and its
 *  neighbours (`w++; if (w >= n) w = 0` stands at n - 1, which no count of rounds reaches), and
 *  after two more to the word's end, from where the guess comes down once to what the writes
 *  store under that.
 *  A name with a write no walk gives such ends, or whose guess never stands, has none. */
export function flowRanges(flows, names) {
  const guess = new Map(), live = new Set(names)
  const assume = name => { const g = guess.get(name); return g && live.has(name) ? nrInts(g[0], g[1]) : undefined }
  // what the writes of the names still standing store under the guesses, joined by name
  const stored = (first) => {
    const out = new Map()
    for (const { body, sig, own, current, writes } of flows) {
      // (the module's statements: no function's flow, nor a closure's among them)
      if (first && (sig != null || own != null)) continue
      let any = false
      for (const name of writes) if (live.has(name)) { any = true; break }
      if (!any) continue
      const prev = current ? null : enterActiveFunction(ctx, { sig, body })
      let written
      try { written = writtenNumbers(body, assume, own) } finally { if (!current) restoreActiveFunction(ctx, prev) }
      for (const [node, v] of written) {
        const name = node[1]
        if (!live.has(name)) continue
        const s = nrWord(v) ? nrSpan(v) : null
        if (!s) { live.delete(name); continue }
        const h = out.get(name)
        out.set(name, h ? [Math.min(h[0], s[0]), Math.max(h[1], s[1])] : s)
      }
    }
    return out
  }
  // (a name that leaves was read under its guess by the writes asked before it: they are asked again until none leaves)
  const standing = () => { for (;;) { const asked = live.size, out = stored(false); if (live.size === asked) return out } }
  // the module's own statements first: what each binding holds before any function runs
  for (const [name, s] of stored(true)) guess.set(name, s)
  for (const name of [...live]) if (!guess.has(name)) live.delete(name)
  if (!live.size) return new Map()
  // the marks: each integer a flow that writes one of the names compares against, and its neighbours
  const marks = new Set()
  for (const { body, writes } of flows) {
    let any = false
    for (const name of writes) if (live.has(name)) { any = true; break }
    if (any) walkAst(body, { enter: n => {
      if (!COMPARISONS.has(n[0]) || n.length !== 3 || marks.size > 48) return
      for (let i = 1; i < 3; i++) {
        const e = n[i], c = Array.isArray(e) && e[0] === '.' && e[2] === 'length' && typeof e[1] === 'string' ? ctx.scope?.globalTypedLen?.get(e[1]) : intExprRange(e)
        const k = Array.isArray(c) ? c[0] === c[1] ? c[0] : null : c
        if (Number.isInteger(k) && k > I32_MIN && k < I32_MAX) { marks.add(k - 1); marks.add(k); marks.add(k + 1) }
      }
    } })
  }
  const above = (h) => { let best = I32_MAX; for (const m of marks) if (m >= h && m < best) best = m; return best }
  const below = (l) => { let best = I32_MIN; for (const m of marks) if (m <= l && m > best) best = m; return best }
  const inside = (s, g) => s[0] >= g[0] && s[1] <= g[1]
  let stands = false
  // (two rounds as stored, two to a mark, then the word's end, the way down and the last asking: eight at most)
  for (let round = 0; live.size && round < 8; round++) {
    const now = standing()
    let rose = false
    for (const name of [...live]) {
      const s = now.get(name), g = guess.get(name)
      if (!s || inside(s, g)) continue
      rose = true
      guess.set(name, round < 2 ? [Math.min(g[0], s[0]), Math.max(g[1], s[1])]
        : round < 4 ? [s[0] < g[0] ? below(s[0]) : g[0], s[1] > g[1] ? above(s[1]) : g[1]]
        : [s[0] < g[0] ? I32_MIN : g[0], s[1] > g[1] ? I32_MAX : g[1]])
    }
    if (rose) continue
    // every write inside its guess. A guess at the word's end comes down first, to what the writes
    // store under it (the module's statements' among them), and is asked again.
    let narrowed = false
    for (const name of live) {
      const g = guess.get(name), s = now.get(name)
      if (!s || g[0] !== I32_MIN && g[1] !== I32_MAX) continue
      if (s[0] !== g[0] || s[1] !== g[1]) { guess.set(name, s); narrowed = true }
    }
    if (!narrowed) { stands = true; break }
  }
  const out = new Map()
  if (stands) for (const name of live) out.set(name, guess.get(name))
  return out
}
const COMPARISONS = new Set(['<', '<=', '>', '>=', '==', '===', '!=', '!=='])

/** Drop the memoized proofs of a body rewritten in place. */
export function invalidateIntervalProof(body) {
  if (body && typeof body === 'object') { getFactStore().ipProven.delete(body); getFactStore().ipRanges.delete(body); getFactStore().ipPlaces.delete(body) }
}

/** Idx-interval hulls the walk computed but could not discharge (receiver length
 *  unknown) — the versioning guard closes them with a runtime `hi < len`. */
export function intervalIdxRanges(ctx) {
  intervalProvenIdx(ctx)
  const body = ctx.func?.body
  return getFactStore().ipRanges.get(body) || NO_INTERVAL_RANGES
}
const NO_INTERVAL_RANGES = new Map()
const NO_INTERVAL_PROVEN = new Set()
