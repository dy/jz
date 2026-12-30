/**
 * Pre-eval tier 3 — module-init snapshotting (V8-snapshot style).
 *
 * Runs the module's OWN top-level init (`__start`) once at COMPILE TIME and
 * bakes the result into the artifact: the post-init heap image becomes the data
 * segment, every mutable global's post-init value becomes its declared
 * initializer, and `__start` is deleted. Instantiation then costs zero init —
 * the init-built tables (watr's OPCODE/IMM dicts, interned atoms, schema
 * registries, lookup tables) are pure data, and the init-vs-runtime storage
 * bug class (durable-dangler landmines) loses its init half entirely.
 *
 * Soundness is proven DYNAMICALLY, not assumed:
 *  - the probe instance's env imports are throwing stubs — if init calls ANY
 *    host function, instantiation throws and the snapshot is declined (the
 *    module compiles exactly as before);
 *  - modules whose `__start` textually reads an IMPORTED GLOBAL are declined
 *    statically (a read can't be made to throw);
 *  - non-returning starts (the `__timer_loop` tail) and shared memories are
 *    declined statically.
 * Determinism: everything `__start` can reach without the host is arithmetic
 * over the module's own statics — Date/random/imports all live behind the env
 * boundary the stubs seal.
 *
 * The capture round-trips exact bits: getters reinterpret floats as integers
 * before crossing the host boundary. NaN payloads and negative zero survive.
 *
 * Host-only by construction (needs WebAssembly instantiation of the probe):
 * the self-compile kernel never passes the flag; a typeof guard declines cleanly.
 */
import { i64Hex } from '../layout.js'

const findNode = (mod, pred) => mod.find(n => Array.isArray(n) && pred(n))
const findAll = (mod, pred) => mod.filter(n => Array.isArray(n) && pred(n))

// Per-byte escape for a watr data-segment string literal (mirror of
// compile/index.js's escBytes, over raw bytes instead of charCodes).
const escImage = (bytes) => {
  let esc = ''
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i]
    if (c >= 32 && c < 127 && c !== 34 && c !== 92) esc += String.fromCharCode(c)
    else esc += '\\' + c.toString(16).padStart(2, '0')
  }
  return esc
}

const f64BitsLit = (bits) => {
  bits = BigInt.asUintN(64, bits)
  if ((bits & 0x7FF0000000000000n) === 0x7FF0000000000000n && (bits & 0xFFFFFFFFFFFFFn) !== 0n)
    return `nan:${i64Hex(bits)}`                    // NaN (boxed or plain): exact payload
  const v = new Float64Array(new BigUint64Array([bits]).buffer)[0]
  if (Object.is(v, -0)) return '-0'
  if (v === Infinity) return 'inf'
  if (v === -Infinity) return '-inf'
  return String(v)                                  // shortest round-trip = exact
}
const f32BitsLit = (bits) => {
  const v = new Float32Array(new Int32Array([bits | 0]).buffer)[0]
  if ((bits & 0x7F800000) === 0x7F800000 && (bits & 0x7FFFFF) !== 0)
    return `nan:0x${(bits >>> 0).toString(16)}`
  if (Object.is(v, -0)) return '-0'
  if (v === Infinity) return 'inf'
  if (v === -Infinity) return '-inf'
  return String(v)
}

/** Mutates `module` (the final watr AST) in place. Returns false if declined,
 *  true if baked, or reusable binary output when `binary` is requested. */
export function snapshotInit(module, watrCompile, binary = false) {
  if (typeof WebAssembly === 'undefined') return false
  if (!Array.isArray(module) || module[0] !== 'module') return false

  // Init lives in a `(start)` directive (js host) or in `$__start` exported as
  // the reactor's `_initialize` or, under WASI, as `__jz_init` beside the
  // command (optimize/watr-tail.js legalizeInit; the p1 ABI forbids WASI calls
  // in a start section).
  const startDir = findNode(module, n => n[0] === 'start')
  const startFn = findNode(module, n => n[0] === 'func' && n[1] === (startDir ? startDir[1] : '$__start'))
  const initExport = startFn?.find(c => Array.isArray(c) && c[0] === 'export')?.[1]?.slice(1, -1)
  if (!startDir && !initExport) return false
  if (!startFn) return false                                       // nothing to snapshot
  const startName = startFn[1]
  const funcs = findAll(module, n => n[0] === 'func')
  // Removing a trailing, unreferenced start preserves every surviving function
  // index and body. Reactor wrappers call it, so retain the AST path for those.
  const reuseCode = binary && funcs[funcs.length - 1] === startFn &&
    !funcs.some(f => f !== startFn && JSON.stringify(f).includes(JSON.stringify(startName)))
  const startText = JSON.stringify(startFn)
  if (startText.includes('__timer_loop')) return false             // non-returning start

  // Shared/imported memory: the image belongs to the host — decline.
  const memNode = findNode(module, n => n[0] === 'memory')
  if (!memNode) return false
  const imports = findAll(module, n => n[0] === 'import')
  if (imports.some(n => JSON.stringify(n).includes('"memory"'))) return false

  // Imported GLOBALS read during init can't be stub-detected — decline statically.
  const importedGlobals = imports
    .filter(n => n.some(c => Array.isArray(c) && c[0] === 'global'))
    .map(n => n.find(c => Array.isArray(c) && c[0] === 'global')?.[1])
    .filter(Boolean)
  if (importedGlobals.some(g => startText.includes(`"${g}"`) || startText.includes(`${g}"`))) return false

  const globals = findAll(module, n => n[0] === 'global' && typeof n[1] === 'string')

  // ── probe: synthesize a bit-exact GETTER per global, encode, instantiate with
  // sealing stubs. Direct `WebAssembly.Global.value` reads are useless for the
  // f64 globals that matter most: the JS API canonicalizes NaN payloads at the
  // boundary, wiping every NaN-boxed pointer. An exported func returning
  // `i64.reinterpret_f64` crosses as BigInt — payload intact. f32 → i32 for the
  // same reason; i32/i64 read direct.
  const gtype = (g) => {
    const m = g.find(c => Array.isArray(c) && c[0] === 'mut')
    return m ? m[1] : g.find(c => typeof c === 'string' && c !== g[1] && ['i32', 'i64', 'f32', 'f64', 'v128'].includes(c))
  }
  const getters = []
  for (const g of globals) {
    const ty = gtype(g)
    if (!ty || ty === 'v128') continue
    const body = ty === 'f64' ? ['i64.reinterpret_f64', ['global.get', g[1]]]
      : ty === 'f32' ? ['i32.reinterpret_f32', ['global.get', g[1]]]
      : ['global.get', g[1]]
    getters.push(['func', ['export', `"__snapg${g[1]}"`], ['result', ty === 'f64' ? 'i64' : ty === 'f32' ? 'i32' : ty], body])
  }
  module.push(...getters)
  let inst, bytes
  try {
    bytes = watrCompile(module)
    const stubs = {}
    for (const imp of imports) {
      const fn = imp.find(c => Array.isArray(c) && c[0] === 'func')
      const gl = imp.find(c => Array.isArray(c) && c[0] === 'global')
      const modName = JSON.parse(imp[1]), name = JSON.parse(imp[2])  // keyed by import module: env AND wasi_snapshot_preview1
      if (fn) (stubs[modName] ||= {})[name] = () => { throw new Error('__hermetic__') }
      else if (gl) (stubs[modName] ||= {})[name] = new WebAssembly.Global({ value: 'i64' }, 0n)
    }
    inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), stubs)
    // Exported init doesn't run at instantiation — drive it explicitly so the
    // hermeticity stubs get their chance to throw (start-section form ran above).
    if (!startDir) inst.exports[initExport]()
  } catch (e) {
    module.length -= getters.length                                // restore, decline
    return false
  }

  // ── capture ──
  const ex = inst.exports
  // The image ends at the post-init heap top. A module with no allocator (every
  // storage static) has no __heap: its init writes only below the initial pages,
  // so the image is that span with the trailing zeros dropped.
  const heapFn = ex['__snapg$__heap']
  let heapTop
  if (heapFn) heapTop = Number(heapFn())
  else {
    const initialPages = Number(memNode.find(c => typeof c === 'number' || (typeof c === 'string' && /^\d+$/.test(c))) ?? 1)
    heapTop = Math.min(initialPages * 65536, ex.memory.buffer.byteLength)
    const bytes = new Uint8Array(ex.memory.buffer, 0, heapTop)
    while (heapTop > 0 && bytes[heapTop - 1] === 0) heapTop--
  }
  const image = new Uint8Array(ex.memory.buffer.slice(0, heapTop))

  const captured = new Map()
  for (const g of globals) {
    const snap = ex[`__snapg${g[1]}`]
    if (snap) captured.set(g[1], snap())                           // i64→BigInt (bit-exact), i32→number
  }

  // ── bake ──
  module.length -= getters.length                                  // drop probe getters
  for (const g of globals) {
    if (!captured.has(g[1])) continue
    const mutIdx = g.findIndex(c => Array.isArray(c) && c[0] === 'mut')
    if (mutIdx === -1) continue                                    // immutable: init already exact
    const ty = g[mutIdx][1]
    const v = captured.get(g[1])                                   // f64 arrives as raw i64 BITS (BigInt)
    const lit = ty === 'f64' ? f64BitsLit(BigInt(v))
      : ty === 'f32' ? f32BitsLit(Number(v))
      : ty === 'i64' ? String(BigInt(v))
      : String(Number(v) | 0)
    g[g.length - 1] = [`${ty}.const`, lit]
  }
  // data segment ← post-init image (contains the original statics as its prefix)
  const dataNode = findNode(module, n => n[0] === 'data' && Array.isArray(n[1]) && n[1][0] === 'i32.const' && Number(n[1][1]) === 0)
  const imageStr = '"' + escImage(image) + '"'
  let imageNode = dataNode
  if (imageNode) imageNode[2] = imageStr
  else { imageNode = ['data', ['i32.const', '0'], imageStr]; module.push(imageNode) }
  // The image is the complete post-init memory, not a patch. Drop every other
  // active/passive segment or split static-data inputs would be shipped again as
  // overlapping overlays (correct at runtime, but potentially duplicating MB).
  for (let i = module.length - 1; i >= 1; i--)
    if (Array.isArray(module[i]) && module[i][0] === 'data' && module[i] !== imageNode)
      module.splice(i, 1)
  // memory floor must cover the image
  const pages = Math.max(1, Math.ceil(image.length / 65536))
  for (let i = 1; i < memNode.length; i++)
    if (typeof memNode[i] === 'string' && /^\d+$/.test(memNode[i])) { if (Number(memNode[i]) < pages) memNode[i] = String(pages); break }
    else if (typeof memNode[i] === 'number') { if (memNode[i] < pages) memNode[i] = pages; break }
  // __start is spent
  if (startDir) module.splice(module.indexOf(startDir), 1)
  module.splice(module.indexOf(startFn), 1)
  // Exported init: the exports and the WASI command self-init via a void
  // `call $__start` — init is baked into the image now, so those calls go with the func.
  const stripCalls = (n) => {
    for (let i = n.length - 1; i >= 0; i--) {
      const c = n[i]
      if (!Array.isArray(c)) continue
      if (c[0] === 'call' && c[1] === startName && c.length === 2) n.splice(i, 1)
      else stripCalls(c)
    }
  }
  for (const f of findAll(module, n => n[0] === 'func')) stripCalls(f)
  return reuseCode ? bakeBinary(module, bytes, watrCompile) : true
}

// Encode changed declarations/data with function signatures only; reuse the
// already encoded bodies, with the hints of their arms (optimize/cold-arms.js: none of the
// spent start, whose index is gone). Keeping the probe's type section also preserves type
// indices embedded in those bodies (including implicit multi-value block types).
// At most two unused getter signatures remain; all getter functions/exports go.
function bakeBinary(module, probe, compile) {
  const header = new Set(['type', 'export', 'param', 'result'])
  const declarations = module.map(n => !Array.isArray(n) || n[0] !== 'func' ? n :
    ['func', ...n.slice(1).filter((c, i) =>
      (i === 0 && typeof c === 'string' && c.startsWith('$')) || (Array.isArray(c) && header.has(c[0]))), ['unreachable']])
  const sections = bytes => {
    const out = []
    let p = 8
    while (p < bytes.length) {
      const start = p, id = bytes[p++], size = readU32(bytes, p)
      p = size.end + size.value
      out.push({ id, start, body: size.end, end: p })
    }
    return out
  }
  const original = sections(probe), patch = compile(declarations)
  const code = original.find(s => s.id === 10), funcs = original.find(s => s.id === 3)
  const nfunc = module.filter(n => Array.isArray(n) && n[0] === 'func').length
  const first = readU32(probe, code.body).end
  let end = first
  for (let i = 0; i < nfunc; i++) {
    const body = readU32(probe, end)
    end = body.end + body.value
  }
  const count = u32(nfunc), size = u32(count.length + end - first)
  const firstType = readU32(probe, funcs.body).end
  let lastType = firstType
  for (let i = 0; i < nfunc; i++) lastType = readU32(probe, lastType).end
  const chunks = [patch.subarray(0, 8)]
  const patched = sections(patch)
  for (const s of patched) {
    if (s.id === 1 || s.id === 2 || s.id === 4 || s.id === 13) {
      const old = original.find(o => o.id === s.id)
      chunks.push(probe.subarray(old.start, old.end))
    }
    else if (s.id === 3) chunks.push(new Uint8Array([3, ...u32(count.length + lastType - firstType), ...count]), probe.subarray(firstType, lastType))
    else if (s.id === 10) {
      if (original.some(o => o.id === 12) && !patched.some(o => o.id === 12)) {
        const dataCount = u32(module.filter(n => Array.isArray(n) && n[0] === 'data').length)
        chunks.push(new Uint8Array([12, ...u32(dataCount.length), ...dataCount]))
      }
      // (what is said of the bodies goes with them, before them)
      for (const o of original) if (o.id === 0 && saysOfCode(probe, o.body)) chunks.push(probe.subarray(o.start, o.end))
      chunks.push(new Uint8Array([10, ...size, ...count]), probe.subarray(first, end))
    }
    else chunks.push(patch.subarray(s.start, s.end))
  }
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let p = 0
  for (const c of chunks) { bytes.set(c, p); p += c.length }
  return bytes
}

/** Whether the custom section whose body starts at `p` holds the code's metadata (`metadata.code.…`). */
const SAYS = 'metadata.code.'
const saysOfCode = (bytes, p) => {
  const at = readU32(bytes, p).end
  for (let i = 0; i < SAYS.length; i++) if (bytes[at + i] !== SAYS.charCodeAt(i)) return false
  return true
}

function readU32(bytes, p) {
  let value = 0, shift = 0, b
  do { b = bytes[p++]; value += (b & 127) * 2 ** shift; shift += 7 } while (b & 128)
  return { value, end: p }
}

function u32(n) {
  const bytes = []
  do { const b = n & 127; n >>>= 7; bytes.push(b | (n ? 128 : 0)) } while (n)
  return bytes
}
