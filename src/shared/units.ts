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
