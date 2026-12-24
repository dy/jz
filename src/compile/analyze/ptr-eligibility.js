/**
 * Per-function pointer eligibility passes — which locals are stored
 * as an unboxed i32 pointer offset (unboxPointers) and plan-time ptrKind
 * inheritance for decl aliases (inheritPtrAliases). Grouped together: both are per-
 * function pointer-representation eligibility analyses, imported together
 * at every call site (index.js). Split out of analyze.js (pipeline-
 * minimality slice); see analyze.js's module header for the full split
 * rationale and `.work/archive/analyze-traversals.md` for the traversal inventory.
 *
 * @module compile/analyze/ptr-eligibility
 */
import { isI32, projectedElementInit, walkAst } from '../../ast.js'
import { ctx } from '../../ctx.js'
import { VAL, repOfGlobal, updateRep } from '../../reps.js'
import { typedStorageCtorFromContext } from '../../typed-context.js'
import { typedElemAux } from '../../../layout.js'
import { valOf as summaryVal, K, hasTag } from '../../summary/index.js'
import { inBoundsArrIdx } from '../../type/canonical-bounds.js'
import { scanBindingUses, USE, BINDING_USE_INIT, BINDING_USE_USES, BINDING_USE_KIND, BINDING_USE_NULL_CMP } from '../analyze-scans.js'

// A directly-uint32 expression: `x >>> 0` (zero-fill shift) or a call to a function
// already proven `unsignedResult`. Such a value lives in i32 but ranges [0, 2^32),
// so signed i32 ops on it are wrong — exprType widens its arithmetic to f64 to
// match emit (which reboxes via `f64.convert_i32_u`). Unsignedness through a local
// assignment is intentionally not tracked here — kept in lockstep with narrow.js's
// `isUnsignedTail`, so emit and exprType agree (no trunc_sat saturation).

// `analyzeBody` was inlined to `analyzeBody(body).locals` at its three real
// call sites in src/compile.js and src/narrow.js — the one-line facade existed
// only as a historical surface and obscured the unified-walk relationship.

/**
 * Identify locals that can be stored as an unboxed i32 pointer offset instead of
 * a NaN-boxed f64. Static type is tracked out-of-band so reads skip `__ptr_offset`
 * and `__ptr_type` entirely and writes unbox once at the assignment site.
 *
 * Criteria — the local must be:
 *   - declared once with `let`/`const`, never reassigned or compound-assigned
 *   - valType is an unambiguous non-forwarding pointer kind:
 *       OBJECT, SET, MAP, CLOSURE, TYPED, BUFFER
 *     (excluded: ARRAY — forwards on realloc; STRING — SSO/heap dual encoding.)
 *   - initialized from a form that guarantees a fresh, non-null pointer of that VAL:
 *       OBJECT ← `{…}`
 *       SET    ← `new Set(...)`
 *       MAP    ← `new Map(...)`
 *       CLOSURE← `=>` literal
 *       BUFFER ← `new ArrayBuffer(...)`
 *       TYPED  ← `new XxxArray(...)` / method returning typed array
 *                (`new DataView(...)` is TYPED but stays boxed — no elem aux)
 *   - not captured in boxed storage (boxed locals stay f64 for the heap slot)
 *   - never compared to null/undefined (we lose the nullish NaN representation)
 *
 * Returns Map<name, VAL> of locals to unbox (unboxPointers gives them their storage).
 */
// The size tier keeps an object boxed where it leaves as a value (a key, an
// argument, an element) more than half as often as a member reads through it:
// each value use reboxes the offset (four bytes more than the box's own read),
// each member use spares the box's unwrap (two). A table stays an offset: its
// probes take one (module/collection/forms.js).
const BOXED_USES = new Set([USE.CALL_ARG, USE.RETURN, USE.BARE, USE.CONCAT, USE.CAPTURE])
const MEMBER_USES = new Set([USE.MEMBER_R, USE.MEMBER_W, USE.MEMBER_CALL])
const reboxCostsMore = (uses) => {
  let member = 0, value = 0
  for (const u of uses) { const k = u[BINDING_USE_KIND]; if (MEMBER_USES.has(k)) member++; else if (BOXED_USES.has(k)) value++ }
  return member < 2 * value
}

function unboxablePtrs(body) {
  const { locals, boxed } = ctx.func
  const lean = !!ctx.transform.optimize?.leanRuntime
  // The body's own tracker, else the program summary: a binding whose every
  // assignment the whole program agrees is one pointer kind (a typed field
  // read through a parameter, `const b = o.buf`) is that kind here too.
  const valOf = name => ctx.func.localReps?.get(name)?.val ?? (ctx.summary ? summaryVal(ctx.summary.kindOf(name)) : null)
  const summary = ctx.summary?.at(ctx.func.current)
  const UNBOXABLE_KINDS = new Set([VAL.OBJECT, VAL.SET, VAL.MAP, VAL.BUFFER, VAL.TYPED, VAL.CLOSURE, VAL.DATE])

  // RHS must produce a fresh, non-null pointer of the declared VAL kind.
  //   OBJECT  ← `{…}`
  //   CLOSURE ← `=>`
  //   SET/MAP/BUFFER/TYPED ← `new X(...)`
  // Validating the exact ctor→VAL match keeps the analysis tied to valTypeOf, so when
  // that helper grows (e.g. `Array.from` → ARRAY), we don't drift out of sync.
  // `arr[i]` reads a present element when the summary rules out a nullish or
  // absent value, or when the only absence is an index past the end (no holes)
  // and the index is proven in bounds (canonical-bounds' loop proofs).
  const presentElementRead = (expr, r) => {
    const k = summary?.kindOfExpr(expr)
    if (k == null || hasTag(k, K.NULLISH)) return false
    if (!hasTag(k, K.ABSENT)) return true
    return !r.arrayHoles && typeof expr[2] === 'string' && inBoundsArrIdx(ctx).has(expr[1] + '\x00' + expr[2])
  }
  const isFreshInit = (expr, kind, unionCursor = false) => {
    if (!Array.isArray(expr)) return false
    if (kind === VAL.OBJECT) {
      // A spread can clone an object of unknown schema. Its aux bits must
      // survive; an offset alone would rebox it with schema zero.
      if (expr[0] === '{}') return !expr.slice(1).some(p => Array.isArray(p) && p[0] === '...')
      // Call to a narrow-ABI'd helper: returns i32 ptr-offset of the same VAL kind.
      // Unboxing skips the f64-rebox at the callsite. Verifying via sig (not just
      // valResult) ensures the call already produces an i32 — which dual-write picks
      // up to bind ptrKind/schemaId on the local.
      if (expr[0] === '()' && typeof expr[1] === 'string') {
        const f = ctx.funcs.map?.get(expr[1])
        return f?.sig?.ptrKind === kind
      }
      // `let p = arr[i]` where arr has a known elem schema: the runtime helper
      // returns f64 (NaN-box of an OBJECT pointer), but its low 32 bits are
      // exactly the pointer offset. Dual-write coerces once via reinterpret/wrap;
      // subsequent `p.x` reads then become direct `f64.load offset=K (local.get $p)`
      // (since ptrOffsetIR sees ptrKind=OBJECT and skips the per-access wrap).
      if (expr[0] === '[]' && typeof expr[1] === 'string') {
        const r = ctx.func.localReps?.get(expr[1])
        if (r?.arrayElemSchema != null) return presentElementRead(expr, r)
        // Closed-union element: the member schema lives in the box's aux
        // bits and a raw offset cannot carry it back (a rebox would stamp
        // schema 0, and a dynamic read then misses every other member's
        // props). Only a union the packed carrier admitted is unboxed: its
        // cursor is a cell address whose reads resolve statically.
        return (r?.arrayElemSchemaSet?.length ?? 0) >= 2 && !!unionCursor && presentElementRead(expr, r)
      }
      return false
    }
    if (kind === VAL.CLOSURE) return expr[0] === '=>'
    if (expr[0] === '()' && typeof expr[1] === 'string') {
      const callee = expr[1]
      if (callee.startsWith('new.')) {
        if (kind === VAL.SET) return callee === 'new.Set'
        if (kind === VAL.MAP) return callee === 'new.Map'
        if (kind === VAL.DATE) return callee === 'new.Date'
        if (kind === VAL.BUFFER) return callee === 'new.ArrayBuffer'
        if (kind === VAL.TYPED) return callee.endsWith('Array') && callee !== 'new.ArrayBuffer'
      }
      // Call to narrow-ABI'd helper of matching VAL kind.
      const f = ctx.funcs.map?.get(callee)
      if (f?.sig?.ptrKind === kind) return true
    }
    // Constructor provenance describes storage, not presence: a field or
    // indexed read can carry the same ctor and still return undefined.
    if (kind === VAL.TYPED && (expr[0] === '()' || summary?.mayBeNullishExpr(expr) === false) &&
        typedStorageCtorFromContext(ctx, expr)) return true
    return false
  }
  // A policy over `scanBindingUses`: an UNBOXABLE-kind `let/const` local with a
  // fresh-pointer initializer stays unboxable unless some use forbids it. The
  // only forbidding uses are a reassignment (`=`/compound/`++`/`--`) or a
  // null/undefined comparison (an unboxed pointer has no nullish NaN form).
  // Closure captures do not disqualify — a capture-*mutated* local is already
  // in `boxed`, and a capture-*read* leaves the pointer in its own slot.
  const result = new Map()
  for (const [name, s] of scanBindingUses(body)) {
    const vt = valOf(name)
    if (!UNBOXABLE_KINDS.has(vt)) continue
    if (locals.get(name) !== 'f64') continue
    if (boxed?.has(name)) continue
    if (!isFreshInit(s[BINDING_USE_INIT], vt, !!ctx.schema?.inlineUnionCursors?.get(ctx.func.current)?.has(name))) continue
    const ok = s[BINDING_USE_USES].every(u =>
      u[BINDING_USE_KIND] !== USE.REASSIGN &&
      !(u[BINDING_USE_KIND] === USE.COMPARE && u[BINDING_USE_NULL_CMP]))
    if (ok && !(lean && vt === VAL.OBJECT && reboxCostsMore(s[BINDING_USE_USES]))) result.set(name, vt)
  }
  return result
}

/** Store each pointer local of `body` that never leaves one kind as its raw i32 offset, with what
 *  boxes it again on its rep: an object's layout, a typed array's element constructor (which its raw
 *  loads read too). One that nothing tells that of stays boxed, but a union's cursor, which has no
 *  one layout and is never boxed. */
export function unboxPointers(body) {
  const unions = ctx.schema.inlineUnionCursors?.get(ctx.func.current)
  for (const [name, kind] of unboxablePtrs(body)) {
    const fields = { ptrKind: kind }
    if (kind === VAL.DATE) fields.ptrAux = ctx.schema.ensureDateSid()
    else if (kind === VAL.OBJECT && !unions?.has(name)) {
      // (the pointer is present, whatever the summary leaves open of an element its loop bounds)
      const sid = ctx.schema.readSidOf(name)
      if (sid == null) continue
      fields.ptrAux = fields.schemaId = sid
    } else if (kind === VAL.TYPED) {
      // The body's own constructor, else the program summary's (a typed field read through a parameter).
      let ctor = ctx.func.typedElem?.get(name)
      if (ctor == null && (ctor = ctx.summary?.at(ctx.func.current).typedCtorOf(name))) (ctx.func.typedElem ||= new Map()).set(name, ctor)
      const aux = typedElemAux(ctor)
      if (aux == null) continue
      fields.ptrAux = aux
    }
    ctx.func.locals.set(name, 'i32')
    updateRep(name, fields)
  }
}

/**
 * Plan-time ptrKind inheritance for decl inits (slice-4 P1 predictor).
 *
 * The class `unboxPointers` rejects but emit resolves anyway: a `let/const`
 * whose init VALUE is already an unboxed pointer, where the binding itself is
 * later reassigned — radixsort's ping-pong (`let a = src, b = tmp; …
 * const t = a; a = b; b = t`). analyzeBody types the local i32 (RHS is an i32
 * pointer), so without the inherited ptrKind a read reboxes numerically
 * instead of via reinterpret.
 *
 * Predicts exactly what emitDecl's `val.ptrKind` observes, from the same
 * sources it derives from:
 *   bare local  → readVar tag: repOf(y).ptrKind, aux = ptrAux ?? schema.idOf(y)
 *                 (intConst substitution carries no tag — mirrored)
 *   bare global → tag iff i32-stored && repOfGlobal(y).ptrKind (constInts /
 *                 constNums substitutions carry no tag — mirrored)
 *   direct call → attachSigMeta: ctx.funcs.map.get(f).sig.ptrKind / ptrAux
 *
 * Program-order walk so alias chains (`a ← src; t ← a`) resolve through reps
 * exactly as sequential emitDecl calls would; nested '=>' bodies are skipped
 * (each closure runs its own plan pass). Names written here are recorded in
 * `ctx.func.p1Predicted`; the emit site ASSERTS agreement (both directions)
 * under JZ_DEBUG_INVARIANTS instead of writing.
 */
export function inheritPtrAliases(body, locals, boxed) {
  const isGlobalName = n => ctx.scope.globals.has(n) && !locals?.has(n) &&
    !ctx.func.current?.params?.some(p => p.name === n)
  const predictPtr = init => {
    if (typeof init === 'string') {
      const y = init
      if (boxed?.has(y)) return null
      if (isGlobalName(y)) {
        if (ctx.scope.constInts?.get?.(y) != null && isI32(ctx.scope.constInts.get(y))) return null
        if (ctx.scope.constNums?.get?.(y) != null) return null
        if ((ctx.scope.globalTypes.get(y) || 'f64') !== 'i32') return null
        const g = repOfGlobal(y)
        return g?.ptrKind != null ? { ptrKind: g.ptrKind, ptrAux: g.ptrAux ?? null } : null
      }
      const r = ctx.func.localReps?.get(y)
      if (r?.intConst != null) return null
      if (r?.ptrKind != null) return { ptrKind: r.ptrKind, ptrAux: r.ptrAux ?? ctx.schema.idOf?.(y) ?? null }
      return null
    }
    if (Array.isArray(init) && init[0] === '()' && typeof init[1] === 'string') {
      const f = ctx.funcs.map?.get(init[1])
      if (f?.sig?.ptrKind != null) return { ptrKind: f.sig.ptrKind, ptrAux: f.sig.ptrAux ?? null }
    }
    return null
  }
  const predicted = (ctx.func.p1Predicted ??= new Set())
  walkAst(body, { enter: node => {
    const op = node[0]
    if (op === '=>') return false
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string') continue
        const name = d[1]
        if (locals.get(name) !== 'i32' || boxed?.has(name)) continue
        if (ctx.func.localReps?.get(name)?.ptrKind != null) continue
        const p = predictPtr(d[2])
        if (!p) continue
        updateRep(name, { ptrKind: p.ptrKind })
        predicted.add(name)
        if (p.ptrAux != null) {
          updateRep(name, { ptrAux: p.ptrAux })
          // The alias belongs to this function's representation plan. Publishing
          // it in schema.vars leaks a specialized variant's layout into the
          // unspecialized body, whose identically named local may hold a dict.
          if (p.ptrKind === VAL.OBJECT && !ctx.schema.poisoned?.has(name)) {
            updateRep(name, { schemaId: p.ptrAux })
          }
        }
      }
      return false
    }
  } })
}

/** Settle an admitted cursor's storage on its published plan: a local
 *  `const o = rows[i]` the inline registry admitted holds a packed-cell
 *  address. Only present cursors take raw i32 storage; an unbounded read
 *  must retain the boxed undefined value until a projection checks it. A
 *  cursor the next statement projects first is present: its element read
 *  throws for absence itself (emit/dispatch.js `throwAbsent`). */
export function unboxAdmittedCursors(ctx, plan, func, cursors) {
  const data = ctx.plans.functionData.get(plan)
  if (!data) return
  const params = new Set((func.sig?.params || []).map(p => p.name))
  const view = ctx.summary?.at(func.sig)
  let projected = null
  for (const name of cursors.keys()) {
    if (params.has(name) || data.boxed?.has(name) || data.locals.get(name) !== 'f64') continue
    const rep = data.localReps?.get(name)
    if (rep?.val !== VAL.OBJECT || rep.ptrKind != null) continue
    if (view?.mayBeNullishExpr(name) !== false) {
      projected ??= projectedCursors(func.body)
      const init = projected.get(name), k = init && view?.kindOfExpr(init)
      if (k == null || hasTag(k, K.NULLISH)) continue
      ;(data.projectedCursors ??= new Set()).add(name)
    }
    data.locals.set(name, 'i32')
    rep.ptrKind = VAL.OBJECT
  }
}

/** The `const p = a[i]` bindings of a body whose next statement reads a field
 *  of `p` first (ast.js projectedElementInit), each with its element read.
 *  A name declared more than once is left out. */
function projectedCursors(body) {
  const out = new Map(), decls = new Map()
  walkAst(body, { enter: node => {
    if (node[0] === '=>') return false
    if (node[0] === 'let' || node[0] === 'const')
      for (let i = 1; i < node.length; i++)
        if (Array.isArray(node[i]) && node[i][0] === '=' && typeof node[i][1] === 'string')
          decls.set(node[i][1], (decls.get(node[i][1]) ?? 0) + 1)
    if (node[0] === ';') for (let i = 1; i + 1 < node.length; i++) {
      const init = projectedElementInit(node[i], node[i + 1])
      if (init) out.set(node[i][1][1], init)
    }
  } })
  for (const name of out.keys()) if (decls.get(name) !== 1) out.delete(name)
  return out
}
