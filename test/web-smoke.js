// Web smoke — the demo/REPL pin. The live site compiles IN THE BROWSER with
// dist/jz.js; a single unguarded Node global (an un-`typeof`-guarded
// `process.env.JZ_DUMP_FOR` in the `for` emitter) once shipped and broke every
// loop compile on every page, silently (jz's own catch wrapped it; the only
// symptom was the REPL error banner + a mis-labeled "WASM unavailable" hero).
// This test runs the EXACT shipped artifact under the EXACT browser condition:
// a child process with `process`/`Buffer` deleted imports dist/jz.js and
// compiles + instantiates + runs the same sources the pages compile —
// the REPL's default sample (parsed out of repl/index.html so it cannot
// drift) and the landing's dark-theme grid current — at the pages' own optimize levels.
// Wired into the suite → `prepublishOnly` runs it on every publish.
import test from 'tst'
import { ok, is } from 'tst/assert.js'
import { Buffer } from 'node:buffer'
import module from 'node:module'
import zlib from 'node:zlib'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { highlight, highlightWat } from '../assets/highlight.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// The REPL's default editor content, straight from the page source.
const replHtml = readFileSync(join(ROOT, 'repl/index.html'), 'utf8')
const introMatch = replHtml.match(/const INTRO_SRC = `([\s\S]*?)`/)

test('web-smoke: highlighting preserves source through empty, partial and repeated edits', () => {
  const plain = html => html.replace(/<span class="[ktsncdfp]">|<\/span>/g, '').replace(/&lt;/g, '<').replace(/&amp;/g, '&')
  for (const [render, a, b] of [
    [highlight, 'jz`export const x = "<&"`\nconst after = 2', 'jz`return 3` + jz`return 4`'],
    [highlightWat, '(module (func $f (result i32) i32.const -1))', '(data "<&") ;; comment'],
  ]) {
    is(render(''), '', 'empty editor')
    is(plain(render('x')), 'x', 'one character')
    const first = render(a)
    is(plain(first), a, 'copyable source is unchanged')
    is(render(a), first, 'A → A produces identical markup')
    is(plain(render(b)), b, 'A → different B preserves B')
    is(render(''), '', 'clearing after edits leaves no markup')
    for (let end = 0; end <= a.length; end++)
      is(plain(render(a.slice(0, end))), a.slice(0, end), `unfinished edit at boundary ${end}`)
    is(render(a), first, 'complete source after partial edits is unchanged')
    ok(!render('"<img src=x onerror=alert(1)> &lt;"').includes('<img'), 'source HTML stays inert')
  }
  const js = highlight('jz`export const x = 1`\nreturn x')
  ok(js.includes('<span class="k">export</span>'), 'tagged body highlights as code')
  ok(js.includes('<span class="k">return</span>'), 'tokenization resumes after the tagged body')
  ok(highlightWat('(i32.const -1)').includes('<span class="n">-1</span>'), 'negative WAT literal is one number token')
})

test('web-smoke: dist/jz.js compiles the REPL sample + hero grid with no Node globals', () => {
  ok(introMatch, 'INTRO_SRC found in repl/index.html')
  // Fresh browser bundle — the artifact under test is what ships, not the source tree.
  const built = spawnSync(process.execPath, [join(ROOT, 'scripts/build-dist.mjs'), '--js-only'], { cwd: ROOT, timeout: 120_000, encoding: 'utf8' })
  is(built.status, 0, `dist build: ${built.stderr}`)
  for (const file of ['dist/jz.js', 'dist/cli.cjs', 'dist/interop.js', 'assets/sprae.js', 'assets/grid-current.wasm'])
    ok(built.stdout.includes(`wrote ${file}`), `${file} freshly built for Pages`)
  ok(!built.stdout.includes('wrote dist/jz.wasm'), 'browser build omits self-compilation')
  const bundle = readFileSync(join(ROOT, 'dist/jz.js'), 'utf8')
  ok(!bundle.includes('[ctx invariant]'), 'release bundle omits compiler lifecycle diagnostics')
  ok(!bundle.includes('JZ_DEBUG_INVARIANTS'), 'release bundle has no invariant environment probe')

  const driver = `
    // Browser condition: no Node globals. Delete BEFORE the bundle loads so any
    // unguarded reference throws exactly as it would in a <script type=module>.
    const sources = JSON.parse(${JSON.stringify(JSON.stringify({
      repl: { src: introMatch[1], opt: 'speed' },                                               // repl/index.html default (optimize radio: speed)
      gridCurrent: { src: readFileSync(join(ROOT, 'assets/grid-current.js'), 'utf8'), opt: 'speed' },  // index.html hero, dark theme
    }))})
    const gridBytes = (await import('node:fs')).readFileSync(${JSON.stringify(join(ROOT, 'assets/grid-current.wasm'))})
    delete globalThis.process
    delete globalThis.Buffer
    const { default: jz, compile } = await import(${JSON.stringify('file://' + join(ROOT, 'dist/jz.js'))})
    for (const [name, { src, opt }] of Object.entries(sources)) {
      const bytes = compile(src, { optimize: opt })                     // must not throw (the REPL path)
      new WebAssembly.Module(bytes)                                     // must validate
      const r = jz(src, { optimize: opt })                              // must instantiate + run top-level
      if (!r || !r.exports) throw new Error(name + ': no exports')
      console.log('ok', name, bytes.byteLength)
    }
    // and the compiled code must actually COMPUTE: the repl sample's orbit()
    const r = jz(sources.repl.src, { optimize: sources.repl.opt })
    const x = Number(r.exports.orbit(1000))
    if (!Number.isFinite(x) || x === 0) throw new Error('orbit(1000) computed ' + x)
    console.log('ok orbit', x)
    // the landing loads the prebuilt header module through the runtime alone, and it draws what its source draws
    const { instantiate } = await import(${JSON.stringify('file://' + join(ROOT, 'dist/interop.js'))})
    const engines = [instantiate(gridBytes).exports, await import(${JSON.stringify('file://' + join(ROOT, 'assets/grid-current.js'))})]
    const [wasm, js] = engines.map(g => { const px = g.resize(96, 64); g.configure(8, 1); g.spawn(.5, .5); g.frame(12.5); g.frame(12.75); return [...px] })
    if (!wasm.some(Boolean)) throw new Error('grid-current.wasm drew nothing')
    if (wasm.some((v, i) => v !== js[i])) throw new Error('grid-current.wasm and its JS source draw different pixels')
    console.log('ok gridModule')
  `
  const run = spawnSync(process.execPath, ['--input-type=module'], { input: driver, cwd: ROOT, timeout: 120_000, encoding: 'utf8' })
  is(run.status, 0, `browser-sim compile failed:\n${run.stderr || run.stdout}`)
  for (const name of ['repl', 'gridCurrent', 'orbit', 'gridModule'])
    ok(run.stdout.includes(`ok ${name}`), `${name} compiled + ran in browser condition`)
})

// cli.js runs dist/cli.cjs where it stands under node_modules, the sources anywhere else: the
// package here holds no sources, so what it prints and writes is the one file's.
test('web-smoke: the installed command is the checkout\'s, from one file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-installed-')), pkg = join(dir, 'node_modules/jz')
  try {
    mkdirSync(join(pkg, 'dist'), { recursive: true })
    for (const file of ['cli.js', 'package.json', 'dist/cli.cjs']) copyFileSync(join(ROOT, file), join(pkg, file))
    writeFileSync(join(dir, 'dep.js'), 'export const scale = 3\n')
    writeFileSync(join(dir, 'main.js'), `import { scale } from './dep.js'
export let f = (n) => { const a = new Float64Array(64); let s = 0; for (let i = 0; i < n; i++) { a[i & 63] = i * scale; s += a[i & 63] } return s }
export let where = () => import.meta.url\n`)
    writeFileSync(join(dir, 'bad.js'), 'export let f = () => missing\n')
    const env = { ...process.env, NODE_COMPILE_CACHE: join(dir, 'cache') }
    const run = (root, ...args) => {
      const r = spawnSync(process.execPath, [join(root, 'cli.js'), ...args], { cwd: dir, env, encoding: 'latin1', maxBuffer: 1 << 26 })
      return { status: r.status, out: r.stdout, err: r.stderr }
    }
    for (const args of [['--version'], ['--help'], ['main.js', '-o', '-'], ['main.js', '-O3', '--wat', '-o', '-'], ['main.js', '-O0', '--why', '-o', '-'], ['bad.js'], ['main.js', '--nope'], []]) {
      const installed = run(pkg, ...args), checkout = run(ROOT, ...args)
      is(installed.status, checkout.status, `jz ${args.join(' ')}: exit ${checkout.status}`)
      ok(installed.out === checkout.out, `jz ${args.join(' ')}: ${checkout.out.length} characters of output`)
      is(installed.err, checkout.err, `jz ${args.join(' ')}: messages`)
    }
    // the code kept from those runs, and what of it a later run may not take: a broken file, or one of another source as long
    if (!zlib.crc32 || !module.getCompileCacheDir) return
    const file = join(pkg, 'dist/cli.cjs')
    const kept = () => { const at = readdirSync(env.NODE_COMPILE_CACHE, { recursive: true }).filter(f => basename(f).startsWith('jz-')); is(at.length, 1, 'one file of kept code'); return join(env.NODE_COMPILE_CACHE, at[0]) }
    const code = readFileSync(kept()), wasm = run(ROOT, 'main.js', '-o', '-').out
    for (const [name, broken] of [['cut short', code.subarray(0, code.length >> 1)], ['empty', Buffer.alloc(0)], ['with a byte changed', Buffer.from(code).fill(code[code.length >> 1] ^ 1, code.length >> 1, (code.length >> 1) + 1)]]) {
      writeFileSync(kept(), broken)
      const r = run(pkg, 'main.js', '-o', '-')
      ok(r.status === 0 && r.out === wasm, `kept code ${name}: the same output`)
      ok(readFileSync(kept()).length > code.length >> 1, `kept code ${name}: kept anew`)
    }
    writeFileSync(file, readFileSync(file, 'latin1').replace('No input file specified', 'NO INPUT FILE SPECIFIED'), 'latin1')
    ok(run(pkg, '').err.startsWith('NO INPUT FILE'), 'another source of the same length runs as written')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
