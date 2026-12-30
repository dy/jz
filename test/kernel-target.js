// Self-compiled compile target for `JZ_TEST_TARGET=jz.wasm node test/index.js`.
//
// Routes every `compile` (and thus jz()) through a kernel — jz's whole pipeline (parse
// → jzify → prepare → compile → watr-encode) compiled to wasm BY jz. Running the whole
// suite this way is the test matrix with the compiler being jz-compiled-by-jz: any
// divergence from the native run is a self-compile bug.
//
// The kernel is named, never substituted: JZ_KERNEL=<file> names explicit bytes
// (a private review kernel); the jz.wasm leg (JZ_TEST_TARGET=jz.wasm) consumes
// dist/jz.wasm by name and never builds it; a native run of a kernel harness
// (kernel-parity, kernel-oracle) gets a fresh private build through the shared
// transaction (test/_self-build.js), never dist.
//
// Supported options (strict, optimize, modules, host, sourceType, memory limits,
// imported/shared memory, alloc, warnings, WAT)
// travel through scripts/self.js's compiler ABI. Native-only inspection hooks
// do not reach the wasm compiler.
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import v8 from 'node:v8'
import vm from 'node:vm'
import { instantiate } from '../interop.js'
import { foldOptions } from '../src/options.js'
import { overflowed, nestingOf } from '../src/parse.js'
import { selfBytes } from './_self-build.js'

// Reclaim dead kernel instances. Each compile gets a FRESH 8192-page instance
// (512 MB committed, see getSelfModule below) whose Memory lives OUTSIDE the JS
// heap — thousands of dead instances add ~zero GC pressure, so a full test:wasm
// leg balloons past 20 GB RSS without a single major GC. Force a collection
// every few compiles: bounds live instances to GC_EVERY × 512 MB (~2 GB) for a
// few ms of GC each. Tunable via JZ_KERNEL_GC_EVERY (0 disables).
v8.setFlagsFromString('--expose-gc')
const gc = vm.runInNewContext('gc')
v8.setFlagsFromString('--no-expose-gc')
const GC_EVERY = process.env.JZ_KERNEL_GC_EVERY == null ? 4 : Number(process.env.JZ_KERNEL_GC_EVERY)
let compileCount = 0
const freshSelf = () => {
  // Count attempts before allocating: a throwing compile must release just as
  // a successful one does, after the previous instance has left its stack.
  if (GC_EVERY && ++compileCount % GC_EVERY === 0) gc()
  return instantiate(getSelfModule())
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELF = join(ROOT, 'dist/jz.wasm')

// The hosted leg's level for an unspecified `optimize`: 2, the default until land-c52 (test/_env.js: at
// the default's passes, the speed tier's, the hosted compiler outgrows its heap on programs of the
// suite), overridable by JZ_TEST_OPTIMIZE the same way test/_env.js applies it. The
// kernel doesn't pass through setupCtx, so the wat branch reconstructs the same default to keep
// optimize-dependent shape tests comparing like-for-like.
const DEFAULT_OPT = (() => {
  const v = process.env.JZ_TEST_OPTIMIZE
  if (v == null) return 2
  if (/^-?\d+$/.test(v)) return Number(v)
  if (v === 'false') return false
  return v  // 'size' | 'speed'
})()

// Cache the compiled Module (one expensive WebAssembly.Module compile), then hand a
// FRESH Instance to every compile. The wasm's in-wasm reset() leaves a little module
// state behind across compiles on a reused instance (regex capture slots re-declare →
// "Duplicate local"); a real self-compile run compiles one program per instance, so a
// fresh instance per compile both models that and keeps the test:wasm signal free of
// cross-compile contamination. `instantiate` accepts a Module, so this is just a new
// Instance (fresh memory) — no recompile. Cache failure as well: a later test must not
// retry or consume an artifact that appeared after this run's build/read failed.
let selfModule, selfFailure
/** Which kernel this process consumes, by name. */
export const kernelSource = () => process.env.JZ_KERNEL ? `JZ_KERNEL ${process.env.JZ_KERNEL}` : process.env.JZ_TEST_TARGET === 'jz.wasm' ? 'dist/jz.wasm' : 'fresh private build'
const getSelfModule = () => {
  if (selfModule) return selfModule
  if (selfFailure) throw selfFailure
  try {
    let bytes
    if (process.env.JZ_KERNEL) {
      bytes = readFileSync(process.env.JZ_KERNEL)
      if (!WebAssembly.validate(bytes)) throw new Error(`JZ_KERNEL ${process.env.JZ_KERNEL} is not valid wasm`)
    } else if (process.env.JZ_TEST_TARGET === 'jz.wasm') {
      if (!existsSync(SELF)) throw new Error('dist/jz.wasm missing: the jz.wasm leg consumes the built artifact by name (npm run build) and never builds or substitutes it')
      bytes = readFileSync(SELF)
    } else bytes = selfBytes()
    return selfModule = instantiate(bytes).module
  } catch (e) {
    selfFailure = e
    throw e
  }
}

// Compile-level optimize config (matching the native default) as a kernel optJSON
// string, or 0 when optimize is explicitly off. Shared by the --wat and warnings legs.
// opts.modules → one JSON dict over the wasm ABI (self.js setupSelf reads it
// into ctx.module.importSources — the same channel native compile() uses).
const modulesJSONFor = (self, opts) =>
  opts.modules ? self.memory.String(JSON.stringify(opts.modules)) : 0

// opts.host ('wasi' | 'js') → plain string over the ABI; 0 = native undefined default.
const hostFor = (self, opts) => opts.host ? self.memory.String(opts.host) : 0
const sourceTypeFor = (self, opts) => opts.sourceType ? self.memory.String(opts.sourceType) : 0
const buildJSONFor = (self, opts) => {
  if (!opts.imports && opts.alloc == null && opts.memory == null && !opts.importMemory && !opts.sharedMemory && opts.maxMemory == null && opts.fixedMemory == null && opts._compactCollections == null && !opts.whyNotRewind && !opts.whyNotSimd && !opts._open) return 0
  let imports, externalImports = false
  if (opts.imports) {
    imports = Object.create(null)
    for (const [mod, members] of Object.entries(opts.imports)) {
      const specs = Object.create(null)
      // Constants may be non-enumerable (Math.PI). Numeric text preserves
      // infinities, NaN and signed zero through the JSON ABI.
      for (const name of Object.getOwnPropertyNames(members || {})) {
        const value = members[name]
        specs[name] = typeof value === 'function' ? {params: value.length}
          : typeof value === 'number' ? (Object.is(value, -0) ? '-0' : String(value)) : value
        if (typeof value === 'function') externalImports = true
      }
      imports[mod] = specs
    }
  }
  // Implementations stay in the host; only signatures and constants travel.
  return self.memory.String(JSON.stringify({
    alloc: opts.alloc, memory: typeof opts.memory === 'number' ? opts.memory : undefined,
    importMemory: !!opts.importMemory || !!opts.memory && typeof opts.memory !== 'number',
    sharedMemory: !!opts.sharedMemory,
    maxMemory: opts.maxMemory,
    fixedMemory: opts.fixedMemory,
    compactCollections: opts._compactCollections,
    whyNotRewind: !!opts.whyNotRewind, whyNotSimd: !!opts.whyNotSimd, open: opts._open,
    imports, externalImports,
  }))
}

const optJSONFor = (self, opts) => {
  if (opts.optimize === false || opts.optimize === 0) return 0
  const base = opts.optimize == null ? DEFAULT_OPT : opts.optimize
  if (base === false || base === 0) return 0
  // (an object that names no level starts from level 2, as it did: unnamed, the kernel would start from the default)
  const unnamed = base && typeof base === 'object' && (base.level == null || base.level === true)
  const o = unnamed ? { ...base, level: 2 } : (base && typeof base === 'object') ? base : { level: base === true ? 2 : base }
  return self.memory.String(JSON.stringify(o))
}

// A walk that runs out of stack inside the kernel ends in the engine's RangeError,
// which no code of the kernel can catch (wasm catches no stack overflow: a
// try/catch around a runaway recursion in a compiled program does not see it,
// on either level), and the instance it leaves is a compile cut off mid-phase:
// its arena bumped past the phase marks, phases open, the escape and park state
// entered with the values that end them gone with the unwound frames. So the
// host names the nesting, once the overflow has unwound, by the measure the
// native compiler takes (src/compiler.js nestingError, src/parse.js nestingOf):
// the deepest tree among the sources, named past 200 levels, the measuring
// parse's own nesting error where it runs out; nothing of the instance is read
// again. A shallow tree that overflows stays the engine's error, a jz bug.
const DEEP = 200
const named = (code, opts, cause) => {
  let best = null
  for (const src of [code, ...Object.values(opts.modules ?? {})]) {
    if (typeof src !== 'string') continue
    const n = nestingOf(src, opts.sourceType || 'jz', 0)
    if (n && (!best || n.depth > best.depth)) best = n
  }
  return best && best.depth >= DEEP ? new SyntaxError(`nesting too deep to compile: ${best.depth} levels, ${best.construct} the most of them`, { cause }) : null
}
const nesting = (code, opts, run) => {
  try { return run() } catch (e) {
    if (overflowed(e)) { const n = named(code, opts, e); if (n) throw n }
    throw e
  }
}

export const compileViaKernel = (code, opts = {}) => nesting(code, foldOptions(opts), () => kernelCompile(code, foldOptions(opts)))
// A refusal the open model of prototypes takes: compiled again with its message, as src/compiler.js compileInProcess does.
const refused = (self, opts, run) => {
  try { return [run(), null] } catch (e) {
    if (opts._open !== undefined || opts.strict || e?.name !== 'Error' || !self.exports.reopens(self.memory.String(e.message))) throw e
    return [null, e.message]
  }
}
const kernelCompile = (code, opts) => {
  if (opts.sourceMap)
    throw new Error('Source maps require the JavaScript compiler API or CLI; the Wasm compiler ABI does not return debug metadata')
  if (opts.inspect || opts.profile)
    throw new Error('Analysis inspection and compiler profiles require the in-process compiler; the Wasm target does not expose host compiler state')
  // Compile-time advisories: the kernel runs the same advise passes and returns the
  // collected entries as JSON, which we splice into the caller's `warnings` sink.
  if (opts.warnings || typeof opts.whyNotRewind === 'function') {
    const w = freshSelf()
    const [told, why] = refused(w, opts, () => w.memory.read(w.exports.compileWarnings(w.memory.String(code), opts.strict ? 1 : 0, optJSONFor(w, opts), modulesJSONFor(w, opts), hostFor(w, opts), sourceTypeFor(w, opts), buildJSONFor(w, opts))))
    if (told === null) return kernelCompile(code, { ...opts, _open: why })
    const entries = JSON.parse(told)
    if (opts.warnings) {
      opts.warnings.entries ||= []
      opts.warnings.entries.push(...entries)
      for (const entry of entries) opts.warnings.onWarning?.(entry)
    }
    if (typeof opts.whyNotRewind === 'function')
      for (const entry of entries) if (entry.code === 'rewind-why-not') opts.whyNotRewind('$' + entry.fn, entry.reason)
  }
  const self = freshSelf()
  // `--wat` IS supported on this leg via the wasm's `compileWat` export: same
  // source→compileAst(prepare(ast)) pipeline, but watr/print of the WAT IR instead of
  // byte encoding. White-box `compile(src,{wat:true}).match(...)` codegen-shape tests
  // then validate self-compile codegen (it emits the same WAT IR as native).
  if (opts.wat) {
    // Forward an optimize config so the self-compile runs the same COMPILE-level passes
    // (SIMD lift, int-array promotion, narrowing, unroll, SROA) native does and emits the
    // same shapes. An UNSPECIFIED optimize mirrors the native default — level 2
    // (resolveOptimize(undefined), as test/_env.js / JZ_TEST_OPTIMIZE applies it) —
    // not optimize:false, else every level-2 shape test compares native-level-2 codegen
    // against kernel-level-0 and diverges. The config (watr included) is forwarded
    // verbatim: self.js's compileWat now runs the full index.js optimization tail
    // (watOptimize + the optimizeFunc 'post' pass), so the self-compile emits the same
    // WAT IR native does. Explicit optimize:false / 0 stays off.
    const [wat, why] = refused(self, opts, () => self.memory.read(self.exports.compileWat(self.memory.String(code), opts.strict ? 1 : 0, optJSONFor(self, opts), modulesJSONFor(self, opts), hostFor(self, opts), sourceTypeFor(self, opts), buildJSONFor(self, opts))))
    return wat ?? kernelCompile(code, { ...opts, _open: why })
  }
  // The wasm parses + lowers internally; `strict` skips jzify (rejecting full-JS
  // syntax) to match the native compiler's accept/reject behavior. The optimize
  // config travels the same optJSON channel as the wat/warnings legs — the BYTES
  // leg mirrors native's optimize default (level 2).
  const [out, why] = refused(self, opts, () => self.exports.default(self.memory.String(code), opts.strict ? 1 : 0, optJSONFor(self, opts), modulesJSONFor(self, opts), hostFor(self, opts), sourceTypeFor(self, opts), buildJSONFor(self, opts)))
  if (out === null) return kernelCompile(code, { ...opts, _open: why })
  const bin = self.memory.read(out)
  // COPY out of the instance: memory.read returns a zero-copy VIEW into the wasm
  // memory (interop.js typed-array marshal), so returning it as-is pins the whole
  // 512 MB instance for as long as the caller holds the bytes — the reclaim gc
  // could never free anything. slice() detaches the result onto its own buffer.
  const bytes = (bin instanceof Uint8Array ? bin : new Uint8Array(bin)).slice()
  return bytes
}
