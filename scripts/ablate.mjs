// What the pass of word pairs (src/optimize/word-pairs.js) is given: every function with a seed in the bench corpus, in a
// package of cryptography and in the compiler compiled by itself, its body as JSON and what the pass asks of its calls,
// printed compressed; and the time the pass takes of each compile. Of a probe branch alone, run by scripts/loop-probe.mjs.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..'), WORK = join(tmpdir(), 'ablate'), T = join(WORK, 'tree'), what = process.argv[2]
const ENTRY = "import { make } from './sodium-asm.js'\nconst imp = { a: { a: (a, b, c, d) => 0, b: (p, n) => 0, c: () => 0, d: (n) => 0 } }\nconst S = make(imp), M = new Uint8Array(S.e.buffer)\nS.f()\nconst at = (n) => S.Km(n), IN = at(131072), OUT = at(131200), K = at(64), SEED = at(64), PK = at(4096), SK = at(4096), SIG = at(8192), LEN = at(16), CT = at(4096), SS = at(64)\nfor (let i = 0; i < 131072; i++) M[IN + i] = (i * 31 + (i >> 8)) & 255\nfor (let i = 0; i < 64; i++) { M[K + i] = i * 5 + 1; M[SEED + i] = i * 11 + 3 }\nconst sum = (p, n) => { let h = -2128831035; for (let i = 0; i < n; i++) h = Math.imul(h ^ M[p + i], 16777619); return h | 0 }\nexport const sha256 = (n, r) => { for (let i = 0; i < r; i++) S.Oc(OUT, IN, n, 0); return sum(OUT, 32) }\nexport const sha3 = (n, r) => { for (let i = 0; i < r; i++) S._c(OUT, IN, n, 0); return sum(OUT, 32) }\nexport const blake2b = (n, r) => { for (let i = 0; i < r; i++) S.lc(OUT, 32, IN, n, 0, 0, 0); return sum(OUT, 32) }\nexport const chacha = (n, r) => { for (let i = 0; i < r; i++) S.E(OUT, LEN, IN, n, 0, 0, 0, 0, 0, SEED, K); return sum(OUT, n + 16) }\nexport const aegis = (n, r) => { for (let i = 0; i < r; i++) S.m(OUT, LEN, IN, n, 0, 0, 0, 0, 0, SEED, K); return sum(OUT, n + 32) }\nexport const x25519 = (r) => { for (let i = 0; i < r; i++) S.Pg(PK, K); return sum(PK, 32) }\nexport const ed25519 = (r) => { let ok = 0; S.Wh(PK, SK, SEED); for (let i = 0; i < r; i++) { S._h(SIG, 0, IN, 64, 0, SK); ok += S.$h(SIG, IN, 64, 0, PK) === 0 ? 1 : 0 } return sum(SIG, 64) + ok }\nexport const mlkem = (r) => { let ok = 0; S.we(PK, SK, SEED); for (let i = 0; i < r; i++) { S.ze(CT, SS, PK, K); S.Ae(OUT, CT, SK); ok += sum(OUT, 32) === sum(SS, 32) ? 1 : 0 } return sum(CT, 1088) + ok }\nexport const argon2id = (r) => { let e = 0; for (let i = 0; i < r; i++) e |= S.Ig(OUT, 32, 0, IN, 16, 0, SEED, 2, 0, 1048576, 2); return e * 1e10 + sum(OUT, 32) }\nexport const scrypt = (r) => { let e = 0; for (let i = 0; i < r; i++) e |= S.Bl(IN, 16, SEED, 16, 1024, 0, 8, 1, OUT, 32); return e * 1e10 + sum(OUT, 32) }\n"
if (what === 'all') {
  rmSync(WORK, { recursive: true, force: true }); mkdirSync(WORK, { recursive: true })
  for (const d of ['src', 'module', 'jzify', 'bench', 'scripts', 'package.json', ...readdirSync(ROOT).filter(f => f.endsWith('.js'))]) cpSync(join(ROOT, d), join(T, d), { recursive: true })
  symlinkSync(join(ROOT, 'node_modules'), join(T, 'node_modules'))
  const p = join(T, 'src/optimize/driver.js'), s = readFileSync(p, 'utf8'), a = "['joinWordPairs', (fn, cfg, facts) => joinWordPairs(fn, facts.effects, facts.wordCalls)],"
  if (s.split(a).length !== 2) throw Error('driver.js')
  writeFileSync(p, s.replace(a, "['joinWordPairs', (fn, cfg, facts) => globalThis.CAPTURE(fn, facts.effects, facts.wordCalls, joinWordPairs)],"))
  const jobs = (process.argv[3] ?? 'package,speed,size').split(',')
  await Promise.all(jobs.map(w => new Promise(done => {
    const c = spawn(process.execPath, ['--max-old-space-size=7168', '--stack-size=3900', import.meta.filename, w], { stdio: ['ignore', 'inherit', 'inherit'] })
    const t = setTimeout(() => { console.log(`${w}: stopped at 20 minutes`); c.kill() }, 20 * 60000)
    c.on('exit', (code) => { clearTimeout(t); console.log(`${w}: exit ${code}`); done() })
  })))
  // the rules of the two modules taken out one at a time (scripts/ablate-rules.mjs), over the functions that take the time
  const HOT = new Set(["$", "$C", "$I", "AA", "BA", "CA", "CC", "CI", "DA", "Dg", "EA", "G", "H", "IA", "II", "Ig", "KA", "M_0", "PA", "Q", "QI", "Sg", "T", "U", "UI", "W", "XI", "__alloc_hdr_n", "__clamp_idx", "__len", "__start", "__typed_copyWithin", "__typed_fill", "aA", "aC", "aI", "ag", "bI", "blake2b$exp", "chacha$exp", "eA", "eI", "fA", "gA", "i_0$present", "j", "kA", "l", "lA", "lI", "mA", "mg", "mlkem", "n_0", "oA", "oI", "pI", "p_0", "q", "qg$host", "sA", "sum", "sum$host", "tI", "u", "vA", "x25519", "x25519$exp", "xA", "yA", "yI", "z", "zA", "\ue000closure15@__start", "\ue000closure18@__start", "\ue000closure34@__start"])
  const lines = (w) => existsSync(join(WORK, w + '.jsonl')) ? readFileSync(join(WORK, w + '.jsonl'), 'utf8').trim().split('\n') : []
  const seen = new Set(), key = (l) => l.slice(l.indexOf('"fn":'), l.indexOf('"facts":')).replace(/^"fn":\["func","[^"]*"/, ''), first = (l) => { const k = key(l); if (seen.has(k)) return false; seen.add(k); return true }
  const keep = [...lines('package').filter(l => HOT.has(/"fn":\["func","\$([^"]*)"/.exec(l)[1])), ...lines('speed').map(l => l.replace('"id":"', '"id":"speed/')).filter(first), ...lines('size').map(l => l.replace('"id":"', '"id":"size/')).filter(first)]
  writeFileSync(join(WORK, 'replay.jsonl'), keep.join('\n') + '\n')
  console.log(`replay: ${keep.length} functions`)
  await Promise.all([0, 1, 2, 3].map(q => new Promise(done => spawn(process.execPath, ['--stack-size=3900', join(import.meta.dirname, 'ablate-replay.mjs'), join(WORK, 'replay.jsonl'), join(WORK, `rows-${q}.jsonl`), String(q)], { stdio: ['ignore', 'inherit', 'inherit'] }).on('exit', done))))
  const z = gzipSync([0, 1, 2, 3].map(q => existsSync(join(WORK, `rows-${q}.jsonl`)) ? readFileSync(join(WORK, `rows-${q}.jsonl`), 'utf8') : '').join(''), { level: 9 }).toString('base64')
  console.log(`== rows ${z.length}`)
  for (let i = 0; i < z.length; i += 30000) console.log(z.slice(i, i + 30000))
  console.log('==')
  process.exit(0)
}

const { seeded } = await import(join(T, 'src/optimize/word-values.js')), { findBodyStart } = await import(join(T, 'src/ir.js'))
const out = join(WORK, what + '.jsonl')
const enc = (k, v) => typeof v === 'bigint' ? { $: 'n', v: String(v) } : typeof v === 'number' && (!Number.isFinite(v) || Object.is(v, -0)) ? { $: 'f', v: Object.is(v, -0) ? '-0' : String(v) } : v
const size = (n) => { let k = 1; for (const c of n) if (Array.isArray(c)) k += size(c); return k }
let id = what, n = 0, all = 0, ms = [0, 0]
const big = []
const line = (fn, fx, calls) => {
  const names = new Set(), globals = new Set(), facts = {}, words = {}
  const walk = (x) => { if (x[0] === 'call') names.add(x[1]); if (x[0] === 'global.get' || x[0] === 'global.set') globals.add(x[1]); for (const c of x) if (Array.isArray(c)) walk(c) }
  walk(fn)
  for (const c of names) { const w = calls?.get(c); if (w) words[c] = w; facts[c] = { writes: fx.writes(c), returns: fx.returns(c), sets: [...globals].filter(g => fx.sets(c, g)) } }
  return JSON.stringify({ id, fn, facts, words }, enc)
}
globalThis.CAPTURE = (fn, fx, calls, pass) => {
  all++
  let seed = false
  for (let i = findBodyStart(fn); i < fn.length && !seed; i++) seed = seeded(fn[i], calls)
  if (seed) { appendFileSync(out, line(fn, fx, calls) + '\n'); n++ }
  else if (what === 'self') { const k = size(fn); if (big.length < 20 || k > big[big.length - 1][0]) { big.push([k, line(fn, fx, calls)]); big.sort((x, y) => y[0] - x[0]); big.length = Math.min(big.length, 20) } }
  const t = process.cpuUsage(), r = pass(fn, fx, calls), u = process.cpuUsage(t)
  ms[seed ? 1 : 0] += (u.user + u.system) / 1000
  return r
}
const { compileInternal } = await import(join(T, 'src/compiler.js')), jzify = (await import(join(T, 'jzify/index.js'))).default
const t0 = process.cpuUsage()
if (what === 'package') {
  const at = join(WORK, 'package')
  mkdirSync(at)
  const r = spawnSync('npm', ['pack', 'libsodium-sumo@0.9.0', '--silent'], { cwd: at, encoding: 'utf8' })
  spawnSync('tar', ['xzf', r.stdout.trim()], { cwd: at })
  // (the package's own JavaScript fallback, its factory as a module, its memory's object a plain one)
  const s = readFileSync(join(at, 'package/dist/modules-sumo/libsodium-sumo.js'), 'utf8'), from = s.indexOf('function(A){for(var I,g=new Uint8Array(123)')
  let depth = 0, i = from, q = null
  for (;; i++) { const c = s[i]; if (q) { if (c === '\\') i++; else if (c === q) q = null } else if (c === '"' || c === "'" || c === '`') q = c; else if (c === '{') depth++; else if (c === '}' && !--depth) break }
  let f = 'export const make = ' + s.slice(from, i + 1)
  const e = f.indexOf('e:Object.create(Object.prototype'), end = 'buffer:{get:function(){return g}}})'
  f = f.slice(0, e) + 'e:{buffer:g}' + f.slice(f.indexOf(end, e) + end.length).replace(',of:function', ',"of":function') + '\n'
  console.log('package: the source is', createHash('sha256').update(f).digest('hex').slice(0, 16))
  writeFileSync(join(at, 'sodium-asm.js'), f); writeFileSync(join(at, 'sodium.js'), ENTRY)
  const { resolveModuleGraph } = await import(join(T, 'src/resolve.js')), { code, modules } = resolveModuleGraph(join(at, 'sodium.js'), { resolveNode: true })
  compileInternal(code, { optimize: 'speed', jzify: true, modules, importMetaUrl: 'file://' + join(at, 'sodium.js') }, jzify)
} else if (what === 'self') {
  const { resolveSelfCompileBuild } = await import(join(T, 'scripts/build-profile.mjs')), profile = resolveSelfCompileBuild()
  // (the compiler compiled is the tree's own, without the hook)
  const mods = profile.graph.modules, key = Object.keys(mods).find(k => k.endsWith('src/optimize/driver.js'))
  if (!mods[key]?.includes('globalThis.CAPTURE')) throw Error('self: driver.js')
  mods[key] = mods[key].replace(/globalThis\.CAPTURE\(fn, facts\.effects, facts\.wordCalls, joinWordPairs\)/, 'joinWordPairs(fn, facts.effects, facts.wordCalls)')
  compileInternal(profile.graph.code, { host: 'js', modules: profile.graph.modules, memory: profile.memory, optimize: profile.optimize, _compactCollections: profile.compactCollections, helperCounters: profile.helperCounters, helperCallsites: profile.helperCallsites }, jzify)
} else {
  const { compileJzAt } = await import(join(T, 'bench/_lib/compile.js')), B = join(T, 'bench')
  for (const c of (process.env.CASES?.split(',') ?? readdirSync(B).sort())) if (c !== 'jz' && existsSync(`${B}/${c}/${c}.js`)) { id = c; try { compileJzAt({ id: c, js: `${B}/${c}/${c}.js` }, { level: what }, (code, opts) => compileInternal(code, opts, jzify)) } catch (e) { console.log(what, c, e.message.slice(0, 100)) } }
}
for (const [, l] of big) appendFileSync(out, l + '\n')
const u = process.cpuUsage(t0)
console.log(`${what}: ${n} functions with a seed of ${all}; the pass ${ms[1].toFixed(0)} ms in those and ${ms[0].toFixed(0)} in the rest of ${((u.user + u.system) / 1000).toFixed(0)} ms of the compile`)
