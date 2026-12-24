import { MUTATE_OPS, isFuncRef, isLiteralStr, collectAllBoundNames, walkAst, ACCESSOR_GET, ACCESSOR_SET } from '../ast.js'
import { staticObjectProps } from '../static.js'
import { isExported } from './func-exports.js'
import { classMemberTargets, classFunctionsOf } from './emit/class-dispatch.js'
import { usesIn } from '../member-uses.js'
import { frameRoots } from '../function.js'
import { propFunctionOf, linkedBase, linkedClasses, escapeOverLinks } from './analyze/func-namespaces.js'

// ProgramIndex member-target family (.work/archive/v1-architecture-campaign.md finish-order item 1).
// This is the canonical, frozen, same-module resolver for a `.`-member call's
// callee: a fact computed
// ONCE from the parsed program, before any analysis consumer, never mutated
// afterward. Every existing callee-resolution site treats a bare-name call
// (`f(x)`) as fully resolved via `ctx.funcs.map.get('f')` — trivial, since
// the callee IS the name. A `.`-member call (`ns.parse(x)`) has no such
// mechanism anywhere in the compiler: every provenance walker in
// representation-plan.js gates its direct-callee branch on
// `typeof node[1] === 'string'` exclusively, so a real, same-module, user-
// defined function reached through an object property is invisible to
// analysis even though emission's dynamic dispatch calls it correctly at
// the VALUE level (Shape #8, test/data.js "ns.parse" pin, .work/archive/phase-c-
// unification.md's Shape #8 section). This module closes that gap with one
// general proof, not a name-specific guess:
//
//   For a bare module-level name OBJ bound to a value that is never (a)
//   reassigned as a whole, (b) read in a value position anywhere
//   (programFacts.nameEscapes — passed as an argument, returned, aliased,
//   exported…), (c) written through a computed key anywhere
//   (programFacts.dynWriteVars), or (d) shadowed by a parameter/local of the
//   same name in ANY function in the program (collectAllBoundNames, the
//   same shadow-bail discipline program-facts.js's own
//   observeNestedDictMapWrites already uses) — every static write to
//   OBJ.PROP (a `.`-assignment, a literal-string `[]`-assignment, or an
//   inline object-literal property) is enumerable and exhaustive. If every
//   one of those writes assigns the SAME same-module named function, that
//   function is OBJ.PROP's proven, sole call target; any other write shape
//   (a non-function value, a compound/`++`/`--` mutation, or two DIFFERING
//   function values) poisons that property back to unresolved — never
//   guessed, matching every other producer in this file's family
//   (paramBigintOnly/paramNeverBool in representation-plan.js) that goes
//   sticky-impure on the first disagreement rather than picking a side.
//
// Deliberately narrower than a general points-to analysis: property writes
// are collected ONLY at true module top level (this walk never descends
// into `=>`, exactly like collectDispatchTableClosures' own scope in
// representation-plan.js) — a namespace object populated from inside a
// function body is left unresolved rather than reasoned about, since that
// would need the same escape/aliasing proof this file already applies to
// the RECEIVER extended to every intermediate call boundary too. Missing a
// resolution only forfeits the optimization/precision this index enables;
// it can never fabricate a wrong one — every consumer's existing runtime-
// dispatch/no-claim fallback is unchanged for anything this index declines
// to resolve.
//
// Second source, same discipline: a LIFTED function-property (prepare's own
// `fn.prop = arrow` → top-level `fn$prop` rule, src/prepare/index.js's `'='`
// handler — watr's real `i64.parse = n => {...}` onto the named function
// `i64`, not Shape #8's object-literal `ns.parse`). That rule rewrites the
// write to `fn.prop = fn$prop` (a bare-name RHS, in principle exactly the
// shape `collectMemberWrites`/`foldWrite` above already fold) — so for a
// FUNCTION receiver, the write is often visible to the census same as any
// object-literal one (`flattenFuncNamespaces`, plan/scope.js, drops it
// outright only when the property is NEVER read as a value anywhere — see
// that pass's own doc; when it survives, `foldWrite` resolves it exactly as
// written, no different from Shape #8). What actually blocks it is
// `safeReceiver`'s `nameEscapes` term: program-facts.js's whole-program
// `nameEscapes` set has NO exemption for a call's own callee position
// (`ESCAPE_SKIP` has no `'()'` entry — ordinary calls mark their callee
// "escaped" right alongside a true value-read, "sound direction: over-
// marking loses a fold"). A same-module function that is EVER called
// directly by name anywhere — watr's `i64` is, from `encode.i64(...)`
// flattened to a bare `m1_encode$i64(...)` call elsewhere in the very same
// program — ends up in `nameEscapes` regardless of whether it ever truly
// aliases. That coarseness is the right trade-off for `nameEscapes`' many
// other whole-program consumers; it is simply the wrong question for THIS
// file's narrower one. `collectValueEscapes` below answers the question
// this file actually needs for a function-declaration receiver: does the
// name ever appear anywhere OTHER than a call's own callee or a `.`/`?.`
// receiver — the two positions that read it without ever copying it
// into a second binding a write could later reach through — or the receiver
// of a computed call (`f[k](…)`), whose targets the computed-call census
// names. If not, every occurrence in the whole program is accounted for, and
// a `.`-property read off it is exactly as safe to resolve as the
// object-literal case. A computed read that is no call's callee hands a
// member out as a value: its receiver escapes.
//
// A function receiver's property is not resolved off that census, though:
// it sees top-level writes alone, never a store from a function body,
// through an alias, a parameter or a computed key, nor a computed delete. The
// summary's census of a function's own properties sees every one, and
// `resolveMemberSourceId` resolves a function's property to the one named
// function it finds there (`propFunctionOf`, compile/analyze/func-
// namespaces.js), decided once per compile: the answer the namespace
// flattening and the emitter's direct calls (`tryFnPropCall`) read too, a
// definition the flattening dropped included.
//
// Nested extension: `root.inner.method()` resolves through the same index when
// every intermediate object is a closed module-level object literal and remains
// unshadowed, unreassigned, free of computed writes, and confined to receiver
// position. Any alias/value escape or conflicting write poisons the nested path.
// This is still a finite static proof, not general points-to analysis.

const POISON = Symbol('program-index member poison')

/** Whole-program set of names ever bound as a function parameter or a
 *  local `let`/`const`/`var` anywhere (any nesting depth, any function) —
 *  a module-level candidate in that set could refer to a DIFFERENT value
 *  at some call site (shadowed), so it is excluded from the index
 *  entirely, program-wide, rather than risk misattributing a local's
 *  property write/read to the unrelated module global of the same name.
 *  Over-marking (excluding a name nothing actually shadows) only forfeits
 *  a resolution; under-marking would be unsound — collectAllBoundNames is
 *  already the established shadow-bail primitive for exactly this
 *  question (program-facts.js's observeNestedDictMapWrites, dyn-keys.js). */
// collectAllBoundNames is position-insensitive over whatever subtree it is
// given (ast.js's own doc: "ANY name it returns for this arrow's whole
// subtree is treated as shadowed everywhere in it") — calling it directly on
// `ast`/a moduleInit would therefore also net THEIR OWN top-level `let`/
// `const` declarations (the very module-global candidates this index exists
// to resolve, not shadows of them). At true module scope this walk instead
// only delegates to collectAllBoundNames once it reaches a closure boundary
// (`=>`), so it captures exactly the NESTED bindings that could shadow a
// module global — a function/closure body is always a new scope relative to
// the module, so it is safe (and necessary) to hand the whole subtree,
// unrestricted, straight to collectAllBoundNames from there.
function collectNestedBoundNames(root, out) {
  walkAst(root, { enter: node => {
    if (node[0] === '=>') { collectAllBoundNames(node, out); return false }
  } })
}

function collectShadowedNames(ast, moduleInits, funcsList) {
  const out = new Set()
  collectNestedBoundNames(ast, out)
  if (moduleInits) for (const init of moduleInits) collectNestedBoundNames(init, out)
  for (const func of funcsList) {
    if (func.sig?.params) for (const p of func.sig.params) out.add(p.name)
    if (func.body) collectAllBoundNames(func.body, out)
  }
  return out
}

/** Whole-program set of names that appear anywhere OTHER than a call's own
 *  callee slot, a `.`/`?.` receiver slot or the receiver of a computed read
 *  that is itself a call's callee (`f[k](…)`) — see this file's header for
 *  why `programFacts.nameEscapes` (which marks a call's callee too) is the
 *  wrong instrument for a function-declaration receiver specifically. Walks
 *  everywhere `collectShadowedNames` does (module top level, moduleInits,
 *  every function body — a value can escape from any of them), with no
 *  `=>`-boundary stop: unlike shadow/write census above, an escape three
 *  closures deep is exactly as disqualifying as one at module top level.
 *
 *  `safe` propagates a callee/receiver position THROUGH the ops that merely
 *  forward one of their own operand's value untouched (`?:`, `&&`/`||`/`??`,
 *  the comma operator) — a namespace-qualified call `encode[t].parse(...)`
 *  lowers a computed read on a known-shape namespace into exactly this
 *  ternary-of-equality-checks shape (`t === 'i64' ? m1_encode$i64 : t ===
 *  'f32' ? …`, watr's real `compile.js` v128const), and each branch is
 *  every bit as much "the `.`-receiver of a safe read" as a bare receiver
 *  would be — losing that context at the ternary boundary would call a
 *  namespace member's own encoder function an escape merely for being
 *  reached through a runtime-selected branch instead of a fixed name.
 *
 *  A derived class's link to its base (analyze/func-namespaces.js
 *  `linkedBase`) is no value use of either; it is filed in `links` (class →
 *  base), and a base escapes where a class linked to it is a value or the
 *  receiver of a computed call, up the chain (`escapeOverLinks`). */
function collectValueEscapes(ast, moduleInits, funcsList, links) {
  const out = new Set(), keyed = new Set()
  const walk = (node, safe = false) => {
    if (typeof node === 'string') { if (!safe) out.add(node); return }
    if (!Array.isArray(node)) return
    const op = node[0]
    if (op === 'import' || op === 'export') return
    // a derived class's link to its base (analyze/func-namespaces.js linkedBase): neither escapes by it
    const base = linkedBase(node)
    if (base) { links.set(node[1][1], base); return }
    if (op === '.' || op === '?.') { walk(node[1], true); return } // receiver reads without exposing it; prop name is never a value
    if (op === '()') { // the callee position is safe; every other slot is an ordinary value position
      // A computed read standing as the callee reads its receiver the same way: the
      // computed-call census (`resolveComputedSourceIds`) names the table's members as the
      // call's targets. Anywhere else (`const m = f[k]`, `typeof f[k]`, `f[k]?.(…)`,
      // `f[k].call(…)`) it hands a member out as a value no census names, and its receiver
      // escapes with it, through the walk of every operand below.
      const callee = node[1]
      if (Array.isArray(callee) && callee[0] === '[]') {
        if (typeof callee[1] === 'string') keyed.add(callee[1])
        walk(callee[1], true); for (let i = 2; i < callee.length; i++) walk(callee[i], false)
      }
      else walk(callee, true)
      for (let i = 2; i < node.length; i++) walk(node[i], false)
      return
    }
    if (op === '?:') { walk(node[1], false); walk(node[2], safe); walk(node[3], safe); return }
    if (op === '&&' || op === '||' || op === '??') { walk(node[1], false); walk(node[2], safe); return }
    if (op === ',') {
      for (let i = 1; i < node.length - 1; i++) walk(node[i], false)
      walk(node[node.length - 1], safe)
      return
    }
    for (let i = 1; i < node.length; i++) walk(node[i], false)
  }
  walk(ast)
  if (moduleInits) for (const init of moduleInits) walk(init)
  for (const func of funcsList) if (func.body) walk(func.body)
  // A base's table is read through a value where a class linked to it is, and
  // by a key where it is: a computed call names the class's own members alone.
  const bases = new Set()
  for (const [d, b] of links) if (out.has(d) || keyed.has(d)) bases.add(b)
  for (const name of escapeOverLinks(bases, links)) out.add(name)
  return out
}

/** Fold one observed write's value into `table.get(name).get(prop)`. Two
 *  shapes resolve: a same-module named-function reference (`fn`, a
 *  `ctx.funcs.list` entry, converted to a numeric ID before publication),
 *  or an inline arrow literal (the node itself, which has no named-function
 *  identity and remains an AST value in `resolveComputedSourceIds`), NOT a
 *  `ctx.funcs.list` entry, since prepare.js never lifts an object-literal
 *  property's arrow into one — verified empirically, not assumed: a
 *  property value is either a bare name in `funcsNames` or it stays a
 *  plain `=>` AST node all the way through this file). Anything else (a
 *  non-function value, or a `++`/compound mutation whose "value" isn't a
 *  single reference at all) poisons the slot. A SECOND, DIFFERENT
 *  reference (function OR a different arrow node) also poisons — sticky,
 *  meet-style, matching param-reps.js's mergeParamFact/paramBigintOnly's
 *  own "disagreement → permanently unresolved" rule. Discriminating the
 *  two resolved shapes needs no tag: a named function is a numeric ID, while
 *  an arrow node is `['=>', params, body]`. `Array.isArray` tells them apart
 *  everywhere this table is read. */
function foldWrite(table, sourceNameIds, funcsNames, name, prop, valueNode) {
  let props = table.get(name)
  if (!props) { props = new Map(); table.set(name, props) }
  const prior = props.get(prop)
  if (prior === POISON) return
  const resolved = isFuncRef(valueNode, funcsNames) ? sourceNameIds.get(valueNode)
    : (Array.isArray(valueNode) && valueNode[0] === '=>') ? valueNode : null
  if (resolved == null) { props.set(prop, POISON); return }
  if (prior === undefined) { props.set(prop, resolved); return }
  if (prior !== resolved) props.set(prop, POISON)
}

/** Collect every top-level write to NAME.PROP / NAME['PROP'] / an inline
 *  `{PROP: value}` literal property, plus every bare whole-binding
 *  reassignment (`name = ...` outside its own declaration) — the latter
 *  poisons the RECEIVER (not just one property): once a name is rebound to
 *  a possibly-different value, no earlier write's function target can be
 *  trusted for calls that follow the rebind. Root-level only: stops at
 *  `=>`, the same scope collectDispatchTableClosures already uses for its
 *  own inline-property scan (representation-plan.js). */
function collectMemberWrites(root, table, rebound, sourceNameIds, funcsNames) {
  const enter = node => {
    const op = node[0]
    if (op === '=>') return false
    // A decl's OWN `['=', NAME, init]` child is a BINDING, not a reassignment
    // — handled explicitly here (seed inline object-literal properties, then
    // descend into the initializer only) so it never also reaches the
    // generic MUTATE_OPS branch below, which would otherwise misread NAME's
    // own initial binding as a whole-name rebind (program-facts.js's
    // observeNodeFacts draws the identical distinction via its `_declEq`
    // WeakSet for the same reason).
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
          if (Array.isArray(d[2]) && d[2][0] === '{}') {
            const parsed = staticObjectProps(d[2].slice(1))
            if (parsed) for (let k = 0; k < parsed.names.length; k++)
              foldWrite(table, sourceNameIds, funcsNames, d[1], parsed.names[k], parsed.values[k])
          }
          walkAst(d[2], { enter })
        } else walkAst(d, { enter })
      }
      return false
    }
    if (MUTATE_OPS.has(op)) {
      const lhs = node[1], rhs = node[2]
      if (typeof lhs === 'string') {
        rebound.add(lhs)
      } else if (Array.isArray(lhs) && lhs[0] === '.' && typeof lhs[1] === 'string' && typeof lhs[2] === 'string') {
        foldWrite(table, sourceNameIds, funcsNames, lhs[1], lhs[2], op === '=' ? rhs : null)
      } else if (Array.isArray(lhs) && lhs[0] === '[]' && typeof lhs[1] === 'string' && isLiteralStr(lhs[2])) {
        foldWrite(table, sourceNameIds, funcsNames, lhs[1], lhs[2][1], op === '=' ? rhs : null)
      }
    }
  }
  walkAst(root, { enter })
}

const memberPath = node => {
  if (typeof node === 'string') return [node]
  if (!Array.isArray(node) || node[0] !== '.' || typeof node[2] !== 'string') return null
  const base = memberPath(node[1])
  return base ? [...base, node[2]] : null
}
const memberPathKey = path => path.join('.')

/** Collect closed nested object-literal receivers (`root.inner`) and their
 * static function-property writes. The root object still has to pass the
 * ordinary ProgramIndex escape/shadow/dynamic-write proof; this layer adds
 * the corresponding proof for the intermediate object itself. */
function collectNestedMemberWrites(root, nestedObjects, table, rebound, dynWrite, sourceNameIds, funcsNames) {
  const seedObject = (basePath, literal) => {
    const parsed = staticObjectProps(literal.slice(1))
    if (!parsed) return
    for (let i = 0; i < parsed.names.length; i++) {
      const prop = parsed.names[i], value = parsed.values[i]
      if (!Array.isArray(value) || value[0] !== '{}') continue
      const path = [...basePath, prop], key = memberPathKey(path)
      nestedObjects.add(key)
      const inner = staticObjectProps(value.slice(1))
      if (inner) for (let k = 0; k < inner.names.length; k++)
        foldWrite(table, sourceNameIds, funcsNames, key, inner.names[k], inner.values[k])
      seedObject(path, value)
    }
  }
  const enter = node => {
    const op = node[0]
    if (op === '=>') return false
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
          if (Array.isArray(d[2]) && d[2][0] === '{}') seedObject([d[1]], d[2])
          walkAst(d[2], { enter })
        } else walkAst(d, { enter })
      }
      return false
    }
    if (!MUTATE_OPS.has(op)) return
    const lhs = node[1], rhs = node[2]
    const path = memberPath(lhs)
    if (path && path.length >= 2) {
      const full = memberPathKey(path)
      if (nestedObjects.has(full)) rebound.add(full)
      if (path.length >= 3) {
        const base = memberPathKey(path.slice(0, -1))
        if (nestedObjects.has(base))
          foldWrite(table, sourceNameIds, funcsNames, base, path.at(-1), op === '=' ? rhs : null)
      }
    } else if (Array.isArray(lhs) && lhs[0] === '[]') {
      const basePath = memberPath(lhs[1])
      if (basePath) {
        const base = memberPathKey(basePath)
        if (nestedObjects.has(base)) dynWrite.add(base)
      }
    }
  }
  walkAst(root, { enter })
}

/** A nested receiver is safe only while the receiver value itself never leaves
 * member/callee position. An alias, argument, return, or ordinary value read
 * forfeits the proof; static reads/writes through one more property do not. */
function collectNestedEscapes(ast, moduleInits, funcsList, nestedObjects) {
  const out = new Set()
  const walk = (node, safe = false) => {
    const path = memberPath(node)
    if (path) {
      const key = memberPathKey(path)
      if (nestedObjects.has(key)) {
        if (!safe) out.add(key)
        return
      }
    }
    if (!Array.isArray(node)) return
    const op = node[0]
    if (op === 'import' || op === 'export') return
    if (op === '.' || op === '?.') { walk(node[1], true); return }
    if (op === '()' || op === '[]') {
      walk(node[1], true)
      for (let i = 2; i < node.length; i++) walk(node[i], false)
      return
    }
    if (op === '?:') { walk(node[1]); walk(node[2], safe); walk(node[3], safe); return }
    if (op === '&&' || op === '||' || op === '??') { walk(node[1]); walk(node[2], safe); return }
    if (op === ',') {
      for (let i = 1; i < node.length - 1; i++) walk(node[i])
      walk(node[node.length - 1], safe)
      return
    }
    for (let i = 1; i < node.length; i++) walk(node[i])
  }
  walk(ast)
  if (moduleInits) for (const init of moduleInits) walk(init)
  for (const func of funcsList) if (func.body) walk(func.body)
  return out
}

// Build SCC spans and the condensed component graph from direct-edge CSR.
// Scratch uses only flat arrays. Nested per-node buckets are unsafe under the
// self-hosted arena rewind and would also retain a second graph shape.
function buildSccSummary(functionCount, edgeStart, edgeCount, edgeTarget, rootIds) {
  const seen = new Array(functionCount).fill(false)
  const finish = []
  const nodeStack = [], nextStack = []
  for (let root = 0; root < functionCount; root++) {
    if (seen[root]) continue
    seen[root] = true
    nodeStack.push(root)
    nextStack.push(edgeStart[root])
    while (nodeStack.length) {
      const top = nodeStack.length - 1
      const node = nodeStack[top]
      const next = nextStack[top]
      const end = edgeStart[node] + edgeCount[node]
      if (next < end) {
        nextStack[top] = next + 1
        const target = edgeTarget[next]
        if (!seen[target]) {
          seen[target] = true
          nodeStack.push(target)
          nextStack.push(edgeStart[target])
        }
      } else {
        finish.push(node)
        nodeStack.pop()
        nextStack.pop()
      }
    }
  }

  const reverseCount = new Array(functionCount).fill(0)
  for (let source = 0; source < functionCount; source++) {
    const end = edgeStart[source] + edgeCount[source]
    for (let edge = edgeStart[source]; edge < end; edge++) reverseCount[edgeTarget[edge]]++
  }
  const reverseStart = new Array(functionCount)
  let reverseTotal = 0
  for (let funcId = 0; funcId < functionCount; funcId++) {
    reverseStart[funcId] = reverseTotal
    reverseTotal += reverseCount[funcId]
  }
  const reverseTarget = new Array(reverseTotal)
  const reverseCursor = reverseStart.slice()
  for (let source = 0; source < functionCount; source++) {
    const end = edgeStart[source] + edgeCount[source]
    for (let edge = edgeStart[source]; edge < end; edge++) {
      const target = edgeTarget[edge]
      reverseTarget[reverseCursor[target]++] = source
    }
  }

  const componentOf = new Array(functionCount).fill(-1)
  const componentStack = []
  let componentCount = 0
  for (let order = finish.length - 1; order >= 0; order--) {
    const root = finish[order]
    if (componentOf[root] >= 0) continue
    componentOf[root] = componentCount
    componentStack.push(root)
    while (componentStack.length) {
      const node = componentStack.pop()
      const end = reverseStart[node] + reverseCount[node]
      for (let edge = reverseStart[node]; edge < end; edge++) {
        const target = reverseTarget[edge]
        if (componentOf[target] >= 0) continue
        componentOf[target] = componentCount
        componentStack.push(target)
      }
    }
    componentCount++
  }

  const componentSize = new Array(componentCount).fill(0)
  for (let funcId = 0; funcId < functionCount; funcId++) componentSize[componentOf[funcId]]++
  const componentStart = new Array(componentCount)
  let componentTotal = 0
  for (let componentId = 0; componentId < componentCount; componentId++) {
    componentStart[componentId] = componentTotal
    componentTotal += componentSize[componentId]
  }
  const componentFunction = new Array(functionCount)
  const componentCursor = componentStart.slice()
  for (let funcId = 0; funcId < functionCount; funcId++)
    componentFunction[componentCursor[componentOf[funcId]]++] = funcId

  const componentEdgeCount = new Array(componentCount).fill(0)
  for (let source = 0; source < functionCount; source++) {
    const sourceComponent = componentOf[source]
    const end = edgeStart[source] + edgeCount[source]
    for (let edge = edgeStart[source]; edge < end; edge++)
      if (componentOf[edgeTarget[edge]] !== sourceComponent) componentEdgeCount[sourceComponent]++
  }
  const componentEdgeStart = new Array(componentCount)
  let componentEdgeTotal = 0
  for (let componentId = 0; componentId < componentCount; componentId++) {
    componentEdgeStart[componentId] = componentEdgeTotal
    componentEdgeTotal += componentEdgeCount[componentId]
  }
  const componentEdgeTarget = new Array(componentEdgeTotal)
  const componentEdgeCursor = componentEdgeStart.slice()
  for (let source = 0; source < functionCount; source++) {
    const sourceComponent = componentOf[source]
    const end = edgeStart[source] + edgeCount[source]
    for (let edge = edgeStart[source]; edge < end; edge++) {
      const targetComponent = componentOf[edgeTarget[edge]]
      if (targetComponent !== sourceComponent)
        componentEdgeTarget[componentEdgeCursor[sourceComponent]++] = targetComponent
    }
  }

  const componentReachable = new Array(componentCount).fill(0)
  const reachStack = []
  for (let i = 0; i < rootIds.length; i++) reachStack.push(componentOf[rootIds[i]])
  while (reachStack.length) {
    const componentId = reachStack.pop()
    if (componentReachable[componentId]) continue
    componentReachable[componentId] = 1
    const end = componentEdgeStart[componentId] + componentEdgeCount[componentId]
    for (let edge = componentEdgeStart[componentId]; edge < end; edge++)
      reachStack.push(componentEdgeTarget[edge])
  }
  const reachable = new Array(functionCount)
  for (let funcId = 0; funcId < functionCount; funcId++)
    reachable[funcId] = componentReachable[componentOf[funcId]]

  Object.freeze(componentOf)
  Object.freeze(componentStart)
  Object.freeze(componentSize)
  Object.freeze(componentFunction)
  Object.freeze(componentEdgeStart)
  Object.freeze(componentEdgeCount)
  Object.freeze(componentEdgeTarget)
  Object.freeze(componentReachable)
  Object.freeze(reachable)
  return Object.freeze({
    componentCount, componentOf, componentStart, componentSize, componentFunction,
    componentEdgeStart, componentEdgeCount, componentEdgeTarget, componentReachable,
    reachable,
  })
}

/**
 * Build the complete ProgramIndex after the early-plan AST mutations settle.
 * An optional enrichment callback receives a temporary identity/member resolver
 * so computed call observations can be synthesized before numeric direct edges,
 * roots, and reachability are frozen. Only the final closed index is returned.
 *
 * Soundness conditions for numeric identity:
 *
 * - sourceId names one prepared, imported, or pre-index synthesized function;
 * - variantId names one materialized specialization and carries one sourceId;
 * - graphId names one callable present when direct SCC reachability freezes;
 * - no accessor accepts another space accidentally;
 * - every variant signature, parameter-fact map, and FunctionPlan is derived,
 *   never shared with its source.
 *
 * Member proofs additionally require the closed receiver conditions documented
 * at this file's header. `resolveMemberSourceId` returns a sourceId or -1.
 * `resolveComputedSourceIds` returns sourceIds and inline arrow AST nodes, or
 * null when any member is unresolved. Graph arrays never serve as source or
 * variant fact arrays.
 *
 * @returns a frozen ProgramIndex API. Source and graph facts are closed here.
 *  Variant registration remains open only through materializeVariant until
 *  `finalizeVariantIdentities` runs after every specialization producer.
 */
export function buildProgramIndex(ctx, programFacts, ast, enrichCallSites) {
  // Source and specialization IDs are disjoint spaces. Fixed-rest variants can
  // precede this build, so materializeVariant leaves a flat transfer log that
  // is consumed here. No variant is ever admitted to the source arrays.
  const pendingVariants = ctx.funcs.pendingVariants || []
  const pendingVariantFunctions = new Set()
  for (const row of pendingVariants) pendingVariantFunctions.add(row.variant)

  const sourceFunctions = []
  const sourceObjectIds = new Map()
  const sourceNameIds = new Map()
  const addSourceFunction = (name, func) => {
    if (!func || pendingVariantFunctions.has(func)) return
    let id = sourceObjectIds.get(func)
    if (id === undefined) {
      id = sourceFunctions.length
      sourceFunctions.push(func)
      sourceObjectIds.set(func, id)
    }
    if (typeof name === 'string') sourceNameIds.set(name, id)
  }
  for (const func of ctx.funcs.list) addSourceFunction(func.name, func)
  for (const [name, func] of ctx.funcs.map) addSourceFunction(name, func)

  // BigInt ABI boundary authority for every callable: named sources and
  // specialization variants use the frozen ID arrays below; anonymous closure
  // bodies and the synthetic start frame use the append-only anonymous space,
  // because they materialize during emission, after variant identity closes.
  // RepresentationPlan owns body-local actions only; no identity keeps a second
  // boundary record. Soundness conditions carried from ledger-correctness
  // section 1:
  //
  // - C1: a closed possibleKinds set stays precise; missing coverage stays open.
  // - C2-C5b: host lanes, joins, direct returns, and body normalization may only
  //   consume the published target after their own producer proof succeeds.
  // - Shape 6: storage-aware bigintOnly/neverBool facts preserve the legacy
  //   carrier and nullish bits; they refine semantics, never invent presence.
  // - Shapes 7-9: computed/member targets come from this index, ordinary
  //   address-taken functions remain uncovered, and call arguments convert at
  //   the edge rather than trusting source magnitude or a result-wide guess.
  const sourceBoundaryData = new Array(sourceFunctions.length).fill(null)
  const variantFunctions = [], variantSourceIds = [], variantKinds = [], variantBoundaryData = []
  // the function each variant was made from (a source, or a variant before it)
  const variantOrigins = []
  const anonymousBoundaryKinds = [], anonymousBoundaryData = []
  const anonymousBoundaryIds = new Map()
  const variantObjectIds = new Map(), variantNameIds = new Map()
  let variantIndex = null
  const sourceFunctionById = id => Number.isInteger(id) && id >= 0 && id < sourceFunctions.length ? sourceFunctions[id] : null
  const sourceIdOf = funcOrName => typeof funcOrName === 'string'
    ? sourceNameIds.get(funcOrName) ?? -1
    : sourceObjectIds.get(funcOrName) ?? -1
  const variantFunctionById = id => Number.isInteger(id) && id >= 0 && id < variantFunctions.length ? variantFunctions[id] : null
  const variantIdOf = funcOrName => typeof funcOrName === 'string'
    ? variantNameIds.get(funcOrName) ?? -1
    : variantObjectIds.get(funcOrName) ?? -1
  const sourceIdOfVariant = variantId => Number.isInteger(variantId) && variantId >= 0 && variantId < variantSourceIds.length
    ? variantSourceIds[variantId] : -1
  const variantOriginOf = variantId => Number.isInteger(variantId) && variantId >= 0 && variantId < variantOrigins.length
    ? variantOrigins[variantId] : null
  const publishFunctionBoundaryData = (func, data, anonymousKind) => {
    const sourceId = sourceIdOf(func)
    if (sourceId >= 0) {
      if (sourceBoundaryData[sourceId])
        throw new Error(`ProgramIndex boundary already published for source '${func?.name || '<anonymous>'}'`)
      sourceBoundaryData[sourceId] = data
      return data
    }
    const variantId = variantIdOf(func)
    if (variantId >= 0) {
      if (variantBoundaryData[variantId])
        throw new Error(`ProgramIndex boundary already published for variant '${func?.name || '<anonymous>'}'`)
      variantBoundaryData[variantId] = data
      return data
    }
    if (anonymousKind !== 'closure' && anonymousKind !== 'start') return null
    if (anonymousBoundaryIds.has(func))
      throw new Error(`ProgramIndex boundary already published for ${anonymousKind} '${func?.name || '<anonymous>'}'`)
    anonymousBoundaryIds.set(func, anonymousBoundaryData.length)
    anonymousBoundaryKinds.push(anonymousKind)
    anonymousBoundaryData.push(data)
    return data
  }
  const functionBoundaryData = funcOrName => {
    const sourceId = sourceIdOf(funcOrName)
    if (sourceId >= 0) return sourceBoundaryData[sourceId]
    const variantId = variantIdOf(funcOrName)
    if (variantId >= 0) return variantBoundaryData[variantId]
    const anonymousId = anonymousBoundaryIds.get(funcOrName)
    return anonymousId !== undefined ? anonymousBoundaryData[anonymousId] : null
  }
  const anonymousBoundaryKindOf = func => {
    const anonymousId = anonymousBoundaryIds.get(func)
    return anonymousId !== undefined ? anonymousBoundaryKinds[anonymousId] : null
  }
  // The result contract (summary/contract.js) of every named callable, published
  // once from the summary the plan reads (narrow/results.js seedResultKinds). A
  // specialization variant minted after that publication keeps its source's
  // contract, as it keeps its source's other result facts.
  const sourceResultContracts = new Array(sourceFunctions.length).fill(null)
  const variantResultContracts = []
  const publishResultContract = (func, contract) => {
    const sourceId = sourceIdOf(func)
    if (sourceId >= 0) {
      if (sourceResultContracts[sourceId]) throw new Error(`ProgramIndex result contract already published for source '${func?.name || '<anonymous>'}'`)
      return sourceResultContracts[sourceId] = contract
    }
    const variantId = variantIdOf(func)
    if (variantId < 0) return null
    if (variantResultContracts[variantId]) throw new Error(`ProgramIndex result contract already published for variant '${func?.name || '<anonymous>'}'`)
    return variantResultContracts[variantId] = contract
  }
  const resultContract = funcOrName => {
    const sourceId = sourceIdOf(funcOrName)
    if (sourceId >= 0) return sourceResultContracts[sourceId]
    const variantId = variantIdOf(funcOrName)
    return variantId >= 0 ? variantResultContracts[variantId] ?? sourceResultContracts[variantSourceIds[variantId]] ?? null : null
  }
  const sourceIdForOrigin = func => {
    const sourceId = sourceObjectIds.get(func)
    if (sourceId !== undefined) return sourceId
    const variantId = variantObjectIds.get(func)
    return variantId === undefined ? -1 : variantSourceIds[variantId]
  }
  const registerVariantIdentity = (variant, origin, kind) => {
    if (variantIndex) throw new Error(`ProgramIndex variant identities already finalized before '${variant?.name || '<anonymous>'}'`)
    const sourceId = sourceIdForOrigin(origin)
    if (sourceId < 0) throw new Error(`ProgramIndex has no source ID for variant origin '${origin?.name || '<anonymous>'}'`)
    const prior = variantObjectIds.get(variant)
    if (prior !== undefined) {
      if (variantSourceIds[prior] !== sourceId || variantKinds[prior] !== kind)
        throw new Error(`ProgramIndex variant identity conflict for '${variant?.name || '<anonymous>'}'`)
      return prior
    }
    const id = variantFunctions.length
    variantFunctions.push(variant)
    variantSourceIds.push(sourceId)
    variantKinds.push(kind)
    variantOrigins.push(origin)
    variantBoundaryData.push(null)
    variantObjectIds.set(variant, id)
    variantNameIds.set(variant.name, id)
    return id
  }
  for (const { variant, origin, kind } of pendingVariants)
    registerVariantIdentity(variant, origin, kind)
  for (const [name, func] of ctx.funcs.map) {
    const id = variantObjectIds.get(func)
    if (id !== undefined) variantNameIds.set(name, id)
  }
  ctx.funcs.pendingVariants = null

  const finalizeVariantIdentities = (paramReps, planOf) => {
    if (variantIndex) return variantIndex
    for (const func of ctx.funcs.list)
      if (sourceIdOf(func) < 0 && variantIdOf(func) < 0)
        throw new Error(`ProgramIndex has no source or variant identity for '${func?.name || '<anonymous>'}'`)
    for (let variantId = 0; variantId < variantFunctions.length; variantId++) {
      const variant = variantFunctions[variantId]
      const source = sourceFunctions[variantSourceIds[variantId]]
      if (!source || variant === source)
        throw new Error(`ProgramIndex variant ${variantId} has no distinct source function`)
      if (variant.sig === source.sig)
        throw new Error(`ProgramIndex variant '${variant.name}' shares its source signature record`)
      const variantReps = paramReps?.get(variant.name)
      const sourceReps = paramReps?.get(source.name)
      if (variantReps && sourceReps && variantReps === sourceReps)
        throw new Error(`ProgramIndex variant '${variant.name}' shares its source parameter facts`)
      if (planOf) {
        const variantPlan = planOf(variant)
        const sourcePlan = planOf(source)
        if (variantPlan && variantPlan === sourcePlan)
          throw new Error(`ProgramIndex variant '${variant.name}' shares its source FunctionPlan`)
      }
    }
    Object.freeze(sourceBoundaryData)
    Object.freeze(variantFunctions)
    Object.freeze(variantSourceIds)
    Object.freeze(variantKinds)
    Object.freeze(variantOrigins)
    Object.freeze(variantBoundaryData)
    variantIndex = Object.freeze({
      variantCount: variantFunctions.length,
      variantSourceIds,
      variantKinds,
      variantBoundaryData,
    })
    return variantIndex
  }
  const getVariantIndex = () => variantIndex

  // Concrete Wasm function IDs: the final emission order for named callables,
  // assigned once after variant identity closes. Source, variant, graph, and
  // concrete IDs stay in separate arrays with explicit conversion accessors.
  // Closing this space freezes ctx.funcs.list, so the registry that used to
  // carry emission order accepts no later writer.
  let concreteIndex = null
  const concreteFunctions = []
  const concreteIdsBySource = new Array(sourceFunctions.length).fill(-1)
  let concreteIdsByVariant = null
  const finalizeConcreteFunctionIds = () => {
    if (concreteIndex) return concreteIndex
    if (!variantIndex)
      throw new Error('ProgramIndex concrete function IDs require finalized variant identities')
    concreteIdsByVariant = new Array(variantFunctions.length).fill(-1)
    for (const func of ctx.funcs.list) {
      const id = concreteFunctions.length
      const sourceId = sourceIdOf(func), variantId = variantIdOf(func)
      if (sourceId >= 0) {
        if (concreteIdsBySource[sourceId] >= 0)
          throw new Error(`ProgramIndex concrete ID already assigned for source '${func.name}'`)
        concreteIdsBySource[sourceId] = id
      } else if (variantId >= 0) {
        if (concreteIdsByVariant[variantId] >= 0)
          throw new Error(`ProgramIndex concrete ID already assigned for variant '${func.name}'`)
        concreteIdsByVariant[variantId] = id
      } else {
        throw new Error(`ProgramIndex has no identity for concrete function '${func?.name || '<anonymous>'}'`)
      }
      concreteFunctions.push(func)
    }
    Object.freeze(concreteFunctions)
    Object.freeze(concreteIdsBySource)
    Object.freeze(concreteIdsByVariant)
    Object.freeze(ctx.funcs.list)
    concreteIndex = Object.freeze({ concreteCount: concreteFunctions.length })
    return concreteIndex
  }
  const concreteFunctionOrder = () => {
    if (!concreteIndex) throw new Error('ProgramIndex concrete function IDs are not finalized')
    return concreteFunctions
  }
  const concreteFunctionById = id => Number.isInteger(id) && id >= 0 && id < concreteFunctions.length
    ? concreteFunctions[id] : null
  const concreteIdOfSource = sourceId => Number.isInteger(sourceId) && sourceId >= 0 && sourceId < concreteIdsBySource.length
    ? concreteIdsBySource[sourceId] : -1
  const concreteIdOfVariant = variantId => concreteIdsByVariant && Number.isInteger(variantId)
    && variantId >= 0 && variantId < concreteIdsByVariant.length ? concreteIdsByVariant[variantId] : -1
  const concreteIdOf = funcOrName => {
    const sourceId = sourceIdOf(funcOrName)
    if (sourceId >= 0) return concreteIdOfSource(sourceId)
    return concreteIdOfVariant(variantIdOf(funcOrName))
  }

  // Parameter-ABI rows for emission (M3 family 3, first slice): once concrete
  // IDs close, the settled per-function rows of the name-keyed analysis
  // lattice transfer here by reference and the lattice key dies at the
  // publish site. Result ABI stays on the narrowed signature record.
  let paramAbiRows = null
  const publishParameterAbi = paramReps => {
    if (!concreteIndex)
      throw new Error('ProgramIndex parameter ABI requires finalized concrete function IDs')
    if (paramAbiRows)
      throw new Error('ProgramIndex parameter ABI already published')
    paramAbiRows = concreteFunctions.map(func => paramReps?.get(func.name) || null)
    Object.freeze(paramAbiRows)
    return paramAbiRows.length
  }
  const parameterAbiOf = funcOrName => {
    if (!paramAbiRows) throw new Error('ProgramIndex parameter ABI is not published')
    const id = concreteIdOf(funcOrName)
    return id >= 0 ? paramAbiRows[id] : null
  }

  // Direct-call SCCs use a third, explicit graph-node space. It contains every
  // callable present when the graph freezes, including pre-index fixed-rest
  // variants, but never doubles as either sourceId or variantId.
  const graphFunctions = []
  let graphObjectIds = new Map()
  const graphNameIds = new Map()
  const addGraphFunction = (name, func) => {
    if (!func) return
    let id = graphObjectIds.get(func)
    if (id === undefined) {
      id = graphFunctions.length
      graphFunctions.push(func)
      graphObjectIds.set(func, id)
    }
    if (typeof name === 'string') graphNameIds.set(name, id)
  }
  for (const func of ctx.funcs.list) addGraphFunction(func.name, func)
  for (const [name, func] of ctx.funcs.map) addGraphFunction(name, func)

  const shadowed = collectShadowedNames(ast, ctx.module.moduleInits, ctx.funcs.list)

  const table = new Map()
  const rebound = new Set()
  const roots = [ast, ...(ctx.module.moduleInits || [])]
  for (const root of roots) collectMemberWrites(root, table, rebound, sourceNameIds, ctx.funcs.names)

  const nestedObjects = new Set(), nestedTable = new Map()
  const nestedRebound = new Set(), nestedDynWrite = new Set()
  for (const root of roots)
    collectNestedMemberWrites(root, nestedObjects, nestedTable, nestedRebound, nestedDynWrite, sourceNameIds, ctx.funcs.names)
  const nestedEscapes = collectNestedEscapes(ast, ctx.module.moduleInits, ctx.funcs.list, nestedObjects)

  const nameEscapes = programFacts?.nameEscapes
  const dynWriteVars = programFacts?.dynWriteVars
  const safeReceiver = name =>
    !shadowed.has(name) && !rebound.has(name) &&
    !(nameEscapes && nameEscapes.has(name)) && !(dynWriteVars && dynWriteVars.has(name))
  // Alternate gate for a receiver that is itself a same-module function
  // declaration (`ctx.funcs.names.has(name)`) — see this file's header for
  // why `nameEscapes` over-rejects exactly this receiver shape (a call's own
  // callee position isn't exempt in that whole-program set, so any function
  // ever called directly by name anywhere counts as "escaped"). Computed
  // lazily, once, only if a function-base lookup actually needs it.
  let valueEscapes = null
  const tableLinks = new Map()
  const safeFuncBase = name => {
    valueEscapes ??= collectValueEscapes(ast, ctx.module.moduleInits, ctx.funcs.list, tableLinks)
    return !shadowed.has(name) && !rebound.has(name) && !(dynWriteVars && dynWriteVars.has(name)) && !valueEscapes.has(name)
  }

  const resolveMemberSourceId = (objName, prop) => {
    if (typeof prop !== 'string') return -1
    const path = memberPath(objName)
    if (path && path.length > 1) {
      const key = memberPathKey(path), root = path[0]
      if (!nestedObjects.has(key) || nestedRebound.has(key) || nestedDynWrite.has(key) ||
          nestedEscapes.has(key) || !safeReceiver(root)) return -1
      const targetId = nestedTable.get(key)?.get(prop)
      return Number.isInteger(targetId) ? targetId : -1
    }
    if (typeof objName !== 'string') return -1
    const isFuncBase = ctx.funcs.names.has(objName)
    if (!(isFuncBase ? safeFuncBase(objName) : safeReceiver(objName))) return -1
    // A function's property: the census here folds its top-level writes alone,
    // never a store from a function body, through an alias or a parameter. The
    // summary's census of a function's own properties sees every one, and its
    // answer is the one the namespace flattening and the emitter read
    // (`propFunctionOf`), a definition the flattening dropped included.
    if (isFuncBase) {
      const held = propFunctionOf(objName, prop)
      return held == null ? -1 : sourceNameIds.get(held) ?? -1
    }
    const targetId = table.get(objName)?.get(prop)
    // Only a named-function resolution is `resolveMemberSourceId`'s contract. An
    // arrow-node resolution (foldWrite's other resolved shape, retained for
    // resolveComputedSourceIds below) is deliberately declined here: nothing that
    // asks for one numeric function identity expects (or
    // could use) a bare AST node in place of a ctx.funcs.list entry.
    if (targetId === POISON || Array.isArray(targetId)) return -1
    return Number.isInteger(targetId) ? targetId : -1
  }

  /**
   * Computed-member-call sibling of `resolveMemberSourceId`: `TABLE[key](args)`
   * where `key` is not statically known. Resolves to the closed SET of
   * every one of `objName`'s properties — a same-module named function
   * (`resolveMemberSourceId`'s named-function shape) or an inline arrow literal (the `['=>',
   * params, body]` node — watr's actual `HANDLER` shape, every property an
   * arrow literal, none a reference to a pre-existing declared function;
   * see .work/archive/string-method-guess-notes.md "Third follow-up session" for
   * the empirical trace that ruled out treating these as funcEntries
   * directly) — or `null` when even ONE property is unresolved (a non-
   * function value, a `++`/compound write, or two disagreeing writes to
   * the same property: `foldWrite`'s POISON). "Closed" here means what it
   * means throughout this file: every property this walk can see is
   * accounted for, under the IDENTICAL `safeReceiver` eligibility
   * (shadowed/rebound/escapes/dynWriteVars) `resolveMemberSourceId` already
   * applies — a table with even one dynamically-written or non-function
   * property, or that itself escapes/reassigns/shadows, resolves nothing,
   * same fail-closed discipline as everywhere else in this file. An empty
   * table (no property ever statically folded — e.g. a non-static-key
   * object literal, `staticObjectProps` returning null) also resolves
   * nothing: `resolveComputedSourceIds` never claims a set it has zero evidence
   * for. Callers get back a mixed array (numeric function IDs and/or arrow
   * nodes) and must discriminate with `Array.isArray` per element, exactly
   * as `foldWrite`'s own doc above does.
   */
  const resolveComputedSourceIds = (objName) => {
    if (typeof objName !== 'string' || !safeReceiver(objName)) return null
    const props = table.get(objName)
    if (!props || !props.size) return null
    const members = []
    for (const v of props.values()) {
      if (v === POISON) return null
      members.push(v)
    }
    return members
  }

  const graphFunctionById = id => Number.isInteger(id) && id >= 0 && id < graphFunctions.length ? graphFunctions[id] : null
  const graphFunctionIdOfName = name => graphNameIds.get(name) ?? -1

  // The lifted members the address census releases (`releaseLiftedAddressTakenNames`),
  // by base: each still the value its base's table holds where the store stands.
  const heldMembers = new Map()
  const holdMember = (base, name) => { const held = heldMembers.get(base); if (held) held.push(name); else heldMembers.set(base, [name]) }
  // Whether every call of `base.prop` through a class linked to it, up the
  // chain, resolves as a call by name does: a read through the class's table
  // the summary cannot name hands the base's member arguments no call shows.
  const linkedResolve = (base, prop) => {
    if (!safeFuncBase(base)) return false
    for (const [d, b] of tableLinks) if (b === base && (resolveMemberSourceId(d, prop) < 0 || !linkedResolve(d, prop))) return false
    return true
  }
  if (enrichCallSites) enrichCallSites(Object.freeze({
    sourceFunctionCount: sourceFunctions.length,
    sourceFunctionById,
    sourceIdOf,
    resolveMemberSourceId,
    resolveComputedSourceIds,
    holdMember,
    linkedResolve,
  }))

  const count = graphFunctions.length
  const callSites = programFacts.callSites || []
  // `.`-member calls resolve through the member tables above into ordinary
  // graph edges (Shape 8, `i32.parse(n)` to `i32$parse`); dispatch-synthesis
  // adds pre-resolved `{ callee }` entries for arms whose lattice site was
  // declined on arity; a module-scope entry roots its target. The census is
  // consumed here once and its key retired, so no later stage sees a second
  // call-site table.
  const memberEdgeCallers = [], memberEdgeTargets = [], memberRootIds = []
  // A call of a function's property that resolves to no function reads the
  // function's property table through its value: a class linked to its base
  // (jzify/classes.js STATIC_BASE), or a function holding members whose
  // address the census released, is then reached itself, and with it those
  // members (`T.hasOwnProperty(k)` finds each, its store standing).
  const linked = linkedClasses()
  const reachFrom = (site, targetId) => {
    if (targetId < 0) return
    if (site.callerFunc == null) { memberRootIds.push(targetId); return }
    const callerId = graphObjectIds.get(site.callerFunc) ?? graphNameIds.get(site.callerFunc.name) ?? -1
    if (callerId < 0) throw new Error(`ProgramIndex has no function ID for member caller '${site.callerFunc.name}'`)
    memberEdgeCallers.push(callerId)
    memberEdgeTargets.push(targetId)
  }
  for (const site of programFacts.memberCallSites || []) {
    let sourceId = site.callee != null ? sourceIdOf(site.callee) : resolveMemberSourceId(site.objName, site.prop)
    const throughTable = sourceId < 0 && site.callee == null && (linked.has(site.objName) || heldMembers.has(site.objName))
    if (throughTable) sourceId = sourceIdOf(site.objName)
    if (sourceId < 0) continue
    reachFrom(site, graphObjectIds.get(sourceFunctionById(sourceId)) ?? -1)
    if (throughTable) for (const name of heldMembers.get(site.objName) ?? []) reachFrom(site, graphNameIds.get(name) ?? -1)
  }
  const retiredMemberSitesKey = 'memberCallSites'
  delete programFacts[retiredMemberSitesKey]
  // A class's functions (jzify/classes.js) are reached through member accesses
  // on receivers the call census cannot name: a member's functions and its
  // dispatcher are callees of each function that uses the member in the
  // matching position, and roots where a statement of the module does or a
  // conversion calls them. A class function every call of which was spliced
  // into its caller, its member named by no function that runs, is no part
  // of the module: no call hands it a receiver, and what its body would ask
  // of the runtime for a receiver of no layout is asked by nothing.
  const classRootIds = []
  const classTargets = classMemberTargets()
  if (classTargets) {
    const reach = (callerId, uses) => {
      for (const name of classFunctionsOf(uses, classTargets)) {
        const id = graphNameIds.get(name) ?? -1
        if (id < 0) continue
        if (callerId < 0) classRootIds.push(id)
        else { memberEdgeCallers.push(callerId); memberEdgeTargets.push(id) }
      }
    }
    for (const name of classTargets.coerced) { const id = graphNameIds.get(name) ?? -1; if (id >= 0) classRootIds.push(id) }
    reach(-1, usesIn([ctx.module.entryInit, ...(ctx.module.moduleInits ?? [])]))
    for (let id = 0; id < count; id++) { const func = graphFunctions[id]; if (!func.raw && func.body != null) reach(id, usesIn(frameRoots(func))) }
  }
  // Count and fill flat CSR in two passes. Do not stage per-caller nested arrays:
  // that shape produced correct first-round bytes but trapped after a self-hosted
  // `_clear()`, while this flat ownership survives repeated arena rewinds.
  const edgeCount = new Array(count).fill(0)
  for (const site of callSites) {
    const targetId = graphNameIds.get(site.callee) ?? -1
    if (targetId < 0) throw new Error(`ProgramIndex has no function ID for direct callee '${site.callee}'`)
    if (site.callerFunc == null) continue
    const callerId = graphObjectIds.get(site.callerFunc) ?? graphNameIds.get(site.callerFunc.name) ?? -1
    if (callerId < 0) throw new Error(`ProgramIndex has no function ID for direct caller '${site.callerFunc.name}'`)
    edgeCount[callerId]++
  }
  for (let i = 0; i < memberEdgeCallers.length; i++) edgeCount[memberEdgeCallers[i]]++
  const edgeStart = new Array(count)
  let totalEdges = 0
  for (let funcId = 0; funcId < count; funcId++) {
    edgeStart[funcId] = totalEdges
    totalEdges += edgeCount[funcId]
  }
  const edgeTarget = new Array(totalEdges)
  const edgeCursor = edgeStart.slice()
  for (const site of callSites) {
    if (site.callerFunc == null) continue
    const callerId = graphObjectIds.get(site.callerFunc) ?? graphNameIds.get(site.callerFunc.name)
    edgeTarget[edgeCursor[callerId]++] = graphNameIds.get(site.callee)
  }
  for (let i = 0; i < memberEdgeCallers.length; i++)
    edgeTarget[edgeCursor[memberEdgeCallers[i]]++] = memberEdgeTargets[i]
  const rootIds = [], dynamicRootIds = []
  const rootSeen = new Array(count).fill(false)
  const addressTakenBits = new Array(count).fill(0)
  for (const name of programFacts.addressTakenNames || []) {
    const id = graphNameIds.get(name) ?? -1
    if (id >= 0 && !addressTakenBits[id]) {
      addressTakenBits[id] = 1
      dynamicRootIds.push(id)
    }
  }
  // A function property assigned more than once dispatches through a mutable
  // slot, so every lifted implementation escapes as a value: address-taken and
  // a dynamic root, like a function reference stored anywhere else. The
  // single-write lift stays exempt by design (its call sites resolve through
  // the member table); the multi-write member resolves to nothing.
  for (const lifts of ctx.funcs.multiProp.values()) for (const name of lifts) {
    const id = graphNameIds.get(name) ?? -1
    if (id >= 0 && !addressTakenBits[id]) {
      addressTakenBits[id] = 1
      dynamicRootIds.push(id)
    }
  }
  // Two more escapes of a function's identity: a function-property read in
  // value position (`const saved = base.method`) resolves to the member it
  // names, and a global that plan/scope.js devirtualizes (`ctx.funcs.
  // globalDevirt`) holds the lifted arrow's value. Both targets are called
  // through channels the call-site census never sees, so they are
  // address-taken like any other stored function reference.
  const takeAddress = name => {
    const id = graphNameIds.get(name) ?? -1
    if (id >= 0 && !addressTakenBits[id]) { addressTakenBits[id] = 1; dynamicRootIds.push(id) }
  }
  // The base function is materialized to reach the slot, so it is a root but
  // its own parameters stay covered; a truthiness test roots the member the
  // same way; a value read escapes the member, so it takes the address.
  const memberReadRootIds = []
  for (const read of programFacts.memberValueReads || []) {
    const baseId = graphNameIds.get(read.objName) ?? -1
    if (baseId >= 0) memberReadRootIds.push(baseId)
    // (a name some accessor has may be one of the base's own, which the access then calls)
    for (const slot of ctx.transform.accessorNames?.has(read.prop) ? [read.prop, read.prop + ACCESSOR_GET, read.prop + ACCESSOR_SET] : [read.prop]) {
      const sourceId = resolveMemberSourceId(read.objName, slot)
      if (sourceId < 0) continue
      const targetName = sourceFunctionById(sourceId).name
      if (read.test && slot === read.prop) memberReadRootIds.push(graphNameIds.get(targetName))
      else takeAddress(targetName)
    }
  }
  const retiredMemberReadsKey = 'memberValueReads'
  delete programFacts[retiredMemberReadsKey]
  if (ctx.funcs.globalDevirt) for (const name of ctx.funcs.globalDevirt.values()) takeAddress(name)
  // Functions the runtime kernels call by name (no source call site): roots
  // that keep the boxed ABI.
  for (const name of ctx.funcs.runtimeRoots ?? []) takeAddress(name)
  const isGraphAddressTaken = idOrName => {
    const id = Number.isInteger(idOrName) ? idOrName : graphNameIds.get(idOrName) ?? -1
    return id >= 0 && !!addressTakenBits[id]
  }
  const addressTaken = Object.freeze({ size: dynamicRootIds.length, has: name => isGraphAddressTaken(name) })
  // ProgramFacts owns the mutable source-name census only through enrichment.
  // Numeric bits are now authoritative; no post-index name-set key survives.
  const retiredAddressTakenKey = 'addressTakenNames'
  delete programFacts[retiredAddressTakenKey]
  for (const func of ctx.funcs.list) {
    const id = graphNameIds.get(func.name) ?? -1
    if (id >= 0 && isExported(func) && !rootSeen[id]) { rootSeen[id] = true; rootIds.push(id) }
  }
  for (let i = 0; i < dynamicRootIds.length; i++) {
    const id = dynamicRootIds[i]
    if (!rootSeen[id]) { rootSeen[id] = true; rootIds.push(id) }
  }
  for (const site of callSites) if (site.callerFunc == null) {
    const id = graphNameIds.get(site.callee) ?? -1
    if (id >= 0 && !rootSeen[id]) { rootSeen[id] = true; rootIds.push(id) }
  }
  for (let i = 0; i < memberRootIds.length; i++) {
    const id = memberRootIds[i]
    if (!rootSeen[id]) { rootSeen[id] = true; rootIds.push(id) }
  }
  for (let i = 0; i < classRootIds.length; i++) {
    const id = classRootIds[i]
    if (!rootSeen[id]) { rootSeen[id] = true; rootIds.push(id) }
  }
  for (let i = 0; i < memberReadRootIds.length; i++) {
    const id = memberReadRootIds[i]
    if (id >= 0 && !rootSeen[id]) { rootSeen[id] = true; rootIds.push(id) }
  }
  const scc = buildSccSummary(count, edgeStart, edgeCount, edgeTarget, rootIds)
  const reachable = scc.reachable
  Object.freeze(edgeStart)
  Object.freeze(edgeCount)
  Object.freeze(edgeTarget)
  Object.freeze(rootIds)
  Object.freeze(dynamicRootIds)
  Object.freeze(addressTakenBits)
  const callGraph = Object.freeze({
    edgeStart, edgeCount, edgeTarget, rootIds, dynamicRootIds, addressTakenBits,
    componentCount: scc.componentCount,
    componentOf: scc.componentOf,
    componentStart: scc.componentStart,
    componentSize: scc.componentSize,
    componentFunction: scc.componentFunction,
    componentEdgeStart: scc.componentEdgeStart,
    componentEdgeCount: scc.componentEdgeCount,
    componentEdgeTarget: scc.componentEdgeTarget,
    componentReachable: scc.componentReachable,
    reachable,
  })
  graphObjectIds = null

  // Lowering gate (M4): analyze and emit a named function only when the
  // frozen graph reaches it. Raw WAT functions are runtime-demanded, not
  // source-called, so they always lower; a variant minted after the graph
  // froze follows its source; anything else unknown to the graph lowers.
  // A variant minted after the graph froze is reachable when any function of
  // its source family is: its root source, or a sibling variant that is a graph
  // node (a guarded clone of a rest-lowered function reaches through the
  // rest variant, never through the unlowered root).
  let familyReachable = null
  const reachableForLowering = func => {
    if (!func || func.raw) return true
    const graphId = graphNameIds.get(func.name) ?? -1
    if (graphId >= 0) return !!reachable[graphId]
    const variantId = variantIdOf(func)
    if (variantId < 0) return true
    if (!familyReachable) {
      familyReachable = new Uint8Array(sourceFunctions.length)
      for (let id = 0; id < sourceFunctions.length; id++) {
        const g = graphNameIds.get(sourceFunctions[id]?.name) ?? -1
        if (g >= 0 && reachable[g]) familyReachable[id] = 1
      }
      for (let id = 0; id < variantFunctions.length; id++) {
        const g = graphNameIds.get(variantFunctions[id].name) ?? -1
        if (g >= 0 && reachable[g]) familyReachable[variantSourceIds[id]] = 1
      }
    }
    return !!familyReachable[variantSourceIds[variantId]]
  }

  const filterCallSitesToReachable = callSites => {
    let write = 0
    for (let read = 0; read < callSites.length; read++) {
      const site = callSites[read]
      const callerId = site.callerFunc == null ? -1 : graphNameIds.get(site.callerFunc.name) ?? -1
      if (site.callerFunc == null || callerId >= 0 && reachable[callerId]) callSites[write++] = site
    }
    callSites.length = write
  }
  const getCallGraph = () => callGraph
  const isGraphReachable = graphId => !!reachable[graphId]

  Object.freeze(sourceFunctions)
  Object.freeze(graphFunctions)
  return Object.freeze({
    sourceFunctionCount: sourceFunctions.length,
    sourceFunctionById,
    sourceIdOf,
    variantFunctionById,
    variantIdOf,
    sourceIdOfVariant,
    variantOriginOf,
    publishFunctionBoundaryData,
    functionBoundaryData,
    anonymousBoundaryKindOf,
    publishResultContract,
    resultContract,
    registerVariantIdentity,
    finalizeVariantIdentities,
    getVariantIndex,
    finalizeConcreteFunctionIds,
    concreteFunctionOrder,
    concreteFunctionById,
    concreteIdOfSource,
    concreteIdOfVariant,
    concreteIdOf,
    publishParameterAbi,
    parameterAbiOf,
    graphFunctionCount: graphFunctions.length,
    graphFunctionById,
    graphFunctionIdOfName,
    reachableForLowering,
    resolveMemberSourceId,
    resolveComputedSourceIds,
    addressTaken,
    isGraphAddressTaken,
    filterCallSitesToReachable,
    getCallGraph,
    isGraphReachable,
  })
}

/**
 * Remove a lifted function-property name from the mutable address-taken census
 * when its defining write is the only possible value use. This runs inside
 * buildProgramIndex after member resolution exists and before roots freeze.
 *
 * Prepare rewrites `fn.prop = arrow` to `fn.prop = fn$prop`. The synthesized
 * name cannot occur in user source. When `resolveMemberSourceId` independently
 * proves the same `(fn, prop)` target under its escape, shadow, reassignment,
 * and write conditions, the defining write is fully covered by direct member
 * dispatch and is not a genuine indirect root. Where the store stands (the
 * base keeps its table), the released member is handed back to the index
 * (`holdMember`): a read of the table through the base's value reaches it, and
 * the store of a member nothing reaches is dropped (plan/scope.js
 * `dropUnreachedStores`), so no store names a function the module lacks.
 *
 * This does not release an ordinary object-literal member that references an
 * existing function. Such a function may have unrelated value uses. Only the
 * exact `${base}$${prop}` synthesis, with a same-module function base and the
 * member proof above, carries the single-use guarantee.
 */
export function releaseLiftedAddressTakenNames(ctx, programFacts, programIndex) {
  const addressTakenNames = programFacts?.addressTakenNames
  if (!addressTakenNames || !addressTakenNames.size || !programIndex) return
  const release = []
  for (const name of addressTakenNames) {
    const cut = name.lastIndexOf('$')
    if (cut <= 0 || cut === name.length - 1) continue
    const base = name.slice(0, cut), prop = name.slice(cut + 1)
    if (!ctx.funcs.names.has(base)) continue
    const sourceId = programIndex.resolveMemberSourceId(base, prop)
    if (programIndex.sourceFunctionById(sourceId)?.name === name && programIndex.linkedResolve(base, prop)) release.push(base, name)
  }
  for (let i = 0; i < release.length; i += 2) {
    addressTakenNames.delete(release[i + 1])
    programIndex.holdMember(release[i], release[i + 1])
  }
}
