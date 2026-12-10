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
      image: "base-debian",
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

    // Each attempt rendered its own script, with its own token and URL.
    expect(script.bootCalls.map((c) => c.id)).toEqual([id, second?._id]);
    const [url1, url2] = script.bootCalls.map((c) => c.bootedUrl);
    expect(url1).not.toBe(url2);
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
    expect(rows[0]?.failure).toMatch(/reserved IP/);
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
    const id = await inRegion(s);
    // The delete lands while the first attempt is in flight. (A delete of a
    // `creating` row only sets `desired.present`; the app's mutation can't
    // run from inside the component's action here, so it is set directly.)
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.create") return;
      s.fake.onCall = undefined;
      expect(await s.row(id)).toMatchObject({ status: "creating" });
      await s.inComponent((ctx) =>
        ctx.db.patch(id, { desired: { present: false, power: "on" } }),
      );
    };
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
