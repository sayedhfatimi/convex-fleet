/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, type Row, setup } from "../../test/harness.js";
import type { Fleet } from "../client/index.js";
import { AWS_CAPABILITIES } from "../providers/aws/capabilities.js";
import {
  createFakeAdapter,
  FAKE_LOCATIONS,
  type FakeCall,
} from "../providers/fake.js";
import { GCP_CAPABILITIES } from "../providers/gcp/capabilities.js";
import { HETZNER_CAPABILITIES } from "../providers/hetzner/capabilities.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import type { CatalogType, FleetAdapter } from "../providers/types.js";
import type { FleetEvent, FleetOptions } from "../shared/types.js";
import { internal } from "./_generated/api.js";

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

  test("a GCP-shaped account syncs every type, and reads its quotas once, account-wide", async () => {
    // GCP's own declarations (minus what the fake takes no part of): firewalls
    // and keys at account scope, so it doesn't list per location.
    const { failover: _, ...caps } = GCP_CAPABILITIES;
    const s = setup({
      provider: "gcp",
      capabilities: caps,
      options: {
        accounts: [{ id: "main", provider: "gcp" }],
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
    s.fake.setQuota("servers", 8);
    await sync(s);
    // No `scopeOf` narrowing to the candidates' types: every type.
    expect(callsOf(s.fake, "catalog.types").map((c) => c.args[0])).toEqual([
      {},
    ]);
    expect((await view(s)).types.map((t) => t.type).sort()).toEqual([
      "arm-small",
      "large",
      "small",
    ]);
    // One quota read, with no location, though the candidates name two.
    expect(callsOf(s.fake, "catalog.quotas").map((c) => c.args)).toEqual([
      [undefined],
    ]);
    const quotas = (await s.rows("catalogQuotas")) as Row[];
    expect(quotas).toMatchObject([
      { account: "main", name: "servers", limit: 8, used: 0 },
    ]);
    expect(quotas[0]?.location).toBeUndefined();
    // Each candidate sees the account-wide rows.
    const got = await s.t.run((ctx) =>
      s.fleet.availability(ctx, { region: "eu" }),
    );
    expect(got.candidates.map((c) => c.quotas)).toMatchObject([
      [{ name: "servers", limit: 8, used: 0, headroom: 8 }],
      [{ name: "servers", limit: 8, used: 0, headroom: 8 }],
    ]);
  });

  describe("per-location limits beside account-wide ones (catalog.locationQuotas)", () => {
    type Quota = { name: string; limit: number; used?: number };
    /**
     * Registers `s.fake` again with account-wide `quotas` answering
     * FIREWALLS and a `locationQuotas` answering `at(location)`; returns
     * the locations it was asked for.
     */
    const withLocationQuotas = (
      s: Setup,
      provider: "gcp" | "aws",
      at: (location: string) => Quota[],
    ) => {
      const asked: string[] = [];
      registerAdapter(provider, {
        ...s.fake,
        catalog: {
          ...s.fake.catalog,
          quotas: async () => [{ name: "FIREWALLS", limit: 100, used: 3 }],
          locationQuotas: async (_ctx: unknown, location: string) => {
            asked.push(location);
            return at(location);
          },
        },
      } as FleetAdapter);
      return asked;
    };
    const { failover: _, ...gcpCaps } = GCP_CAPABILITIES;
    const gcpShaped = () =>
      setup({
        provider: "gcp",
        capabilities: gcpCaps,
        options: {
          accounts: [
            { id: "main", provider: "gcp", catalog: { locations: ["loc-c"] } },
          ],
          regions: [
            {
              name: "eu",
              candidates: [
                { account: "main", location: "loc-b", serverType: "small" },
                { account: "main", location: "loc-a", serverType: "small" },
                { account: "main", location: "loc-a", serverType: "large" },
              ],
            },
          ],
        },
      });
    /** `[location, name, limit]` rows, account-wide (`null`) last. */
    const byLocation = (rows: Row[]) =>
      rows
        .map((q) => [
          (q.location as string | undefined) ?? null,
          q.name,
          q.limit,
        ])
        .sort((x, y) => {
          const [a, b] = [x[0] as string | null, y[0] as string | null];
          return a === b
            ? 0
            : a === null
              ? 1
              : b === null
                ? -1
                : a < b
                  ? -1
                  : 1;
        });

    test("a provider listing account-wide reads each location once, beside the account", async () => {
      const s = gcpShaped();
      const asked = withLocationQuotas(s, "gcp", () => [
        { name: "CPUS", limit: 24, used: 2 },
      ]);
      await sync(s);
      expect(asked).toEqual(["loc-a", "loc-b", "loc-c"]);
      expect(byLocation((await s.rows("catalogQuotas")) as Row[])).toEqual([
        ["loc-a", "CPUS", 24],
        ["loc-b", "CPUS", 24],
        ["loc-c", "CPUS", 24],
        [null, "FIREWALLS", 100],
      ]);
      // A candidate sees its own location's rows and the account's.
      const got = await s.t.run((ctx) =>
        s.fleet.availability(ctx, { region: "eu" }),
      );
      expect(
        got.candidates[0]?.quotas.map((q) => [q.name, q.headroom]).sort(),
      ).toEqual([
        ["CPUS", 22],
        ["FIREWALLS", 97],
      ]);
    });

    test("an empty answer at one location keeps that location's last rows", async () => {
      const s = gcpShaped();
      let limit = 24;
      let emptyAt: string | null = null;
      withLocationQuotas(s, "gcp", (l) =>
        l === emptyAt ? [] : [{ name: "CPUS", limit }],
      );
      await sync(s);
      limit = 32;
      emptyAt = "loc-b";
      await s.advance(HOUR);
      await sync(s);
      const rows = (await s.rows("catalogQuotas")) as Row[];
      expect(byLocation(rows.filter((r) => r.location !== undefined))).toEqual([
        ["loc-a", "CPUS", 32],
        ["loc-b", "CPUS", 24],
        ["loc-c", "CPUS", 32],
      ]);
    });

    test("a location's answer past the cap is cut, with a warning naming the location", async () => {
      const warned: string[] = [];
      vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
        warned.push(args.map(String).join(" "));
      });
      const s = gcpShaped();
      withLocationQuotas(s, "gcp", (l) =>
        l === "loc-b"
          ? Array.from({ length: 201 }, (_, n) => ({ name: `Q${n}`, limit: 1 }))
          : [],
      );
      await sync(s);
      const rows = (await s.rows("catalogQuotas")) as Row[];
      expect(rows.filter((r) => r.location === "loc-b")).toHaveLength(200);
      expect(warned).toContainEqual(
        expect.stringContaining(
          "main reports 201 limits at loc-b; only the first 200 are kept",
        ),
      );
    });

    test("a provider that lists per location never asks locationQuotas", async () => {
      const s = setup({
        provider: "aws",
        capabilities: { scope: { firewall: "location", sshKey: "location" } },
        options: {
          accounts: [{ id: "main", provider: "aws" }],
          regions: [
            {
              name: "eu",
              candidates: [
                { account: "main", location: "loc-a", serverType: "small" },
              ],
            },
          ],
        },
      });
      const asked = withLocationQuotas(s, "aws", () => [
        { name: "CPUS", limit: 1 },
      ]);
      await sync(s);
      expect(asked).toEqual([]);
      expect(byLocation((await s.rows("catalogQuotas")) as Row[])).toEqual([
        ["loc-a", "FIREWALLS", 100],
      ]);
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

describe("account status", () => {
  const statusRow = async (s: Setup, account = "main") =>
    ((await s.rows("catalogSyncs")) as Row[]).find(
      (r) => r.account === account,
    );
  const statusLines = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes("credentials on this deployment"));

  test("a sync with credentials records the account configured, with no log line the first time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup();
    await sync(s);
    const row = await statusRow(s);
    expect(row).toMatchObject({ configured: true, checkedAt: row?.latest });
    expect(statusLines(warn)).toEqual([]);
  });

  test("an account with no credentials is recorded once, with one log line per change", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const s = setup();
    const notConfigured = () =>
      s.inComponent((c) =>
        c.runMutation(internal.catalog.notConfigured, { account: "main" }),
      );
    // An account no sync has reached gets a row.
    await notConfigured();
    expect(await statusRow(s)).toMatchObject({
      latest: 0,
      configured: false,
      checkedAt: NOW,
    });
    await s.advance(HOUR);
    await notConfigured();
    expect((await statusRow(s))?.checkedAt).toBeGreaterThanOrEqual(NOW + HOUR);
    expect(statusLines(warn)).toEqual([
      "[convex-fleet] account main has no credentials on this deployment (its credentials handle answers null)",
    ]);
    // Its keys arrive: the next sync records it, and says so once.
    await sync(s);
    expect(await statusRow(s)).toMatchObject({ configured: true });
    await sync(s);
    // Going without is a warning; the recovery is news, not a warning.
    expect(statusLines(warn)).toEqual([
      "[convex-fleet] account main has no credentials on this deployment (its credentials handle answers null)",
    ]);
    expect(statusLines(info)).toEqual([
      "[convex-fleet] account main has credentials on this deployment again",
    ]);
  });
});

describe("an account with no credentials", () => {
  const stoppedLines = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes("stopped"));
  const statusOf = async (s: Setup) =>
    ((await s.rows("catalogSyncs")) as Row[]).find((r) => r.account === "main")
      ?.configured;

  test("its catalog and quota syncs write nothing, warn nothing, and record it not configured", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup();
    s.fake.setQuota("servers", 8);
    script.respond = () => null;
    await sync(s);
    // Both steps asked, and were answered `null`.
    expect(script.calls.map((c) => c.purpose)).toEqual(
      expect.arrayContaining(["catalog", "quota"]),
    );
    expect(s.fake.calls).toEqual([]);
    for (const table of ["catalogLocations", "catalogTypes", "catalogQuotas"]) {
      expect(await s.rows(table), table).toEqual([]);
    }
    expect(stoppedLines(warn)).toEqual([]);
    expect(await statusOf(s)).toBe(false);
    // Asked again, it says so once.
    await sync(s);
    expect(
      warn.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes("has no credentials on this deployment")),
    ).toHaveLength(1);
    // Its keys arrive: the next sync is a normal one.
    script.respond = () => ({ token: "a-token" });
    await sync(s);
    expect((await view(s)).types.length).toBeGreaterThan(0);
    expect(await s.rows("catalogQuotas")).not.toEqual([]);
    expect(await statusOf(s)).toBe(true);
    expect(stoppedLines(warn)).toEqual([]);
  });

  test("a catalog synced while configured is kept when its keys go", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-a", serverType: "small" },
            ],
          },
        ],
      },
    });
    s.fake.setQuota("servers", 8);
    await sync(s);
    const available = () =>
      s.t.run((ctx) => s.fleet.availability(ctx, { region: "eu" }));
    const before = await view(s);
    const was = await available();
    expect(was.candidates[0]?.quotas).not.toEqual([]);
    const quotas = await s.rows("catalogQuotas");
    script.respond = () => null;
    await s.advance(HOUR);
    await sync(s);
    expect(await view(s)).toEqual(before);
    expect(await available()).toEqual(was);
    expect(await s.rows("catalogQuotas")).toEqual(quotas);
    expect(await statusOf(s)).toBe(false);
    expect(stoppedLines(warn)).toEqual([]);
  });

  test("a handle that throws still stops the sync loudly and leaves the status as it was", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup();
    await sync(s);
    const row = () =>
      s
        .rows("catalogSyncs")
        .then((rows) => (rows as Row[]).find((r) => r.account === "main"));
    const synced = await row();
    expect(synced?.configured).toBe(true);
    script.respond = () => {
      throw new Error("the vault is down");
    };
    await s.advance(HOUR);
    await sync(s);
    expect(stoppedLines(warn)).toEqual(
      expect.arrayContaining([
        "[convex-fleet] the catalog sync of main stopped: CREDENTIALS: credentials callback failed",
      ]),
    );
    expect(await row()).toMatchObject({
      configured: true,
      checkedAt: synced?.checkedAt,
    });
  });
});

describe("accounts()", () => {
  test("every declared account in config order: unchecked, then as the last catalog sync found it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup({
      options: {
        accounts: [
          { id: "spare", provider: "hetzner" },
          { id: "main", provider: "hetzner" },
          { id: "old", provider: "hetzner" },
        ],
      },
    });
    const accounts = () => s.t.run((ctx) => s.fleet.accounts(ctx));
    expect(await accounts()).toEqual([
      { id: "spare", provider: "hetzner", status: "unchecked" },
      { id: "main", provider: "hetzner", status: "unchecked" },
      { id: "old", provider: "hetzner", status: "unchecked" },
    ]);
    script.respond = (call) =>
      call.account === "spare" ? null : { token: "a-token" };
    await sync(s);
    // A row from before 0.4.0 has no status: unchecked.
    await s.inComponent(async (c) => {
      const row = (await c.db.query("catalogSyncs").collect()).find(
        (r) => r.account === "old",
      );
      await c.db.patch(row?._id as string, {
        configured: undefined,
        checkedAt: undefined,
      });
    });
    const got = await accounts();
    expect(got).toEqual([
      {
        id: "spare",
        provider: "hetzner",
        status: "notConfigured",
        checkedAt: expect.any(Number),
      },
      {
        id: "main",
        provider: "hetzner",
        status: "configured",
        checkedAt: expect.any(Number),
      },
      { id: "old", provider: "hetzner", status: "unchecked" },
    ]);
    expect(got[1]?.checkedAt).toBeGreaterThanOrEqual(NOW);
  });
});

describe("account status of a row from before 0.4.0", () => {
  test("a row with no status logs nothing when configured, and once when not", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup();
    const lines = () =>
      warn.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes("credentials on this deployment"));
    await s.inComponent((c) =>
      c.db.insert("catalogSyncs", { account: "main", latest: NOW - HOUR }),
    );
    await sync(s);
    expect(lines()).toEqual([]);
    await s.inComponent((c) =>
      c.db.insert("catalogSyncs", { account: "other", latest: NOW - HOUR }),
    );
    await s.inComponent((c) =>
      c.runMutation(internal.catalog.notConfigured, { account: "other" }),
    );
    expect(lines()).toEqual([
      "[convex-fleet] account other has no credentials on this deployment (its credentials handle answers null)",
    ]);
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
          quotas: [
            {
              name: "servers",
              limit: 5,
              used: 0,
              headroom: 5,
              syncedAt: expect.any(Number),
            },
          ],
        },
        {
          index: 1,
          account: "main",
          provider: "hetzner",
          location: "loc-b",
          serverType: "large",
          available: null,
          quotas: [
            {
              name: "servers",
              limit: 5,
              used: 0,
              headroom: 5,
              syncedAt: expect.any(Number),
            },
          ],
        },
        {
          index: 2,
          account: "main",
          provider: "hetzner",
          location: "loc-c",
          serverType: "large",
          available: null,
          quotas: [
            {
              name: "servers",
              limit: 5,
              used: 0,
              headroom: 5,
              syncedAt: expect.any(Number),
            },
          ],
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

  test("capabilities returns the built-in adapter's declarations", () => {
    const s = setup({ capabilities: { stock: false } });
    // The client reads the declarations table, never an adapter (the
    // fake registered here serves the component only).
    const caps = s.fleet.capabilities("hetzner");
    expect(caps).toEqual(HETZNER_CAPABILITIES);
    expect(caps).not.toBe(HETZNER_CAPABILITIES);
    expect(s.fleet.capabilities("aws")).toEqual(AWS_CAPABILITIES);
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

describe("review fixes", () => {
  const incomplete = {
    status: 0,
    code: "incomplete_listing",
    message: "GET /types: the listing was cut short, so it is not used",
  };

  test("a listing the adapter cuts short is retried, and removes nothing", async () => {
    const s = setup();
    await sync(s);
    const warned: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.join(" "));
    });
    // Every attempt cut short: the step runs out of retries.
    s.fake.fail("catalog.types", 5, incomplete);
    await sync(s);
    expect(callsOf(s.fake, "catalog.types")).toHaveLength(6);
    expect(warned.join("\n")).toMatch(
      /catalog sync of main ran out of retries/,
    );
    expect(changes()).toEqual([]);
    expect((await view(s)).types).toHaveLength(3);
    // Once cut, then whole: the retry writes the whole listing.
    s.fake.fail("catalog.types", 1, incomplete);
    s.fake.setPrice("loc-a", "small", { hourly: "0.0090" });
    await sync(s);
    expect(changes().map((e) => e.field)).toEqual(["hourly"]);
    expect((await view(s)).types).toHaveLength(3);
  });

  test("a listing that may be incomplete is written, but nothing is taken as removed", async () => {
    const s = setup();
    await sync(s);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { types, locations } = s.fake.catalog;
    // A listing that ends on a full page with no cursor: whole, maybe not.
    s.fake.catalog.locations = async (ctx) => {
      ctx.warn(
        "GET /locations: a full page with no cursor; the list may be incomplete",
      );
      return (await locations(ctx)).filter((l) => l.code === "loc-a");
    };
    s.fake.catalog.types = async (ctx, filter) => {
      ctx.warn(
        "GET /types: a full page with no cursor; the list may be incomplete",
      );
      return (await types(ctx, filter))
        .filter((t) => t.type === "small")
        .map((t) => ({
          ...t,
          locations: t.locations.filter((l) => l.code === "loc-a"),
        }));
    };
    s.fake.setPrice("loc-a", "small", { hourly: "0.0090" });
    await sync(s);
    // What was listed is written; nothing else is gone.
    expect(changes().map((e) => e.field)).toEqual(["hourly"]);
    const after = await view(s);
    expect(after.types.map((t) => t.type).sort()).toEqual([
      "arm-small",
      "large",
      "small",
    ]);
    expect(
      after.types.find((t) => t.type === "small")?.locations.map((l) => l.code),
    ).toEqual(["loc-a", "loc-b", "loc-c"]);
    expect(after.locations.map((l) => l.code)).toEqual([
      "loc-a",
      "loc-b",
      "loc-c",
    ]);

    // A whole listing then decides: one real withdrawal, one event.
    s.fake.catalog.types = types;
    s.fake.catalog.locations = locations;
    s.fake.withdraw("small", "loc-c");
    await sync(s);
    expect(changes().slice(1)).toEqual([
      {
        type: "catalogChanged",
        account: "main",
        serverType: "small",
        location: "loc-c",
        field: "removed",
      },
    ]);
  });

  test("an older sync finishing after a newer one raises nothing and leaves the newer prices", async () => {
    const s = setup();
    await sync(s);
    const configHash = ((await s.rows("config")) as Row[])[0]?.hash as string;
    const ctx = { warn: () => {} } as never;
    const begin = () =>
      s.inComponent(
        (c) =>
          c.runMutation(internal.catalog.begin, {
            account: "main",
          }) as Promise<number>,
      );
    const write = (stamp: number, types: CatalogType[]) =>
      s.inComponent((c) =>
        c.runMutation(internal.catalog.writeTypes, {
          account: "main",
          configHash,
          stamp,
          scope: {},
          complete: true,
          types,
        }),
      );
    // A lists first, before the price change; B lists after it.
    const older = await begin();
    const stale = await s.fake.catalog.types(ctx, {});
    s.fake.setPrice("loc-b", "small", { hourly: "0.0100" });
    s.fake.withdraw("arm-small");
    const newer = await begin();
    await write(newer, await s.fake.catalog.types(ctx, {}));
    await s.inComponent((c) =>
      c.runMutation(internal.catalog.removeGone, {
        account: "main",
        configHash,
        stamp: newer,
        scope: {},
      }),
    );
    await s.settle();
    expect(
      changes()
        .map((e) => e.field)
        .sort(),
    ).toEqual(["hourly", "removed"]);
    // A finishes late: nothing written, raised or removed.
    expect(await write(older, stale)).toBe(stale.length);
    await s.inComponent((c) =>
      c.runMutation(internal.catalog.removeGone, {
        account: "main",
        configHash,
        stamp: older,
        scope: {},
      }),
    );
    await s.inComponent((c) =>
      c.runMutation(internal.catalog.writeLocations, {
        account: "main",
        stamp: older,
        complete: true,
        locations: [],
      }),
    );
    await s.settle();
    expect(changes()).toHaveLength(2);
    const small = (await view(s, { type: "small", location: "loc-b" }))
      .types[0];
    expect(small?.locations[0]?.hourly).toBe("0.0100");
    expect((await view(s)).types.map((t) => t.type).sort()).toEqual([
      "large",
      "small",
    ]);
    expect((await view(s)).locations).toHaveLength(3);
    // And the next sync finds nothing new.
    await sync(s);
    expect(changes()).toHaveLength(2);
  });

  test("a type deprecated everywhere at once raises one event", async () => {
    const s = setup();
    await sync(s);
    const at = { announced: NOW, unavailableAfter: NOW + 60 * 24 * HOUR };
    s.fake.setDeprecation("large", at);
    s.fake.setDeprecation("large", at, "loc-a");
    s.fake.setDeprecation("large", at, "loc-b");
    await sync(s);
    expect(changes()).toEqual([
      {
        type: "catalogChanged",
        account: "main",
        serverType: "large",
        field: "deprecation",
        new: iso(at.unavailableAfter),
      },
    ]);
  });

  test("a price change across a sync that lacked the price is still reported", async () => {
    const s = setup();
    await sync(s);
    const { types } = s.fake.catalog;
    // One sync where the price is missing (a best-effort price list failing).
    s.fake.catalog.types = async (ctx, filter) =>
      (await types(ctx, filter)).map((t) =>
        t.type !== "small"
          ? t
          : {
              ...t,
              locations: t.locations.map((l) =>
                l.code === "loc-b" ? { ...l, hourly: undefined } : l,
              ),
            },
      );
    await sync(s);
    expect(changes()).toEqual([]);
    const gap = (await view(s, { type: "small", location: "loc-b" })).types[0];
    expect(gap?.locations[0]?.hourly).toBeUndefined();
    s.fake.catalog.types = types;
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
  });

  test("a reply with no limits keeps the last ones synced", async () => {
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-a", serverType: "small" },
            ],
          },
        ],
      },
    });
    s.fake.setQuota("servers", 5);
    await sync(s);
    const first = ((await s.rows("catalogQuotas")) as Row[])[0]?.syncedAt;
    s.fake.setQuota("servers", null);
    await s.advance(HOUR);
    await sync(s);
    const got = await s.t.run((ctx) =>
      s.fleet.availability(ctx, { region: "eu" }),
    );
    expect(got.candidates[0]?.quotas).toEqual([
      { name: "servers", limit: 5, used: 0, headroom: 5, syncedAt: first },
    ]);
  });

  test("one type's events beyond a mutation's share are all raised, once", async () => {
    const s = setup();
    const codes = Array.from({ length: 100 }, (_, i) => `z${i}`);
    const fake = createFakeAdapter({
      provider: "hetzner",
      catalog: {
        locations: codes.map((code) => ({ code, bootScript: true })),
        types: [
          {
            type: "wide",
            cpus: 1,
            memoryMb: 1024,
            arch: "x86",
            locations: codes.map((code) => ({
              code,
              available: true,
              hourly: "0.0010",
              monthly: "1.00",
            })),
            currency: "EUR",
            pricesComplete: true,
          },
        ],
      },
    });
    registerAdapter("hetzner", fake);
    await sync(s);
    for (const code of codes) {
      fake.setPrice(code, "wide", { hourly: "0.0020", monthly: "2.00" });
    }
    await sync(s);
    await sync(s);
    const got = changes();
    expect(got).toHaveLength(200);
    expect(new Set(got.map((e) => `${e.location}/${e.field}`)).size).toBe(200);
  });
});
