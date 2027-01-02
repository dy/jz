// A method called on a value of no known kind: its parts are evaluated once each and in the order of
// ECMA-262 13.3.6.1 (the receiver, what it holds under the name, the arguments), whatever the receiver
// turns out to be: a builtin's, one that owns a member of the builtin's name, one that has no such method.
//
// The arms of such a call each wrote its arguments out again: nine copies of one expression, eighty-one of
// a call nested in it. They are held once ahead of the arms (src/compile/emit/method-dispatch.js forked);
// what must stay is their order, what a later argument writes over (the receiver's name, the member, an
// earlier argument's name), and the answer of every arm.
//
// And a builtin's method, a static function of one and a compound store, where the kind is known: each part
// through a call that marks it, `mark(0, o).slice(mark(1, 1), mark(2, 3))`. `Date`'s setters wrote their
// receiver out at every use of it (#126, kirangitlabs), `setTime` asked its argument first, and
// `new Float64Array(2).byteOffset` of no name was a 0 with nothing made.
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

// A kind: what it is made of, and what is asked of it. `@1`, `@2`, … mark an argument; the receiver is mark 0.
const all = (names, call) => names.split(' ').map(call)
const KINDS = {
  date: ['new Date(Date.UTC(2020, 0, 15, 10, 20, 30, 400))', [
    ...all('Date Month FullYear Hours Minutes Seconds Milliseconds Day', (x) => `.getUTC${x}()`), ...all('Date Month FullYear Hours Minutes Seconds Milliseconds', (x) => `.setUTC${x}(@5)`),
    '.setUTCMonth(@5, @3)', '.setUTCFullYear(@2024, @1)', '.setUTCFullYear(@2024, @1, @2)', '.setUTCHours(@1, @2)', '.setUTCHours(@1, @2, @3)', '.setUTCHours(@1, @2, @3, @4)', '.setUTCMinutes(@1, @2)',
    '.setUTCMinutes(@1, @2, @3)', '.setUTCSeconds(@1, @2)', '.setTime(@5)', '.getTime()', '.valueOf()', '.toISOString()', '.toJSON()']],
  text: ['"hello world abc"', [
    ...all('charAt charCodeAt codePointAt at slice substring padStart padEnd repeat', (x) => `.${x}(@4)`), ...all('slice substring substr', (x) => `.${x}(@1, @4)`), ...all('indexOf lastIndexOf includes startsWith endsWith', (x) => `.${x}(@"o", @5)`),
    ...all('indexOf lastIndexOf includes startsWith endsWith localeCompare split concat search', (x) => `.${x}(@"o")`), ...all('toUpperCase toLowerCase trim trimStart trimEnd toString valueOf normalize', (x) => `.${x}()`),
    '.padStart(@20, @"-")', '.padEnd(@20, @"-")', '.split(@" ", @1)', '.concat(@"a", @"b", @3)', '.replace(@"o", @"0")', '.replaceAll(@"o", @"0")', '.replace(/o/g, @"0")', '.match(/o/g)', '.length', '[@2]']],
  array: ['[5, 3, 8, 1, 9]', [
    ...all('at push unshift slice splice concat indexOf lastIndexOf includes fill', (x) => `.${x}(@1)`), ...all('push unshift slice splice concat indexOf lastIndexOf includes fill copyWithin toSpliced with', (x) => `.${x}(@1, @3)`),
    ...all('pop shift reverse sort join flat toSorted toReversed toString', (x) => `.${x}()`), ...all('map filter forEach find findIndex findLast findLastIndex some every flatMap', (x) => `.${x}((x) => x > 3)`), ...all('sort toSorted reduce reduceRight', (x) => `.${x}((a, b) => a - b)`),
    '.reduce((a, b) => a + b, @1)', '.reduceRight((a, b) => a - b, @1)', '.fill(@0, @1, @3)', '.copyWithin(@0, @2, @4)', '.splice(@1, @1, @7, @8)', '.toSpliced(@1, @1, @4, @5)', '.join(@"-")', '.length', '[@2]', '[@2] = @7', '[@2] += @7', '[@2]++']],
  texts: ['["b", "a", "c"]', ['.join(@"-")', '.indexOf(@"c")', '.includes(@"c")', '.sort()', '.map((x) => x + x)', '.at(@1)', '.slice(@1)', '.concat(@["d"])', '.fill(@"z")', '.pop()', '.shift()', '.push(@"q")', '.with(@1, @"w")', '[@1] += @"s"']],
  typed: ['new Float64Array([5, 3, 8, 1, 9])', [
    ...all('at slice subarray fill indexOf lastIndexOf includes', (x) => `.${x}(@1)`), ...all('slice subarray fill indexOf copyWithin with', (x) => `.${x}(@1, @3)`), ...all('reverse sort join toSorted toReversed', (x) => `.${x}()`),
    ...all('map filter forEach find findIndex findLast findLastIndex some every', (x) => `.${x}((x) => x > 3)`), '.sort((a, b) => b - a)', '.reduce((a, b) => a + b, @1)', '.fill(@0, @1, @3)', '.set(@[1, 2], @1)', '.set(@[1, 2])', '.join(@"-")',
    ...all('length byteLength byteOffset BYTES_PER_ELEMENT', (x) => `.${x}`), '.buffer.byteLength', '[@2]', '[@2] = @7', '[@2] += @7', '[@2]++']],
  view: ['new DataView(new ArrayBuffer(32))', [...all('Int8 Uint8 Int16 Uint16 Int32 Uint32 Float32 Float64', (t) => `.set${t}(@1, @5)`), ...all('Int8 Uint8 Int16 Uint16 Int32 Uint32 Float32 Float64', (t) => `.get${t}(@1)`),
    '.setInt16(@1, @5, @true)', '.getFloat64(@1, @true)', '.byteLength', '.byteOffset']],
  buffer: ['new ArrayBuffer(16)', ['.slice(@1, @3).byteLength', '.slice(@1).byteLength', '.byteLength']],
  map: ['new Map([["a", 1], ["b", 2]])', ['.get(@"a")', '.set(@"c", @3).size', '.has(@"a")', '.delete(@"a")', '.clear()', '.size', '.forEach((v) => v)']],
  set: ['new Set([1, 2, 3])', ['.has(@2)', '.add(@4).size', '.delete(@2)', '.clear()', '.size', '.forEach((v) => v)']],
  number: ['(255.5)', ['.toString()', '.toString(@16)', '.toFixed(@2)', '.toPrecision(@3)', '.toExponential(@2)', '.valueOf()']],
  pattern: ['/o(.)/g', ['.test(@"foob")', '.exec(@"foob")[1]', '.source', '.flags', '.global', '.lastIndex']],
  record: ['({ a: 1, b: "x" })', ['.hasOwnProperty(@"a")', '.a', '[@"b"]', '.a++', '.a += @2', '.b = @4', '.a ??= @3', '.a &&= @3', '.a ||= @3', '[@"a"]++', '[@"a"] += @2']],
  // (no receiver: the name of what holds the function)
  'a static function': ['', [
    ...all('abs sign round trunc floor ceil sqrt log2', (x) => `Math.${x}(@4)`), ...all('max min pow imul', (x) => `Math.${x}(@3, @4)`), 'Math.atan2(@0, @4)', 'Math.hypot(@3, @4)', 'Math.max(@1, @2, @3)', 'Number.isInteger(@5)', 'Number.parseInt(@"12", @10)', 'parseFloat(@"1.5")', 'String(@5)', 'Number(@"5")',
    'Object.keys(@({ a: 1 }))', 'Object.assign(@({ a: 1 }), @({ b: 2 }), @({ a: 3 }))', 'Object.is(@1, @1)', 'Object.hasOwn(@({ a: 1 }), @"a")', 'Object.fromEntries(@[["a", 1]])', 'Array.of(@1, @2, @3)', 'Array.from(@[1, 2], (x) => x + 1)', 'Array.isArray(@[1])',
    'String.fromCharCode(@65, @66)', 'JSON.stringify(@[1, 2], null, @2)', 'JSON.parse(@"[1,2]")', 'Date.UTC(@2020, @1, @2, @3)', 'new Date(Date.UTC(@2020, @1)).getTime()', 'new Array(@3).length', 'new Array(@1, @2, @3)', 'new Float64Array(@4).length']],
}
const marked = (call) => { let n = 0; return call.replace(/@(\(\{.*?\}\)|\[\[.*?\]\]|\[.*?\]|"[^"]*"|\w+)/g, (_, v) => `mark(${++n}, ${v})`) }
const kindProgram = ([kind, [made, calls]]) => ({ name: kind, calls: calls.length, src: `let log = ""
const mark = (i, v) => { log += i; return v }
const show = (v) => v === undefined ? "u" : v === null ? "n" : typeof v === "string" ? "'" + v + "'" : typeof v === "number" || typeof v === "boolean" ? String(v) : "o"
${calls.map((call, i) => made ? `const c${i} = () => { let o = ${made}; return show(mark(0, o)${marked(call)}) }` : `const c${i} = () => show(${marked(call)})`).join('\n')}
export let f = (n) => { log = ""; const r = [${calls.map((_, i) => `c${i}`).join(', ')}][n](); return log + "|" + r }` })

test(sampled('calls: a builtin\'s receiver and arguments, each once and in their order'), () => {
  for (const k of Object.entries(KINDS).map(kindProgram)) modules(`calls of a builtin: ${k.name}`, [k], { configs: [0, true, 'size'], args: Array.from({ length: k.calls }, (_, i) => [i]) })
})
