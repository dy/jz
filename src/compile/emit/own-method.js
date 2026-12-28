/**
 * The own-property probe a synthesized protocol function makes before it
 * reaches a class's method (to-json.js; to-primitive.js makes the same one):
 * an own property shadows the class's member, callable or not, and only its
 * absence reaches the class. These are intrinsic reads and calls, not source
 * member accesses, so the member census stays valid after synthesis.
 *
 * @module compile/emit/own-method
 */
import print from 'watr/print'
import { ctx, inc, PTR, LAYOUT } from '../../ctx.js'
import { typed, asF64, asI64, ptrTypeEq, block64, temp, tempI64, TOMB_NAN, UNDEF_NAN } from '../../ir.js'
import { emit } from '../../bridge.js'
import { strHashLiteral } from '../../../module/collection.js'
import { BOX_TAG0 } from '../../../layout.js'
import { K, hasTag } from '../../summary/kind.js'
import { unbounded } from '../../summary/contract.js'
import { BUILTIN_MEMBER } from '../../ast.js'
import { heldMember, openObjects } from './open-objects.js'

let builtins = false
/** What `dispatch` emits asks for no member the program put before a builtin's: the call is of the builtin's own. */
export const builtinOnly = (dispatch) => {
  const was = builtins
  builtins = true
  try { return dispatch() } finally { builtins = was }
}

/** Whether an expression's value, of kind `k` (summary/kind.js), may own a function under the name of a builtin's method: one of the
 *  program's stores gives such a value one, or a slot of some object's layout. The modules its lookup reads come with the
 *  answer: a program that holds no text has not asked for them, and their stubs find nothing. */
export function mayOwnMethod(name, k) {
  const may = !builtins && ctx.module.demanded.has('fn') && (ctx.summary.mayCallOwn(name, k) || hasTag(k, K.OBJECT) && ctx.summary.slotMayCall(name))
  if (may) for (const module of ['core', 'string', 'collection']) ctx.module.include(module)
  return may
}

/** An own property named like a builtin shadows it (ES2024 10.1.8.1): the
 *  receiver `objIR`'s own `name` where it holds a closure yields
 *  `onOverride($p, $o)` (`p` its bits), else `onFallback($o)` (both f64). */
export function sidecarOverride(objIR, name, onOverride, onFallback) {
  const o = temp('vo'), p = tempI64('vp')
  return block64(
    ['local.set', `$${o}`, asF64(objIR)],
    ['local.set', `$${p}`, heldFunction(['i64.reinterpret_f64', ['local.get', `$${o}`]], name)],
    ['if', ['result', 'f64'], ['i64.eqz', ['local.get', `$${p}`]],
      ['then', onFallback(o)],
      ['else', onOverride(p, o)]])
}

/** The bits of the function the value `bits` holds of its own under `name`, zero where it holds none: one function of the
 *  module a name, which every call that may reach such a member asks. With `hosts` a host object answers with the host's
 *  method of the name; without `own` it alone is asked. */
export function heldFunction(bits, name, { own = true, hosts = false } = {}) {
  const fn = `__${own ? 'own' : ''}${hosts ? 'host' : ''}_${name}`
  if (ctx.core.stdlib[fn] == null) {
    const key = print(asI64(emit(['str', name])))
    // (stated: the start code builds the layouts' keys for what the module is known to look up, before any text is made)
    ctx.core.stdlibDeps[fn] = [...(own ? ['__dyn_get_expr_t_h', '__ptr_offset'] : []), ...(hosts ? ['__ext_method'] : [])]
    ctx.core.stdlib[fn] = () => heldFunctionWat(fn, name, key, own, hosts)
  }
  inc(fn)
  return ['call', `$${fn}`, bits]
}

// A Number or a string owns no property (string writes drop, module/collection.js), nor does an array whose word before
// its header is zero, here or in the global table (`__dyn_get_t_h` reads the same word). A record's layout that holds the
// key says where its value stands (the layouts are all known by the time the text is asked for); the rest look it up,
// as every one does where a prototype may hold the member behind a slot (jzify/open-model.js).
function heldFunctionWat(fn, name, key, own, hosts) {
  const none = '(return (i64.const 0))', is = (tag) => `(i32.eq (local.get $t) (i32.const ${tag}))`
  const rows = own && !ctx.transform.optimize?.leanRuntime && !openObjects() ? ctx.schema._byProp?.get(name) ?? [] : []
  const holds = ({ id }) => { const k = ctx.summary?.fieldKind(id, name); return k == null || hasTag(k, K.CLOSURE) || unbounded(k) }
  const lo = rows[0]?.id, span = rows.length ? rows[rows.length - 1].id - lo + 1 : 0
  const slots = [...new Set(rows.filter(holds).map(r => r.slot))], to = new Array(span).fill('$rest')
  for (const r of rows) to[r.id - lo] = holds(r) ? `$s${r.slot}` : '$none'
  const table = !span || span > rows.length * 4 + 16 ? '' : `(if ${is(PTR.OBJECT)} (then
      (block $rest (block $none ${slots.map(i => `(block $s${i}`).join(' ')}
        (br_table ${to.join(' ')} $rest (i32.sub (i32.wrap_i64 (i64.and (i64.shr_u (local.get $o) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))) (i32.const ${lo})))
        ${slots.reverse().map(i => `) (local.set $v (i64.load offset=${i * 8} (i32.wrap_i64 (local.get $o)))) (br $found)`).join('\n        ')}) ${none})))`
  return `(func $${fn} (param $o i64) (result i64)
    (local $v i64) (local $t i32)
    (local.set $t (i32.sub (i32.wrap_i64 (i64.shr_u (local.get $o) (i64.const ${LAYOUT.TAG_SHIFT}))) (i32.const ${BOX_TAG0})))
    (if (i32.gt_u (local.get $t) (i32.const ${LAYOUT.TAG_MASK})) (then ${none}))
    (block $found
      ${hosts ? `(if ${is(PTR.EXTERNAL)} (then (local.set $v (call $__ext_method (local.get $o) ${key})) (br $found)))` : ''}
      ${!own ? none : `(if ${is(PTR.STRING)} (then ${none}))
      (if ${is(PTR.ARRAY)} (then
        (local.set $t (call $__ptr_offset (local.get $o)))
        (if (i32.ge_u (local.get $t) (i32.const 16)) (then (if (i64.eqz (i64.load (i32.sub (local.get $t) (i32.const 16)))) (then ${none}))))
        (local.set $t (i32.const ${PTR.ARRAY}))))
      ${table}
      (local.set $v (call $__dyn_get_expr_t_h (local.get $o) ${key} (local.get $t) (i32.const ${strHashLiteral(name)})))`})
    (local.set $t (i32.wrap_i64 (i64.shr_u (local.get $v) (i64.const ${LAYOUT.TAG_SHIFT}))))
    (select (local.get $v) (i64.const 0) (i32.eq ${ctx.linkDemand.external
      ? `(i32.or (local.get $t) (i32.const 1)) (i32.const ${BOX_TAG0 + PTR.EXTERNAL})` : `(local.get $t) (i32.const ${BOX_TAG0 + PTR.CLOSURE})`})))`
}

export function defineOwnMethodOps() {
  // (a receiver alone, no method of it called: itself)
  ctx.core.emit[BUILTIN_MEMBER] = (r) => asF64(emit(r))
  // `r`'s own property `name`, TOMB where it has none
  ctx.core.emit.__own_get = (r, name) => {
    ctx.module.include('collection')
    ctx.module.include('string')
    ctx.runtime.schemaTblConsumed = true
    inc('__dyn_get_t_hm', '__ptr_type')
    const bits = asI64(emit(r))
    return heldMember(r, name, typed(['f64.reinterpret_i64', ['call', '$__dyn_get_t_hm', bits, asI64(emit(name)),
      ['call', '$__ptr_type', bits], ['i32.const', strHashLiteral(name[1])]]], 'f64'))
  }
  ctx.core.emit.__own_missing = (v) => typed(['i64.eq', asI64(emit(v)), ['i64.const', TOMB_NAN]], 'i32')
  ctx.core.emit.__own_callable = (v) => ptrTypeEq(asF64(emit(v)), PTR.CLOSURE)
  // the closure `m` called with `r` as `this`; a program without closures has none to call
  ctx.core.emit.__own_call = (m, r, ...args) => ctx.closure.call
    ? ctx.closure.call(typed(asF64(emit(m)), 'f64'), args, false, false, asF64(emit(r)))
    : typed(['f64.reinterpret_i64', ['i64.const', UNDEF_NAN]], 'f64')
}
