// A function the language calls by a name of its own (a conversion's, JSON's, an iteration's), kept under a key only
// the run knows: by every way to keep it. One program a place, as what the language may call is asked of the whole program.

// [the name, the function, what makes the language call it]
export const CALLED = {
  toString: [`'toString'`, `() => 'S' + k`, 'String(o)'], 'toString, joined': [`'toString'`, `() => 'S' + k`, `o + '!'`],
  valueOf: [`'valueOf'`, `() => 40 + k`, 'o * 2'], 'valueOf, added': [`'valueOf'`, `() => 40 + k`, 'o + 1'], 'valueOf, compared': [`'valueOf'`, `() => 40 + k`, `(o > 42) + '|' + (o == 43)`],
  toJSON: [`'toJSON'`, `() => 'J' + k`, 'JSON.stringify(o)'], 'toJSON, held': [`'toJSON'`, `() => 'J' + k`, 'JSON.stringify([o, 1])'],
  toPrimitive: ['Symbol.toPrimitive', `(h) => h + k`, '`${o}`'],
  'iterator, spread': ['Symbol.iterator', `function* () { yield 1; yield k }`, '[...o].join()'],
  'iterator, looped': ['Symbol.iterator', `function* () { yield 1; yield k }`, '(() => { let s = 0; for (const q of o) s += q; return s })()'],
  // (names the language calls nothing by: the program's own call)
  next: [`'next'`, `() => ({ done: true, value: k })`, 'o.next().value'], size: [`'size'`, `() => 5`, 'o.size()'],
  'go, an object': [`'go'`, `() => ({ x: 1, y: () => k })`, `(() => { const r = o.go(); return r == null ? 'none' : r.x + r.y() })()`],
  'go, a generator': [`'go'`, `function* () { yield 1; yield k }`, '(() => { let s = 0; for (const q of o.go()) s += q; return s })()'],
  'go, a list': [`'go'`, `(n) => [n, k]`, `(() => { const r = o.go('n'); let s = r.length; for (const q of r) s += q; return s })()`],
  'go, nothing': [`'go'`, `() => {}`, `o.go() === undefined ? k : 'some'`],
}
export const KEPT = {
  stored: (n, f) => `const o = { a: 1 }; o[K(${n})] = ${f}`,
  'stored in an empty one': (n, f) => `const o = {}; o[K(${n})] = ${f}`,
  'written in place': (n, f) => `const o = { a: 1, [K(${n})]: ${f} }`,
  'an entry': (n, f) => `const o = Object.fromEntries([[K(${n}), ${f}]])`,
  'an entry of a name': (n, f) => `const o = Object.fromEntries([[${n}, ${f}]])`,
  assigned: (n, f) => `const d = {}; d[K(${n})] = ${f}; const o = Object.assign({ a: 1 }, d)`,
  spread: (n, f) => `const d = {}; d[K(${n})] = ${f}; const o = { b: 2, ...d }`,
  defined: (n, f) => `const o = { a: 1 }; Object.defineProperty(o, K(${n}), { value: ${f}, enumerable: true })`,
  'put by a helper': (n, f) => `const put = (t, n, f) => { t[n] = f }; const o = { a: 1 }, u = [3]; put(o, K(${n}), ${f}); put(u, 0, 4)`,
  'from a table': (n, f) => `const F = [${f}, () => 0]; const o = { a: 1 }; o[K(${n})] = F[0]`,
  'on an instance': (n, f) => `const o = new D(); o[K(${n})] = ${f}`,
}
export const program = (called, kept) => {
  const [name, fn, use] = CALLED[called]
  return `class D { constructor() { this.d = 1 } }
const names = [0, 1], K = (n) => names[0] ? 'zz' : n
export const f = (k) => { ${KEPT[kept](name, fn)}; return ${use} }`
}
