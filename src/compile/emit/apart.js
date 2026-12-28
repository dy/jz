/**
 * What every site of an operation would lay out for a value of no known kind (a method's dispatch over the builtins that
 * have it and what the value holds of its own, a member's read, a typed array made of anything), as one function of the
 * module: the operation's own emitter run over parameters nothing is known of, in a frame of its own. A site is the call.
 * An unoptimized build has no other form, and a program that asks for accessors, where any read may run a getter, takes
 * it wherever no loop runs the site.
 *
 * @module compile/emit/apart
 */
import print from 'watr/print'
import { T, walkAst } from '../../ast.js'
import { ctx, exprText, inc, strictCode, warnDeopt } from '../../ctx.js'
import { asF64, isInPieces, mintsBigint, typed } from '../../ir.js'
import { storedValue } from '../../bridge.js'
import { isPresentNumber, valTypeOf } from '../../kind.js'
import { VAL } from '../../reps.js'
import { unboundedPresent } from '../../summary/contract.js'
import { BOOL, K, NUMBER, STRING, tagOf } from '../../summary/kind.js'
import { enterActiveFunction, restoreActiveFunction } from '../active-function.js'
import { mintTypedStoragePlan } from '../typed-storage-plan.js'
import { kindOf } from './method-presence.js'
import { openObjects } from './open-objects.js'

/** The receiver of such a function, and what it holds under the member's name, which its caller has read (`lent`). */
export const RECEIVER = `${T}mr`, LENT = `${T}mh`
const ARGUMENT = `${T}ma`

/** Whether what a site would lay out for any value stands in a function of the module here. */
export const laidApart = () => !ctx.transform.optimize?.inlineDynCalls || openObjects() && !ctx.func.stack.some(f => f.loop)
/** Whether an operation's own emitter is run in one here. */
export const isApart = () => laidApart() && !strictCode() && !ctx.func.current?.apart && !ctx.func.current?.dispatcher
/** Whether nothing is known of what `node` holds but that it may be there. */
export const isAnything = (node) => valTypeOf(node) == null && unboundedPresent(kindOf(node)) && !isInPieces(node)

// The kinds of an argument the function is told, with a literal of each: what it does beside them is the same for any value.
const TOLD = new Map([[NUMBER, [VAL.NUMBER, 0]], [STRING, [VAL.STRING, ['str', '']]], [BOOL, [VAL.BOOL, ['bool', 0]]]])
/** What a function is told of the arguments `args`, or null where one is read at the site: a function written there, which may
 *  run in place of a call, and a RegExp, whose program is the compiler's. */
export const toldOf = (args) => {
  const kinds = args.map(kindOf)
  return args.some((a, i) => Array.isArray(a) && a[0] === '=>' || tagOf(kinds[i]) === K.REGEX) ? null
    : kinds.map((k, i) => TOLD.has(k) && (k !== NUMBER || isPresentNumber(ctx, args[i])) ? k : 0)
}

/** The function `key`, made of `build(args)`, which emits the operation over RECEIVER, where `receives` says it has one, and the
 *  names `args`. With `lends`, the receiver is present, and what the operation reads of it ahead of its arguments
 *  (`lentMember`) is one more parameter behind it, where it reads anything: `lent(bits)` is the read. */
export function apartFn(key, told, build, { receives = true, lends = false } = {}) {
  const made = ctx.funcs.apart ??= new Map()
  let fn = made.get(key)
  if (!fn) made.set(key, fn = madeApart(`__apart${made.size}_${/\w+/.exec(key)?.[0] ?? 'member'}`, told, build, receives, lends))
  inc(fn.name)
  return fn
}
function madeApart(name, told, build, receives, lends) {
  const args = told.map((_, i) => ARGUMENT + i), names = receives ? [RECEIVER, ...args] : args
  const sig = { params: names.map(name => ({ name, type: 'f64' })), results: ['f64'], apart: { lends, lent: null, said: [] } }
  const previous = enterActiveFunction(ctx, { sig }, 0), view = ctx.summary.at(sig)
  mintTypedStoragePlan(ctx, sig, sig, null, null)
  if (receives) view.alias(RECEIVER, null, lends)
  args.forEach((a, i) => {
    const kind = TOLD.get(told[i])
    view.alias(a, kind ? kind[1] : null, false)
    if (kind) ctx.func.localValTypesOverlay.set(a, kind[0])
  })
  if (ctx.plans.bigint) for (const name of names) mintsBigint(name, true)
  try {
    const ir = build(args), { lent, said } = sig.apart, params = names.map(name => ['param', '$' + name, 'f64'])
    if (lent) params.splice(1, 0, ['param', '$' + LENT, 'i64'])
    // (the text keeps no mark of a node: what a read may be made of, optimize/devirt.js, is told beside it, by its place among the calls)
    let calls = 0
    walkAst(ir, { enter: (n) => { if (n[0] === 'call') { if (n.dvProp !== undefined) (ctx.funcs.apartReads ??= new Map()).set(`${name} ${calls}`, n.dvProp); calls++ } } })
    ctx.core.stdlib[name] = print(['func', `$${name}`, ...params, ['result', ir.type], ...[...ctx.func.locals].map(([n, type]) => ['local', '$' + n, type]), ir])
    return { name, type: ir.type, ptrKind: ir.ptrKind, ptrAux: ir.ptrAux, lent, said }
  } finally {
    for (const name of names) view.unalias(name)
    restoreActiveFunction(ctx, previous)
  }
}
/** The call of `fn` over `before` (its receiver, the value of `obj`, and what it is lent) and the values of `args`. */
export const apartCall = (fn, before, args, obj = null) => {
  for (const [code, message, meta] of fn.said) warnDeopt(code, message.replaceAll(RECEIVER, exprText(obj) ?? '<expr>'), meta)
  const call = typed(['call', `$${fn.name}`, ...before, ...args.map(a => asF64(storedValue(a)))], fn.type)
  if (fn.ptrKind != null) { call.ptrKind = fn.ptrKind; if (fn.ptrAux != null) call.ptrAux = fn.ptrAux }
  return call
}
/** Whether the code being emitted is lent what it reads of its receiver. */
export const isLent = () => ctx.func.current?.apart?.lends === true
/** The bits of the member the receiver holds, read by `read(bits)`: what such a function is lent, and any other code reads. */
export const lentMember = (read, bits) => {
  if (!isLent()) return read(bits)
  const own = ctx.func.current.apart
  own.lent = read
  return ['local.get', '$' + LENT]
}
