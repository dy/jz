// A real program, compiled as it is: guest271314's runtime-agnostic WebSocket
// server (test/fixtures/websocket-server, verbatim). It keeps its frames in a
// resizable ArrayBuffer, tests its streams with `instanceof WritableStream`,
// reads them with `for await`, answers the handshake through `crypto.subtle`
// and `new Response(...).body.pipeTo(...)`, or through the bundled SHA-1 module
// it imports dynamically where the host has no `crypto.subtle`. Node constructs
// the class the program exports, compiled by jz, with `new`, as it constructs
// the same class run as plain JS; drives both with host streams; and the bytes
// each writes must be the same. The last test is his server without a host: one
// connection over stdin and stdout, as a WASI command and a native executable.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { levels, onKernel, onWasi } from './_matrix.js'
import { WebSocketConnection } from './fixtures/websocket-server/websocket-server.js'
import { compile, jz } from './util.js'
import { toolchain, wasm2native } from '../scripts/native/compile.mjs'

const dir = new URL('./fixtures/websocket-server/', import.meta.url)
const source = readFileSync(new URL('websocket-server.js', dir), 'utf8')
const modules = { './sha1-uint8array.min.js': readFileSync(new URL('sha1-uint8array.min.js', dir), 'utf8') }
// One compile per level, shared by both tests (a large program: two seconds each).
const compiled = new Map()
const compiledAt = (optimize) => compiled.get(optimize) ?? compiled.set(optimize, jz(source, { modules, optimize }).exports.WebSocketConnection).get(optimize)

// A client frame: FIN, the opcode, the mask bit and a 7-bit, 16-bit (126) or
// 64-bit (127) length, the key, the payload XORed with it.
const frame = (opcode, payload, key = [0x37, 0xfa, 0x21, 0x3d]) => {
  const n = payload.length
  const head = n < 126 ? [0x80 | opcode, 0x80 | n] : n < 65536 ? [0x80 | opcode, 0x80 | 126, n >> 8, n & 255]
    : [0x80 | opcode, 0x80 | 127, 0, 0, 0, 0, n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255]
  const out = new Uint8Array(head.length + 4 + n)
  out.set(head)
  out.set(key, head.length)
  for (let i = 0; i < n; i++) out[head.length + 4 + i] = payload[i] ^ key[i % 4]
  return out
}
const text = (s) => new TextEncoder().encode(s)
const hex = (chunks) => chunks.map(c => Buffer.from(c).toString('hex'))

// A connection that stops reading errors its streams with no reason, and the
// runner takes a rejection with `undefined` for a pass; one that never answers
// leaves the test waiting: both fail here, by name.
const settles = (p, what, ms = 5000) => {
  let timer
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${what} did not settle`)), ms) })])
    .catch((e) => { throw e instanceof Error ? e : new Error(`${what} failed: ${String(e)}`) }).finally(() => clearTimeout(timer))
}

// Feed `chunks` to one connection, let it answer, and return every chunk it wrote.
const session = (Connection, chunks, after) => settles((async () => {
  const input = new TransformStream(), output = new TransformStream()
  const conn = new Connection(input.readable, output.writable)
  const written = []
  const reading = (async () => { for await (const c of output.readable) written.push(c) })()
  const done = conn.processWebSocketStream()
  const w = input.writable.getWriter()
  for (const c of chunks) await w.write(c)
  if (after) await after(conn)
  await w.close()
  await done
  await new Promise(r => setTimeout(r, 20))
  void reading
  return hex(written)
})(), 'the session')

// A client of Node's own talks to the connection over TCP, as guest271314's
// node.js serves it: the handshake on the upgrade, the socket's streams handed
// to the class. It sends a text frame, a binary one on its echo (the server
// takes one frame from each chunk it reads, and two sends at once arrive as
// one chunk), closes on the second echo, and the round trip answers what it
// got and how it closed.
const roundTrip = async (Connection) => {
  const server = createServer()
  server.on('upgrade', async (req, socket) => {
    try {
      const { readable, writable } = Duplex.toWeb(socket)
      await Connection.hashWebSocketKey(req.headers['sec-websocket-key'], writable)
      new Connection(readable, writable).processWebSocketStream()
    } catch { socket.destroy() }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try {
    return await settles(new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`), got = []
      ws.binaryType = 'arraybuffer'
      ws.onopen = () => ws.send('hello from client')
      ws.onmessage = (e) => {
        got.push(typeof e.data === 'string' ? e.data : [...new Uint8Array(e.data)])
        if (got.length === 1) ws.send(new Uint8Array([1, 2, 3]).buffer); else ws.close(1000, 'bye')
      }
      ws.onclose = (e) => resolve([got, e.code, e.reason])
    }), 'the round trip')
  } finally { server.close() }
}

// console.log/trace of the specimen go quiet.
const quiet = async (f) => {
  const { log, trace } = console
  console.log = console.trace = () => {}
  try { return await f() } finally { console.log = log; console.trace = trace }
}

const big = new Uint8Array(70000).map((_, i) => i * 7 & 255)
const SESSIONS = {
  // text, binary, ping, a 126-length and a 127-length (64-bit) frame, then close
  frames: [frame(1, text('hello')), frame(2, new Uint8Array([1, 2, 3, 250])), frame(9, text('ping')),
    frame(1, new Uint8Array(300).map((_, i) => 65 + i % 26)), frame(2, big), frame(8, new Uint8Array([3, 232, 98, 121, 101]))],
  // frames split across chunks and several frames in one chunk: the buffer grows and shrinks
  split: (() => {
    const a = frame(1, text('split me')), b = frame(2, new Uint8Array(200).fill(9)), c = frame(9, new Uint8Array(0)), d = frame(8, new Uint8Array(0))
    const all = new Uint8Array([...a, ...b, ...c])
    return [all.subarray(0, 3), all.subarray(3, 11), all.subarray(11, 140), all.subarray(140), d]
  })(),
  // the server's own send() of bytes and of a string, then the client's close
  sends: [frame(1, text('x'))],
  // an opcode the server does not know closes with 1002
  unknown: [frame(3, text('?'))],
}

test('the WebSocket server compiled by jz writes, frame for frame, what it writes as plain JS', { timeout: 120000 }, async () => {
  if (onWasi()) return
  for (const optimize of levels(0, 2, 3, 'size')) {
    const Connection = compiledAt(optimize)
    for (const [name, chunks] of Object.entries(SESSIONS)) {
      const after = name === 'sends' ? async (conn) => { await conn.send(new Uint8Array([4, 5, 6])); await conn.send('hi'); return conn.close(1000, 'bye') } : null
      const want = await quiet(() => session(WebSocketConnection, chunks, after))
      const got = await quiet(() => session(Connection, chunks, after))
      ok(want.length > 0, `${name}: the plain run writes`)
      is(got, want, `O${optimize} ${name}: the same chunks, byte for byte`)
    }
  }
})

test('the handshake answers through crypto.subtle, or the bundled SHA-1 without it, as plain JS does', { timeout: 120000 }, async () => {
  if (onWasi()) return
  const key = 'dGhlIHNhbXBsZSBub25jZQ=='   // RFC 6455's sample: the accept value is s3pPLMBiTxaQ9kYGzzhZRbK+xOo=
  const run = async (Connection, viaWriter) => {
    const t = new TransformStream(), out = []
    const reading = (async () => { for await (const c of t.readable) out.push(c) })()
    const writer = viaWriter ? t.writable.getWriter() : null
    await Connection.hashWebSocketKey(key, writer ?? t.writable)
    if (writer) await writer.close(); else await t.writable.close()
    await reading
    return Buffer.concat(out.map(c => Buffer.from(c))).toString()
  }
  const plainSubtle = await quiet(() => run(WebSocketConnection, false))
  ok(plainSubtle.includes('s3pPLMBiTxaQ9kYGzzhZRbK+xOo='), 'the plain run accepts the sample key')
  const crypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  for (const optimize of levels(0, 2, 3, 'size')) {
    const Connection = compiledAt(optimize)
    is(await quiet(() => run(Connection, false)), plainSubtle, `O${optimize} crypto.subtle, a WritableStream`)
    // no crypto.subtle: the dynamic import of the SHA-1 module, a writer
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true })
    try {
      const want = await quiet(() => run(WebSocketConnection, true)), got = await quiet(() => run(Connection, true))
      ok(want.includes('s3pPLMBiTxaQ9kYGzzhZRbK+xOo='), 'the plain fallback accepts the sample key')
      is(got, want, `O${optimize} the bundled SHA-1, a writer`)
    } finally { Object.defineProperty(globalThis, 'crypto', crypto) }
  }
})

test('a WebSocket client round trips a text and a binary frame through the server compiled by jz, over TCP', { timeout: 120000 }, async () => {
  if (onWasi() || typeof WebSocket !== 'function') return
  const want = await quiet(() => roundTrip(WebSocketConnection))
  is(want, [['hello from client', [1, 2, 3]], 1000, 'bye'], 'the plain server echoes both frames and closes')
  for (const optimize of levels(0, 2, 'size')) is(await quiet(() => roundTrip(compiledAt(optimize))), want, `O${optimize}`)
})

// A process per connection, as socat, inetd and systemd's Accept=yes start one: the
// handshake's bytes and the frames come in on stdin, the answers go out on stdout.
// RFC 6455's sample key and accept value (section 1.3), and its server frame (5.2:
// unmasked, the 7-bit, 16-bit or 64-bit length).
const HELLO = text('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
const ACCEPTED = text('HTTP/1.1 101 Web Socket Protocol Handshake\r\nUpgrade: WebSocket\r\nConnection: Upgrade\r\n' +
  'Sec-Websocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n')
const reply = (opcode, payload) => {
  const n = payload.length
  return Buffer.from([0x80 | opcode, ...n < 126 ? [n] : n < 65536 ? [126, n >> 8, n & 255] : [127, 0, 0, 0, 0, n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255], ...payload])
}
const letters = (n) => new Uint8Array(n).map((_, i) => 65 + i % 26)
const goodbye = new Uint8Array([3, 232, 98, 121, 101])   // 1000, 'bye'
const CONNECTIONS = {
  'every length form, a ping, a pong, a close, and a frame after it': [
    [...[0, 1, 125, 126, 65535, 65536].map(n => frame(1, letters(n))), frame(2, big), frame(9, text('ping')), frame(10, text('pong')), frame(8, goodbye), frame(1, text('late'))],
    [...[0, 1, 125, 126, 65535, 65536].map(n => reply(1, letters(n))), reply(2, big), reply(10, text('ping')), reply(8, goodbye)]],
  'an unknown opcode': [[frame(3, text('?'))], [reply(8, [3, 234, ...text('unknown opcode')])]],
  'a length past 32 bits': [[[0x82, 0xff, 0, 0, 1, 0, 0, 0, 0, 0]], [reply(8, [3, 241])]],
  'a payload cut off': [[frame(1, text('whole')), frame(1, text('in part')).subarray(0, 9)], [reply(1, text('whole'))]],
}

test('the WebSocket server over stdin and stdout answers what Node answers, as a WASI command and natively', { timeout: 120000 }, async () => {
  if (onWasi()) return
  const { WASI } = await import('node:wasi')
  const file = new URL('websocket-server-stdio.js', dir), stdio = readFileSync(file, 'utf8')
  const scratch = mkdtempSync(join(tmpdir(), 'jz-ws-')), at = (name) => join(scratch, name)
  const start = (module) => (input) => {
    writeFileSync(at('in'), input)
    const stdin = openSync(at('in'), 'r'), stdout = openSync(at('out'), 'w')
    try {
      const wasi = new WASI({ version: 'preview1', stdin, stdout })
      wasi.start(new WebAssembly.Instance(module, wasi.getImportObject()))
    } finally { closeSync(stdin); closeSync(stdout) }
    return readFileSync(at('out'))
  }
  const spawned = (cmd, ...args) => (input) => spawnSync(cmd, args, { input, maxBuffer: 1 << 24 }).stdout
  try {
    const servers = { node: spawned(process.execPath, fileURLToPath(file)) }
    for (const optimize of levels(0, 2, 3, 'size')) servers[`O${optimize}`] = start(new WebAssembly.Module(compile(stdio, { host: 'wasi', optimize })))
    // For an engine without SIMD or tail calls, and wasm2c without SIMDe: the string search the handshake runs is a
    // helper of jz's. (The hosted compiler's adapter, test/kernel-target.js, hands neither option on.)
    if (!onKernel()) {
      const plain = { host: 'wasi', optimize: { level: 'speed', simd: false, tailCall: false } }
      ok(!/v128|i8x16|return_call/.test(compile(stdio, { ...plain, wat: true })), 'simd: false, tailCall: false hold in the helpers too')
      const wasm = compile(stdio, plain)
      servers.plain = start(new WebAssembly.Module(wasm))
      if (!toolchain().error) {
        writeFileSync(at('server.wasm'), wasm)
        wasm2native(at('server.wasm'), at('server'), { dir: scratch })
        servers.native = spawned(at('server'))
      }
    }
    for (const [name, [sent, answers]] of Object.entries(CONNECTIONS)) {
      const input = Buffer.concat([HELLO, ...sent].map(b => Buffer.from(b))), want = Buffer.concat([ACCEPTED, ...answers])
      for (const [server, answer] of Object.entries(servers)) ok(answer(input).equals(want), `${server}: ${name}`)
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
