/** Whether evaluating a prepared expression invokes user code implicitly, or
 * throws where no call or `throw` stands. Shared by frame-effect and bounds
 * proofs and the catch emitter; imports no IR emitters.
 *
 * Method effects require a proven receiver and no own override, not just a name matching a
 * built-in.
 * The source passes that move, repeat or drop an expression ask here which operators run no code
 * (over any operands, or over Numbers and booleans, whose kinds the reader proves), which Math
 * calls are pure, and whether an expression runs no code at all.
 */
import { RELATIONAL_OPS, ASSIGN_OPS, COMPARE_OPS, MUTATE_OPS, callArgs, isLiteralStr, isNullishLit, some } from './ast.js'
import { ctx } from './ctx.js'
import { COMPOUND_NUMERIC_OPS } from './kind-traits.js'
import { K, tagOf, tagsOf, hasTag, bitOf, NUMBER_OPS } from './summary/kind.js'
import { plainMember } from './member-uses.js'

// The default hint's own function exists only where a `[Symbol.toPrimitive]`
// can tell it from the number hint (compile/emit/to-primitive.js).
export const TO_PRIMITIVE = { string: '__jz_tp_str', number: '__jz_tp_num', default: '__jz_tp_dflt' }
/** RegExp.prototype's flag accessors and the flag each answers (module/regex.js). */
export const REGEX_FLAG_PROPS = [['global', 'g'], ['ignoreCase', 'i'], ['multiline', 'm'],
  ['dotAll', 's'], ['unicode', 'u'], ['sticky', 'y'], ['hasIndices', 'd'], ['unicodeSets', 'v']]
const REGEX_ACCESSORS = new Set(['source', 'flags', ...REGEX_FLAG_PROPS.map(([name]) => name)])
const CONVERTING_OPS = new Set([...NUMBER_OPS, ...COMPOUND_NUMERIC_OPS, ...RELATIONAL_OPS, 'u-', 'u+', '+', '+=', 'strcat', '==', '!='])
const PRIMITIVE_BITS = [K.NUMBER, K.STRING, K.BOOL, K.BIGINT, K.NULLISH, K.ABSENT].reduce((m, t) => m | bitOf(t), 0)
const isArr = Array.isArray
const isName = x => typeof x === 'string'

/** The operators that run no code and throw nothing whatever their operands hold: they
 *  compare identities, test truth, name a type or choose, and convert nothing. */
export const CONVERTS_NOTHING = new Set(['===', '!==', '!', 'typeof', 'void', '&&', '||', '??', '?:'])
/** Whether a node's operator is one of them, or a loose test against null or undefined, which is one of
 *  identity too (ECMA-262 7.2.14 IsLooselyEqual): the test an optional link is lowered to. */
export const convertsNothing = (n) => CONVERTS_NOTHING.has(n[0]) ||
  (n[0] === '==' || n[0] === '!=') && (isNullishLit(n[1]) || isNullishLit(n[2]))
/** The operators that answer a Number from Numbers alone: no conversion runs, nothing throws. */
export const NUMBER_ARITH = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>', '~', 'u-', 'u+'])
/** The operators that answer from Numbers and booleans alone: arithmetic, comparison, truth and choice. */
export const NUMBER_OPERATORS = new Set([...NUMBER_ARITH, ...COMPARE_OPS, '!', '&&', '||', '??', '?:'])
/** The operators of `ops` but those in `but`: a reader's narrower set, each left out by name. */
export const opsBut = (ops, but) => new Set([...ops].filter(op => !but.includes(op)))
/** A call of Math's whose answer is a function of its arguments alone: every one but `random`, which keeps a state. */
export const pureMath = (callee) => isName(callee) && callee.startsWith('math.') && callee !== 'math.random'
/** A call that reads a string's code unit (`s[0] === ';'` is one, plan/unit-codes.js): a function of the string and the index. */
export const readsUnit = (view, call) => isArr(call[1]) && call[1][0] === '.' && call[1][2] === 'charCodeAt' &&
  tagOf(view?.kindOfExpr(call[1][1]) ?? K.ANY) === K.STRING && callArgs(call).every(a => primitiveKind(view, a))

/** Whether evaluating `n` runs no code of the program's: no call, no construction, no
 *  suspension, no accessor, no conversion method. */
export function runsNothing(view, n) {
  if (!isArr(n)) return true
  const op = n[0]
  if (op === '()' || op === 'new' || op === 'yield' || op === 'await' || op === '__tp_call') return false
  if (runsImplicitly(view, n)) return false
  for (let i = 1; i < n.length; i++) if (!runsNothing(view, n[i])) return false
  return true
}

/** Whether evaluating `n` may run code of the program's or write: read twice, it may answer two values. */
export const hasEffect = (view, n) => !runsNothing(view, n) || some(n, m => MUTATE_OPS.has(m[0]) || m[0] === 'delete')

/** Whether evaluating `node` itself, once its operands are values, may run code of the program's
 *  where no call stands: an accessor, or a conversion's method. */
export const runsImplicitly = (view, node) => runsAccessor(view, node) || runsConversion(view, node)

/** Whether the program holds any such code: an accessor, or a conversion's method. */
export const holdsImplicitCode = () => holdsAccessors() || ctx.transform.accessorNames?.size > 0 || ctx.transform.literalAccessorNames?.size > 0 ||
  ctx.funcs.runtimeRoots?.has(TO_PRIMITIVE.number) === true

/** The builtins that call none of their arguments: they read numbers and strings, or print
 *  (an implicit conversion aside). */
export const QUIET_CALLEES = /^([Mm]ath\.\w+|Number(\.\w+)?|String(\.fromCharCode|\.fromCodePoint)?|Boolean|isNaN|isFinite|parseInt|parseFloat|Date\.now|performance\.now|console\.\w+|Atomics\.\w+|Array\.isArray|ArrayBuffer\.isView|Object\.(is|hasOwn)|__holds_member)$/
/** Whether a call goes to the host's function of one of those names (`imports: { performance: { now } }`,
 *  its import `now/performance/0`: prepare/host-functions.js): under a standard global's name it is
 *  that global. Any other may call an export back. */
export const quietImport = (name) => {
  const host = ctx.module.hostFns.get(name.slice(0, Math.max(name.lastIndexOf('/'), 0)))
  return host !== undefined && QUIET_CALLEES.test(`${host.mod}.${host.name}`)
}

// A construction left unnamed, a suspension and an iteration run code as they are.
const RUNNERS = new Set(['new', 'yield', 'await', '__tp_call', '...', 'of'])
/** Whether running `n` may run code of the program no name tells: it calls a value, runs some
 *  implicitly, or hands a builtin something besides primitives (a callback, an object a conversion or
 *  an iteration asks) and a constructor something besides them, a buffer, a typed array or an array of
 *  primitives. A function called by its name is for `call` to read, which answers the same of its body. */
export function runsUnnamed(view, n, call) {
  if (!isArr(n) || n[0] == null || n[0] === 'str' || n[0] === '=>') return false
  if (n[0] !== '()') return RUNNERS.has(n[0]) || runsImplicitly(view, n) || n.some((c, i) => i > 0 && runsUnnamed(view, c, call))
  if (n.length < 3) return runsUnnamed(view, n[1], call)   // a group
  const f = n[1], plain = (a) => primitiveKind(view, a) && !runsUnnamed(view, a, call)
  if (isName(f) && ctx.funcs.names.has(f)) return callArgs(n).some(a => runsUnnamed(view, a, call)) || !quietImport(f) && call(f)
  const builtin = isName(f) ? ctx.core.emit[f] !== undefined && !ctx.scope.globals.has(f)
    : isArr(f) && f[0] === '.' && isName(f[2]) && plain(f[1])
  const made = isName(f) && f.startsWith('new.')
  const stored = (a) => { const k = view?.kindOfExpr(a); return (primitiveElements(view, a) || k != null && tagOf(k) === K.BUFFER) && !runsUnnamed(view, a, call) }
  return !builtin || callArgs(n).some(a => isArr(a) && a[0] === '[' ? !a.every((e, i) => i === 0 || plain(e)) : !plain(a) && !(made && stored(a)))
}

const anyCall = () => true
/** Whether evaluating `root` may run code of the program's, named or not: what may write a name no
 *  text of `root` writes. */
export const runsCode = (view, root) => runsUnnamed(view, root, anyCall)

/** Whether the node a walk leaves ran code where no call stands: it did itself, or it is the store
 *  whose target's setter runs last. */
export const ranImplicitly = (view, node) => runsImplicitly(view, node) ||
  MUTATE_OPS.has(node[0]) && isArr(node[1]) && runsImplicitly(view, node[1])

/** Whether evaluating `node` itself may run a getter or a setter of the program's: one an object
 *  holds (`runsHeldAccessor`), or a class's, by a read or a store of its name (as `o.x` or
 *  `o['x']`) on a receiver the summary does not list to layouts that have none of the name
 *  (member-uses.js plainMember). One under a key only the run knows is asked for by its name
 *  (plan/keyed-members.js), and enumeration and a spread list own properties, which it is not. */
export function runsAccessor(view, node) {
  if (!isArr(node)) return false
  if (runsHeldAccessor(view, node)) return true
  const op = node[0], prop = op === '.' ? node[2]
    : op === '[]' && node.length === 3 && isLiteralStr(node[2]) ? node[2][1] : null
  return isName(prop) && ctx.transform.accessorNames?.has(prop) === true &&
    mayHoldObject(view, node[1]) && !plainMember(view, view?.shapesOfExpr(node[1]), prop)
}

/** Whether `Object.defineProperty` may give a property of this name an accessor (src/std/objects.js). */
export const heldAccessor = (name) => ctx.transform.heldAny || ctx.transform.heldNames?.has(name) === true
/** Whether some class, object literal or define may give a property of this name an accessor. */
export const accessorName = (name) => ctx.transform.accessorNames?.has(name) === true || heldAccessor(name)
/** Whether it may give any property one. */
export const holdsAccessors = () => ctx.transform.heldAny || ctx.transform.heldNames?.size > 0

/** Whether evaluating `node` itself may run a getter or a setter an object holds, a closure no
 *  census names: an object literal's, in a program whose lowered code builds one
 *  (module/schema.js viewsOn; any the source has, until the plan settles it), by a member read or
 *  store of an accessor's name, a computed key, or a spread, over a receiver the summary does not
 *  prove holds no object; or one a derived class installed on its instance, by a read or store of
 *  its name on a receiver not proven a primitive. */
export function runsHeldAccessor(view, node) {
  if (!isArr(node)) return false
  const op = node[0]
  if (holdsAccessors()) {
    if ((op === '.' ? heldAccessor(node[2]) : op === '[]' && node.length === 3) && !primitiveKind(view, node[1])) return true
    if (op === '{}' && spreads(node, () => true)) return true
  }
  // An accessor a derived class installs on its base's instance (jzify/classes.js recordAccessor) is a
  // closure the instance holds, called by a read or a store of its name whether or not any literal has one.
  if (op === '.' && ctx.transform.dynamicAccessorNames?.has(node[2]) && !primitiveKind(view, node[1])) return true
  if (ctx.schema.views === false || !ctx.transform.literalAccessorNames?.size) return false
  if (op === '.') return ctx.transform.literalAccessorNames.has(node[2]) && mayHoldObject(view, node[1])
  if (op === '[]') return node.length === 3 && mayHoldObject(view, node[1])
  return op === '{}' && spreads(node, e => mayHoldObject(view, e))
}
/** Whether an object literal spreads a value `of` holds for. */
const spreads = (node, of) => node.some((p, i) => i > 0 && isArr(p) && (p[0] === '...' ? of(p[1])
  : p[0] === ',' && p.some((q, j) => j > 0 && isArr(q) && q[0] === '...' && of(q[1]))))

/** The summary does not prove the expression holds no object. */
function mayHoldObject(view, e) {
  const k = view?.kindOfExpr(e)
  return k == null || tagOf(k) === K.ANY || tagOf(k) === K.NONE || hasTag(k, K.OBJECT)
}

/** An array or typed array the summary proves holds only primitives. */
export function primitiveElements(view, e) {
  const k = view?.kindOfExpr(e), t = k == null ? null : tagOf(k)
  if (t === K.TYPED) return true
  if (t !== K.ARRAY) return false
  const el = view.elemOfKind(k)
  return el != null && tagsOf(el) !== 0 && (tagsOf(el) & ~PRIMITIVE_BITS) === 0
}

/** The summary proves the expression a primitive: converting it runs no user code. */
export function primitiveKind(view, e) {
  if (!isArr(e) && !isName(e)) return true   // a number or bigint literal
  if (isArr(e) && (e[0] == null || e[0] === 'str' || e[0] === 'bool')) return true
  const k = view?.kindOfExpr(e)
  return k != null && tagsOf(k) !== 0 && (tagsOf(k) & ~PRIMITIVE_BITS) === 0
}

/** Whether evaluating `node` itself, once its operands are values, may run a user
 *  toString/valueOf: a converting operator (or key conversion) over an operand the
 *  summary cannot prove primitive, in a program that defines those methods. */
export function runsConversion(view, node) {
  // The conversion functions are synthesized before the first summary (compile/emit/to-primitive.js):
  // a program defining no `toString`/`valueOf` converts through none.
  if (!isArr(node) || !ctx.funcs.runtimeRoots?.has(TO_PRIMITIVE.number)) return false
  const op = node[0]
  if (convertsNothing(node)) return false
  if (CONVERTING_OPS.has(op)) { for (let i = 1; i < node.length; i++) if (!primitiveKind(view, node[i])) return true; return false }
  // (a call of Math's converts each argument to a Number)
  if (op === '()' && pureMath(node[1])) return callArgs(node).some(a => !primitiveKind(view, a))
  if (op === '[]' && node.length === 3) return !primitiveKind(view, node[2])   // ToPropertyKey
  if (op === '__key') return !primitiveKind(view, node[1])
  if (op === 'delete') return node.length === 3 ? !primitiveKind(view, node[2])
    : node[1]?.[0] === '[]' && !primitiveKind(view, node[1][2])
  if (op === '=' && !primitiveKind(view, node[2])) {
    const lhs = node[1]
    if (lhs?.[0] === '[]' && mayBeTyped(view, lhs[1])) return true
    // ArraySetLength converts its value too, after evaluating the reference
    // and RHS. A valueOf can rebind that reference or mutate other state.
    const bracket = lhs?.[0] === '[]'
    const length = lhs?.[0] === '.' && lhs[2] === 'length' || bracket &&
      (lhs[2]?.[0] === 'str' ? lhs[2][1] === 'length' : !nonStringPrimitive(view, lhs[2]))
    if (length && mayHaveTag(view, lhs[1], K.ARRAY)) return true
  }
  if (op === 'in') return !primitiveKind(view, node[1])
  return false
}

// Only strings and non-primitives can name an array's length property.
function nonStringPrimitive(view, key) {
  if (!view) return typeof key === 'number'
  const k = view.kindOfExpr(key)
  return k != null && tagsOf(k) !== 0 && (tagsOf(k) & ~(PRIMITIVE_BITS & ~bitOf(K.STRING))) === 0
}

/** Whether the store or update `node` may reject: a RegExp's accessors have no
 *  setter, so a store of their name, or by a computed key, on a receiver that
 *  may be a RegExp throws (module/regex.js `__throw_regex_readonly`). */
export function storeMayReject(view, node) {
  if (!isArr(node) || !(ASSIGN_OPS.has(node[0]) || node[0] === '++' || node[0] === '--')) return false
  const target = node[1]
  if (!isArr(target) || !(target[0] === '[]' || target[0] === '.' && REGEX_ACCESSORS.has(target[2]))) return false
  return mayHaveTag(view, target[1], K.REGEX)
}

/** The receiver may hold a typed array, whose element store converts the value. */
export function mayBeTyped(view, recv) { return mayHaveTag(view, recv, K.TYPED) }

function mayHaveTag(view, recv, tag) {
  const k = view?.kindOfExpr(recv)
  return k == null || tagOf(k) === K.ANY || tagOf(k) === K.NONE || hasTag(k, tag)
}
