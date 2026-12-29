/**
 * The op names the passes over a module's text ask about, each set written once: which ops
 * compare, which call, what an expression may not hold to be moved or skipped, which nodes
 * hold statements.
 *
 * (Sets, not patterns: the compiler compiles itself, and its source keeps to plain string tests;
 * the scalar operators, a family of four types, are the one pattern.)
 *
 * @module optimize/op-sets
 */
import { isMemWrite } from 'watr/optimize'

const isArr = Array.isArray

/** The float comparisons. */
export const FLOAT_TESTS = new Set(['f64.eq', 'f64.ne', 'f64.lt', 'f64.gt', 'f64.le', 'f64.ge', 'f32.eq', 'f32.ne', 'f32.lt', 'f32.gt', 'f32.le', 'f32.ge'])
/** Every comparison: each answers an i32 that is 0 or 1. */
export const TESTS = new Set([...FLOAT_TESTS, 'i32.eqz', 'i64.eqz',
  'i32.eq', 'i32.ne', 'i32.lt_s', 'i32.lt_u', 'i32.gt_s', 'i32.gt_u', 'i32.le_s', 'i32.le_u', 'i32.ge_s', 'i32.ge_u',
  'i64.eq', 'i64.ne', 'i64.lt_s', 'i64.lt_u', 'i64.gt_s', 'i64.gt_u', 'i64.le_s', 'i64.le_u', 'i64.ge_s', 'i64.ge_u'])
/** A call that comes back, and a call whose callee the text does not name. */
export const CALLS = new Set(['call', 'call_indirect', 'call_ref'])
export const INDIRECT = new Set(['call_indirect', 'call_ref', 'return_call_indirect', 'return_call_ref'])
/**
 * What a pass that moves an expression, or runs it at its own choice, stops at: a call, a
 * local or a global set, a way out, a node that holds statements. A `local.tee` and a write
 * of memory (watr's `isMemWrite`) are asked beside it, by `quiet` or by the pass.
 */
export const BARRIERS = new Set(['call', 'call_indirect', 'call_ref', 'return_call', 'return_call_indirect', 'return_call_ref', 'global.set', 'local.set',
  'br', 'br_if', 'br_table', 'return', 'unreachable', 'throw', 'block', 'loop', 'if', 'try', 'try_table'])
/** Whether running `n` or not changes nothing but its own value: it writes nothing, calls nothing, leaves nothing. */
export const quiet = (n) => !isArr(n) || !(BARRIERS.has(n[0]) || n[0] === 'local.tee' || typeof n[0] === 'string' && isMemWrite(n[0])) && n.every(quiet)
// A scalar operation that writes nothing: a read of a local or a global, a choice, an operator of
// i32, i64, f32 or f64 but a store (a load reads memory, a division may trap).
const SCALAR = /^(?:local\.get|global\.get|select|(?:i32|i64|f32|f64)\.(?!store)[a-z0-9_]+)$/
/** Whether `op` is such an operation; `reads`: whether it may read memory, else it reads locals and globals alone. */
export const scalarOp = (op, reads = true) => typeof op === 'string' && SCALAR.test(op) && (reads || op.indexOf('.load') < 0)
/** Whether `n` is `quiet` and of scalar operations alone (no lane, bulk or atomic operation); `reads` as for `scalarOp`. */
export const quietScalar = (n, reads = true) => isArr(n)
  ? scalarOp(n[0], reads) && n.every((x, i) => i === 0 || typeof x === 'number' || typeof x === 'string' || quietScalar(x, reads))
  : typeof n === 'number' || typeof n === 'string'
/** Whether operation `op` may trap on its operands' values: an integer division or remainder, a
 *  float's truncation to a word that does not saturate. */
export const trapsOp = (op) => typeof op === 'string' && (op.startsWith('i32.') || op.startsWith('i64.')) && (op.includes('.div_') || op.includes('.rem_') || op.includes('.trunc_f'))
/** Whether node `n` may trap: such an operation, but a division or a remainder by a literal neither
 *  zero nor, signed, -1 (INT_MIN / -1 traps). */
export const traps = (n) => trapsOp(n[0]) && (n[0].includes('.trunc_f') || !safeDivisor(literalOf(n[2]), n[0].endsWith('.div_s')))
const literalOf = (d) => isArr(d) && d.length === 2 && (d[0] === 'i32.const' || d[0] === 'i64.const') ? Number(d[1]) : 0
const safeDivisor = (k, signed) => (k < 0 || k > 0) && !(signed && k === -1)
/** The nodes that hold a list of statements, and the nodes of a function's head. */
export const LISTS = new Set(['func', 'block', 'loop', 'then', 'else'])
export const HEADER = new Set(['export', 'param', 'result', 'local', 'type'])

/** The register arithmetic an invariant may be made of: no load, no store, no call, no trap
 *  (optimize/licm.js, the roots of optimize/address.js). */
export const PURE_LICM_OPS = new Set([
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
/** Whether `n` reads one of the locals `names` by a `local.get`. */
export const readsOf = (n, names) => isArr(n) && (n[0] === 'local.get' && names.has(n[1]) || n.some(c => readsOf(c, names)))
/** Whether `n` is register arithmetic alone: of constants, locals and the operators above. */
export const arithmetic = (n) => isArr(n) && (n[0] === 'local.get' || typeof n[0] === 'string' && n[0].endsWith('.const') || PURE_LICM_OPS.has(n[0]) && n.every((c, i) => i === 0 || arithmetic(c)))
