# Get started

This page takes you from installing the component to a first server created in a declared region, booted, and reporting in.

## Install

```sh
bun add @sayedhfatimi/convex-fleet
# or: npm install @sayedhfatimi/convex-fleet
```

Requires `convex` `^1.51.1`. Mount the component in `convex/convex.config.ts`:

<!-- sample: condensed -->
```ts
import { defineApp } from "convex/server";
import fleet from "@sayedhfatimi/convex-fleet/convex.config.js";

const app = defineApp();
app.use(fleet);

export default app;
```

## The fleet and its credentials

Write `convex/fleet.ts`: one [`Fleet`](../reference/fleet-client.md#fleet) client for the whole app, the accounts, regions, firewalls and key sets it uses, and the handles the component calls back. Its imports:

<!-- sample: condensed -->
```ts
import { v } from "convex/values";
import {
  credentialsArgs,
  envCredentials,
  Fleet,
  type FleetEvent,
  onEventArgs,
  type ResourceInfo,
  vResourceInfo,
} from "@sayedhfatimi/convex-fleet";
import { components, internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";
```

The client declares a Hetzner project and an AWS account, one region whose candidates are tried in order, a firewall and a key set. The fleet id comes from an environment variable that differs per deployment:

```ts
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
});
```

Credentials are never declared. The component asks the app's [`credentials`](../reference/hooks.md#optionscredentials) query for each provider call, with the account, the purpose and the fleet id of the job; [`envCredentials`](../reference/hooks.md#envcredentials) builds that query from environment variable names:

```ts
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
```

Set the variables on the deployment, a different `FLEET_ID` on each (`dev` and `prod`, say):

```sh
bunx convex env set FLEET_ID dev
bunx convex env set HETZNER_TOKEN <a Hetzner project API token>
bunx convex env set AWS_ACCESS_KEY_ID <key id>
bunx convex env set AWS_SECRET_ACCESS_KEY <secret>
```

What each provider's token or key needs is on [Accounts and credentials](../accounts-and-credentials.md#what-each-account-needs).

## Events

The component calls the app's `onEvent` mutation with every event, wrapped as `{ event }`. This one keeps them; a region create's later attempts carry `attemptOf`, the id `createServer` returned, which is the id the app holds:

```ts
/** The id the app holds for an event's server: a failover's later attempts carry the first one's. */
function heldId(event: FleetEvent): string | undefined {
  if ("attemptOf" in event && event.attemptOf !== undefined) {
    return event.attemptOf;
  }
  return "id" in event ? event.id : undefined;
}
```

```ts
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
```

It needs a table in `convex/schema.ts`, whose validator the package exports as [`vFleetEvent`](../reference/types.md#vfleetevent):

```ts
export default defineSchema({
  /**
   * Every event the fleet raised (`fleet.ts`'s `onEvent`), with `server`:
   * the id the app holds for it (`attemptOf ?? id`).
   */
  fleetEvents: defineTable({
    event: vFleetEvent,
    server: v.optional(v.string()),
    at: v.number(),
  }).index("by_server", ["server", "at"]),
});
```

## The boot script

`convex/bootScript.ts` renders each server's cloud-init from the create's `bootParams`, the booted URL and the server's single-use token. The component calls it inside the create action, just before the provider call, and never stores what it returns:

```ts
/**
 * Renders a server's cloud-init, inside the create action, just before the
 * provider call. `params` is the create's `bootParams`: plain, non-secret
 * data. The script is readable through the provider's metadata service, so
 * it holds no long-lived secret; the server's last step POSTs its
 * single-use `bootToken` to `bootedUrl`, which moves its row to `booted`.
 * The token goes in the body: URLs end up in access logs.
 */
export const render = internalQuery({
  args: bootScriptArgs,
  returns: v.string(),
  handler: async (
    _ctx,
    { id, bootedUrl, bootToken, params },
  ): Promise<string> => {
    const role = typeof params.role === "string" ? params.role : "worker";
    // JSON strings are valid YAML double-quoted scalars, so nothing the
    // app passes can break out of its line.
    return [
      "#cloud-config",
      "package_update: true",
      "packages: [curl]",
      "write_files:",
      "  - path: /etc/fleet/server",
      `    content: ${JSON.stringify(`id=${id}\nrole=${role}\n`)}`,
      "runcmd:",
      `  - [curl, -fsS, -X, POST, --retry, "10", -H, "content-type: application/json", -d, ${JSON.stringify(JSON.stringify({ token: bootToken }))}, ${JSON.stringify(bootedUrl)}]`,
      "",
    ].join("\n");
  },
});
```

## The booted route and the crons

Mount the booted handler in `convex/http.ts`, at the path of `bootUrlBase`:

```ts
import { httpRouter } from "convex/server";
import { fleet } from "./fleet";

const http = httpRouter();

/**
 * Where a booted server reports in: the path of `bootUrlBase`. The handler
 * answers `204` once per server and a bodiless `404` to anything else.
 */
http.route({
  path: "/fleet/booted",
  method: "POST",
  handler: fleet.bootedHandler(),
});

export default http;
```

Then wrap the three scheduled calls in internal mutations in `fleet.ts`:

```ts
/** Every minute (`crons.ts`): resolves lost replies, retries stuck deletes, polls images, syncs firewall rules. */
export const tick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await fleet.tick(ctx);
    return null;
  },
});
```

```ts
/** Daily (`crons.ts`): compares the register with every declared account. */
export const sweep = internalMutation({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx): Promise<string[]> => {
    return await fleet.sweep(ctx);
  },
});
```

```ts
/** Hourly (`crons.ts`): locations, server types, prices, stock and limits. */
export const syncCatalog = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await fleet.syncCatalog(ctx);
    return null;
  },
});
```

and schedule them in `convex/crons.ts`:

```ts
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

/**
 * The fleet's three schedules, each through an internal wrapper in
 * `fleet.ts`: `tick` every minute, the sweep daily and the catalog hourly.
 * Don't run sweeps closer together than one takes: nothing stops two from
 * overlapping.
 */
const crons = cronJobs();
crons.interval("fleet tick", { minutes: 1 }, internal.fleet.tick);
crons.daily("fleet sweep", { hourUTC: 3, minuteUTC: 30 }, internal.fleet.sweep);
crons.hourly("fleet catalog", { minuteUTC: 10 }, internal.fleet.syncCatalog);

export default crons;
```

## A first server

A mutation that starts a server in the `eu` region. Your own functions decide who may call it; this one is internal:

```ts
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
```

Run it from the dashboard or the CLI, then read the row:

```sh
bunx convex run fleet:syncCatalog
bunx convex run fleet:launch '{"name": "web-1", "role": "web"}'
bunx convex run fleet:server '{"id": "<the id it returned>"}'
```

The row moves from `requested` to `creating` and `created` once the provider has made the server, then to `booted` when the server calls its booted URL. Sync the catalog first, as above, so the row records the provider's price at creation (see [Catalog and prices](../catalog-and-prices.md)).

## Next

- [What your app writes](../what-your-app-writes.md) goes through each part above.
- [The sweep](../the-sweep.md) explains what the daily sweep deletes. Start a new deployment with `sweep: { dryRun: true }` and read its reports before trusting it.
- [Security](../security.md) says what must never go in a boot script.
