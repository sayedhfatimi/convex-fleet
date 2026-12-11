/// <reference types="vite/client" />
/**
 * Not GCP adapter coverage: the component under GCP's declarations, on the
 * fake (GCP plan Task 8). The component over an account declared with GCP's
 * capabilities, on the fake adapter. The fake classifies its own `FAKE_ERRORS`,
 * never Google's codes, so these suites prove the component follows GCP's
 * declarations (its `failover` flags, `listsPerLocation` false, inline
 * keys, no `setCarrier` on reserved IPs and firewalls); Google's codes are
 * proven by `src/providers/gcp/errors.test.ts` and the operation-error
 * tests. The fake's locations `loc-a` and `loc-b` stand for two zones.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, NOW, setup } from "../../test/harness.js";
import { FAKE_ERRORS, type FakeCall } from "../providers/fake.js";
import { GCP_CAPABILITIES } from "../providers/gcp/capabilities.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import type {
  AdapterContext,
  CreateServerInput,
  FleetAdapter,
} from "../providers/types.js";
import { FleetError, type RegionDecl } from "../shared/types.js";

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

const TWO_ZONES = {
  regions: [
    {
      name: "us",
      candidates: [
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "main", location: "loc-b", serverType: "small" },
      ],
    },
  ],
};

/** A GCP-shaped account: the fake with GCP's declarations and no setCarrier where GCP has none. */
function gcp(options = {}) {
  const s = setup({
    provider: "gcp",
    capabilities: GCP_CAPABILITIES,
    options: { ...TWO_ZONES, ...options },
  });
  const fake = s.fake as unknown as Record<string, Record<string, unknown>>;
  delete fake.reservedIps?.setCarrier;
  delete fake.firewalls?.setCarrier;
  return s;
}

const inRegion = (s: ReturnType<typeof gcp>) =>
  s.t.run((ctx) =>
    s.fleet.createServer(ctx, {
      region: "us",
      image: { base: "debian-cloud/debian-12" },
      name: "web-1",
    }),
  );

describe("a GCP-shaped account", () => {
  test("a region of two zones fails over on capacity, and on quota", async () => {
    for (const error of [FAKE_ERRORS.capacity, FAKE_ERRORS.quota]) {
      resetAdapters();
      const s = gcp();
      s.fake.fail("servers.create", 1, error);
      await inRegion(s);
      await s.settle();
      const rows = (await s.rows("resources")).filter(
        (r) => r.kind === "server",
      );
      expect(rows.map((r) => [r.location, r.status])).toEqual([
        ["loc-a", "failed"],
        ["loc-b", "created"],
      ]);
    }
  });

  test("a lost create reply leaves the row unknown, and it reconciles by token", async () => {
    const s = gcp();
    s.fake.loseResponse("servers.create");
    const id = await s.created();
    const lost = await s.row(id);
    expect(lost).toMatchObject({ status: "unknown" });
    await s.until(lost?.nextCheckAt as number);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(await s.row(id)).toMatchObject({
      status: "created",
      providerId: s.fake.resources("server")[0]?.providerId,
    });
    expect(callsOf(s.fake, "servers.create")).toHaveLength(1);
  });

  test("the sweep lists each kind once per account, with no location, and deletes only this fleet's orphans", async () => {
    const s = gcp();
    const ours = s.fake.seed("server", {
      createdAt: NOW - 2 * HOUR,
      carrier: { fleetId: "dev", token: "orphan0000000001" },
    });
    const theirs = s.fake.seed("server", {
      createdAt: NOW - 2 * HOUR,
      carrier: { fleetId: "prod", token: "orphan0000000002" },
    });
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle();
    expect(s.fake.resources("server").map((r) => r.providerId)).toEqual([
      theirs.providerId,
    ]);
    expect(ours.providerId).not.toBe(theirs.providerId);
    const lists = callsOf(s.fake, "servers.list");
    expect(lists.length).toBeGreaterThan(0);
    for (const call of lists) {
      expect((call.args[0] as { location?: string }).location).toBeUndefined();
    }
    // Inline keys: no key listing at all.
    expect(callsOf(s.fake, "sshKeys.list")).toEqual([]);
  });

  test("adoption puts the carrier on servers and images, and adopts IPs and firewall rules without one", async () => {
    const s = gcp();
    const adopt = async (
      kind: "server" | "image" | "reservedIp" | "firewall",
      providerId: string,
    ) => {
      const runId = await s.t.run((ctx) =>
        s.fleet.adopt(ctx, {
          account: "main",
          kind,
          match: { ids: [providerId] },
        }),
      );
      await s.settle();
      const report = await s.t.run((ctx) => s.fleet.adoptReport(ctx, runId));
      return report?.findings[0];
    };
    const server = s.fake.seed("server", {});
    const image = s.fake.seed("image", {});
    const ip = s.fake.seed("reservedIp", {});
    const rule = s.fake.seed("firewall", {});
    expect(await adopt("server", server.providerId)).toMatchObject({
      action: "adopted",
    });
    expect(await adopt("image", image.providerId)).toMatchObject({
      action: "adopted",
    });
    for (const [kind, id] of [
      ["reservedIp", ip.providerId],
      ["firewall", rule.providerId],
    ] as const) {
      expect(await adopt(kind, id), kind).toMatchObject({
        action: "noCarrier",
        reason: expect.stringMatching(/^noSetCarrier: /),
      });
    }
    expect(callsOf(s.fake, "servers.setCarrier")).toHaveLength(1);
    expect(callsOf(s.fake, "images.setCarrier")).toHaveLength(1);
  });
});

// Plan Contracts 1 and 2 (0.3.0): on GCP a static address binds in any zone
// of its region, so its pin is the region, and a region create pinned to
// it fails over within that region.
const REGIONS: Record<string, string> = {
  "loc-a": "r1",
  "loc-b": "r1",
  "loc-c": "r2",
  r1: "r1",
};
const regionOf = (l: string) => REGIONS[l] ?? null;

const THREE_ZONES = {
  regions: [
    {
      name: "us",
      candidates: [
        { account: "main", location: "loc-a", serverType: "small" },
        { account: "main", location: "loc-b", serverType: "small" },
        { account: "main", location: "loc-c", serverType: "small" },
      ],
    },
  ],
};

/**
 * `gcp()` whose adapter has `reservedIps.regionOf` (`loc-a` and `loc-b` in
 * `r1`, `loc-c` in `r2`). The fake itself binds an address only in its own
 * location, so its `servers.create` is wrapped to move the address within
 * its region first, as GCP binds it anywhere there. Calls and failures are
 * still the original fake's (`s.fake`).
 */
function regional(
  of: (l: string) => string | null = regionOf,
  regions: { regions: RegionDecl[] } = THREE_ZONES,
) {
  const s = gcp(regions);
  const fake = s.fake;
  const ips = fake.reservedIps as NonNullable<FleetAdapter["reservedIps"]>;
  registerAdapter("gcp", {
    ...fake,
    reservedIps: { ...ips, regionOf: of },
    servers: {
      ...fake.servers,
      create: (ctx: AdapterContext, i: CreateServerInput) => {
        const ip = i.reservedIp;
        const region = ip === undefined ? null : of(ip.location);
        if (ip !== undefined && region !== null) {
          if (region === of(i.location)) {
            fake.update("reservedIp", ip.providerId, { location: i.location });
          }
        }
        return fake.servers.create(ctx, i);
      },
    },
  } as FleetAdapter);
  return s;
}

type Regional = ReturnType<typeof regional>;

const madeIp = async (s: Regional, location = "loc-a") => {
  const id = await s.t.run((ctx) =>
    s.fleet.createReservedIp(ctx, { account: "main", location }),
  );
  await s.settle();
  return id;
};

const inRegionWith = (s: Regional, reservedIp: string, name = "web-1") =>
  s.t.run((ctx) =>
    s.fleet.createServer(ctx, {
      region: "us",
      image: { base: "debian-cloud/debian-12" },
      name,
      reservedIp,
    }),
  );

const serverRows = async (s: Regional) =>
  (await s.rows("resources"))
    .filter((r) => r.kind === "server")
    .sort((a, b) => (a.createdAt as number) - (b.createdAt as number));

describe("a GCP-shaped account binds a reserved IP anywhere in its region", () => {
  test("a direct create in another zone of the IP's region binds it", async () => {
    const s = regional();
    const ip = await madeIp(s);
    const id = await s.created({ reservedIp: ip, location: "loc-b" });
    const row = await s.row(id);
    expect(row).toMatchObject({
      status: "created",
      location: "loc-b",
      reservedIp: ip,
    });
    const [held] = s.fake.resources("reservedIp");
    expect(held?.serverId).toBe(row?.providerId);
  });

  test("a region create pinned to the IP fails over to another zone of its region", async () => {
    const s = regional();
    const ip = await madeIp(s);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    await inRegionWith(s, ip);
    await s.settle();
    const rows = await serverRows(s);
    expect(rows.map((r) => [r.location, r.status, r.reservedIp])).toEqual([
      ["loc-a", "failed", ip],
      ["loc-b", "created", ip],
    ]);
    expect(rows[0]?.failure).toMatch(/failing over to candidate 2/);
    expect(rows[1]?.attempt).toEqual({ index: 1, of: 3 });
  });

  test("it fails over to another server type in the same zone too", async () => {
    const s = regional(regionOf, {
      regions: [
        {
          name: "us",
          candidates: [
            { account: "main", location: "loc-a", serverType: "small" },
            { account: "main", location: "loc-a", serverType: "large" },
            { account: "main", location: "loc-b", serverType: "small" },
          ],
        },
      ],
    });
    const ip = await madeIp(s);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    await inRegionWith(s, ip);
    await s.settle();
    const rows = await serverRows(s);
    expect(
      rows.map((r) => [r.location, r.serverType, r.status, r.reservedIp]),
    ).toEqual([
      ["loc-a", "small", "failed", ip],
      ["loc-a", "large", "created", ip],
    ]);
    expect(rows[1]?.attempt).toEqual({ index: 1, of: 3 });
  });

  test("the chain ends at the region's edge", async () => {
    const s = regional();
    const ip = await madeIp(s);
    s.fake.fail("servers.create", 2, FAKE_ERRORS.capacity);
    await inRegionWith(s, ip);
    await s.settle();
    const rows = await serverRows(s);
    expect(rows.map((r) => [r.location, r.status])).toEqual([
      ["loc-a", "failed"],
      ["loc-b", "failed"],
    ]);
    expect(rows[1]?.failure).toMatch(/no candidate is left in region us/);
    // loc-c is in another region: never tried.
    expect(
      callsOf(s.fake, "servers.create").map(
        (c) => (c.args[0] as { location: string }).location,
      ),
    ).toEqual(["loc-a", "loc-b"]);
  });

  test("an IP whose region the adapter doesn't know pins exactly, and never fails over", async () => {
    const s = regional(() => null);
    const ip = await madeIp(s);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    await inRegionWith(s, ip);
    await s.settle();
    const rows = await serverRows(s);
    expect(rows.map((r) => [r.location, r.status])).toEqual([
      ["loc-a", "failed"],
    ]);
    expect(rows[0]?.failure).toContain(
      "a create pinned to a reserved IP never fails over to another candidate",
    );
  });

  test("an IP another live server holds by then ends the chain", async () => {
    const s = regional();
    const ip = await madeIp(s);
    const other = await s.created({ name: "web-0", location: "loc-b" });
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    const id = await inRegionWith(s, ip);
    // Another row takes the IP before the refusal comes back.
    await s.inComponent((ctx) => ctx.db.patch(other, { reservedIp: ip }));
    await s.settle();
    const rows = await serverRows(s);
    expect(rows.map((r) => r._id)).toEqual([other, id]);
    expect((await s.row(id))?.failure).toContain(
      `failover stopped: reserved IP ${ip} is held by server ${other}`,
    );
  });

  test("an adopted address passes the pin, but its create fails FOREIGN", async () => {
    const s = regional();
    const listed = s.fake.seed("reservedIp", { location: "r1" });
    const runId = await s.t.run((ctx) =>
      s.fleet.adopt(ctx, {
        account: "main",
        kind: "reservedIp",
        match: { ids: [listed.providerId] },
      }),
    );
    await s.settle();
    const report = await s.t.run((ctx) => s.fleet.adoptReport(ctx, runId));
    const adopted = report?.findings[0]?.id;
    if (adopted === undefined) throw new Error("not adopted");
    const id = await s.created({ reservedIp: adopted, location: "loc-a" });
    const row = await s.row(id);
    expect(row).toMatchObject({ status: "failed" });
    expect(row?.failure).toContain(
      "does not carry this fleet's id; not attached",
    );
    expect(callsOf(s.fake, "servers.create")).toEqual([]);
  });
});

// Plan Contract 5: GCP's adapter refuses to delete a lone rule. A rule whose
// description carries this fleet's carrier (forged: no fleet rule is ever
// lone) passes `deleteOwned`'s read; the adapter's own FOREIGN then reaches
// `refuseDelete`, once, never retried.
describe("a GCP-shaped lone rule's delete", () => {
  test("the adapter's FOREIGN is a refused delete, reported, never retried", async () => {
    const s = gcp();
    let deletes = 0;
    registerAdapter("gcp", {
      ...s.fake,
      firewalls: {
        ...(s.fake.firewalls as NonNullable<FleetAdapter["firewalls"]>),
        delete: async () => {
          deletes++;
          throw new FleetError(
            "FOREIGN",
            "on GCP only a fleet rule group is deleted, never a lone firewall rule",
          );
        },
      },
    } as FleetAdapter);
    const rule = s.fake.seed("firewall", {
      carrier: { fleetId: "dev", token: "forged0000000001" },
    });
    const runId = await s.t.run((ctx) =>
      s.fleet.adopt(ctx, {
        account: "main",
        kind: "firewall",
        match: { ids: [rule.providerId] },
      }),
    );
    await s.settle();
    const report = await s.t.run((ctx) => s.fleet.adoptReport(ctx, runId));
    const id = report?.findings[0]?.id;
    if (id === undefined) throw new Error("not adopted");
    await s.t.run((ctx) => s.fleet.unprotect(ctx, id));
    const before = (await s.row(id))?.status;
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.settle();
    await s.advance(HOUR);
    expect(await s.row(id)).toMatchObject({
      status: before,
      desired: { present: true },
    });
    expect(deletes).toBe(1);
    expect(script.events).toContainEqual({
      type: "deleteRefused",
      id,
      reason:
        "FOREIGN: on GCP only a fleet rule group is deleted, never a lone firewall rule",
    });
  });
});
