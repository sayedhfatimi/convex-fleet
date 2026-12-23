import type { FunctionReference } from "convex/server";
import { ConvexError, type Value } from "convex/values";
import type { CatalogLocation, CatalogType } from "../providers/types.js";

// ---------------------------------------------------------------------------
// Names and statuses
// ---------------------------------------------------------------------------

export type ProviderName =
  | "hetzner"
  | "aws"
  | "vultr"
  | "linode"
  | "digitalocean"
  | "gcp";

/**
 * The shape of each provider's credentials: an API token, AWS-style access
 * keys, or a GCP service account (its key, or an access token minted for
 * it). A simulated account gets the placeholder of its provider's shape
 * (`simulatedCredentials`).
 */
export const CREDENTIAL_SHAPE: Record<
  ProviderName,
  "token" | "keys" | "serviceAccount"
> = {
  hetzner: "token",
  aws: "keys",
  vultr: "token",
  linode: "token",
  digitalocean: "token",
  gcp: "serviceAccount",
};

export type ResourceKind =
  | "server"
  | "reservedIp"
  | "firewall"
  | "sshKey"
  | "image";

/**
 * Where a resource carries the fleet id and the row's token: k/v `labels`
 * (Hetzner; GCP, whose label keys are `convex-fleet-fleet` and
 * `convex-fleet-token`, since its keys can't hold a `/`) or key/value
 * `tags` (AWS) or bare-string `tags` (DigitalOcean,
 * Vultr, Linode); the carrier token (`cf-<fleetId>-<token>`) at the end of
 * its `name` or in its `description`; or `none`, where the provider has
 * nowhere to put it (the sweep only reports such a kind, and a direct delete
 * needs the row's stored fleet id to equal the deployment's).
 */
export type IdCarrier = "labels" | "tags" | "name" | "description" | "none";

/**
 * A row's lifecycle. `unknown`: a create whose outcome is ambiguous (the
 * provider may have made it); reconciliation finds it by token. `booted`:
 * the server called its booted URL.
 */
export type ResourceStatus =
  | "requested"
  | "creating"
  | "unknown"
  | "created"
  | "booted"
  | "deleting"
  | "deleted"
  | "failed";

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/**
 * What a provider's adapter declares it can do. Asking for what it doesn't
 * declare throws `CAPABILITY`, naming the capability; nothing is flattened.
 */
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

// ---------------------------------------------------------------------------
// Declarations (the app's, all plain data)
// ---------------------------------------------------------------------------

/**
 * A provider account, declared in code. `catalog` limits what the catalog
 * syncs (not what can be created): `types` entries may end in `*`
 * (`"c7i.*"`). `concurrency` caps concurrent provider calls for the account.
 *
 * `simulated`: the account talks to a stand-in for the provider at
 * `endpoint` (any http(s) URL, `http://127.0.0.1` included), never to the
 * provider. The app's `credentials` handle is never called for it: every
 * call gets a fixed placeholder credential instead, so no real credential
 * can reach a simulated endpoint. `endpoint` is refused without
 * `simulated`: a real account's override goes in `testEndpoints`.
 */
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

/**
 * A region candidate: tried in order, the next only on capacity or quota.
 * `image` is a base-image reference (`"debian-12"`), resolved in the
 * candidate's location, for a create that names no image of its own.
 */
export type RegionCandidate = {
  account: string;
  location: string;
  serverType: string;
  image?: string;
};

export type RegionDecl = { name: string; candidates: RegionCandidate[] };

/**
 * One firewall rule. `ports` is a port or a range (`"22"`, `"8000-8100"`);
 * absent, every port. `sources` are CIDRs; on an outbound rule they are the
 * destinations.
 */
export type FirewallRule = {
  protocol: "tcp" | "udp" | "icmp";
  ports?: string;
  sources: string[];
};

/**
 * A declared firewall. `outbound` omitted: the provider's default, all
 * outbound traffic allowed. `outbound: []`: all outbound traffic denied,
 * or `CAPABILITY "firewalls.outbound"` before any request where the
 * provider can't express that. Rules: only those destinations.
 */
export type FirewallDecl = {
  name: string;
  inbound: FirewallRule[];
  outbound?: FirewallRule[];
};

export type KeySetDecl = { name: string; publicKeys: string[] };

// ---------------------------------------------------------------------------
// Credentials and the app's handles
// ---------------------------------------------------------------------------

export type CredentialPurpose =
  | "create"
  | "read"
  | "delete"
  | "power"
  | "list"
  | "catalog"
  | "quota"
  | "price";

/**
 * An API token (Hetzner, Vultr, Linode, DigitalOcean), AWS keys, or a GCP
 * service account: its JSON key file's text (`serviceAccountKey`; the
 * project is the key's `project_id` unless `projectId` names another), or
 * an OAuth access token the app mints itself (`accessToken`, with the
 * project it acts on).
 */
export type ProviderCredentials =
  | { token: string }
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { serviceAccountKey: string; projectId?: string }
  | { accessToken: string; projectId: string };

/** The fixed placeholder a simulated account's calls get, in its provider's credential shape. */
export function simulatedCredentials(
  provider: ProviderName,
): ProviderCredentials {
  const shape = CREDENTIAL_SHAPE[provider];
  if (shape === "keys") {
    return { accessKeyId: "SIMULATED", secretAccessKey: "simulated" };
  }
  // An access token, never a key: a simulated account needs no private key.
  if (shape === "serviceAccount") {
    return { accessToken: "simulated", projectId: "simulated" };
  }
  return { token: "simulated" };
}

/** What the app's `credentials` handle receives. */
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

/**
 * What the app's `bootScript` handle receives, inside the create action just
 * before the provider call: the row's id and tenant, the URL the server
 * POSTs to once booted (`bootUrlBase`, no query), the single-use token it
 * sends there (in a JSON body `{"token": …}` or as `Authorization: Bearer`;
 * never in the URL, which logs record), and the row's `bootParams` (plain,
 * non-secret). `bootedUrl` and `bootToken` are both `null` exactly when the
 * config declares no `bootUrlBase`: the server then has no booted signal.
 */
export type BootScriptArgs = {
  id: string;
  tenant: string | null;
  bootedUrl: string | null;
  bootToken: string | null;
  params: Record<string, Value>;
};

/**
 * A function handle carries no kind at runtime, so the app says which it
 * gave: exactly one of `query` or `action`.
 */
export type QueryOrAction<Args extends Record<string, unknown>, Returns> =
  | {
      query: FunctionReference<"query", "internal", Args, Returns>;
      action?: never;
    }
  | {
      action: FunctionReference<"action", "internal", Args, Returns>;
      query?: never;
    };

/** The default `sweep.grace`: nothing younger is swept. */
export const DEFAULT_SWEEP_GRACE = "1h";
/**
 * The shortest `retention.sweep`: a sweep run's orphan deletes and an
 * adoption's carrier writes land after the run finishes, and the app reads
 * the findings back afterwards.
 */
export const MIN_SWEEP_RETENTION = "1d";
/**
 * The shortest `retention.rows`: an ended row whose resource a sweep
 * listed is kept until listings an hour apart miss it, and a lagging
 * listing must never let it go within a sweep or two.
 */
export const MIN_ROWS_RETENTION = "1d";
/** The default `bootDeadline`, from `created`. */
export const DEFAULT_BOOT_DEADLINE = "15m";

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

/** A handle as the component stores it: the kind the app declared, and the handle string. */
export type HandleRef = { kind: "query" | "action"; handle: string };

/**
 * `FleetOptions` as the component receives and stores it: plain data, with
 * each function reference turned into a handle string, and `hash` (of the
 * canonical JSON of the rest) naming it.
 */
export type FleetConfig = {
  fleetId: string;
  accounts: AccountDecl[];
  regions?: RegionDecl[];
  firewalls?: FirewallDecl[];
  keySets?: KeySetDecl[];
  credentials: HandleRef;
  bootScript?: HandleRef;
  onEvent?: string;
  sweep?: { dryRun?: boolean; grace?: string };
  retention?: { rows?: string; sweep?: string };
  bootDeadline?: string;
  bootUrlBase?: string;
  testEndpoints?: Record<string, string>;
  hash: string;
};

// ---------------------------------------------------------------------------
// What callers see
// ---------------------------------------------------------------------------

/**
 * A provider cost, in decimal strings (never floats) in `currency`.
 * `source`: the synced catalog, the app's own figure, or unknown.
 */
export type Cost = {
  hourly?: string;
  monthly?: string;
  /** Absent when `source` is `"unknown"`. */
  currency?: string;
  source: "catalog" | "app" | "unknown";
};

/**
 * What the provider last reported, and when. `missing`: it no longer lists
 * it; `missingSince`: when it was first found missing (kept while later
 * reads still miss it; usage stops counting there).
 */
export type Observed = {
  state: string;
  at: number;
  missing?: true;
  missingSince?: number;
};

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

/**
 * What `refresh` did: `queued` a read; nothing, as the row's status has
 * nothing to read (`nothingToRead`: `requested`, `creating`, `deleting`,
 * `deleted`, `failed`); nothing, as a refresh of the row is already queued
 * (`alreadyQueued`); or nothing, as the row is another fleet's
 * (`otherFleet`).
 */
export type RefreshOutcome =
  | "queued"
  | "alreadyQueued"
  | "nothingToRead"
  | "otherFleet";

/**
 * What a sweep run did with one provider resource: `deleted` it,
 * `wouldDelete` it (dry run), or `reported` it, and why (`reason` starts
 * with a word naming the case: `orphan`, `expired`, `unlabelled`,
 * `otherFleet`, `carrierNone`, `protected`, `held`, `missing`, `refused`).
 * `id` is the resource's row, if it has one.
 */
export type SweepFinding = {
  providerId: string;
  location?: string;
  id?: string;
  action: "deleted" | "wouldDelete" | "reported";
  reason: string;
  at: number;
};

/** One sweep run (an account and a kind) and what it found. */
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

/** The most findings one `sweepReport` returns. */
export const MAX_REPORT_FINDINGS = 1000;

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/**
 * What `usage` counts: rows that overlap `[from, to)` (whole ms since the
 * epoch), of one tenant (absent: every tenant) and one kind (absent: every
 * kind).
 */
export type UsageQuery = {
  tenant?: string;
  from: number;
  to: number;
  kind?: ResourceKind;
};

/**
 * Usage of one tenant's rows of one kind in one account, in one currency:
 * `resources` rows that ran in the period, for `hours` resource-hours in
 * all, costing `cost` (a decimal string in `currency`, rounded half up to
 * six places). Rows whose cost is unknown have a line of their own, with
 * neither `currency` nor `cost` (never a zero cost).
 */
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

/**
 * What `usage` returns: the lines, ordered by tenant (rows with none
 * first), account, kind and currency (unpriced first), and the ids of the
 * rows counted in hours with an unknown cost (the first
 * `MAX_USAGE_UNPRICED`; `moreUnpriced` when there were more). `to` is the
 * period's end as counted: the one asked for, or the time of the first
 * page's read if that is earlier.
 */
export type UsageReport = {
  from: number;
  to: number;
  lines: UsageLine[];
  unpriced: string[];
  moreUnpriced: boolean;
};

/** The most unpriced row ids one usage report lists. */
export const MAX_USAGE_UNPRICED = 1000;

/**
 * Where a usage read goes on: pass it back as is. It carries the period's
 * end as the first page counted it, so every page of one read agrees.
 */
export type UsageCursor = {
  kind: ResourceKind;
  page: string | null;
  to: number;
};

/**
 * One page's partial sums for one line's key: `ms` of running time and,
 * priced, `units`, the exact cost as an integer string (in units of
 * 10^-20 / (3 600 000 × 730) of the currency). Pages are merged by
 * `mergeUsage`, which sums them exactly and rounds each line once.
 */
export type UsagePart = {
  tenant?: string;
  account: string;
  kind: ResourceKind;
  currency?: string;
  resources: number;
  ms: number;
  units?: string;
};

/**
 * One page of a usage read (`usagePage`): its partial sums, the unpriced
 * row ids it read, and the `cursor` for the next page (absent once `done`).
 */
export type UsagePage = {
  from: number;
  to: number;
  parts: UsagePart[];
  unpriced: string[];
  cursor?: UsageCursor;
  done: boolean;
};

// ---------------------------------------------------------------------------
// The catalog, as read
// ---------------------------------------------------------------------------

/** What `catalog` narrows to; each given criterion must hold. */
export type CatalogQuery = {
  account?: string;
  type?: string;
  location?: string;
};

/** A synced location of an account, with its tidied metadata. */
export type CatalogLocationInfo = CatalogLocation & {
  account: string;
  syncedAt: number;
};

/**
 * A synced server type of an account: specs, and per location the net
 * prices (decimal strings in `currency`, the account's billing currency)
 * and the provider's raw stock signal (`available: null` is unknown, never
 * available). `pricesComplete: false` where prices may be missing.
 */
export type CatalogTypeInfo = CatalogType & {
  account: string;
  syncedAt: number;
};

/**
 * What `catalog` returns: the matching locations and types (each type's
 * `locations` narrowed to `location` when given). `more`: there were more
 * than `MAX_CATALOG_READ` of either, and only that many are here.
 */
export type CatalogView = {
  locations: CatalogLocationInfo[];
  types: CatalogTypeInfo[];
  more: boolean;
};

/** The most locations, and the most types, one `catalog` read returns. */
export const MAX_CATALOG_READ = 1000;

/**
 * An account limit as synced, with what is left of it (`limit - used`;
 * `null` where the provider doesn't report use). `location` where the
 * provider's limits are per location.
 */
export type QuotaHeadroom = {
  name: string;
  limit: number;
  used?: number;
  headroom: number | null;
  location?: string;
  /** When it was last synced (a reply with no limits keeps the last ones). */
  syncedAt: number;
};

/**
 * A declared region's candidate, in order, with what the synced catalog
 * says of it: the provider's stock signal, raw (`null`: unknown, or not in
 * the catalog), and the account's limits there. Advisory only: a create
 * stays authoritative, and what to do with these is the app's policy.
 */
export type AvailabilityCandidate = {
  index: number;
  account: string;
  provider: ProviderName;
  location: string;
  serverType: string;
  available: boolean | null;
  quotas: QuotaHeadroom[];
};

export type Availability = {
  region: string;
  candidates: AvailabilityCandidate[];
};

/**
 * A declared account and whether it has credentials on this deployment, as
 * the last catalog sync found: `configured`, `notConfigured` (the
 * `credentials` handle answered `null`), or `unchecked` (no catalog sync
 * from 0.4.0 on has reached it yet). `checkedAt` is when that sync ran.
 */
export type AccountStatus = {
  id: string;
  provider: ProviderName;
  status: "configured" | "notConfigured" | "unchecked";
  checkedAt?: number;
};

/**
 * Which provider resources `adopt` brings in: every criterion given must
 * hold, and at least one must be given. `ids`: provider ids. `namePrefix`:
 * the start of the resource's name. `label`: a key and value, matched
 * against k/v labels, or as the bare tag `key:value` where the provider's
 * tags are bare strings.
 */
export type AdoptMatch = {
  ids?: string[];
  namePrefix?: string;
  label?: [string, string];
};

/** The most provider ids one `adopt` names. */
export const MAX_ADOPT_IDS = 500;

/**
 * What an adoption did with one listed resource (`reason` starts with a
 * word naming the case):
 * - `adopted`: its row is written (`id`), adopted and protected, and the
 *   resource carries this fleet's id, or will once its in-place label or
 *   tag write lands (`carrierQueued`, then `carrierSet`); or it already did
 *   (`carrierKept`); or its kind carries none, so the row's stored fleet id
 *   decides a direct delete (`carrierNone`);
 * - `noCarrier`: its row is written, but the resource carries no fleet id
 *   of this fleet's (the adapter can't write one in place, or the write was
 *   refused), so a delete is refused (`FOREIGN`) until the owner tags it;
 * - `skipped`: no row is written (`otherFleet`, `registered`, `notFound`),
 *   or the row written was failed before the carrier went on (`gone`,
 *   `otherFleet`).
 */
export type AdoptFinding = {
  providerId: string;
  location?: string;
  id?: string;
  action: "adopted" | "noCarrier" | "skipped";
  reason: string;
  at: number;
};

/** One adoption run (an account and a kind) and what it did. */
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

// ---------------------------------------------------------------------------
// Events: ids and reasons only (no credential, script, token or URL)
//
// An event's `id` is always the row it is about. On a region create's later
// attempts, `attemptOf` is the first attempt's id (the one `createServer`
// returned, as `ResourceInfo.attemptOf`): map an event to the id the app
// holds with `attemptOf ?? id`.
// ---------------------------------------------------------------------------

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

/** What the app's `onEvent` handle receives. */
export type OnEventArgs = { event: FleetEvent };

// ---------------------------------------------------------------------------
// Limits and errors
// ---------------------------------------------------------------------------

/** The most rows one transactional batch writes (convex-objects' measured share of the 1 s limit). */
export const MAX_BATCH = 500;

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

/** The one error type the component throws; `data.code` says which. */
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
