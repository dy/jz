/**
 * The BigInts a program may hold (ECMA-262 2024, 6.1.6.2).
 *
 * Those it makes itself: a literal, `BigInt(…)`, an element of a typed array of them, a DataView's read. And those of the
 * host, which a program takes that asks what a value is, by `typeof` or by reading what it caught, where the host has a
 * way in (compile/func-exports.js hostBigintIngress). A program with neither carries no arm for one, wherever a value of
 * any kind is read, compared, joined or kept.
 *
 * @module program-facts/bigints
 */
import { walkAst } from '../../ast.js'
import { ctx } from '../../ctx.js'
import { hostBigintIngress } from '../func-exports.js'

const ASKED = 1, CAUGHT = 2, MADE = 4
const MAKERS = ['BigInt', 'BigInt64Array', 'BigUint64Array', 'new.BigInt64Array', 'new.BigUint64Array']
const makes = (callee) => typeof callee === 'string'
  ? MAKERS.some(m => callee === m || callee.startsWith(m) && callee[m.length] === '.')
  : Array.isArray(callee) && callee[0] === '.' && (callee[2] === 'getBigInt64' || callee[2] === 'getBigUint64' || MAKERS.includes(callee[1]))

const mentions = (n, name) => n === name ? 1 : Array.isArray(n) ? n.reduce((sum, c) => sum + mentions(c, name), 0) : 0
// Whether a handler reads what it caught, past giving it the name the source has for it (`let e = caught`).
function readsCaught(name, handler) {
  let alias = null
  walkAst(handler, { enter: n => { if (n[0] === '=' && n[2] === name && typeof n[1] === 'string') alias = n[1] } })
  return mentions(handler, name) > (alias === null ? 0 : 1) || alias !== null && mentions(handler, alias) > 1
}
const brings = (n) => n[0] === 'bigint' || n[0] === '()' && makes(n[1]) ? MADE
  : n[0] === 'typeof' ? ASKED : n[0] === 'catch' && typeof n[2] === 'string' && readsCaught(n[2], n[3]) ? CAUGHT : 0

// What the code of `ast`, the bundled modules' statements and the functions of `list` brings.
function brought(ast, list) {
  let all = 0
  const visit = (root) => { if (all < MADE) walkAst(root, { enter: n => { all |= brings(n); return all < MADE } }) }
  visit(ast)
  for (const init of ctx.module.moduleInits ?? []) visit(init)
  for (const f of list) if (!f.raw) { visit(f.body); for (const value of Object.values(f.defaults ?? {})) visit(value) }
  return all
}

/** As the plan begins: whether the source makes any (`ctx.plans.ownBigint`), so that its types say from the first sweep on
 *  where one may stand. The host's are settled with the boundary, below. */
export function seedBigints(ast) {
  ctx.plans.bigint = ctx.plans.ownBigint = brought(ast, ctx.funcs.list) >= MADE
}

/** As it ends, of what can run (`runs`, a function's test): whether the program makes any, and whether it may hold one
 *  (`ctx.plans.bigint`). */
export function settleBigints(ast, runs) {
  const all = brought(ast, ctx.funcs.list.filter(runs))
  ctx.plans.ownBigint = all >= MADE
  ctx.plans.bigint = all >= MADE || all > 0 && hostBigintIngress((all & CAUGHT) !== 0)
}
