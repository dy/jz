/**
 * Call-site specialization / cloning via materializeVariant: per-typed-ctor
 * clones at sticky-bimorphic positions (specializeBimorphicTyped), a copy for
 * the kind or the presence a group of sites proves beyond the join (specializeValKindDichotomy),
 * raw i32 packed-cell union-cursor clones (collectUnionSites/specializeUnionCursorParams),
 * and tag-guarded speculative clones behind a runtime dispatch (speculateTypedParams).
 *
 * @module compile/narrow/specialize
 */

import { DBG_INVARIANTS } from '../../debug.js'
import { ctx, getFactStore } from '../../ctx.js'
import {
  MUTATE_OPS, extractParams, classifyParam, PARAM_KIND, PARAM_NAME, isReassigned, walkAst,
} from '../../ast.js'
import { typedElemCtor } from '../../type.js'
import { typedElemAux } from '../../../layout.js'
import { VAL } from '../../reps.js'
import { valBesidePresence } from '../../summary/kind.js'
import { joinKinds } from '../../param-reps.js'
import { materializeVariant, twinNodes } from '../variant.js'
import { nodeSize } from '../../growth.js'
import { smallConstForTripCount } from '../../type/loop-unroll.js'
import { assertValKindConsistent } from './caller-ctx.js'
import { isExported } from '../func-exports.js'
import { frameNode } from '../../function.js'
import { scanBindingUses, USE, BINDING_USE_USES, BINDING_USE_KIND, BINDING_USE_CALLEE } from '../analyze-scans.js'
import { invalidateBodies } from '../analyze.js'

// A call-site argument's kind is the summary's, read in the caller's scope
// (src/summary): the typed constructor it holds under every assignment, its value kind.
const siteTypedCtor = (site, k) => ctx.summary.at(site.callerFunc?.sig).typedCtorOfExpr(site.argList[k])
/** Whether the body leaves in the parameter `name` nothing but typed arrays of `ctor`: a copy that takes the array's
 *  address there holds no other value under the name (param-abi.js applyPointerParamAbi, the same rule). */
const keepsCtor = (func, name, ctor) => {
  const view = ctx.summary.at(func.sig)
  let keeps = true
  walkAst(frameNode(func), { enter: (n) => {
    if (MUTATE_OPS.has(n[0]) && n[1] === name && !(n[0] === '=' && view.typedCtorOfExpr(n[2]) === ctor)) keeps = false
  } })
  return keeps
}
// The scope a site's arguments are values of: the closure it runs in, which the
// summary knows by its parameter node or, with none, its body (summary/query.js
// `at`), else the function around it.
const siteView = (site) => ctx.summary.at(site.arrow ? (site.arrow[1] ?? site.arrow[2]) : site.callerFunc?.sig)
const siteVal = (site, k) => siteView(site).valOfExpr(site.argList[k])
// Whether the summary proves a site's argument present: no undefined and no null
// among the values it may hold (`mayBeNullishExpr`, the fact the emitter's own
// tests of a value read: emit/comparisons.js nullableOperand).
const sitePresent = (site, k) => siteView(site).mayBeNullishExpr(site.argList[k]) === false

const LOOPS = new Set(['for', 'while', 'do', 'for-in', 'for-of'])
// A loop of at most this many rounds, a count the plan proves (`smallConstForTripCount`,
// a literal or a module constant), runs a copied body too few times to repay it: a copy
// costs about 2 ms of the engine's compile a kilobyte (growth.js), and saves well under a
// nanosecond a call (stdlib-gamma's ldexp: 45 operators of an evaluation that takes 27 ns
// on the M4). A benchmark's runs, a setup repeated, are such a loop.
const FEW_ROUNDS = 1024
const runsOften = (n) => LOOPS.has(n[0]) && !(n[0] === 'for' && smallConstForTripCount(n[1], n[2], n[3], FEW_ROUNDS) != null)
/** The call nodes a loop of the body they stand in runs often (`runsOften`). A
 *  closure's body is read from its own entry: where it is called from says how
 *  often it runs, not where it is written. An explicit stack: the compiler
 *  compiles itself. */
const loopCalls = (bodies) => {
  const out = new Set(), stack = []
  for (const body of bodies) stack.push(body, false)
  while (stack.length) {
    const inLoop = stack.pop(), n = stack.pop()
    if (!Array.isArray(n)) continue
    if (inLoop && n[0] === '()') out.add(n)
    const loop = n[0] === '=>' ? false : inLoop || runsOften(n)
    for (let i = 1; i < n.length; i++) stack.push(n[i], loop)
  }
  return out
}
/** Whether a loop runs a site, as the site itself shows it: it lies in a loop
 *  body of its own function (the inliner's hot site, plan/inline.js), or its
 *  function is called from a site that does (a kernel calling a helper). Nothing
 *  further up counts: a call graph closed from the loops reaches the setup a loop
 *  runs once (web-audio-api's AudioParam, built for each node the graph makes),
 *  and a copy is paid in bytes. No site record holds how often it runs (a loop's
 *  depth, its proved trips), so this reads the bodies of the calling functions. */
const loopReach = (callSites) => {
  const bodies = new Set()
  for (const cs of callSites) if (cs.callerFunc?.body) bodies.add(cs.callerFunc.body)
  const inLoop = loopCalls([...bodies]), calledInLoop = new Set()
  for (const cs of callSites) if (inLoop.has(cs.node)) calledInLoop.add(cs.callee)
  return (cs) => inLoop.has(cs.node) || calledInLoop.has(cs.callerFunc?.name)
}

/** Each site's value kind at position `k` where the resolved sites carry exactly
 *  two kinds, neither a typed array (specializeBimorphicTyped's, an ABI change);
 *  null otherwise. A site the summary does not resolve has none. */
const kindSplit = (sites, k) => {
  const counts = new Map()
  const facts = sites.map(site => {
    if (k >= site.argList.length) return null
    const kind = siteVal(site, k)
    if (kind == null) return null
    counts.set(kind, (counts.get(kind) || 0) + 1)
    return kind
  })
  return counts.size === 2 && !counts.has(VAL.TYPED) ? facts : null
}

/** Each site's fact at position `k` where the join holds a Number that may be
 *  undefined or null and sites a loop runs (`loopReach`) pass a present Number: the kind at
 *  a site that proves it, none at any other (the original's). Only a Number: a
 *  record's or an array's facts beside presence (its schema, its constructor) are
 *  seeded where the join is present (narrow/index.js seedParamKinds), and a pin
 *  here would leave them unseeded.
 *  A site whose call's result is stored back into the name it passes (`z = ldexp(z, n)`,
 *  `fed`) takes the copy on trust: what the name may hold joins what the original
 *  returns, a value the original's other sites may leave undefined, so it proves
 *  presence only once it calls the copy. `trusted` collects those sites; the summary
 *  of the program with the copies decides them (confirmFedSites). */
const presenceSplit = (r, sites, k, reached, fed, trusted) => {
  if (ctx.transform.optimize?.presenceClones === false) return null
  if ((r.val ?? r.presentVal) !== VAL.NUMBER || !(r.mayBeUndefined || r.nullable)) return null
  // (the summary is asked of every site only where a site a loop runs proves it: each ask reads a scope's kinds)
  const proves = (site) => k < site.argList.length && sitePresent(site, k) && siteVal(site, k) === VAL.NUMBER
  const takes = (site) => proves(site) ||
    (fed(site, k) && valBesidePresence(siteView(site).kindOfExpr(site.argList[k])) === VAL.NUMBER && (trusted.add(site), true))
  if (!sites.some(site => reached(site) && takes(site))) return null
  return sites.map(site => takes(site) ? VAL.NUMBER : null)
}

/** Whether a site's call is the value assigned to the name it passes at `k`
 *  (`z = f(z, n)`): its result feeds its own argument. The assignments of each
 *  caller are read once (`fedBy`: call node → the name its value is assigned). */
const fedSites = () => {
  const byCaller = new Map()
  return (site, k) => {
    const name = site.argList[k], caller = site.callerFunc
    if (typeof name !== 'string' || !caller?.body || site.synthetic) return false
    let fedBy = byCaller.get(caller)
    if (!fedBy) {
      byCaller.set(caller, fedBy = new Map())
      const stack = [caller.body]
      while (stack.length) {
        const n = stack.pop()
        if (!Array.isArray(n)) continue
        if (n[0] === '=' && typeof n[1] === 'string' && Array.isArray(n[2]) && n[2][0] === '()') fedBy.set(n[2], n[1])
        for (let i = 1; i < n.length; i++) stack.push(n[i])
      }
    }
    return fedBy.get(site.node) === name
  }
}

/** The sites a presence copy took on trust (presenceSplit's `fed`), each given back
 *  to its original where the summary of the program with the copies does not prove
 *  every pinned argument it passes a present Number. A site called the copy only
 *  where that summary's join, which reads the copy's result where the name is fed,
 *  proves it: by induction over the site's calls, the name then holds a present
 *  Number at each. Whether any went back: the summary is then stale, and a site
 *  given back may unprove another, so the caller asks again until none goes back. */
export function confirmFedSites(trusted) {
  const back = new Set()
  for (const t of trusted) {
    if (t.back) continue
    let ok = true
    for (const k of t.ks) if (!(sitePresent(t.site, k) && siteVal(t.site, k) === VAL.NUMBER)) ok = false
    if (ok) continue
    t.site.node[1] = t.origin.name
    t.site.callee = t.origin.name
    t.back = true
    back.add(t.site.callerFunc?.body)
  }
  if (back.size) invalidateBodies(back)
  return back.size > 0
}

// A presence copy is a callee's body made again for its hot sites: bounded as the
// inliner bounds what a site in a loop duplicates (plan/inline.js, two bodies of 200 nodes).
const PRESENCE_BODY = 400

const pinKind = (kind) => (r) => { r.val = kind; joinKinds(r, 'possibleKinds', [kind]) }
// The kind beside no undefined and no null: what every site the copy takes passes.
const pinPresent = (kind) => (r) => {
  r.val = kind; r.nullable = false; r.mayBeUndefined = false; r.presence = 'present'; r.presentVal = undefined
  joinKinds(r, 'possibleKinds', [kind])
}

/** A variant calls what its origin calls, from its own body: those calls join the
 *  census, so the rule applied again reads what the variant passes its callees
 *  (param-abi.js mintKindVariants does the same for a boundary's variants). */
const recordOwnSites = (origin, clone, callSites) => {
  const twin = twinNodes(origin.body, clone.body), at = (n) => twin.get(n) ?? n
  for (const cs of callSites.filter(c => c.callerFunc === origin && twin.has(c.node))) {
    const site = { callee: cs.callee, argList: cs.argList.map(at), callerFunc: clone, node: at(cs.node), arrow: cs.arrow ? at(cs.arrow) : cs.arrow }
    if (cs.synthetic) site.synthetic = true
    callSites.push(site)
  }
}

/**
 * Phase: bimorphic typed-array param specialization.
 *
 * For each non-exported user function with a typed-array param that F/G-phase
 * left bimorphic (paramReps[name][k].typedCtor === null because two or more call sites
 * disagreed on the elem-ctor — e.g. `sum(f64)` and `sum(i32)`), clone the
 * function once per concrete ctor seen at the call sites, narrow each clone's
 * sig.params[k] to a monomorphic typed pointer ABI (type='i32', ptrKind=TYPED,
 * ptrAux=ctor's aux), and rewrite the call AST nodes to dispatch to the right
 * clone. The original survives as a fallback for any non-static call sites
 * (e.g. inside arrow bodies); treeshake removes it if every site got rewritten.
 *
 * Why this matters: without specialization, `arr[i]` inside `sum` falls into
 * the runtime `__typed_idx` path on every iteration — V8 can't inline a wasm
 * call dominated by a switch on elem type. After specialization, each clone's
 * `arr[i]` lowers to a direct `f64.load` (or `i32.load + f64.convert`) with
 * the elem-ctor known at compile time. On poly bench this is the difference
 * between ~5 ms and matching AS at ~1 ms.
 *
 * Safety mirrors G-phase: skip exported, raw, value-used, defaulted, rest, or
 * already-i32 params. Bounded by MAX_CLONES_PER_FN to guard against polymorphic
 * blow-up (≥5 distinct ctors at one site → no specialization).
 */
export function specializeBimorphicTyped(programFacts) {
  const { callSites, paramReps } = programFacts
  const addressTaken = programFacts.programIndex.addressTaken
  const MAX_CLONES_PER_FN = 4

  // Per-callee static-call-site index. Built once; cheap.
  const sitesByCallee = new Map()
  for (const cs of callSites) {
    const list = sitesByCallee.get(cs.callee)
    if (list) list.push(cs); else sitesByCallee.set(cs.callee, [cs])
  }

  // Snapshot ctx.funcs.list — we'll be appending clones during the loop.
  const originals = ctx.funcs.list.slice()
  for (const func of originals) {
    if (isExported(func) || func.raw || addressTaken.has(func.name)) continue
    if (!func.body) continue
    if (func.rest) continue
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const sites = sitesByCallee.get(func.name)
    if (!sites || sites.length < 2) continue

    // Find sticky-bimorphic typed-param positions left by F-phase.
    const bimorphic = []
    for (let k = 0; k < func.sig.params.length; k++) {
      const r = reps.get(k)
      if (!r || r.val !== VAL.TYPED || r.typedCtor !== null) continue
      const p = func.sig.params[k]
      if (p.type === 'i32') continue
      if (func.defaults?.[p.name] != null || isReassigned(frameNode(func), p.name)) continue
      bimorphic.push(k)
    }
    if (bimorphic.length === 0) continue

    // For each site, infer the ctor combination across bimorphic positions.
    // Abort if any site has unknown ctor at any bimorphic position — we can't
    // route that call to a specific clone without it.
    const siteCombos = []
    let abort = false
    for (const site of sites) {
      const combo = []
      for (const k of bimorphic) {
        if (k >= site.argList.length) { abort = true; break }
        const c = siteTypedCtor(site, k)
        if (c == null || typedElemAux(c) == null) { abort = true; break }
        combo.push(c)
      }
      if (abort) break
      siteCombos.push(combo)
    }
    if (abort) continue

    // Distinct combos seen across call sites.
    const distinct = new Map()
    for (const combo of siteCombos) {
      const key = combo.join('|')
      if (!distinct.has(key)) distinct.set(key, combo)
    }
    if (distinct.size < 2) continue          // F-phase already mono — nothing to do
    if (distinct.size > MAX_CLONES_PER_FN) continue  // polymorphic blow-up

    // Build one clone per distinct combo, retargeting only the sites whose
    // own combo matches it.
    for (const [dkey, cmb] of distinct) {
      // NB: this loop variable must NOT reuse the name `combo` (declared twice above, at the
      // site loop and the distinct-building loop). The self-host miscompiles a for-of loop
      // variable whose name collides with an earlier block-scoped declaration — it aliases the
      // prior binding instead of rebinding per iteration, so `combo` would stay stuck at the
      // last site's ctor and every clone would get the same (wrong) element type → silent
      // garbage. A unique name gets a clean per-iteration binding.
      const suffix = cmb.map(c => c.replace(/^new\./, '').replace(/\./g, '_')).join('$')

      // Build cloneSig with clean, fully-formed object literals — never by spreading a
      // live object and then overriding/extending its keys. A MULTI-prop spread of a
      // member-access source (`{ ...func.sig, params, results }`) takes the static
      // allKnown OBJECT-merge path, which trusts func.sig's COMPILE-TIME schema; sig
      // objects are polymorphic (some carry result/ptrKind/unsignedResult), so that
      // schema can be a subset of the runtime shape and the slot-copy then faults a
      // later `sig.params` read out of bounds in the self-host. (The single-unknown
      // `{ ...x }` clone is fixed at the root — __obj_clone — but the allKnown merge
      // path is a separate hazard.) Constructing each param with its pointer ABI baked
      // in sidesteps it; output is unchanged on the host.
      const cloneSig = {
        params: func.sig.params.map((p, idx) => {
          const bi = bimorphic.indexOf(idx)
          return bi < 0
            ? { ...p }
            : { name: p.name, type: 'i32', ptrKind: VAL.TYPED, ptrAux: typedElemAux(cmb[bi]) }
        }),
        results: [...func.sig.results],
      }

      // Mirror per-param reps under the clone's name with mono ctors at bimorphic
      // positions. emitFunc's preseed reads typedCtor → seeds typedElem map →
      // `arr[i]` lowers to direct typed load. cloneRep is a true clone, so
      // pinning typedCtor on it leaves the source rep untouched (__obj_clone).
      materializeVariant({
        origin: func, name: `${func.name}$${suffix}`, kind: 'typed-ctor', sig: cloneSig, paramReps,
        factOverrides: bimorphic.map((k, i) => ({
          k, patch: r => { r.typedCtor = cmb[i]; r.val = VAL.TYPED; joinKinds(r, 'possibleKinds', [VAL.TYPED]) },
        })),
        eligibleSites: sites.filter((_, i) => siteCombos[i].join('|') === dkey),
        fallback: func,
      })
    }
  }

  if (DBG_INVARIANTS) assertValKindConsistent(paramReps)
}

/**
 * Phase: a copy of a function for the facts a group of its call sites proves
 * beyond the join of all of them. One rule over a parameter's fact (its value
 * kind beside its presence): a site whose argument's fact is stronger than the
 * join at every pinned position calls the copy for its combination of facts,
 * and every other site keeps the original, which never changes. It is the
 * general-kind sibling of specializeBimorphicTyped, which splits the
 * `typedCtor` sub-lattice and changes the ABI; this changes no ABI, only the
 * facts paramReps holds (`val` is a dispatch hint everywhere in emit, gated
 * apart from the ptrKind/type fields an ABI reads).
 *
 * The facts it splits on:
 *   - a kind split: `r.val === null`, the sites resolving to exactly two value
 *     kinds (neither TYPED). Every resolved site is stronger than the join, so
 *     each combination of kinds gets a copy: a method given a number here and
 *     an object there (three.js `setPosition(x, y, z)`) is two functions, each
 *     of one kind, and the union does not spread into what it writes.
 *   - a presence split: a Number that may be undefined or null, where sites a
 *     loop runs pass a present Number (`presenceSplit`, `loopReach`). Those sites call one
 *     copy whose parameter is a Number and nothing else: its `x !== x` is a NaN
 *     test, its arithmetic converts no undefined, and its result, a Number
 *     where it returns its parameter, reaches its callers so (the plan reads it
 *     from the next summary, narrow/results.js seedVariantResultKinds). A
 *     library's leaf (stdlib's `ldexp`) called from a hot path with Numbers and
 *     from a cold one with elements of a plain array is the shape. One copy a
 *     function: a later round's proving sites join it (`key`), and a copy is
 *     not split again on presence.
 * A kind split and a presence split on one function: the kind split alone, as
 * before (a site weak at the presence position would lose its kind's copy).
 *
 * What it buys is read from the body, never from a name: a position whose only
 * reads hand the parameter to user functions unchanged is no split (a copy
 * buys nothing there; the callee is split in turn, the rule applied again on
 * the summary that sees the copy, plan/index.js). A copy records the calls its
 * body makes (`recordOwnSites`) for that next round.
 *
 * Soundness. A site calls a copy only where the summary proves the copy's facts
 * of its argument, read in the scope the site runs in (`siteView`: its closure's,
 * else its caller's): `valOfExpr` for the kind, `mayBeNullishExpr` false for
 * presence, the query the emitter's own tests read. Moving sites to a copy only
 * narrows the join each body's parameters take, so no result and no argument
 * any site passes widens: a site that proved the facts still does under the
 * summary that sees the copy. Exported and address-taken functions are not
 * split: a call from the host or through a closure value has no site here and
 * reaches the original, as does any site the summary does not resolve.
 *
 * Applied again (`again`), it takes presence alone: a kind split weighs nothing
 * of what it copies (stdlib-special's ibetaImp, 3576 nodes, a copy per kind),
 * and applied to the callees of its own copies it would copy those too (their
 * igammaFinal, 2370 nodes), where a presence copy is bounded (`PRESENCE_BODY`).
 *
 * Returns the presence copies it made, whose results and calls the next summary
 * reads: a solve of the whole program, so only where such a copy exists (a kind
 * copy keeps its origin's result, as it did before, and asks none).
 */
export function specializeValKindDichotomy(programFacts, again = false) {
  const { callSites, paramReps } = programFacts
  const addressTaken = programFacts.programIndex.addressTaken

  const sitesByCallee = new Map()
  for (const cs of callSites) {
    const list = sitesByCallee.get(cs.callee)
    if (list) list.push(cs); else sitesByCallee.set(cs.callee, [cs])
  }
  const reached = loopReach(callSites), fed = fedSites()
  // the copies made, and (`fed`) the sites given one on trust, for confirmFedSites
  const made = []
  made.fed = []

  const originals = ctx.funcs.list.slice()
  for (const func of originals) {
    if (isExported(func) || func.raw || addressTaken.has(func.name)) continue
    if (!func.body) continue
    if (func.rest) continue
    const reps = paramReps.get(func.name)
    if (!reps) continue
    const sites = sitesByCallee.get(func.name)
    if (!sites || sites.length < 2) continue

    // Every split position of the function first, then one copy per
    // combination across all of them: one copy per position would fight over
    // the same sites' `node[1]`, each rewrite discarding an earlier one's.
    const pins = []            // { k, present, facts }: facts parallel to `sites`
    const trusted = new Set()  // sites a presence position takes on trust (presenceSplit)
    let uses, size
    for (let k = 0; k < func.sig.params.length; k++) {
      const r = reps.get(k)
      if (!r) continue
      const p = func.sig.params[k]
      if (p.type !== 'f64' || p.ptrKind != null) continue  // already narrowed away from the generic box: nothing to add
      if (func.defaults?.[p.name] != null) continue
      const present = r.val !== null
      const facts = !present ? (again ? null : kindSplit(sites, k))
        : func.factsOf || (size ??= nodeSize(func.body)) > PRESENCE_BODY ? null : presenceSplit(r, sites, k, reached, fed, trusted)
      if (!facts) continue
      // Forwarding to unchanged user callees consumes the same ABI in either
      // body. A copy buys nothing there. Builtins, receiver operations, returns
      // and other uses can consume the pinned fact; keep those candidates.
      uses ||= scanBindingUses(frameNode(func), new Set(func.sig.params.map(p => p.name)))
      const reads = uses.get(p.name)?.[BINDING_USE_USES]
      if (!reads?.some(u => u[BINDING_USE_KIND] !== USE.CALL_ARG || !ctx.funcs.map.get(u[BINDING_USE_CALLEE])?.body)) continue
      pins.push({ k, present, facts })
    }
    const kinds = pins.filter(pin => !pin.present)
    const kept = kinds.length ? kinds : pins
    if (!kept.length) continue

    // One copy per combination of facts the sites carry at the pinned positions
    // (two kind positions of two kinds each: up to four; presence alone: one),
    // called by exactly the sites carrying it. A site with no fact at a pinned
    // position keeps calling the original. No `sig` override: the ABI stays.
    const combos = new Map()   // facts joined → { facts, sites }
    sites.forEach((site, si) => {
      const facts = kept.map(pin => pin.facts[si])
      if (facts.some(f => f == null)) return
      const key = facts.join('$')
      let c = combos.get(key)
      if (!c) combos.set(key, c = { facts, sites: [] })
      c.sites.push(site)
    })
    for (const { facts, sites: eligibleSites } of combos.values()) {
      const name = kinds.length ? `${func.name}$${facts.join('$')}` : `${func.name}$present`
      // a later round's sites join the copy an earlier round made for the same facts (`key`)
      const reused = ctx.funcs.map.get(name)?.factsOf === func.name
      const clone = materializeVariant({
        origin: func, key: reused ? name : undefined, name, kind: kinds.length ? 'val-kind' : 'presence', paramReps,
        factOverrides: kept.map((pin, pi) => ({ k: pin.k, patch: pin.present ? pinPresent(facts[pi]) : pinKind(facts[pi]) })),
        eligibleSites, fallback: func,
      })
      if (!kinds.length) for (const site of eligibleSites) if (trusted.has(site)) made.fed.push({ site, origin: func, ks: kept.map(pin => pin.k) })
      // (sites moved to a copy the summary already holds: the program changed under the same functions)
      if (reused) { getFactStore().revision++; continue }
      clone.factsOf = func.name
      recordOwnSites(func, clone, callSites)
      if (!kinds.length) made.push(clone)
      if (typeof process !== 'undefined' && process.env?.JZ_DBG_VALKIND)
        console.error('[valkind-clone]', func.name, '->', clone.name, JSON.stringify(facts), nodeSize(func.body))
    }
  }

  if (DBG_INVARIANTS) assertValKindConsistent(paramReps)
  return made
}

/** Module-scope ITERATIVE call-site walk for specializeUnionCursorParams —
 *  capture-free worklist, never recursive (a nested self-recursive closure
 *  mutating captured state is the exact shape the self-hosted kernel's
 *  closure ABI miscompiles — the dictWalk* lesson). */
function collectUnionSites(body, callerFunc, candidateNames, sitesByCallee) {
  const stack = [body]
  while (stack.length) {
    const n = stack.pop()
    if (!Array.isArray(n)) continue
    if (n[0] === '()' && typeof n[1] === 'string' && candidateNames.has(n[1])) {
      const argList = n[2] == null ? [] : (Array.isArray(n[2]) && n[2][0] === ',') ? n[2].slice(1) : [n[2]]
      // Shape-identical to program-facts' callSites entries — shares their
      // schema instead of minting a new one. (Episode 3's hard "schema-identity
      // contract" is retired: prepare's binding census now bars cross-function
      // name collisions from the vars channel, so a differently-shaped literal
      // is no longer a correctness hazard — matching the shape is just schema-
      // table hygiene.)
      const site = { callee: n[1], argList, callerFunc, node: n }
      const list = sitesByCallee.get(n[1])
      if (list) list.push(site); else sitesByCallee.set(n[1], [site])
    }
    for (let i = 1; i < n.length; i++) stack.push(n[i])
  }
}

/** Carrier-specialized union-cursor clones (audit decision 2): a function
 *  whose params are VERIFIED union cursors (unionInlinePass's grammar walk
 *  + registry) gets a `$union` sibling whose cursor params are RAW I32
 *  packed-cell addresses (type 'i32', ptrKind OBJECT — PTR.OBJECT never
 *  forwards, so the address is call-stable). The clone body rides the
 *  EXISTING local-cursor emit path (readVar's rep.ptrKind +
 *  inlineUnionCursors branch → packed i32 loads, ZERO unbox); every
 *  sanctioned callsite (`measure(rows[i])`) rewrites to the clone and passes
 *  the raw address — no NaN-box crosses the call. The f64 original keeps the
 *  generic body for any caller specialization can't see.
 *  Runs AFTER unionInlinePass (registry + verified cursors settled),
 *  BEFORE emitFuncs. Sites are collected FRESH over the current AST
 *  (programFacts.callSites is stale at this phase — plan's loop rewrites
 *  clone body nodes). KERNEL-SAFE STYLE throughout: plain loops (no nested
 *  predicate arrows), manual Map copies — INVARIANT: this function is
 *  compiled INTO the self-host kernel, so a non-kernel-safe form breaks the
 *  kernel by mere presence, regardless of whether it's ever called.
 */
export function specializeUnionCursorParams(programFacts) {
  const clones = []
  const cursorsBySig = ctx.schema.inlineUnionCursors
  if (!cursorsBySig?.size) return clones
  const { paramReps } = programFacts
  const addressTaken = programFacts.programIndex.addressTaken
  const candidateNames = new Set()
  for (const func of ctx.funcs.list)
    if (!func.raw && func.sig && cursorsBySig.get(func.sig)?.size) candidateNames.add(func.name)
  const sitesByCallee = new Map()
  for (const func of ctx.funcs.list) if (!func.raw && func.body)
    collectUnionSites(func.body, func, candidateNames, sitesByCallee)
  const originals = ctx.funcs.list.slice()
  for (const func of originals) {
    if (isExported(func) || func.raw || func.rest || !func.body || addressTaken.has(func.name)) continue
    const cursors = cursorsBySig.get(func.sig)
    if (!cursors?.size) continue
    const idxs = []
    for (let k = 0; k < func.sig.params.length; k++) {
      const p = func.sig.params[k]
      if (p.type !== 'i32' && p.ptrKind == null && cursors.has(p.name) && func.defaults?.[p.name] == null)
        idxs.push(k)
    }
    if (!idxs.length) continue
    const sites = sitesByCallee.get(func.name)
    if (!sites?.length) continue
    // Every static site must pass an element of a REGISTERED union array of
    // the CALLING function whose key matches the callee's cursor registration
    // — explicit carrier PROVENANCE, not shape-matching. Fail closed.
    let ok = true
    for (let si = 0; si < sites.length && ok; si++) {
      for (let ii = 0; ii < idxs.length && ok; ii++) {
        const k = idxs[ii]
        const a = sites[si].argList[k]
        if (!(Array.isArray(a) && a[0] === '[]' && typeof a[1] === 'string' &&
          ctx.schema.inlineUnionArrays?.get(sites[si].callerFunc?.sig)?.get(a[1]) === cursors.get(func.sig.params[k].name)))
          ok = false
      }
    }
    if (!ok) continue
    // Same contract: match specializeBimorphicTyped's param-literal shape
    // ({ name, type, ptrKind, ptrAux } — ptrAux null behaves as absent).
    const cloneSig = {
      params: func.sig.params.map((p, k) =>
        idxs.includes(k) ? { name: p.name, type: 'i32', ptrKind: VAL.OBJECT, ptrAux: null } : { ...p }),
      results: [...func.sig.results],
    }
    const clone = materializeVariant({
      origin: func, name: `${func.name}$union`, kind: 'union-cursor', sig: cloneSig,
      paramReps, eligibleSites: sites, fallback: func,
    })
    clones.push(clone)

    const cloneCursors = new Map()
    for (const [cn, ck] of cursors) cloneCursors.set(cn, ck)
    cursorsBySig.set(clone.sig, cloneCursors)
  }
  return clones
}

/**
 * Speculative typed-param specialization — the GUARDED sibling of
 * specializeBimorphicTyped, for params whose args can never be statically
 * PROVEN typed: plan objects through Map caches, nullable module-let memos,
 * returned-object fields — the fftplan/provenance shape-class, where the
 * receiver's schema is unknowable but every value that ever reaches the call
 * is, in practice, the same typed array.
 *
 * When every static call site's arg at a position carries the SAME ctor as
 * evidence — the summary's proven constructor, or the program-wide write-gated slot
 * census for a bare field read (ctx.schema.slotTypedCtorByProp, the
 * guardedSlotOf contract) — clone the callee with those params typed
 * (identical machinery to the bimorphic clones) and record it in
 * ctx.types.specFns. Emit rewrites every static direct call into
 *
 *   tags-all-match? call $f$spec(raw offsets…) : call $f(boxes…)
 *
 * (emitSpeculativeCall) — one masked NaN-box compare per speculated arg per
 * CALL, amortized over the callee's loops. A nullish / other-kind / view
 * value simply falls to the original call unchanged, so speculation can only
 * ever be as fast, never wrong; the original function stays for indirect and
 * boundary callers. Gate on a loop in the body: the win is per-ELEMENT
 * access, so guarding loop-free leaf calls only spends the compare.
 *
 * Evidence is a recursive WEAK lattice (soundness never depends on it — the
 * runtime guard does; evidence only decides where speculating is worth it):
 *   - the summary's proven constructor at the site (strong)
 *   - `x.prop` → program-wide write-gated slot census (slotTypedCtorByProp)
 *   - a name → its single `=` binding's init, chased recursively
 *   - a name that is an ENCLOSING ARROW's param → meet over the arrow's own
 *     call sites at that position (the `edge(wre, wim)` harness shape: the
 *     kernel call sits inside a local arrow whose args carry the evidence)
 *   - `f(...)` → the summary's typed result payload; nullish returns fail
 *     the runtime guard, so they do not erase the constructor evidence.
 */
export function speculateTypedParams(programFacts, ast) {
  const { callSites, paramReps } = programFacts
  if (!ctx.schema.slotTypedCtorByProp) return

  const sitesByCallee = new Map()
  for (const cs of callSites) {
    const list = sitesByCallee.get(cs.callee)
    if (list) list.push(cs); else sitesByCallee.set(cs.callee, [cs])
  }
  const hasLoop = (n) => Array.isArray(n)
    && (n[0] === 'for' || n[0] === 'while' || n.some((c, i) => i > 0 && hasLoop(c)))

  // ---- weak evidence engine (see doc above) ----
  const DBG2 = typeof process !== 'undefined' && !!process.env?.JZ_DBG_SPEC
  const MAX_DEPTH = 6
  const bodyOf = (callerFunc) => callerFunc ? callerFunc.body : ast

  // What a name of a body comes to, read once a body (no step here rewrites one): the arrow each call and
  // assignment stands in, an arrow's own by the arrow (`within`), the name each is bound to, a name's calls,
  // its last `=` and the count of its writes.
  const readings = new Map()
  const readingOf = (body) => {
    let r = readings.get(body)
    if (r) return r
    readings.set(body, r = { within: new Map(), bound: new Map(), calls: new Map(), writes: new Map() })
    const walk = (n, arrow) => {
      const op = n[0], name = typeof n[1] === 'string' ? n[1] : null
      if ((op === '()' || op === '=' || op === '=>') && !r.within.has(n)) r.within.set(n, arrow)
      if (name !== null) {
        if (op === '()') { const list = r.calls.get(name); if (list) list.push(n); else r.calls.set(name, [n]) }
        else if (MUTATE_OPS.has(op)) {
          let w = r.writes.get(name)
          if (!w) r.writes.set(name, w = { decl: null, count: 0 })
          w.count++
          if (op === '=') {
            w.decl = n
            if (Array.isArray(n[2]) && n[2][0] === '=>' && !r.bound.has(n[2])) r.bound.set(n[2], name)
          }
        }
      }
      const inner = op === '=>' ? n : arrow
      for (let i = 1; i < n.length; i++) if (Array.isArray(n[i])) walk(n[i], inner)
    }
    if (Array.isArray(body)) walk(body, null)
    return r
  }

  function evidenceOfArg(arg, callerFunc, siteNode, depth, seen) {
    const r = evidenceOfArgInner(arg, callerFunc, siteNode, depth, seen)
    if (DBG2) console.error('[evid=]', JSON.stringify(arg)?.slice(0, 50), '→', r)
    return r
  }
  function evidenceOfArgInner(arg, callerFunc, siteNode, depth, seen) {
    if (arg == null || depth > MAX_DEPTH) return null
    const proven = ctx.summary.at(callerFunc?.sig).typedCtorOfExpr(arg)
    if (proven) return proven
    if (Array.isArray(arg)) {
      if (arg[0] === '.' && typeof arg[2] === 'string') return ctx.schema.slotTypedCtorByProp(arg[2])
      if (arg[0] === '()' && typeof arg[1] === 'string' && ctx.funcs.map.has(arg[1]))
        return ctx.summary.at(callerFunc?.sig).typedPayloadCtorOfExpr(arg)
      return typedElemCtor(arg)
    }
    if (typeof arg !== 'string') return null
    // Cycle guard is PATH-local: the key backtracks on exit (a name legitimately
    // recurs across sibling meet branches — e.g. duplicated call sites after
    // lambda inlining — and must resolve fresh in each).
    const key = (callerFunc?.name || '') + '|' + arg
    if (seen.has(key)) return null
    seen.add(key)
    try {
      return resolveName()
    } finally { seen.delete(key) }

    function resolveName() {
    const body = bodyOf(callerFunc)
    if (!body) return null
    const r = readingOf(body)
    // Enclosing-arrow param? Meet the arrow's own call sites at that position.
    for (let arrow = siteNode && r.within.get(siteNode); arrow; arrow = r.within.get(arrow)) {
      const names = extractParams(arrow[1]).map(p => classifyParam(p)).filter(c => c[PARAM_KIND] === 'plain').map(c => c[PARAM_NAME])
      const j = names.indexOf(arg)
      if (j < 0) continue
      // The binding name of this arrow (`const edge = (…) => …`), then its calls.
      const calls = r.calls.get(r.bound.get(arrow))
      if (!calls) return null
      let ctor = null
      for (const cn of calls) {
        const list = cn[2] == null ? [] : (Array.isArray(cn[2]) && cn[2][0] === ',') ? cn[2].slice(1) : [cn[2]]
        const c = evidenceOfArg(list[j], callerFunc, cn, depth + 1, seen)
        if (!c || (ctor && c !== ctor)) return null
        ctor = c
      }
      return ctor
    }
    // Single-`=` local binding: chase its init. More than one write → too
    // murky to be worth the guard.
    const w = r.writes.get(arg)
    if (!w?.decl || w.count !== 1) return null
    const { decl } = w
    return evidenceOfArg(decl[2], callerFunc, decl, depth + 1, seen)
    }
  }

  const DBG = typeof process !== 'undefined' && !!process.env?.JZ_DBG_SPEC
  const originals = ctx.funcs.list.slice()
  for (const func of originals) {
    if (func.raw || func.rest || !func.body) continue
    if (func.sig?.results?.length !== 1) continue
    const sites = sitesByCallee.get(func.name)
    if (!sites?.length) { if (DBG) console.error('[spec]', func.name, 'no sites'); continue }
    if (!hasLoop(func.body)) continue

    // Candidate positions: still a dyn f64 box after F-phase/bimorphic (no
    // pointer ABI, not numeric-narrowed), no default (undefined must reach it).
    const reps = paramReps.get(func.name)
    const candidates = []
    for (let k = 0; k < func.sig.params.length; k++) {
      const p = func.sig.params[k]
      if (p.type !== 'f64' || p.ptrKind != null) continue
      if (func.defaults?.[p.name] != null) continue
      const r = reps?.get(k)
      if (r && (r.val != null && r.val !== VAL.TYPED)) continue
      candidates.push(k)
    }
    if (!candidates.length) continue

    // Evidence meet across sites per position. A site WITHOUT evidence is
    // NEUTRAL — its calls just miss the guard at runtime and take the
    // original (a plain-array or debug caller must not veto the hot sites'
    // win). Only CONFLICTING evidence (two different ctors) kills the
    // position — a guard can only test one kind.
    const specs = []
    for (const k of candidates) {
      let ctor = null, dead = false
      for (const site of sites) {
        const arg = site.argList[k]
        if (arg == null) continue
        const c = evidenceOfArg(arg, site.callerFunc, site.node, 0, new Set())
        if (DBG) console.error('[spec]', func.name, 'k=' + k, JSON.stringify(arg)?.slice(0, 60), 'c=' + c)
        if (c == null) continue
        if (ctor && c !== ctor) { dead = true; break }
        ctor = c
      }
      if (dead || !ctor || !keepsCtor(func, func.sig.params[k].name, ctor)) continue
      const aux = typedElemAux(ctor)
      if (aux == null) continue
      specs.push({ k, ctor, aux })
    }
    if (!specs.length) continue

    const specAt = new Map(specs.map(s => [s.k, s]))
    const cloneSig = {
      params: func.sig.params.map((p, idx) => {
        const s = specAt.get(idx)
        return s ? { name: p.name, type: 'i32', ptrKind: VAL.TYPED, ptrAux: s.aux } : { ...p }
      }),
      results: [...func.sig.results],
    }
    // No eligibleSites: unlike the other four paths, dispatch here is a
    // runtime-guarded call inserted at EMIT time (emitSpeculativeCall, off
    // ctx.types.specFns) — a genuinely unique step this analysis keeps as
    // its own policy rather than a static call-edge retarget.
    const clone = materializeVariant({
      origin: func, name: `${func.name}$spec`, kind: 'typed-guard', sig: cloneSig, paramReps,
      factOverrides: specs.map(s => ({
        k: s.k,
        patch: r => { r.typedCtor = s.ctor; r.val = VAL.TYPED; joinKinds(r, 'possibleKinds', [VAL.TYPED]) },
      })),
      eligibleSites: [], fallback: func,
    })

    ;(ctx.types.specFns ||= new Map()).set(func.name, { clone: clone.name, guards: specs.map(s => ({ k: s.k, aux: s.aux })) })
  }

  if (DBG_INVARIANTS) assertValKindConsistent(paramReps)
}
