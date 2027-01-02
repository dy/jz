/**
 * The program summary: one kind per binding, per construction slot, per function
 * result, computed once over the prepared program by a fixpoint before any
 * per-function analysis runs. A kind is a set of tags
 *
 *   NUMBER STRING BOOL BIGINT NULLISH ABSENT TYPED(elem) ARRAY(cell)
 *   OBJECT(sid) CLOSURE(id | set) MAP(cell) SET DATE REGEX HASH BUFFER
 *
 * with one parameter when the set names one tag besides the nullish pair:
 * the typed array's element type, the array's or map's value cell, the
 * object's construction site, the closure's identity or the set of closures a join
 * made (a dispatch table's members: a call through the join calls each).
 * NULLISH is a nullish value the program holds (a literal, a missing
 * argument, a bare return); ABSENT a nullish the program does not mean to
 * read (a binding before its assignment, an element past the array's end, a
 * map's miss), which the reps carry as presence (`mayBeUndefined`) beside
 * the kind rather than in place of it. NONE is the empty set, ANY every tag.
 * A join is the union; a parameter survives it when both sides agree, and
 * two arrays (or maps) joined share one cell from then on. An array used as
 * a dictionary keeps one kind per literal name beside its elements.
 *
 * Joins are flow-insensitive: a binding's kind is the join of everything
 * assigned to it, a slot's kind the join of every construction and store, a
 * parameter's kind the join of every argument at every direct call, a result
 * the join of every return; three regions of a function body read finer: a
 * parameter before its first reassignment (its arguments alone), a binding
 * after a straight-line assignment (that value alone), a path a condition
 * guards (`if (x)`, `x != null`, `typeof x === 't'`, an early return: the
 * kind masked to what the condition proves). A binding is keyed by the
 * function that declares it (a specialized variant declares its own), a
 * module global by its name alone; a reader names its scope by the function
 * body (`at(body)`). What the summary cannot see is ANY: an exported
 * function's parameters (the host calls it), a function used as a value
 * (whoever holds it calls it), a store through a receiver of unknown shape
 * (it reaches escaped or host-held objects), a computed key.
 *
 * A read then has the kind its source has: `o.buf` with `o: OBJECT(sid)`
 * has the kind of that slot, and a loop over it lowers to typed storage.
 * The per-function families read the summary through `ctx.summary` and
 * are retired as it takes over their censuses.
 *
 * The host boundary is a contract, not a poison: an object that reaches the
 * host (returned, or passed to an import) keeps its field kinds, and a host
 * store through `mem.write` must respect them, as it does a typed array's
 * element type. An unresolved callee inside the program (`Object.assign`, a
 * builtin not known to be pure) may store into an object it receives, so
 * that object's schema goes to ANY.
 *
 * Flow-sensitive assignment and refinement facts use those same IDs in sparse collections, reset
 * per function; branch rollback stores IDs as well. Dense arrays for these sparse facts increased
 * allocation without improving throughput.
 *
 * The semantic summary is a snapshot stored on `ctx.summary`; it does not own the mutable emission
 * state beside it. Source rewrites require a fresh summary.
 *
 * A rule that reads a member of no kind yet (a round before its binder ran) contributes nothing
 * rather than taking the absence as a fact; only the nullish kinds mean absent.
 *
 * @module summary
 */
import { SPAN_BINARY, spanBinary } from './span.js'
import { NR_NONE, nrPoint, nrInts, nrReals, nrValue, nrJoin, nrEqual, nrBinary, nrUnary, nrMath, nrReal, nrHull } from './num-range.js'
import { powRuntime } from '../prepare/math-kernel.js'
import { MUTATE_OPS, FLIPPED, NEGATED, EXACT_MATH, extractParams, isBrand, returnExprs, isBlockBody, lazyWrite, ACCESSOR_GET, ACCESSOR_SET, BIND, CLASS_T, HAND, TYPEOF, isPrivate, isNumberGuard, typeofPredicate, canonicalKeyOrder, schemaKey, isArrayIndexKey, layoutView, ENUM_DATA, isTdzDecl, spreadExclusions, some, onEveryPath, REFS_THROUGH_ARROWS, STATIC_BASE, T as SEP, nodeEqual, hasOwnContinue, isSpread, siteArgs, regexGroups, alwaysLeaves, breaksTo, eachAnswer } from '../ast.js'
import { encodeTypedElemAux, TYPED_ELEM_CODE, TYPED_ELEM_VIEW_FLAG, TYPED_ELEM_ANY_VIEW_FLAG, ctorFromElemAux, intElemSpan, TYPED_ELEM_BIGINT_FLAG, DATA_VIEW_FLAG, PTR } from '../../layout.js'
import { ITER_RECORD_KEYS } from '../std/iter-helpers.js'
import { PROMISE_KEYS } from '../std/async.js'
import { VAL } from '../reps.js'
import { typedElementKey, typedCtorName, keepsTypedLength, RECEIVER_TYPED_RESULT_METHODS } from '../typed-provenance.js'
import { ATOMICS_VALUE_OPS, builtinCalleeVal, methodValType } from '../kind-traits.js'
import { DBG_INVARIANTS, assertOwnBody } from '../debug.js'
import { assertAnswers, assertEntries, assertSettled, entriesFound, noteKind } from './invariants.js'
import { literalNullish, literalTruthiness } from '../kind/lattice.js'
import { summaryQueries } from './query.js'
import { buildResultContracts, unbounded, unboundedPresent } from './contract.js'
import { assignedByCalls, definitelyAssigned } from './definite.js'
import { ERR_CLASS_NAMES } from '../../err-codes.js'
import { ASYNC_RET, AWAIT, AWAITED, COMBINATORS, CURSOR_CALLS, ITERATORS, IT_ARR, IT_FROM, IT_MK, IT_OPEN, PROMISES, P_ALL, P_DONE } from '../runtime-names.js'
export { CARRIER, PRESENCE, contractVal, unbounded } from './contract.js'

import {
  K, UNKNOWN, bitOf, TAGS, NULL_BITS, NO_OPTIONS, kind, tagOf, tagsOf, paramOf, hasTag, isNullable,
  ANY, NUMBER, STRING, BOOL, BIGINT, NULLISH, ABSENT, core, orAbsent, join,
  valOf, kindOfVal, TYPED_CTOR, TYPED_STATIC, typedMade, DATA_VIEW, isCount, ARRAY_METHODS, OBJECT_PROTO_METHODS, objectProtoResult, NUMBER_OPS, BOOL_OPS,
  plus, arith, typedStore, typedAux, typedElemKind, typedMethodKind, typedInstance, instanceIds, ofClass, refineAux, logicalMask, selectKind, outsideKind, emptySpreadKind,
  primArray, primitiveLacks, keyKind, canonicalNumeric, FUNCTION_MEMBERS, TYPED_MEMBERS, MAP_METHODS, SET_METHODS, UNION_TAGS, builtinUnion, unionPart,
  OWNERS, BUILTIN_OWNERS, ANY_NAME, LOST_NAME, CELL_TAGS, mayOwn, mayOwnHere, mayName, unknownKind, lengthTop, refusesMethod, ARRAY_LENGTH_TOP } from './kind.js'
export { K, UNKNOWN, kind, tagOf, paramOf, isNullable, tagsOf, hasTag, orNull, join, valOf, valsOf, core } from './kind.js'

/** The depth `flat(depth)` flattens to (ToIntegerOrInfinity, at least 0): 1 when
 *  omitted or undefined, null where no literal names it. */
const flatDepth = (a) => {
  if (a === undefined || Array.isArray(a) && a[0] == null && a[1] === undefined) return 1
  if (!Array.isArray(a) || a[0] != null || typeof a[1] !== 'number') return null
  const v = Math.trunc(a[1])
  return v > 0 ? v : 0
}

// Builtins that read their arguments and never write a field of them; any
// other unresolved callee may store into an object it receives.
const PURE_BUILTINS = /^(Object\.(keys|values|entries|freeze|isFrozen|getOwnPropertyNames|getPrototypeOf|hasOwn|is)|JSON\.stringify|Array\.isArray|console\.\w+|Math\.\w+|Number(\.\w+)?|String(\.\w+)?|Boolean|BigInt|Symbol(\.\w+)?|isNaN|isFinite|parseInt|parseFloat|structuredClone)$/
// A builtin that neither stores its arguments nor runs a method of theirs:
// they keep their shapes. `Object.freeze` is the identity (module/object.js).
const KEEPING_BUILTINS = /^(Object\.(keys|freeze|isFrozen|getOwnPropertyNames|getPrototypeOf|hasOwn|is)|Array\.isArray|Boolean|Symbol(\.\w+)?|__gen_mark|__holds_member)$/
// The calls that read an object's own key set, or make it another's (a copy's
// keys, a prototype's), without handing it on (the rest escape it).
const KEY_READERS = new Set(['Object.keys', 'Object.values', 'Object.entries', 'Object.getOwnPropertyNames', 'Object.hasOwn', '__holds_member', 'Object.freeze', 'Object.isFrozen', 'Object.isSealed', 'Object.isExtensible',
  'Object.assign', 'Object.defineProperty', 'Object.defineProperties', 'Object.setPrototypeOf', 'Object.create', '__keys_ro', '__keys_dyn', '__keys_own'])
// Of those, the ones that only store into their first argument: its keys are
// written, never read (a store to a declared key and to a missing one leave
// the same object).
const KEY_TARGETS = new Set(['Object.assign', 'Object.defineProperty', 'Object.defineProperties'])
// The calls that list the keys of every object their arguments reach, and read
// its values: a serialization, a deep copy, a console method (the host prints
// what it is handed).
const DEEP_READERS = new Set(['JSON.stringify', 'structuredClone'])
const deepReader = (callee) => DEEP_READERS.has(callee) || callee.startsWith('console.')

const STRING_METHODS = new Set(['slice', 'substring', 'substr', 'trim', 'trimStart', 'trimEnd', 'toUpperCase', 'toLowerCase', 'padStart', 'padEnd', 'repeat', 'replace', 'replaceAll', 'concat', 'normalize', 'at', 'charAt'])
const STRING_NUMBER_METHODS = new Set(['charCodeAt', 'codePointAt', 'indexOf', 'lastIndexOf', 'search', 'localeCompare'])
const STRING_BOOL_METHODS = new Set(['includes', 'startsWith', 'endsWith'])
// Closure sets and shape sets: a set's id is interned above SET_BASE; `membersOf` reads either form.
const SET_BASE = 1 << 15
// A row of the walks' marks by number, and one with room for number `id`.
const NO_MARKS = new Int32Array(0)
const roomier = (row, id) => { const wider = new Int32Array(Math.max(16, id + 1, row.length * 2)); wider.set(row); return wider }
// The layouts a solve has ids for beside the registry's (`layoutCount`).
const ROOM = 256, SPARE = []
// The operators that convert their operands to primitives (and answer one):
// arithmetic, comparison, concatenation and their compound assignments.
const CONVERTING_RESULTS = new Set([...NUMBER_OPS, 'u-', 'u+', '+', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '<', '>', '<=', '>=', '==', '!=', 'strcat', '`'])
// A program function the language calls on its own (a conversion, an
// iteration, a thenable's `then`): no call names it, so no walk follows it.
// (an iterator's `next` runs only from the `@@iterator` method that returns it)
const IMPLICIT_CALLS = ['valueOf', 'toString', 'toLocaleString', 'toJSON', 'then', '@@iterator', '@@asyncIterator', '@@toPrimitive', '@@hasInstance']
// (each with the getter that may answer it)
const withGetters = (names) => new Set(names.flatMap(name => [name, name + ACCESSOR_GET]))
const LANGUAGE_CALLS = withGetters(IMPLICIT_CALLS)
// Of them, the conversions: a value the language converts calls one with no
// argument it can see (a thenable's `then` and an iterator's methods have the
// awaits and the protocol's helpers, answered at their calls)
const CONVERSION_CALLS = withGetters(['valueOf', 'toString', 'toLocaleString', 'toJSON', '@@toPrimitive'])
const RANGE_BINARY = new Set(['+', '-', '*', '/', '%'])
const memberBefore = (a, b) => typeof a === typeof b ? a < b : typeof a === 'number'

/** Summarize the prepared program: `ast` the entry module's statements and `inits` the bundled
 *  modules' (run first), `funcs` the function records, `schemas` the schema prop lists, `imports`
 *  the host imports by alias with the result kind each declares (reps.js VAL, or null),
 *  `hostGlobals` the module globals the host reads, `constString` a module const's folded
 *  string (`JSON.parse(SRC)` parses it). An exported global keeps its kind: the host
 *  can store only a number through its f64 export, which a number global takes and no other
 *  kind could take; a closure the host can reach through it may be called with anything.
 *  `registerLayouts`, when supplied, adds to `schemas` the layouts the walks came upon (a spread's, whose names no literal
 *  registers) once the kinds have converged, and says whether it did: summarize returns null, asking to be run again, where
 *  the solve cannot stand as it is.
 *  `numericEntries`: the exported parameters an earlier summary of the program held Numbers,
 *  each `[function, parameter]` (the published summary's own list, for the next).
 *  `checkpoint`, when supplied, runs the solve and keeps its result alone: the solve
 *  returns data (the facts, the discovered layouts, the contracts' inputs), which
 *  `publish` reads after it. The kernel's phase checkpoint parks that data and
 *  releases the solver's arena (scripts/self.js checkpointPhase). */
export function summarize(ast, options) {
  const { registerLayouts = null, checkpoint = null } = options
  let byCalls = true, byCallsNot = [], numericEntries = options.numericEntries ?? []
  // A solve that finds one of its assumptions not to hold (a declaration assigned by the calls that run first, the
  // entries of the earlier list Numbers) answers nothing: it runs again without it.
  const solve = discover => {
    for (;;) {
      const run = () => solveSummary(ast, { ...options, discover, byCalls, byCallsNot, numericEntries })
      // (first, armed: what the walks of the solve published note is asked of its readers)
      const found = DBG_INVARIANTS && numericEntries.length ? entriesFound(numericEntries, list =>
        solveSummary(ast, { ...options, discover, byCalls, byCallsNot, numericEntries: list, onLose: null, onOpen: null }).numericEntries) : null
      const solved = checkpoint ? checkpoint(run) : run()
      if (solved.refuted) { byCalls = byCallsNot.length === 0; byCallsNot = solved.refuted }   // (the second time, all of them)
      else if (solved.strayed) numericEntries = []
      else { if (found !== null) assertEntries(found, numericEntries, solved.numericEntries); return solved }
    }
  }
  let solved = solve(typeof registerLayouts === 'function')
  // The registry is the compile's: it names the layouts a solve came upon behind it, and the solve stands where each
  // gets the id it had there, the next after the registry's own in the order they were met. Where one does not, or the
  // solve met more than it had room for (`crowded`), the next starts from what the registry knows now. A registry that
  // adds none declines, and the solve runs again without them.
  if (solved.met.length) {
    const { schemas } = options, own = schemas.length
    if (!registerLayouts(solved.met)) solved = solve(false)
    else if (solved.crowded || solved.met.some((names, i) => schemas[own + i] === undefined || schemaKey(schemas[own + i], null) !== schemaKey(names, null))) return null
  }
  return publish(solved)
}

/** The readers over a solve's data: the queries (query.js) and the result
 *  contracts (contract.js) from its settled results. */
function publish({ facts, unnamedLayouts, contract, numericEntries }) {
  const published = summaryQueries(facts)
  if (DBG_INVARIANTS) assertAnswers(published, facts, SET_BASE)
  published.unnamedLayouts = unnamedLayouts
  published.numericEntries = numericEntries
  const { funcs, closureCount, certain, returns, exportedNames, dispatcher } = contract
  const { closureSets, closureSetIds, escaped } = facts
  facts.contracts = buildResultContracts({
    resultOf: published.resultOf, funcs, closureCount, closureSets, setBase: SET_BASE,
    membersOf: id => id >= SET_BASE ? closureSets[id - SET_BASE] : [id], certain, returns,
    direct: name => !exportedNames.has(name) && !escaped.has(name) && !closureSetIds.has(name) && !dispatcher.has(name),
  })
  return published
}

// The results of builtin methods, by syntax: a literal's chain stays a builtin value.
const ARRAY_RESULTS = new Set(['map', 'filter', 'slice', 'concat', 'flat', 'flatMap', 'reverse', 'sort', 'fill', 'splice', 'toSorted', 'toReversed', 'toSpliced', 'with', 'copyWithin'])
const STRING_RESULTS = new Set(['slice', 'substring', 'trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'padStart', 'padEnd', 'repeat', 'concat', 'charAt', 'at', 'normalize'])
// Receivers whose methods are the builtins' alone: no program code runs in them but what they are passed.
const BUILTIN_RECEIVERS = new Set([K.STRING, K.NUMBER, K.BOOL, K.BIGINT, K.TYPED, K.MAP, K.SET, K.DATE, K.REGEX, K.BUFFER])
// The operators whose value is one of their operands'.
const ONE_OF = new Set(['||', '&&', '??', '?', '?:', ',', '('])
// The operators besides `=` and `,` whose value is one of two operands' (a choice's two arms).
const OPERAND_VALUE = new Set(['||', '&&', '??', '?:'])
// The operators of two numbers and of one; a compound assignment stores its operation of the target and the value.
const NUM_BINARY = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>']), NUM_UNARY = new Set(['u-', 'u+', '~'])
const COMPOUND_NUM = new Set([...NUM_BINARY].map(op => op + '='))
// Those that read an operand as its integer, and those a count under them still rises by.
const WORD_OPS = new Set(['&', '|', '>>>', '>>', '<<']), RISING = new Set(['+', '*', '%', '&', '|', '>>>', 'postfix', '++'])
// What an expression without effects is made of: a choice among its operands, arithmetic over them; the statements around it.
const CHOICES = new Set(['?:', '&&', '||', '??', ',', '(', '!', 'typeof']), STATEMENTS = new Set([';', 'for', 'while', 'do', 'if'])
const ARITHMETIC = new Set([...NUMBER_OPS, 'u-', 'u+', '+', '<', '>', '<=', '>=', '==', '!=', '===', '!==', 'strcat', '`'])
// The operators that may change what a path reads, beside the assignments.
const STILL = new Set(['()', 'new', 'delete', 'await', 'yield', '++', '--', '+1', '-1'])
// The properties a number, a boolean or a BigInt has: `x.p` of one outside them is undefined.
const PRIMITIVE_METHODS = new Set(['toString', 'toFixed', 'toExponential', 'toPrecision', 'valueOf', 'toLocaleString', 'constructor'])
// The tests of `Object.prototype`: a truth value whatever the receiver's kind.
const OBJECT_PROTO_TESTS = new Set(['hasOwnProperty', 'propertyIsEnumerable', 'isPrototypeOf'])
const ARRAY_CALLBACKS = new Set(['map', 'filter', 'forEach', 'find', 'findLast', 'findIndex', 'findLastIndex', 'some', 'every', 'flatMap'])
// A method of a Set's or a Map's table, or an array's push: on a receiver of that kind it runs none of the program's code
// and shrinks no array.
const TABLE_METHODS = { [K.MAP]: new Set(['get', 'has', 'set', 'delete']), [K.SET]: new Set(['has', 'add', 'delete']), [K.ARRAY]: new Set(['push']) }
// The kinds walked without running the program's code.
const WALKED = new Set([K.ARRAY, K.SET, K.MAP, K.TYPED, K.STRING]), PLAIN_OBJECTS = new Set([K.OBJECT])
// The calls that make an array, and the literals that may hold one a function returns.
const BUILDS = new Set(['Array.from', 'Array.of', 'new.Array']), RETURNED = new Set(['{}', '[', ':'])
// A built-in class's tag (BigInt64Array and BigUint64Array share an aux); a tag's name; the tags `typeof` answers each text for.
const INSTANCE_TAGS = new Map([['Array', K.ARRAY], ['Map', K.MAP], ['Set', K.SET], ['ArrayBuffer', K.BUFFER],
  ...['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
    'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'].map(c => [c, K.TYPED])])
const TAG_NAME = Object.fromEntries(Object.entries(K).map(([name, tag]) => [tag, name.toLowerCase()]))
const TYPEOF_TAGS = new Map([['number', bitOf(K.NUMBER)], ['string', bitOf(K.STRING)], ['boolean', bitOf(K.BOOL)], ['bigint', bitOf(K.BIGINT)], ['function', bitOf(K.CLOSURE)],
  ['object', TAGS & ~(bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT) | bitOf(K.CLOSURE) | bitOf(K.ABSENT))], ['undefined', NULL_BITS]])
const TYPEOF_NAME = Object.fromEntries(Object.entries(TYPEOF).map(([name, code]) => [code, name]))

function solveSummary(ast, { inits = [], openMembers = null, superReads = null, runtimeRoots = null, funcs, schemas, brandOf, classes, accessorNames = null, accessors = null, hidden = null, exported, answers = exported, imports, hostGlobals = [], moduleGlobals = new Map(), constString = () => null, constStrings = () => null, onLose = null, onOpen = null, discover = false, liftedProp = () => null, guardedClone = () => null, isConst = () => true, hasMethod = () => false, conversions = true, patternGroups = false, makerAsked = false, resizable = false, byCalls = true, byCallsNot = [], numericEntries = [] }) {
  // Numeric entry contracts restart the kind solve. Report its final losses,
  // not the discarded unknown-parameter solve's intermediate escapes, and the
  // arrays its final lengths open.
  const reportLose = onLose, losses = onLose ? [] : null
  if (onLose) onLose = (...loss) => losses.push(loss)
  const reportOpen = onOpen, opens = onOpen ? [] : null
  if (onOpen) onOpen = (...open) => opens.push(open)
  // Layouts determine storage; construction sites determine aliasing. Keep
  // separate slot facts for unrelated objects with identical property names.
  const hiddenOf = hidden?.size ? schemas.map(props => hidden.get(props)) : null   // by layout: the registry keys its lists, which the copy below leaves
  schemas = schemas.map(props => props.slice())
  let layoutCount = schemas.length, crowded = false
  const layouts = schemas.map((_, sid) => sid)
  // Behind the registry's layouts stands room for those the walks come upon: each takes the id the registry will give it.
  // The sites of constructions are numbered past it, and the first of them fills it.
  const roomEnd = discover && layoutCount + ROOM < SET_BASE ? layoutCount + ROOM : layoutCount
  const nextSite = () => { while (schemas.length < roomEnd) { layouts.push(schemas.length); schemas.push(SPARE) } return schemas.length }
  const sites = new Map(), objectKinds = new Map(), sitesByLayout = new Map()
  const untracked = new Set()        // layouts a construction made past the site capacity: objects no kind names
  const tops = [...inits, ast]
  const kinds = []                   // binding id (keyOf) → kind
  // Initializer contexts. A class initializer (`C⟨init⟩(self, …)`,
  // jzify/classes.js) is one function for a family: a derived class's
  // `super(…)` calls it on the derived instance, so its parameters join the
  // arguments of every subclass and a store `self.f = v` raises the slot of
  // every layout with the join. Called on one layout, the initializer is
  // walked for that layout under bindings of its own (the context's keys),
  // and each layout's slots hold what that class's construction stores. A
  // context key raises its base key too: the base keys keep the join for
  // the readers of the settled facts (the emitter compiles the one
  // function) and for the closures the body creates.
  // Reachability. A function or closure is walked once a walk reaches it: a
  // call binds its parameters (`bind`), the host holds it (an export, an
  // escaped or host-held callable) or a module initializer runs it. The rest
  // keep no kind: an API surface the program never exercises cannot hand
  // what it computes (a host import's result, say) to the allocations the
  // exercised surface shares.
  const reached = new Set()          // function names and closure ids a walk reaches
  const fresh = []                   // those reached since the last order, walked at the end of the round
  const reach = (scope) => { if (!reached.has(scope)) { reached.add(scope); fresh.push(scope); changed = true } }
  // The order of a round: a scope (a function's name, a closure's id, the module's statements) after
  // those that call it, so that what the calls hand on, argument by argument, crosses the program in one
  // round. In a circle of calls one scope goes ahead of a caller (`behind`): walked, it has not met all of
  // the round's arguments. The module's statements go first.
  const calls = new Map()            // scope → the scopes it binds
  let order = [], callsMoved = true
  const behind = new Set()
  const called = (scope) => {
    const from = current ?? MODULE
    let to = calls.get(from)
    if (!to) calls.set(from, to = new Set())
    if (!to.has(scope)) { to.add(scope); callsMoved = true }
  }
  const orderCalls = () => {
    const at = new Map(), ended = []
    const visit = (root) => {
      const open = [], rest = []     // the scopes entered and not left; the calls of each not yet followed
      const enter = (scope) => { if (!at.has(scope)) { at.set(scope, 0); open.push(scope); rest.push([...(calls.get(scope) ?? [])].reverse()) } }
      for (enter(root); open.length;) { const left = rest[open.length - 1]; if (left.length) enter(left.pop()); else { ended.push(open.pop()); rest.pop() } }
    }
    for (const scope of reached) visit(scope)
    visit(MODULE)
    order = ended.reverse()
    for (let i = 0; i < order.length; i++) at.set(order[i], i)
    behind.clear()
    for (const [from, to] of calls) if (at.has(from)) for (const scope of to) if (at.get(scope) <= at.get(from)) behind.add(scope)
    callsMoved = false; fresh.length = 0
  }
  const INIT_SUFFIX = CLASS_T + CLASS_T + 'init'
  const isInit = (name) => typeof name === 'string' && name.endsWith(INIT_SUFFIX)
  const initContexts = new Map()     // initializer → Map(layout → context { fn, layout, keys: Map(base key → context key) })
  const plainInits = new Set()       // initializers also called on a receiver of several layouts, or of none: walked under the join too
  const ctxBase = []                 // context key → its base key
  let activeCtx = null               // the context whose walk is in progress
  const opaqueSchemas = new Set() // schemas whose identity is lost at a value join
  const fields = []                  // dense construction sid → kind[]
  // The string literals stored in each slot, per construction sid: absent where
  // nothing is stored yet, null once a store of any other value reaches it.
  const slotLits = []
  const results = new Map()          // function name or closure id → kind
  const closures = new Map()         // `=>` node → closure id
  const closureParams = []           // closure id → param names
  const closureBodies = []           // closure id → body
  const escaped = new Set()          // closure ids and function names whose callers are unknown
  const sidByKey = new Map(schemas.map((props, sid) => [schemaKey(props, brandOf(sid)), sid]))
  /** A literal's static keys and its brand: `{ props, brand }`, or null when a key is computed or spread. */
  const literalShape = (n) => {
    const props = []
    let brand = null
    for (let i = 1; i < n.length; i++) {
      const p = n[i]
      const key = typeof p === 'string' ? p : Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string' ? p[1] : null
      if (key === null) return null
      if (isBrand(key)) brand = key; else props.push(key)
    }
    return { props: canonicalKeyOrder(props), brand }
  }
  const byProp = new Map()
  schemas.forEach((props, sid) => props.forEach((p, i) => { let b = byProp.get(p); if (!b) byProp.set(p, b = []); b.push([sid, i]) }))
  const objectSite = (node, layout) => {
    if (layout >= 0) meet(FOLD, layout)
    if (layout < 0 || foldedLayouts.has(layout)) return layout
    // a literal a factory makes, walked for one `new`: that call's own site
    if (activeCtx !== null && activeCtx.made) { let own = activeCtx.made.get(node); if (!own) activeCtx.made.set(node, own = {}); node = own }
    let byLayout = sites.get(node)
    if (!byLayout) sites.set(node, byLayout = new Map())
    let sid = byLayout.get(layout)
    if (sid !== undefined) return sid
    let ids = sitesByLayout.get(layout)
    if (!ids) sitesByLayout.set(layout, ids = [])
    sid = ids.length ? nextSite() : layout
    if (sid >= SET_BASE) { poisonSchema(layout); untracked.add(layout); return -1 }  // retain conservative storage at capacity
    if (ids.length) {
      schemas.push(schemas[layout]); layouts.push(layout)
      schemas[sid].forEach((p, i) => byProp.get(p).push([sid, i]))
    }
    ids.push(sid); byLayout.set(layout, sid)
    return sid
  }
  const objectKind = (node, sid) => {
    const k = kind(K.OBJECT, sid)
    objectKinds.set(node, merge(objectKinds.get(node) ?? K.NONE, k))
    return k
  }
  // Public entry points stay fixed throughout the analysis. Reuse the census
  // instead of enumerating the export registry at every call and every round.
  const funcByName = new Map(), exportedNames = new Set(), answering = new Set()
  for (const f of funcs) { funcByName.set(f.name, f); if (exported(f)) { exportedNames.add(f.name); if (answers(f)) answering.add(f.name) } }
  // (what the runtime calls by name it hands anything)
  for (const name of runtimeRoots ?? []) if (funcByName.has(name)) escaped.add(name)
  let changed = false
  // Which scopes a round walks. A walk reads facts and raises facts, so a scope whose every fact stands as its last walk
  // read it has nothing to add: a round leaves it out. What a walk reads is noted with the count of the moves made by
  // then (`meet`), a fact that moves takes the next count and asks for another round (`move`), and a
  // scope is due where one it read has moved since (`isDue`). The marks say which walks to leave out and nothing else: a
  // fixpoint is a round that walked every scope and moved no fact, so a mark forgotten costs a round and never a fact.
  // A fact is a number in a space: a binding by its key; a layout's site by its sid, what its slots hold and what stands
  // beside them (SITE), whether it is lost to the walk or the host's (LOST), what the host may do with it (HOST); a layout,
  // whether its sites fold into one (FOLD), which of them are lost (KIN); a cell by its root, what it holds (CELL) and how
  // long its arrays are (LENGTH), whether its joins drop an identity without losing it (QUIET); a callable by `callNo`; the
  // hulls of a function's arguments; a name's own hull; a name as a member's, whether an object may hold one of its own
  // under it (MEMBER), what stores beside slots put there (UNDER); the few facts of the whole program. One that only ever
  // turns is met while it has not.
  const NAME = 0, SITE = 1, LOST = 2, HOST = 3, FOLD = 4, KIN = 5, CELL = 6, LENGTH = 7, CALL = 8, ARGS = 9, HULL = 10, MEMBER = 11, UNDER = 12, WORLD = 13, QUIET = 14
  const RESULT = 0, FLAGS = 1, OWNS = 2, THIS = 3, CONTEXTS = 4, CAPTURES = 5, ITSELF = 6     // of a callable: what it answers, who may call it, its own properties, its `this`, …
  // objects of no layout, functions out of sight, accessors beside slots, classes made, deletes of any shape's; of `wildStore` its four joins
  const FOREIGN = 0, LOOSE = 1, BESIDE = 2, MADE = 3, DELETED = 4, WILD = 5, INDEXED = 6, ANYWHERE = 7, ASIDE = 8
  const movedAt = Array.from({ length: 15 }, () => NO_MARKS), readIn = Array.from({ length: 15 }, () => NO_MARKS)   // by space, then number: the last move; the last walk that read it
  const readsOf = [], walkOf = []   // by a scope's number: what its last walk read, a fact and the moves made by then in turn; that walk's number
  const TAIL = -1                   // (the round's own steps, behind its walks)
  const notes = []                  // what the walk under way has read, where it is to note it (`marking`): the first `noteCount` numbers
  let clock = 0, walks = 0, marking = false, noteCount = 0, walking = TAIL
  const move = (space, id) => {
    if (DBG_INVARIANTS && confirming && !changed) unmarked = new Error('summary: a walk left out as not due had something to add')   // (told from here: the path to the fact is the error's)
    let at = movedAt[space]; if (id >= at.length) movedAt[space] = at = roomier(at, id)
    at[id] = ++clock; changed = true
  }
  let confirming = false, unmarked = null   // in a round of every scope behind one that moved nothing; what the first move of such a one throws
  const meet = (space, id) => {
    if (!marking) return
    let at = readIn[space]; if (id >= at.length) readIn[space] = at = roomier(at, id)
    if (at[id] === walks) return
    at[id] = walks
    notes[noteCount++] = id * 16 + space; notes[noteCount++] = clock
  }
  const isDue = (scope) => {
    const read = readsOf[scopeNo(scope)]
    if (read === undefined) return true
    for (let i = 0; i < read.length; i += 2) { const fact = read[i]; if (movedAt[fact & 15][fact >>> 4] > read[i + 1]) return true }   // (one that never moved may have no place in its row)
    return false
  }
  const nameNos = new Map(), nameNo = (name) => { let n = nameNos.get(name); if (n === undefined) nameNos.set(name, n = nameNos.size); return n }
  const scopeNos = new Map(), scopeNo = (id) => { let n = scopeNos.get(id); if (n === undefined) scopeNos.set(id, n = scopeNos.size); return n }
  const callNo = (id, part) => scopeNo(id) * 8 + part
  /** What a walk found of its own scope asks for another walk of it. */
  const again = () => { const own = callNo(walking, ITSELF); meet(CALL, own); move(CALL, own) }
  // What a scope asks of a binding, of a callable, of a function's arguments, of a name's hull.
  const kindAt = (key) => { if (key === null) return undefined; meet(NAME, key); return kinds[key] }
  const answerOf = (id) => { meet(CALL, callNo(id, RESULT)); return results.get(id) ?? K.NONE }
  const hasEscaped = (id) => escaped.has(id) || (meet(CALL, callNo(id, FLAGS)), false)
  const isHosts = (id) => hostClosures.has(id) || (meet(CALL, callNo(id, FLAGS)), false)
  const callerUnseen = (id) => escaped.has(id) || isHosts(id)
  const ownOf = (id) => { meet(CALL, callNo(id, OWNS)); return closureProps.get(id) }
  const argsOf = (name) => { meet(ARGS, scopeNo(name)); return argRanges.get(name) }
  const hullOf = (name) => { meet(HULL, nameNo(name)); return hulls.get(name) }
  const isLoose = () => loose || (meet(WORLD, LOOSE), false)

  // Whether a value of several kinds may be a function: one the walk follows has left its sight, but for what emitted code hands
  // on (a dispatcher's result), or the program meets one no id names: a bound one, an iterator's own, a collection's method read as a value.
  let loose = false
  const loosen = () => { if (!loose) { loose = true; move(WORLD, LOOSE) } }
  const looseFunction = () => { loosen(); return kind(K.CLOSURE) }
  const escapeId = (id) => { if (!loose && !inDispatcher()) loosen(); if (!escaped.has(id)) { escaped.add(id); move(CALL, callNo(id, FLAGS)); escape(results.get(id) ?? K.NONE); for (const k of closureProps.get(id)?.values() ?? []) escape(k); escape(closureWild.get(id) ?? K.NONE) } }
  // Members use existing scope keys: names for declared functions, numeric
  // IDs for anonymous closures. Taking a function's address preserves its
  // identity; only an unknown use opens its parameters.
  // Two closures joined are a closure set (a dispatch table's members, an
  // array of handlers): a call through the join calls each member. The
  // set's id is interned above SET_BASE; `membersOf` reads either form. A
  // set past CLOSURE_SET_MAX members escapes them all instead (a wrapper's
  // callback parameter collects every callback the program passes it).
  const SET_MAX = 64, CLOSURE_SET_MAX = 1024
  const closureSets = [], closureSetIds = new Map(), closureSetNext = []
  const singles = []             // closure id → [id], the one-member list, allocated once
  const membersOf = (id) => id >= SET_BASE ? closureSets[id - SET_BASE] : singles[id] ?? (singles[id] = [id])
  // (`lent`: the list is the caller's own, copied where the set is new)
  const closureSet = (ids, lent = false) => {
    // Named singletons keep their direct lookup. Other sets use a numeric
    // bucket, with exact member equality so collisions cannot join identities.
    let key = ids.length === 1 && typeof ids[0] === 'string' ? ids[0] : ids.length
    if (typeof key === 'number') for (const member of ids) {
      if (typeof member === 'number') key = Math.imul(key ^ member, 16777619)
      else {
        for (let i = 0; i < member.length; i++) key = Math.imul(key ^ member.charCodeAt(i), 16777619)
        key = Math.imul(key ^ member.length, 16777619)
      }
    }
    const head = closureSetIds.get(key)
    let id = head
    while (id !== undefined) {
      const prior = closureSets[id - SET_BASE]
      let same = prior.length === ids.length
      for (let i = 0; same && i < ids.length; i++) same = prior[i] === ids[i]
      if (same) return id
      id = closureSetNext[id - SET_BASE]
    }
    if (SET_BASE + closureSets.length >= UNKNOWN) { for (const member of ids) escapeId(member); return UNKNOWN }
    id = SET_BASE + closureSets.length
    closureSetNext.push(head); closureSets.push(lent ? ids.slice() : ids); closureSetIds.set(key, id)
    return id
  }
  const namedClosure = name => closureSetIds.get(name) ?? closureSet([name])
  const unions = new Map()       // `a * 65536 + b` → the union's id, computed once per pair
  const unionClosures = (a, b) => {
    const pair = a * 65536 + b
    let id = unions.get(pair)
    if (id !== undefined) return id
    const left = membersOf(a), right = membersOf(b)
    const small = left.length < right.length ? left : right, large = small === left ? right : left
    // Members are sorted and unique. A subset adds nothing: reuse its superset
    // without constructing a Set, sorting a copy or serializing the same list.
    let i = 0, j = 0, ids
    while (i < large.length && j < small.length) {
      if (large[i] === small[j]) { i++; j++ }
      else if (memberBefore(large[i], small[j])) i++
      else break
    }
    if (j === small.length) ids = large
    else {
      ids = []; i = 0; j = 0
      while (i < left.length && j < right.length) {
        if (left[i] === right[j]) { ids.push(left[i++]); j++ }
        else if (memberBefore(left[i], right[j])) ids.push(left[i++])
        else ids.push(right[j++])
      }
      while (i < left.length) ids.push(left[i++])
      while (j < right.length) ids.push(right[j++])
    }
    if (ids.length > CLOSURE_SET_MAX || SET_BASE + closureSets.length >= UNKNOWN) { for (const id of ids) escapeId(id); id = UNKNOWN }
    else if (ids === left) id = a
    else if (ids === right) id = b
    else id = closureSet(ids)
    unions.set(pair, id); unions.set(b * 65536 + a, id)
    return id
  }
  // Objects joined retain a bounded set of construction sites: a placeholder
  // `{}` and the object replacing it, a union of record variants. A read
  // through the set is the member shapes' slot, a store reaches each member,
  // a call each member's closure. Sets share the closure sets' id space
  // above SET_BASE (the kind's tag tells them apart). More than SET_MAX sites
  // loses their identity. Queries publish the common
  // layout when all sites agree (query.js `pub`), otherwise an unknown shape.
  const shapeUnions = new Map()   // `a * 65536 + b` → the union's id, computed once per pair
  const shapesOf = (id) => id >= SET_BASE ? closureSets[id - SET_BASE] : singles[id] ?? (singles[id] = [id])
  /** The one shape of an object kind, or UNKNOWN for a set or an unknown shape. */
  const sidOf = (k) => tagOf(k) === K.OBJECT && paramOf(k) < SET_BASE ? paramOf(k) : UNKNOWN
  const unionShapes = (a, b) => {
    // a site of a folded layout is the layout (the memo below holds no answer from before a fold)
    a = canonSid(a); b = canonSid(b)
    if (a === b) return a
    const pair = a * 65536 + b
    const id = shapeUnions.get(pair)
    return id === undefined ? createShapeUnion(a, b, pair) : id
  }
  // The cache hit above has no captured locals. Only a new union builds the
  // member list and the closure used if that list exceeds the shape limit.
  const appendShapes = (out, sites) => {
    for (let i = 0; i < sites.length; i++) {
      const sid = canonSid(sites[i])
      if (!out.includes(sid)) out.push(sid)
    }
    return out
  }
  const createShapeUnion = (a, b, pair) => {
    let id, ids = appendShapes(appendShapes([], shapesOf(a)), shapesOf(b)).sort((x, y) => x - y)
    if (ids.length > SET_MAX) {
      for (const sid of ids) foldLayout(layouts[sid])
      ids = appendShapes([], ids).sort((x, y) => x - y)
    }
    if (ids.length === 1) id = ids[0]
    else if (ids.length > SET_MAX || SET_BASE + closureSets.length >= UNKNOWN) { losingAs('joined with more shapes than the summary keeps', () => { for (const sid of ids) loseShape(sid) }); id = UNKNOWN }
    else id = closureSet(ids)
    shapeUnions.set(pair, id); shapeUnions.set(b * 65536 + a, id)
    return id
  }
  // A join that loses a parameter loses what it named: a closure joined with
  // another kind is called through the join, which binds nothing, so it is
  // called from where the summary cannot see; an array joined with another
  // kind is stored to through the join. Two arrays joined share one cell
  // from then on (`unify`), so a store through either reaches both.
  const merge = (a, b, quiet = false) => {
    a = canon(a); b = canon(b)
    if (tagOf(a) === tagOf(b) && paramOf(a) !== UNKNOWN && paramOf(b) !== UNKNOWN && paramOf(a) !== paramOf(b) && primArray(a) === primArray(b) && (celled(a) || tagOf(a) === K.CLOSURE || tagOf(a) === K.OBJECT)) {
      const shared = celled(a) ? unify(paramOf(a), paramOf(b)) : tagOf(a) === K.CLOSURE ? unionClosures(paramOf(a), paramOf(b)) : unionShapes(paramOf(a), paramOf(b))
      if (shared !== UNKNOWN) { a = (a & ~UNKNOWN) | shared; b = (b & ~UNKNOWN) | shared }
    }
    const j = join(a, b)
    if (paramOf(j) === UNKNOWN && !quiet) {
      // A primitive beside an array (a parser's token or node) keeps the
      // array's cell: a read through the join reaches the elements, a store
      // the cell, as through the array (`primArray`); two arrays share theirs.
      if ((j & TAGS & ~NULL_BITS & ~(PRIM_BITS | bitOf(K.ARRAY))) === 0 && hasTag(j, K.ARRAY) && (j & PRIM_BITS) !== 0) {
        const ca = arrayCell(a), cb = arrayCell(b)
        const c = ca !== UNKNOWN && cb !== UNKNOWN ? unify(ca, cb) : ca !== UNKNOWN && !hasTag(b, K.ARRAY) ? ca : cb !== UNKNOWN && !hasTag(a, K.ARRAY) ? cb : UNKNOWN
        if (c !== UNKNOWN) return (j & ~UNKNOWN) | c
      }
      const da = isDict(a), db = isDict(b)
      if ((da || db) && (j & TAGS & ~NULL_BITS & ~MIXABLE_TAGS) === 0) {
        const c = da && db ? unify(paramOf(a), paramOf(b)) : cell(paramOf(da ? a : b))
        if (!(da && db)) { addCellObject(c, da ? b : a); if (hasTag(da ? b : a, K.HASH) && shapeCells.delete(c)) move(CELL, c) }
        return (j & ~UNKNOWN) | c
      }
      // A shape beside primitives (`typeof x === 'string' && fn`, `found || false`)
      // or a typed array (a method of several classes, one returning its buffer)
      // keeps its identity in a cell of its own: a read or store through the
      // join reaches the shape, as through a dictionary that may hold it.
      if ((j & TAGS & ~NULL_BITS & ~MIXABLE_TAGS) === 0 && (sidOf(a) !== UNKNOWN || sidOf(b) !== UNKNOWN || tagOf(a) === K.OBJECT && paramOf(a) !== UNKNOWN || tagOf(b) === K.OBJECT && paramOf(b) !== UNKNOWN)) {
        const c = mixedCell(a, b, !hasTag(a, K.HASH) && !hasTag(b, K.HASH))
        addCellObject(c, a); addCellObject(c, b)
        return (j & ~UNKNOWN) | bitOf(K.HASH) | c
      }
      lose(a, b); lose(b, a)
    }
    return paramOf(j) === UNKNOWN && hasTag(j, K.HASH) && holdsNoDict(a) && holdsNoDict(b) ? j & ~bitOf(K.HASH) : j
  }
  // (the tag of a cell of `shapeCells` goes with the cell: it names no dictionary)
  const holdsNoDict = (k) => !hasTag(k, K.HASH) || tagOf(core(k)) === K.ANY && paramOf(k) !== UNKNOWN && shapeCells.has(cell(paramOf(k)))
  const mixedCells = new Map()   // smaller kind → Map(larger kind → its cell)
  // (`shapes`: no operand is a dictionary, so the cell is one of `shapeCells`)
  const mixedCell = (a, b, shapes) => {
    // Joins replay every round. Keep numeric keys instead of formatting the
    // same pair each time; ordering gives both operand orders one entry.
    if (a > b) { const prior = a; a = b; b = prior }
    let pairs = mixedCells.get(a)
    if (!pairs) mixedCells.set(a, pairs = new Map())
    let id = pairs.get(b)
    if (id === undefined) { id = elems.length; elems.push(K.NONE); ownElems.push(K.NONE); cellUp.push(id); pairs.set(b, id); if (shapes) shapeCells.add(id) }
    return cell(id)
  }
  // Why a shape is being lost, for the advisory (`onLose`): the outermost
  // cause of a cascade names the root.
  let losing = null, site = null, giver = null   // the statement being walked names the site of a loss
  const losingAs = (why, f, value, state) => { if (losing) return f(value, state); losing = why; try { return f(value, state) } finally { losing = null } }
  const lose = (k, other = null) => {
    if (paramOf(k) === UNKNOWN) return
    // Joins run throughout the fixpoint; only an advisory needs their reason.
    if (!onLose || losing) { escape(k); return }
    losingAs(other === null || tagOf(other) === K.ANY ? 'joined with an unknown value' : `joined with a ${TAG_NAME[tagOf(other)]} value`, escape, k)
  }
  const slotRow = (sid) => fields[sid] ??= new Array(schemas[sid].length).fill(K.NONE)
  const slots = (sid) => { meet(SITE, sid); return slotRow(sid) }
  // The count and bytes every typed array stored into a slot was made with
  // (typedShapeOf at the store), OPEN_SHAPE once a store of another or of an
  // unknown size reaches it: a typed array's length is fixed for its life.
  const slotShapes = []
  const OPEN_SHAPE = { len: -1, bytes: -1, size: -1 }
  const sameShape = (a, b) => a.len === b.len && a.bytes === b.bytes && a.size === b.size
  const raiseSlotShape = (sid, i, k, shape) => {
    if (!hasTag(k, K.TYPED)) return
    const a = slotShapes[sid] ??= [], old = a[i]
    const next = old === undefined ? shape ?? OPEN_SHAPE : shape && sameShape(old, shape) ? old : OPEN_SHAPE
    if (next !== old) { a[i] = next; move(SITE, sid) }
  }
  // The same of an array's elements, by cell root: the shape every typed array
  // stored as an element was made with (`shape`, typedShapeOf at the store), open
  // once one of another or of no known size is stored (a copy of another array's
  // elements, a value of any kind).
  const elemShapes = []
  const raiseElemShape = (id, k, shape) => {
    if (!hasTag(k, K.TYPED)) return
    const old = elemShapes[id]
    const next = old === undefined ? shape ?? OPEN_SHAPE : shape && sameShape(old, shape) ? old : OPEN_SHAPE
    if (next !== old) { elemShapes[id] = next; move(CELL, id) }
  }
  // A binding some definition of which names BigInt among a bounded set: the
  // member the join to ANY erases (`n = BigInt(n)` on one path of a parameter
  // of every kind), kept for the result contract's certain-return walk.
  const certainKeys = new Set()
  // A binding a Boolean reaches beside the unknown kind, which names every tag
  // and so cannot say it: the emitter keeps its Booleans as atoms (the kind of
  // a union of named tags says so itself).
  const boolKeys = new Set()
  // A binding that holds a primitive on one path and an array on another
  // (`if (!mem) mem = 8` before `mem = new Array(mem)`, a parameter taking
  // a count or a list): one kind holds one cell, so the join cannot name the
  // array's, and a store through the joined kind would miss it. The join is
  // lazy: the binding records the arrays it mixes, and only a read that
  // retains the joined kind, unrefined, escapes them (readName). A test, or a
  // read a `typeof` refines to one of them, keeps the elements precise.
  // The same holds of an object's field (`{ memory: 16 }` then `o.memory =
  // history`) and of a property stored beside the layout.
  const mixed = new Map()        // binding id → the array kinds it mixes with primitives (none nullable: the binding's own kind says so)
  // A layout's tables: sid → (slot → the same) for its fields, sid → (prop → the
  // same) for the properties beside it. (Keyed by the pair, never by a string the
  // pair makes: a key a slot raise or a member read builds is an allocation the
  // self-hosted compiler keeps.)
  const mixedSlots = new Map()
  const mixedSides = new Map()
  const NO_MIX = new Map(), NO_ARRAYS = []   // (read-only: a miss iterates these, never allocates)
  const PRIMITIVE_BITS = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT) | NULL_BITS
  const primitiveOnly = (k) => (k & TAGS) !== 0 && (k & TAGS & ~PRIMITIVE_BITS) === 0
  const mixPrimitive = (k) => primitiveOnly(k) && (k & TAGS & ~NULL_BITS) !== 0
  const mixedArray = (k) => tagOf(k) === K.ARRAY && paramOf(k) !== UNKNOWN && !hasTag(k, K.HASH)
  // the kinds a mix can hold: one of another kind beside them, and it is none
  const mixable = (k) => (k & TAGS & ~(PRIMITIVE_BITS | bitOf(K.ARRAY))) === 0
  // the join of primitives with an array whose cell a record names (a mixed binding's own kind)
  const primArrayJoin = (k) => hasTag(k, K.ARRAY) && paramOf(k) === UNKNOWN && mixable(k)
  // (`outer`, `sid`: a layout's table, made where its first mix starts)
  const mixMoved = (key, outer, sid) => { if (outer === null) move(NAME, key); else { move(SITE, sid); if (outer === mixedSides) move(UNDER, nameNo(key)) } }
  const listed = (arrays, k) => { const now = canon(k); for (let i = 0; i < arrays.length; i++) if (canon(arrays[i]) === now) return true; return false }
  const mixedJoinIn = (table, key, old, k, outer = null, sid = 0) => {
    let arrays = table.get(key)
    if (arrays) {
      if (mixedArray(k)) { if (!listed(arrays, core(k))) { arrays.push(core(k)); mixMoved(key, outer, sid) } return true }
      // a primitive beside an array (`primArray`): its array joins the mix
      if (primArray(k)) { const a = kind(K.ARRAY, paramOf(k)); if (!listed(arrays, a)) { arrays.push(a); mixMoved(key, outer, sid) } return true }
      if (primitiveOnly(k) || primArrayJoin(k) || (k & TAGS) === 0) return true
      // a value of another kind joins: the binding is no longer the mix the reads above follow
      table.delete(key); mixMoved(key, outer, sid)
      for (const a of arrays) losingAs('joined with a value of another kind', escape, a)
      return false
    }
    // (an array beside undefined or null alone is no mix: the join keeps its cell, as a nullable array)
    if (!(mixedArray(old) && (mixPrimitive(k) || primArrayJoin(k)) || mixedArray(k) && (mixPrimitive(old) || primArrayJoin(old)))) return false
    if (table === NO_MIX) outer.set(sid, table = new Map())
    table.set(key, [core(mixedArray(old) ? old : k)]); mixMoved(key, outer, sid)
    return true
  }
  const mixedJoinAt = (outer, sid, key, old, k) => mixedJoinIn(outer.get(sid) ?? NO_MIX, key, old, k, outer, sid)
  const mixedJoin = (key, old, k) => mixedJoinIn(mixed, key, old, k)
  // (a binding handed a mix's array: one that holds another kind too is no mix, as above)
  const mixWith = (key, a) => {
    if (!mixable(kinds[key] ?? K.NONE)) { losingAs('joined with a value of another kind', escape, a); return }
    const arrays = mixed.get(key)
    if (arrays === undefined) mixed.set(key, [a]); else if (listed(arrays, a)) return; else arrays.push(a)
    move(NAME, key)
  }
  // the arrays a layout's fields and side properties mix, escaped where the
  // layout's values leave through a path the reads above do not guard
  const escapeMixedOf = (sid) => {
    for (const arrays of (mixedSlots.get(sid) ?? NO_MIX).values()) for (const a of arrays) escape(a)
    for (const arrays of (mixedSides.get(sid) ?? NO_MIX).values()) for (const a of arrays) escape(a)
  }
  const raise = (values, key, k, quiet = false) => {
    const old = values[key] ?? K.NONE; let nk = values === kinds && mixedJoin(key, old, k) ? join(old, k) : merge(old, k, quiet)
    if ((values[key] ?? K.NONE) !== old) nk = merge(values[key], nk, true)   // the join raised the binding itself (an escaped closure's parameter)
    const was = values[key] ?? K.NONE
    if (nk !== was) { values[key] = nk; if (nk !== canon(was)) move(values === elems ? CELL : NAME, key) }
    if (values === kinds && hasTag(k, K.BIGINT) && !unbounded(k)) certainKeys.add(key)
    if (values === kinds && hasTag(k, K.BOOL) && (k & TAGS) !== TAGS) boolKeys.add(key)
    // The base key joins the contexts quietly while no walk reads it (the
    // emitter of the one function does); an initializer walked under the
    // join as well raises it as the walk does, so the two agree on one form.
    if (ctxBase[key] !== undefined) raise(values, ctxBase[key], k, plainInits.has(bindingScope[ctxBase[key]]) ? quiet : true)
  }
  const raiseResult = (key, k) => {
    // The iterator helpers answer at their call nodes (iterFrom, iterDrain):
    // their bodies run over sources without identity, and a return of one
    // whose kind is unknown would lose the record layout every mint shares.
    if (ITERATORS.has(key)) return
    if (escaped.has(key)) escape(k)
    if (activeCtx !== null && activeCtx.made && activeCtx.fn === key) { const was = activeCtx.result, now = merge(was, k); if (now !== was) { activeCtx.result = now; if (now !== canon(was)) move(CALL, callNo(key, RESULT)) } }
    const old = results.get(key) ?? K.NONE, nk = merge(old, k)
    if (nk !== old) { results.set(key, nk); if (nk !== canon(old)) move(CALL, callNo(key, RESULT)) }
  }
  // A closure stored under a name a conversion calls (`{ valueOf() { return 7n } }`,
  // ToPrimitive's) runs where no call names it: its callers are unknown, as an escaped one's.
  const raiseSlot = (sid, i, k, shape = null, lit) => { if (tagOf(k) === K.CLOSURE && CONVERSION_CALLS.has(schemas[sid][i])) escape(k); noteLits(sid, i, k, lit); raiseSlotShape(sid, i, k, shape); meet(HOST, sid); if (hostSchemas.has(sid)) { if (retainedSchemas.has(sid)) retain(k); escapeToHost(k) } if ((opaqueSchemas.has(sid) || hostSchemas.has(sid)) && !lostReadPrecise(schemas[sid][i])) losingAs('stored into an object whose shape is lost', escape, k); const a = slotRow(sid), old = a[i]; let nk = mixedJoinAt(mixedSlots, sid, i, old, k) ? join(old, k) : merge(old, k); if (a[i] !== old) nk = merge(a[i], nk, true); const was = a[i]; if (nk !== was) { a[i] = nk; if (nk !== canon(was)) { move(SITE, sid); forFolded(sid, s => raiseSlot(s, i, k, null, lit)) } } }
  // A store of nothing (a definite initializer's placeholder) leaves the set;
  // a literal string or integer joins it, up to SET_MAX of them; any other value ends it. A folded
  // layout's sites hold one set, whether or not the store changed the slot's kind.
  const noteLit = (sid, i, k, lit) => {
    if (k === K.NONE) return
    const row = slotLits[sid] ??= [], cur = row[i]
    if (cur === null) return
    if (cur !== undefined && cur.has(lit)) return
    move(SITE, sid)   // (the walks read the sets: a test of a tag, `mayPass`)
    if (lit == null || cur !== undefined && cur.size >= SET_MAX) row[i] = null
    else if (cur === undefined) row[i] = new Set([lit])
    else cur.add(lit)
  }
  const noteLits = (sid, i, k, lit) => {
    noteLit(sid, i, k, lit)
    const l = layouts[sid]
    if (!foldedLayouts.has(l)) return
    if (sid !== l) noteLit(l, i, k, lit)
    for (const site of sitesByLayout.get(l) ?? []) if (site !== sid && site !== l) noteLit(site, i, k, lit)
  }
  // A layout with more construction sites than a shape set holds is one shape:
  // its sites fold into it, and a fact raised on any of them reaches them all.
  const foldedLayouts = new Set()
  const forFolded = (sid, fn) => { const l = layouts[sid]; if (!foldedLayouts.has(l)) return; if (sid !== l) fn(l); else for (const site of sitesByLayout.get(l) ?? []) if (site !== l) fn(site) }
  const canonSid = (sid) => foldedLayouts.has(layouts[sid]) ? layouts[sid] : sid
  const foldLayout = (l) => {
    if (foldedLayouts.has(l)) return
    foldedLayouts.add(l); move(FOLD, l)
    // A union of sites of this layout answered a set before the fold: from now on it is the layout.
    shapeUnions.clear()
    for (const site of sitesByLayout.get(l) ?? []) {
      if (site === l) continue
      slotRow(site).forEach((k, i) => raiseSlot(l, i, k))
      for (const [p, k] of sideProps.get(site) ?? []) raiseSide(l, p, k)
      if (sideWild.has(site)) raiseSideWild(l, sideWild.get(site))
      if (openSchemas.has(site)) openSchema(l)
      if (indexedSchemas.has(site)) indexSchema(l)
      if (opaqueSchemas.has(site)) loseShape(l)
      if (hostSchemas.has(site)) escapeToHost(kind(K.OBJECT, l))
      const fi = iterSites.get(site)
      if (fi) { move(SITE, l); const fl = iterSites.get(l); iterSites.set(l, fl ? { src: merge(fl.src, fi.src), elem: merge(fl.elem, fi.elem) } : { src: fi.src, elem: fi.elem }) }
    }
    // A folded promise layout holds every promise, the runtime's own among them: none answers for its value.
    if (l === PROMISE_LAYOUT) for (const site of promiseSites.keys()) { promiseSites.set(site, ANY); move(SITE, site) }
  }
  const NO_SLOTS = []
  const openSchemas = new Set()
  const openSchema = sid => { if (!openSchemas.has(sid)) { openSchemas.add(sid); move(SITE, sid); forFolded(sid, openSchema) } }
  // The shapes some number-keyed store reaches: their keys added at run time
  // may be array indices, which enumerate ahead of every string.
  const indexedSchemas = new Set()
  const indexSchema = sid => { if (!indexedSchemas.has(sid)) { indexedSchemas.add(sid); move(SITE, sid); forFolded(sid, indexSchema) } }
  // A private name (`#x`) is hermetic: no computed key, foreign object or
  // host reaches it, and the only store is the class body's own `this.#x = v`,
  // which the walk sees by name (`poisonProp` through an unknown receiver).
  // A store under every name, or by code the summary cannot see, leaves it.
  const raiseAllSlots = (sid, k) => { openSchema(sid); const a = slotRow(sid), props = schemas[sid]; for (let i = 0; i < a.length; i++) if (!isPrivate(props[i])) raiseSlot(sid, i, k) }
  /** What a reader of slot `i`'s key gets: the slot's value, or under a getter a literal
   *  defines (`{ get x() {…} }`, the slot `x__get`) what the getter answers, which runs for it. */
  const keyRead = (sid, i) => { const p = schemas[sid][i]; return typeof p === 'string' && p.endsWith(ACCESSOR_GET) ? member(kind(K.OBJECT, sid), p.slice(0, -ACCESSOR_GET.length)) : slots(sid)[i] }
  /** The join of what a computed key can read of a shape: every key but the private names. */
  const keyedSlots = (sid) => { let k = K.NONE; const props = schemas[sid]; for (let i = 0; i < props.length; i++) if (!isPrivate(props[i])) k = merge(k, keyRead(sid, i)); return k }
  const poisonSchema = (sid) => raiseAllSlots(sid, ANY)
  // A store through a receiver of unknown shape reaches an object only after
  // the summary lost that object's schema: at a join (`opaqueSchemas`) or to
  // the host (`hostSchemas`). The store raises the slots of those schemas by
  // the stored value, and of any schema that joins either set later
  // (`poisonLost`); a schema every holder of which the summary still names is
  // untouched. `wildStore.values` joins every value stored under a computed key
  // through such a receiver, `wildStore.indexed` those and what it stored under a
  // number, `wildProps` the values stored under a literal name, `wildStore.any` all of
  // them: a read through a receiver of unknown shape, or of a lost object, sees them
  // (`member`).
  // Propagate each new effect once; newly lost sites replay it in poisonLost.
  // Poisoning is monotone within a run; the seeded rerun clears it all.
  // (`wildStore`: whether such a store ran, and the join of what it stored, a record
  // the readers keep by reference and the walk changes in place: published
  // before the solve runs, a value copied out would stay the first one)
  const wildStore = { all: false, values: K.NONE, indexed: K.NONE, any: K.NONE, beside: K.NONE }
  let pendingIndexed = false
  // The shapes a `delete` can reach: a known receiver's, and every lost shape
  // once a delete goes through a receiver of unknown shape. A field store on
  // any other shape needs no presence-mask update (emit-assign.js).
  const deletable = new Set()
  const deleteReach = { unknown: false }
  const mayDelete = (sid) => { if (!deletable.has(sid)) { deletable.add(sid); move(SITE, sid) } }
  const deleteAny = () => { if (!deleteReach.unknown) { deleteReach.unknown = true; move(WORLD, DELETED) } }
  const deletesAny = () => { if (!deleteReach.unknown) meet(WORLD, DELETED); return deleteReach.unknown }
  // The names a builtin stores into its target (`Object.assign(p, { y })`, a
  // literal-keyed `Object.defineProperty`): member stores no `p.y =` spells.
  const assignedProps = new Set()
  // The shapes whose own key set an operation reads: Object.keys and its kin,
  // for-in's key list, `in`, hasOwnProperty, a spread of several sources. On
  // any other shape a key that holds undefined reads as a missing one does
  // (plan/declare-unseen-keys.js). A lost shape's key set is read by code
  // the summary cannot see (lostSchema).
  const keysSeen = new Set()
  // The shapes a deep reader (deepReader) meets: the argument's and every
  // one its values reach.
  const deepRead = new Set()
  const copiedSchemas = new Set() // fields copied without their original slot identity
  const wildProps = new Map()   // literal name → the values stored under it through a receiver of unknown shape
  const lostSchema = (sid) => opaqueSchemas.has(sid) || hostSchemas.has(sid) || (meet(LOST, sid), false)
  /** An object kind whose every shape the summary can enumerate. */
  const knownShapes = (k) => tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN && !shapesOf(paramOf(k)).some(lostSchema)
  // Names stored beside a shape's slots (`o.x = v` on a shape without `x`):
  // the kinds under each name and under an unknown name, per shape, and under
  // each name across shapes for a receiver of unknown shape. A read of a name
  // outside the slots is what was stored there, absent otherwise.
  const sideProps = new Map()    // sid → Map<name, kind>
  const sideWild = new Map()     // sid → kind stored under an unknown name
  const sideByProp = new Map()   // name → kind stored beside any shape's slots
  let accessorsBeside = false    // whether an accessor's half is among them
  const accessorBeside = () => { if (!accessorsBeside) { accessorsBeside = true; move(WORLD, BESIDE) } }
  const sideOf = (sid, prop) => { meet(SITE, sid); return merge(sideProps.get(sid)?.get(prop) ?? K.NONE, sideWild.get(sid) ?? K.NONE) }
  // (a lost shape's object holds there besides what a receiver the summary cannot name stored, under the name or a key only the run knows)
  const besideSlots = (sid, prop) => { const k = sideOf(sid, prop); if (!lostSchema(sid)) return k; meet(UNDER, nameNo(prop)); meet(WORLD, WILD); return merge(k, merge(wildProps.get(prop) ?? K.NONE, wildStore.values)) }
  const anySideOf = (sid) => { meet(SITE, sid); let k = lostSchema(sid) ? merge((meet(WORLD, ANYWHERE), wildStore.any), sideWild.get(sid) ?? K.NONE) : sideWild.get(sid) ?? K.NONE; for (const pk of sideProps.get(sid)?.values() ?? []) k = merge(k, pk); return k }
  const sideLost = (sid, k) => { meet(HOST, sid); if (hostSchemas.has(sid)) { if (retainedSchemas.has(sid)) retain(k); escapeToHost(k) } if (opaqueSchemas.has(sid) || hostSchemas.has(sid)) losingAs('stored into an object whose shape is lost', escape, k) }
  const raiseSide = (sid, prop, k) => {
    sideLost(sid, k)
    if (lostReads.has(prop)) escape(k)
    if (LANGUAGE_CALLS.has(prop) && hasTag(k, K.CLOSURE)) escape(k)   // (run where no call names it, as `raiseSlot`'s)
    let m = sideProps.get(sid); if (!m) sideProps.set(sid, m = new Map())
    const old = m.get(prop) ?? K.NONE, nk = mixedJoinAt(mixedSides, sid, prop, old, k) ? join(old, k) : merge(old, k); if (nk !== old) { m.set(prop, nk); if (nk !== canon(old)) { move(SITE, sid); forFolded(sid, s => raiseSide(s, prop, k)) } }
    const oldAll = sideByProp.get(prop) ?? K.NONE, nkAll = merge(oldAll, k); if (nkAll !== oldAll) { sideByProp.set(prop, nkAll); if (nkAll !== canon(oldAll)) move(UNDER, nameNo(prop)); if (accessorName(prop)) accessorBeside() }
  }
  // (`wildStore.beside`: the join of every shape's, as `sideByProp` a name's)
  const raiseSideWild = (sid, k) => { sideLost(sid, k); const old = sideWild.get(sid) ?? K.NONE, nk = merge(old, k); if (nk !== old) { sideWild.set(sid, nk); if (nk !== canon(old)) { const b = merge(wildStore.beside, nk); if (b !== wildStore.beside) { wildStore.beside = b; move(WORLD, ASIDE) } move(SITE, sid); forFolded(sid, s => raiseSideWild(s, nk)) } } }
  const wildAnywhere = (k) => { const old = wildStore.any, nk = merge(old, k); if (nk !== old) { wildStore.any = nk; if (nk !== canon(old)) move(WORLD, ANYWHERE) } }
  const wildIndexed = (k) => { const old = wildStore.indexed, nk = merge(old, k); if (nk !== old) { wildStore.indexed = nk; if (nk !== canon(old)) move(WORLD, INDEXED) } wildAnywhere(nk) }
  const poisonProp = (prop, v = ANY) => {
    const old = wildProps.get(prop) ?? K.NONE, k = merge(old, v)
    if (k === old) return
    wildProps.set(prop, k); wildAnywhere(k); if (k !== canon(old)) move(UNDER, nameNo(prop))
    for (const [sid, i] of byProp.get(prop) ?? NO_SLOTS) if (opaqueSchemas.has(sid) || hostSchemas.has(sid)) raiseSlot(sid, i, k)
  }
  const poisonLost = (sid) => {
    if (wildStore.all) { raiseAllSlots(sid, wildStore.values); shadowAny(sid, wildStore.values) }
    if (pendingIndexed) storeIndexed(sid, wildStore.indexed, false)
    if (wildProps.size) schemas[sid].forEach((p, i) => { const k = wildProps.get(p); if (k !== undefined) raiseSlot(sid, i, k) })
  }
  // An object of a shape the registry never named: a JSON value, or a literal
  // it did not register. Its fields read as any value through a receiver of
  // unknown shape (`member`).
  let foreignObjects = false
  const foreignProps = new Set()
  const foreignProp = (name) => { if (!foreignProps.has(name)) { foreignProps.add(name); move(MEMBER, nameNo(name)) } }
  const kindOfValue = (v) => { if (v === VAL.OBJECT && !foreignObjects) { foreignObjects = true; move(WORLD, FOREIGN) } return kindOfVal(v) }
  // A closure's parameter names, a default's among them (`(a, b = 1) =>`); a pattern is unnamed.
  // A rest parameter (jzify desugars every pattern parameter into one) is
  // null in the list, its position in `.rest`: it collects the arguments
  // from there on.
  const withRest = (names) => { const i = names.indexOf(null); if (i >= 0) names.rest = i; return names }
  const paramNames = (params) => {
    const raw = extractParams(params)
    const names = withRest(raw.map(p => typeof p === 'string' ? p : Array.isArray(p) && p[0] === '=' && typeof p[1] === 'string' ? p[1] : null))
    const rest = raw.find(p => Array.isArray(p) && p[0] === '...' && typeof p[1] === 'string')
    if (rest) names.restName = rest[1]
    return names
  }
  const defaultsOf = (params) => { let d = null; for (const p of extractParams(params)) if (Array.isArray(p) && p[0] === '=' && typeof p[1] === 'string') (d ??= {})[p[1]] = p[2]; return d }
  const receiverScopes = new Set(), receivers = new Map()
  const closureDefaults = []         // closure id → { name: default expression } or null
  // A closure is keyed by its `=>` node, and by its body: emission may hand
  // the query a rebuilt `=>` wrapper around the same body (a method's staged
  // receiver).
  const closuresByBody = new Map()   // body node → closure id
  const closureId = (node) => {
    let id = closures.get(node)
    if (id === undefined) { id = closureParams.length; closures.set(node, id); if (DBG_INVARIANTS) assertOwnBody(node, closuresByBody); closuresByBody.set(node[2], id); closureParams.push(paramNames(node[1])); closureDefaults.push(defaultsOf(node[1])); closureBodies.push(node[2]) }
    return id
  }
  // An array's element kind, and a map's value kind, lives in a cell its
  // construction site owns; every store and push joins into it, so a read sees
  // every element the program can put there. Cells joined are one cell (a
  // union-find over ids); a kind names a cell by any id in it, `canon` by the root.
  // A dictionary joined with an object: the dictionary's cell names the
  // entries, the object's shapes are lost. Its reads join both.
  // A dictionary cell survives a join with objects (their shapes ride on the
  // cell), with primitives (nothing reads through a primitive but its own
  // prototype) and with typed arrays (whose elements and own properties live
  // in the typed cells: a read or store through the join reaches those as it
  // does through a typed array of no known element kind, `typedMember`). Any
  // other tag loses the cell.
  const MIXABLE_TAGS = bitOf(K.HASH) | bitOf(K.OBJECT) | bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT) | bitOf(K.TYPED)
  const PRIM_BITS = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT)
  // the cell of an array, alone or beside primitives, or UNKNOWN
  const arrayCell = (k) => (tagOf(k) === K.ARRAY || primArray(k)) && paramOf(k) !== UNKNOWN ? cell(paramOf(k)) : UNKNOWN
  // the array part of a primitive beside an array
  const arrayPart = (k) => kind(K.ARRAY, paramOf(k)) | (k & NULL_BITS)
  // what a store through a value of kind `k` reaches: of a primitive beside an array, the array
  const storedInto = (k) => primArray(k) ? arrayPart(k) : k
  const PRIMITIVE_TAGS = [K.NUMBER, K.STRING, K.BOOL, K.BIGINT]
  const dictOrObject = (k) => paramOf(k) !== UNKNOWN && hasTag(k, K.HASH) && tagOf(k) === K.ANY && (k & TAGS & ~NULL_BITS & ~MIXABLE_TAGS) === 0
  const celled = (k) => (tagOf(k) === K.ARRAY || tagOf(k) === K.MAP || tagOf(k) === K.HASH || tagOf(k) === K.SET || dictOrObject(k) || primArray(k)) && paramOf(k) !== UNKNOWN
  const isDict = (k) => celled(k) && hasTag(k, K.HASH)
  // The object shapes a dictionary-or-object cell carries, and whether it
  // also holds objects of unknown shape: a read joins the dictionary's entry
  // with each shape's field; a store reaches the entry and every shape.
  const cellShapes = new Map()        // cell root → Set<sid>
  const cellLostObject = new Set()    // cell roots holding objects of unknown shape
  // The cells of shapes joined with primitives and typed arrays alone (merge's
  // mixed cell of operands no dictionary is among): the HASH tag of their kinds
  // names the cell, never a dictionary the value may be. A dictionary joined
  // in, or a cell unified with one of another kind, takes the cell out.
  const shapeCells = new Set()        // cell roots
  const NO_SHAPES = new Set()
  const shapesInCell = (c) => { meet(CELL, c); return cellShapes.get(c) ?? NO_SHAPES }
  const seeKeys = (k) => {
    if (tagOf(core(k)) === K.OBJECT && paramOf(k) !== UNKNOWN) for (const sid of shapesOf(paramOf(k))) keysSeen.add(sid)
    else if (celled(k)) for (const sid of shapesInCell(cell(paramOf(k)))) keysSeen.add(sid)
  }
  const copyFields = (k) => {
    if (tagOf(core(k)) === K.OBJECT && paramOf(k) !== UNKNOWN) for (const sid of shapesOf(paramOf(k))) copiedSchemas.add(sid)
    else if (celled(k)) for (const sid of shapesInCell(cell(paramOf(k)))) copiedSchemas.add(sid)
  }
  const addCellShapes = (c, sids) => { let s = cellShapes.get(c); if (!s) cellShapes.set(c, s = new Set()); for (const sid of sids) if (!s.has(sid)) { s.add(sid); move(CELL, c) } }
  const addCellLost = (c) => { if (!cellLostObject.has(c)) { cellLostObject.add(c); move(CELL, c) } }
  const addCellObject = (c, k) => { if (tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN) addCellShapes(c, shapesOf(paramOf(k))); else if (hasTag(k, K.OBJECT)) addCellLost(c) }
  const elems = []               // cell root → element kind
  // cell root → the elements the program itself stores: `elems` but the
  // opening of an array the host holds between calls (raiseElem's `own`),
  // which a read of an array still being built cannot meet (`builtReads`).
  const ownElems = []
  const hostSchemas = new Set() // host-visible objects store tagged fields
  const retainedSchemas = new Set() // objects reachable across calls, through globals or captures
  const hostArrays = new Set()   // arrays exposed to host writes
  const absentStored = new Set() // arrays a value that may be missing is stored into (raiseElem), by id at the store
  const retainedArrays = new Set() // arrays reachable across calls, through globals or captures
  const hostClosures = new Set() // callable results the host can receive
  let hostUnseen = false         // whether it received a value that may be or hold one the walk cannot name
  const MAY_CALL = bitOf(K.CLOSURE) | bitOf(K.OBJECT) | bitOf(K.ARRAY) | bitOf(K.MAP) | bitOf(K.SET) | bitOf(K.HASH)
  const tuples = new Map()       // cell root → positional kinds; null after mutation, union or a mixed read
  // An array's length where it cannot change: every array of the cell is a
  // literal of one count, nothing resizes or deletes from it, no store names
  // an index the count does not hold, and no holder is out of the summary's
  // sight. `lens` holds the count, LEN_OPEN once any of that fails; a cell
  // built by anything but a literal has no entry and is as open. `stores`
  // holds the greatest literal index stored at, read beside the count so the
  // order the walk meets a store and its array in does not matter.
  // Counts use the same dense cell ids as `elems`; sparse stores stay a map.
  const LEN_OPEN = -1
  const lens = []                // dense cell root → count | LEN_OPEN
  const stores = new Map()       // cell root → greatest literal index stored at
  // The numbers an array's elements can be (num-range.js), by the same dense
  // cell ids: unset before a number is stored in the cell, null once a store
  // of a number the walk cannot bound reaches it. A store states its numbers
  // (`raiseElem`'s last argument) or opens the cell: a literal's elements, a
  // `map`'s callback results, a `fill`'s value. A range still widening after
  // four raises opens, so the fixpoint ends.
  const elemNums = []            // dense cell root → range | null
  const elemNumRaises = new Map() // cell root → [rounds it widened in, the last such round]
  // A store's numbers read intervals the walk settles over rounds (an argument's,
  // its integrality, a module constant's, and the counters' and constants' they
  // bound): an unbounded one defers while they move. After a round in which none
  // moved (`intervalsMoved`), or one without a change, the cells that round's
  // deferred stores reach open at once and the rounds run strict, an unbounded
  // store opening its cell, beside the rounds the kinds still take, until a round
  // without a change confirms them: where the intervals settle before the kinds,
  // the deferral costs the solve no round of its own.
  let numsStrict = false, intervalsMoved = false
  const deferredIn = new Map()   // scope → the cells its last walk's deferred stores reach: opened where the rounds turn strict
  const NR_DEFER = Object.freeze({ deferred: true })   // a store's numbers a later round may bound (deferNums)
  // A range widens once a round at most by this count: past four rounds it opens.
  let numRound = 0
  const widened = (counts, key) => {
    const c = counts.get(key)
    if (c === undefined) { counts.set(key, [1, numRound]); return false }
    if (c[1] !== numRound) { c[0]++; c[1] = numRound }
    return c[0] > 4
  }
  // The numbers a closure's parameter is bound to: what an array method hands
  // its callback (the receiver's elements, the index), by binding key; any
  // other binding of a number opens it (null), as does a default.
  const paramNums = new Map()    // binding key → range | null
  // An array frozen after module init: built at a count (`built`, the literals'
  // count as `lens` had it before any push), grown only by pushes at the top
  // level of a module through one binding's name, each inside counted loops
  // and no other branch, so their number is known (`grown`, recomputed every
  // round), and never resized in any other way (`unknown`). The binding holds
  // its final pointer, so a read through it after init needs no forwarding
  // follow and knows the length. After init: a function the initializers run
  // before the last of those pushes reads the array short of its count, so an
  // array such a function holds under any name is none of these (`short`,
  // settleAssumed; the module's own statements read it by what it holds then).
  const built = []               // dense cell root → count | LEN_OPEN
  const grown = new Map()        // cell root → { n, name, steady, sites }: init pushes' count, the one name they went through, whether it is a `const`, the pushes
  const short = new Set()        // cell roots a function may hold before the init pushes end
  const unknown = new Set()      // cell roots resized in a way no count follows
  const resizedElsewhere = new Set()   // the same but for the pushes of a function building the array (`builds`)
  const shortened = new Set()    // cell roots of the arrays something may take elements from (`shorten`)
  const initStored = new Set()   // cell roots the module's own statements store to at or past the count they were constructed with
  let countedDepth = 0           // how many of the paths `branch` counts are counted loops
  // An array a function builds: a literal declared `const` among the
  // function's own statements, named by nothing but pushes until the last
  // statement that pushes (`ownBuilds`), each push through that name inside
  // counted loops of an exact trip count and on no other path (`exactTrips`:
  // a start, an end and a step of one value each, no `break`, `continue`
  // or `return` that cuts a pass short). Nothing else can see it before it is
  // whole, so wherever it is read, by its builder past the pushes or by
  // another function, it has its literal's count
  // plus the pushes, where nothing else resizes the cell (`resizedElsewhere`:
  // `unknown` but for these pushes, which other proofs still read as a
  // resize) and no other construction joins it (`builds`, `multiSite`; query.js
  // builtLenOf): `const sos = []; for
  // (let i = 0; i < n; i++) sos.push(…); return sos` where every call passes
  // one `n`. A push with no such count leaves the cell open for the round
  // (null); the round's walk is complete, so the last one decides, as for `grown`.
  const ownBuilds = new Map()    // binding key → the literal its declaration builds
  const lateOwners = new Map()   // an assigned binding's key → the function that builds through it (lateSpan)
  const lateRuns = new Set()     // and those whose build may run code of the program's or leave early, this round
  const builds = new Map()       // cell root → { key, pushes: Map(push node → elements) } | null
  const exactTrips = []          // per counted loop being walked: its exact trip count, or -1
  const multiSite = new Set()    // cell roots joining several construction sites
  // What the walk finds of a node is kept by the node, for the one body the program has. A class's body is walked once a
  // round for each of its constructions, the bindings apart (`initContexts`): a proof stands where every walk of the round
  // that met the node made it, and a call answers the join of what they found. `severally` is on in such a body's walks;
  // `refused` and `answered` hold the round in which a walk of one met the node.
  let severally = false
  const keepProof = (proofs, refused, node, holds) => {
    if (!holds) { proofs.delete(node); if (severally) refused.set(node, numRound) }
    else if (!severally || refused.get(node) !== numRound) proofs.add(node)
  }
  const keepAnswer = (answers, answered, node, k) => {
    if (!severally) { answers.set(node, k); return }
    answers.set(node, answered.get(node) === numRound ? join(canon(answers.get(node)), canon(k)) : k)
    answered.set(node, numRound)
  }
  // The element reads whose index the walk found inside the receiver's fixed
  // length (a counter's span), by node: the query has no loop in view and
  // reads them present through this set.
  const presentReads = new Set(), readsRefused = new Map()
  const presentRead = (n, holds) => keepProof(presentReads, readsRefused, n, holds)
  // The element reads of an array the reading call built and has not handed
  // out (`buildingRead`), by node: they read the cell's own elements (`ownElems`).
  const builtReads = new Set(), builtRefused = new Map()
  // The length an array has once it is built, for the readers that meet it built: a function's
  // `const x = []` grown by counted pushes alone (`builds`) for every reader but its builder, a
  // module's (`grown`) for every function, where none runs ahead of the last push (`short`). A
  // push opens the cell's count (`lens`), and a read under `i < N` of an array pushed N times
  // could miss: `idx[i]` read a number or nothing, and `a[idx[i]]` then went by a key of no known
  // kind, a call an element. The length is the cell's, for bounds alone: where the block stands
  // is the holder's to say (a name taken before the pushes holds the block's first place).
  // A function's build its builder reads whole too: every mention of the name but a push's
  // stands after the last push (`buildsAlone`). The module's statements read theirs as it grows.
  // It is assumed, not raised: a store walked before its array's builder would leave a hole no
  // later round takes back. So the solve runs once without it (`steady` empty), reads the table
  // off that solve where an index met an open count (`wanted`), and runs again with the table
  // given from its first round; a class the second solve finds no longer built to that length
  // leaves the table and the solve runs once more (`settleSteady`).
  let steady = new Map()         // cell → { len, init }: the lengths this solve takes as given; `init` for one the module grows
  let builtLens = steady         // and those it found (`steadyOf`), which the query reads (builtLenOf)
  const wanted = new Set()       // cell roots an index of nonnegative integers met with the count open
  // (an element read this round's walk holds present, where its array's numbers are integers of one hull: its span)
  const readSpans = new Map()
  // (what each read of a `length` is of, where the read stands: a test ahead of it may hold the name to an array that its
  // binding's own kind does not tell, `if (Array.isArray(node)) for (let i = 0; i < node.length; i++)`. A join over every walk
  // of the read, and never taken back: a kind only rises from round to round)
  const lengthsRead = new Map()   // `['.', x, 'length']` → the kind of x there
  const noteLength = (n, recv) => { const had = lengthsRead.get(n); if (had !== recv) lengthsRead.set(n, had === undefined ? recv : join(had, recv)) }
  // and the element stores whose index it found a span of integers (a counter's, a parameter's whose every
  // argument is one): where the array's length is fixed, which holds the span, the cell's own store
  const presentStores = new Set(), storesRefused = new Map()
  // The elements of an array read or stored under a key that is an index by the numbers the walk holds there, a whole one
  // from 0 below 2^31 (`indexKeys`), or whole from 0 with no end known (`risingKeys`: a count that grows by steps an array
  // is longer than, so past every length an array reaches it stands at an index, whose store throws, long before the 2^32 - 1
  // from which a Number names a property). Any other Number may name one (`a[-1]`, `a[0.5]`, `a[i + 2 ** 32]`).
  const indexKeys = new Set(), indexRefused = new Map(), risingKeys = new Set(), risingRefused = new Map()
  const noteIndex = (n, idx, ik) => {
    // (its finite values: a NaN's hull is empty, inside every bound)
    const r = ik === NUMBER ? numRangeOf(idx) : null, held = r !== null && r !== NR_NONE && r.int && r.lo >= 0 && r.hi <= 0x7fffffff
    keepProof(indexKeys, indexRefused, n, held)
    keepProof(risingKeys, risingRefused, n, !held && ik === NUMBER && rises(idx))
  }
  // (the stores a walk found at such a key and a later one of the round did not: what the first filed as an element alone
  // is a property's too, from the next round on)
  const risingLost = new Set()
  /** Note the key of the store `n`; whether it rises, and so names no property (the emitter writes none under it). */
  const noteStoreIndex = (n, idx, ik) => {
    const rose = risingKeys.has(n)
    noteIndex(n, idx, ik)
    const rising = risingKeys.has(n)
    if (rose && !rising && !risingLost.has(n)) { risingLost.add(n); again() }
    return rising && !risingLost.has(n)
  }
  /** Whether a Number's expression is whole and never below 0, by its form: a literal an array may have an element at
   *  (`whole0`), a name every store of which is such an expression or a step up (`storeBits`), its step, a sum, a product or
   *  a remainder of them, what `&` with a word from 0 leaves (`word0`), `>>>` of one, and one a version's guard holds inside
   *  a word made that word (`guarded`, plan/integral-loops.js). */
  const word0 = (e) => { const k = literalInt(e); return k !== null && k >= 0 && k <= 0x7fffffff }
  const rises = (e) => {
    if (typeof e === 'string') { const key = keyOf(e); return key !== null && storeBits[key] !== undefined && !(storeBits[key] & 8) }
    if (!Array.isArray(e)) return false
    if (e[0] == null) return whole0(e)
    if (e[0] === 'postfix' || e[0] === '>>>') return rises(e[1])
    if (e[0] === '&') return word0(e[1]) || word0(e[2])
    if (e[0] === '|') return e.guarded === true && rises(e[1])
    return e[0] === '++' && e.length === 2 ? rises(e[1]) : (e[0] === '+' || e[0] === '*' || e[0] === '%' && literalInt(e[2]) > 0) && e.length === 3 && rises(e[1]) && rises(e[2])
  }
  /** Whether such an expression grows by what its names hold, a product or a sum of them, or a name declared as one. */
  const scales = (e) => typeof e === 'string' ? (storeBits[keyOf(e)] & 16) !== 0 : Array.isArray(e) && e[0] !== '%' && e[0] !== '&' &&
    (e[0] === '*' || e[0] === '+' && !whole0(e[1]) && !whole0(e[2]) || scales(e[1]) || scales(e[2]))
  // (and those below the length their array was built to, for the code that meets it built: `steady`, storeAt's `inside`.
  // An array in the table when the solve ends had no store at or past that length, so a verdict once given stands.)
  const steadyStores = new Set()
  // A read of an element or a member through a receiver the walk holds only
  // undefined or null throws, and so does a statement that makes one on every
  // path through it (ast.js onEveryPath): what follows it in its list never
  // runs, and the emitter drops it (emit/dispatch.js emitBlockBody). It stands
  // on the receiver held only missing, never on a receiver of no kind, which is
  // code no value has reached yet. The walk goes on past such a statement: a
  // receiver an early round holds only missing may hold more once the kinds
  // settle, and a list cut there would reach what follows a round late, so
  // the solve would take more rounds (decode-tta took 41 for 36), for kinds of
  // code no value reaches. A read is stamped by the count of such reads at its walk. A
  // statement throws where every walk of the last round found it throwing: its
  // record is the round, doubled, plus one while each walk of that round threw.
  // A function is walked once a round, and again for each init context, the
  // plain walk first: a walk under a context that finds a statement throwing
  // for the first time cannot know what the walks before it in the round found,
  // so it asks for another round, in which every walk of it is on record.
  const missingReads = new Map()   // read node → the stamp of its last walk through a receiver held only missing
  let missingCount = 0, missingFrom = 0
  const throwing = new Map()        // statement node → 2·round + whether every walk of that round threw
  const noteMissing = (n, recv) => { if ((recv & TAGS) !== 0 && (recv & TAGS & ~NULL_BITS) === 0) missingReads.set(n, ++missingCount) }
  const missingSince = (n) => (missingReads.get(n) ?? 0) > missingFrom
  const noteThrowing = (st, throws) => {
    const at = throwing.get(st)
    if (at === undefined) { if (throws) { throwing.set(st, 2 * numRound + 1); if (activeCtx !== null) again() } }
    else if (at >> 1 !== numRound) throwing.set(st, 2 * numRound + (throws ? 1 : 0))
    else if (!throws && (at & 1)) throwing.set(st, at - 1)
  }
  // Spread storage depends on the source at this occurrence, including guards.
  // Emit must use the same facts instead of re-reading a whole-function binding.
  const spreadSources = new Map()
  const spreadSource = p => {
    const k = expr(p[1])
    spreadSources.set(p, merge(spreadSources.get(p) ?? K.NONE, k))
    return k
  }
  const lenCell = (arr) => { const c = arrayCell(arr); return c === UNKNOWN ? -1 : c }
  // A change of either fact asks for another round: a read kinded under a
  // count that a later statement of the round opens is kinded again. The
  // first cause a counted cell opens by is the advisory's (`onOpen`).
  const setLen = (c, n, why) => {
    const old = lens[c]
    if (old === n) return
    if (onOpen && old >= 0) onOpen(old, why, current ?? giver, site)
    lens[c] = n; move(LENGTH, c)
  }
  const fixLen = (c, n) => {
    const old = lens[c]; setLen(c, old === undefined || old === n ? n : LEN_OPEN, onOpen ? `built at ${n} elements elsewhere` : null)
    const was = built[c], next = was === undefined || was === n ? n : LEN_OPEN
    if (was !== next) { built[c] = next; move(LENGTH, c) }
  }
  /** The array's length may change: by a counted init push (`counted`) or in a way no count follows. */
  const openLen = (arr, why, counted = false, built = false) => { const c = lenCell(arr); if (c >= 0) { setLen(c, LEN_OPEN, why); if (!counted) unknown.add(c); if (!counted && !built) resizedElsewhere.add(c) } }
  /** Elements may leave the array `arr` holds: a `pop`, a `shift`, a `splice`, a store to its length or under a name the summary does not know, code it does not see. */
  const shorten = (arr, why) => { const c = lenCell(arr); if (c >= 0 && !shortened.has(c)) { shortened.add(c); move(LENGTH, c) } openLen(arr, why) }
  /** Whether what a value of kind `k` holds never has fewer elements than it had: an array nothing takes elements from, a string, a typed array where the program makes no resizable buffer. */
  const keepsLength = (k) => { const c = lenCell(k), t = tagOf(k); if (c >= 0) meet(LENGTH, c); return c >= 0 ? !shortened.has(c) : t === K.NONE || t === K.STRING || t === K.TYPED && !resizable }
  /** The fixed length of the array `arr` holds, -1 where it may change or differ. */
  const fixedLen = (arr) => { const c = lenCell(arr), n = c < 0 ? -1 : lens[c]; if (c >= 0) meet(LENGTH, c); return n >= 0 && !(stores.get(c) >= n) ? n : -1 }
  /** The length the array of cell `c` has for the code being walked, where the solve was given one (`steady`); -1 otherwise. */
  const steadyAt = (c) => {
    const st = c < 0 ? undefined : steady.get(c)
    return st === undefined || st.init && atStart() ? -1 : st.len
  }
  // The integers an index can be, `[lo, hi]`: a literal, a constant, the
  // counter of a counted loop while its body is walked, and sums, products,
  // remainders and masks of those. null where the walk cannot bound it.
  const ints = new Map()         // a name declared once as an integer literal → its value
  /** The integer an expression is for good: a literal, or such a name. */
  const integerOf = (e) => typeof e === 'string' ? ints.get(e) : Array.isArray(e) && e[0] == null && Number.isInteger(e[1]) ? e[1] : undefined
  const spans = new Map()        // the counters of the loops being walked → [lo, hi]
  const constRanges = new Map()  // binding id → the interval captured by this frame's const initializer
  const moduleConstRanges = new Map()  // module binding id → its const initializer's interval, for every frame
  const moduleRange = (key) => { if (key === null || !moduleConstRanges.size) return undefined; meet(NAME, key); return moduleConstRanges.get(key) }
  const constSpans = new Map()   // binding id → the integer span of a const initializer (spanOf)
  const constNums = new Map()    // binding id → the numbers of this frame's const initializer, where they are integers of a finite hull
  // Bounds are immutable. Repeated literal/constant reads share their point
  // interval, within this summary alone; mutable expression facts stay live.
  const points = new Map(), negativeZero = [-0, -0]
  const pointRange = value => {
    if (Object.is(value, -0)) return negativeZero
    let range = points.get(value)
    if (!range) points.set(value, range = [value, value])
    return range
  }
  // `scope`: the function the expression is read in; the counters are the
  // walk's own, so another scope's expression reads its hull alone.
  const ARRAY_COUNT = [0, 0x1fffffff]
  const spanOf = (e, scope = current, integral = false) => {
    if (typeof e === 'number') return Number.isInteger(e) ? pointRange(e) : null
    if (typeof e === 'string') {
      const v = ints.get(e)
      if (v !== undefined) return pointRange(v)
      const span = scope === current ? spans.get(e) : undefined
      if (span) return span
      const left = scope === current && tested.size ? tested.get(keyOf(e)) : undefined
      if (left) return left.span
      const noted = hullsShut ? undefined : hullOf(e)
      if (noted) return noted
      const constant = constSpans.size ? constSpans.get(keyOf(e)) : undefined
      if (constant) return constant
      // A parameter's hull, the round before's (`out[offset + stride]` in an
      // out-buffer callee every call passes literals to): integral bounds only.
      // An integer-ended hull can contain fractional arguments; an element-key
      // proof needs a singleton unless syntax already established integrality.
      const hull = typeof scope === 'string' ? paramRangeOf(scope, e) : null
      return hull && Number.isInteger(hull[0]) && Number.isInteger(hull[1]) && (!integral || hull[0] === hull[1] || integerArgs(scope, e)) ? hull : null
    }
    if (!Array.isArray(e)) return null
    const op = e[0]
    if (op == null) return Number.isInteger(e[1]) ? pointRange(e[1]) : null
    if ((op === '(' || op === '()' && e.length === 2)) return spanOf(e[1], scope, integral)
    if (e.length !== 3) return null
    if (op === '[]') return readSpans.get(e) ?? null
    // A typed array's length is its count for good.
    if (op === '.' && e[2] === 'length' && typeof e[1] === 'string') {
      const len = typedLenOf(scope ?? MODULE, e[1])
      if (len !== null) return pointRange(len)
      // so is an array's never resized, of a binding never reassigned
      const key = scope === current ? keyOf(e[1]) : null, k = key === null ? null : readKey(key)
      const n = k != null && tagOf(k) === K.ARRAY && !hasTag(k, K.NULLISH) && !hasTag(k, K.ABSENT) && settled(key) ? fixedLen(k) : -1
      return n >= 0 ? pointRange(n) : null
    }
    if (!SPAN_BINARY.has(op)) return null
    const word = WORD_OPS.has(op)
    const a = word ? wordSpanOf(e[1], scope, integral) : spanOf(e[1], scope, integral), b = word ? wordSpanOf(e[2], scope, integral) : spanOf(e[2], scope, integral)
    return spanBinary(op, a, b)
  }
  // The integers a word operator (`&`, `|`, a shift) reads its operand as,
  // where they are the operand's own: an assignment's value, a unary plus of
  // one, a typed array's element by its width (a miss reads undefined, which
  // ToInt32 and ToUint32 take for 0, inside every width's span).
  const wordSpanOf = (e, scope, integral) => {
    if (Array.isArray(e) && e[0] === '=' && e.length === 3 && typeof e[1] === 'string') return wordSpanOf(e[2], scope, integral)
    if (Array.isArray(e) && e[0] === 'u+' && e.length === 2) return wordSpanOf(e[1], scope, integral)
    if (Array.isArray(e) && e[0] === '[]' && e.length === 3 && typeof e[1] === 'string') {
      const key = keyOf(e[1], scope ?? MODULE), k = key === null ? K.NONE : kindAt(key) ?? K.NONE
      const span = tagOf(core(k)) === K.TYPED ? intElemSpan(typedAux(k)) : null
      if (span) return span
    }
    return spanOf(e, scope, integral)
  }
  // The finite interval a numeric expression stays in: a literal, an integer
  // name or a counter (spanOf), arithmetic on those, the hull of a
  // conditional. null where the walk cannot bound it.
  const rangeOf = (e) => {
    if (typeof e === 'number') return Number.isFinite(e) ? pointRange(e) : null
    if (typeof e === 'string') return spanOf(e) ?? constRanges.get(keyOf(e)) ?? moduleRange(keyOf(e)) ?? (typeof current === 'string' ? paramRangeOf(current, e) : null)
    if (!Array.isArray(e)) return null
    const op = e[0]
    if (op == null) return typeof e[1] === 'number' && Number.isFinite(e[1]) ? pointRange(e[1]) : null
    if ((op === '(' || op === '()' && e.length === 2)) return rangeOf(e[1])
    // an array holds fewer than 2^29 elements (eight bytes each in 2^32): a hull for arithmetic on its length, not a count (spanOf)
    if (op === '.' && e.length === 3 && e[2] === 'length') {
      const s = spanOf(e)
      if (s || typeof e[1] !== 'string') return s
      const key = keyOf(e[1]), k = key === null ? null : readKey(key)
      return k != null && tagOf(k) === K.ARRAY ? ARRAY_COUNT : null
    }
    if (op === 'u-' && e.length === 2) { const a = rangeOf(e[1]); return a && [-a[1], -a[0]] }
    if (op === '?:' && e.length === 4) { const a = rangeOf(e[2]), b = rangeOf(e[3]); return a && b && [Math.min(a[0], b[0]), Math.max(a[1], b[1])] }
    if (e.length === 3 && !RANGE_BINARY.has(op) && SPAN_BINARY.has(op)) return spanOf(e)
    if (e.length !== 3 || !RANGE_BINARY.has(op)) return null
    // (a remainder of integers is one below the divisor's magnitude: their spans first)
    const s = op === '%' ? spanOf(e) : null
    if (s) return s
    const a = rangeOf(e[1]), b = rangeOf(e[2])
    return a && b ? nrHull(nrBinary(op, nrReals(a[0], a[1]), nrReals(b[0], b[1]))) : null
  }
  // The numbers an expression's value can be (num-range.js), with whether they
  // are integers, never -0 and how far from zero: a literal, a counter, a
  // closure parameter an array method binds (`paramNums`), a dense numeric
  // array's element inside its fixed length (`elemNums`), arithmetic and
  // `Math` on those, and a call of a function whose body is one numeric
  // expression of its parameters, evaluated at the call over the arguments'
  // numbers (`env`, its parameters: the only names it reads). NR_NONE where a
  // binding no number has reached yet decides it (a later round raises it);
  // null where the walk cannot bound it.
  let numDepth = 0
  /** The expression a function returns, its body being that one expression; else null. */
  const soleReturn = (body) => {
    if (!isBlockBody(body)) return body
    let b = body.length === 2 ? body[1] : null
    if (Array.isArray(b) && b[0] === ';' && b.length === 2) b = b[1]
    return Array.isArray(b) && b[0] === 'return' && b.length === 2 && b[1] != null ? b[1] : null
  }
  const numArgs = (a) => a == null ? [] : Array.isArray(a) && a[0] === ',' ? a.slice(1) : [a]
  // (a value that may be NaN or an infinity bounds no element: the summary keeps finite numbers)
  const numRangeOf = (e, scope = current, env = null) => nrReal(numsOf(e, scope, env))
  // The numbers a stored value puts in a cell: an element of an array is one of
  // the numbers its cell holds or no number at all (a miss, a hole); any other
  // value, its own. (A cell whose property of a numeric name holds a number
  // the elements' numbers do not show answers such a read too: none.)
  // (a key that is a Number: a numeric literal, a name of Numbers, their sums and products; `length` is none)
  const numericKey = (k) => typeof k === 'string' ? nameKind(k) === NUMBER : Array.isArray(k) && (k[0] == null ? typeof k[1] === 'number'
    : (k[0] === '+' || k[0] === '-' || k[0] === '*') && k.length === 3 && numericKey(k[1]) && numericKey(k[2]))
  // A store the walk meets every round states its numbers; one it leaves unbounded
  // (an argument's or a constant's interval not settled yet) opens its cell only
  // in the rounds that confirm the fixpoint (numsStrict): earlier, it defers.
  const deferNums = (r) => r !== null || numsStrict ? r : NR_DEFER
  const storedNums = (e) => {
    if (!(Array.isArray(e) && e[0] === '[]' && e.length === 3 && typeof e[1] === 'string')) return deferNums(numRangeOf(e))
    const key = keyOf(e[1]), k = key === null ? K.NONE : kindAt(key) ?? K.NONE
    if (tagOf(core(k)) !== K.ARRAY || paramOf(k) === UNKNOWN || !numericKey(e[2])) return deferNums(null)
    const c = cellRead(paramOf(k))
    for (const name of cellProps.get(c)?.keys() ?? []) if (canonicalNumeric(name)) return deferNums(null)
    return elemNums[c] === undefined ? NR_NONE : elemNums[c]
  }
  const rangesOf = (args, scope, env) => args.map(a => numRangeOf(a, scope, env))
  const numsOf = (e, scope, env) => {
    if (typeof e === 'number') return nrPoint(e)
    if (typeof e === 'string') {
      if (env !== null) return env.has(e) ? env.get(e) : null
      const v = ints.get(e)
      if (v !== undefined) return nrPoint(v)
      const span = scope === current ? spans.get(e) : undefined
      if (span) return nrInts(span[0], span[1])
      const key = keyOf(e, scope ?? MODULE)
      if (key === null) return null
      if (scope === current) {
        const left = tested.size ? tested.get(key) : undefined
        if (left) return left.nums
        // (a frame's const of an integer expression: `n1 = n - 1`)
        const held = constNums.size ? constNums.get(key) : undefined
        if (held) return held
      }
      const hull = hullsShut ? undefined : hullOf(e)
      if (hull) return nrValue(hull[0], hull[1], true, hull[0] > 0 || hull[1] < 0, false)
      const s = bindingScope[key]
      if (typeof s === 'number' && closureParams[s]?.includes(e)) return paramNumsOf(key)
      return typeof scope === 'string' && key === keyIn(scope, e) ? argNumsOf(scope, e) : null
    }
    if (!Array.isArray(e)) return null
    const op = e[0]
    if (op == null) return nrPoint(e[1])
    if (op === '(' && e.length === 2 || op === '()' && e.length === 2) return numRangeOf(e[1], scope, env)
    if (NUM_UNARY.has(op) && e.length === 2) return nrUnary(op, numRangeOf(e[1], scope, env))
    if (NUM_BINARY.has(op) && e.length === 3) return nrBinary(op, numRangeOf(e[1], scope, env), numRangeOf(e[2], scope, env))
    if (op === '?:' && e.length === 4) return nrJoin(numRangeOf(e[2], scope, env), numRangeOf(e[3], scope, env))
    if (op === '()' && e.length === 3 && typeof e[1] === 'string') {
      const callee = e[1], args = numArgs(e[2])
      if (args.some(a => Array.isArray(a) && a[0] === '...')) return null
      if (callee.startsWith('math.')) return nrMath(callee.slice(5), rangesOf(args, scope, env), powRuntime)
      if (funcByName.has(callee) && keyOf(callee, scope ?? MODULE) === null) return inlineNums(callee, args, scope, env)
      return null
    }
    // (the length of the array or the text a name holds)
    if (op === '.' && e.length === 3 && e[2] === 'length' && typeof e[1] === 'string' && env === null) {
      const key = keyOf(e[1], scope ?? MODULE), k = key === null ? ANY : kindAt(key) ?? K.NONE, top = k === K.NONE ? 0 : lengthTop(k)
      return k === K.NONE ? NR_NONE : top === null ? null : nrInts(0, top)
    }
    // an element of a dense array of numbers, at an index inside its fixed length
    if (op === '[]' && e.length === 3 && typeof e[1] === 'string' && env === null) {
      const key = keyOf(e[1], scope ?? MODULE), k = key === null ? K.NONE : kindAt(key) ?? K.NONE
      if (tagOf(core(k)) !== K.ARRAY || paramOf(k) === UNKNOWN) return null
      const c = cellRead(paramOf(k)), len = fixedLen(k), at = spanOf(e[2], scope, true)
      if (elems[c] !== NUMBER || !(len > 0) || !at || at[0] < 0 || at[1] >= len) return null
      return elemNums[c] === undefined ? NR_NONE : elemNums[c]
    }
    return null
  }
  /** A call's numbers: the callee's one expression over the arguments' numbers. */
  const inlineNums = (name, args, scope, env) => {
    const f = funcByName.get(name)
    if (!f || f.defaults || f.rest || numDepth >= 4) return null
    const ret = soleReturn(f.body), params = f.sig.params
    // (a missing argument is undefined, and a parameter the body assigns no longer its argument)
    if (ret === null || args.length < params.length) return null
    const inner = new Map()
    for (let i = 0; i < params.length; i++) {
      const p = params[i].name
      if (params[i].rest || typeof p !== 'string' || definitions[keyIn(name, p)] !== undefined) return null
      inner.set(p, numRangeOf(args[i], scope, env))
    }
    numDepth++
    const r = numRangeOf(ret, name, inner)
    numDepth--
    return r
  }
  /** The numbers a closure's parameter holds: what the array methods bind it to. */
  const paramNumsOf = (key) => {
    // (assigned in the body, it holds more than its calls bind)
    if (definitions[key] !== undefined) return null
    const k = kindAt(key) ?? K.NONE
    if (tagOf(k) === K.NONE) return NR_NONE
    if (k !== NUMBER) return null
    const r = paramNums.get(key)
    return r === undefined ? null : r
  }
  const paramNumRaises = new Map()
  /** Join `r` into the parameter's numbers; null (unbounded, the default) opens them. */
  const raiseParamNums = (key, r = null) => {
    const has = paramNums.has(key), old = paramNums.get(key)
    if (has && old === null || r === NR_NONE) return
    let next = has ? nrJoin(old, r) : r
    if (has && next !== null && !nrEqual(old, next) && widened(paramNumRaises, key)) next = null
    if (!has || !nrEqual(old, next)) { paramNums.set(key, next); move(NAME, key) }
  }
  /** The numbers a callback returns: its one expression, in its own scope. */
  const callbackNums = (param) => {
    let r = NR_NONE
    for (const id of membersOf(param)) {
      const ret = typeof id === 'number' ? soleReturn(closureBodies[id]) : null
      r = nrJoin(r, ret === null ? null : numRangeOf(ret, id))
      if (r === null) return null
    }
    return r
  }
  /** The one size of the typed arrays a callback returns (typedShapeOf of its sole return), null where any other or none. */
  const callbackShape = (param) => {
    let shape = null
    for (const id of membersOf(param)) {
      const ret = typeof id === 'number' ? soleReturn(closureBodies[id]) : null, s = ret === null ? null : typedShapeOf(id, ret)
      if (s === null || (shape !== null && !sameShape(s, shape))) return null
      shape = s
    }
    return shape
  }
  /** The numbers an array's elements are, for a callback it hands them to. */
  const cellNums = (arr) => { const c = arrayCell(arr); if (c === UNKNOWN) return null; meet(CELL, c); return elemNums[c] === undefined ? NR_NONE : elemNums[c] }
  /** A present element read's span: its array's numbers where they are integers of one finite hull, and nothing else is stored there. */
  const noteSpan = (n, recv) => {
    const r = cellNums(recv)
    if (r && r.int && Number.isInteger(r.lo) && Number.isInteger(r.hi) && tagOf(core(elemOf(recv))) === K.NUMBER && !hasTag(elemOf(recv), K.NULLISH) && !hasTag(elemOf(recv), K.ABSENT)) readSpans.set(n, [r.lo, r.hi])
    else readSpans.delete(n)
  }
  /** The indices a callback over the array sees. */
  const indexNums = (arr) => { const n = fixedLen(arr); return n === 0 ? NR_NONE : nrInts(0, n > 0 ? n - 1 : 0xfffffffe) }
  // The hull of the arguments each parameter of a function receives, over
  // every direct call the walk meets: null for a position no call bounds. Each
  // scope's walk records its calls' afresh (the loop bounds and constants a round learns bound
  // the next round's calls) and reads a parameter's own hull from the round
  // before, so a bound flows through a chain of calls; a hull still changing
  // after three rounds (a recursion feeding its own argument, two functions
  // trading bounds) goes on to a stop, then to the word's ends, and opens for
  // good past those (settleEntry), so the fixpoint ends. A function the host
  // or a closure table may call takes anything: its hull is never asked for
  // (query.js paramRangesOf).
  const argRanges = new Map()   // function name → { ranges: ([lo, hi] | null)[] }, the settled hulls of the last round
  const argEntries = new Map()   // function name → { name, parts: Map(scope → part), list: part[], stale, ranges, ints, shapes }: what its calls hand it, a part by the scope that makes them, and all of them joined (stale: a part is another since)
  const argumentEntries = []     // the same entries, in insertion order, without per-round Map iterator pairs
  const handedIn = new Map()     // scope → the entries its last walk noted arguments in
  // A position whose hull moves: how often, whether it went on to a constant the function tests it against
  // (`stop`), what its calls handed it last (`given`, and `ints` of it).
  const moving = new Map()       // function name → ({ moves, stop, given, ints } | null)[]
  let wentBack = false           // whether the hulls went back to that (settleArgs)
  const STOP_AT = 3, WORD_AT = 5, OPEN_AT = 100   // the moves that take a hull to such a constant and to the word's end, and the mark of an open one
  const opened = (name, i) => moving.get(name)?.[i]?.moves >= OPEN_AT
  // The constants a function's own tests compare a parameter with, ascending: where a moving
  // hull may stop. A hull that ends at an equality's constant is left one short of it by the
  // test, and an order's arm clamps the hull at its constant or one past it, which the round
  // after the jump records as a step of its own.
  const stops = new Map()
  const literalInt = (e) => Array.isArray(e) && e[0] == null && Number.isInteger(e[1]) ? e[1] : Array.isArray(e) && e[0] === 'u-' && e.length === 2 && Array.isArray(e[1]) && e[1][0] == null && Number.isInteger(e[1][1]) ? -e[1][1] : null
  const stopsOf = (name, i) => {
    let per = stops.get(name)
    if (!per) stops.set(name, per = [])
    if (per[i]) return per[i]
    const f = funcByName.get(name), param = paramNamesOf(f)[i], out = new Set()
    const walk = (n) => {
      if (!Array.isArray(n) || n[0] === '=>' || n[0] === 'str') return
      if (n.length === 3 && NEGATED.has(n[0])) {
        const k = n[1] === param ? literalInt(n[2]) : n[2] === param ? literalInt(n[1]) : null
        if (k !== null) out.add(k)
      }
      else if (n[1] === param && (n[0] === 'if' || n[0] === '?:' || n[0] === '!' || n[0] === '&&' || n[0] === '||')) out.add(0)   // (a test of its truth)
      for (let j = 1; j < n.length; j++) walk(n[j])
    }
    walk(f.body)
    return per[i] = [...out].sort((a, b) => a - b)
  }
  const shapeMoves = new Map()   // the same for the sizes of the typed arrays a position takes
  // A function the host, a dispatcher or a caller the walk never sees may
  // call receives anything: it has no hull.
  const openCaller = (name, f) => exportedNames.has(f.name) || !!f.sig.dispatcher || callerUnseen(name)
  const paramRangeOf = (fn, name) => {
    const f = funcByName.get(fn)
    if (!f || openCaller(fn, f)) return null
    // A closure can rewrite the parameter between reads. Its incoming hull
    // describes the binding throughout the body only when nobody assigns it.
    if (reassignedIn(f.body, paramNamesOf(f), f.defaults).includes(name)) return null
    const i = paramNamesOf(f).indexOf(name)
    return i < 0 ? null : argsOf(fn)?.ranges[i] ?? null
  }
  // A function whose parameters no call has bound yet (a dispatcher alone names it) has not run, for
  // all the walk knows. What its body would decide for good waits for the round that binds it: the
  // arguments it passes on (noteArgs) and a store that would open an array (storeAt). One no call ever
  // binds is no part of the program. A function of no parameter, a closure and the module's own
  // statements have no such record: they run.
  const runs = (scope) => {
    if (typeof scope !== 'string' || argsOf(scope) !== undefined) return true
    const f = funcByName.get(scope)
    return !f || openCaller(scope, f) || paramNamesOf(f).length === 0
  }
  // The size of the typed array a named function's parameter holds, where every
  // call passes one of that size and nothing assigns the parameter (a record's
  // field the plan passes on as a parameter of its own, plan/lanes.js, keeps
  // the size the field's slot holds); null else.
  const paramShapeOf = (fn, name) => {
    const f = funcByName.get(fn)
    if (!f || openCaller(fn, f) || reassignedIn(f.body, paramNamesOf(f), f.defaults).includes(name)) return null
    const i = paramNamesOf(f).indexOf(name)
    return i < 0 ? null : argsOf(fn)?.shapes?.[i] ?? null
  }
  // The numbers a named function's parameter holds (num-range.js): its
  // arguments' hull over every call, the integers of it where every argument is
  // an integer; NR_NONE before a round has bound it, null where a call or the
  // body leaves it unbounded.
  /** Whether every argument a named function's parameter takes is an integer (noteArgs). */
  const integerArgs = (fn, name) => { const f = funcByName.get(fn), i = f ? paramNamesOf(f).indexOf(name) : -1; return i >= 0 && argsOf(fn)?.ints[i] !== 0 }
  const argNumsOf = (fn, name) => {
    const f = funcByName.get(fn)
    if (!f || !paramNamesOf(f).includes(name)) return null
    if (argsOf(fn) === undefined) return openCaller(fn, f) ? null : NR_NONE
    const r = paramRangeOf(fn, name), ints = r === null ? 0 : argsOf(fn).ints[paramNamesOf(f).indexOf(name)]
    return r === null ? null : nrValue(r[0], r[1], ints > 0, ints > 1, false)
  }
  // Every bind of a named function's parameters notes the call's arguments
  // (`bind`): the argument list aligned with the parameters, or null where
  // the channel cannot name them (a callback, `.call`/`.apply`, a member
  // called with its receiver), which opens each position. A channel that
  // skipped this would leave the hull to the direct calls alone, and a store
  // the hull bounds would land past the count the other channel's arguments reach.
  const empty = (part) => { part.ranges.fill(undefined); part.ints.fill(2); part.shapes.fill(undefined) }
  const noteArgs = (name, names, args, n, base) => {
    const f = funcByName.get(name)
    if (!f || openCaller(name, f) || !runs(current) || tested.has(RULED_OUT)) return
    let entry = argEntries.get(name)
    if (!entry) {
      entry = { name, parts: new Map(), list: [], stale: true, ranges: names.map(() => undefined), ints: names.map(() => 2), shapes: names.map(() => undefined) }
      argEntries.set(name, entry); argumentEntries.push(entry)
    }
    let part = entry.parts.get(walking)
    if (!part) {
      part = { from: walking, walk: 0, ranges: names.map(() => undefined), ints: names.map(() => 2), shapes: names.map(() => undefined) }
      entry.parts.set(walking, part); entry.list.push(part)
    }
    if (part.walk !== walks) {
      empty(part); part.walk = walks; entry.stale = true
      let handed = handedIn.get(walking); if (!handed) handedIn.set(walking, handed = []); handed.push(entry)
    }
    let spread = false
    for (let i = 0; i < names.length; i++) {
      if (i < n && kspread[base + i]) spread = true
      // the size of a typed array every call passes at the position (typedShapeOf), null where one is another or none
      const ps = part.shapes[i]
      if (ps !== null) {
        const s = spread || i >= n || args === null || tagOf(ks[base + i]) !== K.TYPED ? null : typedShapeOf(current ?? MODULE, argAt(args, i))
        part.shapes[i] = ps === undefined || s === null ? s : sameShape(s, ps) ? ps : null
      }
      const prev = part.ranges[i]
      // An unbounded argument already opens this position for the round.
      // Later bounds cannot narrow it, so do not build and discard their hulls.
      if (prev === null) continue
      const known = !(spread || i >= n || args === null || opened(name, i)), v = known ? numRangeOf(argAt(args, i)) : null
      const r = known ? rangeOf(argAt(args, i)) ?? nrHull(v) : null
      // (what every argument at the position is: 2 an integer and never -0, which no end of the hull tells; 1 an integer; 0 any number)
      if (r !== null && part.ints[i] > 0) part.ints[i] = v?.int !== true ? 0 : v.nz ? part.ints[i] : 1
      if (prev === undefined || r === null) part.ranges[i] = r
      else {
        const lo = Math.min(prev[0], r[0]), hi = Math.max(prev[1], r[1])
        if (!Object.is(lo, prev[0]) || !Object.is(hi, prev[1])) part.ranges[i] = [lo, hi]
      }
    }
  }
  /** The join of what the calls of a function hand it, each scope's as its last walk found them; whether any calls it still. */
  const joinParts = (entry) => {
    let live = false
    empty(entry)
    for (const part of entry.list) {
      if (part.walk !== walkOf[scopeNo(part.from)]) continue
      live = true
      for (let i = 0; i < entry.ranges.length; i++) {
        const a = entry.ranges[i], b = part.ranges[i], sa = entry.shapes[i], sb = part.shapes[i]
        if (a === undefined || b === null) entry.ranges[i] = b
        else if (a !== null && b !== undefined) { const lo = Math.min(a[0], b[0]), hi = Math.max(a[1], b[1]); if (!Object.is(lo, a[0]) || !Object.is(hi, a[1])) entry.ranges[i] = [lo, hi] }
        if (part.ints[i] < entry.ints[i]) entry.ints[i] = part.ints[i]
        if (sb !== undefined) entry.shapes[i] = sa === undefined ? sb : sa && sb && sameShape(sa, sb) ? sa : null
      }
    }
    return live
  }
  // A hull that changed changes the summary. The hulls settle for a function as the walk comes to it, where every scope
  // that calls it has been walked, for any other at the round's end.
  const WORD_MIN = -0x80000000, WORD_MAX = 0x7fffffff
  const sameHull = (a, b) => a === b || !!a && !!b && a[0] === b[0] && a[1] === b[1]
  const settleArgs = () => {
    for (const entry of argumentEntries) if (entry.stale) settleEntry(entry)
    if (changed || wentBack) return
    // Nothing moved: a hull wider than what its calls hand it goes back to that, all of them once, and the rounds go on
    // until nothing moves again. (What those would narrow in their turn stays: a narrower hull may hand on a wider one,
    // `f(1 - x)` under an `x < 0` it rules out, so only a round that moved nothing says that a hull holds.)
    for (const [name, own] of moving) {
      const at = argRanges.get(name)
      if (at) for (let i = 0; i < own.length; i++) {
        const m = own[i]
        if (!m?.given || !at.ranges[i] || sameHull(m.given, at.ranges[i]) && m.ints === at.ints[i]) continue
        at.ranges[i] = m.given; at.ints[i] = m.ints; move(ARGS, scopeNo(name)); wentBack = intervalsMoved = true
      }
    }
  }
  const settleEntry = (entry) => {
    const name = entry.name, n = entry.ranges.length
    entry.stale = false
    if (!joinParts(entry)) { if (argRanges.delete(name)) { move(ARGS, scopeNo(name)); intervalsMoved = true } return }
    // (a function bound for the first time runs from here on: `runs`)
    let last = argRanges.get(name), own = moving.get(name)
    const first = last === undefined
    if (first) { argRanges.set(name, last = { ranges: entry.ranges.map(() => null), ints: entry.ints.map(() => 2), shapes: entry.shapes.map(() => null) }); move(ARGS, scopeNo(name)) }
    for (let i = 0; i < n; i++) {
      // (what the round's calls hand on stays in `entry`, which later ones may add to; the settled hull in `last`)
      const given = entry.ranges[i] ?? null, p = last.ranges[i]
      let r = given, ints = entry.ints[i], m = own?.[i]
      if (m) { m.given = given; m.ints = ints }
      // A hull grows from round to round: two functions that hand each other theirs, a round behind, would pass each other for good.
      if (r && p) {
        if (p[0] < r[0] || p[1] > r[1]) r = [Math.min(r[0], p[0]), Math.max(r[1], p[1])]
        if (last.ints[i] < ints) ints = last.ints[i]
      }
      if (sameHull(r, p) && !(r && ints !== last.ints[i])) { last.ints[i] = ints; continue }
      move(ARGS, scopeNo(name)); intervalsMoved = true
      if (!own) moving.set(name, own = entry.ranges.map(() => null))
      if (!m) m = own[i] = { moves: 0, stop: false, given, ints: entry.ints[i] }
      m.moves++
      if (r !== null && p !== null) {
        // A hull still moving at its third round is a recursion feeding its own argument
        // (`f(n - 1)` under `n !== 0`): the end that moved goes on to the constant the function
        // tests the parameter against, and the rounds after say whether it holds there.
        const grown = r
        if (m.moves === STOP_AT) {
          const at = stopsOf(name, i), lo = r[0] < p[0] ? at.filter(v => v <= grown[0]).pop() : undefined, hi = r[1] > p[1] ? at.find(v => v >= grown[1]) : undefined
          if (lo !== undefined || hi !== undefined) { r = [lo ?? r[0], hi ?? r[1]]; m.stop = true }
        }
        // One that moves on past the rounds such a test takes, in this function or in one it hands the argument
        // to (whose hull stops at its third move: what it hands back is this one's fourth), goes to the word's own end and may stay there (`f(i + 1)` under `i < n` with n any word, an
        // argument handed on as it came or made a word), the end that moves alone; one that moves on from there
        // opens, as does one of fractions, which no word holds. (What such a hull stood at before is no loss: where
        // its calls hand it less once nothing moves, it goes back to that, settleArgs.)
        if (m.moves >= (m.stop ? WORD_AT + 1 : WORD_AT)) {
          r = ints > 0 && grown[0] >= WORD_MIN && grown[1] <= WORD_MAX ? [grown[0] < p[0] ? WORD_MIN : grown[0], grown[1] > p[1] ? WORD_MAX : grown[1]] : null
          if (r === null) m.moves = OPEN_AT
        }
      }
      last.ranges[i] = r; last.ints[i] = ints
    }
    // (a size that changes changes the summary; one that has changed four rounds over opens, for good)
    for (let i = 0; i < n; i++) {
      let s = shapeMoves.get(name)?.[i] >= 4 ? null : entry.shapes[i] ?? null
      const p = first ? null : last.shapes[i]
      if (s !== p && !(s && p && sameShape(s, p))) {
        move(ARGS, scopeNo(name))
        let moves = shapeMoves.get(name)
        if (!moves) shapeMoves.set(name, moves = [])
        if ((moves[i] = (moves[i] ?? 0) + 1) >= 4) s = null
      }
      last.shapes[i] = s
    }
  }
  /** A loop `for (let i = a; i < b; i += c)` whose body leaves `i` alone: the
   *  counter and the integers it takes in the body; null for any other loop. */
  // whether an expression assigns, updates or deletes anything
  const writesIn = (e) => Array.isArray(e) && (MUTATE_OPS.has(e[0]) || e[0] === 'delete' || e.some((c, i) => i > 0 && writesIn(c)))
  const loopCounter = (n, test = n[2]) => {
    const init = n[1], step = n[3]
    if (!Array.isArray(init) || init[0] !== 'let' || !Array.isArray(test) || (test[0] !== '<' && test[0] !== '<=') || typeof test[1] !== 'string') return null
    // the counter is the declaration the test bounds; any other is a binding made once before the
    // loop (`let i = 0, l = data.length`) that writes nothing and runs no code of the program's:
    // `cut = (i = -1)` would move the counter, `cut = (a.length = 0)` the length a name holds
    let decl = null
    for (let k = 1; decl === null && k < init.length; k++) if (Array.isArray(init[k]) && init[k][0] === '=' && init[k][1] === test[1]) decl = init[k]
    if (decl === null) return null
    for (let k = 1; k < init.length; k++) if (init[k] !== decl && (!Array.isArray(init[k]) || init[k][0] !== '=' || writesIn(init[k][2]) || bodyRunsCode(init[k][2]))) return null
    const name = decl[1], from = spanOf(decl[2], current, true)
    if (!from) return null
    if (!Array.isArray(step) || step[1] !== name) return null
    const by = step[0] === '++' ? 1 : step[0] === '+=' ? spanOf(step[2], current, true)?.[0] : null
    if (!(by > 0) || assignedIn(n[4]).includes(name)) return null
    return { name, from, test }
  }
  const countedLoop = (n) => {
    const c = loopCounter(n)
    if (!c) return null
    const to = spanOf(c.test[2])
    return to ? [c.name, c.from[0], c.test[0] === '<' ? to[1] - 1 : to[1]] : null
  }
  // The integers a counter takes under a bound of any Number whose interval is
  // known (`i < n`, n a parameter its calls bound): below its ceiling, or at its
  // floor at most; a span alone, no trip count.
  const boundedCounter = (n) => {
    const c = loopCounter(n)
    const to = c && rangeOf(c.test[2])
    if (!to) return null
    const hi = c.test[0] === '<' ? Math.ceil(to[1]) - 1 : Math.floor(to[1])
    return hi >= c.from[0] && hi <= Number.MAX_SAFE_INTEGER ? [c.name, c.from[0], hi] : null
  }
  /** A loop `for (let i = a; i >= b; i -= c)` (`i > b`, `i--`) whose body leaves `i` alone:
   *  the counter and the integers it takes in the body, from its bound up to where it
   *  starts; a span alone, no trip count. null for any other loop. */
  const descendingCounter = (n) => {
    const init = n[1], test = n[2], step = n[3]
    if (!Array.isArray(init) || init[0] !== 'let' || init.length !== 2 || !Array.isArray(test) || (test[0] !== '>' && test[0] !== '>=') || typeof test[1] !== 'string') return null
    const decl = init[1]
    if (!Array.isArray(decl) || decl[0] !== '=' || decl[1] !== test[1] || !Array.isArray(step) || step[1] !== decl[1]) return null
    const name = decl[1], from = spanOf(decl[2], current, true), to = from && rangeOf(test[2])
    if (!to) return null
    const by = step[0] === '--' ? 1 : step[0] === '-=' ? spanOf(step[2], current, true)?.[0] : null
    if (!(by > 0) || assignedIn(n[4]).includes(name)) return null
    const lo = Math.floor(to[0]) + (test[0] === '>' ? 1 : 0)   // (a fractional bound's floor is at most the least integer the test admits)
    return lo <= from[1] && lo >= -Number.MAX_SAFE_INTEGER ? [name, lo, from[1]] : null
  }
  /** Whether a pass of a loop may end short in `m`, part of its body: a `return`, a `break` or a `continue`.
   *  One of a loop inside (`inner`) is that loop's own, but for one with a label, which may be any loop's. */
  const cutsPass = (m, inner) => {
    if (!Array.isArray(m) || m[0] === '=>') return false
    if (m[0] === 'return' || (m[0] === 'break' || m[0] === 'continue') && (!inner || m[1] != null)) return true
    const within = inner || m[0] === 'for' || m[0] === 'while'
    for (let i = 1; i < m.length; i++) if (cutsPass(m[i], within)) return true
    return false
  }
  // The trips a counted loop runs on every entry, each of them whole: -1 where its start, its end or its
  // step may be several values, or its body may cut a pass short.
  const exactTrip = (n) => {
    const c = loopCounter(n), to = c && spanOf(c.test[2]), by = c && (n[3][0] === '++' ? [1, 1] : spanOf(n[3][2], current, true))
    if (!to || c.from[0] !== c.from[1] || to[0] !== to[1] || by[0] !== by[1] || cutsPass(n[4], false)) return -1
    return Math.max(0, Math.ceil(((c.test[0] === '<' ? to[0] : to[0] + 1) - c.from[0]) / by[0]))
  }
  // A declaration the plan versions under a guard (prepare/split-bindings.js
  // versionRest) notes the lower bound the guard proves (`decl.lo`): the
  // binding's hull is that bound to the int32 top, kept while every later
  // assignment stays inside it (`ptr = (ptr + 1) % m` under `m > 0`), lost
  // for good by one the walk cannot bound.
  const HULL_TOP = 0x7fffffff
  // a hull joins what every visit of the declaration gives it (a counted loop's
  // body is walked once per count): the solve settles on the union
  const widenHull = (name, lo, hi) => {
    const old = hulls.get(name), nlo = old ? Math.min(old[0], lo) : lo, nhi = old ? Math.max(old[1], hi) : hi
    if (old && old[0] === nlo && old[1] === nhi) return
    hulls.set(name, [nlo, nhi]); move(HULL, nameNo(name))
  }
  const hulls = new Map(), hullLost = new Set()   // name → [lo, hi]; the names whose hull an assignment lost
  const loseHull = (name) => { hullLost.add(name); if (hulls.delete(name)) move(HULL, nameNo(name)) }
  // A hull is of integers: its readers take it for a span (spanOf: an element's index) and for
  // the binding's integer range (query.js hullOf). A name declared or assigned a value that may
  // be a fraction (`let x = i / 2`, `x = k ? 1 : 1.5`) has none, whatever interval holds it.
  const wholeValued = (e) => spanOf(e) !== null || numRangeOf(e)?.int === true
  // An index the guard proves below an array's length (`decl.bound`): the
  // binding stays below it while each assignment is a remainder by that
  // array's length of a non-negative dividend (`ptr = (ptr + 1) % m`).
  const indexBounds = new Map(), boundLost = new Set()   // name → the array binding it indexes within
  const boundOf = (name) => { meet(HULL, nameNo(name)); return indexBounds.get(name) }
  const noteHull = (d) => {
    const name = d[1]
    if (d.lo == null || hullLost.has(name)) return
    const r = rangeOf(d[2]), lo = r ? Math.max(d.lo, r[0]) : d.lo, hi = Math.min(d.hi ?? HULL_TOP, r ? r[1] : HULL_TOP)
    if (!(lo <= hi)) { loseHull(name); return }
    widenHull(name, lo, hi)
    if (d.bound != null && !boundLost.has(name) && indexBounds.get(name) !== d.bound) { indexBounds.set(name, d.bound); move(HULL, nameNo(name)) }
  }
  /** The numbers `r` of a declaration's value inside the bounds its version's guard proved of it: `m = a.length` under `m > 0`. */
  const withinNote = (r, d) => {
    if (!r || !r.int || d.lo == null) return r
    const lo = Math.max(r.lo, d.lo), hi = Math.min(r.hi, d.hi ?? HULL_TOP)
    return lo > hi || lo === r.lo && hi === r.hi ? r : nrValue(lo, hi, true, r.nz || lo > 0, r.nan)
  }
  const keepHull = (name, op, value) => {
    const hull = hullOf(name), bound = indexBounds.get(name)
    if (bound !== undefined) {
      const below = op === '=' && Array.isArray(value) && value[0] === '%' && value.length === 3 && lengthOf(value[2], bound) && (rangeOf(value[1])?.[0] ?? -1) >= 0
      if (!below) { boundLost.add(name); indexBounds.delete(name); move(HULL, nameNo(name)) }
    }
    if (!hull) return
    const e = op === '=' ? value : op === '++' || op === '--' ? [op === '++' ? '+' : '-', name, 1] : op === '+=' || op === '-=' || op === '*=' ? [op[0], name, value] : null
    const r = e === null ? null : rangeOf(e)
    if (r && r[0] >= hull[0] && r[1] <= hull[1] && wholeValued(e)) return
    // An assignment past the hull whose value is bounded whatever the binding held widens it, once: with no hull
    // read at all (`w = 2`, `w = (w + 1) & 255`) its value stays inside from there on, but where another fact it
    // reads moves (an element, an argument). Any other (`w = (w + 1) % 256`) is read again with the binding open
    // above where it left above, and a result that closes that side is the hull's new end (one that left below is
    // taken as it stands): a guess, one an assignment, which the next round checks, reading every assignment under
    // it. One that leaves again loses the hull. (A result of fractions, or one that closes no side, would be lost
    // by that round; it is not guessed, a hull being of integers inside a word.)
    if (r && hull[1] < HULL_TOP) {
      hullsShut = true
      const always = wholeWithin(e)
      hullsShut = false
      const by = op === '=' && Array.isArray(value) ? value : name
      let wide = null
      if (!hullGuessed.has(by)) {
        hulls.set(name, [hull[0], r[1] > hull[1] ? HULL_TOP : hull[1]])
        wide = wholeWithin(e)
        hulls.set(name, hull)
      }
      const told = always !== null && (wide === null || always[0] === wide[0] && always[1] === wide[1])
      const once = told ? hullWidened : hullGuessed
      if (told) wide = always
      if (wide !== null && !once.has(by)) { once.add(by); widenHull(name, wide[0], wide[1]); return }
    }
    loseHull(name)
  }
  const hullWidened = new Set(), hullGuessed = new Set()   // the assignments that widened a hull, as told and by a guess: by their value, a step (`w--`) by its name
  let hullsShut = false           // a value is read as if no binding had a hull
  // the integers a value lies in, a word's; null where it may be a fraction or nothing bounds it
  const wholeWithin = (e) => { const r = rangeOf(e); return r !== null && r[0] > -HULL_TOP - 1 && r[1] < HULL_TOP && wholeValued(e) ? r : null }
  // (prepare's `x | 0` of a length, or of the least of several: at most x where it is above zero)
  const wordOf = (v) => Array.isArray(v) && v[0] === '|' && Array.isArray(v[2]) && v[2][0] == null && v[2][1] === 0 ? v[1] : v
  const atMostZero = (e) => Array.isArray(e) && e[0] == null && typeof e[1] === 'number' && e[1] <= 0
  // The one value a name was given, with the scope it was given in: undefined for a parameter, null for a name given another.
  const givenOnce = (key) => key === null ? null : definitions[key]
  /** Whether a name holds one value for its life: a parameter, or a declaration never assigned again. */
  const settled = (key) => givenOnce(key) !== null
  const NAME_DEPTH = 8   // (names that name each other end there)
  const armArrays = new Set()   // the names a guard's arm holds its arrays by (prepare/split-bindings.js: the arm leaves the ones it bounds an index by their lengths)
  /** Whether `e` is the length of the array the name `arr` holds: `arr.length`, or a name given that once, nothing having taken elements from the array since. */
  const lengthOf = (e, arr, scope = current ?? MODULE, depth = 0) => {
    const v = wordOf(e)
    if (typeof v !== 'string') return Array.isArray(v) && v[0] === '.' && v[2] === 'length' && v[1] === arr
    const def = depth < NAME_DEPTH ? givenOnce(keyOf(v, scope)) : null
    if (!def || !lengthOf(def[1], arr, def[0], depth + 1)) return false
    const key = keyOf(arr)
    return armArrays.has(arr) || settled(key) && keepsLength(kindAt(key) ?? K.NONE)
  }
  // What a loop keeps its counter below. `for (let i = a; i < B; i += c)` from zero or above, whose body and test
  // leave `i` alone, holds it below each value B is the least of: a name, a length, a `Math.min` of several (the bound
  // of a split loop's main steps, plan/loops.js: under `max(…, 0)` where it may be below zero, the term of an array
  // that may be missing `a != null ? a.length : 0`, for where a term is zero no such counter is), and what a name
  // given once was given, seen through the names. Of those, by binding:
  // - `lengths`: the arrays whose length it is, which at each read in the body they still have. A name given once holds
  //   one array, and a length taken of it at any time stays within it where nothing takes elements from an array of
  //   its cell (`keepsLength`). A length the test itself reads needs that for a round alone (`staysPut`).
  // - `counts`: the names given once whose value it is, which an array may have been made with (`countOf`).
  // `index`: one is the length of a sequence, whatever became of it since: the counter is an index.
  // Facts of the names' definitions, not of the statement the walk stands at: no order of the program's statements,
  // no call and no closure between a length and its loop has a say. One record a loop (a visit must not allocate).
  const loopBounds = new Map()   // loop → { name, from, index, lengths, counts }
  const below = new Map()        // counter → its loop's record, while the body is walked
  const conjuncts = (t) => Array.isArray(t) && (t[0] === '&&' || t[0] === '__eager&&') ? [...conjuncts(t[1]), ...conjuncts(t[2])] : [t]
  const measurable = (k) => { const t = tagOf(k); return t === K.NONE || t === K.NULLISH || t === K.ABSENT || sequenceTag(t) || primArray(k) }
  // whether the array `name` holds where the loop's test reads its length is the one the body reads, as long as it was
  const staysPut = (loop, name, key, counter) => {
    const kept = settled(key)
    if (!kept && assignedIn(loop[4]).includes(name)) return false
    if ((kept || !callAssigned(key)) && keepsLength(kindAt(key) ?? K.NONE)) return true
    return !bodyRunsCode(loop[2]) && !bodyRunsCode(loop[4]) && !storesLength(loop[4], name, counter)
  }
  // (`loop`: the loop whose test reads `e` each round; null for a value a name was given)
  const boundBy = (by, e, scope, loop, depth) => {
    const v = wordOf(e)
    if (typeof v === 'string') {
      const key = keyOf(v, scope), def = givenOnce(key)
      if (def === null) return
      if (!by.counts.includes(key)) by.counts.push(key)
      if (def !== undefined && depth < NAME_DEPTH) boundBy(by, def[1], def[0], null, depth + 1)
      return
    }
    if (!Array.isArray(v)) return
    if (v[0] === '.' && v[2] === 'length' && typeof v[1] === 'string') {
      const key = keyOf(v[1], scope), k = key === null ? ANY : kindAt(key) ?? K.NONE
      if (!measurable(k)) return
      by.index = true
      if ((loop === null ? settled(key) && keepsLength(k) : staysPut(loop, v[1], key, by.name)) && !by.lengths.includes(key)) by.lengths.push(key)
      return
    }
    if (v[0] === '?:' && v.length === 4) {
      if (atMostZero(v[3])) boundBy(by, v[2], scope, loop, depth); else if (atMostZero(v[2])) boundBy(by, v[3], scope, loop, depth)
      return
    }
    if (v[0] !== '()' || v[1] !== 'math.min' && v[1] !== 'math.max') return
    const a = argList(v[2])
    if (v[1] === 'math.min') for (const t of a) boundBy(by, t, scope, loop, depth)
    else if (a.length === 2 && atMostZero(a[1])) boundBy(by, a[0], scope, loop, depth)
  }
  const boundedLoop = (n) => {
    // (a test that writes may move the counter, or an array's length, past what a term of it read)
    if (writesIn(n[2])) return null
    let by = null
    for (const t of conjuncts(n[2])) {   // the body is bounded by each term
      const c = loopCounter(n, t)
      if (!c || c.from[0] < 0 || c.test[0] !== '<') continue
      if (by === null) {
        by = loopBounds.get(n)
        if (!by) loopBounds.set(n, by = { name: c.name, from: 0, index: false, lengths: [], counts: [] })
        by.from = c.from[0]; by.index = false; by.lengths.length = by.counts.length = 0
      }
      boundBy(by, c.test[2], current ?? MODULE, n, 0)
    }
    return by
  }
  // The name whose value is the count the array of a binding was made with: `new Array(n)`, filled or not, by names given
  // once. A count is a Number (a string or a BigInt is the one element of its array), and an integer, or the
  // construction throws. A fact of the binding's own array: its cell joins those other counts made.
  const countOf = (e, scope, depth = 0) => {
    if (typeof e === 'string') { const def = depth < NAME_DEPTH ? givenOnce(keyOf(e, scope)) : null; return def ? countOf(def[1], def[0], depth + 1) : null }
    if (Array.isArray(e) && e[0] === '()' && Array.isArray(e[1]) && e[1][0] === '.' && e[1][2] === 'fill') return countOf(e[1][1], scope, depth)
    if (!countCtor(e) || typeof e[2] !== 'string') return null
    const key = keyOf(e[2], scope)
    return settled(key) && ((kindAt(key) ?? K.NONE) & TAGS & ~NULL_BITS & ~bitOf(K.NUMBER)) === 0 ? key : null
  }
  /** Whether the counter `idx` of a loop being walked stays inside the array the name `arr` holds. */
  const staysInside = (idx, arr, scope = current ?? MODULE) => {
    const by = below.get(idx)
    if (by === undefined) return false
    const key = keyOf(arr, scope)
    if (key === null) return false
    if (by.lengths.includes(key)) return true
    if (!by.counts.length || !keepsLength(kindAt(key) ?? K.NONE)) return false
    const count = countOf(arr, scope)
    return count !== null && by.counts.includes(count)
  }
  // An array holds fewer than 2^32 elements: a counter its length bounds is an index.
  const LENGTH_BOUND = 0xfffffffe
  /** The array of cell `c` takes `n` elements at the start, by `node` through the module's name `via`: of two names, neither holds the array's last pointer. */
  const growAtStart = (c, n, via, node) => {
    const g = grown.get(c)
    if (!g) grown.set(c, { n, name: via, steady: isConst(via), sites: [node] })
    else if (g.name === via) { g.n += n; g.sites.push(node) }
    else { unknown.add(c); resizedElsewhere.add(c) }
  }
  /** A store at `idx`: an index the count holds leaves the length alone; any other may extend it. */
  const storeAt = (arr, idx, recvName = null, node = null) => {
    const c = lenCell(arr)
    if (c < 0) return
    meet(LENGTH, c)
    if (node !== null) keepProof(presentStores, storesRefused, node, spanOf(idx, current, true) !== null)
    // (an index the guard keeps below this array's length, index.js keepHull: inside the count, no hole, no growth)
    if (recvName !== null && typeof idx === 'string' && boundOf(idx) === recvName) return
    // (a counter the loop keeps below this array's length, or the count it was made with: a cell the array has, as a read there is present)
    if (recvName !== null && typeof idx === 'string' && staysInside(idx, recvName)) return
    // (the store of a loop that fills the array just made: a cell the construction made)
    if (node !== null && fillStores.has(node)) return
    const span = typeof idx === 'string' && isArrayIndexKey(idx) ? [+idx, +idx] : spanOf(idx)
    // (in a function no call has bound yet the store has not run: the round that binds it decides)
    if ((!span || span[0] < 0) && !runs(current)) return
    // (a counter whose every round stores here at it, from 0: each store lands at the length at most)
    const appends = recvName !== null && typeof idx === 'string' && appendCounters.get(idx)?.has(recvName) === true
    // The store of a loop through which a function builds its array (`ownBuilds`, buildsAlone's
    // `fillSites`): the loop's rounds are the array's length where the store is an append of a
    // counted loop run whole, as a counted push is its count; else the cell is open for the round.
    if (node !== null && recvName !== null && current !== null && fillSites.has(node)) {
      const own = keyOf(recvName), lit = own !== null && (bindingScope[own] === current || lateOwners.get(own) === current) ? ownBuilds.get(own) : undefined
      if (lit !== undefined && cells.has(lit) && cell(cells.get(lit)) === c) {
        const b = builds.get(c)
        const whole = appends && exactTrips[0] >= 0
        if (!whole || b === null || (b && b.key !== own)) builds.set(c, null)
        else { const pushes = b?.pushes ?? new Map(); pushes.set(node, Math.max(0, exactTrips[0] - built[c])); if (!b) builds.set(c, { key: own, pushes, filled: true }) }
      }
    }
    // Such a loop at the module's top level, counted, run whole, under no other branch and with no push
    // of its own through the name, leaves the array as long as its rounds where it was shorter: a known
    // number of elements added once, at init, as counted pushes add theirs (`grown`; a name there is the module's).
    const counted = appends && node !== null && atStart() && countedDepth === 1 && branch === countedDepth && bindingScope[keyOf(recvName) ?? -1] === MODULE
      && exactTrips[0] >= 0 && appendCounters.get(idx).get(recvName) === true
    if (counted) {
      const more = exactTrips[0] - built[c] - (grown.get(c)?.n ?? 0)
      if (more > 0) growAtStart(c, more, recvName, node)
    }
    // Any other store of the module's own statements at or past the count the array was constructed with
    // may make it longer by a number no push counts (`const ps = []; ps[3] = 1` and four pushes leave
    // eight elements): the round's end takes the count of such an array back (`initStored`, fixpoint).
    // (one at an index the walk cannot bound opens the array below, for good)
    else if (atStart() && span && !(span[1] < built[c])) initStored.add(c)
    // A store can skip positions beyond the constructed count. Those cells
    // are absent even when every value explicitly stored is a Number/object.
    // (but the store that fills it: that one makes the length)
    const inside = !!span && span[1] < steadyAt(c) && !(node !== null && fillSites.has(node))
    // (kept by node for the loop that saves its array ahead of itself: nothing such a store does makes the array longer)
    if (inside && node !== null) steadyStores.add(node)
    if (span && span[0] >= 0 && !inside) wanted.add(c)
    if (!appends && !inside && (!span || lens[c] == null || lens[c] < 0 || span[1] > lens[c])) raiseHole(arr)
    if (!span || span[0] < 0) { setLen(c, LEN_OPEN, 'stored at an index the walk cannot bound'); unknown.add(c); resizedElsewhere.add(c) }
    else if (!(stores.get(c) >= span[1])) {
      if (onOpen && lens[c] >= 0 && span[1] >= lens[c]) onOpen(lens[c], `stored at index ${span[1]}`, current, site)
      stores.set(c, span[1]); move(LENGTH, c)
    }
  }
  const literalCount = (node) => {
    // a construction of a literal count (`new Array(4)`) has that many cells; so has one whose count is a name that holds
    // an integer for good (`new Array(N)`: `ints`)
    if (Array.isArray(node) && node[0] === '()' && node[1] === 'new.Array' && node.length === 3) {
      const count = integerOf(node[2])
      if (count >= 0 && count <= 0x7fffffff) return count
    }
    // (`Array.from({ length: N }, …)` of such a count too: an array-like of the one key; a count the program
    // computes may be a fraction, of which `from` makes fewer elements than a counter below it reads)
    if (Array.isArray(node) && node[0] === '()' && node[1] === 'Array.from' && node.length === 3) {
      const src = Array.isArray(node[2]) && node[2][0] === ',' ? node[2][1] : node[2]
      if (Array.isArray(src) && src[0] === '{}' && src.length === 2 && Array.isArray(src[1]) && src[1][0] === ':' && src[1][1] === 'length') {
        const count = integerOf(src[1][2])
        if (count >= 0 && count <= 0x7fffffff) return count
      }
    }
    if (!Array.isArray(node) || node[0] !== '[') return LEN_OPEN
    for (let i = 1; i < node.length; i++) if (Array.isArray(node[i]) && node[i][0] === '...') return LEN_OPEN
    return node.length - 1
  }
  // A literal's count with its spreads: `[...xs]` copies as many elements as `xs` holds where the
  // walk stands, a length it knows for an array of fixed length, one met built (`steady`), or, at
  // the top level of the module's own statements, one built with a count and grown since by the
  // counted pushes walked so far (`grown`, which a later statement's pushes have not reached and
  // a loop around the literal would have counted whole). A source of open count is asked for
  // (`wanted`), as an index is.
  const lengthHere = (arr) => {
    const n = fixedLen(arr)
    if (n >= 0) return n
    const c = lenCell(arr)
    if (c < 0) return -1
    meet(LENGTH, c)
    const whole = steadyAt(c)
    if (whole >= 0) return whole
    wanted.add(c)
    if (!atStart() || branch !== 0 || !(built[c] >= 0) || unknown.has(c)) return -1
    const len = built[c] + (grown.get(c)?.n ?? 0)
    return stores.get(c) >= len ? -1 : len
  }
  const copyCount = (node) => {
    const plain = literalCount(node)
    if (plain >= 0 || !Array.isArray(node) || node[0] !== '[') return plain
    let count = 0
    for (let i = 1; i < node.length; i++) {
      const e = node[i]
      if (!(Array.isArray(e) && e[0] === '...')) { count++; continue }
      const k = typeof e[1] === 'string' ? nameKind(e[1]) : null, len = k === null ? -1 : lengthHere(k)
      if (len < 0) return LEN_OPEN
      count += len
    }
    return count <= 0x7fffffff ? count : LEN_OPEN
  }
  const cellUp = []              // cell id → its parent; a root is its own
  // Typed elements have fixed widths; named properties keep ordinary values.
  // One cell per element type covers the typed receivers of that constructor;
  // the cell below covers a receiver whose constructor is unknown, and so
  // reaches them all: a store or an escape through it raises every read, a
  // read through it joins every cell.
  const typedProps = elems.length
  elems.push(K.NONE); ownElems.push(K.NONE); cellUp.push(typedProps)
  const typedPropsByAux = new Map()
  const typedPropsCell = (aux) => { let c = typedPropsByAux.get(aux); if (c === undefined) { c = elems.length; elems.push(K.NONE); ownElems.push(K.NONE); cellUp.push(c); typedPropsByAux.set(aux, c); move(CELL, typedProps) } return c }
  // one cell per element kind: a view and an owned array of it share their properties' kinds
  const typedAuxOf = (k) => tagOf(k) === K.TYPED && typedAux(k) !== UNKNOWN ? typedAux(k) & ~(TYPED_ELEM_VIEW_FLAG | TYPED_ELEM_ANY_VIEW_FLAG) : UNKNOWN
  const typedPropsCellOf = (k) => typedAuxOf(k) === UNKNOWN ? typedProps : typedPropsCell(typedAuxOf(k))
  const typedPropsOf = (k) => {
    let out = elems[cellRead(typedProps)]
    if (typedAuxOf(k) === UNKNOWN) { for (const c of typedPropsByAux.values()) out = merge(out, elems[cellRead(c)]) }
    else { const c = typedPropsByAux.get(typedAuxOf(k)); if (c !== undefined) out = merge(out, elems[cellRead(c)]) }
    return out
  }
  const cells = new Map()        // construction node (an array literal, a `new Map`) → cell id
  let cellTags = 0               // the tags of what the constructions make
  const cell = (id) => { while (cellUp[id] !== id) id = cellUp[id] = cellUp[cellUp[id]]; return id }
  const cellRead = (id) => { id = cell(id); meet(CELL, id); return id }   // for what the cell holds: a store asks its root alone
  /** The kind under its cell's present root. A join that gives no more than this moved nothing: the union did. */
  const canon = (k) => celled(k) ? (k & ~UNKNOWN) | cell(paramOf(k)) : k
  // A string literal key (`o['k']`, or a folded `o[KEY]`) names a slot.
  const literalKeyOf = (idx) => Array.isArray(idx) && (idx[0] == null || idx[0] === 'str') && typeof idx[1] === 'string' ? idx[1] : null
  // The name a number written as a key spells (ToPropertyKey); null for any other key.
  const numberName = (idx) => { const v = Array.isArray(idx) && idx[0] == null ? idx[1] : idx; return typeof v === 'number' ? String(v) : null }
  // A string or an integer written there, or by a name that holds one for good; null for any other.
  const literalOf = (e) => { const v = Array.isArray(e) && e[0] == null ? e[1] : typeof e === 'string' ? ints.get(e) : e; return typeof v === 'number' && Number.isInteger(v) ? v : literalKeyOf(e) }
  // What a store writes, where it is one literal: what a tag holds (noteLit). A name a test left one integer
  // holds that one there (`if (k === 0) rows.push({ k })`, the last arm of a ladder over `s & 3`).
  const storedLiteral = (e) => {
    const left = typeof e === 'string' && tested.size ? tested.get(keyOf(e)) : undefined
    return left !== undefined && left.span[0] === left.span[1] ? left.span[0] : literalOf(e)
  }
  const elemOf = (k) => {
    if (!celled(k)) return ANY
    const id = cellRead(paramOf(k)), elem = elems[id]
    if (setCells.has(id)) enumerateKeys(id)
    // A dynamic read uses the joined element. Only now can a heterogeneous
    // tuple lose the identities its positional reads still follow.
    if (paramOf(elem) === UNKNOWN) invalidateTuple(k)
    return elem
  }
  // A cell, closure or schema past the parameter's range is one the kind cannot name: it escapes.
  const cellOf = (node, tag, elem, nums = null) => {
    cellTags |= bitOf(tag)
    let id = cells.get(node)
    if (id === undefined) { id = elems.length; elems.push(elem); ownElems.push(K.NONE); cellUp.push(id); cells.set(node, id); changed = true }
    if (id >= UNKNOWN) { escape(elem); return kind(tag) }
    const k = kind(tag, id)
    // Cell identities survive numeric reseeding; constructor facts must be
    // restored each round along with the stores that feed the cell.
    raiseElem(k, elem, true, false, false, nums)
    return k
  }
  // `count`: how many elements the construction makes, LEN_OPEN where it is not one count
  const arrayOf = (node, elem, nums = null, count = literalCount(node)) => { const arr = cellOf(node, K.ARRAY, elem, nums); if (paramOf(arr) !== UNKNOWN) fixLen(cell(paramOf(arr)), count); return arr }
  /** The elements `flat` copies from elements of kind `e`, `flatMap` from results, `concat` from
   *  arguments: an array among them gives its own, one level down per unit of `depth` (null for a
   *  depth no literal names: any level's, arrays included), a primitive beside it is itself; an
   *  array of no cell gives elements of any kind. */
  const flatElems = (e, depth) => {
    let out = K.NONE
    const seen = new Set()
    for (let d = depth; ; d = d == null ? null : d - 1) {
      if (d === 0 || !hasTag(e, K.ARRAY)) return merge(out, e)
      if (!celled(e)) return orAny(out)
      out = merge(out, d == null ? e : e & TAGS & ~bitOf(K.ARRAY) ? e & TAGS & ~bitOf(K.ARRAY) | UNKNOWN : K.NONE)
      const c = cell(paramOf(e))
      if (seen.has(c)) return out
      seen.add(c)
      e = elemOf(e)
    }
  }
  /** `new Set(iterable)`: a cell holding the iterable's members. */
  const setOf = (node, base, count) => {
    const set = cellOf(node, K.SET, count ? iterated(node, ks[base]) : K.NONE)
    if (paramOf(set) !== UNKNOWN) { const c = cell(paramOf(set)); if (!setCells.has(c)) { setCells.add(c); move(CELL, c) } }
    return set
  }
  // A Set's members are handed out only by enumeration, like a map's keys: a
  // member whose identity the join drops is held until the set enumerates.
  const setCells = new Set()   // cell roots of Sets
  // The key (`i` 0) or the value (1) an entry of kind `e` gives a map: an array's, or what an object holds under the name.
  // A missing or null entry cannot complete the construction. In early solver rounds an unvisited callback can
  // contribute absence alone: retain bottom until its actual entry shape arrives.
  const entryPart = (e, i) => {
    const entry = core(e), row = rowOf(entry)
    return tagOf(entry) === K.NONE ? K.NONE : row ? row[i] ?? NULLISH : member(entry, String(i))
  }
  const mapOf = (node, base, count) => {
    const source = count ? ks[base] : K.NONE, copies = tagOf(source) === K.MAP, entry = copies ? K.NONE : iterated(node, source)
    const map = cellOf(node, K.MAP, copies ? elemOf(source) : entryPart(entry, 1))
    if (count) raiseKey(map, copies ? keysOf(source) : entryPart(entry, 0))
    return map
  }
  // `Object.fromEntries(entries)`: a dictionary of the entries' values.
  const dictOf = (node, base, count) => {
    const value = count ? entryPart(iterated(node, ks[base]), 1) : K.NONE, dict = cellOf(node, K.HASH, value)
    markWild(dict, value)
    return dict
  }
  // `Object.groupBy(xs, f)`, `Map.groupBy(xs, f)`: under what f answers of an element and its index, an array of the elements so answered.
  const groupsOf = (node, base, count, tag) => {
    if (count !== 2 || spreadAt(base, count) < count) { escapeArgs(base, count); return kind(tag) }
    const elem = iterated(node, ks[base]), b = sp
    pushK(elem); pushK(NUMBER)
    const key = runCallback(ks[base + 1], b)
    const rows = arrayOf(pairNodeOf(node[2]), elem, null, LEN_OPEN), groups = cellOf(node, tag, rows)
    if (tag === K.MAP) raiseKey(groups, key)
    return groups
  }
  const invalidateTuple = arr => {
    if (!celled(arr)) return
    const id = cell(paramOf(arr)), row = tuples.get(id)
    if (row !== null) {
      tuples.set(id, null); move(CELL, id); move(QUIET, id)
      if (row && paramOf(elems[id]) === UNKNOWN) for (const k of row) lose(k)
    }
  }
  // (one place of an array's row: the first it is given at all is heard too, the length of the row being what is told apart)
  const raiseRow = (c, row, i, k) => { const old = row[i], nk = merge(old ?? K.NONE, k); if (nk !== old) { row[i] = nk; if (old === undefined || nk !== canon(old)) move(CELL, c) } }
  /** Join the numbers `r` into the cell's (`elemNums`): null (unbounded) opens it. */
  const raiseNums = (id, r) => {
    const old = elemNums[id]
    if (old === null || r === NR_NONE) return
    // (a deferred store into a cell still bounded: the confirming rounds open it)
    if (r === NR_DEFER) { let late = deferredIn.get(walking); if (!late) deferredIn.set(walking, late = []); late.push(id); return }
    let next = old === undefined ? r : nrJoin(old, r)
    if (old !== undefined && next !== null && !nrEqual(old, next) && widened(elemNumRaises, id)) next = null
    if (old === undefined || !nrEqual(old, next)) { elemNums[id] = next; move(CELL, id) }
  }
  // `nums`: the numbers the store puts in the cell (num-range.js), NR_NONE for
  // none; left out, a store of a number opens the cell's range. `shape`: the
  // size of the typed array stored (elemShapes); left out, one opens it.
  // `own`: what the program itself stores (`ownElems`), K.NONE for the host's opening.
  const raiseElem = (arr, k, literal = false, keyed = false, hole = false, nums = null, shape = null, own = k) => {
    if (!celled(arr)) return
    const id = cell(paramOf(arr))
    // a stored value that may be missing: the cell may hold the undefined box itself, not only holes
    if (!hole && hasTag(k, K.ABSENT)) absentStored.add(id)
    if (hostArrays.has(id) && retainedArrays.has(id)) { retain(k); escapeToHost(k); k = ANY; literal = false; nums = null; shape = null }
    if (!hole && hasTag(k, K.NUMBER)) raiseNums(id, nums)
    if (!hole) raiseElemShape(id, k, shape)
    if (!literal) invalidateTuple(arr)
    const held = setCells.has(id) && !enumerated.has(id), quiet = held || !!tuples.get(id)
    if (quiet) meet(QUIET, id)
    const old = elems[id]
    let nk = merge(old, k, quiet)
    // The join may raise the cell itself (an element it loses escapes the
    // array): the value it left is folded in, never written over.
    if (elems[id] !== old) nk = merge(elems[id], nk, true)
    if (held && paramOf(nk) === UNKNOWN) { holdKey(id, elems[id]); holdKey(id, k) }
    const was = elems[id]
    if (nk !== was) { elems[id] = nk; if (nk !== canon(was)) move(CELL, id) }
    const oo = ownElems[id] ?? K.NONE, on = merge(oo, own, quiet)
    if (on !== oo) { ownElems[id] = on; if (on !== canon(oo)) move(CELL, id) }
    // A keyed dictionary's entry stored under a name the summary does not see.
    if (!keyed && hasTag(arr, K.HASH) && keyedCells.has(id)) raiseWildCell(id, k)
  }

  // A hole an array may have (a construction's count, a store past the length,
  // a length written, a deletion): absent, but not a value stored.
  const raiseHole = (arr) => raiseElem(arr, ABSENT, false, false, true)

  const unify = (a, b) => {
    a = cell(a); b = cell(b)
    if (a === b) return a
    // Two rows unify by position (`[[m, 'a'], [n, 'b']]`: the pair a
    // destructuring reads keeps its identities). Of two counts only the count
    // is lost: a position past the shorter holds what the longer has there or
    // nothing (`[a, [mono]]` beside `[a, b]`, buses of two channels and of
    // one: every bus holds channel 0, channel 1 may be missing), `min` the
    // fewer. A cell without a row is no row.
    const ra = tuples.get(a), rb = tuples.get(b), rows = !!(ra && rb)
    if (!rows) { invalidateTuple(kind(K.ARRAY, a)); invalidateTuple(kind(K.ARRAY, b)) }
    cellUp[b] = a; move(CELL, a); move(CELL, b); move(LENGTH, a); move(LENGTH, b); move(QUIET, b)
    const la = lens[a] ?? LEN_OPEN, lb = lens[b] ?? LEN_OPEN
    if (la !== lb) { if (onOpen && (la >= 0 || lb >= 0)) onOpen(Math.max(la, lb), lb < 0 || la < 0 ? 'joined with an array whose length may change' : `joined with an array of ${Math.min(la, lb)} elements`, current, site); lens[a] = LEN_OPEN }
    if (stores.get(b) > (stores.get(a) ?? -1)) stores.set(a, stores.get(b))
    const ba = built[a] ?? LEN_OPEN, bb = built[b] ?? LEN_OPEN
    built[a] = ba === bb ? ba : LEN_OPEN
    if (unknown.has(b)) unknown.add(a)
    if (resizedElsewhere.has(b)) resizedElsewhere.add(a)
    if (shortened.has(b)) shortened.add(a)
    if (wildCells.has(b)) wildCells.add(a)
    if (lostCells[b] === true) lostCells[a] = true
    const ga = grown.get(a), gb = grown.get(b)
    if (gb) { if (!ga) grown.set(a, gb); else if (ga.name === gb.name) { ga.n += gb.n; for (const s of gb.sites) ga.sites.push(s) } else { unknown.add(a); resizedElsewhere.add(a) } }
    multiSite.add(a)
    if (builds.has(b)) builds.set(a, builds.has(a) ? null : builds.get(b))
    // The cells are one before the rows merge: a row that reaches itself ends here.
    if (rows) {
      tuples.set(b, null)
      const la = ra.length, lb = rb.length, short = Math.min(la, lb)
      for (let i = 0; i < Math.max(la, lb); i++) {
        let nk = merge(ra[i] ?? K.NONE, rb[i] ?? K.NONE)
        if (i >= short) nk = merge(nk, ABSENT)
        if (nk !== ra[i]) ra[i] = nk
      }
      if (la !== lb || ra.min !== undefined || rb.min !== undefined) ra.min = Math.min(ra.min ?? la, rb.min ?? lb)
    }
    if (hostArrays.has(b)) hostArrays.add(a)
    if (retainedArrays.has(b)) retainedArrays.add(a)
    raiseElem(kind(K.ARRAY, a), elems[b], rows, false, false, elemNums[b] === undefined ? NR_NONE : elemNums[b], elemShapes[b] ?? null, ownElems[b] ?? K.NONE)
    if (keyedCells.has(a) && !keyedCells.has(b)) { keyedCells.delete(a); move(CELL, a) }
    if (cellShapes.has(b)) addCellShapes(a, cellShapes.get(b))
    if (cellLostObject.has(b)) addCellLost(a)
    if (!shapeCells.has(b) && shapeCells.delete(a)) move(CELL, a)
    const pb = cellProps.get(b); if (pb) for (const [prop, k] of pb) raiseProp(kind(K.ARRAY, a), prop, k)
    if (cellWild.has(b)) raiseWild(kind(K.ARRAY, a), cellWild.get(b))
    if (cellNumeric.has(b)) raiseNumeric(kind(K.ARRAY, a), cellNumeric.get(b), elemNums[b] === undefined ? NR_NONE : elemNums[b])
    if (setCells.has(b)) { setCells.add(a); move(CELL, a) }
    if (enumerated.has(b)) enumerateKeys(a)
    if (heldKeys.has(b)) for (const k of heldKeys.get(b)) holdKey(a, k)
    if (mapKeys.has(b)) raiseKey(kind(K.MAP, a), mapKeys.get(b))
    return a
  }
  // An array used as a dictionary (`const ctx = []; for (k in SECTION) ctx[k] = []`;
  // `ctx.type`): its string-keyed entries live beside the elements, one kind per
  // literal name and one for every computed string key (`cellWild`), which any
  // name may read. Array-index spellings share the element cell; a computed string
  // can name an element too, so its stores also join that cell.
  const cellProps = new Map()   // cell root → Map(name → kind)
  const propArrays = new Set()  // the array cells named properties are stored on, as they were when stored (a reader takes each member's root)
  // A closure's own properties (`fn.ops = ops` on a dispatcher, a handler's
  // metadata): per closure site, the join of what every instance stores under
  // the name. A read on a set joins its members; a name never stored reads
  // undefined. An escaped closure may be written by anyone: its properties are
  // read as ANY and what it holds escapes with it.
  const closureProps = new Map()   // closure id → Map(name → kind)
  // What a closure holds under a name no store spells (`fn[k] = v`; a deleted
  // property's absence): every name of it may read it.
  const closureWild = new Map()    // closure id → kind
  const closureOwn = (recv) => tagOf(recv) === K.CLOSURE && paramOf(recv) !== UNKNOWN && !membersOf(paramOf(recv)).some(hasEscaped)
  /** Whether `k` is a function that holds no property: a copy of it (`Object.assign(o, f)`) copies nothing. */
  const bareFunction = (k) => closureOwn(k) && membersOf(paramOf(k)).every(id => !ownOf(id)?.size && !closureWild.has(id))
  const raiseClosureProp = (id, prop, k) => {
    if (escaped.has(id) || LANGUAGE_CALLS.has(prop) && hasTag(k, K.CLOSURE)) escape(k)   // (run where no call names it, as `raiseSlot`'s)
    let m = closureProps.get(id); if (!m) closureProps.set(id, m = new Map())
    const old = m.get(prop) ?? K.NONE, nk = merge(old, k)
    if (nk !== old) { m.set(prop, nk); if (nk !== canon(old)) move(CALL, callNo(id, OWNS)) }
  }
  const raiseClosureWild = (recv, k) => {
    for (const id of membersOf(paramOf(recv))) {
      if (escaped.has(id)) escape(k)
      const old = closureWild.get(id) ?? K.NONE, nk = merge(old, k)
      if (nk !== old) { closureWild.set(id, nk); if (nk !== canon(old)) move(CALL, callNo(id, OWNS)) }
    }
  }
  const closurePropOf = (recv, prop) => { let k = K.NONE; for (const id of membersOf(paramOf(recv))) k = merge(k, closureMemberProp(id, prop)); return k }
  // A closure's own property, joined, for a derived class, with what its base
  // holds under the name, which a read finds where the class holds none
  // (jzify/classes.js STATIC_BASE): a base of unknown identity, or one that
  // escaped, holds anything.
  const closureMemberProp = (id, prop, depth = 0) => {
    const own = ownOf(id)
    let k = merge(own?.get(prop) ?? K.NONE, closureWild.get(id) ?? K.NONE)
    const base = prop === STATIC_BASE || isPrivate(prop) ? undefined : own?.get(STATIC_BASE)
    if (base === undefined) return k
    if (tagOf(base) !== K.CLOSURE || paramOf(base) === UNKNOWN || depth > 64) return merge(k, ANY)
    for (const b of membersOf(paramOf(base))) k = merge(k, hasEscaped(b) ? ANY : closureMemberProp(b, prop, depth + 1))
    return k
  }
  // The accessor a function's table names, or its base's (a class's static one, under the slot it
  // lowers to); NONE for none, an undefined of its own among them, which hides its base's (jzify/classes.js
  // ownStatics). A base the solve does not know answers the property itself with ANY.
  const closureAccessor = (id, slot, depth = 0) => {
    const own = ownOf(id), base = own?.get(STATIC_BASE), held = own?.get(slot) ?? K.NONE
    if (held !== K.NONE) return tagOf(core(held)) === K.NONE ? K.NONE : held
    let k = K.NONE
    if (base !== undefined && knownClosure(base) && depth <= 64) for (const b of membersOf(paramOf(base))) if (!hasEscaped(b)) k = merge(k, closureAccessor(b, slot, depth + 1))
    return k
  }
  // Whether a function's own property holds its lifted function alone: every
  // store into it so far (through the function's name, an alias, a parameter,
  // a computed key) stored that function, and the function reached no code
  // that may store another. One not stored yet holds what its definition will.
  const holdsLifted = (recv, prop, lifted) => {
    if (!closureOwn(recv)) return false
    const k = closurePropOf(recv, prop), id = closureSetIds.get(lifted)
    return k === K.NONE || id !== undefined && k === kind(K.CLOSURE, id)
  }
  const cellWild = new Map()    // cell root → kind stored under a computed string key
  const cellNumeric = new Map() // cell root → kind stored under a Number key, possibly outside array indices
  // A dictionary built by a literal with a spread or a computed key: its
  // entries are known by name (cellProps) or under an unknown name (cellWild),
  // so a read by a literal name is that name's entries alone.
  const keyedCells = new Set()
  const raiseWildCell = (c, k) => { const old = cellWild.get(c) ?? K.NONE, nk = merge(old, k); if (nk !== old) { cellWild.set(c, nk); if (nk !== canon(old)) move(CELL, c) } }
  // (an accessor's half kept in a cell, of a class over an array: `raiseProp` escaped it, and a read under its name answers anything)
  const getsHere = (c, prop) => { if (!accessorsBeside) { meet(WORLD, BESIDE); return false } return cellProps.get(c)?.has(getterOf(prop)) === true }
  const hashPropOf = (h, prop) => { const c = cellRead(paramOf(h)); if (getsHere(c, prop)) return ANY; if (!keyedCells.has(c)) return elemOf(h); return merge(cellProps.get(c)?.get(prop) ?? K.NONE, cellWild.get(c) ?? K.NONE) }
  const propOf = (arr, prop) => { const c = cellRead(paramOf(arr)); if (getsHere(c, prop)) return ANY; return merge(merge(isArrayIndexKey(prop) ? elemOf(arr) : cellProps.get(c)?.get(prop) ?? K.NONE, canonicalNumeric(prop) ? cellNumeric.get(c) ?? K.NONE : K.NONE), cellWild.get(c) ?? K.NONE) }
  const numericPropsOf = (arr, own = false) => { const c = cellRead(paramOf(arr)); if (!own && hostArrays.has(c) && retainedArrays.has(c)) return ANY; let k = merge(cellNumeric.get(c) ?? K.NONE, cellWild.get(c) ?? K.NONE); for (const [name, pk] of cellProps.get(c) ?? []) if (canonicalNumeric(name)) k = merge(k, pk); return k }
  const anyPropOf = (arr) => { const c = cellRead(paramOf(arr)); let k = merge(merge(elemOf(arr), cellNumeric.get(c) ?? K.NONE), cellWild.get(c) ?? K.NONE); for (const pk of cellProps.get(c)?.values() ?? []) k = merge(k, pk); return k }
  const raiseProp = (arr, prop, k) => {
    const t = tagOf(arr)
    if (!(t === K.ARRAY || isDict(arr)) || paramOf(arr) === UNKNOWN) return
    if (t === K.ARRAY && isArrayIndexKey(prop)) { storeAt(arr, prop); raiseElem(arr, k); return }
    if (t === K.ARRAY && prop === 'length') { shorten(arr, 'length written as a property'); raiseHole(arr) }
    if (t !== K.ARRAY) raiseElem(arr, k, false, true)
    const c = cell(paramOf(arr)); let m = cellProps.get(c)
    if (t === K.ARRAY) propArrays.add(c)
    if (accessorName(prop)) { accessorBeside(); escape(k) } else if (cellWild.get(c) === ANY || LANGUAGE_CALLS.has(prop) && hasTag(k, K.CLOSURE)) escape(k)
    if (!m) cellProps.set(c, m = new Map())
    const old = m.get(prop) ?? K.NONE, nk = merge(old, k)
    if (nk !== old) { m.set(prop, nk); if (nk !== canon(old)) move(CELL, c) }
  }
  const raiseWild = (arr, k) => { const t = tagOf(arr); if (!(t === K.ARRAY || isDict(arr)) || paramOf(arr) === UNKNOWN) return; if (t === K.ARRAY) { shorten(arr, 'stored under an unknown property'); raiseHole(arr) } raiseElem(arr, k, false, true); raiseWildCell(cell(paramOf(arr)), k) }
  // A map's keys: stored by `set`, handed out only by enumeration (keys(),
  // entries(), forEach, iteration, a copy). A key kept in a map is lost when
  // the map enumerates or is itself lost, not when it is stored.
  // A key whose identity the keys' join drops (a shape stored beside an
  // unknown key) is held until the keys are handed out: a map read only by
  // `get`/`has` never shows its keys, so they keep their shapes.
  const mapKeys = new Map()   // cell root → the keys' kind
  const heldKeys = new Map()  // cell root → kinds the keys' join dropped, escaped on enumeration
  const enumerated = new Set()   // cell roots whose keys were handed out
  const enumerateKeys = (c) => {
    if (enumerated.has(c)) return
    enumerated.add(c); move(CELL, c); move(QUIET, c)
    const held = heldKeys.get(c); if (held) { heldKeys.delete(c); for (const k of held) escape(k) }
  }
  const holdKey = (c, k) => {
    if (paramOf(k) === UNKNOWN) return
    if (enumerated.has(c)) { escape(k); return }
    let h = heldKeys.get(c); if (!h) heldKeys.set(c, h = new Set())
    if (h.has(k)) return
    let more = true
    for (const held of h) if (canon(held) === canon(k)) more = false
    h.add(k); if (more) move(CELL, c)
  }
  const keysOf = (k) => { if (!celled(k)) return ANY; const c = cellRead(paramOf(k)); enumerateKeys(c); return mapKeys.get(c) ?? K.NONE }
  const raiseKey = (map, k) => {
    if (!celled(map)) { escape(k); return }
    const c = cell(paramOf(map)), old = mapKeys.get(c) ?? K.NONE, quiet = !enumerated.has(c), nk = merge(old, k, quiet)
    if (quiet) meet(QUIET, c)
    if (quiet && paramOf(nk) === UNKNOWN) { holdKey(c, old); holdKey(c, k) }
    if (nk !== old) { mapKeys.set(c, nk); if (nk !== canon(old)) move(CELL, c) }
  }
  const pairNodes = new Map()   // an entries() call → its pair array's cell key
  const pairNodeOf = (node) => { let p = pairNodes.get(node); if (!p) pairNodes.set(node, p = ['pair', node]); return p }
  const tuplePair = (node, kk, vk) => {
    const pair = arrayOf(pairNodeOf(node), K.NONE)
    if (!celled(pair)) { escape(kk); escape(vk); return pair }
    const c = cell(paramOf(pair))
    if (!tuples.has(c)) tuples.set(c, [])
    const row = tuples.get(c)
    for (let i = 0; i < 2; i++) {
      const k = i ? vk : kk
      if (row) raiseRow(c, row, i, k)
      raiseElem(pair, k, true)
    }
    return pair
  }
  /** A numeric key names an element. A number that may be missing can also
   * name the property "undefined" or "null", a stored entry, never length or
   * a method; a key that is only missing names those alone (a read of an
   * element not stored yet in the round that walks it, which a later round
   * makes a number: what it joined here stays). Other keys can also name
   * length or an inherited method,
   * independently of the values stored beside the elements. */
  const entryOf = (arr, ik) => {
    const t = tagOf(ik)
    if (paramOf(arr) === UNKNOWN) return ANY
    if (ik === NUMBER) return merge(elemOf(arr), numericPropsOf(arr))
    if (t === K.NONE) return K.NONE
    if (core(ik) === NUMBER || t === K.NULLISH || t === K.ABSENT) return anyPropOf(arr)
    return merge(anyPropOf(arr), join(NUMBER, kind(K.CLOSURE)))
  }
  // A read of an array its call is still building (`own`, buildingRead): the
  // elements the program stored, by a Number key; any other key as any read.
  const elemRead = (arr, own) => { const e = elemOf(arr); return own ? ownElems[cell(paramOf(arr))] ?? K.NONE : e }
  const entryRead = (arr, ik, own) => own && ik === NUMBER ? merge(elemRead(arr, true), numericPropsOf(arr, true)) : entryOf(arr, ik)
  const raiseNumeric = (arr, k, nums = null) => {
    const c = cell(paramOf(arr)), old = cellNumeric.get(c) ?? K.NONE, nk = merge(old, k)
    if (nk !== old) { cellNumeric.set(c, nk); if (nk !== canon(old)) move(CELL, c) }
    raiseElem(arr, k, false, false, false, nums)
  }
  // `nums`: the numbers the stored value can be (storedNums), null where unbounded.
  // `rising`: the key names no property for all that its span is not known (`noteStoreIndex`).
  const raiseEntry = (arr, ik, k, idx, nums = null, shape = null, rising = false) => {
    const t = tagOf(ik), r = ik === NUMBER ? spanOf(idx, current, true) : null
    if (rising || r && r[0] >= 0 && r[1] < 0xffffffff) raiseElem(arr, k, false, false, false, nums, shape)
    else if (ik === NUMBER) raiseNumeric(arr, k, nums)
    else if (t === K.STRING) raiseWild(arr, k)
    else if (t !== K.NONE) { raiseElem(arr, k); raiseWild(arr, k) }
  }
  /** A value the summary no longer follows: a closure's callers become unknown, an array's elements too. */
  // A lost shape's fields are read through receivers the summary cannot
  // name: their values are lost with it (`raiseSlot` loses later stores).
  // A field read through a receiver of lost shape answers with every shape's
  // value of the name (`lostObjectRead`), so a store through that value
  // reaches the summary; a name that read cannot answer precisely (a foreign
  // object may hold it, a class member or a dynamic store bears it) hides the
  // stores, and its value escapes with the shape. So does an accessor a
  // literal defines (`{ get x() {…} }`, the slots `x__get` and `x__set`) and
  // what its name holds in another shape: a read, a store or an enumeration
  // through a receiver of lost shape runs it where no call names it.
  const accessorName = (prop) => typeof prop === 'string' && (prop.endsWith(ACCESSOR_GET) || prop.endsWith(ACCESSOR_SET))
  /** Whether an object of no layout, or a member an object holds of its own, may answer a read of the name. */
  const anyones = (prop) => !isPrivate(prop) && (foreignObjects || foreignProps.has(prop) || memberMayBeOwn(prop) || (meet(WORLD, FOREIGN), false))
  const lostReadPrecise = (prop) => !(anyones(prop) || lostReads.has(prop) || membersByName.has(prop) || membersByName.has(getterOf(prop)) ||
    accessorName(prop) || accessorAt(prop))
  const loseShape = (sid) => {
    if (opaqueSchemas.has(sid)) return
    if (onLose) onLose(layouts[sid], losing ?? 'escaped', current ?? giver, site)
    opaqueSchemas.add(sid); move(LOST, sid); move(KIN, layouts[sid])
    poisonLost(sid)
    escapeMixedOf(sid)
    schemas[sid].forEach((p, i) => { if (!lostReadPrecise(p)) escape(slotRow(sid)[i]) })
    for (const [p, k] of sideProps.get(sid) ?? []) if (!lostReadPrecise(p)) escape(k)
    escape(sideWild.get(sid) ?? K.NONE)
    if (iterFacts(sid)) loseIter(sid)
    if (promiseSites.has(sid)) escape(promiseSites.get(sid))
    forFolded(sid, loseShape)
  }
  // A typed array's named properties come from stores the walk sees, or from
  // a builtin that writes its argument (escapeObject): the host holds a view
  // of the elements alone, so an escape opens no cell.
  const escapeTypedProps = (k) => {
    const c = typedPropsCellOf(k), previous = elems[c]
    if (previous === ANY) return
    // Publish the top value before following aliases back into this cell.
    elems[c] = ANY; ownElems[c] = ANY; move(CELL, c)
    escape(previous)
  }
  const escape = (k) => {
    if (tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN) for (const sid of shapesOf(paramOf(k))) loseShape(sid)
    if (tagOf(k) === K.CLOSURE && paramOf(k) !== UNKNOWN) for (const id of membersOf(paramOf(k))) escapeId(id)
    // The cell goes to ANY before its elements escape: an array of itself ends there.
    if (celled(k)) {
      shorten(k, losing ?? 'held where the summary cannot see')
      invalidateTuple(k); const id = cell(paramOf(k)); if (lostCells[id] !== true) { lostCells[id] = true; move(CELL, id) }
      const e = elems[id], oe = ownElems[id] ?? K.NONE; if (setCells.has(id)) enumerateKeys(id); if (e !== ANY) { elems[id] = ANY; raiseNums(id, null); elemShapes[id] = OPEN_SHAPE; move(CELL, id); escape(e) }
      if (oe !== ANY) { ownElems[id] = ANY; move(CELL, id); escape(oe) }
      if (tagOf(k) === K.ARRAY || primArray(k) || hasTag(k, K.HASH)) {
        const w = cellWild.get(id) ?? K.NONE
        if (w !== ANY) {
          // Named/numeric properties can point back to this cell too. Mark
          // their top value before following those edges, as for elements.
          cellWild.set(id, ANY); move(CELL, id)
          for (const pk of cellProps.get(id)?.values() ?? []) escape(pk)
          escape(cellNumeric.get(id) ?? K.NONE); escape(w)
        }
      }
      if (cellShapes.has(id)) { for (const sid of cellShapes.get(id)) loseShape(sid); addCellLost(id) }
      if (tagOf(k) === K.MAP) { enumerateKeys(id); const kk = mapKeys.get(id) ?? K.NONE; if (kk !== ANY) { mapKeys.set(id, ANY); move(CELL, id); escape(kk) } }
    }
  }
  /** An object handed to code the summary cannot see: its fields may be stored to. */
  // An own property stored under a class member's name shadows the member
  // (jzify/classes.js): a store of a non-field property on an instance, or
  // through a receiver of unknown shape, under the name or, for a value that may
  // be a function, under a key only the run knows (`shadowAny`). A store by code the
  // summary cannot see does not reach a class member (the class contract, jzify/classes.js).
  // The table keeps, by name, the kinds of the values a store gives it, so that `{ push: fn }` costs no array its `push`;
  // under ANY_NAME, those a function is stored on by a key only the run knows, but for a store through a receiver of
  // unknown kind (`x[k] = f`), which reaches no builtin's method either.
  // `ownCalled` is what a call of the name may reach: a store through a receiver of unknown kind of a value that is no
  // function (`node.at = 5`) costs no array its `at(…)`.
  const ownNames = new Map(), ownCalled = new Map()
  const noteOwn = (names, recv, name) => {
    const had = names.get(name) ?? 0, now = had | recv & OWNERS
    if (now !== had) { names.set(name, now); move(MEMBER, nameNo(name)) }
  }
  const markOwn = (recv, name, v) => { noteOwn(ownNames, recv, name); if (!unknownKind(recv) || mayBeFunction(v)) noteOwn(ownCalled, recv, name) }
  const wildCells = new Set(), lostCells = []
  const mayBeFunction = (v) => hasTag(v, K.CLOSURE) && (tagOf(v) === K.CLOSURE || isLoose())
  // (the functions kept under a key only the run knows, a language call's name for all that shows: `walkAll`)
  const underKeys = new Set()
  const markWild = (recv, v) => {
    if (!mayBeFunction(v)) return
    if (tagOf(v) === K.CLOSURE && paramOf(v) !== UNKNOWN) for (const id of membersOf(paramOf(v))) underKeys.add(id)
    if (unknownKind(recv)) return
    markOwn(recv, ANY_NAME, v)
    if ((recv & CELL_TAGS) === 0) return
    if (!celled(recv)) markOwn(recv & CELL_TAGS, LOST_NAME, v)
    else { const c = cell(paramOf(recv)); if (!wildCells.has(c)) { wildCells.add(c); move(CELL, c) } }
  }
  // The key of a `for…in` is one of its receiver's names (`for (const k in H) S[k] = (n) => H[k](n).length`): a store under
  // it goes under each of them, where the walk can list them. Answers whether it did.
  const markListed = (recv, idx, v) => {
    const each = typeof idx === 'string' ? givenOnce(keyOf(idx))?.[1] : null
    if (!Array.isArray(each) || each[0] !== '[]' || typeof each[1] !== 'string') return false
    const list = givenOnce(keyOf(each[1]))?.[1], keys = Array.isArray(list) && list[0] === '?:' ? list[3] : list
    if (!Array.isArray(keys) || keys[0] !== '()' || keys[1] !== '__keys_ro' || typeof keys[2] !== 'string') return false
    const key = keyOf(keys[2]), from = key === null ? ANY : core(kindAt(key) ?? K.NONE)
    if (tagOf(from) === K.NONE) return true     // (no receiver yet: a later round's)
    if (!knownShapes(from)) return false
    for (const sid of shapesOf(paramOf(from))) {
      meet(SITE, sid)
      if ((sideWild.get(sid) ?? K.NONE) !== K.NONE) return false
      for (const name of schemas[sid]) if (accessorName(name)) return false
    }
    for (const sid of shapesOf(paramOf(from))) {
      for (const name of schemas[sid]) markNamed(recv, name, v)
      const side = sideProps.get(sid)
      if (side !== undefined) for (const name of side.keys()) markNamed(recv, name, v)
    }
    return true
  }
  const markNamed = (recv, name, v) => { markOwn(recv, name, v); if (LANGUAGE_CALLS.has(name) && hasTag(v, K.CLOSURE)) escape(v) }
  const meetNames = (name) => { meet(MEMBER, nameNo(name)); meet(MEMBER, nameNo(ANY_NAME)); meet(MEMBER, nameNo(LOST_NAME)) }
  const mayOwnMember = (k, name) => mayOwnHere(ownNames, wildCells, lostCells, cellRead, name, k) || (meetNames(name), false)
  const mayCallOwn = (k, name) => mayOwnHere(ownCalled, wildCells, lostCells, cellRead, name, k) || (meetNames(name), false)
  // An accessor a derived class installs on its base's instance is stored under its half's slot
  // (`self.x__get = …`, jzify/classes.js recordAccessor): an own property `x` all the same.
  const ownStored = (prop, v) => { markOwn(kind(K.OBJECT), prop, v); if (accessorName(prop)) markOwn(kind(K.OBJECT), prop.slice(0, -ACCESSOR_GET.length), ANY) }
  // Names stored by a literal key on an array whose cell the summary does not
  // follow (a receiver of several kinds narrowed by a test, `Array.isArray(n)
  // && (n.loc = at)`): such arrays share one record layout of those names
  // (compile/array-records.js).
  const strayProps = new Set()
  const strayArray = (recv) => hasTag(recv, K.ARRAY) && (tagOf(recv) !== K.ARRAY || paramOf(recv) === UNKNOWN)
  // the Error classes a call of the program may make with a cause
  const causedErrors = new Set()
  // A call the summary cannot see through may store anything into the object, under
  // its slots' names or any other: every slot and every name beside them holds anything.
  const escapeObjectValue = (k, typedProps = escapeTypedProps) => { if (tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN) for (const sid of shapesOf(paramOf(k))) { poisonSchema(sid); raiseSideWild(sid, ANY) } if (hasTag(k, K.TYPED)) typedProps(k); escape(k) }
  const escapeObject = (k) => losingAs('passed to a call the summary cannot see through', escapeObjectValue, k)
  // The receiver of a method the summary cannot see through. A typed array's
  // named properties stay as the walk saw them, as an argument's do: no typed
  // array method stores one, a host holds its elements alone, and a closure it
  // holds under a name runs escaped, raising the cell by its own stores
  // through `this`. What the properties hold escapes.
  const escapeReceiver = (k) => losingAs('passed to a call the summary cannot see through', escapeObjectValue, k, (k) => escape(typedPropsOf(k)))
  const args = (a) => a == null ? [] : Array.isArray(a) && a[0] === ',' ? a.slice(1) : [a]
  /** A value the host holds (an export's result, an exported global, an import's argument): every closure it reaches may be called with anything. */
  const escapeToHost = (k, seen) => {
    const t = tagOf(k)
    if (paramOf(k) === UNKNOWN || t !== K.CLOSURE && t !== K.OBJECT && !celled(k)) { if ((tagsOf(k) & MAY_CALL) !== 0) hostUnseen = true; return }
    losingAs('handed to the host', escapeHostValue, k, seen ?? hostSeen)
  }
  /** What the host is handed when no statement is being walked: the result of the function `fn`, whose body is `node`,
   *  or an exported binding's value (`fn` null), `node` its initializer. */
  const handOver = (fn, node, k) => { giver = fn; site = node; escapeToHost(k); giver = null }
  const escapeHostValue = (k, seen) => {
    const t = tagOf(k), p = paramOf(k)
    if (t === K.CLOSURE) { retain(k); for (const id of membersOf(p)) { if (!hostClosures.has(id)) { hostClosures.add(id); move(CALL, callNo(id, FLAGS)) } escapeId(id) } }
    else if (celled(k)) {
      const c = cellRead(p)
      if (seen.has(-1 - c)) return
      seen.add(-1 - c)
      for (const v of tuples.get(c) ?? []) escapeToHost(v, seen)
      escapeToHost(elems[c], seen)
      for (const sid of shapesInCell(c)) escapeToHost(kind(K.OBJECT, sid), seen)
      if (t === K.MAP || setCells.has(c)) { for (const k of heldKeys.get(c) ?? []) escapeToHost(k, seen); enumerateKeys(c) }
      if (t === K.MAP) escapeToHost(mapKeys.get(c) ?? K.NONE, seen)
      if (t === K.ARRAY || primArray(k)) {
        for (const v of cellProps.get(c)?.values() ?? []) escapeToHost(v, seen)
        escapeToHost(cellNumeric.get(c) ?? K.NONE, seen)
        escapeToHost(cellWild.get(c) ?? K.NONE, seen)
        if (!hostArrays.has(c)) { hostArrays.add(c); move(CELL, c) }
        shorten(k, 'handed to the host')
        if (retainedArrays.has(c)) raiseElem(k, ANY, false, false, false, null, null, K.NONE)
      }
    }
    else if (t === K.OBJECT) for (const sid of shapesOf(p)) {
      if (seen.has(sid) || hostSchemas.has(sid)) continue
      // A promise reaches the host as a host Promise (interop.js promiseOf):
      // the host reads its value through the runtime's exports and holds no
      // method or field of it, so its layout stays closed; what it fulfills
      // or rejects with is the host's.
      if (layouts[sid] === PROMISE_LAYOUT) {
        seen.add(sid); meet(SITE, sid)
        if (promiseSites.has(sid)) { retain(promiseSites.get(sid)); escapeToHost(promiseSites.get(sid), seen) }
        const vi = schemas[sid].indexOf('val')
        if (vi >= 0) escapeToHost(slots(sid)[vi], seen)
        continue
      }
      if (onLose && !opaqueSchemas.has(sid)) onLose(layouts[sid], 'handed to the host', current ?? giver, site)
      seen.add(sid); hostSchemas.add(sid); move(LOST, sid); move(HOST, sid); move(KIN, layouts[sid]); meet(SITE, sid)
      forFolded(sid, s => escapeToHost(kind(K.OBJECT, s), seen))
      poisonLost(sid)
      if (iterFacts(sid)) escapeToHost(iterElem(sid), seen)
      if (promiseSites.has(sid)) { retain(promiseSites.get(sid)); escapeToHost(promiseSites.get(sid), seen) }
      // The host may write into what the object holds: an array the program
      // reads again after the call (one a retained object holds, retain below)
      // opens its elements; one only this result holds keeps its proofs.
      const row = slots(sid)
      for (let i = 0; i < row.length; i++) escapeToHost(row[i], seen)
      for (const k of sideProps.get(sid)?.values() ?? []) escapeToHost(k, seen)
      escapeToHost(sideWild.get(sid) ?? K.NONE, seen)
    }
  }
  // The host writes a field of an object it holds by the contract of the object's layout, which says what any object of
  // the layout may hold there (compile/index.js fieldContracts): so may one the program reads again. An array or a
  // dictionary it writes is one of its own; it writes no function.
  const hostWrites = (sid) => {
    for (const site of sitesByLayout.get(layouts[sid]) ?? []) if (site !== sid) slots(site).forEach((k, i) => {
      if (tagOf(k) !== K.CLOSURE && k !== K.NONE) raiseSlot(sid, i, celled(k) ? k & TAGS | UNKNOWN : k)
    })
  }
  // Returning a fresh local array cannot change its earlier reads. Only a
  // retained alias (or an import, which may mutate during the call) opens its
  // element proof. Walk aggregate edges too; arrays have no host element ABI.
  // The walks share one record of what each reached this round: a container
  // reached again is walked once, and what it gains after that raises
  // `changed`, so the next round, with a fresh record, walks it again; the round
  // that changes nothing walks the settled graph whole. (A fresh record per call
  // walked the graph once per store into a retained or host-held object: in the
  // self-hosted compiler, which frees nothing within a compile, a set per call.)
  const retainSeen = new Set(), hostSeen = new Set()
  const retain = (k, seen) => {
    const t = tagOf(k), p = paramOf(k)
    if (p === UNKNOWN || t !== K.CLOSURE && t !== K.OBJECT && !celled(k)) return
    seen ??= retainSeen
    if (t === K.CLOSURE) {
      for (const id of membersOf(p)) {
        const body = typeof id === 'string' ? funcByName.get(id).body : closureBodies[id]
        if (seen.has(body)) continue
        seen.add(body)
        meet(CALL, callNo(id, CAPTURES))
        for (const key of captures.get(id) ?? []) retain(kindAt(key) ?? K.NONE, seen)
      }
    } else if (celled(k)) {
      const c = cellRead(p)
      if (seen.has(-1 - c)) return
      seen.add(-1 - c)
      for (const v of tuples.get(c) ?? []) retain(v, seen)
      retain(elems[c], seen)
      for (const v of cellProps.get(c)?.values() ?? []) retain(v, seen)
      retain(cellNumeric.get(c) ?? K.NONE, seen)
      retain(cellWild.get(c) ?? K.NONE, seen)
      if (t === K.MAP || setCells.has(c)) for (const k of heldKeys.get(c) ?? []) retain(k, seen)
      if (t === K.MAP) retain(mapKeys.get(c) ?? K.NONE, seen)
      for (const sid of shapesInCell(c)) retain(kind(K.OBJECT, sid), seen)
      if (!retainedArrays.has(c)) { retainedArrays.add(c); move(CELL, c) }
      if (hostArrays.has(c)) raiseElem(k, ANY, false, false, false, null, null, K.NONE)
    } else if (t === K.OBJECT) for (const sid of shapesOf(p)) {
      if (seen.has(sid)) continue
      seen.add(sid); if (!retainedSchemas.has(sid)) { retainedSchemas.add(sid); move(HOST, sid) }
      for (const s of slots(sid)) retain(s, seen)
      // each value stored beside the slots on its own: joined, two arrays would share one cell
      for (const k of sideProps.get(sid)?.values() ?? []) retain(k, seen)
      retain(sideWild.get(sid) ?? K.NONE, seen)
    }
  }
  // A parameter's incoming kind, the join of its arguments alone: a read of
  // the parameter before any reassignment can run sees only this; `kinds`
  // holds the join with the reassignments too.
  const incoming = []
  // The same join of the program's own arguments alone, the host's seed aside
  // (`seed` below): what a call from inside passes an exported parameter.
  const internalIncoming = []
  const bindParam = (key, k, quiet = false, host = false) => {
    raise(incoming, key, k, quiet); raise(kinds, key, k, quiet)
    if (!host) internalIncoming[key] = merge(internalIncoming[key] ?? K.NONE, k, true)
  }
  // A passive parameter is only tested, compared by identity or asked its
  // typeof, including data fields used in those positions, read at once or
  // through a local that is itself passive (`x?.a?.b` holds `x.a` in one). No
  // reference escapes or invokes user code, so a join need not lose its shapes.
  // Other uses, reassignments, defaults and shadowing keep the parameter ordinary.
  const passiveMemo = new Map()   // scope → Set<param name>
  const passiveParamsOf = (scope, names, defaults) => {
    let set = passiveMemo.get(scope)
    if (set) return set
    passiveMemo.set(scope, set = new Set())
    return scanPassiveParams(scope, names, defaults, set)
  }
  // Allocate the recursive walk's closure only on a cache miss. The common
  // lookup has no captured locals or per-call environment.
  const scanPassiveParams = (scope, names, defaults, set) => {
    const body = typeof scope === 'string' ? funcByName.get(scope)?.body : closureBodies[scope]
    if (body == null || !names.length) return set
    // Publish only after the walk. Recursive calls see the empty placeholder.
    const candidates = new Set(), used = new Set(), locals = []   // `used`: the names some use is no passive one of
    for (const name of names) if (name != null && !defaults?.[name]) candidates.add(name)
    let left = candidates.size
    const use = (name) => { if (!used.has(name)) { used.add(name); if (candidates.has(name)) left-- } }
    const walk = (n, passive) => {
      if (!left) return
      if (typeof n === 'string') { if (!passive) use(n); return }
      if (!Array.isArray(n)) return
      const op = n[0]
      if (op == null || op === 'str' || op === 'bool' || op === 'nan' || op === 'bigint' || op === '//') return
      switch (op) {
        case '!': case 'typeof': case 'void': walk(n[1], true); return
        case '(': walk(n[1], passive); return
        case ',': for (let i = 1; i < n.length; i++) walk(n[i], passive || i < n.length - 1); return
        case '===': case '!==': walk(n[1], true); walk(n[2], true); return
        // (a comparison with null converts nothing; any other may run a `valueOf`)
        case '==': case '!=': { const nil = literalNullish(n[1]) === true || literalNullish(n[2]) === true; walk(n[1], nil); walk(n[2], nil); return }
        case '&&': case '||': case '??': walk(n[1], passive); walk(n[2], passive); return
        case '?': case '?:': walk(n[1], true); walk(n[2], passive); walk(n[3], passive); return
        case 'if': walk(n[1], true); walk(n[2], false); walk(n[3], false); return
        case 'while': walk(n[1], true); walk(n[2], false); return
        case 'for': walk(n[1], false); walk(n[2], true); walk(n[3], false); walk(n[4], false); return
        case '.': {
          const prop = n[2]
          const data = dataProperty(prop)
          walk(n[1], passive && data)
          if (typeof prop !== 'string') walk(prop, false)
          return
        }
        case '()': {
          const f = typeof n[1] === 'string' ? funcByName.get(n[1]) : null
          walk(n[1], false)
          // (a callee no function of the program names, a builtin or a value, takes each argument: its list is no sequence)
          if (!f) { for (let i = 0; i < argCount(n[2]); i++) walk(argAt(n[2], i), false); return }
          const params = paramNamesOf(f), allowed = passiveParamsOf(f.name, params, f.defaults)
          let fixed = true
          for (let i = 0; i < argCount(n[2]); i++) {
            const arg = argAt(n[2], i)
            if (isSpread(arg)) fixed = false
            walk(arg, fixed && allowed.has(params[i]))
          }
          return
        }
        case '=>': for (const p of paramNames(n[1])) use(p); walk(n[2], false); return
        case 'let': case 'const':
          for (let i = 1; i < n.length; i++) {
            const d = n[i]
            if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && !candidates.has(d[1])) { locals.push(d); walk(d[2], true) }
            else walk(d, false)
          }
          return
        case '{}':
          if (isLiteral(n)) { for (let i = 1; i < n.length; i++) { const p = n[i]; walk(Array.isArray(p) && p[0] === ':' ? p[2] : p, false) } return }
          for (let i = 1; i < n.length; i++) walk(n[i], false)
          return
        case '++': case '--': walk(n[1], false); return
      }
      for (let i = 1; i < n.length; i++) walk(n[i], false)
    }
    if (defaults) for (const key in defaults) walk(defaults[key], false)
    walk(body, false)
    // a local with another use hands it on to what its declaration reads
    for (let from = -1; from !== used.size;) { from = used.size; for (const d of locals) if (used.has(d[1])) walk(d[2], false) }
    for (const name of candidates) if (!used.has(name)) set.add(name)
    return set
  }
  // A call's argument kinds live on one stack, a frame per call: `base` is
  // the frame's first slot and `n` its count. A frame is pushed above the
  // caller's (an argument's own calls come and go while it is built) and
  // popped by the site that pushed it, so a round allocates no array per
  // call. A frame's kinds are plain numbers: nothing here retains them.
  const ks = []
  // A spread argument (`f(...xs)`, `a.push(...xs)`) is one slot holding the
  // source's element kind; the slots from it on have no position of their own.
  const kspread = []
  // A slot holding a value certainly undefined: the literal, or a parameter
  // nothing gives a value (`neverGiven`), forwarded as it is (a class factory
  // hands its own to the initializer). To `x !== undefined` in the callee such
  // an argument is no argument (`decided`).
  const kundef = []
  // The numbers a slot holds (num-range.js), where the site that pushed it
  // bounds them: an array method's element and index for its callback. Unset
  // is unbounded: a closure parameter a number reaches through it has no range.
  const knums = []
  const argBound = new Set()   // the parameters some call passes an argument for, or runs the default of
  const bindArg = (key) => { if (!argBound.has(key)) { argBound.add(key); move(NAME, key) } }
  // A parameter no call passes an argument for, that no default fills and no statement writes, is undefined itself.
  const neverGiven = (key) => paramKeys.has(key) && !argBound.has(key) && definitions[key] === undefined
  const certainlyUndefined = (a) => {
    if (isUndefinedLiteral(a)) return true
    if (typeof a !== 'string') return false
    const key = keyOf(a)
    return key !== null && neverGiven(key) && tagOf(kindAt(key) ?? K.NONE) === K.NULLISH
  }
  let sp = 0
  const pushK = (k, spread = false) => { ks[sp] = k; kspread[sp] = spread; kundef[sp] = false; knums[sp] = undefined; sp++ }
  /** The kinds of a call's arguments (`a`: the argument node, a `,` list or none): the frame's base. */
  const pushArgs = (a) => {
    const base = sp
    if (a == null) return base
    if (Array.isArray(a) && a[0] === ',') for (let i = 1; i < a.length; i++) { const k = expr(a[i]); pushK(k, isSpread(a[i])); kundef[sp - 1] = certainlyUndefined(a[i]) }
    else { const k = expr(a); pushK(k, isSpread(a)); kundef[sp - 1] = certainlyUndefined(a) }
    return base
  }
  /** The frame's first spread slot, or `n`. */
  const spreadAt = (base, n) => { for (let i = 0; i < n; i++) if (kspread[base + i]) return i; return n }
  // A spread occupies one analysis slot, not one runtime argument. Every
  // position from the first spread onward may take a tail value or be absent.
  const argumentAt = (base, n, index) => {
    const s = spreadAt(base, n)
    if (index < s) return ks[base + index]
    let k = NULLISH
    for (let i = s; i < n; i++) k = merge(k, ks[base + i])
    return k
  }
  /** Whether `split` over `sep`, of kind `k`, may put undefined among its strings: a group of the pattern that took no part. */
  const splitsAtGroups = (sep, k) => Array.isArray(sep) && sep[0] === '//' ? regexGroups(sep[1]) > 0 : patternGroups && hasTag(k, K.REGEX)
  // A value the walk answers as anything may be one it follows: that one leaves its sight there, or a later store
  // through the answer would reach what the walk still takes for untouched.
  /** `k`, or a value the walk does not name. */
  const orAny = (k) => merge(k, ANY)
  const takeShape = (sid) => {
    schemas[sid].forEach((p, i) => { if (!isPrivate(p)) escape(keyRead(sid, i)) })
    escape(anySideOf(sid))
    if (iterFacts(sid)) escape(iterElem(sid))
  }
  const takeHeld = (k) => {
    if (celled(k)) {
      const c = cellRead(paramOf(k))
      escape(anyPropOf(k))
      if (tagOf(k) === K.MAP) escape(keysOf(k))
      for (const sid of shapesInCell(c)) takeShape(sid)
      if (cellLostObject.has(c)) escapeLostFields()
    } else if (tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN) for (const sid of shapesOf(paramOf(k))) takeShape(sid)
    else if (hasTag(k, K.OBJECT)) escapeLostFields()
    if (hasTag(k, K.TYPED)) escape(typedPropsOf(k))
    if (tagOf(k) === K.CLOSURE && paramOf(k) !== UNKNOWN) for (const id of membersOf(paramOf(k))) {
      for (const held of ownOf(id)?.values() ?? []) escape(held)
      escape(closureWild.get(id) ?? K.NONE)
    }
  }
  /** Any value `k` holds, taken out by a way the walk does not follow: an element, an entry or its key, a field of any
   *  name. `k` itself keeps its identity. */
  const takenFrom = (k) => { losingAs('read by a way the summary does not follow', takeHeld, k); return ANY }
  /** What iterating a value of kind `src` gives, one element at a time (`node`: the expression that iterates; a Map's entries are pairs of its own). */
  const iterated = (node, src) => {
    const t = tagOf(src)
    if (t === K.NONE || !iterable(src)) return K.NONE
    if (t === K.ARRAY || t === K.SET) return elemOf(src)
    if (t === K.TYPED) return typedElemKind(src)
    if (t === K.STRING) return STRING
    if (t === K.MAP) return tuplePair(node, keysOf(src), elemOf(src))
    if (primArray(src)) return hasTag(src, K.STRING) ? merge(elemOf(src), STRING) : elemOf(src)
    // an iterator of the object's own, or whatever a value of several kinds holds
    return merge(takenFrom(src), member(method(method(src, '@@iterator', sp, 0, null), 'next', sp, 0, null), 'value'))
  }
  const escapeArgValues = (base, n) => { for (let i = 0; i < n; i++) escape(ks[base + i]) }
  const escapeArgs = (base, n) => losingAs('passed to a call the summary cannot see through', escapeArgValues, base, n)
  // A typed-guard clone (narrow/specialize.js) runs where a call's guarded
  // arguments are typed arrays of its constructor, and nowhere else (no static
  // call names it): it receives the call's arguments, each guarded one as that
  // typed array. A call whose guarded argument cannot be one never reaches it.
  const bindGuarded = (spec, base, n) => {
    const g = funcByName.get(spec.clone)
    if (!g) return
    const b = sp
    for (let i = 0; i < n; i++) {
      let k = ks[base + i]
      const guard = spec.guards.find(x => x.k === i)
      if (guard) {
        if (tagOf(k) !== K.ANY && !hasTag(k, K.TYPED)) { sp = b; return }
        k = kind(K.TYPED, guard.aux)
      }
      pushK(k, kspread[base + i])
    }
    bind(spec.clone, paramNamesOf(g), b, n, g.defaults)
    sp = b
  }
  /** `callee(k0, …frame)`: the frame's kinds behind a receiver, in a frame of their own. */
  const callWith = (callee, k0, base = 0, n = 0) => {
    const b = sp
    pushK(k0)
    for (let i = 0; i < n; i++) pushK(ks[base + i], kspread[base + i])
    const r = call(callee, b, n + 1)
    sp = b
    return r
  }
  const funcParamNames = new Map()   // function record → its parameter names, a rest parameter as null
  const paramNamesOf = (f) => { let names = funcParamNames.get(f); if (!names) { funcParamNames.set(f, names = withRest(f.sig.params.map(p => p.rest ? null : p.name))); if (f.rest) names.restName = f.rest } return names }
  // A rest parameter collects the surplus arguments of every call: an array
  // cell of the callee's own, a tuple of the argument kinds by position, absent
  // past a call's count. A spread argument or an unknown caller widens it.
  const restKeys = new Map()   // scope → the cell's key
  const restArrayOf = (scope) => {
    let key = restKeys.get(scope)
    if (!key) restKeys.set(scope, key = { rest: scope })
    const arr = cellOf(key, K.ARRAY, K.NONE)
    if (paramOf(arr) !== UNKNOWN && !tuples.has(cell(paramOf(arr)))) tuples.set(cell(paramOf(arr)), [])
    return arr
  }
  const restBind = (scope, restName, base, from, n) => {
    reach(scope); called(scope)
    const arr = restArrayOf(scope)
    const row = paramOf(arr) === UNKNOWN ? null : tuples.get(cell(paramOf(arr)))
    const count = n - from
    for (let i = from; i < n; i++) {
      const k = ks[base + i], j = i - from
      raiseElem(arr, k, true)
      if (kspread[base + i]) { invalidateTuple(arr); continue }
      if (row) { const c = cell(paramOf(arr)); raiseRow(c, row, j, k); if (j >= (row.min ?? Infinity)) raiseRow(c, row, j, ABSENT) }
    }
    if (row) {
      for (let j = Math.max(0, count); j < row.length; j++) raiseRow(cell(paramOf(arr)), row, j, ABSENT)
      if (!(row.min <= count)) { row.min = count; move(CELL, cell(paramOf(arr))) }
    }
    const key = keyIn(scope, restName)
    if (key != null) bindParam(key, arr)
  }
  const restUnknown = (scope, restName) => {
    reach(scope)
    const arr = restArrayOf(scope)
    invalidateTuple(arr); raiseElem(arr, ANY)
    const key = keyIn(scope, restName)
    if (key != null) raise(kinds, key, arr)
  }
  /** Bind a callee's parameters (`scope`: its name or closure id) to the argument kinds: a
   *  missing argument is nullish, or nothing when the parameter has a default (bound by the walk).
   *  From a spread argument on, a parameter takes any of the spread's elements, a
   *  later argument or nothing (a default replaces the nothing). The arguments
   *  a rest parameter collects escape; a surplus argument past the declared
   *  parameters is one the callee never observes. */
  // The parameters whose default some call lets run: an argument missing,
  // one that may be undefined, or a caller the summary cannot see. The
  // walk joins a default's kind into its parameter there alone, so a
  // `toArray(array = [], offset = 0)` every caller hands a typed array keeps
  // the typed array's kind; the emitter drops the default's check as well.
  const defaultRuns = new Set()
  const runDefault = (key) => { if (key != null && !defaultRuns.has(key)) { defaultRuns.add(key); move(NAME, key) } }
  const mayBeMissing = (k) => tagOf(k) === K.ANY || hasTag(k, K.NULLISH) || hasTag(k, K.ABSENT)
  const runDefaults = (scope, defaults) => { if (defaults) for (const p in defaults) runDefault(keyIn(scope, p)) }
  // A dispatcher forwards what its callers pass (class-dispatch.js: one function a member, called
  // where an access meets a receiver the summary cannot name): the access that calls it has bound
  // its arguments, and those it lacks, at each function it may reach (callCandidates). The
  // dispatcher's own calls reach them and bind nothing, or an arm of a class no such receiver is of
  // (`v.set(x, y, z)` beside a `set` of sixteen parameters) would hand its function thirteen missing.
  const inDispatcher = () => typeof current === 'string' && funcByName.get(current)?.sig.dispatcher === true
  // One the language calls through (a conversion, `toJSON`: sig.language) has no such site: the class function it names
  // is handed any instance the program makes of a class that holds it, and anything beside.
  const instancesOf = (fn) => {
    const ids = new Set()
    for (const e of classes?.values() ?? NO_MEMBERS) for (const held of e.methods.values()) if (held === fn) for (const layout of sidsOfBrand.get(e.brand) ?? NO_MEMBERS) for (const sid of sitesByLayout.get(layout) ?? [layout]) ids.add(canonSid(sid))
    const sids = [...ids].sort((x, y) => x - y)
    return !sids.length || sids.length > SET_MAX ? ANY : kind(K.OBJECT, sids.length === 1 ? sids[0] : closureSet(sids))
  }
  const bind = (scope, names, base, n, defaults, ctx = null, args = null) => {
    reach(scope); called(scope)
    if (!inDispatcher()) { bindArgs(scope, names, base, n, defaults, ctx, args); return }
    if (funcByName.get(current).sig.language !== true) return
    const b = sp
    pushK(instancesOf(scope))
    for (let i = 1; i < n; i++) pushK(ANY)
    bindArgs(scope, names, b, n, defaults)
    sp = b
  }
  const bindArgs = (scope, names, base, n, defaults, ctx = null, args = null) => {
    if (typeof scope === 'string') noteArgs(scope, names, args, n, base)
    // Unknown callers make the parameters ANY. Arguments from known callers
    // still flow through those parameters, including callbacks and their effects.
    if (hasEscaped(scope)) { escapeArgs(base, n); runDefaults(scope, defaults); return }
    const s = spreadAt(base, n)
    let tail = NULLISH
    for (let i = s; i < n; i++) tail = merge(tail, ks[base + i])
    const passive = passiveParamsOf(scope, names, defaults)
    // a closure's parameters take the numbers their slots state (`paramNums`)
    const closure = typeof scope === 'number' && ctx === null
    for (let i = 0; i < names.length; i++) {
      if (names[i] == null) continue
      const quiet = passive.has(names[i]), base_ = keyIn(scope, names[i]), key = ctx === null ? base_ : ctxKey(ctx, base_)
      const dflt = defaults?.[names[i]]
      // an argument of no kind yet is none
      if ((i < s && !kundef[base + i] && tagOf(ks[base + i]) !== K.NONE) || s < n) { bindArg(key); bindArg(base_) }
      if (i < s) { bindParam(key, ks[base + i], quiet); if (closure && hasTag(ks[base + i], K.NUMBER)) raiseParamNums(key, knums[base + i]); if (!dflt || !mayBeMissing(ks[base + i])) continue }
      else if (s < n) { bindParam(key, dflt ? core(tail) : tail, quiet); if (closure) raiseParamNums(key); if (!dflt) continue }
      else if (!dflt) { bindParam(key, NULLISH, quiet); continue }
      runDefault(key); runDefault(base_); bindArg(key); bindArg(base_)
      if (closure) raiseParamNums(key)
    }
    if (names.rest != null) {
      if (names.restName != null) restBind(scope, names.restName, base, names.rest, n)
      else for (let i = names.rest; i < n; i++) escape(ks[base + i])
    }
  }
  // An iterable read by index: an array or a typed array is itself;
  // a Set, a Map or a string materializes its members, the [key, value] pairs
  // (as `entries()` builds them) or the code points. Null for another kind.
  const iterArray = (node, src) => {
    const t = tagOf(src)
    if (t === K.ARRAY || t === K.TYPED && (typedAux(src) === UNKNOWN || !(typedAux(src) & DATA_VIEW_FLAG))) return src
    if (t !== K.SET && t !== K.MAP && t !== K.STRING) return null
    const out = arrayOf(node, K.NONE)
    if (t === K.SET) raiseElem(out, elemOf(src))
    else if (t === K.STRING) raiseElem(out, STRING)
    else { const pair = tuplePair(node, keysOf(src), elemOf(src)); raiseElem(out, pair) }
    return out
  }
  // The array-pattern protocol (src/iterator-pattern.js) over an indexed
  // source reads it by position: `__it_open` binds a cursor, each `__it_step`
  // or `__it_skip` takes the next element, `__it_rest` the remainder. The
  // protocol's functions still run over the source's kind, without its
  // identity: they read the source and never store into it. A source of
  // another kind runs the protocol alone.
  const cursors = new Map()   // cursor binding key → [source, next position, cursor record]
  const cursorAt = new Map()  // a step's call node → its position
  const cursorOpen = (name, init) => {
    if (!Array.isArray(init) || init[0] !== '()' || init.length !== 3 || init[1] !== IT_OPEN) return null
    const key = keyOf(name)
    if (key === null) return null
    const src = expr(init[2]), source = tagOf(src) === K.NONE ? K.NONE : iterArray(init, src)
    if (source === null) { cursors.delete(key); return null }
    const b = sp; pushK(src | UNKNOWN); const record = call(init[1], b, 1); sp = b
    cursors.set(key, [source, 0, record])
    return record
  }
  const cursorStep = (callee, node) => {
    const arg = node[2], name = typeof arg === 'string' ? arg : Array.isArray(arg) && arg[0] === ',' && typeof arg[1] === 'string' ? arg[1] : null
    const c = name === null ? undefined : cursors.get(keyOf(name))
    if (c === undefined) return null
    const b = sp; pushK(c[2]); if (name !== arg) pushK(BOOL); call(callee, b, sp - b); sp = b
    if (callee.endsWith('close')) return NULLISH
    let i = cursorAt.get(node)
    if (i === undefined) { cursorAt.set(node, i = c[1]); c[1]++ }
    if (callee.endsWith('skip')) return NULLISH
    if (c[0] === K.NONE) return K.NONE
    if (callee.endsWith('step')) return elemAt(c[0], i)
    const row = rowOf(c[0]); let k = K.NONE
    if (row) for (let j = i; j < row.length; j++) k = merge(k, row[j]); else k = iterElemOf(c[0])
    return arrayOf(node, k)
  }
  // `E[Symbol.iterator]()` is `__it_from(E)` (jzify): the iterator over E.
  // Over an indexed value, or a collection's snapshot view, the runtime mints
  // a decorated record (std/iter-helpers `__it_mk`) whose `next` reads the
  // source by position. The summary names each mint's record by its call
  // node, a site of the record's layout, and keeps the source beside it:
  // `it.next().value` is that source's element, where the record's own slots
  // would join every mint in the program. A provider's `@@iterator` answers
  // for its instances; a machine is its own iterator; any other value throws.
  // A generator object is the same record, minted by `__it_mk(next, return,
  // throw)` (jzify/generators.js) with the machine's own closures: a site per
  // mint keeps each generator's results its own.
  const ITER_LAYOUT = sidByKey.get(schemaKey(ITER_RECORD_KEYS, null))
  const RESULT_LAYOUT = sidByKey.get(schemaKey(['value', 'done'], null))
  const iterSites = new Map()   // record site → { src, elem, next, ret, thr }: the source read by position, elements of no source, a machine's closures
  // The runtime's own record literal (`__it_mk`, walked over kinds without
  // identity) is an iterator of unknown elements: its results keep the
  // `{ value, done }` layout instead of joining an unknown value.
  const ITER_ANY = Object.freeze({ src: K.NONE, elem: ANY, next: K.NONE, ret: K.NONE, thr: K.NONE })
  const iterFacts = (sid) => { const at = canonSid(sid); meet(SITE, at); return iterSites.get(at) ?? (layouts[sid] === ITER_LAYOUT ? ITER_ANY : undefined) }
  const iterSite = (node, src, elem = K.NONE, next = K.NONE, ret = K.NONE, thr = K.NONE) => {
    const sid = ITER_LAYOUT === undefined || node === null ? -1 : objectSite(node, ITER_LAYOUT)
    if (sid < 0) { escape(src); escape(elem); escape(next); escape(ret); escape(thr); return ANY }
    let f = iterSites.get(canonSid(sid))
    if (!f) { iterSites.set(canonSid(sid), f = { src: K.NONE, elem: K.NONE, next: K.NONE, ret: K.NONE, thr: K.NONE }); move(SITE, canonSid(sid)) }
    const ns = merge(f.src, src), ne = merge(f.elem, elem), nn = merge(f.next, next), nr = merge(f.ret, ret), nt = merge(f.thr, thr)
    if (ns !== f.src || ne !== f.elem || nn !== f.next || nr !== f.ret || nt !== f.thr) {
      const more = ns !== canon(f.src) || ne !== canon(f.elem) || nn !== canon(f.next) || nr !== canon(f.ret) || nt !== canon(f.thr)
      f.src = ns; f.elem = ne; f.next = nn; f.ret = nr; f.thr = nt
      if (more) move(SITE, canonSid(sid))
    }
    meet(LOST, sid)
    if (opaqueSchemas.has(sid)) loseIter(sid)
    return kind(K.OBJECT, sid)
  }
  /** What an iterator the summary no longer follows gives whoever holds it: its elements and its machine's closures (asked
   *  at every walk of its mint: a machine's elements come rounds after it). */
  const loseIter = (sid) => { const f = iterFacts(sid); escape(iterElem(sid)); escape(f.next); escape(f.ret); escape(f.thr) }
  const knownClosure = (k) => tagOf(k) === K.CLOSURE && paramOf(k) !== UNKNOWN
  const iterElem = (sid) => {
    const f = iterFacts(sid)
    if (f === undefined) return ANY
    let e = merge(f.elem, tagOf(f.src) === K.NONE ? K.NONE : iterElemOf(f.src))
    // (the runtime takes them: it runs the machine's `next`, and its `return` where it stops short)
    if (knownClosure(f.next)) e = merge(e, core(member(callClosure(paramOf(f.next), sp, 0), 'value')))
    else if (tagOf(f.next) !== K.NONE) e = orAny(e)
    if (knownClosure(f.ret)) callClosure(paramOf(f.ret), sp, 0)
    return e
  }
  /** `it.next()`: the `{ value, done }` record of the call node, its value the element or undefined. */
  const iterResult = (node, sid) => {
    const t = RESULT_LAYOUT === undefined || node === null ? -1 : objectSite(node, RESULT_LAYOUT)
    if (t < 0) return orAny(iterElem(sid))
    raiseSlot(t, schemas[t].indexOf('value'), merge(iterElem(sid), NULLISH))
    raiseSlot(t, schemas[t].indexOf('done'), BOOL)
    return kind(K.OBJECT, t)
  }
  const iterMethod = (node, sid, name, base, n) => {
    const f = iterFacts(sid), own = name === 'next' ? f.next : name === 'return' ? f.ret : name === 'throw' ? f.thr : K.NONE
    // what the callback answers of an element and its place
    const called = () => { const b = sp; pushK(iterElem(sid)); pushK(NUMBER); return runCallback(n ? ks[base] : K.NONE, b) }
    let r
    if (name === 'next' || name === 'return' || name === 'throw') r = knownClosure(own) ? callClosure(paramOf(own), base, n, node, kind(K.OBJECT, sid)) : tagOf(own) === K.NONE ? iterResult(node, sid) : (escapeArgs(base, n), ANY)
    else if (name === '@@iterator') r = kind(K.OBJECT, sid)
    else if (name === 'map') r = iterSite(node, K.NONE, called())
    else if (name === 'filter' || name === 'take' || name === 'drop') { if (name === 'filter') called(); r = iterSite(node, K.NONE, iterElem(sid)) }
    else if (name === 'toArray') { r = node ? arrayOf(node, K.NONE) : kind(K.ARRAY); if (node) raiseElem(r, iterElem(sid)); else escape(iterElem(sid)) }
    else if (name === 'forEach' || name === 'some' || name === 'every' || name === 'find') { called(); r = name === 'forEach' ? NULLISH : name === 'find' ? merge(iterElem(sid), NULLISH) : BOOL }
    else if (name === 'reduce') r = reduceOver(iterElem(sid), null, base, n)
    else if (name === 'flatMap') r = iterSite(node, K.NONE, iterated(n && Array.isArray(node) ? node[2] : null, called()))
    else { escapeArgs(base, n); r = orAny(iterElem(sid)) }
    return node ? siteResult(node, r) : r
  }
  /** An object's iterator: its `@@iterator` member's result where the member is present, itself where absent. */
  const unwrapped = (one, base) => {
    const m = member(one, '@@iterator')
    if (m === K.NONE) return K.NONE   // no kind yet: a round before the member's binder ran
    if (tagOf(core(m)) === K.NONE) return one
    const it = method(one, '@@iterator', base, 0, null)
    return isNullable(m) ? merge(it, one) : it
  }
  /** The `next` member of an iterator candidate: NONE where absent, nullable where uncertain. */
  const nextOf = (w) => tagOf(w) === K.NONE ? K.NONE : member(w, 'next')
  const iterMk = (node, base, n) => {
    const r = iterSite(node, K.NONE, K.NONE, n > 0 ? ks[base] : K.NONE, n > 1 ? ks[base + 1] : K.NONE, n > 2 ? ks[base + 2] : K.NONE)
    return node ? siteResult(node, r) : r
  }
  // An array, a Map, a Set or a typed array the program gave an iterator of its own iterates by it.
  const iteratesOwn = (src) => builtinReceiverTag(tagOf(src)) && mayOwnMember(src, '@@iterator')
  const iterFrom = (node, base, n) => {
    const src = n ? ks[base] : K.NONE, t = tagOf(src)
    let r = K.NONE
    if (t === K.NONE || tagOf(core(src)) === K.NONE) r = K.NONE
    else if (iteratesOwn(src)) r = orAny(takenFrom(src))
    else if (t === K.ARRAY || t === K.TYPED || t === K.STRING) r = iterSite(node, src)
    else if (t === K.SET || t === K.MAP) r = iterSite(node, node ? iterArray(node, src) : kind(K.ARRAY))
    else if (t === K.OBJECT) { const w = unwrapped(src, base); r = tagOf(core(nextOf(w))) === K.NONE ? K.NONE : w }
    else if (t === K.ANY) r = merge(takenFrom(src), method(src, '@@iterator', base, 0, null))
    return node ? siteResult(node, r) : r
  }
  // `[...E]` (`__it_drain`) and `Array.from(E)` (`__it_arr`) in a program that
  // mints iterators: a provider's iterator, or a machine, drains into a fresh
  // array of its elements. `__it_drain` passes any other value through to the
  // spread; `__it_arr` copies an indexed value or a collection's snapshot
  // view, and an array-like by its length.
  const drainedOf = (node, w, base) => {
    const out = arrayOf(node, K.NONE)
    raiseElem(out, iterFacts(sidOf(w)) ? iterElem(sidOf(w)) : member(method(w, 'next', base, 0, null), 'value'))
    return out
  }
  const iterDrain = (node, base, n, copy) => {
    const src = n ? ks[base] : K.NONE, t = tagOf(src)
    let r = K.NONE
    if (t === K.NONE || node === null) r = t === K.NONE ? K.NONE : takenFrom(src)
    else if (t === K.OBJECT && paramOf(src) !== UNKNOWN) {
      for (const sid of shapesOf(paramOf(src))) {
        const w = unwrapped(kind(K.OBJECT, sid), base), nx = nextOf(w)
        if (w === K.NONE || nx === K.NONE) continue   // nothing yet
        const through = copy ? arrayOf(node, indexedOf(kind(K.OBJECT, sid))) : w   // no iterator: an array-like's copy, or the value itself
        r = merge(r, tagOf(core(nx)) === K.NONE ? through : isNullable(nx) ? merge(drainedOf(node, w, base), through) : drainedOf(node, w, base))
      }
    }
    else if (iteratesOwn(src)) r = orAny(takenFrom(src))
    else if (t === K.OBJECT || t === K.ANY || t === K.HASH) r = merge(iterated(node, src), member(method(src, 'next', base, 0, null), 'value'))
    else r = copy ? arrayFrom(node, base, 1) : src
    return siteResult(node, r)
  }
  // Runtime protocol bodies need the receiver layouts to resolve their own
  // method calls. Erasing the layout also admitted unrelated cursor records
  // and their unknown next slots. Fold construction identities into the
  // shared layout, keeping the method and field facts conservatively joined.
  const protocolKind = k => {
    if (tagOf(k) !== K.OBJECT || paramOf(k) === UNKNOWN) return k | UNKNOWN
    let r = K.NONE
    for (const sid of shapesOf(paramOf(k))) {
      const layout = layouts[sid]
      foldLayout(layout)
      r = merge(r, (k & ~UNKNOWN) | layout)
    }
    return r
  }
  // An async function returns the promise its machine's frame holds
  // (`__p_async`), which each `__async_ret` of the machine resolves
  // (jzify/generators.js `self`), adopting a promise or a thenable; one whose
  // parameters throw returns `__p_reject(e)`, which never fulfills; one that
  // never awaits returns `__p_done(v)` (jzify/async.js settledAsync), the
  // promise resolved with v.
  // Every promise is the runtime's one literal, whose `val` slot joins every
  // settlement in the program: the summary names each such promise by its
  // call node, a site of that layout (std/async PROMISE_KEYS) with the
  // runtime literal's slots, and keeps beside it the value it fulfills with.
  // An await resumes its machine with its operand's settled value,
  // `__awaited(a, v)` (jzify/generators.js): the operand itself when it is no
  // thenable, a named promise's value, anything for a promise the program
  // made another way or a thenable. The runtime stores into a promise only
  // through its own references, never through one the summary names here.
  const PROMISE_LAYOUT = sidByKey.get(schemaKey(PROMISE_KEYS, null))
  const promiseSites = new Map()   // promise site → the value it fulfills with
  const fulfilled = (sid) => { meet(SITE, sid); return promiseSites.get(sid) }
  const slotOf = (sid, prop) => { const i = schemas[sid].indexOf(prop); return i < 0 ? K.NONE : slots(sid)[i] }
  /** Whether a store through a receiver the walk cannot name may have put the name on any lost object. */
  const wildName = (prop) => wildProps.has(prop) || wildStore.all || (meet(UNDER, nameNo(prop)), meet(WORLD, WILD), false)
  // An object whose `then` the runtime may call, or that it takes for one of its promises.
  const thenable = (sid) => layouts[sid] === PROMISE_LAYOUT || schemas[sid].includes('then') || schemas[sid].includes('__p') ||
    schemas[sid].includes(getterOf('then')) || classMember(kind(K.OBJECT, sid), 'then') !== null || memberMayBeOwn('then') ||
    tagOf(sideOf(sid, 'then')) !== K.NONE || lostSchema(sid) && wildName('then')
  /** The value an await of a value of kind `k` resumes with (std/async `__await`, which takes a function for a value). */
  const awaited = (k) => {
    const t = tagOf(k)
    if (t === K.NONE || t === K.NULLISH || t === K.ABSENT || t === K.NUMBER || t === K.STRING || t === K.BOOL || t === K.BIGINT || t === K.CLOSURE || t === K.DATE || t === K.BUFFER) return k
    if ((t === K.ARRAY || t === K.TYPED || t === K.MAP || t === K.SET || t === K.REGEX) && !builtinReceiverMayHaveOwn(t, 'then') && !builtinReceiverMayHaveOwn(t, '__p')) return k
    if (t !== K.OBJECT || paramOf(k) === UNKNOWN) return ANY
    let r = k & NULL_BITS ? (k & NULL_BITS) | UNKNOWN : K.NONE
    for (const sid of shapesOf(paramOf(k))) {
      const f = fulfilled(canonSid(sid))
      if (f !== undefined) r = merge(r, f)
      else if (thenable(sid)) return ANY
      else r = merge(r, kind(K.OBJECT, sid))
    }
    return r
  }
  /** The promise named at `node`, fulfilled with `v`; `own` is the runtime's own (its literal's slots). */
  const promiseAt = (node, v, own) => {
    if (PROMISE_LAYOUT === undefined || foldedLayouts.has(PROMISE_LAYOUT) || tagOf(own) !== K.OBJECT || paramOf(own) === UNKNOWN) return own
    const sid = objectSite(node, PROMISE_LAYOUT)
    if (sid < 0 || shapesOf(paramOf(own)).includes(sid)) return own
    for (const s of shapesOf(paramOf(own))) slots(s).forEach((k, i) => raiseSlot(sid, i, k))
    const f = promiseSites.get(sid), nf = f === undefined ? v : merge(f, v)
    if (f === undefined) move(SITE, PROMISE_LAYOUT)
    if (nf !== f) { promiseSites.set(sid, nf); if (f === undefined || nf !== canon(f)) move(SITE, sid) }
    return kind(K.OBJECT, sid)
  }
  // A value the async runtime holds without its identity: what an async
  // function returns, what one awaits. The runtime's own bindings carry the
  // values of every promise of the program, which no layout survives being
  // joined with; the summary reads an awaited value off the promise it names
  // instead (`awaited`, promiseSites). A thenable keeps its identity, the
  // runtime calling its `then`, and so does a closure; a promise regains its
  // own where the runtime proves it one (`__p_cast`). An array or a dictionary
  // loses its own, and the `then` it may hold runs where no call names it.
  const opaque = (k) => {
    if (paramOf(k) === UNKNOWN || tagOf(k) === K.CLOSURE) return k
    if (tagOf(k) === K.OBJECT && shapesOf(paramOf(k)).some(sid => layouts[sid] !== PROMISE_LAYOUT && thenable(sid))) return k
    if (tagOf(k) === K.ARRAY) escape(propOf(k, 'then'))
    else if (hasTag(k, K.HASH)) escape(hashPropOf(k, 'then'))
    return k | UNKNOWN
  }
  /** Any promise of the program: the runtime's literal and every promise it names. */
  const promiseKind = () => {
    if (PROMISE_LAYOUT === undefined) return ANY
    let r = kind(K.OBJECT, PROMISE_LAYOUT)
    meet(SITE, PROMISE_LAYOUT)
    for (const sid of promiseSites.keys()) r = merge(r, kind(K.OBJECT, sid))
    return r
  }
  /** What the promises a kind may be fulfill with leaves to code the summary does not type (a `then` handler, an async generator's consumer). */
  const escapeFulfilled = (k) => {
    if (tagOf(k) !== K.OBJECT || paramOf(k) === UNKNOWN) return
    for (const sid of shapesOf(paramOf(k))) { const f = fulfilled(sid); if (f !== undefined) losingAs('handed to a promise\'s handler', escape, f) }
  }
  /** The async runtime's function `f` over a call's arguments, the program's value among them, the `at`th, without its identity (opaque). */
  const bindOpaque = (callee, f, at, base, n) => {
    const b = sp
    for (let i = 0; i < n; i++) pushK(i === at ? opaque(ks[base + i]) : ks[base + i], kspread[base + i])
    bind(callee, paramNamesOf(f), b, n, f.defaults)
    sp = b
  }
  const call = (callee, base, n, node = null) => {
    if (typeof callee === 'string') {
      if (callee.startsWith('new.')) {
        const made = typedMade(callee, n)
        // (the class the view is of: the fourth argument, a class's constructor's own; none yet, no view yet)
        if (made !== null && n > 3 && typedAux(made) !== UNKNOWN) {
          const id = numRangeOf(argAt(node?.[2], 3))
          return id === NR_NONE ? K.NONE : kind(K.TYPED, ofClass(typedAux(made), id && id.lo === id.hi ? id.lo : null))
        }
        if (made !== null) { if (n === 1) readLike(ks[base]); return made }
        if (callee === 'new.RegExp') return kind(K.REGEX)
        if (callee === 'new.ArrayBuffer' || callee === 'new.SharedArrayBuffer') { if (n > 1) readBy(ks[base + 1], 'maxByteLength'); return kind(K.BUFFER) }
      }
      // A fresh typed array of the constructor's kind, holding converted copies
      // of its source; a map callback runs over the source.
      const tm = TYPED_STATIC.exec(callee)
      if (tm) {
        if (n > 0) readLike(ks[base])
        if (n > 1) escapeArgs(base, n)
        const aux = encodeTypedElemAux(tm[1], false)
        return kind(K.TYPED, aux == null ? UNKNOWN : aux)
      }
      // The builtin's trait first (kind-traits.js: `Number.isNaN` is a boolean), then the family; a function of the
      // program's under a builtin's name is the program's.
      // (an answer that holds something may hold what the builtin was handed: those are told by name, `expr`, or below)
      const own = funcByName.has(callee), traitVal = own ? null : builtinCalleeVal(callee)
      if (traitVal === VAL.NUMBER || traitVal === VAL.STRING || traitVal === VAL.BOOL || traitVal === VAL.BIGINT || traitVal === VAL.DATE || traitVal === VAL.BUFFER) return kindOfValue(traitVal)
      if (!own && callee === 'String' || callee.startsWith('String.')) return STRING
      if (!own && callee === 'Number' || callee.startsWith('Math.') || callee.startsWith('Number.')) return NUMBER
      // jzify's `for…of` lowering iterates `__iter_arr(v)` by index (module/collection.js):
      // an array or typed array iterates as itself, a string, Set or Map as
      // an array it materializes, an iterable of unknown kind as the runtime resolves it;
      // `__keys_ro` is `for…in`'s key list.
      if (callee === '__iter_arr') {
        const src = n ? ks[base] : K.NONE, t = tagOf(src)
        // A source of no kind yet, or one iteration throws on (nullish, a
        // number, a boolean, a closure, a dictionary), yields nothing: the
        // kinds are monotone, so answering ANY here would stand forever.
        if (t === K.NONE || !iterable(src) || t === K.OBJECT) return K.NONE
        // The iteration throws on a missing source, so what it iterates is present.
        const arr = primArray(src) && !hasTag(src, K.STRING) ? arrayPart(src) : node ? iterArray(node, src) : null
        if (arr !== null) return core(arr)
        const held = takenFrom(src)
        return t === K.MAP || t === K.SET || t === K.STRING ? kind(K.ARRAY) : held
      }
      // A for…of over a Set or a Map walks its table (compile/plan/index-array-patterns.js
      // cursorLoop, module/collection.js): the opening yields the collection, a step
      // answers whether an entry is taken, and the reads are its key and value.
      if (callee === '__coll_start') return n ? ks[base] : K.NONE
      if (callee === '__coll_next') return BOOL
      if (callee === '__coll_key' || callee === '__coll_val') {
        const src = n ? ks[base] : K.NONE, t = tagOf(src)
        if (t === K.NONE) return K.NONE
        if (t === K.MAP) return callee === '__coll_key' ? keysOf(src) : elemOf(src)
        return t === K.SET ? elemOf(src) : ANY
      }
      if (node && CURSOR_CALLS.has(callee)) { const r = cursorStep(callee, node); if (r !== null) return r }
      // The iterator helpers' results are the summary's own (above); their
      // bodies still run over the arguments' kinds without their identities,
      // as the pattern protocol's do: the reads they make are the program's.
      if (ITERATORS.has(callee)) {
        const r = callee === IT_FROM ? iterFrom(node, base, n) : callee === IT_MK ? iterMk(node, base, n) : iterDrain(node, base, n, callee === IT_ARR)
        const f = funcByName.get(callee)
        if (f && hasEscaped(callee)) escapeArgs(base, n)
        else if (f) { const b = sp; for (let i = 0; i < n; i++) pushK(protocolKind(ks[base + i]), kspread[base + i]); bind(callee, paramNamesOf(f), b, n, f.defaults); sp = b }
        return r
      }
      // The async runtime's answers at its call nodes (promiseAt, awaited):
      // `__awaited` runs over kinds without identity.
      if (node && PROMISES.has(callee) && funcByName.has(callee)) {
        const f = funcByName.get(callee)
        let r
        if (callee === AWAIT) {
          // an await's operand: its settled value resumes the machine, typed off the operand (`__awaited`)
          bindOpaque(callee, f, 0, base, n)
          r = resultAt(callee, base, n, node)
        } else if (COMBINATORS.has(callee)) {
          // Promise.all fulfills with an array of its inputs' settled values, race and any with one of them
          bind(callee, paramNamesOf(f), base, n, f.defaults)
          const own = resultAt(callee, base, n, node), settled = awaited(n ? iterated(node, ks[base]) : K.NONE)
          let v = settled
          if (callee === P_ALL) { v = arrayOf(node, K.NONE); raiseElem(v, settled) }
          r = hasEscaped(callee) ? own : promiseAt(node, v, own)
        } else if (callee === ASYNC_RET) {
          // what an async function's machine resolves its promise with: the
          // value every promise site the first argument names fulfills with
          bindOpaque(callee, f, 1, base, n)
          const p = n ? ks[base] : K.NONE, v = awaited(n > 1 ? ks[base + 1] : NULLISH)
          if (tagOf(p) === K.OBJECT && paramOf(p) !== UNKNOWN) for (const sid of shapesOf(paramOf(p))) {
            const fl = fulfilled(sid)
            if (fl === undefined) continue
            const nf = merge(fl, v)
            if (nf !== fl) { promiseSites.set(sid, nf); if (nf !== canon(fl)) move(SITE, sid) }
          }
          r = resultAt(callee, base, n, node)
        } else if (callee === AWAITED) {
          r = awaited(n ? ks[base] : NULLISH)
          if (hasEscaped(callee)) escapeArgs(base, n)
          else { const b = sp; for (let i = 0; i < n; i++) pushK(ks[base + i] | UNKNOWN, kspread[base + i]); bind(callee, paramNamesOf(f), b, n, f.defaults); sp = b }
        } else {
          if (callee === P_DONE) bindOpaque(callee, f, 0, base, n)
          else bind(callee, paramNamesOf(f), base, n, f.defaults)
          const own = resultAt(callee, base, n, node)
          // an async function that never awaits returns `__p_done(v)`: the promise resolved with v, a thenable adopted
          // (an async function's own promise fulfills with what its `__async_ret`s resolve it with)
          const v = callee === P_DONE ? awaited(n ? ks[base] : NULLISH) : K.NONE
          r = hasEscaped(callee) ? own : promiseAt(node, v, own)
        }
        return siteResult(node, r)
      }
      // for…in's key list: property keys, strings, in an array of the call's own
      if (callee === '__keys_ro' || callee === '__keys_dyn') { if (!node) return kind(K.ARRAY); const out = arrayOf(node, K.NONE); raiseElem(out, STRING); return out }
      if (callee === '__hide_member' || callee === '__error_text') return NUMBER // metadata only; the preceding assignment owns the value write
      if (callee === '__destructure_nullish') return K.NONE // a throw: the test of a destructured source (prepare/handlers.js)
      if (callee === '__tdz') return K.NONE // a frame field before its binding's step (src/ast.js TDZ_VALUE)
      // the async runtime's proof that a value is one of its promises, and the promise it then is (std/async.js)
      if (callee === '__re_make') { for (let i = 0; i < n; i++) escape(ks[base + i]); return kind(K.REGEX) }   // (src/std/regexp.js; its groups' names go to a match)
      if (callee === '__re_unit') return NUMBER
      if (callee === '__p_is' || callee === '__p_plain') return BOOL
      if (callee === '__p_cast') return promiseKind()
      // a receiver past the test a member read makes of it (plan/scope.js devirtClassCalls): its kind without the missing values
      if (callee === '__present') return n ? core(ks[base]) : K.NONE
      // a value the runtime awaits for a consumer the summary does not type (an async generator's)
      if (callee === '__escaping') { const k = n ? ks[base] : K.NONE; escape(awaited(k)); return k }
      if (callee === '__object_toString') return STRING // the class of a value, `[object X]` (module/object.js)
      const f = funcByName.get(callee)
      if (f) {
        // a callee whose callers are all in sight runs in a context: a factory in its call's, an initializer in its receiver's
        const seen = !f.rest && !hasEscaped(callee), made = seen ? factoryContextFor(callee, node) : null
        bind(callee, paramNamesOf(f), base, n, f.defaults, made ?? (seen && n ? initContextFor(callee, ks[base]) : null), node ? node[2] : null)
        const spec = guardedClone(callee)
        if (spec) bindGuarded(spec, base, n)
        if (made) { meet(CALL, callNo(callee, RESULT)); return node ? siteResult(node, made.result) : made.result }
        return resultAt(callee, base, n, node)
      }
      const key = keyOf(callee), k = key === null ? undefined : kindAt(key)
      const site = node ? fwdSites.get(node) : undefined
      if (site?.calleeParam != null) {
        addForward(site.fn, site.calleeParam)
        if (k !== undefined && tagOf(k) === K.CLOSURE && paramOf(k) !== UNKNOWN) bindClosure(paramOf(k), base, n)
        else if (k !== undefined && tagOf(k) !== K.NONE) escapeArgs(base, n)
        return K.NONE
      }
      if (k !== undefined && tagOf(k) === K.CLOSURE && paramOf(k) !== UNKNOWN) return callClosure(paramOf(k), base, n, node)
      // A binding not known yet, or known only as nullish so far (a call of
      // undefined throws: no argument flows): nothing to escape this round.
      if (key !== null && (k === undefined || tagOf(k) === K.NONE || tagOf(k) === K.NULLISH || tagOf(k) === K.ABSENT)) return K.NONE
      // Atomic value operations return an element or throw; unlike indexed
      // reads, an out-of-bounds index never contributes undefined.
      if (ATOMICS_VALUE_OPS.has(callee)) {
        const recv = n ? ks[base] : K.NONE
        return tagOf(recv) === K.NONE ? K.NONE : tagOf(recv) === K.TYPED ? typedElemKind(recv) : join(NUMBER, BIGINT)
      }
      // A host import returns the kind it declares; a builtin the kind its trait says (kind-traits.js).
      if (imports.has(callee)) { for (let i = 0; i < n; i++) { retain(ks[base + i]); escapeToHost(ks[base + i]); escape(ks[base + i]) } return kindOfValue(imports.get(callee)) }
      // A factory result may be bottom until the next solver round. Waiting
      // is essential: treating it as an opaque target escapes the sources,
      // which then poison the target when its shape finally arrives.
      if ((callee === 'Object.assign' || callee === 'Object.defineProperty' ||
          callee === 'Object.defineProperties' || callee === 'Object.setPrototypeOf') &&
          n > 0 && tagOf(core(ks[base])) === K.NONE) return K.NONE
      // `Object.assign` onto an array: a source of known shape stores its slots
      // as the array's properties (an index-named one as an element); any
      // other source may store anything.
      if (callee === 'Object.assign' && n > 0 && (tagOf(ks[base]) === K.ARRAY || tagOf(ks[base]) === K.HASH) && paramOf(ks[base]) !== UNKNOWN) {
        const target = ks[base]
        for (let i = 1; i < n; i++) {
          const s = ks[base + i]
          if (bareFunction(s)) continue
          if (knownShapes(s) && !kspread[base + i]) for (const sid of shapesOf(paramOf(s))) {
            meet(SITE, sid)
            const entries = ownEntries(sid)
            const put = (name, v) => { markOwn(target, name, v); raiseProp(target, name, v) }
            for (let j = 0; j < entries.length; j += 2) put(entries[j], entries[j + 1])
            for (const [p, k] of sideProps.get(sid) ?? []) put(p, k)
            const w = sideWild.get(sid) ?? K.NONE; if (w !== K.NONE) { markWild(target, w); raiseWild(target, w) }
          }
          else if (tagOf(target) === K.HASH && tagOf(s) === K.HASH && !kspread[base + i]) { markWild(target, elemOf(s)); raiseWild(target, elemOf(s)) }
          else if (tagOf(s) !== K.NONE && tagOf(s) !== K.NULLISH) { markWild(target, takenFrom(s)); escape(target); escape(s) }
        }
        return target
      }
      // `Object.assign` onto an object of known shape: each source slot is a
      // member store; a source of unknown shape may store anything.
      if (callee === 'Object.assign' && n > 0 && tagOf(ks[base]) === K.OBJECT && paramOf(ks[base]) !== UNKNOWN) {
        const target = ks[base]
        for (let i = 1; i < n; i++) {
          const s = ks[base + i]
          if (bareFunction(s)) continue
          if (knownShapes(s) && !kspread[base + i]) for (const sid of shapesOf(paramOf(s))) {
            meet(SITE, sid)
            const entries = ownEntries(sid)
            for (const tsid of shapesOf(paramOf(target))) {
              for (let j = 0; j < entries.length; j += 2) { assignedProps.add(entries[j]); storeMember(tsid, entries[j], entries[j + 1]) }
              for (const [p, k] of sideProps.get(sid) ?? []) { assignedProps.add(p); storeMember(tsid, p, k) }
              const w = sideWild.get(sid) ?? K.NONE; if (w !== K.NONE) { markWild(target, w); openSchema(tsid); raiseAllSlots(tsid, w); raiseSideWild(tsid, w) }
            }
          }
          else if (tagOf(s) !== K.NONE && tagOf(s) !== K.NULLISH) { markWild(target, takenFrom(s)); escapeObject(target); escape(s) }
        }
        return target
      }
      // `Object.assign` onto any other target (an element read by a key the summary cannot place, a
      // value of several kinds): each slot of a source of known shape is a store under its name
      // through the target, as `target.name = v` is; a source of unknown shape may store anything
      // under any name, and leaves the summary's sight with the target.
      if (callee === 'Object.assign' && n > 0) {
        const target = ks[base]
        for (let i = 1; i < n; i++) {
          const s = ks[base + i]
          if (bareFunction(s)) continue
          if (knownShapes(s) && !kspread[base + i]) for (const sid of shapesOf(paramOf(s))) {
            meet(SITE, sid)
            const entries = ownEntries(sid)
            for (let j = 0; j < entries.length; j += 2) { assignedProps.add(entries[j]); storeThrough(target, entries[j], entries[j + 1]) }
            for (const [p, k] of sideProps.get(sid) ?? []) { assignedProps.add(p); storeThrough(target, p, k) }
            const w = sideWild.get(sid) ?? K.NONE; if (w !== K.NONE) { markWild(target, w); poisonAll(target, ANY, w) }
          }
          else if (tagOf(s) !== K.NONE && tagOf(s) !== K.NULLISH) { markWild(target, takenFrom(s)); poisonAll(target); escapeObject(target); escape(s) }
        }
        return target
      }
      // a generator's mark on its object, a property of it where the program asks a value for its maker (module/core.js)
      if (callee === '__gen_mark' && makerAsked && node) storeThrough(ks[base], args(node[2])[1][1], NUMBER)
      // `Object.defineProperty(o, k, d)` stores `d.value` under `k` (module/object.js:
      // jz keeps no descriptors): a member store on the target's shapes for a
      // literal key, a computed-key store otherwise; a descriptor the summary
      // cannot read may hold anything.
      if (callee === 'Object.defineProperty' && n === 3 && node) {
        const target = ks[base], key = ks[base + 1], d = ks[base + 2]
        if (tagOf(d) === K.NONE) return target
        // (what the descriptor holds under `value`, a null or an undefined among it: the store puts it there)
        const v = member(d, 'value')
        const kn = args(node[2])[1], k = Array.isArray(kn) && (kn[0] === 'str' || kn[0] == null) && typeof kn[1] === 'string' ? kn[1] : null
        // (a literal key: a store under its name through the target, as `target.k = v` is; any
        // other key: a store under it, as `target[key] = v` is)
        if (k == null && mayName(key)) markWild(target, v)
        if (k != null) { assignedProps.add(k); storeThrough(target, k, v) }
        else if (dictOrObject(target)) storeWildThrough(target, key, v)
        else { poisonAll(target, key, v); escape(v); if (tagOf(target) !== K.OBJECT) escapeObject(target) }
        return target
      }
      // A builtin that stores into its first argument: its fields may be anything.
      if (callee === 'Object.assign' || callee === 'Object.defineProperty' || callee === 'Object.defineProperties' || callee === 'Object.setPrototypeOf') {
        if (n > 0) escapeObject(ks[base])
        for (let i = 1; i < n; i++) escape(ks[base + i])
        return n > 0 ? ks[base] : ANY
      }
      if (callee === 'new.DataView') { escapeArgs(base, n); return DATA_VIEW }
      // a property's value, in an object of no literal's
      if (callee === 'Object.getOwnPropertyDescriptor') { escapeArgs(base, n); return n ? takenFrom(ks[base]) : ANY }
      // A builtin: the kind its trait names (kind-traits.js); a typed array's constructor of a form not told above is unknown.
      let builtin = builtinCalleeVal(callee)
      if (builtin === VAL.TYPED) builtin = null
      // the cause of an Error's options is the error's own property (module/core/error-object.js withCause)
      if (n > 1 && ERR_CLASS_NAMES.includes(callee) && (ks[base + 1] & TAGS & ~NO_OPTIONS) !== 0) {
        if (!causedErrors.has(callee)) { causedErrors.add(callee); changed = true }
        storeThrough(kind(K.OBJECT), 'cause', member(ks[base + 1], 'cause'), null)
      }
      if (callee === 'Object.freeze' && n === 1) return ks[base]
      if (KEEPING_BUILTINS.test(callee)) return kindOfValue(builtin)
      if (builtin != null || PURE_BUILTINS.test(callee)) { escapeArgs(base, n); if (builtin !== null) for (let i = 0; i < n; i++) takenFrom(ks[base + i]); return kindOfValue(builtin) }
    }
    escapeArgs(base, n)
    return ANY
  }
  /** A store of `v` under a computed key of kind `ik` through an object beside other kinds
   *  (`dictOrObject`): any slot of each shape its cell holds may take it. */
  const storeWildThrough = (recv, ik, v) => {
    const c = cell(paramOf(recv))
    raiseWild(recv, v)
    for (const sid of shapesInCell(c)) { raiseAllSlots(sid, v); raiseSideWild(sid, v) }
    if (cellLostObject.has(c)) poisonAll(recv, ik, v)
  }
  /** A store of `v` under the name `prop` through a receiver of kind `recv`: `recv.prop = v`, and each
   *  slot a builtin copies into a target (`Object.assign`). `lit`: the literal key a stored string is. */
  const storeThrough = (recv, prop, v, lit) => {
    recv = storedInto(recv)
    const t = tagOf(recv)
    markOwn(recv & ~bitOf(K.OBJECT), prop, v)   // (an object's own beside its layout: storeMember, or `ownStored` below)
    if (hasTag(recv, K.TYPED)) raise(elems, typedPropsCellOf(recv), v)
    if (t === K.OBJECT && paramOf(recv) !== UNKNOWN) for (const sid of shapesOf(paramOf(recv))) storeMember(sid, prop, v, lit)
    else if (dictOrObject(recv)) {
      const c = cell(paramOf(recv))
      raiseProp(recv, prop, v)
      for (const sid of shapesInCell(c)) storeMember(sid, prop, v, lit)
      if (cellLostObject.has(c)) { const b = sp; pushK(v); callCandidates(recv, setterOf(prop), b, 1); sp = b; poisonProp(prop, v) }
      ownStored(prop, v)
    }
    // A length store extends an array with holes (`a.length = n`: the new slots read undefined).
    else if (t === K.ARRAY) { if (prop === 'length') { shorten(recv, 'its length is stored to'); raiseHole(recv) } else if (paramOf(recv) !== UNKNOWN) { if (isArrayIndexKey(prop)) storeAt(recv, prop); raiseProp(recv, prop, v) } else escape(v) }
    else if (t === K.HASH) { if (paramOf(recv) !== UNKNOWN) raiseProp(recv, prop, v); else escape(v) }
    else if (knownClosure(recv) && !FUNCTION_MEMBERS.has(prop)) closureStore(recv, prop, v)
    else if (builtinReceiverTag(t)) escape(v)
    else if (t !== K.STRING) { if (unknownReceiver(recv)) { const b = sp; pushK(v); callCandidates(recv, setterOf(prop), b, 1); sp = b } poisonProp(prop, v); ownStored(prop, v); escape(v) }
  }
  const callableParams = id => typeof id === 'string' ? paramNamesOf(funcByName.get(id)) : closureParams[id]
  const callableDefaults = id => typeof id === 'string' ? funcByName.get(id).defaults : closureDefaults[id]
  // A wrapper hands back what a closure argument returns (`t = (_, fn) => fn()`,
  // `time(name, fn) { const r = fn(); …; return r }`): its result at a call is
  // the argument's result, not the join over every callback it ever ran. A
  // return that calls a parameter binds nothing into the wrapper's result: the
  // call site reads the argument's closure result. A return that passes a
  // parameter on to another wrapper forwards through it. Only a parameter the
  // body never reassigns forwards, and only a local returned untouched.
  const forwards = new Map()      // callable id → Set of forwarded parameter indices
  const fwdSites = new Map()      // a returned call node → { fn, calleeParam, argParams: Map(position → parameter index) }
  const siteResults = new Map(), sitesAnswered = new Map()   // a call of a forwarding callable → its result there, for the read layer
  const siteResult = (node, r) => { keepAnswer(siteResults, sitesAnswered, node, r); return r }
  // What the walk found a node to make, for the read layer: a call whose node holds the cell of an array, a Map or a Set
  // made there, an object literal with a spread or a computed key. A call answers mostly that construction
  // (`xs.slice(1)`); not where one kind of a receiver of several made it (an array's `slice` beside a string's), where an
  // own member may answer in the builtin's place, nor where the call only took the array along (an iterator over a
  // snapshot of its source). `{ ...x }` is of a layout of x's, or a dictionary.
  const madeAt = new Map(), madeAnswered = new Map()
  const noteMade = (n, k) => { keepAnswer(madeAt, madeAnswered, n, k); return k }
  const fwdScanned = new Set()
  const addForward = (id, i) => { let l = forwards.get(id); if (!l) forwards.set(id, l = new Set()); if (!l.has(i)) { l.add(i); move(CALL, callNo(id, RESULT)) } }
  const argList = (a) => a == null ? [] : Array.isArray(a) && a[0] === ',' ? a.slice(1) : [a]
  const scanForwards = (id, body, params, defaults) => {
    if (!params || fwdScanned.has(body)) return
    fwdScanned.add(body)
    findForwards(id, body, params, defaults)
  }
  // The structural scan runs once per body. Keep its recursive closures out
  // of the cached path taken by every subsequent fixpoint round.
  const findForwards = (id, body, params, defaults) => {
    const bad = new Set(reassignedIn(body, params, defaults))
    const index = (name) => { const i = typeof name === 'string' ? params.indexOf(name) : -1; return i >= 0 && !bad.has(name) ? i : -1 }
    const site = (e) => {
      if (!Array.isArray(e)) return
      if (e[0] === '?:') { site(e[2]); site(e[3]); return }
      if (e[0] !== '()' || e.length !== 3) return
      const args = argList(e[2]), calleeParam = index(e[1]), argParams = new Map()
      if (!args.some(isSpread)) args.forEach((a, j) => { const i = index(a); if (i >= 0) argParams.set(j, i) })
      if (calleeParam >= 0 || argParams.size) fwdSites.set(e, { fn: id, calleeParam: calleeParam >= 0 ? calleeParam : null, argParams })
    }
    if (!isBlock(body)) { site(body); return }
    let counts = null
    const count = (n) => { if (typeof n === 'string') counts.set(n, (counts.get(n) ?? 0) + 1); else if (Array.isArray(n)) for (let i = 1; i < n.length; i++) count(n[i]) }
    const inits = new Map()   // `const r = call()` → the call
    const walk = (n) => {
      if (!Array.isArray(n)) return
      const op = n[0]
      if (op === '=>') return
      if (op === 'const' && n.length === 2 && Array.isArray(n[1]) && n[1][0] === '=' && typeof n[1][1] === 'string' && Array.isArray(n[1][2]) && n[1][2][0] === '()') inits.set(n[1][1], n[1][2])
      if (op === 'return' && n.length > 1) {
        const e = n[1]
        if (typeof e === 'string' && inits.has(e)) {
          if (counts === null) { counts = new Map(); count(body) }
          if (counts.get(e) === 2) site(inits.get(e))
        } else site(e)
      }
      for (let i = 1; i < n.length; i++) walk(n[i])
    }
    walk(body)
  }
  // What a closure argument returns: the join over its members; a member that
  // forwards its own parameters returns what those were called with, unknown here.
  const forwardedOf = (k, pure) => {
    if (tagOf(k) === K.NONE) return K.NONE
    if (tagOf(k) !== K.CLOSURE || paramOf(k) === UNKNOWN) return ANY
    let r = K.NONE
    for (const id of membersOf(paramOf(k))) { const own = answerOf(id), x = forwards.get(id)?.size ? ANY : own; r = pure ? join(canon(r), canon(x)) : merge(r, x) }
    return r
  }
  // A callable's result at a call: its own returns, then what each forwarded
  // argument returns. At a return that passes the caller's own parameter on,
  // that position is the caller's to forward, not a result here; the read
  // layer still sees the whole value at the site.
  // (`alone`: the one function the call runs; of several closures the call notes the site once, callClosure)
  let whole = K.NONE   // the whole value the last `resultAt` found
  const resultAt = (id, base, n, node, alone = true) => {
    let r = whole = answerOf(id)
    const l = forwards.get(id)
    if (!l?.size) return r
    const site = node ? fwdSites.get(node) : undefined
    for (const j of l) {
      const arg = j < n ? ks[base + j] : NULLISH, p = site?.argParams.get(j)
      if (p === undefined) { const y = forwardedOf(arg, false); r = merge(r, y); whole = join(canon(whole), canon(y)) }
      else { addForward(site.fn, p); whole = join(canon(whole), canon(forwardedOf(arg, true))) }
    }
    if (node && alone) siteResult(node, whole)
    return r
  }
  // A call through a value binds the callee's own keys. A class's factory or initializer the
  // walk runs in the contexts of its calls by name (`initContexts`) runs under the join as well
  // then: walked in those contexts alone, its body would never see these arguments.
  const valueCallee = (id) => { if (typeof id !== 'string') return; meet(CALL, callNo(id, CONTEXTS)); if (initContexts.has(id)) joinContexts(id) }
  const bindClosure = (param, base, n) => { for (const id of membersOf(param)) { valueCallee(id); bind(id, callableParams(id), base, n, callableDefaults(id)) } }
  /** Call a closure or each member of a closure set; the result is the join of theirs. */
  // `args`: the call's argument list where it aligns with the parameters (the
  // call node's own), null where it does not (`.call`, `.apply`, a callback).
  const callClosure = (param, base, n, node = null, recv = NULLISH, args = node ? node[2] : null) => {
    const ids = membersOf(param), alone = ids.length === 1
    let r = K.NONE, all = K.NONE, hands = false
    for (const id of ids) {
      if (receiverScopes.has(id)) {
        const prev = receivers.get(id) ?? K.NONE, next = merge(prev, recv)
        if (prev !== next) { receivers.set(id, next); if (next !== canon(prev)) move(CALL, callNo(id, THIS)) }
      }
      valueCallee(id)
      bind(id, callableParams(id), base, n, callableDefaults(id), null, args)
      r = merge(r, resultAt(id, base, n, node, alone))
      if (alone) return r
      all = join(canon(all), canon(whole))
      if (forwards.get(id)?.size) hands = true
    }
    if (node && hands) siteResult(node, all)
    return r
  }
  // What a function answers under a name, and what a store of the name does: the
  // accessor its table holds runs, or the property itself is read and written.
  const closureRead = (recv, prop) => {
    let k = K.NONE
    for (const id of membersOf(paramOf(recv))) {
      const own = closureMemberProp(id, prop), held = closureAccessor(id, getterOf(prop)), g = core(held)
      k = merge(k, held === K.NONE ? orAbsent(own) : merge(g === held ? own : orAbsent(own), knownClosure(g) ? callClosure(paramOf(g), sp, 0) : ANY))
    }
    return k
  }
  // (a function that escaped may hold more than what is seen here, and its reads answer anything; what is stored is
  // recorded all the same, for the others the receiver may be and for who asks what a class's static holds)
  const closureStore = (recv, prop, v) => {
    for (const id of membersOf(paramOf(recv))) {
      const held = closureAccessor(id, setterOf(prop)), s = core(held), b = sp
      if (held === K.NONE || s !== held) raiseClosureProp(id, prop, v)
      if (held === K.NONE) continue
      pushK(v)
      if (knownClosure(s)) callClosure(paramOf(s), b, 1)
      if (!knownClosure(s) || hasEscaped(id)) escape(v)
      sp = b
    }
  }
  const closureResult = param => {
    let r = K.NONE
    for (const id of membersOf(param)) r = merge(r, answerOf(id))
    return r
  }
  // A class (jzify/classes.js): its members are functions of the receiver.
  // A receiver of one class calls its function; a receiver the summary
  // cannot name may be any class with the member, so each is called.
  const classOfSid = (sid) => { const layout = layouts[sid], b = layout < layoutCount ? brandOf(layout) : null; return b ? classes?.get(b) ?? null : null }
  const classMember = (recv, name) => sidOf(recv) !== UNKNOWN ? classOfSid(sidOf(recv))?.methods.get(name) ?? null : null
  // A property's accessor and binder names, built once per property.
  const getterNames = new Map(), setterNames = new Map(), binderNames = new Map()
  const named = (m, name, suffix) => { let s = m.get(name); if (s === undefined) m.set(name, s = name + suffix); return s }
  const getterOf = (prop) => named(getterNames, prop, ACCESSOR_GET), setterOf = (prop) => named(setterNames, prop, ACCESSOR_SET), binderOf = (fn) => named(binderNames, fn, BIND)
  const memberMayBeOwn = (prop) => ((ownNames.get(prop) ?? 0) & bitOf(K.OBJECT)) !== 0 || (meet(MEMBER, nameNo(prop)), false)
  // A condition the kinds decide: a binding tested against a nullish literal
  // that can never be nullish, or (loosely) only nullish. The arm the decision
  // excludes is not walked; a later round that widens the binding walks it.
  const isNullishLiteral = (e) => Array.isArray(e) && e[0] == null && e[1] == null
  const isUndefinedLiteral = (e) => Array.isArray(e) && e[0] == null && e[1] === undefined
  // A parameter no call has bound yet decides nothing: the conditional waits
  // for a later round rather than walking a default arm its arguments exclude.
  const paramKeys = new Set()
  // The kind a test of a name reads where it stands: what a read there sees
  // (readKey: a parameter before its first reassignment holds what its calls
  // pass, an exported or escaped function's ANY; a path's proof narrows it).
  // 'pending' where no call has bound the parameter yet, undefined where the
  // summary keeps no binding of the name.
  const testKind = (name) => {
    const key = keyOf(name)
    if (key === null) return funcByName.has(name) ? kind(K.CLOSURE, namedClosure(name)) : undefined
    const k = kindAt(key)
    if (k == null || tagOf(k) === K.NONE) return paramKeys.has(key) ? 'pending' : undefined
    if (funcByName.has(name)) return k
    const r = readKey(key)
    return tagOf(r) === K.NONE ? undefined : r
  }
  // The tags of `x.f`, a field of a name, read as a test reads it: where every
  // object `x` holds is of shapes the summary follows and each declares `f` as
  // a slot of its own, the join of those slots, which every creation of such
  // an object, every store into the field (a computed key's, an
  // `Object.assign`'s and a `delete`'s among them) and the host's writes
  // (bound by the field's contract, summary fieldKind) raise. Undefined where
  // a value of `x` reads `f` otherwise (a sidecar, an accessor, a class
  // member, a dictionary) or a slot holds nothing yet (a field only code no
  // walk reaches sets may never hold anything, and a test left pending would
  // leave its arms unwalked). A nullish `x` throws before the field is read:
  // its object part decides.
  const fieldTags = (n) => {
    if (!Array.isArray(n) || n[0] !== '.' || typeof n[1] !== 'string' || typeof n[2] !== 'string') return undefined
    const k = testKind(n[1])
    if (typeof k !== 'number') return k
    const recv = core(k)
    // (a builtin's method every kind the receiver may be has, under no own property of the name: a function)
    if (hasMethod(recv, n[2]) && !mayOwnMember(recv, n[2])) return bitOf(K.CLOSURE)
    // (a function's own property: what the stores into it left, undefined under a name none reaches)
    if (tagOf(recv) === K.CLOSURE && closureOwn(recv) && !FUNCTION_MEMBERS.has(n[2]) && membersOf(paramOf(recv)).every(id => closureAccessor(id, getterOf(n[2])) === K.NONE))
      return orAbsent(closurePropOf(recv, n[2])) & TAGS
    if (tagOf(recv) !== K.OBJECT || paramOf(recv) === UNKNOWN) return undefined
    let tags = 0
    for (const sid of shapesOf(paramOf(recv))) {
      const i = schemas[sid].indexOf(n[2])
      if (i < 0 || iterFacts(sid) || classMember(kind(K.OBJECT, sid), n[2])) return undefined
      const s = slots(sid)[i]
      if (tagOf(s) === K.NONE) return undefined
      tags |= s & TAGS
    }
    return tags === 0 ? undefined : tags
  }
  // A test of a tag, by the kind's objects: decided where every site's slot, or none's, may hold a literal of the test's.
  const tagDecided = (test) => {
    const k = testKind(test.read[1])
    if (typeof k !== 'number') return k
    if (tagOf(core(k)) !== K.OBJECT || paramOf(k) === UNKNOWN) return undefined
    let may = false, miss = false
    for (const site of shapesOf(paramOf(k))) { may ||= mayPass(site, test, true); miss ||= mayPass(site, test, false) }
    return may && miss ? undefined : may === test.is
  }
  // `x == null` of a name's value here, or of a name's field: true where it is
  // only ever nullish, false where it never is.
  const nullishTags = (tags) => (tags & TAGS) === TAGS ? undefined : (tags & NULL_BITS) === 0 ? false : (tags & ~NULL_BITS) === 0 ? true : undefined
  const nullishName = (name) => {
    const k = typeof name === 'string' ? testKind(name) : fieldTags(name)
    return typeof k !== 'number' ? k : tagOf(k) === K.ANY ? undefined : nullishTags(k)
  }
  const decided = (c) => {
    if (typeof c === 'string') return truthyTest(c)
    if (!Array.isArray(c)) return undefined
    const op = c[0], literal = literalTruthiness(c)
    if (literal !== null) return literal
    if (op === '()' && c.length === 2) return decided(c[1])   // grouping
    if (op === '!') { const t = decided(c[1]); return typeof t === 'boolean' ? !t : t }
    const tag = tagTestOf(c)
    if (tag !== null) return tagDecided(tag)
    // `&&` false where either operand is, `||` true where either is: the other
    // operand only decides which falsy (truthy) value the test sees
    if (op === '&&' || op === '||') {
      const a = decided(c[1]), b = decided(c[2]), stop = op === '||'
      if (a === stop || b === stop) return stop
      if (a === 'pending' || b === 'pending') return 'pending'
      return a === !stop && b === !stop ? !stop : undefined
    }
    if (op === '?:') { const t = decided(c[1]); return typeof t === 'boolean' ? decided(c[t ? 2 : 3]) : t }
    if (op === 'instanceof' && typeof c[1] === 'string' && typeof c[2] === 'string') return instanceTest(c[1], c[2])
    // `__ptr_is(x, EXTERNAL)` (a constructor a binding holds, jzify `new`):
    // false where every value of x is the program's, a kind the summary bounds
    if (op === '__ptr_is' && typeof c[1] === 'string' && Array.isArray(c[2]) && c[2][1] === PTR.EXTERNAL) {
      const key = keyOf(c[1])
      if (key === null) return undefined
      const k = kindAt(key)
      if (k == null || tagOf(k) === K.NONE) return paramKeys.has(key) ? 'pending' : undefined
      return (tagsOf(k) | NULL_BITS) === TAGS ? undefined : false
    }
    const tp = typeofPredicateOf(c)
    if (tp) { const t = typeofTest(tp.name, typeof tp.code === 'string' ? tp.code : TYPEOF_NAME[tp.code]); return typeof t === 'boolean' && !tp.eq ? !t : t }
    if (op === '()' && c.length === 3 && c[1] === 'Array.isArray' && typeof c[2] === 'string') return instanceTest(c[2], 'Array')
    // `x.p` of a value that is a number, a boolean or a BigInt (a missing one
    // throws) is undefined: false, so `if (x.isVector3)` given a number walks
    // its else arm alone (the clone narrow/specialize.js gives the method).
    if (op === '.' && typeof c[1] === 'string' && typeof c[2] === 'string') {
      const key = keyOf(c[1])
      if (key === null) return undefined
      const k = kindAt(key)
      if (k == null || tagOf(k) === K.NONE) return paramKeys.has(key) ? 'pending' : undefined
      if ((k & TAGS & ~(bitOf(K.NUMBER) | bitOf(K.BOOL) | bitOf(K.BIGINT) | NULL_BITS)) === 0 && !PRIMITIVE_METHODS.has(c[2])) return false
      return op === '.' ? truthyField(c) : undefined
    }
    if (op !== '===' && op !== '!==' && op !== '==' && op !== '!=') return undefined
    const x = isNullishLiteral(c[2]) ? c[1] : isNullishLiteral(c[1]) ? c[2] : null
    // a name's field (`params._glide == null`), by its slots: loosely either
    // way, strictly where it is never nullish (null and undefined share a tag)
    // (one whose name no call has bound yet decides nothing rather than waiting: a
    // test left pending is walked in no arm that round, and the joins meet in
    // another order, threegeom's `Box3.min` keeping no one class)
    if (Array.isArray(x) && x[0] === '.') {
      const f = nullishName(x)
      if (typeof f !== 'boolean') return undefined
      if (f && op !== '==' && op !== '!=') return undefined
      return op === '==' || op === '===' ? f : !f
    }
    // An argument read by position out of a rest parameter (`arg[0] === undefined`,
    // the default of a parameter the lowering packed: jzify/arguments.js) is
    // decided by what every call passes there, the parameter's tuple: missing
    // past the fewest arguments a call passes.
    const at = Array.isArray(x) && x[0] === '[]' && typeof x[1] === 'string' && Array.isArray(x[2]) && x[2][0] == null && Number.isInteger(x[2][1]) && x[2][1] >= 0 ? x[2][1] : -1
    if (typeof x !== 'string' && at < 0) return undefined
    const key = keyOf(at < 0 ? x : x[1])
    if (key === null) return undefined
    const row = at < 0 ? null : rowOf(kindAt(key) ?? K.NONE)
    if (at >= 0 && (!row || row.min === undefined)) return row && paramKeys.has(key) ? 'pending' : undefined
    const k = at < 0 ? testKind(x) : at < row.length ? row[at] : ABSENT
    if (at < 0 && typeof k !== 'number') return k
    if (k == null || tagOf(k) === K.NONE) return paramKeys.has(key) ? 'pending' : undefined
    const t = tagOf(k)
    if (t === K.ANY) return undefined
    let eq
    if (!hasTag(k, K.NULLISH) && !hasTag(k, K.ABSENT)) eq = false
    else if ((t === K.NULLISH || t === K.ABSENT) && (op === '==' || op === '!=')) eq = true
    else if (t === K.ABSENT && at >= 0) eq = isUndefinedLiteral(isNullishLiteral(c[2]) ? c[2] : c[1])
    // a named parameter nothing gives a value is undefined itself: equal to
    // undefined, unequal to null (`if (n11 !== undefined) this.set(n11, …)`
    // in Matrix4's constructor forwards nothing when every `new Matrix4()` gives none);
    // a position of packed arguments has its row above, `null` there as it is
    else if ((t === K.NULLISH || t === K.ABSENT) && at < 0 && neverGiven(key)) eq = isUndefinedLiteral(isNullishLiteral(c[2]) ? c[2] : c[1])
    else return undefined
    return op === '===' || op === '==' ? eq : !eq
  }
  // The classes the program makes an instance of: those whose literal (the one their constructor
  // returns, jzify/classes.js) a walk reached.
  const madeClasses = new Set()
  const makesClass = (brand) => { if (!madeClasses.has(brand)) { madeClasses.add(brand); move(WORLD, MADE) } }
  // `x instanceof C` of a class the program declares, of a value x of kind `k`: false where x holds no object, or
  // where nothing makes an instance of C or of a class deriving from it; and by the classes of x's own objects, where
  // the summary names each. (A class over a collection marks its instances by a property: nothing is decided of it.)
  const families = new Map()
  const familyClasses = (entry) => {
    let f = families.get(entry.brand)
    if (f === undefined) {
      f = new Set()
      for (const e of classes.values()) for (let c = e; c; c = c.base ? classes.get(c.base) : null) if (c === entry) { if (f !== null) { if (e.nominal || e.typed) f = null; else f.add(e.brand) } break }
      families.set(entry.brand, f)
    }
    return f
  }
  const classTest = (k, entry) => {
    const family = familyClasses(entry)
    if (family === null) return undefined
    if (!hasTag(k, K.OBJECT)) return false
    let any = false
    for (const brand of family) if (madeClasses.has(brand)) any = true
    if (!any) { meet(WORLD, MADE); return false }
    if (tagOf(core(k)) !== K.OBJECT || paramOf(k) === UNKNOWN) return undefined
    let all = !isNullable(k), none = true
    for (const sid of shapesOf(paramOf(k))) { const e = classOfSid(sid); if (e !== null && family.has(e.brand)) none = false; else all = false }
    return none ? false : all ? true : undefined
  }
  // `x instanceof C` of a built-in class C, `Array.isArray(x)`: false where no
  // value of x has C's tag, true where every value is one (a typed array of C's
  // element kind, owned or a view).
  const instanceTest = (name, cls) => {
    const entry = isBrand(cls) ? classes?.get(cls) : null, over = entry?.typed, tag = over ? K.TYPED : entry ? K.OBJECT : INSTANCE_TAGS.get(cls)
    if (tag == null) return undefined
    const key = keyOf(name)
    if (key === null) return undefined
    // (a dispatcher is handed any value, by code no walk sees)
    const k = (kindAt(key) ?? K.NONE) === K.NONE && inDispatcher() ? ANY : kindAt(key)
    if (k == null || tagOf(k) === K.NONE) return paramKeys.has(key) ? 'pending' : undefined
    if (over) return typedInstance(k, over, instanceIds(classes, entry))   // a class over a typed array
    if (entry) return classTest(k, entry)
    if (!hasTag(k, tag)) return false
    if (isNullable(k) || tagOf(core(k)) !== tag) return undefined
    if (tag !== K.TYPED) return true
    const aux = typedAux(k)
    if (aux === UNKNOWN || aux & TYPED_ELEM_BIGINT_FLAG) return undefined
    const own = typedCtorName(ctorFromElemAux(aux))
    return own == null ? undefined : own === cls
  }
  // A name as a test: false where it only ever holds null or undefined, true
  // where it only holds objects of any kind (a number, a string, a Boolean
  // or a BigInt may be falsy).
  const TRUTHY_TAGS = TAGS & ~(NULL_BITS | bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT))
  const truthyTags = (tags) => (tags & ~NULL_BITS) === 0 ? false : (tags & ~TRUTHY_TAGS) === 0 ? true : undefined
  const truthyTest = (name) => { const k = testKind(name); return typeof k !== 'number' ? k : truthyTags(k & TAGS) }
  // a name's field as a test, by its slots (fieldTags)
  const truthyField = (n) => { const k = fieldTags(n); return typeof k !== 'number' ? k : truthyTags(k) }
  // Whether the right operand of `&&`, `||` or `??` runs, where the left is a
  // name whose kind decides its test: a parameter every call passes an object
  // (`states ??= coefs.map(make)`, `opts || {}`) never runs it. True where it
  // runs on every walk.
  // A field decides as a name does (`params._glide ??= new Float64Array(1)`
  // where every object `params` holds is made with the array: fieldTags; and a
  // literal, `true || x`, by itself).
  const rightRuns = (op, left) => {
    if (op === '??') return literalNullish(left) ?? nullishName(left)
    const t = (Array.isArray(left) ? literalTruthiness(left) : null) ?? (typeof left === 'string' ? truthyTest(left) : truthyField(left))
    return typeof t === 'boolean' ? (op === '&&') === t : t
  }
  // What each test decided on every walk: its truth where all agree, null
  // where one leaves it open (the plan drops what a decided test never runs,
  // plan/fold-kind-tests.js). An `if` and a `?:` keep the truth of their
  // test; a logical operator whether its right operand runs.
  const decisions = new Map()
  const decide = (n, truth) => {
    if (truth === 'pending') return   // no call has bound the test's parameter yet: a later round decides
    const t = typeof truth === 'boolean' ? truth : null
    if (!decisions.has(n)) decisions.set(n, t)
    else if (decisions.get(n) !== t) decisions.set(n, null)
  }
  // `typeof x === t`: false where no value of x has a tag answering t, true
  // where every value's does. The nullish tag holds null ('object') and
  // undefined ('undefined') alike, so it decides neither of those two.
  const typeofTest = (name, t) => {
    const may = TYPEOF_TAGS.get(t)
    if (may === undefined) return undefined
    let k
    if (typeof name === 'string') {
      const key = keyOf(name)
      if (key === null) return undefined
      k = kindAt(key)
      if (k == null || tagOf(k) === K.NONE) return paramKeys.has(key) ? 'pending' : undefined
    } else if (typeof (k = fieldTags(name)) !== 'number') return k
    const tags = k & TAGS, sure = t === 'object' || t === 'undefined' ? may & ~bitOf(K.NULLISH) : may
    return (tags & may) === 0 ? false : (tags & ~sure) === 0 ? true : undefined
  }
  const builtinReceiverTag = t => (bitOf(t) & BUILTIN_OWNERS) !== 0
  const builtinReceiverMayHaveOwn = (t, prop) => builtinReceiverTag(t) && (mayOwn(ownCalled, prop, bitOf(t)) || (meetNames(prop), false))
  // The open model (jzify/open-model.js) stores a prototype's members through the runtime: each name it
  // writes may stand on what any object inherits from, a builtin's own method of that name behind it.
  if (openMembers) for (const name of openMembers) { noteOwn(ownNames, OWNERS, name); noteOwn(ownCalled, OWNERS, name) }
  /** The class member's result, or ANY when an own property may shadow it. */
  const memberResult = (recv, name, r) => memberMayBeOwn(name) ? orAny(merge(r, besideSlots(paramOf(recv), name))) : r
  // A member read through a shape with a slot of its name: the slot's value
  // where one was stored (a closure of its own, a null), the bound member where none.
  const shadowedBy = (own, bound) => { const k = merge(own, bound); return tagOf(core(own)) === K.NONE || knownClosure(core(own)) ? k : orAny(k) }
  const unknownReceiver = (recv) => { const t = tagOf(recv); return t === K.ANY || (t === K.OBJECT && paramOf(recv) === UNKNOWN) }
  // The class members by name (a receiver the summary cannot name calls each class's).
  const membersByName = new Map()   // member name → the class functions bearing it
  if (classes) for (const e of classes.values()) for (const [name, fn] of e.methods) { let l = membersByName.get(name); if (!l) membersByName.set(name, l = []); l.push(fn) }
  // A field under a member's name (`this.m = f` in a class with a method `m`)
  // holds the own property that shadows the member.
  if (classes) for (const e of classes.values()) for (const f of e.fields ?? []) if (e.methods.has(f)) ownStored(f, ANY)
  const dataProperty = prop => typeof prop === 'string' && !accessorAt(prop)
  // The half of an accessor (`x__get`, `x__set`) a derived class of a function installs on its base's instance, beside
  // the slots (`ownStored`): the closure it holds there, NONE where none is.
  const halfBeside = (site, half) => { meet(SITE, site); return sideProps.get(site)?.get(half) ?? K.NONE }
  // whether some object holds a member of the name itself: a field, a class's method or a getter
  const objectHolds = prop => byProp.has(prop) || membersByName.has(prop) || !dataProperty(prop)
  // an object of the site answers the name by a getter, its literal's own, its class's or one installed on it
  const runsGetter = (site, prop) => schemas[site].includes(getterOf(prop)) || classOfSid(site)?.methods.has(getterOf(prop)) === true || halfBeside(site, getterOf(prop)) !== K.NONE
  const NO_MEMBERS = []
  // The receiver a class function sees through a receiver the summary cannot
  // name: the dispatcher tests `instanceof` per class before calling it
  // (class-dispatch.js), so it is an instance of a class whose member of
  // that name is this function, and one of the objects the summary lost
  // sight of: every flow into a value of no nameable shape loses its object's
  // construction site (`loseShape`), as a store through such a receiver
  // assumes (`poisonProp`). A layout's own id names its first site alone: the
  // sites are read, not the layouts. Null where none of the member's classes
  // has a lost object: the member is not called through such a receiver. (An
  // object beside other kinds names its own objects in its cell, and `method`
  // and `member` call each one's member besides.) Past SET_MAX sites, or for
  // a class of no layout, the receiver stays as it is.
  const sidsOfBrand = new Map()
  for (let sid = 0; sid < layoutCount; sid++) { const b = brandOf(sid); if (b) { let l = sidsOfBrand.get(b); if (!l) sidsOfBrand.set(b, l = []); l.push(sid) } }
  const familyOf = (fn, name, recv) => {
    const own = new Set()   // the layouts of the classes that hold `fn` under the name
    for (const e of classes?.values() ?? NO_MEMBERS) if (e.methods.get(name) === fn) for (const layout of sidsOfBrand.get(e.brand) ?? NO_MEMBERS) { own.add(layout); meet(KIN, layout); meet(FOLD, layout) }
    if (!own.size) return recv
    if (!hasTag(recv, K.OBJECT)) return null   // (a Map or a Set is no instance of a class with a layout)
    const ids = new Set()
    for (const sid of opaqueSchemas) if (own.has(layouts[sid])) ids.add(canonSid(sid))
    for (const sid of hostSchemas) if (own.has(layouts[sid])) ids.add(canonSid(sid))
    if (!ids.size) return null
    if (ids.size > SET_MAX) return recv
    const sids = [...ids].sort((x, y) => x - y)
    return kind(K.OBJECT, sids.length === 1 ? sids[0] : closureSet(sids))
  }
  /** The class members a receiver the summary cannot name may reach, each called with its family: the join of their results. */
  const callCandidates = (recv, name, base, n) => {
    let r = K.NONE
    if (!unknownReceiver(recv)) return r
    for (const fn of membersByName.get(name) ?? NO_MEMBERS) { const self = familyOf(fn, name, recv); if (self !== null) r = merge(r, callWith(fn, self, base, n)) }
    return r
  }
  // methodValType's name-only traits are useful once the receiver is a known
  // builtin family. They are not facts about an unknown/dictionary receiver:
  // `o['includes'] = () => 7` is still an ordinary own method.
  const builtinMethodResult = (recv, name) => {
    const v = valOf(core(recv))
    return v == null || v === VAL.OBJECT || v === VAL.HASH || v === VAL.CLOSURE
      ? ANY : kindOfValue(methodValType(name, null, v, null))
  }
  /** What a builtin's callback of kind `cb` answers, called with the kinds pushed from `b` on (the frame ends
   *  here) and `self` as its `this`: code the walk cannot name is handed them, and one of no kind yet, or a
   *  missing one, is not called. */
  const runCallback = (cb, b, self = NULLISH) => {
    let r = K.NONE
    if (knownClosure(cb)) r = callClosure(paramOf(cb), b, sp - b, null, self)
    else if (tagOf(core(cb)) !== K.NONE) { escapeArgs(b, sp - b); escape(self); r = ANY }
    sp = b
    return r
  }
  // A reduce accumulator starts with the explicit initial value, or an
  // element. Later iterations feed the callback's own result back into its
  // first parameter; joining the prior-round result makes that recurrence a
  // monotone part of the surrounding summary fixpoint. (`recv`: the array the
  // callback is handed last, null where it is handed none, an iterator's.)
  const reduceOver = (elem, recv, base, n) => {
    const initial = spreadAt(base, n) < n ? merge(elem, argumentAt(base, n, 1)) : n > 1 ? ks[base + 1] : elem
    const cb = argumentAt(base, n, 0), b = sp
    pushK(knownClosure(cb) ? merge(initial, closureResult(paramOf(cb))) : initial); pushK(elem); pushK(NUMBER); if (recv !== null) pushK(recv)
    // The input is observable for a zero/one-element array; the callback
    // result for every iteration that actually invokes it.
    return merge(initial, runCallback(cb, b))
  }
  const reduceResult = (recv, base, n) => reduceOver(tagOf(recv) === K.TYPED ? typedElemKind(recv) : elemOf(recv), recv, base, n)
  // The comparator `sort` and `toSorted` call with two elements of the receiver.
  const runComparator = (recv, base, n) => {
    const elem = tagOf(recv) === K.TYPED ? typedElemKind(recv) : elemOf(recv), nums = cellNums(recv), b = sp
    pushK(elem); pushK(elem)
    if (tagOf(recv) !== K.TYPED) knums[b] = knums[b + 1] = nums
    runCallback(argumentAt(base, n, 0), b)
  }
  // An array's or a typed array's callback method binds the callback to
  // (element, index, array): `map` collects the callback's results in the
  // call's own cell (a typed array's in a typed array of its kind), the
  // predicates keep the elements, `reduce` recurs through its accumulator. A
  // typed array has no hole: a search visits only its elements.
  const arrayCallback = (node, recv, name, base, n) => {
    const cb = argumentAt(base, n, 0), known = knownClosure(cb)
    for (let i = 2; i < n; i++) escape(ks[base + i])
    const typedRecv = tagOf(recv) === K.TYPED
    // (the receiver's count where the call meets it: fixed, or built and left alone since, `lengthHere`)
    const count = typedRecv ? -1 : lengthHere(recv)
    const mayMiss = !typedRecv && (count < 0 || hasTag(elemOf(recv), K.ABSENT))
    const finds = name === 'find' || name === 'findLast' || name === 'findIndex' || name === 'findLastIndex'
    const elem = typedRecv ? typedElemKind(recv) : mayMiss && finds ? orAbsent(elemOf(recv)) : elemOf(recv)
    const b = sp
    pushK(elem); pushK(NUMBER); pushK(recv)
    knums[b] = cellNums(recv); knums[b + 1] = indexNums(recv)
    const r = runCallback(cb, b, n > 1 ? ks[base + 1] : NULLISH)
    if (typedRecv && (name === 'map' || name === 'filter')) return typedMethodKind(name, recv)
    // `map` makes as many elements as the receiver has, its callback's results
    if (name === 'map') {
      const item = mayMiss ? orAbsent(r) : r, nums = !hasTag(item, K.NUMBER) ? NR_NONE : known ? callbackNums(paramOf(cb)) : null
      const out = arrayOf(node, item, nums, known ? count : LEN_OPEN); raiseElem(out, item, false, false, false, nums); return out
    }
    if (name === 'flatMap') { const out = arrayOf(node, K.NONE); raiseElem(out, flatElems(r, 1)); return out }
    // `filter` keeps some of the receiver's elements in an array of its own, of
    // no known count: the receiver's length says nothing of an index into it
    if (name === 'filter') {
      const kept = mayMiss ? orAbsent(elemOf(recv)) : elemOf(recv), nums = hasTag(kept, K.NUMBER) ? cellNums(recv) : NR_NONE
      const out = arrayOf(node, kept, nums, LEN_OPEN); raiseElem(out, kept, false, false, false, nums); return out
    }
    if (name === 'find' || name === 'findLast') return orAbsent(elem)
    if (name === 'findIndex' || name === 'findLastIndex') return NUMBER
    if (name === 'forEach') return NULLISH
    return BOOL
  }
  // The array constructors own a cell each, like a literal: `Array(n)` is n
  // holes (its elements absent until stored), `Array()` empty, `Array(x)` of
  // another kind and `Array(a, b)` hold their arguments; `Array.of` its
  // arguments; `Array.from(src)` the source's elements (an array's, a typed
  // array's, a string's characters, else unknown) or, with a callback, what
  // the callback makes of each element and its index.
  // A construction of a count whose every element is stored before any read
  // sees it: `new Array(n).fill(v)`, as written or as the plan names the
  // construction (`#site = new Array(n)` read by the fill alone), and `x = new
  // Array(n)` followed at once by a loop storing each index below n (covers).
  // It raises no hole of its own. A fact of the construction, not of its cell:
  // a cell joins every array that may reach where it is read, and holds a hole
  // where any of them may (a filled array and `new Array(3)` passed to one
  // reader); a filled mark on the cell, or a hole bit cleared from it, would
  // take the other's holes away. Marked before the construction is walked
  // (filling, the statement list's look at the statement after), so the round
  // that first walks it raises nothing to take back. The loop's stores land on
  // the cells the construction made (`fillStores`): they raise no hole either,
  // and lengthen nothing. Whether nobody meets the array part filled is for the
  // settled kinds to say: what a stored value runs may read it, or throw, and
  // then a handler, or the host's next call, finds what was stored till then
  // (`fillMet`). A construction so met is one of holes again (`metFills`), and
  // the kinds settle anew.
  const filledSites = new Map()   // construction node → the loop that fills it and the walk that met both (markFilled); null for a `fill`, which nothing runs in
  const fillStores = new Set()    // the targets (`x[i]`) of those loops' stores
  const metFills = new Set()      // construction nodes
  const countCtor = (e) => Array.isArray(e) && e.length === 3 && (e[0] === 'new' && e[1] === 'Array' || e[0] === '()' && e[1] === 'new.Array')
  // (`r.fill()` or `r.fill(v)`: every element; a start or an end leaves the rest)
  const fillsAll = (n, r) => Array.isArray(n) && n[0] === '()' && Array.isArray(n[1]) && n[1][0] === '.' && n[1][2] === 'fill' && n[1][1] === r && argList(n[2]).length <= 1 && !(Array.isArray(n[2]) && n[2][0] === '...')
  // the declaration or assignment of a construction of a count a statement is
  const countDecl = (s) => {
    const d = Array.isArray(s) && s[0] === '=' ? s : Array.isArray(s) && (s[0] === 'let' || s[0] === 'const') && s.length === 2 && Array.isArray(s[1]) && s[1][0] === '=' ? s[1] : null
    return d && countCtor(d[2]) ? d : null
  }
  // `target = new Array(count)` followed at once by `for (let i = 0; i < count;
  // i++) target[i] = v`, the store the loop's only statement, v reading neither
  // the array nor the count: every element is written before any read. So is
  // it followed by that loop as the plan's array split leaves it (plan/loops.js
  // trySplitArrayFor, the tail's `splitFrom` 0): `const M = …`, the main loop
  // under `i < M` from 0, and the tail from where the main loop stopped under
  // `i < count`, the two ranges the one the loop as written stores (three
  // statements of the list, or a list of three where the split left one).
  // The count is the loop's bound as its own name, as the same integer (a
  // literal, or a name that holds one for good), or as the array's own length
  // (`x.length`, or the word of it): the loop stores below
  // the length it tests, which so stays the count. And the value may read a
  // count nothing writes again (`(i * 37 + 11) % n`): a literal, such a name, a
  // parameter or a declaration assigned once (`settled`). It takes no step of
  // the loop's counter (`x[i] = i++` stores at every other index).
  const countBound = (bound, count, target) => {
    if (typeof count === 'string' && bound === count) return true
    const len = Array.isArray(bound) && bound[0] === '|' && Array.isArray(bound[2]) && bound[2][0] == null && bound[2][1] === 0 ? bound[1] : bound
    if (Array.isArray(len) && len[0] === '.' && len[2] === 'length' && nodeEqual(len[1], target)) return true
    const n = integerOf(count)
    return n !== undefined && integerOf(bound) === n
  }
  // → the loop's store, or null
  const stepsStoring = (loop, target, bound, count, fromZero) => {
    if (!Array.isArray(loop) || loop[0] !== 'for' || loop.length !== 5) return null
    const [, init, test, step, body] = loop
    if (!Array.isArray(init) || init[0] !== 'let' || init.length !== 2 || !Array.isArray(init[1]) || init[1][0] !== '=' || typeof init[1][1] !== 'string') return null
    const i = init[1][1], from = init[1][2]
    if (fromZero && !(Array.isArray(from) && from[0] == null && from[1] === 0) || !Array.isArray(test) || test[0] !== '<' || test[1] !== i) return null
    if (!(bound === null ? countBound(test[2], count, target) : test[2] === bound)) return null
    if (!Array.isArray(step) || step[0] !== '++' || step[1] !== i) return null
    const only = Array.isArray(body) && body[0] === '{}' ? (Array.isArray(body[1]) && body[1][0] === ';' && body[1].length === 2 ? body[1][1] : body[1]) : body
    if (!Array.isArray(only) || only[0] !== '=' || !Array.isArray(only[1]) || only[1][0] !== '[]' || only[1][2] !== i || !nodeEqual(only[1][1], target)) return null
    const v = only[2], moving = typeof count === 'string' && !ints.has(count) && !settled(keyOf(count))
    // (a holder that is no name is read anew each round: the value writes nothing it is reached by)
    if (typeof target !== 'string' && writesIn(v)) return null
    return some(v, m => (typeof target === 'string' ? m.includes(target) : nodeEqual(m, target)) || moving && m.includes(count) || MUTATE_OPS.has(m[0]) && m[1] === i, REFS_THROUGH_ARROWS) ? null : only
  }
  // (`bound` null: the loop's own bound is the count's, countBound; a loop of the module's own is its function's first statement)
  // → the stores of the loop, or of the two a split left, that fill the construction `d` of the statement `list[i]`; or null
  const covers = (d, list, i) => {
    const target = d[1], count = d[2][2], loop = startLoop(list[i + 1]), next = loop !== null ? loop.body[1] : list[i + 1]
    if (!Array.isArray(next) || !onePlace(target)) return null
    const first = next[0] === ';' ? next[1] : next
    if (Array.isArray(first) && first[0] === 'for') { const s = stepsStoring(first, target, null, count, true); return s && [s] }
    const at = next[0] === ';' ? 1 : i + 1, seq = next[0] === ';' ? next : list
    const decl = seq[at], tail = seq[at + 2]
    const bound = Array.isArray(tail) && tail.splitFrom === 0 && Array.isArray(decl) && decl[0] === 'const' && decl.length === 2 ? decl[1] : null
    if (!Array.isArray(bound) || bound[0] !== '=' || typeof bound[1] !== 'string') return null
    const s = stepsStoring(seq[at + 1], target, bound[1], count, true), rest = s && stepsStoring(tail, target, null, count, false)
    return rest && [s, rest]
  }
  // A holder that names one place each time it is read: a name, a member of one under a name no accessor
  // has, or an element of one at a literal index or a name's.
  const onePlace = (e) => typeof e === 'string' || Array.isArray(e) && e.length === 3 && onePlace(e[1]) &&
    (e[0] === '.' ? typeof e[2] === 'string' && !accessorAt(e[2])
      : e[0] === '[]' && (typeof e[2] === 'string' || Array.isArray(e[2]) && e[2][0] == null && typeof e[2][1] === 'number') && !accessorAnywhere())
  const fillsIn = (n, r) => some(n, m => fillsAll(m, r))
  // a list's statement before it is walked: a construction it fills, or what follows does
  const markFilled = (list, i) => {
    const d = countDecl(list[i])
    if (!d || filledSites.has(d[2]) || metFills.has(d[2])) return
    const target = d[1], next = list[i + 1], stores = covers(d, list, i)
    if (stores === null) {
      if (typeof target === 'string' && target.startsWith(SEP + 'site') && Array.isArray(next) && fillsIn(next, target)) filledSites.set(d[2], null)
      return
    }
    // a name this very statement declares, in a function, that no closure made ahead of it reads: its scope alone sees the array
    const own = d !== list[i] && !atStart() && !list.slice(1, i).some(s => some(s, m => m[0] === '=>' && some(m, q => q.includes(target), REFS_THROUGH_ARROWS)))
    filledSites.set(d[2], { walk: walking, scope: startLoop(next)?.name ?? current ?? MODULE, target, count: d[2][2], stores, own, start: atStart(), guarded: tries > 0 })
    for (const s of stores) fillStores.add(s[1])
  }
  /** Whether somebody may meet the array of such a construction before its loop has filled it, by the settled kinds;
   *  null where that is for the order of the start's statements to say (initOrderOf). */
  const fillMet = ({ scope, target, count, stores, own, start, guarded }) => {
    const was = current
    current = scope === MODULE ? null : scope
    const n = typeof count === 'string' ? keyOf(count) : null
    // (a count is a Number: a string or a BigInt is the one element of an array the loop makes longer)
    const counts = typeof count !== 'string' || ints.has(count) || n !== null && ((kinds[n] ?? K.NONE) & TAGS & ~NULL_BITS & ~bitOf(K.NUMBER)) === 0
    const quiet = counts && stores.every(s => staysIn(s[2], null))
    current = was
    if (quiet || !counts) return !counts
    // (what the value runs may give the count's name another value)
    if (n !== null && !ints.has(count) && !settled(n) && (fnAssigned.has(n) || outerAssigned.has(n))) return true
    if (own) return false
    const key = typeof target === 'string' && !start ? keyOf(target, scope) : null
    if (key !== null && bindingScope[key] === scope && !guarded && !captured.has(key) && !outerAssigned.has(key)) return false
    return start && !guarded ? null : true
  }
  const arrayCtor = (node, base, n) => {
    const arr = arrayOf(node, K.NONE)
    if (n === 1) {
      const k = ks[base]
      if (hasTag(k, K.NUMBER) && !filledSites.has(node)) raiseHole(arr)
      if ((k & TAGS & ~bitOf(K.NUMBER)) !== 0 || kspread[base]) raiseElem(arr, kspread[base] ? k : k & ~bitOf(K.NUMBER))
    } else for (let i = 0; i < n; i++) raiseElem(arr, ks[base + i])
    return arr
  }
  const arrayOfArgs = (node, base, n) => { const arr = arrayOf(node, K.NONE); for (let i = 0; i < n; i++) raiseElem(arr, ks[base + i]); return arr }
  /** The getters a builtin runs as it reads `name` of its argument of kind `k`. */
  const readBy = (k, name) => { if (accessorAt(name)) member(k, name) }
  let likeNames = null   // the accessors an array-like is read through: `length`, the indices
  const readLike = (k) => { for (const name of likeNames ??= [...accessorNames ?? [], ...accessors ?? []].filter(name => name === 'length' || canonicalNumeric(name))) member(k, name) }
  /** What an array-like of kind `src` answers under an index: an object's fields the indices name, its getters among them, or nothing. */
  const indexedOf = (src) => {
    readLike(src)
    if (tagOf(src) !== K.OBJECT || paramOf(src) === UNKNOWN) return takenFrom(src)
    let k = ABSENT
    for (const sid of shapesOf(paramOf(src))) {
      schemas[sid].forEach((p, i) => { if (typeof p === 'string' && canonicalNumeric(p.endsWith(ACCESSOR_GET) ? p.slice(0, -ACCESSOR_GET.length) : p)) k = merge(k, keyRead(sid, i)) })
      k = merge(k, anySideOf(sid))
    }
    return k
  }
  const arrayFrom = (node, base, n) => {
    const arr = arrayOf(node, K.NONE)
    const src = n > 0 ? ks[base] : K.NONE, cb = n > 1 ? ks[base + 1] : NULLISH
    // (an iterable of the program's own is drained by the runtime, iterDrain: an object here is an array-like)
    const elem = tagOf(src) === K.OBJECT || tagOf(src) === K.HASH ? indexedOf(src) : iterated(node, src)
    if (tagOf(cb) === K.NONE) return arr
    if (tagOf(core(cb)) === K.NONE) { raiseElem(arr, elem); return arr }
    for (let i = 3; i < n; i++) escape(ks[base + i])
    // (the callback's index is below the count, and the numbers it returns are the elements', as `map`'s)
    const b = sp, known = knownClosure(cb)
    pushK(elem); pushK(NUMBER)
    knums[b + 1] = indexNums(arr)
    const r = runCallback(cb, b, n > 2 ? ks[base + 2] : NULLISH)
    raiseElem(arr, r, false, false, false, !hasTag(r, K.NUMBER) ? NR_NONE : known ? callbackNums(paramOf(cb)) : null, known && hasTag(r, K.TYPED) ? callbackShape(paramOf(cb)) : null)
    return arr
  }
  // `JSON.parse` of a string the program holds (a literal, a module const):
  // the parsed value, once per call node; each array in it owns a cell, an
  // object has the registry's shape or none. A reviver rebuilds every value.
  const NO_JSON = {}
  const jsonParsed = new Map()   // `JSON.parse` node → the parsed value, or NO_JSON
  const jsonValueOf = (node) => {
    let v = jsonParsed.get(node)
    if (v === undefined) {
      const a = node[2], s = Array.isArray(a) && a[0] === 'str' ? a[1] : typeof a === 'string' ? constString(a) : null
      const sources = typeof s === 'string' ? [s] : constStrings(a)
      try { v = sources?.length ? sources.map(s => JSON.parse(s)) : NO_JSON } catch { v = NO_JSON }
      jsonParsed.set(node, v)
    }
    return v
  }
  const jsonKind = (v) => {
    if (v === null) return NULLISH
    if (typeof v === 'number') return NUMBER
    if (typeof v === 'string') return STRING
    if (typeof v === 'boolean') return BOOL
    if (Array.isArray(v)) { const arr = arrayOf(v, K.NONE); for (const x of v) raiseElem(arr, jsonKind(x)); return arr }
    const names = Object.keys(v), layout = sidByKey.get(schemaKey(names, null)), sid = layout === undefined ? -1 : objectSite(v, layout)
    if (sid < 0) { for (const name of names) { foreignProp(name); escape(jsonKind(v[name])) } return kind(K.OBJECT) }
    for (const name of names) raiseSlot(sid, schemas[sid].indexOf(name), jsonKind(v[name]))
    return objectKind(v, sid)
  }
  const jsonKinds = new Map()    // `JSON.parse` node → its value's kind, for readers
  const jsonParse = (node, base, n) => {
    if (n !== 1) { escapeArgs(base, n); return ANY }
    const values = jsonValueOf(node)
    let k = values === NO_JSON ? ANY : K.NONE
    if (values !== NO_JSON) for (const v of values) k = merge(k, jsonKind(v))
    jsonKinds.set(node, k)
    return k
  }
  // The arguments of the member call `node` that read its receiver: slot j null for the receiver's
  // own name, a field's name for a read of it (`t.record`), undefined for any other. Null where
  // none reads it, where the receiver is no plain name, or where the name may be assigned while the
  // arguments run (by one of them, or by a call): the object an argument reads is then no longer
  // the one the callee was read from.
  const receiverArgs = (node, n) => {
    if (!node || node[0] !== '()' || typeof node[1][1] !== 'string') return null
    const name = node[1][1], key = keyOf(name)
    if (key === null || callAssigned(key)) return null
    const a = node[2], args = a == null ? [] : Array.isArray(a) && a[0] === ',' ? a.slice(1) : [a]
    let at = null
    for (let j = 0; j < n; j++) {
      const e = args[j]
      if (assignedIn(e).includes(name)) return null
      if (e === name) (at ??= new Array(n))[j] = null
      else if (Array.isArray(e) && e[0] === '.' && e[1] === name && typeof e[2] === 'string') (at ??= new Array(n))[j] = e[2]
    }
    return at
  }
  // The primitives beside a shape answer a member call with their own builtin (a string's
  // `toUpperCase`), and a typed array with its own (a name it does not answer is a call of
  // undefined, which throws): `r`, what the shape answers, with theirs.
  const methodBeside = (r, recv, name, base, n, node) => {
    for (const tag of PRIMITIVE_TAGS) if (hasTag(recv, tag)) r = merge(r, method(kind(tag), name, base, n, node))
    if (hasTag(recv, K.TYPED) && tagOf(core(typedMember(name))) !== K.NONE) r = merge(r, method(kind(K.TYPED), name, base, n, node))
    return r
  }
  const method = (recv, name, base, n, node = null) => {
    const t = tagOf(recv)
    if (name === 'hasOwnProperty' || name === 'propertyIsEnumerable') seeKeys(recv)
    // `f.m(…)` on a function `f` whose property `m` prepare lifted to the
    // function `f$m` (a class's static, a parser's table): that function is
    // called, as the emitter calls it (method-dispatch.js tryFnPropCall),
    // while every store into the property stored it (`holdsLifted`). A
    // property stored anything else calls each closure it holds (below).
    if (node && Array.isArray(node[1]) && typeof node[1][1] === 'string' && funcByName.has(node[1][1])) {
      const lifted = liftedProp(node[1][1], name)
      if (lifted && funcByName.has(lifted) && holdsLifted(recv, name, lifted)) return call(lifted, base, n, node)
    }
    if (t === K.NONE) return K.NONE
    // A member call on a nullish receiver throws before the callee runs: the
    // arguments reach no code.
    if (t === K.NULLISH || t === K.ABSENT) return K.NONE
    // An Object.prototype method on a dictionary, a mixed value or an object
    // of unknown shape sees its arguments and retains nothing, where no such
    // object holds a member of the name (`toString` of a class): that one runs too.
    const ofObject = OBJECT_PROTO_METHODS.has(name), held = hasTag(recv, K.OBJECT) && objectHolds(name)
    if ((t === K.HASH || dictOrObject(recv) || (t === K.OBJECT && paramOf(recv) === UNKNOWN)) && ofObject && !held && !memberMayBeOwn(name) && !mayOwnMember(recv, name))
      return objectProtoResult(recv, name)
    // One of its tests on a value of several kinds answers a truth value whatever the kind
    // (`own( o, k )` called with an object, an array and a string), as the emitter types it.
    if (t === K.ANY && OBJECT_PROTO_TESTS.has(name) && !held && !mayOwnMember(recv, name)) return BOOL
    // A shape set: each member shape's method, joined. The callee is read through the set as a
    // member read reads it: the closures the shapes hold under the name join into one set, the
    // family a query names the call by (query.js calleeOf joins the pairs the solve joined).
    if (t === K.OBJECT && paramOf(recv) !== UNKNOWN && paramOf(recv) >= SET_BASE) {
      member(recv, name)
      // What the call hands of the receiver itself is each shape's own: its closure takes that
      // shape and that shape's field (`t.fn(t, t.record)`), not those of every shape together.
      const own = receiverArgs(node, n)
      let r = K.NONE
      for (const sid of shapesOf(paramOf(recv))) {
        const one = kind(K.OBJECT, sid)
        if (own) for (let j = 0; j < n; j++) if (own[j] !== undefined) ks[base + j] = own[j] === null ? one : member(one, own[j])
        r = merge(r, method(one, name, base, n, node))
      }
      return r
    }
    // `f.m(…)` on a function's own property (a class's statics, a parser's
    // table: closureProps): the closure it holds is called; a property of
    // another kind, or none, is a call of a non-function.
    if (t === K.CLOSURE && closureOwn(recv) && !FUNCTION_MEMBERS.has(name)) {
      const fk = core(closureRead(recv, name))
      if (knownClosure(fk)) return callClosure(paramOf(fk), base, n, node, recv)
      if (tagOf(fk) === K.NONE) return K.NONE
      escapeArgs(base, n)
      return ANY
    }
    // A member access on a nullish receiver throws before the call: the
    // function's receiver is the class alone.
    const classFn = classMember(recv, name)
    if (classFn) {
      const r = callWith(classFn, core(recv), base, n)
      if (!memberMayBeOwn(name)) return r
      // Some object holds its own under the name (`this._tick = fn` on a disposed node, `a.cb = f` from outside the
      // class): this shape's slot, or what was stored beside its slots or a getter installed there answers, says
      // whether one shadows the member here.
      const sid = sidOf(recv), i = schemas[sid].indexOf(name), own = core(merge(i >= 0 ? slots(sid)[i] : besideSlots(sid, name), installedRead(recv, name)))
      if (tagOf(own) === K.NONE) return r
      if (knownClosure(own)) return merge(r, callClosure(paramOf(own), base, n, node, recv))
      escapeArgs(base, n)
      return orAny(r)
    }
    let candidates = merge(ofObject && hasTag(recv, K.OBJECT) ? objectProtoResult(recv, name) : K.NONE, callCandidates(recv, name, base, n))
    // A class that answers the name through a getter: the getter runs, and what it answers is called.
    if (membersByName.has(getterOf(name)) && !(t === K.OBJECT && paramOf(recv) !== UNKNOWN)) {
      const got = core(callCandidates(recv, getterOf(name), 0, 0))
      if (knownClosure(got)) candidates = merge(candidates, callClosure(paramOf(got), base, n, node, recv))
      else if (tagOf(got) !== K.NONE) { escapeArgs(base, n); candidates = orAny(candidates) }
    }
    // A shape beside primitives (`merge`'s mixed cell: a factory's object in a
    // promise's value beside the numbers other promises settle with) calls the
    // closure its shapes hold under the name, as a read of it answers (`member`).
    if (dictOrObject(recv)) {
      // (an iterator among them runs its own method: no slot holds that, and the answer is no node's own)
      for (const sid of shapesInCell(cell(paramOf(recv)))) if (iterFacts(sid)) candidates = merge(candidates, iterMethod(null, sid, name, base, n))
      const fk = member(recv, name)
      if (tagOf(fk) === K.CLOSURE && paramOf(fk) !== UNKNOWN) return methodBeside(merge(candidates, callClosure(paramOf(fk), base, n, node, recv)), recv, name, base, n, node)
      // A typed array's member (`fill`, `subarray`) beside shapes that hold none
      // of the name: called on one of the shapes it throws.
      if (hasTag(recv, K.TYPED) && tagOf(core(mixedMember(recv, name))) === K.NONE) return methodBeside(candidates, recv, name, base, n, node)
    }
    // A proven builtin receiver still permits an own data property to shadow
    // its prototype method. The packed summary does not retain per-instance
    // sidecar values, so decline to ANY rather than assert the builtin result.
    if (builtinReceiverTag(t) && mayCallOwn(recv, name)) {
      // The own closure the summary holds runs (its body is reached, its
      // parameters bound), or the builtin does, on every receiver of the kind
      // that holds none of the name; the result stays unknown, so what the
      // builtin answers (`reverse` its receiver) leaves the summary's sight.
      const own = t === K.ARRAY && paramOf(recv) !== UNKNOWN ? propOf(recv, name) : t === K.CLOSURE && closureOwn(recv) ? core(closureRead(recv, name)) : K.NONE
      if (knownClosure(own)) escape(callClosure(paramOf(own), base, n, node, recv))
      escape(builtinMethod(recv, t, name, base, n, node))
      escapeArgs(base, n)
      return ANY
    }
    // A builtin carries no `@@iterator` or `next` member: `E[Symbol.iterator]()`
    // is `__it_from(E)` (jzify), and a call of the absent member throws (the
    // protocol desugars probe the member before calling it).
    if ((name === '@@iterator' || name === 'next') && t !== K.OBJECT && t !== K.HASH && t !== K.ANY && t !== K.CLOSURE) return K.NONE
    if (t === K.OBJECT && paramOf(recv) !== UNKNOWN) {
      const sid = paramOf(recv), i = schemas[sid].indexOf(name)
      if (iterFacts(sid)) return iterMethod(node, sid, name, base, n)
      if (i >= 0 || runsGetter(sid, name)) {
        const fk = i >= 0 ? slots(sid)[i] : member(recv, name)
        const inherited = deletable.has(sid) && OBJECT_PROTO_METHODS.has(name) ? objectProtoResult(recv, name) : K.NONE
        if (tagOf(fk) === K.CLOSURE && paramOf(fk) !== UNKNOWN) return merge(inherited, callClosure(paramOf(fk), base, n, node, recv))
        // a slot holding nothing yet, or only nullish, is a call that throws
        if (tagOf(core(fk)) === K.NONE) return inherited
        escapeArgs(base, n)
        return orAny(inherited)
      }
      // No slot holds the name. A closure stored beside the fields or behind
      // an accessor sees the arguments; an Object.prototype method sees them
      // and retains none; any other name is a call of undefined, which throws.
      // The closure the summary holds beside the fields runs (its body is
      // reached, its parameters bound): `ns.inner.parse = f` on a literal
      // that declared no `parse`, then `ns.inner.parse(v)`.
      const own = core(besideSlots(sid, name))
      if (memberMayBeOwn(name) || mayOwnMember(recv, name) && tagOf(own) !== K.NONE) {
        if (knownClosure(own)) escape(callClosure(paramOf(own), base, n, node, recv))
        escapeArgs(base, n)
        return ANY
      }
      return OBJECT_PROTO_METHODS.has(name) ? objectProtoResult(recv, name) : K.NONE
    }
    // A member of an object of a shape the summary lost is one of the
    // program's own: a class member of the name (the candidates above) or a
    // closure some shape holds under it (`lostObjectRead`), and the call is
    // the join of theirs; a name no shape holds is a call of undefined, which
    // throws. A name stored on receivers the summary cannot see keeps the
    // escape below.
    if (t === K.OBJECT) {
      const fk = lostObjectRead(name, false)
      if (tagOf(fk) === K.CLOSURE && paramOf(fk) !== UNKNOWN) return merge(candidates, callClosure(paramOf(fk), base, n, node, recv))
      if (tagOf(core(fk)) === K.NONE) return candidates
    }
    // A value of unknown or several kinds may be such an object too (an
    // awaited value: every promise's value slot holds what the host settles):
    // the closure a shape holds under the name runs, and the arguments still
    // reach whatever else the value may be (below).
    if (hasTag(recv, K.OBJECT)) {
      const fk = t === K.ANY ? lostObjectRead(name, false) : K.NONE
      escape(knownClosure(fk) ? merge(candidates, callClosure(paramOf(fk), base, n, node, recv)) : candidates)
    }
    return builtinMethod(recv, t, name, base, n, node)
  }
  /** A call of the builtin `name` of a receiver of kind `held`, tag `t`, present where the method runs: its effects on the receiver and the arguments, and its result. */
  const builtinMethod = (held, t, name, base, n, node) => {
    if (refusesMethod(t, name)) return K.NONE   // (alone as in a union, below: what the call throws on answers nothing and sees no argument)
    const recv = core(held)
    // Explicit receivers reach method closures; lexical arrows ignore them.
    if (t === K.CLOSURE && paramOf(recv) !== UNKNOWN && (name === 'call' || name === 'apply')) {
      if (name === 'call') return callClosure(paramOf(recv), n ? base + 1 : base, n ? n - 1 : 0, node, n ? ks[base] : NULLISH, null)
      const b = sp
      if (n >= 2) { const a = ks[base + 1]; pushK(tagOf(core(a)) === K.NONE ? K.NONE : tagOf(a) === K.OBJECT ? indexedOf(a) : iterated(null, a), true) }
      const r = callClosure(paramOf(recv), b, sp - b, node, n ? ks[base] : NULLISH, null)
      sp = b
      return r
    }
    // `f.bind(t, …)` makes a function calling f with t and these arguments
    // ahead of its own (module/function.js `__bound`): where it goes and who
    // calls it the summary does not follow, so f's callers are unknown.
    if (t === K.CLOSURE && name === 'bind') {
      if (paramOf(recv) !== UNKNOWN) for (const id of membersOf(paramOf(recv))) escapeId(id)
      escapeArgs(base, n)
      return looseFunction()
    }
    if (t === K.TYPED) {
      if (node && name !== 'flatMap' && ARRAY_CALLBACKS.has(name)) return arrayCallback(node, recv, name, base, n)
      if (name === 'set' && n > 0) readLike(ks[base])
      const same = typedMethodKind(name, recv)
      if (same !== null) { if (name === 'sort' || name === 'toSorted') runComparator(recv, base, n); else if (name === 'map' || name === 'filter') escapeArgs(base, n); return same }
      if (name === 'at') return orAbsent(typedElemKind(recv))
      if (name === 'indexOf' || name === 'lastIndexOf') return NUMBER
      if (name === 'includes') return BOOL
      if (name === 'reduce' || name === 'reduceRight') return reduceResult(recv, base, n)
    }
    if (t === K.STRING) {
      // `replace`/`replaceAll` call a function argument the summary does not model.
      escapeArgs(base, n)
      if (name === 'at') return orAbsent(STRING)
      if (name === 'codePointAt') return orAbsent(NUMBER)
      if (STRING_METHODS.has(name)) return STRING
      if (STRING_NUMBER_METHODS.has(name)) return NUMBER
      if (STRING_BOOL_METHODS.has(name)) return BOOL
      if (name === 'split' && node) { const out = arrayOf(node, K.NONE); raiseElem(out, splitsAtGroups(siteArgs(node)[0], n > 0 ? ks[base] : K.NONE) ? join(STRING, NULLISH) : STRING); return out }
    }
    if (t === K.BUFFER && name === 'slice') return kind(K.BUFFER)
    if (t === K.ARRAY) {
      if (name === 'pop' || name === 'shift' || name === 'sort' || name === 'reverse' || name === 'splice' || name === 'copyWithin') invalidateTuple(recv)
      // A push at a module's top level, through a module binding's name, inside
      // counted loops alone, each of exact trips, adds a known number of elements once, at init.
      if (name === 'push') {
        const counted = branch === countedDepth && spreadAt(base, n) === n && exactTrips.every(t => t >= 0) ? exactTrips.reduce((p, t) => p * t, n) : -1
        const via = counted >= 0 && node && Array.isArray(node[1]) && typeof node[1][1] === 'string' && atStart()
          && bindingScope[keyOf(node[1][1]) ?? -1] === MODULE ? node[1][1] : null
        const c = lenCell(recv)
        // through the name a function builds its array in (`ownBuilds`): counted, or the cell open for the round
        const own = via === null && current !== null && node && Array.isArray(node[1]) && typeof node[1][1] === 'string' ? keyOf(node[1][1]) : null
        const site = own !== null && (bindingScope[own] === current || lateOwners.get(own) === current) ? ownBuilds.get(own) : undefined
        const building = site !== undefined && c >= 0 && cells.has(site) && cell(cells.get(site)) === c
        openLen(recv, 'resized by push', via !== null, building)
        if (building) {
          const b = builds.get(c)
          if (counted < 0 || b === null || (b && (b.key !== own || b.filled))) builds.set(c, null)
          else {
            const pushes = b?.pushes ?? new Map(), was = pushes.get(node)
            if (was !== undefined && was !== counted) builds.set(c, null)
            else { pushes.set(node, counted); if (!b) builds.set(c, { key: own, pushes }) }
          }
        }
        if (c >= 0 && via !== null) growAtStart(c, counted, via, node)
      } else if (name === 'unshift') openLen(recv, 'resized by unshift')
      else if (name === 'pop' || name === 'shift' || name === 'splice') shorten(recv, onOpen ? `resized by ${name}` : null)
      if (node && ARRAY_CALLBACKS.has(name)) return arrayCallback(node, recv, name, base, n)
      if (name === 'push' || name === 'unshift') { for (let i = 0; i < n; i++) raiseElem(recv, ks[base + i], false, false, false, kspread[base + i] || !node ? null : storedNums(argAt(node[2], i)), kspread[base + i] || !node || !hasTag(ks[base + i], K.TYPED) ? null : typedShapeOf(current ?? MODULE, argAt(node[2], i))); return NUMBER }
      // The searches compare by strict equality or SameValueZero and keep nothing of their argument.
      if (name === 'indexOf' || name === 'lastIndexOf') return NUMBER
      if (name === 'includes') return BOOL
      if (ARRAY_CALLBACKS.has(name)) { escapeArgs(base, n); escape(recv); return name === 'findIndex' || name === 'findLastIndex' ? NUMBER : name === 'some' || name === 'every' ? BOOL : name === 'forEach' ? NULLISH : ANY }
      if (name === 'pop' || name === 'shift' || name === 'at') { escapeArgs(base, n); return orAbsent(elemOf(recv)) }
      if (name === 'reverse' || name === 'sort') { if (name === 'sort') runComparator(recv, base, n); return recv }
      if (name === 'slice') {
        // A fresh copy of the elements from the start: its own cell, whose
        // elements are the row's positions from a literal start (the receiver's
        // row would place the copy's first element at the receiver's).
        escapeArgs(base, n)
        if (node == null) return recv
        const a = args(node[2]), start = !a.length ? 0 : Array.isArray(a[0]) && a[0][0] == null && Number.isInteger(a[0][1]) && a[0][1] >= 0 ? a[0][1] : null
        const row = paramOf(recv) === UNKNOWN ? null : tuples.get(cellRead(paramOf(recv)))
        let k = K.NONE
        if (row && start !== null) { for (let i = start; i < row.length; i++) k = merge(k, row[i]) } else k = elemOf(recv)
        return arrayOf(node, k)
      }
      if (name === 'fill') {
        for (let i = 0; i < n; i++) raiseElem(recv, ks[base + i], false, false, false, i > 0 || !hasTag(ks[base], K.NUMBER) ? NR_NONE : kspread[base] || !node ? null : numRangeOf(argAt(node[2], 0)))
        // (`fill()` stores undefined in every cell)
        if (n === 0) raiseElem(recv, NULLISH)
        // (a construction of a count filled whole raised no hole: filledSites)
        return recv
      }
      if (name === 'reduce' || name === 'reduceRight') return reduceResult(recv, base, n)
      // A copy of the receiver's elements and the arguments' (an array argument spreads its elements).
      if (name === 'concat' && node) {
        const out = arrayOf(node, K.NONE)
        raiseElem(out, elemOf(recv))
        for (let i = 0; i < n; i++) raiseElem(out, flatElems(ks[base + i], 1))
        return out
      }
      // `splice(start, count, ...items)` stores the items (any argument from a
      // spread on may be one) and removes elements into a fresh array;
      // `toSpliced` copies instead. `with(i, v)` copies with v; `toSorted`,
      // `toReversed` and `flat` copy the elements (a flattened element's own);
      // `copyWithin` moves elements within the receiver.
      if ((name === 'splice' || name === 'toSpliced') && node) {
        const out = arrayOf(node, K.NONE)
        raiseElem(out, elemOf(recv))
        for (let i = Math.min(2, spreadAt(base, n)); i < n; i++) raiseElem(name === 'splice' ? recv : out, ks[base + i])
        return out
      }
      if (name === 'with' && node) { const out = arrayOf(node, K.NONE); raiseElem(out, elemOf(recv)); raiseElem(out, argumentAt(base, n, 1)); return out }
      if ((name === 'toSorted' || name === 'toReversed' || name === 'toSpliced' || name === 'flat') && node) {
        if (name === 'toSorted') runComparator(recv, base, n)
        const out = arrayOf(node, K.NONE), e = elemOf(recv)
        raiseElem(out, name === 'flat' ? flatElems(e, flatDepth(args(node[2])[0])) : e)
        return out
      }
      if (name === 'copyWithin') return recv
      if (name === 'join') return STRING
      // (a method of Object.prototype no store of the program gives an own member of the name, whoever has the array)
      if (OBJECT_PROTO_METHODS.has(name) && !builtinReceiverMayHaveOwn(t, name)) return builtinMethodResult(recv, name)
      // Any other name is a property beside the elements (a closure stored
      // there is called), an Object.prototype method, or undefined, whose
      // call throws: none reaches the elements.
      if (paramOf(recv) !== UNKNOWN && !ARRAY_METHODS.has(name) && !hostArrays.has(cellRead(paramOf(recv)))) {
        const fk = propOf(recv, name)
        if (tagOf(fk) === K.CLOSURE && paramOf(fk) !== UNKNOWN) return callClosure(paramOf(fk), base, n, node)
        if (tagOf(core(fk)) === K.NONE) return OBJECT_PROTO_METHODS.has(name) ? builtinMethodResult(recv, name) : K.NONE
        escapeArgs(base, n)
        return ANY
      }
    }
    if (t === K.MAP) {
      if (name === 'set') { raiseKey(recv, argumentAt(base, n, 0)); raiseElem(recv, argumentAt(base, n, 1)); return recv }
      if (name === 'get') return orAbsent(elemOf(recv))
      if (name === 'has' || name === 'delete') return BOOL
      if (name === 'clear') return NULLISH
      // Enumeration hands out the keys and values: a materialized array of them, or a callback's arguments.
      if (name === 'keys' || name === 'values' || name === 'entries') {
        if (!node) { escape(keysOf(recv)); escape(elemOf(recv)); return kind(K.ARRAY) }
        const out = arrayOf(node, K.NONE)
        if (name === 'keys') raiseElem(out, keysOf(recv))
        else if (name === 'values') raiseElem(out, elemOf(recv))
        else { const pair = tuplePair(node, keysOf(recv), elemOf(recv)); raiseElem(out, pair) }
        return out
      }
      if (name === 'forEach') {
        const b = sp
        pushK(elemOf(recv)); pushK(keysOf(recv)); pushK(recv)
        runCallback(argumentAt(base, n, 0), b, n > 1 ? ks[base + 1] : NULLISH)
        return NULLISH
      }
    }
    if (t === K.SET) {
      // Membership tests compare by SameValueZero and keep nothing.
      if (name === 'add') { raiseElem(recv, argumentAt(base, n, 0)); return recv }
      if (name === 'has' || name === 'delete') return BOOL
      if (name === 'clear') return NULLISH
      if (name === 'values' || name === 'keys' || name === 'entries') {
        if (!node) { escape(elemOf(recv)); return kind(K.ARRAY) }
        const out = arrayOf(node, K.NONE)
        if (name === 'entries') { const pair = tuplePair(node, elemOf(recv), elemOf(recv)); raiseElem(out, pair) }
        else raiseElem(out, elemOf(recv))
        return out
      }
      if (name === 'forEach') {
        const b = sp
        pushK(elemOf(recv)); pushK(elemOf(recv)); pushK(recv)
        runCallback(argumentAt(base, n, 0), b, n > 1 ? ks[base + 1] : NULLISH)
        return NULLISH
      }
    }
    // a name no prototype of a typed array answers, and no store has put on one: a call of undefined, which throws
    if (t === K.TYPED && !TYPED_MEMBERS.has(name) && !isArrayIndexKey(name) && !canonicalNumeric(name) && tagOf(core(typedPropsOf(recv))) === K.NONE) return K.NONE
    // A union of builtin kinds (a parser's token or node, STRING|ARRAY): each
    // kind's own method, joined. A primitive owns no member, so a name its
    // prototypes lack is, where an array or a typed array answers it, a call
    // of undefined there (it throws and adds nothing); an array or a typed
    // array may own any name, as its own case decides.
    if (builtinUnion(recv)) {
      let r = K.NONE, open = false
      for (const tag of UNION_TAGS) {
        const part = unionPart(recv, tag, name)
        if (part === ANY) { open = true; break }
        if (part !== K.NONE) r = merge(r, method(part, name, base, n, node))
      }
      if (!open) return r
    }
    // An argument the summary hands to code it cannot see loses its schema
    // (`escape`); a store through that code reaches it as a lost schema.
    escapeArgs(base, n)
    if (t === K.OBJECT || t === K.HASH || t === K.ANY || t === K.ARRAY) escapeReceiver(recv)
    return builtinMethodResult(recv, name)
  }
  const literalKind = (v) => v == null ? NULLISH : typeof v === 'number' ? NUMBER : typeof v === 'string' ? STRING : typeof v === 'boolean' ? BOOL : typeof v === 'bigint' ? BIGINT : ANY
  // The receiver of a member access: a function's property (`parse.enter`, a
  // namespace) reads or stores on the function object and calls nothing, so
  // the function does not escape by it.
  // A function named as a receiver (`f.prop`, `f.m(…)`) keeps its identity: its
  // own properties (closureProps) are read and stored through it.
  const receiver = (n) => typeof n === 'string' && funcByName.has(n) && keyOf(n) === null ? kind(K.CLOSURE, namedClosure(n)) : expr(n)

  // A static object literal's shape is structural: its schema (or the
  // registry's silence) is looked up once per node. A literal with a spread
  // or a computed key is shaped by its sources, each round.
  const NO_SID = -1, DYNAMIC_LITERAL = -2
  const EMPTY_PROTO = ['{}']
  const literalSids = new Map()   // `{}` node → sid, NO_SID (its own shape, unregistered) or DYNAMIC_LITERAL
  const unnamed = new Map()       // schema key → the names of a spread's layout no literal registers
  const literalSid = (n) => {
    let sid = literalSids.get(n)
    if (sid === undefined) {
      const names = []
      let brand = null
      sid = NO_SID
      for (let i = 1; i < n.length; i++) {
        const p = n[i]
        const key = typeof p === 'string' ? p : Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string' ? p[1] : null
        if (key === null) { sid = DYNAMIC_LITERAL; break }
        if (isBrand(key)) brand = key; else if (!names.includes(key)) names.push(key)
      }
      if (sid === NO_SID) sid = sidByKey.get(schemaKey(names, brand)) ?? NO_SID
      literalSids.set(n, sid)
    }
    return sid
  }
  // A layout's own properties as a spread copies them: an object literal's
  // accessor is the one data key it defines, its value the getter's, and a
  // hidden slot is none (ast.js layoutView).
  const viewOf = (sid) => layoutView(schemas[sid], accessors, hiddenOf?.[layouts[sid]])
  // The layouts a spread recasts, its copy no clone of the slots: one with a
  // view, and a class's, whose copy is a plain object of the instance's fields.
  const recast = new Set()
  for (let sid = 0; sid < layoutCount; sid++) if (viewOf(sid) || brandOf(sid)) recast.add(sid)
  const ownEntries = (sid) => {
    escapeMixedOf(sid)   // its values leave through a copy the reads above do not guard
    // Flat key/kind pairs keep the complete value snapshot without allocating
    // a tuple and a flatMap wrapper for every field on every solver round.
    const entries = [], view = viewOf(sid)
    if (view) { for (const e of view) if (!isBrand(e.key)) entries.push(e.key, e.kind === ENUM_DATA ? slots(sid)[e.slot] : member(kind(K.OBJECT, sid), e.key)) }
    else for (let j = 0; j < schemas[sid].length; j++) { const key = schemas[sid][j]; if (!isBrand(key)) entries.push(key, slots(sid)[j]) }
    return entries
  }
  // A deep copy invokes getters in every reachable value before cloning it.
  // Follow settled cell/shape identities once, just as the copy's cycle map does.
  const cloneReads = (k, seen) => {
    k = canon(core(k))
    if (seen.has(k)) return
    seen.add(k)
    copyFields(k)
    if (tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN) {
      for (const sid of shapesOf(paramOf(k))) {
        meet(SITE, sid)
        const entries = ownEntries(sid)
        for (let i = 1; i < entries.length; i += 2) cloneReads(entries[i], seen)
        for (const v of sideProps.get(sid)?.values() ?? []) cloneReads(v, seen)
        cloneReads(sideWild.get(sid) ?? K.NONE, seen)
      }
    } else if (celled(k)) {
      cloneReads(elemOf(k), seen)
      if (tagOf(k) === K.MAP) cloneReads(keysOf(k), seen)
      if (hasTag(k, K.ARRAY) || hasTag(k, K.HASH)) {
        const c = cellRead(paramOf(k))
        for (const v of cellProps.get(c)?.values() ?? []) cloneReads(v, seen)
        cloneReads(cellWild.get(c) ?? K.NONE, seen)
      }
      for (const sid of shapesInCell(cell(paramOf(k)))) cloneReads(kind(K.OBJECT, sid), seen)
    } else if (hasTag(k, K.OBJECT)) escapeLostFields()
  }
  // The shapes a deep reader meets (deepRead), along the kinds a value holds,
  // each cell and shape once. An object of no shape the summary names is a
  // lost one's, which the readers of the facts count already.
  const readDeep = (k, seen) => {
    k = canon(core(k))
    if (seen.has(k)) return
    seen.add(k)
    if (tagOf(k) === K.OBJECT && paramOf(k) !== UNKNOWN) {
      for (const sid of shapesOf(paramOf(k))) {
        deepRead.add(sid); meet(SITE, sid)
        for (let i = 0; i < schemas[sid].length; i++) readDeep(keyRead(sid, i), seen)
        for (const v of sideProps.get(sid)?.values() ?? []) readDeep(v, seen)
        readDeep(sideWild.get(sid) ?? K.NONE, seen)
      }
    } else if (celled(k)) {
      const c = cellRead(paramOf(k))
      readDeep(elems[c] ?? K.NONE, seen)
      if (tagOf(k) === K.MAP) readDeep(mapKeys.get(c) ?? K.NONE, seen)
      for (const v of cellProps.get(c)?.values() ?? []) readDeep(v, seen)
      readDeep(cellWild.get(c) ?? K.NONE, seen)
      for (const sid of shapesInCell(c)) readDeep(kind(K.OBJECT, sid), seen)
    }
  }
  // A lone source the copy of which is no clone of its representation: an
  // object one layout of which a spread recasts, any such layout where the
  // source's is lost.
  const recasts = (source) => tagOf(source) === K.OBJECT &&
    (paramOf(source) === UNKNOWN ? recast.size > 0 : shapesOf(paramOf(source)).some(sid => recast.has(layouts[sid])))
  /** A literal with a spread or a computed key, walked by its sources. */
  const dynamicLiteral = (n) => {
    // The single-source lowering clones its runtime representation. A clone
    // may share conservative content facts without sharing runtime storage;
    // a source a spread recasts copies what it enumerates instead (below).
    if (n.length === 2 && n[1]?.[0] === '...' && !spreadExclusions(n[1])) {
      const source = spreadSource(n[1]), t = tagOf(source)
      copyFields(source)
      if (t === K.NONE) return K.NONE
      if (!emptySpreadKind(source) && !recasts(source)) return !isNullable(source) && (t === K.OBJECT || t === K.HASH) ? source : cellOf(n, K.HASH, takenFrom(source))
    }
    const writes = [], names = [], init = definite.get(n)
    let brand = null, dynamic = false, pending = false, wildKind = K.NONE
    const add = (name, value) => { if (!names.includes(name)) names.push(name); writes.push(name, value) }
    for (let i = 1; i < n.length; i++) {
      const p = n[i]
      if (Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string') {
        if (isBrand(p[1])) makesClass(brand = p[1])
        else add(p[1], init?.has(p[1]) && isNullishLit(p[2]) ? K.NONE : expr(p[2]))
      } else if (typeof p === 'string') add(p, expr(p))
      else if (Array.isArray(p) && p[0] === '...') {
        const source = spreadSource(p), ids = tagOf(source) === K.OBJECT && paramOf(source) !== UNKNOWN ? shapesOf(paramOf(source)) : [], sourceSid = ids[0]
        // the copy holds the keys the source has (a lone source's copy is its kind: its readers mark it)
        seeKeys(source)
        copyFields(source)
        // An object rest skips the keys its pattern named; one known only at
        // run time leaves the copy a dictionary (module/object.js mergeSpreadNames).
        const skip = spreadExclusions(p)
        if (skip) for (const e of skip.exprs) expr(e)
        const put = (name, value) => { if (!skip?.names.includes(name)) add(name, value) }
        // An unsolved source is not an open dictionary. Still visit every
        // initializer, but defer the layout instead of irreversibly escaping
        // its known sibling values during an early solver round.
        if (tagOf(source) === K.NONE) { pending = true; continue }
        // A primitive with no own keys cannot open the result's layout.
        if (emptySpreadKind(source)) continue
        // A dictionary source fills a dictionary: its named entries, its
        // entries under unknown names, and the fields of the shapes it carries.
        if (p[1]?.[0] !== '&&' && !isNullable(source) && isDict(source) && !cellLostObject.has(cellRead(paramOf(source)))) {
          const c = cell(paramOf(source))
          dynamic = true
          if (keyedCells.has(c)) { for (const [name, k] of cellProps.get(c) ?? []) put(name, k); wildKind = merge(wildKind, cellWild.get(c) ?? K.NONE) }
          else wildKind = merge(wildKind, elemOf(source))
          // a typed array beside them spreads its elements and its own properties
          if (hasTag(source, K.TYPED)) wildKind = merge(wildKind, merge(typedElemKind(kind(K.TYPED)), typedPropsOf(kind(K.TYPED))))
          for (const sid of shapesInCell(c)) { meet(SITE, sid); if (openSchemas.has(sid) || lostSchema(sid)) { wildKind = merge(wildKind, takenFrom(kind(K.OBJECT, sid))); continue } const entries = ownEntries(sid); for (let j = 0; j < entries.length; j += 2) put(entries[j], entries[j + 1]) }
          continue
        }
        // Conditional insertion uses a dictionary even when every present
        // source has one schema: an absent key differs from an undefined slot.
        // A lost shape may hold anything under any name; an open shape's side
        // entries are known by name. A nullish source spreads nothing.
        if (p[1]?.[0] === '&&' || !ids.length || ids.some(sid => lostSchema(sid) || !schemas[sid])) {
          escape(source)
          dynamic = true; wildKind = merge(wildKind, takenFrom(source))
          continue
        }
        if (isNullable(source) || ids.some(sid => { meet(SITE, sid); return openSchemas.has(sid) || deletable.has(sid) || deletesAny() && lostSchema(sid) })) {
          dynamic = true
          for (const sid of ids) {
            const entries = ownEntries(sid); for (let j = 0; j < entries.length; j += 2) put(entries[j], entries[j + 1])
            for (const [name, k] of sideProps.get(sid) ?? []) put(name, k)
            if (sideWild.has(sid)) wildKind = merge(wildKind, sideWild.get(sid))
          }
          continue
        }
        // Sources of different layouts fill a dictionary: the entry under a
        // name is what the sources holding it store, absent for the others.
        if (ids.some(sid => layouts[sid] !== layouts[sourceSid]) || skip?.exprs.length) {
          dynamic = true
          const own = ids.map(sid => { const entries = ownEntries(sid), m = new Map(); for (let j = 0; j < entries.length; j += 2) m.set(entries[j], entries[j + 1]); return m })
          const keys = new Set(); for (const m of own) for (const key of m.keys()) keys.add(key)
          for (const key of keys) { let value = K.NONE; for (const m of own) value = merge(value, m.has(key) ? m.get(key) : ABSENT); put(key, value) }
          continue
        }
        const own = ids.map(ownEntries)
        for (let j = 0; j < own[0].length; j += 2) { let value = K.NONE; for (const entries of own) value = merge(value, entries[j + 1]); put(own[0][j], value) }
      } else {
        if (Array.isArray(p)) for (let j = 1; j < p.length; j++) escape(expr(p[j]))
        dynamic = true; wildKind = orAny(wildKind)
      }
    }
    // An unresolved key/spread changes storage, not evaluation: later
    // initializers still run, and their callbacks can escape through the dict.
    if (pending && !dynamic) return K.NONE
    if (dynamic) {
      // A keyed dictionary: each named entry keeps its kind; an unknown key
      // or an unresolved source may put anything under any name.
      const k = cellOf(n, K.HASH, K.NONE)
      if (paramOf(k) === UNKNOWN) { for (let i = 1; i < writes.length; i += 2) escape(writes[i]); return k }
      const c = cell(paramOf(k))
      if (!keyedCells.has(c)) { keyedCells.add(c); move(CELL, c) }
      for (let i = 0; i < writes.length; i += 2) raiseProp(k, writes[i], writes[i + 1])
      if (wildKind !== K.NONE) { markWild(k, wildKind); raiseWild(k, wildKind) }
      return k
    }
    const key = schemaKey(names, brand)
    let layout = sidByKey.get(key)
    if (layout === undefined && !brand) {
      const props = canonicalKeyOrder(names)
      unnamed.set(key, props)
      if (discover && layoutCount === roomEnd) crowded = true
      if (discover && schemas.length < SET_BASE) {
        // (past the room it stands among the sites, for this solve alone: its moves find what else there is to name)
        if (crowded) { layout = schemas.length; schemas.push(props); layouts.push(layout) }
        else { layout = layoutCount++; schemas[layout] = props; layouts[layout] = layout; queryFacts.layoutCount = layoutCount }
        sidByKey.set(key, layout)
        if (viewOf(layout)) recast.add(layout)
        for (let i = 0; i < props.length; i++) {
          let entries = byProp.get(props[i])
          if (!entries) { byProp.set(props[i], entries = []); if (readByAnyKey(props[i])) escapeLostReads(props[i]) }
          entries.push([layout, i])
        }
        changed = true
      }
    }
    const sid = layout === undefined ? -1 : objectSite(n, layout)
    if (sid < 0) {
      // A layout no literal names (its sources' shapes known here only): the
      // compile names it for the next summary (compile/index.js), the layout
      // the emitter builds (module/object.js mergeSpreadNames).
      for (let i = 1; i < writes.length; i += 2) escape(writes[i])
      // A spread's representation still depends on its sources.
      return kind(K.OBJECT) | bitOf(K.HASH)
    }
    for (let i = 0; i < writes.length; i += 2) raiseSlot(sid, schemas[sid].indexOf(writes[i]), writes[i + 1])
    copiedSchemas.add(sid)
    return objectKind(n, sid)
  }
  /** A static literal: each value into its slot, or escaped when the registry has not named the shape. */
  const staticLiteral = (n, sid) => {
    sid = objectSite(n, sid)
    const init = definite.get(n)
    for (let i = 1; i < n.length; i++) {
      const p = n[i]
      let name, value
      if (typeof p === 'string') { name = p; value = expr(p) }
      else { if (isBrand(p[1])) { makesClass(p[1]); continue } name = p[1]; value = init?.has(p[1]) && isNullishLit(p[2]) ? K.NONE : expr(p[2]) }
      if (sid === NO_SID) { foreignProp(name); escape(value) } else raiseSlot(sid, schemas[sid].indexOf(name), value, hasTag(value, K.TYPED) ? typedShapeOf(current ?? MODULE, typeof p === 'string' ? p : p[2]) : null, typeof p !== 'string' ? storedLiteral(p[2]) : null)
    }
    // A static literal has its own shape even when the registry has not named it.
    if (sid === NO_SID) return kind(K.OBJECT)
    // A binding's schema may hold fields the program adds later (`let st = {}`,
    // then `st.history = []`): the literal leaves them undefined until then.
    if (schemas[sid].length > n.length - 1) {
      const named = new Set()
      for (let i = 1; i < n.length; i++) named.add(typeof n[i] === 'string' ? n[i] : n[i][1])
      schemas[sid].forEach((name, i) => { if (!named.has(name)) raiseSlot(sid, i, ABSENT) })
    }
    return objectKind(n, sid)
  }
  /** A member read `recv.prop` (`op`: `.` or `?.`). */
  // A field of an object of a shape the summary lost, one of the registered
  // shapes: the join of every shape's slot of that name, absent where a shape
  // lacks it, and whatever a store through a receiver of unknown shape put
  // under the name. A class member or accessor of the name, or a shape the
  // registry never named, keeps the read unknown.
  const lostObjectRead = (prop, members = true) => {
    if (openMembers || anyones(prop) || (members && (membersByName.has(prop) || membersByName.has(getterOf(prop))))) { escapeLostReads(prop); return ANY }
    meet(UNDER, nameNo(prop)); meet(WORLD, ASIDE); meet(WORLD, canonicalNumeric(prop) ? INDEXED : WILD)
    let k = merge(ABSENT, merge(wildProps.get(prop) ?? K.NONE, sideByProp.get(prop) ?? K.NONE))
    k = merge(k, merge(wildStore.beside, canonicalNumeric(prop) ? wildStore.indexed : wildStore.values))
    for (const [sid, i] of byProp.get(prop) ?? NO_SLOTS) { k = merge(k, slots(sid)[i]); for (const a of (mixedSlots.get(sid) ?? NO_MIX).get(i) ?? NO_ARRAYS) escape(a) }
    for (const sides of mixedSides.values()) for (const a of sides.get(prop) ?? NO_ARRAYS) escape(a)
    return k
  }
  // A read that answers with no kind a later use can follow: the value a lost
  // shape holds under the name is used where the summary cannot see (the
  // escape `loseShape` spares a name `lostObjectRead` answers).
  const lostReads = new Set()   // the names so read: what is put under one later goes as it comes (raiseSlot, raiseSide, loseShape)
  const escapeLostReads = (prop) => {
    if (isPrivate(prop) || lostReads.has(prop)) return
    lostReads.add(prop)
    for (const [sid, i] of byProp.get(prop) ?? NO_SLOTS) if (opaqueSchemas.has(sid) || hostSchemas.has(sid)) { escape(slotRow(sid)[i]); for (const a of (mixedSlots.get(sid) ?? NO_MIX).get(i) ?? NO_ARRAYS) escape(a) }
    for (const sides of mixedSides.values()) for (const a of sides.get(prop) ?? NO_ARRAYS) escape(a)
    escape(sideByProp.get(prop) ?? K.NONE)
  }
  // Number keys expose only canonical Number property names (including NaN
  // and Infinity, but not "-0") and their getters. Other keys can expose
  // every lost field.
  let lostFieldsRead = 0   // 1 the Numbers' names, 2 every name
  const readByAnyKey = (prop) => lostFieldsRead === 2 || lostFieldsRead === 1 && canonicalNumeric(prop)
  // (told once, of the names there are: a layout a walk comes upon later brings its own, dynamicLiteral)
  const escapeLostFields = (numeric = false) => {
    if (lostFieldsRead >= (numeric ? 1 : 2)) return
    lostFieldsRead = numeric ? 1 : 2
    for (const prop of byProp.keys()) if (readByAnyKey(prop)) escapeLostReads(prop)
  }
  // A mixed value's dictionary entry of the name, and each of its shapes'
  // members of it (the primitives and the typed array beside them read apart).
  const mixedMember = (recv, prop) => {
    const c = cellRead(paramOf(recv))
    let k = orAbsent(hashPropOf(recv, prop))
    if (cellLostObject.has(c)) k = merge(k, lostObjectRead(prop))
    for (const sid of shapesInCell(c)) k = merge(k, member(kind(K.OBJECT, sid), prop))
    return k
  }
  // A typed array's member of a name, its element kind unknown (a mixed
  // value's typed array): a name its prototypes answer reads as such a typed
  // array reads it; any other is an own property, which the typed property
  // cells hold, or undefined.
  const typedMember = (prop) => TYPED_MEMBERS.has(prop) || isArrayIndexKey(prop) || canonicalNumeric(prop)
    ? member(kind(K.TYPED), prop) : orAbsent(typedPropsOf(kind(K.TYPED)))
  // What the accessor installed on an object of the site under the name (`halfBeside`) answers a read, NONE where none is;
  // and its run by a store.
  const installedRead = (recv, prop) => {
    const g = core(halfBeside(paramOf(recv), getterOf(prop)))   // (undefined where a class of a member of another kind emptied it)
    return tagOf(g) === K.NONE ? K.NONE : knownClosure(g) ? callClosure(paramOf(g), sp, 0, null, recv) : ANY
  }
  const installedStore = (sid, prop, v) => {
    const s = core(halfBeside(sid, setterOf(prop))), b = sp
    if (tagOf(s) === K.NONE) return
    pushK(v)
    if (knownClosure(s)) callClosure(paramOf(s), b, 1, null, kind(K.OBJECT, sid))
    else escape(v)
    sp = b
  }
  // What an object of one site answers under the name, any accessor installed on it apart.
  const memberOfShape = (recv, prop) => {
    if (iterFacts(paramOf(recv))) return ITER_RECORD_KEYS.includes(prop) ? looseFunction() : NULLISH
    const i = schemas[paramOf(recv)].indexOf(prop)
    // a slot under a member's name reads as its value, or as the member bound where it holds none
    const shadowed = i >= 0 ? classMember(recv, prop) : null
    if (shadowed) return shadowedBy(slots(paramOf(recv))[i], callWith(binderOf(shadowed), core(recv)))
    if (i >= 0) {
      // (a slot under a getter's name: what the instance holds there, or what the class's getter answers where it holds nothing)
      const own = mixedReadIn(mixedSlots.get(paramOf(recv)) ?? NO_MIX, i, slots(paramOf(recv))[i]), got = classMember(recv, getterOf(prop))
      return got ? merge(own, callWith(got, core(recv))) : own
    }
    const gi = schemas[paramOf(recv)].indexOf(getterOf(prop))
    if (gi >= 0) {
      const slot = slots(paramOf(recv))[gi], g = core(slot)
      const value = knownClosure(g) ? callClosure(paramOf(g), sp, 0, null, recv) : tagOf(g) === K.NONE ? K.NONE : ANY
      // Deletion may expose a later data property. Still reach the getter
      // and its returned closures on paths where the accessor survives.
      if (deletable.has(paramOf(recv))) { escape(value); return ANY }
      // (where a deriving class emptied it for a member of another kind, that answers)
      return g === slot ? value : merge(value, besideShape(recv, prop))
    }
    // a class's getter, or a method read as a value: bound by its binder
    const getter = classMember(recv, getterOf(prop))
    if (getter) return memberResult(recv, prop, callWith(getter, core(recv)))
    const fn = classMember(recv, prop)
    if (fn) return memberResult(recv, prop, callWith(binderOf(fn), core(recv)))
    return besideShape(recv, prop)
  }
  // What an object of one site answers for a name none of its slots and none of its class's members has.
  const besideShape = (recv, prop) => {
    // A shape the summary follows holds outside its slots only what was
    // stored beside them through this shape: a receiver of unknown shape is
    // an instance of a lost shape or a foreign object, never of this one. A
    // lost shape holds besides what such a receiver stored: anything under
    // a name the program stores by, the values of its computed-key stores,
    // and under any name what code the summary cannot see put there (an
    // `Object.assign` from a host value: `sideWild`, escapeObject).
    const side = merge(NULLISH, mixedReadIn(mixedSides.get(paramOf(recv)) ?? NO_MIX, prop, sideOf(paramOf(recv), prop)))
    if (!lostSchema(paramOf(recv))) return side
    meet(WORLD, canonicalNumeric(prop) ? INDEXED : WILD)
    // (in the open model one that lacks the name reads its prototype's: linking one is a define, which loses the shape)
    return openMembers || memberMayBeOwn(prop) ? orAny(side) : merge(side, canonicalNumeric(prop) ? wildStore.indexed : wildStore.values)
  }
  const member = (recv, prop) => {
    if (hasTag(recv, K.MAP) && MAP_METHODS.has(prop) || hasTag(recv, K.SET) && SET_METHODS.has(prop)) loosen()
    const t = tagOf(recv)
    // A read through a nullish receiver throws.
    if (t === K.NONE || t === K.NULLISH || t === K.ABSENT) return K.NONE
    if (t === K.OBJECT && paramOf(recv) !== UNKNOWN && paramOf(recv) >= SET_BASE) {
      let r = K.NONE
      for (const sid of shapesOf(paramOf(recv))) r = merge(r, member(kind(K.OBJECT, sid), prop))
      return r
    }
    if (t === K.OBJECT && paramOf(recv) !== UNKNOWN) return merge(memberOfShape(recv, prop), installedRead(recv, prop))
    if (unknownReceiver(recv)) {
      callCandidates(recv, getterOf(prop), 0, 0)
      // (the read answers no closure the summary follows: the member's bound form escapes with it)
      if (!prop.endsWith(ACCESSOR_GET) && !prop.endsWith(ACCESSOR_SET)) for (const fn of membersByName.get(prop) ?? NO_MEMBERS) { const self = familyOf(fn, prop, recv); if (self !== null) escape(callWith(binderOf(fn), self)) }
    }
    if (dictOrObject(recv)) {
      let k = mixedMember(recv, prop)
      for (const tag of PRIMITIVE_TAGS) if (hasTag(recv, tag)) k = merge(k, member(kind(tag), prop))
      if (hasTag(recv, K.TYPED)) k = merge(k, typedMember(prop))
      return k
    }
    if (primArray(recv)) {
      let k = member(arrayPart(recv), prop)
      for (const tag of PRIMITIVE_TAGS) if (hasTag(recv, tag)) k = merge(k, member(kind(tag), prop))
      return k
    }
    if (t === K.OBJECT) return lostObjectRead(prop)
    // A value of several kinds may be an object of a shape the join lost: a
    // lost shape's value of the name read through it leaves the summary.
    if (t === K.ANY && hasTag(recv, K.OBJECT)) escapeLostReads(prop)
    if (t === K.HASH) return orAbsent(hashPropOf(recv, prop))
    if (isCount(prop, recv)) return NUMBER
    if (prop === 'buffer' && t === K.TYPED) return kind(K.BUFFER)
    if (t === K.ARRAY && paramOf(recv) !== UNKNOWN && !ARRAY_METHODS.has(prop)) return orAbsent(propOf(recv, prop))
    // A primitive holds no own property: a name outside its prototypes reads undefined.
    if (primitiveLacks(t, prop)) return ABSENT
    if (t === K.CLOSURE && closureOwn(recv) && !FUNCTION_MEMBERS.has(prop)) return closureRead(recv, prop)
    // The prototype of a class held as a value, where the program stores none: an empty object the read makes
    // (module/core.js `.closure:prototype`), or nothing where the run alone knows the value for a function.
    if (t === K.CLOSURE && prop === 'prototype' && !mayOwnMember(recv, prop) && literalSid(EMPTY_PROTO) !== NO_SID) return orAbsent(staticLiteral(EMPTY_PROTO, literalSid(EMPTY_PROTO)))
    // A function's `call`, `apply` and `bind` are Function.prototype's
    // (module/function.js protoMember): functions, a call of which with this
    // function as its receiver calls it with arguments the summary does not follow.
    if (t === K.CLOSURE && (prop === 'call' || prop === 'apply' || prop === 'bind') && !memberMayBeOwn(prop)) {
      if (paramOf(recv) !== UNKNOWN) for (const id of membersOf(paramOf(recv))) escapeId(id)
      return looseFunction()
    }
    return ANY
  }
  // The joined kind of a mixed binding, read where its value is retained:
  // the arrays it mixes escape (a store through the join reaches them). A
  // test of the binding (mask 0, below) retains nothing.
  // A declaration or assignment reading a mixed field (`let mem = p.memory`)
  // takes the field's candidates as the binding's straight-line fact instead
  // (a later test refines them); the binding is then mixed itself.
  let testing = 0, memberNode = null, mixedTarget = null, mixedFound = null, mixedCopy = null
  const mixedReadIn = (table, key, k) => {
    if (testing || hasTag(k, K.ARRAY) && paramOf(k) !== UNKNOWN || !hasTag(k, K.ARRAY)) return k
    const arrays = table.get(key)
    if (!arrays) return k
    if (memberNode !== null && memberNode === mixedTarget) { mixedFound = arrays; return k }
    for (const a of arrays) losingAs('joined with a primitive value', escape, a)
    return k
  }
  // the value of a declaration or assignment, its mixed candidates noted
  const mixedValue = (value) => { mixedTarget = value; mixedFound = null; mixedCopy = null; const k = expr(value); mixedTarget = null; return k }
  const bindMixed = (name, k) => {
    const arrays = mixedFound, copy = mixedCopy; mixedFound = null; mixedCopy = null
    const key = keyOf(name)
    if (key === null) return
    if (copy) {
      for (const c of copy) if (mixedArray(core(c))) mixWith(key, core(c))
      if (followed(key) && post.get(key) !== copy) post.set(key, copy)
      return
    }
    if (!arrays) return
    for (const a of arrays) mixWith(key, a)
    if (!followed(key)) return
    cands.length = 0
    const prim = refine(k, TAGS & ~bitOf(K.ARRAY) | UNKNOWN); if (prim !== 0) cands.push(prim)
    for (const a of arrays) cands.push(hasTag(k, K.NULLISH) || hasTag(k, K.ABSENT) ? a | (k & NULL_BITS) : a)
    if (!sameCands(post.get(key))) post.set(key, cands.length === 1 ? cands[0] : cands.slice())
  }
  const mixedRead = (key, k) => { if (!hasTag(k, K.ARRAY) || paramOf(k) !== UNKNOWN) return k; meet(NAME, key); return mixedReadIn(mixed, key, k) }
  /** The element `n` (`recv[idx]`) reads of a receiver of kind `recv`. */
  const elementOf = (n, recv) => {
    const idx = n[2], t = tagOf(recv)
    if (literalKeyOf(idx) !== null) return member(recv, literalKeyOf(idx))
    // `o[1]` on an object is the property "1"
    if (t === K.OBJECT && numberName(idx) !== null) return member(recv, numberName(idx))
    const ik = expr(idx)
    if (t === K.NONE || t === K.NULLISH || t === K.ABSENT) return K.NONE
    if ((hasTag(recv, K.MAP) || hasTag(recv, K.SET)) && mayName(ik)) loosen()
    if (primArray(recv)) {
      let k = orAbsent(entryOf(arrayPart(recv), ik))
      if (hasTag(recv, K.STRING)) k = merge(k, orAbsent(STRING))
      if (recv & PRIM_BITS & ~bitOf(K.STRING)) k = merge(k, core(ik) === NUMBER ? ABSENT : ANY)
      return k
    }
    if (t === K.TYPED) return ik === K.NONE ? K.NONE : !typedElementKey(idx, ik === NUMBER) ? core(ik) === NUMBER ? orAbsent(merge(typedElemKind(recv), typedPropsOf(recv))) : orAny(typedPropsOf(recv))
      : typedPresentAt(n) || !runs(current) ? typedElemKind(recv) : orAbsent(typedElemKind(recv))
    if (t === K.HASH) return orAbsent(elemOf(recv))
    if (t === K.ARRAY) {
      noteIndex(n, idx, ik)
      // (an array its call is still building reads what the program stored: buildingRead)
      const own = paramOf(recv) !== UNKNOWN && buildingRead(n[1])
      keepProof(builtReads, builtRefused, n, own)
      const row = paramOf(recv) === UNKNOWN ? null : tuples.get(cellRead(paramOf(recv)))
      const i = typeof idx === 'number' ? idx : Array.isArray(idx) && idx[0] == null ? idx[1] : null
      if (row && Number.isInteger(i) && i >= 0) return row[i] ?? ABSENT
      // An index the fixed length holds reads an element, never past the end.
      const span = spanOf(idx, current, true)
      if (span && span[0] >= 0 && span[1] < fixedLen(recv)) { presentRead(n, true); noteSpan(n, recv); return elemRead(recv, own) }
      // (or the length the array was built to, for a reader that meets it built)
      if (span && span[0] >= 0) {
        const c = lenCell(recv)
        if (span[1] < steadyAt(c)) { presentRead(n, true); noteSpan(n, recv); return elemRead(recv, own) }
        if (c >= 0) wanted.add(c)
      }
      // So does a counter its loop keeps below the array's own length, or the count the array was made with.
      if (typeof idx === 'string' && typeof n[1] === 'string' && staysInside(idx, n[1])) { presentRead(n, true); return elemRead(recv, own) }
      presentRead(n, false); readSpans.delete(n)
      // (in a function no call has bound yet the read has not run, as its stores have not)
      return runs(current) ? orAbsent(entryRead(recv, ik, own)) : entryRead(recv, ik, own)
    }
    // A string's character, or nothing past its end; its length under a key that may be a name.
    if (t === K.STRING) return orAbsent(mayName(ik) ? join(STRING, NUMBER) : STRING)
    // A computed key on a known shape reads one of its slots (a dispatch table's member), or misses.
    if (t === K.OBJECT && paramOf(recv) !== UNKNOWN) { let k = K.NONE; for (const sid of shapesOf(paramOf(recv))) k = merge(k, merge(keyedSlots(sid), anySideOf(sid))); return orAbsent(k) }
    if (dictOrObject(recv)) {
      const c = cellRead(paramOf(recv))
      let k = elemOf(recv)
      if (cellLostObject.has(c)) { escapeLostFields(ik === NUMBER); k = orAny(k) }
      for (const sid of shapesInCell(c)) k = merge(k, merge(keyedSlots(sid), anySideOf(sid)))
      // a typed array beside them: an element or an own property by a Number key, any member by another
      if (hasTag(recv, K.TYPED) && ik !== K.NONE) k = merge(k, core(ik) === NUMBER ? merge(typedElemKind(kind(K.TYPED)), typedPropsOf(kind(K.TYPED))) : ANY)
      // a string beside them: a character by a Number key; by another, a primitive's own prototype may answer
      if (hasTag(recv, K.STRING)) k = merge(k, STRING)
      if (recv & PRIM_BITS && ik !== K.NONE && core(ik) !== NUMBER) k = orAny(k)
      return orAbsent(k)
    }
    if (hasTag(recv, K.OBJECT)) escapeLostFields(ik === NUMBER)
    return t === K.CLOSURE ? takenFrom(recv) : ANY
  }
  /** The kind of an expression, with its effects: calls bind parameters, stores raise slots. */
  const expr = n => { const k = selectedExpr(n, 7); if (DBG_INVARIANTS) noteKind(n, current ?? MODULE, k); return k }
  // Mask zero visits effects without retaining the value. Conditions and
  // discarded expressions cannot create an unknown holder at a value join.
  const selectedExpr = (n, mask) => {
    const op = Array.isArray(n) ? n[0] : null
    const logical = logicalMask(op)
    // Testing a data field uses no value from it. Visit receiver effects, but
    // do not join unrelated layouts' same-named fields into an escaping value.
    if (mask === 0 && (op === '.' || op === '[]')) {
      const key = n[2], prop = op !== '[]' ? key
        : Array.isArray(key) && (key[0] == null || key[0] === 'str') ? key[1] : null
      if (dataProperty(prop)) { selectedExpr(n[1], 0); return K.NONE }
    }
    if (typeof n === 'string' && mask === 0) { testing++; try { return selectKind(expr(n), 0) } finally { testing-- } }
    if (mask !== 7 && !logical && n?.[0] !== '?' && n?.[0] !== '?:' && n?.[0] !== ',') return selectKind(expr(n), mask)
    if (n == null) return NULLISH
    if (typeof n === 'number') return NUMBER
    if (typeof n === 'string') {
      const key = keyOf(n)
      if (key === null) {
        if (funcByName.has(n)) return kind(K.CLOSURE, namedClosure(n))
        const k = outsideKind(n)  // a name from outside the program
        if (k === ANY) loosen()
        return k
      }
      if (bindingScope[key] !== (current ?? MODULE)) {
        let keys = captures.get(current)
        if (!keys) captures.set(current, keys = new Set())
        if (!keys.has(key)) { keys.add(key); if (!starting) captured.add(key); move(CALL, callNo(current, CAPTURES)) }
        // A closure reads an initializer's binding through the base key, whose
        // quiet join names no lost shape: that initializer runs under the join.
        if (isInit(bindingScope[key])) joinContexts(bindingScope[key])
      }
      // A binding this walk models is bottom until the fixpoint reaches its assignments.
      const p = post.get(key), mask = refined.get(key), tag = tagged.size ? tagged.get(key) : undefined
      if (p !== undefined && !funcByName.has(n)) {
        // a declaration copying a binding's candidates takes them (bindMixed)
        if (Array.isArray(p) && n === mixedTarget && mask === undefined) { mixedCopy = p; return postRead(p, mask) }
        return mixedRead(key, ofTag(postRead(p, mask), tag))
      }
      meet(NAME, key)
      const k = (pre.has(key) ? incoming[key] : kinds[key]) ?? K.NONE
      // A top-level `let f = (…) => …` is the function `f` (prepare registers
      // it): the binding reads as that function until an assignment rebinds it.
      if (funcByName.has(n) && (tagOf(k) === K.NONE || (tagOf(k) === K.CLOSURE && paramOf(k) === UNKNOWN))) return kind(K.CLOSURE, namedClosure(n))
      return mixedRead(key, ofTag(mask === undefined ? k : refine(k, mask), tag))
    }
    if (!Array.isArray(n)) return ANY
    if (op == null) return literalKind(n[1])
    if (op === 'str') return STRING
    if (op === 'bool') return BOOL
    if (op === 'this') { if (hasEscaped(current)) return ANY; meet(CALL, callNo(current, THIS)); return receivers.get(current) ?? K.NONE }
    if (op === 'nan') return NUMBER
    if (op === 'bigint') return BIGINT
    if (op === '//') return kind(K.REGEX)
    if (op === '`' || op === 'strcat') { for (let i = 1; i < n.length; i++) expr(n[i]); return STRING }
    if (op === '__key') { const k = expr(n[1]); expr(n[2]); return keyKind(k) }   // a key converted once (prepare/conditionals.js)
    if (op === '=>') { loopAssigns(n); const id = closureId(n); if (id >= UNKNOWN) { escapeId(id); return kind(K.CLOSURE) } return kind(K.CLOSURE, id) }  // a closure assigning a parameter may run any time after this
    if (op === '{}') { const sid = literalSid(n); return sid === DYNAMIC_LITERAL ? noteMade(n, dynamicLiteral(n)) : staticLiteral(n, sid) }
    if (op === '[') {
      const arr = arrayOf(n, K.NONE, null, copyCount(n)), id = paramOf(arr)
      if (id !== UNKNOWN && !tuples.has(cell(id))) tuples.set(cell(id), [])
      for (let i = 1; i < n.length; i++) {
        const k = n[i] == null ? ABSENT : expr(n[i]), row = id === UNKNOWN ? null : tuples.get(cell(id))
        if (Array.isArray(n[i]) && n[i][0] === '...') invalidateTuple(arr)
        else if (row) raiseRow(cell(id), row, i - 1, k)
        // (a spread of an array brings its elements' numbers with them: `[...xs]` of integers is one of integers)
        const spread = Array.isArray(n[i]) && n[i][0] === '...', from = spread && typeof n[i][1] === 'string' ? nameKind(n[i][1]) : null
        raiseElem(arr, k, true, false, false, !hasTag(k, K.NUMBER) ? NR_NONE : !spread ? numRangeOf(n[i]) : from !== null && tagOf(core(from)) === K.ARRAY ? cellNums(core(from)) : null, spread || !hasTag(k, K.TYPED) ? null : typedShapeOf(current ?? MODULE, n[i]))
      }
      return arr
    }
    if (op === '.') {
      const prop = n[2]
      // a read through a binding that mixes a primitive with arrays reads each
      // array's member and the primitive's; the join itself retains nothing
      const mixedArrays = typeof n[1] === 'string' && mixed.size && typeof prop === 'string' ? mixed.get(keyOf(n[1])) : undefined
      if (mixedArrays) {
        testing++; const r = receiver(n[1]); testing--
        if (prop === 'length') noteLength(n, r | bitOf(K.ARRAY) | UNKNOWN)
        let k = member(refine(r, PRIMITIVE_BITS | UNKNOWN), prop)
        for (const a of mixedArrays) k = merge(k, member(a, prop))
        return k
      }
      const recv = receiver(n[1])
      if (typeof prop !== 'string') { expr(prop); return tagOf(recv) === K.NONE ? K.NONE : ANY }
      noteMissing(n, recv)
      if (prop === 'length') noteLength(n, recv)
      const outerMember = memberNode; memberNode = n
      const k = member(recv, prop), pk = pathDepth ? pathKey(n) : null, pmask = pk === null ? undefined : refined.get(pk)
      memberNode = outerMember
      return pmask === undefined ? k : refine(k, pmask)
    }
    if (op === '[]') {
      // An element read through a binding that mixes a primitive with arrays
      // reads the arrays' elements (a number indexed reads undefined, a string
      // a character); the join itself retains nothing here.
      const mixedArrays = typeof n[1] === 'string' && mixed.size ? mixed.get(keyOf(n[1])) : undefined
      if (mixedArrays && literalKeyOf(n[2]) === null) {
        testing++; const recv = receiver(n[1]); testing--
        const ik = expr(n[2])
        let k = hasTag(recv, K.STRING) ? join(STRING, ABSENT) : ABSENT
        for (const a of mixedArrays) k = merge(k, orAbsent(entryOf(a, ik)))
        return k
      }
      const recv = receiver(n[1])
      if (n.length === 3) noteMissing(n, recv)
      return elementOf(n, recv)
    }
    if (op === '(') return expr(n[1])
    if (op === '()') {
      if (n.length === 2) return expr(n[1])  // a grouping `(e)`: a call always carries its argument slot
      const callee = n[1]
      // The receiver is evaluated before arguments can reassign its binding.
      const memberCall = Array.isArray(callee) && callee[0] === '.' && typeof callee[2] === 'string'
      // (`new Array(n).fill(v)`: the construction fills before it is walked, filledSites)
      if (memberCall && countCtor(callee[1]) && fillsAll(n, callee[1])) filledSites.set(callee[1], null)
      const recv = memberCall ? receiver(callee[1]) : null
      // a keeping builtin (`Array.isArray(x)`) retains nothing of its arguments: a mixed binding's join stays unread
      const keeping = typeof callee === 'string' && KEEPING_BUILTINS.test(callee)
      if (keeping) testing++
      const base = pushArgs(n[2]), count = sp - base
      if (keeping) testing--
      if (KEY_READERS.has(callee)) for (let i = KEY_TARGETS.has(callee) ? 1 : 0; i < count; i++) seeKeys(ks[base + i])
      if (callee === 'Object.assign') for (let i = 0; i < count; i++) copyFields(ks[base + i])
      if (callee === 'structuredClone' && count) cloneReads(ks[base], new Set())
      if (typeof callee === 'string' && count && deepReader(callee)) { const seen = new Set(); for (let i = 0; i < count; i++) readDeep(ks[base + i], seen) }
      let r
      if (memberCall) {
        // a handler receives the value untyped: what the summary tracked for it leaves its sight
        if (callee[2] === 'then' || callee[2] === 'catch' || callee[2] === 'finally') escapeFulfilled(recv)
        r = method(recv, callee[2], base, count, n)
        deref(callee[1])
      }
      else if (callee === 'new.Map') r = mapOf(n, base, count)
      else if (callee === 'new.Set') r = setOf(n, base, count)
      else if (callee === '__iter_arr' || CURSOR_CALLS.has(callee)) r = call(callee, base, count, n)
      else if (callee === 'Object.keys' || callee === 'Object.values' || callee === 'Object.entries') {
        const source = count ? ks[base] : ANY, t = tagOf(source)
        let value = callee === 'Object.keys' ? STRING : ANY
        if (callee !== 'Object.keys') {
          // Enumeration hands fields to generic array slots. Require tagged
          // field storage without losing the source's precise shape.
          copyFields(source)
          if (t === K.NONE || t === K.NULLISH || t === K.ABSENT) value = K.NONE
          else if (t === K.OBJECT && paramOf(source) !== UNKNOWN) {
            // Each shape the source may be of hands over its own values, and a getter
            // among them runs. A shape that takes keys at run time hands over more.
            let open = false
            value = K.NONE
            for (const sid of shapesOf(paramOf(source))) {
              meet(SITE, sid)
              if (openSchemas.has(sid)) open = true
              const entries = ownEntries(sid)
              for (let i = 1; i < entries.length; i += 2) value = merge(value, entries[i])
            }
            if (open) { value = ANY; escapeLostFields() }
          } else if (t === K.HASH) value = elemOf(source)
          else if (t === K.ARRAY) value = merge(elemOf(source), anyPropOf(source))
          // A receiver of lost shape can expose every field, not just one
          // named property. Lose those fields' identities as a generic
          // member read does, including nested objects handed to callbacks.
          else value = takenFrom(source)
        }
        r = arrayOf(n, callee === 'Object.entries' ? tuplePair(n, STRING, value) : value)
      }
      // (`Array` itself is a function of the program's: prepare names the builtin `new.Array`)
      else if (callee === 'new.Array') r = arrayCtor(n, base, count)
      else if (callee === 'Array.of') r = arrayOfArgs(n, base, count)
      else if (callee === 'Array.from') r = arrayFrom(n, base, count)
      else if (callee === 'Object.fromEntries') r = dictOf(n, base, count)
      else if (callee === 'Object.groupBy') r = groupsOf(n, base, count, K.HASH)
      else if (callee === 'Map.groupBy') r = groupsOf(n, base, count, K.MAP)
      else if (callee === 'JSON.parse') r = jsonParse(n, base, count)
      else if (typeof callee === 'string') r = call(callee, base, count, n)
      else {
        const ck = expr(callee)
        if ((ck & TAGS & ~NULL_BITS) === 0) r = K.NONE   // (known only as missing so far: a call of undefined throws)
        else if (tagOf(ck) === K.CLOSURE && paramOf(ck) !== UNKNOWN) r = callClosure(paramOf(ck), base, count, n, Array.isArray(callee) && callee[0] === '[]' ? receiver(callee[1]) : NULLISH)
        else { escapeArgs(base, count); r = ANY }
      }
      sp = base
      return cells.has(n) ? noteMade(n, r) : r
    }
    if (MUTATE_OPS.has(op)) return assign(op, n[1], n[2], n)
    if (op === 'postfix') return expr(n[1])
    if (op === '+') return plus(expr(n[1]), expr(n[2]))
    if (NUMBER_OPS.has(op) || op === 'u-') { let k = n.length > 2 ? expr(n[1]) : arith(op, expr(n[1])); for (let i = 2; i < n.length; i++) k = arith(op, k, expr(n[i])); return k }
    if (op === '+1' || op === '-1') return arith(op, expr(n[1]))  // a member's ++/-- (prepare)
    if (op === 'u+') { expr(n[1]); return NUMBER }
    if (op === 'delete') { stmt(n); return BOOL }
    if (BOOL_OPS.has(op)) {
      // Loose equality, ordering and property-key tests may coerce their values; a test against null or undefined coerces nothing.
      const passive = op === '!' || op === '===' || op === '!==' || (op === '==' || op === '!=') && (isNullishLiteral(n[1]) || isNullishLiteral(n[2]))
      for (let i = 1; i < n.length; i++) { const k = passive ? selectedExpr(n[i], 0) : expr(n[i]); if (op === 'in' && i === 2) seeKeys(k) }
      return BOOL
    }
    if (logical) {
      // (its left alone is the value where nothing it may be lets the right run: an object before `||`)
      const part = mask & logical, whole = part !== 0 && !(Array.isArray(n[1]) && ONE_OF.has(n[1][0])), left = whole ? expr(n[1]) : K.NONE
      const a = whole ? selectKind(left, part) : selectedExpr(n[1], part)
      // (a test waiting on an unbound parameter walks both: leaving the right
      // unwalked a round changes the order the joins meet in, and the shapes
      // they keep, as threecull's Matrix3 receiver lost its one class)
      const runs = rightRuns(op, n[1])
      decide(n, runs)
      if (runs === false) return a
      // past `p ?? (p = v)` the name holds what it held where that was something, else `v`
      const given = typeof n[1] === 'string' && lazyWrite(n) !== null ? keyOf(n[1]) : null, held = given === null ? K.NONE : core(readKey(given))
      const mark = apart('logical')
      proves(n[1], op === '&&')
      const b = selectedExpr(n[2], given === null ? mask : 7)
      rejoin(mark)
      if (given !== null && followed(given)) post.set(given, merge(held, b))
      return left !== K.NONE && selectKind(left, 7 ^ logical) === K.NONE ? a : merge(a, given === null ? b : selectKind(b, mask))
    }
    if (op === '?' || op === '?:') {
      selectedExpr(n[1], 0)
      const truth = decided(n[1])
      decide(n, truth)
      if (truth === 'pending') return K.NONE
      const mark = apart('choice')
      pathProofs = still(n[2]); proves(n[1], true); pathProofs = false
      const a = truth === false ? K.NONE : selectedExpr(n[2], mask)
      unwind(mark)
      pathProofs = still(n[3]); proves(n[1], false); pathProofs = false
      const b = truth === true ? K.NONE : selectedExpr(n[3], mask)
      rejoin(mark)
      return merge(a, b)
    }
    if (op === '(') return selectedExpr(n[1], mask)
    if (op === ',') { let k = NULLISH; for (let i = 1; i < n.length; i++) k = selectedExpr(n[i], i === n.length - 1 ? mask : 0); return k }
    if (op === 'typeof') { selectedExpr(n[1], 0); return STRING }
    if (op === 'void') { selectedExpr(n[1], 0); return NULLISH }
    if (op === 'await') return expr(n[1]) === K.NONE ? K.NONE : ANY
    // A spread reads its source's elements (an array's, a typed array's, a
    // string's characters); a source of another kind is iterated by code the summary does not model.
    // A spread of nothing, or of a nullish value (a TypeError), contributes no element.
    if (op === '...') return iterated(n, expr(n[1]))
    // The conversion method ToPrimitive looked up, called with its receiver (compile/emit/to-primitive.js).
    if (op === '__tp_call' || op === '__own_call') { escape(expr(n[1])); for (let i = 2; i < n.length; i++) expr(n[i]); return ANY }
    if (op === '__ctor_value') return expr(n[1])   // (the right of an `instanceof` the run answers: a method read as a value there is its bound form)
    for (let i = 1; i < n.length; i++) stmt(n[i])
    return ANY
  }

  const storeBeside = (sid, prop, v) => { openSchema(sid); ownStored(prop, v); raiseSide(sid, prop, v) }
  /** A store of `prop` into one shape: its slot, its class setter, or its
   *  sidecar (a name outside the shape: the shape is open, its fields keep
   *  their kinds). */
  const storeMember = (sid, prop, v, lit) => {
    const i = schemas[sid].indexOf(prop), setter = classOfSid(sid)?.methods.get(setterOf(prop)) ?? null
    const si = schemas[sid].indexOf(setterOf(prop))
    // a slot under a member's name is called in the member's place, by callers the summary does not pair with it
    if (i >= 0) { raiseSlot(sid, i, v, null, lit); if (classOfSid(sid)?.methods.has(prop)) escape(v) }
    else if (si >= 0) {
      const slot = slots(sid)[si], s = core(slot), b = sp
      pushK(v)
      if (knownClosure(s)) callClosure(paramOf(s), b, 1, null, kind(K.OBJECT, sid))
      else if (tagOf(s) !== K.NONE) escape(v)
      sp = b
      if (s !== slot) storeBeside(sid, prop, v)   // (a class of a member of another kind emptied it)
    }
    else if (!setter) storeBeside(sid, prop, v)
    // The class's setter runs where the instance holds no property of the name. A slot under the
    // name does not say it holds one: the class assigns to the name through `this` (jzify's field),
    // which calls the setter, its own or a derived class's.
    if (setter && (i >= 0 || si < 0)) { const b = sp; pushK(kind(K.OBJECT, sid)); pushK(v); call(setter, b, 2); sp = b }
    installedStore(sid, prop, v)
  }
  /** `target op= value`: the stored kind reaches the binding or the slot; returns the expression's kind. */
  const assignName = (name, v) => {
    const key = keyOf(name)
    if (key !== null) {
      pre.delete(key); endProofs(key)
      // A straight-line assignment is the value the reads after it see; one on a path is not.
      if (followed(key)) post.set(key, v); else { post.delete(key); loopNote(key, v) }
      raise(kinds, key, v)
      bindMixed(name, v)
    }
    return v
  }
  // a store through a name (`p.rate = v`, `p[i] += v`) throws where the name is nullish: past it, it holds an object
  const assign = (op, target, value, node = null) => {
    const v = assignTo(op, target, value, node)
    if (Array.isArray(target) && (target[0] === '.' || target[0] === '[]') && target.length === 3) deref(target[1])
    return v
  }
  const assignTo = (op, target, value, node) => {
    let v
    // A global the plan declares by its writes (a class's static field
    // flattened to a module global) has no declaration: the `{}` assigned to
    // it is a dictionary where its computed-key stores say so.
    if (op === '=') v = (typeof target === 'string' ? cursorOpen(target, value) ?? dictLiteral(target, value) : null) ?? (typeof target === 'string' && (Array.isArray(value) && value[0] === '.' || typeof value === 'string') ? mixedValue(value) : expr(value))
    else if (op === '+=') v = plus(expr(target), expr(value))
    else { const a = expr(target); v = value == null ? arith(op, a) : arith(op, a, expr(value)) }
    if (typeof target === 'string') {
      keepHull(target, op, value)
      // (a binding given a literal the function then builds alone: `ownBuilds`, as a `const` of its own)
      if (op === '=' && node !== null && current !== null && branch === 0 && Array.isArray(value) && value[0] === '[' && literalCount(value) >= 0) {
        const key = keyOf(target)
        const span = key !== null ? lateSpan(node, target) : null
        if (span) { ownBuilds.set(key, value); lateOwners.set(key, current); if (!span.every(st => staysIn(st, target))) lateRuns.add(key) }
      }
      return assignName(target, v)
    }
    if (Array.isArray(target) && target[0] === '.') {
      const recv = receiver(target[1]), prop = target[2], t = tagOf(recv)
      if (typeof prop === 'string' && strayArray(recv)) strayProps.add(prop)
      // A store through a nullish receiver throws before storing.
      if (t === K.NONE || t === K.NULLISH || t === K.ABSENT) return v
      if (typeof prop !== 'string') { poisonAll(recv, expr(prop), v); escape(v); return v }
      storeThrough(recv, prop, v, op === '=' ? storedLiteral(value) : null)
      return v
    }
    if (Array.isArray(target) && target[0] === '[]') {
      // a store through a mixed binding (above) reaches each of its arrays
      const mixedArrays = typeof target[1] === 'string' && mixed.size && literalKeyOf(target[2]) === null ? mixed.get(keyOf(target[1])) : undefined
      // (the numbers the store puts in the cell: an assignment's value's, a compound one's operation's)
      const nums = () => op === '=' ? storedNums(value) : COMPOUND_NUM.has(op) && value != null ? deferNums(numRangeOf([op.slice(0, -1), target, value])) : null
      if (mixedArrays) {
        testing++; receiver(target[1]); testing--
        const ik = expr(target[2]), n = nums()
        if (mayName(ik) && !markListed(kind(K.ARRAY), target[2], v)) markWild(kind(K.ARRAY), v)
        for (const a of mixedArrays) { storeAt(a, target[2]); raiseEntry(a, ik, v, target[2], n) }
        return v
      }
      const recv = storedInto(receiver(target[1])), idx = target[2], t = tagOf(recv)
      if (literalKeyOf(idx) !== null) return assign(op, ['.', target[1], literalKeyOf(idx)], value)
      // `o[1] = v` on an object stores the property "1", as `o[1]` reads it
      const name = t === K.OBJECT && paramOf(recv) !== UNKNOWN ? numberName(idx) : null
      if (name !== null) { for (const sid of shapesOf(paramOf(recv))) indexSchema(sid); storeThrough(recv, name, v, op === '=' ? storedLiteral(value) : null); return v }
      const ik = expr(idx)
      if (mayName(ik) && !markListed(recv, idx, v)) markWild(recv, v)
      if (ik !== K.NONE && hasTag(recv, K.TYPED) && !typedElementKey(idx, ik === NUMBER)) raise(elems, typedPropsCellOf(recv), v)
      if (t === K.ARRAY) { const rising = noteStoreIndex(target, idx, ik); if (paramOf(recv) !== UNKNOWN) { storeAt(recv, idx, typeof target[1] === 'string' ? target[1] : null, target); raiseEntry(recv, ik, v, idx, hasTag(v, K.NUMBER) ? nums() : NR_NONE, op === '=' && hasTag(v, K.TYPED) ? typedShapeOf(current ?? MODULE, value) : null, rising) } else escape(v) }
      else if (t === K.HASH) { if (paramOf(recv) !== UNKNOWN) raiseWild(recv, v); else escape(v) }
      else if (dictOrObject(recv)) storeWildThrough(recv, ik, v)
      // a function's property under a computed name: any of its names may hold it
      else if (knownClosure(recv)) raiseClosureWild(recv, v)
      else if (t === K.TYPED) {
        if (ik === K.NONE) return K.NONE
        if (typedElementKey(idx, ik === NUMBER)) return typedStore(typedElemKind(recv), v)
        escape(v)
      }
      else if (t !== K.NONE && t !== K.STRING) { poisonAll(recv, ik, v); escape(v) }
      return v
    }
    escape(v)
    return v
  }
  // A computed-key store may reach any slot; one with a number key only a
  // slot whose name is a number's string form; either may stand beside them. A key or
  // receiver of bottom kind is not known yet: a later round decides. Only an object has
  // slots: a dictionary, an array or a builtin receiver stores beside them. A receiver
  // of unknown shape reaches the lost schemas (`poisonLost`).
  const indexSlots = []   // sid → slots reachable by number keys, including NaN/Infinity
  const indexSlotsOf = (sid) => {
    let l = indexSlots[sid]
    if (l !== undefined) return l
    const props = schemas[sid]
    l = []
    for (let i = 0; i < props.length; i++) if (canonicalNumeric(props[i])) l.push(i)
    return indexSlots[sid] = l
  }
  // Such a store may give an instance its own under the name of any method of its class (under an accessor's name it runs the setter).
  const shadowAny = (sid, v) => { if (mayBeFunction(v)) for (const [name] of classOfSid(sid)?.methods ?? NO_MEMBERS) if (!accessorName(name)) ownStored(name, v) }
  // (`beside` false: what a receiver of unknown shape stored, which the reads of a lost shape take from `wildStore`)
  const storeIndexed = (sid, v, beside) => { openSchema(sid); indexSchema(sid); for (const i of indexSlotsOf(sid)) raiseSlot(sid, i, v); if (beside) raiseSideWild(sid, v) }
  const poisonAll = (recv, key = ANY, v = ANY) => {
    if (tagOf(key) === K.NONE || !hasTag(recv, K.OBJECT)) return
    const numeric = key === NUMBER
    if (tagOf(recv) === K.OBJECT && paramOf(recv) !== UNKNOWN) { for (const sid of shapesOf(paramOf(recv))) if (numeric) storeIndexed(sid, v, true); else { raiseAllSlots(sid, v); raiseSideWild(sid, v); shadowAny(sid, v) } return }
    if (numeric) {
      const k = merge(wildStore.indexed, v)
      if (pendingIndexed && k === wildStore.indexed) return
      wildIndexed(k)
      pendingIndexed = true
      for (const sid of opaqueSchemas) storeIndexed(sid, k, false)
      for (const sid of hostSchemas) storeIndexed(sid, k, false)
      return
    }
    const first = !wildStore.all
    if (first) { wildStore.all = true; move(WORLD, WILD) }
    const old = wildStore.values, k = merge(old, v)
    if (!first && k === old) return
    if (k !== old) { wildStore.values = k; wildIndexed(k); if (k !== canon(old)) move(WORLD, WILD) }
    for (const lost of [opaqueSchemas, hostSchemas]) for (const sid of lost) { raiseAllSlots(sid, wildStore.values); shadowAny(sid, wildStore.values) }
  }

  // Definite initialization: `let self = { f: undefined, … }` followed, in the
  // same statement list and before `self` is used any other way, by
  // `self.f = v` for the field. The literal's `undefined` is then no value the
  // slot ever holds (a class constructor's fields, declared in the shape).
  const definite = new Map()   // object-literal node → Set of props assigned before use
  const isNullishLit = (v) => Array.isArray(v) && v[0] == null && v[1] == null
  const mentions = (v, name, assigned) => {
    if (v === name) return true
    if (!Array.isArray(v)) return false
    if (v[0] === '.' && v[1] === name && typeof v[2] === 'string') return !assigned.has(v[2])
    for (let i = 1; i < v.length; i++) if (mentions(v[i], name, assigned)) return true
    return false
  }
  // The member a store targets on `name`: `name.f` or `name['f']`.
  const storedMember = (t, name) => Array.isArray(t) && t[1] === name
    ? t[0] === '.' && typeof t[2] === 'string' ? t[2] : t[0] === '[]' && t.length === 3 ? literalKeyOf(t[2]) : null : null
  // A statement that may leave its function before the statements after it run.
  const leaves = (v) => Array.isArray(v) && (v[0] === 'return' || v[0] !== '=>' && v[0] !== 'function' && v[0] !== 'function*' && v.some(leaves))
  // The fields `name` is definitely assigned by the statements from `from`
  // on: a store `name.f = v` whose value does not read the object, or a call
  // `F(name, …)` to a function that so assigns its first parameter (a class
  // initializer, jzify/classes.js), until a statement uses `name` otherwise.
  // A statement that does not name the object cannot read it and runs between
  // the stores (the values a constructor computes before it assigns them),
  // unless it may return. False when a statement ended the list: the object
  // may have been read there, so a caller's later stores are not definite
  // either (a base constructor that calls a method of the instance).
  const definiteStores = (list, from, name, assigned, seen) => {
    for (let i = from; i < list.length; i++) {
      const st = list[i]
      if (st == null) continue
      if (!Array.isArray(st)) return false
      const member = st[0] === '=' ? storedMember(st[1], name) : null
      if (member !== null) {
        if (mentions(st[2], name, assigned)) return false
        if (!superReads?.has(member)) assigned.add(member)
        continue
      }
      // (what puts the members of the class `new` names on the instance runs no code of the program's, and reads of the
      // instance what a `super.m(…)` names)
      if (st[0] === '()' && typeof st[1] === 'string' && st[1].startsWith(HAND) && st[2] === name) continue
      const f = st[0] === '()' && typeof st[1] === 'string' ? funcByName.get(st[1]) : undefined
      const as = f ? args(st[2]) : null
      if (f && as[0] === name) {
        if (seen.has(f) || as.slice(1).some(a => mentions(a, name, assigned))) return false
        const p0 = f.sig.params[0]
        if (!p0 || p0.rest) return false
        seen.add(f)
        const body = f.body, stmts = isBlock(body) ? (Array.isArray(body[1]) && body[1][0] === ';' ? body[1].slice(1) : [body[1]]) : []
        if (!definiteStores(stmts, 0, p0.name, assigned, seen)) return false
        continue
      }
      if (mentions(st, name, assigned) || leaves(st)) return false
    }
    return true
  }
  // Definite initialization is structural: a literal is examined once.
  const definiteSeen = new Set()
  // What a statement gives a name on every run of it: an assignment, or one that fills a
  // name found empty (`parse.comment = {…}`, `parse.comment ??= {…}`, ast.js lazyWrite).
  const givesName = (n) => { const w = n[0] === '=' ? n : lazyWrite(n); return w !== null && typeof w[1] === 'string' ? w : null }
  // The literal a statement binds: a declaration, or an assignment of a module binding.
  const boundLiteral = (d) => !Array.isArray(d) ? null
    : (d[0] === 'let' || d[0] === 'const') && d.length === 2 && Array.isArray(d[1]) && d[1][0] === '=' && typeof d[1][1] === 'string' ? d[1] : givesName(d)
  const noteDefinite = (list, from) => {
    const bound = boundLiteral(list[from])
    if (!bound) return
    const name = bound[1], lit = bound[2]
    if (!Array.isArray(lit) || lit[0] !== '{}' || lit.length < 2 || definiteSeen.has(lit)) return
    definiteSeen.add(lit)
    let nullish = false
    for (let i = 1; i < lit.length; i++) { const p = lit[i]; if (!Array.isArray(p) || p[0] !== ':' || typeof p[1] !== 'string') return; if (isNullishLit(p[2])) nullish = true }
    if (!nullish) return
    const assigned = new Set()
    definiteStores(list, from + 1, name, assigned, new Set())
    if (assigned.size) definite.set(lit, assigned)
  }

  // A declaration with a value is a straight-line assignment of it: the reads
  // after it see that kind alone, as after `x = v` (assignName), until a path assigns the name.
  const declare = (name, k) => {
    const key = keyOf(name)
    if (key === null) return
    if (followed(key)) post.set(key, k); else { post.delete(key); loopNote(key, k) }
    raise(kinds, key, k)
  }
  // A declaration without a value is absent until assigned (`let buf; export
  // const setup = () => buf = new Float64Array(n)`: a read before `setup` is one
  // the program does not mean to make), unless its function assigns it before
  // every read (definite.js): that one never shows what it was declared with,
  // nor does one a lowering moved ahead of the statements initializing its
  // bindings (src/ast.js TDZ).
  const assignedFirst = new Map()   // function or closure → its bare declarations assigned before every read
  // The module's own: its statements run once, in order, and a function runs
  // where one names it or, called by the host, after they end, so a name a
  // function reads is assigned on every path to the end (`var HIGH; if (le)
  // HIGH = 1; else HIGH = 0` then `{ HIGH: HIGH }` holds a number).
  let assignedModule = null
  const moduleAssigned = () => {
    if (assignedModule) return assignedModule
    const mentioned = new Map()   // function name → the names its own frame mentions
    const scan = (n, out) => { if (typeof n === 'string') out.add(n); else if (Array.isArray(n) && n[0] !== 'str') for (let i = 1; i < n.length; i++) scan(n[i], out) }
    for (const f of funcs) { const s = new Set(); scan(f.body, s); if (f.defaults) for (const d of Object.values(f.defaults)) scan(d, s); mentioned.set(f.name, [...s]) }
    // Walk only the frames a read reaches. Reuse the work list and generation
    // marks across reads; no function retains a transitive set of all names.
    const seen = new Map(), pending = []
    let generation = 0
    const visit = (roots, read) => {
      generation++
      const enqueue = name => {
        const names = mentioned.get(name)
        if (!names || seen.get(name) === generation) return
        seen.set(name, generation); pending.push(names)
      }
      for (const root of roots) enqueue(root)
      while (pending.length) for (const name of pending.pop()) { read(name); enqueue(name) }
    }
    const later = new Set()
    // The union is identical before or after transitive expansion: every
    // reachable mention already belongs to one of these frames.
    for (const s of mentioned.values()) for (const x of s) later.add(x)
    assignedModule = definitelyAssigned([';', ...tops], (name, read) => visit([name], read), later)
    // A class member or an accessor runs where a member is read, stored or
    // called, and that names no function (`a.k` before `V.prototype.k = v`
    // reads the member's binding through its getter): what such a function
    // reads, through the functions it names, keeps its absence.
    const unnamed = []
    for (const f of funcs) if (f.name.includes(CLASS_T) || f.name.endsWith(ACCESSOR_GET) || f.name.endsWith(ACCESSOR_SET)) unnamed.push(f.name)
    if (classes) for (const e of classes.values()) for (const fn of e.methods.values()) unnamed.push(fn)
    visit(unnamed, name => assignedModule.delete(name))
    // What the statements leave unassigned may still be assigned before every
    // read, by the call that runs first (definite.js assignedByCalls): the
    // solve then checks the host holds none of the program's functions.
    if (byCalls) {
      const candidates = new Set()
      const bareTop = (n) => {
        if (!Array.isArray(n) || n[0] === '=>' || n[0] === 'str') return
        if (n[0] === 'let') for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string' && !assignedModule.has(n[i])) candidates.add(n[i])
        for (let i = 1; i < n.length; i++) bareTop(n[i])
      }
      for (const top of tops) bareTop(top)
      for (const name of hostGlobals) candidates.delete(name)
      for (const name of byCallsNot) candidates.delete(name)
      const members = candidates.size ? memberFunctions() : null
      if (members && !conversions && !IMPLICIT_CALLS.some(name => members.kept.has(name))) {
        const entries = [...unnamed, ...members.accessors]
        for (const f of funcs) if (exportedNames.has(f.name) || f.sig.dispatcher) entries.push(f.name)
        const { proven, entered } = assignedByCalls({ tops, funcs: funcByName, candidates, entries, isBinding: (name) => nameKeys.has(name), kept: members.kept,
          onMember: (callee, scope, unassigned) => { byCallsMembers.push(callee, scope, unassigned) } })
        for (const name of proven) { assignedModule.add(name); byCallsProven.add(name) }
        byCallsEntered = entered
      }
    }
    return assignedModule
  }
  // What the program keeps under each member name it writes (a literal's keys,
  // a member a store names, a class's methods), and its accessors: what a
  // property's read or store runs, which no call names. Null where an accessor
  // is not a closure or a function the walk can follow.
  const memberFunctions = () => {
    const kept = new Map(), found = []
    const keep = (name, value) => { const had = kept.get(name); if (had) had.push(value); else kept.set(name, [value]) }
    if (accessors) for (const name of accessors.keys()) keep(name, null)
    if (classes) for (const e of classes.values()) for (const [m, fn] of e.methods) keep(m, fn)
    let open = false
    const noteMember = (key, value) => {
      while (Array.isArray(value) && value[0] === '=') value = value[2]
      eachAnswer(value, v => keep(key, v))
      if (!key.endsWith(ACCESSOR_GET) && !key.endsWith(ACCESSOR_SET)) return
      if (Array.isArray(value) && value[0] === '=>' || typeof value === 'string' && funcByName.has(value)) found.push(value)
      else open = true
    }
    const scan = (n) => {
      if (!Array.isArray(n) || n[0] === 'str' || n[0] == null) return
      if (n[0] === ':' && typeof n[1] === 'string') noteMember(n[1], n[2])
      if (MUTATE_OPS.has(n[0]) && Array.isArray(n[1]) && n[1][0] === '.' && typeof n[1][2] === 'string') noteMember(n[1][2], n[0] === '=' ? n[2] : null)
      for (let i = 1; i < n.length; i++) scan(n[i])
    }
    for (const top of tops) scan(top)
    for (const f of funcs) { scan(f.body); if (f.defaults) for (const d of Object.values(f.defaults)) scan(d) }
    return open ? null : { kept, accessors: found }
  }
  // The declarations proved so; the member calls met where a declaration may still be unassigned, each its callee, the
  // function or closure it stands in and those declarations; and with which unassigned each function was entered.
  const byCallsProven = new Set(), byCallsMembers = []
  let byCallsEntered = null
  const bare = (name) => {
    if (current === null) return moduleAssigned().has(name) ? K.NONE : ABSENT
    let names = assignedFirst.get(current)
    if (!names) assignedFirst.set(current, names = definitelyAssigned(typeof current === 'string' ? funcByName.get(current).body : closureBodies[current]))
    return names.has(name) ? K.NONE : ABSENT
  }
  // Whether `decl`, one of the current function's own statements, declares in
  // `name` (by its declarator `d`) an array nothing else can see before the
  // last statement pushing through the name ends: up to it, the name is only
  // ever a push's receiver (`ownBuilds`), in the statements ahead of the
  // declaration too (a function declared in the body stands first in it, and an
  // arrow may name a `const` declared after it: either can run between the
  // pushes). Syntactic, so read once per declarator.
  const alone = new Map()   // declarator → whether it builds alone
  const buildEnds = new Map()   // and, where it does, the statements after it through the last of its build
  const fillSites = new Set()   // the targets (`x[i]`) of the stores of the loops that fill such an array from 0
  const buildsAlone = (decl, d, name) => {
    let r = alone.get(d)
    if (r !== undefined) return r
    const body = typeof current === 'string' ? funcByName.get(current)?.body : closureBodies[current]
    const list = isBlock(body) ? (Array.isArray(body[1]) && body[1][0] === ';' ? body[1] : [';', body[1]]) : null
    const at = list ? list.indexOf(decl) : -1
    const isPush = (m) => m[0] === '()' && Array.isArray(m[1]) && m[1][0] === '.' && m[1][1] === name && m[1][2] === 'push'
    // (or the store of a loop that fills it from 0, `for (…) x[i] = v`, a statement of the loop's own:
    // an append where the walk holds its counter one, appendCounters, and then a push by another name)
    const fillOf = (st) => Array.isArray(st) && st[0] === 'for' && st.length === 5 && Array.isArray(st[4]) ? stepStatements(st[4]).find(s =>
      Array.isArray(s) && s[0] === '=' && Array.isArray(s[1]) && s[1][0] === '[]' && s[1].length === 3 && s[1][1] === name && typeof s[1][2] === 'string') : undefined
    // (a build is by pushes or by fills, as its first statement is: a loop that stores at its counter
    // past the pushes is one over an array already built, `xs[i] = xs[i] * 2`)
    let last = -1, byFill = null
    const fills = new Set()
    for (let i = at + 1; at > 0 && i < list.length; i++) {
      const fill = fillOf(list[i]), pushed = !fill && some(list[i], isPush, { skipArrow: false })
      if (byFill === null && (fill || pushed)) byFill = !!fill
      if (byFill ? fill : pushed) last = i
      if (byFill && fill) fills.add(fill)
    }
    // every mention of the name, but the declared one, is a push's receiver or such a store's
    let names = -1, pushes = 0
    const count = (m) => { if (!Array.isArray(m) || m[0] === 'str') return; if (isPush(m) || fills.has(m)) pushes++; for (let i = 1; i < m.length; i++) if (m[i] === name) names++; else count(m[i]) }
    for (let i = 1; last > 0 && i <= last; i++) count(list[i])
    alone.set(d, r = last > 0 && names === pushes)
    if (r) { for (const fill of fills) fillSites.add(fill[1]); buildEnds.set(d, list.slice(at + 1, last + 1)) }
    return r
  }
  // The same of a binding one of the function's own statements gives a literal (`xs = []`, the
  // binding a module's `let` an init call sets): it builds alone as a `const` of the function
  // does, and, since another function can name it, the statements from the assignment through the
  // last push must stay in the build (staysIn): run no code of the program's (a call, a
  // conversion of an object, a getter) and not leave early (a `return`, a throw written or made
  // by an operation: a caller that catches it reads the binding part built). That is the last
  // round's to say, by its kinds (`lateRuns`, which the lengths' table reads, steadyOf). A
  // reader then meets the binding as it was before the call, or whole. (An allocation that
  // fails in a push leaves it short: the instance has trapped.)
  const lateSpans = new Map()   // assignment → the statements after it through its last push, null where it does not build alone
  const lateSpan = (stmt, name) => {
    let span = lateSpans.get(stmt)
    if (span === undefined) {
      span = buildsAlone(stmt, stmt, name) ? buildEnds.get(stmt) : null
      lateSpans.set(stmt, span)
    }
    return span
  }
  const decl = (n) => {
    const tdz = isTdzDecl(n)
    for (let i = 1; i < n.length; i++) {
      const d = n[i]
      if (typeof d === 'string') declare(d, tdz ? K.NONE : bare(d))
      else if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
        if (n[0] === 'const') {
          if (current !== null && branch === 0 && Array.isArray(d[2]) && d[2][0] === '[' && literalCount(d[2]) >= 0 && keyOf(d[1]) !== null && buildsAlone(n, d, d[1])) ownBuilds.set(keyOf(d[1]), d[2])
          if (Array.isArray(d[2]) && d[2][0] == null && Number.isInteger(d[2][1])) ints.set(d[1], d[2][1])
        }
        const dk = cursorOpen(d[1], d[2]) ?? (Array.isArray(d[2]) && d[2][0] === '.' || typeof d[2] === 'string' ? mixedValue(d[2]) : dictLiteral(d[1], d[2]) ?? expr(d[2]))
        // (the value's numbers once its walk has ended: an element read's are the ones that walk found, readSpans)
        if (n[0] === 'const') {
          const r = rangeOf(d[2]), key = keyOf(d[1])
          if (r) constRanges.set(key, r)
          else constRanges.delete(key)
          if (current !== null && key !== null) { const nums = r ? withinNote(numRangeOf(d[2]), d) : null; if (nums && nums.int && Number.isFinite(nums.lo) && Number.isFinite(nums.hi)) constNums.set(key, nums); else constNums.delete(key) }
          // (a module's constant holds its initializer's interval in every function: a frame's reset keeps it)
          if (current === null && key !== null) {
            const was = moduleConstRanges.get(key)
            if (r ? !was || was[0] !== r[0] || was[1] !== r[1] : was) { move(NAME, key); intervalsMoved = true }
            if (r) moduleConstRanges.set(key, r); else moduleConstRanges.delete(key)
          }
          // (an integer one keys an element as its initializer does: spanOf)
          const sp = key === null ? null : spanOf(d[2])
          if (sp) constSpans.set(key, sp)
          else if (key !== null) constSpans.delete(key)
        }
        if (d.guarded) armArrays.add(d[1])
        if (d.lo != null) noteHull(d)
        else if (n[0] === 'let' && !hullLost.has(d[1])) { const r = wholeValued(d[2]) ? rangeOf(d[2]) : null; if (r) widenHull(d[1], r[0], r[1]); else if (hullOf(d[1])) loseHull(d[1]) }
        declare(d[1], dk); bindMixed(d[1], dk)
      }
    }
  }
  // An empty `{}` given a name keys are written into is a HASH, as the runtime allocates it (module/object.js's `{}`):
  // a function's own binding (a closure's included) or a module's, one the module declares where dictionaries are all
  // it holds (`dictGlobals`), one named by its writes alone at each such literal.
  const dictLiteral = (name, value) => {
    if (!emptyLit(value)) return null
    const key = keyOf(name)
    if (key === null || !dictKeys.has(key) || key === keyIn(MODULE, name) && !writtenGlobals.has(key) && !dictGlobals.has(name)) return null
    return cellOf(value, K.HASH, K.NONE)
  }
  // A pattern reads through its source: an object pattern's names read the
  // source's members (`const { sig = null } = o` binds `o.sig`, or the default
  // when that is undefined), an array pattern's names read its elements, a
  // rest element copies the remaining elements into a fresh array. A computed
  // key or an object rest enumerates the source, which is read as a whole.
  /** Whether iterating a value of this kind can yield anything: arrays, typed arrays, strings,
   *  maps, sets, objects (an iterator of their own) and unknown values; nullish and the other primitives throw. */
  const iterable = (k) => { const t = tagOf(k); return t === K.ANY || t === K.ARRAY || t === K.TYPED && (typedAux(k) === UNKNOWN || !(typedAux(k) & DATA_VIEW_FLAG)) || t === K.STRING || t === K.MAP || t === K.SET || t === K.OBJECT }
  // (what is read by index is no Map: its pairs were laid out in an array, iterArray)
  const iterElemOf = (it) => iterated(null, it)
  const rowOf = (src) => tagOf(src) === K.ARRAY && paramOf(src) !== UNKNOWN ? tuples.get(cellRead(paramOf(src))) : null
  const elemAt = (src, i) => { const row = rowOf(src); return row ? row[i] ?? ABSENT : orAbsent(iterElemOf(src)) }

  // Scopes: a function (its name), a closure (its id) or the module (null).
  // A scope declares its parameters, its `let`/`const`/`var` names, loop
  // variables and catch parameters; a closure's parent is the scope its
  // literal sits in. Each declaration owns one numeric binding id; a name no scope
  // in the chain declares is the module's, and one the module does not
  // declare either is from outside the program (null).
  const declared = new Map()         // scope → Map(name → binding id)
  let nextBinding = 0
  const bindingScope = [], captures = new Map()
  const captured = new Set()         // the bindings a function or a closure reads beyond its own (what a loop of the start's reads is the module's)
  const parent = new Map()           // closure id → scope
  const scopeOfSig = new Map(funcs.map(f => [f.sig, f.name]))   // a function's signature record → its scope, for readers
  const scopeOfBody = new Map(funcs.filter(f => f.body !== null && typeof f.body === 'object').map(f => [f.body, f.name]))   // a function's block body → its scope; a closure's is in closuresByBody
  const scopeOfParams = new Map()    // a closure's parameter node, or its body where it has none (its stable identity through emission) → its id
  const MODULE = ''
  const nameKeys = new Map()         // name → one binding id, or the ids of its specialized variants
  const writes = []                 // flat scope, name, initializer, bare, store-bits records
  // The stores of a binding by their syntax, in every body, walked or not: a
  // body no walk reaches keeps no kind, and its bindings answer by these
  // (`storeBits`): 1 a store that may be a Boolean, 2 one that may be another
  // value (a declaration without one holds undefined; a parameter what a call passes),
  // 4 one of anything but an empty literal or nothing (`dictGlobals`), 8 one that is no whole literal from 0 and no
  // step up (`rises`), 16 a declaration by a product or a sum of names (`scales`).
  // A Boolean by its syntax: a literal, a comparison, a predicate builtin (`Array.isArray`).
  const bool = (e) => e[0] === 'bool' || (e[0] == null && typeof e[1] === 'boolean') || BOOL_OPS.has(e[0]) ||
    (e[0] === '()' && e.length === 3 && typeof e[1] === 'string' && !funcByName.has(e[1]) && builtinCalleeVal(e[1]) === VAL.BOOL)
  // May be a Boolean: one, or a merge with one for an arm.
  const boolish = (e) => Array.isArray(e) && (bool(e) ||
    ((e[0] === '&&' || e[0] === '||' || e[0] === '??' || e[0] === '=') && (boolish(e[1]) || boolish(e[2]))) ||
    (e[0] === '?:' && (boolish(e[2]) || boolish(e[3]))) || ((e[0] === ',' || e[0] === '()' && e.length === 2) && boolish(e[e.length - 1])))
  // Only a Boolean: one, or a merge of them.
  const onlyBool = (e) => Array.isArray(e) && (bool(e) ||
    ((e[0] === '&&' || e[0] === '||' || e[0] === '??') && onlyBool(e[1]) && onlyBool(e[2])) || (e[0] === '=' && onlyBool(e[2])) ||
    (e[0] === '?:' && onlyBool(e[2]) && onlyBool(e[3])) || ((e[0] === ',' || e[0] === '()' && e.length === 2) && onlyBool(e[e.length - 1])))
  const emptyLit = (e) => Array.isArray(e) && e[0] === '{}' && e.length === 1
  const whole0 = (e) => { const k = literalInt(e); return k !== null && k >= 0 && k <= ARRAY_LENGTH_TOP }
  const storeBitsOf = (e) => e === undefined ? 10 : (whole0(e) || typeof e === 'string' || Array.isArray(e) && RISING.has(e[0]) ? 0 : 8) | (boolish(e) ? 1 : 0) | (onlyBool(e) ? 0 : 2) | (emptyLit(e) || isNullishLit(e) ? 0 : 4)
  const declareIn = (scope, name) => {
    let d = declared.get(scope)
    if (!d) declared.set(scope, d = new Map())
    if (d.has(name)) return d.get(name)
    const key = nextBinding++
    bindingScope[key] = scope
    d.set(name, key)
    const keys = nameKeys.get(name)
    if (keys === undefined) nameKeys.set(name, key)
    else if (typeof keys === 'number') nameKeys.set(name, [keys, key])
    else keys.push(key)
    return key
  }
  // Module bindings a top-level statement assigns unconditionally (`straight`:
  // the statement position of a top, not under a branch, loop or closure).
  // Such a binding is initialized like a declared one where no read runs before
  // that statement (`settleAssumed`, over the settled kinds).
  const initWrites = new Set()
  const risingStores = []            // flat scope/name/value/assigned records: the stores `rises` decides once every binding is declared
  const risingStore = (scope, name, e, assigned) => { if (!whole0(e) && !(storeBitsOf(e) & 8)) risingStores.push(scope, name, e, assigned) }
  const collect = (n, scope, straight = false) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === 'this') receiverScopes.add(scope)
    const given = straight && scope === MODULE ? givesName(n) : null
    if (given !== null) initWrites.add(given[1])
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < n.length; i++) {
        const d = n[i], name = typeof d === 'string' ? d : d?.[0] === '=' ? d[1] : null
        if (typeof name === 'string') {
          declareIn(scope, name)
          const bare = typeof d === 'string'
          writes.push(scope, name, bare ? null : d[2], bare, storeBitsOf(bare ? undefined : d[2]))
          if (!bare) risingStore(scope, name, d[2], false)
        }
        if (Array.isArray(d)) collect(d[2], scope)
      }
      return
    }
    else if (op === '=>') {
      // (a body a pass left a bare name, `() => C.a` once the class's static is a binding of its own, is written out as prepare writes it: a closure is known by its body, a node)
      if (!Array.isArray(n[2])) n[2] = ['{}', [';', ['return', n[2]]]]
      const id = closureId(n)
      // keyed by the parameter node, or by the body of an arrow with none: a null key would name every such arrow
      parent.set(id, scope); scopeOfParams.set(n[1] ?? n[2], id)
      const pn = paramNames(n[1])
      for (const p of pn) if (p != null) paramKeys.add(declareIn(id, p))
      if (pn.restName != null) paramKeys.add(declareIn(id, pn.restName))
      const defaults = closureDefaults[id]
      if (defaults) for (const name in defaults) collect(defaults[name], id)
      collect(n[2], id)
      return
    }
    else if (op === 'catch' && typeof n[2] === 'string') declareIn(scope, n[2])
    if (MUTATE_OPS.has(op) && typeof n[1] === 'string') writes.push(scope, n[1], straight && scope === MODULE && op === '=' ? n[2] : null, false,
      op === '=' ? storeBitsOf(n[2]) : op === '++' || op === '+=' && whole0(n[2]) ? 6 : 14)
    if (op === '=' && typeof n[1] === 'string') risingStore(scope, n[1], n[2], true)
    // Writes make an empty literal a dictionary unless it has a materialized schema.
    if (MUTATE_OPS.has(op) && Array.isArray(n[1]) && (n[1][0] === '[]' || n[1][0] === '.')) { let root = n[1][1]; while (Array.isArray(root) && root[0] === '[]') root = root[1]; if (typeof root === 'string') dictUses.push(scope, root) }
    if (op === '()' && n[1] === 'Object.assign') { const t = args(n[2])[0]; if (typeof t === 'string') dictUses.push(scope, t) }
    for (let i = 1; i < n.length; i++) collect(n[i], scope, straight && (op === ';' || op === ',' || op === '('))
  }
  const dictUses = [], dictKeys = new Set()   // flat scope/root pairs, then their resolved binding keys
  for (const f of funcs) {
    for (const p of f.sig.params) paramKeys.add(declareIn(f.name, p.name))
    if (f.rest) paramKeys.add(declareIn(f.name, f.rest))
    if (f.defaults) for (const name in f.defaults) collect(f.defaults[name], f.name)
    collect(f.body, f.name)
  }
  for (const top of tops) collect(top, MODULE, true)
  // Declarations own identity. Solver and queries reuse the same id instead
  // of probing a second table or constructing/hashing scoped strings.
  const keyIn = (scope, name) => declared.get(scope)?.get(name)
  /** The key of `name` read in `current`'s scope chain, or null for a name from outside the program. */
  const keyOf = (name, scope = current ?? MODULE) => {
    for (let s = scope; ; s = parent.get(s) ?? MODULE) {
      const key = keyIn(s, name)
      if (key !== undefined) return activeCtx !== null && s === activeCtx.fn ? ctxKey(activeCtx, key) : key
      if (s === MODULE) return null
    }
  }
  const ctxKey = (ctx, key) => {
    let k = ctx.keys.get(key)
    if (k === undefined) {
      k = nextBinding++; ctxBase[k] = key; bindingScope[k] = bindingScope[key]; ctx.keys.set(key, k)
      // (what the text says of the name holds in every construction: its one definition, that it is a parameter, that a closure assigns it)
      definitions[k] = definitions[key]
      if (paramKeys.has(key)) paramKeys.add(k)
      if (outerAssigned.has(key)) outerAssigned.add(k)
    }
    return k
  }
  const paramKey = (scope, name) => { const key = keyIn(scope, name); return activeCtx !== null && scope === activeCtx.fn ? ctxKey(activeCtx, key) : key }
  /** An initializer walked under the join from now on: its contexts' bindings join the base keys as a walk would, losing what the join loses. */
  const joinContexts = (fn) => {
    if (plainInits.has(fn)) return
    plainInits.add(fn); move(CALL, callNo(fn, CONTEXTS))
    for (const c of initContexts.get(fn)?.values() ?? []) for (const [base, key] of c.keys) { raise(kinds, base, kindAt(key) ?? K.NONE); raise(incoming, base, incoming[key] ?? K.NONE) }
  }
  /** The context an initializer runs in for its `self` argument: one layout's, or null for a receiver of several or none. */
  const initContextFor = (fn, self) => {
    if (!isInit(fn)) return null
    // A receiver of no kind yet is no receiver: a round before the factory's call.
    if (tagOf(self) === K.NONE) return null
    const sid = sidOf(self)
    if (sid === UNKNOWN || isNullable(self)) { joinContexts(fn); return null }
    let m = initContexts.get(fn)
    if (!m) initContexts.set(fn, m = new Map())
    let c = m.get(sid)
    if (!c) { m.set(sid, c = { fn, layout: sid, keys: new Map() }); move(CALL, callNo(fn, CONTEXTS)) }
    return c
  }

  /** The context a class's factory runs in for one call of it: the object it makes there is that
   *  call's own construction site, as it is where the inliner splices the factory into the call. */
  const factoryContextFor = (fn, node) => {
    if (!funcByName.has(fn + INIT_SUFFIX)) return null
    let m = initContexts.get(fn)
    if (!m) initContexts.set(fn, m = new Map())
    let c = m.get(node)
    if (!c) { m.set(node, c = { fn, keys: new Map(), made: new Map(), result: K.NONE }); move(CALL, callNo(fn, CONTEXTS)) }
    return c
  }

  let current = null  // the scope (and result key) of the function being walked; null at module scope
  // A loop of the module's own statements stands in a function of its own (prepare/module-code.js), called once, where
  // it stood. What it does the module does, before any function runs: the walk takes it there (`walkStart`), under the
  // function's names.
  const startLoop = (n) => { const f = Array.isArray(n) && n[0] === '()' && typeof n[1] === 'string' ? funcByName.get(n[1]) : undefined; return f !== undefined && f.start ? f : null }
  let starting = false
  let tries = 0       // the `try` bodies around the statement being walked
  const atStart = () => current === null || starting
  // A global the plan declared without a declaration statement (a function
  // property flattened to a module global, plan/scope.js flattenFuncNamespaces)
  // is a module binding named by its writes: undefined until the first one,
  // unless a top-level statement assigns it unconditionally (`initWrites`).
  // Every seeding of the kinds starts it so (`seed`, below).
  const undeclaredGlobals = [], writtenGlobals = new Set(), assumedInit = new Map()   // (name → key: assumed written before any read)
  for (let i = 0; i < writes.length; i += 5) {
    const scope = writes[i], name = writes[i + 1]
    if (moduleGlobals.has(name) && keyOf(name, scope) === null) {
      const key = declareIn(MODULE, name)
      writtenGlobals.add(key)
      if (!initWrites.has(name)) undeclaredGlobals.push(key)
      else assumedInit.set(name, key)
    }
  }
  // Resolved once every binding is declared: a global named by its writes is
  // a dictionary too when a computed key stores into it.
  for (let i = 0; i < dictUses.length; i += 2) { const scope = dictUses[i]; current = scope === MODULE ? null : scope; const key = keyOf(dictUses[i + 1]); if (key !== null) dictKeys.add(key) }
  current = null
  const storeBits = []               // dense binding id → the bits of its stores by syntax
  for (const key of paramKeys) storeBits[key] = 14
  for (let i = 0; i < writes.length; i += 5) {
    const key = keyOf(writes[i + 1], writes[i])
    if (key !== null) storeBits[key] = (storeBits[key] ?? 0) | writes[i + 4]
  }
  // (a name given another's value rises where that one does: all of them do till one store does not. A name assigned a
  // product or a sum of names may come back into it, `p = p * 100`, and pass every index in a few rounds)
  for (let again = true; again;) {
    again = false
    for (let i = 0; i < risingStores.length; i += 4) {
      const scope = risingStores[i], e = risingStores[i + 2]
      current = scope === MODULE ? null : scope
      const key = keyOf(risingStores[i + 1])
      if (key === null || storeBits[key] & 8) continue
      const bits = !rises(e) ? 8 : !scales(e) ? 0 : risingStores[i + 3] ? 8 : 16
      if ((storeBits[key] | bits) !== storeBits[key]) { storeBits[key] |= bits; again = true }
    }
  }
  current = null
  // The module's own bindings that hold dictionaries alone (module/object.js `{}`): keys are written into them, and
  // an empty literal is all the program ever gives them, null and undefined apart. The
  // declaration alone does not say so: `let st = {}` given `{ x: 1 }` by a function holds that object, no table of keys.
  const dictGlobals = new Set()
  for (const [name, key] of declared.get(MODULE) ?? [])
    if (dictKeys.has(key) && !writtenGlobals.has(key) && !(storeBits[key] & 4)) dictGlobals.add(name)
  // The module bindings a function assigns. Any call may run that function, so
  // within a function's walk such a binding holds no straight-line fact and no
  // proof a guard gave, as one a closure assigns holds none (`closureAssigned`):
  // `X = 1; w(); return X + 1` read a Number where `w` had stored a string.
  // So does a function's binding a closure assigns (`outerAssigned`), within
  // the walk of any scope but its own: a closure reading it may call the one
  // that assigns it (`if (p == null) return; drop(); kernel(p)`, `drop = () =>
  // { p = undefined }` made beside it). The declaring scope's own walk drops
  // its facts where it makes that closure (`closureAssigned`).
  const fnAssigned = new Set(), outerAssigned = new Set()
  for (let i = 0; i < writes.length; i += 5) {
    if (writes[i] === MODULE) continue
    const key = keyOf(writes[i + 1], writes[i])
    if (key === null) continue
    if (bindingScope[key] === MODULE) fnAssigned.add(key)
    else if (bindingScope[key] !== writes[i]) outerAssigned.add(key)
  }
  // A binding's one definition: its declaration's value, or the one value a
  // statement of the module assigns it where no read sees it unassigned
  // (`let HIGH` then `HIGH = 1`: the bare declaration writes nothing a read finds).
  const definitions = []             // dense binding id → one definition, null after another write
  const unseen = (scope, name, bare) => bare === true && scope === MODULE && moduleAssigned().has(name)
  for (let i = 0; i < writes.length; i += 5) {
    const scope = writes[i], name = writes[i + 1], value = writes[i + 2], bare = writes[i + 3]
    const key = keyOf(name, scope)
    if (key !== null && !unseen(scope, name, bare)) definitions[key] = definitions[key] !== undefined || value == null ? null : [scope, value]
  }
  // Only a single object-literal definition or a name alias can participate in
  // `onlyRead`. Other bindings cannot reach that proof, so their mentions need
  // no occurrence records. Keep every use of the candidates, including writes.
  // Records are flat triples of holder node, child index and its parent.
  const nameSites = new Map()
  const mention = (n, up) => {
    if (!Array.isArray(n) || n[0] === 'str') return
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (typeof c === 'string') {
        const key = nameKeys.get(c)
        if (typeof key !== 'number') continue
        const value = definitions[key]?.[1]
        if (typeof value !== 'string' && !(Array.isArray(value) && value[0] === '{}')) continue
        let l = nameSites.get(c); if (!l) nameSites.set(c, l = [])
        l.push(n, i, up)
      }
      else mention(c, n)
    }
  }
  for (const f of funcs) { mention(f.body, null); if (f.defaults) for (const d of Object.values(f.defaults)) mention(d, null) }
  for (const top of tops) mention(top, null)
  // The object literal a name holds for good, its fields never stored to: a
  // name of one definition whose every mention reads a field by name
  // (`idx.HIGH`) or declares an alias held the same way. Any other mention
  // (an argument, a store, a computed key, a value handed on) may write it.
  const soleKey = (name) => { const key = nameKeys.get(name); return typeof key === 'number' ? key : null }
  const onlyRead = (name, seen) => {
    const key = soleKey(name), def = key === null ? null : definitions[key]
    if (!def || seen.has(key)) return false
    seen.add(key)
    const sites = nameSites.get(name)
    for (let j = 0; sites && j < sites.length; j += 3) {
      const n = sites[j], i = sites[j + 1], up = sites[j + 2]
      if (n[0] === '=' && i === 1 && n[2] === def[1]) continue                                                               // its own definition
      if (n[0] === '.' && i === 1 && typeof n[2] === 'string' && !(up && MUTATE_OPS.has(up[0]) && up[1] === n)) continue   // a field read
      if (n[0] === '=' && i === 2 && typeof n[1] === 'string' && up && (up[0] === 'let' || up[0] === 'const') && onlyRead(n[1], seen)) continue   // an alias, read the same way
      return false
    }
    return true
  }
  const heldLiteral = (name) => {
    let root = name, def = null
    for (const seen = new Set(); ;) {
      const key = soleKey(root)
      def = key === null || seen.has(key) ? null : definitions[key]
      if (!def) return null
      seen.add(key)
      if (typeof def[1] !== 'string') break
      root = def[1]
    }
    return Array.isArray(def[1]) && def[1][0] === '{}' && objectLiteral(def[1]) && onlyRead(root, new Set()) ? def[1] : null
  }
  // `{ k: v, … }` of plain keys: no spread, no computed key, no accessor.
  const objectLiteral = (n) => { for (let i = 1; i < n.length; i++) { const p = n[i]; if (typeof p !== 'string' && !(Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string')) return false } return n.length > 1 }
  const fieldOf = (lit, prop) => { for (let i = 1; i < lit.length; i++) { const p = lit[i]; if (Array.isArray(p) && p[0] === ':' && p[1] === prop) return p[2]; if (p === prop) return p } return undefined }
  // What `read(scope, expression, seen)` makes of the expression `node` stands for: through names of one definition
  // and the fields of literals held for good; null where a name on the way has another.
  const atDefinition = (scope, node, read, seen = null) => {
    if (typeof node === 'string') {
      const key = keyOf(node, scope), def = definitions[key]
      if (!def || seen?.has(key)) return null
      ;(seen ??= new Set()).add(key)
      return atDefinition(def[0], def[1], read, seen)
    }
    // a field of a literal held for good is what the literal wrote there
    if (Array.isArray(node) && node[0] === '.' && typeof node[1] === 'string' && typeof node[2] === 'string') {
      const lit = heldLiteral(node[1]), field = lit === null ? undefined : fieldOf(lit, node[2])
      return field === undefined ? null : atDefinition(MODULE, field, read, seen)
    }
    return read(scope, node, seen)
  }
  const staticValue = (scope, node, seen = null) => atDefinition(scope, node, numberOf, seen)
  const numberOf = (scope, node, seen) => {
    // an exact function of `Math` over numbers held for good (`PI32 = Math.fround(3.14…)`)
    if (Array.isArray(node) && node[0] === '()' && node.length === 3 && EXACT_MATH.has(node[1])) return staticMathValue(scope, node, seen)
    return Array.isArray(node) && node[0] == null ? node[1] : typeof node === 'number' ? node : null
  }
  // (null, undefined or a truth value: the literal's node)
  const atomOf = (_, node) => Array.isArray(node) && node.length === 2 && (node[0] === 'bool' || node[0] == null && (node[1] == null || typeof node[1] === 'boolean')) ? node : null
  // Only this branch needs an argument callback's captured scope and visited names.
  const staticMathValue = (scope, node, seen) => {
    const args = Array.isArray(node[2]) && node[2][0] === ',' ? node[2].slice(1) : [node[2]]
    const vals = args.map(a => staticValue(scope, a, seen ? new Set(seen) : null))
    const v = vals.every(x => typeof x === 'number') ? EXACT_MATH.get(node[1])(...vals) : NaN
    return v === v ? v : null
  }
  // An integer a name holds for good is known from the first round on, a function's
  // own among them: a first round that cannot bound a loop, an index or a call's
  // argument by the name joins an absent that never leaves.
  // Any number a name holds for good is what a module name's reads fold to (compile/plan/scope.js).
  // A name that holds null, undefined or a truth value for good is read as that literal (compile/plan/held-atoms.js).
  const held = new Map(), heldAtoms = new Map()
  for (const [name, keys] of nameKeys) {
    const def = typeof keys === 'number' ? definitions[keys] : null
    if (!def) continue
    const atom = atDefinition(def[0], def[1], atomOf)
    if (atom !== null) { heldAtoms.set(name, atom); continue }
    const v = staticValue(def[0], def[1])
    if (Number.isInteger(v)) ints.set(name, v)
    if (typeof v === 'number') held.set(name, v)
  }
  // A function's return expressions (an expression body is its own), not a nested closure's.
  const returnsOf = new Map()
  const returnsOfFn = (name) => { let list = returnsOf.get(name); if (!list) returnsOf.set(name, list = funcByName.get(name)?.body == null ? [] : returnExprs(funcByName.get(name).body)); return list }
  // The count of a typed array expression, the bytes of the buffer under it and
  // of an element, fixed for its life: an allocation of one length the walk
  // bounds to a single integer (a literal, an integer name, a parameter's hull),
  // a view of the whole buffer of such an array (`new Uint32Array(f64.buffer)`),
  // what such an array's methods answer (`x.map(f)`), a name of one definition,
  // a call of a function whose every return is such an array (`x = uniform(N)`).
  // null where unknown.
  const TYPED_BYTES = [1, 1, 2, 2, 4, 4, 4, 8]   // by TYPED_ELEM_CODE
  const typedShapeOf = (scope, e, seen = null) => {
    if (typeof e === 'string') {
      const key = keyOf(e, scope), def = key === null ? undefined : definitions[key]
      // a parameter: the size every call passes it (paramShapeOf)
      if (!def && key !== null && paramKeys.has(key) && typeof bindingScope[key] === 'string') return paramShapeOf(bindingScope[key], e)
      if (!def || seen?.has(key)) return null
      ;(seen ??= new Set()).add(key)
      return typedShapeOf(def[0], def[1], seen)
    }
    // a field of objects whose every store of that name was an array of one size
    if (Array.isArray(e) && e[0] === '.' && typeof e[1] === 'string' && typeof e[2] === 'string') return slotShapeOf(scope, e[1], e[2])
    // what a method of an array of one size answers: the receiver itself (`fill`), a view of the elements
    // between literal ends (`SHIFT1.subarray(4)`) over the receiver's buffer, a copy of them (`slice`) or
    // of every one (`map`) in a buffer of its own
    if (Array.isArray(e) && e[0] === '()' && Array.isArray(e[1]) && e[1][0] === '.' && typeof e[1][2] === 'string') {
      const method = e[1][2], cut = method === 'subarray' || method === 'slice'
      const under = (cut || keepsTypedLength(method)) && !builtinReceiverMayHaveOwn(K.TYPED, method) ? typedShapeOf(scope, e[1][1], seen) : null
      if (!under || RECEIVER_TYPED_RESULT_METHODS.has(method)) return under
      const args = argList(e[2]), n = under.len
      const end = (a, dflt) => a === undefined ? dflt : Array.isArray(a) && a[0] == null && Number.isInteger(a[1]) ? (a[1] < 0 ? Math.max(n + a[1], 0) : Math.min(a[1], n)) : null
      const from = cut ? end(args[0], 0) : 0, to = cut ? end(args[1], n) : n
      if (from === null || to === null) return null
      const len = Math.max(to - from, 0)
      return { len, bytes: method === 'subarray' ? under.bytes : len * under.size, size: under.size }
    }
    if (!Array.isArray(e) || e[0] !== '()' || typeof e[1] !== 'string') return null
    // `X.from(array)`, `new X(array)`: an element for each of the array's
    const from = TYPED_STATIC.exec(e[1])
    if (from) {
      const args = argList(e[2]), size = TYPED_BYTES[TYPED_ELEM_CODE[from[1]]], n = args.length && size ? arrayCount(scope, args[0]) : null
      return n === null ? null : { len: n, bytes: n * size, size }
    }
    const m = e[1].startsWith('new.') ? TYPED_CTOR.exec(e[1]) : null
    if (m) {
      const args = argList(e[2]), size = TYPED_BYTES[TYPED_ELEM_CODE[m[1]]]
      if (args.length !== 1 || !size) return null
      const a = args[0], count = m[2] ? null : arrayCount(scope, a)
      if (count !== null) return { len: count, bytes: count * size, size }
      if (Array.isArray(a) && a[0] === '.' && a[2] === 'buffer' && typeof a[1] === 'string') {
        const under = typedShapeOf(scope, a[1], seen)
        return under && under.bytes % size === 0 ? { len: under.bytes / size, bytes: under.bytes, size } : null
      }
      if (m[2]) return null   // a view of a buffer the walk cannot size
      const r = spanOf(a, scope === MODULE ? null : scope)
      return r && r[0] === r[1] && r[0] >= 0 ? { len: r[0], bytes: r[0] * size, size } : null
    }
    if (!funcByName.has(e[1])) return null
    seen ??= new Set()   // return arms share one conservative traversal, as aliases do
    // (a call the traversal is already inside, a recursion's own, adds no size: unknown)
    const call = '()' + e[1]
    if (seen.has(call)) return null
    seen.add(call)
    let shape = null
    for (const r of returnsOfFn(e[1])) { const s = r == null ? null : typedShapeOf(e[1], r, seen); if (s === null || (shape !== null && !sameShape(s, shape))) return null; shape = s }
    return shape
  }
  const typedLenOf = (scope, e) => typedShapeOf(scope, e)?.len ?? null
  /** The count of the array `a` is, where it is one for good: a literal's, a cell's fixed length; else null. */
  const arrayCount = (scope, a) => {
    if (Array.isArray(a) && a[0] === '[') { const n = literalCount(a); return n >= 0 ? n : null }
    const key = typeof a === 'string' ? keyOf(a, scope) : null, k = key === null ? null : kindAt(key)
    const n = k == null || tagOf(k) !== K.ARRAY ? -1 : fixedLen(k)
    return n >= 0 ? n : null
  }
  // The shape of `obj.prop` where obj holds objects of known shapes whose slot of that name the
  // walk saw every store into (no host, lost or folded layout, no accessor): one size for all.
  const slotShapeOf = (scope, obj, prop) => {
    const key = keyOf(obj, scope), k = key === null ? K.NONE : kindAt(key) ?? K.NONE
    if (tagOf(core(k)) !== K.OBJECT || paramOf(k) === UNKNOWN || accessorAt(prop)) return null
    let shape = null
    for (const sid of shapesOf(paramOf(k))) {
      meet(SITE, sid)
      if (lostSchema(sid) || openSchemas.has(sid) || foldedLayouts.has(layouts[sid])) return null
      const i = schemas[sid].indexOf(prop), s = i < 0 ? undefined : slotShapes[sid]?.[i], held = i < 0 ? K.NONE : slots(sid)[i]
      // every object of the shape holds an array there: no other kind, no absent or nullish value
      if (tagOf(held) !== K.TYPED || hasTag(held, K.NULLISH) || hasTag(held, K.ABSENT)) return null
      if (s === undefined || s.len < 0 || (shape !== null && !sameShape(s, shape))) return null
      shape = s
    }
    return shape
  }
  // A read of an array the call reading it is still building: what the host
  // stores into an array it holds between calls (the opening `ownElems` leaves
  // out) cannot be in it. The receiver is a binding of the function walked,
  // of one definition, an array the definition makes (a literal without a
  // spread, `Array.from`, `Array.of`, `new Array`); no closure mentions it, and
  // every mention indexes it, reads its length, pushes onto it or is the
  // value returned, as it is or inside literals; the body never suspends. So
  // only the return hands it out, and the call reads nothing after.
  const makesArray = (e) => Array.isArray(e) && (e[0] === '[' && e.every((x, i) => i === 0 || !(Array.isArray(x) && x[0] === '...')) ||
    e[0] === '()' && BUILDS.has(e[1]))
  const buildingMemo = new Map()   // binding key → whether it holds an array its call builds
  const buildingRead = (name) => {
    if (typeof name !== 'string' || current === null) return false
    let key
    for (let s = current; key === undefined && s !== MODULE; s = parent.get(s) ?? MODULE) key = keyIn(s, name)
    if (key === undefined || bindingScope[key] !== current) return false
    let ok = buildingMemo.get(key)
    if (ok === undefined) buildingMemo.set(key, ok = building(name, key))
    return ok
  }
  const building = (name, key) => {
    const def = definitions[key], body = typeof current === 'string' ? funcByName.get(current)?.body : closureBodies[current]
    if (!def || !makesArray(def[1]) || body == null) return false
    let ok = true
    // `ret`: n is the return or a literal inside its value; `inner`: inside a closure
    const walk = (n, up, ret, inner) => {
      if (!ok || !Array.isArray(n) || n[0] === 'str' || n[0] == null) return
      const op = n[0]
      if (!inner && (op === 'await' || op === 'yield' || op === 'yield*')) { ok = false; return }
      const inside = inner || op === '=>', r = op === 'return' || ret && RETURNED.has(op)
      for (let i = 1; i < n.length && ok; i++) {
        const c = n[i]
        if (c !== name) { walk(c, n, r, inside); continue }
        if ((op === ':' && i === 1) || (op === '.' && i === 2)) continue   // a key, not the binding
        const callee = up !== null && up[0] === '()' && up[1] === n
        ok = !inside && (r ||
          op === '=' && i === 1 && n[2] === def[1] && up !== null && (up[0] === 'let' || up[0] === 'const') ||
          op === '[]' && i === 1 && n.length === 3 && !callee ||
          op === '.' && i === 1 && (n[2] === 'length' && !callee || n[2] === 'push' && callee))
      }
    }
    walk(body, null, false, false)
    return ok
  }
  // A loop body that runs no code of the program's but its own statements: no
  // call or construction (a closure may rebind what it captured, a method may
  // shrink its receiver; `Math.*` of pure operands runs none), no read of a
  // member a getter of its name may serve (a computed key, any getter), and,
  // in a program that may define `valueOf`/`toString` (`conversions`: the
  // compile's census), no operator converting an operand that may be an
  // object (`+o` runs valueOf). An operand is primitive where it is a literal,
  // a name or a slot of primitive kinds, a converting operator's result, an
  // element of a typed array or of an array of primitive elements, or a length.
  // Decided once per loop each round from the kinds of that round (a body
  // impure under wider kinds stays impure, so the last round's answer is the
  // emitter's); the stores to a name's length are the loop's syntax, read once.
  const primitiveKinds = (k) => k != null && (k & TAGS) !== 0 && (k & TAGS & ~PRIMITIVE_BITS) === 0
  const nameKind = (e) => { const key = typeof e === 'string' ? keyOf(e) : null; return key === null ? null : kindAt(key) ?? K.NONE }
  const sequenceTag = (t) => t === K.ARRAY || t === K.TYPED || t === K.STRING
  // The names the program defines an accessor for, wherever it does: a class, its statics, a literal, a module's
  // live binding (a store runs a setter as a read runs a getter; a computed key may be any of them).
  const accessorAt = (prop) => accessorNames?.has(prop) === true || accessors?.has(prop) === true
  const accessorAnywhere = () => accessorNames?.size > 0 || accessors?.size > 0
  const mathCall = (m) => m[0] === '()' && typeof m[1] === 'string' && m[1].startsWith('math.') && argList(m[2]).every(pureOperand)
  const pureOperand = (e) => {
    if (typeof e === 'number' || e == null) return true
    if (typeof e === 'string') return !conversions || primitiveKinds(nameKind(e))
    if (!Array.isArray(e)) return false
    if (e[0] == null || e[0] === 'str' || e[0] === 'bool' || e[0] === '!' || e[0] === 'typeof') return true
    if (e[0] === '[]' && e.length === 3) {
      const r = nameKind(e[1]), t = r === null ? K.NONE : tagOf(core(r))
      if (!pureOperand(e[2])) return false
      if (t === K.TYPED || t === K.STRING) return true
      if (t === K.ARRAY) return !conversions || paramOf(r) !== UNKNOWN && primitiveKinds(elems[cellRead(paramOf(r))])
      return !accessorAnywhere() && !conversions && (typeof e[1] === 'string' || pureOperand(e[1]))
    }
    if (e[0] === '.' && e.length === 3) {
      if (typeof e[2] !== 'string' || accessorAt(e[2]) || !(typeof e[1] === 'string' || pureOperand(e[1]))) return false
      const r = nameKind(e[1]), t = r === null ? K.NONE : tagOf(core(r))
      if (e[2] === 'length' && sequenceTag(t)) return true
      if (!conversions) return true
      return t === K.OBJECT && paramOf(r) !== UNKNOWN && slotKeyList(paramOf(r), e[2]).every(key => primitiveKinds(kindAt(key)))
    }
    if (CONVERTING_RESULTS.has(e[0]) || e[0] === '?:' || e[0] === '&&' || e[0] === '||' || e[0] === '??' || e[0] === ',') { for (let i = 1; i < e.length; i++) if (!pureOperand(e[i])) return false; return true }
    return mathCall(e)
  }
  // Walking a built-in sequence, a table built from one or a `for...of`
  // over one, runs no iterator of the program's. (A Map's entries are read by
  // index, which a getter on an element may answer: only a Map copies as a table.)
  // (a name no value has reached yet holds the question open: the read this
  // proves gives that name its value, and the round that sees it answers.)
  const walksBuiltin = (name, of = WALKED) => { const k = typeof name === 'string' ? nameKind(name) : null; return k !== null && (k === K.NONE || of.has(tagOf(core(k)))) }
  const builtinCall = (m) => {
    const f = m[1], args = argList(m[2])
    if (f === '__coll_start' || f === '__coll_next' || f === '__coll_key' || f === '__coll_val') return true
    if (f === 'new.Set' || f === '__iter_arr') return args.length === 0 || (args.length === 1 && walksBuiltin(args[0]))
    if (f === 'new.Map') return args.length === 0 || (args.length === 1 && walksBuiltin(args[0], new Set([K.MAP])))
    // A typed array made of a count: its cells, zeroed.
    if (typeof f === 'string' && f.startsWith('new.') && TYPED_CTOR.test(f)) return args.length === 0 || (args.length === 1 && plainOperand(args[0]))
    // `Object.assign` among objects, where the program defines no accessor: it stores slots.
    if (f === 'Object.assign') return !accessorAnywhere() && args.length > 0 && args.every(a => Array.isArray(a) ? a[0] === '{}' : walksBuiltin(a, PLAIN_OBJECTS))
    if (!Array.isArray(f) || f[0] !== '.' || typeof f[1] !== 'string' || typeof f[2] !== 'string' || memberMayBeOwn(f[2])) return false
    const k = nameKind(f[1]), t = k === null ? K.NONE : tagOf(core(k))
    return k !== null && (k === K.NONE || TABLE_METHODS[t]?.has(f[2]) === true && !builtinReceiverMayHaveOwn(t, f[2]))
  }
  const bodyRunsCode = (body) => {
    let runs = false
    const walk = (m) => {
      if (runs || !Array.isArray(m)) return
      if (m[0] === '=>' || m[0] === 'new') { runs = true; return }
      if (m[0] === '()') {
        if (builtinCall(m)) { for (const a of argList(m[2])) walk(a); return }
        if (!mathCall(m)) runs = true
        return
      }
      if (CONVERTING_RESULTS.has(m[0]) && conversions) { for (let i = 1; i < m.length; i++) if (!pureOperand(m[i])) { runs = true; return } }
      if (m[0] === '.' && m.length === 3 && (typeof m[2] !== 'string' || accessorAt(m[2]))) { runs = true; return }
      if (m[0] === '[]' && m.length === 3 && accessorAnywhere()) { const r = nameKind(m[1]); if (r === null || !sequenceTag(tagOf(core(r)))) { runs = true; return } }
      for (let i = 1; i < m.length; i++) walk(m[i])
    }
    walk(body)
    return runs
  }
  // Whether a statement of a late build stays in the build: it runs no code of the program's
  // (another function would read the binding part built), and it holds no `return`, no `throw`
  // written, and no operation that makes one (a member of a value that may be missing, a
  // BigInt beside a Number): left early, the build leaves the binding part built, or empty,
  // where another function reads it. So the statements hold only
  // what stays: loops, tests, declarations and assignments to names; a value handed on (a name,
  // a literal of such values, a choice of them, an element of an array, a typed array or a
  // string that is there, a member of an object that is there); arithmetic, comparisons and
  // Math's functions over operands that convert nothing (`plainOperand`); the build's own
  // pushes and stores (`name`).
  const OPERAND_BITS = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | NULL_BITS
  const operandKind = (k) => k != null && (k & TAGS) !== 0 && (k & TAGS & ~OPERAND_BITS) === 0
  const thereKind = (e) => { const k = typeof e === 'string' ? nameKind(e) : null; return k !== null && (k & NULL_BITS) === 0 ? tagOf(k) : K.NONE }
  const literalValue = (m) => m[0] == null && (m[1] == null || typeof m[1] === 'number' || typeof m[1] === 'string' || typeof m[1] === 'boolean') || m[0] === 'str' || m[0] === 'bool' || m[0] === 'nan'
  // an operand of arithmetic that converts nothing and cannot throw: a Number, a string, a Boolean or a missing value, by its kind
  const plainOperand = (m) => {
    if (typeof m === 'number') return true
    if (typeof m === 'string') return operandKind(nameKind(m))
    if (!Array.isArray(m)) return false
    const op = m[0]
    if (literalValue(m)) return true
    if (op === '[]') {
      if (m.length !== 3 || !plainOperand(m[2])) return false
      const t = thereKind(m[1])
      return t === K.TYPED || t === K.STRING || t === K.ARRAY && paramOf(nameKind(m[1])) !== UNKNOWN && operandKind(elems[cellRead(paramOf(nameKind(m[1])))])
    }
    if (op === '.') return m.length === 3 && m[2] === 'length' && sequenceTag(thereKind(m[1]))
    if (op === '()') return mathCall(m) && argList(m[2]).every(plainOperand)
    if (!ARITHMETIC.has(op) && !CHOICES.has(op)) return false
    for (let i = 1; i < m.length; i++) if (!plainOperand(m[i])) return false
    return true
  }
  const propsOf = (m) => m.length === 2 && Array.isArray(m[1]) && m[1][0] === ',' ? m[1].slice(1) : m.slice(1)
  const staysIn = (m, name) => {
    if (m == null || typeof m === 'number' || typeof m === 'string') return true
    if (!Array.isArray(m)) return false
    const op = m[0]
    if (literalValue(m)) return true
    const rest = (from) => { for (let i = from; i < m.length; i++) if (!staysIn(m[i], name)) return false; return true }
    if (op === 'let' || op === 'const') { for (let i = 1; i < m.length; i++) { const d = m[i]; if (typeof d !== 'string' && !(Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && staysIn(d[2], name))) return false } return true }
    // (a name takes any value, and a Number's update is arithmetic; the build's own store takes its key and its value)
    if (op === '=') return typeof m[1] === 'string' ? m[1] !== name && rest(2)
      : Array.isArray(m[1]) && m[1][0] === '[]' && m[1].length === 3 && m[1][1] === name && plainOperand(m[1][2]) && rest(2)
    if (MUTATE_OPS.has(op)) return typeof m[1] === 'string' && m[1] !== name && plainOperand(m[1]) && (m.length < 3 || plainOperand(m[2]))
    if (op === '[') return rest(1)
    if (op === '=>') return true   // (made, not run)
    // an object literal of plain names (a block holds statements)
    if (op === '{}') { const ps = propsOf(m); return ps.length > 0 && ps.every(q => Array.isArray(q) && q[0] === ':') ? ps.every(q => typeof q[1] === 'string' && staysIn(q[2], name)) : rest(1) }
    if (op === '[]') return m.length === 3 && sequenceTag(thereKind(m[1])) && plainOperand(m[2])
    if (op === '.') { const t = thereKind(m[1]); return m.length === 3 && typeof m[2] === 'string' && (m[2] === 'length' && sequenceTag(t) || t === K.OBJECT && !accessorAt(m[2])) }
    if (op === '()') return Array.isArray(m[1]) && m[1][0] === '.' && m[1][1] === name && m[1][2] === 'push' ? argList(m[2]).every(a => staysIn(a, name)) : plainOperand(m)
    if (ARITHMETIC.has(op)) return plainOperand(m)
    return (CHOICES.has(op) || STATEMENTS.has(op)) && rest(1)
  }
  const lengthStores = new WeakMap()   // body → the stores that may write a length: receiver, computed key (a syntactic fact)
  const lengthStoresOf = (body) => {
    if (!Array.isArray(body)) return []   // (a loop a splice left nothing in)
    let found = lengthStores.get(body)
    if (found) return found
    found = []
    const walk = (m) => {
      if (!Array.isArray(m)) return
      // a store to `.length`, or under a computed key that may be `'length'`
      if (MUTATE_OPS.has(m[0]) && Array.isArray(m[1])) {
        const t = m[1]
        if (t[0] === '.' && t[2] === 'length') found.push([t[1], null])
        else if (t[0] === '[]' && literalKeyOf(t[2]) === null && !(Array.isArray(t[2]) && t[2][0] == null && typeof t[2][1] === 'number')) found.push([t[1], t[2]])
      }
      for (let i = 1; i < m.length; i++) walk(m[i])
    }
    walk(body)
    lengthStores.set(body, found)
    return found
  }
  // A store through another holder of the array moves its length too: a name of
  // the same cell, of no known cell, or no name at all (`o.list.length = 0`).
  const mayHold = (recv, arr) => {
    const k = typeof recv === 'string' ? nameKind(recv) : null, a = nameKind(arr)
    if (k === null || a === null || !celled(k) || !celled(a) || paramOf(k) === UNKNOWN || paramOf(a) === UNKNOWN) return true
    return cell(paramOf(k)) === cell(paramOf(a))
  }
  const numberKey = (key) => { const k = typeof key === 'string' ? nameKind(key) : null; return k !== null && tagOf(core(k)) === K.NUMBER }
  // (a store keyed by the loop's own counter, a Number its length bounds, extends none)
  const storesLength = (body, arr, counter) => lengthStoresOf(body).some(([recv, key]) =>
    key !== null && key === counter ? false : recv === arr || (!numberKey(key) && mayHold(recv, arr)))
  // A counter from 0 that its loop takes up by one, each round of which stores
  // into an array at it before any statement may take the round to its step
  // (`out[k] = v` in a copy): a store lands at an index the stores before it
  // reached, so it leaves no hole, where the loop's test and body run no code
  // of the program's, write no length and call no member that may shrink an
  // array (only `push`, which appends). → the receivers' names, or null.
  const appendCounters = new Map()   // counter → the receivers its rounds store at it, each with whether the stores alone lengthen it
  const stepStatements = (b) => Array.isArray(b) && b[0] === '{}' && b.length === 2 ? stepStatements(b[1]) : Array.isArray(b) && b[0] === ';' ? b.slice(1) : [b]
  const shrinksAny = (body) => some(body, m => m[0] === '()' && Array.isArray(m[1]) && m[1][0] === '.' && m[1][2] !== 'push')
  const appendReceivers = (n) => {
    const c = loopCounter(n), body = n[4]
    // (a split's tail starts where its main loop's stores stopped: the loop as written's start, plan/loops.js)
    const from = typeof n.splitFrom === 'number' ? [n.splitFrom, n.splitFrom] : c?.from
    if (!c || from[0] !== 0 || from[1] !== 0 || n[3]?.[0] !== '++' || !Array.isArray(body)) return null
    // (a store under a key that is no number may name `length`)
    if (bodyRunsCode(body) || bodyRunsCode(n[2]) || shrinksAny(body) || lengthStoresOf(body).some(([, key]) => key === null || key !== c.name && !numberKey(key))) return null
    // (each with whether the stores alone lengthen it there: a push through the name in the body adds rounds of its own)
    const out = new Map(), assigns = assignedIn(body)
    const pushes = (name) => some(body, m => m[0] === '()' && Array.isArray(m[1]) && m[1][0] === '.' && m[1][1] === name && m[1][2] === 'push')
    for (const s of stepStatements(body)) {
      if (Array.isArray(s) && s[0] === '=' && Array.isArray(s[1]) && s[1][0] === '[]' && typeof s[1][1] === 'string' && s[1][2] === c.name && !assigns.includes(s[1][1])) out.set(s[1][1], !pushes(s[1][1]))
      if (hasOwnContinue(s)) break
    }
    return out.size ? out : null
  }
  // A typed element read inside the count: the index's span within the length
  // the walk knows, or a counter the loop bounds by that array's length.
  // The walk's verdict for a read is kept by node (`presentReads`): a counter's
  // span and a length-bounded loop hold only while their loop is walked.
  const typedPresentAt = (node) => { const present = typedReadPresent(current ?? MODULE, node); presentRead(node, present); return present }
  const typedReadPresent = (scope, node) => {
    if (typeof node[1] !== 'string') return false
    const idx = node[2]
    if (typeof idx === 'string' && staysInside(idx, node[1], scope)) return true
    const len = typedLenOf(scope, node[1])
    if (len === null) return false
    const i = staticValue(scope, idx)
    const span = spanOf(idx) ?? (Number.isInteger(i) ? pointRange(i) : null)
    return span !== null && span[0] >= 0 && span[1] < len
  }
  const stmt = (n) => {
    site = n
    if (n == null) return
    if (typeof n === 'string') { expr(n); return }
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === 'let' || op === 'const') return decl(n)
    if (op === 'return') { if (current != null) raiseResult(current, n.length > 1 ? expr(n[1]) : NULLISH); return }
    if (op === ';' || op === '{}') {
      // A guard that leaves (`if (x == null) return`) proves its names for the
      // statements after it; a statement that always leaves ends the list:
      // what follows it never runs, so none of its values reach anything.
      const mark = rtop
      for (let i = 1; i < n.length; i++) {
        const from = missingCount
        markFilled(n, i)
        noteDefinite(n, i); stmt(n[i])
        const st = n[i]
        if (alwaysLeaves(st)) break
        // (one that reads through a receiver held only missing on every path through it throws: missingReads)
        let throws = false
        if (missingCount !== from) { missingFrom = from; throws = onEveryPath(st, missingSince) }
        if (throws || throwing.size) noteThrowing(st, throws)
        // (past a ladder of guards that leave, a switch's clauses, none of its tests held; what a later one writes is not what an earlier one tested)
        for (let g = st; Array.isArray(g) && g[0] === 'if' && alwaysLeaves(g[2]); g = g[3]) { proves(g[1], false); if (g[3] != null) rewritten(g[3]) }
      }
      unwind(mark)
      return
    }
    // A loop's test guards its body the way an `if` guards its branch.
    if (op === 'for') {
      stmt(n[1]); const loop = loopEnter(n); loopAssigns(n); branch++; flowPath++; selectedExpr(n[2], 0)
      const mark = rtop, counted = countedLoop(n), bounded = boundedLoop(n), index = !counted && bounded !== null && bounded.index
      const ranged = counted || index ? null : boundedCounter(n) ?? descendingCounter(n), appending = appendReceivers(n), counter = appending && loopCounter(n).name
      if (n[2] != null) proves(n[2], true)
      if (counted) { spans.set(counted[0], [counted[1], counted[2]]); exactTrips.push(exactTrip(n)); countedDepth++ }
      if (ranged) spans.set(ranged[0], [ranged[1], ranged[2]])
      if (appending) appendCounters.set(counter, appending)
      if (index) spans.set(bounded.name, [bounded.from, LENGTH_BOUND])
      if (bounded) below.set(bounded.name, bounded)
      stmt(n[4])
      if (counted) { spans.delete(counted[0]); exactTrips.pop(); countedDepth-- }
      if (ranged) spans.delete(ranged[0])
      if (appending) appendCounters.delete(counter)
      if (index) spans.delete(bounded.name)
      if (bounded) below.delete(bounded.name)
      // (the update runs after a body that ran: what it proves holds on no path past the loop)
      unwind(mark); selectedExpr(n[3], 0); unwind(mark); branch--; flowPath--
      loopExit(loop)
      return
    }
    if (op === 'if') {
      selectedExpr(n[1], 0)
      const truth = decided(n[1])
      decide(n, truth)
      if (truth === 'pending') return
      // The names the arms assign: each arm leaves one with what it assigned,
      // or with what its condition proved where it did not, and the statements
      // after the conditional read the join of the arms that reach them
      // (`if (ptr == null) ptr = 0` leaves a number; `if (typeof m === 'number')
      // m = new Array(m)` leaves an array). An arm that leaves reaches nothing.
      const keys = armKeys(n), entry = keys ? flowEntry(keys) : -1, masks = keys ? maskEntry(keys) : -1
      branch++
      const mark = rtop
      proves(n[1], true)
      const a = truth === false ? -1 : armExit(n[2], keys)
      unwind(mark); if (keys) { flowRestore(keys, entry); masksAgain(keys, masks) }
      proves(n[1], false)
      const b = truth === true ? -1 : armExit(n[3], keys)
      unwind(mark); if (keys) { flowRestore(keys, entry); masksEnd(keys, masks) }
      branch--
      if (keys) { joinArms(keys, a, b); noteExits(n, keys); exitStack.length = Math.min(a < 0 ? exitStack.length : a, b < 0 ? exitStack.length : b); flowStack.length = entry }
      return
    }
    if (op === 'while') { const loop = loopEnter(n); loopAssigns(n); branch++; flowPath++; selectedExpr(n[1], 0); const mark = rtop; proves(n[1], true); stmt(n[2]); unwind(mark); branch--; flowPath--; loopExit(loop); return }
    // Prepared try statements: `['catch', tryBody, param?, handler]`, `['finally', inner, cleanup]`.
    // What the block proves holds neither in the handler (it runs where the block
    // threw, past what it proved or before) nor past the statement, which the
    // handler may complete; nor does what the handler proves.
    if (op === 'catch') { const mark = apart('try'); tries++; stmt(n[1]); tries--; unwind(mark); if (typeof n[2] === 'string') declare(n[2], ANY); stmt(n[3]); rejoin(mark); return }
    if (op === 'finally') { const mark = apart('try'); tries++; stmt(n[1]); tries--; unwind(mark); stmt(n[2]); rejoin(mark); return }
    if (op === 'throw') { escape(expr(n[1])); return }
    if (op === 'unreachable') return   // the body of what no walk reached (compile/plan/unreached.js)
    if (op === 'delete') {
      // Prepared as `['delete', receiver, key]`. A static key on a fixed shape
      // is rejected downstream; a computed key may remove any slot.
      const r = storedInto(expr(n[1])), k = expr(n[2])
      if (tagOf(r) === K.ARRAY) { invalidateTuple(r); openLen(r, 'an element is deleted'); raiseHole(r) }
      if (tagOf(r) === K.OBJECT && paramOf(r) !== UNKNOWN) for (const sid of shapesOf(paramOf(r))) mayDelete(sid)
      else if (dictOrObject(r)) { for (const sid of shapesInCell(cell(paramOf(r)))) mayDelete(sid); if (cellLostObject.has(cell(paramOf(r)))) deleteAny() }
      else if (hasTag(r, K.OBJECT)) deleteAny()
      // A deleted field reads as absent: through a cell, on every shape it holds (as a store does).
      if (dictOrObject(r)) { const c = cell(paramOf(r)); for (const sid of shapesInCell(c)) { raiseAllSlots(sid, ABSENT); raiseSideWild(sid, ABSENT) } if (cellLostObject.has(c)) poisonAll(r, k, ABSENT) }
      else if (tagOf(r) === K.OBJECT || tagOf(r) === K.ANY) poisonAll(r, k, ABSENT)
      // a function's property: any of its names may be gone
      else if (knownClosure(r)) raiseClosureWild(r, ABSENT)
      return
    }
    // A break to a block's label leaves it with what held there: what follows
    // reads the join of its exits, as after a loop (the kind at its entry
    // joined with every kind the block assigns). A loop's own exit join
    // already covers a break to the loop's label.
    if (op === 'label') {
      if (!labelBreaks(n)) { stmt(n[2]); return }
      const block = loopEnter(n[2]), mark = apart('label'); stmt(n[2]); rejoin(mark); loopExit(block)
      return
    }
    if (op === 'break' || op === 'continue') return
    if (op === 'export') { for (let i = 1; i < n.length; i++) stmt(n[i]); return }
    const loop = current === null ? startLoop(n) : null
    if (loop !== null) walkStart(loop); else selectedExpr(n, 0)
  }
  // `['{}', …]` is an object literal when every child is a property (`[':', k, v]`,
  // a shorthand name, a spread); a block holds statements.
  const isLiteral = (n) => {
    if (n.length < 2) return false
    for (let i = 1; i < n.length; i++) { const p = n[i]; if (typeof p !== 'string' && !(Array.isArray(p) && (p[0] === ':' || p[0] === '...'))) return false }
    return true
  }
  const isBlock = (body) => Array.isArray(body) && body[0] === '{}' && !isLiteral(body)
  // The walk's flow-sensitive state, one function at a time (the fixpoint
  // walks each function and closure body on its own, then the module).
  // The parameters whose reads, so far in the walk, precede every reassignment
  // of them: a straight-line read sees the incoming kind. A loop that assigns a
  // parameter ends the region at its head (a read may follow the previous
  // iteration's store); a closure's body sees the join (it runs whenever).
  const pre = new Set()     // binding ids before their first reassignment
  // The bindings a straight-line assignment of the function's own body gave a
  // value (`x = +x` at entry; `s = String(s)`): the reads after it see that
  // kind alone. An assignment on a path (a branch, a loop body, an arm) ends
  // the region, as does a loop that assigns the name, at its head.
  const post = new Map()    // binding id → straight-line assigned kind
  // The bindings a closure made so far in this walk assigns. It may run at any
  // call from then on, so no straight-line fact, parameter region or proof holds
  // for them: a hoisted function declaration is made at the body's head, ahead of
  // the declarations of the names it assigns (`let called; function foo() {
  // called = true } foo()` reads `called` as the join, not as absent). One a loop
  // makes runs in the next round ahead of where the walk meets it, so from the
  // loop's head (`if (a != null) { if (h) h(); … } h = () => { a = null }`).
  const closureAssigned = new Set()
  // Whether a call here may assign the binding: no fact of it holds past one.
  const callAssigned = (key) => closureAssigned.has(key) || fnAssigned.has(key) || outerAssigned.has(key) && bindingScope[key] !== current
  // Whether the straight-line state follows a binding here.
  const followed = (key) => flowPath === 0 && current !== null && !callAssigned(key)
  let branch = 0            // the depth of paths (branches, loop bodies, arms) the walk is in
  // The depth of paths whose assignments the straight-line state cannot
  // follow: loops (an iteration's read may see the last one's store), handlers,
  // expression arms and defaults. A conditional statement's arms are followed
  // (the `if` statement's exit join).
  let flowPath = 0
  // The names a subtree assigns (`x = …`, `x += …`, a `let x = …`): structural, listed once per node.
  const assignsIn = (n, out) => {
    if (!Array.isArray(n)) return
    if (MUTATE_OPS.has(n[0]) && typeof n[1] === 'string') out.add(n[1])
    for (let i = 1; i < n.length; i++) assignsIn(n[i], out)
  }
  const assigned = new Map(), NO_ASSIGNED = []   // loop, closure, guarded arm or a condition's later operand → the names it assigns
  const assignedIn = (n) => { let l = assigned.get(n); if (!l) { const out = new Set(); assignsIn(n, out); assigned.set(n, l = out.size ? [...out] : NO_ASSIGNED) } return l }
  // The names the closures made in `n` assign, but those a round declares anew.
  const madeAssigns = new Map()
  const closuresAssign = (n) => {
    let l = madeAssigns.get(n)
    if (l) return l
    const out = new Set(), own = new Set()
    const walk = (m) => {
      if (!Array.isArray(m)) return
      if (m[0] === '=>') { assignsIn(m, out); return }
      if (m[0] === 'let' || m[0] === 'const') for (let i = 1; i < m.length; i++) own.add(Array.isArray(m[i]) ? m[i][1] : m[i])
      for (let i = 1; i < m.length; i++) walk(m[i])
    }
    walk(n)
    for (const name of own) out.delete(name)
    madeAssigns.set(n, l = out.size ? [...out] : NO_ASSIGNED)
    return l
  }
  const loopAssigns = (n) => {
    for (const name of assignedIn(n)) {
      const key = keyOf(name)
      if (key !== null) { pre.delete(key); endProofs(key); post.delete(key) }
    }
    for (const name of closuresAssign(n)) { const key = keyOf(name); if (key !== null) closureAssigned.add(key) }
  }
  // Refinement: the tags a path proves a name's kind within. A condition proves
  // them when true (`x`, `x != null` and `x !== undefined`: no nullish tag;
  // `typeof x === 'bigint'`: that tag; an `&&` of these) or when false (`!x`,
  // `x == null`, `typeof x !== 't'`, an `||` of those); the walk of a branch,
  // an arm or the statements after a guard that leaves reads the name's kind
  // masked to them. An assignment ends the proof; a loop that assigns the name
  // ends it at its head; a closure's body starts without any. A proof is
  // pushed on one stack and unwound to the mark taken before it, restoring
  // the prior masks in reverse.
  const refined = new Map() // binding id or member path → the tag bits its kind is read within
  // The integers a test leaves a name of integers on the path it guards (`n !== 0` of 0 to 6: 1 to 6;
  // `c < 6`: 5 down; `c < n` with n of 0 to 6 the same), by binding: `{ span, nums }`, their hull and all that is
  // known of them.
  const tested = new Map()
  // (its key on a path no value of a name takes, `x < 0` of 2 to 9: what stands there does not run, noteArgs)
  const RULED_OUT = -1
  // The tests of its tag an object passed on the path, by the binding that holds it: the last one's place on the
  // stack (`~place` where the test failed), the one before it there as what the map held.
  const tagged = new Map()
  // The stack: each proof's map, its key, what the map held before, and the test of a tag it is.
  const rMaps = [], rKeys = [], rPriors = [], rTests = []
  let rtop = 0, pathDepth = 0
  const pushProof = (map, key, value, test) => {
    const prior = map.get(key)
    if (rtop === rKeys.length) { rMaps.push(map); rKeys.push(key); rPriors.push(prior); rTests.push(test) }
    else { rMaps[rtop] = map; rKeys[rtop] = key; rPriors[rtop] = prior; rTests[rtop] = test }
    rtop++
    map.set(key, value)
  }
  const refineName = (name, mask) => refineKey(keyOf(name), mask)
  const refineKey = (key, mask) => {
    if (key === null || callAssigned(key)) return
    if (typeof key === 'string') pathDepth++
    pushProof(refined, key, (refined.get(key) ?? (TAGS | UNKNOWN)) & mask, null)
  }
  // An assignment ends every proof of the name, those of the tests around it too: the
  // mask a test saved, to restore where its arm ends, is of the value the name held
  // before (`if (o == null) return; if (typeof o === 'number') o = null`: the second
  // test's arm ends by restoring "not nullish").
  const endProofs = (key) => { refined.delete(key); tested.delete(key); tagged.delete(key); for (let i = 0; i < rtop; i++) if (rKeys[i] === key) rPriors[i] = undefined }
  // What a later part writes is not what an earlier one tested: `x != null && (x = next()) !== undefined` leaves x null.
  const rewritten = (n) => { for (const name of assignedIn(n)) { const key = keyOf(name); if (key !== null) endProofs(key) } }
  // A test of a tag, `x.p === C` with C a string or an integer, or a choice of several of one read (`x.p === 'a' ||
  // x.p === 'b'`; the negations under `&&`), or null: the read, the literals, whether it holds where the tag `is` one of
  // them, whether every test is strict. The tag may be held by a binding nothing assigns again (`const t = x.p`, a
  // switch's discriminant), while `x` too is assigned no more. One record per node (a visit must not allocate).
  const tagTests = new Map()
  const tagReadOf = (e) => {
    if (typeof e === 'string') {
      const def = givenOnce(keyOf(e))
      e = def ? def[1] : null
      if (!Array.isArray(e) || e[0] !== '.' || typeof e[1] !== 'string') return null
      const held = keyOf(e[1], def[0])
      if (!settled(held) || held !== keyOf(e[1])) return null
    }
    return Array.isArray(e) && e[0] === '.' && typeof e[1] === 'string' && typeof e[2] === 'string' ? e : null
  }
  const tagTestOf = (c) => {
    if (!Array.isArray(c) || c.length !== 3) return null
    const op = c[0], choice = op === '||' || op === '&&'
    if (!choice && op !== '===' && op !== '!==' && op !== '==' && op !== '!=') return null
    const known = tagTests.get(c)
    if (known !== undefined) return known
    let test = null
    if (choice) {
      const a = tagTestOf(c[1]), b = a === null || a.is !== (op === '||') ? null : tagTestOf(c[2])
      if (b !== null && b.is === a.is && a.read[1] === b.read[1] && a.read[2] === b.read[2]) test = { read: a.read, lits: [...a.lits, ...b.lits], is: a.is, strict: a.strict && b.strict }
    } else {
      const right = literalOf(c[2]), lit = right ?? literalOf(c[1]), read = lit === null ? null : tagReadOf(right !== null ? c[1] : c[2])
      if (read !== null) test = { read, lits: [lit], is: op === '===' || op === '==', strict: op.length === 3 }
    }
    if (test !== null) tagTests.set(c, test)   // (a miss is a few looks at its shape)
    return test
  }
  // Whether an object of a construction site may hold one of the test's literals (`is`), or something else, in the slot it reads:
  // by the literals ever stored there, all where nothing else was. The sets only grow, and so does what may pass.
  const mayPass = (site, test, is) => {
    meet(SITE, site)
    const prop = test.read[2], i = schemas[site].indexOf(prop), lits = i < 0 || lostSchema(site) || !dataProperty(prop) && runsGetter(site, prop) ? null : slotLits[site]?.[i]
    if (lits === null) return true
    if (lits === undefined) return !is   // nothing stored: undefined, or a store no walk has met yet
    if (!test.strict) for (const lit of lits) for (const want of test.lits) if (typeof lit !== typeof want) return true   // (`1 == '1'`)
    if (is) { for (const lit of test.lits) if (lits.has(lit)) return true; return false }
    for (const lit of lits) if (!test.lits.includes(lit)) return true
    return false
  }
  // The kind of an object past the tests of its tag on the path (`tag`, `tagged`): there, as the read of the tag throws
  // for a missing one, and of the sites that may pass every test; nothing where none may.
  const passing = []
  const ofTag = (k, tag) => {
    if (tag === undefined || tagOf(core(k)) !== K.OBJECT || paramOf(k) === UNKNOWN) return k
    const sites = shapesOf(paramOf(k))
    passing.length = 0
    for (const site of sites) {
      let may = true
      for (let at = tag; may && at !== undefined; at = rPriors[at < 0 ? ~at : at]) may = mayPass(site, rTests[at < 0 ? ~at : at], at >= 0)
      if (may) passing.push(site)
    }
    if (!passing.length) return K.NONE
    k &= ~NULL_BITS
    if (passing.length === sites.length || passing.length > 1 && SET_BASE + closureSets.length >= UNKNOWN) return k
    return (k & ~UNKNOWN) | (passing.length === 1 ? passing[0] : closureSet(passing, true))
  }
  const narrowed = (x, op, by) => {
    if (typeof x !== 'string') return
    const key = keyOf(x), at = key === null || callAssigned(key) ? null : spanOf(by)
    if (!at) return
    const nums = numRangeOf(x)
    if (!nums || !nums.int || !Number.isFinite(nums.lo) || !Number.isFinite(nums.hi)) return
    let lo = nums.lo, hi = nums.hi
    if (op === '<') hi = Math.min(hi, at[1] - 1)
    else if (op === '<=') hi = Math.min(hi, at[1])
    else if (op === '>') lo = Math.max(lo, at[0] + 1)
    else if (op === '>=') lo = Math.max(lo, at[0])
    else if (op === '===' || op === '==') { lo = Math.max(lo, at[0]); hi = Math.min(hi, at[1]) }
    else if (at[0] !== at[1]) return
    else if (lo === at[0]) lo++
    else if (hi === at[0]) hi--
    if (lo > hi) { pushProof(tested, RULED_OUT, true, null); return }
    if (lo === nums.lo && hi === nums.hi) return
    pushProof(tested, key, { span: [lo, hi], nums: nrValue(lo, hi, true, nums.nz, false) }, null)
  }
  // (each side by the other's hull)
  const narrows = (c, when) => { const op = when ? c[0] : NEGATED.get(c[0]); narrowed(c[1], op, c[2]); narrowed(c[2], FLIPPED.get(op), c[1]) }
  // A name a store (`p.rate = 0.1`, `p[i] += v`) or a method call (`p.m()`)
  // went through holds no nullish value after it: either throws where `p` is
  // undefined or null, so what follows on its path reads `p` as an object,
  // and a call passing it lets no default run. The proof is the path's, as a
  // guard's is: an arm, a loop's body and update, a try's block and handler
  // and a parameter's default each unwind it. A member read throws alike, but
  // proving through every read grew webaudio by 4 KB, and mapint's and
  // mapobj's speed builds by 3 KB, by a path not traced: reads prove nothing.
  const deref = (recv) => {
    if (typeof recv !== 'string') return
    const key = keyOf(recv)
    if (key !== null && ((refined.get(key) ?? TAGS) & NULL_BITS) !== 0) refineKey(key, TAGS & ~NULL_BITS)
  }
  const unwind = (mark) => {
    while (rtop > mark) {
      rtop--
      const map = rMaps[rtop], key = rKeys[rtop], prior = rPriors[rtop]
      if (typeof key === 'string') pathDepth--
      if (prior === undefined) map.delete(key); else map.set(key, prior)
    }
  }
  // A part of the walk that may not run where what encloses it does: what it
  // proves (a test, a store's or a method call's receiver) holds on no path past
  // it, and what it assigns leaves no straight-line fact. `apart(site)` enters
  // one, `rejoin` leaves it at the mark `apart` returned; between them a part of
  // its own (an arm's test, the other arm) unwinds to that mark too. The sites,
  // each a program in test/kind-tests.js where a store in it proves nothing past
  // it: 'logical' (the right of `&&`, `||`, `??`), 'choice' (an arm of `?:`),
  // 'try' (the block, the handler, `finally`), 'label' (a block a `break` may
  // leave), 'default' (a parameter's). A statement's own arms and a loop's body
  // and update unwind by their marks in `stmt`.
  const apart = (site) => { branch++; flowPath++; return rtop }
  const rejoin = (mark) => { unwind(mark); branch--; flowPath-- }
  // A mask's tags keep those of the kind; its own parameter, where it has one
  // (a typed array's element kind a class test proves), fills an unknown one:
  // no element kind, or a number of one of several (a Float32Array or a Float64Array).
  // A known element kind the test's is not passes none: the fixpoint may see a
  // name's Float32Arrays before its Float64Arrays, and a Float64Array test kept
  // them, which joined with what came later to an element kind no test proves.
  const refine = (k, mask) => {
    let r = k & ((mask & TAGS) | UNKNOWN)
    // a mixed value's parameter names its cell, never a typed array's element kind
    if (tagOf(r) === K.TYPED && dictOrObject(k)) r = (r & TAGS) | UNKNOWN
    const p = mask & UNKNOWN
    if (p !== 0 && typedAux(r) === UNKNOWN) r = (r & TAGS) | p
    else if (p !== 0 && p !== UNKNOWN && tagOf(r) === K.TYPED) {
      const aux = refineAux(paramOf(r), p)
      if (aux === null) return 0
      r = (r & TAGS) | aux
    }
    if (primArray(k) && !hasTag(r, K.ARRAY)) r = (r & TAGS) | UNKNOWN
    return (r & TAGS) === 0 ? 0 : r
  }
  // A member path (`params.coefs`: a binding and literal keys) a test refines
  // inside an arm of a conditional that neither calls nor stores, so nothing
  // can change what the path holds before the arm reads it.
  // a data property's: a getter runs on each read, so two reads of its name need not agree
  const pathKey = (n) => {
    const keys = []
    while (Array.isArray(n) && n[0] === '.' && typeof n[2] === 'string') { keys.push(n[2]); n = n[1] }
    if (typeof n !== 'string' || !keys.length || !keys.every(dataProperty)) return null
    const key = keyOf(n)
    return key === null ? null : '\0' + key + '\0' + keys.reverse().join('\0')
  }
  const still = (n) => !Array.isArray(n) || n[0] == null || n[0] === 'str' || n[0] === '=>' ||
    (!STILL.has(n[0]) && !MUTATE_OPS.has(n[0]) && n.every((c, i) => i === 0 || still(c)))
  let pathProofs = false
  const NOT_NULLISH = TAGS & ~NULL_BITS
  const isNullishRef = (v) => isNullishLit(v) || v === 'undefined' || v === 'null'
  const typeofPredicates = new Map()   // only predicates allocate; other conditions are cheap shape misses
  const typeofPredicateOf = (c) => { let tp = typeofPredicates.get(c); if (tp === undefined) { tp = typeofPredicate(c, true); if (tp) typeofPredicates.set(c, tp) } return tp }
  // The names a condition proves numbers when it is `when`: `x !== x` holds
  // for NaN alone and `x === 0.0` for a number alone (a strict test against a
  // number); a call of a predicate whose body is such a test of its parameter
  // (`isnan( x )`, `isInfinite( x )`) proves its argument; `&&`, `||` and `!`
  // combine them (either arm of a true `||` must prove a name). `isNum` reads
  // an operand's number-ness in the calling pass's view. A returned parameter
  // under such a guard is a number, not the parameter's own value: libm's
  // `if ( isnan( x ) ) { return x; }` keeps the export's f64 contract.
  const NO_NAMES = new Set()
  const intersectNames = (a, b) => { const out = new Set(); for (const name of a) if (b.has(name)) out.add(name); return out }
  const numericPredicates = new Map()   // function name → the parameter indices its true result proves numbers
  const isNumLit = (b) => typeof b === 'number' || b === 'Infinity' || b === 'NaN' ||
    (Array.isArray(b) && ((b[0] == null && typeof b[1] === 'number') || b[0] === 'nan' || ((b[0] === 'u-' || b[0] === '-') && b.length === 2 && isNumLit(b[1]))))
  const numericProofs = (c, when, isNum) => {
    if (!Array.isArray(c)) return NO_NAMES
    const op = c[0]
    if (op === '!') return numericProofs(c[1], !when, isNum)
    if ((op === '(' || op === '()' && c.length === 2)) return numericProofs(c[1], when, isNum)
    if (op === '&&' || op === '||' || op === '__eager&&' || op === '__eager||') {   // prepare's eager forms are the same tests
      const a = numericProofs(c[1], when, isNum), b = numericProofs(c[2], when, isNum)
      if ((op === '&&' || op === '__eager&&') === when) return !a.size ? b : !b.size ? a : new Set([...a, ...b])
      return a.size && b.size ? intersectNames(a, b) : NO_NAMES
    }
    if (!when) return NO_NAMES
    if (op === '!==' && typeof c[1] === 'string' && c[1] === c[2]) return new Set([c[1]])
    if (op === '===' && c[1] !== c[2]) {   // `v === v` holds for undefined too
      // (each side by what the other is: of two numbers both, so a name known for one proves no less than before)
      const one = typeof c[1] === 'string' && (isNumLit(c[2]) || isNum(c[2])), other = typeof c[2] === 'string' && (isNumLit(c[1]) || isNum(c[1]))
      return one && other ? new Set([c[1], c[2]]) : one ? new Set([c[1]]) : other ? new Set([c[2]]) : NO_NAMES
    }
    if (op === '()' && typeof c[1] === 'string' && funcByName.has(c[1])) {
      let proven = numericPredicates.get(c[1])
      if (proven === undefined) {
        numericPredicates.set(c[1], proven = [])   // a predicate calling itself proves nothing
        const f = funcByName.get(c[1]), params = f.sig?.params ?? []
        let body = f.body
        if (Array.isArray(body) && body[0] === '{}') body = body[1]
        if (Array.isArray(body) && body[0] === ';') body = body.length === 2 ? body[1] : null
        if (Array.isArray(body) && body[0] === 'return') body = body[1]
        const names = numericProofs(body, true, isNum)
        proven = []
        for (let i = 0; i < params.length; i++) if (names.has(params[i].name)) proven.push(i)
        numericPredicates.set(c[1], proven)
      }
      if (!proven.length) return NO_NAMES
      const args = Array.isArray(c[2]) && c[2][0] === ',' ? c[2].slice(1) : [c[2]], out = new Set()
      for (const i of proven) if (typeof args[i] === 'string') out.add(args[i])
      return out
    }
    return NO_NAMES
  }
  const isNumberHere = (b) => { if (typeof b !== 'string') return false; const k = expr(b); return tagOf(core(k)) === K.NUMBER && !hasTag(k, K.NULLISH) && !hasTag(k, K.ABSENT) }
  /** Whether the class of layout `sid` answers `prop` with a literal true: a getter returning the literal. */
  const flagOf = (sid, prop) => {
    const fn = classOfSid(sid)?.methods.get(getterOf(prop))
    let b = fn != null ? funcByName.get(fn)?.body : undefined
    if (Array.isArray(b) && b[0] === '{}') b = b[1]
    if (Array.isArray(b) && b[0] === ';' && b.length === 2) b = b[1]
    return Array.isArray(b) && b[0] === 'return' && Array.isArray(b[1]) && b[1][0] === 'bool' && b[1][1] === 1
  }
  const allFlags = (id, prop) => { for (const sid of shapesOf(id)) if (!flagOf(sid, prop)) return false; return true }
  // The tags `__ptr_is` tests of `name`, one or either of several (the readers of a collection's method, prepare/entry.js).
  const ptrTags = (c, name) => {
    if (!Array.isArray(c)) return 0
    if (c[0] === '||' || c[0] === '__eager||') { const a = ptrTags(c[1], name), b = ptrTags(c[2], name); return a && b && a | b }
    return c[0] !== '__ptr_is' || c[1] !== name ? 0 : c[2][1] === PTR.MAP ? bitOf(K.MAP) : c[2][1] === PTR.SET ? bitOf(K.SET) : 0
  }
  /** Push what the condition `c` proves when it is `when`. */
  const proves = (c, when) => {
    if (typeof c === 'string') { if (when) refineName(c, NOT_NULLISH); narrowed(c, when ? '!==' : '===', 0); return }
    if (!Array.isArray(c)) return
    const op = c[0]
    // `(d = ops[i++])` as a condition: the assigned name is truthy on the path it guards.
    if (op === '=' && typeof c[1] === 'string') { if (when) refineName(c[1], NOT_NULLISH); return }
    if (op === '!') { proves(c[1], !when); return }
    if ((op === '(' || op === '()' && c.length === 2)) { proves(c[1], when); return }
    if ((op === '&&' && when) || (op === '||' && !when)) { proves(c[1], when); rewritten(c[2]); proves(c[2], when); return }
    if (op === '__ptr_is' || op === '||' || op === '__eager||') {
      let first = c
      while (Array.isArray(first) && first[0] !== '__ptr_is') first = first[1]
      const tags = Array.isArray(first) && typeof first[1] === 'string' ? ptrTags(c, first[1]) : 0
      if (tags) { refineName(first[1], when ? tags : TAGS & ~tags); return }
    }
    const tag = tagTestOf(c)
    if (tag !== null) {
      const key = keyOf(tag.read[1])
      if (key !== null && !callAssigned(key)) pushProof(tagged, key, tag.is === when ? rtop : ~rtop, tag)
    }
    // `x.p` as a condition (`if (x.isVector3)`): true, `x` is no nullish
    // value; false, `x` is none of its objects when every object it may hold
    // answers `p` with a literal true, the class flag a getter of the literal
    // answers (`static { C.prototype.isC = true }`, jzify/classes.js
    // foldPrototypeStores): `te[12] = x` in the else arm of Matrix4.setPosition
    // stores nothing where `x` is a Vector3 (narrow/specialize.js gives the
    // method a clone per argument kind, so the shape is known there).
    if (op === '.' && typeof c[1] === 'string' && typeof c[2] === 'string') {
      if (when) { refineName(c[1], NOT_NULLISH); return }
      // the parameter names the shapes only where the object is the kind's one heap tag
      const k = expr(c[1]), id = paramOf(k)
      if (tagOf(core(k)) === K.OBJECT && id !== UNKNOWN && allFlags(id, c[2])) refineName(c[1], TAGS & ~bitOf(K.OBJECT))
      return
    }
    const numeric = numericProofs(c, when, isNumberHere)
    if (numeric.size) for (const name of numeric) refineName(name, bitOf(K.NUMBER))
    if (c.length === 3 && NEGATED.has(op)) narrows(c, when)
    // `Array.isArray(x)`: an array where it holds, anything else where it fails
    if (op === '()' && c[1] === 'Array.isArray' && c.length === 3) {
      const mask = when ? bitOf(K.ARRAY) : TAGS & ~bitOf(K.ARRAY)
      if (typeof c[2] === 'string') refineName(c[2], mask)
      else if (pathProofs) refineKey(pathKey(c[2]), mask)
      return
    }
    // `x instanceof C` of a built-in class C: a value of C's kind where it
    // holds; where it fails, none of that kind when every value of it is a C
    // (an Array, a Map, a Set, a typed array of C's own element kind). A
    // SharedArrayBuffer shares the buffer kind, so a buffer stays.
    if (op === 'instanceof' && typeof c[1] === 'string' && typeof c[2] === 'string') {
      const over = isBrand(c[2]) ? classes?.get(c[2])?.typed : null, tag = INSTANCE_TAGS.get(c[2])
      if (over && when) { const ids = instanceIds(classes, classes.get(c[2])); refineName(c[1], bitOf(K.TYPED) | ofClass(encodeTypedElemAux(over, true), ids.length === 1 ? ids[0] : null)) }
      if (tag == null) return
      // a typed array of C's element kind, owned or a view: its elements read by that kind
      if (when) { const aux = tag === K.TYPED ? encodeTypedElemAux(c[2], false) : null; refineName(c[1], bitOf(tag) | (aux == null ? 0 : aux | TYPED_ELEM_VIEW_FLAG | TYPED_ELEM_ANY_VIEW_FLAG)); return }
      if (tag === K.BUFFER) return
      if (tag === K.TYPED) {
        const key = keyOf(c[1]), aux = key === null || kindAt(key) == null || tagOf(core(kindAt(key))) !== K.TYPED ? UNKNOWN : typedAux(kindAt(key))
        if (aux === UNKNOWN || aux & TYPED_ELEM_BIGINT_FLAG || typedCtorName(ctorFromElemAux(aux)) !== c[2]) return
      }
      refineName(c[1], TAGS & ~bitOf(tag))
      return
    }
    const tp = typeofPredicateOf(c)
    if (tp && typeof tp.name === 'string') {
      const bits = TYPEOF_TAGS.get(typeof tp.code === 'string' ? tp.code : TYPEOF_NAME[tp.code])
      if (bits !== undefined) {
        const holds = tp.eq === when
        // A host function is a function too, and no closure kind names it: a
        // binding the summary cannot bound stays so where `function` holds.
        if (holds && bits === bitOf(K.CLOSURE) && unboundedPresent(kindAt(keyOf(tp.name)) ?? K.NONE)) return
        // NULLISH conflates null (`typeof` object) and undefined. A negative
        // test against either category cannot remove that shared tag: one of
        // its runtime members still takes the branch.
        const inverse = (TAGS & ~bits) | (bits & bitOf(K.NULLISH))
        refineName(tp.name, holds ? bits : inverse)
      }
      return
    }
    // a name, or a member path in an arm that neither calls nor stores
    // (`params.x1 != null ? params.x1 : 0`: the arm reads what the test read)
    const subject = isNullishRef(c[2]) ? c[1] : isNullishRef(c[1]) ? c[2] : null
    if (subject == null) return
    // A strict comparison excludes only one sentinel. NULLISH includes both,
    // so its other member must survive (as with the typeof inverse above).
    let mask
    if (op === '!=' && when || op === '==' && !when) mask = NOT_NULLISH
    // Equal to a nullish value, loosely or strictly, the name is one: what the
    // path does with it (a missing source handed to the protocol that throws
    // for it) reaches none of its other kinds.
    if ((op === '==' || op === '===') && when || (op === '!=' || op === '!==') && !when) mask = NULL_BITS
    if (mask === undefined) return
    if (typeof subject === 'string') refineName(subject, mask)
    else if (pathProofs) refineKey(pathKey(subject), mask)
  }
  // A conditional's exit join (the `if` statement above): the keys its arms
  // assign, a name's kind as the walk reads it here, an arm's exit kinds (null
  // when the arm leaves), the flow state at the conditional's entry restored
  // between the arms, and the join the statements after it read.
  // The keys a conditional's arms assign, listed once per node (the solve
  // revisits every statement each round, and the hosted compiler frees a
  // solve's allocations only as a whole: a visit must not allocate).
  // Whether a break names a labeled block's label (a loop's label: no), once per node.
  const labelBreaksOf = new Map()   // labeled statement → whether a break leaves it
  const labelBreaks = (n) => {
    let b = labelBreaksOf.get(n)
    if (b === undefined) labelBreaksOf.set(n, b = !(Array.isArray(n[2]) && (n[2][0] === 'for' || n[2][0] === 'while')) && breaksTo(n[2], n[1]))
    return b
  }
  const armKeysOf = new Map()   // if statement → the keys its arms assign, or null
  const armKeys = (n) => {
    let keys = armKeysOf.get(n)
    if (keys !== undefined) return keys
    keys = null
    for (const name of assignedIn(n)) { const key = keyOf(name); if (key === null) continue; if (!keys) keys = [key]; else if (!keys.includes(key)) keys.push(key) }
    armKeysOf.set(n, keys)
    return keys
  }
  // The flow state at a conditional's entry (a key's straight-line fact and
  // its incoming-read mark), and the arms' exits, on shared stacks.
  const flowStack = [], exitStack = []
  // A straight-line fact is one kind, or the few kinds a conditional's arms
  // left (`if (!m) m = 8` leaves a number beside the array it was): a later
  // test keeps the candidates it admits before they join, so `typeof m ===
  // 'number'` leaves the array with its cell (one kind holds one cell).
  const POST_CANDIDATES = 4
  const postRead = (p, mask) => {
    if (!Array.isArray(p)) return mask === undefined ? p : refine(p, mask)
    let out
    for (const k of p) { const r = mask === undefined ? k : refine(k, mask); if (r !== 0) out = out === undefined ? r : merge(out, r, true) }
    return out ?? K.NONE
  }
  // `k`, a join of values the binding `key` was given, which names no cell or shape: the binding's own kind, which they
  // raised and which is of the same tags, may still (an object beside a dictionary is kept in the dictionary's cell; the
  // tag of a cell that keeps objects beside primitives and no dictionary went with the cell the join lost).
  const namedBy = (key, k) => {
    const own = kindAt(key) ?? K.NONE
    if (paramOf(k) !== UNKNOWN || paramOf(own) === UNKNOWN || ((k ^ own) & TAGS & ~NULL_BITS & ~(holdsNoDict(own) ? bitOf(K.HASH) : 0)) !== 0) return k
    return k & TAGS | own & bitOf(K.HASH) | paramOf(own)
  }
  const readKey = (key) => {
    const p = post.get(key), mask = refined.get(key), tag = tagged.size ? tagged.get(key) : undefined
    if (p !== undefined) return ofTag(Array.isArray(p) ? namedBy(key, postRead(p, mask)) : postRead(p, mask), tag)
    meet(NAME, key)
    const k = (pre.has(key) ? incoming[key] : kinds[key]) ?? K.NONE
    return ofTag(mask === undefined ? k : refine(k, mask), tag)
  }
  // an arm's exit: the candidates it leaves, as the read above but unjoined
  const exitOf = (key) => {
    const p = post.get(key), mask = refined.get(key)
    if (p === undefined || !Array.isArray(p)) return readKey(key)
    const out = []
    for (const k of p) { const r = mask === undefined ? k : refine(k, mask); if (r !== 0 && !out.includes(r)) out.push(r) }
    return out.length === 1 ? out[0] : out.length ? out : K.NONE
  }
  const flowEntry = (keys) => { const base = flowStack.length; for (const key of keys) flowStack.push(post.get(key), pre.has(key)); return base }
  const flowRestore = (keys, base) => {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i], p = flowStack[base + 2 * i], inPre = flowStack[base + 2 * i + 1]
      if (p === undefined || closureAssigned.has(key)) post.delete(key); else post.set(key, p)
      if (inPre && !closureAssigned.has(key)) pre.add(key); else pre.delete(key)
    }
  }
  // What was proved of the keys at a conditional's entry. An assignment in the first arm ends a name's proof
  // (endProofs) on that arm's path alone: the second arm reads the name within its mask again (`if (typeof x !==
  // 'string') throw …; if (x[0] === '#') x = x.slice(1)` leaves a string by both), and past the two, whose join
  // has read it, the proof is over.
  const maskEntry = (keys) => { const base = flowStack.length; for (const key of keys) flowStack.push(refined.get(key)); return base }
  const masksAgain = (keys, base) => {
    for (let i = 0; i < keys.length; i++) {
      const mask = flowStack[base + i]
      if (mask === undefined) continue
      if (refined.get(keys[i]) === mask) flowStack[base + i] = undefined   // the first arm left it standing
      else refined.set(keys[i], mask)
    }
  }
  const masksEnd = (keys, base) => { for (let i = 0; i < keys.length; i++) if (flowStack[base + i] !== undefined) refined.delete(keys[i]) }
  // an arm's exits for `keys` pushed on the exit stack: their base, or -1 when the arm leaves
  const armExit = (arm, keys) => { stmt(arm); if (!keys || alwaysLeaves(arm)) return -1; const base = exitStack.length; for (const key of keys) exitStack.push(exitOf(key)); return base }
  // A loop's exit: a name it assigns holds what it held at the loop's entry
  // (no iteration) or what an iteration assigned; the statements after the
  // loop read that join. Assignments on a loop path note their kinds in the
  // innermost loop's record (assignName, declare).
  const loopKeysOf = new Map()   // loop → the keys it assigns, or null
  const loopKeys = (n) => {
    let keys = loopKeysOf.get(n)
    if (keys !== undefined) return keys
    keys = null
    for (const name of assignedIn(n)) { const key = keyOf(name); if (key === null) continue; if (!keys) keys = [key]; else if (!keys.includes(key)) keys.push(key) }
    loopKeysOf.set(n, keys)
    return keys
  }
  // Notes of the loops the walk is in, key and kind pairs on one stack; each
  // loop's segment starts at its base. The outermost loop's base is 0.
  const loopNotes = [], loopBases = []
  const loopNote = (key, k) => {
    if (!loopBases.length) return
    for (let i = loopBases[loopBases.length - 1]; i < loopNotes.length; i += 2) if (loopNotes[i] === key) { loopNotes[i + 1] = merge(loopNotes[i + 1], k, true); return }
    loopNotes.push(key, k)
  }
  const loopEnter = (n) => {
    const keys = loopKeys(n), entry = keys ? flowEntry(keys) : -1
    if (keys) for (let i = 0; i < keys.length; i++) flowStack[entry + 2 * i] = readKey(keys[i])   // the entry kind in the fact's slot
    loopBases.push(loopNotes.length)
    return { keys, entry }
  }
  const loopExit = ({ keys, entry }) => {
    let base = loopBases.pop()
    if (keys) for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      let k
      for (let j = base; j < loopNotes.length; j += 2) if (loopNotes[j] === key) { k = loopNotes[j + 1]; break }
      if (k === undefined || !followed(key)) post.delete(key)
      else { post.set(key, namedBy(key, merge(flowStack[entry + 2 * i], k, true))); pre.delete(key) }
    }
    // an enclosing loop sees this one's stores as its own
    const outer = loopBases.length ? loopBases[loopBases.length - 1] : -1
    for (let j = base; j < loopNotes.length; j += 2) {
      let seen = false
      if (outer >= 0) for (let i = outer; i < base; i += 2) if (loopNotes[i] === loopNotes[j]) { loopNotes[i + 1] = merge(loopNotes[i + 1], loopNotes[j + 1], true); seen = true; break }
      if (outer >= 0 && !seen) { loopNotes[base] = loopNotes[j]; loopNotes[base + 1] = loopNotes[j + 1]; base += 2 }
    }
    loopNotes.length = outer >= 0 ? base : 0
    if (keys) flowStack.length = entry
  }
  // The join of the arms' exits: one kind, or the candidates both leave. A
  // candidate list is allocated only where the fact changes.
  const cands = []
  const addCands = (v) => { if (Array.isArray(v)) { for (const k of v) if (k !== K.NONE && !cands.includes(k)) cands.push(k) } else if (v !== K.NONE && !cands.includes(v)) cands.push(v) }
  const sameCands = (p) => { if (!Array.isArray(p) || p.length !== cands.length) return false; for (let i = 0; i < p.length; i++) if (p[i] !== cands[i]) return false; return true }
  // The join each conditional leaves per key it assigns, as the next read
  // sees it, kept per node (one record per node, written each visit) for the
  // plan's binding split: a join declared apart only where it is narrower
  // than the binding's own kind.
  const exitJoins = new Map()   // if statement → [key, kind, key, kind, …]
  const noteExits = (n, keys) => {
    let rec = exitJoins.get(n)
    if (!rec) exitJoins.set(n, rec = new Array(keys.length * 2).fill(0))
    for (let i = 0; i < keys.length; i++) { rec[2 * i] = keys[i]; rec[2 * i + 1] = post.has(keys[i]) ? namedBy(keys[i], postRead(post.get(keys[i]), undefined)) : (kindAt(keys[i]) ?? K.NONE) }
  }
  const joinArms = (keys, a, b) => {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      cands.length = 0
      if (a >= 0) addCands(exitStack[a + i])
      if (b >= 0) addCands(exitStack[b + i])
      // an arm assigns the key: no read past the conditional precedes its first
      // reassignment, on a path the straight-line state follows or on one it does not
      // (a try statement's, a labelled block's, which nothing clears at its head)
      pre.delete(key)
      if (!cands.length || !followed(key)) { post.delete(key); continue }
      if (cands.length === 1) { post.set(key, cands[0]); continue }
      if (cands.length > POST_CANDIDATES) { let k = cands[0]; for (let j = 1; j < cands.length; j++) k = merge(k, cands[j], true); post.set(key, namedBy(key, k)); continue }
      if (!sameCands(post.get(key))) post.set(key, cands.slice())
    }
  }
  // The parameters a body reassigns somewhere: structural, listed once per body.
  const reassigned = new Map()   // body → the parameter names assigned in it
  // a parameter default runs in the frame: its assignments count (they are
  // fixed per body, so the body keys the memo)
  const reassignedIn = (body, params, defaults) => {
    let l = reassigned.get(body)
    if (!l) {
      const out = new Set()
      assignsIn(body, out)
      if (defaults) for (const d of Object.values(defaults)) assignsIn(d, out)
      l = []
      for (const p of params) if (p != null && out.has(p)) l.push(p)
      reassigned.set(body, l)
    }
    return l
  }
  const defaultNames = new Map()   // a defaults record → its parameter names, listed once
  const defaultNamesOf = (defaults) => { let l = defaultNames.get(defaults); if (!l) defaultNames.set(defaults, l = Object.keys(defaults)); return l }
  // What the walk of one function follows. (A table cleared is made anew, empty as it was: most functions leave
  // most of these empty, and clearing them all twice a function was a seventh of what a solve allocated.)
  const reset = () => {
    if (pre.size) pre.clear()
    if (refined.size) refined.clear()
    if (tested.size) tested.clear()
    if (tagged.size) tagged.clear()
    if (constNums.size) constNums.clear()
    if (post.size) post.clear()
    if (closureAssigned.size) closureAssigned.clear()
    if (constRanges.size) constRanges.clear()
    if (constSpans.size) constSpans.clear()
    if (readSpans.size) readSpans.clear()   // (a walk's own: an element's numbers, which a later one may open)
    branch = flowPath = rtop = pathDepth = 0
    loopNotes.length = loopBases.length = flowStack.length = exitStack.length = 0
  }
  // A loop of the module's own statements (`startLoop`), at its call: the module's walk goes on in it, under the
  // function's names. (What it follows of a binding, a function's walk alone does, ends with it.)
  const walkStart = (f) => {
    reach(f.name); called(f.name)
    const mark = rtop
    current = f.name; starting = true
    stmt(f.body)
    raiseResult(f.name, NULLISH)
    current = null; starting = false
    unwind(mark); pre.clear(); post.clear()
  }
  const walkFunction = (key, body, params, defaults) => {
    current = key
    reset()
    scanForwards(key, body, params, defaults)
    // a default runs only where its argument is missing: its writes are on a
    // path, and its value reaches the parameter where some call lets it run
    // (what a default proves holds where it ran alone: the body reads none of it)
    if (defaults) { const mark = apart('default'); for (const p of defaultNamesOf(defaults)) { const pk = paramKey(key, p), dk = expr(defaults[p]); if (pk != null) meet(NAME, pk); if (defaultRuns.has(pk)) bindParam(pk, dk) } rejoin(mark) }
    if (params) for (const p of reassignedIn(body, params, defaults)) { const id = paramKey(key, p); if (id !== null) pre.add(id) }
    if (isBlock(body)) {
      stmt(body)
      // A body that can fall through returns undefined.
      if (!alwaysLeaves(body)) raiseResult(key, NULLISH)
    } else raiseResult(key, expr(body))
    current = null
    reset()
  }

  // Numeric demand: a binding or slot is numeric-demanded when every read
  // of it converts: a ToNumber read (an arithmetic or bitwise operand, a
  // compound assignment other than `+=`, a relational compare against a
  // number, a `Math` argument, a typed-array store) or a flow into a demanded
  // binding or slot (an argument, a store, a copy). It is numeric-compatible
  // when its other reads are those of a number that JS would not convert
  // another kind at: a `+` operand (a string concatenates), a relational
  // compare against an unknown (two strings compare as strings), an equality
  // against a number or against itself (`x !== x`, true of NaN alone), the
  // tested arm of `??`. A returned value is read where the call is: a
  // function's result is a slot its `return`s flow into, read in the context
  // of every call (unread when the call is a statement, and by the host as
  // itself, which is no evidence). An index is neither, unless the receiver
  // is a typed array, whose only keys are element indices: `a[k]`
  // converts `k` to a property key, and `a['1.0']` is no element; nor is a
  // typed-array constructor's argument, which copies an array (its length is
  // the number of any other argument). Such a read is no evidence of a
  // Number alone (`namesBeside`): a typed array's key or an `Array(x)` that
  // may be a Boolean reads it as it is, and so does a field whose object is
  // read whole (`readWhole`: no walk names those readers). A demanded or
  // compatible parameter of an exported function arrives as f64 (spec/
  // boundary.md): for a demanded one the host's ToNumber is the coercion the
  // program would have applied at each use; for a compatible one it is the
  // guarded ABI's numeric contract, the one divergence the tier report names
  // per function. A parameter with no read at all stays ANY, its value
  // resting where the host may read it back. A slot read through a receiver
  // of unknown shape may be any slot of that name.
  const numeric = new Map()   // binding, object slot or array cell → NUM: every read converts; COMPAT: or is a `+` operand; false: one read is neither
  const strung = new Set()    // the keys read as a string (STR below)
  // Evidence beside the demand, never a denial: the keys some read computes with (NUM), and those some read
  // asks the kind of (a string's read, `typeof`, a test against what is no number), each itself or what it
  // flows into. `elemsOf`: a binding's key → the key of the elements of what it holds, where no cell names them.
  const computed = new Set(), asked = new Set(), elemsOf = new Map()
  const OTHER = 0, COMPAT = 1, NUM = 2, FLOW = 3, NEUTRAL = 4, RECEIVER = 6   // RECEIVER: of its identity or length alone; NEUTRAL: a read that is no evidence
  // A read as a string: of a member a number has not (`x.slice( 1 )`). It denies like OTHER, and
  // flows back through what made the value: a copy, a call's argument, the operands of a `+`
  // (`x = s + s; x.slice( 1 )` concatenates, so `s` is used as a string).
  const STR = 5
  // A read that is no evidence is none of a Number: of a value the summary
  // names something else in (a Boolean, a null, a string beside the tags
  // `allowed`) it is a read of that value as it is. The unknown kind names
  // every tag and none: an exported parameter's, whose contract is the boundary's.
  const NUMBER_BIT = bitOf(K.NUMBER)
  const namesBeside = (k, allowed) => (k & TAGS) !== TAGS && (k & TAGS & ~allowed) !== 0
  // Capture structural metadata once. A retained reader must not consult
  // a subsequent compilation's registry through brandOf/classes.
  const methods = new Map()
  for (let sid = 0; sid < layoutCount; sid++) {
    const cls = classOfSid(sid)
    if (cls) methods.set(sid, new Map(cls.methods))
  }
  const queryFacts = {
    byProp, membersByName,
    kinds, incoming, internalIncoming, fields, slotLits, results, closures, declared, parent, nameKeys, forwards, siteResults, madeAt, receivers,
    scopeOfSig, scopeOfBody, scopeOfParams, cellUp, elems, ownElems, elemNums, elemShapes, tuples, lens, stores, built, grown, short, unknown, lengthsRead, presentReads, builtReads, presentStores, indexKeys, risingKeys, steadyStores, spreadSources, paramRanges: argRanges, cellProps, cellWild, cellNumeric, hostArrays, retainedArrays, closureSets, closureSetIds, cells, jsonKinds, closuresByBody, unions, shapeUnions,
    schemas, layouts, layoutCount, sitesByLayout, untracked, foldedLayouts, objectKinds, methods, sidByKey,
    funcNames: new Set(funcByName.keys()), stdNames: new Set(funcs.filter(f => f.sig.std).map(f => f.name)), imports: new Map(imports), mixed, exitJoins, hulls, indexBounds,
    numeric, strung, computed, asked, elemsOf, ownNames, ownCalled, wildCells, lostCells, causedErrors, strayProps, lostReads, propArrays, escaped, typedReadPresent, typedProps, typedPropsByAux, openSchemas, indexedSchemas, hostSchemas, opaqueSchemas, copiedSchemas, deletable, deleteReach, assignedProps, keysSeen, deepRead,
    sideProps, sideWild, wildStore, keyedCells, cellShapes, cellLostObject, shapeCells, closureProps, closureWild, iterSites, reached, defaultRuns, decisions,
    hostClosures,
    loose: false, hostUnseen: false, // `hostUnseen`, at the freeze below
    mapKeys, heldKeys, absentStored,
    held, heldAtoms, recast,
    boolKeys, storeBits, paramKeys, fnAssigned, dictGlobals,
    cellTags: 0,       // the tags of the containers the program makes, at the freeze below
    contracts: null,   // the result contracts, built at the freeze below
    throws: null,      // the statements every walk of the last round found throwing (missingReads), at the freeze below
  }
  const queries = summaryQueries(queryFacts, true)
  const kindOfExpr = n => queries.at(current ?? MODULE).kindOfExpr(n)
  const isCompatible = (key) => numeric.get(key) >= COMPAT
  // A slot's key, `sid\0prop`, built once per (sid, prop) the same way; its own cache, its own namespace.
  const slotKeys = new Map()   // sid → Map(prop → key)
  const slotKey = (sid, prop) => {
    let m = slotKeys.get(sid)
    if (!m) slotKeys.set(sid, m = new Map())
    let key = m.get(prop)
    if (key === undefined) m.set(prop, key = sid + '\0' + prop)
    return key
  }
  // A flow target (`into`): a key, or a list of keys shared by every reader,
  // built once: the slot behind a name on a known shape, or every schema's
  // slot of that name behind a receiver the summary cannot name.
  const NO_KEYS = []
  const slotKeyLists = new Map()   // shape or union id → Map(prop → slot keys)
  const slotKeyList = (sid, prop) => {
    let m = slotKeyLists.get(sid)
    if (!m) slotKeyLists.set(sid, m = new Map())
    let l = m.get(prop)
    if (l === undefined) {
      l = []
      for (const member of shapesOf(sid)) if (schemas[member].indexOf(prop) >= 0) l.push(slotKey(member, prop))
      m.set(prop, l)
    }
    return l
  }
  const propKeyLists = new Map()   // prop → the keys of every schema's slot of that name
  const propKeyList = (prop) => {
    let l = propKeyLists.get(prop)
    if (l === undefined) { l = []; for (const [sid] of byProp.get(prop) ?? NO_KEYS) l.push(slotKey(sid, prop)); propKeyLists.set(prop, l) }
    return l
  }
  const slotKeysOf = (recv, prop) => {
    const r = kindOfExpr(recv), t = tagOf(r)
    if (t === K.OBJECT && paramOf(r) !== UNKNOWN) return slotKeyList(paramOf(r), prop)
    return propKeyList(prop)
  }
  // Array aliases share the solver's settled cell. Demand can flow through
  // its stored values, but observing/copying the aggregate itself denies it.
  // Escaped cells and unknown named properties have readers outside this walk.
  // (An array of Numbers asks nothing of what it takes, but for the entries this solve was given as Numbers: is
  // one that reaches it still asked for as one, what reads the array says, as where it held them of any kind.)
  const elementKeys = new Map()
  let entriesGiven = false
  const elementKey = (r) => {
    if (tagOf(r) !== K.ARRAY || paramOf(r) === UNKNOWN) return null
    const c = cell(paramOf(r)), t = tagOf(elems[c])
    if (t !== K.ANY && !(entriesGiven && t === K.NUMBER) || hostArrays.has(c) || cellWild.has(c)) return null
    let key = elementKeys.get(c)
    if (key === undefined) elementKeys.set(c, key = 'elem\0' + c)
    return key
  }
  const sameCell = (k, key) => typeof k === 'number' && elementKey(kinds[k]) === key
  const arrayUse = (r, cx, into) => {
    const key = elementKey(r)
    if (key === null || cx === RECEIVER) return
    // A binding copy is another receiver of this same cell, not a copy of
    // its contents, and so is a flow into bindings that each are one.
    // Other aggregate flows need their own reader contract.
    if (cx === FLOW && (Array.isArray(into) ? into.length > 0 && into.every(k => sameCell(k, key)) : sameCell(into, key))) return
    deny(key)
  }
  const readWhole = (sid) => { const props = schemas[sid]; if (!props) return; const held = slots(sid); for (let i = 0; i < props.length; i++) if (!isPrivate(props[i]) && namesBeside(held[i], NUMBER_BIT)) deny(slotKey(sid, props[i])) }
  const indexedKey = (recv, idx) => typedElementKey(idx, kindOfExpr(idx) === NUMBER) ? elementKey(recv) : null
  // The walk of a function's body, a closure's or a module statement (a frame) depends on the
  // settled kinds and on what is asked of the keys its values flow into, and only adds to what is
  // asked of others. So the rounds walk again the frames that read a key asked more since: `askers`
  // is each key's frames, `due` the frames to walk, `frameAt` the one being walked.
  const askers = new Map(), due = []
  let frameAt = -1, demandChanged = false, lastRead = null, lastReader = -1
  const askedKey = (key) => { const l = askers.get(key); if (l === undefined) askers.set(key, [frameAt]); else if (l[l.length - 1] !== frameAt) l.push(frameAt) }
  /** The frame being walked reads what is asked of `into`, a key or a list of them. */
  const readsAsked = (into) => {
    if (into === null || into === lastRead && lastReader === frameAt) return
    lastRead = into; lastReader = frameAt
    if (Array.isArray(into)) for (const key of into) askedKey(key); else askedKey(into)
  }
  /** More is asked of `key`: the frames that read it are due. */
  const askedMore = (key) => {
    demandChanged = true
    const l = askers.get(key)
    if (l !== undefined) for (const f of l) due[f] = true
    const of = elemsFrom.get(key)   // (the elements of what a binding holds are read by the binding, elemsInto)
    if (of !== undefined) askedMore(of)
  }
  const deny = (key) => { if (numeric.get(key) !== false) { numeric.set(key, false); askedMore(key) } }
  const string = (key) => { deny(key); if (!strung.has(key)) { strung.add(key); askedMore(key) } }
  const strungInto = (into) => { readsAsked(into); return isStrung(into) }
  const isStrung = (into) => into !== null && (typeof into === 'string' || typeof into === 'number' ? strung.has(into) : into.some(k => strung.has(k)))
  /** A read at `level` (NUM or COMPAT): the key holds the weakest level of its reads. */
  const mark = (key, level) => { const cur = numeric.get(key); if (cur === false) return; const next = cur === undefined ? level : Math.min(cur, level); if (next !== cur) { numeric.set(key, next); askedMore(key) } }
  /** What a flow into `into` (a key, or every key of a list) demands: false once
   *  any is denied, else the weakest level among the marked. A key nothing reads
   *  is no evidence: the slot of a literal in a function nothing calls (the one
   *  every site spliced) is stored beside the live one and never read. */
  const demandOf = (into) => {
    if (into === null) return false
    readsAsked(into)
    if (typeof into === 'string' || typeof into === 'number') return numeric.get(into)
    let level
    for (const k of into) { const v = numeric.get(k); if (v === false) return false; if (v !== undefined && (level === undefined || v < level)) level = v }
    return level
  }
  /** The context `cx` (FLOW resolved through `into`), no stronger than `level`. */
  const atMost = (level, cx, into) => { const l = cx === FLOW ? (strungInto(into) ? STR : demandOf(into)) : cx; return l === undefined || l === false || l === STR ? l : Math.min(l, level) }
  const useKey = (key, level) => { if (level === NUM) note(computed, key); if (level === STR) string(key); else if (level === OTHER || level === false) deny(key); else if (level !== undefined) mark(key, level) }
  // What the program computes with and what it asks the kind of, wherever the value flows: an array the host
  // hands a function that does arithmetic on its elements holds numbers by the boundary's contract (the owner's
  // ruling of 2026-12-04, narrow/param-abi.js), however many reads hand an element on as it is; one whose
  // elements some read asks the kind of is an array of what the host means it to be.
  const EVIDENCE = [computed, asked]
  const note = (set, key) => { if (!set.has(key)) { set.add(key); askedMore(key) } }
  const notedInto = (set, into) => Array.isArray(into) ? into.some(k => set.has(k)) : set.has(into)
  const elemsFrom = new Map()   // the key of a binding's elements → the binding's
  const elemsKey = (key) => { let k = elemsOf.get(key); if (k === undefined) { elemsOf.set(key, k = 'elems\0' + key); elemsFrom.set(k, key) } return k }
  // The elements of what `recv` holds: the array cell's where the summary names one (the host's or not), else the binding's.
  const elementsOf = (recv) => {
    const r = kindOfExpr(recv)
    if (tagOf(r) === K.ARRAY && paramOf(r) !== UNKNOWN) { const c = cell(paramOf(r)); let key = elementKeys.get(c); if (key === undefined) elementKeys.set(c, key = 'elem\0' + c); return key }
    const key = typeof recv === 'string' ? keyOf(recv) : null
    return key === null ? null : elemsKey(key)
  }
  // the key of what `v` names: a binding's, or an element's by what holds it
  const evidenceKey = (v) => typeof v === 'string' ? keyOf(v) : Array.isArray(v) && v[0] === '[]' ? elementsOf(v[1]) : null
  const noteValue = (set, v) => { const key = evidenceKey(v); if (key !== null) note(set, key) }
  // a binding that flows into bindings holds what they hold: what is noted of their elements is noted of its own
  const elemsInto = (set, into) => {
    if (Array.isArray(into)) { for (const k of into) if (elemsInto(set, k)) return true; return false }
    const key = typeof into === 'number' ? elemsOf.get(into) : undefined
    return key !== undefined && set.has(key)
  }
  // A test against what is no number asks the kind: a string, a boolean, nothing; a side of no kind yet says
  // nothing. So does `typeof`, which prepare leaves beside the code of the type it is tested for. The plan's own
  // loop copies test kinds this way too: the boundary reads the evidence ahead of them, narrow/param-abi.js.
  // (Made once: a closure made at each test is memory the hosted compiler keeps for the whole compile.)
  const otherKind = (e) => { const k = kindOfExpr(e); return tagOf(k) !== K.NONE && !hasTag(k, K.NUMBER) }
  const asks = (a, b) => { if (Array.isArray(a) && a[0] === 'typeof') noteValue(asked, a[1]); else if (otherKind(b)) noteValue(asked, a) }
  const flows = (key, into, elems = false) => { readsAsked(into); for (const set of EVIDENCE) { if (notedInto(set, into)) note(set, key); if (elems && elemsInto(set, into)) note(set, elemsKey(key)) } }
  const useOf = (n, cx, into) => {
    // `n` is read in context `cx`; `into` names the key(s) it flows into under FLOW.
    if (typeof n === 'string') {
      const key = keyOf(n)
      if (key === null) return
      arrayUse(kinds[key] ?? K.NONE, cx, into)
      if (cx === RECEIVER) cx = OTHER
      const level = cx === FLOW ? (strungInto(into) ? STR : demandOf(into)) : cx
      if (cx === FLOW && into !== null) flows(key, into, true)
      if (level !== NEUTRAL) useKey(key, level)
      return
    }
    if (!(Array.isArray(n) && n[0] === '.' && typeof n[2] === 'string')) { demand(n, cx, into); return }
    demand(n[1], n[2] === 'length' && tagOf(kindOfExpr(n[1])) === K.ARRAY ? RECEIVER : PRIMITIVE_METHODS.has(n[2]) ? OTHER : STR)
    const keys = slotKeysOf(n[1], n[2])
    if (!keys.length) return
    const level = cx === FLOW ? demandOf(into) : cx === RECEIVER ? OTHER : cx
    if (level === NEUTRAL) return
    for (const key of keys) useKey(key, level)
  }
  // A function's result, keyed beside the bindings: `return e` flows into it.
  const resultKeys = new Map()
  const resultKey = (scope) => { let key = resultKeys.get(scope); if (key === undefined) resultKeys.set(scope, key = 'ret\0' + scope); return key }
  /** The result of `callee` read in context `cx`. */
  const readResult = (callee, cx, into) => { const level = cx === FLOW ? (strungInto(into) ? STR : demandOf(into)) : cx; if (cx === FLOW && into !== null) flows(resultKey(callee), into); if (level !== NEUTRAL) useKey(resultKey(callee), level) }
  /** The key of an element access. A typed array has elements and nothing
   *  else to name, so its key is no property key; nor is the read a conversion
   *  (`a[NaN]` is no element): no evidence either way. Any other receiver
   *  takes a property key. */
  // A typed array's index converts to a key: a number indexes an element, a
  // string names a property, so the read is compatible with a number without
  // proving one (a parameter read only there keeps its key as it is; one also
  // stepped or added is a number by the boundary contract, param-numeric.js).
  // A key the summary names more in than a Number and its absence is read as
  // what it holds: `W[true]` and `W[null]` name no element, and the number a
  // converting store keeps of them (emit/dispatch.js boolCarrier) names one.
  const index = (key, recv) => { if (tagOf(recv) === K.TYPED && !namesBeside(kindOfExpr(key), NUMBER_BIT | bitOf(K.ABSENT))) useOf(key, NEUTRAL); else demand(key) }
  // The names a guard proves numbers on the current path (numericProofs): a
  // `return x`, or an assignment `t = x` (the lowering of an early return),
  // reads a number there, not the parameter's identity. A name the guarded
  // statement assigns is not held; a closure's body starts with none.
  let provenNumeric = null
  const provenRead = (v) => typeof v === 'string' && provenNumeric?.has(v)
  const isNumberExprHere = (b) => { if (typeof b !== 'string') return false; const k = kindOfExpr(b); return tagOf(core(k)) === K.NUMBER && !hasTag(k, K.NULLISH) && !hasTag(k, K.ABSENT) }
  const under = (names, body) => {
    if (!names.size) return run(body)
    const assigned = assignedIn(body)
    const prior = provenNumeric
    provenNumeric = new Set(prior ?? [])
    for (const name of names) if (!assigned.includes(name)) provenNumeric.add(name)
    run(body)
    provenNumeric = prior
  }
  const provenArm = (arm, names, cx, into) => { if (typeof arm === 'string' && (names.has(arm) || provenNumeric?.has(arm))) useOf(arm, COMPAT); else useOf(arm, cx, into) }
  /** A statement: calls and stores there leave their result unread. */
  const run = (n) => { if (Array.isArray(n) && (n[0] === '=' || n[0] === '()' && n.length > 2)) demand(n, NEUTRAL); else demand(n) }
  const isStringExpr = (e) => tagOf(kindOfExpr(e)) === K.STRING
  const isBigintExpr = (e) => tagOf(kindOfExpr(e)) === K.BIGINT
  const isNumberExpr = (e) => typeof e === 'number' || (Array.isArray(e) && ((e[0] == null && typeof e[1] === 'number') || NUMBER_OPS.has(e[0]) || e[0] === 'u-' || e[0] === 'u+' || (e[0] === '.' && e[2] === 'length'))) || tagOf(kindOfExpr(e)) === K.NUMBER
  const relCx = (o) => isStringExpr(o) || isBigintExpr(o) ? OTHER : isNumberExpr(o) ? NUM : COMPAT
  const eqCx = (value, other) => {
    if (kindOfExpr(other) !== NUMBER) return OTHER
    const k = kindOfExpr(value)
    return tagOf(core(k)) === K.NUMBER && !hasTag(k, K.NULLISH) ? NUM : COMPAT
  }
  const argCount = (a) => a == null ? 0 : Array.isArray(a) && a[0] === ',' ? a.length - 1 : 1
  const argAt = (a, i) => Array.isArray(a) && a[0] === ',' ? a[i + 1] : a
  // Kinds and escapes are settled before demand starts. Every round reads the
  // same callable members and parameter keys; only their demanded levels move.
  const callDemandTargets = new Map()
  const demandTargets = (id) => {
    let targets = callDemandTargets.get(id)
    if (!targets) callDemandTargets.set(id, targets = { ids: membersOf(id).filter(id => !escaped.has(id)), params: [] })
    return targets
  }
  const demandParams = (targets, i) => {
    let keys = targets.params[i]
    if (keys !== undefined) return keys
    keys = targets.ids.length ? [] : null
    for (const id of targets.ids) {
      const name = callableParams(id)[i]
      if (name == null || callableDefaults(id)?.[name] != null) { keys = null; break }
      keys.push(keyIn(id, name))
    }
    targets.params[i] = keys
    return keys
  }
  const demand = (n, cx = OTHER, into = null) => {
    if (n == null || typeof n === 'number') return
    if (typeof n === 'string') { useOf(n, cx, into); return }
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op == null || op === 'str' || op === 'bool' || op === 'nan') return
    if (op === '=>') return   // its body and defaults are walked in its own frame
    if (op === ';' || (op === '{}' && isBlock(n))) { for (let i = 1; i < n.length; i++) run(n[i]); return }
    if (op === 'if') { demand(n[1]); under(numericProofs(n[1], true, isNumberExprHere), n[2]); under(numericProofs(n[1], false, isNumberExprHere), n[3]); return }
    if (op === 'while') { demand(n[1]); under(numericProofs(n[1], true, isNumberExprHere), n[2]); return }
    if (op === 'return') {
      if (n.length > 1) { if (provenRead(n[1])) useOf(n[1], COMPAT); else if (current != null) useOf(n[1], FLOW, resultKey(current)); else demand(n[1]) }
      return
    }
    if (op === '.') { if (typeof n[2] === 'string') useOf(n, cx, into); else { demand(n[1]); demand(n[2]) } return }
    if (op === '[') {
      const r = kindOfExpr(n), key = elementKey(r)
      arrayUse(r, cx, into)
      for (let i = 1; i < n.length; i++) {
        const item = n[i]
        if (key !== null && item?.[0] !== '...') useOf(item, FLOW, key)
        else demand(item)
      }
      return
    }
    if (op === '{}' && isLiteral(n)) {
      // A literal's value flows into its slot; a shorthand `{ g }` reads `g`.
      const sid = sidOf(kindOfExpr(n))
      for (let i = 1; i < n.length; i++) {
        const p = n[i], key = typeof p === 'string' ? p : p[0] === ':' ? p[1] : null, value = typeof p === 'string' ? p : p[0] === ':' ? p[2] : p[1]
        if (sid !== UNKNOWN && typeof key === 'string' && !isBrand(key)) useOf(value, FLOW, slotKey(sid, key)); else demand(value)
      }
      return
    }
    if (op === 'let' || op === 'const') { for (let i = 1; i < n.length; i++) { const d = n[i]; if (Array.isArray(d) && d[0] === '=') { if (provenRead(d[2])) useOf(d[2], COMPAT); else if (typeof d[1] === 'string') useOf(d[2], FLOW, keyOf(d[1])); else demand(d[2]) } } return }
    if (op === '=') {
      // A store also yields its original RHS. That result can be observed
      // independently of the destination's converting readers. Down a chain
      // `a = b = … = v` the value v is read once: it flows into each target's
      // keys and into this read's, where reading it here and again for the
      // store read each level twice (2^n walks for n links).
      // `plain` holds a bit for each context the value is read in besides.
      const keys = []
      let plain = 0, stored = null
      if (cx === FLOW) { if (into === null) plain |= 1 << OTHER; else if (Array.isArray(into)) for (const k of into) keys.push(k); else keys.push(into) }
      else if (cx !== NEUTRAL) plain |= 1 << cx
      let v = n
      for (; Array.isArray(v) && v[0] === '='; v = v[2]) {
        const t = v[1]
        if (typeof t === 'string') { if (provenRead(v[2])) plain |= 1 << COMPAT; else { const key = keyOf(t); if (key === null) plain |= 1 << OTHER; else keys.push(key) } }
        else if (Array.isArray(t) && t[0] === '.' && typeof t[2] === 'string') { demand(t[1]); const ks = slotKeysOf(t[1], t[2]); if (!ks.length) plain |= 1 << OTHER; for (const k of ks) keys.push(k) }
        else if (Array.isArray(t) && t[0] === '[]') {
          const r = kindOfExpr(t[1]), key = indexedKey(r, t[2])
          demand(t[1], key === null ? OTHER : RECEIVER); index(t[2], r)
          if (key !== null) keys.push(key)
          else {
            plain |= 1 << (tagOf(r) === K.TYPED && typedElemKind(r) === NUMBER && typedElementKey(t[2], kindOfExpr(t[2]) === NUMBER) ? NUM : OTHER)
            // (into elements the demand names no key for: what is noted of them is noted of the value)
            const elems = elementsOf(t[1])
            if (elems !== null) (stored ??= []).push(elems)
          }
        }
        else { demand(t); plain |= 1 << OTHER }
      }
      if (stored) readsAsked(stored)
      if (stored) for (const set of EVIDENCE) if (notedInto(set, stored)) noteValue(set, v)
      if (keys.length) useOf(v, FLOW, keys.length === 1 ? keys[0] : keys)
      for (let c = OTHER; c <= RECEIVER; c++) if (plain & 1 << c) useOf(v, c)
      return
    }
    // `+` and `+=` convert a number, a boolean or a nullish operand and concatenate a string; against a string operand the other is a string.
    if (op === '+=' && typeof n[1] === 'string' && keyOf(n[1]) !== null && strungInto(keyOf(n[1]))) { useOf(n[1], STR); useOf(n[2], STR); return }
    // (a value joined to a string, or ordered against one, is asked what it is: it may be a string itself)
    if ((op === '+' || op === '+=' || op === '<' || op === '<=' || op === '>' || op === '>=') && n.length === 3) { if (isStringExpr(n[2])) noteValue(asked, n[1]); if (isStringExpr(n[1])) noteValue(asked, n[2]) }
    if (op === '+=') { const str = isStringExpr(n[1]) || isStringExpr(n[2]), num = tagOf(core(kindOfExpr(n[1]))) === K.NUMBER && tagOf(core(kindOfExpr(n[2]))) === K.NUMBER; useOf(n[1], str ? OTHER : num ? NUM : COMPAT); useOf(n[2], str ? OTHER : num ? NUM : COMPAT); return }
    // Beside a BigInt operand ToNumeric completes only for a BigInt (kind.js
    // arith): a Number there throws, so the read converts nothing.
    if (MUTATE_OPS.has(op)) { const cx = n[2] !== undefined && isBigintExpr(n[2]) ? OTHER : NUM; useOf(n[1], cx); if (n[2] !== undefined) useOf(n[2], cx); return }
    if (NUMBER_OPS.has(op) || op === 'u-' || op === 'u+' || op === '+1' || op === '-1') { const cx = n.length === 3 && (isBigintExpr(n[1]) || isBigintExpr(n[2])) ? OTHER : NUM; for (let i = 1; i < n.length; i++) useOf(n[i], cx); return }
    // the sum read as a string is a concatenation: its operands are read as strings
    if (op === '+' && n.length === 3 && (cx === STR || (cx === FLOW && strungInto(into)))) { useOf(n[1], STR); useOf(n[2], STR); return }
    if (op === '+') { const num = tagOf(core(kindOfExpr(n[1]))) === K.NUMBER && tagOf(core(kindOfExpr(n[2]))) === K.NUMBER; useOf(n[1], isStringExpr(n[2]) || isBigintExpr(n[2]) ? OTHER : num ? NUM : COMPAT); useOf(n[2], isStringExpr(n[1]) || isBigintExpr(n[1]) ? OTHER : num ? NUM : COMPAT); return }
    // A relational compare converts against a number; two strings compare as strings, so an unknown pair is compatible.
    if (op === '<' || op === '<=' || op === '>' || op === '>=') { useOf(n[1], relCx(n[2])); useOf(n[2], relCx(n[1])); return }
    if (op === '[]') {
      const r = kindOfExpr(n[1]), key = indexedKey(r, n[2])
      useOf(n[1], key === null ? OTHER : RECEIVER); index(n[2], r)
      const level = cx === FLOW ? (strungInto(into) ? STR : demandOf(into)) : cx, name = literalKeyOf(n[2])
      // (the same of an element no key of the demand's names: the host's array, a parameter's of no known kind)
      if (key === null) { const elems = elementsOf(n[1]); if (elems !== null) { if (level === NUM) note(computed, elems); else if (level === STR) note(asked, elems); if (cx === FLOW && into !== null) flows(elems, into) } }
      else if (cx === FLOW && into !== null) flows(key, into)
      if (key !== null) { if (level !== NEUTRAL) useKey(key, level) }
      // A field: the one a literal key names, as the dot form reads it; any of the receiver's shapes under a computed key.
      else if (name !== null) { if (level !== NEUTRAL) for (const k of slotKeysOf(n[1], name)) useKey(k, level) }
      else if (tagOf(core(r)) === K.OBJECT && paramOf(r) !== UNKNOWN) for (const sid of shapesOf(paramOf(r))) readWhole(sid)
      return
    }
    // A value-carrying operator reads its arms in the context of its own read;
    // `??` tests its left arm for nullish, which ToNumber would make NaN, whether its answer is read or not (`(a ??= 7)` stores by the test).
    if (op === '?' || op === '?:') { demand(n[1]); provenArm(n[2], numericProofs(n[1], true, isNumberExprHere), cx, into); provenArm(n[3], numericProofs(n[1], false, isNumberExprHere), cx, into); return }
    if (op === '&&' || op === '||') { useOf(n[1], cx, into); useOf(n[2], cx, into); return }
    if (op === '??') { useOf(n[1], atMost(COMPAT, cx, into) ?? COMPAT); useOf(n[2], cx, into); return }
    // For number|undefined locals, equality with a definite number cannot
    // distinguish undefined from numeric NaN. Other kinds still require the
    // compatible (non-coercing) contract: null/boolean identity must survive.
    // a loop copy's guard asks the type for the compiler: no read of the program's
    if (isNumberGuard(n)) { useOf(n[1][1], NEUTRAL); return }
    if (op === '==' || op === '!=' || op === '===' || op === '!==') {
      // `x !== x` holds for NaN alone: of a number it reads the number, of any other kind nothing.
      if (typeof n[1] === 'string' && n[1] === n[2]) { useOf(n[1], COMPAT); return }
      asks(n[1], n[2]); asks(n[2], n[1])
      useOf(n[1], eqCx(n[1], n[2])); useOf(n[2], eqCx(n[2], n[1])); return
    }
    if (op === ',') { for (let i = 1; i < n.length - 1; i++) demand(n[i]); useOf(n[n.length - 1], cx, into); return }
    if ((op === '(' || op === '()' && n.length === 2)) { useOf(n[1], cx, into); return }
    if (op === '()') {
      const callee = n[1], as = n[2], count = argCount(as)
      if (callee?.[0] === '.' && (callee[2] === 'push' || callee[2] === 'unshift' || callee[2] === 'concat') && !builtinReceiverMayHaveOwn(K.ARRAY, callee[2])) {
        const recv = kindOfExpr(callee[1]), concat = callee[2] === 'concat', key = elementKey(concat ? kindOfExpr(n) : recv)
        let spread = false
        for (let i = 0; i < count; i++) if (isSpread(argAt(as, i))) spread = true
        if (tagOf(recv) === K.ARRAY && key !== null && !spread) {
          demand(callee[1], RECEIVER)
          if (concat) {
            arrayUse(kindOfExpr(n), cx, into)
            const from = elementKey(recv)
            if (from !== null) useKey(from, strungInto(key) ? STR : demandOf(key))
          }
          for (let i = 0; i < count; i++) {
            const arg = argAt(as, i), r = kindOfExpr(arg)
            if (concat && tagOf(r) === K.ARRAY) {
              demand(arg, RECEIVER)
              const from = elementKey(r)
              if (from !== null) useKey(from, strungInto(key) ? STR : demandOf(key))
            } else if (concat && hasTag(r, K.ARRAY)) demand(arg)
            else useOf(arg, FLOW, key)
          }
          return
        }
      }
      if (callee?.[0] === '.' && callee[2] === 'forEach' && !builtinReceiverMayHaveOwn(K.ARRAY, 'forEach')) {
        const recv = kindOfExpr(callee[1]), key = elementKey(recv), cb = kindOfExpr(argAt(as, 0))
        if (key !== null && tagOf(cb) === K.CLOSURE && paramOf(cb) !== UNKNOWN) {
          const targets = demandTargets(paramOf(cb)), params = demandParams(targets, 0)
          if (params && targets.ids.length === membersOf(paramOf(cb)).length) {
            demand(callee[1], RECEIVER)
            useKey(key, strungInto(params) ? STR : demandOf(params))
            for (let i = 0; i < count; i++) demand(argAt(as, i))
            return
          }
        }
      }
      if (typeof callee === 'string') {
        // Math takes numbers, except sumPrecise, which takes an iterable.
        if ((callee.startsWith('Math.') || callee.startsWith('math.')) && !callee.endsWith('.sumPrecise')) { for (let i = 0; i < count; i++) useOf(argAt(as, i), NUM); return }
        const f = funcByName.get(callee)
        // A parameter with a default tells undefined from the NaN ToNumber makes of it: a plain read.
        if (f && !escaped.has(callee)) { readResult(callee, cx, into); for (let i = 0; i < count; i++) { const p = f.sig.params[i]; if (p && !p.rest && f.defaults?.[p.name] == null) useOf(argAt(as, i), FLOW, keyIn(callee, p.name)); else demand(argAt(as, i)) } return }
      }
      // A closure binding by name, or the closure set a callee expression
      // reads (`TABLE[k](…)`): each member's parameter is a flow target; a
      // member that escaped, or a position it lacks, is a plain read.
      const key = typeof callee === 'string' ? keyOf(callee) : null
      const ck = typeof callee === 'string' ? (key === null ? undefined : kinds[key]) : (demand(callee), kindOfExpr(callee))
      if (ck !== undefined && tagOf(ck) === K.CLOSURE && paramOf(ck) !== UNKNOWN) {
        const members = membersOf(paramOf(ck))
        if (members.length === 1) {
          const id = members[0], names = callableParams(id)
          if (!escaped.has(id)) readResult(id, cx, into)
          for (let i = 0; i < count; i++) { const name = i < names.length ? names[i] : null; if (!escaped.has(id) && name != null && callableDefaults(id)?.[name] == null) useOf(argAt(as, i), FLOW, keyIn(id, name)); else demand(argAt(as, i)) }
          return
        }
        const targets = demandTargets(paramOf(ck))
        for (const id of targets.ids) readResult(id, cx, into)
        for (let i = 0; i < count; i++) {
          const keys = demandParams(targets, i)
          if (keys) useOf(argAt(as, i), FLOW, keys); else demand(argAt(as, i))
        }
        return
      }
      // `new Float64Array(x)` sizes by a number and copies an array: the
      // argument is no evidence either way (a parameter read only there
      // stays ANY, the host's array copies); a view's offset and length are
      // numbers.
      if (typeof callee === 'string' && callee.startsWith('new.') && (TYPED_CTOR.test(callee) || callee === 'new.ArrayBuffer')) { for (let i = 0; i < count; i++) useOf(argAt(as, i), i === 0 ? NEUTRAL : NUM); return }
      // `Array(x)` sizes by a number and holds anything else: no evidence either
      // way of a Number, and the one element where it is anything else (`Array(true)`).
      if (callee === 'new.Array' && count === 1) { const a = argAt(as, 0); useOf(a, namesBeside(kindOfExpr(a), NUMBER_BIT) ? OTHER : NEUTRAL); return }
      // (what a builtin is handed to run answers it: `map` keeps the value, `sort` asks its sign)
      for (let i = 0; i < count; i++) {
        const arg = argAt(as, i), k = kindOfExpr(arg)
        demand(arg)
        if (knownClosure(k)) for (const id of membersOf(paramOf(k))) deny(resultKey(id))
      }
      return
    }
    for (let i = 1; i < n.length; i++) demand(n[i])
  }
  const seedable = new Map()   // exported parameters the demand may seed NUMBER: key → [function, parameter]
  for (const f of funcs) if (exportedNames.has(f.name)) for (const p of f.sig.params) if (!p.rest && !f.defaults?.[p.name]) seedable.set(keyIn(f.name, p.name), [f.name, p.name])
  // An explicit numeric entry prologue is already the host boundary's coercion.
  // Later reads observe the overwritten value and cannot revoke that contract;
  // a parameter default runs before the prologue and reads the host's value.
  const entryNumeric = new Set()
  for (const f of funcs) if (exportedNames.has(f.name) && !f.defaults) {
    const pending = [f.body]
    while (pending.length) {
      const n = pending.shift()
      if (!Array.isArray(n)) break
      if (n[0] === ';' || isBlock(n)) { pending.unshift(...n.slice(1)); continue }
      if (n[0] !== '=' || typeof n[1] !== 'string' || n[2]?.[0] !== 'u+' || n[2][1] !== n[1]) break
      const key = keyIn(f.name, n[1])
      if (!seedable.has(key)) break
      entryNumeric.add(key)
    }
  }

  // A round walks the scopes that are due, callers ahead of callees; one that walked them all and moved nothing is the
  // fixpoint. Every key rises through a lattice of finite height, so the
  // rounds are bounded; a bound this far above any program is a bug.
  const rounds = (step) => { for (let round = 0; ; round++) { if (round === 10000) throw new Error('summary: no fixpoint'); if (!step()) return } }
  /** A walk of `scope` begins: what its last one read, deferred and handed on no longer stands. */
  const begin = (scope) => {
    walking = scope
    walkOf[scopeNo(scope)] = ++walks
    const late = deferredIn.get(scope), handed = handedIn.get(scope)
    if (late !== undefined) late.length = 0
    if (handed !== undefined) { for (const entry of handed) entry.stale = true; handed.length = 0 }
  }
  const walkScope = (scope, marked) => {
    begin(scope)
    marking = marked; noteCount = 0
    if (scope === MODULE) {
      current = null; reset()
      grown.clear()   // the init pushes are counted afresh by every walk of the module's statements
      for (const top of tops) stmt(top)
    }
    else if (typeof scope === 'number') walkClosure(scope)
    else walkNamed(funcByName.get(scope))
    if (!marked) return
    marking = false
    const no = scopeNo(scope)
    let read = readsOf[no]
    if (read === undefined || read.length !== noteCount) readsOf[no] = read = new Int32Array(noteCount)
    for (let i = 0; i < noteCount; i++) read[i] = notes[i]
  }
  /** A scope's place in a round: its arguments' hulls settle, every scope that calls it having had its own, and it is walked where it is due. */
  const turn = (scope, whole) => {
    const args = argEntries.get(scope)
    // (in a circle of calls the round's end settles them, but the first time)
    if (args !== undefined && args.stale && !(behind.has(scope) && argRanges.has(scope))) settleEntry(args)
    // (a round of every scope notes no reads: where one moved nothing its last ones stand, and one that moved something was due by them)
    if (whole || isDue(scope)) walkScope(scope, !whole)
  }
  const walkNamed = (f) => {
    if (f.start) return   // walked where the module's statements call it
    const name = f.name, unseen = callerUnseen(name)
    // A caller the walk never sees (the host, an escape) hands a rest array of anything.
    if (f.rest) { if (openCaller(name, f)) restUnknown(name, f.rest); else raise(kinds, keyIn(name, f.rest), restArrayOf(name)) }
    if (escaped.has(name)) for (const p of f.sig.params) if (!p.rest) bindParam(keyIn(name, p.name), ANY)
    if (exportedNames.has(name) || unseen) runDefaults(name, f.defaults)
    meet(CALL, callNo(name, CONTEXTS))
    const contexts = initContexts.get(name), plain = contexts === undefined || plainInits.has(name) || escaped.has(name)
    severally = contexts !== undefined && contexts.size > (plain ? 0 : 1)
    if (plain) walkFunction(name, f.body, paramNamesOf(f), f.defaults)
    if (contexts !== undefined) for (const c of contexts.values()) { activeCtx = c; walkFunction(name, f.body, paramNamesOf(f), f.defaults); activeCtx = null }
    severally = false
    if (answering.has(name) || isHosts(name)) {
      // (an exported binding's value, by the function that reads it: what its declaration gave it)
      const value = f.sig.value, key = value === undefined ? undefined : keyIn(MODULE, value), k = answerOf(name)
      if (value === undefined) handOver(name, f.body, k)
      else handOver(null, key === undefined ? null : definitions[key]?.[1], k)
    }
  }
  const walkClosure = (id) => {
    const unseen = callerUnseen(id)
    if (escaped.has(id)) for (const p of closureParams[id]) if (p != null) bindParam(keyIn(id, p), ANY)
    if (unseen) runDefaults(id, closureDefaults[id])
    if (closureParams[id].restName != null) { if (escaped.has(id)) restUnknown(id, closureParams[id].restName); else raise(kinds, keyIn(id, closureParams[id].restName), restArrayOf(id)) }
    walkFunction(id, closureBodies[id], closureParams[id], closureDefaults[id])
    if (isHosts(id)) handOver(id, closureBodies[id], answerOf(id))
  }
  const walkRound = (whole) => {
    changed = intervalsMoved = false
    numRound++
    retainSeen.clear(); hostSeen.clear()   // the walks' records, afresh each round (retain)
    // What the walks find of the program as they go stands where every one of them goes again: what each test decided (the
    // round without a change, its kinds settled, decides), the arrays functions build, what is spread where.
    if (whole) { decisions.clear(); ownBuilds.clear(); lateOwners.clear(); lateRuns.clear(); builds.clear(); spreadSources.clear() }
    for (const f of funcs) if (!f.start && openCaller(f.name, f)) reach(f.name)   // (a dispatcher is called by emitted code)
    for (let id = 0; id < closureBodies.length; id++) if (hostClosures.has(id) || escaped.has(id)) reach(id)
    if (callsMoved || fresh.length) orderCalls()
    for (const scope of order) turn(scope, whole)
    for (let i = 0; i < fresh.length; i++) turn(fresh[i], whole)
    current = null
    begin(TAIL)
    for (const c of initStored) { const r = cell(c); if (grown.has(r)) { unknown.add(r); resizedElsewhere.add(r) } }
    for (const name of hostGlobals) { const key = keyIn(MODULE, name); if (key !== undefined) handOver(null, definitions[key]?.[1], kinds[key] ?? K.NONE) }
    const seen = new Set()
    for (const key of declared.get(MODULE)?.values() ?? []) retain(kinds[key] ?? K.NONE, seen)
    for (const id of hostClosures) for (const key of captures.get(id) ?? []) retain(kinds[key] ?? K.NONE, seen)
    for (const sid of hostSchemas) if (retainedSchemas.has(sid)) hostWrites(sid)
    settleArgs()
    // A conversion, an `await`, an iteration may read the key such a function is kept under: one that no call the walk
    // follows ever reached is called there, if anywhere.
    if (!changed) for (const id of underKeys) if (!reached.has(id)) escapeId(id)
    if (!numsStrict && (!changed || !intervalsMoved) && [...deferredIn.values()].some(late => late.length)) {
      numsStrict = changed = true
      for (const late of deferredIn.values()) for (const id of late) raiseNums(cell(id), null)
    }
    return changed
  }
  // A fact a walk reads ahead of the walk that finds it (what a call answers, its function walked after it) is the round
  // before's: its move is a change, or what read it stays a round old. Armed, one more round of a settled solve moves none.
  const fixpoint = () => {
    confirming = false
    rounds(() => {
      const whole = confirming, still = !walkRound(whole)
      if (DBG_INVARIANTS && whole && !still) throw unmarked ?? new Error('summary: a walk left out as not due reached something new')
      confirming = still && !whole   // (a round of the due that moved nothing asks every walk whether the marks told all)
      return !(still && whole)
    })
    if (DBG_INVARIANTS) assertSettled(queryFacts, () => walkRound(true))
  }
  // What the host may pass: an exported function's parameters; one the export
  // contract normalizes at entry (`boundaryTyped`, narrow/param-abi.js: its
  // constructor, then `+` when written) arrives as that typed array. A rest
  // parameter is always the array the export collects (the fixpoint binds it).
  const seed = (numeric) => {
    for (const key of undeclaredGlobals) raise(kinds, key, NULLISH)
    for (const f of funcs) if (exportedNames.has(f.name)) for (const p of f.sig.params) { if (p.rest) continue; const key = keyIn(f.name, p.name); bindParam(key, p.boundaryTyped ? kind(K.TYPED, encodeTypedElemAux(p.boundaryTyped.replace('+', ''), false)) : numeric.includes(key) ? NUMBER : ANY, false, true) }
  }
  // A module global a top-level statement stores unconditionally was assumed
  // written before any read (`initWrites`). The initializers run every statement
  // up to its first such store, its own value included, and what they call: a
  // function they call that reads the global reads it undefined (`const before =
  // parse(3)` ahead of `parse.prop = …`). Decided over the settled kinds, which
  // name what a call runs: a named function its frame, a closure value the
  // closures its kind names, a builtin's method (a receiver of a builtin kind, a
  // literal's chain) the callbacks it is passed, a slot's call the closures the
  // slot holds; a call nothing names may run every closure and function made so
  // far, as may a spread or an iteration in a program that defines an iterator,
  // and any read or operator in one that defines an accessor or a conversion. A
  // global so read holds the nullish it starts as, and the kinds settle again.
  // A read is any mention but the target of `=` or of `??=`, which tests the bits
  // it finds whatever its kind says.
  // The same order decides the arrays the init pushes freeze (`grown`): one a
  // function reaches, by a name or by any read that answers it (a field's, a Map's),
  // run by a statement up to the one with the last
  // of its pushes, is read short of its count there (`short`). The statements'
  // own mentions are the module's, which reads an array by what it holds then.
  // And so it decides whether a function meets an array a loop of the start fills before the loop has
  // (`fillMet`): one it holds, run up to that loop's statement.
  let initOrder = null
  const settleAssumed = () => {
    for (;;) {
      const met = [], asked = []     // constructions (filledSites)
      for (const [node, f] of filledSites) if (f !== null) { const m = fillMet(f); if (m === null) asked.push(node); else if (m) met.push(node) }
      const early = assumedInit.size || grown.size || asked.length ? (initOrder ??= initOrderOf())(asked, met) : []
      if (!early.length && !met.length) return
      for (const name of early) { const key = assumedInit.get(name); assumedInit.delete(name); undeclaredGlobals.push(key); raise(kinds, key, NULLISH) }
      for (const node of met) {
        const f = filledSites.get(node)
        for (const s of f.stores) fillStores.delete(s[1])
        filledSites.delete(node); metFills.add(node)
        readsOf[scopeNo(f.walk)] = undefined   // (due: its next walk finds the construction one of holes)
      }
      fixpoint()
    }
  }
  const initOrderOf = () => {
    const stmts = [], scopes = []     // each statement, and the scope of its names (a loop's function holds the loop's)
    const flatten = (n, scope) => {
      const loop = scope === MODULE ? startLoop(n) : null
      if (loop !== null) flatten(loop.body[1], loop.name)
      else if (Array.isArray(n) && n[0] === ';') for (let i = 1; i < n.length; i++) flatten(n[i], scope)
      else if (n != null) { stmts.push(n); scopes.push(scope) }
    }
    for (const top of tops) flatten(top, MODULE)
    // The first statement storing each global on every run: itself, a sequence's
    // part, a declarator's value, a chained value (`id = parse.id = c => …`).
    const firstStore = new Map()
    const stores = (n, at) => {
      if (!Array.isArray(n)) return
      const given = givesName(n)
      if (given !== null) {
        if (assumedInit.has(given[1]) && !firstStore.has(given[1])) firstStore.set(given[1], at)
        if (given === n) stores(n[2], at)
      }
      if (n[0] === ',') for (let i = 1; i < n.length; i++) stores(n[i], at)
      if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && n[i][0] === '=') stores(n[i][2], at)
    }
    stmts.forEach(stores)
    // Whether the program defines an iterator (a literal's `@@iterator` key, a store
    // to one, a class's method of the name) or holds the key as a value: only then may an iteration run its code.
    const iterSym = (k) => k === '@@iterator' || k === '@@asyncIterator' || Array.isArray(k) && k[0] === 'str' && iterSym(k[1])
    let iterates = funcs.some(f => f.name.includes('@@iterator') || f.name.includes('@@asyncIterator'))
    const iterKey = (n) => {
      if (!Array.isArray(n) || iterates) return
      if (iterSym(n) || n[0] === ':' && iterSym(n[1]) || MUTATE_OPS.has(n[0]) && Array.isArray(n[1]) && (n[1][0] === '.' || n[1][0] === '[]') && iterSym(n[1][2])) { iterates = true; return }
      for (let i = 1; i < n.length; i++) iterKey(n[i])
    }
    for (const top of tops) iterKey(top)
    for (const f of funcs) { iterKey(f.body); if (f.defaults) for (const k in f.defaults) iterKey(f.defaults[k]) }
    const hooks = conversions || accessors?.size > 0 || funcs.some(f => f.name.endsWith(ACCESSOR_GET) || f.name.endsWith(ACCESSOR_SET))
    return (asked, met) => {
      // The arrays the init pushes freeze, each with the statement holding the
      // last of its pushes: -1 for a push no statement holds, which no count follows.
      const growing = new Map(), pushed = new Map()
      for (const [c, g] of grown) { growing.set(cell(c), -1); for (const s of g.sites) pushed.set(s, cell(c)) }
      // The arrays asked of, by the stores that fill them: the cell of each, and the statement holding its loop.
      const filling = new Map(), tracked = new Set(growing.keys())
      for (const node of asked) if (cells.has(node)) { const c = cell(cells.get(node)); filling.set(filledSites.get(node).stores[0], { node, c, at: -1 }); tracked.add(c) }
      const place = (n, at) => {
        if (!Array.isArray(n) || n[0] === '=>') return
        const c = pushed.get(n), f = filling.get(n)
        if (c !== undefined) growing.set(c, at)
        if (f !== undefined) f.at = at
        for (let i = 1; i < n.length; i++) place(n[i], at)
      }
      if (pushed.size || filling.size) for (let at = 0; at < stmts.length; at++) place(stmts[at], at)
      short.clear()
      for (const [c, last] of growing) if (last < 0) short.add(c)
      const bindingKind = (name, scope) => { const key = keyOf(name, scope); return key === null ? null : kinds[key] ?? K.NONE }
      // The callables a kind names: [] where it holds none (a primitive is no
      // function: a call of one throws, a builtin handed one calls none), null
      // where it may hold any.
      const callablesOf = (k) => {
        const c = core(k)
        if (c === K.NONE || tagOf(c) === K.NONE || primitiveKinds(c)) return []
        return tagOf(c) === K.CLOSURE && paramOf(c) !== UNKNOWN ? membersOf(paramOf(c)) : null
      }
      // The kinds a read may have, from the settled kinds, unjoined (a join would
      // unify what the solve keeps apart): a name's, a slot's through a receiver of
      // known shape, a builtin method's result on a literal or a known value; null
      // where nothing names it.
      const ARRAY_ANY = kind(K.ARRAY, UNKNOWN)
      const readKinds = (e, scope) => {
        if (typeof e === 'string') { const k = bindingKind(e, scope); return k === null ? null : [k] }
        if (!Array.isArray(e)) return null
        if (e[0] === 'str') return [STRING]
        if (e[0] === '[') return [ARRAY_ANY]
        // A call's result: a Number of Math's, what a function of the module returns.
        if (e[0] === '()' && typeof e[1] === 'string' && keyOf(e[1], scope) === null) return e[1].startsWith('math.') ? [NUMBER] : funcByName.has(e[1]) ? [results.get(e[1]) ?? K.NONE] : null
        if (e[0] === '()' && Array.isArray(e[1]) && e[1][0] === '.' && typeof e[1][2] === 'string') {
          const rs = readKinds(e[1][1], scope), m = e[1][2]
          if (rs === null || !rs.length) return null
          if (rs.every(r => tagOf(core(r)) === K.STRING)) return m === 'split' ? [ARRAY_ANY] : STRING_RESULTS.has(m) ? [STRING] : null
          return rs.every(r => tagOf(core(r)) === K.ARRAY) && ARRAY_RESULTS.has(m) ? [ARRAY_ANY] : null
        }
        // An element: an array's holds what its cell holds, a typed array's a
        // number, a string's a string (a hole or an index past the end, nothing).
        if (e[0] === '[]' && e.length === 3) {
          const rs = readKinds(e[1], scope)
          if (rs === null) return null
          const out = []
          for (const r of rs) {
            const c = core(r), t = tagOf(c)
            if (t === K.NONE) continue
            if (t === K.ARRAY && paramOf(c) !== UNKNOWN) out.push(elems[cell(paramOf(c))])
            else if (t === K.TYPED) out.push(typedElemKind(c))
            else if (t === K.STRING) out.push(STRING)
            else return null
          }
          return out
        }
        // An operator whose value is one of its operands' (`(by[c] ||= []).push(d)`).
        if (e[0] === '=' || e[0] === ',') return readKinds(e[e.length - 1], scope)
        if (OPERAND_VALUE.has(e[0])) {
          const i = e[0] === '?:' ? 2 : 1, a = readKinds(e[i], scope), b = a && readKinds(e[i + 1], scope)
          return b && [...a, ...b]
        }
        if (e[0] !== '.' || typeof e[2] !== 'string') return null
        const rs = readKinds(e[1], scope)
        if (rs === null) return null
        const out = []
        for (const r of rs) {
          const c = core(r), t = tagOf(c)
          if (t === K.NONE) continue
          if (t === K.OBJECT && paramOf(c) !== UNKNOWN) { const ks = slotKinds(paramOf(c), e[2]); if (ks === null) return null; out.push(...ks) }
          else if (t === K.CLOSURE && paramOf(c) !== UNKNOWN) { if (!closureKinds(paramOf(c), e[2], out)) return null }
          else return null
        }
        return out
      }
      // A property's kinds over the shapes an object kind names; null where a shape
      // lacks it (a store may have added it) or has lost its identity.
      const slotKinds = (id, prop) => {
        const out = []
        for (const sid of shapesOf(id)) { if (opaqueSchemas.has(sid) || schemas[sid].indexOf(prop) < 0) return null; out.push(slotOf(sid, prop)) }
        return out
      }
      // What the functions of a closure id hold under a name, a class's its base's too, onto `out`;
      // false where an accessor of the name answers, or a base the solve does not know.
      const closureKinds = (id, prop, out, depth = 0) => {
        for (const m of membersOf(id)) {
          const held = closureProps.get(m), base = held?.get(STATIC_BASE)
          if (held?.has(getterOf(prop))) return false
          out.push(held?.get(prop) ?? K.NONE, closureWild.get(m) ?? K.NONE)
          if (base !== undefined && (!knownClosure(base) || depth > 64 || !closureKinds(paramOf(base), prop, out, depth + 1))) return false
        }
        return true
      }
      const callablesIn = (ks) => { const out = []; for (const k of ks) { const c = callablesOf(k); if (c === null) return null; out.push(...c) } return out }
      // What a call runs: callables, 'builtin' (what it is passed), or null (anything made).
      const targetsOf = (callee, scope) => {
        if (typeof callee === 'string') {
          const key = keyOf(callee, scope)
          if (key !== null) return callablesOf(kinds[key] ?? K.NONE)
          if (funcByName.has(callee)) return [callee]
          return callee.startsWith('__') && iterates && (callee.startsWith('__iter') || callee.startsWith('__ag_')) ? null : 'builtin'
        }
        if (!Array.isArray(callee)) return null
        if (callee[0] === '=>') return [closureId(callee)]
        if (callee[0] === '.' && typeof callee[2] === 'string') {
          const rs = readKinds(callee[1], scope), m = callee[2]
          if (rs === null) return null
          const cs = rs.map(core).filter(c => tagOf(c) !== K.NONE)
          if (!cs.length) return []
          const tags = cs.map(tagOf)
          // (a member of the name the program stored on such a receiver is its own: anything)
          if (tags.some(t => builtinReceiverMayHaveOwn(t, m))) return null
          if (tags.every(t => BUILTIN_RECEIVERS.has(t))) return 'builtin'
          if (tags.every(t => t === K.ARRAY)) return ARRAY_METHODS.has(m) ? 'builtin' : null
          if (cs.every(c => tagOf(c) === K.CLOSURE && paramOf(c) !== UNKNOWN)) {
            if (m === 'bind') return []
            if (m === 'call' || m === 'apply') return cs.flatMap(c => membersOf(paramOf(c)))
            const held = []
            for (const c of cs) if (!closureKinds(paramOf(c), m, held)) return null
            return callablesIn(held)
          }
          if (cs.every(c => tagOf(c) === K.OBJECT && paramOf(c) !== UNKNOWN)) {
            // A shape with a slot of the name calls what the slot holds. A class's
            // instance calls its class's function of the name, where no store gives
            // an instance a member of its own under it (memberMayBeOwn).
            const ks = [], fns = []
            for (const c of cs) for (const sid of shapesOf(paramOf(c))) {
              if (opaqueSchemas.has(sid)) return null
              const fn = memberMayBeOwn(m) ? null : classOfSid(sid)?.methods.get(m) ?? null
              if (schemas[sid].indexOf(m) >= 0) ks.push(slotOf(sid, m))
              else if (fn === null) return null
              if (fn !== null) fns.push(fn)
            }
            const held = callablesIn(ks)
            return held === null ? null : fns.length ? [...held, ...fns] : held
          }
          return null
        }
        return null
      }
      // Per code unit (a named function, a closure id): the candidates it reads,
      // whether it calls what nothing names, what it makes, what it runs.
      const units = new Map()
      const unitOf = (key) => {
        let u = units.get(key)
        if (u) return u
        units.set(key, u = { reads: new Set(), held: new Set(), dynamic: false, wild: false, makes: new Set(), runs: new Set() })
        const f = typeof key === 'string' ? funcByName.get(key) : null
        const defaults = f ? f.defaults : closureDefaults[key]
        if (defaults) for (const name in defaults) scan(defaults[name], u, key)
        scan(f ? f.body : closureBodies[key], u, key)
        return u
      }
      // A call that runs none of the program's code, of what it is handed
      // either: a table's method on receivers of its builtin kind, a `for…of`'s
      // walk of a builtin sequence (`builtinCall`'s, of any receiver the walk reads).
      const runsNothing = (n, scope) => {
        const f = n[1]
        if (f === '__iter_arr') {
          const rs = n.length === 3 && !(Array.isArray(n[2]) && n[2][0] === ',') ? readKinds(n[2], scope) : null
          return rs !== null && rs.every(r => { const t = tagOf(core(r)); return t === K.NONE || WALKED.has(t) })
        }
        if (!Array.isArray(f) || f[0] !== '.' || typeof f[2] !== 'string' || memberMayBeOwn(f[2])) return false
        const rs = readKinds(f[1], scope)
        return rs !== null && rs.every(r => { const t = tagOf(core(r)); return t === K.NONE || TABLE_METHODS[t]?.has(f[2]) === true && !builtinReceiverMayHaveOwn(t, f[2]) })
      }
      // What a builtin, or a callee nothing names, may run of an argument: the
      // closures its kinds name, and under a member's name each class's function of
      // the name (`run(p.at)`). An argument no kind names may be any closure made so
      // far; one that may be a callable of no known set (any value), a method taken
      // as a value too (`wild`). A container is called by no builtin, but a host
      // calls what it holds.
      const unreached = (e, scope) => { const rs = readKinds(e, scope); return rs !== null && rs.every(r => tagOf(core(r)) === K.NONE) }
      const runMembers = (name, u) => { for (const fn of membersByName.get(name) ?? NO_MEMBERS) u.runs.add(fn) }
      const runArg = (a, u, scope) => {
        if (Array.isArray(a) && a[0] === '=>') { u.runs.add(closureId(a)); return }
        let ks, m = null
        if (typeof a === 'string') {
          const key = keyOf(a, scope)
          if (key === null) { if (funcByName.has(a)) u.runs.add(a); return }
          ks = [kinds[key] ?? K.NONE]
        } else {
          if (!Array.isArray(a) || a[0] == null || a[0] === 'str' || a[0] === 'bool' || a[0] === '!' || a[0] === 'typeof' || CONVERTING_RESULTS.has(a[0])) return
          if (a[0] === '.' && typeof a[2] === 'string') { m = a[2]; runMembers(m, u) }
          ks = readKinds(a, scope)
          if (ks === null) { u.dynamic = true; if (m === null) u.wild = true; return }
        }
        for (const k of ks) {
          const c = callablesOf(k)
          if (c !== null) { for (const id of c) u.runs.add(id); continue }
          u.dynamic = true
          if (m === null && hasTag(k, K.CLOSURE)) u.wild = true
        }
      }
      const hold = (k, u) => { const c = lenCell(k); if (c >= 0 && tracked.has(c)) u.held.add(c) }
      const scan = (n, u, scope) => {
        if (typeof n === 'string') {
          const key = keyOf(n, scope)
          if (key !== null) {
            if (assumedInit.get(n) === key) u.reads.add(n)
            if (tracked.size) hold(kinds[key] ?? K.NONE, u)
          }
          else if (funcByName.has(n)) u.makes.add(n)
          return
        }
        if (!Array.isArray(n) || n[0] === 'str') return
        const op = n[0]
        if (op === '=>') { u.makes.add(closureId(n)); return }
        if (tracked.size && (op === '.' || op === '[]' || op === '()')) hold(queries.at(scope).kindOfExpr(n), u)
        if (op === '.') { scan(n[1], u, scope); return }
        if (op === ':') { scan(n[2], u, scope); return }
        const given = givesName(n)
        if (given !== null) { scan(given[2], u, scope); return }
        if (op === '...' && iterates) u.dynamic = true
        if (op === '()') {
          const t = runsNothing(n, scope) ? [] : targetsOf(n[1], scope)
          // A class's function is no value a statement makes. A call under a member's
          // name, on a receiver the kinds name no class for, may run each class's
          // function of the name; so may one on a receiver no value has reached (a
          // conversion's `this`, which no call binds). A value nothing names, called,
          // may be a method taken as one (`wild`: the class functions some read binds);
          // a helper of the runtime is no value, and an iteration names its members
          // where it calls them.
          const m = Array.isArray(n[1]) && n[1][0] === '.' && typeof n[1][2] === 'string' ? n[1][2] : null
          if (m !== null && t !== 'builtin' && membersByName.has(m) && (t === null || unreached(n[1][1], scope))) runMembers(m, u)
          if (t === null) {
            u.dynamic = true
            if (m === null && !(typeof n[1] === 'string' && keyOf(n[1], scope) === null)) u.wild = true
            scan(n[1], u, scope)
          } else {
            if (t !== 'builtin') for (const id of t) u.runs.add(id)
            if (Array.isArray(n[1]) && n[1][0] !== '=>') scan(n[1][0] === '.' ? n[1][1] : n[1], u, scope)
          }
          // (Math's functions call nothing they are handed)
          const hands = (t === 'builtin' || t === null) && !(typeof n[1] === 'string' && n[1].startsWith('math.'))
          for (let i = 2; i < n.length; i++) for (const a of Array.isArray(n[i]) && n[i][0] === ',' ? n[i].slice(1) : [n[i]]) {
            if (hands) runArg(a, u, scope)
            scan(a, u, scope)
          }
          return
        }
        for (let i = 1; i < n.length; i++) scan(n[i], u, scope)
      }
      // What has run by each statement: its reads, through what it runs, and once
      // something unnamed is called, through everything made.
      const reads = new Set(), held = new Set(), made = new Set(), seen = new Set()
      let dynamic = hooks, wild = false
      const absorb = (u) => {
        for (const r of u.reads) reads.add(r)
        for (const c of u.held) held.add(c)
        if (u.dynamic) dynamic = true
        if (u.wild) wild = true
        for (const m of u.makes) made.add(m)
        for (const r of u.runs) if (!seen.has(r)) { seen.add(r); absorb(unitOf(r)) }
      }
      // A getter, a setter or a conversion method runs at a read or an operator: in a
      // program that defines one, it runs from the first statement on. An instance's
      // runs once there is an instance: from the statement that runs its class's
      // factory, a subclass's with what it inherits (`live`); a dispatcher over
      // classes runs what its receiver's class answers, no more.
      const hook = (m) => m.endsWith(ACCESSOR_GET) || m.endsWith(ACCESSOR_SET) || m === 'toString' || m === 'valueOf' || m === '@@toPrimitive'
      const ofInstances = new Set(), live = new Set()
      if (hooks && classes) for (const e of classes.values()) for (const [name, fn] of e.methods) if (hook(name)) ofInstances.add(fn)
      if (hooks) for (const f of funcs) {
        if (hook(f.name.slice(f.name.lastIndexOf(CLASS_T) + 1)) && !ofInstances.has(f.name) && !f.sig.dispatcher) { seen.add(f.name); absorb(unitOf(f.name)) }
      }
      const wake = () => {
        let woke = false
        if (ofInstances.size) for (const e of classes.values()) if (!live.has(e) && seen.has(e.factory)) {
          live.add(e)
          for (const [name, fn] of e.methods) if (hook(name) && !seen.has(fn)) { seen.add(fn); absorb(unitOf(fn)); woke = true }
        }
        return woke
      }
      const early = []
      for (let at = 0; at < stmts.length; at++) {
        const u = { reads: new Set(), held: new Set(), dynamic: false, wild: false, makes: new Set(), runs: new Set() }
        scan(stmts[at], u, scopes[at])
        u.held.clear()   // the statement's own mentions are the module's
        absorb(u)
        // (what one of these runs may make more, or call what nothing names: until none is new)
        for (let more = true; more;) {
          more = wake()
          if (wild) for (const fns of membersByName.values()) for (const fn of fns) if (!seen.has(fn) && reached.has(binderNames.get(fn))) { seen.add(fn); absorb(unitOf(fn)); more = true }
          if (dynamic) for (const m of made) if (!seen.has(m)) { seen.add(m); absorb(unitOf(m)); more = true }
        }
        for (const [g, first] of firstStore) if (first === at && reads.has(g) && assumedInit.has(g)) early.push(g)
        for (const [c, last] of growing) if (last === at && held.has(c)) short.add(c)
        for (const f of filling.values()) if (f.at === at && held.has(f.c)) met.push(f.node)
      }
      for (const f of filling.values()) if (f.at < 0) met.push(f.node)
      return early
    }
  }
  // The solve's own state back to its start, for a solve of the same program under other givens.
  const resetSolve = () => {
  if (losses) losses.length = 0
  if (opens) opens.length = 0
  hostUnseen = false
  kinds.length = 0; incoming.length = 0; internalIncoming.length = 0; fields.length = 0; slotLits.length = 0; objectKinds.clear(); decisions.clear(); opaqueSchemas.clear(); hostSchemas.clear(); retainedSchemas.clear(); hostArrays.clear(); absentStored.clear(); retainedArrays.clear(); hostClosures.clear(); results.clear(); escaped.clear(); loose = false; certainKeys.clear(); boolKeys.clear(); for (let i = 0; i < elems.length; i++) { elems[i] = K.NONE; ownElems[i] = K.NONE; cellUp[i] = i }
  tuples.clear(); lens.length = 0; stores.clear(); elemNums.length = 0; elemShapes.length = 0; elemNumRaises.clear(); paramNums.clear(); paramNumRaises.clear(); built.length = 0; grown.clear(); unknown.clear(); resizedElsewhere.clear(); shortened.clear(); wildCells.clear(); lostCells.length = 0; initStored.clear(); multiSite.clear(); lengthsRead.clear(); presentReads.clear(); builtReads.clear(); presentStores.clear(); readsRefused.clear(); builtRefused.clear(); storesRefused.clear(); siteResults.clear(); sitesAnswered.clear(); madeAt.clear(); madeAnswered.clear(); steadyStores.clear(); missingReads.clear(); throwing.clear(); spreadSources.clear(); argRanges.clear(); argEntries.clear(); argumentEntries.length = 0; handedIn.clear(); deferredIn.clear(); readsOf.length = walkOf.length = 0; moving.clear(); wentBack = false; shapeMoves.clear(); moduleConstRanges.clear(); numsStrict = false
  wildStore.all = false; pendingIndexed = false; wildStore.values = wildStore.indexed = wildStore.any = wildStore.beside = K.NONE; wildProps.clear(); sideProps.clear(); sideWild.clear(); closureProps.clear(); closureWild.clear(); sideByProp.clear();
  // (what a cell holds beside its elements, under a Number that may name none, a name, a key of no known
  // kind, and a Map's keys: joins of this solve's kinds, as the elements above are. Kept, what was stored
  // while a parameter was not yet seeded a Number stayed in the seeded solve: an element read past a proven
  // bound answered anything, and a store of one back made the elements so; `a.tag = n * n` read a BigInt too.)
  cellNumeric.clear(); cellWild.clear(); cellProps.clear(); mapKeys.clear(); heldKeys.clear(); foreignObjects = false; foreignProps.clear(); lostFieldsRead = 0; lostReads.clear(); deletable.clear(); deleteReach.unknown = false; keysSeen.clear(); deepRead.clear(); copiedSchemas.clear()
    readSpans.clear(); wanted.clear()
    metFills.clear()   // (who meets an array part filled is told by this solve's kinds: a count not yet seeded a Number may be no count)
  }
  // The lengths this solve found its arrays built to: a function's build, and the module's for
  // its functions (`steady`, above). By the cell of the one construction each is: a cell that
  // joined another is no one array's.
  const steadyOf = () => {
    const roots = new Map()
    for (const [c, b] of builds) {
      // (nor one whose build may run code of the program's, by the last round's kinds: lateRuns)
      if (!b || cell(c) !== c || resizedElsewhere.has(c) || multiSite.has(c) || lateRuns.has(b.key)) continue
      let len = built[c], most = 0
      for (const count of b.pushes.values()) { len += count; if (count > most) most = count }
      // (loops that fill from 0 lie over one another: the longest is the length)
      if (b.filled) len = built[c] + most
      if (!(stores.get(c) >= len)) roots.set(c, { len, init: false, fills: b.filled ? [...b.pushes.keys()] : null, key: b.key })
    }
    for (const [c, g] of grown) {
      if (cell(c) !== c || !(built[c] >= 0) || unknown.has(c) || multiSite.has(c) || short.has(c) || roots.has(c)) { roots.delete(c); continue }
      const len = built[c] + g.n
      if (!(stores.get(c) >= len)) roots.set(c, { len, init: true })
    }
    return roots
  }
  // The kinds under `numeric`, then again given the lengths the first solve found where an index
  // asked for one, and once more for each class a later solve no longer finds built to its length:
  // the table is taken once and only shrinks. False where the solve met more layouts than it had room for.
  let steadyTaken = false
  const solve = (numeric) => {
    for (;;) {
      seed(numeric)
      fixpoint()
      settleAssumed()
      if (crowded) return false
      const found = steadyOf()
      let next = null
      if (!steadyTaken) {
        let asked = false
        for (const c of wanted) if (found.has(cell(c))) { asked = true; break }
        if (asked) { next = found; steadyTaken = true }
      } else if (steady.size) {
        const kept = new Map()
        for (const [id, st] of steady) { const now = found.get(id); if (now !== undefined && now.len === st.len && now.init === st.init) kept.set(id, st) }
        if (kept.size !== steady.size) next = kept
      }
      if (next === null) { builtLens = found; return true }
      steady = next
      resetSolve()
    }
  }
  // The exported parameters an earlier summary held Numbers start as such, and the demand below says whether they
  // are still. One it does not find again is a list to drop (`strayed`), not an entry: a rewrite between the two may
  // have taken the last use that asked for it, or a field it reaches holds a string beside it, which a reader of the
  // whole record takes as it is, and which a solve from none, the entry of any kind there, sees nothing of.
  const given = numericEntries.map(([fn, param]) => keyIn(fn, param)).filter(key => seedable.has(key))
  entriesGiven = given.length > 0
  // (one out of room still ran to its fixpoint: a chain of calls names its layouts one behind the other)
  if (!solve(given)) return { crowded, met: [...unnamed.values()] }
  // The demand pass, then the kinds again with the demanded and compatible
  // exported parameters NUMBER. A numeric-demanded parameter is read only
  // where a string would be converted anyway, so the f64 boundary is the
  // program's own coercion; a compatible one is also a `+` operand, and the
  // wrapper rejects the string or object JS would have concatenated; a
  // parameter that also flows to the host stays ANY.
  // An expression body is the result itself. A callable that escaped is called,
  // and its result read, where no walk sees; an exported function's result
  // reaches the host as itself (`fib('1')` is '1'): both results are denied.
  const frame = (scope, body, defaults) => {
    provenNumeric = null
    current = scope
    if (escaped.has(scope) || (typeof scope === 'string' && exportedNames.has(scope)) || hostClosures.has(scope)) deny(resultKey(scope))
    if (defaults) for (const name of defaultNamesOf(defaults)) demand(defaults[name])
    if (isBlock(body)) demand(body); else useOf(body, FLOW, resultKey(scope))
  }
  // A shape some operation reads whole has readers no walk names: its keys
  // listed and its values with them, its fields copied or serialized, the host
  // handed it, its identity lost at a join. A field of it that holds something
  // beside a Number is read as it is (`JSON.stringify({ ok })` writes `true`).
  for (const whole of [keysSeen, copiedSchemas, deepRead, hostSchemas, opaqueSchemas]) for (const sid of whole) readWhole(sid)
  // The frames in their order: the functions (a parameter default runs in the frame: its uses of
  // the parameters count), the closures, the module's statements.
  const closuresAt = funcs.length, topsAt = closuresAt + closureBodies.length, framesEnd = topsAt + tops.length
  const walkFrame = (at) => {
    frameAt = at
    if (at < closuresAt) { const f = funcs[at]; frame(f.name, f.body, f.defaults) }
    else if (at < topsAt) frame(at - closuresAt, closureBodies[at - closuresAt], closureDefaults[at - closuresAt])
    else { current = null; run(tops[at - topsAt]) }
  }
  for (let at = 0; at < framesEnd; at++) due.push(true)
  rounds(() => {
    let walked = false
    for (let at = 0; at < framesEnd; at++) if (due[at]) { due[at] = false; walked = true; walkFrame(at) }
    return walked
  })
  if (DBG_INVARIANTS) {
    demandChanged = false
    for (let at = 0; at < framesEnd; at++) walkFrame(at)
    if (demandChanged) throw new Error('summary: a function not walked again had more to ask')
  }
  current = null
  const seeded = [...seedable.keys()].filter(p => (entryNumeric.has(p) || isCompatible(p)) && (given.includes(p) || tagOf(kinds[p] ?? K.NONE) === K.ANY))
  if (given.some(p => !seeded.includes(p))) return { strayed: true }
  if (seeded.length !== given.length) {
    resetSolve()
    if (!solve(seeded)) return { crowded, met: [...unnamed.values()] }
  }

  // Resolve union-find roots once before publishing. Readers never compress
  // paths or borrow the solver's mutable current scope.
  for (let id = 0; id < cellUp.length; id++) cellUp[id] = cell(id)
  queryFacts.builtLens = builtLens
  queryFacts.cellTags = cellTags
  queryFacts.hostUnseen = hostUnseen
  queryFacts.loose = loose
  // (the stores that fill an array a function builds, by their target: the plan leaves their loop whole, plan/loops.js)
  queryFacts.fillStores = new Set()
  // (and the room each such build's binding takes at its literal, by the binding: reps.js builderCapacity)
  queryFacts.buildCaps = new Map()
  for (const st of builtLens.values()) if (st.key != null) queryFacts.buildCaps.set(st.key, st.len)
  for (const st of builtLens.values()) if (st.fills) for (const node of st.fills) queryFacts.fillStores.add(node)
  for (const g of grown.values()) for (const node of g.sites) queryFacts.fillStores.add(node)
  // Publish settled hull records, not a closure over the solver and mutable
  // function inputs. No later round writes these buffers; queries borrow them.
  for (const f of funcs) if (openCaller(f.name, f)) argRanges.delete(f.name)
  if (throwing.size) { const throws = new Set(); for (const [st, at] of throwing) if (at === 2 * numRound + 1) throws.add(st); queryFacts.throws = throws }
  // The result contracts (contract.js), from the settled results. A return
  // whose own kind names BigInt among a bounded set, through its joins and its
  // calls to such callables, is a BigInt member the join to ANY erased
  // (`if (c) return 5n; return x`, x of every kind): those keys are `certain`.
  const certain = new Set()
  const returns = new Map()
  for (const f of funcs) returns.set(f.name, returnExprs(f.body))
  for (let id = 0; id < closureBodies.length; id++) returns.set(id, returnExprs(closureBodies[id]))
  const calleeKeys = c => typeof c === 'string' ? [c] : membersOf(c)
  const certainBigint = (scope, node) => {
    const q = queries.at(scope), k = q.kindOfExpr(node)
    if (!hasTag(k, K.BIGINT)) return false
    if (!unbounded(k)) return true
    if (typeof node === 'string') { const key = q.keyOfName(node); return key !== null && certainKeys.has(key) }
    if (!Array.isArray(node)) return false
    const op = node[0]
    if (op === '?:') return certainBigint(scope, node[2]) || certainBigint(scope, node[3])
    if (op === '&&' || op === '||' || op === '??') return certainBigint(scope, node[1]) || certainBigint(scope, node[2])
    if (op === ',' || op === '(') return certainBigint(scope, node[node.length - 1])
    if (op === '=' && typeof node[1] === 'string') return certainBigint(scope, node[2])
    if (op === '()') { const c = q.calleeOf(node); return c !== null && calleeKeys(c).some(key => certain.has(key)) }
    return false
  }
  rounds(() => {
    let marked = false
    for (const [key, tails] of returns)
      if (!certain.has(key) && tails.some(e => e != null && certainBigint(key, e))) { certain.add(key); marked = true }
    return marked
  })
  const dispatcher = new Set(funcs.filter(f => f.sig?.dispatcher === true).map(f => f.name))
  // A dispatcher answers for whatever receiver an access hands it, and its last arm takes the access
  // of one of no class with the member as it is (class-dispatch.js): no call the solve walked shows
  // that receiver or the arguments beside it, so they may be anything, and so may what it returns,
  // whatever kind the classes' members answer.
  for (const name of dispatcher) {
    results.set(name, ANY)
    for (const key of declared.get(name)?.values() ?? []) kinds[key] = ANY
  }
  // Published readers keep values, never the solver's closures or mutable
  // initializer/function ASTs. Occurrence proofs remain in presentReads;
  // these binding facts also answer fresh constant-index nodes after rewrites.
  const typedLengths = new Map(), scalarValues = new Map(), scalarFields = new Map()
  for (const [scope, names] of declared) for (const [name, key] of names) {
    if (tagOf(kinds[key]) !== K.TYPED) continue
    const len = typedLenOf(scope, name)
    if (len !== null) typedLengths.set(key, len)
  }
  if (typedLengths.size) for (const [name, keys] of nameKeys) {
    if (typeof keys !== 'number') {
      for (const key of keys) {
        const def = definitions[key]
        if (!def) continue
        const value = staticValue(def[0], def[1])
        if (typeof value === 'number') scalarValues.set(key, value)
      }
    } else if (tagOf(kinds[keys]) === K.OBJECT) {
      const init = definitions[keys]?.[1]
      if (typeof init !== 'string' && !(Array.isArray(init) && init[0] === '{}')) continue
      const lit = heldLiteral(name)
      if (!lit) continue
      const fields = new Map()
      let numeric = false, duplicate = false
      for (let i = 1; i < lit.length; i++) {
        const p = lit[i], prop = typeof p === 'string' ? p : p[1]
        if (fields.has(prop)) { duplicate = true; break }
        const value = staticValue(MODULE, typeof p === 'string' ? p : p[2])
        if (typeof value === 'number') numeric = true
        fields.set(prop, typeof value === 'number' ? value : null)
      }
      if (numeric && !duplicate) scalarFields.set(keys, fields)
    }
  }
  queryFacts.typedReadPresent = null
  queryFacts.typedLengths = typedLengths
  queryFacts.scalarValues = scalarValues
  queryFacts.scalarFields = scalarFields
  if (reportLose) for (const loss of losses) reportLose(...loss)
  if (reportOpen) for (const open of opens) reportOpen(...open)
  // Of the declarations proved assigned by the calls that run first, those a member call may find otherwise: by the
  // kinds settled, its callee may be a function the proof did not enter with the declaration unassigned. A receiver
  // that holds none of the program's functions (no object, dictionary or function) runs a builtin's method; a callee
  // of no known kind may be any function that escaped, or one kept under a key only the run knows.
  const byCallsRefuted = () => {
    const owner = bitOf(K.OBJECT) | bitOf(K.HASH) | bitOf(K.CLOSURE) | bitOf(K.DATE) | bitOf(K.REGEX)   // ANY sets every tag
    const out = new Set(), entered = new Map()
    for (const [fn, names] of byCallsEntered) entered.set(typeof fn === 'string' ? fn : closures.get(fn), names)
    const runs = (id, names) => { const had = entered.get(id); for (const x of names) if (byCallsProven.has(x) && !had?.has(x)) out.add(x) }
    for (let i = 0; i < byCallsMembers.length; i += 3) {
      const callee = byCallsMembers[i], at = byCallsMembers[i + 1], names = byCallsMembers[i + 2]
      const scope = at === null ? MODULE : typeof at === 'string' ? at : closures.get(at), view = scope === undefined ? null : queries.at(scope)
      const recv = view === null ? ANY : view.kindOfExpr(callee[1])
      if ((recv & owner) === 0 && tagsOf(recv) !== 0) continue
      const fn = view === null || tagsOf(recv) === 0 ? ANY : view.kindOfExpr(callee)
      if (tagOf(core(fn)) === K.CLOSURE && paramOf(fn) !== UNKNOWN) for (const id of membersOf(paramOf(fn))) runs(id, names)
      else if (hasTag(fn, K.CLOSURE) || tagsOf(fn) === 0) { for (const id of escaped) runs(id, names); for (const id of underKeys) runs(id, names) }
    }
    return [...out]
  }
  // (nor can the host call any of the program's functions but its exports)
  if (byCallsProven.size) {
    const refuted = hostClosures.size ? [...byCallsProven] : byCallsRefuted()
    if (refuted.length) return { refuted }
  }
  // Data alone, nothing of the solver: `publish` builds the readers over it.
  return {
    facts: queryFacts, crowded, met: discover ? [...unnamed.values()] : [], unnamedLayouts: discover ? [] : [...unnamed.values()], numericEntries: seeded.map(key => seedable.get(key)),
    contract: { funcs: funcs.map(f => [f.name, f.sig]), closureCount: closureBodies.length, certain, returns, exportedNames, dispatcher },
  }
}
