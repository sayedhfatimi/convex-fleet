/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, type Row, setup } from "../../test/harness.js";
import type { Fleet } from "../client/index.js";
import {
  createFakeAdapter,
  FAKE_CAPABILITIES,
  FAKE_LOCATIONS,
  type FakeCall,
} from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import type { CatalogType } from "../providers/types.js";
import type { FleetEvent, FleetOptions } from "../shared/types.js";

// Each test drives whole pools through fake time.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAdapters();
});

type Setup = ReturnType<typeof setup>;

const callsOf = (fake: { calls: FakeCall[] }, method: string) =>
  fake.calls.filter((c) => c.method === method);

/** Runs a catalog sync to the end. */
async function sync(s: Setup, by: Fleet = s.fleet): Promise<void> {
  await s.t.run((ctx) => by.syncCatalog(ctx));
  await s.settle();
}

const changes = () =>
  script.events.filter(
    (e): e is Extract<FleetEvent, { type: "catalogChanged" }> =>
      e.type === "catalogChanged",
  );

const view = (s: Setup, input: Parameters<Fleet["catalog"]>[1] = {}) =>
  s.t.run((ctx) => s.fleet.catalog(ctx, input));

const iso = (ms: number) => new Date(ms).toISOString();

describe("catalog sync", () => {
  test("sync stores locations and filtered types", async () => {
    const s = setup({
      options: {
        accounts: [
          {
            id: "main",
            provider: "hetzner",
            catalog: {
              types: ["small", "arm-*"],
              locations: ["loc-a", "loc-b"],
            },
          },
        ],
      },
    });
    s.fake.setQuota("servers", 10);
    await sync(s);

    // The filter goes to the adapter as declared.
    expect(callsOf(s.fake, "catalog.types").map((c) => c.args[0])).toEqual([
      { types: ["small", "arm-*"], locations: ["loc-a", "loc-b"] },
    ]);
    const all = await view(s, { account: "main" });
    expect(all.more).toBe(false);
    expect(all.locations.map((l) => l.code)).toEqual(["loc-a", "loc-b"]);
    expect(all.locations[0]).toEqual({
      account: "main",
      code: "loc-a",
      city: "Alpha",
      country: "AA",
      continent: "EU",
      bootScript: true,
      // The sync's start, as its pool ran it.
      syncedAt: expect.any(Number),
    });
    expect(all.types.map((t) => t.type).sort()).toEqual(["arm-small", "small"]);
    const small = all.types.find((t) => t.type === "small");
    expect(small).toMatchObject({
      account: "main",
      cpus: 2,
      memoryMb: 2048,
      arch: "x86",
      currency: "EUR",
      pricesComplete: true,
      syncedAt: all.locations[0]?.syncedAt,
    });
    expect(small?.locations).toEqual([
      { code: "loc-a", available: true, hourly: "0.0080", monthly: "5.00" },
      { code: "loc-b", available: true, hourly: "0.0080", monthly: "5.00" },
    ]);

    // Narrowed reads: a type, a location.
    const one = await view(s, {
      account: "main",
      type: "small",
      location: "loc-b",
    });
    expect(one.types).toHaveLength(1);
    expect(one.types[0]?.locations.map((l) => l.code)).toEqual(["loc-b"]);
    expect(one.locations.map((l) => l.code)).toEqual(["loc-b"]);
    expect((await view(s, { type: "large" })).types).toEqual([]);

    // Quotas, with their own credentials purpose.
    const quotas = (await s.rows("catalogQuotas")) as Row[];
    expect(quotas).toMatchObject([
      { account: "main", name: "servers", limit: 10, used: 0 },
    ]);
    expect(quotas[0]?.location).toBeUndefined();
    expect(new Set(script.calls.map((c) => c.purpose))).toEqual(
      new Set(["catalog", "quota"]),
    );
    expect(changes()).toEqual([]);
  });

  test("an account-scoped provider with no filter syncs every type", async () => {
    const s = setup();
    await sync(s);
    expect(callsOf(s.fake, "catalog.types").map((c) => c.args[0])).toEqual([
      {},
    ]);
    const all = await view(s);
    expect(all.types.map((t) => t.type).sort()).toEqual([
      "arm-small",
      "large",
      "small",
    ]);
    expect(all.locations.map((l) => l.code)).toEqual([
      "loc-a",
      "loc-b",
      "loc-c",
    ]);
  });

  test("aws filter defaults to region types", async () => {
    const s = setup({
      provider: "aws",
      // Firewalls and keys per location: a region-scoped provider.
      capabilities: {
        scope: { firewall: "location", sshKey: "location" },
        prices: "bestEffort",
      },
      options: {
        accounts: [{ id: "main", provider: "aws" }],
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-a", serverType: "small" },
              { account: "main", location: "loc-b", serverType: "large" },
              { account: "main", location: "loc-b", serverType: "small" },
            ],
          },
        ],
      },
    });
    s.fake.setQuota("servers", 4);
    await sync(s);
    expect(callsOf(s.fake, "catalog.types").map((c) => c.args[0])).toEqual([
      { types: ["large", "small"] },
    ]);
    expect((await view(s)).types.map((t) => t.type).sort()).toEqual([
      "large",
      "small",
    ]);
    // Quotas are read per location where the provider is regional.
    expect(callsOf(s.fake, "catalog.quotas").map((c) => c.args[0])).toEqual([
      "loc-a",
      "loc-b",
    ]);
    const quotas = (await s.rows("catalogQuotas")) as Row[];
    expect(quotas.map((q) => q.location).sort()).toEqual(["loc-a", "loc-b"]);

    // A declared filter wins over the default.
    const declared = s.makeFleet({
      accounts: [
        { id: "main", provider: "aws", catalog: { types: ["arm-*"] } },
      ],
    });
    await sync(s, declared);
    expect(callsOf(s.fake, "catalog.types").at(-1)?.args[0]).toEqual({
      types: ["arm-*"],
    });
  });

  test("a region-scoped account named by no region syncs no types", async () => {
    const s = setup({
      provider: "aws",
      capabilities: { scope: { firewall: "location", sshKey: "location" } },
      options: { accounts: [{ id: "main", provider: "aws" }] },
    });
    const warned: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.join(" "));
    });
    await sync(s);
    expect(callsOf(s.fake, "catalog.types")).toEqual([]);
    expect((await view(s)).types).toEqual([]);
    expect((await view(s)).locations.map((l) => l.code)).toEqual([
      "loc-a",
      "loc-b",
      "loc-c",
    ]);
    expect(warned.join("\n")).toMatch(/main.*no server types/);
  });
});

describe("change events", () => {
  test("price change emits catalogChanged once", async () => {
    const s = setup();
    await sync(s);
    expect(changes()).toEqual([]);

    s.fake.setPrice("loc-b", "small", { hourly: "0.0100" });
    await sync(s);
    await sync(s);
    expect(changes()).toEqual([
      {
        type: "catalogChanged",
        account: "main",
        serverType: "small",
        location: "loc-b",
        field: "hourly",
        old: "0.0080",
        new: "0.0100",
      },
    ]);
    const small = (await view(s, { type: "small", location: "loc-b" }))
      .types[0];
    expect(small?.locations[0]?.hourly).toBe("0.0100");
  });

  test("new deprecation emits catalogChanged", async () => {
    const s = setup();
    await sync(s);
    const type = { announced: NOW, unavailableAfter: NOW + 90 * 24 * HOUR };
    const here = { announced: NOW, unavailableAfter: NOW + 30 * 24 * HOUR };
    s.fake.setDeprecation("large", type);
    s.fake.setDeprecation("small", here, "loc-c");
    await sync(s);
    await sync(s);
    expect(changes()).toEqual(
      expect.arrayContaining([
        {
          type: "catalogChanged",
          account: "main",
          serverType: "large",
          field: "deprecation",
          new: iso(type.unavailableAfter),
        },
        {
          type: "catalogChanged",
          account: "main",
          serverType: "small",
          location: "loc-c",
          field: "deprecation",
          new: iso(here.unavailableAfter),
        },
      ]),
    );
    expect(changes()).toHaveLength(2);

    // A later date is a new deprecation too, naming the old one.
    const later = { ...type, unavailableAfter: type.unavailableAfter + HOUR };
    s.fake.setDeprecation("large", later);
    await sync(s);
    expect(changes().at(-1)).toEqual({
      type: "catalogChanged",
      account: "main",
      serverType: "large",
      field: "deprecation",
      old: iso(type.unavailableAfter),
      new: iso(later.unavailableAfter),
    });
    expect(changes()).toHaveLength(3);
  });

  test("type removed emits catalogChanged", async () => {
    const s = setup();
    await sync(s);
    s.fake.withdraw("large", "loc-b");
    s.fake.withdraw("arm-small");
    await sync(s);
    await sync(s);
    expect(changes()).toEqual(
      expect.arrayContaining([
        {
          type: "catalogChanged",
          account: "main",
          serverType: "large",
          location: "loc-b",
          field: "removed",
        },
        {
          type: "catalogChanged",
          account: "main",
          serverType: "arm-small",
          field: "removed",
        },
      ]),
    );
    expect(changes()).toHaveLength(2);
    const after = await view(s);
    expect(after.types.map((t) => t.type).sort()).toEqual(["large", "small"]);
    expect(
      after.types.find((t) => t.type === "large")?.locations.map((l) => l.code),
    ).toEqual(["loc-a"]);
  });

  test("narrowing the filter drops rows without events", async () => {
    const s = setup();
    await sync(s);
    const narrowed = s.makeFleet({
      accounts: [
        {
          id: "main",
          provider: "hetzner",
          catalog: { types: ["small", "large"], locations: ["loc-a"] },
        },
      ],
    });
    await sync(s, narrowed);
    expect(changes()).toEqual([]);
    const after = await view(s);
    expect(after.types.map((t) => t.type).sort()).toEqual(["large", "small"]);
    for (const t of after.types) {
      expect(t.locations.map((l) => l.code)).toEqual(["loc-a"]);
    }
    expect(after.locations.map((l) => l.code)).toEqual(["loc-a"]);
  });

  test("a large change is written in bounded batches, each change once", async () => {
    const s = setup();
    const many: CatalogType[] = Array.from({ length: 120 }, (_, i) => ({
      type: `t${String(i).padStart(3, "0")}`,
      cpus: 1,
      memoryMb: 1024,
      arch: "x86",
      locations: FAKE_LOCATIONS.map((l) => ({
        code: l.code,
        available: true,
        hourly: "0.0010",
        monthly: "1.00",
      })),
      currency: "EUR",
      pricesComplete: true,
    }));
    const fake = createFakeAdapter({
      provider: "hetzner",
      catalog: { types: many },
    });
    registerAdapter("hetzner", fake);
    await sync(s);
    for (const t of many) {
      for (const l of FAKE_LOCATIONS) {
        fake.setPrice(l.code, t.type, { hourly: "0.0020" });
      }
    }
    // 360 price changes: more than one mutation's worth of events.
    await sync(s);
    await sync(s);
    expect(changes().filter((e) => e.field === "hourly")).toHaveLength(360);
    expect(
      new Set(changes().map((e) => `${e.serverType}/${e.location}`)).size,
    ).toBe(360);
    // 110 withdrawn: more than one removal pass.
    for (const t of many.slice(0, 110)) fake.withdraw(t.type);
    await sync(s);
    await sync(s);
    const got = changes();
    expect(got.filter((e) => e.field === "removed")).toHaveLength(110);
    expect(got).toHaveLength(470);
    expect((await view(s)).types).toHaveLength(10);
  });
});

describe("reads", () => {
  test("unknown stock is null, not available", async () => {
    const s = setup({
      capabilities: { stock: false },
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-a", serverType: "small" },
              { account: "main", location: "loc-b", serverType: "large" },
              // Not in the catalog at all.
              { account: "main", location: "loc-c", serverType: "large" },
            ],
          },
        ],
      },
    });
    s.fake.setQuota("servers", 5);
    await sync(s);
    const small = (await view(s, { type: "small", location: "loc-a" }))
      .types[0];
    expect(small?.locations[0]?.available).toBeNull();

    const got = await s.t.run((ctx) =>
      s.fleet.availability(ctx, { region: "eu" }),
    );
    expect(got).toEqual({
      region: "eu",
      candidates: [
        {
          index: 0,
          account: "main",
          provider: "hetzner",
          location: "loc-a",
          serverType: "small",
          available: null,
          quotas: [{ name: "servers", limit: 5, used: 0, headroom: 5 }],
        },
        {
          index: 1,
          account: "main",
          provider: "hetzner",
          location: "loc-b",
          serverType: "large",
          available: null,
          quotas: [{ name: "servers", limit: 5, used: 0, headroom: 5 }],
        },
        {
          index: 2,
          account: "main",
          provider: "hetzner",
          location: "loc-c",
          serverType: "large",
          available: null,
          quotas: [{ name: "servers", limit: 5, used: 0, headroom: 5 }],
        },
      ],
    });
  });

  test("a provider's stock signal is reported raw", async () => {
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-a", serverType: "small" },
              { account: "main", location: "loc-b", serverType: "small" },
            ],
          },
        ],
      },
    });
    s.fake.setStock("loc-a", "small", false);
    await sync(s);
    const got = await s.t.run((ctx) =>
      s.fleet.availability(ctx, { region: "eu" }),
    );
    expect(got.candidates.map((c) => c.available)).toEqual([false, true]);
    // No quota synced: none reported.
    expect(got.candidates.map((c) => c.quotas)).toEqual([[], []]);
    await expect(
      s.t.run((ctx) => s.fleet.availability(ctx, { region: "nope" })),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
  });

  test("create records cost at creation from the catalog", async () => {
    const s = setup();
    const before = await s.created({ name: "web-0" });
    expect((await s.row(before))?.costAtCreation).toEqual({
      currency: "",
      source: "unknown",
    });
    await sync(s);
    const id = await s.created({ location: "loc-b", serverType: "large" });
    expect((await s.row(id))?.costAtCreation).toEqual({
      hourly: "0.0320",
      monthly: "20.00",
      currency: "EUR",
      source: "catalog",
    });
    expect(
      (await s.t.run((ctx) => s.fleet.get(ctx, id)))?.costAtCreation,
    ).toEqual({
      hourly: "0.0320",
      monthly: "20.00",
      currency: "EUR",
      source: "catalog",
    });
  });

  test("capabilities returns the adapter's declarations", () => {
    const s = setup({ capabilities: { stock: false } });
    expect(s.fleet.capabilities("hetzner")).toEqual({
      ...FAKE_CAPABILITIES,
      stock: false,
    });
  });
});

describe("base images", () => {
  const withImages: Partial<FleetOptions> = {
    regions: [
      {
        name: "eu",
        candidates: [
          {
            account: "main",
            location: "loc-a",
            serverType: "small",
            image: "debian",
          },
        ],
      },
    ],
  };

  test("candidates' base images are cached for an hour, and a create reads the cache", async () => {
    const s = setup({
      capabilities: {
        images: { regional: true, copy: false, snapshotReboots: false },
      },
      options: withImages,
    });
    await sync(s);
    expect(callsOf(s.fake, "images.resolveBase").map((c) => c.args)).toEqual([
      ["debian", "loc-a"],
    ]);
    const loc = ((await s.rows("catalogLocations")) as Row[]).find(
      (l) => l.code === "loc-a",
    );
    expect(loc?.baseImages).toEqual({
      debian: { id: "base-debian-loc-a", resolvedAt: expect.any(Number) },
    });

    // Fresh: a sync keeps it, a create uses it.
    await s.advance(10 * MINUTE);
    await sync(s);
    const id = await s.t.run((ctx) =>
      s.fleet.createServer(ctx, { region: "eu", name: "web-1" }),
    );
    await s.settle();
    expect(callsOf(s.fake, "images.resolveBase")).toHaveLength(1);
    expect(await s.row(id)).toMatchObject({
      status: "created",
      image: "base-debian-loc-a",
    });

    // Stale after an hour: a create resolves it itself; a sync refreshes it.
    await s.advance(HOUR);
    await s.t.run((ctx) =>
      s.fleet.createServer(ctx, { region: "eu", name: "web-2" }),
    );
    await s.settle();
    expect(callsOf(s.fake, "images.resolveBase")).toHaveLength(2);
    await sync(s);
    expect(callsOf(s.fake, "images.resolveBase")).toHaveLength(3);
  });

  test("a base image the provider can't resolve is left out of the cache", async () => {
    const s = setup({ options: withImages });
    s.fake.fail("images.resolveBase", 1, {
      status: 422,
      code: "invalid_input",
      message: "no such image",
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await sync(s);
    const loc = ((await s.rows("catalogLocations")) as Row[]).find(
      (l) => l.code === "loc-a",
    );
    expect(loc?.baseImages ?? {}).toEqual({});
    // The rest of the sync went on.
    expect((await view(s)).types).toHaveLength(3);
  });
});
