// Named test-only compiler mutants (test/_mutant.mjs applies one as Node loads
// the module; test/reachability-mutants.js runs the reachability suite under
// each and requires the outcome below). Each is one edit of one module,
// applied with test/_self-overlay.js's rule: the find occurs exactly once.
export const MUTANTS = {
  // A required root lost: only the syntactic inline export roots a function, so
  // `export { f as g }`, `export default f` and a re-exported entry lose theirs.
  'root-export-alias': {
    outcome: 'fail',
    edits: { 'src/compile/program-index.js': [[
      'if (id >= 0 && isExported(func) && !rootSeen[id]) { rootSeen[id] = true; rootIds.push(id) }',
      'if (id >= 0 && func.exported && !rootSeen[id]) { rootSeen[id] = true; rootIds.push(id) }',
    ]] },
  },
  // A required edge lost: a call made inside an arrow body is not a call site of
  // the function enclosing it, so a callee reached only from a closure has no edge.
  'edge-closure-call': {
    outcome: 'fail',
    edits: { 'src/compile/program-facts/walk-facts.js': [[
      'acc.callSites.push({ callee: node[1], argList, callerFunc: caller, node, arrow })',
      'if (!arrow) acc.callSites.push({ callee: node[1], argList, callerFunc: caller, node, arrow })',
    ]] },
  },
}

// The faults the quick tier (QUICK, test/_suites.js) was chosen by: a pass turned off for every
// compile, and bugs of one line. Each must fail a file the tier holds: `node scripts/quick-faults.mjs`.
const off = pass => ({ 'src/session.js': [[
  'ctx.transform.optimize = resolveOptimize(optimize)\n',
  `ctx.transform.optimize = resolveOptimize(optimize); if (ctx.transform.optimize) ctx.transform.optimize.${pass} = false\n`,
]] })
export const FAULTS = {
  ...Object.fromEntries(['hoistInvariantLoop', 'intNarrow', 'vectorizeLaneLocal', 'sourceInline', 'forwardStores', 'selectArms',
    'arenaRewind', 'devirtClosureTables', 'structInline', 'countedLoops'].map(pass => [`${pass}-off`, off(pass)])),
  // a uint32 of seven digits written in six
  'uint-width': { 'module/number.js': [['(i32.lt_u ${value} (i32.const 1000000))))', '(i32.lt_u ${value} (i32.const 2000000))))']] },
  // a typed array's element past its end by one
  'typed-bound': { 'layout.js': [['(if (i32.lt_u (local.get $i) (i32.shr_u ${resizable', '(if (i32.le_u (local.get $i) (i32.shr_u ${resizable']] },
  // the remainder of two words, its operands swapped
  'word-remainder': { 'src/compile/emit/arithmetic.js': [["belowDivisorRem(pu ? 'i32.rem_u' : 'i32.rem_s', pa, pb)", "belowDivisorRem(pu ? 'i32.rem_u' : 'i32.rem_s', pb, pa)"]] },
  // `x === x` of a NaN no kind is known of
  'strict-nan': { 'src/compile/emit/comparisons.js': [["['then', ['i32.eqz', numberNanIR(['f64.reinterpret_i64', aG])]],", "['then', ['i32.const', 1]],"]] },
  // a global the loop writes taken for an invariant
  'written-global': { 'src/optimize/licm.js': [["typeof node[1] === 'string' && !globals.has(node[1]) && !indirect", "typeof node[1] === 'string' && !indirect"]] },
  // 'abc' in capitals is 'BCD'
  'upper-case': { 'module/string.js': [['caseMethod(97, 122, -32)', 'caseMethod(97, 122, -31)']] },
  // a plan sweep the phase table does not name
  'unnamed-sweep': { 'scripts/phase-marks.js': [[", 'plan:wordStarts'", '']] },
  // a loop copied for a bound no whole number meets
  'useless-copy': { 'src/compile/plan/counted-loops.js': [['if (K == null && Array.isArray(B) && B[0] == null) return false\n', '']] },
}
