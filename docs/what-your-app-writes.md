# What your app writes

This page goes through everything the component needs from your app: one `Fleet` client with its declarations, three handles the component calls back, an HTTP route and three crons. Nothing else is configured anywhere: no dashboard, no state file.

## The client

The app constructs one [`Fleet`](reference/fleet-client.md#fleet) at module level, from the mounted component and its options, and imports it wherever it creates, reads or deletes resources. The constructor checks every declaration, so a bad one fails when your functions load, not at the first create:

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

Each method call sends the component the declarations and the handles as plain data, never a credential. The component records that configuration under its hash, and each row keeps the hash it was created under, so background work on a row (a create's retries, its boot script, its events) uses the declarations it was created with. Deletes, power changes and reconciliation use the configuration of the call that asked, which is the deployment's own: see [Security](security.md#imported-data). An app whose users enter their own accounts builds the client per call instead: see [Declarations your users enter](#declarations-your-users-enter).

## Declarations

Everything the fleet works with is declared in code, so it is reviewed in the repo like the rest of the app:

- **Accounts** ([`options.accounts`](reference/fleet-client.md#optionsaccounts)): a provider account (a Hetzner project, an AWS account, a Vultr, Linode or DigitalOcean account, a GCP project) with an id your app chooses. A deployment may declare several per provider. Every row records the account it lives in; the sweep, the catalog, the limits and the concurrency caps all work per account. See [Accounts and credentials](accounts-and-credentials.md).
- **Regions** ([`options.regions`](reference/fleet-client.md#optionsregions)): a name and an ordered list of candidates, each an account, a location and a server type. The component ships no region names. See [Regions and failover](regions-and-failover.md).
- **Firewalls** ([`options.firewalls`](reference/fleet-client.md#optionsfirewalls)) and **key sets** ([`options.keySets`](reference/fleet-client.md#optionskeysets)): rules and public keys under a name, made in each account (or location) the first time a server there names them. See [Firewalls and SSH keys](firewalls-and-keys.md).

Reserved IPs and images are not declared: they are created by calls, and pin the creates that use them.

## Declarations your users enter

An app whose users bring their own provider accounts (bring your own keys) can't write their accounts, regions and firewalls in code. Build the client on each call instead, from the settings the user saved (here in a `fleetSettings` table of the app's own; the keys they entered go to a secret store the `credentials` handle reads, as in [Credentials that need a network call](accounts-and-credentials.md#credentials-that-need-a-network-call)):

```ts
/** What the app's user entered: the declarations an app with fixed accounts writes in code. */
type FleetSettings = Pick<
  FleetOptions,
  "accounts" | "regions" | "firewalls" | "keySets"
>;

/**
 * The fleet for the settings the user saved, built on each call. The keys
 * they entered are in the app's secret store, by account id. Each call
 * records its config by hash, so an edit applies from the next call on.
 * The constructor checks every declaration, so a bad setting throws here,
 * in the call that uses it.
 */
function fleetFrom(settings: FleetSettings): Fleet {
  return new Fleet(components.fleet, {
    ...settings,
    fleetId: process.env.FLEET_ID ?? "",
    credentials: { action: internal.readmeExamples.vaultCredentials },
    bootScript: { query: internal.bootScript.render },
    onEvent: internal.fleet.onEvent,
    bootUrlBase: `${process.env.CONVEX_SITE_URL}/fleet/booted`,
  });
}

/** The settings the user last saved (none yet: no accounts). */
async function savedSettings(
  ctx: Pick<QueryCtx, "db">,
): Promise<FleetSettings> {
  const saved = await ctx.db.query("fleetSettings").first();
  return saved?.declarations ?? { accounts: [] };
}

/** The fleet as the user last saved it, in a query or a mutation (the crons' wrappers included). */
export async function savedFleet(ctx: Pick<QueryCtx, "db">): Promise<Fleet> {
  return fleetFrom(await savedSettings(ctx));
}

/** The saved settings, for an action, which has no `ctx.db`. */
export const fleetSettings = internalQuery({
  args: {},
  returns: v.any(),
  handler: (ctx): Promise<FleetSettings> => savedSettings(ctx),
});

/** Every minute (from `crons.ts`, in place of `fleet.tick`), under the saved settings. */
export const savedTick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await (await savedFleet(ctx)).tick(ctx);
    return null;
  },
});

/** From an action: the settings come through a query first. */
export const refreshSaved = internalAction({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    const settings: FleetSettings = await ctx.runQuery(
      internal.readmeExamples.fleetSettings,
      {},
    );
    await fleetFrom(settings).refresh(ctx, id);
    return null;
  },
});
```

This works because each call sends the component the config it was built from, and the component records each config it hasn't seen under its hash (an indexed read per call, a write only for a new one). What to know:

- **Build it the same way everywhere**, the crons' `tick`, `sweep` and `syncCatalog` wrappers included: from `ctx.db` in a query or mutation (`savedFleet`), and in an action, which has none (to call [`usage`](reference/register.md#usage), say), from settings read through a query first (`refreshSaved`). The booted route is the exception: `http.ts` mounts [`bootedHandler`](reference/background.md#bootedhandler) once, when the module loads, so it comes from a fleet built at module level (`fleetFrom({ accounts: [] })`, say) with the same `fleetId` and the same `credentials` and `onEvent` handles: a server that calls before its create's reply is recorded is looked up through that fleet, by the account id its row records, so the handle must answer for the user's accounts. An app with no `bootUrlBase` mounts no route at all ([Without a callback](boot-scripts.md#without-a-callback)). Each works on the accounts and firewalls of the config it is given: a cron built from a fixed config syncs and sweeps only the accounts that config declares, and two configs with different rules for one firewall each queue an update back to their own rules, as in a [rollout](firewalls-and-keys.md#kept-to-the-declared-rules). Keep `fleetId` the same on every call ([One fleet id per deployment](#one-fleet-id-per-deployment)).
- **A firewall's rules edit** reaches every copy made from it at the next `tick` (or create, snapshot, copy or power call), so within a minute. An update already queued when the user saves still sends the rules it was queued with, and while it is in flight (up to five minutes) a call queues nothing more; the first `tick` after it lands sends the newest rules. A firewall or key set removed or renamed keeps what was made from it while a row registers it ([Never deleted while a row registers them](firewalls-and-keys.md#never-deleted-while-a-row-registers-them)).
- **A region's edit** applies to creates started after it. A create already started, its failover included, goes on through the candidates of the config it started under, and its later attempts carry that config too. Servers stay where they were made.
- **Background work on a row** (a create's retries, its boot script, its events) uses the config the row was created under, as above; deletes, power changes and `tick` use the calling config. Recorded configs are never removed, so that work always finds its config, and the component's `config` table gains a row for each distinct config: one for each save that changes the settings.
- **An account the user removes:** delete its servers and other resources first, and have the `credentials` handle answer for its id until they are gone. A delete still works once the account is no longer declared, but the sweep and the catalog visit declared accounts only ([Accounts](accounts-and-credentials.md#accounts)).

## The credentials handle

The component never stores a credential. It calls your `credentials` handle each time it is about to call a provider, with the account, the purpose of the call and the fleet id of the configuration the job runs under, uses the answer in memory for that call, and keeps nothing:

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

The handle may be a query, as here, or an action, for credentials that need a network call; declare which with `{ query }` or `{ action }`. Purposes, read-only tokens and the fleet-id check are on [Accounts and credentials](accounts-and-credentials.md#the-credentials-handle).

## The boot script handle

An optional `bootScript` handle renders each server's boot script (cloud-init, or the provider's equivalent) inside the create action, just before the provider call. It receives the row's id and tenant, the create's `bootParams`, the booted URL and the server's single-use token, and returns the script as a string, which the adapter encodes for its provider. The component never stores the script:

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

See [Boot scripts](boot-scripts.md).

## The event hook

An optional `onEvent` mutation receives every event, wrapped as `{ event }` (Convex refuses a union as a function's top-level arguments), through the component's own `callbacks` work pool:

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

The id an event is about is always the row it concerns. For a region create's later attempts, `attemptOf` carries the first attempt's id, the one `createServer` returned: map an event to the id your app holds with `attemptOf ?? id`. A `failed` status is final only when it carries no `failingOver`. See [Events](events.md).

## The booted route

The server calls its booted URL once its boot script has run. Mount the handler at the path of `bootUrlBase`, for `POST` (an app whose servers can't reach its backend omits `bootUrlBase` and skips this: [Without a callback](boot-scripts.md#without-a-callback)):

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

## The crons

Three of the component's methods are meant for your crons, each wrapped in an internal mutation of your own:

- [`tick`](reference/background.md#tick), every minute: it resolves creates whose provider reply was lost, retries stuck deletes, reads pending images, brings made firewalls to their declared rules, and raises `bootMissed` for servers past their boot deadline when the scheduled check was lost.
- [`sweep`](reference/background.md#sweep), daily: it compares the register with what each declared account lists, deletes only what is provably this deployment's and reports the rest. See [The sweep](the-sweep.md).
- [`syncCatalog`](reference/catalog.md#synccatalog), hourly: it reads each account's locations, server types, prices, stock and limits. See [Catalog and prices](catalog-and-prices.md).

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

## Who may do what

The component can't authorise callers. Your functions decide who may create, read or delete a resource, and give a tenant, if you use one, from `ctx.auth` or your own tables, never from a client's arguments. The example keeps its creates and deletes internal; [Servers](servers.md#reading-a-tenants-server) shows a public query that answers only the caller's tenant.

## One fleet id per deployment

`fleetId` names the deployment: every resource the component makes carries it, and nothing is deleted, by a call or by the sweep, unless it carries this deployment's fleet id. Read it from an environment variable and give dev and prod different values. The component refuses to create or delete without one (`NO_FLEET_ID`). See [Security](security.md#a-fleet-id-per-deployment).
