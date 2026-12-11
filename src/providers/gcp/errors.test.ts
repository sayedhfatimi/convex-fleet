/**
 * The GCP classifier's table. Codes are Google's documented ones (2026-12-11;
 * the `RESOURCE_*` operation-error spellings are inferred from the
 * operation codes' SCREAMING_SNAKE form): UNVERIFIED until the recording
 * run and the live test show which codes HTTP replies and operation errors
 * carry.
 */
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
  ["RESOURCE_ALREADY_EXISTS", 409, "unknown"],
  ["RESOURCE_OPERATION_RATE_EXCEEDED", 403, "rateLimited"],
  ["RESOURCE_NOT_READY", 400, "busy"],
  ["RESOURCE_IN_USE_BY_ANOTHER_RESOURCE", 400, "busy"],
  ["RESOURCE_NOT_FOUND", 404, "notFound"],
  ["backendError", 503, "transient"],
  ["internalError", 500, "transient"],
];

describe("GCP classify", () => {
  test.each(TABLE)("%s (HTTP %i) is %s", (code, status, cls) => {
    expect(classify({ status, code, message: "m" })).toBe(cls);
  });

  test("the quota refusal recorded live (Task 13, step 6) is quota", () => {
    // What the live test's adapter call threw for an n2-standard-32 past
    // the project's CPUS_ALL_REGIONS headroom (2026-12-11).
    expect(
      classify({
        status: 403,
        code: "QUOTA_EXCEEDED",
        message: "Quota 'CPUS_ALL_REGIONS' exceeded.  Limit: 32.0 globally.",
      }),
    ).toBe("quota");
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
