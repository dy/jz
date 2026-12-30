// A function the language calls by a name of its own, stored under a key only the run knows, is called as one stored
// under the name is (src/member-uses.js, src/summary/index.js); the whole grid: test/run-keys-population.js.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { compile, jz, oracle } from './util.js'
import { levels, onKernel } from './_matrix.js'
import { CALLED, KEPT, program } from './_run-keys.js'

const agree = (src, label, args = [[3]]) => {
  for (const optimize of levels(0, true)) {
    const got = jz(src, { optimize }).exports.f, want = oracle(src).f
    for (const a of args) is(got(...a), want(...a), `${label}, ${optimize}`)
  }
}

test('a function the language calls, under a key of the run: every name, every way to keep it', () => {
  const kept = Object.keys(KEPT)
  Object.keys(CALLED).forEach((called, i) => agree(program(called, kept[i % kept.length]), `${called}, ${kept[i % kept.length]}`))
})

// What a helper stores through a receiver of several shapes is held by any of them: a call of it answers what the
// function does, as a read of it holds the function. The code after such a call was once taken for unreachable.
test('a member put by a helper that serves other shapes too: its call answers, and the code after it runs', () => {
  const PUT = `const put = (t, n, f) => { t[n] = f }; const o = { a: 1 }, u = [3]`
  for (const [label, body] of [
    ['a generator looped', `${PUT}; put(o, 'go', function* () { yield 1; yield k }); put(u, 0, 4); let s = 0; for (const q of o.go()) s += q; return s + u[0]`],
    ['an iterator written out', `${PUT}; put(o, 'go', () => { let i = 0; return { [Symbol.iterator]() { return this }, next: () => ({ done: i++ > 1, value: i }) } }); put(u, 0, 4); let s = 0; for (const q of o.go()) s += q; return s`],
    ['an object read', `${PUT}; put(o, 'go', () => ({ x: 1, y: () => k })); put(u, 0, 4); const r = o.go(); return r == null ? 'none' : r.x + r.y()`],
    ['nothing answered', `${PUT}; put(o, 'go', () => {}); put(u, 0, 4); return o.go() === undefined ? k : 'some'`],
  ]) agree(`export const f = (k) => { ${body} }`, label)
})

// A program that spells such a name but keeps nothing under a key of the run links no conversion.
test('a language name in a text alone links no conversion', () => {
  if (onKernel()) return
  const wat = compile(`export const f = (k) => { const o = { a: k }; return ['toString', 'valueOf'].indexOf(k) + \`\${o}\` }`, { wat: true })
  ok(!/__jz_tp_/.test(wat))
})
