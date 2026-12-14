// A population of object literals with a getter and a setter, reached through a receiver the
// program does not name the shape of (an element of an array of two shapes, one of two a call
// picks, a parameter, a field of such an element, an element under a key of two kinds, and the
// literal itself) and used each way a property is used: read by name, by a computed key, by a
// pattern, optionally, through a call; stored, updated, stored under a computed key; enumerated
// by Object.keys, values, entries and assign, by JSON.stringify, a for-in, `in`; copied by a
// spread and by an object rest. The getter stores a string into a module binding that held a
// Number and the setter an array into another: each module runs the use, then tells what the
// two bindings hold (`k + 1`, typeof, Array.isArray), against Node. A getter runs for a [[Get]]
// of its name wherever the read is written and a setter for a [[Set]] (ECMA-262 10.1.8.1
// OrdinaryGetWithOwnDescriptor step 7, 10.1.9.2 OrdinarySetWithOwnDescriptor step 7),
// enumeration and a copy reading each key in turn (7.3.23 EnumerableOwnProperties, 25.5.2.5
// SerializeJSONObject, 7.3.26 CopyDataProperties).
//
// A compiler that does not see the accessor run where no call names it holds the bindings for
// what they were declared with: `k + 1` added as Numbers over a string's bits, a `keep.v` read
// of a binding taken for never set. On the tree before the fixes this population came with
// (main 28e8b5a84), 192 of its 1,344 answers differed. The six copies of a value of several
// shapes (a spread and a rest of the picked, the parameter and the keyed receiver) came with a
// later one: at main 15ab04a8a 39 of their 42 runs differed, the copy a dictionary where the
// reads took it for the source's layout.
import test from 'tst'
import { levels } from './_matrix.js'
import { modules, sampled } from './_population.js'

const LEVELS = levels(0, 1, 2, true, 3, 'size', 'speed')

const LIT = '{ get x() { k = "ab"; return 1 }, set x(v) { w = [v] } }'
const RECV = {
  element: [`const a = [${LIT}, { x: 2 }]`, 'a[st.i]'],
  picked: [`const o1 = ${LIT}, o2 = { x: 2 }\nconst pick = () => st.i ? o2 : o1`, 'pick()'],
  literal: [`const o1 = ${LIT}`, 'o1'],
  parameter: [`const o1 = ${LIT}, o2 = { x: 2 }\nconst via = (o) => o`, 'via(st.i ? o2 : o1)'],
  field: [`const box = { o: ${LIT} }, box2 = { o: { x: 2 } }\nconst boxes = [box, box2]`, 'boxes[st.i].o'],
  keyed: [`const a = [${LIT}, { x: 2 }]\nconst idx = [0, 'length']`, 'a[idx[st.i]]'],
}
const USES = {
  read: R => `${R}.x`, computed: R => `${R}[st.k]`, pattern: R => `(() => { const { x } = ${R}; return x })()`, optional: R => `${R}?.x`,
  argument: R => `(() => { const f = (o) => o.x; return f(${R}) })()`, has: R => `('x' in ${R})`,
  store: R => `(() => { ${R}.x = 5; return 1 })()`, update: R => `(() => { ${R}.x += 1; return 1 })()`, computedStore: R => `(() => { ${R}[st.k] = 5; return 1 })()`,
  keys: R => `Object.keys(${R}).length`, values: R => `Object.values(${R}).length`, entries: R => `Object.entries(${R}).length`, assign: R => `Object.assign({}, ${R}).x`,
  json: R => `JSON.stringify(${R})`, forIn: R => `(() => { const o = ${R}; let s = 0; for (const key in o) s += o[key]; return s })()`,
  spread: R => `({ ...${R} }).x`, rest: R => `(() => { const { ...r } = ${R}; return r.x })()`,
}
const all = []
for (const [recv, [decl, R]] of Object.entries(RECV)) for (const [use, form] of Object.entries(USES)) {
  all.push({ name: `${use} through ${recv}`, src: `let k = 0, w = 0
const st = { i: 0, k: 'x' }
${decl}
export const run = () => ${form(R)}
export const seen = () => String(k + 1) + typeof k + (Array.isArray(w) ? 'arr' + w[0] : String(w + 1))` })
}

test(sampled(`accessor reach population: ${all.length} modules of a literal's accessors through each receiver and use, against Node`), () => modules('accessor reach', all, { configs: LEVELS }))
