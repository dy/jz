import { ctx, setLinkDemand } from '../ctx.js'
import { unboundedPresent } from '../summary/contract.js'
import { K, NULL_BITS, TAGS, bitOf } from '../summary/kind.js'
import { VAL } from '../reps.js'
import { commaList } from '../ast.js'

// =============================================================================
// Single-source export semantics
// =============================================================================
// Two distinct concepts that callers used to conflate:
//
//   1. `f.exported`  — *syntactic* inline-export form, snapshot at `defFunc`
//      time (prepare.js). True iff the func decl carried the inline `export`
//      keyword AND `ctx.funcs.exports[name]` was already populated by parent
//      decl processing. Only the inline-emit gate below (`(func (export "name") ...)`)
//      should read it — that emit path requires the inline-syntax invariant
//      to avoid duplicate-export collisions with sec.customs.
//
//   2. `isExported(f)` — *semantic* "is this func reachable from JS via any
//      export?". Covers the four forms equally:
//        • inline:           `export function foo` → exports[foo]=true
//        • non-aliased:      `function foo; export { foo }` → exports[foo]='foo'
//        • aliased:          `function foo; export { foo as bar }` → exports[bar]='foo'
//        • default-by-name:  `function foo; export default foo` → exports['default']='foo'
//      Every public-ABI gate (boundary wrap, rest-param packing, i64 ABI,
//      cross-call signature narrowing) should consult this.

/** Semantic export predicate. Use everywhere the question is "should this
 *  func behave as part of the public ABI?" — boundary-wrap, rest-pack,
 *  i64-ABI, sig-narrowing gates.
 *
 *  `f.exported` short-circuits the inline-export case (no map walk needed);
 *  the value-scan picks up `export { f }` / `export { f as g }` / `export
 *  default f` where the source name appears as a *value* keyed under the
 *  public name. */
export const isExported = (f) => {
  if (f?.exported) return true
  // The registry owns a null-prototype table. Iterate its keys directly so
  // repeated ABI queries need no temporary values array.
  for (const key in ctx.funcs.exports) if (ctx.funcs.exports[key] === f?.name) return true
  return false
}

/** Whether the program exports `f` under a name of its own, not only as part of the runtime's
 *  contract with the host (`__jz_…`, a std module's: prepare/handlers.js STD_HOST_EXPORTS). */
export const isProgramExport = f => {
  for (const key in ctx.funcs.exports) {
    const v = ctx.funcs.exports[key]
    if ((v === f.name || v === true && key === f.name) && !key.startsWith('__jz_')) return true
  }
  return false
}

/** Whether callers nobody lists reach `f`: the host through an export, any code through its
 *  value (`keep = [f]`, `{ f }`, `xs.map(f)`; `taken` the names the program takes as values,
 *  programFacts.addressTakenNames). Its calls by name are all listed all the same. */
export const isOpen = (f, taken) => isExported(f) || taken?.has(f.name) === true

/** Whether the host may call `f` with values of its own: a program's export with a
 *  boxed parameter. The runtime's take none: a promise it made and what an import's
 *  promise came to (`__jz_p_finish`), which that import brought in, or a symbol's number. */
const hostArguments = f => isProgramExport(f) && f.sig?.params?.some(p => p.type === 'f64')

// Whether the program names a global of the host's (prepare's census: emission, which imports them, comes later).
const namesHost = () => ctx.module.hostNamed.size > 0 || ctx.module.hostFree.size > 0

// Whether the host calls the program with values of its own: an export, or a function it was given.
const hostCalls = () => ctx.funcs.list.some(hostArguments) || ctx.summary?.hostCalls() === true

/** Query after planning: imports and public parameter carriers are settled.
 *  Helper demand cannot prove ingress; it depends on emission order. */
export const hasExternalIngress = () => {
  if (ctx.transform.targetProfile.envImports && namesHost()) return true
  if (ctx.facts.externalIngress == null) ctx.facts.externalIngress = ctx.transform.targetProfile.envImports && (
    ctx.module.imports.some(i => i[3]?.[0] === 'func') ||
    ctx.funcs.list.some(hostArguments)
  )
  return ctx.facts.externalIngress
}

// The result of an imported function the program reads, or a call that hands
// the host anything but primitives (a closure the host may call back with its
// own values), brings host values in; a call in statement position with
// primitive arguments, or an import whose spec declares a primitive result
// (`performance.now`), brings none.
const PRIMITIVE_RESULTS = new Set([VAL.NUMBER, VAL.STRING, VAL.BIGINT])
const PRIMITIVE_ARG_TAGS = ~(bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT) | NULL_BITS) & TAGS
const importIngress = () => {
  const aliases = new Set()
  for (const i of ctx.module.imports) if (i[3]?.[0] === 'func') {
    const name = i[3][1].slice(1)
    if (!PRIMITIVE_RESULTS.has(ctx.module.hostImportValTypes.get(name))) aliases.add(name)
  }
  if (!aliases.size) return false
  let found = false
  const visit = (n, parent, func) => {
    if (found || !Array.isArray(n)) return
    if (n[0] === '()' && aliases.has(n[1])) {
      const view = ctx.summary?.at(func?.sig ?? null)
      if (!parent || (parent[0] !== ';' && parent[0] !== '{}')) { found = true; return }
      for (const arg of commaList(n[2])) {
        const k = view?.kindOfExpr(arg)
        if (k == null || (k & PRIMITIVE_ARG_TAGS) !== 0) { found = true; return }
      }
    }
    for (let i = 1; i < n.length; i++) visit(n[i], n, func)
  }
  for (const f of ctx.funcs.list) if (f.body) visit(f.body, null, f)
  for (const init of ctx.module.moduleInits ?? []) visit(init, null, null)
  return found
}

/** Whether the host can hand the module a value the summary cannot bound: a
 *  host global, a parameter of an exported function or of one the host holds
 *  (`make()` an export answers, a callback an import is handed), an import's
 *  result (importIngress). Narrower than hasExternalIngress, which also counts
 *  an import the program only calls. */
export const hostValueIngress = () => {
  if (!ctx.transform.targetProfile.envImports) return false
  if (ctx.facts.hostValueIngress == null) ctx.facts.hostValueIngress = namesHost() || hostCalls() || importIngress()
  return ctx.facts.hostValueIngress
}

/** Whether the host can hand the module a BigInt: as an argument, under any host, or as a value of its own; where the
 *  program reads what it catches (`caught`), also as one a function it gave the program throws, under any host (WASI's
 *  own functions answer a number and throw nothing). */
export const hostBigintIngress = (caught) => hostCalls() || hostValueIngress() ||
  caught && ctx.module.imports.some(i => i[3]?.[0] === 'func' && i[1] !== '"wasi_snapshot_preview1"')

/** Whether an object of the program can reach the host, whose decoder then needs
 *  its layout: the host hands values in or takes them (hostValueIngress), an
 *  export answers one, a module binding is exported, the program throws values
 *  of its own, or modules share the memory. Without one the host decodes the
 *  runtime's own Errors alone. */
export const hostReadsObjects = () => {
  if (ctx.memory.shared || ctx.runtime.thrown || hostValueIngress()) return true
  for (const key in ctx.funcs.exports) { const v = ctx.funcs.exports[key]; if (!ctx.funcs.map?.has(typeof v === 'string' ? v : key)) return true }
  return ctx.funcs.list.some(f => isExported(f) && (r => r == null || (r & PRIMITIVE_ARG_TAGS) !== 0)(ctx.summary?.resultOf(f.name)))
}

/** Whether a value of summary kind `k` may be a host object or function: one
 *  the summary cannot bound, where the host can hand the module values. A
 *  query: no link demand. */
export const mayHoldHostValue = k => (k == null || unboundedPresent(k)) && hostValueIngress()

/** Whether a receiver a site cannot type may be a host object (the host can
 *  hand the module one, hasExternalIngress), demanding the host arm of the
 *  kernels the site calls. */
export const demandHostReceiver = () => {
  if (!ctx.transform.targetProfile.envImports || !hasExternalIngress()) return false
  setLinkDemand('external')
  return true
}

/** Collect JS-visible export names that resolve to `funcName` (as an array).
 *  Used to emit per-export ABI metadata in custom sections — one entry per
 *  JS-visible name, since the host (interop.js wrap) keys by export name. */
export function exportNamesOf(funcName) {
  const names = []
  for (const key in ctx.funcs.exports) {
    const val = ctx.funcs.exports[key]
    if ((val === true && key === funcName) || val === funcName) names.push(key)
  }
  return names
}
