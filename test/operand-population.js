// An operand as each operator reads it: a heap value that may be missing, where null is 0 and
// undefined NaN to an operator that wants a number and both are text to one that wants text; and
// the one side a settled `||`, `&&`, `??` or `?:` leaves, a truth value read as one whatever kind
// the side never run has.
import test from 'tst'
import { modules, sampled } from './_population.js'

// a value by its kind: what a sum makes of a truth value is no number's
const SHOW = "const show = (v) => typeof v + ' ' + (typeof v === 'object' && v !== null ? 'heap' : v)"

const HEAP = { 'an array': '[1, 2]', 'an array of one': '[5]', 'an empty array': '[]', 'an object': '{ z: 1 }', 'a typed array': 'new Uint8Array([3])', 'a map': 'new Map()', 'an instance': 'new P(4)', 'a date': 'new Date(5)', 'an object with valueOf': '{ valueOf() { return 3 } }' }
const MISSING = { undefined: 'undefined', null: 'null' }
// how the operand reaches its operator: [what the module declares, the expression, what runs ahead]
const HELD = {
  'an element': (H, M) => [`const rows = [${H}, ${M}]`, 'rows[i]', ''],
  'a field': (H, M) => [`const box = { at: ${M} }\nconst set = (i) => { box.at = i ? ${M} : ${H} }`, 'box.at', 'set(i); '],
  "a call's result": (H, M) => [`const pick = (i) => i ? ${M} : ${H}`, 'pick(i)', ''],
}
const OTHERS = ['1', 'n', 'true', "'s'", 'undefined', 'null', 'x']
const BINARY = ['+', '-', '*', '<', '>=', '==', '!=', '===', '&', '|', '??', '||', '&&']
const UNARY = ['+x', '-x', '!x', '~x', 'typeof x', 'String(x)', '`${x}`', 'Number(x)', '(x ? 1 : 2)', 'Boolean(x)']

const missing = []
Object.entries(HEAP).forEach(([heap, H], a) => Object.entries(MISSING).forEach(([none, M], b) => Object.entries(HELD).forEach(([held, how], c) => {
  if ((a + b + c) % 2) return
  const [D, X, pre] = how(H, M)
  // (a Date's text is UTC here and the machine's own zone in Node: README, "ASCII case, UTC dates")
  const text = heap === 'a date' ? /^\(?[^=<>]* \+ |^String|^`/ : /^$/
  const exps = [...BINARY.flatMap(op => OTHERS.flatMap(o => o === 'x' ? [`x ${op} x`] : [`x ${op} ${o}`, `${o} ${op} x`])), ...UNARY].filter(e => !text.test(e))
  // each operator in a function of its own: what one shows of `x` tells another nothing
  missing.push({ name: `${heap} or ${none}, ${held}`, src: `class P { constructor(v) { this.v = v } }\n${D}\n${SHOW}\n` + exps.map((e, i) => `export const f${i} = (i, n) => { ${pre}const x = ${X}; return show(${e}) }`).join('\n') })
})))

// (a choice of literals: one whose truth is told and whose nullishness is not, and the other way round)
const CHOICE = ['(n > 1 ? null : 0)', "(n > 1 ? '' : undefined)", "(n > 1 ? 1 : 's')", '(n > 1 ? null : undefined)', "(n > 1 ? 0 : 's')"]
const LEFT = ['true', 'false', '1', '0', 'NaN', "'s'", "''", 'null', 'undefined', '!0', '(1 < 2)', '(2 < 1)', 'YES', 'NO', ...CHOICE]
const RIGHT = { 'a number': 'n', 'a truth value': '(n > 1)', text: "('t' + n)", 'an array': '[n]', nothing: 'none[n]', 'one of several kinds': 'mixed[n]', true: 'true', null: 'null' }
// how the answer is read
const READ = [e => `return show(${e})`, e => `const v = ${e}; return show(v)`, e => `return typeof (${e})`, e => `const a = [${e}, 5]; return show(a[n - n])`, e => `const o = { p: ${e} }; return show(o.p)`, e => `return (${e}) === true`, e => `return ${e}`]
const settled = Object.entries(RIGHT).map(([right, R], a) => {
  const exps = LEFT.flatMap(L => [...['&&', '||', '??'].map(op => `(${L} ${op} ${R})`), `(${L} ? ${R} : 5)`, `(${L} ? 't' : ${R})`, `(${L} ? (n > 2) : ${R})`, `(${L} ? ${R} : (n > 2))`])
  // (a test the kind of an argument settles, once the helper stands in the place of its call)
  exps.push(`plain(${R})`, `heapless(${R})`, `' ' + plain(${R})`, `[plain(${R})][0]`, `plain(${R}) === true`)
  return { name: `beside ${right}`, src: `const YES = true, NO = false, none = [], mixed = [1, 't', true, null, [2]]\n${SHOW}
const plain = (v) => typeof v === 'object' ? 'heap' : v
const heapless = (v) => typeof v !== 'object' && v
` + exps.map((e, i) => `export const f${i} = (n) => { ${READ[(i + a) % READ.length](e)} }`).join('\n') }
})

test(sampled('a heap value or nothing under each operator: as Node'), () => {
  modules('missing operands', missing, { configs: [2], args: [[0, 2], [1, 2]] })
  modules('missing operands, by level', missing.filter((_, i) => i % 5 === 2), { configs: [0, 'size', 'speed'], args: [[0, 2], [1, 2]] })
})
test(sampled('the side a settled choice leaves: as Node'), () => modules('settled choices', settled, { configs: [0, 2, 'size', 'speed'], args: [[1], [2], [3]] }))
