/**
 * The GCP adapter's catalog (locations, types with prices, quotas) over
 * `test/gcp.ts`'s stub.
 *
 * Fixtures (`test/fixtures/gcp/`) are built from the documented fields of
 * the Compute Engine v1 and Cloud Billing Catalog v1 REST references (read
 * 2026-12-11), not recorded: UNVERIFIED until the recording run replaces
 * them (plan Contract 17 (a) fallback). Sample values throughout.
 * - `zonesList`: `zones.list`'s `compute#zoneList`, three zones `UP` and
 *   one `DOWN`.
 * - `machineTypesAggregatedList`: `machineTypes.aggregatedList`'s
 *   `compute#machineTypeAggregatedList` over three zones and a
 *   `NO_RESULTS_ON_PAGE` warning scope: a shared-core type
 *   (`isSharedCpu`), x86 types, an `ARM64` type, an arm type with no
 *   `architecture` field, a type with `accelerators`, and a type
 *   `deprecated` in every zone it is in (each zone its own dates).
 * - `projectsGet`: `projects.get`'s `compute#project` with its `quotas[]`
 *   (`metric`, `limit`, `usage`).
 * - `servicesSkusList`: Compute Engine's `services.skus.list` page (see
 *   `pricing.test.ts`'s header).
 * - `regionsGet.quotaWarning`: `regions.get`'s `compute#region` with an
 *   empty `quotas[]` and its documented `quotaStatusWarning` (`code`,
 *   `message`, `data[]`; sample values).
 * - `regionsGet.recorded`: recorded (`test/fixtures/README.md`), us-central1
 *   with its 113 region quotas.
 */
import { describe, expect, test } from "vitest";
import {
  type Expected,
  fx,
  googleError,
  PROJECT,
  stub,
} from "../../../test/gcp.js";
import { MAY_BE_INCOMPLETE } from "../../shared/paging.js";
import type { CatalogType } from "../types.js";
import { catalog, TYPES_PAGE_CAP } from "./catalog.js";

const zones = (over: Partial<Expected> = {}): Expected => ({
  method: "GET",
  path: "zones",
  query: { maxResults: "500" },
  reply: "zonesList",
  ...over,
});

const machineTypes = (
  over: Partial<Expected> = {},
  pageToken?: string,
): Expected => ({
  method: "GET",
  path: "aggregated/machineTypes",
  query: {
    maxResults: "500",
    returnPartialSuccess: "true",
    ...(pageToken === undefined ? {} : { pageToken }),
  },
  reply: "machineTypesAggregatedList",
  ...over,
});

const skus = (over: Partial<Expected> = {}): Expected => ({
  method: "GET",
  host: "cloudbilling.googleapis.com",
  path: "/v1/services/6F81-5844-456A/skus",
  query: { currencyCode: "USD", pageSize: "5000" },
  reply: "servicesSkusList",
  ...over,
});

const byType = (types: CatalogType[]) =>
  Object.fromEntries(types.map((t) => [t.type, t]));

const ms = (iso: string) => Date.parse(iso);

describe("locations", () => {
  test("zones that are UP, each a location taking a boot script", async () => {
    const { ctx } = stub([zones()]);
    expect(await catalog.locations(ctx)).toEqual([
      { code: "us-central1-a", bootScript: true },
      { code: "us-central1-b", bootScript: true },
      { code: "europe-west4-a", bootScript: true },
    ]);
  });

  test("every page is read", async () => {
    const all = fx("zonesList") as { items: unknown[] };
    const { ctx } = stub([
      zones({
        reply: {
          kind: "compute#zoneList",
          items: all.items.slice(0, 2),
          nextPageToken: "z2",
        },
      }),
      zones({
        query: { maxResults: "500", pageToken: "z2" },
        reply: { kind: "compute#zoneList", items: all.items.slice(2) },
      }),
    ]);
    expect((await catalog.locations(ctx)).map((l) => l.code)).toEqual([
      "us-central1-a",
      "us-central1-b",
      "europe-west4-a",
    ]);
  });
});

describe("types", () => {
  test("one type per name, its zones, specs, arch, family and prices", async () => {
    const s = stub([machineTypes(), skus()]);
    const types = await catalog.types(s.ctx, {});
    expect(types.map((t) => t.type)).toEqual([
      "a2-highgpu-1g",
      "c4a-standard-1",
      "e2-micro",
      "e2-standard-2",
      "n1-standard-1",
      "n2-standard-2",
      "t2a-standard-1",
    ]);
    const t = byType(types);
    // Priced in every zone it is in: complete.
    expect(t["e2-standard-2"]).toEqual({
      type: "e2-standard-2",
      cpus: 2,
      memoryMb: 8192,
      arch: "x86",
      family: "e2",
      locations: [
        { code: "us-central1-a", available: null, hourly: "0.06701142" },
        { code: "us-central1-b", available: null, hourly: "0.06701142" },
        { code: "europe-west4-a", available: null, hourly: "0.073762" },
      ],
      currency: "USD",
      pricesComplete: true,
    });
    // An ambiguous RAM SKU in europe-west4: priced elsewhere, incomplete.
    expect(t["n2-standard-2"]?.locations).toEqual([
      { code: "us-central1-a", available: null, hourly: "0.097118" },
      { code: "us-central1-b", available: null, hourly: "0.097118" },
      { code: "europe-west4-a", available: null },
    ]);
    expect(t["n2-standard-2"]?.pricesComplete).toBe(false);
    // Shared-core: unpriced in this release.
    expect(t["e2-micro"]?.locations).toEqual([
      { code: "us-central1-a", available: null },
      { code: "us-central1-b", available: null },
    ]);
    expect(t["e2-micro"]?.pricesComplete).toBe(false);
    // Bundled accelerators: unpriced, though its family has SKUs.
    expect(t["a2-highgpu-1g"]).toMatchObject({
      cpus: 12,
      memoryMb: 87040,
      arch: "x86",
      family: "a2",
      locations: [{ code: "us-central1-a", available: null }],
      pricesComplete: false,
    });
    // Arm from the `architecture` field, and from the family table.
    expect(t["t2a-standard-1"]).toMatchObject({ arch: "arm", family: "t2a" });
    expect(t["c4a-standard-1"]).toMatchObject({
      arch: "arm",
      family: "c4a",
      pricesComplete: false,
    });
    // No monthly price, no disk.
    for (const type of types) {
      expect(type.diskGb).toBeUndefined();
      for (const l of type.locations) expect(l.monthly).toBeUndefined();
    }
    // One warning names what is unexpectedly unpriced: shared-core and
    // accelerator types are expected to be, so only counted.
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toMatch(/^some GCP types are unpriced \(/);
    expect(s.warnings[0]).not.toContain("e2-micro");
    expect(s.warnings[0]).not.toContain("a2-highgpu-1g");
    expect(s.warnings[0]).toContain("n2 in europe-west4");
    expect(s.warnings[0]).not.toContain(MAY_BE_INCOMPLETE);
  });

  test("deprecation: each zone's own, and the type's when every zone has one", async () => {
    const s = stub([machineTypes(), skus()]);
    const n1 = byType(await catalog.types(s.ctx, {}))["n1-standard-1"];
    const us = {
      announced: ms("2026-09-01T00:00:00.000-07:00"),
      unavailableAfter: ms("2027-03-01T00:00:00.000-08:00"),
    };
    const eu = {
      announced: ms("2026-10-01T00:00:00.000-07:00"),
      unavailableAfter: ms("2027-06-01T00:00:00.000-07:00"),
    };
    expect(n1?.locations).toEqual([
      {
        code: "us-central1-a",
        available: null,
        hourly: "0.04749975",
        deprecation: us,
      },
      { code: "europe-west4-a", available: null, deprecation: eu },
    ]);
    // Gone everywhere by the latest dates.
    expect(n1?.deprecation).toEqual(eu);
    expect(
      byType(await catalog.types(stub([machineTypes(), skus()]).ctx, {}))[
        "e2-standard-2"
      ]?.deprecation,
    ).toBeUndefined();
  });

  test("deprecation mapping: obsolete, else deleted; announced, else the end; no end, none", async () => {
    const zone = "us-central1-a";
    const entry = (name: string, deprecated: object) => ({
      kind: "compute#machineType",
      name,
      guestCpus: 1,
      memoryMb: 1024,
      zone,
      deprecated,
    });
    const reply = {
      kind: "compute#machineTypeAggregatedList",
      items: {
        [`zones/${zone}`]: {
          machineTypes: [
            entry("x1-deleted", {
              state: "DEPRECATED",
              deprecated: "2026-01-01T00:00:00Z",
              deleted: "2027-01-01T00:00:00Z",
            }),
            entry("x2-only-end", {
              state: "OBSOLETE",
              obsolete: "2026-06-01T00:00:00Z",
            }),
            entry("x3-no-end", {
              state: "DEPRECATED",
              deprecated: "2026-01-01T00:00:00Z",
            }),
            entry("x4-active", {
              state: "ACTIVE",
              deprecated: "2026-01-01T00:00:00Z",
              obsolete: "2027-01-01T00:00:00Z",
            }),
            entry("x5-obsolete-undated", { state: "OBSOLETE" }),
            entry("x6-deleted-undated", { state: "DELETED" }),
            entry("x7-obsolete-since", {
              state: "OBSOLETE",
              deprecated: "2026-01-01T00:00:00Z",
            }),
          ],
        },
      },
    };
    const s = stub([machineTypes({ reply }), skus()]);
    const t = byType(await catalog.types(s.ctx, {}));
    expect(t["x1-deleted"]?.deprecation).toEqual({
      announced: ms("2026-01-01T00:00:00Z"),
      unavailableAfter: ms("2027-01-01T00:00:00Z"),
    });
    expect(t["x2-only-end"]?.deprecation).toEqual({
      announced: ms("2026-06-01T00:00:00Z"),
      unavailableAfter: ms("2026-06-01T00:00:00Z"),
    });
    expect(t["x3-no-end"]?.deprecation).toBeUndefined();
    expect(t["x3-no-end"]?.locations[0]?.deprecation).toBeUndefined();
    expect(t["x4-active"]?.deprecation).toBeUndefined();
    // Already gone with no end date: gone as of this sync.
    const gone = { announced: 0, unavailableAfter: 0 };
    expect(t["x5-obsolete-undated"]?.deprecation).toEqual(gone);
    expect(t["x5-obsolete-undated"]?.locations[0]?.deprecation).toEqual(gone);
    expect(t["x6-deleted-undated"]?.deprecation).toEqual(gone);
    // Already gone, deprecated on a known date: that date, stable across syncs.
    expect(t["x7-obsolete-since"]?.deprecation).toEqual({
      announced: ms("2026-01-01T00:00:00Z"),
      unavailableAfter: ms("2026-01-01T00:00:00Z"),
    });
  });

  test("the filter's types (with a trailing *) and locations, client-side", async () => {
    const s = stub([machineTypes(), skus()]);
    const types = await catalog.types(s.ctx, {
      types: ["n2-standard-2", "e2-*", "t2a-standard-1"],
      locations: ["us-central1-b", "europe-west4-a"],
    });
    // t2a-standard-1 is in no filtered zone: left out.
    expect(types.map((t) => [t.type, t.locations.map((l) => l.code)])).toEqual([
      ["e2-micro", ["us-central1-b"]],
      ["e2-standard-2", ["us-central1-b", "europe-west4-a"]],
      ["n2-standard-2", ["us-central1-b", "europe-west4-a"]],
    ]);
  });

  test("a filter location that isn't a zone is ignored, and the listing called incomplete", async () => {
    const s = stub([machineTypes(), skus()]);
    const types = await catalog.types(s.ctx, {
      types: ["e2-standard-2"],
      locations: ["europe-west4", "us-central1-b"],
    });
    expect(types.map((t) => [t.type, t.locations.map((l) => l.code)])).toEqual([
      ["e2-standard-2", ["us-central1-b"]],
    ]);
    const warned = s.warnings.filter((w) => w.includes(MAY_BE_INCOMPLETE));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('"europe-west4"');

    // Only regions: nothing listed, and nothing may be taken as removed.
    const only = stub([machineTypes()]);
    expect(
      await catalog.types(only.ctx, { locations: ["europe-west4"] }),
    ).toEqual([]);
    expect(only.warnings.join("\n")).toContain(MAY_BE_INCOMPLETE);
  });

  test("a cut SKU listing leaves the types unpriced, never the listing incomplete", async () => {
    const script = Array.from({ length: 20 }, (_, i) =>
      skus({
        query: {
          currencyCode: "USD",
          pageSize: "5000",
          ...(i === 0 ? {} : { pageToken: `p${i}` }),
        },
        reply: { skus: [], nextPageToken: `p${i + 1}` },
      }),
    );
    const s = stub([machineTypes(), ...script]);
    const types = await catalog.types(s.ctx, {});
    expect(types).toHaveLength(7);
    expect(types.every((t) => !t.pricesComplete)).toBe(true);
    expect(s.warnings.length).toBeGreaterThan(0);
    for (const w of s.warnings) expect(w).not.toContain(MAY_BE_INCOMPLETE);
  });

  test("no matching type reads no SKUs", async () => {
    const s = stub([machineTypes()]);
    expect(await catalog.types(s.ctx, { types: ["z9-*"] })).toEqual([]);
    expect(s.warnings).toEqual([]);
  });

  test("a disabled Billing API warns, and the types come without prices", async () => {
    const s = stub([
      machineTypes(),
      skus({
        status: 403,
        reply: {
          error: {
            code: 403,
            message: "Cloud Billing API has not been used in project proj-1",
            status: "PERMISSION_DENIED",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "SERVICE_DISABLED",
                domain: "googleapis.com",
              },
            ],
          },
        },
      }),
    ]);
    const types = await catalog.types(s.ctx, { types: ["e2-standard-2"] });
    expect(types).toHaveLength(1);
    expect(types[0]?.locations.every((l) => l.hourly === undefined)).toBe(true);
    expect(types[0]?.pricesComplete).toBe(false);
    expect(s.warnings.join("\n")).toContain("SERVICE_DISABLED");
  });

  test("pages are followed, and a listing cut at the cap throws", async () => {
    const all = fx("machineTypesAggregatedList") as { items: object };
    const two = stub([
      machineTypes({
        reply: {
          kind: "compute#machineTypeAggregatedList",
          items: {},
          nextPageToken: "m2",
        },
      }),
      machineTypes({ reply: all }, "m2"),
      skus(),
    ]);
    expect(await catalog.types(two.ctx, {})).toHaveLength(7);

    const script = Array.from({ length: TYPES_PAGE_CAP }, (_, i) =>
      machineTypes(
        {
          reply: {
            kind: "compute#machineTypeAggregatedList",
            items: {},
            nextPageToken: `m${i + 1}`,
          },
        },
        i === 0 ? undefined : `m${i}`,
      ),
    );
    const cut = stub(script);
    await expect(catalog.types(cut.ctx, {})).rejects.toMatchObject({
      status: 0,
      code: "incomplete_listing",
    });
    expect(cut.warnings.join("\n")).toContain(
      `hit the ${TYPES_PAGE_CAP}-page cap`,
    );
  });

  test("a repeated page token throws; a full last page with no token warns", async () => {
    const empty = (token?: string) => ({
      kind: "compute#machineTypeAggregatedList",
      items: {},
      ...(token === undefined ? {} : { nextPageToken: token }),
    });
    const loop = stub([
      machineTypes({ reply: empty("m2") }),
      machineTypes({ reply: empty("m2") }, "m2"),
    ]);
    await expect(catalog.types(loop.ctx, {})).rejects.toMatchObject({
      code: "incomplete_listing",
    });
    expect(loop.warnings.join("\n")).toContain(MAY_BE_INCOMPLETE);

    const entries = Array.from({ length: 500 }, (_, i) => ({
      name: `x${i}-standard-1`,
      zone: "us-central1-a",
      guestCpus: 1,
      memoryMb: 1024,
    }));
    const full = stub([
      machineTypes({
        reply: {
          kind: "compute#machineTypeAggregatedList",
          items: { "zones/us-central1-a": { machineTypes: entries } },
        },
      }),
    ]);
    expect(await catalog.types(full.ctx, { types: ["z9-*"] })).toEqual([]);
    expect(full.warnings).toHaveLength(1);
    expect(full.warnings[0]).toContain("full page (500)");
    expect(full.warnings[0]).toContain(MAY_BE_INCOMPLETE);
  });

  test("an unreachable zone fails the listing (transient), never part of it", async () => {
    const reply = {
      ...(fx("machineTypesAggregatedList") as object),
      unreachables: ["zones/asia-east1-a"],
    };
    const s = stub([machineTypes({ reply })]);
    await expect(catalog.types(s.ctx, {})).rejects.toMatchObject({
      status: 0,
      code: "incomplete_listing",
    });
  });
});

describe("quotas", () => {
  const project: Expected = {
    method: "GET",
    path: `/compute/v1/projects/${PROJECT}`,
    reply: "projectsGet",
  };

  test("the project's quotas, whatever the location", async () => {
    for (const location of [undefined, "us-central1-a"]) {
      const { ctx } = stub([project]);
      const got = await catalog.quotas?.(ctx, location);
      expect(got).toHaveLength(11);
      expect(got?.slice(0, 3)).toEqual([
        { name: "SNAPSHOTS", limit: 5000, used: 0 },
        { name: "NETWORKS", limit: 5, used: 1 },
        { name: "FIREWALLS", limit: 200, used: 4 },
      ]);
      expect(got?.at(-1)).toEqual({
        name: "CPUS_ALL_REGIONS",
        limit: 32,
        used: 2,
      });
    }
  });

  test("an entry without a metric or a limit is skipped; a missing usage is left out", async () => {
    const { ctx } = stub([
      {
        ...project,
        reply: {
          kind: "compute#project",
          quotas: [
            { metric: "IMAGES", limit: 2000 },
            { limit: 5, usage: 1 },
            { metric: "ROUTES", usage: 1 },
            { metric: "NETWORKS", limit: "5" },
          ],
        },
      },
    ]);
    expect(await catalog.quotas?.(ctx)).toEqual([
      { name: "IMAGES", limit: 2000 },
    ]);
  });

  test("a project reply without quotas is malformed, never 'no limits'", async () => {
    const { ctx } = stub([{ ...project, reply: { kind: "compute#project" } }]);
    await expect(catalog.quotas?.(ctx)).rejects.toMatchObject({
      code: "malformed_reply",
    });
  });
});

describe("locationQuotas", () => {
  const region = (name: string, reply: Expected["reply"]): Expected => ({
    method: "GET",
    path: `regions/${name}`,
    reply,
  });
  const read = (
    ctx: Parameters<NonNullable<typeof catalog.locationQuotas>>[0],
    l: string,
  ) =>
    (catalog.locationQuotas as NonNullable<typeof catalog.locationQuotas>)(
      ctx,
      l,
    );

  test("a zone's quotas are its region's (regions.get, recorded)", async () => {
    const { ctx, left } = stub([region("us-central1", "regionsGet.recorded")]);
    const got = await read(ctx, "us-central1-a");
    expect(got).toHaveLength(113);
    expect(got.slice(0, 3)).toEqual([
      { name: "CPUS", limit: 200, used: 1 },
      { name: "DISKS_TOTAL_GB", limit: 4096, used: 0 },
      { name: "SNAPSHOTS", limit: 1000, used: 0 },
    ]);
    expect(left()).toBe(0);
  });

  test("two zones of one region cost one request a sync; another region its own", async () => {
    const { ctx, left } = stub([
      region("us-central1", "regionsGet.recorded"),
      region("europe-west4", "regionsGet.recorded"),
    ]);
    const a = await read(ctx, "us-central1-a");
    const b = await read(ctx, "us-central1-b");
    const r = await read(ctx, "us-central1");
    expect(b).toEqual(a);
    expect(r).toEqual(a);
    expect(left()).toBe(1);
    await read(ctx, "europe-west4-a");
    expect(left()).toBe(0);
    // A new context (the next sync) reads again.
    const next = stub([region("us-central1", "regionsGet.recorded")]);
    await read(next.ctx, "us-central1-a");
    expect(next.left()).toBe(0);
  });

  test("a quota status warning is warned, and reads as no answer", async () => {
    const { ctx, warnings } = stub([
      region("us-central1", "regionsGet.quotaWarning"),
    ]);
    expect(await read(ctx, "us-central1-a")).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining(
        "GCP couldn't report region us-central1's quotas (QUOTA_INFO_UNAVAILABLE)",
      ),
    ]);
  });

  test("a location that is no zone or region is warned and skipped, before any request", async () => {
    const { ctx, warnings, left } = stub([
      region("us-central1", "regionsGet.recorded"),
    ]);
    expect(await read(ctx, "loc-a")).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining('"loc-a" is not a GCP zone or region'),
    ]);
    // The next location is still read.
    expect(await read(ctx, "us-central1-a")).toHaveLength(113);
    expect(left()).toBe(0);
  });

  test("a region Google doesn't know (a typo'd zone) is warned and skipped; the next is still read", async () => {
    const { ctx, warnings, left } = stub([
      {
        method: "GET",
        path: "regions/us-centrl1",
        status: 404,
        reply: googleError(404, "notFound", "The resource was not found"),
      },
      region("us-central1", "regionsGet.recorded"),
    ]);
    expect(await read(ctx, "us-centrl1-a")).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining("GCP has no region us-centrl1"),
    ]);
    expect(await read(ctx, "us-central1-a")).toHaveLength(113);
    expect(left()).toBe(0);
  });

  test("a region reply without quotas is malformed, never 'no limits'", async () => {
    const { ctx } = stub([
      region("us-central1", { kind: "compute#region", name: "us-central1" }),
    ]);
    await expect(read(ctx, "us-central1-a")).rejects.toMatchObject({
      code: "malformed_reply",
    });
  });
});
