import { describe, expect, test } from "vitest";
import {
  backoffMs,
  classifyByCode,
  defaultClassify,
  type ErrorClass,
  isProviderCallError,
  ProviderCallError,
  RETRY_BEHAVIOR,
  retryPolicy,
  settle,
} from "./classify.js";

const e = (status: number, code?: string) =>
  new ProviderCallError({ status, message: "m", ...(code ? { code } : {}) });

describe("defaultClassify", () => {
  test.each([
    [401, "credentials"],
    [403, "credentials"],
    [404, "notFound"],
    [409, "busy"],
    [423, "busy"],
    [429, "rateLimited"],
    [500, "transient"],
    [503, "transient"],
    [0, "transient"],
    [408, "transient"],
    [425, "transient"],
    [400, "validation"],
    [422, "validation"],
    [302, "unknown"],
  ] as const)("%i is %s", (status, cls) => {
    expect(defaultClassify({ status, message: "m" })).toBe(cls);
  });
});

describe("classifyByCode", () => {
  const codes = { out_of_stock: "capacity", locked: "busy" } as const;
  test("a known code wins over the status", () => {
    expect(
      classifyByCode(codes, { status: 503, code: "out_of_stock", message: "" }),
    ).toBe("capacity");
  });
  test("an unknown or absent code falls back", () => {
    expect(classifyByCode(codes, { status: 503, code: "x", message: "" })).toBe(
      "transient",
    );
    expect(classifyByCode(codes, { status: 404, message: "" })).toBe(
      "notFound",
    );
    expect(
      classifyByCode(codes, { status: 404, message: "" }, () => "unknown"),
    ).toBe("unknown");
  });
  test("prototype keys are not codes", () => {
    for (const code of [
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
    ]) {
      expect(
        classifyByCode(codes, { status: 500, code, message: "" }),
        code,
      ).toBe("transient");
    }
  });
});

describe("retryPolicy", () => {
  test("a create is never retried, whatever the class", () => {
    const classes: ErrorClass[] = [
      "capacity",
      "quota",
      "credentials",
      "validation",
      "rateLimited",
      "busy",
      "notFound",
      "transient",
      "unknown",
    ];
    for (const cls of classes) {
      expect(retryPolicy(cls, "create"), cls).toEqual({ retry: false });
    }
  });
  test("capacity on create is no-retry", () => {
    expect(retryPolicy("capacity", "create").retry).toBe(false);
  });
  test("a delete retries busy, transient and rate-limited: 8 attempts from 2 s", () => {
    for (const cls of ["busy", "transient", "rateLimited"] as const) {
      expect(retryPolicy(cls, "delete")).toEqual({
        retry: true,
        maxAttempts: 8,
        initialBackoffMs: 2000,
        base: 2,
      });
    }
    for (const cls of ["notFound", "credentials", "validation"] as const) {
      expect(retryPolicy(cls, "delete")).toEqual({ retry: false });
    }
  });
  test("a read retries transient and rate-limited: 5 attempts from 1 s", () => {
    for (const cls of ["transient", "rateLimited"] as const) {
      expect(retryPolicy(cls, "read")).toEqual({
        retry: true,
        maxAttempts: 5,
        initialBackoffMs: 1000,
        base: 2,
      });
    }
    expect(retryPolicy("busy", "read")).toEqual({ retry: false });
    expect(retryPolicy("notFound", "read")).toEqual({ retry: false });
  });
  test("the enqueue-time behaviour per operation", () => {
    expect(RETRY_BEHAVIOR.create).toBe(false);
    expect(RETRY_BEHAVIOR.delete).toEqual({
      maxAttempts: 8,
      initialBackoffMs: 2000,
      base: 2,
    });
    expect(RETRY_BEHAVIOR.read).toEqual({
      maxAttempts: 5,
      initialBackoffMs: 1000,
      base: 2,
    });
  });
  test("backoffMs doubles from the initial backoff", () => {
    const b = { maxAttempts: 8, initialBackoffMs: 2000, base: 2 };
    expect([1, 2, 3].map((n) => backoffMs(b, n))).toEqual([2000, 4000, 8000]);
  });
});

describe("settle", () => {
  test("throws the error itself for a retryable class", () => {
    const err = e(423);
    expect(() => settle(err, "busy", "delete")).toThrow(err);
  });
  test("returns the failure as data for the others", () => {
    const err = new ProviderCallError({
      status: 429,
      code: "slow_down",
      message: "too many",
      retryAfter: 3,
    });
    expect(settle(err, "rateLimited", "create")).toEqual({
      class: "rateLimited",
      status: 429,
      code: "slow_down",
      message: "too many",
      retryAfter: 3,
    });
    expect(settle(e(404), "notFound", "delete")).toEqual({
      class: "notFound",
      status: 404,
      message: "m",
    });
  });
});

describe("ProviderCallError", () => {
  test("is an Error carrying the reply's fields, and the guard knows it", () => {
    const err = new ProviderCallError({
      status: 503,
      code: "c",
      message: "down",
      retryAfter: 1,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("down");
    expect([err.status, err.code, err.retryAfter]).toEqual([503, "c", 1]);
    expect(isProviderCallError(err)).toBe(true);
    expect(isProviderCallError(new Error("x"))).toBe(false);
    expect(isProviderCallError({ status: 500, message: "x" })).toBe(false);
  });
  test("absent fields stay absent", () => {
    const err = e(500);
    expect("code" in err).toBe(false);
    expect("retryAfter" in err).toBe(false);
  });
});
