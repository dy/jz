/**
 * Standard modules written in jz's own subset, bundled like user modules.
 *
 * A `jz:` specifier resolves here when the compile supplies no source for it;
 * `STD_GLOBALS` names the globals each module provides, so a module that
 * references one without declaring it gets the import implicitly (jzify) –
 * user-visible globals (`Event`, `DOMException`) and the runtime helpers the
 * lowerings emit (`__p_new`, `__it_drain`) alike. prepareModule caches by
 * specifier: one copy per compile, shared identity and one microtask queue.
 * Pay-per-use: a program referencing none of them compiles byte-identically.
 *
 * `STD_HOST_EXPORTS` lists the exports interop reads off the instance (the
 * async boundary); prepare re-exports each from the program under the ABI
 * prefix (`__mt_drain` as `__jz_mt_drain`) whenever the module is bundled,
 * from whichever module pulled it in.
 *
 * @module std
 */
import events from './events.js'
import weakref from './weakref.js'
import domexception from './domexception.js'
import asyncRt from './async.js'
import asyncgen from './asyncgen.js'
import iter from './iter.js'
import iterArr from './iter-arr.js'
import iterHelpers from './iter-helpers.js'
import usp from './usp.js'
import typed from './typed.js'
import suppressed from './suppressed.js'
import buffer from './buffer.js'
import symbol from './symbol.js'
import objects from './objects.js'
import open from './open.js'
import bigint from './bigint.js'
import regexp from './regexp.js'
import tick from './tick.js'

export const STD_SOURCES = {
  'jz:events': events, 'jz:weakref': weakref, 'jz:domexception': domexception,
  'jz:async': asyncRt, 'jz:asyncgen': asyncgen,
  'jz:iter': iter, 'jz:iter-arr': iterArr, 'jz:iter-helpers': iterHelpers,
  'jz:usp': usp, 'jz:typed': typed, 'jz:suppressed': suppressed, 'jz:symbol': symbol,
  'jz:buffer': buffer, 'jz:objects': objects, 'jz:open': open, 'jz:bigint': bigint, 'jz:regexp': regexp, 'jz:tick': tick,
}

export const STD_HOST_EXPORTS = { 'jz:async': ['__mt_drain', '__p_state', '__p_value', '__p_make', '__p_finish'], 'jz:symbol': ['__sym_desc'], 'jz:open': ['__o_host'] }
/** The functions of a std module the runtime calls by name (module/symbol.js `__sym_described`): roots of the program (src/compile/program-index.js). */
export const STD_RUNTIME_ROOTS = { 'jz:symbol': ['__sym_desc'], 'jz:objects': ['__o_get', '__o_set', '__o_settle', '__o_values', '__o_entries'],
  'jz:open': ['__o_read', '__o_write', '__o_tag'], 'jz:regexp': ['__re_find', '__re_end', '__re_mark'] }

/** Node's modules, by either of its names, that a `jz:` module serves where the program brings none of its own. */
export const STD_NODE_MODULES = { 'buffer': 'jz:buffer', 'node:buffer': 'jz:buffer' }
/** Node's Buffer as the linked program names it. */
export const NODE_BUFFER = 'jz_buffer$Buffer'

/** global name → the `jz:` module exporting it (prototype-less: `constructor` is a plain identifier) */
export const STD_GLOBALS = Object.create(null)
for (const spec of Object.keys(STD_SOURCES))
  for (const line of STD_SOURCES[spec].split('\n')) {
    const at = line.startsWith('export let ') ? 11 : line.startsWith('export class ') ? 13 : 0
    if (at) STD_GLOBALS[line.slice(at, line.indexOf(' ', at))] = spec
  }
