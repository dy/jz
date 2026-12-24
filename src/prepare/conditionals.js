/**
 * What JavaScript evaluates under a test it spells as something else, spelled as the test: an optional
 * chain `o?.a.m(x)` is `o == null ? undefined : o.a.m(x)` (ECMA-262 13.3.9.1), a logical assignment
 * `t ||= v` is `t || (t = v)` (13.15.2). Nothing after prepare knows the two forms: what a key, an argument
 * or a value past the test does stands in an arm, where every analysis looks for what may not run.
 *
 * What both sides of the test evaluate is evaluated once: a base, a receiver or a key that is more than a
 * name or a literal is held in a local of its own ahead of the test. So is what runs code in a step's
 * reference (`t[next()]++`), which stands in the tree twice, read and stored. A key that may be an object is
 * held as the property it names: `['__key', key, missing]` converts it once, after the TypeError of a receiver
 * that is `missing` (ECMA-262 6.2.5.5, 7.1.19). Whether a value has a builtin's method (`t.slice?.(x)`), of
 * which jz makes no function value, is the test's to answer (compile/emit/method-presence.js).
 *
 * @module prepare/conditionals
 */
import { T, argList, cloneNode, commaList, some } from '../ast.js'
import { PTR, holds } from '../ctx.js'
import { HELD_METHOD, HOST_FIELD } from '../function.js'
import { BOOL_OPS, NUMBER_OPS } from '../summary/kind.js'
import { freshPrepareId } from './state.js'

const PLAIN = new Map([['?.', '.'], ['?.[]', '[]'], ['?.()', '()']])
// What answers a primitive whatever its operands are: a key that needs no conversion.
const PRIMITIVE = new Set([...NUMBER_OPS, ...BOOL_OPS, '+', 'typeof', 'void', '`'])
const isMember = (n) => Array.isArray(n) && (n[0] === '.' || n[0] === '[]' && n.length === 3)
const isLink = (n) => isMember(n) || Array.isArray(n) && (PLAIN.has(n[0]) || n[0] === '()' && n.length > 2)
const ungroup = (n) => { while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]; return n }
const missing = (e) => ['==', e, [null, null]]
/** The local that holds an expression, evaluated ahead (`held`). */
const local = (e, held, name = `${T}d`) => { const t = name + freshPrepareId(); holds(t, e); held.push(['=', t, e]); return t }
/** An expression, or the local that holds it: a name and a literal stand as they are, unless `any` is to be held. */
const hold = (e, held, any = false) => !any && (!Array.isArray(e) || e[0] == null || e[0] === 'this') ? e : local(e, held)
/** A store's receiver held, a field's with the object it is read off, which may be the host's. */
const holdStored = (e, held, any) => {
  const r = ungroup(e)
  return isMember(r) && r[0] === '.' ? local(['.', hold(r[1], held, any), r[2]], held, HOST_FIELD) : hold(e, held, any)
}
const holdKey = (k, recv, held) => Array.isArray(k) && (k[0] == null || PRIMITIVE.has(k[0])) ? hold(k, held) : local(['__key', k, missing(recv)], held)
/** A member whose receiver and key are held, as many copies as it is evaluated times. `name`: the constant its key
 *  is, null for none. The receiver of an accessor (`runs`), or ahead of a key that runs code, is held whatever it is:
 *  either may write the name. */
const placeOf = (m, name, runs, held, receiver = hold) => {
  const r = receiver(m[1], held, runs), k = name === null ? holdKey(m[2], r, held) : m[2]
  return () => [m[0], r, k]
}
/** The arguments of a call written out twice, one of the two run. A chain in them, which would double at each depth, is
 *  evaluated ahead of both, a spread to an array of its own. */
const written = (args, held) => !some(args, (n) => n[0] === '?.()', { skipArrow: false }) ? args
  : argList(commaList(args).map((a) => Array.isArray(a) && a[0] === '...' ? ['...', local(['[]', a], held)] : hold(a, held)))

/** An optional chain at the innermost link that may cut it: `held`, what is evaluated ahead of the test, `cut`,
 *  the test, true where the chain is cut, and `rest`, the chain past the link, its outer links as they are.
 *  `cut` is undefined where nothing cuts it. `there(base, link)`: a base that is never missing (a namespace,
 *  a function of the module); `keyOf(member)`: the name it reads, null where the key is no constant; `builtin(name)`:
 *  whether a builtin has a method of the name; `accessor(name)`: whether the program gives a member of the name
 *  a getter, which a call runs once; `runsCode(e)`: whether an expression runs code; `host(recv)`: whether a receiver
 *  may be an object of the host's. */
export function chainParts(node, { there, keyOf, builtin, accessor, runsCode, host }) {
  const links = []
  // (`(a?.b)?.c` is `a?.b?.c`: where the group is cut, so is the link that tests it)
  let root = node
  while (isLink(root)) { links.push(root); root = PLAIN.has(root[0]) ? ungroup(root[1]) : root[1] }
  const past = (base, i) => { for (; i >= 0; i--) base = [links[i][0], base, ...links[i].slice(2)]; return base }
  let at = links.length - 1, base = root
  for (; at >= 0; at--) {
    const op = PLAIN.get(links[at][0])
    if (op !== undefined && !there(base, links[at])) break
    base = [op ?? links[at][0], base, ...links[at].slice(2)]
  }
  const held = []
  if (at < 0) return { held, cut: undefined, rest: base }
  const link = links[at], op = PLAIN.get(link[0])
  if (op !== '()' || !isMember(base)) {
    const b = hold(base, held)
    return { held, cut: missing(b), rest: past([op, b, ...link.slice(2)], at - 1) }
  }
  const name = keyOf(base), runs = name !== null && accessor(name)
  const member = placeOf(base, name, runs || name === null && runsCode(base[2]), held), recv = member()[1]
  const call = (fn, args) => ['()', ['.', fn, 'call'], [',', recv, ...commaList(args)]]
  if (runs && !builtin(name)) { const fn = local(member(), held, HELD_METHOD); return { held, cut: missing(fn), rest: past(call(fn, link[2]), at - 1) } }
  // An object whose member a getter may answer, the program's own of the name or the host's, has it read once and
  // called by what it held; any other receiver's is called by its name, which asks nothing of a function value.
  const tags = [...(runs ? [PTR.OBJECT] : []), ...(host(recv) ? [PTR.EXTERNAL] : [])]
  if (!tags.length) return { held, cut: missing(member()), rest: past(['()', member(), link[2]], at - 1) }
  const read = () => tags.map((t) => ['__ptr_is', recv, [null, t]]).reduce((a, b) => ['||', a, b])
  const fn = HELD_METHOD + freshPrepareId(), first = [], args = written(link[2], first)
  held.push(fn)
  const split = ['?', read(), call(fn, args), ['()', member(), cloneNode(args)]]
  return { held, cut: ['?', read(), missing(['=', fn, member()]), missing(member())], rest: past(first.length ? [',', ['let', ...first], split] : split, at - 1) }
}

/** A step's target: `held`, what of its reference runs code, a receiver ahead of such a key with it; and `target`, the
 *  reference over what is held. No pass that moves a call out of its statement finds two of one. */
export function steppedTarget(target, { runsCode }) {
  const held = [], t = ungroup(target)
  if (!isMember(t)) return { held, target }
  const late = t[0] === '[]' && runsCode(t[2]), recv = late || runsCode(t[1]) ? holdStored(t[1], held, late) : t[1]
  return { held, target: [t[0], recv, late ? hold(t[2], held) : t[2]] }
}

/** A logical assignment's parts: `held`, what is evaluated ahead of the test, and `join`, `place op (place = value)`. */
export function logicalAssign(op, target, value, { keyOf, accessor, runsCode }) {
  const held = [], t = ungroup(target)
  if (!isMember(t)) return { held, join: [op.slice(0, -1), t, ['=', t, value]] }
  const name = keyOf(t), place = placeOf(t, name, name !== null ? accessor(name) : runsCode(t[2]), held, holdStored)
  return { held, join: [op.slice(0, -1), place(), ['=', place(), value]] }
}

