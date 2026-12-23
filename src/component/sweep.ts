import { vOnCompleteArgs } from "@convex-dev/workpool";
import { type Infer, v } from "convex/values";
import { deleteOwned } from "../providers/guard.js";
import { adapterFor } from "../providers/registry.js";
import type {
  AdapterContext,
  Capabilities,
  FleetAdapter,
  ListFilter,
  Page,
} from "../providers/types.js";
import { RETRY_BEHAVIOR } from "../shared/classify.js";
import { defined } from "../shared/defined.js";
import { assertFleetId, type Carrier } from "../shared/tokens.js";
import {
  type FleetConfig,
  MAX_BATCH,
  MAX_REPORT_FINDINGS,
  type ProviderName,
  type ResourceKind,
  type SweepReport,
} from "../shared/types.js";
import { vFleetConfig, vSweepReport } from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server.js";
import {
  CONSISTENCY_WINDOW_MS,
  enqueueConfirmMissing,
  poolFor,
  reusedDeclared,
  runOwned,
  type SlotHolder,
} from "./calls.js";
import { configByHash, graceMs, recordConfig } from "./config.js";
import { emit } from "./events.js";
import {
  decideWithin,
  listLocations,
  nextListingStep,
  pageKey,
} from "./listing.js";
import {
  failedByMiss,
  holderOf,
  LIVE,
  missingNow,
  recordCreated,
  startDelete,
} from "./resources.js";

/**
 * The sweep: per declared account and kind, the provider's listing is
 * compared with the register. A resource is deleted only when it carries
 * this deployment's fleet id, is not on a protected row, is older than the
 * grace, and has no row, a `deleted` or `failed` row, or a row whose
 * `expiresAt` has passed (deleted through the row's own delete). Everything
 * else of interest is reported. Each run pages the listing as scheduled
 * steps through its provider's pool, then looks for live rows whose
 * resource it didn't see.
 */

type Row = Doc<"resources">;
type Run = Doc<"sweepRuns">;

/** Every kind, in the order a sweep runs them. */
const KINDS: readonly ResourceKind[] = [
  "server",
  "reservedIp",
  "firewall",
  "sshKey",
  "image",
];

/** Listed resources sent to one `decide` (it decides as many as fit its write budget). */
const DECIDE_BATCH = 100;
/**
 * Rows looked at per mutation of the missing pass. Each may write a patch,
 * a finding and an event (a Workpool enqueue): 80 × (2 + 3) = 400 writes,
 * with the run's patch and the next step's schedule, within `MAX_BATCH`.
 * A declared firewall or key row also queues the read that confirms it is
 * gone (another enqueue): 50 × (2 + 3 + 3) = 400.
 */
export function missingBatch(kind: ResourceKind): number {
  return kind === "firewall" || kind === "sshKey" ? 50 : 80;
}
/** Sightings looked at per mutation of the prune (each at most one delete). */
const PRUNE_BATCH = 200;
// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

/** A listed resource, whatever its kind, as the decision needs it. */
const vListed = v.object({
  providerId: v.string(),
  carrier: v.union(
    v.null(),
    v.object({ fleetId: v.string(), token: v.string() }),
  ),
  /** The provider's creation time, where it gives one. */
  createdAt: v.optional(v.number()),
  location: v.optional(v.string()),
  ip: v.optional(v.string()),
  state: v.string(),
  /** A reserved IP: attached to a server. */
  attached: v.optional(v.boolean()),
  /** A reserved IP: the provider id of the server it is attached to. */
  serverId: v.optional(v.string()),
});
type Listed = Infer<typeof vListed>;

type Lister = (actx: AdapterContext, f: ListFilter) => Promise<Page<Listed>>;

function listed(
  r: {
    providerId: string;
    carrier: Carrier | null;
    createdAt?: number;
    location?: string;
  },
  more: { ip?: string; state: string; attached?: boolean; serverId?: string },
): Listed {
  return defined({
    providerId: r.providerId,
    carrier:
      r.carrier === null
        ? null
        : { fleetId: r.carrier.fleetId, token: r.carrier.token },
    createdAt: r.createdAt,
    location: r.location,
    ...more,
  });
}

/** The kind's listing, or `null` where the adapter has none (a kind the provider lacks). */
function listerOf(adapter: FleetAdapter, kind: ResourceKind): Lister | null {
  const page = async <T>(
    p: Promise<Page<T>>,
    map: (r: T) => Listed,
  ): Promise<Page<Listed>> => {
    const { items, cursor } = await p;
    return defined({ items: items.map(map), cursor });
  };
  switch (kind) {
    case "server":
      return (actx, f) =>
        page(adapter.servers.list(actx, f), (s) =>
          listed(s, { ip: s.ipv4, state: s.state }),
        );
    case "reservedIp": {
      const ips = adapter.reservedIps;
      if (!ips) return null;
      return (actx, f) =>
        page(ips.list(actx, f), (ip) =>
          listed(ip, {
            ip: ip.ip,
            state: ip.serverId === undefined ? "unattached" : "attached",
            attached: ip.serverId !== undefined,
            serverId: ip.serverId,
          }),
        );
    }
    case "firewall": {
      const fws = adapter.firewalls;
      if (!fws) return null;
      return (actx, f) =>
        page(fws.list(actx, f), (fw) => listed(fw, { state: "present" }));
    }
    case "sshKey": {
      const keys = adapter.sshKeys;
      if (!keys) return null;
      return (actx, f) =>
        page(keys.list(actx, f), (k) => listed(k, { state: "present" }));
    }
    case "image": {
      const images = adapter.images;
      if (!images) return null;
      return (actx, f) =>
        page(images.list(actx, f), (i) => listed(i, { state: i.state }));
    }
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

const vRunJob = { runId: v.id("sweepRuns"), configHash: v.string() };
type RunJob = { runId: Id<"sweepRuns">; configHash: string };

/**
 * A page job also names the page it reads (`pageKey`): a job whose page
 * the run has moved past (a retry after `advance` committed) does nothing.
 */
const vPageJob = { ...vRunJob, key: v.string() };
type PageJob = RunJob & { key: string };

type EnqueueCtx = MutationCtx | ActionCtx;

/** The run's next page: a read its provider's pool retries. */
async function enqueuePage(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: PageJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.sweep.page, job, {
    retry: RETRY_BEHAVIOR.read,
    onComplete: internal.sweep.pageDone,
    context: job,
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

const vRemoveJob = {
  ...vRunJob,
  providerId: v.string(),
  location: v.optional(v.string()),
  /** The carrier's token, for the register's re-check before the delete. */
  token: v.optional(v.string()),
  rowId: v.optional(v.id("resources")),
  /** Why it is an orphan, for its finding. */
  reason: v.string(),
};
const vRemove = v.object(vRemoveJob);
type RemoveJob = Infer<typeof vRemove>;

/** An orphan's delete: retried as a row's delete is. */
async function enqueueRemove(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: RemoveJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.sweep.remove, job, {
    retry: RETRY_BEHAVIOR.delete,
    onComplete: internal.sweep.removeDone,
    context: job,
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

const holderOfRun = (run: Run): SlotHolder => ({
  _id: run._id,
  account: run.account,
  provider: run.provider,
});

// ---------------------------------------------------------------------------
// Start and report
// ---------------------------------------------------------------------------

/**
 * Starts one run per declared account and kind its provider has, rows or
 * none, under `config` (the deployment's own: its fleet id decides what is
 * ours, its `sweep` the grace and dry run); returns the runs' ids.
 */
export const start = mutation({
  args: { config: vFleetConfig },
  returns: v.array(v.string()),
  handler: async (ctx, { config }) => {
    assertFleetId(config.fleetId);
    await recordConfig(ctx, config);
    const now = Date.now();
    const dryRun = config.sweep?.dryRun === true;
    const ids: string[] = [];
    for (const account of config.accounts) {
      const adapter = adapterFor(account.provider);
      const locations = await listLocations(ctx, config, account);
      for (const kind of KINDS) {
        if (listerOf(adapter, kind) === null) continue;
        const runId = await ctx.db.insert("sweepRuns", {
          account: account.id,
          provider: account.provider,
          kind,
          dryRun,
          startedAt: now,
          deleted: 0,
          wouldDelete: 0,
          reported: 0,
          ...(locations === null ? {} : { locations, at: 0 }),
        });
        ids.push(runId);
        if (locations?.length === 0) {
          // No region, filter or row names a location: nothing to list.
          await ctx.db.patch(runId, {
            finishedAt: now,
            incomplete:
              "no declared region, catalog filter or row names a location to list",
          });
        } else {
          await enqueuePage(ctx, account.provider, {
            runId,
            configHash: config.hash,
            key: pageKey({}),
          });
        }
      }
    }
    return ids;
  },
});

/** A run and its first `MAX_REPORT_FINDINGS` findings; `null` for no such run. */
export const report = query({
  args: { runId: v.string() },
  returns: v.union(v.null(), vSweepReport),
  handler: async (ctx, { runId }): Promise<SweepReport | null> => {
    const id = ctx.db.normalizeId("sweepRuns", runId);
    const run = id === null ? null : await ctx.db.get(id);
    if (run === null) return null;
    const found = await ctx.db
      .query("sweepFindings")
      .withIndex("by_run", (q) => q.eq("runId", run._id))
      .take(MAX_REPORT_FINDINGS + 1);
    return defined({
      runId: run._id,
      account: run.account,
      kind: run.kind,
      dryRun: run.dryRun,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      deleted: run.deleted,
      wouldDelete: run.wouldDelete,
      reported: run.reported,
      incomplete: run.incomplete,
      failure: run.failure,
      notConfigured: run.notConfigured,
      findings: found.slice(0, MAX_REPORT_FINDINGS).map((f) =>
        defined({
          providerId: f.providerId,
          location: f.location,
          id: f.id,
          action: f.action,
          reason: f.reason,
          at: f.at,
        }),
      ),
      more: found.length > MAX_REPORT_FINDINGS,
    });
  },
});

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

/** A run and the config its job carries, for the pool's actions. */
export const loadRun = internalQuery({
  args: vRunJob,
  handler: async (ctx, { runId, configHash }) => {
    const run = await ctx.db.get(runId);
    const config = await configByHash(ctx, configHash);
    if (run === null || config === null) return null;
    return { run, config };
  },
});

/**
 * Reads one page of the run's listing (in its current location, where the
 * provider lists per location) with the account's `list` credentials,
 * holding one of the account's slots; the page is decided in batches, then
 * the run moves on (`advance`). A job for a page the run has moved past
 * does nothing; a refusal, or a run that can't go on (its config gone, a
 * kind with no listing), stops the run (`failure`). An account with no
 * credentials ends the run through `notConfigured`.
 */
export const page = internalAction({
  args: vPageJob,
  returns: v.null(),
  handler: async (ctx, { key, ...job }) => {
    const stopRun = (reason: string) =>
      ctx.runMutation(internal.sweep.fail, { ...job, key, reason });
    const loaded = await ctx.runQuery(internal.sweep.loadRun, job);
    if (loaded === null) {
      await stopRun("the run or the config it was started under is gone");
      return null;
    }
    const { run, config } = loaded;
    if (run.finishedAt !== undefined || pageKey(run) !== key) return null;
    const list = listerOf(adapterFor(run.provider), run.kind);
    if (list === null) {
      await stopRun(`this provider's adapter lists no ${run.kind}`);
      return null;
    }
    const location = run.locations?.[run.at ?? 0];
    await runOwned(
      ctx,
      config,
      holderOfRun(run),
      {
        purpose: "list",
        op: "read",
        requeue: (runAfter) =>
          enqueuePage(ctx, run.provider, { ...job, key }, runAfter),
        onFailure: stopRun,
        onNotConfigured: () =>
          ctx.runMutation(internal.sweep.notConfigured, { ...job, key }),
      },
      async (actx) => {
        const got = await list(actx, defined({ location, cursor: run.cursor }));
        // A retry lists the page again; what was decided is skipped. Each
        // `decide` takes what fits its write budget; the rest goes on to
        // the next. None taken: the run has moved on.
        for (let rest = got.items; rest.length > 0; ) {
          const taken = await ctx.runMutation(internal.sweep.decide, {
            ...job,
            key,
            items: rest.slice(0, DECIDE_BATCH),
            ...(location === undefined ? {} : { location }),
          });
          if (taken === 0) break;
          rest = rest.slice(taken);
        }
        await ctx.runMutation(
          internal.sweep.advance,
          defined({ ...job, key, cursor: got.cursor }),
        );
      },
    );
    return null;
  },
});

/**
 * The pool's verdict on a page: retries that ran out (or a cancel) stop
 * the run, unless it has moved past the job's page (another copy of the
 * job advanced it).
 */
export const pageDone = internalMutation({
  args: vOnCompleteArgs(v.object(vPageJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const run = await ctx.db.get(context.runId);
    if (run === null || run.finishedAt !== undefined) return null;
    if (pageKey(run) !== context.key) return null;
    await stop(
      ctx,
      run,
      result.kind === "failed"
        ? `the listing ran out of retries: ${result.error}`.slice(0, 1000)
        : "the listing was canceled",
    );
    return null;
  },
});

/**
 * The listing was refused, or can't go on (scrubbed reason): the run
 * stops. A job for a page the run has moved past does nothing.
 */
export const fail = internalMutation({
  args: { ...vPageJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { runId, key, reason }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    if (pageKey(run) !== key) return null;
    await stop(ctx, run, reason);
    return null;
  },
});

/**
 * The run's account has no credentials (its handle answered `null`), so
 * nothing can be listed. With no row of the run's kind there that may
 * still exist (a live row, or an ended one whose resource a sweep still
 * listed, `presentAt`), the run ends quietly; with some, it stops with a
 * failure naming the account and how many (up to `MAX_BATCH`). Either way
 * the run is marked `notConfigured`. A job for a page the run has moved
 * past does nothing.
 */
export const notConfigured = internalMutation({
  args: vPageJob,
  returns: v.null(),
  handler: async (ctx, { runId, key }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    if (pageKey(run) !== key) return null;
    let held = 0;
    for (const status of LIVE) {
      if (held >= MAX_BATCH) break;
      const rows = await ctx.db
        .query("resources")
        .withIndex("by_account_kind_status", (q) =>
          q
            .eq("account", run.account)
            .eq("kind", run.kind)
            .eq("status", status),
        )
        .take(MAX_BATCH - held);
      held += rows.length;
    }
    if (held < MAX_BATCH) {
      const listed = await ctx.db
        .query("resources")
        .withIndex("by_present", (q) =>
          q.eq("account", run.account).eq("kind", run.kind).gte("presentAt", 0),
        )
        .take(MAX_BATCH);
      // A live row is counted above already.
      held = Math.min(
        MAX_BATCH,
        held + listed.filter((r) => !isLive(r)).length,
      );
    }
    // A run that had listed a page already stops partway: its listing is
    // incomplete, and missing rows aren't looked for.
    const ended = {
      notConfigured: true as const,
      ...(run.cursor !== undefined || (run.at ?? 0) > 0
        ? {
            incomplete:
              "the account had no credentials before the listing finished",
          }
        : {}),
    };
    if (held === 0) {
      await ctx.db.patch(run._id, {
        finishedAt: Date.now(),
        cursor: undefined,
        ...ended,
      });
      return null;
    }
    const count = held >= MAX_BATCH ? `${MAX_BATCH} or more` : `${held}`;
    await stop(
      ctx,
      run,
      `NOT_CONFIGURED: account ${run.account} has no credentials on this deployment, but the register holds ${count} ${run.kind} row${held === 1 ? "" : "s"} there that may still exist`,
      ended,
    );
    return null;
  },
});

async function stop(
  ctx: MutationCtx,
  run: Run,
  reason: string,
  extra: Partial<Run> = {},
) {
  console.warn(
    `[convex-fleet] the sweep of ${run.account} ${run.kind} stopped: ${reason}`,
  );
  await ctx.db.patch(run._id, {
    finishedAt: Date.now(),
    cursor: undefined,
    failure: reason,
    ...extra,
  });
}

/**
 * After a page: the next page (or the next location), until the listing is
 * done; then the missing pass. A repeated cursor or `MAX_PAGES` pages in
 * one location cut the listing there, with a warning, and the run is
 * `incomplete`: live rows are then not marked missing, since their
 * resources may only be beyond the cut. A second call for a page the run
 * has moved past does nothing.
 */
export const advance = internalMutation({
  args: { ...vPageJob, cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { runId, configHash, key, cursor }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    if (pageKey(run) !== key) return null;
    const job = { runId, configHash };
    const next = nextListingStep(run, cursor, {
      what: `the sweep of ${run.account} ${run.kind}`,
    });
    await ctx.db.patch(runId, next.patch);
    if (next.step !== "done") {
      await enqueuePage(ctx, run.provider, { ...job, key: next.key });
      return null;
    }
    // The listing is done: no page key matches any more.
    const { incomplete } = next;
    if (incomplete !== undefined) {
      await ctx.db.patch(runId, { finishedAt: Date.now() });
      return null;
    }
    await ctx.scheduler.runAfter(0, internal.sweep.missing, {
      ...job,
      status: "created",
      cursor: null,
    });
    return null;
  },
});

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

type Counts = {
  deleted: number;
  wouldDelete: number;
  reported: number;
  /** Removes queued (the run's `pending`). */
  pending: number;
};

type Env = {
  run: Run;
  config: FleetConfig;
  configHash: string;
  caps: Capabilities;
  grace: number;
  now: number;
  /** Where the page was listed, for resources that don't say. */
  location: string | undefined;
  counts: Counts;
};

/**
 * Decides a batch of a page (see the module's comment): nothing for a page
 * the run has moved past (0 taken), and each resource once per page, so a
 * retried page decides only what it hadn't. Returns how many of `items`
 * it took, as many as fit one mutation's writes (`decideWithin`).
 */
export const decide = internalMutation({
  args: {
    ...vPageJob,
    items: v.array(vListed),
    location: v.optional(v.string()),
  },
  returns: v.number(),
  handler: async (ctx, { runId, configHash, key, items, location }) => {
    const run = await ctx.db.get(runId);
    const config = await configByHash(ctx, configHash);
    if (run === null || config === null || run.finishedAt !== undefined) {
      return 0;
    }
    if (pageKey(run) !== key) return 0;
    const env: Env = {
      run,
      config,
      configHash,
      caps: adapterFor(run.provider).capabilities,
      grace: graceMs(config),
      now: Date.now(),
      location,
      counts: { deleted: 0, wouldDelete: 0, reported: 0, pending: 0 },
    };
    const { taken, decidedIds } = await decideWithin(
      ctx,
      run.decidedIds,
      items,
      (budgeted, item) => decideOne(budgeted, env, item),
    );
    const { counts } = env;
    await ctx.db.patch(runId, {
      decidedIds,
      deleted: run.deleted + counts.deleted,
      wouldDelete: run.wouldDelete + counts.wouldDelete,
      reported: run.reported + counts.reported,
      ...(counts.pending > 0
        ? { pending: (run.pending ?? 0) + counts.pending }
        : {}),
    });
    return taken;
  },
});

export const isLive = (row: Row) =>
  (LIVE as readonly string[]).includes(row.status);

/**
 * Every row that may register a listed resource: the row its carrier's
 * token names, in any account and kind (tokens are unique), and the rows
 * registering its provider id in any declared account of the run's
 * provider (two account ids can reach one provider project). Adoption
 * reads the same rows before it writes one.
 */
export async function matchedRows(
  ctx: Pick<QueryCtx, "db">,
  run: Pick<Run, "account" | "provider" | "kind">,
  config: Pick<FleetConfig, "accounts">,
  providerId: string,
  token: string | undefined,
): Promise<{ rows: Row[]; tokenRow: Row | null }> {
  const tokenRow =
    token === undefined
      ? null
      : await ctx.db
          .query("resources")
          .withIndex("by_token", (q) => q.eq("token", token))
          .first();
  const accounts = new Set([
    run.account,
    ...config.accounts
      .filter((a) => a.provider === run.provider)
      .map((a) => a.id),
  ]);
  const rows = tokenRow === null ? [] : [tokenRow];
  for (const account of accounts) {
    const byId = await ctx.db
      .query("resources")
      .withIndex("by_provider_id", (q) =>
        q
          .eq("account", account)
          .eq("kind", run.kind)
          .eq("providerId", providerId),
      )
      .order("desc")
      .take(10);
    for (const row of byId) {
      if (!rows.some((r) => r._id === row._id)) rows.push(row);
    }
  }
  return { rows, tokenRow };
}

/** A row whose resource is looked up by its token: `unknown`, or `booted` before its provider id was known. */
const unresolved = (row: Row) =>
  row.status === "unknown" ||
  (row.status === "booted" && row.providerId === undefined);

/** Whether a row is in the run's own account and kind. */
const home = (run: Run, row: Row) =>
  row.account === run.account && row.kind === run.kind;

/**
 * Whether a live server row in the run's account registers the server a
 * listed reserved IP is attached to (`serverId`, its provider id).
 */
async function heldServer(
  ctx: Pick<QueryCtx, "db">,
  run: Run,
  serverId: string | undefined,
): Promise<boolean> {
  if (run.kind !== "reservedIp" || serverId === undefined) return false;
  const rows = await ctx.db
    .query("resources")
    .withIndex("by_provider_id", (q) =>
      q
        .eq("account", run.account)
        .eq("kind", "server")
        .eq("providerId", serverId),
    )
    .order("desc")
    .take(10);
  return rows.some(isLive);
}

async function decideOne(
  ctx: MutationCtx,
  env: Env,
  item: Listed,
): Promise<void> {
  const { run, config, now } = env;
  if (item.createdAt === undefined) await touchSighting(ctx, run, item, now);
  const matched = await matchedRows(
    ctx,
    run,
    config,
    item.providerId,
    item.carrier?.token,
  );
  let { rows } = matched;
  const tokenRow = matched.tokenRow;

  // Found by its token: recorded as reconciliation would record it, for
  // this deployment's own rows only, and never into a delete on a dry run.
  if (
    tokenRow !== null &&
    home(run, tokenRow) &&
    unresolved(tokenRow) &&
    item.carrier?.fleetId === tokenRow.fleetId
  ) {
    if (tokenRow.fleetId !== config.fleetId) {
      await reportIt(
        ctx,
        { item, row: tokenRow, env },
        "otherFleet: its row is another fleet's (imported), so it is not recorded here",
      );
      return;
    }
    if (!(run.dryRun && !tokenRow.desired.present)) {
      await recordCreated(
        ctx,
        tokenRow,
        env.configHash,
        defined({
          providerId: item.providerId,
          ip: item.ip,
          state: item.state,
        }),
      );
      const after = await ctx.db.get(tokenRow._id);
      rows = rows.map((r) => (r._id === tokenRow._id && after ? after : r));
    }
  }

  // A live row registers it: the token's row, else one in this account.
  const live = rows.filter(isLive);
  const owner =
    live.find((r) => r._id === tokenRow?._id) ??
    live.find((r) => home(run, r)) ??
    live[0] ??
    null;
  for (const r of live) {
    if (r.providerId === item.providerId) await sawRow(ctx, r, item, now);
  }
  // A deleted or failed row whose resource is still listed: retention
  // keeps it while a sweep keeps listing it.
  for (const r of rows) {
    if (!isLive(r) && (r.presentAt !== now || r.absentSince !== undefined)) {
      await ctx.db.patch(r._id, { presentAt: now, absentSince: undefined });
    }
  }
  if (owner !== null) {
    const finding = { item, row: owner, env };
    if (
      owner.providerId !== undefined &&
      owner.providerId !== item.providerId
    ) {
      await reportIt(
        ctx,
        finding,
        `duplicate: it carries the token of row ${owner._id}, which registers ${owner.providerId}`,
      );
      return;
    }
    if (!home(run, owner)) {
      await reportIt(
        ctx,
        finding,
        `elsewhere: row ${owner._id} registers it in account ${owner.account}, which reaches the same provider scope`,
      );
      return;
    }
  }
  const expired =
    owner !== null &&
    (owner.status === "created" || owner.status === "booted") &&
    owner.expiresAt !== undefined &&
    owner.expiresAt <= now;
  if (owner !== null && !expired) return;
  // The provider is already deleting it (a delete that landed, AWS's
  // `shutting-down`): nothing to sweep, and no `sweepDeleted` to raise.
  if (item.state === "deleting") return;

  const row =
    owner ??
    (tokenRow !== null && home(run, tokenRow) ? tokenRow : null) ??
    rows.find((r) => home(run, r)) ??
    null;
  const finding = { item, row, env };
  if (env.caps.carriers[run.kind] === "none") {
    // Nothing on the resource says whose it is: never deleted here. An
    // attached IP with no row is some server's, not a leak.
    if (!expired && item.attached === true) return;
    await reportIt(
      ctx,
      finding,
      `carrierNone: a ${run.kind} here carries no fleet id, so the sweep never deletes one${expired ? " (its row's expiresAt has passed)" : ""}`,
    );
    return;
  }
  if (item.carrier === null) {
    // An unlabelled IP attached to a server this account's register holds
    // is that server's, not a leak (Hetzner lists the primary IPs a server
    // gets at create with its reserved IPs, unlabelled).
    if (!expired && (await heldServer(ctx, run, item.serverId))) return;
    await reportIt(ctx, finding, "unlabelled: it carries no fleet id");
    return;
  }
  if (item.carrier.fleetId !== config.fleetId) {
    await reportIt(ctx, finding, "otherFleet: it carries another fleet's id");
    return;
  }
  // Any row that registers it, whatever its status.
  const guarded = rows.find((r) => r.protected);
  if (guarded !== undefined) {
    await reportIt(
      ctx,
      { item, row: guarded, env },
      `protected: row ${guarded._id} is protected (${guarded.status}${expired ? ", expiresAt passed" : ""})`,
    );
    return;
  }
  const born = item.createdAt ?? (await firstSeen(ctx, run, item, now));
  // Written to fail closed: a creation time that isn't a number (`NaN`)
  // counts as young, never as old enough to delete.
  if (!(now - born >= env.grace)) return;

  // Releasing an attached IP would take the address from a server: a
  // registered holder is named (`held`), any other server is `attached`.
  const holder =
    expired && row?.kind === "reservedIp" ? await holderOf(ctx, row._id) : null;
  if (holder !== null) {
    await reportIt(
      ctx,
      finding,
      `held: its expiresAt has passed, but server ${holder._id} holds it`,
    );
    return;
  }
  if (item.attached === true) {
    await reportIt(
      ctx,
      finding,
      `attached: ${expired ? "its row's expiresAt has passed" : "no live row registers it"}, but it is attached to a server; not deleted`,
    );
    return;
  }

  // An image whose row failed only because its token wasn't found in time
  // (a slow snapshot listed hours later) may be one the app still wants.
  if (!expired && row !== null && row.kind === "image" && failedByMiss(row)) {
    await reportIt(
      ctx,
      finding,
      `late: its row ${row._id} failed because the provider didn't list it in time, not because it refused it; not deleted`,
    );
    return;
  }

  if (expired && row !== null) {
    if (run.dryRun) {
      await wouldDelete(
        ctx,
        finding,
        "expired: its row's expiresAt has passed",
      );
      return;
    }
    // The row's own delete: its fleet id is checked again before the call,
    // and whether it lands is the row's to say (its status events).
    await startDelete(ctx, row, config);
    await reportIt(
      ctx,
      finding,
      "expired: its row's delete started (its expiresAt has passed)",
    );
    return;
  }

  const reason =
    row === null
      ? "orphan: no row registers it"
      : `orphan: its row is ${row.status}`;
  if (run.dryRun) {
    await wouldDelete(ctx, finding, reason);
    return;
  }
  // Recorded once the delete lands (`removed`); the run counts it pending
  // until its job completes (`removeDone`).
  env.counts.pending++;
  await enqueueRemove(
    ctx,
    run.provider,
    defined({
      runId: run._id,
      configHash: env.configHash,
      providerId: item.providerId,
      location: item.location ?? env.location,
      token: item.carrier.token,
      rowId: row?._id,
      reason,
    }),
  );
}

/**
 * A live row whose resource was listed: seen now (the missing pass skips a
 * row seen since its run started, whichever run saw it), and a resource
 * it had marked missing is back.
 */
async function sawRow(
  ctx: MutationCtx,
  row: Row,
  item: Listed,
  now: number,
): Promise<void> {
  await ctx.db.patch(row._id, {
    sweptAt: now,
    ...(row.observed?.missing === true
      ? { observed: { state: item.state, at: now } }
      : {}),
  });
}

const sightingOf = (ctx: Pick<QueryCtx, "db">, run: Run, providerId: string) =>
  ctx.db
    .query("sightings")
    .withIndex("by_provider_id", (q) =>
      q
        .eq("account", run.account)
        .eq("kind", run.kind)
        .eq("providerId", providerId),
    )
    .first();

/** A resource with no creation time was listed again: its sighting stays. */
async function touchSighting(
  ctx: MutationCtx,
  run: Run,
  item: Listed,
  now: number,
): Promise<void> {
  const seen = await sightingOf(ctx, run, item.providerId);
  if (seen !== null && seen.lastSeen < now) {
    await ctx.db.patch(seen._id, { lastSeen: now });
  }
}

/** When the sweep first saw a resource the provider gives no creation time for. */
async function firstSeen(
  ctx: MutationCtx,
  run: Run,
  item: Listed,
  now: number,
): Promise<number> {
  const seen = await sightingOf(ctx, run, item.providerId);
  if (seen !== null) return seen.firstSeen;
  await ctx.db.insert("sightings", {
    account: run.account,
    kind: run.kind,
    providerId: item.providerId,
    firstSeen: now,
    lastSeen: now,
  });
  return now;
}

type Finding = { item: Listed; row: Row | null; env: Env };

async function record(
  ctx: MutationCtx,
  { item, row, env }: Finding,
  action: "deleted" | "wouldDelete" | "reported",
  reason: string,
): Promise<void> {
  await ctx.db.insert(
    "sweepFindings",
    defined({
      runId: env.run._id,
      account: env.run.account,
      kind: env.run.kind,
      providerId: item.providerId,
      location: item.location ?? env.location,
      id: row?._id,
      reason,
      action,
      at: env.now,
    }),
  );
}

async function reportIt(
  ctx: MutationCtx,
  finding: Finding,
  reason: string,
): Promise<void> {
  const { item, row, env } = finding;
  await record(ctx, finding, "reported", reason);
  env.counts.reported++;
  await emit(
    ctx,
    env.config,
    defined({
      type: "sweepReported" as const,
      account: env.run.account,
      kind: env.run.kind,
      providerId: item.providerId,
      runId: env.run._id,
      reason,
      id: row?._id,
    }),
  );
}

/** Dry run: a delete recorded as `wouldDelete` and raised as `sweepReported`. */
async function wouldDelete(
  ctx: MutationCtx,
  finding: Finding,
  reason: string,
): Promise<void> {
  const { item, row, env } = finding;
  await record(ctx, finding, "wouldDelete", reason);
  env.counts.wouldDelete++;
  await emit(
    ctx,
    env.config,
    defined({
      type: "sweepReported" as const,
      account: env.run.account,
      kind: env.run.kind,
      providerId: item.providerId,
      runId: env.run._id,
      reason: `dryRun: would delete (${reason})`,
      id: row?._id,
    }),
  );
}

// ---------------------------------------------------------------------------
// Deleting an orphan
// ---------------------------------------------------------------------------

/**
 * Why an orphan's delete must not go ahead now, or `null`: the register is
 * read again right before the provider call, since the job may have
 * waited (a lease, a busy provider) since the decision. A row that
 * registers it now (live), or protects or adopted it, in any declared
 * account of the provider, stops it; so does a dry run.
 */
export const blocker = internalQuery({
  args: {
    ...vRunJob,
    providerId: v.string(),
    token: v.optional(v.string()),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { runId, configHash, providerId, token }) => {
    const run = await ctx.db.get(runId);
    const config = await configByHash(ctx, configHash);
    if (run === null || config === null) return "the run or its config is gone";
    if (run.dryRun) return "the run is a dry run";
    const { rows } = await matchedRows(ctx, run, config, providerId, token);
    const live = rows.find(isLive);
    if (live !== undefined) {
      return `registered: row ${live._id} registers it now (${live.status})`;
    }
    const kept = rows.find((r) => r.protected || r.adopted);
    if (kept !== undefined) {
      return `protected: row ${kept._id} is ${kept.protected ? "protected" : "adopted"} now`;
    }
    return null;
  },
});

/**
 * Deletes an orphan (no row, or a `deleted` or `failed` one) only if it is
 * still unregistered (`blocker`, read right before the call) and provably
 * this deployment's: `deleteOwned` reads it again and checks its carrier
 * against the job's config's fleet id, right before the delete. Gone
 * already is nothing; a refusal is reported; a busy, throttled or failing
 * provider is retried by the pool.
 */
export const remove = internalAction({
  args: vRemoveJob,
  returns: v.union(v.null(), v.literal("requeued")),
  handler: async (ctx, job): Promise<null | "requeued"> => {
    const loaded = await ctx.runQuery(internal.sweep.loadRun, {
      runId: job.runId,
      configHash: job.configHash,
    });
    if (loaded === null) return null;
    const { run, config } = loaded;
    const adapter = adapterFor(run.provider);
    const refuse = (refusal: string) =>
      ctx.runMutation(internal.sweep.removeRefused, { ...job, refusal });
    await runOwned(
      ctx,
      config,
      holderOfRun(run),
      {
        purpose: "delete",
        op: "delete",
        // The requeued job is counted pending as it is queued, in the same
        // transaction; this one's completion is counted off as any other's,
        // even if it throws after the requeue and is retried.
        requeue: (runAfter) =>
          ctx.runMutation(internal.sweep.requeueRemove, { job, runAfter }),
        onFailure: refuse,
      },
      async (actx) => {
        const blocked = await ctx.runQuery(
          internal.sweep.blocker,
          defined({
            runId: job.runId,
            configHash: job.configHash,
            providerId: job.providerId,
            token: job.token,
          }),
        );
        if (blocked !== null) {
          await refuse(blocked);
          return;
        }
        const outcome = await deleteOwned(
          adapter,
          run.kind,
          actx,
          defined({
            id: job.providerId,
            location: job.location,
            fleetId: config.fleetId,
          }),
        );
        if (outcome === "deleted") {
          await ctx.runMutation(internal.sweep.removed, job);
        }
      },
    );
    return null;
  },
});

/**
 * An orphan's delete queued again as a new job (a lease or a provider's
 * Retry-After): the run counts it pending, in the transaction that queues
 * it, so each queued remove is counted once and counted off once
 * (`removeDone`), whatever the job that queued it does next.
 */
export const requeueRemove = internalMutation({
  args: { job: vRemove, runAfter: v.number() },
  returns: v.null(),
  handler: async (ctx, { job, runAfter }) => {
    const run = await ctx.db.get(job.runId);
    // A job whose run is gone would do nothing (`loadRun`).
    if (run === null) return null;
    await ctx.db.patch(run._id, { pending: (run.pending ?? 0) + 1 });
    await enqueueRemove(ctx, run.provider, job, runAfter);
    return null;
  },
});

/** An orphan deleted: its finding, the run's count, `sweepDeleted`; its sighting goes. */
export const removed = internalMutation({
  args: vRemoveJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const run = await ctx.db.get(job.runId);
    if (run === null) return null;
    const now = Date.now();
    await ctx.db.insert(
      "sweepFindings",
      defined({
        runId: run._id,
        account: run.account,
        kind: run.kind,
        providerId: job.providerId,
        location: job.location,
        id: job.rowId,
        reason: job.reason,
        action: "deleted" as const,
        at: now,
      }),
    );
    await ctx.db.patch(run._id, { deleted: run.deleted + 1 });
    const seen = await sightingOf(ctx, run, job.providerId);
    if (seen !== null) await ctx.db.delete(seen._id);
    // Its row no longer has a resource the sweep sees.
    const row = job.rowId === undefined ? null : await ctx.db.get(job.rowId);
    if (row !== null && row.presentAt !== undefined) {
      await ctx.db.patch(row._id, {
        presentAt: undefined,
        absentSince: undefined,
      });
    }
    await emit(
      ctx,
      await configByHash(ctx, job.configHash),
      defined({
        type: "sweepDeleted" as const,
        account: run.account,
        kind: run.kind,
        providerId: job.providerId,
        runId: run._id,
        id: job.rowId,
      }),
    );
    return null;
  },
});

/** An orphan's delete refused (scrubbed reason): reported instead. */
export const removeRefused = internalMutation({
  args: { ...vRemoveJob, refusal: v.string() },
  returns: v.null(),
  handler: async (ctx, { refusal, ...job }) => {
    await refused(ctx, job, refusal);
    return null;
  },
});

/**
 * The pool's verdict on an orphan's delete: the run has one remove fewer
 * pending, and retries that ran out are reported. A requeue counted its
 * new job pending when it queued it (`requeueRemove`); a job that returned
 * `"requeued"` was queued by an earlier version, which left its new job
 * this one's count instead. Only that success path is covered: a remove
 * that requeued under 0.3.0 and then threw, retried under 0.3.1, is still
 * counted off twice, once, at the deploy.
 */
export const removeDone = internalMutation({
  args: vOnCompleteArgs(vRemove),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    const requeued =
      result.kind === "success" && result.returnValue === "requeued";
    const run = requeued ? null : await ctx.db.get(context.runId);
    if (run !== null && (run.pending ?? 0) > 0) {
      await ctx.db.patch(run._id, { pending: (run.pending ?? 0) - 1 });
    }
    if (result.kind === "success") return null;
    await refused(
      ctx,
      context,
      result.kind === "failed"
        ? `the delete ran out of retries: ${result.error}`.slice(0, 1000)
        : "the delete was canceled",
    );
    return null;
  },
});

async function refused(
  ctx: MutationCtx,
  job: RemoveJob,
  why: string,
): Promise<void> {
  const run = await ctx.db.get(job.runId);
  if (run === null) return;
  const reason = `refused: ${why}`;
  await ctx.db.insert(
    "sweepFindings",
    defined({
      runId: run._id,
      account: run.account,
      kind: run.kind,
      providerId: job.providerId,
      location: job.location,
      id: job.rowId,
      reason,
      action: "reported" as const,
      at: Date.now(),
    }),
  );
  await ctx.db.patch(run._id, { reported: run.reported + 1 });
  await emit(
    ctx,
    await configByHash(ctx, job.configHash),
    defined({
      type: "sweepReported" as const,
      account: run.account,
      kind: run.kind,
      providerId: job.providerId,
      runId: run._id,
      reason,
      id: job.rowId,
    }),
  );
}

// ---------------------------------------------------------------------------
// After a complete listing: live rows whose resource is missing, and
// sightings of resources no longer listed
// ---------------------------------------------------------------------------

/**
 * Each `created` and `booted` row of the run's account and kind that no
 * listing has seen since the run started (this run, or one overlapping
 * it) is marked `observed.missing` and reported, `MISSING_BATCH` rows a
 * step. A row made within `CONSISTENCY_WINDOW_MS` of the run's start is
 * skipped: the provider may not list it yet. Then `unlisted`.
 */
export const missing = internalMutation({
  args: {
    ...vRunJob,
    status: v.union(v.literal("created"), v.literal("booted")),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, { runId, configHash, status, cursor }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    const config = await configByHash(ctx, configHash);
    const now = Date.now();
    const page = await ctx.db
      .query("resources")
      .withIndex("by_account_kind_status", (q) =>
        q.eq("account", run.account).eq("kind", run.kind).eq("status", status),
      )
      .paginate({ numItems: missingBatch(run.kind), cursor });
    let reported = 0;
    for (const row of page.page) {
      if (row.providerId === undefined) continue;
      if (row.sweptAt !== undefined && row.sweptAt >= run.startedAt) continue;
      if (
        (row.madeAt ?? row.createdAt) + CONSISTENCY_WINDOW_MS >
        run.startedAt
      ) {
        continue;
      }
      const reason = "missing: the provider no longer lists it";
      await ctx.db.patch(row._id, {
        observed: missingNow(row.observed, now),
      });
      await ctx.db.insert(
        "sweepFindings",
        defined({
          runId,
          account: run.account,
          kind: run.kind,
          providerId: row.providerId,
          location: row.location,
          id: row._id,
          reason,
          action: "reported" as const,
          at: now,
        }),
      );
      await emit(ctx, config, {
        type: "sweepReported",
        account: run.account,
        kind: run.kind,
        providerId: row.providerId,
        runId,
        reason,
        id: row._id,
      });
      // A declared firewall or key the next create would reuse: read it by
      // its id, and forget it if it is gone, so it is made again. Never on a
      // dry run, which changes nothing.
      if (
        config !== null &&
        !run.dryRun &&
        (await reusedDeclared(row, config))
      ) {
        await enqueueConfirmMissing(ctx, row, configHash, reason);
      }
      reported++;
    }
    if (reported > 0) {
      await ctx.db.patch(runId, { reported: run.reported + reported });
    }
    const job = { runId, configHash };
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.sweep.missing, {
        ...job,
        status,
        cursor: page.continueCursor,
      });
    } else if (status === "created") {
      await ctx.scheduler.runAfter(0, internal.sweep.missing, {
        ...job,
        status: "booted",
        cursor: null,
      });
    } else {
      await ctx.scheduler.runAfter(0, internal.sweep.unlisted, job);
    }
    return null;
  },
});

/**
 * How long apart two complete listings must miss a resource before its
 * ended row's `presentAt` is cleared: one listing can briefly leave out a
 * resource that exists (a DigitalOcean listing lagged about 70 s live).
 */
export const ABSENT_CONFIRM_MS = 60 * 60_000;

/**
 * After a complete listing: each deleted or failed row of the run's
 * account and kind whose resource a sweep had listed (`presentAt`), but no
 * listing has since the run started. The first such listing only notes
 * the miss (`absentSince`, when it completed); one completing
 * `ABSENT_CONFIRM_MS` or more after that clears both, and retention may
 * purge the row. A listing
 * that has it again forgets the miss (`decideOne`). `PRUNE_BATCH` rows a
 * step; then `prune`.
 */
export const unlisted = internalMutation({
  args: { ...vRunJob, cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, { runId, configHash, cursor }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    const page = await ctx.db
      .query("resources")
      .withIndex("by_present", (q) =>
        q
          .eq("account", run.account)
          .eq("kind", run.kind)
          .gte("presentAt", 0)
          .lt("presentAt", run.startedAt),
      )
      .paginate({ numItems: PRUNE_BATCH, cursor: cursor ?? null });
    // When this listing completed: a run's start says nothing about when
    // its listing (which may have retried for a long while) last looked.
    const listedAt = Date.now();
    for (const row of page.page) {
      if (row.absentSince === undefined) {
        await ctx.db.patch(row._id, { absentSince: listedAt });
      } else if (listedAt - row.absentSince >= ABSENT_CONFIRM_MS) {
        await ctx.db.patch(row._id, {
          presentAt: undefined,
          absentSince: undefined,
        });
      }
    }
    const job = { runId, configHash };
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.sweep.unlisted, {
        ...job,
        cursor: page.continueCursor,
      });
    } else {
      await ctx.scheduler.runAfter(0, internal.sweep.prune, {
        ...job,
        cursor: null,
      });
    }
    return null;
  },
});

/**
 * Drops the sightings of the run's account and kind that no listing has
 * touched since the run started (their resources are gone), `PRUNE_BATCH`
 * a step; then the run finishes.
 */
export const prune = internalMutation({
  args: { ...vRunJob, cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { runId, configHash, cursor }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    const page = await ctx.db
      .query("sightings")
      .withIndex("by_provider_id", (q) =>
        q.eq("account", run.account).eq("kind", run.kind),
      )
      .paginate({ numItems: PRUNE_BATCH, cursor });
    for (const seen of page.page) {
      if (seen.lastSeen < run.startedAt) await ctx.db.delete(seen._id);
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.sweep.prune, {
        runId,
        configHash,
        cursor: page.continueCursor,
      });
    } else {
      await ctx.db.patch(runId, { finishedAt: Date.now() });
    }
    return null;
  },
});
