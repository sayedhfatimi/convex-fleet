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
import { resetScript } from "../../test/app/script.js";
import { HOUR, NOW, setup } from "../../test/harness.js";
import { FAKE_ERRORS, type FakeCall } from "../providers/fake.js";
import { GCP_CAPABILITIES } from "../providers/gcp/capabilities.js";
import { resetAdapters } from "../providers/registry.js";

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
