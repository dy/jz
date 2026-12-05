/**
 * The op names the passes over a module's text ask about, each set written once: which ops
 * compare, which call, what an expression may not hold to be moved or skipped, which nodes
 * hold statements.
 *
 * (Sets, not patterns: the compiler compiles itself, and its source keeps to plain string tests.)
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
/** The nodes that hold a list of statements, and the nodes of a function's head. */
export const LISTS = new Set(['func', 'block', 'loop', 'then', 'else'])
export const HEADER = new Set(['export', 'param', 'result', 'local', 'type'])
