// `recordConfig` and `configForRow` follow convex-objects 0.1.2
// (src/component/config.ts), same author, Apache-2.0.
import {
  type AccountDecl,
  DEFAULT_SWEEP_GRACE,
  type FleetConfig,
  FleetError,
} from "../shared/types.js";
import { parseDuration } from "../shared/units.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";

/**
 * Records the config the app passed, keyed by its hash (the client's SHA-256
 * of the canonical JSON, handle kinds included). A known hash that is
 * already the newest costs one read; a known older one is touched so it
 * becomes the newest again; only a new hash inserts a row.
 */
export async function recordConfig(
  ctx: MutationCtx,
  config: FleetConfig,
): Promise<void> {
  const newest = await ctx.db
    .query("config")
    .withIndex("by_updatedAt")
    .order("desc")
    .first();
  if (newest?.hash === config.hash) return;
  const now = Date.now();
  const known = await ctx.db
    .query("config")
    .withIndex("by_hash", (q) => q.eq("hash", config.hash))
    .first();
  if (known) {
    await ctx.db.patch(known._id, { updatedAt: now });
  } else {
    await ctx.db.insert("config", {
      hash: config.hash,
      config,
      updatedAt: now,
    });
  }
}

/** A recorded config by its hash; `null` if it was never recorded. */
export async function configByHash(
  ctx: Pick<QueryCtx, "db">,
  hash: string,
): Promise<FleetConfig | null> {
  const found = await ctx.db
    .query("config")
    .withIndex("by_hash", (q) => q.eq("hash", hash))
    .first();
  return found?.config ?? null;
}

/**
 * The config a row was created under, by its `configHash`; `null` if that
 * config row is somehow gone. Work that must act as the deployment does now
 * (a delete's fleet id check, say) uses the config its job carries instead.
 */
export function configForRow(
  ctx: Pick<QueryCtx, "db">,
  row: Pick<Doc<"resources">, "configHash">,
): Promise<FleetConfig | null> {
  return configByHash(ctx, row.configHash);
}

/** A declared account; `VALIDATION` if the config declares none by that id. */
export function accountOf(config: FleetConfig, id: string): AccountDecl {
  const account = config.accounts.find((a) => a.id === id);
  if (!account) {
    throw new FleetError("VALIDATION", `unknown account "${id}"`);
  }
  return account;
}

/** `sweep.grace` in ms: nothing younger is swept, and an unknown row is not failed sooner. */
export function graceMs(config: Pick<FleetConfig, "sweep">): number {
  return parseDuration(config.sweep?.grace ?? DEFAULT_SWEEP_GRACE) * 1000;
}
