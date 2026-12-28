import { ASSIGN_OPS, MUTATE_OPS, commaList, walkAst } from '../../ast.js'
import { KIND_UNIVERSE, VAL } from '../../reps.js'
import { CARRIER } from '../../summary/contract.js'
import { K as SUMMARY_K, core as summaryCore, hasTag as summaryHasTag, isNullable as summaryNullable, kind as summaryKind, oneKind, tagOf as summaryTagOf, valOf as summaryVal } from '../../summary/kind.js'
import { isExportedIn } from '../func-exports.js'

// RepresentationPlan v2 uses compact scalar facts. The low two bits describe
// the representation of the BigInt member (if one is semantically possible);
// bit 2 proves coverage closed. NONE is a real closed answer only when paired
// with semantic-kind coverage that excludes BigInt.
export const BIGINT_REP_NONE = 0
export const BIGINT_REP_RAW = 1
export const BIGINT_REP_BOXED = 2
export const BIGINT_REP_TOP = BIGINT_REP_RAW | BIGINT_REP_BOXED
export const BIGINT_REP_CLOSED = 4

export const BIGINT_DEMAND_RAW_OK = 0
export const BIGINT_DEMAND_TAG_REQUIRED = 1

export const REP_EDGE_KEEP = 0
export const REP_EDGE_BOX = 1
export const REP_EDGE_UNBOX = 2
export const REP_EDGE_HOST_BOX = 3
export const REP_EDGE_REJECT = 4
// Box unless the carrier already holds a box (a tag test): the return edge
// of a tail whose carrier the plan left open, into a boxed contract.
export const REP_EDGE_TAG_BOX = 5

const KIND_BITS = new Map(KIND_UNIVERSE.map((kind, i) => [kind, 1 << i]))
const ALL_KIND_BITS = (1 << KIND_UNIVERSE.length) - 1
export const BIGINT_KIND_BIT = KIND_BITS.get(VAL.BIGINT)
export const SEM_CLOSED_BIT = 1 << 14
const SEM_NULLISH_BIT = 1 << 15
const SEM_OBSERVED_BIT = 1 << 16
export const packSemantic = (kinds, closed, nullish, observed = true) => kinds |
  (closed ? SEM_CLOSED_BIT : 0) |
  (nullish ? SEM_NULLISH_BIT : 0) |
  (observed ? SEM_OBSERVED_BIT : 0)
export const semanticKinds = packed => packed & ALL_KIND_BITS
export const semanticClosed = packed => (packed & SEM_CLOSED_BIT) !== 0
export const semanticNullish = packed => (packed & SEM_NULLISH_BIT) !== 0
export const semanticObserved = packed => (packed & SEM_OBSERVED_BIT) !== 0

export const EDGE_KIND = Object.freeze({
  'host-param': 0,
  'join-arm': 1,
  result: 2,
  'binding-write': 3,
  'storage-write': 4,
  return: 5,
  'call-arg': 6,
  'closure-arg': 7,
})
export const EDGE_KIND_NAME = Object.freeze(Object.fromEntries(Object.entries(EDGE_KIND).map(([name, code]) => [code, name])))

const packRep = (bits, closed) => (bits & BIGINT_REP_TOP) | (closed ? BIGINT_REP_CLOSED : 0)
export const bigintRepBits = packed => packed & BIGINT_REP_TOP
export const bigintRepIsClosed = packed => (packed & BIGINT_REP_CLOSED) !== 0

export const NO_BIGINT = packRep(BIGINT_REP_NONE, true)
export const RAW_BIGINT = packRep(BIGINT_REP_RAW, true)
export const BOXED_BIGINT = packRep(BIGINT_REP_BOXED, true)
export const ANY_BIGINT = packRep(BIGINT_REP_TOP, false)

export const bitOfKind = kind => KIND_BITS.get(kind) || 0
export const semBottom = () => packSemantic(0, true, false, false)
export const semAll = () => packSemantic(ALL_KIND_BITS, false, true)
export const semKind = (kind, nullish = false) => packSemantic(bitOfKind(kind), true, nullish)

export const sameSem = (a, b) => a === b

export const joinSem = (a, b) => {
  if (!semanticObserved(a)) return b
  if (!semanticObserved(b)) return a
  return packSemantic(
    semanticKinds(a) | semanticKinds(b),
    semanticClosed(a) && semanticClosed(b),
    semanticNullish(a) || semanticNullish(b),
  )
}

export const canBeBigint = sem => !semanticObserved(sem) || !semanticClosed(sem) || (semanticKinds(sem) & BIGINT_KIND_BIT) !== 0
export const canBeOther = sem => !semanticObserved(sem) || !semanticClosed(sem) || semanticNullish(sem) || (semanticKinds(sem) & ~BIGINT_KIND_BIT) !== 0
export const onlyBigintKind = sem => semanticObserved(sem) && semanticClosed(sem) && semanticKinds(sem) === BIGINT_KIND_BIT
export const definiteBigint = sem => onlyBigintKind(sem) && !semanticNullish(sem)
export const excludesBigint = sem => semanticObserved(sem) && semanticClosed(sem) && (semanticKinds(sem) & BIGINT_KIND_BIT) === 0

export const joinRep = (a, b) => packRep(
  bigintRepBits(a) | bigintRepBits(b),
  bigintRepIsClosed(a) && bigintRepIsClosed(b),
)

export const semanticFromRep = (rep, coverage = null) => {
  if (rep?.possibleKinds instanceof Set && rep.possibleKinds.size) {
    let kinds = 0
    for (const kind of rep.possibleKinds) kinds |= bitOfKind(kind)
    return packSemantic(
      kinds,
      coverage != null ? coverage === 'closed' : rep.kindsCoverage === 'closed',
      !!(rep.nullable || rep.mayBeUndefined || rep.presence === 'maybe-undef'),
    )
  }
  const kind = rep?.val || rep?.presentVal
  if (kind) {
    return packSemantic(
      bitOfKind(kind),
      coverage != null ? coverage === 'closed' : true,
      !!(rep.nullable || rep.mayBeUndefined || rep.presence === 'maybe-undef'),
    )
  }
  return semAll()
}

// (each of the summary's tags as this plan's bit for its kind; the nullish pair is presence, no kind)
const TAG_KIND_BITS = Array.from({ length: SUMMARY_K.ANY }, (_, tag) => bitOfKind(summaryVal(summaryKind(tag))))
/** What the summary's kind `k` says where it holds no BigInt: every kind it lists, and presence. Null where a BigInt
 *  may be among them, or the summary never saw the value. */
export const semanticWithoutBigint = k => {
  if (!k || summaryHasTag(k, SUMMARY_K.BIGINT)) return null
  let kinds = 0
  for (let tag = SUMMARY_K.NUMBER; tag < SUMMARY_K.ANY; tag++) if (summaryHasTag(k, tag)) kinds |= TAG_KIND_BITS[tag]
  return packSemantic(kinds, true, summaryHasTag(k, SUMMARY_K.NULLISH) || summaryHasTag(k, SUMMARY_K.ABSENT))
}

export const targetRepFor = (sem, current) => {
  if (excludesBigint(sem)) return NO_BIGINT
  if (definiteBigint(sem)) {
    if (bigintRepIsClosed(current) && bigintRepBits(current) === BIGINT_REP_RAW) return RAW_BIGINT
    if (bigintRepIsClosed(current) && bigintRepBits(current) === BIGINT_REP_BOXED) return BOXED_BIGINT
  }
  // Any value that can be both BigInt and another runtime kind needs a tag.
  // RepresentationPlan normalizes that boundary instead of retaining a
  // raw-i64-or-Number union and attempting to guess from magnitude.
  return BOXED_BIGINT
}

/** The plan's carrier for a result contract (summary/contract.js): the raw
 *  or the boxed BigInt lane, NO_BIGINT for a result with no BigInt member,
 *  null for a contract that names no carrier (`any`: the plan's own walk
 *  decides the producer's edge, the readers test the tag). */
export const contractRep = c => c == null || c.carrier === CARRIER.ANY ? null
  : c.carrier === CARRIER.RAW_I64 ? RAW_BIGINT
  : c.carrier === CARRIER.BOXED ? BOXED_BIGINT
  : NO_BIGINT

export const isExported = (ctx, func) => isExportedIn(ctx.funcs, func)

export const noBigintSemantic = () => packSemantic(ALL_KIND_BITS & ~BIGINT_KIND_BIT, true, true)

export const programPlanRecord = ctx => ctx.plans.representationData.get(ctx.plans)

/** A module binding's BigInt carrier, the same in every body: raw where the
 *  binding holds a BigInt and nothing else, a box where it may hold one beside
 *  another value (the summary's kind of it, program-wide). No body plan
 *  materializes a module binding; its writes convert to this, its reads take it. */
export function representationGlobalCarrier(ctx, name) {
  if (typeof name !== 'string' || !ctx.scope.globals?.has(name) || programPlanRecord(ctx)?.bigint !== true) return NO_BIGINT
  const k = ctx.summary?.at(ctx.func.current)?.bindingKindOf(name)
  if (k == null || !summaryHasTag(k, SUMMARY_K.BIGINT)) return NO_BIGINT
  return summaryTagOf(summaryCore(k)) === SUMMARY_K.BIGINT && !summaryNullable(k) ? RAW_BIGINT : BOXED_BIGINT
}

/** The result contract of the callable a call reaches: a source function's
 *  (ProgramIndex holds the one the plan's summary published; a `.`-member
 *  callee the frozen index resolves is one), else the closure's or closure
 *  set's the summary names in `scope`; null for a builtin, an import or a
 *  callee the summary cannot name. */
export const callContractOf = (ctx, node, scope = ctx.func.current) => {
  if (!Array.isArray(node) || node[0] !== '()') return null
  const name = typeof node[1] === 'string' ? node[1]
    : programPlanRecord(ctx)?.provenance?.resolveMemberCallee(node[1])?.name ?? null
  const func = name != null ? ctx.funcs.map.get(name) : null
  if (func?.body) return ctx.plans.programIndex?.resultContract(func) ?? ctx.summary?.resultContract(func.name) ?? null
  return ctx.summary?.at(scope).calleeContract(node) ?? null
}

export const BIGINT_TYPED_CTORS = new Set(['new.BigInt64Array', 'new.BigUint64Array'])
export const BIGINT_READ_METHODS = new Set(['getBigInt64', 'getBigUint64'])
export const VALUE_COERCERS = new Set(['Number', 'String', 'Boolean', 'parseInt', 'parseFloat'])
export const STORAGE_READ_METHODS = new Set(['get', 'pop', 'shift', 'at'])
export const STORAGE_WRITE_METHODS = new Set(['set', 'add', 'push', 'unshift'])

const EXACT_BIGINT = summaryKind(SUMMARY_K.BIGINT)
/** Whether `node` is a BigInt its own operation makes, in raw bits: a literal, `BigInt(…)`, and the read of what the
 *  summary (`view`, of the node's scope) knows for a DataView and gives no other answer. A read that may run another
 *  function of the name, or whose receiver is of several kinds, comes in a box as any call's answer does. */
export const isBigintOrigin = (node, view) => Array.isArray(node) && (
  node[0] === 'bigint' ||
  (node[0] === '()' && typeof node[1] === 'string' &&
    (node[1] === 'BigInt' || node[1].startsWith('BigInt.'))) ||
  (node[0] === '()' && Array.isArray(node[1]) && BIGINT_READ_METHODS.has(node[1][2]) &&
    view != null && oneKind(view.kindOfExpr(node[1][1])) && view.kindOfExpr(node) === EXACT_BIGINT)
)

/** name → { params: [string], body } for every `let/const NAME = (…) => BODY`
 *  declared anywhere in `body` (including nested control-flow blocks, not
 *  nested arrows — a closure declared INSIDE another closure isn't a
 *  same-body forwarding target for the outer scope). Same construction as
 *  paramAllUsesNumeric's own `closures` map (compile/index.js) — kept as a
 *  fresh per-call scan rather than a cached cross-cutting fact, matching that
 *  precedent (called once per exported function here, not per-param). First
 *  declaration of a name wins, mirroring paramAllUsesNumeric's `!closures.has`
 *  guard — a rare shadow-name imprecision, not new to this pass. */
export function collectLocalClosures(body) {
  const closures = new Map()
  const collect = node => walkAst(node, { enter: n => {
    if ((n[0] === 'let' || n[0] === 'const') && n.length === 2 &&
        Array.isArray(n[1]) && n[1][0] === '=' && typeof n[1][1] === 'string') {
      const init = n[1][2]
      if (Array.isArray(init) && init[0] === '=>' && !closures.has(n[1][1])) {
        // `null` or `['()', null]` for no parameter, `['()', 'x']` for one, `['()', [',', 'x', 'y']]` for more
        const ps = init[1] == null ? [] : Array.isArray(init[1]) && init[1][0] === '()' ? commaList(init[1][1]) : [init[1]]
        if (ps.every(p => typeof p === 'string')) closures.set(n[1][1], { params: ps, body: init[2] })
      }
    }
  } })
  collect(body)
  return closures
}

/** The expression whose carrier `node`'s value comes in: a sequence's or a group's last, and the
 *  reference an assignment wrote, whose stored value it hands back (`(o.v = x)`, `(n ??= x)`, `++n`). */
export const valueSource = node => {
  while (Array.isArray(node)) {
    if (node[0] === ',' || node[0] === '(') node = node[node.length - 1]
    else if (MUTATE_OPS.has(node[0])) node = node[1]
    else break
  }
  return node
}
export const memberReceiver = node => Array.isArray(node) && (node[0] === '[]' || node[0] === '.') ? node[1] : null
export const callMember = node => Array.isArray(node) && node[0] === '()' && Array.isArray(node[1]) &&
  node[1][0] === '.' ? node[1] : null

export const NUMERIC_VALUE_OPS = new Set([
  '+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', 'u-', '~', '+1', '-1',
  '+=', '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=', '++', '--',
])
// The four join-shaped ops: two arms merge into one value at runtime, each a
// candidate BigInt producer. '?:' carries its arms at [2]/[3] (a condition
// sits at [1]); the three short-circuit ops carry theirs at [1]/[2] (no
// separate condition slot — the left operand IS the first arm).
export const JOIN_OPS = new Set(['?:', '&&', '||', '??'])

export const DEF_RHS = 0, DEF_OWNER = 1
/** A parameter default is a write of the parameter, ahead of the body's. */
export const defaultWrites = defaults => defaults ? Object.keys(defaults).map(name => ['=', name, defaults[name]]) : []
export function collectDefs(body, params = [], defaults = null) {
  const defs = new Map(), nestedDefs = []
  const add = (name, rhs, owner, nested = false) => {
    if (typeof name !== 'string') return
    if (nested) { nestedDefs.push([name, rhs, owner]); return }
    let list = defs.get(name)
    if (!list) { list = []; defs.set(name, list) }
    list.push([rhs, owner])
  }
  const walk = (node, root = false, nested = false) => {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (Array.isArray(op)) { for (let i = 0; i < node.length; i++) walk(node[i], false, nested); return }
    nested ||= !root && op === '=>'
    if (op === 'let' || op === 'const') {
      // Prepared declarations carry both a binder token and its `=` init
      // (`['let', name, ['=', name, rhs]]`). The binder is not a second
      // undefined write when an initializer for that same BindingId exists.
      // The recursive assignment walk below records each initializer once.
      const initialized = new Set()
      for (let i = 1; i < node.length; i++) {
        const decl = node[i]
        if (Array.isArray(decl) && decl[0] === '=' && typeof decl[1] === 'string') initialized.add(decl[1])
      }
      for (let i = 1; i < node.length; i++) {
        const decl = node[i]
        if (typeof decl === 'string') { if (!initialized.has(decl)) add(decl, null, node, nested) }
      }
    } else if (ASSIGN_OPS.has(op) && typeof node[1] === 'string') {
      add(node[1], op === '=' ? node[2] : node, node, nested)
    } else if ((op === '++' || op === '--') && typeof node[1] === 'string') {
      add(node[1], node, node, nested)
    }
    for (let i = 1; i < node.length; i++) walk(node[i], false, nested)
  }
  for (const write of defaultWrites(defaults)) walk(write)
  walk(body, true)
  // Binding IDs are unique across prepared scopes. Include a nested closure's
  // writes to this frame's names, while leaving its own locals in that scope.
  const owned = new Set([...defs.keys(), ...params.map(p => p.name)])
  for (const [name, rhs, owner] of nestedDefs) if (owned.has(name)) add(name, rhs, owner)
  return defs
}

export const edgeAction = (source, target, host = false) => {
  const sb = bigintRepBits(source), tb = bigintRepBits(target)
  if (sb === BIGINT_REP_NONE && bigintRepIsClosed(source)) return REP_EDGE_KEEP
  if (host && tb === BIGINT_REP_BOXED) return REP_EDGE_HOST_BOX
  if (!bigintRepIsClosed(source) || !bigintRepIsClosed(target)) return REP_EDGE_REJECT
  if (tb === BIGINT_REP_RAW) {
    if (sb === BIGINT_REP_RAW) return REP_EDGE_KEEP
    if (sb === BIGINT_REP_BOXED) return REP_EDGE_UNBOX
    return REP_EDGE_REJECT
  }
  if (tb === BIGINT_REP_BOXED) {
    if (sb === BIGINT_REP_BOXED) return REP_EDGE_KEEP
    if (sb === BIGINT_REP_RAW) return REP_EDGE_BOX
    return REP_EDGE_REJECT
  }
  return sb === tb ? REP_EDGE_KEEP : REP_EDGE_REJECT
}

/** The return edge's action: `edgeAction`, except that a tail whose carrier
 *  the plan could not settle to one (open, or either by path: a binding no
 *  edge normalized) still converts to the contract's, by tag (the contract
 *  is total: every tail crosses in its carrier): into a boxed one a box
 *  passes and raw bits box, into a raw one a box unboxes and raw bits pass. */
export const returnEdgeAction = (source, target) => {
  const action = edgeAction(source, target)
  if (action !== REP_EDGE_REJECT || bigintRepBits(source) !== BIGINT_REP_TOP) return action
  return target === BOXED_BIGINT ? REP_EDGE_TAG_BOX : target === RAW_BIGINT ? REP_EDGE_UNBOX : action
}
