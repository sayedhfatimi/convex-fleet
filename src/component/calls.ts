import { Workpool } from "@convex-dev/workpool";
import { v } from "convex/values";
import { assertOwned, deleteOwned } from "../providers/guard.js";
import { adapterFor } from "../providers/registry.js";
import type { AdapterContext, FleetAdapter } from "../providers/types.js";
import {
  isProviderCallError,
  ProviderCallError,
  RETRY_BEHAVIOR,
  type RetryBehavior,
  type RetryOp,
  retryPolicy,
  settle,
} from "../shared/classify.js";
import { base64url, sha256Hex } from "../shared/hash.js";
import type {
  FleetConfig,
  ProviderCredentials,
  ProviderName,
} from "../shared/types.js";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  type MutationCtx,
} from "./_generated/server.js";
import {
  callHandle,
  clean,
  credentialSecrets,
  describeError,
  fleetErrorData,
  forAccount,
} from "./credentials.js";
import { capOf } from "./leases.js";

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

const DELETE_ATTEMPTS = (RETRY_BEHAVIOR.delete as RetryBehavior).maxAttempts;

type EnqueueCtx = MutationCtx | ActionCtx;

/** A create: never retried by the pool (its outcome may be ambiguous). */
export async function enqueueCreate(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: Job,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.calls.createServer, job, {
    retry: RETRY_BEHAVIOR.create,
    onComplete: internal.resources.createDone,
    context: job,
    ...(runAfter === undefined ? {} : { runAfter }),
  });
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

/** What an adapter call gets: these credentials, the action's `fetch`, and a scrubbed `warn`. */
export function adapterContext(
  credentials: ProviderCredentials,
  secrets: string[],
): AdapterContext {
  return {
    credentials,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      fetch(input, init)) as typeof fetch,
    now: Date.now(),
    warn: (message) =>
      console.warn(`[convex-fleet] ${clean(message, secrets)}`),
  };
}

/**
 * Runs `run` holding one of the row's account slots, released after. With
 * every slot held, it calls `requeue` instead (the job queues itself again,
 * carrying only its row id and config hash) and returns.
 */
export async function withLease(
  ctx: ActionCtx,
  config: FleetConfig,
  row: Doc<"resources">,
  requeue: () => Promise<void>,
  run: () => Promise<void>,
): Promise<void> {
  const holder = `${row._id}:${base64url(crypto.getRandomValues(new Uint8Array(9)))}`;
  const lease = { account: row.account, holder };
  const got = await ctx.runMutation(internal.leases.acquire, {
    ...lease,
    cap: capOf(config, row.account),
  });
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

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Creates a `requested` row's server. In order: a lease, the credentials,
 * the booted token (only its hash is stored, as the row becomes `creating`),
 * the app's boot script (rendered here, never passed or stored), then the
 * provider call. A provider refusal fails the row; a reply that never came,
 * a transient or unknown error, or a failure after the call leaves it
 * `unknown`, for reconciliation to find by its token (`failed` as
 * `unverifiable` where the kind carries no token).
 */
export const createServer = internalAction({
  args: vJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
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

async function create(
  ctx: ActionCtx,
  job: Job,
  row: Doc<"resources">,
  config: FleetConfig,
  adapter: FleetAdapter,
): Promise<void> {
  const fail = (reason: string) =>
    ctx.runMutation(internal.resources.markFailed, { ...job, reason });
  const ambiguous = (reason: string) =>
    ctx.runMutation(internal.resources.markAmbiguous, { ...job, reason });

  let credentials: ProviderCredentials;
  try {
    credentials = await forAccount(ctx, config, row.account, "create");
  } catch (e) {
    await fail(describeError(e, []));
    return;
  }
  const secrets = credentialSecrets(credentials);

  // The booted token: only its hash leaves this action.
  const bootToken = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const bootedUrl = `${config.bootUrlBase}?t=${bootToken}`;
  secrets.push(bootToken, bootedUrl);
  const started = await ctx.runMutation(internal.resources.markCreating, {
    ...job,
    tokenHash: await sha256Hex(bootToken),
  });
  if (!started) return;

  let bootScript: string | undefined;
  if (config.bootScript) {
    let rendered: unknown;
    try {
      rendered = await callHandle(ctx, config.bootScript, {
        id: row._id,
        tenant: row.tenant ?? null,
        bootedUrl,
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
    server = await adapter.servers.create(
      adapterContext(credentials, secrets),
      {
        name: row.name,
        location: row.location ?? "",
        serverType: row.serverType ?? "",
        image: row.image ?? "",
        ...(bootScript === undefined ? {} : { bootScript }),
        firewallIds: [],
        sshKeys: { providerIds: [], inline: [] },
        fleetId: row.fleetId,
        token: row.token,
      },
    );
  } catch (e) {
    if (fleetErrorData(e)) {
      // The adapter refused before any request.
      await fail(describeError(e, secrets));
    } else if (isProviderCallError(e)) {
      const err = scrubbed(e, secrets);
      const cls = adapter.classify(err);
      if (cls === "transient" || cls === "unknown") {
        await ambiguous(`${cls}: ${err.message}`);
      } else {
        await fail(`${cls}: ${err.message}`);
      }
    } else {
      await ambiguous(describeError(e, secrets));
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
        let credentials: ProviderCredentials;
        try {
          credentials = await forAccount(ctx, config, row.account, "delete");
        } catch (e) {
          await stuck(describeError(e, []));
          return;
        }
        const secrets = credentialSecrets(credentials);
        let outcome: "deleted" | "missing" = "missing";
        try {
          if (row.providerId !== undefined) {
            outcome = await deleteOwned(
              adapter,
              row.kind,
              adapterContext(credentials, secrets),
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
        let credentials: ProviderCredentials;
        try {
          credentials = await forAccount(ctx, config, row.account, "power");
        } catch (e) {
          await note(describeError(e, []));
          return;
        }
        const secrets = credentialSecrets(credentials);
        const actx = adapterContext(credentials, secrets);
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
