import {
  type FleetConfig,
  MIN_ROWS_RETENTION,
  MIN_SWEEP_RETENTION,
} from "../shared/types.js";
import { parseDuration } from "../shared/units.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { UNVERIFIABLE } from "./resources.js";

/**
 * Opt-in retention (`retention` in the options), scheduled by `tick` as
 * its own mutation (`reconcile.purge`), in bounded batches: a backlog
 * clears over successive ticks, and nothing in it can undo a tick.
 *
 * - `rows`: register rows `deleted` or `failed` longer ago (at least
 *   `MIN_ROWS_RETENTION_MS`) are purged,
 *   except a protected row, a live one, and one whose resource may still
 *   exist (`keeps`). A failover chain goes only as a whole, in one tick,
 *   once every row in it qualifies; a chain longer than one tick's budget
 *   is kept. A row kept now has its clock (`retainedSince`) moved to now,
 *   so it is looked at again a `rows` later and never holds up the rows
 *   behind it. A row that ended before 0.1.1 gets its clock first
 *   (`backfill`).
 * - `sweep`: sweep and adoption runs finished longer ago (at least
 *   `MIN_SWEEP_RETENTION_MS`), with their findings, once no work they
 *   queued is pending; and sightings not listed for that long, or for
 *   `SIGHTINGS_FLOOR_MS`, whichever is longer.
 *
 * A row that names a purged row keeps the id (a server's `reservedIp`,
 * `firewalls` and `keyRows`, an image's `source` and `group`): every reader
 * takes a missing row as gone, and `get` of the id returns `null`.
 */

/**
 * Register writes one tick's retention makes at most: purged rows, and
 * clocks set or moved on. A failover chain longer than this is never
 * purged. With reconciliation's 100 rows and the sweep history's budget, a
 * tick stays within `MAX_BATCH`.
 */
export const RETENTION_ROWS_BATCH = 50;
/** Sweep-history deletes one tick's retention makes at most. */
export const RETENTION_SWEEP_BATCH = 50;
/** `MIN_ROWS_RETENTION` in ms: a shorter `retention.rows` is taken as this. */
const MIN_ROWS_RETENTION_MS = parseDuration(MIN_ROWS_RETENTION) * 1000;
/** `MIN_SWEEP_RETENTION` in ms: a shorter `retention.sweep` is taken as this. */
const MIN_SWEEP_RETENTION_MS = parseDuration(MIN_SWEEP_RETENTION) * 1000;
/**
 * Sightings are kept at least this long, whatever `retention.sweep` is: a
 * sighting holds a resource's first-seen time, the grace for resources a
 * provider gives no creation time (AWS security groups and Elastic IPs;
 * Vultr, Linode and DigitalOcean reserved IPs). Purged before the next
 * listing, that grace would start over. A complete listing already drops
 * the sightings of resources it no longer has (`sweep.prune`).
 */
export const SIGHTINGS_FLOOR_MS = 7 * 24 * 60 * 60_000;

type Row = Doc<"resources">;

/** One tick's retention under `config`'s `retention`; nothing without it. */
export async function retain(
  ctx: MutationCtx,
  config: Pick<FleetConfig, "retention">,
  now: number,
): Promise<void> {
  const { rows, sweep } = config.retention ?? {};
  if (rows !== undefined) {
    await purgeRows(ctx, now, now - Math.max(ms(rows), MIN_ROWS_RETENTION_MS));
  }
  if (sweep !== undefined) {
    const kept = Math.max(ms(sweep), MIN_SWEEP_RETENTION_MS);
    await purgeSweeps(
      ctx,
      now - kept,
      now - Math.max(kept, SIGHTINGS_FLOOR_MS),
    );
  }
}

const ms = (duration: string) => parseDuration(duration) * 1000;

/** Rows whose clock started at or before `cutoff`, `RETENTION_ROWS_BATCH` writes at most. */
async function purgeRows(
  ctx: MutationCtx,
  now: number,
  cutoff: number,
): Promise<void> {
  let writes = await backfill(ctx, now, RETENTION_ROWS_BATCH);
  if (writes >= RETENTION_ROWS_BATCH) return;
  const due = await ctx.db
    .query("resources")
    .withIndex("by_retained", (q) =>
      q.gte("retainedSince", 0).lte("retainedSince", cutoff),
    )
    .take(RETENTION_ROWS_BATCH - writes);
  for (const { _id } of due) {
    if (writes >= RETENTION_ROWS_BATCH) return;
    // Gone already if it was purged with an earlier row's chain.
    const row = await ctx.db.get(_id);
    if (row === null) continue;
    if (endedAt(row) === undefined) {
      // A clock left on a row that is live (or has no end time): never
      // purged, and no longer looked at.
      await ctx.db.patch(row._id, { retainedSince: undefined });
      writes++;
      continue;
    }
    const chain = await chainOf(ctx, row);
    if (chain === null || chain.some((r) => keeps(r, cutoff))) {
      await ctx.db.patch(row._id, { retainedSince: now });
      writes++;
      continue;
    }
    // A chain goes whole, in one tick: one that doesn't fit what is left
    // waits for the next.
    if (writes + chain.length > RETENTION_ROWS_BATCH) return;
    for (const member of chain) await ctx.db.delete(member._id);
    writes += chain.length;
  }
}

/**
 * Starts the clock on rows that ended before 0.1.1 (no `retainedSince`)
 * at `now`, so each is kept a full `rows` from here: no sweep has yet had
 * the chance to stamp a resource that outlived its row (`presentAt`). A
 * `failed` row, whose failure time was never recorded, also gets `now` as
 * its `failedAt`; a `deleted` row keeps its `deletedAt`. Returns the
 * writes made, at most `budget`.
 */
async function backfill(
  ctx: MutationCtx,
  now: number,
  budget: number,
): Promise<number> {
  let writes = 0;
  for (const status of ["deleted", "failed"] as const) {
    const legacy = await ctx.db
      .query("resources")
      .withIndex("by_status_retained", (q) =>
        q.eq("status", status).eq("retainedSince", undefined),
      )
      .take(budget - writes);
    for (const row of legacy) {
      await ctx.db.patch(
        row._id,
        status === "deleted"
          ? { retainedSince: now }
          : {
              failedAt: row.failedAt ?? now,
              retainedSince: row.failedAt ?? now,
            },
      );
    }
    writes += legacy.length;
    if (writes >= budget) break;
  }
  return writes;
}

/** When a terminal row ended; `undefined` for a live row. */
function endedAt(row: Row): number | undefined {
  if (row.status === "deleted") return row.deletedAt;
  if (row.status === "failed") return row.failedAt;
  return undefined;
}

/**
 * A server row's whole failover chain (the first attempt and every later
 * one), or the row alone; `null` for a chain longer than one tick's
 * budget (`RETENTION_ROWS_BATCH`), which is kept.
 */
async function chainOf(ctx: MutationCtx, row: Row): Promise<Row[] | null> {
  if (row.kind !== "server") return [row];
  const headId = row.attemptOf ?? row._id;
  const head = headId === row._id ? row : await ctx.db.get(headId);
  const later = await ctx.db
    .query("resources")
    .withIndex("by_attempt_of", (q) => q.eq("attemptOf", headId))
    .take(RETENTION_ROWS_BATCH);
  const chain = head === null ? later : [head, ...later];
  return chain.length > RETENTION_ROWS_BATCH ? null : chain;
}

/**
 * Whether a row must be kept now: protected; live, or ended after
 * `cutoff`; or its resource may still exist. That covers a create whose
 * outcome could never be known (`unverifiable`), and a resource a sweep
 * listed while the row was ended that two complete listings an hour apart
 * have not since missed (`presentAt`, kept on the row itself, so it holds
 * whatever happens to the sweep's history). A row failed by a miss needs
 * no rule of its own: `cutoff` is at least `MIN_ROWS_RETENTION` (a day)
 * back, which covers the image miss window (`IMAGE_MISS_WINDOW_MS`).
 */
function keeps(row: Row, cutoff: number): boolean {
  if (row.protected) return true;
  const ended = endedAt(row);
  if (ended === undefined || ended > cutoff) return true;
  if (row.failure?.startsWith(UNVERIFIABLE)) return true;
  // Any stamp, even one from before the row ended: `startDelete` turns a
  // `failed` row `deleted` with no provider call, so a resource listed
  // while the row was failed may still be there after it is "deleted".
  // Only ended rows are stamped, and stale stamps are cleared by listings
  // that miss the resource (`sweep.unlisted`), so this never keeps a row
  // for good.
  return row.presentAt !== undefined;
}

/**
 * Sweep runs, then adoption runs, finished at or before `cutoff` with no
 * work pending (each run's findings first, the run once none is left),
 * then sightings last listed at or before `sightingsCutoff`:
 * `RETENTION_SWEEP_BATCH` deletes at most. A run still going is never
 * purged, and nor is one whose removes or carrier writes have not all
 * completed; the index reads only runs with nothing pending, so those
 * never hold up the runs behind them.
 */
async function purgeSweeps(
  ctx: MutationCtx,
  cutoff: number,
  sightingsCutoff: number,
): Promise<void> {
  let budget = RETENTION_SWEEP_BATCH;
  // Nothing pending: 0, or unset on a run from before 0.1.1.
  for (const pending of [0, undefined]) {
    const runs = await ctx.db
      .query("sweepRuns")
      .withIndex("by_pending_finished", (q) =>
        q.eq("pending", pending).gte("finishedAt", 0).lte("finishedAt", cutoff),
      )
      .take(budget);
    for (const run of runs) {
      if (budget <= 0) return;
      const findings = await ctx.db
        .query("sweepFindings")
        .withIndex("by_run", (q) => q.eq("runId", run._id))
        .take(budget);
      budget = await dropRun(ctx, run._id, findings, budget);
    }
  }
  if (budget <= 0) return;
  const adoptRuns = await ctx.db
    .query("adoptRuns")
    .withIndex("by_pending_finished", (q) =>
      q.eq("pending", 0).gte("finishedAt", 0).lte("finishedAt", cutoff),
    )
    .take(budget);
  for (const run of adoptRuns) {
    if (budget <= 0) return;
    const findings = await ctx.db
      .query("adoptFindings")
      .withIndex("by_run", (q) => q.eq("runId", run._id))
      .take(budget);
    budget = await dropRun(ctx, run._id, findings, budget);
  }
  if (budget <= 0) return;
  const stale = await ctx.db
    .query("sightings")
    .withIndex("by_last_seen", (q) => q.lte("lastSeen", sightingsCutoff))
    .take(budget);
  for (const seen of stale) await ctx.db.delete(seen._id);
}

/**
 * Deletes a run's `findings` (at most `budget`, as read), and the run once
 * none is left; returns the budget left.
 */
async function dropRun(
  ctx: MutationCtx,
  runId: Id<"sweepRuns"> | Id<"adoptRuns">,
  findings: { _id: Id<"sweepFindings"> | Id<"adoptFindings"> }[],
  budget: number,
): Promise<number> {
  for (const finding of findings) await ctx.db.delete(finding._id);
  // Fewer than asked for: those were the last.
  if (findings.length < budget) {
    await ctx.db.delete(runId);
    return budget - findings.length - 1;
  }
  return budget - findings.length;
}
