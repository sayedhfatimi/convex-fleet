// Ported from convex-objects 0.1.2 (src/shared/units.ts), same author, Apache-2.0.

const DURATION_UNITS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
};

/** A duration in seconds: `"30s"`, `"15m"`, `"1h"`, `"7d"`; bare numbers are seconds. Never zero. */
export function parseDuration(input: string | number): number {
  let seconds: number;
  if (typeof input === "number") {
    seconds = input;
  } else {
    const m = /^\s*(\d+(?:\.\d+)?)\s*([smhd]?)\s*$/i.exec(input);
    if (!m) throw new Error(`invalid duration: "${input}"`);
    seconds = Number(m[1]) * (DURATION_UNITS[m[2]?.toLowerCase() || "s"] ?? 1);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`invalid duration: "${input}"`);
  }
  return Math.round(seconds);
}

// ---------------------------------------------------------------------------
// Cost arithmetic: decimal strings in, decimal strings out, exact BigInt
// fixed point in between (never floats).
// ---------------------------------------------------------------------------

/** A monthly-only price is charged at `monthly / 730` per hour. */
export const HOURS_PER_MONTH = 730;
const MS_PER_HOUR = 3_600_000;
/** A rate's decimal places kept (beyond these it is rounded half up). */
const RATE_DIGITS = 20;
/**
 * A cost amount in units is `units / COST_DENOMINATOR` of the currency. The
 * denominator holds an hour in ms and a month in hours, so a rate times a
 * whole number of ms is exact, and so is any sum of them.
 */
const COST_DENOMINATOR =
  10n ** BigInt(RATE_DIGITS) * BigInt(MS_PER_HOUR) * BigInt(HOURS_PER_MONTH);
/** Decimal places a formatted cost is rounded to (half up). */
export const COST_DIGITS = 6;

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/** Whether a string is a non-negative decimal (`"0.0080"`, `"5"`). */
export function isDecimal(text: string): boolean {
  return DECIMAL.test(text);
}

/** `a / b` rounded half up, for non-negative `a` and positive `b`. */
function divideHalfUp(a: bigint, b: bigint): bigint {
  return (a * 2n + b) / (2n * b);
}

/** A decimal string times `10^RATE_DIGITS`; `null` unless it is a decimal. */
function scaled(text: string): bigint | null {
  const m = DECIMAL.exec(text);
  if (!m) return null;
  const whole = m[1] as string;
  const frac = m[2] ?? "";
  const digits = BigInt(`${whole}${frac}`);
  const shift = RATE_DIGITS - frac.length;
  return shift >= 0
    ? digits * 10n ** BigInt(shift)
    : divideHalfUp(digits, 10n ** BigInt(-shift));
}

/**
 * What a price costs over `ms` milliseconds, in exact units (see
 * `formatCostUnits`): `hourly` where given, else `monthly / 730` per hour;
 * `null` when neither is a decimal string. No monthly cap is applied.
 */
export function costUnits(
  price: { hourly?: string; monthly?: string },
  ms: number,
): bigint | null {
  const duration = BigInt(Math.max(0, Math.round(ms)));
  const hourly = price.hourly === undefined ? null : scaled(price.hourly);
  if (hourly !== null) return hourly * duration * BigInt(HOURS_PER_MONTH);
  const monthly = price.monthly === undefined ? null : scaled(price.monthly);
  return monthly === null ? null : monthly * duration;
}

/**
 * Units (summed from `costUnits`) as a decimal string, rounded half up to
 * `COST_DIGITS` places, without trailing zeros: `"0.016"`, `"1.234"`, `"0"`.
 */
export function formatCostUnits(units: bigint): string {
  const rounded = divideHalfUp(
    units * 10n ** BigInt(COST_DIGITS),
    COST_DENOMINATOR,
  );
  const text = rounded.toString().padStart(COST_DIGITS + 1, "0");
  const whole = text.slice(0, -COST_DIGITS);
  const frac = text.slice(-COST_DIGITS).replace(/0+$/, "");
  return frac === "" ? whole : `${whole}.${frac}`;
}
