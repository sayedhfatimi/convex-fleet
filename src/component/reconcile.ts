import { v } from "convex/values";
import { kindOps } from "../providers/guard.js";
import { adapterFor } from "../providers/registry.js";
import type { AdapterContext, FleetAdapter } from "../providers/types.js";
import { isProviderCallError } from "../shared/classify.js";
import type { Carrier } from "../shared/tokens.js";
import { assertFleetId } from "../shared/tokens.js";
import {
  DEFAULT_SWEEP_GRACE,
  type FleetConfig,
  type ResourceStatus,
} from "../shared/types.js";
import { vFleetConfig } from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  type MutationCtx,
  mutation,
} from "./_generated/server.js";
import { bootDue, lookUpBooted } from "./boot.js";
import {
  adapterContext,
  CONSISTENCY_WINDOW_MS,
  enqueueDelete,
  enqueueRefresh,
  enqueueResolve,
  type Job,
  providerFailure,
  requeueDelay,
  rethrowScrubbed,
  vJob,
  vReadJob,
  withLease,
} from "./calls.js";
import { configByHash, graceMs } from "./config.js";
import {
  type Access,
  accessSecrets,
  describeError,
  fleetErrorData,
  forAccount,
} from "./credentials.js";
import {
  clearExpiredUpdateLeases,
  recheckFirewall,
  record,
} from "./materialise.js";
import {
  backoffRecheckMs,
  becomeAmbiguous,
  DELETE_GUARD_MS,
  IMAGE_MISS_WINDOW_MS,
  IMAGE_POLL_MS,
  NOT_FOUND_BY_TOKEN,
  transition,
  UNKNOWN_RECHECK_MS,
} from "./resources.js";
import { retain } from "./retention.js";

/** Rows one tick step takes on (each queues a job); more are left to a scheduled next step. */
const TICK_BATCH = 100;

/** The statuses `tick` looks at, each by `by_status_next` from 0 to now. */
const DUE: readonly ResourceStatus[] = [
  "creating",
  "unknown",
  "deleting",
  "created",
  "booted",
];

/**
 * One reconciliation step, for the app's cron. Every row due by
 * `nextCheckAt` is taken on, under `config` (the deployment's own):
 * - `creating` past `CREATING_STUCK_MS`: its action is dead, so it becomes
 *   `unknown` (or `failed` as `unverifiable`) and is looked up;
 * - `unknown`: looked up by its token (`resolve`);
 * - `deleting` (a delete that ran out of retries, or was never finished):
 *   its delete is queued again;
 * - `created`: a pending image (or one still transferring to a location)
 *   is read again; a firewall whose rules update never landed is updated
 *   again; a server past its boot deadline raises `bootMissed` (the
 *   scheduled check's backstop). A `created` row of another kind has
 *   nothing due: its `nextCheckAt` is cleared;
 * - `booted` before its provider id was known (it called while `creating`
 *   or `unknown`): looked up by its token (`resolve`).
 * A row to look up that is another fleet's (imported) is never looked up:
 * it is left, with a warning, and no longer taken on.
 * Each taken row's `nextCheckAt` moves on first, so a step never takes a
 * row twice; past `TICK_BATCH` rows the rest go to a scheduled next step.
 * Firewall update leases past their `until` (an update's action died) are
 * cleared, a bounded batch per tick (`clearExpiredUpdateLeases`).
 * Then, with `retention` set, schedules one bounded batch of retention
 * (`purge`), in its own transaction, so nothing in it can undo the tick.
 */
export const tick = mutation({
  args: { config: vFleetConfig },
  returns: v.null(),
  handler: async (ctx, { config }) => {
    assertFleetId(config.fleetId);
    await record(ctx, config);
    await runTick(ctx, config);
    await clearExpiredUpdateLeases(ctx, Date.now());
    if (config.retention !== undefined) {
      await ctx.scheduler.runAfter(0, internal.reconcile.purge, {
        configHash: config.hash,
      });
    }
    return null;
  },
});

/** One bounded batch of retention under the recorded config, after a `tick`. */
export const purge = internalMutation({
  args: { configHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { configHash }) => {
    const config = await configByHash(ctx, configHash);
    if (config !== null) await retain(ctx, config, Date.now());
    return null;
  },
});

/** The next step of a tick that had more rows due than one step takes. */
export const step = internalMutation({
  args: { configHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { configHash }) => {
    const config = await configByHash(ctx, configHash);
    if (config !== null) await runTick(ctx, config);
    return null;
  },
});

async function runTick(ctx: MutationCtx, config: FleetConfig): Promise<void> {
  const now = Date.now();
  let budget = TICK_BATCH;
  for (const status of DUE) {
    const due = await ctx.db
      .query("resources")
      .withIndex("by_status_next", (q) =>
        q.eq("status", status).gte("nextCheckAt", 0).lte("nextCheckAt", now),
      )
      .take(budget);
    for (const row of due) await take(ctx, row, config, now);
    budget -= due.length;
    if (budget <= 0) {
      await ctx.scheduler.runAfter(0, internal.reconcile.step, {
        configHash: config.hash,
      });
      return;
    }
  }
}

/**
 * How soon an `unknown` row is looked up again. An image (a snapshot may
 * be listed only once it completes, hours later, and the lookup lists the
 * account's images) backs off with its age: every minute until 15 minutes
 * old, every 5 until 2 hours, then every 15. Its miss window
 * (`IMAGE_MISS_WINDOW_MS`) still decides when it is failed.
 */
export function unknownRecheckMs(
  row: Pick<Doc<"resources">, "kind" | "createdAt">,
  now: number,
): number {
  if (row.kind !== "image") return UNKNOWN_RECHECK_MS;
  return backoffRecheckMs(now - row.createdAt);
}

async function take(
  ctx: MutationCtx,
  row: Doc<"resources">,
  config: FleetConfig,
  now: number,
): Promise<void> {
  const job: Job = { rowId: row._id, configHash: config.hash };
  switch (row.status) {
    case "creating": {
      await becomeAmbiguous(
        ctx,
        row,
        config,
        "the create action never finished",
      );
      const after = await ctx.db.get(row._id);
      if (
        after?.status === "unknown" &&
        !(await leftForeign(ctx, after, config))
      ) {
        await enqueueResolve(ctx, row.provider, job);
      }
      return;
    }
    case "unknown":
      if (await leftForeign(ctx, row, config)) return;
      await transition(
        ctx,
        row,
        { nextCheckAt: now + unknownRecheckMs(row, now) },
        config,
      );
      await enqueueResolve(ctx, row.provider, job);
      return;
    case "deleting":
      await transition(
        ctx,
        row,
        { nextCheckAt: now + DELETE_GUARD_MS },
        config,
      );
      await enqueueDelete(ctx, row.provider, job);
      return;
    case "created":
      switch (row.kind) {
        case "image":
          await ctx.db.patch(row._id, { nextCheckAt: now + IMAGE_POLL_MS });
          await enqueueRefresh(ctx, row.provider, job);
          return;
        case "firewall":
          await recheckFirewall(ctx, row, config);
          return;
        case "server":
          if (row.fleetId !== config.fleetId) {
            // Another fleet's row (imported data): its boot is that fleet's
            // business, so it raises no bootMissed here.
            await ctx.db.patch(row._id, { nextCheckAt: undefined });
            return;
          }
          // Its boot deadline; nothing else is due on a created server.
          if (await bootDue(ctx, row, config, now)) return;
          await nothingDue(ctx, row);
          return;
        case "reservedIp":
        case "sshKey":
          // Nothing sets `nextCheckAt` on these once created: a kind that
          // starts to must add its case here.
          await nothingDue(ctx, row);
          return;
        default: {
          const kind: never = row.kind;
          throw new Error(`unknown kind ${String(kind)}`);
        }
      }
    case "booted":
      if (row.providerId === undefined) {
        if (await leftForeign(ctx, row, config)) return;
        await lookUpBooted(ctx, row, config.hash);
      } else {
        await nothingDue(ctx, row);
      }
      return;
  }
}

/**
 * Whether `row` is another fleet's (imported data, as the sweep reports
 * it): its resource is that fleet's to look up, never this deployment's to
 * write onto the row. It is left as it is, with a warning, and no longer
 * taken on (its `nextCheckAt` is cleared).
 */
async function leftForeign(
  ctx: MutationCtx,
  row: Doc<"resources">,
  config: Pick<FleetConfig, "fleetId">,
): Promise<boolean> {
  if (row.fleetId === config.fleetId) return false;
  console.warn(
    `[convex-fleet] the ${row.status} ${row.kind} ${row._id} is another fleet's row (${row.fleetId}, imported); it is not reconciled here`,
  );
  await ctx.db.patch(row._id, { nextCheckAt: undefined });
  return true;
}

/** A lookup that found its row another fleet's: the row is left (`leftForeign`). */
export const foreign = internalMutation({
  args: vJob,
  returns: v.null(),
  handler: async (ctx, { rowId, configHash }) => {
    const row = await ctx.db.get(rowId);
    const config = await configByHash(ctx, configHash);
    if (row !== null && config !== null) await leftForeign(ctx, row, config);
    return null;
  },
});

async function nothingDue(
  ctx: MutationCtx,
  row: Doc<"resources">,
): Promise<void> {
  console.warn(
    `[convex-fleet] a ${row.status} ${row.kind} ${row._id} was due with nothing to do; its nextCheckAt is cleared`,
  );
  await ctx.db.patch(row._id, { nextCheckAt: undefined });
}

/** What a token lookup found, whatever the kind. */
type Found = {
  providerId: string;
  carrier: Carrier | null;
  ip?: string;
  state: string;
};

/** The resource carrying the row's token, read through the kind's own group. */
async function lookUp(
  adapter: FleetAdapter,
  row: Doc<"resources">,
  actx: AdapterContext,
): Promise<Found | null> {
  const at = row.location;
  if (row.kind === "server") {
    const s = await adapter.servers.findByToken(actx, row.token, at);
    return s === null
      ? null
      : {
          providerId: s.providerId,
          carrier: s.carrier,
          ...(s.ipv4 === undefined ? {} : { ip: s.ipv4 }),
          state: s.state,
        };
  }
  if (row.kind === "reservedIp" && adapter.reservedIps) {
    const ip = await adapter.reservedIps.findByToken(actx, row.token, at);
    return ip === null
      ? null
      : {
          providerId: ip.providerId,
          carrier: ip.carrier,
          ip: ip.ip,
          state: ip.serverId === undefined ? "unattached" : "attached",
        };
  }
  if (row.kind === "image" && adapter.images) {
    const image = await adapter.images.findByToken(actx, row.token, at);
    return image === null
      ? null
      : {
          providerId: image.providerId,
          carrier: image.carrier,
          state: image.state,
        };
  }
  const other = await kindOps(adapter, row.kind).findByToken(
    actx,
    row.token,
    at,
  );
  return other === null
    ? null
    : {
        providerId: other.providerId,
        carrier: other.carrier,
        state: "present",
      };
}

/**
 * A row whose resource is looked up by its token: `unknown`, or `booted`
 * (the server called) before its provider id was recorded.
 */
function unresolved(row: Doc<"resources">): boolean {
  return (
    row.status === "unknown" ||
    (row.status === "booted" && row.providerId === undefined)
  );
}

/**
 * Looks an `unknown` row (or a `booted` one with no provider id yet) up at
 * the provider by its token; another fleet's row (imported) is never
 * looked up (`leftForeign`). Found, carrying
 * the row's own fleet id: `created`, with what the provider reports. Not
 * found: left `unknown` until the grace (`sweep.grace`) has passed since
 * the row was created, then `failed` (a provider may not list a resource
 * just made, as AWS's `InvalidInstanceID.NotFound` shows). A transient or
 * throttled read is retried by the pool; other refusals are noted on the
 * row and it is looked at again on a later tick.
 */
export const resolve = internalAction({
  args: vReadJob,
  returns: v.null(),
  handler: async (ctx, { readQueuedAt, ...job }) => {
    const readAt = Date.now();
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null || !unresolved(loaded.row)) return null;
    const { row, config } = loaded;
    // Another fleet's row (imported): never looked up, never written onto.
    if (row.fleetId !== config.fleetId) {
      await ctx.runMutation(internal.reconcile.foreign, job);
      return null;
    }
    const adapter = adapterFor(row.provider);
    const requeue = async (runAfter: number) => {
      await ctx.runMutation(internal.resources.deferCheck, {
        ...job,
        status: row.status,
        runAfter,
      });
      if (readQueuedAt === undefined) {
        await enqueueResolve(ctx, row.provider, job, runAfter);
      } else {
        // A refresh's lookup: the row's stamp moves with it.
        await ctx.runMutation(internal.resources.requeueRead, {
          ...job,
          queuedAt: readQueuedAt,
          runAfter,
          via: "resolve",
        });
      }
    };
    const note = (reason: string) =>
      ctx.runMutation(internal.resources.noteFailure, {
        ...job,
        reason,
        ...(readQueuedAt === undefined ? {} : { readQueuedAt, readAt }),
      });
    await withLease(
      ctx,
      config,
      row,
      () => requeue(requeueDelay()),
      async () => {
        let access: Access;
        try {
          access = await forAccount(ctx, config, row.account, "read");
        } catch (e) {
          await note(describeError(e, []));
          return;
        }
        const secrets = accessSecrets(access);
        let found: Found | null;
        try {
          found = await lookUp(adapter, row, adapterContext(access, secrets));
        } catch (e) {
          if (fleetErrorData(e)) {
            await note(describeError(e, secrets));
            return;
          }
          if (!isProviderCallError(e)) rethrowScrubbed(e, secrets);
          const failure = await providerFailure(
            e,
            adapter,
            "read",
            secrets,
            requeue,
          );
          if (failure !== "requeued") await note(failure);
          return;
        }
        if (found !== null && found.carrier?.fleetId === row.fleetId) {
          await ctx.runMutation(internal.resources.markCreated, {
            ...job,
            providerId: found.providerId,
            ...(found.ip === undefined ? {} : { ip: found.ip }),
            state: found.state,
          });
          return;
        }
        await ctx.runMutation(internal.reconcile.missed, job);
      },
    );
    return null;
  },
});

/**
 * An `unknown` row its token didn't find: `failed` once the grace (at
 * least `CONSISTENCY_WINDOW_MS`) has passed since it was created, and that
 * window since the create call went out. A `booted` row (with no provider
 * id) is never failed by a miss: its server called its booted URL, so it
 * exists. Past the same window the miss is noted on the row, which stays
 * `booted` (live, so the sweep leaves its resource alone) and is looked up
 * again, backing off (`lookUpBooted`).
 */
export const missed = internalMutation({
  args: vJob,
  returns: v.null(),
  handler: async (ctx, { rowId, configHash }) => {
    const row = await ctx.db.get(rowId);
    if (row === null || !unresolved(row)) return null;
    const config = await configByHash(ctx, configHash);
    if (config === null) return null;
    // Never within the consistency window of the call, whatever the grace.
    // A declared firewall or key is shared by every create in its account
    // (and location) that names it, which wait on it: it gets only that
    // window, not the grace. A copy the provider makes later carries this
    // fleet's id and has only a failed row, so the sweep removes it.
    // An image may be listed only once it completes (a large snapshot,
    // hours later): it gets `IMAGE_MISS_WINDOW_MS`, at least the grace.
    const now = Date.now();
    const declared = row.kind === "firewall" || row.kind === "sshKey";
    const wait = declared
      ? CONSISTENCY_WINDOW_MS
      : row.kind === "image"
        ? Math.max(graceMs(config), IMAGE_MISS_WINDOW_MS)
        : Math.max(graceMs(config), CONSISTENCY_WINDOW_MS);
    if (now < row.createdAt + wait) return null;
    if (row.madeAt !== undefined && now < row.madeAt + CONSISTENCY_WINDOW_MS) {
      return null;
    }
    if (row.status === "booted") {
      await ctx.db.patch(row._id, {
        failure: `${NOT_FOUND_BY_TOKEN} yet; it called its booted URL, so it is kept and looked up again`,
        readFailure: undefined,
      });
      return null;
    }
    await transition(
      ctx,
      row,
      {
        status: "failed",
        failure: `${NOT_FOUND_BY_TOKEN} within ${
          declared
            ? "a minute"
            : row.kind === "image"
              ? `${Math.round(wait / 3_600_000)} h`
              : (config.sweep?.grace ?? DEFAULT_SWEEP_GRACE)
        } of the create`,
        readFailure: undefined,
        failedBy: "miss",
        nextCheckAt: undefined,
      },
      config,
    );
    return null;
  },
});
