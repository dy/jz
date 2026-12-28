import { ctorFromElemAux } from '../layout.js'
import { VAL } from './reps.js'
import {
  TYPED_SOURCE_NAME, TYPED_SOURCE_CALL, TYPED_SOURCE_FIELD, TYPED_SOURCE_INDEX, TYPED_SOURCE_OWN,
  typedStorageCtor, typedStorageFact,
} from './typed-provenance.js'

/**
 * Analysis-time adapter for typedStorageCtor.
 *
 * The expression grammar stays in typed-provenance.js. This adapter only
 * supplies compiler fact channels in one documented priority order. Callers
 * that run inside a fixpoint can prepend explicit maps and disable ambient
 * names; emitters consume TypedStoragePlan instead.
 */
const EMPTY_OPTIONS = {}
const EMPTY_MAPS = []

/** The program summary's constructor for an expression the fact channels
 *  leave open: a binding bound through a builtin (`__iter_arr(typed)`), a
 *  call through a closure, a receiver expression. The summary is the kind
 *  authority `valTypeOf` answers from, so a kind site and the storage
 *  lowering that must agree with it both end here. */
export const summaryTypedCtor = (ctx, expr) => ctx.summary?.at(ctx.func.current).typedCtorOfExpr(expr) ?? null

/** The name `method` where some typed array may hold a member of its own under it, else null. */
export const ownTypedMember = (summary, method) => summary?.memberMayBeOwnOn(method, VAL.TYPED) === true ? method : null

/** A name's typed constructor from the ambient fact channels, in priority order:
 *  the transient overlay (unless `overlay` is false), the function's typed-element
 *  map, its local rep, then — for a name of the module — the module global's, which
 *  every write of the name agrees on. */
export function typedStorageNameCtor(ctx, name, localNames, overlay = true) {
  if (overlay && ctx.func?.localTypedElemsOverlay?.has?.(name)) return ctx.func.localTypedElemsOverlay.get(name) ?? null
  if (ctx.func?.typedElem?.has?.(name)) return ctx.func.typedElem.get(name) ?? null
  const localRep = ctx.func?.localReps?.get?.(name)
  if (localRep?.typedCtor) return localRep.typedCtor
  const isLocal = localNames?.has?.(name) || ctx.func?.locals?.has?.(name) ||
    ctx.func?.current?.params?.some?.(p => p?.name === name)
  return isLocal ? null : ctx.scope?.globalTypedElem?.get?.(name) ?? null
}

export function typedStorageFactFromName(ctx, expr, resolveName) {
  const resolve = (kind, a, b) => {
    if (kind === TYPED_SOURCE_NAME) return resolveName(a) ?? null
    if (kind === TYPED_SOURCE_OWN) return ownTypedMember(ctx.summary, a)
    if (kind === TYPED_SOURCE_CALL) {
      const f = typeof a === 'string' ? ctx.funcs?.map?.get?.(a) : null
      return f?.sig?.ptrKind === VAL.TYPED && f.sig.ptrAux != null
        ? ctorFromElemAux(f.sig.ptrAux) : null
    }
    if (kind === TYPED_SOURCE_FIELD && typeof a === 'string' && typeof b === 'string')
      return ctx.schema?.slotTypedCtorAt?.(a, b) ?? null
    if (kind === TYPED_SOURCE_INDEX && typeof a === 'string') {
      const local = ctx.func?.localReps?.get?.(a)
      if (local?.arrayElemTypedCtor) return local.arrayElemTypedCtor
      const isLocal = ctx.func?.locals?.has?.(a) || ctx.func?.current?.params?.some?.(p => p?.name === a)
      if (!isLocal) return ctx.scope?.globalReps?.get?.(a)?.arrayElemTypedCtor ?? null
    }
    return null
  }
  return typedStorageFact(expr, resolve)
}

export function typedStorageCtorFromContext(ctx, expr, options) {
  options ||= EMPTY_OPTIONS
  const maps = options.nameMaps || EMPTY_MAPS
  const ambientNames = options.ambientNames !== false

  // One source dispatcher, rather than four closures + a `{name,call,field,index}`
  // record per query. These queries are hot in self-hosted analysis and every
  // short-lived closure/record otherwise carries a HASH sidecar.
  const resolve = (kind, a, b) => {
    if (kind === TYPED_SOURCE_NAME) {
      if (options.resolveName) return options.resolveName(a) ?? null
      for (const map of maps) if (map?.has?.(a)) return map.get(a) ?? null
      if (!ambientNames) return null
      return typedStorageNameCtor(ctx, a, options.localNames, options.transientNames !== false)
    }
    if (kind === TYPED_SOURCE_OWN) return ownTypedMember(ctx.summary, a)
    if (kind === TYPED_SOURCE_CALL) {
      if (options.calls === false || typeof a !== 'string') return null
      const f = ctx.funcs?.map?.get?.(a)
      return f?.sig?.ptrKind === VAL.TYPED && f.sig.ptrAux != null
        ? ctorFromElemAux(f.sig.ptrAux) : null
    }
    if (kind === TYPED_SOURCE_FIELD) {
      if (options.fields === false || typeof a !== 'string' || typeof b !== 'string') return null
      const sid = options.fieldSids?.get?.(a)
      if (sid != null && ctx.schema?.slotTypedCtorBySid)
        return ctx.schema.slotTypedCtorBySid(sid, b) ?? null
      return ctx.schema?.slotTypedCtorAt?.(a, b) ?? null
    }
    if (kind === TYPED_SOURCE_INDEX) {
      if (options.indices === false || typeof a !== 'string') return null
      for (const map of options.arrayElemMaps || EMPTY_MAPS)
        if (map?.has?.(a)) return map.get(a) ?? null
      if (!ambientNames) return null
      const local = ctx.func?.localReps?.get?.(a)
      if (local?.arrayElemTypedCtor) return local.arrayElemTypedCtor
      const isLocal = options.localNames?.has?.(a) || ctx.func?.locals?.has?.(a) ||
        ctx.func?.current?.params?.some?.(p => p?.name === a)
      if (!isLocal) return ctx.scope?.globalReps?.get?.(a)?.arrayElemTypedCtor ?? null
    }
    return null
  }

  return options.detailed
    ? typedStorageFact(expr, resolve)
    : typedStorageCtor(expr, resolve)
}
