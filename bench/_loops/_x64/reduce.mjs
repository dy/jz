// The loops of a wasm function's machine code as V8 printed it (--print-wasm-code; x64 or arm64): for each
// backward branch, the instructions from its target to it, their bytes, the target's alignment, and the memory
// operations among them: to the stack frame (spills and reloads: [rbp…]/[rsp…] on x64, [fp…]/[sp…] on arm64) and
// elsewhere. The last TurboFan compile of the function is read.
//
//   node x64/reduce.mjs <code.txt> [function index]   (code.mjs runs it on what it captures)
import { readFileSync } from 'node:fs'

export function reduce(text, fn) {
  const blocks = text.split('--- WebAssembly code ---').slice(1).map(b => b.split('--- End code ---')[0])
  const mine = blocks.filter(b => /compiler: TurboFan/.test(b) && (fn == null || new RegExp(`^index: ${fn}$`, 'm').test(b)))
  if (!mine.length) return `no TurboFan code for function ${fn} (${blocks.length} blocks printed)\n`
  const block = mine[mine.length - 1]
  const ins = []
  for (const line of block.split('\n')) {
    const m = line.match(/^0x([0-9a-f]+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+(.*)$/)
    if (m) ins.push({ addr: BigInt('0x' + m[1]), off: parseInt(m[2], 16), len: m[3].length / 2, text: m[4].trim() })
  }
  if (!ins.length) return 'no instructions read\n'
  const arm = ins.some(i => /^(ldr|str|ldur|stur|ldp|stp|fadd|fmul|b\.)/.test(i.text))
  const start = ins[0].addr
  const target = (t) => { const a = t.match(/\(addr 0x([0-9a-f]+)\)/) ?? (/^j[a-z]+\s/.test(t) ? t.match(/\b0x([0-9a-f]{6,})\b/) : null); return a ? BigInt('0x' + a[1]) : null }
  // V8 places a function's out-of-line paths (stack checks, slow calls) after its last return, and they branch back
  // into the body: a backward branch there is no loop
  const lastRet = ins.findLast(i => /^(ret|retq)\b/.test(i.text))?.addr ?? ins[ins.length - 1].addr
  const loops = []
  ins.forEach((i, k) => {
    const t = target(i.text)
    if (t === null || t > i.addr || t < start || i.addr > lastRet) return
    const body = ins.filter(x => x.addr >= t && x.addr <= i.addr)
    loops.push({ from: t, to: i.addr, body, branch: i })
  })
  const frame = arm ? /\[(fp|sp)\b/ : /\[(rbp|rsp)\b/
  const isMem = arm ? (t) => /^(ldr|ldur|ldp|ldrb|ldrh|str|stur|stp|strb|strh)\b/.test(t) : (t) => /\[/.test(t) && !/^(lea|nop)/.test(t)
  const isStore = arm ? (t) => /^st/.test(t) : (t) => { const ops = t.replace(/^\S+\s*/, ''); return /^\s*(qword |dword |word |byte |xmmword |ymmword )?(ptr )?\[/.test(ops) }
  const stat = (body) => {
    const s = { insts: body.length, bytes: Number(body[body.length - 1].addr - body[0].addr) + body[body.length - 1].len, stackLoads: 0, stackStores: 0, loads: 0, stores: 0, calls: 0, kinds: {} }
    for (const { text: t } of body) {
      if (/^(call|bl|blr)\b/.test(t)) s.calls++
      if (!isMem(t)) continue
      const op = t.split(/\s/)[0]; s.kinds[op] = (s.kinds[op] || 0) + 1
      const st = isStore(t), fr = frame.test(t)
      if (fr) st ? s.stackStores++ : s.stackLoads++
      else st ? s.stores++ : s.loads++
    }
    return s
  }
  // every loop, the largest first: a module versions its hot loop (a checked copy beside an unchecked one), and the
  // memory operations by mnemonic tell the copies apart (a 16-bit load, the number of coefficient loads)
  const rows = loops.map(l => ({ ...l, s: stat(l.body) })).sort((a, b) => b.s.insts - a.s.insts)
  let out = `${arm ? 'arm64' : 'x64'}; ${ins.length} instructions, ${Number(ins[ins.length - 1].addr - start) + ins[ins.length - 1].len} bytes; code starts at ${start % 64n} mod 64; ${rows.length} backward branches\n`
  for (const { from, to, s } of rows.slice(0, 6))
    out += `  loop +0x${(from - start).toString(16)}..+0x${(to - start).toString(16)}: ${s.insts} instructions, ${s.bytes} bytes, starts at ${from % 64n} mod 64 (${from % 32n} mod 32); stack ${s.stackLoads} loads ${s.stackStores} stores; other memory ${s.loads} loads ${s.stores} stores; ${s.calls} calls; memory by mnemonic ${Object.entries(s.kinds).map(([k, n]) => k + ' ' + n).join(', ')}\n`
  if (process.env.LOOP_LISTING && rows[0]) out += rows[0].body.map(i => `    +0x${(i.addr - start).toString(16).padStart(4)}  ${i.text}`).join('\n') + '\n'
  return out
}

if (process.argv[1] === import.meta.filename) process.stdout.write(reduce(readFileSync(process.argv[2], 'utf8'), process.argv[3] == null ? null : +process.argv[3]))
