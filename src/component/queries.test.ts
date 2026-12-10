/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { register } from "../test.js";
import schema from "./schema.js";

describe("component", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('ping returns "ok"', async () => {
    const t = convexTest(schema, import.meta.glob("./**/*.ts"));
    const component = register(t, "fleet");
    const result = await t.query(component.queries.ping, {});
    expect(result).toBe("ok");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });
});
