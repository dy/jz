/**
 * Whole-program function-namespace SRoA analysis (a user function used as a
 * property bag). Split out of analyze.js (pipeline-minimality slice); see
 * analyze.js's module header for the full split rationale and
 * `.work/archive/analyze-traversals.md` for the traversal inventory.
 *
 * @module compile/analyze/func-namespaces
 */
import { isFuncRef, MUTATE_OPS, STATIC_BASE, ACCESSOR_GET, ACCESSOR_SET, isAccessorSlot } from '../../ast.js'
import { ctx, err } from '../../ctx.js'

/**
 * A derived class's link to its base (jzify/classes.js STATIC_BASE): the
 * store `D.\x01base = B`, D and B functions of the module. It joins two
 * property tables: a name D holds no store of is read from B's (the runtime's
 * lookup on a miss, module/collection.js: by name, by key, `in`), and B is
 * never called through it. So the store is no value use of B, and B's table
 * is read through a value exactly where D's is: an escape of D's table is
 * one of B's, up the chain (`escapeOverLinks`). The base, or null for any
 * other node.
 */
export const linkedBase = (node, funcNames = ctx.funcs.names) =>
  Array.isArray(node) && node[0] === '=' && Array.isArray(node[1]) && node[1][0] === '.' && node[1][2] === STATIC_BASE &&
  isFuncRef(node[1][1], funcNames) && isFuncRef(node[2], funcNames) ? node[2] : null

/** The classes jzify linked to their base (`entry.linked`), by factory: each
 *  keeps a property table, read through its value, whose store reaches it. */
export const linkedClasses = () => {
  const out = new Set()
  for (const e of ctx.transform?.classes?.values() ?? []) if (e.linked) out.add(e.factory)
  return out
}

/** The names whose tables escape (`escapes`), with every base a class among
 *  them links to, up the chain (`links`: class → base). */
export const escapeOverLinks = (escapes, links) => {
  for (let grew = links.size > 0; grew;) {
    grew = false
    for (const [d, b] of links) if (escapes.has(d) && !escapes.has(b)) { escapes.add(b); grew = true }
  }
  return escapes
}

/**
 * The one named function a function's own property holds for good, or null:
 * every store into the property, through the function's name at any depth,
 * an alias, a parameter or a computed key, stores that function, and the
 * function never reaches code that may store another (the summary's
 * `propFunction`). Decided once per compile, at the first ask: a summary of
 * code later passes rewrote may know less, and the namespace flattening, the
 * program index and the emitter must give one answer (a call made direct
 * where the index left its target unreached, or a slot read whose function
 * the index released, breaks the module).
 */
export const propFunctionOf = (fn, prop) => {
  const key = `${fn}.${prop}`, held = ctx.funcs.heldProps
  if (held.has(key)) return held.get(key)
  if (!ctx.summary) return null
  const r = ctx.summary.propFunction(fn, prop)
  held.set(key, r)
  return r
}

/** A derived class's copy of its base's static that reads its receiver, and a
 *  `super.m` the class resolved, take the member as the class defining it
 *  does (jzify/classes.js staticCopy): each class from the base up to that one
 *  must store nothing else into the name, here or in any function, where JS
 *  would read the newer value through the base. Rejected rather than read stale. */
export const checkStaticCopies = () => {
  for (const { cls, slot, held } of ctx.transform.staticCopies ?? []) for (const c of held)
    if (ctx.summary?.storedFunction(c, slot) !== `${c}$${slot}`)
      err(`class \`${cls}\` takes the static \`${slot.replace(/__[gs]et$/, '')}\` of its base \`${c}\` as declared, but the program stores another value into it: a static that reads \`this\` is bound to each class deriving it where the class is defined`)
}

/** `fn$prop`, prepare's lift of a top-level `fn.prop = arrow`, where the
 *  property holds it for good (`propFunctionOf`): a call of the property is
 *  that function's own call. Null otherwise. */
export const liftedPropOf = (fn, prop) => {
  if (!ctx.funcs.names.has(fn)) return null
  const held = propFunctionOf(fn, prop)
  if (held == null || !ctx.funcs.names.has(held) || held.length <= prop.length + 1 || !held.endsWith('$' + prop)) return null
  // its own lift, or, for a derived class's static it never holds itself, its base's
  const owner = held.slice(0, -prop.length - 1)
  return (owner === fn || ctx.funcs.names.has(owner)) && !ctx.funcs.multiProp.has(`${owner}.${prop}`) ? held : null
}

/**
 * Whole-program function-namespace SRoA analysis.
 *
 * A user function used as a property bag — `parse.space = …; parse.step()` —
 * is otherwise compiled as a dynamic object: each `f.prop` write becomes a
 * `__dyn_set` into a hash side-table keyed by the closure pointer, each read a
 * `__dyn_get`. But a function's property table can never be observed by the
 * host (the host gets only the callable; the table lives in jz linear memory),
 * so the property set is statically closed — jz sees every `f.PROP` site. When
 * `f` never escapes as a bare value, each property dissolves:
 *   - written once, at module top level, to a known function → the property is
 *     constant: every `f.PROP` site rewrites straight to that function name
 *     (direct calls, no storage at all).
 *   - otherwise → a mutable f64 module global (`global.get` / `global.set`).
 *
 * Escape-as-CALLEE vs escape-as-TABLE: `f`/`f.PROP` appearing as a call's
 * callee (`f(...)`, `f?.(...)`, `f.prop(...)`, `f.prop?.(...)`) or as the
 * exported value (`export`) hands out only the invoked/callable function
 * VALUE — never a handle onto f's property table — so neither disqualifies.
 * Every other bare mention of `f` (stored into a data structure, aliased
 * `let g = f`, compared, an argument to anything but treated as a plain call
 * position, `f[computed]`/`f?.[computed]`) COULD leak a reference the table
 * is reachable through, so it still disqualifies (`start strict`: this is
 * deliberately not trying to prove higher-order callback safety yet).
 *
 * Returns `Map<funcName, { disq, rebound, props:Set, valRead:Set,
 * writes:Map<prop,[{rhs,atInit}]>, stored:Set, base, inherited:Set }>` — `valRead` is the
 * subset of props read as a value (not merely called); `stored` the names a store of any
 * form reaches (`=`, a compound assignment), `writes` the `=` stores alone; `base` the class's
 * linked base, `inherited` the names it reads through the link (`linkTables`). `flattenFuncNamespaces` (plan.js) turns it
 * into the rewrite. A name carrying `disq` escapes / is reassigned / is
 * computed-indexed: its table stays; `rebound` (the name itself reassigned)
 * means even a call of a property may reach another function's.
 */
export function analyzeFuncNamespaces(ast) {
  const funcNames = ctx.funcs.names
  if (!funcNames || !funcNames.size) return new Map()

  const ns = new Map()
  const rec = (name) => {
    let r = ns.get(name)
    if (!r) ns.set(name, r = { disq: false, rebound: false, props: new Set(), valRead: new Set(), writes: new Map(), stored: new Set(), base: null, inherited: null })
    return r
  }
  // `['.'|'?.', f, P]` member where f is a known function and P a string key.
  const memberOf = (n) =>
    Array.isArray(n) && (n[0] === '.' || n[0] === '?.') &&
    isFuncRef(n[1], funcNames) && typeof n[2] === 'string' ? n : null

  // `atInit` — node is a direct top-level statement (constant-fold candidate);
  // read only at the `=` handler, never propagated into sub-expressions.
  function visit(node, atInit) {
    if (typeof node === 'string') {
      // Bare mention of a known function in value position — it escapes; an
      // alias could reach its property table. Disqualify.
      if (funcNames.has(node)) rec(node).disq = true
      return
    }
    if (!Array.isArray(node)) return
    const op = node[0]

    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        if (Array.isArray(d) && d[0] === '=') {
          if (!isFuncRef(d[1], funcNames)) visit(d[1], false)  // skip f's own decl
          // `let f = f` is prepare's self-name placeholder for a lifted function —
          // skip it (a bare visit would falsely disqualify f). Any other funcRef
          // rhs (`let g = f`) is a real alias and must disqualify f.
          if (!(isFuncRef(d[2], funcNames) && d[2] === d[1])) visit(d[2], false)
        } else visit(d, false)
      }
      return
    }

    if (op === 'export') {
      // Exporting the function value is safe — the host gets the callable,
      // never the linear-memory property table. Skip bare function children.
      for (let i = 1; i < node.length; i++)
        if (!isFuncRef(node[i], funcNames)) visit(node[i], false)
      return
    }

    if (op === '=') {
      const m = memberOf(node[1])
      if (m) {
        // A derived class's link to its base (`linkedBase`) is no store of a
        // name nor a value use of the base: resolved below, over every link.
        const base = linkedBase(node, funcNames)
        if (base) { rec(m[1]).base = base; rec(base); return }
        const r = rec(m[1]); r.props.add(m[2]); r.stored.add(m[2])
        // a link to a base no census names: the runtime walks the class's table
        if (m[2] === STATIC_BASE) r.disq = true
        let w = r.writes.get(m[2]); if (!w) r.writes.set(m[2], w = [])
        w.push({ rhs: node[2], atInit })
        visit(node[2], false)
        return
      }
      if (isFuncRef(node[1], funcNames)) { const r = rec(node[1]); r.disq = r.rebound = true }  // reassignment
      else visit(node[1], false)
      visit(node[2], false)
      return
    }

    // `f(...)` / `f?.(...)` and `f.PROP(...)` / `f.PROP?.(...)` — escape-as-
    // CALLEE, not escape-as-table. Calling f (or a prop of f) hands the host/
    // callee only the invoked function VALUE, never f's property table, so
    // neither shape disqualifies. `prep()` keeps `?.()` a distinct op from
    // `()` (same flattened-args shape — see prepare/index.js's `'?.()'`
    // handler). Mirror both call forms here. `f.hasOwnProperty(k)` and
    // `f.propertyIsEnumerable(k)` read the table by a key: it stays.
    if (op === '()' || op === '?.()') {
      const m = memberOf(node[1])
      if (m && KEY_READS.has(m[2])) rec(m[1]).disq = true
      else if (m) rec(m[1]).props.add(m[2])
      else if (!isFuncRef(node[1], funcNames)) visit(node[1], false)  // bare f(...)/f?.(...) ok
      for (let i = 2; i < node.length; i++) visit(node[i], false)
      return
    }

    // A compound assignment or an increment of `f.PROP` reaches f's own table as `=`
    // does: a name f stores (`stored`), read below as the value it also is.
    if (MUTATE_OPS.has(op)) { const t = memberOf(node[1]); if (t) rec(t[1]).stored.add(t[2]) }

    // `f.PROP` / `f?.PROP` as a plain value (read) — not the callee of a call
    // (those are handled by the `()`/`?.()` branch above). A value-read means
    // the property's stored value must stay retrievable; devirt cannot drop it.
    const m = memberOf(node)
    if (m) { const r = rec(m[1]); r.props.add(m[2]); r.valRead.add(m[2]); return }

    // Computed `f[k]` / `f?.[k]` — the key set is no longer static: a genuine
    // table escape (unlike computed CALL args, this reaches arbitrary props).
    if ((op === '[]' || op === '?.[]') && isFuncRef(node[1], funcNames)) {
      rec(node[1]).disq = true
      for (let i = 2; i < node.length; i++) visit(node[i], false)
      return
    }

    for (let i = 1; i < node.length; i++) visit(node[i], false)
  }

  const visitTop = (n) => {
    if (Array.isArray(n) && n[0] === ';')
      for (let i = 1; i < n.length; i++) visit(n[i], true)
    else visit(n, true)
  }
  visitTop(ast)
  // Bundled multi-module programs keep each module's top-level statements in
  // moduleInits, not `ast` — the `f.prop = …` writes that define a namespace
  // live there. Walk them at init scope so writes are recorded and an escape
  // inside init code still disqualifies.
  for (const mi of ctx.module.moduleInits || []) visitTop(mi)
  for (const fn of ctx.funcs.list) if (fn.body && !fn.raw) visit(fn.body, false)
  // (a name the table holds an accessor of is no variable: its read calls the getter, its store the setter)
  for (const r of ns.values()) if ([...r.props].some(p => r.stored.has(p + ACCESSOR_GET) || r.stored.has(p + ACCESSOR_SET))) r.disq = true
  linkTables(ns)
  return ns
}

const KEY_READS = new Set(['hasOwnProperty', 'propertyIsEnumerable'])
// a function's own names, a class's distinct from its base's
const FUNCTION_OWN = new Set(['call', 'apply', 'bind', 'toString', 'length', 'name', 'prototype', 'constructor'])
const holds = (r, p) => r.stored.has(p) || r.stored.has(p + ACCESSOR_GET) || r.stored.has(p + ACCESSOR_SET)

/** The links between the namespaces' tables (`linkedBase`), each class's
 *  `base`. A name a class reads and holds no store of is its base's, read
 *  through the link: a read of the base's, as a call or a value, up the
 *  chain. A class keeps its table, and with it the link, where the table is
 *  read through a value, where a name it stores is one a base holds (a read
 *  before the store finds the base's), where it reads a function's own name,
 *  and where its chain holds an accessor; a base keeps its table where a
 *  class linked to it does (`escapeOverLinks`). */
function linkTables(ns) {
  const links = new Map()
  for (const [f, r] of ns) if (r.base) links.set(f, r.base)
  if (!links.size) return
  for (const r of ns.values()) if (r.base) {
    if ([...r.props].some(p => FUNCTION_OWN.has(p)) || [...r.stored].some(isAccessorSlot)) r.disq = true
    for (let b = ns.get(r.base), depth = 0; b && !r.disq && depth < 64; b = b.base ? ns.get(b.base) : null, depth++)
      if ([...r.stored].some(p => holds(b, p)) || [...b.stored].some(isAccessorSlot)) r.disq = true
  }
  for (let grew = true; grew;) {
    grew = false
    for (const [f, base] of links) {
      const r = ns.get(f), b = ns.get(base)
      for (const p of r.props) if (!holds(r, p)) {
        if (!b.props.has(p)) { b.props.add(p); grew = true }
        if (r.valRead.has(p) && !b.valRead.has(p)) { b.valRead.add(p); grew = true }
      }
    }
  }
  for (const r of ns.values()) if (r.base) r.inherited = new Set([...r.props].filter(p => !holds(r, p)))
  const kept = new Set()
  for (const [f, r] of ns) if (r.disq) kept.add(f)
  for (const f of escapeOverLinks(kept, links)) ns.get(f).disq = true
}
