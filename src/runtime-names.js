/**
 * The functions of jz's own modules (src/std) a pass knows by name: the pattern protocol's, which
 * plan/index-array-patterns.js reads by position over an array, the iterator helpers' and the async
 * runtime's, whose results the summary answers at their calls. Each is its whole name, with the prefix
 * prepare gives its module (`jz:iter` is `jz_iter$`, which no other module takes): a program's own
 * function called `__awaited` is not one.
 *
 * @module runtime-names
 */
export const IT_OPEN = 'jz_iter$__it_open', IT_STEP = 'jz_iter$__it_step', IT_SKIP = 'jz_iter$__it_skip',
  IT_REST = 'jz_iter$__it_rest', IT_CLOSE = 'jz_iter$__it_close'
/** The protocol's calls over an open cursor. */
export const CURSOR_CALLS = new Set([IT_STEP, IT_SKIP, IT_REST, IT_CLOSE])

export const IT_FROM = 'jz_iter_helpers$__it_from', IT_MK = 'jz_iter_helpers$__it_mk', IT_DRAIN = 'jz_iter$__it_drain', IT_ARR = 'jz_iter_arr$__it_arr'
/** An iterator minted or drained. */
export const ITERATORS = new Set([IT_FROM, IT_MK, IT_DRAIN, IT_ARR])

export const AWAIT = 'jz_async$__await', AWAITED = 'jz_async$__awaited', ASYNC_RET = 'jz_async$__async_ret', P_DONE = 'jz_async$__p_done', P_ALL = 'jz_async$__p_all'
/** The combinators, whose promise fulfills with its inputs' settled values, or one of them. */
export const COMBINATORS = new Set([P_ALL, 'jz_async$__p_race', 'jz_async$__p_any'])
/** A machine driven, a promise made, settled or rejected, an await's settled value. */
export const PROMISES = new Set([AWAIT, AWAITED, ASYNC_RET, P_DONE, 'jz_async$__p_async', 'jz_async$__p_reject', ...COMBINATORS])

/** Whether what a function returns is read off its call, never its body: a call of one stays one, and it takes no copy. */
export const answeredAtCall = name => ITERATORS.has(name) || PROMISES.has(name)
