/**
 * A pattern held as a value: in a table, a field, a parameter, whatever no one literal is known for.
 *
 * An instance's layout says which literal made it (`regexSid`), so what differs by pattern is a jump table over the
 * layouts: the matcher (`__rx_next`), the names of the groups, and a word of what the methods ask, the groups it captures
 * over its flags (`__rx_info`). The rest of a method is one function for every pattern of the program.
 *
 * @module regex/held
 */

import { typed, UNDEF_NAN, NULL_NAN, MAX_CLOSURE_ARITY } from '../../src/ir.js'
import { deps } from '../../src/bridge.js'
import { ctx, inc, PTR, LAYOUT, declGlobal } from '../../src/ctx.js'
import { BOX_TAG0 } from '../../layout.js'
import { memberUses } from '../../src/member-uses.js'
import { throwHelperName } from '../core/error-object.js'
import { EMPTY_STRING } from '../string.js'

const G = 1, Y = 2, U = 4, NAMED = 8, GROUPS = 4

/** The slots of an instance whose pattern only the run knows (src/std/regexp.js), its layout's `[pattern, flags]` null. */
export const MADE_SLOTS = ['lastIndex', ' source', ' flags', ' steps', ' info', ' names']

const get = (l) => `(local.get $${l})`, set = (l, v) => `(local.set $${l} ${v})`, int = (n) => `(i32.const ${n})`
const add = (a, b) => `(i32.add ${a} ${b})`, slot = (base, i) => add(base, `(i32.shl ${i} (i32.const 3))`)
const UNDEFINED = `(f64.const nan:${UNDEF_NAN})`, NULL = `(f64.const nan:${NULL_NAN})`
const list = (at) => `(call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) ${at})`

// What a walk of the matches of `$re` in `$str` reads.
const SPAN = '(local $off i32) (local $len i32) (local $info i32) (local $at i32) (local $end i32)'
const READ = `${set('off', '(call $__str_to_buf (local.get $str))')} ${set('len', '(call $__str_length (local.get $str))')} ${set('info', '(call $__rx_info (local.get $re))')}`
const asks = (flags) => `(i32.and ${get('info')} ${int(flags)})`
const next = (pos) => `(call $__rx_next ${get('re')} ${get('off')} ${get('len')} ${pos}) (local.set $end) (local.set $at)`
const missed = `(i32.lt_s ${get('at')} (i32.const 0))`
const step = (at) => `(if (result i32) ${asks(U)} (then (call $__regex_step ${get('off')} ${get('len')} ${at})) (else ${add(at, int(1))}))`
// Where the match after `$at` to `$end` may begin: past an empty one, a character on.
const onward = `(if (result i32) (i32.eq ${get('at')} ${get('end')}) (then ${step(get('end'))}) (else ${get('end')}))`
const moveCursor = (n) => `(f64.store (i32.wrap_i64 ${get('re')}) (f64.convert_i32_s ${n}))`
const between = (a, b) => `(call $__str_slice ${get('str')} ${a} ${b})`

/** Registers the functions; answers `held(name, …args)`, a call of one, which answers an f64. `text(s)` is a string
 *  constant's i64 expression, `matcherOf(pattern, flags)` what the compiled pattern is: its matcher's id, how many groups
 *  it captures and their names. */
export const heldPatterns = ({ text, matcherOf }) => {
  const patterns = () => [...ctx.schema.regexSids].map(([sid, [pattern, flags]]) => [sid, pattern === null ? { made: true, names: [], groups: 0 } : { ...matcherOf(pattern, flags), flags: flags || '' }])
  /** `arm(m)`, statements that end the function for the pattern of `$re`. */
  const perPattern = (arm) => {
    const all = patterns()
    if (all.length < 2) return all.map(([, m]) => arm(m)).join('')
    const at = new Map(all.map(([sid], i) => [sid, i])), lo = Math.min(...at.keys()), hi = Math.max(...at.keys()), labels = []
    for (let sid = lo; sid <= hi; sid++) labels.push(`$p${at.get(sid) ?? 0}`)
    return all.reduce((inner, [, m], i) => `(block $p${i} ${inner})\n    ${arm(m)}`,
      `(br_table ${labels.join(' ')} $p0 (i32.sub (i32.and (i32.wrap_i64 (i64.shr_u ${get('re')} (i64.const ${LAYOUT.AUX_SHIFT}))) (i32.const ${LAYOUT.AUX_MASK})) (i32.const ${lo})))`)
  }
  const made = () => patterns().some(([, m]) => m.made), slotOf = (name) => `offset=${8 * MADE_SLOTS.indexOf(name)} (i32.wrap_i64 ${get('re')})`
  const run = (name, ...args) => `(i32.trunc_sat_f64_s (call $${ctx.module.resolvedModules.get('jz:regexp').exports.get(name)} ${args.join(' ')}))`, number = (v) => `(f64.convert_i32_s ${v})`
  const extras = () => ['index', 'input'].filter(k => memberUses().read.has(k)), named = () => patterns().some(([, m]) => m.made || m.names.some(Boolean))
  const lib = (name, needs, body) => { deps({ [name]: needs }); ctx.core.stdlib[name] = body }

  lib('__rx_info', [], () => `(func $__rx_info (param $re i64) (result i32)
    ${perPattern((m) => m.made ? `(return (i32.trunc_sat_f64_s (f64.load ${slotOf(' info')})))` : `(return ${int(m.groups << GROUPS | (m.names.some(Boolean) ? NAMED : 0) | (/[uv]/.test(m.flags) ? U : 0) | (m.flags.includes('y') ? Y : 0) | (m.flags.includes('g') ? G : 0))})`)}
    (i32.const 0))`)
  lib('__rx_next', [], () => `(func $__rx_next (param $re i64) (param $off i32) (param $len i32) (param $pos i32) (result i32 i32)
    ${perPattern((m) => m.made ? `(return ${run('__re_find', `(f64.load ${slotOf(' steps')})`, ...['off', 'len', 'pos'].map(l => number(get(l))))} ${run('__re_end')})`
      : `(return (call $__regex_next_${m.id} ${get('off')} ${get('len')} ${get('pos')}))`)}
    (i32.const -1) (i32.const -1))`)
  // The names of the groups in an array, undefined for a group that has none.
  lib('__rx_names', ['__alloc_hdr', '__mkptr'], () => `(func $__rx_names (param $re i64) (result i64) (local $t i32)
    ${perPattern((m) => m.made ? `(return (select (i64.const 0) (i64.load ${slotOf(' names')}) (i64.eq (i64.load ${slotOf(' names')}) (i64.const ${UNDEF_NAN}))))` : !m.names.some(Boolean) ? '(return (i64.const 0))' : `${set('t', `(call $__alloc_hdr ${int(m.groups)} ${int(m.groups)})`)}
      ${Array.from({ length: m.groups }, (_, k) => `(i64.store offset=${8 * k} ${get('t')} ${m.names[k + 1] ? text(m.names[k + 1]) : `(i64.const ${UNDEF_NAN})`})`).join(' ')}
      (return (i64.reinterpret_f64 ${list(get('t'))}))`)}
    (i64.const 0))`)

  // The last match's captures, `$n` pairs of where each begins and ends, out of the matcher's globals: what is called next
  // may match a pattern of its own.
  lib('__rx_captures', [], () => `(func $__rx_captures (param $re i64) (param $t i32) (param $n i32)
    ${made() ? perPattern((m) => m.made ? `(loop $on (if ${get('n')} (then ${set('n', `(i32.sub ${get('n')} (i32.const 1))`)}
      ${[0, 4].map(o => `(i32.store offset=${o} ${slot(get('t'), get('n'))} ${run('__re_mark', number(`(i32.add (i32.shl ${get('n')} (i32.const 1)) ${int(o ? 3 : 2)})`))})`).join(' ')} (br $on)))) (return)` : '(br $literal)').replace(/^/, '(block $literal ') + ')' : ''}
    ${Array.from({ length: Math.max(0, ...patterns().map(([, m]) => m.groups)) }, (_, k) => `(br_if 0 (i32.le_u ${get('n')} ${int(k)}))
    (i32.store offset=${8 * k} ${get('t')} (global.get $__re_g${k + 1}_start)) (i32.store offset=${8 * k + 4} ${get('t')} (global.get $__re_g${k + 1}_end))`).join('\n    ')})`)
  lib('__rx_group', ['__str_slice'], () => `(func $__rx_group (param $str i64) (param $t i32) (param $k i32) (result f64)
    ${set('t', slot(get('t'), get('k')))}
    (if (result f64) (i32.lt_s (i32.load ${get('t')}) (i32.const 0)) (then ${UNDEFINED})
      (else ${between(`(i32.load ${get('t')})`, `(i32.load offset=4 ${get('t')})`)})))`)
  // The object of the named groups
  lib('__rx_groups', ['__hash_new_small', '__hash_set', '__rx_group', '__len', '__ptr_offset'], () => `(func $__rx_groups (param $names i64) (param $str i64) (param $t i32) (result f64)
    (local $k i32) (local $n i32) (local $at i32) (local $name i64) (local $out f64)
    ${set('out', '(call $__hash_new_small)')} ${set('n', `(call $__len ${get('names')})`)} ${set('at', `(call $__ptr_offset ${get('names')})`)}
    (loop $on
      ${set('name', `(i64.load ${slot(get('at'), get('k'))})`)}
      (if (i64.ne ${get('name')} (i64.const ${UNDEF_NAN})) (then
        ${set('out', `(f64.reinterpret_i64 (call $__hash_set (i64.reinterpret_f64 ${get('out')}) ${get('name')} (i64.reinterpret_f64 (call $__rx_group ${get('str')} ${get('t')} ${get('k')}))))`)}))
      (br_if $on (i32.lt_u (local.tee $k ${add(get('k'), int(1))}) ${get('n')})))
    ${get('out')})`)
  // exec's answer for the match at `$at` to `$end`
  lib('__rx_result', () => ['__alloc', '__alloc_hdr', '__mkptr', '__str_slice', '__rx_captures', '__rx_group', ...(named() || extras().length ? ['__dyn_set'] : []), ...(named() ? ['__rx_groups', '__rx_names'] : [])],
    () => { const put = (key, v) => `(drop (call $__dyn_set (i64.reinterpret_f64 ${get('out')}) ${text(key)} ${v}))`; return `(func $__rx_result (param $re i64) (param $str i64) (param $info i32) (param $at i32) (param $end i32) (result f64)
    (local $n i32) (local $k i32) (local $t i32) (local $arr i32) (local $out f64)
    ${set('n', `(i32.shr_u ${get('info')} ${int(GROUPS)})`)}
    (if ${get('n')} (then ${set('t', `(call $__alloc (i32.shl ${get('n')} (i32.const 3)))`)} (call $__rx_captures ${get('re')} ${get('t')} ${get('n')})))
    ${set('arr', `(call $__alloc_hdr ${add(get('n'), int(1))} ${add(get('n'), int(1))})`)}
    (f64.store ${get('arr')} ${between(get('at'), get('end'))})
    (block $done (loop $on
      (br_if $done (i32.ge_u ${get('k')} ${get('n')}))
      (f64.store offset=8 ${slot(get('arr'), get('k'))} (call $__rx_group ${get('str')} ${get('t')} ${get('k')}))
      ${set('k', add(get('k'), int(1)))} (br $on)))
    ${set('out', list(get('arr')))}
    ${extras().map(k => put(k, k === 'index' ? `(i64.reinterpret_f64 (f64.convert_i32_s ${get('at')}))` : get('str'))).join('\n    ')}
    ${named() ? `(if ${asks(NAMED)} (then ${put('groups', `(i64.reinterpret_f64 (call $__rx_groups (call $__rx_names ${get('re')}) ${get('str')} ${get('t')}))`)}))` : ''}
    ${get('out')})` })

  // ToLength of the instance's cursor, which a pattern of neither /g nor /y leaves alone
  lib('__rx_cursor', ['__to_num'], () => `(func $__rx_cursor (param $re i64) (param $info i32) (result i32) (local $n f64)
    (if (i32.eqz ${asks(G | Y)}) (then (return (i32.const 0))))
    ${set('n', `(f64.load (i32.wrap_i64 ${get('re')}))`)}
    (if (f64.ne ${get('n')} ${get('n')}) (then ${set('n', `(call $__to_num (i64.reinterpret_f64 ${get('n')}))`)}))
    (i32.trunc_sat_f64_s (f64.min (f64.max (f64.const 0) ${get('n')}) (f64.const 2147483647))))`)
  // RegExpBuiltinExec (22.2.7.2) up to its answer: the match from the cursor on, which moves to its end or back to the start
  const find = `${READ}
    ${next(`(call $__rx_cursor ${get('re')} ${get('info')})`)}
    (if ${asks(G | Y)} (then ${moveCursor(`(select (i32.const 0) ${get('end')} ${missed})`)}))`
  const walk = ['__str_to_buf', '__str_length', '__rx_info', '__rx_next', '__rx_cursor', '__regex_step']
  lib('__rx_test', walk, () => `(func $__rx_test (param $re i64) (param $str i64) (result f64) ${SPAN}
    ${find}
    (f64.convert_i32_u (i32.eqz ${missed})))`)
  lib('__rx_exec', [...walk, '__rx_result'], () => `(func $__rx_exec (param $re i64) (param $str i64) (result f64) ${SPAN}
    ${find}
    (if (result f64) ${missed} (then ${NULL}) (else (call $__rx_result ${get('re')} ${get('str')} ${get('info')} ${get('at')} ${get('end')}))))`)
  lib('__rx_search', walk, () => `(func $__rx_search (param $re i64) (param $str i64) (result f64) ${SPAN}
    ${READ} ${next(int(0))} (f64.convert_i32_s ${get('at')}))`)
  // match: exec's answer, or with /g the text of every match
  lib('__rx_match', [...walk, '__rx_exec', '__str_slice', '__alloc_hdr', '__list_put', '__mkptr'], () => `(func $__rx_match (param $re i64) (param $str i64) (result f64) ${SPAN} (local $arr i32)
    ${READ}
    (if (i32.eqz ${asks(G)}) (then (return (call $__rx_exec ${get('re')} ${get('str')}))))
    ${moveCursor(int(0))}
    ${next(int(0))}
    (if ${missed} (then (return ${NULL})))
    ${set('arr', `(call $__alloc_hdr (i32.const 0) (i32.const 8))`)}
    (loop $match
      ${set('arr', `(call $__list_put ${get('arr')} ${between(get('at'), get('end'))})`)}
      ${next(onward)}
      (br_if $match (i32.eqz ${missed})))
    ${list(get('arr'))})`)
  // The pattern of a method that takes one with /g alone (22.1.3.14, 22.1.3.20)
  const throwLocal = () => throwHelperName(ctx, 'TypeError', 'the method must be called with a global RegExp argument')
  lib('__rx_global', () => ['__rx_info', throwLocal()], () => `(func $__rx_global (param $re i64) (result i64)
    (if (i32.eqz (i32.and (call $__rx_info ${get('re')}) ${int(G)})) (then (call $${throwLocal()}) (unreachable)))
    ${get('re')})`)
  lib('__rx_match_all', [...walk, '__rx_result', '__alloc_hdr', '__list_put', '__mkptr'], () => `(func $__rx_match_all (param $re i64) (param $str i64) (result f64) ${SPAN} (local $arr i32)
    ${READ}
    ${set('arr', `(call $__alloc_hdr (i32.const 0) (i32.const 8))`)}
    ${next(`(call $__rx_cursor ${get('re')} ${get('info')})`)}
    (block $done (loop $match
      (br_if $done ${missed})
      ${set('arr', `(call $__list_put ${get('arr')} (call $__rx_result ${get('re')} ${get('str')} ${get('info')} ${get('at')} ${get('end')}))`)}
      ${next(onward)}
      (br $match)))
    ${list(get('arr'))})`)

  // A function replacement's call over a list of `$argc` arguments, the slots and past them the spill (module/function.js)
  const calls = () => !!ctx.closure?.call
  lib('__rx_call', ['__to_str'], () => `(func $__rx_call (param $fn i64) (param $args i32) (param $argc i32) (result i64)
    ${ctx.scope.globals.has('__closure_spill') ? `(global.set $__closure_spill ${get('args')})` : ''}
    (call $__to_str (i64.reinterpret_f64 (call_indirect (type $ftN) (f64.reinterpret_i64 ${get('fn')}) ${get('argc')}
      ${Array.from({ length: ctx.closure.width ?? MAX_CLOSURE_ARITY }, (_, i) => `(if (result f64) (i32.gt_u ${get('argc')} ${int(i)}) (then (f64.load offset=${8 * i} ${get('args')})) (else ${UNDEFINED}))`).join('\n      ')}
      ${ctx.closure.receiver ? UNDEFINED : ''}
      (i32.wrap_i64 (i64.and (i64.shr_u ${get('fn')} (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))))))`)
  // replace (22.2.6.11): a function is called with the match, each group's text or undefined, where the match begins, the
  // string and, where the pattern names groups, the object of them; any other value is a text whose `$` patterns expand.
  const part = (to) => `(call $__sb_append_part (i64.reinterpret_f64 ${get('acc')}) ${get('str')} ${get('from')} ${to})`
  lib('__rx_replace', () => [...walk, '__alloc', '__sb_append_part', '__sb_seal', '__str_subst', '__to_str', '__rx_captures', '__rx_names', ...(calls() ? ['__str_slice', '__sb_append', '__alloc_hdr', '__rx_call', '__rx_group', '__rx_groups'] : [])],
    () => `(func $__rx_replace (param $re i64) (param $str i64) (param $repl i64) (result f64) ${SPAN}
    (local $pos i32) (local $from i32) (local $n i32) (local $k i32) (local $t i32) (local $call i32) (local $args i32) (local $names i64) (local $acc f64)
    ${calls() ? set('call', `(i64.eq (i64.shr_u ${get('repl')} (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${BOX_TAG0 | PTR.CLOSURE}))`) : ''}
    (if (i32.eqz ${get('call')}) (then ${set('repl', `(call $__to_str ${get('repl')})`)}))
    ${READ}
    ${set('n', `(i32.shr_u ${get('info')} ${int(GROUPS)})`)}
    ${set('t', `(call $__alloc (i32.shl ${get('n')} (i32.const 3)))`)}
    ${set('names', `(call $__rx_names ${get('re')})`)}
    ${calls() ? `(if ${get('call')} (then ${set('args', `(call $__alloc_hdr ${add(get('n'), int(4))} ${add(get('n'), int(4))})`)}))` : ''}
    (if ${asks(G)} (then ${moveCursor(int(0))}) (else ${set('pos', `(call $__rx_cursor ${get('re')} ${get('info')})`)}))
    ${set('acc', EMPTY_STRING)}
    (block $done (loop $match
      ${next(get('pos'))}
      (if (i32.eq ${asks(G | Y)} ${int(Y)}) (then ${moveCursor(`(select (i32.const 0) ${get('end')} ${missed})`)}))
      (br_if $done ${missed})
      (call $__rx_captures ${get('re')} ${get('t')} ${get('n')})
      ${set('acc', part(get('at')))}
      ${set('acc', `${calls() ? `(if (result f64) ${get('call')}
        (then
          (f64.store ${get('args')} ${between(get('at'), get('end'))})
          ${set('k', int(0))}
          (block $all (loop $on
            (br_if $all (i32.ge_u ${get('k')} ${get('n')}))
            (f64.store offset=8 ${slot(get('args'), get('k'))} (call $__rx_group ${get('str')} ${get('t')} ${get('k')}))
            ${set('k', add(get('k'), int(1)))} (br $on)))
          ${set('k', slot(get('args'), get('n')))}
          (f64.store offset=8 ${get('k')} (f64.convert_i32_s ${get('at')}))
          (i64.store offset=16 ${get('k')} ${get('str')})
          (if ${asks(NAMED)} (then (f64.store offset=24 ${get('k')} (call $__rx_groups ${get('names')} ${get('str')} ${get('t')}))))
          (call $__sb_append (i64.reinterpret_f64 ${get('acc')}) (call $__rx_call ${get('repl')} ${get('args')} (i32.add ${get('n')} (select (i32.const 4) (i32.const 3) ${asks(NAMED)})))))
        (else ` : ''}(call $__str_subst ${get('acc')} ${get('str')} ${get('at')} ${get('end')} ${get('repl')} ${get('t')} ${get('n')} ${get('names')})${calls() ? '))' : ''}`)}
      ${set('from', get('end'))}
      ${set('pos', onward)}
      (br_if $match ${asks(G)})))
    (call $__sb_seal ${part(get('len'))}))`)

  // split (22.2.6.14): the text between the matches, each match's captures between them, `$limit` in all. The pattern's own
  // /y counts for nothing: the walk looks for a match at every place.
  const piece = (v) => `${set('arr', `(call $__list_put ${get('arr')} ${v})`)}
          (br_if $full (i32.ge_u (i32.load (i32.sub ${get('arr')} (i32.const 8))) ${get('limit')}))`
  lib('__rx_split', [...walk, '__alloc', '__alloc_hdr', '__list_put', '__mkptr', '__str_slice', '__rx_captures', '__rx_group'], () => `(func $__rx_split (param $re i64) (param $str i64) (param $limit i32) (result f64) ${SPAN}
    (local $pos i32) (local $from i32) (local $n i32) (local $k i32) (local $t i32) (local $arr i32)
    ${READ}
    ${set('n', `(i32.shr_u ${get('info')} ${int(GROUPS)})`)}
    ${set('t', `(call $__alloc (i32.shl ${get('n')} (i32.const 3)))`)}
    ${set('arr', `(call $__alloc_hdr (i32.const 0) (i32.const 8))`)}
    (block $full
      (br_if $full (i32.eqz ${get('limit')}))
      (block $done (loop $next
        ;; the empty text a match covers is no piece
        (br_if $done (i32.and (i32.ge_s ${get('pos')} ${get('len')}) (i32.ne ${get('len')} (i32.const 0))))
        ${next(get('pos'))}
        (if (i32.eqz ${get('len')}) (then (br_if $full (i32.eqz ${missed})) (br $done)))
        (if ${missed} (then
          (br_if $done (i32.eqz ${asks(Y)}))
          ${set('pos', step(get('pos')))} (br $next)))
        (br_if $done (i32.ge_s ${get('at')} ${get('len')}))
        ;; one of nothing where the last ended
        (if (i32.eq ${get('end')} ${get('from')}) (then ${set('pos', step(get('at')))} (br $next)))
        (call $__rx_captures ${get('re')} ${get('t')} ${get('n')})
        ${piece(between(get('from'), get('at')))}
        ${set('k', int(0))}
        (block $all (loop $on
          (br_if $all (i32.ge_u ${get('k')} ${get('n')}))
          ${piece(`(call $__rx_group ${get('str')} ${get('t')} ${get('k')})`)}
          ${set('k', add(get('k'), int(1)))} (br $on)))
        ${set('from', get('end'))}
        ${set('pos', onward)}
        (br $next)))
      ${piece(between(get('from'), get('len')))})
    ${list(get('arr'))})`)

  return (name, ...args) => {
    ctx.module.include('number')
    ctx.module.include('collection')
    if (name === '__rx_replace' && calls() && ctx.closure.rest) declGlobal('__closure_spill', 'i32')
    inc(name)
    return typed(['call', `$${name}`, ...args], 'f64')
  }
}
