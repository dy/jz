/**
 * The member names the program uses, by position: called (`o.m(…)`), read
 * (`o.m`, `o["m"]`), stored (`o.m = v`), defined (literal/class fields and
 * methods). A census of the source as it stands; `memberUses` keeps one per
 * compile for emission, which synthesizes no new source member access. The plan
 * takes a fresh one before it rewrites bodies: whether the program defines a
 * conversion (`definesToPrimitive`) decides, before emission, whether an
 * arithmetic operator over a value of unknown kind may run user code.
 */
import { ctx, PTR } from './ctx.js'
import { VAL } from './reps.js'
import { frameRoots } from './function.js'
import { ACCESSOR_GET, ACCESSOR_SET, BUILTIN_MEMBER, MUTATE_OPS, commaList, isAccessorSlot, walkAst } from './ast.js'

// The names the language calls a member by itself, where a value holds a function under one.
const LANGUAGE_NAMES = new Set(['toString', 'valueOf', 'toJSON', '@@toPrimitive'])

const define = (defined, name) => {
  defined.add(name)
  if (isAccessorSlot(name))
    defined.add(name.slice(0, -ACCESSOR_GET.length))
}

/** How many arguments a call writes out, or -1 where a spread is among them. */
export const argCount = (args) => args.some(a => Array.isArray(a) && a[0] === '...') ? -1 : args.length

/** The member names the nodes `roots` use: { called, read, written, defined }, and `passed`:
 *  the argument counts (argCount) each member is called with. */
export function usesIn(roots) {
  const called = new Set(), read = new Set(), written = new Set(), defined = new Set(), passed = new Map()
  // `o.m` and `o["m"]` name the member alike
  const memberOf = (n) => !Array.isArray(n) ? null
    : n[0] === '.' && typeof n[2] === 'string' ? n[2]
    : n[0] === '[]' && Array.isArray(n[2]) && (n[2][0] === 'str' || n[2][0] == null) && typeof n[2][1] === 'string' ? n[2][1] : null
  const texts = new Set()
  let computed = false
  const walk = (n) => {
    if (!Array.isArray(n)) return
    if ((n[0] === 'str' || n[0] == null) && LANGUAGE_NAMES.has(n[1])) texts.add(n[1])
    if (MUTATE_OPS.has(n[0]) && Array.isArray(n[1]) && n[1][0] === '[]' && memberOf(n[1]) == null || n[0] === '()' && typeof n[1] === 'string' && /^Object\.(?:defineProperty|fromEntries)$/.test(n[1])) computed = true
    const op = n[0], m = n.length > 1 ? memberOf(n[1]) : null
    if (op === ':' && typeof n[1] === 'string') define(defined, n[1])
    // a call through a computed key reads the member as a value first
    if (op === '()' && m != null) {
      ;(n[1][0] === '[]' ? read : called).add(m)
      const counts = passed.get(m), k = argCount(commaList(n[2]))
      if (counts) counts.add(k); else passed.set(m, new Set([k]))
      walk(n[1][1]); for (let i = 2; i < n.length; i++) walk(n[i]); return
    }
    if (MUTATE_OPS.has(op) && m != null) { written.add(m); if (op !== '=') read.add(m); walk(n[1][1]); for (let i = 2; i < n.length; i++) walk(n[i]); return }
    const own = memberOf(n)
    if (own != null) { read.add(own); walk(n[1]); return }
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  for (const r of roots) walk(r)
  // (a name of the language's own that the program spells as a text, where it stores under keys only the run knows)
  if (computed) for (const name of texts) written.add(name)
  return { called, read, written, defined, passed }
}

const roots = () => [...ctx.funcs.list.flatMap(frameRoots), ctx.module.entryInit, ...(ctx.module.moduleInits ?? [])]

/** `Array.prototype.push.call(o, x)` is the builtin's `push` whatever `o` holds under the name (src/prepare/handlers.js
 *  foldPrototypeBorrow): where no object of the program holds one, the plain call of the member. */
export function settleBorrowed() {
  if (!ctx.transform.borrows) return
  const { written, defined } = collectMemberUses()
  for (const root of roots()) walkAst(root, { enter: (n) => {
    if (n[0] === '.' && Array.isArray(n[1]) && n[1][0] === '()' && n[1][1] === BUILTIN_MEMBER && !written.has(n[2]) && !defined.has(n[2])) n[1] = n[1][2]
  } })
}

/** The census of the program as it stands. */
export function collectMemberUses() {
  const uses = usesIn(roots())
  for (const props of ctx.schema.list) for (const prop of props) define(uses.defined, prop)
  for (const entry of ctx.transform.classes?.values() ?? []) for (const name of (entry.members ?? entry.methods).keys()) define(uses.defined, name)
  for (const name of ctx.transform.openMembers ?? []) define(uses.defined, name)
  return uses
}

/** One census per compile, also used to activate coercion helpers. */
export function memberUses() {
  if (ctx.transform.memberUses) return ctx.transform.memberUses
  return ctx.transform.memberUses = collectMemberUses()
}

/** Whether `prop` is a plain slot on every layout of `sids` (a summary view's
 *  `shapesOfExpr`), read and written without user code: a name no class or
 *  literal gives an accessor, or one whose getter and setter no listed layout
 *  holds (as a slot, a class method, or a side slot a derived class installs).
 *  Three's Quaternion has `get x()`: a Vector3's `x` is still a field. */
export function plainMember(view, sids, prop) {
  if (prop === '__proto__') return false
  if (ctx.transform.heldAny || ctx.transform.heldNames?.has(prop)) return false
  if (!ctx.transform.accessorNames?.has(prop) && !ctx.transform.literalAccessorNames?.has(prop)) return true
  if (!sids?.length) return false
  const dynamic = ctx.transform.dynamicAccessorNames?.has(prop) === true
  return ![prop + ACCESSOR_GET, prop + ACCESSOR_SET].some(slot =>
    sids.some(sid => view.layoutMember(sid, slot) || view.layoutSlot(sid, slot) || (dynamic && view.layoutSide(sid, slot))))
}

/** Whether an accessor's slot may hold none where a layout lists it: a literal's which a `delete` may have removed, or
 *  that of a class whose member a deriving one replaces by one of another kind (jzify/classes.js emptySlot). */
export const mayLackAccessor = (prop) => ctx.types.anyDelete && ctx.transform.literalAccessorNames?.has(prop) === true || ctx.transform.emptiedAccessors?.has(prop) === true

/** The member names a conversion calls: ToPrimitive's `[Symbol.toPrimitive]`
 *  (`@@toPrimitive` from jzify on) first, then OrdinaryToPrimitive's. */
export const TO_PRIMITIVE_METHODS = ['@@toPrimitive', 'toString', 'valueOf']
const definesAny = ({ defined, written }, names) => names.some(name => defined.has(name) || written.has(name))
/** Whether some value may hold a function under the conversion's name `name`, stored on it or in its layout's slot, or
 *  answer one by a getter: a converter calls what it finds there (emit/to-primitive.js), and nothing where none may. */
export const mayHoldConversion = (name) => !ctx.summary || ctx.summary.anyMayCall(name) || !!ctx.transform.accessorNames?.has(name)

/** Whether the program defines or stores a conversion method anywhere: the
 *  user conversions ToPrimitive would run (compile/emit/to-primitive.js). */
export const definesToPrimitive = (uses) => definesAny(uses, TO_PRIMITIVE_METHODS) || ctx.transform.openMembers?.has('@@toStringTag') === true
// The heap kinds that are no object's, by the tag of their boxes.
const BUILTIN_TAGS = [[PTR.ARRAY, VAL.ARRAY], [PTR.TYPED, VAL.TYPED], [PTR.MAP, VAL.MAP], [PTR.SET, VAL.SET], [PTR.CLOSURE, VAL.CLOSURE], [PTR.BUFFER, VAL.BUFFER]]
/** Whether a value of the builtin kind `vt` may own one of the members `names`: a store of the program's gives it one, a class over a
 *  typed array has it, or, in the open model, a prototype. A program where none does converts and prints its builtins' values as the
 *  language does, and its helpers ask them for no method. */
export const builtinOwns = (names, vt) => names.some(n => ctx.summary?.memberMayBeOwnOn(n, vt) ?? true) || vt === VAL.TYPED &&
  !!ctx.transform.classes && [...ctx.transform.classes.values()].some(e => e.typed && names.some(n => e.members.has(n) || e.members.has(n + ACCESSOR_GET)))
/** The kinds it holds for, a bit for each tag. */
export const owningTags = (names) => BUILTIN_TAGS.reduce((m, [tag, vt]) => builtinOwns(names, vt) ? m | 1 << tag : m, 0)
/** Whether it defines or stores a `[Symbol.toPrimitive]`: no object of a
 *  program that names none has one, as jzify spells every such key. */
export const definesExoticToPrimitive = (uses) => definesAny(uses, ['@@toPrimitive'])
