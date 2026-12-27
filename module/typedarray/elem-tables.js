/**
 * Per-element-kind constant tables — stride (bytes), shift (log2 stride),
 * and the load/store WAT opcode for each of the 8 TypedArray element kinds
 * (index order: i8,u8,i16,u16,i32,u32,f32,f64 — see layout.js's
 * TYPED_ELEM_CODE, the canonical index assignment).
 *
 * A leaf without imports: whatever reads an element may take it.
 *
 * @module typedarray/elem-tables
 */

export const STRIDE = [1, 1, 2, 2, 4, 4, 4, 8]
export const SHIFT = [0, 0, 1, 1, 2, 2, 2, 3]
export const LOAD = [
  'i32.load8_s', 'i32.load8_u', 'i32.load16_s', 'i32.load16_u',
  'i32.load', 'i32.load', 'f32.load', 'f64.load',
]
export const STORE = [
  'i32.store8', 'i32.store8', 'i32.store16', 'i32.store16',
  'i32.store', 'i32.store', 'f32.store', 'f64.store',
]
