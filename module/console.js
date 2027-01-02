/**
 * Console + clocks module — two host-mode lowerings.
 *
 * `host: 'js'` (default): emit `env.print(val: i64, fd: i32, sep: i32)` and
 *   `env.now(clock: i32) -> f64`. The JS host (interop.js) wires both
 *   automatically — `print` reads the NaN-boxed value via `mem.read`, so
 *   stringification happens host-side (no __ftoa / __write_str / __write_val
 *   stdlib in the binary). `sep`: 10=newline, 32=space, 0=no separator.
 *   `clock`: 0=Date.now (epoch ms), 1=performance.now (monotonic ms).
 *
 *   The val param is i64 (not f64): V8 (notably node 22 on x64) intermittently
 *   canonicalizes f64 NaN payloads at the wasm→JS boundary, collapsing the
 *   high-mantissa discriminator bits and corrupting NaN-boxed pointers. i64
 *   is integer-typed and preserves all 64 bits exactly. Host reinterprets the
 *   bits as f64 with a DataView before calling mem.read.
 *
 * `host: 'wasi'`: emit `wasi_snapshot_preview1.fd_write` + `clock_time_get`.
 *   Output runs natively on wasmtime/wasmer/deno and on browsers/Node via the
 *   WASI polyfill in wasi.js, auto-applied by the `jz()` runtime.
 *
 * console.log/warn/error: variadic. Under WASI fd=1 for log, fd=2 for
 * warn/error; under the JS host the code names the host's console method.
 *
 * @module console
 */

import { typed, asF64, asI64, toInt32, toNumF64, mayMissValue, mkPtrIR, temp, tempI32, walk, NULL_NAN, UNDEF_NAN, FALSE_NAN, TRUE_NAN } from '../src/ir.js'
import { emit, bool, deps, reg, wat, hostImport, storedValue } from '../src/bridge.js'
import { valTypeOf, censusMaybeUndefined, isPresentString } from '../src/kind.js'
import { exprType } from '../src/type.js'
import { VAL } from '../src/reps.js'
import { isSpread } from '../src/ast.js'
import { inc, PTR, LAYOUT } from '../src/ctx.js'
import { symbolFork } from './symbol.js'

// Arguments holding a spread (`console.warn(msg, ...params)`) are as many
// values as the run decides: they print from the array they build, `one(bits,
// last)` each element with a space after all but the last, `end(n)` the newline
// (`n` the element count).
const printSpread = (ctx, args, one, end) => {
  inc('__ptr_offset', '__len')
  const arr = temp('pa'), base = tempI32('pb'), n = tempI32('pn'), i = tempI32('pi')
  const at = ['local.get', `$${i}`], bits = ['i64.reinterpret_f64', ['local.get', `$${arr}`]]
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${arr}`, asF64(emit(['[', ...args]))],
    ['local.set', `$${base}`, ['call', '$__ptr_offset', bits]],
    ['local.set', `$${n}`, ['call', '$__len', bits]],
    ...walk(i, ['local.get', `$${n}`],
      one(['i64.load', ['i32.add', ['local.get', `$${base}`], ['i32.shl', at, ['i32.const', 3]]]],
        ['i32.ge_s', ['i32.add', at, ['i32.const', 1]], ['local.get', `$${n}`]])),
    ...end(['local.get', `$${n}`]),
    ['f64.const', 0]], 'f64')
}

// A template literal (`a${x}b`) lowers to ['strcat', ...parts] in prepare; a
// `'a=' + x + ' b=' + y` chain is a left-leaning `+` tree rooted at a string
// literal, so every step is string concat by JS semantics. Both flatten to their
// parts in order when every part prints exactly as ToString would (a string, a
// number, a boolean): console then prints each part on its own and the binary
// never links __str_concat/__to_str/ryu/__itoa for the line. Any other part (an
// object with its own toString, an array, a maybe-undefined census read) keeps
// the template as one string built by the concat machinery.
const flatExact = (p) => {
  const vt = valTypeOf(p)
  return vt === VAL.BOOL || ((vt === VAL.STRING || vt === VAL.NUMBER) && !censusMaybeUndefined(p))
}
const flattenTemplateConcat = (node) => {
  if (!Array.isArray(node)) return null
  let parts = null
  if (node[0] === 'strcat') parts = node.slice(1)
  else {
    parts = []
    let n = node
    while (Array.isArray(n) && n[0] === '+' && n.length === 3) {
      parts.unshift(n[2])
      n = n[1]
    }
    if (!parts.length || !(Array.isArray(n) && n[0] === 'str')) return null
    parts.unshift(n)
  }
  return parts.every(flatExact) ? parts : null
}

const setupWasi = (ctx) => {
  deps({
    __write_val: ['__ptr_type', '__write_str', '__write_num', '__write_int', '__write_byte', '__static_str'],
    __write_num: ['__ftoa', '__write_str'],
    __write_int: ['__itoa_s', '__mkstr', '__write_str'],
    __write_str: ['__utf8_encode', '__str_length'],
    __read_stdin: ['__utf8_decode'],
  })

  const needFdWrite = () => hostImport('wasi_snapshot_preview1', 'fd_write',
    ['func', '$__fd_write', ['param', 'i32'], ['param', 'i32'], ['param', 'i32'], ['param', 'i32'], ['result', 'i32']])

  const needFdRead = () => hostImport('wasi_snapshot_preview1', 'fd_read',
    ['func', '$__fd_read', ['param', 'i32'], ['param', 'i32'], ['param', 'i32'], ['param', 'i32'], ['result', 'i32']])

  ctx.core.stdlib['__write_str'] = `(func $__write_str (param $fd i32) (param $ptr i64)
    (local $iov i32) (local $cap i32) (local $buf i32) (local $n i32)
    (local.set $iov (call $__alloc (i32.const 12)))
    (local.set $cap (i32.mul (call $__str_length (local.get $ptr)) (i32.const 3)))
    (local.set $buf (call $__alloc (local.get $cap)))
    (local.set $n (i32.wrap_i64 (i64.shr_u (call $__utf8_encode (local.get $ptr) (local.get $buf) (local.get $cap)) (i64.const 32))))
    (i32.store (local.get $iov) (local.get $buf))
    (i32.store offset=4 (local.get $iov) (local.get $n))
    (drop (call $__fd_write (local.get $fd) (local.get $iov) (i32.const 1) (i32.add (local.get $iov) (i32.const 8)))))`

  ctx.core.stdlib['__write_byte'] = `(func $__write_byte (param $fd i32) (param $byte i32)
    (local $iov i32)
    (local.set $iov (call $__alloc (i32.const 13)))
    (i32.store8 (i32.add (local.get $iov) (i32.const 12)) (local.get $byte))
    (i32.store (local.get $iov) (i32.add (local.get $iov) (i32.const 12)))
    (i32.store (i32.add (local.get $iov) (i32.const 4)) (i32.const 1))
    (drop (call $__fd_write (local.get $fd) (local.get $iov) (i32.const 1)
      (i32.add (local.get $iov) (i32.const 8)))))`

  ctx.core.stdlib['__write_num'] = `(func $__write_num (param $fd i32) (param $val f64)
    (call $__write_str (local.get $fd) (i64.reinterpret_f64 (call $__ftoa (local.get $val) (i32.const 0) (i32.const 0)))))`
  ctx.core.stdlib['__write_int'] = `(func $__write_int (param $fd i32) (param $val f64)
    (local $buf i32)
    (local.set $buf (call $__alloc (i32.const 24)))
    (call $__write_str (local.get $fd)
      (i64.reinterpret_f64 (call $__mkstr (local.get $buf)
        (if (result i32) (f64.lt (local.get $val) (f64.const 0))
          (then (call $__itoa_s (i32.trunc_sat_f64_s (local.get $val)) (local.get $buf)))
          (else (call $__itoa (i32.trunc_sat_f64_u (local.get $val)) (local.get $buf))))))))`
  ctx.core.stdlib['__write_val'] = `(func $__write_val (param $fd i32) (param $val i64)
    (local $type i32) (local $f f64)
    (local.set $f (f64.reinterpret_i64 (local.get $val)))
    (if (f64.eq (local.get $f) (local.get $f))
      (then (call $__write_num (local.get $fd) (local.get $f)) (return)))
    (if (i64.eq (local.get $val) (i64.const ${NULL_NAN}))
      (then (call $__write_str (local.get $fd) (i64.reinterpret_f64 (call $__static_str (i32.const 5)))) (return)))
    (if (i64.eq (local.get $val) (i64.const ${UNDEF_NAN}))
      (then (call $__write_str (local.get $fd) (i64.reinterpret_f64 (call $__static_str (i32.const 6)))) (return)))
    (if (i64.eq (local.get $val) (i64.const ${TRUE_NAN}))
      (then (call $__write_str (local.get $fd) (i64.reinterpret_f64 (call $__static_str (i32.const 3)))) (return)))
    (if (i64.eq (local.get $val) (i64.const ${FALSE_NAN}))
      (then (call $__write_str (local.get $fd) (i64.reinterpret_f64 (call $__static_str (i32.const 4)))) (return)))
    (local.set $type (call $__ptr_type (local.get $val)))
    (if (i32.eqz (local.get $type))
      (then (call $__write_str (local.get $fd) (i64.reinterpret_f64 (call $__static_str (i32.const 0)))) (return)))
    (if (i32.eq (local.get $type) (i32.const ${PTR.STRING}))
      (then (call $__write_str (local.get $fd) (local.get $val)) (return)))
    (call $__write_str (local.get $fd) (i64.reinterpret_f64 (call $__static_str
      (if (result i32) (i32.eq (local.get $type) (i32.const 1))
        (then (i32.const 7)) (else (i32.const 8)))))))`

  wat('__read_stdin', `(func $__read_stdin (result f64)
    (local $iov i32) (local $nio i32) (local $buf i32) (local $cap i32)
    (local $total i32) (local $n i32) (local $new i32)
    (local.set $iov (call $__alloc (i32.const 8)))
    (local.set $nio (call $__alloc (i32.const 4)))
    (local.set $cap (i32.const 65536))
    (local.set $buf (call $__alloc (local.get $cap)))
    (local.set $total (i32.const 0))
    (block $eof (loop $read
      (if (i32.ge_u (local.get $total) (local.get $cap))
        (then
          (local.set $new (call $__alloc (i32.shl (local.get $cap) (i32.const 1))))
          (memory.copy (local.get $new) (local.get $buf) (local.get $total))
          (local.set $buf (local.get $new))
          (local.set $cap (i32.shl (local.get $cap) (i32.const 1)))))
      (i32.store (local.get $iov) (i32.add (local.get $buf) (local.get $total)))
      (i32.store offset=4 (local.get $iov) (i32.sub (local.get $cap) (local.get $total)))
      (drop (call $__fd_read (i32.const 0) (local.get $iov) (i32.const 1) (local.get $nio)))
      (local.set $n (i32.load (local.get $nio)))
      (br_if $eof (i32.eqz (local.get $n)))
      (local.set $total (i32.add (local.get $total) (local.get $n)))
      (br $read)))
    (call $__utf8_decode (local.get $buf) (local.get $total) (i32.const 1)))`)
  reg('readStdin', ['__read_stdin'], () => {
    needFdRead()
    return typed(['call', '$__read_stdin'], 'f64')
  })

  const makeConsole = (method, fd) => {
    ctx.core.emit[`console.${method}`] = (...args) => {
      needFdWrite()
      inc('__write_byte')
      if (args.some(isSpread)) {
        inc('__write_val')
        return printSpread(ctx, args,
          (bits, last) => [['call', '$__write_val', ['i32.const', fd], bits],
            ['if', ['i32.eqz', last], ['then', ['call', '$__write_byte', ['i32.const', fd], ['i32.const', 32]]]]],
          () => [['call', '$__write_byte', ['i32.const', fd], ['i32.const', 10]]])
      }
      const ir = []
      const writePart = (part) => {
        if (Array.isArray(part) && part[0] === 'str' && part[1] === '') return
        const vt = valTypeOf(part)
        // maybeUndefined join (.work/archive/todo.md §deletion-sweep §1/Slice 5):
        // a dict-census STRING/NUMBER claim is "every value ever WRITTEN",
        // not "this key exists" — an absent key is real `undefined` at
        // runtime. __write_str/__write_num/__write_int assume their arg IS
        // the claimed kind's bits with no runtime tag check (unlike
        // __write_val below, which already dispatches on the ACTUAL atom —
        // it's the maybeUndefined-safe general path other census consumers
        // fall through to). Found live under host:'wasi' during the Slice 5
        // site survey: `console.log(d[rk])` on an absent, STRING-census key
        // printed an empty line instead of "undefined" (the raw UNDEF_NAN
        // bits fed straight to __write_str's SSO/heap-string decode).
        // (so may a choice of one be, or a name that holds it: `c && c`)
        const num = vt === VAL.NUMBER ? emit(part) : null
        if (isPresentString(part)) {
          inc('__write_str')
          ir.push(['call', '$__write_str', ['i32.const', fd], asI64(emit(part))])
        } else if (vt === VAL.BOOL) {
          // 0/1 carrier: select the interned "true"/"false" literal.
          inc('__write_str')
          ir.push(['call', '$__write_str', ['i32.const', fd], asI64(bool(part))])
        } else if (num !== null && !censusMaybeUndefined(part) && !mayMissValue(part, num)) {
          const write = exprType(part, ctx.func.locals) === 'i32' ? '__write_int' : '__write_num'
          inc(write)
          ir.push(['call', '$' + write, ['i32.const', fd], asF64(num)])
        } else {
          // (a Symbol prints its descriptive string, module/symbol.js)
          inc('__write_val')
          ir.push(['call', '$__write_val', ['i32.const', fd], asI64(num ?? symbolFork(part, t => typed(['local.get', `$${t}`], 'f64')) ?? emit(part))])
        }
      }
      for (let i = 0; i < args.length; i++) {
        if (i > 0) ir.push(['call', '$__write_byte', ['i32.const', fd], ['i32.const', 32]])
        const parts = flattenTemplateConcat(args[i])
        if (parts) for (const p of parts) writePart(p)
        else writePart(args[i])
      }
      ir.push(['call', '$__write_byte', ['i32.const', fd], ['i32.const', 10]])
      ir.push(['f64.const', 0])
      return typed(['block', ['result', 'f64'], ...ir], 'f64')
    }
  }

  makeConsole('log', 1)
  makeConsole('warn', 2)
  makeConsole('error', 2)
  makeConsole('info', 1)   // spec/Node: info & debug are log-level -> stdout
  makeConsole('debug', 1)

  const needClock = () => hostImport('wasi_snapshot_preview1', 'clock_time_get',
    ['func', '$__clock_time_get', ['param', 'i32'], ['param', 'i64'], ['param', 'i32'], ['result', 'i32']])

  // The clock answers into the module's WASI words (`$__wasi_io`, src/wat/assemble/stdlib-pull.js).
  // The wall clock's (id 0, Date.now) is a time value, a whole number of milliseconds
  // (ECMA-262 21.4.1.1), so its nanoseconds divide as integers; the monotonic clock's
  // (id 1, performance.now) keeps its fraction.
  wat('__time_ms', `(func $__time_ms (param $clock i32) (result f64)
    (local $ns i64)
    (drop (call $__clock_time_get (local.get $clock) (i64.const 1000) (global.get $__wasi_io)))
    (local.set $ns (i64.load (global.get $__wasi_io)))
    (if (result f64) (local.get $clock)
      (then (f64.div (f64.convert_i64_u (local.get $ns)) (f64.const 1000000)))
      (else (f64.convert_i64_u (i64.div_u (local.get $ns) (i64.const 1000000))))))`)
  reg('Date.now', ['__time_ms'], () => {
    needClock()
    return typed(['call', '$__time_ms', ['i32.const', 0]], 'f64')
  })
  reg('performance.now', ['__time_ms'], () => {
    needClock()
    return typed(['call', '$__time_ms', ['i32.const', 1]], 'f64')
  })
  ctx.core.emit['console.now'] = ctx.core.emit['Date.now']
  ctx.core.emit['console.perfNow'] = ctx.core.emit['performance.now']

  // `process.exit(code)` ends the command with that status: `proc_exit` does not
  // return, and nothing after the call runs. No code is 0. (In a JS host
  // `process` is the host's own object, an env import.)
  const needExit = () => hostImport('wasi_snapshot_preview1', 'proc_exit',
    ['func', '$__proc_exit', ['param', 'i32']])
  reg('process.exit', [], (code, ...rest) => {
    needExit()
    const status = code === undefined ? ['i32.const', 0] : toInt32(toNumF64(code, emit(code)))
    return typed(['block', ['result', 'f64'], ...rest.map(a => ['drop', asF64(emit(a))]),
      ['call', '$__proc_exit', status], ['unreachable']], 'f64')
  })
}

const setupJsHost = (ctx) => {
  const needPrint = () => hostImport('env', 'print',
    ['func', '$__print', ['param', 'i64'], ['param', 'i32'], ['param', 'i32']])
  const needNow = () => hostImport('env', 'now',
    ['func', '$__now', ['param', 'i32'], ['result', 'f64']])

  // Empty SSO string ("") for zero-arg console.log() — host reads as "".
  const emptyStr = () => mkPtrIR(PTR.STRING, LAYOUT.SSO_BIT, 0)
  // A print slot is an observation site: a part crosses as the value it is, a
  // BOOL as its TRUE/FALSE atom (the host prints "true", not "1"), a raw
  // BigInt boxed (the host prints 10n, not its bits as a number).
  const asI64Bits = (e) => ['i64.reinterpret_f64', storedValue(e)]

  const makeConsole = (method, fd) => {
    ctx.core.emit[`console.${method}`] = (...args) => {
      needPrint()
      if (args.some(isSpread)) return printSpread(ctx, args,
        // the last value ends the line, as a direct call's does; an empty spread prints one
        (bits, last) => [['call', '$__print', bits, ['i32.const', fd], ['select', ['i32.const', 10], ['i32.const', 32], last]]],
        (n) => [['if', ['i32.eqz', n], ['then', ['call', '$__print', ['i64.reinterpret_f64', emptyStr()], ['i32.const', fd], ['i32.const', 10]]]]])
      // Each segment carries its trailing separator (0=none, 32=space, 10=newline).
      // Template-concat chains (`a${x}b`) flatten to per-`${}` segments — the host
      // stringifies, so jz drops __str_concat/__to_str entirely.
      const segments = []
      for (let i = 0; i < args.length; i++) {
        const before = segments.length
        const flat = flattenTemplateConcat(args[i])
        const sub = flat || [args[i]]
        for (const p of sub) {
          if (Array.isArray(p) && p[0] === 'str' && p[1] === '') continue
          segments.push({ expr: asI64Bits(p), sep: 0 })
        }
        // Empty arg (`console.log('', 'a')`) still needs to mark its boundary
        // so the inter-arg space lands in the right place.
        if (segments.length === before) segments.push({ expr: ['i64.reinterpret_f64', emptyStr()], sep: 0 })
        if (i < args.length - 1) segments[segments.length - 1].sep = 32
      }
      const ir = []
      if (segments.length === 0) {
        ir.push(['call', '$__print', ['i64.reinterpret_f64', emptyStr()], ['i32.const', fd], ['i32.const', 10]])
      } else {
        segments[segments.length - 1].sep = 10
        for (const { expr, sep } of segments) {
          ir.push(['call', '$__print', expr, ['i32.const', fd], ['i32.const', sep]])
        }
      }
      ir.push(['f64.const', 0])
      return typed(['block', ['result', 'f64'], ...ir], 'f64')
    }
  }

  // the host's console method by its code (interop.js env.print): log 1,
  // error 2, warn 3, info 4, debug 5
  makeConsole('log', 1)
  makeConsole('error', 2)
  makeConsole('warn', 3)
  makeConsole('info', 4)
  makeConsole('debug', 5)

  reg('Date.now', [], () => {
    needNow()
    return typed(['call', '$__now', ['i32.const', 0]], 'f64')
  })
  reg('performance.now', [], () => {
    needNow()
    return typed(['call', '$__now', ['i32.const', 1]], 'f64')
  })
  ctx.core.emit['console.now'] = ctx.core.emit['Date.now']
  ctx.core.emit['console.perfNow'] = ctx.core.emit['performance.now']
}

export default (ctx) => {
  if (ctx.transform.targetProfile.wasiShims) setupWasi(ctx)
  else setupJsHost(ctx)
}
