import { v } from "convex/values";
import {
  credentialsArgs,
  envCredentials,
  Fleet,
  type FleetEvent,
  onEventArgs,
  type ResourceInfo,
  vResourceInfo,
} from "../../src/client/index.js";
import { components, internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";

/**
 * The app's servers. Every account, region, firewall and key set is
 * declared here, in code; credentials are not: the `credentials` query
 * below reads them per call. `FLEET_ID` differs per deployment (`dev`,
 * `prod`), so a deployment only ever deletes what it made.
 */
export const fleet = new Fleet(components.fleet, {
  fleetId: process.env.FLEET_ID ?? "",
  accounts: [
    {
      id: "hetzner-main",
      provider: "hetzner",
      catalog: { locations: ["fsn1", "nbg1"] },
    },
    {
      id: "aws-main",
      provider: "aws",
      catalog: { types: ["t3.*"], locations: ["eu-central-1"] },
    },
  ],
  regions: [
    {
      name: "eu",
      candidates: [
        {
          account: "hetzner-main",
          location: "fsn1",
          serverType: "cx22",
          image: "ubuntu-24.04",
        },
        {
          account: "hetzner-main",
          location: "nbg1",
          serverType: "cx22",
          image: "ubuntu-24.04",
        },
        {
          account: "aws-main",
          location: "eu-central-1",
          serverType: "t3.small",
          image: "ubuntu-24.04",
        },
      ],
    },
  ],
  firewalls: [
    {
      name: "web",
      inbound: [
        { protocol: "tcp", ports: "22", sources: ["203.0.113.0/24"] },
        { protocol: "tcp", ports: "443", sources: ["0.0.0.0/0", "::/0"] },
      ],
    },
  ],
  keySets: [
    {
      name: "ops",
      publicKeys: [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnlyExampleOnlyExampleOnly ops@example.com",
      ],
    },
  ],
  credentials: { query: internal.fleet.credentials },
  bootScript: { query: internal.bootScript.render },
  onEvent: internal.fleet.onEvent,
  bootUrlBase: `${process.env.CONVEX_SITE_URL}/fleet/booted`,
  // sample: omit start
  // This repo's CI only (example/scripts/backend-probes.ts): hetzner-main's
  // calls go to a fake Hetzner on the job's network. Unset everywhere else.
  testEndpoints: process.env.HETZNER_TEST_ENDPOINT
    ? { "hetzner-main": process.env.HETZNER_TEST_ENDPOINT }
    : undefined,
  // sample: omit end
});

/**
 * The only place a secret is read. The component calls it for each
 * provider call, with the account, the purpose and the fleet id of the
 * config the job runs under, uses the answer in memory and keeps nothing.
 * A job carrying another deployment's fleet id (imported data) gets `null`.
 */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials(
    {
      "hetzner-main": { token: "HETZNER_TOKEN" },
      "aws-main": {
        accessKeyId: "AWS_ACCESS_KEY_ID",
        secretAccessKey: "AWS_SECRET_ACCESS_KEY",
      },
    },
    { fleetId: "FLEET_ID" },
  ),
});

/** The id the app holds for an event's server: a failover's later attempts carry the first one's. */
function heldId(event: FleetEvent): string | undefined {
  if ("attemptOf" in event && event.attemptOf !== undefined) {
    return event.attemptOf;
  }
  return "id" in event ? event.id : undefined;
}

/**
 * Every event the fleet raises arrives here, wrapped as `{ event }`, through
 * the component's callbacks pool. This one keeps them for the app's pages.
 */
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

/**
 * Starts a web server in the `eu` region: its candidates are tried in
 * order, the next only when one is out of capacity or quota. Returns the
 * id the app keeps; `fleet.get` follows it to the attempt that ran.
 */
export const launch = internalMutation({
  args: { name: v.string(), tenant: v.optional(v.string()), role: v.string() },
  returns: v.string(),
  handler: async (ctx, { name, tenant, role }): Promise<string> => {
    return await fleet.createServer(ctx, {
      region: "eu",
      name,
      tenant,
      firewalls: ["web"],
      keySets: ["ops"],
      bootParams: { role },
    });
  },
});

/** A server as the register holds it, or `null`. */
export const server = internalQuery({
  args: { id: v.string() },
  returns: v.union(vResourceInfo, v.null()),
  handler: async (ctx, { id }): Promise<ResourceInfo | null> => {
    return await fleet.get(ctx, id);
  },
});

/** Deletes a server: the provider resource goes once it shows this deployment's fleet id. */
export const remove = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    await fleet.delete(ctx, id);
    return null;
  },
});

/** Every minute (`crons.ts`): resolves lost replies, retries stuck deletes, polls images, syncs firewall rules. */
export const tick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await fleet.tick(ctx);
    return null;
  },
});

/** Daily (`crons.ts`): compares the register with every declared account. */
export const sweep = internalMutation({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx): Promise<string[]> => {
    return await fleet.sweep(ctx);
  },
});

/** Hourly (`crons.ts`): locations, server types, prices, stock and limits. */
export const syncCatalog = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await fleet.syncCatalog(ctx);
    return null;
  },
});
