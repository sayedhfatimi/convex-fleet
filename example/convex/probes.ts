import { v } from "convex/values";
import {
  type CatalogView,
  type SweepReport,
  vCatalogView,
  vFleetEvent,
  vSweepReport,
} from "../../src/client/index.js";
import { internalQuery } from "./_generated/server";
import { fleet } from "./fleet";

/**
 * Reads for the backend probes (`example/scripts/backend-probes.ts`), which
 * drive the app's own functions in `fleet.ts` on a self-hosted backend,
 * with `hetzner-main` sent to a fake Hetzner through `testEndpoints`.
 */

/** The events `onEvent` stored for a server (the id the app holds), oldest first. */
export const events = internalQuery({
  args: { server: v.string() },
  returns: v.array(vFleetEvent),
  handler: async (ctx, { server }) => {
    const rows = await ctx.db
      .query("fleetEvents")
      .withIndex("by_server", (q) => q.eq("server", server))
      .take(100);
    return rows.map((r) => r.event);
  },
});

/** The sweep runs `fleet.sweep` started, as far as each has got. */
export const sweepReports = internalQuery({
  args: { runIds: v.array(v.string()) },
  returns: v.array(v.union(vSweepReport, v.null())),
  handler: async (ctx, { runIds }): Promise<(SweepReport | null)[]> => {
    const reports: (SweepReport | null)[] = [];
    for (const runId of runIds) {
      reports.push(await fleet.sweepReport(ctx, runId));
    }
    return reports;
  },
});

/** An account's synced catalog. */
export const catalog = internalQuery({
  args: { account: v.string() },
  returns: vCatalogView,
  handler: async (ctx, { account }): Promise<CatalogView> => {
    return await fleet.catalog(ctx, { account });
  },
});
