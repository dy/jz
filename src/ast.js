/**
 * Shared helpers and walks of the parser's AST (grammar.js names its shapes).
 *
 * Cycle-free: no ctx/analyze/ir imports. Shared with abi/* and ir.js.
 *
 * Delimiter characters inside valid JS string keys must never merge unrelated layouts.
 *
 * @module ast
 */

/** Whether a reference is an optional access (`a?.b`, `a?.[i]`, `a?.()`) or a plain one that continues
 *  it (`a?.b.c`, `a?.b[i]`, `a?.b()`): it is undefined where the optional's receiver is nullish, and nothing
 *  to the right of the link runs then. A grouping ends the chain, and an array literal is none. */
export function hasOptionalChain(node) {
  for (let c = node; Array.isArray(c); c = c[1]) {
    const op = c[0]
    if (op === '?.' || op === '?.[]' || op === '?.()') return true
    if (op !== '.' && (op !== '[]' && op !== '()' || c.length < 3)) return false
  }
  return false
}

/** Rebuild only the spine above changed children; unchanged nodes keep their
 *  identity, a rebuilt one its source position. */
export const rewriteChildren = (node, visit, state) => {
  let out = null
  for (let i = 1; i < node.length; i++) {
    const child = visit(node[i], state)
    if (child !== node[i] && !out) { out = node.slice(0, i); if (node.loc != null) out.loc = node.loc; if (node.noProto) out.noProto = true }
    if (out) out.push(child)
  }
  return copyLoc(node, out || node)
}

/** A replacement keeps its source origin; a surviving child keeps its own. */
export const copyLoc = (from, to) => {
  if (Array.isArray(to)) {
    if (to.loc == null && from?.loc != null) to.loc = from.loc
    if (to.sourceLoc == null && from?.sourceLoc != null) to.sourceLoc = from.sourceLoc
    // (a function's parameter list or body that says it has no `prototype`, jzify transform.js prototypeless)
    if (from?.noProto) to.noProto = true
  }
  return to
}

/** Mark only parsed user/module sources, never separately parsed runtime templates. */
export const markSource = node => {
  if (!Array.isArray(node)) return
  if (node.loc != null) node.sourceLoc = node.loc
  for (let i = 1; i < node.length; i++) markSource(node[i])
}

/** A node written in place of `from` stands at its source position; returns `node`. */
export const withLoc = (node, from) => copyLoc(from, node)

/** The prefix of every name the compiler mints. A private-use character is
 *  no identifier character (src/tokens.js), so no source name can take it. */
export const T = '\uE000'
/** The end of a parameter's name that is spelled as a value is, `undefined`, `NaN` or `Infinity` (src/grammar.js). */
export const OWN = '\uE006'

/** What the parser noted on a node beside its children (its position) goes to
 *  the node that stands in its place; a copy keeps it. */
export const noted = (from, to) => { for (const k of Object.keys(from)) if (!(k < from.length)) to[k] = from[k]; return to }
export const copyNode = (n) => noted(n, n.slice())

// jzify's class namespace (jzify/names.js): the names a class lowers to
// (`P\uE003len`, the receiver `\uE003self0`) take a private-use character of
// their own, apart from T's names and, like them, from any source name.
export const CLASS_T = '\uE003'
/** A class's private name, as src/private-names.js spells it: a member of the layouts, statics and tables of its class, no property. */
export const isPrivate = (name) => typeof name === 'string' && name[0] === '#' && name.includes(CLASS_T)
/** A name as the program writes it. */
export const asWritten = (name) => isPrivate(name) ? name.slice(0, name.indexOf(CLASS_T)) : name
// What a method read as a value is made by: `m\uE003bind(self)` answers the closure `(…a) => m(self, …a)` (jzify/classes.js).
export const BIND = CLASS_T + 'bind'
/** What a class's factory is handed to put the members of the class `new` names on the instance (jzify/classes.js
 *  lowerClosures): a call of it runs none of the program's code. */
export const HAND = CLASS_T + 'hand'
/** The two functions of a class another may derive, and the hidden statics that hold them for one deriving it as a value
 *  (jzify/classes.js lowerClosures): what makes an instance, and what puts the class's members on one. */
export const MAKE = CLASS_T + 'make', ALL = CLASS_T + 'all'
// A class instance's literal carries its class as a property named with the
// class namespace (`{ x, y, [BRAND + id]: undefined }`): every pass sees one
// more static property, and the schema registry takes it as the salt that
// gives the class its own schema id, so it names no slot. Class identity
// lives in the schema id, as an Error's does (module/schema.js).
export const BRAND = CLASS_T + 'class'
export const isBrand = (name) => typeof name === 'string' && name.startsWith(BRAND)
/** A class over a typed array (jzify/classes.js). `[CLASS_OF, id]`, the last argument of its `new Float32Array(…)`:
 *  the number of the class the view made is an instance of. `[BUILTIN_MEMBER, r]`, a receiver: `super.m(…)` calls
 *  the typed array's own `m` on it, whatever the receiver's class declares (compile/typed-classes.js). */
export const CLASS_OF = '__class_of', BUILTIN_MEMBER = '__builtin_member'
// A derived class's link to its base class, as JS's [[Prototype]] of a class
// is (jzify/classes.js): the class's own property under this key holds the
// base, and a name the class does not hold itself reads as the base holds it
// (the summary's closure properties, the runtime's dynamic read in
// module/collection.js). A short ASCII key, packed into the pointer, no
// source spells.
export const STATIC_BASE = '\u0001base'

// A declaration a lowering moved ahead of the statement that initializes it
// (a generator's locals, hoisted out of its steps: jzify/generators.js) leads
// with a binding of this name: the bindings after it hold no value until that
// statement runs, as a `let` in its temporal dead zone, so the declaration
// defines none (the program summary's `decl`).
export const TDZ = '\uE005'
export const isTdzDecl = (n) => Array.isArray(n) && n[0] === 'let' && typeof n[1] === 'string' && n[1].startsWith(TDZ)
/** The value a field of a generator's frame record holds before the step that
 *  initializes its binding (jzify/generators.js): as a TDZ declaration it
 *  defines none, so the field's kind is what its steps store (`__tdz()`, an
 *  undefined no census counts). */
export const TDZ_VALUE = ['()', '__tdz', null]
export const isTdzValue = (n) => Array.isArray(n) && n[0] === '()' && n[1] === '__tdz'

/** Prepared undefined literal, including the empty literal form. */
export const isUndefinedLiteral = node =>
  Array.isArray(node) && node[0] == null && node[1] === undefined
/** Prepared literal null or undefined. */
export const isNullishLit = node => Array.isArray(node) && node[0] == null && node[1] == null

/** `typeof` comparison codes, keyed by the JS typeof string — negative so they
 *  can't collide with positive user-supplied PTR kinds in the same compare slot
 *  (prepare folds `typeof x == "number"` to `[op, ['typeof', x], [, TYPEOF.number]]`;
 *  emit's emitTypeofCmp and flow-types' refinements dispatch on the codes).
 *  Null-proto: prepare indexes it with arbitrary user strings — a plain literal
 *  would leak `constructor`/`toString` through the lookup. */
/** An int32 loop copy's guard `typeof x === 'number'` (plan/integral-loops.js),
 *  in the string form prepare folds every source typeof test out of (to its
 *  TYPEOF code), so a clone of the loop keeps it recognizable: the compiler
 *  asks, the program does not, and a numeric reading of x is no less numeric
 *  for it (summary demand, counting names). */
export const numberGuard = (name) => ['===', ['typeof', name], ['str', 'number']]
export const isNumberGuard = (n) => Array.isArray(n) && n[0] === '===' && Array.isArray(n[1]) && n[1][0] === 'typeof' &&
  typeof n[1][1] === 'string' && Array.isArray(n[2]) && n[2][0] === 'str' && n[2][1] === 'number'
export const TYPEOF = Object.freeze(Object.assign(Object.create(null), {
  number: -1, string: -2, undefined: -3, boolean: -4, object: -5, 'function': -6, bigint: -7,
}))

/** Match a `typeof name <op> lit` predicate. Returns `{ name, code, eq }` —
 *  `name` is the typeof's operand binding, `code` is either the raw type
 *  string ('string'|'number'|'function'|…) or the prepare-normalized typeof
 *  code (TYPEOF, above), and `eq` is true for `==`/`===` (false for `!=`/
 *  `!==`). Returns null when the node isn't a typeof predicate.
 *
 *  Two consumers — src/compile/infer.js's notStringEvidence (body-walk
 *  evidence) and src/compile/flow-types.js's extractRefinements
 *  (flow-sensitive refinement) — used to re-implement this independently
 *  with diverging tolerances for the literal form (raw `'string'` vs
 *  prepare-normalized typeof-code `-2`). Lives here (not in infer.js, its
 *  original home) because it's a pure AST-shape predicate with no ctx/reps
 *  dependency, and flow-types.js needs it without pulling in infer.js's own
 *  autoload.js import — that edge closed a real cycle (module/function.js →
 *  flow-types.js → infer.js → autoload.js → module/index.js →
 *  module/function.js). ast.js is the shared cycle-free leaf both sides
 *  already import. */
export function typeofPredicate(node, member = false) {
  if (!Array.isArray(node)) return null
  const op = node[0]
  if (op !== '==' && op !== '===' && op !== '!=' && op !== '!==') return null
  const a = node[1], b = node[2]
  const asks = (n) => Array.isArray(n) && n[0] === 'typeof' && (typeof n[1] === 'string' || member && Array.isArray(n[1]) && n[1][0] === '.')
  const typeofSide = asks(a) ? a : asks(b) ? b : null
  if (!typeofSide) return null
  const litSide = typeofSide === a ? b : a
  const code = Array.isArray(litSide) && litSide[0] == null ? litSide[1] : null
  if (code == null) return null
  return { name: typeofSide[1], code, eq: op === '==' || op === '===' }
}

// === Numeric range (shared by analyze + ir) ===

export const I32_MIN = -2147483648
export const I32_MAX = 2147483647
export const isI32 = (v) => Number.isInteger(v) && v >= I32_MIN && v <= I32_MAX && !Object.is(v, -0)

// === Statement / block-body classification ===

/** Whether `body` is a block `{ … }` rather than an object literal `({ a: 1 })`. A statement
 *  that opens with `{` is a block whatever it holds (`{ x }`, `{ a, b }` and `{ L: f() }`
 *  are blocks in statement position and objects in an expression's), so prepare decides by
 *  position and writes every block's statements as a `;` list, however few
 *  (prepare/handlers.js prepBraces); an object literal never holds one. Empty braces are
 *  a block: an arrow's `({})` comes out of prepare as a return of it. */
export const isBlockBody = (body) =>
  Array.isArray(body) && body[0] === '{}' && (body.length === 1 || body[1] == null || Array.isArray(body[1]) && body[1][0] === ';')

/** The body of what nothing runs (compile/plan/unreached.js): one trap, with what the closure's value still answers: for a
 *  method's bound form the method's name (`['str', m]`), for any other that held what varies that each making of it is
 *  another value (`[, 1]`), for a generator's factory its mark (genMarkOf), null where every making is one value. */
export const trapBody = (value = null) => ['{}', [';', value === null ? ['unreachable'] : ['unreachable', value]]]
/** What the trap in a body's place says of the closure's value, undefined where the body is its own. */
export const trapValue = (body) => {
  const s = Array.isArray(body) && body[0] === '{}' && Array.isArray(body[1]) && body[1].length === 2 ? body[1][1] : null
  return Array.isArray(s) && s[0] === 'unreachable' ? s.length > 1 ? s[1] : null : undefined
}
/** A generator factory's mark, null for any other body: the `__gen_mark` its body runs on the object it returns, or what
 *  the trap in its place says (the function still has a prototype, which no object has). */
export const genMarkOf = (body) => {
  const kept = trapValue(body)
  if (kept !== undefined) return kept?.[0] === 'str' && kept[1].startsWith(CLASS_T + 'gen') ? kept[1] : null
  const stmts = Array.isArray(body) && body[0] === '{}' && Array.isArray(body[1]) && body[1][0] === ';' ? body[1].slice(1) : []
  for (const st of stmts) {
    if (!Array.isArray(st) || st[0] !== '()' || st[1] !== '__gen_mark') continue
    const args = st.length > 3 ? st.slice(2) : Array.isArray(st[2]) && st[2][0] === ',' ? st[2].slice(1) : [st[2]]
    if (Array.isArray(args[1]) && args[1][0] === 'str') return args[1][1]
  }
  return null
}

/** `stmts`, a list, a statement or null, as the `;` list a block holds (isBlockBody). */
export const blockList = (stmts) => stmts == null ? [';'] : Array.isArray(stmts) && stmts[0] === ';' ? stmts : [';', stmts]

// The operation a statement runs first: the leftmost one its operands reach
// through reads and operators (a name or a literal runs nothing), or the
// statement itself where it calls, stores or branches.
const IN_ORDER = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>', '<', '<=', '>', '>=',
  '==', '!=', '===', '!==', 'u-', 'u+', '!', '~', '.', '[]'])
const runsNothing = (e) => !Array.isArray(e) || e[0] == null || e[0] === 'str'
const firstOp = (e) => {
  if (runsNothing(e)) return null
  const op = e[0]
  if (op === 'let' || op === 'const') return Array.isArray(e[1]) && e[1][0] === '=' ? firstOp(e[1][2]) : null
  if (op === '=' && typeof e[1] === 'string') return firstOp(e[2])
  if (!IN_ORDER.has(op)) return e
  for (let i = 1; i < e.length; i++) { const r = firstOp(e[i]); if (r) return r }
  return e
}

/** `const p = a[i]` followed by a statement that first reads a field of `p`:
 *  the element read `a[i]`, whose absence that field read reports before
 *  anything else runs (the emitter throws from the element read itself). */
export const projectedElementInit = (s, next) => {
  if (!Array.isArray(s) || (s[0] !== 'const' && s[0] !== 'let') || s.length !== 2) return null
  const d = s[1], init = Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[2] : null
  if (!Array.isArray(init) || init[0] !== '[]' || init.length !== 3) return null
  const first = firstOp(next)
  return Array.isArray(first) && first[0] === '.' && first[1] === d[1] && typeof first[2] === 'string' ? init : null
}

// === AST node classifiers ===

export const isLiteralStr = idx => Array.isArray(idx) && idx[0] === 'str' && typeof idx[1] === 'string'

/** The keys an object literal's spread item skips. An object rest is the
 *  spread of its source without the keys its pattern named (the excluded
 *  names ES RestBindingInitialization hands CopyDataProperties):
 *  `{a, [k]: b, ...r} = o` binds `r` to `['{}', ['...', o, ['str', 'a'], kTemp]]`,
 *  `kTemp` holding the key `k` evaluated to, as a string. Static keys come
 *  back in `names`, runtime ones as the expressions in `exprs`; null for a
 *  plain spread. */
export const spreadExclusions = (p) => {
  if (p.length < 3) return null
  const names = [], exprs = []
  for (let i = 2; i < p.length; i++) {
    const k = p[i]
    if (Array.isArray(k) && (k[0] === 'str' || k[0] == null) && typeof k[1] === 'string') names.push(k[1])
    else exprs.push(k)
  }
  return { names, exprs }
}

/** A canonical array-index property key: `"0"`, `"1"`, … below 2^32 - 1 (ES 6.1.7). */
const ARRAY_INDEX_KEY = /^(?:0|[1-9]\d*)$/
export const isArrayIndexKey = (k) => typeof k === 'string' && k.length <= 10 && ARRAY_INDEX_KEY.test(k) && Number(k) < 4294967295
/** Property keys in [[OwnPropertyKeys]] order (10.1.11.1): array indices ascending,
 *  then the rest in the given (insertion) order. The input array is returned
 *  unchanged when it holds no index key. */
export function canonicalKeyOrder(names) {
  let idx = null
  for (const n of names) if (isArrayIndexKey(n)) (idx ??= []).push(n)
  if (!idx) return names
  idx.sort((a, b) => Number(a) - Number(b))
  return [...idx, ...names.filter(n => !isArrayIndexKey(n))]
}

/** Unambiguous layout identity, including arbitrary JS keys and the class brand. */
export const schemaKey = (names, brand) => JSON.stringify([brand || '', canonicalKeyOrder(names)])
export const isFuncRef = (node, funcNames) => typeof node === 'string' && funcNames.has(node)

/** A value-leaf IR instruction — `local.get`/`global.get`/any `*.const`. Cheap and
 *  side-effect-free, so safe to duplicate without spilling to a temp. The one
 *  source of truth for "is this trivially duplicatable" across ir/abi/optimize. */
export const isLeaf = n => Array.isArray(n) && (n[0] === 'local.get' || n[0] === 'global.get' || n[0].endsWith('.const'))

// === Scratch tables for a walk ===

// A walk that keys a table by the body's names and drops it at exit takes a
// scratch table instead of allocating one: the self-compiled kernel's
// collections start at two entries, so a fresh table pays every doubling
// for every body (a 30-name map allocates 3.6 KB, 1.5 of it abandoned
// tables), while a kept one holds the capacity the largest body needed.
// Taken cleared and released last-in first-out (a `finally` at the walk's
// exit); a nested taker past the pool gets a fresh table, so a reentrant
// walk stays correct. The release is by depth, not by the table's identity:
// in the kernel a grown collection is reached through a forwarding header,
// and the pool's slot keeps the pointer from before the growth.
const SCRATCH_MAPS = [new Map(), new Map(), new Map()]
let scratchDepth = 0
export const takeScratchMap = () => {
  const i = scratchDepth++
  if (i >= SCRATCH_MAPS.length) return new Map()
  const m = SCRATCH_MAPS[i]
  m.clear()
  return m
}
export const releaseScratchMap = (m) => {
  scratchDepth--
  if (scratchDepth < SCRATCH_MAPS.length) SCRATCH_MAPS[scratchDepth] = m   // the pointer as the walk last saw it
}
const SCRATCH_SETS = [new Set(), new Set(), new Set(), new Set()]
let scratchSetDepth = 0
export const takeScratchSet = () => {
  const i = scratchSetDepth++
  if (i >= SCRATCH_SETS.length) return new Set()
  const s = SCRATCH_SETS[i]
  s.clear()
  return s
}
export const releaseScratchSet = (s) => {
  scratchSetDepth--
  if (scratchSetDepth < SCRATCH_SETS.length) SCRATCH_SETS[scratchSetDepth] = s
}

// === Shared traversal ===

/** Walk over an array AST/IR tree.
 *
 * `enter(node, parent, index)` sees each array node pre-order. Returning `false`
 * prunes that node's children (and skips its `exit`). `boundary`, when supplied,
 * runs after `enter` and prunes children when it returns true. `exit(node,
 * parent, index)` sees each unpruned node post-order, after its children — the
 * hook for in-place rewrites that must see rewritten children first. Primitive
 * operands are not visited; callers inspect them through their containing node.
 * The root has `parent === null` and `index === -1`; array opcode slots (`[0]`)
 * are not visited separately because `enter` already receives their node.
 *
 * The walk deliberately keeps no visited set: AST is a tree, and optimizer IR
 * may share a subtree whose occurrences must each retain their original visit. */
export function walkAst(node, { enter, boundary, exit } = {}) {
  if (!Array.isArray(node)) return node
  if (enter && !boundary && !exit) enterNodes(node, null, -1, enter)
  else visitNodes(node, null, -1, enter, boundary, exit)
  return node
}
// Declared once, not a closure a walk, and called for array nodes alone: most walks hand `enter` and
// nothing else, over a handful of nodes, and the leaves are most of what a loop over children meets.
const enterNodes = (node, parent, index, enter) => {
  if (enter(node, parent, index) === false) return
  for (let i = 1; i < node.length; i++) { const c = node[i]; if (Array.isArray(c)) enterNodes(c, node, i, enter) }
}
const visitNodes = (node, parent, index, enter, boundary, exit) => {
  if (enter && enter(node, parent, index) === false) return
  if (boundary && boundary(node, parent, index)) return
  for (let i = 1; i < node.length; i++) { const c = node[i]; if (Array.isArray(c)) visitNodes(c, node, i, enter, boundary, exit) }
  if (exit) exit(node, parent, index)
}

// === Assignment / reassignment ===

/** Assignment operators — shared across analyze, plan, emit, abi. */
export const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '>>=', '<<=', '>>>=', '||=', '&&=', '??='])

/** A compound assignment's operator → the operation whose value it stores (`x -= v` stores `x - v`). */
export const COMPOUND_OPS = new Map([['+=', '+'], ['-=', '-'], ['*=', '*'], ['/=', '/'], ['%=', '%'], ['**=', '**'],
  ['&=', '&'], ['|=', '|'], ['^=', '^'], ['<<=', '<<'], ['>>=', '>>'], ['>>>=', '>>>']])

/** The functions of `Math` whose value is exact, so the compiler's host answers as the
 *  module would: name → the function. The others round as their implementation does. */
export const EXACT_MATH = new Map([['math.floor', Math.floor], ['math.ceil', Math.ceil], ['math.trunc', Math.trunc], ['math.round', Math.round],
  ['math.abs', Math.abs], ['math.sign', Math.sign], ['math.sqrt', Math.sqrt], ['math.fround', Math.fround], ['math.min', Math.min], ['math.max', Math.max]])

/** Every op that writes its first operand: assignments plus ++/--. */
export const MUTATE_OPS = new Set([...ASSIGN_OPS, '++', '--'])
// A `try` and its handlers, the protected body the first operand: what a throw inside leaves, a handler reads.
export const TRY = new Set(['try', 'catch', 'finally'])

/** The operators whose value is one of their sides'. */
export const JOIN_OPS = new Set(['?:', '&&', '||', '??'])

/** The value a compound assignment / inc-dec effectively stores — synthesized
 *  so census value-analyses (isIntExpr, kind checks) see the real shape:
 *  `o.n++` → `['+', o.n, 1]` (self-referential, resolved by the censuses' own
 *  optimistic fixpoint). */
export function effectiveWriteValue(op, lhs, rhs) {
  if (op === '=') return rhs
  if (op === '++' || op === '--') return [op === '++' ? '+' : '-', lhs, [null, 1]]
  return [op.slice(0, -1), lhs, rhs]
}

/** The write of a place that is given a value where it has none: `p ?? (p = v)`, `p || (p = v)`, what prepare makes
 *  of `p ??= v` and `p ||= v` (prepare/conditionals.js). Null for any other node. */
export const lazyWrite = (n) => Array.isArray(n) && (n[0] === '??' || n[0] === '||') && Array.isArray(n[2]) && n[2][0] === '=' && nodeEqual(n[1], n[2][1]) ? n[2] : null

// === Comparison ===

export const RELATIONAL_OPS = new Set(['<', '<=', '>', '>='])
export const EQUALITY_OPS = new Set(['==', '!=', '===', '!=='])
/** A comparison with its sides changed over (`a < b` is `b > a`). */
export const FLIPPED = new Map([['<', '>'], ['<=', '>='], ['>', '<'], ['>=', '<='], ['==', '=='], ['!=', '!='], ['===', '==='], ['!==', '!==']])
/** The comparison that holds where one fails: of an order, where neither side is NaN. */
export const NEGATED = new Map([['<', '>='], ['<=', '>'], ['>', '<='], ['>=', '<'], ['==', '!='], ['!=', '=='], ['===', '!=='], ['!==', '===']])
/** Relational and equality operators: each always yields a boolean. */
export const COMPARE_OPS = new Set([...RELATIONAL_OPS, ...EQUALITY_OPS])

/** Detect whether `name` is written to (=, +=, ++, --, etc.) anywhere within `body`.
 *
 *  Emission-scoped memo: emit-time callers query this against the SAME enclosing
 *  body once per relevant declaration/reference — O(decls × |body|) unmemoized,
 *  which is what turned module-sized synthetic default functions (m86_math$default,
 *  24 closure registrations in one 175K-char body) into a 3.2 GB wasm-arena blowup
 *  (.work/evidence.md §emitFunc blowup). The emit driver brackets its stages with
 *  begin/endAssignedMemo — sound there because emission never mutates the source
 *  AST (post-analyze freeze). Outside that window (plan/analyze callers, which DO
 *  interleave AST mutation) the original always-fresh walk runs unchanged. */
let assignedMemo = null
export const beginAssignedMemo = () => { assignedMemo = new Map() }
export const endAssignedMemo = () => { assignedMemo = null }
// One-pass collection of every name written (=, +=, ++, --, …) anywhere in the
// subtree — the exact same tree contract as the walk below: a `let`/`const`
// declarator's own `=` binds rather than writes (only its initializer is
// scanned); mutation targets that aren't bare names contribute nothing
// themselves but their subexpressions are scanned.
export const collectAssignedNames = (body, out) => {
  if (!Array.isArray(body)) return out
  const op = body[0]
  if (op === 'let' || op === 'const') {
    for (let i = 1; i < body.length; i++) {
      const d = body[i]
      if (Array.isArray(d) && d[0] === '=' && d[2] != null) collectAssignedNames(d[2], out)
    }
    return out
  }
  if (MUTATE_OPS.has(op) && typeof body[1] === 'string') out.add(body[1])
  for (let i = 1; i < body.length; i++) collectAssignedNames(body[i], out)
  return out
}
export function isReassigned(body, name) {
  if (!Array.isArray(body)) return false
  if (assignedMemo) {
    let s = assignedMemo.get(body)
    if (!s) assignedMemo.set(body, s = collectAssignedNames(body, new Set()))
    return s.has(name)
  }
  const op = body[0]
  if (MUTATE_OPS.has(op) && body[1] === name) return true
  if (op === 'let' || op === 'const') {
    for (let i = 1; i < body.length; i++) {
      const d = body[i]
      if (Array.isArray(d) && d[0] === '=' && d[2] != null && isReassigned(d[2], name)) return true
    }
    return false
  }
  for (let i = 1; i < body.length; i++) if (isReassigned(body[i], name)) return true
  return false
}

/** The first reference, in EVALUATION order, of each name `n` declares without a value
 *  (`let x`): 'write' (an unconditional plain assignment reached before any read,
 *  definitely assigned) or 'read' (a read, a compound/inc write, which read first, or
 *  ANY reference inside conditionally-executed code: if/ternary/short-circuit arms, loop
 *  bodies and steps, try/catch regions, closures); a name never referenced is not there.
 *  Drives the uninit-`let` maybeNullish flag: only a first-ref 'write' proves
 *  the binding never reads its `undefined` init (`let s; while ((s = …) < K)`).
 *  One walk for all of them, a list and a map whatever the depth. */
export function firstRefs(n) {
  const met = new Map(), asked = new Set()
  walkAst(n, { enter: (m) => { if (m[0] === 'let' || m[0] === 'const') for (let i = 1; i < m.length; i++) if (typeof m[i] === 'string') asked.add(m[i]) } })
  if (!asked.size) return met
  // `trail`: the names met, in their order, and what an arm walked before its sibling found of each.
  const trail = [], found = [], passed = new Map()   // passed: a name the `let`s being walked have declared already → the `let`
  const note = (name, kind) => { if (asked.has(name) && !met.has(name) && !passed.has(name)) { met.set(name, kind); trail.push(name) } }
  const cond = (m) => {
    if (typeof m === 'string') note(m, 'read')
    else if (Array.isArray(m)) for (let i = 1; i < m.length; i++) cond(m[i])
  }
  const walk = (m) => {
    if (typeof m === 'string') { note(m, 'read'); return }
    if (!Array.isArray(m)) return
    const op = m[0]
    if (op === '=>' || op === 'catch' || op === 'finally') cond(m)   // an arrow's body runs at call time
    else if (op === '=' && typeof m[1] === 'string') { walk(m[2]); note(m[1], 'write') }   // rhs evaluates first
    else if (op === 'let' || op === 'const') {
      for (let k = 1; k < m.length; k++) if (typeof m[k] !== 'string') walk(m[k]); else if (!passed.has(m[k])) passed.set(m[k], m)   // the decl itself, not a read
      for (let k = 1; k < m.length; k++) if (typeof m[k] === 'string' && passed.get(m[k]) === m) passed.delete(m[k])
    } else if (op === 'if' || op === '?:') {
      walk(m[1])
      if (m.length === 4 && m[3] !== undefined) arms(m[2], m[3])
      else for (let k = 2; k < m.length; k++) cond(m[k])
    } else if (op === '&&' || op === '||' || op === '??' || op === 'while') { walk(m[1]); cond(m[2]) }   // a loop's cond evaluates ≥ once
    else if (op === 'for' && m.length === 5) { walk(m[1]); walk(m[2]); cond(m[3]); cond(m[4]) }   // init + first cond eval run once
    else for (let k = 1; k < m.length; k++) walk(m[k])
  }
  // A two-armed if/ternary where BOTH arms' first ref is an unconditional
  // write: the join is definitely-assigned (`let s; if (c) s = a; else
  // s = b`, the mandelbrot setView preamble shape)
  const arms = (a, b) => {
    const at = trail.length
    walk(a)
    const mid = trail.length
    for (let i = at; i < mid; i++) { found[i] = met.get(trail[i]); met.delete(trail[i]) }
    walk(b)
    for (let i = at; i < mid; i++) met.set(trail[i], found[i] === 'write' && met.get(trail[i]) === 'write' ? 'both' : 'one')
    let end = mid
    for (let i = mid; i < trail.length; i++) {
      const name = trail[i], kind = met.get(name)
      if (kind === 'both' || kind === 'one') continue   // the first arm's, on the trail already
      met.set(name, 'read'); trail[end++] = name
    }
    trail.length = end
    for (let i = at; i < mid; i++) met.set(trail[i], met.get(trail[i]) === 'both' ? 'write' : 'read')
  }
  walk(n)
  return met
}

// A deeply-constant array literal (every element a compile-time literal), safe to
// allocate once and share. At emit time an array literal is `['[', e0, e1, …]` (flat
// elements); an INDEX access is `['[]', base, idx]` (op `[]`) — NOT a literal.
export function isConstLiteral(node) {
  if (!Array.isArray(node)) return false
  const op = node[0]
  if (op == null) return true                                   // [null, n] / [,bool] / [null,null] primitive
  if (op === '[') { for (let i = 1; i < node.length; i++) if (!isConstLiteral(node[i])) return false; return true }
  return false
}

// Is `node` a pure reference-projection of a tainted name? (`t`, `t[i]`, `t.p`, chained) —
// a value that aliases into the shared literal, so it must be tracked too.
const isProjection = (node, tainted) => {
  if (typeof node === 'string') return tainted.has(node)
  return Array.isArray(node) && (node[0] === '[]' || node[0] === '.') && node.length === 3 && isProjection(node[1], tainted)
}
const baseIsTainted = (m, tainted) => isProjection(m, tainted)   // m is a [] / . access node

// Could a single shared allocation of `name` be observed to differ from per-iteration
// allocation within `body`? It can't iff `name` and every alias derived from it by pure
// reference-projection is only ever READ (as a `[]`/`.` base) — never written through,
// method-called, or escaped (bare value, call arg, return, comparison). Then hoisting the
// allocation out of a loop is sound. Conservative: any use it can't classify as a read
// bails out (returns true = "not hoistable").
export function constLiteralHoistable(body, name) {
  const decls = []
  ;(function collect(n) {
    if (!Array.isArray(n)) return
    if (n[0] === 'const' || n[0] === 'let')
      for (let i = 1; i < n.length; i++) { const d = n[i]; if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') decls.push(d) }
    for (let i = 1; i < n.length; i++) collect(n[i])
  })(body)
  const tainted = new Set([name])
  for (let changed = true; changed;) {
    changed = false
    for (const d of decls) if (!tainted.has(d[1]) && isProjection(d[2], tainted)) { tainted.add(d[1]); changed = true }
  }
  // unsafe use of any tainted name?
  return !(function bad(node) {
    if (typeof node === 'string') return tainted.has(node)                       // bare tainted value = escape
    if (!Array.isArray(node)) return false
    const op = node[0]
    // decl: the bound names are bindings, not uses — only the initializer values matter
    if (op === 'const' || op === 'let') {
      for (let i = 1; i < node.length; i++) { const d = node[i]; if (Array.isArray(d) && d[0] === '=') { if (bad(d[2])) return true } else if (bad(d)) return true }
      return false
    }
    // read of a tainted base (`t[i]` / `t.p`): base is fine, only the index expr can be unsafe
    if ((op === '[]' || op === '.') && node.length === 3 && typeof node[1] === 'string' && tainted.has(node[1]))
      return op === '[]' ? bad(node[2]) : false
    if (ASSIGN_OPS.has(op) && typeof node[1] === 'string' && tainted.has(node[1])) return true                                                       // reassign the binding
    if (ASSIGN_OPS.has(op) && Array.isArray(node[1]) && (node[1][0] === '[]' || node[1][0] === '.') && baseIsTainted(node[1], tainted)) return true   // write through
    if ((op === '++' || op === '--') && typeof node[1] === 'string' && tainted.has(node[1])) return true
    if (op === '()' && Array.isArray(node[1]) && node[1][0] === '.' && baseIsTainted(node[1], tainted)) return true                                   // method call
    for (let i = 1; i < node.length; i++) if (bad(node[i])) return true
    return false
  })(body)
}

/** Normalize a call's raw arg slot: null → [], comma-group → elems, else singleton. */
export function commaList(raw) {
  if (raw == null) return []
  return Array.isArray(raw) && raw[0] === ',' ? raw.slice(1) : [raw]
}

/** Args of a `['()', callee, raw]` node, or null when `node` is not a call. */
export function callArgs(node) {
  if (!Array.isArray(node) || node[0] !== '()') return null
  return commaList(node[2])
}

/** An argument list as a call node holds it, the inverse of commaList: none is null, one
 *  stands alone, several are a comma group. A sole argument that is itself a comma
 *  expression (`f((a, b))`, which prepare holds as a group of one) stays a group of one:
 *  bare, it reads as two arguments. */
export const argList = (args) => args.length === 0 ? null
  : args.length === 1 && !(Array.isArray(args[0]) && args[0][0] === ',') ? args[0] : [',', ...args]

/** The call of `callee` with an expression each for its arguments: how a pass or an emitter makes a call of what
 *  it was handed, which may itself be a comma expression. */
export const callNode = (callee, ...args) => ['()', callee, argList(args)]

/** Whether the comma group at the place `i` of `parent` is a call's arguments, a list each part of which is read.
 *  Anywhere else a comma group is an expression: its value is its last part's, and nobody reads the others'. */
export const isArgList = (parent, i) => parent[0] === '()' && i === 2

/** Whether the part `i` of `parent` is a statement of its own; any other part is an expression, or the name a statement gives. */
const STATEMENTS_FROM = new Map([[';', 1], ['{}', 1], ['if', 2], ['while', 2], ['label', 2], ['catch', 1], ['finally', 1]])
export const isStatementAt = (parent, i) => parent[0] === 'for' ? i !== 2 : parent[0] === 'do' ? i === 1 : i >= (STATEMENTS_FROM.get(parent[0]) ?? parent.length)

/** The expression that evaluates `parts` in turn and yields the last: grouped, as every sequence whose value is asked
 *  is from src/normalize.js on, so that a bare comma is a list wherever it stands. */
export const sequence = (...parts) => ['(', [',', ...parts]]

/** The arguments of a call site, held in one slot (a comma group for several). */
export const siteArgs = (node) => commaList(node[2])

export const isSpread = (a) => Array.isArray(a) && a[0] === '...'

/** A call's raw arguments with none after a spread: from the first spread on they are one array's elements
 *  (`f(u, ...xs, 3)` is `f(u, ...[...xs, 3])`), so every other argument stands at the place of its parameter. */
export function placedArgs(args) {
  const at = args.findIndex(isSpread)
  return at < 0 || at === args.length - 1 ? args : [...args.slice(0, at), ['...', ['[]', [',', ...args.slice(at)]]]]
}

/** Write a call site's arguments back. */
export function setCallArgs(node, args) { node[2] = argList(args) }

/** Unwrap handler/rest `args` when the sole element is a comma-group. */
function spreadArgs(args) {
  if (args.length === 1 && Array.isArray(args[0]) && args[0][0] === ',') return args[0].slice(1)
  return args
}

/** Statement list inside a block `{…}`; null when `body` is not a block. */
export function blockStmts(body) {
  if (!Array.isArray(body) || body[0] !== '{}') return null
  const inner = body[1]
  if (!Array.isArray(inner)) return inner == null ? [] : [inner]
  return inner[0] === ';' ? inner.slice(1) : [inner]
}

/** Flatten a block/seq/single-stmt body into a statement array. */
export function stmtList(body) {
  if (!Array.isArray(body)) return body == null ? [] : [body]
  if (body[0] === '{}') return stmtList(body[1])
  if (body[0] === ';') return body.slice(1)
  return [body]
}

/** Handler/rest args with comma unwrap and null drop (jzify/prepare). */
export function handlerArgs(args) {
  return spreadArgs(args).filter(a => a != null)
}

/** Early-exit walk. `pred` sees every array node (a boundary node included)
 *  before the boundary test; `stop(node)` prunes that node's children. */
const someNode = (node, pred, stop) => {
  if (!Array.isArray(node)) return false
  if (pred(node)) return true
  if (stop && stop(node)) return false
  for (let i = 1; i < node.length; i++) if (someNode(node[i], pred, stop)) return true
  return false
}

/** A parenthesized expression's own node: grouping preserves both a reference's identity and an expression's value. */
export const ungroup = (node) => { while (Array.isArray(node) && node[0] === '()' && node.length === 2) node = node[1]; return node }

const isArrowNode = node => node[0] === '=>'
/** A node that opens a function body: a declaration, an arrow, or a class. */
export const isFunctionNode = node => Array.isArray(node) && (node[0] === 'function' || node[0] === '=>' || node[0] === 'class')

/** Where a function's parameters stand in its node as the source spells it, its body behind them; 0 for any other node.
 *  An accessor is a function, `['get', key, params, body]`. What stands ahead of the parameters, an accessor's computed
 *  key, is the enclosing code's. */
export const paramsAt = (op) => op === '=>' ? 1 : op === 'function' || op === 'function*' || op === 'get' || op === 'set' ? 2 : 0
/** Where the body stands whose `var`s are its own: a function's, or a class's static block's, `['static', ['{}', …]]`
 *  (ECMA-262 EvaluateClassStaticBlockBody); 0 for any other node. */
export const bodyAt = (node) => paramsAt(node[0]) ? paramsAt(node[0]) + 1 : node[0] === 'static' && Array.isArray(node[1]) && node[1][0] === '{}' ? 1 : 0
/** Whether the code in it has a receiver of its own, an `arguments`, a `super`, a `new.target`: a function but an arrow, a class. */
export const ownsReceiver = (op) => op === 'class' || paramsAt(op) === 2
/** Such a node with `visit` over the enclosing code's part of it, an accessor's computed key; the node itself where it has none. */
export const overKey = (node, visit) => Array.isArray(node[1]) ? [node[0], visit(node[1]), ...node.slice(2)] : node

/** Options: `boundary(node)` names the nodes whose children are not searched;
 *  without it, `skipArrow` (default true) stops at `=>` bodies. */
export function some(node, pred, opts) {
  return someNode(node, pred, opts?.boundary ?? (opts?.skipArrow !== false ? isArrowNode : null))
}

/** Dual of {@link someNode}: false as soon as `pred` fails a node (a non-array
 *  node always passes — there's nothing left to check); `stop` prunes a passing
 *  node's children (it already stood in for them). */
const everyNode = (node, pred, stop) => {
  if (!Array.isArray(node)) return true
  if (!pred(node)) return false
  if (stop && stop(node)) return true
  for (let i = 1; i < node.length; i++) if (!everyNode(node[i], pred, stop)) return false
  return true
}

/** Dual of {@link some}: true iff `pred` holds for every array node reached.
 *  Same `opts` shape (`boundary`/`skipArrow`) and the same short-circuit-first
 *  contract: `pred` sees a boundary node itself before `boundary` prunes its
 *  children. */
export function every(node, pred, opts) {
  return everyNode(node, pred, opts?.boundary ?? (opts?.skipArrow !== false ? isArrowNode : null))
}

// The operators that evaluate their first operand alone on some path: an arm,
// a right side that may not run.
const FIRST_ALONE = new Set(['if', '?:', '&&', '||', '??', 'while'])
// Nothing in these runs on every path through the statement that holds them,
// or what runs there leaves the statement's list: a closure, a statement that
// leaves, a `do` (a `break` in its body completes it), a `try`, a label.
const NO_PATH = new Set(['str', '=>', 'return', 'throw', 'break', 'continue', 'do', 'catch', 'finally', 'label'])
/** Whether `pred` holds of a node that every run of `n` evaluates, unless it
 *  leaves the list that holds `n` first: the operands an operator always
 *  evaluates, a `for`'s head and test, never an arm, a loop body or a closure. */
export function onEveryPath(n, pred) {
  if (!Array.isArray(n) || n[0] == null || NO_PATH.has(n[0])) return false
  if (pred(n)) return true
  if (FIRST_ALONE.has(n[0])) return onEveryPath(n[1], pred)
  if (n[0] === 'for') return onEveryPath(n[1], pred) || onEveryPath(n[2], pred)
  for (let i = 1; i < n.length; i++) if (onEveryPath(n[i], pred)) return true
  return false
}

/** Options for {@link refsName} / {@link refsAny}. */
// skipArrow (default true): stop at `=>` boundaries — matches `some()`.
// skipStr: don't descend into `str` literal nodes.
// skipBindingPositions: on `.`/`?.` recurse only the receiver; on `:` only the value.

/** Shared option records: callers never allocate `{skipArrow:false}` in hot scans. */
export const REFS_THROUGH_ARROWS = { skipArrow: false }
/** Expression-position name refs: descends into `=>`, skips literal keys and `str`. */
export const REFS_IN_EXPR = { skipArrow: false, skipStr: true, skipBindingPositions: true }

/** True if bare identifier `name` appears anywhere in `node`. */
export function refsName(node, name, opts = {}) {
  const skipArrow = opts.skipArrow !== false
  if (typeof node === 'string') return node === name
  if (!Array.isArray(node)) return false
  const op = node[0]
  if (skipArrow && op === '=>') return false
  if (opts.skipStr && op === 'str') return false
  if (opts.skipBindingPositions) {
    if (op === '.' || op === '?.') return refsName(node[1], name, opts)
    if (op === ':') return refsName(node[2], name, opts)
  }
  for (let i = 1; i < node.length; i++) if (refsName(node[i], name, opts)) return true
  return false
}

/** True if any name in `names` (Set) appears in `node`. Same options as refsName. */
export function refsAny(node, names, opts = {}) {
  if (!names?.size) return false
  if (typeof node === 'string') return names.has(node)
  if (!Array.isArray(node)) return false
  const op = node[0]
  if (opts.skipArrow !== false && op === '=>') return false
  if (opts.skipStr && op === 'str') return false
  if (opts.skipBindingPositions) {
    if (op === '.' || op === '?.') return refsAny(node[1], names, opts)
    if (op === ':') return refsAny(node[2], names, opts)
  }
  for (let i = 1; i < node.length; i++) if (refsAny(node[i], names, opts)) return true
  return false
}

/** Calls `fn` with each name in `node` that {@link refsName} finds under REFS_IN_EXPR, once a place. */
export function eachRef(node, fn) {
  if (typeof node === 'string') return fn(node)
  if (!Array.isArray(node)) return
  const op = node[0]
  if (op === 'str') return
  if (op === '.' || op === '?.') return eachRef(node[1], fn)
  if (op === ':') return eachRef(node[2], fn)
  for (let i = 1; i < node.length; i++) eachRef(node[i], fn)
}

/** True if evaluating `node` may itself YIELD `name`'s own reference — narrower
 *  than `refsName`: only descends through value-forwarding positions (`?:`'s
 *  both arms, `&&`/`||`'s both operands, `,`'s last element) where the
 *  operand's identity passes through unchanged. A property/element read,
 *  arithmetic, or call CONSUMES `name` without forwarding it, so those don't
 *  count — deliberately not a general "does this reference appear" scanner.
 *  Used to detect aliasing/escape through a return or assignment RHS. */
export function carriesName(node, name) {
  if (node === name) return true
  if (!Array.isArray(node)) return false
  if (node[0] === '?:') return carriesName(node[2], name) || carriesName(node[3], name)
  if (node[0] === '&&' || node[0] === '||') return carriesName(node[1], name) || carriesName(node[2], name)
  if (node[0] === ',' || node[0] === '(') return carriesName(node[node.length - 1], name)
  return false
}

const CONTROL_TRANSFER = new Set(['return', 'throw', 'break', 'continue'])

/** Does `body` contain return/throw/break/continue (not inside nested `=>`)? */
export function hasControlTransfer(body) {
  if (!Array.isArray(body)) return false
  if (CONTROL_TRANSFER.has(body[0])) return true
  if (body[0] === '=>') return false
  for (let i = 1; i < body.length; i++) if (hasControlTransfer(body[i])) return true
  return false
}

/** Does `body` contain a `continue` that targets THIS loop? */
export function hasOwnContinue(body) {
  if (!Array.isArray(body)) return false
  const op = body[0]
  if (op === 'continue') return true
  if (op === 'for' || op === 'while') return false
  for (let i = 1; i < body.length; i++) if (hasOwnContinue(body[i])) return true
  return false
}

/** Does `body` contain `continue <label>` targeting the given label? Descends through nested
 *  loops (a labeled continue crosses loop boundaries) but not into closures. */
export function hasLabeledContinueTo(body, label) {
  if (!Array.isArray(body)) return false
  const op = body[0]
  if (op === 'continue' && body[1] === label) return true
  if (op === '=>') return false
  for (let i = 1; i < body.length; i++) if (hasLabeledContinueTo(body[i], label)) return true
  return false
}

export function hasOwnBreakOrContinue(body) {
  if (!Array.isArray(body)) return false
  const op = body[0]
  if (op === 'break' || op === 'continue') return true
  if (op === 'for' || op === 'while' || op === '=>') return false
  for (let i = 1; i < body.length; i++) if (hasOwnBreakOrContinue(body[i])) return true
  return false
}

// === Arrow param normalization ===


export function extractParams(rawParams) {
  let p = rawParams
  if (Array.isArray(p) && p[0] === '()') p = p[1]
  return p == null ? [] : Array.isArray(p) ? (p[0] === ',' ? p.slice(1) : [p]) : [p]
}

/** The closures `body` declares by a name of its own, their parameters plain names: name → { params, body }. */
export function localClosures(body) {
  const closures = new Map()
  walkAst(body, { enter: (n) => {
    if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) {
      const d = n[i], fn = Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && Array.isArray(d[2]) && d[2][0] === '=>' ? d[2] : null
      if (!fn || closures.has(d[1])) continue
      const params = extractParams(fn[1])
      if (params.every(p => typeof p === 'string')) closures.set(d[1], { params, body: fn[2] })
    }
  } })
  return closures
}

// Whether `fn` may read the array argument at `slot`. A literal arrow proves
// the negative by its parameter list; any other callee may read it. A fused
// pipeline cannot discard that receiver, nor may literal promotion change it
// into a typed array, when a callback can observe its identity or mutate it.
export function callbackReadsArray(fn, slot = 2) {
  if (!Array.isArray(fn) || fn[0] !== '=>') return true
  const params = extractParams(fn[1])
  if (params.some(p => p == null || Array.isArray(p) && p[0] === '...')) return true   // a rest parameter can hold it
  if (params.length <= slot) return false
  const p = params[slot]
  return typeof p !== 'string' || refsName(fn[2], p, REFS_IN_EXPR) ||
    params.some((param, i) => i !== slot && refsName(param, p, REFS_IN_EXPR))
}

export const PARAM_KIND = 0
export const PARAM_NAME = 1
export const PARAM_DEFAULT = 2
export const PARAM_PATTERN = 3

export function classifyParam(r) {
  if (Array.isArray(r) && r[0] === '...') return ['rest', r[1]]
  if (Array.isArray(r) && r[0] === '=') {
    if (typeof r[1] === 'string') return ['default', r[1], r[2]]
    return ['destruct-default', undefined, r[2], r[1]]
  }
  if (Array.isArray(r) && (r[0] === '[]' || r[0] === '{}')) return ['destruct', undefined, undefined, r]
  return ['plain', r]
}

/** The names one parameter or declaration pattern binds, into `out` (anything with `add`). */
export const collectParamName = (r, out) => {
  if (typeof r === 'string') { out.add(r); return }
  if (!Array.isArray(r)) return
  if (r[0] === '=' && typeof r[1] === 'string') { out.add(r[1]); return }
  if (r[0] === '...' && typeof r[1] === 'string') { out.add(r[1]); return }
  if (r[0] === ':') { collectParamName(r[2], out); return }
  if (r[0] === '...' && Array.isArray(r[1])) { collectParamName(r[1], out); return }
  if (r[0] === '=' && Array.isArray(r[1])) { collectParamName(r[1], out); return }
  if (r[0] === '[]' || r[0] === '{}' || r[0] === ',')
    for (let i = 1; i < r.length; i++) collectParamName(r[i], out)
}

export function collectParamNames(raw, out = new Set(), start = 0) {
  for (let i = start; i < raw.length; i++) collectParamName(raw[i], out)
  return out
}

/** Every name bound ANYWHERE inside `node` — an arrow PARAM or a nested
 *  `let`/`const`/`var` declaration TARGET — recursing through further-nested
 *  arrows too. Position-insensitive on purpose (a mid-body shadow counts for
 *  the WHOLE subtree): a shadow-detection helper for census walks that observe
 *  INTO a captured closure (compile/analyze.js's dictValueTypeOf/
 *  mapValueTypeOf, compile/program-facts.js's observeProgramSlots) — once a
 *  name comes back in this set, a write to that name anywhere in `node` might
 *  be through the LOCAL binding rather than the outer captured one, so the
 *  caller must not attribute it to the outer receiver. Over-bailing only
 *  forfeits a census fact, never unsound — same precedent as analyze.js's
 *  scanBindingUses CAPTURE rule (that file's doc comment, ~line 65). */
export function collectAllBoundNames(node, out = new Set()) {
  if (!Array.isArray(node)) return out
  const op = node[0]
  if (op === '=>') collectParamNames(extractParams(node[1]), out)
  else if (op === 'let' || op === 'const' || op === 'var') {
    for (let i = 1; i < node.length; i++) {
      const d = node[i]
      collectParamNames([Array.isArray(d) && d[0] === '=' ? d[1] : d], out)
    }
  }
  for (let i = 1; i < node.length; i++) collectAllBoundNames(node[i], out)
  return out
}

// === Return-path queries (narrowing) ===

const collectReturnExprs = (node, out) => {
  if (!Array.isArray(node)) return
  const op = node[0]
  if (op === '=>') return
  if (op === 'return') { if (node[1] != null) out.push(node[1]); return }
  for (let i = 1; i < node.length; i++) collectReturnExprs(node[i], out)
}

/** A literal's truth, or null. */
export const literalTruth = (n) => !Array.isArray(n) || n.length !== 2 ? null
  : n[0] == null || n[0] === 'bool' && typeof n[1] === 'number' || n[0] === 'str' && typeof n[1] === 'string' ? !!n[1] : null

/** Whether a `break` in `n` ends the statement `n` is the body of: the one labeled `label`, or, for null, a loop by a
 *  `break` without a label (a nested loop's and a `switch`'s are their own). */
export const breaksTo = (n, label) => {
  if (!Array.isArray(n)) return false
  const op = n[0]
  if (op === 'break') return n[1] == label
  if (op === '=>' || label === null && (op === 'for' || op === 'while' || op === 'do' || op === 'switch')) return false
  for (let i = 1; i < n.length; i++) if (breaksTo(n[i], label)) return true
  return false
}

/** Whether `n` never completes normally: it ends in a return, a throw, a `break` or a `continue`, or in a loop that
 *  neither a test nor a `break` ends (`for (;;) { … return c }`). A function's body that does never falls through. */
export const alwaysLeaves = (n) => {
  if (!Array.isArray(n)) return false
  const op = n[0]
  if (op === 'return' || op === 'throw' || op === 'break' || op === 'continue') return true
  if (op === '{}' || op === ';') return alwaysLeaves(n[n.length - 1])
  if (op === 'if') return n.length > 3 && alwaysLeaves(n[2]) && alwaysLeaves(n[3])
  if (op === 'catch') return alwaysLeaves(n[1]) && alwaysLeaves(n[3])
  if (op === 'finally') return alwaysLeaves(n[1]) || alwaysLeaves(n[2])
  if (op === 'label') return alwaysLeaves(n[2]) && !breaksTo(n[2], n[1])
  if (op === 'while') return literalTruth(n[1]) === true && !breaksTo(n[2], null)
  if (op === 'do') return literalTruth(n[2]) === true && !breaksTo(n[1], null)
  return op === 'for' && n.length === 5 && (n[2] == null || literalTruth(n[2]) === true) && !breaksTo(n[4], null)
}

export const hasBareReturn = (n) => {
  if (!Array.isArray(n)) return false
  if (n[0] === '=>') return false
  if (n[0] === 'return' && n[1] == null) return true
  return n.some(hasBareReturn)
}

/** The values an expression may answer, each handed to `visit`: a choice's arms, the last of a sequence. */
export const eachAnswer = (e, visit) => {
  if (!Array.isArray(e)) visit(e)
  else if (e[0] === '?:') { eachAnswer(e[2], visit); eachAnswer(e[3], visit) }
  else if (e[0] === ',' || e[0] === '(') eachAnswer(e[e.length - 1], visit)
  else visit(e)
}

export const returnExprs = (body) => {
  if (isBlockBody(body)) {
    const out = []
    collectReturnExprs(body, out)
    return out
  }
  return [body]
}

// === Clone / compare / module body / bare refs ===

/** Deep-clone an AST node (arrays only; primitives pass through), its own
 *  marks (`loc`, a pass's tags) with it. */
export function cloneNode(node) {
  if (!Array.isArray(node)) return node
  const out = node.map(cloneNode)
  for (const k in node) if (!(k in out)) out[k] = node[k]
  // (the compiler compiled by itself lists no named property of an array: a position and its marks go by name)
  return copyLoc(node, out)
}

// A node is one node where every leaf is the same value (Object.is: NaN is NaN, -0 is
// not 0, null is not undefined, 1 is not '1', 1n is not 1) and every array has the
// same length. A literal's head, a hole or null, marks the literal either way. JSON
// text writes NaN, the infinities, null and undefined all as `null` and -0 as `0`, and
// throws at a BigInt: compare and key nodes here, never by their JSON text
// (test/node-keys.js holds every JSON.stringify of the compiler to a reason).
/** Whether two nodes are one node. */
export function nodeEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return Object.is(a, b)
  if (a === b) return true
  if (a.length !== b.length) return false
  if (a[0] == null ? b[0] != null : !nodeEqual(a[0], b[0])) return false
  for (let i = 1; i < a.length; i++) if (!nodeEqual(a[i], b[i])) return false
  return true
}

/** A node's text, one text to one node (as nodeEqual tells them): its JSON text where
 *  that is (no leaf JSON writes as another's), else a text of the same form writing
 *  such a leaf as itself (`NaN`, `-Infinity`, `-0`, `undefined`, `5n`). */
export function nodeKey(n) {
  return plainNode(n) ? JSON.stringify(n) : nodeText(n)
}
// (a leaf JSON writes as no other: a string, a boolean, null, a finite number but -0)
const plainLeaf = (v) => typeof v === 'string' || typeof v === 'boolean' || v === null ||
  typeof v === 'number' && Number.isFinite(v) && (v !== 0 || 1 / v > 0)
function plainNode(n) {
  if (!Array.isArray(n)) return plainLeaf(n)
  for (let i = 0; i < n.length; i++) {
    const c = n[i]
    if (Array.isArray(c) ? !plainNode(c) : !(plainLeaf(c) || i === 0 && c === undefined)) return false
  }
  return true
}
function nodeText(n) {
  if (!Array.isArray(n)) {
    if (typeof n === 'string') return JSON.stringify(n)
    if (typeof n === 'number') return n === 0 && 1 / n < 0 ? '-0' : String(n)
    if (typeof n === 'bigint') return n + 'n'
    if (n === undefined || n === null || typeof n === 'boolean') return String(n)
    // (an object, a function, a symbol: no text is that leaf's alone, and no node holds one)
    throw new Error('nodeKey: a leaf that has no text of its own (' + typeof n + ')')
  }
  let s = '['
  for (let i = 0; i < n.length; i++) s += (i ? ',' : '') + (i === 0 && n[0] == null ? 'null' : nodeText(n[i]))
  return s + ']'
}
/** An IR constant's text by its value (`(i32.const 2)` and `(i32.const '2')` one): its
 *  instruction and every immediate, a vector's lanes all, -0 as -0. */
export const constText = (n) => n.map(v => typeof v === 'number' && v === 0 && 1 / v < 0 ? '-0' : v).join(' ')

/** Property entries of an object-literal AST node (`['{}', …]`). */
export function descriptorProps(node) {
  if (!Array.isArray(node) || node[0] !== '{}') return null
  const body = node[1]
  if (body == null) return []
  if (Array.isArray(body) && body[0] === ',') return body.slice(1)
  return [body]
}

/** Comma-unwrapped entries from an object-literal constructor arg list. */
export function objectLiteralEntries(args) {
  const raw = args.length === 1 && Array.isArray(args[0]) && args[0][0] === ',' ? args[0].slice(1) : args
  return raw.filter(p => p != null)
}

/** String literal node → string, or null. */
export function literalString(node) {
  return Array.isArray(node) && node[0] == null && typeof node[1] === 'string' ? node[1] : null
}

/** Number literal node (`1.5`, `-0`, a negated literal) → its value, or null. */
export function literalNumber(node) {
  if (typeof node === 'number') return node
  if (!Array.isArray(node) || node.length !== 2) return null
  if (node[0] == null) return typeof node[1] === 'number' ? node[1] : null
  if (node[0] !== 'u-') return null
  const v = literalNumber(node[1])
  return v == null ? null : -v
}

/** Zero numeric literal node. */
export function isZeroLiteral(node) {
  return Array.isArray(node) && node[0] == null && node[1] === 0
}

/** Top-level module statements; null when `ast` is not module-shaped. */
export function moduleStmts(ast) {
  if (!Array.isArray(ast)) return null
  return ast[0] === ';' ? ast.slice(1).filter(Boolean) : [ast]
}

/** The one binding a statement gives a value, `x = v` or a declaration of it: `[name, v]`, or null. */
export function bindingOf(stmt) {
  if (!Array.isArray(stmt)) return null
  if (stmt[0] === '=' && typeof stmt[1] === 'string') return [stmt[1], stmt[2]]
  if ((stmt[0] === 'let' || stmt[0] === 'const' || stmt[0] === 'var') && stmt.length === 2 &&
      Array.isArray(stmt[1]) && stmt[1][0] === '=' && typeof stmt[1][1] === 'string')
    return [stmt[1][1], stmt[1][2]]
  return null
}

/** Identifier refs in value positions (skip decl names, member keys, object keys). */
export function collectBareRefs(node, out) {
  if (typeof node === 'string') return void out.add(node)
  if (!Array.isArray(node)) return
  if (node[0] === 'let' || node[0] === 'const' || node[0] === 'var') {
    for (let i = 1; i < node.length; i++)
      if (Array.isArray(node[i]) && node[i][0] === '=') collectBareRefs(node[i][2], out)
  } else if ((node[0] === '.' || node[0] === '?.') && typeof node[2] === 'string') {
    collectBareRefs(node[1], out)
  } else if (node[0] === ':') {
    collectBareRefs(node[2], out)
  } else {
    for (let i = 1; i < node.length; i++) collectBareRefs(node[i], out)
  }
}

/** Deep walk: `pred` on every node including bare identifiers; descends into arrows. */
export function someDeep(node, pred) {
  if (pred(node)) return true
  if (!Array.isArray(node)) return false
  for (let i = 1; i < node.length; i++) if (someDeep(node[i], pred)) return true
  return false
}

/** What is left of a budget of `left` nodes past `node`'s own, negative where it has more; no more
 *  than the budget is walked, however large the node. */
export function nodesWithin(node, left) {
  if (Array.isArray(node)) for (let i = 1; i < node.length && left > 0; i++) left = nodesWithin(node[i], left)
  return left - 1
}


/** Accessor slot suffixes: jzify lowers `get x()`/`set x(v)` to the methods
 *  `x__get`/`x__set` on the instance; the emitter dispatches `o.x` reads and
 *  `o.x = v` writes through them on OBJECT/unknown receivers. */
export const ACCESSOR_GET = '__get', ACCESSOR_SET = '__set'

/** Whether a slot holds an accessor's function: what `o.x` answers is what the function answers, never the slot. */
export const isAccessorSlot = (name) => typeof name === 'string' && (name.endsWith(ACCESSOR_GET) || name.endsWith(ACCESSOR_SET))

/** Kinds of an enumerated property: a data slot, an accessor read through its
 *  getter, an accessor with a setter alone (it reads undefined). */
export const ENUM_DATA = 0, ENUM_GET = 1, ENUM_SET = 2

/** The accessor a slot carries, `x__get` or `x__set` of a name in
 *  `accessors`: its name and whether it is the getter. Null for data. */
export const accessorOf = (name, accessors) => {
  if (typeof name !== 'string') return null
  const get = name.endsWith(ACCESSOR_GET)
  if (!get && !name.endsWith(ACCESSOR_SET)) return null
  const base = name.slice(0, -(get ? ACCESSOR_GET : ACCESSOR_SET).length)
  return accessors.has(base) ? { base, get } : null
}

/** The view enumeration takes of a layout, `accessors` the names object
 *  literals define accessors for (ctx.transform.literalAccessorNames). Such an
 *  accessor lowers to the slots `x__get` and `x__set` (jzify/classes.js); an
 *  enumeration, a spread or a computed key sees the one property `x`. A later
 *  definition of a key replaces an earlier one in place, so the view is the
 *  literal's definitions in order, index keys first: `{ key, slot, kind, set }`,
 *  `slot` the data slot or the accessor's (the getter's where it has one),
 *  `set` the setter's slot or -1. `hidden` names the slots the layout owns but
 *  does not enumerate (an Error's `message` and `name`), which the view leaves
 *  out. Null for a layout with neither, whose slots are the view. */
export function layoutView(names, accessors, hidden) {
  const withAccessors = !!accessors?.size && !!names?.some(n => accessorOf(n, accessors))
  if (!withAccessors && !hidden?.size) return null
  const byKey = new Map()
  names.forEach((n, slot) => {
    if (hidden?.has(n)) return
    const a = withAccessors ? accessorOf(n, accessors) : null
    if (!a) return void byKey.set(n, { key: n, slot, kind: ENUM_DATA, set: -1 })
    const e = byKey.get(a.base), pair = e && e.kind !== ENUM_DATA ? e : null
    if (a.get) byKey.set(a.base, { key: a.base, slot, kind: ENUM_GET, set: pair ? pair.set : -1 })
    else byKey.set(a.base, pair?.kind === ENUM_GET ? { ...pair, set: slot } : { key: a.base, slot, kind: ENUM_SET, set: slot })
  })
  return canonicalKeyOrder([...byKey.keys()]).map(k => byKey.get(k))
}

/** How many groups a pattern captures: `(` and `(?<name>`, not in a class and not escaped. */
export const regexGroups = (pattern) => {
  let n = 0, within = false
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '\\') i++
    else if (within) within = c !== ']'
    else if (c === '[') within = true
    else if (c === '(' && (pattern[i + 1] !== '?' || pattern[i + 2] === '<' && pattern[i + 3] !== '=' && pattern[i + 3] !== '!')) n++
  }
  return n
}

/** The properties of an object literal's node. Two or more arrive under one comma, `['{}', [',', p1, p2, …]]`. */
export const literalProps = (node) =>
  node.length === 2 && Array.isArray(node[1]) && node[1][0] === ',' ? node[1].slice(1) : node.slice(1)
