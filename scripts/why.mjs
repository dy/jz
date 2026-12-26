// What this tree compiles otherwise than the base, function by function: the WAT of a bench case by each, the functions that
// differ side by side. Of a probe branch alone, run by scripts/loop-probe.mjs.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [base, cases, one] = process.argv.slice(2), HERE = resolve(import.meta.dirname, '..')
if (one) {
  const T = resolve(base), { compileInternal } = await import(join(T, 'src/compiler.js')), jzify = (await import(join(T, 'jzify/index.js'))).default, { compileJzAt } = await import(join(T, 'bench/_lib/compile.js'))
  writeFileSync(one, compileJzAt({ id: cases, js: join(T, 'bench', cases, cases + '.js') }, { level: 'speed' }, (code, o) => compileInternal(code, { ...o, wat: true }, jzify)))
  process.exit(0)
}
const D = mkdtempSync(join(tmpdir(), 'why-'))
const funcs = (text) => {
  const m = new Map()
  for (let i = 0; (i = text.indexOf('(func ', i)) >= 0;) { let d = 0, j = i; for (; j < text.length; j++) { const c = text[j]; if (c === '"') { while (text[++j] !== '"') if (text[j] === '\\') j++ } else if (c === '(') d++; else if (c === ')' && !--d) break } const s = text.slice(i, j + 1); m.set(s.split(/[\s()]+/)[2], s); i = j + 1 }
  return m
}
const { readFileSync } = await import('node:fs')
for (const c of cases.split(',')) {
  const [a, b] = [['base', base], ['this', HERE]].map(([w, t]) => { const f = join(D, `${c}.${w}.wat`), r = spawnSync(process.execPath, ['--max-old-space-size=6144', '--stack-size=3900', import.meta.filename, t, c, f], { encoding: 'utf8' }); if (r.status) throw Error(r.stderr.slice(-800)); return funcs(readFileSync(f, 'utf8')) })
  const names = new Set([...a.keys(), ...b.keys()])
  let n = 0
  for (const k of names) if (a.get(k) !== b.get(k)) {
    n++
    writeFileSync(join(D, 'a'), (a.get(k) ?? '') + '\n'); writeFileSync(join(D, 'b'), (b.get(k) ?? '') + '\n')
    const d = spawnSync('diff', ['-U4', join(D, 'a'), join(D, 'b')], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.split('\n')
    console.log(`\n==== ${c} ${k}: ${d.filter(l => l.startsWith('-') && !l.startsWith('---')).length} lines out, ${d.filter(l => l.startsWith('+') && !l.startsWith('+++')).length} in`)
    console.log(d.slice(2, 260).join('\n'))
  }
  console.log(`\n${c}: ${n} functions of ${names.size} differ`)
}
