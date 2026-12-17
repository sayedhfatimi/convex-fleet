<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sayedhfatimi/convex-fleet/main/docs/brand/convex-fleet.on-dark.svg">
    <img alt="convex-fleet, a Valeon project" src="https://raw.githubusercontent.com/sayedhfatimi/convex-fleet/main/docs/brand/convex-fleet.svg" width="440">
  </picture>
</p>

<p align="center"><strong>Servers for Convex, any cloud.</strong></p>

<p align="center"><a href="https://www.convex.dev/components/sayedhfatimi/convex-fleet"><img alt="Convex Component" src="https://www.convex.dev/components/badge/sayedhfatimi/convex-fleet"></a> <a href="https://www.npmjs.com/package/@sayedhfatimi/convex-fleet"><img alt="npm" src="https://img.shields.io/npm/v/@sayedhfatimi/convex-fleet?logo=npm&label=npm&color=cb3837"></a></p>

# @sayedhfatimi/convex-fleet

<!-- START: Include on https://convex.dev/components -->

**[Docs](https://convex-fleet.dev)** · **[API reference](https://convex-fleet.dev/reference/)** · **[npm](https://www.npmjs.com/package/@sayedhfatimi/convex-fleet)** · **[Changelog](https://github.com/sayedhfatimi/convex-fleet/blob/main/CHANGELOG.md)**

A [Convex](https://convex.dev) component that creates, tracks and deletes cloud servers and the resources around them, reserved IPs, firewalls, SSH keys and images, on Hetzner, AWS, Vultr, Linode, DigitalOcean and Google Compute Engine, from your Convex functions. **It provisions and records; it doesn't run a lifecycle.** Deploying, sleeping, waking and updating stay in your app, built from its operations, and so does whatever runs on the box: your app supplies the boot script.

## Why convex-fleet

- **A register of every resource.** Every create writes its row before the provider call, so nothing bills without a row, and a create whose reply was lost is found again by its token wherever the provider can carry one, never retried blindly.
- **A sweep that deletes only what is provably yours.** Every resource its provider can label carries the deployment's fleet id. The daily sweep deletes this deployment's orphans and expired resources, and only reports everything else: other deployments' resources, unlabelled ones, missing ones. Dev's sweep can't touch prod's servers, even in one provider account.
- **One interface over six providers**, with each provider's quirks inside its adapter: how a reserved IP binds, how a boot script is encoded, which errors mean capacity. Asking a provider for what it can't do throws, naming the capability.
- **Declared regions with failover.** A region is an ordered list of candidates, and a create moves to the next only on a capacity or quota refusal: both on Hetzner, AWS and GCP, capacity only on Vultr, Linode and DigitalOcean. Each attempt is its own row, and every event says which id your app holds.
- **Firewalls and SSH keys declared once**, in code, made in each account the first time a server there needs them, and kept to their declared rules.
- **A live catalog** of locations, server types, net prices, stock and limits, read reactively, with events when a price, a deprecation or an offer changes.
- **A booted signal**: a single-use token each server POSTs once its boot script has run (in the body, never the URL), and an event when one never does.
- **Adoption, usage and protection**: bring existing servers in without replacing them, count resource-hours and cost by tenant, and keep any row out of every delete.

Status: supported, with the capabilities proven live listed per provider. The Hetzner, AWS, Vultr, Linode and DigitalOcean adapters passed their live tests against real accounts on 2026-12-10, and the GCP adapter (Google Compute Engine) passed its own on 2026-12-11. [Providers](https://convex-fleet.dev/providers/#capabilities-by-provider) marks each capability an adapter declares as proven live, unit-tested only or not enabled, and [Verified live, and what is not yet](https://convex-fleet.dev/verified-live/) gives the evidence and what is still unproven.

The component runs in Convex's default runtime: every adapter calls its provider's HTTP API with `fetch`, with no SDK and no Node actions, and AWS requests are signed with SigV4 by [aws4fetch](https://github.com/mhart/aws4fetch).

## Why not Terraform or the provider SDKs

The component came out of an audit of the compute code of two production apps that create servers per customer and per job, on Hetzner, AWS, Vultr and Linode. Their bugs fell into two classes, and neither Terraform nor the provider SDKs addresses either:

- **Provider quirks, fixed once per app.** When Hetzner retired its datacenter availability endpoint, both apps had to ship the same fix on the same day. The per-provider rule for when a reserved IP can be attached was a recurring bug, and Vultr's capacity errors reached customers as raw text. In this component each quirk lives in one adapter, and a fix reaches every app with a package bump.
- **Resources nobody tracks.** Probe servers leaked, about $96 of them, because a delete answered `409` right after create and the cleanup logged the error and gave up. The reserved-IP reaper read one page of each provider's listing (50 addresses on Hetzner, 500 on Vultr with no cursor) and never saw the rest. An ambiguous create left a server no row knew of. Elastic IPs and Linode addresses were never reaped, a failed deployment's server billed until it was replaced, and an address reaper had to run in prod only, because it couldn't tell dev's resources from prod's. Here every resource has a row before the call that makes it, carries its deployment's fleet id, and is swept against the register, page by page, every day.

Terraform and Pulumi manage a fixed set of infrastructure applied from a pipeline, with state in a file outside your database. These apps create and delete servers at runtime, from a mutation, per customer, and need to read them reactively next to the customer's own rows: a plan-and-apply step can't sit in that path. The provider SDKs give you calls, not a register: nothing writes a row before the call, finds a server after a lost reply, or sweeps what leaks, and each SDK has its own shapes and errors. They also need Node, and a Convex component can't contain `"use node"` files.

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

## Example

`convex/fleet.ts` declares the accounts, a region, a firewall and a key set. The fleet id comes from an environment variable, different on each deployment, and credentials are never declared:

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

The component asks your `credentials` query for each provider call, uses the answer for that call only and keeps nothing; `envCredentials` reads them from environment variables, and refuses jobs carrying another deployment's fleet id:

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

A server reports in at its booted URL with its single-use token, so mount the handler in `convex/http.ts`:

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

`tick` every minute, the sweep daily and the catalog hourly, each wrapped in an internal mutation of your own:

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

Then create a server in the region. It returns the row's id at once; the row moves to `created` when the provider has made it, and to `booted` when the server calls its URL:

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

Every event reaches your `onEvent` mutation wrapped as `{ event }`, since Convex refuses a union as a function's top-level arguments. A region create's later attempts carry `attemptOf`, the id `createServer` returned, which is the id your app holds; a `failed` status is final only without `failingOver`:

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

The boot script, the `fleetEvents` table and the cron wrappers are in [Get started](https://convex-fleet.dev/get-started/).

## Built on convex-fleet

[FleetDeck](https://github.com/sayedhfatimi/fleetdeck) is an open-source (Apache-2.0) desktop control plane for servers on several clouds, built with Tauri v2, where users bring their own provider keys. It bundles a self-hosted Convex backend that runs this component, and each release ships builds for every platform: convex-fleet in a shipped product, outside a hosted deployment.

## Documentation

The documentation is at [convex-fleet.dev](https://convex-fleet.dev), built from [`docs/`](https://github.com/sayedhfatimi/convex-fleet/tree/main/docs) at each release.

- [Get started](https://convex-fleet.dev/get-started/), [What your app writes](https://convex-fleet.dev/what-your-app-writes/) and [Accounts and credentials](https://convex-fleet.dev/accounts-and-credentials/).
- [Servers](https://convex-fleet.dev/servers/), [Reserved IPs](https://convex-fleet.dev/reserved-ips/), [Firewalls and SSH keys](https://convex-fleet.dev/firewalls-and-keys/), [Images](https://convex-fleet.dev/images/), [Regions and failover](https://convex-fleet.dev/regions-and-failover/) and [Boot scripts](https://convex-fleet.dev/boot-scripts/).
- [The register](https://convex-fleet.dev/the-register/), [The sweep](https://convex-fleet.dev/the-sweep/), [Adoption](https://convex-fleet.dev/adoption/), [Catalog and prices](https://convex-fleet.dev/catalog-and-prices/), [Events](https://convex-fleet.dev/events/) and [Usage](https://convex-fleet.dev/usage/).
- [Security](https://convex-fleet.dev/security/), [Verified live](https://convex-fleet.dev/verified-live/) and [Providers](https://convex-fleet.dev/providers/), with the capability matrix.
- [API reference](https://convex-fleet.dev/reference/): every public method, option and type, with its signature, parameters, return value and errors.

<!-- END: Include on https://convex.dev/components -->

## Development

- `bun install`
- `bun run check` runs Biome, `tsc --noEmit` for `src`, `example/convex` and `example/scripts`, and the vitest suite (`vitest run --typecheck`). The suite includes the example app against the fake provider, and checks that every code sample in these docs is copied from a type-checked file, that every public name has a reference entry, and that the providers page's capability matrix equals the adapters' declarations, with one row per declared capability in each provider's table.
- `bun run build` emits `dist`.
- `bun run build:codegen` regenerates `src/component/_generated`, then builds. It needs a Convex deployment: run it against a local one after you change a component function. `bunx convex codegen` does the same for the example app's `example/convex/_generated`. The generated files are committed, and CI relies on them. `scripts/convex-up.sh` starts a self-hosted backend for this.
- The example app is in `example/convex`.
- Tests use `vi.useFakeTimers()`, register the component with `register(t)` from `@sayedhfatimi/convex-fleet/test`, put the fake provider in with `registerAdapter`, and drain queued work with `await t.finishAllScheduledFunctions(vi.runAllTimers)`.
- TypeScript 7.0.2, Biome for lint and format, bun for everything.

## License

Apache-2.0
