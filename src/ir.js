/**
 * Pure IR construction helpers for WAT-as-array output — barrel module.
 *
 * The implementation lives in src/ir/*.js, split by family (see
 * .work/archive/ir-split.md for the full family map and dependency-order
 * rationale); this file re-exports the same public names every one of its
 * ~76 importers across src/, module/, and test/ already depends on, so no
 * call site needs to change.
 *
 * # Stage contract
 *   IN:  bare primitives (strings, numbers, AST nodes), ctx reads for locals/globals/schema
 *   OUT: tagged IR nodes (arrays with `.type` property)
 *   NO-EMIT: nothing here calls `emit()` — these are leaf constructors. Helpers that
 *        recurse into AST nodes (toBool, materializeMulti, emitDecl, buildArrayWithSpreads,
 *        emitTypeofCmp) live in emit.js because they invoke the dispatch table.
 *
 * # Families (src/ir/*.js)
 *   - tag.js       — result-type tagging (`typed`), the one universal primitive
 *   - locals.js    — temp-local factories + the block scaffolds built around them
 *   - pointers.js  — NaN-box pointer construction/extraction + pointer-tag dispatch
 *   - classify.js  — WASM-op constants + literal/purity classification of IR nodes
 *   - control.js   — whole-IR-tree structural utilities + control-flow/tail-call helpers
 *   - numeric.js   — f64/i32/i64 coercions + int-narrowing range analysis
 *   - bigint.js    — BigInt carrier box/unbox (the phase-C representation campaign's
 *                    pairing family — .work/archive/phase-c-unification.md)
 *   - vars.js      — variable storage abstraction (boxed/global/local dispatch)
 *   - arrays.js    — array-layout IR (slot/elem loads, allocPtr, staticArrayPtr, arrayLoop)
 *   - sentinels.js — NaN-boxed sentinels, boxed-boolean carriers, truthiness testing
 *   - coerce.js    — ToNumber/ToString/ToPrimitive coercion
 *
 * @module ir
 */

export { I32_MIN, I32_MAX, isLiteralStr, isFuncRef } from './ast.js'

export { typed, uncanonIR } from './ir/tag.js'
export { freshId, temp, tempI32, tempI64, block64, withTemp } from './ir/locals.js'
export { mkPtrIR, ptrOffsetIR, fwdOffsetIR, lenWord, capWord, storeLen, valKindToPtr, extractF64Bits, ptrTypeEq, boxedPtrTypeEq, dispatchByPtrType } from './ir/pointers.js'
export { MAX_CLOSURE_ARITY, MEM_OPS, WASM_OPS, BOXED_MUTATORS, isLit, litVal, isPureIR, hasExpensiveOp, dataDependentFlag, isNumericIR, resolveValType, emitNum } from './ir/classify.js'
export { callWithArgs, multiCount, loopTop, flat, findBodyStart, shareFacts, leavesTo, leftLabels, localsWritten, writtenLocals, verifyFn, buildRefcount, nextLocalId, tcoTailRewrite, reconstructArgsWithSpreads } from './ir/control.js'
export { keyIndex, int32Bits, exactWord, asF64, asI32, asI32Sat, asPtrOffset, asParamType, maskBound, f64Range, toI32, toInt32, i32Narrowed, i32Word, asI64, fromI64, f64rem } from './ir/numeric.js'
export { boxBigInt, rawBigInt, deferBigintBox, ownBigintBox, materializeDeferredBigint, sameFacts, factsOf, passedOn, behind, taggedBigint, unboxBigInt, applyBigintRepresentationAction, applyBindingWriteAction, maybeUnboxBigInt, isBigIntBox, holdsBits, mintsBigint, isSchemaSlotBigintPossible, isPlanTaggedBigint, isPlanRawBigint, isPresentBigint, isTaggedElemRead, isTaggedRead, readI64MayUnbox, readI64 } from './ir/bigint.js'
export { flatSlotNumber, flatSlotOf, flatSlotRaw } from './compile/flat-slots.js'
export { usesDynProps, needsDynShadow, isBoundName, isGlobal, isConst, boxedAddr, dollar, clearDollar, readVar, writeVar, bindingCarrierIR, capturedCellSave, cellSnap } from './ir/vars.js'
export { slotAddr, elemLoad, elemStore, walk, arrayLoop, allocPtr, staticArrayPtr, arrayValue } from './ir/arrays.js'
export { NULL_NAN, UNDEF_NAN, TOMB_NAN, FALSE_NAN, TRUE_NAN, NULL_WAT, UNDEF_WAT, FALSE_IR, TRUE_IR, nullExpr, undefExpr, boolBoxIR, nullableBoolBoxIR, bigintStrict, bigintEraseErr, carrierF64, carrierF64Narrow, unboxBoolIR, isNullish, isUndef, isNull, materializeErrorIR, throwErrorIR, throwCodeIR, throwTypeErrorIR, isBoolAtom, valueTruthyIR, truthyIR, numberNanIR, isNumberIR, canonicalNumberIR, numberOfCanonIR, numberCarrierIR } from './ir/sentinels.js'
export { cloneIR, coerceNullishToNum, coerceAtomsToNum, mayYieldUndef, mayYieldUndefOf, mayMissValue, missToNaN, isErrorIR, objectToPrimitive, storedElement, toNumF64, TO_PRIMITIVE, toStrI64 } from './ir/coerce.js'
