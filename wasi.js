/**
 * WASI shim for jz-emitted modules — NOT a general WASI Preview 1 runtime.
 *
 * jz emits only the few `wasi_snapshot_preview1` imports its lowerings use:
 * `fd_write` (console.log/error, fs.writeSync), `fd_read` (readStdin, fs.readSync), `clock_time_get`
 * (Date.now/performance.now/timers), `random_get` (only with `{ randomSeed: true }`,
 * to seed Math.random), `proc_exit` (process.exit), plus no-op `environ_*` stubs. This shim
 * implements exactly that set, so jz modules run in browsers and plain Node
 * without native WASI. (The compiled `.wasm` uses standard WASI and runs on
 * wasmtime/wasmer/deno natively — the shim is only for hosts that lack WASI.)
 *
 * It is deliberately NOT a complete Preview 1 polyfill: `args_get`,
 * `fd_fdstat_get`, `fd_prestat_dir_name`, `poll_oneoff`, `path_*` etc. are absent
 * because jz never emits them. To run an arbitrary (e.g. C-compiled) WASI program,
 * use a real runtime — wasmtime/wasmer/deno or Node's `node:wasi`.
 *
 * @example
 *   import { instantiate } from 'jz/interop'
 *   const inst = instantiate(wasm)
 *   inst.exports.f()
 *
 * @module wasi
 */

/**
 * Create WASI import object for WebAssembly instantiation.
 * @param {object} [opts]
 * @param {function} [opts.write] - Custom write: (fd, text) => void. Without it,
 *   bytes go to process.stdout/stderr unchanged (fs.writeSync stays binary-exact).
 * @param {function} [opts.read] - Custom read: (fd, buf: Uint8Array) => bytesRead
 * @param {function} [opts.exit] - Custom exit: (code) => void, for `process.exit(code)`. Without it
 *   the host process exits. Where it returns, the module traps (a WebAssembly.RuntimeError).
 */
import { decodeUtf8 } from './utf8.js'

export function wasi(opts = {}) {
  let mem = null
  // A stream may hold the chunk past the call, so it gets a copy of the bytes.
  const fallbackWrite = (fd, bytes) => {
    const stream = fd === 1 ? globalThis.process?.stdout : globalThis.process?.stderr
    if (stream && typeof stream.write === 'function') {
      try { stream.write(bytes.slice()); return }
      catch {}
    }
    const msg = decodeUtf8(bytes, false).replace(/\n$/, '')
    ;(fd === 1 ? console.log : console.warn)(msg)
  }
  const write = opts.write ? (fd, bytes) => opts.write(fd, decodeUtf8(bytes, false)) : fallbackWrite

  return {
    wasi_snapshot_preview1: {
      fd_read(fd, iovs, iovs_len, nread) {
        const dv = new DataView(mem.buffer)
        let total = 0
        for (let i = 0; i < iovs_len; i++) {
          const ptr = dv.getUint32(iovs + i * 8, true)
          const len = dv.getUint32(iovs + i * 8 + 4, true)
          const buf = new Uint8Array(mem.buffer, ptr, len)
          total += opts.read ? (opts.read(fd, buf) || 0) : 0
        }
        dv.setUint32(nread, total, true)
        return 0
      },
      fd_write(fd, iovs, iovs_len, nwritten) {
        const dv = new DataView(mem.buffer)
        let written = 0
        for (let i = 0; i < iovs_len; i++) {
          const ptr = dv.getUint32(iovs + i * 8, true)
          const len = dv.getUint32(iovs + i * 8 + 4, true)
          write(fd, new Uint8Array(mem.buffer, ptr, len))
          written += len
        }
        dv.setUint32(nwritten, written, true)
        return 0
      },
      clock_time_get(clock_id, precision, result_ptr) {
        const dv = new DataView(mem.buffer)
        const now = clock_id === 0
          ? BigInt(Date.now()) * 1000000n               // realtime: whole ms → ns (the product is past 2^53 as a Number)
          : BigInt(Math.round(performance.now() * 1e6)) // monotonic: ms → ns
        dv.setBigInt64(result_ptr, now, true)
        return 0
      },
      // Present only for modules compiled with { randomSeed: true } — one read of
      // OS entropy to seed Math.random. Prefers crypto; falls back to Math.random.
      random_get(buf, buf_len) {
        const bytes = new Uint8Array(mem.buffer, buf, buf_len)
        if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes)
        else for (let i = 0; i < buf_len; i++) bytes[i] = (Math.random() * 256) | 0
        return 0
      },
      // process.exit(code): `opts.exit`, else the host's own exit. Where that returns (an
      // `exit` that records the code, a browser with no process), the module traps past
      // the call: a trap, unlike an Error thrown from here, is nothing the program's own
      // try/catch takes or its finally runs under, as an exit is not.
      proc_exit(code) {
        if (opts.exit) opts.exit(code)
        else globalThis.process?.exit?.(code)
      },
      environ_sizes_get(count_ptr, size_ptr) {
        const dv = new DataView(mem.buffer)
        dv.setUint32(count_ptr, 0, true)
        dv.setUint32(size_ptr, 0, true)
        return 0
      },
      environ_get() { return 0 },
    },
    _setMemory(m) { mem = m },
  }
}

/**
 * Drive a `host: 'wasi'` module's WASM timer queue from JS scheduling.
 *
 * The wasi timer lowering compiles `setTimeout`/`setInterval` into an in-wasm
 * queue drained by the exported `__jz_timer_tick` (returns ms until the next due
 * callback, ≤0 when the queue is empty). A native runtime ticks it from its own
 * event loop; in a JS host we poll via `setInterval`, stopping once the queue
 * drains. No-op for modules without timers. (The `host: 'js'` build lowers to
 * `env.setTimeout` instead — that path lives in interop.js, not here.)
 *
 * @param {WebAssembly.Instance} inst
 */
export const attachTimers = (inst) => {
  if (!inst.exports.__jz_timer_tick) return
  const tick = inst.exports.__jz_timer_tick
  let hadTimers = false
  const id = setInterval(() => {
    const remaining = tick()
    if (remaining > 0) hadTimers = true
    if (hadTimers && remaining <= 0) clearInterval(id)
  }, 1)
}
