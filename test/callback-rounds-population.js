// What a callback, a closure held as a value or a loop round a `try` keeps of a round outlives the round, by every way
// a program keeps a value; what it does not keep is given back as the round ends (test/round-memory.js), and the
// program allocates over it before it reads what it kept.
import test from 'tst'
import { population, sampled } from './_population.js'

const PRE = `const L = ['alpha beta gamma', 'beta gamma alpha delta', 'gamma beta beta alpha']
class P { constructor(x) { this.x = x; this.t = [x, x + 1] } sum() { return this.x + this.t[1] } }
let G = null, D = { v: null, w: 0 }; const A = [null, null, null], M = new Map(), Z = new Set(), SM = new Map([['a', { q: [1] }]])
const junk = (i) => { const q = [i, i + 1, i + 2, i + 3]; const o = { a: q, b: 'some text ' + i }; return o.a.length + o.b.length }
const keepIt = (o) => { A[1] = o; return 1 }
`
// what the round makes, and what it keeps of it
const MADE = 'const p = new P(i), t = "text number " + i; s += junk(i);'
const KEEP = {
  nothing: '', 'in a module binding': 'if (i % 5 === 3) G = p;', 'in a field': 'if (i % 5 === 3) D.v = p;', 'in an element': 'if (i % 5 === 2) A[i % 3] = p;', 'in a list': 'if (i % 4 === 1) out.push(p);',
  'a text in a list': 'out.push(t);', 'in a variable': 'if (i === 4) c = p;', 'a text in a variable': 'if (i & 1) c2 = t;', 'a text it adds to': 'c2 += "xy";', 'in a Map': 'M.set(i % 4, p);',
  'in a Set': 'if (i % 6 === 0) Z.add(p.t);', 'under an older object': 'SM.get("a").q = p.t;', 'through a call': 's += keepIt(p);', 'in a closure': 'if (i === 5) fnk = () => p.x + p.t[1];',
  'a number': 's += p.x;', 'in a dictionary of the round': 'const d = {}; d[t] = p.t; d["k" + i] = p.t; s += d[t][1];', 'in a list of the round': 'const l = []; l.push(p); l.push(p.t); if (i === 6) c = l[0]; s += l.length;',
}
const ROUND = {
  forEach: b => `R.forEach((v, i) => { ${b} });`, map: b => `res = R.map((v, i) => { ${b} return p.x + 1 }); s += res.length;`,
  'map to objects': b => `res = R.map((v, i) => { ${b} return { p, t } }); s += res[2].p.t[1] + res[3].t.length;`, 'map to texts': b => `res = R.map((v, i) => { ${b} return i & 1 ? t : L[i % 3] }); s += res.join().length;`,
  filter: b => `res = R.filter((v, i) => { ${b} return p.x % 3 > 0 }); s += res.length;`, reduce: b => `s += R.reduce((a, v, i) => { ${b} return a + p.x }, 0);`,
  'reduce to an object': b => `res = R.reduce((a, v, i) => { ${b} return i & 1 ? p : a }, null); s += res.t[1];`, some: b => `s += R.some((v, i) => { ${b} return p.x > 6 }) ? 1 : 0;`,
  find: b => `s += R.find((v, i) => { ${b} return p.x > 6 });`, 'a round that returns early': b => `R.forEach((v, i) => { if (i === 1) return; ${b} if (i > 7) return; s += p.x });`,
  'a held closure': b => `const g = (i) => { ${b} return p.x }; for (let i = 0; i < 9; i++) s += [g, junk][i % 4 === 0 ? 1 : 0](i);`,
  'a held closure that hands out what it made': b => `const g = (i) => { ${b} return p }; const H = [g, (i) => new P(i + 1)]; for (let i = 0; i < 9; i++) s += H[i & 1](i).sum();`,
  'a loop round a try': b => `for (let i = 0; i < 9; i++) { try { ${b} if (i % 3 === 1) throw p; s += p.x } catch (e) { s += e.t[1]; if (i === 7) G = e } }`,
  'a callback with a try': b => `R.forEach((v, i) => { try { ${b} if (i % 3 === 1) throw p; s += p.x } catch (e) { s += e.t[1] } });`,
  'a callback in a callback': b => `R.forEach((v, j) => { [1, 2].forEach((w) => { const i = j + w; ${b} s += w }) });`,
  'a loop in a held closure': b => `const H = [(n) => { let u = 0; for (let i = 0; i < n; i++) { ${b} u += p.x } return u }, (n) => n]; s += H[n > 1 ? 0 : 1](9);`,
}
const program = (round, keep) => `${PRE}export let f = (n) => { let s = 0, c = null, c2 = 'z', fnk = null, res = null; const out = [], R = []; for (let i = 0; i < 10; i++) R.push(i)
  ${round(MADE + keep)}
  const after = []; for (let i = 0; i < 30; i++) after.push([i, i, i, i, i, i], 'filler ' + i)
  const J = [s, c && c.x, c && c.t[1], c2, fnk ? fnk() : 0, G ? G.x : 0, G ? G.t[1] : 0, D.v ? D.v.t[1] : 0]; for (const a of A) J.push(a ? a.t[1] : 0); for (const a of out) J.push(typeof a === 'string' ? a : a.t[1])
  M.forEach((v, k) => J.push(k, v.t[1])); Z.forEach((v) => J.push(v[1])); J.push(SM.get('a').q[0], after.length, after[4].length)
  return J.join('|') }`
const ALL = Object.entries(ROUND).flatMap(([round, r]) => Object.entries(KEEP).map(([keep, k]) => ({ name: `${round}, kept ${keep}`, src: program(r, k), args: [[3], [4]] })))

test(sampled('callback rounds: what a round keeps outlives it'), () => {
  population('callback rounds', ALL, { configs: [1, 2, 'size', 'speed'], own: ['L', 'P', 'G', 'D', 'A', 'M', 'Z', 'SM', 'junk', 'keepIt'], chunk: 8 })
})
