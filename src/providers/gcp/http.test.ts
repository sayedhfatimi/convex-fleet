/**
 * The GCP request layer and operation waits over `test/gcp.ts`'s stub.
 * Error bodies follow Google's documented JSON error shape (`error.code`,
 * `message`, `errors[].reason`, `status`, `details[]` `ErrorInfo`);
 * operations follow the `compute#operation` resource (zoneOperations
 * reference, 2026-12-11). Built from documented fields, UNVERIFIED until
 * the recording run.
 */
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  ACCESS_TOKEN,
  COMPUTE,
  doneOp,
  googleError,
  PROJECT,
  stub,
} from "../../../test/gcp.js";
import { isProviderCallError } from "../../shared/classify.js";
import { classify } from "./errors.js";
import {
  aggregatedPage,
  compute,
  google,
  lastSegment,
  listPage,
  orNull,
  regionOf,
  zoneOf,
} from "./http.js";
import { settle, waitBudget } from "./operations.js";

async function thrown(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("did not throw");
}

describe("compute", () => {
  test("calls the project's path with the bearer token and a JSON body", async () => {
    const { ctx } = stub([
      {
        method: "POST",
        path: "zones/us-central1-a/instances",
        body: { name: "x" },
        reply: { ok: 1 },
      },
    ]);
    expect(
      await compute(ctx, "POST", "zones/us-central1-a/instances", {
        body: { name: "x" },
      }),
    ).toEqual({ ok: 1 });
  });

  test("an endpoint replaces the Google host", async () => {
    const { ctx } = stub(
      [{ method: "GET", path: "global/firewalls/f1", reply: {} }],
      { endpoint: "http://127.0.0.1:9999/fake/" },
    );
    await compute(ctx, "GET", "global/firewalls/f1");
  });

  test("another project's path", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "/compute/v1/projects/debian-cloud/global/images/family/debian-12",
        reply: {},
      },
    ]);
    await compute(ctx, "GET", "global/images/family/debian-12", {
      project: "debian-cloud",
    });
  });

  test("the error's most specific code: ErrorInfo, then reason, then status", async () => {
    const info = {
      status: "PERMISSION_DENIED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "SERVICE_DISABLED",
          domain: "googleapis.com",
        },
      ],
    };
    const { ctx } = stub([
      {
        method: "GET",
        path: "zones/us-central1-a/instances/a",
        status: 403,
        reply: googleError(403, "accessNotConfigured", "API disabled", info),
      },
      {
        method: "GET",
        path: "zones/us-central1-a/instances/b",
        status: 403,
        reply: googleError(403, "quotaExceeded", "Quota 'CPUS' exceeded."),
      },
      {
        method: "GET",
        path: "zones/us-central1-a/instances/c",
        status: 404,
        reply: { error: { code: 404, message: "gone", status: "NOT_FOUND" } },
      },
    ]);
    const a = await thrown(
      compute(ctx, "GET", "zones/us-central1-a/instances/a"),
    );
    expect(a).toMatchObject({ status: 403, code: "SERVICE_DISABLED" });
    const b = await thrown(
      compute(ctx, "GET", "zones/us-central1-a/instances/b"),
    );
    expect(b).toMatchObject({ code: "quotaExceeded" });
    if (isProviderCallError(b)) expect(classify(b)).toBe("quota");
    const c = await thrown(
      compute(ctx, "GET", "zones/us-central1-a/instances/c"),
    );
    expect(c).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  test("a minted token is scrubbed from an error", async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign"],
    );
    const der = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", pair.privateKey),
    );
    const key = JSON.stringify({
      type: "service_account",
      project_id: PROJECT,
      private_key_id: "k1",
      private_key: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`,
      client_email: "sa@proj-1.iam.gserviceaccount.com",
    });
    const minted = "ya29.minted-token-not-in-credentials";
    const replies = [
      new Response(JSON.stringify({ access_token: minted, expires_in: 3600 })),
      new Response(
        JSON.stringify(googleError(400, "invalid", `echo Bearer ${minted}`)),
        { status: 400 },
      ),
    ];
    const ctx = {
      ...stub([]).ctx,
      credentials: { serviceAccountKey: key },
      fetch: (async () => replies.shift()) as unknown as typeof fetch,
    };
    const e = await thrown(compute(ctx, "GET", "global/images/i"));
    expect((e as Error).message).toContain("echo Bearer");
    expect((e as Error).message).not.toContain(minted);
  });

  test("the access token is scrubbed from an error", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/images/i",
        status: 400,
        reply: googleError(400, "invalid", `bad header Bearer ${ACCESS_TOKEN}`),
      },
    ]);
    const e = await thrown(compute(ctx, "GET", "global/images/i"));
    expect((e as Error).message).not.toContain(ACCESS_TOKEN);
  });

  test("Retry-After is read on a rate limit", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/images/i",
        status: 429,
        headers: { "retry-after": "7" },
        reply: googleError(429, "rateLimitExceeded", "slow down"),
      },
    ]);
    const e = await thrown(compute(ctx, "GET", "global/images/i"));
    expect(e).toMatchObject({ retryAfter: 7, code: "rateLimitExceeded" });
  });

  test("orNull: a 404 is null", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/images/i",
        status: 404,
        reply: googleError(404, "notFound", "not found"),
      },
    ]);
    expect(await orNull(compute(ctx, "GET", "global/images/i"))).toBe(null);
  });
});

describe("listings", () => {
  test("listPage reads items and nextPageToken", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/images",
        query: { maxResults: "500" },
        reply: { items: [{ name: "a" }], nextPageToken: "tok2" },
      },
      {
        method: "GET",
        path: "global/images",
        query: { maxResults: "500", pageToken: "tok2" },
        reply: { kind: "compute#imageList" },
      },
    ]);
    expect(await listPage(ctx, "global/images")).toEqual({
      items: [{ name: "a" }],
      cursor: "tok2",
    });
    // A page with no `items` is an empty listing (Google omits the key).
    expect(await listPage(ctx, "global/images", "tok2")).toEqual({
      items: [],
    });
  });

  test("a 2xx that isn't a list is a malformed reply, never an empty listing", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/images",
        query: { maxResults: "500" },
        reply: {},
      },
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply: { items: [] },
      },
    ]);
    expect(await thrown(listPage(ctx, "global/images"))).toMatchObject({
      status: 0,
      code: "malformed_reply",
    });
    expect(
      await thrown(aggregatedPage(ctx, "aggregated/instances", "instances")),
    ).toMatchObject({ code: "malformed_reply" });
  });

  test("aggregatedPage flattens scopes and skips warnings", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply: {
          kind: "compute#instanceAggregatedList",
          items: {
            "zones/us-central1-a": { instances: [{ name: "a" }] },
            "zones/us-central1-b": {
              warning: { code: "NO_RESULTS_ON_PAGE", message: "none" },
            },
            "zones/europe-west4-a": { instances: [{ name: "b" }] },
          },
          nextPageToken: "n",
        },
      },
    ]);
    expect(
      await aggregatedPage(ctx, "aggregated/instances", "instances"),
    ).toEqual({ items: [{ name: "a" }, { name: "b" }], cursor: "n" });
  });

  test("a scope warning UNREACHABLE is no empty scope", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply: {
          kind: "compute#instanceAggregatedList",
          items: {
            "zones/us-east1-c": {
              warning: { code: "UNREACHABLE", message: "unreachable" },
            },
          },
        },
      },
    ]);
    expect(
      await thrown(aggregatedPage(ctx, "aggregated/instances", "instances")),
    ).toMatchObject({ code: "incomplete_listing" });
  });

  test("an aggregated page with unreachable scopes is transient, never part of a list", async () => {
    const reply = {
      items: { "zones/us-central1-a": { instances: [] } },
      unreachables: ["zones/us-east1-b"],
    };
    const s = stub([
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply,
      },
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply,
      },
    ]);
    for (let n = 0; n < 2; n++) {
      const e = await thrown(
        aggregatedPage(s.ctx, "aggregated/instances", "instances"),
      );
      expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
      expect((e as Error).message).toMatch(/us-east1-b/);
    }
  });
});

describe("google", () => {
  test("refuses a URL that isn't an https Google API before sending the token", async () => {
    const { ctx } = stub([]);
    for (const url of [
      "http://cloudbilling.googleapis.com/v1/x",
      "https://evil.example/v1/x",
      "https://googleapis.com.evil.example/v1/x",
    ]) {
      expect(await thrown(google(ctx, url)), url).toMatchObject({
        data: { code: "VALIDATION" },
      });
    }
  });
});

describe("zones and regions", () => {
  test("a zone's region", () => {
    expect(regionOf("europe-west4-a")).toBe("europe-west4");
    expect(regionOf("northamerica-northeast1-c")).toBe(
      "northamerica-northeast1",
    );
  });
  test("anything that isn't a zone is VALIDATION", () => {
    for (const z of ["loc", "a/b", "us-central1", "../x", "US-CENTRAL1-A"]) {
      expect(() => zoneOf(z), z).toThrow(/is not a GCP zone/);
    }
    expect(zoneOf("us-central1-a")).toBe("us-central1-a");
  });
  test("an AI zone (`<region>-ai<n><letter>`, as Google documents them) is a zone", () => {
    for (const [zone, region] of [
      ["us-central1-ai1a", "us-central1"],
      ["europe-west4-ai1a", "europe-west4"],
      ["us-south1-ai1b", "us-south1"],
      ["us-west4-ai2b", "us-west4"],
    ]) {
      expect(zoneOf(zone as string)).toBe(zone);
      expect(regionOf(zone as string)).toBe(region);
    }
    for (const z of ["us-central1-ai", "us-central1-ai1", "us-central1-1a"]) {
      expect(() => zoneOf(z), z).toThrow(/is not a GCP zone/);
    }
  });
  test("a resource URL's last segment", () => {
    expect(lastSegment(`${COMPUTE}/projects/p/zones/us-central1-a`)).toBe(
      "us-central1-a",
    );
    expect(lastSegment(undefined)).toBe(undefined);
  });
});

describe("operations", () => {
  test("a DONE operation is returned as it is, with no wait", async () => {
    const { ctx } = stub([]);
    const op = doneOp({ zone: "us-central1-a" });
    expect(await settle(ctx, op as never)).toEqual(op);
  });

  test("waits on its zone, region or global scope until DONE", async () => {
    // Each wait seems to take ten seconds: no pause between them.
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => {
      clock += 10_000;
      return clock;
    });
    onTestFinished(() => spy.mockRestore());
    for (const [scope, path] of [
      [{ zone: "us-central1-a" }, "zones/us-central1-a/operations/op1/wait"],
      [{ region: "us-central1" }, "regions/us-central1/operations/op1/wait"],
      [{}, "global/operations/op1/wait"],
    ] as const) {
      const running = { ...doneOp(scope, "op1"), status: "RUNNING" };
      const { ctx } = stub([
        { method: "POST", path, reply: running },
        { method: "POST", path, reply: doneOp(scope, "op1") },
      ]);
      expect(await settle(ctx, running as never)).toMatchObject({
        status: "DONE",
      });
    }
  });

  test("an operation DONE with an error throws its first error's code", async () => {
    const failed = doneOp({ zone: "us-central1-a" }, "op2", {
      httpErrorStatusCode: 503,
      httpErrorMessage: "SERVICE UNAVAILABLE",
      error: {
        errors: [
          {
            code: "ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS",
            message:
              "The zone 'projects/proj-1/zones/us-central1-a' does not have enough resources available to fulfill the request.",
            errorDetails: [
              {
                errorInfo: {
                  reason: "cpu_availability",
                  domain: "compute.googleapis.com",
                  metadatas: { zone: "us-central1-a", vmType: "e2-micro" },
                },
              },
            ],
          },
        ],
      },
    });
    const { ctx } = stub([]);
    const e = await thrown(settle(ctx, failed as never));
    expect(e).toMatchObject({
      status: 503,
      code: "ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS",
    });
    if (isProviderCallError(e)) expect(classify(e)).toBe("capacity");
  });

  test("a quick reply that isn't DONE is followed by a pause", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const running = { ...doneOp({}, "op8"), status: "RUNNING" };
    const { ctx } = stub([
      { method: "POST", path: "global/operations/op8/wait", reply: running },
      {
        method: "POST",
        path: "global/operations/op8/wait",
        reply: doneOp({}, "op8"),
      },
    ]);
    const done = settle(ctx, running as never);
    await vi.advanceTimersByTimeAsync(1_999);
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toMatchObject({ status: "DONE" });
  });

  test("an error with no status is a 400", async () => {
    const failed = doneOp({}, "op3", {
      error: {
        errors: [{ code: "QUOTA_EXCEEDED", message: "Quota exceeded" }],
      },
    });
    const e = await thrown(settle(stub([]).ctx, failed as never));
    expect(e).toMatchObject({ status: 400, code: "QUOTA_EXCEEDED" });
  });

  test("waits share one budget per adapter call, never per action; past it, transient", async () => {
    const running = { ...doneOp({}, "op4"), status: "RUNNING" };
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const wait = {
        method: "POST",
        path: "global/operations/op4/wait",
        reply: running,
      };
      const { ctx } = stub([wait, wait, wait, wait]);
      // Each wait takes two minutes, as Google's does at most.
      const fetch = ctx.fetch;
      ctx.fetch = (async (...a: Parameters<typeof fetch>) => {
        clock += 2 * 60_000;
        return await fetch(...a);
      }) as typeof fetch;
      // One call's operations share its budget: two waits, then none left.
      const budget = waitBudget();
      const e = await thrown(settle(ctx, running as never, [], budget));
      expect(e).toMatchObject({ status: 0, code: "operation_pending" });
      if (isProviderCallError(e)) expect(classify(e)).toBe("transient");
      expect(
        await thrown(settle(ctx, running as never, [], budget)),
      ).toMatchObject({ code: "operation_pending" });
      // Another adapter call on the same context (the component passes one
      // per action) gets a whole budget of its own: it waits again.
      const fresh = await thrown(settle(ctx, running as never));
      expect(fresh).toMatchObject({ code: "operation_pending" });
    } finally {
      spy.mockRestore();
    }
  });

  test("a wait request that fails is ambiguous, never a refusal", async () => {
    const running = {
      ...doneOp({ zone: "us-central1-a" }, "op5"),
      status: "RUNNING",
    };
    for (const [status, reason] of [
      [403, "rateLimitExceeded"],
      [401, "authError"],
      [404, "notFound"],
    ] as const) {
      const { ctx } = stub([
        {
          method: "POST",
          path: "zones/us-central1-a/operations/op5/wait",
          status,
          reply: googleError(status, reason, `wait refused ${ACCESS_TOKEN}`),
        },
      ]);
      const e = await thrown(settle(ctx, running as never));
      expect(e, reason).toMatchObject({
        status: 0,
        code: "operation_wait_failed",
      });
      expect((e as Error).message).not.toContain(ACCESS_TOKEN);
    }
  });

  test("an operation error is scrubbed of the bearer token and the endpoint", async () => {
    const endpoint = "http://127.0.0.1:9999/secret-stand-in-path";
    const failed = doneOp({}, "op6", {
      error: {
        errors: [
          {
            code: "QUOTA_EXCEEDED",
            message: `quota ${ACCESS_TOKEN} at ${endpoint}`,
          },
        ],
      },
    });
    const e = await thrown(settle(stub([], { endpoint }).ctx, failed as never));
    expect((e as Error).message).not.toContain(ACCESS_TOKEN);
    expect((e as Error).message).not.toContain(endpoint);
  });

  test("a wait reply that isn't an operation is a malformed reply", async () => {
    const running = { ...doneOp({}, "op7"), status: "RUNNING" };
    const { ctx } = stub([
      { method: "POST", path: "global/operations/op7/wait", reply: [] },
    ]);
    expect(await thrown(settle(ctx, running as never))).toMatchObject({
      status: 0,
      code: "malformed_reply",
    });
  });
});
