/**
 * The per-node handler dispatch table (`handlers`) and `prep` (the universal recursion
 * entry every handler's rewrite half calls on its children) — plus the ~21 helper
 * functions handlers' body calls out to (prepDecl, prepareModule, resolveCallee,
 * defFunc, the typeof/strict-eq family, destructuring expansion, builtin-alias
 * registration, constructor/call folding, ...), each of which itself calls back into
 * `prep` to recurse. This is a classic recursive-descent interpreter shape: one
 * dispatch table, mutually recursive with its own helpers by construction, not an
 * artifact of the split. A verified Tarjan SCC over the full dependency graph confirms
 * these ~25 declarations form a single strongly-connected component with no acyclic
 * 2-way split; jz's own resolveModuleGraph (unlike Node) rejects import cycles, so
 * (deviating from .work/prepare-split.md's primary "accept one circular import between
 * handlers.js and handler-helpers.js" plan) this file carries the whole cluster — the
 * doc's own stated fallback for exactly this case.
 *
 * Prepared computed deletes keep receiver and key as separate operands. Binding, numeric-buffer and
 * frame-effect scans must visit both; key conversion can call user code, throw, and publish
 * storage.
 *
 * @module prepare/handlers
 */

import { lowerIteratorPattern, hasArrayPattern } from '../iterator-pattern.js'
import { addSource, ctx, declGlobal, emitArity, err, here, holds, modKey, modOf, scopeKey, setFeature, warn } from '../ctx.js'
import { INTRINSIC_ARITY } from '../builtin-signatures.js'
import { createFunction } from '../function.js'
import { BUILTIN_MEMBER, CLASS_OF, copyLoc, markSource, MUTATE_OPS, PARAM_DEFAULT, PARAM_KIND, PARAM_NAME, PARAM_PATTERN, REFS_THROUGH_ARROWS, T, TYPEOF, accessorOf, argList, isAccessorSlot, alwaysReturns, blockList, classifyParam, isBlockBody, cloneNode, collectAllBoundNames, collectParamNames, extractParams, handlerArgs, hasOptionalChain, isBrand, isSpread, placedArgs, refsName, regexGroups, some, walkAst, withLoc, isArrayIndexKey, nodeEqual, ungroup } from '../ast.js'
import { ARRAY_METHODS, K, MAP_METHODS, PROTO_NAMES, SET_METHODS, TYPED_MEMBERS } from '../summary/kind.js'
import { isRegExp } from '../regex-syntax.js'
import { HOST_GLOBALS, isNamedCallee, COLLECTION_CTORS, CTORS, hasModule, includeForArrayAccess, includeForArrayLiteral, includeForCallableValue, includeForGenericMethod, includeForNamedCall, includeForNumericCoercion, includeForObjectLiteral, includeForObjectPattern, includeForOp, includeForProperty, includeForRuntimeCtor, includeForStringOnly, includeForStringValue, includeMods, includeModule } from '../autoload.js'
import { censusShapedNode } from '../kind.js'
import { anyMethod } from '../kind/methods.js'
import { REJECT_IDENTS, constantStore, deletedBuiltin, rejectHandlers } from '../op-policy.js'
import { recordGlobalRep } from '../compile/infer.js'
import { definitelyAssigned } from '../summary/definite.js'
import { NO_VALUE, staticObjectProps, staticPropertyKey, staticValue } from '../static.js'
import { TYPED_ELEM_NAMES } from '../../layout.js'
import { ERR_CLASS_NAMES } from '../../err-codes.js'
import { errorCause } from '../kind/shape.js'
import { hasFunc, isFuncValueLocal, isUnresolvableBareIdent, renameFunc, shadowsBuiltin } from './closure-lift.js'
import { liftIIFEs } from './lift-iife.js'
import { moduleCode } from './module-code.js'
import { liftCalled } from './lift-called.js'
import { STD_HOST_EXPORTS, STD_RUNTIME_ROOTS } from '../std/index.js'
import { wellKnownSymbol } from '../well-known.js'
import { MUTATING_ARRAY_METHODS, alwaysFalsy, alwaysTruthy, dropDeadPostfix, foldConstIf, stringValue, stripBoolNot, truncateUnreachable } from './const-fold.js'
import { arrayLiteralItems, isDestructPattern, patternItems, simpleArrayPatternItems, substPattern } from './destructure.js'
import { mintLocal, moduleFunctions, reassignedNames } from './ident-purity.js'
import { chainParts, logicalAssign, steppedTarget } from './conditionals.js'
import { bindStaticConst, bindStaticGlobal, deleteStaticGlobal, hoistIndexedConstLiterals, invalidateMutatedArray, staticString, staticStringArrayValues, staticStringExpr, stringArrayValues } from './literals.js'
import { addHostImport, hostCallee, hostMeta, hostNames, hostNamespace } from './host-functions.js'
import { INTRINSIC_CALLEES, builtinAliasKeyOf, bundledSource, foldImportMetaResolve, foldNamespaceIntrospection, importMetaUrl, isBundledModule, isImportMeta, isImportMetaProp, moduleAstFor, namespaceMemberAliases, namespaceMemberAssigns, namespaceModOf, recordModuleInitFacts, resolveImportMeta } from './module-resolve.js'
import { bindSchema, censusUnknownInitDecl, objLiteralSid } from './schema.js'
import { importEdge, namespaceValue } from './module-eval.js'
import { bindTo, bindingNames, blockDeclNames, bodyCapturesName, boundTo, declareGlobal, inlineArrayLen, isDeclared, namesAny, popScope, prescanBlockDecls, pushScope, resolveScope } from './scope.js'
import { CONSTANTS, ERR_CLASS_SET, F64_CONSTANTS, GLOBALS, INSTANCEOF_ALLOW, NS_CTORS, NS_OBJECTS, SIMD_NS, STATIC_CONSTS, arrowWrites, assignedStaticGlobals, builtinMemberKey, freshPrepareId, funcLocalNames, funcValueNames, mutatedArrayNames, openPrepState, ownerStack, prepState, promiseRecvNames, renameSerial, scopes, staticConstScopes, withResolversRecvNames, BUILTIN_FNS, GLOBAL_TYPEOF, builtinGlobalOf, builtinValueMessage, heldName, hostGlobalName } from './state.js'


// Avoid materializing `node.slice(1)` at every recursive dispatch. Nearly all
// AST operators have at most four operands; only declaration/list outliers use
// the allocating fallback.
const callHandler = (handler, node) => {
  switch (node.length) {
    case 1: return handler()
    case 2: return handler(node[1])
    case 3: return handler(node[1], node[2])
    case 4: return handler(node[1], node[2], node[3])
    case 5: return handler(node[1], node[2], node[3], node[4])
    default: return handler(...node.slice(1))
  }
}

// Zero and NaN are valid numeric imports, despite being falsy.
const hasHostImport = (mod, name) => {
  const spec = ctx.module.hostImports?.[mod]?.[name]
  return typeof spec === 'number' || !!spec
}

// Module export names may be quoted strings or keyword IdentifierNames. The
// parser represents the latter's true/false/null/undefined spellings as literals.
const moduleName = node => {
  if (typeof node === 'string') return node
  if (Array.isArray(node) && (node[0] === 'bool' || node[0] == null &&
      (typeof node[1] === 'string' || node[1] == null))) return staticPropertyKey(node)
  return err('Invalid module export name — use an identifier or string literal')
}

// The export names the module's ABI owns: its memory and every `__jz_` export
// the host reads (interop.js). A program export never takes one (its own
// `_initialize` or `_start` is the WASI entry, after jz's init: optimize/watr-tail.js
// legalizeInit); a bundled module's export stays its own until the program re-exports it.
const RESERVED_EXPORT = /^memory$|^__jz_/
const exportName = (name) => {
  if (ctx.module.moduleStack.length === 0 && RESERVED_EXPORT.test(name))
    err(`export '${name}' takes a name the module's ABI reserves (memory and the __jz_ prefix): rename it`)
  return name
}

/** Lower one node. A written node is the current position while it lowers
 *  (ctx.js), and what it lowers to stands at its place. */
export function prep(node) {
  if (!Array.isArray(node) || node.loc == null) return prepNode(node)
  const outer = ctx.error.loc
  ctx.error.loc = node.loc
  const out = withLoc(prepNode(node), node)
  ctx.error.loc = outer
  return out
}

// The groups a pattern only the run knows is taken to capture: past the slots of a closure's call, so what hands them on hands a list.
const MADE_GROUPS = 20

// A test of a builtin by its name (`performance && performance.now()`): it is there, and no value is held.
const tested = (n) => typeof n === 'string' ? builtinGlobalNamed(n) ? [, true] : n
  : Array.isArray(n) && (n[0] === '&&' || n[0] === '||') ? withLoc([n[0], tested(n[1]), tested(n[2])], n) : n

// Whether an expression shows that its program computes past 64 bits: a BigInt literal that is longer, a shift or a power
// of literals that is, the text of one given to `BigInt`. Such a program's BigInts take any size (src/ir/bigint.js
// wideBig); any other's are 64 bits. 2^64 itself, added or taken away, is how a program of 64 bits turns a word's sign
// (`x < 0n ? x + 0x10000000000000000n : x`): beside another operator it is a number like any other.
const literalBig = (n) => !Array.isArray(n) ? null : n[0] === 'bigint' ? n[2] ?? n[1]
  : n[0] === '()' && n[1] === 'BigInt' && Array.isArray(n[2]) && n[2][0] == null && Number.isInteger(n[2][1]) ? String(n[2][1]) : null
const longText = (digits) => /^[0-9]+$/.test(digits) && (digits.length > 20 || digits.length === 20 && digits > '18446744073709551615')
/** The bits past which it goes, of an expression over literals: 65 is 2^64. */
const bitsPast = (n) => {
  if (!Array.isArray(n)) return 0
  if (n[0] === 'bigint') return n.length < 3 ? 0 : n[2] === '18446744073709551616' ? 65 : 66
  if (n[0] === '<<' && literalBig(n[1]) != null && literalBig(n[2]) != null) return Number(literalBig(n[1])) === 0 ? 0 : Math.log2(Number(literalBig(n[1]))) + Number(literalBig(n[2])) + 1
  if (n[0] === '()' && n[1] === '__big_pow' && Array.isArray(n[2]) && n[2][0] === ',' && literalBig(n[2][1]) != null && literalBig(n[2][2]) != null)
    return Number(literalBig(n[2][1])) < 2 ? 0 : Math.log2(Number(literalBig(n[2][1]))) * Number(literalBig(n[2][2])) + 1
  if (n[0] === '()' && n[1] === 'BigInt' && Array.isArray(n[2]) && (n[2][0] === 'str' || n[2][0] == null) && typeof n[2][1] === 'string')
    return /^\s*0[xX]0*[1-9a-fA-F][0-9a-fA-F]{16}/.test(n[2][1]) || longText(n[2][1].trim().replace(/^[+-]?0*/, '')) ? 66 : 0
  return 0
}
const makesBigint = (n) => n[0] === 'bigint' || n[0] === '()' && n[1] === 'BigInt'
const needsWide = (n) => {
  if (bitsPast(n) > 65) return true
  // (a word shifted by its whole width leaves nothing of it in 64 bits)
  if ((n[0] === '<<' || n[0] === '<<=') && literalBig(n[1]) == null && literalBig(n[2]) != null && Number(literalBig(n[2])) >= 64) return true
  for (let i = 1; i < n.length; i++) if (bitsPast(n[i]) === 65 && n[0] !== '+' && n[0] !== '-' && n[0] !== '+=' && n[0] !== '-=') return true
  return false
}

function prepNode(node) {
  if (Array.isArray(node) && node[0] === 'this') { ctx.closure.receiver = true; return node }
  if (Array.isArray(node)) includeForOp(node[0])
  // (the open model's values go where no one follows them: its BigInts are of any size)
  if (!ctx.features.wideBigint && Array.isArray(node) && (ctx.transform.openMembers && makesBigint(node) || needsWide(node))) setFeature('wideBigint', true)
  // Whole-program "does a Symbol ever get made" flag, taken in this one walk ahead of every
  // emission, so that no later reader depends on an order: a `Symbol(…)` or `Symbol.for(…)` call (jz:symbol's own among them).
  if (Array.isArray(node) && node[0] === '()' && (node[1] === 'Symbol' ||
      Array.isArray(node[1]) && node[1][0] === '.' && node[1][1] === 'Symbol' && node[1][2] === 'for'))
    setFeature('symbols', true)
  // Whole-program "does a jz Error object ever get constructed" flag — mirrors the
  // bigint flag immediately above (order-independence for the same reason: a
  // template literal stringifying a caught Error, ir.js's toStrI64 Error-schema
  // arm, can textually precede the `new Error(...)`/`Error(...)` call site that
  // proves the schema exists at all). Catches BOTH the `new X(...)` raw shape
  // (before the 'new' handler rewrites it) and the bare-call `X(...)` shape — one
  // of the 7 built-in classes (.work/archive/todo.md §deletion-sweep §2: `Error(x)` without `new`
  // also constructs a fresh Error, same as `new Error(x)`). A shadowed `Error`
  // identifier (`function Error(x){…}`) can false-positive this flag — harmless:
  // ir.js's guard is a runtime tag+schema compare that simply never fires for a
  // program that never actually calls the real ctx.core.emit['Error'].
  //
  // `new X(args)` with any args (the common shape) parses as `['new', ['()', X,
  // args]]` — the class name sits one level DEEPER than a bare `node[1]` string
  // check would reach, so `ctorCallee` must unwrap this nested shape (same
  // unwrap the 'new' handler below already does, for the identical reason).
  // jzify's default-mode transform flattens `new X(args)` to a bare `['()', X,
  // args]` call before prepare ever runs (module/core.js's Error emitters work
  // identically with or without `new`), so a scan that only checked the bare
  // shape would still be correct in default mode — but STRICT mode skips jzify
  // and the raw nested parser shape survives to prepare, where it needs this
  // explicit unwrap (.work/archive/todo.md §deletion-sweep).
  const ctorCallee = Array.isArray(node) && node[0] === 'new' && Array.isArray(node[1]) && node[1][0] === '()' ? node[1][1]
    : Array.isArray(node) && (node[0] === 'new' || node[0] === '()') ? node[1] : null
  if (typeof ctorCallee === 'string' && ERR_CLASS_SET.has(ctorCallee)) {
    setFeature('error', true)
    // errorClasses mutates the SAME Set object in place (no key-level write for
    // setFeature's tripwire to see) — both call sites run mid-prepare like `error`
    // above, so it never needs the guard.
    ;(ctx.features.errorClasses ??= new Set()).add(ctorCallee)
  }
  // A bound catch may materialize any class, so every class joins the census
  // before the first function emits. A binding-less catch observes nothing and
  // registers nothing. Emission narrows further, to a binding actually read.
  if (Array.isArray(node) && node[0] === 'try' &&
      node.some(c => Array.isArray(c) && c[0] === 'catch' && typeof c[1] === 'string')) {
    setFeature('error', true)
    for (const cls of ERR_CLASS_SET) (ctx.features.errorClasses ??= new Set()).add(cls)
  }
  // Implicit runtime errors must join the census before any function emits:
  // catch/instanceof/stringification may precede the throwing function.
  // Over-approximate possibility here; actual construction is demand-linked.
  if (Array.isArray(node) && (node[0] === '/' || node[0] === '%' || node[0] === '/=' || node[0] === '%=')) {
    setFeature('error', true)
    ;(ctx.features.errorClasses ??= new Set()).add('RangeError')
  }
  // A dynamic call or member read may throw for a nullish receiver.
  if (Array.isArray(node) && (node[0] === '.' || node[0] === '()') && censusShapedNode(node[1])) {
    setFeature('error', true)
    ;(ctx.features.errorClasses ??= new Set()).add('TypeError')
  }
  // Promise executor resolve/reject closures (jzify/async.js's __p_exec(fn)
  // calls fn((v)=>…, (e)=>…) — see async.js's ASYNC_RUNTIME) have no static
  // binding site of their OWN: they're injected AT THE __p_exec CALL SITE,
  // invisible to isFuncValueRecv's existing hasFunc/isFuncValueLocal proof
  // below (both keyed off a name whose OWN declaration RHS is a literal
  // `=>`). A name copied straight from one of these params (`resolve = a`,
  // test262 Promise/exec-args.js's exact shape) has no such literal RHS
  // either, so `.length`/`.name` on it fell through to a silent wrong value
  // at the generic dynamic-property layer (module/core.js emitPropAccess/
  // buildLengthHelper) — with no SOUND way to catch it there: that
  // dispatcher runs for the COMPILER'S OWN self-hosted code too, and
  // module/core.js's emitArity (`h?.argc ?? h?.length`, src/ctx.js) reads
  // `.length` off exactly this shape (an unresolved-kind closure PARAMETER)
  // as a normal, tolerated pattern throughout the compiler's own emit-table
  // arity probes — a receiver-kind RUNTIME guard there broke self-hosting
  // (confirmed live: crashed the kernel on every single compile via
  // emitArity, kernel-oracle 3/14 — reverted). Reject HERE instead, only at
  // compile time and only for this one named construct: jz's own compiler
  // source never writes `new Promise`/`__p_exec` (verified — zero hits), so
  // this scan can never fire while compiling the compiler itself. Scans the
  // executor's OWN literal body for a bare `outer = firstOrSecondParam`
  // copy-through and adds `outer`'s post-rename spelling to funcValueNames —
  // the SAME set isFuncValueRecv already consults for a directly-literal-
  // bound name, just reached one hop later (through the param, not a `=>`
  // RHS).
  if (Array.isArray(node) && node[0] === '()' && node[1] === '__p_exec' && Array.isArray(node[2])) {
    const executor = node[2]
    const eop = executor[0]
    const rawParams = eop === '=>' ? executor[1] : eop === 'function' ? executor[2] : null
    const execBody = eop === '=>' ? executor[2] : eop === 'function' ? executor[3] : null
    let params = rawParams == null ? [] : extractParams(rawParams).slice(0, 2).filter(p => typeof p === 'string')
    // An executor whose body reads `arguments` was already rewritten by
    // jzify's lowerArguments BEFORE prepare ever sees it: the real params
    // (a, b) vanish behind a single rest param, recovered inside the body's
    // own destructure `let a = arg0[0], b = arg0[1]` (test262 exec-args.js's
    // own real shape: its executor's THIRD statement is `argCount =
    // arguments.length`, confirmed live to trigger exactly this rewrite).
    // classifyParam (src/ast.js) is the SAME rest-param recognizer prepare's
    // own param-processing already trusts elsewhere.
    if (!params.length && rawParams != null) {
      const rp = extractParams(rawParams)
      if (rp.length === 1 && classifyParam(rp[0])[PARAM_KIND] === 'rest') {
        const restName = classifyParam(rp[0])[PARAM_NAME]
        const stmts = Array.isArray(execBody) && execBody[0] === '{}' && Array.isArray(execBody[1]) && execBody[1][0] === ';'
          ? execBody[1].slice(1) : []
        const recovered = []
        for (const s of stmts) {
          if (!Array.isArray(s) || (s[0] !== 'let' && s[0] !== 'const')) continue
          for (let i = 1; i < s.length; i++) {
            const d = s[i]
            if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' &&
                Array.isArray(d[2]) && d[2][0] === '[]' && d[2][1] === restName &&
                Array.isArray(d[2][2]) && d[2][2][0] == null && typeof d[2][2][1] === 'number')
              recovered[d[2][2][1]] = d[1]
          }
        }
        params = recovered.slice(0, 2).filter(p => typeof p === 'string')
      }
    }
    if (params.length) {
      const paramSet = new Set(params)
      walkAst(execBody, { enter: n => {
        const nop = n[0]
        if (nop === '=' && typeof n[1] === 'string' && typeof n[2] === 'string' && paramSet.has(n[2])) {
          const outer = scopes.length && isDeclared(n[1]) ? resolveScope(n[1]) : n[1]
          funcValueNames[funcValueNames.length - 1]?.add(outer)
        }
        if (nop === '=>') return false  // the executor's own nested closures are a separate scope
      } })
    }
  }
  if (node == null) return [, 0] // null/undefined → 0 literal
  // Keep boolean identity (was folded to 1/0). The working representation is
  // still i32/f64 0/1 — emit lowers the raw boolean — but valTypeOf now reads
  // VAL.BOOL off the literal, so typeof/String/JSON/host boundary stay faithful.
  if (node === true) return [, true]
  if (node === false) return [, false]
  if (!Array.isArray(node)) {
    if (typeof node === 'string') {
      const conversion = primitiveCtorOf(node)
      if (conversion === 'Boolean') { includeForCallableValue(); return prep(['=>', 'x', ['!', ['!', 'x']]]) }
      if (conversion === 'Number') { includeForCallableValue(); return prep(['=>', 'x', ['()', 'Number', 'x']]) }
      if (node in CONSTANTS) return [, CONSTANTS[node]]
      if (node in F64_CONSTANTS) return [, F64_CONSTANTS[node]]
      if (REJECT_IDENTS[node]) err(REJECT_IDENTS[node])
      // A bare #name ident outside its class body: the `#field in obj` brand check
      // (or a leaked private name). Reject with intent, not "not in scope".
      if (node[0] === '#') err(`private name '${node}' not supported — jz has no class-based private fields (no #field declarations, no #field in obj brand checks); use a plain property with a naming convention instead, e.g. this._${node.slice(1)}`)
      // Block locals shadow module imports/globals, even when the local keeps the same name.
      if (scopes.length && isDeclared(node)) return scopedRead(node)
      // A user top-level binding (`let Math = …`) shadows a same-named builtin
      // namespace seeded into the scope chain (`Math → math`). Resolve to the
      // user global, not the builtin. (Mangled globals drop their original name
      // from userGlobals, so this fires only for un-renamed user bindings.)
      if (ctx.scope.userGlobals?.has?.(node)) return node
      // Host numeric constant (`Math.PI` etc.) → fold to its f64 literal. Placed after the
      // local/user-global checks above so a same-named binding still shadows it.
      if (ctx.scope.hostConsts && node in ctx.scope.hostConsts) return [, ctx.scope.hostConsts[node]]
      // A source module's namespace as a value (`import()`'s result, an
      // `import * as ns` passed on): its namespace object (module-eval.js).
      if (ctx.module.namespaces?.[node]) return namespaceValue(ctx.module.namespaces[node])
      const bound = ctx.scope.chain[node], resolved = scopeKey(node)
      if (resolved?.includes('.')) return sourceBuiltin(resolved)
      // A builtin global the module binds no import or alias to: a user function
      // of its name (`let parseInt = (s) => …`) takes it; Boolean/Number as a
      // value (`.filter(Boolean)`, `.map(Number)`) is an arrow applying the
      // conversion; any other function stays itself, not the module its seed
      // names.
      if (bound == null && GLOBAL_TYPEOF[node]) {
        if (hasFunc(node)) return node
        if (BUILTIN_FNS.has(node)) return node
      }
      // A function of the target named bare (`parseInt`, `isNaN`) is that function, not the
      // module that serves it (the chain seeds the module for the call's sake).
      if (!shadowsBuiltin(node) && namesTargetFn(node)) return node
      // Cross-module import: mangled name (e.g. __util_js$clone); a namespace alias, the
      // builtin it holds. A builtin's own seed leaves the name as written (below).
      if (bound != null && bound !== node) return keyValue(bound, node)
      // A name nothing of the program declares: the host's global of that name
      if (!resolved && hostFree(node)) return hostGlobalNode(node)
      if (HOST_GLOBALS.has(node) && !moduleDeclares(node)) ctx.module.hostNamed.add(node)
      // a name the module may declare further on, read as a variable here: a declaration
      // that would give it no storage has to know of it (prepDecl's alias)
      ctx.scope.early.add(node)
      // Block scope: resolve renames
      if (scopes.length) return resolveScope(node)
    }
    return node
  }

  const op = node[0]
  const strictSpelling = ctx.transform.strict && !ctx.module.inStd
  if (op === 'void' && strictSpelling) err('strict mode: `void` is prohibited — write `undefined`.')
  // jz's `==`/`!=` follow JS loose equality (statically-known mixed types coerce:
  // `1 == "1"` is true), so default mode accepts them for JS parity. strict enforces
  // the canonical subset, where `===`/`!==` are the one spelling — reject the loose form,
  // the source's own (it has a position; the test an optional link is lowered to has none).
  if ((op === '==' || op === '!=') && strictSpelling && node.loc != null)
    err(`strict mode: \`${op}\` is prohibited — use \`${op}=\`. jz's \`${op}\` follows JS loose equality; the canonical subset spells equality \`===\`/\`!==\` only.`)
  // A builtin-namespace member alias (`let sin = Math.sin`, `let {sin} = Math`)
  // carries no storage — writing through it would silently target nothing.
  // Catch every write form (`=`, compound `+=`-family, `++`/`--`) here, ahead
  // of per-op handlers, so none of them need their own copy of this check.
  const writeName = MUTATE_OPS.has(op) ? ungroup(node[1]) : null
  if (typeof writeName === 'string') {
    const name = writeName
    const aliasKey = builtinAliasKeyOf(name)
    if (aliasKey) err(`Cannot reassign '${name}' — bound to builtin '${aliasKey}' via alias/destructuring; builtin-namespace bindings are compile-time only, not writable storage. Declare a fresh local instead, or reference '${aliasKey}' directly`)
    const namespace = !shadowsBuiltin(name) && namespaceModOf(name)
    if (namespace && namespace !== name)
      err(`Cannot reassign '${name}' — builtin namespace aliases have no runtime storage`)
    // Assignment to a const binding is a compile error (ES: runtime TypeError).
    // Resolve through the live block scopes so a shadowing `let` of the same
    // name stays writable; a module-level const no pattern declares is guarded by emit's isConst too.
    const local = scopes.length > 0 && isDeclared(name), target = local ? resolveScope(name) : name
    if (typeof target === 'string' && !prepState.binding?.has(target) && (staticConstScopes.some(f => f[STATIC_CONSTS]?.has(target)) ||
        !local && (prepState.constants?.has(name) || ctx.module.hostFns.has(ctx.scope.chain[name]) || ctx.scope.hostConsts?.[name] !== undefined)))
      err(constantStore(name))
  }
  if (op == null) {
    if (typeof node[1] === 'string') {
      includeForStringValue()
      return ['str', node[1]]  // string literal
    }
    return [, node[1]]  // number literal
  }
  const handler = handlers[op]
  if (handler) {
    const out = copyLoc(node, callHandler(handler, node))
    if (ctx.transform.sourceMap && out?.[0] === '=>' && out.sourceLoc != null)
      out[2] = copyLoc(out, Array.isArray(out[2]) ? out[2] : [',', out[2]])
    return out
  }
  const out = [op]
  for (let i = 1; i < node.length; i++) out.push(prep(node[i]))
  return copyLoc(node, out)
}

/** Whether an expression is a member reference, plain or optional. */
const isMemberRef = (n) => Array.isArray(n) && (n[0] === '.' || n[0] === '?.' || n[0] === '?.[]' || n[0] === '[]' && n.length === 3)

/** The one literal `Object.assign(lit, lit…)` makes: the target's entries, then each source's, as
 *  they evaluate and as they are stored (a later source's key keeps the place its first store
 *  gave it; a spread copies where it stands either way). Null where an argument is no literal of
 *  static keys, where a key repeats (the staged form of a repeated key takes no spread beside
 *  it), and where a key is an accessor's: a store through one is no definition. */
function assignedLiteral(list) {
  const items = [], seen = new Set()
  if (!list.length) return null
  for (const arg of list) {
    const lit = ungroup(arg)
    if (!Array.isArray(lit) || lit[0] !== '{}') return null
    const own = lit.length === 1 || lit[1] == null ? [] : lit.length > 2 ? lit.slice(1) : Array.isArray(lit[1]) && lit[1][0] === ',' ? lit[1].slice(1) : [lit[1]]
    for (const p of own) {
      if (Array.isArray(p) && p[0] === '...' && p.length === 2) { items.push(p); continue }
      const key = typeof p === 'string' ? p : Array.isArray(p) && p[0] === ':' && p.length === 3 && typeof p[1] === 'string' ? p[1] : null
      if (key === null || seen.has(key) || isAccessorSlot(key)) return null
      seen.add(key)
      items.push(p)
    }
  }
  return copyLoc(list[0], items.length ? ['{}', [',', ...items]] : ['{}'])
}

// One argument whose prepared form is a sequence is ONE argument, its value the last
// operand: `f((a, b))`, whose grouping prep strips; `f(g.call(mk(), x))`, the receiver
// run first; `f([a, b] = r)`, a destructuring's steps. Bare, emit cannot tell it from an
// argument list and splats it into N arguments, so it stays a group of one (ast.js
// argList). With ≥2 arguments the list's own comma already nests it.
const isSeq = (n) => Array.isArray(n) && n[0] === ','
const prepSole = (a) => { const p = prep(a); return isSeq(p) && !isSeq(a) ? [',', p] : p }

/** Whether an expression declares a binding of its own function: a `let` or a `const` outside every arrow in it. */
const declares = (n) => Array.isArray(n) && n[0] !== '=>' && (n[0] === 'let' || n[0] === 'const' || n.some(declares))

// `(c ? f : g)(args)` as `c ? f(args) : g(args)`, for a choice (grouped, nested)
// whose every leaf is a name and arguments that are names or literals, so the copy
// in each arm costs nothing; null otherwise.
const choiceOfCalls = (callee, args) => {
  const bare = (n) => Array.isArray(n) && n[0] === '()' && n.length === 2 ? bare(n[1]) : n
  const names = (n) => { n = bare(n); return typeof n === 'string' || (Array.isArray(n) && n[0] === '?' && n.length === 4 && names(n[2]) && names(n[3])) }
  const c = bare(callee)
  if (!Array.isArray(c) || c[0] !== '?' || !names(c)) return null
  const list = args.length === 1 && Array.isArray(args[0]) && args[0][0] === ',' ? args[0].slice(1) : args
  if (!list.every(a => a == null || typeof a === 'string' || (Array.isArray(a) && a[0] == null && a.length === 2))) return null
  const call = (n) => { n = bare(n); return typeof n === 'string' ? ['()', n, ...args.map(cloneNode)] : ['?', n[1], call(n[2]), call(n[3])] }
  return call(c)
}

/** A member read off a value of the program's own. */
const ownMember = (obj, prop) => {
  includeForProperty(prop)
  if (prop === 'prototype') ctx.schema.register([])   // the empty object a function's reads as (module/core.js `.closure:prototype`)
  return ['.', prep(obj), prop]
}

const handlers = {
  ...rejectHandlers(err),
  // Spread operator: [...expr] in arrays, f(...args) in calls, {...obj} in objects
  // An object rest's spread carries the keys it skips (ast.js spreadExclusions).
  '...'(expr, ...excluded) {
    includeForArrayLiteral()
    return ['...', prep(expr), ...excluded.map(prep)]
  },

  'debugger': () => null,

  // A logical assignment is the join it says (conditionals.js).
  ...Object.fromEntries(['||=', '&&=', '??='].map(op => [op, (target, value) => {
    const { held, join } = logicalAssign(op, target, value, PLACES)
    return withHeld(held, () => prep(join))
  }])),

  // A bare binding's read/modify/write is one ordinary binary expression and
  // assignment. Normalize before the summary so the write edge and both
  // operands have the same contracts as `x = x | y`.
  // Member references still need their receiver/key single-evaluation lowering.
  ...Object.fromEntries(['&=', '|=', '^=', '<<=', '>>=', '>>>='].map(op => [op, (name, value) => {
    name = ungroup(name)
    return typeof name === 'string'
      ? prep(['=', name, [op.slice(0, -1), name, value]])
      : [op, prep(name), prep(value)]
  }])),

  // Named static-key delete (.x, ["x"]) would change the fixed schema → reject.
  // Numeric indexed deletes use the same runtime presence store as computed keys.
  // Computed-key delete (obj[expr]) — including jessie's `delete ctx[k]` — lowers
  // to runtime __dyn_del against the per-object shadow property store.
  'delete'(target) {
    const place = ungroup(target)
    // What is no reference is evaluated, and nothing is deleted (ECMA-262 13.5.1.2); NaN, Infinity and undefined
    // are names, of properties the global object keeps (19.1).
    if (Array.isArray(place) && !isMemberRef(place))
      return prep([',', target, [null, place.length > 0 && place[0] !== 'nan' && !(place[0] == null && place[1] === Infinity)]])
    // A name the program binds stays bound, and the answer is no (9.1.1.1.7); strict code has no such delete (early-errors.js).
    if (typeof place === 'string') return prep([null, !(isDeclared(place) || hasFunc(place) || ctx.scope.userGlobals.has(place) || ctx.scope.globals.has(place))])
    if (typeof place[1] === 'string' && (NS_CTORS.has(place[1]) || NS_OBJECTS.has(GLOBALS[place[1]] ?? place[1])) && !shadowsBuiltin(place[1]) && !isDeclared(place[1]))
      err(deletedBuiltin(place[1]))
    if (hasOptionalChain(place)) return prepChain(place, () => prep([null, true]), (rest) => ['delete', rest])
    ctx.types.anyDelete = true
    const key = place[0] === '.' ? ['str', place[2]] : prep(place[2])
    return ['delete', prep(place[1]), Array.isArray(key) && key[0] == null && typeof key[1] === 'string' ? ['str', key[1]] : key]
  },
  'in'(key, obj) {
    const k = prep(key)
    if (Array.isArray(k) && k[0] === 'str') includeForProperty(k[1])   // (a builtin's kind answers for its methods: compile/emit/method-presence.js)
    return ['in', k, prep(obj)]
  },
  // A string literal's text and a jump's label are data, never a name to resolve.
  'str'(...data) { return ['str', ...data] },
  'break'(...label) { return ['break', ...label] },
  'continue'(...label) { return ['continue', ...label] },

  'label'(name, body) {
    const labels = [name]
    while (Array.isArray(body) && body[0] === 'label') { labels.push(body[1]); body = body[2] }
    // Stacked labels name the same statement. One canonical target also
    // gives every labelled continue the loop's single continuation point.
    if (labels.length > 1) body = collapseLabelTargets(body, labels, name)
    const out = Array.isArray(body) && body[0] === 'for'
      ? withLoc(handlers['for'](body[1], body[2], name), body) : prepStatement(body)
    return ['label', name, out]
  },

  // Destructuring assignment: [a, ...b] = expr or {x, y} = expr
  '='(lhs, rhs) {
    // Destructuring assignment: [a, ...r] = expr or ({x: a} = expr)
    // Distinguishing from index assignment: destructuring patterns have exactly one payload node.
    if (isDestructPattern(lhs) && lhs.length === 2) {
      // `({sqrt, abs} = Math)` — see namespaceMemberAssigns. Checked ahead of the
      // generic runtime-destructure path below, which has no way to read a
      // property off a namespace that isn't a real heap object.
      if (lhs[0] === '{}' && namespaceNamed(rhs)) {
        const assigns = namespaceMemberAssigns(lhs, rhs)
        if (assigns) return prep([';', ...assigns])
      }

      const normed = typeof rhs === 'string' ? prep(rhs) : rhs
      const tmp = `${T}d${freshPrepareId()}`
      holds(tmp, normed)
      const decls = [['=', tmp, normed]]
      // Propagate schema to temp so rest destructuring can resolve it
      if (typeof normed === 'string' && ctx.schema.vars.has(normed))
        ctx.schema.vars.set(tmp, ctx.schema.vars.get(normed))
      const stmts = []
      expandDestruct(lhs, tmp, stmts, decls, arrayLiteralItems(rhs)?.length)
      return prep([',', ['let', ...decls], ...stmts, tmp])
    }
    // Function property assignment: fn.prop = arrow → extract as top-level function fn$prop.
    // A property can be reassigned — esbuild/jessie wrapper-composition does
    // `p.s = ...; var old = p.s; p.s = () => old()...`. Each assignment extracts
    // its own top-level function; the property holds whichever was assigned last,
    // and an earlier snapshot keeps pointing at the prior one. Collide → fresh name.
    // The base resolves through the scope chain first so an *imported* function
    // (mangled to `_mod$fn`) is recognised the same as a local one — the
    // subscript parser's plugin model mutates `parse.step` etc. across modules,
    // and a reassignment in module B must mark module A's call sites mutable.
    if (prepState.depth === 0 && Array.isArray(lhs) && lhs[0] === '.' && typeof lhs[1] === 'string'
      && Array.isArray(rhs) && rhs[0] === '=>') {
      const fnBase = ctx.scope.chain[lhs[1]] || lhs[1]
      if (hasFunc(fnBase)) {
        let name = `${fnBase}$${lhs[2]}`
        // Reassignment → the property is mutable; record it so `fn.prop()` calls
        // emit a dynamic property read + indirect call instead of a direct call.
        if (ctx.funcs.names.has(name)) {
          const key = `${fnBase}.${lhs[2]}`
          let lifts = ctx.funcs.multiProp.get(key)
          if (!lifts) ctx.funcs.multiProp.set(key, lifts = new Set([name]))
          do { name = `${fnBase}$${lhs[2]}$${freshPrepareId()}` } while (ctx.funcs.names.has(name))
          lifts.add(name)
        }
        // Build the target `.` node directly from the resolved base — re-`prep`ing
        // the lhs would resolve a multiProp `fn.prop` to an rvalue (closure
        // materialization block), which is not a valid assignment target.
        // Cross-module lift: the lifted func belongs to the BASE function's
        // OWNING module (fnBase's mangled prefix), not the module that textually
        // contains the write. Untagged, the writing module's end-of-prep rename
        // sweep double-prefixes it (`__B$__A$lex$next`) and the owner's call
        // sites never direct-resolve — every read stays on the dyn path forever
        // (the hot tokenizer probes test/closures.js's cross-module pin catches).
        if (defFunc(name, prep(rhs))) {
          const ownerEnd = fnBase.lastIndexOf('$')
          if (ownerEnd > 0) {
            const fn = ctx.funcs.list.find(f => f.name === name)
            // _ownerPrefix exempts the lift from the writing module's NAME
            // mangling only — its BODY is this module's text and must still get
            // this module's reference-renaming walk (unlike _modulePrefix, which
            // marks sub-module funcs already walked with their own rename map).
            if (fn && !fn._ownerPrefix) fn._ownerPrefix = fnBase.slice(0, ownerEnd)
          }
          return ['=', ['.', fnBase, lhs[2]], name]
        }
      }
    }
    const staticStr = staticStringExpr(rhs)
    const staticArr = staticStringArrayValues(rhs)
    const plhs = prep(lhs)
    const prhs = prep(rhs)
    // Element/length writes mutate the array behind a static-array fact.
    if (Array.isArray(plhs) && (plhs[0] === '[]' || (plhs[0] === '.' && plhs[2] === 'length')))
      invalidateMutatedArray(plhs[1])
    if (prepState.depth === 0 && typeof plhs === 'string' && ctx.scope.globals.has(plhs)) {
      // First assignment fixes the global's representation + object schema.
      if (!ctx.scope.globalReps?.has(plhs)) {
        recordGlobalRep(plhs, prhs)
        if (Array.isArray(prhs) && prhs[0] === '{}') {
          const props = staticObjectProps(prhs.slice(1))
          if (props) bindSchema(plhs, ctx.schema.register(props.names, props.brand))
        } else bindSchema(plhs, null)
      } else bindSchema(plhs, objLiteralSid(prhs))
      // Static string/array facts hold only while every assignment is constant.
      // Array facts additionally require the census-clean name (no indexed/
      // method mutation anywhere — see the const-decl gate).
      const arrOk = staticArr && !(typeof lhs === 'string' && mutatedArrayNames.has(lhs)) ? staticArr : null
      if (!assignedStaticGlobals.has(plhs) && (staticStr != null || arrOk)) bindStaticGlobal(plhs, staticStr, arrOk)
      else deleteStaticGlobal(plhs)
      assignedStaticGlobals.add(plhs)
    }
    // Object-literal assignment to a variable — e.g. a `var` that jzify hoisted
    // into `let x; x = {…}`. Recording the schema lets the binding behave like
    // `let x = {…}`: fixed-slot field access and for-in unroll. SOUNDNESS: the
    // shape holds only while EVERY assignment to the name agrees — one literal
    // shape, no other sources. Any disagreeing assignment (non-literal RHS such
    // as a table/Map lookup, or a different-shape literal) unbinds and poisons
    // the name; fixed-slot reads against one literal's layout would misread the
    // other sources' objects (e.g. `.x` returning another shape's slot-0 value).
    // Compile reads the END state, so the conflict check is order-insensitive.
    else if (typeof plhs === 'string') {
      // depth > 0: consensus/poison only — a function local never publishes
      // into the module-global vars map (see bindSchema).
      bindSchema(plhs, objLiteralSid(prhs), false)
    }
    // Match the resolved import identity: prep has already renamed the
    // bundled helper, so comparing against its source spelling misses it.
    // promiseRecvNames/withResolversRecvNames (see their own declaration,
    // near funcValueNames) — the REASSIGNMENT sibling of the decl-time check
    // above (`typeof declName === 'string' && normed[0] === '()' …`): a
    // `var p = new Promise(fn)` is exactly this shape by the time prepare
    // sees it (jzify/hoist-vars.js already split it into a bare `let p` decl
    // elsewhere plus this plain assignment) — the decl-time check alone
    // never fires for it, so `p.then.length` (test262 Promise/prototype/
    // then/S25.4.5.3_A1.1_T2.js) needs this hop too.
    if (typeof plhs === 'string' && Array.isArray(prhs) && prhs[0] === '()') {
      if (prhs[1] === ctx.scope.chain.__p_exec) promiseRecvNames.add(plhs)
      else if (prhs[1] === ctx.scope.chain.__p_withResolvers) withResolversRecvNames.add(plhs)
    }
    return ['=', plhs, prhs]
  },

  // try/catch/throw
  // Parser produces ['try', body, ['catch', param, handler]?, ['finally', cleanup]?]
  'try'(body, ...clauses) {
    const catchClause = clauses.find(c => Array.isArray(c) && c[0] === 'catch')
    const finallyClause = clauses.find(c => Array.isArray(c) && c[0] === 'finally')
    const tryBody = prepBlock(body)
    // Bind observable catch parameters through ordinary declarations so capture,
    // mutation and destructuring share analysis and cell lifetime. An unread
    // binding must not acquire a synthetic read that demands error decoding.
    let cParam = catchClause?.[1], cHandler = catchClause?.[2]
    if (catchClause && (isDestructPattern(cParam) || typeof cParam === 'string' && refsName(cHandler, cParam, REFS_THROUGH_ARROWS))) {
      const tmp = `${T}cp${freshPrepareId()}`
      const declStmt = ['let', ['=', cParam, tmp]]
      cHandler = Array.isArray(cHandler) && cHandler[0] === '{}'
        ? (Array.isArray(cHandler[1]) && cHandler[1][0] === ';'
          ? ['{}', [';', declStmt, ...cHandler[1].slice(1)]]
          : ['{}', [';', declStmt, ...(cHandler[1] == null ? [] : [cHandler[1]])]])
        : ['{}', [';', declStmt, cHandler]]
      cParam = tmp
    }
    // A plain catch param is a binding site of unknown shape (it holds whatever
    // was thrown) that never passes through prepDecl — census it directly, or a
    // same-named literal decl elsewhere would type it through the vars channel
    // (pattern params census via their lowered destructuring decl).
    if (typeof cParam === 'string') censusUnknownInitDecl(cParam)
    // prep(handler) ONCE — it has side effects (uniq++, scope pushes, includes), so
    // the no-finally catch branch must reuse `caught`, not re-prep (FE-3 fix).
    // The catch param is its OWN binding: without a scope frame + shadow rename,
    // handler reads resolve to an outer same-named binding (`{ let e; try {…}
    // catch (e) { e } }` read the outer e, not the caught value — and the
    // catch local aliased the outer binding's WASM slot).
    let caught = tryBody
    if (catchClause) {
      const scope = new Map()
      if (typeof cParam === 'string') {
        const fnNames = funcLocalNames[funcLocalNames.length - 1]
        const own = prepState.depth !== 0 ? mintLocal(cParam) : cParam
        scope.set(cParam, own)
        cParam = own
        fnNames?.add(cParam)
      }
      pushScope(scope)
      prescanBlockDecls(cHandler)
      caught = ['catch', tryBody, cParam, prepStatement(cHandler)]
      popScope()
    }
    return finallyClause ? ['finally', caught, prepBlock(finallyClause[1])] : caught
  },
  'throw'(expr) { return ['throw', prep(expr)] },

  // Template literal: [``, part, ...] → fused single-allocation string concat.
  '`'(...parts) {
    // Fully-static template (`a${123}b`, `hello ${1+2} world`) folds to a single string
    // literal — a static data segment / SSO box, no runtime concat and no heap machinery.
    const folded = staticStringExpr(['`', ...parts])
    if (folded != null) return staticString(folded)
    includeForStringValue()
    const nodes = parts.map(p =>
      Array.isArray(p) && p[0] == null && typeof p[1] === 'string' ? ['str', p[1]] : prep(p))
    return ['strcat', ...nodes]
  },

  // Tagged template: tag`a${x}b` → tag(['a','b'], x)
  '``'(tag, ...parts) {
    // String.raw needs the RAW source slices, but subscript's template node
    // carries only cooked strings (escapes already applied) — raw text is
    // unrecoverable post-parse, and folding cooked-as-raw is silently wrong
    // for any template containing an escape. Reject until the parser keeps
    // raw slices (upstream subscript; same for `.raw` inside custom tags).
    if (Array.isArray(tag) && tag[0] === '.' && tag[1] === 'String' && tag[2] === 'raw')
      err('String.raw not supported: the parser keeps only cooked template strings — write the raw characters out manually (double the backslashes) instead of using String.raw')
    const raw = staticStringExpr(['``', tag, ...parts])
    if (raw != null) return staticString(raw)
    const strs = [], exprs = []
    for (const p of parts) {
      if (Array.isArray(p) && p[0] == null && typeof p[1] === 'string') strs.push(p)
      else exprs.push(p)
    }
    const arr = strs.length === 1 ? ['[]', strs[0]] : ['[]', [',', ...strs]]
    const callArgs = exprs.length === 0 ? arr : [',', arr, ...exprs]
    return prep(['()', tag, callArgs])
  },

  // Import
  // `lazy`: the namespace an `import()` reads (jzify hoistDynamicImports), its
  // module evaluated on that read unless a static import reaches it (module-eval.js).
  'import'(fromNode, lazy) {
    // Bare side-effect: `import './sub.js'` → AST is ['import', [null, 'path']]
    if (Array.isArray(fromNode) && fromNode[0] == null && typeof fromNode[1] === 'string')
      return handlers['from'](null, fromNode)
    if (!Array.isArray(fromNode) || fromNode[0] !== 'from')
      return err('Dynamic import() not supported: jz resolves the module graph at compile time — use a static top-level import statement instead')
    return handlers['from'](fromNode[1], fromNode[2], lazy === 'lazy')
  },

  // Mixed default+named import `import d, { n } from 'm'` — jessie emits it as a
  // statement-level comma `[',', ['import', d], ['from', spec, src]]` (the default
  // fragment lost its source). Reunite: bind the default, then the named specifiers,
  // both against the shared source. (prepareModule caches by specifier, so preparing
  // the source twice is a no-op — same as two separate `import` statements.)
  // Any other comma is a sequence expression: fall through to generic prep.
  ','(...items) {
    if (items.length === 2
      && Array.isArray(items[0]) && items[0][0] === 'import' && typeof items[0][1] === 'string'
      && Array.isArray(items[1]) && items[1][0] === 'from') {
      const source = items[1][2]
      handlers['from'](items[0][1], source)
      handlers['from'](items[1][1], source)
      return null
    }
    return [',', ...items.map(prep)]
  },

  'from'(specifiers, source, lazy = false) {
    // `node:fs` is Node's name for the builtin `fs`, unless the program supplies its own
    const mod = source?.[1] === 'node:fs' && !ctx.module.hostImports?.['node:fs'] && !isBundledModule('node:fs') ? 'fs' : source?.[1]
    if (!mod || typeof mod !== 'string') return err(`Invalid import source ${JSON.stringify(source)} — the module specifier after \`from\` must be a string literal`)
    if (lazy && !isBundledModule(mod)) err(ctx.module.hostImports?.[mod] || hasModule(mod)
      ? `import('${mod}'): only a source module (the \`modules\` option, or a file) can be imported dynamically`
      : `import('${mod}'): unknown module; provide it via { modules: { '${mod}': source } }`)

    // Host imports override source and built-in modules for named imports
    const hostMod = ctx.module.hostImports?.[mod]
    let remaining = specifiers
    if (hostMod && Array.isArray(specifiers) && specifiers[0] === '{}') {
      const inner = specifiers[1]
      if (inner != null) {
        const items = (Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : [inner]).filter(x => x != null)
        const builtinItems = []
        for (const item of items) {
          const name = moduleName(typeof item === 'string' ? item : item[1])
          const alias = typeof item === 'string' ? item : item[2]
          const spec = hostMod[name]
          if (hasHostImport(mod, name)) {
            addHostImport(mod, name, alias, spec)
          } else {
            builtinItems.push(item)
          }
        }
        if (builtinItems.length === 0) return null
        if (!isBundledModule(mod) && !hasModule(mod)) {
          const name = typeof builtinItems[0] === 'string' ? builtinItems[0] : builtinItems[0][1]
          err(`'${name}' not declared in host module '${mod}' — add it to { imports: { '${mod}': {...} } }`)
        }
        remaining = ['{}', builtinItems.length === 1 ? builtinItems[0] : [',', ...builtinItems]]
      } else {
        return null
      }
    }

    // Tier 1: Source module (bundling): a `modules` entry or a file the CLI resolved
    // wins over a built-in of the same name (`string`, `math`, `core` …)
    if (isBundledModule(mod)) {
      const resolved = prepareModule(mod, bundledSource(mod))
      importEdge(mod, lazy)
      // Default import: import name from 'mod' → bind to default export
      if (typeof specifiers === 'string') {
        const mangled = resolved.exports.get('default')
        if (!mangled) err(`'${mod}' has no default export — use a named import instead: import { name } from '${mod}'`)
        ctx.scope.chain[specifiers] = mangled
        return null
      }
      // Namespace import: import * as X from 'mod' → bind X.prop to mangled names
      if (Array.isArray(specifiers) && specifiers[0] === 'as' && specifiers[1] === '*') {
        const alias = specifiers[2]
        // Store namespace mapping so '.' handler can resolve X.prop → mangled name
        if (!ctx.module.namespaces) ctx.module.namespaces = Object.create(null)  // name-keyed: prototype-less (see derive)
        ctx.module.namespaces[alias] = resolved.exports
        return null
      }
      // Named imports: import { a, b } from 'mod', those a host module left
      if (Array.isArray(remaining) && remaining[0] === '{}') {
        const inner = remaining[1]
        if (inner == null) return null
        const items = (Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : [inner]).filter(x => x != null)
        for (const item of items) {
          const name = moduleName(typeof item === 'string' ? item : item[1])
          const alias = typeof item === 'string' ? item : item[2]
          const mangled = resolved.exports.get(name)
          if (!mangled) err(`'${name}' is not exported from '${mod}' — check the module's export list`)
          if (mangled instanceof Map) {
            // A namespace re-export (`export * as name from`): bind as `import * as`.
            if (!ctx.module.namespaces) ctx.module.namespaces = Object.create(null)
            ctx.module.namespaces[alias] = mangled
            continue
          }
          ctx.scope.chain[alias] = mangled
        }
      }
      return null
    }

    // Tier 2: Built-in module, one no source module of the name shadows
    if (hasModule(mod)) {
      includeModule(mod)
      const bind = (name, alias) => {
        const key = mod + '.' + name
        if (!ctx.core.emit[key]) err(`'${name}' is not exported from built-in module '${mod}' — check the spelling, or see the module's documented exports`)
        ctx.scope.chain[alias || name] = key
      }

      if (typeof remaining === 'string') { ctx.scope.chain[remaining] = modKey(mod); return null }
      if (Array.isArray(remaining) && remaining[0] === 'as' && remaining[1] === '*') { ctx.scope.chain[remaining[2]] = modKey(mod); return null }

      if (Array.isArray(remaining) && remaining[0] === '{}') {
        const inner = remaining[1]
        if (inner == null) return null
        const items = (Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : [inner]).filter(x => x != null)
        for (const item of items)
          if (typeof item === 'string') bind(item)
          else if (Array.isArray(item) && item[0] === 'as') bind(moduleName(item[1]), item[2])
          else err(`Invalid import specifier: ${JSON.stringify(item)} — each named import must be a plain identifier or an \`x as y\` rename`)
      }
      return null
    }

    // Tier 3: Host imports (non-built-in modules)
    if (hostMod) {
      if (typeof specifiers === 'string') {
        const spec = hostMod.default
        if (!hasHostImport(mod, 'default')) err(`'default' not declared in host module '${mod}'; add it to { imports: { '${mod}': { default: ... } } }`)
        addHostImport(mod, 'default', specifiers, spec)
        return null
      }
      if (Array.isArray(specifiers) && specifiers[0] === 'as' && specifiers[1] === '*') {
        (ctx.module.namespaces ??= Object.create(null))[specifiers[2]] = hostNamespace(mod)
        return null
      }
      if (Array.isArray(specifiers) && specifiers[0] === '{}') {
        const inner = specifiers[1]
        if (inner == null) return null
        const items = (Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : [inner]).filter(x => x != null)
        for (const item of items) {
          const name = moduleName(typeof item === 'string' ? item : item[1])
          const alias = typeof item === 'string' ? item : item[2]
          const spec = hostMod[name]
          if (!hasHostImport(mod, name)) err(`'${name}' not declared in host module '${mod}' — add it to { imports: { '${mod}': {...} } }`)
          addHostImport(mod, name, alias, spec)
        }
      }
      return null
    }

    err(`Unknown module '${mod}': not a built-in and not registered — provide it via { modules: { '${mod}': source } } or { imports: { '${mod}': {...} } }`)
  },

  // `===`/`!==` keep strict semantics (no coercion); emit folds a statically-known
  // type mismatch to false and otherwise shares the loose `==`/`!=` same-type path.
  // resolveTypeof still collapses `typeof x === 'type'` to a compile-time check.
  // Prep operands directly (not via `prep` on the node) so the strict op survives
  // to emit instead of re-dispatching this handler forever.
  '==='(a, b) { return prepStrictEq('===', a, b) },
  '!=='(a, b) { return prepStrictEq('!==', a, b) },

  // Short-circuit dead-arm elimination, value-exact: `A || B` with A never-falsy
  // IS A — B is unreachable; dual for `&&`. Both operands are prepped first so
  // policy checks still fire (same discipline as emit's literal-LHS fold, which
  // preps-then-skips); only the dead subtree is dropped from the program.
  // The one exception: a top-level function or class value is never falsy,
  // and its fallback is a builtin the program cannot resolve as a value
  // (`globalThis.DOMException || Error` after the std-global rewrite), so the
  // fallback is dropped unprepped.
  '||'(a, b) {
    const pa = prep(a)
    if (typeof pa === 'string' && hasFunc(pa) && !(scopes.length && isDeclared(pa))) return pa
    const pb = prep(b); return alwaysTruthy(pa) ? pa : ['||', pa, pb]
  },
  '&&'(a, b) {
    const pa = prep(tested(a)), pb = prep(b)
    if (alwaysFalsy(pa)) return pa
    // `x && x.slice && x.slice(1)` is `x && (x.slice && x.slice(1))`: a builtin's method stands in the test alone, where its receiver's kind answers for it
    const name = Array.isArray(pa) && pa[0] === '&&' && isMemberRef(pa[2]) ? PLACES.keyOf(pa[2]) : null
    return name !== null && PLACES.builtin(name) ? ['&&', pa[1], ['&&', pa[2], pb]] : ['&&', pa, pb]
  },

  // Statements
  ';': (...stmts) => {
    // Imports bind ahead of the rest of the list, as ES hoists them: a
    // constant aliasing an imported function then pre-binds to the function.
    const isImport = (s) => Array.isArray(s) && (s[0] === 'import' || (s[0] === ',' && Array.isArray(s[1]) && s[1][0] === 'import'))
    const imports = stmts.filter(isImport).map(prepStatement), rest = stmts.filter(s => !isImport(s)).flatMap(splitCommaAlias)
    preRegisterBuiltinAliases(rest)
    return [';', ...truncateUnreachable([...imports, ...rest.map(prepStatement)].filter(x => x != null).map(dropDeadPostfix).map(foldConstIf).filter(x => x != null))]
  },
  'let': (...inits) => prepDecl('let', ...inits),
  'const': (...inits) => prepDecl('const', ...inits),

  // Block-scoped control flow: push scope for bodies so inner let/const shadows
  // correctly. Prescan accompanies EVERY push — a body can arrive as a bare
  // [';' …] list (post-jzify) that never routes through the '{}' handler, and
  // its decls must pre-register before traversal (forward closure refs; see
  // prescanBlockDecls). A '{}' body double-prescans harmlessly (its own frame
  // re-registers on top).
  'if': (cond, then, els) => {
    const c = prep(tested(stripBoolNot(cond)))
    pushScope(); prescanBlockDecls(then); const t = dropDeadPostfix(prepStatement(then)); popScope()
    if (els != null) { pushScope(); prescanBlockDecls(els); const e = dropDeadPostfix(prepStatement(els)); popScope(); return ['if', c, t, e] }
    return ['if', c, t]
  },
  'while': (cond, body) => { const c = prep(stripBoolNot(cond)); return ['while', c, loopBody(body)] },
  // do { body } while (cond): a loop of its own until src/normalize.js lowers it, the one place.
  'do': (body, cond) => { const b = loopBody(body); return ['do', b, prep(stripBoolNot(cond))] },

  'export': decl => {
    if (Array.isArray(decl) && (decl[0] === 'let' || decl[0] === 'const'))
      for (const i of decl.slice(1))
        // `export let idx, cur, parse = …`: a declarator with no value is exported all the same
        if (typeof i === 'string') ctx.funcs.exports[exportName(i)] = true
        else if (Array.isArray(i) && i[0] === '=') {
          if (typeof i[1] === 'string') ctx.funcs.exports[exportName(i[1])] = true
          // `export let { a, b: c } = …` / `export let [x, y] = …` — every
          // BoundName of the declaration is an export (ES §16.2.3.2). Surfaced
          // by window-function's `export let { cos, sin, abs } = Math`.
          else if (isDestructPattern(i[1])) for (const n of bindingNames(i[1])) ctx.funcs.exports[exportName(n)] = true
        }
    // export name → bare-identifier re-export (shorthand for `export { name }`).
    // Register the binding and emit nothing; without this the name falls through
    // to `prep(decl)` below and compiles as a dead `global.get; drop` statement
    // while the export itself is silently lost.
    if (typeof decl === 'string') return exportBinding(decl, decl)
    // export { name, name as alias } from './mod' or export * from './mod'
    if (Array.isArray(decl) && decl[0] === 'from') {
      const mod = decl[2]?.[1]
      if (!mod || typeof mod !== 'string') return null
      // Source module re-export
      if (isBundledModule(mod)) {
        const resolved = prepareModule(mod, bundledSource(mod))
        importEdge(mod)
        if (decl[1] === '*') {
          // export * from './mod' → register all exports. A local export of the
          // same name shadows the star's (ES: star exports never override local
          // ones), whichever is declared first.
          for (const [name, mangled] of resolved.exports) {
            if (name !== 'default' && !(name in ctx.funcs.exports)) ctx.funcs.exports[exportName(name)] = mangled
          }
        } else if (Array.isArray(decl[1]) && decl[1][0] === 'as' && decl[1][1] === '*') {
          // export * as ns from './mod' → the name is a namespace: an importer
          // binds it like `import * as ns` and resolves `ns.member` statically.
          return exportNamespace(moduleName(decl[1][2]), resolved.exports)
        } else if (Array.isArray(decl[1]) && decl[1][0] === '{}') {
          // export { a, b as c } from './mod'
          const inner = decl[1][1]
          if (inner == null) return null
          const items = (Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : [inner]).filter(x => x != null)
          for (const item of items) {
            const name = moduleName(typeof item === 'string' ? item : item[1])
            const alias = moduleName(typeof item === 'string' ? item : item[2])
            const mangled = resolved.exports.get(name)
            if (!mangled) err(`'${name}' is not exported from '${mod}' — check the module's export list`)
            ctx.funcs.exports[exportName(alias)] = mangled
          }
        }
        return null
      }
      // A module of the host's, or a builtin's: its names, imported and exported.
      const host = !hasModule(mod) && ctx.module.hostImports?.[mod], ns = Array.isArray(decl[1]) && decl[1][0] === 'as' && decl[1][1] === '*'
      if (!host && (ns || decl[1] === '*')) err(`\`export * from '${mod}'\`: ${hasModule(mod) ? 'name the exports taken of a built-in module (`export { a, b } from …`)' : `unknown module; provide it via { modules: { '${mod}': source } } or { imports: { '${mod}': {...} } }`}`)
      if (ns) return exportNamespace(moduleName(decl[1][2]), hostNamespace(mod))
      const inner = decl[1] === '*' ? null : decl[1]?.[1]
      const items = decl[1] === '*' ? hostNames(mod).filter(name => name !== 'default' && !(name in ctx.funcs.exports)).map(name => [name, name])
        : (Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : [inner]).filter(x => x != null)
          .map(item => typeof item === 'string' || item[0] !== 'as' ? [item, moduleName(item)] : [item[1], moduleName(item[2])])
      const out = [';']
      for (const [name, alias] of items) {
        const local = `${T}re${freshPrepareId()}`
        handlers['from'](['{}', ['as', name, local]], decl[2])
        const own = exportBinding(alias, local)
        if (own != null) out.push(own)
      }
      return out.length > 1 ? out : null
    }
    // export { name1, name2 as alias } → register named exports
    if (Array.isArray(decl) && decl[0] === '{}') {
      const inner = decl[1]
      if (inner == null) return null
      const items = Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : [inner], out = [';']
      for (const item of items) {
        const own = typeof item === 'string' ? exportBinding(item, item)
          : Array.isArray(item) && item[0] === 'as' ? exportBinding(moduleName(item[2]), item[1]) : null
        if (own != null) out.push(own)
      }
      return out.length > 1 ? out : null
    }
    // export default expr → declare its captured value
    if (Array.isArray(decl) && decl[0] === 'default') {
      const val = decl[1]
      // export default name → export existing name as 'default'. An imported
      // binding names what it was imported as (`import main from './main.js';
      // export default main`, the index.js of a CommonJS package): the export
      // is that function or global itself, not a global holding its value.
      const bound = typeof val === 'string' ? ctx.scope.chain[val] : null
      const target = typeof bound === 'string' && bound !== val ? bound : val
      if (typeof target === 'string' && (hasFunc(target) || ctx.scope.globals.has(target))) {
        ctx.funcs.exports['default'] = target  // alias
        return null
      }
      // export default arrow → create function named 'default'
      ctx.funcs.exports['default'] = true
      if (Array.isArray(val) && val[0] === '=>') {
        if (defFunc('default', prep(val))) return null
      }
      // export default expr → create global 'default'
      declGlobal('default', 'f64')
      ctx.scope.userGlobals.add('default')
      return ['const', ['=', 'default', prep(val)]]
    }
    return prep(decl)
  },

  // Arrow: don't prep params. Track depth for nested function detection.
  '=>': (params, body) => {
    if (prepState.depth > 0) { includeForCallableValue() }
    const raw = extractParams(params)
    // Owner id + serial counter FIRST: param mints (totality) belong to THIS
    // arrow's BindingId space, and the fnScope mapping must exist before any
    // default-value prep (a default may reference an earlier param).
    ownerStack.push(++prepState.ownerUniq)   // binding-owner id for this arrow (census scoping)
    renameSerial.push(0)
    const fnScope = new Map()
    for (const n of collectParamNames(raw)) fnScope.set(n, mintLocal(n))
    const pName = (n) => fnScope.get(n) ?? n

    prepState.depth++
    pushScope(fnScope)
    funcLocalNames.push(new Set(fnScope.values()))
    funcValueNames.push(new Set())
    arrowWrites.push({ params, body, names: null })

    const nextParams = []
    const bodyPrefix = []
    for (const r of raw) {
      const c = classifyParam(r)
      if (c[PARAM_KIND] === 'rest') {
        // A rest param is an array: the binding holds one, and every call site
        // builds the rest array via `['[', …]`. Pull in the array emitter even
        // when the body never names an array literal (e.g. `(...xs) => 0`),
        // otherwise the call-site rest construction hits "Unknown op: [".
        includeForArrayLiteral()
        if (typeof c[PARAM_NAME] === 'string' && !fnScope.has(c[PARAM_NAME])) fnScope.set(c[PARAM_NAME], mintLocal(c[PARAM_NAME]))
        censusUnknownInitDecl(pName(c[PARAM_NAME]))   // closure params: unknown-shape binding sites (see censusUnknownInitDecl)
        nextParams.push(typeof c[PARAM_NAME] === 'string' ? ['...', pName(c[PARAM_NAME])] : r)
      } else if (c[PARAM_KIND] === 'plain') {
        censusUnknownInitDecl(pName(c[PARAM_NAME]))
        nextParams.push(pName(c[PARAM_NAME]))
      } else if (c[PARAM_KIND] === 'default') {
        censusUnknownInitDecl(pName(c[PARAM_NAME]))
        nextParams.push(['=', pName(c[PARAM_NAME]), prep(c[PARAM_DEFAULT])])
      } else {
        const tmp = `${T}p${freshPrepareId()}`
        fnScope.set(tmp, tmp)
        nextParams.push(c[PARAM_KIND] === 'destruct-default' ? ['=', tmp, prep(c[PARAM_DEFAULT])] : tmp)
        bodyPrefix.push(prep(['let', ['=', c[PARAM_PATTERN], tmp]]))
      }
    }
    // `=> {` opens a body: an object the arrow returns comes parenthesized.
    const block = Array.isArray(body) && body[0] === '{}'
    // A function body always has a position, its own or else the nearest
    // written one around the arrow: a fault anywhere in the function falls back to it (ctx.js here).
    const at = { loc: Array.isArray(body) && body.loc != null ? body.loc : ctx.error.loc }
    const returned = (value) => withLoc(['return', value], at)
    let preparedBody = block ? prepBraces(body) : prep(body)
    // `() => ({})` preps to a bare `['{}']`, which is an empty block's form: the
    // grouping that made it an expression is gone, so it is a return of it.
    if (!block && Array.isArray(preparedBody) && preparedBody[0] === '{}' && preparedBody.length === 1)
      preparedBody = ['{}', [';', returned(['{}'])]]
    // An expression body that declares (a destructuring assignment's temporary, in
    // `(x) => ([a, b] = r).length`) is a block that returns it: a declaration stands
    // among a body's locals, and an expression body has none of its own. So is a bare
    // name (`x => x`): a body is a node, by which the summary knows the closure and
    // which holds its position and its having no `prototype`.
    if (!block && !isBlockBody(preparedBody) && (!Array.isArray(preparedBody) || declares(preparedBody))) preparedBody = ['{}', [';', returned(preparedBody)]]
    if (bodyPrefix.length) {
      const prefix = bodyPrefix.filter(x => x != null)
      preparedBody = isBlockBody(preparedBody) ? ['{}', [';', ...prefix, ...(preparedBody[1]?.slice(1) ?? [])]]
        : ['{}', [';', ...prefix, returned(preparedBody)]]
    }
    preparedBody = withLoc(localizeDeadParams(nextParams, preparedBody, fnScope), at)
    const inner = nextParams.length === 0 ? null : nextParams.length === 1 ? nextParams[0] : [',', ...nextParams]
    const result = ['=>', Array.isArray(params) && params[0] === '()' ? ['()', inner] : inner, preparedBody]
    // a function with no `prototype` (jzify transform.js prototypeless) stays one
    if (params?.noProto || body?.noProto) (Array.isArray(result[1]) ? result[1] : preparedBody).noProto = true
    popScope()
    ownerStack.pop()
    renameSerial.pop()
    funcLocalNames.pop()
    funcValueNames.pop()
    arrowWrites.pop()
    prepState.depth--
    return result
  },

  // Switch reaches prepare only when jzify was skipped (strict / .jz): default
  // mode lowers every switch to the entry-index if-chain (jzify/switch.js). The
  // language table keeps `switch` in the jzify ring, not the strict canonical
  // subset — and the old native twin here mis-compiled `break` (no loop frame).
  'switch'() {
    return err('strict mode: `switch` is not in the canonical subset — use if/else chains (default mode lowers switch)')
  },

  '?.'(obj, prop) { return prepChain(['?.', obj, prop]) },
  '?.[]'(obj, idx) { return prepChain(['?.[]', obj, idx]) },
  '?.()'(callee, args) { return prepChain(['?.()', callee, args]) },
  // Boolean literals NaN-box as f64 — typeof at runtime returns 'number'. Fold here so the JS-spec value survives.
  // Unresolvable bare refs fold to 'undefined' via staticTypeofString (spec §13.5.3) —
  // the only place a stray identifier doesn't ReferenceError.
  'typeof'(a) {
    a = ungroup(a)
    if (Array.isArray(a) && a[0] == null && typeof a[1] === 'boolean') { includeForStringOnly(); return ['str', 'boolean'] }
    // the host's global, or 'undefined' where it has none: no ReferenceError
    if (hostFree(a)) { includeForStringOnly(); return ['()', '__host_typeof', hostGlobalNode(a)[2]] }
    if (hostNamed(a)) { includeModule('web'); includeForStringOnly(); return ['()', '__host_typeof', ['str', a]] }
    // (the operand prepared once: its own typeof prepared it again, a level of
    // `typeof typeof … x` twice the time of the one inside it)
    const known = staticTypeofNamed(a)
    if (known != null) { includeForStringOnly(); return ['str', known] }
    const pa = prep(a), fn = preparedTypeof(a, pa)
    if (fn != null) { includeForStringOnly(); return ['str', fn] }
    return ['typeof', pa]
  },

  // Unary +/- disambiguation
  '+'(a, b) {
    if (b === undefined) {
      const na = prep(a)
      // `isLit` (op===null) already excludes a bigint literal — it's the
      // distinct `['bigint', decimalStr]` node (parse.js), never
      // this shape — so no subnormal-magnitude guard is needed here anymore:
      // a literal reaching this branch is unambiguously a genuine NUMBER.
      // The surviving `u+` (bigint operand) lets emit raise the BigInt
      // TypeError (native) or coerce at runtime (kernel).
      if (isLit(na) && typeof na[1] === 'number') return na
      includeForNumericCoercion()
      return ['u+', na]
    }
    const pa = prep(a), pb = prep(b)
    // Compile-time fold of literal string concat. The combined bytes flow
    // through the `str` emitter as a single literal — SSO if ≤4 ASCII (zero
    // heap), otherwise one dataDedup entry (still cheaper than runtime
    // __str_concat_raw + heap alloc). Bottom-up, so `'a' + 'b' + 'c'` folds
    // left-associatively into one literal.
    if (Array.isArray(pa) && pa[0] === 'str' && typeof pa[1] === 'string' &&
        Array.isArray(pb) && pb[0] === 'str' && typeof pb[1] === 'string') {
      return ['str', pa[1] + pb[1]]
    }
    return ['+', pa, pb]
  },
  '-'(a, b) {
    // Fold `-<numeric literal>` to a literal. A bigint literal is a distinct
    // `['bigint', decimalStr]` node (parse.js) — `isLit` (op===null)
    // already excludes it structurally, so no bigint-vs-number ambiguity
    // reaches here at all (native or self-compiled alike); bigint negation flows
    // through the `u-` runtime path below to emit's i64.sub(0,·).
    // `-0` is NOT folded: the self-compile kernel evaluates the constant `-na[1]` with
    // i32 negation (i32 has no signed zero), collapsing -0→+0 — observable via sort's
    // -0<+0 tiebreak, Object.is, and 1/x. Leaving it as a runtime `u-` emits f64.neg,
    // which preserves the sign in both engines; V8 re-folds it, so no native cost.
    if (b === undefined) {
      const na = prep(a)
      return isLit(na) && typeof na[1] === 'number' && na[1] !== 0 ? [, -na[1]] : ['u-', na]
    }
    return ['-', prep(a), prep(b)]
  },

  // Ternary: parser emits '?' not '?:'
  '?'(cond, then, els) { return ['?:', prep(stripBoolNot(cond)), prep(then), prep(els)] },

  '++': (a, post) => step('++', '+1', a, post),
  '--': (a, post) => step('--', '-1', a, post),

  // Regex literal: ['//','pattern','flags?'] → include regex module, pass through
  '//'(pattern, flags) {
    // (the object of named groups counts as one more: a `replace` hands it to its function)
    const groups = regexGroups(pattern) + (/\(\?<[^=!]/.test(pattern) ? 1 : 0)
    if (groups > ctx.features.regexGroups) setFeature('regexGroups', groups)
    return ['//', pattern, flags]
  },

  '**'(a, b) {
    // ES2016 §13.6: an unparenthesized unary expression cannot be the base of `**`
    // — `-x**2`, `~x**2`, `!x**2`, `+x**2`, `typeof x**2`, `void x**2`, `delete o[k]**2`
    // are all SyntaxErrors (the precedence is ambiguous). The parser leaves a grouping
    // as `['()', …]`, so a parenthesized base `(-x)**2` (and `-(x**2)`, where the unary
    // sits outside the `**`) arrives with a non-unary root op and is allowed.
    if (Array.isArray(a) && a.length === 2 && (a[0] === '-' || a[0] === '+' || a[0] === '!' || a[0] === '~' || a[0] === 'typeof' || a[0] === 'void' || a[0] === 'delete'))
      err(`Unary '${a[0]}' before '**' is a SyntaxError (ES2016 §13.6) — parenthesize: (${a[0]} x) ** 2 or ${a[0]} (x ** 2)`)
    return ['**', prep(a), prep(b)]
  },

  // Function call or grouping parens
'()'(callee, ...args) {
    // Grouping: (expr) → ['()', expr] with no args. Call: f() → ['()', 'f', null] with null arg.
    if (args.length === 0) return prep(callee)
    if (hasOptionalChain(callee)) return prepChain(['()', callee, ...args])
    // `(o?.m)(x)` calls `m` on `o`, and where the chain is cut calls undefined: the arguments run, then the call throws.
    // (what a grouped call answers, `(o?.m())(x)`, is a value of no receiver)
    const grouped = ungroup(callee)
    if (grouped !== callee && isMemberRef(grouped) && hasOptionalChain(grouped))
      return prepChain(grouped, () => prep(['()', [null, undefined], ...args.map(cloneNode)]), (member) => ['()', ['()', member], ...args])
    // A call through a choice of names is a choice of calls: `(c ? f : g)(x)` evaluates
    // c, the name, then x, as `c ? f(x) : g(x)` does, and a name's call has no receiver
    // either way. Each name is then called directly, never held as a value.
    const chosen = choiceOfCalls(callee, args)
    if (chosen) return prep(chosen)
    if (typeof callee === 'string' && REJECT_IDENTS[callee]) err(REJECT_IDENTS[callee])
    // Compile-time folds: the callee names something resolvable now. Each fold
    // is gated by callee shape, so at most one of the three fires.
    const folded = foldImportMetaResolve(callee, args)
      ?? dispatchConstructorCall(callee, args)
      ?? foldNamespaceIntrospection(callee, args)
      ?? foldFnCallApply(callee, args)
      ?? foldPrototypeBorrow(callee, args)
      ?? foldOwnBorrow(callee, args)
      ?? foldJsonReviver(callee, args)
    if (folded !== undefined) return folded

    callee = resolveCallee(callee, args)
    callee = definer(callee, handlerArgs(args)) ?? callee
    // (a builtin called by name reads its spreads where they stand)
    const list = handlerArgs(args), placed = typeof callee === 'string' && ctx.core.emit[callee] && !hasFunc(callee) ? list : placedArgs(list)
    if (placed !== list) args = [argList(placed)]
    // `Object.assign` of literals onto a literal written at the call makes one object: that literal.
    const assigned = callee === 'Object.assign' ? assignedLiteral(handlerArgs(args)) : null
    if (assigned) return prep(assigned)

    // the host's function called with its arguments written out: its import of that many
    if (ctx.module.hostFns.has(callee)) callee = hostCallee(callee, handlerArgs(args))

    const preppedArgs = args.filter(a => a != null).map(args.length === 1 ? prepSole : prep)
    for (const a of preppedArgs) {
      if (typeof a === 'string' && hasFunc(a)) {
        includeForCallableValue(); break
      }
    }
    // A zero-arg call keeps its explicit `null` args slot: `['()', callee, null]`,
    // not the slot-less `['()', callee]`. The latter is indistinguishable from a
    // grouping `(expr)`, so a second `prep` pass (the destructuring-assignment
    // lowering re-`prep`s its result) would re-read `x.pop()` as the grouping
    // `(x.pop)` and drop the call. Keeping the slot makes `prep` idempotent for
    // calls and matches `setCallArgs`'s canonical shape; `commaList(node[2])`
    // reads it back as zero args everywhere downstream.
    // Object.freeze is identity in jz (frozenness is not modeled — the emitter
    // returns its operand unchanged, module/object.js). Fold the CALL away so
    // the operand's static knowledge survives the wrapper: a frozen literal
    // binding keeps its schema (slot dispatch), and `TABLE[2]` on a frozen
    // preset table resolves statically instead of falling to the untyped
    // element dispatch. `Object.freeze` as a value (`arr.map(Object.freeze)`)
    // is not a call form and keeps the runtime emitter.
    if (callee === 'Object.freeze' && preppedArgs.length === 1 && preppedArgs[0] != null) {
      // Record the (prepared, post-rename) binding so Object.isFrozen answers
      // true for it — consistency, not enforcement (writes are not trapped).
      if (typeof preppedArgs[0] === 'string') (ctx.runtime.frozenVars ??= new Set()).add(preppedArgs[0])
      return preppedArgs[0]
    }
    // `Object.create(null)` is an empty object with no prototype: the empty
    // literal, which the runtime allocates the same way (module/object.js).
    // As a literal it is what the analyses read a dictionary from (`NCLS[k] = …`
    // on it is a keyed store, not a call result they cannot see through).
    if (callee === 'Object.create' && preppedArgs.length === 1 && Array.isArray(preppedArgs[0]) && preppedArgs[0][0] == null && preppedArgs[0][1] == null)
      return withLoc(['{}'], preppedArgs[0])

    const result = preppedArgs.length ? ['()', callee, ...preppedArgs] : ['()', callee, null]

    // `S.push(…)` / `S.sort()` / … mutate the receiver — end its static-array
    // fact before any later fold consumes the pre-mutation values.
    if (Array.isArray(callee) && callee[0] === '.' && MUTATING_ARRAY_METHODS.has(callee[2]))
      invalidateMutatedArray(callee[1])

    return result
  },

  // Array literal/indexing — auto-include ptr + array modules
  '[]'(...args) {
    if (args.length === 1) {
      const inner = args[0]
      includeForArrayLiteral()
      if (inner == null) return ['[']
      // jessie consumes the trailing comma itself; every remaining `null` in the
      // element list is a genuine elision (`[,]` → length 1, `[1,,]` → length 2).
      if (Array.isArray(inner) && inner[0] === ',') { const items = inner.slice(1); return ['[', ...items.map(item => item == null ? null : prep(item))] }
      return ['[', prep(inner)]
    }
    if (hasOptionalChain(args[0])) return prepChain(['[]', ...args])
    if (typeof args[0] === 'string' && !shadowsBuiltin(args[0]) && ctx.module.namespaces?.[args[0]]) {
      const members = ctx.module.namespaces[args[0]]
      const literal = Array.isArray(args[1]) && (args[1][0] == null || args[1][0] === 'bool')
        ? staticPropertyKey(args[1]) : null
      if (literal != null) return members.get(literal) ?? [, undefined]
      includeForStringOnly()
      // Evaluate and coerce the key once, even for an empty namespace. Read
      // live export bindings only after the key's effects have completed.
      const key = `${T}nk${freshPrepareId()}`
      const exports = [...members.entries()]
      let fallback = [, undefined]
      for (let i = exports.length - 1; i >= 0; i--) {
        const [name, resolved] = exports[i]
        fallback = ['?:', ['===', key, [null, name]], resolved, fallback]
      }
      return prep(['()', ['=>', key, fallback], ['()', T + 'key', args[1]]])
    }
    if (typeof args[0] === 'string' && !shadowsBuiltin(args[0]) && namespaceModOf(args[0])) {
      const member = staticStringExpr(args[1])
      if (member != null) return handlers['.'](args[0], member)
    }
    includeForArrayAccess()
    // A key that is a static string (`o[KEY]` after `const KEY = 'k'`) is the
    // literal key: the read or store is the slot access `o.k` compiles to.
    const key = typeof args[1] === 'string' ? staticStringExpr(args[1]) : null
    return ['[]', prep(args[0]), key != null ? staticString(key) : prep(args[1])]
  },

  // Object literal - flatten comma, expand shorthand. Braces reach here only from an
  // expression's position: a statement's or a body's go to prepBraces.
  '{}'(...args) {
    const inner = args[0]
    includeForObjectLiteral()
    if (args.length === 0 || inner == null) {
      ctx.schema.register([])
      return ['{}']
    }
    // The parser emits one comma-grouped child `['{}', [',', p1, p2]]`, but prep's
    // own output is spread `['{}', p1, p2]` (see `result` below). Accept both so
    // prep stays idempotent: the destructuring-assignment lowering ('=' handler)
    // re-preps a wrapper that already holds a normalized literal, and reading only
    // the first child here would drop every property but the first — mis-sizing the
    // schema to cap-1 and losing the rest.
    const items = args.length === 1
      ? (Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : [inner])
      : args

    // Duplicate data keys must still evaluate EVERY overwritten initializer in
    // source order. Collapsing directly to the last value loses effects; folding
    // old values into the winning property's expression reorders them across
    // intervening properties. Lower the simple data-property case to an arrow
    // whose ONE object argument stages all values left-to-right, then build the
    // final first-position/last-value object from unique temporary fields. One
    // aggregate argument avoids tying legal object size to MAX_CLOSURE_ARITY.
    // Spreads/computed keys need ordered property-definition IR and follow below.
    const rawKey = p => typeof p === 'string' ? p
      : Array.isArray(p) && p[0] === ':'
        ? (typeof p[1] === 'string' ? p[1] : staticPropertyKey(p[1]))
        : null
    const keyCounts = new Map()
    for (const p of items) {
      const key = rawKey(p)
      if (key != null) keyCounts.set(key, (keyCounts.get(key) || 0) + 1)
    }
    if ([...keyCounts.values()].some(n => n > 1)) {
      if (items.some(p => rawKey(p) == null))
        err('duplicate object keys mixed with spread/computed properties are unsupported — jz can\'t reorder the duplicate\'s side effects around a spread/computed key; keep one static occurrence per key, or move the repeated writes to explicit assignments after the literal')
      const staged = `${T}od${freshPrepareId()}`
      const last = new Map(), order = []
      for (let i = 0; i < items.length; i++) {
        const key = rawKey(items[i])
        if (!last.has(key)) order.push(key)
        last.set(key, i)
      }
      const valueNames = items.map((_, i) => `${T}odv${i}`)
      const props = order.map(key => [':', key, ['.', staged, valueNames[last.get(key)]]])
      const values = items.map((p, i) => [':', valueNames[i], typeof p === 'string' ? p : p[2]])
      const valuesNode = ['{}', [',', ...values]]
      return prep(['()', ['=>', ['()', staged], ['()', ['{}', [',', ...props]]]], valuesNode])
    }

    // Computed keys: fixed schemas cannot name them, so build one empty object
    // and perform EVERY property definition in original source order. The old
    // lowering constructed all static properties first and appended computed
    // assignments afterwards, reordering both effects and key insertion:
    // `{[key()]: value(), a: later()}` ran later() before key()/value().
    // Spread positions use Object.assign on that same accumulator, preserving
    // CopyDataProperties' ordering relative to adjacent computed/static writes.
    const isComputed = p => Array.isArray(p) && p[0] === ':'
      && typeof p[1] !== 'string' && staticPropertyKey(p[1]) == null
    if (items.some(isComputed)) {
      if (ctx.transform.literalAccessorNames?.size && items.some(p => Array.isArray(p) && p[0] === ':' && accessorOf(rawKey(p), ctx.transform.literalAccessorNames)))
        err('object literal accessors require statically known property names')
      const tmp = `${T}o${freshPrepareId()}`
      // These expressions re-enter prep: keys use parser literals, not lowered strings.
      const assigns = items.map(p => {
        if (Array.isArray(p) && p[0] === '...')
          return ['()', ['.', 'Object', 'assign'], [',', tmp, p[1]]]
        if (typeof p === 'string') return ['=', ['[]', tmp, [, p]], p]
        if (Array.isArray(p) && p[0] === ':') {
          const staticKey = typeof p[1] === 'string' ? p[1] : staticPropertyKey(p[1])
          if (staticKey != null) return ['=', ['[]', tmp, [, staticKey]], p[2]]
          // a literal's key is a property key before its value is evaluated
          // (ToPropertyKey, a toString it calls included); an assignment's is at the store
          const keyExpr = Array.isArray(p[1]) && p[1][0] === '[]' ? p[1][1] : p[1]
          return ['=', ['[]', tmp, ['()', T + 'key', keyExpr]], p[2]]
        }
        if (Array.isArray(p) && (p[0] === 'get' || p[0] === 'set'))
          err('object getter/setter not supported — jz objects have no accessors; use a method or a plain property + function')
        err(`unsupported property in computed-key object literal: ${JSON.stringify(p)} — use a \`key: value\` pair, a spread, or a getter/setter only`)
      })
      return prep(['()', ['=>', ['()', tmp], [',', ...assigns, tmp]], ['{}']])
    }

    // Process properties: shorthand 'x' → [':', 'x', 'x'], or [':', key, val] → prep val only
    const prop = p => {
      if (typeof p === 'string') return [':', p, prep(p)]
      if (Array.isArray(p) && p[0] === ':') {
        const key = typeof p[1] === 'string' ? p[1] : staticPropertyKey(p[1])
        if (key == null) err('computed property name not supported for fixed-shape object: use a compile-time string/number key')
        return [':', key, prep(p[2])]
      }
      // Accessors (`{ get x() {…} }` / `{ set x(v) {…} }`) parse to ['get'|'set', …].
      // jz objects are fixed-shape slot records with no accessor protocol, so they'd
      // otherwise fall through and compile to dead code (0 schema slots → `o.x` reads
      // undefined). Reject loudly — silent miscompile breaks "valid jz = valid JS".
      if (Array.isArray(p) && (p[0] === 'get' || p[0] === 'set'))
        err('object getter/setter not supported — jz objects have no accessors; use a method or a plain property + function')
      if (p == null || Array.isArray(p) && p[0] === '...') return prep(p)
      // a block taken for an object would lose its statements here
      return err(`internal: \`${Array.isArray(p) ? p[0] : p}\` is no property of an object literal`)
    }
    let prepped = items.map(prop)
    const result = ['{}', ...prepped]
    objLiteralSid(result)
    return result
  },

  // A captured for-head has three environments: the initial declaration,
  // then fresh cells for the first test/body, then fresh cells before each
  // update/test/body. A body continue joins the copy-out after its finalizers.
  'for'(head, body, label = null) {
    // The parser hands a braced body as its bare list, and the frame pushed below is the
    // head's and the body's at once. A body that declares a name its head names has a
    // binding of its own: it keeps its block. (`for (let i = 0; i < k; i++) { let i = 5 }`
    // stepped the body's `i` and never ended; `for (x of a) { let x = 1 }` left `x` unset.)
    if (namesAny(head, blockDeclNames(body))) body = withLoc(['{}', body], body)
    if (Array.isArray(head) && head[0] === ';' && Array.isArray(head[1]) && head[1][0] === 'let') {
      const captured = []
      for (let i = 1; i < head[1].length; i++) {
        const d = head[1][i]
        const nm = typeof d === 'string' ? d : (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[1] : null)
        if (nm && (bodyCapturesName(body, nm) || bodyCapturesName(head, nm))) captured.push(nm)
      }
      if (captured.length) {
        const carrier = new Map(captured.map(n => [n, `${n}${T}pi${freshPrepareId()}`]))
        const first = `${T}first${freshPrepareId()}`, done = `${T}next${freshPrepareId()}`
        const decl = ['let', ...captured.map(n => ['=', carrier.get(n), n]), ['=', first, [null, true]]]
        const copyIn = ['let', ...captured.map(n => ['=', n, carrier.get(n)])]
        const copyOut = captured.map(n => ['=', carrier.get(n), n])
        const next = ['if', first, ['=', first, [null, false]], head[3]]
        const test = head[2] == null ? null : ['if', ['!', head[2]], ['break']]
        // The parser may represent the original body as a bare statement
        // list. Preserve its lexical block below the synthetic continue
        // label so declarations are prescanned before recursive closures.
        const run = ['label', done, withLoc(['{}', [';', capturedLoopContinues(body, done, label)]], body)]
        const newBody = ['{}', [';', copyIn, next, test, run, ...copyOut]]
        return prepStatement(['{}', [';', head[1], decl, ['for', [';', null, null, null], newBody]]])
      }
    }
    pushScope()
    // NOTE: no prescan here for for-of/for-in heads — they LOWER and re-enter
    // this handler as a classic for, whose branch below prescans the lowered
    // inner list in ITS frame (prescanning the raw body here would mint into
    // this frame while the decls re-mint in the re-entered one — dangling refs).
    // A comma/sequence Expression in a for-IN head RHS — `for (x in a, b)` — is valid (the RHS is
    // an Expression): evaluate left-to-right for side effects, value as the last element. (for-OF's
    // RHS is an AssignmentExpression — no comma — so it is left alone.) subscript ≥10.5.1 parses
    // the head re-associated, landing a bare `,` node in the source slot. Don't wrap it in `()`:
    // Object.keys((a, obj))
    // hides `obj` behind the sequence and loses its static schema (a non-escaping literal
    // scalarizes → 0 keys). Instead take the LAST element as the (direct) iteration source and run
    // the earlier elements once first.
    let forInSeqPre = null
    if (Array.isArray(head) && head[0] === 'in' && Array.isArray(head[2]) && head[2][0] === ',') {
      const parts = head[2].slice(1)
      head = [head[0], head[1], parts[parts.length - 1]]
      // (a statement now: grouped, as an expression statement opening with `{` is written)
      if (parts.length > 2) forInSeqPre = [',', ...parts.slice(0, -1)]
      else if (parts.length === 2) forInSeqPre = ['()', parts[0]]
    }
    let r
    if (Array.isArray(head) && head[0] === ';') {
      prescanBlockDecls(body)
      // (a length in the test is read there each round, as JavaScript reads it: a body may grow or shrink the array through
      // a name this frame does not see, and an object's own `length` may be any Number, a clip's length in seconds)
      let [, init, cond, step] = head
      cond = stripBoolNot(cond)
      r = ['for', init ? prep(init) : null, cond ? prep(cond) : null, step ? dropDeadPostfix(prepStatement(step)) : null, dropDeadPostfix(prepStatement(body))]
    } else if (Array.isArray(head) && head[0] === 'of') {
      // Capture the iterable once, then read its current length each step.
      // Array iterators observe appended entries and stop after a shrink.
      const [, decl, src] = head
      const isDeclHead = Array.isArray(decl) && (decl[0] === 'let' || decl[0] === 'const')
      // `for ((x) of …)` — unwrap a cover-parenthesized target (mirrors for-in).
      let ofLhs = decl; while (Array.isArray(ofLhs) && ofLhs[0] === '()' && ofLhs.length === 2) ofLhs = ofLhs[1]
      const varName = isDeclHead ? decl[1] : ofLhs
      const idx = `${T}i${freshPrepareId()}`
      const arrVar = `${T}arr${freshPrepareId()}`
      // Normalize the source to an index-iterable once: a Set→keys / Map→[k,v]
      // array, while an Array/String/TypedArray passes through untouched (no
      // copy). Without this, `coll[i]` on a Set/Map reads raw open-addressing
      // slot words instead of live entries.
      // (what __iter_arr answers is a sequence, its length a word, whatever the source's kind)
      const lenE = ['|', ['.', arrVar, 'length'], [, 0]]
      const decls = ['let', ['=', arrVar, ['()', '__iter_arr', src]], ['=', idx, [, 0]]]
      const cond = ['<', idx, lenE]
      const step = ['++', idx]
      // Decl head (`for (let x of …)`) takes a fresh per-iteration binding;
      // ASSIGNMENT head (`for (x of …)`, `for ([a] of …)`, `for (o.x of …)`,
      // var-hoisted heads) must assign the EXISTING target — a `let` wrap
      // shadowed it, so after-loop reads saw the stale outer value.
      const bindStmt = isDeclHead
        ? [decl[0], ['=', varName, ['[]', arrVar, idx]]]
        : ['=', varName, ['[]', arrVar, idx]]
      const inner = [';', bindStmt, body]
      r = prep(['for', [';', decls, cond, step], inner])
    } else if (Array.isArray(head) && head[0] === 'in') {
      // `for…in` relies on runtime key enumeration — outside the pure canonical subset. strict
      // rejects it (consistent with `obj[k]` / unknown-receiver methods); use `Object.keys(obj)`.
      if (ctx.transform.strict) err('strict mode: `for…in` is not in the canonical subset — it relies on runtime key enumeration. Iterate `Object.keys(obj)` explicitly instead.')
      // for (let k in src) → enumerate src's own keys via Object.keys (schema ∪ any keys added
      // later for objects; "0".."n-1" for arrays/strings; [] for Set/Map) and iterate the resulting
      // array by index. One uniform path keeps for-in consistent with Object.keys (so dynamically
      // added keys appear in both), and break/continue work as in any for-loop. Object.keys'
      // enumeration stdlib is pulled only when for-in is actually used.
      const [, decl, src] = head
      const isDecl = Array.isArray(decl) && (decl[0] === 'let' || decl[0] === 'const')
      // `for ((x) in …)` — the LHS may be a cover-parenthesized identifier; unwrap to the target.
      let lhs = decl; while (Array.isArray(lhs) && lhs[0] === '()') lhs = lhs[1]
      const target = isDecl ? decl[1] : lhs
      // A member/computed LHS (`for (x.y in …)`, `for (obj[k] in …)`) assigns each key into the
      // existing place; let/const and a bare name take a fresh per-iteration `let` binding.
      const isMemberTarget = Array.isArray(target) && (target[0] === '.' || target[0] === '[]')
      // for-in over null/undefined is a no-op — ES ForIn/OfHeadEvaluation returns a break
      // completion before enumerating — but Object.keys(null|undefined) throws. So a nullish
      // source must enumerate the empty set. A static null (`[null,null]`) / undefined (`[]`)
      // skips Object.keys entirely; a bare identifier is guarded by a runtime `== null` test
      // (evaluated twice — side-effect-free — keeping Object.keys' *direct* receiver so its
      // static key schema still resolves); an object or array literal, never nullish, stays
      // direct; any other expression (`o.rows`, `f()`) is evaluated once into a name of the
      // loop's own and guarded as a name is.
      // A nullish literal node is `[<nullish-op>, value]` with both slots nullish: `null` is
      // `[null, null]`, `undefined` is `[null]` (empty value slot). A numeric/string literal
      // `[null, v]` has a non-nullish value slot, so `src[1] == null` discriminates them.
      const nullish = Array.isArray(src) && src[0] == null && src[1] == null
      // `__keys_ro` is for-in's read-only key list: identical to Object.keys, but
      // when the receiver has a complete static schema the keys are a compile-time
      // constant, so it pools ONE static-data array instead of allocating a fresh
      // one each evaluation — the per-iteration heap-growth cliff (jz#deopt-forin).
      // Sound only because for-in reads ks[i]/ks.length and never mutates (unlike
      // user Object.keys, which permits in-place `.sort()`/`.reverse()`).
      includeMods('core', 'object', 'string')
      const literal = Array.isArray(src) && (src[0] === '{}' || src[0] === '[]' && src.length === 2)
      const held = nullish || literal || typeof src === 'string' ? null : `${T}fis${freshPrepareId()}`, recv = held ?? src
      const keysExpr = nullish ? ['[]', null]
        : typeof recv === 'string'
          ? ['?', ['==', recv, [null, null]], ['[]', null], ['()', '__keys_ro', recv]]
          : ['()', '__keys_ro', src]
      const ks = `${T}fik${freshPrepareId()}`, ix = `${T}fii${freshPrepareId()}`, lenV = `${T}fil${freshPrepareId()}`
      const decls = ['let',
        ...(held ? [['=', held, src]] : []),
        ['=', ks, keysExpr],
        ['=', ix, [, 0]],
        ['=', lenV, ['|', ['.', ks, 'length'], [, 0]]]]
      // Assignment-form bare name that resolves NOWHERE (`for (k in o)` /
      // `for (let in {})` with k undeclared — sloppy JS mints an implicit
      // global): declare it in the loop's own decls so the binding exists at
      // every opt level (emit otherwise leaks watr's "Unknown local $k"; O2
      // only masked it by constant-propagating the name away). Loop-scoped
      // rather than JS's implicit global (documented subset divergence). Only
      // this structural write-only binder mints — a general write-legalization
      // in emit let undeclared READS resolve (test262 ReferenceError pins).
      if (!isMemberTarget && !isDecl && typeof target === 'string'
          && !isDeclared(target) && !hasFunc(target) && !ctx.scope.userGlobals?.has?.(target))
        decls.push(['=', target, [null]])
      // Member targets AND assignment-form bare names (`for (k in o)`) assign
      // the existing binding — a `let` wrap shadowed the outer k, so after-loop
      // reads saw the stale value. Only decl heads take a fresh binding.
      const bindEach = isMemberTarget || !isDecl
        ? ['=', target, ['[]', ks, ix]]              // x.y = key / k = key (existing binding)
        : [decl[0], ['=', target, ['[]', ks, ix]]]   // let k = key  (fresh per-iteration binding)
      const forNode = ['for', [';', decls, ['<', ix, lenV], ['++', ix]],
        [';', bindEach, body]]
      // Run the dropped sequence prefix (earlier comma elements) once for side effects, before
      // the loop. Built raw and prepped as a unit so prep inserts the value-drop on the prefix.
      r = prep(forInSeqPre ? [';', forInSeqPre, forNode] : forNode)
    } else {
      // Some parser/jzify shapes for `for (;;)` and `for (; cond; )` arrive
      // as a null or bare-condition head instead of the canonical
      // `[';', init, cond, step]` tuple. Normalize them before emit so they
      // remain ordinary for-loops, not malformed two-slot nodes.
      r = ['for', null, head == null ? null : prep(head), null, prepStatement(body)]
    }
    popScope()
    return r
  },

  // Property access - resolve namespaces or object/array properties
  '.'(obj, prop) {
    if (hasOptionalChain(obj)) return prepChain(['.', obj, prop])
    prop = typeof prop === 'string' ? prop : staticPropertyKey(prop)
    // `.caller`/`.callee` on a function value (or `arguments`) are deprecated
    // stack introspection — prohibited as bad practice. On a plain data object
    // they are ordinary field names (e.g. an ESTree call node's `.callee`), so
    // the ban keys off a known-function receiver, not the bare property name.
    // funcValueNames holds POST-RENAME binding keys (totality) — resolve the
    // receiver spelling through scopes before the membership check.
    const objKey = typeof obj === 'string' && scopes.length && isDeclared(obj) ? resolveScope(obj) : obj
    // A receiver that's ITSELF a `.` read of 'then'/'catch'/'finally' off a
    // KNOWN Promise instance, or 'resolve'/'reject' off a KNOWN
    // Promise.withResolvers() result (promiseRecvNames/withResolversRecvNames
    // — their own declaration above has the full mechanism) is ALSO provably
    // function-valued: `p.then.length` / `instance.resolve.name` fell through
    // the same silent-wrong-value gap a directly bound closure name's OWN
    // `.length` used to, before hasFunc/isFuncValueLocal below closed THAT
    // case. Resolves obj[1] the same way objKey does, just one level deeper.
    const isPromiseHelperPropRecv = Array.isArray(obj) && obj[0] === '.' && typeof obj[1] === 'string' && (() => {
      const recv = scopes.length && isDeclared(obj[1]) ? resolveScope(obj[1]) : obj[1]
      return (promiseRecvNames.has(recv) && (obj[2] === 'then' || obj[2] === 'catch' || obj[2] === 'finally')) ||
        (withResolversRecvNames.has(recv) && (obj[2] === 'resolve' || obj[2] === 'reject'))
    })()
    // what the host says of its own function
    const meta = objKey === obj && typeof obj === 'string' ? hostMeta(ctx.scope.chain[obj], prop) : null
    if (meta != null) { if (typeof meta === 'string') includeForStringValue(); return typeof meta === 'string' ? ['str', meta] : [, meta] }
    const isFuncValueRecv = obj === 'arguments' || hasFunc(objKey) || isFuncValueLocal(objKey) || isPromiseHelperPropRecv
    if (isFuncValueRecv && (prop === 'caller' || prop === 'callee'))
      err('`.caller`/`.callee` are prohibited: deprecated function stack introspection — jz has no equivalent; pass what you need as an explicit argument instead')
    // User functions expose source arity through the closure table. Names and
    // native-helper reflection have no corresponding metadata.
    if (isFuncValueRecv && (prop === 'name' || prop === 'length' && isPromiseHelperPropRecv))
      err(`.${prop} is not supported on a function value — jz compiles closures/named functions straight to WASM funcs with no reflectable metadata object; jz has no general function-object reflection`)
    if (prop === 'url' && isImportMeta(obj)) return staticString(importMetaUrl())
    // A user binding named like a builtin namespace (`let Math = {…}`) shadows it
    // — read the property off the local value, not the builtin namespace table.
    if (shadowsBuiltin(obj)) return ownMember(obj, prop)
    // A member of a host module named where it is read (`window.alert`), as its call resolves (resolveCallee).
    if (typeof obj === 'string' && hasHostImport(obj, prop)) {
      const spec = ctx.module.hostImports[obj][prop]
      if (typeof spec === 'number') return [, spec]
      includeForCallableValue()
      return addHostImport(obj, prop, null, spec)
    }
    // `.length`/`.name` of a function of the target, named bare (`Number.length`,
    // `parseInt.name`, a held `P.length`) or as a member of a namespace (`Math.max.length`,
    // `M.min.name`): jz has no function-object reflection. Before the namespace read below,
    // where a constructor's unserved member (`Number.foo`) reads as undefined, as a missing
    // property does. Constants such as Math.PI are values, so their properties remain
    // ordinary reads.
    if ((prop === 'length' || prop === 'name') && isTargetFnRecv(obj))
      err(`.${prop} is not supported on a function value — jz has no general function-object reflection`)
    // Function-scoped namespace aliases resolve here too (namespaceModOf) — the
    // module-level chain alone missed `const M = Math; M.sqrt` inside a body.
    const mod = namespaceModOf(obj)
    // Only treat as module namespace if it's a known built-in module (not a mangled import name)
    if (mod) {
      includeModule(mod)
      const key = mod + '.' + prop
      // A well-known symbol the target serves is its reserved name. A member it does not serve
      // of a namespace it does (`Symbol.toStringTag`; `Math.frund`) reads as undefined, as a missing property of an
      // object does; a call of it still errs (the call handler names its key itself).
      if (prop !== 'prototype' && ctx.core.emit[key] === undefined && !includeForNamedCall(key) && ctx.core.emit[key] === undefined) {
        const host = hostNamespaceMember(mod, prop), symbol = mod === 'Symbol' ? wellKnownSymbol(prop) : undefined
        return host ? prep(host) : symbol ? staticString(symbol) : [, undefined]
      }
      if (emitArity(ctx.core.emit[key], key) > 0) includeForCallableValue()
      return sourceBuiltin(key)
    }
    // The prototype of a builtin constructor no module serves as a namespace
    // (`Boolean.prototype`, where the bare name is the conversion): the dotted
    // name, as `Number.prototype` is, for a method of it a name holds (plan/scope.js
    // resolveHeldMethods) or `.call( recv )` takes in place.
    if (prop === 'prototype' && typeof obj === 'string' && NS_CTORS.has(obj) && !shadowsBuiltin(obj) && !(scopes.length && isDeclared(obj))) return `${obj}.prototype`
    // Source module namespace: import * as X → X.prop resolved to mangled name
    if (typeof obj === 'string' && ctx.module.namespaces?.[obj])
      return ctx.module.namespaces[obj].get(prop) ?? [, undefined]
    return ownMember(obj, prop)
  },

  // new - auto-import modules, resolve constructors
  'new'(ctor, ...args) {
    let name = ctor, ctorArgs = args
    if (Array.isArray(ctor) && ctor[0] === '()') { name = ctor[1]; ctorArgs = ctor.slice(2) }
    while (Array.isArray(name) && name[0] === '()' && name.length === 2) name = name[1]
    const builtinCtor = typeof name === 'string' && !shadowsBuiltin(name)
    // No GC makes weakness unobservable. Default mode treats the unshadowed
    // builtins as Set/Map; strict mode rejects the documented deviation. This
    // belongs here, where scope facts are available, so a user-defined WeakMap
    // constructor is not rewritten by the earlier syntax-only jzify walk.
    if (builtinCtor && (name === 'WeakSet' || name === 'WeakMap')) {
      const concrete = name === 'WeakSet' ? 'Set' : 'Map'
      if (ctx.transform.strict)
        err(`strict mode: ${name} is not in the canonical subset; use ${concrete} (jz has no GC, so weak references are unobservable).`)
      name = concrete
    }
    // Sharedness belongs to the linked memory, not an individual buffer.
    // Canonicalize only the genuine builtin; a same-name user binding is an
    // ordinary constructor call. Growth options reject below, so this models
    // the fixed-length SharedArrayBuffer subset only.
    if (builtinCtor && name === 'SharedArrayBuffer') name = 'ArrayBuffer'
    // A lone `null` ctorArg is the parser's no-args sentinel (`new Map()`), and
    // `new Map(null)`/`new Map(undefined)` are spec-equivalent to it (null/undefined
    // → empty collection). Drop it so the emit hits the empty-collection fast path
    // rather than lowering `prep(null)` → `[, 0]` and routing through `__map_from`.
    // Typed arrays keep the sentinel: there `[, 0]` is a legitimate zero length.
    if (ctorArgs.length === 1 && ctorArgs[0] == null &&
        (name === 'Array' || name === 'Date' || COLLECTION_CTORS.includes(name))) ctorArgs = []
    // Flatten comma-grouped args: [',', a, b, c] → [a, b, c]
    if (ctorArgs.length === 1 && Array.isArray(ctorArgs[0]) && ctorArgs[0][0] === ',')
      ctorArgs = ctorArgs[0].slice(1)

    // `new ArrayBuffer(n, options)`: options that may name maxByteLength make a
    // resizable buffer, and the program then bounds every view by its buffer.
    // A growable SharedArrayBuffer is another protocol (grow), unsupported.
    if (builtinCtor && name === 'ArrayBuffer' && ctorArgs.length > 1) {
      if (ctor === 'SharedArrayBuffer' || Array.isArray(ctor) && ctor[1] === 'SharedArrayBuffer')
        err('SharedArrayBuffer options are not supported; a growable shared buffer is outside the JZ memory model')
      if (mayNameMaxByteLength(ctorArgs[1])) setFeature('resizable', true)
    }

    // A typed array takes three arguments; what stands past them is the class its view is an instance of (ast.js CLASS_OF).
    if (builtinCtor && ctorArgs.length > 3 && TYPED_ELEM_NAMES_ALL.has(name)) {
      const of = ctorArgs.find(a => Array.isArray(a) && a[0] === CLASS_OF)
      if (of) setFeature('viewClass', true)
      ctorArgs = of ? [...ctorArgs.slice(0, 3), of[1]] : ctorArgs.slice(0, 3)
    }

    if (builtinCtor && name === 'Array') {
      const literal = prepareArrayConstructor(ctorArgs)
      if (literal !== undefined) return literal
    }

    if (builtinCtor && name === 'URL') {
      const literalArgs = ctorArgs.filter(a => a != null)
      if (literalArgs.length === 2 && isImportMetaProp(literalArgs[1], 'url')) {
        const spec = stringValue(literalArgs[0])
        if (spec == null) err('`new URL(relative, import.meta.url)` supports only string literal relatives — jz resolves the URL at compile time, so the relative part must be statically known')
        return staticString(resolveImportMeta(spec))
      }
    }

    // A pattern the program spells out is a literal's, compiled with it; one only the run knows is read there
    // (src/std/regexp.js), and so is a constant that is none, which throws.
    if (builtinCtor && name === 'RegExp') {
      const given = ctorArgs.filter(a => a != null), pattern = given.length ? staticStringExpr(given[0]) : '', flags = given.length > 1 ? staticStringExpr(given[1]) : ''
      if (pattern != null && flags != null && isRegExp(pattern, flags)) return prep(['//', pattern, flags || undefined])
      if (ctx.features.regexGroups < MADE_GROUPS) setFeature('regexGroups', MADE_GROUPS)
      return ['()', prepareModule('jz:regexp', bundledSource('jz:regexp')).exports.get('__re_new'), given.length > 1 ? [',', ...given.map(prep)] : prepSole(given[0])]
    }

    // Wrap multi-arg ctor arg lists back into a single comma-group — the '()' op
    // expects callArgs as a single element (possibly comma-grouped).
    const wrapArgs = (args) => args.length === 0 ? [null]
      : args.length === 1 ? args.map(prepSole)
      : [[',', ...args.map(prep)]]
    if (builtinCtor && includeForRuntimeCtor(name)) {
      const node = ['()', `new.${name}`, ...wrapArgs(ctorArgs)]
      // One argument that may be a buffer: where the program resizes buffers it
      // views the buffer from offset 0 (prepare/entry.js, once every module is prepared).
      if (ctorArgs.length === 1 && TYPED_ELEM_NAMES_ALL.has(name) && !primitiveArg(node[2])) prepState.typedCtorSites.push(node)
      return node
    }

    // (another module than the constructor's own, `TypeError`'s Error, comes in here)
    const mod = modOf(scopeKey(name))
    if (mod && mod !== name && hasModule(mod)) includeModule(mod)
    // Unknown or shadowed constructor: route through normal call preparation so
    // host-import ABI boxing and local resolution are preserved. jzify already
    // strips `new` from known safe constructors.
    if (typeof name === 'string') {
      const callArgs = ctorArgs.length === 0 ? null : ctorArgs.length === 1 ? ctorArgs[0] : [',', ...ctorArgs]
      return handlers['()'](name, callArgs)
    }
    return ['new', prep(ctor), ...args.map(prep)]
  },

  // Constructors resolve by runtime tags or class brands. jzify handles the
  // Promise/Iterator/Function probes; unknown constructor values reject here.
  // Parentheses preserve a named RHS and builtin namespace aliases resolve
  // through the active scope before deciding which tag to test.
  'instanceof'(lhs, rhs) {
    // A user class lowered to a schema (jzify/classes.js): its brand names it.
    if (isBrand(rhs)) return ['instanceof', prep(lhs), rhs]
    // A host class (the host's global, or a member of one): the host answers for
    // a host value, a value of the program is no instance of it (module/web.js).
    if (hostRooted(rhs)) { includeModule('web'); return ['()', '__host_instanceof', [',', prep(lhs), prep(rhs)]] }
    const rawName = typeof rhs === 'string' ? rhs
      : (Array.isArray(rhs) && rhs[0] === '()' && rhs.length === 2 && typeof rhs[1] === 'string') ? rhs[1]
      : null
    const shadowed = rawName != null && shadowsBuiltin(rawName)
    const name = primitiveCtorOf(rawName) ?? (!shadowed && namespaceModOf(rawName) === 'Object' ? 'Object'
      : rawName === 'SharedArrayBuffer' && !shadowed ? 'ArrayBuffer' : rawName)
    if (name === 'Object' && !shadowed && !ctx.transform.strict)
      return ['instanceof', prep(lhs), name]
    // A primitive can never be a boxed primitive. Defer this proof until
    // summary/narrowing knows the input; emission rejects object/unknown inputs.
    if (!shadowed && !ctx.transform.strict && PRIMITIVE_CTORS.has(name))
      return ['instanceof', prep(lhs), name]
    // A constructor a binding or an expression yields (a parameter, `const R =
    // globalThis.URL`, `pick(k)`): asked of the value at run time
    // (compile/emit/class-dispatch.js valueInstanceof), as `new` of one is.
    if ((rawName == null || shadowed || isDeclared(rawName) || ctx.scope.globals.has(rawName) || hasFunc(rawName)) && !ctx.transform.strict) {
      if (ctx.transform.targetProfile?.envImports) includeModule('web')
      setFeature('ctorValues', true)
      return ['instanceof', prep(lhs), ['__ctor_value', prep(rhs)]]
    }
    if (name == null || shadowed || !INSTANCEOF_ALLOW.has(name))
      err(`instanceof: unsupported right-hand side (got ${JSON.stringify(rawName ?? rhs)}); ` +
          `jz has no prototype chain; instanceof works only for Array, Map, Set, Date, RegExp, ` +
          `the TypedArray (${TYPED_ELEM_NAMES.join('/')}) and ArrayBuffer/SharedArrayBuffer/DataView constructors, and ` +
          `Error/${ERR_CLASS_NAMES.slice(1).join('/')}`)
    return ['instanceof', prep(lhs), name]
  }
}
// A name the module itself declares, visible to every function of it wherever the declaration stands.
const moduleBinds = (name) => {
  const ast = ctx.module.ast
  let names = prepState.moduleNames.get(ast)
  if (!names) prepState.moduleNames.set(ast, names = blockDeclNames(ast))
  return names.has(name)
}
// A name the program's module never declares and the target does not resolve:
// under the JS host, the host's global of that name (state.js hostGlobalName).
const moduleDeclares = (name) => {
  const ast = ctx.module.ast
  let names = prepState.moduleDecls.get(ast)
  if (!names) {
    prepState.moduleDecls.set(ast, names = collectAllBoundNames(ast))
    // a catch clause's parameter, a pattern too, binds as a declaration does, and
    // a name the module assigns undeclared is its own global, not the host's
    walkAst(ast, { enter: n => {
      if (n[0] === 'catch' && n[1] != null) collectParamNames([n[1]], names)
      else if (MUTATE_OPS.has(n[0]) && typeof n[1] === 'string') names.add(n[1])
    } })
  }
  return names.has(name)
}
export const hostFree = (name) => hostGlobalName(name) && isUnresolvableBareIdent(name) && !moduleDeclares(name) &&
  !ctx.module.namespaces?.[name] && !shadowsBuiltin(name)
// `process`, `window`, `self` and `global`, one host's or another's: which of them there is the run answers. A build
// that takes no imports is compiled as for a host with none of them (`hostNames` false, scripts/self-compile-build.mjs).
const hostNamed = (name) => HOST_GLOBALS.has(name) && name !== 'globalThis' && name !== 'WebAssembly' && ctx.transform.hostNames && !!ctx.transform.targetProfile?.envImports &&
  !ctx.transform.strict && isUnresolvableBareIdent(name) && !moduleDeclares(name) && !ctx.module.namespaces?.[name] && !shadowsBuiltin(name)
const typeofAsked = (name) => hostFree(name) || hostNamed(name)
// The read of a host's global (module/web.js `__host_global`): a ReferenceError
// where the host has none, which joins the error census before any function emits.
const hostGlobalNode = (name) => {
  includeModule('web')
  includeForStringValue()
  setFeature('error', true)
  ;(ctx.features.errorClasses ??= new Set()).add('ReferenceError')
  if (!ctx.module.hostFree.has(name)) {
    ctx.module.hostFree.add(name)
    warn('host-global', `\`${name}\` is declared nowhere in the program: it reads the host's global of that name`, {}, here())
  }
  return ['()', '__host_global', ['str', name]]
}
// An expression that names a host global: one hostFree takes, a host global the
// target imports (`globalThis`, `self`), or a member of either (`globalThis.Response`).
export const hostRooted = (n) => {
  const g = n => Array.isArray(n) && n[0] === '()' && n.length === 2 && typeof n[1] === 'string' ? g(n[1]) : n
  n = g(n)
  if (typeof n === 'string') return hostFree(n) || HOST_GLOBALS.has(n) && !shadowsBuiltin(n) && !(scopes.length && isDeclared(n)) && !!ctx.transform.targetProfile?.envImports && !ctx.transform.strict
  return Array.isArray(n) && (n[0] === '.' || n[0] === '?.') && typeof n[2] === 'string' && hostRooted(n[1])
}
// A member of a namespace the host backs (`crypto.subtle`, `console.trace`) that
// the target does not serve: under the JS host, the host's own (`globalThis.crypto.subtle`).
const HOST_NAMESPACES = new Set(['console', 'crypto', 'navigator', 'performance'])
const hostNamespaceMember = (mod, prop) => HOST_NAMESPACES.has(mod) && typeof prop === 'string' && !!ctx.transform.targetProfile?.envImports &&
  !ctx.transform.strict && !shadowsBuiltin('globalThis') && ctx.core.emit[mod + '.' + prop] === undefined
  ? ['.', ['.', 'globalThis', mod], prop] : null

// An options argument of `new ArrayBuffer` that may carry maxByteLength: any but
// a literal object naming no such key or naming it undefined.
const literalEntries = (n) => n.length === 2 && Array.isArray(n[1]) && (n[1][0] === ',' || n[1][0] === ';') ? n[1].slice(1) : n.slice(1).filter(e => e != null)
function mayNameMaxByteLength(opts) {
  if (!Array.isArray(opts) || opts[0] !== '{}') return true
  for (const e of literalEntries(opts)) {
    if (!Array.isArray(e) || e[0] !== ':') return true
    const k = typeof e[1] === 'string' ? e[1] : Array.isArray(e[1]) && e[1][0] === 'str' ? e[1][1] : null
    if (k == null || isAccessorSlot(k)) return true
    if (k === 'maxByteLength' && !(e[2] === 'undefined' || Array.isArray(e[2]) && e[2][0] == null && e[2][1] === undefined && e[2].length === 2)) return true
  }
  return false
}
// The typed-array constructors whose single argument may be a buffer, and an
// argument that cannot be one: a literal, an operator's result, an array literal.
const TYPED_ELEM_NAMES_ALL = new Set([...TYPED_ELEM_NAMES, 'Uint8ClampedArray', 'Float16Array', 'BigInt64Array', 'BigUint64Array'])
const PRIMITIVE_ARG_OPS = new Set(['+', '-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>', '~', 'u-', 'u+', '!', 'typeof', '[', 'str'])
const primitiveArg = (a) => Array.isArray(a) && (a[0] == null || PRIMITIVE_ARG_OPS.has(a[0]))

// The builtin global a bare name denotes, or null: the global itself when no
// binding took its name, or the one a namespace alias (`const M = Math`) names.
// Resolves as prep()'s bare-identifier branch does.
function builtinGlobalNamed(x) {
  if (typeof x !== 'string') return null
  const local = scopes.length && isDeclared(x)
  if (!local && (ctx.scope.userGlobals?.has?.(x) || ctx.module.namespaces?.[x])) return null
  // (a name the module declares further on is that declaration's, read here from a function above it)
  if (!local && ctx.scope.chain[x] == null && GLOBAL_TYPEOF[x]) return shadowsBuiltin(x) || moduleBinds(x) ? null : x
  const mod = modOf(local ? resolveScope(x) : scopeKey(x))
  return mod && hasModule(mod) ? builtinGlobalOf(mod) : null
}
// Constant fold typeof for builtin globals and their members (e.g. Math.exp). prep(x) resolves Math.exp → 'math.exp'.
const staticTypeofString = (x) => staticTypeofNamed(x) ?? preparedTypeof(x, prep(x))
// What the operand's spelling decides, before it is prepared.
function staticTypeofNamed(x) {
  const builtin = builtinGlobalNamed(x)
  if (builtin) return GLOBAL_TYPEOF[builtin]
  // The globals every JS host has (`globalThis`, `WebAssembly`): objects, imported where a program
  // names them. `window`, `self`, `global`, `process` are one host's or another's: the run answers.
  // A host that gives no imports of its own (`host: 'wasi'`) has neither, and a reference to one
  // is refused there: its typeof is 'undefined', so a library's test for a global object
  // (`typeof globalThis === "object" ? globalThis : null`) takes its other arm and builds.
  if ((x === 'globalThis' || x === 'WebAssembly') && !shadowsBuiltin(x)) return ctx.transform.targetProfile?.envImports === false ? 'undefined' : 'object'
  // A function of the target the program never declares (`Symbol`, `parseInt`: a feature a library tests
  // for), whether or not its module is in yet.
  if (typeof x === 'string' && isNamedCallee(x) && !shadowsBuiltin(x)) { includeForNamedCall(x); return 'function' }
  // Spec §13.5.3: unresolvable bare ref → 'undefined'. The host's global answers at run time.
  if (isUnresolvableBareIdent(x) && !moduleBinds(x) && !typeofAsked(x)) return 'undefined'
  if (Array.isArray(x) && (x[0] === '.' || x[0] === '[]') &&
      typeof x[1] === 'string' && !shadowsBuiltin(x[1])) {
    const member = x[0] === '.' ? x[2] : staticPropertyKey(x[2])
    const ns = namespaceModOf(x[1]) || x[1]
    if (typeof member === 'string' && INTRINSIC_ARITY[ns + '.' + member] != null) return 'function'
    if (ns === 'Symbol' && wellKnownSymbol(member)) return 'symbol'
  }
  // Constructor namespaces are functions even before their lazy emitters load.
  // A local, parameter, import or user global with that name keeps its own type.
  if (typeof x === 'string' && !shadowsBuiltin(x)) {
    const ns = namespaceModOf(x) || x
    if (ns === x && moduleBinds(x)) return null
    if (NS_CTORS.has(ns)) return 'function'
    if (NS_OBJECTS.has(ns)) return 'object'
    // Bare callable globals load their registration just as named calls do.
    if (GLOBALS[x] && hasModule(GLOBALS[x])) includeModule(GLOBALS[x])
    if (GLOBALS[x] && emitArity(ctx.core.emit?.[x], x) > 0) return 'function'
  }
  return null
}
// What the prepared operand `px` of `x` decides: a function of the target.
function preparedTypeof(x, px) {
  if (!shadowsBuiltin(x) && namesTargetFn(px)) return 'function'
  if (typeof px === 'string' && px.includes('.') &&
      (INTRINSIC_ARITY[px] != null || emitArity(ctx.core.emit?.[px], px) > 0)) return 'function'
  return null
}
function resolveTypeof(node) {
  // `typeof (x)` is `typeof x`: grouping keeps the reference
  const bareTypeof = (n) => Array.isArray(n) && n[0] === 'typeof' ? ['typeof', ungroup(n[1])] : n
  const op = node[0], a = bareTypeof(node[1]), b = bareTypeof(node[2])
  // `typeof` always yields a string, so `==`/`===` (and `!=`/`!==`) are
  // equivalent here — both collapse to the same type check.
  const eqLike = op === '==' || op === '==='
  // the host's global answers its typeof as a string (`__host_typeof`), not a code
  if (Array.isArray(a) && a[0] === 'typeof' && typeofAsked(a[1]) || Array.isArray(b) && b[0] === 'typeof' && typeofAsked(b[1])) return node
  // typeof x == 'string' → type check
  if (Array.isArray(a) && a[0] === 'typeof' && Array.isArray(b) && b[0] == null && typeof b[1] === 'string') {
    const known = staticTypeofString(a[1])
    if (known != null) return [, eqLike ? known === b[1] : known !== b[1]]
    const code = TYPEOF[b[1]]
    if (code != null) return [op, ['typeof', a[1]], [, code]]
  }
  // 'string' == typeof x
  if (Array.isArray(b) && b[0] === 'typeof' && Array.isArray(a) && a[0] == null && typeof a[1] === 'string') {
    const known = staticTypeofString(b[1])
    if (known != null) return [, eqLike ? known === a[1] : known !== a[1]]
    const code = TYPEOF[a[1]]
    if (code != null) return [op, ['typeof', b[1]], [, code]]
  }
  return node
}

// Prepare a strict `===`/`!==`. resolveTypeof may fold `typeof x === 'type'` to a
// literal or rewrite it to a numeric-code compare; either way we prep the result's
// operands directly. The strict op stays intact (no collapse to loose `==`) so
// emit can apply the no-coercion type-mismatch fold.
function prepStrictEq(op, a, b) {
  const r = resolveTypeof([op, a, b])
  if (r[0] !== op) return prep(r)            // folded to a literal — re-prep is safe
  return [op, prep(r[1]), prep(r[2])]        // keep strict op; prep operands only
}

function collapseLabelTargets(node, labels, target) {
  if (!Array.isArray(node) || node[0] == null || node[0] === 'str' || node[0] === '=>') return node
  if ((node[0] === 'continue' || node[0] === 'break') && labels.includes(node[1]))
    return withLoc([node[0], target], node)
  let out = null
  for (let i = 1; i < node.length; i++) {
    const child = collapseLabelTargets(node[i], labels, target)
    if (child !== node[i] && !out) out = node.slice(0, i)
    if (out) out.push(child)
  }
  return out ? withLoc(out, node) : node
}

// A continue to this loop finishes the current body, including finally,
// before copying its cells. Nested loops own bare continues; labelled ones
// can cross them. Closures and literal contents are separate syntax domains.
function capturedLoopContinues(node, done, label, nested = false) {
  if (!Array.isArray(node) || node[0] == null || node[0] === 'str' || node[0] === '=>') return node
  const op = node[0]
  if (op === 'continue' && (node[1] == null ? !nested : node[1] === label))
    return withLoc(['break', done], node)
  const inner = nested || op === 'for' || op === 'while' || op === 'do'
  let out = null
  for (let i = 1; i < node.length; i++) {
    const child = capturedLoopContinues(node[i], done, label, inner)
    if (child !== node[i] && !out) out = node.slice(0, i)
    if (out) out.push(child)
  }
  return out ? withLoc(out, node) : node
}

// Parser try/finally bodies can be bare statement lists. Establish their
// lexical declarations before preparing closures, as for ordinary blocks.
function prepBlock(node) {
  pushScope()
  try { prescanBlockDecls(node); return prepStatement(node) }
  finally { popScope() }
}

// A statement that opens with `{` is a block, whatever it holds (§14.2): an object
// literal in a statement's position comes parenthesized, and the parse keeps the
// `()`. Its statements leave as a `;` list however few they are: that list is how
// every later stage tells a block from an object literal (ast.js isBlockBody).
function prepBraces(node) {
  const inner = node[1], outer = ctx.error.loc
  if (node.loc != null) ctx.error.loc = node.loc
  pushScope()
  try {
    prescanBlockDecls(inner)
    const out = Array.isArray(inner) && inner[0] === ';' ? prep(inner) : prepStatement(inner)
    return withLoc(out == null ? ['{}'] : ['{}', blockList(out)], node)
  } finally { popScope(); ctx.error.loc = outer }
}

// A `while`'s or a `do`'s body in a scope of its own.
function loopBody(body) {
  pushScope()
  try { prescanBlockDecls(body); return dropDeadPostfix(prepStatement(body)) }
  finally { popScope() }
}

// A node in a statement's position: a member of a list, a body, a program. An ignored
// assignment can scalarize a tuple; a value-position assignment must retain and
// return the original RHS object.
export function prepStatement(node) {
  if (Array.isArray(node) && node[0] === '{}') return prepBraces(node)
  const stmt = ungroup(node)
  if (Array.isArray(stmt) && stmt[0] === '=') {
    // Repeating a mutable namespace alias's current value has no effect.
    // Value-position assignments still reject: constructors have no runtime box.
    const lhs = ungroup(stmt[1]), rhs = ungroup(stmt[2])
    const ns = !shadowsBuiltin(lhs) && namespaceModOf(lhs)
    if (ns && ns !== lhs && !shadowsBuiltin(rhs) && namespaceModOf(rhs) === ns) return null
    const scalar = scalarArrayDestruct(stmt[1], stmt[2])
    if (scalar) return scalar
  }
  return prep(node)
}

function scalarArrayDestruct(pattern, rhs) {
  const targets = simpleArrayPatternItems(pattern)
  const values = arrayLiteralItems(rhs)
  if (!targets || !values || targets.length !== values.length) return null

  const decls = []
  const assigns = []
  for (let i = 0; i < targets.length; i++) {
    const tmp = `${T}d${freshPrepareId()}`
    decls.push(['=', tmp, prep(values[i])])
    assigns.push(['=', targets[i], tmp])
  }
  return prep([';', ['let', ...decls], ...assigns])
}
/** Resolve computed property keys inside a decl pattern: `{[k]: x}`'s key is
 *  an ordinary EXPRESSION read from outer scope, not a binding position — it
 *  must resolve through prep like any read (a renamed outer binding included).
 *  Assignment-form destructures prep the whole node and never needed this;
 *  the decl path skips whole-node prep, so keys were passed raw and only
 *  matched while outer names kept their source spelling. */
function prepPatternKeys(p) {
  if (!Array.isArray(p)) return p
  if (p[0] === ':') {
    // computed-key marker `['[]', expr]` (len 2): prep the INNER expr only —
    // string / numeric-literal keys stay raw (they are names, not reads)
    const k = p[1]
    const key = Array.isArray(k) && k[0] === '[]' && k.length === 2 ? ['[]', prep(k[1])] : k
    return [':', key, prepPatternKeys(p[2])]
  }
  if (p[0] === '{}' || p[0] === '[]' || p[0] === ',') return [p[0], ...p.slice(1).map(prepPatternKeys)]
  if (p[0] === '=') return ['=', prepPatternKeys(p[1]), p[2]]
  if (p[0] === '...') return ['...', prepPatternKeys(p[1])]
  return p
}

function pushPatternAssign(target, valueExpr, out, decls = null) {
  // Assignment evaluates the target reference before pulling a value (and
  // before its default). Snapshot both base and computed key across next().
  const ref = Array.isArray(target) && target[0] === '=' ? target[1] : target
  if (decls && Array.isArray(ref) && (ref[0] === '.' || ref[0] === '[]' && ref.length === 3)) {
    const base = `${T}d${freshPrepareId()}`
    decls.push(base); out.push(['=', base, ref[1]])
    let key = ref[2]
    if (ref[0] === '[]') {
      key = `${T}d${freshPrepareId()}`
      decls.push(key); out.push(['=', key, ref[2]])
    }
    const stable = [ref[0], base, key]
    if (target === ref) { out.push(['=', stable, valueExpr]); return }
    const tmp = `${T}d${freshPrepareId()}`
    decls.push(tmp); out.push(['=', tmp, valueExpr])
    out.push(['=', stable, ['?:', ['===', tmp, [, undefined]], target[2], tmp]])
    return
  }
  if (Array.isArray(target) && target[0] === '=') {
    // Destructuring default fires ONLY on undefined (ES §13.15.5.3) — `??` would
    // also fire on null (`[a = 1] = [null]` must leave a null). Spill the read
    // once, test against undefined, keep the default lazily evaluated.
    const tmp = `${T}d${freshPrepareId()}`
    if (decls) decls.push(tmp)
    out.push(['=', tmp, valueExpr])
    pushPatternAssign(target[1], ['?:', ['===', tmp, [, undefined]], decls ? target[2] : prep(target[2]), tmp], out, decls)
    return
  }

  if (isDestructPattern(target)) {
    const tmp = `${T}d${freshPrepareId()}`
    if (decls) decls.push(tmp)
    out.push(['=', tmp, valueExpr])
    expandDestruct(target, tmp, out, decls)
    return
  }

  out.push(['=', target, valueExpr])
}

// A read a pattern lowers to stands where the pattern names it: its item's
// position, the pattern's, else the declaration's the walk stands in.
const placed = (read, item, pattern) => {
  copyLoc(item, read); copyLoc(pattern, read)
  if (read.loc == null) { const at = here(); if (at != null) read.loc = at }
  return read
}

function expandDestruct(pattern, source, out, decls = null, srcLen = null) {
  if (!isDestructPattern(pattern)) return

  if (pattern[0] === '[]') {
    if (srcLen == null) {
      const exports = prepareModule('jz:iter', bundledSource('jz:iter')).exports
      out.push(...lowerIteratorPattern(pattern, source, () => `${T}d${freshPrepareId()}`,
        (target, value, stmts) => pushPatternAssign(target, value, stmts, decls),
        (fn, arg) => ['()', exports.get(fn), arg]))
      return
    }
    includeForArrayAccess()
    const items = patternItems(pattern[1])
    for (let j = 0; j < items.length; j++) {
      const item = items[j]
      if (item == null) continue

      if (Array.isArray(item) && item[0] === '...') {
        pushPatternAssign(item[1], ['()', ['.', source, 'slice'], [, j]], out, decls)
        continue
      }

      // Source is a known-length inline literal and this index is past its end →
      // the element is statically `undefined` (so any `= default` applies). Folding
      // it here skips a provably out-of-range read — which both avoids the runtime
      // access and dodges an optimizer miscompile of the destructuring-temp shape.
      if (srcLen != null && j >= srcLen) {
        pushPatternAssign(item, [, undefined], out, decls)
        continue
      }

      pushPatternAssign(item, ['[]', source, [, j]], out, decls)
    }
    return
  }

  includeForObjectPattern()
  includeForNamedCall('TypeError')
  // RequireObjectCoercible precedes computed keys and defaults, even when
  // the pattern is empty. The source has already been captured once. The
  // test throws by a call of the runtime the summary types as no value
  // (`d ?? __destructure_nullish()`, module/core.js): no closure stands in the
  // body for a later pass to keep a loop's copy or a splice from.
  const checked = `${T}d${freshPrepareId()}`
  holds(checked, source)
  if (decls) decls.push(checked)
  let fail = ['()', '__destructure_nullish', null]
  if (!decls) fail = prep(fail)
  out.push(['=', checked, ['??', source, fail]])
  source = checked
  const items = patternItems(pattern[1]).filter(item => item != null)
  const rest = items.at(-1)?.[0] === '...' ? items.pop()[1] : null
  // A declaration's nodes are final here, prepped as they are made; the
  // assignment form preps its whole lowering afterwards.
  const prepped = (node) => decls ? node : prep(node)
  const temp = () => { const t = `${T}d${freshPrepareId()}`; if (decls) decls.push(t); return t }
  // A computed key `[e]: target`, unless it folds to a constant (a function's own string constant is one).
  const knownKey = (key) => staticPropertyKey(key) ?? (typeof key[1] === 'string' ? staticStringExpr(key[1]) : null)
  const computedOf = (item) => {
    const key = Array.isArray(item) && item[0] === ':' ? item[1] : null
    return Array.isArray(key) && key[0] === '[]' && key.length === 2 && knownKey(key) == null ? key[1] : null
  }
  // RequireObjectCoercible (ES BindingInitialization of an object pattern):
  // the read of a named key throws on a nullish source by itself; a pattern
  // that begins otherwise (a rest, a computed key, nothing) tests the source
  // before anything runs.
  if (!items.length || computedOf(items[0]) != null)
    out.push(prepped(['if', ['||', ['===', source, [null, null]], ['===', source, [null, undefined]]],
      ['throw', ['new', ['()', 'TypeError', [null, 'Cannot destructure null or undefined']]]]]))

  // The rest skips the keys the pattern names (CopyDataProperties' excluded
  // names): a static key as its string, a computed one as the temp holding
  // the property key it evaluated to.
  const excluded = []
  for (const item of items) {
    // `a` and `a = dflt` (pushPatternAssign's `=` case: undefined-only default) read `a`.
    if (typeof item === 'string' || item[0] === '=' && typeof item[1] === 'string') {
      const key = typeof item === 'string' ? item : item[1]
      excluded.push([null, key])
      pushPatternAssign(item, placed(['.', source, key], item, pattern), out, decls)
      continue
    }
    if (item[0] !== ':') continue
    const key = item[1]
    let computed = computedOf(item), read
    if (computed != null) {
      includeForArrayAccess()
      // The key evaluates first: before a member target's reference, which
      // pushPatternAssign snapshots ahead of the read, and with a rest once,
      // to the property key the read and the rest share (ToPropertyKey).
      const target = Array.isArray(item[2]) && item[2][0] === '=' ? item[2][1] : item[2]
      if (rest != null || Array.isArray(target) && (target[0] === '.' || target[0] === '[]' && target.length === 3)) {
        const raw = temp()
        out.push(['=', raw, computed])
        computed = raw
        if (rest != null) {
          const k = temp()
          out.push(['=', k, prepped(['()', 'String', raw])])
          excluded.push(computed = k)
        }
      }
      read = ['[]', source, computed]
    } else if (Array.isArray(key) && key[0] === '[]') {
      const known = knownKey(key)
      excluded.push([null, known])
      read = isArrayIndexKey(known) ? (includeForArrayAccess(), ['[]', source, key[1]]) : ['.', source, known]
    } else {
      // A quoted or numeric key is a literal node `[null, k]` (a raw number in
      // synthesized shapes). A number or an array index reads by index
      // (`{ 0: v, length: z } = arr`): the static-key path hashes STRING keys
      // only, and arrays index natively.
      const lit = Array.isArray(key) && key.length === 2 && key[0] == null ? key[1] : key
      excluded.push([null, String(lit)])
      read = typeof lit === 'number' || isArrayIndexKey(lit) ? (includeForArrayAccess(), ['[]', source, [, +lit]]) : ['.', source, lit]
    }
    pushPatternAssign(item[2], placed(read, item, pattern), out, decls)
  }

  // Object rest: `{a, ...r} = o` binds `r` to the spread of `o` without `a`,
  // whatever `o` is: a known layout copies its slots, anything else its own
  // enumerable keys at run time (module/object.js emitObjectSpread).
  if (rest != null) pushPatternAssign(rest, prepped(['{}', ['...', source, ...excluded]]), out, decls)
}

/** Something writes the binding `name` being declared here: the module's
 *  census at the top level, the enclosing arrow's inside a function. */
function bindingWritten(name) {
  if (prepState.depth === 0) return !!prepState.reassignedTopLevel?.has(name)
  const top = arrowWrites[arrowWrites.length - 1]
  return (top.names ||= reassignedNames([';', top.params, top.body])).has(name)
}

/** An alias is a name substitution and holds no value, so only a binding
 *  nothing writes takes one. A written `let best = Number.MAX_VALUE` is a
 *  variable seeded with the member. */
const registerMemberAlias = (name, key) => !bindingWritten(name) && registerBuiltinAlias(name, key)

/** A function of the target a program names bare (`parseInt`, `Symbol`, `isNaN`): a callee of
 *  the table, or a global whose module serves it as a function. Brings its module in. */
const namesTargetFn = (name) => {
  if (typeof name !== 'string') return false
  if (isNamedCallee(name)) return includeForNamedCall(name)
  const mod = GLOBALS[name]
  if (!mod || hasModule(name) || !hasModule(mod)) return false   // a namespace (`Math`, `JSON`) is no function
  includeModule(mod)
  return emitArity(ctx.core.emit[name], name) > 0
}

/** The builtin namespace a bare name stands for (`Math`, `Number`, `M` after `const M =
 *  Math`), or null: for a binding of the program, which no module's key ever is, and for a
 *  builtin function (`parseInt`, whose seed names the module serving it too). */
const namespaceNamed = (name) => {
  if (typeof name !== 'string' || shadowsBuiltin(name)) return null
  if (ctx.scope.chain[name] == null && !(scopes.length && isDeclared(name)) && (BUILTIN_FNS.has(name) || namesTargetFn(name))) return null
  return namespaceModOf(name)
}

/** The builtin module a bare name's members read from (`Math.sqrt`, `Number.MAX_VALUE`,
 *  `M.sqrt` after `const M = Math`), or null where the program binds the name. Wider than
 *  namespaceNamed: a function of the target (`Number`, `Object`) is the receiver of its own
 *  members and no namespace a name can hold. */
const memberRecvMod = (name) => typeof name === 'string' && !shadowsBuiltin(name) ? namespaceModOf(name) : null

/** What a name holding scope key `key` reads as: the key, or for a module's key the builtin
 *  its module serves (`const M = Math`: `M` reads as `Math`, which jz holds no value of). A
 *  module no builtin names (`import * as n from 'number'`) stands as no value at all. */
const keyValue = (key, name) => {
  const held = heldName(key)
  if (held == null) err(builtinValueMessage(name, true))
  return held
}

/** The key an alias of the builtin `name` holds: its seed (`Number` → @Number), else the name. */
const aliasKey = (name) => ctx.scope.root[name] ?? name

// Constructor identity survives a constant alias even where a callable use
// lowers to a conversion arrow. Ordinary locals keep their own binding.
const primitiveCtorOf = name => {
  if (typeof name !== 'string') return null
  const held = heldName(boundTo(name))
  const ctor = PRIMITIVE_CTORS.has(held) ? held : PRIMITIVE_CTORS.has(name) ? name : null
  return ctor && !shadowsBuiltin(name) ? ctor : null
}

/** A receiver that is a function of the target: its bare name (`Number`, `parseInt`), a name
 *  holding it (`const P = parseInt`), or a member of a namespace it serves (`Math.max`, `M.min`
 *  through an alias). Brings the namespace's module in. */
const isTargetFnRecv = (obj) => {
  if (typeof obj === 'string') {
    if (shadowsBuiltin(obj)) return false
    const held = heldName(scopes.length && isDeclared(obj) ? resolveScope(obj) : scopeKey(obj))
    return NS_CTORS.has(obj) || namesTargetFn(obj) || held !== obj && namesTargetFn(held)
  }
  if (!Array.isArray(obj) || obj[0] !== '.' || typeof obj[1] !== 'string' || typeof obj[2] !== 'string' || shadowsBuiltin(obj[1])) return false
  const ns = namespaceModOf(obj[1])
  if (ns) includeModule(ns)
  return NS_CTORS.has(obj[1]) && !(scopes.length && isDeclared(obj[1])) ||
    !!ns && emitArity(ctx.core.emit[ns + '.' + obj[2]], ns + '.' + obj[2]) > 0
}

/** The builtin a declaration's `name` holds, bound to `init`, a builtin's own name or one that holds it: the key of a
 *  constructor, a namespace, a member or a function of the target; null where the name needs storage. Asked by the scan
 *  ahead of a list and by the declaration: what a function above it reads is then what it makes. */
function builtinHeldBy(op, name, init) {
  const ctor = op === 'const' ? primitiveCtorOf(init) : null
  if (ctor && !bindingWritten(name)) return aliasKey(ctor)
  const ns = namespaceNamed(init)
  if (ns) {
    if (op === 'const' && bindingWritten(name)) err(constantStore(name))
    return modKey(ns)   // (a store to a `let` of one is refused where it stands)
  }
  const held = boundTo(init) ?? init, key = builtinMemberKey(held) ?? (!shadowsBuiltin(init) && namesTargetFn(held) ? held : null)
  return key !== null && bindingWritten(name) ? null : key
}

/** Bind `name` to builtin emit key `key` where it is declared (scope.js bindTo)
 *  instead of declaring a real global/local — mirrors the `const alias = fn`
 *  function-alias fast path in `prepDecl`. `includeForCallableValue` is pre-armed exactly when the
 *  '.' handler would arm it (arity > 0), so an incidental first-class use
 *  (`let g = sin` elsewhere) still finds closure support wired up. */
function registerBuiltinAlias(name, key) {
  // A name read as a variable ahead of this declaration (`ctx.scope.early`: a function
  // declared beside it, whose body is prepared first, read it before the scan could bind
  // it) keeps its storage: the read stands, and an alias would leave it nothing to read.
  if (prepState.depth === 0 && ctx.scope.early.has(name)) return false
  if (prepState.depth === 0 && ctx.funcs.exports[name]) {
    // A CONSTANT member (Math.PI — an arity-0 value emitter) exported by name
    // needs real storage, not a wrapper function: `Math.max(1, …)` used to
    // synthesize `(a) => math.PI(a)` here, so importers doing arithmetic on PI
    // got a closure — NaN (the window-function taylor memo died on A = …/PI).
    // Return false: the caller falls through to an ordinary global declaration
    // whose init emits the constant.
    if ((emitArity(ctx.core.emit[key], key) || 0) === 0) return false
    // An alias carries no runtime storage, but an EXPORT needs some — synthesize
    // the wrapping function the old error told users to write by hand
    // (`export let { sin, cos } = Math` — window-function's util.js — must just
    // work). Arity from the emitter; in-module calls direct-call the wrapper,
    // which inlines back to the builtin under watr.
    const arity = Math.max(1, emitArity(ctx.core.emit[key], key) || 1)
    const params = Array.from({ length: arity }, (_, i) => `${T}ba${i}`)
    const paramsNode = params.length === 1 ? params[0] : [',', ...params]
    const wrapped = prep(['=>', paramsNode, ['()', key, params.length === 1 ? params[0] : [',', ...params]]])
    if (defFunc(name, wrapped)) return true
    err(`'${name}' aliases builtin '${key}' and cannot be exported directly — export a wrapping function instead`)
  }
  if (emitArity(ctx.core.emit[key], key) > 0) includeForCallableValue()
  if (prepState.depth > 0) funcLocalNames[funcLocalNames.length - 1]?.add(name)
  bindTo(name, key)
  return true
}

/** Minifiers write `mul = (f(), Math.imul)`. Move `f()` to its own statement, so that `mul` can still be an alias. */
function splitCommaAlias(stmt) {
  if (!Array.isArray(stmt) || (stmt[0] !== 'let' && stmt[0] !== 'const')) return [stmt]
  const list = []
  let split = false
  for (const decl of stmt.slice(1)) {
    const seq = Array.isArray(decl) && decl[0] === '=' ? ungroup(decl[2]) : null
    const last = Array.isArray(seq) && seq[0] === ',' ? ungroup(seq[seq.length - 1]) : null
    if (Array.isArray(last) && last[0] === '.' && memberRecvMod(last[1]) != null) {
      split = true
      list.push(...seq.slice(1, -1).map(e => ['()', e]), [stmt[0], copyLoc(decl, ['=', decl[1], last])])
    } else list.push([stmt[0], decl])
  }
  return split ? list.map(n => copyLoc(stmt, n)) : [stmt]
}

// jzify hoists top-level `function` declarations to the front of their
// enclosing `;` block (mirroring JS function-hoisting — see jzify/transform.js
// `transformScope`), so a hoisted function's body can be PREPPED — and any
// builtin-namespace alias it references resolved — before a SIBLING
// `let {sin} = Math` / `let sin = Math.sin` the function calls appears in the
// statement list. Real JS gets away with this because the function isn't
// CALLED until the whole block has finished initializing; jz's prepare pass
// resolves each reference eagerly in one linear walk, so without this the
// alias isn't registered yet and the reference falls through unresolved (a
// dangling local at watr assembly, not a caught compile error). Scanning every
// sibling `let`/`const` up front and registering any alias-shaped one makes
// alias resolution order-independent within the block — matching how a REAL
// global (declareGlobal) already resolves order-independently, since compile
// (not prepare) looks those up by name after the whole module has been prepped.
function preRegisterBuiltinAliases(stmts) {
  // A sibling `let Math = {…}` in this SAME block shadows the builtin even
  // though — being an unordered pre-scan — it hasn't been individually
  // prepped yet (so `shadowsBuiltin`/`userGlobals` don't know about it yet
  // either). Collect every name this block itself declares up front so the
  // scan below can treat it exactly like an outer-scope shadow.
  const blockDeclared = new Set(), declaredTwice = new Set()
  for (const stmt of stmts) {
    if (!Array.isArray(stmt) || (stmt[0] !== 'let' && stmt[0] !== 'const')) continue
    for (const i of stmt.slice(1)) {
      const target = Array.isArray(i) && i[0] === '=' ? i[1] : i
      const before = blockDeclared.size
      bindingNames(target, blockDeclared)
      if (typeof target === 'string' && blockDeclared.size === before) declaredTwice.add(target)
    }
  }
  const blockDeclaredTwice = (name) => declaredTwice.has(name)
  // The functions this list declares (`function f` arrives as `const f = arrow`):
  // lifted at their own statement, later than this scan, so an alias of one
  // (`const a = f; const b = a`, esbuild's `var main_default = f`) binds to the
  // name the lift will register. (One that reads its receiver stays a closure: defFunc.)
  const blockFuncs = new Map()   // name → body
  for (const stmt of stmts) {
    const decl = Array.isArray(stmt) && stmt[0] === 'export' ? stmt[1] : stmt
    if (!Array.isArray(decl)) continue
    if ((decl[0] === 'function' || decl[0] === 'function*') && typeof decl[1] === 'string') blockFuncs.set(decl[1], null)
    if (decl[0] === 'const') for (const i of decl.slice(1))
      if (Array.isArray(i) && i[0] === '=' && typeof i[1] === 'string' && Array.isArray(i[2]) && (i[2][0] === '=>' || i[2][0] === 'function')) blockFuncs.set(i[1], i[2][0] === '=>' ? i[2][2] : null)
  }
  const namesFunc = (name) => typeof name === 'string' && (hasFunc(name) || blockFuncs.has(name) && !receives(blockFuncs.get(name)))
  // (a name this list declares, and no builtin's as far as the scan has come)
  const own = (name) => blockDeclared.has(name) && (boundTo(name) ?? name) === name
  // The module a member of `name` reads from (`Number.EPSILON`, `{ sin } = Math`).
  const recvModOf = (name) => own(name) ? null : memberRecvMod(name)
  for (const stmt of stmts) {
    if (!Array.isArray(stmt) || (stmt[0] !== 'let' && stmt[0] !== 'const')) continue
    for (const i of stmt.slice(1)) {
      if (!Array.isArray(i) || i[0] !== '=') continue
      const name = i[1], init = ungroup(i[2])
      // A module constant's string is known before any sibling function body
      // reads it: a hoisted function's template or RegExp folds over it as it
      // does over a `var` assigned ahead (`const left = "cat"`, `var left` once).
      if (stmt[0] === 'const' && prepState.depth === 0 && typeof name === 'string' && !blockDeclaredTwice(name)) {
        const str = staticStringExpr(init)
        if (str != null) {
          bindStaticGlobal(name, str, null)
          if (ctx.module.currentPrefix) bindStaticGlobal(`${ctx.module.currentPrefix}$${name}`, str, null)
        }
        // A function alias (`const alias = fn`, `fn` a top-level or imported
        // function; prepDecl's fast path) binds here, ahead of the sibling
        // function bodies that call it: jzify lists those bodies first.
        const held = typeof init === 'string' ? boundTo(init) : null, fn = namesFunc(init) ? init : namesFunc(held) ? held : null
        if (fn) { bindTo(name, fn); continue }
      }
      // A name bound to a builtin's (`const N = Number`: `N.NEGATIVE_INFINITY`, `new N(1)`), or to one that holds it
      // (`const fl = floor` after `const floor = Math.floor`, esbuild's `var main_default = floor`), is that builtin.
      if (typeof name === 'string' && typeof init === 'string') {
        const key = own(init) ? null : builtinHeldBy(stmt[0], name, init)
        if (key !== null) registerBuiltinAlias(name, key)
      } else if (isDestructPattern(name) && typeof init === 'string') {
        const mod = recvModOf(init)
        if (mod) {
          const aliases = namespaceMemberAliases(name, mod)
          if (aliases) for (const [target, key] of aliases) registerMemberAlias(target, key)
        }
      } else if (!isDestructPattern(name) && typeof name === 'string' && Array.isArray(init) &&
                 init[0] === '.' && typeof init[1] === 'string' && typeof init[2] === 'string') {
        const mod = recvModOf(init[1])
        if (mod) {
          includeModule(mod)
          const key = `${mod}.${init[2]}`
          if (ctx.core.emit[key] != null) registerMemberAlias(name, key)
        }
      }
    }
  }
}

/** Prepare let/const declaration. */
function prepDecl(op, ...inits) {
  if (inits.some(i => Array.isArray(i) && i[0] === '=' && hasArrayPattern(i[1]) && !(arrayLiteralItems(i[2]) && simpleArrayPatternItems(i[1])))) {
    const stmts = [], names = new Set(), outer = prepState.binding
    for (const i of inits) if (Array.isArray(i) && i[0] === '=' && hasArrayPattern(i[1])) {
      const own = collectParamNames([i[1]])
      stmts.push(['let', ...own], ['=', i[1], i[2]])
      if (op === 'const') for (const n of own) names.add(resolveScope(n))
    } else stmts.push([op, i])
    // (its constants take their values by assignment here, and by no other)
    prepState.binding = outer ? new Set([...outer, ...names]) : names
    try { return prep([';', ...stmts]) } finally { prepState.binding = outer }
  }
  const rest = [], declLoc = ctx.error.loc
  for (const item of inits) {
    // (`let yield;` in sloppy code: the parser's operator with no operand is the name it binds)
    const i = Array.isArray(item) && (item[0] === 'yield' || item[0] === 'await') && item[1] == null ? item[0] : item
    // each declarator is the current position while it lowers (the statement's prep restores the outer one)
    ctx.error.loc = Array.isArray(i) && i.loc != null ? i.loc : declLoc
    if (Array.isArray(i) && i[0] === '()' && typeof i[1] === 'string' && Array.isArray(i[2]) && i[2][0] === '=' && isDestructPattern(i[2][1])) {
      if (rest.length === 0 && inits.length === 1) return [';', [op, i[1]], prep(i[2])]
      err('destructuring assignment after declaration must be a separate statement — e.g. write `let x = f(); ({a, b} = x)` as two statements, not one declarator')
    }

    if (!Array.isArray(i) || i[0] !== '=') {
      let declName = i
      if (prepState.depth === 0 && typeof declName === 'string') {
        if (ctx.module.currentPrefix) {
          declName = `${ctx.module.currentPrefix}$${declName}`
          ctx.scope.chain[i] = declName
        }
        if (ctx.scope.globals.has(declName)) err(`'${declName}' conflicts with a compiler internal — choose a different name`)
        declGlobal(declName, 'f64')
        ctx.scope.userGlobals.add(declName)
      } else if (typeof declName === 'string') {
        // Bare hoisted decl inside a function (var X jzified to `let X` at top
        // of arrow + a later `X = …` assignment). Without registering here, the
        // name is invisible to scope predicates like `isUnresolvableBareIdent`
        // until the assignment runs — which is after any reference to it.
        // Prescan may have pre-registered (and renamed) it — consume that.
        const fnNames = funcLocalNames[funcLocalNames.length - 1]
        if (scopes.length > 0) {
          const top = scopes[scopes.length - 1]
          if (top.has(declName)) declName = top.get(declName)
          else {
            const m = declName.includes(T) ? declName : mintLocal(declName)
            top.set(declName, m)
            declName = m
          }
        }
        if (fnNames) fnNames.add(declName)
      }
      rest.push(declName)
      continue
    }
    let [, name, init] = i
    // A name bound to a builtin (`const M = Math`, `const N = M`, `const P = parseInt`) holds the builtin's key in place
    // of storage: there is no runtime namespace object to box, and `M.sqrt` then resolves through the scope
    // (namespaceModOf) as `Math.sqrt` does.
    const bare = ungroup(init), key = typeof name === 'string' && typeof bare === 'string' ? builtinHeldBy(op, name, bare) : null
    if (key !== null && registerBuiltinAlias(name, key)) continue
    const staticStr = op === 'const' ? staticStringExpr(init) : null
    const staticArr = op === 'const' ? staticStringArrayValues(init) : null
    // A binding of a function literal holds a function in the literal's own
    // body as it does after it: `g.bind(…)`, `g.call(…)` there fold as they do
    // outside (the binding's spelling where its scope has already settled it).
    if (typeof name === 'string' && Array.isArray(init) && init[0] === '=>' && !receives(init[2])) {
      const top = scopes[scopes.length - 1], key = !top ? name : top.has(name) ? top.get(name) : null
      if (key != null) funcValueNames[funcValueNames.length - 1]?.add(key)
    }
    // A destructure of a namespace (`const { sin, PI } = Math`) aliases each member.
    const recv = isDestructPattern(name) ? memberRecvMod(bare) : null
    const aliases = recv ? namespaceMemberAliases(name, recv) : null
    if (aliases) {
      // A written target needs storage: declare each member on its own, and
      // the plain declaration settles alias or variable per name.
      if (aliases.some(([target]) => bindingWritten(target))) {
        const split = prepDecl(op, ...aliases.map(([target, key]) =>
          ['=', target, ['.', bare, key.slice(key.indexOf('.') + 1)]]))
        if (split) rest.push(...split.slice(1))
        continue
      }
      for (const [target, key] of aliases) {
        if (registerBuiltinAlias(target, key)) continue
        // Exported CONSTANT member (export let { PI } = Math): real storage,
        // mirroring the normal decl path's depth-0 prefix/chain wiring; the
        // init assignment rides `rest` into module init like any destructure.
        declareGlobal(target)
        let declName = target
        if (prepState.depth === 0 && ctx.module.currentPrefix) {
          declName = `${ctx.module.currentPrefix}$${target}`
          ctx.scope.chain[target] = declName
        }
        rest.push(['=', declName, key])
        recordGlobalRep(declName, key)
      }
      continue
    }
    const normed = prep(init)

    // `let/const name = NS.member` (`let sin = Math.sin`) — prep's `.` handler
    // already resolved this to the flat dotted emit key; alias `name` to it
    // (see registerBuiltinAlias) instead of declaring a real global/local that
    // would box the builtin as a first-class value on every reference.
    if (!isDestructPattern(name) && typeof name === 'string') {
      const memberKey = builtinMemberKey(normed)
      if (memberKey && registerMemberAlias(name, memberKey)) continue
      // `const g = f`, `f` a function the module holds (a name, or a member of
      // an imported namespace, `vec4.normalize`) and `g` never written: `g`
      // reads as `f` where it is declared (scope.js bindTo), so
      // a call through it is a direct call and a value use of it is the
      // function itself; an export of it re-exports the function, as
      // `export { f as g }` would. A stored closure pointer made every such
      // call an indirect one. Module level only: a function's own alias of a
      // function is a closure value its scope already handles.
      // A `const` only: a hoisted function prepped before a `let` alias reads
      // the name as a variable, and the variable then needs its storage. So does
      // a `const` such a function read (a function declaration stands above the
      // module's statements, its body prepared first: `ctx.scope.early`): it
      // keeps its storage and is no alias.
      if (op === 'const' && prepState.depth === 0 && typeof normed === 'string' && normed !== name && hasFunc(normed) && !ctx.scope.early.has(name)) {
        if (name in ctx.funcs.exports) ctx.funcs.exports[name] = normed
        bindTo(name, normed); continue
      }
    }

    if (isDestructPattern(name)) {
      // Register each binding both as a module global (depth 0) and in the
      // current arrow's local scope (depth ≠ 0). Without the local registration
      // the name is invisible to `isUnresolvableBareIdent`, so a later
      // `typeof x` would mis-fold to 'undefined' (spec §13.5.3) before emit ever
      // sees the binding — see the bare-hoisted-decl branch above for the same fix.
      const fnNames = funcLocalNames[funcLocalNames.length - 1]
      // Shadow rename for destructure targets (depth ≠ 0): consume the prescan
      // mapping (or decide traversal-time for synthetic patterns), then rewrite
      // the pattern's VALUE-side idents so expandDestruct binds the renamed
      // locals (`{ let x; { let {x} = o; … } }` bound the OUTER x before).
      const patRenames = new Map()
      for (const n of bindingNames(name)) {
        let declName = n
        if (prepState.depth !== 0 && typeof n === 'string' && scopes.length > 0) {
          const top = scopes[scopes.length - 1]
          if (top.has(n)) declName = top.get(n)
          else if (!n.includes(T)) {
            declName = mintLocal(n)
            top.set(n, declName)
          } else if (isDeclared(n) || fnNames?.has(n)) {
            declName = `${n}${T}${freshPrepareId()}`
            top.set(n, declName)
          } else top.set(n, n)
          if (declName !== n) patRenames.set(n, declName)
        }
        // A depth-0 target in a bundled module takes the module prefix like a
        // plain declaration, so two modules destructuring the same name keep
        // distinct globals.
        if (prepState.depth === 0 && ctx.module.currentPrefix && typeof n === 'string') {
          declName = `${ctx.module.currentPrefix}$${n}`
          ctx.scope.chain[n] = declName
          patRenames.set(n, declName)
        }
        declareGlobal(declName)
        // Destructure targets hold source-prop values of unknown shape — census
        // as non-literal binding sites (raw + module-prefixed key for depth-0
        // globals; whichever spelling later consumers resolve through is barred).
        censusUnknownInitDecl(declName)
        if (prepState.depth === 0 && ctx.module.currentPrefix && typeof n === 'string') censusUnknownInitDecl(n)
        if (prepState.depth !== 0 && typeof declName === 'string' && fnNames) fnNames.add(declName)
      }
      if (patRenames.size) name = substPattern(name, patRenames)
      name = prepPatternKeys(name)
      // A bare-identifier source needs no temp: reads are idempotent and
      // side-effect-free, so we destructure straight off it. This keeps each
      // element's static type tag (e.g. `let [, x] = strs` resolves `x` to the
      // same STRING that `strs[1]` would) — a copy temp drops the array's
      // element-type shape and `typeof x` would degrade to 'undefined'.
      if (typeof normed === 'string' && name[0] !== '{}') {
        expandDestruct(name, normed, rest)
        continue
      }
      const tmp = `${T}d${freshPrepareId()}`
      holds(tmp, normed)
      declareGlobal(tmp, false)
      rest.push(['=', tmp, normed])
      // Propagate schema to temp so rest destructuring can resolve it
      if (Array.isArray(normed) && normed[0] === '{}') {
        const p = normed.slice(1).filter(p => Array.isArray(p) && p[0] === ':').map(p => p[1])
        if (p.length) ctx.schema.vars.set(tmp, ctx.schema.register(p))
      }
      expandDestruct(name, tmp, rest, null, inlineArrayLen(normed))
      continue
    }

    if (!defFunc(name, normed)) {
      let declName = name
      // Block scope: the block's own decls are pre-registered (with their
      // rename decision) by prescanBlockDecls at scope entry — consume that
      // mapping. Synthetic decls minted mid-prep (do-flags, loop temps) miss
      // the prescan and keep the traversal-time rule: rename if shadowing an
      // outer declaration OR if a sibling block already declared this name
      // (sibling blocks both lower to the same WASM local; see funcLocalNames).
      const fnNames = funcLocalNames[funcLocalNames.length - 1]
      if (typeof name === 'string' && scopes.length > 0) {
        const top = scopes[scopes.length - 1]
        if (top.has(name)) declName = top.get(name)
        else if (prepState.depth !== 0 && !name.includes(T)) {
          declName = mintLocal(name)
          top.set(name, declName)
        } else if (prepState.depth !== 0 && (isDeclared(name) || fnNames?.has(name))) {
          declName = `${name}${T}${freshPrepareId()}`
          top.set(name, declName)
        } else top.set(name, name)
      }
      if (typeof declName === 'string' && fnNames) fnNames.add(declName)
      // A nested arrow stays a closure value (defFunc only lifts depth-0). Record
      // the binding so `.caller`/`.callee` on it reads as prohibited introspection.
      // (not of one that reads its receiver: its `call` and `apply` hand it one)
      if (typeof declName === 'string' && Array.isArray(normed) && normed[0] === '=>' && !receives(normed[2]))
        funcValueNames[funcValueNames.length - 1]?.add(declName)
      // promiseRecvNames/withResolversRecvNames (see their own declaration,
      // above) — a name bound DIRECTLY to jz's own Promise-runtime helper
      // calls. Checked structurally on the ALREADY-jzify-canonicalized RHS
      // (`new Promise(fn)` → __p_exec(fn), `Promise.withResolvers()` →
      // __p_withResolvers()), not the pre-transform source spelling.
      if (typeof declName === 'string' && Array.isArray(normed) && normed[0] === '()') {
        if (normed[1] === ctx.scope.chain.__p_exec) promiseRecvNames.add(declName)
        else if (normed[1] === ctx.scope.chain.__p_withResolvers) withResolversRecvNames.add(declName)
      }
      // The mutation census (indexed/.length/mutating-method anywhere, raw
      // names) gates every ARRAY-fact bind: execution can reach the mutation
      // before a later fold site regardless of textual order (hoisted function
      // bodies, call-before-decl), so eligibility is program-wide, not
      // positional. String facts stay — no such op mutates a string.
      const arrEligible = staticArr && !mutatedArrayNames.has(name) ? staticArr : null
      if (op === 'const') bindStaticConst(declName, staticStr, arrEligible)
      // Local const: record the (post-rename) name for the assignment guard —
      // isConst covers only module scope, so `const c = 2; c = 3` inside a
      // function used to compile and mutate silently.
      if (op === 'const' && typeof declName === 'string' && scopes.length)
        (staticConstScopes[staticConstScopes.length - 1][STATIC_CONSTS] ||= new Set()).add(declName)
      // Track const for reassignment checks — only module-scope consts (depth 0)
      if (typeof declName === 'string' && prepState.depth === 0) {
        if (ctx.module.currentPrefix) {
          declName = `${ctx.module.currentPrefix}$${declName}`
          ctx.scope.chain[name] = declName
        }
        if (op === 'const') bindStaticGlobal(declName, staticStr, arrEligible)
        if (op === 'const') {
          if (!ctx.scope.consts) ctx.scope.consts = new Set()
          ctx.scope.consts.add(declName)
          if (staticStr != null) (ctx.scope.constStrs ||= new Map()).set(declName, staticStr)
          const strs = arrEligible || (!mutatedArrayNames.has(name) && stringArrayValues(normed))
          if (strs) (ctx.scope.shapeStrArrays ||= new Map()).set(declName, strs)
          // Module-const object literal: register each STATIC-KEY scalar
          // field's folded VALUE so `TABLE.KEY` participates in staticValue's
          // const-fold — the missing member-read arm that left
          // `{[KIND.BARE]: …}` computed keys "truly dynamic" and forced the
          // whole literal onto the dict path. Same const-table idiom (and
          // envelope) as constStrs/constInts one line up, one level deeper.
          if (Array.isArray(normed) && normed[0] === '{}') {
            const raw = normed.length === 2 && Array.isArray(normed[1]) && normed[1][0] === ',' ? normed[1].slice(1) : normed.slice(1)
            let fields = null
            for (const p of raw) {
              if (!Array.isArray(p) || p[0] !== ':' || typeof p[1] !== 'string') continue
              const v = staticValue(p[2])
              if (v === NO_VALUE || (typeof v !== 'number' && typeof v !== 'string' && typeof v !== 'boolean')) continue
              ;(fields ||= new Map()).set(p[1], v)
            }
            if (fields) (ctx.scope.constObjFields ||= new Map()).set(declName, fields)
          }
        } else if (op === 'let' && ctx.scope.consts?.has(declName)) {
          ctx.scope.consts.delete(declName)
          ctx.scope.constStrs?.delete(declName)
          ctx.scope.shapeStrArrays?.delete(declName)
        }
        // Effectively-const string literals: shape inference for `let SRC = '{...}'`
        // patterns (bench convention to defeat compile-time JSON.parse fold without
        // losing schema knowledge). Recorded on init; post-prep scan removes any
        // entry whose name is later assigned to. A name the module assigns anywhere
        // is never recorded: a template or a concatenation read in a function body
        // folds while the walk is on, ahead of that scan (`let X = 'ab'` assigned
        // 'cdef' read as 'ab' in a template's `${X}`).
        if (Array.isArray(normed) && normed[0] === 'str' && typeof normed[1] === 'string' && !prepState.reassignedTopLevel?.has(name))
          (ctx.scope.shapeStrs ||= new Map()).set(declName, normed[1])
        recordGlobalRep(declName, normed)
      }
      // Track object schemas (after prefix so schema is keyed to final name)
      if (typeof declName === 'string' && Array.isArray(normed) && normed[0] === '{}' && normed.length > 1) {
        const sid = objLiteralSid(normed)
        if (sid != null) bindSchema(declName, sid)
        else censusUnknownInitDecl(declName)
      } else if (typeof declName === 'string' && Array.isArray(normed) && normed[0] === '()' &&
                 typeof normed[1] === 'string' && ERR_CLASS_SET.has(normed[1]) && ctx.schema.errorSid) {
        // `let e = new X(...)`/`X(...)` (one of the 7 built-in Error classes) —
        // bind e's schemaId to that class's minted sid the same way an object
        // LITERAL declaration binds one above. Without this, a bound Error
        // variable's schema is invisible to every consumer that resolves a
        // NAME's schema rather than re-inspecting its init expression —
        // instanceof's tier-2 fold and module/object.js's spread/Object.assign
        // source-schema check both only ever see the literal-call-shaped case.
        // (one whose options only the run reads is of either layout, with a cause or without)
        const caused = errorCause(normed)
        if (caused !== null) bindSchema(declName, ctx.schema.errorSid(normed[1], caused))
        else censusUnknownInitDecl(declName)
      }
      // Any other initializer: no shape claim. An empty `{}` is still the
      // name's own mint (its layout is decided later: a dictionary, a box,
      // the merged schema the literal adopts at construction), not a foreign
      // object — censusUnknownInitDecl's `ownLiteral`.
      else censusUnknownInitDecl(declName, Array.isArray(normed) && normed[0] === '{}' && normed.length === 1)
      // Module-scope variable → WASM global (mark as user-declared).
      if (prepState.depth === 0 && typeof declName === 'string') {
        if (ctx.scope.globals.has(declName)) err(`'${declName}' conflicts with a compiler internal — choose a different name`)
        declGlobal(declName, 'f64')
        ctx.scope.userGlobals.add(declName)
      }
      rest.push(['=', declName, normed])
    }
  }
  // A pattern's coercibility test (expandDestruct) is a statement between
  // its declarators: the declaration splits around it.
  const isTest = (d) => Array.isArray(d) && d[0] === 'if'
  if (rest.some(isTest)) {
    const stmts = []
    for (const d of rest) {
      if (isTest(d)) stmts.push(d)
      else if (stmts.at(-1)?.[0] === op) stmts.at(-1).push(d)
      else stmts.push([op, d])
    }
    return [';', ...stmts]
  }
  return rest.length ? [op, ...rest] : null
}

// String-callee constructor / named-builtin folds: `Array(n)` and the `CTORS`
// set redirect to the `new` handler; `BigInt64Array`/`BigUint64Array` build a
// direct module call. `includeForNamedCall` is probed for every string callee
// — that probe is also how a module-backed builtin gets its modules included.
// Returns the replacement IR, or `undefined` for an ordinary call.
function dispatchConstructorCall(callee, args) {
  if (typeof callee !== 'string') return undefined
  // A user binding named like a constructor (`let Map = …`, `let Array = …`)
  // shadows the builtin — don't lower `Map(x)` to `new.Map`.
  if (shadowsBuiltin(callee)) return undefined
  if (callee === 'Array') {
    const callArgs = handlerArgs(args)
    const literal = prepareArrayConstructor(callArgs)
    if (literal !== undefined) return literal
    return handlers['new'](['()', callee, callArgs[0]])
  }
  if (CTORS.includes(callee)) return handlers['new'](['()', callee, ...args])
  if (includeForNamedCall(callee) && (callee === 'BigInt64Array' || callee === 'BigUint64Array'))
    return ['()', callee, ...args.filter(a => a != null).map(prep)]
  return undefined
}

// `f.call/apply` on a PROVEN function binding lowers statically: jz
// named functions and lexical arrows cannot observe their call receiver, so
// the thisArg is dead weight — kept only for its side effects via a comma
// sequence. Anything not provably a function keeps the runtime path (a user
// object may legitimately carry its own `call` property). Previously these
// silently returned undefined. `f.bind` takes the runtime bound function
// (module/function.js `__bound`) whatever f is: an arrow forwarding to f has
// a `length` of its own, and a rest one builds an array per call.
// `Ctor.prototype.m.call(recv, …)` (the array-like borrow idiom) is a static
// method call on the receiver: a typed constructor's method on its own kind,
// or an Array method applied to a copy (`Array.prototype.slice.call(typed)`
// returns a plain array, so the receiver copies through Array.from first).
// A method that writes its array would write the copy: it is the method on the
// receiver itself, which is an array or the call throws. `apply`'s list is a spread.
// A primitive's prototype method borrowed onto a value of its kind (`Number.prototype.toString.call( n, 16 )`,
// `String.prototype.slice.call( s, 1 )`, `Boolean.prototype.toString.call( b )`) is the method on the receiver.
const PRIMITIVE_CTORS = new Set(['String', 'Number', 'Boolean'])
const BORROW_CTORS = new Set(['Array', ...TYPED_ELEM_NAMES, ...PRIMITIVE_CTORS])
const ARRAY_COPY_SAFE = new Set(['slice', 'map', 'filter', 'join', 'indexOf', 'lastIndexOf', 'includes',
  'reduce', 'reduceRight', 'forEach', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'concat', 'at', 'flat', 'flatMap', 'entries', 'keys', 'values', 'toString'])
const ARRAY_WRITERS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'])
function foldPrototypeBorrow(callee, args) {
  if (!Array.isArray(callee) || callee[0] !== '.' || callee[2] !== 'call' && callee[2] !== 'apply') return undefined
  const method = callee[1]
  if (!Array.isArray(method) || method[0] !== '.' || typeof method[2] !== 'string') return undefined
  const proto = method[1]
  if (!Array.isArray(proto) || proto[0] !== '.' || proto[2] !== 'prototype' || typeof proto[1] !== 'string') return undefined
  const ctor = proto[1]
  if (!BORROW_CTORS.has(ctor) || shadowsBuiltin(ctor) || (scopes.length && isDeclared(ctor))) return undefined
  const [recv, ...given] = handlerArgs(args)
  if (recv == null || isSpread(recv) || callee[2] === 'apply' && (given.length > 1 || isSpread(given[0]))) return undefined
  const rest = callee[2] === 'apply' ? given.map(list => ['...', list]) : given
  if (PRIMITIVE_CTORS.has(ctor)) includeForGenericMethod(method[2])
  let base = recv
  // (an array's text is its `join`, by whatever name of its own: ECMA-262 23.1.3.36, 23.2.3.31)
  if (method[2] === 'toString' && TYPED_ELEM_NAMES.includes(ctor)) return prep(['()', ['.', base, 'join'], null])
  if (ctor === 'Array') {
    if (ARRAY_COPY_SAFE.has(method[2])) base = ['()', ['.', 'Array', 'from'], recv]
    // (named: read twice)
    else if (ARRAY_WRITERS.has(method[2]) && typeof recv === 'string') base = ['?', ['()', ['.', 'Array', 'isArray'], recv], recv, [, undefined]]
    else return undefined
  }
  // (the builtin's own, whatever the receiver holds under the name: src/member-uses.js settleBorrowed)
  if (!PRIMITIVE_CTORS.has(ctor) && !(ctor === 'Array' && ARRAY_COPY_SAFE.has(method[2]))) { ctx.transform.borrows = true; base = ['()', BUILTIN_MEMBER, base] }
  return prep(['()', ['.', base, method[2]], rest.length === 0 ? null : rest.length === 1 ? rest[0] : [',', ...rest]])
}
// A builtin's method lent to the value it is read from (`list.push.apply( list, items )`) is its call: a builtin's
// method is no value here, and the member called is the one read. `apply`'s missing list is no arguments.
const LENDING = new Set([...ARRAY_METHODS, ...TYPED_MEMBERS, ...MAP_METHODS, ...SET_METHODS, ...PROTO_NAMES[K.STRING]])
const isPath = (n) => typeof n === 'string' || Array.isArray(n) && n[0] === '.' && typeof n[2] === 'string' && isPath(n[1])
const madeList = (n) => n === 'arguments' || Array.isArray(n) && (n[0] === '[]' && n.length <= 2 || n[0] === '()' && Array.isArray(n[1]) && n[1][0] === '.' && n[1][1] === 'Array')
function foldOwnBorrow(callee, args) {
  if (!Array.isArray(callee) || callee[0] !== '.' || callee[2] !== 'call' && callee[2] !== 'apply') return undefined
  const method = callee[1]
  if (!Array.isArray(method) || method[0] !== '.' || !LENDING.has(method[2]) || !isPath(method[1])) return undefined
  const [recv, ...given] = handlerArgs(args)
  if (!isPath(recv) || !nodeEqual(recv, method[1]) || callee[2] === 'apply' && (given.length > 1 || isSpread(given[0]))) return undefined
  const list = callee[2] === 'call' ? given : given.map(l => ['...', madeList(l) ? l : ['??', l, ['[]', null]]])
  return prep(['()', method, list.length === 0 ? null : list.length === 1 ? list[0] : [',', ...list]])
}
// The builtins whose static functions read no receiver: `String.fromCharCode.apply(null, codes)` and
// `Math.max.call(null, a, b)` are the functions' own calls. (`Array.from` and `Array.of` make what
// their receiver constructs, and a promise's statics resolve through theirs: not these.)
const RECEIVERLESS = new Set(['Math', 'JSON', 'Number', 'String', 'Object', 'Date'])
const receiverless = (f) => Array.isArray(f) && f[0] === '.' && typeof f[1] === 'string' && typeof f[2] === 'string' &&
  (RECEIVERLESS.has(f[1]) || f[1] === 'Array' && f[2] === 'isArray') && !(scopes.length && isDeclared(f[1]))
function foldFnCallApply(callee, args) {
  if (!Array.isArray(callee) || callee[0] !== '.') return undefined
  let [, name, meth] = callee
  if (meth !== 'call' && meth !== 'apply') return undefined
  if (typeof name !== 'string') { if (!receiverless(name)) return undefined }
  // (the module gives some value a `call` of its own: the call's place asks the function's)
  else if (prepState.reassignedTopLevel?.has('.' + meth)) return undefined
  else {
    // funcValueNames holds POST-RENAME keys — resolve the receiver spelling first;
    // an imported function's binding reaches its function through the chain.
    const key = scopes.length && isDeclared(name) ? resolveScope(name) : name
    const fnName = hasFunc(key) ? key : hasFunc(ctx.scope.chain[key]) ? ctx.scope.chain[key] : null
    if (fnName == null && !isFuncValueLocal(key)) return undefined
  }
  const [thisArg, ...rest] = handlerArgs(args)
  // (a receiver, or `apply`'s list, that a spread holds is known where the call runs)
  if (isSpread(thisArg) || meth === 'apply' && isSpread(rest[0])) return undefined
  const trivialThis = thisArg == null || typeof thisArg === 'string' ||
    (Array.isArray(thisArg) && thisArg[0] == null)
  const seq = (node) => trivialThis ? prep(node) : prep([',', thisArg, node])
  const argsSlot = (list) => list.length === 0 ? null : list.length === 1 ? list[0] : [',', ...list]
  if (meth === 'call') return seq(['()', name, argsSlot(rest)])
  if (rest.length > 1) err('`.apply` takes (thisArg, argsArray)')
  // A literal args array expands statically — fixed-arity callees accept it
  // where a runtime spread could not.
  const arr = rest[0]
  if (Array.isArray(arr) && arr[0] === '[]' && arr.length <= 2) {
    const elems = arr.length === 1 ? [] : (Array.isArray(arr[1]) && arr[1][0] === ',') ? arr[1].slice(1) : [arr[1]]
    if (!elems.some(isSpread)) return seq(['()', name, argsSlot(elems)])
  }
  // (a list that is null or undefined is no argument at all)
  return seq(['()', name, rest.length ? ['...', Array.isArray(arr) && arr[0] === '[]' && arr.length <= 2 ? arr : ['??', arr, ['[]', null]]] : null])
}
function foldJsonReviver(callee, args) {
  const isParse = callee === 'JSON.parse' ||
    (Array.isArray(callee) && callee[0] === '.' && callee[1] === 'JSON' && callee[2] === 'parse')
  if (!isParse) return undefined
  const list = handlerArgs(args)
  if (list.length < 2 || list[1] == null) return undefined
  // A literal null/undefined reviver is spec-ignored — keep the plain parse
  // (the walk would otherwise closure-call a nullish value at runtime).
  if (Array.isArray(list[1]) && list[1][0] == null && list[1][1] == null) return undefined
  if (!ctx.transform.parse) err('JSON.parse with a reviver needs the jz pipeline (ctx.transform.parse)')
  jsonReviveTemplate ??= ctx.transform.parse(`((s, r) => {
    let walk
    walk = (val) => {
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) val[i] = r(String(i), walk(val[i]))
      } else if (val !== null && typeof val === 'object') {
        let ks = Object.keys(val)
        for (let i = 0; i < ks.length; i++) { let k = ks[i]; val[k] = r(k, walk(val[k])) }
      }
      return val
    }
    return r("", walk(JSON.parse(s)))
  })`, 'jz', null)
  // Fresh structural copy per site — prep mutates/renames in place.
  // (cloneNode, not structuredClone: the self-compile kernel compiles this file
  // and structuredClone is not a jz builtin.)
  const iife = cloneNode(jsonReviveTemplate)
  const arrow = Array.isArray(iife) && iife[0] === '()' && iife.length === 2 ? iife[1] : iife
  return prep(['()', arrow, [',', list[0], list[1]]])
}

// `JSON.parse(src, reviver)` — the reviver argument was silently DROPPED
// (module/json.js parses single-arg). Lower the two-arg form to an inline
// IIFE that parses, then walks the result bottom-up applying the reviver
// (ES §25.5.1 InternalizeJSONProperty). One divergence, documented: a
// reviver returning undefined ASSIGNS undefined instead of deleting the
// property (jz fixed-shape objects delete only dictionary keys).
let jsonReviveTemplate = null

// A constant computed method name has the same call reference as dot syntax.
function normalizeMethodCallee(node) {
  if (!Array.isArray(node) || node[0] !== '[]') return node
  const key = staticStringExpr(node[2])
  if (key == null) return node
  includeForProperty(key)
  return ['.', node[1], key]
}

/** `ns?.member` of a name the compiler resolves where it is used is `ns.member`: a
 *  builtin namespace (`Math?.max(a, b)`), a function its module serves on this target
 *  (`process?.exit(1)` under WASI). The name is always there, and jz holds no object
 *  for it to test. */
const servedCallee = (obj, prop) => typeof obj === 'string' && typeof prop === 'string' && !shadowsBuiltin(obj) &&
  includeForNamedCall(`${obj}.${prop}`) && ctx.core.emit[`${obj}.${prop}`] !== undefined
const staticMember = (obj, prop) => typeof obj === 'string' && typeof prop === 'string' && !shadowsBuiltin(obj) &&
  (namespaceModOf(obj) != null || servedCallee(obj, prop))

/** What a prepared expression evaluates first, held in locals of its own, then the expression. */
const withHeld = (held, build) => { if (!held.length) return build(); const decl = prep(['let', ...held]); return [',', decl, build()] }
// What conditionals.js asks of the program. `there`: what an optional link always finds, a namespace's member, a
// function its module serves (`process.exit?.(1)`), a function of the program.
const programFunc = (name) => !(scopes.length && isDeclared(name)) && (prepState.functions.has(name) || hasFunc(ctx.scope.chain[name] ?? name))
const PLACES = {
  there: (base, link) => typeof base === 'string'
    ? programFunc(base) || link[0] !== '?.()' && staticMember(base, link[0] === '?.' ? link[2] : staticStringExpr(link[2]))
    : link[0] === '?.()' && Array.isArray(base) && base[0] === '.' && (servedCallee(base[1], base[2]) || isTargetFnRecv(base)),
  keyOf: (member) => member[0] === '.' ? member[2] : staticStringExpr(member[2]),
  builtin: (name) => { includeForProperty(name); return anyMethod(name) },
  accessor: (name) => ctx.transform.accessorNames?.has(name) === true || ctx.transform.literalAccessorNames?.has(name) === true || ctx.transform.jzify?.definesAccessors?.() === true,
  // a call, a write, a getter the program names
  runsCode: (e) => some(e, (n) => n[0] === '()' && n.length > 2 || n[0] === '?.()' || n[0] === 'new' || n[0] === 'delete' || MUTATE_OPS.has(n[0]) ||
    isMemberRef(n) && PLACES.accessor(PLACES.keyOf(n))),
  host: (recv) => ctx.transform.targetProfile.envImports && !(typeof recv === 'string' && programFunc(recv)),
}
/** A step of a name, or of a member as the store of its own sum. A postfix one stays apart from source arithmetic: its
 *  value is ToNumeric's old one, a value whose float increment rounds included. */
const step = (op, by, a, post) => {
  const { held, target } = steppedTarget(a, PLACES)
  return withHeld(held, () => {
    const n = prep(target), next = isMemberRef(n) ? ['=', n, [by, n]] : [op, n]
    return post !== undefined ? ['postfix', next] : next
  })
}
/** The prepared conditional of an optional chain (conditionals.js). `cut`: what stands where a link cuts it;
 *  `past`: what the chain past the link is evaluated for. */
function prepChain(node, cut = () => [, undefined], past = (rest) => rest) {
  const { held, cut: test, rest } = chainParts(node, PLACES)
  return withHeld(held, () => test === undefined ? prep(past(rest)) : ['?:', prep(test), cut(), prep(past(rest))])
}

function resolveCallee(callee, args) {
  if (typeof callee === 'string') {
    const local = scopes.length && isDeclared(callee)
    // `bound`: what the module bound the name to; `resolved` falls back to the module serving the builtin
    const bound = local ? null : ctx.scope.chain[callee], resolved = local ? null : scopeKey(callee)
    if (local) {
      includeForCallableValue()
      return scopedRead(callee)
    }
    if (resolved?.includes('.')) return sourceBuiltin(resolved)
    if (bound && hasFunc(bound)) return bound
    // A function of the target held in a name the program declared, through any names
    // (`var Sym = Symbol; var ctor = Sym; ctor('a')`, `var P = parseInt`): the call the
    // target names. A seed (`RangeError` → `Error`, the module that serves it) is the
    // target's own, called as written.
    const held = bound && heldName(bound)
    if (held && held !== callee && namesTargetFn(held)) return held
    // Chain-resolved VALUE GLOBAL — a default-imported factory product
    // (`export default make(...)` → module global `__dep$default`;
    // `import thing …; thing(x)` must closure-call that global, not fall
    // through to the bare unresolvable name).
    if (bound && (ctx.scope.globals.has(bound) || ctx.scope.userGlobals?.has?.(bound))) {
      includeForCallableValue()
      return bound
    }
    // the module that serves a builtin (`parseFloat` → number) or that a name holds: brought in
    const mod = modOf(resolved)
    if (mod) {
      if (hasModule(mod)) includeModule(mod)
      return callee
    }
    if (resolved) {
      // (an alias the declaration scan bound to a function its own statement has not lifted
      // yet, `const g = () => …; const A = g` called in a function declared beside them: the
      // name is called as a variable here, an early read as below)
      if (resolved !== callee) { ctx.scope.early.add(callee); if (prepState.depth > 0) includeForCallableValue() }
      return callee
    }
    // the host's global function, called with no receiver
    if (!resolved && !INTRINSIC_CALLEES.has(callee) && !hasFunc(callee) && hostFree(callee)) { includeForCallableValue(); return hostGlobalNode(callee) }
    if (callee.startsWith('__host_') && INTRINSIC_CALLEES.has(callee)) { includeModule('web'); if (callee === '__host_new') includeForArrayLiteral() }
    if (prepState.depth > 0 && !resolved && !INTRINSIC_CALLEES.has(callee) && !ctx.funcs.exports[callee] && !ctx.module.imports.some(i => i[3]?.[1] === `$${callee}`))
      includeForCallableValue()
    // (a name the module may declare further on, called as a variable here: prepNode's early reads)
    if (!resolved && !hasFunc(callee)) ctx.scope.early.add(callee)
    return sourceBuiltin(callee)
  }
  if (Array.isArray(callee) && callee[0] === '.') {
    const [, obj, prop] = callee
    // A user binding named like a builtin namespace (`let Math = {…}`) shadows
    // it — resolve `Math.max(…)` as a method call on the local value, not the
    // builtin named-call. (Property reads route through the `.` handler's own
    // shadow check.)
    if (shadowsBuiltin(obj)) return prep(callee)
    // SIMD intrinsic namespaces resolve members directly to their emit key, ahead of
    // generic-method dispatch — they're pure namespaces (never runtime values), and
    // names like `f32x4.add` must not be mistaken for the generic `.add` (Set/Map).
    if (typeof obj === 'string' && typeof prop === 'string' && SIMD_NS.has(obj) && !(scopes.length && isDeclared(obj)) && !ctx.scope.userGlobals?.has?.(obj)) {
      includeModule(obj); return `${obj}.${prop}`
    }
    const key = typeof obj === 'string' && typeof prop === 'string' ? `${obj}.${prop}` : null
    if (key && hasHostImport(obj, prop)) {
      const spec = ctx.module.hostImports[obj][prop]
      return addHostImport(obj, prop, null, spec)
    }
    // (a name its module serves on this target: `process.exit` is WASI's, and a JS host's own `process` otherwise)
    if (key && includeForNamedCall(key) && ctx.core.emit[key] !== undefined) return sourceBuiltin(key)
    if (includeForGenericMethod(prop)) return prep(callee)
    const mod = namespaceModOf(obj)
    if (mod) {
      includeModule(mod)
      const host = !includeForNamedCall(mod + '.' + prop) && hostNamespaceMember(mod, prop)
      return host ? prep(host) : sourceBuiltin(mod + '.' + prop)
    }
    return prep(callee)
  }
  includeForCallableValue()
  return normalizeMethodCallee(prep(callee))
}

// A parameter every read of which an assignment in the body precedes never
// shows what a caller passed (`(a, b) => a && (b = expr(p)) && [op, a, b]`,
// `(a, p, cc, fn) => (fn = lookup[cc]) && fn(a, p)`): the body declares it
// (summary/definite.js gives a bare declaration the kind of what is assigned),
// and a placeholder takes its position, so the function's length and the
// parameters after it stay where they were. A parameter a default reads, or
// one a read can find unassigned, keeps its argument.
function localizeDeadParams(params, body, fnScope) {
  const names = []
  for (const p of params) if (typeof p === 'string' && refsName(body, p, REFS_THROUGH_ARROWS) &&
    !params.some(q => Array.isArray(q) && q[0] === '=' && refsName(q[2], p, REFS_THROUGH_ARROWS))) names.push(p)
  if (!names.length) return body
  const assigned = definitelyAssigned([';', ['let', ...names], body])
  const dead = names.filter(n => assigned.has(n))
  if (!dead.length) return body
  for (const n of dead) {
    const tmp = `${T}p${freshPrepareId()}`
    fnScope.set(tmp, tmp)
    params[params.indexOf(n)] = tmp
  }
  const decl = ['let', ...dead]
  return withLoc(['{}', [';', decl, ...(isBlockBody(body) ? body[1]?.slice(1) ?? [] : [['return', body]])]], body)
}

/** Whether a function's body reads what its call is made on (jzify/classes.js methodValue binds it first). */
const receives = (body) => some(body, n => n[0] === 'this')

function defFunc(name, node) {
  if (!Array.isArray(node) || node[0] !== '=>') return false
  // Only extract top-level functions, not nested (closures stay as values)
  if (prepState.depth > 0) return false
  // A reassigned binding must stay a mutable closure-valued global — lifting it
  // into a fixed named function froze callers onto the first value (see
  // reassignedTopLevel). 'default' can't be reassigned (export default).
  if (name !== 'default' && prepState.reassignedTopLevel?.has(name)) return false
  let [, rawParams, body] = node
  // (one that reads its receiver is a closure: only a closure's call carries one)
  if (receives(body)) return false
  const raw = extractParams(rawParams)

  // Extract param names and defaults via shared classifier.
  // Destructured params desugar to fresh tmp + let-binding prefix in body.
  const params = [], defaults = {}, hasRest = [], bodyPrefix = []
  // Param binding census happens in the '=>' handler (defFunc's node arrives
  // PREPPED — these same params were already censused under their arrow's
  // owner id; censusing again here would double-count every param into a bar).
  for (const r of raw) {
    const c = classifyParam(r)
    if (c[PARAM_KIND] === 'rest') { hasRest.push(c[PARAM_NAME]); params.push({ name: c[PARAM_NAME], type: 'f64', rest: true }) }
    else if (c[PARAM_KIND] === 'plain') params.push({ name: c[PARAM_NAME], type: 'f64' })
    else if (c[PARAM_KIND] === 'default') {
      params.push({ name: c[PARAM_NAME], type: 'f64' })
      // defFunc's node arrives PREPPED (every caller passes prep(rhs); the body is
      // consumed as-is below) — so the default value is prepped too. Re-prepping it
      // here double-lowered an arrow default's body: its prepared 5-ary 'for' nodes
      // re-entered the 2-ary 'for' handler, shifting init/cond/step into the wrong
      // slots (surfaced by subscript 10.5.0's dispatch(ops, tail, fn = (…) => {for…}) ).
      const defVal = c[PARAM_DEFAULT]
      defaults[c[PARAM_NAME]] = defVal
      // A default OBJECT LITERAL must NOT bind the param's schema: the default
      // shape holds only on the OMITTED-argument arm — a caller supplying a
      // differently-ordered object made `o.x` read the default's slot (6→9
      // miscompile, every tier). The param's value is supplied-shape ∪
      // default-shape; fixed-slot resolution needs call-evidence channels
      // (paramReps / speculation), never this unconditional install. The
      // param stays censused unknown by the '=>' handler.
    } else {
      const tmp = `${T}p${freshPrepareId()}`
      params.push({ name: tmp, type: 'f64' })
      if (c[PARAM_KIND] === 'destruct-default') defaults[tmp] = c[PARAM_DEFAULT]   // prepped (see 'default' above)
      bodyPrefix.push(['let', ['=', c[PARAM_PATTERN], tmp]])
    }
  }

  // Prepend destructuring to body (body is already prepped, so prefix needs prep too)
  if (bodyPrefix.length) {
    const preppedPrefix = bodyPrefix.map(prep).filter(x => x != null), written = body
    if (Array.isArray(body) && body[0] === '{}' && Array.isArray(body[1]) && body[1][0] === ';')
      body = ['{}', [';', ...preppedPrefix, ...body[1].slice(1)]]
    else if (Array.isArray(body) && body[0] === '{}')
      body = ['{}', [';', ...preppedPrefix, body[1]]]
    else
      body = ['{}', [';', ...preppedPrefix, ['return', body]]]
    withLoc(body, written)
  }

  const sig = { params, results: detectResults(body) }
  const hasDefaults = Object.keys(defaults).length > 0
  // Only main-module top-level exports become wasm-boundary exports.
  // Sub-module `export let X` is just a re-importable symbol — staying internal
  // unlocks treeshake + type specialization once main stops referencing it.
  const exported = !!ctx.funcs.exports[name] && ctx.module.moduleStack.length === 0
  if (ctx.module.inStd) sig.std = true
  const funcInfo = createFunction(name, body, sig, exported, hasDefaults ? defaults : null, hasRest[0] ?? null)
  if (rawParams?.noProto || node[2]?.noProto) ctx.funcs.noProto.add(name)
  ctx.funcs.list.push(funcInfo)
  ctx.funcs.names.add(name)
  return true
}

/** `local`, a binding of the module or one it imports, exported as `name`. A builtin held under a
 *  name (`const f = Math.sin; export { f }`, `export { sin } from 'math'`) and a number of the host's
 *  have no storage of their own: the export is a constant of the module's that holds it, whose
 *  declaration this returns. */
function exportBinding(name, local) {
  const bound = ctx.scope.chain[local], held = typeof bound === 'string' && bound !== local && !hasFunc(bound) ? heldName(bound) : null
  if (ctx.module.namespaces?.[local]) return exportNamespace(name, ctx.module.namespaces[local])
  const builtin = held != null ? held.includes('.') ? ctx.core.emit[held] !== undefined : namesTargetFn(held) : bound == null && ctx.scope.hostConsts?.[local] !== undefined
  if (builtin) return exportHeld(name, local)
  ctx.funcs.exports[exportName(name)] = bound || local
  return null
}

/** `value` exported as `name`, held by a constant of the module's: its declaration. */
function exportHeld(name, value) {
  const exports = ctx.funcs.exports, key = exportName(name), own = `__ex${freshPrepareId()}`   // (a global: a T-named binding of the module's code is a local of its start)
  exports[own] = true   // an exported alias is given storage (prepDecl)
  const decl = prep(['const', ['=', own, value]])
  exports[key] = typeof exports[own] === 'string' ? exports[own] : own
  delete exports[own]
  return decl
}

/** A module's namespace exported as `name`: a name importers read members of; from the entry, the object it is. */
function exportNamespace(name, members) {
  if (ctx.module.moduleStack.length === 0) return exportHeld(name, namespaceValue(members))
  ctx.funcs.exports[exportName(name)] = members
  return null
}

/** An export of a value binding (`export const K = 'abc'`, `export let n`,
 *  `export default 42`) reads as the binding's current value, as an ES
 *  module's live binding does: a function exported under its name returns
 *  it, crossing the boundary as any result does, and interop reads that
 *  function as an accessor of the exports object (`jz:values`). The host
 *  cannot write the binding, as an importer cannot. Run once the entry
 *  module is prepared, when every export's target is known. */
export function defineValueExports() {
  const getters = new Map()
  for (const name of Object.keys(ctx.funcs.exports)) {
    const val = ctx.funcs.exports[name], target = val === true ? name : val
    // (a numeric host constant re-exported, `import { PI } from 'math'; export { PI }`, is its literal)
    if (typeof target !== 'string' || hasFunc(target) ||
        !ctx.scope.globals.has(target) && ctx.scope.hostConsts?.[target] === undefined) continue
    let getter = getters.get(target)
    if (getter == null) {
      getter = `${T}get$${target}`
      if (!defFunc(getter, prep(['=>', ['()', null], target]))) continue
      ctx.funcs.list[ctx.funcs.list.length - 1].sig.value = target
      getters.set(target, getter)
    }
    ctx.funcs.exports[name] = getter
    ;(ctx.funcs.valueExports ??= new Set()).add(name)
  }
}

// Multi-value threshold: ≤8 elements = tuple (multi-value return), >8 = memory array
const MAX_MULTI = 8

/** Fixed tuple arity, including conditionals whose every arm has that arity. A literal with an
 *  elision is an array with a hole in it, which no lane of values carries: it has none. */
function returnArity(value) {
  if (!Array.isArray(value)) return 1
  if (value[0] === '[' && value.length > 2 && !value.some(e => e == null || Array.isArray(e) && e[0] === '...'))
    return value.length - 1
  if (value[0] === '?:') {
    const n = returnArity(value[2])
    if (n > 1 && n === returnArity(value[3])) return n
  }
  return 1
}

/** Collect return value arities from block AST. */
function collectReturns(node, out) {
  if (!Array.isArray(node)) return
  if (node[0] === 'return') { out.push(returnArity(node[1])); return }
  for (let i = 1; i < node.length; i++) collectReturns(node[i], out)
}

/** Detect return arity from function body. */
function detectResults(body) {
  const arity = returnArity(body)
  if (arity > 1 && arity <= MAX_MULTI) return Array(arity).fill('f64')
  // Falling through produces undefined, which needs the ordinary value ABI.
  if (Array.isArray(body) && body[0] === '{}' && alwaysReturns(body)) {
    const rets = []
    collectReturns(body, rets)
    if (rets.length) {
      const n = rets[0]
      if (n > 1 && n <= MAX_MULTI && rets.every(r => r === n)) return Array(n).fill('f64')
    }
  }
  return ['f64']
}

/** Compile-time bundling: parse + prepare an imported module, collect exports. */
/** Prepare the bundled modules `ast` imports, in source order (the order ES
 *  evaluates them), before the module's own lowering: a class extending an
 *  imported class then finds its base lowered (jzify/classes.js), and each
 *  import statement later only binds. Without jzify the statements bring
 *  their modules in as they come. */
export function prepareImports(ast) {
  openPrepState()
  for (const { spec } of ctx.transform.jzify?.imports?.(ast) ?? []) if (isBundledModule(spec)) prepareModule(spec, bundledSource(spec))
}
/** The parsed graph under `ast`: it and every bundled module its imports
 *  reach (the compiler's own `jz:` modules aside), each parsed once and kept
 *  for prepareModule. A witness that spans the program (jzify.witness) reads
 *  the graph before any module is lowered. */
export function programModuleAsts(ast) {
  const out = [ast], seen = new Set()
  for (let i = 0; i < out.length; i++) {
    const specs = [...(ctx.transform.jzify?.imports?.(out[i]) ?? []).map(({ spec }) => spec), ...ctx.transform.jzify?.dynamicImports?.(out[i]) ?? []]
    for (const spec of specs) {
      if (seen.has(spec) || spec.startsWith('jz:') || !isBundledModule(spec)) continue
      seen.add(spec)
      let m = moduleAstFor(spec)
      if (m === undefined) {
        if (!ctx.transform.parse) continue
        m = parseModule(spec, bundledSource(spec))
        ;(ctx.module.importAsts ??= []).push([spec, m])
      }
      out.push(m)
    }
  }
  return out
}
/** A bundled module's source parsed with its positions placed after the
 *  sources before it (ctx.js addSource), so an error or advisory at any node
 *  the lowering keeps (an inlined body's, a clone's) names this module and its
 *  line. The compiler's own `jz:` modules keep none: a fault inside one names
 *  the program's construct that brought it in. */
const parseModule = (spec, source) => {
  const own = spec.startsWith('jz:')
  let ast = ctx.transform.parse(source, 'jz', own ? null : addSource(spec, source))
  if (ctx.transform.sourceMap) markSource(ast)
  // (a program's module takes the lift the entry takes, front.js: its immediately
  // invoked arrows direct calls, its once-run factories module statements)
  if (!own) ast = liftIIFEs(ast)
  return ast
}
/** The mangled name an import of `name` from an already prepared `spec` binds;
 *  null for a host import, a built-in module, a missing export or a module not
 *  prepared yet (the lowering then declines). */
export function importedBinding(spec, name) {
  if (name == null || hasHostImport(spec, name)) return null
  return ctx.module.resolvedModules.get(spec)?.exports.get(name) ?? null
}

/** The function of `jz:objects` (src/std/objects.js) a call of `Object.defineProperty` or `Object.getOwnPropertyDescriptor`
 *  is, in a program that may give a property an accessor by a descriptor, and the name it may give one; null where the
 *  builtin serves: a descriptor written out without `get` and `set` defines data (in the open model a listing asks its
 *  `enumerable` too). */
export function definer(callee, args) {
  if (callee === 'Object.getOwnPropertyDescriptor' && !ctx.module.inStd) ctx.transform.describes ??= { at: here() }
  if (callee !== 'Object.defineProperty' && callee !== 'Object.getOwnPropertyDescriptor' || ctx.module.inStd || !ctx.transform.jzify?.definesAccessors?.()) return null
  const std = (m) => prepareModule(m, bundledSource(m)).exports, objects = (name) => std('jz:objects').get(name)
  if (ctx.transform.open) std('jz:open')
  if (callee === 'Object.getOwnPropertyDescriptor') return args.length === 2 ? objects('__o_descriptor') : null
  if (args.length !== 3) return null
  const [, key, d] = args.map(ungroup)
  const fields = Array.isArray(d) && d[0] === '{}' ? handlerArgs(d.slice(1)).map(p => Array.isArray(p) ? p[0] === ':' ? p[1] : null : p) : null
  if (!ctx.transform.open && fields?.every(f => typeof f === 'string' && f !== 'get' && f !== 'set')) return null
  const name = typeof key === 'string' ? staticStringExpr(key) : staticPropertyKey(key)
  if (name == null) ctx.transform.heldAny = true
  else (ctx.transform.heldNames ??= new Set()).add(name)
  return objects('__o_define')
}

/** What a name declared in a scope open here reads as. A block's of the module's own code keeps its spelling, and may
 *  stand for a function or a builtin its declaration names further on: that declaration has to know of this read. */
function scopedRead(name) {
  const key = resolveScope(name)
  if (key === name) ctx.scope.early.add(name)
  return sourceBuiltin(keyValue(key, name))
}

// Resolve protocol-aware builtins only after ordinary lexical/namespace
// resolution. Loading here keeps the runtime initializer before its caller,
// including a grouping operation in an imported module's initializer.
function sourceBuiltin(name) {
  if ((name === 'Object.groupBy' || name === 'Map.groupBy') &&
      !ctx.module.inStd && ctx.transform.jzify?.iteratorProtocol?.())
    return prepareModule('jz:iter', bundledSource('jz:iter')).exports.get(name === 'Map.groupBy' ? '__it_group_map' : '__it_group_object')
  return name
}

function prepareModule(specifier, source) {
  includeModule('core')
  // Cycle detection
  if (ctx.module.moduleStack.includes(specifier))
    err(`Circular import: ${ctx.module.moduleStack.join(' -> ')} -> ${specifier} — break the cycle by moving the shared code into a third module both sides import`)
  // Already resolved
  if (ctx.module.resolvedModules.has(specifier)) return ctx.module.resolvedModules.get(specifier)

  ctx.module.moduleStack.push(specifier)

  // Name mangling prefix. Long specifiers (the bundler keys modules by
  // ABSOLUTE path — 40-60 byte '_Users_…' / '_home_runner_…' prefixes on every
  // symbol) compact to 'm<N>_<basename>': symbol strings shrink ~4×, which is
  // a direct hot-path win in the SELF-COMPILE — watr resolves every `call $name`
  // and `local.get $name` through name-keyed maps, paying hash+compare per
  // byte, and shared 35-byte path prefixes defeated the hash-probe early-outs.
  // Deterministic per compile (registration order); short relative specifiers
  // keep the readable form.
  const sanitized = specifier.replace(/[^a-zA-Z0-9]/g, '_')
  let prefix
  if (sanitized.length <= 24) prefix = sanitized
  else {
    if (!ctx.module.prefixIds) ctx.module.prefixIds = new Map()
    let id = ctx.module.prefixIds.get(specifier)
    if (id == null) { id = ctx.module.prefixIds.size; ctx.module.prefixIds.set(specifier, id) }
    const base = sanitized.replace(/_(js|mjs|jz)$/, '').match(/[a-zA-Z0-9]+$/)?.[0] ?? ''
    prefix = `m${id}_${base.slice(-16)}`
  }
  // (`jz_iter$` is `jz:iter`'s alone: src/runtime-names.js)
  if (prefix.startsWith('jz_') && !specifier.startsWith('jz:')) prefix = `_${prefix}`
  // Two specifiers may spell one prefix (`./a-b` and `./a_b`, `./a/b.js` and `./a_b.js`): a
  // specifier comes here once, so a prefix already taken is another module's, and its names.
  const taken = ctx.module.prefixes ??= new Set()   // a message shows `m0_x$name` as written (ctx.js shown)
  for (let n = 2, spelled = prefix; taken.has(prefix); n++) prefix = `${spelled}_${n}`
  taken.add(prefix)

  // Save caller state
  const savedScope = ctx.scope.chain, savedExports = ctx.funcs.exports, savedNamespaces = ctx.module.namespaces
  // the program's export table: the outermost caller's
  if (ctx.module.moduleStack.length === 1) ctx.module.rootExports = savedExports
  const savedFuncCount = ctx.funcs.list.length  // track new funcs from this module
  const savedModulePrefix = ctx.module.currentPrefix
  // The compiler's own runtime (`jz:` modules) is prepared under the
  // program's dialect but is not the program: the strict subset's spelling
  // rules apply to what the user wrote, never to the lowering they invoke.
  const savedStd = ctx.module.inStd
  ctx.module.inStd = savedStd || specifier.startsWith('jz:')

  // A module's scope holds its own declarations and its own imports (its
  // namespace aliases included), over the root's builtins: fresh, never the
  // importing module's, whose bindings would otherwise leak in (`import core
  // from './core.js'` in one module resolved a local `const core = …` in a
  // module prepared beneath it; two `import * as u` of different modules shared
  // one alias).
  ctx.scope.chain = Object.create(null)
  ctx.module.namespaces = null
  ctx.funcs.exports = Object.create(null)  // name-keyed: prototype-less (see derive)
  ctx.module.currentPrefix = prefix

  try {
  // Parse + prepare imported source (may trigger recursive imports). The parser
  // is injected via ctx.transform.parse (the host pipeline sets it) rather than
  // imported, so prepare carries no hard dependency on a concrete parser — the
  // same inversion as ctx.transform.jzify. The self-compile kernel can't parse, so it
  // pre-parses the whole graph on the host and passes the ASTs via importAsts;
  // we consult those first and only parse `source` when no AST was supplied.
  let ast = moduleAstFor(specifier)
  if (ast === undefined) {
    if (!ctx.transform.parse) err('compile-time module bundling requires ctx.transform.parse (injected by the jz pipeline)')
    ast = parseModule(specifier, source)
  }
  if (ctx.transform.jzify) { prepareImports(ast); ast = ctx.transform.jzify(ast, { importedBinding, std: ctx.module.inStd }) }
  ast = moduleCode(ast)
  // (a program's module takes the lift the entry takes, front.js: the functions its functions only call)
  if (!specifier.startsWith('jz:')) ast = liftCalled(ast)
  ast = hoistIndexedConstLiterals(ast)
  const savedDepth = prepState.depth; prepState.depth = 0
  const savedReassigned = prepState.reassignedTopLevel, savedFunctions = prepState.functions, savedConstants = prepState.constants
  prepState.reassignedTopLevel = reassignedNames(ast)
  prepState.functions = moduleFunctions(ast, prepState.reassignedTopLevel)
  prepState.constants = blockDeclNames(ast, new Set(), 'const')
  const savedAst = ctx.module.ast
  ctx.module.ast = ast
  const moduleInit = prepStatement(ast)
  ctx.module.ast = savedAst
  prepState.reassignedTopLevel = savedReassigned
  prepState.functions = savedFunctions
  prepState.constants = savedConstants
  prepState.depth = savedDepth

  // Collect exports: rename exported funcs with prefix. `moduleExports` is the
  // rename map (every binding of the module, by its local name); `exported` is
  // what an importer or a namespace sees: the module's exports alone.
  const moduleExports = new Map(), exported = new Map()
  const exportLocal = (exportName, localName) => {
    const mangled = `${prefix}$${localName}`
    moduleExports.set(exportName, mangled)
    exported.set(exportName, mangled)
    // Aliased export (`export { helper as poles }`, `export default helper`):
    // exportName ('poles'/'default') is what IMPORTERS see, but in-module call
    // sites still reference the ORIGINAL local name ('helper') verbatim — the
    // walk below rewrites references by exact string match against this same
    // map, so without a second entry keyed on localName it never finds them and
    // they dangle as a call to a function that no longer exists post-rename
    // ("'helper' is not in scope"). Un-aliased exports (`export {helper}`,
    // `exportLocal(name, name)`) already have exportName === localName, so this
    // is a no-op there.
    if (localName !== exportName) moduleExports.set(localName, mangled)
    const func = ctx.funcs.list.find(f => f.name === localName)
    if (func) { renameFunc(func, mangled); func._modulePrefix = prefix }
    if (ctx.scope.globals.has(localName)) {
      // Records carry no name — a rename is a pure Map re-key.
      ctx.scope.globals.set(mangled, ctx.scope.globals.get(localName))
      ctx.scope.globals.delete(localName)
      if (ctx.scope.userGlobals.has(localName)) { ctx.scope.userGlobals.delete(localName); ctx.scope.userGlobals.add(mangled) }
      if (ctx.scope.globalTypes.has(localName)) { ctx.scope.globalTypes.set(mangled, ctx.scope.globalTypes.get(localName)); ctx.scope.globalTypes.delete(localName) }
    }
  }
  for (const name of Object.keys(ctx.funcs.exports)) {
    const val = ctx.funcs.exports[name]
    // Default export alias: export default existingName → map 'default' to that name's mangled form
    if (name === 'default' && typeof val === 'string') {
      // Will resolve after all named exports are mangled
      continue
    }
    // Namespace re-export (`export * as ns from`): the map passes through as is.
    if (val instanceof Map) { moduleExports.set(name, val); exported.set(name, val); continue }
    // Re-export alias: export { x } from './mod' → pass through inner module's mangled name
    if (typeof val === 'string') {
      if (val.startsWith(prefix + '$')) {
        moduleExports.set(name, val); exported.set(name, val)
        continue
      }
      // Re-export of a binding imported from another module: val already carries
      // that other module's prefix (e.g. `__c$x`). Renaming it under our own
      // prefix would break in-module call sites that still reference the
      // original mangled name. Pass through verbatim.
      if ((val.includes('$') || ctx.module.hostFns.has(val)) &&
          (ctx.funcs.list.some(f => f.name === val) || ctx.scope.globals.has(val))) {
        moduleExports.set(name, val); exported.set(name, val)
        continue
      }
      if (ctx.funcs.list.some(f => f.name === val || f.name === `${prefix}$${val}`) || ctx.scope.globals.has(val) || ctx.scope.globals.has(`${prefix}$${val}`)) {
        exportLocal(name, val)
        continue
      }
      moduleExports.set(name, val); exported.set(name, val)
      continue
    }
    exportLocal(name, name)
  }
  // Resolve default export alias after named exports are mangled
  if (typeof ctx.funcs.exports['default'] === 'string') {
    const alias = ctx.funcs.exports['default']
    if (moduleExports.has(alias)) {
      // Already renamed as a named export
      moduleExports.set('default', moduleExports.get(alias)); exported.set('default', moduleExports.get(alias))
    } else if (alias.startsWith(prefix + '$') || ((alias.includes('$') || ctx.module.hostFns.has(alias)) &&
        (ctx.funcs.list.some(f => f.name === alias) || ctx.scope.globals.has(alias)))) {
      // A module-level binding is declared under this module's prefix already, and
      // one imported from another module carries that module's: pass it through.
      moduleExports.set('default', alias); exported.set('default', alias)
    } else {
      // Not a named export — rename the function/global. `export default helper`
      // is itself an aliased export (exportName 'default' vs localName `alias`),
      // the same shape `exportLocal` already handles (incl. registering `alias`
      // as its own walk-lookup key) — delegate instead of re-deriving the same
      // logic with a narrower (and previously buggy — see exportLocal) copy.
      exportLocal('default', alias)
    }
  }

  // Rename ALL non-exported functions created during this module's prep
  // (fn property assignments like f32.parse, internal helpers like cleanInt).
  // Funcs added by nested prepareModule calls are tagged with `_modulePrefix`
  // by their own pass; skip those so prefixes don't stack (`a$b$name`).
  for (let i = savedFuncCount; i < ctx.funcs.list.length; i++) {
    const func = ctx.funcs.list[i]
    if (func.raw || func.name.startsWith(prefix + '$')) continue
    if (func._modulePrefix && func._modulePrefix !== prefix) continue
    // Cross-module func-prop lifts carry the OWNING module's prefix in their
    // name already (`__A$lex$next` written from module B) — mangling again
    // would double-prefix and break the owner's direct-call resolution. Their
    // bodies still take THIS module's reference walk below.
    if (func._ownerPrefix && func._ownerPrefix !== prefix) continue
    const mangled = `${prefix}$${func.name}`
    moduleExports.set(func.name, mangled)
    renameFunc(func, mangled)
    func._modulePrefix = prefix
  }

  // Add mangled non-exported globals to moduleExports for walk renaming
  // (e.g., module-level const/let used by functions declared before the global)
  for (const [mangled, wat] of ctx.scope.globals) {
    if (mangled.startsWith(prefix + '$')) {
      const original = mangled.slice(prefix.length + 1)
      if (!moduleExports.has(original)) moduleExports.set(original, mangled)
    }
  }

  // Rename references in function bodies — walk ALL functions created during this module's prep
  if (moduleExports.size) {
    const walk = (node, skip) => {
      if (!Array.isArray(node)) return typeof node === 'string' && !skip?.has(node) && moduleExports.has(node) ? moduleExports.get(node) : node
      if (node[0] === 'str' || node[0] == null || node[0] === '`' || node[0] === '//') return node
      if (node[0] === ':') { node[2] = walk(node[2], skip); return node }
      // Static member access: `obj.prop` — only the receiver is a reference; the
      // property name is a literal key and must not be renamed even if it collides
      // with a module-scoped binding (e.g. `IMM.reftype` where `const reftype` exists).
      if (node[0] === '.' || node[0] === '?.') { node[1] = walk(node[1], skip); return node }
      // An arrow's parameters bind their names for its defaults and its body.
      if (node[0] === '=>') {
        const inner = collectParamNames(extractParams(node[1]), new Set(skip))
        node[1] = walk(node[1], inner)
        node[2] = walk(node[2], inner)
        return node
      }
      // The head is an AST operator, never a binding (e.g. ['bool', 1]).
      for (let j = 1; j < node.length; j++) node[j] = walk(node[j], skip)
      return node
    }
    for (let i = savedFuncCount; i < ctx.funcs.list.length; i++) {
      const func = ctx.funcs.list[i]
      if (!func.body) continue
      // Sub-module funcs already had their own walk; parent's rename map doesn't apply.
      if (func._modulePrefix && func._modulePrefix !== prefix) continue
      const funcParams = new Set(func.sig?.params?.map(p => p.name) || [])
      // a concise body that is one name (`() => fn`) is the reference itself
      func.body = walk(func.body, funcParams)
      if (func.defaults) for (const [k, v] of Object.entries(func.defaults)) func.defaults[k] = walk(v, funcParams)
    }
    // Also rename init code AST
    if (moduleInit) walk(moduleInit)
    // A class of this module (jzify/classes.js): its functions were renamed with the others.
    if (ctx.transform.classes) for (const e of ctx.transform.classes.values()) {
      if (e.module !== prefix) continue
      const renamed = (n) => moduleExports.get(n) ?? n
      e.factory = renamed(e.factory); e.init = renamed(e.init)
      for (const members of [e.methods, e.members]) if (members) for (const [m, fn] of members) members.set(m, renamed(fn))
      // its statics' functions of the receiver, and its prototype's data, which a class deriving it calls
      for (const held of [e.staticMembers, e.shared]) for (const m of held?.values() ?? []) if (m.fn) m.fn = renamed(m.fn)
    }
  }

  // Collect sub-module init code (variable initializations) for __start
  if (moduleInit) {
    if (!ctx.module.moduleInits) ctx.module.moduleInits = []
    ctx.module.moduleInits.push(moduleInit)
    recordModuleInitFacts(moduleInit)
  }

  // what module-eval.js reads: the namespace, the mangling prefix, the statements
  const result = { exports: exported, spec: specifier, prefix, init: moduleInit }
  ctx.module.resolvedModules.set(specifier, result)
  // a std module's host-boundary contract (`__mt_drain`, `__p_state`, …)
  // is read off the instance as an ABI export (`__jz_mt_drain`, …): re-export
  // it from the program from whichever module pulled the runtime in
  for (const name of STD_HOST_EXPORTS[specifier] ?? []) {
    const as = '__jz_' + name.slice(2)
    if (!(as in ctx.module.rootExports)) ctx.module.rootExports[as] = moduleExports.get(name)
  }
  // and the ones the emitters call by name (std/index.js STD_RUNTIME_ROOTS)
  for (const name of STD_RUNTIME_ROOTS[specifier] ?? []) ctx.funcs.runtimeRoots.add(moduleExports.get(name))
  return result
  } finally {
    // ALWAYS restore caller state (FE-6): if `prep(ast)` or a recursive import threw
    // mid-prep, skipping this would leave ctx.scope/exports/prefix/moduleStack
    // corrupted for the rest of the pipeline.
    ctx.scope.chain = savedScope
    ctx.module.namespaces = savedNamespaces
    ctx.funcs.exports = savedExports
    ctx.module.currentPrefix = savedModulePrefix
    ctx.module.inStd = savedStd
    ctx.module.moduleStack.pop()
  }
}

// Scope-aware Array()/new Array() literal fold. A single argument keeps the
// length-constructor path; zero or multiple arguments have literal semantics.
const prepareArrayConstructor = args => args.length === 0 ? handlers['[]'](null)
  : args.length > 1 ? handlers['[]']([',', ...args]) : undefined

const isLit = n => Array.isArray(n) && n[0] == null
