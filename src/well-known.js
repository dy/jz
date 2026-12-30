/**
 * The well-known symbols (ECMA-262 6.1.5.1) jz serves: each is a reserved property name, as a
 * fixed-shape object has no symbol slots.
 * @module well-known
 */
import { ctx } from './ctx.js'

const SERVED = new Map([['iterator', '@@iterator'], ['dispose', '@@dispose'], ['asyncDispose', '@@asyncDispose'], ['asyncIterator', '@@asyncIterator'], ['toPrimitive', '@@toPrimitive']])
// (what only the open model's objects are asked for, src/std/open.js)
const OPEN = new Map([['hasInstance', '@@hasInstance'], ['toStringTag', '@@toStringTag'], ['species', '@@species']])

/** The property `Symbol.<name>` names; undefined where jz serves no such symbol. */
export const wellKnownSymbol = (name) => SERVED.get(name) ?? (ctx.transform.open ? OPEN.get(name) : undefined)
