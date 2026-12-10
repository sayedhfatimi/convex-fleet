/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, NOW, type Row, setup } from "../../test/harness.js";
import type { Fleet } from "../client/index.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import { RETENTION_ROWS_BATCH, RETENTION_SWEEP_BATCH } from "./retention.js";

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

const DAY = 24 * HOUR;
/** Older than the `rows` window used below (`7d`). */
const OLD = NOW - 8 * DAY;
const RETAIN = { rows: "7d", sweep: "30d" };

/** One `tick` by `fleet` (the retention fleet unless given). */
const tick = (s: Setup, fleet: Fleet) => s.t.run((ctx) => fleet.tick(ctx));

/**
 * Inserts register rows directly, every required field defaulted: an old
 * `deleted` server, its retention clock started when it was deleted.
 */
const insertRows = (s: Setup, rows: Record<string, unknown>[]) =>
  s.inComponent(async (ctx) => {
    const ids: string[] = [];
    for (const [i, row] of rows.entries()) {
      ids.push(
        await ctx.db.insert("resources", {
          kind: "server",
          account: "main",
          provider: "hetzner",
          configHash: "h",
          fleetId: "dev",
          token: `t${i}-${Math.random()}`,
          name: `s${i}`,
          status: "deleted",
          desired: { present: false },
          protected: false,
          adopted: false,
          createdAt: OLD - HOUR,
          deletedAt: OLD,
          retainedSince: OLD,
          ...row,
        }),
      );
    }
    return ids;
  });

/** An old `failed` row (refused), as `transition` writes one. */
const failedRow = (over: Record<string, unknown> = {}) => ({
  status: "failed",
  deletedAt: undefined,
  failedAt: OLD,
  retainedSince: OLD,
  failedBy: "refused",
  failure: "invalid: the request is invalid",
  desired: { present: true },
  ...over,
});

const ids = async (s: Setup, table = "resources") =>
  new Set((await s.rows(table)).map((r) => r._id));

/** Ticks until a tick purges nothing more; returns how many each tick purged. */
async function drain(s: Setup, fleet: Fleet, table = "resources") {
  const purged: number[] = [];
  for (let i = 0; i < 20; i++) {
    const before = (await s.rows(table)).length;
    await tick(s, fleet);
    const gone = before - (await s.rows(table)).length;
    if (gone === 0) return purged;
    purged.push(gone);
  }
  throw new Error("drain: purging never stopped");
}

/** A finished (or, without `finishedAt`, running) sweep run with `findings` findings. */
const insertSweepRun = (
  s: Setup,
  run: { startedAt: number; finishedAt?: number },
  findings: number,
  finding: Record<string, unknown> = {},
) =>
  s.inComponent(async (ctx) => {
    const runId = await ctx.db.insert("sweepRuns", {
      account: "main",
      provider: "hetzner",
      kind: "server",
      dryRun: false,
      deleted: 0,
      wouldDelete: 0,
      reported: findings,
      ...run,
    });
    for (let i = 0; i < findings; i++) {
      await ctx.db.insert("sweepFindings", {
        runId,
        account: "main",
        kind: "server",
        providerId: `p${i}`,
        reason: "unlabelled: it carries no fleet id",
        action: "reported",
        at: run.startedAt,
        ...finding,
      });
    }
    return runId;
  });

describe("retention", () => {
  test("without retention nothing is purged", async () => {
    const s = setup();
    await insertRows(s, [{}, failedRow()]);
    await insertSweepRun(s, { startedAt: OLD - DAY, finishedAt: OLD - DAY }, 3);
    await s.inComponent((ctx) =>
      ctx.db.insert("sightings", {
        account: "main",
        kind: "server",
        providerId: "p",
        firstSeen: OLD - 400 * DAY,
        lastSeen: OLD - 400 * DAY,
      }),
    );
    await s.advance(400 * DAY);
    await tick(s, s.fleet);
    expect(await s.rows("resources")).toHaveLength(2);
    expect(await s.rows("sweepRuns")).toHaveLength(1);
    expect(await s.rows("sweepFindings")).toHaveLength(3);
    expect(await s.rows("sightings")).toHaveLength(1);
  });

  test("a deleted server and a refused create are purged once older than rows", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const gone = await s.created({ name: "gone" });
    await s.t.run((ctx) => s.fleet.delete(ctx, gone));
    await s.settle();
    s.fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const refused = await s.created({ name: "refused" });
    const deleted = await s.row(gone);
    const failed = await s.row(refused);
    expect(deleted).toMatchObject({ status: "deleted" });
    expect(failed).toMatchObject({ status: "failed", failedBy: "refused" });
    // The retention clock starts when the row ends.
    expect(deleted?.retainedSince).toBe(deleted?.deletedAt);
    expect(failed?.failedAt).toEqual(expect.any(Number));
    expect(failed?.retainedSince).toBe(failed?.failedAt);

    await s.advance(6 * DAY);
    await tick(s, kept);
    expect(await ids(s)).toEqual(new Set([gone, refused]));
    await s.advance(2 * DAY);
    await tick(s, kept);
    expect(await s.rows("resources")).toHaveLength(0);
    expect(await s.t.run((ctx) => kept.get(ctx, gone))).toBeNull();
  });

  test("terminal rows are purged in bounded batches over several ticks", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const backlog = 2 * RETENTION_ROWS_BATCH + 20;
    await insertRows(
      s,
      Array.from({ length: backlog }, (_, i) =>
        i % 4 === 0 ? failedRow() : {},
      ),
    );
    // Ended within `rows`: kept.
    const [young] = await insertRows(s, [
      { deletedAt: NOW - DAY, retainedSince: NOW - DAY },
    ]);
    const purged = await drain(s, kept);
    expect(purged).toEqual([RETENTION_ROWS_BATCH, RETENTION_ROWS_BATCH, 20]);
    expect(await ids(s)).toEqual(new Set([young]));
  });

  test("protected rows, live rows and rows whose resource may still exist are never purged", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const runId = await insertSweepRun(
      s,
      { startedAt: NOW, finishedAt: NOW },
      0,
    );
    const finding = (id: string, over: Record<string, unknown>) =>
      s.inComponent((ctx) =>
        ctx.db.insert("sweepFindings", {
          runId,
          account: "main",
          kind: "server",
          providerId: `p-${id}`,
          id,
          reason: "late: not deleted",
          action: "reported",
          at: OLD + HOUR,
          ...over,
        }),
      );
    const [
      guarded,
      live,
      stray,
      unverifiable,
      unverifiableDeleted,
      lateImage,
      reported,
      swept,
      listed,
      seenBefore,
    ] = await insertRows(s, [
      { protected: true },
      {
        status: "created",
        desired: { present: true },
        deletedAt: undefined,
        retainedSince: undefined,
      },
      // A live row carrying a stale clock: never purged, its clock cleared.
      { status: "booted", desired: { present: true }, deletedAt: undefined },
      failedRow({
        failedBy: undefined,
        failure:
          "unverifiable: the create's outcome is unknown and a reservedIp here carries no token to find it by (timeout)",
        kind: "reservedIp",
      }),
      {
        failure:
          "unverifiable: the create's outcome is unknown and a reservedIp here carries no token to find it by (timeout)",
        kind: "reservedIp",
      },
      failedRow({
        kind: "image",
        failedBy: "miss",
        failure: "not found at the provider by its token within 24 h",
        providerId: "img-late",
      }),
      { providerId: "p-reported" },
      { providerId: "p-swept" },
      { providerId: "p-listed" },
      { providerId: "p-seen-before" },
    ]);
    // The sweep last saw these resources after their rows ended.
    await finding(lateImage as string, {});
    await finding(reported as string, {
      reason: "refused: the delete was refused",
    });
    // ...and this one it deleted after reporting it.
    await finding(swept as string, { at: OLD + HOUR });
    await finding(swept as string, {
      at: OLD + 2 * HOUR,
      action: "deleted",
      reason: "orphan: its row is deleted",
    });
    // A finding from before the row ended says nothing about now.
    await finding(seenBefore as string, { at: OLD - HOUR });
    await s.inComponent((ctx) =>
      ctx.db.insert("sightings", {
        account: "main",
        kind: "server",
        providerId: "p-listed",
        firstSeen: OLD - DAY,
        lastSeen: OLD + HOUR,
      }),
    );

    await drain(s, kept);
    expect(await ids(s)).toEqual(
      new Set([
        guarded,
        live,
        stray,
        unverifiable,
        unverifiableDeleted,
        lateImage,
        reported,
        listed,
      ]),
    );
    expect((await s.row(stray as string))?.retainedSince).toBeUndefined();
    // Kept rows are looked at again a `rows` later, not every tick.
    expect((await s.row(guarded as string))?.retainedSince).toBeGreaterThan(
      NOW - HOUR,
    );
  });

  test("a row failed by a miss is kept through the image miss window", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: { rows: "1h" } });
    const ended = NOW - 2 * HOUR;
    const [missed] = await insertRows(s, [
      failedRow({
        failedAt: ended,
        retainedSince: ended,
        failedBy: "miss",
        failure:
          "not found at the provider by its token within 1h of the create",
      }),
    ]);
    await tick(s, kept);
    expect(await ids(s)).toEqual(new Set([missed]));
    await s.advance(21 * HOUR);
    await tick(s, kept);
    expect(await ids(s)).toEqual(new Set([missed]));
    // 24 hours after it failed, and a `rows` after it was last kept.
    await s.advance(3 * HOUR);
    await tick(s, kept);
    expect(await s.rows("resources")).toHaveLength(0);
  });

  test("kept rows don't hold up the backlog behind them", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const guarded = await insertRows(
      s,
      Array.from({ length: RETENTION_ROWS_BATCH + 10 }, () => ({
        protected: true,
        retainedSince: OLD - DAY,
      })),
    );
    await insertRows(
      s,
      Array.from({ length: 10 }, () => ({})),
    );
    // The first tick's budget goes on the kept rows in front; their clocks
    // move on, so the next tick reaches the rows behind them.
    await tick(s, kept);
    expect(await s.rows("resources")).toHaveLength(guarded.length + 10);
    await tick(s, kept);
    expect(await ids(s)).toEqual(new Set(guarded));
    await tick(s, kept);
    expect(await ids(s)).toEqual(new Set(guarded));
  });

  test("a live failover chain is kept, and a fully terminal one is purged together", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const chain = (over: Record<string, unknown> = {}) => ({
      region: "eu",
      attempt: { index: 0, of: 3 },
      ...over,
    });
    const [head] = await insertRows(s, [failedRow(chain())]);
    const [second, latest] = await insertRows(s, [
      failedRow(chain({ attemptOf: head, attempt: { index: 1, of: 3 } })),
      chain({
        attemptOf: head,
        attempt: { index: 2, of: 3 },
        status: "booted",
        desired: { present: true },
        deletedAt: undefined,
        retainedSince: undefined,
      }),
    ]);
    await drain(s, kept);
    expect(await ids(s)).toEqual(new Set([head, second, latest]));
    // `get(firstId)` still reaches the live attempt.
    expect(await s.t.run((ctx) => kept.get(ctx, head as string))).toMatchObject(
      { id: latest, status: "booted" },
    );

    // The latest attempt ends: the chain waits until it too is old enough.
    await s.inComponent((ctx) =>
      ctx.db.patch(latest as string, {
        status: "deleted",
        deletedAt: NOW,
        retainedSince: NOW,
      }),
    );
    await s.advance(6 * DAY);
    await drain(s, kept);
    expect(await ids(s)).toEqual(new Set([head, second, latest]));
    await s.advance(2 * DAY);
    const purged = await drain(s, kept);
    expect(purged).toEqual([3]);
    expect(await s.rows("resources")).toHaveLength(0);
  });

  test("no read breaks on surviving rows that referenced purged ones", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const [server, ip, firewall, key, firstImage] = await insertRows(s, [
      {},
      { kind: "reservedIp", location: "loc-a", providerId: "ip-1" },
      failedRow({ kind: "firewall", group: "web" }),
      failedRow({ kind: "sshKey", group: "ops" }),
      { kind: "image", providerId: "img-1", location: "loc-a" },
    ]);
    const live = { status: "created", desired: { present: true } };
    const [snapshot, copy, holder] = await insertRows(s, [
      {
        ...live,
        kind: "image",
        providerId: "img-2",
        source: server,
        deletedAt: undefined,
        retainedSince: undefined,
      },
      {
        ...live,
        kind: "image",
        providerId: "img-3",
        location: "loc-b",
        group: firstImage,
        source: firstImage,
        deletedAt: undefined,
        retainedSince: undefined,
      },
      {
        ...live,
        providerId: "srv-1",
        reservedIp: ip,
        firewalls: [firewall],
        keyRows: [key],
        deletedAt: undefined,
        retainedSince: undefined,
      },
    ]);
    await drain(s, kept);
    expect(await ids(s)).toEqual(new Set([snapshot, copy, holder]));

    expect(
      await s.t.run((ctx) => kept.get(ctx, holder as string)),
    ).toMatchObject({ id: holder, status: "created", reservedIp: ip });
    expect(await s.t.run((ctx) => kept.get(ctx, ip as string))).toBeNull();
    expect(
      await s.t.run((ctx) => kept.get(ctx, snapshot as string)),
    ).toMatchObject({ id: snapshot, status: "created" });
    const list = (input: Parameters<Fleet["list"]>[1]) =>
      s.t.run(async (ctx) =>
        (await kept.list(ctx, input)).page.map((r) => r.id).sort(),
      );
    const page = { paginationOpts: { numItems: 10, cursor: null } };
    expect(await list({ kind: "image", ...page })).toEqual(
      [snapshot, copy].sort(),
    );
    expect(
      await list({ group: firstImage as string, kind: "image", ...page }),
    ).toEqual([copy]);
    expect(await list({ kind: "server", ...page })).toEqual([holder]);
    expect(await list(page)).toEqual([snapshot, copy, holder].sort());
  });

  test("finished sweep runs and their findings older than sweep are purged; running ones are kept", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const findings = 2 * RETENTION_SWEEP_BATCH;
    const longAgo = NOW - 31 * DAY;
    await insertSweepRun(
      s,
      { startedAt: longAgo, finishedAt: longAgo },
      findings,
    );
    const running = await insertSweepRun(s, { startedAt: longAgo }, 2);
    const recent = await insertSweepRun(
      s,
      { startedAt: NOW - DAY, finishedAt: NOW - DAY },
      2,
    );
    await s.inComponent(async (ctx) => {
      const runId = await ctx.db.insert("adoptRuns", {
        account: "main",
        provider: "hetzner",
        kind: "server",
        match: { namePrefix: "web-" },
        startedAt: longAgo,
        finishedAt: longAgo,
        listedAt: longAgo,
        adopted: 2,
        noCarrier: 0,
        skipped: 0,
        pending: 0,
      });
      for (const providerId of ["a", "b"]) {
        await ctx.db.insert("adoptFindings", {
          runId,
          providerId,
          action: "adopted",
          reason: "carrierSet",
          at: longAgo,
        });
      }
    });
    const runningAdopt = await s.inComponent((ctx) =>
      ctx.db.insert("adoptRuns", {
        account: "main",
        provider: "hetzner",
        kind: "server",
        match: { namePrefix: "db-" },
        startedAt: longAgo,
        adopted: 0,
        noCarrier: 0,
        skipped: 0,
        pending: 1,
      }),
    );

    const purged = await drain(s, kept, "sweepFindings");
    // Bounded: no tick deletes more than its sweep budget.
    expect(Math.max(...purged)).toBeLessThanOrEqual(RETENTION_SWEEP_BATCH);
    expect(purged.length).toBeGreaterThan(1);
    expect(await ids(s, "sweepRuns")).toEqual(new Set([running, recent]));
    expect(await s.rows("sweepFindings")).toHaveLength(4);
    expect(await ids(s, "adoptRuns")).toEqual(new Set([runningAdopt]));
    expect(await s.rows("adoptFindings")).toHaveLength(0);
    expect(
      await s.t.run((ctx) => kept.sweepReport(ctx, recent as string)),
    ).toMatchObject({ findings: expect.any(Array) });
  });

  test("sightings not seen for longer than sweep are purged", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const sighting = (providerId: string, lastSeen: number) =>
      s.inComponent((ctx) =>
        ctx.db.insert("sightings", {
          account: "main",
          kind: "server",
          providerId,
          firstSeen: lastSeen - DAY,
          lastSeen,
        }),
      );
    await sighting("stale", NOW - 31 * DAY);
    const fresh = await sighting("fresh", NOW - DAY);
    await tick(s, kept);
    expect(await ids(s, "sightings")).toEqual(new Set([fresh]));
  });

  test("the config hash changes when retention changes", async () => {
    const s = setup();
    const fleets = [
      s.fleet,
      s.makeFleet({ retention: { rows: "7d" } }),
      s.makeFleet({ retention: { rows: "8d" } }),
      s.makeFleet({ retention: { rows: "7d", sweep: "30d" } }),
    ];
    for (const fleet of fleets) await tick(s, fleet);
    const configs = (await s.rows("config")) as (Row & {
      hash: string;
      config: { retention?: unknown };
    })[];
    expect(new Set(configs.map((c) => c.hash)).size).toBe(4);
    expect(configs.map((c) => c.config.retention)).toEqual([
      undefined,
      { rows: "7d" },
      { rows: "8d" },
      { rows: "7d", sweep: "30d" },
    ]);
  });
});
