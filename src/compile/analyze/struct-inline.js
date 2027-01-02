/**
 * Whole-program SRoA eligibility for single-schema `Array<S>` bindings (the
 * structInline carrier). Split out of analyze.js along the "struct-inline"
 * seam (pipeline-minimality slice); see analyze.js's module header for the
 * full split rationale and `.work/archive/analyze-traversals.md` for the traversal
 * inventory.
 *
 * An uncertain index carries boxed undefined until a field projection checks presence; layout
 * admission alone never authorizes a raw pointer local. Receiver captures retain the packed slot
 * layout, including common fields of admitted unions, so bounds checks cannot redirect packed cells
 * through ordinary object loads.
 *
 * @module compile/analyze/struct-inline
 */
import { ASSIGN_OPS, walkAst, eachRef, refsName, some, REFS_IN_EXPR, REFS_THROUGH_ARROWS } from '../../ast.js'
import { ctx } from '../../ctx.js'
import { K, core, tagOf } from '../../summary/kind.js'
import { forEachFunctionPlanRep, functionPlanRepField } from '../function-plan.js'
import { isExported } from '../func-exports.js'
import { staticArrayElems, objLiteralSchemaId, inplaceKey } from '../../static.js'
import { WORD } from '../../summary/num-range.js'

const NO_PARAMS = new Map(), NO_KS = []

/**
 * Whole-program SRoA eligibility — decides which object schemas may back an
 * `Array<S>` with the `structInline` carrier (the K f64 schema fields inlined
 * per element, no per-row heap object). Writes `ctx.schema.inlineArray:
 * Set<sid>`, read by the array push / index / length codegen.
 *
 * Default-disqualify: a schema is inlinable only when *every* observed use of
 * every `Array<S>` binding — across all user functions and module inits — is
 * one the structInline codegen handles. A missed or unrecognized use poisons
 * the schema, so the worst outcome is a lost optimization, never a stride
 * mismatch (miscompile).
 *
 * Handled uses of an `Array<S>` binding `a`:
 *   - decl/reassign from `[]` (empty), a call returning `Array<S>`, or an alias
 *   - `a.push({S-literal})`        — struct push (K-cell store)
 *   - `a.length`                  — physical len / K
 *   - `a[i]` consumed as `const p = a[i]` cursor, or directly `a[i].field`
 *   - `a` passed where the callee param is `Array<S>` (paramReps agreement)
 *   - `return a` when the enclosing function returns `Array<S>`
 * A cursor `p` (`const p = a[i]`) may only be read/written as `p.field`.
 * Anything else — bare ref, value escape, other array method, `a[i] = …`
 * element-replace — poisons S.
 *
 * Reads codegen truth: a binding is `Array<S>` iff its settled rep
 * (the opaque FunctionPlan's local-rep projection) carries
 * `arrayElemSchema = S` — the exact facts the emitter installs — so analysis
 * and emission never disagree on
 * which bindings are inline-carried.
 *
 * Every frame that can see an inline value is walked. A named function owns
 * its `Array<S>` bindings. The module's top-level statements (entry and
 * imported) and closure bodies own none: their reps settle after this pass, so
 * the emitter never gives them the carrier (static.js `carrierFrame`), and
 * they are walked as consumers only: an `Array<S>`-returning call outside a
 * sanctioned position, a plain argument for an `Array<S>` parameter, or a
 * captured tracked array poisons S. A function whose callers no walk sees
 * (an export, called by the host; an address-taken function, called through a
 * closure, a callback or a table) has no sanctioned boundary: its `Array<S>`
 * result and parameters poison S.
 */
export function structInlinePass(programFacts) {
  const inlineArray = ctx.schema?.inlineArray
  if (!inlineArray || !ctx.schema?.list) return null
  const { paramReps } = programFacts
  const addressTaken = programFacts.programIndex?.addressTaken
  const cand = new Set()      // sids observed as an `Array<S>` element schema
  // env-gated debug — dist/jz.js runs in browsers where `process` doesn't
  // exist, and WASI hosts strip `process.env`
  const DBG = typeof process !== 'undefined' && process.env?.JZ_DBG_INLARR
  const black = new Set()     // sids disqualified by some use

  const propsOf = (sid) => ctx.schema.list[sid] || []
  const inSchema = (sid, p) => typeof p === 'string' && propsOf(sid).includes(p)
  const isStrLit = (k) => Array.isArray(k) && k[0] === 'str' && typeof k[1] === 'string'

  // Argument list of a `['()', callee, argNode]` call node.
  const argsOf = (node) => {
    const a = node[2]
    return a == null ? [] : (Array.isArray(a) && a[0] === ',') ? a.slice(1) : [a]
  }


  const cursorsByFunc = new Map()   // sig → Map<name, sid> — feeds inlineCellCursors
  const bracketKeyed = new Set()    // sids with `p['x']` cursor reads — those route
                                    // through the boxed dyn path (f64 slots), so
                                    // they stay on f64 cells (no i32 packing)

  // References to records. A value of a schema S needs no more than the
  // address of its fields where every use of it is a field read or write, an
  // identity compare, a binding whose own uses are such, or a parameter of a
  // function the walk resolves (a direct call, a method of S's class) whose
  // uses are such: then an element of an `Array<S>` is its cells' address and
  // nothing reads the header it does not have. Each frame's walk reports what
  // flows where; `finish` decides the parameters as a whole-program fixpoint
  // and poisons a schema whose element reaches a parameter that is not safe.
  //   params:    fn → { sids: Map<k, sid>, unsafe: Set<k>, returned: Set<k>,
  //              flows: [[k, callee, j, kept]], self: every path returns parameter 0 }
  //   elemFlows: [sid, callee, j, kept], an element reference handed to a parameter
  //              (`kept`: the call's value is used, so a returned parameter is not safe)
  //   factories: fn → pending, a function whose every return is one fresh
  //              instance no other reference holds (a class's factory)
  //   pushes:    pending, a push that copies a fresh instance into the array
  // A pending holds what its verdict waits on: the parameters its value is
  // handed to (`flows`) and what makes it (`makes`: a factory, or a method
  // returning its receiver, `new Q().setFromEuler(e)`).
  const params = new Map(), elemFlows = [], factories = new Map(), pushes = []
  // Schemas whose cells some reference reads beside a cursor of the array (a
  // parameter, a binding that may hold a heap instance, a copied instance): a
  // heap instance keeps f64 slots, so the cells do too (no i32 packing).
  const noPack = new Set()
  // A no-array frame needs the call-composition walk ONLY when some function
  // program-wide returns an `Array<S>` (its result could flow into an
  // un-sanctioned call position here), OR some function's PARAM carries an
  // arrayElemSchema fact (a fresh array-literal argument built right at a
  // call site — `pick([{gain: 2}])` — is a live structInline hazard even
  // when the CALLER tracks no arrays of its own and nothing returns one:
  // inferArrElemSchema's cross-call fixpoint seeds a param's arrayElemSchema
  // from the literal argument's own element shapes, not only by forwarding
  // an Array<S> return). With neither condition, no call anywhere can carry
  // or receive an inline array, so the walk is a guaranteed no-op — skip it
  // (compile-time: the self-compile compiler has hundreds of array-free
  // frames whose full-body walk was pure waste).
  const anyArrRetFn = ctx.funcs.list.some(f => f?.arrayElemSchema != null && !f.raw)
  const anyParamArrFn = paramReps != null &&
    [...paramReps.values()].some(m => m && [...m.values()].some(r => r?.arrayElemSchema != null))
  // Per-function summary collection: runs inside the analyzeFuncs loop, right
  // after this function's plan publishes, while its body and settled reps are
  // hot. Every fact read here (callee arrayElemSchema, paramReps rows, schema
  // censuses, constInts) settles before that loop starts, so collection sees
  // the same values the retired post-analyze sweep saw.
  const collect = (func) => {
    const functionPlan = ctx.plans.functions.get(func)
    const body = func?.body
    if (func?.raw || body == null || typeof body !== 'object') return

    // `Array<S>` bindings of this function (codegen truth) and their schemas.
    // FunctionPlan stays opaque: iterate names and read detached scalar fields.
    const arrName = new Map()       // name → sid
    forEachFunctionPlanRep(ctx, functionPlan, name => {
      const sid = functionPlanRepField(ctx, functionPlan, name, 'arrayElemSchema')
      if (sid == null || (propsOf(sid).length || 0) < 1) return // K=0 — not inlinable
      cand.add(sid)
      arrName.set(name, sid)
    })
    // Callers no walk sees (the host for an export; a closure call, callback
    // or table for an address-taken function) read the result and pass the
    // arguments as plain arrays.
    if (isExported(func) || addressTaken?.has(func.name)) {
      if (func.arrayElemSchema != null) black.add(func.arrayElemSchema)
      for (const p of func.sig.params) if (arrName.has(p.name)) black.add(arrName.get(p.name))
    }
    // The parameters of one record schema: each may take a reference.
    const view = ctx.summary?.at(func.sig), pref = new Map()
    func.sig.params.forEach((p, k) => { const sid = oneShape(view, p.name); if (sid != null && !arrName.has(p.name)) pref.set(p.name, [k, sid]) })
    verifyFrame(body, arrName, functionPlan, func.sig, func.arrayElemSchema, func.defaults, func.name, pref, oneShapeResult(func))
  }

  // The one record schema the summary gives an expression, or null.
  function oneShape(view, e) {
    const k = view?.kindOfExpr(e)
    if (k == null || tagOf(core(k)) !== K.OBJECT) return null
    const s = view.shapesOfExpr(e)
    return s?.length === 1 && propsOf(s[0]).length >= 1 ? s[0] : null
  }
  // The schema a function's result has where it may be a factory of one.
  const oneShapeResult = (func) => func.sig?.ptrAux != null && propsOf(func.sig.ptrAux).length >= 1 ? func.sig.ptrAux : null
  // The one function `r.m(…)` calls on a reference of schema `sid`: its
  // class's method, where no own property of the name may shadow it.
  function methodOf(sid, m) {
    if (typeof m !== 'string' || ctx.summary?.memberMayBeOwn?.(m)) return null
    const brand = ctx.schema.brandOf?.(sid), entry = brand ? ctx.transform.classes?.get(brand) : null
    const fn = entry?.methods.get(m)
    return typeof fn === 'string' && ctx.funcs.map?.has(fn) ? fn : null
  }

  // The walk of one frame: a function's body and parameter defaults with its
  // tracked bindings, or a top-level statement list with none (`ret` null: no
  // caller of a module or a closure body agrees on a result fact). `pref`
  // names the frame's parameters of one record schema (name → [k, sid]),
  // `factorySid` the schema its result has where it may be a factory.
  function verifyFrame(body, arrName, functionPlan, sig, ret, defaults, fname, pref = NO_PARAMS, factorySid = null) {
    // A frame with no tracked arrays of its own still gets the walk when the
    // program has Array<S>-returning functions: it can FORWARD inline-carried
    // returns through call compositions (`use(mk())` in a helper-free main,
    // `mk().length`) — the verify walk's call rules must see those sites (this
    // closed a live wrong-value: `mk().length` read the PHYSICAL cell count
    // K·n). It also still needs the walk when some function's PARAM carries
    // an arrayElemSchema fact: this frame could be the one CALLING it with a
    // fresh array-literal argument (`pick([{gain: 2}])`), and verifyCall's
    // default-disqualify poisoning is the only thing that ever sees that
    // call site. A frame of record parameters, or one that may make a
    // record, is walked for what it does with them. When none holds, the
    // walk is provably a no-op: a closure inside builds only plain arrays
    // (static.js carrierFrame).
    if (!arrName.size && !anyArrRetFn && !anyParamArrFn && !pref.size && factorySid == null) return
    let frameRet = ret              // null inside a closure body

    // A structInline `Array<S>` value is only ever born from an empty `[]`
    // grown by structInline `.push`. `expr` is such a producer of `Array<sid>`
    // iff it is: a tracked `Array<sid>` alias, an empty `[]` literal, or a call
    // to a user function whose settled return fact IS `Array<sid>` (narrow's
    // fact — the exact agreement the receiving binding's own rep derives from;
    // a fact-less callee could return an inline-carried array into a binding
    // read as plain, `mk().length`-class). Every other source — a non-empty
    // `[{S},…]` literal, a builtin call (`JSON.parse`, `Object.values`, `.map`,
    // `.slice`, a member access onto a parsed object) — yields a taggedLinear
    // array and must poison sid.
    const safeArrSource = (expr, sid) => {
      if (typeof expr === 'string') return arrName.get(expr) === sid
      if (!Array.isArray(expr)) return false
      const elems = staticArrayElems(expr)
      if (elems) return elems.length === 0
      return expr[0] === '()' && typeof expr[1] === 'string' &&
        ctx.funcs.map?.get(expr[1])?.arrayElemSchema === sid
    }
    const summary = ctx.summary?.at(sig)
    // Packed cells have no boxed side-property store. A Number key alone
    // does not prove an element: negative/fractional/wide keys name properties.
    for (const [name, sid] of arrName) if (!summary?.arrayNumericPropertiesAbsent(name)) black.add(sid)
    const numericIndex = e => tagOf(core(summary?.kindOfExpr(e) ?? K.NONE)) === K.NUMBER
    const isUserCall = (e) => Array.isArray(e) && e[0] === '()' && typeof e[1] === 'string'

    // An element read of a tracked array at a numeric index, or the inliner's
    // test of one (`__present(a[i])`, a method's receiver spliced at its call:
    // plan/scope.js devirtClassCalls): the `['[]', a, i]` node, else null.
    const elemRead = (e) => {
      if (Array.isArray(e) && e[0] === '()' && e[1] === '__present' && Array.isArray(e[2])) e = e[2]
      return Array.isArray(e) && e[0] === '[]' && e.length === 3 && typeof e[1] === 'string' &&
        arrName.has(e[1]) && !isStrLit(e[2]) ? e : null
    }

    // The references this frame holds, by binding: its schema, whether an
    // element may flow into it (`elem`: an unhandled use poisons the schema),
    // the parameters it may alias (`ks`: an unhandled use makes them unsafe)
    // and, for a fresh instance (`fresh`), what its push or return waits on.
    const refs = new Map()
    for (const [name, [k, sid]] of pref) refs.set(name, { sid, elem: false, ks: [k], fresh: null })
    const info = pref.size ? { sids: new Map(pref.values()), unsafe: new Set(), returned: new Set(), flows: [], self: false } : null
    const bad = (r) => {
      if (r.elem) black.add(r.sid)
      if (info) for (const k of r.ks) info.unsafe.add(k)
      if (r.fresh) r.fresh.bad = true
    }
    // `call` hands `r` to parameter `j` of `callee`; a parameter the callee
    // returns gives the reference back, harmless only where the call's value
    // is dropped (`kept` false: a statement, `p.add(v)`).
    const flowTo = (r, callee, j, call) => {
      const kept = !dropped.has(call)
      if (r.elem) { elemFlows.push([r.sid, callee, j, kept]); noPack.add(r.sid) }
      if (info) for (const k of r.ks) info.flows.push([k, callee, j, kept])
      if (r.fresh) r.fresh.pend.flows.push([callee, j, kept])
    }
    // The reference an expression is, or null: a reference binding, an
    // element read, or a conditional of references and heap instances of one
    // schema (`(i & 7) === 0 ? root : world[i - 1]`).
    const refOf = (e) => {
      if (typeof e === 'string') return refs.get(e) ?? null
      const el = elemRead(e)
      if (el) return numericIndex(el[2]) ? { sid: arrName.get(el[1]), elem: true, ks: NO_KS, fresh: null } : null
      if (!Array.isArray(e) || e[0] !== '?:') return null
      // (a fresh instance a branch names is a heap instance, held by more than its binding now)
      const branch = (x) => { const r = refOf(x); if (r?.fresh) { r.fresh.bad = true; return null } return r }
      const a = branch(e[2]), b = branch(e[3])
      if (!a && !b) return null
      const sa = a ? a.sid : oneShape(summary, e[2]), sb = b ? b.sid : oneShape(summary, e[3])
      if (sa == null || sa !== sb) return null
      return { sid: sa, elem: !!(a?.elem || b?.elem), ks: [...(a?.ks ?? NO_KS), ...(b?.ks ?? NO_KS)], fresh: null }
    }
    // Walk what a reference expression computes besides the reference: an
    // element read's index, a conditional's test and its heap branches.
    const visitRefParts = (e) => {
      if (typeof e === 'string') return
      const el = elemRead(e)
      if (el) { visitChild(el[2]); return }
      if (Array.isArray(e) && e[0] === '?:') {
        visitChild(e[1])
        for (const b of [e[2], e[3]]) if (refOf(b)) visitRefParts(b); else visitChild(b)
      }
    }
    // A fresh instance of a record schema: an object literal of it, a call of
    // a function that may be its factory, or a method of its class called on
    // one (`new Q().setFromEuler(e)`). A pending verdict, else null.
    // A call `f(x, …)` is a factory's, or, where `x` is itself a fresh
    // instance of the schema, a method's the plan resolved (`V⟨scale⟩(V(…), s)`).
    const producer = (e) => {
      if (Array.isArray(e) && e[0] === '{}') {
        const sid = objLiteralSchemaId(e)
        return sid != null && propsOf(sid).length >= 1 && !e.slice(1).some(p => Array.isArray(p) && p[0] === '...')
          ? { sid, flows: [], makes: [] } : null
      }
      if (isUserCall(e) && ctx.funcs.map?.has(e[1])) {
        const sid = oneShape(summary, e)
        if (sid == null) return null
        const recv = producer(argsOf(e)[0] ?? null)
        return { sid, flows: [], makes: [{ fn: e[1], factory: true, recv: recv?.sid === sid ? recv : null }] }
      }
      if (Array.isArray(e) && e[0] === '()' && Array.isArray(e[1]) && e[1][0] === '.') {
        const recv = producer(e[1][1]), fn = recv && methodOf(recv.sid, e[1][2])
        if (!fn || oneShape(summary, e) !== recv.sid) return null
        return { sid: recv.sid, flows: [], makes: [{ fn, factory: false, recv }] }
      }
      return null
    }

    // Pass 1: collect the reference bindings; drop on name clash / re-decl.
    // A cursor (`const p = a[i]`) is an element read held; a fresh binding
    // holds an instance it may push or return as its last use.
    const cursor = new Map()        // name → sid
    const presentCursor = new Set() // the saved element is present before replacement
    const declSeen = new Set()
    walkAst(body, { enter: node => {
      if (node[0] === '=>') return false
      if (node[0] === 'let' || node[0] === 'const') {
        for (let i = 1; i < node.length; i++) {
          const d = node[i]
          if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string') continue
          const name = d[1], rhs = d[2]
          const el = elemRead(rhs)
          // A copy of a loop (versioning, unrolling) declares its cursor again:
          // an element read of the same schema is the same cursor.
          const again = declSeen.has(name), same = again && el && cursor.get(name) === arrName.get(el[1])
          if (again && !same) { const r = refs.get(name); if (r) bad(r) }
          declSeen.add(name)
          if (el) {
            const sid = arrName.get(el[1])
            if (!numericIndex(el[2]) || (cursor.has(name) && !same) || arrName.has(name) || (refs.has(name) && !same)) black.add(sid)
            else {
              if (!again) { cursor.set(name, sid); refs.set(name, { sid, elem: true, ks: NO_KS, fresh: null }) }
              const present = el !== rhs || !summary.mayBeNullishExpr(rhs)
              if (present && !again) presentCursor.add(name)
              else if (!present) presentCursor.delete(name)
            }
            continue
          }
          if (arrName.has(name) || refs.has(name)) continue
          const r = refOf(rhs)
          if (r && !r.fresh) { refs.set(name, { ...r }); if (r.elem) noPack.add(r.sid); continue }
          const pend = producer(rhs)
          if (pend) refs.set(name, { sid: pend.sid, elem: false, ks: NO_KS, fresh: { sid: pend.sid, pend, bad: false, push: null, pushed: 0, returned: 0 } })
        }
      }
    } })
    // A fresh binding is pushed where its declaring list's last statement
    // naming it is `a.push(name)` onto an `Array<S>` of its schema.
    if (arrName.size && [...refs.values()].some(r => r.fresh)) walkAst(body, { enter: node => {
      if (node[0] === '=>') return false
      if (node[0] === ';') for (let at = 1; at < node.length; at++) {
        const st = node[at]
        if (!Array.isArray(st) || (st[0] !== 'let' && st[0] !== 'const')) continue
        for (let i = 1; i < st.length; i++) {
          const f = Array.isArray(st[i]) ? refs.get(st[i][1])?.fresh : null
          if (!f) continue
          const name = st[i][1]
          let last = at
          for (let j = at + 1; j < node.length; j++) if (refsName(node[j], name, REFS_THROUGH_ARROWS)) last = j
          const s = node[last]
          if (last > at && Array.isArray(s) && s[0] === '()' && s[2] === name && Array.isArray(s[1]) && s[1][0] === '.' &&
              s[1][2] === 'push' && arrName.get(s[1][1]) === f.sid) f.push = s
        }
      }
    } })
    if (cursor.size) cursorsByFunc.set(sig, cursor)

    // A cursor is its element's address, and a push that grows the array
    // moves the cells: the array then reads them where they went, the cursor
    // where they were, and a write through it is lost. So from a reference
    // binding's declaration to its last use no push may run onto an array of
    // its schema, nor a call handed one (the callee may push): the rest of the
    // declaring list up to the last statement naming it, or the whole loop
    // whose head declares it. An element read handed to a call is held for
    // the call: none of its arguments nor the call itself may do either. A
    // parameter needs no such test: what it names lies in a caller's array,
    // which reaches this frame only as an argument its caller sees handed.
    const grows = (n, sid) => some(n, m => m[0] === '()' && (
      Array.isArray(m[1]) && m[1][0] === '.' && m[1][2] === 'push' && arrName.get(m[1][1]) === sid ||
      argsOf(m).some(a => typeof a === 'string' && arrName.get(a) === sid)), REFS_THROUGH_ARROWS)
    if (refs.size) walkAst(body, { enter: (node, parent, at) => {
      if (node[0] === '=>') return false
      if (node[0] !== 'let' && node[0] !== 'const') return
      for (let i = 1; i < node.length; i++) {
        const d = node[i], r = Array.isArray(d) && d[0] === '=' ? refs.get(d[1]) : null
        if (!r?.elem || black.has(r.sid)) continue
        let last = at
        if (parent?.[0] === ';') for (let j = at + 1; j < parent.length; j++) if (refsName(parent[j], d[1], REFS_IN_EXPR)) last = j
        const span = parent?.[0] === ';' ? parent.slice(at, last + 1) : [parent ?? node]
        if (span.some(s => grows(s, r.sid))) black.add(r.sid)
      }
    } })
    const heldAcross = (call, parts) => { for (const p of parts) if (typeof p !== 'string') { const r = refOf(p); if (r?.elem && grows(call, r.sid)) black.add(r.sid) } }

    // A `['[]', arrName, idx]` element read of a tracked array → its sid.
    const elemArrSid = (n) => {
      const sid = Array.isArray(n) && n[0] === '[]' && n.length === 3 &&
        typeof n[1] === 'string' && arrName.has(n[1]) && !isStrLit(n[2]) ? arrName.get(n[1]) : null
      // Dynamic property-key dispatch reads ordinary boxed array elements.
      // Its string/unknown-key path cannot interpret inline record cells.
      if (sid != null && !numericIndex(n[2])) black.add(sid)
      return sid
    }

    // The calls whose value is dropped: a statement of a list or a block,
    // an arm of an `if`, a loop's body, init or step.
    const dropped = new Set()
    if (refs.size || arrName.size) walkAst(body, { enter: node => {
      const op = node[0], at = op === ';' ? null : op === 'if' ? [2, 3] : op === 'for' ? [1, 3, 4] : op === 'while' ? [2] : op === 'do' ? [1] : op === '{}' && node.length === 2 ? [1] : NO_KS
      if (at === null) { for (let i = 1; i < node.length; i++) if (Array.isArray(node[i]) && node[i][0] === '()') dropped.add(node[i]) }
      else for (const i of at) if (Array.isArray(node[i]) && node[i][0] === '()') dropped.add(node[i])
    } })

    // Pass 2 — verify every occurrence is a structInline-handled use.
    const flag = (c) => {
      if (typeof c !== 'string') return false
      if (arrName.has(c)) { black.add(arrName.get(c)); return true }
      const r = refs.get(c)
      if (r) { bad(r); return true }
      return false
    }
    const visitChild = (c) => { if (!flag(c)) verify(c) }
    // An argument handed to parameter `j` of `callee`: a reference flows
    // there, anything else is walked.
    const handTo = (a, callee, j, call) => {
      const r = refOf(a)
      if (!r) { visitChild(a); return }
      if (callee == null) bad(r); else flowTo(r, callee, j, call)
      visitRefParts(a)
    }
    let retOther = false            // a return of anything but one name
    const retNames = new Set()

    // Argument walk of a direct user call — the one sanctioned way to verify
    // a call node. `Array<S>` values may cross a call boundary only when the
    // callee's param carries the same settled elem fact (a structInline-
    // carried array read as plain on the other side misinterprets cells —
    // both name args and `g(mk())` call-expr args need the agreement).
    function verifyCall(node) {
      const callee = node[1]
      const args = argsOf(node)
      const known = typeof callee === 'string' && ctx.funcs.map?.has(callee)
      const cParams = known ? paramReps?.get(callee) : null
      heldAcross(node, args)
      for (let k = 0; k < args.length; k++) {
        const arg = args[k], psid = cParams?.get(k)?.arrayElemSchema
        if (typeof arg === 'string' && arrName.has(arg)) {
          const sid = arrName.get(arg)
          if (!(known && psid === sid)) { black.add(sid); if (psid != null) black.add(psid) }
        } else if (isUserCall(arg) && ctx.funcs.map?.get(arg[1])?.arrayElemSchema != null) {
          const rsid = ctx.funcs.map.get(arg[1]).arrayElemSchema
          if (!(known && psid === rsid)) { black.add(rsid); if (psid != null) black.add(psid) }
          verifyCall(arg)
        } else {
          // Any other argument shape — array literal (`f([{S}, …])`,
          // `f([d])`), ternary, member/index expression, a call whose OWN
          // return fact doesn't match, … — is not a proven structInline
          // producer. The two branches above are the ONLY sanctioned proofs
          // (a tracked alias in exact fact agreement, or a nested call whose
          // return fact agrees) — this module's own default-disqualify rule
          // ("a missed or unrecognized use poisons the schema", doc above)
          // must poison the callee's k-th param elem-schema here too, or
          // `inlineArraySid` (static.js) keeps trusting a param fact that
          // this call site never backed with an inline-packed layout.
          // Concretely, an array literal ALWAYS builds a taggedLinear
          // (boxed-pointer) array — same as any other producer this function
          // doesn't recognize — regardless of whether its elements happen to
          // share the callee's expected schema (`inferArrElemSchema`'s
          // cross-call fact only ever claims "elements share a schema",
          // never "physically inline"). Missing this arm let
          // `pick([{gain: 2}])` reach module/array.js's `[]` read believing
          // `inputs` was inline-packed: it read the NaN-boxed element
          // pointer's raw bits as the `gain` field itself (test/objects.js's
          // `inputs[0].gain` silently returned 0, not 2).
          if (psid != null) black.add(psid)
          // A reference is handed to the parameter, which decides it.
          handTo(arg, known ? callee : null, k, node)
        }
      }
    }

    function verify(node) {
      if (!Array.isArray(node)) return
      const op = node[0]
      if (op === 'str') return
      if (op === '=>') {
        // A closure frame owns no inline array (static.js carrierFrame): a
        // tracked binding it captures poisons, and the rest of its body is
        // walked as a consumer whose result has no agreeing caller.
        if (arrName.size || refs.size) eachRef(node, n => {
          if (arrName.has(n)) black.add(arrName.get(n))
          const r = refs.get(n)
          if (r) bad(r)
        })
        const outer = frameRet
        frameRet = null
        for (let i = 1; i < node.length; i++) visitChild(node[i])
        frameRet = outer
        return
      }
      if (op === ':') { visitChild(node[2]); return }

      if (op === '.') {
        const o = node[1], p = node[2]
        if (typeof o === 'string') {
          if (arrName.has(o)) { if (!(op === '.' && p === 'length')) black.add(arrName.get(o)) }
          else if (refs.has(o)) { const r = refs.get(o); if (!(op === '.' && inSchema(r.sid, p))) bad(r) }
          return
        }
        const r = refOf(o)
        if (r) {
          if (!(op === '.' && inSchema(r.sid, p))) bad(r)
          elemArrSid(elemRead(o))
          visitRefParts(o)
          return
        }
        visitChild(o)
        return
      }

      if (op === '[]') {
        const o = node[1], k = node[2]
        if (typeof o === 'string') {
          if (arrName.has(o)) black.add(arrName.get(o))   // element value escape
          else if (refs.has(o)) {
            const r = refs.get(o)
            if (!(isStrLit(k) && inSchema(r.sid, k[1]))) bad(r)
            else bracketKeyed.add(r.sid)   // legal, but f64-cells-only
          }
          if (k != null) visitChild(k)
          return
        }
        const esid = elemArrSid(o)
        if (esid != null) {
          if (!(isStrLit(k) && inSchema(esid, k[1]))) black.add(esid)
          else bracketKeyed.add(esid)
          visitChild(o[2])
        } else if (o != null) visitChild(o)
        if (k != null) visitChild(k)
        return
      }

      // Identity between references: an element is its address while its
      // array holds still (the growth rule), a heap instance never one.
      if ((op === '===' || op === '!==') && (refOf(node[1]) || refOf(node[2]))) {
        for (const s of [node[1], node[2]]) if (refOf(s)) visitRefParts(s); else visitChild(s)
        return
      }

      // Property WRITES on a tracked array (`a.length = n`, `a.length++`) —
      // the `.` receiver rule below allows `.length` READS only; a resize in
      // LOGICAL units through the physical-cell header would corrupt the
      // carrier's length semantics. Any dot-target write/update poisons.
      if ((op === '++' || op === '--' || ASSIGN_OPS.has(op)) &&
          Array.isArray(node[1]) && node[1][0] === '.' &&
          typeof node[1][1] === 'string' && arrName.has(node[1][1])) {
        black.add(arrName.get(node[1][1]))
        for (let i = 2; i < node.length; i++) visitChild(node[i])
        return
      }

      // Wholesale element replace `a[i] = {S-literal}` — the immutable-update
      // idiom. Handled iff the whole-program alias sweep (scanInplaceStores)
      // proved every same-content store safe (content-keyed — node identity
      // does not survive analyzeFuncForEmit's loop rewrites) WITH target-
      // binding reuse: a same-index tracked cursor precedes the store. It is
      // either proven present or unconditionally projected before replacement;
      // optional projections cannot rule out an append/property write. A
      // value-position `x = (a[i] = {…})` poisons the sid inside the sweep
      // itself (its `[]` target walks as a value read), so a surviving verdict
      // implies statement position. The index must be int-certain, and the
      // array's side-property census must be empty. Emit lowers via
      // emit-assign's tryStructInlineReplaceStore.
      if (op === '=' && Array.isArray(node[1]) && node[1][0] === '[]' && node[1].length === 3 &&
          typeof node[1][1] === 'string' && arrName.has(node[1][1])) {
        const sid = arrName.get(node[1][1])
        const rhs = node[2], idx = node[1][2]
        const entry = Array.isArray(rhs) && rhs[0] === '{}'
          ? ctx.schema.inplaceStores?.get(inplaceKey(node[1][1], rhs)) : null
        const idxIntCertain = typeof idx === 'string' &&
          functionPlanRepField(ctx, functionPlan, idx, 'intCertain') === true
        const ok = idxIntCertain && entry != null && (presentCursor.has(entry.alias) || entry.requiresElement) && entry.idx === idx &&
          objLiteralSchemaId(rhs) === sid
        if (!ok) {
          if (DBG) console.error('[inlarr-store-reject]', fname, node[1][1], 'sid', sid,
            'idxIntCertain', idxIntCertain,
            'entry', entry, 'litSid', Array.isArray(rhs) ? objLiteralSchemaId(rhs) : null)
          black.add(sid)
          if (idx != null) visitChild(idx)
          if (rhs != null) visitChild(rhs)
          return
        }
        if (idx != null) visitChild(idx)
        // literal is a fresh value consumed by the store — verify slot values only
        const props = rhs.length === 2 && Array.isArray(rhs[1]) && rhs[1][0] === ',' ? rhs[1].slice(1) : rhs.slice(1)
        for (const pr of props) visitChild(Array.isArray(pr) && pr[0] === ':' ? pr[2] : pr)
        return
      }

      // Reassignment of the array binding — the rhs must be a structInline
      // `Array<S>` producer; an alias is left un-walked (flagging it would
      // self-poison), other producers are walked to verify their subtree.
      if (op === '=' && typeof node[1] === 'string' && arrName.has(node[1])) {
        const sid = arrName.get(node[1])
        if (!safeArrSource(node[2], sid)) black.add(sid)
        else if (isUserCall(node[2])) verifyCall(node[2])
        else if (typeof node[2] !== 'string') visitChild(node[2])
        return
      }

      if (op === '()') {
        const callee = node[1]
        if (Array.isArray(callee) && callee[0] === '.') {
          const recv = callee[1], method = callee[2]
          if (typeof recv === 'string' && arrName.has(recv)) {
            const sid = arrName.get(recv)
            const args = argsOf(node)
            if (method !== 'push' || !args.length) black.add(sid)
            else for (const arg of args) {
              if (Array.isArray(arg) && arg[0] === '{}' && objLiteralSchemaId(arg) === sid) {
                for (let i = 1; i < arg.length; i++) {
                  const pr = arg[i]
                  visitChild(Array.isArray(pr) && pr[0] === ':' ? pr[2] : pr)
                }
                continue
              }
              // A fresh instance pushed: its cells are copied (module/array.js).
              const f = args.length === 1 && typeof arg === 'string' ? refs.get(arg)?.fresh : null
              if (f) { if (f.push === node && f.sid === sid) f.pushed++; else black.add(sid); continue }
              const pend = args.length === 1 ? producer(arg) : null
              if (pend?.sid === sid) { pushes.push(pend); noPack.add(sid); visitChild(arg) }
              else black.add(sid)
            }
            return
          }
          // A method of a reference's class, called with it as parameter 0.
          const r = refOf(recv)
          if (r) {
            const fn = oneShape(summary, recv) === r.sid ? methodOf(r.sid, method) : null
            if (fn == null) bad(r); else flowTo(r, fn, 0, node)
            elemArrSid(elemRead(recv))
            visitRefParts(recv)
            const args = argsOf(node)
            heldAcross(node, [recv, ...args])
            args.forEach((a, j) => handTo(a, fn, j + 1, node))
            return
          }
          const esid = elemArrSid(recv)
          if (esid != null) { black.add(esid); visitChild(recv[2]) }
          else visitChild(recv)
          for (const a of argsOf(node)) visitChild(a)
          return
        }
        if (typeof callee === 'string') {
          // A call reached through GENERIC descent is an un-sanctioned
          // position for an `Array<S>`-returning callee — a receiver
          // (`mk().length` reads the PHYSICAL cell count), an operand, a
          // spread, a bare statement. Sanctioned positions (decl init /
          // return with fact agreement, agreement-checked call args) route
          // through verifyCall directly and never reach this poison. An
          // expression-bodied arrow's whole body is its return position —
          // sanction it under the same fact agreement.
          const retSid = ctx.funcs.map?.get(callee)?.arrayElemSchema
          if (retSid != null && !(node === body && frameRet === retSid)) black.add(retSid)
          // The inliner's presence test of a reference reads nothing of it.
          if (callee === '__present' && refOf(node[2])) { visitRefParts(node[2]); return }
          verifyCall(node)
          return
        }
        visitChild(callee)
        for (const a of argsOf(node)) visitChild(a)
        return
      }

      if (op === 'return') {
        const e = node[1]
        if (typeof e === 'string') {
          retNames.add(e)
          if (arrName.has(e)) { if (frameRet !== arrName.get(e)) black.add(arrName.get(e)) }
          else if (refs.has(e)) {
            // A factory's fresh instance and a method's receiver are
            // returned whole; any other reference poisons as a return.
            const r = refs.get(e)
            if (r.fresh) r.fresh.returned++
            if (r.elem) black.add(r.sid)
            if (info) for (const k of r.ks) info.returned.add(k)
          }
          return
        }
        retOther = true
        // A function typed `Array<S>` must return a structInline producer —
        // a non-empty literal / builtin call here yields a taggedLinear array.
        if (frameRet != null && !safeArrSource(e, frameRet)) black.add(frameRet)
        const esid = elemArrSid(e)
        if (esid != null) { black.add(esid); visitChild(e[2]); return }
        if (isUserCall(e)) {
          // `return g()` in a function with NO matching elem fact lets an
          // inline-carried array escape into fact-less land — poison unless
          // the facts agree (the agreeing case is the sanctioned position).
          const rsid = ctx.funcs.map?.get(e[1])?.arrayElemSchema
          if (rsid != null && frameRet !== rsid) black.add(rsid)
          verifyCall(e)
          return
        }
        if (e != null) visitChild(e)
        return
      }

      if (op === 'let' || op === 'const') {
        for (let i = 1; i < node.length; i++) {
          const d = node[i]
          if (!Array.isArray(d) || d[0] !== '=') { if (Array.isArray(d)) visitChild(d); continue }
          declare(d[1], d[2])
        }
        return
      }

      for (let i = 1; i < node.length; i++) visitChild(node[i])
    }

    // One binding initialized by `rhs`: a declarator, or a parameter default.
    function declare(name, rhs) {
      if (typeof name === 'string' && cursor.has(name) && elemRead(rhs)) {
        const el = elemRead(rhs)
        if (el[2] != null) visitChild(el[2])   // cursor decl: verify index only
        return
      }
      if (typeof name === 'string' && refs.has(name) && !refs.get(name).fresh && refOf(rhs)) { visitRefParts(rhs); return }
      if (typeof name === 'string' && arrName.has(name)) {
        const sid = arrName.get(name)
        if (!safeArrSource(rhs, sid)) black.add(sid)               // non-structInline producer
        // [] / fact-agreeing user call — sanctioned; verify args/subtree
        else if (isUserCall(rhs)) verifyCall(rhs)
        else if (typeof rhs !== 'string') visitChild(rhs)
        return
      }
      if (typeof name !== 'string') visitChild(name)
      visitChild(rhs)
    }

    if (defaults) for (const name in defaults) declare(name, defaults[name])
    verify(body)

    // The frame's verdicts. A fresh binding pushed once, as its list's last
    // use of it, is copied; pushed any other way, its schema stays plain.
    // A function that returns one fresh binding on every path, and nothing
    // else, may be its schema's factory; one that returns parameter 0 on
    // every path returns its receiver.
    const list = Array.isArray(body) && body[0] === '{}' && Array.isArray(body[1]) && body[1][0] === ';' ? body[1] : body
    const tail = Array.isArray(list) && list[0] === ';' ? list[list.length - 1] : list
    const endsInReturn = Array.isArray(tail) && tail[0] === 'return' && typeof tail[1] === 'string'
    for (const r of refs.values()) {
      const f = r.fresh
      if (!f || !f.push) continue
      if (f.bad || f.pushed !== 1 || f.returned) black.add(f.sid)
      else { pushes.push(f.pend); noPack.add(f.sid) }
    }
    if (fname && factorySid != null && !retOther && retNames.size === 1 && endsInReturn) {
      const f = refs.get(tail[1])?.fresh
      if (f && !f.bad && !f.push && f.sid === factorySid) factories.set(fname, f.pend)
    }
    if (info) {
      const p0 = [...pref].find(([, [k]]) => k === 0)?.[0]
      info.self = p0 != null && !retOther && retNames.size === 1 && retNames.has(p0) && endsInReturn
      params.set(fname, info)
    }
  }

  // Program decision: merges only collected summaries, the module's top-level
  // statements, and schema censuses. No FunctionPlan or function body is read
  // after the analyze loop.
  const finish = () => {
  // The entry module's statements and every imported module's, as frames that
  // own no array (the start frame never carries the layout).
  for (const root of [ctx.module?.entryInit, ...(ctx.module?.moduleInits ?? [])])
    if (root != null && typeof root === 'object') verifyFrame(root, new Map(), null, '', null, null, '<module>')

  // The parameters that take a reference, as the greatest fixpoint: one whose
  // own uses are handled stays while every parameter it is handed to does
  // (`safe`, keyed `fn\0k`). A returned one is a receiver a chain may take
  // back, never a reference (`takes`).
  const key = (fn, k) => fn + '\0' + k
  const safe = new Set()
  for (const [fn, inf] of params) for (const k of inf.sids.keys()) if (!inf.unsafe.has(k)) safe.add(key(fn, k))
  const takes = (callee, j, sid, kept) => safe.has(key(callee, j)) && params.get(callee).sids.get(j) === sid && !(kept && params.get(callee).returned.has(j))
  for (let changed = true; changed;) {
    changed = false
    for (const [fn, inf] of params) for (const [k, callee, j, kept] of inf.flows)
      if (safe.has(key(fn, k)) && !takes(callee, j, inf.sids.get(k), kept)) { safe.delete(key(fn, k)); changed = true }
  }
  // A method that returns its receiver on every path, which nothing else holds.
  const chain = (fn) => params.get(fn)?.self === true && safe.has(key(fn, 0))
  // A factory of `sid`: every return is its fresh instance, handed only to
  // parameters that take a reference (a cycle of factories makes none).
  const made = new Map()
  const fresh = (fn, sid) => {
    if (made.has(fn)) return made.get(fn) === sid
    made.set(fn, null)
    const p = factories.get(fn), ok = p != null && p.sid === sid && settled(p)
    made.set(fn, ok ? sid : null)
    return ok
  }
  const settled = (p) => p.flows.every(([c, j, kept]) => takes(c, j, p.sid, kept)) &&
    p.makes.every(m => m.factory && fresh(m.fn, p.sid) || m.recv != null && chain(m.fn) && settled(m.recv))
  for (const [sid, callee, j, kept] of elemFlows) if (!takes(callee, j, sid, kept)) black.add(sid)
  for (const p of pushes) if (!settled(p)) black.add(p.sid)

  for (const sid of cand) if (!black.has(sid)) inlineArray.add(sid)

  // Packed i32 cells (inlineCellI32): all slots words (slotRungs:
  // every censused write exactly-int32, never -0, hazard-belted), K ≥ 2 (a
  // 1-field element still occupies one 8-byte cell — packing buys nothing),
  // and no bracket-keyed cursor reads (those route through the boxed dyn
  // path, which assumes f64 slots). Elements then pack K raw i32 fields into
  // ⌈K/2⌉ physical cells — C's record layout; loads/stores drop the
  // trunc_sat/convert layer. The packed decision is consumed through cursor
  // nodes (inlineCellCursors → readVar's `.cellI32` tag), never the bare sid:
  // a standalone `{S}` object of the same sid keeps tagged f64 slots.
  for (const sid of inlineArray) {
    const props = propsOf(sid)
    if (props.length >= 2 && !bracketKeyed.has(sid) && !noPack.has(sid) &&
        props.every(p => ctx.schema.slotRungBySid?.(sid, p) === WORD))
      ctx.schema.inlineCellI32.add(sid)
  }
  for (const [sig, cur] of cursorsByFunc) {
    let set = null
    for (const [name, sid] of cur) if (ctx.schema.inlineCellI32.has(sid)) (set ??= new Set()).add(name)
    if (set) ctx.schema.inlineCellCursors.set(sig, set)
  }
  if (DBG) console.error('[inlarr]', 'cand:', [...cand], 'eligible:', [...inlineArray], 'packedI32:', [...ctx.schema.inlineCellI32])
  }
  return { collect, finish }
}
