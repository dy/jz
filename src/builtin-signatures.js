/** Intrinsics whose emitters lower every supplied argument: their arity is a
 *  fixed prefix. Any other emitter ignores an argument past its arity, which
 *  the call lowering evaluates for it (call-args.js withSurplusArgs). */
export const INTRINSIC_VARIADIC = new Set([
  'math.max', 'math.min', 'math.hypot', 'Array.of', 'String.fromCharCode', 'String.fromCodePoint',
  'console.log', 'console.warn', 'console.error', 'console.info', 'console.debug', 'fetch',
  '.push', '.unshift', '.concat', '.splice', '.toSpliced',
])

/** Intrinsic emit-handler arities, available in both compiler hosts without
 *  function reflection. For variadic handlers this is the fixed prefix, just
 *  like Function.length; their emitters still lower all supplied arguments. */
export const INTRINSIC_ARITY = {
  'math.random': 0, 'Date.now': 0, 'performance.now': 0,
  'console.log': 0, 'console.warn': 0, 'console.error': 0, 'console.info': 0, 'console.debug': 0,
  'console.now': 0, 'console.perfNow': 0,
  'Array.isArray': 1, 'Object.groupBy': 2, 'Map.groupBy': 2,
  'Number.isFinite': 1, 'Number.isNaN': 1, 'Number.isInteger': 1, 'Number.isSafeInteger': 1,
  'math.abs': 1, 'math.acos': 1, 'math.acosh': 1, 'math.asin': 1, 'math.asinh': 1,
  'math.atan': 1, 'math.atanh': 1, 'math.cbrt': 1, 'math.ceil': 1, 'math.clz32': 1,
  'math.cos': 1, 'math.cosh': 1, 'math.exp': 1, 'math.expm1': 1, 'math.f16round': 1,
  'math.floor': 1, 'math.fround': 1, 'math.log': 1, 'math.log10': 1, 'math.log1p': 1,
  'math.log2': 1, 'math.round': 1, 'math.sign': 1, 'math.sin': 1, 'math.sinh': 1,
  'math.sqrt': 1, 'math.tan': 1, 'math.tanh': 1, 'math.trunc': 1,
  'math.atan2': 2, 'math.imul': 2, 'math.pow': 2,
  'math.min': 2, 'math.max': 2,
  // Method maxima include the receiver. Shared names use the largest handler
  // signature; narrower handlers ignore already-evaluated surplus values.
  '.push': 1, '.pop': 1, '.shift': 1, '.unshift': 1, '.concat': 1,
  '.fill': 4, '.splice': 3, '.copyWithin': 4, '.with': 3,
  '.some': 3, '.every': 3, '.find': 3, '.findIndex': 3, '.findLast': 3, '.findLastIndex': 3,
  '.map': 3, '.filter': 3, '.reduce': 3, '.reduceRight': 3, '.forEach': 3,
  '.reverse': 1, '.toReversed': 1, '.sort': 2, '.toSorted': 2, '.flat': 2, '.flatMap': 3,
  '.indexOf': 3, '.lastIndexOf': 3, '.includes': 3, '.at': 2, '.slice': 3, '.subarray': 3, '.resize': 2,
  '.join': 2, '.hasOwnProperty': 2, '.propertyIsEnumerable': 2, '.valueOf': 1, '.toString': 2,
  '.toFixed': 2, '.toExponential': 2, '.toPrecision': 2,
  '.normalize': 1, '.substring': 3, '.substr': 3, '.startsWith': 3, '.endsWith': 3,
  '.trim': 1, '.trimStart': 1, '.trimEnd': 1, '.repeat': 2, '.split': 3,
  '.replace': 3, '.replaceAll': 3, '.toUpperCase': 1, '.toLowerCase': 1, '.toLocaleLowerCase': 1,
  '.padStart': 3, '.padEnd': 3, '.localeCompare': 2, '.charAt': 2, '.charCodeAt': 2, '.codePointAt': 2,
  '.search': 2, '.match': 2, '.matchAll': 2, '.test': 2, '.exec': 2,
  '.encode': 2, '.decode': 3, '.encodeInto': 3,
  '.setInt8': 4, '.setUint8': 4, '.setInt16': 4, '.setUint16': 4, '.setInt32': 4, '.setUint32': 4,
  '.setFloat16': 4, '.setFloat32': 4, '.setFloat64': 4, '.setBigInt64': 4, '.setBigUint64': 4,
  '.getInt8': 3, '.getUint8': 3, '.getInt16': 3, '.getUint16': 3, '.getInt32': 3, '.getUint32': 3,
  '.getFloat16': 3, '.getFloat32': 3, '.getFloat64': 3, '.getBigInt64': 3, '.getBigUint64': 3,
  '.toBase64': 2, '.toHex': 1, '.setFromBase64': 3, '.setFromHex': 2,
  '.set': 3, '.add': 2, '.has': 2, '.delete': 2, '.clear': 1, '.get': 2,
  '.keys': 1, '.values': 1, '.entries': 1,
  '.getTime': 1, '.setTime': 2, '.getUTCFullYear': 1, '.getUTCMonth': 1, '.getUTCDate': 1,
  '.getUTCDay': 1, '.getUTCHours': 1, '.getUTCMinutes': 1, '.getUTCSeconds': 1, '.getUTCMilliseconds': 1,
  '.getFullYear': 1, '.getMonth': 1, '.getDate': 1, '.getDay': 1,
  '.getHours': 1, '.getMinutes': 1, '.getSeconds': 1, '.getMilliseconds': 1,
  '.setUTCDate': 2, '.setUTCMonth': 3, '.setUTCFullYear': 4, '.setUTCHours': 5,
  '.setUTCMinutes': 4, '.setUTCSeconds': 3, '.setUTCMilliseconds': 2,
  '.toISOString': 1, '.toUTCString': 1, '.toDateString': 1, '.toTimeString': 1, '.toJSON': 1,
}
