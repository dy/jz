// What every caller converts, the callee converts.
//
// A parameter whose callers all pass a signed word is an i32 where its body keeps it one
// (compile/narrow/param-abi.js). Where the body also writes the name with a value no word holds
// (`g = g - -64 | 0; … g = o[i]`, one name for an address and an element that may be missing) the
// parameter is an f64, and each call converts its word. The word crosses the call as it is, and
// the callee's first statement converts it: one conversion for one at each site, and in the
// function, where the passes over its locals see that what comes in is an integer.
//
//   (func $f (param $g f64) …)  (call $f (f64.convert_i32_s X))
//   (func $f (param $g.in i32) … (local $g f64) (local.set $g (f64.convert_i32_s (local.get $g.in))) …)  (call $f X)

const isArr = Array.isArray
const HEAD = new Set(['export', 'import', 'type', 'param', 'result', 'local'])
const wordArg = (n) => {
  if (!isArr(n)) return null
  if (n[0] === 'f64.convert_i32_s') return n[1]
  const v = n[0] === 'f64.const' && typeof n[1] === 'number' ? n[1] : NaN
  return (v | 0) === v && !Object.is(v, -0) ? ['i32.const', v] : null
}

/**
 * @param funcs  the functions whose every caller is in `all`
 * @param all    every function of the module
 * @param held   other sections that may name a function (tables, exports)
 */
export function sinkParamConversions(funcs, all, held) {
  const params = new Map(), calls = new Map()
  for (const fn of funcs) {
    if (!isArr(fn) || fn[0] !== 'func') continue
    const own = fn.filter(c => isArr(c) && c[0] === 'param')
    if (fn.some(c => isArr(c) && (c[0] === 'export' || c[0] === 'import' || c[0] === 'type')) || !own.some(p => p[2] === 'f64') || own.some(p => p.length !== 3)) continue
    params.set(fn[1], own)
    calls.set(fn[1], new Set())   // (a node shared by two places is one call)
  }
  if (!params.size) return
  const drop = (name) => { params.delete(name); calls.delete(name) }
  const scan = (n, from) => {
    for (let i = from; i < n.length; i++) {
      const c = n[i]
      if (isArr(c)) scan(c, 1)
      else if (params.has(c)) {
        if (i === 1 && (n[0] === 'call' || n[0] === 'return_call') && n.length - 2 === params.get(c).length) calls.get(c).add(n)
        else drop(c)
      }
    }
  }
  for (const fn of all) if (isArr(fn)) scan(fn, fn[0] === 'func' ? 2 : 1)
  for (const n of held) if (isArr(n)) scan(n, 1)
  for (const fn of funcs) {
    const own = params.get(fn[1]), sites = [...calls.get(fn[1]) ?? []]
    if (!own || !sites.length) continue
    const names = new Set(fn.filter(c => isArr(c) && (c[0] === 'param' || c[0] === 'local')).map(c => c[1])), locals = [], first = []
    own.forEach((p, k) => {
      if (p[2] !== 'f64' || !sites.some(n => n[k + 2]?.[0] === 'f64.convert_i32_s') || !sites.every(n => wordArg(n[k + 2]))) return
      for (const n of sites) n[k + 2] = wordArg(n[k + 2])
      let into = p[1] + '.in'
      while (names.has(into)) into += '_'
      locals.push(['local', p[1], 'f64'])
      first.push(['local.set', p[1], ['f64.convert_i32_s', ['local.get', into]]])
      p[1] = into; p[2] = 'i32'
    })
    if (!first.length) continue
    let at = 2
    while (at < fn.length && (!isArr(fn[at]) || HEAD.has(fn[at][0]))) at++
    fn.splice(at, 0, ...locals, ...first)
  }
}
