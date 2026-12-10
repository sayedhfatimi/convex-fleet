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
import { assertFleetId, type Carrier } from "../shared/tokens.js";
import {
  type AccountDecl,
  type FleetConfig,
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
  poolFor,
  runOwned,
  type SlotHolder,
} from "./calls.js";
import { configByHash, graceMs, recordConfig } from "./config.js";
import { emit } from "./events.js";
import { holderOf, LIVE, recordCreated, startDelete } from "./resources.js";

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

/** Listed resources decided per mutation. */
const DECIDE_BATCH = 100;
/** Rows looked at per mutation of the missing pass. */
const MISSING_BATCH = 200;
/** Provider pages read per location before the listing is cut, with a warning. */
const MAX_PAGES = 200;
/** Locations with rows read per account before the list is cut, with a warning. */
const MAX_ROW_LOCATIONS = 500;

// ---------------------------------------------------------------------------
// Where to list
// ---------------------------------------------------------------------------

/**
 * Whether the provider lists per location (its API is regional, and a
 * listing names one): read from its declarations, never its name. A
 * provider that scopes firewalls or keys to a location has a regional API.
 */
export function listsPerLocation(caps: Capabilities): boolean {
  return caps.scope.firewall === "location" || caps.scope.sshKey === "location";
}

/**
 * The locations to list an account's resources in, sorted, where its
 * provider lists per location (`listsPerLocation`); `null` where one
 * listing covers the account. The union of: the account's candidates in
 * the declared regions, its catalog's `locations` filter, and every
 * location any of its rows has (one indexed read per location).
 */
export async function listLocations(
  ctx: Pick<QueryCtx, "db">,
  config: Pick<FleetConfig, "regions">,
  account: AccountDecl,
): Promise<string[] | null> {
  if (!listsPerLocation(adapterFor(account.provider).capabilities)) {
    return null;
  }
  const out = new Set<string>();
  for (const region of config.regions ?? []) {
    for (const c of region.candidates) {
      if (c.account === account.id) out.add(c.location);
    }
  }
  for (const location of account.catalog?.locations ?? []) out.add(location);
  let next = await ctx.db
    .query("resources")
    .withIndex("by_account_location", (q) =>
      q.eq("account", account.id).gte("location", ""),
    )
    .first();
  for (let n = 0; next?.location !== undefined; n++) {
    if (n >= MAX_ROW_LOCATIONS) {
      console.warn(
        `[convex-fleet] account ${account.id} has rows in more than ${MAX_ROW_LOCATIONS} locations; the sweep lists the first ${MAX_ROW_LOCATIONS}`,
      );
      break;
    }
    const after: string = next.location;
    out.add(after);
    next = await ctx.db
      .query("resources")
      .withIndex("by_account_location", (q) =>
        q.eq("account", account.id).gt("location", after),
      )
      .first();
  }
  return [...out].sort();
}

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
});
type Listed = Infer<typeof vListed>;

type Lister = (actx: AdapterContext, f: ListFilter) => Promise<Page<Listed>>;

/** Drops `undefined` fields (Convex args take none). */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, x]) => x !== undefined),
  ) as T;
}

function listed(
  r: {
    providerId: string;
    carrier: Carrier | null;
    createdAt?: number;
    location?: string;
  },
  more: { ip?: string; state: string; attached?: boolean },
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

type EnqueueCtx = MutationCtx | ActionCtx;

/** The run's next page: a read its provider's pool retries. */
async function enqueuePage(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: RunJob,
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
        const job = { runId, configHash: config.hash };
        if (locations?.length === 0) {
          // No region, filter or row names a location: nothing to list.
          await ctx.db.patch(runId, {
            finishedAt: now,
            incomplete:
              "no declared region, catalog filter or row names a location to list",
          });
        } else {
          await enqueuePage(ctx, account.provider, job);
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
 * the run moves on (`advance`). A refusal stops the run (`failure`).
 */
export const page = internalAction({
  args: vRunJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const loaded = await ctx.runQuery(internal.sweep.loadRun, job);
    if (loaded === null || loaded.run.finishedAt !== undefined) return null;
    const { run, config } = loaded;
    const list = listerOf(adapterFor(run.provider), run.kind);
    const location = run.locations?.[run.at ?? 0];
    if (list === null) return null;
    await runOwned(
      ctx,
      config,
      holderOfRun(run),
      {
        purpose: "list",
        op: "read",
        requeue: (runAfter) => enqueuePage(ctx, run.provider, job, runAfter),
        onFailure: (reason) =>
          ctx.runMutation(internal.sweep.fail, { ...job, reason }),
      },
      async (actx) => {
        const got = await list(actx, defined({ location, cursor: run.cursor }));
        for (let i = 0; i < got.items.length; i += DECIDE_BATCH) {
          await ctx.runMutation(internal.sweep.decide, {
            ...job,
            items: got.items.slice(i, i + DECIDE_BATCH),
            ...(location === undefined ? {} : { location }),
          });
        }
        await ctx.runMutation(
          internal.sweep.advance,
          defined({ ...job, cursor: got.cursor }),
        );
      },
    );
    return null;
  },
});

/** The pool's verdict on a page: retries that ran out (or a cancel) stop the run. */
export const pageDone = internalMutation({
  args: vOnCompleteArgs(v.object(vRunJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const run = await ctx.db.get(context.runId);
    if (run === null || run.finishedAt !== undefined) return null;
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

/** The listing was refused (scrubbed reason): the run stops. */
export const fail = internalMutation({
  args: { ...vRunJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { runId, reason }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    await stop(ctx, run, reason);
    return null;
  },
});

async function stop(ctx: MutationCtx, run: Run, reason: string) {
  console.warn(
    `[convex-fleet] the sweep of ${run.account} ${run.kind} stopped: ${reason}`,
  );
  await ctx.db.patch(run._id, {
    finishedAt: Date.now(),
    cursor: undefined,
    failure: reason,
  });
}

/**
 * After a page: the next page (or the next location), until the listing is
 * done; then the missing pass. A repeated cursor or `MAX_PAGES` pages in
 * one location cut the listing there, with a warning, and the run is
 * `incomplete`: live rows are then not marked missing, since their
 * resources may only be beyond the cut.
 */
export const advance = internalMutation({
  args: { ...vRunJob, cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { runId, configHash, cursor }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    const job = { runId, configHash };
    const pages = (run.pages ?? 0) + 1;
    const where = run.locations?.[run.at ?? 0];
    let cut: string | undefined;
    if (cursor !== undefined && cursor !== "") {
      if (cursor === run.cursor) {
        cut = "a page cursor repeated";
      } else if (pages >= MAX_PAGES) {
        cut = `hit the ${MAX_PAGES}-page cap with pages left`;
      } else {
        await ctx.db.patch(runId, { cursor, pages });
        await enqueuePage(ctx, run.provider, job);
        return null;
      }
      cut = where === undefined ? cut : `${cut} in ${where}`;
      console.warn(
        `[convex-fleet] the sweep of ${run.account} ${run.kind}: ${cut}; the listing may be incomplete`,
      );
    }
    const incomplete =
      run.incomplete === undefined || cut === undefined
        ? (run.incomplete ?? cut)
        : `${run.incomplete}; ${cut}`;
    const next = (run.at ?? 0) + 1;
    if (run.locations !== undefined && next < run.locations.length) {
      await ctx.db.patch(
        runId,
        defined({ at: next, cursor: undefined, pages: 0, incomplete }),
      );
      await enqueuePage(ctx, run.provider, job);
      return null;
    }
    await ctx.db.patch(runId, defined({ cursor: undefined, incomplete }));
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

type Counts = { deleted: number; wouldDelete: number; reported: number };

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

/** Decides one batch of a page (see the module's comment). */
export const decide = internalMutation({
  args: {
    ...vRunJob,
    items: v.array(vListed),
    location: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { runId, configHash, items, location }) => {
    const run = await ctx.db.get(runId);
    const config = await configByHash(ctx, configHash);
    if (run === null || config === null || run.finishedAt !== undefined) {
      return null;
    }
    const env: Env = {
      run,
      config,
      configHash,
      caps: adapterFor(run.provider).capabilities,
      grace: graceMs(config),
      now: Date.now(),
      location,
      counts: { deleted: 0, wouldDelete: 0, reported: 0 },
    };
    for (const item of items) await decideOne(ctx, env, item);
    const { counts } = env;
    if (counts.deleted + counts.wouldDelete + counts.reported > 0) {
      await ctx.db.patch(runId, {
        deleted: run.deleted + counts.deleted,
        wouldDelete: run.wouldDelete + counts.wouldDelete,
        reported: run.reported + counts.reported,
      });
    }
    return null;
  },
});

const isLive = (row: Row) => (LIVE as readonly string[]).includes(row.status);

/**
 * The row a listed resource belongs to: the one its carrier's token names
 * (in this account and kind), else one registering its provider id (an
 * adopted row, or a kind that carries no token). A live row wins.
 */
async function rowFor(
  ctx: MutationCtx,
  run: Run,
  item: Listed,
): Promise<Row | null> {
  const carrier = item.carrier;
  const byToken =
    carrier === null
      ? null
      : await ctx.db
          .query("resources")
          .withIndex("by_token", (q) => q.eq("token", carrier.token))
          .first();
  const tokenRow =
    byToken?.account === run.account && byToken.kind === run.kind
      ? byToken
      : null;
  if (tokenRow !== null && isLive(tokenRow)) return tokenRow;
  const byId = await ctx.db
    .query("resources")
    .withIndex("by_provider_id", (q) =>
      q
        .eq("account", run.account)
        .eq("kind", run.kind)
        .eq("providerId", item.providerId),
    )
    .order("desc")
    .take(10);
  return byId.find(isLive) ?? tokenRow ?? byId[0] ?? null;
}

/** A row whose resource is looked up by its token: `unknown`, or `booted` before its provider id was known. */
const unresolved = (row: Row) =>
  row.status === "unknown" ||
  (row.status === "booted" && row.providerId === undefined);

async function decideOne(
  ctx: MutationCtx,
  env: Env,
  item: Listed,
): Promise<void> {
  const { run, config, now } = env;
  let row = await rowFor(ctx, run, item);
  // Found by its token: recorded as reconciliation would record it.
  if (
    row !== null &&
    unresolved(row) &&
    item.carrier?.token === row.token &&
    item.carrier.fleetId === row.fleetId
  ) {
    await recordCreated(
      ctx,
      row,
      env.configHash,
      defined({ providerId: item.providerId, ip: item.ip, state: item.state }),
    );
    row = await ctx.db.get(row._id);
  }
  const live = row !== null && isLive(row);
  if (row !== null && live) await sawRow(ctx, run, row, item, now);
  const expired =
    row !== null &&
    (row.status === "created" || row.status === "booted") &&
    row.expiresAt !== undefined &&
    row.expiresAt <= now;
  if (live && !expired) return;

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
    await reportIt(ctx, finding, "unlabelled: it carries no fleet id");
    return;
  }
  if (item.carrier.fleetId !== config.fleetId) {
    await reportIt(ctx, finding, "otherFleet: it carries another fleet's id");
    return;
  }
  if (row?.protected === true) {
    await reportIt(
      ctx,
      finding,
      `protected: its row is protected${expired ? " (its expiresAt has passed)" : ` (and ${row.status})`}`,
    );
    return;
  }
  const born = item.createdAt ?? (await firstSeen(ctx, run, item, now));
  if (now - born < env.grace) return;

  if (expired && row !== null) {
    if (row.kind === "reservedIp") {
      const holder = await holderOf(ctx, row._id);
      if (holder !== null) {
        await reportIt(
          ctx,
          finding,
          `held: its expiresAt has passed, but server ${holder._id} holds it`,
        );
        return;
      }
    }
    const reason = "expired: its row's expiresAt has passed";
    if (run.dryRun) {
      await wouldDelete(ctx, finding, reason);
      return;
    }
    // The row's own delete: its fleet id is checked again before the call.
    await startDelete(ctx, row, config);
    await record(ctx, finding, "deleted", reason);
    env.counts.deleted++;
    await emit(ctx, config, {
      type: "sweepDeleted",
      account: run.account,
      kind: run.kind,
      providerId: item.providerId,
      runId: run._id,
      id: row._id,
    });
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
  // Recorded once the delete lands (`removed`).
  await enqueueRemove(
    ctx,
    run.provider,
    defined({
      runId: run._id,
      configHash: env.configHash,
      providerId: item.providerId,
      location: item.location ?? env.location,
      rowId: row?._id,
      reason,
    }),
  );
}

/**
 * A live row whose resource was listed: this run saw it (the missing pass
 * skips it), and a resource it had marked missing is back.
 */
async function sawRow(
  ctx: MutationCtx,
  run: Run,
  row: Row,
  item: Listed,
  now: number,
): Promise<void> {
  if (row.providerId === undefined) return;
  if (row.sweptBy === run._id && row.observed?.missing !== true) return;
  await ctx.db.patch(row._id, {
    sweptBy: run._id,
    ...(row.observed?.missing === true
      ? { observed: { state: item.state, at: now } }
      : {}),
  });
}

/** When the sweep first saw a resource the provider gives no creation time for. */
async function firstSeen(
  ctx: MutationCtx,
  run: Run,
  item: Listed,
  now: number,
): Promise<number> {
  const seen = await ctx.db
    .query("sightings")
    .withIndex("by_provider_id", (q) =>
      q
        .eq("account", run.account)
        .eq("kind", run.kind)
        .eq("providerId", item.providerId),
    )
    .first();
  if (seen !== null) return seen.firstSeen;
  await ctx.db.insert("sightings", {
    account: run.account,
    kind: run.kind,
    providerId: item.providerId,
    firstSeen: now,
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
 * Deletes an orphan (no row, or a `deleted` or `failed` one) only if it is
 * provably this deployment's: `deleteOwned` reads it again and checks its
 * carrier against the job's config's fleet id, right before the delete.
 * Gone already is nothing; a refusal is reported; a busy, throttled or
 * failing provider is retried by the pool.
 */
export const remove = internalAction({
  args: vRemoveJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const loaded = await ctx.runQuery(internal.sweep.loadRun, {
      runId: job.runId,
      configHash: job.configHash,
    });
    if (loaded === null) return null;
    const { run, config } = loaded;
    const adapter = adapterFor(run.provider);
    await runOwned(
      ctx,
      config,
      holderOfRun(run),
      {
        purpose: "delete",
        op: "delete",
        requeue: (runAfter) => enqueueRemove(ctx, run.provider, job, runAfter),
        onFailure: (reason) =>
          ctx.runMutation(internal.sweep.removeRefused, {
            ...job,
            refusal: reason,
          }),
      },
      async (actx) => {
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
    const seen = await ctx.db
      .query("sightings")
      .withIndex("by_provider_id", (q) =>
        q
          .eq("account", run.account)
          .eq("kind", run.kind)
          .eq("providerId", job.providerId),
      )
      .first();
    if (seen !== null) await ctx.db.delete(seen._id);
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

/** The pool's verdict on an orphan's delete: retries that ran out are reported. */
export const removeDone = internalMutation({
  args: vOnCompleteArgs(vRemove),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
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
// Live rows whose resource is missing
// ---------------------------------------------------------------------------

/**
 * After a complete listing: each `created` and `booted` row of the run's
 * account and kind that the run didn't see is marked `observed.missing`
 * and reported, `MISSING_BATCH` rows a step. A row made within
 * `CONSISTENCY_WINDOW_MS` of the run's start is skipped: the provider may
 * not list it yet. The run finishes after the last step.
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
      .paginate({ numItems: MISSING_BATCH, cursor });
    let reported = 0;
    for (const row of page.page) {
      if (row.sweptBy === runId || row.providerId === undefined) continue;
      if (
        (row.madeAt ?? row.createdAt) + CONSISTENCY_WINDOW_MS >
        run.startedAt
      ) {
        continue;
      }
      const reason = "missing: the provider no longer lists it";
      await ctx.db.patch(row._id, {
        observed: { state: "missing", at: now, missing: true },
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
      reported++;
    }
    await ctx.db.patch(runId, { reported: run.reported + reported });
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
      await ctx.db.patch(runId, { finishedAt: now });
    }
    return null;
  },
});
