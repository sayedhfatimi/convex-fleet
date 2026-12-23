import { vOnCompleteArgs, Workpool } from "@convex-dev/workpool";
import { v } from "convex/values";
import { assertOwned, deleteOwned, kindOps } from "../providers/guard.js";
import { adapterFor } from "../providers/registry.js";
import type {
  AdapterContext,
  Carrier,
  FleetAdapter,
  ProviderReservedIp,
} from "../providers/types.js";
import {
  backoffMs,
  type ErrorClass,
  isProviderCallError,
  ProviderCallError,
  RETRY_BEHAVIOR,
  type RetryBehavior,
  type RetryOp,
  retryPolicy,
  settle,
} from "../shared/classify.js";
import { defined } from "../shared/defined.js";
import { base64url } from "../shared/hash.js";
import { newBootToken } from "../shared/tokens.js";
import {
  type CredentialPurpose,
  type FleetConfig,
  FleetError,
  type ProviderName,
} from "../shared/types.js";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  type MutationCtx,
} from "./_generated/server.js";
import {
  type Access,
  accessSecrets,
  clean,
  describeError,
  fleetErrorData,
  forAccount,
  renderBootScript,
} from "./credentials.js";
import { capOf } from "./leases.js";
// Import cycle: materialise.ts imports this module back. Module load order then
// depends on which module a function call reaches first, so neither may use
// the other's bindings at module top level (in a validator, say): only
// inside functions. (A cycle through resources.ts once had it read
// calls.ts's job validator while calls.ts was still loading, which broke
// every function when the sweep was the first module loaded.)
import { ensure, keyHash } from "./materialise.js";
import { failsOver } from "./regions.js";

// ---------------------------------------------------------------------------
// Pools: one per provider, so each provider has its own ceiling. This map is
// the only place component code names providers.
// ---------------------------------------------------------------------------

const POOLS: Record<ProviderName, Workpool> = {
  hetzner: new Workpool(components.hetzner, { maxParallelism: 10 }),
  aws: new Workpool(components.aws, { maxParallelism: 10 }),
  vultr: new Workpool(components.vultr, { maxParallelism: 10 }),
  linode: new Workpool(components.linode, { maxParallelism: 10 }),
  digitalocean: new Workpool(components.digitalocean, { maxParallelism: 10 }),
  gcp: new Workpool(components.gcp, { maxParallelism: 10 }),
};

/** The pool serving a provider's calls. */
export function poolFor(provider: ProviderName): Workpool {
  return POOLS[provider];
}

/**
 * What every pooled job carries: the row and the config to act under (the
 * deployment's, as the call that queued it passed it). Never a credential,
 * a script, a token or a URL.
 */
export const vJob = { rowId: v.id("resources"), configHash: v.string() };
export type Job = { rowId: Id<"resources">; configHash: string };

/**
 * A create job also counts the times it queued itself again to wait for
 * something it needs (a declared firewall another create is making, a
 * provider read that asked to wait): past `MAX_WAITS` the create fails.
 * A snapshot carries its `noReboot`.
 */
export const vCreateJob = {
  ...vJob,
  waits: v.optional(v.number()),
  /** A server create's attempts the provider refused as rate-limited so far. */
  throttled: v.optional(v.number()),
  noReboot: v.optional(v.boolean()),
};
export type CreateJob = Job & {
  waits?: number;
  throttled?: number;
  noReboot?: boolean;
};

/**
 * A server create the provider refused as rate-limited (a 429, AWS's
 * `RequestLimitExceeded`: a definite refusal, so nothing was made) is
 * queued again for its `Retry-After`, or this backoff if longer, at most
 * this many attempts in all; then its row fails as `rateLimited`.
 */
export const CREATE_RATE_LIMIT = {
  maxAttempts: 5,
  initialBackoffMs: 2000,
  base: 2,
};

/** A create waits this long (plus jitter) for what it needs, at most `MAX_WAITS` times. */
const WAIT_MS = 5000;
const MAX_WAITS = 60;
const waitDelay = () => WAIT_MS + Math.floor(Math.random() * 2000);

/**
 * A delete job also counts the times it queued itself again because the
 * provider asked it to wait (or listed a just-made resource as missing):
 * past the delete's `maxAttempts` it is stuck, as when the pool's own
 * retries run out.
 */
export const vDeleteJob = { ...vJob, requeues: v.optional(v.number()) };
export type DeleteJob = Job & { requeues?: number };

/**
 * A provider may not list a resource for a while after making it (AWS's
 * `InvalidInstanceID.NotFound`): within this long of the row's `madeAt`, a
 * miss is retried, never taken as gone.
 */
export const CONSISTENCY_WINDOW_MS = 60_000;

/** A `creating` row this old is dead (an action runs at most 10 minutes): it becomes `unknown`. */
export const CREATING_STUCK_MS = 15 * 60_000;

const DELETE_ATTEMPTS = (RETRY_BEHAVIOR.delete as RetryBehavior).maxAttempts;

type EnqueueCtx = MutationCtx | ActionCtx;

/** A server create: never retried by the pool (its outcome may be ambiguous). */
export async function enqueueCreate(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: CreateJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.calls.createServer, job, {
    retry: RETRY_BEHAVIOR.create,
    onComplete: internal.resources.createDone,
    context: { rowId: job.rowId, configHash: job.configHash },
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

/**
 * A token lookup of an `unknown` row (or a `booted` one whose provider id
 * isn't known yet): `reconcile.resolve`, a read the pool retries.
 */
export async function enqueueResolve(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: Job,
  runAfter?: number,
  refresh?: RefreshStamp,
): Promise<void> {
  await poolFor(provider).enqueueAction(
    ctx,
    internal.reconcile.resolve,
    readJob(job, refresh),
    {
      retry: RETRY_BEHAVIOR.read,
      ...refreshDone(job, refresh),
      ...(runAfter === undefined ? {} : { runAfter }),
    },
  );
}

/**
 * A job that also serves a `refresh` (`resolve`, `refreshImage`) carries
 * its stamp (`readQueuedAt`), so its refusals follow a read's rules.
 */
export const vReadJob = { ...vJob, readQueuedAt: v.optional(v.number()) };

function readJob(job: Job, refresh: RefreshStamp | undefined) {
  return refresh === undefined
    ? job
    : { ...job, readQueuedAt: refresh.queuedAt };
}

/** A `refresh`'s stamp on the row (`refreshQueuedAt`), which its read's `onComplete` clears. */
export type RefreshStamp = { queuedAt: number };

/** The `onComplete` of a read a `refresh` queued; nothing for any other. */
function refreshDone(job: Job, refresh: RefreshStamp | undefined) {
  return refresh === undefined
    ? {}
    : {
        onComplete: internal.resources.refreshDone,
        context: { rowId: job.rowId, queuedAt: refresh.queuedAt },
      };
}

/**
 * A `refresh`'s read of one live resource by its provider id
 * (`calls.read`), a read the pool retries; `refreshDone` clears the row's
 * stamp when it ends.
 */
export async function enqueueRead(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: Job & RefreshStamp,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.calls.read, job, {
    retry: RETRY_BEHAVIOR.read,
    ...refreshDone(job, job),
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

/** A reserved IP, snapshot or image copy create: never retried, as a server create. */
export async function enqueueCreateResource(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: CreateJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(
    ctx,
    internal.calls.createResource,
    job,
    {
      retry: RETRY_BEHAVIOR.create,
      onComplete: internal.resources.createDone,
      context: { rowId: job.rowId, configHash: job.configHash },
      ...(runAfter === undefined ? {} : { runAfter }),
    },
  );
}

/**
 * Which step an attach job runs: after a server's create, its
 * `afterCreate` firewalls or its `afterReady` reserved IP; or one declared
 * firewall made again after the one it listed went missing (`firewall`).
 */
export const vAttachStep = v.union(
  v.literal("firewalls"),
  v.literal("reservedIp"),
  v.literal("firewall"),
);
export type AttachStep = "firewalls" | "reservedIp" | "firewall";

/**
 * An attach job: its step and, for the `firewall` step, the new firewall
 * row and the row it replaces in the server's `firewalls` (optional, as
 * jobs queued by 0.5.0 carry neither; this is also `attachDone`'s context).
 */
export const vAttachJob = {
  ...vJob,
  step: vAttachStep,
  firewall: v.optional(v.id("resources")),
  replaces: v.optional(v.id("resources")),
};
export type AttachJob = Job & {
  step: AttachStep;
  firewall?: Id<"resources">;
  replaces?: Id<"resources">;
};

/**
 * What follows a server's create: its `afterCreate` firewalls, then its
 * `afterReady` reserved IP, one step per job. Attaching is idempotent, so
 * it retries as a delete does; `attachDone` records retries that ran out.
 */
export async function enqueueAttach(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: AttachJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.calls.attach, job, {
    retry: RETRY_BEHAVIOR.delete,
    onComplete: internal.resources.attachDone,
    context: job,
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

/** A copy job: the image row and the location it is copied to. */
export const vCopyJob = { ...vJob, to: v.string() };

/**
 * A `sameObject` image copy (a transfer) to `to`: retried, since a
 * transfer the image already holds is not repeated. `copyDone` releases
 * the pending location when the retries run out.
 */
export async function enqueueCopy(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: Job & { to: string },
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.calls.copyImage, job, {
    retry: RETRY_BEHAVIOR.delete,
    onComplete: internal.resources.copyDone,
    context: { rowId: job.rowId, configHash: job.configHash, to: job.to },
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

/** A read of an image row's state and pending transfers. */
export async function enqueueRefresh(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: Job,
  runAfter?: number,
  refresh?: RefreshStamp,
): Promise<void> {
  await poolFor(provider).enqueueAction(
    ctx,
    internal.calls.refreshImage,
    readJob(job, refresh),
    {
      retry: RETRY_BEHAVIOR.read,
      ...refreshDone(job, refresh),
      ...(runAfter === undefined ? {} : { runAfter }),
    },
  );
}

/** A delete: retried while the provider is busy, throttled or failing; `deleteDone` takes over when the retries run out. */
export async function enqueueDelete(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: DeleteJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.calls.delete, job, {
    retry: RETRY_BEHAVIOR.delete,
    onComplete: internal.resources.deleteDone,
    context: { rowId: job.rowId, configHash: job.configHash },
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

export type PowerAction = "on" | "off" | "reboot";
export const vPowerAction = v.union(
  v.literal("on"),
  v.literal("off"),
  v.literal("reboot"),
);

/**
 * A power call. Power is idempotent and a provider refuses it while busy,
 * as it does a delete, so it retries as a delete does.
 */
export async function enqueuePower(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: Job & { action: PowerAction },
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.calls.power, job, {
    retry: RETRY_BEHAVIOR.delete,
    onComplete: internal.resources.powerDone,
    context: { rowId: job.rowId, configHash: job.configHash },
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

// ---------------------------------------------------------------------------
// The provider call's context, leases and errors
// ---------------------------------------------------------------------------

/** A job that found its account's slots all held waits this long, plus jitter. */
const REQUEUE_MS = 1000;
export const requeueDelay = () => REQUEUE_MS + Math.floor(Math.random() * 2000);

/**
 * What an adapter call gets: the credentials, endpoint and account
 * declaration `forAccount` gave (the only way to them), the action's
 * `fetch`, and a scrubbed `warn`.
 */
export function adapterContext(
  { credentials, endpoint, account }: Access,
  secrets: string[],
): AdapterContext {
  return {
    credentials,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(account === undefined ? {} : { account }),
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      fetch(input, init)) as typeof fetch,
    now: Date.now(),
    warn: (message) =>
      console.warn(`[convex-fleet] ${clean(message, secrets)}`),
  };
}

/**
 * What holds an account slot: a row (or a sweep run), by its id, in its
 * account, at its provider.
 */
export type SlotHolder = {
  _id: string;
  account: string;
  provider: ProviderName;
};

/**
 * Runs `run` holding one of the row's account slots, released after. With
 * every slot held, or the slot's `acquire` given up on as a write conflict,
 * it calls `requeue` instead (the job queues itself again, carrying only
 * its row id and config hash) and returns.
 */
export async function withLease(
  ctx: ActionCtx,
  config: FleetConfig,
  row: Pick<SlotHolder, "_id" | "account">,
  requeue: () => Promise<void>,
  run: () => Promise<void>,
): Promise<void> {
  const holder = `${row._id}:${base64url(crypto.getRandomValues(new Uint8Array(9)))}`;
  const lease = { account: row.account, holder };
  let got: boolean;
  try {
    got = await ctx.runMutation(internal.leases.acquire, {
      ...lease,
      cap: capOf(config, row.account),
    });
  } catch (e) {
    // `acquire` counts the account's leases, so every other slot taken or
    // given back on the account meanwhile conflicts with it; one Convex
    // gave up on is a busy slot, not a failed job.
    if (!isWriteConflict(e)) throw e;
    got = false;
  }
  if (!got) {
    await requeue();
    return;
  }
  try {
    await run();
  } finally {
    await ctx.runMutation(internal.leases.release, lease);
  }
}

/**
 * Whether `e` is Convex giving up on a mutation whose reads another
 * mutation kept changing (an optimistic concurrency conflict on every
 * retry: https://docs.convex.dev/error#1).
 */
export function isWriteConflict(e: unknown): boolean {
  return (
    e instanceof Error &&
    /changed while this mutation was being run and on every subsequent retry/.test(
      e.message,
    )
  );
}

/** A provider error with its message scrubbed of `secrets`. */
function scrubbed(e: ProviderCallError, secrets: string[]): ProviderCallError {
  return new ProviderCallError({
    status: e.status,
    message: clean(e.message, secrets),
    ...(e.code === undefined ? {} : { code: clean(e.code, secrets) }),
    ...(e.retryAfter === undefined ? {} : { retryAfter: e.retryAfter }),
  });
}

/**
 * A provider error in a retried job (`op`): a retryable class asking to
 * wait longer than the pool's first backoff is queued again for then and
 * gives `"requeued"` (`requeue` gets the wait and the failure, for a job
 * that counts its requeues); any other retryable class is thrown (scrubbed) for the
 * pool to retry; anything else is returned as text to record.
 */
export async function providerFailure(
  e: ProviderCallError,
  adapter: FleetAdapter,
  op: Exclude<RetryOp, "create">,
  secrets: string[],
  requeue: (runAfter: number, reason: string) => Promise<void>,
): Promise<string | "requeued"> {
  const err = scrubbed(e, secrets);
  const cls = adapter.classify(err);
  const policy = retryPolicy(cls, op);
  if (
    policy.retry &&
    err.retryAfter !== undefined &&
    err.retryAfter * 1000 > policy.initialBackoffMs
  ) {
    await requeue(err.retryAfter * 1000, `${cls}: ${err.message}`);
    return "requeued";
  }
  const failure = settle(err, cls, op);
  return `${failure.class}: ${failure.message}`;
}

/** Anything else thrown in a retried job: thrown again, scrubbed, for the pool to retry. */
export function rethrowScrubbed(e: unknown, secrets: string[]): never {
  throw new Error(describeError(e, secrets));
}

/**
 * What a create call's error means for its row: the adapter's refusal
 * before any request, or a provider refusal, `failed`; a reply that never
 * came, a transient or unknown class, or anything else, `ambiguous` (the
 * provider may have made it). Scrubbed.
 */
export function createOutcome(
  e: unknown,
  adapter: FleetAdapter,
  secrets: string[],
):
  | { failed: string; cls?: ErrorClass; retryAfter?: number }
  | { ambiguous: string } {
  if (fleetErrorData(e)) return { failed: describeError(e, secrets) };
  if (isProviderCallError(e)) {
    const err = scrubbed(e, secrets);
    const cls = adapter.classify(err);
    return cls === "transient" || cls === "unknown"
      ? { ambiguous: `${cls}: ${err.message}` }
      : {
          failed: `${cls}: ${err.message}`,
          cls,
          ...(err.retryAfter === undefined
            ? {}
            : { retryAfter: err.retryAfter }),
        };
  }
  return { ambiguous: describeError(e, secrets) };
}

/**
 * A row whose resource the provider made within `CONSISTENCY_WINDOW_MS`:
 * a read that misses it may only be early, so it waits, never fails.
 */
export function fresh(row: Pick<Doc<"resources">, "madeAt">): boolean {
  return (
    row.madeAt !== undefined && Date.now() < row.madeAt + CONSISTENCY_WINDOW_MS
  );
}

/** A provider read missed a resource just made: wait for it (`readOutcome`'s `wait`). */
class NotListedYet extends Error {}

export function missing(
  row: Pick<Doc<"resources">, "madeAt">,
  what: string,
): Error {
  return fresh(row)
    ? new NotListedYet(`notFound: the provider does not list the ${what} yet`)
    : new FleetError("NOT_FOUND", `the ${what} is gone at the provider`);
}

/**
 * What a read before a create's call means: the adapter's or provider's
 * refusal is `failed`; a class a read retries (transient, throttled), or
 * anything else, is `wait` (nothing was made, so the create may run later).
 */
function readOutcome(
  e: unknown,
  adapter: FleetAdapter,
  secrets: string[],
): { failed: string } | { wait: string } {
  if (fleetErrorData(e)) return { failed: describeError(e, secrets) };
  if (e instanceof NotListedYet) return { wait: e.message };
  if (isProviderCallError(e)) {
    const err = scrubbed(e, secrets);
    const cls = adapter.classify(err);
    return retryPolicy(cls, "read").retry
      ? { wait: `${cls}: ${err.message}` }
      : { failed: `${cls}: ${err.message}` };
  }
  return { wait: describeError(e, secrets) };
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Creates a `requested` row's server. In order: a lease, the credentials,
 * what the create needs (a base image resolved in its location, an
 * `atCreate` reserved IP read and checked to be this fleet's, the declared
 * firewalls and key sets, materialised on first need), the booted token
 * (only its hash is stored, as the row becomes `creating`), the app's boot
 * script (rendered here, never passed or stored), then the provider call.
 * A create that must wait for what it needs (another create is making a
 * firewall it names, say) queues itself again, up to `MAX_WAITS` times. A
 * provider refusal fails the row; a reply that never came, a transient or
 * unknown error, or a failure after the call leaves it `unknown`, for
 * reconciliation to find by its token (`failed` as `unverifiable` where
 * the kind carries no token). A region create refused on `capacity` or
 * `quota`, where the adapter's matcher for it is proven, fails over: its
 * row fails and the next candidate's row is written and queued
 * (`resources.failOver`). So does a region attempt whose account has no
 * credentials (`NOT_CONFIGURED`), whatever the matchers, since no
 * provider call was made. An ambiguous outcome never fails over.
 */
export const createServer = internalAction({
  args: vCreateJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const loaded = await ctx.runQuery(internal.resources.load, {
      rowId: job.rowId,
      configHash: job.configHash,
    });
    if (loaded === null || loaded.row.status !== "requested") return null;
    const { row, config } = loaded;
    const adapter = adapterFor(row.provider);
    await withLease(
      ctx,
      config,
      row,
      () => enqueueCreate(ctx, row.provider, job, requeueDelay()),
      () => create(ctx, job, row, config, adapter),
    );
    return null;
  },
});

/** What a server create passes beyond the row: resolved ids and the rows they live in. */
type Prepared = {
  image: string;
  reservedIp?: ProviderReservedIp;
  firewallIds: string[];
  firewallRows: Id<"resources">[];
  sshKeys: { providerIds: string[]; inline: string[] };
  keyRows: Id<"resources">[];
};

async function prepare(
  ctx: ActionCtx,
  row: Doc<"resources">,
  config: FleetConfig,
  adapter: FleetAdapter,
  actx: AdapterContext,
  secrets: string[],
): Promise<Prepared | { wait: string } | { failed: string }> {
  const caps = adapter.capabilities;
  const location = row.location ?? "";
  const out: Prepared = {
    image: row.image ?? "",
    firewallIds: [],
    firewallRows: [],
    sshKeys: { providerIds: [], inline: [] },
    keyRows: [],
  };
  try {
    if (row.baseImage !== undefined) {
      if (!adapter.images) {
        return { failed: "CAPABILITY: this provider has no images" };
      }
      // A catalog sync caches the base images region candidates name.
      out.image =
        (await ctx.runQuery(internal.catalog.cachedBase, {
          account: row.account,
          location,
          ref: row.baseImage,
          now: Date.now(),
        })) ??
        (await adapter.images.resolveBase(actx, row.baseImage, location));
    }
    if (
      row.reservedIp !== undefined &&
      caps.reservedIps &&
      caps.reservedIps.attach === "atCreate"
    ) {
      const ip = await ctx.runQuery(internal.resources.loadRow, {
        id: row.reservedIp,
      });
      const found =
        ip?.providerId === undefined || !adapter.reservedIps
          ? null
          : await adapter.reservedIps.get(actx, ip.providerId, ip.location);
      if (ip === null) {
        return { failed: "notFound: the reserved IP's row is gone" };
      }
      if (found === null) throw missing(ip, "reserved IP");
      // Binding another fleet's IP would take it from that fleet's server.
      assertOwned(
        adapter,
        "reservedIp",
        found,
        { fleetId: config.fleetId, rowFleetId: ip.fleetId },
        "attached",
      );
      out.reservedIp = found;
    }
    const env = { ctx, config, adapter, actx, secrets };
    for (const name of row.firewallNames ?? []) {
      const got = await ensure(env, "firewall", name, row.account, location);
      if (got.kind === "wait") return { wait: got.reason };
      if (got.kind === "failed") return { failed: got.reason };
      out.firewallIds.push(...got.providerIds);
      out.firewallRows.push(...got.rows);
    }
    for (const name of row.keySetNames ?? []) {
      const got = await ensure(env, "sshKey", name, row.account, location);
      if (got.kind === "wait") return { wait: got.reason };
      if (got.kind === "failed") return { failed: got.reason };
      out.sshKeys.providerIds.push(...got.providerIds);
      out.sshKeys.inline.push(...got.inline);
      out.keyRows.push(...got.rows);
    }
  } catch (e) {
    return readOutcome(e, adapter, secrets);
  }
  return out;
}

async function create(
  ctx: ActionCtx,
  { waits = 0, throttled = 0, noReboot: _, ...job }: CreateJob,
  row: Doc<"resources">,
  config: FleetConfig,
  adapter: FleetAdapter,
): Promise<void> {
  const fail = (reason: string) =>
    ctx.runMutation(internal.resources.markFailed, { ...job, reason });
  const ambiguous = (reason: string) =>
    ctx.runMutation(internal.resources.markAmbiguous, { ...job, reason });

  let access: Access;
  try {
    access = await forAccount(ctx, config, row.account, "create");
  } catch (e) {
    // An account with no credentials made no provider call: a region
    // create goes on to its next candidate, whatever the provider's
    // failover matchers (`failOver` still keeps an IP pin's rule).
    if (
      row.region !== undefined &&
      fleetErrorData(e)?.code === "NOT_CONFIGURED"
    ) {
      await ctx.runMutation(internal.resources.failOver, {
        ...job,
        reason: describeError(e, []),
      });
      return;
    }
    await fail(describeError(e, []));
    return;
  }
  const secrets = accessSecrets(access);
  const actx = adapterContext(access, secrets);

  const prepared = await prepare(ctx, row, config, adapter, actx, secrets);
  if ("failed" in prepared) {
    await fail(prepared.failed);
    return;
  }
  if ("wait" in prepared) {
    if (waits + 1 >= MAX_WAITS) {
      await fail(`gave up waiting: ${prepared.wait}`);
    } else {
      await enqueueCreate(
        ctx,
        row.provider,
        { ...job, waits: waits + 1, ...(throttled > 0 ? { throttled } : {}) },
        waitDelay(),
      );
    }
    return;
  }
  const caps = adapter.capabilities;

  // The booted token: only its hash leaves this action. None without a
  // `bootUrlBase`: the server has nowhere to send it, so no deadline either.
  const boot =
    config.bootUrlBase === undefined ? undefined : await newBootToken();
  if (boot !== undefined) secrets.push(boot.token);
  const started = await ctx.runMutation(internal.resources.markCreating, {
    ...job,
    ...(boot === undefined ? {} : { tokenHash: boot.tokenHash }),
    firewalls: prepared.firewallRows,
    keyRows: prepared.keyRows,
    // A base image's resolved id goes on the row.
    ...(row.baseImage === undefined ? {} : { image: prepared.image }),
  });
  if (!started) return;

  let bootScript: string | undefined;
  if (config.bootScript) {
    let rendered: unknown;
    try {
      rendered = await renderBootScript(ctx, config, {
        id: row._id,
        tenant: row.tenant ?? null,
        bootedUrl: config.bootUrlBase ?? null,
        bootToken: boot?.token ?? null,
        params: row.bootParams ?? {},
      });
    } catch {
      await fail("bootScript: the boot script callback failed");
      return;
    }
    if (typeof rendered !== "string") {
      await fail("bootScript: the boot script callback returned no text");
      return;
    }
    bootScript = rendered;
    secrets.push(bootScript);
  }

  let server: Awaited<ReturnType<FleetAdapter["servers"]["create"]>>;
  try {
    server = await adapter.servers.create(actx, {
      name: row.name,
      location: row.location ?? "",
      serverType: row.serverType ?? "",
      image: prepared.image,
      ...(bootScript === undefined ? {} : { bootScript }),
      ...(prepared.reservedIp === undefined
        ? {}
        : { reservedIp: prepared.reservedIp }),
      // `afterCreate` firewalls attach in a step after the create.
      firewallIds:
        caps.firewalls && caps.firewalls.attach !== "afterCreate"
          ? prepared.firewallIds
          : [],
      sshKeys: prepared.sshKeys,
      fleetId: row.fleetId,
      token: row.token,
    });
  } catch (e) {
    const outcome = createOutcome(e, adapter, secrets);
    if ("ambiguous" in outcome) {
      await ambiguous(outcome.ambiguous);
    } else if (
      outcome.cls === "rateLimited" &&
      throttled + 1 < CREATE_RATE_LIMIT.maxAttempts
    ) {
      // Refused, so nothing was made: the same row is queued again (back
      // to `requested`, its booted token's hash dropped), never failed
      // over. The next attempt draws a new booted token.
      await ctx.runMutation(internal.resources.requeueThrottled, {
        ...job,
        waits,
        throttled: throttled + 1,
        runAfter: Math.max(
          (outcome.retryAfter ?? 0) * 1000,
          backoffMs(CREATE_RATE_LIMIT, throttled + 1),
        ),
      });
    } else if (
      row.region !== undefined &&
      outcome.cls !== undefined &&
      failsOver(caps, outcome.cls)
    ) {
      // Fails the row and, in the same mutation, writes the next attempt's
      // row and queues its create (carrying only its row id and config hash).
      await ctx.runMutation(internal.resources.failOver, {
        ...job,
        reason: outcome.failed,
      });
    } else {
      await fail(outcome.failed);
    }
    if (!("ambiguous" in outcome) && outcome.cls === "notFound") {
      // A declared firewall or key the create named may be gone at the
      // provider: each is looked up, and one it answers `null` for is
      // forgotten, so the next create makes it afresh. Only once the
      // refusal is recorded (a not-found never fails over), so nothing
      // here can leave the create to be taken as ambiguous.
      const named = [
        ...(caps.firewalls && caps.firewalls.attach !== "afterCreate"
          ? prepared.firewallRows
          : []),
        ...prepared.keyRows,
      ];
      try {
        await forgetGone(ctx, config, adapter, actx, secrets, named, {
          configHash: job.configHash,
          reason: outcome.failed,
        });
      } catch (err) {
        console.warn(
          `[convex-fleet] looking up the declared objects of ${row._id} failed: ${describeError(err, secrets)}`,
        );
      }
    }
    return;
  }

  try {
    await ctx.runMutation(internal.resources.markCreated, {
      ...job,
      providerId: server.providerId,
      ...(server.ipv4 === undefined ? {} : { ip: server.ipv4 }),
      state: server.state,
    });
  } catch (e) {
    // The provider made it; the write failed. Reconciliation finds it.
    await ambiguous(describeError(e, secrets));
  }
}

// ---------------------------------------------------------------------------
// Reserved IPs and images
// ---------------------------------------------------------------------------

/**
 * Creates a `requested` reserved IP or image row's resource: an IP; a
 * snapshot of its `source` server; or a `newObject` copy of its `source`
 * image into its location. A snapshot or copy first reads its source and
 * checks it is this fleet's (a dev deployment holding prod's rows must not
 * reboot prod's server for a snapshot). Outcomes as a server create.
 */
export const createResource = internalAction({
  args: vCreateJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const loaded = await ctx.runQuery(internal.resources.load, {
      rowId: job.rowId,
      configHash: job.configHash,
    });
    if (loaded === null || loaded.row.status !== "requested") return null;
    const { row, config } = loaded;
    const adapter = adapterFor(row.provider);
    await withLease(
      ctx,
      config,
      row,
      () => enqueueCreateResource(ctx, row.provider, job, requeueDelay()),
      () => make(ctx, job, row, config, adapter),
    );
    return null;
  },
});

type Made = { providerId: string; ip?: string; state: string };

async function make(
  ctx: ActionCtx,
  { waits = 0, noReboot, ...job }: CreateJob,
  row: Doc<"resources">,
  config: FleetConfig,
  adapter: FleetAdapter,
): Promise<void> {
  const fail = (reason: string) =>
    ctx.runMutation(internal.resources.markFailed, { ...job, reason });
  const ambiguous = (reason: string) =>
    ctx.runMutation(internal.resources.markAmbiguous, { ...job, reason });

  let access: Access;
  try {
    access = await forAccount(ctx, config, row.account, "create");
  } catch (e) {
    await fail(describeError(e, []));
    return;
  }
  const secrets = accessSecrets(access);
  const actx = adapterContext(access, secrets);
  const ids = { fleetId: row.fleetId, token: row.token };

  // Reads first: a failure here made nothing.
  let call: () => Promise<Made>;
  try {
    call = await plan(ctx, row, config, adapter, actx, ids, noReboot);
  } catch (e) {
    const outcome = readOutcome(e, adapter, secrets);
    if ("failed" in outcome) {
      await fail(outcome.failed);
    } else if (waits + 1 >= MAX_WAITS) {
      await fail(`gave up waiting: ${outcome.wait}`);
    } else {
      await enqueueCreateResource(
        ctx,
        row.provider,
        { ...job, waits: waits + 1, ...(noReboot ? { noReboot } : {}) },
        waitDelay(),
      );
    }
    return;
  }

  const started = await ctx.runMutation(internal.resources.markCreating, job);
  if (!started) return;
  let made: Made;
  try {
    made = await call();
  } catch (e) {
    const outcome = createOutcome(e, adapter, secrets);
    if ("failed" in outcome) await fail(outcome.failed);
    else await ambiguous(outcome.ambiguous);
    return;
  }
  try {
    await ctx.runMutation(internal.resources.markCreated, { ...job, ...made });
  } catch (e) {
    await ambiguous(describeError(e, secrets));
  }
}

function capability(name: string): FleetError {
  return new FleetError(
    "CAPABILITY",
    `this provider's adapter has no ${name}`,
    name,
  );
}

/** The provider call that makes a row's resource, after the reads it needs. */
async function plan(
  ctx: ActionCtx,
  row: Doc<"resources">,
  config: FleetConfig,
  adapter: FleetAdapter,
  actx: AdapterContext,
  ids: { fleetId: string; token: string },
  noReboot: boolean | undefined,
): Promise<() => Promise<Made>> {
  if (row.kind === "reservedIp") {
    const group = adapter.reservedIps;
    if (!group) throw capability("reservedIps");
    return async () => {
      const ip = await group.create(actx, {
        name: row.name,
        location: row.location ?? "",
        ...ids,
      });
      return {
        providerId: ip.providerId,
        ip: ip.ip,
        state: ip.serverId === undefined ? "unattached" : "attached",
      };
    };
  }
  const images = adapter.images;
  if (row.kind !== "image" || row.source === undefined) {
    throw new FleetError("VALIDATION", `a ${row.kind} is not made this way`);
  }
  if (!images) throw capability("images");
  const source = await ctx.runQuery(internal.resources.loadRow, {
    id: row.source,
  });
  if (source?.providerId === undefined) {
    throw new FleetError(
      "NOT_FOUND",
      "the snapshot's or copy's source is gone",
    );
  }
  const sourceId = source.providerId;
  const owned = { fleetId: config.fleetId, rowFleetId: source.fleetId };
  if (source.kind === "server") {
    const found = await adapter.servers.get(actx, sourceId, source.location);
    if (found === null) throw missing(source, "server");
    assertOwned(adapter, "server", found, owned, "snapshotted");
    return async () => {
      const image = await images.snapshot(actx, {
        serverId: sourceId,
        name: row.name,
        location: source.location ?? "",
        ...(noReboot ? { noReboot } : {}),
        ...ids,
      });
      return { providerId: image.providerId, state: image.state };
    };
  }
  const copy = images.copy;
  if (!copy) throw capability("images.copy");
  const found = await images.get(actx, sourceId, source.location);
  if (found === null) throw missing(source, "image");
  assertOwned(adapter, "image", found, owned, "copied");
  return async () => {
    const image = await copy(actx, {
      imageId: sourceId,
      name: row.name,
      from: source.location ?? "",
      to: row.location ?? "",
      ...ids,
    });
    return { providerId: image.providerId, state: image.state };
  };
}

// ---------------------------------------------------------------------------
// The shape of a call on an existing resource
// ---------------------------------------------------------------------------

/**
 * What every pooled call on an existing resource shares (attach, copy,
 * image refresh, firewall update): one of the account's slots
 * (`withLease`; all held → `requeue` shortly), the credentials for
 * `purpose`, then `body` with an adapter context. Every failure ends in
 * `onFailure` with a scrubbed reason: the credentials callback failing,
 * the adapter's refusal (`FleetError`), or a provider class `op` doesn't
 * retry. An account with no credentials (`NOT_CONFIGURED`) ends in
 * `onNotConfigured` instead, where the caller gives one (background
 * work that skips such an account quietly). A class it retries is
 * thrown (scrubbed) for the pool, or queued again for a `Retry-After`
 * through `requeue`; anything else is thrown, scrubbed, for the pool to
 * retry.
 */
export async function runOwned(
  ctx: ActionCtx,
  config: FleetConfig,
  row: SlotHolder,
  a: {
    purpose: CredentialPurpose;
    op: Exclude<RetryOp, "create">;
    requeue: (runAfter: number) => Promise<unknown>;
    onFailure: (reason: string) => Promise<unknown>;
    onNotConfigured?: () => Promise<unknown>;
  },
  body: (actx: AdapterContext, secrets: string[]) => Promise<void>,
): Promise<void> {
  const adapter = adapterFor(row.provider);
  const requeue = async (runAfter: number) => {
    await a.requeue(runAfter);
  };
  await withLease(
    ctx,
    config,
    row,
    () => requeue(requeueDelay()),
    async () => {
      let access: Access;
      try {
        access = await forAccount(ctx, config, row.account, a.purpose);
      } catch (e) {
        if (
          a.onNotConfigured !== undefined &&
          fleetErrorData(e)?.code === "NOT_CONFIGURED"
        ) {
          await a.onNotConfigured();
        } else {
          await a.onFailure(describeError(e, []));
        }
        return;
      }
      const secrets = accessSecrets(access);
      try {
        await body(adapterContext(access, secrets), secrets);
      } catch (e) {
        if (fleetErrorData(e)) {
          await a.onFailure(describeError(e, secrets));
          return;
        }
        if (!isProviderCallError(e)) rethrowScrubbed(e, secrets);
        const failure = await providerFailure(
          e,
          adapter,
          a.op,
          secrets,
          requeue,
        );
        if (failure !== "requeued") await a.onFailure(failure);
      }
    },
  );
}

/**
 * Copies a `sameObject` image to another location: a transfer that keeps
 * the image's id, so the row stays one row (`imageCopied` records where it
 * is held, or is still pending). The image is checked to be this fleet's
 * first.
 */
export const copyImage = internalAction({
  args: vCopyJob,
  returns: v.null(),
  handler: async (ctx, { to, ...job }) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null) return null;
    const { row, config } = loaded;
    const providerId = row.providerId;
    if (row.status !== "created" || providerId === undefined) return null;
    const adapter = adapterFor(row.provider);
    const copied = (a: { held: boolean; failure?: string }) =>
      ctx.runMutation(internal.resources.imageCopied, { ...job, to, ...a });
    const requeue = (runAfter: number) =>
      enqueueCopy(ctx, row.provider, { ...job, to }, runAfter);
    await runOwned(
      ctx,
      config,
      row,
      {
        purpose: "create",
        op: "delete",
        requeue,
        onFailure: (failure) => copied({ held: false, failure }),
      },
      async (actx) => {
        const images = adapter.images;
        if (!images?.copy) throw capability("images.copy");
        const found = await images.get(actx, providerId, row.location);
        if (found === null) {
          if (fresh(row)) {
            await requeue(
              (row.madeAt ?? 0) + CONSISTENCY_WINDOW_MS - Date.now(),
            );
          } else {
            await copied({
              held: false,
              failure: "notFound: the image is gone at the provider",
            });
          }
          return;
        }
        assertOwned(
          adapter,
          "image",
          found,
          { fleetId: config.fleetId, rowFleetId: row.fleetId },
          "copied",
        );
        const image = await images.copy(actx, {
          imageId: providerId,
          name: row.name,
          from: row.location ?? "",
          to,
          fleetId: row.fleetId,
          token: row.token,
        });
        await copied({ held: image.state === "available" });
      },
    );
    return null;
  },
});

/**
 * Reads an image row's state, and whether each location a `sameObject`
 * copy is transferring to holds it yet (`get` there answers once it does).
 * Queued by `reconcile.tick` while an image is pending.
 */
export const refreshImage = internalAction({
  args: vReadJob,
  returns: v.null(),
  handler: async (ctx, { readQueuedAt, ...job }) => {
    const readAt = Date.now();
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null) return null;
    const { row, config } = loaded;
    const providerId = row.providerId;
    const images = adapterFor(row.provider).images;
    if (row.status !== "created" || providerId === undefined || !images) {
      return null;
    }
    await runOwned(
      ctx,
      config,
      row,
      {
        purpose: "read",
        op: "read",
        requeue: async (runAfter) => {
          if (readQueuedAt === undefined) {
            await enqueueRefresh(ctx, row.provider, job, runAfter);
          } else {
            await ctx.runMutation(internal.resources.requeueRead, {
              ...job,
              queuedAt: readQueuedAt,
              runAfter,
              via: "image",
            });
          }
        },
        onFailure: (reason) =>
          ctx.runMutation(internal.resources.noteFailure, {
            ...job,
            reason,
            ...(readQueuedAt === undefined ? {} : { readQueuedAt, readAt }),
          }),
      },
      async (actx) => {
        const image = await images.get(actx, providerId, row.location);
        const state = image?.state ?? null;
        const held: string[] = [];
        for (const at of row.pendingLocations ?? []) {
          const there = await images.get(actx, providerId, at);
          if (there?.state === "available") held.push(at);
        }
        // Not listed just after it was made: `tick` reads it again.
        if (state === null && fresh(row)) return;
        await ctx.runMutation(internal.resources.imageRefreshed, {
          ...job,
          state,
          held,
        });
      },
    );
    return null;
  },
});

/** What a by-id read found of a live resource, whatever its kind. */
type Read = { carrier: Carrier | null; state: string; ip?: string };

/** A live row's resource, read by its provider id through the kind's own group. */
async function readOne(
  adapter: FleetAdapter,
  row: Doc<"resources">,
  providerId: string,
  actx: AdapterContext,
): Promise<Read | null> {
  const at = row.location;
  if (row.kind === "server") {
    const s = await adapter.servers.get(actx, providerId, at);
    return s === null
      ? null
      : {
          carrier: s.carrier,
          state: s.state,
          ...(s.ipv4 === undefined ? {} : { ip: s.ipv4 }),
        };
  }
  if (row.kind === "reservedIp" && adapter.reservedIps) {
    const ip = await adapter.reservedIps.get(actx, providerId, at);
    return ip === null
      ? null
      : {
          carrier: ip.carrier,
          state: ip.serverId === undefined ? "unattached" : "attached",
          ip: ip.ip,
        };
  }
  if (row.kind === "image" && adapter.images) {
    const image = await adapter.images.get(actx, providerId, at);
    return image === null
      ? null
      : { carrier: image.carrier, state: image.state };
  }
  const other = await kindOps(adapter, row.kind).get(actx, providerId, at);
  return other === null ? null : { carrier: other.carrier, state: "present" };
}

/**
 * Why a found resource isn't provably this row's (`FOREIGN`, scrubbed), by
 * the rule `power` and `delete` apply (`assertOwned`): its carrier must
 * name the row's fleet, unless its kind carries none here, when the row's
 * own fleet id decides, adopted rows included. `null` when it is.
 */
function notOwned(
  adapter: FleetAdapter,
  row: Doc<"resources">,
  providerId: string,
  carrier: Carrier | null,
  secrets: string[],
): string | null {
  try {
    assertOwned(
      adapter,
      row.kind,
      { providerId, carrier },
      { fleetId: row.fleetId, rowFleetId: row.fleetId },
      "refreshed",
    );
    return null;
  } catch (e) {
    return describeError(e, secrets);
  }
}

/**
 * A `refresh`'s read of a `created` (or `booted`) row's resource by its
 * provider id, holding one of the account's slots; what it found goes to
 * `resources.observedRead`. A refusal is noted on the row. Queued again
 * (a full lease, a long `Retry-After`), it stamps the row anew, so this
 * job's end doesn't clear the stamp of the read still to come.
 */
export const read = internalAction({
  args: { ...vJob, queuedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { queuedAt, ...job }) => {
    const startedAt = Date.now();
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null) return null;
    const { row, config } = loaded;
    const providerId = row.providerId;
    if (
      (row.status !== "created" && row.status !== "booted") ||
      providerId === undefined
    ) {
      return null;
    }
    const adapter = adapterFor(row.provider);
    await runOwned(
      ctx,
      config,
      row,
      {
        purpose: "read",
        op: "read",
        requeue: (runAfter) =>
          ctx.runMutation(internal.resources.requeueRead, {
            ...job,
            queuedAt,
            runAfter,
          }),
        onFailure: (reason) =>
          ctx.runMutation(internal.resources.noteFailure, {
            ...job,
            reason,
            readQueuedAt: queuedAt,
            readAt: startedAt,
          }),
      },
      async (actx, secrets) => {
        // Anything recorded on the row after this (a power call's result,
        // a newer read) is newer than what this read sees.
        const readAt = Date.now();
        const read = await readOne(adapter, row, providerId, actx);
        const foreign =
          read === null
            ? null
            : notOwned(adapter, row, providerId, read.carrier, secrets);
        await ctx.runMutation(internal.resources.observedRead, {
          ...job,
          providerId,
          readAt,
          queuedAt,
          found:
            read === null
              ? null
              : foreign !== null
                ? { foreign }
                : defined({ state: read.state, ip: read.ip }),
        });
      },
    );
    return null;
  },
});

// ---------------------------------------------------------------------------
// Declared objects deleted at the provider
// ---------------------------------------------------------------------------

/**
 * A row `ensure` reuses (`claim`'s ready rows) under `config`: a firewall
 * or key row of its fleet, not adopted, `created` with a provider id, whose
 * declaration `config` still holds (the firewall by name; the key in its
 * set). Only such a row is forgotten when its object is confirmed gone
 * (`forgetMissing`), a protected one too, as the object is gone either
 * way; one no longer declared is only reported, as it would never be made
 * again.
 */
export async function reusedDeclared(
  row: Doc<"resources">,
  config: Pick<FleetConfig, "fleetId" | "firewalls" | "keySets">,
): Promise<boolean> {
  if (
    (row.kind !== "firewall" && row.kind !== "sshKey") ||
    row.group === undefined ||
    row.adopted ||
    row.fleetId !== config.fleetId ||
    row.status !== "created" ||
    row.providerId === undefined
  ) {
    return false;
  }
  if (row.kind === "firewall") {
    return (config.firewalls ?? []).some((f) => f.name === row.group);
  }
  const set = (config.keySets ?? []).find((k) => k.name === row.group);
  for (const key of set?.publicKeys ?? []) {
    if ((await keyHash(key)) === row.declHash) return true;
  }
  return false;
}

/**
 * Reads each declared row's object at the provider; returns the rows the
 * provider answers `null` for. A row made within `CONSISTENCY_WINDOW_MS`
 * is not looked up (the provider may not show it yet), and a read that
 * throws confirms nothing (warned, never rethrown).
 */
export async function goneAtProvider(
  adapter: FleetAdapter,
  actx: AdapterContext,
  rows: Doc<"resources">[],
  secrets: string[],
): Promise<Doc<"resources">[]> {
  const gone: Doc<"resources">[] = [];
  for (const row of rows) {
    if (row.providerId === undefined || fresh(row)) continue;
    try {
      const found = await kindOps(adapter, row.kind).get(
        actx,
        row.providerId,
        row.location,
      );
      if (found === null) gone.push(row);
    } catch (e) {
      console.warn(
        `[convex-fleet] looking up ${row.kind} ${row._id} failed, so it is not taken as gone: ${describeError(e, secrets)}`,
      );
    }
  }
  return gone;
}

/**
 * Of the declared rows `ids` (a create's firewalls and keys), forgets each
 * whose object the provider no longer has (`goneAtProvider`, then
 * `forgetMissing`), with `reason` on its `failure`.
 */
async function forgetGone(
  ctx: ActionCtx,
  config: FleetConfig,
  adapter: FleetAdapter,
  actx: AdapterContext,
  secrets: string[],
  ids: Id<"resources">[],
  a: { configHash: string; reason: string },
): Promise<void> {
  const rows: Doc<"resources">[] = [];
  for (const id of ids) {
    const row = await ctx.runQuery(internal.resources.loadRow, { id });
    if (row !== null && (await reusedDeclared(row, config))) rows.push(row);
  }
  for (const row of await goneAtProvider(adapter, actx, rows, secrets)) {
    await ctx.runMutation(internal.resources.forgetMissing, {
      rowId: row._id,
      configHash: a.configHash,
      providerId: row.providerId as string,
      reason: a.reason,
    });
  }
}

/** Queues the read that confirms a declared row's object is gone (`confirmMissing`). */
export async function enqueueConfirmMissing(
  ctx: MutationCtx,
  row: Doc<"resources">,
  configHash: string,
  reason: string,
): Promise<void> {
  await poolFor(row.provider).enqueueAction(
    ctx,
    internal.calls.confirmMissing,
    {
      rowId: row._id,
      configHash,
      providerId: row.providerId as string,
      reason,
    },
    { retry: RETRY_BEHAVIOR.read },
  );
}

/**
 * The sweep found a declared firewall or key row's object missing from a
 * complete listing, which can briefly leave out one that exists: it is
 * read by its id, and forgotten (`forgetMissing`) only if the provider
 * answers `null`. A refused read confirms nothing.
 */
export const confirmMissing = internalAction({
  args: { ...vJob, providerId: v.string(), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { providerId, reason, ...job }) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null) return null;
    const { row, config } = loaded;
    if (!(await reusedDeclared(row, config)) || row.providerId !== providerId) {
      return null;
    }
    await runOwned(
      ctx,
      config,
      row,
      {
        purpose: "read",
        op: "read",
        requeue: (runAfter) =>
          poolFor(row.provider).enqueueAction(
            ctx,
            internal.calls.confirmMissing,
            { ...job, providerId, reason },
            { retry: RETRY_BEHAVIOR.read, runAfter },
          ),
        onFailure: async (failure) => {
          console.warn(
            `[convex-fleet] looking up ${row.kind} ${row._id} failed, so it is not taken as gone: ${failure}`,
          );
        },
      },
      async (actx, secrets) => {
        const gone = await goneAtProvider(
          adapterFor(row.provider),
          actx,
          [row],
          secrets,
        );
        if (gone.length > 0) {
          await ctx.runMutation(internal.resources.forgetMissing, {
            ...job,
            providerId,
            reason,
          });
        }
      },
    );
    return null;
  },
});

// ---------------------------------------------------------------------------
// Attach after create
// ---------------------------------------------------------------------------

/** Whether a server's reserved IP attaches in a step after its create. */
export function ipAfterReady(
  row: Pick<Doc<"resources">, "reservedIp" | "provider">,
): boolean {
  const ips = adapterFor(row.provider).capabilities.reservedIps;
  return (
    row.reservedIp !== undefined && ips !== false && ips.attach === "afterReady"
  );
}

/** Whether a server's declared firewalls attach in a step after its create. */
export function firewallsAfterCreate(
  row: Pick<Doc<"resources">, "firewalls" | "provider">,
): boolean {
  const fws = adapterFor(row.provider).capabilities.firewalls;
  return (
    (row.firewalls?.length ?? 0) > 0 &&
    fws !== false &&
    fws.attach === "afterCreate"
  );
}

/**
 * Attaches what a `created` server could not take in its create call, one
 * step per job: its `afterCreate` firewalls (`step: "firewalls"`, which
 * queues the IP step after it), then its `afterReady` reserved IP
 * (`step: "reservedIp"`). Each is checked to be this fleet's first
 * (attaching another fleet's IP would move it). An IP the provider already
 * shows on this server (an earlier attach whose reply was lost) is marked
 * attached without a call. A refusal leaves the
 * server `created`, with the reason on its `failure`, and raises the
 * step's event: `firewallAttachFailed`, or the reserved IP's
 * `attachFailed`. A busy or failing provider is retried by the
 * pool (`attachDone` takes over when retries run out).
 */
export const attach = internalAction({
  args: vAttachJob,
  returns: v.null(),
  handler: async (ctx, { step, firewall, replaces, ...job }) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null) return null;
    const { row, config } = loaded;
    const serverId = row.providerId;
    const swap = defined({ firewall, replaces });
    if (
      row.kind !== "server" ||
      (row.status !== "created" && row.status !== "booted") ||
      serverId === undefined
    ) {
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
        requeue: (runAfter) =>
          enqueueAttach(ctx, row.provider, { ...job, step, ...swap }, runAfter),
        onFailure: (reason) =>
          ctx.runMutation(internal.resources.attachFailed, {
            ...job,
            reason,
            step,
            ...swap,
            ...(step === "reservedIp" && row.reservedIp !== undefined
              ? { reservedIp: row.reservedIp }
              : {}),
          }),
      },
      async (actx) => {
        if (step === "firewall") {
          await reattach(ctx, config, adapter, actx, row, serverId, swap);
          return;
        }
        if (step === "firewalls") {
          const firewalls = adapter.firewalls;
          if (firewalls && firewallsAfterCreate(row)) {
            for (const id of row.firewalls ?? []) {
              const fw = await ctx.runQuery(internal.resources.loadRow, { id });
              if (fw?.providerId === undefined) continue;
              // Forgotten as missing: its re-make attaches the new one.
              if (fw.status === "deleted" && fw.observed?.missing) continue;
              const found = await firewalls.get(
                actx,
                fw.providerId,
                fw.location,
              );
              // A miss just after the firewall was made is retried (thrown).
              if (found === null) throw missing(fw, `firewall ${fw._id}`);
              assertOwned(
                adapter,
                "firewall",
                found,
                { fleetId: config.fleetId, rowFleetId: fw.fleetId },
                "attached",
              );
              await firewalls.attach(
                actx,
                fw.providerId,
                serverId,
                fw.location,
              );
            }
          }
          if (ipAfterReady(row)) {
            await enqueueAttach(ctx, row.provider, {
              ...job,
              step: "reservedIp",
            });
          }
          return;
        }
        const ips = adapter.reservedIps;
        if (
          row.reservedIp === undefined ||
          !ips?.attach ||
          !ipAfterReady(row)
        ) {
          return;
        }
        const ip = await ctx.runQuery(internal.resources.loadRow, {
          id: row.reservedIp,
        });
        if (ip?.providerId === undefined) {
          throw new FleetError("NOT_FOUND", "the reserved IP's row is gone");
        }
        const found = await ips.get(actx, ip.providerId, ip.location);
        // A miss just after the IP was made is retried (thrown).
        if (found === null) throw missing(ip, "reserved IP");
        assertOwned(
          adapter,
          "reservedIp",
          found,
          { fleetId: config.fleetId, rowFleetId: ip.fleetId },
          "attached",
        );
        // Read again on every retry: an attach whose reply was lost has
        // already taken effect, and providers refuse attaching an IP to
        // the server that holds it. It is recorded, not sent again.
        if (found.serverId !== serverId) {
          await ips.attach(actx, ip.providerId, serverId, ip.location);
        }
        await ctx.runMutation(internal.resources.markAttached, {
          ...job,
          reservedIp: ip._id,
        });
      },
    );
    return null;
  },
});

/**
 * The `firewall` step: attaches the firewall made again (`firewall`, its
 * new row) to a server that listed the missing one (`replaces`), after
 * checking it is this fleet's, then swaps the row in the server's
 * `firewalls` (`firewallReattached`). A server that already lists the new
 * row (an earlier try landed) has nothing to do. It never queues the
 * reserved IP's step.
 */
async function reattach(
  ctx: ActionCtx,
  config: FleetConfig,
  adapter: FleetAdapter,
  actx: AdapterContext,
  row: Doc<"resources">,
  serverId: string,
  swap: { firewall?: Id<"resources">; replaces?: Id<"resources"> },
): Promise<void> {
  const group = adapter.firewalls;
  const { firewall, replaces } = swap;
  if (!group || firewall === undefined || replaces === undefined) return;
  if (!(row.firewalls ?? []).includes(replaces)) return;
  const fw = await ctx.runQuery(internal.resources.loadRow, { id: firewall });
  if (fw?.status !== "created" || fw.providerId === undefined) {
    throw new FleetError("NOT_FOUND", "the firewall made again is gone");
  }
  const found = await group.get(actx, fw.providerId, fw.location);
  // A miss just after the firewall was made is retried (thrown).
  if (found === null) throw missing(fw, `firewall ${fw._id}`);
  assertOwned(
    adapter,
    "firewall",
    found,
    { fleetId: config.fleetId, rowFleetId: fw.fleetId },
    "attached",
  );
  await group.attach(actx, fw.providerId, serverId, fw.location);
  await ctx.runMutation(internal.resources.firewallReattached, {
    rowId: row._id,
    firewall,
    replaces,
  });
}

// ---------------------------------------------------------------------------
// Firewalls made again
// ---------------------------------------------------------------------------

/**
 * A firewall made again's job: the missing row, under the config that
 * forgot it; `server` when only that server is to be re-attached (one that
 * became `created` after the row went).
 */
export const vRemakeJob = {
  ...vJob,
  waits: v.optional(v.number()),
  server: v.optional(v.id("resources")),
};
type RemakeJob = Job & { waits?: number; server?: Id<"resources"> };
const vRemakeContext = v.object({
  ...vJob,
  server: v.optional(v.id("resources")),
});

/**
 * Queues the job that makes a declared firewall again for the servers that
 * list its missing row (`remakeFirewall`), retried as a read; retries that
 * run out are taken as a failed re-make (`remakeDone`).
 */
export async function enqueueRemake(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: RemakeJob,
  runAfter?: number,
): Promise<void> {
  const { waits: _, ...context } = job;
  await poolFor(provider).enqueueAction(
    ctx,
    internal.calls.remakeFirewall,
    job,
    {
      retry: RETRY_BEHAVIOR.read,
      onComplete: internal.calls.remakeDone,
      context,
      ...(runAfter === undefined ? {} : { runAfter }),
    },
  );
}

/**
 * The live servers (`created`, then `booted`) that list the missing
 * firewall row `old`; when `server` is named, that row alone is read, and
 * taken only if it is live and lists `old`.
 */
export async function listingServers(
  ctx: Pick<ActionCtx, "runQuery">,
  old: Doc<"resources">,
  server: Id<"resources"> | undefined,
): Promise<Id<"resources">[]> {
  if (server !== undefined) {
    const row = await ctx.runQuery(internal.resources.loadRow, { id: server });
    const live = row?.status === "created" || row?.status === "booted";
    return live && (row?.firewalls ?? []).includes(old._id) ? [server] : [];
  }
  const servers: Id<"resources">[] = [];
  for (const status of ["created", "booted"] as const) {
    let cursor: string | null = null;
    for (;;) {
      const page: {
        ids: Id<"resources">[];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(internal.resources.serversListing, {
        account: old.account,
        firewall: old._id,
        status,
        cursor,
      });
      servers.push(...page.ids);
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
  }
  return servers;
}

/** How a firewall re-make that failed starts its reason (the server's `failure` is `attach: ` and that). */
export const REMAKE_FAILED = "the firewall could not be made again: ";

/**
 * A re-make that failed: `firewallAttachFailed` on each server, through
 * `attachFailed` (which passes over a server no longer live).
 */
async function remakeFailed(
  ctx: ActionCtx,
  servers: Id<"resources">[],
  a: { configHash: string; replaces: Id<"resources"> },
  reason: string,
): Promise<void> {
  for (const rowId of servers) {
    await ctx.runMutation(internal.resources.attachFailed, {
      rowId,
      configHash: a.configHash,
      reason: `${REMAKE_FAILED}${reason}`,
      step: "firewall",
      replaces: a.replaces,
    });
  }
}

/**
 * A declared firewall row forgotten as missing (`forgetMissing`): if live
 * servers (`created` or `booted`) still list it, the firewall is made
 * again at once (`ensure`, under the job's config) and attached to each,
 * one `firewall` attach job per server. While another create is making it
 * (or its outcome is unknown) the job waits, as a create does, up to
 * `MAX_WAITS` times. A re-make that fails, waits too long or runs out of
 * retries raises `firewallAttachFailed` on each of those servers (their
 * `failure` reads `attach: the firewall could not be made again: …`); they
 * keep the old row, and the app's next create makes the firewall afresh.
 */
export const remakeFirewall = internalAction({
  args: vRemakeJob,
  returns: v.null(),
  handler: async (ctx, { waits = 0, server, ...job }) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null) return null;
    const { row: old, config } = loaded;
    const name = old.group;
    // No longer declared under this config: nothing to make (it is never
    // forgotten so, but a server's own create config may lag).
    if (
      old.kind !== "firewall" ||
      old.status !== "deleted" ||
      !name ||
      !(config.firewalls ?? []).some((f) => f.name === name)
    ) {
      return null;
    }
    const servers = await listingServers(ctx, old, server);
    if (servers.length === 0) return null;
    const failAll = (reason: string) =>
      remakeFailed(
        ctx,
        servers,
        { configHash: job.configHash, replaces: old._id },
        reason,
      );
    const only = server === undefined ? {} : { server };
    const adapter = adapterFor(old.provider);
    await runOwned(
      ctx,
      config,
      old,
      {
        purpose: "create",
        op: "read",
        requeue: (runAfter) =>
          enqueueRemake(
            ctx,
            old.provider,
            { ...job, ...only, waits },
            runAfter,
          ),
        onFailure: failAll,
      },
      async (actx, secrets) => {
        const got = await ensure(
          { ctx, config, adapter, actx, secrets },
          "firewall",
          name,
          old.account,
          old.location ?? "",
        );
        if (got.kind === "failed") {
          await failAll(got.reason);
        } else if (got.kind === "wait") {
          if (waits + 1 >= MAX_WAITS) {
            await failAll(`gave up waiting: ${got.reason}`);
          } else {
            await enqueueRemake(
              ctx,
              old.provider,
              { ...job, ...only, waits: waits + 1 },
              waitDelay(),
            );
          }
        } else {
          const firewall = got.rows[0];
          if (firewall === undefined) return;
          for (const rowId of servers) {
            await enqueueAttach(ctx, old.provider, {
              rowId,
              configHash: job.configHash,
              step: "firewall",
              firewall,
              replaces: old._id,
            });
          }
        }
      },
    );
    return null;
  },
});

/** The pool's verdict on a re-make: retries that ran out (or a cancel) fail it (`remakeGaveUp`). */
export const remakeDone = internalMutation({
  args: vOnCompleteArgs(vRemakeContext),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const reason =
      result.kind === "failed"
        ? `the job ran out of retries: ${result.error}`.slice(0, 1000)
        : "the job was canceled";
    await ctx.scheduler.runAfter(0, internal.calls.remakeGaveUp, {
      ...context,
      reason,
    });
    return null;
  },
});

/** A re-make given up on: `firewallAttachFailed` on each server still listing the row. */
export const remakeGaveUp = internalAction({
  args: { ...vRemakeContext.fields, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { reason, server, ...job }) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null || loaded.row.status !== "deleted") return null;
    const servers = await listingServers(ctx, loaded.row, server);
    await remakeFailed(
      ctx,
      servers,
      { configHash: job.configHash, replaces: loaded.row._id },
      reason,
    );
    return null;
  },
});

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

/**
 * Deletes a `deleting` row's resource, only if it is provably this
 * deployment's (`deleteOwned`, with the fleet id of the config the job
 * carries). Gone already is deleted. Another fleet's is refused: the row
 * returns to its previous status and `deleteRefused` is raised. A busy,
 * throttled or failing provider is retried by the pool; any other refusal,
 * or retries running out (`deleteDone`), raises `deleteStuck` and is
 * rechecked slowly by `reconcile.tick`.
 */
const deleteResource = internalAction({
  args: vDeleteJob,
  returns: v.null(),
  handler: async (ctx, { requeues = 0, ...job }) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null || loaded.row.status !== "deleting") return null;
    const { row, config } = loaded;
    const adapter = adapterFor(row.provider);
    const stuck = (reason: string) =>
      ctx.runMutation(internal.resources.deleteStuck, { ...job, reason });
    /**
     * Queues this delete again for `runAfter`, moving `nextCheckAt` past it.
     * A wait the provider asked for (`reason`) counts as an attempt: past
     * `DELETE_ATTEMPTS` the delete is stuck instead. A full lease doesn't.
     */
    const again = async (runAfter: number, reason?: string) => {
      const counted = reason === undefined ? 0 : 1;
      if (reason !== undefined && requeues + 1 >= DELETE_ATTEMPTS) {
        await stuck(reason);
        return;
      }
      await ctx.runMutation(internal.resources.deferCheck, {
        ...job,
        status: "deleting",
        runAfter,
      });
      await enqueueDelete(
        ctx,
        row.provider,
        { ...job, requeues: requeues + counted },
        runAfter,
      );
    };
    await withLease(
      ctx,
      config,
      row,
      () => again(requeueDelay()),
      async () => {
        let access: Access;
        try {
          access = await forAccount(ctx, config, row.account, "delete");
        } catch (e) {
          await stuck(describeError(e, []));
          return;
        }
        const secrets = accessSecrets(access);
        let outcome: "deleted" | "missing" = "missing";
        try {
          if (row.providerId !== undefined) {
            outcome = await deleteOwned(
              adapter,
              row.kind,
              adapterContext(access, secrets),
              {
                id: row.providerId,
                ...(row.location === undefined
                  ? {}
                  : { location: row.location }),
                fleetId: config.fleetId,
                rowFleetId: row.fleetId,
              },
            );
          }
        } catch (e) {
          if (fleetErrorData(e)) {
            await ctx.runMutation(internal.resources.refuseDelete, {
              ...job,
              reason: describeError(e, secrets),
            });
            return;
          }
          if (!isProviderCallError(e)) rethrowScrubbed(e, secrets);
          const failure = await providerFailure(
            e,
            adapter,
            "delete",
            secrets,
            again,
          );
          if (failure !== "requeued") await stuck(failure);
          return;
        }
        // Missing just after the provider made it may only be not listed yet.
        const wait =
          outcome === "missing" && row.madeAt !== undefined
            ? row.madeAt + CONSISTENCY_WINDOW_MS - Date.now()
            : 0;
        if (wait > 0) {
          await again(
            wait,
            "notFound: the provider did not list it yet, just after making it",
          );
          return;
        }
        await ctx.runMutation(internal.resources.markDeleted, job);
      },
    );
    return null;
  },
});

export { deleteResource as delete };

// ---------------------------------------------------------------------------
// Power
// ---------------------------------------------------------------------------

/**
 * Powers a server on or off, or reboots it, after checking it is this
 * deployment's as a delete does (a dev deployment holding prod's rows must
 * not switch prod off). The observed state follows; a refusal is recorded
 * on the row's `failure`.
 */
export const power = internalAction({
  args: { ...vJob, action: vPowerAction },
  returns: v.null(),
  handler: async (ctx, { action, ...job }) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null) return null;
    const { row, config } = loaded;
    if (row.providerId === undefined) return null;
    if (row.status !== "created" && row.status !== "booted") return null;
    const providerId = row.providerId;
    const adapter = adapterFor(row.provider);
    const note = (reason: string) =>
      ctx.runMutation(internal.resources.noteFailure, { ...job, reason });
    const requeue = (runAfter: number) =>
      enqueuePower(ctx, row.provider, { ...job, action }, runAfter);
    await withLease(
      ctx,
      config,
      row,
      () => requeue(requeueDelay()),
      async () => {
        let access: Access;
        try {
          access = await forAccount(ctx, config, row.account, "power");
        } catch (e) {
          await note(describeError(e, []));
          return;
        }
        const secrets = accessSecrets(access);
        const actx = adapterContext(access, secrets);
        try {
          const powerCall = adapter.servers.power;
          if (!powerCall) {
            await note("CAPABILITY: this provider's adapter has no power");
            return;
          }
          const found = await adapter.servers.get(
            actx,
            providerId,
            row.location,
          );
          if (found === null) {
            await note("notFound: the server is gone at the provider");
            return;
          }
          assertOwned(
            adapter,
            row.kind,
            found,
            { fleetId: config.fleetId, rowFleetId: row.fleetId },
            "powered",
          );
          await powerCall(actx, providerId, action, row.location);
        } catch (e) {
          if (fleetErrorData(e)) {
            await note(describeError(e, secrets));
            return;
          }
          if (!isProviderCallError(e)) rethrowScrubbed(e, secrets);
          const failure = await providerFailure(
            e,
            adapter,
            "delete",
            secrets,
            requeue,
          );
          if (failure !== "requeued") await note(failure);
          return;
        }
        await ctx.runMutation(internal.resources.setObserved, {
          ...job,
          state: action === "off" ? "off" : "running",
        });
      },
    );
    return null;
  },
});
