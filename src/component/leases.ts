import { v } from "convex/values";
import type { FleetConfig } from "../shared/types.js";
import { internalMutation } from "./_generated/server.js";

/** Concurrent provider calls per account, unless `AccountDecl.concurrency` says otherwise. */
export const DEFAULT_CONCURRENCY = 4;

/**
 * How long a lease holds without being released: past an action's 10-minute
 * limit, so a holder that crashed never blocks its account for longer.
 */
export const LEASE_MS = 11 * 60_000;

/** The account's cap on concurrent provider calls. */
export function capOf(config: Pick<FleetConfig, "accounts">, account: string) {
  return (
    config.accounts.find((a) => a.id === account)?.concurrency ??
    DEFAULT_CONCURRENCY
  );
}

/**
 * Takes one of the account's `cap` slots for `holder`, dropping expired
 * leases first; `false` when every slot is held. A pool action calls this
 * before a provider call and requeues itself when it gets `false`.
 */
export const acquire = internalMutation({
  args: { account: v.string(), holder: v.string(), cap: v.number() },
  returns: v.boolean(),
  handler: async (ctx, { account, holder, cap }) => {
    const now = Date.now();
    let held = 0;
    for (const lease of await ctx.db
      .query("leases")
      .withIndex("by_account_holder", (q) => q.eq("account", account))
      .collect()) {
      if (lease.until <= now) {
        await ctx.db.delete(lease._id);
      } else if (lease.holder === holder) {
        return true;
      } else {
        held++;
      }
    }
    if (held >= cap) return false;
    await ctx.db.insert("leases", { account, holder, until: now + LEASE_MS });
    return true;
  },
});

/**
 * Gives a holder's slot back. It reads only the holder's own leases, so no
 * other holder's `acquire` or `release` on the account conflicts with it:
 * one that read the whole account failed now and then under load (Convex
 * gives up on a mutation whose reads keep changing), which threw out of the
 * action that had made its call and left the slot held until `until`.
 */
export const release = internalMutation({
  args: { account: v.string(), holder: v.string() },
  returns: v.null(),
  handler: async (ctx, { account, holder }) => {
    for (const lease of await ctx.db
      .query("leases")
      .withIndex("by_account_holder", (q) =>
        q.eq("account", account).eq("holder", holder),
      )
      .collect()) {
      await ctx.db.delete(lease._id);
    }
    return null;
  },
});
