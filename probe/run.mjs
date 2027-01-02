// each tree's WAT of the two SIMD kernels, `run`/`main` alone
import { execFileSync, spawnSync } from 'node:child_process'
import { writeFileSync, symlinkSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const root = process.cwd(), tmp = process.env.RUNNER_TEMP
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' })
const SRC = {
  gather: `const src = new Float64Array(4096), acc = new Float64Array(512), out = new Float64Array(512)
  export let main = (ss) => {
    const s = (ss & 7) + 1
    for (let i = 0; i < 4096; i++) src[i] = Math.cos(i * 0.37)
    for (let i = 0; i < 512; i++) acc[i] = Math.sin(i * 0.11)
    for (let j = 0, k = 0; j < 512; j++, k += s) {
      const x = src[k], a = acc[j]
      out[j] = (x * 2.5 + a) * (a - 0.5) + x * x * 0.25 - a * 3
    }
    let h = 0
    for (let i = 0; i < 512; i++) h = (h * 31 + ((out[i] * 1e6) | 0)) | 0
    return h
  }`,
  ring: `const x = new Uint8Array(4096)
    let r = new Uint8Array(1), t = new Uint8Array(1)
    export const init = (m) => {
      r = new Uint8Array(m); t = new Uint8Array(m)
      for (let i = 0; i < 4096; i++) x[i] = (i * 7 % 13) - 6
      for (let j = 0; j < m; j++) t[j] = (j * 5 % 7) - 3
    }
    export const run = (n) => {
      const m = r.length; let p = 0, v = 12345, h = 0
      for (let i = 0; i < n; i++) {
        r[p] = x[i]; p = p === 0 ? m - 1 : p - 1
        let s = 0
        for (let j = 0; j < m; j++) s = s + Math.imul(t[j], r[j]) | 0
        h += s
      }
      return h
    }`,
}
const one = `const [dir, src, name, opt] = process.argv.slice(2)
const { wat, funcWat } = await import(dir + '/test/util.js')
console.log(funcWat(wat(src, { optimize: JSON.parse(opt) }), name))`
writeFileSync(join(tmp, 'one.mjs'), one)
const list = readFileSync(join(root, 'probe/trees.txt'), 'utf8').split('\n').filter(Boolean)
for (const sha of list) {
  const d = join(tmp, sha.slice(0, 9))
  git('fetch', '-q', '--depth=1', 'origin', sha); git('worktree', 'add', '-q', '--detach', d, sha); symlinkSync(join(root, 'node_modules'), join(d, 'node_modules'))
}
console.log('WAT<<')
for (const [id, name, opt] of [['gather', 'main', { level: 2, vectorizeLaneLocal: true, watr: true }], ['ring', 'run', 'speed']]) for (const sha of list) {
  const r = spawnSync(process.execPath, ['--stack-size=1968', join(tmp, 'one.mjs'), join(tmp, sha.slice(0, 9)), SRC[id], name, JSON.stringify(opt)], { encoding: 'utf8', maxBuffer: 1 << 28 })
  console.log(`\n=== ${id} ${sha.slice(0, 9)} ${r.status}\n${r.stdout}${r.status ? r.stderr.slice(-900) : ''}`)
}
