import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { batch, jz, compile, oracle } from './util.js'
import { onWasi, levels } from './_matrix.js'

const run = code => jz(code).exports.f()
const same = (actual, expected) => {
  if (Number.isNaN(expected)) return ok(Number.isNaN(actual))
  return is(actual, expected)
}
// Several standalone programs as one compile, each called once.
const runMany = (srcs) => batch(srcs).map(f => f())

test('Date.UTC: default fields and year offset', () => {
  const [r0, r1, r2, r3] = runMany([
    'export let f = () => Date.UTC(1970)',
    'export let f = () => Date.UTC(2016, 6, 5, 15, 34, 45, 876)',
    'export let f = () => Date.UTC(70, 0)',
    'export let f = () => Date.UTC(100, 0)',
  ])
  same(r0, 0)
  same(r1, 1467732885876)
  same(r2, 0)
  same(r3, -59011459200000)
})

test('Date.UTC: overflow and non-integer values', () => {
  const [r0, r1, r2, r3] = runMany([
    'export let f = () => Date.UTC(2016, 12, 1)',
    'export let f = () => Date.UTC(2016, -1, 1)',
    'export let f = () => Date.UTC(1970.9, 0.9, 1.9, 0.9, 0.9, 0.9, 0.9)',
    'export let f = () => Date.UTC(-1970.9, -0.9, -0.9, -0.9, -0.9, -0.9, -0.9)',
  ])
  same(r0, 1483228800000)
  same(r1, 1448928000000)
  same(r2, 0)
  same(r3, -124334438400000)
})

test('Date.UTC: NaN and TimeClip', () => {
  const [r0, r1, r2, r3, r4] = runMany([
    'export let f = () => Date.UTC()',
    'export let f = () => Date.UTC(NaN, 0)',
    'export let f = () => Date.UTC(1970, NaN)',
    'export let f = () => Date.UTC(275760, 8, 13, 0, 0, 0, 0)',
    'export let f = () => Date.UTC(275760, 8, 13, 0, 0, 0, 1)',
  ])
  same(r0, NaN)
  same(r1, NaN)
  same(r2, NaN)
  same(r3, 8640000000000000)
  same(r4, NaN)
})

test('Date.parse: date strings', () => {
  const [r0, r1, r2] = runMany([
    'export let f = () => Date.parse("2024-01-01T00:00:00Z")',
    'export let f = () => Date.parse("2024-06-05")',
    'export let f = () => Date.parse("not a date")',
  ])
  same(r0, 1704067200000)
  same(r1, Date.UTC(2024, 5, 5))
  same(r2, NaN)
})

test('Date.parse: the time and offset of a date-time string', () => {
  const { exports: { f, iso } } = jz(`
    export let f = (s) => Date.parse(s)
    export let iso = (s) => new Date(s).toISOString()
  `)
  for (const [s, ms] of [
    ['2024-02-29T10:20:30Z', 1709202030000],
    ['2024-02-29T10:20Z', 1709202000000],
    ['2024-02-29T10:20:30.123Z', 1709202030123],
    ['2024-02-29T10:20:30.5Z', 1709202030500],
    ['2024-02-29T10:20:30.123456Z', 1709202030123],
    ['2024-02-29T10:20:30+05:30', 1709182230000],
    ['2024-02-29T10:20:30-08:00', 1709230830000],
    ['2024-02-29T24:00:00Z', 1709251200000],
    ['2024-02-29T10:20:30', 1709202030000],   // local time is UTC
    ['2024-02-29 10:20:30', 1709202030000],
    ['2024', 1704067200000],
    ['2024-02', 1706745600000],
    ['0099-01-01', -59042995200000],
    ['+012024-01-01T00:00:00Z', 317273587200000],
    ['-000001-01-01T00:00:00Z', -62198755200000],
    ['-000000-01-01T00:00:00Z', NaN],
    ['2024-02-29T24:00:00.001Z', NaN],
    ['2024-02-29T10:60Z', NaN],
    ['2024-02-29T10:20:60Z', NaN],
    ['2024-02-29T10:20:30.Z', NaN],
    ['2024-02-29T10:20:30+24:00', NaN],
    ['2024-02-29T10', NaN],
    ['2024-02-29T10:20:30Zx', NaN],
    ['', NaN],
  ]) is(f(s), ms, s)
  is(iso('2024-02-29T10:20:30.123+01:00'), '2024-02-29T09:20:30.123Z')
})

test('Date object: getTime and valueOf', () => {
  const [r0, r1, r2, r3] = runMany([
    'export let f = () => { let d = new Date(0); return d.getTime() }',
    'export let f = () => { let d = new Date(12345); return d.getTime() }',
    'export let f = () => { let d = new Date(0); return d.valueOf() }',
    'export let f = () => { let d = new Date(NaN); return d.getTime() }',
  ])
  same(r0, 0)
  same(r1, 12345)
  same(r2, 0)
  same(r3, NaN)
})

test('Date object: proven-receiver .valueOf()/.getTime() compares correctly against a NUMBER literal', () => {
  // kind-traits.js methodValType's `.valueOf() -> receiver kind` rule is
  // right for every OTHER type (jz's valueOf is a receiver passthrough,
  // module/string.js) but wrong for Date: `.valueOf()` returns the
  // timestamp, a NUMBER, never the receiver. Pre-existing and independent of
  // the unresolved-dispatch pins below — a PROVEN Date never reaches the
  // unresolved path at all (tryStaticDispatch's `.date:valueOf` dispatches
  // it directly) — so `d.valueOf() === n` folded unsound (false) even for a
  // fully statically-known Date, on EVERY optimize level, until
  // kind-traits.js's own VAL.DATE carve-out landed.
  const [r0, r1] = runMany([
    'export let f = () => { let d = new Date(1234567890000); return d.valueOf() === 1234567890000 }',
    'export let f = () => { let d = new Date(1234567890000); return d.getTime() === 1234567890000 }',
  ])
  is(r0, true)
  is(r1, true)
})

test('Date object: unresolved-vt receiver .valueOf() discriminates Date from plain object/array (.work/archive/printer-trio.md residual)', () => {
  // The printer-trio fix (module/date.js) deleted date.js's flat `.valueOf`
  // override so every OTHER unresolved-type receiver's `.valueOf()` stopped
  // reading garbage (array[0]'s bits as f64) — but left an
  // unresolved-but-ACTUALLY-Date receiver undiscriminated: `.valueOf()` fell
  // through to string.js's identity fallback (the Date itself, not its
  // timestamp).
  const src = `
    export let f = (which) => {
      let items = [new Date(1234567890000), {}, [7, 8, 9]]
      let x = items[which]
      return x.valueOf()
    }
    export let isIdentity = (which) => {
      let items = [new Date(1234567890000), {}, [7, 8, 9]]
      let x = items[which]
      return x.valueOf() === x
    }
  `
  const { exports: e } = jz(src)
  is(e.f(0), 1234567890000, 'unresolved-but-actually-Date: valueOf() returns the timestamp, not identity')
  is(e.isIdentity(1), true, 'unresolved-but-actually-object: valueOf() still returns identity')
  is(e.isIdentity(2), true, 'unresolved-but-actually-array: valueOf() still returns identity')
})

test('Date object: unresolved-vt receiver .valueOf() via a shared dispatch function', () => {
  // Same discrimination, named-helper-function shape: a function called with
  // BOTH a Date and a plain object at different call sites keeps its
  // parameter's vt genuinely unresolved inside the function body.
  const src = `
    function unresolvedValueOf(x) { return x.valueOf() }
    export let f = () => {
      let d = new Date(1234567890000)
      let o = {}
      return unresolvedValueOf(d) === 1234567890000 && unresolvedValueOf(o) === o
    }
  `
  for (const optimize of levels(false, 1, 2, 3))
    is(jz(src, { optimize }).exports.f(), true, `Date brand survives a shared helper at O${optimize || 0}`)
})

test('Date object: unresolved .getTime() discriminates Date and rejects non-Date receivers', () => {
  const src = `
    export let f = (which) => {
      let items = [new Date(1234567890000), [111, 222, 333]]
      let x = items[which]
      return x.getTime()
    }
  `
  for (const optimize of levels(false, 2, 3)) {
    const { exports: e } = jz(src, { optimize })
    is(e.f(0), 1234567890000, `O${optimize || 0}: unresolved runtime Date takes the aux-discriminated emitter`)
    throws(() => e.f(1), err => err instanceof TypeError, `O${optimize || 0}: unresolved runtime array throws instead of reading element 0`)
  }
})

test('Date object: guarded no-arg Date methods preserve ignored argument effects', () => {
  const src = `
    let n = 0
    function bump() { n = n + 1; return 7 }
    export let f = (which) => {
      let items = [new Date(1234567890000), [111, 222, 333], null]
      let x = items[which]
      try { x.getTime(bump()) } catch (e) {}
      return n
    }
  `
  for (const optimize of levels(false, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    is(f(0), 1, `O${optimize || 0}: Date branch evaluates ignored args once`)
    is(f(1), 2, `O${optimize || 0}: non-callable branch evaluates args before throwing`)
    is(f(2), 2, `O${optimize || 0}: nullish property read throws before evaluating args`)

    const proven = jz(`let n = 0; function bump() { n++; return 1 }
      export let f = () => { let d = new Date(0); d.getTime(bump()); return n }`, { optimize }).exports
    is(proven.f(), 1, `O${optimize || 0}: statically-proven Date also evaluates ignored args once`)

    const spread = jz(`let n = 0; function bump() { n++; return 1 }
      export let f = () => { let d = new Date(0); d.getTime(...[bump()]); return n }`, { optimize }).exports
    is(spread.f(), 1, `O${optimize || 0}: ignored spread is iterated once`)
  }
})

test('Date object: every zero-arg Date-only flat emitter uses the aux guard', () => {
  const src = `export let f = (which) => {
    let items = [new Date(0), [2024]]
    let x = items[which]
    return x.getUTCFullYear()
  }`
  const { f } = jz(src).exports
  is(f(0), 1970)
  throws(() => f(1), err => err instanceof TypeError)
})

test('Date object: unresolved host Date falls through to external method dispatch', () => {
  if (onWasi()) return
  const { f } = jz('export let f = x => x.getTime()').exports
  is(f(new Date(321)), 321)
})

test('Date object: unresolved argument-taking Date methods preserve args and discriminate', () => {
  // A spread hands each place its own argument, the date's own method or one an object holds.
  const spread = `const set = (x, args) => x.setUTCHours(...args) + '|' + x.getTime()
    export let f = (n) => set(n > 5 ? { setUTCHours: (h, m) => h + ':' + m, getTime: () => 1 } : new Date(0), n % 2 ? [n] : [n, 30])`
  const spreads = oracle(spread).f
  for (const optimize of levels(false, 2, 3)) {
    const { f } = jz(spread, { optimize }).exports
    for (const n of [1, 2, 7, 8]) is(f(n), spreads(n), `O${optimize || 0}: a spread of ${n % 2 ? 1 : 2} into a setter of ${n > 5 ? 'an object' : 'a date'}`)
  }
  const src = `export let f = (which, n) => {
    let items = [new Date(0), [111]]
    let x = items[which]
    return x.setTime(n)
  }`
  for (const optimize of levels(false, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    is(f(0, 999), 999, `O${optimize || 0}: runtime Date setter receives its argument`)
    throws(() => f(1, 999), err => err instanceof TypeError,
      `O${optimize || 0}: non-Date setter receiver throws after argument evaluation`)
  }
})

test('Date object: setTime', () => {
  const [r0, r1, r2, r3, r4] = runMany([
    'export let f = () => { let d = new Date(0); d.setTime(999); return d.getTime() }',
    'export let f = () => { let d = new Date(0); return d.setTime(999) }',
    'export let f = () => { let d = new Date(0); d.setTime(NaN); return d.getTime() }',
    'export let f = () => { let d = new Date(0); d.setTime(8640000000000000); return d.getTime() }',
    'export let f = () => { let d = new Date(0); d.setTime(8640000000000001); return d.getTime() }',
  ])
  same(r0, 999)
  same(r1, 999)
  same(r2, NaN)
  same(r3, 8640000000000000)
  same(r4, NaN)
})

test('Date object: TimeClip in constructor', () => {
  const [r0, r1] = runMany([
    'export let f = () => { let d = new Date(8640000000000001); return d.getTime() }',
    'export let f = () => { let d = new Date(-8640000000000001); return d.getTime() }',
  ])
  same(r0, NaN)
  same(r1, NaN)
})

test('Date object: no-arg constructor uses current time', () => {
  const before = Date.now()
  const actual = run('export let f = () => { let d = new Date(); return d.getTime() }')
  const after = Date.now()
  // On wasi the wasm reads `clock_time_get` — a different clock from the host's
  // Date.now() — and the skew between them can exceed this µs-scale bracket, so
  // sanity-check a plausible current epoch-ms (≈2024–2096) instead. On the JS host
  // both sides share one clock, so the exact bracket holds.
  if (onWasi()) ok(actual > 1.7e12 && actual < 4e12)
  else ok(actual >= before && actual <= after)
})

test('Date object: date-only string constructor', () => {
  const [r0, r1, r2] = runMany([
    'export let f = () => { let d = new Date("2024-06-05"); return d.getTime() }',
    'export let f = () => { let d = new Date("2024-06-05"); return d.getUTCDay() }',
    'export let f = () => { let d = new Date("not a date"); return d.getTime() }',
  ])
  same(r0, Date.UTC(2024, 5, 5))
  same(r1, 3)
  same(r2, NaN)
})

test('Date object: multi-arg constructor uses UTC-backed fields', () => {
  const [r0, r1] = runMany([
    'export let f = () => { let d = new Date(2025, 0, 15, 10, 30); return d.getTime() }',
    'export let f = () => { let d = new Date(70, 0, 1); return d.getTime() }',
  ])
  same(r0, Date.UTC(2025, 0, 15, 10, 30))
  same(r1, Date.UTC(70, 0, 1))
})

test('Date UTC getters', () => {
  const r = run(`export let f = () => {
    let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123))
    return [
      d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCDay(),
      d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()
    ]
  }`)
  same(r[0], 2025)
  same(r[1], 0)
  same(r[2], 15)
  same(r[3], 3)
  same(r[4], 10)
  same(r[5], 30)
  same(r[6], 45)
  same(r[7], 123)
})

test('Date UTC full year compile includes transitive date helpers', () => {
  ok(compile('export let f = () => new Date(0).getUTCFullYear()'))
})

test('Date UTC getters: NaN date', () => {
  const r = run(`export let f = () => {
    let d = new Date(NaN)
    return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCDay()]
  }`)
  ok(Number.isNaN(r[0]))
  ok(Number.isNaN(r[1]))
  ok(Number.isNaN(r[2]))
  ok(Number.isNaN(r[3]))
})

test('Date local getters: UTC-backed aliases', () => {
  const r = run(`export let f = () => {
    let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123))
    return [d.getFullYear(), d.getMonth(), d.getDate(), d.getDay()]
  }`)
  same(r[0], 2025)
  same(r[1], 0)
  same(r[2], 15)
  same(r[3], 3)
})

test('Date local time getters: UTC-backed aliases', () => {
  const r = run(`export let f = () => {
    let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123))
    return [d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]
  }`)
  same(r[0], 10)
  same(r[1], 30)
  same(r[2], 45)
  same(r[3], 123)
})

test('Date local time getters: epoch zero does not throw', () => {
  const [r0, r1, r2, r3, r4] = runMany([
    'export let f = () => { let d = new Date(0); return d.getHours() }',
    'export let f = () => { let d = new Date(0); return d.getUTCHours() }',
    'export let f = () => { let d = new Date(0); return d.getMinutes() }',
    'export let f = () => { let d = new Date(0); return d.getSeconds() }',
    'export let f = () => { let d = new Date(0); return d.getMilliseconds() }',
  ])
  same(r0, 0)
  same(r1, 0)
  same(r2, 0)
  same(r3, 0)
  same(r4, 0)
})

test('Date local time getters: NaN date propagates NaN', () => {
  const r = run(`export let f = () => {
    let d = new Date(NaN)
    return [d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]
  }`)
  ok(Number.isNaN(r[0]))
  ok(Number.isNaN(r[1]))
  ok(Number.isNaN(r[2]))
  ok(Number.isNaN(r[3]))
})

test('Date object: relational comparison uses time value', () => {
  const [r0, r1] = runMany([
    'export let f = () => { let a = new Date(0); let b = new Date(1); return a < b ? 1 : 0 }',
    'export let f = () => { let a = new Date(2); let b = new Date(1); return a > b ? 1 : 0 }',
  ])
  same(r0, 1)
  same(r1, 1)
})

test('Date UTC setters: time components', () => {
  const r = run(`export let f = () => {
    let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123))
    let ret = d.setUTCHours(5)
    let h = d.getUTCHours()
    d.setUTCMinutes(15)
    let m = d.getUTCMinutes()
    d.setUTCSeconds(30)
    let s = d.getUTCSeconds()
    d.setUTCMilliseconds(500)
    let ms = d.getUTCMilliseconds()
    return [ret, h, m, s, ms]
  }`)
  same(r[0], Date.UTC(2025, 0, 15, 5, 30, 45, 123))
  same(r[1], 5)
  same(r[2], 15)
  same(r[3], 30)
  same(r[4], 500)
})

test('Date UTC setters: date components', () => {
  const r = run(`export let f = () => {
    let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123))
    d.setUTCDate(20)
    let day = d.getUTCDate()
    d.setUTCMonth(5)
    let m = d.getUTCMonth()
    d.setUTCFullYear(2030)
    let y = d.getUTCFullYear()
    return [day, m, y]
  }`)
  same(r[0], 20)
  same(r[1], 5)
  same(r[2], 2030)
})

test('Date UTC setters: optional args and defaults', () => {
  const r = run(`export let f = () => {
    let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123))
    d.setUTCHours(5, 15)
    return [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()]
  }`)
  same(r[0], 5)
  same(r[1], 15)
  same(r[2], 45)
  same(r[3], 123)
})

test('Date UTC setters: setUTCFullYear resets NaN to 0', () => {
  const r = run(`export let f = () => {
    let d = new Date(NaN)
    d.setUTCFullYear(2025)
    return [d.getTime(), d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]
  }`)
  same(r[0], Date.UTC(2025, 0, 1, 0, 0, 0, 0))
  same(r[1], 2025)
  same(r[2], 0)
  same(r[3], 1)
})

test('Date UTC setters: NaN propagation', () => {
  const [r0, r1] = runMany([
    'export let f = () => { let d = new Date(0); return d.setUTCHours(NaN) }',
    'export let f = () => { let d = new Date(0); d.setUTCHours(NaN); return d.getTime() }',
  ])
  same(r0, NaN)
  same(r1, NaN)
})

test('Date UTC setters: evaluate receiver once and read slot after arguments', () => {
  const counts = runMany([
    'setUTCFullYear(2024)',
    'setUTCFullYear(2024, 1)',
    'setUTCMonth(5)',
    'setUTCDate(5)',
    'setUTCHours(5)',
    'setUTCMinutes(5)',
    'setUTCSeconds(5)',
    'setUTCMilliseconds(5)',
  ].map(call => `export let f = () => {
    let d = new Date(Date.UTC(2020, 0, 1, 10, 20, 30, 400))
    let c = 0
    function g() { c++; return d }
    g().${call}
    return c
  }`))
  for (const c of counts) same(c, 1)

  const [picked, mutated] = runMany([
    `export let f = () => {
      let a = new Date(Date.UTC(2020, 0, 1))
      let b = new Date(Date.UTC(2025, 6, 15))
      let n = 0
      function pick() { n++; return n === 1 ? a : b }
      pick().setUTCFullYear(2030)
      return [n, a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate()]
    }`,
    `export let f = () => {
      let d = new Date(Date.UTC(2024, 0, 15, 10, 30))
      d.setUTCHours((d.setUTCMinutes(45), 5))
      return [d.getUTCHours(), d.getUTCMinutes()]
    }`,
  ])
  is(picked, [1, 2030, 0, 1])
  is(mutated, [5, 45])
})

// ECMA-262 21.4.4.20 to 21.4.4.28: thisTimeValue is read ahead of the arguments' ToNumber, and a time that was NaN
// stores nothing. V8 (Node 26) reads it after the year's ToNumber in setUTCFullYear; JavaScriptCore as written here.
test('Date UTC setters: the time is read ahead of an argument\'s valueOf, which may set the same date', () => {
  const calls = ['setUTCDate(o)', 'setUTCMonth(o)', 'setUTCMonth(1, o)', 'setUTCHours(o)', 'setUTCHours(1, o)', 'setUTCMinutes(o)', 'setUTCMinutes(1, 2, o)', 'setUTCSeconds(o)', 'setUTCMilliseconds(o)', 'setUTCFullYear(2001, 1, o)']
  const src = (call) => `(t) => {
    const d = new Date(t), o = { valueOf() { d.setTime(0); return 5 } }
    const r = d.${call}
    return [r, d.getTime()]
  }`
  batch(calls.map((call) => `export let f = ${src(call)}`)).forEach((f, i) => {
    if (calls[i].startsWith('setUTCFullYear')) return is(f(1e12), Array(2).fill(Date.UTC(2001, 1, 5, 1, 46, 40)), calls[i])
    for (const t of [1e12, NaN]) is(f(t), new Function(`return ${src(calls[i])}`)()(t), `${calls[i]} of ${t}`)
  })
})

test('Date toISOString', () => {
  const [r0, r1] = runMany([
    'export let f = () => { let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123)); return d.toISOString() }',
    'export let f = () => { let d = new Date(0); return d.toISOString() }',
  ])
  same(r0, '2025-01-15T10:30:45.123Z')
  same(r1, '1970-01-01T00:00:00.000Z')
})

test('Date toUTCString', () => {
  const [r0, r1, r2] = runMany([
    'export let f = () => { let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 0)); return d.toUTCString() }',
    'export let f = () => { let d = new Date(0); return d.toUTCString() }',
    'export let f = () => { let d = new Date(NaN); return d.toUTCString() }',
  ])
  same(r0, 'Wed, 15 Jan 2025 10:30:45 GMT')
  same(r1, 'Thu, 01 Jan 1970 00:00:00 GMT')
  same(r2, 'Invalid Date')
})

test('Date toUTCString: leap year', () => {
  same(run('export let f = () => { let d = new Date(Date.UTC(2024, 1, 29, 0, 0, 0, 0)); return d.toUTCString() }'), 'Thu, 29 Feb 2024 00:00:00 GMT')
})

test('Date toISOString: expanded years (sign + 6 digits)', () => {
  // spec DateString: years outside [0, 9999] carry an explicit sign and 6-digit padding
  const [r0, r1, r2] = runMany([
    'export let f = () => new Date(8640000000000000).toISOString()',
    'export let f = () => new Date(-8640000000000000).toISOString()',
    'export let f = () => new Date(Date.UTC(-1, 11, 31, 23, 59, 59, 999)).toISOString()',
  ])
  same(r0, '+275760-09-13T00:00:00.000Z')
  same(r1, '-271821-04-20T00:00:00.000Z')
  same(r2, '-000001-12-31T23:59:59.999Z')
})

test('Date toJSON', () => {
  const [r0, r1, r2] = runMany([
    'export let f = () => { let d = new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123)); return d.toJSON() }',
    'export let f = () => new Date(NaN).toJSON()',
    'export let f = () => JSON.stringify(new Date(NaN).toJSON())',
  ])
  same(r0, '2025-01-15T10:30:45.123Z')
  same(r1, null)
  same(r2, 'null')
})

test('Date toDateString / toTimeString', () => {
  const [r0, r1, r2, r3, r4, r5, r6, r7] = runMany([
    'export let f = () => new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123)).toDateString()',
    'export let f = () => new Date(Date.UTC(2025, 0, 5)).toDateString()',
    'export let f = () => new Date(8640000000000000).toDateString()',
    'export let f = () => new Date(Date.UTC(-1, 11, 31)).toDateString()',
    'export let f = () => new Date(NaN).toDateString()',
    'export let f = () => new Date(Date.UTC(2025, 0, 15, 10, 30, 45, 123)).toTimeString()',
    'export let f = () => new Date(0).toTimeString()',
    'export let f = () => new Date(NaN).toTimeString()',
  ])
  same(r0, 'Wed Jan 15 2025')
  same(r1, 'Sun Jan 05 2025')
  same(r2, 'Sat Sep 13 275760')
  same(r3, 'Fri Dec 31 -0001')
  same(r4, 'Invalid Date')
  same(r5, '10:30:45 GMT+0000 (Coordinated Universal Time)')
  same(r6, '00:00:00 GMT+0000 (Coordinated Universal Time)')
  same(r7, 'Invalid Date')
})

// A time value that is no time (NaN, an infinity, a millisecond past +-8.64e15: 21.4.1.31
// TimeClip) has no ISO string: toISOString throws a RangeError (21.4.4.36 step 4), which a
// catch sees; toJSON answers null for it (21.4.4.37), JSON.stringify writes null, and
// toUTCString and toString answer "Invalid Date" (21.4.4.43, 21.4.4.41). Against Node.
test('Date: an invalid time value throws from toISOString and reads "Invalid Date" elsewhere', () => {
  const src = `const show = (f) => { try { return String(f()) } catch (e) { return e.name + ': ' + e.message + ' ' + (e instanceof RangeError) } }
    export let iso = (x) => show(() => new Date(x).toISOString())
    export let json = (x) => show(() => new Date(x).toJSON())
    export let str = (x) => show(() => JSON.stringify({ d: new Date(x) }))
    export let utc = (x) => show(() => new Date(x).toUTCString())
    export let text = (x) => show(() => { const d = new Date(x); return d.getTime() === d.getTime() ? 'a time' : String(d) })
    export let caught = (x) => { let n = 0; for (let i = 0; i < 3; i++) { try { new Date(i === 1 ? x : 0).toISOString(); n += 1 } catch (e) { n += e instanceof RangeError ? 10 : 100 } } return n }`
  const host = oracle(src)
  const values = [NaN, Infinity, -Infinity, 8640000000000001, -8640000000000001, 8640000000000000, -8640000000000000, 0, 1e12, -1, -62198755200000]
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const mod = jz(src, { optimize }).exports
    for (const x of values) for (const name of ['iso', 'json', 'str', 'utc', 'text', 'caught'])
      is(mod[name](x), host[name](x), `${name}(${x}) O${optimize}`)
  }
})

// ECMA-262 13.10.2: a Date is told by its layout, a class over Date by its own
test('Date: `x instanceof Date` of a value of any kind', () => {
  for (const src of [
    `export let f = () => { const v = [new Date(0), {}, 1, null, undefined, 'a', [1], new Map(), new Error('a')]; return v.map((x) => x instanceof Date).join() }`,
    `export let f = () => { const d = new Date(5); return d instanceof Date ? d.getTime() : -1 }`,
    `export let f = () => { const f = (x) => x instanceof Date ? x.getTime() : typeof x === 'number' ? x + 1 : -1; return [f(new Date(7)), f(3), f('a')].join() }`,
    `export let f = () => { class D extends Date {} const v = [new D(4), new Date(1), {}]; return v.map((x) => (x instanceof Date) + ',' + (x instanceof D)).join() }`,
    `export let f = () => { const clone = (o) => o instanceof Date ? new Date(o.getTime()) : Array.isArray(o) ? o.map(clone) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, clone(v)])) : o; const c = clone({ a: new Date(9), b: [new Date(8), 2] }); return [c.a.getTime(), c.b[0].getTime(), c.b[1]].join() }`,
    `export let f = () => { const o = { a: 1 }; return o instanceof Date }`,
    `export let f = () => { const f = (x) => { const d = x > 1 ? new Date(x) : null; return !(d instanceof Date) }; return [f(3), f(0)].join() }`,
  ]) for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${optimize}: ${src}`)
})
