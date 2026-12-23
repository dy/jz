// Records told apart by a string of theirs, a tagged union: the test of the tag names the record's
// layout, so what the arm it guards reads of it is a field in place.
// (a parameter's timeline evaluated a sample at a time, an expression tree walked, areas of shapes)
export default {
  pre: `const set = (v, t) => ({ startTime: t, type: 'setValue', value: v })
const ramp = (v, t) => ({ endTime: t, type: 'linearRamp', value: v })
const target = (v, t, c) => ({ startTime: t, target: v, timeConstant: c, type: 'setTarget' })
const isSet = (e) => e.type === 'setValue'
const isRamp = (e) => e.type === 'linearRamp'
const isTarget = (e) => e.type === 'setTarget'
const timeOf = (e) => isRamp(e) ? e.endTime : e.startTime
const from = (cur) => isRamp(cur) || isSet(cur) ? cur.value : cur.target
class Timeline {
  constructor(value) { this.events = []; this.value = value }
  add(e) { this.events.push(e); return this }
  at(time) {
    if (this.events.length === 0) return this.value
    const k = this.events.findIndex((e) => timeOf(e) > time)
    const next = this.events[k]
    const cur = this.events[(k === -1 ? this.events.length : k) - 1]
    if (cur !== undefined && isTarget(cur) && (next === undefined || !isRamp(next)))
      return cur.target + (1 - cur.target) * (time - cur.startTime) * cur.timeConstant
    if (cur !== undefined && isSet(cur) && (next === undefined || !isRamp(next))) return cur.value
    if (next !== undefined && isRamp(next) && cur !== undefined) {
      const t0 = timeOf(cur), v0 = from(cur)
      return v0 + (time - t0) / (next.endTime - t0) * (next.value - v0)
    }
    return cur === undefined ? this.value : from(cur)
  }
}
const held = new Timeline(1).add(set(0.5, 0))
const line = new Timeline(1).add(set(0.5, 0)).add(ramp(0.25, 1))
const mixed = new Timeline(1).add(set(0.5, 0)).add(target(0.9, 0.25, 0.1)).add(set(0.4, 0.5)).add(ramp(0.8, 1))
const lit = (v) => ({ kind: 'literal', value: v })
const slot = (i) => ({ index: i, kind: 'slot' })
const unary = (a) => ({ arg: a, kind: 'negate' })
const binary = (op, l, r) => ({ kind: 'binary', left: l, op, right: r })
const calc = (n, env) => {
  if (n.kind === 'literal') return n.value
  if (n.kind === 'slot') return env[n.index]
  if (n.kind === 'negate') return -calc(n.arg, env)
  const l = calc(n.left, env), r = calc(n.right, env)
  return n.op === 0 ? l + r : n.op === 1 ? l - r : l * r
}
const tree = binary(0, binary(2, slot(0), lit(0.5)), binary(1, unary(slot(1)), binary(2, lit(3), slot(0))))
const env = new Float64Array(2)
const circle = (r) => ({ kind: 'circle', r })
const rect = (w, h) => ({ h, kind: 'rect', w })
const tri = (a, b, c) => ({ a, b, c, kind: 'triangle' })
const shapes = []
for (let i = 0; i < 512; i++) shapes.push(i % 3 === 0 ? circle(i * 0.25) : i % 3 === 1 ? rect(i, i + 1) : tri(i + 3, i + 4, i + 5))
const area = (s) => {
  if (s.kind === 'circle') return 3.14159 * s.r * s.r
  if (s.kind === 'rect') return s.w * s.h
  return (s.a + s.b + s.c) * 0.5
}
const n = 8192`,
  kernels: {
    'a timeline of one value': `let s = 0; for (let i = 0; i < n; i++) s += held.at(i / 8192); return s`,
    'a timeline of a ramp': `let s = 0; for (let i = 0; i < n; i++) s += line.at(i / 8192); return s`,
    'a timeline of four events': `let s = 0; for (let i = 0; i < n; i++) s += mixed.at(i / 8192); return s`,
    'an expression tree': `let s = 0; for (let i = 0; i < 1024; i++) { env[0] = i; env[1] = i * 0.5; s += calc(tree, env) } return s`,
    'areas of three shapes': `let s = 0; for (let k = 0; k < 16; k++) for (let i = 0; i < shapes.length; i++) s += area(shapes[i]); return s`,
  },
  reps: 40, n: 8192,
}
