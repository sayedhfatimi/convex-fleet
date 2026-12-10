import type { WithoutSystemFields } from "convex/server";
import { v } from "convex/values";
import { DEFAULT_BOOT_DEADLINE, type FleetConfig } from "../shared/types.js";
import { parseDuration } from "../shared/units.js";
import { internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  internalMutation,
  type MutationCtx,
  mutation,
  type QueryCtx,
} from "./_generated/server.js";
import { enqueueResolve } from "./calls.js";
import { configByHash } from "./config.js";
import { emit } from "./events.js";
import { transition, UNKNOWN_RECHECK_MS } from "./resources.js";

// The booted signal. Each server create makes a single-use token
// (`newBootToken`, in `shared/tokens.ts`), stores only its SHA-256 on the
// row (as it becomes `creating`), and hands
// `${bootUrlBase}?t=<token>` to the app's `bootScript` handle, in the create
// action only. The server calls that URL once it has booted; the app mounts
// the client's `bootedHandler`, which hashes the token and calls `booted`.
// From `created`, a server has `bootDeadline` to call; one that doesn't
// raises `bootMissed`, once.

type Row = Doc<"resources">;
type Patch = Partial<WithoutSystemFields<Row>>;

/** A booted token's hash: lower-case hex SHA-256. */
const TOKEN_HASH = /^[0-9a-f]{64}$/;

/**
 * The deadline check's args (`calls.vJob`'s shape, written out: this module
 * uses nothing imported at load, so the import cycles through `calls.ts`
 * and `resources.ts` can't leave it half-built).
 */
const vDeadlineJob = { rowId: v.id("resources"), configHash: v.string() };

/**
 * The boot deadline of a server becoming `created`: `bootDeadline` from now,
 * so lease waits and a lost reply's reconciliation don't use it up. It is
 * set only where a boot script carried the booted URL (the app declares a
 * `bootScript` and the create stored a token hash). The deadline check is
 * scheduled for then, and `nextCheckAt` set to it, so `reconcile.tick`
 * makes the same check if the scheduled one is lost (a data import carries
 * no scheduled functions). `null` when there is no deadline.
 */
export async function armDeadline(
  ctx: MutationCtx,
  row: Row,
  config: FleetConfig | null,
  configHash: string,
  now: number,
): Promise<Pick<Patch, "boot" | "nextCheckAt"> | null> {
  if (config?.bootScript === undefined || row.boot?.tokenHash === undefined) {
    return null;
  }
  const deadline =
    now + parseDuration(config.bootDeadline ?? DEFAULT_BOOT_DEADLINE) * 1000;
  await ctx.scheduler.runAt(deadline, internal.boot.deadline, {
    rowId: row._id,
    configHash,
  });
  return { boot: { ...row.boot, deadline }, nextCheckAt: deadline };
}

/**
 * A booted server whose provider id isn't known yet (it called before its
 * create's reply was recorded, or the reply was lost): it is looked up by
 * its token now, and from `nextCheckAt` on each tick until it is found.
 */
export async function lookUpBooted(
  ctx: MutationCtx,
  row: Row,
  configHash: string,
): Promise<void> {
  await ctx.db.patch(row._id, { nextCheckAt: Date.now() + UNKNOWN_RECHECK_MS });
  await enqueueResolve(ctx, row.provider, { rowId: row._id, configHash });
}

/** The config the app passed most recently: the deployment's current one. */
async function currentConfig(
  ctx: Pick<QueryCtx, "db">,
): Promise<FleetConfig | null> {
  const newest = await ctx.db
    .query("config")
    .withIndex("by_updatedAt")
    .order("desc")
    .first();
  return newest?.config ?? null;
}

/**
 * A server called its booted URL (the client's `bootedHandler` passes only
 * the token's hash). Accepted, once, when the row it names is a server that
 * is `creating`, `unknown` or `created` and its deadline (if it has one yet)
 * hasn't passed: the row becomes `booted`, with `bootedAt`; the hash is
 * dropped, so the URL is spent; `booted` is raised. A server can call
 * before its create's reply is recorded, or after the reply was lost, so a
 * row still without a provider id is then looked up by its token. Anything
 * else (a spent, wrong or expired token, a failed attempt's, a deleted row)
 * is `false`, the same in every case.
 */
export const booted = mutation({
  args: { tokenHash: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { tokenHash }) => {
    if (!TOKEN_HASH.test(tokenHash)) return false;
    const row = await ctx.db
      .query("resources")
      .withIndex("by_boot_token", (q) => q.eq("boot.tokenHash", tokenHash))
      .first();
    if (
      row === null ||
      row.kind !== "server" ||
      (row.status !== "creating" &&
        row.status !== "unknown" &&
        row.status !== "created")
    ) {
      return false;
    }
    const now = Date.now();
    const deadline = row.boot?.deadline;
    if (deadline !== undefined && now >= deadline) return false;

    const config = await currentConfig(ctx);
    await transition(
      ctx,
      row,
      {
        status: "booted",
        // Without `tokenHash`: single use.
        boot: {
          ...(deadline === undefined ? {} : { deadline }),
          bootedAt: now,
        },
        // `created` has nothing more due. `creating` keeps its stuck check:
        // its action records the provider id, or the tick looks it up.
        nextCheckAt: row.status === "creating" ? row.nextCheckAt : undefined,
      },
      config,
    );
    if (row.status === "unknown") {
      await lookUpBooted(ctx, row, config?.hash ?? row.configHash);
    }
    await emit(ctx, config, { type: "booted", id: row._id });
    return true;
  },
});

/**
 * A `created` server past its boot deadline that hasn't called: `bootMissed`,
 * once (`missedAt` records it; the token hash is dropped, so a late call is
 * refused). `true` if the row's deadline was its business: missed now, or
 * not due yet (`nextCheckAt` moves to it); `false` if it has no deadline
 * left to watch.
 */
export async function bootDue(
  ctx: MutationCtx,
  row: Row,
  config: FleetConfig | null,
  now: number,
): Promise<boolean> {
  const deadline = row.boot?.deadline;
  if (
    row.kind !== "server" ||
    row.status !== "created" ||
    deadline === undefined ||
    row.boot?.missedAt !== undefined
  ) {
    return false;
  }
  if (now < deadline) {
    await ctx.db.patch(row._id, { nextCheckAt: deadline });
    return true;
  }
  await ctx.db.patch(row._id, {
    boot: { deadline, missedAt: now },
    nextCheckAt: undefined,
  });
  await emit(ctx, config, { type: "bootMissed", id: row._id });
  return true;
}

/** The deadline check `armDeadline` scheduled. */
export const deadline = internalMutation({
  args: vDeadlineJob,
  returns: v.null(),
  handler: async (ctx, { rowId, configHash }) => {
    const row = await ctx.db.get(rowId);
    if (row === null) return null;
    const now = Date.now();
    if ((row.boot?.deadline ?? Number.POSITIVE_INFINITY) > now) return null;
    await bootDue(ctx, row, await configByHash(ctx, configHash), now);
    return null;
  },
});
