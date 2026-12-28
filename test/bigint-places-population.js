// Where a BigInt stands and what is done with it, over grids whose sides meet in pairs: a slot of the layouts a receiver
// may be, an element that may be missing, and a callback's parameters, locals and answer. test/bigint-places.js holds the
// rules one by one; here they meet. A place holds a BigInt's 64 bits where it can hold nothing else, and a box otherwise
// (src/ir/bigint.js): a reader and a writer that disagree give `typeof v` "number", or digits of a box's address.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const show = 'const show = (v) => typeof v + String(v) + ";"'
const configs = [0, 2, 'size', 'speed']
const cross = (...sides) => sides.reduce((rows, side) => rows.flatMap(row => Object.keys(side).map(k => [...row, k])), [[]])

test(sampled('bigint places: a slot of the layouts a receiver may be'), () => {
  const first = { 'a literal': '{ k: "a", x: 5n }', 'past 2^53': '{ k: "a", x: -9007199254740993n }', 'made at run time': '{ k: "a", x: BigInt(n) }' }
  const other = { 'a BigInt too': '{ k: "b", x: 7n, y: 1 }', 'a Number': '{ k: "b", x: 2.5, y: 1 }', 'no such key': '{ k: "b", y: 1 }', 'null': '{ k: "b", x: null, y: 1 }', 'another place': '{ k: "b", y: 1, x: 7n }', 'text': '{ k: "b", x: "sevenseven", y: 1 }' }
  const body = (held) => (a, b, use) => `export let f = (n) => { ${held(a, b)} ${use('o')} }`
  const held = {
    'a choice': body((a, b) => `const o = n > 2 ? ${a} : ${b};`), 'an element': body((a, b) => `const xs = [${a}, ${b}]; const o = xs[n > 2 ? 0 : 1];`),
    'a parameter': (a, b, use) => `const go = (o, n) => { ${use('o')} }\nexport let f = (n) => n > 2 ? go(${a}, n) : go(${b}, n)`,
    'a Map\'s value': body((a, b) => `const m = new Map([[0, ${a}], [1, ${b}]]); const o = m.get(n > 2 ? 0 : 1);`), 'a field': body((a, b) => `const h = { v: n > 2 ? ${a} : ${b} }; const o = h.v;`),
    'a closure\'s parameter': (a, b, use) => `export let f = (n) => { const A = ${a}, B = ${b}; const run = (o) => { ${use('o')} }; return run(A) + "|" + run(B) }`,
  }
  const read = { 'by name': (o) => `${o}.x`, 'by text': (o) => `${o}["x"]`, 'by key': (o) => `${o}[places[n > 90 ? 1 : 0]]` }
  const use = {
    shown: (r) => `return show(${r})`, kept: (r) => `const v = ${r}; return typeof v + String(v)`, summed: (r) => `let v = ${r}; if (typeof v === "bigint") v = v + 1n; return show(v)`,
    tested: (r) => `return (${r} ? 1 : 2) + "" + (${r} === 5n) + (${r} == null) + !${r}`, 'an element': (r) => `const q = [${r}, 1]; return show(q[0])`,
    'told by its kind': (r, o) => `if (${o}.k === "a") { return show(${r}) + show(${r} + 1n) } return show(${r})`, stored: (r, o) => `${o}.x = 9n; return show(${r})`,
    'stored where told': (r, o) => `if (${o}.k === "a") ${o}.x = BigInt(n) * 3n; return show(${r})`, 'a store\'s worth': (r, o) => `const w = (${o}.x = 9n); return show(w) + show(${r})`,
    'added to': (r, o) => `if (${o}.k === "a") { ${o}.x += 4n } return show(${r})`, stepped: (r, o) => `if (${o}.k === "a") { const p = ${o}.x++; return show(p) + show(${r}) } return show(${r})`,
    'taken apart': (r, o) => `const { x } = ${o}; return show(x)`, copied: (r, o) => `const c = { ...${o} }; return show(c.x) + show(${r})`,
    listed: (r, o) => `return Object.keys(${o}).join() + show(Object.values(${o})[1])`, walked: (r, o) => `let s = ""; for (const q in ${o}) s += q + show(${o}[q]) + ","; return s`,
  }
  const all = cross(first, other, held, read, use).map((sides) => {
    const [a, b, h, r, u] = sides
    return { name: sides.join(', '), sides, args: [[5], [1], [3]], src: `${show}\nconst places = ["x", "y"]\n${held[h](first[a], other[b], (o) => use[u](read[r](o), o))}` }
  })
  population('slots', everyPair(all), { configs, own: ['show', 'places', 'go'], chunk: 6 })
})

test(sampled('bigint places: a value that may be missing'), () => {
  const head = `${show}\nconst b = new BigInt64Array([5n, -9007199254740993n, 0n]), o = new BigInt64Array(3), u = new BigUint64Array([7n, 8n])\nlet log = "", keep`
  const read = { 'an element': 'b[n]', 'or a BigInt': '(n > 2 ? b[n] : 5n)', 'or null': '(n > 2 ? null : 5n)', '||': '(b[n] || 3n)', '??': '(b[n] ?? 3n)', '&&': '(b[n] && 3n)', 'a store\'s worth': '(keep = b[n])' }
  const later = (e) => `const go = () => { log += "g"; return 2n }; let s = ""; try { s = show(${e}) } catch (e) { s = "threw" } return s + log`
  const use = {
    '+': (r) => `return show(${r} + 1n)`, '1n +': (r) => `return show(1n + ${r})`, '^ *': (r) => `return show((7n ^ ${r}) * 3n)`, 'beside another': (r) => `return show(${r} * b[n - 1])`,
    'ahead of a call': (r) => later(`${r} + go()`), 'after a call': (r) => later(`go() + ${r}`), 'stored in words': (r) => `o[0] = ${r}; return show(o[0])`, 'stored unsigned': (r) => `u[0] = BigInt.asUintN(62, ${r}); return show(u[0])`, filled: (r) => `o.fill(${r}); return show(o[1])`,
    '< 6n': (r) => `return show(${r} < 6n)`, '< 6': (r) => `return show(${r} < 6)`, '6n >': (r) => `return show(6n > ${r})`, '=== 5n': (r) => `return show(${r} === 5n)`, '== 5': (r) => `return show(${r} == 5)`, '=== undefined': (r) => `return show(${r} === undefined)`,
    '=== another': (r) => `return show(${r} === b[n + 1])`, 'as a number': (r) => `return show(Number(${r}))`, 'as text': (r) => `return show("" + ${r})`, 'in a template': (r) => 'return show(`<${' + r + '}>`)', 'BigInt()': (r) => `return show(BigInt(${r}))`, asIntN: (r) => `return show(BigInt.asIntN(8, ${r}))`,
    '!': (r) => `return show(!${r})`, '-': (r) => `return show(-${r})`, '~': (r) => `return show(~${r})`, typeof: (r) => `return typeof ${r}`, returned: (r) => `const go = (m) => { const n = m; return ${r} }; return show(go(n))`,
    'a name': (r) => `const v = ${r}; return show(v) + show(v === undefined)`, 'given later': (r) => `let v = 1n; if (n) v = ${r}; return show(v)`, summed: (r) => `let s = 0n; for (let i = 0; i < 2; i++) s += ${r}; return show(s)`,
    'in an array': (r) => `return show([${r}, 1][0])`, 'in an object': (r) => `const q = { a: ${r}, b: 1 }; return show(q.a)`, '<<': (r) => `return show(${r} << 2n)`, '8n /': (r) => `return show(8n / ${r})`,
    switched: (r) => `switch (${r}) { case 5n: return "five"; case undefined: return "none"; default: return "other" }`, 'x++': (r) => `let v = ${r}; const w = v++; return show(v) + show(w)`, '+=': (r) => `let v = 4n; v += ${r}; return show(v)`,
    'a DataView\'s': (r) => `const d = new DataView(new ArrayBuffer(8)); d.setBigInt64(0, ${r}); return show(d.getBigInt64(0))`, 'searched for': (r) => `return show([5n, undefined, 0n].includes(${r}))`, 'a key': (r) => `return show(new Map([[5n, "five"], [undefined, "none"]]).get(${r}))`,
    '* 2': (r) => `return show(${r} * 2)`, '>>> 1': (r) => `return show(${r} >>> 1)`, '2.5 -': (r) => `return show(2.5 - ${r})`,
  }
  // (a BigInt for certain beside a Number's literal, or shifted by `>>>`, is refused as the program is compiled)
  const refused = ([r, u]) => (r === '||' || r === '??') && ['* 2', '2.5 -', '>>> 1'].includes(u)
  const all = cross(read, use).filter((sides) => !refused(sides)).map((sides) => ({ name: sides.join(', '), sides, args: [[9], [1], [0], [2]], src: `${head}\nexport let f = (n) => { log = ""; o.fill(0n); u[0] = 7n; ${use[sides[1]](read[sides[0]])} }` }))
  population('missing', all, { configs: [0, 'size', 'speed'], own: ['show', 'b', 'o', 'u', 'log', 'keep'], chunk: 6 })
})

test(sampled('bigint places: a callback\'s parameters, locals and answer'), () => {
  const list = { 'BigInts': '[5n, 7n, BigInt(n)]', 'words': 'new BigInt64Array([5n, -7n, BigInt(n)])', 'unsigned words': 'new BigUint64Array([5n, 7n, BigInt(n)])', 'a function\'s': 'mk(n)', 'Numbers': '[5, 7, n]', 'floats': 'new Float64Array([5, 7, n])' }
  const body = {
    itself: () => 'v', 'its type': () => 'typeof v', '+ 1': (b) => b ? 'v + 1n' : 'v + 1', '* a local': (b) => b ? 'v * w' : 'v * 2', '+ the module\'s': (b) => b ? 'v + g0' : 'v + t', '> 5': () => 'v > 5', 'a literal': () => '9n', 'a call': () => 'big(2)',
    'a choice': (b) => b ? 'v > 5n ? v : 0n' : 'v > 5 ? 1n : v', 'or missing': (b) => b ? 'v > 5n ? v : undefined' : 'v > 5 ? 1n : undefined', 'a local': (b) => `{ let u = ${b ? 'v' : '2n'}; u += 2n; u = u * u; return u }`,
    'a local of two kinds': (b) => b ? '{ let u = v; if (v > 5n) u = "t"; return u }' : '{ let u = v; if (v > 5) u = 4n; return u }', 'a write outside': (b) => `{ w += ${b ? 'v' : '2n'}; return w }`, 'a write of the module\'s': (b) => `{ g0 = g0 * 2n${b ? ' + v' : ''}; return g0 }`,
    'a loop inside': (b) => `{ let u = 0n; [1n, ${b ? 'v' : '3n'}].forEach((q) => { u += q }); return u }`, 'an object': () => '{ const o = { a: v, b: 1n }; return o.a }',
  }
  const walk = {
    map: (xs, c) => `let r = ""; for (const y of [...${xs}].map((v) => ${c})) r += show(y)`, forEach: (xs, c) => `let r = ""; ${xs}.forEach((v) => { r += show(((v) => ${c})(v)) })`, filter: (xs, c) => `let r = ""; for (const y of ${xs}.filter((v) => ${c})) r += show(y)`,
    some: (xs, c) => `let r = show(${xs}.some((v) => ${c})) + show(${xs}.every((v) => ${c}))`, find: (xs, c) => `let r = show(${xs}.find((v) => ${c})) + show(${xs}.findLastIndex((v) => ${c}))`, from: (xs, c) => `let r = Array.from(${xs}, (v) => ${c}).map(show).join("")`,
    reduce: (xs, c) => `let r = show(${xs}.reduce((a, v) => ${c}, 0))`, 'reduce of BigInts': (xs, c) => `let r = show(${xs}.reduce((a, v) => ((x) => typeof x === "bigint" ? a + x : a)(((v) => ${c})(v)), 100n))`,
  }
  const all = cross(list, body, walk).map((sides) => {
    const [l, b, w] = sides, c = body[b](l !== 'Numbers' && l !== 'floats')
    return { name: sides.join(', '), sides, args: [[1], [4]], src: `${show}\nlet g0 = 3n, t = 0\nconst big = (k) => BigInt(k) * 3n, mk = (k) => [BigInt(k), 2n]
      export let f = (n) => { g0 = 3n; t = 0; let w = 1n; const xs = ${list[l]}; ${walk[w]('xs', c[0] === '{' ? c : `(${c})`)}; return r + show(w) + show(g0) }` }
  })
  population('callbacks', everyPair(all), { configs, own: ['show', 'g0', 't', 'big', 'mk'], chunk: 6 })
})
