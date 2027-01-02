/**
 * Date module — deterministic UTC algorithms first.
 *
 * Current scope: Date.UTC(...), Date object construction, timestamp/string
 * construction, UTC getters/setters, UTC-backed local getters, toISOString,
 * toUTCString. Timezone-aware local-time methods and locale-sensitive formatting
 * are deliberately staged later.
 *
 * @module date
 */

import { ssoAux } from './string.js'
import { typed, asF64, toNumF64, allocPtr, temp, tempI32, NULL_WAT } from '../src/ir.js'
import { emit, deps } from '../src/bridge.js'
import { inc, PTR } from '../src/ctx.js'
import { VAL } from '../src/reps.js'
import { valTypeOf } from '../src/kind.js'
import { ERR } from '../err-codes.js'
import { throwCodeName } from './core/error-object.js'

const MS_PER_DAY = 86400000
const MAX_TIME = 8640000000000000

export default (ctx) => {
  deps({
    __date_days_from_year: [],
    __date_make_day: ['__date_days_from_year'],
    __date_make_time: [],
    __date_time_clip: [],
    __date_utc: ['__date_make_day', '__date_make_time', '__date_time_clip'],
    __date_digits2: ['__char_at'],
    __date_hhmm: ['__char_at', '__date_digits2'],
    __date_parse_iso: ['__str_length', '__char_at', '__date_digits2', '__date_hhmm', '__date_make_day', '__date_time_clip'],
    __date_from_value: ['__ptr_type', '__to_num', '__date_parse_iso'],
    __date_day: [],
    __date_time_within_day: ['__date_day'],
    __date_weekday: ['__date_day'],
    __date_year_from_time: ['__date_day', '__date_days_from_year'],
    __date_in_leap_year: ['__date_year_from_time', '__date_days_from_year'],
    __date_day_within_year: ['__date_day', '__date_year_from_time', '__date_days_from_year'],
    __date_month_from_time: ['__date_day_within_year', '__date_in_leap_year'],
    __date_month_start: [],
    __date_date_from_time: ['__date_day_within_year', '__date_month_from_time', '__date_in_leap_year', '__date_month_start'],
    __date_hour_from_time: ['__date_time_within_day'],
    __date_min_from_time: ['__date_time_within_day', '__date_hour_from_time'],
    __date_sec_from_time: ['__date_time_within_day', '__date_hour_from_time', '__date_min_from_time'],
    __date_ms_from_time: ['__date_time_within_day', '__date_hour_from_time', '__date_min_from_time', '__date_sec_from_time'],
    __date_set_time: ['__date_time_clip'],
    __date_set_utc_date: ['__date_set_time', '__date_make_day', '__date_year_from_time', '__date_month_from_time', '__date_time_within_day'],
    __date_set_utc_month: ['__date_set_time', '__date_make_day', '__date_year_from_time', '__date_time_within_day'],
    __date_set_utc_full_year: ['__date_set_time', '__date_make_day', '__date_time_within_day'],
    __date_set_utc_hours: ['__date_set_time', '__date_day', '__date_make_time'],
    __date_set_utc_minutes: ['__date_set_time', '__date_day', '__date_make_time', '__date_hour_from_time'],
    __date_set_utc_seconds: ['__date_set_time', '__date_day', '__date_make_time', '__date_hour_from_time', '__date_min_from_time'],
    __date_set_utc_milliseconds: ['__date_set_time', '__date_day', '__date_make_time', '__date_hour_from_time', '__date_min_from_time', '__date_sec_from_time'],
    __date_write2: [],
    __date_write3: [],
    __date_write4: [],
    __date_to_iso_string: [throwCodeName(ctx, ERR.DATE_INVALID_TIME), '__mkstr', '__alloc', '__date_year_from_time', '__date_month_from_time', '__date_date_from_time', '__date_hour_from_time', '__date_min_from_time', '__date_sec_from_time', '__date_ms_from_time', '__date_write2', '__date_write3', '__date_write4'],
    __date_to_utc_string: ['__mkstr', '__alloc', '__itoa', '__date_invalid_string', '__date_wd_name', '__date_mon_name', '__date_weekday', '__date_date_from_time', '__date_month_from_time', '__date_year_from_time', '__date_hour_from_time', '__date_min_from_time', '__date_sec_from_time', '__date_write2', '__date_write4'],
    __date_wd_name: [],
    __date_mon_name: [],
    __date_invalid_string: ['__alloc', '__mkstr'],
    __date_to_date_string: ['__mkstr', '__alloc', '__itoa', '__date_invalid_string', '__date_wd_name', '__date_mon_name', '__date_weekday', '__date_month_from_time', '__date_date_from_time', '__date_year_from_time', '__date_write2', '__date_write4'],
    __date_to_time_string: ['__mkstr', '__alloc', '__date_invalid_string', '__date_hour_from_time', '__date_min_from_time', '__date_sec_from_time', '__date_write2'],
    __date_to_string: ['__date_to_date_string', '__date_to_time_string', '__date_invalid_string', '__str_concat_raw_fresh', '__mkptr'],
    __date_to_json: ['__date_to_iso_string'],
  })

  // Brand: dates carry their own registered 1-slot schema (a key no user
  // identifier can produce) instead of aux=0, which aliases schema id 0.
  // Registration is demand-lazy: includeAllMods() must remain pure module
  // registration for region hooks, while every constructor and unresolved
  // Date-method discriminator still needs the id before emitting it.
  const dateSid = () => {
    if (ctx.schema.dateSid == null) ctx.schema.dateSid = ctx.schema.register(['\x00time'])
    return ctx.schema.dateSid
  }
  ctx.schema.ensureDateSid = dateSid

  const dateArg = (node, fallback, required = false, v = null) => {
    if (node === undefined) return typed(['f64.const', required ? NaN : fallback], 'f64')
    if (Array.isArray(node) && node[0] == null && node[1] === undefined) return typed(['f64.const', NaN], 'f64')
    return toNumF64(node, v ?? emit(node))
  }

  const missingArg = (node) => node === undefined

  ctx.core.emit['Date.UTC'] = (year, month, date, hours, minutes, seconds, ms) => {
    inc('__date_utc')
    return typed(['call', '$__date_utc',
      asF64(dateArg(year, NaN, true)),
      asF64(dateArg(month, 0)),
      asF64(dateArg(date, 1)),
      asF64(dateArg(hours, 0)),
      asF64(dateArg(minutes, 0)),
      asF64(dateArg(seconds, 0)),
      asF64(dateArg(ms, 0)),
    ], 'f64')
  }

  ctx.core.emit['Date.parse'] = (value) => {
    inc('__date_from_value')
    return typed(['call', '$__date_from_value', ['i64.reinterpret_f64', asF64(emit(value))]], 'f64')
  }

  // ── Core algorithms ───────────────────────────────────────────────────────

  ctx.core.stdlib['__date_days_from_year'] = `(func $__date_days_from_year (param $y f64) (result f64)
    (f64.add
      (f64.add
        (f64.mul (f64.const 365) (f64.sub (local.get $y) (f64.const 1970)))
        (f64.floor (f64.div (f64.sub (local.get $y) (f64.const 1969)) (f64.const 4))))
      (f64.sub
        (f64.floor (f64.div (f64.sub (local.get $y) (f64.const 1601)) (f64.const 400)))
        (f64.floor (f64.div (f64.sub (local.get $y) (f64.const 1901)) (f64.const 100))))))`

  ctx.core.stdlib['__date_make_day'] = `(func $__date_make_day (param $year f64) (param $month f64) (param $date f64) (result f64)
    (local $y f64) (local $m f64) (local $dt f64) (local $q f64) (local $ym f64) (local $mn f64)
    (local $mi i32) (local $leap f64) (local $day f64)
    (local.set $y (f64.trunc (local.get $year)))
    (local.set $m (f64.trunc (local.get $month)))
    (local.set $dt (f64.trunc (local.get $date)))
    (local.set $q (f64.floor (f64.div (local.get $m) (f64.const 12))))
    (local.set $ym (f64.add (local.get $y) (local.get $q)))
    (local.set $mn (f64.sub (local.get $m) (f64.mul (local.get $q) (f64.const 12))))
    (local.set $mi (i32.trunc_sat_f64_s (local.get $mn)))
    (local.set $leap
      (if (result f64)
        (f64.eq
          (f64.sub
            (call $__date_days_from_year (f64.add (local.get $ym) (f64.const 1)))
            (call $__date_days_from_year (local.get $ym)))
          (f64.const 366))
        (then (f64.const 1))
        (else (f64.const 0))))
    (if (i32.ge_s (local.get $mi) (i32.const 1)) (then (local.set $day (f64.const 31))))
    (if (i32.ge_s (local.get $mi) (i32.const 2)) (then (local.set $day (f64.add (f64.const 59) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 3)) (then (local.set $day (f64.add (f64.const 90) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 4)) (then (local.set $day (f64.add (f64.const 120) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 5)) (then (local.set $day (f64.add (f64.const 151) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 6)) (then (local.set $day (f64.add (f64.const 181) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 7)) (then (local.set $day (f64.add (f64.const 212) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 8)) (then (local.set $day (f64.add (f64.const 243) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 9)) (then (local.set $day (f64.add (f64.const 273) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 10)) (then (local.set $day (f64.add (f64.const 304) (local.get $leap)))))
    (if (i32.ge_s (local.get $mi) (i32.const 11)) (then (local.set $day (f64.add (f64.const 334) (local.get $leap)))))
    (f64.add
      (f64.add (call $__date_days_from_year (local.get $ym)) (local.get $day))
      (f64.sub (local.get $dt) (f64.const 1))))`

  ctx.core.stdlib['__date_make_time'] = `(func $__date_make_time (param $hour f64) (param $min f64) (param $sec f64) (param $ms f64) (result f64)
    (f64.add
      (f64.add
        (f64.mul (f64.trunc (local.get $hour)) (f64.const 3600000))
        (f64.mul (f64.trunc (local.get $min)) (f64.const 60000)))
      (f64.add
        (f64.mul (f64.trunc (local.get $sec)) (f64.const 1000))
        (f64.trunc (local.get $ms)))))`

  ctx.core.stdlib['__date_time_clip'] = `(func $__date_time_clip (param $time f64) (result f64)
    (if (result f64)
      (i32.or
        (f64.ne (local.get $time) (local.get $time))
        (f64.gt (f64.abs (local.get $time)) (f64.const ${MAX_TIME})))
      (then (f64.const nan))
      (else (f64.add (f64.trunc (local.get $time)) (f64.const 0)))))`

  ctx.core.stdlib['__date_utc'] = `(func $__date_utc (param $year f64) (param $month f64) (param $date f64) (param $hours f64) (param $minutes f64) (param $seconds f64) (param $ms f64) (result f64)
    (local $y f64)
    (local.set $y (f64.trunc (local.get $year)))
    (if
      (i32.and
        (f64.eq (local.get $y) (local.get $y))
        (i32.and (f64.ge (local.get $y) (f64.const 0)) (f64.le (local.get $y) (f64.const 99))))
      (then (local.set $y (f64.add (local.get $y) (f64.const 1900)))))
    (call $__date_time_clip
      (f64.add
        (f64.mul
          (call $__date_make_day (local.get $y) (local.get $month) (local.get $date))
          (f64.const ${MS_PER_DAY}))
        (call $__date_make_time (local.get $hours) (local.get $minutes) (local.get $seconds) (local.get $ms)))))`

  // The two decimal digits of $str at $i, or -1 (past the end $__char_at reads 0).
  ctx.core.stdlib['__date_digits2'] = `(func $__date_digits2 (param $str i64) (param $i i32) (result i32)
    (local $a i32) (local $b i32)
    (local.set $a (i32.sub (call $__char_at (local.get $str) (local.get $i)) (i32.const 48)))
    (local.set $b (i32.sub (call $__char_at (local.get $str) (i32.add (local.get $i) (i32.const 1))) (i32.const 48)))
    (if (i32.or (i32.gt_u (local.get $a) (i32.const 9)) (i32.gt_u (local.get $b) (i32.const 9)))
      (then (return (i32.const -1))))
    (i32.add (i32.mul (local.get $a) (i32.const 10)) (local.get $b)))`

  // HH:mm of $str at $i in minutes, or -1.
  ctx.core.stdlib['__date_hhmm'] = `(func $__date_hhmm (param $str i64) (param $i i32) (result i32)
    (local $h i32) (local $m i32)
    (local.set $h (call $__date_digits2 (local.get $str) (local.get $i)))
    (local.set $m (call $__date_digits2 (local.get $str) (i32.add (local.get $i) (i32.const 3))))
    (if (i32.or
          (i32.ne (call $__char_at (local.get $str) (i32.add (local.get $i) (i32.const 2))) (i32.const 58))
          (i32.or (i32.gt_u (local.get $h) (i32.const 24)) (i32.gt_u (local.get $m) (i32.const 59))))
      (then (return (i32.const -1))))
    (i32.add (i32.mul (local.get $h) (i32.const 60)) (local.get $m)))`

  // The Date Time String Format (ECMA-262 §21.4.1.32): YYYY[-MM[-DD]], the year
  // also as ±YYYYYY, then an optional THH:mm[:ss[.sss]] and Z or ±HH:mm. As in V8,
  // a space may stand for the T, and a fraction may have any number of digits, the
  // first three of them read. A time without an offset is local time, here UTC.
  ctx.core.stdlib['__date_parse_iso'] = `(func $__date_parse_iso (param $str i64) (result f64)
    (local $i i32) (local $c i32) (local $sign i32) (local $hi i32) (local $unit i32)
    (local $y i32) (local $m i32) (local $d i32) (local $min i32) (local $ms i32) (local $off i32)
    (local.set $m (i32.const 1))
    (local.set $d (i32.const 1))

    (local.set $sign (call $__char_at (local.get $str) (i32.const 0)))
    (if (i32.or (i32.eq (local.get $sign) (i32.const 43)) (i32.eq (local.get $sign) (i32.const 45)))
      (then
        (local.set $hi (call $__date_digits2 (local.get $str) (i32.const 1)))
        (local.set $i (i32.const 3))))
    (local.set $y (call $__date_digits2 (local.get $str) (local.get $i)))
    (local.set $c (call $__date_digits2 (local.get $str) (i32.add (local.get $i) (i32.const 2))))
    (if (i32.lt_s (i32.or (i32.or (local.get $hi) (local.get $y)) (local.get $c)) (i32.const 0))
      (then (return (f64.const nan))))
    (local.set $y (i32.add
      (i32.add (i32.mul (local.get $hi) (i32.const 10000)) (i32.mul (local.get $y) (i32.const 100)))
      (local.get $c)))
    (local.set $i (i32.add (local.get $i) (i32.const 4)))
    (if (i32.eq (local.get $sign) (i32.const 45))
      (then
        (if (i32.eqz (local.get $y)) (then (return (f64.const nan))))
        (local.set $y (i32.sub (i32.const 0) (local.get $y)))))

    (if (i32.eq (call $__char_at (local.get $str) (local.get $i)) (i32.const 45))
      (then
        (local.set $m (call $__date_digits2 (local.get $str) (i32.add (local.get $i) (i32.const 1))))
        (local.set $i (i32.add (local.get $i) (i32.const 3)))
        (if (i32.eq (call $__char_at (local.get $str) (local.get $i)) (i32.const 45))
          (then
            (local.set $d (call $__date_digits2 (local.get $str) (i32.add (local.get $i) (i32.const 1))))
            (local.set $i (i32.add (local.get $i) (i32.const 3)))))
        (if (i32.or
              (i32.gt_u (i32.sub (local.get $m) (i32.const 1)) (i32.const 11))
              (i32.gt_u (i32.sub (local.get $d) (i32.const 1)) (i32.const 30)))
          (then (return (f64.const nan))))))

    (local.set $c (call $__char_at (local.get $str) (local.get $i)))
    (if (i32.or (i32.eq (local.get $c) (i32.const 84)) (i32.eq (local.get $c) (i32.const 32)))
      (then
        (local.set $min (call $__date_hhmm (local.get $str) (i32.add (local.get $i) (i32.const 1))))
        (local.set $i (i32.add (local.get $i) (i32.const 6)))
        (if (i32.eq (call $__char_at (local.get $str) (local.get $i)) (i32.const 58))
          (then
            (local.set $c (call $__date_digits2 (local.get $str) (i32.add (local.get $i) (i32.const 1))))
            (if (i32.gt_u (local.get $c) (i32.const 59)) (then (return (f64.const nan))))
            (local.set $ms (i32.mul (local.get $c) (i32.const 1000)))
            (local.set $i (i32.add (local.get $i) (i32.const 3)))
            (if (i32.eq (call $__char_at (local.get $str) (local.get $i)) (i32.const 46))
              (then
                (local.set $unit (i32.const 1000))
                (loop $fraction
                  (local.set $i (i32.add (local.get $i) (i32.const 1)))
                  (local.set $c (i32.sub (call $__char_at (local.get $str) (local.get $i)) (i32.const 48)))
                  (if (i32.le_u (local.get $c) (i32.const 9))
                    (then
                      (local.set $unit (i32.div_u (local.get $unit) (i32.const 10)))
                      (local.set $ms (i32.add (local.get $ms) (i32.mul (local.get $c) (local.get $unit))))
                      (br $fraction))))
                (if (i32.eq (local.get $unit) (i32.const 1000)) (then (return (f64.const nan))))))))
        ;; 24:00 ends the day: no later time has the hour 24
        (if (i32.or
              (i32.lt_s (local.get $min) (i32.const 0))
              (i32.gt_s (i32.add (i32.mul (local.get $min) (i32.const 60000)) (local.get $ms)) (i32.const ${MS_PER_DAY})))
          (then (return (f64.const nan))))

        (local.set $sign (call $__char_at (local.get $str) (local.get $i)))
        (if (i32.eq (local.get $sign) (i32.const 90))
          (then (local.set $i (i32.add (local.get $i) (i32.const 1)))))
        (if (i32.or (i32.eq (local.get $sign) (i32.const 43)) (i32.eq (local.get $sign) (i32.const 45)))
          (then
            (local.set $off (call $__date_hhmm (local.get $str) (i32.add (local.get $i) (i32.const 1))))
            (if (i32.gt_u (local.get $off) (i32.const 1439)) (then (return (f64.const nan))))
            (if (i32.eq (local.get $sign) (i32.const 45))
              (then (local.set $off (i32.sub (i32.const 0) (local.get $off)))))
            (local.set $i (i32.add (local.get $i) (i32.const 6)))))))

    (if (i32.ne (local.get $i) (call $__str_length (local.get $str))) (then (return (f64.const nan))))
    (call $__date_time_clip
      (f64.add
        (f64.mul
          (call $__date_make_day
            (f64.convert_i32_s (local.get $y))
            (f64.convert_i32_s (i32.sub (local.get $m) (i32.const 1)))
            (f64.convert_i32_s (local.get $d)))
          (f64.const ${MS_PER_DAY}))
        (f64.convert_i32_s (i32.add
          (i32.mul (i32.sub (local.get $min) (local.get $off)) (i32.const 60000))
          (local.get $ms))))))`

  ctx.core.stdlib['__date_from_value'] = `(func $__date_from_value (param $v i64) (result f64)
    (local $f f64)
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (if (f64.eq (local.get $f) (local.get $f))
      (then (return (call $__date_time_clip (local.get $f)))))
    (if (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.STRING}))
      (then (return (call $__date_parse_iso (local.get $v)))))
    (call $__date_time_clip (call $__to_num (local.get $v))))`

  // ── Time decomposition (ECMA-262 §21.4.1) ────────────────────────────────

  ctx.core.stdlib['__date_day'] = `(func $__date_day (param $t f64) (result f64)
    (f64.floor (f64.div (local.get $t) (f64.const ${MS_PER_DAY}))))`

  ctx.core.stdlib['__date_time_within_day'] = `(func $__date_time_within_day (param $t f64) (result f64)
    (f64.sub (local.get $t) (f64.mul (call $__date_day (local.get $t)) (f64.const ${MS_PER_DAY}))))`

  ctx.core.stdlib['__date_weekday'] = `(func $__date_weekday (param $t f64) (result f64)
    (local $wd i32)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return (f64.const nan))))
    (local.set $wd (i32.rem_s (i32.add (i32.trunc_sat_f64_s (call $__date_day (local.get $t))) (i32.const 4)) (i32.const 7)))
    (if (i32.lt_s (local.get $wd) (i32.const 0)) (then (local.set $wd (i32.add (local.get $wd) (i32.const 7)))))
    (f64.convert_i32_s (local.get $wd)))`

  ctx.core.stdlib['__date_year_from_time'] = `(func $__date_year_from_time (param $t f64) (result f64)
    (local $day f64) (local $y f64)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return (f64.const nan))))
    (local.set $day (call $__date_day (local.get $t)))
    (local.set $y (f64.floor (f64.add (f64.const 1970) (f64.div (local.get $day) (f64.const 365.2425)))))
    (if (f64.gt (call $__date_days_from_year (local.get $y)) (local.get $day))
      (then (local.set $y (f64.sub (local.get $y) (f64.const 1)))))
    (if (f64.le (call $__date_days_from_year (f64.add (local.get $y) (f64.const 1))) (local.get $day))
      (then (local.set $y (f64.add (local.get $y) (f64.const 1)))))
    (local.get $y))`

  ctx.core.stdlib['__date_in_leap_year'] = `(func $__date_in_leap_year (param $t f64) (result f64)
    (local $y f64)
    (local.set $y (call $__date_year_from_time (local.get $t)))
    (if (result f64)
      (f64.eq (f64.sub (call $__date_days_from_year (f64.add (local.get $y) (f64.const 1))) (call $__date_days_from_year (local.get $y))) (f64.const 366))
      (then (f64.const 1))
      (else (f64.const 0))))`

  ctx.core.stdlib['__date_day_within_year'] = `(func $__date_day_within_year (param $t f64) (result f64)
    (f64.sub (call $__date_day (local.get $t)) (call $__date_days_from_year (call $__date_year_from_time (local.get $t)))))`

  ctx.core.stdlib['__date_month_from_time'] = `(func $__date_month_from_time (param $t f64) (result f64)
    (local $dwy i32) (local $leap i32) (local $m i32)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return (f64.const nan))))
    (local.set $dwy (i32.trunc_sat_f64_s (call $__date_day_within_year (local.get $t))))
    (local.set $leap (i32.trunc_sat_f64_s (call $__date_in_leap_year (local.get $t))))
    (local.set $m (i32.const 0))
    (if (i32.ge_s (local.get $dwy) (i32.const 31)) (then (local.set $m (i32.const 1))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 59) (local.get $leap))) (then (local.set $m (i32.const 2))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 90) (local.get $leap))) (then (local.set $m (i32.const 3))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 120) (local.get $leap))) (then (local.set $m (i32.const 4))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 151) (local.get $leap))) (then (local.set $m (i32.const 5))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 181) (local.get $leap))) (then (local.set $m (i32.const 6))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 212) (local.get $leap))) (then (local.set $m (i32.const 7))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 243) (local.get $leap))) (then (local.set $m (i32.const 8))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 273) (local.get $leap))) (then (local.set $m (i32.const 9))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 304) (local.get $leap))) (then (local.set $m (i32.const 10))))
    (if (i32.ge_s (local.get $dwy) (i32.add (i32.const 334) (local.get $leap))) (then (local.set $m (i32.const 11))))
    (f64.convert_i32_s (local.get $m)))`

  ctx.core.stdlib['__date_month_start'] = `(func $__date_month_start (param $month i32) (param $leap i32) (result i32)
    (if (i32.eq (local.get $month) (i32.const 0)) (then (return (i32.const 0))))
    (if (i32.eq (local.get $month) (i32.const 1)) (then (return (i32.const 31))))
    (if (i32.eq (local.get $month) (i32.const 2)) (then (return (i32.add (i32.const 59) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 3)) (then (return (i32.add (i32.const 90) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 4)) (then (return (i32.add (i32.const 120) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 5)) (then (return (i32.add (i32.const 151) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 6)) (then (return (i32.add (i32.const 181) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 7)) (then (return (i32.add (i32.const 212) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 8)) (then (return (i32.add (i32.const 243) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 9)) (then (return (i32.add (i32.const 273) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 10)) (then (return (i32.add (i32.const 304) (local.get $leap)))))
    (if (i32.eq (local.get $month) (i32.const 11)) (then (return (i32.add (i32.const 334) (local.get $leap)))))
    (i32.const 334))`

  ctx.core.stdlib['__date_date_from_time'] = `(func $__date_date_from_time (param $t f64) (result f64)
    (local $dwy i32) (local $m i32) (local $leap i32)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return (f64.const nan))))
    (local.set $dwy (i32.trunc_sat_f64_s (call $__date_day_within_year (local.get $t))))
    (local.set $m (i32.trunc_sat_f64_s (call $__date_month_from_time (local.get $t))))
    (local.set $leap (i32.trunc_sat_f64_s (call $__date_in_leap_year (local.get $t))))
    (f64.convert_i32_s (i32.add (i32.sub (local.get $dwy) (call $__date_month_start (local.get $m) (local.get $leap))) (i32.const 1))))`

  ctx.core.stdlib['__date_hour_from_time'] = `(func $__date_hour_from_time (param $t f64) (result f64)
    (f64.floor (f64.div (call $__date_time_within_day (local.get $t)) (f64.const 3600000))))`

  ctx.core.stdlib['__date_min_from_time'] = `(func $__date_min_from_time (param $t f64) (result f64)
    (f64.floor (f64.div (f64.sub (call $__date_time_within_day (local.get $t)) (f64.mul (call $__date_hour_from_time (local.get $t)) (f64.const 3600000))) (f64.const 60000))))`

  ctx.core.stdlib['__date_sec_from_time'] = `(func $__date_sec_from_time (param $t f64) (result f64)
    (f64.floor (f64.div (f64.sub (f64.sub (call $__date_time_within_day (local.get $t)) (f64.mul (call $__date_hour_from_time (local.get $t)) (f64.const 3600000))) (f64.mul (call $__date_min_from_time (local.get $t)) (f64.const 60000))) (f64.const 1000))))`

  ctx.core.stdlib['__date_ms_from_time'] = `(func $__date_ms_from_time (param $t f64) (result f64)
    (f64.sub (f64.sub (f64.sub (call $__date_time_within_day (local.get $t)) (f64.mul (call $__date_hour_from_time (local.get $t)) (f64.const 3600000))) (f64.mul (call $__date_min_from_time (local.get $t)) (f64.const 60000))) (f64.mul (call $__date_sec_from_time (local.get $t)) (f64.const 1000))))`

  // ── Setter helpers ────────────────────────────────────────────────────────

  ctx.core.stdlib['__date_set_time'] = `(func $__date_set_time (param $ptr i32) (param $day f64) (param $time f64) (result f64)
    (local $v f64)
    (local.set $v (call $__date_time_clip (f64.add (f64.mul (local.get $day) (f64.const ${MS_PER_DAY})) (local.get $time))))
    (f64.store (local.get $ptr) (local.get $v))
    (local.get $v))`

  // (the time value read was NaN: nothing is stored, whatever a `valueOf` stored since)
  const invalidStays = '(if (f64.ne (local.get $t) (local.get $t)) (then (return (local.get $t))))'
  ctx.core.stdlib['__date_set_utc_date'] = `(func $__date_set_utc_date (param $ptr i32) (param $t f64) (param $dt f64) (result f64)
    ${invalidStays}
    (call $__date_set_time (local.get $ptr)
      (call $__date_make_day (call $__date_year_from_time (local.get $t)) (call $__date_month_from_time (local.get $t)) (local.get $dt))
      (call $__date_time_within_day (local.get $t))))`

  ctx.core.stdlib['__date_set_utc_month'] = `(func $__date_set_utc_month (param $ptr i32) (param $t f64) (param $m f64) (param $dt f64) (result f64)
    ${invalidStays}
    (call $__date_set_time (local.get $ptr)
      (call $__date_make_day (call $__date_year_from_time (local.get $t)) (local.get $m) (local.get $dt))
      (call $__date_time_within_day (local.get $t))))`

  ctx.core.stdlib['__date_set_utc_full_year'] = `(func $__date_set_utc_full_year (param $ptr i32) (param $t f64) (param $y f64) (param $m f64) (param $dt f64) (result f64)
    (if (f64.ne (local.get $t) (local.get $t))
      (then (local.set $t (f64.const 0))))
    (call $__date_set_time (local.get $ptr)
      (call $__date_make_day (local.get $y) (local.get $m) (local.get $dt))
      (call $__date_time_within_day (local.get $t))))`

  ctx.core.stdlib['__date_set_utc_hours'] = `(func $__date_set_utc_hours (param $ptr i32) (param $t f64) (param $h f64) (param $m f64) (param $s f64) (param $ms f64) (result f64)
    ${invalidStays}
    (call $__date_set_time (local.get $ptr)
      (call $__date_day (local.get $t))
      (call $__date_make_time (local.get $h) (local.get $m) (local.get $s) (local.get $ms))))`

  ctx.core.stdlib['__date_set_utc_minutes'] = `(func $__date_set_utc_minutes (param $ptr i32) (param $t f64) (param $m f64) (param $s f64) (param $ms f64) (result f64)
    ${invalidStays}
    (call $__date_set_time (local.get $ptr)
      (call $__date_day (local.get $t))
      (call $__date_make_time (call $__date_hour_from_time (local.get $t)) (local.get $m) (local.get $s) (local.get $ms))))`

  ctx.core.stdlib['__date_set_utc_seconds'] = `(func $__date_set_utc_seconds (param $ptr i32) (param $t f64) (param $s f64) (param $ms f64) (result f64)
    ${invalidStays}
    (call $__date_set_time (local.get $ptr)
      (call $__date_day (local.get $t))
      (call $__date_make_time (call $__date_hour_from_time (local.get $t)) (call $__date_min_from_time (local.get $t)) (local.get $s) (local.get $ms))))`

  ctx.core.stdlib['__date_set_utc_milliseconds'] = `(func $__date_set_utc_milliseconds (param $ptr i32) (param $t f64) (param $ms f64) (result f64)
    ${invalidStays}
    (call $__date_set_time (local.get $ptr)
      (call $__date_day (local.get $t))
      (call $__date_make_time (call $__date_hour_from_time (local.get $t)) (call $__date_min_from_time (local.get $t)) (call $__date_sec_from_time (local.get $t)) (local.get $ms))))`

  // ── Digit formatters ──────────────────────────────────────────────────────

  ctx.core.stdlib['__date_write2'] = `(func $__date_write2 (param $buf i32) (param $v i32)
    (i32.store16 (local.get $buf) (i32.add (i32.const 48) (i32.div_u (local.get $v) (i32.const 10))))
    (i32.store16 (i32.add (local.get $buf) (i32.const 2)) (i32.add (i32.const 48) (i32.rem_u (local.get $v) (i32.const 10)))))`

  ctx.core.stdlib['__date_write3'] = `(func $__date_write3 (param $buf i32) (param $v i32)
    (local $d i32)
    (local.set $d (i32.div_u (local.get $v) (i32.const 100)))
    (i32.store16 (local.get $buf) (i32.add (i32.const 48) (local.get $d)))
    (local.set $v (i32.rem_u (local.get $v) (i32.const 100)))
    (local.set $d (i32.div_u (local.get $v) (i32.const 10)))
    (i32.store16 (i32.add (local.get $buf) (i32.const 2)) (i32.add (i32.const 48) (local.get $d)))
    (i32.store16 (i32.add (local.get $buf) (i32.const 4)) (i32.add (i32.const 48) (i32.rem_u (local.get $v) (i32.const 10)))))`

  ctx.core.stdlib['__date_write4'] = `(func $__date_write4 (param $buf i32) (param $v i32)
    (local $d i32)
    (local.set $d (i32.div_u (local.get $v) (i32.const 1000)))
    (i32.store16 (local.get $buf) (i32.add (i32.const 48) (local.get $d)))
    (local.set $v (i32.rem_u (local.get $v) (i32.const 1000)))
    (local.set $d (i32.div_u (local.get $v) (i32.const 100)))
    (i32.store16 (i32.add (local.get $buf) (i32.const 2)) (i32.add (i32.const 48) (local.get $d)))
    (local.set $v (i32.rem_u (local.get $v) (i32.const 100)))
    (local.set $d (i32.div_u (local.get $v) (i32.const 10)))
    (i32.store16 (i32.add (local.get $buf) (i32.const 4)) (i32.add (i32.const 48) (local.get $d)))
    (i32.store16 (i32.add (local.get $buf) (i32.const 6)) (i32.add (i32.const 48) (i32.rem_u (local.get $v) (i32.const 10)))))`

  // ── Name tables & fixed text ──────────────────────────────────────────────
  // 3-letter weekday/month names as generated if-chains of byte stores — one
  // table shared by toUTCString and toDateString.

  const name3 = (fn, names) => `(func $${fn} (param $p i32) (param $i i32)
    ${names.map((n, i) => `(if (i32.eq (local.get $i) (i32.const ${i}))
      (then
        (i32.store16 (local.get $p) (i32.const ${n.charCodeAt(0)}))
        (i32.store16 (i32.add (local.get $p) (i32.const 2)) (i32.const ${n.charCodeAt(1)}))
        (i32.store16 (i32.add (local.get $p) (i32.const 4)) (i32.const ${n.charCodeAt(2)}))))`).join('\n    ')})`

  ctx.core.stdlib['__date_wd_name'] = name3('__date_wd_name', ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'])
  ctx.core.stdlib['__date_mon_name'] = name3('__date_mon_name', ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'])

  // WAT fragment: store a fixed ASCII run at cursor $p, advance $p past it.
  const storeLit = (s) => {
    let out = ''
    for (let k = 0; k < s.length; k++)
      out += `(i32.store16 ${k ? `(i32.add (local.get $p) (i32.const ${k * 2}))` : '(local.get $p)'} (i32.const ${s.charCodeAt(k)}))\n    `
    return out + `(local.set $p (i32.add (local.get $p) (i32.const ${s.length * 2})))`
  }

  ctx.core.stdlib['__date_invalid_string'] = `(func $__date_invalid_string (result f64)
    (local $buf i32) (local $p i32)
    (local.set $buf (call $__alloc (i32.const 24)))
    (local.set $p (local.get $buf))
    ${storeLit('Invalid Date')}
    (call $__mkstr (local.get $buf) (i32.const 12)))`

  // ── toISOString ───────────────────────────────────────────────────────────

  ctx.core.stdlib['__date_to_iso_string'] = `(func $__date_to_iso_string (param $t f64) (result f64)
    (local $buf i32) (local $p i32) (local $year f64) (local $yv i32)
    (if (f64.ne (local.get $t) (local.get $t)) (then (call $${throwCodeName(ctx, ERR.DATE_INVALID_TIME)}) (unreachable)))
    (local.set $buf (call $__alloc (i32.const 80)))
    (local.set $p (local.get $buf))
    (local.set $year (call $__date_year_from_time (local.get $t)))
    (if (i32.and (f64.ge (local.get $year) (f64.const 0)) (f64.le (local.get $year) (f64.const 9999)))
      (then
        (call $__date_write4 (local.get $p) (i32.trunc_sat_f64_u (local.get $year)))
        (local.set $p (i32.add (local.get $p) (i32.const 8))))
      (else
        ;; expanded years (spec: DateString): explicit sign + 6-digit zero-padded
        (if (f64.lt (local.get $year) (f64.const 0))
          (then
            (i32.store16 (local.get $p) (i32.const 45))
            (local.set $year (f64.neg (local.get $year))))
          (else (i32.store16 (local.get $p) (i32.const 43))))
        (local.set $p (i32.add (local.get $p) (i32.const 2)))
        (local.set $yv (i32.trunc_sat_f64_u (local.get $year)))
        (call $__date_write2 (local.get $p) (i32.div_u (local.get $yv) (i32.const 10000)))
        (call $__date_write4 (i32.add (local.get $p) (i32.const 4)) (i32.rem_u (local.get $yv) (i32.const 10000)))
        (local.set $p (i32.add (local.get $p) (i32.const 12)))))
    (i32.store16 (local.get $p) (i32.const 45))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write2 (local.get $p) (i32.add (i32.trunc_sat_f64_s (call $__date_month_from_time (local.get $t))) (i32.const 1)))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    (i32.store16 (local.get $p) (i32.const 45))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_date_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    (i32.store16 (local.get $p) (i32.const 84))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_hour_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    (i32.store16 (local.get $p) (i32.const 58))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_min_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    (i32.store16 (local.get $p) (i32.const 58))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_sec_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    (i32.store16 (local.get $p) (i32.const 46))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write3 (local.get $p) (i32.trunc_sat_f64_s (call $__date_ms_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 6)))
    (i32.store16 (local.get $p) (i32.const 90))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__mkstr (local.get $buf) (i32.shr_u (i32.sub (local.get $p) (local.get $buf)) (i32.const 1))))`

  // ── toString ──────────────────────────────────────────────────────────────
  // Date.prototype.toString (21.4.4.41): DateString, a space, TimeString with
  // the UTC zone jz dates live in. (Joined by copies: a join in place is a store into what may
  // be older, and every frame and loop around a conversion would keep its memory for it.)
  ctx.core.stdlib['__date_to_string'] = `(func $__date_to_string (param $t f64) (result f64)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return (call $__date_invalid_string))))
    (call $__str_concat_raw_fresh
      (i64.reinterpret_f64 (call $__str_concat_raw_fresh
        (i64.reinterpret_f64 (call $__date_to_date_string (local.get $t)))
        (i64.reinterpret_f64 (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${ssoAux(1)}) (i32.const 32)))))
      (i64.reinterpret_f64 (call $__date_to_time_string (local.get $t)))))`

  // ── toUTCString ───────────────────────────────────────────────────────────

  ctx.core.stdlib['__date_to_utc_string'] = `(func $__date_to_utc_string (param $t f64) (result f64)
    (local $buf i32) (local $p i32) (local $year f64) (local $yv i32) (local $nd i32)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return (call $__date_invalid_string))))
    (local.set $buf (call $__alloc (i32.const 96)))
    (local.set $p (local.get $buf))
    (call $__date_wd_name (local.get $p) (i32.trunc_sat_f64_s (call $__date_weekday (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 6)))
    ${storeLit(', ')}
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_date_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    ${storeLit(' ')}
    (call $__date_mon_name (local.get $p) (i32.trunc_sat_f64_s (call $__date_month_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 6)))
    ${storeLit(' ')}
    (local.set $year (call $__date_year_from_time (local.get $t)))
    (if (f64.lt (local.get $year) (f64.const 0))
      (then
        (i32.store16 (local.get $p) (i32.const 45))
        (local.set $p (i32.add (local.get $p) (i32.const 2)))
        (local.set $year (f64.neg (local.get $year)))))
    (local.set $yv (i32.trunc_sat_f64_u (local.get $year)))
    (if (i32.le_u (local.get $yv) (i32.const 9999))
      (then
        (call $__date_write4 (local.get $p) (local.get $yv))
        (local.set $p (i32.add (local.get $p) (i32.const 8))))
      (else
        (local.set $nd (call $__itoa (local.get $yv) (local.get $p)))
        (local.set $p (i32.add (local.get $p) (i32.shl (local.get $nd) (i32.const 1))))))
    (i32.store16 (local.get $p) (i32.const 32))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_hour_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    (i32.store16 (local.get $p) (i32.const 58))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_min_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    (i32.store16 (local.get $p) (i32.const 58))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_sec_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    (i32.store16 (local.get $p) (i32.const 32))
    (i32.store16 (i32.add (local.get $p) (i32.const 2)) (i32.const 71))
    (i32.store16 (i32.add (local.get $p) (i32.const 4)) (i32.const 77))
    (i32.store16 (i32.add (local.get $p) (i32.const 6)) (i32.const 84))
    (local.set $p (i32.add (local.get $p) (i32.const 8)))
    (call $__mkstr (local.get $buf) (i32.shr_u (i32.sub (local.get $p) (local.get $buf)) (i32.const 1))))`

  // ── toDateString / toTimeString / toJSON ──────────────────────────────────
  // jz is UTC-only: the "local" date/time slices are the UTC ones and the zone
  // suffix is the fixed UTC designation — a documented divergence, same policy
  // as getHours ≡ getUTCHours.

  ctx.core.stdlib['__date_to_date_string'] = `(func $__date_to_date_string (param $t f64) (result f64)
    (local $buf i32) (local $p i32) (local $year f64) (local $yv i32) (local $nd i32)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return (call $__date_invalid_string))))
    (local.set $buf (call $__alloc (i32.const 64)))
    (local.set $p (local.get $buf))
    (call $__date_wd_name (local.get $p) (i32.trunc_sat_f64_s (call $__date_weekday (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 6)))
    ${storeLit(' ')}
    (call $__date_mon_name (local.get $p) (i32.trunc_sat_f64_s (call $__date_month_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 6)))
    ${storeLit(' ')}
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_date_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    ${storeLit(' ')}
    (local.set $year (call $__date_year_from_time (local.get $t)))
    (if (f64.lt (local.get $year) (f64.const 0))
      (then
        (i32.store16 (local.get $p) (i32.const 45))
        (local.set $p (i32.add (local.get $p) (i32.const 2)))
        (local.set $year (f64.neg (local.get $year)))))
    (local.set $yv (i32.trunc_sat_f64_u (local.get $year)))
    (if (i32.le_u (local.get $yv) (i32.const 9999))
      (then
        (call $__date_write4 (local.get $p) (local.get $yv))
        (local.set $p (i32.add (local.get $p) (i32.const 8))))
      (else
        (local.set $nd (call $__itoa (local.get $yv) (local.get $p)))
        (local.set $p (i32.add (local.get $p) (i32.shl (local.get $nd) (i32.const 1))))))
    (call $__mkstr (local.get $buf) (i32.shr_u (i32.sub (local.get $p) (local.get $buf)) (i32.const 1))))`

  ctx.core.stdlib['__date_to_time_string'] = `(func $__date_to_time_string (param $t f64) (result f64)
    (local $buf i32) (local $p i32)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return (call $__date_invalid_string))))
    (local.set $buf (call $__alloc (i32.const 96)))
    (local.set $p (local.get $buf))
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_hour_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    ${storeLit(':')}
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_min_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    ${storeLit(':')}
    (call $__date_write2 (local.get $p) (i32.trunc_sat_f64_s (call $__date_sec_from_time (local.get $t))))
    (local.set $p (i32.add (local.get $p) (i32.const 4)))
    ${storeLit(' GMT+0000 (Coordinated Universal Time)')}
    (call $__mkstr (local.get $buf) (i32.shr_u (i32.sub (local.get $p) (local.get $buf)) (i32.const 1))))`

  // Serialization protocol: invalid date → null (JSON.stringify emits null),
  // finite date → ISO string.
  ctx.core.stdlib['__date_to_json'] = `(func $__date_to_json (param $t f64) (result f64)
    (if (f64.ne (local.get $t) (local.get $t)) (then (return ${NULL_WAT})))
    (call $__date_to_iso_string (local.get $t)))`

  // === Minimal Date value object ===
  // Represented as PTR.OBJECT with a single f64 slot at offset 0 (the time value).
  // No schemaId (aux=0); dynamic property access falls through to undefined.

  ctx.core.emit['new.Date'] = (ms, month, date, hours, minutes, seconds, millis) => {
    let timeVal
    if (ms === undefined || ms === null) {
      const now = ctx.core.emit['Date.now']
      if (!now) throw new Error('Date constructor requires Date.now support')
      timeVal = now()
    } else if (!missingArg(month)) {
      inc('__date_utc')
      timeVal = typed(['call', '$__date_utc',
        asF64(dateArg(ms, NaN, true)),
        asF64(dateArg(month, 0)),
        asF64(dateArg(date, 1)),
        asF64(dateArg(hours, 0)),
        asF64(dateArg(minutes, 0)),
        asF64(dateArg(seconds, 0)),
        asF64(dateArg(millis, 0)),
      ], 'f64')
    } else {
      inc('__date_from_value')
      timeVal = typed(['call', '$__date_from_value', ['i64.reinterpret_f64', asF64(emit(ms))]], 'f64')
    }
    const out = allocPtr({ type: PTR.OBJECT, aux: dateSid(), len: 1, cap: 1, stride: 8, tag: 'date' })
    return typed(['block', ['result', 'f64'],
      out.init,
      ['f64.store', ['local.get', `$${out.local}`], timeVal],
      out.ptr], 'f64')
  }

  const dateLoadIR = d => typed(['f64.load', ['i32.wrap_i64', ['i64.reinterpret_f64', d]]], 'f64')
  const withIgnoredDateArgs = (dateExpr, ignored, build) => {
    const d = asF64(emit(dateExpr))
    if (!ignored.length) return build(d)
    const t = temp('dateCall')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, d],
      ...ignored.map(arg => ['drop', asF64(emit(arg))]),
      build(['local.get', `$${t}`])], 'f64')
  }
  const emitDateGetTime = (dateExpr, ...ignored) =>
    withIgnoredDateArgs(dateExpr, ignored, dateLoadIR)

  const emitDateSetTime = (dateExpr, ms) => {
    inc('__date_time_clip')
    // The receiver ahead of the argument (ECMA-262 13.3.6.1); the time clipped once into a temp: it
    // feeds both the store and the block's value, and one IR node in two places miscompiles
    // under CSE (it hoists the arg without emitting its local.set).
    const p = tempI32('dp'), t = temp('st')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${p}`, emitDatePtr(dateExpr)],
      ['local.set', `$${t}`, typed(['call', '$__date_time_clip', dateArg(ms, 0, true)], 'f64')],
      ['f64.store', ['local.get', `$${p}`], ['local.get', `$${t}`]],
      ['local.get', `$${t}`]], 'f64')
  }

  // The flat key serves erased receivers; tryGenericEmitter guards it with
  // PTR.OBJECT + dateSid before invoking this raw slot load.
  ctx.core.emit['.getTime'] = emitDateGetTime
  ctx.core.emit[`.${VAL.DATE}:getTime`] = emitDateGetTime

  // Type-qualified ONLY — unlike every other Date accessor above, `valueOf` is
  // NOT a Date-exclusive name: module/string.js's `bind('.valueOf', (val) =>
  // asF64(emit(val)))` registers the SAME flat `.valueOf` key as the generic
  // Object.prototype.valueOf-returns-receiver fallback that unknown-type-
  // receiver dispatch (emit.js tryRuntimePtrTypeFork's "generic (array-shaped)
  // emitter" arm, tryGenericEmitter, trySidecarToPrimitive) reads for EVERY
  // non-string/non-typed receiver whose static kind isn't proven — arrays,
  // plain objects, maps, sets. A receiver PROVEN to be VAL.DATE already
  // resolves through the type-qualified `.date:valueOf` entry below (see
  // tryStaticDispatch) without ever touching the flat key, so overwriting it
  // here bought Date nothing and broke every OTHER type's `.valueOf()` once
  // this module loads alongside module/string.js (the self-compile kernel
  // always links both) — `[1,2].valueOf()` silently returned `1` (element 0's
  // bits, read via emitDateGetTime's `f64.load` at the receiver's own base
  // address) instead of the array itself. Root-caused via kernel-parity's
  // near-empty self-compiled WAT-printer collapse (watr's print.js:
  // `node[i]?.valueOf?.() ?? node[i]` then `Array.isArray(sub)` — sub silently
  // became the sub-node's own tag string, its first element).
  ctx.core.emit[`.${VAL.DATE}:valueOf`] = emitDateGetTime

  ctx.core.emit['.setTime'] = emitDateSetTime
  ctx.core.emit[`.${VAL.DATE}:setTime`] = emitDateSetTime

  // ── UTC getter emit handlers ──────────────────────────────────────────────

  const emitDateLoad = (dateExpr) => dateLoadIR(asF64(emit(dateExpr)))

  const dateGetter = (fn) => (dateExpr, ...ignored) => {
    inc(fn)
    return withIgnoredDateArgs(dateExpr, ignored,
      d => typed(['call', `$${fn}`, dateLoadIR(d)], 'f64'))
  }

  ctx.core.emit['.getUTCFullYear'] = dateGetter('__date_year_from_time')
  ctx.core.emit[`.${VAL.DATE}:getUTCFullYear`] = ctx.core.emit['.getUTCFullYear']

  ctx.core.emit['.getUTCMonth'] = dateGetter('__date_month_from_time')
  ctx.core.emit[`.${VAL.DATE}:getUTCMonth`] = ctx.core.emit['.getUTCMonth']

  ctx.core.emit['.getUTCDate'] = dateGetter('__date_date_from_time')
  ctx.core.emit[`.${VAL.DATE}:getUTCDate`] = ctx.core.emit['.getUTCDate']

  ctx.core.emit['.getUTCDay'] = dateGetter('__date_weekday')
  ctx.core.emit[`.${VAL.DATE}:getUTCDay`] = ctx.core.emit['.getUTCDay']

  ctx.core.emit['.getUTCHours'] = dateGetter('__date_hour_from_time')
  ctx.core.emit[`.${VAL.DATE}:getUTCHours`] = ctx.core.emit['.getUTCHours']

  ctx.core.emit['.getUTCMinutes'] = dateGetter('__date_min_from_time')
  ctx.core.emit[`.${VAL.DATE}:getUTCMinutes`] = ctx.core.emit['.getUTCMinutes']

  ctx.core.emit['.getUTCSeconds'] = dateGetter('__date_sec_from_time')
  ctx.core.emit[`.${VAL.DATE}:getUTCSeconds`] = ctx.core.emit['.getUTCSeconds']

  ctx.core.emit['.getUTCMilliseconds'] = dateGetter('__date_ms_from_time')
  ctx.core.emit[`.${VAL.DATE}:getUTCMilliseconds`] = ctx.core.emit['.getUTCMilliseconds']

  // UTC-backed local getters. Full timezone-aware local time is intentionally
  // staged separately; these aliases make deterministic/server Date use cases
  // available without a timezone database.
  ctx.core.emit['.getFullYear'] = ctx.core.emit['.getUTCFullYear']
  ctx.core.emit[`.${VAL.DATE}:getFullYear`] = ctx.core.emit[`.${VAL.DATE}:getUTCFullYear`]

  ctx.core.emit['.getMonth'] = ctx.core.emit['.getUTCMonth']
  ctx.core.emit[`.${VAL.DATE}:getMonth`] = ctx.core.emit[`.${VAL.DATE}:getUTCMonth`]

  ctx.core.emit['.getDate'] = ctx.core.emit['.getUTCDate']
  ctx.core.emit[`.${VAL.DATE}:getDate`] = ctx.core.emit[`.${VAL.DATE}:getUTCDate`]

  ctx.core.emit['.getDay'] = ctx.core.emit['.getUTCDay']
  ctx.core.emit[`.${VAL.DATE}:getDay`] = ctx.core.emit[`.${VAL.DATE}:getUTCDay`]

  ctx.core.emit['.getHours'] = ctx.core.emit['.getUTCHours']
  ctx.core.emit[`.${VAL.DATE}:getHours`] = ctx.core.emit[`.${VAL.DATE}:getUTCHours`]

  ctx.core.emit['.getMinutes'] = ctx.core.emit['.getUTCMinutes']
  ctx.core.emit[`.${VAL.DATE}:getMinutes`] = ctx.core.emit[`.${VAL.DATE}:getUTCMinutes`]

  ctx.core.emit['.getSeconds'] = ctx.core.emit['.getUTCSeconds']
  ctx.core.emit[`.${VAL.DATE}:getSeconds`] = ctx.core.emit[`.${VAL.DATE}:getUTCSeconds`]

  ctx.core.emit['.getMilliseconds'] = ctx.core.emit['.getUTCMilliseconds']
  ctx.core.emit[`.${VAL.DATE}:getMilliseconds`] = ctx.core.emit[`.${VAL.DATE}:getUTCMilliseconds`]

  // ── UTC setter emit handlers ──────────────────────────────────────────────

  const emitDatePtr = (dateExpr) =>
    ['i32.wrap_i64', ['i64.reinterpret_f64', asF64(emit(dateExpr))]]

  // ECMA-262 21.4.4.20 to 21.4.4.28: the date and the arguments once, in their order, then the time value, then each
  // argument's ToNumber, which may run a `valueOf` that sets the same date.
  const PLAIN = new Set([VAL.NUMBER, VAL.STRING, VAL.BOOL, VAL.BIGINT])
  const mayRun = (node, v) => !(node === undefined || Array.isArray(node) && node[0] == null || PLAIN.has(valTypeOf(node)))
    && !(v.type === 'i32' && v.ptrKind == null) && typeof v.number !== 'function' && v.bigintRaw !== true
  const withDateSet = (dateExpr, fn, args, buildArgs) => {
    const p = tempI32('dp'), t = temp('dt')
    const ptr = () => ['local.get', `$${p}`]
    const time = () => typed(['local.get', `$${t}`], 'f64')
    const ahead = [], behind = []
    const values = args.map((arg, i) => {
      if (i > 0 && missingArg(arg)) return null
      const held = typed(['local.get', `$${temp(`da${i}`)}`], 'f64'), set = (v) => ['local.set', held[1], v]
      const v = arg === undefined ? null : emit(arg), late = mayRun(arg, v)
      ahead.push(set(late ? asF64(v) : dateArg(arg, 0, true, v)))
      if (late) behind.push(set(toNumF64(arg, held)))
      return held
    })
    inc(fn)
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${p}`, emitDatePtr(dateExpr)],
      ...ahead,
      ['local.set', `$${t}`, ['f64.load', ptr()]],
      ...behind,
      ['call', `$${fn}`, ptr(), time(), ...buildArgs(time, values)]], 'f64')
  }

  ctx.core.emit['.setUTCDate'] = (dateExpr, dt) =>
    withDateSet(dateExpr, '__date_set_utc_date', [dt], (_, [d]) => [d])
  ctx.core.emit[`.${VAL.DATE}:setUTCDate`] = ctx.core.emit['.setUTCDate']

  ctx.core.emit['.setUTCMonth'] = (dateExpr, month, dt) =>
    withDateSet(dateExpr, '__date_set_utc_month',
      [month, dt],
      (time, [m, d]) => [m, d ?? (inc('__date_date_from_time'), typed(['call', '$__date_date_from_time', time()], 'f64'))])
  ctx.core.emit[`.${VAL.DATE}:setUTCMonth`] = ctx.core.emit['.setUTCMonth']

  ctx.core.emit['.setUTCFullYear'] = (dateExpr, year, month, dt) =>
    withDateSet(dateExpr, '__date_set_utc_full_year',
      [year, month, dt],
      (time, [y, m, d]) => [
        y,
        m ?? (inc('__date_month_from_time'), typed(['if', ['result', 'f64'],
          ['f64.ne', time(), time()],
          ['then', ['f64.const', 0]],
          ['else', ['call', '$__date_month_from_time', time()]]], 'f64')),
        d ?? (inc('__date_date_from_time'), typed(['if', ['result', 'f64'],
          ['f64.ne', time(), time()],
          ['then', ['f64.const', 1]],
          ['else', ['call', '$__date_date_from_time', time()]]], 'f64')),
      ])
  ctx.core.emit[`.${VAL.DATE}:setUTCFullYear`] = ctx.core.emit['.setUTCFullYear']

  ctx.core.emit['.setUTCHours'] = (dateExpr, hour, min, sec, ms) =>
    withDateSet(dateExpr, '__date_set_utc_hours',
      [hour, min, sec, ms],
      (time, [h, m, s, msec]) => [
        h,
        m ?? (inc('__date_min_from_time'), typed(['call', '$__date_min_from_time', time()], 'f64')),
        s ?? (inc('__date_sec_from_time'), typed(['call', '$__date_sec_from_time', time()], 'f64')),
        msec ?? (inc('__date_ms_from_time'), typed(['call', '$__date_ms_from_time', time()], 'f64')),
      ])
  ctx.core.emit[`.${VAL.DATE}:setUTCHours`] = ctx.core.emit['.setUTCHours']

  ctx.core.emit['.setUTCMinutes'] = (dateExpr, min, sec, ms) =>
    withDateSet(dateExpr, '__date_set_utc_minutes',
      [min, sec, ms],
      (time, [m, s, msec]) => [
        m,
        s ?? (inc('__date_sec_from_time'), typed(['call', '$__date_sec_from_time', time()], 'f64')),
        msec ?? (inc('__date_ms_from_time'), typed(['call', '$__date_ms_from_time', time()], 'f64')),
      ])
  ctx.core.emit[`.${VAL.DATE}:setUTCMinutes`] = ctx.core.emit['.setUTCMinutes']

  ctx.core.emit['.setUTCSeconds'] = (dateExpr, sec, ms) =>
    withDateSet(dateExpr, '__date_set_utc_seconds',
      [sec, ms],
      (time, [s, msec]) => [
        s,
        msec ?? (inc('__date_ms_from_time'), typed(['call', '$__date_ms_from_time', time()], 'f64')),
      ])
  ctx.core.emit[`.${VAL.DATE}:setUTCSeconds`] = ctx.core.emit['.setUTCSeconds']

  ctx.core.emit['.setUTCMilliseconds'] = (dateExpr, ms) =>
    withDateSet(dateExpr, '__date_set_utc_milliseconds', [ms], (_, [msec]) => [msec])
  ctx.core.emit[`.${VAL.DATE}:setUTCMilliseconds`] = ctx.core.emit['.setUTCMilliseconds']

  // ── Stringification ───────────────────────────────────────────────────────

  ctx.core.emit['.toISOString'] = (dateExpr, ...ignored) => {
    inc('__date_to_iso_string')
    return withIgnoredDateArgs(dateExpr, ignored,
      d => typed(['call', '$__date_to_iso_string', dateLoadIR(d)], 'f64'))
  }
  ctx.core.emit[`.${VAL.DATE}:toISOString`] = ctx.core.emit['.toISOString']

  ctx.core.emit['.toUTCString'] = (dateExpr, ...ignored) => {
    inc('__date_to_utc_string')
    return withIgnoredDateArgs(dateExpr, ignored,
      d => typed(['call', '$__date_to_utc_string', dateLoadIR(d)], 'f64'))
  }
  ctx.core.emit[`.${VAL.DATE}:toUTCString`] = ctx.core.emit['.toUTCString']

  ctx.core.emit[`.${VAL.DATE}:toString`] = (dateExpr, ...ignored) => {
    inc('__date_to_string')
    return withIgnoredDateArgs(dateExpr, ignored,
      d => typed(['call', '$__date_to_string', dateLoadIR(d)], 'f64'))
  }
  // Date.prototype.valueOf (21.4.4.44): the time value.
  ctx.core.emit[`.${VAL.DATE}:valueOf`] = (dateExpr, ...ignored) =>
    withIgnoredDateArgs(dateExpr, ignored, d => dateLoadIR(d))

  ctx.core.emit['.toDateString'] = (dateExpr, ...ignored) => {
    inc('__date_to_date_string')
    return withIgnoredDateArgs(dateExpr, ignored,
      d => typed(['call', '$__date_to_date_string', dateLoadIR(d)], 'f64'))
  }
  ctx.core.emit[`.${VAL.DATE}:toDateString`] = ctx.core.emit['.toDateString']

  ctx.core.emit['.toTimeString'] = (dateExpr, ...ignored) => {
    inc('__date_to_time_string')
    return withIgnoredDateArgs(dateExpr, ignored,
      d => typed(['call', '$__date_to_time_string', dateLoadIR(d)], 'f64'))
  }
  ctx.core.emit[`.${VAL.DATE}:toTimeString`] = ctx.core.emit['.toTimeString']

  // (an object's own, which a program may write, is asked first: compile/emit/method-dispatch.js `forked`)
  ctx.core.emit['.toJSON'] = (dateExpr, ...ignored) => {
    inc('__date_to_json')
    return withIgnoredDateArgs(dateExpr, ignored,
      d => typed(['call', '$__date_to_json', dateLoadIR(d)], 'f64'))
  }
  ctx.core.emit[`.${VAL.DATE}:toJSON`] = ctx.core.emit['.toJSON']
}
