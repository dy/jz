/**
 * The runtime's functions a pass knows by name. The helpers that ask what a value is, by their WAT
 * names; and those of jz's own modules (src/std): the pattern protocol's, which
 * plan/index-array-patterns.js reads by position over an array, the iterator helpers' and the async
 * runtime's, whose results the summary answers at their calls. Each is its whole name, with the prefix
 * prepare gives its module (`jz:iter` is `jz_iter$`, which no other module takes): a program's own
 * function called `__awaited` is not one.
 *
 * @module runtime-names
 */

/** The helpers that ask at run time what a value is: reads, writes and tests of a property by
 *  a key or off a shape the compiler does not know; an element of a value of no known kind, or
 *  of a typed array of no known width; a conversion, a comparison or a truth test of a value of
 *  no known kind; an operation on what may be the host's object. */
export const DYNAMIC_HELPER = /^\$__(?:dyn_|ext_|typed_idx|typed_get_idx|typed_set_idx|key_read|to_num|to_str|cmp$|eq$|is_truthy|is_str_key|key_eq|arr_prop)/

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
