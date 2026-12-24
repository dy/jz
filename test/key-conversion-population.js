// A member reference is evaluated once where an update or an optional call uses it twice: its receiver, then its key, and
// the key is made a property's name once, after the TypeError of a receiver that is not there (ECMA-262 6.2.5.5 GetValue,
// 6.2.5.6 PutValue, 7.1.19 ToPropertyKey; Test262 holds the order). Node 25 converts a key once for the read and once
// for the write, so the program it runs spells the reference out.
import test from 'tst'
import { population, sampled } from './_population.js'

// [name, the key]
const KEYS = [
  ['an object', "{ toString() { log.push('S'); return 'x' } }"], ['an object with both', "{ valueOf() { log.push('V'); return 'x' }, toString() { log.push('S'); return 'y' } }"],
  ['a number', '1'], ['a name', "'x'"], ['true', 'true'], ['null', 'null'], ['undefined', 'undefined'], ['an array', "['x']"], ['a negative', '-1'], ['a BigInt', '1n'], ['a fraction', '1.5'], ['a string that is an index', "'1'"],
]
// [name, the receiver, whether its members are functions]
const RECEIVERS = [
  ['a literal', '{ x: 0, y: 3, 1: 0 }'], ['one with every name', '{ x: 5, y: 3, 1: 7, true: 4, null: 2 }'], ['a dictionary', 'Object.assign({}, { x: 0 })'], ['an array', '[4, 0, 2]'],
  ['null', 'null', true], ['undefined', 'undefined', true], ['one of functions', '{ x: (v) => v + 10, 1: (v) => v + 20, true: (v) => v + 30 }', true],
]
const V = "(log.push('v'), 9)", A = "(log.push('a'), 1)"
// [name, the form over the key `k`, whether it calls]
const FORMS = [
  ['||=', (k) => `r[${k}] ||= ${V}`], ['&&=', (k) => `r[${k}] &&= ${V}`], ['??=', (k) => `r[${k}] ??= ${V}`], ['+=', (k) => `r[${k}] += ${V}`], ['a step', (k) => `r[${k}]++`], ['a step ahead', (k) => `--r[${k}]`],
  ['an optional call', (k) => `r[${k}]?.(${A})`, true], ['a link and an optional call', (k) => `r?.[${k}]?.(${A})`, true],
]
const run = (r, key, body) => `const f = (at) => { const log = []; const r = ${r}; ${key}; let out
try { out = ${body} } catch (e) { out = e instanceof TypeError ? 'TypeError' : 'another' }
return [out, log.join(''), r == null ? r : r.x, r == null ? r : r[1]] }`
const all = []
RECEIVERS.forEach(([recv, R, fns]) => FORMS.forEach(([form, E, calls]) => {
  if (calls ? !fns : fns && R[0] === '{') return
  // one key whose kind is known where it is made; any of them, told by the argument
  for (const [key, list] of [...KEYS.map(([n, k]) => [n, [k]]), ['any', KEYS.map(([, k]) => k)]]) {
    const pick = list.length === 1 ? `const k = ${list[0]}` : `const k = [${list.join(', ')}][at]`
    const spelled = `(() => { ${form.startsWith('a link') ? 'if (r == null) return undefined' : 'if (r == null) throw new TypeError()'}; const p = typeof k === 'object' && k ? String(k) : k; return ${E('p')} })()`
    all.push({ name: `${form} of ${recv} under ${key}`, args: list.map((_, i) => [i]), src: `export ${run(R, pick, E('k'))}`, node: `export ${run(R, pick, spelled)}` })
  }
}))

test(sampled('a key is a name once, after its receiver: as the specification'), () => population('key conversion', all, { configs: [2], chunk: 13 }))
test(sampled('a key is a name once, after its receiver, at the other levels'), () => population('key conversion, by level', all.filter((_, i) => i % 3 === 0), { configs: [0, 'speed'], chunk: 13 }))
