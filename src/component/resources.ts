import { vOnCompleteArgs } from "@convex-dev/workpool";
import {
  paginationOptsValidator,
  type WithoutSystemFields,
} from "convex/server";
import { v } from "convex/values";
import { kindOps } from "../providers/guard.js";
import { adapterFor } from "../providers/registry.js";
import { defined } from "../shared/defined.js";
import {
  assertFleetId,
  nameWithCarrier,
  newRowToken,
} from "../shared/tokens.js";
import {
  type AccountDecl,
  type Cost,
  type FirewallDecl,
  type FleetConfig,
  FleetError,
  type KeySetDecl,
  MAX_BATCH,
  type RefreshOutcome,
  type RegionDecl,
  type ResourceInfo,
} from "../shared/types.js";
import {
  vAppCost,
  vBootParams,
  vFleetConfig,
  vImageArg,
  vRefreshOutcome,
  vResourceInfo,
  vResourceKind,
  vResourceStatus,
} from "../shared/validators.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server.js";
// Import cycle: boot.ts imports this module back. Module load order then
// depends on which module a function call reaches first, so neither may use
// the other's bindings at module top level (in a validator, say): only
// inside functions. (A cycle through resources.ts once had it read
// calls.ts's job validator while calls.ts was still loading, which broke
// every function when the sweep was the first module loaded.)
import { armDeadline, lookUpBooted } from "./boot.js";
import {
  type AttachStep,
  CREATING_STUCK_MS,
  enqueueAttach,
  enqueueCopy,
  enqueueCreate,
  enqueueCreateResource,
  enqueueDelete,
  enqueuePower,
  enqueueRead,
  enqueueRefresh,
  enqueueRemake,
  enqueueResolve,
  firewallsAfterCreate,
  fresh,
  ipAfterReady,
  REMAKE_FAILED,
  reusedDeclared,
  vAttachJob,
  vAttachStep,
  vCopyJob,
  vJob,
  vPowerAction,
} from "./calls.js";
import { accountOf, configByHash } from "./config.js";
import { emit } from "./events.js";
import { enqueueUpdate, record } from "./materialise.js";
import {
  assertAllowed,
  imageAt,
  lacking,
  type Pins,
  pinsFor,
} from "./pinning.js";
import {
  type Ask,
  assertCatalogLocation,
  type Choice,
  candidateName,
  candidates,
  checkImage,
  checkNames,
  type ImageArg,
  noCandidate,
  regionNamed,
} from "./regions.js";

// ---------------------------------------------------------------------------
// When rows are looked at again (`nextCheckAt`, read by `reconcile.tick`)
// ---------------------------------------------------------------------------

// `CREATING_STUCK_MS` lives in `calls.ts`, so `materialise.ts` needn't
// import this module (an import cycle through it left `calls.ts`'s
// validators undefined here when another module was loaded first).
export { CREATING_STUCK_MS };
/** An `unknown` row is looked up by its token this often. */
export const UNKNOWN_RECHECK_MS = 60_000;

/**
 * How soon a token lookup that may keep missing for a long time is made
 * again, by the row's age: every minute until 15 minutes old, every 5
 * until 2 hours, then every 15.
 */
export function backoffRecheckMs(age: number): number {
  if (age < 15 * 60_000) return UNKNOWN_RECHECK_MS;
  if (age < 2 * 60 * 60_000) return 5 * 60_000;
  return 15 * 60_000;
}
/** A `deleting` row whose delete is in flight is left alone this long. */
export const DELETE_GUARD_MS = 30 * 60_000;
/** A delete that ran out of retries (`deleteStuck`) is tried again after this. */
export const STUCK_RECHECK_MS = 15 * 60_000;
/**
 * How long an image row's token may go unfound before the row is failed:
 * a provider may list a snapshot only once it completes (DigitalOcean),
 * which for a large disk takes hours. At least the sweep's grace.
 */
export const IMAGE_MISS_WINDOW_MS = 24 * 60 * 60_000;

/**
 * How the `failure` of a row its token never found starts. Such a row
 * failed by a miss, not by a provider refusal: its resource may still
 * appear (a slow snapshot), so the sweep never deletes an image whose row
 * failed this way.
 */
export const NOT_FOUND_BY_TOKEN = "not found at the provider by its token";

/**
 * Whether a row failed because its token was never found, not because the
 * provider refused it: its `failedBy`, or for a row written before that
 * field existed, its `failure` text.
 */
export function failedByMiss(
  row: Pick<Row, "status" | "failure" | "failedBy">,
): boolean {
  if (row.status !== "failed") return false;
  if (row.failedBy !== undefined) return row.failedBy === "miss";
  return row.failure?.startsWith(NOT_FOUND_BY_TOKEN) === true;
}

/**
 * How the `failure` of a row whose create's outcome could not be known
 * starts (a kind that carries no token to find it by): its resource may
 * exist, and nothing can tell.
 */
export const UNVERIFIABLE = "unverifiable:";

/** A pending image (or a `sameObject` copy still transferring) is read again this often. */
export const IMAGE_POLL_MS = 60_000;
/** A `sameObject` transfer still not held after this many reads is given up. */
export const MAX_TRANSFER_POLLS = 60;

type Row = Doc<"resources">;
type Patch = Partial<WithoutSystemFields<Row>>;

/**
 * Patches a row and, when its status changes, raises a `status` event
 * through `config`'s `onEvent`: about the row (`id`), with `attemptOf` on a
 * region create's later attempt, and `failingOver` when the create goes on
 * under the next candidate (`failOver`).
 */
export async function transition(
  ctx: MutationCtx,
  row: Row,
  patch: Patch,
  config: FleetConfig | null,
  marks: { failingOver?: true } = {},
): Promise<void> {
  await ctx.db.patch(row._id, { ...patch, ...retentionClock(row, patch) });
  if (patch.status !== undefined && patch.status !== row.status) {
    await emit(ctx, config, {
      type: "status",
      id: row._id,
      status: patch.status,
      previous: row.status,
      ...chainOf(row),
      ...marks,
    });
  }
}

/**
 * Retention's clock across a status change (`retainedSince`): it starts
 * when the row ends, `deleted` (at its `deletedAt`) or `failed` (at its new
 * `failedAt`), and is cleared should the row go live again.
 */
function retentionClock(row: Row, patch: Patch): Patch {
  const to = patch.status;
  if (to === undefined || to === row.status) return {};
  if (to === "failed") {
    const now = Date.now();
    return { failedAt: now, retainedSince: now };
  }
  if (to === "deleted") return { retainedSince: patch.deletedAt ?? Date.now() };
  return row.retainedSince === undefined ? {} : { retainedSince: undefined };
}

/** A later attempt's `attemptOf`, for its events; nothing on any other row. */
export function chainOf(row: Pick<Row, "attemptOf">): { attemptOf?: string } {
  return row.attemptOf === undefined ? {} : { attemptOf: row.attemptOf };
}

/**
 * A region create's latest attempt, from any of its rows' ids: the id
 * `createServer` returned is the first attempt's, so a later attempt's row
 * points back at it (`attemptOf`). Any other row is itself.
 */
async function latestAttempt(
  ctx: Pick<QueryCtx, "db">,
  row: Row,
): Promise<Row> {
  if (row.kind !== "server") return row;
  const latest = await ctx.db
    .query("resources")
    .withIndex("by_attempt_of", (q) => q.eq("attemptOf", row._id))
    .order("desc")
    .first();
  return latest ?? row;
}

/**
 * A row by an app-supplied id (a region create's latest attempt, for the
 * id `createServer` returned); `NOT_FOUND` if there is none.
 */
export async function rowOf(
  ctx: Pick<QueryCtx, "db">,
  id: string,
): Promise<Row> {
  const rowId = ctx.db.normalizeId("resources", id);
  const row = rowId === null ? null : await ctx.db.get(rowId);
  if (row === null) throw new FleetError("NOT_FOUND", `no resource ${id}`);
  return await latestAttempt(ctx, row);
}

/**
 * A row's `observed` once its resource is found missing: `missingSince`
 * stays the first time it was missed while later reads still miss it.
 */
export function missingNow(
  observed: Row["observed"],
  now: number,
): NonNullable<Row["observed"]> {
  const since = observed?.missing
    ? (observed.missingSince ?? observed.at)
    : now;
  return { state: "missing", at: now, missing: true, missingSince: since };
}

/** A row as callers see it. */
export function toInfo(row: Row): ResourceInfo {
  return defined({
    id: row._id,
    kind: row.kind,
    account: row.account,
    provider: row.provider,
    location: row.location,
    tenant: row.tenant,
    name: row.name,
    status: row.status,
    fleetId: row.fleetId,
    protected: row.protected,
    adopted: row.adopted,
    providerId: row.providerId,
    group: row.group,
    region: row.region,
    attempt: row.attempt,
    attemptOf: row.attemptOf,
    serverType: row.serverType,
    image: row.image,
    keySetNames: row.keySetNames,
    reservedIp: row.reservedIp,
    ip: row.ip,
    expiresAt: row.expiresAt,
    imageLocations: row.imageLocations,
    pendingLocations: row.pendingLocations,
    costAtCreation: row.costAtCreation,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    bootedAt: row.boot?.bootedAt,
    deletedAt: row.deletedAt,
    failure: row.failure,
    observed: row.observed,
  });
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

const DECIMAL = /^\d+(\.\d+)?$/;

/** An app-supplied cost as recorded (`source: "app"`); `VALIDATION` unless its figures are decimal strings. */
export function appCost(
  cost: { hourly?: string; monthly?: string; currency: string } | undefined,
): Cost | undefined {
  if (cost === undefined) return undefined;
  if (
    ![cost.hourly, cost.monthly].every(
      (x) => x === undefined || DECIMAL.test(x),
    )
  ) {
    throw new FleetError("VALIDATION", "a cost is a decimal string");
  }
  return { ...cost, source: "app" };
}

/**
 * The live statuses: a server in one of these holds its reserved IP, and a
 * resource whose row is in one is registered (the sweep leaves it alone,
 * unless its `expiresAt` has passed).
 */
export const LIVE = [
  "requested",
  "creating",
  "unknown",
  "created",
  "booted",
  "deleting",
] as const;

/**
 * The live server holding a reserved IP, if any, other than `except` (a
 * failing attempt, still live while its next attempt is chosen).
 */
export async function holderOf(
  ctx: Pick<QueryCtx, "db">,
  ipRow: Id<"resources">,
  except?: Id<"resources">,
): Promise<Row | null> {
  for (const status of LIVE) {
    const holders = await ctx.db
      .query("resources")
      .withIndex("by_reserved_ip", (q) =>
        q.eq("reservedIp", ipRow).eq("status", status),
      )
      .take(2);
    const holder = holders.find((h) => h._id !== except);
    if (holder !== undefined) return holder;
  }
  return null;
}

/** Declarations by name, in order, once each; `VALIDATION` for an undeclared one. */
function declared<T extends { name: string }>(
  what: string,
  all: T[] | undefined,
  names: string[] | undefined,
): T[] {
  return [...new Set(names ?? [])].map(
    (name) =>
      all?.find((d) => d.name === name) ??
      invalid(`no ${what} "${name}" is declared`),
  );
}

function invalid(message: string): never {
  throw new FleetError("VALIDATION", message);
}

/**
 * What a create asks for, whichever candidate serves it: every attempt of
 * a region create carries the same request.
 */
type ServerRequest = {
  name: string;
  tenant?: string;
  bootParams?: Row["bootParams"];
  firewalls: FirewallDecl[];
  keySets: KeySetDecl[];
  expiresAt?: number;
  protected?: boolean;
  /** The app's own figure, until the catalog gives one at `created`. */
  costAtCreation?: Cost;
  /** A region create's own image, if it named one (re-derives later attempts). */
  requestedImage?: ImageArg;
};

/** What a server row is written with, beyond what every row has. */
type ServerSpec = ServerRequest & {
  location: string;
  serverType: string;
  image: ImageArg;
  pins: Pins;
  token: string;
  region?: string;
  attempt?: { index: number; of: number };
  attemptOf?: Id<"resources">;
};

/** A failed attempt's request, for the next attempt. */
function requestOf(
  row: Row,
  firewalls: FirewallDecl[],
  keySets: KeySetDecl[],
): ServerRequest {
  return {
    name: row.name,
    tenant: row.tenant,
    bootParams: row.bootParams,
    firewalls,
    keySets,
    expiresAt: row.expiresAt,
    protected: row.protected,
    costAtCreation:
      row.costAtCreation?.source === "app" ? row.costAtCreation : undefined,
    requestedImage: row.requestedImage,
  };
}

/** What a region create asks of its candidates. */
function askOf(request: ServerRequest, reservedIp: boolean): Ask {
  return {
    ...(request.requestedImage === undefined
      ? {}
      : { image: request.requestedImage }),
    reservedIp,
    firewalls: request.firewalls,
    keySets: request.keySets,
  };
}

/**
 * Where an attempt at `choice` goes. `attempt.index` is the candidate's
 * place in the region's *declared* list (from 0) and `of` that list's
 * length, not a count of attempts: a skipped candidate leaves a gap
 * (attempts `{0,3}` then `{2,3}`), and a first attempt may be `{2,3}`.
 * That keeps the next attempt's re-derivation (from `index + 1`) right
 * when which candidates are usable changes between attempts.
 */
function atCandidate(
  region: RegionDecl,
  choice: Choice,
): Pick<
  ServerSpec,
  "location" | "serverType" | "image" | "region" | "attempt"
> {
  return {
    location: choice.candidate.location,
    serverType: choice.candidate.serverType,
    image: choice.image,
    region: region.name,
    attempt: { index: choice.index, of: region.candidates.length },
  };
}

/** Writes a server's row (`requested`) and queues its create; returns its id. */
async function insertServer(
  ctx: MutationCtx,
  config: FleetConfig,
  account: AccountDecl,
  s: ServerSpec,
): Promise<Id<"resources">> {
  const base = typeof s.image === "string" ? undefined : s.image.base;
  const rowId = await ctx.db.insert(
    "resources",
    defined({
      kind: "server" as const,
      account: account.id,
      provider: account.provider,
      configHash: config.hash,
      location: s.location,
      tenant: s.tenant,
      fleetId: config.fleetId,
      token: s.token,
      name: s.name,
      status: "requested" as const,
      desired: { present: true, power: "on" as const },
      protected: s.protected ?? false,
      adopted: false,
      expiresAt: s.expiresAt,
      region: s.region,
      attempt: s.attempt,
      attemptOf: s.attemptOf,
      requestedImage: s.requestedImage,
      serverType: s.serverType,
      image:
        base !== undefined
          ? undefined
          : (imageAt(s.pins, s.location) ?? (s.image as string)),
      baseImage: base,
      source: s.pins.imageRow?._id,
      reservedIp: s.pins.ipRow?._id,
      firewallNames:
        s.firewalls.length > 0 ? s.firewalls.map((f) => f.name) : undefined,
      keySetNames:
        s.keySets.length > 0 ? s.keySets.map((k) => k.name) : undefined,
      bootParams: s.bootParams,
      costAtCreation: s.costAtCreation,
      createdAt: Date.now(),
    }),
  );
  await enqueueCreate(ctx, account.provider, {
    rowId,
    configHash: config.hash,
  });
  return rowId;
}

/**
 * `VALIDATION` when a pinned reserved IP is held by a live server (other
 * than `except`).
 */
async function assertIpFree(
  ctx: Pick<QueryCtx, "db">,
  pins: Pins,
  except?: Id<"resources">,
): Promise<void> {
  if (pins.ipRow === undefined) return;
  const holder = await holderOf(ctx, pins.ipRow._id, except);
  if (holder !== null) {
    invalid(`reserved IP ${pins.ipRow._id} is held by server ${holder._id}`);
  }
}

/**
 * Registers a server and queues its create: the row (`requested`, with a
 * fresh token) is written here, before any provider call, so an ambiguous
 * create can always be found later. Returns the row's id.
 *
 * A create names an account, a location, a server type and an image; or a
 * declared `region`, whose candidates give the account, location and type
 * (and, for a create naming no image, the image, as a base reference).
 * A region create tries its candidates in order, from the first that can
 * take it: a candidate the pins rule out is filtered first, and one that
 * can't take the create (its provider lacks a capability it needs, its
 * location takes no boot script, the pinned image isn't there yet) is
 * skipped. Each attempt writes its own row; the next candidate is tried only
 * when an attempt is refused on `capacity` or `quota` (`failOver`). The id
 * returned is the first attempt's; `get`, `delete`, `power` and `snapshot`
 * follow it to the latest. A create pinned to a reserved IP fails over
 * only where the IP's provider binds an address anywhere in its region
 * (`reservedIps.regionOf`, GCP), and then only within that region; on
 * every other provider it never fails over. Refused before any write
 * (`VALIDATION`): a candidate left by the pins with no image to use; a name
 * too long for a candidate that could take the create; a provider image id
 * for candidates on several providers.
 *
 * A reserved IP (its row id) pins the create to the IP's account and
 * location (with `regionOf`, any location of its region); a registered
 * image (its row id) to the image's account, and where the provider makes
 * images regional, to the locations it is held in (`PINNED` otherwise). Declared firewalls and key sets are named here and
 * materialised by the create. `CAPABILITY` names what the provider lacks
 * (`firewalls.outbound` for a firewall with outbound rules, say, or with
 * `outbound: []` where the provider can't deny all outbound), before any
 * write or provider call.
 */
export const createServer = mutation({
  args: {
    config: vFleetConfig,
    region: v.optional(v.string()),
    account: v.optional(v.string()),
    location: v.optional(v.string()),
    serverType: v.optional(v.string()),
    image: v.optional(vImageArg),
    name: v.string(),
    tenant: v.optional(v.string()),
    bootParams: v.optional(vBootParams),
    reservedIp: v.optional(v.string()),
    firewalls: v.optional(v.array(v.string())),
    keySets: v.optional(v.array(v.string())),
    expiresAt: v.optional(v.number()),
    protected: v.optional(v.boolean()),
    cost: v.optional(vAppCost),
  },
  returns: v.string(),
  handler: async (ctx, { config, ...a }) => {
    assertFleetId(config.fleetId);
    if (a.name === "") {
      throw new FleetError("VALIDATION", "a server needs a name");
    }
    const costAtCreation = appCost(a.cost);
    const request: ServerRequest = {
      name: a.name,
      tenant: a.tenant,
      bootParams: a.bootParams,
      firewalls: declared("firewall", config.firewalls, a.firewalls),
      keySets: declared("key set", config.keySets, a.keySets),
      expiresAt: a.expiresAt,
      protected: a.protected,
      costAtCreation,
    };
    const pins = await pinsFor(ctx, {
      ...(a.reservedIp === undefined ? {} : { reservedIp: a.reservedIp }),
      ...(typeof a.image === "string" ? { image: a.image } : {}),
    });
    const token = newRowToken();

    if (a.region !== undefined) {
      if (
        a.account !== undefined ||
        a.location !== undefined ||
        a.serverType !== undefined
      ) {
        invalid(
          "a region create names no account, location or server type: its candidates do",
        );
      }
      const region = regionNamed(config, a.region);
      const asked = { ...request, requestedImage: a.image };
      checkImage(config, region, a.image, pins);
      const { usable, skipped, pinned } = await candidates(
        ctx,
        config,
        region,
        0,
        askOf(asked, a.reservedIp !== undefined),
        pins,
      );
      // Names are checked, before any write as on a direct create, against
      // every candidate that could take the create.
      for (const c of usable) {
        checkNames(
          adapterFor(c.account.provider).capabilities,
          config.fleetId,
          token,
          request,
        );
      }
      const choice = usable[0];
      if (choice === undefined) {
        throw noCandidate(region, skipped, pinned, pins);
      }
      await assertIpFree(ctx, pins);
      await record(ctx, config);
      return await insertServer(ctx, config, choice.account, {
        ...asked,
        ...atCandidate(region, choice),
        pins,
        token,
      });
    }

    if (
      a.account === undefined ||
      a.location === undefined ||
      a.serverType === undefined ||
      a.image === undefined
    ) {
      invalid(
        "a create names a region, or an account, a location, a server type and an image",
      );
    }
    const account = accountOf(config, a.account);
    const adapter = adapterFor(account.provider);
    const missing = lacking(adapter.capabilities, {
      firewalls: request.firewalls,
      keySets: request.keySets,
      reservedIp: a.reservedIp !== undefined,
      baseImage: typeof a.image !== "string",
    });
    if (missing !== null) {
      throw new FleetError(
        "CAPABILITY",
        `this provider can't serve this create: it ${missing.reason}`,
        missing.capability,
      );
    }
    assertAllowed(pins, { account: account.id, location: a.location });
    await assertCatalogLocation(ctx, account, a.location);
    await assertIpFree(ctx, pins);
    checkNames(adapter.capabilities, config.fleetId, token, request);
    await record(ctx, config);
    return await insertServer(ctx, config, account, {
      ...request,
      location: a.location,
      serverType: a.serverType,
      image: a.image,
      pins,
      token,
    });
  },
});

const IP_NEVER_FAILS_OVER =
  "a create pinned to a reserved IP never fails over to another candidate";

/**
 * Where a failed region attempt goes next: the next candidate (from the
 * failed one's place on) that can take the create, re-derived from the
 * stored config and the row; or, with none, why the chain ends.
 */
async function nextAttempt(
  ctx: MutationCtx,
  config: FleetConfig,
  row: Row,
): Promise<{ note: string; next?: () => Promise<unknown> }> {
  if (row.region === undefined || row.attempt === undefined) {
    return { note: "not a region create" };
  }
  if (row.status === "unknown") {
    // Unreachable today (a `creating` row turns `unknown` only long after
    // its action's time limit), but an ambiguous row is reconciliation's:
    // the chain stops, as it does for every ambiguous outcome.
    return {
      note: "its outcome was already unknown, so no other candidate is tried",
    };
  }
  if (!row.desired.present) {
    return { note: "a delete was asked for, so no other candidate is tried" };
  }
  try {
    // A reserved IP fails over only where its provider binds an address
    // anywhere in its region (GCP), and then only within that region (its
    // pin).
    if (
      row.reservedIp !== undefined &&
      adapterFor(row.provider).reservedIps?.regionOf === undefined
    ) {
      return { note: IP_NEVER_FAILS_OVER };
    }
    const region = regionNamed(config, row.region);
    const request = requestOf(
      row,
      declared("firewall", config.firewalls, row.firewallNames),
      declared("key set", config.keySets, row.keySetNames),
    );
    const image = request.requestedImage;
    const pins = await pinsFor(ctx, {
      ...(row.reservedIp === undefined ? {} : { reservedIp: row.reservedIp }),
      ...(typeof image === "string" ? { image } : {}),
    });
    // The hook knows no region for this IP's location: the pin is exact.
    if (
      row.reservedIp !== undefined &&
      !pins.pins.some((p) => p.region !== undefined)
    ) {
      return { note: IP_NEVER_FAILS_OVER };
    }
    const { usable, skipped } = await candidates(
      ctx,
      config,
      region,
      row.attempt.index + 1,
      askOf(request, row.reservedIp !== undefined),
      pins,
    );
    const passed =
      skipped.length > 0
        ? ` (skipped: ${skipped.map((s) => s.reason).join("; ")})`
        : "";
    const choice = usable[0];
    if (choice === undefined) {
      return { note: `no candidate is left in region ${region.name}${passed}` };
    }
    // Here, not in `next`: `failOver` runs `next` after its transition, so
    // a throw there would roll the whole mutation back. The failing row
    // still holds the IP (it is `failed` only once this returns).
    await assertIpFree(ctx, pins, row._id);
    const token = newRowToken();
    checkNames(
      adapterFor(choice.account.provider).capabilities,
      config.fleetId,
      token,
      request,
    );
    return {
      note: `failing over to ${candidateName(choice.candidate, choice.index)}${passed}`,
      next: () =>
        insertServer(ctx, config, choice.account, {
          ...request,
          ...atCandidate(region, choice),
          pins,
          token,
          attemptOf: row.attemptOf ?? row._id,
        }),
    };
  } catch (e) {
    // The chain ends; the row's own failure still lands.
    const message = e instanceof Error ? e.message : String(e);
    return { note: `failover stopped: ${message}` };
  }
}

/**
 * A region attempt refused on a class it fails over on, or one whose
 * account had no credentials (no provider call was made): the row is
 * `failed` (it stays so), and in the same mutation the next candidate's
 * row is written and its create queued, carrying only its row id and
 * config hash. With no candidate left, a delete asked for meanwhile, or a
 * row already `unknown`, the chain ends here; the row's `failure` says
 * which.
 */
export const failOver = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (
      row?.status !== "requested" &&
      row?.status !== "creating" &&
      row?.status !== "unknown"
    ) {
      return null;
    }
    const config = await configByHash(ctx, configHash);
    const then =
      config === null
        ? { note: "its config is gone" }
        : await nextAttempt(ctx, config, row);
    // The event stays about this attempt's row; `failingOver` says the
    // create goes on (under the next attempt's id, whose events carry
    // `attemptOf`). Without it, this `failed` is final.
    await transition(
      ctx,
      row,
      {
        status: "failed",
        failure: `${reason}; ${then.note}`,
        readFailure: undefined,
        failedBy: "refused",
        nextCheckAt: undefined,
      },
      config,
      then.next === undefined ? {} : { failingOver: true },
    );
    await then.next?.();
    return null;
  },
});

/** A row and the config its job carries, for the pool's actions. */
export const load = internalQuery({
  args: vJob,
  handler: async (ctx, { rowId, configHash }) => {
    const row = await ctx.db.get(rowId);
    const config = await configByHash(ctx, configHash);
    if (row === null || config === null) return null;
    return { row, config };
  },
});

/** One row, by id (an IP, a firewall, an image), for the pool's actions. */
export const loadRow = internalQuery({
  args: { id: v.id("resources") },
  handler: (ctx, { id }) => ctx.db.get(id),
});

/**
 * `requested` → `creating` just before the provider call, storing a
 * server's booted token hash (never the token) and the rows its declared
 * firewalls and keys live in; `false` (no call) if the row has moved on (a
 * delete asked for meanwhile made it `deleted`).
 */
export const markCreating = internalMutation({
  args: {
    ...vJob,
    tokenHash: v.optional(v.string()),
    firewalls: v.optional(v.array(v.id("resources"))),
    keyRows: v.optional(v.array(v.id("resources"))),
    /** A base image's resolved provider id. */
    image: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (
    ctx,
    { rowId, configHash, tokenHash, firewalls, keyRows, image },
  ) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "requested") return false;
    const now = Date.now();
    await transition(
      ctx,
      row,
      defined({
        status: "creating" as const,
        boot: tokenHash === undefined ? undefined : { ...row.boot, tokenHash },
        nextCheckAt: now + CREATING_STUCK_MS,
        madeAt: now,
        startedAt: row.startedAt ?? now,
        firewalls: firewalls?.length ? firewalls : undefined,
        keyRows: keyRows?.length ? keyRows : undefined,
        image,
      }),
      await configByHash(ctx, configHash),
    );
    return true;
  },
});

/** The cost to record at creation: the catalog's, else the app's, else unknown. */
async function costAtCreation(
  ctx: Pick<QueryCtx, "db">,
  row: Row,
): Promise<Cost> {
  const type =
    row.serverType === undefined
      ? null
      : await ctx.db
          .query("catalogTypes")
          .withIndex("by_account_type", (q) =>
            q.eq("account", row.account).eq("type", row.serverType as string),
          )
          .first();
  const at = type?.locations.find((l) => l.code === row.location);
  if (type && at && (at.hourly !== undefined || at.monthly !== undefined)) {
    return defined({
      hourly: at.hourly,
      monthly: at.monthly,
      currency: type.currency,
      source: "catalog" as const,
    });
  }
  if (row.costAtCreation?.source === "app") return row.costAtCreation;
  return { source: "unknown" };
}

/** A reserved IP row's observed attachment. */
async function observeIp(
  ctx: MutationCtx,
  ipRow: Id<"resources"> | undefined,
  state: "attached" | "unattached",
): Promise<void> {
  if (ipRow === undefined) return;
  const ip = await ctx.db.get(ipRow);
  if (ip?.status !== "created") return;
  await ctx.db.patch(ipRow, { observed: { state, at: Date.now() } });
}

/**
 * `creating` or `unknown` → `created`, with what the provider reported. A
 * server that called its booted URL first (`booted` with no provider id
 * yet) gets what the provider reported and stays `booted`. A row whose
 * delete was asked for meanwhile goes straight on to `deleting`. Then, by
 * kind:
 * - a server: its cost at creation; its boot deadline, from now
 *   (`armDeadline`), unless it has booted; its reserved IP is noted
 *   attached (`atCreate`), or the attach step is queued (`afterReady`, and
 *   `afterCreate` firewalls);
 * - a pending image: read again from `nextCheckAt`;
 * - a firewall found by reconciliation (its create's outcome was unknown,
 *   so its rules may be missing): its rules are applied again.
 */
export const markCreated = internalMutation({
  args: {
    ...vJob,
    providerId: v.string(),
    ip: v.optional(v.string()),
    state: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, providerId, ip, state }) => {
    const row = await ctx.db.get(rowId);
    if (row !== null) {
      await recordCreated(ctx, row, configHash, { providerId, ip, state });
    }
    return null;
  },
});

/**
 * `markCreated`'s work, for a row read in the same transaction (the sweep
 * records what it found by token this way): nothing unless the row is
 * `creating`, `unknown`, or `booted` with no provider id.
 */
export async function recordCreated(
  ctx: MutationCtx,
  row: Row,
  configHash: string,
  found: { providerId: string; ip?: string; state: string },
): Promise<void> {
  const { providerId, ip, state } = found;
  const rowId = row._id;
  const bootedFirst = row.status === "booted" && row.providerId === undefined;
  if (row.status !== "creating" && row.status !== "unknown" && !bootedFirst) {
    return;
  }
  const config = await configByHash(ctx, configHash);
  const now = Date.now();
  const resolved = row.status === "unknown";
  const patch: Patch = {
    ...(bootedFirst ? {} : { status: "created" as const }),
    providerId,
    ip,
    observed: { state, at: now },
    madeAt: now,
    nextCheckAt:
      row.kind === "image" && state === "pending"
        ? now + IMAGE_POLL_MS
        : undefined,
    failure: undefined,
    readFailure: undefined,
  };
  if (row.kind === "server") {
    patch.costAtCreation = await costAtCreation(ctx, row);
    if (!bootedFirst && row.desired.present) {
      Object.assign(
        patch,
        await armDeadline(ctx, row, config, configHash, now),
      );
    }
  }
  if (row.kind === "firewall" && resolved) patch.declHash = undefined;
  await transition(ctx, row, patch, config);
  const after = { ...row, ...patch } as Row;
  if (!row.desired.present) {
    if (config !== null) await startDelete(ctx, after, config);
    return;
  }
  if (row.kind === "firewall" && resolved) {
    await enqueueUpdate(ctx, after, configHash, true);
  }
  if (row.kind === "server") {
    // A firewall it lists that went missing while its create was in
    // flight (a create naming it by tag isn't refused): made again, and
    // re-attached here too.
    for (const id of row.firewalls ?? []) {
      const fw = await ctx.db.get(id);
      if (
        fw?.kind === "firewall" &&
        fw.status === "deleted" &&
        fw.observed?.missing === true
      ) {
        await enqueueRemake(ctx, fw.provider, {
          rowId: fw._id,
          configHash,
          server: rowId,
        });
      }
    }
    const ips = adapterFor(row.provider).capabilities.reservedIps;
    if (row.reservedIp !== undefined && ips && ips.attach === "atCreate") {
      await observeIp(ctx, row.reservedIp, "attached");
    }
    // Firewalls first; their step queues the IP's.
    if (firewallsAfterCreate(row)) {
      await enqueueAttach(ctx, row.provider, {
        rowId,
        configHash,
        step: "firewalls",
      });
    } else if (ipAfterReady(row)) {
      await enqueueAttach(ctx, row.provider, {
        rowId,
        configHash,
        step: "reservedIp",
      });
    }
  }
}

/** A server's `afterReady` reserved IP is attached. */
export const markAttached = internalMutation({
  args: { ...vJob, reservedIp: v.id("resources") },
  returns: v.null(),
  handler: async (ctx, { rowId, reservedIp }) => {
    const row = await ctx.db.get(rowId);
    // A server deleted meanwhile no longer holds it.
    if (row?.status !== "created" && row?.status !== "booted") {
      await observeIp(ctx, reservedIp, "unattached");
      return null;
    }
    await observeIp(ctx, reservedIp, "attached");
    // A failure of the firewalls attached after create (the IP's step
    // follows theirs, even when theirs failed) stays.
    if (row.failure?.startsWith("attach: ") && !firewallsAfterCreate(row)) {
      await ctx.db.patch(rowId, { failure: undefined, readFailure: undefined });
    }
    return null;
  },
});

/**
 * What a server couldn't take after its create was refused: the server
 * stays `created`, with the reason on its `failure`. The step says which
 * event: a reserved IP's refusal raises `attachFailed`, a firewall's
 * `firewallAttachFailed`. Without a step (a job queued before 0.6.0), a
 * reserved IP's row id names the IP's step.
 */
export const attachFailed = internalMutation({
  args: {
    ...vJob,
    reason: v.string(),
    step: v.optional(vAttachStep),
    reservedIp: v.optional(v.id("resources")),
    firewall: v.optional(v.id("resources")),
    replaces: v.optional(v.id("resources")),
  },
  returns: v.null(),
  handler: async (
    ctx,
    { rowId, configHash, reason, step, reservedIp, firewall, replaces },
  ) => {
    const row = await ctx.db.get(rowId);
    if (row === null) return null;
    if (step === "firewall" && !reattachPending(row, firewall, replaces)) {
      return null;
    }
    await ctx.db.patch(rowId, {
      failure: `attach: ${reason}`,
      readFailure: undefined,
    });
    console.warn(`[convex-fleet] attaching to ${rowId} failed: ${reason}`);
    await emitAttachFailed(
      ctx,
      configHash,
      rowId,
      step ?? (reservedIp === undefined ? undefined : "reservedIp"),
      reservedIp,
      reason,
    );
    await ipAfterFailedFirewalls(ctx, row, configHash, step);
    return null;
  },
});

/**
 * After a server's `firewalls` step failed (refused, out of retries or
 * canceled), its `afterReady` reserved IP step is still queued, as the
 * step queues it when it succeeds: the IP doesn't wait on the firewalls.
 * Only while the server is live; never after a re-made firewall's step
 * (`firewall`), which comes after the IP's own.
 */
async function ipAfterFailedFirewalls(
  ctx: MutationCtx,
  row: Row,
  configHash: string,
  step: AttachStep | undefined,
): Promise<void> {
  if (
    step === "firewalls" &&
    (row.status === "created" || row.status === "booted") &&
    ipAfterReady(row)
  ) {
    await enqueueAttach(ctx, row.provider, {
      rowId: row._id,
      configHash,
      step: "reservedIp",
    });
  }
}

/**
 * Whether a `firewall` step's failure still means something for a server:
 * it is live, it still lists the missing row (`replaces`, when known), and
 * doesn't list the firewall made again already (another job's attach of
 * it landed).
 */
function reattachPending(
  row: Row,
  firewall: Id<"resources"> | undefined,
  replaces: Id<"resources"> | undefined,
) {
  const listed = row.firewalls ?? [];
  return (
    (row.status === "created" || row.status === "booted") &&
    (replaces === undefined || listed.includes(replaces)) &&
    (firewall === undefined || !listed.includes(firewall))
  );
}

/**
 * The event for an attach step that failed on server `id`: a firewall's
 * raises `firewallAttachFailed`, a reserved IP's `attachFailed` (when the
 * server still has one).
 */
async function emitAttachFailed(
  ctx: MutationCtx,
  configHash: string,
  id: Id<"resources">,
  step: AttachStep | undefined,
  reservedIp: Id<"resources"> | undefined,
  reason: string,
): Promise<void> {
  if (step === "firewalls" || step === "firewall") {
    await emit(ctx, await configByHash(ctx, configHash), {
      type: "firewallAttachFailed",
      id,
      reason,
    });
  } else if (step === "reservedIp" && reservedIp !== undefined) {
    await emit(ctx, await configByHash(ctx, configHash), {
      type: "attachFailed",
      id,
      reservedIp,
      reason,
    });
  }
}

/**
 * The pool's verdict on an attach: retries that ran out (or a cancel) are
 * recorded on the server, never lost, and raise the step's event
 * (`emitAttachFailed`).
 */
export const attachDone = internalMutation({
  args: vOnCompleteArgs(v.object(vAttachJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.rowId);
    if (row === null) return null;
    if (
      context.step === "firewall" &&
      !reattachPending(row, context.firewall, context.replaces)
    ) {
      return null;
    }
    const reason =
      result.kind === "failed"
        ? `the attach ran out of retries: ${result.error}`.slice(0, 1000)
        : "the attach was canceled";
    await ctx.db.patch(row._id, {
      failure: `attach: ${reason}`,
      readFailure: undefined,
    });
    console.warn(`[convex-fleet] attaching to ${row._id} failed: ${reason}`);
    await emitAttachFailed(
      ctx,
      context.configHash,
      row._id,
      context.step,
      row.reservedIp,
      reason,
    );
    await ipAfterFailedFirewalls(ctx, row, context.configHash, context.step);
    return null;
  },
});

/**
 * A server create the provider refused as rate-limited (nothing was made):
 * the same row goes back to `requested`, keeping its token, its booted
 * token's hash dropped (the next attempt draws a new booted token), and
 * what the attempt set as the call went out (`madeAt`, and `startedAt` if
 * it set it) cleared; its create is queued again after `runAfter`. A row
 * whose delete was asked for meanwhile fails instead, as it did before.
 */
export const requeueThrottled = internalMutation({
  args: {
    ...vJob,
    waits: v.optional(v.number()),
    throttled: v.number(),
    runAfter: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, waits, throttled, runAfter }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "creating") return null;
    const config = await configByHash(ctx, configHash);
    if (!row.desired.present) {
      await transition(
        ctx,
        row,
        {
          status: "failed",
          failure:
            "rateLimited: the create was refused as rate-limited, and a delete was asked for meanwhile",
          failedBy: "refused",
          nextCheckAt: undefined,
        },
        config,
      );
      return null;
    }
    const { tokenHash: _, ...boot } = row.boot ?? {};
    await transition(
      ctx,
      row,
      {
        status: "requested",
        boot: Object.keys(boot).length > 0 ? boot : undefined,
        nextCheckAt: undefined,
        madeAt: undefined,
        startedAt: row.startedAt === row.madeAt ? undefined : row.startedAt,
      },
      config,
    );
    await enqueueCreate(
      ctx,
      row.provider,
      defined({ rowId, configHash, waits: waits || undefined, throttled }),
      runAfter,
    );
    return null;
  },
});

/** A definite failure: the provider refused, or nothing was called. */
export const markFailed = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (
      row?.status !== "requested" &&
      row?.status !== "creating" &&
      row?.status !== "unknown"
    ) {
      return null;
    }
    await transition(
      ctx,
      row,
      {
        status: "failed",
        failure: reason,
        readFailure: undefined,
        failedBy: "refused",
        nextCheckAt: undefined,
      },
      await configByHash(ctx, configHash),
    );
    return null;
  },
});

/**
 * A create whose outcome is not known: `unknown`, looked up by its token
 * from `nextCheckAt`. A kind that carries no token can never be found, so
 * it is `failed` as `unverifiable` instead (the sweep reports such kinds).
 */
export async function becomeAmbiguous(
  ctx: MutationCtx,
  row: Row,
  config: FleetConfig | null,
  reason: string,
): Promise<void> {
  if (adapterFor(row.provider).capabilities.carriers[row.kind] === "none") {
    await transition(
      ctx,
      row,
      {
        status: "failed",
        failure: `${UNVERIFIABLE} the create's outcome is unknown and a ${row.kind} here carries no token to find it by (${reason})`,
        nextCheckAt: undefined,
      },
      config,
    );
    return;
  }
  await transition(
    ctx,
    row,
    {
      status: "unknown",
      failure: `the create's outcome is unknown (${reason})`,
      nextCheckAt: Date.now() + UNKNOWN_RECHECK_MS,
    },
    config,
  );
}

export const markAmbiguous = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status === "booted" && row.providerId === undefined) {
      // It called its booted URL, so the provider made it: find it.
      await lookUpBooted(ctx, row, configHash);
      return null;
    }
    if (row?.status !== "requested" && row?.status !== "creating") return null;
    await becomeAmbiguous(
      ctx,
      row,
      await configByHash(ctx, configHash),
      reason,
    );
    return null;
  },
});

/**
 * The pool's verdict on a create. A job that failed or was canceled ran no
 * catch block (a timeout, a restart): a row it left `requested` or
 * `creating` may or may not have a server, so it becomes `unknown`.
 */
export const createDone = internalMutation({
  args: vOnCompleteArgs(v.object(vJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.rowId);
    if (row?.status !== "requested" && row?.status !== "creating") return null;
    await becomeAmbiguous(
      ctx,
      row,
      await configByHash(ctx, context.configHash),
      `the create job ${result.kind === "failed" ? "failed" : "was canceled"} before it finished`,
    );
    return null;
  },
});

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

/**
 * Starts deleting a row's resource under `config` (the deployment's own,
 * whose fleet id the delete checks):
 * - `created`/`booted` → `deleting`, and the delete is queued;
 * - `requested` or `failed` → `deleted` at once: nothing was made;
 * - `creating`/`unknown` (or `booted` before its provider id is known)
 *   → stays, with `desired.present` false: it is deleted once its provider
 *   id is;
 * - `deleting`/`deleted`: nothing to do.
 */
export async function startDelete(
  ctx: MutationCtx,
  row: Row,
  config: FleetConfig,
): Promise<void> {
  const now = Date.now();
  const desired = { ...row.desired, present: false };
  if (row.status === "booted" && row.providerId === undefined) {
    await ctx.db.patch(row._id, { desired });
    return;
  }
  switch (row.status) {
    case "created":
    case "booted":
      await transition(
        ctx,
        row,
        {
          status: "deleting",
          statusBeforeDelete: row.status,
          desired,
          nextCheckAt: now + DELETE_GUARD_MS,
          failure: undefined,
          readFailure: undefined,
        },
        config,
      );
      await enqueueDelete(ctx, row.provider, {
        rowId: row._id,
        configHash: config.hash,
      });
      return;
    case "requested":
    case "failed":
      await transition(
        ctx,
        row,
        {
          status: "deleted",
          desired,
          deletedAt: now,
          nextCheckAt: undefined,
          expiresAt: undefined,
        },
        config,
      );
      return;
    case "creating":
    case "unknown":
      await ctx.db.patch(row._id, { desired });
      return;
    case "deleting":
    case "deleted":
      return;
  }
}

/**
 * Deletes a resource: refuses a protected row (`PROTECTED`) and a config
 * with no fleet id (`NO_FLEET_ID`); otherwise `startDelete`.
 */
const deleteResource = mutation({
  args: { config: vFleetConfig, id: v.string() },
  returns: v.null(),
  handler: async (ctx, { config, id }) => {
    assertFleetId(config.fleetId);
    const row = await rowOf(ctx, id);
    if (row.protected) {
      throw new FleetError(
        "PROTECTED",
        `resource ${id} is protected; unprotect it first`,
      );
    }
    if (row.kind === "reservedIp") {
      // Releasing it would take the address from the server (AWS
      // disassociates on release): delete the server first.
      const holder = await holderOf(ctx, row._id);
      if (holder !== null) {
        invalid(
          `reserved IP ${id} is held by server ${holder._id}; delete the server first`,
        );
      }
    }
    await record(ctx, config);
    await startDelete(ctx, row, config);
    return null;
  },
});

export { deleteResource as delete };

/**
 * `deleting` → `deleted`. A server's reserved IP is never deleted with it:
 * its row stays live (so the sweep leaves it), observed `unattached`.
 */
export const markDeleted = internalMutation({
  args: vJob,
  returns: v.null(),
  handler: async (ctx, { rowId, configHash }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "deleting") return null;
    if (row.kind === "server") {
      await observeIp(ctx, row.reservedIp, "unattached");
    }
    await transition(
      ctx,
      row,
      {
        status: "deleted",
        deletedAt: Date.now(),
        statusBeforeDelete: undefined,
        nextCheckAt: undefined,
        expiresAt: undefined,
        failure: undefined,
        readFailure: undefined,
      },
      await configByHash(ctx, configHash),
    );
    return null;
  },
});

/**
 * A declared firewall or key row whose object the provider confirmed gone
 * (a read answered `null`): `deleted` with no provider call, raising its
 * `status` event, with the reason on its `failure` and `observed` marked
 * missing, so the next `ensure` makes the object afresh. Only while the
 * row is still one `ensure` reuses (`reusedDeclared`) under the config's
 * fleet id, with the provider id the read was for, and made at least
 * `CONSISTENCY_WINDOW_MS` ago (a provider may not show an object made
 * seconds earlier); otherwise nothing. Two triggers racing for one row
 * move it once.
 */
export const forgetMissing = internalMutation({
  args: { ...vJob, providerId: v.string(), reason: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { rowId, configHash, providerId, reason }) => {
    const row = await ctx.db.get(rowId);
    const config = await configByHash(ctx, configHash);
    if (
      row === null ||
      config === null ||
      !(await reusedDeclared(row, config)) ||
      row.providerId !== providerId ||
      fresh(row)
    ) {
      return false;
    }
    const now = Date.now();
    await transition(
      ctx,
      row,
      {
        status: "deleted",
        deletedAt: now,
        desired: { ...row.desired, present: false },
        nextCheckAt: undefined,
        expiresAt: undefined,
        observed: row.observed?.missing
          ? row.observed
          : missingNow(row.observed, now),
        failure: reason,
        readFailure: undefined,
      },
      config,
    );
    // Servers that list a firewall get it made again and re-attached.
    if (row.kind === "firewall") {
      await enqueueRemake(ctx, row.provider, { rowId, configHash });
    }
    return true;
  },
});

/**
 * One page of an account's servers in `status` whose `firewalls` list
 * `firewall`: ids only (nothing indexes `firewalls`, so it pages the
 * account's servers and filters).
 */
export const serversListing = internalQuery({
  args: {
    account: v.string(),
    firewall: v.id("resources"),
    status: v.union(v.literal("created"), v.literal("booted")),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, { account, firewall, status, cursor }) => {
    const page = await ctx.db
      .query("resources")
      .withIndex("by_account_kind_status", (q) =>
        q.eq("account", account).eq("kind", "server").eq("status", status),
      )
      .paginate({ numItems: SERVERS_PAGE, cursor });
    return {
      ids: page.page
        .filter((r) => (r.firewalls ?? []).includes(firewall))
        .map((r) => r._id),
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

/** Servers read per page when finding the ones that list a firewall. */
const SERVERS_PAGE = 200;

/**
 * A firewall made again is attached to a server: its row replaces the
 * missing one in the server's `firewalls`, while the server is still
 * `created` or `booted`.
 */
export const firewallReattached = internalMutation({
  args: {
    rowId: v.id("resources"),
    firewall: v.id("resources"),
    replaces: v.id("resources"),
  },
  returns: v.null(),
  handler: async (ctx, { rowId, firewall, replaces }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "created" && row?.status !== "booted") return null;
    const listed = row.firewalls ?? [];
    if (!listed.includes(replaces)) return null;
    const firewalls: Id<"resources">[] = [];
    for (const id of listed) {
      const next = id === replaces ? firewall : id;
      if (!firewalls.includes(next)) firewalls.push(next);
    }
    // A failed re-make's failure goes; any other attach's stays.
    await ctx.db.patch(rowId, {
      firewalls,
      ...(row.failure?.startsWith(`attach: ${REMAKE_FAILED}`)
        ? { failure: undefined, readFailure: undefined }
        : {}),
    });
    return null;
  },
});

/** A delete refused (another fleet's resource, say): back to the status before it, and `deleteRefused`. */
export const refuseDelete = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "deleting") return null;
    const config = await configByHash(ctx, configHash);
    await transition(
      ctx,
      row,
      {
        status: row.statusBeforeDelete ?? "created",
        desired: { ...row.desired, present: true },
        statusBeforeDelete: undefined,
        nextCheckAt: undefined,
        failure: reason,
        readFailure: undefined,
      },
      config,
    );
    await emit(ctx, config, { type: "deleteRefused", id: row._id, reason });
    return null;
  },
});

async function stuck(
  ctx: MutationCtx,
  row: Row,
  config: FleetConfig | null,
  reason: string,
): Promise<void> {
  await ctx.db.patch(row._id, {
    failure: reason,
    readFailure: undefined,
    nextCheckAt: Date.now() + STUCK_RECHECK_MS,
  });
  console.warn(`[convex-fleet] the delete of ${row._id} is stuck: ${reason}`);
  await emit(ctx, config, { type: "deleteStuck", id: row._id, reason });
}

/**
 * A delete that can't go on now (the provider refused it for good, or the
 * credentials failed): the row stays `deleting`, `deleteStuck` is raised,
 * and `reconcile.tick` tries again after `STUCK_RECHECK_MS`.
 */
export const deleteStuck = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, configHash, reason }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "deleting") return null;
    await stuck(ctx, row, await configByHash(ctx, configHash), reason);
    return null;
  },
});

/** The pool's verdict on a delete: retries that ran out (or a cancel) are `deleteStuck`, never a silent stop. */
export const deleteDone = internalMutation({
  args: vOnCompleteArgs(v.object(vJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.rowId);
    if (row?.status !== "deleting") return null;
    const reason =
      result.kind === "failed"
        ? `the delete ran out of retries: ${result.error}`.slice(0, 1000)
        : "the delete was canceled";
    await stuck(ctx, row, await configByHash(ctx, context.configHash), reason);
    return null;
  },
});

// ---------------------------------------------------------------------------
// Reserved IPs and images
// ---------------------------------------------------------------------------

/** What every new non-server row starts with. */
function newRow(
  config: FleetConfig,
  account: { id: string; provider: Row["provider"] },
  name: string,
  kind: Row["kind"],
  token: string,
) {
  return {
    kind,
    account: account.id,
    provider: account.provider,
    configHash: config.hash,
    fleetId: config.fleetId,
    token,
    name,
    status: "requested" as const,
    desired: { present: true },
    adopted: false,
    createdAt: Date.now(),
  };
}

/** Where names carry the fleet id, a name must leave room for it. */
function checkName(
  provider: Row["provider"],
  kind: Row["kind"],
  name: string,
  fleetId: string,
  token: string,
): void {
  if (name === "") invalid(`a ${kind} needs a name`);
  if (adapterFor(provider).capabilities.carriers[kind] === "name") {
    nameWithCarrier(name, fleetId, token);
  }
}

/**
 * Registers a reserved IP in an account and location and queues its
 * create; returns its row id. It lives on its own: deleting the server it
 * is attached to never deletes it. `CAPABILITY "reservedIps"` where the
 * provider has none.
 */
export const createReservedIp = mutation({
  args: {
    config: vFleetConfig,
    account: v.string(),
    location: v.string(),
    name: v.optional(v.string()),
    tenant: v.optional(v.string()),
    protected: v.optional(v.boolean()),
  },
  returns: v.string(),
  handler: async (ctx, { config, ...a }) => {
    assertFleetId(config.fleetId);
    const account = accountOf(config, a.account);
    if (!adapterFor(account.provider).capabilities.reservedIps) {
      throw new FleetError(
        "CAPABILITY",
        "this provider has no reserved IPs",
        "reservedIps",
      );
    }
    await assertCatalogLocation(ctx, account, a.location);
    const name = a.name ?? "reserved-ip";
    const token = newRowToken();
    checkName(account.provider, "reservedIp", name, config.fleetId, token);
    await record(ctx, config);
    const rowId = await ctx.db.insert(
      "resources",
      defined({
        ...newRow(config, account, name, "reservedIp", token),
        location: a.location,
        tenant: a.tenant,
        protected: a.protected ?? false,
      }),
    );
    await enqueueCreateResource(ctx, account.provider, {
      rowId,
      configHash: config.hash,
    });
    return rowId;
  },
});

/** A row by id, of `kind` and `created` (or `booted`); `VALIDATION` otherwise. */
async function createdRow(
  ctx: Pick<QueryCtx, "db">,
  id: string,
  kind: Row["kind"],
): Promise<Row> {
  const row = await rowOf(ctx, id);
  if (row.kind !== kind) invalid(`resource ${id} is not a ${kind}`);
  if (
    (row.status !== "created" && row.status !== "booted") ||
    row.providerId === undefined
  ) {
    invalid(`resource ${id} is ${row.status}, not created`);
  }
  return row;
}

/**
 * Snapshots a created server into an image, registered as its own row in
 * the server's account (and location, where the provider's images are
 * regional), the first of its `group`; returns the image's row id.
 * `noReboot` asks the provider not to reboot the server, where taking a
 * snapshot would. `CAPABILITY "images"` where the provider has none.
 */
export const snapshot = mutation({
  args: {
    config: vFleetConfig,
    server: v.string(),
    name: v.string(),
    noReboot: v.optional(v.boolean()),
    tenant: v.optional(v.string()),
    protected: v.optional(v.boolean()),
  },
  returns: v.string(),
  handler: async (ctx, { config, ...a }) => {
    assertFleetId(config.fleetId);
    const server = await createdRow(ctx, a.server, "server");
    const account = accountOf(config, server.account);
    const images = adapterFor(account.provider).capabilities.images;
    if (!images) {
      throw new FleetError(
        "CAPABILITY",
        "this provider has no images",
        "images",
      );
    }
    const token = newRowToken();
    checkName(account.provider, "image", a.name, config.fleetId, token);
    await record(ctx, config);
    const location = images.regional ? server.location : undefined;
    const rowId = await ctx.db.insert(
      "resources",
      defined({
        ...newRow(config, account, a.name, "image", token),
        location,
        imageLocations:
          location !== undefined && images.copy === "sameObject"
            ? [location]
            : undefined,
        source: server._id,
        tenant: a.tenant ?? server.tenant,
        protected: a.protected ?? false,
      }),
    );
    // The first image of its group: copies join it.
    await ctx.db.patch(rowId, { group: rowId });
    await enqueueCreateResource(ctx, account.provider, {
      rowId,
      configHash: config.hash,
      ...(a.noReboot ? { noReboot: true } : {}),
    });
    return rowId;
  },
});

/**
 * Copies a created image to another location, where the provider can
 * (`CAPABILITY "images.copy"` otherwise); returns the row that holds the
 * image there. A `newObject` copy is a new image with its own id: a new
 * row, joined to the original by `group`. A `sameObject` copy (a transfer)
 * keeps the image's id, so it writes no second row: the location joins the same
 * row's `imageLocations` once the provider holds it there. A location
 * already held (or being copied to) returns its row at once.
 */
export const copy = mutation({
  args: { config: vFleetConfig, image: v.string(), location: v.string() },
  returns: v.string(),
  handler: async (ctx, { config, image, location }) => {
    assertFleetId(config.fleetId);
    const row = await createdRow(ctx, image, "image");
    const account = accountOf(config, row.account);
    const images = adapterFor(account.provider).capabilities.images;
    if (images === false || !images.copy) {
      throw new FleetError(
        "CAPABILITY",
        "this provider's images are not copied",
        "images.copy",
      );
    }
    await assertCatalogLocation(ctx, account, location);
    await record(ctx, config);
    if (images.copy === "sameObject") {
      const held = row.imageLocations ?? [];
      const pending = row.pendingLocations ?? [];
      if (held.includes(location) || pending.includes(location)) {
        return row._id;
      }
      // `tick` reads the image from `nextCheckAt` while the location is
      // pending, so a copy that never reports is still revisited (and
      // given up after `MAX_TRANSFER_POLLS` reads).
      const at = Date.now() + IMAGE_POLL_MS;
      await ctx.db.patch(row._id, {
        pendingLocations: [...pending, location],
        polls: undefined,
        nextCheckAt: Math.min(row.nextCheckAt ?? at, at),
      });
      await enqueueCopy(ctx, row.provider, {
        rowId: row._id,
        configHash: config.hash,
        to: location,
      });
      return row._id;
    }
    if (row.location === location) return row._id;
    const group = row.group ?? row._id;
    const copies = await ctx.db
      .query("resources")
      .withIndex("by_group", (q) =>
        q
          .eq("kind", "image")
          .eq("group", group)
          .eq("account", row.account)
          .eq("location", location),
      )
      .take(MAX_BATCH);
    const live = copies.find(
      (r) => r.status !== "deleted" && r.status !== "failed",
    );
    if (live) return live._id;
    const token = newRowToken();
    const rowId = await ctx.db.insert(
      "resources",
      defined({
        ...newRow(config, account, row.name, "image", token),
        location,
        group,
        source: row._id,
        tenant: row.tenant,
        protected: false,
      }),
    );
    await enqueueCreateResource(ctx, account.provider, {
      rowId,
      configHash: config.hash,
    });
    return rowId;
  },
});

/**
 * A `sameObject` copy's outcome: held there now (it joins
 * `imageLocations`), still transferring (read again from `nextCheckAt`), or
 * refused (dropped from `pendingLocations`, the reason on `failure`).
 */
export const imageCopied = internalMutation({
  args: {
    ...vJob,
    to: v.string(),
    held: v.boolean(),
    failure: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { rowId, to, held, failure }) => {
    const row = await ctx.db.get(rowId);
    if (row === null) return null;
    const pending = (row.pendingLocations ?? []).filter((l) => l !== to);
    if (failure !== undefined) {
      await ctx.db.patch(rowId, {
        pendingLocations: pending.length > 0 ? pending : undefined,
        failure: `copy to ${to}: ${failure}`,
        readFailure: undefined,
      });
      return null;
    }
    if (!held) {
      const at = Date.now() + IMAGE_POLL_MS;
      if ((row.nextCheckAt ?? Number.POSITIVE_INFINITY) > at) {
        await ctx.db.patch(rowId, { nextCheckAt: at });
      }
      return null;
    }
    const locations = row.imageLocations ?? [];
    await ctx.db.patch(rowId, {
      imageLocations: locations.includes(to) ? locations : [...locations, to],
      pendingLocations: pending.length > 0 ? pending : undefined,
    });
    return null;
  },
});

/**
 * A `sameObject` copy job's end: when its retries ran out (or it was
 * canceled), the location leaves `pendingLocations` and the reason goes on
 * `failure`, so a new copy there is taken again. A location a refresh
 * already found holding the image records no failure.
 */
export const copyDone = internalMutation({
  args: vOnCompleteArgs(v.object(vCopyJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.rowId);
    if (row === null) return null;
    const { to } = context;
    const pending = row.pendingLocations ?? [];
    if (!pending.includes(to)) return null;
    const rest = pending.filter((l) => l !== to);
    const held = (row.imageLocations ?? []).includes(to);
    const reason =
      result.kind === "failed"
        ? `the copy ran out of retries: ${result.error}`.slice(0, 1000)
        : "the copy was canceled";
    await ctx.db.patch(row._id, {
      pendingLocations: rest.length > 0 ? rest : undefined,
      ...(held
        ? {}
        : { failure: `copy to ${to}: ${reason}`, readFailure: undefined }),
    });
    if (!held) {
      console.warn(`[convex-fleet] copying ${row._id} to ${to}: ${reason}`);
    }
    return null;
  },
});

/**
 * What a read of an image row found: its state (`null`: gone), and the
 * pending locations that now hold it. Read again while it is pending or
 * still transferring; transfers still not held after `MAX_TRANSFER_POLLS`
 * reads are given up (dropped, the reason on `failure`).
 */
export const imageRefreshed = internalMutation({
  args: {
    ...vJob,
    state: v.union(v.string(), v.null()),
    held: v.array(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { rowId, state, held }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "created") return null;
    const now = Date.now();
    let pending = (row.pendingLocations ?? []).filter((l) => !held.includes(l));
    let polls = pending.length > 0 ? (row.polls ?? 0) + 1 : undefined;
    // Found: a failure a refresh's read wrote goes, as on any found read.
    let failure =
      state !== null &&
      row.failure !== undefined &&
      row.failure === row.readFailure
        ? undefined
        : row.failure;
    if (polls !== undefined && polls >= MAX_TRANSFER_POLLS) {
      failure = `copy to ${pending.join(", ")}: not held after ${polls} reads; given up`;
      console.warn(`[convex-fleet] image ${rowId}: ${failure}`);
      pending = [];
      polls = undefined;
    }
    const locations = row.imageLocations ?? [];
    await ctx.db.patch(rowId, {
      observed:
        state === null ? missingNow(row.observed, now) : { state, at: now },
      ...(held.length > 0
        ? {
            imageLocations: [
              ...locations,
              ...held.filter((l) => !locations.includes(l)),
            ],
          }
        : {}),
      pendingLocations: pending.length > 0 ? pending : undefined,
      polls,
      failure,
      ...(failure === row.failure ? {} : { readFailure: undefined }),
      nextCheckAt:
        state === "pending" || pending.length > 0
          ? now + IMAGE_POLL_MS
          : undefined,
    });
    return null;
  },
});

// ---------------------------------------------------------------------------
// Power, observations and failures
// ---------------------------------------------------------------------------

/** Powers a server on or off, or reboots it; `CAPABILITY` where the provider can't. */
export const power = mutation({
  args: { config: vFleetConfig, id: v.string(), action: vPowerAction },
  returns: v.null(),
  handler: async (ctx, { config, id, action }) => {
    assertFleetId(config.fleetId);
    const row = await rowOf(ctx, id);
    if (row.kind !== "server") {
      throw new FleetError("VALIDATION", `resource ${id} is not a server`);
    }
    const adapter = adapterFor(row.provider);
    if (!adapter.capabilities.power || !adapter.servers.power) {
      throw new FleetError(
        "CAPABILITY",
        "this provider's servers have no power control",
        "power",
      );
    }
    if (
      (row.status !== "created" && row.status !== "booted") ||
      row.providerId === undefined
    ) {
      throw new FleetError(
        "VALIDATION",
        `resource ${id} is ${row.status}${row.providerId === undefined ? " and not yet found at the provider" : ""}; only a created server can be powered`,
      );
    }
    await record(ctx, config);
    await ctx.db.patch(row._id, {
      desired: { ...row.desired, power: action === "off" ? "off" : "on" },
    });
    await enqueuePower(ctx, row.provider, {
      rowId: row._id,
      configHash: config.hash,
      action,
    });
    return null;
  },
});

/** Whether a `refresh`'s read may write `failure`: over none, or its own. */
function readMayWrite(row: Row): boolean {
  return row.failure === undefined || row.failure === row.readFailure;
}

/** A row a `refresh`'s read may note a refusal on: one still read, not one going or gone. */
function liveForRead(row: Row): boolean {
  return (
    row.status === "created" ||
    row.status === "booted" ||
    row.status === "unknown"
  );
}

/**
 * How long a `refresh`'s stamp (`refreshQueuedAt`) holds a repeat off when
 * its read never ends (a lost job): well past the read's own retries and
 * lease waits.
 */
export const REFRESH_STALE_MS = 5 * 60_000;

/**
 * Queues a provider read of one resource, by the id `createServer` (or any
 * create) returned, for an app's "refresh" button or a resync after a
 * sleep; returns at once. An `unknown` row (or a `booted` one whose
 * provider id isn't known yet) is looked up by its token, as `tick` does;
 * a created image is read as a pending one is polled; any other `created`
 * or `booted` row is read by its provider id (`calls.read`), which records
 * what the provider reports (`observedRead`): `queued`. Another fleet's
 * row (`otherFleet`), one with nothing to read (`nothingToRead`:
 * `requested`, `creating`, `deleting`, `deleted`, `failed`) and a repeat
 * while a refresh of the row is queued (`alreadyQueued`) queue nothing,
 * checked in that order, so a row that ended while its read was out has
 * nothing to read. `NOT_FOUND` for an id that is no row; `CAPABILITY`, before
 * anything is written, where the row's adapter has no group for its kind
 * (never on a built-in adapter).
 */
export const refresh = mutation({
  args: { config: vFleetConfig, id: v.string() },
  returns: vRefreshOutcome,
  handler: async (ctx, { config, id }): Promise<RefreshOutcome> => {
    assertFleetId(config.fleetId);
    const row = await rowOf(ctx, id);
    kindOps(adapterFor(row.provider), row.kind);
    await record(ctx, config);
    if (row.fleetId !== config.fleetId) return "otherFleet";
    const resolve =
      row.status === "unknown" ||
      (row.status === "booted" && row.providerId === undefined);
    const read =
      (row.status === "created" || row.status === "booted") &&
      row.providerId !== undefined;
    if (!resolve && !read) return "nothingToRead";
    const now = Date.now();
    if (
      row.refreshQueuedAt !== undefined &&
      now < row.refreshQueuedAt + REFRESH_STALE_MS
    ) {
      return "alreadyQueued";
    }
    const job = { rowId: row._id, configHash: config.hash };
    const stamp = { queuedAt: now };
    if (resolve) {
      await enqueueResolve(ctx, row.provider, job, undefined, stamp);
    } else if (row.kind === "image") {
      await enqueueRefresh(ctx, row.provider, job, undefined, stamp);
    } else {
      await enqueueRead(ctx, row.provider, { ...job, ...stamp });
    }
    await ctx.db.patch(row._id, { refreshQueuedAt: now });
    return "queued";
  },
});

/**
 * A `refresh`'s read ended: its stamp goes, and a read whose retries ran
 * out is noted on a row still live, unless a later refresh replaced the
 * stamp (that one's read speaks for the row now).
 */
export const refreshDone = internalMutation({
  args: vOnCompleteArgs(
    v.object({ rowId: v.id("resources"), queuedAt: v.number() }),
  ),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    const row = await ctx.db.get(context.rowId);
    if (row === null) return null;
    if (row.refreshQueuedAt !== context.queuedAt) return null;
    // Noted as a read's refusal is (`noteFailure`): on a live row, with
    // nothing observed since the read was queued, over none or its own.
    const notes =
      result.kind === "failed" &&
      liveForRead(row) &&
      (row.observed?.at ?? 0) <= context.queuedAt &&
      readMayWrite(row);
    await ctx.db.patch(row._id, {
      refreshQueuedAt: undefined,
      ...(notes
        ? (() => {
            const failure =
              `the refresh ran out of retries: ${result.error}`.slice(0, 1000);
            return { failure, readFailure: failure };
          })()
        : {}),
    });
    return null;
  },
});

/**
 * A `refresh`'s read queues itself again (`runAfter` on), in one
 * transaction with moving the row's stamp to the new job's, so the stamp
 * never names a job that wasn't queued. Only while the stamp is still the
 * job's own: otherwise a later refresh's read stands for the row (or this
 * job already queued itself, and is being retried), so nothing is queued.
 */
export const requeueRead = internalMutation({
  args: {
    ...vJob,
    queuedAt: v.number(),
    runAfter: v.number(),
    /** The job a refresh queued: a by-id read (the default), an image poll or a token lookup. */
    via: v.optional(v.union(v.literal("image"), v.literal("resolve"))),
  },
  returns: v.null(),
  handler: async (ctx, { queuedAt, runAfter, via, ...job }) => {
    const row = await ctx.db.get(job.rowId);
    if (row === null || row.refreshQueuedAt !== queuedAt) return null;
    const next = Date.now() + runAfter;
    await ctx.db.patch(row._id, { refreshQueuedAt: next });
    const stamp = { queuedAt: next };
    if (via === "image") {
      await enqueueRefresh(ctx, row.provider, job, runAfter, stamp);
    } else if (via === "resolve") {
      await enqueueResolve(ctx, row.provider, job, runAfter, stamp);
    } else {
      await enqueueRead(ctx, row.provider, { ...job, ...stamp }, runAfter);
    }
    return null;
  },
});

/**
 * What a `refresh`'s read of a live row found, written only if the row is
 * still `created` (or `booted`) with that provider id, its stamp is still
 * this read's (no newer refresh replaced it) and nothing was observed on
 * it since the read began (`readAt`: a power call's result, a newer
 * read), with no status change and no event. Found and this
 * fleet's (`notOwned`): its `observed` state (dropping `missing`), a
 * server's or reserved IP's `ip` as the provider reports it (cleared when
 * it reports none), and a `failure` an earlier read wrote (`readFailure`)
 * cleared; any other stays. Found but not provably this fleet's: only a
 * `FOREIGN` failure, written over no failure or a read's own (another
 * path's, written before or while the read was out, stays). Not found:
 * `observed` marked missing, unless the resource was made within
 * `CONSISTENCY_WINDOW_MS` (the provider may not show it yet).
 */
export const observedRead = internalMutation({
  args: {
    ...vJob,
    providerId: v.string(),
    readAt: v.number(),
    /** The read's stamp: a newer refresh's replaces it, and this read is then outdated. */
    queuedAt: v.number(),
    found: v.union(
      v.null(),
      v.object({ foreign: v.string() }),
      v.object({ state: v.string(), ip: v.optional(v.string()) }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { rowId, providerId, readAt, queuedAt, found }) => {
    const row = await ctx.db.get(rowId);
    if (
      row === null ||
      row.refreshQueuedAt !== queuedAt ||
      (row.status !== "created" && row.status !== "booted") ||
      row.providerId !== providerId ||
      (row.observed?.at ?? 0) > readAt
    ) {
      return null;
    }
    const now = Date.now();
    if (found === null) {
      if (fresh(row)) return null;
      await ctx.db.patch(rowId, { observed: missingNow(row.observed, now) });
      return null;
    }
    // A read writes `failure` only over none or its own, and clears only
    // its own: another path's (a firewall update's refusal still backing
    // off, an attach's, a power call's, written before or while the read
    // was out) stays.
    if ("foreign" in found) {
      if (readMayWrite(row)) {
        await ctx.db.patch(rowId, {
          failure: found.foreign,
          readFailure: found.foreign,
        });
      }
      return null;
    }
    const clears = row.failure !== undefined && row.failure === row.readFailure;
    await ctx.db.patch(rowId, {
      observed: { state: found.state, at: now },
      ...(clears ? { failure: undefined } : {}),
      // A read's mark goes either way: a stale one (another path cleared
      // or replaced its failure) must not make a later failure look a read's.
      readFailure: undefined,
      ...(row.kind === "server" || row.kind === "reservedIp"
        ? { ip: found.ip }
        : {}),
    });
    return null;
  },
});

/**
 * A job that queued itself again (its account's slots all held, or the
 * provider asked it to wait) moves the row's `nextCheckAt` past when it
 * runs (by the status's usual recheck), so `reconcile.tick` starts no
 * second chain for the same row.
 */
export const deferCheck = internalMutation({
  args: { ...vJob, status: vResourceStatus, runAfter: v.number() },
  returns: v.null(),
  handler: async (ctx, { rowId, status, runAfter }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== status) return null;
    const until =
      Date.now() +
      runAfter +
      (status === "deleting" ? DELETE_GUARD_MS : UNKNOWN_RECHECK_MS);
    if ((row.nextCheckAt ?? 0) < until) {
      await ctx.db.patch(rowId, { nextCheckAt: until });
    }
    return null;
  },
});

/** The pool's verdict on a power call: retries that ran out are recorded on the row, never lost. */
export const powerDone = internalMutation({
  args: vOnCompleteArgs(v.object(vJob)),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.rowId);
    if (row === null) return null;
    await ctx.db.patch(row._id, {
      failure:
        result.kind === "failed"
          ? `the power call ran out of retries: ${result.error}`.slice(0, 1000)
          : "the power call was canceled",
      readFailure: undefined,
    });
    return null;
  },
});

/**
 * What the provider reported of a row's resource, now (a power call's
 * result): its observed state, and any earlier failure cleared.
 */
export const setObserved = internalMutation({
  args: { ...vJob, state: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, state }) => {
    const row = await ctx.db.get(rowId);
    if (row === null) return null;
    await ctx.db.patch(rowId, {
      observed: { state, at: Date.now() },
      failure: undefined,
      readFailure: undefined,
    });
    return null;
  },
});

/**
 * Why a call on a row failed, without changing its status. A `refresh`'s
 * read marks it its own (`readFailure`), so a later found read clears it,
 * and writes it only over no failure or its own.
 */
export const noteFailure = internalMutation({
  args: {
    ...vJob,
    reason: v.string(),
    /** A `refresh`'s read: its stamp, which a newer refresh's replaces. */
    readQueuedAt: v.optional(v.number()),
    /** When that read began: anything observed later is newer than it. */
    readAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { rowId, reason, readQueuedAt, readAt }) => {
    const row = await ctx.db.get(rowId);
    if (row === null) return null;
    if (readQueuedAt !== undefined) {
      // A read's refusal is noted only on a live row whose stamp is still
      // the read's, with nothing observed since it began, over no failure
      // or its own.
      if (
        row.refreshQueuedAt !== readQueuedAt ||
        !liveForRead(row) ||
        (row.observed?.at ?? 0) > (readAt ?? readQueuedAt) ||
        !readMayWrite(row)
      ) {
        return null;
      }
      await ctx.db.patch(rowId, { failure: reason, readFailure: reason });
    } else {
      await ctx.db.patch(rowId, { failure: reason, readFailure: undefined });
    }
    return null;
  },
});

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * A resource by id. For the id a region create returned, its latest
 * attempt (whose `attemptOf` is that id).
 */
export const get = query({
  args: { id: v.string() },
  returns: v.union(vResourceInfo, v.null()),
  handler: async (ctx, { id }) => {
    const rowId = ctx.db.normalizeId("resources", id);
    const row = rowId === null ? null : await ctx.db.get(rowId);
    return row === null ? null : toInfo(await latestAttempt(ctx, row));
  },
});

/**
 * Rows through one index each, in its order descending (newest first
 * among rows whose keys are equal):
 * - `region` (and `status`): a region's servers (`by_region`); `kind`, if
 *   given, must be `"server"`;
 * - `group` and `kind` (and `account`): a declared firewall's or key set's
 *   rows, or an image and its copies (`by_group`);
 * - `account` and `kind` (and `status`): `by_account_kind_status`;
 * - `tenant` and `kind` and `status`: `by_tenant_kind_status`;
 * - `tenant` (and `kind`): `by_tenant`;
 * - `kind`: `by_kind_created`; nothing: every row.
 *
 * A filter the chosen index can't honour is refused (`VALIDATION`), never
 * ignored.
 */
export const list = query({
  args: {
    tenant: v.optional(v.string()),
    account: v.optional(v.string()),
    kind: v.optional(vResourceKind),
    status: v.optional(vResourceStatus),
    group: v.optional(v.string()),
    region: v.optional(v.string()),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(vResourceInfo),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, a) => {
    const { account, kind, tenant, status, group, region } = a;
    const refuse = (message: string): never => {
      throw new FleetError("VALIDATION", `list: ${message}`);
    };
    const only = (by: string, allowed: string[]) => {
      const given = Object.entries({
        tenant,
        account,
        kind,
        status,
        group,
        region,
      })
        .filter(([key, value]) => value !== undefined && !allowed.includes(key))
        .map(([key]) => key);
      if (given.length > 0) {
        refuse(`listing by ${by} takes no ${given.join(" or ")}`);
      }
    };
    const table = ctx.db.query("resources");
    const ordered = () => {
      if (region !== undefined) {
        only("region", ["region", "kind", "status"]);
        if (kind !== undefined && kind !== "server") {
          refuse("only servers have a region");
        }
        return table.withIndex("by_region", (q) => {
          const r = q.eq("kind", "server").eq("region", region);
          return status === undefined ? r : r.eq("status", status);
        });
      }
      if (group !== undefined) {
        only("group", ["group", "kind", "account"]);
        const k = kind ?? refuse("listing by group needs kind");
        return table.withIndex("by_group", (q) => {
          const g = q.eq("kind", k).eq("group", group);
          return account === undefined ? g : g.eq("account", account);
        });
      }
      if (account !== undefined) {
        only("account", ["account", "kind", "status"]);
        const k = kind ?? refuse("listing by account needs kind");
        return table.withIndex("by_account_kind_status", (q) => {
          const r = q.eq("account", account).eq("kind", k);
          return status === undefined ? r : r.eq("status", status);
        });
      }
      if (tenant !== undefined && status !== undefined) {
        const k = kind ?? refuse("listing by tenant and status needs kind");
        return table.withIndex("by_tenant_kind_status", (q) =>
          q.eq("tenant", tenant).eq("kind", k).eq("status", status),
        );
      }
      if (status !== undefined) {
        return refuse(
          "listing by status needs region, or kind with account or tenant",
        );
      }
      if (tenant !== undefined) {
        return table.withIndex("by_tenant", (q) =>
          kind === undefined
            ? q.eq("tenant", tenant)
            : q.eq("tenant", tenant).eq("kind", kind),
        );
      }
      if (kind !== undefined) {
        return table.withIndex("by_kind_created", (q) => q.eq("kind", kind));
      }
      return table;
    };
    const page = await ordered().order("desc").paginate(a.paginationOpts);
    return {
      page: page.page.map(toInfo),
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});
