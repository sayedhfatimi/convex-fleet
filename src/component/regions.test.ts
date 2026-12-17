/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { NOW, type Row, setup } from "../../test/harness.js";
import {
  createFakeAdapter,
  FAKE_ERRORS,
  type FakeAdapter,
  type FakeCall,
  type FakeCapabilities,
} from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import type {
  FirewallDecl,
  FleetOptions,
  RegionCandidate,
} from "../shared/types.js";
import { internal } from "./_generated/api.js";

// Each test drives a whole pool through fake time.
vi.setConfig({ testTimeout: 30_000 });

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

const callsOf = (fake: { calls: FakeCall[] }, method: string) =>
  fake.calls.filter((c) => c.method === method);

/** Where each `servers.create` call went. */
const createdAt = (fake: { calls: FakeCall[] }) =>
  callsOf(fake, "servers.create").map((c) => {
    const i = c.args[0] as { location: string; serverType: string };
    return `${i.location}/${i.serverType}`;
  });

type Setup = ReturnType<typeof setup>;

/**
 * Account `main` on the setup's fake (hetzner), `alt` on a second fake
 * registered as vultr, and region `eu` over `candidates`.
 */
function twoProviders(
  candidates: RegionCandidate[],
  o: {
    main?: FakeCapabilities;
    alt?: FakeCapabilities;
    options?: Partial<FleetOptions>;
  } = {},
): Setup & { alt: FakeAdapter } {
  const s = setup({
    ...(o.main ? { capabilities: o.main } : {}),
    options: {
      accounts: [
        { id: "main", provider: "hetzner" },
        { id: "alt", provider: "vultr" },
      ],
      regions: [{ name: "eu", candidates }],
      ...o.options,
    },
  });
  const alt = createFakeAdapter({
    provider: "vultr",
    ...(o.alt ? { capabilities: o.alt } : {}),
  });
  registerAdapter("vultr", alt);
  return { ...s, alt };
}

type RegionInput = Partial<
  Extract<Parameters<Setup["fleet"]["createServer"]>[1], { region: string }>
>;

/** Registers a create in region `eu`; doesn't run it. */
const inRegion = (s: Setup, input: RegionInput = {}) =>
  s.t.run((ctx) =>
    s.fleet.createServer(ctx, {
      region: "eu",
      // A base reference: it may span providers (a provider image id may not).
      image: { base: "debian" },
      name: "web-1",
      ...input,
    }),
  );

/** The server rows, oldest first. */
const servers = async (s: Setup): Promise<Row[]> =>
  (await s.rows("resources")).filter((r) => r.kind === "server");

const get = (s: Setup, id: string) =>
  s.t.query(s.component.resources.get, { id });

describe("failover", () => {
  test("a create started before its region was redeclared fails over through the candidates it started under", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-b", serverType: "large" },
    ]);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    const id = await inRegion(s);
    // Queued, not yet run, when the app declares the region anew (and
    // pushes that config, as any call does).
    const redeclared = s.makeFleet({
      regions: [
        {
          name: "eu",
          candidates: [
            { account: "main", location: "loc-a", serverType: "small" },
            { account: "main", location: "loc-c", serverType: "small" },
          ],
        },
      ],
    });
    await s.t.run((ctx) => redeclared.tick(ctx));
    await s.settle();
    const [first, second, ...rest] = await servers(s);
    expect(rest).toEqual([]);
    expect(first?._id).toBe(id);
    expect(second).toMatchObject({
      status: "created",
      account: "alt",
      location: "loc-b",
      configHash: first?.configHash,
    });
    expect(createdAt(s.fake)).toEqual(["loc-a/small"]);
    // The next create takes the new candidates.
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    await s.t.run((ctx) =>
      redeclared.createServer(ctx, {
        region: "eu",
        image: { base: "debian" },
        name: "web-2",
      }),
    );
    await s.settle();
    expect(createdAt(s.fake)).toEqual([
      "loc-a/small",
      "loc-a/small",
      "loc-c/small",
    ]);
  });

  test("a later attempt carries the first's key set names", async () => {
    const s = twoProviders(
      [
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "alt", location: "loc-b", serverType: "large" },
      ],
      {
        options: {
          keySets: [
            {
              name: "ops",
              publicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyA ops@a"],
            },
          ],
        },
      },
    );
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    const id = await inRegion(s, { keySets: ["ops"] });
    await s.settle();
    const [, second] = await servers(s);
    expect(second?.status).toBe("created");
    // `get` on the first id follows the chain to the later attempt.
    const got = await get(s, id);
    expect(got).toMatchObject({ id: second?._id, keySetNames: ["ops"] });
  });

  test("capacity on candidate 1 moves to candidate 2", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-b", serverType: "large" },
    ]);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    const id = await inRegion(s);
    await s.settle();

    const [first, second, ...rest] = await servers(s);
    expect(rest).toEqual([]);
    // The id returned is the first attempt's row.
    expect(first?._id).toBe(id);
    expect(first).toMatchObject({
      status: "failed",
      provider: "hetzner",
      account: "main",
      location: "loc-a",
      region: "eu",
      attempt: { index: 0, of: 2 },
    });
    expect(first?.attemptOf).toBeUndefined();
    expect(first?.failure).toMatch(/^capacity: /);
    expect(second).toMatchObject({
      status: "created",
      provider: "vultr",
      account: "alt",
      location: "loc-b",
      serverType: "large",
      region: "eu",
      attempt: { index: 1, of: 2 },
      attemptOf: id,
      name: "web-1",
    });
    expect(createdAt(s.fake)).toEqual(["loc-a/small"]);
    expect(createdAt(s.alt)).toEqual(["loc-b/large"]);

    // `get` on the first id follows the chain to the latest attempt.
    expect(await get(s, id)).toMatchObject({
      id: second?._id,
      status: "created",
      provider: "vultr",
      location: "loc-b",
      region: "eu",
      attempt: { index: 1, of: 2 },
      attemptOf: id,
    });

    // Each attempt rendered its own script, with its own token.
    expect(script.bootCalls.map((c) => c.id)).toEqual([id, second?._id]);
    const [token1, token2] = script.bootCalls.map((c) => c.bootToken);
    expect(token1).not.toBe(token2);
    const hashes = [first, second].map(
      (r) => (r?.boot as { tokenHash?: string } | undefined)?.tokenHash,
    );
    expect(hashes[0]).toEqual(expect.any(String));
    expect(hashes[1]).toEqual(expect.any(String));
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(first?.token).not.toBe(second?.token);

    // Status events: the first failed, the second made.
    const statuses = script.events
      .filter((e) => e.type === "status")
      .map((e) => [e.id, (e as { status: string }).status]);
    expect(statuses).toContainEqual([id, "failed"]);
    expect(statuses).toContainEqual([second?._id, "created"]);
  });

  test("quota on candidate 1 moves to candidate 2, in the same account", async () => {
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
    s.fake.fail("servers.create", 1, FAKE_ERRORS.quota);
    const id = await inRegion(s);
    await s.settle();
    const [first, second] = await servers(s);
    expect(first).toMatchObject({ status: "failed" });
    expect(first?.failure).toMatch(/^quota: /);
    expect(second).toMatchObject({ status: "created", location: "loc-b" });
    expect(await get(s, id)).toMatchObject({ id: second?._id });
  });

  test("rate-limited create never fails over", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-b", serverType: "large" },
    ]);
    // Throttled until its attempts run out: requeued on its own candidate,
    // then failed there, never moved to the next.
    s.fake.fail("servers.create", 10, FAKE_ERRORS.rateLimited);
    const id = await inRegion(s);
    await s.advance(10 * 60_000);
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: id,
      status: "failed",
      account: "main",
      attempt: { index: 0, of: 2 },
    });
    expect(rows[0]?.failure).toMatch(/^rateLimited: /);
    expect(createdAt(s.fake)).toEqual(Array(5).fill("loc-a/small"));
    expect(callsOf(s.alt, "servers.create")).toEqual([]);
  });

  test("a rate-limited region create is requeued on its candidate, then created there", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-b", serverType: "large" },
    ]);
    s.fake.fail("servers.create", 2, FAKE_ERRORS.rateLimited);
    const id = await inRegion(s);
    await s.advance(60_000);
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: id,
      status: "created",
      account: "main",
      location: "loc-a",
    });
    expect(callsOf(s.alt, "servers.create")).toEqual([]);
  });

  test("credentials error does not fail over", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-a", serverType: "small" },
    ]);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.credentials);
    const id = await inRegion(s);
    await s.settle();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ _id: id, status: "failed" });
    expect(rows[0]?.failure).toMatch(/^credentials: /);
    expect(callsOf(s.alt, "servers.create")).toEqual([]);
    expect(await get(s, id)).toMatchObject({ id, status: "failed" });
  });

  test("validation error does not fail over", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-a", serverType: "small" },
    ]);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    await inRegion(s);
    await s.settle();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.failure).toMatch(/^validation: /);
    expect(callsOf(s.alt, "servers.create")).toEqual([]);
  });

  test("failover then an ambiguous attempt", async () => {
    // Review Focus 1: failover after an ambiguous attempt keeps both rows.
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-b", serverType: "small" },
    ]);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    s.alt.loseResponse("servers.create");
    const id = await inRegion(s);
    await s.settle();

    const [first, second, ...rest] = await servers(s);
    expect(first).toMatchObject({ _id: id, status: "failed" });
    expect(second).toMatchObject({
      status: "unknown",
      account: "alt",
      location: "loc-a",
      attempt: { index: 1, of: 3 },
      attemptOf: id,
    });
    // No third attempt: an ambiguous one stops the chain.
    expect(rest).toEqual([]);
    expect(createdAt(s.alt)).toEqual(["loc-a/small"]);
    // The provider made it, and only once.
    expect(s.alt.resources("server")).toHaveLength(1);

    await s.until(second?.nextCheckAt as number);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    const made = s.alt.resources("server")[0];
    expect(await s.row(second?._id as string)).toMatchObject({
      status: "created",
      providerId: made?.providerId,
    });
    expect(await s.row(id)).toMatchObject({ status: "failed" });
    expect(await get(s, id)).toMatchObject({
      id: second?._id,
      status: "created",
      providerId: made?.providerId,
    });
    expect(await servers(s)).toHaveLength(2);
    expect(callsOf(s.alt, "servers.create")).toHaveLength(1);
  });

  test("IP-pinned create fails on capacity without failover", async () => {
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-a", serverType: "small" },
              { account: "main", location: "loc-a", serverType: "large" },
              { account: "main", location: "loc-b", serverType: "small" },
            ],
          },
        ],
      },
    });
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    s.fake.setStock("loc-a", "small", false);
    const id = await inRegion(s, { reservedIp: ipId });
    await s.settle();

    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: id,
      status: "failed",
      location: "loc-a",
      serverType: "small",
      reservedIp: ipId,
      attempt: { index: 0, of: 3 },
    });
    expect(rows[0]?.failure).toMatch(/^capacity: /);
    // A provider without `reservedIps.regionOf` keeps 0.2.0's note.
    expect(rows[0]?.failure).toContain(
      "a create pinned to a reserved IP never fails over to another candidate",
    );
    // Neither the same location's other type nor another location is tried.
    expect(createdAt(s.fake)).toEqual(["loc-a/small"]);
    // The IP is still live and free for a later create.
    expect(await s.row(ipId)).toMatchObject({ status: "created" });
  });

  test("an IP pin filters the region's candidates before the first attempt", async () => {
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-b", serverType: "small" },
              { account: "main", location: "loc-a", serverType: "small" },
            ],
          },
        ],
      },
    });
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    const id = await inRegion(s, { reservedIp: ipId });
    await s.settle();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: id,
      status: "created",
      location: "loc-a",
      attempt: { index: 1, of: 2 },
    });

    // Pinned out everywhere: PINNED, and nothing is written.
    const elsewhere = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-c" }),
    );
    await s.settle();
    const before = await s.rows("resources");
    await expect(inRegion(s, { reservedIp: elsewhere })).rejects.toMatchObject({
      data: { code: "PINNED" },
    });
    expect(await s.rows("resources")).toEqual(before);
  });

  test("provider without proven matchers never fails over", async () => {
    const s = twoProviders(
      [
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "alt", location: "loc-a", serverType: "small" },
      ],
      { main: { failover: { capacity: false, quota: false } } },
    );
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    const one = await inRegion(s);
    await s.settle();
    s.fake.fail("servers.create", 1, FAKE_ERRORS.quota);
    const two = await inRegion(s, { name: "web-2" });
    await s.settle();

    const rows = await servers(s);
    expect(rows.map((r) => [r._id, r.status])).toEqual([
      [one, "failed"],
      [two, "failed"],
    ]);
    expect(rows[0]?.failure).toMatch(/^capacity: /);
    expect(rows[1]?.failure).toMatch(/^quota: /);
    expect(callsOf(s.alt, "servers.create")).toEqual([]);
  });

  test("the failover flag of the failed attempt's own provider decides", async () => {
    // Capacity proven, quota not: a quota error stops the chain.
    const s = twoProviders(
      [
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "alt", location: "loc-a", serverType: "small" },
      ],
      { main: { failover: { capacity: true, quota: false } } },
    );
    s.fake.fail("servers.create", 1, FAKE_ERRORS.quota);
    await inRegion(s);
    await s.settle();
    expect(await servers(s)).toHaveLength(1);
    expect(callsOf(s.alt, "servers.create")).toEqual([]);
  });

  test("the last candidate's capacity error fails its row, saying none is left", async () => {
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
    s.fake.setStock("loc-b", "small", false);
    const id = await inRegion(s);
    await s.settle();
    const [first, second, ...rest] = await servers(s);
    expect(rest).toEqual([]);
    expect(first?.failure).toMatch(/^capacity: .*candidate 2/);
    expect(second).toMatchObject({ status: "failed", attemptOf: id });
    expect(second?.failure).toMatch(/^capacity: .*no candidate is left/);
    expect(await get(s, id)).toMatchObject({ status: "failed" });
  });
});

describe("skipped candidates", () => {
  test("location without boot-script support is skipped", async () => {
    const s = setup({
      provider: "linode",
      capabilities: {
        bootScript: {
          encoding: "base64",
          maxBytes: 65_536,
          gate: "locationCapability",
        },
      },
      options: {
        accounts: [{ id: "main", provider: "linode" }],
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-c", serverType: "small" },
              { account: "main", location: "loc-a", serverType: "small" },
            ],
          },
        ],
      },
    });
    await s.inComponent((ctx) =>
      ctx.db.insert("catalogLocations", {
        account: "main",
        code: "loc-c",
        bootScript: false,
        syncedAt: NOW,
      }),
    );
    const id = await inRegion(s);
    await s.settle();
    const rows = await servers(s);
    // No row for the skipped candidate: it is skipped, not failed over to.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: id,
      status: "created",
      location: "loc-a",
      attempt: { index: 1, of: 2 },
    });
    expect(createdAt(s.fake)).toEqual(["loc-a/small"]);
  });

  test("a location the catalog hasn't synced yet is tried, the provider validating", async () => {
    const s = setup({
      provider: "linode",
      capabilities: {
        bootScript: {
          encoding: "base64",
          maxBytes: 65_536,
          gate: "locationCapability",
        },
      },
      options: {
        accounts: [{ id: "main", provider: "linode" }],
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-b", serverType: "small" },
              { account: "main", location: "loc-a", serverType: "small" },
            ],
          },
        ],
      },
    });
    await inRegion(s);
    await s.settle();
    expect(createdAt(s.fake)).toEqual(["loc-b/small"]);
  });

  test("no boot-script gate, or no boot script, skips nothing", async () => {
    const regions = [
      {
        name: "eu",
        candidates: [
          { account: "main", location: "loc-c", serverType: "small" },
          { account: "main", location: "loc-a", serverType: "small" },
        ],
      },
    ];
    const seedNoBoot = (s: Setup) =>
      s.inComponent((ctx) =>
        ctx.db.insert("catalogLocations", {
          account: "main",
          code: "loc-c",
          bootScript: false,
          syncedAt: NOW,
        }),
      );

    // gate "none" (the fake's default): never skipped.
    const none = setup({ options: { regions } });
    await seedNoBoot(none);
    await inRegion(none);
    await none.settle();
    expect(createdAt(none.fake)).toEqual(["loc-c/small"]);
    resetAdapters();

    // No `bootScript` handle: nothing to gate.
    const plain = setup({
      capabilities: {
        bootScript: {
          encoding: "base64",
          maxBytes: 65_536,
          gate: "locationCapability",
        },
      },
      options: { regions, bootScript: undefined },
    });
    await seedNoBoot(plain);
    await inRegion(plain);
    await plain.settle();
    expect(createdAt(plain.fake)).toEqual(["loc-c/small"]);
  });

  test("candidate whose provider can't take outbound rules is skipped", async () => {
    const web: FirewallDecl = {
      name: "web",
      inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const s = twoProviders(
      [
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "alt", location: "loc-a", serverType: "small" },
      ],
      {
        main: { firewalls: { attach: "atCreate", outbound: false } },
        options: { firewalls: [web] },
      },
    );
    const id = await inRegion(s, { firewalls: ["web"] });
    await s.settle();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: id,
      status: "created",
      account: "alt",
      attempt: { index: 1, of: 2 },
      firewallNames: ["web"],
    });
    expect(s.fake.calls).toEqual([]);
    expect(s.alt.resources("firewall")).toHaveLength(1);
  });

  test("candidate whose provider can't deny all outbound is skipped", async () => {
    const web: FirewallDecl = {
      name: "web",
      inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
      outbound: [],
    };
    const s = twoProviders(
      [
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "alt", location: "loc-a", serverType: "small" },
      ],
      {
        // Hetzner's shape: outbound rules, but no deny-all.
        main: {
          firewalls: {
            attach: "atCreate",
            outbound: true,
            denyAllOutbound: false,
          },
        },
        options: { firewalls: [web] },
      },
    );
    const id = await inRegion(s, { firewalls: ["web"] });
    await s.settle();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: id,
      status: "created",
      account: "alt",
      attempt: { index: 1, of: 2 },
      firewallNames: ["web"],
    });
    expect(s.fake.calls).toEqual([]);
    expect(s.alt.resources("firewall")).toHaveLength(1);
    expect(
      s.alt.calls.find((c) => c.method === "firewalls.create")?.args[0],
    ).toMatchObject({ outbound: [] });
  });

  test("failover passes over a candidate that can't deny all outbound", async () => {
    const s = twoProviders(
      [
        { account: "alt", location: "loc-a", serverType: "small" },
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "alt", location: "loc-b", serverType: "small" },
      ],
      {
        main: {
          firewalls: {
            attach: "atCreate",
            outbound: true,
            denyAllOutbound: false,
          },
        },
        options: { firewalls: [{ name: "web", inbound: [], outbound: [] }] },
      },
    );
    s.alt.fail("servers.create", 1, FAKE_ERRORS.capacity);
    const id = await inRegion(s, { firewalls: ["web"] });
    await s.settle();
    const [first, second, ...rest] = await servers(s);
    expect(rest).toEqual([]);
    expect(first).toMatchObject({
      _id: id,
      status: "failed",
      account: "alt",
      location: "loc-a",
    });
    expect(second).toMatchObject({
      status: "created",
      account: "alt",
      location: "loc-b",
      attempt: { index: 2, of: 3 },
      attemptOf: id,
    });
    expect(s.fake.calls).toEqual([]);
  });

  test("a region whose only candidate can't deny all outbound is refused before any write", async () => {
    const s = setup({
      capabilities: {
        firewalls: {
          attach: "atCreate",
          outbound: true,
          denyAllOutbound: false,
        },
      },
      options: {
        firewalls: [{ name: "web", inbound: [], outbound: [] }],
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
    const before = await s.rows("resources");
    const refused = inRegion(s, { firewalls: ["web"] });
    await expect(refused).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "firewalls.outbound" },
    });
    // It has outbound rules: what it lacks is deny-all.
    const message = await refused.catch((e) => String(e.data?.message));
    expect(message).toContain(
      "(main/loc-a/small): its provider can't deny all outbound",
    );
    expect(message).not.toContain("lacks");
    expect(await s.rows("resources")).toEqual(before);
    expect(s.fake.calls).toEqual([]);
  });

  test("a region none of whose candidates can serve the create is refused before any write", async () => {
    const web: FirewallDecl = {
      name: "web",
      inbound: [],
      outbound: [{ protocol: "tcp", sources: ["0.0.0.0/0"] }],
    };
    const s = setup({
      capabilities: { firewalls: { attach: "atCreate", outbound: false } },
      options: {
        firewalls: [web],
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
    const before = await s.rows("resources");
    await expect(inRegion(s, { firewalls: ["web"] })).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "firewalls.outbound" },
    });
    expect(await s.rows("resources")).toEqual(before);
  });
});

describe("accounts with no credentials", () => {
  const TWO: RegionCandidate[] = [
    { account: "main", location: "loc-a", serverType: "small" },
    { account: "alt", location: "loc-a", serverType: "small" },
  ];
  /** Records an account's status as a catalog sync would. */
  const recorded = (s: Setup, account: string, configured: boolean) =>
    s.inComponent((ctx) =>
      ctx.db.insert("catalogSyncs", {
        account,
        latest: NOW,
        configured,
        checkedAt: NOW,
      }),
    );

  test("a candidate whose account is recorded not configured is passed over, with no row written", async () => {
    const s = twoProviders(TWO);
    await recorded(s, "main", false);
    const id = await inRegion(s);
    await s.settle();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: id,
      account: "alt",
      status: "created",
    });
    expect(script.calls.map((c) => c.account)).not.toContain("main");
  });

  test("an attempt that meets no credentials fails over, whatever its provider's matchers", async () => {
    const s = twoProviders(TWO, {
      main: { failover: { capacity: false, quota: false } },
    });
    script.respond = (call) =>
      call.account === "main" ? null : { token: "a-token" };
    const id = await inRegion(s);
    await s.settle();
    const rows = await servers(s);
    expect(rows.map((r) => [r.account, r.status])).toEqual([
      ["main", "failed"],
      ["alt", "created"],
    ]);
    expect(rows[0]?._id).toBe(id);
    expect(rows[0]?.failure).toMatch(
      /^NOT_CONFIGURED: account "main" has no credentials on this deployment .*; failing over to candidate 2 /,
    );
    expect(callsOf(s.fake, "servers.create")).toEqual([]);
    expect(createdAt(s.alt)).toEqual(["loc-a/small"]);
    // The attempt never reached `creating`; the next one points back.
    expect(
      script.events.filter((e) => e.type === "status" && e.id === id),
    ).toEqual([
      {
        type: "status",
        id,
        status: "failed",
        previous: "requested",
        failingOver: true,
      },
    ]);
    expect(
      script.events.filter((e) => e.type === "status" && e.id === rows[1]?._id),
    ).toContainEqual(
      expect.objectContaining({ status: "created", attemptOf: id }),
    );
  });

  test("a failover passes over a later candidate recorded not configured", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-a", serverType: "small" },
      { account: "main", location: "loc-b", serverType: "small" },
    ]);
    // The status is recorded after the create was accepted.
    const id = await inRegion(s);
    await recorded(s, "alt", false);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    await s.settle();
    const rows = await servers(s);
    expect(rows.map((r) => [r.account, r.location, r.status])).toEqual([
      ["main", "loc-a", "failed"],
      ["main", "loc-b", "created"],
    ]);
    expect(rows[0]?._id).toBe(id);
    expect(rows[0]?.failure).toContain(
      "(skipped: candidate 2 (alt/loc-a/small): its account has no credentials (as of the last catalog sync))",
    );
    expect(s.alt.calls).toEqual([]);
  });

  test("a direct create on an account recorded not configured is accepted, and fails NOT_CONFIGURED", async () => {
    const s = twoProviders(TWO);
    await recorded(s, "main", false);
    script.respond = () => null;
    const id = await s.created();
    expect(await s.row(id)).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(/^NOT_CONFIGURED: /),
    });
  });

  test("a region whose every candidate is recorded not configured refuses NOT_CONFIGURED before any write", async () => {
    const s = twoProviders(TWO);
    await recorded(s, "main", false);
    await recorded(s, "alt", false);
    const before = await s.rows("resources");
    await expect(inRegion(s)).rejects.toMatchObject({
      data: {
        code: "NOT_CONFIGURED",
        message: expect.stringContaining(
          "candidate 1 (main/loc-a/small): its account has no credentials (as of the last catalog sync)",
        ),
      },
    });
    expect(await s.rows("resources")).toEqual(before);
  });

  test("a candidate that can never take the create reports that, not its missing credentials", async () => {
    const web: FirewallDecl = {
      name: "web",
      inbound: [],
      outbound: [{ protocol: "tcp", sources: ["0.0.0.0/0"] }],
    };
    const s = setup({
      capabilities: { firewalls: { attach: "atCreate", outbound: false } },
      options: {
        firewalls: [web],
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
    await recorded(s, "main", false);
    const refused = inRegion(s, { firewalls: ["web"] });
    await expect(refused).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "firewalls.outbound" },
    });
    const message = await refused.catch((e) => String(e.data?.message));
    expect(message).not.toContain("no credentials");
  });

  test("with no status recorded, each attempt fails over until none is left", async () => {
    const s = twoProviders(TWO);
    script.respond = () => null;
    await inRegion(s);
    await s.settle();
    const rows = await servers(s);
    expect(rows.map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(rows[1]?.failure).toMatch(
      /^NOT_CONFIGURED: .*; no candidate is left in region eu/,
    );
    expect(s.fake.calls).toEqual([]);
    expect(s.alt.calls).toEqual([]);
  });

  test("a create pinned to a reserved IP does not fail over on it", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "main", location: "loc-a", serverType: "large" },
    ]);
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    script.respond = () => null;
    await inRegion(s, { reservedIp: ipId });
    await s.settle();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.failure).toMatch(/^NOT_CONFIGURED: /);
    expect(rows[0]?.failure).toContain(
      "a create pinned to a reserved IP never fails over to another candidate",
    );
  });
});

describe("region creates", () => {
  test("a candidate's own image is a base reference, resolved in its location", async () => {
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              {
                account: "main",
                location: "loc-a",
                serverType: "small",
                image: "debian-12",
              },
              {
                account: "main",
                location: "loc-b",
                serverType: "small",
                image: "ubuntu-24.04",
              },
            ],
          },
        ],
      },
    });
    s.fake.setStock("loc-a", "small", false);
    await s.t.run((ctx) =>
      s.fleet.createServer(ctx, { region: "eu", name: "web-1" }),
    );
    await s.settle();
    const [first, second] = await servers(s);
    expect(first).toMatchObject({ baseImage: "debian-12" });
    expect(second).toMatchObject({
      status: "created",
      baseImage: "ubuntu-24.04",
      image: "base-ubuntu-24.04",
    });
  });

  test("an image the create names is used by every attempt", async () => {
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              {
                account: "main",
                location: "loc-a",
                serverType: "small",
                image: "debian-12",
              },
              {
                account: "main",
                location: "loc-b",
                serverType: "small",
                image: "debian-12",
              },
            ],
          },
        ],
      },
    });
    s.fake.setStock("loc-a", "small", false);
    await inRegion(s, { image: "my-image" });
    await s.settle();
    const images = callsOf(s.fake, "servers.create").map(
      (c) => (c.args[0] as { image: string }).image,
    );
    expect(images).toEqual(["my-image", "my-image"]);
  });

  test("a candidate with no image, for a create naming none, is refused", async () => {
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
    await expect(
      s.t.run((ctx) =>
        s.fleet.createServer(ctx, { region: "eu", name: "web-1" }),
      ),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
  });

  test("an undeclared region is refused", async () => {
    const s = setup();
    await expect(inRegion(s, { region: "nowhere" })).rejects.toMatchObject({
      data: { code: "VALIDATION" },
    });
  });

  test("the create's fields are carried to every attempt", async () => {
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
    const expiresAt = NOW + 3_600_000;
    await inRegion(s, {
      tenant: "acme",
      bootParams: { role: "web" },
      expiresAt,
      protected: true,
    });
    await s.settle();
    const [, second] = await servers(s);
    expect(second).toMatchObject({
      status: "created",
      tenant: "acme",
      bootParams: { role: "web" },
      expiresAt,
      protected: true,
    });
    expect(script.bootCalls[1]).toMatchObject({
      tenant: "acme",
      params: { role: "web" },
    });
  });

  test("deleting by the first id deletes the attempt that made the server", async () => {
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
    const id = await inRegion(s);
    await s.settle();
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.settle();
    const [first, second] = await servers(s);
    expect(first).toMatchObject({ status: "failed" });
    expect(second).toMatchObject({ status: "deleted" });
    expect(s.fake.resources("server")).toEqual([]);
  });

  test("a delete asked for during an attempt stops the chain", async () => {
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
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    // The first attempt's provider call waits at a gate, so the app's
    // delete lands while that row is `creating`.
    let reached = false;
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.create") return;
      reached = true;
      await gate;
    };
    const id = await inRegion(s);
    try {
      for (let i = 0; i < 40 && !reached; i++) {
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(reached).toBe(true);
      expect(await s.row(id)).toMatchObject({ status: "creating" });
      // Through `rowOf`: the first id is the latest attempt so far.
      await s.t.run((ctx) => s.fleet.delete(ctx, id));
      expect(await s.row(id)).toMatchObject({
        status: "creating",
        desired: { present: false },
      });
    } finally {
      // Never leave the action blocked, even when an assertion failed.
      open();
    }
    s.fake.onCall = undefined;
    await s.settle();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed" });
    expect(rows[0]?.failure).toMatch(/a delete was asked for/);
    expect(createdAt(s.fake)).toEqual(["loc-a/small"]);

    // A failed row with no later attempt is deleted at once: nothing was made.
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    expect(await s.row(id)).toMatchObject({ status: "deleted" });
  });

  test("direct creates by account and location stay available", async () => {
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
    const id = await s.created();
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ _id: id, status: "failed" });
    expect(rows[0]?.region).toBeUndefined();
    expect(rows[0]?.attempt).toBeUndefined();
    // A direct create names no region; a region create names no account.
    await expect(
      s.t.run((ctx) =>
        s.fleet.createServer(ctx, {
          region: "eu",
          account: "main",
          name: "web-1",
        } as never),
      ),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
  });
});

/** A region `eu` on the setup's fake over `locations`, each `small`. */
const oneProvider = (
  locations: string[],
  o: Parameters<typeof setup>[0] = {},
) =>
  setup({
    ...o,
    options: {
      regions: [
        {
          name: "eu",
          candidates: locations.map((location) => ({
            account: "main",
            location,
            serverType: "small",
          })),
        },
      ],
      ...o.options,
    },
  });

describe("review round 1", () => {
  test("list shows each failover attempt with attempt and attemptOf", async () => {
    const s = oneProvider(["loc-a", "loc-b", "loc-c"]);
    s.fake.setStock("loc-a", "small", false);
    s.fake.setStock("loc-b", "small", false);
    const id = await inRegion(s);
    await s.settle();
    const listed = await s.t.run((ctx) =>
      s.fleet.list(ctx, {
        kind: "server",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    // Newest first; the first attempt is reachable by id only here.
    expect(
      listed.page.map((r) => ({
        status: r.status,
        location: r.location,
        region: r.region,
        attempt: r.attempt,
        attemptOf: r.attemptOf,
      })),
    ).toEqual([
      {
        status: "created",
        location: "loc-c",
        region: "eu",
        attempt: { index: 2, of: 3 },
        attemptOf: id,
      },
      {
        status: "failed",
        location: "loc-b",
        region: "eu",
        attempt: { index: 1, of: 3 },
        attemptOf: id,
      },
      {
        status: "failed",
        location: "loc-a",
        region: "eu",
        attempt: { index: 0, of: 3 },
        attemptOf: undefined,
      },
    ]);
    expect(listed.page[2]?.id).toBe(id);
    expect(listed.page[2]?.failure).toMatch(/^capacity: /);
  });

  test("a region mixing candidates with and without an image is refused up front when the create names none", async () => {
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              {
                account: "main",
                location: "loc-a",
                serverType: "small",
                image: "debian-12",
              },
              { account: "main", location: "loc-b", serverType: "small" },
            ],
          },
        ],
      },
    });
    const before = await s.rows("resources");
    await expect(
      s.t.run((ctx) =>
        s.fleet.createServer(ctx, { region: "eu", name: "web-1" }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "VALIDATION",
        message: expect.stringMatching(/candidate 2 .*names no image/),
      },
    });
    expect(await s.rows("resources")).toEqual(before);
    // Naming an image makes it whole.
    await inRegion(s);
    await s.settle();
    expect(await servers(s)).toHaveLength(1);
  });

  test("the up-front name check covers only candidates that could take the create", async () => {
    const web: FirewallDecl = {
      name: "web",
      inbound: [],
      outbound: [{ protocol: "tcp", sources: ["0.0.0.0/0"] }],
    };
    const long = "web-server-with-a-long-name-xyz";
    const s = twoProviders(
      [
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "alt", location: "loc-a", serverType: "small" },
      ],
      {
        // `main` carries the fleet id in names and can't take outbound
        // rules: it is skipped, so its name limit doesn't apply.
        main: {
          carriers: { server: "name" },
          firewalls: { attach: "atCreate", outbound: false },
        },
        options: { firewalls: [web] },
      },
    );
    const id = await inRegion(s, { name: long, firewalls: ["web"] });
    await s.settle();
    expect(await s.row(id)).toMatchObject({
      status: "created",
      account: "alt",
      name: long,
    });

    // Where that candidate could take it, the name is refused before any write.
    const before = await s.rows("resources");
    await expect(inRegion(s, { name: long })).rejects.toMatchObject({
      data: { code: "VALIDATION" },
    });
    expect(await s.rows("resources")).toEqual(before);
  });

  test("a provider image id is refused for a region spanning providers", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-a", serverType: "small" },
    ]);
    const before = await s.rows("resources");
    await expect(inRegion(s, { image: "img-123" })).rejects.toMatchObject({
      data: {
        code: "VALIDATION",
        message: expect.stringMatching(/provider image id/),
      },
    });
    expect(await s.rows("resources")).toEqual(before);
    // A base reference, or the candidates' own images, may span providers.
    await inRegion(s, { image: { base: "debian-12" } });
    await s.settle();
    expect(await servers(s)).toHaveLength(1);
  });

  test("power and snapshot on the first id act on the latest attempt", async () => {
    const s = oneProvider(["loc-a", "loc-b"]);
    s.fake.setStock("loc-a", "small", false);
    const id = await inRegion(s);
    await s.settle();
    const [, second] = await servers(s);
    expect(second).toMatchObject({ status: "created" });

    await s.t.run((ctx) => s.fleet.power(ctx, id, "off"));
    await s.settle();
    const power = callsOf(s.fake, "servers.power");
    expect(power).toHaveLength(1);
    expect(power[0]?.args[0]).toBe(second?.providerId);
    expect(await s.row(second?._id as string)).toMatchObject({
      desired: { power: "off" },
    });

    const imageId = await s.t.run((ctx) =>
      s.fleet.snapshot(ctx, { server: id, name: "golden" }),
    );
    expect(await s.row(imageId)).toMatchObject({
      kind: "image",
      source: second?._id,
    });
  });

  test("get and delete on an intermediate attempt's id act on that row", async () => {
    const s = oneProvider(["loc-a", "loc-b", "loc-c"]);
    s.fake.setStock("loc-a", "small", false);
    s.fake.setStock("loc-b", "small", false);
    await inRegion(s);
    await s.settle();
    const [, middle, last] = await servers(s);
    expect(await get(s, middle?._id as string)).toMatchObject({
      id: middle?._id,
      status: "failed",
      attempt: { index: 1, of: 3 },
    });
    await s.t.run((ctx) => s.fleet.delete(ctx, middle?._id as string));
    await s.settle();
    expect(await s.row(middle?._id as string)).toMatchObject({
      status: "deleted",
    });
    expect(await s.row(last?._id as string)).toMatchObject({
      status: "created",
    });
    expect(callsOf(s.fake, "servers.delete")).toEqual([]);
  });

  test("failOver on an unknown row fails it without failing over", async () => {
    const s = oneProvider(["loc-a", "loc-b"]);
    const id = await inRegion(s);
    const configHash = (await s.row(id))?.configHash as string;
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "unknown" }));
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.resources.failOver, {
        rowId: id,
        configHash,
        reason: "capacity: no capacity",
      }),
    );
    const rows = await servers(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed" });
    expect(rows[0]?.failure).toMatch(/^capacity: no capacity; .*unknown/);
  });
});

describe("failover events", () => {
  const statusOf = (id: string) =>
    script.events.filter((e) => e.type === "status" && e.id === id) as Extract<
      (typeof script.events)[number],
      { type: "status" }
    >[];

  test("failover emits failed with failingOver, then created with attemptOf", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-b", serverType: "large" },
    ]);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    const id = await inRegion(s);
    await s.settle();
    const [, second] = await servers(s);
    const secondId = second?._id as string;

    // The first attempt's events carry no `attemptOf`: their id is the one held.
    expect(statusOf(id)).toEqual([
      { type: "status", id, status: "creating", previous: "requested" },
      {
        type: "status",
        id,
        status: "failed",
        previous: "creating",
        failingOver: true,
      },
    ]);
    // The later attempt's events keep their own id and point at the first.
    expect(statusOf(secondId)).toEqual([
      {
        type: "status",
        id: secondId,
        status: "creating",
        previous: "requested",
        attemptOf: id,
      },
      {
        type: "status",
        id: secondId,
        status: "created",
        previous: "creating",
        attemptOf: id,
      },
    ]);
    const failedAt = script.events.findIndex(
      (e) => e.type === "status" && e.id === id && e.status === "failed",
    );
    const createdAt = script.events.findIndex(
      (e) => e.type === "status" && e.id === secondId && e.status === "created",
    );
    expect(failedAt).toBeGreaterThanOrEqual(0);
    expect(createdAt).toBeGreaterThan(failedAt);
  });

  test("last attempt failing emits a final failed event", async () => {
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
    s.fake.setStock("loc-b", "small", false);
    const id = await inRegion(s);
    await s.settle();
    const [, second] = await servers(s);
    const secondId = second?._id as string;

    const failed = script.events.filter(
      (e) => e.type === "status" && e.status === "failed",
    );
    expect(failed).toEqual([
      {
        type: "status",
        id,
        status: "failed",
        previous: "creating",
        failingOver: true,
      },
      // Final: from the chain's last attempt, without `failingOver`.
      {
        type: "status",
        id: secondId,
        status: "failed",
        previous: "creating",
        attemptOf: id,
      },
    ]);
  });

  test("a later attempt failing on a class that doesn't fail over is final too", async () => {
    const s = twoProviders([
      { account: "main", location: "loc-a", serverType: "small" },
      { account: "alt", location: "loc-b", serverType: "large" },
    ]);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    s.alt.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const id = await inRegion(s);
    await s.settle();
    const [, second] = await servers(s);
    expect(statusOf(second?._id as string).at(-1)).toEqual({
      type: "status",
      id: second?._id,
      status: "failed",
      previous: "creating",
      attemptOf: id,
    });
  });
});
