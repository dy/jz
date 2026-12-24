/**
 * Literal-form heap elision & narrowing.
 *
 * Three related transforms over `let`/`const` literal bindings that the
 * back-end would otherwise allocate on the heap:
 *
 *   - `scalarizeFunctionTypedArrays`  — fixed-size `new Int32Array(N)` etc.
 *                                       whose every use is statically indexed
 *                                       collapse to N WASM locals; element
 *                                       coercion stays inline.
 *   - `scalarizeFunctionArrayLiterals`/`scalarizeFunctionObjectLiterals` —
 *                                       fixed-size `[…]` and `{…}` literals
 *                                       with static accesses collapse to
 *                                       per-slot locals (heap → registers).
 *   - `promoteIntArrayLiterals`       — `let xs = [1,2,3]` with every use
 *                                       typed-array-compatible promotes to
 *                                       `new Int32Array([1,2,3])`. Downstream
 *                                       narrows the carrier to a tight i32 vec.
 *
 * Each wrapper iterates to fixpoint and returns `boolean changed` so the
 * orchestrator knows when to invalidate the program-facts cache.
 *
 * @module compile/plan/literals
 */

import { ctx } from '../../ctx.js'
import {
  callbackReadsArray, isFunctionNode, collectBareRefs, some, walkAst, rewriteChildren, T, stmtList, refsName, REFS_IN_EXPR, REFS_THROUGH_ARROWS, ASSIGN_OPS, COMPARE_OPS, MUTATE_OPS, ACCESSOR_GET, ACCESSOR_SET, isAccessorSlot, isReassigned, collectAssignedNames, hasControlTransfer, callArgs,
} from '../../ast.js'
import { freshId } from '../../ir.js'
import {
  intLiteralValue, nonNegIntLiteral, constIntExpr, staticObjectProps, staticPropertyKey,
} from '../../static.js'
import {
  smallConstForTripCount, containsDeclOf, cloneWithSubst, typedElemCtor,
} from '../../type.js'
import { VAL } from '../../reps.js'
import { nrWord } from '../../summary/num-range.js'
import { includeModule } from '../../autoload.js'
import { analyzeValueFacts, setFuncBody } from '../analyze.js'
import { scanBindingUses, USE, BINDING_USE_DECLS, BINDING_USE_INIT, BINDING_USE_USES, BINDING_USE_KIND, BINDING_USE_NULL_CMP, BINDING_USE_STORE } from '../analyze-scans.js'
import {
  isSimpleArg, fixedScalarTypedArray, fixedTypedArraysInBody, maxScalarTypedArrayLen, freshTypedArrayLocals, freshReturningFuncs,
  collectBindings,
} from './common.js'
import { isExported } from '../func-exports.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { frameRoots } from '../../function.js'
import { SOURCE_FULL, nodeSize } from '../../growth.js'
import { primitiveKind, runsImplicitly } from '../../evaluation-effects.js'

// === Loop unrolling & scalarization ===

// AST for the store coercion a typed-array element does on write (`arr[i] = v`):
// `(v % 2³²) | 0` is the exact ToInt32 idiom the `|` emitter lowers to one
// conversion — a bare `v | 0` would inherit the |v| ≥ 2⁶³ dialect boundary —
// and the narrower kinds keep its low bits. All expressible with operators jz
// already lowers post-plan (no module deps).
const coerceAST = (kind, expr) => {
  if (!kind) return expr
  const int = ['|', ['%', expr, [null, 4294967296]], [null, 0]]
  if (kind === 'i32') return int
  if (kind === 'i16') return ['>>', ['<<', int, [null, 16]], [null, 16]]
  if (kind === 'u16') return ['&', int, [null, 0xffff]]
  if (kind === 'i8') return ['>>', ['<<', int, [null, 24]], [null, 24]]
  return ['&', int, [null, 0xff]]
}
const maxScalarTypedLoopUnroll = () => ctx.transform.optimize?.scalarTypedLoopUnroll ?? 16
const maxScalarTypedNestedUnroll = () => ctx.transform.optimize?.scalarTypedNestedUnroll ?? 128

// A list's elements, or null for a spread or a hole. Bound to locals they
// evaluate once each, in order, as into the list: any expression (an inlined
// tuple's `[s.l, s.b, h]`). Folded into each read (`simple`), only one that
// reads the same wherever it is copied.
const scalarArrayElems = (expr, simple = true) => {
  if (!Array.isArray(expr) || expr[0] !== '[') return null
  const elems = expr.slice(1)
  if (elems.some(e => e == null || (Array.isArray(e) && e[0] === '...') || (simple && !isSimpleArg(e)))) return null
  return elems
}

const scalarObjectProps = (expr, simple = true) => {
  if (!Array.isArray(expr) || expr[0] !== '{}') return null
  // a literal of no members declares nothing: every read of it finds nothing (`opts = {}`, the default of an options parameter)
  const props = expr.length === 1 ? { names: [], values: [], brand: null } : staticObjectProps(expr.slice(1))
  // (an accessor answers what its function answers, which no local holds)
  if (!props || props.names.some(isAccessorSlot)) return null
  // A slot under a class member's name can be absent and fall back to its
  // method/accessor. A scalar value cannot preserve that member dispatch.
  const cls = props.brand ? ctx.transform.classes?.get(props.brand) : null
  if (cls && props.names.some(k => cls.methods.has(k) || cls.methods.has(k + ACCESSOR_GET) || cls.methods.has(k + ACCESSOR_SET))) return null
  const seen = new Set()
  for (let i = 0; i < props.names.length; i++) {
    const name = props.names[i]
    const value = props.values[i]
    // Lowered class factories initialize slots with undefined before assigning
    // their defaults. Like null, it is a pure scalar initializer.
    const nullish = Array.isArray(value) && value[0] == null && value[1] == null
    if (seen.has(name) || (simple && !isSimpleArg(value) && !nullish)) return null
    seen.add(name)
  }
  return props
}


// `name.length = n` (resize) / `name.prop op= v` / `++name.length`: a member
// write on the binding can't be modeled by fixed scalar slots — the fold would
// turn the assignment TARGET into a literal (`[null, len] = v`).
const isMemberWriteTarget = (op, node, name) =>
  MUTATE_OPS.has(op)
  && Array.isArray(node[1]) && (node[1][0] === '.' || node[1][0] === '?.') && node[1][1] === name

const safeScalarArrayUse = (node, name, len, parentOp = null) => {
  if (typeof node === 'string') return node !== name
  if (!Array.isArray(node)) return true
  const op = node[0]
  if (ASSIGN_OPS.has(op) && node[1] === name) return false
  if (isMemberWriteTarget(op, node, name)) return false
  if (declaresName(node, name)) return false
  if ((op === '.' || op === '?.') && node[1] === name) return node[2] === 'length'
  // Element write `name[idx] (op)= v` / `name[idx]++`: an out-of-bounds index
  // grows the array (sparse-array semantics), which the fixed scalar slot set
  // can't model — reject unless idx is a literal within the literal's bounds.
  if (MUTATE_OPS.has(op)
      && Array.isArray(node[1]) && node[1][0] === '[]' && node[1][1] === name) {
    const idx = constIntExpr(node[1][2])
    if (idx == null || idx < 0 || idx >= len) return false
    for (let i = 2; i < node.length; i++) if (!safeScalarArrayUse(node[i], name, len, op)) return false
    return true
  }
  if (op === '[]' && node[1] === name) return constIntExpr(node[2]) != null
  if (op === '...' && node[1] === name) return parentOp === '['
  for (let i = 1; i < node.length; i++) {
    if (!safeScalarArrayUse(node[i], name, len, op)) return false
  }
  return true
}

// A member's step (prepare's `m = +1 m`, which keeps the operand's kind) on
// a slot that became a name is the name's own step, `++name`: the postfix
// recovery around it (`(++x) - 1`) is then the one every emitter knows, a
// BigInt's included.
const nameStep = (n) => Array.isArray(n) && n[0] === '=' && typeof n[1] === 'string' && Array.isArray(n[2]) &&
  (n[2][0] === '+1' || n[2][0] === '-1') && n[2][1] === n[1] ? [n[2][0] === '+1' ? '++' : '--', n[1]] : n

const rewriteScalarArrayUses = (node, arrays) => {
  if (!Array.isArray(node) || !arrays.size) return node
  const op = node[0]
  if ((op === '.' || op === '?.') && arrays.has(node[1]) && node[2] === 'length') {
    return [, arrays.get(node[1]).length]
  }
  if (op === '[]' && arrays.has(node[1])) {
    const idx = constIntExpr(node[2])
    const elems = arrays.get(node[1])
    return idx != null && idx >= 0 && idx < elems.length ? elems[idx] : [, undefined]
  }
  if (op === '[') {
    let out = null
    for (let i = 1; i < node.length; i++) {
      const item = node[i]
      if (Array.isArray(item) && item[0] === '...' && arrays.has(item[1])) {
        out ||= node.slice(0, i)
        out.push(...arrays.get(item[1]))
      } else {
        const child = rewriteScalarArrayUses(item, arrays)
        if (child !== item && !out) out = node.slice(0, i)
        if (out) out.push(child)
      }
    }
    return out || node
  }
  return nameStep(rewriteChildren(node, rewriteScalarArrayUses, arrays))
}

// What every object inherits: a read of one of these names finds it, whatever the literal declares.
const INHERITED = new Set(['constructor', '__proto__', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
  'toString', 'toLocaleString', 'valueOf', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'])
// A read of a name the literal declares, or of one nothing declares: that read is undefined
// (`opts.tolerance || EPS` over `{ initialValue: v }`). An instance of a class has the
// members of the class beside its own (`keys.branded`: its literal holds the class's
// brand): a name it does not declare is the class's to answer.
const readable = (key, keys) => keys.has(key) || !(INHERITED.has(key) || keys.branded)

// These locals observe presence alone. Their other definitions keep their values;
// a scalarized record can supply any non-nullish value instead of its identity.
const NULL_EQUAL_OPS = new Set(['==', '!=', '===', '!=='])
const scalarObjectFacts = (body) => {
  const bindings = scanBindingUses(body)
  const names = new Set()
  const aliases = new Map()
  const stable = b => b?.[BINDING_USE_DECLS] === 1 && !b[BINDING_USE_USES].some(u =>
    u[BINDING_USE_KIND] === USE.REASSIGN || u[BINDING_USE_KIND] === USE.CAPTURE)
  for (const [name, b] of bindings) {
    const source = b[BINDING_USE_INIT]
    if (typeof source === 'string' && stable(b) && stable(bindings.get(source))) aliases.set(name, source)
    if (b[BINDING_USE_DECLS] === 1 && b[BINDING_USE_USES].every(u =>
      u[BINDING_USE_KIND] === USE.REASSIGN ||
      u[BINDING_USE_KIND] === USE.COMPARE && u[BINDING_USE_NULL_CMP] ||
      u[BINDING_USE_KIND] === USE.BARE && typeof u[BINDING_USE_STORE] === 'string')) names.add(name)
  }
  // The census includes relational comparisons and read/modify/write operations.
  // Both observe more than nullishness, even when the stored result is discarded.
  if (names.size) walkAst(body, { enter: n => {
    if (n[0] === '=>') return false
    if (MUTATE_OPS.has(n[0]) && n[0] !== '=') names.delete(n[1])
    if (COMPARE_OPS.has(n[0]) && !NULL_EQUAL_OPS.has(n[0])) {
      names.delete(n[1]); names.delete(n[2])
    }
  } })
  // A copy preserves presence only when every downstream reader does too.
  let changed = true
  while (changed) {
    changed = false
    for (const name of names) if (bindings.get(name)[BINDING_USE_USES].some(u =>
      u[BINDING_USE_KIND] === USE.BARE && !names.has(u[BINDING_USE_STORE]))) {
      names.delete(name); changed = true
    }
  }
  return { nullish: names, aliases }
}

const safeScalarObjectUse = (node, name, keys, statement = false, nullish = null, aliases = null) => {
  if (typeof node === 'string') return node !== name
  if (!Array.isArray(node)) return true
  const op = node[0]
  if (op === '=>' && refsName(node, name, REFS_IN_EXPR)) return false
  if (op === 'delete' && refsName(node, name, REFS_IN_EXPR)) return false
  if (op === '=' && statement && node[2] === name && (nullish?.has(node[1]) || aliases?.has(node[1]))) return true
  // a call of a name nothing declares throws: the call stays with its object
  if ((op === '()' || op === '?.()') && Array.isArray(node[1]) && (node[1][0] === '.' || node[1][0] === '?.' || node[1][0] === '[]') && node[1][1] === name) {
    const key = node[1][0] === '[]' ? staticPropertyKey(node[1][2]) : node[1][2]
    if (key == null || !keys.has(key)) return false
  }
  if (ASSIGN_OPS.has(op) && node[1] === name) {
    if (op === '=' && aliases?.has(name)) return true // its sole, immutable alias initializer
    if (op !== '=' || !statement) return false
    const props = scalarObjectProps(node[2], false)
    return props != null && props.names.length === keys.size && props.names.every(k => keys.has(k))
      && props.values.every(v => safeScalarObjectUse(v, name, keys, false, nullish, aliases))
  }
  if (declaresName(node, name) && !aliases?.has(name)) return false
  if (MUTATE_OPS.has(op) && Array.isArray(node[1]) && (node[1][0] === '.' || node[1][0] === '?.' || node[1][0] === '[]') && node[1][1] === name) {
    const key = node[1][0] === '[]' ? staticPropertyKey(node[1][2]) : node[1][2]
    if (key == null || !keys.has(key)) return false   // a store of a name nothing declares adds it
  }
  if ((op === '.' || op === '?.') && node[1] === name) return readable(node[2], keys)
  if (op === '[]' && node[1] === name) {
    const key = staticPropertyKey(node[2])
    return key != null && readable(key, keys)
  }
  if (op === '...' && node[1] === name) return false
  for (let i = 1; i < node.length; i++) {
    const stmt = op === ';' || op === 'let' || op === 'const' || (op === '{}' && node.length === 2)
      || (op === 'for' && i === 4) || (op === 'while' && i === 2)
      || (op === 'if' && i >= 2)
    if (!safeScalarObjectUse(node[i], name, keys, stmt, nullish, aliases)) return false
  }
  return true
}

const rewriteScalarObjectUses = (node, objects) => {
  if (!Array.isArray(node) || !objects.size) return node
  const op = node[0]
  if (op === '=' && objects.has(node[2])) return ['=', node[1], [null, 1]]
  if (op === '=' && objects.has(node[1])) {
    const props = scalarObjectProps(node[2], false), fields = objects.get(node[1])
    // Evaluate every new field before replacing the old record. This preserves
    // swaps and references to the previous value, independent of property order.
    const temps = props.names.map(() => `${T}objnext${freshId(ctx)}`)
    return ['{}', [';', ['const', ...temps.map((t, i) =>
      ['=', t, rewriteScalarObjectUses(props.values[i], objects)])],
      ...props.names.map((k, i) => ['=', fields.get(k), temps[i]])]]
  }
  if ((op === '.' || op === '?.') && objects.has(node[1])) {
    const fields = objects.get(node[1])
    return fields.get(node[2]) ?? [, undefined]
  }
  if (op === '[]' && objects.has(node[1])) {
    const key = staticPropertyKey(node[2])
    const fields = objects.get(node[1])
    return key != null ? (fields.get(key) ?? [, undefined]) : node
  }
  return nameStep(rewriteChildren(node, rewriteScalarObjectUses, objects))
}

const typedArraySlotIndex = (node, len) => {
  const idx = constIntExpr(node)
  return idx != null && idx >= 0 && idx < len ? idx : null
}

// `coerce` truthy ⇒ the array's element type truncates on store (Int*/Uint* views),
// so in-place updates (`arr[i]++`, `arr[i] += x`) can't be a plain `slot`-op rewrite —
// reject them and only scalarize plain `arr[i] = v` writes and `arr[i]` reads.
const safeScalarTypedArrayUse = (node, name, len, coerce = '', discarded = false) => {
  if (typeof node === 'string') return node !== name
  if (!Array.isArray(node)) return true
  const op = node[0]
  if (declaresName(node, name)) return false
  if (isMemberWriteTarget(op, node, name)) return false
  if ((op === '.' || op === '?.') && node[1] === name) return node[2] === 'length'
  if (op === '[]' && node[1] === name) return typedArraySlotIndex(node[2], len) != null
  if ((op === '++' || op === '--') && Array.isArray(node[1]) && node[1][0] === '[]' && node[1][1] === name)
    return !coerce && typedArraySlotIndex(node[1][2], len) != null
  if (ASSIGN_OPS.has(op)) {
    if (node[1] === name) return false
    if (Array.isArray(node[1]) && node[1][0] === '[]' && node[1][1] === name) {
      // A typed store returns its unconverted RHS, while a scalar assignment
      // returns the converted slot value. Keep observed writes on memory.
      if (!discarded) return false
      if (coerce && op !== '=') return false
      if (typedArraySlotIndex(node[1][2], len) == null) return false
      for (let i = 2; i < node.length; i++) if (!safeScalarTypedArrayUse(node[i], name, len, coerce)) return false
      return true
    }
  }
  if (op === '...' && node[1] === name) return false
  for (let i = 1; i < node.length; i++) {
    const unused = op === ';' || op === '{}' && node.length === 2 ||
      op === ',' && (i < node.length - 1 || discarded) || op === 'if' && i >= 2 ||
      op === 'for' && i !== 2 || op === 'while' && i === 2 || op === 'do' && i === 1
    if (!safeScalarTypedArrayUse(node[i], name, len, coerce, unused)) return false
  }
  return true
}

// `name`'s reference used as a bare VALUE — anywhere except as the base of `name[i]`,
// `name.prop`, or `name.method(...)`. That captures a second handle to its backing memory.
const refsAsValue = (node, name) => {
  if (node === name) return true
  if (!Array.isArray(node)) return false
  if (node[0] === '[]' && node[1] === name) return refsAsValue(node[2], name)   // name[i]: vet the index only
  if ((node[0] === '.' || node[0] === '?.') && node[1] === name) return false    // name.prop / name.method()
  if (node[0] === '()') return false                                             // a call RESULT, not name itself
  return node.slice(1).some(e => refsAsValue(e, name))
}

// True when `name`'s backing memory ESCAPES into a persistent alias: bound to another
// variable (`let b = name`), stored into a field or literal (`o.x = name`, `[name]`), or
// captured as a `.subarray(...)` view. Mirrored scalarization syncs scalars↔memory only
// AROUND each unsafe statement, so a write through the captured alias in a LATER statement
// never reaches `name`'s scalar slots (and vice-versa) — the array must stay memory-backed.
// A bare `name` passed only as a call ARGUMENT is transient (the callee touches it during
// the call, already covered by the surrounding sync), so it is NOT a capture.
const createsTypedArrayAlias = (node, name) => some(node, node =>
  (node[0] === '()' && Array.isArray(node[1]) && node[1][0] === '.'
      && node[1][1] === name && node[1][2] === 'subarray') ||                     // zero-copy view
  (node[0] === '=' && refsAsValue(node[2], name)) ||                              // let b = name / x = name
  ((node[0] === '[' || node[0] === '{}') && node.slice(1).some(e => refsAsValue(e, name))), // [name] / {k:name}
  REFS_THROUGH_ARROWS)
// A nested function that reads or writes `name` runs when it is called, which
// the sync around each unsafe statement does not bracket: a mirrored array's
// closure would reach the scalar slots while memory holds the elements, or the
// reverse. A fully scalar array has no memory, so its closures stay coherent.
const capturedByFunction = (node, name) => some(node, n => n[0] === '=>' && refsName(n, name, REFS_IN_EXPR), REFS_THROUGH_ARROWS)
const rewriteScalarTypedArrayUses = (node, arrays) => {
  if (!Array.isArray(node)) return node
  const op = node[0]
  const slotFor = (idxNode, entry) => {
    const idx = typedArraySlotIndex(idxNode, entry.len)
    return idx == null ? null : entry.slots[idx]
  }
  if ((op === '.' || op === '?.') && arrays.has(node[1]) && node[2] === 'length') return [null, arrays.get(node[1]).len]
  if (op === '[]' && arrays.has(node[1])) return slotFor(node[2], arrays.get(node[1])) ?? node
  if ((op === '++' || op === '--') && Array.isArray(node[1]) && node[1][0] === '[]' && arrays.has(node[1][1])) {
    const slot = slotFor(node[1][2], arrays.get(node[1][1]))
    return slot ? [op, slot] : node
  }
  if (ASSIGN_OPS.has(op) && Array.isArray(node[1]) && node[1][0] === '[]' && arrays.has(node[1][1])) {
    const entry = arrays.get(node[1][1])
    const slot = slotFor(node[1][2], entry)
    if (!slot) return node
    const rhs = node.slice(2).map(part => rewriteScalarTypedArrayUses(part, arrays))
    // f64 slots (coerce '') still apply the store's ToNumber via unary plus —
    // free for a provably numeric RHS, and it folds a checked read's undefined
    // arm to NaN (raw sentinel bits in the slot would read back as undefined)
    const value = op === '=' ? rhs[0] : [op.slice(0, -1), slot, rhs[0]]
    return ['=', slot, entry.coerce ? coerceAST(entry.coerce, value) : ['u+', value]]
  }
  return node.map((part, i) => i === 0 ? part : rewriteScalarTypedArrayUses(part, arrays))
}

const scalarTypedArrayStores = (name, entry) =>
  entry.slots.map((slot, i) => ['=', ['[]', name, [null, i]], slot])

const scalarTypedArrayLoads = (name, entry) =>
  entry.slots.map((slot, i) => ['=', slot, ['[]', name, [null, i]]])

const collectScalarTypedArrayWrites = (node, name, len, out = new Set()) => {
  if (!Array.isArray(node)) return out
  const op = node[0]
  const addSlot = target => {
    if (Array.isArray(target) && target[0] === '[]' && target[1] === name) {
      const idx = typedArraySlotIndex(target[2], len)
      if (idx != null) out.add(idx)
      return true
    }
    return false
  }
  if ((op === '++' || op === '--') && addSlot(node[1])) return out
  if (ASSIGN_OPS.has(op) && addSlot(node[1])) {
    for (let i = 2; i < node.length; i++) collectScalarTypedArrayWrites(node[i], name, len, out)
    return out
  }
  if (op !== '=>') for (let i = 1; i < node.length; i++) collectScalarTypedArrayWrites(node[i], name, len, out)
  return out
}

const hasScalarTypedArrayRead = (node, name) => {
  if (!Array.isArray(node)) return false
  const op = node[0]
  const isTarget = target => Array.isArray(target) && target[0] === '[]' && target[1] === name
  if ((op === '++' || op === '--') && isTarget(node[1])) return true
  if (ASSIGN_OPS.has(op)) {
    if (isTarget(node[1])) {
      if (op !== '=') return true
      for (let i = 2; i < node.length; i++) if (hasScalarTypedArrayRead(node[i], name)) return true
      return false
    }
  }
  if (op === '[]' && node[1] === name) return true
  if (op === '=>') return false
  for (let i = 1; i < node.length; i++) if (hasScalarTypedArrayRead(node[i], name)) return true
  return false
}

const scalarizeTypedArrayLiteralSeq = (seq) => {
  if (!Array.isArray(seq) || seq[0] !== ';') return seq
  let changed = false
  const stmts = []
  for (let i = 1; i < seq.length; i++) {
    const stmt = scalarizeTypedArrayLiterals(seq[i])
    if (stmt !== seq[i]) changed = true
    stmts.push(stmt)
  }

  const candidates = new Map()
  const mirrored = new Map()
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]
    if (!Array.isArray(stmt) || (stmt[0] !== 'let' && stmt[0] !== 'const') || stmt.length !== 2) continue
    const decl = stmt[1]
    if (!Array.isArray(decl) || decl[0] !== '=' || typeof decl[1] !== 'string') continue
    const fixed = fixedScalarTypedArray(decl[2])
    if (fixed == null) continue
    const { len, coerce } = fixed
    let hasSafeUse = false, hasUnsafeUse = false, hasAliasUse = false, captured = false, rebound = false
    for (let j = 0; j < stmts.length; j++) {
      if (j === i) continue
      // a use inside a nested function is a use: the rewrite reaches it
      if (!refsName(stmts[j], decl[1], REFS_IN_EXPR)) continue
      captured ||= capturedByFunction(stmts[j], decl[1])
      const safe = safeScalarTypedArrayUse(stmts[j], decl[1], len, coerce, true)
      hasSafeUse ||= safe
      hasUnsafeUse ||= !safe
      hasAliasUse ||= createsTypedArrayAlias(stmts[j], decl[1])
      rebound ||= isReassigned(stmts[j], decl[1])
    }
    // A write to the binding itself makes it denote another array: the slots and
    // the literal length describe only the first (`let buf = new Float64Array(0);
    // … buf = new Float64Array(n); buf.length`), so neither form applies.
    if (rebound) continue
    if (hasAliasUse) continue   // persistent aliasing view (subarray) — keep memory-backed
    if (hasUnsafeUse && captured) continue   // a closure beside a mirrored array — keep memory-backed
    if (hasUnsafeUse && (!hasSafeUse || coerce)) continue
    if (!hasUnsafeUse) candidates.set(decl[1], { index: i, len, coerce, mirrored: false })
    else mirrored.set(decl[1], { index: i, len, coerce, mirrored: true })
  }
  if (!candidates.size && !mirrored.size) return changed ? [';', ...stmts] : seq

  const arrays = new Map()
  for (const [name, c] of [...candidates, ...mirrored]) {
    const slots = Array.from({ length: c.len }, (_, k) => `${name}${T}ta${freshId(ctx)}_${k}`)
    arrays.set(name, { len: c.len, slots, mirrored: c.mirrored, coerce: c.coerce })
  }

  const out = []
  for (let i = 0; i < stmts.length; i++) {
    const entry = [...candidates.entries()].find(([, c]) => c.index === i) ||
      [...mirrored.entries()].find(([, c]) => c.index === i)
    if (entry) {
      const [name] = entry
      const arr = arrays.get(name)
      const { slots } = arr
      if (arr.mirrored) {
        out.push(stmts[i])
        if (slots.length) out.push(['let', ...slots.map(slot => ['=', slot, [null, 0]])])
      } else if (slots.length) {
        out.push(['let', ...slots.map(slot => ['=', slot, [null, 0]])])
      }
      changed = true
      continue
    }
    const unsafe = []
    for (const [name, arr] of arrays) {
      if (arr.mirrored && refsName(stmts[i], name) && !safeScalarTypedArrayUse(stmts[i], name, arr.len, arr.coerce, true)) unsafe.push([name, arr])
    }
    if (unsafe.length) {
      for (const [name, arr] of unsafe) out.push(...scalarTypedArrayStores(name, arr))
      // Only the synced (unsafe-here) arrays go through memory in this
      // statement — every OTHER scalarized array's uses still rewrite to
      // slots. Pushing the statement raw left e.g. `b[0] = a[i]` (unsafe for
      // mirrored `a`, safe for candidate `b`) referencing the dissolved `b`.
      const rest = new Map([...arrays].filter(([nm]) => !unsafe.some(([un]) => un === nm)))
      out.push(rest.size ? rewriteScalarTypedArrayUses(stmts[i], rest) : stmts[i])
      for (const [name, arr] of unsafe) out.push(...scalarTypedArrayLoads(name, arr))
      changed = true
    } else {
      out.push(rewriteScalarTypedArrayUses(stmts[i], arrays))
    }
  }
  return [';', ...out]
}

function scalarizeTypedArrayLiterals(node) {
  if (!Array.isArray(node)) return node
  if (node[0] === '=>') return node
  if (node[0] === ';') return scalarizeTypedArrayLiteralSeq(node)
  return rewriteChildren(node, scalarizeTypedArrayLiterals)
}

const mentionsAny = (node, names) => typeof node === 'string' ? names.has(node) : Array.isArray(node) && node.some((c, i) => i > 0 && mentionsAny(c, names))

// The names a counter reaches in a body: itself, and every binding declared
// from or assigned an expression that mentions one.
const reachedBy = (body, counter) => {
  const reached = new Set([counter])
  const grow = n => {
    if (n[0] === 'let' || n[0] === 'const') {
      for (let i = 1; i < n.length; i++) {
        const d = n[i]
        if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && !reached.has(d[1]) && mentionsAny(d[2], reached)) return reached.add(d[1]), true
      }
      return false
    }
    return ASSIGN_OPS.has(n[0]) && typeof n[1] === 'string' && !reached.has(n[1]) && mentionsAny(n[2], reached) ? (reached.add(n[1]), true) : false
  }
  while (some(body, grow, { skipArrow: false })) { /* a binding reached lets the next be */ }
  return reached
}

// A copy per value of the counter is what makes an element index a literal:
// the body reads or writes an element of `names` at an index the counter
// reaches. A body that never does is the same in every copy (bezfit's six
// passes over a 48-element scratch array wrote the whole nest out six times
// and scalarized nothing). A body holding a loop the unroll keeps (of a
// runtime count, or of more passes than it copies out) repeats that loop's
// code in every copy, so the index must sit inside such a loop, where each
// of its passes reads the literal (a channel's accumulator); one the pass
// alone touches (a driver's round storing its time) saves a store a pass for
// a copy of the round's whole kernel, and leaves the rounds no loop for
// optimize/split-funcs.js loopPasses to make calls of: a function run once
// then runs them all as baseline code (jzczhz's eleven rounds).
const keptLoop = n => n[0] === 'while' || n[0] === 'do' || (n[0] === 'for' && !smallScalarTypedForTrip(n[1], n[2], n[3]))
const indexesByCounter = (body, names, counter) => {
  const reached = reachedBy(body, counter)
  const indexed = n => n[0] === '[]' && n.length === 3 && typeof n[1] === 'string' && names.has(n[1]) && mentionsAny(n[2], reached)
  return some(body, keptLoop) ? some(body, n => keptLoop(n) && some(n, indexed)) : some(body, indexed)
}

function smallScalarTypedForTrip(init, cond, step) {
  const end = smallConstForTripCount(init, cond, step, maxScalarTypedLoopUnroll())
  if (end == null) return null
  const decl = init[1]
  return { name: decl[1], end }
}

// A body that calls a function of the program's keeps its loop: the copies
// shrink the element accesses, not the call, and what the call allocates goes
// back at an iteration's boundary (the release or compaction of
// emit/control-flow.js), which a run of copies has none of.
const callsProgram = (body) => some(body, n => n[0] === '()' && typeof n[1] === 'string' && !!ctx.funcs.map.get(n[1])?.body)

const scalarTypedLoopBudget = (body) => {
  if (!Array.isArray(body) || body[0] === '=>') return 1
  if (body[0] === 'for') {
    const trip = smallScalarTypedForTrip(body[1], body[2], body[3])
    return trip ? trip.end * scalarTypedLoopBudget(body[4]) : 1
  }
  let max = 1
  for (let i = 1; i < body.length; i++) max = Math.max(max, scalarTypedLoopBudget(body[i]))
  return max
}

const unrollTypedArrayLoops = (node, names) => {
  if (!Array.isArray(node) || node[0] === '=>') return node
  if (node[0] === ';') {
    let changed = false
    const out = [';']
    for (let i = 1; i < node.length; i++) {
      const stmt = unrollTypedArrayLoops(node[i], names)
      if (stmt !== node[i]) changed = true
      if (Array.isArray(stmt) && stmt[0] === ';') out.push(...stmt.slice(1))
      else out.push(stmt)
    }
    return changed ? out : node
  }
  if (node[0] === '{}') {
    const body = unrollTypedArrayLoops(node[1], names)
    return body !== node[1] ? ['{}', body] : node
  }
  if (node[0] === 'for') {
    const trip = smallScalarTypedForTrip(node[1], node[2], node[3])
    if (trip && indexesByCounter(node[4], names, trip.name) && !callsProgram(node[4]) && scalarTypedLoopBudget(node[4]) * trip.end <= maxScalarTypedNestedUnroll() &&
        !hasControlTransfer(node[4]) && !containsDeclOf(node[4], trip.name) && !isReassigned(node[4], trip.name)) {
      const out = [';']
      const bindings = new Set()
      if (ctx.transform.optimize?.splitScratch === true) {
        collectBindings(node[4], bindings)
        // A binding a closure of the body captures keeps its name: the capture
        // is recorded under it, and the cell it names is fresh on every pass
        // of the loop already (emitLoopFreshBoxed).
        walkAst(node[4], { enter: n => {
          if (n[0] !== '=>') return
          const refs = new Set()
          collectBareRefs(n[2], refs)
          for (const r of refs) bindings.delete(r)
          return false
        } })
      }
      for (let i = 0; i < trip.end; i++) {
        // A block-scoped let/const is a distinct binding on every source-loop
        // iteration. Keep that identity in the expanded AST so later IR LICM
        // sees one SSA-like definition per copy instead of a multi-def scratch
        // local shared by all copies (the same shape LLVM gets after unroll).
        const rename = new Map()
        for (const b of bindings) rename.set(b, `${T}ul${freshId(ctx)}_${b}`)
        const cloned = cloneWithSubst(node[4], new Map([[trip.name, [null, i]]]), rename)
        const rewritten = unrollTypedArrayLoops(cloned, names)
        out.push(...stmtList(rewritten))
      }
      return out
    }
  }
  return rewriteChildren(node, unrollTypedArrayLoops, names)
}

const scalarTypedParamCandidates = (func, sites, fixedByFunc) => {
  if (!sites?.length || isExported(func) || func.raw || !func.body || !Array.isArray(func.body) || func.body[0] !== '{}') return new Map()
  if (some(func.body, n => n[0] === 'return' || n[0] === 'throw')) return new Map()
  const params = func.sig?.params || []
  const cands = new Map()
  for (let i = 0; i < params.length; i++) {
    const pname = params[i].name
    let len = null, coerce = null, ok = true
    for (const site of sites) {
      const arg = site.argList[i]
      const fixed = typeof arg === 'string' ? fixedByFunc.get(site.callerFunc)?.get(arg) : null
      if (!fixed) { ok = false; break }
      if (len == null) { len = fixed.len; coerce = fixed.coerce }
      else if (len !== fixed.len || coerce !== fixed.coerce) { ok = false; break }
    }
    if (ok && len != null && len <= maxScalarTypedArrayLen()) cands.set(pname, { len, coerce })
  }
  if (!cands.size) return cands
  for (const site of sites) {
    const seen = new Set()
    for (let i = 0; i < params.length; i++) {
      if (!cands.has(params[i].name)) continue
      const arg = site.argList[i]
      if (typeof arg !== 'string' || seen.has(arg)) return new Map()
      seen.add(arg)
    }
  }
  return cands
}

const scalarizeTypedArrayParams = (func, paramCands) => {
  for (const [name, c] of [...paramCands]) if (!safeScalarTypedArrayUse(func.body, name, c.len, c.coerce)) paramCands.delete(name)
  for (const [name] of [...paramCands]) if (!hasScalarTypedArrayRead(func.body, name)) paramCands.delete(name)
  // the slots sync with memory at entry and exit only: a closure runs outside both
  for (const [name] of [...paramCands]) if (capturedByFunction(func.body, name)) paramCands.delete(name)
  if (!paramCands.size) return { body: func.body, changed: false }
  const arrays = new Map()
  for (const [name, c] of paramCands) {
    arrays.set(name, {
      len: c.len,
      coerce: c.coerce,
      slots: Array.from({ length: c.len }, (_, k) => `${name}${T}tap${freshId(ctx)}_${k}`),
    })
  }
  const prologue = []
  const writeback = []
  for (const [name, { len, slots }] of arrays) {
    if (slots.length) prologue.push(['let', ...slots.map((slot, i) => ['=', slot, ['[]', name, [null, i]]])])
    for (const i of collectScalarTypedArrayWrites(func.body, name, len)) writeback.push(['=', ['[]', name, [null, i]], slots[i]])
  }
  const rewritten = stmtList(func.body).map(stmt => rewriteScalarTypedArrayUses(stmt, arrays))
  return { body: ['{}', [';', ...prologue, ...rewritten, ...writeback]], changed: true }
}

export const scalarizeFunctionTypedArrays = (programFacts) => {
  const fixedByFunc = new Map(ctx.funcs.list.map(func => [func, fixedTypedArraysInBody(func.body)]))
  const sitesByCallee = new Map()
  for (const site of programFacts.callSites) {
    if (!site.callerFunc) continue
    const list = sitesByCallee.get(site.callee)
    if (list) list.push(site); else sitesByCallee.set(site.callee, [site])
  }
  let changed = false
  for (const func of ctx.funcs.list) {
    if (!func.body || func.raw) continue
    const paramCands = scalarTypedParamCandidates(func, sitesByCallee.get(func.name), fixedByFunc)
    const names = new Set([...paramCands.keys(), ...fixedByFunc.get(func).keys()])
    if (names.size) {
      let guard = 0
      // (an unrolled loop is copies of its body: none past the function's growth budget, src/growth.js)
      while (guard++ < 6 && nodeSize(func.body) <= SOURCE_FULL) {
        const body = unrollTypedArrayLoops(func.body, names)
        if (body === func.body) break
        setFuncBody(func, body)
        changed = true
      }
    }
    const p = scalarizeTypedArrayParams(func, paramCands)
    if (p.changed) { setFuncBody(func, p.body); changed = true }
    const body = scalarizeTypedArrayLiterals(func.body)
    if (body !== func.body) { setFuncBody(func, body); changed = true }
    // Body-mutation cache invalidation is owned by setFuncBody: every actual
    // body mutation above already goes through it, and it invalidates
    // whatever node it assigns. A manual invalidateLocalsCache(func.body)
    // call here would be redundant when THIS func changed, and — since
    // `changed` is the whole-loop accumulator, not per-iteration — would
    // incorrectly drop a still-valid cache entry for any LATER func in the
    // same loop that itself made no change, once any earlier func had.
  }
  return changed
}

// Param-distinctness (alias analysis). Marks a function's typed-array params MUTUALLY DISTINCT
// (provably different buffers) when EVERY call site passes a distinct fresh `new TypedArray` local
// for each of them. This is what lets the optimizer's LICM hoist a load from one such param across
// a store to another (the load can't be clobbered) — the alias-analysis-enabled LICM that
// rust/clang get for free (raytrace's sphere loads vs the framebuffer store). Sound because:
//   • a fresh `new TypedArray(N)` is a unique buffer (the allocator returns fresh memory);
//   • requiring ALL typed-array-param args to be fresh-new excludes views/subarrays (not fresh)
//     and forwarded params (not fresh), the only ways two args could alias;
//   • pairwise-distinct arg names rule out the same buffer passed twice;
//   • scalar (non-TYPED) params are ignored — they can't alias a buffer.
// Conservatively all-or-nothing per function: any non-fresh/duplicate typed arg ⇒ no fact.
export const analyzeParamDistinctness = (programFacts) => {
  // (a local bound to the result of a function returning what it allocates is a buffer of its own)
  const freshFns = freshReturningFuncs(ctx.funcs.list)
  const freshByFunc = new Map(ctx.funcs.list.map(func => [func, freshTypedArrayLocals(func.body, null, freshFns)]))
  const sitesByCallee = new Map()
  for (const site of programFacts.callSites) {
    if (!site.callerFunc) continue
    const l = sitesByCallee.get(site.callee); l ? l.push(site) : sitesByCallee.set(site.callee, [site])
  }
  const pending = []
  // Preserve the old common path without candidate records/callbacks: direct
  // fresh arrays prove in one pass. Only a failed direct proof allocates a
  // record for the forwarding fixpoint below.
  for (const func of ctx.funcs.list) {
    func.distinctParams = null
    const params = func.sig?.params, sites = sitesByCallee.get(func.name)
    if (!params || !sites?.length) continue
    const typedIdx = []
    for (let i = 0; i < params.length; i++) if (params[i].ptrKind === VAL.TYPED) typedIdx.push(i)
    if (typedIdx.length < 2) continue
    let ok = true
    for (const site of sites) {
      const seen = new Set(), fresh = freshByFunc.get(site.callerFunc)
      for (const i of typedIdx) {
        const arg = site.argList?.[i]
        if (typeof arg !== 'string' || seen.has(arg) || !fresh?.has(arg)) { ok = false; break }
        seen.add(arg)
      }
      if (!ok) break
    }
    if (ok) func.distinctParams = new Set(typedIdx.map(i => params[i].name))
    else pending.push({ func, params, sites, typedIdx })
  }
  const proveForwarded = ({ func, params, sites, typedIdx }) => {
    for (const site of sites) {
      const seen = new Set(), fresh = freshByFunc.get(site.callerFunc)
      const forwarded = site.callerFunc?.distinctParams
      for (const i of typedIdx) {
        const arg = site.argList?.[i]
        if (typeof arg !== 'string' || seen.has(arg) || (!fresh?.has(arg) && !forwarded?.has(arg))) return false
        seen.add(arg)
      }
    }
    func.distinctParams = new Set(typedIdx.map(i => params[i].name))
    return true
  }
  // Only unresolved forwarding wrappers enter the fixpoint, avoiding an
  // unconditional second full-program scan in ordinary kernels/self-compile.
  let unresolved = pending
  let changed = true
  while (changed && unresolved.length) {
    changed = false
    const next = []
    for (const c of unresolved) {
      if (proveForwarded(c)) changed = true
      else next.push(c)
    }
    unresolved = next
  }
}

// Module bindings that only ever hold a buffer of their own: every write is a
// typed-array allocation whose argument is a primitive or a list (a length or
// the values to copy, never an ArrayBuffer to view). Two such bindings are two
// buffers, and neither is a buffer some parameter proven distinct receives (a
// distinct parameter's argument is a fresh local, which no such binding is
// assigned). So a loop that stores to one does not change an element of
// another: optimize/licm.js moves the other's invariant reads out of it.
const PRIMITIVE_OPS = new Set(['+', '-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>', '~', 'u-', 'u+', '!'])
const ownsBuffer = (e, top) => {
  const args = typedElemCtor(e) != null ? callArgs(e) : null
  if (!args || args.length > 1) return false
  const a = args[0]
  if (a == null) return true
  // (a name may hold an ArrayBuffer, which the array would view; at a module declaration, a module
  // constant folded to an integer holds a length: `const N = 4096, x = new Float64Array(N)`)
  if (typeof a === 'string') return !!top && !!ctx.scope.constInts?.has(a)
  return Array.isArray(a) && (a[0] == null || PRIMITIVE_OPS.has(a[0]) || (a[0] === '[]' && a.length === 2))
}
export const analyzeFreshTypedGlobals = (ast) => {
  const names = [...ctx.scope.globals.keys()].filter(n => ctx.scope.userGlobals.has(n))
  const fresh = new Set(names), strings = (n, out) => { if (typeof n === 'string') out.add(n); else if (Array.isArray(n)) for (const c of n) strings(c, out); return out }
  const lose = (n) => { for (const x of strings(n, new Set())) fresh.delete(x) }
  // the modules' statements in the order they run: an imported module's, then the entry's
  const roots = [...ctx.module.moduleInits ?? [], ast]
  const order = roots.flatMap(r => Array.isArray(r) && r[0] === ';' ? r.slice(1) : [r]).map(s => Array.isArray(s) && s[0] === 'export' ? s[1] : s)
  const top = new Set(order)
  // (a module declaration's own `name = init`, which the walk meets again as an assignment)
  const declared = new Set()
  const scan = (root) => walkAst(root, { enter: (n) => {
    const op = n[0]
    if (op === 'let' || op === 'const' || op === 'var') {
      // a module declaration's initial value; a declaration anywhere else shadows the binding
      for (let i = 1; i < n.length; i++) {
        const d = n[i]
        if (!top.has(n)) lose(Array.isArray(d) && d[0] === '=' ? d[1] : d)
        else if (Array.isArray(d) && d[0] === '=' && (typeof d[1] !== 'string' || !ownsBuffer(d[2], true))) lose(d[1])
        else if (Array.isArray(d)) declared.add(d)
      }
      return
    }
    if (op === '=>' || op === 'function' || op === 'catch') { lose(n[1]); return }
    if (op === 'of' || op === 'in') { lose(n[1]); return }
    if (MUTATE_OPS.has(op)) {
      const t = n[1]
      if (typeof t === 'string') { if (op !== '=' || !ownsBuffer(n[2], declared.has(n))) fresh.delete(t) }
      // a pattern rebinds every name in it (a member target `a.x` or `a[i]` rebinds none)
      else if (Array.isArray(t) && (t[0] === '{}' || (t[0] === '[]' && t.length === 2) || t[0] === '()')) lose(t)
    }
  } })
  for (const root of roots) scan(root)
  for (const func of ctx.funcs.list) scan(func.body)
  ctx.scope.freshTypedGlobals = fresh.size ? new Set([...fresh].map(n => `$${n}`)) : null
  // Of them, those made ahead of every function that may name them: such a function finds its array there.
  // (`ran`: the functions the statements so far call, by name; `named`: the words of their bodies)
  const present = new Set(), named = new Set(), ran = new Set(), byName = new Map(ctx.funcs.list.map(f => [f.name, f]))
  const call = (name) => {
    const f = byName.get(name)
    if (!f?.body || ran.has(f)) return !f?.body
    ran.add(f)
    const code = [';', f.body, ...Object.values(f.defaults ?? {})]
    strings(code, named)
    return runsUnnamed(ctx.summary?.at(f.sig), code, call)
  }
  const view = ctx.summary?.at(null)
  made: for (const s of order) for (const d of Array.isArray(s) && (s[0] === 'let' || s[0] === 'const') ? s.slice(1) : [s]) {
    if (runsUnnamed(view, d, call)) break made
    if (Array.isArray(d) && d[0] === '=' && fresh.has(d[1]) && !named.has(d[1])) present.add(`$${d[1]}`)
  }
  ctx.scope.presentTypedGlobals = present.size ? present : null
}
// Whether running `n` may run code of the program no name tells: it calls a value, or hands a
// builtin something besides primitives (a callback, an object a conversion or an iteration asks).
// A function called by its name is for `call` to read, which answers the same of its body.
const RUNNERS = new Set(['?.()', 'new', 'yield', 'await', '__tp_call', '...', 'of'])
const runsUnnamed = (view, n, call) => {
  if (!Array.isArray(n) || n[0] == null || n[0] === 'str' || n[0] === '=>') return false
  if (n[0] !== '()') return RUNNERS.has(n[0]) || runsImplicitly(view, n) || n.some((c, i) => i > 0 && runsUnnamed(view, c, call))
  const f = n[1], plain = (a) => primitiveKind(view, a) && !runsUnnamed(view, a, call)
  if (typeof f === 'string' && ctx.funcs.names.has(f)) return callArgs(n).some(a => runsUnnamed(view, a, call)) || call(f)
  const builtin = typeof f === 'string' ? ctx.core.emit[f] !== undefined && !ctx.scope.globals.has(f)
    : Array.isArray(f) && f[0] === '.' && typeof f[2] === 'string' && plain(f[1])
  return !builtin || callArgs(n).some(a => Array.isArray(a) && a[0] === '[' ? !a.every((e, i) => i === 0 || plain(e)) : !plain(a))
}

// The slots of a literal split into names, declared where the literal was. A slot
// a statement writes (`a[1] = v`, `o.w++`) is a `let` whatever declared the
// literal: `const a = [1, 2]` fixes the array, not its elements, and a `const`
// is its initializer for good to every reader of declarations (an index read
// through the slot was held inside its array by the 2 it started as). The
// slots keep their order, so the initializers run as the literal's did.
const slotDecls = (op, decls, written) => {
  const out = []
  for (const d of decls) {
    const o = written.has(d[1]) ? 'let' : op, last = out[out.length - 1]
    if (last && last[0] === o) last.push(d)
    else out.push([o, d])
  }
  return out
}
/** `stmts` with each split literal's declaration (`decls`: statement index → its
 *  slots' declarators, null for a bare `let`'s names) in place, the other
 *  statements as `rewrite` leaves them. */
const withSlots = (stmts, decls, rewrite) => {
  const rest = stmts.map((st, i) => decls.has(i) ? null : rewrite(st))
  const written = new Set()
  for (const st of rest) collectAssignedNames(st, written)
  for (const c of decls.values()) if (c.decls) for (const d of c.decls) collectAssignedNames(d[2], written)
  const out = []
  for (let i = 0; i < stmts.length; i++) {
    const c = decls.get(i)
    if (!c) out.push(rest[i])
    else if (c.bare) out.push(['let', ...c.bare])
    else out.push(...slotDecls(c.op, c.decls, written))
  }
  return out
}

const scalarizeArrayLiteralSeq = (seq) => {
  if (!Array.isArray(seq) || seq[0] !== ';') return seq
  let changed = false
  const stmts = []
  // a `;` group inside a sequence is no scope (a lowered `const a = [], [b] = c`):
  // its declarations are the sequence's, read by its later statements
  const add = (st) => {
    if (Array.isArray(st) && st[0] === ';') { changed = true; for (let k = 1; k < st.length; k++) add(st[k]); return }
    const out = scalarizeArrayLiterals(st)
    if (out !== st) changed = true
    stmts.push(out)
  }
  for (let i = 1; i < seq.length; i++) add(seq[i])

  const candidates = new Map()
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]
    if (!Array.isArray(stmt) || (stmt[0] !== 'let' && stmt[0] !== 'const') || stmt.length !== 2) continue
    const decl = stmt[1]
    if (!Array.isArray(decl) || decl[0] !== '=' || typeof decl[1] !== 'string') continue
    const elems = scalarArrayElems(decl[2], false)
    if (!elems) continue
    let ok = true
    for (let j = 0; j < stmts.length && ok; j++) {
      if (j === i) continue
      ok = safeScalarArrayUse(stmts[j], decl[1], elems.length)
    }
    if (!ok) continue
    candidates.set(decl[1], { index: i, op: stmt[0], elems })
  }
  if (!candidates.size) return changed ? [';', ...stmts] : seq

  const arrays = new Map()
  for (const [name, c] of candidates) {
    const temps = c.elems.map((_, k) => `${name}${T}arr${freshId(ctx)}_${k}`)
    arrays.set(name, temps)
  }

  const decls = new Map()
  for (const [name, c] of candidates) decls.set(c.index, { op: c.op,
    decls: arrays.get(name).map((tmp, k) => ['=', tmp, rewriteScalarArrayUses(c.elems[k], arrays)]) })
  return [';', ...withSlots(stmts, decls, st => rewriteScalarArrayUses(st, arrays))]
}

/** The literal every path through `st` assigns to `name` before reading it
 *  (`name = {…}`, a block ending so, an `if` whose two arms both do, with the
 *  same keys), or null. */
const assignsLiteral = (st, name) => {
  if (!Array.isArray(st)) return null
  if (st[0] === '=' && st[1] === name) {
    const props = scalarObjectProps(st[2], false)
    return props && !refsName(st[2], name, REFS_THROUGH_ARROWS) ? props : null
  }
  if (st[0] === '{}' && st.length === 2) return assignsLiteral(st[1], name)
  if (st[0] === ';') {
    for (let i = 1; i < st.length; i++) {
      const props = assignsLiteral(st[i], name)
      if (props) return props
      if (refsName(st[i], name, REFS_THROUGH_ARROWS) || hasControlTransfer(st[i])) return null
    }
    return null
  }
  if (st[0] === 'if' && st.length === 4 && !refsName(st[1], name, REFS_THROUGH_ARROWS)) {
    const a = assignsLiteral(st[2], name), b = a && assignsLiteral(st[3], name)
    return b && a.names.length === b.names.length && a.names.every(k => b.names.includes(k)) ? a : null
  }
  return null
}

const scalarizeObjectLiteralSeq = (seq, facts) => {
  if (!Array.isArray(seq) || seq[0] !== ';') return seq
  let changed = false
  const stmts = []
  for (let i = 1; i < seq.length; i++) {
    const stmt = scalarizeObjectLiterals(seq[i], facts)
    if (stmt !== seq[i]) changed = true
    // A destructuring declaration can bind its source record and its fields
    // together. Keep initializer order while exposing the record candidate.
    if (Array.isArray(stmt) && (stmt[0] === 'let' || stmt[0] === 'const') && stmt.length > 2 &&
        stmt.slice(1).some(d => Array.isArray(d) && d[0] === '=' && scalarObjectProps(d[2]))) {
      stmts.push(...stmt.slice(1).map(d => [stmt[0], d]))
      changed = true
    } else stmts.push(stmt)
  }

  const candidates = new Map()
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]
    if (!Array.isArray(stmt) || (stmt[0] !== 'let' && stmt[0] !== 'const') || stmt.length !== 2) continue
    // `let c` the next statement assigns a literal on every path: `if (…) c = {…}
    // else c = {…}`, each arm's literal of the same keys. Nothing reads it before.
    if (typeof stmt[1] === 'string') {
      const props = assignsLiteral(stmts[i + 1], stmt[1])
      if (!props) continue
      const keys = new Set(props.names)
      if (stmts.every((st, j) => j === i || safeScalarObjectUse(st, stmt[1], keys, true)))
        candidates.set(stmt[1], { index: i, op: 'let', props, aliases: new Set(), bare: true })
      continue
    }
    const decl = stmt[1]
    if (!Array.isArray(decl) || decl[0] !== '=' || typeof decl[1] !== 'string') continue
    const props = scalarObjectProps(decl[2])
    if (!props) continue
    const aliases = new Set(), names = new Set([decl[1]])
    let added = true
    while (added) {
      added = false
      for (const [alias, source] of facts.aliases) if (!names.has(alias) && names.has(source)) {
        aliases.add(alias); names.add(alias); added = true
      }
    }
    const keys = new Set(props.names)
    keys.branded = props.brand != null
    let ok = true
    for (let j = 0; j < stmts.length && ok; j++) {
      if (j === i) continue
      for (const name of names) if (!safeScalarObjectUse(stmts[j], name, keys, true, facts.nullish, aliases)) { ok = false; break }
    }
    if (!ok) continue
    candidates.set(decl[1], { index: i, op: stmt[0], props, aliases })
  }
  if (!candidates.size) return changed ? [';', ...stmts] : seq

  const objects = new Map()
  for (const [name, c] of candidates) {
    const fields = new Map()
    for (let i = 0; i < c.props.names.length; i++) {
      fields.set(c.props.names[i], `${name}${T}obj${freshId(ctx)}_${i}`)
    }
    objects.set(name, fields)
    for (const alias of c.aliases) objects.set(alias, fields)
  }

  const decls = new Map()
  for (const [name, c] of candidates) {
    const fields = objects.get(name)
    decls.set(c.index, c.bare ? { bare: [...fields.values()] } : { op: c.op,
      decls: c.props.names.map((prop, k) => ['=', fields.get(prop), rewriteScalarObjectUses(c.props.values[k], objects)]) })
  }
  return [';', ...withSlots(stmts, decls, st => rewriteScalarObjectUses(st, objects))]
}

function scalarizeObjectLiterals(node, facts) {
  if (!Array.isArray(node)) return node
  if (node[0] === '=>') {
    const body = scalarizeObjectLiterals(node[2], scalarObjectFacts(node[2]))
    return body === node[2] ? node : [node[0], node[1], body]
  }
  if (node[0] === ';') return scalarizeObjectLiteralSeq(node, facts)
  return rewriteChildren(node, scalarizeObjectLiterals, facts)
}

// === Whole-program constant fold of module-scope aggregate literals ===
//
// `var x = [1,2,3]; export const y = x[0]` materializes a data-segment array and
// indexes it through __arr_idx_known (bounds + grow-forwarding) — all dead weight
// for a never-grown constant. When EVERY reference to a module-scope const aggregate
// is a static READ, replace each `x[k]` / `x.length` / `o.key` by its literal value
// program-wide; the now-unused decl is dropped, so no array is built (no data, no
// memory, no index helper) and the global is never declared. The per-function
// scalarizers can't do this: the decl lives at module scope and may be read from
// several function bodies, so the check must span the whole program.

const ASSIGN_OR_UPDATE = (op) => MUTATE_OPS.has(op)
const isDeclOp = (op) => op === 'let' || op === 'const'
const declaresName = (node, name) => {
  if (!isDeclOp(node[0])) return false
  for (let i = 1; i < node.length; i++) {
    const d = node[i]
    if (d === name || (Array.isArray(d) && d[1] === name)) return true
  }
  return false
}

// Reject `delete x`, `delete x.k`, `delete x[k]` — a deletion mutates the aggregate.
const isDeleteOf = (node, name) =>
  node[0] === 'delete' && (node[1] === name || (Array.isArray(node[1]) && node[1][1] === name))

// A reference is fold-safe only if it READS `name` via a static index/key (or
// `.length` for arrays). Any write/update/delete, reassignment, second declaration,
// bare value use (escape), spread, dynamic key, or non-own member (method / proto
// chain) escapes the literal model and disqualifies the binding.
const foldSafeArrayUse = (node, name, len) => {
  if (typeof node === 'string') return node !== name
  if (!Array.isArray(node)) return true
  const op = node[0]
  if (declaresName(node, name)) return false
  if (isDeleteOf(node, name)) return false
  if (ASSIGN_OR_UPDATE(op)) {
    const t = node[1]
    if (t === name) return false
    if (Array.isArray(t) && (t[0] === '[]' || t[0] === '.' || t[0] === '?.') && t[1] === name) return false
  }
  if ((op === '.' || op === '?.') && node[1] === name) return node[2] === 'length'
  if (op === '[]' && node[1] === name) return constIntExpr(node[2]) != null
  if (op === '...' && node[1] === name) return false
  for (let i = 1; i < node.length; i++) if (!foldSafeArrayUse(node[i], name, len)) return false
  return true
}

const foldSafeObjectUse = (node, name, keys) => {
  if (typeof node === 'string') return node !== name
  if (!Array.isArray(node)) return true
  const op = node[0]
  if (declaresName(node, name)) return false
  if (isDeleteOf(node, name)) return false
  if (ASSIGN_OR_UPDATE(op)) {
    const t = node[1]
    if (t === name) return false
    if (Array.isArray(t) && (t[0] === '[]' || t[0] === '.' || t[0] === '?.') && t[1] === name) return false
  }
  if ((op === '.' || op === '?.') && node[1] === name) return keys.has(node[2])   // own key only — proto-safe
  if (op === '[]' && node[1] === name) { const k = staticPropertyKey(node[2]); return k != null && keys.has(k) }
  if (op === '...' && node[1] === name) return false
  for (let i = 1; i < node.length; i++) if (!foldSafeObjectUse(node[i], name, keys)) return false
  return true
}

const moduleStmtsOf = (seq) =>
  Array.isArray(seq) && seq[0] === ';' ? seq.slice(1)
  : Array.isArray(seq) && isDeclOp(seq[0]) ? [seq]
  : []

export function foldStaticConstAggregates(ast) {
  // Span the main module AST and every bundled sub-module init — a const declared in
  // one can be read from another or from a function body (mirrors the constInts fold).
  const seqs = [ast, ...(ctx.module.moduleInits || [])]
  const moduleStmts = seqs.flatMap(moduleStmtsOf)
  const funcs = ctx.funcs.list.filter(f => f.body && !f.raw)
  // A function parameter named `x` rebinds `x` for the whole body — its `x[…]` reads
  // the param, not the module binding (params live on `f.sig`, separate from `.body`,
  // so the body scan can't see them). Such a function is skipped (scan) / excluded
  // (rewrite) for that name.
  const paramNames = (f) => (f.sig?.params || []).map(p => p.name)
  // Every AST a function can reference an outer binding from: its body and each
  // default-parameter expression (`(v = x[0]) => …`), which prepare keeps apart.
  const funcNodes = frameRoots

  // Classify module statements. A binding's value comes from an inline decl
  // (`const x = […]`) OR — for `var`, which jzify lowers to `let x; x = […]` — a
  // lone module-scope assignment after an uninitialized decl. The init statement(s)
  // are excluded from the read-only scan and dropped on fold.
  const inlineInit = new Map()    // name -> {value, stmt} | null (poisoned: >1 decl)
  const assigns = new Map()       // name -> [assignStmt…]
  const uninitDecl = new Map()    // name -> declStmt  (`let x` / `var x`, string declarator)
  for (const stmt of moduleStmts) {
    if (!Array.isArray(stmt)) continue
    const op = stmt[0]
    if (isDeclOp(op) && stmt.length === 2 && Array.isArray(stmt[1]) && stmt[1][0] === '=' && typeof stmt[1][1] === 'string') {
      const name = stmt[1][1]
      inlineInit.set(name, inlineInit.has(name) ? null : { value: stmt[1][2], stmt })
    } else if (isDeclOp(op) && stmt.length === 2 && typeof stmt[1] === 'string') {
      uninitDecl.set(stmt[1], stmt)
    } else if (op === '=' && typeof stmt[1] === 'string') {
      (assigns.get(stmt[1]) ?? assigns.set(stmt[1], []).get(stmt[1])).push(stmt)
    }
  }

  // index of each statement in module-execution order — used to prove a `var`'s
  // assignment dominates its reads.
  const pos = new Map()
  moduleStmts.forEach((s, i) => pos.set(s, i))

  // An element is copied into each read, and a read may run after any statement: a name
  // it reads holds, from the literal's statement on, what it held there (`let A = [1];
  // const O = { a: A }; A = [2]`: `O.a` is the first array). So no function writes the
  // name, a function running whenever it is called, and a module statement that writes it
  // stands before the literal's in the literal's own module (`HIGH` set by an `if`, then
  // `{ HIGH, LOW }`). By spelling, as collectAssignedNames reads a write.
  const later = new Set(), writers = new Map(), seqOf = new Map()
  for (const f of funcs) for (const n of funcNodes(f)) collectAssignedNames(n, later)
  const writesOf = (n, now) => {
    if (!Array.isArray(n)) return now
    if (isFunctionNode(n)) { collectAssignedNames(n, later); return now }
    if (isDeclOp(n[0])) { for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && n[i][0] === '=') writesOf(n[i][2], now); return now }
    if (MUTATE_OPS.has(n[0]) && typeof n[1] === 'string') now.add(n[1])
    for (let i = 1; i < n.length; i++) writesOf(n[i], now)
    return now
  }
  seqs.forEach((seq, k) => {
    for (const s of moduleStmtsOf(seq)) {
      seqOf.set(s, k)
      for (const name of writesOf(s, new Set())) (writers.get(name) ?? writers.set(name, []).get(name)).push(s)
    }
  })
  const holds = (name, at) => !later.has(name) &&
    (writers.get(name) ?? []).every(s => seqOf.get(s) === seqOf.get(at) && pos.get(s) < pos.get(at))
  const changes = (e, at) => typeof e === 'string' ? !holds(e, at)
    : Array.isArray(e) && e[0] != null && e[0] !== 'str' && e.some((c, i) => i > 0 && changes(c, at))

  const arr = new Map(), obj = new Map(), initStmts = new Map()
  // `at`: the statement that makes the literal
  const consider = (name, value, init, at) => {
    if (ctx.funcs.exports?.[name]) return                 // exported → escapes to JS
    const elems = scalarArrayElems(value), props = elems ? null : scalarObjectProps(value)
    if (!(elems ?? props) || (elems ?? props.values).some(e => changes(e, at))) return
    if (elems) arr.set(name, elems); else obj.set(name, props)
    initStmts.set(name, init)
  }
  for (const [name, info] of inlineInit) {
    // a decl-initialized binding that is ALSO assigned is reassigned → not constant.
    if (info && !assigns.has(name)) consider(name, info.value, new Set([info.stmt]), info.stmt)
  }
  for (const [name, list] of assigns) {
    // `var` lowering: exactly one assignment, a matching uninit decl, and no
    // competing inline decl. The assignment must dominate every read — conservatively,
    // it precedes all other module references and the name is unused in any function
    // body (a function could run before the assignment). `let`/`const` need no such
    // guard (TDZ forbids use-before-init).
    if (inlineInit.has(name) || list.length !== 1 || !uninitDecl.has(name)) continue
    const assign = list[0], at = pos.get(assign)
    const refsBefore = moduleStmts.some((s, i) => i < at && s !== uninitDecl.get(name) && refsName(s, name, REFS_IN_EXPR))
    const refsInFn = funcs.some(f => !paramNames(f).includes(name) && funcNodes(f).some(n => refsName(n, name, REFS_IN_EXPR)))
    if (refsBefore || refsInFn) continue
    consider(name, assign[2], new Set([assign, uninitDecl.get(name)]), assign)
  }
  if (!arr.size && !obj.size) return false

  // Every mention outside the binding's init statement(s) — across all module
  // statements and all function bodies — must be a fold-safe static read.
  const checkAll = (name, pred) => {
    const skip = initStmts.get(name)
    return moduleStmts.every(s => skip.has(s) || pred(s))
      && funcs.every(f => paramNames(f).includes(name) || funcNodes(f).every(pred))
  }
  for (const [name, elems] of [...arr]) if (!checkAll(name, n => foldSafeArrayUse(n, name, elems.length))) arr.delete(name)
  for (const [name, props] of [...obj]) {
    const keys = new Set(props.names)
    if (!checkAll(name, n => foldSafeObjectUse(n, name, keys))) obj.delete(name)
  }
  if (!arr.size && !obj.size) return false

  const objects = new Map()
  for (const [name, props] of obj) {
    const fields = new Map()
    props.names.forEach((k, i) => fields.set(k, props.values[i]))
    objects.set(name, fields)
  }
  const rewrite = (n) => rewriteScalarObjectUses(rewriteScalarArrayUses(n, arr), objects)
  // Every init statement (the decl and, for `var`, its lone assignment) is dropped —
  // nothing reads the binding anymore, so no aggregate is built.
  const dropped = new Set()
  for (const name of [...arr.keys(), ...obj.keys()]) for (const s of initStmts.get(name)) dropped.add(s)

  // Rewrite + drop init statements in each module sequence (mutate in place so
  // callers holding `ast`/moduleInits references see the result).
  for (const seq of seqs) {
    if (!Array.isArray(seq) || seq[0] !== ';') continue
    const kept = []
    for (const stmt of seq.slice(1)) {
      if (dropped.has(stmt)) continue
      kept.push(rewrite(stmt))
    }
    seq.splice(1, seq.length - 1, ...kept)
  }
  invalidateProgramFactsCache(...seqs)
  // Rewrite each function body AND its default-parameter expressions, excluding the
  // folded names its params shadow.
  for (const f of funcs) {
    const pn = paramNames(f)
    const shadows = pn.some(p => arr.has(p) || objects.has(p))
    const rw = shadows
      ? (n) => rewriteScalarObjectUses(rewriteScalarArrayUses(n, new Map([...arr].filter(([k]) => !pn.includes(k)))), new Map([...objects].filter(([k]) => !pn.includes(k))))
      : rewrite
    const body = rw(f.body)
    if (body !== f.body) setFuncBody(f, body)
    if (f.defaults) for (const k of Object.keys(f.defaults)) f.defaults[k] = rw(f.defaults[k])
  }
  return true
}

function scalarizeArrayLiterals(node) {
  if (!Array.isArray(node)) return node
  if (node[0] === '=>') {
    const body = scalarizeArrayLiterals(node[2])
    return body === node[2] ? node : [node[0], node[1], body]
  }
  if (node[0] === ';') return scalarizeArrayLiteralSeq(node)
  return rewriteChildren(node, scalarizeArrayLiterals)
}

export const scalarizeFunctionArrayLiterals = () => {
  let changed = false
  for (const func of ctx.funcs.list) {
    if (!func.body || func.raw) continue
    let guard = 0
    while (guard++ < 4) {
      const body = scalarizeArrayLiterals(func.body)
      if (body === func.body) break
      func.body = body
      changed = true
    }
  }
  return changed
}



// === Int-array → Int32Array auto-promotion =================================
//
// A `let xs = [intLit, intLit, …]` binding whose every use is TYPED-compatible
// is rewritten to `let xs = new Int32Array([intLit, …])`. Downstream analysis
// then takes over: valTypeOf → VAL.TYPED, methods dispatch through `.typed:`,
// loops get auto-vectorized via i32x4 (SIMD pass), and the carrier shrinks
// from 8-byte f64 slots to packed i32. The promotion runs after literal
// scalarization (so arrays fully scalarized away are already gone) and before
// typed-array param scalarization (so a freshly-promoted array can still
// participate in subsequent loop unrolling).
//
// Safety: the binding must never appear in a pattern that TYPED can't honor.
// Disqualifiers (each fires per binding name):
//   1. reassignment `xs = …` / compound `xs +=` / `++xs` / `--xs` — TYPED has
//      no value-replacement op; `xs = new TypedArray(…)` would also drop the
//      promoted view's identity.
//   2. element write `xs[k] = v` — TYPED's i32-trunc store would lose
//      fractional/NaN bits that VAL.ARRAY would have preserved.
//   3. method calls outside the read-safe whitelist (push, pop, shift, …) —
//      TYPED arrays are fixed-length; mutators don't exist on the carrier.
//   4. `Array.isArray(xs)` — semantics flip true→false on promotion.
//   5. `…xs` spread / `xs` as call arg / `xs` as return / bare reference in
//      any other position — escape; callee may rely on ARRAY layout.
//   6. captured by a closure / shadowed by an inner decl — same escape
//      reasoning, plus the inner decl could rebind to a non-array.
//
// Elements at init must all be i32-range integer literals. A negative literal
// arrives as `[null, -n]` after prepare's constant folding; intLiteralValue
// recognizes that form. Float literals (`[1, 2.5]`) and out-of-range ints
// (`0x80000000` on the +ve side, etc.) disqualify the array as a whole.

// Methods we promote across. The bar: every entry must have a real `.typed:*`
// emitter in module/typedarray.js. Receiver-flow into chained methods is also
// typed-aware now — `.typed:map`/`.typed:filter`/`.typed:slice` all return
// TYPED carriers, and downstream `.filter`/`.slice`/`.map`/etc. on those
// re-dispatch via emit.js:2211's `.typed:<m>` lookup (VAL.TYPED ⇒ typed
// emitter). Methods missing here (.join, .sort, .reverse, .subarray, .fill,
// .toString, .copyWithin, …) lack a typed emitter — disqualify the candidate.

const _TYPED_SAFE_METHODS = new Set([
  'set',
  'map', 'filter', 'slice',
  'forEach', 'reduce',
  'indexOf', 'includes', 'find', 'findIndex', 'some', 'every',
])

// `.length` is TYPED-aware via core.js:__len (shifts the byte header by
// __typed_shift on TAG=3). `.byteLength`/`.byteOffset`/`.buffer` are
// TYPED-only — a user reading those already expects a typed array, so a
// promotion candidate that hits them is a coincidence we'd rather not
// rely on; disqualify and let them write the TypedArray construction
// themselves.
const _TYPED_SAFE_PROPS = new Set(['length'])
const _TYPED_CALLBACK_METHODS = new Set(['map', 'filter', 'forEach', 'reduce', 'find', 'findIndex', 'some', 'every'])

// Returns the i32-range integer payload of an array-literal element, or null
// if the element isn't a literal integer that fits in i32. Mirrors the shape
// check used by `intLiteralValue` but without the rep-lookup (we're pre-
// analysis here, and want a pure syntactic gate).
const _intArrayLitElems = (expr) => {
  if (!Array.isArray(expr) || expr[0] !== '[') return null
  if (expr.length < 2) return null  // empty literal — low value, skip
  const out = []
  for (let i = 1; i < expr.length; i++) {
    const v = intLiteralValue(expr[i])
    if (v == null) return null
    out.push(v)
  }
  return out
}

// Arithmetic and bitwise operators that always produce a numeric result —
// regardless of operand types — so `name[expr]` is index-safe after promotion.
// Bitwise ops (`&`, `|`, etc.) ToInt32 their operands; pure-arithmetic ops with
// numeric leaves stay numeric. `+` is excluded: `"a" + "b"` is a string.
const _NUMERIC_INDEX_OPS = new Set(['-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>', 'u-', 'u+'])

// Returns true when `key` is provably a numeric index at plan time: an integer
// literal, a local name whose val-type is VAL.NUMBER in `valTypes`, or a
// compound expression that always produces a number (arithmetic/bitwise ops).
// Numeric keys share the array/typed-array index check, including rejection
// of fractions and NaN. Keep other keys out of storage promotion: ordinary
// and integer-indexed objects have different named-property semantics.
const _isNumericKey = (key, valTypes) => {
  if (key == null) return false
  if (nonNegIntLiteral(key) != null) return true           // literal integer
  if (typeof key === 'string') return valTypes?.get(key) === VAL.NUMBER
  if (!Array.isArray(key)) return false
  const op = key[0]
  if (op == null) return typeof key[1] === 'number'        // [null, n] literal
  if (_NUMERIC_INDEX_OPS.has(op)) return true              // always produces Number
  // `+` is numeric only when both operands are proven numeric.
  if (op === '+' && key.length === 3)
    return _isNumericKey(key[1], valTypes) && _isNumericKey(key[2], valTypes)
  return false
}

// Walks `node` and disqualifies every candidate name that appears in an
// unsafe context. `initSet` holds the candidate's own init-decl AST nodes
// (their LHS reference is the binding being defined, not an escape).
const _disqualifyPromotion = (node, candidates, disqualified, initSet, valTypes) => {
  if (initSet.has(node)) {
    // The init decl itself: only walk the RHS (skip the LHS `name`).
    return _disqualifyPromotion(node[2], candidates, disqualified, initSet, valTypes)
  }
  if (typeof node === 'string') {
    // Bare identifier outside any handled parent context — escape.
    if (candidates.has(node)) disqualified.add(node)
    return
  }
  if (!Array.isArray(node)) return
  const op = node[0]

  // Closure body — any candidate referenced inside is captured. Bail without
  // recursing further (we'd otherwise hit the bare-name leaf and disqualify
  // anyway, but this is explicit and avoids walking the inner closure).
  if (op === '=>') {
    for (const n of candidates.keys()) {
      if (!disqualified.has(n) && refsName(node, n, REFS_THROUGH_ARROWS)) disqualified.add(n)
    }
    return
  }

  // Member write target `name.length = n` / `++name.length` — resize is an
  // ARRAY-only op (TYPED is fixed-size); disqualify.
  if (MUTATE_OPS.has(op) &&
      Array.isArray(node[1]) && (node[1][0] === '.' || node[1][0] === '?.') &&
      typeof node[1][1] === 'string' && candidates.has(node[1][1])) {
    disqualified.add(node[1][1])
    for (let i = 2; i < node.length; i++) _disqualifyPromotion(node[i], candidates, disqualified, initSet, valTypes)
    return
  }

  // Property access `name.prop` / `name?.prop`. Bare property reads only —
  // method calls reach here via the `()` handler below (which intercepts
  // before recursing into its callee).
  if ((op === '.' || op === '?.') && typeof node[1] === 'string' && candidates.has(node[1])) {
    if (!_TYPED_SAFE_PROPS.has(node[2])) disqualified.add(node[1])
    return  // node[2] is the property name (string), not an expression — done
  }

  // Method or function call. Two shapes carry the candidate:
  //   `name.method(args)` — receiver at node[1][1]; method whitelist gates.
  //   `f(…, name, …)` / `Array.isArray(name)` — name appears as a plain arg.
  if (op === '()') {
    const callee = node[1]
    // Method call on a candidate receiver.
    if (Array.isArray(callee) && (callee[0] === '.' || callee[0] === '?.') &&
        typeof callee[1] === 'string' && candidates.has(callee[1])) {
      if (!_TYPED_SAFE_METHODS.has(callee[2])) disqualified.add(callee[1])
      // (what a `.slice`, `.map` or `.filter` makes, and what a map may hold: _derivedUses)
      // The callback receives the original receiver, whose Array identity,
      // writable length and element storage must survive when observed.
      else if (_TYPED_CALLBACK_METHODS.has(callee[2]) && callbackReadsArray(node[2], callee[2] === 'reduce' ? 3 : 2)) disqualified.add(callee[1])
      // Walk method args (skip the receiver — already validated above).
      for (let i = 2; i < node.length; i++) _disqualifyPromotion(node[i], candidates, disqualified, initSet, valTypes)
      return
    }
    // Array.isArray flips true→false under promotion.
    // KNOWN GAP (recorded in .work/archive/todo.md, extension-surface archive): a DERIVED value of a
    // promoted array (`s = a.slice(0); Array.isArray(s)`) is not tracked here,
    // so promotion survives and isArray answers false at O2+. Fixing it needs
    // derived-name flow, not a blanket disqualifier (a blanket one regressed
    // the __to_num elision pin) — left as a known gap rather than attempted here.
    if (callee === 'Array.isArray') {
      const raw = node[2]
      const list = raw == null ? [] : (Array.isArray(raw) && raw[0] === ',') ? raw.slice(1) : [raw]
      for (const a of list) {
        if (typeof a === 'string' && candidates.has(a)) disqualified.add(a)
        else _disqualifyPromotion(a, candidates, disqualified, initSet, valTypes)
      }
      return
    }
    // Fall through to generic recursion — `name` as a plain arg will hit the
    // bare-name leaf above and disqualify.
  }

  // Index read `name[k]` — TYPED-safe only when the key is provably numeric.
  // Preserve named-property semantics by disqualifying unknown/string keys.
  // The shared emitter validates numeric keys without truncating them.
  if (op === '[]' && typeof node[1] === 'string' && candidates.has(node[1])) {
    _disqualifyPromotion(node[2], candidates, disqualified, initSet, valTypes)
    if (!_isNumericKey(node[2], valTypes)) disqualified.add(node[1])
    return
  }

  // Element write: `['=', ['[]', name, k], v]` (and compound forms).
  // V1 stays read-only after init — element writes would silently truncate.
  if (ASSIGN_OPS.has(op) && Array.isArray(node[1]) && node[1][0] === '[]' &&
      typeof node[1][1] === 'string' && candidates.has(node[1][1])) {
    disqualified.add(node[1][1])
    _disqualifyPromotion(node[1][2], candidates, disqualified, initSet, valTypes)
    _disqualifyPromotion(node[2], candidates, disqualified, initSet, valTypes)
    return
  }

  // Whole-binding reassign: `name = …` / `name += …` / etc.
  if (ASSIGN_OPS.has(op) && typeof node[1] === 'string' && candidates.has(node[1])) {
    disqualified.add(node[1])
    _disqualifyPromotion(node[2], candidates, disqualified, initSet, valTypes)
    return
  }

  // Pre/post-increment on var or element.
  if (op === '++' || op === '--') {
    const t = node[1]
    if (typeof t === 'string' && candidates.has(t)) { disqualified.add(t); return }
    if (Array.isArray(t) && t[0] === '[]' && typeof t[1] === 'string' && candidates.has(t[1])) {
      disqualified.add(t[1])
      _disqualifyPromotion(t[2], candidates, disqualified, initSet, valTypes)
      return
    }
  }

  // `let`/`const` declaration — the candidate's own init lands here via the
  // initSet branch at the top. Any *other* decl that names a candidate is a
  // shadow (impossible after jz hoists, but defensive) and disqualifies.
  if (op === 'let' || op === 'const') {
    for (let i = 1; i < node.length; i++) {
      const d = node[i]
      if (typeof d === 'string' && candidates.has(d)) disqualified.add(d)
      else if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' &&
               candidates.has(d[1]) && !initSet.has(d)) {
        disqualified.add(d[1])
        _disqualifyPromotion(d[2], candidates, disqualified, initSet, valTypes)
      } else {
        _disqualifyPromotion(d, candidates, disqualified, initSet, valTypes)
      }
    }
    return
  }

  // Spread `…name` — could be in a call, a `[`, or a destructure target.
  if (op === '...' && typeof node[1] === 'string' && candidates.has(node[1])) {
    disqualified.add(node[1])
    return
  }


  // Generic — recurse into children. Bare-name refs at unhandled positions
  // hit the string-leaf branch above and disqualify on contact.
  for (let i = 1; i < node.length; i++) _disqualifyPromotion(node[i], candidates, disqualified, initSet, valTypes)
}

// Array-returning methods from _TYPED_SAFE_METHODS whose RESULT is itself an
// array-shaped value (as opposed to `.indexOf`/`.some`/`.forEach`/… whose
// result is a scalar/undefined and so can never itself face an
// Array.isArray-shaped identity check).
const _DERIVED_ARRAY_METHODS = new Set(['slice', 'map', 'filter'])

// The name a chain of `.slice/.map/.filter` calls starts at where `names` has
// it (`xs.filter(f).map(g)` is `xs`'s), else null: a value the promotion of
// that name makes a typed array.
const _derivedBase = (node, names) => {
  while (Array.isArray(node) && node[0] === '()' && Array.isArray(node[1]) && (node[1][0] === '.' || node[1][0] === '?.') &&
      _DERIVED_ARRAY_METHODS.has(node[1][2])) {
    const recv = node[1][1]
    if (typeof recv === 'string') return names.has(recv) ? recv : null
    node = recv
  }
  return null
}

// Every name a derived value is bound to (`let ys = xs.filter(f).map(g)`, a
// bare `ys = xs.slice(0)`: `var`'s hoist-then-assign and a rest pattern,
// `const [...x] = [1]`, desugar to one), with the candidates it derives from
// and the declarators that bind it: name → { roots, decls }. A derived name
// holds no literal of its own and is never rewritten, but its value is a
// typed array once a root is promoted, so a use that tells one from an Array
// disqualifies each root. To a fixed point: a loop may bind a name from one
// derived below it.
const _collectDerivedArrayNames = (body, candidates, derived) => {
  const names = { has: n => candidates.has(n) || derived.has(n) }
  const register = (d) => {
    if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string') return false
    const base = _derivedBase(d[2], names)
    if (base == null) return false
    let entry = derived.get(d[1]), grew = false
    if (!entry) { derived.set(d[1], entry = { roots: new Set(), decls: new Set() }); grew = true }
    for (const root of candidates.has(base) ? [base] : derived.get(base).roots) if (!entry.roots.has(root)) { entry.roots.add(root); grew = true }
    entry.decls.add(d)
    return grew
  }
  for (let grew = true; grew;) {
    grew = false
    walkAst(body, { enter: node => {
      const op = node[0]
      if (op === '=>') return false
      if (op === 'let' || op === 'const') { for (let i = 1; i < node.length; i++) if (register(node[i])) grew = true }
      else if (op === '=' && register(node)) grew = true
    } })
  }
}

// A `.slice`, `.map` or `.filter` of a promoted array is a typed array where
// the source made an Array. It stands where every use of it is one a typed
// array answers as an Array does (its length, a numeric index, a method
// promotion crosses, a binding walked as a derived name, a dropped value) and
// a map's results are the words an Int32Array holds (summary `elemNumsOfExpr`:
// an Array's map keeps a fraction, a boolean, a sum past the word, where the
// typed map stores each as an int32). `roots(name)` are the candidates a base
// name derives from.
const _derivedUses = (node, names, roots, disqualified, valTypes, view, callee = false) => {
  if (!Array.isArray(node) || node[0] === '=>') return
  const op = node[0]
  // (a chain's callback handed its receiver observes the typed array itself)
  if (op === '()' && Array.isArray(node[1]) && (node[1][0] === '.' || node[1][0] === '?.') && _TYPED_CALLBACK_METHODS.has(node[1][2])) {
    const base = _derivedBase(node[1][1], names)
    if (base != null && callbackReadsArray(node[2], node[1][2] === 'reduce' ? 3 : 2)) for (const r of roots(base)) disqualified.add(r)
  }
  for (let i = 1; i < node.length; i++) {
    const c = node[i], base = _derivedBase(c, names)
    if (base != null) {
      const safe = op === ';' || op === '{}'
        || op === '=' && i === 2 && typeof node[1] === 'string'
        || (op === '.' || op === '?.') && i === 1 && (callee ? _TYPED_SAFE_METHODS : _TYPED_SAFE_PROPS).has(node[2])
        || op === '[]' && i === 1 && _isNumericKey(node[2], valTypes)
      if (!safe || c[1][2] === 'map' && !nrWord(view?.elemNumsOfExpr(c))) for (const r of roots(base)) disqualified.add(r)
    }
    _derivedUses(c, names, roots, disqualified, valTypes, view, op === '()' && i === 1)
  }
}

// Walk `body` to collect every `let X = [intLit, …]` candidate. Each entry
// carries the exact init-decl AST node so the disqualifier can skip the
// binding's own LHS reference (which would otherwise look like a reassign).
const _collectIntArrayCandidates = (node, candidates) => walkAst(node, { enter: node => {
  const op = node[0]
  if (op === '=>') return false
  if (op === 'let' || op === 'const') {
    for (let i = 1; i < node.length; i++) {
      const d = node[i]
      if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string') continue
      const elems = _intArrayLitElems(d[2])
      if (elems == null) continue
      // jz hoists `let` to function scope — duplicate candidate-name collisions
      // shouldn't happen, but if they do the second wins (disqualifyPromotion
      // will mark both via the shadow rule).
      candidates.set(d[1], { initDecl: d, elems })
    }
  }
} })

// Rewrite `let name = [...]` → `let name = new Int32Array([...])` for every
// validated candidate. Preserves the original element AST nodes so the
// downstream `Int32Array.from` lowering picks up its existing static-data
// segment / per-element-store fast paths.
const _rewritePromoted = (node, validated, initSet) => {
  if (!Array.isArray(node)) return { node, changed: false }
  const op = node[0]
  if (op === '=>') {
    // Closures don't reach validated bindings (we disqualified on capture).
    // Still recurse — a nested closure may itself hold a promotable.
    let changed = false
    const out = [op]
    for (let i = 1; i < node.length; i++) {
      const r = _rewritePromoted(node[i], validated, initSet)
      if (r.changed) changed = true
      out.push(r.node)
    }
    return changed ? { node: out, changed: true } : { node, changed: false }
  }
  let changed = false
  const out = [op]
  for (let i = 1; i < node.length; i++) {
    const child = node[i]
    if ((op === 'let' || op === 'const') && Array.isArray(child) && child[0] === '=' &&
        typeof child[1] === 'string' && validated.has(child[1]) && initSet.has(child)) {
      const newRhs = ['()', 'new.Int32Array', child[2]]
      out.push(['=', child[1], newRhs])
      changed = true
      continue
    }
    const r = _rewritePromoted(child, validated, initSet)
    if (r.changed) changed = true
    out.push(r.node)
  }
  return changed ? { node: out, changed: true } : { node, changed: false }
}

const promoteIntArrayLiteralsInBody = (body) => {
  const candidates = new Map()
  _collectIntArrayCandidates(body, candidates)
  if (!candidates.size) return { node: body, changed: false }
  const initSet = new Set()
  for (const { initDecl } of candidates.values()) initSet.add(initDecl)
  // valTypes from analyzeValueFacts gives per-local VAL.* kinds, used by
  // _disqualifyPromotion to prove index keys are numeric (see _isNumericKey).
  const { valTypes } = analyzeValueFacts(body)
  const disqualified = new Set()
  _disqualifyPromotion(body, candidates, disqualified, initSet, valTypes)

  // Derived values: a name bound to a candidate's `.slice/.map/.filter` is
  // walked by the same disqualifier as a candidate of its own, a hit passing
  // to each root it derives from, and every such call is checked where it
  // stands (_derivedUses). Both only ever remove a candidate.
  const derived = new Map()
  _collectDerivedArrayNames(body, candidates, derived)
  if (derived.size) {
    const derivedInitSet = new Set()
    for (const { decls } of derived.values()) for (const d of decls) derivedInitSet.add(d)
    const derivedDisqualified = new Set()
    _disqualifyPromotion(body, derived, derivedDisqualified, derivedInitSet, valTypes)
    for (const name of derivedDisqualified) for (const root of derived.get(name).roots) disqualified.add(root)
  }
  const names = { has: n => candidates.has(n) || derived.has(n) }
  _derivedUses(body, names, n => candidates.has(n) ? [n] : derived.get(n).roots, disqualified, valTypes, ctx.summary?.at(body))

  const validated = new Set()
  for (const name of candidates.keys()) if (!disqualified.has(name)) validated.add(name)
  if (!validated.size) return { node: body, changed: false }
  return _rewritePromoted(body, validated, initSet)
}

// On the first successful promotion, pull in the typedarray module so the
// emitted `new.Int32Array` callee has a registered emitter. Calling
// `includeModule('typedarray')` on a no-op (already loaded) is cheap.
export const promoteIntArrayLiterals = () => {
  let changed = false
  for (const func of ctx.funcs.list) {
    if (!func.body || func.raw) continue
    const r = promoteIntArrayLiteralsInBody(func.body)
    if (r.changed) {
      setFuncBody(func, r.node)
      if (!changed) includeModule('typedarray')
      changed = true
    }
  }
  return changed
}

export const scalarizeFunctionObjectLiterals = () => {
  let changed = false
  for (const func of ctx.funcs.list) {
    if (!func.body || func.raw) continue
    let guard = 0
    while (guard++ < 4) {
      // The use validator proves nonescape and supported replacement together;
      // the general escape census intentionally treats every reassignment as escape.
      const body = scalarizeObjectLiterals(func.body, scalarObjectFacts(func.body))
      if (body === func.body) break
      setFuncBody(func, body)
      changed = true
    }
  }
  return changed
}
