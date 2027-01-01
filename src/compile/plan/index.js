/**
 * Pre-emit compile planning: bridges prepare (AST shape) and emit (wasm bytes).
 *
 * # Stage contract
 *   IN:  populated `ctx` from prepare.js (functions, schemas, scopes, modules)
 *        plus the prepared AST.
 *   OUT: returns a `programFacts` object; mutates `ctx` so each function has
 *        narrowed signatures, finalized global reps, and per-call decisions.
 *
 * # Pipeline (top-level `plan(ast)`)
 *   1. unboxConstTypedGlobals — finalize global storage. (Global value facts
 *      themselves are seeded by prepare via `infer.recordGlobalRep`.)
 *   2. collectProgramFacts — sweep arrow bodies for typed-elem usage, key sets,
 *      loop depth, control-transfer shapes; rerun if hot inlining changes the AST.
 *   3. resolveClosureWidth: settle layout decisions.
 *   4. Whole-program narrowing (skipped on simple programs):
 *        - narrowSignatures — pick a specialization per function from call sites
 *        - specializeBimorphicTyped — split typed-elem hot paths into two variants
 *          when callers diverge between two ctors
 *        - specializeValKindDichotomy — clone+pin a param's VAL kind when call
 *          sites landslide-disagree (≥90% one kind), fallback stays generic
 *        - refineDynKeys — tighten dynamic property-key sets
 *
 * No bytes are emitted here; emit.js consumes the planned ctx + programFacts.
 *
 * @module plan
 */

import { ctx, checkpointed, eachChecked, getFactStore } from '../../ctx.js'
import { clearBodyFacts } from '../analyze.js'
import { checkStaticCopies } from '../analyze/func-namespaces.js'
import {
  collectProgramFacts, analyzeSchemaSlotIntCertain, collectSlotWriteHazards, analyzeParamNeverGrown,
  synthesizeComputedDispatchCallSites, synthesizeMemberDispatchCallSites, readonlyParamReps, freezeCallSites,
  assertProgramFactsShape,
} from '../program-facts.js'
import { seedBigints, settleBigints } from '../program-facts/bigints.js'
import { buildProgramIndex, releaseLiftedAddressTakenNames } from '../program-index.js'
import narrowSignatures, {
  specializeBimorphicTyped, specializeValKindDichotomy, confirmFedSites, speculateTypedParams, refineDynKeys,
  applyJsstringBoundaryCarrierStandalone, seedResultKinds, seedVariantResultKinds, seedVariantParamKinds,
  strictBoundaryTypeCheck, applyExportTypedArrayAbi, splitByListKinds, splitHostEntries, splitHostWorld, splitArrayKinds,
} from '../narrow.js'

import { optimizing } from './common.js'
import { adviseProgram } from './advise.js'
import { scanInplaceStores } from '../inplace-store.js'
import {
  moduleGlobalKinds, unboxConstTypedGlobals, inferModuleIntGlobals, moduleNumbers, dropUnreadGlobals, dropUnreachedStores,
  flattenFuncNamespaces, devirtGlobalCalls, devirtClassCalls, devirtHeldCalls, settleTestedReceivers,
  resolveClosureWidth, canSkipWholeProgramNarrowing,
  holdModuleNumbers, resolveHeldMethods, holdModuleRegexes,
} from './scope.js'
import { declareWrittenKeys } from './declare-written-keys.js'
import { indexArrayPatterns, splitMapPairs } from './index-array-patterns.js'
import { dropUnreached } from './unreached.js'
import { nameKeyedMembers, settleKeyedAccesses } from './keyed-members.js'
import { dropAbsentCalls } from '../emit/to-primitive.js'
import { copyMakers, joinCopies } from './maker-copies.js'
import { resetBindingUsesCache, resetMutationNamesCache } from '../analyze-scans.js'
import { declareUnseenKeys } from './declare-unseen-keys.js'
import { peelClampedStencil } from '../peel-stencil.js'
import { carryRecurrences, unrollRecurrences } from '../loop-recurrence.js'
import { versionIntegralLoops } from './integral-loops.js'
import { promoteModuleScalars } from './module-scalars.js'
import { holdAtoms } from './held-atoms.js'
import { strengthReduceLoopDivMod } from '../loop-divmod.js'
import { jamLoopItems } from '../loop-jam.js'
import { forwardConditions } from './forward-conditions.js'
import { wordParams } from './word-params.js'
import { unswitchLoops } from './unswitch-loops.js'
import { enterLoops } from './entered-loops.js'
import { reciprocalLoopDivisors } from './reciprocal-loops.js'
import { splitLoopKinds } from './kind-split.js'
import { versionByteReads } from './byte-reads.js'
import { unitCodes } from './unit-codes.js'
import { callChosenFunctions } from './chosen-calls.js'
import { specializeCalledArgs, splitByClosureArgs } from './called-args.js'
import { markReadBuffers } from './read-buffers.js'
import { hoistObjectReads } from './object-reads.js'
import { hoistSiteReceivers } from './site-receivers.js'
import { elementRunCandidates, guardElementRuns } from './element-runs.js'
import { promoteLoopFields, loopFieldCandidates } from './loop-fields.js'
import { joinExitTests, exitTestCandidates } from './exit-tests.js'
import { foldKindTests } from './fold-kind-tests.js'
import { viewGuardedTyped } from './guard-views.js'
import { inlineHotInternalCalls, inlineLocalLambdas, specializeFixedRestCalls } from './inline.js'
import { callNamedCallbacks, plainCallbacks } from './callbacks.js'
import { laneRecordParams } from './lanes.js'
import { splitCharScanLoops, splitArrayScanLoops } from './loops.js'
import { guardConstants, canonicalizeCountedLoops, settleLoopCounters, settleTallies, unitWalks, wordStarts } from './counted-loops.js'
import { scalarizeModuleScratch } from './scratch.js'
import { hoistLoopInvariants } from './loop-invariants.js'
import { resolveAliases, splitSplicedBindings } from './alias.js'
import { booleanWrites, numberBooleans } from './number-booleans.js'
import { propagateConstants } from './constants.js'
import {
  scalarizeFunctionTypedArrays, scalarizeFunctionArrayLiterals,
  promoteIntArrayLiterals, scalarizeFunctionObjectLiterals, analyzeParamDistinctness, analyzeFreshTypedGlobals,
} from './literals.js'

/** Plan the program: `summarize` returns the program summary (src/summary) of the AST as it stands, rebuilt only when the program changed.
 *
 *  The plan is one list of steps, run in order (ctx.js eachChecked). A step holds nothing once it is done: what one leaves
 *  another is the program's or the plan's own (the facts, whether a call was spliced). So the garbage of the steps, each
 *  summary a later one replaced among it, can go between two of them. Written as one body it stayed to the plan's end,
 *  1.5 GB of it in the compiler's compile of itself. */
export default function plan(ast, profiler, summarize) {
  // Per-pass timing under `plan:` — the plan stage is the compile pipeline's
  // multi-pass hot spot (each mutating pass triggers a whole-program fact
  // refresh), so the profile must show WHICH pass and refresh dominate.
  const t = profiler?.time ? (name, fn) => profiler.time(`plan:${name}`, () => checkpointed(fn)) : (_, fn) => checkpointed(fn)
  // AST-mutating pass: run timed; on change, re-sweep program facts (timed
  // separately — the refreshes are usually the cost, not the passes).
  // Fact freshness is OWNED HERE (stage-2 solver slice 1): mutating passes
  // report that they changed the AST (truthy return) and the driver marks the
  // fact store dirty; the store re-collects LAZILY at the next facts() READ.
  // Passes no longer trigger eager whole-program refreshes — back-to-back
  // mutations between reads collapse into ONE re-collect, and a pass cannot
  // forget to refresh (reading through facts() is the only access). Laziness
  // is scoped to the sweep window: after it, `programFacts` is materialized
  // once and ENRICHED in place (narrowSignatures settles paramReps into the
  // same object), so no later re-collect may discard those writes.
  let _facts = null, _dirty = true
  const facts = () => {
    if (_dirty) { _facts = t('collectFacts', () => collectProgramFacts(ast)); _dirty = false }
    return _facts
  }
  const rewritten = () => { _dirty = true; getFactStore().revision++ }
  const sweep = (name, pass) => {
    if (t(name, pass)) {
      rewritten()
      // A pass may edit an existing body. Identity-keyed scans belong to the
      // old tree even when a later pass never asks for whole-program facts.
      resetBindingUsesCache()
      resetMutationNamesCache()
      return true
    }
    return false
  }
  // The summary of the program as it stands; and a sweep whose bodies the steps after it read by their kinds.
  const look = () => { ctx.summary = summarize() }
  const resweep = (name, pass) => { if (sweep(name, pass)) look() }

  const optimized = optimizing()
  const constants = optimized && ctx.transform.optimize.constants === true
  const aliases = optimized && ctx.transform.optimize.aliases === true
  // Whether a call's body, or a lambda's, was spliced into its caller.
  let spliced = false, lambdas = false
  // Whether a do-while took a copy, whose names are new.
  let entered = false
  // A spliced call's seams are names for one value: each alias reads what it stands for.
  // A parameter the spliced body writes is bound to the literal the site passed:
  // read where it still holds it, the body's tests of it are decided.
  const joinSeams = () => {
    if (constants) sweep('propagateConstants', propagateConstants)
    if (aliases) sweep('resolveAliases', resolveAliases)
  }
  // The settled program's facts, and whether the plan is done with it.
  let programFacts = null, settled = false
  const typeExports = (open) => t('applyExportTypedArrayAbi', () => applyExportTypedArrayAbi(programFacts.paramReps, programFacts.callSites, programFacts.programIndex.addressTaken, open))

  const steps = [
    // A class's member under a key only the run knows is asked for by its name: what that reaches is part of the program.
    () => {
      const state = { made: [], typed: null }
      while (sweep('nameKeyedMembers', () => nameKeyedMembers(ast, state))) look()
    },
    // What nothing runs is no part of the program the steps below read, and a name that
    // holds null or a truth value for good is that literal where it is read.
    () => {
      t('dropAbsentCalls', dropAbsentCalls)
      const dropped = sweep('dropUnreached', () => dropUnreached(ast))
      if (sweep('holdAtoms', () => holdAtoms(ast)) || dropped) look()
    },
    // A class used for different things: a copy for each use, whose slots and results have one kind. A copy's own places
    // tell further classes apart, a round each; then the copies handed the same are one again.
    () => {
      if (ctx.transform.optimize?.copyMakers !== true) return
      let round = 0
      for (; round < 8 && sweep('copyMakers', () => copyMakers(ast)); round++) look()
      if (round === 0) return
      if (sweep('joinCopies', () => joinCopies(ast))) look()
      if (sweep('dropUnreached', () => dropUnreached(ast))) look()
    },
    () => t('seedBigints', () => seedBigints(ast)),
    // The module globals' kinds are the summary's, whole-program from the start:
    // a NUMBER global reaches inferModuleIntGlobals's candidacy below.
    () => t('moduleGlobalKinds', () => moduleGlobalKinds(ctx.summary)),
    () => t('unboxConstTypedGlobals', unboxConstTypedGlobals),
    () => sweep('inferModuleIntGlobals', () => inferModuleIntGlobals(ast)),
    // A test the summary decided folds with the arm it never takes. What that arm
    // passed on then joins no kind, which may decide further tests.
    () => sweep('foldKindTests', foldKindTests),
    // A call the sweeps below inline leaves no site for the boundary check after
    // narrowing; the sources' own call sites are checked here too.
    () => t('strictBoundaryTypeCheck', () => strictBoundaryTypeCheck(facts())),
    // Function-namespace SROA — dissolve reassigned `f.prop` slots into module
    // globals before inlining/narrowing, so all downstream passes see plain
    // globals instead of the dynamic property machinery.
    () => t('checkStaticCopies', checkStaticCopies),
    () => sweep('flattenFuncNamespaces', () => flattenFuncNamespaces(ast, facts().propMap)),
    // A literal-key write outside a literal-bound name's layout becomes a
    // declared slot of that literal (flattened function properties included).
    () => sweep('declareWrittenKeys', () => declareWrittenKeys(ast)),
    // A name that holds a method of `Object.prototype` is the method where it is called.
    () => sweep('resolveHeldMethods', () => resolveHeldMethods(ast)),
    // A loop's counter declared outside it and read nowhere else: the loop's own, from here on.
    () => sweep('settleLoopCounters', () => settleLoopCounters(ast)),
    // A key stored on objects nothing asks for their keys becomes a declared
    // slot of their literals too, the literals their values join sharing one layout.
    look,
    // Removing an already-decided arm preserves the earlier conservative facts.
    // Share its invalidation with the intervening layout rewrites, then run
    // the remaining fold rounds before the next pass reads the fresh summary.
    () => {
      for (let round = 1; round < 4 && t('foldKindTests', foldKindTests); round++) { rewritten(); look() }
    },
    () => { if (t('declareUnseenKeys', () => declareUnseenKeys(ast))) { rewritten(); look() } },
    // Devirtualize calls through init-constant function globals (closure
    // devirtualization) — must follow the SROA above, which creates the globals.
    // A global whose every read was a call loses its init ('init'), and the function it
    // held is then no value: a namespace that escaped through that global alone is closed,
    // and flattens (kept, its writes took the function's address and its members',
    // which the call graph, reading the program without the global, knew of neither).
    // Its slots are globals then, which may be called in turn.
    () => {
      for (let again = true; again;) {
        let ran
        sweep('devirtGlobalCalls', () => ran = devirtGlobalCalls(ast))
        again = ran === 'init' && sweep('flattenFuncNamespaces', () => flattenFuncNamespaces(ast, facts().propMap)) === true
      }
    },
    // A method call on a receiver the summary names calls the class's function directly.
    () => sweep('devirtClassCalls', () => devirtClassCalls(ast, facts)),
    // A call through a member that holds one function for good calls that function.
    () => sweep('devirtHeldCalls', devirtHeldCalls),
    // An array pattern over a proven array reads it by index, no cursor.
    () => sweep('indexArrayPatterns', indexArrayPatterns),
    // Storage reads of a guarded typed array use a view of its constructor;
    // calls and identity uses retain the original receiver.
    () => { if (ctx.transform.optimize?.guardViews) sweep('viewGuardedTyped', viewGuardedTyped) },
    // Reject invalid strict call boundaries before inlining removes their sites.
    // The later check still validates the settled and specialized signatures.
    () => { if (ctx.transform.strict) strictBoundaryTypeCheck(facts()) },
    // The call-inlining family (`inlineHotInternalCalls` self-gates on `sourceInline`)
    // is a pure speed optimization — the un-inlined calls emit correctly. Scalar
    // replacement (`scalarize*`) and array promotion gate on `optimizing()`: off only
    // under a fully-disabled optimizer, on for every enabled preset (incl. the
    // `optimize:{sourceInline:false}` heap-elision-test form, which is level-2 based).
    // Ahead of the splices: a function that reads `arguments` is one of a fixed count at each site.
    () => sweep('specializeFixedRestCalls', () => specializeFixedRestCalls(facts())),
    // A name that stands for another reads it: a parameter called through a local of
    // its own (`generator = arguments[ 0 ]`) is a parameter called, ahead of the splices.
    () => { if (aliases) sweep('resolveAliases', resolveAliases) },
    // A local holding one of several functions and only called: a choice of direct calls.
    () => sweep('callChosenFunctions', () => callChosenFunctions(ast)),
    // A parameter only called, given a named function: a copy that calls it by name.
    // A copy passing it on names it to its callee, whose copy the next round makes.
    () => sweep('specializeCalledArgs', () => {
      let any = false
      for (let round = 0; round < 8 && specializeCalledArgs(facts(), ast); round++) any = _dirty = true
      return any
    }),
    // A walk handed a function by its name calls it, directly.
    () => { if (optimized) resweep('callNamedCallbacks', () => callNamedCallbacks(ast)) },
    // A parameter called or read through, given different closures by different calls: a copy per set of
    // them, summarized at once: the passes below read each copy's parameter, result and loops by its kinds.
    () => resweep('splitByClosureArgs', () => splitByClosureArgs(facts())),
    // The host's world apart from the module's: a function an export calls with what the host handed it,
    // and the module calls too, is a copy for each. Ahead of the inliners, which count a function's sites:
    // the module's functions are then the ones the program would have with no host among their callers.
    () => { if (ctx.transform.optimize.splitHostWorld === true) resweep('splitHostWorld', () => splitHostWorld(facts())) },
    // What the boundary holds an export's array to, ahead of the inliners as well: a helper the export hands
    // its array is spliced where the site gives it one kind (plan/inline.js dispatchParams), and the host's
    // array has one only once the contract says so. The variants of other kinds are copies of the bodies the
    // inliners leave (below, with the slots only the spliced program shows).
    () => resweep('typeHostEntries', () => { const f = facts(); return applyExportTypedArrayAbi(f.paramReps, f.callSites, f.addressTakenNames ?? new Set(), false, false) }),
    // A function its callers hand arrays of different kinds, a typed array here and a plain one there: a copy
    // for each, so each reads one kind of storage and the plain array keeps its elements' kind.
    () => {
      if (ctx.transform.optimize.splitArrayKinds !== true || !sweep('splitArrayKinds', () => splitArrayKinds(facts()))) return
      look()
      // A copy for one kind decides the tests of that kind its function left open (`if (Array.isArray(o)) o.push(v)`
      // in the copy a Float64Array takes): folded as the tests the summary decided at first were, with the arm never
      // taken. (Left standing in a try statement's body, such an arm was emitted for a receiver carried as a pointer.)
      resweep('foldKindTests', foldKindTests)
    },
    // Each list split over the bindings it declares, their kinds known by now: one that holds an array or
    // something else takes a version for each (prepare/split-bindings.js `versionRest`). Ahead of the inliners,
    // which rename what they splice: of the names of a spliced list the summary knows nothing.
    () => { if (aliases) sweep('splitSplicedBindings', splitSplicedBindings) },
    () => sweep('inlineHotInternalCalls', () => (spliced = inlineHotInternalCalls(facts(), ast))),
    joinSeams,
    // A spliced lambda carries the seams of the calls spliced into its body while
    // it was a closure, whose arguments could not read through the names it
    // captured: in its caller those are names for one value too.
    () => sweep('inlineLocalLambdas', () => (lambdas = inlineLocalLambdas())),
    () => { if (lambdas) joinSeams() },
    // The callback of an array's walk, its early returns and the parameters it writes lowered: the walk runs it in place.
    () => { if (optimized) resweep('plainCallbacks', () => plainCallbacks(ast)) },
    // A spliced method's body reads its tested receiver as the marker of the test: a member of
    // it is the receiver's own, read by the receiver's class as the caller's code reads one.
    () => { if (spliced || lambdas) sweep('settleTestedReceivers', settleTestedReceivers) },
    // An export the module still calls, the calls inlining left: the module's calls go to a copy
    // of its own, and the summary is taken again without the host among the copy's callers.
    // After the inliners (a helper is spliced into one body, which the copy then copies; before
    // them the copy's calls of it were sites more, and it stayed a call) and before the sweeps
    // that read what a parameter holds. At every level: the split decides what the host may hand
    // the export, which is the same program's at each.
    () => resweep('splitHostEntries', () => splitHostEntries(facts())),
    () => sweep('specializeFixedRestCalls', () => specializeFixedRestCalls(facts())),
    // Private entry pairs lower to column snapshots, like array patterns lower
    // to indexed reads. No observable pair identity is removed.
    () => sweep('splitMapPairs', splitMapPairs),
    // A key a loop reads of an object the function made and only reads: read once where it is made.
    () => sweep('hoistObjectReads', hoistObjectReads),
    // A store's receiver the census cannot read again is read once into a local before the statement: the site then names it.
    () => sweep('hoistSiteReceivers', hoistSiteReceivers),
  ]
  if (optimized) steps.push(
    // A spliced body's tests are of what this site passes: the arm the summary now decides never runs goes, as
    // before the splice (left standing, it is compiled as code of no known kind, and costs the live one its forms).
    () => { if (spliced || lambdas) { look(); resweep('foldKindTests', foldKindTests) } },
    // A loop of a few passes leaving at its first hit, every pass's work free of effects and
    // throws: written out, its tests joined (a frustum's planes over each sphere a scene culls).
    () => { if (exitTestCandidates()) { if (spliced || lambdas) look(); sweep('joinExitTests', joinExitTests) } },
    // A do-while whose test holds where it is entered: a copy under the test, a loop whose rounds each start under it.
    // The counters it steps are then that loop's own, as settleLoopCounters made every other's.
    () => { if (ctx.transform.optimize.enterLoops === true && (entered = sweep('enterLoops', enterLoops))) sweep('settleLoopCounters', () => settleLoopCounters(ast)) },
    // A field a loop reads and writes through one receiver, in a local for the
    // loop; the loops inlining left name what it spliced, so the summary looks again.
    () => { if (loopFieldCandidates()) { look(); sweep('promoteLoopFields', () => promoteLoopFields(ast)) } },
    // After inlining, so a stride passed as a literal is one: the loops then
    // read over their trip number, the form every later pass takes.
    // A spliced body's names are fresh: the summary taken before the splice has
    // no kind for them, and a cursor the canonical form needs proved a Number is
    // one it cannot read; a closure the splice copied (a factory's callback in the
    // function that called the factory) has no view in it, and the loops versioned
    // below read one. They read the summary as it stands here, in a program nothing
    // was spliced in too: a name the steps between make is unknown to it.
    () => { if (spliced || lambdas || entered) look() },
    // A Boolean kept in a variable of numbers, no read of which tells the two apart, is its number.
    () => {
      if (!booleanWrites(ast).length) return
      if (!spliced && !lambdas && !entered) look()   // (the seams joined made names of their own)
      resweep('numberBooleans', () => numberBooleans(ast, facts()))
    },
    // A module's number a function alone steps is the function's local while it runs: one store a
    // call, of what the function leaves it, which its ends are then read off. After the inliners:
    // a helper that steps the binding is spliced as written (its local and its store would make
    // it a body the inliners leave a call: a generator's `next`), a function that called one runs
    // nothing else now, and a step through one is arithmetic. A local made here is new to the
    // summary. The ends are asked again over these bodies.
    () => resweep('promoteModuleScalars', () => promoteModuleScalars(moduleNumbers(true).candidates, ast)),
    () => sweep('inferModuleIntGlobals', () => inferModuleIntGlobals(ast, true)),
    // A declaration in a loop of a Number the loop never changes: before the loop
    // (a spliced body's work on the arguments the loop holds fixed).
    () => sweep('hoistLoopInvariants', hoistLoopInvariants),
    // A walk to an end tested by equality, its cursor stepped by units one way: the
    // loop under `<` (`>` stepping down), a copy for each way the step can point.
    () => sweep('unitWalks', unitWalks),
    () => sweep('guardConstants', guardConstants),
    // A function that calls itself and indexes by a Number nothing bounds: a copy that takes it as a word. After the
    // inliners, whose splices put the indexes in it; ahead of the loops' copies, which then have a word to start from.
    () => { if (ctx.transform.optimize.wordParams === true) resweep('wordParams', () => wordParams(ast)) },
    // A loop reading the units of a name that may hold a string: a copy where it holds one, over a name
    // of a string's kind; then a unit read to be compared, read as its code. Ahead of the loop forms,
    // which take the scan the codes leave (`s.charCodeAt(i)` under its counter's bound).
    () => resweep('splitLoopStrings', () => splitLoopKinds(facts(), true)),
    () => resweep('unitCodes', unitCodes),
    // A byte array a read fills and read only where the read wrote: no zero fill.
    // After inlining, which puts the read beside the array; ahead of the loop forms.
    () => t('markReadBuffers', markReadBuffers),
    () => sweep('canonicalizeCountedLoops', canonicalizeCountedLoops),
    () => sweep('splitCharScan', splitCharScanLoops),
    // An array the counter indexes under another bound: in bounds up to its length, the rest as written.
    () => sweep('splitArrayScan', splitArrayScanLoops),
    // Record parameters read field by field become lanes before the object
    // scalarizer looks: a literal passed to such a callee has no reader left.
    () => sweep('laneRecordParams', () => laneRecordParams(facts())),
    // After inlining: a helper that fills an array of the module for its caller
    // is part of the caller, and the array's elements are values of the call.
    () => { if (ctx.transform.optimize.moduleScratch === true) sweep('scalarizeModuleScratch', () => scalarizeModuleScratch(facts(), ast)) },
    () => sweep('scalarizeArrayLiterals', scalarizeFunctionArrayLiterals),
    () => sweep('scalarizeObjectLiterals', scalarizeFunctionObjectLiterals),
    // Promotion runs AFTER literal scalarization (those that fully reduce to scalars
    // are gone) and BEFORE typed-array scalarization (so a freshly-promoted array's
    // fixed-length-typed-of-known-size variant could still participate in loop
    // unrolling — currently it can't, since promotion produces the `[...]`-arg
    // form rather than `new Int32Array(N)`, but the ordering keeps the door open).
    () => sweep('promoteIntArrayLiterals', promoteIntArrayLiterals),
    () => sweep('scalarizeTypedArrays', () => scalarizeFunctionTypedArrays(facts())),
    // A boolean declared once from a condition for the `if` right after it: the `if` tests the condition.
    () => sweep('forwardConditions', forwardConditions),
    // A loop testing a name it never writes: a copy for each answer.
    () => sweep('unswitchLoops', unswitchLoops),
    // A body reading bytes through a parameter no caller gives a kind: a copy where it holds a Uint8Array.
    () => resweep('versionByteReads', () => versionByteReads(ast)),
    () => sweep('settleKeyedAccesses', () => settleKeyedAccesses(ast)),
    // A loop reading a name of several kinds, a typed array among them: a copy where it holds that array.
    () => sweep('splitLoopKinds', () => splitLoopKinds(facts())),
    // Peel canonical tap domains before integral copies change their loop tests.
    () => sweep('peelClampedStencil', peelClampedStencil),
    // A division by an invariant of a dividend the counter moves: a copy stepping its quotient
    // and remainder, ahead of the integral copies, which read its counters as words.
    () => sweep('strengthReduceLoopDivMod', strengthReduceLoopDivMod),
    // Items whose inner loops carry independent chains: two at a time, side by side, where their elements are apart.
    () => sweep('jamLoopItems', () => jamLoopItems(facts())),
    // A division by an invariant the counters left: a copy multiplying by its reciprocal where that is exact.
    () => sweep('reciprocalLoopDivisors', reciprocalLoopDivisors),
    // A row recurrence through memory (`arr[j-1]` after `arr[j] =`): its cell carried in a scalar, a name
    // the copies below read as any a round hands the next; the summary kinds it.
    () => resweep('carryRecurrences', carryRecurrences),
    // A loop indexing by numbers of unknown integrality: a copy over their int32s, where they are ones.
    () => sweep('versionIntegralLoops', () => versionIntegralLoops(facts())),
    // A count a loop steps and never reads, past the loop by what the counter moved: the copies' counters are words.
    () => resweep('settleTallies', settleTallies),
    // A loop that counts down from a start or to a bound that is no word by its form: a copy from the start's word
    // to the bound's. After the integral copies, whose words are integers already; the copy names its counter anew,
    // so the summary is taken again.
    () => resweep('wordStarts', wordStarts),
    // The loops carrying a recurrence's cell, two cells a pass, of the copies: a copy's test of a sum's wide
    // side goes with the cell it precedes.
    () => resweep('unrollRecurrences', unrollRecurrences),
    // A run of accesses of one array at indexes no range holds: under one test of the indexes, in place.
    // Last of the sweeps, so no loop pass copies its arms; the loops' copies name what they copied
    // anew, so the summary is taken again where a run may be.
    () => { if (elementRunCandidates()) { look(); sweep('guardElementRuns', guardElementRuns) } },
  )
  steps.push(
    // The program as the sweeps left it: its facts, which the steps below settle in place.
    () => {
      programFacts = facts()
      ctx.types.dynKeyVars = programFacts.dynVars
      ctx.types.dynWriteVars = programFacts.dynWriteVars
      ctx.types.anyDynKey = programFacts.anyDyn
      ctx.types.literalWriteKeys = programFacts.literalWriteKeys
      ctx.types.writtenProps = programFacts.writtenProps
      ctx.types.arrResized = programFacts.arrResized
      ctx.types.nameEscapes = programFacts.nameEscapes
      ctx.types.literalObjectVars = programFacts.literalObjectVars
    },
    // ProgramIndex identity and direct-graph slice. Build numeric identities and
    // member resolvers after every early AST mutation. Its builder exposes one
    // temporary resolver to computed-dispatch synthesis and lifted-value release,
    // then freezes numeric call edges, roots, and reachability. The published index
    // keeps only its variant-ID registrar open until the post-analysis specialization
    // boundary. Consumers use explicitly typed source or graph accessors;
    // no second member-target or call-graph table survives.
    () => {
      programFacts.programIndex = ctx.plans.programIndex = t('buildProgramIndex', () => buildProgramIndex(ctx, programFacts, ast,
        resolver => {
          t('synthesizeComputedDispatchCallSites', () => synthesizeComputedDispatchCallSites(programFacts, resolver))
          t('synthesizeMemberDispatchCallSites', () => synthesizeMemberDispatchCallSites(programFacts, resolver))
          t('releaseLiftedAddressTakenNames', () => releaseLiftedAddressTakenNames(ctx, programFacts, resolver))
        }))
    },
    // A binding no reached function reads computes nothing at init. The graph is
    // frozen: the values dropped hold no call. At every level, like the functions
    // nothing reaches: what a program may name does not depend on the optimizer.
    () => { if (t('dropUnreadGlobals', () => dropUnreadGlobals(ast, programFacts))) getFactStore().revision++ },
    () => { if (t('dropUnreachedStores', () => dropUnreachedStores(ast, programFacts))) getFactStore().revision++ },
    // Shape check (.work/archive/program-facts-split.md §7.1): this is the ONLY staple-on
    // site anywhere in src/compile/ that adds a top-level key to `programFacts`
    // after `collectProgramFacts` publishes it — the moment it lands is the
    // right place to assert no OTHER, undocumented key has snuck on too.
    // Placed after call-site synthesis and graph finalization so this same check
    // covers the complete ProgramIndex build, not only its identity census.
    // Always-on (core-simplification-audit.md §4(ii) slice 7 — measured <0.03 ms/compile,
    // see assertProgramFactsShape's own doc for the numbers).
    () => assertProgramFactsShape(programFacts, 'post-programIndex'),
    () => t('resolveClosureWidth', () => resolveClosureWidth(programFacts)),
    // A program with nothing to narrow is settled here: no step after this one runs.
    () => {
      if (!canSkipWholeProgramNarrowing(programFacts)) return
      // Freeze point (.work/archive/program-facts-split.md §7): narrowSignatures never runs
      // on this branch, so collectProgramFacts is paramReps/callSites' ONLY
      // producer here — already fully settled the moment we reach this check.
      // callSites is frozen for good (no writer anywhere ever touches it
      // again); paramReps gets the read-only `{get,raw}` view for the four
      // reads below and is restored through `.raw` to the real Map before
      // returning.
      freezeCallSites(programFacts.callSites)
      programFacts.paramReps = readonlyParamReps(programFacts.paramReps)
      // Phase J (jsstring boundary opt-in) is body-local and call-site-independent;
      // run it even when the rest of narrowing is skipped so simple `export let
      // f = (s) => s.length` still flips to externref. Likewise the result kinds,
      // so `export let f = (a) => a > 2` boxes its boundary atom.
      applyJsstringBoundaryCarrierStandalone(programFacts)
      look()
      seedResultKinds()
      strictBoundaryTypeCheck(programFacts)
      adviseProgram(programFacts)
      settleBigints(ast, programFacts.programIndex.reachableForLowering)
      programFacts.paramReps = programFacts.paramReps.raw
      settled = true
    },
    // Dead callers must not poison live signature facts: ProgramIndex owns the
    // reachability set; the call-site census compacts to it here, once.
    () => programFacts.programIndex.filterCallSitesToReachable(programFacts.callSites),
    // Export parameters used only as numeric array-likes take the typed pointer
    // ABI before the summary runs, so every callee fed from them sees a typed
    // argument (the wrapper normalizes the host value at entry).
    () => typeExports(false),
    // The program the sweeps rewrote (inlined calls, scalar-replaced literals),
    // with the export contract: narrowing reads the parameter kinds from it.
    look,
    // the numbers the rewritten program's names hold for good: a call through a name that holds a builtin is the builtin's now
    () => holdModuleNumbers(),
    // and the regular expressions, which the emitter compiles where it knows the literal
    () => holdModuleRegexes(ast),
    // Normalizing an input can prove the values stored into an output buffer.
    // Close that dependency before narrowing. Each round fixes at least one
    // previously untyped boundary parameter; established contracts are skipped.
    () => { while (typeExports(false)) look() },
    // What is left an array of the argument's own kind: typed in the variants a typed array takes.
    () => { if (typeExports(true)) look() },
    // A list of typed arrays reaching one function in several kinds: a copy per kind.
    () => { while (t('splitByListKinds', () => splitByListKinds(programFacts))) look() },
    () => t('narrowSignatures', () => narrowSignatures(programFacts, ast)),
    // After narrowSignatures (params now carry ptrKind): mark typed-array params that every call
    // site passes a distinct fresh buffer for → enables alias-aware LICM in the optimizer.
    () => { if (optimized) t('analyzeParamDistinctness', () => analyzeParamDistinctness(programFacts)) },
    () => { if (optimized) t('analyzeFreshTypedGlobals', () => analyzeFreshTypedGlobals(ast)) },
    // Range and alias proofs need hazards resolved against settled parameters.
    () => t('refineSlotWriteHazards', () => collectSlotWriteHazards(ast, {
      paramReps: programFacts.paramReps, callSites: programFacts.callSites,
      addressTaken: programFacts.programIndex.addressTaken,
    })),
    // Cross-function neverGrown for read-only array PARAMS (growth-free callee
    // closure + arrayUsesSafe) — the raw-base element read skips __ptr_offset.
    () => { if (optimized) t('analyzeParamNeverGrown', () => analyzeParamNeverGrown(programFacts.paramReps, programFacts.callSites, programFacts.programIndex.addressTaken)) },
    // Whole-program alias sweep for in-place replace-stores (`arr[i] = {lit}` →
    // overwrite the old element's slots) — needs the settled arrayElemSchema
    // facts, so it runs after the signature fixpoint.
    () => { if (optimized) t('scanInplaceStores', () => scanInplaceStores(programFacts)) },
    () => t('specializeBimorphicTyped', () => specializeBimorphicTyped(programFacts)),
    // A copy of a function for the kind or the presence a group of its sites proves beyond the join
    // (narrow/specialize.js): a pure precision/perf slice, gated the same as speculateTypedParams.
    // `optimize: { valKindClones: false }` keeps a parameter's kind the join of every call site (test/summary.js reads it so)
    // A copy calls what its origin calls with stronger facts: the summary of the program with the copies
    // reads their results and what they pass, and the rule applied again splits those callees (twice at most).
    () => {
      if (!optimized || ctx.transform.optimize?.valKindClones === false) return
      t('specializeValKindDichotomy', () => {
        for (let round = 0, made = specializeValKindDichotomy(programFacts); made.length || made.fed?.length; round++) {
          look()
          // a site that took a copy on trust, its argument fed by its own result, keeps it where this summary proves it
          while (made.fed && confirmFedSites(made.fed)) look()
          // each copy and the function it left keep the facts this summary gives their sites
          seedVariantParamKinds(programFacts.paramReps, programFacts.programIndex.addressTaken, [...made, ...made.map(c => ctx.funcs.map.get(c.factsOf))])
          seedVariantResultKinds(made)
          made = round < 1 ? specializeValKindDichotomy(programFacts, true) : []
        }
      })
    },
    () => { if (optimized) t('speculateTypedParams', () => speculateTypedParams(programFacts, ast)) },
    () => t('refineDynKeys', () => refineDynKeys(programFacts)),
    // Freeze point (.work/archive/program-facts-split.md §7): paramReps/callSites' true last
    // producer WITHIN plan() is this round just above — specializeValKindDichotomy/
    // speculateTypedParams when optimizing() (both write through materializeVariant),
    // else round 2's unconditional specializeBimorphicTyped; refineDynKeys right
    // above is read-only and always runs last in this round either way. Rounds
    // 4-5 and solveRepresentationBoundaries below are exactly the consumers this
    // closes off. callSites has no writer anywhere past this point (grep-verified,
    // including compile/index.js's post-plan() emit phase) — frozen for good.
    // paramReps does: compile/index.js's specializeUnionCursorParams (EMIT-phase
    // union-cursor clones, called from OUTSIDE plan() entirely) legitimately
    // keeps minting new entries for the clones it creates, so the read-only view
    // is scoped to plan() and restored before return.
    () => {
      freezeCallSites(programFacts.callSites)
      programFacts.paramReps = readonlyParamReps(programFacts.paramReps)
    },
    // Rebuild slot ranges with the final parameter and element-alias facts.
    () => t('refineSlotIntCensus', () => analyzeSchemaSlotIntCertain(ast, {
      paramReps: programFacts.paramReps, callSites: programFacts.callSites,
      addressTaken: programFacts.programIndex.addressTaken,
    })),
    () => { clearBodyFacts(); strictBoundaryTypeCheck(programFacts); adviseProgram(programFacts) },
    () => t('settleBigints', () => settleBigints(ast, programFacts.programIndex.reachableForLowering)),
    // Restore the real, writable Map before returning (see the freeze-point
    // comment above): compile/index.js's own post-plan() emit phase
    // (specializeUnionCursorParams) mutates programFacts.paramReps directly and
    // must see the identical object it always has, unwrapped.
    () => { programFacts.paramReps = programFacts.paramReps.raw },
  )
  eachChecked(steps, step => settled || step())
  return programFacts
}
