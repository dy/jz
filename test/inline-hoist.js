// A call to a block-bodied function inside an expression moves to a
// declaration of its own just before its statement, and splices there; a
// conditional holding one (`p && f(n)`, `p || f(n)`, `p ? f(n) : 9`) moves as
// an `if` (src/compile/plan/inline.js hoistNestedCalls). Several declarators
// are as many declarations in order: a later one may read an earlier one's
// name, so what it hoists goes just before it, not ahead of the statement
// (the speed tier read `p` before `const p = ...` had set it). Every value is
// a differential against the host.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { run, oracle, wat } from './util.js'

const F = `const f = (n) => { if (n > 2) return 0; return n * 3 }\n`
const CASES = {
  and: `export let run = (n) => { const p = n > 0 ? 7 : 0, e = p && f(n); return e }`,
  or: `export let run = (n) => { const p = n > 1 ? 0 : 5, e = p || f(n); return e }`,
  tern: `export let run = (n) => { const p = n > 0 ? 1 : 0, e = p ? f(n) : 9; return e }`,
  arg: `export let run = (n) => { const p = n * 2, e = 1 + f(p); return e }`,
  let: `export let run = (n) => { let p = n - 1, e = 2 * f(p); return e }`,
  three: `export let run = (n) => { const a = n + 1, b = a * 2, c = 1 + f(b - a); return c }`,
  object: `const parts = (n) => n > 0 ? { k: n } : null
export let run = (n) => { const p = parts(n), e = p && f(n); return String(e) }`,
  module: `const p = 2, e = 1 + f(p)\nexport let run = (n) => e + n`,
}

for (const optimize of levels(0, 1, 2, 3, 'size'))
  test(`inline hoist: a later declarator reads an earlier one at ${optimize}`, () => {
    for (const [name, body] of Object.entries(CASES)) {
      const src = F + body, want = oracle(src).run, got = run(src, { optimize }).run
      for (const n of [0, 1, 2, 3]) is(got(n), want(n), `${name} run(${n}) at ${optimize}`)
    }
  })

test('inline hoist: a call in a later declarator still splices at speed', () => {
  for (const name of ['and', 'arg', 'module'])
    ok(!/call \$f\b/.test(wat(F + CASES[name], { optimize: 'speed' })), `${name}: no call to f`)
})

// A conditional read for its truth alone (an `if`'s test, an operand of `!`, through `&&`,
// `||` and a `?:`'s test) holds a boolean where it moves: `sx && isOdd(y)` held as its value
// is a Number or a boolean, a union whose truth reads a box; held as `!!sx`, then `!!isOdd(y)`,
// it is an i32. The stdlib pow shape: `sx` a sign bit, `isOdd` of two returns.
const PARITY = `function isInteger(x) { return Math.floor(x) === x }
function isEven(x) { return isInteger(x / 2) }
function isOdd(x) {
  if (x > 0) return isEven(x - 1)
  return isEven(x + 1)
}
export let and = (h, y) => { let sx = h >>> 31 | 0; if (sx && isOdd(y)) sx = -1; else sx = 1; return sx * y }
export let or = (h, y) => { const sx = h >>> 31 | 0; return (sx || isOdd(y)) ? 1 : 2 }
export let not = (h, y) => { const sx = h >>> 31 | 0; if (!(sx && isEven(y))) return 3; return 4 }
export let tern = (h, y) => { const sx = h >>> 31 | 0; if (sx ? isOdd(y) : isEven(y)) return 5; return 6 }
export let value = (h, y) => { const sx = h >>> 31 | 0; const v = sx && isOdd(y); return v }`
const HS = [0, 1, -1, 2 ** 31, 2 ** 32 - 1, NaN, 5e-324, -0]
const YS = [3, 4, -3, -4, 2.5, NaN, Infinity, -Infinity, -0, 5e-324, 2 ** 31, 2 ** 32 - 1]

for (const optimize of levels(0, 2, 'speed'))
  test(`inline hoist: a conditional in a test holds a boolean at ${optimize}`, () => {
    const want = oracle(PARITY), got = run(PARITY, { optimize })
    for (const name of ['and', 'or', 'not', 'tern', 'value'])
      for (const h of HS) for (const y of YS) ok(Object.is(got[name](h, y), want[name](h, y)), `${name}(${h}, ${y}) at ${optimize}`)
  })

test('inline hoist: a conditional in a test reads no box at speed', () => {
  const text = wat(PARITY, { optimize: 'speed' })
  for (const name of ['and', 'or', 'not', 'tern']) {
    const at = text.indexOf(`(func $${name}`), body = text.slice(at, text.indexOf('\n  (func', at + 1))
    ok(at >= 0 && !/0x7FF80004|0x7FF80005|0x7FF80002|i64\.const 0x7FF8000000000000/.test(body), `${name}: its temporary's truth tests no box`)
  }
})
