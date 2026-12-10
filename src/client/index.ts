import {
  createFunctionHandle,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type PaginationOptions,
} from "convex/server";
import type { Value } from "convex/values";
import type { ComponentApi } from "../component/_generated/component.js";
import { canonical, sha256Hex } from "../shared/hash.js";
import { assertFleetId } from "../shared/tokens.js";
import {
  type Cost,
  type CredentialsArgs,
  type FleetConfig,
  FleetError,
  type FleetOptions,
  type HandleRef,
  type ProviderCredentials,
  type QueryOrAction,
  type ResourceInfo,
  type ResourceKind,
  type ResourceStatus,
} from "../shared/types.js";
import { parseDuration } from "../shared/units.js";

export type {
  AccountDecl,
  BootScriptArgs,
  Capabilities,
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
  RegionCandidate,
  RegionDecl,
  ResourceInfo,
  ResourceKind,
  ResourceStatus,
} from "../shared/types.js";
export { FleetError } from "../shared/types.js";
export {
  bootScriptArgs,
  credentialsArgs,
  onEventArgs,
  vFleetEvent,
  vResourceInfo,
} from "../shared/validators.js";

/** What `createServer` takes. */
export type CreateServerInput = {
  /** A declared account's id. */
  account: string;
  location: string;
  serverType: string;
  /** A provider image id. */
  image: string;
  /** The app's name for it; where names carry the fleet id, `[a-z0-9-]`, at most 26 characters. */
  name: string;
  tenant?: string;
  /** Plain, non-secret data for the app's `bootScript` handle; stored on the row. */
  bootParams?: Record<string, Value>;
  /** When the sweep deletes it, whatever the app does (ms since the epoch). */
  expiresAt?: number;
  /** The sweep never deletes a protected row's resource; a delete needs `unprotect` first. */
  protected?: boolean;
  /** The app's own cost figure, where the catalog has none (recorded with source `"app"`). */
  cost?: Omit<Cost, "source">;
};

export type ListInput = {
  tenant?: string;
  /** Needs `kind`. */
  account?: string;
  kind?: ResourceKind;
  /** Needs `account` and `kind`. */
  status?: ResourceStatus;
  paginationOpts: PaginationOptions;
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

const asQuery = (ctx: RunQueryCtx) => ctx as QueryCtx;
const asMutation = (ctx: RunMutationCtx) => ctx as MutationCtx;

/** Drops `undefined` fields: stored documents and hashes leave them out. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, x]) => x !== undefined),
  ) as T;
}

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

/** A type filter entry: a name, or a prefix ending in one `*`. */
const TYPE_FILTER = /^[^*]+\*?$/;

/**
 * Checks the app's options once, at construction: the fleet id's format
 * (an empty one is left for the component to refuse at create and delete),
 * unique names, region candidates naming declared accounts, catalog filters,
 * concurrency caps, the booted URL base and durations.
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
  }
  const accounts = new Set(o.accounts.map((a) => a.id));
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
      bootDeadline: o.bootDeadline,
      bootUrlBase: o.bootUrlBase,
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

  async get(ctx: RunQueryCtx, id: string): Promise<ResourceInfo | null> {
    return await asQuery(ctx).runQuery(this.component.resources.get, { id });
  }

  async list(ctx: RunQueryCtx, input: ListInput) {
    return await asQuery(ctx).runQuery(this.component.resources.list, input);
  }

  /**
   * One reconciliation step, for the app's cron (every minute, say):
   * resolves `unknown` rows by token and retries stuck deletes.
   */
  async tick(ctx: RunMutationCtx): Promise<void> {
    await asMutation(ctx).runMutation(this.component.reconcile.tick, {
      config: await this.config(),
    });
  }
}

/** For each account, the **names** of the env vars holding its credentials. */
export type EnvCredentialsMap = Record<
  string,
  | { token: string }
  | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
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
 *       hetzner: { token: "HETZNER_TOKEN" },
 *       aws: { accessKeyId: "AWS_KEY_ID", secretAccessKey: "AWS_SECRET" },
 *     },
 *     { fleetId: "FLEET_ID" },
 *   ),
 * });
 * ```
 *
 * An account not in the map gets `null`; a missing variable throws naming
 * the variable (the component reports only `CREDENTIALS`). `fleetId` names
 * the env var holding this deployment's fleet id: a job whose config
 * carries another fleet id (data imported from another deployment) gets
 * `null`, so it makes no provider call.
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
    if (own === undefined || own === "" || args.fleetId !== own) return null;
    const names = map[args.account];
    if (!names) return null;
    const read = (name: string): string => {
      const value = process.env[name];
      if (value === undefined || value === "") {
        throw new Error(`environment variable ${name} is not set`);
      }
      return value;
    };
    if ("token" in names) return { token: read(names.token) };
    return {
      accessKeyId: read(names.accessKeyId),
      secretAccessKey: read(names.secretAccessKey),
      ...(names.sessionToken === undefined
        ? {}
        : { sessionToken: read(names.sessionToken) }),
    };
  };
}
