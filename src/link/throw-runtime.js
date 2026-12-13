/**
 * The throw runtime after link: when the program declares the `$__jz_err`
 * tag but no surviving function can catch (no `try_table`, `catch` or
 * `catch_all` anywhere, which also covers jz's own `finally` lowering), every
 * `throw` becomes `unreachable` and the tag goes. An uncatchable throw is a
 * trap inside wasm, and the tag alone forces every consumer (wasmtime,
 * wasm2c, wabt) to enable the exceptions proposal just to parse the module.
 * A user `throw` keeps the runtime (the host may inspect it) unless
 * `noEhAbort` asks for the trap; the catch scan still guards that path.
 *
 * `__jz_last_err_bits` stays while referenced: a plain mutable i64, written before every
 * throw site, it is the one signal that survives the trap to the host, and
 * interop's decodeThrown reads it to name the error class. Under the raw
 * ABI (`alloc: false`) no decoder can read it, so its store becomes a `drop`
 * of the operand.
 *
 * The catch decoder keeps the arm of a code a surviving function raises.
 *
 * @module link/throw-runtime
 */
import { T, NONE, OP_STR, OP_NUM, intern, text, walk, node, push, replace, remove } from '../ir/tape.js'
import { ERR_INFO, errorCodeOf, errorClass } from '../../err-codes.js'

/** Whether a surviving function can catch: a `try_table`, `catch` or `catch_all`. */
const catches = (root) => {
  const FUNC = intern('func'), TRY_TABLE = intern('try_table'), CATCH = intern('catch'), CATCH_ALL = intern('catch_all')
  let caught = false
  for (let f = T.a[root]; f !== NONE && !caught; f = T.next[f])
    if (T.op[f] === FUNC) walk(f, (id) => { const op = T.op[id]; if (op === TRY_TABLE || op === CATCH || op === CATCH_ALL) caught = true })
  return caught
}

/**
 * A runtime throw helper (module/core/error-object.js) builds the error it
 * throws. With no catch and no decoder (the raw ABI) nothing can read that
 * error: the throw is a trap, and the helper is `unreachable`. Before the
 * treeshake, so the allocator calls it made leave with it.
 */
export function reduceThrowHelpers(root, { throws, userThrows, noEhAbort, rawAbi, throwHelpers }) {
  if (!throws || !rawAbi || !throwHelpers?.size || userThrows && !noEhAbort || catches(root)) return
  const FUNC = intern('func'), HEAD = new Set(['export', 'type', 'param', 'result', 'local'].map(intern))
  for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC || !throwHelpers.has(text(T.a[f]))) continue
    for (let c = T.a[f], next; c !== NONE; c = next) {
      next = T.next[c]
      if (T.op[c] !== OP_STR && !HEAD.has(T.op[c])) remove(f, c)
    }
    push(f, node(intern('unreachable')))
  }
}

/**
 * The catch decoder (ir/sentinels.js catchErrorFunc) has an arm for each code the
 * program raised when the runtime was pulled (wat/assemble/stdlib-pull.js
 * catchErrorArms); the passes since may have proved a raise dead. After the
 * treeshake an arm goes when no other surviving function raises its code: its
 * message and name are then named by nothing (optimize/watr-tail.js
 * stripDeadLateData), and a class no arm makes leaves the sections
 * (link/sections.js). An arm whose test sets the code the next arms read keeps the set.
 */
export function pruneCatchArms(root, facts) {
  const FUNC = intern('func'), F64 = intern('f64.const'), IF = intern('if'), EQ = intern('i32.eq'), I32 = intern('i32.const')
  const GET = intern('local.get'), TEE = intern('local.tee'), SET = intern('local.set')
  let decoder = NONE
  const raised = new Set()
  for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC) continue
    if (text(T.a[f]) === '$__catch_error') { decoder = f; continue }
    walk(f, (id) => { if (T.op[id] === F64) { const code = errorCodeOf(text(T.a[id]) ?? ''); if (code >= 0) raised.add(code) } })
  }
  if (decoder === NONE) return
  const made = new Set()   // the classes of the arms kept
  walk(decoder, (id, parent) => {
    if (T.op[id] !== IF) return
    const test = T.a[id], code = T.a[test], lit = code === NONE ? NONE : T.next[code]
    if (T.op[test] !== EQ || (T.op[code] !== GET && T.op[code] !== TEE) || text(T.a[code]) !== '$code' || lit === NONE || T.op[lit] !== I32) return
    const n = T.op[T.a[lit]] === OP_NUM ? T.imm[T.a[lit]] : +text(T.a[lit])
    if (!ERR_INFO[n]) return
    if (raised.has(n)) { made.add(errorClass(ERR_INFO[n].name)); return false }
    if (T.op[code] === TEE) { T.op[code] = SET; replace(parent, id, code) }
    else remove(parent, id)
    return false
  })
  const classOf = new Map(facts.errorSids)
  facts.namedUses = facts.namedUses.filter(u => u.funcName !== '__catch_error' || made.has(classOf.get(u.sid)))
}

export function pruneUnusedThrowRuntime(root, { throws, userThrows, noEhAbort, rawAbi }) {
  if (!throws) return
  if (userThrows && !noEhAbort) return
  const FUNC = intern('func'), TAG = intern('tag'), GLOBAL = intern('global'), EXPORT = intern('export')
  const THROW = intern('throw'), UNREACHABLE = intern('unreachable'), GLOBAL_GET = intern('global.get'), GLOBAL_SET = intern('global.set'), DROP = intern('drop')
  const caught = catches(root)
  let errorRef = false
  for (let f = T.a[root]; f !== NONE; f = T.next[f])
    if (T.op[f] === FUNC) walk(f, (id) => {
      const op = T.op[id]
      if ((op === GLOBAL_GET || op === GLOBAL_SET) && text(T.a[id]) === '$__jz_last_err_bits') errorRef = true
    })
  // An exported signal is normally a reachability root. Compiler-generated
  // guards that all disappeared have no signal to expose; source throws keep it.
  if (!errorRef && !userThrows) for (let c = T.a[root], next; c !== NONE; c = next) {
    next = T.next[c]
    if ((T.op[c] === GLOBAL && text(T.a[c]) === '$__jz_last_err_bits') ||
        (T.op[c] === EXPORT && text(T.a[c]) === '"__jz_last_err_bits"')) remove(root, c)
  }
  if (caught) return
  for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC) continue
    walk(f, (id, parent) => {
      const op = T.op[id]
      if (op === THROW) { replace(parent, id, node(UNREACHABLE)); return false }
      if (rawAbi && op === GLOBAL_SET && text(T.a[id]) === '$__jz_last_err_bits') { T.op[id] = DROP; T.a[id] = T.next[T.a[id]] }
    })
  }
  for (let c = T.a[root], next; c !== NONE; c = next) {
    next = T.next[c]
    // (and its export: a module with a source throw and a host import hands the host the tag, compile/throw-runtime.js)
    if (T.op[c] === TAG && text(T.a[c]) === '$__jz_err' || T.op[c] === EXPORT && text(T.a[c]) === '"__jz_err"') remove(root, c)
  }
}
