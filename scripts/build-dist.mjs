#!/usr/bin/env node
/**
 * Build the portable standalone artifacts under dist/ (gitignored; produced on
 * demand and for publish):
 *
 *   dist/jz.js   — minified single-file ESM bundle of the JS compiler (index.js
 *                  + its src/ graph + subscript's expression core + watr backend). Drop
 *                  it anywhere with a JS runtime: `import jz from './jz.js'`.
 *   dist/cli.cjs — the command line and the compiler in one file: what `jz` runs where it is
 *                  installed from npm (cli.js). A checkout's `jz` runs its sources.
 *   dist/interop.js — minified jz/interop bridge (instantiate.js over the host
 *                  runtime: value marshalling, no compiler).
 *   assets/sprae.js — minified bundle of sprae (a WEB asset, not compiler dist):
 *                  the landing binds its live bench figures with sprae `:text`
 *                  directives. Resolved from the npm package or a sibling dy/sprae.
 *   assets/grid-current.wasm — the landing's header animation, assets/grid-current.js
 *                  compiled by dist/jz.js, so the page loads a module, not the compiler.
 *   dist/jz.wasm — the jz compiler compiled to wasm by jz (full self-compile). Its
 *                  default export is `compileSelf(source) → wasm bytes`: the whole
 *                  pipeline (parse → jzify → prepare → compile → watr-encode) runs
 *                  in wasm, no host help. Built from scripts/self.js — same artifact
 *                  the self-compile gate builds (scripts/self-compile-build.mjs).
 *
 * Run: npm run build (all artifacts), npm run build:web (browser assets only).
 */
import { build } from 'esbuild'
import { writeFileSync, mkdirSync, statSync, existsSync, readFileSync } from 'node:fs'
import { stripWatTemplates } from './wat-strip.mjs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../index.js'
import { compileInternal } from '../src/compiler.js'
import jzify from '../jzify/index.js'
import { gzipSync } from 'node:zlib'
import { specializeInvariants, resolveSelfCompileBuild } from './build-profile.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = resolve(ROOT, 'dist')
const ASSETS = resolve(ROOT, 'assets')   // web-only assets (site.css, fonts, the sprae bundle) — NOT compiler dist
mkdirSync(OUT, { recursive: true })
mkdirSync(ASSETS, { recursive: true })
const kb = (p) => (statSync(p).size / 1024).toFixed(1) + ' kB'

// ── dist/jz.js — minified ESM bundle of the JS compiler ──────────────────────
const jsOut = resolve(OUT, 'jz.js')
// WAT templates in module/*.js ship their comments + indentation through the
// minifier (string content is verbatim) — strip them at bundle time only; the
// sources stay documented. Whitespace-only for the WAT parser: outputs are
// byte-identical (gated by the corpus compare in scripts/wat-strip.mjs's
// header + the examples smoke below).
const releaseSource = {
  name: 'release-source',
  setup(b) {
    b.onLoad({ filter: /\.js$/ }, args => {
      if (!args.path.startsWith(ROOT + '/') || args.path.includes('/node_modules/')) return
      let source = specializeInvariants(readFileSync(args.path, 'utf8'))
      if (/\/module\/[^/]+\.js$/.test(args.path)) source = stripWatTemplates(source)
      return { contents: source, loader: 'js' }
    })
  },
}
await build({
  entryPoints: [resolve(ROOT, 'index.js')],
  bundle: true,
  minify: true,
  format: 'esm',
  plugins: [releaseSource],
  // neutral, not node: the primary consumers are browser <script type=module> tags
  // (landing/REPL). A node-platform bundle let an unguarded `process.env` debug line
  // ship and break every loop compile in every browser (test/web-smoke.js pins this).
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2022',
  legalComments: 'none',
  outfile: jsOut,
})
console.log('wrote dist/jz.js  ', kb(jsOut))

// wat-strip parity spot-gate: the stripped bundle must emit byte-identical
// wasm (whitespace-only transform). Three shape-diverse probes per build;
// the full corpus gate is scripts/wat-strip-gate — run it on any stripper change.
{
  const distCompile = (await import(jsOut)).compile
  for (const [name, src] of [
    ['typed', 'export let f = (n) => { const a = new Float64Array(64); let s = 0; for (let i = 0; i < n; i++) { a[i & 63] = i * 0.5; s += a[i & 63] } return s }'],
    ['dict', 'export let f = (n) => { const c = {}; const ks = ["a","b","c"]; for (let i = 0; i < n; i++) { const k = ks[i % 3]; c[k] = (c[k] | 0) + 1 } return (c.a | 0) + (c.b | 0) * 2 }'],
    ['string', 'export let f = (n) => { let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(97 + (i % 26)); return s.length }'],
  ]) {
    const a = compile(src, { optimize: 'speed' }), b = distCompile(src, { optimize: 'speed' })
    if (a.length !== b.length || Buffer.compare(Buffer.from(a), Buffer.from(b)) !== 0)
      throw new Error(`wat-strip parity DIFF on ${name} probe: source ${a.length} B vs dist ${b.length} B — dist/jz.js diverged from index.js`)
  }
  console.log('  wat-strip parity: 3 probes byte-identical')
}

// ── dist/interop.js — minified jz/interop bridge (host runtime, no compiler) ──
const interopOut = resolve(OUT, 'interop.js')
await build({
  entryPoints: [resolve(ROOT, 'instantiate.js')],
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  legalComments: 'none',
  outfile: interopOut,
})
console.log('wrote dist/interop.js', kb(interopOut))

// ── dist/cli.cjs — the command line, one file: 512 modules take three times as long to load. A script, not a
// module: V8 hands back the code it made of one (cli.js), ASCII alone, as esbuild writes it: a string of bytes ──
const cliOut = resolve(OUT, 'cli.cjs')
await build({
  entryPoints: [resolve(ROOT, 'src/cli.js')],
  bundle: true,
  minify: true,
  format: 'cjs',
  plugins: [releaseSource],
  platform: 'node',
  target: 'es2022',
  legalComments: 'none',
  charset: 'ascii',
  // (a script's own place, from which the compiler finds its threads' file: src/threads/pool.js)
  define: { 'import.meta.url': '__url' },
  banner: { js: "const __url=require('node:url').pathToFileURL(__filename).href;" },
  outfile: cliOut,
})
if (readFileSync(cliOut).some(byte => byte > 127)) throw new Error('dist/cli.cjs holds a character past ASCII: cli.js reads it as bytes')
console.log('wrote dist/cli.cjs  ', kb(cliOut))

// ── assets/sprae.js — a WEB asset, not compiler dist: the landing binds its live bench figures with
// sprae (`:text` over bench/results.json) and statically imports ./assets/sprae.js, so the build must
// emit it. Resolve from the npm package if installed, else a sibling `dy/sprae` checkout. ───────────
let spraeEntry = null
try { spraeEntry = fileURLToPath(import.meta.resolve('sprae')) } catch {}
if (!spraeEntry) { const sib = resolve(ROOT, '../sprae/sprae.js'); if (existsSync(sib)) spraeEntry = sib }
if (spraeEntry) {
  const spraeOut = resolve(ASSETS, 'sprae.js')
  await build({ entryPoints: [spraeEntry], bundle: true, minify: true, format: 'esm', platform: 'neutral', target: 'es2022', legalComments: 'none', outfile: spraeOut })
  console.log('wrote assets/sprae.js', kb(spraeOut))
} else {
  throw new Error('sprae not found — install dependencies before building browser assets')
}

// ── assets/grid-current.wasm — the landing's header current, compiled here so the page only instantiates it.
// The bundle compiles it (byte-identical to the source compiler, gated above, and several times faster).
{
  const gridOut = resolve(ASSETS, 'grid-current.wasm')
  const { compile: distCompile } = await import(jsOut)
  writeFileSync(gridOut, distCompile(readFileSync(resolve(ASSETS, 'grid-current.js'), 'utf8'), { optimize: 'speed' }))
  console.log('wrote assets/grid-current.wasm', kb(gridOut))
}

// Pages serves browser assets, never the self-compiled compiler.
// Keep bootstrap correctness/performance in their own gates.
if (process.argv.includes('--js-only')) process.exit(0)

// ── dist/jz.wasm — the jz compiler, compiled to wasm by jz (full self-compile) ───
// Both builders use the shared bootstrap configuration, including diagnostic
// overrides. The hosted compiler still honors each program's requested profile.
const wasmOut = resolve(OUT, 'jz.wasm')
const profile = resolveSelfCompileBuild()
// The bootstrap profile's flags (collection compaction, helper counters) are internal ones.
const wasm = compileInternal(profile.graph.code, {
  host: 'js',
  modules: profile.graph.modules,
  memory: profile.memory,
  optimize: profile.optimize,
  _hostNames: false, // it is run without imports: no `process` to ask of (src/prepare/handlers.js hostNamed)
  _compactCollections: profile.compactCollections,
  helperCounters: profile.helperCounters,
  helperCallsites: profile.helperCallsites,
}, jzify)
new WebAssembly.Module(wasm)  // validate before writing
writeFileSync(wasmOut, wasm)
console.log('wrote dist/jz.wasm', kb(wasmOut))
