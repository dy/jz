/**
 * TEMP-PROBE: branch hints on the arms the runtime's slow path takes.
 *
 * An `if` one arm of which is the runtime's own (a call of a helper, a throw, a trap) and the
 * other inline code is written with a `metadata.code.branch_hint`: the engine lays the hinted arm
 * out of line and keeps the values live across its calls out of the other arm's registers' way.
 * The hint stands between the condition and the arms, where watr's encoder gives it the offset
 * of the `if` itself.
 *
 * @module optimize/branch-hints
 */
const MODE = globalThis.process?.env?.JZ_X_HINT || ''
const SET = new Set((globalThis.process?.env?.JZ_X_SET || '__frame_late').split(',').map(n => '$' + n))
const strip = (s) => {
  let out = ''
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 0xe000 || c > 0xe0ff) out += s[i] }
  return out
}
const isCall = (n) => n[0] === 'call' && typeof n[1] === 'string'
const never = (n) => Array.isArray(n) && (n[0] === 'throw' || n[0] === 'unreachable' || (isCall(n) && strip(n[1]).startsWith('$__throw')) || n.some(never))
const inSet = (n) => Array.isArray(n) && (n[0] === 'throw' || n[0] === 'unreachable' || (isCall(n) && (SET.has(strip(n[1])) || strip(n[1]).startsWith('$__throw'))) || n.some(inSet))
const runtime = (n) => Array.isArray(n) && (n[0] === 'throw' || n[0] === 'unreachable' || (isCall(n) && strip(n[1]).startsWith('$__')) || n.some(runtime))
const calls = (n) => Array.isArray(n) && (n[0] === 'call' || n[0] === 'call_indirect' || n[0] === 'call_ref' || n[0] === 'throw' || n[0] === 'unreachable' || n.some(calls))

export function hintBranches(module) {
  if (!MODE) return 0
  const cold = MODE === 'never' ? never : MODE === 'rt' ? runtime : inSet
  let count = 0
  const walk = (n) => {
    if (!Array.isArray(n)) return
    for (let i = 0; i < n.length; i++) walk(n[i])
    if (n[0] !== 'if') return
    let ti = -1
    for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && n[i][0] === 'then') { ti = i; break }
    if (ti < 0) return
    const els = Array.isArray(n[ti + 1]) && n[ti + 1][0] === 'else' ? n[ti + 1] : null
    let tc = cold(n[ti]), ec = els ? cold(els) : false
    if (MODE === 'rt') { if (tc && els && calls(els)) return; if (ec && calls(n[ti])) return }
    if (tc === ec) return
    n.splice(ti, 0, ['@metadata.code.branch_hint', tc ? '"\\00"' : '"\\01"'])
    count++
  }
  for (const f of module) if (Array.isArray(f) && f[0] === 'func') walk(f)
  return count
}
