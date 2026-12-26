// The pass of word pairs over captured functions, with every rule and without each: a line a function and a rule, what it
// counted before and after. ablate-replay.mjs <captures> <out> <0..3, the quarter of the rules>. Of a probe branch alone.
import { appendFileSync, createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { RULES } from './ablate-rules.mjs'

const T = resolve(import.meta.dirname, '../src/optimize'), [cap, out, q] = process.argv.slice(2)
const SRC = { v: readFileSync(join(T, 'word-values.js'), 'utf8'), p: readFileSync(join(T, 'word-pairs.js'), 'utf8') }
const load = async (i, edits) => {
  const s = { ...SRC }
  for (const [f, a, b] of edits) if (f !== 'c') { if (s[f].split(a).length !== 2) throw Error(`${i}: ${s[f].split(a).length - 1} times: ${a.slice(0, 90)}`); s[f] = s[f].replace(a, () => b) }
  const m = '  let best = measure(), some = false\n', e = '  if (!some) return false\n'
  for (const x of [m, e]) if (s.p.split(x).length !== 2) throw Error('measure')
  s.p = s.p.replace(m, () => m + '  const base = best\n').replace(e, () => '  globalThis.REPORT(base, best, pairs.length)\n' + e)
  mkdirSync(join(T, 'abv'), { recursive: true })
  const fix = (x) => x.replace(/from '\.\/word-values\.js'/, `from './v${i}.js'`).replace(/from '\.\.\//g, "from '../../").replace(/from '\.\/(?!v\d)/g, "from '../")
  writeFileSync(join(T, 'abv', `v${i}.js`), fix(s.v)); writeFileSync(join(T, 'abv', `p${i}.js`), fix(s.p))
  return (await import(join(T, 'abv', `p${i}.js`))).joinWordPairs
}
const all = [['every rule', 0], ...RULES], mine = []
for (let i = 0; i < all.length; i++) if (i % 4 === +q) try { mine.push([i, await load(i, all[i].slice(2)), all[i][2]?.[0] === 'c']) } catch (e) { console.log(all[i][0], e.message) }
const dec = (k, v) => v && typeof v === 'object' && v.$ ? v.$ === 'n' ? BigInt(v.v) : Number(v.v) : v
let rep = null, k = 0
globalThis.REPORT = (base, best, n) => { rep = [base, best, n] }
writeFileSync(out, '')
for await (const line of createInterface({ input: createReadStream(cap) })) {
  k++
  for (const [i, pass, bare] of mine) {
    const { id, fn, facts, words } = JSON.parse(line, dec), name = fn[1]
    const fx = { sets: (c, g) => facts[c]?.sets.includes(g) ?? true, writes: (c) => facts[c]?.writes ?? true, returns: (c) => facts[c]?.returns ?? true }
    rep = null
    let r
    const t = process.cpuUsage()
    try { pass(fn, fx, bare ? new Map() : new Map(Object.entries(words))); r = rep } catch (e) { r = 'ERR ' + e.message.slice(0, 60) }
    const u = process.cpuUsage(t)
    appendFileSync(out, JSON.stringify([id === 'package' ? name.slice(1) : id + ' ' + name, k, all[i][0], r, +((u.user + u.system) / 1000).toFixed(1)]) + '\n')
  }
}
