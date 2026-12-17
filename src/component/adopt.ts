import { vOnCompleteArgs } from "@convex-dev/workpool";
import { type Infer, v } from "convex/values";
import { KIND_GROUP, kindOps } from "../providers/guard.js";
import { adapterFor } from "../providers/registry.js";
import type {
  AdapterContext,
  FleetAdapter,
  ListFilter,
  Page,
  RawLabels,
} from "../providers/types.js";
import { RETRY_BEHAVIOR } from "../shared/classify.js";
import { defined } from "../shared/defined.js";
import { assertFleetId, type Carrier, newRowToken } from "../shared/tokens.js";
import {
  type AdoptReport,
  type FleetConfig,
  FleetError,
  MAX_ADOPT_IDS,
  MAX_REPORT_FINDINGS,
  type ProviderName,
  type ResourceKind,
} from "../shared/types.js";
import {
  vAdoptMatch,
  vAdoptReport,
  vAppCost,
  vFleetConfig,
  vResourceKind,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  query,
} from "./_generated/server.js";
import { poolFor, runOwned, type SlotHolder } from "./calls.js";
import { accountOf, configByHash, recordConfig } from "./config.js";
import {
  decideWithin,
  listLocations,
  nextListingStep,
  pageKey,
} from "./listing.js";
import { appCost, LIVE, rowOf, transition } from "./resources.js";
import { isLive, matchedRows } from "./sweep.js";

/**
 * Adoption brings existing provider resources into the register without
 * replacing them: the account's listing of a kind is paged (per location
 * where the provider lists per location, as the sweep does) and matched
 * against the app's `match`; each match gets a row, `adopted` and
 * `protected`, written before anything touches the resource. Where the
 * adapter can put the carrier on the resource in place (`setCarrier`: a
 * write of the adapter's declared carrier place, a label, a tag, or where
 * that is the carrier a name or description; never a replace or rebuild),
 * that write is queued after the row. Nothing else of an adopted resource
 * is ever written: an adopted firewall is never a declaration's, so its
 * rules are never rewritten. A resource carrying another fleet's id is never
 * touched, and one a live row already registers is skipped. Protection:
 * `protect` and `unprotect`, separate calls; a protected row's delete
 * throws `PROTECTED`, and the sweep never deletes its resource.
 */

type Run = Doc<"adoptRuns">;
type Row = Doc<"resources">;

/** Matched resources sent to one `decide` (it decides as many as fit its write budget). */
const DECIDE_BATCH = 100;

function invalid(message: string): never {
  throw new FleetError("VALIDATION", message);
}

// ---------------------------------------------------------------------------
// Listing and matching
// ---------------------------------------------------------------------------

/** A listed resource, whatever its kind, with what matching reads. */
type Listed = RawLabels & {
  providerId: string;
  /** The provider's name for it; a reserved IP has none. */
  name?: string;
  carrier: Carrier | null;
  location?: string;
  locations?: string[];
  ip?: string;
  serverType?: string;
  state: string;
};

/** A matched resource, as its row is written from it. */
const vSeen = v.object({
  providerId: v.string(),
  name: v.string(),
  carrier: v.union(
    v.null(),
    v.object({ fleetId: v.string(), token: v.string() }),
  ),
  location: v.optional(v.string()),
  locations: v.optional(v.array(v.string())),
  ip: v.optional(v.string()),
  serverType: v.optional(v.string()),
  state: v.string(),
});
type Seen = Infer<typeof vSeen>;

type Lister = (actx: AdapterContext, f: ListFilter) => Promise<Page<Listed>>;

/** What every kind's listing gives the same way. */
function base(r: RawLabels & Omit<Listed, "state">) {
  return {
    providerId: r.providerId,
    carrier: r.carrier,
    location: r.location,
    labels: r.labels,
    tags: r.tags,
  };
}

/** The kind's listing, or `null` where the adapter has none. */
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
        page(adapter.servers.list(actx, f), (s) => ({
          ...base(s),
          name: s.name,
          ip: s.ipv4,
          serverType: s.serverType,
          state: s.state,
        }));
    case "reservedIp": {
      const ips = adapter.reservedIps;
      if (!ips) return null;
      return (actx, f) =>
        page(ips.list(actx, f), (ip) => ({
          ...base(ip),
          ip: ip.ip,
          state: ip.serverId === undefined ? "unattached" : "attached",
        }));
    }
    case "firewall": {
      const fws = adapter.firewalls;
      if (!fws) return null;
      return (actx, f) =>
        page(fws.list(actx, f), (fw) => ({
          ...base(fw),
          name: fw.name,
          state: "present",
        }));
    }
    case "sshKey": {
      const keys = adapter.sshKeys;
      if (!keys) return null;
      return (actx, f) =>
        page(keys.list(actx, f), (k) => ({
          ...base(k),
          name: k.name,
          state: "present",
        }));
    }
    case "image": {
      const images = adapter.images;
      if (!images) return null;
      return (actx, f) =>
        page(images.list(actx, f), (i) => ({
          ...base(i),
          name: i.name,
          locations: i.locations,
          state: i.state,
        }));
    }
  }
}

type Match = Infer<typeof vAdoptMatch>;

/**
 * Whether a listed resource is one the app asked for: every criterion
 * given holds. A label matches a k/v label, or the bare tag `key:value`.
 */
export function matches(m: Match, r: Listed): boolean {
  if (m.ids !== undefined && !m.ids.includes(r.providerId)) return false;
  if (m.namePrefix !== undefined && !(r.name ?? "").startsWith(m.namePrefix)) {
    return false;
  }
  if (m.label !== undefined) {
    const [key, value] = m.label as [string, string];
    if (
      r.labels?.[key] !== value &&
      !(r.tags ?? []).includes(`${key}:${value}`)
    ) {
      return false;
    }
  }
  return true;
}

function seenOf(r: Listed): Seen {
  return defined({
    providerId: r.providerId,
    name: r.name ?? r.ip ?? r.providerId,
    carrier:
      r.carrier === null
        ? null
        : { fleetId: r.carrier.fleetId, token: r.carrier.token },
    location: r.location,
    locations: r.locations,
    ip: r.ip,
    serverType: r.serverType,
    state: r.state,
  });
}

/** `VALIDATION` for a match that names nothing, or names it badly. */
function checkMatch(kind: ResourceKind, m: Match): Match {
  if (m.ids === undefined && m.namePrefix === undefined && !m.label) {
    invalid("adoption needs a match: ids, a namePrefix or a label");
  }
  const ids = m.ids === undefined ? undefined : [...new Set(m.ids)];
  if (ids !== undefined) {
    if (ids.length === 0) invalid("match.ids is empty");
    if (ids.length > MAX_ADOPT_IDS) {
      invalid(`match.ids names more than ${MAX_ADOPT_IDS} resources`);
    }
    if (ids.some((id) => id === "")) invalid("match.ids has an empty id");
  }
  if (m.namePrefix !== undefined) {
    if (m.namePrefix === "") invalid("match.namePrefix is empty");
    if (kind === "reservedIp") {
      invalid("a reserved IP has no name to match: use ids or a label");
    }
  }
  if (m.label !== undefined && (m.label.length !== 2 || m.label[0] === "")) {
    invalid("match.label is a [key, value] pair with a key");
  }
  return defined({ ids, namePrefix: m.namePrefix, label: m.label });
}

/**
 * `VALIDATION` for a `group` naming a declared firewall (adopting a
 * firewall) or key set (adopting a key): the row would be taken for that
 * declaration's, and its rules or keys managed, which adoption never does.
 */
function checkGroup(
  config: Pick<FleetConfig, "firewalls" | "keySets">,
  kind: ResourceKind,
  group: string | undefined,
): void {
  if (group === undefined) return;
  const declared =
    kind === "firewall"
      ? config.firewalls?.some((f) => f.name === group)
      : kind === "sshKey"
        ? config.keySets?.some((k) => k.name === group)
        : false;
  if (declared) {
    invalid(
      `group "${group}" names a declared ${kind === "firewall" ? "firewall" : "key set"}; an adopted ${kind} is never managed as a declaration's, so give it another group`,
    );
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

const vRunJob = { runId: v.id("adoptRuns"), configHash: v.string() };
type RunJob = { runId: Id<"adoptRuns">; configHash: string };

/** A page job names the page it reads: one the run has moved past does nothing. */
const vPageJob = { ...vRunJob, key: v.string() };
type PageJob = RunJob & { key: string };

type EnqueueCtx = MutationCtx | ActionCtx;

async function enqueuePage(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: PageJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.adopt.page, job, {
    retry: RETRY_BEHAVIOR.read,
    onComplete: internal.adopt.pageDone,
    context: job,
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

/** An adopted row's in-place carrier write, and the finding that reports it. */
const vLabelJob = {
  ...vRunJob,
  rowId: v.id("resources"),
  findingId: v.id("adoptFindings"),
};
const vLabel = v.object(vLabelJob);
type LabelJob = Infer<typeof vLabel>;

/** Retried as an attach is: the write is idempotent. */
async function enqueueLabel(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: LabelJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.adopt.label, job, {
    retry: RETRY_BEHAVIOR.delete,
    onComplete: internal.adopt.labelDone,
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
 * Starts an adoption of an account's resources of one kind that match
 * `match`; returns the run's id, for `report`. Refused before any write:
 * no fleet id (`NO_FLEET_ID`), an undeclared account, a bad match, or a
 * `group` naming a declared firewall (adopting a firewall) or key set
 * (adopting a key), which would make the resource that declaration's and
 * have its rules or keys managed (`VALIDATION`); a kind the provider lacks
 * (`CAPABILITY`).
 */
export const adopt = mutation({
  args: {
    config: vFleetConfig,
    account: v.string(),
    kind: vResourceKind,
    match: vAdoptMatch,
    tenant: v.optional(v.string()),
    group: v.optional(v.string()),
    cost: v.optional(vAppCost),
  },
  returns: v.string(),
  handler: async (ctx, { config, ...a }) => {
    assertFleetId(config.fleetId);
    const account = accountOf(config, a.account);
    kindOps(adapterFor(account.provider), a.kind);
    const match = checkMatch(a.kind, a.match);
    checkGroup(config, a.kind, a.group);
    const cost = appCost(a.cost);
    await recordConfig(ctx, config);
    const locations = await listLocations(ctx, config, account);
    const now = Date.now();
    const runId = await ctx.db.insert(
      "adoptRuns",
      defined({
        account: account.id,
        provider: account.provider,
        kind: a.kind,
        match,
        tenant: a.tenant,
        group: a.group,
        cost,
        startedAt: now,
        remaining: match.ids,
        adopted: 0,
        noCarrier: 0,
        skipped: 0,
        pending: 0,
        ...(locations === null ? {} : { locations, at: 0 }),
      }),
    );
    if (locations?.length === 0) {
      const incomplete =
        "no declared region, catalog filter or row names a location to list";
      await ctx.db.patch(runId, {
        listedAt: now,
        finishedAt: now,
        incomplete,
        skipped: await notFound(ctx, runId, a.kind, match.ids, incomplete),
      });
    } else {
      await enqueuePage(ctx, account.provider, {
        runId,
        configHash: config.hash,
        key: pageKey({}),
      });
    }
    return runId;
  },
});

/** An adoption run and its first `MAX_REPORT_FINDINGS` findings; `null` for no such run. */
export const report = query({
  args: { runId: v.string() },
  returns: v.union(v.null(), vAdoptReport),
  handler: async (ctx, { runId }): Promise<AdoptReport | null> => {
    const id = ctx.db.normalizeId("adoptRuns", runId);
    const run = id === null ? null : await ctx.db.get(id);
    if (run === null) return null;
    const found = await ctx.db
      .query("adoptFindings")
      .withIndex("by_run", (q) => q.eq("runId", run._id))
      .take(MAX_REPORT_FINDINGS + 1);
    return defined({
      runId: run._id,
      account: run.account,
      kind: run.kind,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      adopted: run.adopted,
      noCarrier: run.noCarrier,
      skipped: run.skipped,
      pending: run.pending,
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
// Protection
// ---------------------------------------------------------------------------

/**
 * Protects a live row (requested, creating, unknown, created or booted):
 * its delete throws `PROTECTED` until `unprotect`, and the sweep never
 * deletes its resource. For the id a region create returned, its latest
 * attempt. `NOT_FOUND` for no such row; `VALIDATION` for a row being
 * deleted (protecting it would not stop that delete), deleted or failed.
 */
export const protect = mutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await rowOf(ctx, id);
    if (
      row.status === "deleting" ||
      !(LIVE as readonly string[]).includes(row.status)
    ) {
      invalid(
        `resource ${id} is ${row.status}; only a live resource can be protected`,
      );
    }
    if (!row.protected) await ctx.db.patch(row._id, { protected: true });
    return null;
  },
});

/** Lifts a row's protection, so a later, separate `delete` can go ahead. */
export const unprotect = mutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await rowOf(ctx, id);
    if (row.protected) await ctx.db.patch(row._id, { protected: false });
    return null;
  },
});

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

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
 * Reads one page of the run's listing with the account's `list`
 * credentials, holding one of its slots; the matches are decided in
 * batches, then the run moves on (`advance`). A refusal, or a run that
 * can't go on, stops it (`failure`).
 */
export const page = internalAction({
  args: vPageJob,
  returns: v.null(),
  handler: async (ctx, { key, ...job }) => {
    const stopRun = (reason: string) =>
      ctx.runMutation(internal.adopt.fail, { ...job, key, reason });
    const loaded = await ctx.runQuery(internal.adopt.loadRun, job);
    if (loaded === null) {
      await stopRun("the run or the config it was started under is gone");
      return null;
    }
    const { run, config } = loaded;
    if (
      run.finishedAt !== undefined ||
      run.listedAt !== undefined ||
      pageKey(run) !== key
    ) {
      return null;
    }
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
      },
      async (actx) => {
        const got = await list(actx, defined({ location, cursor: run.cursor }));
        const items = got.items
          .filter((r) => matches(run.match, r))
          .map(seenOf);
        // A retry lists the page again; what was decided is skipped. Each
        // `decide` takes what fits its write budget; the rest goes on to
        // the next. None taken: the run has moved on.
        for (let rest = items; rest.length > 0; ) {
          const taken = await ctx.runMutation(internal.adopt.decide, {
            ...job,
            key,
            items: rest.slice(0, DECIDE_BATCH),
            ...(location === undefined ? {} : { location }),
          });
          if (taken === 0) break;
          rest = rest.slice(taken);
        }
        await ctx.runMutation(
          internal.adopt.advance,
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
    if (run === null || stopped(run)) return null;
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
    if (run === null || stopped(run)) return null;
    if (pageKey(run) !== key) return null;
    await stop(ctx, run, reason);
    return null;
  },
});

/** A run whose listing is over (done, or stopped): a listing failure changes nothing. */
const stopped = (run: Run) =>
  run.finishedAt !== undefined || run.listedAt !== undefined;

/**
 * Stops the listing (`failure`). The run finishes once no carrier write is
 * pending (`finishIfDone`): each one still settles its finding and row.
 */
async function stop(ctx: MutationCtx, run: Run, reason: string) {
  console.warn(
    `[convex-fleet] the adoption of ${run.account} ${run.kind} stopped: ${reason}`,
  );
  await ctx.db.patch(run._id, {
    listedAt: run.listedAt ?? Date.now(),
    cursor: undefined,
    failure: reason,
  });
  await finishIfDone(ctx, run._id);
}

/**
 * After a page: the next page (or location), until the listing is done or
 * every id asked for is found. A repeated cursor or `MAX_PAGES` pages in
 * one location cut the listing there, with a warning (`incomplete`). Then
 * each id never listed is reported (`notFound`), and the run finishes once
 * no carrier write is pending.
 */
export const advance = internalMutation({
  args: { ...vPageJob, cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { runId, configHash, key, cursor }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.finishedAt !== undefined) return null;
    if (run.listedAt !== undefined || pageKey(run) !== key) return null;
    const job = { runId, configHash };
    const next = nextListingStep(run, cursor, {
      what: `the adoption of ${run.account} ${run.kind}`,
      // Every id asked for is found: nothing more to list.
      stop: run.remaining?.length === 0,
    });
    if (next.step !== "done") {
      await ctx.db.patch(runId, next.patch);
      await enqueuePage(ctx, run.provider, { ...job, key: next.key });
      return null;
    }
    // The listing is done: no page key matches any more.
    await ctx.db.patch(runId, {
      ...next.patch,
      listedAt: Date.now(),
      skipped:
        run.skipped +
        (await notFound(ctx, runId, run.kind, run.remaining, next.incomplete)),
    });
    await finishIfDone(ctx, runId);
    return null;
  },
});

/** Each id asked for that no listing showed: a `notFound` finding; returns how many. */
async function notFound(
  ctx: MutationCtx,
  runId: Id<"adoptRuns">,
  kind: ResourceKind,
  ids: string[] | undefined,
  incomplete: string | undefined,
): Promise<number> {
  const now = Date.now();
  for (const providerId of ids ?? []) {
    await ctx.db.insert("adoptFindings", {
      runId,
      providerId,
      action: "skipped",
      reason: `notFound: no listed ${kind} with this id matched${incomplete === undefined ? "" : " (the listing was incomplete)"}`,
      at: now,
    });
  }
  return ids?.length ?? 0;
}

/** Finishes a run once its listing is done and no carrier write is pending. */
async function finishIfDone(
  ctx: MutationCtx,
  runId: Id<"adoptRuns">,
): Promise<void> {
  const run = await ctx.db.get(runId);
  if (
    run !== null &&
    run.finishedAt === undefined &&
    run.listedAt !== undefined &&
    run.pending === 0
  ) {
    await ctx.db.patch(runId, { finishedAt: Date.now() });
  }
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

type Counts = {
  adopted: number;
  noCarrier: number;
  skipped: number;
  pending: number;
};

type Env = {
  run: Run;
  config: FleetConfig;
  configHash: string;
  now: number;
  /** Where the page was listed, for resources that don't say. */
  location: string | undefined;
  counts: Counts;
};

/**
 * Decides a batch of a page's matches: nothing for a page the run has
 * moved past (0 taken), and each resource once per page, so a retried
 * page decides only what it hadn't. Returns how many of `items` it took,
 * as many as fit one mutation's writes (`decideWithin`).
 */
export const decide = internalMutation({
  args: {
    ...vPageJob,
    items: v.array(vSeen),
    location: v.optional(v.string()),
  },
  returns: v.number(),
  handler: async (ctx, { runId, configHash, key, items, location }) => {
    const run = await ctx.db.get(runId);
    const config = await configByHash(ctx, configHash);
    if (run === null || config === null || run.finishedAt !== undefined) {
      return 0;
    }
    if (run.listedAt !== undefined) return 0;
    if (pageKey(run) !== key) return 0;
    const env: Env = {
      run,
      config,
      configHash,
      now: Date.now(),
      location,
      counts: { adopted: 0, noCarrier: 0, skipped: 0, pending: 0 },
    };
    const { taken, decidedIds } = await decideWithin(
      ctx,
      run.decidedIds,
      items,
      (budgeted, item) => decideOne(budgeted, env, item),
    );
    const listed = new Set(items.slice(0, taken).map((i) => i.providerId));
    const { counts } = env;
    await ctx.db.patch(
      runId,
      defined({
        decidedIds,
        remaining: run.remaining?.filter((id) => !listed.has(id)),
        adopted: run.adopted + counts.adopted,
        noCarrier: run.noCarrier + counts.noCarrier,
        skipped: run.skipped + counts.skipped,
        pending: run.pending + counts.pending,
      }),
    );
    return taken;
  },
});

/** A row of the run's account and kind whose create is not resolved yet (no provider id). */
async function unresolvedRow(ctx: MutationCtx, run: Run): Promise<Row | null> {
  for (const status of ["requested", "creating", "unknown"] as const) {
    const row = await ctx.db
      .query("resources")
      .withIndex("by_account_kind_status", (q) =>
        q.eq("account", run.account).eq("kind", run.kind).eq("status", status),
      )
      .first();
    if (row !== null) return row;
  }
  return null;
}

/** The carrier write's group for a kind, where the adapter has one. */
function setterOf(adapter: FleetAdapter, kind: ResourceKind) {
  const group = adapter[KIND_GROUP[kind]];
  return group?.setCarrier === undefined ? null : group;
}

async function decideOne(
  ctx: MutationCtx,
  env: Env,
  item: Seen,
): Promise<void> {
  const { run, config, now } = env;
  const where = item.location ?? env.location;
  const finding = async (
    action: "adopted" | "noCarrier" | "skipped",
    reason: string,
    id?: Id<"resources">,
  ) => {
    env.counts[action]++;
    return await ctx.db.insert(
      "adoptFindings",
      defined({
        runId: run._id,
        providerId: item.providerId,
        location: where,
        id,
        action,
        reason,
        at: now,
      }),
    );
  };

  // Listed again (in another location): decided once.
  const before = await ctx.db
    .query("adoptFindings")
    .withIndex("by_run", (q) =>
      q.eq("runId", run._id).eq("providerId", item.providerId),
    )
    .first();
  if (before !== null) return;

  // Another fleet's: never touched, before anything is written.
  if (item.carrier !== null && item.carrier.fleetId !== config.fleetId) {
    await finding(
      "skipped",
      "otherFleet: it carries another fleet's id, so adoption never touches it",
    );
    return;
  }
  const { rows, tokenRow } = await matchedRows(
    ctx,
    run,
    config,
    item.providerId,
    item.carrier?.token,
  );
  const adapter = adapterFor(run.provider);
  const carrier = adapter.capabilities.carriers[run.kind];
  const live = rows.find(isLive);
  if (live !== undefined) {
    // An adopted row whose carrier write never landed: adopting it again
    // tries the write again.
    if (
      live.adopted &&
      live.fleetId === config.fleetId &&
      (live.status === "created" || live.status === "booted") &&
      item.carrier === null &&
      carrier !== "none" &&
      setterOf(adapter, run.kind) !== null
    ) {
      const findingId = await finding(
        "adopted",
        "carrierQueued: its row is adopted but it carries no fleet id; the write is tried again",
        live._id,
      );
      env.counts.pending++;
      await enqueueLabel(ctx, run.provider, {
        runId: run._id,
        configHash: env.configHash,
        rowId: live._id,
        findingId,
      });
      return;
    }
    await finding(
      "skipped",
      `registered: row ${live._id} registers it (${live.status})`,
      live._id,
    );
    return;
  }
  // Not a resource to bring in as it stands.
  if (run.kind === "server" && item.state === "deleting") {
    await finding("skipped", "deleting: the provider is deleting it");
    return;
  }
  if (run.kind === "image" && item.state === "pending") {
    await finding(
      "skipped",
      "pending: the image is still being made; adopt it once it is available",
    );
    return;
  }
  if (carrier === "none") {
    // Nothing on it says whose it is, so a create of this kind still
    // without a provider id may be this very resource.
    const unsettled = await unresolvedRow(ctx, run);
    if (unsettled !== null) {
      await finding(
        "skipped",
        `unresolved: row ${unsettled._id} (${unsettled.status}) is a create of a ${run.kind} in this account with no provider id yet, and a ${run.kind} carrying no fleet id can't be told apart from it; adopt again once it settles`,
      );
      return;
    }
  }

  const ours = item.carrier !== null;
  // A carrier of ours whose token no row holds is kept as it is.
  const token =
    item.carrier !== null && tokenRow === null
      ? item.carrier.token
      : newRowToken();
  const server = run.kind === "server";
  const rowId = await ctx.db.insert(
    "resources",
    defined({
      kind: run.kind,
      account: run.account,
      provider: run.provider,
      configHash: env.configHash,
      location: where,
      tenant: run.tenant,
      fleetId: config.fleetId,
      token,
      name: item.name,
      group: run.group,
      providerId: item.providerId,
      ip: item.ip,
      status:
        server && item.state === "running"
          ? ("booted" as const)
          : ("created" as const),
      desired: server
        ? {
            present: true,
            power: item.state === "off" ? ("off" as const) : ("on" as const),
          }
        : { present: true },
      observed: { state: item.state, at: now },
      protected: true,
      adopted: true,
      serverType: item.serverType,
      imageLocations: run.kind === "image" ? item.locations : undefined,
      costAtCreation: run.cost ?? { source: "unknown" as const },
      createdAt: now,
      madeAt: now,
      startedAt: now,
    }),
  );

  if (carrier === "none") {
    await finding(
      "adopted",
      `carrierNone: a ${run.kind} here carries no fleet id; its row's stored fleet id lets a direct delete go ahead, and the sweep never deletes it`,
      rowId,
    );
    return;
  }
  if (ours) {
    await finding(
      "adopted",
      tokenRow === null
        ? "carrierKept: it already carries this fleet's id and an unused token, kept as they are"
        : `carrierKept: it already carries this fleet's id; its token is row ${tokenRow._id}'s (${tokenRow.status}), so this row has its own`,
      rowId,
    );
    return;
  }
  if (setterOf(adapter, run.kind) === null) {
    await finding(
      "noCarrier",
      `noSetCarrier: this provider's adapter can't put the fleet id on a ${run.kind} in place, so a delete is refused (FOREIGN) until it carries this fleet's id`,
      rowId,
    );
    return;
  }
  const findingId = await finding(
    "adopted",
    "carrierQueued: the fleet id and token are being put on it in place",
    rowId,
  );
  env.counts.pending++;
  await enqueueLabel(ctx, run.provider, {
    runId: run._id,
    configHash: env.configHash,
    rowId,
    findingId,
  });
}

// ---------------------------------------------------------------------------
// The carrier write
// ---------------------------------------------------------------------------

/**
 * Puts the fleet id and the row's token on an adopted resource in place,
 * holding one of the account's slots, with `create` credentials (a write,
 * as an attach is). The resource is read first: gone, or carrying another
 * fleet's id by now, the write is not made and the row is failed; already
 * carrying this row's carrier, nothing is written. A refusal leaves the row
 * adopted without a carrier (`noCarrier`); a busy, throttled or failing
 * provider is retried by the pool.
 */
export const label = internalAction({
  args: vLabelJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const settle = (outcome: Outcome, reason?: string) =>
      ctx.runMutation(internal.adopt.settleLabel, {
        ...job,
        outcome,
        ...(reason === undefined ? {} : { reason }),
      });
    const loaded = await ctx.runQuery(internal.resources.load, {
      rowId: job.rowId,
      configHash: job.configHash,
    });
    if (loaded === null) {
      await settle("noCarrier", "its row or config is gone");
      return null;
    }
    const { row, config } = loaded;
    const providerId = row.providerId;
    if (
      (row.status !== "created" && row.status !== "booted") ||
      providerId === undefined
    ) {
      await settle("noCarrier", `its row was ${row.status} before the write`);
      return null;
    }
    const adapter = adapterFor(row.provider);
    await runOwned(
      ctx,
      config,
      row,
      {
        purpose: "create",
        op: "delete",
        requeue: (runAfter) => enqueueLabel(ctx, row.provider, job, runAfter),
        onFailure: (reason) => settle("noCarrier", reason),
      },
      async (actx) => {
        const group = setterOf(adapter, row.kind);
        if (group?.setCarrier === undefined) {
          await settle(
            "noCarrier",
            `this provider's adapter can't put the fleet id on a ${row.kind} in place`,
          );
          return;
        }
        const found = await group.get(actx, providerId, row.location);
        if (found === null) {
          await settle("gone");
          return;
        }
        if (
          found.carrier !== null &&
          found.carrier.fleetId !== config.fleetId
        ) {
          await settle("otherFleet");
          return;
        }
        if (
          found.carrier?.fleetId !== config.fleetId ||
          found.carrier.token !== row.token
        ) {
          await group.setCarrier(
            actx,
            providerId,
            config.fleetId,
            row.token,
            row.location,
          );
        }
        await settle("set");
      },
    );
    return null;
  },
});

const vOutcome = v.union(
  v.literal("set"),
  v.literal("noCarrier"),
  v.literal("gone"),
  v.literal("otherFleet"),
);
type Outcome = Infer<typeof vOutcome>;

/** The pool's verdict on a carrier write: retries that ran out leave the row without one. */
export const labelDone = internalMutation({
  args: vOnCompleteArgs(vLabel),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    await settled(
      ctx,
      context,
      "noCarrier",
      result.kind === "failed"
        ? `the write ran out of retries: ${result.error}`.slice(0, 1000)
        : "the write was canceled",
    );
    return null;
  },
});

/** How a carrier write ended (scrubbed reason), once: its finding and the run's counts. */
export const settleLabel = internalMutation({
  args: { ...vLabelJob, outcome: vOutcome, reason: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { outcome, reason, ...job }) => {
    await settled(ctx, job, outcome, reason);
    return null;
  },
});

async function settled(
  ctx: MutationCtx,
  job: LabelJob,
  outcome: Outcome,
  reason: string | undefined,
): Promise<void> {
  const finding = await ctx.db.get(job.findingId);
  const run = await ctx.db.get(job.runId);
  // Settled once: a later verdict on the same write changes nothing.
  if (
    finding === null ||
    run === null ||
    !finding.reason.startsWith("carrierQueued:")
  ) {
    return;
  }
  const now = Date.now();
  const counts = { pending: run.pending - 1 } as Partial<Run>;
  if (outcome === "set") {
    await ctx.db.patch(finding._id, {
      reason: "carrierSet: the fleet id and token were put on it in place",
      at: now,
    });
  } else if (outcome === "noCarrier") {
    await ctx.db.patch(finding._id, {
      action: "noCarrier",
      reason: `refused: the fleet id could not be put on it (${reason ?? "no reason given"}), so a delete is refused (FOREIGN) until it carries this fleet's id`,
      at: now,
    });
    counts.adopted = run.adopted - 1;
    counts.noCarrier = run.noCarrier + 1;
  } else {
    const why =
      outcome === "gone"
        ? "gone: the provider no longer had it when its carrier was to be written"
        : "otherFleet: it carried another fleet's id by the time its carrier was to be written, so it was not touched";
    await ctx.db.patch(finding._id, {
      action: "skipped",
      reason: why,
      at: now,
    });
    counts.adopted = run.adopted - 1;
    counts.skipped = run.skipped + 1;
    const row = await ctx.db.get(job.rowId);
    if (row !== null && isLive(row)) {
      await failRow(ctx, row, job.configHash, why);
    }
  }
  await ctx.db.patch(run._id, counts);
  await finishIfDone(ctx, run._id);
}

/** An adopted row whose resource turned out not to be adoptable: failed, still protected. */
async function failRow(
  ctx: MutationCtx,
  row: Row,
  configHash: string,
  why: string,
): Promise<void> {
  await transition(
    ctx,
    row,
    {
      status: "failed",
      failure: why,
      readFailure: undefined,
      nextCheckAt: undefined,
    },
    await configByHash(ctx, configHash),
  );
}
