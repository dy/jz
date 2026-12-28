// A method called on a value of no known kind: its parts are evaluated once each and in the order of
// ECMA-262 13.3.6.1 (the receiver, what it holds under the name, the arguments), whatever the receiver
// turns out to be: a builtin's, one that owns a member of the builtin's name, one that has no such method.
//
// The arms of such a call each wrote its arguments out again: nine copies of one expression, eighty-one of
// a call nested in it. They are held once ahead of the arms (src/compile/emit/method-dispatch.js forked);
// what must stay is their order, what a later argument writes over (the receiver's name, the member, an
// earlier argument's name), and the answer of every arm.
import test from 'tst'
import { everyPair, modules, sampled } from './_population.js'

// Each program meets every receiver: `x` is taken out of a list by its place.
const PLAIN = {
  array: '[3, 1, 2]', text: '"abcabcabc"', map: 'new Map([[1, 2], [3, 4]])', set: 'new Set([1, 3])', typed: 'new Float64Array([3, 1, 2])', record: '({ a: 1 })',
  number: '5.25', missing: 'undefined', boolean: 'true', fn: '((z) => z)', date: 'new Date(0)', regex: '/b/g',
}
const OWNERS = {
  'own array': '(() => { const w = [3, 1]; w.METHOD = own; return w })()', 'own record': '({ a: 1, METHOD: own })', 'own fn': '(() => { const w = (z) => z; w.METHOD = own; return w })()',
  dict: '(() => { const w = {}; w["METH" + "OD"] = own; return w })()',
}
// One method of each way a call is lowered: one kind's alone, several kinds', a walk's, a Number's, every object's, none's.
const METHODS = ['push', 'slice', 'includes', 'get', 'set', 'charCodeAt', 'concat', 'some', 'toFixed', 'hasOwnProperty', 'foo']
const ARGS = {
  none: '', one: 'mark("a", 1)', two: 'mark("a", 1), mark("b", 2)', 'a name written after it': 'y, y = mark("b", 7)', 'one that writes the receiver': '(x = mark("a", [9]), 1)',
  'one that stores the member': '(x.METHOD = mark("a", other), 1)', 'a spread': '...mark("s", [1, 2])', 'an empty spread': '...mark("s", [])', 'one and a spread': 'mark("a", 1), ...mark("s", [2])', 'a spread and one': '...mark("s", [1]), mark("b", 2)',
  'a function': '(z) => mark("c", z)', 'a function of statements': '(z) => { const q = mark("c", z); return q }', 'a function and one': '(z) => mark("c", z), mark("a", 1)', 'one that throws': 'mark("a", 1), boom()',
  'the same call': 'x.METHOD(mark("a", 1))', 'a member': 'all[n].a, mark("b", 1)', 'a sum': 'y + 1', 'a text': '"b" + mark("a", "c")', 'a list': '[mark("a", 1), 2]',
}
const STANDS = { 'its value read': (call) => `r = show(${call})`, 'its value dropped': (call) => `r = ""; ${call}` }
const HELD = { 'no value owns such a member': PLAIN, 'some values own such a member': { ...PLAIN, ...OWNERS } }

// A function's text is no source here (README): one that joins a text is left out.
const documented = (method, args) => args.startsWith('a function') && method === 'concat'

const program = (method, args, stands, held) => {
  const fill = (s) => s.replaceAll('METHOD', method).replaceAll('METH" + "OD', `${method.slice(0, 2)}" + "${method.slice(2)}`)
  return `let log = ""
const show = (v) => v === undefined ? "u" : v === null ? "n" : typeof v === "function" ? "fn" : typeof v === "string" ? "'" + v + "'" : Array.isArray(v) ? "[" + v.map(show).join(",") + "]" : v instanceof Map ? "M" + v.size : v instanceof Set ? "S" + v.size : ArrayBuffer.isView(v) ? "T" + v.length : typeof v === "object" ? "o" : String(v)
const mark = (t, v) => { log += t; return v }, boom = () => { throw new Error("boom") }
const own = (p, q) => { log += "!" + show(p) + show(q); return 77 }, other = () => { log += "?"; return 88 }
const make = () => [${Object.values(HELD[held]).map(fill).join(', ')}]
export let f = (n) => { log = ""; const all = make(); let x = all[n], y = 4, r; try { ${STANDS[stands](`x.${method}(${fill(ARGS[args])})`)} } catch (e) { r = "threw" } return r + "|" + log + "|" + show(all[n]) + show(y) }`
}
const GRID = METHODS.flatMap(method => Object.keys(ARGS).filter(args => !documented(method, args)).flatMap(args => Object.keys(STANDS).flatMap(stands => Object.keys(HELD).map(held => ({
  name: `x.${method}(${ARGS[args]}), ${stands}, ${held}`, sides: [method, args, stands, held], src: program(method, args, stands, held) })))))

test(sampled('calls: the parts of a call on a value of no known kind, each once and in their order'), () => {
  modules('calls of an open receiver', everyPair(GRID), { configs: [0, true, 'size'], args: Object.keys({ ...PLAIN, ...OWNERS }).map((_, i) => [i]) })
})
