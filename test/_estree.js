// One form of a program from two parsers: acorn's ESTree and jz's tree (src/grammar.js), so that what jz read is asked of
// an implementation of the grammar that is not its own. `fromEs(ast)`, `fromJz(tree)`, `differ(a, b)`: the first place
// they part, null where they are one. Parentheses go, a body is its list of statements however it was written, an empty
// statement is none, and string literals a `+` joins are one, as jz's reader has them.
const isArr = Array.isArray

const str = (v) => ['str', v]
const isStr = (n) => isArr(n) && n[0] === 'str'
const plus = (a, b) => {
  if (isStr(b)) {
    if (isStr(a)) return str(a[1] + b[1])
    if (isArr(a) && a[0] === '+' && a.length === 3 && isStr(a[2])) return ['+', a[1], str(a[2][1] + b[1])]
  }
  return ['+', a, b]
}
const num = (v) => ['num', Object.is(v, -0) ? '-0' : String(v)]
const name = (n) => n === 'undefined' ? ['undefined'] : n === 'NaN' ? ['nan'] : n === 'Infinity' ? num(Infinity) : n
// (a comma expression within one is a part of it)
const seq = (list) => [',', ...list.flatMap(n => isArr(n) && n[0] === ',' ? n.slice(1) : [n])]
// (an `else` that holds no statement is none)
const some = (list) => list.length ? list : null
const CHAIN = new Set(['?.', '?.[]', '?.()'])
const isChain = (n) => { while (isArr(n)) { if (CHAIN.has(n[0])) return true; if (n[0] === '.' || n[0] === '[]' || n[0] === 'call') n = n[1]; else return false } return false }

// ── acorn's ──
const esList = (list) => list.filter(s => s.type !== 'EmptyStatement').map(esStmt)
const esBody = (n) => n == null ? [] : n.type === 'BlockStatement' ? esList(n.body) : esList([n])
// (`var undefined = void 0` gives the name what it is: jz reads no initializer)
const esNothing = (n) => n.type === 'UnaryExpression' && n.operator === 'void' && (n.argument.type === 'Literal' || n.argument.type === 'TemplateLiteral' && !n.argument.expressions.length)
const esGiven = (d) => d.init && !(d.id.name === 'undefined' && esNothing(d.init)) ? esExpr(d.init) : null
const esDecl = (n) => [n.kind, ...n.declarations.map(d => [esPat(d.id), esGiven(d)])]
const esKey = (k, computed) => computed ? ['computed', esExpr(k)] : k.type === 'PrivateIdentifier' ? '#' + k.name : k.type === 'Identifier' ? k.name
  : k.bigint != null || typeof k.value === 'number' ? String(k.value) : k.value
const esFn = (n, arrow) => [arrow ? 'arrow' : 'fn', (n.async ? 'async' : '') + (n.generator ? '*' : ''), n.id ? n.id.name : null, n.params.map(esPat),
  n.body.type === 'BlockStatement' ? esList(n.body.body) : ['value', esExpr(n.body)]]
const esMethod = (f) => esFn({ ...f, id: null })
const esClass = (n) => ['class', n.id ? n.id.name : null, esExpr(n.superClass), n.body.body.map(m => {
  if (m.type === 'StaticBlock') return ['static', 'block', esList(m.body)]
  const s = m.static ? 'static' : ''
  if (m.type === 'PropertyDefinition') return [s, 'field', esKey(m.key, m.computed), esExpr(m.value)]
  return [s, m.kind === 'constructor' ? 'method' : m.kind, esKey(m.key, m.computed), esMethod(m.value)]
})]
const esPat = (n) => {
  switch (n?.type) {
    case 'AssignmentPattern': return ['default', esPat(n.left), esExpr(n.right)]
    case 'RestElement': return ['rest', esPat(n.argument)]
    case 'ArrayPattern': return ['arr', ...n.elements.map(esPat)]
    case 'ObjectPattern': return ['obj', ...n.properties.map(p => p.type === 'RestElement' ? ['rest', esPat(p.argument)] : ['prop', esKey(p.key, p.computed), esPat(p.value)])]
    default: return esExpr(n)
  }
}
const esArg = (a) => a?.type === 'SpreadElement' ? ['spread', esExpr(a.argument)] : esExpr(a)
const esObj = (n) => { const e = esExpr(n); return n.type === 'ChainExpression' ? ['chain', e] : e }
const esExpr = (n) => {
  switch (n?.type) {
    case undefined: return null
    case 'Identifier': return name(n.name)
    case 'PrivateIdentifier': return '#' + n.name
    case 'ThisExpression': return 'this'
    case 'Super': return 'super'
    case 'Literal':
      if (n.regex) return ['re', n.regex.pattern, n.regex.flags]
      if (n.bigint != null) return ['bigint', BigInt.asUintN(64, BigInt(n.bigint)).toString()]
      return typeof n.value === 'string' ? str(n.value) : typeof n.value === 'number' ? num(n.value) : n.value === null ? ['null'] : ['bool', n.value ? 1 : 0]
    case 'TemplateLiteral': return n.expressions.length ? ['tpl', ...n.quasis.flatMap((q, i) => i ? [esExpr(n.expressions[i - 1]), q.value.cooked] : [q.value.cooked])] : str(n.quasis[0].value.cooked)
    case 'TaggedTemplateExpression': return ['tag', esObj(n.tag), n.quasi.quasis.map(q => q.value.cooked ?? null), ...n.quasi.expressions.map(esExpr)]
    case 'ArrayExpression': return ['arr', ...n.elements.map(esArg)]
    case 'ObjectExpression': return ['obj', ...n.properties.map(p => p.type === 'SpreadElement' ? esArg(p)
      : [p.kind === 'init' ? 'prop' : p.kind, esKey(p.key, p.computed), p.kind !== 'init' || p.method ? esMethod(p.value) : esExpr(p.value)])]
    case 'FunctionExpression': return esFn(n)
    case 'ArrowFunctionExpression': return esFn(n, true)
    case 'ClassExpression': return esClass(n)
    case 'UnaryExpression': return ['u' + n.operator, esExpr(n.argument)]
    case 'UpdateExpression': return [(n.prefix ? 'pre' : 'post') + n.operator, esExpr(n.argument)]
    case 'BinaryExpression': return n.operator === '+' ? plus(esExpr(n.left), esExpr(n.right)) : [n.operator, esExpr(n.left), esExpr(n.right)]
    case 'LogicalExpression': return [n.operator, esExpr(n.left), esExpr(n.right)]
    case 'AssignmentExpression': return [n.operator, esPat(n.left), esExpr(n.right)]
    case 'ConditionalExpression': return ['?', esExpr(n.test), esExpr(n.consequent), esExpr(n.alternate)]
    case 'SequenceExpression': return seq(n.expressions.map(esExpr))
    case 'ChainExpression': return esExpr(n.expression)
    case 'MemberExpression': return n.computed ? [n.optional ? '?.[]' : '[]', esObj(n.object), esExpr(n.property)] : [n.optional ? '?.' : '.', esObj(n.object), n.property.type === 'PrivateIdentifier' ? '#' + n.property.name : n.property.name]
    case 'CallExpression': return [n.optional ? '?.()' : 'call', esObj(n.callee), ...n.arguments.map(esArg)]
    case 'NewExpression': return ['new', esObj(n.callee), ...n.arguments.map(esArg)]
    case 'YieldExpression': return [n.delegate ? 'yield*' : 'yield', esExpr(n.argument)]
    case 'AwaitExpression': return ['await', esExpr(n.argument)]
    case 'ImportExpression': return ['call', 'import', esExpr(n.source), ...n.options ? [esExpr(n.options)] : []]
    case 'MetaProperty': return ['.', n.meta.name, n.property.name]
    default: return ['ES?' + n.type]
  }
}
const esModName = (n) => n.type === 'Literal' ? n.value : n.name
const esStmt = (n) => {
  switch (n.type) {
    case 'ExpressionStatement': return ['expr', esExpr(n.expression)]
    case 'BlockStatement': return ['block', esList(n.body)]
    case 'VariableDeclaration': return esDecl(n)
    case 'FunctionDeclaration': return ['decl', esFn(n)]
    case 'ClassDeclaration': return ['decl', esClass(n)]
    case 'IfStatement': return ['if', esExpr(n.test), esBody(n.consequent), some(esBody(n.alternate))]
    case 'ForStatement': return ['for', n.init?.type === 'VariableDeclaration' ? esDecl(n.init) : esExpr(n.init), esExpr(n.test), esExpr(n.update), esBody(n.body)]
    case 'ForInStatement': case 'ForOfStatement': {
      const op = n.type === 'ForInStatement' ? 'for in' : n.await ? 'for await of' : 'for of'
      if (n.left.type !== 'VariableDeclaration') return [op, esPat(n.left), esExpr(n.right), esBody(n.body)]
      const [kind, [x, init]] = esDecl(n.left), of = esExpr(n.right)
      // (`for (var x = 1 in o)`, B.3.5: the initializer runs ahead of the object)
      return [op, [kind, [x, null]], init ? seq([['=', x, init], of]) : of, esBody(n.body)]
    }
    case 'WhileStatement': return ['while', esExpr(n.test), esBody(n.body)]
    case 'DoWhileStatement': return ['do', esBody(n.body), esExpr(n.test)]
    case 'SwitchStatement': return ['switch', esExpr(n.discriminant), ...n.cases.map(c => [esExpr(c.test), esList(c.consequent)])]
    case 'TryStatement': return ['try', esBody(n.block), n.handler && [esPat(n.handler.param), esBody(n.handler.body)], n.finalizer && esBody(n.finalizer)]
    case 'ReturnStatement': return ['return', esExpr(n.argument)]
    case 'ThrowStatement': return ['throw', esExpr(n.argument)]
    case 'BreakStatement': return ['break', n.label ? n.label.name : null]
    case 'ContinueStatement': return ['continue', n.label ? n.label.name : null]
    case 'LabeledStatement': {
      // (a function a label stands before is the list's own, B.3.1)
      let body = n.body
      while (body.type === 'LabeledStatement') body = body.body
      return body.type === 'FunctionDeclaration' ? esStmt(body) : ['label', n.label.name, esBody(n.body)]
    }
    case 'DebuggerStatement': return ['debugger']
    case 'WithStatement': return ['with', esExpr(n.object), esBody(n.body)]
    case 'ImportDeclaration': return ['import', n.source.value, ...n.specifiers.map(s =>
      [s.type === 'ImportDefaultSpecifier' ? 'default' : s.type === 'ImportNamespaceSpecifier' ? '*' : esModName(s.imported), s.local.name]).sort()]
    case 'ExportNamedDeclaration': return n.declaration ? ['export', esStmt(n.declaration)] : ['export', n.source ? n.source.value : null, ...n.specifiers.map(s => [esModName(s.local), esModName(s.exported)])]
    case 'ExportAllDeclaration': return ['export*', n.source.value, n.exported ? esModName(n.exported) : null]
    case 'ExportDefaultDeclaration': return ['export default', n.declaration.type === 'FunctionDeclaration' ? esFn(n.declaration) : n.declaration.type === 'ClassDeclaration' ? esClass(n.declaration) : esExpr(n.declaration)]
    default: return ['ES?' + n.type]
  }
}
export const fromEs = (ast) => esList(ast.body)

// ── jz's ──
const BINARY = new Set(['-', '*', '/', '%', '**', '<', '>', '<=', '>=', '==', '!=', '===', '!==', '&', '|', '^', '<<', '>>', '>>>', '&&', '||', '??', 'in', 'instanceof'])
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??='])
const UNARY = new Set(['-', '+', '!', '~', 'typeof', 'void', 'delete'])
const DECLARES = new Set(['let', 'const', 'var', 'using'])
// (a parameter named `undefined`, `NaN` or `Infinity` is a name apart from the value: src/ast.js OWN)
const own = (n) => name(n.endsWith('\uE006') ? n.slice(0, -1) : n)
const items = (n) => n == null ? [] : isArr(n) && n[0] === ',' ? n.slice(1) : [n]
const jzList = (n) => n == null ? [] : isArr(n) && n[0] === ';' ? n.slice(1).map(jzStmt) : [jzStmt(n)]
const jzParams = (p) => items(isArr(p) && p[0] === '()' && p.length === 2 ? p[1] : p).map(jzPat)
const jzFn = (n, flags = '') => n[0] === 'async' ? jzFn(n[1], 'async')
  : n[0] === '=>' ? ['arrow', flags, null, jzParams(n[1]), isArr(n[2]) && n[2][0] === '{}' ? jzList(n[2][1]) : ['value', jzExpr(n[2])]]
  : ['fn', flags + (n[0] === 'function*' ? '*' : ''), n[1] || null, jzParams(n[2]), jzList(n[3])]
const jzKey = (k) => typeof k === 'string' ? k : k[0] === '[]' ? ['computed', jzExpr(k[1])] : String(k[1])
const jzMember = (m, s = '') => {
  if (typeof m === 'string') return [s, 'field', m, null]
  switch (m[0]) {
    case 'static': return m[1][0] === '{}' ? ['static', 'block', jzList(m[1][1])] : jzMember(m[1], 'static')
    case ':': return [s, 'method', jzKey(m[1]), jzFn(m[2])]
    case 'get': case 'set': return [s, m[0], jzKey(m[1]), jzFn(['function', null, m[2], m[3]])]
    case '=': return isArr(m[1]) && m[1][0] === 'static' ? ['static', 'field', jzKey(m[1][1]), jzExpr(m[2])] : [s, 'field', jzKey(m[1]), jzExpr(m[2])]
    default: return [s, 'field', jzKey(m), null]
  }
}
const jzClass = (n) => ['class', n[1] || null, jzExpr(n[2]), (isArr(n[3]) && n[3][0] === ';' ? n[3].slice(1) : n[3] == null ? [] : [n[3]]).map(m => jzMember(m))]
const jzPat = (n) => {
  if (!isArr(n)) return jzExpr(n)
  switch (n[0]) {
    case '()': return n.length === 2 ? jzPat(n[1]) : jzExpr(n)
    case '=': return ['default', jzPat(n[1]), jzExpr(n[2])]
    case '...': return ['rest', jzPat(n[1])]
    case '[]': return n.length === 2 ? ['arr', ...items(n[1]).map(jzPat)] : jzExpr(n)
    case '{}': return ['obj', ...items(n[1]).map(p => typeof p === 'string' ? ['prop', p, p] : p[0] === '...' ? jzPat(p) : p[0] === '=' ? ['prop', p[1], jzPat(p)] : ['prop', jzKey(p[1]), jzPat(p[2])])]
    default: return jzExpr(n)
  }
}
const jzArg = (a) => isArr(a) && a[0] === '...' ? ['spread', jzExpr(a[1])] : jzExpr(a)
const jzObj = (n) => { const o = jzExpr(n); return isArr(n) && n[0] === '()' && n.length === 2 && isChain(o) ? ['chain', o] : o }
const jzExpr = (n) => {
  if (n == null) return null
  if (typeof n === 'string') return own(n)
  if (!n.length) return ['undefined']
  const op = n[0]
  if (op === undefined) return typeof n[1] === 'string' ? str(n[1]) : typeof n[1] === 'number' ? num(n[1]) : ['null']
  if (UNARY.has(op) && n.length === 2) return ['u' + op, jzExpr(n[1])]
  if (op === '+') return plus(jzExpr(n[1]), jzExpr(n[2]))
  if (BINARY.has(op)) return [op, jzExpr(n[1]), jzExpr(n[2])]
  if (ASSIGN.has(op)) return [op, jzPat(n[1]), jzExpr(n[2])]
  switch (op) {
    case 'nan': return ['nan']
    case 'bool': case 'bigint': return [op, n[1]]
    case 'new.target': return ['.', 'new', 'target']
    case '//': return ['re', n[1], n[2] ?? '']
    case '()': return n.length === 2 ? jzExpr(n[1]) : ['call', jzObj(n[1]), ...items(n[2]).map(jzArg)]
    case '?.()': return [op, jzObj(n[1]), ...items(n[2]).map(jzArg)]
    case '[]': return n.length === 2 ? ['arr', ...items(n[1]).map(jzArg)] : [op, jzObj(n[1]), jzExpr(n[2])]
    case '?.[]': return [op, jzObj(n[1]), jzExpr(n[2])]
    case '.': case '?.': return [op, jzObj(n[1]), n[2]]
    case '{}': return ['obj', ...items(n[1]).map(p => typeof p === 'string' ? ['prop', p, p] : p[0] === '...' ? jzArg(p)
      : p[0] === 'get' || p[0] === 'set' ? [p[0], jzKey(p[1]), jzFn(['function', null, p[2], p[3]])] : ['prop', jzKey(p[1]), jzExpr(p[2])])]
    case ',': return seq(n.slice(1).map(jzExpr))
    case '?': return ['?', jzExpr(n[1]), jzExpr(n[2]), jzExpr(n[3])]
    case '++': case '--': return [(n.length === 2 ? 'pre' : 'post') + op, jzExpr(n[1])]
    case '`': return ['tpl', ...n.slice(1).map((q, i) => i % 2 ? jzExpr(q) : q[1])]
    case '``': return ['tag', jzObj(n[1]), n.slice(2).filter((_, i) => i % 2 === 0).map(q => q[1] ?? null), ...n.slice(2).filter((_, i) => i % 2).map(jzExpr)]
    case '=>': case 'function': case 'function*': case 'async': return jzFn(n)
    case 'class': return jzClass(n)
    case 'new': { const c = n[1]; return isArr(c) && c[0] === '()' && c.length > 2 ? ['new', jzObj(c[1]), ...items(c[2]).map(jzArg)] : ['new', jzObj(c)] }
    case 'yield': case 'yield*': case 'await': return [op, jzExpr(n[1])]
    default: return ['JZ?' + op]
  }
}
const jzDecl = (n) => [n[0], ...n.slice(1).map(d => isArr(d) && d[0] === '=' ? [jzPat(d[1]), jzExpr(d[2])] : [jzPat(d), null])]
// What a declaration or a loop's head declares: null for none.
const jzDeclares = (n) => !isArr(n) ? null : DECLARES.has(n[0]) ? jzDecl(n) : n[0] === 'await' && isArr(n[1]) && n[1][0] === 'using' ? ['await using', ...jzDecl(n[1]).slice(1)] : null
const jzModName = (n) => typeof n === 'string' ? n : n[1]
const jzSpec = (n) => isArr(n) && n[0] === 'as' ? [jzModName(n[1]), jzModName(n[2])] : [jzModName(n), jzModName(n)]
const jzImported = (x) => typeof x === 'string' ? [['default', x]] : x[0] === 'as' ? [['*', x[2]]] : items(x[1]).map(jzSpec)
const jzStmt = (n) => {
  if (!isArr(n) || !n.length) return ['expr', jzExpr(n)]
  const declared = jzDeclares(n)
  if (declared) return declared
  switch (n[0]) {
    case '{}': return ['block', jzList(n[1])]
    case 'function': case 'function*': return ['decl', jzFn(n)]
    case 'async': return n[1][0] === '=>' || !n[1][1] ? ['expr', jzFn(n)] : ['decl', jzFn(n)]
    case 'class': return ['decl', jzClass(n)]
    case 'if': return ['if', jzExpr(n[1]), jzList(n[2]), some(jzList(n[3]))]
    case 'for': case 'for await': {
      const h = n[1]
      return h[0] === ';' ? ['for', jzDeclares(h[1]) ?? jzExpr(h[1]), jzExpr(h[2]), jzExpr(h[3]), jzList(n[2])]
        : [`${n[0]} ${h[0]}`, jzDeclares(h[1]) ?? jzPat(h[1]), jzExpr(h[2]), jzList(n[2])]
    }
    case 'while': return ['while', jzExpr(n[1]), jzList(n[2])]
    case 'do': return ['do', jzList(n[1]), jzExpr(n[2])]
    case 'switch': return ['switch', jzExpr(n[1]), ...n.slice(2).map(c => c[0] === 'case' ? [jzExpr(c[1]), jzList(c[2])] : [null, jzList(c[1])])]
    case 'try': { const c = n.find(x => isArr(x) && x[0] === 'catch'), f = n.find(x => isArr(x) && x[0] === 'finally'); return ['try', jzList(n[1]), c ? [jzPat(c[1]), jzList(c[2])] : null, f ? jzList(f[1]) : null] }
    case 'return': case 'throw': return [n[0], jzExpr(n[1])]
    case 'break': case 'continue': return [n[0], n[1] ?? null]
    case ':': return ['label', n[1], jzList(isArr(n[2]) && n[2][0] === '{}' ? n[2][1] : n[2])]
    case 'debugger': return n
    case 'with': return ['with', jzExpr(n[1]), jzList(n[2])]
    case 'import': return n[1][0] === 'from' ? ['import', n[1][2][1], ...jzImported(n[1][1]).sort()] : ['import', n[1][1]]
    // (`import a, { b } from 'c'`)
    case ',': return isArr(n[1]) && n[1][0] === 'import' ? ['import', n[2][2][1], ...jzImported(n[1][1]).concat(jzImported(n[2][1])).sort()] : ['expr', jzExpr(n)]
    case 'export': {
      const x = n[1]
      if (x[0] === 'default') return ['export default', jzExpr(x[1])]
      if (x[0] === 'from') return x[1] === '*' ? ['export*', x[2][1], null] : x[1][0] === 'as' ? ['export*', x[2][1], jzModName(x[1][2])] : ['export', x[2][1], ...items(x[1][1]).map(jzSpec)]
      return x[0] === '{}' ? ['export', null, ...items(x[1]).map(jzSpec)] : ['export', jzStmt(x)]
    }
    default: return ['expr', jzExpr(n)]
  }
}
export const fromJz = (tree) => jzList(tree)

/** The first place two of these forms part, null where they are one: `{ path, a, b }`. */
export const differ = (a, b, path = []) => {
  a ??= null; b ??= null
  if (!isArr(a) || !isArr(b)) return a === b ? null : { path, a, b }
  for (let k = 0; k < Math.max(a.length, b.length); k++) {
    const d = k < a.length && k < b.length ? differ(a[k], b[k], [...path, k]) : { path: [...path, k], a: a[k], b: b[k] }
    if (d) return d
  }
  return null
}
