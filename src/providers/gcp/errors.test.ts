import { describe, expect, test } from "vitest";
import type { ErrorClass } from "../../shared/classify.js";
import { classify } from "./errors.js";

/** [code, status, class]: each code against the status Google sends it with. */
const TABLE: [string, number, ErrorClass][] = [
  ["ZONE_RESOURCE_POOL_EXHAUSTED", 503, "capacity"],
  ["ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS", 503, "capacity"],
  ["REGION_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS", 503, "capacity"],
  ["QUOTA_EXCEEDED", 403, "quota"],
  ["quotaExceeded", 403, "quota"],
  ["rateLimitExceeded", 403, "rateLimited"],
  ["userRateLimitExceeded", 403, "rateLimited"],
  ["RATE_LIMIT_EXCEEDED", 429, "rateLimited"],
  ["alreadyExists", 409, "unknown"],
  ["resourceInUseByAnotherResource", 400, "busy"],
  ["resourceNotReady", 400, "busy"],
  ["conditionNotMet", 412, "busy"],
  ["notFound", 404, "notFound"],
  ["invalid", 400, "validation"],
  ["badRequest", 400, "validation"],
  ["forbidden", 403, "credentials"],
  ["insufficientPermissions", 403, "credentials"],
  ["PERMISSION_DENIED", 403, "credentials"],
  ["SERVICE_DISABLED", 403, "credentials"],
  ["invalid_grant", 400, "credentials"],
  ["unauthorized_client", 400, "credentials"],
  ["backendError", 503, "transient"],
  ["internalError", 500, "transient"],
];

describe("GCP classify", () => {
  test.each(TABLE)("%s (HTTP %i) is %s", (code, status, cls) => {
    expect(classify({ status, code, message: "m" })).toBe(cls);
  });

  test("POOL_CAPACITY_INSUFFICIENT is not capacity", () => {
    expect(
      classify({
        status: 400,
        code: "POOL_CAPACITY_INSUFFICIENT",
        message: "",
      }),
    ).toBe("validation");
  });

  test("an unknown code falls back to the status", () => {
    expect(classify({ status: 404, code: "somethingNew", message: "" })).toBe(
      "notFound",
    );
    expect(classify({ status: 0, message: "no reply" })).toBe("transient");
  });
});
