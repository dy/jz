/**
 * Shared op policy for jzify (transform) and prepare (reject).
 *
 * `.jz` source bypasses jzify, so prepare must enforce reject rules for both paths.
 * jzify lowers `var`/`function`/`class`/`arguments` before prepare; prepare rejects
 * survivors. Identifiers (`this`, `eval`, …) have no safe lowering in either pass.
 *
 * @module op-policy
 */

/** Ops prepare rejects when they appear in the AST (handler or identifier). */
const REJECT_OPS = {
  async: 'this `async` shape needs the jzify lowering: the default mode lowers async functions, arrows, methods and generators; strict mode takes none of them',
  await: '`await` outside an async function (or in a shape the jzify lowering does not cover) — move it inside an `async` function',
  class: 'class not supported: use object literals',
  yield: 'yield outside a generator body, or in a position the generator lowering does not reach (nested inside another function/callback) — move it to the generator function\'s own top level',
  'yield*': 'yield* not supported yet: loop over the inner iterator and yield each value',
  'new.target': '`new.target` not supported: no constructor reflection',
  using: '`using` declarations need the jzify lowering (try/finally + [Symbol.dispose]) — not in the strict canonical subset',
  with: '`with` not supported: deprecated',
  ':': 'labeled statements not supported — a real labeled loop needs non-strict mode (jzify lowers it there before this check runs); otherwise check for a missing `;` before this line (a common ASI misparse)',
  var: '`var` not supported: use let/const',
  function: '`function` not supported: use arrow functions (a method shorthand `m() {}` is a function: write `m: () => {}`)',
}

/** Bare identifiers prepare rejects (no jzify lowering): a reserved word is none, the parser refuses it. */
// Prototype-less (Object.create(null)): a plain `{}` inherits Object.prototype in V8, so
// `REJECT_IDENTS['valueOf']` would return the inherited method (truthy) and wrongly reject
// a user identifier named like an Object method. Kernel objects are already prototype-less.
export const REJECT_IDENTS = Object.assign(Object.create(null), {
  yield: '`yield` not supported as an identifier — it\'s reserved for generator functions; rename it',
  this: '`this` not supported: use explicit parameter',
  super: '`super` not supported: no class inheritance',
  arguments: '`arguments` not supported: use rest params',
  eval: '`eval` not supported: jz compiles ahead-of-time, no dynamic code evaluation',
})

/** Why a store to the constant `name` is refused. */
export const constantStore = (name) => `Assignment to const '${name}' (TypeError in JS): it takes no value after its initializer; declare it with let instead`

/** Why `delete Name.member` of a builtin is refused. */
export const deletedBuiltin = (name) => `\`delete\` of a member of \`${name}\` is not supported: jz resolves a builtin's members where they are named, and none goes away`

/** jzify-only errors for class lowering (no prepare counterpart). */
export const JZIFY_CLASS_ERRORS = {
  computedMember: 'this class member name is not supported: name a member with an identifier, a string or a computed `[expression]`',
  computedAccessor: 'a getter or setter with a computed name is not supported: jz dispatches accessors by the name a read spells',
  computedStaticField: 'this static class field name is not supported: name a field with an identifier, a string or a computed `[expression]`',
  computedField: 'this class field name is not supported: name a field with an identifier, a string or a computed `[expression]` (a destructuring pattern is no field)',
  computedStaticMember: 'this static class member name is not supported: name a member with an identifier, a string or a computed `[expression]`',
  staticMember: 'this `static` member shape is not supported (static fields, methods and blocks are)',
  overBuffer: 'a class over Buffer is not supported: `new` of one answers a Buffer in Node, no instance of the class, so none of its members are there; extend Uint8Array, or call Buffer\'s methods on a Buffer the class holds',
  overTyped: 'the closed model of classes runs the constructor and the field initializers of a class of typed arrays before the members of a class it lowers to closures are there (one inside a function, with a computed member, or over a base that is a value): derive it among the module\'s statements, by the name of its base',
  baseHeld: 'the closed model of classes makes an instance by the functions its base is declared with, and no declaration says what this base is (an import that is no class of its module\'s statements, a class whose name is assigned again): derive from the class by the name it is declared under',
  superProp: '`super` property access is not supported: no class inheritance',
  prototypeStore: 'a store to a class\'s prototype names a member of the class only as a statement of the scope that declares the class, or of its static block, under a literal name that holds either functions or other values — move it there, or declare the member in the class',
  overAccessor: 'a class lowered to closures has a method or a field under the name of an accessor that a class laid out at its module\'s level, its base, may answer by: declare the class at the module\'s level over that base\'s own name, or make the member an accessor',
  storeOverAccessor: 'the closed model of classes takes a store on a prototype for a member of its class, and this one finds an accessor there, the class\'s or its base\'s, whose setter it runs: define the property (`Object.defineProperty`), or write it in the class\'s body',
  prototypeRead: 'the closed model of classes makes no prototype object: a member is stored on one and read off one by its literal name (`C.prototype.m = …`; `C.prototype.m`, to call with a receiver, to keep or to pass on), `C` a class of a module\'s own statements, and nothing else is asked of it',
  prototypeValue: 'the closed model of classes makes no prototype object of a value that may be any function (`f.prototype`)',
  protoValue: 'the closed model of classes makes no prototype object to read or to set (`__proto__`)',
  newOrdinary: '`new` of an ordinary function makes an instance the closed model of classes has no layout of: write it as a class',
  describedAccessor: 'the closed model of classes keeps the getters and setters of classes and literals apart from their objects\' properties: `Object.getOwnPropertyDescriptor` finds none',
  reflect: 'the closed model of classes answers no `Reflect`',
  accessorRemoved: 'the closed model of classes calls a static getter or setter where its class is named, and this program removes one (`delete C.x`)',
  classCalled: 'the closed model of classes makes an instance where a class is called without `new`, which throws a TypeError in JavaScript',
  newHeld: 'the closed model of classes calls what `new` constructs where a variable holds it, and this program has functions that only `new` makes instances of: write them as classes',
  testHeld: 'the closed model of classes tells no instance of a class it lowers to closures (one inside a function, with a computed member, or over a base that is no class of the module) by a value that holds the class (`x instanceof K`): name the class there, or declare it among the module\'s statements',
  baseCallLate: 'a class calls its base before it reads or writes `this`: put the `Base.call(this, …)` of this constructor first',
  baseCallMissing: 'a constructor whose prototype is made from a base\'s calls that base (`Base.call(this, …)`), once, among its own statements: jz makes the instance there, and no prototype object apart from it',
  baseCallNested: 'the `Base.call(this, …)` of a constructor is one statement of its body, or `var self = Base.call(this, …) || this`: jz makes the instance there',
  baseReturns: 'its base returns a value of its own, which `Base.call(this, …)` leaves and the `super(…)` jz makes of it would take for the instance',
  classOnReceiver: 'a class makes its own instance: `C.call(this, …)` runs its constructor on no other (JavaScript throws there for a `class`, and runs a constructor function on the receiver) – derive from it (`class D extends C`, or `D.prototype = Object.create(C.prototype)` beside the call), or hold an instance of it',
  prototypeCompare: 'jz binds a method read off an instance to it, so `o.m === C.prototype.m` tells nothing of an override: compare the classes\' methods (`D.prototype.m === C.prototype.m`), or have the class say so in a member of its own',
}

/** Build prepare handler map from shared reject messages. */
export function rejectHandlers(errFn) {
  const out = {}
  for (const [op, msg] of Object.entries(REJECT_OPS)) out[op] = () => errFn(msg)
  return out
}
