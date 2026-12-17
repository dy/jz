// arraydowngrade.nish.ts: nish port of arraydowngrade.js (Perry's benchmark, MIT; same array,
// passes and checksum). nish has no `typeof`: a JS value is a union of three tagged records,
// a number boxed in its own cell (as in the AS port), its `+ 1` stored in that cell.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const SIZE: i32 = 250000
const ITERATIONS: i32 = 25
const OBJECT_INDEX: i32 = 125000
const STRING_INDEX: i32 = 125001
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 3
const NAN: f64 = 0.0 / 0.0

enum Kind {
  Num,
  Obj,
  Str,
}

// a number
interface Num {
  readonly kind: Kind.Num
  v: f64
}

// the object `{ value: 7 }`
interface Obj {
  readonly kind: Kind.Obj
  value: f64
}

// a string
interface Str {
  readonly kind: Kind.Str
  s: string
}

type Value = Num | Obj | Str

// x | 0 for the integers these sums hold
const i32of = (x: f64): u32 => toU32(toI32(x))

const obj = (value: f64): Value => {
  const v: Obj = { kind: Kind.Obj, value: value }
  return v
}

const str = (s: string): Value => {
  const v: Str = { kind: Kind.Str, s: s }
  return v
}

// arr[i] = arr[i] + 1, JS's `+`: a number adds, a string concatenates, an object
// concatenates its string form (the passes reach only numbers)
const addOne = (arr: Value[], i: i32): void => {
  const v = arr[i]
  if (v.kind === Kind.Num) {
    v.v = v.v + 1.0
  } else if (v.kind === Kind.Str) {
    arr[i] = str(v.s + "1")
  } else {
    arr[i] = str("[object Object]1")
  }
}

// a slot as an operand of the f64 sum: a number; a string or an object would
// turn JS's sum into a string, which this port does not model
const num = (v: Value): f64 => {
  if (v.kind === Kind.Num) {
    return v.v
  }
  panic("a string sum is not modelled")
}

// `.value` of a slot: the object's field, undefined (NaN in a sum) on the rest
const fieldValue = (v: Value): f64 => (v.kind === Kind.Obj ? v.value : NAN)

const buildDowngradedArray = (): Value[] => {
  const arr: Value[] = []
  for (let i = 0; i < SIZE; i++) {
    const n: Num = { kind: Kind.Num, v: toF64(i) }
    arr.push(n)
  }

  arr[OBJECT_INDEX] = obj(7.0)
  arr[STRING_INDEX] = str("numeric-array-downgrade-payload")
  return arr
}

const mutateDowngradedArray = (arr: Value[]): f64 => {
  let checksum: f64 = 0.0

  for (let iter = 0; iter < ITERATIONS; iter++) {
    for (let i = 0; i < OBJECT_INDEX; i++) {
      addOne(arr, i)
    }
    for (let i = STRING_INDEX + 1; i < arr.length; i++) {
      addOne(arr, i)
    }

    checksum = checksum + num(arr[0]) + num(arr[arr.length - 1]) + fieldValue(arr[OBJECT_INDEX])
    const s = arr[STRING_INDEX]
    if (!(s.kind === Kind.Str && s.s === "")) {
      checksum = checksum + 3.0
    }
  }

  return checksum + toF64(arr.length)
}

const runDowngradedArray = (): f64 => mutateDowngradedArray(buildDowngradedArray())

// every slot as the JS folds it: a number as itself, the string by its length,
// the object by its field
const fold = (h0: u32, arr: Value[]): u32 => {
  let h = h0
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i]
    h = mix(h, v.kind === Kind.Num ? i32of(v.v) : v.kind === Kind.Str ? toU32(v.s.length) : i32of(v.value))
  }
  return h
}

export const main = (): i32 => {
  for (let i = 0; i < N_WARMUP; i++) {
    runDowngradedArray()
  }

  let h: u32 = 0x811c9dc5
  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    const cs = runDowngradedArray()
    samples[i] = nowMs() - t0
    h = mix(h, i32of(cs))
  }

  const arr = buildDowngradedArray()
  h = mix(h, i32of(mutateDowngradedArray(arr)))
  printResult(medianUs(samples), fold(h, arr), toI64(SIZE), 2, N_RUNS)
  return 0
}
