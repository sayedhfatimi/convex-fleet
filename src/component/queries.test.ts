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

  test("every public function declares its return validator", () => {
    const modules = import.meta.glob(
      ["./*.ts", "!./*.test.ts", "!./convex.config.ts"],
      {
        eager: true,
      },
    ) as Record<string, Record<string, unknown>>;
    type Registered = {
      isPublic?: boolean;
      isQuery?: boolean;
      isMutation?: boolean;
      isAction?: boolean;
      exportReturns?: () => string | null | undefined;
    };
    const missing: string[] = [];
    let checked = 0;
    for (const [path, exports] of Object.entries(modules)) {
      for (const [name, value] of Object.entries(exports)) {
        const fn = value as Registered | null;
        if (typeof fn !== "function" && typeof fn !== "object") {
          continue;
        }
        if (!fn?.isPublic || !(fn.isQuery || fn.isMutation || fn.isAction)) {
          continue;
        }
        checked++;
        const returns = fn.exportReturns?.();
        // Convex exports a missing validator as the JSON text "null".
        if (returns == null || returns === "null") {
          missing.push(`${path}:${name}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(10);
    expect(missing).toEqual([]);
  });
});
