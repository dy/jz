// A package of cryptography compiled by three trees: what each compile takes, pass by pass, and what ten of its functions take
// beside the C's own wasm. Of a probe branch alone, run by scripts/loop-probe.mjs.
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir, cpus } from 'node:os'
import { join, resolve } from 'node:path'

const HERE = resolve(import.meta.dirname, '..'), at = join(tmpdir(), 'package'), [what, name, tree] = process.argv.slice(2)
const ENTRY = "import { make } from './sodium-asm.js'\nconst imp = { a: { a: (a, b, c, d) => 0, b: (p, n) => 0, c: () => 0, d: (n) => 0 } }\nconst S = make(imp), M = new Uint8Array(S.e.buffer)\nS.f()\nconst at = (n) => S.Km(n), IN = at(131072), OUT = at(131200), K = at(64), SEED = at(64), PK = at(4096), SK = at(4096), SIG = at(8192), LEN = at(16), CT = at(4096), SS = at(64)\nfor (let i = 0; i < 131072; i++) M[IN + i] = (i * 31 + (i >> 8)) & 255\nfor (let i = 0; i < 64; i++) { M[K + i] = i * 5 + 1; M[SEED + i] = i * 11 + 3 }\nconst sum = (p, n) => { let h = -2128831035; for (let i = 0; i < n; i++) h = Math.imul(h ^ M[p + i], 16777619); return h | 0 }\nexport const sha256 = (n, r) => { for (let i = 0; i < r; i++) S.Oc(OUT, IN, n, 0); return sum(OUT, 32) }\nexport const sha3 = (n, r) => { for (let i = 0; i < r; i++) S._c(OUT, IN, n, 0); return sum(OUT, 32) }\nexport const blake2b = (n, r) => { for (let i = 0; i < r; i++) S.lc(OUT, 32, IN, n, 0, 0, 0); return sum(OUT, 32) }\nexport const chacha = (n, r) => { for (let i = 0; i < r; i++) S.E(OUT, LEN, IN, n, 0, 0, 0, 0, 0, SEED, K); return sum(OUT, n + 16) }\nexport const aegis = (n, r) => { for (let i = 0; i < r; i++) S.m(OUT, LEN, IN, n, 0, 0, 0, 0, 0, SEED, K); return sum(OUT, n + 32) }\nexport const x25519 = (r) => { for (let i = 0; i < r; i++) S.Pg(PK, K); return sum(PK, 32) }\nexport const ed25519 = (r) => { let ok = 0; S.Wh(PK, SK, SEED); for (let i = 0; i < r; i++) { S._h(SIG, 0, IN, 64, 0, SK); ok += S.$h(SIG, IN, 64, 0, PK) === 0 ? 1 : 0 } return sum(SIG, 64) + ok }\nexport const mlkem = (r) => { let ok = 0; S.we(PK, SK, SEED); for (let i = 0; i < r; i++) { S.ze(CT, SS, PK, K); S.Ae(OUT, CT, SK); ok += sum(OUT, 32) === sum(SS, 32) ? 1 : 0 } return sum(CT, 1088) + ok }\nexport const argon2id = (r) => { let e = 0; for (let i = 0; i < r; i++) e |= S.Ig(OUT, 32, 0, IN, 16, 0, SEED, 2, 0, 1048576, 2); return e * 1e10 + sum(OUT, 32) }\nexport const scrypt = (r) => { let e = 0; for (let i = 0; i < r; i++) e |= S.Bl(IN, 16, SEED, 16, 1024, 0, 8, 1, OUT, 32); return e * 1e10 + sum(OUT, 32) }\n"
if (what === 'one') {
  const T = resolve(tree), { compileInternal } = await import(join(T, 'src/compiler.js')), jzify = (await import(join(T, 'jzify/index.js'))).default
  const { resolveModuleGraph } = await import(join(T, 'src/resolve.js')), { code, modules } = resolveModuleGraph(join(at, 'sodium.js'), { resolveNode: true })
  const profile = {}, t = process.cpuUsage(), w = performance.now()
  const wasm = compileInternal(code, { optimize: 'speed', jzify: true, modules, profile, importMetaUrl: 'file://' + join(at, 'sodium.js') }, jzify)
  const u = process.cpuUsage(t), s = (ms) => (ms / 1000).toFixed(1)
  writeFileSync(join(at, name + '.wasm'), wasm)
  const by = Object.entries(profile.totals).sort((a, b) => b[1] - a[1]), of = (k) => `${k} ${s(profile.totals[k] ?? 0)}`
  console.log(`${name}: ${wasm.length} bytes, ${s((u.user + u.system) / 1000)} s of CPU, ${s(performance.now() - w)} s; ${['joinWordPairs', 'jumpPointers', 'late', 'intNarrow', 'watr'].map(of).join(', ')}\n  the dearest: ${by.slice(0, 24).map(([k]) => of(k)).join(', ')}`)
  process.exit(0)
}
rmSync(at, { recursive: true, force: true }); mkdirSync(at)
{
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
  copyFileSync(join(at, 'package/dist/modules-sumo/libsodium-sumo.js'), join(at, 'sumo.cjs'))
}
const trees = [['d', HERE]]
for (const [n, ref] of [['a', 'cb46402a0'], ['b', 'af4bdb687']]) {
  const dir = resolve(HERE, '..', 'tree-' + n), r = spawnSync('git', ['worktree', 'add', dir, ref], { cwd: HERE, encoding: 'utf8' })
  if (r.status) throw Error(r.stderr)
  symlinkSync(join(HERE, 'node_modules'), join(dir, 'node_modules')); trees.push([n, dir])
}
console.log(cpus()[0].model)
await Promise.all(trees.map(([n, dir]) => new Promise(done => spawn(process.execPath, ['--max-old-space-size=5120', '--stack-size=3900', import.meta.filename, 'one', n, dir], { stdio: 'inherit' }).on('exit', (c) => { if (c) console.log(n, 'exit', c); done() }))))
copyFileSync(join(import.meta.dirname, 'package-time.mjs'), join(at, 'time.mjs'))
const made = ['a', 'b', 'd'].map(n => n + '.wasm').filter(f => existsSync(join(at, f)))
for (let i = 0; i < 2; i++) spawnSync(process.execPath, ['--max-optimized-bytecode-size=10000000', 'time.mjs', HERE, 'all', 'c', ...made], { cwd: at, stdio: 'inherit' })
