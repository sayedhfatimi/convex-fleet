import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  catalogLocationFields,
  catalogTypeFields,
  vAdoptAction,
  vAdoptMatch,
  vBootParams,
  vCost,
  vFleetConfig,
  vImageArg,
  vObserved,
  vProviderName,
  vResourceKind,
  vResourceStatus,
} from "../shared/validators.js";

export default defineSchema({
  /**
   * The register: one row per provider resource, written before the call
   * that creates it. Credentials, boot scripts, booted tokens and URLs are
   * never stored here (only the booted token's hash).
   */
  resources: defineTable({
    kind: vResourceKind,
    account: v.string(),
    provider: vProviderName,
    /** The config the row was created under, read through `configForRow`. */
    configHash: v.string(),
    location: v.optional(v.string()),
    tenant: v.optional(v.string()),
    /** The fleet id the row was created under (a carrier-`none` delete checks it). */
    fleetId: v.string(),
    /** The row's token, carried by the resource so it can always be found. */
    token: v.string(),
    name: v.string(),
    /** A firewall's or key set's declared name; an image's copies share one. */
    group: v.optional(v.string()),
    /** The hash of the declaration a firewall row was materialised from. */
    declHash: v.optional(v.string()),
    /** A firewall's rules updates refused in a row (their backoff). */
    updateFailures: v.optional(v.number()),
    /** When a firewall's rules update was last refused (`updateFailed`). */
    updateFailedAt: v.optional(v.number()),
    /**
     * The `failure` a firewall's rules update last wrote (`updateFailed`,
     * `refuseForGood`): only that text is cleared once the rules declared
     * are the row's own, never one another path wrote since.
     */
    updateFailure: v.optional(v.string()),
    /**
     * The `declHash` of a firewall declaration whose rules update can never
     * succeed (its provider lacks a capability it needs): not sent, and not
     * tried again until the declaration changes.
     */
    refusedDeclHash: v.optional(v.string()),
    /**
     * The declarations (`declHash`es) already reported with `updateRefused`,
     * the latest `REPORTED_MAX`: each is reported once, even when another
     * declaration came between (two app versions ticking in a rollout).
     */
    reportedDeclHashes: v.optional(v.array(v.string())),
    /**
     * The firewall rules update whose call is in flight (`beginUpdate`):
     * one at a time, so the rules the row records (`declHash`) are the
     * ones the provider took last. Held until `until`, past an action's
     * time limit, so one whose action died holds it no longer.
     */
    updateLease: v.optional(
      v.object({ holder: v.string(), until: v.number() }),
    ),
    region: v.optional(v.string()),
    providerId: v.optional(v.string()),
    ip: v.optional(v.string()),
    status: vResourceStatus,
    /** Where a refused delete returns the row to. */
    statusBeforeDelete: v.optional(vResourceStatus),
    /** What the app asked for. */
    desired: v.object({
      present: v.boolean(),
      power: v.optional(v.union(v.literal("on"), v.literal("off"))),
    }),
    /** What the provider last reported. */
    observed: v.optional(vObserved),
    /** The sweep never deletes a protected row's resource. */
    protected: v.boolean(),
    adopted: v.boolean(),
    expiresAt: v.optional(v.number()),
    serverType: v.optional(v.string()),
    /** A server's provider image id (a registered image's, where it names one). */
    image: v.optional(v.string()),
    /** A server's provider base-image reference, resolved in its location at create. */
    baseImage: v.optional(v.string()),
    reservedIp: v.optional(v.id("resources")),
    /** A server's declared firewalls and key sets, by name; materialised at create. */
    firewallNames: v.optional(v.array(v.string())),
    keySetNames: v.optional(v.array(v.string())),
    /** The rows they materialised as. */
    firewalls: v.optional(v.array(v.id("resources"))),
    keyRows: v.optional(v.array(v.id("resources"))),
    /**
     * The row this one was made from: a snapshot's server, a copy's image,
     * a server's registered image.
     */
    source: v.optional(v.id("resources")),
    /** An image row's locations, where one image id spans several (`images.copy: "sameObject"`). */
    imageLocations: v.optional(v.array(v.string())),
    /** Locations a `sameObject` copy is still transferring to. */
    pendingLocations: v.optional(v.array(v.string())),
    /** Reads of those transfers so far; past a cap they are given up. */
    polls: v.optional(v.number()),
    costAtCreation: v.optional(vCost),
    bootParams: v.optional(vBootParams),
    /**
     * The booted signal: the booted token's SHA-256 (unset once used or
     * missed, so the token is single-use; the URL carries no token), the
     * deadline (from `created`), when
     * the server called, and when its deadline passed without a call
     * (`bootMissed` was raised, once).
     */
    boot: v.optional(
      v.object({
        tokenHash: v.optional(v.string()),
        deadline: v.optional(v.number()),
        bootedAt: v.optional(v.number()),
        missedAt: v.optional(v.number()),
      }),
    ),
    /**
     * This row's place in a region's failover chain: its candidate's place
     * in the region's declared list (`index`, from 0), and the list's length.
     */
    attempt: v.optional(v.object({ index: v.number(), of: v.number() })),
    /** The first row of the failover chain, on every later attempt. */
    attemptOf: v.optional(v.id("resources")),
    /**
     * The image a region create named, if it named one: every attempt takes
     * it (each attempt's own `image` is what it resolved to there), else its
     * candidate's own.
     */
    requestedImage: v.optional(vImageArg),
    createdAt: v.number(),
    /**
     * When the provider was last known to make it: the create call's start
     * (at `creating`), then the `created` transition. A provider may not list
     * a resource for a while after making it, so a miss within 60 s of this is
     * never taken as gone.
     */
    madeAt: v.optional(v.number()),
    /**
     * When the provider was first asked to make it (the `creating`
     * transition), or when it was adopted or materialised; never
     * overwritten. Usage counts from here.
     */
    startedAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
    /**
     * When the row became `failed`. On a row failed before 0.1.1, when
     * retention first saw it (its failure time was never recorded).
     */
    failedAt: v.optional(v.number()),
    /**
     * Retention's clock on a `deleted` or `failed` row: when it ended, or
     * when retention last had to keep it (protected, its failover chain
     * still live, its resource possibly still there). Retention looks at it
     * once `retention.rows` has passed since. Unset on live rows; on a row
     * that ended before 0.1.1, set by retention's first look (to then).
     */
    retainedSince: v.optional(v.number()),
    /**
     * A `deleted` or `failed` row whose resource a sweep still listed (a
     * `late` image, an orphan whose delete was refused): when one last did.
     * Cleared once the sweep deletes it, or two complete listings at least
     * an hour apart no longer have it. Retention never purges a row while
     * it is set.
     */
    presentAt: v.optional(v.number()),
    /**
     * With `presentAt`: when the first complete listing that no longer had
     * the resource completed. Cleared when a listing has it again.
     */
    absentSince: v.optional(v.number()),
    /** Scrubbed. */
    failure: v.optional(v.string()),
    /**
     * Why a `failed` row failed: `miss`, its token was never found at the
     * provider (the resource may yet appear); `refused`, the provider (or
     * the adapter) refused it. Unset on rows failed otherwise, or before
     * the field existed.
     */
    failedBy: v.optional(v.union(v.literal("miss"), v.literal("refused"))),
    nextCheckAt: v.optional(v.number()),
    /**
     * When a sweep last saw this row's resource listed (live rows only): a
     * run's missing pass skips a row seen since that run started, whichever
     * run saw it, so overlapping runs never mark a listed row missing.
     */
    sweptAt: v.optional(v.number()),
    /**
     * When a `refresh` queued a read of this row, until that read ends: a
     * repeat meanwhile queues nothing. Older than `REFRESH_STALE_MS` (a
     * lost job), it no longer holds a repeat off. Never read by `tick`.
     */
    refreshQueuedAt: v.optional(v.number()),
    /**
     * The `failure` a `refresh`'s read wrote (refused, retries run out,
     * `FOREIGN`): only that one does a later found read clear.
     */
    readFailure: v.optional(v.string()),
  })
    .index("by_token", ["token"])
    .index("by_provider_id", ["account", "kind", "providerId"])
    .index("by_account_kind_status", ["account", "kind", "status"])
    .index("by_status_next", ["status", "nextCheckAt"])
    .index("by_tenant", ["tenant", "kind", "createdAt"])
    .index("by_tenant_kind_status", ["tenant", "kind", "status", "createdAt"])
    // Usage without a tenant.
    .index("by_kind_created", ["kind", "createdAt"])
    .index("by_region", ["kind", "region", "status"])
    .index("by_group", ["kind", "group", "account", "location"])
    .index("by_boot_token", ["boot.tokenHash"])
    .index("by_attempt_of", ["attemptOf"])
    // The servers holding a reserved IP.
    .index("by_reserved_ip", ["reservedIp", "status"])
    // The locations an account's rows are in (the sweep lists each, where
    // the provider lists per location).
    .index("by_account_location", ["account", "location"])
    // Retention: terminal rows by when their clock started.
    .index("by_retained", ["retainedSince"])
    // Retention: rows that ended before 0.1.1, which have no clock yet.
    .index("by_status_retained", ["status", "retainedSince"])
    // The sweep: ended rows whose resource it last listed, by when.
    .index("by_present", ["account", "kind", "presentAt"])
    // `tick`: firewall update leases by when they run out.
    .index("by_update_lease", ["updateLease.until"]),

  /** Synced locations per account. `baseImages`: resolved base images by reference (the per-region AMI cache). */
  catalogLocations: defineTable({
    account: v.string(),
    ...catalogLocationFields,
    baseImages: v.optional(
      v.record(
        v.string(),
        v.object({ id: v.string(), resolvedAt: v.number() }),
      ),
    ),
    syncedAt: v.number(),
  })
    .index("by_account_code", ["account", "code"])
    .index("by_code", ["code"]),

  /**
   * Per account, the newest catalog sync started: an older one still
   * running writes nothing and raises nothing.
   */
  catalogSyncs: defineTable({
    account: v.string(),
    latest: v.number(),
    /**
     * Whether the last catalog sync found credentials for the account
     * (`false`: the handle answered `null`), and when. Unset on rows from
     * before 0.4.0 (read as `unchecked`, as is an account with no row).
     */
    configured: v.optional(v.boolean()),
    checkedAt: v.optional(v.number()),
  }).index("by_account", ["account"]),

  /** Synced account limits, where the provider has them. */
  catalogQuotas: defineTable({
    account: v.string(),
    location: v.optional(v.string()),
    name: v.string(),
    limit: v.number(),
    used: v.optional(v.number()),
    syncedAt: v.number(),
  }).index("by_account_location", ["account", "location"]),

  /**
   * Synced server types per account, inside the account's catalog filter.
   * `syncedAt`: the newest sync that listed it (rows older than a finished
   * sync are no longer offered).
   */
  catalogTypes: defineTable({
    account: v.string(),
    ...catalogTypeFields,
    /**
     * Per location, the last price listed where the latest listing gave
     * none (a best-effort price missing once), so a change across the gap
     * is still reported.
     */
    lastPrices: v.optional(
      v.record(
        v.string(),
        v.object({
          hourly: v.optional(v.string()),
          monthly: v.optional(v.string()),
        }),
      ),
    ),
    syncedAt: v.number(),
  })
    .index("by_account_type", ["account", "type"])
    .index("by_account_synced", ["account", "syncedAt"])
    .index("by_type", ["type"]),

  /**
   * When the sweep first saw a provider resource that gives no creation
   * time, and last listed it; a complete listing that no longer has it
   * drops it.
   */
  sightings: defineTable({
    account: v.string(),
    kind: vResourceKind,
    providerId: v.string(),
    firstSeen: v.number(),
    lastSeen: v.number(),
  })
    .index("by_provider_id", ["account", "kind", "providerId"])
    // Retention: sightings by when they were last listed.
    .index("by_last_seen", ["lastSeen"]),

  /**
   * One sweep run per account and kind. Where the provider lists per
   * location, `locations` are listed in turn (`at`: the one being listed);
   * `cursor` is the next provider page there, `pages` the pages read there.
   */
  sweepRuns: defineTable({
    account: v.string(),
    provider: vProviderName,
    kind: vResourceKind,
    dryRun: v.boolean(),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    locations: v.optional(v.array(v.string())),
    at: v.optional(v.number()),
    cursor: v.optional(v.string()),
    pages: v.optional(v.number()),
    /** Provider ids of the current page already decided (a retried page skips them). */
    decidedIds: v.optional(v.array(v.string())),
    deleted: v.number(),
    wouldDelete: v.number(),
    reported: v.number(),
    /** Why the listing stopped early (so missing resources weren't looked for). */
    incomplete: v.optional(v.string()),
    /** Why the run stopped (scrubbed). */
    failure: v.optional(v.string()),
    /** The run ended because its account has no credentials. */
    notConfigured: v.optional(v.literal(true)),
    /**
     * Orphan removes queued and not yet completed (they land after
     * `finishedAt`); retention keeps the run until none is left. Unset on
     * runs from before 0.1.1.
     */
    pending: v.optional(v.number()),
  })
    // Retention: finished runs with nothing pending, by when they finished.
    .index("by_pending_finished", ["pending", "finishedAt"]),

  /** What a sweep run deleted, would have deleted (dry run) or reported, and why. */
  sweepFindings: defineTable({
    runId: v.id("sweepRuns"),
    account: v.string(),
    kind: vResourceKind,
    providerId: v.string(),
    location: v.optional(v.string()),
    /** The resource's row, if it has one. */
    id: v.optional(v.id("resources")),
    reason: v.string(),
    action: v.union(
      v.literal("deleted"),
      v.literal("wouldDelete"),
      v.literal("reported"),
    ),
    at: v.number(),
  }).index("by_run", ["runId"]),

  /**
   * One adoption: an account and kind's listing, matched against `match`,
   * paged as the sweep's is (`listing.ts`: `locations`, `at`, `cursor`,
   * `pages`, `decidedIds`). `remaining`: the ids not yet listed (the listing stops once
   * none is left). `listedAt`: the listing is done; the run finishes once
   * no carrier write is `pending`.
   */
  adoptRuns: defineTable({
    account: v.string(),
    provider: vProviderName,
    kind: vResourceKind,
    match: vAdoptMatch,
    tenant: v.optional(v.string()),
    group: v.optional(v.string()),
    cost: v.optional(vCost),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    locations: v.optional(v.array(v.string())),
    at: v.optional(v.number()),
    cursor: v.optional(v.string()),
    pages: v.optional(v.number()),
    decidedIds: v.optional(v.array(v.string())),
    remaining: v.optional(v.array(v.string())),
    listedAt: v.optional(v.number()),
    adopted: v.number(),
    noCarrier: v.number(),
    skipped: v.number(),
    pending: v.number(),
    incomplete: v.optional(v.string()),
    failure: v.optional(v.string()),
  })
    // Retention: finished runs with nothing pending, by when they finished.
    .index("by_pending_finished", ["pending", "finishedAt"]),

  /** What an adoption did with each resource it matched, and why. */
  adoptFindings: defineTable({
    runId: v.id("adoptRuns"),
    providerId: v.string(),
    location: v.optional(v.string()),
    id: v.optional(v.id("resources")),
    action: vAdoptAction,
    reason: v.string(),
    at: v.number(),
  }).index("by_run", ["runId", "providerId"]),

  /** Provider-call slots held per account, up to its concurrency cap. */
  leases: defineTable({
    account: v.string(),
    holder: v.string(),
    until: v.number(),
    // By holder within the account, so a release reads only its own slot.
  }).index("by_account_holder", ["account", "holder"]),

  /** Every distinct config the app has passed; the newest is the current one. */
  config: defineTable({
    hash: v.string(),
    config: vFleetConfig,
    updatedAt: v.number(),
  })
    .index("by_hash", ["hash"])
    .index("by_updatedAt", ["updatedAt"]),
});
