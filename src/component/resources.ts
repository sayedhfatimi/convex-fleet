import { vOnCompleteArgs } from "@convex-dev/workpool";
import {
  paginationOptsValidator,
  type WithoutSystemFields,
} from "convex/server";
import { v } from "convex/values";
import { adapterFor } from "../providers/registry.js";
import {
  assertFleetId,
  nameWithCarrier,
  newRowToken,
} from "../shared/tokens.js";
import {
  type Cost,
  type FleetConfig,
  FleetError,
  type ResourceInfo,
} from "../shared/types.js";
import {
  vBootParams,
  vFleetConfig,
  vResourceInfo,
  vResourceKind,
  vResourceStatus,
} from "../shared/validators.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server.js";
import {
  enqueueCreate,
  enqueueDelete,
  enqueuePower,
  vJob,
  vPowerAction,
} from "./calls.js";
import { accountOf, configByHash, recordConfig } from "./config.js";
import { emit } from "./events.js";

// ---------------------------------------------------------------------------
// When rows are looked at again (`nextCheckAt`, read by `reconcile.tick`)
// ---------------------------------------------------------------------------

/** A `creating` row this old is dead (an action runs at most 10 minutes): it becomes `unknown`. */
export const CREATING_STUCK_MS = 15 * 60_000;
/** An `unknown` row is looked up by its token this often. */
export const UNKNOWN_RECHECK_MS = 60_000;
/** A `deleting` row whose delete is in flight is left alone this long. */
export const DELETE_GUARD_MS = 30 * 60_000;
/** A delete that ran out of retries (`deleteStuck`) is tried again after this. */
export const STUCK_RECHECK_MS = 15 * 60_000;

type Row = Doc<"resources">;
type Patch = Partial<WithoutSystemFields<Row>>;

/**
 * Patches a row and, when its status changes, raises a `status` event
 * through `config`'s `onEvent`.
 */
export async function transition(
  ctx: MutationCtx,
  row: Row,
  patch: Patch,
  config: FleetConfig | null,
): Promise<void> {
  await ctx.db.patch(row._id, patch);
  if (patch.status !== undefined && patch.status !== row.status) {
    await emit(ctx, config, {
      type: "status",
      id: row._id,
      status: patch.status,
      previous: row.status,
    });
  }
}

/** A row by an app-supplied id; `NOT_FOUND` if there is none. */
async function rowOf(ctx: Pick<QueryCtx, "db">, id: string): Promise<Row> {
  const rowId = ctx.db.normalizeId("resources", id);
  const row = rowId === null ? null : await ctx.db.get(rowId);
  if (row === null) throw new FleetError("NOT_FOUND", `no resource ${id}`);
  return row;
}

/** Drops `undefined` fields. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, x]) => x !== undefined),
  ) as T;
}

/** A row as callers see it. */
export function toInfo(row: Row): ResourceInfo {
  return defined({
    id: row._id,
    kind: row.kind,
    account: row.account,
    provider: row.provider,
    location: row.location,
    tenant: row.tenant,
    name: row.name,
    status: row.status,
    protected: row.protected,
    adopted: row.adopted,
    providerId: row.providerId,
    group: row.group,
    region: row.region,
    serverType: row.serverType,
    image: row.image,
    reservedIp: row.reservedIp,
    ip: row.ip,
    expiresAt: row.expiresAt,
    costAtCreation: row.costAtCreation,
    createdAt: row.createdAt,
    bootedAt: row.boot?.bootedAt,
    deletedAt: row.deletedAt,
    failure: row.failure,
    observed: row.observed,
  });
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

const DECIMAL = /^\d+(\.\d+)?$/;

/** An app-supplied cost (for gaps in the catalog); its `source` is `"app"`. */
const vAppCost = v.object({
  hourly: v.optional(v.string()),
  monthly: v.optional(v.string()),
  currency: v.string(),
});

/**
 * Registers a server and queues its create: the row (`requested`, with a
 * fresh token) is written here, before any provider call, so an ambiguous
 * create can always be found later. Returns the row's id.
 */
export const createServer = mutation({
  args: {
    config: vFleetConfig,
    account: v.string(),
    location: v.string(),
    serverType: v.string(),
    image: v.string(),
    name: v.string(),
    tenant: v.optional(v.string()),
    bootParams: v.optional(vBootParams),
    reservedIp: v.optional(v.string()),
    firewalls: v.optional(v.array(v.string())),
    keySets: v.optional(v.array(v.string())),
    expiresAt: v.optional(v.number()),
    protected: v.optional(v.boolean()),
    cost: v.optional(vAppCost),
  },
  returns: v.string(),
  handler: async (ctx, { config, ...a }) => {
    assertFleetId(config.fleetId);
    const account = accountOf(config, a.account);
    if (
      a.reservedIp !== undefined ||
      (a.firewalls?.length ?? 0) > 0 ||
      (a.keySets?.length ?? 0) > 0
    ) {
      throw new FleetError(
        "VALIDATION",
        "createServer: reservedIp, firewalls and keySets are not handled yet",
      );
    }
    if (a.name === "") {
      throw new FleetError("VALIDATION", "a server needs a name");
    }
    if (
      a.cost !== undefined &&
      ![a.cost.hourly, a.cost.monthly].every(
        (x) => x === undefined || DECIMAL.test(x),
      )
    ) {
      throw new FleetError("VALIDATION", "a cost is a decimal string");
    }
    const adapter = adapterFor(account.provider);
    const token = newRowToken();
    // Where names carry the fleet id, the name must leave room for it.
    if (adapter.capabilities.carriers.server === "name") {
      nameWithCarrier(a.name, config.fleetId, token);
    }
    await recordConfig(ctx, config);
    const rowId = await ctx.db.insert(
      "resources",
      defined({
        kind: "server" as const,
        account: account.id,
        provider: account.provider,
        configHash: config.hash,
        location: a.location,
        tenant: a.tenant,
        fleetId: config.fleetId,
        token,
        name: a.name,
        status: "requested" as const,
        desired: { present: true, power: "on" as const },
        protected: a.protected ?? false,
        adopted: false,
        expiresAt: a.expiresAt,
        serverType: a.serverType,
        image: a.image,
        bootParams: a.bootParams,
        // The app's own figure, until the catalog gives one at `created`.
        costAtCreation:
          a.cost === undefined
            ? undefined
            : { ...a.cost, source: "app" as const },
        createdAt: Date.now(),
      }),
    );
    await enqueueCreate(ctx, account.provider, {
      rowId,
      configHash: config.hash,
    });
    return rowId;
  },
});

/** A row and the config its job carries, for the pool's actions. */
export const load = internalQuery({
  args: vJob,
  handler: async (ctx, { rowId, configHash }) => {
    const row = await ctx.db.get(rowId);
    const config = await configByHash(ctx, configHash);
    if (row === null || config === null) return null;
    return { row, config };
  },
});

/**
 * `requested` → `creating`, storing the booted token's hash (never the
 * token), just before the provider call; `false` (no call) if the row has
 * moved on (a delete asked for meanwhile made it `deleted`).
 */
export const markCreating = internalMutation({
  args: { ...vJob, tokenHash: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { rowId, configHash, tokenHash }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "requested") return false;
    const now = Date.now();
    await transition(
      ctx,
      row,
      {
        status: "creating",
        boot: { ...row.boot, tokenHash },
        nextCheckAt: now + CREATING_STUCK_MS,
        madeAt: now,
      },
      await configByHash(ctx, configHash),
    );
    return true;
  },
});

/** The cost to record at creation: the catalog's, else the app's, else unknown. */
async function costAtCreation(
  ctx: Pick<QueryCtx, "db">,
  row: Row,
): Promise<Cost> {
  const type =
    row.serverType === undefined
      ? null
      : await ctx.db
          .query("catalogTypes")
          .withIndex("by_account_type", (q) =>
            q.eq("account", row.account).eq("type", row.serverType as string),
          )
          .first();
  const at = type?.locations.find((l) => l.code === row.location);
  if (type && at && (at.hourly !== undefined || at.monthly !== undefined)) {
    return defined({
      hourly: at.hourly,
      monthly: at.monthly,
      currency: type.currency,
      source: "catalog" as const,
    });
  }
  if (row.costAtCreation?.source === "app") return row.costAtCreation;
  return { currency: type?.currency ?? "", source: "unknown" };
}

/**
 * `creating` or `unknown` → `created`, with what the provider reported. A
 * row whose delete was asked for meanwhile goes straight on to `deleting`.
 */
export const markCreated = internalMutation({
  args: {
    ...vJob,
    providerId: v.string(),
    ip: v.optional(v.string()),
    state: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, providerId, ip, state }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "creating" && row?.status !== "unknown") return null;
    const config = await configByHash(ctx, configHash);
    const now = Date.now();
    const patch: Patch = {
      status: "created",
      providerId,
      ip,
      observed: { state, at: now },
      madeAt: now,
      costAtCreation: await costAtCreation(ctx, row),
      nextCheckAt: undefined,
      failure: undefined,
    };
    await transition(ctx, row, patch, config);
    if (!row.desired.present && config !== null) {
      await startDelete(ctx, { ...row, ...patch } as Row, config);
    }
    return null;
  },
});

/** A definite failure: the provider refused, or nothing was called. */
export const markFailed = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (
      row?.status !== "requested" &&
      row?.status !== "creating" &&
      row?.status !== "unknown"
    ) {
      return null;
    }
    await transition(
      ctx,
      row,
      { status: "failed", failure: reason, nextCheckAt: undefined },
      await configByHash(ctx, configHash),
    );
    return null;
  },
});

/**
 * A create whose outcome is not known: `unknown`, looked up by its token
 * from `nextCheckAt`. A kind that carries no token can never be found, so
 * it is `failed` as `unverifiable` instead (the sweep reports such kinds).
 */
export async function becomeAmbiguous(
  ctx: MutationCtx,
  row: Row,
  config: FleetConfig | null,
  reason: string,
): Promise<void> {
  if (adapterFor(row.provider).capabilities.carriers[row.kind] === "none") {
    await transition(
      ctx,
      row,
      {
        status: "failed",
        failure: `unverifiable: the create's outcome is unknown and a ${row.kind} here carries no token to find it by (${reason})`,
        nextCheckAt: undefined,
      },
      config,
    );
    return;
  }
  await transition(
    ctx,
    row,
    {
      status: "unknown",
      failure: `the create's outcome is unknown (${reason})`,
      nextCheckAt: Date.now() + UNKNOWN_RECHECK_MS,
    },
    config,
  );
}

export const markAmbiguous = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "requested" && row?.status !== "creating") return null;
    await becomeAmbiguous(
      ctx,
      row,
      await configByHash(ctx, configHash),
      reason,
    );
    return null;
  },
});

/**
 * The pool's verdict on a create. A job that failed or was canceled ran no
 * catch block (a timeout, a restart): a row it left `requested` or
 * `creating` may or may not have a server, so it becomes `unknown`.
 */
export const createDone = internalMutation({
  args: vOnCompleteArgs(v.object(vJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.rowId);
    if (row?.status !== "requested" && row?.status !== "creating") return null;
    await becomeAmbiguous(
      ctx,
      row,
      await configByHash(ctx, context.configHash),
      `the create job ${result.kind === "failed" ? "failed" : "was canceled"} before it finished`,
    );
    return null;
  },
});

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

/**
 * Starts deleting a row's resource under `config` (the deployment's own,
 * whose fleet id the delete checks):
 * - `created`/`booted` → `deleting`, and the delete is queued;
 * - `requested` or `failed` → `deleted` at once: nothing was made;
 * - `creating`/`unknown` → stays, with `desired.present` false: it is
 *   deleted once it is `created`;
 * - `deleting`/`deleted`: nothing to do.
 */
export async function startDelete(
  ctx: MutationCtx,
  row: Row,
  config: FleetConfig,
): Promise<void> {
  const now = Date.now();
  const desired = { ...row.desired, present: false };
  switch (row.status) {
    case "created":
    case "booted":
      await transition(
        ctx,
        row,
        {
          status: "deleting",
          statusBeforeDelete: row.status,
          desired,
          nextCheckAt: now + DELETE_GUARD_MS,
          failure: undefined,
        },
        config,
      );
      await enqueueDelete(ctx, row.provider, {
        rowId: row._id,
        configHash: config.hash,
      });
      return;
    case "requested":
    case "failed":
      await transition(
        ctx,
        row,
        {
          status: "deleted",
          desired,
          deletedAt: now,
          nextCheckAt: undefined,
          expiresAt: undefined,
        },
        config,
      );
      return;
    case "creating":
    case "unknown":
      await ctx.db.patch(row._id, { desired });
      return;
    case "deleting":
    case "deleted":
      return;
  }
}

/**
 * Deletes a resource: refuses a protected row (`PROTECTED`) and a config
 * with no fleet id (`NO_FLEET_ID`); otherwise `startDelete`.
 */
const deleteResource = mutation({
  args: { config: vFleetConfig, id: v.string() },
  returns: v.null(),
  handler: async (ctx, { config, id }) => {
    assertFleetId(config.fleetId);
    const row = await rowOf(ctx, id);
    if (row.protected) {
      throw new FleetError(
        "PROTECTED",
        `resource ${id} is protected; unprotect it first`,
      );
    }
    await recordConfig(ctx, config);
    await startDelete(ctx, row, config);
    return null;
  },
});

export { deleteResource as delete };

/** `deleting` → `deleted`. */
export const markDeleted = internalMutation({
  args: vJob,
  returns: v.null(),
  handler: async (ctx, { rowId, configHash }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "deleting") return null;
    await transition(
      ctx,
      row,
      {
        status: "deleted",
        deletedAt: Date.now(),
        statusBeforeDelete: undefined,
        nextCheckAt: undefined,
        expiresAt: undefined,
        failure: undefined,
      },
      await configByHash(ctx, configHash),
    );
    return null;
  },
});

/** A delete refused (another fleet's resource, say): back to the status before it, and `deleteRefused`. */
export const refuseDelete = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "deleting") return null;
    const config = await configByHash(ctx, configHash);
    await transition(
      ctx,
      row,
      {
        status: row.statusBeforeDelete ?? "created",
        desired: { ...row.desired, present: true },
        statusBeforeDelete: undefined,
        nextCheckAt: undefined,
        failure: reason,
      },
      config,
    );
    await emit(ctx, config, { type: "deleteRefused", id: row._id, reason });
    return null;
  },
});

async function stuck(
  ctx: MutationCtx,
  row: Row,
  config: FleetConfig | null,
  reason: string,
): Promise<void> {
  await ctx.db.patch(row._id, {
    failure: reason,
    nextCheckAt: Date.now() + STUCK_RECHECK_MS,
  });
  console.warn(`[convex-fleet] the delete of ${row._id} is stuck: ${reason}`);
  await emit(ctx, config, { type: "deleteStuck", id: row._id, reason });
}

/**
 * A delete that can't go on now (the provider refused it for good, or the
 * credentials failed): the row stays `deleting`, `deleteStuck` is raised,
 * and `reconcile.tick` tries again after `STUCK_RECHECK_MS`.
 */
export const deleteStuck = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "deleting") return null;
    await stuck(ctx, row, await configByHash(ctx, configHash), reason);
    return null;
  },
});

/** The pool's verdict on a delete: retries that ran out (or a cancel) are `deleteStuck`, never a silent stop. */
export const deleteDone = internalMutation({
  args: vOnCompleteArgs(v.object(vJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.rowId);
    if (row?.status !== "deleting") return null;
    const reason =
      result.kind === "failed"
        ? `the delete ran out of retries: ${result.error}`.slice(0, 1000)
        : "the delete was canceled";
    await stuck(ctx, row, await configByHash(ctx, context.configHash), reason);
    return null;
  },
});

// ---------------------------------------------------------------------------
// Power, observations and failures
// ---------------------------------------------------------------------------

/** Powers a server on or off, or reboots it; `CAPABILITY` where the provider can't. */
export const power = mutation({
  args: { config: vFleetConfig, id: v.string(), action: vPowerAction },
  returns: v.null(),
  handler: async (ctx, { config, id, action }) => {
    assertFleetId(config.fleetId);
    const row = await rowOf(ctx, id);
    if (row.kind !== "server") {
      throw new FleetError("VALIDATION", `resource ${id} is not a server`);
    }
    const adapter = adapterFor(row.provider);
    if (!adapter.capabilities.power || !adapter.servers.power) {
      throw new FleetError(
        "CAPABILITY",
        "this provider's servers have no power control",
        "power",
      );
    }
    if (row.status !== "created" && row.status !== "booted") {
      throw new FleetError(
        "VALIDATION",
        `resource ${id} is ${row.status}; only a created server can be powered`,
      );
    }
    await recordConfig(ctx, config);
    await ctx.db.patch(row._id, {
      desired: { ...row.desired, power: action === "off" ? "off" : "on" },
    });
    await enqueuePower(ctx, row.provider, {
      rowId: row._id,
      configHash: config.hash,
      action,
    });
    return null;
  },
});

/** What the provider reported of a row's resource, now. */
/**
 * A job that queued itself again (its account's slots all held, or the
 * provider asked it to wait) moves the row's `nextCheckAt` past when it
 * runs (by the status's usual recheck), so `reconcile.tick` starts no
 * second chain for the same row.
 */
export const deferCheck = internalMutation({
  args: { ...vJob, status: vResourceStatus, runAfter: v.number() },
  returns: v.null(),
  handler: async (ctx, { rowId, status, runAfter }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== status) return null;
    const until =
      Date.now() +
      runAfter +
      (status === "deleting" ? DELETE_GUARD_MS : UNKNOWN_RECHECK_MS);
    if ((row.nextCheckAt ?? 0) < until) {
      await ctx.db.patch(rowId, { nextCheckAt: until });
    }
    return null;
  },
});

/** The pool's verdict on a power call: retries that ran out are recorded on the row, never lost. */
export const powerDone = internalMutation({
  args: vOnCompleteArgs(v.object(vJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.rowId);
    if (row === null) return null;
    await ctx.db.patch(row._id, {
      failure:
        result.kind === "failed"
          ? `the power call ran out of retries: ${result.error}`.slice(0, 1000)
          : "the power call was canceled",
    });
    return null;
  },
});

export const setObserved = internalMutation({
  args: { ...vJob, state: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, state }) => {
    const row = await ctx.db.get(rowId);
    if (row === null) return null;
    await ctx.db.patch(rowId, {
      observed: { state, at: Date.now() },
      failure: undefined,
    });
    return null;
  },
});

/** Why a call on a row failed, without changing its status. */
export const noteFailure = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, reason }) => {
    const row = await ctx.db.get(rowId);
    if (row === null) return null;
    await ctx.db.patch(rowId, { failure: reason });
    return null;
  },
});

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export const get = query({
  args: { id: v.string() },
  returns: v.union(vResourceInfo, v.null()),
  handler: async (ctx, { id }) => {
    const rowId = ctx.db.normalizeId("resources", id);
    const row = rowId === null ? null : await ctx.db.get(rowId);
    return row === null ? null : toInfo(row);
  },
});

/**
 * Rows, newest first, through one index each: by `account` and `kind`
 * (and `status`), else by `tenant` (and `kind`), else by `kind`, else all.
 * `status` needs `account` and `kind`.
 */
export const list = query({
  args: {
    tenant: v.optional(v.string()),
    account: v.optional(v.string()),
    kind: v.optional(vResourceKind),
    status: v.optional(vResourceStatus),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(vResourceInfo),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, a) => {
    if (
      a.status !== undefined &&
      (a.account === undefined || a.kind === undefined)
    ) {
      throw new FleetError(
        "VALIDATION",
        "listing by status needs account and kind",
      );
    }
    if (a.account !== undefined && a.kind === undefined) {
      throw new FleetError("VALIDATION", "listing by account needs kind");
    }
    const table = ctx.db.query("resources");
    const { account, kind, tenant, status } = a;
    const ordered =
      account !== undefined && kind !== undefined
        ? table.withIndex("by_account_kind_status", (q) => {
            const k = q.eq("account", account).eq("kind", kind);
            return status === undefined ? k : k.eq("status", status);
          })
        : tenant !== undefined
          ? table.withIndex("by_tenant", (q) =>
              kind === undefined
                ? q.eq("tenant", tenant)
                : q.eq("tenant", tenant).eq("kind", kind),
            )
          : kind !== undefined
            ? table.withIndex("by_kind_created", (q) => q.eq("kind", kind))
            : table;
    const page = await ordered.order("desc").paginate(a.paginationOpts);
    return {
      page: page.page.map(toInfo),
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});
