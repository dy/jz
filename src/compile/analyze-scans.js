/**
 * Body scan passes — free vars, mutations, binding-use taxonomy, SRoA/slice eligibility.
 * @module analyze-scans
 */

import { ASSIGN_OPS, COMPARE_OPS, MUTATE_OPS, commaList, effectiveWriteValue, ACCESSOR_GET, ACCESSOR_SET, collectAssignedNames, collectParamName, collectParamNames, extractParams, classifyParam, PARAM_DEFAULT, isBlockBody, REFS_IN_EXPR, refsName, some, T, isLiteralStr, walkAst, isReassigned, takeScratchMap, releaseScratchMap, I32_MIN, I32_MAX } from '../ast.js'
import { ctx, getFactStore } from '../ctx.js'
import {
  staticObjectProps, staticArrayElems, staticIndexKey, staticValue, intExprRange, NO_VALUE,
  constIntExpr, counterInit, guardCounterName, elementCounter, forCounterBounds, typedCtorRawOf,
  unitStep, unitIncVar, counterMove, storeCounterTop, arrayKindOf, ARRAY_LENGTH_TOP,
} from '../static.js'
import { exprType } from '../type.js'
import { K, NUMBER, tagOf, hasTag, typedElemKind } from '../summary/kind.js'
import { collectStepRange } from '../type/interval-proof.js'
import { repOf, updateRep } from '../reps.js'
import { typedElemAux } from '../../layout.js'

export function findFreeVars(node, bound, free, scope) {
  if (node == null) return
  if (typeof node === 'string') {
    if (bound.has(node) || free.includes(node)) return
    // repOf(node)?.intConst: a name the CURRENT function itself received as a
    // constant-folded capture (module/function.js's ctx.closure.make) has
    // no entry in ctx.func.locals — folding it away IS the point, there's no
    // slot to declare. Without this arm, a closure nested inside THIS one
    // that references the same name reads as "not in scope" here and gets
    // silently dropped from `free` entirely (not merely unclassified) —
    // ctx.closure.make then believes the nested closure captures nothing,
    // while that closure's own body still contains the bare reference with
    // no local, no param, no capture and no inherited fold to resolve it: a
    // reference emitted with no declaration behind it (2026-08-19 banked
    // defect, .work/archive/todo.md — self-compile closure-capture depth≥2 repro).
    // A name that's a real int constant one level up is exactly as
    // "in scope" here as one that's a real local — same value, just a
    // different (slot-free) storage decision upstream.
    const inScope = scope
      ? scope.has(node)
      : (ctx.func.locals?.has(node) || ctx.func.current?.params.some(p => p.name === node) || repOf(node)?.intConst != null)
    if (inScope) free.push(node)
    return
  }
  if (!Array.isArray(node)) return
  const op = node[0]
  // A name is a reference only where it reads a binding. A literal (`[null, v]`,
  // `['str', v]`, a regex), a label (`k: for …`, `break k`) and a property name
  // (`o.k`, `o?.k`, `{ k: v }`, a pattern's `{ k: x }`, `get k()`) read none:
  // only a receiver, a value or a computed key (`[k]: v`) does.
  if (op == null || op === 'str' || op === '//' || op === 'break' || op === 'continue') return
  if (op === '.' || op === '?.') { findFreeVars(node[1], bound, free, scope); return }
  if (op === ':' && typeof node[1] === 'string') { findFreeVars(node[2], bound, free, scope); return }
  // A function frame: an arrow `[=>, params, body]`; the parser's function and
  // accessor `[op, name or key, params, body]` (IIFE lifting runs before jzify).
  const arrow = op === '=>', fn = op === 'function' || op === 'function*', accessor = op === 'get' || op === 'set'
  if (arrow || fn || accessor) {
    if (accessor && Array.isArray(node[1])) findFreeVars(node[1], bound, free, scope)
    const params = extractParams(node[arrow ? 1 : 2])
    const innerBound = collectParamNames(params, new Set(bound))
    if (fn && typeof node[1] === 'string') innerBound.add(node[1])
    // Defaults execute in the parameter scope, before body declarations bind.
    for (const param of params) findFreeVars(classifyParam(param)[PARAM_DEFAULT], innerBound, free, scope)
    findFreeVars(node[arrow ? 2 : 3], innerBound, free, scope)
    return
  }
  if (op === 'catch') {
    // IIFE lifting sees parser catch clauses; closure planning sees lowered
    // catches with the protected body prepended.
    const lowered = node.length === 4
    if (lowered) findFreeVars(node[1], bound, free, scope)
    const handlerBound = new Set(bound)
    collectParamName(node[lowered ? 2 : 1], handlerBound)
    if (!lowered) {
      // Pattern defaults and computed keys execute in the handler's scope;
      // property names and binding targets are not free references.
      const pattern = p => {
        if (!Array.isArray(p)) return
        if (p[0] === '=') { findFreeVars(p[2], handlerBound, free, scope); pattern(p[1]); return }
        if (p[0] === ':') {
          if (Array.isArray(p[1])) findFreeVars(p[1], handlerBound, free, scope)
          pattern(p[2]); return
        }
        for (let i = 1; i < p.length; i++) pattern(p[i])
      }
      pattern(node[1])
    }
    findFreeVars(node[lowered ? 3 : 2], handlerBound, free, scope)
    return
  }
  if (op === 'let' || op === 'const') {
    collectParamNames(node, bound, 1)
    if (scope) collectParamNames(node, scope, 1)
  }
  if (op === 'for' && Array.isArray(node[1]) && (node[1][0] === 'let' || node[1][0] === 'const')) {
    collectParamNames(node[1], bound, 1)
    if (scope) collectParamNames(node[1], scope, 1)
  }
  for (let i = 1; i < node.length; i++) findFreeVars(node[i], bound, free, scope)
}

/** Check which queried names are assigned in an AST subtree. The complete
 * mutation set is body-identity-cached because narrowing and closure planning
 * ask the same question with different candidate sets. */
export function findMutations(node, names, mutated) {
  if (!Array.isArray(node)) return
  for (const name of assignedNames(node)) if (names.has(name)) mutated.add(name)
}
// (a rewrite in place drops the memo with the census: body-facts.js invalidateRewrittenBody)
const assignedNames = (node) => {
  const cache = getFactStore().mutationNames
  let all = cache.get(node)
  if (!all) cache.set(node, all = collectAssignedNames(node, new Set()))
  return all
}

const NO_NAMES = []

/**
 * Pre-scan function body for captured variables that are mutated.
 * Marks mutably-captured vars in ctx.func.boxed for cell-based capture.
 * `params` and `captures` name a closure body's own parameters and the names
 * it captured from its parent: values in hand at entry, so a nested closure
 * capturing one copies the value (a cell only when the body mutates it), as
 * it does a function's parameter.
 */
export function boxedCaptures(body, params = NO_NAMES, captures = NO_NAMES) {
  const outerScope = new Set()
  walkAst(body, { enter: node => {
    const op = node[0]
    if (op === '=>') return false
    if (op === 'let' || op === 'const') collectParamNames(node, outerScope, 1)
  } })
  if (ctx.func.current?.params) for (const p of ctx.func.current.params) outerScope.add(p.name)
  if (ctx.func.locals) for (const k of ctx.func.locals.keys()) outerScope.add(k)

  // The names declared so far on the path from the body's entry: one set,
  // block-scoped by an undo log (a block's declarations are forgotten at its
  // exit), instead of a copy of the set per block.
  const seen = new Set()
  if (ctx.func.current?.params) for (const p of ctx.func.current.params) seen.add(p.name)
  for (const name of params) seen.add(name)
  for (const name of captures) seen.add(name)
  const undo = []
  const declare = { add: (name) => { if (!seen.has(name)) { seen.add(name); undo.push(name) } } }

  // `own`: the arrow is its binding's whole initializer. It names that binding
  // only once it runs, and a closure runs holding itself (`__env`): no cell.
  const markArrowCaptures = (node, assignTarget, own) => {
    const captures = []
    findFreeVars(node, new Set(), captures, outerScope)
    if (captures.length === 0) return
    const captureSet = new Set(captures)
    const boxed = new Set()
    findMutations(body, captureSet, boxed)
    for (const v of captures) if (!seen.has(v) && !(own && v === assignTarget)) boxed.add(v)
    if (assignTarget && !own && captureSet.has(assignTarget)) boxed.add(assignTarget)
    for (const v of boxed) if (!ctx.func.boxed.has(v)) ctx.func.boxed.set(v, `${T}cell_${v}`)
  }

  // `seen` starts at what is in hand at entry (passed in: an IIFE's default
  // parameter cannot read the enclosing function's locals under the
  // self-compile).
  ;(function walk(node, assignTarget, own = false) {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (op === '=>') {
      markArrowCaptures(node, assignTarget, own)
      return
    }

    if (op === ';' || op === '{}') {
      const mark = undo.length
      for (let i = 1; i < node.length; i++) walk(node[i], null)
      while (undo.length > mark) seen.delete(undo.pop())
      return
    }

    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const decl = node[i]
        if (Array.isArray(decl) && decl[0] === '=') walk(decl[2], typeof decl[1] === 'string' ? decl[1] : null, true)
        else walk(decl, null)
        collectParamName(decl, declare)
      }
      return
    }

    if (op === '=' && typeof node[1] === 'string' && Array.isArray(node[2]) && node[2][0] === '=>')
      return walk(node[2], node[1])
    for (let i = 1; i < node.length; i++) walk(node[i], null)
  })(body, null)
}

/**
 * Narrow return arr-elem-{schema|valType}: for each non-exported, non-value-used
 * user func with `valResult === VAL.ARRAY` and `func[field] == null`, walk return
 * exprs (and trailing-fallthrough literal), resolve each via body-local elem map
 * + caller-param facts + transitive user-fn results, and if all agree set `func[field]`.
 * Lets callers' `const rows = initRows()` gain the elem fact, propagating to
 * runKernel params via paramReps. `field` selects which fact ('arrayElemSchema'
 * | 'arrayElemValType') — slice key is derived.
 */

// === body walks / program facts ===

export const USE = {
  MEMBER_R: 1,       // receiver of a `.`/`?.`/`[]` READ   — {key, optional, computed}
  MEMBER_W: 2,       // base of a `.`/`[]` WRITE           — {key, computed, compound}
  REASSIGN: 3,       // `=`(non-init) / `++` / `--` / compound-assign of the name
  CALL_ARG: 4,       // passed as a call argument          — {callee, argIndex}
  CALL_CALLEE: 5,    // invoked: `name(...)`
  RETURN: 6,         // `return name`
  CAPTURE: 7,        // mentioned inside a nested `=>`
  COMPARE: 8,        // operand of a comparison            — {nullCmp}
  CONCAT: 9,         // operand of `+`
  BOOL_TEST: 10,     // operand of `!`/`typeof`/`void`, or an `if`/`while`/`?:` test
  DELETE_MEMBER: 11, // `delete name.member`
  BARE: 12,          // any other value position — the conservative catch-all
  WORD: 14,         // operand consumed by ToInt32/ToUint32
  MEMBER_CALL: 13,   // receiver of a member call — never a plain property read
}
// Immutable singleton records for uses with no metadata. scanBindingUses
// creates hundreds of thousands of these in self-hosted analysis; sharing by
// kind preserves every read-only consumer while removing one object + HASH
// sidecar per occurrence.
export const BINDING_USE_KIND = 0
export const BINDING_USE_KEY = 1
export const BINDING_USE_OPTIONAL = 2
export const BINDING_USE_COMPUTED = 3
export const BINDING_USE_COMPOUND = 4
export const BINDING_USE_CALLEE = 5
export const BINDING_USE_ARG_INDEX = 6   // CALL_ARG: the argument's position
export const BINDING_USE_NULL_CMP = 7
export const BINDING_USE_OP = 8
export const BINDING_USE_STORE = 1 // BARE RHS only: initializer/discarded assignment destination (local name or element)
// A comparison or step a missing element read as zero leaves unchanged: the
// comparison answers undefined and zero alike, the step runs only where a
// test excluded both (checked integer reads, analyze/body-facts.js).
export const BINDING_USE_MISS = 9
// A discarded append consumes its own binding; the result is not published.
export const BINDING_USE_SELF = 10
const SELF_WRITE = [USE.REASSIGN]
SELF_WRITE[BINDING_USE_SELF] = true
// An assignment read as a number (`r = (p = x) + 1`, `return (p = x)`,
// `A[p = x]`): a read of the number assigned, whatever its target keeps of it.
// Not one whose value a statement discards or a word operator takes.
export const BINDING_USE_READ = 11
const READ_WRITE = [USE.REASSIGN]
READ_WRITE[BINDING_USE_READ] = true
const SIMPLE_USE = Array.from({ length: 15 }, (_, kind) => [kind])
// The interned records below are read-only and hold primitives alone, so
// equal ones are shared as well: a member read or write is one record per
// (key, optional/compound), a call argument one per (callee, position), a
// comparison one per nullish-partner flag, a test one per operator. A body
// reads the same few keys many times; the self-compile made one record per
// occurrence (6.5 KB per body).
const MEMBER_READS = Array.from({ length: 8 }, () => new Map())
const memberRead = (key, optional, indexed = false, called = false) => {
  const row = MEMBER_READS[(optional ? 1 : 0) | (indexed ? 2 : 0) | (called ? 4 : 0)]
  let r = row.get(key)
  if (r === undefined) {
    r = [called ? USE.MEMBER_CALL : USE.MEMBER_R, key, optional, indexed && key == null,
      undefined, undefined, undefined, undefined, indexed ? '[]' : optional ? '?.' : '.']
    row.set(key, r)
  }
  return r
}
const MEMBER_WRITES = Array.from({ length: 4 }, () => new Map())
const memberWrite = (key, indexed, compound) => {
  const row = MEMBER_WRITES[(indexed ? 1 : 0) | (compound ? 2 : 0)]
  let r = row.get(key)
  if (r === undefined) {
    r = [USE.MEMBER_W, key, undefined, indexed && key == null, compound,
      undefined, undefined, undefined, indexed ? '[]' : '.']
    row.set(key, r)
  }
  return r
}
const CALL_ARG_BY_CALLEE = new Map(), CALL_ARG_ANY = []
const callArg = (callee, index) => {
  let row = CALL_ARG_ANY
  if (callee != null) {
    row = CALL_ARG_BY_CALLEE.get(callee)
    if (row === undefined) CALL_ARG_BY_CALLEE.set(callee, row = [])
  }
  let r = row[index]
  if (r === undefined) row[index] = r = [USE.CALL_ARG, undefined, undefined, undefined, undefined, callee, index]
  return r
}
const COMPARE_PLAIN = [USE.COMPARE, undefined, undefined, undefined, undefined, undefined, undefined, false]
const COMPARE_NULLISH = [USE.COMPARE, undefined, undefined, undefined, undefined, undefined, undefined, true]
const COMPARE_MISS = [USE.COMPARE, undefined, undefined, undefined, undefined, undefined, undefined, false, undefined, true]
const GUARDED_STEP = [USE.REASSIGN, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true]
const isNumLit = (e) => Array.isArray(e) && e[0] == null && typeof e[1] === 'number'
const FLIP = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' }
// How `x op k` (the name on the left when `left`) answers for undefined and
// for zero: 2 when both are false, 1 when both agree otherwise, 0 when they differ.
const missClass = (op, left, k) => {
  const o = left ? op : FLIP[op] ?? op
  if (o === '>') return k >= 0 ? 2 : 0
  if (o === '>=') return k > 0 ? 2 : 0
  if (o === '<') return k <= 0 ? 2 : 0
  if (o === '<=') return k < 0 ? 2 : 0
  if (o === '===' || o === '==') return k !== 0 ? 2 : 0
  if (o === '!==' || o === '!=') return k !== 0 ? 1 : 0
  return 0
}
// The names a test excludes a missing element from where it holds: a bare
// name's truthiness, or a comparison both undefined and zero fail.
const missGuards = (t, out = []) => {
  if (typeof t === 'string') out.push(t)
  else if (Array.isArray(t) && t[0] === '&&') { missGuards(t[1], out); missGuards(t[2], out) }
  else if (Array.isArray(t) && t.length === 3 && COMPARE_OPS.has(t[0]))
    for (let i = 1; i <= 2; i++) if (typeof t[i] === 'string' && isNumLit(t[3 - i]) && missClass(t[0], i === 1, t[3 - i][1]) === 2) out.push(t[i])
  return out
}
const BOOL_TEST_BY_OP = new Map()
const boolTest = (op) => {
  let r = BOOL_TEST_BY_OP.get(op)
  if (r === undefined) BOOL_TEST_BY_OP.set(op, r = [USE.BOOL_TEST, undefined, undefined, undefined, undefined, undefined, undefined, undefined, op])
  return r
}
export const BINDING_USE_DECLS = 0
export const BINDING_USE_INIT = 1
export const BINDING_USE_USES = 2
/** A binding's initializer can describe its whole lifetime only when it has
 * one declaration and no later write, including writes through closures. The
 * writes are the body's memo, as the census is: a body of n declarations asks
 * n times, and a walk of the body each time was quadratic. */
export const hasSingleInitializer = (body, name) =>
  scanBindingUses(body).get(name)?.[BINDING_USE_DECLS] === 1 && !(Array.isArray(body) && assignedNames(body).has(name))

// Self-compile-only: see resetProgramFactsCache (program-facts.js) — a fresh
// factStore (src/session.js) swaps in a fresh WeakMap each session so a
// warm-instance compile-clear-compile loop never reads a dangling arena
// pointer out of the old backing storage. This cache lives at
// getFactStore().bindingUses, NOT a private module-level WeakMap, for that
// reason.
//
// Replacing a body through setFuncBody selects a fresh cache key. In-place
// rewrites must call invalidateBindingUsesCache before the next census query;
// compile/index.js does this after function and closure analysis.
export function resetBindingUsesCache() { getFactStore().bindingUses = new WeakMap() }
export function invalidateBindingUsesCache(body) { getFactStore().bindingUses.delete(body) }
/** Every node's memoized assigned names: an in-place rewrite stales each ancestor of the rewritten node. */
export function resetMutationNamesCache() { getFactStore().mutationNames = new WeakMap() }
const _isNullishLit = (e) =>
  e === 'null' || e === 'undefined' ||
  (Array.isArray(e) && e[0] == null && (e[1] === null || e[1] === undefined))

// `trackNames` (optional): also report uses of these names even though they're
// never `let`/`const`-declared IN THIS body — the program-wide dyn-fn-table scan
// (compile/dyn-closure-tables.js) uses this to see a GLOBAL's uses inside every
// function body, not just its one module-scope declaration site. Bypasses the
// cache (a different `trackNames` on the same body would otherwise read a stale
// entry keyed only by `body`) — fine, this path is a one-shot pre-pass, not hot.
export function scanBindingUses(body, trackNames) {
  const bindingUses = getFactStore().bindingUses
  if (!trackNames) {
    const hit = bindingUses.get(body)
    if (hit) return hit
  }
  return collectBindingUses(body, trackNames, bindingUses)
}

// The census reports this frame's declarations and explicitly tracked names.
// Find that domain before recording uses, including uses preceding a declaration.
function bindingDeclarations(node, names) {
  if (!Array.isArray(node)) return
  const op = node[0]
  if (typeof op !== 'string' || op === 'str' || op === '=>') return
  if (op === 'let' || op === 'const') for (let i = 1; i < node.length; i++) {
    const d = node[i]
    if (typeof d === 'string') names.add(d)
    else if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') names.add(d[1])
  }
  for (let i = 1; i < node.length; i++) bindingDeclarations(node[i], names)
}

// Cache hits never need the mutually recursive scanners' captured cells.
function collectBindingUses(body, trackNames, bindingUses) {
  const declared = new Set()
  bindingDeclarations(body, declared)
  const summary = new Map()                    // name → [decls, initRhs, uses]
  const slot = (name) => {
    let s = summary.get(name)
    if (!s) { s = [0, undefined, []]; summary.set(name, s) }
    return s
  }
  const use = (name, kind, record) => {
    if (declared.has(name) || trackNames?.has(name)) slot(name)[BINDING_USE_USES].push(record || SIMPLE_USE[kind])
  }
  // Names a test excluded a missing element from, on the arms it guards.
  const guarded = new Map()
  const underGuards = (test, fn) => {
    const names = missGuards(test)
    for (const n of names) guarded.set(n, (guarded.get(n) || 0) + 1)
    fn()
    for (const n of names) guarded.set(n, guarded.get(n) - 1)
  }
  const guardedStep = (t, step) => typeof t === 'string' && step && guarded.get(t) > 0

  // Static string key of a `[]` index node, else null (computed).
  const litKey = (k) => (Array.isArray(k) && k[0] === 'str' && typeof k[1] === 'string') ? k[1] : staticIndexKey(k)

  // A child sitting in a value position. A bare string there is a real use —
  // `walk` alone silently drops non-array children, so every value-position
  // child (let-rhs, assign-rhs, call/index args, closure body, …) must route
  // through here or its use goes unrecorded (a latent miscompile: the binding
  // looks unused and an optimization fires unsoundly).
  // `unread`: nothing reads the child's value as a number (a statement
  // discards it, a word operator takes its word).
  const val = (child, inClosure, discarded = false, unread = discarded) => {
    if (typeof child === 'string') use(child, inClosure ? USE.CAPTURE : USE.BARE)
    else walk(child, inClosure, discarded, unread)
  }

  // Classify the target of an assignment-like node (`=`, compound, `++`, `--`).
  const assignTarget = (t, compound, read = false) => {
    if (typeof t === 'string') { use(t, USE.REASSIGN, read ? READ_WRITE : undefined); return }
    if (!Array.isArray(t)) return
    const o = t[0]
    if ((o === '.' || o === '?.') && typeof t[1] === 'string') {
      use(t[1], USE.MEMBER_W, memberWrite(typeof t[2] === 'string' ? t[2] : null, false, compound))
      return
    }
    if (o === '[]' && typeof t[1] === 'string') {
      const k = litKey(t[2])
      use(t[1], USE.MEMBER_W, memberWrite(k, true, compound))
      if (t[2] != null) val(t[2])
      return
    }
    walk(t)                                     // some other LHS shape — generic
  }

  function walk(node, inClosure, discarded = false, unread = discarded) {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (typeof op !== 'string') return          // literal node `[null, value]`
    if (op === 'str') return                    // string literal
    if (op === '=>') { for (let i = 1; i < node.length; i++) val(node[i], true); return }

    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        if (typeof d === 'string') { if (!inClosure) slot(d)[BINDING_USE_DECLS]++; continue }
        if (Array.isArray(d) && d[0] === '=') {
          const lhs = d[1], rhs = d[2]
          if (typeof lhs === 'string') {
            if (!inClosure) { const s = slot(lhs); s[BINDING_USE_DECLS]++; if (s[BINDING_USE_INIT] === undefined) s[BINDING_USE_INIT] = rhs }
          } else {
            walk(lhs, inClosure)                // pattern — computed keys/defaults are real uses
          }
          if (!inClosure && typeof lhs === 'string' && typeof rhs === 'string') use(rhs, USE.BARE, [USE.BARE, lhs])
          else val(rhs, inClosure)
        } else walk(d, inClosure)
      }
      return
    }

    if (inClosure) {                            // every mention here is a CAPTURE
      for (let i = 1; i < node.length; i++) {
        const c = node[i]
        if (typeof c === 'string') use(c, USE.CAPTURE)
        else walk(c, true)
      }
      return
    }

    if (op === ';' || isBlockBody(node)) {
      for (let i = 1; i < node.length; i++) val(node[i], false, true)
      return
    }
    if (op === 'for') {
      val(node[1], false, true); val(node[2])
      underGuards(node[2], () => { val(node[3], false, true); val(node[4], false, true) })
      return
    }
    // (a sequence nothing reads: `i++, p = x` in a loop's step. One that is read may be an argument list.)
    if (op === ',' && unread) {
      for (let i = 1; i < node.length; i++) val(node[i], false, false, true)
      return
    }

    // === precise classification (outside any closure) ===
    if (ASSIGN_OPS.has(op)) {
      if (guardedStep(node[1], (op === '+=' || op === '-=') && isNumLit(node[2]))) { use(node[1], USE.REASSIGN, GUARDED_STEP); return }
      const rhs = node[2], name = node[1]
      if (discarded && typeof name === 'string' && (op === '+=' || op === '=' && Array.isArray(rhs) &&
          (rhs[0] === '+' && rhs[1] === name || rhs[0] === 'str' && rhs[1] === ''))) {
        use(name, USE.REASSIGN, SELF_WRITE)
        if (op === '=') {
          if (rhs[0] === '+') { use(name, USE.CONCAT); val(rhs[2]) }
        } else val(rhs)
        return
      }
      assignTarget(node[1], op !== '=', op === '=' && !unread)
      if (op === '=' && discarded && typeof node[2] === 'string' && (typeof node[1] === 'string' || node[1]?.[0] === '[]')) {
        use(node[2], USE.BARE, [USE.BARE, node[1]])
      } else val(node[2])
      return
    }
    if (op === '++' || op === '--') {
      if (guardedStep(node[1], true)) use(node[1], USE.REASSIGN, GUARDED_STEP)
      else assignTarget(node[1], true)
      return
    }
    if (op === 'delete') {
      const t = node[1]
      if (node.length === 3) {                 // prepared: ['delete', receiver, key]
        if (typeof t === 'string') use(t, USE.DELETE_MEMBER)
        else val(t)
        val(node[2])
      } else if (Array.isArray(t) && (t[0] === '.' || t[0] === '?.' || t[0] === '[]') && typeof t[1] === 'string') {
        use(t[1], USE.DELETE_MEMBER)
        if (t[0] === '[]' && t[2] != null) val(t[2])
      } else val(t)
      return
    }
    if (op === '.' || op === '?.') {
      const recv = node[1]
      if (typeof recv === 'string')
        use(recv, USE.MEMBER_R, memberRead(typeof node[2] === 'string' ? node[2] : null, op === '?.'))
      else walk(recv)
      return                                    // node[2] is the property name
    }
    if (op === '[]') {
      const recv = node[1], k = litKey(node[2])
      if (typeof recv === 'string') use(recv, USE.MEMBER_R, memberRead(k, false, true))
      else walk(recv)
      if (node[2] != null) val(node[2])
      return
    }
    if (op === ':') {                           // object property `{k:v}` / labeled statement
      if (Array.isArray(node[1])) walk(node[1]) // computed key `{[expr]:v}` — a real use
      val(node[2])                              // property value (or the labeled statement)
      return                                    // string node[1] = plain key / label — not a use
    }
    if (op === 'return') {
      const e = node[1]
      if (typeof e === 'string') use(e, USE.RETURN)
      else walk(e)
      return
    }
    if (op === '()' || op === '?.()') {
      const callee = node[1]
      if (typeof callee === 'string') use(callee, USE.CALL_CALLEE)
      else if (Array.isArray(callee) && typeof callee[1] === 'string' &&
          (callee[0] === '.' || callee[0] === '?.' || callee[0] === '[]' || callee[0] === '?.[]')) {
        const indexed = callee[0] === '[]' || callee[0] === '?.[]'
        use(callee[1], USE.MEMBER_CALL, memberRead(indexed ? litKey(callee[2]) : callee[2],
          callee[0] === '?.' || callee[0] === '?.[]', indexed, true))
        if (indexed) val(callee[2])
      } else walk(callee)
      const argNode = op === '?.()' ? [',', ...node.slice(2)] : node[2]
      if (argNode != null) {
        const args = (Array.isArray(argNode) && argNode[0] === ',') ? argNode.slice(1) : [argNode]
        for (let ai = 0; ai < args.length; ai++) {
          const a = args[ai]
          if (Array.isArray(a) && a[0] === '...') { val(a[1]); continue }
          if (typeof a === 'string') use(a, USE.CALL_ARG, callArg(typeof callee === 'string' ? callee : null, ai))
          else walk(a)
        }
      }
      return
    }
    if (op === '&' || op === '|' || op === '^' || op === '~' || op === '<<' || op === '>>' || op === '>>>') {
      for (let i = 1; i < node.length; i++) {
        const c = node[i]
        if (typeof c === 'string') use(c, USE.WORD)
        else walk(c, false, false, true)
      }
      return
    }
    if (COMPARE_OPS.has(op) && node.length === 3) {
      for (let i = 1; i <= 2; i++) {
        const side = node[i]
        const other = node[3 - i]
        if (typeof side === 'string') use(side, USE.COMPARE, _isNullishLit(other) ? COMPARE_NULLISH
          : isNumLit(other) && missClass(op, i === 1, other[1]) ? COMPARE_MISS : COMPARE_PLAIN)
        else walk(side)
      }
      return
    }
    if (op === '+') {
      for (let i = 1; i < node.length; i++) {
        const c = node[i]
        if (typeof c === 'string') use(c, USE.CONCAT)
        else walk(c)
      }
      return
    }
    if (op === '!' || op === 'typeof' || op === 'void') {
      const c = node[1]
      if (typeof c === 'string') use(c, USE.BOOL_TEST, boolTest(op))
      else walk(c)
      return
    }
    if (op === 'if' || op === 'while' || op === '?:') {  // `prepare` normalizes `?` → `?:`
      const c = node[1]
      if (typeof c === 'string') use(c, USE.BOOL_TEST, boolTest(op))
      else walk(c)
      // the first arm (then, the loop body, the true value) runs where the test held
      // (a conditional's arm is read as the conditional is)
      underGuards(c, () => val(node[2], false, op !== '?:', op !== '?:' || unread))
      for (let i = 3; i < node.length; i++) val(node[i], false, op !== '?:', op !== '?:' || unread)
      return
    }
    if (op === '&&' && node.length === 3) {
      val(node[1])
      underGuards(node[1], () => val(node[2], false, false, unread))
      return
    }

    // generic — every string child is a BARE value use
    for (let i = 1; i < node.length; i++) {
      const c = node[i]
      if (typeof c === 'string') use(c, USE.BARE)
      else walk(c)
    }
  }

  walk(body, false)

  // `body` can be null (a module whose every top-level statement got lifted
  // into ctx.funcs.list, e.g. a single `export const f = () => …` leaves
  // nothing at module scope) — WeakMap keys must be objects.
  if (!trackNames && body != null && typeof body === 'object') bindingUses.set(body, summary)
  return summary
}

/** A local empty-string builder whose old value cannot survive an append.
 *  Consume the shared use census; no second body walk or ownership metadata.
 *  Only a sole terminal return may publish the result (a return through a
 *  finally clause could keep the old value alive while appending again). */
export function privateStringBuilder(body, name) {
  const binding = scanBindingUses(body).get(name)
  const init = binding?.[BINDING_USE_INIT]
  if (!binding || binding[BINDING_USE_DECLS] !== 1 || init?.[0] !== 'str' || init[1] !== '') return false
  let tail = body
  while (tail?.[0] === ';' || isBlockBody(tail)) tail = tail.at(-1)
  let returns = 0
  for (const u of binding[BINDING_USE_USES]) {
    const k = u[BINDING_USE_KIND]
    if (k === USE.REASSIGN && u[BINDING_USE_SELF]) continue
    // An ordinary concat copies its operands; retaining its result retains
    // no reference to this builder. Observed writes still fail above.
    if (k === USE.CONCAT) continue
    if (k === USE.MEMBER_R && u[BINDING_USE_KEY] === 'length' && !u[BINDING_USE_COMPUTED]) continue
    if (k === USE.COMPARE || k === USE.BOOL_TEST || k === USE.WORD) continue
    if (k === USE.RETURN && ++returns === 1 && tail?.[0] === 'return' && tail[1] === name) continue
    return false
  }
  return true
}

/**
 * SRoA eligibility scan — which `let/const o = {staticLiteral}` bindings can
 * have their fields dissolved into plain WASM locals (`flat` carrier): no heap
 * alloc, no field load/store, `o.prop` becomes `local.get`.
 *
 * A binding is flat-eligible iff `o` appears ONLY as a literal-key `.`/`[]`
 * READ of an in-schema prop, or the member LHS of a literal-key `.`/`[]` WRITE
 * of an in-schema prop. Any other mention — bare ref, dynamic/numeric key,
 * off-schema prop, `?.`, reassignment, compound assign, `++`/`--`, `delete`,
 * closure capture, self-referential initializer, duplicate keys, or a second
 * declaration — disqualifies it. A non-escaping object is never observed by
 * any object walk (keys/values/entries/assign/spread/JSON/for-in/dyn), so the
 * transform is additive and sound. Conservative: any doubt → not flat.
 *
 * A policy over `scanBindingUses`: the shared traversal classifies every
 * mention; this scan keeps a binding only if its initializer is a self-
 * contained static literal and every use is an in-schema literal-key access.
 *
 * Returns `Map<name, {names, values}>` — the literal's parallel prop arrays.
 * Field `i` of binding `o` lives in WASM local `o#${i}` (`#` cannot occur in a
 * jz identifier, so the name is collision-free).
 */
// Largest array literal that dissolves into scalar slots. Beyond this a single
// constant data segment is cheaper than N locals (+ the per-slot init prologue).
const FLAT_ARRAY_MAX = 8

// A WRITTEN flat slot is normally unanswerable by kind (VT['.'] in kind.js —
// "its runtime value may differ from the literal"). It stays answerable when
// EVERY write to that key is a self-referential compound update (`o.k =
// o.k <op> x`, `o.k <op>= x`, `o.k++`/`o.k--`) whose non-self operand can't
// independently prove a conflicting kind: such a write can only ever PRESERVE
// the slot's existing kind (BigInt stays BigInt, Number stays Number), never
// change it. Mirrors the schema-slot census's self-preserving-write abstain
// (program-facts.js isSelfPreservingPropWrite) for the flat (schema-less)
// SRoA representation — same problem (a self-referential write hard-
// poisoning a provable kind), same fix shape, different storage.
const SELF_PRESERVING_OPS = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>'])

/** Which of `written`'s keys on binding `name` are safely still described by
 *  the literal initializer's kind — see SELF_PRESERVING_OPS above — and the
 *  value each write stores, by key (a slot's carrier is decided by every
 *  value it can hold: ir/bigint.js flatSlotRaw). */
function writtenSlotFacts(body, name, written) {
  const litKey = (k) => (Array.isArray(k) && k[0] === 'str' && typeof k[1] === 'string') ? k[1] : staticIndexKey(k)
  const keyOf = (t) => {
    if (!Array.isArray(t) || t[1] !== name) return null
    if (t[0] === '.' || t[0] === '?.') return typeof t[2] === 'string' ? t[2] : null
    if (t[0] === '[]') return litKey(t[2])
    return null
  }
  const isSelf = (n, key) => keyOf(n) === key
  const preserves = (rhs, key) => {
    if (isSelf(rhs, key)) return true
    if (!Array.isArray(rhs)) return false
    const [op, a, b] = rhs
    // prepare's dedicated member ++/-- unary (index.js): "a, ±1, same kind" —
    // trivially self-preserving, no second operand to check.
    if (b === undefined && (op === '+1' || op === '-1')) return isSelf(a, key)
    if (b === undefined || !SELF_PRESERVING_OPS.has(op)) return false
    const aSelf = isSelf(a, key), bSelf = isSelf(b, key)
    if (!aSelf && !bSelf) return false
    const other = aSelf ? b : a
    if (isSelf(other, key)) return true                              // `o.k = o.k + o.k`
    if (Array.isArray(other) && other[0] == null && typeof other[1] === 'number') return true  // number literal
    if (Array.isArray(other) && other[0] === 'bigint') return true    // bigint literal
    return preserves(other, key)
  }
  const safe = new Map()  // key → observed-safe-so-far (absent = unobserved)
  const writes = new Map()  // key → the values its writes store
  const observe = (key, value) => {
    if (safe.get(key) !== false) safe.set(key, preserves(value, key))
    const list = writes.get(key)
    if (list) list.push(value); else writes.set(key, [value])
  }
  walkAst(body, { enter: n => {
    const op = n[0]
    if (op === '=' && Array.isArray(n[1])) {
      const key = keyOf(n[1])
      if (key != null && written.has(key)) observe(key, n[2])
    } else if (MUTATE_OPS.has(op) && op !== '=' && Array.isArray(n[1])) {
      // Covers '+=' et al AND '++'/'--' (MUTATE_OPS = ASSIGN_OPS ∪ {++,--}) —
      // though a member '++'/'--' never reaches here today (prepare/index.js
      // desugars it to a plain '=' before analyze runs), effectiveWriteValue
      // handles that shape too if that ever changes.
      const key = keyOf(n[1])
      if (key != null && written.has(key)) observe(key, effectiveWriteValue(op, n[1], n[2]))
    }
  } })
  const selfPreserving = new Set()
  for (const k of written) if (safe.get(k) === true) selfPreserving.add(k)
  return { selfPreserving, writes }
}

/** A direct call of a program function answering more than one result (prepare/handlers.js: an
 *  array literal of fixed length on every return), its arguments without a spread: the call
 *  emit/dispatch.js bindTuple and a flat binding's declaration take straight into names. */
export const multiCall = (init) => {
  if (!Array.isArray(init) || init[0] !== '()' || typeof init[1] !== 'string' || !ctx.funcs.names?.has(init[1])) return false
  const func = ctx.funcs.map.get(init[1])
  return !!func && func.sig.results.length > 1 && !func.rest && !commaList(init[2]).some(a => Array.isArray(a) && a[0] === '...')
}

// Flat-object (SRoA) classification of one binding, run inside
// scanObjectArrayFacts' single scanBindingUses(body) loop. Returns the
// `{names, values, written, selfPreserving, writes}` entry, or null when `name`
// doesn't dissolve.
function flatObjectCandidate(name, s, body) {
  if (s[BINDING_USE_DECLS] !== 1 || !Array.isArray(s[BINDING_USE_INIT])) return null
  // Candidate aggregate: an object literal `{…}` (string keys) or a small array
  // literal `[…]` (index keys "0","1",…). An array dissolves into `name#i` scalar
  // locals exactly like an object — same `.`/`[]` flat hooks, no heap alloc — when
  // every use is a static-index read/write. Capped at FLAT_ARRAY_MAX: a larger
  // literal belongs in one constant data-segment region, not N spilled locals.
  let props
  if (s[BINDING_USE_INIT][0] === '{}') {
    props = staticObjectProps(s[BINDING_USE_INIT].slice(1))
  } else if (s[BINDING_USE_INIT][0] === '[' || s[BINDING_USE_INIT][0] === '[]') {
    const elems = staticArrayElems(s[BINDING_USE_INIT])
    if (!elems || !elems.length || elems.length > FLAT_ARRAY_MAX) return null
    // Holes (`[1,,3]`) and spreads (`[...x]`) aren't a fixed positional schema.
    if (elems.some(e => e == null || (Array.isArray(e) && e[0] === '...'))) return null
    // Only compile-time-constant *value* elements dissolve — number/string/bool/null
    // ("arrays hold JSON values"). A non-literal element (identifier, call, closure,
    // arithmetic on a runtime var) can carry a function/closure whose call-indirect
    // table index binds to the array, not a scalar local — dissolving the slot
    // desyncs the `elem` section. Conservative: any non-constant element keeps the
    // array heap-backed.
    if (!elems.every(e => staticValue(e) !== NO_VALUE)) return null
    props = { names: elems.map((_, i) => String(i)), values: elems }
  } else if (multiCall(s[BINDING_USE_INIT])) {
    // A call of a function that answers its results as values (prepare's multi-value return): the
    // binding read only by position takes them into its slots, the array never made. Its slots'
    // values are the call's, known to no literal here (their kinds are the reads' own).
    const n = ctx.funcs.map.get(s[BINDING_USE_INIT][1]).sig.results.length
    props = { names: Array.from({ length: n }, (_, i) => String(i)), values: new Array(n).fill(undefined) }
  } else return null
  const isArr = s[BINDING_USE_INIT][0] !== '{}'
  if (!props || new Set(props.names).size !== props.names.length) return null
  if (props.values.some(v => refsName(v, name, REFS_IN_EXPR))) return null

  // Schema = literal keys ∪ plain literal-key member writes. For an OBJECT such a
  // write monotonically extends the static field universe (the new field reads
  // `undefined` until the write runs, exactly as JS does). An ARRAY has a *fixed*
  // positional schema: `a.length = …` / `a[n] = …` (off the literal indices) resize
  // or grow it — not a field add — so arrays never extend, and any off-schema write
  // (including `.length`, which isn't a slot) disqualifies below. A class
  // instance's literal (jzify/classes.js, branded) has the class's members
  // beside its fields: an access under a member's name is the accessor or the
  // method, never a slot, so it keeps the instance whole.
  // `written` = the keys a MEMBER_W reassigns — a slot is write-once (its
  // value-type is exactly its literal initializer's) iff its key is absent here.
  const cls = props.brand ? ctx.transform.classes?.get(props.brand) : null
  const member = (k) => props.names.includes(k + ACCESSOR_GET) || props.names.includes(k + ACCESSOR_SET) ||
    cls != null && (cls.methods.has(k) || cls.methods.has(k + ACCESSOR_GET) || cls.methods.has(k + ACCESSOR_SET))
  const schema = new Set(props.names)
  const written = new Set()
  for (const u of s[BINDING_USE_USES])
    if (u[BINDING_USE_KIND] === USE.MEMBER_W && !u[BINDING_USE_COMPOUND] &&
        !u[BINDING_USE_COMPUTED] && u[BINDING_USE_KEY] != null && !member(u[BINDING_USE_KEY])) {
      if (!isArr) schema.add(u[BINDING_USE_KEY])
      written.add(u[BINDING_USE_KEY])
    }

  // Flat iff every mention is an in-schema literal-key `.`/`[]` READ, or an
  // in-schema literal-key plain `.`/`[]` WRITE. Any other use kind — `?.`,
  // computed/off-schema key, a class member, reassignment, compound or `delete`
  // member write, `++`/`--`, call arg, closure capture, bare ref — leaves the
  // object live.
  const flat = s[BINDING_USE_USES].every(u =>
    (u[BINDING_USE_KIND] === USE.MEMBER_R && !u[BINDING_USE_OPTIONAL] &&
      !u[BINDING_USE_COMPUTED] && schema.has(u[BINDING_USE_KEY]) && !member(u[BINDING_USE_KEY])) ||
    (u[BINDING_USE_KIND] === USE.MEMBER_W && !u[BINDING_USE_COMPOUND] &&
      !u[BINDING_USE_COMPUTED] && schema.has(u[BINDING_USE_KEY]) && !member(u[BINDING_USE_KEY])))
  if (!flat) return null

  // Materialize the parallel {names, values}: literal props first, then each
  // extension field (value `undefined`), in first-write order.
  const names = props.names.slice(), values = props.values.slice()
  for (const k of schema)
    if (!names.includes(k)) { names.push(k); values.push(undefined) }
  const facts = written.size ? writtenSlotFacts(body, name, written) : null
  return { names, values, written, selfPreserving: facts && facts.selfPreserving, writes: facts && facts.writes }
}

/**
 * No-copy slice scan — which `let/const t = s.slice(...)` bindings can be a
 * VIEW (a SLICE_BIT pointer straight into `s`'s buffer) instead of a fresh
 * byte copy.
 *
 * jz rewinds the bump arena only at function exit, so every string the
 * function can observe stays alive until it returns. A view is therefore sound
 * exactly when its binding does NOT escape the function: `t` must never be
 * returned, passed as a call argument, stored into a heap object/array,
 * captured by a closure, aliased to another binding, reassigned, or
 * compound-assigned. The permitted uses — receiver of a `.`/`[]`, operand of a
 * comparison or `+`, a boolean test — read `t` synchronously and never persist
 * it past the function.
 *
 * Declared exactly once as `let/const`. The result is purely structural —
 * whether the receiver is actually a string (so `.slice` lowers to the string
 * view) is settled later, at emit time, when param types are known; emitDecl
 * keeps the ordinary copying slice for any non-string receiver. Conservative:
 * any unrecognised position disqualifies the binding.
 *
 * Returns `Set<name>` of view-eligible binding names.
 */
// Permitted use-kinds for a slice view — the value is read synchronously and
// never persisted past the function. `MEMBER_R`/`MEMBER_W` cover any `.`/`[]`
// receiver; `COMPARE` any comparison; `CONCAT`/`BOOL_TEST` the copy / test
// positions. Any other kind (reassign, call arg, return, capture, bare alias)
// escapes and disqualifies the binding.
const _SLICE_VIEW_OK = new Set([USE.MEMBER_R, USE.MEMBER_CALL, USE.MEMBER_W, USE.COMPARE, USE.CONCAT, USE.BOOL_TEST])

const _isSliceCall = (n) =>
  Array.isArray(n) && n[0] === '()' && Array.isArray(n[1])
  && n[1][0] === '.' && n[1][2] === 'slice'

// Slice-view classification of one binding, run inside scanObjectArrayFacts.
function sliceViewCandidate(s) {
  return s[BINDING_USE_DECLS] === 1 && _isSliceCall(s[BINDING_USE_INIT]) && s[BINDING_USE_USES].every(u => _SLICE_VIEW_OK.has(u[BINDING_USE_KIND]))
}

/**
 * Never-relocated array bindings — reads through them may skip the realloc-forwarding
 * follow (`__ptr_offset`). A fresh array-literal binding is never relocated iff EVERY
 * occurrence of it is a pure READ — `a[i]` (any index) or `a.length`. Anything else
 * grows or escapes it: a grow method (push/unshift/shift/splice), a `.length`/element
 * write (incl. compound `a.length += 1`), a bare value use (alias `let b=a`, store
 * `w.x=a`, return, call argument, spread), a reassignment, or a dynamic call
 * `a[i]()`/`a.m()`.
 *
 * MEMORY-SAFETY CRITICAL and so DEFAULT-DENY + self-contained: it does NOT trust the
 * `escapes` map, which misses member-write RHS (`w.data = a`) and compound assigns. If
 * the analysis is wrong and the array IS relocated, a read through the stale base
 * corrupts memory — so any unrecognized use disqualifies. (Growing an INNER array,
 * `a[0].push(x)`, never relocates `a` itself, so `a` stays eligible — see arrayUsesSafe.)
 */
const grownOrEscapes = (op) => MUTATE_OPS.has(op) || op === 'delete'
/** Default-deny policies over the already-classified uses. Indexed reads of
 * inner values are safe; a call on the array itself is a distinct use. */
export function arrayUsesSafe(s, own = false) {
  if (!s) return true
  return s[BINDING_USE_USES].every(u => {
    const kind = u[BINDING_USE_KIND], key = u[BINDING_USE_KEY], op = u[BINDING_USE_OP]
    if (kind === USE.MEMBER_R) return key === 'length' || op === '[]'
    if (!own) return false
    if (kind === USE.RETURN) return true
    if (kind === USE.MEMBER_CALL) return op === '.' && key === 'push'
    return kind === USE.MEMBER_W && !u[BINDING_USE_COMPOUND] && (key === 'length' || op === '[]')
  })
}

/**
 * A rest parameter that never escapes is a view of the argument slots
 * (closure-emit.js): no array is built at entry, `rest.length` is the
 * argument count and `rest[i]` reads the slot. The proof admits pure reads
 * (every mention an element read or a length read) with two additions: a
 * mention inside a nested arrow escapes (the closure would capture a value
 * the view does not have), and `for…of`'s lowering (`let a = __iter_arr(rest)`,
 * prepare/handlers.js) binds an alias that reads the same slots, itself held
 * to the same proof. Returns the alias names, or null when the rest escapes.
 */
export function restViewAliases(body, rest) {
  const names = new Set([rest])
  walkAst(body, { enter: n => {
    if (n[0] !== 'let' && n[0] !== 'const') return
    for (let i = 1; i < n.length; i++) {
      const d = n[i]
      if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && Array.isArray(d[2])
          && d[2][0] === '()' && d[2][1] === '__iter_arr' && d[2][2] === rest) names.add(d[1])
    }
  } })
  const reads = (node) => {
    if (typeof node === 'string') return !names.has(node)
    if (!Array.isArray(node)) return true
    const op = node[0]
    if (op === '=>') { for (const name of names) if (refsName(node, name, REFS_IN_EXPR)) return false; return true }
    if (op === '()') {
      const c = node[1]
      if (names.has(c)) return false
      if (Array.isArray(c) && (c[0] === '.' || c[0] === '?.' || c[0] === '[]' || c[0] === '?.[]') && names.has(c[1])) return false
    }
    if (grownOrEscapes(op)) {
      const t = node[1]
      if (names.has(t)) return false
      if (Array.isArray(t) && (t[0] === '[]' || t[0] === '.' || t[0] === '?.') && names.has(t[1])) return false
    }
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        if (!Array.isArray(d) || d[0] !== '=') continue
        if (names.has(d[1]) && d[1] !== rest && Array.isArray(d[2]) && d[2][0] === '()' && d[2][1] === '__iter_arr' && d[2][2] === rest) continue
        if (!reads(d[2])) return false
      }
      return true
    }
    if ((op === '.' || op === '?.') && names.has(node[1])) return node[2] === 'length'
    if (op === '[]' && names.has(node[1])) return reads(node[2])
    if (op === '...' && names.has(node[1])) return false
    for (let i = 1; i < node.length; i++) if (!reads(node[i])) return false
    return true
  }
  if (!reads(body)) return null
  names.delete(rest)
  return names
}

// Per-binding classification shared by neverGrownCandidate and scanObjectArrayFacts
// (walk-count design A1) — factored out for the same reason as
// flatObjectCandidate above.
const freshArrayInit = (s) => s[BINDING_USE_DECLS] === 1 && Array.isArray(s[BINDING_USE_INIT])
  && s[BINDING_USE_INIT][0] === '['
function neverGrownCandidate(s) {
  // Candidate: a single-declaration binding initialized from a fresh array literal.
  return freshArrayInit(s) && arrayUsesSafe(s)
}

/**
 * Own-name-current array bindings — reads through them may skip the forwarding
 * follow like a neverGrown binding's, though the array DOES grow: every grow
 * runs through the binding's own name and writes the (possibly relocated)
 * pointer back to it, so the binding is never stale. Beyond pure
 * reads this admits exactly the grow sites whose emitters persist the pointer:
 * `a.push(…)` (module/array.js writeBack), `a[i] = v` (emit-assign.js
 * persistBinding) and `a.length = n` (`__arr_set_length` with persist); and
 * `return a`, after which no read of this function follows. A bare alias, a
 * capture, a call argument, a store into a container — anything that could
 * grow the array through another name — disqualifies as for read-only arrays.
 * The fact is NOT neverGrown: the header relocates, so no base hoists across a
 * grow (licm.js keys off neverGrown alone). A nested function holding the name
 * disqualifies too: it captures the pointer by value and a push inside it
 * would relocate behind this function's copy.
 */
const ownCurrentCandidate = (s) => freshArrayInit(s) && arrayUsesSafe(s, true)

/** Classify object and array storage from one cached binding-use census.
 * Array policies inspect each binding's uses, never rescan the whole body. */
export function scanObjectArrayFacts(body) {
  let flatObjects = null, sliceViews = null, neverGrown = null, ownCurrent = null
  for (const [name, s] of scanBindingUses(body)) {
    const entry = flatObjectCandidate(name, s, body)
    if (entry) (flatObjects ||= new Map()).set(name, entry)
    if (sliceViewCandidate(s)) (sliceViews ||= new Set()).add(name)
    if (neverGrownCandidate(s)) (neverGrown ||= new Set()).add(name)
    else if (ownCurrentCandidate(s)) (ownCurrent ||= new Set()).add(name)
  }
  return [flatObjects || EMPTY_SCAN_MAP, sliceViews || EMPTY_SCAN_SET, neverGrown || EMPTY_SCAN_SET, ownCurrent || EMPTY_SCAN_SET]
}

// Both `Array(n)` and `new Array(n)` normalize to a `new.Array` call by prepare.
// (Typed ctors become `new.Float64Array` etc. — the exact-match on `new.Array`
// keeps them out.) A decl so initialized described its own initial contents: the
// schema census's push observations may settle on it.
export const isFreshArrayCtor = (rhs) =>
  Array.isArray(rhs) && rhs[0] === '()' && rhs[1] === 'new.Array'   // `Array(n)` / `new Array(n)` / `Array()`

/**
 * Narrow uint32 accumulator locals to unsigned i32. A local qualifies when its
 * initializer is a non-negative integer literal in [0, 2^32) or itself a
 * `(…) >>> k`, a proven-present Uint32 read or an unsigned-result call,
 * and every reassignment has the same proof. That WRITE invariant proves the
 * local always holds a canonical uint32 bit pattern (ToUint32 is idempotent:
 * re-masking an already-masked value is a no-op), independent of how the
 * local is later read. Names that escape the invariant itself (closures — a
 * captured binding must keep the outer f64 capture convention; `++`/`--`; a
 * reassignment without that proof) are disqualified; everything
 * else — bare `return`, arithmetic, relational/equality compares, division —
 * reads the proven bit pattern as-is. Returns the qualifying set; callers
 * retype `locals` to 'i32' and tag `readVar` reads `.unsigned`, so every
 * consumer that already dispatches on that flag (asF64 → convert_i32_u,
 * cmpOp/+/-/*|% → f64-widen by true sign, foldConst → skip) sees its true
 * [0, 2^32) value instead of silently reboxing the bit pattern signed.
 */
const EMPTY_SCAN_SET = new Set()
const EMPTY_SCAN_MAP = new Map()
export function narrowUint32(body, locals, isTypedU32) {
  const states = takeScratchMap()
  try { return narrowUint32In(body, locals, states, isTypedU32) } finally { releaseScratchMap(states) }
}
function narrowUint32In(body, locals, states, isTypedU32) {
  // One state map replaces initLit/disq/seen's three hash tables.
  // 1 = one valid u32 initializer and no unsafe write; 0 = disqualified.
  const isU32Lit = e => {
    const v = typeof e === 'number' ? e
      : Array.isArray(e) && e[0] == null && typeof e[1] === 'number' ? e[1] : NaN
    return Number.isInteger(v) && !Object.is(v, -0) && v >= 0 && v < 4294967296
  }
  const isU32 = e => Array.isArray(e) && (e[0] === '>>>' || isTypedU32?.(e) ||
    (e[0] === '()' && typeof e[1] === 'string' && ctx.funcs.map.get(e[1])?.sig.unsignedResult === true) ||
    ((e[0] === '(' || e[0] === ',') && isU32(e[e.length - 1])))
  const banNames = n => {
    if (typeof n === 'string') states.set(n, 0)
    else if (Array.isArray(n)) for (let i = 1; i < n.length; i++) banNames(n[i])
  }
  const walk = (node, inClosure) => {
    if (typeof node === 'string') { if (inClosure) states.set(node, 0); return }
    if (!Array.isArray(node)) return
    const op = node[0]
    if (typeof op !== 'string') {
      for (let i = 1; i < node.length; i++) walk(node[i], inClosure)
      return
    }
    if (op === '=>') { for (let i = 1; i < node.length; i++) walk(node[i], true); return }
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
          const nm = d[1]
          if (states.has(nm) || inClosure || !(isU32Lit(d[2]) || isU32(d[2]))) states.set(nm, 0)
          else states.set(nm, 1)
          walk(d[2], inClosure)
        } else if (typeof d === 'string') states.set(d, 0)
        else if (Array.isArray(d) && d[0] === '=') { banNames(d[1]); walk(d[2], inClosure) }
      }
      return
    }
    if ((op === '++' || op === '--') && typeof node[1] === 'string') { states.set(node[1], 0); return }
    if (ASSIGN_OPS.has(op)) {
      const lhs = node[1]
      if (typeof lhs === 'string') {
        if (op !== '=' || inClosure || !isU32(node[2])) states.set(lhs, 0)
      } else banNames(lhs)
      walk(node[2], inClosure)
      return
    }
    for (let i = 1; i < node.length; i++) walk(node[i], inClosure)
  }
  walk(body, false)
  let result = null
  for (const nm of states.keys()) {
    if (states.get(nm) !== 1) continue
    const t = locals.get(nm)
    if (t !== 'i32' && t !== 'f64') continue
    locals.set(nm, 'i32')
    // The writer proof excludes -0. If its complete hull also fits signed
    // i32, ordinary signed consumers preserve every value without widening.
    const range = repOf(nm)?.range
    if (range && range[0] >= 0 && range[1] <= 2147483647) {
      updateRep(nm, { unsigned: undefined })
      continue
    }
    ;(result ||= new Set()).add(nm)
  }
  return result || EMPTY_SCAN_SET
}

/**
 * The captured bindings of `names` every definition of which, in `body` and in
 * the closures it makes, is an unsigned word: a literal in [0, 2^32), a `>>>`
 * result, a call of a function returning one. Such a cell holds the word (an
 * i32 cell read unsigned, ir/vars.js readVar): a bit reader's `cache = (cache |
 * b << n) >>> 0` and `cache >>>= k` keep no Number in memory between calls. A
 * binding declared without a value, stepped (`++`, `+=`) or destructured keeps
 * its f64 cell.
 */
export function uint32Cells(body, names) {
  const states = new Map()   // name → 1 every definition an unsigned word so far, 0 one is not
  const word = e => {
    if (typeof e === 'number') return Number.isInteger(e) && !Object.is(e, -0) && e >= 0 && e < 4294967296
    if (!Array.isArray(e)) return false
    if (e[0] == null) return word(e[1])
    if (e[0] === '(' || e[0] === ',') return word(e[e.length - 1])
    return e[0] === '>>>' || (e[0] === '()' && typeof e[1] === 'string' && ctx.funcs.map?.get(e[1])?.sig?.unsignedResult === true)
  }
  const def = (name, ok) => { if (names.has(name) && states.get(name) !== 0) states.set(name, ok ? 1 : 0) }
  const ban = n => { if (typeof n === 'string') def(n, false); else if (Array.isArray(n)) for (let i = 1; i < n.length; i++) ban(n[i]) }
  walkAst(body, { enter: n => {
    const op = n[0]
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < n.length; i++) {
        const d = n[i]
        if (typeof d === 'string') def(d, false)
        else if (Array.isArray(d) && d[0] === '=') { if (typeof d[1] === 'string') def(d[1], word(d[2])); else ban(d[1]) }
      }
    } else if (MUTATE_OPS.has(op)) {
      if (typeof n[1] === 'string') def(n[1], op === '=' && word(n[2]))
      else if (Array.isArray(n[1]) && (n[1][0] === '[' || n[1][0] === '{}')) ban(n[1])   // a pattern's targets
    }
  } })
  let out = null
  for (const [name, st] of states) if (st === 1) (out ??= new Set()).add(name)
  return out ?? EMPTY_SCAN_SET
}

/**
 * Narrow word locals to i32: a number every read of which re-applies ToInt32 or
 * ToUint32. Those conversions are idempotent (ECMA-262 7.1.6, 7.1.7) and agree
 * on the low word, so the word taken at the write is the word each read would
 * have taken from the number, whatever was written: an integer past 2^31 (a
 * hash seeded `2166136261`, stepped by Math.imul and `^`), a fraction, NaN.
 * narrowUint32 proves its locals by their WRITES and lets every read see the
 * magnitude; this proves them by their READS and needs no fact about a write
 * but its kind (`isNumber`: a string or an object converts by its own rules,
 * once per read).
 *
 * A read qualifies as a bitwise operand, a Math.imul/clz32 argument, the
 * implicit read of a bitwise compound assignment, or the value stored to an
 * integer element of modular width (`wordStore`), or a copy into another such
 * local. Copy chains and cycles share the proof; a rejected destination rejects
 * every name flowing into it. Anything that observes the
 * number keeps the f64: a return, a comparison, a truthiness test, an index
 * (`a[2 ** 32]` is no element), an arithmetic step, a float or clamped store, a
 * capture. One declaration only: a name declared twice is two bindings.
 */
const WORD_ASSIGN_OPS = new Set(['=', '&=', '|=', '^=', '<<=', '>>=', '>>>='])
const WORD_FNS = new Set(['math.imul', 'math.clz32'])
export function narrowWordLocals(body, locals, isNumber, wordStore) {
  let words = null, copies = null
  for (const [name, s] of scanBindingUses(body)) {
    const type = locals.get(name)
    if ((type !== 'f64' && type !== 'i32') || s[BINDING_USE_DECLS] !== 1 || s[BINDING_USE_INIT] === undefined || !isNumber(name)) continue
    let reads = 0
    for (const u of s[BINDING_USE_USES]) {
      const k = u[BINDING_USE_KIND]
      // (an assignment read as a number reads the number, which the word is not)
      if (k === USE.REASSIGN) { if (u[BINDING_USE_READ] === true) { reads = 0; break } continue }
      if (k === USE.BARE && typeof u[BINDING_USE_STORE] === 'string') {
        const target = u[BINDING_USE_STORE]
        let sources = copies?.get(target)
        if (!sources) (copies ||= new Map()).set(target, sources = [])
        sources.push(name)
        reads++
        continue
      }
      if (k !== USE.WORD && !(k === USE.CALL_ARG && WORD_FNS.has(u[BINDING_USE_CALLEE])) && !wordStore(u)) { reads = 0; break }
      reads++
    }
    if (reads) (words ||= new Set()).add(name)
  }
  if (!words) return EMPTY_SCAN_SET
  // The census records a write without its operator: a step or an arithmetic
  // compound reads the number it advances.
  walkAst(body, { enter: n => {
    if (n[0] === '=>') return false
    if (typeof n[1] === 'string' && MUTATE_OPS.has(n[0]) && !WORD_ASSIGN_OPS.has(n[0])) words.delete(n[1])
  } })
  if (copies) {
    const pending = []
    for (const target of copies.keys()) if (!words.has(target)) pending.push(target)
    while (pending.length) {
      const sources = copies.get(pending.pop())
      if (sources) for (const source of sources) if (words.delete(source)) pending.push(source)
    }
  }
  for (const name of words) {
    locals.set(name, 'i32')
    // A hull of the numbers written is no hull of their words.
    const r = repOf(name)?.range
    if (r && (r[0] < -2147483648 || r[1] > 2147483647)) updateRep(name, { range: undefined })
  }
  return words
}

// Arithmetic paths through which an index exposes its operand magnitudes.
// The index use supplies no range proof: checked accesses accept out-of-bounds
// keys, and wrapping such a key can turn a missing read into an in-bounds one.
const AFFINE_INDEX_OPS = new Set(['+', '-', '*', '<<', 'u-'])

// Word operators consume truncated operands; comparisons consume the original
// numeric magnitude. The walk distinguishes these two roots below.
const ESCAPE_SAFE_ROOT_OPS = new Set(['&', '|', '^', '~', '<<', '>>', '>>>', '<', '>', '<=', '>=', '==', '!=', '===', '!=='])

// Copies propagate their destination's demand. Arithmetic also reads the
// original Number: rounding beyond 2^53 changes even its eventual low word.
const ESCAPE_EDGE_OPS = new Set(['=', '+=', '-=', '*='])

// Compound-assignment sugar for a ToInt32-rooted binary op — `x ^= y` is
// exactly `x = x ^ y` (JS ToInt32-coerces both operands identically either
// way), the SAME root-op exemption ESCAPE_SAFE_ROOT_OPS already grants the
// expanded binary form (`x ^ y` walks both operands in 'idx' mode, never
// blaming either). Without this exemption these ops fall through to the
// generic value-mode walker (they're not affine, not `[]`, not a math-fn
// call, not in ESCAPE_EDGE_OPS), which walks BOTH node[1] (the target, a
// bare string) AND node[2] in 'value' mode — misreading the compound-
// assign's implicit self-read of the target as a bare escape and blaming it
// (`x ^= x << 7` in a sieve/PRNG-style bitwise kernel: `x` never compared,
// so blamed on every such statement, disqualifying an otherwise textbook
// ESCAPE_SAFE_ROOT_OPS var from i32 storage). Target skipped here
// for the identical reason ESCAPE_EDGE_OPS skips its target: a compound
// assign's self-read never independently reveals unsoundness (any true
// divergence needs a DIFFERENT, unguarded bare read elsewhere in the body,
// which the whole-body scan already catches). RHS gets 'idx' tolerance
// (behaviorally identical to 'edge' in this walk — see the mode checks
// below — chosen for the closer semantic match to the binary form).
const ESCAPE_ROOT_EDGE_OPS = new Set(['^=', '|=', '&=', '<<=', '>>=', '>>>='])

const escapeInRangeI32 = (node) => {
  const r = intExprRange(node)
  return r != null && r[0] >= -2147483648 && r[1] <= 2147483647
}

// Math.imul/Math.clz32: JS ToInt32-coerces every argument before computing
// (spec-defined, unconditionally — same "wrap IS the semantics" contract as
// the bitwise operators; the table's word rule for them, summary/num-range.js
// nrMath). Math.floor/ceil/round/trunc are
// deliberately EXCLUDED — those need the argument's ACTUAL magnitude
// (floor(NaN) is NaN, not 0), so a wrapped-i32 read there is NOT safe.
const INT_MATH_FNS_I32 = new Set(['imul', 'clz32'])
const mathFnName = (callee) =>
  typeof callee === 'string' && callee.startsWith('math.') ? callee.slice(5)
    : Array.isArray(callee) && callee[0] === '.' && callee[1] === 'Math' ? callee[2] : null

/** Names whose observed value needs its original Number magnitude. Integer
 *  storage is safe only with a closed i32 hull or when every use applies a
 *  word conversion. Comparisons observe magnitude too: being compared never
 *  proves a counter cannot overflow. Definition edges carry this demand back
 *  to their arithmetic sources; a closure's reads are among the body's. */
export function collectBareEscapes(body) {
  return bareEscapeScan(body, null).escaped()
}

/** One scan per body keeps definition edges scoped; observed module globals
 *  carry their magnitude demand across bodies. Explicitly wide globals cannot
 *  borrow a same-named local's range from the current overlay. */
export function collectGlobalBareEscapes(bodies, isGlobal, wide) {
  const scans = bodies.map(body => bareEscapeScan(body, wide))
  const out = new Set(), queue = []
  const take = (names) => { for (const name of names) if (isGlobal(name) && !out.has(name)) { out.add(name); queue.push(name) } }
  for (const scan of scans) take(scan.escaped())
  for (let i = 0; i < queue.length; i++) for (const scan of scans) take(scan.blame(queue[i]))
  return out
}

function bareEscapeScan(body, wide) {
  let escaped = null
  const edges = new Map(), queue = []
  let collecting = true, drained = 0
  const edge = (name, rhs) => {
    if (!collecting) return
    if (!edges.has(name)) edges.set(name, [])
    edges.get(name).push(rhs)
  }
  const escape = name => {
    if (escaped?.has(name)) return
    if (!wide?.has(name) && escapeInRangeI32(name)) return
    ;(escaped ||= new Set()).add(name)
    queue.push(name)
  }
  const walk = (node, mode) => {   // mode: 'idx' | 'cmp' | 'edge' | 'value' | 'stmt'
    // A closed binding hull can prove a bare use safe even under an operator
    // the range query cannot model, such as division. Otherwise value uses
    // propagate back through definitions; word conversions stop that demand.
    if (typeof node === 'string') { if (mode === 'value' || mode === 'cmp') escape(node); return }
    if (!Array.isArray(node)) return
    const op = node[0]
    // (a closure's reads are reads of what it captures, whenever it runs)
    if (op === '=>') { walk(node[2], isBlockBody(node[2]) ? 'stmt' : 'value'); return }
    if (op === ';' || ((op === '{}' || op === ',') && mode === 'stmt')) {
      for (let i = 1; i < node.length; i++) walk(node[i], 'stmt')
      return
    }
    if (op === 'if') { walk(node[1], 'value'); walk(node[2], 'stmt'); walk(node[3], 'stmt'); return }
    if (op === 'for') { walk(node[1], 'stmt'); walk(node[2], 'value'); walk(node[3], 'stmt'); walk(node[4], 'stmt'); return }
    if (op === 'while') { walk(node[1], 'value'); walk(node[2], 'stmt'); return }
    if (op === 'postfix') { walk(node[1], mode); return }
    if ((op === '++' || op === '--') && typeof node[1] === 'string') {
      escape(node[1])
      return
    }
    if (op === '[]' && !isLiteralStr(node[2])) { walk(node[1], 'value'); walk(node[2], 'value'); return }
    if (op === '=' && mode === 'stmt' && Array.isArray(node[1]) && node[1][0] === '[]' && typeof node[1][1] === 'string'
        && constIntExpr(node[1][2]) != null) {
      const target = node[1], aux = typedElemAux(typedCtorRawOf(target[1]))
      if (aux != null && (aux & 7) <= 5 && !(aux & (32 | 64))) {
        walk(target[1], 'value'); walk(target[2], 'idx'); walk(node[2], 'idx'); return
      }
    }
    if (op === '?:' && mode !== 'value') {
      walk(node[1], 'value'); walk(node[2], mode); walk(node[3], mode); return
    }
    if (ESCAPE_SAFE_ROOT_OPS.has(op)) {
      const sink = COMPARE_OPS.has(op) ? 'cmp' : 'idx'
      for (let i = 1; i < node.length; i++) walk(node[i], sink)
      return
    }
    if (op === '()' && INT_MATH_FNS_I32.has(mathFnName(node[1]))) { walk(node[2], 'idx'); return }
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') { edge(d[1], d[2]); walk(d[2], 'edge') }
        else walk(d, mode)
      }
      return
    }
    if (ESCAPE_EDGE_OPS.has(op) && typeof node[1] === 'string') {
      edge(node[1], node[2])
      // (an assignment's value is the number assigned, which the word kept of it is not: `a = b = k + 1`)
      if (op !== '=' || mode === 'value' || mode === 'cmp') escape(node[1])
      walk(node[2], op !== '=' ? 'value' : mode === 'stmt' ? 'edge' : mode)
      return
    }
    if (ESCAPE_ROOT_EDGE_OPS.has(op) && typeof node[1] === 'string') { walk(node[2], 'idx'); return }
    if ((mode === 'idx' || mode === 'cmp' || mode === 'edge') && (op === ',' || AFFINE_INDEX_OPS.has(op))) {
      for (let i = 1; i < node.length; i++) walk(node[i], op === ',' ? mode : 'value')
      return
    }
    // Fell out of an idx/edge-affine chain (or already in 'value' mode). A
    // bounded result excuses no operand: `a % 7` and `a < 0 ? 1 : 0` read a's
    // whole number, not its word.
    for (let i = 1; i < node.length; i++) walk(node[i], 'value')
  }
  // A value copied through locals still escapes from each arithmetic source.
  const drain = () => { for (; drained < queue.length; drained++) for (const rhs of edges.get(queue[drained]) || []) walk(rhs, 'value') }
  walk(body, 'stmt')
  collecting = false
  drain()
  return {
    escaped: () => escaped || EMPTY_SCAN_SET,
    // Blame `name` from outside this body; the names that newly escape here.
    blame: (name) => {
      if (!edges.has(name) || escaped?.has(name)) return EMPTY_SCAN_SET
      const from = queue.length
      ;(escaped ||= new Set()).add(name)
      queue.push(name)
      drain()
      return queue.slice(from + 1)
    },
  }
}

/** Whether `root` writes `name` outside the subtrees in `exclude`: a
 *  declaration's initializer is read, the declaration itself is no write. */
function writesOutsideLoop(root, exclude, name) {
  if (!Array.isArray(root) || exclude.has(root)) return false
  const op = root[0]
  if (MUTATE_OPS.has(op) && root[1] === name) return true
  if (op === 'let' || op === 'const') {
    for (let i = 1; i < root.length; i++) {
      const d = root[i]
      if (Array.isArray(d) && d[0] === '=' && d[2] != null && writesOutsideLoop(d[2], exclude, name)) return true
    }
    return false
  }
  for (let i = 1; i < root.length; i++) if (writesOutsideLoop(root[i], exclude, name)) return true
  return false
}

// Find an initializer on the lexical path to this loop, in the current
// enclosing iteration. A declaration inside a sibling branch does not dominate.
function dominatingLoopInit(root, loop, name) {
  const visit = (node, init) => {
    if (node === loop) return init ?? null
    if (!Array.isArray(node) || node[0] === '=>') return undefined
    const sequence = node[0] === ';' || node[0] === '{}'
    for (let i = 1; i < node.length; i++) {
      const child = node[i], found = visit(child, init)
      if (found !== undefined) return found
      if (sequence && Array.isArray(child) && (child[0] === 'let' || child[0] === 'const'))
        for (let k = 1; k < child.length; k++) {
          const d = child[k]
          if (Array.isArray(d) && d[0] === '=' && d[1] === name) init = d[2]
        }
    }
  }
  return visit(root, null) ?? null
}

// A name written inside any closure of `body` can change at any call: the
// names every outermost closure writes, gathered in one walk for a body the
// caller does not rewrite while it asks.
const closureAssignedNames = (body) => {
  const out = new Set()
  const visit = (n) => {
    if (!Array.isArray(n)) return
    if (n[0] === '=>') { collectAssignedNames(n, out); return }
    for (let i = 1; i < n.length; i++) visit(n[i])
  }
  visit(body)
  return out
}
// The census's queries of one body that no caller rewrites while it asks:
// which names a closure writes, and which hold their one initializer for good.
const bodyQueries = (body) => {
  let closures = null, assigned = null
  return {
    closureWrites: (name) => (closures ??= closureAssignedNames(body)).has(name),
    singleInitializer: (name) => scanBindingUses(body).get(name)?.[BINDING_USE_DECLS] === 1 && !(assigned ??= collectAssignedNames(body, new Set())).has(name),
  }
}

// More writes of `name` in an element counter's test than its read's own step.
const writesBeside = (cond, name) => {
  let writes = 0
  walkAst(cond, { enter: n => { if (n[1] === name && MUTATE_OPS.has(n[0])) writes++ } })
  return writes !== 1
}

/** A countdown that is the right arm of a `||` or `&&` test (a do-while's flag
 *  loop, `while (F || --i)`), the one write of a counter declared once: the
 *  interval proof refines no arm of `||`, so its hull is stamped here. From a
 *  start of at least 1 a prefix step ends at 0; from 0 a postfix one at -1. */
export function stampCountdowns(body) {
  const { closureWrites } = bodyQueries(body)
  const regions = [body], loops = new Set(['for', 'while', 'do'])
  walkAst(body, { enter: node => {
    if (node[0] === '=>') return false
    if (!loops.has(node[0])) return
    const op = node[0], condition = node[op === 'for' || op === 'do' ? 2 : 1], loopBody = node[op === 'for' ? 4 : op === 'do' ? 1 : 2]
    if (Array.isArray(condition) && (condition[0] === '||' || condition[0] === '&&')) {
      const cond = condition[2], post = Array.isArray(cond) && cond[0] === 'postfix'
      const dec = post ? cond[1] : cond, name = Array.isArray(dec) && dec[0] === '--' ? dec[1] : null
      const binding = typeof name === 'string' ? scanBindingUses(body).get(name) : null
      if (binding?.[BINDING_USE_DECLS] === 1 && !repOf(name)?.range) {
        const init = op === 'for' ? counterInit(node[1], name) : dominatingLoopInit(regions[regions.length - 1], node, name)
        const r = init != null && binding[BINDING_USE_INIT] === init && !isReassigned(condition[1], name) && !isReassigned(loopBody, name) &&
          !(op === 'for' && isReassigned(node[3], name)) && !closureWrites(name) && !writesOutsideLoop(body, new Set([node]), name) ? intExprRange(init) : null
        if (r && Number.isInteger(r[0]) && Number.isInteger(r[1]) && !Object.is(r[0], -0) && r[0] >= (post ? 0 : 1) && r[1] <= 2147483647)
          updateRep(name, { range: [post ? -1 : 0, r[1]] })
      }
    }
    regions.push(loopBody)
  }, exit: node => { if (loops.has(node[0])) regions.pop() } })
}

/** A counter a `for` declares and only its step moves holds its guard's test
 *  range wherever it is visible: the initial value, then a body value one step
 *  on. Stamped before the body is typed, so its declarations see the bound. */
export function stampLoopCounterRanges(body) {
  let decls = null
  const { closureWrites, singleInitializer } = bodyQueries(body)
  walkAst(body, { enter: node => {
    if (node[0] === '=>') return false   // a closure's loops are typed with its own body
    if (node[0] !== 'for' || node.length !== 5) return
    const [, init, cond, step, loopBody] = node
    const exit = guardCounterName(cond) ? null : elementCounter(cond, step)
    // (a counter of any test its step alone moves: a store each round may bound it, static.js storeCounterTop)
    const name = exit ? exit.name : guardCounterName(cond) ?? (Array.isArray(step) && typeof step[1] === 'string' && unitStep(step, step[1]) ? step[1] : null)
    if (!name) return
    // declared by this loop's own `let`: scoped to the loop, so no later write;
    // or declared once ahead of it, every write of it the loop's step (a
    // version's copy declares its counter before the loop, compile/plan/integral-loops.js)
    const lets = Array.isArray(init) && init[0] === ';' ? init.slice(1) : [init]
    const own = lets.some(d => Array.isArray(d) && d[0] === 'let' &&
        d.some(x => x === name || Array.isArray(x) && x[0] === '=' && x[1] === name))
    if (!decls) {
      decls = new Map()
      walkAst(body, { enter: n => {
        if (n[0] !== 'let' && n[0] !== 'const') return
        for (let i = 1; i < n.length; i++) {
          const d = n[i], id = typeof d === 'string' ? d : Array.isArray(d) && d[0] === '=' ? d[1] : null
          if (typeof id === 'string') decls.set(id, (decls.get(id) ?? 0) + 1)
        }
      } })
    }
    // (an element counter's one write in its test is the read's own step)
    if (decls.get(name) !== 1 || isReassigned(loopBody, name) || (exit?.post ? writesBeside(cond, name) : isReassigned(cond, name)) || closureWrites(name)) return
    const entry = own ? null : !isReassigned(init, name) && !writesOutsideLoop(body, new Set([node]), name) ? dominatingLoopInit(body, node, name) : null
    if (!own && entry == null) return
    const rangeOf = e => intExprRange(e, n => {
      const binding = scanBindingUses(body).get(n)
      return singleInitializer(n) ? intExprRange(binding[BINDING_USE_INIT]) : null
    })
    if (exit) {
      // From its start the counter only rises, to the element bound at most; the
      // receiver the loop never rebinds keeps the kind that bounds it.
      if (isReassigned(loopBody, exit.recv) || isReassigned(cond, exit.recv) || step != null && isReassigned(step, exit.recv) || closureWrites(exit.recv)) return
      const start = own ? counterInit(init, name) : entry
      const r = start != null ? rangeOf(start) : null
      if (!r || !Number.isInteger(r[0]) || !Number.isInteger(r[1]) || Object.is(r[0], -0) || r[0] < -2147483648) return
      // (a start past every element fails the first test; the read's own step still takes it one on)
      const hi = Math.max(exit.post ? r[1] + 1 : r[1], exit.top)
      if (hi > 2147483647) return
      updateRep(name, { range: [r[0], hi] })
      return
    }
    const range = forCounterBounds(own ? init : ['let', ['=', name, entry]], cond, step, name, rangeOf, loopBody)
    // A store at a rising index each round bounds the counter however far its
    // test reaches (static.js storeCounterTop): from its start, up to the top.
    // (the loop's facts' one move of the counter, its step alone or beside another counter's: `lo++, hi--`)
    const move = counterMove(step, loopBody, name)
    const startAt = move?.sign === 1 && move.by === 1 ? own ? counterInit(init, name) : entry : null
    const start = startAt != null ? rangeOf(startAt) : null
    const top = start && Number.isInteger(start[0]) && Number.isInteger(start[1]) && !Object.is(start[0], -0)
      ? storeCounterTop(loopBody, name, start[1]) : null
    const stored = top == null ? null : [start[0], Math.max(start[1], top)]
    const test = range && stored ? [Math.max(range.test[0], stored[0]), Math.min(range.test[1], stored[1])] : range?.test ?? stored
    if (!test || test[0] < -2147483648 || test[1] > 2147483647) return
    updateRep(name, { range: test })
    // A counter the loop takes down that its test holds above this one (`lo < hi`
    // under `lo++, hi--`): at most its own start; in the body above the least this
    // one is, and one step below that after the body's last step, or its start where
    // the loop runs none (the loop's facts' move of it, static.js counterMove).
    const closing = Array.isArray(cond) && (cond[0] === '<' || cond[0] === '<=') && cond[1] === name && typeof cond[2] === 'string' ? cond[2] : null
    if (closing && closing !== name && decls.get(closing) === 1 && !closureWrites(closing) && lets.some(d => Array.isArray(d) && d[0] === 'let' && d.some(x => Array.isArray(x) && x[0] === '=' && x[1] === closing))) {
      const down = counterMove(step, loopBody, closing), from = down?.sign === -1 ? counterInit(init, closing) : null
      const top = from != null ? rangeOf(from) : null
      const low = top && Math.min(top[0], test[0] + (cond[0] === '<' ? 1 : 0) - down.by)
      if (top && Number.isInteger(low) && Number.isInteger(top[1]) && low >= -2147483648 && top[1] <= 2147483647) updateRep(closing, { range: [low, top[1]] })
    }
    if (!range || range.test[0] < -2147483648 || range.test[1] > 2147483647) return
    // Other loop-local counters move at the same bounded number of step
    // evaluations. Bound both directions separately, including the final
    // update: an index's body-only hull cannot authorize its stored width.
    if (!range.step || range.step <= 0) return
    const trips = Math.floor((range[1] - range[0]) / range.step) + 1
    for (const decl of lets) if (Array.isArray(decl) && decl[0] === 'let') for (let i = 1; i < decl.length; i++) {
      const d = decl[i], other = Array.isArray(d) && d[0] === '=' ? d[1] : null
      if (typeof other !== 'string' || other === name || decls.get(other) !== 1 ||
          isReassigned(loopBody, other) || isReassigned(cond, other) || closureWrites(other)) continue
      const entry = counterInit(init, other), start = entry != null ? rangeOf(entry) : null
      const delta = start && collectStepRange(step, other, rangeOf)
      if (!delta || !Number.isInteger(start[0]) || !Number.isInteger(start[1]) ||
          !Number.isInteger(delta.P) || !Number.isInteger(delta.N)) continue
      const lo = start[0] - trips * delta.N, hi = start[1] + trips * delta.P
      if (Number.isInteger(lo) && Number.isInteger(hi) && lo >= -2147483648 && hi <= 2147483647)
        updateRep(other, { range: [lo, hi] })
    }
  } })
  stampStoreCursors(body)
}

/** A cursor every write of which steps it by one with an element store into a
 *  plain array at the index it held: as the store's index (`out[dst++] = v`,
 *  `out[++k] = v`), or as a statement after a store at it in the same sequence,
 *  nothing writing it between (`out[k] = v; k++`, a loop copy's word
 *  `k = (k + 1) | 0`). Each step goes with a store at the index one past the
 *  last one's, and a store past every length an array reaches throws
 *  (static.js storeCounterTop), so from its start the cursor rises only while
 *  those stores complete, to the top of the lengths or one past its start's
 *  largest, one more while the store at the last evaluates its value. A local
 *  declared once, its start of integer hull (a word's within the word, where
 *  its step wraps), no closure naming it, and no `try` around a store of it in
 *  the body: a throw from one leaves the function, the cursor with it. A write
 *  a copy of a loop lands (plan/common.js landing) is its loop as written's,
 *  where that loop stands in the body and the walk reads its writes; and a
 *  start may be another cursor's value (a copy's word, `kint = k | 0`), its
 *  hull stamped first. */
function stampStoreCursors(body) {
  const steps = new Set(), names = new Set(), bad = new Set(), worded = new Set(), loops = new Set(), landings = []
  let guarded = 0
  // a store statement into a plain array at a bare name its value leaves alone: that name
  const storedAt = (s) => {
    const lhs = Array.isArray(s) && s[0] === '=' && s.length === 3 ? s[1] : null
    return !guarded && Array.isArray(lhs) && lhs[0] === '[]' && lhs.length === 3 && typeof lhs[2] === 'string' &&
      !isReassigned(s[2], lhs[2]) && arrayKindOf(lhs[1]) ? lhs[2] : null
  }
  const stepOf = (s) => { const n = Array.isArray(s) && s[0] === 'postfix' ? s[1] : s; return Array.isArray(n) && n[0] === '++' && n.length === 2 && typeof n[1] === 'string' ? n : null }
  // (a statement's step: by one, or a loop copy's word by one, `k = (k + 1) | 0`, static.js unitIncVar)
  const statementStep = (s) => stepOf(s) ?? (Array.isArray(s) && s[0] === '=' && unitIncVar(s) != null ? s : null)
  const visit = (n) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === '=>') return
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < n.length; i++) { const d = n[i]; if (Array.isArray(d) && d[0] === '=') visit(d[2]) }
      return
    }
    if (op === ';') {
      // (the names a store of this sequence left at their index, nothing having written them since)
      let held = null
      for (let i = 1; i < n.length; i++) {
        const s = n[i], step = statementStep(s)
        if (step && held?.has(step[1])) { steps.add(step); names.add(step[1]); if (step[0] === '=') worded.add(step[1]) }
        if (held) for (const x of held) if (isReassigned(s, x)) held.delete(x)
        const at = storedAt(s)
        if (at != null) (held ??= new Set()).add(at)
      }
    }
    const lhs = op === '=' && n.length === 3 ? n[1] : null
    if (!guarded && Array.isArray(lhs) && lhs[0] === '[]' && lhs.length === 3) {
      const step = stepOf(lhs[2])
      if (step && arrayKindOf(lhs[1])) { steps.add(step); names.add(step[1]) }
    }
    if (MUTATE_OPS.has(op) && typeof n[1] === 'string' && !steps.has(n)) { if (n.landing) landings.push(n); else bad.add(n[1]) }
    if (op === 'for' || op === 'while') loops.add(n)
    const tried = op === 'try' || op === 'catch' || op === 'finally'
    if (tried) guarded++
    for (let i = 1; i < n.length; i++) visit(n[i])
    if (tried) guarded--
  }
  visit(body)
  if (!names.size) return
  // (a landing is the writes of its loop as written, which the walk read where it stands in the body)
  for (const n of landings) if (!loops.has(n.landing)) bad.add(n[1])
  const { closureWrites } = bodyQueries(body)
  const uses = scanBindingUses(body)
  // (a start of a cursor's own value, a loop copy's word declared from it: its hull once stamped, so again till none is new)
  const todo = [...names].filter(name => !bad.has(name) && uses.get(name)?.[BINDING_USE_DECLS] === 1 && !ctx.scope.globals?.has(name) && !closureWrites(name))
  for (let stamped = true; stamped;) {
    stamped = false
    for (let i = 0; i < todo.length; i++) {
      const name = todo[i], r = name == null ? null : intExprRange(uses.get(name)[BINDING_USE_INIT])
      if (!r || !Number.isInteger(r[0]) || !Number.isInteger(r[1]) || Object.is(r[0], -0) || r[1] > I32_MAX - 1 || worded.has(name) && r[0] < I32_MIN) continue
      const own = repOf(name)?.range, hull = [r[0], Math.max(r[1] + 1, ARRAY_LENGTH_TOP + 1)]
      updateRep(name, { range: own ? [Math.max(own[0], hull[0]), Math.min(own[1], hull[1])] : hull })
      todo[i] = null; stamped = true
    }
  }
}

const isDynamicIndexNode = n => n[0] === '[]' && !isLiteralStr(n[2])
/** Index locals whose complete value hull already proves signed i32 storage.
 *  An affine expression or a small downstream index cannot bound its feeders.
 *  The canonical range authority includes all writes; unknown hulls stay f64. */
export function collectI32SafeIndexVars(body, locals) {
  if (!some(body, isDynamicIndexNode)) return EMPTY_SCAN_SET
  let safe
  const add = node => {
    if (typeof node === 'string') {
      if (!escapeInRangeI32(node)) return
      ;(safe ||= new Set()).add(node)
      if (locals.get(node) === 'f64' && !ctx.func.boxed?.has(node)) locals.set(node, 'i32')
    } else if (Array.isArray(node) && AFFINE_INDEX_OPS.has(node[0]))
      for (let i = 1; i < node.length; i++) add(node[i])
  }
  walkAst(body, { enter: node => {
    if (isDynamicIndexNode(node)) add(node[2])
    if (node[0] === '=>') return false
  } })
  return safe || EMPTY_SCAN_SET
}

/**
 * Locals that affinely feed an *f64-typed* array index (e.g. `mem[i*w + x]` with
 * an f64 stride/global `w`). The access truncs the byte offset regardless, so
 * keeping such a counter i32 buys no trunc savings and ADDS a per-iteration
 * compare-convert — a net loss (the game-of-life regression). These are excluded
 * from the integer-counter i32-keep in analyzeBody's widenPass, so they widen to
 * f64 as before. (A counter used only in arithmetic — no f64 index — is NOT here,
 * so it stays i32, where the i32 body + increment is the real win.)
 */
export function collectF64StridedIndexVars(body, locals) {
  if (!some(body, isDynamicIndexNode)) return EMPTY_SCAN_SET
  let set = null
  const addAffine = (node) => {
    if (typeof node === 'string') { (set ||= new Set()).add(node); return }
    if (Array.isArray(node) && AFFINE_INDEX_OPS.has(node[0])) for (let i = 1; i < node.length; i++) addAffine(node[i])
  }
  walkAst(body, { enter: node => {
    if (node[0] === '[]' && !isLiteralStr(node[2]) && exprType(node[2], locals) === 'f64') addAffine(node[2])
    if (node[0] === '=>') return false
  } })
  return set || EMPTY_SCAN_SET
}

/**
 * Accumulators a loop feeds from f64 cells read as words: `s += idx[i]` over a plain
 * array whose Numbers are integers of one word (summary wordReadRange, by `wordRead`).
 * Held as a word, the accumulator makes every round convert its cell; held as a float it
 * adds the cell as loaded, and the sum lifts to float lanes four accumulators to the
 * round: over 256 cells the integer form ran at 36 ns where a float sum of the same
 * cells ran at 16. The value is the same Number either way (a word's sum the range
 * proof bounds is exact in an f64).
 * A local is one where every write past its declaration is `s += E` or `s -= E` (as
 * `s = s + E` arrives too, src/normalize.js) with E such a read at a counter or a constant
 * from it (`c[i]`, `c[i + 1]`, `c[i - 1]`: a name a step by one writes), and every other
 * mention of it stands outside every loop: a read in a loop may be an index or a word
 * operand, which the float would then convert each round.
 * Those are the forms of sum the lanes take, and the float pays nowhere else: where the
 * loop stays a cell to the round, a float sum's round waits on the one before it and a
 * word's does not. Raw exports over 256 cells, the word and then the float: a counter
 * stepped by two 38 ns and 40, a cell at a computed index (`b[idx[i] & 255]`) 144 and 182
 * through the host's wrapper, and before the lanes took them `s -= c[i]` 77 and 86,
 * `c[i - 1]` 80 and 87. A form the lanes learn to take is a form to add here. (A sum of
 * this form the lanes still refuse, under a condition or beside an early exit, ran the
 * same either way: 81 and 82, 88 and 89.)
 */
const SUM_LOOPS = new Set(['for', 'while', 'do', 'for-in', 'for-of'])
export function collectCellSums(body, locals, wordRead) {
  let sums = null   // name → the cell reads it accumulates, or false once anything else writes it or reads it in a loop
  const bar = (name) => { if (locals.get(name) === 'i32') (sums ||= new Map()).set(name, false) }
  // the counters: names a step by one writes (`i++`, `i--`, and `i += 1`, which arrives as `++i`)
  const stepped = new Set()
  walkAst(body, { enter: n => { if ((n[0] === '++' || n[0] === '--') && typeof n[1] === 'string') stepped.add(n[1]) } })
  const counter = (k) => typeof k === 'string' && stepped.has(k)
  const atCounter = (cell) => counter(cell[2]) || Array.isArray(cell[2]) && (cell[2][0] === '+' || cell[2][0] === '-') && counter(cell[2][1])
    && Array.isArray(cell[2][2]) && cell[2][2][0] == null
  const walk = (n, loops) => {
    if (typeof n === 'string') { if (loops) bar(n); return }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    if (n[0] === 'let' || n[0] === 'const') {
      for (let i = 1; i < n.length; i++) { const d = n[i]; if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') walk(d[2], loops); else walk(d, loops) }
      return
    }
    if (MUTATE_OPS.has(n[0]) && typeof n[1] === 'string') {
      const name = n[1], cell = n[0] === '+=' || n[0] === '-=' ? n[2] : null
      if (cell != null && locals.get(name) === 'i32' && sums?.get(name) !== false && wordRead(cell) && atCounter(cell)) {
        const count = (sums ||= new Map()).get(name) ?? 0
        sums.set(name, count + 1)
        walk(cell, loops)   // (the read's own index: the accumulator there is a read in the loop)
        return
      }
      bar(name)
      for (let i = 2; i < n.length; i++) walk(n[i], loops)
      return
    }
    const inner = SUM_LOOPS.has(n[0]) ? loops + 1 : loops
    for (let i = 1; i < n.length; i++) walk(n[i], inner)
  }
  walk(body, 0)
  if (!sums) return EMPTY_SCAN_SET
  let out = null
  for (const [name, count] of sums) if (count) (out ||= new Set()).add(name)
  return out || EMPTY_SCAN_SET
}

// A local every read of which consumes a Number — an arithmetic or bitwise
// operand, a relational comparison, a Math argument, a typed element's stored
// value, or a `?:` arm in such a place — never shows its NaN payload as a box:
// what arithmetic makes of it is canonicalized where it reaches generic storage.
// Its writes need no canonical NaN (sentinels.js numberCarrierIR).
const NUMERIC_READ_OPS = new Set(['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>', '~', 'u-', 'u+', '<', '<=', '>', '>='])
const numericOnly = new WeakMap()
export function numericOnlyNames(body, view) {
  if (body == null || typeof body !== 'object') return null
  let names = numericOnly.get(body)
  if (names) return names
  const ok = new Map()
  const see = (name, numeric) => { if (ok.get(name) !== false) ok.set(name, numeric) }
  const walk = (n, numeric) => {
    if (typeof n === 'string') { see(n, numeric); return }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    const op = n[0]
    if (op === '=>') { walkAst(n, { enter: (c) => { for (let i = 1; i < c.length; i++) if (typeof c[i] === 'string') see(c[i], false) } }); return }
    if (NUMERIC_READ_OPS.has(op)) { for (let i = 1; i < n.length; i++) walk(n[i], true); return }
    if (op === '?:' && n.length === 4) { walk(n[1], false); walk(n[2], numeric); walk(n[3], numeric); return }
    if (op === '()' && typeof n[1] === 'string' && n[1].startsWith('math.')) {
      const args = n[2] == null ? [] : Array.isArray(n[2]) && n[2][0] === ',' ? n[2].slice(1) : [n[2]]
      for (const a of args) walk(a, true)
      return
    }
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < n.length; i++) { const d = n[i]; if (Array.isArray(d) && d[0] === '=') { if (typeof d[1] !== 'string') walk(d[1], false); walk(d[2], false) } }
      return
    }
    if (op === '=' && typeof n[1] === 'string') { walk(n[2], false); return }
    if (op === '=' && Array.isArray(n[1]) && n[1][0] === '[]') {
      const k = view?.kindOfExpr(n[1][1])
      walk(n[1], false)
      walk(n[2], k != null && tagOf(k) === K.TYPED && !hasTag(k, K.NULLISH) && !hasTag(k, K.ABSENT) && typedElemKind(k) === NUMBER)
      return
    }
    for (let i = 1; i < n.length; i++) walk(n[i], false)
  }
  walk(body, false)
  names = new Set()
  for (const [name, numeric] of ok) if (numeric) names.add(name)
  numericOnly.set(body, names)
  return names
}
