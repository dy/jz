// node run1.mjs <wasm> : one fresh process, one main(): prints median_us=… checksum=…
// a WASI module (clang's) prints its own line; a jz module reports through logResult
import { readFileSync } from 'node:fs'
import { WASI } from 'node:wasi'
const file = process.argv[2]
const mod = new WebAssembly.Module(readFileSync(file))
if (WebAssembly.Module.imports(mod).some(i => i.module === 'wasi_snapshot_preview1')) {
  const wasi = new WASI({ version: 'preview1', args: [], env: {} })
  wasi.start(new WebAssembly.Instance(mod, wasi.getImportObject()))
} else {
  const { instantiate } = await import(new URL('../interop.js', import.meta.url))
  const imports = { env: { logResult: (m, c) => console.log(`median_us=${m} checksum=${c >>> 0}`) }, performance: { now: () => performance.now() } }
  for (const { module: m, name, kind: k } of WebAssembly.Module.imports(mod)) {
    if (k !== 'function' || imports[m]?.[name]) continue
    ;(imports[m] ??= {})[name] = () => undefined
  }
  const r = instantiate(mod, { imports })
  ;(r.exports ?? r.instance.exports).main()
}
