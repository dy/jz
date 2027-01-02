// kernels' WAT in several trees: probe/kern.json { trees: {name: sha}, cases: [{ id, src, fn, opt, trees: [names], calls: [[args]] }] }
import { execFileSync, spawn } from 'node:child_process'
import { writeFileSync, symlinkSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const root = process.cwd(), tmp = process.env.RUNNER_TEMP
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' })
const { trees, cases } = JSON.parse(readFileSync(join(root, 'probe/kern.json'), 'utf8'))
writeFileSync(join(tmp, 'one.mjs'), `import { readFileSync } from 'node:fs'
const [dir, at] = process.argv.slice(2)
const c = JSON.parse(readFileSync('probe/kern.json', 'utf8')).cases[at]
const { wat, funcWat, run } = await import(dir + '/test/util.js')
if (c.calls) { const m = run(c.src, { optimize: c.opt }), h = await import('data:text/javascript,' + encodeURIComponent(c.src)); for (const a of c.calls) console.log(JSON.stringify(a), String(m[c.fn](...a)), 'host', String(h[c.fn](...a))) }
const text = wat(c.src, { optimize: c.opt })
if (c.has) for (const h of c.has) console.log(h, (text.match(new RegExp(h, 'g')) || []).length)
console.log(c.whole ? text : funcWat(text, c.fn))`)
for (const [name, sha] of Object.entries(trees)) {
  const d = join(tmp, name)
  git('fetch', '-q', '--depth=1', 'origin', sha); git('worktree', 'add', '-q', '--detach', d, sha); symlinkSync(join(root, 'node_modules'), join(d, 'node_modules'))
}
const jobs = cases.flatMap((c, at) => c.trees.map(t => ({ c, at, t }))), out = []
const one = (j, i) => new Promise(done => {
  const p = spawn(process.execPath, ['--stack-size=1968', join(tmp, 'one.mjs'), join(tmp, j.t), j.at]); let o = '', e = ''
  p.stdout.on('data', d => o += d); p.stderr.on('data', d => e += d)
  p.on('close', code => { out[i] = `\n=== ${j.c.id} ${j.t} ${code}\n${o}${code ? e.slice(-900) : ''}`; done() })
})
let next = 0
await Promise.all(Array.from({ length: 4 }, async () => { while (next < jobs.length) { const i = next++; await one(jobs[i], i) } }))
console.log('WAT<<'); for (const o of out) console.log(o)
