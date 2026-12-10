import { type FleetConfig, MAX_BATCH } from "../shared/types.js";
import { parseDuration } from "../shared/units.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import {
  IMAGE_MISS_WINDOW_MS,
  NOT_FOUND_BY_TOKEN,
  UNVERIFIABLE,
} from "./resources.js";

/**
 * Opt-in retention (`retention` in the options), run by `tick` after
 * reconciliation, in bounded batches: a backlog clears over successive
 * ticks, and never takes reconciliation's share of a tick.
 *
 * - `rows`: register rows `deleted` or `failed` longer ago are purged,
 *   except a protected row, a live one, and one whose resource may still
 *   exist (`keeps`). A failover chain goes only as a whole, once every row
 *   in it qualifies. A row kept now has its clock (`retainedSince`) moved
 *   to now, so it is looked at again a `rows` later and never holds up the
 *   rows behind it.
 * - `sweep`: sweep and adoption runs finished longer ago, with their
 *   findings, and sightings not listed for that long.
 *
 * A row that names a purged row keeps the id (a server's `reservedIp`,
 * `firewalls` and `keyRows`, an image's `source` and `group`): every reader
 * takes a missing row as gone, and `get` of the id returns `null`.
 */

/**
 * Register writes one tick's retention makes at most: purged rows, and
 * clocks moved on. With reconciliation's 100 rows and the sweep history's
 * budget, a tick stays within `MAX_BATCH`.
 */
export const RETENTION_ROWS_BATCH = 50;
/** Sweep-history deletes one tick's retention makes at most. */
export const RETENTION_SWEEP_BATCH = 50;

type Row = Doc<"resources">;

/** One tick's retention under `config`'s `retention`; nothing without it. */
export async function retain(
  ctx: MutationCtx,
  config: Pick<FleetConfig, "retention">,
  now: number,
): Promise<void> {
  const { rows, sweep } = config.retention ?? {};
  if (rows !== undefined) await purgeRows(ctx, now, now - ms(rows));
  if (sweep !== undefined) await purgeSweeps(ctx, now - ms(sweep));
}

const ms = (duration: string) => parseDuration(duration) * 1000;

/** Rows whose clock started at or before `cutoff`, `RETENTION_ROWS_BATCH` writes at most. */
async function purgeRows(
  ctx: MutationCtx,
  now: number,
  cutoff: number,
): Promise<void> {
  const due = await ctx.db
    .query("resources")
    .withIndex("by_retained", (q) =>
      q.gte("retainedSince", 0).lte("retainedSince", cutoff),
    )
    .take(RETENTION_ROWS_BATCH);
  let writes = 0;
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
    if (chain === null || (await anyKept(ctx, chain, now, cutoff))) {
      await ctx.db.patch(row._id, { retainedSince: now });
      writes++;
      continue;
    }
    // A chain goes whole, in one tick.
    if (writes > 0 && writes + chain.length > RETENTION_ROWS_BATCH) return;
    for (const member of chain) await ctx.db.delete(member._id);
    writes += chain.length;
  }
}

/** When a terminal row ended; `undefined` for a live row (or one that ended before 0.1.1). */
function endedAt(row: Row): number | undefined {
  if (row.status === "deleted") return row.deletedAt;
  if (row.status === "failed") return row.failedAt;
  return undefined;
}

/**
 * A server row's whole failover chain (the first attempt and every later
 * one), or the row alone; `null` past `MAX_BATCH` attempts (too many to
 * judge in one tick, so kept).
 */
async function chainOf(ctx: MutationCtx, row: Row): Promise<Row[] | null> {
  if (row.kind !== "server") return [row];
  const headId = row.attemptOf ?? row._id;
  const head = headId === row._id ? row : await ctx.db.get(headId);
  const later = await ctx.db
    .query("resources")
    .withIndex("by_attempt_of", (q) => q.eq("attemptOf", headId))
    .take(MAX_BATCH);
  if (later.length === MAX_BATCH) return null;
  return head === null ? later : [head, ...later];
}

async function anyKept(
  ctx: MutationCtx,
  rows: Row[],
  now: number,
  cutoff: number,
): Promise<boolean> {
  for (const row of rows) {
    if (await keeps(ctx, row, now, cutoff)) return true;
  }
  return false;
}

/**
 * Whether a row must be kept now: protected; live, or ended after
 * `cutoff`; or its resource may still exist. That covers a create whose
 * outcome could never be known (`unverifiable`), a row failed by a miss
 * within `IMAGE_MISS_WINDOW_MS` of it (the resource may yet appear), and a
 * resource the sweep has seen since the row ended (`sweepSawIt`).
 */
async function keeps(
  ctx: MutationCtx,
  row: Row,
  now: number,
  cutoff: number,
): Promise<boolean> {
  if (row.protected) return true;
  const ended = endedAt(row);
  if (ended === undefined || ended > cutoff) return true;
  if (row.failure?.startsWith(UNVERIFIABLE)) return true;
  const missed =
    row.failedBy === "miss" ||
    (row.failedBy === undefined &&
      row.failure?.startsWith(NOT_FOUND_BY_TOKEN) === true);
  if (missed && now < (row.failedAt ?? ended) + IMAGE_MISS_WINDOW_MS) {
    return true;
  }
  return await sweepSawIt(ctx, row, ended);
}

/**
 * Whether the sweep saw the row's resource still there after the row
 * ended: listed it while the row was live later than that (`sweptAt`),
 * listed it since (its sighting), or last found it with anything but a
 * delete (a `late` image, a refused delete, a dry run's `wouldDelete`).
 */
async function sweepSawIt(
  ctx: MutationCtx,
  row: Row,
  ended: number,
): Promise<boolean> {
  if (row.sweptAt !== undefined && row.sweptAt >= ended) return true;
  const providerId = row.providerId;
  if (providerId !== undefined) {
    const seen = await ctx.db
      .query("sightings")
      .withIndex("by_provider_id", (q) =>
        q
          .eq("account", row.account)
          .eq("kind", row.kind)
          .eq("providerId", providerId),
      )
      .first();
    if (seen !== null && seen.lastSeen >= ended) return true;
  }
  const last = await ctx.db
    .query("sweepFindings")
    .withIndex("by_row", (q) => q.eq("id", row._id).gte("at", ended))
    .order("desc")
    .first();
  return (
    last !== null &&
    last.action !== "deleted" &&
    !last.reason.startsWith("missing:")
  );
}

/**
 * Sweep runs, then adoption runs, finished at or before `cutoff` (each
 * run's findings first, the run once none is left), then sightings last
 * listed at or before it: `RETENTION_SWEEP_BATCH` deletes at most. A run
 * still going (no `finishedAt`) is never purged.
 */
async function purgeSweeps(ctx: MutationCtx, cutoff: number): Promise<void> {
  let budget = RETENTION_SWEEP_BATCH;
  while (budget > 0) {
    const run = await ctx.db
      .query("sweepRuns")
      .withIndex("by_finished", (q) =>
        q.gte("finishedAt", 0).lte("finishedAt", cutoff),
      )
      .first();
    if (run === null) break;
    const findings = await ctx.db
      .query("sweepFindings")
      .withIndex("by_run", (q) => q.eq("runId", run._id))
      .take(budget);
    budget = await dropRun(ctx, run._id, findings, budget);
  }
  while (budget > 0) {
    const run = await ctx.db
      .query("adoptRuns")
      .withIndex("by_finished", (q) =>
        q.gte("finishedAt", 0).lte("finishedAt", cutoff),
      )
      .first();
    if (run === null) break;
    const findings = await ctx.db
      .query("adoptFindings")
      .withIndex("by_run", (q) => q.eq("runId", run._id))
      .take(budget);
    budget = await dropRun(ctx, run._id, findings, budget);
  }
  if (budget <= 0) return;
  const stale = await ctx.db
    .query("sightings")
    .withIndex("by_last_seen", (q) => q.lte("lastSeen", cutoff))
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
