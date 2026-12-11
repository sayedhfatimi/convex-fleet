import { v } from "convex/values";
import {
  type AdoptInput,
  type CreateReservedIpInput,
  type CreateServerInput,
  credentialsArgs,
  envCredentials,
  Fleet,
  type FleetEvent,
  type FleetOptions,
  type ListInput,
  type ListResult,
  onEventArgs,
  type ResourceInfo,
  type SnapshotInput,
  type SweepReport,
  vResourceInfo,
  vSweepReport,
} from "../../../src/client/index.js";
import { components, internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";
import { GCP_FIREWALLS, GCP_REGION } from "./declared.js";

/**
 * Task 19's live fleet: the throwaway accounts still under test, one each. Nothing is
 * created from here but by the driver (`test/live/run.ts`), one provider
 * at a time, and every create it sends carries an `expiresAt` of 30
 * minutes or less.
 *
 * Catalog scopes: AWS lists its types per region and prices only the types
 * declared, so it names the nano and micro types of one region. Its
 * `locations` filter also means a copy to `eu-west-1` (Step 3) is never
 * checked against the catalog, only by AWS: the test user may copy images
 * there but may not list instance types there. The other providers' catalogs
 * hold every type and location, so the cheapest available type is read from
 * the sync, not assumed. GCP's catalog is every type in every zone (plan
 * Contract 13, scope (i)), its size measured in the live test.
 *
 * GCP (plan: Plutarc's project `plutarc-1774948263273`, production-shared,
 * runbook §5): a location is a zone. Its region `cflt-gcp` (two zones of
 * `us-central1`) is the region case; its firewalls `cflt-gcpfw` (inbound 22
 * and 80, `outbound` omitted) and `cflt-gcpdeny` (`outbound: []`) are
 * Task 13's, declared in `declared.ts` so the driver can check the rule
 * groups against them. Only resources carrying this fleet's id (or another
 * test fleet's) are ever touched there.
 */
const options = {
  fleetId: process.env.FLEET_ID ?? "",
  accounts: [
    // Hetzner and Linode finished their runs; their tokens are revoked, so
    // they are no longer declared and nothing (not even the tick) calls them.
    { id: "vultr", provider: "vultr" },
    { id: "digitalocean", provider: "digitalocean" },
    {
      id: "aws",
      provider: "aws",
      catalog: {
        types: [
          "t4g.nano",
          "t3.nano",
          "t3a.nano",
          "t4g.micro",
          "t3.micro",
          "t3a.micro",
        ],
        locations: ["eu-central-1"],
      },
    },
    { id: "gcp", provider: "gcp" },
    // 0.3.0 plan Task 9 (c): the same project and key, on the custom-mode
    // network `cflt-net` the driver makes (and deletes) with `gcloud`; its
    // subnetwork in us-central1 is found on its own.
    { id: "gcp-net", provider: "gcp", gcp: { network: "cflt-net" } },
  ],
  regions: [GCP_REGION],
  firewalls: [
    {
      name: "cflt-fw",
      inbound: [
        { protocol: "tcp", ports: "22", sources: ["203.0.113.0/24"] },
        { protocol: "icmp", sources: ["0.0.0.0/0"] },
        // No ports: every port (Hetzner: proves it takes `1-65535`).
        { protocol: "udp", sources: ["203.0.113.0/24"] },
      ],
    },
    // GCP (Task 13): `declared.ts`.
    ...GCP_FIREWALLS,
  ],
  keySets: [
    {
      name: "cflt-keys",
      publicKeys: [
        // A throwaway key made for these tests; its private half was never kept.
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBM1dU1MV8a/zI3DN+HzygVQRE6fzq6nGHCaktTWqY3O convex-fleet-livetest",
      ],
    },
  ],
  credentials: { query: internal.fleet.credentials },
  bootScript: { query: internal.bootScript.render },
  onEvent: internal.fleet.onEvent,
  bootUrlBase: `${process.env.CONVEX_SITE_URL}/fleet/booted`,
  // Long enough for a nano server's cloud-init.
  bootDeadline: "10m",
} satisfies FleetOptions;

export const fleet = new Fleet(components.fleet, options);

/**
 * A sweep of ONE account (a sweep visits every declared account, and the
 * runs go one provider at a time; Vultr and Linode are shared with another
 * app's production resources). Dry-run unless `live`: every delete is then
 * recorded as `wouldDelete`. A short grace lets Step 5's planted orphan
 * qualify.
 */
function sweeper(account: string, live: boolean): Fleet {
  const accounts = options.accounts.filter((a) => a.id === account);
  if (accounts.length !== 1) throw new Error(`unknown account "${account}"`);
  return new Fleet(components.fleet, {
    ...options,
    accounts,
    sweep: { dryRun: !live, grace: "1m" },
  });
}

/** Each account's credentials, from the deployment's environment. */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials(
    {
      vultr: { token: "VULTR_TOKEN" },
      digitalocean: { token: "DIGITALOCEAN_TOKEN" },
      aws: {
        accessKeyId: "AWS_ACCESS_KEY_ID",
        secretAccessKey: "AWS_SECRET_ACCESS_KEY",
      },
      gcp: { serviceAccountKey: "GCP_SERVICE_ACCOUNT_KEY" },
      "gcp-net": { serviceAccountKey: "GCP_SERVICE_ACCOUNT_KEY" },
    },
    { fleetId: "FLEET_ID" },
  ),
});

function heldId(event: FleetEvent): string | undefined {
  if ("attemptOf" in event && event.attemptOf !== undefined) {
    return event.attemptOf;
  }
  return "id" in event ? event.id : undefined;
}

/** Keeps every event, for the driver to read back. */
export const onEvent = internalMutation({
  args: onEventArgs,
  returns: v.null(),
  handler: async (ctx, { event }): Promise<null> => {
    await ctx.db.insert("fleetEvents", {
      event,
      server: heldId(event),
      at: Date.now(),
    });
    return null;
  },
});

/** The events raised for one server (or every event, newest first). */
export const events = internalQuery({
  args: { server: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, { server, limit }) => {
    const q =
      server === undefined
        ? ctx.db.query("fleetEvents")
        : ctx.db
            .query("fleetEvents")
            .withIndex("by_server", (i) => i.eq("server", server));
    return await q.order("desc").take(limit ?? 50);
  },
});

/** Every minute (`crons.ts`). */
export const tick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await fleet.tick(ctx);
    return null;
  },
});

/** On demand: every account's catalog (read-only at the providers). */
export const syncCatalog = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await fleet.syncCatalog(ctx);
    return null;
  },
});

/** On demand: one account's sweep, dry-run unless `live`. */
export const sweep = internalMutation({
  args: { account: v.string(), live: v.optional(v.boolean()) },
  returns: v.array(v.string()),
  handler: async (ctx, { account, live }): Promise<string[]> => {
    return await sweeper(account, live === true).sweep(ctx);
  },
});

export const sweepReport = internalQuery({
  args: { runId: v.string() },
  returns: v.union(vSweepReport, v.null()),
  handler: async (ctx, { runId }): Promise<SweepReport | null> => {
    return await fleet.sweepReport(ctx, runId);
  },
});

/** A direct create, as the driver builds it (account, location, type, image). */
export const createServer = internalMutation({
  args: { input: v.any() },
  returns: v.string(),
  handler: async (ctx, { input }): Promise<string> => {
    return await fleet.createServer(ctx, input as CreateServerInput);
  },
});

export const createReservedIp = internalMutation({
  args: { input: v.any() },
  returns: v.string(),
  handler: async (ctx, { input }): Promise<string> => {
    return await fleet.createReservedIp(ctx, input as CreateReservedIpInput);
  },
});

export const snapshot = internalMutation({
  args: { input: v.any() },
  returns: v.string(),
  handler: async (ctx, { input }): Promise<string> => {
    return await fleet.snapshot(ctx, input as SnapshotInput);
  },
});

export const copy = internalMutation({
  args: { image: v.string(), location: v.string() },
  returns: v.string(),
  handler: async (ctx, input): Promise<string> => {
    return await fleet.copy(ctx, input);
  },
});

export const remove = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    await fleet.delete(ctx, id);
    return null;
  },
});

export const power = internalMutation({
  args: {
    id: v.string(),
    action: v.union(v.literal("on"), v.literal("off"), v.literal("reboot")),
  },
  returns: v.null(),
  handler: async (ctx, { id, action }): Promise<null> => {
    await fleet.power(ctx, id, action);
    return null;
  },
});

/**
 * An account's synced catalog, boiled down for the cost estimate: how many
 * types and locations it holds, the `top` cheapest type-and-location pairs
 * not reported out of stock (`available !== false`), and every pair for
 * the types in `names`, in stock or not.
 */
export const catalogSummary = internalQuery({
  args: {
    account: v.string(),
    top: v.optional(v.number()),
    names: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { account, top, names }) => {
    const view = await fleet.catalog(ctx, { account });
    const pairs = view.types.flatMap((t) =>
      t.locations.map((l) => ({
        type: t.type,
        location: l.code,
        hourly: l.hourly,
        monthly: l.monthly,
        available: l.available,
        cpus: t.cpus,
        memoryMb: t.memoryMb,
        diskGb: t.diskGb,
        arch: t.arch,
        currency: t.currency,
        pricesComplete: t.pricesComplete,
        deprecated: t.deprecation !== undefined || l.deprecation !== undefined,
      })),
    );
    const priced = pairs
      .filter((p) => p.hourly !== undefined && p.available !== false)
      .sort((a, b) => Number(a.hourly) - Number(b.hourly));
    return {
      account,
      locations: view.locations.length,
      types: view.types.length,
      more: view.more,
      syncedAt: Math.max(0, ...view.types.map((t) => t.syncedAt)),
      cheapest: priced.slice(0, top ?? 10),
      named: pairs.filter((p) => names?.includes(p.type) ?? false),
    };
  },
});

/** A declared region's candidates with the synced stock and quota rows. */
export const availability = internalQuery({
  args: { region: v.string() },
  handler: async (ctx, { region }) => await fleet.availability(ctx, { region }),
});

/** Adoption (the leftover cleanup path, and its live proof). */
export const adopt = internalMutation({
  args: { input: v.any() },
  returns: v.string(),
  handler: async (ctx, { input }): Promise<string> => {
    return await fleet.adopt(ctx, input as AdoptInput);
  },
});

export const adoptReport = internalQuery({
  args: { runId: v.string() },
  handler: async (ctx, { runId }) => await fleet.adoptReport(ctx, runId),
});

export const unprotect = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    await fleet.unprotect(ctx, id);
    return null;
  },
});

/** A row as the register holds it, or `null`. */
export const get = internalQuery({
  args: { id: v.string() },
  returns: v.union(vResourceInfo, v.null()),
  handler: async (ctx, { id }): Promise<ResourceInfo | null> => {
    return await fleet.get(ctx, id);
  },
});

/** A page of the register, as `fleet.list` reads it. */
export const list = internalQuery({
  args: { input: v.any() },
  handler: async (ctx, { input }): Promise<ListResult> => {
    return await fleet.list(ctx, input as ListInput);
  },
});
