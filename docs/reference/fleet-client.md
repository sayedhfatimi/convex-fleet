# Fleet client

The `Fleet` class and the options you construct it with. Import it with `import { Fleet } from "@sayedhfatimi/convex-fleet"`. Its methods are on the other reference pages, grouped by what they do; the [overview](README.md#which-context-each-method-takes) lists which `ctx` each takes. The three handle options, `credentials`, `bootScript` and `onEvent`, are on [Hooks](hooks.md).

## `Fleet`

```ts
new (component: ComponentApi, options: FleetOptions): Fleet;
```

Construct one `Fleet` per mount of the component, at module level in a file of your Convex functions, and import it everywhere. The constructor doesn't call Convex and needs no `ctx`: it checks every declaration and keeps both arguments as the public properties `component` and `options`.

**Parameters:**

- `component` ([`ComponentApi`](mounting.md#componentapi)), required. The mounted component, `components.<name>` from your generated `api` file, where `<name>` is the name you mounted it under (`fleet` by default).
- `options` ([`FleetOptions`](types.md#fleetoptions)), required. The declarations and handles; each key has its entry below.

**Returns:** a `Fleet`.

**Errors:** the constructor throws `FleetError` with code `VALIDATION` for a declaration the component can't serve:

- `a fleet id is 1 to 16 lower-case letters and digits`: `fleetId` is set but malformed. An empty one is accepted here and refused at the first create or delete (`NO_FLEET_ID`).
- `duplicate`: two accounts, regions, firewalls or key sets share a name. The message names which.
- `an account needs an id`: an account's `id` is empty.
- `: concurrency must be a positive integer`: an account's `concurrency` isn't one.
- `must be a type, or a prefix ending in "*"`: a `catalog.types` entry has a `*` anywhere but at its end.
- `must be a location code`: a `catalog.locations` entry is empty or has a `*`.
- `a simulated account needs an endpoint`: `simulated` without `endpoint`.
- `an endpoint needs`: `endpoint` without `simulated`; a real account's override goes in `testEndpoints`.
- `must be an http(s) URL`: a simulated account's `endpoint` is not an `http` or `https` URL; it may carry no user, password, query or fragment either.
- `testEndpoints: undeclared account "`: a `testEndpoints` key names no declared account.
- `a simulated account takes its`: a `testEndpoints` key names a simulated account.
- `must be http:// (to a private IP or a single-label host)`: a test endpoint uses another scheme.
- `must name a private IP or a single-label host, not "`: a test endpoint names a public host.
- `names undeclared account`: a region candidate names an account not declared.
- `bootUrlBase must be an http(s) URL without a query, where the app mounts the booted handler`: a given `bootUrlBase` isn't one.
- `invalid duration: "`: `sweep.grace`, `bootDeadline`, `retention.rows` or `retention.sweep` isn't a duration.
- `retention.rows must be at least `: `retention.rows` is shorter than a day (`"1d"`).
- `retention.sweep must be at least `: `retention.sweep` is shorter than a day (`"1d"`).

**Behaviour:**

- Every declaration is checked here, so a bad one fails when your functions load, not at the first create.
- Each method call sends the component the declarations and the handles as plain data, never a credential. The component records them under their hash; each row keeps the hash it was created under, so a create's background work uses the declarations it was created with, while deletes, power changes, `tick` and the sweep use the calling deployment's.
- Construct one `Fleet` per mount. Two instances whose declarations differ, on one mount, each bring a firewall they both declare back to their own rules on every call ([Firewalls and SSH keys](../firewalls-and-keys.md#kept-to-the-declared-rules)).

**Example:**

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

**See also:** [What your app writes](../what-your-app-writes.md#the-client), [Get started](../get-started/README.md).

## `component`

```ts
public component: ComponentApi,
```

The first constructor argument, kept as a public property. The methods of `Fleet` call the component's functions through it.

## `options`

```ts
public options: FleetOptions,
```

The second constructor argument, kept as a public property, as given.

## `options.fleetId`

```ts
fleetId: string;
```

This deployment's fleet id: 1 to 16 lower-case letters and digits. Required.

**Behaviour:**

- Every resource the component makes carries it, and nothing is deleted, by a call or by the sweep, unless it carries it. Dev and prod must have different fleet ids.
- An empty fleet id is accepted by the constructor, so a deployment without the variable set still loads; every create, delete, power change, `tick`, sweep and adoption then throws `NO_FLEET_ID`.
- Read it from an environment variable: `fleetId: process.env.FLEET_ID ?? ""`.

**See also:** [Security](../security.md#a-fleet-id-per-deployment).

## `options.accounts`

```ts
accounts: AccountDecl[];
```

The provider accounts the fleet uses. Required; it may be empty. Each ([`AccountDecl`](types.md#accountdecl)) has these fields:

**Fields:**

- `id` (`string`), required. Your id for the account, unique among them. Rows, calls, region candidates and the `credentials` handle name it.
- `provider` ([`ProviderName`](types.md#providername)), required. The account's provider.
- `catalog` (`{ types?: string[]; locations?: string[] }`), optional. What the catalog sync keeps: server types, each a name or a prefix ending in `*`, and location codes. Without `types`, AWS keeps the types its candidates in the declared regions name, and every other provider every type.
- `concurrency` (`number`), default `4`. The most provider calls in flight for the account at once.
- `simulated` (`true`), optional. The account talks to a stand-in at `endpoint`, never to the provider, and the `credentials` handle is never asked for it.
- `endpoint` (`string`), optional. A simulated account's stand-in: an `http` or `https` URL without a query or fragment. Required with `simulated`, refused without it.
- `gcp` (`{ network: string; subnetworks?: Record<string, string> }`), optional. A GCP account's VPC network, by name, and a subnetwork per region; without it, servers go on the project's `default` network. Refused on another provider's account. See [what each account needs](../accounts-and-credentials.md#what-each-account-needs).
- `aws` (`{ metadata?: { tokens?: "required" | "optional"; hopLimit?: number } }`), optional. An AWS account's instance metadata options for the servers it creates: by default `tokens: "required"` (IMDSv2 only) and `hopLimit: 1`, so a container behind a bridge network can't read a server's user data; each field set replaces only its own default (`hopLimit` 1 to 64). Applies to creates registered afterwards: one already queued, every attempt of a region create included, keeps the config it was registered with. Refused on another provider's account. See [what each account needs](../accounts-and-credentials.md#what-each-account-needs).

**See also:** [Accounts and credentials](../accounts-and-credentials.md).

## `options.regions`

```ts
regions?: RegionDecl[];
```

Declared regions, each a name and its ordered candidates ([`RegionDecl`](types.md#regiondecl), [`RegionCandidate`](types.md#regioncandidate)). Optional; region names must be unique, and every candidate must name a declared account.

**See also:** [Regions and failover](../regions-and-failover.md).

## `options.firewalls`

```ts
firewalls?: FirewallDecl[];
```

Declared firewalls, each a name, its inbound rules and optional outbound rules ([`FirewallDecl`](types.md#firewalldecl)). Optional; names must be unique. A firewall is made in each account (or location) the first time a server there names it, and kept to these rules by `tick`.

**See also:** [Firewalls and SSH keys](../firewalls-and-keys.md).

## `options.keySets`

```ts
keySets?: KeySetDecl[];
```

Declared SSH key sets, each a name and its public keys ([`KeySetDecl`](types.md#keysetdecl)). Optional; names must be unique.

**See also:** [Firewalls and SSH keys](../firewalls-and-keys.md).

## `options.sweep`

```ts
sweep?: { dryRun?: boolean; grace?: string };
```

How the sweep behaves. Optional.

**Fields:**

- `dryRun` (`boolean`), default `false`. Every delete becomes a `wouldDelete` finding and a `sweepReported` event; nothing is deleted.
- `grace` (`string`), default `"1h"`. Nothing younger is touched or reported by the sweep, and an `unknown` server row is given up on (`failed`) only after it (an image row only after 24 hours, or the grace if longer). A duration such as `"30m"` or `"2h"`; [`DEFAULT_SWEEP_GRACE`](types.md#default_sweep_grace).

**See also:** [The sweep](../the-sweep.md#a-dry-run-first).

## `options.retention`

```ts
retention?: { rows?: string; sweep?: string };
```

What [`tick`](background.md#tick) purges, and after how long. Optional: without it, nothing is ever purged, and the register and the sweep's history grow for as long as the deployment runs.

**Fields:**

- `rows` (`string`), optional. At least `"1d"`. A register row that became `deleted` or `failed` longer ago than this is purged. Never purged: a protected row; a live row; a row whose resource may still exist as far as the fleet can tell (a create whose outcome could never be known, `unverifiable`; a row whose resource a sweep listed once the row had ended, such as a `late` image, an orphan whose delete was refused, or a `failed` row the sweep listed before the app deleted it, until the sweep deletes it or two complete listings at least an hour apart no longer have it); and a failover chain while any attempt in it is live, which goes only whole. The sweep only sees what it lists, so run it over every account and kind you retain. The minimum means a listing that briefly leaves out a resource that exists never lets its row go before the next sweeps see it again. A duration such as `"30d"`.
- `sweep` (`string`), optional. At least `"1d"`. Sweep runs and adoption runs that finished longer ago than this are purged with their findings, and so are sightings the sweep hasn't listed for that long, or for 7 days, whichever is longer (a sighting holds the first-seen time that is the grace for a resource with no creation time, so it must outlast the next listing). A run still going is never purged, nor one whose orphan deletes or carrier writes have not all completed. The minimum leaves each run's late work time to land, and your app time to read the findings. A duration such as `"90d"`.

**Behaviour:**

- After its reconciliation, each `tick` schedules one bounded batch of purging in its own transaction, so nothing in it can undo the tick: at most 50 register writes and 50 sweep-history deletes, so a backlog clears over successive ticks.
- A row kept for one of the reasons above is looked at again a `rows` later.
- A failover chain longer than 50 rows (more attempts than one tick purges) is kept.
- Whether the sweep still sees a row's resource is kept on the row itself, so purging the sweep's history never lets a row go whose resource the sweep still lists. A resource in an account or kind the sweep never lists is never seen: its row goes once `rows` has passed.
- A purged row drops out of [`usage`](register.md#usage): with `rows` set, `usage` over a period that ended longer ago than `rows` is incomplete. `get` of a purged row's id returns `null`; a surviving row that names it (a server's `reservedIp`, `firewalls` and `keyRows`, an image's `source` and `group`) keeps the id.
- A row that became `deleted` or `failed` before 0.1.1 is counted from when retention first sees it, so a sweep has a full `rows` to find a resource that outlived it.

**See also:** [The register](../the-register.md#retention), [The sweep](../the-sweep.md#retention).

## `options.bootDeadline`

```ts
bootDeadline?: string;
```

How long after a server becomes `created` it has to call its booted URL before `bootMissed` is raised. Optional; defaults to `"15m"` ([`DEFAULT_BOOT_DEADLINE`](types.md#default_boot_deadline)). Only servers created while a `bootScript` handle and a `bootUrlBase` are declared have a deadline.

**See also:** [Boot scripts](../boot-scripts.md#the-deadline).

## `options.bootUrlBase`

```ts
bootUrlBase?: string;
```

The URL your app mounts [`bootedHandler`](background.md#bootedhandler) at, such as `` `${process.env.CONVEX_SITE_URL}/fleet/booted` ``. Optional; when given, an `http` or `https` URL without a query or fragment. Each server's boot script gets this URL as `bootedUrl`, and POSTs its single-use token to it in the body or the `Authorization` header, never the URL.

Omit it when your servers can't reach your backend (a local or self-hosted one with no tunnel): no booted token is made, the `bootScript` handle gets `bootedUrl` and `bootToken` as `null`, servers stay `created` (never `booted`), and no deadline is set, so `bootMissed` never fires. Servers made while a base was declared keep their token and deadline. A handle that declares its own `v.string()` args instead of [`bootScriptArgs`](hooks.md#bootscriptargs) rejects the `null`s, and every create then fails.

**See also:** [Boot scripts](../boot-scripts.md#the-booted-url).

## `options.testEndpoints`

```ts
testEndpoints?: Record<string, string>;
```

Per real account (by id), a stand-in for its provider's API, for tests and CI probes. Optional. The app's real credentials go with each call, so only `http://` to a private IP literal (`10/8`, `172.16/12`, `192.168/16`, `127/8`, `::1`, `fc00::/7`) or to a single-label host name is accepted, checked at construction and again before every call. A simulated account takes its `endpoint` instead.

**Example:**

```ts
/** CI: a real account's calls go to a mock on the job's own network, with the app's real credentials. */
export const ciEndpoints: FleetOptions["testEndpoints"] = {
  "hetzner-main": "http://hetzner-mock:4010",
};
```

**See also:** [Test endpoints](../accounts-and-credentials.md#test-endpoints).
