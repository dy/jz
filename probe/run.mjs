// Run on CI by watdiff.sh: each `case:level:shaA:shaB` of probe/watdiff.txt, the two trees' WAT of a bench case, its diff by function.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, symlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
const root = process.cwd(), tmp = process.env.RUNNER_TEMP
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' })
const child = `const [dir, id, level, out] = process.argv.slice(2)
const { compileJzAt } = await import(dir + '/bench/_lib/compile.js'), { compileInternal: compile } = await import(dir + '/src/compiler.js')
const fs = await import('node:fs')
fs.writeFileSync(out, compileJzAt({ id, js: dir + '/bench/' + id + '/' + id + '.js' }, { level }, (code, o) => compile(code, { ...o, wat: true, optimize: o?.optimize ?? { level } })))`
writeFileSync(join(tmp, 'one.mjs'), child)
const tree = (sha) => { const d = join(tmp, sha.slice(0, 9)); if (!existsSync(d)) { git('fetch', '-q', '--depth=1', 'origin', sha); git('worktree', 'add', '-q', '--detach', d, sha); symlinkSync(join(root, 'node_modules'), join(d, 'node_modules')) } return d }
const funcs = (t) => { const m = new Map(); let name = 'head', buf = []; for (const l of t.split('\n')) { const f = /^ {2}\(func (\$\S+)/.exec(l) ?? /^ {2}\((\w+)/.exec(l); if (f) { m.set(name, [...m.get(name) ?? [], ...buf]); name = f[1].startsWith('$') ? f[1] : 'head'; buf = [] } buf.push(l) } m.set(name, [...m.get(name) ?? [], ...buf]); return m }
console.log('WAT<<')
for (const line of readFileSync(join(root, 'probe/watdiff.txt'), 'utf8').split('\n').filter(Boolean)) {
  const [id, level, a, b, only] = line.split(':')
  const text = [a, b].map((s, i) => { const o = join(tmp, `${id}-${level}-${i}.wat`), r = spawnSync(process.execPath, ['--stack-size=1968', join(tmp, 'one.mjs'), tree(s), id, level, o], { encoding: 'utf8' }); if (r.status) console.log(r.stderr.slice(-800)); return readFileSync(o, 'utf8') })
  const [x, y] = text.map(funcs)
  console.log(`== ${id} ${level} ${text[0].length} -> ${text[1].length}`)
  for (const name of new Set([...x.keys(), ...y.keys()])) {
    const p = (x.get(name) ?? []).join('\n'), q = (y.get(name) ?? []).join('\n')
    if (p === q) continue
    writeFileSync(join(tmp, 'p'), p); writeFileSync(join(tmp, 'q'), q)
    const d = spawnSync('diff', ['-U', '12', join(tmp, 'p'), join(tmp, 'q')], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.split('\n').slice(2)
    console.log(`-- ${name}: ${p.split('\n').length} -> ${q.split('\n').length} lines, diff ${d.length}`)
    if (!only || only === name) console.log(d.slice(0, 1500).join('\n'))
  }
}
