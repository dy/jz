// JSON.stringify and JSON.parse tests
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { instantiate, aux } from '../interop.js'
import { run, cases, oracle, jz, compile, halfDecimals, expForm, sigDigits, ulpsApart } from './util.js'
import { levels, onKernel, onWasi } from './_matrix.js'

// JSON.stringify

// A typed array's own keys are its indices; a Map, a Set, an ArrayBuffer and a
// DataView have none. Each was null (a Map wrote its entries). A BigInt element
// throws, as a BigInt value does.
test('JSON.stringify writes builtin objects by their own keys', () => {
  const src = (e) => `export const entry = () => { try { return String(${e}) } catch (e) { return e.name } }`
  for (const e of ['JSON.stringify(new Float64Array([1.5, NaN, -Infinity]))', 'JSON.stringify([new Uint8Array([1, 2]), new Int32Array(0)])',
    'JSON.stringify({ t: new Int16Array([-1]), c: new Uint8ClampedArray([300]) }, null, 2)', 'JSON.stringify(new Float32Array([1, 2]).subarray(1))',
    'JSON.stringify([new Map([["a", 1]]), new Set([1]), new ArrayBuffer(2), new DataView(new ArrayBuffer(2))], null, 1)',
    'JSON.stringify(new BigInt64Array(1))', 'JSON.stringify(new BigInt64Array(0))'])
    for (const optimize of levels(0, 2, 3)) is(jz(src(e), { optimize }).exports.entry(), oracle(src(e)).entry(), `${e} O${optimize}`)
})

test('JSON.stringify', () => {
  cases([
    ['number', `() => JSON.stringify(42).length`, 2],
    ['string', `() => JSON.stringify("hi").length`, 4],
    ['array', `() => JSON.stringify([1,2,3]).length`, 7],
    ['NaN → null', `() => JSON.stringify(0/0).length`, 4],
    ['Infinity → null', `() => JSON.stringify(1/0).length`, 4],
    ['nested', `() => JSON.stringify([[1],[2]]).length`, 9],
    ['empty array', `() => JSON.stringify([]).length`, 2],
  ])
})

// JSON.parse

test('JSON.parse', () => {
  cases([
    ['number', `() => JSON.parse("42")`, 42],
    ['runtime number argument parses after ToString coercion', `value => JSON.parse(value)`, 42, 42],
    ['runtime boolean argument parses after ToString coercion', `value => JSON.stringify(JSON.parse(value < 2))`, 'true', 1],
  ])
})

test('JSON.parse: undefined argument throws SyntaxError (ToString → "undefined")', () => {
  // Spec: ToString(undefined) is 'undefined', which is not valid JSON. The
  // literal fold mapped undefined → 'null' via loose ==, silently parsing.
  is(run(`export let f = () => { try { JSON.parse(undefined); return 'no-throw' } catch (e) { return 'threw' } }`).f(), 'threw')
  ok(run(`export let g = () => JSON.parse(null)`).g() === null, 'null still parses (ToString(null) = "null")')
})

test('JSON.parse', () => {
  cases([
    ['negative float', `() => JSON.parse("-3.14")`, -3.14],
    // Must return boolean true, not numeric 1 — matches JS behaviour.
    ['true', `() => JSON.parse("true")`, true],
  ])
})

test('JSON.parse: null', () => {
  ok(run(`export let f = () => JSON.parse("null")`).f() === null)
})

test('JSON.parse', () => {
  cases([
    ['array length', `() => JSON.parse("[1,2,3]").length`, 3],
    ['array element', `() => JSON.parse("[10,20,30]")[1]`, 20],
    ['string length', '() => JSON.parse(\'\"hello\"\').length', 5],
    // Escapes in the non-simple path (>4 byte output) must count toward $len so
    // the alloc fits the decoded body. A raw escape (\") forwards to the same
    // literal byte; the decoded string is "abc\"def" → 8 bytes.
    ['string with escape sequences decodes to correct length', `() => JSON.parse('"abc\\\\"def"').length`, 7],
    // \n and \" mixed; decoded length is 5 ("a\nb\"c" → a, NL, b, ", c).
    ['string with escape sequences decodes to correct length', `() => JSON.parse('"a\\\\nb\\\\"c"').length`, 5],
    // Reproduces the bug surface: object value strings with escapes were
    // silently corrupting the heap because the second-scan decode wrote past
    // the under-sized alloc.
    ['object value with escape', `() => JSON.parse('{"k":"a\\\\"b"}').k.length`, 3],
  ])
})

test('JSON.parse: \\uXXXX escapes preserve UTF-16 code units', () => {
  // ASCII and non-ASCII escapes preserve the decoded string.
  is(run(`export let f = () => JSON.parse('["a\\\\u0041b"]')[0]`).f(), 'aAb')
  is(run(`export let f = () => JSON.parse('["x\\\\u00e9y"]')[0]`).f(), 'xéy')
  // A surrogate pair represents U+1F600.
  is(run(`export let f = () => JSON.parse('["\\\\uD83D\\\\uDE00!"]')[0]`).f(), '😀!')
  // \u escape on an object key.
  is(run(`export let f = () => JSON.parse('{"a\\\\u0041":7}').aA`).f(), 7)
})

test('JSON.parse', () => {
  cases([
    ['nested array', `() => JSON.parse("[[1,2],[3]]")[0][1]`, 2],
    ['roundtrip', `() => JSON.stringify(JSON.parse("[1,2,3]")).length`, 7],
    // JSON.parse objects (HASH type)
    ['object dot access', `() => { let o = JSON.parse('{"x":42}'); return o.x }`, 42],
  ])
})

test('JSON.parse: static object dot access uses fixed-slot OBJECT load', () => {
  // const o = JSON.parse(SRC) folds to a fixed-shape OBJECT (schema-tagged,
  // slot-based). o.x reads `f64.load offset=0` from the object payload — no
  // hash dispatch, no runtime parser.
  const wat = compile(`const SRC = '{"x":42}'; export let f = () => { const o = JSON.parse(SRC); return o.x }`, { wat: true, optimize: { watr: true } })
  ok(!wat.includes('$__jp'))
  ok(!wat.includes('$__hash_get'))
  ok(!wat.includes('$__hash_get_local'))
  ok(!wat.includes('$__dyn_get_any'))
  ok(!wat.includes('$__dyn_get_expr'))
  ok(wat.includes('f64.load'))
})

test('JSON.parse: static parse returns fresh HASH each call', () => {
  is(run(`const SRC = '{"x":42}'; export let f = () => {
    const a = JSON.parse(SRC)
    const b = JSON.parse(SRC)
    a.x = 7
    return b.x
  }`).f(), 42)
})

test('JSON.parse: nested chains stay on OBJECT fast path', () => {
  // o.meta.bias and items[j].id should resolve to fixed-slot f64.load reads —
  // shape propagation lifts intermediate `o.meta` and `items[j]` to known
  // OBJECT schemas so neither hash dispatch nor the dyn dispatcher is pulled in.
  const src = `
    const SRC = '{"items":[{"id":1}],"meta":{"bias":11}}'
    export let f = () => {
      const o = JSON.parse(SRC)
      const items = o.items
      const it = items[0]
      return o.meta.bias + it.id
    }
  `
  const wat = compile(src, { wat: true, optimize: { watr: true } })
  ok(!wat.includes('$__jp'))
  ok(!wat.includes('$__hash_get'))
  ok(!wat.includes('$__hash_get_local'))
  ok(!wat.includes('$__dyn_get_any'))
  ok(!wat.includes('$__dyn_get_expr'))
  ok(wat.includes('f64.load'))
  is(run(src).f(), 12)
})

// Root: module/json.js's `expectText` SWAR key-match codegen packed each ≤4-byte
// text chunk through `Number(BigInt(...))`, routed through the self-compiled
// kernel's own ToNumber(BigInt), which then read a BigInt's bits as a Number.
// No BigInt is made for a chunk of four bytes or fewer (`leNum`, a plain i32
// pack: expectText is ASCII alone, so bit 31 of a 4-byte pack is never set);
// the 8-byte chunk uses one, feeding i64Hex (a hex-string formatter, never
// routed through ToNumber).
test('JSON.parse: stable let source uses shaped runtime parser', () => {
  const src = `
    let SRC = '{"items":[{"id":1,"kind":2,"value":10}],"meta":{"scale":7,"bias":11}}'
    export let f = () => {
      let o = JSON.parse(SRC)
      return o.meta.bias + o.items[0].id
    }
  `
  const wat = compile(src, { wat: true })
  const fMatch = wat.match(/\(func \$f[\s\S]*?^  \)$/m)
  ok(fMatch, 'expected $f function in WAT')
  // The shaped parser yields a known-SCHEMA object, so field reads compile to
  // direct slot loads; the generic runtime parser yields a hash read through
  // __dyn_get. The absence of __dyn_get is what proves the shape fast path fired —
  // and unlike the old `$__jp_shape_` symbol check, it survives the single-use
  // shape parser being inlined into $f (a size-neutral move some optimization
  // passes make, on the kernel leg and otherwise). Decouples the assertion from
  // byte-size heuristics so size optimizations can't silently flip it.
  ok(!/\$__dyn_get/.test(fMatch[0]), 'shaped: fields are slot reads, not __dyn_get')
  is(run(src).f(), 12)
})

test('JSON.parse: runtime-selected literal sources share shaped parser', () => {
  const src = `
    const SOURCES = [
      ' \\t{ "items" : [ { "id" : 1, "kind" : 2, "value" : 10 } ], "meta" : { "scale" : 7, "bias" : 11 } }\\r\\n',
      '{"items":[{"id":4,"kind":1,"value":8}],"meta":{"scale":5,"bias":17}}',
    ]
    export let f = (i) => {
      let o = JSON.parse(SOURCES[i & 1])
      return o.meta.bias + o.items[0].id
    }
  `
  const wat = compile(src, { wat: true })
  const fMatch = wat.match(/\(func \$f[\s\S]*?^  \)$/m)
  ok(fMatch, 'expected $f function in WAT')
  // Shaped → schema'd object → slot-read field access (no __dyn_get); robust to
  // the shared shape parser being inlined. See the stable-let test above.
  ok(!/\$__dyn_get/.test(fMatch[0]), 'shaped: fields are slot reads, not __dyn_get')
  const { f } = run(src)
  for (const i of [0, 0, 1, 0]) is(f(i), i ? 21 : 12, 'shaped parser: whitespace → repeat → compact → whitespace')
})

test('JSON.parse: a shaped parse reads short integers inline and every other number by the full grammar', () => {
  // One shape, number tokens of every form at each position: the shaped
  // parser's own cursor reads a short integer in place and hands any other
  // token, from its start, to the full grammar.
  const sources = ['{"a":1,"b":[2,30,-400]}', '{"a":-0,"b":[1234567890,4.5,0]}',
    '{"a":1e2,"b":[-7,999999999,-123456789]}', '{"a":0.5,"b":[12E-1,10,7]}']
  const src = `const SOURCES = ${JSON.stringify(sources)}
    export let f = (i) => { const o = JSON.parse(SOURCES[i & 3]); return JSON.stringify(o) + (Object.is(o.a, -0) ? '-0' : '') }`
  const { f } = run(src)
  for (const i of [0, 1, 2, 3, 0, 2]) {
    const o = JSON.parse(sources[i])
    is(f(i), JSON.stringify(o) + (Object.is(o.a, -0) ? '-0' : ''), sources[i])
  }
})

test('JSON.parse: packed keys cover UTF-16 chunk widths and repeated calls', () => {
  const keys = ['', 'a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef', 'abcdefg', 'abcdefgh', 'abcdefghi', '\u8000x\uD83D\uDE00']
  const objects = [1, 2].map(scale => Object.fromEntries(keys.map((k, i) => [k, (i + 1) * scale])))
  const src = `const sources = ${JSON.stringify(objects.map(o => JSON.stringify(o)))}
    export function f(i) { const o = JSON.parse(sources[i & 1]); return ${keys.map(k => `o[${JSON.stringify(k)}]`).join('+')} }`
  const { f } = run(src)
  const sum = keys.length * (keys.length + 1) / 2
  for (const i of [0, 0, 1, 0]) is(f(i), sum * (i + 1), `UTF-16 chunks source ${i}`)
})

test('JSON.parse: mixed-order literal sources stay generic', () => {
  const src = `
    const SOURCES = ['{"a":1,"b":2}', '{"b":20,"a":10}']
    export let f = (i) => JSON.parse(SOURCES[i & 1]).a
  `
  const wat = compile(src, { wat: true })
  ok(!wat.includes('$__jp_shape_'))
  is(run(src).f(0), 1)
  is(run(src).f(1), 10)
})

test('JSON.parse', () => {
  cases([
    ['object multiple keys', `() => { let o = JSON.parse('{"a":10,"b":20}'); return o.a + o.b }`, 30],
    ['nested object', `() => { let o = JSON.parse('{"a":{"b":99}}'); return o.a.b }`, 99],
    ['array of objects', `() => { let a = JSON.parse('[{"x":1},{"x":2}]'); return a[0].x + a[1].x }`, 3],
    ['many keys (grow)', `() => {
    let o = JSON.parse('{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6,"g":7,"h":8,"i":9}')
    return o.a + o.i
  }`, 10],
  ])
})

test('JSON.parse: repeated escaped runtime object keys reuse schema entries by decoded text', () => {
  const { f } = run(`export let f = source => {
    let input = JSON.parse(source)
    let first = input.items[0]
    let last = input.items[299]
    return Object.keys(first).length + input.items.length + (last.browser_ip === "1.2.3.299" ? 1000 : 0)
  }`)
  const items = Array.from(
    { length: 300 },
    (_, index) => `{"brow\\u0073er_ip":"1.2.3.${index}","long_key_valu\\u0065":"sample"}`
  ).join(",")

  is(f(`{"items":[${items}]}`), 1302)
})

test('JSON.parse: false fields remain falsy when filtering large parsed arrays', () => {
  const { f } = run(`export let f = source => {
    const input = JSON.parse(source)
    return input.cart.lines.filter(line => line.selected).length
  }`)
  const source = JSON.stringify({
    cart: {
      lines: Array.from({ length: 65 }, (_, index) => ({
        id: index,
        selected: index === 64,
      })),
    },
  })

  is(f(source), 1)
})

test('JSON.parse: missing key returns nullish', () => {
  const v = run(`export let f = () => { let o = JSON.parse('{"x":1}'); return o.z }`).f()
  ok(v === null || v === undefined)
})

test('JSON.parse', () => {
  cases([
    ['string value access', `() => { let o = JSON.parse('{"name":"jz"}'); return o.name.length }`, 2],
    ['write property', `() => { let o = JSON.parse('{"x":1}'); o.x = 99; return o.x }`, 99],
    ['add new property', `() => { let o = JSON.parse('{"x":1}'); o.y = 2; return o.x + o.y }`, 3],
    // HASH bracket-read with non-literal key — local string var, function param,
    // or any expression resolving to a runtime string.
    ['HASH bracket with local string var', `() => {
    let o = JSON.parse('{"a":1,"b":2,"c":3}')
    let k = "b"
    return o[k]
  }`, 2],
  ])
})

test('JSON.parse: HASH bracket with param key', () => {
  const { f } = run(`export let f = (k) => {
    let o = JSON.parse('{"foo":42,"bar":99}')
    return o[k]
  }`)
  is(f('foo'), 42)
  is(f('bar'), 99)
})

test('JSON.parse: HASH bracket misses return undefined', () => {
  const v = run(`export let f = () => {
    let o = JSON.parse('{"a":1}')
    let k = "absent"
    return o[k]
  }`).f()
  ok(v === null || v === undefined)
})

// JSON.stringify: objects

test('JSON.stringify: objects', () => {
  cases([
    ['schema object', `() => {
    let o = { x: 1, y: 2 }
    return JSON.stringify(o)
  }`, '{"x":1,"y":2}'],
    ['nested object', `() => {
    let inner = { a: 10 }
    let outer = { b: inner }
    return JSON.stringify(outer)
  }`, '{"b":{"a":10}}'],
    ['object with string value', `() => {
    let o = { name: "jz" }
    return JSON.stringify(o)
  }`, '{"name":"jz"}'],
    ['object in array', `() => {
    let a = [{ x: 1 }, { x: 2 }]
    return JSON.stringify(a)
  }`, '[{"x":1},{"x":2}]'],
  ])
})

test('JSON.stringify: parsed input does not make grown pushed object array look circular', () => {
  const { f } = run(`export let f = source => {
    const lines = JSON.parse(source)
    const operations = []
    for (let i = 0; i < lines.length; i = i + 1) {
      operations.push({
        merchandiseId: "gid://shopify/ProductVariant/" + i,
        quantity: 1,
      })
    }
    return JSON.stringify({ operations })
  }`)
  const source = JSON.stringify(Array.from({ length: 1000 }, () => ({ selected: true })))
  const result = JSON.parse(f(source))

  is(result.operations.length, 1000)
  is(result.operations[999].quantity, 1)
})

test('JSON.stringify: HASH roundtrip', () => {
  const { f } = run(`export let f = () => {
    let o = JSON.parse('{"a":1,"b":2}')
    return JSON.stringify(o)
  }`)
  const result = f()
  // HASH iteration order may differ from insertion order
  const parsed = JSON.parse(result)
  is(parsed.a, 1)
  is(parsed.b, 2)
})

test('JSON.stringify: objects', () => {
  cases([
    ['empty object', `export let f = () => {
    let o = JSON.parse('{}')
    return JSON.stringify(o)
  }`, '{}'],
    ['assigned object boolean property serializes as boolean', `() => {
    let body = {}
    body.enabled = true
    body.selected = false
    return JSON.stringify(body)
  }`, '{"enabled":true,"selected":false}'],
    ['assigned empty-object properties preserve nested body string', `() => {
    let input = { browser_ip: "1.2.3.4", cart_hash: "abc", extra_data: "x", is_bopis: true, mode: "test" }
    let body = {}
    if (input?.browser_ip) body.browser_ip = input.browser_ip
    if (input?.cart_hash) body.cart_hash = input.cart_hash
    body.extra_data = input.extra_data
    body.is_bopis = input.is_bopis ? true : false
    if (input.mode) body.mode = input.mode
    return JSON.stringify({ request: { body: JSON.stringify(body) } })
  }`, '{"request":{"body":"{\\"browser_ip\\":\\"1.2.3.4\\",\\"cart_hash\\":\\"abc\\",\\"extra_data\\":\\"x\\",\\"is_bopis\\":true,\\"mode\\":\\"test\\"}"}}'],
  ])
})

test('JSON runtime schemas: late closure parse does not overwrite compile-time stringify schemas', () => {
  const { f } = run(`
    let Host = {
      readInput(source) {
        return JSON.parse(source)
      },
      writeOutput(output) {
        return JSON.stringify(output)
      },
    }

    export let f = (source) => {
      Host.readInput(source)
      return Host.writeOutput({
        results: [
          { entry: { code: "alpha" } },
        ],
      })
    }
  `)

  is(
    f('{"source":{"items":[{"first":false,"kind":"sample","owner":"team"}],"meta":{"enabled":true,"count":2}},"options":[{"label":"primary","value":"alpha"}]}'),
    '{"results":[{"entry":{"code":"alpha"}}]}'
  )
})

test('JSON.parse: loose equality coerces numeric strings against numbers', () => {
  const { f } = run(`export let f = () => {
    const data = JSON.parse('{"value":"12.5","empty":null}')
    return [
      12.5 == data.value,
      13 != data.value,
      0 == data.empty,
    ]
  }`)

  const result = f()
  is(result[0], true)
  is(result[1], true)
  is(result[2], false)
})

test('JSON.parse', () => {
  cases([
    // typeof must be 'boolean', not 'number'. Before fix: returned 0.
    ['false is real boolean', `() => JSON.parse("false")`, false],
    ['typeof true is "boolean"', `() => typeof JSON.parse("true")`, 'boolean'],
    ['typeof false is "boolean"', `() => typeof JSON.parse("false")`, 'boolean'],
    // Before fix stringify produced '[null,null]' for boolean atoms it didn't recognise.
    ['[true,false] roundtrip via stringify', `() => JSON.stringify(JSON.parse("[true,false]"))`, '[true,false]'],
    ['boolean in object roundtrips', `() => JSON.stringify(JSON.parse('{"ok":true,"skip":false}'))`, '{"ok":true,"skip":false}'],
    // Boolean atoms are correctly falsy (false) and truthy (true) in conditionals.
    ['boolean value is falsy/truthy', `() => JSON.parse("true") ? 1 : 0`, 1],
    ['boolean value is falsy/truthy', `() => JSON.parse("false") ? 1 : 0`, 0],
  ])
})

test('JSON.stringify', () => {
  cases([
    ['true still serialises as "true"', `() => JSON.stringify(true)`, 'true'],
    ['false still serialises as "false"', `() => JSON.stringify(false)`, 'false'],
  ])
})

// audit-#8 P0-4 (2026-08-03): a BOOL∪NUMBER ambiguous merge (valTypeOf
// collapses to NUMBER) reaching JSON.stringify/JSON.parse's scalar-argument
// ingress raw — same class as the String()/template-literal formatter wave
// (756ae10f), landed here via storedValue at the stringify/space/parse
// argument chokepoints.
test('JSON.stringify: ambiguous BOOL∪NUMBER merge argument boxes correctly', () => {
  is(run(`export let f = (s) => JSON.stringify(s ? 1 : false)`).f(1), '1')
  is(run(`export let f = (s) => JSON.stringify(s ? 1 : false)`).f(0), 'false')
  is(run(`export let f = (s) => JSON.stringify(s ? true : 1)`).f(1), 'true')
  is(run(`export let f = (s) => JSON.stringify(s ? true : 1)`).f(0), '1')
})

test('JSON.stringify: ambiguous BOOL∪NUMBER merge as space argument', () => {
  is(run(`export let f = (s) => JSON.stringify([1,2], null, s ? 2 : true)`).f(1), '[\n  1,\n  2\n]')
  is(run(`export let f = (s) => JSON.stringify([1,2], null, s ? 2 : true)`).f(0), '[1,2]')
})

test('JSON.parse: ambiguous BOOL∪NUMBER merge argument boxes correctly', () => {
  is(run(`export let f = (s) => JSON.parse(s ? true : 1)`).f(1), true)
  is(run(`export let f = (s) => JSON.parse(s ? true : 1)`).f(0), 1)
  is(run(`export let f = (s) => typeof JSON.parse(s ? true : 1)`).f(1), 'boolean')
})

// JSON.parse reviver (2026-07-10): was silently DROPPED — now lowers to an
// inline bottom-up walk (ES InternalizeJSONProperty). One documented edge:
// a reviver returning undefined assigns undefined instead of deleting.
// JSON.stringify with a non-foldable replacer now REJECTS (was silently ignored).
test('json: parse reviver applies bottom-up', () => {
  is(run(`export let f = () => { let o = JSON.parse('{"a":1,"b":2}', (k, v) => typeof v === "number" ? v * 2 : v); return o.a * 10 + o.b }`).f(), 24)
  is(run(`export let f = () => { let a = JSON.parse('[1,2,3]', (k, v) => typeof v === "number" ? v + 1 : v); return a[0] * 100 + a[1] * 10 + a[2] }`).f(), 234)
  is(run(`export let f = () => { let o = JSON.parse('{"x":{"y":5}}', (k, v) => typeof v === "number" ? v * 2 : v); return o.x.y }`).f(), 10)
  is(run(`export let f = () => JSON.parse('7', (k, v) => v + 1)`).f(), 8)
})
test('json: nullish reviver is spec-ignored; runtime replacer rejects', () => {
  is(run(`export let f = () => JSON.parse('{"a":5}', null).a`).f(), 5)
  is(run(`export let f = () => JSON.parse('7', undefined)`).f(), 7)
  let rejected = 0
  try { run(`let o = { a: 1 }; export let f = () => JSON.stringify(o, (k, v) => v).length`) } catch (e) { rejected = /replacer/.test(String(e)) ? 1 : 0 }
  is(rejected, 1)
})

// ECMA-262 25.5.2 step 4: a replacer that is neither a function nor a list is none at all, a constant's text among them; of
// a list its texts and numbers name the keys kept, in its order. A constant's text was read as a list of one, `null` as the
// name of a key, a list's element as the whole of it, and the keys came in the object's order.
test('json: only a list of names is a list of names', () => {
  for (const src of [
    ...["'a'", 'true', '5', '{}', 'null, 1', '[]', "['a', null]", "['b', 'a', 'b']", "['c', 'a']"].map(r => `export const f = () => JSON.stringify({ a: 1, b: 2, c: 3 }, ${r})`),
    "const K = 'a'\nexport const f = () => JSON.stringify({ a: 1, b: 2 }, K)", "export const f = () => JSON.stringify({ a: 1, null: 2 }, ['a', null])", "export const f = () => JSON.stringify({ a: 1, 2: 2, 3: 5 }, [2, 'a'])",
    "export const f = () => JSON.stringify({ a: { b: 1, c: 2 }, b: { a: 3, c: 4 } }, ['b', 'a'], 1)",
  ]) is(run(src).f(), oracle(src).f(), src)
  for (const src of ["const K = ['a', 'b']\nexport const f = (i) => JSON.stringify({ a: 1, b: 2 }, K[i & 1])", "export const f = () => JSON.stringify({ b: 1, 1: 2, 0: 3 }, ['b', '1'])"])
    throws(() => run(src), /replacer/, src)
})

test('JSON.stringify calls a toJSON hook and enumerates nested regex values', () => {
  is(run(`export let f = () => JSON.stringify({ toJSON: () => 42 })`).f(), JSON.stringify({ toJSON: () => 42 }))
  is(run(`const r = /x/; export let f = () => JSON.stringify({ r })`).f(), '{"r":{}}')
  is(run(`export let f = () => JSON.stringify({ r: /x/ })`).f(), '{"r":{}}')
  is(run(`export let f = () => JSON.stringify({ toJSON: 0 })`).f(), '{"toJSON":0}')
})

// JSON.stringify(date) → ISO via toJSON semantics (host-exact): the branded
// date schema lets __json_obj recognize the receiver; invalid date → null.
test('JSON.stringify: Date serializes as ISO string', () => {
  const j = (code) => run(code).f()
  is(j(`export let f = () => JSON.stringify(new Date(86400000))`), '"1970-01-02T00:00:00.000Z"')
  is(j(`export let f = () => JSON.stringify({t: new Date(0), n: 1})`), '{"t":"1970-01-01T00:00:00.000Z","n":1}')
  is(j(`export let f = () => JSON.stringify([new Date(5)])`), '["1970-01-01T00:00:00.005Z"]')
  is(j(`export let f = () => JSON.stringify(new Date(NaN))`), 'null')
})


test('JSON.parse: runtime decimals share Number rounding and reject incomplete tokens', () => {
  const { f, p } = run(`
    export function f(s) { return JSON.stringify(JSON.parse(s)) }
    export function p(s) { return JSON.parse(s) }
  `)
  for (const src of ['0', '-0', '0.10000000000000001', '5e-324', '2.2250738585072014e-308',
    '1.7976931348623157e308', '9007199254740993', '1152921504606847359',
    '1e4294967296', '1e-4294967296', '100000000000000000000e2147483647', '0e9999', '[0.1,5e-324,-0]', 'null', '[]', '{}',
    // short integers (the word path) and the tokens beside them that leave it
    '7', '-7', '999999999', '-123456789', '1000000000', '-2147483649', '4294967296', '12E1', '3e0', '[1,22,-333,0,-0]']) {
    is(f(src), JSON.stringify(JSON.parse(src)), src)
    is(f(src), JSON.stringify(JSON.parse(src)), 'repeat ' + src)
  }
  ok(Object.is(p('-0'), -0), 'negative zero survives parsing')
  for (const src of ['', '-', '01', '1.', '1e', '1e+', '1e-', '1e-+2', '-.1', '[1.]', '00', '-00', '-01', '[012]', '7a', '--7']) {
    throws(() => f(src), 'invalid token ' + src)
    is(f('0'), '0', 'valid parse after ' + src)
  }
})

test('JSON.parse: malformed text throws SyntaxError where Node does', () => {
  // A member without its key's quote or its colon, and an escape JSON does not
  // have, read as a value before.
  const { f } = run(`export function f(s) { try { return JSON.stringify(JSON.parse(s)) } catch (e) { return e instanceof SyntaxError ? 'SyntaxError' : 'other' } }`)
  const node = (s) => { try { return JSON.stringify(JSON.parse(s)) } catch (e) { return e instanceof SyntaxError ? 'SyntaxError' : 'other' } }
  for (const s of ['{"a" 1}', '{"a" "b"}', '{"a"}', '{a:1}', "{'a':1}", '{"a":1,b:2}', '{1:2}', '{"a":1,}', '{,}',
    '"\\x"', '"\\U0041"', '"back\\slash"', '"\\a"', '"\\0"', "\"\\'\"", '{"\\x":1}', '{"a":"\\q"}', '"\\u12"', '"\\',
    // and what stays valid beside them
    '"\\"\\\\\\/\\b\\f\\n\\r\\t\\u0041"', '{"a":1}', '{ "\\u0061" : 1 , "b" :[ ] }'])
    is(f(s), node(s), s)
})

test('JSON.parse: any depth parses, as in Node', () => {
  // An open array or object is a frame on a parse stack that grows with the
  // input: a parser recursing per level overflowed the call stack near 5000.
  const { d } = run(`export function d(s) { try { let o = JSON.parse(s), n = 0; while (typeof o === 'object' && o !== null) { o = Array.isArray(o) ? o[0] : o.a; n++ } return n } catch (e) { return e instanceof SyntaxError ? -2 : -3 } }`)
  for (const n of [1, 300, 20000, 100000]) {
    is(d('['.repeat(n) + '1' + ']'.repeat(n)), n, `${n} arrays`)
    is(d('{"a":'.repeat(n) + '1' + '}'.repeat(n)), n, `${n} objects`)
    is(d('['.repeat(n) + ']'.repeat(n - 1)), -2, `${n} arrays, one unclosed`)
  }
  is(d('[{"a":[{"a":[1]}]}]'), 5, 'arrays and objects in turn')
})

test('JSON.parse: canonical object slots overwrite duplicate keys and order indices', () => {
  const { f, prop, keys } = run(`
    export function f(s) { return JSON.stringify(JSON.parse(s)) }
    export function prop(s) { return JSON.parse(s).a }
    export function keys(s) { return Object.keys(JSON.parse(s)).join('|') }
  `)
  const inputs = ['{}', '{"a":1,"a":2}', '{"a":1,"b":3,"a":2}',
    '{"a":1,"\\u0061":2}', '{"longword":1,"longword":2}',
    '{"2":2,"1":1}', '{"z":0,"4294967294":3,"2147483648":2,"0":4,"02":5,"4294967295":1}',
    '{"-0":1,"00":2,"1":3,"":4,"__proto__":5}',
    '{"a":{"x":1,"x":2},"b":[{"3":3,"0":0}]}',
    '{"9":9,"8":8,"7":7,"6":6,"5":5,"4":4,"3":3,"2":2,"1":1,"0":0,"9":99}']
  for (const src of inputs.concat(inputs)) {
    is(f(src), JSON.stringify(JSON.parse(src)), src)
    is(keys(src), Object.keys(JSON.parse(src)).join('|'), 'keys ' + src)
  }
  is(prop('{"a":1,"a":2}'), 2, 'property read uses overwritten slot')
  // Let-bound inputs use the shaped parser; a noncanonical shape falls back.
  cases(inputs.map(src => ['shaped ' + src,
    `() => { let s = ${JSON.stringify(src)}; return JSON.stringify(JSON.parse(s)) }`,
    JSON.stringify(JSON.parse(src))]))
})


test('JSON.parse: schema cache reuses decoded keys and rejects hash collisions', () => {
  const j = instantiate(compile(`
    export function object(s) { return JSON.parse(s) }
    export function text(s) { return JSON.stringify(JSON.parse(s)) }
  `))
  const schema = s => aux(j.instance.exports.object(j.memory.String(s)))
  const a = '{"longname":1,"2":2,"1":1}'
  const id = schema(a)
  for (const src of [a, '{"1":1,"2":2,"longname":2}',
    '{"1":1,"2":2,"longname":2,"longname":3}', '{"1":1,"2":2,"long\\u006eame":4}']) {
    is(schema(src), id, 'reuse ' + src)
    is(j.exports.text(src), JSON.stringify(JSON.parse(src)), src)
  }
  // Both keys hash to 1297082294.
  const x = '{"property_5e5gf5":1}', y = '{"property_-y7i35a":2}'
  const xid = schema(x), yid = schema(y)
  ok(xid !== yid, 'colliding strings have distinct schemas')
  is(schema(x), xid, 'first collision entry remains reusable')
  is(schema(y), yid, 'second collision entry remains reusable')
  is(j.exports.text(x), x, 'first collision retains its key')
  is(j.exports.text(y), y, 'second collision retains its key')
  for (let i = 0; i < 100; i++) is(schema(a), id, 'repeated parses do not allocate schema IDs')
})


test('JSON.parse: growing schema tables preserve earlier objects and stop before ID overflow', () => {
  const j = instantiate(compile(`
    let saved
    export function parse(s) {
      const o = JSON.parse(s)
      if (saved === undefined) saved = o
      return JSON.stringify(o)
    }
    export function first() { return JSON.stringify(saved) }
    export function user(n) { throw n }
  `))
  const { parse, first } = j.exports
  let last, stopped = false
  // Exceed the initial 256-slot reserve and finally the 15-bit schema ID.
  for (let i = 0; i <= 32768; i++) {
    const src = '{"field' + i + '":' + i + '}'
    try { last = parse(src) }
    catch (e) {
      ok(i > 32000, 'capacity grows before the representation limit')
      ok(/schema limit/.test(e.message), 'representation exhaustion is a clear error')
      stopped = true
      break
    }
    if (i === 255 || i === 256 || i === 1777 || i === 5000 || i === 32700) {
      is(last, src, 'new object at ' + i)
      is(first(), '{"field0":0}', 'retained object at ' + i)
    }
  }
  ok(stopped, 'schema IDs never wrap into another object shape')
  is(first(), '{"field0":0}', 'retained object survives the capacity error')
  is(parse(last), last, 'cached schema remains usable after the capacity error')
  j.instance.exports.__jz_clear()
  is(parse('{"fresh":1}'), '{"fresh":1}', 'clear resets the table, capacity and schema IDs')
  is(first(), '{"fresh":1}', 'clear resets retained module state')
  for (let i = 0; i < 2000; i++) parse('{"other' + i + '":0}')
  is(first(), '{"fresh":1}', 'table grows safely again after clear')
  let thrown
  try { j.exports.user(214) } catch (e) { thrown = e }
  is(thrown, 214, 'runtime errors do not reserve user-thrown numbers')
})


test('JSON.parse: a layout registered past the reserve reads no row of the key index or the views', () => {
  // The key index (a layout of 8 or more keys) and the views (an error object's
  // accessors, a getter's) are tables with a row per compile-time layout: a parsed
  // layout's id past the 256-slot reserve indexed them past their end (1.0.0, 1.0.1).
  const views = instantiate(compile(`export let f = (t) => { try { return JSON.stringify(JSON.parse(t)) } catch (e) { return 'ERR' } }`))
  ok(views.instance.exports.__jz_view_data, 'the views are linked, else this pins nothing')
  const index = instantiate(compile(`const big = { a1: 1, a2: 2, a3: 3, a4: 4, a5: 5, a6: 6, a7: 7, a8: 8, a9: 9 }
    export let g = (t, k) => JSON.parse(t)[k] + big[k.length > 9 ? 'a1' : 'a2']`))
  const read = instantiate(compile(`const g = { n: 1, get two() { return this.n * 2 } }
    export let h = (t, k) => { const o = JSON.parse(t); return o[k] + Object.values(o)[0] + Object.entries(o).length + (k === 'q' ? g[k] : 0) }`))
  let wrong = 0
  for (let i = 0; i < 400; i++) {
    const t = '[{"a' + i + '":1},{"c":3}]'
    if (views.exports.f(t) !== t) wrong++
    if (index.exports.g('{"k' + i + '":' + i + ',"z":1}', 'k' + i) !== i + 2) wrong++
    if (read.exports.h('{"k' + i + '":' + i + ',"z":1}', 'k' + i) !== 2 * i + 2) wrong++
  }
  is(wrong, 0, 'every layout past the reserve reads as itself')
})

test('JSON.parse: an object of a text the run alone knows reaches the host as Node makes it', () => {
  // Its layout is registered as the text is read, so it is in no table the host has: the object came out as the
  // BigInt its box reads as. And its id was the first past the program's own layouts, which the runtime's errors
  // took theirs from too: beside a Map, whose constructor throws a TypeError, it came out as one.
  const rows = [
    ['s => JSON.parse(s)', ['{"a":1}', '{}', '[{"a":1,"a long name":"x"},{"a":2,"a long name":null},{"q":{"r":[{"t":1}]}}]', '{"2":1,"1":2,"b":3,"a":4,"b":5}', '{"\u043a":1,"\\u0061\\n":2,"":3}', '{"message":"m","name":"n"}']],
    ['s => JSON.parse(s, (k, v) => k === "a" ? v + 1 : v)', ['{"a":1,"b":{"a":2}}']],
    ['s => { const o = JSON.parse(s); o.added = 5; return [o, { a: 1, b: 2 }] }', ['{"a":1}', '{"b":1,"a":2}']],
    ['s => new Map([[1, JSON.parse(s)]])', ['{"x":1,"y":2}', '{"message":"m","name":"n"}']],
    ['s => { try { return [JSON.parse(s)] } catch (e) { return [e.name, JSON.parse("[" + s.slice(1) + "]")] } }', ['{"a":1}', '!{"b":1}']],
    ['s => structuredClone(JSON.parse(s))', ['{"x":1,"y":[{"z":1}]}']],
  ]
  for (const optimize of levels(0, 2, 'size', 'speed')) for (const [fn, texts] of rows) {
    const src = `export let f = ${fn}`, got = jz(src, { optimize }).exports.f, want = oracle(src).f
    for (const text of [...texts, ...texts]) {
      const a = got(text), b = want(text)
      is(a, b, `${fn} of ${text} at ${optimize}`)
      if (b.constructor === Object) is(Object.keys(a).join(), Object.keys(b).join(), `${fn} of ${text} at ${optimize}: the names in order`)
    }
  }
  // (an id is another text's after a reset: the names are asked anew; and the reserve of ids grown past)
  const j = instantiate(compile('export let f = (s) => JSON.parse(s)'))
  is(j.exports.f('{"first":1}'), { first: 1 })
  j.instance.exports.__jz_clear()
  is(j.exports.f('{"second":2}'), { second: 2 }, 'after a reset')
  for (let i = 0; i < 400; i++) is(j.exports.f(`{"k${i}":${i}}`), { ['k' + i]: i })
  if (onWasi() || onKernel()) return
  // (a field the host reads off an instance it holds, and two modules on one memory, each with the names of its own)
  const c = jz('export class Doc { constructor(s) { this.d = JSON.parse(s) } }')
  is(new c.exports.Doc('{"first":1}').d, { first: 1 })
  c.memory.reset()
  is(new c.exports.Doc('{"second":2}').d, { second: 2 }, 'a field, after a reset')
  const src = 'export let f = (s) => JSON.parse(s)', one = jz(src), two = jz(src, { memory: one.memory })
  is([one.exports.f('{"a":1}'), two.exports.f('{"b":1}'), one.exports.f('{"c":1}'), two.exports.f('{"d":1}')], [{ a: 1 }, { b: 1 }, { c: 1 }, { d: 1 }])
})

test('JSON.parse: objects of a repeated layout make no key strings', () => {
  // The keys are read as spans of the text and checked against the layout the
  // last such sequence built: a non-ASCII key (a heap string where one is made)
  // costs what a packed ASCII one does.
  const j = instantiate(compile(`let kept
    export let keep = (t) => { kept = JSON.parse(t); return kept.length }`))
  const heap = () => j.instance.exports.__jz_heap.value >>> 0
  const doc = (keys, n) => '[' + Array.from({ length: n }, (_, i) => '{' + keys.map((k, x) => JSON.stringify(k) + ':' + (i + x)).join(',') + '}').join(',') + ']'
  const growth = (keys) => { is(j.exports.keep(doc(keys, 1)), 1); const at = heap(); is(j.exports.keep(doc(keys, 1000)), 1000); return heap() - at }
  const packed = growth(['a', 'b', 'c']), heapKeys = growth(['\u00e9', '\u00fc', '\u00f6'])
  ok(heapKeys - packed < 1000, `${(heapKeys - packed) / 1000} bytes of keys per object`)
})

test('JSON.stringify: a number writes its digits into the buffer', () => {
  // A fraction's shortest digits go where the output is, as an integer's do: no
  // string per number. Equal lengths: 9 characters each.
  const j = instantiate(compile(`let out = ''
    export let keep = (a) => { out = JSON.stringify(a); return out.length }`))
  const heap = () => j.instance.exports.__jz_heap.value >>> 0
  const growth = (a) => { j.exports.keep(a.slice(0, 1)); const at = heap(); is(j.exports.keep(a), JSON.stringify(a).length); return heap() - at }
  const fractions = Float64Array.from({ length: 1000 }, (_, i) => (12345671 + 10 * i) / 1e6)
  const integers = Float64Array.from({ length: 1000 }, (_, i) => 123456781 + 10 * i)
  const extra = growth(fractions) - growth(integers)
  ok(extra < 8000, `${extra / 1000} bytes per fraction beyond an integer's`)
})

test('JSON.parse: a property read caches a parsed layout, and a reset empties the cache', () => {
  // A read site keeps the slot it last resolved for a layout, a parsed one too;
  // \`__jz_clear\` reissues parsed layouts' ids, so it empties every site's cache.
  const j = instantiate(compile(`const lit = { a: 0, b: 0 }
    export let f = (t) => { const o = JSON.parse(t); return o.b + lit.b }`))
  is([j.exports.f('{"a":1,"b":2}'), j.exports.f('{"a":1,"b":2}')], [2, 2], 'the cached slot reads again')
  j.instance.exports.__jz_clear()
  is([j.exports.f('{"b":5,"a":6}'), j.exports.f('{"b":5,"a":6}')], [5, 5], 'a reissued id reads its own slot')
})

test('JSON at the size tier: the writer, the parser and Number::toString keep their general paths', () => {
  // A heap string's four-unit copy and a fraction's exact short decimal are the
  // speed tier's: the size tier links neither, and answers the same.
  const src = `export let f = (t) => JSON.stringify(JSON.parse(t)) + String(1.5)`
  const speed = compile(src, { wat: true, optimize: 'speed' }), size = compile(src, { wat: true, optimize: 'size' })
  for (const [what, re] of [['the four-unit copy', /0x005C005C005C005C/i], ['the short decimal', /8\.881784197001252e-16/]]) {
    ok(re.test(speed), `${what} at the speed tier`)
    ok(!re.test(size), `no ${what} at the size tier`)
  }
  const t = '{"a":"q\\"r","b":[1.25,0.1,{"c":-3.5e-7}]}'
  is(instantiate(compile(src, { optimize: 'size' })).exports.f(t), t + '1.5')
})

test('JSON.parse: schema cache is empty after arena reuse', () => {
  const shapes = Array.from({ length: 30 }, (_, i) => `{k${i}:42,level:${i + 100}}`).join(',')
  const source = `const shapes = [${shapes}]
    export function read(s, n) {
      const o = n < 0 ? JSON.parse(s) : shapes[n % 30]
      return [o.level, Object.keys(o).join(','), JSON.stringify(o)]
    }
    export function parse(s) { return JSON.stringify(JSON.parse(s)) }`
  for (const optimize of levels(0, 1, 2, 'speed', 'size')) {
    const j = instantiate(compile(source, { optimize }))
    const clear = j.instance.exports.__jz_clear
    clear() // zero work before the first parse
    for (const n of [-1, -1, 0, -1, 1, -1]) {
      const expected = n < 0 ? { level: 1 } : { ['k' + n]: 42, level: n + 100 }
      is(j.exports.read('{"level":1}', n), [expected.level, Object.keys(expected).join(','), JSON.stringify(expected)])
      clear()
    }
    for (const s of ['{}', '{}', '{"other":2}', '{"level":1}', '[]', 'null', '[', '{"level":1}']) {
      if (s === '[') throws(() => j.exports.parse(s), SyntaxError)
      else is(j.exports.parse(s), JSON.stringify(JSON.parse(s)))
      clear()
    }
  }
})

test('JSON whitespace: every UTF-16 unit, EOF and repeated error recovery', () => {
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const { valid } = run('export function valid(s) { try { JSON.parse(s); return 1 } catch(e) { return 0 } }', { optimize })
    const failures = []
    let checked = 0
    for (let c = 0; c < 65536 && failures.length < 8; c++) {
      const unit = String.fromCharCode(c)
      for (const source of ['0' + unit, '[ \t' + unit + '0]']) {
        let expected = 1
        try { JSON.parse(source) } catch { expected = 0 }
        const actual = valid(source)
        if (actual !== expected) failures.push({ unit: c, source, expected, actual })
        checked++
      }
    }
    is(failures, [], 'trailing scans and active whitespace runs reject all non-JSON whitespace, including bit-shift aliases')
    is(checked, 131072, 'every code unit checked in both positions')
    for (const source of ['', ' ', '\t\n\r ', '0', '0', '[]', '{}', 'null', '{"x":\t0}', '[ 0 ,\n1 ]']) {
      let expected = 1
      try { JSON.parse(source) } catch { expected = 0 }
      is(valid(source), expected, JSON.stringify(source))
    }
  }
})

// The writer stores a unit that needs no escape in place and an integer's
// digits straight into the buffer: differential against V8's JSON.stringify
// (ECMA-262 §25.5.2.3 SerializeJSONProperty, QuoteJSONString) over integers
// at the 2^53 edge, fractions, non-finite numbers, escapes, lone and paired
// surrogates, short and heap strings, and canonical index keys (their order,
// §10.1.11.1 OrdinaryOwnPropertyKeys).
test('JSON.stringify: numbers, strings and index keys agree with V8', () => {
  const { s, g, t, order } = jz(`export let s = (x) => JSON.stringify([x, { k: x, 'q"\\\\': [x, -x] }])
    export let g = (x) => JSON.stringify({ a: [x, 'x'], b: { c: x } }, null, 2)
    export let t = (a, b) => JSON.stringify({ [a]: b, z: [b + a, a] })
    export let order = (a, b, c) => { let o = {}; o[a] = 1; o[b] = 2; o[c] = 3; o.z = 4; return Object.keys(o).join() + JSON.stringify(o) }`).exports
  const nums = [0, -0, 1, -1, 7, 10, 99, 100, 12345, -98765, 2 ** 31, 2 ** 32 + 1, 2 ** 53 - 1, -(2 ** 53 - 1), 2 ** 53, 2 ** 60, 1e21, 0.5, -0.25, 31.5, 1e-7, 1 / 3, NaN, Infinity, -Infinity, 999999999999999, 1e15]
  for (const x of nums) {
    is(s(x), JSON.stringify([x, { k: x, 'q"\\': [x, -x] }]), `number ${x}`)
    is(g(x), JSON.stringify({ a: [x, 'x'], b: { c: x } }, null, 2), `indented ${x}`)
  }
  const strs = ['', 'a', 'abc"d', 'back\\slash', 'nl\nx', 'tab\t', '\u0001\u001f', 'é', '中文字', '😀', '\ud800', 'x\udc00y', 'long string with no escapes at all, just text', '  ', '123456', '1234567']
  for (const a of strs) for (const b of [...strs, 5, -3.5]) is(t(a, b), JSON.stringify({ [a]: b, z: [b + a, a] }), `string ${JSON.stringify(a)} ${JSON.stringify(b)}`)
  const keys = ['0', '1', '01', '10', '4294967294', '4294967295', '9999999999', '1.5', '-1', 'a', ' 1', '00', '12345678901']
  for (const a of keys) for (const b of keys) {
    const o = {}; o[a] = 1; o[b] = 2; o['1234567'] = 3; o.z = 4
    is(order(a, b, '1234567'), Object.keys(o).join() + JSON.stringify(o), `keys ${a} ${b}`)
  }
})

// A JSON number is the Number its text reads as (ECMA-262 25.5.1 JSON.parse: the text is
// parsed as a JavaScript literal; 7.1.4.1 RoundMVResult): the nearest double to a number of 19
// significant digits or fewer, and within one ulp of it past them (test/number.js has the
// reason). __jp_num_full shares the decimal kernel with Number.
test('JSON.parse: the nearest double to a number of 19 digits, within one ulp past them', () => {
  const src = `export let jp = (s) => JSON.parse(s)
    export let jpa = (s) => JSON.parse('[' + s + ',' + s + ']')[1]`
  const host = oracle(src), strs = ['9007199254740995.0', '6.5538342648508815e+15', '4503599627370497.5', '18446744073709557759']
  for (const h of halfDecimals()) {
    const int = !h.includes('.')
    strs.push(h, '-' + h, expForm(h), (int ? h + '.' : h) + '0'.repeat(30) + '1')
    if (int) strs.push(h + '.0')
  }
  for (const optimize of levels(0, 2, 'size')) {
    const mod = jz(src, { optimize }).exports
    let off = 0, first = ''
    for (const s of strs) for (const k of ['jp', 'jpa']) {
      const want = host[k](s), got = mod[k](s)
      if (!(sigDigits(s) <= 19 ? Object.is(got, want) : ulpsApart(got, want) <= 1) && !off++)
        first = `${k}(${s.length > 48 ? s.slice(0, 32) + '…(' + s.length + ')' : s}): ${got}, Node ${want}`
    }
    is(off, 0, `${strs.length * 2} numbers beside the halves O${optimize}${first && ': ' + first}`)
  }
})
