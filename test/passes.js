// Stage-0 architecture gates:
//   1. REGISTRY COVERAGE — every flag any call site reads off the optimize
//      config must be declared in PASS_NAMES or TUNING_KEYS. An unlisted name
//      reads `undefined !== false` and silently runs at O0, breaking the
//      representation-free reference tier (six passes did exactly this).
//   2. FORMATTING INVARIANCE — comments/whitespace must never change output
//      bytes at any preset (a 5 KB comment used to flip the auto-tuner's
//      source-length heuristic: 70 B → 204 B on the same program).
import { execSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { PASS_NAMES, TUNING_KEYS } from '../src/optimize/index.js'
import { HELPER_COUNTERS } from '../src/helper-counters.js'
import { levels, onKernel } from './_matrix.js'
import { resolveOptimize } from '../src/optimize/config.js'
import { resolveModuleGraph } from '../src/resolve.js'
import { ctx } from '../src/ctx.js'
import { jz, compile } from './util.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('passes: bounds and implicit-effect proofs do not import their IR consumers', () => {
  const { modules } = resolveModuleGraph(join(ROOT, 'src/type/canonical-bounds.js'))
  const emitters = Object.keys(modules).filter(p => p.endsWith('/src/ir.js') || p.includes('/src/ir/') || p.includes('/module/'))
  is(emitters, [], 'a bounds proof is used by IR typing; importing emission creates a bootstrap cycle')
})

test('passes: interval fixpoints follow the compile budget without retaining certificates', () => {
  const src = `function put(a, i, v) { a[i] = v }
    function read(a, i) { return a[a[i]] }
    export function f() { const a = new Int32Array(4);
      for (let i = 0; i < 4; i++) put(a, i, i); return read(a, 3) }`
  const profiles = [2, 1, 1, { level: 1, intervalRanges: true }, 0,
    { level: 2, intervalRanges: false }, 3, 'size', 1]
  for (const profile of profiles) {
    const optimize = typeof profile === 'object' ? { ...profile, sourceInline: false } : { level: profile, sourceInline: false }
    const enabled = resolveOptimize(optimize).intervalRanges
    const runtime = jz(src, { optimize })
    is([runtime.exports.f(), runtime.exports.f()], [3, 3], `reuse ${JSON.stringify(profile)}`)
    if (onKernel()) continue
    const { put, read } = compile(src, { optimize, inspect: true }).inspect.functions
    // (what every call hands a parameter is the summary's own finding, at every tier; the pass below narrows from it)
    is(ctx.plans.programIndex.parameterAbiOf('put')?.get(1)?.range, [0, 3], 'the callers bound the index')
    is(put.params[1].range, [0, 3], 'the ordinary summary retains the signed-word ABI magnitude at every tier')
    is(read.params[0].arrayElemRange, enabled ? [0, 3] : undefined, 'the entire all-writers cycle follows its pass')
  }
  const boundary = `function read(a, i) { return a[i] }
    export function f(i) { const a = new Int32Array(4); a[0] = 7; a[3] = 9; return read(a, i) }`
  for (const profile of profiles) {
    const optimize = typeof profile === 'object' ? { ...profile, sourceInline: false } : { level: profile, sourceInline: false }
    const { f } = jz(boundary, { optimize }).exports
    for (const i of [0, 0, 3, 4, -1, .5, 4294967296, NaN, Infinity, -0, 0])
      is(f(i), [7, 0, 0, 9][i], `${JSON.stringify(profile)} index ${i}`)
  }
})

test('passes: global-write proof is shared and only built for a consumer', () => {
  const src = `let g = 1; const set = v => { g = v }
    export function f(n) { const before = g + g; set(n); return before + g + g }`
  for (const optimize of levels(0, 1, { level: 1, promoteGlobals: true }, 2)) {
    const profile = onKernel() ? undefined : {}
    const { f } = jz(src, { optimize, profile }).exports
    const usesWrites = optimize === 2 || typeof optimize === 'object'
    if (profile) {
      // (solved where a pass first asks what a call writes: once at most, and never where no pass asks)
      ok(profile.entries.filter(p => p.name === 'optMod:effects').length <= (usesWrites ? 1 : 0), 'the effects, solved once at most')
      ok(!profile.entries.some(p => p.name === 'optMod:volatileGlobals'), 'the precise proof subsumes the coarse scan')
    }
    is([f(0), f(7), f(7), f(-1)], [2, 14, 28, 12], 'writes through a callee remain visible across repeated calls')
  }
})

test('passes: every optimize-config read is a registered pass or tuning key', () => {
  const registered = new Set([...PASS_NAMES, ...TUNING_KEYS])
  const files = []
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (statSync(p).isDirectory()) walk(p)
      else if (f.endsWith('.js')) files.push(p)
    }
  }
  walk(join(ROOT, 'src'))
  walk(join(ROOT, 'module'))
  files.push(join(ROOT, 'index.js'))
  // Match the gate idioms: `optimize.NAME !==/===`, `optimize?.NAME !==/===`,
  // `_o.NAME !==/===`, `cfg.NAME ===/!==`, `o.NAME === false` — the receiver
  // must be an optimize-config alias, so key off the known alias spellings.
  const re = /(?:optimize\??|_o|cfg)\s*\.\s*([A-Za-z_$][\w$]*)\s*(?:!==|===)\s*(?:false|true|'|")/g
  // Bare truthy reads escape the comparison-shaped idiom above — the exact hole
  // that let `transform.optimize?.approxPow` (module/math.js) go unregistered
  // while this test claimed coverage.
  const reBare = /transform\.optimize\?\.\s*([A-Za-z_$][\w$]*)/g
  const unknown = new Map()
  for (const p of files) {
    // strip line + block comments so documented idioms don't false-positive
    const src = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    for (const rx of [re, reBare]) for (const m of src.matchAll(rx)) {
      const name = m[1]
      if (!registered.has(name)) {
        if (!unknown.has(name)) unknown.set(name, [])
        unknown.get(name).push(p.slice(ROOT.length + 1))
      }
    }
  }
  is([...unknown.keys()].sort().join(', '), '',
    `unregistered optimize flags read at call sites: ${[...unknown].map(([n, ps]) => `${n} (${ps[0]})`).join('; ')}`)
})

// The converse: a name nothing reads switches nothing, and a build with it off says nothing
// of its pass. Three plan sweeps stood so, each run at every level whatever its name was set
// to, and a run of each pass switched off over the corpus read them as passes without reach.
// A read is a member of a config (`cfg.NAME`, `OPTF.NAME`, `o['NAME']`) or a gate of the two
// pass tables (optimize/pass-table.js, optimize/watr-tail.js: `'NAME'`, `'+NAME'`, `'a NAME'`).
test('passes: every registered pass name is read by a switch', () => {
  const files = []
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (statSync(p).isDirectory()) walk(p)
      else if (f.endsWith('.js')) files.push(p)
    }
  }
  for (const d of ['src', 'module', 'jzify']) walk(join(ROOT, d))
  files.push(join(ROOT, 'index.js'))
  const strip = (p) => readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  const text = files.filter(p => p !== join(ROOT, 'src/passes.js')).map(strip).join('\n')
  const tables = ['src/optimize/pass-table.js', 'src/optimize/watr-tail.js'].map(f => strip(join(ROOT, f))).join('\n')
  const unread = PASS_NAMES.filter(n => !new RegExp(`\\.${n}\\b(?!\\s*\\()|\\[['"]${n}['"]\\]`).test(text) && !new RegExp(`['" +]${n}['" ]`).test(tables))
  is(unread.join(', '), '', 'pass names no switch reads')
})

test('passes: comments and whitespace never change output bytes', () => {
  const SRCS = [
    // small scalar program (the original 2.9× repro shape)
    `export let main = (n) => { let s = 0; for (let i = 0; i < n; i++) s += i * 2; return s }`,
    // typed-array program (exercises the auto-tuner's typed path)
    `export let main = (n) => {
  const a = new Float64Array(64)
  for (let i = 0; i < 64; i++) a[i] = i * 0.5
  let s = 0
  for (let i = 0; i < 64; i++) s += a[i]
  return s + n
}`,
  ]
  const PAD = '// ' + 'x'.repeat(97) + '\n'
  const pad5k = PAD.repeat(50)   // ~5 KB of comment
  for (const src of SRCS) {
    for (const optimize of levels(undefined, 0, 2, 'speed', 'size')) {
      const opts = optimize === undefined ? {} : { optimize }
      const plain = compile(src, opts)
      const padded = compile(pad5k + src + '\n' + pad5k, opts)
      is(plain.length, padded.length, `O${optimize}: byte count invariant under 10 KB of comments`)
      ok(Buffer.from(plain).equals(Buffer.from(padded)), `O${optimize}: bytes identical`)
    }
  }
})

test('passes: unknown optimize keys and presets fail loudly', () => {
  // Silent acceptance shipped wrong pipelines: { watrLcm: true } was a no-op
  // typo of watrLicm; optimize: 'sped' silently meant level 2.
  const throws = (fn, match, msg) => {
    try { fn() } catch (e) { ok(match.test(String(e.message)), `${msg}: ${e.message}`); return }
    ok(false, `${msg}: did not throw`)
  }
  throws(() => compile('export let f = () => 1', { optimize: { watrLcm: true } }), /watrLicm/,
    'typo key suggests the registered name')
  // Under JZ_TEST_OPTIMIZE legs the harness merges the string into { level },
  // so the throw comes from the level branch — accept either message.
  throws(() => compile('export let f = () => 1', { optimize: 'sped' }), /optimize(\.level)? takes true, false, 'size' or 'speed'; got 'sped'/,
    'unknown preset string throws')
  throws(() => compile('export let f = () => 1', { optimize: { level: 7 } }), /optimize\.level takes true, false, 'size' or 'speed'; got '7'/,
    'unknown level throws')
  // Registered tuning keys still pass through.
  compile('export let f = (x) => Math.pow(x, 0.2)', { optimize: { approxPow: true } })
  compile('export let f = () => 1', { optimize: { noSimd: true } })
})

test('passes: dead code never changes retained-code bytes (no hidden auto-tuning)', () => {
  // The retired AST-shape auto-tuner flipped watr:false past size thresholds,
  // so appending DEAD functions changed the LIVE function's optimization (+30%
  // size at the crossing).
  const live = `export let f = (x) => x * 2 + 1`
  const dead = live + '\n' + Array.from({ length: 60 }, (_, i) =>
    `let unused${i} = (a) => { let s = 0; for (let k = 0; k < 9; k++) s += a * k; return s }`).join('\n')
  // Explicit level 2 always; the bare-default form ONLY when no JZ_TEST_OPTIMIZE
  // env override is in play — under the O0 battery leg treeshake is off BY DESIGN,
  // so dead code legitimately stays and byte equality doesn't apply.
  const envTier = typeof process !== 'undefined' && process.env?.JZ_TEST_OPTIMIZE != null
  for (const opts of envTier ? [{ optimize: 2 }] : [{ optimize: 2 }, {}]) {
    const a = compile(live, opts), b = compile(dead, opts)
    is(a.length, b.length, `byte count stable under appended dead code (${opts.optimize ?? 'default'})`)
    ok(Buffer.from(a).equals(Buffer.from(b)), `bytes identical under appended dead code (${opts.optimize ?? 'default'})`)
  }
})

test('passes: emission tier never writes durable analysis state (slice-4 exit grep)', () => {
  // Stage 2's finish line, held statically: emit and the module/ tier contain
  // ZERO updateRep / schema.vars.set calls — discovery lives in plan passes,
  // emission products in transient channels (localValTypesOverlay, closureAux).
  // A static source check beats a runtime tripwire here: it needs no subset
  // support in the self-compile kernel (a Proxy-based guard broke the kernel
  // build — 'Proxy' is not jz) and covers paths no test executes.
  const files = []
  const walkDir = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (statSync(p).isDirectory()) walkDir(p)
      else if (f.endsWith('.js')) files.push(p)
    }
  }
  walkDir(join(ROOT, 'module'))
  walkDir(join(ROOT, 'src/compile/emit'))
  files.push(join(ROOT, 'src/compile/emit.js'))
  const offenders = []
  for (const p of files) {
    const src = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    for (const pat of [/\bupdateRep\s*\(/g, /schema\.vars\.set\s*\(/g])
      if (pat.test(src)) offenders.push(`${p.slice(ROOT.length + 1)}: ${pat.source}`)
  }
  is(offenders.join(', '), '', `emission-tier durable writes: ${offenders.join('; ')}`)
})

test('passes: no bare optimization-object truthiness gates (audit P1 exit grep)', () => {
  // resolveOptimize(0) returns an all-false OBJECT — truthy. Every emit-time
  // transform must read a NAMED registered flag
  // (`ctx.transform.optimize?.pass`); the whole-object read is legal only for
  // presence checks on properties.
  const files = []
  const walkDir = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (statSync(p).isDirectory()) walkDir(p)
      else if (f.endsWith('.js')) files.push(p)
    }
  }
  walkDir(join(ROOT, 'module'))
  walkDir(join(ROOT, 'src'))
  const offenders = []
  const BARE = /ctx\.transform\.optimize\s*(?:\)\s*\{|\?[^.]|&&)/g
  for (const p of files) {
    const src = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    let m
    while ((m = BARE.exec(src))) {
      // `if (ctx.transform.optimize) {` / `… ? … :` / `… && …` — truthiness use
      offenders.push(`${p.slice(ROOT.length + 1)}: …${src.slice(Math.max(0, m.index - 20), m.index + 30).replace(/\s+/g, ' ')}…`)
    }
  }
  is(offenders.join(', '), '', `bare optimize-object gates: ${offenders.join('; ')}`)
})

test('passes: raw stdlib assignments never shadow a reg()-registered name (stdlib two-dialect gate)', () => {
  // CONTRIBUTING's stdlib registration rule: raw `ctx.core.emit[name] = fn` /
  // `bind(name, fn)` is the default dialect — dep-free/arity-irrelevant
  // handlers call `inc()` inline, no `reg()` needed. `reg(name, deps, fn)`
  // (→ `emitter()`, src/ctx.js) is REQUIRED whenever deps must be
  // auto-included on every call or `.argc` must be set explicitly (a raw
  // handler has neither — arity falls back to `fn.length`, deps fall back to
  // whatever `inc()` calls its own body remembers to make). Both dialects
  // coexist by design (~34 reg() sites, ~580 raw) — this gate does NOT pick
  // a dialect for new code, that's a body-content judgment no grep can make.
  // It catches the one silently-dangerous MECHANICAL failure instead: a raw
  // assignment textually AFTER a reg() call for the SAME name in the SAME
  // top-level scope, which would overwrite reg()'s wrapper and drop its
  // auto-inc(deps)/`.argc` with no error — the handler just quietly loses
  // its dependency guarantee. (The reverse order — reg() overwriting an
  // earlier raw assignment — just orphans dead code; not gated here, fix on
  // sight.) Scoped per top-level function, not whole-file: module files
  // sometimes define mutually-exclusive setup twins (console.js/fs.js/
  // timer.js's setupWasi vs setupJsHost) that legitimately reuse names.
  const files = []
  const walkDir = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (statSync(p).isDirectory()) walkDir(p)
      else if (f.endsWith('.js')) files.push(p)
    }
  }
  walkDir(join(ROOT, 'module'))
  const SCOPE = /^(?:export default[^\n]*=>\s*\{|(?:export\s+)?const\s+[A-Za-z_$][\w$]*\s*=[^\n]*=>\s*\{|function\s+[A-Za-z_$][\w$]*\s*\()/gm
  const EVENTS = /\breg\(\s*['"]([^'"]+)['"]|ctx\.core\.emit\[\s*['"]([^'"]+)['"]\s*\]\s*=(?!=)|\bbind\(\s*['"]([^'"]+)['"]/g
  const offenders = []
  for (const p of files) {
    const src = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    const bounds = [...src.matchAll(SCOPE)].map(m => m.index)
    if (!bounds.length || bounds[0] !== 0) bounds.unshift(0)
    bounds.push(src.length)
    for (let i = 0; i < bounds.length - 1; i++) {
      const chunk = src.slice(bounds[i], bounds[i + 1])
      const registered = new Set()
      let m
      EVENTS.lastIndex = 0
      while ((m = EVENTS.exec(chunk))) {
        if (m[1] !== undefined) registered.add(m[1])
        else {
          const name = m[2] ?? m[3]
          if (registered.has(name)) {
            const line = chunk.slice(0, m.index).split('\n').length
            offenders.push(`${p.slice(ROOT.length + 1)}:~L${line} raw assignment shadows reg('${name}')`)
          }
        }
      }
    }
  }
  is(offenders.join(', '), '', `raw stdlib assignments shadowing reg(): ${offenders.join('; ')}`)
})

test('passes: duplicate stdlib registration throws at registration time, both dialect orders (stdlib fail-fast)', async () => {
  // Runtime counterpart to the static gate above (CONTRIBUTING "Stdlib
  // registration"): registerName/verifyRegistrationIntegrity (src/ctx.js,
  // wired into reg()/wat()/registerGetter()/bind() — src/bridge.js — and
  // includeModule() — src/autoload.js) make a duplicate name-registration
  // fail LOUD at registration time instead of the module/*.js text scan
  // being the only line of defense. Exercises both temporal orders: a raw
  // assignment before reg() (caught immediately, registerName's own
  // pre-write check) and a raw assignment after reg() (the historically
  // silent, dangerous direction CONTRIBUTING singles out — caught by
  // verifyRegistrationIntegrity right after the clobbering module's
  // init(ctx) returns). Uses src/ctx.js directly (not real module/*.js
  // sources) so this test pins the MECHANISM, independent of which real
  // stdlib names happen to collide today.
  // NOTE (CompileSession Slice B, .work/archive/compile-session-design.md §3): `ctx`
  // is imported through the module namespace object (`m`) and read as `m.ctx`
  // at each use, NEVER destructured into a local binding — `reset()` now
  // reassigns the whole `ctx` export by identity (`export let ctx`) rather
  // than mutating it in place, so a `const { ctx } = ...` destructure would
  // snapshot ONE session's object and silently stop tracking later resets
  // (a write onto that stale snapshot would never be seen by ctx.js's own
  // internal reads of the live binding, e.g. registerName's `ctx.core.
  // currentModule`). `m.reset`/`m.registerName`/`m.verifyEmitIntegrity` are
  // stable function references (never reassigned), safe to hold directly.
  const m = await import('../src/ctx.js')
  const { bind } = await import('../src/bridge.js')
  const { reset, registerName, verifyEmitIntegrity } = m
  const noopBridge = { emit: () => {}, emitReference: () => {}, emitVoid: () => {}, flat: () => {}, body: () => {}, bool: () => {}, idx: () => {}, spread: () => {}, emitIdentitySafe: () => {} }
  const freshHandler = () => Object.assign(() => 1, { deps: [], argc: 0 })

  // combo 1: raw assignment first, reg() second — caught immediately.
  reset({}, {}, noopBridge)
  m.ctx.core.currentModule = 'testModuleA'
  m.ctx.core.emit['__testDup1'] = () => 0
  let threw = null
  try { registerName(m.ctx.core.emit, m.ctx.core.regEmitOrder, m.ctx.core.regEmitDialect, m.ctx.core.regEmitModule, m.ctx.core.regEmitValue, '__testDup1', 'reg', freshHandler()) }
  catch (e) { threw = e }
  ok(threw, 'raw-then-reg: registerName throws')
  ok(threw && /already exists/.test(threw.message) && /__testDup1/.test(threw.message), 'raw-then-reg: message names the colliding name')

  // combo 2: reg() first, raw assignment second — caught post-hoc, after the
  // clobbering module's init(ctx) would have returned.
  reset({}, {}, noopBridge)
  m.ctx.core.currentModule = 'testModuleB'
  registerName(m.ctx.core.emit, m.ctx.core.regEmitOrder, m.ctx.core.regEmitDialect, m.ctx.core.regEmitModule, m.ctx.core.regEmitValue, '__testDup2', 'reg', freshHandler())
  m.ctx.core.currentModule = 'testModuleC'
  m.ctx.core.emit['__testDup2'] = () => 2   // raw clobber — drops the emitter() wrapper's .deps tag
  threw = null
  try { verifyEmitIntegrity(m.ctx.core.emit, m.ctx.core.regEmitOrder, m.ctx.core.regEmitDialect, m.ctx.core.regEmitModule, m.ctx.core.regEmitValue) }
  catch (e) { threw = e }
  ok(threw, 'reg-then-raw: verifyEmitIntegrity throws')
  ok(threw && /silently overwritten/.test(threw.message) && /__testDup2/.test(threw.message), 'reg-then-raw: message names the colliding name')

  // combo 3: reg() twice for the same name — caught immediately, same as combo 1.
  reset({}, {}, noopBridge)
  m.ctx.core.currentModule = 'testModuleD'
  registerName(m.ctx.core.emit, m.ctx.core.regEmitOrder, m.ctx.core.regEmitDialect, m.ctx.core.regEmitModule, m.ctx.core.regEmitValue, '__testDup3', 'reg', freshHandler())
  threw = null
  try { registerName(m.ctx.core.emit, m.ctx.core.regEmitOrder, m.ctx.core.regEmitDialect, m.ctx.core.regEmitModule, m.ctx.core.regEmitValue, '__testDup3', 'reg', freshHandler()) }
  catch (e) { threw = e }
  ok(threw, 'reg-then-reg: registerName throws')
  ok(threw && /already registered/.test(threw.message) && /testModuleD/.test(threw.message), 'reg-then-reg: message names the original registering module')

  // combo 4 (flat-key raw-vs-raw class, .work/archive/printer-trio.md): bind() then
  // bind() again for the SAME flat key from a different module — caught
  // immediately, exactly like reg()-then-reg(). Before this guard, TWO
  // bind() writers for one flat name silently "last one wins" by design
  // (CONTRIBUTING's old carve-out) — the class that let date.js's raw
  // `.valueOf` clobber string.js's bind()'d `.valueOf` go undetected.
  reset({}, {}, noopBridge)
  m.ctx.core.currentModule = 'testModuleE'
  bind('__testDup4', freshHandler())
  threw = null
  try { bind('__testDup4', freshHandler()) } catch (e) { threw = e }
  ok(threw, 'bind-then-bind (flat key): throws')
  ok(threw && /already registered/.test(threw.message) && /testModuleE/.test(threw.message), 'bind-then-bind: message names the original registering module')

  // combo 5 (THE historical shape, byte-for-byte): bind() registers a flat
  // key first (string.js's `bind('.valueOf', …)`), a LATER raw assignment
  // — not bind(), a literal `ctx.core.emit[name] = …`, exactly date.js's
  // pre-fix `ctx.core.emit['.valueOf'] = emitDateGetTime` — clobbers it.
  // Undetectable at the moment of the raw write (no Proxy), so this is
  // verifyEmitIntegrity's post-hoc catch, same as combo 2, but now reached
  // from bind()'s ledger entry instead of only reg()'s.
  reset({}, {}, noopBridge)
  m.ctx.core.currentModule = 'string'
  bind('.valueOf', (val) => val)                    // string.js's generic identity fallback
  m.ctx.core.currentModule = 'date'
  m.ctx.core.emit['.valueOf'] = (d) => 0             // date.js's pre-fix raw clobber (emitDateGetTime, shape-only)
  threw = null
  try { verifyEmitIntegrity(m.ctx.core.emit, m.ctx.core.regEmitOrder, m.ctx.core.regEmitDialect, m.ctx.core.regEmitModule, m.ctx.core.regEmitValue) }
  catch (e) { threw = e }
  ok(threw, 'bind-then-raw (flat key, the date.js/string.js shape): verifyEmitIntegrity throws')
  ok(threw && /silently overwritten/.test(threw.message) && /\.valueOf/.test(threw.message), 'bind-then-raw: message names the colliding key')

  // combo 6: raw assignment first, bind() second (same flat key) — caught
  // immediately, registerName's pre-write check sees the raw value already
  // occupying the slot (mirrors combo 1, through bind() instead of reg()).
  reset({}, {}, noopBridge)
  m.ctx.core.currentModule = 'testModuleF'
  m.ctx.core.emit['__testDup6'] = () => 0
  threw = null
  try { bind('__testDup6', freshHandler()) } catch (e) { threw = e }
  ok(threw, 'raw-then-bind (flat key): throws')
  ok(threw && /already exists/.test(threw.message) && /__testDup6/.test(threw.message), 'raw-then-bind: message names the colliding name')

  // combo 7 (carve-out proof): TYPE-QUALIFIED keys (`.type:method`) are
  // namespaced by design and stay unguarded — two bind() writers for the
  // SAME type-qualified name never throw.
  reset({}, {}, noopBridge)
  m.ctx.core.currentModule = 'testModuleG'
  bind('.date:__testDup7', freshHandler())
  m.ctx.core.currentModule = 'testModuleH'
  let qualifiedThrew = null
  try { bind('.date:__testDup7', freshHandler()) } catch (e) { qualifiedThrew = e }
  ok(!qualifiedThrew, 'bind-then-bind (type-qualified key): does NOT throw — namespaced by design')

  // Sanity: a real compile still works after directly poking ctx.core above —
  // reset() rebuilds ctx.core.emit/regEmitOrder/etc. from scratch each call,
  // so the synthetic '__testDup*' entries never leak into a real compile.
  const out = compile('let x = [1, 2, 3]; console.log(x.length)')
  ok(out && out.length > 8, 'real compile unaffected by the synthetic collisions above')
})

test('passes: HELPER_COUNTERS names exist in module/src sources (drift gate)', () => {
  // HELPER_COUNTERS (src/helper-counters.js) is a hand-maintained allowlist of hot
  // WAT stdlib helpers instrumented for --helper-counters profiling. It drifts
  // silently in both directions: a helper renamed/deleted in module/*.js leaves a
  // stale entry that profiles nothing (instrumentHelperCounter's guard just no-ops),
  // and a genuinely hot new helper that's never added never shows up in the
  // ranking — neither failure throws. Gate (the passes.js registry idiom, applied
  // to this second hand-maintained list): every listed helper name must appear as
  // a quoted string literal somewhere in module/*.js or src/*.js OTHER than
  // helper-counters.js itself (that file's own array trivially contains every
  // name it lists, so it's excluded — checking against it would make the gate
  // vacuous) — the practical greppable proxy for "this name is still real."
  const files = []
  const walkDir = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (statSync(p).isDirectory()) walkDir(p)
      else if (f.endsWith('.js') && p !== join(ROOT, 'src/helper-counters.js')) files.push(p)
    }
  }
  walkDir(join(ROOT, 'module'))
  walkDir(join(ROOT, 'src'))
  const corpus = files.map(p => readFileSync(p, 'utf8')).join('\n')
  const missing = HELPER_COUNTERS
    .filter(([helper]) => !corpus.includes(`'${helper}'`) && !corpus.includes(`"${helper}"`))
    .map(([helper]) => helper)
  is(missing.join(', '), '', `HELPER_COUNTERS names missing from module/src sources: ${missing.join(', ')}`)
})
