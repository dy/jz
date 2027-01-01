// The program summary (src/summary): one kind per binding, slot and result,
// joined over the whole program before per-function analysis. The tests read
// the summary after a compile and pin what it answers, then the codegen it
// unlocks: a record with a typed-array field read through a parameter, a
// factory result, a class instance, a method closure over the instance.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { ctx } from '../src/ctx.js'
import { phaseCheckpointEmulation } from '../src/debug.js'
import { K, kind, join, orNull, tagOf, paramOf, isNullable, hasTag, UNKNOWN } from '../src/summary/index.js'
import { CLASS_T, T as MARK } from '../src/ast.js'
import { onKernel, OPT_LEVEL, levels, belowOpt } from './_matrix.js'
import { funcWat, oracle, compileInProcess, jz, compile } from './util.js'

// Bindings carry prepare's scope suffix; find one by function and bare name.
const binding = (fn, bare) => {
  const f = ctx.funcs.list.find(f => f.name === fn)
  const names = new Set(f.sig.params.map(p => p.name))
  const walk = (n) => { if (typeof n === 'string') names.add(n); else if (Array.isArray(n)) n.forEach(walk) }
  walk(f.body)
  for (const n of names) if (n.startsWith(bare + MARK)) return n
  throw new Error(`no binding ${bare} in ${fn}`)
}
const kindOf = (fn, bare) => ctx.summary.at(fn).kindOf(binding(fn, bare))
const sidOf = (props) => ctx.schema.list.findIndex(s => s.join() === props.join())
// The layout a literal of these keys ends with: its own keys first, then any a
// later store declares in it (plan/declare-unseen-keys.js).
const layoutFrom = (props) => ctx.schema.list.findLastIndex(s => props.every((p, i) => s[i] === p))
// The summary read after a compile is of the program the plan rewrote; these tests
// pin the source's own functions, so the inliner is off (the speed tier splices callees)
// and so is the record-parameter lane pass (it replaces a field-reading callee).
// The kinds read here are the summary's own: no source inlining, no clone per argument kind or closure set (a parameter is the join of every call site's argument)
const summarize = (src) => { compileInProcess(src, { optimize: { level: OPT_LEVEL, sourceInline: false, inlineFns: false, laneRecords: false, valKindClones: false, splitByClosureArgs: false, splitHostWorld: false, aliases: false } }); return ctx.summary }

test('summary: closure queries retain settled object unions through result and own-property projections', () => {
  for (const own of [false, true]) {
    const src = `function first() { return { x: 2n } }
      function second() { return { y: 1, x: 7n } }
      ${own ? 'first.data = { x: 3n }; second.data = { y: 1, x: 8n }' : ''}
      export function f(flag) { const read = flag ? first : second; return ${own ? 'read.data.x' : 'read().x'} }`
    compileInProcess(src, { optimize: 0 })
    const summary = ctx.summary, read = binding('f', 'read')
    is(summary.at('f').kindOfExpr(['.', own ? ['.', read, 'data'] : ['()', read, null], 'x']), kind(K.BIGINT),
      'read-only projection agrees with the solver result')
    is(summary.resultOf('f'), kind(K.BIGINT))
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const expected = oracle(src), actual = jz(src, { optimize }).exports
      for (const flag of [0, 0, 1, 0]) is(actual.f(flag), expected.f(flag), `closure union O${optimize}`)
    }
  }
})

test('summary: callbacks passed to escaped callees contribute their calls', () => {
  for (const declaration of ['function invoke(cb) { return cb() }', 'const invoke = cb => cb()']) {
    const src = `${declaration}
      function kind(x) { return typeof x }
      export function expose() { return invoke }
      export function f() { kind(1); return invoke(() => kind(true)) }`
    for (const optimize of levels(0, 2, 3)) {
      const { f, expose } = jz(src, { optimize }).exports
      is(f(), 'boolean', declaration)
      expose()
      is(f(), 'boolean', 'repeated call keeps the boolean identity')
    }
  }
})

test('summary: equality between missing numeric values preserves undefined', () => {
  const src = `function same(a, b) {
    if (a === b) return a !== 0 || 1 / a === 1 / b
    return a !== a && b !== b
  }
  export function f(index) {
    const a = [2]
    let x = a[index], y = a[index]
    const initial = same(x, y)
    const missing = same(x, undefined)
    x = 2; y = 3
    return [initial, missing, same(x, y), same(NaN, NaN), same(0, -0)]
  }`
  for (const optimize of levels(0, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    is(f(2), [true, true, false, true, false])
    is(f(0), [true, false, false, true, false])
    is(f(-1), [true, true, false, true, false])
  }
})

test('summary: testing data fields does not lose the argument shape at an open join', () => {
  for (const condition of ['!!x?.enabled', "x?.name === 'f'", "typeof x?.nested === 'object'", 'x?.nested?.enabled === true']) {
    const src = `function predicate(x) { return ${condition} }
      function test(x) { return predicate(x) }
      export function f(other, key) {
        const cfg = { enabled: true, name: 'f', nested: { enabled: true, value: 7 } }
        other[key] = false
        test(other)
        test(cfg)
        return cfg.nested.value
      }`
    const summary = summarize(src)
    const sid = sidOf(['enabled', 'name', 'nested'])
    is(tagOf(summary.fieldKind(sid, 'nested')), K.OBJECT, condition + ': unrelated nested shape survives')
    is(tagOf(summary.fieldKind(sidOf(['enabled', 'value']), 'value')), K.NUMBER, condition + ': nested value stays numeric')
  }
})

test('summary: unused field values do not merge unrelated collection contents', () => {
  for (const access of ['options.locals', "options['locals']"]) {
    const src = `function read(ctx) { return ctx.value }
      function enabled(options) { return !!${access} }
      export function f(flag) {
        const table = { locals: new Map() }, options = { locals: false }
        table.locals.set('read', read)
        enabled(flag ? table : options)
        const context = { value: 7 }
        return read(context)
      }`
    const summary = summarize(src)
    is(summary.resultOf('read'), kind(K.NUMBER), access + ': testing the Map must not open its callable values')
    const f = jz(src).exports.f
    for (const flag of [0, 1, 1, 0]) is(f(flag), 7, access)
  }
})

test('summary: forwarding through defaults and spreads preserves writes through aliases', () => {
  for (const wrapper of [
    'function update(x, alias = x) { alias.value = "changed"; return !!x.value }',
    'function write(alias) { alias.value = "changed" } function update(x) { return write(...[x]) }',
    'function write(alias) { alias.value = "changed" } function update(x, n = 1) { if (n) return update(x, n - 1); write(x); return !!x.value }',
  ]) {
    const src = `${wrapper} export function f() {
      const cfg = { value: 7 }
      update({ value: false }); update(cfg)
      return cfg.value
    }`
    for (const optimize of levels(0, 1, 2, 3)) {
      const f = jz(src, { optimize }).exports.f
      for (let i = 0; i < 2; i++) is(f(), 'changed', `O${optimize}: ${wrapper}`)
    }
  }
})

test('summary: field predicates retain getter effects and escaping or reassigned receivers', () => {
  const cases = [
    `const state = { value: 7 }; function receiver() { state.value = 'receiver'; return { enabled: false } }
     export function f() { if (receiver().enabled) return 'wrong'; return state.value }`,
    `function test(x) { return !!x?.enabled }
     export function f() {
       const cfg = { nested: { value: 7 }, get enabled() { this.nested.value = 'getter'; return true } }
       test({ enabled: false }); test(cfg)
       return cfg.nested.value
     }`,
    `class Box {
       constructor() { this.nested = { value: 7 } }
       get enabled() { this.nested.value = 'class getter'; return true }
     }
     function test(x) { return !!x?.enabled }
     export function f() { const cfg = new Box(); test({ enabled: false }); test(cfg); return cfg.nested.value }`,
    `function read(x) { return x.nested }
     export function f() { const cfg = { nested: { value: 7 } }; const alias = read(cfg); alias.value = 'alias'; return cfg.nested.value }`,
    `function test(x, other) { x = other; return !!x?.enabled }
     export function f() { return test({ enabled: true }, { enabled: false }) }`,
    `function test(x) { x.enabled = 'written'; return !!x.enabled }
     export function f() { const cfg = { enabled: true }; test(cfg); return cfg.enabled }`,
  ]
  for (const src of cases) for (const optimize of levels(0, 1, 2, 3)) {
    const f = jz(src, { optimize }).exports.f, js = oracle(src).f
    for (let i = 0; i < 2; i++) is(f(), js(), `O${optimize}: ${src}`)
  }
})

test('summary: imported constant initializers are folded before analysis', () => {
  const source = `import { PI, EPSILON } from 'constants'; export const probe = x => x * PI + EPSILON`
  const modules = { constants: 'export const PI = Math.PI, EPSILON = Number.EPSILON' }
  compileInProcess(source, { modules })
  const view = ctx.summary.at('')
  is(tagOf(view.kindOf('constants$PI')), K.NUMBER)
  is(tagOf(view.kindOf('constants$EPSILON')), K.NUMBER)
  is(jz(source, { modules }).exports.probe(2), 2 * Math.PI + Number.EPSILON)
})

test('summary: a sequence body that reassigns a parameter declares the new value apart', () => {
  // subscript's `parse = s => (cur = s, s = expr(), …)`: the string the caller passed
  // and the tree the parser built are two bindings, so `cur` keeps the string.
  summarize(`let cur = '', idx = 0
    const lookup = []
    const expr = () => { const fn = lookup[cur.charCodeAt(idx)]; return fn ? fn(idx) : null }
    const parse = s => (idx = 0, cur = s, s = expr(), cur[idx] ? 0 : s || '')
    lookup[49] = (at) => (idx = 3, [cur.slice(at), at])
    export const go = () => parse('1+2').length`)
  is(tagOf(ctx.summary.at('').kindOf('cur')), K.STRING, 'the module string holds what the caller passed')
  is(tagOf(ctx.summary.at('').kindOf('idx')), K.NUMBER)
  is(tagOf(kindOf('parse', 's')), K.STRING, 'the parameter is the string')
  is(jz(`let cur = '', idx = 0
    const lookup = []
    const expr = () => { const fn = lookup[cur.charCodeAt(idx)]; return fn ? fn(idx) : null }
    const parse = s => (idx = 0, cur = s, s = expr(), cur[idx] ? 0 : s || '')
    lookup[49] = (at) => (idx = 3, [cur.slice(at), at])
    export const go = () => parse('1+2').length`).exports.go(), 2)
})

// An assignment ends what was proved of a name on the path it stands on: the
// arm beside it read the name as the test before the two left it.
test('summary: a conditional store leaves the other path what a guard proved', () => {
  const T = "if (typeof x !== 'string') throw new TypeError('x');"
  const forms = {
    'an if': `(x) => { ${T} if (x.length > 3) x = x.trim(); return parse(x) }`,
    'an else': `(x) => { ${T} if (x.length < 3) { x = x + 'b' } else if (x.length > 9) x = x.trim(); return parse(x) }`,
    'a local': `(v) => { let x = v; ${T} if (x.length > 3) x = x.trim(); return parse(x) }`,
    'an arm that leaves': `(x) => { ${T} if (x.length > 9) { x = null; return 1 } return parse(x) }`,
  }
  const make = (f) => `let cur\nconst parse = s => { cur = s; return cur.length }\nexport let f = ${f}`
  for (const [name, f] of Object.entries(forms)) {
    summarize(make(f))
    is(tagOf(ctx.summary.at('').kindOf('cur')), K.STRING, name)
  }
  const other = {
    'another kind in an arm': `(x) => { ${T} if (x.length > 3) x = 5; return parse(x) }`,
    'a test inside the arm of another': `(x) => { if (typeof x === 'string') { if (x.length > 3) x = 5 } return parse(x) }`,
    'a second store past the two': `(x, y) => { ${T} if (x.length > 3) x = x.trim(); x = y; return parse(x) }`,
  }
  for (const [name, f] of Object.entries(other)) {
    summarize(make(f))
    ok(hasTag(ctx.summary.at('').kindOf('cur'), K.NUMBER) || tagOf(ctx.summary.at('').kindOf('cur')) === K.ANY, name)
  }
  const src = make(`(x) => { ${T} if (x.length > 3) x = x === 'four' ? null : x.trim(); return x === null ? 'none' : x + parse(x) }`)
  for (const optimize of levels(0, 2)) for (const x of ['ab', ' abcd ', 'four', '']) is(jz(src, { optimize }).exports.f(x), oracle(src).f(x), `${x}, O${optimize}`)
})

test('summary: Object.create(null) is an empty literal, so keyed stores on it make a dictionary', () => {
  // watr's opcode class table: `NCLS[k] = n` under a loop, read per token.
  const src = `const CLS = Object.create(null)
    for (const k of ['block', 'loop', 'if']) CLS[k] = k.length
    export const run = (op) => CLS[op] ?? 0`
  summarize(src)
  is(tagOf(ctx.summary.at('').kindOf('CLS')), K.HASH, 'a keyed dictionary, not a call result')
  const m = jz(src)
  is(m.exports.run('loop'), 4); is(m.exports.run('end'), 0)
})

test('summary: a conditional leaves the join of its arms, a test keeps the candidate it admits', () => {
  // The state-bag idiom of a DSP library (digital-filter's movingAverage): the
  // history is a number or an array in the bag, defaulted and converted on the
  // first call, then read as an array in the per-sample loop.
  summarize(`const avg = (data, p) => {
      let ptr = p.ptr, mem = p.memory
      if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }
      const hist = mem, at = ptr, m = hist.length
      let s = p._sum
      if (s == null) { s = 0; for (let j = 0; j < m; j++) s += hist[j] }
      const total = s
      for (let i = 0; i < data.length; i++) { s += data[i] - hist[at]; hist[at] = data[i] }
      p._sum = s
      return total
    }
    export const go = () => { const p = { size: 4 }; const d = new Float64Array(8); return avg(d, p) + avg(d, p) }`)
  is(tagOf(kindOf('avg', 'at')), K.NUMBER, 'the defaulted index is a number after the conditional'); ok(!isNullable(kindOf('avg', 'at')))
  const hist = kindOf('avg', 'hist')
  is(tagOf(hist), K.ARRAY, 'the history is the array the conditional leaves'); ok(paramOf(hist) !== UNKNOWN, 'with its cell: the number it mixed with was kept apart')
  is(tagOf(kindOf('avg', 'm')), K.NUMBER)
  is(tagOf(kindOf('avg', 'total')), K.NUMBER, 'the running sum is a number after its default, through a loop'); ok(!isNullable(kindOf('avg', 'total')))
  is(jz(`const avg = (data, p) => {
      let ptr = p.ptr, mem = p.memory
      if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }
      let s = p._sum
      if (s == null) { s = 0; for (let j = 0; j < mem.length; j++) s += mem[j] }
      for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % mem.length; data[i] = s / mem.length }
      p.ptr = ptr; p._sum = s
      return data[data.length - 1]
    }
    export const go = () => { const p = { memory: 4 }; const d = new Float64Array([1, 2, 3, 4, 5, 6]); avg(d, p); return avg(d, p) }`).exports.go(), (() => {
      const avg = (data, p) => { let ptr = p.ptr, mem = p.memory; if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }; let s = p._sum; if (s == null) { s = 0; for (let j = 0; j < mem.length; j++) s += mem[j] }; for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % mem.length; data[i] = s / mem.length }; p.ptr = ptr; p._sum = s; return data[data.length - 1] }
      const p = { memory: 4 }, d = new Float64Array([1, 2, 3, 4, 5, 6]); avg(d, p); return avg(d, p)
    })(), 'the field that held a number and then the array computes as JS does')
})

test('summary: a conditional joining one binding keeps another it assigned as the mix a loop versions', () => {
  // movavg's bag given its window as a number (`{ memory: 4 }`): the conditional
  // joins `ptr` (a number past it) and leaves `mem` the mix of that number with
  // the history; the sample loop runs over the history under `Array.isArray`.
  const src = `const avg = (data, p) => {
      let ptr = p.ptr, mem = p.memory
      if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }
      const m = mem.length
      let s = 0
      for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % m; data[i] = s / m }
      p.ptr = ptr
      return data[data.length - 1]
    }
    export const go = () => { const p = { memory: 4 }; const d = new Float64Array([1, 2, 3, 4, 5, 6]); avg(d, p); return avg(d, p) }`
  summarize(src)
  ok(ctx.summary.at('avg').isMixed(binding('avg', 'mem')), 'the window mixes the number it was given with the history')
  // the loop's version is the alias pass's (plan/alias.js), off under summarize
  // and below the speed tiers
  if (!belowOpt(2)) {
    compileInProcess(src, { optimize: { level: OPT_LEVEL, sourceInline: false, inlineFns: false } })
    const f = ctx.funcs.list.find(f => f.name === 'avg'), names = new Set()
    const walk = (n) => { if (typeof n === 'string') names.add(n); else if (Array.isArray(n)) n.forEach(walk) }
    walk(f.body)
    const versioned = [...names].filter(n => n.startsWith('mem' + MARK) && n.includes(MARK + 's'))
    is(versioned.length, 1, 'the loop runs over the history as a binding of its own')
    const k = ctx.summary.at('avg').kindOf(versioned[0])
    is(tagOf(k), K.ARRAY, 'an array'); ok(paramOf(k) !== UNKNOWN, 'with its cell')
  }
  is(jz(src).exports.go(), (() => {
    const avg = (data, p) => { let ptr = p.ptr, mem = p.memory; if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }; const m = mem.length; let s = 0; for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % m; data[i] = s / m }; p.ptr = ptr; return data[data.length - 1] }
    const p = { memory: 4 }, d = new Float64Array([1, 2, 3, 4, 5, 6]); avg(d, p); return avg(d, p)
  })(), 'computes as JS does')
})

test('summary: a counter an array\'s length bounds stores elements, not numeric properties', () => {
  // `for (let i = 0; i < n; i++) p.state[i] = …` with `n = coefs.length`: the
  // counter is an index (an array holds fewer than 2^32 elements), so the
  // stores are element stores and a later `state[j]` reads elements alone.
  const src = `const fill = (p) => { const coefs = p.coefs, n = coefs.length
      if (!p.state) { p.state = new Array(n); for (let i = 0; i < n; i++) p.state[i] = [0, 0] }
      const state = p.state
      let s = 0
      for (let j = 0; j < n; j++) s += state[j][0] + coefs[j]
      return s }
    export const go = () => { const p = { coefs: [1, 2, 3] }; fill(p); return fill(p) }`
  summarize(src)
  const view = ctx.summary.at('fill')
  ok(view.arrayNumericPropertiesAbsent(binding('fill', 'state')), 'the state array has no numeric property')
  ok(view.arrayNumericPropertiesAbsent(binding('fill', 'coefs')), 'nor the coefficients')
  is(jz(src).exports.go(), 6)
})

test('summary: a ring cursor versioned as an index keeps its hull below the array it indexes', () => {
  // movavg's write index: a number from the bag, stepped by `(ptr + 1) % m`
  // under `m = mem.length`.
  // 0) && ptr >= 0 && ptr < mem.length && mem.length > 0`; the summary keeps
  // the copy's cursor in [0, 2^29) and below the array's length, so the loop
  // reads and stores the element without a key test, growth or a call for `%`.
  const src = `const avg = (data, p) => {
      let ptr = p.ptr, mem = p.memory
      if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }
      const m = mem.length
      let s = 0
      for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % m; data[i] = s / m }
      p.ptr = ptr
      return data[data.length - 1]
    }
    export const go = () => { const p = { memory: 4 }; const d = new Float64Array([1, 2, 3, 4, 5, 6]); avg(d, p); return avg(d, p) }`
  // (the version is the integral-loop plan's, a speed tier's)
  if (!belowOpt(2)) {
    compileInProcess(src, { optimize: { level: OPT_LEVEL, sourceInline: false, inlineFns: false } })
    const f = ctx.funcs.list.find(f => f.name === 'avg'), names = new Set(), view = ctx.summary.at('avg')
    const walk = (n) => { if (typeof n === 'string') names.add(n); else if (Array.isArray(n)) n.forEach(walk) }
    walk(f.body)
    const cursor = [...names].find(n => n.startsWith('ptr' + MARK) && view.hullOf(n))
    ok(cursor, 'the copy\'s cursor has a hull')
    const hull = view.hullOf(cursor)
    is(hull[0], 0, 'from zero'); ok(hull[1] < 2 ** 29, 'below the count an array can hold')
    const bound = view.indexBoundOf(cursor)
    ok(bound && bound.startsWith('mem' + MARK), 'kept below the history\'s length')
    const text = compile(src, { optimize: OPT_LEVEL, wat: true }), body = funcWat(text, 'avg', 'go')
    ok(/i32\.rem_[su]/.test(body), 'the step is a hardware remainder')
  }
  is(jz(src).exports.go(), (() => {
    const avg = (data, p) => { let ptr = p.ptr, mem = p.memory; if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }; const m = mem.length; let s = 0; for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % m; data[i] = s / m }; p.ptr = ptr; return data[data.length - 1] }
    const p = { memory: 4 }, d = new Float64Array([1, 2, 3, 4, 5, 6]); avg(d, p); return avg(d, p)
  })(), 'computes as JS does')
})

test('summary: a let declared in a counted loop\'s body keeps the union of its hulls, and the solve settles', () => {
  // The body of `for (let s = 0; s < 8; s++)` is walked once per count: `let c
  // = s * 5` takes a point hull each time, joined to [0, 35] rather than
  // replaced (a replacement changed every round and the solve never settled).
  const src = `export const run = (coeffs) => { let acc = 0
      for (let s = 0; s < 8; s++) { let c = s * 5, sb = s * 4; acc += coeffs[c] + coeffs[c + 1] - sb }
      return acc }`
  summarize(src)
  const hull = ctx.summary.at('run').hullOf(binding('run', 'c'))
  is(hull, [0, 35], 'the union over the counts')
  is(jz(src).exports.run(new Float64Array(40).fill(1)), 16 - 112)
})

test('summary: a construction filled whole has no hole, a store the guard bounds opens none, a stable-length loop reads present', () => {
  // movavg's history, `new Array(n).fill(0)` stored at the versioned cursor:
  // the fill marks the construction, the bounded store neither grows the cell
  // nor skips one; sosfilter's coefficients, an array of open length (pushed),
  // read present under `j < n` where the loop leaves the length alone.
  const src = `const avg = (data, p) => {
      let ptr = p.ptr, mem = p.memory
      if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }
      const m = mem.length
      let s = 0
      for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % m; data[i] = s / m }
      p.ptr = ptr
      return data[data.length - 1]
    }
    const design = (k) => { const sos = []; for (let i = 0; i < k; i++) sos.push({ b0: 1 + i }); return sos }
    const filter = (data, params) => {
      const coefs = params.coefs, n = coefs.length
      let acc = 0
      for (let i = 0; i < data.length; i++) for (let j = 0; j < n; j++) acc += coefs[j].b0 * data[i]
      return acc
    }
    export const go = () => { const p = { memory: 4 }; const d = new Float64Array([1, 2, 3, 4, 5, 6]); avg(d, p)
      return avg(d, p) + filter(d, { coefs: design(2) }) + filter(d, { coefs: design(3) }) }`
  summarize(src)
  // (the history's cell keeps its hole: the loop as written, where the guard
  // fails, stores at an index past the count and may grow it in an earlier call)
  // (presence is the read's own: the summary keeps the nodes it proved inside the count)
  const filter = ctx.summary.at('filter'), reads = []
  const find = (n) => { if (!Array.isArray(n)) return; if (n[0] === '[]' && typeof n[1] === 'string' && n[1].startsWith('coefs' + MARK) && typeof n[2] === 'string' && n[2].startsWith('j' + MARK)) reads.push(n); n.forEach(find) }
  find(ctx.funcs.list.find(f => f.name === 'filter').body)
  ok(reads.length > 0 && reads.some(n => !hasTag(filter.kindOfExpr(n), K.ABSENT)), 'a coefficient read under the stable length is present')
  is(jz(src).exports.go(), (() => {
    const avg = (data, p) => { let ptr = p.ptr, mem = p.memory; if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }; const m = mem.length; let s = 0; for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % m; data[i] = s / m }; p.ptr = ptr; return data[data.length - 1] }
    const design = (k) => { const sos = []; for (let i = 0; i < k; i++) sos.push({ b0: 1 + i }); return sos }
    const filter = (data, params) => { const coefs = params.coefs, n = coefs.length; let acc = 0; for (let i = 0; i < data.length; i++) for (let j = 0; j < n; j++) acc += coefs[j].b0 * data[i]; return acc }
    const p = { memory: 4 }, d = new Float64Array([1, 2, 3, 4, 5, 6]); avg(d, p); return avg(d, p) + filter(d, { coefs: design(2) }) + filter(d, { coefs: design(3) })
  })(), 'computes as JS does')
  // a construction filled whole, stored only inside its count: no hole, so its reads skip the tomb test
  const filled = `export const run = (n) => { const h = new Array(4).fill(0); let s = 0
      for (let i = 0; i < 4; i++) h[i] = i * n
      for (let i = 0; i < 4; i++) s += h[i]
      return s }`
  summarize(filled)
  const elem = ctx.summary.at('run').elemKindOf(binding('run', 'h'))
  ok(elem != null && !hasTag(elem, K.ABSENT), 'a filled construction has no hole')
  is(jz(filled).exports.run(3), 18)
  // sosfilter's state: `new Array(n)` under `n = coefs.length`, every cell
  // stored by the loop right after it, read under `j < n` by the stage loop:
  // filled, and inside its count where the loop leaves its length alone
  const covered = `const stage = (data, params) => {
      const coefs = params.coefs, n = coefs.length
      if (!params.state) { params.state = new Array(n); for (let i = 0; i < n; i++) params.state[i] = [0, 0] }
      const state = params.state
      let acc = 0
      for (let i = 0; i < data.length; i++) for (let j = 0; j < n; j++) { const s = state[j]; s[0] = s[0] + coefs[j].b0 * data[i]; acc += s[0] }
      return acc
    }
    const design = (k) => { const sos = []; for (let i = 0; i < k; i++) sos.push({ b0: 1 + i }); return sos }
    export const go = () => { const d = new Float64Array([1, 2, 3]), p = { coefs: design(2) }; stage(d, p); return stage(d, p) }`
  summarize(covered)
  const stage = ctx.summary.at('stage'), stateElem = stage.elemKindOf(binding('stage', 'state'))
  ok(stateElem != null && !hasTag(stateElem, K.ABSENT), 'the state array the loop after its construction fills has no hole')
  const stateReads = []
  const findState = (n) => { if (!Array.isArray(n)) return; if (n[0] === '[]' && typeof n[1] === 'string' && n[1].startsWith('state' + MARK) && typeof n[2] === 'string' && n[2].startsWith('j' + MARK)) stateReads.push(n); n.forEach(findState) }
  findState(ctx.funcs.list.find(f => f.name === 'stage').body)
  // (the array is an earlier call's, its count that call's `n`: they are known equal once both calls stand in line)
  if (!belowOpt(2)) ok(stateReads.length > 0 && stateReads.every(n => !hasTag(stage.kindOfExpr(n), K.ABSENT)), 'a state pair read inside the count is present')
  is(jz(covered).exports.go(), (() => {
    const stage = (data, params) => { const coefs = params.coefs, n = coefs.length; if (!params.state) { params.state = new Array(n); for (let i = 0; i < n; i++) params.state[i] = [0, 0] }; const state = params.state; let acc = 0; for (let i = 0; i < data.length; i++) for (let j = 0; j < n; j++) { const s = state[j]; s[0] = s[0] + coefs[j].b0 * data[i]; acc += s[0] }; return acc }
    const design = (k) => { const sos = []; for (let i = 0; i < k; i++) sos.push({ b0: 1 + i }); return sos }
    const d = new Float64Array([1, 2, 3]), p = { coefs: design(2) }; stage(d, p); return stage(d, p)
  })(), 'computes as JS does')
  // a later call's `n` past the count the state was made with reads no state there
  const longer = covered.replace('const s = state[j]; ', 'const s = state[j]; if (s === undefined) { acc += 1000; continue } ').replace(/export const go = [^]*$/, `
    const run = (change) => { const d = new Float64Array([1, 2, 3]), p = { coefs: design(2) }; stage(d, p); change(p); return stage(d, p) }
    export const wider = () => run((p) => { p.coefs = design(3) })
    export const pushed = () => run((p) => { p.coefs.push({ b0: 9 }) })`)
  const host = oracle(longer)
  for (const optimize of levels(0, 2, true, 3, 'size')) {
    const e = jz(longer, { optimize }).exports
    is(e.wider(), host.wider(), `a wider list of coefficients at ${optimize}`)
    is(e.pushed(), host.pushed(), `a coefficient pushed at ${optimize}`)
  }
})

// A split loop's main steps run under the least of its bound and the lengths
// it indexes (plan/loops.js, `min(⌈n⌉, a.length, b.length)`): a counter below
// that is below each length (leastAliases), so an element read there is
// present, as under a bound of the array's own length.
test('summary: an element read under the least of the lengths is present', () => {
  if (belowOpt(2)) return
  const src = `const pair = (a, b, n) => { let s = 0; for (let i = 0; i < n; i++) { s += a[i]; b[i] = s } return s }
    export const go = (n) => { const a = [], b = []; for (let i = 0; i < 6; i++) { a.push(i * 1.5); b.push(0) } return pair(a, b, n) + b.length }`
  summarize(src)
  const pair = ctx.summary.at('pair'), reads = []
  const find = (n) => { if (!Array.isArray(n)) return; if (n[0] === '[]' && typeof n[1] === 'string' && n[1].startsWith('a' + MARK) && typeof n[2] === 'string' && n[2].startsWith('i' + MARK)) reads.push(n); n.forEach(find) }
  find(ctx.funcs.list.find(f => f.name === 'pair').body)
  ok(reads.length > 0 && reads.every(n => !hasTag(pair.kindOfExpr(n), K.ABSENT)), 'a read of the main steps is present')
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3)) for (const n of [0, 3, 6, 9, 2.5]) is(jz(src, { optimize }).exports.go(n), host.go(n), `go(${n}) at ${optimize}`)
})

// The loop's test read the length of the array the name held then; a body that
// rebinds the name reads another array under it, whose elements that length
// proves nothing about (boundedBy: no bound by an array the body assigns).
test('summary: a length bounds no read of an array the loop\'s body rebinds', () => {
  const srcs = {
    thrown: `export function f(k){const a=[];if(k)a.push({x:3});let b=a,reads=0;
      try{for(let i=0;i<b.length;i++){b=[];reads++;return b[i].x}return 'none:'+reads}catch(e){return e.name+':'+reads}}`,
    missing: `export const f = (k) => { let b = [1, 2, 3], s = 0
      for (let i = 0; i < b.length; i++) { if (i === k) b = [9]; const v = b[i]; s += v === undefined ? 100 : v } return s }`,
    aliased: `export const f = (k) => { let b = [1, 2, 3], s = 0; const n = b.length
      for (let i = 0; i < n; i++) { if (i === k) b = [9]; const v = b[i]; s += v === undefined ? 100 : v } return s }`,
    least: `export const f = (k) => { let b = [1, 2, 3], s = 0; const m = Math.min(k + 2, b.length) | 0
      for (let i = 0; i < m; i++) { if (i === k) b = [9]; const v = b[i]; s += v === undefined ? 100 : v } return s }`,
  }
  for (const [name, src] of Object.entries(srcs)) {
    const want = oracle(src)
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports
      for (const k of [0, 1, 2, 5]) is(got.f(k), want.f(k), `${name} at ${optimize}, f(${k})`)
    }
  }
})

test('summary: a declaration copying a conditional\'s candidates mixes nothing when none is an array', () => {
  // `const o = c` where `c` left an if as one shape or another: the member read
  // through `o` reads both shapes (an empty mix once shadowed it with nothing).
  const src = `class M { constructor() { this.e = [] } set(a) { this.e[0] = a; return this } }
    class V { constructor() { this.x = 0 } set(x) { this.x = x; return this } }
    export const f = (k) => { const o = k ? new M() : new V(), s = o.set; return k ? s(1).e[0] : s(5).x }`
  summarize(src)
  is(tagOf(kindOf('f', 's')), K.CLOSURE, 'the method read through the joined object is a closure')
  ok(!ctx.summary.at('f').isMixed(binding('f', 'o')), 'two shapes mix no array')
  is(jz(src, { optimize: 3 }).exports.f(1), 1); is(jz(src, { optimize: 3 }).exports.f(0), 5)
})

// A field holds a number or an array; a name given what it holds, and an object elsewhere, mixes nothing: the
// copy's arrays once went in and out of its list at every round of the solve.
test('summary: a name that takes a mix of a number and an array, and an object elsewhere, settles', () => {
  const rounds = `export const f = (k) => { const out = []; for (let n = 0; n < k; n++) { const o = { memory: 16 }; if (n > 1) o.memory = [1, 2, 3]; take(o); out.push(look()); if (n > 2) { set({ length: 'abc' }); out.push(look()) } } return out.map(String).join() }`
  const parts = { set: 'const set = (v) => { x = v }', take: 'const take = (o) => { x = o.memory }', look: 'const look = () => x.length' }
  const through = { ...parts, take: 'const take = (o) => { let m = 8; if (typeof o.memory !== "number") m = [1, 2, 3, 4]; x = m }' }
  for (const made of [parts, through]) for (const order of [['set', 'take', 'look'], ['look', 'take', 'set'], ['take', 'look', 'set']]) {
    const src = `let x = 0; ${order.map(name => made[name]).join('; ')}; ${rounds}`, want = oracle(src).f(5)
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(5), want, `${order}, O${optimize}`)
  }
})

// A read under a key only the run knows reads every field of what the walk has lost sight of, one among them
// whose name a spread walked later is the first to give: a function held there was taken for never called.
test('summary: a read under a key of the run reaches the fields a spread brings behind it', () => {
  const named = `'zi' + (n > 0 ? 'g' : 'h')`
  for (const [label, key, field, use] of [
    ['a function', named, 'zig: (x) => x + 40', 'got(2)'],
    ['a function under a number', 'n + 6', '7: (x) => x + 40', 'got(2)'],
    ['an array', named, 'zig: list', '(got.push("b"), got[0] = "c", list[0] + list[3] + list.length)'],
  ]) {
    const src = `let text = '{"x":{"y":1}}', any = JSON.parse(text + ' '); const key = (n) => ${key}; const before = any[key(1)]
      const go = (n) => { const base = { p: 1 }, list = [1, 2, 3]; any.x = { ...base, ${field} }; const got = any.x[key(n)]; return ${use} }
      export const f = () => '' + go(1)`, want = oracle(src).f()
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), want, `${label}, O${optimize}`)
  }
})

test('summary: kinds flow through calls, fields and results; the host boundary is ANY', () => {
  summarize(`const mk = (n, g) => ({ buf: new Float32Array(n), gain: g })
    const proc = (o) => { const b = o.buf, k = o.gain; return b[0] * k }
    export const run = (n) => { const o = mk(n, 0.5); return proc(o) + proc({ buf: new Float32Array(2), gain: 1 }) }`)
  const sid = sidOf(['buf', 'gain'])
  is(tagOf(kindOf('proc', 'o')), K.OBJECT, 'a parameter takes the join of its arguments'); is(paramOf(kindOf('proc', 'o')), sid)
  is(tagOf(kindOf('proc', 'b')), K.TYPED, 'a field read has the slot kind'); ok(!isNullable(kindOf('proc', 'b')))
  is(ctx.summary.fieldTypedCtor(sid, 'buf'), 'new.Float32Array')
  is(tagOf(kindOf('proc', 'k')), K.NUMBER, 'number literal and number parameter join to number')
  is(tagOf(kindOf('run', 'n')), K.ANY, 'an exported parameter read only as a typed-array size stays ANY: the constructor copies an array')
  ok(!ctx.summary.at('run').numericDemand(binding('run', 'n')))
  is(tagOf(ctx.summary.resultOf('mk')), K.OBJECT, 'a result is the join of its returns')
  summarize(`export const h = (s, k, o, p, q) => { const t = s + ''; return t.length + k * 2 + o.x + (p + 1) + (q < 3 ? 1 : 0) }`)
  is(tagOf(kindOf('h', 's')), K.ANY, 'a parameter concatenated with a string comes from the host as ANY')
  is(tagOf(kindOf('h', 'k')), K.NUMBER, 'a parameter multiplied is demanded'); ok(ctx.summary.at('h').numericDemand(binding('h', 'k')))
  is(tagOf(kindOf('h', 'o')), K.ANY, 'a parameter read as an object is not')
  is(tagOf(kindOf('h', 'p')), K.NUMBER, 'a parameter added to a number is compatible'); ok(!ctx.summary.at('h').numericDemand(binding('h', 'p')))
  is(tagOf(kindOf('h', 'q')), K.NUMBER, 'a parameter compared against a number is demanded'); ok(ctx.summary.at('h').numericDemand(binding('h', 'q')))
  // Demand follows a store into a slot and a destructured read out of it.
  summarize(`const mk = (g) => ({ gain: g })
    const use = (o) => { const { gain } = o; return gain * 2 }
    const use2 = ({ gain }) => gain + ''
    export const times = (g) => use(mk(g))
    export const text = (g) => use2(mk(g))`)
  is(tagOf(kindOf('times', 'g')), K.ANY, 'the slot is also read as a string elsewhere: not demanded')
  summarize(`const mk = (g) => ({ gain: g })
    const use = (o) => { const { gain } = o; return gain * 2 }
    export const times = (g) => use(mk(g))`)
  is(tagOf(kindOf('times', 'g')), K.NUMBER, 'stored into a slot every read of which multiplies: demanded')
  is(jz(`const mk = (g) => ({ gain: g })
    const use = (o) => { const { gain } = o; return gain * 2 }
    export const times = (g) => use(mk(g))`).exports.times('4'), 8, 'the host string converts at the boundary')
  // A demand is evidence of a ToNumber read, never its absence: a value the
  // program stores and never reads rests where the host reads it back.
  summarize(`export const mk = (x, y) => ({ x, y })`)
  is(tagOf(kindOf('mk', 'x')), K.ANY, 'a slot with no read demands nothing')
  is(jz(`function RegExp(x) { return { x } }
    export let regexp = x => new RegExp(x).x`).exports.regexp('r'), 'r', 'a slot returned as it is keeps the host value')
  summarize(`export const get = (a, k) => a[k]`)
  is(tagOf(kindOf('get', 'k')), K.ANY, 'an index is a property key, not a ToNumber context')
  is(jz(`export const get = (k) => { const a = [10, 20, 30]; return a[k] }`).exports.get('1.0'), undefined, "a['1.0'] is no element")
})

test('summary: numeric demand follows array cells through aliases and callback frames', () => {
  const cases = [
    `export function f(n) { const a = [0]; a[0] = n; return a[0] * 2 }`,
    `export function f(n) { const a = [n]; return a[0] * 2 }`,
    `export function f(n) { const a = [1, 2, 3], b = a; b[0] = n;
      a.forEach((x, i) => { a[i] = x * 2 }); let s = 0;
      for (let i = 0; i < a.length; i++) s += a[i]; return s }`,
    `export function f(n) { const a = [1]; a.push(n); a.unshift(n * 2); return a[0] + a[2] * 2 }`,
    `export function f(n) { const a = [1].concat([n]); return a[1] * 2 }`,
    `function write(a, v) { a[0] = v }
     function read(a) { return a[0] * 2 }
     export function f(n) { const a = [0]; write(a, n); return read(a) }`,
  ]
  for (const src of cases) {
    if (!onKernel()) { summarize(src); is(tagOf(kindOf('f', 'n')), K.NUMBER, 'stored parameter has only numeric readers') }
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports.f, want = oracle(src).f
      for (const n of [0, 0, 4, -0, -3, NaN, Infinity, 0]) is(got(n), want(n), `array numeric flow O${optimize}, n=${n}`)
    }
  }
})

test('summary: array demand preserves identity, escapes, defaults and assignment results', () => {
  const cases = [
    `export function f(n) { const a = [n]; const v = a[0] * 2; return [a, v] }`,
    `export function f(n) { const a = [n], b = a.slice(); return [b[0], a[0] * 2] }`,
    `export function f(n) { const a = [n]; let value;
      a.forEach(x => { value = typeof x }); return [value, a[0] * 2] }`,
    `export function f(n) { const a = [n]; let value;
      a.forEach(x => { value = x === '4' ? 'same' : 'other' }); return [value, a[0] * 2] }`,
    `export function f(n) { const a = [n]; let value;
      a.forEach((x = 5) => { value = x * 2 }); return value }`,
    `export function f(n) { const a = [1]; const value = (a[0] = n); return [value, a[0] * 2] }`,
    `export function f(n) { const a = [n]; return [String(a), a[0] * 2] }`,
    `export function f(n) { const a = [n]; let value;
      a.forEach((x, i, source) => { value = typeof source[i]; x * 2 }); return [value, a[0] * 2] }`,
    `export function f(n) { const a = [n]; let value;
      a.forEach(x => { const read = () => typeof a[0]; value = read(); x * 2 }); return [value, a[0] * 2] }`,
    `export function f(n) { let value, saved; saved = (value = n); return [saved, value * 2] }`,

  ]
  for (const src of cases) {
    if (!onKernel()) { summarize(src); is(tagOf(kindOf('f', 'n')), K.ANY, `a nonconverting reader prevents numeric seeding: ${src}`) }
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports.f, want = oracle(src).f
      for (const n of ['4', '4', undefined, null, false, 3, '4']) is(got(n), want(n), `array identity O${optimize}, n=${n}`)
    }
  }
  const concat = `export function f(n) { const a = [1].concat(n); return [a.length, a[1] * 2] }`
  if (!onKernel()) { summarize(concat); is(tagOf(kindOf('f', 'n')), K.ANY, 'concat must preserve array-versus-scalar identity') }
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(concat, { optimize }).exports.f, want = oracle(concat).f
    for (const n of [[], [], [3], [3, 4], []]) is(got(n), want(n), `concat argument O${optimize}`)
  }
  const bigint = `export function f(n) { if (typeof n === 'bigint' && n < 0n) return ['negative', n]; const a = [n]; let same;
    a.forEach(x => { same = x === 2n ? 'same' : 'other' }); return [same, a[0]] }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(bigint, { optimize }).exports.f, want = oracle(bigint).f
    for (const n of [2n, 2n, 3n, 0, undefined, 2n]) is(got(n), want(n), `BigInt identity O${optimize}`)
  }
})

test('summary: a stable-length loop reads present where nothing its body runs may shorten the array', () => {
  const elementReads = (fn, arr, idx) => {
    const reads = [], find = (n) => { if (!Array.isArray(n)) return; if (n[0] === '[]' && typeof n[1] === 'string' && n[1].startsWith(arr + MARK) && typeof n[2] === 'string' && n[2].startsWith(idx + MARK)) reads.push(n); n.forEach(find) }
    find(ctx.funcs.list.find(f => f.name === fn).body)
    return reads
  }
  const pure = `const sum = (pts, k) => { let s = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i]; s += Math.imul(p.x, k) + p.y } return s }
    export const go = (k) => { const pts = []; for (let i = 0; i < 3; i++) pts.push({ x: i, y: i * 2 }); return sum(pts, k) }`
  summarize(pure)
  let reads = elementReads('sum', 'pts', 'i')
  ok(reads.length > 0 && reads.every(n => !hasTag(ctx.summary.at('sum').kindOfExpr(n), K.ABSENT)), 'a loop of a Math call and field reads reads its elements present')
  is(jz(pure).exports.go(3), 0 * 3 + 0 + 3 + 2 + 6 + 4)
  const converting = `class V { constructor(x) { this.x = x } toString() { return 'v' + this.x } }
    const sum = (pts) => { let s = ''; for (let i = 0; i < pts.length; i++) { const p = pts[i]; s += p.tag + 1 } return s }
    export const go = (k) => { const pts = []; for (let i = 0; i < 3; i++) pts.push({ tag: i % 2 ? new V(i) : i }); return sum(pts) + String(new V(k)) }`
  summarize(converting)
  reads = elementReads('sum', 'pts', 'i')
  ok(reads.length > 0 && reads.every(n => !hasTag(ctx.summary.at('sum').kindOfExpr(n), K.ABSENT)), 'a conversion the program defines, where the program shortens no array, leaves the read present')
  is(jz(converting).exports.go(7), '1v113v7')
  const shortening = `let held = null, n = 0
    class V { constructor(x) { this.x = x } toString() { if (++n === 3) held.length = 2; return 'v' + this.x } }
    const sum = (pts) => { let s = ''; for (let i = 0; i < pts.length; i++) { s += pts[0].tag + 1; const p = pts[i]; s += p === undefined ? 'none' : typeof p.tag } return s }
    export const go = (k) => { const pts = []; for (let i = 0; i < 3; i++) pts.push({ tag: i % 2 ? i : new V(i) }); held = pts; return sum(pts) + String(new V(k)) }`
  summarize(shortening)
  reads = elementReads('sum', 'pts', 'i')
  ok(reads.length > 0 && reads.every(n => hasTag(ctx.summary.at('sum').kindOfExpr(n), K.ABSENT)), 'one that shortens it between the test and the read keeps the read checked')
  is(jz(shortening).exports.go(7), 'v01objectv01numberv01nonev7')
})

test('summary: result kinds keep payload, presence, typed elements, and resolved method producers separate', () => {
  summarize(`
    function sub(a, b) { return a - b }
    export function partial(c) { if (c) return 1n }
    export function reduced() { return new BigInt64Array([2n, 3n]).reduce((a, b) => a + b) }
    export function reducedIndex() { return new Float64Array([1, 2, 3]).reduce((a, b, i) => i) }
    export function reducedArray() { return new Float64Array([1, 2, 3]).reduce((a, b, i, value) => value.length) }
    export function optionalReduced(c) {
      let value = c ? new BigInt64Array([2n, 3n]) : null
      return value?.reduce((a, b) => a + b)
    }
    export function mixed(c) { return c ? sub(3n, 1n) : sub(3, 1) }
    export function checkedPairAdd(i) { let value = new BigInt64Array([7n]); return value[i] + value[i] }
    export function ownArrayMethod() { let value = []; value.includes = () => 7n; return value.includes() }
  `)
  const partial = ctx.summary.resultOf('partial')
  ok(hasTag(partial, K.BIGINT) && hasTag(partial, K.NULLISH), 'implicit fallthrough is presence, not a BigInt payload')
  const reduced = ctx.summary.resultOf('reduced')
  is(tagOf(reduced), K.BIGINT, 'typed reduce follows the callback recurrence and element kind')
  ok(!isNullable(reduced), 'direct reduce has no optional absence arm')
  is(tagOf(ctx.summary.resultOf('reducedIndex')), K.NUMBER, 'typed reduce supplies a numeric callback index')
  is(tagOf(ctx.summary.resultOf('reducedArray')), K.NUMBER, 'typed reduce supplies the typed-array callback receiver')
  const optional = ctx.summary.resultOf('optionalReduced')
  ok(hasTag(optional, K.BIGINT) && hasTag(optional, K.NULLISH), 'optional reduce keeps BigInt and absence')
  const value = binding('optionalReduced', 'value')
  is(ctx.summary.at('optionalReduced').typedCtorOfExpr(value), null, 'presence-sensitive typed query declines a nullable value')
  is(ctx.summary.at('optionalReduced').typedPayloadCtorOfExpr(value), 'new.BigInt64Array', 'payload query retains its typed constructor')
  const mixed = ctx.summary.resultOf('mixed')
  ok(hasTag(mixed, K.NUMBER) && hasTag(mixed, K.BIGINT), 'mixed call paths retain both numeric domains')
  const pair = ctx.summary.resultOf('checkedPairAdd')
  ok(hasTag(pair, K.NUMBER) && hasTag(pair, K.BIGINT), 'two absent-capable BigInt operands retain their Number completion')
  is(tagOf(ctx.summary.resultOf('ownArrayMethod')), K.ANY, 'an own array method is not classified by its builtin-looking name')
})

test('summary: join is a lattice join, so the fixpoint terminates', () => {
  // Every element and its nullable form; ANY absorbs the bit (the flagship
  // oscillated between ANY and nullable ANY for 64 rounds and stopped short).
  const base = [K.NONE, kind(K.NUMBER), kind(K.STRING), kind(K.NULLISH), kind(K.OBJECT, 1), kind(K.OBJECT, 2), kind(K.OBJECT, UNKNOWN), kind(K.ARRAY, 0), kind(K.CLOSURE, 3), kind(K.ANY), ...[6, 7, 14, 23, UNKNOWN].map(aux => kind(K.TYPED, aux))]
  const all = [...base, ...base.map(orNull)]
  for (const a of all) for (const b of all) {
    const j = join(a, b)
    is(join(b, a), j, 'commutative')
    is(join(a, j), j, 'absorbing: the join is above its operands')
    is(join(j, b), j)
    for (const c of all) is(join(join(a, b), c), join(a, join(b, c)), 'associative')
  }
  is(join(kind(K.ANY), kind(K.NULLISH)), kind(K.ANY), 'ANY absorbs nullish')
  is(join(orNull(K.NONE), kind(K.NUMBER)), orNull(kind(K.NUMBER)), 'nullable bottom joins as nullish')
  is(join(kind(K.OBJECT, 1), orNull(kind(K.OBJECT, 2))), orNull(kind(K.OBJECT, UNKNOWN)), 'two shapes join to the tag')
})

test('summary: two closures joined are a set; a call through the join calls each member', () => {
  // A dispatch table's members are called through the table: each binds the arguments.
  summarize(`const tbl = [(x) => x.length, (x) => x * 2]
    const T = { a: (s) => s.length, b: (s) => s + '!' }
    const g = (k) => T[k]('abc')
    export const f = (i, v) => tbl[i & 1](v) + g('a')`)
  const members = []
  for (const [fn, recv, key] of [['f', 'tbl', ['&', binding('f', 'i'), [null, 1]]], ['g', 'T', binding('g', 'k')]]) {
    const id = ctx.summary.at(fn).calleeOf(['()', ['[]', recv, key], null])
    ok(id !== null, `${recv} resolves its callable members`)
    const ids = ctx.summary.closureMembers(id)
    is(ids.length, 2, `${recv} joins both source closures`)
    members.push(...ids)
  }
  is(new Set(members).size, 4, 'the two tables retain four distinct source closures')
  for (const id of members) ok(!ctx.summary.escaped.has(id), `closure ${id} is called through the table, not escaped`)
  is(tagOf(ctx.summary.resultOf('g')), K.ANY, 'a computed key on a known shape reads one of its slots: the call is the join of the members\' results (a number, a string), and may miss')
  is(jz(`const T = { a: (s) => s.length, b: (s) => s + '!' }
    export const g = (k) => T[k]('abc')`).exports.g('b'), 'abc!')
  is(jz(`const tbl = [(x) => x.length, (x) => x * 2]
    export const f = (i, v) => tbl[i & 1](v)`).exports.f(0, 'abc'), 3)
})

test('summary: dynamic literals analyze callbacks after spreads and computed keys', () => {
  for (const first of ['...base', '[key]: 1']) {
    const src = `const base = {}; const key = 'x'
      const table = { ${first}, f(ctor) {
        let name = ctor
        while (Array.isArray(name) && name[0] === '()' && name.length === 2) name = name[1]
        if (name === 'ok') name = 'yes'
        return JSON.stringify(name)
      } }
      export const probe = () => table.f(['()', 'ok'])`
    const expected = oracle(src).probe()
    for (const optimize of levels(0, 2, 3))
      is(jz(src, { optimize }).exports.probe(), expected, `${first}, O${optimize}`)
  }
})

test('summary: closure unions preserve overlapping, subset and reversed dispatch tables', () => {
  for (const [left, right] of [
    ['[named, a, b]', '[b, other]'], ['[named, a, b]', '[b, named]'],
    ['[b, named]', '[named, a, b]'], ['[named, named]', '[a, b]'],
    ['[]', '[named]'],
  ]) {
    const src = `function named(x) { return x + 5 }
      function other(x) { return x - 7 }
      export function f(which, i, offset) {
        const a = x => x + offset, b = x => x * offset
        const left = ${left}, right = ${right}, table = which ? left : right
        if (!table.length) return 0
        try { return table[i](3) } catch (e) { return e.name }
      }`
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports.f, want = oracle(src).f
      for (const [which, offset] of [[0, 2], [0, 2], [1, -3], [0, 7], [1, 2]])
        for (const i of [-1, 0, 1, 2, 3])
          is(got(which, i, offset), want(which, i, offset), `${left} / ${right}, O${optimize}: ${which}, ${i}, ${offset}`)
    }
  }
})

test('summary: stores join into the slot; a differing store or a computed write poisons it', () => {
  summarize(`const mk = () => ({ a: new Float32Array(4), b: new Float32Array(4), c: 1 })
    export const f = (k) => { const o = mk(); o.a = new Float32Array(8); o.b = new Float64Array(8); o[k] = 2; return o.a[0] + o.b[0] + o.c }`)
  const sid = sidOf(['a', 'b', 'c'])
  is(ctx.summary.fieldTypedCtor(sid, 'a'), null, 'a computed-key write poisons every slot of the schema')
  summarize(`const mk = () => ({ a: new Float32Array(4), b: new Float32Array(4) })
    export const f = () => { const o = mk(); o.a = new Float32Array(8); o.b = new Float64Array(8); return o.a[0] + o.b[0] }`)
  const s2 = sidOf(['a', 'b'])
  is(ctx.summary.fieldTypedCtor(s2, 'a'), 'new.Float32Array', 'a store of the same kind keeps the slot typed')
  is(ctx.summary.fieldTypedCtor(s2, 'b'), null, 'a store of another element type does not')
  is(tagOf(ctx.summary.fieldKind(s2, 'b')), K.TYPED, 'still a typed array, of unknown element')
})

test('summary: internal aliases retain identity; unknown calls and Object.assign lose what they touch', () => {
  summarize(`const g = (o) => o.a
    const h = (o) => o.a
    const mk = () => ({ a: 1 })
    export const f = (arr) => { const o = mk(); const fn = g; Object.assign(o, { a: 'x' }); return fn(o) + h(o) + arr.map(h).length }`)
  is(tagOf(kindOf('f', 'o')), K.OBJECT, 'the local keeps its shape')
  is(ctx.summary.fieldVal(sidOf(['a']), 'a'), null, 'Object.assign may store any kind into the object')
  ok(!ctx.summary.escaped.has('g'), 'a local function alias stays internal')
  ok(ctx.summary.escaped.has('h'), 'an unknown receiver may retain its callback')
})

test('summary: definite initialization excludes the declared undefined; a later read of an unassigned field keeps it', () => {
  summarize(`const mk = (n) => { let self = { buf: undefined, tail: undefined }; self.buf = new Float32Array(n); return self }
    export const f = (n) => { const o = mk(n); o.tail = new Float32Array(1); return o.buf[0] + o.tail[0] }`)
  const sid = sidOf(['buf', 'tail'])
  is(ctx.summary.fieldTypedCtor(sid, 'buf'), 'new.Float32Array', 'assigned before the object is used')
  is(ctx.summary.fieldTypedCtor(sid, 'tail'), null, 'assigned only after the object escaped the factory: nullable')
  ok(isNullable(ctx.summary.fieldKind(sid, 'tail')))
})

test('summary: delete, a host import, for-of, a binding read before its assignment', () => {
  summarize(`const mk = () => ({ a: new Float32Array(2), b: 1 })
    export const f = (n, k) => { const o = mk(); delete o[k]; const t = new Float32Array(n); let s = 0; for (const x of t) s += x; for (const x of [1, 2]) s += x; return s + g(o) }
    const g = (o) => later(o.b) + later(3)
    const later = (v) => v * two
    const two = 2`)
  const sid = sidOf(['a', 'b'])
  is(ctx.summary.fieldTypedCtor(sid, 'a'), null, 'a computed-key delete may remove any slot')
  is(ctx.summary.fieldVal(sid, 'b'), null)
  is(tagOf(kindOf('f', 'x')), K.NUMBER, 'for-of over a typed array and a number array binds a number')
  // ECMAScript: a deleted property reads as undefined (a computed-key delete
  // may remove any slot), so the slot's number gains absence, not every kind.
  is(tagOf(kindOf('later', 'v')), K.NUMBER, 'the deleted-from slot reaches later as its number, joined with the literal')
  ok(isNullable(kindOf('later', 'v')), 'and as possibly absent, since the delete may have removed it')
  is(tagOf(kindOf('g', 'o')), K.OBJECT, 'a function declared after its caller binds through the fixpoint')
  is(tagOf(ctx.summary.resultOf('later')), K.NUMBER)
  compileInProcess(`import { log } from 'host'\nconst mk = () => ({ a: new Float32Array(2) })\nexport const f = () => { const o = mk(); log(o); return o.a[0] }`,
    { imports: { host: { log: { params: 1 } } } })
  is(ctx.summary.fieldTypedCtor(sidOf(['a']), 'a'), 'new.Float32Array', 'an object passed to a host import keeps its field kinds (the boundary is a contract)')
})

test('summary: array cells join every store; two arrays joined share one cell', () => {
  summarize(`const mk = () => ({ v: 1 })
    const fill = (a, v) => { a[0] = v }
    export const f = (k) => { const arr = [mk()]; arr.push({ v: 2 }); const o = arr[0], q = arr[2]; const two = k ? [1] : ['s']; const nums = [1]; const strs = ['a']; fill(nums, 2); fill(strs, 'b'); const n = nums[0]; return o.v + (q ? q.v : 0) + two.length + (k ? two[0] : n) }`)
  is(tagOf(kindOf('f', 'o')), K.OBJECT, 'a push of the same shape keeps the element shape')
  // (the literal and the push are the function's build, two elements: summary `steady`)
  ok(!isNullable(kindOf('f', 'o')), 'an element inside what the function built is there'); ok(isNullable(kindOf('f', 'q')), 'one past it may be out of range')
  ok(paramOf(kindOf('f', 'two')) !== UNKNOWN, 'two arrays joined name one cell'); is(tagOf(ctx.summary.at('f').kindOfExpr(['[]', 'two', 0])), K.ANY, 'whose elements are the join')
  is(tagOf(kindOf('f', 'n')), K.ANY, 'a store through a parameter both arrays flow into reaches both')
  is(tagOf(join(kind(K.NUMBER), kind(K.BOOL))), K.ANY, 'two tags read as ANY through the one-tag API'); ok(hasTag(join(kind(K.NUMBER), kind(K.BOOL)), K.BOOL) && !hasTag(join(kind(K.NUMBER), kind(K.BOOL)), K.STRING), 'and keep their set')
})

// Every construction of an array owns a cell, like a literal: the constructors,
// `Array.of`, `Array.from`, a string's `split`, an array's `concat` and `splice`,
// `JSON.parse` of a string the program holds.
test('summary: array constructions own cells; concat, splice, split, JSON.parse and Array(n) holes', () => {
  const elemOf = (fn, bare) => ctx.summary.at(fn).elemKindOf(binding(fn, bare))
  summarize(`const S = '[3,4]'
    export const f = (k) => {
      const holes = Array(3); holes[0] = 1
      const empty = Array(); const pair = Array(1, 2); const one = Array('x')
      const of = Array.of(1, 2); const chars = Array.from('xy'); const copy = Array.from([1, 2]); const made = Array.from({ length: 2 }, (_, i) => i)
      const parts = 'x,y'.split(','); parts.unshift(1)
      const nums = [1, 2]; const both = nums.concat(['y'])
      const spliced = [1, 2]; const removed = spliced.splice(1, 0, 'y')
      const json = JSON.parse('[1,2]'); json.push('y')
      const rows = JSON.parse('[[1,2],[3]]'); const row = rows[0]
      const named = JSON.parse(S); const bools = JSON.parse('[true]')
      const grown = [1, 2]; grown.length = 4
      return [holes[k], empty[k], pair[k], one[k], of[k], chars[k], copy[k], made[k], parts[k], both[k], removed[k], json[k], row[k], named[k], bools[k], grown[k]]
    }`)
  is(tagOf(elemOf('f', 'holes')), K.NUMBER, 'Array(n) filled by index holds numbers'); ok(hasTag(elemOf('f', 'holes'), K.ABSENT), 'and holes: an unwritten slot reads undefined')
  is(tagOf(elemOf('f', 'empty')), K.NONE, 'Array() is empty')
  is(tagOf(elemOf('f', 'pair')), K.NUMBER, 'Array(a, b) holds its arguments'); ok(!hasTag(elemOf('f', 'pair'), K.ABSENT))
  is(tagOf(elemOf('f', 'one')), K.STRING, 'Array(x) of no number holds x')
  is(tagOf(elemOf('f', 'of')), K.NUMBER, 'Array.of holds its arguments')
  is(tagOf(elemOf('f', 'chars')), K.STRING, 'Array.from of a string holds its characters')
  is(tagOf(elemOf('f', 'copy')), K.NUMBER, 'Array.from of an array holds its elements')
  is(tagOf(elemOf('f', 'made')), K.NUMBER, 'Array.from with a callback holds what the callback makes')
  is(tagOf(elemOf('f', 'parts')), K.ANY, 'split holds strings; an unshift joins the number'); ok(hasTag(elemOf('f', 'parts'), K.STRING) && hasTag(elemOf('f', 'parts'), K.NUMBER))
  is(tagOf(elemOf('f', 'nums')), K.NUMBER, 'concat leaves the receiver alone')
  is(tagOf(elemOf('f', 'both')), K.ANY, 'and its result joins the arguments\' elements'); ok(hasTag(elemOf('f', 'both'), K.STRING))
  is(tagOf(elemOf('f', 'spliced')), K.ANY, 'splice stores its items into the receiver')
  is(tagOf(elemOf('f', 'removed')), K.ANY, 'and returns the receiver\'s elements')
  is(tagOf(elemOf('f', 'json')), K.ANY, 'a JSON array is a cell: the push joins'); ok(hasTag(elemOf('f', 'json'), K.NUMBER) && hasTag(elemOf('f', 'json'), K.STRING))
  is(tagOf(elemOf('f', 'row')), K.NUMBER, 'a nested JSON array has its own cell')
  is(tagOf(elemOf('f', 'named')), K.NUMBER, 'a module const string parses too')
  is(tagOf(elemOf('f', 'bools')), K.BOOL, 'a JSON boolean is a boolean')
  ok(hasTag(elemOf('f', 'grown'), K.ABSENT), 'a length store extends with holes')
  // `Array(x)` sizes by a number and holds anything else: the argument is no evidence for the demand pass.
  const filled = `export const f = (n) => { const a = Array(n); for (let i = 0; i < n; i++) a[i] = i; return a[0] }`
  summarize(filled)
  is(tagOf(kindOf('f', 'n')), K.NUMBER, 'a compared parameter that also sizes an array is demanded')
  is(tagOf(elemOf('f', 'a')), K.NUMBER, 'so Array(n) holds numbers, not an element of any kind')
  // The loop after the construction stores every index from 0 before any read:
  // the construction raises no hole of its own (summary/index.js filledSites,
  // marked as the statement list looks at the statement after the
  // declaration), and each store lands at the length (appendReceivers). From
  // level 2 the plan's array split (plan/loops.js trySplitArrayFor) puts the
  // main loop's bound `const b = min(⌈n⌉, a.length)`, the main loop from 0
  // under b and its tail from b under n where the loop stood, which store the
  // indexes the loop as written does, and the summary reads them so: no level
  // leaves a hole. A read past the length (`a[0]` of `Array(0)`) misses by the
  // length, never by the hole: f(0) answers undefined at every level.
  ok(!hasTag(elemOf('f', 'a'), K.ABSENT), `Array(n) a covering loop fills holds no hole at level ${OPT_LEVEL}`)
  for (const level of [0, 1, 2, 3]) {
    compileInProcess(filled, { optimize: { level, sourceInline: false, inlineFns: false, laneRecords: false, valKindClones: false, splitByClosureArgs: false, splitHostWorld: false, aliases: false } })
    ok(!hasTag(elemOf('f', 'a'), K.ABSENT), `Array(n) a covering loop fills holds no hole at level ${level}, split or not`)
  }
  for (const optimize of levels(0, 1, 2, 3)) {
    const host = oracle(filled), wasm = jz(filled, { optimize }).exports
    for (const n of [0, 1, 3]) is(wasm.f(n), host.f(n), `f(${n}) at ${optimize}`)
  }
  summarize(`export const f = (n) => Array(n).length`)
  is(tagOf(kindOf('f', 'n')), K.ANY, 'a parameter read only there stays ANY: the host may pass an element')
  // A method that reads the receiver leaves its cell alone: a reduce binds its
  // callback, a copy owns a fresh cell; a spread reads its source's elements,
  // and a parameter from a spread argument on takes any element, a later
  // argument or nothing.
  summarize(`const g = (u, v) => v
    export const f = (k) => {
      const nums = [1, 2]; const sum = nums.reduce((p, x) => p + x, 0)
      const rev = nums.toReversed(); const srt = nums.toSorted((x, y) => x - y); const wth = nums.with(0, 's'); const flat = [[1], [2]].flat(); const spl = nums.toSpliced(0, 1, 's')
      const lit = [...nums, 9]; const pushed = []; pushed.push(...nums)
      const tagged = [1, 2]; Object.assign(tagged, { name: 's' }); const indexed = [1, 2]; Object.assign(indexed, { 0: 's' })
      const last = g(...nums)
      return [nums[k], rev[k], srt[k], wth[k], flat[k], spl[k], lit[k], pushed[k], tagged[k], indexed[k], sum + last]
    }`)
  is(tagOf(elemOf('f', 'nums')), K.NUMBER, 'reduce, the copies, the spreads and Object.assign leave the receiver\'s cell alone')
  is(tagOf(kindOf('f', 'sum')), K.NUMBER, 'reduce binds its callback and joins the accumulator')
  is(tagOf(elemOf('f', 'rev')), K.NUMBER, 'toReversed copies the elements'); is(tagOf(elemOf('f', 'srt')), K.NUMBER, 'toSorted too')
  is(tagOf(elemOf('f', 'wth')), K.ANY, 'with joins the value'); is(tagOf(elemOf('f', 'flat')), K.NUMBER, 'flat holds the elements\' elements'); is(tagOf(elemOf('f', 'spl')), K.ANY, 'toSpliced joins the items')
  is(tagOf(elemOf('f', 'lit')), K.NUMBER, 'a spread into a literal reads the source\'s elements'); is(tagOf(elemOf('f', 'pushed')), K.NUMBER, 'a spread push too')
  is(tagOf(elemOf('f', 'tagged')), K.NUMBER, 'Object.assign of a named property is no element'); is(tagOf(elemOf('f', 'indexed')), K.ANY, 'of an index-named one is')
  is(tagOf(kindOf('g', 'v')), K.NUMBER, 'a parameter after a spread argument takes the elements'); ok(hasTag(kindOf('g', 'v'), K.NULLISH), 'or nothing')
})

test('summary: iterator protocols preserve values from distinct providers and generators', () => {
  const src = `class Rows {
      constructor(items) { this.items=items }
      [Symbol.iterator]() { return this.items[Symbol.iterator]() }
    }
    function* numbers(n) { yield {v:n}; yield {v:n+1} }
    function* words(s) { yield {v:s}; yield {v:s+'!'} }
    function* flags() { yield {v:true}; yield {v:false} }
    function* bigs() { yield {v:9221823924482867200n}; yield {v:-2n} }
    export function f(n) {
      const a=new Rows([{v:n},{v:n+2}]), b=new Rows([{v:'x'},{v:'y'}])
      const nums=[...a], text=Array.from(b)
      const generated=[...numbers(n)], labels=[...words('z')], booleans=[...flags()], bigints=[...bigs()]
      nums[0].v+=3
      return [nums[0].v,nums[1].v,text[0].v,text[1].v,generated[0].v,generated[1].v,labels[0].v,labels[1].v,booleans[0].v,booleans[1].v,bigints[0].v,bigints[1].v]
    }`
  for (const optimize of levels(0,1,2,3,'size')) {
    const {f}=jz(src,{optimize}).exports, reference=oracle(src)
    for(const n of [2,-3,11,2]) is(f(n),reference.f(n),`independent iterator values, O${optimize}`)
  }
})

test('summary codegen: scalar allocation helpers preserve local and retained receivers', () => {
  for (const result of ['', 'return n * 2', 'return n > 0']) {
    const src = `let held = {buf: null}
      const init = (o, n) => { o.buf = new Float64Array([n, n + 1]); ${result} }
      export const local = n => { const o={buf:null}; const r=init(o,n); return [o.buf[1],r] }
      export const keep = n => init(held,n)
      export const read = () => held.buf[1]
      export const churn = n => new Float64Array(n).length`
    for (const optimize of levels(0,1,2,3,'size')) {
      const actual = jz(src,{optimize}).exports, reference = oracle(src)
      for (const n of [3,-2,11]) {
        is(actual.local(n),reference.local(n),`local receiver, ${result}, O${optimize}`)
        is(actual.keep(n),reference.keep(n),`retained receiver, ${result}, O${optimize}`)
        actual.churn(256)
        is(actual.read(),reference.read(),'the stored buffer survives later allocation')
      }
    }
  }
})

test('summary codegen: a typed field read through a parameter, a factory, a class, a method closure lowers to typed storage', () => {
  if (onKernel()) return
  const shapes = {
    param: `const proc = (o) => { const b = o.buf, g = o.gain; for (let i = 0; i < b.length; i++) b[i] = b[i] * g; return b[0] }
      export const run = (n) => { const o = { buf: new Float32Array(n), gain: 0.5 }; o.buf[0] = 2; proc(o); return proc(o) }`,
    factory: `const mk = (n, gain) => ({ buf: new Float32Array(n), gain })
      const proc = (o) => { const b = o.buf, g = o.gain; for (let i = 0; i < b.length; i++) b[i] = b[i] * g; return b[0] }
      export const run = (n) => { const o = mk(n, 0.5); o.buf[0] = 2; proc(o); return proc(o) }`,
    class: `export class Gain { constructor(n, gain) { this.buf = new Float32Array(n); this.gain = gain }
      process() { const b = this.buf, g = this.gain; for (let i = 0; i < b.length; i++) b[i] = b[i] * g; return b[0] } }
      export const run = (n) => { const g = new Gain(n, 0.5); g.buf[0] = 2; g.process(); return g.process() }`,
  }
  for (const [name, src] of Object.entries(shapes)) {
    const wat = compile(src, { wat: true, optimize: { level: 2, watr: false } })
    // The loop that stores into the buffer: raw f32 storage, no runtime dispatch on the element.
    const at = wat.indexOf('f32.store')
    ok(at > 0, `${name}: the loop stores f32`)
    const loop = wat.slice(wat.lastIndexOf('(loop', at), at)
    // The factory shape still versions its loop on the receiver's runtime kind: the
    // parameter's representation follows the summary in the next slice.
    if (name !== 'factory') ok(!/__typed_idx|__typed_set_idx|__dyn_get|__arr_typed/.test(loop), `${name}: no element dispatch in the loop`)
    is(jz(src).exports.run(64), 0.5, `${name}: 2 * 0.5 * 0.5`)
  }
})

test('summary codegen: a method called through an array of instances, an exported constructor parameter stored to a numeric slot', () => {
  if (onKernel()) return
  const src = `class Gain {
      constructor(n, gain) { this.buf = new Float64Array(n); this.gain = gain }
      process(input) { const b = this.buf, g = this.gain; for (let i = 0; i < b.length; i++) b[i] = input[i] * g; return b }
    }
    const mkChain = (n, count) => { const nodes = []; for (let k = 0; k < count; k++) nodes.push(new Gain(n, 0.5 + k)); return nodes }
    const render = (input, nodes) => { let x = input; for (let k = 0; k < nodes.length; k++) x = nodes[k].process(x); return x }
    export const run = (n) => { const input = new Float64Array(n); input[1] = 2; return render(input, mkChain(n, 3))[1] }`
  // level 2: below it the method's dispatcher, dead here, is not shaken
  if (OPT_LEVEL === 2) ok(!/__dyn_get|__hash|__to_str/.test(compile(src, { wat: true })), 'the method comes from the element\'s schema slot, the method parameter is a typed array')
  const { exports: api, memory } = jz(src)
  is(api.run(4), 2 * 0.5 * 1.5 * 2.5)
  // Nullish receiver checks retain the private error signal: 3060 → 3132 B. A
  // control build omitting only those checks restores 3060; keep the same slack.
  // The `jz:brand` custom section names the class for interop: 3184 → 3235 B. The
  // unknown constructor argument's array arm converts each element (a nullish or
  // boolean atom to its number, any other box NaN): 3235 → 3332 B. Escape tracking
  // adds 210 B against 6f069d30 (3328 → 3538 B), and frees the complete call frame:
  // 100 calls retained 33600 B before, zero now. Preserve the existing 40 B slack;
  // benchmark size caps are independent.
  if (OPT_LEVEL === 2) {
    const mark = memory.used
    for (let i = 0; i < 100; i++) is(api.run(4), 3.75)
    is(memory.used, mark, 'temporary chains leave no retained allocation')
    ok(compile(src).length < 3578, `the typed tier's size class (${compile(src).length} B)`)
  }
  // An exported class: its constructor parameter is read only through a slot
  // every read of which multiplies, so the f64 boundary is the coercion.
  const cls = `export class Gain { constructor(n, gain) { this.buf = new Float32Array(n); this.gain = gain }
      process() { const b = this.buf, g = this.gain; for (let i = 0; i < b.length; i++) b[i] = b[i] * g; return b[0] } }
    export const run = (n, gain) => { const g = new Gain(n, gain); g.buf[0] = 2; g.process(); return g.process() }`
  if (OPT_LEVEL === 2) ok(!/__to_str/.test(compile(cls, { wat: true })), 'no string machinery: the gain slot is read only as a number')
  is(jz(cls).exports.run(8, 0.5), 0.5)
  // The speed tier splices the constructor into `run`, so the instance literal has
  // a site there beside the one in the constructor nothing calls any more: the
  // slot of that dead site is never read, and is no evidence against the demand.
  is(jz(cls).exports.run(8, '0.5'), 0.5, 'the host string converts at the boundary')
  // The same required receiver check adds 72 B to the exported-class case. The host
  // constructs the exported class (`jz:class`): `process` is an export of its own too,
  // so it stays a function where `run` inlined it: 2325 → 2603 B.
  if (OPT_LEVEL === 2) ok(compile(cls).length < 2730, `bytes: ${compile(cls).length}`)
})

test('summary: a module global is the join of every store; the declaration\'s claim yields', () => {
  // The declaration says number, a function stores a string: `g + 1` concatenates as JS does.
  const m = jz(`let g = 1; export let f = () => { g = 'abc'; return g.length }; export let h = () => g + 1`)
  is(m.exports.h(), 2); is(m.exports.f(), 3); is(m.exports.h(), 'abc1')
  // A `let` assigned a typed array in an initializer is typed, nullable until then; a const
  // bound to a factory's record has its schema; an exported `let` keeps its kind.
  const src = `let mem, W = 0; const P = mk(4); export let n = 0
    const mk = (k) => ({ x: new Float32Array(k), y: k })
    export const init = (w) => { W = w; mem = new Float64Array(W * 2) }
    export const at = (i) => mem[i] + P.x[0] + P.y + n`
  compileInProcess(src)
  is(ctx.scope.globalTypedElem.get('mem'), 'new.Float64Array'); ok(ctx.scope.globalReps.get('mem').nullable)
  is(ctx.scope.globalValTypes.get('W'), 'number', 'a host parameter every read of which converts is a number')
  is(ctx.summary.sidOf('P'), ctx.schema.list.findIndex(s => s.join() === 'x,y'))
  is(ctx.scope.globalValTypes.get('n'), 'number')
  const m2 = jz(src); m2.exports.init(3); is(m2.exports.at(0), 4)
})

test('summary: a numeric-compatible parameter arrives as a number (README.md#experimental-abi)', () => {
  // `row += W` is a `+` operand, `xi < W` a compare against a number: W is a number and so is `w`.
  const src = `let W = 0, H = 0; export let resize = (w, h) => { W = w; H = h }
    export let area = () => { let row = 0, y = 0; while (y < H) { let x = 0; while (x < W) x++; row += W; y++ } return row }`
  compileInProcess(src); is(ctx.scope.globalValTypes.get('W'), 'number')
  if (OPT_LEVEL === 2) ok(!/__to_str|__str_concat/.test(compile(src, { wat: true })), 'no string machinery')
  const m = jz(src); m.exports.resize(3, 4); is(m.exports.area(), 12)
  // A typed array's size: ToIndex of a number; a negative or heap-sized count is a RangeError
  // (23.2.5.1.1 AllocateTypedArray, 25.1.3.1 CreateByteDataBlock), on both the boxed path
  // (a parameter read only there copies an array) and the numeric one.
  const m2 = jz(`export let f = (n) => { let a = new Float64Array(n); return a.length }`)
  is(m2.exports.f(4), 4); is(m2.exports.f(2.5), 2, 'ToIndex truncates'); is(m2.exports.f(NaN), 0)
  let err; try { m2.exports.f(-1) } catch (e) { err = e }
  ok(err instanceof RangeError, 'a negative size is a RangeError')
  err = null; try { m2.exports.f(2 ** 34) } catch (e) { err = e }
  ok(err instanceof RangeError, 'a size past the heap is a RangeError')
  is(m2.exports.f(new Uint8Array([1, 2, 3])), 3, 'an array copies')
  const m3 = jz(`export let f = (n) => { let a = new Float64Array(n * 1); return a.length }`)
  is(m3.exports.f(2.5), 2)
  err = null; try { m3.exports.f(2 ** 29) } catch (e) { err = e }
  ok(err instanceof RangeError, 'the numeric path too (before: a wrapped byte count, length 0)')
})

test('summary: an equality of two numbers proves both of its sides', () => {
  // `b` arrives as a number, every read of it standing under the test. Held as one from a solve's start it was proven no
  // more, `a` alone was, and the entry was lost again (armed, summary/invariants.js assertEntries throws).
  const { f } = jz('export let f = (a, b) => { a = 0; let v = 1; if (a === b) v = b; return v }').exports
  for (const [b, want] of [[0, 0], [-0, -0], [3, 1], [NaN, 1]]) is(f(1, b), want)
})

test('summary: a parameter read before its reassignment has its incoming kind', () => {
  // subscript's parse: `cur = s` precedes `s = expr()`, so `cur` is the argument's string.
  const src = `let cur = ''; const parse = (s) => (cur = s, s = [1, 2], s.length); export const f = () => parse('abc') + cur.length`
  summarize(src)
  is(ctx.scope.globalValTypes.get('cur'), 'string')
  is(tagOf(kindOf('parse', 's')), K.STRING, 'the parameter is the string: the sequence declares its reassignment apart (prepare/split-bindings.js)')
  is(jz(src).exports.f(), 5, 'the optimized call preserves the incoming string before reassignment')
  // A loop that assigns the parameter, and a closure that does, end the region.
  const loop = jz(`const h = (p) => { let a = p; for (let i = 0; i < 2; i++) { a = a + p; p = 'x' } return a }; export const f = () => h(1)`)
  is(loop.exports.f(), '2x')
  const clos = jz(`export const f = (p) => { const g = () => { p = 5 }; g(); return p * 2 }`)
  is(clos.exports.f(1), 10)
})

test('summary: flow facts unwind across branches and reset across functions', () => {
  const src = `
    const first = (x, flag) => {
      if (typeof x === 'string') {
        if (flag) x = x.length;
        else x = x + '!';
      } else x = x + 2;
      return x;
    };
    const second = (x) => { x = String(x); return x.length };
    export const run = (flag) => [first('abc', flag), first(5, flag), second(12)];
  `
  const f = jz(src).exports.run
  is(f(0), ['abc!', 7, 2])
  is(f(1), [3, 7, 2])
  is(f(0), ['abc!', 7, 2], 'a later call retains neither branch refinement nor assignment fact')
})

test('summary: a binding is keyed by its function; a specialized variant has its own kinds', () => {
  // (the split of typed constructors alone, where a function has no copy for each kind of array, test/array-kinds.js)
  compileInProcess(`const sum = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }
    export const f = () => sum(new Float32Array(4)) + sum(new Float64Array(4))`, { optimize: { level: OPT_LEVEL, splitArrayKinds: false } })
  const variants = ctx.funcs.list.filter(fn => fn.name.startsWith('sum$'))
  is(variants.length, 2, 'the bimorphic typed split made two variants')
  const ctors = variants.map(fn => ctx.summary.at(fn.sig).typedCtorOf(fn.sig.params[0].name)).sort()
  is(ctors.join(), 'new.Float32Array,new.Float64Array', 'each variant\'s parameter has its own constructor, though the name is shared')
  is(ctx.summary.at(null).typedCtorOf(variants[0].sig.params[0].name), null, 'a reader naming no scope sees the join over the variants')
  is(ctx.summary.at(variants[0].name).kindOf('nosuch'), K.NONE)
})

test('summary: the parameter records take their value kinds from the summary (narrow/index.js seedParamKinds)', () => {
  if (onKernel()) return   // kernel: compile routes through the kernel, which never returns `inspect`
  // A parameter's record: the kind's value, schema, constructor and element facts, the tag set, the nullish tags.
  const src = `const mk = () => ({ v: 1 })
    const takes = (o, t, rows, mixed, maybe, arr) => o.v + t[0] + rows[0].v + (mixed === true ? 1 : 0) + (maybe == null ? 0 : maybe.v) + arr.length
    export const run = (k) => { const rows = [mk(), mk()]; return takes(mk(), new Float32Array(2), rows, k ? 1 : true, k ? mk() : null, [1, 2]) + takes(mk(), new Float32Array(1), rows, 0, mk(), [3]) }`
  const insp = compileInProcess(src, { wat: true, inspect: true, optimize: { level: OPT_LEVEL, sourceInline: false, inlineFns: false } }).inspect
  const P = insp.functions.takes.callerReps, sid = sidOf(['v'])
  is(P[0].val, 'object'); is(P[0].schemaId, sid)
  is(P[1].val, 'typed'); is(P[1].typedCtor, 'new.Float32Array')
  is(P[2].val, 'array'); is(P[2].arrayElemSchema, sid, 'the element schema, though an element read past the end would be absent')
  is(P[3]?.val, undefined, 'number and boolean join to no one kind')
  is(P[4]?.val, undefined, 'a null argument leaves the reads dynamic'); ok(P[4].nullable, 'and the nullish test live')
  is(P[5].val, 'array'); is(P[5].arrayElemValType, 'number')
  is(jz(src).exports.run(0), 9)
  // Nullish narrowing: a guard proves its name on the path it guards (`if (out) write(out)`,
  // `if (x == null) return`, `x && f(x)`), so the callee's parameter keeps the kind alone.
  const guarded = compileInProcess(`const write = (buf, x) => { buf.push(x); return buf }
    const relay = (buf, v, out) => { buf.push(v); if (out) write(out, v); return buf }
    const early = (o) => { if (o == null) return 0; return write(o, 1).length }
    const both = (o) => o && write(o, 2)
    export const main = () => { const a = [], b = []; relay(a, 1, b); relay(a, 2); return early(b) + early(null) + (both(a) ? 1 : 0) + (both(null) ? 1 : 0) }`,
    { wat: true, inspect: true, optimize: { level: OPT_LEVEL, sourceInline: false, inlineFns: false } }).inspect
  is(guarded.functions.write.callerReps[0].val, 'array', 'the parameter out is nullish from the short call, an array inside its guard')
  ok(!guarded.functions.write.callerReps[0].nullable)
  // A binding declared without a value is absent until assigned: the callee's nullish test stays live.
  const m = jz(`const f = (c) => { let x; if (c) x = 1; return x }
    const g = (v) => v == null ? -1 : v + 1
    export const run = (c) => g(f(c))`)
  is(m.exports.run(1), 2); is(m.exports.run(0), -1, 'the undefined of the untaken path reaches the callee')
  // The bundled modules' top-level statements are part of the program: a call from an init table binds the callee.
  const b = jz('import { T } from "./t.jz"; export let go = (k, n) => T[k ? "x2" : "x3"](n)',
    { modules: { './t.jz': 'export let hex = (v) => v.toString(16)\nexport const T = { x2: (x) => hex(BigInt(x) * 2n), x3: (x) => hex(BigInt(x) * 3n) }' }, memory: 64 })
  is(b.exports.go(1, 255), (510n).toString(16))
})

test('summary: the result kinds are the summary\'s (narrow/results.js seedResultKinds); a map\'s values, a typeof guard, a try that returns', () => {
  if (onKernel()) return   // kernel: compile routes through the kernel, which never returns `inspect`
  const src = `const cache = new Map()
    const mk = (n) => ({ tw: new Float64Array(n) })
    const plan = (n) => { let p = cache.get(n); if (p === undefined) { p = mk(n); cache.set(n, p) } return p }
    const sum = (tw, n) => { let s = 0; for (let i = 0; i < n; i++) s += tw[i]; return s }
    const norm = (v) => typeof v === 'bigint' ? v : BigInt(v)
    const caught = (x) => { try { if (x) throw new TypeError('t') ; return x > 0 } catch (e) { return e instanceof TypeError } }
    const first = (a) => a[0]
    export const run = (n) => sum(plan(n).tw, n) + Number(norm(2) + norm(3n)) + (caught(1) ? 1 : 0) + first([7])`
  const insp = compileInProcess(src, { wat: true, inspect: true, optimize: { level: OPT_LEVEL, sourceInline: false, inlineFns: false } }).inspect
  const F = insp.functions
  is(F.plan.valResult, 'object', 'a map\'s value cell: get reads what set stored (with the miss as presence)')
  is(F.sum.callerReps[0].typedCtor, 'new.Float64Array', 'the plan\'s field reaches the kernel typed')
  is(F.norm.valResult, 'bigint', 'the typeof guard proves the taken arm')
  is(F.caught.valResult, 'boolean', 'a try whose block and catch both return does not fall through')
  is(F.first.valResult, 'number'); ok(!F.first.valResultMayBeUndefined, 'the only caller supplies an immutable tuple with element zero present')
  is(jz(src).exports.run(4), 0 + 5 + 1 + 7)
})

test('summary: a literal is allocated as the runtime allocates it; emission reads a local\'s kind from the summary', () => {
  // module/object.js `{}`: a declared `{}` takes its binding's schema (`o.a = 1` merges `a` into it),
  // an empty `{}` declared into a computed-key binding with no schema is a HASH, an argument or a
  // spread literal is not a HASH for certain (the runtime builds an OBJECT with a dyn sidecar, or a
  // dictionary when a spread source's key set is unknown). Stores that follow the declaration
  // are its literal (jzify/bundler.js builtLiterals): `r` below is declared `{ a: 2, b: 3 }`.
  summarize(`const rd = (o) => o.kk
    export const f = (k, x) => {
      let s = {}, d = {}; d[k] = 1
      s.a = 2; s.b = 3
      let r = {}; r.a = 2; r.b = 3
      const w = rd({ ...(x && { kk: 4 }) })
      return d[k] + s.a + s.b + rd(r) + w + rd(((t) => (t[k] = 5, t))({}))
    }`)
  is(tagOf(kindOf('f', 'd')), K.HASH, 'an empty literal declared into a computed-key binding is a dictionary')
  is(tagOf(kindOf('f', 's')), K.HASH, 'a written empty literal without a materialized schema is a dictionary')
  is(tagOf(kindOf('f', 'r')), K.OBJECT, 'one whose stores follow its declaration is the literal of them, an object')
  ok(!isNullable(kindOf('rd', 'o')) && tagOf(kindOf('rd', 'o')) === K.ANY && hasTag(kindOf('rd', 'o'), K.OBJECT) && hasTag(kindOf('rd', 'o'), K.HASH), 'a spread literal or an argument literal is an object or a dictionary')
  for (const optimize of levels(false, 2)) is(jz(`export const f = (k, x) => { let o = {}; o.a = 1; o.b = 2; const t = { [k]: 3 }; return o.a + o.b + t[k] + (new Set([1]).length === undefined ? 10 : 0) }`, { optimize }).exports.f('z', 1), 16, `O${optimize || 0}: the literal reads through the summary's kind`)
})

test('summary: an absent tag joins a union without widening it; a callback drops its surplus arguments', () => {
  // (read once at a position only the run knows, the list stays a list)
  summarize(`export const f = () => { const a = [4611686018427387903n]; a[0]++; return a[0] + a[a.length - 1] }`)
  const held = ctx.summary.at('f').kindOfExpr(['[]', binding('f', 'a'), 0])
  ok(hasTag(held, K.BIGINT) && !hasTag(held, K.NUMBER) && !hasTag(held, K.ABSENT), 'inside the literal\'s count the element is there, and stays a BigInt')
  summarize(`export const f = (i) => { const a = [4611686018427387903n]; a[i]++; const b = [1n, 2n]; const m = b.map(x => x + 1n); return a[i] + m[i] }`)
  const v = ctx.summary.at('f')
  const read = v.kindOfExpr(['[]', binding('f', 'a'), binding('f', 'i')])
  ok(hasTag(read, K.NUMBER) && hasTag(read, K.BIGINT) && hasTag(read, K.ABSENT) && !hasTag(read, K.STRING), 'an element updated by ++ at an index that may miss reads as Number, BigInt or absent')
  is(tagOf(v.elemKindOf(binding('f', 'b'))), K.BIGINT, 'the receiver of map keeps its cell: the callback never sees the array it is not bound to')
  is(tagOf(v.elemKindOf(binding('f', 'm'))), K.BIGINT, 'and the mapped cell is the callback result')
})

// A parser's token or node, STRING|ARRAY: the join keeps the array's cell, a
// method on it answers kind by kind, and a walker's parameter holds the node.
test('summary: a primitive beside an array keeps the array\'s cell; a method on the union answers kind by kind', () => {
  summarize(`const tok = (i) => i % 3 ? 'ab' : ['a', ['b']]
  const walk = (node) => typeof node === 'string' ? node.length : node.length + walk(node[0])
  export const f = (i) => { const x = tok(i), t = x.slice(1), p = x.indexOf('a'); let s = 0; for (const k in { a: 1 }) s += k.length; return walk(x) + t.length + p + s }`)
  const x = kindOf('f', 'x'), t = kindOf('f', 't')
  ok(hasTag(x, K.STRING) && hasTag(x, K.ARRAY) && paramOf(x) !== UNKNOWN, 'the token-or-node keeps its cell')
  ok(hasTag(t, K.STRING) && hasTag(t, K.ARRAY) && paramOf(t) !== UNKNOWN && paramOf(t) !== paramOf(x), 'slice answers a string or an array of its own')
  is(tagOf(kindOf('f', 'p')), K.NUMBER, 'indexOf answers a number on either')
  is(tagOf(kindOf('f', 'k')), K.STRING, 'a for...in key is a string')
  const node = kindOf('walk', 'node')
  ok(hasTag(node, K.STRING) && hasTag(node, K.ARRAY) && paramOf(node) !== UNKNOWN, 'the walker\'s parameter is the node, an element of a node included')
  ok(!hasTag(node, K.OBJECT) && !hasTag(node, K.CLOSURE), 'and no other kind')
})

test('summary: a one-parameter arrow answers through its parameter name; a string method escapes its arguments', () => {
  summarize(`const up = (m) => m.toUpperCase()
    export const f = (k) => { const p = k ? v => BigInt(String(v)) : v => +v; const r = p('300'); return String(typeof r) + 'ab'.replace(/a/, up) }`)
  const f = ctx.funcs.list.find(f => f.name === 'f')
  const arrows = []; const walk = n => { if (Array.isArray(n)) { if (n[0] === '=>' && typeof n[1] === 'string') arrows.push(n); n.forEach(walk) } }; walk(f.body)
  for (const arrow of arrows) is(tagOf(ctx.summary.at(arrow[1]).kindOf(arrow[1])), K.STRING, 'the closure sees its argument through its parameter name')
  ok(ctx.summary.escaped.has('up'), 'a function handed to replace escapes: the summary does not model the call')
})



test('summary: named callable values share closure argument and result analysis', () => {
  const builder = `function put(n,a=[]){if(n===0)return a;a.push(n);return put(n-1,a)}`
  for (const use of ['put(n)', 'ops.put(n)', 'ops[key](n)']) {
    const src = `${builder} export function count(n,key){const ops={put};return [...${use}].length}`
    summarize(src)
    ok(!ctx.summary.escaped.has('put'), 'internal namespace does not escape its function')
    is(tagOf(ctx.summary.resultOf('put')), K.ARRAY, 'recursive default-array result survives a callable value')
    for (const level of levels(0, 2, 3)) {
      const { count } = jz(src, { optimize: { level, sourceInline: false } }).exports
      is(count(0, 'put'), 0)
      is(count(5, 'put'), 5)
    }
  }
  const mixed = `function twice(x){return x*2}
    export function result(n,key){const table={twice, plus:x=>x+3};return table[key](n)}`
  for (const level of levels(0, 2, 3)) {
    const { result } = jz(mixed, { optimize: { level, sourceInline: false } }).exports
    is(result(4, 'twice'), 8)
    is(result(4, 'plus'), 7)
  }
  summarize(`function identity(x){return x} export function get(){return {identity}}`)
  ok(ctx.summary.escaped.has('identity'), 'a host-visible namespace opens its callable parameters')
})

test('summary: joins that never read through a value keep its shapes', () => {
  // `must` only tests its argument: objects and booleans meet there without
  // losing the shapes.
  summarize(`const must = (c, m) => { if (!c) throw new Error(m) }
    const rest = (...args) => args[1]
    export const f = (n) => {
      const cfg = { list: [1, 2], name: 'a' }
      must(cfg, 'cfg'); must(n > 1, 'n')
      const got = rest(n, cfg)
      const s = new Set(); s.add({ k: n })
      let picked = null
      for (const o of s) picked = o
      const src = n > 2 ? { list: [1], name: 'a' } : { name: 'b', list: [2], z: 1 }
      const records = []
      records.push({ ...src, extra: 1 }); records.push({ list: [3], name: 'b' })
      const r = records[0]
      return cfg.list.length + got.list.length + picked.k + r.list.length
    }`)
  is(tagOf(kindOf('f', 'cfg')), K.OBJECT, 'the passive test keeps the literal shape')
  ok(paramOf(kindOf('f', 'cfg')) !== UNKNOWN, 'the shape stays named')
  is(tagOf(kindOf('f', 'got')), K.OBJECT, 'the rest tuple hands back the argument by position')
  ok(paramOf(kindOf('f', 'got')) !== UNKNOWN, 'with its shape')
  is(tagOf(kindOf('f', 'picked')), K.OBJECT, 'iterating a Set yields its elements')
  ok(hasTag(kindOf('f', 'r'), K.HASH) && hasTag(kindOf('f', 'r'), K.OBJECT), 'a dictionary joined with an object keeps both')
  is(jz(`const must = (c, m) => { if (!c) throw new Error(m) }
    export const f = (n) => { const cfg = { list: [1, 2], name: 'a' }; must(cfg, 'x'); must(n > 1, 'n'); return cfg.list.length + n }`).exports.f(5), 7)
})

test('summary: tuple positions keep nested records through literals, rest and collection entries', () => {
  for (const expression of [
    "['key', record][1]",
    "rest('key', record)[1]",
    "[...new Map([['key', record]])][0][1]",
    "[...new Map([['key', record]]).entries()][0][1]",
    "[...new Set(new Map([['key', record]]))][0][1]",
    "[...new Set([record]).entries()][0][1]",
  ]) {
    const src = `const rest = (...args) => args
      export const store = (o, k, v) => { o[k] = v }
      export const f = () => {
        const record = { sig: { params: [2] } }
        const got = ${expression}
        return got.sig.params[0]
      }`
    summarize(src)
    const sid = sidOf(['sig'])
    is(tagOf(ctx.summary.fieldKind(sid, 'sig')), K.OBJECT, expression)
    for (const level of levels(0, 2, 3)) is(jz(src, { optimize: level }).exports.f(), 2, `O${level}: ${expression}`)
  }
})

test('summary: tuples expose nested objects and callables to host effects', () => {
  summarize(`function identity(v) { return v }
    const state = ['key', { items: [1], call: identity }]
    export function get() { return state }
    export function read() { return state[1].items[0] }
    export function seed() { return identity(2) }`)
  ok(ctx.summary.hostSchema(sidOf(['items', 'call'])), 'a nested tuple record uses host-visible field storage')
  ok(ctx.summary.escaped.has('identity'), 'a tuple callable can receive host arguments')
  is(tagOf(ctx.summary.resultOf('read')), K.ANY, 'a retained nested array can be changed between calls')
})

test('summary: fresh numeric properties stay precise until an import or retained alias can write', () => {
  const fresh = `export function make(key){const a=[1,2];a[-1]='edge';const value=a[+key];return {a,value}}`
  const retained = `let held;export function make(){held=[1,2];return held}export function read(key){return held[+key]}`
  let saved
  for (const src of [fresh,fresh,retained,fresh]) {
    const summary=summarize(src)
    if(src===fresh) {
      const value=kindOf('make','value')
      is(hasTag(value,K.NUMBER),true,'fresh numeric keys retain their numeric elements')
      is(hasTag(value,K.STRING),true,'fresh numeric keys include named numeric properties')
      is(hasTag(value,K.ABSENT),true,'a missing numeric property remains absent')
      is(value,join(join(kind(K.NUMBER),kind(K.STRING)),kind(K.ABSENT)),'returning a fresh array does not poison its earlier reads')
      saved ??= summary
    } else is(tagOf(summary.resultOf('read')),K.ANY,'a retained host array admits later arbitrary writes')
    ok(tagOf(saved.resultOf('make'))===K.OBJECT,'later summaries preserve the earlier result reader')
  }
  compileInProcess(`import edit from 'host';export function read(key){const a=[1,2];edit(a);return a[+key]}`,
    {host:'js',optimize:{level:0,sourceInline:false},imports:{host:{default:()=>0}}})
  is(tagOf(ctx.summary.resultOf('read')),K.ANY,'an import may change numeric properties during the call')
})

test('summary: cyclic host graphs retain nested arrays and callables', () => {
  const src = `function identity(v) { return v }
    const state = { items: [1], call: identity, next: null }
    state.next = state
    export function get() { return state }
    export function read() { return state.next.items[0] }
    export function seed() { return identity(2) }`
  for (const code of ['', src, src, 'export function scalar() { return 1 }', src]) {
    summarize(code)
    if (code !== src) continue
    ok(ctx.summary.hostSchema(sidOf(['items', 'call', 'next'])), 'the cyclic record is host-visible')
    ok(ctx.summary.escaped.has('identity'), 'its callable accepts host arguments')
    is(tagOf(ctx.summary.resultOf('read')), K.ANY, 'its retained array admits host element writes')
  }
})

test('summary: a decided condition prunes its dead arm; a nullish receiver read throws', () => {
  // `x === undefined` on a binding that is never nullish walks only the live
  // arm, so a defaulted destructuring keeps the argument's shape.
  summarize(`const mk = (opts) => { const o = opts === undefined ? {} : opts; const sig = o.sig === undefined ? null : o.sig; return { current: sig } }
    export const f = () => { const frame = mk({ sig: { params: [1], results: [] } }); return frame.current.params.length }`)
  is(tagOf(kindOf('mk', 'o')), K.OBJECT, 'the never-undefined argument skips the {} default')
  ok(paramOf(kindOf('mk', 'o')) !== UNKNOWN, 'and keeps its shape')
  is(jz(`const mk = (opts) => { const o = opts === undefined ? {} : opts; const sig = o.sig === undefined ? null : o.sig; return { current: sig } }
    export const f = () => { const frame = mk({ sig: { params: [1], results: [] } }); return frame.current.params.length }`).exports.f(), 1)
})

test('summary: a destructuring reads through its source', () => {
  // An object pattern's names read the source's members, a default merges in
  // when the member may be undefined; an array pattern reads by position.
  const src = `const mk = (opts) => { const { sig = null, body = null, uniq = 0 } = opts; return { current: sig, body, uniq } }
    const rows = [[new Map([[1, 2]]), 'x'], [new Map(), 'y']]
    export const f = () => { const frame = mk({ sig: { params: [1, 2], results: [] } }); return frame.current.params.length + frame.uniq }
    export const g = () => { let n = 0; for (const [m, k] of rows) n += m.size + k.length; const [first, , third = 7] = [1, 2]; return n + first + third }`
  summarize(src)
  is(tagOf(kindOf('mk', 'sig')), K.OBJECT, 'a defaulted object-pattern name keeps the argument member shape')
  ok(!isNullable(kindOf('mk', 'sig')), 'and not the null default: the one caller passes the member')
  is(tagOf(kindOf('g', 'm')), K.MAP, 'a pattern over a row array reads the row position')
  is(tagOf(kindOf('g', 'k')), K.STRING, 'each position keeps its own kind')
  const js = oracle(src)
  for (const level of levels(0, 2)) { is(jz(src, { optimize: level }).exports.f(), js.f(), `O${level}: object pattern`); is(jz(src, { optimize: level }).exports.g(), js.g(), `O${level}: array pattern`) }
})

test('summary: a static string key is the literal key', () => {
  // `o[KEY]` with `const KEY = 'k'` is the slot access `o.k` compiles to: prepare
  // folds the key, so no dynamic read or store remains.
  const src = `const K = 'sig'
    export const f = (n) => { const o = { sig: 1, body: 2 }; const field = 'body'; o[field] = n; return o[K] + o[field] }`
  const wat = compile(src, { optimize: 1, wat: true })
  ok(!/__dyn_get|__hash_get/.test(typeof wat === 'string' ? wat : wat.wat ?? ''), 'no dynamic read for a const string key')
  is(jz(src).exports.f(5), oracle(src).f(5))
})

test('summary: a container hands out its members only by enumeration', () => {
  // A record stored as a map key or set member beside an unknown one keeps its
  // shape while the map is read by get/has; enumerating the keys loses it.
  const src = `const byRec = new Map(), seen = new Set()
    export const f = (k) => { const r = { sig: { params: [1] } }; byRec.set(k, 1); byRec.set(r, 2); seen.add(k); seen.add(r); return byRec.get(r) + (seen.has(r) ? r.sig.params.length : 0) }
    export const g = (k) => { const r = { tag: { params: [1] } }; const m = new Map([[k, 1], [r, 2]]); let n = 0; for (const key of m.keys()) n += key === r ? 1 : 0; return n + r.tag.params.length }`
  summarize(src)
  ok(!ctx.summary.opaqueSchema(sidOf(['sig'])), 'a key read only by get/has keeps its shape')
  ok(ctx.summary.opaqueSchema(sidOf(['tag'])), 'an enumerated key is lost')
  const js = oracle(src)
  for (const level of levels(0, 2)) { is(jz(src, { optimize: level }).exports.f('a'), js.f('a'), `O${level}: map key`); is(jz(src, { optimize: level }).exports.g('a'), js.g('a'), `O${level}: enumerated`) }
})

test('summary: a wrapper hands back what its closure argument returns', () => {
  // The result at a call is the argument's result, not the join over every
  // callback the wrapper ever ran; a wrapper passing its parameter on forwards.
  const src = `const t = (_, fn) => fn()
    const timed = (name, fn) => { const r = fn(); return r }
    const phase = (p, name, fn) => p?.time ? p.time(name, fn) : fn()
    export const f = () => { const o = t('a', () => ({ a: 1 })); const m = t('b', () => new Map([[1, 2]])); const q = timed('c', () => ({ b: 2 })); const w = phase(null, 'd', () => ({ c: 3 })); return o.a + m.size + q.b + w.c }`
  summarize(src)
  is(tagOf(kindOf('f', 'o')), K.OBJECT, 'an expression-bodied wrapper forwards')
  is(tagOf(kindOf('f', 'm')), K.MAP, 'each call site reads its own argument')
  is(tagOf(kindOf('f', 'q')), K.OBJECT, 'a passive local returned untouched forwards')
  is(tagOf(kindOf('f', 'w')), K.OBJECT, 'a wrapper passing its parameter to another forwards through it')
  is(tagOf(ctx.summary.resultOf('t')), K.ANY, 'away from a call site a forwarded result is unknown')
  for (const level of levels(0, 2)) is(jz(src, { optimize: level }).exports.f(), oracle(src).f(), `O${level}`)
})

test('summary: a lost shape\'s member reached through a value of several kinds is called there', () => {
  // `any` joins the record with an array: the record's shape is lost, yet its
  // member stays the one closure `rec.f` holds.
  for (const use of ['any.f([10, 20, 30])', '{ let g = any.f; return g([10, 20, 30]) }']) {
    const src = `let rec = { f: (x) => x[0] + x.length }
export let a = () => rec.f(new Float64Array([1, 2]))
let any = null
export let set = (v) => { any = v ? rec : [1]; return 1 }
export let b = () => ${use}`
    for (const optimize of levels(0, 2, 3)) {
      const m = jz(src, { optimize }).exports
      is([m.a(), m.set(1), m.b()], [3, 1, 13], `${use} at ${optimize}`)
    }
  }
})

test('summary: Object.assign onto a shape stores each source slot; a shape beside primitives keeps its identity', () => {
  const src = `export const f = (flag) => {
    const target = { a: 1, b: 2 }, extra = flag ? { a: 3, c: 4 } : { a: 5, d: 6 }
    Object.assign(target, extra)
    const rec = { sig: { params: [1, 2] } }
    const fn = typeof flag === 'boolean' && rec
    const n = fn ? fn.sig.params.length : 0
    return target.a + n
  }`
  summarize(src)
  is(tagOf(ctx.summary.fieldKind(layoutFrom(['a', 'b']), 'a')), K.NUMBER, 'a source slot stores into the target slot')
  ok(!ctx.summary.opaqueSchema(layoutFrom(['a', 'b'])), 'the target keeps its shape')
  is(tagOf(kindOf('f', 'n')), K.NUMBER, 'a record joined with a boolean is read through the join')
  for (const level of levels(0, 2)) is(jz(src, { optimize: level }).exports.f(true), oracle(src).f(true), `O${level}`)
})

// A method several classes define, one returning its typed buffer and another
// an object (web-audio-api's `_tick`: a param's Float64Array, a node's
// AudioBuffer), joins a shape with a typed array.
test('summary: a shape beside a typed array keeps its identity', () => {
  const src = `class Buf {
    #data
    #ch
    constructor(nch, n) {
      this.#data = new Float32Array(nch * n)
      const ch = this.#ch = new Array(nch)
      for (let c = 0; c < nch; c++) ch[c] = this.#data.subarray(c * n, (c + 1) * n)
    }
    get _channels() { return this.#ch }
    get count() { return this.#ch.length }
    getChannelData(c) { return this.#ch[c] }
  }
  class Node {
    constructor(n) { this.out = new Buf(2, n); this.n = n }
    tick() { return this.out }
    render(t) {
      for (let c = 0; c < 2; c++) {
        const out = this.out.getChannelData(c)
        for (let i = 0; i < this.n; i++) out[i] = Math.sin(t + i * 0.01 + c)
      }
    }
  }
  class Wide {
    constructor(n) { this.out = new Buf(1, n); this.out._channels[0] = new Float64Array(n) }
    tick() { return this.out }
  }
  class Param { constructor(n) { this.buf = new Float64Array(n) } tick() { return this.buf } }
  export const f = (k, n) => {
    const node = new Node(n), items = [node, new Param(n), new Wide(n)]
    const r = items[k % 3].tick()
    let s = 0
    if (r instanceof Float64Array) { r.fill(2); s += r[1] * 3 + r.length }
    else s += r.getChannelData(0).length + r.count + r._channels.length
    for (let t = 0; t < 4; t++) node.render(t)
    return s + node.out.getChannelData(1)[n - 1]
  }`
  summarize(src)
  const own = (name) => name + CLASS_T   // (a private name as src/private-names.js spells it)
  const channels = ctx.summary.fieldKind(layoutFrom([own('#data'), own('#ch')]), own('#ch'))
  is(tagOf(channels), K.ARRAY, 'the buffer keeps its channel list beside the typed array')
  is(tagOf(ctx.summary.elemOfKind(channels)), K.TYPED, 'whose channels are typed arrays')
  const read = ctx.funcs.list.find(f => /getChannelData$/.test(f.name)).name
  is(tagOf(ctx.summary.resultOf(read)), K.TYPED, 'and a channel read is one')
  const text = compile(src, { wat: true, optimize: 'speed' })
  const name = /\(func \$(Node\W*render)[\s)]/u.exec(text)?.[1]
  ok(name && !funcWat(text, name).includes('$__arr_typed_obj_set_idx'), 'the channel store is a typed array store')
  const want = oracle(src).f
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports.f
    for (const k of [0, 1, 2]) is(got(k, 64), want(k, 64), `O${optimize}: ${k}`)
  }
})

test('summary: object stores wait for factory targets and descriptors', () => {
  for (const update of [
    'Object.assign(make(), { silent: true })',
    'Object.assign(make(), extra())',
    "Object.defineProperty(make(), 'x', descriptor())",
  ]) {
    const src = `function make() { return { x: 1, buf: new Float32Array(4) } }
      function extra() { return { silent: true } }
      function descriptor() { return { value: 2 } }
      export function f() { const o = ${update}; return o.x + o.buf.length }`
    summarize(src)
    const sid = layoutFrom(['x', 'buf'])
    ok(!ctx.summary.opaqueSchema(sid), update + ': factory target keeps its shape')
    is(tagOf(ctx.summary.fieldKind(sid, 'x')), K.NUMBER, 'updated field stays numeric')
    is(ctx.summary.fieldTypedCtor(sid, 'buf'), 'new.Float32Array', 'unwritten buffer stays typed')
    for (const optimize of levels(0, 2, 3)) {
      const { f } = jz(src, { optimize }).exports, expected = oracle(src).f()
      is(f(), expected, `O${optimize}: first call`)
      is(f(), expected, `O${optimize}: repeated call`)
    }
  }
})

test('summary: numeric typed widths keep their element domain without inventing a constructor', () => {
  for (const second of ['Float64Array', 'Int32Array', 'Uint8ClampedArray']) {
    const src = `function make(flag) { return flag ? new Float32Array([1.5, 2.5]) : new ${second}([3, 4]) }
      export function f(flag, i) {
        const a = make(flag), b = a.subarray(0), c = a.slice(0)
        const x = a[i | 0], y = b[i | 0], z = c[i | 0]
        return [x, y, z, a.length, x + y + z]
      }`
    summarize(src)
    for (const name of ['x', 'y', 'z']) {
      const k = kindOf('f', name)
      ok(hasTag(k, K.NUMBER) && hasTag(k, K.ABSENT), name + ': numeric read may be absent')
      ok(!hasTag(k, K.BIGINT), name + ': differing numeric widths do not introduce BigInt')
    }
    is(paramOf(ctx.summary.resultOf('make')), UNKNOWN, 'private numeric proof is not a storage aux')
    is(paramOf(ctx.summary.resultContract('make').kind), UNKNOWN, 'result contract also hides the private aux')
    is(ctx.summary.at('f').typedCtorOf(binding('f', 'a')), null, 'no concrete constructor')
    for (const optimize of levels(0, 2, 3)) {
      const f = jz(src, { optimize }).exports.f, expected = oracle(src).f
      for (const [flag, i] of [[0, 0], [1, 0], [1, 0], [0, -1], [1, 2]])
        is(f(flag, i), expected(flag, i), `${second}: O${optimize}, ${flag}/${i}`)
    }
  }
})

test('summary: numeric typed joins keep BigInt and unknown receivers conservative', () => {
  for (const other of ['new BigInt64Array([3n])', 'new DataView(new ArrayBuffer(8))', 'external']) {
    const src = `export function f(flag, external, i) {
      const a = flag ? new Float32Array([2]) : ${other}
      const x = a[i]
      return x
    }`
    summarize(src)
    const x = kindOf('f', 'x')
    ok(hasTag(x, K.BIGINT), other + ': numeric element domain is not assumed')
    const f = jz(src).exports.f, expected = oracle(src).f
    for (const flag of [0, 1, 0]) is(f(flag, new Float64Array([5]), 0), expected(flag, new Float64Array([5]), 0))
  }
})

test('summary: named typed properties survive a numeric width join', () => {
  const src = `function set(a) { a.note = 'kept' }
    export function f(flag) {
      const a = new Float32Array(0), b = new Float64Array(0)
      set(flag ? a : b)
      return [a.note, b.note]
    }`
  for (const optimize of levels(0, 2, 3)) {
    const f = jz(src, { optimize }).exports.f, expected = oracle(src).f
    for (const flag of [0, 0, 1, 0]) is(f(flag), expected(flag))
  }
})

test('summary: rebuilt only when the program changed', () => {
  // Every rewrite advances the program revision (compile/analyze/body-facts.js, plan's sweeps);
  // a summary built at the current revision is reused. JZ_DEBUG_INVARIANTS checks each reuse
  // against the summary's inputs.
  if (onKernel()) return   // the kernel keeps no profile
  const builds = (src, optimize = 2) => { const profile = {}; compile(src, { profile, optimize }); return profile.entries.filter(e => e.name === 'summary').length }
  is(builds('export let f = (x) => x * 2'), 1, 'a program the plan leaves alone is summarized once')
  const src = 'const g = (a) => a + 1; export let f = (x) => { let s = 0; for (let i = 0; i < x; i++) s += g(i); return s }'
  is(builds(src, 0), 1, 'without source inlining, the semantic program is unchanged')
  ok(builds(src, 2) > 1, 'a program the plan rewrites is summarized again')
})


test('summary: decided arms share the namespace rewrite rebuild', () => {
  const source = `function api(x) {
    if (Array.isArray(x)) return x[0]
    return api.state.value
  }
  api.state = { value: 3 }
  api.state.value = 4
  export function f(n) { return api([n]) + api.state.value }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    let retained
    for (const value of [4, 4, 9, 4]) {
      // the hosted compiler exposes no profile (test/kernel-target.js)
      const src = source.replace('value = 4', `value = ${value}`), profile = onKernel() ? undefined : {}
      const actual = jz(src, { optimize: { level: optimize, sourceInline: false, inlineFns: false }, profile }).exports.f
      const expected = oracle(src).f
      if (profile) is(profile.entries.filter(e => e.name === 'summary').length, 2, 'the fold and namespace lowering share one fresh summary')
      for (const n of [0, -0, 1, 1.5, NaN, Infinity]) is(actual(n), expected(n), `O${optimize}: ${value}/${n}`)
      retained ??= actual
      is(retained(2), 6, 'a later changed program preserves the earlier instance')
    }
  }
})


test('summary: carrier narrowing reuses semantics; typed ingress invalidates them', () => {
  if (onKernel()) return   // the kernel keeps no phase profile
  const cases = [
    ['export function f(x) { return (x + 1) | 0 }', 1, 'f', 'i32', [0, 2147483647, -1]],
    ['function make(n) { return new Float64Array(n) } export function f(n) { return make(n).length }',
      1, 'make', 'ptr', [0, 3, 0]],
    // (a typed export contract is settled ahead of the inliners and the summary taken with it, then again of the program the sweeps left)
    ['export function f(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }',
      3, 'f', null, [[], [1.5, -2, 8], []]],
  ]
  // Reuse a compile session in A → A → B order, then come back to A. A carrier
  // changes no kind; a typed export contract changes the incoming JS values.
  for (const i of [0, 0, 1, 2, 0]) {
    const [src, count, callee, carrier, args] = cases[i], profile = {}
    const f = jz(src, { optimize: { level: 2, inlineFns: false }, profile }).exports.f
    is(profile.entries.filter(e => e.name === 'summary').length, count, `case ${i}: semantic builds`)
    if (carrier) is(ctx.summary.resultContract(callee).carrier, carrier, 'reused contract sees the narrowed ABI')
    else is(tagOf(kindOf('f', 'a')), K.TYPED, 'new boundary contract reaches the summary')
    const expected = oracle(src).f
    for (const arg of args) is(f(arg), expected(arg), `case ${i}: ${arg}`)
  }
})


test('specialization: forwarding alone does not earn a kind clone', () => {
  const options = { optimize: { level: 2, inlineFns: false, sourceInline: false } }
  for (const [body, result, specialized] of [
    ['keep(x)', 'out.length', false],
    ['return Array.isArray(x)', 's', true],
    ['return x.length', 's', true],
  ]) {
    const src = `let out
      function keep(x) { out = x }
      function forward(x) { ${body} }
      export function f(n) {
        let s = 0
        ${Array.from({ length: 9 }, (_, i) => `s += forward([n + ${i}]) || 0`).join(';')}
        s += forward({ length: 2 }) || 0
        return ${result}
      }`
    const f = jz(src, options).exports.f, expected = oracle(src).f
    if (!onKernel()) is(ctx.funcs.list.some(f => f.name.startsWith('forward$')), specialized, body)
    for (const n of [0, 3, 3, -1]) is(f(n), expected(n), body)
  }
})

// A method call through a receiver the summary joined (an object beside a
// number: a mixed cell) or lost (the unknown kind: every promise's value slot
// holds what the other promises settle with too) runs the closure the shapes
// hold under the name.
test('summary: a method call through a joined or an awaited receiver runs its closure', async () => {
  const body = `{ let s = 0; let o = { set: () => { s = 'x' }, get: () => s, inc: () => { s = s + 1; return s } }; return c ? o : 1 }`
  const tail = `let inst = null
export let set = () => inst.set()
export let get = () => inst.get()
export let inc = () => inst.inc()`
  for (const src of [
    `let mk = (c) => ${body}\n${tail}\nexport let init = async () => { inst = mk(1); return 1 }`,
    `let mk = async (c) => ${body}\n${tail}\nexport let init = async () => { inst = await mk(1); return 1 }`,
  ]) {
    const want = oracle(src)
    await want.init()
    const expect = [want.inc(), want.set(), want.get(), want.inc(), want.get()]
    for (const optimize of levels(0, 2, 3)) {
      const got = jz(src, { optimize }).exports
      await got.init()
      is([got.inc(), got.set(), got.get(), got.inc(), got.get()], expect, `${src.slice(9, 14)} at ${optimize}`)
    }
  }
})

// `Array.isArray(x) ? x : [x]` over a field set on first use: the wrapping arm
// holds what is no array, so the list of records never joins a list of lists.
test('summary: Array.isArray narrows a name, and a member path in an arm that cannot change it', () => {
  const lists = `const mkSos = (k) => [{ b0: k, a1: 2 }, { b0: k + 1, a1: 3 }]
    const params = { fs: 1 }, other = { fs: 2 }
    const bump = (o) => { o.coefs = { b0: 100, a1: 0 }; return 0 }`
  const shapes = {
    path: `export let f = (x) => { if (!params._sos) { params._sos = mkSos(1); params.coefs = params._sos }
      let coefs = Array.isArray(params.coefs) ? params.coefs : [params.coefs]; let y = 0
      for (let i = 0; i < coefs.length; i++) y += coefs[i].b0 * x + coefs[i].a1; return y }`,
    name: `export let f = (x) => { if (!params._sos) { params._sos = mkSos(2); params.coefs = params._sos }
      const c0 = params.coefs; let coefs = Array.isArray(c0) ? c0 : [c0]; let y = 0
      for (let i = 0; i < coefs.length; i++) y += coefs[i].b0 * x; return y }`,
    changed: `export let f = (x) => { if (x > 5) other.coefs = mkSos(3)
      let coefs = Array.isArray(other.coefs) ? (bump(other), [other.coefs]) : [other.coefs]; let y = 0
      for (let i = 0; i < coefs.length; i++) y += (coefs[i] ? coefs[i].b0 : -1) * x; return y }`,
  }
  for (const [name, body] of Object.entries(shapes)) {
    const src = `${lists}\n${body}`
    for (const optimize of levels(0, 2, 3)) { const js = oracle(src), { f } = jz(src, { optimize }).exports; for (const x of [2, 7, 2]) is(f(x), js.f(x), `${name}: f(${x}) at ${optimize}`) }
    if (name === 'changed' || belowOpt(2)) continue
    const warnings = []
    compile(src, { optimize: 2, warnings: w => warnings.push(w) })
    ok(!warnings.some(w => w.code === 'shape-lost'), `${name}: the records keep their shape`)
  }
})

// `if (!(data instanceof Float32Array)) return stream(opts(data))` beside
// `batch(data, opts(o))`, `data` a channel read from a list (a Float32Array or
// missing): where the test fails `data` is no Float32Array, so the options
// record never joins a typed array, keeps its shape, and the batch's cursor
// stays a number (an element store, no string key).
test('summary: instanceof narrows a name on both sides of its test', () => {
  const src = `function opts(o) { let n = o?.size ?? 8; let h = o?.hop ?? (n >> 2); return { ...o, n, h } }
    function stream(o) { return o.n * 1000 + o.h }
    function batch(d, o) {
      const out = new Float64Array(d.length + 4 * o.n); let pos = 0
      for (let f = 0; f < 3; f++) { for (let i = 0; i < o.n; i++) out[pos + i] += d[i]; pos += o.h }
      let s = 0; for (let i = 0; i < out.length; i++) s += out[i] * (i + 1); return s }
    function run(data, o) {
      if (!(data instanceof Float32Array)) return stream(opts(data))
      return batch(data, opts(o))
    }
    const chans = [new Float32Array(16).map((_, i) => i % 5), new Float32Array(16).fill(0.5)]
    export let f = (c, size) => run(chans[+c], { size, rate: 48000 })
    const other = [new Float64Array([3, 4]), new Uint8Array([5]), new ArrayBuffer(8), [6, 7], new Map([[1, 2]])]
    const kindOf = (x) => { if (!(x instanceof Float32Array)) { if (x instanceof Float64Array) return x[1]; if (x instanceof Array) return x[0] * 10; if (x instanceof Map) return x.get(1) * 100; if (x instanceof ArrayBuffer) return x.byteLength * 1000; return x === undefined ? -1 : x.length * 10000 } return -2 }
    export let g = (i) => kindOf(other[+i])`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const { f, g } = jz(src, { optimize }).exports
    for (const [c, size] of [[0, 8], [1, 4], [2, 8], [0, 6]]) is(f(c, size), js.f(c, size), `f(${c}, ${size}) at ${optimize}`)
    for (const i of [0, 1, 2, 3, 4, 5]) is(g(i), js.g(i), `g(${i}) at ${optimize}`)
  }
  summarize(src)
  ok(tagOf(kindOf('opts', 'o') & ~(hasTag(kindOf('opts', 'o'), K.ABSENT) ? kind(K.ABSENT) : 0)) === K.OBJECT, 'the options record keeps its object kind')
  summarize(src.replace('chans[+c]', 'chans[c]'))
  is(tagOf(kindOf('opts', 'o')), K.ANY, 'an arbitrary channel key can select a non-element property')
  if (belowOpt(2)) return
  const warnings = []
  const text = compile(src, { optimize: 2, wat: true, warnings: w => warnings.push(w) })
  ok(!warnings.some(w => w.code === 'shape-lost'), 'the options record keeps its shape')
  // the loops of batch, wherever the inliner put them (beside opts' spread, which copies keys by name)
  const holder = funcWat(text, 'batch', 'f$exp', 'f')
  const loops = []
  for (let at = holder.indexOf('(loop'); at >= 0; at = holder.indexOf('(loop', at + 1)) {
    let depth = 0, end = at
    do { const c = holder[end++]; if (c === '(') depth++; else if (c === ')') depth-- } while (depth && end < holder.length)
    loops.push(holder.slice(at, end))
  }
  const stores = loops.filter(l => /f64\.store/.test(l))
  ok(stores.length && stores.every(l => !/call \$__(dyn_set|dyn_get\b|is_str_key|add_slow)/.test(l)), 'the overlap-add stores by a numeric index')
})

// A member path tested against null in a conditional whose arm neither calls nor
// stores reads what the test read: `params.x1 != null ? params.x1 : 0` is a
// Number, the filter state a kernel reads back from its record, which a loop
// then carries without converting.
test('summary: a member tested against null reads as present in the arm', () => {
  const src = `function k (d, q) {
      let a = q.x1 != null ? q.x1 : 0, b = null != q.y1 ? q.y1 : 0, c = q.z1 == null ? 0 : q.z1
      for (let i = 0; i < d.length; i++) { const y = d[i] - a + 0.5 * b + c; a = d[i]; b = y; d[i] = y }
      q.x1 = a; q.y1 = b; q.z1 = c; return d[d.length - 1] }
    const p = { fs: 1 }
    let n = 0
    const o = { get v() { n++; return n % 2 ? 5 : null } }
    export let f = () => { const d = new Float64Array([1, 3, 6]); return k(d, p) + k(d, p) * 100 + (p.x1 ?? -1) * 10000 }
    export let g = () => { let s = 0; for (let i = 0; i < 6; i++) { const v = o.v != null ? o.v : 7; s = s * 10 + (v === null ? 9 : v) } return s }`
  summarize(src)
  for (const name of ['a', 'b', 'c']) {
    const kd = kindOf('k', name)
    ok(tagOf(kd) === K.NUMBER && !hasTag(kd, K.NULLISH), `${name} is a Number`)
  }
  for (const optimize of levels(0, 2, 3)) {
    const js = oracle(src), m = jz(src, { optimize }).exports
    is(m.f(), js.f(), `f at ${optimize}`)
    is(m.g(), js.g(), `the getter's second read at ${optimize}`)
  }
})

test('summary: nested member guards restore outer facts and end before later reads', () => {
  const src = `const state = { a: null, b: null }
    function read(q) {
      if (!q) return [0, 'no receiver']
      const value = q.a != null ? (q.b != null ? q.a + q.b : q.a) : -1
      const after = q.b
      return [value, after]
    }
    export function f(mode) {
      state.a = mode ? 4 : null; state.b = mode === 1 ? 9 : null
      return read(mode === 3 ? null : state)
    }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const js = oracle(src), { f } = jz(src, { optimize }).exports
    for (const mode of [0, 1, 1, 2, 3, 0, 1]) is(f(mode), js.f(mode), `mode ${mode} at ${optimize}`)
  }
  summarize(src)
  ok(hasTag(kindOf('read', 'after'), K.NULLISH), 'the later field read retains its nullish result')
})

test('summary: nullish guards keep strict and loose comparisons distinct in either order', () => {
  const arms = []
  for (const op of ['==', '!=', '===', '!==']) for (const sentinel of ['null', 'undefined']) {
    for (const condition of [`v ${op} ${sentinel}`, `${sentinel} ${op} v`]) arms.push(`${condition} ? v : 'other'`)
  }
  const src = `function read(v) { return [${arms.join(',')}] }
    export function f(mode) { return read(mode === 0 ? null : mode === 1 ? undefined : mode === 2 ? 0 : 'x') }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const js = oracle(src), { f } = jz(src, { optimize }).exports
    for (const mode of [0, 0, 1, 2, 3, 0]) is(f(mode), js.f(mode), `mode ${mode} at ${optimize}`)
  }
})

// Where `x instanceof Float32Array` holds, x is a Float32Array, owned or a
// view: a binding made from it there reads its elements as Float32, whatever
// else x may hold elsewhere (a string, a list).
test('summary: a typed array class test proves the element kind', () => {
  const src = `export let f = (k) => { let x = k ? new Float32Array([1, 2]) : k === 0 ? 'ab' : [3, 4]
    if (x instanceof Float32Array) { const y = x; return y[1] + y.length } return -1 }`
  summarize(src)
  const view = ctx.summary.at('f')
  const y = kindOf('f', 'y')
  is(tagOf(y), K.TYPED, 'the binding is a typed array')
  ok(view.typedPayloadCtorOfExpr(binding('f', 'y'))?.startsWith('new.Float32Array'), 'of Float32 elements')
  for (const optimize of levels(0, 2)) is(jz(`export let f = (k) => { let x = k ? new Float32Array([1, 2]) : k === 0 ? 'ab' : [3, 4]
    if (x instanceof Float32Array) { const y = x; return y[1] + y.length } return -1 }`, { optimize }).exports.f(1), 4, `O${optimize}`)
})

// A statement that always leaves ends its list: what follows never runs. The
// dispatch `if (data instanceof Float32Array) return fn(data, opts)`, decided
// for a Float32Array and folded to its arm, leaves the channel-list and
// stream arms after a return; walked, their callbacks would hand `fn` values
// of any kind, and the kernel it wraps would read its samples by a generic
// element lookup.
test('summary: nothing after a statement that always leaves reaches a kind', () => {
  const src = `function energy(data, opts) {
      let s = 0, w = opts.w
      for (let i = 0; i + w <= data.length; i++) { let c = 0; for (let j = 0; j < w; j++) c += data[i + j] * data[i + j]; s += c }
      return s }
    function wrap(fn) {
      return function run(data, opts) {
        if (data instanceof Float32Array) return fn(data, opts)
        if (Array.isArray(data)) return data.map((ch) => fn(ch, opts))
        return (chunk) => fn(chunk, data) } }
    const shift = wrap(energy)
    const buf = new Float32Array(64)
    export let f = (k, w) => { for (let i = 0; i < 64; i++) buf[i] = ((i * 7 + k) % 11) / 4 - 1; return shift(buf, { w }) }
    function tail(x) { return inner(x) + k; function inner(y) { return y * 2 } var k = 3 }
    function sw(v) { switch (v) { case 1: return 'a'; case 2: v = 5; case 3: return 'c' + v; default: break } return 'd' }
    function loop(a) { for (let i = 0; i < 3; i++) { if (i === a) break; continue; a = 'x' } return a }
    export let g = (x) => tail(x) + sw(x) + loop(x)`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const { f, g } = jz(src, { optimize }).exports
    for (const [k, w] of [[0, 4], [3, 8], [5, 1]]) is(f(k, w), js.f(k, w), `f(${k}, ${w}) at ${optimize}`)
    for (const x of [0, 1, 2, 3, 5]) is(g(x), js.g(x), `g(${x}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  const text = compile(src, { optimize: 2, wat: true })
  const fns = text.split('\n  (func ').filter(b => b.split('\n')[0].includes('energy'))   // (`energy$lanes` where it takes its samples' address)
  ok(fns.length && fns.every(b => !/call \$__(typed_idx|dyn_get|str_idx|is_str_key|add_slow)/.test(b)), 'the kernel reads its samples as a Float32Array')
})

// An element of a list of fixed length read by a counter its loop bounds by
// that list's own length (`for (let c = 0; c < inp.length; c++) f(inp[c])`)
// is present: `f`'s parameter holds what the list holds, never undefined, so
// a test of what it is (`data instanceof Float32Array`) is decided.
test('summary: a counter bounded by a fixed list\'s length reads its elements present', () => {
  const src = `function energy(data) { let s = 0; for (let i = 0; i < data.length; i++) s += data[i] * data[i]; return s }
    function run(data) {
      if (!(data instanceof Float32Array)) return (chunk) => chunk ? energy(chunk) : 0
      return energy(data)
    }
    let inputs = []
    export let setup = (n) => { inputs[0] = [new Float32Array(n), new Float32Array(n)]; for (let i = 0; i < n; i++) { inputs[0][0][i] = i % 3; inputs[0][1][i] = 1 } }
    export let f = () => { const inp = inputs[0]; let s = 0; for (let c = 0; c < inp.length; c++) s += run(inp[c]); return s }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    for (const n of [4, 9]) { js.setup(n); m.setup(n); is(m.f(), js.f(), `f() after setup(${n}) at ${optimize}`) }
  }
  summarize(src)
  ok(!hasTag(kindOf('run', 'data'), K.ABSENT), 'the element read is present')
})

test('summary: a class static `{}` under computed keys is a dictionary of its own, not every empty literal\'s shape', () => {
  // `static cache = {}` is a module global the plan declares by its writes; its
  // computed-key typed stores must not reach `opts || {}` elsewhere.
  const src = `class Table {
      static cache = {}
      static get(type, n) {
        if (Table.cache[type]) return Table.cache[type]
        const t = new Float32Array(n)
        for (let i = 0; i < n; i++) t[i] = i / n
        Table.cache[type] = t
        return t
      }
    }
    function use(opts) { const o = opts || {}; return o.gain ?? 1 }
    export function main(n) { return Table.get('saw', n)[n - 1] * use() }`
  summarize(src)
  const get = ctx.funcs.list.find(f => f.name === 'Table$get')
  const names = new Set(); const walk = (n) => { if (typeof n === 'string') names.add(n); else if (Array.isArray(n)) n.forEach(walk) }; walk(get.body)
  const cache = [...names].find(n => /^Table[\uE000-\uE00F]cache$/.test(n))
  is(tagOf(ctx.summary.at('Table$get').kindOf(cache)), K.HASH, 'the static field is a dictionary')
  is(tagOf(ctx.summary.resultOf('use')), K.NUMBER, 'the default is a number, not the dictionary\'s typed values')
  is(jz(src).exports.main(8), 7 / 8)
})

test('summary: a private field keeps its kind through an escape of its instance and a computed-key store', () => {
  // `#events` is hermetic: no computed key, foreign object or unseen callee
  // can store into it, so an instance handed to `fn.call(this, e)` or indexed
  // by an unknown key leaves the Map, and the Sets it holds, known.
  const src = `class Em {
      #events = new Map()
      on(type, fn) { let s = this.#events.get(type); if (!s) this.#events.set(type, s = new Set()); s.add(fn) }
      fire(type, e) { const s = this.#events.get(type); if (s) for (const fn of s) fn.call(this, e) }
      count(type) { return this.#events.get(type)?.size ?? 0 }
    }
    function poke(o, k) { o[k] = 1 }
    export function main(n) {
      const em = new Em()
      let hits = 0
      em.on('tick', (e) => { hits += e })
      poke(em, n > 2 ? 'x' : 'y')
      for (let i = 0; i < n; i++) em.fire('tick', i)
      return hits + em.count('tick')
    }`
  summarize(src)
  const on = `Emon`
  is(tagOf(kindOf(on, 's')), K.SET, 'the listener set read from the private Map keeps its kind')
  is(jz(src).exports.main(4), 7)
})

// The kernel keeps a solve's result alone and releases the solver's arena
// (scripts/self.js checkpointPhase); the debug build copies the result the same
// way natively, every value from before the solve by reference.
test('phase checkpoint, natively: a solve\'s result is data, and what predates the solve is kept by reference', () => {
  const node = ['()', 'f'], sig = { params: [] }
  const run = phaseCheckpointEmulation([node, { sig }])
  const out = run(() => ({ facts: new Map([[node, [1, 'a']]]), set: new Set([sig]), pair: [node, sig], n: -0, big: 2n, none: undefined }))
  ok(out.facts.has(node), 'a node from before the solve is the same node')
  ok(out.set.has(sig), 'a signature too')
  is(out.pair[0], node); is(out.pair[1], sig)
  is(out.facts.get(node), [1, 'a']); ok(Object.is(out.n, -0)); is(out.big, 2n); ok('none' in out && out.none === undefined)
  const fresh = [1]
  ok(run(() => [fresh])[0] !== fresh, 'what the solve allocated is copied')
  throws(() => run(() => ({ f: () => 1 })), /holds a function/)
  throws(() => run(() => new Int32Array(2)), /holds a Int32Array object/)
  const cyc = []; cyc.push(cyc)
  throws(() => run(() => cyc), /holds a cycle/)
  class C {}
  throws(() => run(() => new C()), /holds a C object/)
})

// A call the summary cannot see through (`Object.assign` from a value of
// unknown shape, a method it does not know) may store anything into the object
// it is handed, under any name: a read under a computed name holds anything,
// not only what the visible stores left beside the layout (an empty one here).
test('summary: an object an unseen call fills holds anything under any name', () => {
  const src = `import { make } from 'host'
const core = { deps: {} }
const fill = () => Object.assign(core.deps, make())
const pick = (name) => { const e = core.deps[name]; return e === undefined ? -1 : e * 10 }
export let f = (k) => { fill(); return pick(k > 0 ? 'b' : 'a') }`
  compileInProcess(src, { optimize: 0, imports: { host: { make: { params: 0 } } } })
  is(tagOf(kindOf('pick', 'e')), K.ANY, 'the read holds anything')
})

// A shape the summary loses to such a call holds anything as well under a
// name the program never stores: `o.b` read as nullish, so a method of the
// value the call put there threw (`o.b.map` is not a function).
test('summary: a lost shape holds what an unseen call stored under a name the program never stores', () => {
  const src = `export let f = (s) => { const o = { a: 1 }; Object.assign(o, JSON.parse(s)); const e = o.b
    return [e.map(x => x * 2), o.b.at(-1), o.b?.length, o.c ?? 'none'] }`
  summarize(src)
  is(tagOf(kindOf('f', 'e')), K.ANY, 'the read holds anything')
  const want = oracle(src).f('{"b":[4,5]}')
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f('{"b":[4,5]}'), want, `O${optimize}`)
})

// A logical assignment's value is its target where that stands, else its
// value (summary/query.js, as the solver's assign reads it): `(idx ??= [])` an
// array, so its `.push` is an array's, where the query read anything.
test('summary: a logical assignment reads as its target or its value', () => {
  const src = `export let f = (n) => { let idx = null, s = '', k = 0
      for (let i = 0; i < n; i++) if (i % 3) (idx ??= []).push(i)
      const a = (s ||= 'x'), b = (k &&= 2)
      return [idx ? idx.length : 0, a, b] }`
  summarize(src)
  // (prepared, `x ??= v` is `x ?? (x = v)`: prepare/conditionals.js)
  const nodes = {}, find = (n) => { if (!Array.isArray(n)) return; if ((n[0] === '??' || n[0] === '||' || n[0] === '&&') && n[2]?.[0] === '=') nodes[n[0]] = n; n.forEach(find) }
  find(ctx.funcs.list.find(f => f.name === 'f').body)
  const q = ctx.summary.at('f')
  is(q.kindOfExpr(nodes['??']), kind(K.ARRAY, paramOf(q.kindOfExpr(nodes['??']))), '`idx ??= []` is the array')
  is(tagOf(q.kindOfExpr(nodes['||'])), K.STRING, '`s ||= "x"` is a string')
  is(tagOf(q.kindOfExpr(nodes['&&'])), K.NUMBER, '`k &&= 2` is a number')
  const want = oracle(src).f(7)
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(7), want, `O${optimize}`)
})

// A method the summary cannot see through, called on a host value, stores no
// named property into a typed array (summary/index.js escapeReceiver): no typed
// array method stores one and a host holds its elements alone.
test('summary: a method on a host value leaves typed arrays\' named properties as the program stores them', () => {
  const body = `const t = new Float32Array(4), b = new Uint8Array(4)
    export function f() { for (let i = 0; i < 4; i++) { t[i] = i + 0.5; b[i] = 3 - i } let s = 0; for (let i = 0; i < 8; i++) s += t[b[i]] ?? 1; return s }`
  for (const src of [body, `${body}\n    export function g(h) { return h.foo() }`]) {
    summarize(src)
    is(tagOf(ctx.summary.resultOf('f')), K.NUMBER, 'the sum over the reads is a number')
  }
  const named = `const t = new Float32Array(4), b = new Uint8Array(4)
    t.undefined = 'u'
    export function f() { let s = ''; for (let i = 6; i < 8; i++) s += t[b[i]]; return s }
    export function g(h) { return h.foo() }`
  summarize(named)
  ok(hasTag(ctx.summary.resultOf('f'), K.STRING), 'a name the program stores is read')
  const want = oracle(named).f()
  for (const optimize of levels(0, 2, 3)) is(jz(named, { optimize }).exports.f(), want, `named, O${optimize}`)
})

// A parameter only tested joins its arguments without losing what a join loses
// (summary/index.js passiveParamsOf).
// An exported parameter the body uses as a Number makes the summary solve twice (the seeded
// solve), and a later solve walks every function from its first round, where the first
// reaches a callee a round after its caller. A parameter's hull comes a round after its
// kind, so a function walked in the round that binds it read an element bounded by that
// hull as "maybe absent", for good: every field such a read fills, and every method of the
// class, then tests for a missing value. A read there waits for the round that binds the
// function, as its stores do (`runs`).
test('summary: a read in a function no call has bound yet waits for its parameter\'s hull', () => {
  const program = (p, param, use) => `${p}
    class V { constructor(x = 0, y = 0) { this.x = x; this.y = y } from(array, offset = 0) { this.x = array[offset]; this.y = array[offset + 1]; return this } len() { return this.x * this.x + this.y * this.y } }
    const a = new V(), b = new V()
    const ray = (out) => { let s = 0; for (let k = 0; k < 4; k++) for (let i = 0; i < 4; i++) { a.from(p, i * 4); b.from(p, i * 4 + 2); s += a.len() + b.len() } out[1] = s }
    const run = (out) => { out[0] = 1; ray(out) }
    export let f = (${param}) => { const out = new Float64Array(3); for (let i = 0; i < 3; i++) run(out); return out[0] + out[1]${use} }`
  const holders = {
    'a typed array': `const p = new Float32Array(16)\nfor (let i = 0; i < p.length; i++) p[i] = i * 0.5`,
    'an array of fixed length': `const p = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8]`,
  }
  for (const [holder, p] of Object.entries(holders)) for (const [solves, param, use] of [['one solve', '', ''], ['the seeded solve', 'n', ' + n * 2']]) {
    const src = program(p, param, use)
    summarize(src)
    const fn = ctx.funcs.list.find(f => /len$/.test(f.name)), view = ctx.summary.at(fn.body), fields = []
    const read = (n) => { if (!Array.isArray(n)) return; if (n[0] === '.' && (n[2] === 'x' || n[2] === 'y')) fields.push(hasTag(view.kindOfExpr(n), K.ABSENT) ? 'maybe absent' : 'there'); for (let i = 1; i < n.length; i++) read(n[i]) }
    read(fn.body)
    is(fields.join(), 'there,there,there,there', `${holder}, ${solves}: the fields it fills are Numbers`)
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) is(jz(src, { optimize }).exports.f(3), oracle(src).f(3), `${holder}, ${solves}, at ${optimize}`)
  }
})

// A round walks the functions ahead of the module's statements, a caller ahead of what it calls. A fact the
// walk of a later one moves is read a round late by the one before it: its move has to ask for another
// round, or the solve ends with what was read. Armed (JZ_DEBUG_INVARIANTS=1) every solve walks one round
// more, which moves nothing (src/summary/index.js fixpoint).
test('summary: what a later walk finds reaches the functions walked ahead of it', () => {
  const table = 'const A = new Float64Array(8), P = [1, 4]\nfor (let i = 0; i < 8; i++) A[i] = i * 3 + 1\nconst at = (i) => P[i]\nexport let g = () => at(1)\n'
  const late = "const list = [0, 0], one = 1\nlist[1] = parseFloat('3')\n", or = (v) => `const v = ${v}; return v === undefined ? -1 : v`
  const programs = {
    "an array's element in a constant": `${table}const list = [0, 0]\nexport let f = (x) => { list[1] = x; const j = list[1]; if (j < 0 || j >= 8) return -5; ${or('A[j]')} }`,
    "a module's constant, handed on": `${late}const K = list[one] | 0\n${table}export let f = (x) => { ${or('at(K)')} }`,
    "a module's constant, a loop's bound": `${late}const K = list[one] | 0\n${table}export let f = (x) => { let s = 0; for (let i = 0; i <= K; i++) s += P[i] === undefined ? 100 : 1; return s }`,
    "a module's variable, handed on": `${late}let K = list[one] | 0\n${table}export let f = (x) => { ${or('at(K)')} }`,
    "a module's variable, a key": `${late}let K = (list[one] | 0) * 2\n${table}export let f = (x) => { ${or('P[K]')} }`,
    'the last of a chain of calls, a read': `let out = 0\nexport let f = (x) => { out = 0; one([1, 2, 3, 4], x + 0); return out === undefined ? -1 : out }
      const one = (t, i) => { two(t, i) }\nconst two = (t, i) => { three(t, i) }\nconst three = (t, i) => { four(t, i) }\nconst four = (t, i) => { out = t[i] }`,
    'the last of a chain of calls, a store': `let out = 0\nexport let f = (x) => { out = 0; one([1, 2, 3, 4], x + 0); return out }
      const one = (t, i) => { two(t, i) }\nconst two = (t, i) => { three(t, i) }\nconst three = (t, i) => { four(t, i) }\nconst four = (t, i) => { t[i] = 5; out = t.length }`,
  }
  for (const [name, src] of Object.entries(programs)) {
    const js = oracle(src)
    for (const optimize of levels(0, 2, 'size', 'speed')) {
      const { f } = jz(src, { optimize }).exports
      for (const x of [1, 2.5, 7, NaN]) is(f(x), js.f(x), `${name}: ${x} at ${optimize}`)
    }
  }
})

test('summary: the seeded solve starts with nothing the solve before it stored beside a cell\'s elements', () => {
  // The kinds are solved once with an export's parameters anything, and again with those the demand
  // makes Numbers seeded so (index.js `solve`): `n` of `for (let i = 0; i < n; i++)`. The second solve
  // starts from the first's state cleared (`resetSolve`), elements among it, but what a cell holds beside
  // them was kept: a store under a Number no span bounds (`idx[k] = …` under `k < n - 1`), under a name,
  // under a key of no known kind, and a Map's keys. So what the first solve stored there, of a parameter
  // still anything, stayed: an array built to the parameter's count and shifted down by one read as
  // elements of any kind (a read past no proven bound answers what is beside the elements too, and the
  // store of one back made the elements so), and `n * n` stored under a name read as a Number or a BigInt.
  const beside = [K.STRING, K.BOOL, K.BIGINT, K.TYPED, K.ARRAY, K.OBJECT, K.MAP, K.SET]
  const forms = {
    'a counter no span bounds': [`(v, n) => { const idx = new Array(n); for (let i = 0; i < n; i++) idx[i] = i; for (let k = 0; k < n - 1; k++) idx[k] = idx[k + 1]; let s = 0; for (let i = 0; i < n - 1; i++) s += v[idx[i] & 7]; return s }`,
      (b) => ['[]', b('idx'), b('i')], [[[5, 3, 9, 1, 7, 2, 8, 4], 6]]],
    'a name': [`(n) => { const a = [1, 2]; a.tag = n * n; let s = 0; for (let i = 0; i < n; i++) s += a.tag * 2; return s }`,
      (b) => ['.', b('a'), 'tag'], [[3]]],
    'a key of no known kind': [`(n, key) => { const a = [1, 2]; a[key] = n * n; let s = 0; for (let i = 0; i < n; i++) s += a[key] * 2; return s }`,
      (b) => ['[]', b('a'), b('key')], [[3, 'tag'], [3, 1]]],
    'a Map\'s key': [`(n) => { const m = new Map(); m.set(n * n, 1); let s = 0; for (const k of m.keys()) s += k * 2; for (let i = 0; i < n; i++) s += i; return s }`,
      (b) => b('k'), [[3]]],
  }
  for (const [form, [body, expr, calls]] of Object.entries(forms)) {
    const src = `export let f = ${body}`
    summarize(src)
    is(tagOf(kindOf('f', 'n')), K.NUMBER, `${form}: the count is seeded a Number`)
    const k = ctx.summary.at('f').kindOfExpr(expr((bare) => binding('f', bare)))
    ok(hasTag(k, K.NUMBER) && !beside.some(tag => hasTag(k, tag)), `${form}: what the seeded solve stored is a Number`)
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) for (const args of calls) is(jz(src, { optimize }).exports.f(...args), oracle(src).f(...args), `${form}, f(${JSON.stringify(args).slice(1, -1)}) at ${optimize}`)
  }
})

test('summary: a parameter used inside a try statement is no parameter only tested', () => {
  const stored = `{ let a = { x: 1 }; f(a, 1); f(7, 1); return typeof a.x === 'string' ? 1 : 0 }`
  const programs = {
    'stored through in the body': `let f = (o) => { try { if (typeof o !== 'number') o.x = 'str' } catch (e) {} }
      export let main = () => ${stored}`,
    'stored through in the handler': `let f = (o, t) => { try { if (t) throw 1 } catch (e) { if (typeof o !== 'number') o.x = 'str' } }
      export let main = () => ${stored}`,
    'kept in the body': `let hold = null
      let f = (o) => { try { if (typeof o !== 'number') hold = o } catch (e) {} }
      export let main = () => { let a = { x: 1 }; f(a); f(7); hold.x = 'str'; return typeof a.x === 'string' ? 1 : 0 }`,
    'kept in the handler': `let hold = null
      let f = (o, t) => { try { if (t) throw 1 } catch (e) { if (typeof o !== 'number') hold = o } }
      export let main = () => { let a = { x: 1 }; f(a, 1); f(7, 1); hold.x = 'str'; return typeof a.x === 'string' ? 1 : 0 }`,
    'returned from the body': `let f = (o) => { try { return o } catch (e) { return 0 } }
      export let main = () => { let a = { x: 1 }, r = f(a); f(7); r.x = 'str'; return typeof a.x === 'string' ? 1 : 0 }`,
    'returned from the handler': `let f = (o, t) => { try { if (t) throw 1; return 0 } catch (e) { return o } }
      export let main = () => { let a = { x: 1 }, r = f(a, 1); f(7, 1); r.x = 'str'; return typeof a.x === 'string' ? 1 : 0 }`,
    'two shapes and a number': `let f = (o, v) => { try { o.x = v } catch (e) {} }
      export let main = () => { let a = { x: 1 }, b = { y: 2, x: 3 }; f(a, 'p'); f(b, 4); f(9, 1); return (typeof a.x === 'string' ? 1 : 0) + b.x }`,
    'the handler\'s own name hides the parameter': `let f = (e, t) => { try { if (t) throw { x: 'str' } } catch (e) { return typeof e.x === 'string' ? 1 : 0 } return typeof e === 'number' ? 2 : e.x }
      export let main = () => f({ x: 5 }, 1) * 100 + f({ x: 5 }, 0) * 10 + f(7, 0)`,
    'a captured one assigned in the handler': `var lazy = (cb, mod) => function () { try { return mod || (mod = cb(), mod) } catch (e) { throw mod = 0, e } }
      var get = lazy(() => ({ x: 1 }))
      export let main = () => get().x + get().x`,
  }
  for (const [name, src] of Object.entries(programs)) {
    const want = oracle(src).main()
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.main(), want, `${name}, O${optimize}`)
  }
})

// The walk reads a parameter as what its callers pass until its first reassignment, and
// a name within the tags its tests prove (summary/index.js `pre`, `refined`).
test('summary: an assignment under an `if` ends the parameter\'s incoming kind and the proofs around it', () => {
  const show = `let show = (v) => v === null ? 'null' : v === undefined ? 'undef' : typeof v === 'function' ? 'fn' : typeof v === 'object' ? 'obj' + v.x : typeof v + v`
  const set = `if (typeof o === 'number') o = { x: o }`
  const bodies = {
    'a try body, read after': `try { ${set} } catch (e) { } return show(o)`,
    'a try body, read in it': `try { ${set}; return show(o) } catch (e) { return 'c' }`,
    'a try body, read in the handler': `try { ${set}; if (t) throw 1; return 'n' } catch (e) { return show(o) }`,
    'a handler, read after': `try { if (t) throw 1 } catch (e) { ${set} } return show(o)`,
    'a handler, read in it': `try { if (t) throw 1; return 'n' } catch (e) { ${set}; return show(o) }`,
    'a finalizer, read after': `try { } finally { ${set} } return show(o)`,
    'a try body, read in the finalizer': `let r = 'n'; try { ${set} } finally { r = show(o) } return r`,
    'a try in a try': `try { try { ${set} } finally { t = 0 } } catch (e) { } return show(o)`,
    'a labelled block, read in it': `blk: { ${set}; if (t > 5) break blk; return show(o) } return 'b'`,
    'a labelled block, read after': `blk: { ${set}; if (t > 5) break blk } return show(o)`,
    'a loop, read after': `for (let i = 0; i < 1; i++) { ${set} } return show(o)`,
    'both arms in a try': `try { if (t) o = { x: 1 }; else o = 'e' } catch (e) { } return show(o)`,
    'an else in a try': `try { if (typeof o === 'number') o = { x: o }; else o = 3 } catch (e) { } return show(o)`,
    'under a guard that leaves, in a try': `if (typeof o !== 'number') return 'x'; try { ${set} } catch (e) { } return show(o)`,
    'under a guard that leaves, in a labelled block': `if (typeof o !== 'number') return 'x'; blk: { ${set}; if (t > 5) break blk; return show(o) } return 'b'`,
    'in an arm of the same test, in a try': `if (typeof o === 'number') { try { ${set} } catch (e) { } return show(o) } return 'x'`,
    'null under a guard against null': `if (o == null) return 'n'; if (typeof o === 'number') o = null; return show(o)`,
    'null under a guard against null, in a try': `if (o == null) return 'n'; try { if (typeof o === 'number') o = null } catch (e) { } return show(o)`,
    'zero under a guard against falsy': `if (!o) return 'f'; if (typeof o === 'number') o = 0; return show(o) + (o ? 'T' : 'F')`,
  }
  const mains = [`f(7, 1) + '|' + f((a) => a + 1, 1)`, `f(7, 1) + '|' + f('s', 1)`, `f(7, 1) + '|' + f(null, 1)`]
  for (const [name, body] of Object.entries(bodies)) for (const main of mains) {
    const src = `${show}\nlet f = (o, t) => { ${body} }\nexport let main = () => ${main}`
    const want = oracle(src).main()
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.main(), want, `${name}: ${main}, O${optimize}`)
  }
  // what the callee is told, whatever the level inlines
  summarize(`${show}\nexport let f = (o, t) => { try { ${set} } catch (e) { } return show(o) }\nexport let main = () => f(7, 1) + f((a) => a + 1, 1)`)
  ok(hasTag(kindOf('show', 'v'), K.OBJECT), 'the object a try body assigns reaches the call after it')
  summarize(`${show}\nexport let f = (o) => { if (o == null) return 'n'; if (typeof o === 'number') o = null; return show(o) }\nexport let main = () => f(7) + f('s')`)
  ok(hasTag(kindOf('show', 'v'), K.NULLISH), 'the null an arm assigns reaches the call past a guard against null')
})

// What a call hands on beside an own member of its name: of any kind to the summary, and still the program's
// object, which a store through it reaches (`method`, `besideUnseen`).
test('summary: a value handed on by a builtin whose name some receiver holds as its own is stored through', () => {
  const put = `const put = (x, name, f) => { if (name) x.at = f; else x.pop = f }`
  const rows = {
    'an element by at, a slot of several kinds': `${put}
      const scopes = [], open = () => { scopes.push([null, null, null]) }
      const bind = (name, v) => { const f = scopes.at(-1); if (v) (f[1] ||= new Map()).set(name, v) }
      const say = (name) => { (scopes[scopes.length - 1][2] ||= new Set()).add(name) }
      const forget = (name) => { for (const s of scopes) s[1]?.delete(name) }
      export let f = (n) => { const xs = [1]; put(n > 90 ? {} : xs, true, () => 7); open()
        for (let i = 0; i < n; i++) { bind('m' + i, [i]); say('s' + i) }
        forget('m3'); const m = scopes[0][1]; return [m.size, scopes[0][2].size, m.has('m3'), m.has('m2'), xs.at(0)].join() }`,
    'an element by pop': `${put}
      const list = [{ k: 1 }], last = () => { const o = list.pop(); o.k = 'text'; list.push(o) }
      export let f = (n) => { const xs = [1]; put(n > 90 ? {} : xs, false, () => 7); last(); return [list[0].k, typeof list[0].k, list[0].k === 'text', xs.pop()].join() }`,
    'what a getter and a method answer': `class A { constructor() { this.o = { k: 1 } } get g() { return this.o } m() { return this.o } }
      const own = (x, name, f) => { if (name) x.g = f; else x.m = f }
      export let f = (n) => { const a = new A(), b = new A(), c = {}; own(c, n > 90, () => 7); a.m().k = 'text'; b.g.k = 'u'; return [a.o.k, typeof a.o.k, b.o.k + 1, c.m()].join() }`,
    'what a stored closure answers': `const hold = { k: 1 }, own = (x, f) => { x.get = f }, ask = (o) => o.get()
      export let f = (n) => { const o = { a: 1 }; own(o, () => hold); o.get().k = 'text'; ask(n > 90 ? 5 : o).k += '!'; return [hold.k, typeof hold.k, hold.k + 1].join() }`,
  }
  for (const [name, src] of Object.entries(rows)) {
    const want = oracle(src).f(6)
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(6), want, `${name}, O${optimize}`)
  }
})

test('summary: a method no primitive has answers nothing, of one kind as of several, and sees no argument', () => {
  const program = (v) => `export const f = (n) => { const made = { a: n, b: 'b' + n }; let r = 5, v = ${v}; if (n > 1) r = v.slice(made); if (n > 2) r = v.push(made); return typeof r + made.a + made.b }
    export const g = (n) => { try { return f(n) } catch (e) { return e instanceof TypeError } }`
  // (a string has a slice: that one alone answers a string)
  for (const [v, of] of Object.entries({ 'n * 2': K.NUMBER, 'n > 1': K.NUMBER, 'n > 1 ? 1 : true': K.NUMBER, "'a' + n": K.ANY, "n > 1 ? 1 : 'a' + n": K.ANY })) {
    const src = program(v)
    summarize(src)
    is(tagOf(kindOf('f', 'r')), of, `${v}: what the call answers`)
    if (of === K.ANY) ok(!hasTag(kindOf('f', 'r'), K.OBJECT), `${v}: a string or a number`)
    ok(paramOf(kindOf('f', 'made')) !== UNKNOWN, `${v}: the argument keeps its shape`)
    const want = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size')) for (const n of [1, 2, 3]) is(jz(src, { optimize }).exports.g(n), want.g(n), `${v}, O${optimize}: g(${n})`)
  }
})

// An exported parameter the program reads as a Number is one in every later summary of the compile, which starts from
// what the one before it held; where a rewrite took the last such use with it, the parameter is any value again.
if (!onKernel()) test('summary: an exported parameter held a Number stays one as long as a use asks for it', () => {
  const src = (rest) => `let r = [1, 2]
    export let f = (x) => { if (!Array.isArray(r)) return x * 2; ${rest} }`
  const held = (rest) => { compileInProcess(src(rest)); return ctx.summary.numericEntries.map(([fn]) => fn).join() }
  is(held('return x * 3'), 'f', 'a use is left')
  is(held('return 7'), '', 'none is left')
  for (const [rest, args] of [['return x * 3', [5, '5', null, undefined, true]], ['return typeof x', [5, 'text', null, undefined, true]]])
    for (const optimize of levels(0, 2, 3)) for (const x of args)
      is(jz(src(rest), { optimize }).exports.f(x), oracle(src(rest)).f(x), `${rest} of ${String(x)}, O${optimize}`)
})

// What asks for the parameter as a Number may read it out of an array. Held a Number from the start of the solve, it
// leaves the array one of Numbers, whose readers are asked all the same.
if (!onKernel()) test('summary: an exported parameter an array carries to its reader stays a Number in every later summary', () => {
  const PUT = {
    'stored through an alias': 'const a = [1, 2, 3], b = a; b[0] = n', 'in a literal': 'const a = [n, 2, 3]', 'pushed by a helper': 'const a = [1, 2]; put(a, n)', 'by a closure': 'const a = [1, 2, 3], g = () => { a[1] = n }; g()',
    'joined with a number': 'const a = [1, 2, 3]; a[0] = m > 1 ? n : 4', 'in a row': 'const g = [[1, 2], [3, 4]]; g[1][0] = n; const a = g[1]', 'in the module\'s own': 'G[0] = n; const a = G',
  }
  const READ = { 'computed with': ['a.forEach((x, i) => { a[i] = x * 2 }); return a[0] - 1', true], 'summed': ['let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s', true], 'handed to the host': ['return a', false], 'its one element': ['return a[0]', false], 'asked what it is': ['return typeof a[0]', false] }
  for (const [put, p] of Object.entries(PUT)) for (const [read, [r, asks]] of Object.entries(READ)) {
    compileInProcess(`const G = [1, 2, 3], put = (a, v) => a.push(v)\nexport let f = (n, m) => { ${p}; ${r} }`, { optimize: 2 })
    is(ctx.summary.numericEntries.some(([, name]) => name.startsWith('n')), asks, `${put}, ${read}`)
  }
})

// A field of a record read whole is asked for as what it holds. Given `n` a Number, a field it reaches and that takes a string
// too says so, where of an entry of any kind it says nothing: the list the earlier summary found was then lost for good.
if (!onKernel()) test('summary: exported parameters a field holds beside a string stay Numbers in every later summary', () => {
  compileInProcess(`const setValue = (v, t) => ({ startTime: t, type: 'setValue', value: v })
const expRamp = (v, t, i) => ({ endTime: t, insertTime: i, type: 'exponentialRampToValue', value: v })
const linRamp = (v, t, i) => ({ endTime: t, insertTime: i, type: 'linearRampToValue', value: v })
const target = (v, t, c) => ({ startTime: t, target: v, timeConstant: c, type: 'setTarget' })
const mk = (k) => k % 4 === 0 ? setValue(k, k) : k % 4 === 1 ? expRamp(k, k + 1, k) : k % 4 === 2 ? linRamp(k, k + 2, k) : target(k, k + 3, 0.5)
export let keyed = (n) => { const e = mk(n), key = n > 1 ? 'type' : 'value'; e[key] = 'setValue'; return e.type === 'setValue' ? 1 : 0 }
export let copied = (n) => { const e = { ...mk(n) }; return e.type === 'linearRampToValue' ? 1 : 0 }`, { optimize: 2 })
  is(ctx.summary.numericEntries.map(([fn]) => fn).join(), 'keyed,copied')
})
