/**
 * Bytes read at consecutive addresses, each shifted to its place, are the little-endian read
 * Wasm memory defines: `b[i] | b[i + 1] << 8` is a load16_u, two of those (or four bytes) a load.
 *
 * A reader of a wire format writes its words a byte at a time (a decoder's samples, a hash's
 * blocks, a header's fields); as written each word costs four reads, three shifts and three ors
 * where the machine has one read. The terms may sit anywhere among JOIN_TERMS of a chain of
 * `i32.or`s, or of `i32.add`s or `i32.xor`s (bytes in their places share no bit, so the three
 * agree on them), beside other terms. Their addresses are one sum but for the constant
 * (optimize/address.js: a tee read as the value it carries, a name a tee of the chain set as the
 * sum it was given), a byte further for each eight bits of place, wherever in the word the first
 * stands; a signed read counts where its sign's copies are shifted out (so the lower of a pair is
 * never one). The read evaluated first keeps its address expression, so its tees stay (the base
 * the numbering names where the first byte is read), and the wide read stands there: the terms
 * between the two write nothing (no store, call or set), so the later byte read early reads what
 * it read, and the later read's address, read no more, sets nothing. An address that reads a
 * name it has just set is summed as if it read the name before: such a read can only stand first
 * of a pair (it sets), and no later read's sum can name what the name held before.
 *
 * The same bits where neither traps, and a trap where the pattern traps (EXACT, optimize/rules.js),
 * where the bytes' places are their memargs': the wide read's last byte is the pattern's last.
 * Where an address adds its place itself, equal where that sum does not wrap (NO_WRAP), as the
 * memarg fold is.
 *
 * @module optimize/byte-reads
 */
import { addressOf, linear, constOf } from './address.js'
import { liveSeq } from './liveness.js'
import { rewriteBy, SIGNS } from './rules.js'

const isArr = Array.isArray
const JOIN_TERMS = 16
const BYTES = { 'i32.load8_u': 1, 'i32.load8_s': 1, 'i32.load16_u': 2, 'i32.load16_s': 2 }
const JOINED = new Set(['i32.or', 'i32.add', 'i32.xor'])
const LISTS = new Set(['block', 'loop', 'then', 'else', 'func'])
const HEADER = new Set(['param', 'result', 'local', 'export', 'type'])
// Code that writes nothing: no store, call, set, or block of statements.
const QUIET_RE = /^(?:local\.get|global\.get|select|(?:i32|i64|f32|f64)\.(?!store)[a-z0-9_]+)$/
const quiet = n => isArr(n)
  ? QUIET_RE.test(n[0]) && n.every((x, i) => i === 0 || typeof x === 'number' || typeof x === 'string' || quiet(x))
  : typeof n === 'number' || typeof n === 'string'
const sets = n => isArr(n) && (n[0] === 'local.set' || n[0] === 'local.tee' || n.some(sets))
const reads = (n, name) => isArr(n) && (n[0] === 'local.get' && n[1] === name || n.some(c => reads(c, name)))
const isByte = n => isArr(n) && BYTES[n[0]] !== undefined
// An address that writes nothing but the names it tees.
const bare = n => !isArr(n) || (n[0] === 'local.tee' || QUIET_RE.test(n[0]) && !n[0].includes('.load')) && n.every((x, i) => i === 0 || bare(x))
/** The tees of `n`, in the order it evaluates them. */
const teesOf = (n, out = []) => {
  if (!isArr(n)) return out
  for (let i = 1; i < n.length; i++) teesOf(n[i], out)
  if (n[0] === 'local.tee' && typeof n[1] === 'string') out.push(n)
  return out
}

/** A read of one or two bytes: its bytes, its sign, and its address as a sum's key and a constant
 *  (`base`, the address expression's own; `at`, with the memarg's), or null. `env` holds the sums
 *  the chain's tees gave their names, and takes this address's. */
const readOf = (n, env) => {
  if (!isByte(n)) return null
  const look = (g) => g[0] !== 'local.get' || !env.has(g[1]) ? undefined : env.get(g[1]) ? { sum: env.get(g[1]) } : null
  const a = addressOf(n, look)
  if (!a || a.key == null) return null
  const tees = teesOf(a.addr)
  for (const tee of tees) env.set(tee[1], linear(tee[2], look))
  return { width: BYTES[n[0]], signed: n[0].endsWith('_s'), key: a.key, base: a.at - a.off, at: a.at, addr: a.addr, tee: tees.length > 0 }
}
/** `read` shifted `shift` bits into a word: a term of the join, or null. */
const placed = (read, shift) => read && shift >= 0 && shift + 8 * read.width <= 32 &&
  (!read.signed || shift + 8 * read.width === 32) ? { ...read, shift } : null

/** The chain of `node` (an `i32.or`, `i32.add` or `i32.xor`) with each pair of its byte reads that
 *  is one wide read joined, or null where it has none. */
export function joinByteLoads(node) {
  // (a pair is new at this node where one of its two operands is a byte: a chain's other pairs were met below)
  const byte = (t) => isByte(t) || isArr(t) && t[0] === 'i32.shl' && t.length === 3 && isByte(t[1])
  if (!byte(node[1]) && !byte(node[2])) return null
  const op = node[0], terms = []
  // the chain's terms from its end, JOIN_TERMS at most and as deep: what is left of them stays one term
  const take = (n, depth) => {
    if (depth < JOIN_TERMS && terms.length < JOIN_TERMS - 1 && isArr(n) && n[0] === op && n.length === 3) { take(n[2], depth + 1); take(n[1], depth + 1) }
    else terms.push(n)
  }
  take(node, 0)
  terms.reverse()
  const env = new Map(), found = []
  for (const term of terms) {
    let n = term, shift = 0
    if (isArr(n) && n[0] === 'i32.shl' && n.length === 3) { shift = constOf(n[2]); n = n[1] }
    const read = readOf(n, env)
    // (a term that sets a local with no read to show for it: the reads before it are of another time)
    if (!read && sets(term)) { found.fill(null); env.clear() }
    found.push(placed(read, shift))
  }
  let did = false
  for (let again = true; again;) {
    again = false
    for (let i = 0; i < terms.length && !again; i++) for (let j = 0; j < terms.length && !again; j++) {
      const lo = found[i], hi = found[j]
      if (i === j || !lo || !hi || lo.width !== hi.width || lo.key !== hi.key) continue
      if (hi.at !== lo.at + lo.width || hi.shift !== lo.shift + 8 * lo.width) continue
      const a = i < j ? i : j, b = i < j ? j : i, first = found[a]
      if (found[b].tee || lo.at < first.base) continue
      let apart = true
      for (let k = a + 1; k < b && apart; k++) apart = quiet(terms[k])
      if (!apart) continue
      const wide = [lo.width === 1 ? 'i32.load16_u' : 'i32.load']
      if (lo.at > first.base) wide.push(`offset=${lo.at - first.base}`)
      wide.push(first.addr)
      terms[a] = lo.shift ? ['i32.shl', wide, ['i32.const', lo.shift]] : wide
      found[a] = { width: lo.width * 2, signed: false, key: lo.key, base: first.base, at: lo.at, addr: first.addr, tee: first.tee, shift: lo.shift }
      terms.splice(b, 1)
      found.splice(b, 1)
      did = again = true
    }
  }
  if (!did) return null
  let out = terms[0]
  for (let k = 1; k < terms.length; k++) out = [op, out, terms[k]]
  return out
}

/**
 * The join over a function as the optimizer leaves it. Its propagation brings a byte bound to a
 * name (`const lo = b[i], hi = b[i + 1]`) to the name's read, or leaves it where it stands:
 *   • a tee of the byte at the read, where the name's slot serves another value elsewhere in the
 *     function. A tee of a byte that nothing reads (its name dead past the statement,
 *     optimize/liveness.js, and unread within it) is the byte.
 *   • a statement of its own ahead of the one that joins the bytes (`(local.set $lo BYTE)`, at the
 *     default level, or the byte whose address names the base the others read). A run of such
 *     statements right before a statement gives it each byte it reads once as a term of a chain,
 *     where the name is dead past the statement, the statement's operands write nothing (the byte
 *     read there reads what it read) and each name a byte's address sets is still set before it
 *     is read.
 * The statement's bytes then join as in fusedRewrite's walk, and a wide read whose sign is
 * extended is the signed read.
 */
export function joinReads(fn) {
  if (!isArr(fn) || fn[0] !== 'func') return
  const simple = (st) => isArr(st) && !LISTS.has(st[0]) && st[0] !== 'if'
  const boundByte = (st) => isArr(st) && st[0] === 'local.set' && st.length === 3 && typeof st[1] === 'string' && isByte(st[2]) && st[2].every((x, i) => i === 0 || !isArr(x) || bare(x))
  // whether a chain of `n` takes `name`'s read as a term, shifted or not
  const term = (t, name) => isArr(t) && (t[0] === 'local.get' && t[1] === name || t[0] === 'i32.shl' && t.length === 3 && term(t[1], name))
  const joins = (n, name) => isArr(n) && (JOINED.has(n[0]) && n.length === 3 && (term(n[1], name) || term(n[2], name)) || n.some(c => joins(c, name)))
  const count = (n, name) => !isArr(n) ? 0 : n[0] === 'local.get' && n[1] === name ? 1 : n.reduce((sum, c) => sum + count(c, name), 0)
  // the statements that tee a byte, each with the names so set; the runs of bound bytes, each with the statement after it
  const teed = new Map(), runs = []
  const find = (n) => {
    if (!isArr(n)) return
    if (LISTS.has(n[0])) {
      let run = []
      for (let i = 1; i < n.length; i++) {
        const st = n[i]
        if (boundByte(st)) { run.push(st); continue }
        if (simple(st)) {
          const names = teesOf(st).filter(t => isByte(t[2])).map(t => t[1])
          if (names.length) teed.set(st, names)
          if (run.length && st.every((x, k) => k === 0 || quiet(x)) && run.some(d => joins(st, d[1]))) runs.push([n, st, run])
        }
        run = []
      }
    }
    for (let i = 1; i < n.length; i++) find(n[i])
  }
  find(fn)
  if (teed.size || runs.length) {
    const past = new Map()
    for (const st of teed.keys()) past.set(st, null)
    for (const [, st] of runs) past.set(st, null)
    let body = 1
    for (let i = 1; i < fn.length; i++) if (isArr(fn[i]) && HEADER.has(fn[i][0])) body = i + 1
    liveSeq(['func', ...fn.slice(body)], new Set(), new Map(), new Map(), past)
    for (const [st, names] of teed) {
      const live = past.get(st)
      if (!live) continue
      const dead = new Set(names.filter(name => !live.has(name) && !reads(st, name)))
      const strip = (n) => { for (let i = 1; i < n.length; i++) if (isArr(n[i])) { strip(n[i]); if (n[i][0] === 'local.tee' && dead.has(n[i][1]) && isByte(n[i][2])) n[i] = n[i][2] } }
      if (dead.size) strip(st)
    }
    for (const [list, st, run] of runs) {
      const live = past.get(st)
      if (!live) continue
      // the bytes the statement takes: read once in it as a term, by no other statement of the run, dead past it
      const given = new Map()
      for (const d of run) if (!live.has(d[1]) && count(st, d[1]) === 1 && joins(st, d[1]) && !run.some(o => o !== d && reads(o[2], d[1]))) given.set(d[1], d)
      // (a byte that stays reads the names set before it: none a byte that goes sets)
      for (let again = true; again;) {
        again = false
        for (const [name, d] of given) {
          const after = run.slice(run.indexOf(d) + 1).filter(o => !given.has(o[1]))
          if (teesOf(d[2]).some(t => after.some(o => reads(o[2], t[1])))) { given.delete(name); again = true }
        }
      }
      if (!given.size) continue
      // the statement with the bytes at their reads, in the order it evaluates them: each name a byte's address sets, set before it is read
      // (a byte's own value reads its names as they were before it: a name it binds itself among them, read there and not taken again)
      const set = new Set(), moved = new Set()
      for (const d of given.values()) for (const t of teesOf(d[2])) moved.add(t[1])
      let early = false
      const order = (n, own) => {
        if (!isArr(n) || early) return
        if (n[0] === 'local.get') { if (!own && given.has(n[1])) order(given.get(n[1])[2], true); else if (moved.has(n[1]) && !set.has(n[1])) early = true; return }
        for (let i = 1; i < n.length; i++) order(n[i], own)
        if (n[0] === 'local.tee') set.add(n[1])
      }
      order(st, false)
      if (early) continue
      const put = (n) => { for (let i = 1; i < n.length; i++) if (isArr(n[i])) { if (n[i][0] === 'local.get' && given.has(n[i][1])) n[i] = given.get(n[i][1])[2]; else put(n[i]) } }
      put(st)
      for (const d of given.values()) list.splice(list.indexOf(d), 1)
    }
  }
  const walk = (n) => {
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) n[i] = walk(n[i])
    if (JOINED.has(n[0]) && n.length === 3) return joinByteLoads(n) ?? n
    // (the sign of a read just joined, as fusedRewrite's walk folds it)
    return n[0] === 'i32.shr_s' || n[0] === 'i32.extend16_s' || n[0] === 'i32.extend8_s' ? rewriteBy(SIGNS, n) ?? n : n
  }
  walk(fn)
}
