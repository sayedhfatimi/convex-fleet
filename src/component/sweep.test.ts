/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, setup } from "../../test/harness.js";
import type { Fleet } from "../client/index.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import type { AdapterContext } from "../providers/types.js";
import type { FleetEvent, ResourceKind } from "../shared/types.js";

// Each test drives whole pools through fake time.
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

type Setup = ReturnType<typeof setup>;

/** A row token as a carrier holds one: 16 lower-case letters and digits. */
const TOKEN = "orphan0000000001";
const OLD = NOW - 2 * HOUR;

const callsOf = (s: Setup, method: string) =>
  s.fake.calls.filter((c) => c.method === method);

/** Runs a sweep to the end; returns its run ids. */
async function sweep(s: Setup, by: Fleet = s.fleet): Promise<string[]> {
  const ids = await s.t.run((ctx) => by.sweep(ctx));
  await s.settle();
  return ids;
}

/** The report of a sweep's run for one kind (account `main` unless named). */
async function reportOf(
  s: Setup,
  ids: string[],
  kind: ResourceKind,
  account = "main",
) {
  for (const id of ids) {
    const report = await s.t.run((ctx) => s.fleet.sweepReport(ctx, id));
    if (report?.kind === kind && report.account === account) return report;
  }
  throw new Error(`no ${kind} run for ${account}`);
}

const sweepEvents = () =>
  script.events.filter(
    (e): e is Extract<FleetEvent, { type: "sweepDeleted" | "sweepReported" }> =>
      e.type === "sweepDeleted" || e.type === "sweepReported",
  );

describe("the sweep", () => {
  test("deletes our orphan older than grace", async () => {
    const s = setup();
    const orphan = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toEqual([]);
    const report = await reportOf(s, ids, "server");
    expect(report).toMatchObject({ deleted: 1, reported: 0, dryRun: false });
    expect(report.finishedAt).toBeGreaterThanOrEqual(NOW);
    expect(report.findings).toEqual([
      expect.objectContaining({
        providerId: orphan.providerId,
        action: "deleted",
        reason: expect.stringMatching(/^orphan: /),
      }),
    ]);
    expect(sweepEvents()).toEqual([
      {
        type: "sweepDeleted",
        account: "main",
        kind: "server",
        providerId: orphan.providerId,
        runId: report.runId,
      },
    ]);
    // Checked to be ours right before the delete.
    const del = callsOf(s, "servers.delete");
    expect(del).toHaveLength(1);
    const reads = s.fake.calls.map((c) => c.method);
    expect(reads.lastIndexOf("servers.get")).toBeLessThan(
      reads.indexOf("servers.delete"),
    );
  });

  test("keeps our orphan younger than grace", async () => {
    const s = setup();
    s.fake.seed("server", {
      createdAt: NOW - 10 * MINUTE,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect((await reportOf(s, ids, "server")).findings).toEqual([]);
  });

  test("reports unlabelled", async () => {
    const s = setup();
    const bare = s.fake.seed("server", { createdAt: OLD });
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    const report = await reportOf(s, ids, "server");
    expect(report).toMatchObject({ deleted: 0, reported: 1 });
    expect(report.findings).toEqual([
      expect.objectContaining({
        providerId: bare.providerId,
        action: "reported",
        reason: expect.stringMatching(/^unlabelled: /),
      }),
    ]);
    expect(sweepEvents()).toEqual([
      expect.objectContaining({
        type: "sweepReported",
        providerId: bare.providerId,
        reason: expect.stringMatching(/^unlabelled: /),
      }),
    ]);
  });

  test("reports other fleet", async () => {
    const s = setup();
    const theirs = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "prod", token: TOKEN },
    });
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        providerId: theirs.providerId,
        action: "reported",
        reason: expect.stringMatching(/^otherFleet: /),
      }),
    ]);
  });

  test("reports carrier-none kind", async () => {
    const s = setup({ capabilities: { carriers: { reservedIp: "none" } } });
    // Ours, registered: left alone.
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    const registered = (await s.row(ipId))?.providerId;
    // Unregistered: unattached is reported, attached (some server's) is not.
    const loose = s.fake.seed("reservedIp", { createdAt: OLD });
    s.fake.seed("reservedIp", { createdAt: OLD, serverId: "srv-elsewhere" });
    await s.advance(2 * HOUR);

    const ids = await sweep(s);
    expect(s.fake.resources("reservedIp")).toHaveLength(3);
    expect(callsOf(s, "reservedIps.delete")).toEqual([]);
    const report = await reportOf(s, ids, "reservedIp");
    expect(report.findings).toEqual([
      expect.objectContaining({
        providerId: loose.providerId,
        action: "reported",
        reason: expect.stringMatching(/^carrierNone: /),
      }),
    ]);
    expect(report.findings.map((f) => f.providerId)).not.toContain(registered);
  });

  test("never deletes protected", async () => {
    const s = setup();
    const id = await s.created({ protected: true, expiresAt: NOW + MINUTE });
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        id,
        action: "reported",
        reason: expect.stringMatching(/^protected: /),
      }),
    ]);
  });

  test("deletes past expiresAt", async () => {
    const s = setup();
    const id = await s.created({ expiresAt: NOW + 30 * MINUTE });
    const providerId = (await s.row(id))?.providerId;
    // Not expired yet: left alone.
    let ids = await sweep(s);
    expect((await reportOf(s, ids, "server")).findings).toEqual([]);

    await s.advance(2 * HOUR);
    ids = await sweep(s);
    expect(s.fake.resources("server")).toEqual([]);
    // Through the row's own delete.
    expect(await s.row(id)).toMatchObject({ status: "deleted" });
    const report = await reportOf(s, ids, "server");
    expect(report.findings).toEqual([
      expect.objectContaining({
        id,
        providerId,
        action: "deleted",
        reason: expect.stringMatching(/^expired: /),
      }),
    ]);
    expect(sweepEvents()).toEqual([
      expect.objectContaining({ type: "sweepDeleted", id, providerId }),
    ]);
  });

  test("marks a live row whose resource is missing", async () => {
    const s = setup();
    const id = await s.created();
    const providerId = (await s.row(id))?.providerId as string;
    // Gone behind the component's back.
    await s.fake.servers.delete({} as AdapterContext, providerId);
    await s.advance(5 * MINUTE);
    const ids = await sweep(s);
    const row = await s.row(id);
    expect(row).toMatchObject({
      status: "created",
      observed: { state: "missing", missing: true },
    });
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        id,
        providerId,
        action: "reported",
        reason: expect.stringMatching(/^missing: /),
      }),
    ]);
  });

  test("dry-run deletes nothing and records wouldDelete", async () => {
    const s = setup({ options: { sweep: { dryRun: true } } });
    const orphan = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    const id = await s.created({ expiresAt: NOW + MINUTE });
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(2);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(await s.row(id)).toMatchObject({ status: "created" });
    const report = await reportOf(s, ids, "server");
    expect(report).toMatchObject({ dryRun: true, deleted: 0, wouldDelete: 2 });
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: orphan.providerId,
          action: "wouldDelete",
        }),
        expect.objectContaining({ id, action: "wouldDelete" }),
      ]),
    );
    expect(sweepEvents().map((e) => e.type)).toEqual([
      "sweepReported",
      "sweepReported",
    ]);
  });

  test("imported foreign row is reported, not deleted", async () => {
    const s = setup();
    // Prod's row and server, as a data import into dev leaves them.
    const prod = s.makeFleet({ fleetId: "prod" });
    const id = await s.created({ expiresAt: NOW + MINUTE }, prod);
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        id,
        action: "reported",
        reason: expect.stringMatching(/^otherFleet: /),
      }),
    ]);
  });

  test("visits an account with no rows", async () => {
    const s = setup({
      options: {
        accounts: [
          { id: "main", provider: "hetzner" },
          { id: "spare", provider: "hetzner" },
        ],
      },
    });
    const ids = await sweep(s);
    // One run per account and kind the provider has.
    expect(ids).toHaveLength(10);
    const listed = script.calls.filter((c) => c.purpose === "list");
    expect(listed.filter((c) => c.account === "spare")).toHaveLength(5);
    const report = await reportOf(s, ids, "server", "spare");
    expect(report).toMatchObject({ account: "spare", findings: [] });
    expect(report.finishedAt).toBeGreaterThanOrEqual(NOW);
  });

  test("kept IP of a deleted server is not swept", async () => {
    const s = setup();
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    const server = await s.created({ reservedIp: ipId });
    await s.t.run((ctx) => s.fleet.delete(ctx, server));
    await s.settle();
    expect(await s.row(server)).toMatchObject({ status: "deleted" });
    await s.advance(2 * HOUR);

    const ids = await sweep(s);
    expect(s.fake.resources("reservedIp")).toHaveLength(1);
    expect(callsOf(s, "reservedIps.delete")).toEqual([]);
    expect(await s.row(ipId)).toMatchObject({ status: "created" });
    expect((await reportOf(s, ids, "reservedIp")).findings).toEqual([]);
  });

  test("resource of an unknown row is matched by token, not swept", async () => {
    const s = setup();
    s.fake.loseResponse("servers.create");
    const id = await s.created();
    expect(await s.row(id)).toMatchObject({ status: "unknown" });
    expect((await s.row(id))?.providerId).toBeUndefined();
    // Past the grace, with no tick to resolve it.
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    const server = s.fake.resources("server")[0];
    expect(server).toBeDefined();
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(await s.row(id)).toMatchObject({
      status: "created",
      providerId: server?.providerId,
    });
    expect((await reportOf(s, ids, "server")).findings).toEqual([]);
  });

  test("resource without a creation time waits grace after first sight", async () => {
    const s = setup();
    s.fake.seed("server", {
      createdAt: undefined,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    await sweep(s);
    await s.advance(50 * MINUTE);
    await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);

    await s.advance(15 * MINUTE);
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toEqual([]);
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({ action: "deleted" }),
    ]);
  });

  test("aws sweep lists region, filter and row locations", async () => {
    const s = setup({
      provider: "aws",
      // Firewalls scoped per location: the provider lists per location.
      capabilities: { scope: { firewall: "location", sshKey: "location" } },
      options: {
        accounts: [
          { id: "main", provider: "aws", catalog: { locations: ["loc-b"] } },
        ],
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
    // A row in a location neither the regions nor the filter name.
    await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-c" }),
    );
    await s.settle();
    s.fake.calls.length = 0;

    await sweep(s);
    const locations = callsOf(s, "servers.list").map(
      (c) => (c.args[0] as { location?: string }).location,
    );
    expect([...locations].sort()).toEqual(["loc-a", "loc-b", "loc-c"]);
    const ipLocations = callsOf(s, "reservedIps.list").map(
      (c) => (c.args[0] as { location?: string }).location,
    );
    expect([...ipLocations].sort()).toEqual(["loc-a", "loc-b", "loc-c"]);
  });
});

describe("the sweep, beyond its branches", () => {
  test("a late resource of a failed row is deleted", async () => {
    const s = setup();
    s.fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const id = await s.created();
    expect(await s.row(id)).toMatchObject({ status: "failed" });
    const token = (await s.row(id))?.token as string;
    // The provider made it after all, later.
    const late = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token },
    });
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toEqual([]);
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        id,
        providerId: late.providerId,
        action: "deleted",
        reason: "orphan: its row is failed",
      }),
    ]);
  });

  test("an orphan whose carrier changes before the delete is reported, not deleted", async () => {
    const s = setup();
    const orphan = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    // Between the listing and the delete, another fleet takes it over.
    s.fake.onCall = (call) => {
      if (call.method === "servers.get") {
        s.fake.update("server", orphan.providerId, {
          labels: {
            "convex-fleet/fleet": "prod",
            "convex-fleet/token": TOKEN,
          },
        });
      }
    };
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    const report = await reportOf(s, ids, "server");
    expect(report).toMatchObject({ deleted: 0, reported: 1 });
    expect(report.findings).toEqual([
      expect.objectContaining({
        providerId: orphan.providerId,
        action: "reported",
        reason: expect.stringMatching(/^refused: FOREIGN: /),
      }),
    ]);
  });

  test("an expired reserved IP a live server holds is reported, not deleted", async () => {
    const s = setup();
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    const server = await s.created({ reservedIp: ipId });
    await s.inComponent((ctx) =>
      ctx.db.patch(ipId, { expiresAt: NOW + MINUTE }),
    );
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    expect(s.fake.resources("reservedIp")).toHaveLength(1);
    expect(await s.row(ipId)).toMatchObject({ status: "created" });
    expect((await reportOf(s, ids, "reservedIp")).findings).toEqual([
      expect.objectContaining({
        id: ipId,
        action: "reported",
        reason: `held: its expiresAt has passed, but server ${server} holds it`,
      }),
    ]);
  });

  test("a sweep without a fleet id is refused", async () => {
    const s = setup();
    const none = s.makeFleet({ fleetId: "" });
    await expect(s.t.run((ctx) => none.sweep(ctx))).rejects.toMatchObject({
      data: { code: "NO_FLEET_ID" },
    });
    expect(await s.rows("sweepRuns")).toEqual([]);
  });

  test("a refused listing stops the run with its reason", async () => {
    const s = setup();
    script.respond = (call) =>
      call.purpose === "list" ? null : { token: "unused" };
    const ids = await sweep(s);
    const report = await reportOf(s, ids, "server");
    expect(report.finishedAt).toBeGreaterThanOrEqual(NOW);
    expect(report.failure).toMatch(/^CREDENTIALS: /);
    expect(s.fake.calls).toEqual([]);
  });
});
