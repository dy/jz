/**
 * The member names the program uses, by position: called (`o.m(…)`), read
 * (`o.m`, `o["m"]`), stored (`o.m = v`), defined (literal/class fields and
 * methods). A census of the source as it stands; `memberUses` keeps one per
 * compile for emission, which synthesizes no new source member access. The plan
 * takes a fresh one before it rewrites bodies: whether the program defines a
 * conversion (`definesToPrimitive`) decides, before emission, whether an
 * arithmetic operator over a value of unknown kind may run user code.
 */
import { ctx } from './ctx.js'
import { frameRoots } from './function.js'
import { ACCESSOR_GET, ACCESSOR_SET, MUTATE_OPS } from './ast.js'

const isAccessorSlot = (name) => name.endsWith(ACCESSOR_GET) || name.endsWith(ACCESSOR_SET)

const define = (defined, name) => {
  defined.add(name)
  if (typeof name === 'string' && isAccessorSlot(name))
    defined.add(name.slice(0, -ACCESSOR_GET.length))
}

/** The member names the nodes `roots` use: { called, read, written, defined }, and `passed`:
 *  the most arguments a call of each member writes out (no spread). */
export function usesIn(roots) {
  const called = new Set(), read = new Set(), written = new Set(), defined = new Set(), passed = new Map()
  const count = (args) => args == null ? 0 : Array.isArray(args) && args[0] === ',' ? args.length - 1 : 1
  // `o.m` and `o["m"]` name the member alike
  const memberOf = (n) => !Array.isArray(n) ? null
    : (n[0] === '.' || n[0] === '?.') && typeof n[2] === 'string' ? n[2]
    : n[0] === '[]' && Array.isArray(n[2]) && (n[2][0] === 'str' || n[2][0] == null) && typeof n[2][1] === 'string' ? n[2][1] : null
  const walk = (n) => {
    if (!Array.isArray(n)) return
    const op = n[0], m = n.length > 1 ? memberOf(n[1]) : null
    if (op === ':' && typeof n[1] === 'string') define(defined, n[1])
    // a call through a computed key, or an optional call, reads the member as a value first
    if ((op === '()' || op === '?.()') && m != null) {
      ;(n[1][0] === '[]' || op === '?.()' ? read : called).add(m)
      const k = count(n[2])
      if (k > (passed.get(m) ?? 0)) passed.set(m, k)
      walk(n[1][1]); for (let i = 2; i < n.length; i++) walk(n[i]); return
    }
    if (MUTATE_OPS.has(op) && m != null) { written.add(m); if (op !== '=') read.add(m); walk(n[1][1]); for (let i = 2; i < n.length; i++) walk(n[i]); return }
    const own = memberOf(n)
    if (own != null) { read.add(own); walk(n[1]); return }
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  for (const r of roots) walk(r)
  return { called, read, written, defined, passed }
}

/** The census of the program as it stands. */
export function collectMemberUses() {
  const uses = usesIn([...ctx.funcs.list.flatMap(frameRoots), ctx.module.entryInit, ...(ctx.module.moduleInits ?? [])])
  for (const props of ctx.schema.list) for (const prop of props) define(uses.defined, prop)
  for (const entry of ctx.transform.classes?.values() ?? []) for (const name of entry.methods.keys()) define(uses.defined, name)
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
  if (!ctx.transform.accessorNames?.has(prop) && !ctx.transform.literalAccessorNames?.has(prop)) return true
  if (!sids?.length) return false
  const dynamic = ctx.transform.dynamicAccessorNames?.has(prop) === true
  return ![prop + ACCESSOR_GET, prop + ACCESSOR_SET].some(slot =>
    sids.some(sid => view.layoutMember(sid, slot) || view.layoutSlot(sid, slot) || (dynamic && view.layoutSide(sid, slot))))
}

/** The member names a conversion calls: ToPrimitive's `[Symbol.toPrimitive]`
 *  (`@@toPrimitive` from jzify on) first, then OrdinaryToPrimitive's. */
export const TO_PRIMITIVE_METHODS = ['@@toPrimitive', 'toString', 'valueOf']
const definesAny = ({ defined, written }, names) => names.some(name => defined.has(name) || written.has(name))
/** Whether the program defines or stores a conversion method anywhere: the
 *  user conversions ToPrimitive would run (compile/emit/to-primitive.js). */
export const definesToPrimitive = (uses) => definesAny(uses, TO_PRIMITIVE_METHODS)
/** Whether it defines or stores a `[Symbol.toPrimitive]`: no object of a
 *  program that names none has one, as jzify spells every such key. */
export const definesExoticToPrimitive = (uses) => definesAny(uses, ['@@toPrimitive'])
