/**
 * The program's words: the parameters, the results and the module's variables no read takes as a
 * number (compile/number-reads.js), each an i32 whatever is given to it, the conversion made once, at
 * the argument, the return or the store (emit/dispatch.js coerceArg, emit/statements.js emitResult,
 * ir/vars.js writeVar). The call-site lattice (narrow/index.js) proves a parameter an i32 from what
 * every site passes, and lets every read see the number; this proves it from its reads, so a site
 * that passes a fraction, a sum past 2^31 or an element that may be missing takes nothing from it.
 *
 * Asked once, ahead of the lattice, which reads the carriers it leaves. `word` marks the parameter
 * (and the signature, for its result): what is given to one is read by its word alone, in its turn.
 *
 * None where a reader or a giver is not the program's own: an export, a function held as a value, a
 * parameter with a default or of the rest. Nor of a kind that may be more than a number, a Boolean,
 * null or undefined: a string and an object convert by rules of their own, once a read.
 *
 * @module compile/narrow/words
 */
import { ctx } from '../../ctx.js'
import { alwaysReturns, hasBareReturn, isBlockBody } from '../../ast.js'
import { VAL } from '../../reps.js'
import { K, TAGS, bitOf } from '../../summary/kind.js'
import { isExported } from '../func-exports.js'
import { resultName, HELD_WORD, HELD_EXACT } from '../number-reads.js'
import { holdWord, holdMissing, moduleNumbers, programNumberReads } from '../plan/scope.js'

const NUMBER = bitOf(K.NUMBER), BOOL = bitOf(K.BOOL), MISSING = bitOf(K.ABSENT) | bitOf(K.NULLISH)

/** The slots the program alone fills and reads: `params`, a function's name to the names of its parameters,
 *  null for one that is not; `results`, to the name its result goes by. */
export function programSlots(callSites, addressTaken) {
  const params = new Map(), results = new Map()
  // (a site no node of the program calls at: its arguments and its reader are the runtime's)
  const beyond = new Set()
  for (const cs of callSites) if (cs.synthetic) beyond.add(cs.callee)
  for (const func of ctx.funcs.list) {
    if (!func.body || func.raw || isExported(func) || addressTaken.has(func.name) || beyond.has(func.name)) continue
    const { sig } = func, view = ctx.summary.at(sig), rest = func.rest ? sig.params.length - 1 : -1
    params.set(func.name, sig.params.map((p, k) => {
      if (k === rest || p.type !== 'f64' || p.ptrKind != null || func.defaults?.[p.name] != null) return null
      const tags = view.paramKindOf(p.name) & TAGS
      if ((tags & ~(NUMBER | BOOL | MISSING)) !== 0) return null
      return p.name
    }))
    if (sig.results.length !== 1 || sig.results[0] !== 'f64' || sig.ptrKind != null) continue
    if (isBlockBody(func.body) && (!alwaysReturns(func.body) || hasBareReturn(func.body))) continue
    const tags = ctx.summary.resultOf(func.name) & TAGS
    if ((tags & ~(NUMBER | MISSING)) !== 0) continue
    results.set(func.name, resultName(func.name))
  }
  return { params, results }
}

export function narrowWords(ast, callSites, addressTaken) {
  const { params, results } = programSlots(callSites, addressTaken)
  const reads = programNumberReads(ast, params, results), { numbers, missing, stored, levelOf } = reads
  const isWord = (name) => !numbers.has(name) && !missing.has(name)
  const word = (name) => stored.has(name) ? HELD_EXACT : HELD_WORD
  // An integer or undefined, of which the reads take the word and, in a sum, whether it is there: the
  // module stage holds one so in the functions on both sides of the call (optimize/missing-words.js).
  const perhaps = (name, kind) => !numbers.has(name) && missing.has(name) && (kind & TAGS & ~(NUMBER | bitOf(K.ABSENT))) === 0
  for (const func of ctx.funcs.list) {
    const names = params.get(func.name)
    if (!names) continue
    const { sig } = func, view = ctx.summary.at(sig)
    // (a parameter no call the summary reaches is given has no kind to convert)
    names.forEach((name, k) => {
      if (name === null || (view.paramKindOf(name) & NUMBER) === 0) return
      if (isWord(name)) { sig.params[k].type = 'i32'; sig.params[k].word = word(name) }
      else {
        sig.params[k].holds = levelOf(name)
        sig.params[k].mayMiss = perhaps(name, view.paramKindOf(name))
      }
    })
    sig.mayMiss = results.has(func.name) && perhaps(resultName(func.name), ctx.summary.resultOf(func.name))
    if (!results.has(func.name) || !isWord(resultName(func.name)) || (ctx.summary.resultOf(func.name) & NUMBER) === 0) continue
    sig.results = ['i32']
    sig.word = word(resultName(func.name))
    func.valResult = VAL.NUMBER
    func.valResultMayBeUndefined = false
  }
  const own = moduleNumbers()
  for (const name of own.candidates) if (isWord(name)) holdWord(name, stored)
  holdMissing(own.missing, reads)
}
