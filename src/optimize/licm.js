/**
 * Loop-invariant code motion family: the shared invariance/purity predicate
 * (computeLoopInvariance, consumed by both splitLoopPrivateScratch and
 * hoistInvariantLoop), which asks the module's effects (optimize/effects.js) what a
 * call in the loop may write, the two loop-shape hoists (splitLoopPrivateScratch,
 * hoistInvariantLoop), invariant Number threshold snapping (narrowLoopBound), the
 * entry-hoisted pointer-offset snapshot (hoistInvariantPtrOffset), and straight-line
 * scalar-load CSE (cseScalarLoad).
 *
 * Allocating helpers cannot be speculated before zero-trip loops or crossed by allocator-global
 * reads.
 *
 * @module optimize/licm
 */
import { LAYOUT, TYPED_ELEM_VIEW_FLAG } from '../../layout.js'
import { findBodyStart, writtenLocals, buildRefcount, nextLocalId } from '../ir.js'
import { T, cloneNode, walkAst } from '../ast.js'
import { hoistInvariants, isMemWrite } from 'watr/optimize'
import { NO_MODULE } from './effects.js'
import { trapsOp } from './op-sets.js'
import { HEADER_STORE_FREE, carry } from './address.js'

/**
 * Hoist `(call $__ptr_offset (local.get $X))` to a function-entry snapshot
 * when X is an f64-NaN-boxed parameter that's never reassigned and only ever
 * passed to calls that move no block. Aos-style hot loops read `rows[i]` once per
 * iteration; without this, V8 keeps re-extracting the offset each time.
 *
 * Safety: __ptr_offset on an Array follows the realloc-forwarding chain. Once
 * a function commits to "this param won't realloc inside me", caching is
 * sound for the duration: a callee that may write a header (`fx.header`) may
 * move X's block, and invalidates hoisting.
 */
// The calls the vectorizer's loop scaffold lets a hoisted preamble make
// (vectorize/scaffold.js, its own file: a list it reads, not an effect of a call).
export const SAFE_OFFSET_CALLS = new Set(['$__ptr_offset', '$__ptr_offset_fwd', '$__ptr_type', '$__ptr_aux', '$__len', '$__jss_length', '$__jss_charCodeAt'])

export function hoistInvariantPtrOffset(fn, fx = NO_MODULE) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return

  const params = new Set()
  for (let i = 2; i < fn.length; i++) {
    const c = fn[i]
    if (!Array.isArray(c)) continue
    if (c[0] !== 'param') continue
    if (typeof c[1] === 'string' && c[2] === 'f64') params.add(c[1])
  }
  if (!params.size) return

  const sites = new Map()
  const unsafe = new Set()

  const inspect = (node, parent, pi) => {
    if (!Array.isArray(node)) return
    const op = node[0]

    if (op === 'local.set' || op === 'local.tee') {
      if (typeof node[1] === 'string' && params.has(node[1])) unsafe.add(node[1])
      return
    }

    if (op === 'call') {
      const callee = node[1]
      if (callee === '$__ptr_offset' && node.length === 3) {
        const a = node[2]
        // Post-i64 migration: arg may be (i64.reinterpret_f64 (local.get X)).
        const inner = (Array.isArray(a) && a[0] === 'i64.reinterpret_f64' && a.length === 2) ? a[1] : a
        if (Array.isArray(inner) && inner[0] === 'local.get' && typeof inner[1] === 'string' && params.has(inner[1])) {
          let arr = sites.get(inner[1])
          if (!arr) { arr = []; sites.set(inner[1], arr) }
          arr.push({ parent, idx: pi })
          return false
        }
      }
      const isSafe = !fx.header(callee)
      for (let i = 2; i < node.length; i++) {
        const arg = node[i]
        const inner = (Array.isArray(arg) && arg[0] === 'i64.reinterpret_f64' && arg.length === 2) ? arg[1] : arg
        if (Array.isArray(inner) && inner[0] === 'local.get' && typeof inner[1] === 'string' && params.has(inner[1])) {
          if (!isSafe) unsafe.add(inner[1])
        }
      }
      return
    }

    if (op === 'call_indirect' || op === 'call_ref') {
      for (let i = 1; i < node.length; i++) {
        const arg = node[i]
        if (Array.isArray(arg) && arg[0] === 'local.get' && typeof arg[1] === 'string' && params.has(arg[1])) unsafe.add(arg[1])
      }
      return
    }
  }

  for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: inspect })

  if (sites.size === 0) return

  let hoistId = nextLocalId(fn, 'po')

  const newLocals = []
  const snaps = []
  for (const [X, arr] of sites) {
    if (unsafe.has(X)) continue
    if (arr.length < 2) continue
    const tLocal = `$__po${hoistId++}`
    newLocals.push(['local', tLocal, 'i32'])
    snaps.push(['local.set', tLocal, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', X]]]])
    for (const { parent, idx } of arr) {
      parent[idx] = ['local.get', tLocal]
    }
  }

  if (newLocals.length) fn.splice(bodyStart, 0, ...newLocals, ...snaps)
}


// Non-trapping, side-effect-free ops whose result is a pure function of their
// operands. Hoisting one to the pre-header is sound iff its operands are loop-
// invariant: same value every iteration, no traps, no memory/global effects.
// DELIBERATELY EXCLUDES trapping ops — i32/i64 div_s/u & rem_s/u (trap on 0),
// non-saturating trunc_f64 (trap on overflow/NaN) — because hoisting a trap to
// the pre-header would fire it even when the loop runs zero times. Loads and
// calls are NOT here; they are admitted by `pureGiven` only under the loop's
// effect-summary barriers (cell loads with no aliasing store/call; the read-only
// __ptr_* call whitelist with no other call).
// Boxed-capture cells are `freshLocal`-generated, so the name carries the T
// (U+E000) prefix: `$<T>cell_<var>`. Built from the constant — a hand-typed
// `'$cell_'` literal silently omits the invisible T and never matches.
const CELL_PREFIX = '$' + T + 'cell_'

// The ops worth a hoist out of any loop: a load, a call, a saturating truncation, a
// `select`. Plain arithmetic is hoisted too, where no lift still reads it in place
// (hoistInvariantLoop, its `everyLoop`): V8 hoists none of it out of a wasm loop
// itself. Measured on Node 25.9 (Turboshaft, `--print-wasm-code`, an M4): in
// `for (i < n) s = s * 0.5 + a * b + i` the product stays in the loop body; V8
// unrolls the loop four times and computes `a * b` once per unrolled pass, and a
// body too large to unroll computes it every round.
const HARD_OPS = new Set([
  'i64.trunc_sat_f64_s', 'i64.trunc_sat_f64_u', 'i32.trunc_sat_f64_s', 'i32.trunc_sat_f64_u',
  'select', 'f64.load', 'f32.load', 'i32.load', 'call',
])
// Cache subtree profitability within one invocation only. The driver rewrites
// nodes between invocations; retaining these answers across that boundary is stale.
const hasHardOp = (n, cache) => {
  if (!Array.isArray(n)) return false
  if (cache) { const hit = cache.get(n); if (hit !== undefined) return hit }
  let found = HARD_OPS.has(n[0])
  for (let i = 1; !found && i < n.length; i++) found = hasHardOp(n[i], cache)
  if (cache) cache.set(n, found)
  return found
}

// The inline typed-array base decode `(i32.wrap_i64 (i64.and (i64.reinterpret_f64
// (local|global X)) 0xFFFFFFFF))` — what `typedBase` emits for a NaN-boxed pointer.
// V8's wasm tier does NOT reliably LICM this i64 reinterpret chain, and it carries no
// HARD_OP, so without this it stays per-element inside the loop. It is the typed-read
// equivalent of the `__ptr_offset` call (a HARD_OP) that hoistGlobalPtrOffset hoists at
// function scope; admitting it here also covers a pointer reassigned ELSEWHERE in the
// function (the ping-pong double-buffer `a = b` in wireworld / any CA), where the base
// is invariant within each loop but not function-wide.
const isPtrBaseDecode = (n) =>
  Array.isArray(n) && n[0] === 'i32.wrap_i64' && n.length === 2 &&
  Array.isArray(n[1]) && n[1][0] === 'i64.and' && n[1].length === 3 &&
  Array.isArray(n[1][2]) && n[1][2][0] === 'i64.const' &&
  (typeof n[1][2][1] === 'string' ? Number(n[1][2][1]) : n[1][2][1]) === LAYOUT.OFFSET_MASK &&
  Array.isArray(n[1][1]) && n[1][1][0] === 'i64.reinterpret_f64' && n[1][1].length === 2 &&
  Array.isArray(n[1][1][1]) && (n[1][1][1][0] === 'local.get' || n[1][1][1][0] === 'global.get')

const PURE_LICM_OPS = new Set([
  'f64.add', 'f64.sub', 'f64.mul', 'f64.div', 'f64.neg', 'f64.abs', 'f64.sqrt',
  'f64.min', 'f64.max', 'f64.ceil', 'f64.floor', 'f64.trunc', 'f64.nearest', 'f64.copysign',
  'f32.add', 'f32.sub', 'f32.mul', 'f32.div', 'f32.neg', 'f32.abs', 'f32.sqrt',
  'f32.min', 'f32.max', 'f32.ceil', 'f32.floor', 'f32.trunc', 'f32.nearest', 'f32.copysign',
  'i32.add', 'i32.sub', 'i32.mul', 'i32.and', 'i32.or', 'i32.xor',
  'i32.shl', 'i32.shr_s', 'i32.shr_u', 'i32.rotl', 'i32.rotr', 'i32.clz', 'i32.ctz', 'i32.popcnt', 'i32.eqz',
  'i64.add', 'i64.sub', 'i64.mul', 'i64.and', 'i64.or', 'i64.xor',
  'i64.shl', 'i64.shr_s', 'i64.shr_u', 'i64.rotl', 'i64.rotr', 'i64.eqz',
  'f64.eq', 'f64.ne', 'f64.lt', 'f64.gt', 'f64.le', 'f64.ge',
  'f32.eq', 'f32.ne', 'f32.lt', 'f32.gt', 'f32.le', 'f32.ge',
  'i32.eq', 'i32.ne', 'i32.lt_s', 'i32.lt_u', 'i32.gt_s', 'i32.gt_u', 'i32.le_s', 'i32.le_u', 'i32.ge_s', 'i32.ge_u',
  'i64.eq', 'i64.ne', 'i64.lt_s', 'i64.lt_u', 'i64.gt_s', 'i64.gt_u', 'i64.le_s', 'i64.le_u', 'i64.ge_s', 'i64.ge_u',
  'f64.convert_i32_s', 'f64.convert_i32_u', 'f64.convert_i64_s', 'f64.convert_i64_u',
  'i32.trunc_sat_f64_s', 'i32.trunc_sat_f64_u', 'i64.trunc_sat_f64_s', 'i64.trunc_sat_f64_u',
  'i32.wrap_i64', 'i64.extend_i32_s', 'i64.extend_i32_u',
  'f64.reinterpret_i64', 'i64.reinterpret_f64', 'f32.reinterpret_i32', 'i32.reinterpret_f32',
  'f64.promote_f32', 'f32.demote_f64', 'select',
])

const NUMERIC_INDEX = /^(i32|i64)\.trunc(_sat)?_f64_[su]$/, TEST_OP = /^[if](32|64)\.(eqz?|ne|[lg][te](_[su])?)$/
// The buffers a function's addresses are proven pairwise distinct among: its
// typed-array parameters every caller passes fresh (plan/literals.js
// analyzeParamDistinctness) and the module bindings that only hold buffers of
// their own (analyzeFreshTypedGlobals, `freshGlobals`), keyed `global $name`.
const distinctBases = (fn, freshGlobals) => {
  const params = fn.distinctParams || null
  if (!freshGlobals) return params
  // (asked a name at a time: the list of a program's arrays is no fact of a function that names none of them)
  return { has: (base) => !!params && params.has(base) || base.startsWith('global ') && freshGlobals.has(base.slice(7)) }
}

// Resolve an address to one parameter through pure arithmetic and single-def
// locals. Closed numeric recurrences (constants and their own prior value only)
// contribute no buffer root. Other multi-def locals, loads, calls and globals
// have unknown origins and block alias-based motion.
function buildBaseParamOf(fn, bodyStart, distinctParams, freshGlobals) {
  if (!distinctParams) return () => null
  const paramNames = new Set()
  for (let i = 2; i < bodyStart; i++)
    if (Array.isArray(fn[i]) && fn[i][0] === 'param' && typeof fn[i][1] === 'string') paramNames.add(fn[i][1])
  const definitions = new Map()
  const recordDef = n => {
    if (n[0] !== 'local.set' && n[0] !== 'local.tee') return
    let values = definitions.get(n[1])
    if (!values) definitions.set(n[1], values = [])
    values.push(n[2])
  }
  for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: recordDef })
  const scalarRecurrence = (n, name) => {
    if (!Array.isArray(n)) return true
    if (n[0].endsWith('.const')) return true
    if (n[0] === 'local.get') return n[1] === name
    if (!PURE_LICM_OPS.has(n[0])) return false
    for (let i = 1; i < n.length; i++) if (!scalarRecurrence(n[i], name)) return false
    return true
  }
  return addr => {
    const found = new Set(), seen = new Set()
    let bad = false
    const visit = (n, parent) => {
      if (bad || !Array.isArray(n)) return
      const op = n[0]
      if (op.endsWith('.const')) return
      // A number, an answer or a number's integer (an element index): no buffer
      // root is one, whatever it was computed from. A root reaches an address
      // as a word, or as the bits of the box that holds it (`i64.reinterpret_f64`).
      if (freshGlobals && (NUMERIC_INDEX.test(op) || TEST_OP.test(op) || (op.startsWith('f64.') && parent !== 'i64.reinterpret_f64'))) return
      if (op === 'local.get') {
        const name = n[1]
        if (paramNames.has(name)) { found.add(name); return }
        const values = definitions.get(name)
        if (!values || values.every(v => scalarRecurrence(v, name))) return
        // A parameter assignment mixed with a literal address can alias a
        // different buffer. Never turn that union into one parameter root.
        if (values.length !== 1 || seen.has(name)) { bad = true; return }
        seen.add(name)
        visit(values[0], parent)
        seen.delete(name)
        return
      }
      // a module binding that holds only buffers of its own (its root, by its name in the distinct set)
      if (op === 'global.get') { if (freshGlobals?.has(n[1])) found.add(`global ${n[1]}`); else bad = true; return }
      // An emitted conversion may stage its operand in a value block. Trace
      // every statement's origins as well as the result; this does not make
      // those statements pure or permit a load/call to supply an offset.
      if (op !== 'block' && op !== 'result' && op !== 'local.set' && op !== 'local.tee' && !PURE_LICM_OPS.has(op)) { bad = true; return }
      for (let i = 1; i < n.length; i++) visit(n[i], op)
    }
    visit(addr, null)
    return !bad && found.size === 1 ? [...found][0] : null
  }
}

// Per-loop invariance/purity analysis — the single proven predicate both LICM passes share.
// Scans the loop into an effect summary (locals/globals it writes, cells/buffers it stores to,
// the calls it makes and what they may write, direct stores, v128 ops), then closes
// `pureGiven(node, bound)` over it: true iff `node` is side-effect-free AND loop-invariant,
// given that the locals in `bound` are private to the candidate (a `local.get` of a bound
// local reads the in-subtree teed invariant; a free `local.get` must be unwritten by the
// loop). Memory leaves are admitted only under the summary: a `$__cell_`/distinct-param load
// iff no aliasing store and no call that writes memory; a helper call by what it reads.
// The read of a binding that holds a present array (compile/emit-func.js
// `presentArrays`, a stable-header name too), bare or under the box coercions:
// a header word at a fixed distance from it is a valid address in every
// iteration, so reading it ahead of the loop cannot trap.
// A local written once in the function is what its one write holds (`$_pg`
// copies of a global, the hoists' own snaps); the forwarding hop (ir/pointers.js
// fwdOffsetIR's value form) of a present pointer is a present pointer.
const presentPtr = (n, names, defs, depth = 0) => {
  if (!names || depth > 8) return false
  while (Array.isArray(n) && n.length === 2 && (n[0] === 'i32.wrap_i64' || n[0] === 'i64.reinterpret_f64' || n[0] === 'f64.reinterpret_i64')) n = n[1]
  if (!Array.isArray(n)) return false
  if (n[0] === 'global.get') return names.has(n[1])
  if (n[0] === 'local.get') {
    if (names.has(n[1])) return true
    const def = defs?.get(n[1])
    return def != null && def !== MULTI && presentPtr(def, names, defs, depth + 1)
  }
  if (n[0] === 'if' && n.length === 5 && n[1]?.[0] === 'result' && n[2]?.[0] === 'i32.eq' &&
      n[3]?.[0] === 'then' && n[3][1]?.[0] === 'call' && n[3][1][1] === '$__ptr_offset_fwd' && n[4]?.[0] === 'else')
    return presentPtr(n[4][1], names, defs, depth + 1)
  return false
}
const MULTI = Symbol('multi-def')
// Each local's one defining value, or MULTI where the function writes it more than once.
const singleDefs = (fn, bodyStart) => {
  const defs = new Map()
  const note = (node) => {
    if (!Array.isArray(node)) return
    if ((node[0] === 'local.set' || node[0] === 'local.tee') && typeof node[1] === 'string')
      defs.set(node[1], defs.has(node[1]) ? MULTI : node[2])
  }
  for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: note })
  return defs
}

// A word of a view's descriptor: its byte length at 0, its data address at 4
// (module/typedarray.js typedDataAddr, typedLen), read through the local that
// holds the view. `views` names those locals (compile/emit-func.js).
const viewWord = (node, views) => {
  if (!views || node[0] !== 'i32.load') return null
  let a = node[node.length - 1], at = 0
  if (node.length === 3) { const m = typeof node[1] === 'string' && /^offset=(\d+)$/.exec(node[1]); if (!m) return null; at = +m[1] }
  else if (node.length !== 2) return null
  if (Array.isArray(a) && a[0] === 'i32.add' && a.length === 3 && Array.isArray(a[2]) && a[2][0] === 'i32.const') { at += Number(a[2][1]); a = a[1] }
  return (at === 0 || at === 4) && Array.isArray(a) && a[0] === 'local.get' && typeof a[1] === 'string' && views.has(a[1]) ? a : null
}

// Mixed owned/view receivers keep their box. Match typedarray.js's complete
// data select, not its load alone: for an owned array that load reads address
// zero, whose value may change but is discarded. Both data and length are
// immutable for a present typed array, including an empty one. Requiring the
// same receiver in every operand also preserves the select's eager safety.
const mixedTypedWord = (node, present) => {
  if (!present?.size) return null
  const constant = (n, op, value) => Array.isArray(n) && n.length === 2 && n[0] === op && Number(n[1]) === value
  const box = n => Array.isArray(n) && n[0] === 'i64.reinterpret_f64' && n.length === 2 &&
    n[1]?.[0] === 'local.get' && n[1].length === 2 && present.has(n[1][1]) ? n[1][1] : null
  const base = n => {
    if (!Array.isArray(n) || n[0] !== 'i32.wrap_i64' || n.length !== 2) return null
    n = n[1]
    if (n?.[0] === 'i64.and' && n.length === 3 && constant(n[2], 'i64.const', LAYOUT.OFFSET_MASK)) n = n[1]
    return box(n)
  }
  const flag = n => {
    if (n?.[0] !== 'i32.and' || n.length !== 3 || !constant(n[2], 'i32.const', TYPED_ELEM_VIEW_FLAG)) return null
    n = n[1]
    if (n?.[0] !== 'i32.wrap_i64' || n.length !== 2) return null
    n = n[1]
    return n?.[0] === 'i64.shr_u' && n.length === 3 && constant(n[2], 'i64.const', 32) ? box(n[1]) : null
  }
  if (node[0] === 'select' && node.length === 4) {
    const name = base(node[2]), load = node[1]
    if (!name || flag(node[3]) !== name || load?.[0] !== 'i32.load' || load.length !== 2) return null
    const addr = load[1], add = addr?.[1]
    if (addr?.[0] === 'select' && addr.length === 4 && constant(addr[2], 'i32.const', 0) && flag(addr[3]) === name &&
        add?.[0] === 'i32.add' && add.length === 3 && base(add[1]) === name && constant(add[2], 'i32.const', 4)) return name
  }
  if (node[0] === 'i32.load' && node.length === 2) {
    const addr = node[1], sub = addr?.[2], name = base(addr?.[1])
    if (name && addr?.[0] === 'select' && addr.length === 4 && flag(addr[3]) === name &&
        sub?.[0] === 'i32.sub' && sub.length === 3 && base(sub[1]) === name && constant(sub[2], 'i32.const', 8)) return name
  }
  return null
}

// The address a stable-header local holds: the local itself where it is a
// pointer, the low word of its box where the binding is assigned more than
// once and stays an f64 (`let a = new Float32Array(n)`, grown later). A box
// may hold no array at all: `present` names the ones that always do, whose
// header may be read ahead of a loop that runs no round.
const stableBase = (n, names, present) => {
  let boxed = false
  if (Array.isArray(n) && n[0] === 'i32.wrap_i64' && n.length === 2) {
    n = n[1]
    if (Array.isArray(n) && n[0] === 'i64.and' && n.length === 3 && Array.isArray(n[2]) && n[2][0] === 'i64.const' && BigInt(n[2][1]) === 0xFFFFFFFFn) n = n[1]
    if (!Array.isArray(n) || n[0] !== 'i64.reinterpret_f64' || n.length !== 2) return false
    n = n[1]
    boxed = true
  }
  return Array.isArray(n) && n[0] === 'local.get' && typeof n[1] === 'string' && names.has(n[1]) && (!boxed || present?.has(n[1]) === true)
}

// Unlike invariance, speculation safety needs the whole access inside a live
// allocation. Only unchanged owned parameters with a settled byte extent and
// a literal byte displacement qualify. Following local definitions here would
// additionally need dominance (a conditional initializer is not an address).
// The word an i32 tree of constants holds, or null.
const constant = n => {
  if (!Array.isArray(n)) return null
  if (n[0] === 'i32.const') {
    const value = Number(n[1])
    return Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff ? value | 0 : null
  }
  if (n.length !== 3) return null
  const a = constant(n[1]), b = constant(n[2])
  if (a == null || b == null) return null
  if (n[0] === 'i32.add') return (a + b) | 0
  if (n[0] === 'i32.sub') return (a - b) | 0
  if (n[0] === 'i32.mul') return Math.imul(a, b)
  if (n[0] === 'i32.shl') return a << b
  return null
}

function fixedTypedLoad(fn) {
  const extents = fn.fixedTypedBytes
  if (!extents?.size) return null
  const changed = writtenLocals(fn)
  const address = n => {
    if (!Array.isArray(n)) return null
    if (n[0] === 'local.get' && extents.has(n[1]) && !changed.has(n[1])) return { name: n[1], offset: 0 }
    if (n[0] !== 'i32.add' || n.length !== 3) return null
    const a = constant(n[1]), b = constant(n[2])
    const base = a != null ? address(n[2]) : b != null ? address(n[1]) : null
    if (!base) return null
    const offset = base.offset + (a ?? b)
    return offset >= 0 && offset <= 0xffffffff ? { name: base.name, offset } : null
  }
  return n => {
    let i = 1, offset = 0
    for (; typeof n[i] === 'string'; i++) {
      if (n[i].startsWith('offset=')) offset += Number(n[i].slice(7))
      else if (!n[i].startsWith('align=')) return false
    }
    if (i !== n.length - 1) return false
    const a = address(n[i])
    return !!a && Number.isInteger(offset) && offset >= 0 && a.offset + offset + 4 <= extents.get(a.name)
  }
}

// What ends the run of operands an opening test computes on every entry: an arm, a branch, a call.
const CONTROL = new Set(['if', 'block', 'loop', 'br', 'br_if', 'br_table', 'return', 'call', 'call_indirect', 'call_ref', 'try', 'try_table'])
function computeLoopInvariance(loopNode, { distinctParams, baseParamOf, fx = NO_MODULE, allowPrivateSets = false, stableHeaderNames = null, presentArrays = null, presentTyped = null, defs = null, views = null, fixedLoad = null, scopedLoad = null }) {
  const presentNames = presentArrays || stableHeaderNames
    ? new Set([...(presentArrays ?? []), ...(stableHeaderNames ?? [])]) : null
  const locals = new Set(), globals = new Set(), storedCells = new Set(), storedBases = new Set()
  // the calls the loop makes that come back, but for those whose result is a function of their operands
  const calls = []
  let indirect = false, hasDirectStore = false, hasUnknownStore = false, hasHeaderStore = false, hasV128 = false
  const recordEffect = node => {
    if (!Array.isArray(node)) return
    const op = node[0]
    // A vectorized loop (lane/v128 ops) is already register-tight and hand-tuned;
    // extra scalar hoisting there only adds spill pressure — keep it conservative.
    if (op.startsWith('v128.') || /^[if]\d+x\d+\./.test(op)) hasV128 = true
    if (op === 'local.set' || op === 'local.tee') { if (typeof node[1] === 'string') locals.add(node[1]) }
    else if (op === 'global.set') { if (typeof node[1] === 'string') globals.add(node[1]) }
    // (one that never returns leaves the loop for good: what it does reaches no later iteration)
    else if (op === 'call') { if (fx.returns(node[1]) && fx.kind(node[1]) !== 'pure') calls.push(node[1]) }
    else if (op === 'call_ref' || op === 'call_indirect') indirect = true
    if (isMemWrite(op)) {
      hasDirectStore = true
      if (!HEADER_STORE_FREE.has(op)) hasHeaderStore = true
      let ai = 1
      while (ai < node.length && !Array.isArray(node[ai])) ai++
      const a = node[ai]
      const cell = Array.isArray(a) && a[0] === 'local.get' && typeof a[1] === 'string' && a[1].startsWith(CELL_PREFIX)
      if (cell) storedCells.add(a[1])
      const base = distinctParams && baseParamOf(a)
      // Bulk/atomic effects need a barrier even when their first operand has
      // a known base: unlike a scalar store, that does not bound their effects.
      if (!op.includes('.store') || op.includes('.atomic.')) hasUnknownStore = true
      else if (base && distinctParams.has(base)) storedBases.add(base)
      else if (!cell) hasUnknownStore = true
    }
  }
  for (let i = 1; i < loopNode.length; i++) walkAst(loopNode[i], { enter: recordEffect })
  // the operands of the test the loop opens with (`(loop $l (br_if $out TEST) …)`): every entry
  // computes them, so one read ahead of the loop is the test's own first read
  const entry = new Set()
  const opening = loopNode[typeof loopNode[1] === 'string' ? 2 : 1]
  if (Array.isArray(opening) && opening[0] === 'br_if' && opening.length === 3) {
    const operands = (n) => { if (!Array.isArray(n) || CONTROL.has(n[0])) return; entry.add(n); for (let i = 1; i < n.length; i++) operands(n[i]) }
    operands(opening[2])
  }
  // what the loop's calls may do: write memory a program value reaches, write a header word
  const callWrites = indirect || calls.some(c => fx.writes(c)), callHeader = indirect || calls.some(c => fx.header(c))

  const pureGiven = (node, bound) => {
    if (!Array.isArray(node)) return true   // bare operand string/number
    const op = node[0]
    if (op === 'i32.const' || op === 'i64.const' || op === 'f64.const' || op === 'f32.const') return true
    if (op === 'local.get') return typeof node[1] === 'string' && (bound.has(node[1]) || !locals.has(node[1]))
    // A global the loop sets, or a call in it may, is no invariant; nor one read in a loop
    // whose calls write memory: the copy would live across the call, a spill a round, where
    // the read after it is a load (stdlib-gamma's PIO2 decode, lifted, ran 1.1x slower).
    // Locals remain frame-private.
    if (op === 'global.get') return typeof node[1] === 'string' && !globals.has(node[1]) && !indirect && !calls.some(c => fx.sets(c, node[1]) || fx.writes(c) || fx.header(c))
    if (op === 'local.tee') {
      if (typeof node[1] !== 'string') return false
      // The operand is evaluated BEFORE the tee writes $X, so a `local.get $X`
      // inside it reads the loop-carried value, not the newly written one.
      const inner = bound.has(node[1]) ? new Set([...bound].filter(b => b !== node[1])) : bound
      return pureGiven(node[2], inner)
    }
    if (op === 'local.set') {
      if (!allowPrivateSets || typeof node[1] !== 'string' || !bound.has(node[1])) return false
      const inner = new Set([...bound].filter(b => b !== node[1]))
      return pureGiven(node[2], inner)
    }
    // A view's descriptor word: no store of the program writes it, so it is
    // invariant with the local that holds the view.
    if (op === 'select' || op === 'i32.load') {
      const name = mixedTypedWord(node, presentTyped)
      if (name) return pureGiven(['local.get', name], bound)
    }
    if (op === 'i32.load') { const view = viewWord(node, views); if (view) return pureGiven(view, bound) }
    if (((op === 'f64.load' || op === 'i32.load') && node.length === 2) || (op === 'f32.load' && (fixedLoad?.(node) || scopedLoad?.(node)))) {
      // An address a hoist left in a local of its own (`$__li = ptr - 8`) is
      // the address its one write computes.
      const addr = node[node.length - 1]
      const held = Array.isArray(addr) && addr[0] === 'local.get' ? defs?.get(addr[1]) : null
      const a = held != null && held !== MULTI && Array.isArray(held) && held[0] === 'i32.sub' && pureGiven(addr, bound) ? held : addr
      // A fixed, addressable cell needs no alias relation when the loop cannot
      // write memory or call anything. With writes, use the separate distinct
      // buffer proof below, just as the double-precision lane does.
      if (op === 'f32.load' && !callWrites && !hasDirectStore && pureGiven(addr, bound)) return true
      if (Array.isArray(a) && a[0] === 'local.get' && typeof a[1] === 'string' && a[1].startsWith(CELL_PREFIX)
        && !callWrites && !hasUnknownStore && !storedCells.has(a[1]) && (bound.has(a[1]) || !locals.has(a[1]))) return true
      // Length-HEADER load: `i32.load(i32.sub(local.get $X, i32.const 8))` where $X is a
      // proven stable-header pointer (stableHeaderNames — VAL.TYPED or ARRAY neverGrown, see
      // the compile/index.js stamp). Unlike the cell/distinctParam admissions, this needs NO
      // alias-analysis against the loop's stores: the header word is immutable for $X's whole
      // lifetime (a typed array never resizes; a neverGrown array never relocates — no store
      // this loop could contain ever targets it), so invariance follows purely from $X's own
      // address being loop-invariant (the local.get rule just below, applied to $X itself).
      if (op === 'i32.load' && stableHeaderNames && Array.isArray(a) && a[0] === 'i32.sub' && a.length === 3 &&
          stableBase(a[1], stableHeaderNames, presentTyped) &&
          Array.isArray(a[2]) && a[2][0] === 'i32.const' && Number(a[2][1]) === 8 &&
          pureGiven(node[1], bound)) return true
      // An array's length word the emitter marked (`h`, ir/mem-alias.js), read in the test
      // the loop opens with, in a loop that writes no header and calls nothing that could:
      // whatever is known of the array, the test's first read is the one taken ahead.
      if (op === 'i32.load' && node.mem === 'h' && entry.has(node) && !hasHeaderStore && !callHeader && pureGiven(node[1], bound)) return true
      // Any header word (the forwarding tag at -4, the length at -8) of an
      // invariant address, in a loop that writes no header (HEADER_STORE_FREE)
      // and calls nothing that could: the element stores of the kernel it
      // guards cannot move it. This is the read-side of `arr[i]` on a module
      // array in a loop that writes another (`quat.multiply(out, a[i], b[i])`).
      if (op === 'i32.load' && !hasHeaderStore && !callHeader && Array.isArray(a) && a[0] === 'i32.sub' && a.length === 3 &&
          Array.isArray(a[2]) && a[2][0] === 'i32.const' && (Number(a[2][1]) === 8 || Number(a[2][1]) === 4) &&
          presentPtr(a[1], presentNames, defs) && pureGiven(node[1], bound)) return true
      // Alias-analysis LICM: a load from a typed-array param PROVEN distinct from every buffer
      // this loop writes (base ∉ storedBases) is loop-invariant when its address is invariant —
      // even across the loop's stores, because they can't alias it. This is what lets rust/clang
      // hoist read-only input arrays out of a write loop (raytrace's spheres vs the framebuffer).
      // `pureGiven(a, bound)` proves the address itself invariant (base param unwritten + invariant
      // offset); the calls guard rules out callee memory mutation.
      if (distinctParams && !callWrites && !hasUnknownStore) {
        const base = baseParamOf(a)
        if (base && distinctParams.has(base) && !storedBases.has(base) && pureGiven(a, bound)) return true
      }
      return false
    }
    if (op === 'call') {
      // What the call reads (optimize/effects.js HELPERS: none of them writes or traps).
      // Pure: invariant iff its ARGS are, its result depending on nothing the loop can
      // mutate (math: no memory; string search/compare: immutable operands). This hoists
      // the loop-invariant transcendental / substr search V8's wasm tier recomputes
      // every iteration. A header reader: while no header is written. (An element read,
      // `$__typed_idx`, throws on a receiver it cannot index: no read ahead of a loop that
      // may run no round.)
      const kind = fx.kind(node[1]), args = () => node.slice(2).every(c => pureGiven(c, bound))
      if (kind === 'pure') return args()
      if (kind === 'header' && node.slice(2).every(c => presentPtr(c, presentNames, defs))) return !callHeader && !hasHeaderStore && args()
      if (kind === 'header') return !callHeader && !hasUnknownStore && args()
      return false
    }
    // A value-producing block with private scratch sets is pure when every
    // statement is pure. This is the canonical-NaN wrapper shape emitted for
    // `const ox = -typed[i]`: block(result f64, set tmp, select …). The caller's
    // bound/private-use proof is what makes moving the internal set sound.
    if (op === 'block' && allowPrivateSets) {
      for (let i = 1; i < node.length; i++) {
        const c = node[i]
        if (!Array.isArray(c) || c[0] === 'result') continue
        if (!pureGiven(c, bound)) return false
      }
      return true
    }
    // A value-producing `if` whose condition and both arms are pure is itself
    // pure — the tag-dispatch idiom `(if (result f64) tag-check (then read-A)
    // (else read-B))` that wraps read-only element access.
    if (op === 'if') {
      for (let i = 1; i < node.length; i++) {
        const c = node[i]
        if (!Array.isArray(c)) continue
        if (c[0] === 'result') continue
        if (c[0] === 'then' || c[0] === 'else') { if (!c.slice(1).every(x => pureGiven(x, bound))) return false }
        else if (!pureGiven(c, bound)) return false   // the condition
      }
      return true
    }
    if (PURE_LICM_OPS.has(op)) return node.slice(1).every(c => pureGiven(c, bound))
    return false
  }
  return { pureGiven, hasV128 }
}

/**
 * Unified loop-invariant code motion. One principle replaces the three former
 * pattern hoists (ToInt32 / __ptr_offset / cell-load): a MAXIMAL pure subtree
 * whose every free input is loop-invariant is computed once before the loop, in
 * a fresh snap local.
 *
 * Invariance/purity (`pureGiven`) is closed over PURE_LICM_OPS plus two memory-
 * touching leaves admitted only under the loop's effect summary (`collectMutations`):
 *   - (f64.load (local.get $cell_X))   iff no f64.store to $cell_X and no call in loop
 *   - (call $__ptr_offset|__ptr_type|__ptr_aux|__len …)  iff no non-whitelisted call
 * — exactly the old per-pass barriers, generalized. A subtree may also WRITE a
 * local via (local.tee P E) iff P is private to the subtree (occurs nowhere else
 * in the loop); this hoists the guarded-ToInt32 form
 *   (select (i32.wrap_i64 (i64.trunc_sat_f64_s (local.tee P E))) 0 (f64.ne (get P) G))
 * as a unit — which the old leaf-only matcher could not (it needed a bare local).
 *
 * Bottom-up (inner loops first → progressive climbing), refcount-guarded against
 * watr's shared CSE subtrees, snaps spliced before the loop, decls at bodyStart.
 * Idempotent: re-running sees only `(local.get $__liN)` and finds nothing to do.
 */
// SSA-split loop-private straight-line multi-def scratch so the LICM below can hoist
// the invariant versions. jz's unroller MERGES each unrolled iteration's `const x`
// into one multi-def local (e.g. raytrace's sphere loop unrolls 8× sharing $ox/$c),
// which the LICM cannot hoist — so the per-sphere invariant `c_i = sx_i²+sy_i²+sz_i²
// −sr_i²` recomputes every pixel instead of once (the 1.24× rust-wasm gap; rust/LLVM
// keeps them as distinct SSA values and hoists each). Renaming each def to its own
// version makes them single-def → hoistInvariantLoop lifts the loop-invariant ones.
//
// BIT-EXACT: pure renaming + invariant code motion — the same value computed fewer
// times, no reassociation. Gated to loops with NO v128, so it never disturbs a
// vectorized loop (whose unrolled shared names the lane/dot vectorizer relies on).
//
// SOUND only for a local that, within the loop body, (a) is referenced NOWHERE else in
// the function (loop-local lifetime — else a post-loop read of the merged name breaks),
// (b) has every occurrence STRAIGHT-LINE (never under a nested if/block/loop, so a
// linear walk assigns each use its unique dominating def), (c) is first accessed by a
// WRITE (no value carried across the back-edge), (d) is only ever `local.set` (never
// `local.tee`/conditionally defined). Each condition rejects a class that would miscompile.
// The facts are hoistInvariantLoop's.
export function splitLoopPrivateScratch(fn, { freshTypedGlobals = null, effects = NO_MODULE } = {}) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return
  const SCALAR = new Set(['i32', 'i64', 'f64', 'f32'])
  const UNROLLED_PREFIXES = [`$${T}ul`, `$${T}us`]
  const isUnrolledScratch = name => UNROLLED_PREFIXES.some(p => name.startsWith(p))
  const localTypes = new Map()
  let hasUnrolledScratch = false
  for (let i = 2; i < bodyStart; i++) {
    const c = fn[i]
    if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'local') && typeof c[1] === 'string') {
      localTypes.set(c[1], c[2])
      if (isUnrolledScratch(c[1])) hasUnrolledScratch = true
    }
  }
  // Demand-driven: ordinary functions retain the allocation-free optimizer
  // path. Only loops expanded by the AST/emitter unrollers mint these names.
  if (!hasUnrolledScratch) return
  // Whole-function reference count per local (to verify a candidate is loop-local).
  const fnRefs = new Map()
  const countRefs = n => {
    if ((n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string')
      fnRefs.set(n[1], (fnRefs.get(n[1]) || 0) + 1)
  }
  for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: countRefs })
  // Same proven alias substrate hoistInvariantLoop uses (re-attached after watOptimize, so it
  // survives into this 'post' pass) — lets pureGiven prove a read-only input-array load distinct
  // from the loop's output store, the SOUND replacement for the old address-local-disjointness
  // heuristic (which assumed two loads/stores in different locals never alias — false in general).
  const distinctParams = distinctBases(fn, freshTypedGlobals)
  const baseParamOf = buildBaseParamOf(fn, bodyStart, distinctParams, freshTypedGlobals)

  const hasV128 = (n) => {
    let f = false
    walkAst(n, { enter: x => {
      if (f) return false
      const o = x[0]
      if (typeof o === 'string' && (o.startsWith('v128') || /x(2|4|8|16)\b/.test(o) || o.includes('x2.') || o.includes('x4.') || o.includes('x8.') || o.includes('x16.'))) { f = true; return false }
    } })
    return f
  }
  let minted = 0
  const newDecls = []

  const processLoop = (loop, parent, idx) => {
    if (loop[0] !== 'loop' || hasV128(loop)) return
    // Candidate names: locals set somewhere directly in the loop's statement list.
    const seen = new Set()
    for (let i = 2; i < loop.length; i++) {
      const s = loop[i]
      if (Array.isArray(s) && s[0] === 'local.set' && typeof s[1] === 'string') seen.add(s[1])
    }
    // Lowering may split a scratch initializer into ordinary temporary locals
    // (for example, the value captured before NaN canonicalization). Include
    // those definitions in the same invariance proof, with the same lifetime
    // checks, so they can move together with the unrolled scratch they feed.
    if (![...seen].some(isUnrolledScratch)) return
    // Stage 1 — collect SAFE candidates (loop-local, straight-line, first-write, set-only).
    const cand = new Set()
    for (const name of seen) {
      if (!SCALAR.has(localTypes.get(name))) continue
      let inLoop = 0
      walkAst(loop, { enter: n => { if ((n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === name) inLoop++ } })
      if (inLoop !== (fnRefs.get(name) || 0)) continue
      let safe = true, first = null, defs = 0
      const scan = (n, depth) => {
        if (!safe || !Array.isArray(n)) return
        const op = n[0]
        if (op === 'local.tee' && n[1] === name) { safe = false; return }
        if (op === 'local.set' && n[1] === name) {
          // (a set whose value an earlier instruction pushes, the flat form an inlined body may keep, moves with no value)
          if (depth > 0 || n.length !== 3) { safe = false; return }
          if (first === null) first = 'w'
          defs++
          scan(n[2], depth)
          return
        }
        if (op === 'local.get' && n[1] === name) {
          if (depth > 0) { safe = false; return }
          if (first === null) first = 'r'
          return
        }
        const ctrl = op === 'if' || op === 'then' || op === 'else' || op === 'block' || op === 'loop'
        for (let i = 1; i < n.length; i++) scan(n[i], depth + (ctrl ? 1 : 0))
      }
      for (let i = 2; i < loop.length; i++) scan(loop[i], 0)
      if (safe && first === 'w' && defs >= 1) cand.add(name)
    }
    if (!cand.size) return
    // Stage 2 — a definition at a time, in the loop's order, the version SSA gives each def.
    // `pureGiven` decides invariance with hoistInvariantLoop's exact model: a `$__cell_`/distinct-param
    // read-only load is invariant across the loop's stores (sound alias analysis), a global is
    // invariant only without a loop write or call. A def's value is read at the versions in force
    // where it stands: a candidate whose last def moved out reads as that def's version, a local
    // the loop never writes (so invariant); one whose last def stayed reads as its own name, which
    // the loop writes (so not). The cascade follows (c = ox²+… moves once ox has; an unrolled sum
    // `s = 0; s = s + p0; s = s + p1` moves its invariant prefix, a def after a varying one stays,
    // since it reads the name). `motionSafe` adds the one extra obligation a whole-assignment
    // MOTION needs beyond value-invariance: no `local.tee` writing a local read elsewhere
    // (pureGiven already rejects set/store/global.set/unsafe-call). This replaces the old
    // address-local-disjointness load test, which was unsound in general (two distinct locals can
    // hold the same address) and only worked by luck on the bench shapes.
    const { pureGiven } = computeLoopInvariance(loop, { distinctParams, baseParamOf, fx: effects, allowPrivateSets: true })
    const motionSafe = (n) => {
      let hasTee = false
      walkAst(n, { enter: x => { if (hasTee) return false; if (x[0] === 'local.tee') { hasTee = true; return false } } })
      return !hasTee
    }
    const countName = (n, name) => {
      let c = 0
      walkAst(n, { enter: x => { if ((x[0] === 'local.get' || x[0] === 'local.set' || x[0] === 'local.tee') && x[1] === name) c++ } })
      return c
    }
    // The locals a def writes inside its value (a canon's scratch), when no other statement of
    // the loop names them: bound to the def, they move with it.
    const privateInternalWrites = (def) => {
      const bound = new Set(), writes = new Set()
      const gather = n => { if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') writes.add(n[1]) }
      walkAst(def, { enter: gather })
      for (const name of writes) {
        if (countName(loop, name) !== countName(def, name)) return null
        bound.add(name)
      }
      return bound
    }
    // Stage 3 — the walk itself: an invariant def is RENAMED to a fresh version and MOVED OUT
    // of the loop (before it), in the loop's order so the cascade's data deps stay intact; a def
    // that stays keeps its name, and the reads after it read the name again. Gets of a moved
    // version stay in the loop, rebound to it. (hoistInvariantLoop only snapshots expensive
    // subexprs, not whole invariant assignments — so we do the motion.)
    const curOf = new Map()
    const rewriteGets = (n) => {
      if (!Array.isArray(n)) return n
      if (n[0] === 'local.get' && curOf.has(n[1])) return ['local.get', curOf.get(n[1])]
      // (a load or a store rebuilt keeps the emitter's mark: optimize/address.js carry)
      return carry(n, n.map((c, i) => i === 0 ? c : rewriteGets(c)))
    }
    const hoisted = []
    const kept = loop.slice(0, 2)  // 'loop' + label
    for (let i = 2; i < loop.length; i++) {
      const s = rewriteGets(loop[i])
      if (s[0] !== 'local.set' || !cand.has(s[1])) { kept.push(s); continue }
      const name = s[1], bound = privateInternalWrites(s[2])
      if (!bound || !motionSafe(s[2]) || !pureGiven(s[2], bound)) { curOf.delete(name); kept.push(s); continue }
      const ty = localTypes.get(name)
      const nv = `$${name.replace(/^\$/, '')}__sr${minted++}`
      newDecls.push(['local', nv, ty]); localTypes.set(nv, ty)
      hoisted.push(['local.set', nv, s[2]])
      curOf.set(name, nv)
    }
    loop.length = 0
    for (const x of kept) loop.push(x)
    parent.splice(idx, 0, ...hoisted)
  }
  const walk = (parent, idx) => {
    const n = parent[idx]
    if (!Array.isArray(n)) return
    // Recurse first so an inner loop's hoists land before we process the outer loop.
    for (let i = 1; i < n.length; i++) walk(n, i)
    if (n[0] === 'loop') processLoop(n, parent, idx)
  }
  for (let i = bodyStart; i < fn.length; i++) walk(fn, i)
  if (newDecls.length) fn.splice(bodyStart, 0, ...newDecls)
}

// A tree of i32 constants folds where it stands (fusedRewrite, watr): moved into a local of
// its own, it is an operand the fold no longer sees, and the address it adds to stays an
// `add` (a body spliced into a nested loop indexes its fixed elements by
// `(i32.shl (i32.const k) (i32.const 3))`). A wider constant (a NaN box's bits) is a long
// immediate at each use: its local stays the cheaper spelling.
const constTree = (n) => Array.isArray(n) && typeof n[0] === 'string' && n[0].startsWith('i32.') && (n[0] === 'i32.const' ||
  n.length > 1 && !/load|^i32\.(wrap|trunc|reinterpret)/.test(n[0]) && n.slice(1).every(constTree))
// So does arithmetic over a local the function sets once, to a constant, and constants: the
// constant reaches it by propagation. Hoisted, it is a local the folds after see no constant in
// (a coalesced slot), and a counted loop's trip count stays unknown to unrollTrips
// (`const r = 4; for (…) for (let k = -r; k <= r; k++)`).
const constLocals = (fn, bodyStart) => {
  const defs = new Map()
  const note = n => { if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') defs.set(n[1], defs.has(n[1]) ? null : n[2]) }
  for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: note })
  const out = new Set()
  for (const [name, v] of defs) if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && v[0].endsWith('.const')) out.add(name)
  return out
}
// What a hoist saves is the subtree's work a round, and it holds a register for the loop. A
// comparison of plain operands is tested where it stands (a branch or a select takes it with
// the test: x64 cmp and jcc, arm64 cbz, csel), so a hoisted one is a boolean still to test; a
// wrap or an extension between the words, and a reinterpretation of the bits, are a view of a
// register, and a box's bits held across a loop that keeps memory are one more root its
// compaction marks and forwards (data-forms: `__gc_mark` and `__gc_fwd` in the loops of 27
// cells, `__ptr_offset_fwd` in one). A subtree of only those, over
// locals and constants, saves nothing and stays. Measured: hoisted, the four such tests of the
// collector's compaction loops (`$__compact`: `i32.eqz row`, `i32.eq e 24`) made every speed-tier
// bench build 14 bytes larger for no work saved. So does an operation with its identity, which
// folds to its other operand: the address of element 0, `a + (0 << 3)`, hoisted, left a copy of
// `a` (heapsort's `a[0]` in bench/sort, 4 bytes, in 20 bench builds the like).
// (Sets, not regexes: a regex literal compiles to a matcher of its own, kilobytes of the hosted compiler)
const IDENTITY_RIGHT = new Set(['i32.add', 'i32.sub', 'i32.or', 'i32.xor', 'i32.shl', 'i32.shr_s', 'i32.shr_u', 'i32.rotl', 'i32.rotr'])
const IDENTITY_LEFT = new Set(['i32.add', 'i32.or', 'i32.xor'])
const VIEW_OP = new Set(['i32.wrap_i64', 'i64.extend_i32_s', 'i64.extend_i32_u', 'i32.reinterpret_f32', 'i64.reinterpret_f64', 'f32.reinterpret_i32', 'f64.reinterpret_i64'])
const doesWork = (n) => {
  if (!Array.isArray(n) || typeof n[0] !== 'string') return false
  const op = n[0]
  if (op === 'local.get' || op.endsWith('.const')) return false
  if (n.length === 3 && IDENTITY_RIGHT.has(op) && constant(n[2]) === 0) return doesWork(n[1])
  if (n.length === 3 && IDENTITY_LEFT.has(op) && constant(n[1]) === 0) return doesWork(n[2])
  if (!TEST_OP.test(op) && !VIEW_OP.has(op)) return true
  return n.slice(1).some(doesWork)
}
const foldsToConst = (n, consts) => {
  let local = false
  const ok = n => {
    if (!Array.isArray(n) || typeof n[0] !== 'string') return false
    if (n[0] === 'local.get') { if (!consts.has(n[1])) return false; local = true; return true }
    if (n[0].endsWith('.const')) return true
    return n.length > 1 && PURE_LICM_OPS.has(n[0]) && n.slice(1).every(ok)
  }
  return ok(n) && local
}

// JZ supplies only the language/representation proof and profitability policy.
// A test in a loop's first pass that never returns where it holds, over values the loop does
// not change: `xs[i]` in a loop, `xs` a binding that holds an array or nothing, tests `xs` a
// pass (module/array.js: the read throws where its receiver is missing). Such a test holds on
// the first pass or on none. Where nothing the pass does ahead of it can be seen (no store, no
// call but a reader of headers, no branch but the loop's own leading exits, and no write of a
// local where a handler of the function could read it), the pass that reaches it has done
// nothing: the test stands ahead of the loop, under those exits, and the loop holds what the
// test stood before, which the hoist after this then takes (the header word a read's base
// follows) and the lanes after that.
// Ahead of the loop's block where the block holds sets alone before the loop and the test reads
// none of them (the lanes read a block of sets and a loop, vectorize/scaffold.js preambleOf);
// else ahead of the loop where it stands.
const SEQUENCE = new Set(['block', 'loop', 'then', 'else', 'func'])
const NUMERIC = (op) => op.startsWith('i32.') || op.startsWith('i64.') || op.startsWith('f64.') || op.startsWith('f32.')
function hoistLoopGuards(fn, bodyStart, invarianceOf, fx) {
  let caught = false, loops = false
  for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: n => { if (n[0] === 'try_table' || n[0] === 'try') caught = true; else if (n[0] === 'loop') loops = true } })
  if (!loops) return null
  // what a pass may do ahead of the test, unseen: numeric work that cannot trap, reads, and the
  // calls that read headers or nothing (`writes`: a write of a local too; `mine`: of these alone)
  const quietOp = (n, writes, mine) => {
    const op = n[0]
    if (op === 'local.set' || op === 'local.tee') return mine?.has(n[1]) === true || writes && !caught
    if (op === 'call') { const k = fx.kind(n[1]); return k === 'pure' || k === 'header' }
    if (op === 'local.get' || op === 'global.get' || op === 'select' || op === 'drop' || op === 'block' || op === 'if' || op === 'then' || op === 'else' || op === 'result') return true
    return NUMERIC(op) && !trapsOp(op) && !isMemWrite(op)
  }
  const quiet = (n, writes, mine = null) => {
    if (!Array.isArray(n)) return true
    if (!quietOp(n, writes, mine)) return false
    for (let i = 1; i < n.length; i++) if (!quiet(n[i], writes, mine)) return false
    return true
  }
  // The locals a test keeps a value in for itself (`(local.tee $t X)`, read again inside it: a
  // test of null and of undefined): the test's own where the function names them nowhere else,
  // and then they leave the loop with it. null where another part of the function names one.
  const NONE = new Set()
  let named = null
  const ownLocals = (test) => {
    const within = new Map(), written = new Set()
    walkAst(test, { enter: n => {
      if (n[0] !== 'local.get' && n[0] !== 'local.set' && n[0] !== 'local.tee') return
      within.set(n[1], (within.get(n[1]) ?? 0) + 1)
      if (n[0] !== 'local.get') written.add(n[1])
    } })
    if (!written.size) return NONE
    if (!named) {
      named = new Map()
      for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: n => { if (n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') named.set(n[1], (named.get(n[1]) ?? 0) + 1) } })
    }
    for (const name of written) if (named.get(name) !== within.get(name)) return null
    return written
  }
  // (an arm that reaches an `unreachable` or a call that never returns, whatever it is wrapped in,
  // and holds no branch that could leave it another way)
  const ends = (n) => Array.isArray(n) && (n[0] === 'unreachable' || n[0] === 'call' && !fx.returns(n[1]) ||
    n[0] !== 'if' && n[0] !== 'loop' && n.some((c, i) => i > 0 && ends(c)))
  const leaves = (n) => Array.isArray(n) && (n[0] === 'br' || n[0] === 'br_if' || n[0] === 'br_table' || n[0] === 'return' || n.some((c, i) => i > 0 && leaves(c)))
  const shaped = (n) => n.length === 3 && Array.isArray(n[1]) && Array.isArray(n[2]) && n[2][0] === 'then' && ends(n[2]) && !leaves(n[2])
  // The first thing a pass does that is not quiet, in the order it is evaluated: 2 where that is
  // such a test (`hit` its holder and place), 0 where it is anything else, 1 where `n` is quiet whole.
  let hit = null, pure = null
  const seek = (n, up, at) => {
    if (!Array.isArray(n)) return 1
    if (n[0] === 'if') {
      const mine = shaped(n) ? ownLocals(n[1]) : null
      if (mine && quiet(n[1], false, mine) && pure(n[1], mine)) { hit = [up, at]; return 2 }
      let c = 1
      while (c < n.length && !(Array.isArray(n[c]) && n[c][0] !== 'result')) c++
      const r = c < n.length ? seek(n[c], n, c) : 1
      if (r !== 1) return r
      for (let i = c + 1; i < n.length; i++) if (!quiet(n[i], true)) return 0
      return 1
    }
    for (let i = 1; i < n.length; i++) { const r = seek(n[i], n, i); if (r !== 1) return r }
    return quietOp(n, true) ? 1 : 0
  }
  // (a block left holding one value is the value)
  const tidy = (up, at) => {
    const n = up[at]
    if (!Array.isArray(n)) return
    for (let i = 1; i < n.length; i++) tidy(n, i)
    if (n[0] !== 'block' || typeof n[1] === 'string') return
    const first = Array.isArray(n[1]) && n[1][0] === 'result' ? 2 : 1
    if (n.length === first + 1 && Array.isArray(n[first])) up[at] = n[first]
  }
  const reads = (n, names) => {
    let found = false
    walkAst(n, { enter: c => { if (found) return false; if (c[0] === 'local.get' && names.has(c[1])) found = true } })
    return found
  }
  // One test of `loop` (in `up`, itself in `gup`) taken ahead of it: what then holds `up`, null where the loop has no such test.
  const entered = new Set(), present = new Map()
  const hoist = (loop, up, gup) => {
    let i = 1
    const label = typeof loop[1] === 'string' ? loop[i++] : null
    if (Array.isArray(loop[i]) && loop[i][0] === 'result') return null
    const exits = [], targets = new Set()
    for (; i < loop.length; i++) {
      const s = loop[i]
      if (!(Array.isArray(s) && s[0] === 'br_if' && s.length === 3 && s[1] !== label && Array.isArray(s[2]) && quiet(s[2], false))) break
      exits.push(s[2]); targets.add(s[1])
    }
    hit = null
    pure = (c, mine) => (pure = invarianceOf(loop))(c, mine)
    for (; i < loop.length; i++) {
      const r = seek(loop[i], loop, i)
      if (r === 2) break
      if (r === 0) return null
    }
    if (!hit) return null
    const guard = hit[0][hit[1]]
    const li = up.indexOf(loop), held = gup != null && SEQUENCE.has(gup[0])
    // The loop alone in its block, each of its leading exits the block's end: the block is the
    // loop, and stands under those exits' failing, the test ahead of it there (`entered`: a
    // block so placed, its loop then running a pass). What the test proves holds through the loop.
    const own = held && up[0] === 'block' && typeof up[1] === 'string' && up.length === 3 && [...targets].every(l => l === up[1])
    // Else ahead of the block of sets the loop closes, where the test reads none of them, or
    // ahead of the loop where it stands, under the exits in turn.
    let pre = null
    if (!own && held && up[0] === 'block') {
      pre = new Set()
      for (let k = typeof up[1] === 'string' ? 2 : 1; k < li && pre; k++) {
        const c = up[k]
        if (Array.isArray(c) && c[0] === 'local.set' && typeof c[1] === 'string' && quiet(c[2], false)) pre.add(c[1])
        else pre = null
      }
      if (pre && (reads(guard[1], pre) || exits.some(e => reads(e, pre)))) pre = null
    }
    if (!own && !pre && !SEQUENCE.has(up[0])) return null
    const not = (e) => e[0] === 'i32.eqz' && e.length === 2 ? cloneNode(e[1]) : ['i32.eqz', cloneNode(e)]
    hit[0].splice(hit[1], 1)
    for (let k = 1; k < loop.length; k++) tidy(loop, k)
    if (own) {
      // (the binding the emitter marked an array past this test, module/array.js: its headers are there to read)
      if (guard.arrayPast) {
        let name = null, one = true
        walkAst(guard[1], { enter: c => { if (c[0] === 'local.get' || c[0] === 'global.get') { if (name !== null && name !== c[1]) one = false; name = c[1] } } })
        if (one && typeof name === 'string') { let names = present.get(loop); if (!names) present.set(loop, names = new Set()); names.add(name) }
      }
      const at = gup.indexOf(up)
      if (!exits.length || entered.has(up)) { gup.splice(at, 0, guard); return gup }
      const arm = ['then', guard, up]
      gup[at] = ['if', exits.length === 1 ? not(exits[0]) : ['i32.eqz', exits.map(cloneNode).reduce((a, e) => ['i32.or', a, e])], arm]
      entered.add(up)
      return arm
    }
    let stmt = guard
    for (let k = exits.length - 1; k >= 0; k--) stmt = ['if', not(exits[k]), ['then', stmt]]
    if (pre) gup.splice(gup.indexOf(up), 0, stmt)
    else up.splice(li, 0, stmt)
    return gup
  }
  // (the loops inside first: a test taken out of one stands in the pass of the loop around it)
  const visit = (n, up, gup) => {
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!Array.isArray(c)) continue
      visit(c, n, up)
      const at = n.indexOf(c, i)
      if (at >= 0) i = at
    }
    if (n[0] === 'loop' && up) for (let holder = gup; ;) { const next = hoist(n, up, holder); if (next === null) break; holder = next }
  }
  visit(fn, null, null)
  return present
}

// Watr owns traversal, private-local checks, extraction, deduplication and typing.
// Facts: the module bindings that hold typed arrays of their own (`freshTypedGlobals`,
// plan/literals.js) and the functions a loop may call without a header changing
// (`effects`, optimize/effects.js).
// What a run takes: a subtree holding a HARD_OP, out of any loop; plain arithmetic out of a loop
// that holds no vector code, from a loop nested in another in the runs before the lane lifts, and
// from every loop with `everyLoop`, the run after them (pass-table.js `hoistInvariantLoop.post`).
// The lifts read the arithmetic in place: an unrolled dot's `acc += a * b` steps are the pattern
// of its pair lift and of the relaxed tier's regrouping of its invariant terms
// (vectorize/dot-slp.js), and a product moved into a local first is a term neither matches.
export function hoistInvariantLoop(fn, { freshTypedGlobals = null, effects = NO_MODULE } = {}, everyLoop = false) {
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return
  const distinctParams = distinctBases(fn, freshTypedGlobals)
  const baseParamOf = buildBaseParamOf(fn, bodyStart, distinctParams, freshTypedGlobals)
  const stableHeaderNames = fn.stableHeaderNames || null
  const presentArrays = fn.presentArrays || null
  let defs = presentArrays || stableHeaderNames ? singleDefs(fn, bodyStart) : null
  const hardOpCache = new Map()
  const consts = constLocals(fn, bodyStart)
  const fixedLoad = fixedTypedLoad(fn)
  let types = null
  // Parent links are an occurrence proof, not a function-wide load license.
  // A moved read can climb inner loops only while its owning loop remains a
  // strict ancestor of the destination. Missing/rebuilt metadata fails closed.
  let parents = null
  if (fn.hasBoundsOwners) {
    const own = (node, parent = null, scoped = false) => {
      if (!Array.isArray(node)) return
      if (node[0] === 'loop') {
        scoped ||= node.boundsOwner != null
        if (scoped) (parents ??= new Map()).set(node, parent)
        parent = node
      }
      for (let i = 1; i < node.length; i++) own(node[i], parent, scoped)
    }
    own(fn)
  }
  // (the tests that leave their loops first, and the arrays each proves there: `presentOf`)
  const proven = hoistLoopGuards(fn, bodyStart, (loop) => {
    const { pureGiven } = computeLoopInvariance(loop, { distinctParams, baseParamOf, fx: effects, stableHeaderNames, presentArrays, presentTyped: fn.presentTyped || null, defs, views: fn.viewNames || null, fixedLoad })
    return (c, mine) => pureGiven(c, mine)
  }, effects)
  if (proven?.size && !defs) defs = singleDefs(fn, bodyStart)
  const presentOf = (loop) => { const more = proven?.get(loop); return more ? new Set([...presentArrays ?? [], ...more]) : presentArrays }
  hoistInvariants(fn, {
    prefix: '$__li',
    callType: callee => effects.kind(callee) ? effects.results(callee)?.[0] ?? null : null,
    analyze: (loop, nested) => {
      const scopedLoad = parents ? node => {
        if (node.boundsOwner == null) return false
        for (let at = parents.get(loop); at; at = parents.get(at))
          if (at.boundsOwner === node.boundsOwner) return true
        return false
      } : null
      const { pureGiven, hasV128 } = computeLoopInvariance(loop, { distinctParams, baseParamOf, fx: effects, stableHeaderNames, presentArrays: presentOf(loop), presentTyped: fn.presentTyped || null, defs, views: fn.viewNames || null, fixedLoad, scopedLoad })
      const arith = !hasV128 && (nested || everyLoop)
      // A forward chase (`__ptr_offset_fwd`, the cold arm of a hop, ir/pointers.js fwdOffsetIR)
      // moves with its hop or stays. Taken alone it runs ahead of every entry and leaves the hop's
      // header test in the loop, a load and a select a read, in a shape forward-hops.js no longer
      // knows: there it resolves the hop whole, guards and all, once a loop (decode-dsd's
      // stage-1 filter read its table list's forward word twice a round, 6% of its operators).
      const moves = (node, bound) => !constTree(node) && !(node[0] === 'call' && node[1] === '$__ptr_offset_fwd') &&
        (hasHardOp(node, hardOpCache) || isPtrBaseDecode(node) || arith && doesWork(node) && !foldsToConst(node, consts)) && pureGiven(node, bound)
      // A load taken out of the loop is a Number the loop holds: with room in the registers it is a
      // load saved a round, past them a stack slot (the same load) that may take the register of a
      // value the loop carries. A loop already holding HELD_NUMBERS takes none out: a cascade whose
      // thirty-two state elements are locals kept its forty coefficients' loads out too, seventy-two
      // values live a sample, and ran 1.15 of the time it took with every element in memory.
      let room = null
      const taken = new Set()
      return (node, bound) => {
        if (!moves(node, bound)) return false
        if (node[0] !== 'f64.load' && node[0] !== 'f32.load') return true
        const key = keyOf(node)
        if (taken.has(key)) return true
        room ??= HELD_NUMBERS - heldNumbers(loop, types ??= localTypes(fn, bodyStart))
        if (room <= 0) return false
        room--
        taken.add(key)
        return true
      }
    },
  })
}
// The Numbers a loop may hold in registers before a load taken out of it stops paying: V8 allocates
// 28 float registers on arm64 and 15 on x64, less what a round's own arithmetic takes. The narrower
// file is the budget: a module runs on both.
const HELD_NUMBERS = 12
const keyOf = (n) => Array.isArray(n) ? '(' + n.map(keyOf).join(' ') + ')' : String(n)
const localTypes = (fn, bodyStart) => {
  const types = new Map()
  for (let i = 2; i < bodyStart; i++) { const d = fn[i]; if (Array.isArray(d) && (d[0] === 'param' || d[0] === 'local') && typeof d[1] === 'string') types.set(d[1], d[2]) }
  return types
}
/** The float locals a round of `loop` reads before it writes them: the values it carries from the
 *  round before and the ones it holds unchanged. A local written first is the round's own. */
const heldNumbers = (loop, types) => {
  const first = new Map()
  const walk = (n) => {
    if (!Array.isArray(n)) return
    if (n[0] === 'local.get') { if (!first.has(n[1])) first.set(n[1], true); return }
    for (let i = 1; i < n.length; i++) walk(n[i])
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && !first.has(n[1])) first.set(n[1], false)
  }
  walk(loop)
  let count = 0
  for (const [name, read] of first) if (read && (types.get(name) === 'f64' || types.get(name) === 'f32')) count++
  return count
}

// A float comparison as the relation of its left operand to its right, and of its right to its left.
const RELATIONS = { 'f64.lt': ['lt', 'gt'], 'f64.le': ['le', 'ge'], 'f64.gt': ['gt', 'lt'], 'f64.ge': ['ge', 'le'] }

/**
 * Snap an invariant Number threshold once for comparisons with an i32 counter.
 * An i64 threshold represents both endpoints beyond every signed word: finite
 * fractions round toward the comparison, infinities saturate, and NaN takes
 * I64_MIN (below all counters). The counter may wrap by the source's explicit
 * word conversion; an increment is not a proof of permanent non-negativity.
 * Ordinary Number counters get bounded i32 copies at source-loop planning.
 *
 * A threshold no larger than a word (`Math.min(n, s.length)`, every write of it
 * a minimum with an int32, a literal, a rounding of such) snaps to an i32: `i <
 * n` is `i < ceil(n)`, `i <= n` is `i < floor(n) + 1`, the rounded threshold
 * at most 2^31 - 1, and a threshold below every word saturates to I32_MIN, as
 * NaN takes it, where no counter is below it.
 *
 * A counter asked whether it is at or past the threshold (`if (++j >= n) j = 0`, a
 * ring's wrap written as a test) compares the same way, in 64 bits: `i >= n` is
 * `i >= ceil(n)`, `i > n` is `i > floor(n)`, and NaN takes I64_MAX, which no
 * counter reaches.
 */
export function narrowLoopBound(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return

  // Cheap early-out: no loop ⇒ nothing to narrow.
  let hasLoop = false
  const findLoop = { enter: n => {
    if (!Array.isArray(n) || hasLoop) return false
    if (n[0] === 'loop') { hasLoop = true; return false }
  } }
  for (let i = bodyStart; i < fn.length && !hasLoop; i++) walkAst(fn[i], findLoop)
  if (!hasLoop) return

  const localTypes = new Map()
  for (let i = 2; i < bodyStart; i++) {
    const c = fn[i]
    if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'local') && typeof c[1] === 'string') localTypes.set(c[1], c[2])
  }

  // Collision-proof snap ids (same scheme as hoistInvariantLoop's $__li).
  const usedLb = new Set()
  walkAst(fn, { enter: n => {
    if (!Array.isArray(n)) return
    if (n[0] === 'local' && typeof n[1] === 'string' && n[1].startsWith('$__lb')) {
      const t = n[1].slice(5); if (/^\d+$/.test(t)) usedLb.add(+t)
    }
  } })
  let lbCounter = 0
  const freshLb = () => { while (usedLb.has(lbCounter)) lbCounter++; const id = lbCounter++; usedLb.add(id); return `$__lb${id}` }
  const newLocals = []
  const refcount = buildRefcount(fn)

  // The most a Number local's value can be, NaN aside: every write of it and the
  // zero a declared local starts at (a parameter: anything).
  const params = new Set(), writes = new Map()
  for (let i = 2; i < bodyStart; i++) if (Array.isArray(fn[i]) && fn[i][0] === 'param') params.add(fn[i][1])
  for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: n => {
    if (!Array.isArray(n) || (n[0] !== 'local.set' && n[0] !== 'local.tee') || typeof n[1] !== 'string') return
    let w = writes.get(n[1]); if (!w) writes.set(n[1], w = [])
    w.push(n[2])
  } })
  const upper = (n, seen = new Set()) => {
    if (!Array.isArray(n)) return Infinity
    const op = n[0]
    // (a NaN holds no value a counter compares below; a literal of a text this does not read, anything)
    if (op === 'f64.const') {
      const t = n[1]
      if (typeof t === 'number') return Number.isNaN(t) ? -Infinity : t
      if (typeof t !== 'string') return Infinity
      if (/^[+-]?nan/i.test(t)) return -Infinity
      if (/^[+-]?inf/i.test(t)) return t[0] === '-' ? -Infinity : Infinity
      const v = Number(t)
      return Number.isNaN(v) ? Infinity : v
    }
    if (op === 'f64.convert_i32_s') return 2147483647
    if (op === 'f64.convert_i32_u') return 4294967295
    if (op === 'f64.min') return Math.min(upper(n[1], seen), upper(n[2], seen))
    if (op === 'f64.max') return Math.max(upper(n[1], seen), upper(n[2], seen))
    if (op === 'f64.ceil' || op === 'f64.floor' || op === 'f64.trunc' || op === 'f64.nearest') return Math.ceil(upper(n[1], seen))
    if (op === 'local.tee') return upper(n[2], seen)
    if (op !== 'local.get' || typeof n[1] !== 'string' || params.has(n[1]) || seen.has(n[1])) return Infinity
    seen.add(n[1])
    let hi = 0
    for (const v of writes.get(n[1]) ?? []) hi = Math.max(hi, v == null ? Infinity : upper(v, seen))
    seen.delete(n[1])
    return hi
  }

  // A comparison of a converted counter with a threshold, the counter on either side:
  // `(f64.lt (convert i) bound)` is `i < bound`, `(f64.lt bound (convert i))` is `i > bound`.
  const match = (n) => {
    const rel = RELATIONS[n[0]]
    if (!rel || n.length !== 3) return null
    const converted = (c) => Array.isArray(c) && c[0] === 'f64.convert_i32_s' && Array.isArray(c[1]) && c[1][0] === 'local.get' && typeof c[1][1] === 'string'
    const left = converted(n[1]), conv = left ? n[1] : converted(n[2]) ? n[2] : null, bnd = left ? n[2] : n[1]
    if (!conv || !Array.isArray(bnd) || bnd[0] !== 'local.get' || typeof bnd[1] !== 'string') return null
    return { ctr: conv[1][1], bound: bnd[1], op: rel[left ? 0 : 1] }
  }

  const processLoop = (loopNode) => {
    // Inner loops first — their sites belong to their own pre-header (the bound
    // may be written by THIS loop between inner runs).
    for (let i = 1; i < loopNode.length; i++)
      if (Array.isArray(loopNode[i])) processNode(loopNode[i], loopNode, i)

    // Locals written anywhere in this loop (incl. nested) — bound invariance.
    const written = new Set()
    const recordWrite = n => {
      if (Array.isArray(n) && (n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') written.add(n[1])
    }
    for (let i = 1; i < loopNode.length; i++) walkAst(loopNode[i], { enter: recordWrite })

    const sites = []
    const collect = (node, parent) => {
      if (!parent) return
      if (node[0] === 'loop') return false  // already processed bottom-up
      const m = match(node)
      if (m && (refcount.get(node) || 0) <= 1
            && localTypes.get(m.bound) === 'f64' && !written.has(m.bound)
            && localTypes.get(m.ctr) === 'i32') { sites.push({ node, m }); return false }
    }
    walkAst(loopNode, { enter: collect })

    // One snap per distinct (bound, op): `i < n` and `i <= n` of the SAME bound
    // need different integer thresholds (ceil vs floor).
    const snapFor = new Map()
    const snaps = []
    for (const { node, m } of sites) {
      const key = `${m.bound}|${m.op}`
      const b = () => ['local.get', m.bound]
      const below = m.op === 'lt' || m.op === 'le'
      // (a threshold no larger than a word: `i < n` as `i < ceil(n)`, `i <= n` as `i < floor(n) + 1`, an i32)
      const word = below && upper(b()) <= (m.op === 'le' ? 2147483646 : 2147483647)
      let snap = snapFor.get(key)
      if (!snap) {
        snap = freshLb()
        snapFor.set(key, snap)
        newLocals.push(['local', snap, word ? 'i32' : 'i64'])
        // (`i < n` and `i >= n` round the threshold up, `i <= n` and `i > n` down; a NaN is below
        // every counter for the two that ask below it and above every counter for the two that ask above)
        snaps.push(['local.set', snap, word
          ? ['select', ['i32.trunc_sat_f64_s', m.op === 'le' ? ['f64.add', ['f64.floor', b()], ['f64.const', 1]] : ['f64.ceil', b()]],
            ['i32.const', -2147483648], ['f64.eq', b(), b()]]
          : ['select', ['i64.trunc_sat_f64_s', [m.op === 'le' || m.op === 'gt' ? 'f64.floor' : 'f64.ceil', b()]],
            ['i64.const', below ? '-9223372036854775808' : '9223372036854775807'], ['f64.eq', b(), b()]]])
      }
      node.length = 3
      if (word) { node[0] = 'i32.lt_s'; node[1] = ['local.get', m.ctr] }
      else { node[0] = `i64.${m.op}_s`; node[1] = ['i64.extend_i32_s', ['local.get', m.ctr]] }
      node[2] = ['local.get', snap]
    }
    return snaps
  }

  const processNode = (node, parent, idx) => {
    if (!Array.isArray(node)) return
    // Break-block idiom `(block $brk (loop …))`: snaps go BEFORE the block —
    // any statement between the block label and the loop is "foreign content"
    // to the lane-vectorizer's matcher and would defeat the whole point.
    if (node[0] === 'block' && typeof node[1] === 'string' && node.length === 3
        && Array.isArray(node[2]) && node[2][0] === 'loop') {
      const snaps = processLoop(node[2])
      if (snaps.length) parent.splice(idx, 0, ...snaps)
      return
    }
    if (node[0] === 'loop') {
      const snaps = processLoop(node)
      if (snaps.length) parent.splice(idx, 0, ...snaps)
      return
    }
    for (let i = 0; i < node.length; i++) processNode(node[i], node, i)
  }

  for (let i = bodyStart; i < fn.length; i++) processNode(fn[i], fn, i)
  if (newLocals.length) fn.splice(bodyStart, 0, ...newLocals)
}

/**
 * CSE for `(f64.load offset=K (local.get $X))` over straight-line regions
 * where $X is an i32-typed local (an unboxed pointer in jz's value model).
 *
 * Aos hot path: `let p = rows[i]; xs[i] = p.x + p.y*0.25 + r;
 *                ys[i] = p.y - p.z*0.5;
 *                zs[i] = p.z + p.x*0.125`
 * — emits 6 f64.load on $p (each of x/y/z twice); collapses to 3 unique loads
 * shared via tee'd snap locals.
 *
 * Safety: candidacy is the emit-side `cseSafeLoadBases` whitelist (src/analyze.js),
 * stamped onto the func node as `fn.cseLoadBases`. Every base in it is a
 * bound-once unboxed pointer used solely as a member-read receiver whose
 * allocation kind is disjoint from every store the function performs. So
 * `(f64.store ADDR ...)` anywhere in the body cannot touch addresses reachable
 * via `$X + K` for a whitelisted $X — the proof is carried from emit, where the
 * VAL kinds and binding shapes are still known, never re-guessed at WAT level.
 *
 * Region boundaries that flush the table:
 *   - branch (br/br_if/br_table/return/unreachable)
 *   - non-pure call
 *   - loop / if  (control flow)
 *   - local.set/local.tee on a tracked $X (invalidates that X's entries)
 *   - store whose address tree references a tracked $X (defence-in-depth —
 *     the whitelist already guarantees this never happens)
 * Blocks are treated as transparent — recurse into children.
 */
export function cseScalarLoad(fn, fx = NO_MODULE) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return

  // Soundness gate: only the emit-proven non-aliasing bases. Absent the stamp
  // (e.g. a post-watrOptimize re-run on rebuilt nodes) the set is empty and the
  // pass is a strict no-op — never a speculative CSE.
  const bases = fn.cseLoadBases
  if (!(bases instanceof Set) || bases.size === 0) return

  let snapId = nextLocalId(fn, 'cs')
  const newLocals = []

  // CSE table: key `${X}|${K}` → { snapName | null, anchorParent, anchorIdx }
  const table = new Map()

  const invalidateLocal = (X) => {
    for (const key of table.keys()) {
      if (key.startsWith(`${X}|`)) table.delete(key)
    }
  }

  // Scan a node's subtree and return the set of tracked bases referenced via local.get.
  const collectGets = (node, out) => {
    walkAst(node, { enter: n => {
      if (n[0] === 'local.get' && typeof n[1] === 'string' && bases.has(n[1])) { out.add(n[1]); return false }
    } })
  }

  // Parse f64.load shape; returns { K, addrIdx } or null.
  const parseLoad = (node) => {
    if (!Array.isArray(node) || node[0] !== 'f64.load') return null
    let K = 0, addrIdx = 1
    if (typeof node[1] === 'string' && node[1].startsWith('offset=')) {
      K = parseInt(node[1].slice(7), 10) | 0
      addrIdx = 2
    }
    if (node.length <= addrIdx) return null
    return { K, addrIdx }
  }

  const walk = (node, parent, idx) => {
    if (!Array.isArray(node)) return
    const op = node[0]

    // Control-flow boundaries: clear table.
    if (op === 'br' || op === 'br_if' || op === 'br_table' || op === 'return' || op === 'unreachable') {
      // Process args first (a br_if value, br arg, etc. could still benefit from current table)
      for (let i = 1; i < node.length; i++) walk(node[i], node, i)
      table.clear()
      return
    }

    if (op === 'loop' || op === 'if') {
      // Recurse with a cleared table, then clear after (the compound may have
      // written). SIBLING ARMS ARE EXCLUSIVE PATHS: a CSE anchor minted in the
      // then-arm does not dominate the else-arm — an entry surviving into the
      // sibling reads a $__cs local that was never set on this path (wrong
      // value, or the zero-init). Each then/else arm gets its own fresh table.
      table.clear()
      for (let i = 1; i < node.length; i++) {
        if (Array.isArray(node[i]) && (node[i][0] === 'then' || node[i][0] === 'else')) table.clear()
        walk(node[i], node, i)
      }
      table.clear()
      return
    }

    if (op === 'call') {
      const callee = node[1]
      // Process args first.
      for (let i = 2; i < node.length; i++) walk(node[i], node, i)
      if (fx.writes(callee)) table.clear()
      return
    }

    if (op === 'call_ref' || op === 'call_indirect') {
      for (let i = 1; i < node.length; i++) walk(node[i], node, i)
      table.clear()
      return
    }

    if (op === 'local.set' || op === 'local.tee') {
      // Process value first.
      for (let i = 2; i < node.length; i++) walk(node[i], node, i)
      const X = node[1]
      if (typeof X === 'string') invalidateLocal(X)
      return
    }

    // Stores: process operands first; if address tree references any tracked X,
    // invalidate that X's entries.
    if (op === 'f64.store' || op === 'i32.store' || op === 'i64.store'
        || op === 'i32.store8' || op === 'i32.store16'
        || op === 'i64.store8' || op === 'i64.store16' || op === 'i64.store32'
        || op === 'f32.store') {
      // Address may be node[1] (raw) or node[2] (when node[1] is offset=/align= attr).
      let addrIdx = 1
      if (typeof node[1] === 'string' && (node[1].startsWith('offset=') || node[1].startsWith('align='))) {
        addrIdx = 2
      }
      for (let i = 1; i < node.length; i++) walk(node[i], node, i)
      const dirty = new Set()
      collectGets(node[addrIdx], dirty)
      for (const X of dirty) invalidateLocal(X)
      return
    }

    // f64.load: try CSE.
    const lp = parseLoad(node)
    if (lp) {
      const addr = node[lp.addrIdx]
      if (Array.isArray(addr) && addr[0] === 'local.get' && typeof addr[1] === 'string' && bases.has(addr[1])) {
        const X = addr[1]
        const key = `${X}|${lp.K}`
        const entry = table.get(key)
        if (entry) {
          if (!entry.snapName) {
            const snapName = `$__cs${snapId++}`
            entry.snapName = snapName
            newLocals.push(['local', snapName, 'f64'])
            // Wrap anchor with (local.tee $snap originalLoad).
            const orig = entry.anchorParent[entry.anchorIdx]
            entry.anchorParent[entry.anchorIdx] = ['local.tee', snapName, orig]
          }
          parent[idx] = ['local.get', entry.snapName]
          return
        } else {
          table.set(key, { snapName: null, anchorParent: parent, anchorIdx: idx })
          // Don't recurse; (local.get $X) has no children of interest.
          return
        }
      }
      // Non-CSE'able address; recurse to find inner loads.
      for (let i = 1; i < node.length; i++) walk(node[i], node, i)
      return
    }

    // Default: recurse.
    for (let i = 0; i < node.length; i++) walk(node[i], node, i)
  }

  for (let i = bodyStart; i < fn.length; i++) walk(fn[i], fn, i)

  if (newLocals.length) fn.splice(bodyStart, 0, ...newLocals)
}
