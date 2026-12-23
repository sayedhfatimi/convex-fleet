import {
  createFunctionHandle,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type GenericQueryCtx,
  httpActionGeneric,
  type PaginationOptions,
  type PublicHttpAction,
} from "convex/server";
import type { Value } from "convex/values";
import type { ComponentApi } from "../component/_generated/component.js";
import { CAPABILITIES } from "../providers/capabilities.js";
import { defined } from "../shared/defined.js";
import {
  accountEndpointProblem,
  testEndpointProblem,
} from "../shared/endpoints.js";
import { canonical, sha256Hex } from "../shared/hash.js";
import { assertFleetId, BOOT_TOKEN, GCP_NAME } from "../shared/tokens.js";
import {
  type AccountStatus,
  type AdoptMatch,
  type AdoptReport,
  type Availability,
  type Capabilities,
  type CatalogQuery,
  type CatalogView,
  type CredentialsArgs,
  type FleetConfig,
  FleetError,
  type FleetOptions,
  type HandleRef,
  MAX_USAGE_UNPRICED,
  MIN_ROWS_RETENTION,
  MIN_SWEEP_RETENTION,
  type ProviderCredentials,
  type ProviderName,
  type QueryOrAction,
  type RefreshOutcome,
  type ResourceInfo,
  type ResourceKind,
  type ResourceStatus,
  type SweepReport,
  type UsageCursor,
  type UsageLine,
  type UsagePage,
  type UsageQuery,
  type UsageReport,
} from "../shared/types.js";
import { formatCostUnits, parseDuration } from "../shared/units.js";

export type { CatalogLocation, CatalogType } from "../providers/types.js";
export type {
  AccountDecl,
  AccountStatus,
  AdoptFinding,
  AdoptMatch,
  AdoptReport,
  Availability,
  AvailabilityCandidate,
  BootScriptArgs,
  Capabilities,
  CatalogLocationInfo,
  CatalogQuery,
  CatalogTypeInfo,
  CatalogView,
  Cost,
  CredentialPurpose,
  CredentialsArgs,
  ErrorCode,
  FirewallDecl,
  FirewallRule,
  FleetErrorData,
  FleetEvent,
  FleetOptions,
  IdCarrier,
  KeySetDecl,
  Observed,
  OnEventArgs,
  ProviderCredentials,
  ProviderName,
  QueryOrAction,
  QuotaHeadroom,
  RefreshOutcome,
  RegionCandidate,
  RegionDecl,
  ResourceInfo,
  ResourceKind,
  ResourceStatus,
  SweepFinding,
  SweepReport,
  UsageCursor,
  UsageLine,
  UsagePage,
  UsagePart,
  UsageQuery,
  UsageReport,
} from "../shared/types.js";
export {
  DEFAULT_BOOT_DEADLINE,
  DEFAULT_SWEEP_GRACE,
  FleetError,
  MAX_ADOPT_IDS,
  MAX_CATALOG_READ,
  MAX_REPORT_FINDINGS,
  MAX_USAGE_UNPRICED,
} from "../shared/types.js";
export {
  bootScriptArgs,
  credentialsArgs,
  onEventArgs,
  vAccountStatus,
  vAdoptReport,
  vAvailability,
  vCatalogView,
  vFleetEvent,
  vRefreshOutcome,
  vResourceInfo,
  vSweepReport,
  vUsagePage,
  vUsageReport,
} from "../shared/validators.js";

/** What every `createServer` takes, wherever it goes. */
type ServerFields = {
  /** The app's name for it; where names carry the fleet id, `[a-z0-9-]`, at most 26 characters. */
  name: string;
  tenant?: string;
  /** Plain, non-secret data for the app's `bootScript` handle; stored on the row. */
  bootParams?: Record<string, Value>;
  /**
   * A reserved IP's row id (from `createReservedIp`): the create is pinned
   * to its account and location (on GCP, any zone of the IP's region), and
   * the IP is bound to the server, at create or once it is ready, as the
   * provider does it. A region create pinned to an IP never fails over,
   * except on GCP, where it fails over within the IP's region.
   */
  reservedIp?: string;
  /** Declared firewalls, by name, made in the account (or its region) on first need. */
  firewalls?: string[];
  /** Declared key sets, by name, registered in the account (or its region) on first need. */
  keySets?: string[];
  /** When the sweep deletes it, whatever the app does (ms since the epoch). */
  expiresAt?: number;
  /** The sweep never deletes a protected row's resource; a delete needs `unprotect` first. */
  protected?: boolean;
  /** The app's own cost figure, where the catalog has none (recorded with source `"app"`). */
  cost?: { hourly?: string; monthly?: string; currency: string };
};

/**
 * A provider image id; or a registered image's row id (from `snapshot` or
 * `copy`), which pins the create to the image's account, and where the
 * provider's images are regional, to the locations it is held in; or
 * `{ base }`, a provider base-image reference (`"debian-12"`), resolved in
 * the create's location.
 */
export type ImageInput = string | { base: string };

/**
 * What `createServer` takes: a declared account, a location, a server type
 * and an image; or a declared `region`, whose candidates are tried in
 * order, the next only when an attempt is refused on capacity or quota.
 */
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

/** What `createReservedIp` takes. */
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

/** What `snapshot` takes. */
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

/** What `adopt` takes. */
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

/**
 * What `list` takes. One index serves each call, chosen by the first of
 * these given: `region` (with `status`; its rows are servers), `group` (with
 * `kind`, needed, and `account`), `account` (with `kind`, needed, and
 * `status`), `tenant` (with `kind`, and `status` with `kind`), `kind`. A
 * filter the chosen index can't honour is refused (`VALIDATION`), never
 * ignored.
 */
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

/**
 * A page of `list`, in the order of the index it was read through,
 * descending (newest first among rows whose keys are equal).
 */
export type ListResult = {
  page: ResourceInfo[];
  isDone: boolean;
  continueCursor: string;
};

type QueryCtx = Pick<GenericQueryCtx<GenericDataModel>, "runQuery">;
type MutationCtx = Pick<
  GenericMutationCtx<GenericDataModel>,
  "runQuery" | "runMutation"
>;
type ActionCtx = Pick<
  GenericActionCtx<GenericDataModel>,
  "runQuery" | "runMutation" | "runAction"
>;
// Convex types `runQuery` and `runMutation` differently in an action
// context, so each method takes either; the calls themselves are the same.
type RunQueryCtx = QueryCtx | MutationCtx | ActionCtx;
type RunMutationCtx = MutationCtx | ActionCtx;
/** An action's ctx only (a query or mutation ctx has no `runAction`). */
type RunActionCtx = Pick<
  GenericActionCtx<GenericDataModel>,
  "runQuery" | "runAction"
>;

const asQuery = (ctx: RunQueryCtx) => ctx as QueryCtx;
const asMutation = (ctx: RunMutationCtx) => ctx as MutationCtx;

function invalid(message: string): never {
  throw new FleetError("VALIDATION", message);
}

function unique(what: string, names: string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) invalid(`duplicate ${what} "${name}"`);
    seen.add(name);
  }
}

/** What the booted handler answers for anything it doesn't accept. */
const notFound = () => new Response(null, { status: 404 });

/** The most a booted request's body is read to: `{"token": "<43>"}` with room to spare. */
const MAX_BOOTED_BODY = 1024;

/**
 * A booted request's token, unchecked: from `Authorization: Bearer <token>`
 * (which decides when present, even if malformed), or else a JSON body
 * `{ "token": … }` (whatever its content type: `curl -d` sends a form
 * type). An `Authorization` header of another scheme (a proxy's Basic
 * auth, say) is not the server's, so the body is read. `null` for anything
 * else: not a `POST`, any query string (so a token in a logged URL never
 * counts), a body past `MAX_BOOTED_BODY`, or one without a string `token`.
 */
async function bootTokenOf(request: Request): Promise<string | null> {
  if (request.method !== "POST") return null;
  if (new URL(request.url).search !== "") return null;
  const authorization = request.headers.get("authorization")?.trim();
  if (authorization !== undefined && /^Bearer(\s|$)/i.test(authorization)) {
    return /^Bearer\s+(\S+)$/i.exec(authorization)?.[1] ?? null;
  }
  const text = await cappedText(request, MAX_BOOTED_BODY);
  if (text === null || text === "") return null;
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === "object" &&
      body !== null &&
      "token" in body &&
      typeof body.token === "string"
      ? body.token
      : null;
  } catch {
    return null;
  }
}

/** A request's body as text, or `null` past `max` bytes (read no further). */
async function cappedText(
  request: Request,
  max: number,
): Promise<string | null> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * A key a Convex record holds (`testEndpoints` is stored as one): printable
 * ASCII, 1 to 1024 characters, not starting with `$` (reserved) or `_`
 * (system fields).
 */
const RECORD_KEY = /^[\x20-\x23\x25-\x5e\x60-\x7e][\x20-\x7e]{0,1023}$/;

/**
 * An account's `gcp` options: a GCP account's only, and every network,
 * region and subnetwork a GCP name.
 */
function validateGcp(
  a: FleetOptions["accounts"][number],
  gcp: NonNullable<FleetOptions["accounts"][number]["gcp"]>,
): void {
  if (a.provider !== "gcp") {
    invalid(`account "${a.id}": gcp options are only for a GCP account`);
  }
  if (
    typeof gcp !== "object" ||
    gcp === null ||
    (gcp.subnetworks !== undefined &&
      (typeof gcp.subnetworks !== "object" || gcp.subnetworks === null))
  ) {
    invalid(`account "${a.id}": gcp options are { network, subnetworks? }`);
  }
  const name = (field: string, value: string) => {
    if (typeof value !== "string" || !GCP_NAME.test(value)) {
      invalid(
        `account "${a.id}": gcp.${field} ${JSON.stringify(value)} is not a GCP name`,
      );
    }
  };
  name("network", gcp.network);
  for (const [region, subnetwork] of Object.entries(gcp.subnetworks ?? {})) {
    name("subnetworks key", region);
    name(`subnetworks.${region}`, subnetwork);
  }
}

/**
 * An account's `aws` options: an AWS account's only, no key but
 * `metadata` (and in it, `tokens` and `hopLimit`), `tokens` one of EC2's
 * two values and `hopLimit` an integer in EC2's range, 1 to 64.
 */
function validateAws(
  a: FleetOptions["accounts"][number],
  aws: NonNullable<FleetOptions["accounts"][number]["aws"]>,
): void {
  if (a.provider !== "aws") {
    invalid(`account "${a.id}": aws options are only for an AWS account`);
  }
  // A plain object as Convex takes one (its `isSimpleObject`, another
  // realm's included): a Date or a Map would pass here and be refused
  // later, at the component's first call.
  const plain = (x: unknown) => {
    if (typeof x !== "object" || x === null) return false;
    const proto = Object.getPrototypeOf(x);
    return (
      proto === null ||
      proto === Object.prototype ||
      proto?.constructor?.name === "Object"
    );
  };
  // Own keys only, as the stored config keeps them: an inherited one is
  // dropped there, so it is neither checked nor used.
  const own = (x: object, key: string): unknown =>
    Object.hasOwn(x, key) ? (x as Record<string, unknown>)[key] : undefined;
  const onlyKeys = (x: object, where: string, keys: string[]) => {
    for (const key of Object.keys(x)) {
      if (!keys.includes(key)) {
        invalid(`account "${a.id}": ${where} has no option "${key}"`);
      }
    }
  };
  // A value as the message shows it, never throwing: a primitive as
  // written (JSON for a string), anything else by its type.
  const shown = (x: unknown): string => {
    if (typeof x === "string") return JSON.stringify(x);
    if (typeof x === "bigint") return `${x}n`;
    if (typeof x === "function") return "a function";
    if (Array.isArray(x)) return "an array";
    if (typeof x === "object" && x !== null) return "an object";
    return String(x);
  };
  if (!plain(aws)) invalid(`account "${a.id}": aws options are { metadata? }`);
  onlyKeys(aws, "aws", ["metadata"]);
  const metadata = own(aws, "metadata");
  if (metadata === undefined) return;
  if (!plain(metadata)) {
    invalid(`account "${a.id}": aws.metadata is { tokens?, hopLimit? }`);
  }
  const m = metadata as object;
  onlyKeys(m, "aws.metadata", ["tokens", "hopLimit"]);
  const tokens = own(m, "tokens");
  if (tokens !== undefined && tokens !== "required" && tokens !== "optional") {
    invalid(
      `account "${a.id}": aws.metadata.tokens ${shown(tokens)} must be "required" or "optional"`,
    );
  }
  const hop = own(m, "hopLimit");
  if (
    hop !== undefined &&
    !(typeof hop === "number" && Number.isInteger(hop) && hop >= 1 && hop <= 64)
  ) {
    invalid(
      `account "${a.id}": aws.metadata.hopLimit ${shown(hop)} must be an integer from 1 to 64`,
    );
  }
}

/** A type filter entry: a name, or a prefix ending in one `*`. */
const TYPE_FILTER = /^[^*]+\*?$/;

/**
 * Checks the app's options once, at construction: the fleet id's format
 * (an empty one is left for the component to refuse at create and delete),
 * unique names, region candidates naming declared accounts, catalog filters,
 * concurrency caps, GCP and AWS options, the booted URL base and durations.
 */
function validateOptions(o: FleetOptions): void {
  if (o.fleetId !== "") assertFleetId(o.fleetId);
  unique(
    "account",
    o.accounts.map((a) => a.id),
  );
  for (const a of o.accounts) {
    if (a.id === "") invalid("an account needs an id");
    if (
      a.concurrency !== undefined &&
      !(Number.isInteger(a.concurrency) && a.concurrency > 0)
    ) {
      invalid(`account "${a.id}": concurrency must be a positive integer`);
    }
    for (const type of a.catalog?.types ?? []) {
      if (!TYPE_FILTER.test(type)) {
        invalid(
          `account "${a.id}": catalog type "${type}" must be a type, or a prefix ending in "*"`,
        );
      }
    }
    for (const location of a.catalog?.locations ?? []) {
      if (location === "" || location.includes("*")) {
        invalid(
          `account "${a.id}": catalog location "${location}" must be a location code`,
        );
      }
    }
    const problem = accountEndpointProblem(a);
    if (problem !== null) invalid(`account "${a.id}": ${problem}`);
    if (a.gcp !== undefined) validateGcp(a, a.gcp);
    if (a.aws !== undefined) validateAws(a, a.aws);
  }
  const accounts = new Set(o.accounts.map((a) => a.id));
  for (const [id, url] of Object.entries(o.testEndpoints ?? {})) {
    const account = o.accounts.find((a) => a.id === id);
    if (account === undefined) {
      invalid(`testEndpoints: undeclared account "${id}"`);
    }
    if (!RECORD_KEY.test(id)) {
      invalid(
        `testEndpoints: account id ${JSON.stringify(id)} can't be a key of the stored config (printable ASCII, at most 1024 characters, not starting with "$" or "_")`,
      );
    }
    if (account.simulated === true) {
      invalid(
        `testEndpoints.${id}: a simulated account takes its \`endpoint\` instead`,
      );
    }
    const problem = testEndpointProblem(url);
    if (problem !== null) invalid(`testEndpoints.${id} ${problem}`);
  }
  unique(
    "region",
    (o.regions ?? []).map((r) => r.name),
  );
  for (const region of o.regions ?? []) {
    region.candidates.forEach((c, i) => {
      if (!accounts.has(c.account)) {
        invalid(
          `region ${region.name}: candidate ${i + 1} names undeclared account "${c.account}"`,
        );
      }
    });
  }
  unique(
    "firewall",
    (o.firewalls ?? []).map((f) => f.name),
  );
  unique(
    "key set",
    (o.keySets ?? []).map((k) => k.name),
  );
  // Optional: without it, servers get no booted token and no deadline.
  if (o.bootUrlBase !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(o.bootUrlBase);
    } catch {
      url = undefined;
    }
    if (
      url === undefined ||
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      invalid(
        "bootUrlBase must be an http(s) URL without a query, where the app mounts the booted handler",
      );
    }
  }
  const duration = (what: string, value: string | undefined) => {
    if (value === undefined) return;
    try {
      parseDuration(value);
    } catch (e) {
      invalid(`${what}: ${(e as Error).message}`);
    }
  };
  duration("sweep.grace", o.sweep?.grace);
  duration("bootDeadline", o.bootDeadline);
  duration("retention.rows", o.retention?.rows);
  duration("retention.sweep", o.retention?.sweep);
  const rows = o.retention?.rows;
  if (
    rows !== undefined &&
    parseDuration(rows) < parseDuration(MIN_ROWS_RETENTION)
  ) {
    invalid(
      `retention.rows must be at least ${MIN_ROWS_RETENTION}, so a listing that briefly leaves a resource out never lets its row go`,
    );
  }
  const sweep = o.retention?.sweep;
  if (
    sweep !== undefined &&
    parseDuration(sweep) < parseDuration(MIN_SWEEP_RETENTION)
  ) {
    invalid(
      `retention.sweep must be at least ${MIN_SWEEP_RETENTION}, so a run outlives the deletes and writes it started`,
    );
  }
}

async function handleRef<Args extends Record<string, unknown>, Returns>(
  ref: QueryOrAction<Args, Returns>,
): Promise<HandleRef> {
  if (ref.query !== undefined) {
    return {
      kind: "query",
      handle: await createFunctionHandle(ref.query as never),
    };
  }
  return {
    kind: "action",
    handle: await createFunctionHandle(ref.action as never),
  };
}

/**
 * The app's cloud servers: every resource is registered before the provider
 * call that makes it, and deleted only if it carries this deployment's
 * fleet id. Build one from the component and the app's declarations, which
 * are checked here, so a bad declaration fails at startup.
 *
 * The component can't authorise callers: the app must, in the function that
 * calls these methods.
 */
export class Fleet {
  constructor(
    public component: ComponentApi,
    public options: FleetOptions,
  ) {
    validateOptions(options);
  }

  /** The config the component records, by hash; it never carries credentials. */
  private async config(): Promise<FleetConfig> {
    // Handles are created on each call: they need a live function context.
    const o = this.options;
    const config: Omit<FleetConfig, "hash"> = defined({
      fleetId: o.fleetId,
      accounts: o.accounts,
      regions: o.regions,
      firewalls: o.firewalls,
      keySets: o.keySets,
      credentials: await handleRef(o.credentials),
      bootScript: o.bootScript ? await handleRef(o.bootScript) : undefined,
      onEvent: o.onEvent
        ? ((await createFunctionHandle(o.onEvent)) as string)
        : undefined,
      sweep: o.sweep,
      retention: o.retention,
      bootDeadline: o.bootDeadline,
      bootUrlBase: o.bootUrlBase,
      testEndpoints: o.testEndpoints,
    });
    // A round trip through JSON drops `undefined` inside the declarations too.
    const plain = JSON.parse(canonical(config)) as Omit<FleetConfig, "hash">;
    return { ...plain, hash: await sha256Hex(canonical(plain)) };
  }

  /**
   * Registers a server and queues its create; returns its id at once, with
   * the row `requested`. The row moves to `created` (or `failed`, or
   * `unknown` when the provider's answer was lost, for `tick` to resolve).
   * Throws `NO_FLEET_ID` without a fleet id.
   *
   * With a `region`, each attempt has its own row (`attempt`, and
   * `attemptOf` pointing at the first). The id returned is the first
   * attempt's; `get`, `delete` and `power` follow it to the latest attempt.
   * A candidate the create's pins rule out, or that can't take the create
   * (its provider lacks a capability, its location takes no boot script),
   * is passed over without a row; `PINNED` (or the first passed-over
   * candidate's error) when none is left.
   */
  async createServer(
    ctx: RunMutationCtx,
    input: CreateServerInput,
  ): Promise<string> {
    return await asMutation(ctx).runMutation(
      this.component.resources.createServer,
      { config: await this.config(), ...input },
    );
  }

  /**
   * Deletes a resource, once its provider resource is shown to carry this
   * deployment's fleet id (else `deleteRefused` and the row is unchanged).
   * Throws `PROTECTED` for a protected row and `NO_FLEET_ID` without a
   * fleet id.
   */
  async delete(ctx: RunMutationCtx, id: string): Promise<void> {
    await asMutation(ctx).runMutation(this.component.resources.delete, {
      config: await this.config(),
      id,
    });
  }

  /** Powers a server on or off, or reboots it; `CAPABILITY` where the provider can't. */
  async power(
    ctx: RunMutationCtx,
    id: string,
    action: "on" | "off" | "reboot",
  ): Promise<void> {
    await asMutation(ctx).runMutation(this.component.resources.power, {
      config: await this.config(),
      id,
      action,
    });
  }

  /**
   * Queues a provider read of one resource (a region create's latest
   * attempt, for the id `createServer` returned) and returns at once, for a
   * "refresh" button or a resync after a sleep. An `unknown` row is looked
   * up by its token, as `tick` does, with its outcomes and events; a
   * created image is read as `tick` polls a pending one; any other
   * `created` or `booted` row is read by its provider id, and its `observed`
   * state and `ip` (a server's or a reserved IP's) become what the provider
   * reports, clearing a `failure` an earlier refresh's read wrote (any
   * other stays). A resource not provably this fleet's, as `power` and
   * `delete` judge it (adopted rows included), only
   * gets a `FOREIGN` failure, and a read never overwrites what was
   * recorded on the row after it began. Such a read's miss marks
   * `observed.missing` and never changes the status (nothing is written
   * within a minute of the create, when the provider may not show it yet),
   * and it raises no event. Returns what it did: `queued`; or it left the
   * row alone, as it is another fleet's (`otherFleet`), as its status has
   * nothing to read (`nothingToRead`: `requested`, `creating`, `deleting`,
   * `deleted`, `failed`), or as a refresh of it is already queued
   * (`alreadyQueued`), checked in that order. Throws `NOT_FOUND` for an
   * unknown id, and `CAPABILITY` where the row's adapter can't read its
   * kind (never on a built-in adapter).
   */
  async refresh(ctx: RunMutationCtx, id: string): Promise<RefreshOutcome> {
    return await asMutation(ctx).runMutation(this.component.resources.refresh, {
      config: await this.config(),
      id,
    });
  }

  /**
   * Registers a reserved IP and queues its create; returns its id. Deleting
   * the server it is attached to never deletes it, so it can be bound to a
   * new server later (`createServer({ reservedIp })`). Throws `CAPABILITY`
   * where the provider has none.
   */
  async createReservedIp(
    ctx: RunMutationCtx,
    input: CreateReservedIpInput,
  ): Promise<string> {
    return await asMutation(ctx).runMutation(
      this.component.resources.createReservedIp,
      { config: await this.config(), ...input },
    );
  }

  /**
   * Snapshots a created server into an image, registered as its own row;
   * returns the image's id, which `createServer({ image })` takes. Throws
   * `CAPABILITY` where the provider has no images.
   */
  async snapshot(ctx: RunMutationCtx, input: SnapshotInput): Promise<string> {
    return await asMutation(ctx).runMutation(
      this.component.resources.snapshot,
      { config: await this.config(), ...input },
    );
  }

  /**
   * Copies a registered image to another location, where the provider can
   * (`CAPABILITY "images.copy"` otherwise); returns the id of the row that
   * holds it there: a new row joined to the original (where a copy is a
   * new image), or the same row (where a copy keeps the image's id). Either way, the
   * original's id then reaches that location in `createServer({ image })`.
   */
  async copy(
    ctx: RunMutationCtx,
    input: { image: string; location: string },
  ): Promise<string> {
    return await asMutation(ctx).runMutation(this.component.resources.copy, {
      config: await this.config(),
      ...input,
    });
  }

  /**
   * A resource as registered (reactive), or `null` for no such id. For the
   * id a region create returned, its latest attempt (`attemptOf` names the
   * first).
   */
  async get(ctx: RunQueryCtx, id: string): Promise<ResourceInfo | null> {
    return await asQuery(ctx).runQuery(this.component.resources.get, { id });
  }

  /**
   * A page of resources (reactive), by region, group, account, tenant or
   * kind (see `ListInput`), each attempt of a region create its own row.
   */
  async list(ctx: RunQueryCtx, input: ListInput): Promise<ListResult> {
    return await asQuery(ctx).runQuery(this.component.resources.list, input);
  }

  /**
   * Resource-hours and cost over `[from, to)` (whole ms since the epoch),
   * by tenant, account, kind and currency, for one tenant (or every
   * tenant) and one kind (or every kind). It takes an **action** ctx: each
   * page is its own query (its own transaction and read limits), and the
   * totals are summed here, so a long register history never meets one
   * transaction's limits. From a query, page with `usagePage` instead.
   *
   * A row counts from `startedAt` (when the provider was first asked to
   * make it, so time spent queued is not billed; for an adopted row, its
   * adoption) to its `deletedAt`, or to when the sweep first found its
   * resource missing (deleted behind the fleet's back; at most one sweep
   * late), or to `to` while it runs, at its `costAtCreation`: the `hourly`
   * figure where there is one, else `monthly / 730` per hour, with no
   * monthly cap. Each line's cost is summed exactly across every row and
   * page, then rounded half up to six places once, so paging never changes
   * a total. A row whose cost is unknown counts in hours on a line with no
   * cost and is listed in `unpriced` (the first `MAX_USAGE_UNPRICED`;
   * `moreUnpriced` past that), never costed at zero. A row the provider
   * never made (refused or failed) counts nothing; an `unknown` one counts
   * once reconciliation finds its resource. A period ending after now is
   * counted up to now, never projected. `VALIDATION` unless `from` and `to`
   * are whole milliseconds with `from` no later than `to`.
   *
   * It reads every row of its scope created before `to`, including rows
   * deleted long before `from`, so its cost grows with the register's
   * history.
   */
  async usage(ctx: RunActionCtx, input: UsageQuery): Promise<UsageReport> {
    const sum = new UsageSum();
    let cursor: UsageCursor | undefined;
    do {
      const page = await this.usagePage(ctx as ActionCtx, {
        ...input,
        cursor,
      });
      sum.add(page);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return sum.report();
  }

  /**
   * One page of `usage`, for a query (reactive) or the app's own action:
   * partial sums (`parts`, exact) and the unpriced rows read, with the
   * `cursor` for the next page, absent once `done`. Pass the same input
   * and the cursor back for each next page; the first page fixes the
   * period's end for all of them. `mergeUsage(pages)` gives what `usage`
   * would. Each page reads at most 500 rows.
   */
  async usagePage(
    ctx: RunQueryCtx,
    input: UsageQuery & { cursor?: UsageCursor },
  ): Promise<UsagePage> {
    return await asQuery(ctx).runQuery(
      this.component.usage.page,
      defined({ ...input }),
    );
  }

  /**
   * The HTTP action a server calls once it has booted: a `POST` to
   * `bootUrlBase` (its boot script's `bootedUrl`) carrying the `bootToken`
   * its boot script was given, as a JSON body `{"token": "…"}` or as
   * `Authorization: Bearer <token>` (an `Authorization` header of another
   * scheme, a proxy's say, leaves the body to carry it). Mount it at `bootUrlBase`'s path, for
   * `POST`:
   *
   * ```ts
   * http.route({ path: "/fleet/booted", method: "POST", handler: fleet.bootedHandler() });
   * ```
   *
   * The token is never read from the URL: access logs record URLs, so a
   * request with any query string is refused. It answers `204` once, moving
   * the server to `booted` and raising `booted`; a spent, wrong or expired
   * token, a token in the query string, or anything else gets the same
   * bodiless `404`. Only the token's SHA-256 leaves this handler. The
   * events go to the `onEvent` of this fleet's options as they are when the
   * server calls. Without a `bootUrlBase`, servers get no token, so only
   * those made while one was declared can still be answered `204`.
   */
  bootedHandler(): PublicHttpAction {
    return httpActionGeneric(async (ctx, request) => {
      const token = await bootTokenOf(request);
      if (token === null || !BOOT_TOKEN.test(token)) return notFound();
      const accepted = await ctx.runMutation(this.component.boot.booted, {
        config: await this.config(),
        tokenHash: await sha256Hex(token),
      });
      return accepted ? new Response(null, { status: 204 }) : notFound();
    });
  }

  /**
   * One reconciliation step, for the app's cron (every minute, say):
   * resolves `unknown` rows by token, retries stuck deletes, reads pending
   * images, and brings materialised firewalls to the declared rules.
   */
  async tick(ctx: RunMutationCtx): Promise<void> {
    await asMutation(ctx).runMutation(this.component.reconcile.tick, {
      config: await this.config(),
    });
  }

  /**
   * Starts a sweep, for the app's cron (daily, say): one run per declared
   * account and resource kind, rows or none, each listing the provider as
   * scheduled steps; returns the runs' ids, for `sweepReport`.
   *
   * A resource is deleted only when it carries this deployment's fleet id,
   * is not on a protected row, is older than `sweep.grace`, and has no row,
   * a `deleted` or `failed` row, or a row whose `expiresAt` has passed (that
   * row's own delete). Everything else of interest is reported:
   * unlabelled resources, other fleets', kinds the provider can't label,
   * protected rows' resources and live rows whose resource is missing. With
   * `sweep.dryRun`, every delete is recorded as `wouldDelete` instead.
   * Throws `NO_FLEET_ID` without a fleet id.
   */
  async sweep(ctx: RunMutationCtx): Promise<string[]> {
    return await asMutation(ctx).runMutation(this.component.sweep.start, {
      config: await this.config(),
    });
  }

  /**
   * Brings an account's existing resources of one kind into the register
   * without replacing them; returns the run's id, for `adoptReport`. The
   * provider's listing is paged as scheduled steps, and each resource
   * matching `match` gets a row, `adopted` and `protected`: `created`, or
   * `booted` for a running server. Where the provider allows it, the fleet
   * id and the row's token are then put on the resource in place (a label
   * or tag write, never a replace or rebuild); where it doesn't, the report
   * says so (`noCarrier`), and a delete is refused until the owner tags it.
   * A resource carrying another fleet's id is never touched, and one a live
   * row registers is skipped. Throws `NO_FLEET_ID` without a fleet id,
   * `VALIDATION` for an undeclared account or an empty match.
   */
  async adopt(ctx: RunMutationCtx, input: AdoptInput): Promise<string> {
    return await asMutation(ctx).runMutation(this.component.adopt.adopt, {
      config: await this.config(),
      ...input,
    });
  }

  /** An adoption run and what it did (its first findings); `null` for no such run. */
  async adoptReport(
    ctx: RunQueryCtx,
    runId: string,
  ): Promise<AdoptReport | null> {
    return await asQuery(ctx).runQuery(this.component.adopt.report, {
      runId,
    });
  }

  /**
   * Protects a row: its `delete` throws `PROTECTED` until `unprotect`, and
   * the sweep never deletes its resource. For the id a region create
   * returned, its latest attempt.
   */
  async protect(ctx: RunMutationCtx, id: string): Promise<void> {
    await asMutation(ctx).runMutation(this.component.adopt.protect, { id });
  }

  /** Lifts a row's protection; a delete is then a separate call. */
  async unprotect(ctx: RunMutationCtx, id: string): Promise<void> {
    await asMutation(ctx).runMutation(this.component.adopt.unprotect, { id });
  }

  /**
   * Syncs the catalog, for the app's cron (hourly, say): one step per
   * declared account, through its provider's pool, reads its locations and
   * the server types inside its `catalog` filter (without declared types,
   * a provider whose API is regional takes the types its candidates in the
   * declared regions name; every other provider, every type), and, where
   * the provider has them, its limits. Each type is compared with what the
   * last sync stored: a price change, a new deprecation, or a type no
   * longer offered raises `catalogChanged` once, naming the account, type,
   * location and the old and new values. Base images the regions'
   * candidates name are resolved and kept for an hour, for creates.
   */
  async syncCatalog(ctx: RunMutationCtx): Promise<void> {
    await asMutation(ctx).runMutation(this.component.catalog.sync, {
      config: await this.config(),
    });
  }

  /**
   * The synced catalog (reactive), narrowed by account, server type and
   * location: locations with their metadata, and types with their specs,
   * net prices per location as decimal strings in the account's currency
   * (`pricesComplete: false` where they may be missing), deprecations, and
   * the provider's stock signal, raw (`available: null` is unknown, never
   * available). It decides nothing: a create stays authoritative.
   */
  async catalog(
    ctx: RunQueryCtx,
    input: CatalogQuery = {},
  ): Promise<CatalogView> {
    return await asQuery(ctx).runQuery(this.component.catalog.read, input);
  }

  /**
   * A declared region's candidates, in order, each with the synced
   * catalog's stock signal (raw; `null` for unknown) and the account's
   * synced limits with their headroom. Advisory: whether to skip a
   * candidate is the app's policy. `VALIDATION` for an undeclared region.
   */
  async availability(
    ctx: RunQueryCtx,
    input: { region: string },
  ): Promise<Availability> {
    const region = this.options.regions?.find((r) => r.name === input.region);
    if (region === undefined) invalid(`unknown region "${input.region}"`);
    const candidates = region.candidates.map((c) => {
      const account = this.options.accounts.find((a) => a.id === c.account);
      if (account === undefined) {
        invalid(`region ${region.name}: undeclared account "${c.account}"`);
      }
      return {
        account: c.account,
        provider: account.provider,
        location: c.location,
        serverType: c.serverType,
      };
    });
    return await asQuery(ctx).runQuery(this.component.catalog.availability, {
      region: region.name,
      candidates,
    });
  }

  /**
   * Every declared account, in the options' order, with whether the last
   * catalog sync found credentials for it: `configured`, `notConfigured`
   * (its `credentials` handle answered `null`), or `unchecked` (no catalog
   * sync from 0.4.0 on has reached it yet), and when that sync ran. It can lag by one
   * sync interval. Use it to offer only accounts that have credentials.
   */
  async accounts(ctx: RunQueryCtx): Promise<AccountStatus[]> {
    return await asQuery(ctx).runQuery(this.component.catalog.accounts, {
      accounts: this.options.accounts.map(({ id, provider }) => ({
        id,
        provider,
      })),
    });
  }

  /**
   * What a provider's built-in adapter declares it can do (a copy; no
   * database, and none of the adapters' request code).
   */
  capabilities(provider: ProviderName): Capabilities {
    return structuredClone(CAPABILITIES[provider]);
  }

  /** A sweep run and what it found (its first findings); `null` for no such run. */
  async sweepReport(
    ctx: RunQueryCtx,
    runId: string,
  ): Promise<SweepReport | null> {
    return await asQuery(ctx).runQuery(this.component.sweep.report, {
      runId,
    });
  }
}

/** Sums usage pages exactly, then rounds each line once. */
class UsageSum {
  private period?: { from: number; to: number };
  private sums = new Map<
    string,
    Omit<UsageLine, "hours" | "cost"> & { ms: number; units?: bigint }
  >();
  private unpriced: string[] = [];
  private moreUnpriced = false;

  add(page: UsagePage): void {
    if (this.period === undefined) {
      this.period = { from: page.from, to: page.to };
    } else if (page.from !== this.period.from || page.to !== this.period.to) {
      invalid("usage pages from different reads can't be merged");
    }
    for (const { units, ...part } of page.parts) {
      const key = JSON.stringify([
        part.tenant ?? null,
        part.account,
        part.kind,
        part.currency ?? null,
      ]);
      const sum = this.sums.get(key) ?? { ...part, resources: 0, ms: 0 };
      sum.resources += part.resources;
      sum.ms += part.ms;
      if (units !== undefined) sum.units = (sum.units ?? 0n) + BigInt(units);
      this.sums.set(key, sum);
    }
    for (const id of page.unpriced) {
      if (this.unpriced.length < MAX_USAGE_UNPRICED) this.unpriced.push(id);
      else this.moreUnpriced = true;
    }
  }

  report(): UsageReport {
    if (this.period === undefined) invalid("no usage pages to merge");
    const rank = (l: Omit<UsageLine, "hours" | "cost">) => [
      l.tenant === undefined ? "0" : `1${l.tenant}`,
      l.account,
      l.kind,
      l.currency === undefined ? "0" : `1${l.currency}`,
    ];
    const lines = [...this.sums.values()]
      .sort((a, b) => {
        const [x, y] = [rank(a), rank(b)];
        const i = x.findIndex((part, n) => part !== y[n]);
        return i < 0 ? 0 : (x[i] as string) < (y[i] as string) ? -1 : 1;
      })
      .map(({ ms, units, ...line }) =>
        defined({
          ...line,
          hours: ms / 3_600_000,
          cost: units === undefined ? undefined : formatCostUnits(units),
        }),
      );
    return {
      ...this.period,
      lines,
      unpriced: this.unpriced,
      moreUnpriced: this.moreUnpriced,
    };
  }
}

/**
 * Every page of one usage read (`usagePage`, followed to `done`) as the
 * report `usage` gives: parts summed exactly, each line's cost rounded
 * half up to six places once. `VALIDATION` for no pages, or pages of
 * different reads.
 */
export function mergeUsage(pages: UsagePage[]): UsageReport {
  const sum = new UsageSum();
  for (const page of pages) sum.add(page);
  return sum.report();
}

/** For each account, the **names** of the env vars holding its credentials. */
export type EnvCredentialsMap = Record<
  string,
  | { token: string }
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { serviceAccountKey: string; projectId?: string }
  | { accessToken: string; projectId: string }
>;

/**
 * A `credentials` handler reading each account's credentials from env vars,
 * by name:
 *
 * ```ts
 * export const credentials = internalQuery({
 *   args: credentialsArgs,
 *   handler: envCredentials(
 *     {
 *       main: { token: "MAIN_TOKEN" },
 *       backup: { accessKeyId: "BACKUP_KEY_ID", secretAccessKey: "BACKUP_SECRET" },
 *     },
 *     { fleetId: "FLEET_ID" },
 *   ),
 * });
 * ```
 *
 * An account not in the map gets `null`, and so does one whose every
 * mapped variable is unset (missing or empty): it has no credentials on
 * this deployment, so background work skips it quietly and an explicit
 * call is refused `NOT_CONFIGURED`. An account with some of its mapped
 * variables set, optional ones (`sessionToken`, `projectId`) included,
 * throws naming the unset ones (the component reports only
 * `CREDENTIALS`). `fleetId` names the env var holding this deployment's
 * fleet id: unset, every call throws, as that is a broken deployment, not
 * an account with no credentials; a job whose config carries another
 * fleet id (data imported from another deployment) gets `null`, so it
 * makes no provider call.
 */
export function envCredentials(
  map: EnvCredentialsMap,
  options: { fleetId: string },
) {
  return async (
    _ctx: unknown,
    args: CredentialsArgs,
  ): Promise<ProviderCredentials | null> => {
    const own = process.env[options.fleetId];
    if (own === undefined || own === "") {
      throw new Error(
        `environment variable ${options.fleetId} (this deployment's fleet id) is not set`,
      );
    }
    if (args.fleetId !== own) return null;
    const names = map[args.account];
    if (!names) return null;
    // All or nothing: every mapped variable unset is "not configured";
    // only some set is a mistake, named.
    // An optional name given as `undefined` names no variable.
    const mapped = Object.values(names).filter(
      (name): name is string => typeof name === "string",
    );
    const unset = mapped.filter((name) => !process.env[name]);
    if (unset.length === mapped.length) return null;
    if (unset.length > 0) {
      const set = mapped.filter((name) => !unset.includes(name));
      throw new Error(
        `environment variable${unset.length === 1 ? "" : "s"} ${unset.join(", ")} ${unset.length === 1 ? "is" : "are"} not set (${set.join(", ")} ${set.length === 1 ? "is" : "are"})`,
      );
    }
    const read = (name: string): string => process.env[name] as string;
    if ("token" in names) return { token: read(names.token) };
    if ("serviceAccountKey" in names) {
      return {
        serviceAccountKey: read(names.serviceAccountKey),
        ...(names.projectId === undefined
          ? {}
          : { projectId: read(names.projectId) }),
      };
    }
    if ("accessToken" in names) {
      return {
        accessToken: read(names.accessToken),
        projectId: read(names.projectId),
      };
    }
    return {
      accessKeyId: read(names.accessKeyId),
      secretAccessKey: read(names.secretAccessKey),
      ...(names.sessionToken === undefined
        ? {}
        : { sessionToken: read(names.sessionToken) }),
    };
  };
}
