import { vOnCompleteArgs } from "@convex-dev/workpool";
import { type Infer, v } from "convex/values";
import { adapterFor } from "../providers/registry.js";
import type {
  AdapterContext,
  Capabilities,
  CatalogLocation,
  CatalogQuota,
  CatalogType,
  FleetAdapter,
} from "../providers/types.js";
import { RETRY_BEHAVIOR } from "../shared/classify.js";
import { defined } from "../shared/defined.js";
import { MAY_BE_INCOMPLETE } from "../shared/paging.js";
import {
  type AccountDecl,
  type AccountStatus,
  type Availability,
  type CatalogView,
  type FleetConfig,
  type FleetEvent,
  MAX_BATCH,
  MAX_CATALOG_READ,
  type ProviderName,
  type QuotaHeadroom,
} from "../shared/types.js";
import {
  catalogLocationFields,
  vAccountStatus,
  vAvailability,
  vCatalogQuery,
  vCatalogType,
  vCatalogView,
  vFleetConfig,
  vFleetEvent,
  vProviderName,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  query,
} from "./_generated/server.js";
import { poolFor, runOwned, type SlotHolder } from "./calls.js";
import { configByHash, recordConfig } from "./config.js";
import { describeError } from "./credentials.js";
import { emit } from "./events.js";
import { listsPerLocation } from "./listing.js";

/**
 * The catalog: each declared account's locations and server types, synced
 * from its provider into `catalogLocations` and `catalogTypes` (inside the
 * account's catalog filter), and its limits into `catalogQuotas`. A sync
 * compares each type with its previous row: a price change, a new
 * deprecation, or a type no longer offered raises `catalogChanged`, once.
 * The reads report what the provider said and decide nothing.
 */

/** How long a base image resolved by a sync is used without asking again. */
export const BASE_IMAGE_TTL_MS = 60 * 60_000;
/** Types sent to one `writeTypes` (it writes as many as fit its budget). */
const TYPE_BATCH = 100;
/** Writes one event costs against `MAX_BATCH` (its Workpool enqueue). */
const EVENT_WRITES = 3;
/** Events one mutation emits when a single type's are more than a batch. */
const EVENTS_PER_MUTATION = Math.floor((MAX_BATCH - 2) / EVENT_WRITES);
/** Types removed per mutation (each may raise one event). */
const REMOVE_BATCH = 100;
/** Locations, and quotas, one account keeps. */
const MAX_LOCATIONS = 250;
const MAX_QUOTAS = 200;

/**
 * A key a Convex record holds (`baseImages` is one): printable ASCII, 1 to
 * 1024 characters, not starting with `$` or `_`.
 */
const RECORD_KEY = /^[\x20-\x23\x25-\x5e\x60-\x7e][\x20-\x7e]{0,1023}$/;

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

const vScope = v.object({
  types: v.optional(v.array(v.string())),
  locations: v.optional(v.array(v.string())),
});
type Scope = Infer<typeof vScope>;

/**
 * What an account's sync holds: its declared catalog filter; without
 * declared types, a provider whose API is regional takes only the types
 * its candidates in the declared regions name, since listing and pricing
 * every type in every region is too large; every other provider takes
 * every type.
 *
 * "Regional" is read from the declarations, never the name: a provider
 * that scopes firewalls or keys to a location (`listsPerLocation`, shared
 * with the sweep and adoption) has an API whose every call names a
 * region, so its catalog is per region too, one listing (and one price
 * lookup) per region. That is what makes an unfiltered catalog too large,
 * and no other declaration says it.
 */
export function scopeOf(
  config: Pick<FleetConfig, "regions">,
  account: AccountDecl,
  caps: Capabilities,
): Scope {
  const declared = account.catalog ?? {};
  const types =
    declared.types ??
    (listsPerLocation(caps) ? candidateTypes(config, account.id) : undefined);
  return defined({ types, locations: declared.locations });
}

function candidateTypes(
  config: Pick<FleetConfig, "regions">,
  account: string,
): string[] {
  const out = new Set<string>();
  for (const region of config.regions ?? []) {
    for (const c of region.candidates) {
      if (c.account === account) out.add(c.serverType);
    }
  }
  return [...out].sort();
}

/** The locations an account's region candidates name, sorted. */
function candidateLocations(
  config: Pick<FleetConfig, "regions">,
  account: string,
): string[] {
  const out = new Set<string>();
  for (const region of config.regions ?? []) {
    for (const c of region.candidates) {
      if (c.account === account) out.add(c.location);
    }
  }
  return [...out].sort();
}

const typeInScope = (scope: Scope, type: string) =>
  scope.types === undefined ||
  scope.types.some((p) =>
    p.endsWith("*") ? type.startsWith(p.slice(0, -1)) : type === p,
  );

const locationInScope = (scope: Scope, code: string) =>
  scope.locations === undefined || scope.locations.includes(code);

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

const vStepJob = { account: v.string(), configHash: v.string() };
type StepJob = { account: string; configHash: string };
const vStepContext = v.object({
  ...vStepJob,
  part: v.union(v.literal("catalog"), v.literal("quotas")),
});

type EnqueueCtx = MutationCtx | ActionCtx;

async function enqueueStep(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: StepJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.catalog.step, job, {
    retry: RETRY_BEHAVIOR.read,
    onComplete: internal.catalog.stepDone,
    context: { ...job, part: "catalog" as const },
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

async function enqueueQuotas(
  ctx: EnqueueCtx,
  provider: ProviderName,
  job: StepJob,
  runAfter?: number,
): Promise<void> {
  await poolFor(provider).enqueueAction(ctx, internal.catalog.quotaStep, job, {
    retry: RETRY_BEHAVIOR.read,
    onComplete: internal.catalog.stepDone,
    context: { ...job, part: "quotas" as const },
    ...(runAfter === undefined ? {} : { runAfter }),
  });
}

/** Where an account declares limits: its adapter has them (`quotas`). */
const hasQuotas = (adapter: FleetAdapter) =>
  adapter.capabilities.quotas && adapter.catalog.quotas !== undefined;

/**
 * Queues one catalog step per declared account (locations, then the types
 * inside its filter, and its candidates' base images), and one quota step
 * per account whose provider has limits, each through its provider's pool.
 */
export const sync = mutation({
  args: { config: vFleetConfig },
  returns: v.null(),
  handler: async (ctx, { config }) => {
    await recordConfig(ctx, config);
    for (const account of config.accounts) {
      const job = { account: account.id, configHash: config.hash };
      await enqueueStep(ctx, account.provider, job);
      if (hasQuotas(adapterFor(account.provider))) {
        await enqueueQuotas(ctx, account.provider, job);
      }
    }
    return null;
  },
});

/** A step's config and account, the base images its candidates name, and the cache. */
export const load = internalQuery({
  args: vStepJob,
  handler: async (ctx, { account, configHash }) => {
    const config = await configByHash(ctx, configHash);
    const decl = config?.accounts.find((a) => a.id === account);
    if (!config || !decl) return null;
    // Base-image references, never a registered image's row id.
    const named: { location: string; ref: string }[] = [];
    const seen = new Set<string>();
    for (const region of config.regions ?? []) {
      for (const c of region.candidates) {
        if (c.account !== account || c.image === undefined) continue;
        if (ctx.db.normalizeId("resources", c.image) !== null) continue;
        const key = `${c.location}\n${c.image}`;
        if (seen.has(key)) continue;
        seen.add(key);
        named.push({ location: c.location, ref: c.image });
      }
    }
    const cache: Record<string, BaseImages> = {};
    for (const location of new Set(named.map((n) => n.location))) {
      const row = await ctx.db
        .query("catalogLocations")
        .withIndex("by_account_code", (q) =>
          q.eq("account", account).eq("code", location),
        )
        .first();
      if (row?.baseImages) cache[location] = row.baseImages;
    }
    return { config, account: decl, named, cache };
  },
});

type BaseImages = Record<string, { id: string; resolvedAt: number }>;

const slotOf = (account: AccountDecl): SlotHolder => ({
  _id: `catalog:${account.id}`,
  account: account.id,
  provider: account.provider,
});

const stopped = (account: string, what: string) => async (reason: string) => {
  console.warn(
    `[convex-fleet] the ${what} sync of ${account} stopped: ${reason}`,
  );
};

/**
 * One account's catalog, with its `catalog` credentials, holding one of
 * its slots: its locations (inside the filter, and every location its
 * region candidates name), the base images those candidates name, then
 * its types, written in bounded batches against the previous rows, then
 * the types no longer offered. A retry reads the provider again; what was
 * already written compares equal, so no change is raised twice. An account
 * whose handle answers `null` is skipped: nothing written or removed, no
 * warning, and the account recorded as not configured.
 */
export const step = internalAction({
  args: vStepJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const loaded = await ctx.runQuery(internal.catalog.load, job);
    if (loaded === null) {
      console.warn(
        `[convex-fleet] the catalog sync of ${job.account} has no config or account to sync`,
      );
      return null;
    }
    const { config, account } = loaded;
    const adapter = adapterFor(account.provider);
    const caps = adapter.capabilities;
    const scope = scopeOf(config, account, caps);
    await runOwned(
      ctx,
      config,
      slotOf(account),
      {
        purpose: "catalog",
        op: "read",
        requeue: (runAfter) =>
          enqueueStep(ctx, account.provider, job, runAfter),
        onFailure: stopped(account.id, "catalog"),
        // No credentials: skipped quietly, the catalog kept, the status
        // recorded.
        onNotConfigured: () =>
          ctx.runMutation(internal.catalog.notConfigured, {
            account: account.id,
          }),
      },
      async (actx, secrets) => {
        // This sync's stamp, recorded as the account's newest: an older
        // sync still running from here on writes and raises nothing.
        const stamp: number = await ctx.runMutation(internal.catalog.begin, {
          account: account.id,
        });
        // An adapter cut short throws (retried); one that warns its list
        // may be incomplete is written, but nothing is taken as removed.
        let whole = true;
        const watched: AdapterContext = {
          ...actx,
          warn: (message) => {
            if (message.includes(MAY_BE_INCOMPLETE)) whole = false;
            actx.warn(message);
          },
        };
        const wanted = new Set(candidateLocations(config, account.id));
        let locations = (await adapter.catalog.locations(watched)).filter(
          (l) => locationInScope(scope, l.code) || wanted.has(l.code),
        );
        if (locations.length > MAX_LOCATIONS) {
          actx.warn(
            `the catalog of ${account.id} lists ${locations.length} locations; only the first ${MAX_LOCATIONS} are kept`,
          );
          locations = locations.slice(0, MAX_LOCATIONS);
        }
        const images = await resolveBases(
          adapter,
          actx,
          secrets,
          loaded,
          new Set(locations.map((l) => l.code)),
          stamp,
        );
        await ctx.runMutation(internal.catalog.writeLocations, {
          account: account.id,
          stamp,
          complete: whole,
          locations: locations.map((l) =>
            defined({ ...locationRow(l), baseImages: images[l.code] }),
          ),
        });

        let types: CatalogType[] = [];
        if (scope.types?.length === 0) {
          actx.warn(
            `the catalog of ${account.id} names no server types: declare its catalog types, or name it in a region`,
          );
        } else {
          types = (await adapter.catalog.types(watched, scope)).map((t) =>
            typeRow(t, caps),
          );
        }
        const complete = whole;
        for (let rest = types; rest.length > 0; ) {
          const written: number = await ctx.runMutation(
            internal.catalog.writeTypes,
            {
              ...job,
              stamp,
              scope,
              complete,
              types: rest.slice(0, TYPE_BATCH),
            },
          );
          rest = rest.slice(Math.max(1, written));
        }
        if (!complete) {
          actx.warn(
            `the catalog of ${account.id} may be incomplete: nothing is taken as removed until a whole listing`,
          );
          return;
        }
        await ctx.runMutation(internal.catalog.removeGone, {
          ...job,
          stamp,
          scope,
        });
      },
    );
    return null;
  },
});

/**
 * The base images the account's candidates name, per location: a cached
 * one still fresh (`BASE_IMAGE_TTL_MS`) is kept, any other resolved now.
 * One the provider can't resolve is left out, with a warning; the rest of
 * the sync goes on.
 */
async function resolveBases(
  adapter: FleetAdapter,
  actx: AdapterContext,
  secrets: string[],
  loaded: {
    named: { location: string; ref: string }[];
    cache: Record<string, BaseImages>;
  },
  listed: Set<string>,
  now: number,
): Promise<Record<string, BaseImages>> {
  const out: Record<string, BaseImages> = {};
  if (!adapter.images) return out;
  for (const { location, ref } of loaded.named) {
    if (!listed.has(location)) {
      actx.warn(
        `base image "${ref}": the provider lists no location ${location}`,
      );
      continue;
    }
    if (!RECORD_KEY.test(ref)) continue;
    const known = loaded.cache[location]?.[ref];
    let entry: BaseImages[string] | undefined = known;
    if (known === undefined || now - known.resolvedAt >= BASE_IMAGE_TTL_MS) {
      try {
        entry = {
          id: await adapter.images.resolveBase(actx, ref, location),
          resolvedAt: now,
        };
      } catch (e) {
        actx.warn(
          `base image "${ref}" in ${location} was not resolved: ${describeError(e, secrets)}`,
        );
        entry = undefined;
      }
    }
    if (entry !== undefined) out[location] = { ...out[location], [ref]: entry };
  }
  return out;
}

/** A location as stored: its declared fields only. */
function locationRow(l: CatalogLocation): CatalogLocation {
  return defined({
    code: l.code,
    city: l.city,
    country: l.country,
    continent: l.continent,
    lat: l.lat,
    lon: l.lon,
    bootScript: l.bootScript,
  });
}

/**
 * A type as stored: its declared fields only, and no stock signal from a
 * provider that declares none (unknown, never available).
 */
function typeRow(t: CatalogType, caps: Capabilities): CatalogType {
  return defined({
    type: t.type,
    cpus: t.cpus,
    memoryMb: t.memoryMb,
    diskGb: t.diskGb,
    arch: t.arch,
    family: t.family,
    deprecation: t.deprecation && {
      announced: t.deprecation.announced,
      unavailableAfter: t.deprecation.unavailableAfter,
    },
    locations: t.locations.map((l) =>
      defined({
        code: l.code,
        available: caps.stock ? l.available : null,
        hourly: l.hourly,
        monthly: l.monthly,
        gross:
          l.gross &&
          defined({ hourly: l.gross.hourly, monthly: l.gross.monthly }),
        deprecation: l.deprecation && {
          announced: l.deprecation.announced,
          unavailableAfter: l.deprecation.unavailableAfter,
        },
      }),
    ),
    currency: t.currency,
    pricesComplete: t.pricesComplete,
  });
}

const vLocationRow = v.object({
  ...catalogLocationFields,
  baseImages: v.optional(
    v.record(v.string(), v.object({ id: v.string(), resolvedAt: v.number() })),
  ),
});

/**
 * Starts an account's sync, once its credentials were found: its stamp,
 * later than every one before it, recorded as the account's newest, and
 * the account recorded as configured then. One line is logged when it was
 * recorded as having none, and not when it was never recorded (no status
 * yet).
 */
export const begin = internalMutation({
  args: { account: v.string() },
  returns: v.number(),
  handler: async (ctx, { account }) => {
    const row = await ctx.db
      .query("catalogSyncs")
      .withIndex("by_account", (q) => q.eq("account", account))
      .first();
    const stamp = Math.max(Date.now(), (row?.latest ?? 0) + 1);
    const status = { latest: stamp, configured: true, checkedAt: stamp };
    if (row) await ctx.db.patch(row._id, status);
    else await ctx.db.insert("catalogSyncs", { account, ...status });
    if (row?.configured === false) {
      console.warn(
        `[convex-fleet] account ${account} has credentials on this deployment again`,
      );
    }
    return stamp;
  },
});

/**
 * A catalog sync found no credentials for the account (its handle answered
 * `null`): the account is recorded as not configured, as of now. Its
 * catalog is kept. One line is logged when that is new.
 */
export const notConfigured = internalMutation({
  args: { account: v.string() },
  returns: v.null(),
  handler: async (ctx, { account }) => {
    const row = await ctx.db
      .query("catalogSyncs")
      .withIndex("by_account", (q) => q.eq("account", account))
      .first();
    // `begin` may stamp ahead of the clock: `checkedAt` never goes back.
    const status = {
      configured: false,
      checkedAt: Math.max(Date.now(), row?.checkedAt ?? 0),
    };
    if (row) await ctx.db.patch(row._id, status);
    else await ctx.db.insert("catalogSyncs", { account, latest: 0, ...status });
    if (row?.configured !== false) {
      console.warn(
        `[convex-fleet] account ${account} has no credentials on this deployment (its credentials handle answers null)`,
      );
    }
    return null;
  },
});

/** Whether a newer sync of the account has started since `stamp`. */
async function superseded(
  ctx: MutationCtx,
  account: string,
  stamp: number,
): Promise<boolean> {
  const row = await ctx.db
    .query("catalogSyncs")
    .withIndex("by_account", (q) => q.eq("account", account))
    .first();
  return row !== null && row.latest > stamp;
}

/**
 * An account's locations: upserted, and, after a whole listing, those no
 * longer listed dropped. A superseded sync writes nothing.
 */
export const writeLocations = internalMutation({
  args: {
    account: v.string(),
    stamp: v.number(),
    complete: v.boolean(),
    locations: v.array(vLocationRow),
  },
  returns: v.null(),
  handler: async (ctx, { account, stamp, complete, locations }) => {
    if (await superseded(ctx, account, stamp)) return null;
    const existing = await ctx.db
      .query("catalogLocations")
      .withIndex("by_account_code", (q) => q.eq("account", account))
      .take(MAX_BATCH - MAX_LOCATIONS);
    const listed = new Set(locations.map((l) => l.code));
    for (const row of existing) {
      if (complete && !listed.has(row.code)) await ctx.db.delete(row._id);
    }
    for (const l of locations) {
      const row = existing.find((r) => r.code === l.code);
      const doc = { account, ...l, syncedAt: stamp };
      if (row) await ctx.db.replace(row._id, doc);
      else await ctx.db.insert("catalogLocations", doc);
    }
    return null;
  },
});

/**
 * Writes types in order until the next would take the mutation past
 * `MAX_BATCH` writes (its row, and each event's), comparing each with its
 * previous row first; returns how many it took. A single type with more
 * events than a mutation holds emits what fits and queues the rest
 * (`emitEvents`) in the same transaction. A superseded sync, or a row a
 * newer sync wrote, is skipped: nothing written, nothing raised.
 */
export const writeTypes = internalMutation({
  args: {
    ...vStepJob,
    stamp: v.number(),
    scope: vScope,
    complete: v.boolean(),
    types: v.array(vCatalogType),
  },
  returns: v.number(),
  handler: async (ctx, args) => {
    const { account, configHash, stamp, types } = args;
    if (await superseded(ctx, account, stamp)) return types.length;
    const config = await configByHash(ctx, configHash);
    let used = 0;
    let written = 0;
    for (const t of types) {
      const old = await ctx.db
        .query("catalogTypes")
        .withIndex("by_account_type", (q) =>
          q.eq("account", account).eq("type", t.type),
        )
        .first();
      if (old !== null && old.syncedAt > stamp) {
        written++;
        continue;
      }
      const events = old === null ? [] : changesOf(account, old, t, args);
      const cost = 1 + events.length * EVENT_WRITES;
      if (written > 0 && used + cost > MAX_BATCH) break;
      const now =
        cost > MAX_BATCH ? events.slice(0, EVENTS_PER_MUTATION) : events;
      for (const event of now) await emit(ctx, config, event);
      if (now.length < events.length) {
        await ctx.scheduler.runAfter(0, internal.catalog.emitEvents, {
          configHash,
          events: events.slice(now.length),
        });
      }
      const doc = { account, ...rowOf(old, t, args), syncedAt: stamp };
      if (old) await ctx.db.replace(old._id, doc);
      else await ctx.db.insert("catalogTypes", doc);
      used += Math.min(cost, MAX_BATCH);
      written++;
    }
    return written;
  },
});

/** Events a type raised beyond one mutation's share, emitted in turn. */
export const emitEvents = internalMutation({
  args: { configHash: v.string(), events: v.array(vFleetEvent) },
  returns: v.null(),
  handler: async (ctx, { configHash, events }) => {
    const config = await configByHash(ctx, configHash);
    const now = events.slice(0, EVENTS_PER_MUTATION);
    for (const event of now) await emit(ctx, config, event);
    if (now.length < events.length) {
      await ctx.scheduler.runAfter(0, internal.catalog.emitEvents, {
        configHash,
        events: events.slice(now.length),
      });
    }
    return null;
  },
});

type Listing = { scope: Scope; complete: boolean };
type LastPrices = NonNullable<Doc<"catalogTypes">["lastPrices"]>;

/**
 * A type's row from its listing: after a listing that may be incomplete,
 * the locations in scope it no longer lists are kept (a whole listing
 * decides they are gone); and a price the listing lacks is kept in
 * `lastPrices`, from the previous row.
 */
function rowOf(
  old: Doc<"catalogTypes"> | null,
  now: CatalogType,
  { scope, complete }: Listing,
): CatalogType & { lastPrices?: LastPrices } {
  const locations = [...now.locations];
  if (!complete && old !== null) {
    for (const before of old.locations) {
      if (!locationInScope(scope, before.code)) continue;
      if (locations.some((l) => l.code === before.code)) continue;
      locations.push(before);
    }
  }
  const lastPrices: LastPrices = {};
  for (const at of locations) {
    for (const field of ["hourly", "monthly"] as const) {
      if (at[field] !== undefined) continue;
      const known = old === null ? undefined : lastPrice(old, at.code, field);
      if (known === undefined) continue;
      lastPrices[at.code] = { ...lastPrices[at.code], [field]: known };
    }
  }
  return defined({
    ...now,
    locations,
    lastPrices: Object.keys(lastPrices).length > 0 ? lastPrices : undefined,
  });
}

/** The last price a row knows for a location: listed, or kept across a gap. */
function lastPrice(
  row: Doc<"catalogTypes">,
  code: string,
  field: "hourly" | "monthly",
): string | undefined {
  return (
    row.locations.find((l) => l.code === code)?.[field] ??
    row.lastPrices?.[code]?.[field]
  );
}

const iso = (ms: number) => new Date(ms).toISOString();

type Deprecation = CatalogType["deprecation"];

/** A deprecation that is new, or names a new date: its event's `old` and `new`. */
function newDeprecation(
  old: Deprecation,
  now: Deprecation,
): { old?: string; new: string } | null {
  if (now === undefined) return null;
  if (old?.unavailableAfter === now.unavailableAfter) return null;
  return defined({
    old: old === undefined ? undefined : iso(old.unavailableAfter),
    new: iso(now.unavailableAfter),
  });
}

/**
 * What changed between a type's previous row and its new listing: prices
 * (both known, and different), new deprecations (the type's, and each
 * location's), and locations in scope it is no longer offered in.
 */
function changesOf(
  account: string,
  old: Doc<"catalogTypes">,
  now: CatalogType,
  { scope, complete }: Listing,
): FleetEvent[] {
  const out: FleetEvent[] = [];
  const base = {
    type: "catalogChanged" as const,
    account,
    serverType: now.type,
  };
  const typeWide = newDeprecation(old.deprecation, now.deprecation);
  if (typeWide) out.push({ ...base, field: "deprecation", ...typeWide });
  for (const at of now.locations) {
    const before = old.locations.find((l) => l.code === at.code);
    if (before === undefined) continue;
    for (const field of ["hourly", "monthly"] as const) {
      // Across a listing that lacked it, the last price known.
      const was = lastPrice(old, at.code, field);
      const is = at[field];
      if (was !== undefined && is !== undefined && was !== is) {
        out.push({ ...base, location: at.code, field, old: was, new: is });
      }
    }
    const here = newDeprecation(before.deprecation, at.deprecation);
    // One announcement, once: a location deprecated on the same date the
    // whole type newly is (a provider deriving the one from the other)
    // raises only the type's event.
    const sameAsType =
      typeWide !== null &&
      at.deprecation?.unavailableAfter === now.deprecation?.unavailableAfter;
    if (here && !sameAsType) {
      out.push({ ...base, location: at.code, field: "deprecation", ...here });
    }
  }
  // Only a whole listing says a type is gone from a location.
  for (const before of complete ? old.locations : []) {
    if (!locationInScope(scope, before.code)) continue;
    if (now.locations.some((l) => l.code === before.code)) continue;
    out.push({ ...base, location: before.code, field: "removed" });
  }
  return out;
}

/**
 * After the types are written: rows this sync didn't write are gone. One
 * in scope (its type matches the filter, and it was offered in a location
 * the filter keeps) raises `removed`; one the filter no longer covers is
 * dropped quietly. Bounded per mutation; it schedules itself until done.
 */
export const removeGone = internalMutation({
  args: { ...vStepJob, stamp: v.number(), scope: vScope },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { account, configHash, stamp, scope } = args;
    if (await superseded(ctx, account, stamp)) return null;
    const config = await configByHash(ctx, configHash);
    const gone = await ctx.db
      .query("catalogTypes")
      .withIndex("by_account_synced", (q) =>
        q.eq("account", account).lt("syncedAt", stamp),
      )
      .take(REMOVE_BATCH);
    for (const row of gone) {
      if (
        typeInScope(scope, row.type) &&
        row.locations.some((l) => locationInScope(scope, l.code))
      ) {
        await emit(ctx, config, {
          type: "catalogChanged",
          account,
          serverType: row.type,
          field: "removed",
        });
      }
      await ctx.db.delete(row._id);
    }
    if (gone.length === REMOVE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.catalog.removeGone, args);
    }
    return null;
  },
});

/**
 * One account's limits, with its `quota` credentials: once account-wide,
 * or per location (each its region candidates and catalog filter name)
 * where the provider's API is regional. A provider that lists account-wide
 * but has limits per location too (`catalog.locationQuotas`, GCP's region
 * quotas) is read account-wide, then once per such location, each
 * answer stored at its location.
 */
export const quotaStep = internalAction({
  args: vStepJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const loaded = await ctx.runQuery(internal.catalog.load, job);
    if (loaded === null) return null;
    const { config, account } = loaded;
    const adapter = adapterFor(account.provider);
    const read = adapter.catalog.quotas;
    if (!adapter.capabilities.quotas || read === undefined) return null;
    const named = [
      ...new Set([
        ...candidateLocations(config, account.id),
        ...(account.catalog?.locations ?? []),
      ]),
    ].sort();
    const regional = listsPerLocation(adapter.capabilities);
    const locations: (string | undefined)[] = regional ? named : [undefined];
    // A regional provider with no location named: nothing to read.
    if (locations.length === 0) return null;
    const readAt = adapter.catalog.locationQuotas;
    const perLocation = !regional && readAt !== undefined ? named : [];
    await runOwned(
      ctx,
      config,
      slotOf(account),
      {
        purpose: "quota",
        op: "read",
        requeue: (runAfter) =>
          enqueueQuotas(ctx, account.provider, job, runAfter),
        onFailure: stopped(account.id, "quota"),
        // No credentials: skipped quietly, the limits kept (the catalog
        // step records the status).
        onNotConfigured: async () => {},
      },
      async (actx) => {
        const store = async (
          location: string | undefined,
          answer: CatalogQuota[],
        ) => {
          let got = answer;
          if (got.length > MAX_QUOTAS) {
            actx.warn(
              `${account.id} reports ${got.length} limits${location === undefined ? "" : ` at ${location}`}; only the first ${MAX_QUOTAS} are kept`,
            );
            got = got.slice(0, MAX_QUOTAS);
          }
          await ctx.runMutation(
            internal.catalog.writeQuotas,
            defined({
              account: account.id,
              location,
              quotas: got.map((q) =>
                defined({ name: q.name, limit: q.limit, used: q.used }),
              ),
            }),
          );
        };
        for (const location of locations) {
          await store(
            location,
            await read.call(adapter.catalog, actx, location),
          );
        }
        for (const location of perLocation) {
          await store(
            location,
            await (readAt as NonNullable<typeof readAt>).call(
              adapter.catalog,
              actx,
              location,
            ),
          );
        }
      },
    );
    return null;
  },
});

/** An account's limits in one place (or account-wide): replaced. */
export const writeQuotas = internalMutation({
  args: {
    account: v.string(),
    location: v.optional(v.string()),
    quotas: v.array(
      v.object({
        name: v.string(),
        limit: v.number(),
        used: v.optional(v.number()),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { account, location, quotas }) => {
    // No limits at all is unknown (a provider refusing the read, say), not
    // "none": the last ones synced stay, with their `syncedAt`.
    if (quotas.length === 0) return null;
    const now = Date.now();
    const existing = await ctx.db
      .query("catalogQuotas")
      .withIndex("by_account_location", (q) =>
        q.eq("account", account).eq("location", location),
      )
      .take(MAX_QUOTAS);
    for (const row of existing) {
      if (!quotas.some((q) => q.name === row.name))
        await ctx.db.delete(row._id);
    }
    for (const q of quotas) {
      const row = existing.find((r) => r.name === q.name);
      const doc = defined({ account, location, ...q, syncedAt: now });
      if (row) await ctx.db.replace(row._id, doc);
      else await ctx.db.insert("catalogQuotas", doc);
    }
    return null;
  },
});

/** A step whose retries ran out (or that was canceled): said, not swallowed. */
export const stepDone = internalMutation({
  args: vOnCompleteArgs(vStepContext),
  returns: v.null(),
  handler: async (_ctx, { context, result }) => {
    if (result.kind === "success") return null;
    console.warn(
      `[convex-fleet] the ${context.part} sync of ${context.account} ${
        result.kind === "failed"
          ? `ran out of retries: ${result.error}`.slice(0, 1000)
          : "was canceled"
      }`,
    );
    return null;
  },
});

/**
 * A base image a sync resolved for `ref` in the account's `location`, if
 * it is fresh at `now` (the caller's clock); `null` otherwise.
 */
export const cachedBase = internalQuery({
  args: {
    account: v.string(),
    location: v.string(),
    ref: v.string(),
    now: v.number(),
  },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { account, location, ref, now }) => {
    const row = await ctx.db
      .query("catalogLocations")
      .withIndex("by_account_code", (q) =>
        q.eq("account", account).eq("code", location),
      )
      .first();
    const entry = row?.baseImages?.[ref];
    if (entry === undefined || now - entry.resolvedAt >= BASE_IMAGE_TTL_MS) {
      return null;
    }
    return entry.id;
  },
});

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The synced catalog, narrowed by account, type and location (a type's
 * `locations` to that one): specs, net prices as decimal strings in the
 * account's currency, `pricesComplete`, deprecations, and the stock signal
 * raw (`null`: unknown). At most `MAX_CATALOG_READ` of each; `more` when
 * cut.
 */
export const read = query({
  args: vCatalogQuery,
  returns: vCatalogView,
  handler: async (ctx, { account, type, location }): Promise<CatalogView> => {
    const cap = MAX_CATALOG_READ + 1;
    const typeRows =
      account !== undefined
        ? await ctx.db
            .query("catalogTypes")
            .withIndex("by_account_type", (q) =>
              type === undefined
                ? q.eq("account", account)
                : q.eq("account", account).eq("type", type),
            )
            .take(cap)
        : type !== undefined
          ? await ctx.db
              .query("catalogTypes")
              .withIndex("by_type", (q) => q.eq("type", type))
              .take(cap)
          : await ctx.db.query("catalogTypes").take(cap);
    const locationRows =
      account !== undefined
        ? await ctx.db
            .query("catalogLocations")
            .withIndex("by_account_code", (q) =>
              location === undefined
                ? q.eq("account", account)
                : q.eq("account", account).eq("code", location),
            )
            .take(cap)
        : location !== undefined
          ? await ctx.db
              .query("catalogLocations")
              .withIndex("by_code", (q) => q.eq("code", location))
              .take(cap)
          : await ctx.db.query("catalogLocations").take(cap);
    const types = typeRows
      .slice(0, MAX_CATALOG_READ)
      .map(({ _id, _creationTime, lastPrices: _, ...t }) =>
        location === undefined
          ? t
          : { ...t, locations: t.locations.filter((l) => l.code === location) },
      )
      .filter((t) => t.locations.length > 0 || location === undefined);
    const locations = locationRows
      .slice(0, MAX_CATALOG_READ)
      .map(({ _id, _creationTime, baseImages: _, ...l }) => l);
    return {
      locations,
      types,
      more:
        typeRows.length > MAX_CATALOG_READ ||
        locationRows.length > MAX_CATALOG_READ,
    };
  },
});

/**
 * A declared region's candidates (the client passes them from its
 * options), each with the catalog's stock signal, raw (`null` where the
 * catalog has no signal, or no such type there), and the account's synced
 * limits there and account-wide, with their headroom.
 */
/**
 * Each declared account the client passes, in its order, with whether the
 * last catalog sync found credentials for it (`configured`,
 * `notConfigured`), and when; `unchecked` for one no sync has recorded.
 */
export const accounts = query({
  args: {
    accounts: v.array(v.object({ id: v.string(), provider: vProviderName })),
  },
  returns: v.array(vAccountStatus),
  handler: async (ctx, { accounts }): Promise<AccountStatus[]> => {
    const out: AccountStatus[] = [];
    for (const { id, provider } of accounts) {
      const row = await ctx.db
        .query("catalogSyncs")
        .withIndex("by_account", (q) => q.eq("account", id))
        .first();
      if (row?.configured === undefined) {
        out.push({ id, provider, status: "unchecked" });
      } else {
        out.push(
          defined({
            id,
            provider,
            status: row.configured ? "configured" : "notConfigured",
            checkedAt: row.checkedAt,
          }),
        );
      }
    }
    return out;
  },
});

export const availability = query({
  args: {
    region: v.string(),
    candidates: v.array(
      v.object({
        account: v.string(),
        provider: vProviderName,
        location: v.string(),
        serverType: v.string(),
      }),
    ),
  },
  returns: vAvailability,
  handler: async (ctx, { region, candidates }): Promise<Availability> => {
    const out: Availability = { region, candidates: [] };
    for (const [index, c] of candidates.entries()) {
      const type = await ctx.db
        .query("catalogTypes")
        .withIndex("by_account_type", (q) =>
          q.eq("account", c.account).eq("type", c.serverType),
        )
        .first();
      const at = type?.locations.find((l) => l.code === c.location);
      const quotas: QuotaHeadroom[] = [];
      for (const where of [c.location, undefined]) {
        const rows = await ctx.db
          .query("catalogQuotas")
          .withIndex("by_account_location", (q) =>
            q.eq("account", c.account).eq("location", where),
          )
          .take(MAX_QUOTAS);
        for (const r of rows) {
          quotas.push(
            defined({
              name: r.name,
              limit: r.limit,
              used: r.used,
              headroom: r.used === undefined ? null : r.limit - r.used,
              location: r.location,
              syncedAt: r.syncedAt,
            }),
          );
        }
      }
      out.candidates.push({
        index,
        account: c.account,
        provider: c.provider,
        location: c.location,
        serverType: c.serverType,
        available: at?.available ?? null,
        quotas,
      });
    }
    return out;
  },
});
