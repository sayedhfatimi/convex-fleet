/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, setup } from "../../test/harness.js";
import type { Fleet } from "../client/index.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import type { AdapterContext } from "../providers/types.js";
import type { FleetEvent, ResourceKind } from "../shared/types.js";
import { internal } from "./_generated/api.js";
import * as leases from "./leases.js";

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

  test("a resource the provider is already deleting is not swept again", async () => {
    const s = setup();
    s.fake.seed("server", {
      createdAt: OLD,
      state: "deleting",
      carrier: { fleetId: "dev", token: TOKEN },
    });
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(sweepEvents()).toEqual([]);
    expect((await reportOf(s, ids, "server")).findings).toEqual([]);
  });

  test("a resource whose creation time isn't a number counts as young (fails closed)", async () => {
    const s = setup();
    s.fake.seed("server", {
      createdAt: Number.NaN,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(sweepEvents()).toEqual([]);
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

  test("a report says whether its run's account had no credentials", async () => {
    const s = setup();
    const [id] = await sweep(s);
    const run = await s.t.run((ctx) => s.fleet.sweepReport(ctx, id as string));
    expect(run?.notConfigured).toBeUndefined();
    await s.inComponent((ctx) =>
      ctx.db.patch(id as string, { notConfigured: true }),
    );
    const marked = await s.t.run((ctx) =>
      s.fleet.sweepReport(ctx, id as string),
    );
    expect(marked?.notConfigured).toBe(true);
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
    // Recorded when the row's delete starts: whether it lands is the row's.
    expect(report).toMatchObject({ deleted: 0, reported: 1 });
    expect(report.findings).toEqual([
      expect.objectContaining({
        id,
        providerId,
        action: "reported",
        reason: expect.stringMatching(/^expired: its row's delete started/),
      }),
    ]);
    expect(sweepEvents()).toEqual([
      expect.objectContaining({ type: "sweepReported", id, providerId }),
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
    script.respond = (call) => {
      if (call.purpose === "list") throw new Error("the vault is down");
      return { token: "unused" };
    };
    const ids = await sweep(s);
    const report = await reportOf(s, ids, "server");
    expect(report.finishedAt).toBeGreaterThanOrEqual(NOW);
    expect(report.failure).toBe("CREDENTIALS: credentials callback failed");
    expect(report.notConfigured).toBeUndefined();
    expect(s.fake.calls).toEqual([]);
  });

  test("a page job whose retries ran out after the run moved past its page leaves the run going", async () => {
    const s = setup();
    const [id] = await s.t.run((ctx) => s.fleet.sweep(ctx));
    const configHash = (await s.rows("config"))[0]?.hash as string;
    const ranOut = (key: string) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.sweep.pageDone, {
          workId: "work-1",
          context: { runId: id as string, configHash, key },
          result: { kind: "failed", error: "transient: unavailable" },
        }),
      );
    // The run has read its first page (`0:0`) and is at the second.
    await s.inComponent((ctx) => ctx.db.patch(id as string, { pages: 1 }));
    const open = await s.row(id as string);
    await ranOut("0:0");
    expect(await s.row(id as string)).toEqual(open);
    // Retries of the page it is at running out stop it.
    await ranOut("0:1");
    const stopped = await s.row(id as string);
    expect(stopped?.finishedAt).toBeGreaterThanOrEqual(NOW);
    expect(stopped?.failure).toBe(
      "the listing ran out of retries: transient: unavailable",
    );
  });

  test("a refusal for a page the run has moved past leaves the run going", async () => {
    const s = setup();
    const [id] = await s.t.run((ctx) => s.fleet.sweep(ctx));
    const configHash = (await s.rows("config"))[0]?.hash as string;
    const fail = (key: string) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.sweep.fail, {
          runId: id as string,
          configHash,
          key,
          reason: "refused: a page already read",
        }),
      );
    // The run has read its first page (`0:0`) and is at the second.
    await s.inComponent((ctx) => ctx.db.patch(id as string, { pages: 1 }));
    const open = await s.row(id as string);
    await fail("0:0");
    expect(await s.row(id as string)).toEqual(open);
    // A refusal of the page it is at stops it.
    await fail("0:1");
    const stopped = await s.row(id as string);
    expect(stopped?.finishedAt).toBeGreaterThanOrEqual(NOW);
    expect(stopped?.failure).toBe("refused: a page already read");
  });
});

describe("an account with no credentials", () => {
  const stopLines = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes("the sweep of"));

  test("with nothing in the register, its runs end quietly", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup();
    // An orphan at the provider: the sweep can't see it without keys.
    s.fake.seed("server", { createdAt: OLD });
    script.respond = () => null;
    const ids = await sweep(s);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      const report = await s.t.run((ctx) => s.fleet.sweepReport(ctx, id));
      expect(report).toMatchObject({ notConfigured: true, reported: 0 });
      expect(report?.incomplete).toBeUndefined();
      expect(report?.finishedAt).toBeGreaterThanOrEqual(NOW);
      expect(report?.failure).toBeUndefined();
      expect(report?.findings).toEqual([]);
    }
    expect(s.fake.calls).toEqual([]);
    expect(stopLines(warn)).toEqual([]);
    expect(sweepEvents()).toEqual([]);
  });

  test("a run whose kind the register still holds ends with a failure naming the account and the count", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup();
    await s.created();
    await s.created({ name: "web-2" });
    script.respond = () => null;
    const ids = await sweep(s);
    const servers = await reportOf(s, ids, "server");
    expect(servers).toMatchObject({
      notConfigured: true,
      failure:
        "NOT_CONFIGURED: account main has no credentials on this deployment, but the register holds 2 server rows there that may still exist",
    });
    // Its other kinds hold nothing: quiet.
    const ips = await reportOf(s, ids, "reservedIp");
    expect(ips).toMatchObject({ notConfigured: true });
    expect(ips.failure).toBeUndefined();
    expect(stopLines(warn)).toEqual([
      expect.stringContaining(
        "the sweep of main server stopped: NOT_CONFIGURED: ",
      ),
    ]);
  });

  test("an ended row whose resource was still listed counts; one that wasn't does not", async () => {
    const s = setup();
    await s.inComponent(async (ctx) => {
      await ctx.db.insert(
        "resources",
        rowDoc({ status: "failed", providerId: "srv-late", presentAt: NOW }),
      );
      await ctx.db.insert(
        "resources",
        rowDoc({ status: "deleted", token: "adopted000000002" }),
      );
    });
    script.respond = () => null;
    const ids = await sweep(s);
    expect((await reportOf(s, ids, "server")).failure).toBe(
      "NOT_CONFIGURED: account main has no credentials on this deployment, but the register holds 1 server row there that may still exist",
    );
  });

  test("a live row whose resource was listed counts once", async () => {
    const s = setup();
    await s.inComponent((ctx) =>
      ctx.db.insert("resources", rowDoc({ presentAt: NOW })),
    );
    script.respond = () => null;
    const ids = await sweep(s);
    expect((await reportOf(s, ids, "server")).failure).toMatch(
      /holds 1 server row there/,
    );
  });

  test("the count across live and ended rows stops at the batch size", async () => {
    const s = setup();
    await s.inComponent(async (ctx) => {
      for (let i = 0; i < 499; i++) {
        await ctx.db.insert(
          "resources",
          rowDoc({ token: `adopted${String(i).padStart(9, "0")}` }),
        );
      }
      for (let i = 0; i < 2; i++) {
        await ctx.db.insert(
          "resources",
          rowDoc({
            status: "failed",
            token: `ended0000000000${i}`,
            presentAt: NOW,
          }),
        );
      }
    });
    script.respond = () => null;
    const ids = await sweep(s);
    expect((await reportOf(s, ids, "server")).failure).toMatch(
      /holds 500 or more server rows there/,
    );
  });

  test("a stale page job, or one for a finished run, changes nothing", async () => {
    const s = setup();
    const [id] = await sweep(s);
    const run = await s.row(id as string);
    expect(run?.finishedAt).toBeDefined();
    const configHash = (await s.rows("config"))[0]?.hash as string;
    // Finished: left as it is.
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.sweep.notConfigured, {
        runId: id as string,
        configHash,
        key: "any",
      }),
    );
    expect(await s.row(id as string)).toEqual(run);
    // Unfinished, but the job's page is not the run's.
    await s.inComponent((ctx) =>
      ctx.db.patch(id as string, { finishedAt: undefined }),
    );
    const open = await s.row(id as string);
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.sweep.notConfigured, {
        runId: id as string,
        configHash,
        key: "not-this-page",
      }),
    );
    expect(await s.row(id as string)).toEqual(open);
  });

  test("the count stops at the batch size", async () => {
    const s = setup();
    await s.inComponent(async (ctx) => {
      for (let i = 0; i < 501; i++) {
        await ctx.db.insert(
          "resources",
          rowDoc({ token: `adopted${String(i).padStart(9, "0")}` }),
        );
      }
    });
    script.respond = () => null;
    const ids = await sweep(s);
    expect((await reportOf(s, ids, "server")).failure).toBe(
      "NOT_CONFIGURED: account main has no credentials on this deployment, but the register holds 500 or more server rows there that may still exist",
    );
  });

  test("keys lost partway through a listing end the run quietly, incomplete, with what it found", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup({ pageSize: 2 });
    const orphans = [0, 1, 2].map((i) =>
      s.fake.seed("server", {
        createdAt: OLD,
        carrier: { fleetId: "dev", token: `orphan000000000${i}` },
      }),
    );
    // Once the servers' first page is listed, the account's keys are gone
    // (the runs of other kinds may list before or after it).
    script.respond = (call) =>
      call.purpose === "list" && callsOf(s, "servers.list").length > 0
        ? null
        : { token: "a-token" };
    const ids = await sweep(s);
    const report = await reportOf(s, ids, "server");
    expect(report).toMatchObject({
      notConfigured: true,
      deleted: 2,
      // Missing rows weren't looked for.
      incomplete: "the account had no credentials before the listing finished",
    });
    expect(report.failure).toBeUndefined();
    // The first page's orphans were deleted; the rest was never listed.
    expect(report.findings.map((f) => [f.providerId, f.action]).sort()).toEqual(
      orphans
        .slice(0, 2)
        .map((o) => [o.providerId, "deleted"])
        .sort(),
    );
    expect(s.fake.resources("server").map((r) => r.providerId)).toEqual([
      orphans[2]?.providerId,
    ]);
    expect((await s.row(report.runId))?.pending ?? 0).toBe(0);
  });

  test("an orphan whose delete meets no credentials is still reported refused", async () => {
    const s = setup();
    const orphan = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    script.respond = (call) =>
      call.purpose === "delete" ? null : { token: "a-token" };
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        providerId: orphan.providerId,
        action: "reported",
        reason: expect.stringMatching(/^refused: NOT_CONFIGURED: /),
      }),
    ]);
    expect(sweepEvents()).toEqual([
      expect.objectContaining({
        type: "sweepReported",
        providerId: orphan.providerId,
      }),
    ]);
  });
});

/** A row as adoption (Task 14) or an import writes it, straight into the register. */
const rowDoc = (over: Record<string, unknown>) => ({
  kind: "server",
  account: "main",
  provider: "hetzner",
  configHash: "imported",
  fleetId: "dev",
  token: "adopted000000001",
  name: "adopted",
  status: "created",
  desired: { present: true },
  protected: true,
  adopted: true,
  createdAt: NOW,
  ...over,
});

const TWO: Parameters<typeof setup>[0] = {
  options: {
    accounts: [
      { id: "main", provider: "hetzner" },
      { id: "spare", provider: "hetzner" },
    ],
  },
};

describe("review fixes", () => {
  test("a resource whose token names a live row in another declared account is not swept", async () => {
    const s = setup(TWO);
    const id = await s.created();
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect((await reportOf(s, ids, "server", "spare")).findings).toEqual([
      expect.objectContaining({
        id,
        action: "reported",
        reason: expect.stringMatching(/^elsewhere: /),
      }),
    ]);
    expect((await reportOf(s, ids, "server")).findings).toEqual([]);
  });

  test("an unlabelled IP attached to a server another account registers is still reported", async () => {
    const s = setup(TWO);
    const server = await s.created({ account: "spare" });
    const held = (await s.row(server))?.providerId as string;
    const ip = s.fake.seed("reservedIp", { createdAt: OLD, serverId: held });
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    // Only the run of the account holding the server leaves it out.
    expect((await reportOf(s, ids, "reservedIp", "main")).findings).toEqual([
      expect.objectContaining({
        providerId: ip.providerId,
        reason: expect.stringMatching(/^unlabelled: /),
      }),
    ]);
    expect(
      (await reportOf(s, ids, "reservedIp", "spare")).findings.map(
        (f) => f.providerId,
      ),
    ).not.toContain(ip.providerId);
  });

  test("an unlabelled IP of an adopted row past its expiresAt is reported, though a held server has it", async () => {
    const s = setup();
    const server = await s.created();
    const held = (await s.row(server))?.providerId as string;
    const ip = s.fake.seed("reservedIp", { createdAt: OLD, serverId: held });
    const rowId = await s.inComponent((ctx) =>
      ctx.db.insert(
        "resources",
        rowDoc({
          kind: "reservedIp",
          providerId: ip.providerId,
          location: "loc-a",
          protected: false,
          expiresAt: NOW + MINUTE,
        }),
      ),
    );
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    expect(callsOf(s, "reservedIps.delete")).toEqual([]);
    expect((await reportOf(s, ids, "reservedIp")).findings).toEqual([
      expect.objectContaining({
        providerId: ip.providerId,
        id: rowId,
        reason: expect.stringMatching(/^unlabelled: /),
      }),
    ]);
  });

  test("a resource whose provider id another declared account registers is not reported unregistered", async () => {
    const s = setup({
      ...TWO,
      capabilities: { carriers: { reservedIp: "none" } },
    });
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    const spare = await reportOf(s, ids, "reservedIp", "spare");
    expect(spare.findings).toEqual([
      expect.objectContaining({
        id: ipId,
        reason: expect.stringMatching(/^elsewhere: /),
      }),
    ]);
  });

  test("an orphan adopted while its delete waits is not deleted", async () => {
    const s = setup();
    const orphan = s.fake.seed("server", { createdAt: OLD, carrier: null });
    // Ours by carrier, with no row.
    s.fake.update("server", orphan.providerId, {
      labels: { "convex-fleet/fleet": "dev", "convex-fleet/token": TOKEN },
    });
    // The first delete attempt finds the provider busy, and waits.
    s.fake.fail("servers.get", 1, FAKE_ERRORS.busy);
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle(500);
    expect(callsOf(s, "servers.get")).toHaveLength(1);
    // Meanwhile, the app adopts it.
    await s.inComponent((ctx) =>
      ctx.db.insert("resources", rowDoc({ providerId: orphan.providerId })),
    );
    await s.settle();
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    const findings = await s.rows("sweepFindings");
    expect(findings).toEqual([
      expect.objectContaining({
        providerId: orphan.providerId,
        action: "reported",
        reason: expect.stringMatching(/^refused: /),
      }),
    ]);
  });

  test("an orphan whose row is protected while its delete waits is not deleted", async () => {
    const s = setup();
    s.fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const id = await s.created();
    const token = (await s.row(id))?.token as string;
    s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token },
    });
    s.fake.fail("servers.get", 1, FAKE_ERRORS.busy);
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle(500);
    expect(callsOf(s, "servers.get")).toHaveLength(1);
    await s.inComponent((ctx) => ctx.db.patch(id, { protected: true }));
    await s.settle();
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(await s.rows("sweepFindings")).toEqual([
      expect.objectContaining({
        id,
        action: "reported",
        reason: expect.stringMatching(/^refused: protected: /),
      }),
    ]);
  });

  test("overlapping sweeps mark no live row missing", async () => {
    const s = setup();
    const id = await s.created();
    // Two pages of servers.
    for (let i = 0; i < 60; i++) s.fake.seed("server", { createdAt: OLD });
    await s.advance(5 * MINUTE);
    // The first run's second page is refused with a two-minute Retry-After,
    // so it is queued again for then: its missing pass comes after a second
    // run has listed (and finished) in between, whatever the pool's timing.
    let lists = 0;
    s.fake.onCall = (call) => {
      if (call.method === "servers.list" && ++lists === 2) {
        s.fake.fail("servers.list", 1, {
          ...FAKE_ERRORS.rateLimited,
          retryAfter: 120,
        });
      }
    };
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle(MINUTE);
    expect(lists).toBe(2);
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle(MINUTE);
    expect(lists).toBe(4);
    await s.advance(5 * MINUTE);
    expect(lists).toBe(5);
    const observed = (await s.row(id))?.observed as { missing?: true };
    expect(observed).toMatchObject({ state: "running" });
    expect(observed.missing).toBeUndefined();
    const findings = await s.rows("sweepFindings");
    expect(
      findings.filter((f) => String(f.reason).startsWith("missing")),
    ).toEqual([]);
  });

  test("a dry run starts no provider delete, even for a row resolved by token", async () => {
    const s = setup({ options: { sweep: { dryRun: true } } });
    s.fake.loseResponse("servers.create");
    const id = await s.created();
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    expect(await s.row(id)).toMatchObject({
      status: "unknown",
      desired: { present: false },
    });
    await s.advance(2 * HOUR);
    await sweep(s);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(await s.row(id)).toMatchObject({ status: "unknown" });
  });

  test("another fleet's unresolved row is not recorded, and is reported", async () => {
    const s = setup();
    const prod = s.makeFleet({ fleetId: "prod" });
    s.fake.loseResponse("servers.create");
    const id = await s.created({}, prod);
    expect(await s.row(id)).toMatchObject({ status: "unknown" });
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    const row = await s.row(id);
    expect(row).toMatchObject({ status: "unknown" });
    expect(row?.providerId).toBeUndefined();
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        id,
        reason: expect.stringMatching(/^otherFleet: /),
      }),
    ]);
  });

  test("a protected dead row registering the provider id protects the resource", async () => {
    const s = setup();
    s.fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const id = await s.created();
    const token = (await s.row(id))?.token as string;
    const late = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token },
    });
    const kept = await s.inComponent((ctx) =>
      ctx.db.insert(
        "resources",
        rowDoc({ providerId: late.providerId, status: "deleted" }),
      ),
    );
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        id: kept,
        reason: expect.stringMatching(/^protected: /),
      }),
    ]);
  });

  test("a protected failed row's resource is reported, not deleted", async () => {
    const s = setup();
    s.fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const id = await s.created({ protected: true });
    expect(await s.row(id)).toMatchObject({ status: "failed" });
    const token = (await s.row(id))?.token as string;
    s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token },
    });
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(1);
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        id,
        reason: expect.stringMatching(/^protected: /),
      }),
    ]);
  });

  test("an orphan reserved IP of ours attached to a server is reported, not deleted", async () => {
    const s = setup();
    const ip = s.fake.seed("reservedIp", {
      createdAt: OLD,
      serverId: "srv-elsewhere",
      carrier: { fleetId: "dev", token: TOKEN },
    });
    const ids = await sweep(s);
    expect(s.fake.resources("reservedIp")).toHaveLength(1);
    expect(callsOf(s, "reservedIps.delete")).toEqual([]);
    expect((await reportOf(s, ids, "reservedIp")).findings).toEqual([
      expect.objectContaining({
        providerId: ip.providerId,
        reason: expect.stringMatching(/^attached: /),
      }),
    ]);
  });

  test("an unlabelled IP assigned to a server the register holds is not reported", async () => {
    // As Hetzner lists a server's automatic primary IPs: unlabelled, and
    // assigned to the server they were made with.
    const s = setup();
    const server = await s.created();
    const held = (await s.row(server))?.providerId as string;
    const primary = s.fake.seed("reservedIp", {
      createdAt: OLD,
      serverId: held,
    });
    const elsewhere = s.fake.seed("reservedIp", {
      createdAt: OLD,
      serverId: "srv-elsewhere",
    });
    const loose = s.fake.seed("reservedIp", { createdAt: OLD });
    // A server whose row is deleted is no longer held.
    const gone = await s.created({ name: "gone" });
    const goneId = (await s.row(gone))?.providerId as string;
    await s.t.run((ctx) => s.fleet.delete(ctx, gone));
    await s.settle();
    expect(await s.row(gone)).toMatchObject({ status: "deleted" });
    const left = s.fake.seed("reservedIp", {
      createdAt: OLD,
      serverId: goneId,
    });
    await s.advance(2 * HOUR);

    const ids = await sweep(s);
    expect(s.fake.resources("reservedIp")).toHaveLength(4);
    expect(callsOf(s, "reservedIps.delete")).toEqual([]);
    const report = await reportOf(s, ids, "reservedIp");
    const reported = report.findings.map((f) => f.providerId);
    expect(reported).not.toContain(primary.providerId);
    expect(report.findings).toEqual(
      [elsewhere, loose, left].map((ip) =>
        expect.objectContaining({
          providerId: ip.providerId,
          action: "reported",
          reason: expect.stringMatching(/^unlabelled: /),
        }),
      ),
    );
    expect(report.reported).toBe(3);
  });

  test("a sighting goes once its resource is no longer listed", async () => {
    const s = setup();
    const r = s.fake.seed("server", {
      createdAt: undefined,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    await sweep(s);
    expect(await s.rows("sightings")).toHaveLength(1);
    await s.fake.servers.delete({} as AdapterContext, r.providerId);
    await s.advance(MINUTE);
    await sweep(s);
    expect(await s.rows("sightings")).toEqual([]);
  });

  test("a batch decided twice for the same page is recorded once", async () => {
    const s = setup();
    const bare = s.fake.seed("server", { createdAt: OLD });
    const [runId] = await s.t.run((ctx) => s.fleet.sweep(ctx));
    const run = await s.row(runId as string);
    const replay = {
      runId,
      configHash: (await s.rows("config"))[0]?.hash,
      key: "0:0",
      items: [{ providerId: bare.providerId, carrier: null, state: "running" }],
    };
    expect(run).toMatchObject({ kind: "server" });
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.sweep.decide, replay),
    );
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.sweep.decide, replay),
    );
    await s.settle();
    const report = await s.t.run((ctx) =>
      s.fleet.sweepReport(ctx, runId as string),
    );
    expect(report?.findings).toHaveLength(1);
    expect(report?.reported).toBe(1);
  });

  test("a page decided again after the listing changed decides what is new", async () => {
    const s = setup();
    const a = s.fake.seed("server", { createdAt: OLD });
    const b = s.fake.seed("server", { createdAt: OLD });
    const [runId] = await s.t.run((ctx) => s.fleet.sweep(ctx));
    const configHash = (await s.rows("config"))[0]?.hash;
    const item = (providerId: string) => ({
      providerId,
      carrier: null,
      state: "running",
    });
    const decide = (items: unknown[]) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.sweep.decide, {
          runId,
          configHash,
          key: "0:0",
          items,
        }),
      );
    // The first attempt decided [a]; the retry lists [b, a].
    await decide([item(a.providerId)]);
    await decide([item(b.providerId), item(a.providerId)]);
    const found = (await s.rows("sweepFindings")).map((f) => f.providerId);
    expect(found.sort()).toEqual([a.providerId, b.providerId].sort());
  });

  test("every page of a location is read, then the next location from its first page", async () => {
    const s = setup({
      provider: "aws",
      pageSize: 2,
      capabilities: { scope: { firewall: "location", sshKey: "location" } },
      options: {
        accounts: [
          {
            id: "main",
            provider: "aws",
            catalog: { locations: ["loc-a", "loc-b"] },
          },
        ],
      },
    });
    const seeded = ["loc-a", "loc-a", "loc-a", "loc-b"].map((location) =>
      s.fake.seed("server", { createdAt: OLD, location }),
    );
    const ids = await sweep(s);
    const report = await reportOf(s, ids, "server");
    expect(report.findings.map((f) => f.providerId).sort()).toEqual(
      seeded.map((r) => r.providerId).sort(),
    );
    expect(callsOf(s, "servers.list").map((c) => c.args[0])).toEqual([
      { location: "loc-a" },
      { location: "loc-a", cursor: "2" },
      { location: "loc-b" },
    ]);
  });

  test("a run whose config is gone stops instead of hanging", async () => {
    const s = setup();
    const ids = await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.inComponent(async (ctx) => {
      for (const c of await ctx.db.query("config").collect()) {
        await (
          ctx.db as unknown as { delete(id: string): Promise<void> }
        ).delete(c._id);
      }
    });
    await s.settle();
    for (const id of ids) {
      const run = await s.row(id);
      expect(run?.finishedAt).toBeGreaterThanOrEqual(NOW);
      expect(run?.failure).toMatch(/config/);
    }
  });

  test("a second resource carrying a live row's token is reported as a duplicate", async () => {
    const s = setup();
    const id = await s.created();
    const token = (await s.row(id))?.token as string;
    const twin = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token },
    });
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    expect(s.fake.resources("server")).toHaveLength(2);
    expect((await reportOf(s, ids, "server")).findings).toEqual([
      expect.objectContaining({
        id,
        providerId: twin.providerId,
        reason: expect.stringMatching(/^duplicate: /),
      }),
    ]);
  });

  test("a booted row with no provider id is matched by token, not swept", async () => {
    const s = setup();
    s.fake.loseResponse("servers.create");
    const id = await s.created();
    // It called its booted URL before its provider id was known.
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "booted" }));
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    const server = s.fake.resources("server")[0];
    expect(callsOf(s, "servers.delete")).toEqual([]);
    expect(await s.row(id)).toMatchObject({
      status: "booted",
      providerId: server?.providerId,
    });
    expect((await reportOf(s, ids, "server")).findings).toEqual([]);
  });

  test("an imported carrier-none row past expiresAt is reported, never deleted", async () => {
    const s = setup({ capabilities: { carriers: { reservedIp: "none" } } });
    const prod = s.makeFleet({ fleetId: "prod" });
    const ipId = await s.t.run((ctx) =>
      prod.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    await s.inComponent((ctx) =>
      ctx.db.patch(ipId, { expiresAt: NOW + MINUTE }),
    );
    await s.advance(2 * HOUR);
    const ids = await sweep(s);
    expect(s.fake.resources("reservedIp")).toHaveLength(1);
    expect(callsOf(s, "reservedIps.delete")).toEqual([]);
    expect(await s.row(ipId)).toMatchObject({ status: "created" });
    expect((await reportOf(s, ids, "reservedIp")).findings).toEqual([
      expect.objectContaining({
        id: ipId,
        reason: expect.stringMatching(/^carrierNone: /),
      }),
    ]);
  });
});

describe("write budget", () => {
  /** `n` more `created` server rows like `id`'s, each with its own provider id and token. */
  async function cloneRows(s: Setup, id: string, n: number) {
    await s.inComponent(async (ctx) => {
      const row = await ctx.db.get(id);
      if (row === null) throw new Error(`no row ${id}`);
      const { _id, _creationTime, ...doc } = row;
      for (let i = 0; i < n; i++) {
        await ctx.db.insert("resources", {
          ...doc,
          providerId: `gone-${i}`,
          token: `clone${String(i).padStart(11, "0")}`,
          madeAt: NOW - 2 * HOUR,
          createdAt: NOW - 2 * HOUR,
        });
      }
    });
  }

  /** The `missing` steps scheduled for one run. */
  const missingSteps = async (s: Setup, runId: string) =>
    (await s.scheduled("fleet")).filter(
      (f) =>
        String(f.name).includes("missing") &&
        (f.args as { runId?: string }[])[0]?.runId === runId,
    );

  test("300 missing rows are reported across several mutations, once each", async () => {
    const s = setup();
    const id = await s.created();
    await cloneRows(s, id, 300);
    await s.advance(5 * MINUTE);
    const ids = await sweep(s);
    const { runId } = await reportOf(s, ids, "server");
    const missing = (await s.rows("sweepFindings")).filter((f) =>
      String(f.reason).startsWith("missing"),
    );
    const found = missing.map((f) => f.providerId);
    expect(found).toHaveLength(300);
    expect(new Set(found).size).toBe(300);
    const rows = (await s.rows("resources")).filter((r) =>
      String(r.providerId).startsWith("gone-"),
    );
    expect(
      rows.every(
        (r) => (r.observed as { missing?: boolean } | undefined)?.missing,
      ),
    ).toBe(true);
    // At most 80 rows (each a patch, a finding and an event's enqueue:
    // 5 writes) a mutation: 300 rows take at least four `created` steps,
    // then the `booted` one.
    const steps = await missingSteps(s, runId);
    expect(steps.length).toBeGreaterThanOrEqual(Math.ceil(300 / 80) + 1);
  });

  test("a decide batch stops within the write budget; the rest is decided by the next", async () => {
    const s = setup();
    const [runId] = await s.t.run((ctx) => s.fleet.sweep(ctx));
    const configHash = (await s.rows("config"))[0]?.hash;
    // Unlabelled and old: each is reported (a finding and an event: 4 writes).
    const items = Array.from({ length: 300 }, (_, i) => ({
      providerId: `bare-${i}`,
      carrier: null,
      createdAt: OLD,
      state: "running",
    }));
    const decide = (batch: unknown[]) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.sweep.decide, {
          runId,
          configHash,
          key: "0:0",
          items: batch,
        }),
      );
    const taken: number[] = [];
    for (let rest = items; rest.length > 0; ) {
      const n = (await decide(rest)) as number;
      expect(n).toBeGreaterThan(0);
      taken.push(n);
      rest = rest.slice(n);
    }
    expect(taken.length).toBeGreaterThan(1);
    for (const n of taken) expect(n * 4).toBeLessThanOrEqual(500);
    const found = (await s.rows("sweepFindings")).map((f) => f.providerId);
    expect(found).toHaveLength(300);
    expect(new Set(found).size).toBe(300);
    // Decided again, nothing is recorded twice.
    expect(await decide(items)).toBe(300);
    expect(await s.rows("sweepFindings")).toHaveLength(300);
  });

  test("a page of 300 listed resources is decided across mutations, each once", async () => {
    const s = setup({ pageSize: 300 });
    for (let i = 0; i < 300; i++) s.fake.seed("server", { createdAt: OLD });
    const ids = await sweep(s);
    const report = await reportOf(s, ids, "server");
    expect(report.reported).toBe(300);
    const found = (await s.rows("sweepFindings")).map((f) => f.providerId);
    expect(found).toHaveLength(300);
    expect(new Set(found).size).toBe(300);
  });
});

describe("pending removes", () => {
  /** The server run's `pending` (removes not yet completed). */
  const pendingOf = async (s: Setup, ids: string[]) => {
    const report = await reportOf(s, ids, "server");
    const run = await s.row(report.runId);
    return run?.pending;
  };

  test("a remove that requeues itself and then throws is pending once, until the requeued job completes", async () => {
    const s = setup();
    s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: TOKEN },
    });
    s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: "orphan0000000002" },
    });
    // The first delete is throttled for ten minutes, the second for an hour:
    // both removes queue themselves again for then.
    let deletes = 0;
    let armed = false;
    s.fake.onCall = (call) => {
      if (call.method !== "servers.delete") return;
      deletes++;
      if (deletes === 1) {
        s.fake.fail("servers.delete", 1, {
          ...FAKE_ERRORS.rateLimited,
          retryAfter: 10 * 60,
        });
        armed = true;
      } else if (deletes === 2) {
        s.fake.fail("servers.delete", 1, {
          ...FAKE_ERRORS.rateLimited,
          retryAfter: 60 * 60,
        });
      }
    };
    // The remove that requeued first then throws as it gives its slot back
    // (a transient failure of the release mutation): the pool retries it,
    // while its requeued job also waits.
    const release = leases.release as unknown as {
      _handler: (ctx: unknown, args: unknown) => Promise<null>;
    };
    const original = release._handler;
    vi.spyOn(release, "_handler").mockImplementation((ctx, args) => {
      if (armed) {
        armed = false;
        return Promise.reject(new Error("transient: the release failed"));
      }
      return original(ctx, args);
    });

    const ids = await sweep(s);
    expect(armed).toBe(false);
    // The retry deleted the first; the second waits its hour.
    expect(s.fake.resources("server")).toHaveLength(1);
    await s.advance(15 * MINUTE);
    // The first's requeued job found it gone; the second's still waits.
    expect(await pendingOf(s, ids)).toBe(1);
    await s.advance(HOUR);
    expect(s.fake.resources("server")).toEqual([]);
    expect(await pendingOf(s, ids)).toBe(0);
    expect((await reportOf(s, ids, "server")).deleted).toBe(2);
  });
});
