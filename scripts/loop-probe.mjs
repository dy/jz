// Small loops timed under two builds of the compiler, a kernel a line: this tree against another, ns an element.
//
//   node scripts/loop-probe.mjs --base=<dir> [--sets=ring,delay] [--levels=2,speed] [--rounds=3]
//   (`2` is the default, what `jz(src)` with no option gives, as the CLI's -O2 is)
//
// The bench corpus times whole programs against rivals; a change to how one spelling of a loop compiles
// (a ring's wrap as a ternary, a counter counting down) moves no case of it, and was timed by hand on one
// processor. The sets under bench/_loops are those loops: each a module head, an `init` and the bodies of `run`
// under their spellings (a set's header says what it holds). A process compiles and times one set at one level
// with one tree's compiler (the trees cannot share a process: each registers its parser's rules), the two trees in
// turn round after round, and each kernel's figure is its least of the rounds. `.github/workflows/loop-probe.yml`
// runs it on CI's processors: a timing claimed for x64 is one read there.
import { spawnSync } from 'node:child_process'
import { readdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join, resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'

const arg = (name, def) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? def
const HERE = resolve(import.meta.dirname, '..'), SETS = join(HERE, 'bench/_loops')

// One set at one level by one tree's compiler: { kernel: ns an element }, as JSON on the last line.
if (process.argv.includes('--one')) {
  const tree = resolve(arg('tree')), level = arg('level')
  const { default: jz } = await import(pathToFileURL(join(tree, 'index.js')))
  const set = (await import(pathToFileURL(join(SETS, arg('set') + '.mjs')))).default
  // TEMP-PROBE: this tree's compile under switches (JZ_X_OPT, the speed tier), and the source as V8 runs it (level `js`)
  const x = process.env.JZ_X_OPT && tree === HERE ? JSON.parse(process.env.JZ_X_OPT) : null
  const inner = x ? (await import(pathToFileURL(join(tree, 'test/util.js')))).jz : null
  const out = {}
  let nth = 0
  for (const [name, body] of Object.entries(set.kernels)) {
    const src = `${set.pre}\nexport let run = () => { ${body} }`
    let exports
    if (level === 'js') {
      const f = join(mkdtempSync(join(tmpdir(), 'loop-')), `k${nth++}.mjs`)
      writeFileSync(f, src)
      exports = await import(pathToFileURL(f))
      exports.init?.()
      for (let w = 0; w < 30; w++) exports.run()
    } else {
      exports = (x ? inner(src, { ...x, optimize: { level: 'speed', ...(x.optimize || {}) } }) : jz(src, { optimize: level === '2' ? true : level })).exports
      exports.init?.()
    }
    let best = Infinity
    for (let batch = 0; batch < 11; batch++) {
      const t0 = performance.now()
      for (let k = 0; k < set.reps; k++) exports.run()
      best = Math.min(best, (performance.now() - t0) / set.reps)
    }
    out[name] = best * 1e6 / set.n
  }
  console.log(JSON.stringify(out))
  process.exit(0)
}

const base = arg('base')
if (!base) throw new Error('loop-probe: --base=<a checkout of the compiler to time against> is required')
const sets = arg('sets', 'all') === 'all' ? readdirSync(SETS).filter(f => f.endsWith('.mjs')).map(f => basename(f, '.mjs')).sort() : arg('sets').split(',')
const levels = arg('levels', '2,speed').split(','), rounds = Number(arg('rounds', '3'))
// TEMP-PROBE: JZ_X_BASE_OFF names the switches the base's processes run without (the base then this tree's own commit)
const baseEnv = () => { const e = { ...process.env }; for (const n of (process.env.JZ_X_BASE_OFF || '').split(',')) delete e[n]; return e }
const one = (tree, set, level) => {
  const r = spawnSync(process.execPath, [import.meta.filename, '--one', `--tree=${tree}`, `--set=${set}`, `--level=${level}`], { encoding: 'utf8', env: process.env.JZ_X_BASE_OFF && tree === resolve(base) ? baseEnv() : process.env })
  if (r.status !== 0) throw new Error(`loop-probe: ${set} at ${level} by ${tree} failed:\n${r.stderr.slice(-2000)}`)
  return JSON.parse(r.stdout.trim().split('\n').pop())
}
const rev = (dir) => spawnSync('git', ['-C', dir, 'rev-parse', '--short=9', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
console.log(`loop-probe: ${cpus()[0].model}; this tree ${rev(HERE)} against ${rev(resolve(base))}; the least of ${rounds} rounds, ns an element`)
for (const set of sets) for (const level of levels) {
  const least = { base: {}, head: {}, v8: {} }
  for (let r = 0; r < rounds; r++) for (const [which, tree, lv] of [['base', resolve(base), level], ['head', HERE, level], ['v8', HERE, 'js']])
    for (const [name, ns] of Object.entries(one(tree, set, lv))) least[which][name] = Math.min(least[which][name] ?? Infinity, ns)
  console.log(`\n${set} at ${level === '2' ? 'the default' : `'${level}'`}`.padEnd(46) + 'base     this    this/base      V8   base/V8   this/V8')
  for (const name of Object.keys(least.head)) {
    const b = least.base[name], h = least.head[name], v = least.v8[name]
    console.log(`  ${name.padEnd(42)} ${b == null ? '    -' : b.toFixed(3).padStart(6)}  ${h.toFixed(3).padStart(6)}    ${b == null ? '-' : (h / b).toFixed(3)}   ${v.toFixed(3).padStart(7)}   ${b == null ? '-' : (b / v).toFixed(2)}   ${(h / v).toFixed(2)}`)
  }
}
