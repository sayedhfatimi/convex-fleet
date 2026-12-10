// Ported from convex-objects 0.1.2 (src/shared/units.test.ts), same author, Apache-2.0.
import { describe, expect, test } from "vitest";
import { parseDuration } from "./units.js";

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
