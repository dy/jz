// V8's machine code for a loop set's spelling (or any jz module), as the engine runs it after tier-up, and its hot
// loop reduced (x64/reduce.mjs). Release node prints wasm code with --print-wasm-code (and limits it to one
// function with --print-wasm-code-function-index=<n>); --no-liftoff (--eager here) compiles TurboFan at once, without
// the tier-up's feedback.
//
//   node x64/code.mjs --set=<name> --k=<spelling index> [--level=speed|2] [--tree=<jz checkout>] [--sets=<dir>] [--out=<dir>] [--eager]
//   node x64/code.mjs --wasm=<module.wasm> [--calls=<n>] [--tree=…] [--out=…] [--eager]
//
// A spelling is compiled by the tree's jz as loop-probe compiles it; a module is taken as it is (a WAT pair's
// a/b, assembled by wat2wasm). The child instantiates it with the tree's interop, calls init() and run() <calls>
// times (default: the set's reps × 11), and prints the code of the function `run` exports. The raw print and the
// reduction go to <out>/<label>.code.txt and <out>/<label>.loops.txt (and the reduction to stdout).
import { spawnSync } from 'node:child_process'
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { reduce } from './reduce.mjs'

const arg = (k, d) => process.argv.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d
const flag = (k) => process.argv.includes(`--${k}`)

// child: run a module's run() until the engine has tiered it up
if (flag('child')) {
  const { instantiate } = await import(pathToFileURL(join(arg('tree'), 'interop.js')))
  const e = instantiate(readFileSync(arg('wasm'))).exports
  e.init?.()
  let r; for (let i = 0, n = +arg('calls'); i < n; i++) r = e.run()
  console.error('answer', r)
  process.exit(0)
}

const tree = resolve(arg('tree', process.cwd())), out = resolve(arg('out', 'x64-code')), level = arg('level', 'speed')
mkdirSync(out, { recursive: true })
let wasmFile, calls = +arg('calls', 0), label
if (arg('set')) {
  const set = (await import(pathToFileURL(join(resolve(arg('sets', join(import.meta.dirname, '..', 'sets'))), arg('set') + '.mjs')))).default
  const k = +arg('k', 0), body = Object.values(set.kernels)[k]
  const { compile } = await import(pathToFileURL(join(tree, 'index.js')))
  label = `${arg('set')}.${k}.${level}`
  wasmFile = join(out, label + '.wasm')
  writeFileSync(wasmFile, compile(`${set.pre}\nexport let run = () => { ${body} }`, { optimize: level === '2' ? true : level }))
  calls ||= set.reps * 11
} else {
  wasmFile = resolve(arg('wasm')); label = basename(wasmFile, '.wasm'); calls ||= 2000
}
const fn = exportedFunc(readFileSync(wasmFile), 'run')
const v8 = ['--print-wasm-code', `--print-wasm-code-function-index=${fn}`, ...(flag('eager') ? ['--no-liftoff'] : [])]
const r = spawnSync(process.execPath, [...v8, import.meta.filename, '--child', `--tree=${tree}`, `--wasm=${wasmFile}`, `--calls=${calls}`], { encoding: 'utf8', maxBuffer: 1 << 28 })
if (r.status !== 0) throw new Error(`child failed (${r.status}):\n${r.stderr.slice(-3000)}`)
writeFileSync(join(out, label + '.code.txt'), r.stdout)
const text = `${label}: run is wasm-function[${fn}], ${calls} calls, flags ${v8.join(' ')}, ${r.stderr.trim()}\n` + reduce(r.stdout, fn)
writeFileSync(join(out, label + '.loops.txt'), text)
console.log(text)

/** The function index (imports counted) an export names, read off the module's import and export sections. */
function exportedFunc(b, name) {
  let p = 8, imported = 0
  const u = () => { let x = 0, s = 0, c; do { c = b[p++]; x |= (c & 127) << s; s += 7 } while (c & 128); return x >>> 0 }
  const str = () => { const n = u(), t = new TextDecoder().decode(b.subarray(p, p + n)); p += n; return t }
  while (p < b.length) {
    const id = b[p++], size = u(), end = p + size
    if (id === 2) for (let n = u(); n--;) { str(); str(); const kind = b[p++]
      if (kind === 0) { u(); imported++ } else if (kind === 1) { p++; const f = b[p++]; u(); if (f & 1) u() } else if (kind === 2) { const f = b[p++]; u(); if (f & 1) u() } else if (kind === 3) { p += 2 } else if (kind === 4) { p++; u() } }
    if (id === 7) for (let n = u(); n--;) { const nm = str(), kind = b[p++], idx = u(); if (kind === 0 && nm === name) return idx }
    p = end
  }
  throw new Error(`no exported function '${name}'`)
}
