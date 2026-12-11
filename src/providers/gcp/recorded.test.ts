/**
 * The GCP adapter over replies recorded from Compute Engine (Task 12's
 * recording run, 2026-12-11, `gcloud … --log-http` in us-central1, then
 * redacted per `test/fixtures/README.md`): `test/fixtures/gcp/*.recorded.json`.
 * Each one runs through the adapter's own reading of it, so the shapes the
 * documented-field fixtures assumed are checked against what Google sends.
 * The recording's resources were named `cflt-rec-*` and carried the live
 * test's fleet id `livetest`.
 */
import { describe, expect, test } from "vitest";
import { type Expected, fx, stub } from "../../../test/gcp.js";
import { isProviderCallError } from "../../shared/classify.js";
import { GCP_CAPABILITIES } from "./capabilities.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls, rulesFor } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { type Operation, settle } from "./operations.js";
import { makeServers } from "./servers.js";

const servers = makeServers(GCP_CAPABILITIES);
const rec = (name: string) => `${name}.recorded`;
const get = (path: string, reply: string, status?: number): Expected => ({
  method: "GET",
  path,
  reply: rec(reply),
  ...(status === undefined ? {} : { status }),
});

describe("recorded replies", () => {
  test("an instance: running, terminated, and not found", async () => {
    const path = "zones/us-central1-a/instances/cflt-rec-1";
    const { ctx } = stub([
      get(path, "instancesGet"),
      get(path, "instancesGet.terminated"),
      get(path, "instancesGet.notFound", 404),
      { ...get(path, "instancesGet.notFound", 404), method: "DELETE" },
    ]);
    expect(await servers.get(ctx, "us-central1-a/cflt-rec-1")).toMatchObject({
      providerId: "us-central1-a/cflt-rec-1",
      location: "us-central1-a",
      serverType: "e2-micro",
      state: "running",
      ipv4: expect.stringMatching(/^203\.0\.113\./),
      carrier: { fleetId: "livetest", token: "rec0000000000001" },
    });
    expect((await servers.get(ctx, "us-central1-a/cflt-rec-1"))?.state).toBe(
      "off",
    );
    expect(await servers.get(ctx, "us-central1-a/cflt-rec-1")).toBe(null);
    const e = await servers
      .delete(ctx, "us-central1-a/cflt-rec-1")
      .catch((x: unknown) => x);
    expect(isProviderCallError(e) && classify(e)).toBe("notFound");
    expect(e).toMatchObject({ code: "notFound" });
  });

  test("the aggregated instance list skips its warning scopes", async () => {
    const { ctx } = stub([
      {
        ...get("aggregated/instances", "instancesAggregatedList"),
        query: { maxResults: "500", returnPartialSuccess: "true" },
      },
    ]);
    const page = await servers.list(ctx, {});
    expect(page.items.map((s) => s.providerId)).toEqual([
      "us-central1-a/cflt-rec-1",
    ]);
  });

  test("an accepted insert's operation, waited on until done", async () => {
    const op = fx(rec("instancesInsert")) as Operation;
    expect(op.status).toBe("PENDING");
    const { ctx } = stub([
      {
        method: "POST",
        path: `zones/us-central1-a/operations/${op.name}/wait`,
        reply: rec("operationsWait.zone"),
      },
    ]);
    expect(await settle(ctx, op)).toMatchObject({ status: "DONE" });
    // Every other recorded operation reply has the shape `settle` reads.
    for (const name of [
      "instancesSetTags",
      "instancesSetLabels",
      "instancesStop",
      "instancesStart",
      "instancesReset",
      "instancesDelete",
      "imagesInsert",
      "addressesInsert",
      "firewallsInsert",
      "firewallsPatch",
      "operationsWait.global",
      "operationsWait.region",
    ]) {
      const o = fx(rec(name)) as Operation;
      expect(typeof o.name, name).toBe("string");
      expect(["PENDING", "RUNNING", "DONE"], name).toContain(o.status);
      expect(o.error, name).toBeUndefined();
    }
  });

  test("an address: its region, its carrier in the name; already exists is ambiguous", async () => {
    const name = "cflt-rec-ip-cf-livetest-rec0000000000003";
    const { ctx } = stub([
      get(`regions/us-central1/addresses/${name}`, "addressesGet"),
      {
        ...get("aggregated/addresses", "addressesAggregatedList"),
        query: { maxResults: "500", returnPartialSuccess: "true" },
      },
    ]);
    expect(await reservedIps.get(ctx, `us-central1/${name}`)).toMatchObject({
      providerId: `us-central1/${name}`,
      location: "us-central1",
      ip: expect.stringMatching(/^203\.0\.113\./),
      carrier: { fleetId: "livetest", token: "rec0000000000003" },
    });
    expect((await reservedIps.list(ctx, {})).items).toHaveLength(1);
    const exists = fx(rec("addressesInsert.alreadyExists")) as {
      error: { errors: { reason: string }[] };
    };
    expect(exists.error.errors[0]?.reason).toBe("alreadyExists");
    expect(classify({ status: 409, code: "alreadyExists", message: "" })).toBe(
      "unknown",
    );
  });

  test("an image keeps the labels it was inserted with", async () => {
    const { ctx } = stub([
      get("global/images/cflt-rec-img", "imagesGet"),
      { ...get("global/images", "imagesList"), query: { maxResults: "500" } },
    ]);
    expect(await images.get(ctx, "cflt-rec-img")).toMatchObject({
      state: "available",
      carrier: { fleetId: "livetest", token: "rec0000000000002" },
      labels: {
        "convex-fleet-fleet": "livetest",
        "convex-fleet-token": "rec0000000000002",
      },
    });
    expect((await images.list(ctx, {})).items).toHaveLength(1);
  });

  test("GCP echoes a rule as rulesFor writes it, so update leaves it alone", async () => {
    // The recorded deny-all (IPv6, ::/0 on the default network: accepted)
    // and allow-all egress, renamed into a group: what Google echoes back
    // must compare equal to what rulesFor would send.
    const selector = "convex-fleet-fw-rec0000000000004";
    const description = "web-cf-livetest-rec0000000000004";
    const want = rulesFor(selector, description, { inbound: [] });
    const as = (recorded: string, name: string) => {
      const r = fx(rec(recorded)) as Record<string, unknown>;
      return { ...r, name, description, targetTags: [selector] };
    };
    const echoed = want.map((w) =>
      as(
        w.direction === "EGRESS" ? "firewallsGet.egress" : "firewallsGet.v6",
        w.name,
      ),
    );
    // The v4 rules differ from the recorded v6 ones only in their range.
    for (const [n, w] of want.entries()) {
      const e = echoed[n] as Record<string, unknown>;
      if (w.sourceRanges) e.sourceRanges = w.sourceRanges;
      if (w.destinationRanges) e.destinationRanges = w.destinationRanges;
    }
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/firewalls",
        query: { maxResults: "500" },
        reply: { kind: "compute#firewallList", items: echoed },
      },
    ]);
    await firewalls.update(ctx, selector, { inbound: [] });
  });

  test("the recorded firewall list: the default network's rules, alone and carrier-less", async () => {
    const { ctx } = stub([
      {
        ...get("global/firewalls", "firewallsList"),
        query: { maxResults: "500" },
      },
    ]);
    const { items } = await firewalls.list(ctx, {});
    const defaults = items.filter((f) => f.providerId.startsWith("default-"));
    expect(defaults.map((f) => f.providerId).sort()).toEqual([
      "default-allow-icmp",
      "default-allow-internal",
      "default-allow-rdp",
      "default-allow-ssh",
    ]);
    for (const f of defaults) expect(f.carrier).toBe(null);
  });

  test("the catalog: zones, the project's quotas, and a page of machine types", async () => {
    const page = fx(rec("machineTypesAggregatedList")) as Record<
      string,
      unknown
    >;
    // The recorded first page of many: read as the last, so it is whole.
    delete page.nextPageToken;
    const { ctx, warnings } = stub([
      {
        ...get("zones", "zonesList"),
        query: { maxResults: "500" },
      },
      get("/compute/v1/projects/proj-1", "projectsGet"),
      {
        method: "GET",
        path: "aggregated/machineTypes",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply: page,
      },
      {
        method: "GET",
        host: "cloudbilling.googleapis.com",
        path: "/v1/services/6F81-5844-456A/skus",
        query: { currencyCode: "USD", pageSize: "5000" },
        status: 403,
        reply: {
          error: {
            code: 403,
            message: "Cloud Billing API has not been used in project",
            status: "PERMISSION_DENIED",
          },
        },
      },
    ]);
    const zones = await catalog.locations(ctx);
    expect(zones.map((z) => z.code)).toContain("us-central1-a");
    const quotas = (await catalog.quotas?.(ctx)) ?? [];
    expect(quotas.map((q) => q.name)).toEqual(
      expect.arrayContaining(["CPUS_ALL_REGIONS", "FIREWALLS", "IMAGES"]),
    );
    const types = await catalog.types(ctx, {});
    const micro = types.find((t) => t.type === "e2-micro");
    if (micro !== undefined) {
      expect(micro).toMatchObject({ cpus: 2, memoryMb: 1024, arch: "x86" });
    }
    expect(types.length).toBeGreaterThan(10);
    for (const t of types) {
      expect(Number.isInteger(t.cpus), t.type).toBe(true);
      expect(t.locations.length, t.type).toBeGreaterThan(0);
    }
    // The billing refusal priced nothing and said so.
    expect(warnings.join("\n")).toMatch(/price/i);
  });

  // Live finding (Task 13, step 2): a reserved IP bound again right after
  // its server's delete was refused, the old instance still holding it
  // while its delete ran. A delete now waits on its operation.
  test("a server's delete waits until Google has deleted it, so its IP can be bound again", async () => {
    const accepted = fx(rec("instancesDelete.running")) as Operation;
    expect(accepted.status).not.toBe("DONE");
    const path = "zones/us-central1-a/instances/cflt-rec-a";
    const { ctx } = stub([
      { method: "DELETE", path, reply: rec("instancesDelete.running") },
      {
        method: "POST",
        path: `zones/us-central1-a/operations/${accepted.name}/wait`,
        reply: rec("operationsWait.zone.delete"),
      },
    ]);
    await servers.delete(ctx, "us-central1-a/cflt-rec-a");
  });

  test("binding an address its old server still holds is refused as validation", () => {
    const body = fx(rec("instancesInsert.ipInUse")) as {
      error: { code: number; message: string; errors: { reason: string }[] };
    };
    expect(body.error.errors[0]?.reason).toBe("invalidResourceUsage");
    expect(
      classify({
        status: body.error.code,
        code: "invalidResourceUsage",
        message: body.error.message,
      }),
    ).toBe("validation");
  });
});
