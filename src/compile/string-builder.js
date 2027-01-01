/**
 * A build's buffer has one reference.
 *
 * `s = s + x` over a plain local or a module's binding appends through the binding's value
 * (module/string.js `__sb_append`): a value that names a buffer as its own (layout.js
 * STR_CAP_BIT) has the units written past its length, and is the append's result again. A
 * string is otherwise never written, so no second value may name that buffer. Here, over
 * the emitted module, every read of such a binding is sealed, the bit cleared in the value
 * read and in the binding (`__sb_seal`), but the reads that keep nothing: the next append
 * then copies into a buffer of its own, and the string the reader holds stays what it was.
 *
 * A read keeps nothing at the append itself (the binding its first operand, the binding
 * written with its result), under a runtime call that neither returns its operand nor
 * stores it (READS), and where its bits are only looked at: under a comparison, or under
 * integer arithmetic that ends in a comparison or in the address of a load (the tests of a
 * string's form, its length and its units read in line). Any other instruction over the read
 * may keep it (a call, a store, a write of another binding, a box put together again, the
 * function's result), and is not asked what it does: a reader the rules do not name costs
 * a copy, never a string.
 *
 * What the append's later operands run comes after the binding was read for it. Over a
 * local only those operands can reach it: one that seals or writes the local leaves that
 * read stale, so it is sealed too. Over a module's binding a call among them can: that
 * append hands the runtime the binding as it is after them as well (`__sb_append_at`), which
 * writes through the first read only where the two are one value. An append whose result
 * goes anywhere but back into the binding it read (a `local.tee` whose value is used, an
 * operand that is no plain read) has its result sealed.
 *
 * The pass is the whole of the rule: the emitter marks nothing and proves nothing, and a
 * pass after this one moves values as the instructions here say. (One site of the emitter
 * is shaped for it: a statement's append to a module's binding asks whether the value is a
 * running call's of the binding, not of a copy in a local: emit/dispatch.js emitSite.)
 */
import { ctx } from '../ctx.js'
import { typed } from '../ir.js'

const isArr = Array.isArray
const APPEND_NAMES = ['__sb_append', '__sb_append_long', '__sb_append_at', '__sb_append_at_long', '__sb_append_unit', '__sb_append_part']
const APPENDS = new Set(APPEND_NAMES.map(n => '$' + n))
/** Whether the program builds a string in a binding: the runtime's walks then know a build's buffer. */
export const buildsOn = () => APPEND_NAMES.some(n => ctx.core.includes.has(n))
// Runtime calls that read their string operands and keep none: a length, a unit, a
// comparison, a search, and the concatenations that copy both sides into a string of their own.
const READS = new Set([
  '$__str_length', '$__char_at', '$__str_idx', '$__str_chr', '$__str_eq', '$__str_cmp', '$__str_hash', '$__is_str_key',
  '$__str_indexof', '$__str_lastindexof', '$__str_startswith', '$__str_endswith',
  '$__str_concat_fresh', '$__str_concat_raw_fresh', '$__str_concat_raw_fresh_long',
  ...APPENDS,
  // (whether a stored value is a running call's, and the log of the values a module's bindings took)
  '$__esc_new', '$__esc_root',
])
// What an instruction does with an operand's value: it may keep it, it hands it on within
// its own result (whoever reads that decides), or it reads it and keeps none.
const KEEP = 0, HAND = 1, READ = 2
// (a block's result is its last instruction's, and whoever reads the block decides)
const DOES = new Map([['drop', READ], ['i64.reinterpret_f64', HAND], ['block', HAND]])
const does = (op) => {
  let d = DOES.get(op)
  if (d !== undefined) return d
  const dot = op.indexOf('.'), type = op.slice(0, dot), f = op.slice(dot + 1), two = f.slice(0, 2)
  const order = (two === 'lt' || two === 'gt' || two === 'le' || two === 'ge') && (f.length === 2 || f.length === 4 && f[2] === '_')
  d = dot < 0 ? KEEP
    : f === 'eq' || f === 'ne' || f === 'eqz' || order || f.startsWith('load') ? READ
    : (type === 'i32' || type === 'i64') && !f.startsWith('store') ? HAND
    : KEEP
  DOES.set(op, d)
  return d
}

// A binding by the instruction that reads it: a local's name, or a global's behind a mark
// (the two share no namespace).
const GLOBAL = 'g:'
const place = (n) => !isArr(n) ? null : n[0] === 'local.get' ? n[1] : n[0] === 'global.get' ? GLOBAL + n[1] : null
const written = (n) => n[0] === 'local.set' || n[0] === 'local.tee' ? n[1] : n[0] === 'global.set' ? GLOBAL + n[1] : null
/** The binding `n` reads, as a value or as its bits. */
const readOf = (n) => place(isArr(n) && n[0] === 'i64.reinterpret_f64' ? n[1] : n)
const isAppend = (n) => isArr(n) && n[0] === 'call' && APPENDS.has(n[1])
/** The binding `n` appends to as its own: `(local.set $s (call $__sb_append (… $s) …))`. */
const ownAppend = (n) => {
  if (!isArr(n) || !isAppend(n[2])) return null
  const to = written(n)
  return to != null && readOf(n[2][2]) === to ? to : null
}
const writes = (n, to) => isArr(n) && (written(n) === to || n.some(c => writes(c, to)))
const appends = (n) => isArr(n) && (isAppend(n) || n.some(appends))

const seal = (v) => typed(['call', '$__sb_seal', v], 'f64')
const read = (to) => typed(to.startsWith(GLOBAL) ? ['global.get', to.slice(GLOBAL.length)] : ['local.get', to], 'f64')
const sealed = (to) => to.startsWith(GLOBAL)
  ? typed(['block', ['result', 'f64'], ['global.set', to.slice(GLOBAL.length), seal(read(to))], read(to)], 'f64')
  : typed(['local.tee', to, seal(read(to))], 'f64')

/** Seal the reads of the bindings the functions `funcs` build strings in; `include` links the seal. */
export function sealBuilds(funcs, include) {
  include('__sb_seal')
  // a module's binding is built wherever any function appends to it
  const globals = new Set()
  const find = (n, into, all) => {
    const to = ownAppend(n)
    if (to != null && (all || to.startsWith(GLOBAL))) into.add(to)
    for (const c of n) if (isArr(c)) find(c, into, all)
  }
  for (const fn of funcs) if (isArr(fn)) find(fn, globals, false)
  for (const fn of funcs) if (isArr(fn) && fn[0] === 'func' && (globals.size || appends(fn))) {
    const builds = new Set(globals)
    find(fn, builds, true)
    sealFunc(fn, builds)
  }
}

function sealFunc(fn, builds) {
  // `kept`: whether what reads p[i] may keep the value.
  const operand = (p, i, kept) => {
    const c = p[i]
    if (!isArr(c)) return
    const from = place(c)
    if (from != null) { if (kept && builds.has(from)) p[i] = sealed(from); return }
    if (c[0] === 'call' && c[1] === '$__sb_seal') return
    visit(c, kept)
    // an append that is no binding's own: its result is a plain string
    if (isAppend(c)) p[i] = seal(c)
  }
  const visit = (n, kept) => {
    const to = ownAppend(n)
    if (to != null) {
      const call = n[2], at = call[1].startsWith('$__sb_append_at')
      // (`__sb_append_at`: the binding read first, its length then, and read again after the operand)
      for (let i = 3; i < call.length - (at ? 1 : 0); i++) operand(call, i, false)
      if (!at && call.some((c, i) => i > 2 && writes(c, to))) operand(call, 2, true)
      if (n[0] === 'local.tee' && kept) n[2] = seal(call)
      return
    }
    const d = n[0] === 'call' || n[0] === 'return_call' ? (READS.has(n[1]) ? READ : KEEP) : typeof n[0] === 'string' ? does(n[0]) : KEEP
    const k = d === KEEP || d === HAND && kept
    // an append's first operand is the value it may write through: one that is no binding's own is read sealed
    for (let i = 1; i < n.length; i++) operand(n, i, k || isAppend(n) && i === 2)
  }
  visit(fn, true)
}
