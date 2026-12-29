import { ctx, warn, err, brought, locate, NOWHERE } from '../../ctx.js'
import { walkAst, refsName, REFS_IN_EXPR, callArgs } from '../../ast.js'
import { intLiteralValue } from '../../static.js'
import { VAL } from '../../reps.js'
import { adviseJsstringCarrier } from '../narrow.js'
import { DYNAMIC_HELPER } from '../../runtime-names.js'
import { ROUNDS } from '../../optimize/recursion-loops.js'

/** Compile-time advisories: heap growth, generic dispatch; the SIMD hints after the lift. */
const HEAP_LOOP_OPS = new Set(['for', 'while'])
// What the host holds of a result: a typed array is a view of the module's
// memory, a closure and a regex are handles on it. A string, an array, an
// object and a collection it takes a copy of, and the call's memory goes
// (interop.js `settled`).
const HELD_VALS = new Set([VAL.CLOSURE, VAL.TYPED, VAL.REGEX])

function returnsHeap(func) {
  return HELD_VALS.has(func.sig.ptrKind ?? func.valResult)
}

function isHeapAlloc(node) {
  if (!Array.isArray(node)) return false
  const op = node[0]
  if (op === '{}') {
    // `['{}', [';', …]]` is a block body, not an object literal.
    if (node.length === 2 && Array.isArray(node[1]) && node[1][0] === ';') return false
    return node.length > 1
  }
  if (op === '[]') return node.length === 2
  if (op === '()' && Array.isArray(node[1]) && node[1][0] === '.') {
    const method = node[1][2]
    if (method === 'push' || method === 'concat') return true
  }
  return false
}

// An fs.readSync/writeSync options literal is read at compile time (module/fs.js):
// no object is made, its values run as written.
const STATIC_OPTIONS = new Set(['fs.readSync', 'fs.writeSync'])
const optionValues = (o) => (o.length === 2 && Array.isArray(o[1]) && o[1][0] === ',' ? o[1].slice(1) : o.slice(1)).map(e => Array.isArray(e) && e[0] === ':' ? e[2] : e)
const containsHeapAlloc = (node) => {
  let hit = false
  walkAst(node, { enter: (n) => {
    if (hit) return false
    if (n[0] === '()' && STATIC_OPTIONS.has(n[1])) {
      hit = callArgs(n).some((a, i) => i === 2 && Array.isArray(a) && a[0] === '{}' ? optionValues(a).some(containsHeapAlloc) : containsHeapAlloc(a))
      return false
    }
    if (isHeapAlloc(n)) { hit = true; return false }
  } })
  return hit
}

function heapLoopBody(node) {
  if (!Array.isArray(node) || !HEAP_LOOP_OPS.has(node[0])) return null
  return node[node.length - 1]
}

function heapLoopAllocSites(body) {
  const sites = []
  walkAst(body, { enter: node => {
    if (HEAP_LOOP_OPS.has(node[0])) {
      const lb = heapLoopBody(node)
      if (lb && containsHeapAlloc(lb))
        sites.push({ loc: node.loc ?? lb.loc })
    }
  } })
  return sites
}


function exportedFuncNames() {
  const names = new Set()
  for (const [key, val] of Object.entries(ctx.funcs.exports)) {
    const name = val === true ? key : (typeof val === 'string' ? val : null)
    if (name) names.add(name)
  }
  return names
}

/** Bump-allocator growth advisories — no-op without an `opts.warnings` sink.
 *  An export that keeps memory on every call is reported after the rewind has
 *  decided (heap-per-call, compile/index.js), not guessed here. */
function adviseHeapGrowth() {
  if (!ctx.warnings) return
  if (ctx.transform.alloc === false) return

  const exported = exportedFuncNames()

  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue

    const fn = func.name
    const isExport = exported.has(fn)

    if (isExport && returnsHeap(func)) {
      warn('heap-return',
        `export '${fn}' returns a value the host holds in the module's memory — repeated calls grow linear memory; call memory.reset() between batches from the host`,
        { fn }, func.body.loc)
      continue
    }

    const loopSites = heapLoopAllocSites(func.body)
    for (const site of loopSites) {
      warn('heap-loop',
        `${isExport ? `export '${fn}'` : `'${fn}'`} allocates heap values inside a loop — peak memory grows with trip count; call memory.reset() between batches from the host`,
        { fn }, site.loc)
    }
  }
}

// (a Number's step by one is `++i` or `--i`, src/normalize.js)
const forInductionVar = (step) => Array.isArray(step) && (step[0] === '++' || step[0] === '--') && typeof step[1] === 'string' ? step[1] : null

function indexStrideOnVar(indexExpr, iv) {
  if (!Array.isArray(indexExpr)) return 1
  const op = indexExpr[0]
  if (indexExpr === iv) return 1
  if (op === '[]' && indexExpr[2] === iv) return 1
  if (op === '*' && ((indexExpr[1] === iv && intLiteralValue(indexExpr[2]) > 1)
    || (indexExpr[2] === iv && intLiteralValue(indexExpr[1]) > 1)))
    return intLiteralValue(indexExpr[1] === iv ? indexExpr[2] : indexExpr[1])
  if (op === '+') {
    for (let i = 1; i < indexExpr.length; i++) {
      const s = indexStrideOnVar(indexExpr[i], iv)
      if (s > 1) return s
    }
  }
  return 1
}

const SIMD_REDUCE_OPS = new Set(['+=', '|=', '&=', '^=', '-=', '*=', '/=', '%='])

function simdLoopIssues(body, iv) {
  let indexed = false, carried = false, maxStride = 1
  walkAst(body, { enter: node => {
    const op = node[0]
    if (op === '=>') return false
    if (op === '[]' && node.length === 3) {
      const idx = node[2]
      if (idx === iv || (Array.isArray(idx) && refsName(idx, iv, REFS_IN_EXPR))) indexed = true
      const stride = indexStrideOnVar(idx, iv)
      if (stride > maxStride) maxStride = stride
    }
    if (SIMD_REDUCE_OPS.has(op) && typeof node[1] === 'string' && node[1] !== iv) carried = true
    if (op === '=' && typeof node[1] === 'string' && node[1] !== iv) {
      const rhs = node[2]
      if (rhs === node[1] || (Array.isArray(rhs) && refsName(rhs, node[1], REFS_IN_EXPR))) carried = true
    }
  } })
  return { indexed, carried, maxStride }
}

// Why the lift refused a loop (optimize/vectorize/index.js verdictOf), in what a program can change.
const simdCause = (v) =>
  v.cause === 'order' ? "its lanes would combine its floating-point sum in another order than the loop; relaxed floats (optimize: 'speed') allow that"
  : v.cause === 'local' ? 'a local it writes is carried to the next pass or read after the loop, and no lowering keeps it'
  : v.cause === 'count' ? 'its exit compares the counter unsigned, with no bound a strip of lanes can test'
  : v.cause === 'alias' ? 'it stores where it may also read or store at another index, and no test tells the two apart'
  : v.cause === 'trips' ? 'it runs fewer passes than one strip of lanes'
  : v.cause === 'cost' ? 'its lanes would cost more than the loop as written'
  : v.cause === 'stride' ? 'its records are wider than the eight values a lane gather reads'
  : v.cause === 'shape' ? `no lowering has a lane form for it (${v.detail})`
  : v.cause === 'mixed' ? 'it stores, and carries a scalar from one pass to the next that its stores do not read, which no lowering lifts in one loop'
  : v.cause === 'carried' ? 'it carries a scalar from one pass to the next, and no lowering of a reduction lifts its update'
  : 'no lowering takes its shape'

/** SIMD advisories, after the lift: a loop that carries a scalar or indexes with a stride, where
 *  no copy of it lifted, with the cause the lift gave (`verdicts`, by the position of the loop's
 *  body: the lowering link's `loc`). A loop the lift never asked (unrolled, removed, a guard's
 *  cold twin alone) has no verdict and no advisory. A loop is advised once, in the first
 *  function that holds it (its kind clones hold it too). The advice to split stays where the
 *  cause is what splitting removes. */
export function adviseSimdLoops(verdicts) {
  const told = new Set()
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const fn = func.name

    walkAst(func.body, { enter: node => {
      if (node[0] !== 'for' || node.length < 5) return
      const [, , , step, body] = node
      const iv = forInductionVar(step), v = iv && Array.isArray(body) ? verdicts.get(body.loc) : null
      if (!v || v.lifted || told.has(body.loc)) return
      told.add(body.loc)
      const { indexed, carried, maxStride } = simdLoopIssues(body, iv)
      if (indexed && carried)
        warn('simd-loop-carried',
          `'${fn}' loop carries a scalar updated each iteration and is not vectorized: ${simdCause(v)}${v.cause === 'mixed' ? '; split the recurrence into a loop of its own' : ''}`,
          { fn }, node.loc)
      if (indexed && maxStride > 1)
        warn('simd-aos-stride',
          `'${fn}' loop indexes with stride ${maxStride} on its counter and is not vectorized: ${simdCause(v)}${v.cause === 'stride' ? '; one typed array per field reads each field in lanes' : ''}`,
          { fn }, node.loc)
    } })
  }
}

// What a loop asks by one, in the program's terms: the helper's name past `$__` starts with the first.
const ASKED = [
  ['dyn_set', 'a property stored by a key or on a shape that did not resolve'],
  ['dyn_', 'a property read by a key or off a shape that did not resolve'],
  ['ext_', 'an operation on what may be the host\'s object'],
  ['typed_', 'an element of a value of no known kind or width'],
  ['key_read', 'an element of a value of no known kind or width'],
  ['to_num', 'a value of no known kind read as a number'],
  ['to_str', 'a value of no known kind read as a string'],
  ['cmp', 'a comparison of two values of no known kind'],
  ['eq', 'a comparison of two values of no known kind'],
  ['is_truthy', 'a truth test of a value of no known kind'],
  ['is_str_key', 'a key of no known kind'],
  ['key_eq', 'a key of no known kind'],
  ['arr_prop', 'a named property of an array'],
]

/** A function's calls of the dynamic helpers inside its loops: `visit(call, helper, arm, loop)`, the
 *  helper's name past `$__`, `loop` the innermost. `arm`: whether the call is the other side of a path
 *  written inline ahead of it, an arm of a test the compiler wrote for the very expression the call is
 *  of (a pass's own test stands nowhere). A condition of the program's own stands elsewhere: a call
 *  under one runs each round it holds. The rounds of a function's last call of itself
 *  (optimize/recursion-loops.js) are a recursion of the program, no loop of it. */
const eachDynamicLoopCall = (fn, visit) => {
  // `tests`: the places of the tests an arm of which the node stands in, up to its loop
  const walk = (n, loop, tests) => {
    if (!Array.isArray(n)) return
    if (loop && (n[0] === 'call' || n[0] === 'return_call') && typeof n[1] === 'string' && DYNAMIC_HELPER.test(n[1])) visit(n, n[1].slice(3), beside(tests, n.sourceLoc ?? null), loop)
    const inner = n[0] === 'loop' && !(typeof n[1] === 'string' && ROUNDS.test(n[1])) ? n : loop, under = n[0] === 'if' ? { at: n.sourceLoc ?? null, up: tests } : tests
    for (let i = 1; i < n.length; i++) walk(n[i], inner, inner !== loop ? null : n[i]?.[0] === 'then' || n[i]?.[0] === 'else' ? under : tests)
  }
  walk(fn, null, null)
}
const beside = (tests, at) => { for (let t = tests; t; t = t.up) if (at === null || t.at === null || t.at === at) return true; return false }

/** The silent cliff's advisory (`deopt-loop`), over the module as it ships: what a loop asks the runtime.
 *  A call of a dynamic helper made each round is told where it is written, unless the emitter's own
 *  advisory stands there; one a pass wrote anew, its position gone, is told of its function. Those on
 *  the other side of an inline path are told once a loop, with their lines. The compiler's own modules
 *  and the loop an async function's steps run in are no code of the program's. `ctx.inspect.asked` lists every call, `told` one an advisory stands at
 *  (test/silent-cliffs.js). */
export function adviseDynamicLoops(module) {
  if (!ctx.warnings) return
  const { deopts } = ctx.warnings, calls = []
  for (const fn of module) {
    if (!Array.isArray(fn) || fn[0] !== 'func' || typeof fn[1] !== 'string' || fn[1].startsWith('$__')) continue
    // (an export's wrapper is its function's)
    const name = fn[1].replace(/\$exp$/, '').slice(1)
    const own = brought(name)
    eachDynamicLoopCall(fn, (call, helper, arm, loop) => calls.push({ fn: name, helper, arm, at: call.sourceLoc ?? null, own: own || loop.sourceLoc === NOWHERE, loop: loop.sourceLoc ?? null }))
  }
  // (a loop a pass wrote anew stands where another copy of a call in it says)
  const loopOf = new Map(calls.filter(c => c.loop !== null).map(c => [c.at, c.loop]))
  for (const c of calls) c.loop ??= loopOf.get(c.at) ?? null
  const KIND = 'where the loop is hot, give the value one provable kind (a literal or a constructor it is always made by, a `typeof` or an `instanceof` test ahead of the loop).'
  tell(calls.filter(c => !c.arm && !c.own && !deopts.has(c.at)), 'at', (at, asks) =>
    `${at === null ? 'a loop of this function' : 'the loop around it'} asks the runtime each round what a value is: ` +
    `${asks.map(([what, cs]) => cs.length > 1 ? `${what} (${cs.length} places)` : what).join('; ')}. Each such call costs about ten loads: ${KIND}`)
  tell(calls.filter(c => c.arm && !c.own && !deopts.has(c.at)), 'loop', (at, asks) =>
    `${at === null ? 'a loop of this function' : 'this loop'} tests each round what a value is, and asks the runtime where it is not the kind tested for: ` +
    `${asks.map(([what, cs]) => what + linesOf(cs, at)).join('; ')}. A test costs a load or two, the runtime's answer about ten: ${KIND}`)
  if (ctx.inspect) ctx.inspect.asked = calls.map(call => ({ ...call, told: deopts.has(call.at) }))
}
/** One `deopt-loop` for the calls of a function that share a place (`by`: `at` or `loop`): `say(place, [[what is asked, calls]])`. */
const tell = (calls, by, say) => {
  const places = new Map()
  for (const c of calls) {
    const key = `${c.fn} ${c[by]}`, asks = places.get(key) ?? places.set(key, new Map()).get(key)
    const what = ASKED.find(row => c.helper.startsWith(row[0]))?.[1] ?? `\`__${c.helper}\``
    if (!asks.has(what)) asks.set(what, [])
    asks.get(what).push(c)
  }
  for (const asks of places.values()) {
    const { fn, [by]: at } = [...asks.values()][0][0]
    warn('deopt-loop', say(at, [...asks]), { fn }, at)
  }
}
/** The lines of `calls`, those of another source than the loop's with its name. */
const linesOf = (calls, loop) => {
  const home = locate(loop)?.file
  const lines = new Set(calls.map(c => locate(c.at)).filter(at => at).sort((a, b) => a.line - b.line).map(at => at.file && at.file !== home ? `${at.file}:${at.line}` : at.line))
  return lines.size ? ` (line${lines.size > 1 ? 's' : ''} ${[...lines].join(', ')})` : ''
}

/** Compile-time advisories at end of plan — extensible home for soft warnings. */
// Generic-dispatch deopt advisory. A module global indexed inside a loop whose type
// never resolved to a container (its VAL stays null — "any") lowers EVERY `g[i]` to
// the runtime tag-dispatch path (__typed_idx / string fork): ~13× slower than a proven
// typed load, and almost always a MISSED type rather than intentional polymorphism — a
// loop-hot indexed container has one kind in practice (jz's value model already handles
// genuinely-polymorphic parser data efficiently; that's a different regime). Like TS
// flagging `any`, surface the bailout so it's fixed at the source — a `new T()`-typed
// global, or an `instanceof`/`+` guard — instead of silently paying the cliff. Scoped to
// module globals: their type is final here (params/locals resolve only at emit). Strict
// mode, which already rejects dynamic features, escalates this to a hard error.
function adviseGenericDispatch() {
  if (!ctx.warnings && !ctx.transform.strict) return
  const globals = ctx.scope.userGlobals
  if (!globals?.size) return
  const isGeneric = (name) => globals.has(name) && !ctx.scope.globalValTypes?.get(name)
  // A global narrowed by `g instanceof Ctor` / `typeof g` in this function reads
  // through the refined fast path — the user already applied the recommended fix,
  // so flagging it would be noise. (Refinements are emit-time; this AST probe is
  // the sound, conservative suppressor — a guard anywhere in the fn silences it.)
  const guarded = (body) => {
    const set = new Set()
    walkAst(body, { enter: n => {
      // Raw forms (strict mode skips jzify, so `instanceof`/`typeof` survive)…
      if ((n[0] === 'instanceof' || n[0] === 'typeof') && typeof n[1] === 'string') set.add(n[1])
      // …and the lowered predicate jzify emits — `g instanceof Float64Array` becomes
      // `__is_typed(g)`, `typeof g === 'string'` becomes `__is_str(g)`, etc.
      else if (n[0] === '()' && typeof n[1] === 'string' && n[1].startsWith('__is') && typeof n[2] === 'string') set.add(n[2])
    } })
    return set
  }
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const fn = func.name
    const narrowed = guarded(func.body)
    const walk = (node, inLoop) => {
      if (!Array.isArray(node)) return
      const op = node[0]
      if (op === '[]' && inLoop && typeof node[1] === 'string' && isGeneric(node[1]) && !narrowed.has(node[1])) {
        const g = node[1]
        const msg = `'${g}' is indexed (\`${g}[…]\`) in a loop but its type never resolved — every access falls back to runtime dynamic dispatch (~10× slower than a typed load). Give it one provable kind: assign \`${g} = new Float64Array(…)\`, or narrow with \`instanceof\`/\`+\`.`
        if (ctx.transform.strict) err(`strict mode: ${msg} Pass { strict: false } to allow dynamic dispatch.`)
        warn('deopt-generic', msg, { fn }, node.loc)
      }
      const nowLoop = inLoop || HEAP_LOOP_OPS.has(op)
      for (let i = 1; i < node.length; i++) walk(node[i], nowLoop)
    }
    walk(func.body, false)
  }
}

export function adviseProgram(programFacts) {
  adviseHeapGrowth()
  if (programFacts) adviseJsstringCarrier(programFacts.paramReps, programFacts.programIndex.addressTaken)
  adviseGenericDispatch()
}

