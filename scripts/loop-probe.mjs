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
import { readdirSync } from 'node:fs'
import { cpus } from 'node:os'
import { join, resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'

const arg = (name, def) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? def
const HERE = resolve(import.meta.dirname, '..'), SETS = join(HERE, 'bench/_loops')

// One set at one level by one tree's compiler: { kernel: ns an element }, as JSON on the last line.
if (process.argv.includes('--one')) {
  const tree = resolve(arg('tree')), level = arg('level')
  const { default: jz } = await import(pathToFileURL(join(tree, 'index.js')))
  const set = (await import(pathToFileURL(join(SETS, arg('set') + '.mjs')))).default
  const out = {}
  for (const [name, body] of Object.entries(set.kernels)) {
    const { exports } = jz(`${set.pre}\nexport let run = () => { ${body} }`, { optimize: level === '2' ? true : level })
    exports.init?.()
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

if (arg('sets').startsWith('why-')) process.exit(spawnSync(process.execPath, [join(HERE, 'scripts/why.mjs'), arg('base'), arg('sets').slice(4)], { stdio: 'inherit' }).status)
if (arg('sets') === 'package') process.exit(spawnSync(process.execPath, [join(HERE, 'scripts/package.mjs'), 'all'], { stdio: 'inherit' }).status)
if (arg('sets') === 'hosted') process.exit(spawnSync(process.execPath, [join(HERE, 'test/bootstrap.mjs'), '--touched=' + arg('touched', 'af4bdb687')], { stdio: 'inherit', cwd: HERE }).status)
if (arg('sets') === 'ablate') process.exit(spawnSync(process.execPath, [join(HERE, 'scripts/ablate.mjs'), 'all'], { stdio: 'inherit' }).status)
const base = arg('base')
if (!base) throw new Error('loop-probe: --base=<a checkout of the compiler to time against> is required')
const sets = arg('sets', 'all') === 'all' ? readdirSync(SETS).filter(f => f.endsWith('.mjs')).map(f => basename(f, '.mjs')).sort() : arg('sets').split(',')
const levels = arg('levels', '2,speed').split(','), rounds = Number(arg('rounds', '3'))
const one = (tree, set, level) => {
  const r = spawnSync(process.execPath, [import.meta.filename, '--one', `--tree=${tree}`, `--set=${set}`, `--level=${level}`], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`loop-probe: ${set} at ${level} by ${tree} failed:\n${r.stderr.slice(-2000)}`)
  return JSON.parse(r.stdout.trim().split('\n').pop())
}
const rev = (dir) => spawnSync('git', ['-C', dir, 'rev-parse', '--short=9', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
console.log(`loop-probe: ${cpus()[0].model}; this tree ${rev(HERE)} against ${rev(resolve(base))}; the least of ${rounds} rounds, ns an element`)
for (const set of sets) for (const level of levels) {
  const least = { base: {}, head: {} }
  for (let r = 0; r < rounds; r++) for (const [which, tree] of [['base', resolve(base)], ['head', HERE]])
    for (const [name, ns] of Object.entries(one(tree, set, level))) least[which][name] = Math.min(least[which][name] ?? Infinity, ns)
  console.log(`\n${set} at ${level === '2' ? 'the default' : `'${level}'`}`.padEnd(46) + 'base     this    this/base')
  for (const name of Object.keys(least.head)) {
    const b = least.base[name], h = least.head[name]
    console.log(`  ${name.padEnd(42)} ${b == null ? '    -' : b.toFixed(3).padStart(6)}  ${h.toFixed(3).padStart(6)}    ${b == null ? '-' : (h / b).toFixed(3)}`)
  }
}
