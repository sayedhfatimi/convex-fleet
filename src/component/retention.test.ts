/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, NOW, type Row, setup } from "../../test/harness.js";
import type { Fleet } from "../client/index.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import type { AdapterContext } from "../providers/types.js";
import { ProviderCallError } from "../shared/classify.js";
import { MIN_ROWS_RETENTION } from "../shared/types.js";
import { parseDuration } from "../shared/units.js";
import { internal } from "./_generated/api.js";
import { IMAGE_MISS_WINDOW_MS } from "./resources.js";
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

/**
 * One `tick` by `fleet`, then the retention mutation it schedules (only
 * work due within a millisecond: the clock barely moves).
 */
const tick = async (s: Setup, fleet: Fleet) => {
  await s.t.run((ctx) => fleet.tick(ctx));
  await s.settle(1);
};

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
    const [
      guarded,
      live,
      stray,
      unverifiable,
      unverifiableDeleted,
      lateImage,
      present,
      stampedBefore,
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
      // The sweep listed these resources after their rows ended.
      failedRow({
        kind: "image",
        failedBy: "miss",
        failure: "not found at the provider by its token within 24 h",
        presentAt: OLD + HOUR,
      }),
      { providerId: "p-present", presentAt: OLD + HOUR },
      // A stamp from before the row ended still counts: a failed row the
      // sweep listed becomes `deleted` on `fleet.delete` with no provider
      // call, so its resource may well still be there.
      { providerId: "p-before", presentAt: OLD - HOUR },
    ]);

    const at = Date.now();
    await drain(s, kept);
    expect(await ids(s)).toEqual(
      new Set([
        guarded,
        live,
        stray,
        unverifiable,
        unverifiableDeleted,
        lateImage,
        present,
        stampedBefore,
      ]),
    );
    expect((await s.row(stray as string))?.retainedSince).toBeUndefined();
    // Kept rows are looked at again a `rows` later, not every tick: their
    // clock is the tick's time.
    const clock = (await s.row(guarded as string))?.retainedSince as number;
    expect(clock - at).toBeGreaterThanOrEqual(0);
    expect(clock - at).toBeLessThan(1000);
  });

  test("a rows shorter than a day is taken as a day", async () => {
    const s = setup();
    // The client refuses `rows` under a day; a config recorded otherwise
    // (by an older client, say) is clamped by the component.
    await tick(s, s.fleet);
    const recorded = (await s.rows("config"))[0]?.config as Record<
      string,
      unknown
    >;
    const config = { ...recorded, retention: { rows: "1h" }, hash: "short" };
    const shortTick = async () => {
      await s.t.mutation(s.component.reconcile.tick, { config } as never);
      await s.settle(1);
    };
    const ended = NOW - 2 * HOUR;
    const [missed, deleted] = await insertRows(s, [
      failedRow({
        failedAt: ended,
        retainedSince: ended,
        failedBy: "miss",
        failure:
          "not found at the provider by its token within 1h of the create",
      }),
      { deletedAt: ended, retainedSince: ended },
    ]);
    await shortTick();
    expect(await ids(s)).toEqual(new Set([missed, deleted]));
    await s.advance(21 * HOUR);
    await shortTick();
    expect(await ids(s)).toEqual(new Set([missed, deleted]));
    // A day after they ended, and a day after they were last kept.
    await s.advance(DAY);
    await shortTick();
    expect(await s.rows("resources")).toHaveLength(0);
    // Retention has no miss-window rule of its own: the minimum covers it.
    expect(IMAGE_MISS_WINDOW_MS).toBeLessThanOrEqual(
      parseDuration(MIN_ROWS_RETENTION) * 1000,
    );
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
    const server = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: "chainlatest00001" },
    });
    const [second, latest] = await insertRows(s, [
      failedRow(chain({ attemptOf: head, attempt: { index: 1, of: 3 } })),
      chain({
        attemptOf: head,
        attempt: { index: 2, of: 3 },
        status: "booted",
        token: "chainlatest00001",
        providerId: server.providerId,
        location: "loc-a",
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

    // The latest attempt ends, deleted through the first id: the chain
    // waits until it too is old enough.
    await s.t.run((ctx) => kept.delete(ctx, head as string));
    await s.settle();
    const ended = await s.row(latest as string);
    expect(ended).toMatchObject({ status: "deleted" });
    expect(ended?.retainedSince).toBe(ended?.deletedAt);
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

  test("sightings are kept at least 7 days, whatever sweep is", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: { sweep: "1d" } });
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
    // A daily sweep may list it again any time now: its first-seen (the
    // grace for resources with no creation time) must survive till then.
    const daily = await sighting("daily", NOW - 2 * DAY);
    const weekOld = await sighting("week-old", NOW - 6 * DAY);
    await sighting("stale", NOW - 8 * DAY);
    await tick(s, kept);
    expect(await ids(s, "sightings")).toEqual(new Set([daily, weekOld]));
  });

  test("a miss is timed from when its listing completed, not when its run started", async () => {
    const s = setup();
    await tick(s, s.fleet);
    const configHash = (await s.rows("config"))[0]?.hash as string;
    const [row] = await insertRows(s, [{ presentAt: NOW - 3 * HOUR }]);
    const stamp = async () => {
      const r = await s.row(row as string);
      return { presentAt: r?.presentAt, absentSince: r?.absentSince };
    };
    // A run whose listing took two hours to complete (retries, say).
    const listed = async (startedAt: number) => {
      const runId = await insertSweepRun(s, { startedAt }, 0);
      await s.inComponent((ctx) =>
        ctx.runMutation(internal.sweep.unlisted, { runId, configHash }),
      );
      await s.settle(1);
    };
    await listed(Date.now() - 2 * HOUR);
    expect((await stamp()).absentSince).toBe(Date.now());
    // The next run starts over an hour after the first did, but its listing
    // completes only 10 minutes after the first's: the stamp stays.
    await s.advance(10 * 60_000);
    await listed(Date.now() - 5 * 60_000);
    expect((await stamp()).presentAt).toBe(NOW - 3 * HOUR);
    // An hour after the first listing completed: cleared.
    await s.advance(HOUR);
    await listed(Date.now() - 5 * 60_000);
    expect(await stamp()).toEqual({
      presentAt: undefined,
      absentSince: undefined,
    });
  });

  test("runs with work pending don't hold up the finished runs behind them", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const longAgo = NOW - 40 * DAY;
    const pending = [];
    for (let i = 0; i < RETENTION_SWEEP_BATCH + 10; i++) {
      const runId = await insertSweepRun(
        s,
        { startedAt: longAgo, finishedAt: longAgo },
        0,
      );
      await s.inComponent((ctx) => ctx.db.patch(runId, { pending: 1 }));
      pending.push(runId);
    }
    const pendingAdopts = [];
    for (let i = 0; i < RETENTION_SWEEP_BATCH + 10; i++) {
      pendingAdopts.push(
        await s.inComponent((ctx) =>
          ctx.db.insert("adoptRuns", {
            account: "main",
            provider: "hetzner",
            kind: "server",
            match: { namePrefix: "box" },
            startedAt: longAgo,
            finishedAt: longAgo,
            listedAt: longAgo,
            adopted: 0,
            noCarrier: 0,
            skipped: 0,
            pending: 1,
          }),
        ),
      );
    }
    const later = NOW - 31 * DAY;
    await insertSweepRun(s, { startedAt: later, finishedAt: later }, 2);
    await s.inComponent((ctx) =>
      ctx.db.insert("adoptRuns", {
        account: "main",
        provider: "hetzner",
        kind: "server",
        match: { namePrefix: "web" },
        startedAt: later,
        finishedAt: later,
        listedAt: later,
        adopted: 0,
        noCarrier: 0,
        skipped: 0,
        pending: 0,
      }),
    );
    await tick(s, kept);
    expect(await ids(s, "sweepRuns")).toEqual(new Set(pending));
    expect(await s.rows("sweepFindings")).toHaveLength(0);
    expect(await ids(s, "adoptRuns")).toEqual(new Set(pendingAdopts));
  });

  test("retention runs in its own mutation: a failure there never undoes the tick", async () => {
    const s = setup();
    await tick(s, s.fleet);
    const recorded = (await s.rows("config"))[0]?.config as Record<
      string,
      unknown
    >;
    // A recorded `rows` that no longer parses makes retention throw.
    const config = {
      ...recorded,
      retention: { rows: "soon" },
      hash: "unparsable",
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await s.t.mutation(s.component.reconcile.tick, { config } as never);
    await s.settle(1);
    // The tick's own writes stand.
    expect((await s.rows("config")).map((c) => c.hash)).toContain("unparsable");
    errors.mockRestore();
  });

  test("a chain longer than one tick's budget is kept whole; one that fits goes in one tick", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const chainOf = async (length: number) => {
      const [head] = await insertRows(s, [
        failedRow({ region: "eu", attempt: { index: 0, of: length } }),
      ]);
      const later = await insertRows(
        s,
        Array.from({ length: length - 1 }, (_, i) =>
          failedRow({
            region: "eu",
            attemptOf: head,
            attempt: { index: i + 1, of: length },
          }),
        ),
      );
      return [head as string, ...later];
    };
    const long = await chainOf(RETENTION_ROWS_BATCH + 5);
    const fits = await chainOf(RETENTION_ROWS_BATCH);
    for (let i = 0; i < 6; i++) await tick(s, kept);
    expect(await ids(s)).toEqual(new Set(long));
    // Never half purged: `get` of the first id still answers.
    expect(
      await s.t.run((ctx) => kept.get(ctx, long[0] as string)),
    ).toMatchObject({ attemptOf: long[0] });
    expect(fits).toHaveLength(RETENTION_ROWS_BATCH);
  });

  test("an ended row whose resource the sweep still sees survives its sweep history, and is never swept as an orphan", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: { rows: "7d", sweep: "1d" } });
    const token = "lateimage0000001";
    const failedAt = NOW - 2 * DAY;
    const [row] = await insertRows(s, [
      failedRow({
        kind: "image",
        token,
        failedAt,
        retainedSince: failedAt,
        failedBy: "miss",
        failure: "not found at the provider by its token within 24 h",
      }),
    ]);
    const image = s.fake.seed("image", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token },
    });
    const sweep = async () => {
      await s.t.run((ctx) => kept.sweep(ctx));
      await s.settle();
    };
    await sweep();
    const late = (await s.rows("sweepFindings")).find(
      (f) => f.providerId === image.providerId,
    );
    expect(late).toMatchObject({
      id: row,
      reason: expect.stringMatching(/^late: /),
    });
    const stamped = (await s.row(row as string))?.presentAt as number;
    expect(stamped).toBeGreaterThan(failedAt);

    // Sweeps stop for 10 days: the history is purged, the row stays.
    await s.advance(10 * DAY);
    await drain(s, kept);
    await drain(s, kept, "sweepFindings");
    expect(await s.rows("sweepFindings")).toHaveLength(0);
    expect(await s.rows("sweepRuns")).toHaveLength(0);
    expect(await ids(s)).toEqual(new Set([row]));

    // The next sweep still reports it late; it is not deleted.
    await sweep();
    expect(s.fake.resources("image")).toHaveLength(1);
    expect(
      (await s.rows("sweepFindings")).map((f) => String(f.reason).slice(0, 5)),
    ).toEqual(["late:"]);

    // Deleted at the provider: once two complete listings an hour apart no
    // longer have it, the stamp goes, and the row is purged once `rows`
    // has passed again.
    await s.fake.images?.delete({} as AdapterContext, image.providerId);
    await sweep();
    expect((await s.row(row as string))?.presentAt).toBeDefined();
    await s.advance(HOUR);
    await sweep();
    expect((await s.row(row as string))?.presentAt).toBeUndefined();
    await s.advance(8 * DAY);
    await drain(s, kept);
    expect(await s.rows("resources")).toHaveLength(0);
  });

  test("a stamped failed row deleted through the client keeps its stamp until two listings miss it", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const token = "missedthendel001";
    const [row] = await insertRows(s, [
      failedRow({
        kind: "image",
        token,
        failedAt: NOW - 2 * DAY,
        retainedSince: NOW - 2 * DAY,
        failedBy: "miss",
        failure: "not found at the provider by its token within 24 h",
      }),
    ]);
    const image = s.fake.seed("image", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token },
    });
    const sweep = async () => {
      await s.t.run((ctx) => kept.sweep(ctx));
      await s.settle();
    };
    await sweep();
    expect((await s.row(row as string))?.presentAt).toEqual(expect.any(Number));

    // The app deletes it: a failed row becomes `deleted` at once, with no
    // provider call, so the image is still there, and the stamp now
    // predates the row's end.
    await s.t.run((ctx) => kept.delete(ctx, row as string));
    await s.settle();
    const deleted = await s.row(row as string);
    expect(deleted).toMatchObject({ status: "deleted" });
    expect(deleted?.presentAt as number).toBeLessThan(
      deleted?.deletedAt as number,
    );
    expect(s.fake.resources("image")).toHaveLength(1);

    // No sweep for longer than `rows`: the row stays.
    await s.advance(8 * DAY);
    await drain(s, kept);
    expect(await ids(s)).toEqual(new Set([row]));

    // Two complete listings an hour apart no longer have it: the stamp
    // goes, and the row is purged once `rows` has passed again.
    await s.fake.images?.delete({} as AdapterContext, image.providerId);
    await sweep();
    expect((await s.row(row as string))?.presentAt).toBeDefined();
    await s.advance(HOUR);
    await sweep();
    expect((await s.row(row as string))?.presentAt).toBeUndefined();
    await s.advance(8 * DAY);
    await drain(s, kept);
    expect(await s.rows("resources")).toHaveLength(0);
  });

  test("a stamp clears only after two complete listings an hour apart miss the resource", async () => {
    const s = setup();
    const token = "lagging000000001";
    const [row] = await insertRows(s, [
      failedRow({
        kind: "image",
        token,
        failedBy: "miss",
        failure: "not found at the provider by its token within 24 h",
      }),
    ]);
    const seed = () =>
      s.fake.seed("image", {
        createdAt: OLD,
        carrier: { fleetId: "dev", token },
      });
    const sweep = async () => {
      await s.t.run((ctx) => s.fleet.sweep(ctx));
      await s.settle();
    };
    const stamp = async () => {
      const r = await s.row(row as string);
      return { presentAt: r?.presentAt, absentSince: r?.absentSince };
    };
    const first = seed();
    await sweep();
    expect((await stamp()).presentAt).toEqual(expect.any(Number));

    // One listing leaves it out (a lagging listing): the stamp stays.
    await s.fake.images?.delete({} as AdapterContext, first.providerId);
    await sweep();
    expect(await stamp()).toEqual({
      presentAt: expect.any(Number),
      absentSince: expect.any(Number),
    });
    // Listed again: the miss is forgotten.
    const again = seed();
    await s.advance(2 * HOUR);
    await sweep();
    expect((await stamp()).absentSince).toBeUndefined();

    // Missed again, then again within the hour: still kept.
    await s.fake.images?.delete({} as AdapterContext, again.providerId);
    await sweep();
    await s.advance(30 * 60_000);
    await sweep();
    expect((await stamp()).presentAt).toEqual(expect.any(Number));
    // A second miss an hour or more after the first: cleared.
    await s.advance(40 * 60_000);
    await sweep();
    expect(await stamp()).toEqual({
      presentAt: undefined,
      absentSince: undefined,
    });
  });

  test("a row whose orphan the sweep couldn't delete is kept; one it deleted is purged", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const refusedToken = "refusedorphan001";
    const goneToken = "deletedorphan001";
    const [refused, gone] = await insertRows(s, [
      { token: refusedToken },
      { token: goneToken },
    ]);
    const stuck = s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: refusedToken },
    });
    s.fake.seed("server", {
      createdAt: OLD,
      carrier: { fleetId: "dev", token: goneToken },
    });
    s.fake.onCall = (call) => {
      if (
        call.method === "servers.delete" &&
        call.args[0] === stuck.providerId
      ) {
        throw new ProviderCallError(FAKE_ERRORS.invalid);
      }
    };
    await s.t.run((ctx) => kept.sweep(ctx));
    await s.settle();
    expect(s.fake.resources("server").map((r) => r.providerId)).toEqual([
      stuck.providerId,
    ]);
    const reasons = (await s.rows("sweepFindings")).map((f) => [
      f.id,
      f.action,
    ]);
    expect(reasons).toEqual(
      expect.arrayContaining([
        [refused, "reported"],
        [gone, "deleted"],
      ]),
    );
    expect((await s.row(gone as string))?.presentAt).toBeUndefined();
    await drain(s, kept);
    expect(await ids(s)).toEqual(new Set([refused]));
    // Every remove job has finished: nothing is pending on the run.
    expect((await s.rows("sweepRuns")).map((r) => r.pending ?? 0)).toEqual(
      (await s.rows("sweepRuns")).map(() => 0),
    );
  });

  test("a sweep run with removes in flight is kept until they finish", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const longAgo = NOW - 31 * DAY;
    const runId = await insertSweepRun(
      s,
      { startedAt: longAgo, finishedAt: longAgo },
      2,
    );
    await s.inComponent((ctx) => ctx.db.patch(runId, { pending: 1 }));
    await drain(s, kept, "sweepFindings");
    expect(await ids(s, "sweepRuns")).toEqual(new Set([runId]));
    expect(await s.rows("sweepFindings")).toHaveLength(2);
    await s.inComponent((ctx) => ctx.db.patch(runId, { pending: 0 }));
    await tick(s, kept);
    expect(await s.rows("sweepRuns")).toHaveLength(0);
    expect(await s.rows("sweepFindings")).toHaveLength(0);
  });

  test("a stopped adoption finishes only once its carrier writes settle, and keeps its history till then", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    await tick(s, kept);
    const configHash = (await s.rows("config"))[0]?.hash as string;
    const longAgo = NOW - 31 * DAY;
    const { runId, findingId, rowId } = await s.inComponent(async (ctx) => {
      const runId = await ctx.db.insert("adoptRuns", {
        account: "main",
        provider: "hetzner",
        kind: "server",
        match: { namePrefix: "box" },
        startedAt: longAgo,
        adopted: 1,
        noCarrier: 0,
        skipped: 0,
        pending: 1,
      });
      const rowId = await ctx.db.insert("resources", {
        kind: "server",
        account: "main",
        provider: "hetzner",
        configHash,
        fleetId: "dev",
        token: "adoptedbox000001",
        name: "box",
        providerId: "srv-box",
        status: "booted",
        desired: { present: true },
        protected: true,
        adopted: true,
        createdAt: longAgo,
      });
      const findingId = await ctx.db.insert("adoptFindings", {
        runId,
        providerId: "srv-box",
        id: rowId,
        action: "adopted",
        reason: "carrierQueued: the fleet id and token are being put on it",
        at: longAgo,
      });
      return { runId, findingId, rowId };
    });
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.adopt.fail, {
        runId,
        configHash,
        // The run's first page, the one it is at.
        key: "0:0",
        reason: "the listing ran out of retries",
      }),
    );
    const stopped = await s.row(runId);
    expect(stopped).toMatchObject({
      failure: "the listing ran out of retries",
    });
    expect(stopped?.finishedAt).toBeUndefined();
    await s.advance(31 * DAY);
    await drain(s, kept, "adoptFindings");
    expect(await ids(s, "adoptRuns")).toEqual(new Set([runId]));

    // The write settles: gone, so the row fails; then the run finishes.
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.adopt.settleLabel, {
        runId,
        configHash,
        rowId,
        findingId,
        outcome: "gone",
      }),
    );
    expect(await s.row(rowId)).toMatchObject({ status: "failed" });
    expect((await s.row(runId))?.finishedAt).toEqual(expect.any(Number));
  });

  test("rows shaped like 0.1.0's, with none of the new fields, are read and purged", async () => {
    const s = setup();
    const kept = s.makeFleet({ retention: RETAIN });
    const legacy = (over: Record<string, unknown>) => ({
      retainedSince: undefined,
      failedAt: undefined,
      ...over,
    });
    const [deleted, failed, live] = await insertRows(s, [
      legacy({}),
      legacy({
        status: "failed",
        deletedAt: undefined,
        failedBy: "refused",
        failure: "invalid: the request is invalid",
      }),
      legacy({
        status: "created",
        deletedAt: undefined,
        desired: { present: true },
      }),
    ]);
    const legacyRun = await insertSweepRun(
      s,
      { startedAt: NOW - 31 * DAY, finishedAt: NOW - 31 * DAY },
      1,
    );
    expect(
      await s.t.run((ctx) => kept.get(ctx, failed as string)),
    ).toMatchObject({ status: "failed" });
    await drain(s, kept);
    // Both are counted from when retention first saw them, not from an old
    // `deletedAt`: no sweep has had the chance to stamp a resource that
    // outlived its row, so each waits a full `rows` first.
    expect(await ids(s)).toEqual(new Set([deleted, failed, live]));
    const backfilled = await s.row(deleted as string);
    expect(backfilled?.deletedAt).toBe(OLD);
    expect(backfilled?.retainedSince).toBeGreaterThanOrEqual(NOW);
    expect(await s.rows("sweepRuns")).toHaveLength(0);
    expect(legacyRun).toBeDefined();
    await s.advance(6 * DAY);
    await drain(s, kept);
    expect(await ids(s)).toEqual(new Set([deleted, failed, live]));
    await s.advance(2 * DAY);
    await drain(s, kept);
    expect(await ids(s)).toEqual(new Set([live]));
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
