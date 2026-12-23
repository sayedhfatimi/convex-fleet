# Types

Every type the package exports, `FleetError`, the return validators and the constants, from `@sayedhfatimi/convex-fleet`. The methods that take and return them are on the other reference pages; each entry links to them.

## Resources

What the register holds about a resource, and the names it uses.

### `ResourceInfo`

```ts
export type ResourceInfo = {
  id: string;
  kind: ResourceKind;
  account: string;
  provider: ProviderName;
  location?: string;
  tenant?: string;
  name: string;
  status: ResourceStatus;
  /**
   * The fleet id the row was written under: the deployment's own, or
   * another fleet's in data imported from another deployment.
   */
  fleetId: string;
  protected: boolean;
  adopted: boolean;
  providerId?: string;
  group?: string;
  region?: string;
  /**
   * A region create's attempt: its candidate's place in the region's
   * declared list (`index`, from 0) and the list's length (`of`).
   */
  attempt?: { index: number; of: number };
  /** On a region create's later attempts: the first attempt's id, which `createServer` returned. */
  attemptOf?: string;
  serverType?: string;
  image?: string;
  /** A server's declared key sets, by name, as its create named them; absent when it named none. */
  keySetNames?: string[];
  /** The reserved IP's row id. */
  reservedIp?: string;
  ip?: string;
  expiresAt?: number;
  /** An image's locations, where one image id is held in several (a copy keeps its id). */
  imageLocations?: string[];
  /** The locations such an image is still being copied to. */
  pendingLocations?: string[];
  costAtCreation?: Cost;
  createdAt: number;
  /** When the provider was first asked to make it (or it was adopted); usage counts from here. */
  startedAt?: number;
  bootedAt?: number;
  deletedAt?: number;
  failure?: string;
  observed?: Observed;
};
```

A row as the register holds it. [`get`](register.md#get) and [`list`](register.md#list) return it.

- `id` is the row's own id; on a region create's later attempts, `attemptOf` is the first attempt's, and `attempt` is the candidate's place in the declared list (`index`, from 0) and the list's length (`of`).
- `providerId` is the provider's id once known; `ip` is a server's or reserved IP's address; `reservedIp` is a server's reserved IP's row id.
- `group` is a declared firewall's or key set's name, or for an image and its copies the first image's row id.
- `image` is a server's provider image id; `imageLocations` and `pendingLocations` are where an image that keeps its id across locations is held, and still being copied to.
- `fleetId` is the fleet id the row was written under. A row whose `fleetId` isn't the deployment's own came from another deployment's data (an import): this deployment never deletes its resource ([The register](../the-register.md#imported-data)).
- `costAtCreation` is the price recorded when the row was created ([`Cost`](#cost)).
- `createdAt`, `startedAt`, `bootedAt`, `deletedAt` and `expiresAt` are epoch milliseconds: when the row was written, when the provider was first asked to make it (or it was adopted), when the server called its booted URL, when it was deleted, and when the sweep deletes it.
- `failure` says why the row failed, or what is going wrong with it; `observed` is what the provider last reported ([`Observed`](#observed)).

**See also:** [`vResourceInfo`](#vresourceinfo), [The register](../the-register.md#what-a-row-holds).

### `RefreshOutcome`

```ts
export type RefreshOutcome =
  | "queued"
  | "alreadyQueued"
  | "nothingToRead"
  | "otherFleet";
```

What [`refresh`](register.md#refresh) did: `queued` a read; or nothing, because the row's status has nothing to read (`nothingToRead`: `requested`, `creating`, `deleting`, `deleted`, `failed`), because a refresh of the row is already queued (`alreadyQueued`), or because the row is another fleet's (`otherFleet`). Where more than one applies, `otherFleet` wins, then `nothingToRead`.

**See also:** [`vRefreshOutcome`](#vrefreshoutcome).

### `ResourceKind`

```ts
export type ResourceKind =
  | "server"
  | "reservedIp"
  | "firewall"
  | "sshKey"
  | "image";
```

The five kinds of resource the register holds.

### `ResourceStatus`

```ts
export type ResourceStatus =
  | "requested"
  | "creating"
  | "unknown"
  | "created"
  | "booted"
  | "deleting"
  | "deleted"
  | "failed";
```

A row's lifecycle: `requested` (written, queued), `creating` (the provider was asked; a server create refused as rate-limited goes back to `requested` and is queued again, up to five attempts), `unknown` (the provider may have made it; reconciliation looks it up by token), `created`, `booted` (the server called its booted URL), `deleting`, `deleted` and `failed`.

**See also:** [What a row goes through](../servers.md#what-a-row-goes-through).

### `Observed`

```ts
export type Observed = {
  state: string;
  at: number;
  missing?: true;
  missingSince?: number;
};
```

What the provider last reported of a resource (`state`, its own word: `running`, `available`, `attached` and so on) and when (`at`). `missing` is set once the sweep found it no longer listed, and `missingSince` is when it was first found missing, kept while later reads still miss it; [usage](../usage.md#how-time-is-counted) stops counting there.

### `Cost`

```ts
export type Cost = {
  hourly?: string;
  monthly?: string;
  /** Absent when `source` is `"unknown"`. */
  currency?: string;
  source: "catalog" | "app" | "unknown";
};
```

A price, as decimal strings (never floats) in `currency`. `source` says where it came from: the synced catalog (net, excluding VAT), the app's own figure, or unknown (then there is no `currency` and there are no figures).

### `ProviderName`

```ts
export type ProviderName =
  | "hetzner"
  | "aws"
  | "vultr"
  | "linode"
  | "digitalocean"
  | "gcp";
```

The six providers with built-in adapters (`gcp` is Google Compute Engine).

**See also:** [Providers](../providers/README.md).

### `IdCarrier`

```ts
export type IdCarrier = "labels" | "tags" | "name" | "description" | "none";
```

Where a kind of resource carries the fleet id and the row's token: key/value `labels` (Hetzner, and GCP, whose label keys are `convex-fleet-fleet` and `convex-fleet-token` since its keys can't hold a `/`), `tags` (key/value on AWS, bare strings `convex-fleet-fleet:<id>` and `convex-fleet-token:<token>` on DigitalOcean, Vultr and Linode), the carrier `cf-<fleetId>-<token>` at the end of its `name` or in its `description`, or `none`, where the provider has nowhere to put it: such a kind is only reported by the sweep, and a direct delete needs the row's stored fleet id to equal the deployment's.

### `Capabilities`

```ts
export type Capabilities = {
  /** Reserved IPs pin a create to their account and location. */
  reservedIps:
    | false
    | { attach: "atCreate" | "afterReady"; pinsLocation: true };
  /**
   * Where the component materialises declared firewalls and key sets: once
   * per account (`account`), or once per location, that is per region
   * (`location`, AWS: security groups and key pairs belong to a region).
   */
  scope: { firewall: "account" | "location"; sshKey: "account" | "location" };
  /**
   * `selectorTag`: the firewall applies to servers carrying a tag.
   * `outbound`: the provider takes outbound rules (a declared `outbound`,
   * rules or `[]`, on a provider without it throws
   * `CAPABILITY "firewalls.outbound"`). `denyAllOutbound`: the provider can
   * express `outbound: []`, deny all outbound (Hetzner can't: with no
   * outbound rules it allows all); `outbound: []` where it can't throws
   * `CAPABILITY "firewalls.outbound"` too, and a region skips that candidate.
   */
  firewalls:
    | false
    | {
        attach: "atCreate" | "afterCreate" | "selectorTag";
        outbound: boolean;
        denyAllOutbound: boolean;
      };
  /**
   * `object`: keys are provider objects, registered once and referenced by
   * id. `inline`: the key text goes in the create call (Linode), so a key
   * set materialises as no provider object and no row.
   */
  sshKeys: false | "object" | "inline";
  /**
   * `regional`: an image lives in one location (AWS AMIs, DigitalOcean
   * snapshots), so it pins a create's location too. `copy`: it can be
   * copied to another location: `newObject` makes a new image with its own
   * id (AWS; the component keeps its own row, joined by `group`),
   * `sameObject` adds a location to the same image id (DigitalOcean's
   * transfer; no second row). `snapshotReboots`: taking one reboots the
   * server unless asked not to.
   */
  images:
    | false
    | {
        regional: boolean;
        copy: false | "newObject" | "sameObject";
        snapshotReboots: boolean;
      };
  /** Power on, off and reboot. */
  power: boolean;
  /** The catalog has a stock signal (advisory: a create stays authoritative). */
  stock: boolean;
  /** Account limits (AWS Service Quotas). */
  quotas: boolean;
  /** `bestEffort`: prices may be missing (AWS's Price List API). */
  prices: false | "complete" | "bestEffort";
  /**
   * How the adapter sends a boot script: its encoding, its size limit in
   * bytes before encoding, and whether only some locations accept one
   * (`locationCapability`: the catalog's `bootScript` per location).
   */
  bootScript: {
    encoding: "base64" | "plain";
    maxBytes: number;
    gate: "none" | "locationCapability";
  };
  /**
   * Where each kind carries the fleet id. Linode SSH keys are `none` with
   * `sshKeys: "inline"`: keys go inline, with no provider object and no row.
   */
  carriers: Record<ResourceKind, IdCarrier>;
  /**
   * Whether this adapter classifies its provider's `capacity` and `quota`
   * refusals (from the provider's reference and field evidence until its
   * live test confirms them); a region fails over on a class only where it
   * does.
   */
  failover: { capacity: boolean; quota: boolean };
};
```

What a provider's adapter declares it can do; asking for what it doesn't declare throws `CAPABILITY`, naming the capability. [`capabilities`](catalog.md#capabilities) returns it, and [Providers](../providers/README.md#the-capability-matrix) tabulates every provider's.

### `ListResult`

```ts
export type ListResult = {
  page: ResourceInfo[];
  isDone: boolean;
  continueCursor: string;
};
```

A page of [`list`](register.md#list), in the order of the index it was read through, descending.

## Declarations and options

### `FleetOptions`

```ts
export type FleetOptions = {
  /**
   * This deployment's fleet id, `[a-z0-9]{1,16}`; dev and prod must differ.
   * The component refuses to create or delete without one.
   */
  fleetId: string;
  accounts: AccountDecl[];
  regions?: RegionDecl[];
  firewalls?: FirewallDecl[];
  keySets?: KeySetDecl[];
  /** The app's credentials per account and purpose, or `null` when the account has none on this deployment. Never stored. */
  credentials: QueryOrAction<CredentialsArgs, ProviderCredentials | null>;
  /** Renders a server's boot script. Its result is never stored. */
  bootScript?: QueryOrAction<BootScriptArgs, string>;
  /**
   * Called through the `callbacks` pool with each event, as `{ event }`
   * (Convex refuses a union as a function's top-level args).
   */
  onEvent?: FunctionReference<"mutation", "internal", OnEventArgs, null>;
  /** `dryRun` defaults to `false`, `grace` to `DEFAULT_SWEEP_GRACE`. */
  sweep?: { dryRun?: boolean; grace?: string };
  /**
   * Opt-in purging by `tick`, each a duration: `rows`, register rows
   * `deleted` or `failed` longer ago (never a protected row, a live one, or
   * one whose resource the sweep still lists, so run the sweep over every
   * account and kind you retain); `sweep`, sweep and adoption runs
   * finished longer ago, with their findings, and sightings not seen for
   * that long (and at least 7 days). Absent, nothing is ever purged.
   */
  retention?: { rows?: string; sweep?: string };
  /** Defaults to `DEFAULT_BOOT_DEADLINE`. */
  bootDeadline?: string;
  /**
   * The URL the app mounts the booted handler at; servers POST their boot
   * token to it. Omitted, no booted token is made: servers stay `created`
   * (never `booted`), with no boot deadline and no `bootMissed`.
   */
  bootUrlBase?: string;
  /**
   * Per real account (by id), a stand-in for the provider's API, for tests
   * and CI probes. The app's real credentials go with each call, so only
   * `http://` to a private IP literal (`10/8`, `172.16/12`, `192.168/16`,
   * `127/8`, `::1`, `fc00::/7`) or to a single-label host name (a docker
   * container's, say) is accepted: the runtime has no DNS lookup to check
   * where a name leads. A simulated account takes its `endpoint` instead.
   */
  testEndpoints?: Record<string, string>;
};
```

The second argument of `new Fleet`. Each key has its entry: [`options.fleetId`](fleet-client.md#optionsfleetid), [`options.accounts`](fleet-client.md#optionsaccounts), [`options.regions`](fleet-client.md#optionsregions), [`options.firewalls`](fleet-client.md#optionsfirewalls), [`options.keySets`](fleet-client.md#optionskeysets), [`options.credentials`](hooks.md#optionscredentials), [`options.bootScript`](hooks.md#optionsbootscript), [`options.onEvent`](hooks.md#optionsonevent), [`options.sweep`](fleet-client.md#optionssweep), [`options.retention`](fleet-client.md#optionsretention), [`options.bootDeadline`](fleet-client.md#optionsbootdeadline), [`options.bootUrlBase`](fleet-client.md#optionsbooturlbase) and [`options.testEndpoints`](fleet-client.md#optionstestendpoints).

### `AccountDecl`

```ts
export type AccountDecl = {
  id: string;
  provider: ProviderName;
  catalog?: { types?: string[]; locations?: string[] };
  concurrency?: number;
  simulated?: true;
  endpoint?: string;
  /**
   * A GCP account's VPC network (a network's name in the account's
   * project), and its subnetwork per region (`{ "us-central1": "web" }`).
   * Absent, servers go on the `default` network. Refused on another
   * provider's account.
   */
  gcp?: { network: string; subnetworks?: Record<string, string> };
  /**
   * An AWS account's instance metadata options for the servers it
   * creates. By default a create requires IMDSv2 tokens
   * (`tokens: "required"`) with a hop limit of 1 (`hopLimit`, 1 to 64), so
   * a container behind a bridge network can't read the server's user data;
   * each field set replaces only its own default. Refused on another
   * provider's account.
   */
  aws?: {
    metadata?: { tokens?: "required" | "optional"; hopLimit?: number };
  };
};
```

A provider account, declared in code. Its fields are under [`options.accounts`](fleet-client.md#optionsaccounts).

### `RegionDecl`

```ts
export type RegionDecl = { name: string; candidates: RegionCandidate[] };
```

A declared region: its name and its candidates, tried in order.

**See also:** [Regions and failover](../regions-and-failover.md).

### `RegionCandidate`

```ts
export type RegionCandidate = {
  account: string;
  location: string;
  serverType: string;
  image?: string;
};
```

One candidate of a region: a declared account, the provider's location code and server type, and optionally a base-image reference, resolved in the candidate's location, for a create that names no image.

### `FirewallDecl`

```ts
export type FirewallDecl = {
  name: string;
  inbound: FirewallRule[];
  outbound?: FirewallRule[];
};
```

A declared firewall: its name, inbound rules and optional outbound rules. The same rule holds on every provider:

- `outbound` omitted: the provider's default, all outbound traffic allowed.
- `outbound: []`: all outbound traffic denied. A provider that can't express that (`firewalls.denyAllOutbound` false: Hetzner and Vultr) refuses it with `CAPABILITY "firewalls.outbound"` at the call, before any write or request, and a region create skips that candidate.
- A list of rules: outbound traffic to those destinations only, on a provider that takes outbound rules.

### `FirewallRule`

```ts
export type FirewallRule = {
  protocol: "tcp" | "udp" | "icmp";
  ports?: string;
  sources: string[];
};
```

One firewall rule. `ports` is a port or a range (`"22"`, `"8000-8100"`); absent, every port. `sources` are CIDRs; on an outbound rule they are the destinations.

### `KeySetDecl`

```ts
export type KeySetDecl = { name: string; publicKeys: string[] };
```

A declared SSH key set: its name and its public keys, in OpenSSH form.

### `QueryOrAction`

```ts
export type QueryOrAction<Args extends Record<string, unknown>, Returns> =
  | {
      query: FunctionReference<"query", "internal", Args, Returns>;
      action?: never;
    }
  | {
      action: FunctionReference<"action", "internal", Args, Returns>;
      query?: never;
    };
```

A handle option: exactly one of `query` or `action`, since a function handle carries no kind at runtime.

## Credentials and handles

### `CredentialsArgs`

```ts
export type CredentialsArgs = {
  account: string;
  purpose: CredentialPurpose;
  /**
   * The fleet id of the config the job acts under. A handle compares it with
   * the deployment's own and returns `null` on a mismatch, so a job imported
   * from another deployment's data gets no credentials.
   */
  fleetId: string;
};
```

What the `credentials` handle receives. See [`options.credentials`](hooks.md#optionscredentials).

### `CredentialPurpose`

```ts
export type CredentialPurpose =
  | "create"
  | "read"
  | "delete"
  | "power"
  | "list"
  | "catalog"
  | "quota"
  | "price";
```

What a provider call is for. `price` is reserved; prices currently arrive with `catalog` credentials. See [Purposes](../accounts-and-credentials.md#purposes).

### `ProviderCredentials`

```ts
export type ProviderCredentials =
  | { token: string }
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { serviceAccountKey: string; projectId?: string }
  | { accessToken: string; projectId: string };
```

An API token (Hetzner, Vultr, Linode, DigitalOcean), AWS access keys, with a session token for temporary ones, or a GCP service account: its JSON key file's text (`serviceAccountKey`; the project is the key's `project_id` unless `projectId` names another), or an OAuth access token your app mints itself (`accessToken`, with the project it acts on).

### `EnvCredentialsMap`

```ts
export type EnvCredentialsMap = Record<
  string,
  | { token: string }
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { serviceAccountKey: string; projectId?: string }
  | { accessToken: string; projectId: string }
>;
```

For each account id, the names of the environment variables holding its credentials, for [`envCredentials`](hooks.md#envcredentials).

### `BootScriptArgs`

```ts
export type BootScriptArgs = {
  id: string;
  tenant: string | null;
  bootedUrl: string | null;
  bootToken: string | null;
  params: Record<string, Value>;
};
```

What the `bootScript` handle receives. `bootedUrl` and `bootToken` are both `null` exactly when the config declares no [`bootUrlBase`](fleet-client.md#optionsbooturlbase). See [`options.bootScript`](hooks.md#optionsbootscript).

### `OnEventArgs`

```ts
export type OnEventArgs = { event: FleetEvent };
```

What the `onEvent` mutation receives: the event, wrapped. See [`options.onEvent`](hooks.md#optionsonevent).

## Method inputs

### `CreateServerInput`

```ts
export type CreateServerInput = ServerFields &
  (
    | {
        /** A declared account's id. */
        account: string;
        location: string;
        serverType: string;
        image: ImageInput;
        region?: never;
      }
    | {
        /** A declared region's name. */
        region: string;
        /**
         * Used by every attempt; absent, each candidate's own `image` (a
         * base reference resolved in its location), and every candidate
         * then needs one (`VALIDATION`). A provider image id is refused
         * when the candidates span providers: use `{ base }` there.
         */
        image?: ImageInput;
        account?: never;
        location?: never;
        serverType?: never;
      }
  );
```

What [`createServer`](resources.md#createserver) takes: a declared account, a location, a server type and an image; or a declared `region`, with an optional image. Both share the fields `name`, `tenant`, `bootParams`, `reservedIp`, `firewalls`, `keySets`, `expiresAt`, `protected` and `cost`, each described under `createServer`.

### `ImageInput`

```ts
export type ImageInput = string | { base: string };
```

A provider image id; or a registered image's row id (from `snapshot` or `copy`), which pins the create to the image's account and, where images are regional, to the locations it is held in; or `{ base }`, a provider base-image reference resolved in the create's location.

**See also:** [Images](../images.md#creating-from-an-image).

### `CreateReservedIpInput`

```ts
export type CreateReservedIpInput = {
  /** A declared account's id. */
  account: string;
  location: string;
  /** Default `"reserved-ip"`. */
  name?: string;
  tenant?: string;
  /** The sweep never deletes a protected row's resource. */
  protected?: boolean;
};
```

What [`createReservedIp`](resources.md#createreservedip) takes.

### `SnapshotInput`

```ts
export type SnapshotInput = {
  /** The server's row id; it must be created. */
  server: string;
  name: string;
  /** Ask the provider not to reboot the server, where a snapshot would. */
  noReboot?: boolean;
  /** Defaults to the server's. */
  tenant?: string;
  protected?: boolean;
};
```

What [`snapshot`](resources.md#snapshot) takes.

### `AdoptInput`

```ts
export type AdoptInput = {
  /** A declared account's id. */
  account: string;
  kind: ResourceKind;
  /** Every criterion given must hold; at least one is needed. */
  match: AdoptMatch;
  tenant?: string;
  /** Stored on each adopted row (a firewall's declared name, say). */
  group?: string;
  /** The app's own cost figure (recorded with source `"app"`); absent, the cost is unknown. */
  cost?: { hourly?: string; monthly?: string; currency: string };
};
```

What [`adopt`](adoption.md#adopt) takes.

### `AdoptMatch`

```ts
export type AdoptMatch = {
  ids?: string[];
  namePrefix?: string;
  label?: [string, string];
};
```

Which provider resources `adopt` brings in: every criterion given must hold, and at least one is needed. `ids` are provider ids (at most [`MAX_ADOPT_IDS`](#max_adopt_ids)), `namePrefix` the start of a name, and `label` a key and value, matched against key/value labels or tags, or as the bare tag `key:value`.

### `ListInput`

```ts
export type ListInput = {
  tenant?: string;
  /** Needs `kind`. */
  account?: string;
  kind?: ResourceKind;
  /** Needs `region`, or `kind` with `account` or `tenant`. */
  status?: ResourceStatus;
  /**
   * A declared firewall's or key set's name, or the first image's id for an
   * image and its copies; needs `kind`.
   */
  group?: string;
  /** A declared region's name: the servers its creates made, every attempt. */
  region?: string;
  paginationOpts: PaginationOptions;
};
```

What [`list`](register.md#list) takes. The first filter given among `region`, `group`, `account`, `tenant` and `kind` chooses the index, and a filter that index can't honour is refused with `VALIDATION`.

## Events

### `FleetEvent`

```ts
export type FleetEvent =
  /**
   * A row changed status. A `failed` status with `failingOver` means the
   * create goes on under the region's next candidate; without it, `failed`
   * is final.
   */
  | {
      type: "status";
      id: string;
      status: ResourceStatus;
      previous: ResourceStatus;
      attemptOf?: string;
      failingOver?: true;
    }
  /** A server called its booted URL. */
  | { type: "booted"; id: string; attemptOf?: string }
  /** A server didn't call its booted URL by the deadline. */
  | { type: "bootMissed"; id: string; attemptOf?: string }
  /** A reserved IP (`reservedIp`, its row id) failed to attach to a created server. */
  | { type: "attachFailed"; id: string; reservedIp: string; reason: string }
  /** A declared firewall failed to attach to a server (`id`, its row). */
  | { type: "firewallAttachFailed"; id: string; reason: string }
  /** A delete was refused (another fleet's resource, say); the row is back to its previous status. */
  | { type: "deleteRefused"; id: string; reason: string }
  /** A delete ran out of retries; it is rechecked slowly. */
  | { type: "deleteStuck"; id: string; reason: string }
  /**
   * A firewall's rules update can never succeed (its provider lacks a
   * capability the declaration needs): it is not sent, and is tried again
   * only once the firewall's declaration changes.
   */
  | { type: "updateRefused"; id: string; reason: string }
  /** The sweep deleted a provider resource (`id`: its row, if it had one). */
  | {
      type: "sweepDeleted";
      account: string;
      kind: ResourceKind;
      providerId: string;
      runId: string;
      id?: string;
    }
  /** The sweep found something it may not delete, and why. */
  | {
      type: "sweepReported";
      account: string;
      kind: ResourceKind;
      providerId: string;
      runId: string;
      reason: string;
      id?: string;
    }
  /**
   * The catalog changed: a price (`hourly`, `monthly`, at `location`), a new
   * deprecation (`new` is `unavailableAfter`, ISO 8601), or a type no longer
   * offered (`removed`; at `location`, or anywhere when absent). Prices are
   * decimal strings in the account's currency.
   */
  | {
      type: "catalogChanged";
      account: string;
      serverType: string;
      location?: string;
      field: "hourly" | "monthly" | "deprecation" | "removed";
      old?: string;
      new?: string;
    };
```

Every event the `onEvent` hook receives, a union on `type`. An event's `id` is always the row it is about; map it to the id your app holds with `attemptOf ?? id`, and read a `failed` status as final only without `failingOver`.

**See also:** [Events](../events.md), [`vFleetEvent`](#vfleetevent).

## Reports

### `SweepReport`

```ts
export type SweepReport = {
  runId: string;
  account: string;
  kind: ResourceKind;
  dryRun: boolean;
  startedAt: number;
  /** Absent while the run is still listing. */
  finishedAt?: number;
  deleted: number;
  wouldDelete: number;
  reported: number;
  /** Why the listing stopped early; missing resources weren't looked for. */
  incomplete?: string;
  /** Why the run stopped: the credentials or the provider refused the listing, or its account has no credentials while the register holds rows there that may still exist. */
  failure?: string;
  /** The run ended because its account has no credentials (`failure` is set when the register still holds rows of the run's kind there that may still exist). */
  notConfigured?: true;
  /** The first `MAX_REPORT_FINDINGS` findings. */
  findings: SweepFinding[];
  /** The run has more findings than `findings` holds. */
  more: boolean;
};
```

One sweep run, an account and a kind, and what it found, as [`sweepReport`](background.md#sweepreport) returns it. `finishedAt` is absent while it is still listing; `incomplete` says why a listing stopped early, and `failure` why the run stopped. `notConfigured` is set on a run that ended because its account's `credentials` handle answered `null`, whether it ended quietly or with a `failure`. `findings` holds the first [`MAX_REPORT_FINDINGS`](#max_report_findings), and `more` says there were more.

### `SweepFinding`

```ts
export type SweepFinding = {
  providerId: string;
  location?: string;
  id?: string;
  action: "deleted" | "wouldDelete" | "reported";
  reason: string;
  at: number;
};
```

What a sweep run did with one provider resource: `deleted` it, `wouldDelete` it (a dry run), or `reported` it, and why. `reason` starts with a word naming the case: `orphan`, `expired`, `unlabelled`, `otherFleet`, `carrierNone`, `protected`, `held`, `late`, `missing` or `refused`. `id` is the resource's row, if it has one.

**See also:** [The sweep](../the-sweep.md#what-it-only-reports).

### `AdoptReport`

```ts
export type AdoptReport = {
  runId: string;
  account: string;
  kind: ResourceKind;
  startedAt: number;
  /** Absent while it is still listing, or still writing carriers. */
  finishedAt?: number;
  adopted: number;
  noCarrier: number;
  skipped: number;
  /** In-place carrier writes not yet landed or refused. */
  pending: number;
  /** Why the listing stopped early; resources beyond it weren't adopted. */
  incomplete?: string;
  /** Why the run stopped (the credentials, or the provider, refused the listing). */
  failure?: string;
  /** The first `MAX_REPORT_FINDINGS` findings. */
  findings: AdoptFinding[];
  /** The run has more findings than `findings` holds. */
  more: boolean;
};
```

One adoption run and what it did, as [`adoptReport`](adoption.md#adoptreport) returns it. `pending` counts in-place carrier writes not yet landed or refused.

### `AdoptFinding`

```ts
export type AdoptFinding = {
  providerId: string;
  location?: string;
  id?: string;
  action: "adopted" | "noCarrier" | "skipped";
  reason: string;
  at: number;
};
```

What an adoption did with one listed resource: `adopted` it, wrote a row it can't prove is this fleet's (`noCarrier`), or `skipped` it. `reason` starts with a word naming the case.

**See also:** [Reading a run](../adoption.md#reading-a-run).

## Catalog

### `CatalogQuery`

```ts
export type CatalogQuery = {
  account?: string;
  type?: string;
  location?: string;
};
```

What [`catalog`](catalog.md#catalog) narrows to; every criterion given must hold.

### `CatalogView`

```ts
export type CatalogView = {
  locations: CatalogLocationInfo[];
  types: CatalogTypeInfo[];
  more: boolean;
};
```

What [`catalog`](catalog.md#catalog) returns. `more` says there were more than [`MAX_CATALOG_READ`](#max_catalog_read) locations or types, and only that many are here.

### `CatalogLocationInfo`

```ts
export type CatalogLocationInfo = CatalogLocation & {
  account: string;
  syncedAt: number;
};
```

A synced location of an account ([`CatalogLocation`](#cataloglocation)), with the account and when it was synced.

### `CatalogTypeInfo`

```ts
export type CatalogTypeInfo = CatalogType & {
  account: string;
  syncedAt: number;
};
```

A synced server type of an account ([`CatalogType`](#catalogtype)), with the account and when it was synced.

### `CatalogLocation`

```ts
export type CatalogLocation = {
  code: string;
  city?: string;
  country?: string;
  continent?: string;
  lat?: number;
  lon?: number;
  bootScript: boolean;
};
```

A provider location with its tidied metadata: city, country code, continent and coordinates where the provider gives them, and `bootScript`, whether it takes a boot script.

### `CatalogType`

```ts
export type CatalogType = {
  type: string;
  cpus: number;
  memoryMb: number;
  diskGb?: number;
  arch: "x86" | "arm";
  family?: string;
  deprecation?: { announced: number; unavailableAfter: number };
  locations: {
    code: string;
    available: boolean | null;
    /** Net (pre-tax), a decimal string, on every provider. */
    hourly?: string;
    monthly?: string;
    /** Gross (tax-inclusive, as billed), where the provider reports it. */
    gross?: { hourly?: string; monthly?: string };
    /** This location's own deprecation, raw. */
    deprecation?: { announced: number; unavailableAfter: number };
  }[];
  currency: string;
  pricesComplete: boolean;
};
```

A server type: its specs, a type-level deprecation, and per location its stock signal (`available: null` is unknown, never available), its net prices, its gross prices where the provider reports them, and that location's own deprecation. Prices are decimal strings in `currency`, the account's billing currency; `pricesComplete: false` where they may be missing.

**See also:** [Prices](../catalog-and-prices.md#prices).

### `Availability`

```ts
export type Availability = {
  region: string;
  candidates: AvailabilityCandidate[];
};
```

What [`availability`](catalog.md#availability) returns: a region's candidates, in order.

### `AvailabilityCandidate`

```ts
export type AvailabilityCandidate = {
  index: number;
  account: string;
  provider: ProviderName;
  location: string;
  serverType: string;
  available: boolean | null;
  quotas: QuotaHeadroom[];
};
```

One candidate with what the synced catalog says of it: the provider's stock signal, raw (`null` when unknown or not in the catalog), and the account's limits there. Advisory only.

### `AccountStatus`

```ts
export type AccountStatus = {
  id: string;
  provider: ProviderName;
  status: "configured" | "notConfigured" | "unchecked";
  checkedAt?: number;
};
```

A declared account and whether it has credentials on this deployment, as the last catalog sync found: `configured`, `notConfigured` (the `credentials` handle answered `null`), or `unchecked` (no catalog sync from 0.4.0 on has reached it yet, as for an account last synced by 0.3.x). `checkedAt` is when that sync ran.

### `QuotaHeadroom`

```ts
export type QuotaHeadroom = {
  name: string;
  limit: number;
  used?: number;
  headroom: number | null;
  location?: string;
  /** When it was last synced (a reply with no limits keeps the last ones). */
  syncedAt: number;
};
```

An account limit as synced, with what is left of it (`limit - used`, or `null` where the provider doesn't report use). `location` is set where the provider's limits are per location; `syncedAt` is when it was last synced.

## Usage

### `UsageQuery`

```ts
export type UsageQuery = {
  tenant?: string;
  from: number;
  to: number;
  kind?: ResourceKind;
};
```

What [`usage`](register.md#usage) counts: rows that overlap `[from, to)`, in whole epoch milliseconds, of one tenant or every tenant, and one kind or every kind.

### `UsageReport`

```ts
export type UsageReport = {
  from: number;
  to: number;
  lines: UsageLine[];
  unpriced: string[];
  moreUnpriced: boolean;
};
```

What [`usage`](register.md#usage) and [`mergeUsage`](register.md#mergeusage) return. `to` is the period's end as counted: the one asked for, or the time of the first page's read if that is earlier. `unpriced` holds the first [`MAX_USAGE_UNPRICED`](#max_usage_unpriced) ids of rows counted with an unknown cost; `moreUnpriced` says there were more.

### `UsageLine`

```ts
export type UsageLine = {
  /** Absent for rows with no tenant. */
  tenant?: string;
  account: string;
  kind: ResourceKind;
  currency?: string;
  resources: number;
  hours: number;
  cost?: string;
};
```

One tenant's rows of one kind in one account, in one currency: `resources` rows that ran in the period, `hours` resource-hours in all, and `cost`, a decimal string rounded half up to six places. Rows of unknown cost have a line of their own with neither `currency` nor `cost`.

### `UsagePage`

```ts
export type UsagePage = {
  from: number;
  to: number;
  parts: UsagePart[];
  unpriced: string[];
  cursor?: UsageCursor;
  done: boolean;
};
```

One page of a usage read, as [`usagePage`](register.md#usagepage) returns it: its partial sums, the unpriced ids it read, and the `cursor` for the next page, absent once `done`.

### `UsagePart`

```ts
export type UsagePart = {
  tenant?: string;
  account: string;
  kind: ResourceKind;
  currency?: string;
  resources: number;
  ms: number;
  units?: string;
};
```

One page's partial sum for one line: `ms` of running time and, priced, `units`, the exact cost as an integer string in units of 10⁻²⁰ / (3,600,000 × 730) of the currency. [`mergeUsage`](register.md#mergeusage) sums them exactly.

### `UsageCursor`

```ts
export type UsageCursor = {
  kind: ResourceKind;
  page: string | null;
  to: number;
};
```

Where a usage read goes on. Pass it back as it was returned: it carries the period's end as the first page counted it.

## Errors

### `FleetError`

```ts
export class FleetError extends ConvexError<FleetErrorData> {
  override readonly name = "FleetError";

  constructor(
    code: ErrorCode,
    message: string,
    capability?: string,
    provider?: { providerCode?: string; status?: number },
  ) {
    const data: FleetErrorData = { code, message };
    if (capability !== undefined) data.capability = capability;
    if (provider?.providerCode !== undefined) {
      data.providerCode = provider.providerCode;
    }
    if (provider?.status !== undefined) data.status = provider.status;
    super(data);
    this.message = message;
  }
}
```

The one error type the component throws, a `ConvexError` whose `data` is a [`FleetErrorData`](#fleeterrordata). An error thrown inside the component reaches your function as a `ConvexError` carrying that `data`: match on `error.data.code`.

### `FleetErrorData`

```ts
export type FleetErrorData = {
  code: ErrorCode;
  message: string;
  /** The capability asked for, when `code` is `CAPABILITY`. */
  capability?: string;
  /** The provider's own error code, when the provider refused. */
  providerCode?: string;
  /** The provider's HTTP status, when the provider refused. */
  status?: number;
};
```

`code` says which case it is ([`ErrorCode`](#errorcode)), and `message` says why. `capability` names the capability for `CAPABILITY`; `providerCode` and `status` are the provider's own error code and HTTP status when the provider refused.

### `ErrorCode`

```ts
export type ErrorCode =
  | "NO_FLEET_ID"
  | "CAPABILITY"
  | "FOREIGN"
  | "PROTECTED"
  | "NOT_FOUND"
  | "PINNED"
  | "CAPACITY"
  | "QUOTA"
  | "CREDENTIALS"
  | "NOT_CONFIGURED"
  | "VALIDATION"
  | "BOOT_SCRIPT_TOO_LARGE"
  | "PROVIDER";
```

- `NO_FLEET_ID`: the options have no fleet id, so nothing may be created or deleted.
- `CAPABILITY`: the provider can't do what was asked.
- `FOREIGN`: the resource doesn't carry this deployment's fleet id, so it isn't deleted or changed.
- `PROTECTED`: the row is protected.
- `NOT_FOUND`: no such row, or the provider has no such resource.
- `PINNED`: a reserved IP or image rules out where the create would go.
- `CAPACITY` and `QUOTA`: the provider is out of capacity, or the account is at its limit.
- `CREDENTIALS`: the `credentials` handle threw or answered something unusable, or the provider refused the credentials.
- `NOT_CONFIGURED`: the `credentials` handle answered `null` for the account: it has no credentials on this deployment.
- `VALIDATION`: the call can't be served as written.
- `BOOT_SCRIPT_TOO_LARGE`: the boot script is over the provider's limit.
- `PROVIDER`: the provider refused for another reason.

## Validators

Return validators for your own functions that return what `Fleet` returns, as `returns: v.union(vResourceInfo, v.null())`. The argument validators of the hooks are on [Hooks](hooks.md).

### `vResourceInfo`

```ts
export const vResourceInfo = v.object({
  id: v.string(),
  kind: vResourceKind,
  account: v.string(),
  provider: vProviderName,
  location: v.optional(v.string()),
  tenant: v.optional(v.string()),
  name: v.string(),
  status: vResourceStatus,
  fleetId: v.string(),
  protected: v.boolean(),
  adopted: v.boolean(),
  providerId: v.optional(v.string()),
  group: v.optional(v.string()),
  region: v.optional(v.string()),
  attempt: v.optional(v.object({ index: v.number(), of: v.number() })),
  attemptOf: v.optional(v.string()),
  serverType: v.optional(v.string()),
  image: v.optional(v.string()),
  keySetNames: v.optional(v.array(v.string())),
  reservedIp: v.optional(v.string()),
  ip: v.optional(v.string()),
  expiresAt: v.optional(v.number()),
  imageLocations: v.optional(v.array(v.string())),
  pendingLocations: v.optional(v.array(v.string())),
  costAtCreation: v.optional(vCost),
  createdAt: v.number(),
  startedAt: v.optional(v.number()),
  bootedAt: v.optional(v.number()),
  deletedAt: v.optional(v.number()),
  failure: v.optional(v.string()),
  observed: v.optional(vObserved),
});
```

Validates a [`ResourceInfo`](#resourceinfo).

### `vRefreshOutcome`

```ts
export const vRefreshOutcome = v.union(
  v.literal("queued"),
  v.literal("alreadyQueued"),
  v.literal("nothingToRead"),
  v.literal("otherFleet"),
);
```

Validates a [`RefreshOutcome`](#refreshoutcome).

### `vSweepReport`

```ts
export const vSweepReport = v.object({
  runId: v.string(),
  account: v.string(),
  kind: vResourceKind,
  dryRun: v.boolean(),
  startedAt: v.number(),
  finishedAt: v.optional(v.number()),
  deleted: v.number(),
  wouldDelete: v.number(),
  reported: v.number(),
  incomplete: v.optional(v.string()),
  failure: v.optional(v.string()),
  notConfigured: v.optional(v.literal(true)),
  findings: v.array(vSweepFinding),
  more: v.boolean(),
});
```

Validates a [`SweepReport`](#sweepreport).

### `vAdoptReport`

```ts
export const vAdoptReport = v.object({
  runId: v.string(),
  account: v.string(),
  kind: vResourceKind,
  startedAt: v.number(),
  finishedAt: v.optional(v.number()),
  adopted: v.number(),
  noCarrier: v.number(),
  skipped: v.number(),
  pending: v.number(),
  incomplete: v.optional(v.string()),
  failure: v.optional(v.string()),
  findings: v.array(vAdoptFinding),
  more: v.boolean(),
});
```

Validates an [`AdoptReport`](#adoptreport).

### `vCatalogView`

```ts
export const vCatalogView = v.object({
  locations: v.array(
    v.object({
      account: v.string(),
      ...catalogLocationFields,
      syncedAt: v.number(),
    }),
  ),
  types: v.array(
    v.object({
      account: v.string(),
      ...catalogTypeFields,
      syncedAt: v.number(),
    }),
  ),
  more: v.boolean(),
});
```

Validates a [`CatalogView`](#catalogview).

### `vAccountStatus`

```ts
export const vAccountStatus = v.object({
  id: v.string(),
  provider: vProviderName,
  status: v.union(
    v.literal("configured"),
    v.literal("notConfigured"),
    v.literal("unchecked"),
  ),
  checkedAt: v.optional(v.number()),
});
```

Validates an [`AccountStatus`](#accountstatus).

### `vAvailability`

```ts
export const vAvailability = v.object({
  region: v.string(),
  candidates: v.array(
    v.object({
      index: v.number(),
      account: v.string(),
      provider: vProviderName,
      location: v.string(),
      serverType: v.string(),
      available: v.union(v.boolean(), v.null()),
      quotas: v.array(vQuotaHeadroom),
    }),
  ),
});
```

Validates an [`Availability`](#availability).

### `vFleetEvent`

```ts
export const vFleetEvent = v.union(
  v.object({
    type: v.literal("status"),
    id: v.string(),
    status: vResourceStatus,
    previous: vResourceStatus,
    attemptOf: v.optional(v.string()),
    failingOver: v.optional(v.literal(true)),
  }),
  v.object({
    type: v.literal("booted"),
    id: v.string(),
    attemptOf: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("bootMissed"),
    id: v.string(),
    attemptOf: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("attachFailed"),
    id: v.string(),
    reservedIp: v.string(),
    reason: v.string(),
  }),
  v.object({
    type: v.literal("firewallAttachFailed"),
    id: v.string(),
    reason: v.string(),
  }),
  v.object({
    type: v.literal("deleteRefused"),
    id: v.string(),
    reason: v.string(),
  }),
  v.object({
    type: v.literal("deleteStuck"),
    id: v.string(),
    reason: v.string(),
  }),
  v.object({
    type: v.literal("updateRefused"),
    id: v.string(),
    reason: v.string(),
  }),
  v.object({
    type: v.literal("sweepDeleted"),
    account: v.string(),
    kind: vResourceKind,
    providerId: v.string(),
    runId: v.string(),
    id: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("sweepReported"),
    account: v.string(),
    kind: vResourceKind,
    providerId: v.string(),
    runId: v.string(),
    reason: v.string(),
    id: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("catalogChanged"),
    account: v.string(),
    serverType: v.string(),
    location: v.optional(v.string()),
    field: v.union(
      v.literal("hourly"),
      v.literal("monthly"),
      v.literal("deprecation"),
      v.literal("removed"),
    ),
    old: v.optional(v.string()),
    new: v.optional(v.string()),
  }),
);
```

Validates a [`FleetEvent`](#fleetevent), for a table that keeps events, as the example's schema does.

### `vUsageReport`

```ts
export const vUsageReport = v.object({
  from: v.number(),
  to: v.number(),
  lines: v.array(vUsageLine),
  unpriced: v.array(v.string()),
  moreUnpriced: v.boolean(),
});
```

Validates a [`UsageReport`](#usagereport).

### `vUsagePage`

```ts
export const vUsagePage = v.object({
  from: v.number(),
  to: v.number(),
  parts: v.array(vUsagePart),
  unpriced: v.array(v.string()),
  cursor: v.optional(vUsageCursor),
  done: v.boolean(),
});
```

Validates a [`UsagePage`](#usagepage). Its `fields.cursor` validates a cursor argument, as in [`myUsagePage`](../usage.md#paging-from-a-query).

## Constants

### `DEFAULT_SWEEP_GRACE`

```ts
export const DEFAULT_SWEEP_GRACE = "1h";
```

The default `sweep.grace`: nothing younger is swept.

### `DEFAULT_BOOT_DEADLINE`

```ts
export const DEFAULT_BOOT_DEADLINE = "15m";
```

The default `bootDeadline`, counted from `created`.

### `MAX_REPORT_FINDINGS`

```ts
export const MAX_REPORT_FINDINGS = 1000;
```

The most findings one `sweepReport` or `adoptReport` returns.

### `MAX_CATALOG_READ`

```ts
export const MAX_CATALOG_READ = 1000;
```

The most locations, and the most types, one `catalog` read returns.

### `MAX_ADOPT_IDS`

```ts
export const MAX_ADOPT_IDS = 500;
```

The most provider ids one `adopt` names.

### `MAX_USAGE_UNPRICED`

```ts
export const MAX_USAGE_UNPRICED = 1000;
```

The most unpriced row ids one usage report lists.
