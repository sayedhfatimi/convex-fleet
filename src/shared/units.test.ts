// Ported from convex-objects 0.1.2 (src/shared/units.test.ts), same author, Apache-2.0.
import { describe, expect, test } from "vitest";
import {
  costUnits,
  formatCostUnits,
  isDecimal,
  parseDuration,
} from "./units.js";

describe("parseDuration", () => {
  test("units in seconds", () => {
    expect(parseDuration("30s")).toBe(30);
    expect(parseDuration("15m")).toBe(900);
    expect(parseDuration("1h")).toBe(3600);
    expect(parseDuration("7d")).toBe(604_800);
    expect(parseDuration(90)).toBe(90);
  });
  test("zero and junk throw", () => {
    expect(() => parseDuration("0s")).toThrow();
    expect(() => parseDuration("1w")).toThrow();
    expect(() => parseDuration(0)).toThrow();
  });
});

describe("cost arithmetic", () => {
  const cost = (price: { hourly?: string; monthly?: string }, ms: number) => {
    const units = costUnits(price, ms);
    return units === null ? null : formatCostUnits(units);
  };
  const HOUR = 3_600_000;

  test("hourly rate times duration, exact", () => {
    expect(cost({ hourly: "0.0080" }, 2 * HOUR)).toBe("0.016");
    expect(cost({ hourly: "0.0080" }, 0)).toBe("0");
    expect(cost({ hourly: "12" }, HOUR / 2)).toBe("6");
    // 0.1 + 0.2 is not 0.30000000000000004 here.
    const sum =
      (costUnits({ hourly: "0.1" }, HOUR) as bigint) +
      (costUnits({ hourly: "0.2" }, HOUR) as bigint);
    expect(formatCostUnits(sum)).toBe("0.3");
  });

  test("hourly wins; else monthly / 730", () => {
    expect(cost({ hourly: "0.01", monthly: "100" }, HOUR)).toBe("0.01");
    expect(cost({ monthly: "7.30" }, HOUR)).toBe("0.01");
    expect(cost({ monthly: "7.30" }, 730 * HOUR)).toBe("7.3");
  });

  test("rounded half up to six places once, after summing", () => {
    // 0.0080/h for 1 ms is 2.2e-9: rounds to 0 alone, but a million of them
    // sum exactly first.
    expect(cost({ hourly: "0.0080" }, 1)).toBe("0");
    const units = costUnits({ hourly: "0.0080" }, 1) as bigint;
    expect(formatCostUnits(units * 1_000_000n)).toBe("0.002222");
    expect(cost({ hourly: "0.0000005" }, HOUR)).toBe("0.000001");
    expect(cost({ hourly: "0.00000049" }, HOUR)).toBe("0");
  });

  test("not a decimal: no cost", () => {
    expect(cost({}, HOUR)).toBe(null);
    expect(cost({ hourly: "1e-3" }, HOUR)).toBe(null);
    expect(cost({ monthly: "-1" }, HOUR)).toBe(null);
    expect(isDecimal("0.0080")).toBe(true);
    expect(isDecimal(".5")).toBe(false);
  });
});
