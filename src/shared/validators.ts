import { v } from "convex/values";

/** Convex validators mirroring `types.ts` (and the catalog shapes of `providers/types.ts`). */

export const vProviderName = v.union(
  v.literal("hetzner"),
  v.literal("aws"),
  v.literal("vultr"),
  v.literal("linode"),
  v.literal("digitalocean"),
  v.literal("gcp"),
);

export const vResourceKind = v.union(
  v.literal("server"),
  v.literal("reservedIp"),
  v.literal("firewall"),
  v.literal("sshKey"),
  v.literal("image"),
);

export const vIdCarrier = v.union(
  v.literal("labels"),
  v.literal("tags"),
  v.literal("name"),
  v.literal("description"),
  v.literal("none"),
);

export const vResourceStatus = v.union(
  v.literal("requested"),
  v.literal("creating"),
  v.literal("unknown"),
  v.literal("created"),
  v.literal("booted"),
  v.literal("deleting"),
  v.literal("deleted"),
  v.literal("failed"),
);

export const vCredentialPurpose = v.union(
  v.literal("create"),
  v.literal("read"),
  v.literal("delete"),
  v.literal("power"),
  v.literal("list"),
  v.literal("catalog"),
  v.literal("quota"),
  v.literal("price"),
);

// ---------------------------------------------------------------------------
// Declarations and the stored config
// ---------------------------------------------------------------------------

export const vAccountDecl = v.object({
  id: v.string(),
  provider: vProviderName,
  catalog: v.optional(
    v.object({
      types: v.optional(v.array(v.string())),
      locations: v.optional(v.array(v.string())),
    }),
  ),
  concurrency: v.optional(v.number()),
  simulated: v.optional(v.literal(true)),
  endpoint: v.optional(v.string()),
  gcp: v.optional(
    v.object({
      network: v.string(),
      subnetworks: v.optional(v.record(v.string(), v.string())),
    }),
  ),
  aws: v.optional(
    v.object({
      metadata: v.optional(
        v.object({
          tokens: v.optional(
            v.union(v.literal("required"), v.literal("optional")),
          ),
          hopLimit: v.optional(v.number()),
        }),
      ),
    }),
  ),
});

export const vRegionCandidate = v.object({
  account: v.string(),
  location: v.string(),
  serverType: v.string(),
  image: v.optional(v.string()),
});

/**
 * A server's image: a provider image id or a registered image's row id, or
 * a base-image reference to resolve in its location.
 */
export const vImageArg = v.union(v.string(), v.object({ base: v.string() }));

export const vRegionDecl = v.object({
  name: v.string(),
  candidates: v.array(vRegionCandidate),
});

export const vFirewallRule = v.object({
  protocol: v.union(v.literal("tcp"), v.literal("udp"), v.literal("icmp")),
  ports: v.optional(v.string()),
  sources: v.array(v.string()),
});

export const vFirewallDecl = v.object({
  name: v.string(),
  inbound: v.array(vFirewallRule),
  outbound: v.optional(v.array(vFirewallRule)),
});

export const vKeySetDecl = v.object({
  name: v.string(),
  publicKeys: v.array(v.string()),
});

export const vHandleRef = v.object({
  kind: v.union(v.literal("query"), v.literal("action")),
  handle: v.string(),
});

/** `FleetConfig`: the app's options as the component stores them, handles as strings. */
export const vFleetConfig = v.object({
  fleetId: v.string(),
  accounts: v.array(vAccountDecl),
  regions: v.optional(v.array(vRegionDecl)),
  firewalls: v.optional(v.array(vFirewallDecl)),
  keySets: v.optional(v.array(vKeySetDecl)),
  credentials: vHandleRef,
  bootScript: v.optional(vHandleRef),
  onEvent: v.optional(v.string()),
  sweep: v.optional(
    v.object({
      dryRun: v.optional(v.boolean()),
      grace: v.optional(v.string()),
    }),
  ),
  retention: v.optional(
    v.object({
      rows: v.optional(v.string()),
      sweep: v.optional(v.string()),
    }),
  ),
  bootDeadline: v.optional(v.string()),
  bootUrlBase: v.optional(v.string()),
  testEndpoints: v.optional(v.record(v.string(), v.string())),
  hash: v.string(),
});

// ---------------------------------------------------------------------------
// The app's handles
// ---------------------------------------------------------------------------

/** Args of the app's `credentials` handle: `internalQuery({ args: credentialsArgs, … })` (or an action). */
export const credentialsArgs = {
  account: v.string(),
  purpose: vCredentialPurpose,
  fleetId: v.string(),
};

/** A row's `bootParams`: plain, non-secret data for the boot script. */
export const vBootParams = v.record(v.string(), v.any());

/** Args of the app's `bootScript` handle: `internalQuery({ args: bootScriptArgs, … })` (or an action). */
export const bootScriptArgs = {
  id: v.string(),
  tenant: v.union(v.string(), v.null()),
  bootedUrl: v.union(v.string(), v.null()),
  bootToken: v.union(v.string(), v.null()),
  params: vBootParams,
};

// ---------------------------------------------------------------------------
// What callers see
// ---------------------------------------------------------------------------

export const vCost = v.object({
  hourly: v.optional(v.string()),
  monthly: v.optional(v.string()),
  currency: v.optional(v.string()),
  source: v.union(v.literal("catalog"), v.literal("app"), v.literal("unknown")),
});

/** An app-supplied cost (for gaps in the catalog); recorded with `source: "app"`. */
export const vAppCost = v.object({
  hourly: v.optional(v.string()),
  monthly: v.optional(v.string()),
  currency: v.string(),
});

export const vObserved = v.object({
  state: v.string(),
  at: v.number(),
  missing: v.optional(v.literal(true)),
  missingSince: v.optional(v.number()),
});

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

export const vRefreshOutcome = v.union(
  v.literal("queued"),
  v.literal("alreadyQueued"),
  v.literal("nothingToRead"),
  v.literal("otherFleet"),
);

export const vUsageLine = v.object({
  tenant: v.optional(v.string()),
  account: v.string(),
  kind: vResourceKind,
  currency: v.optional(v.string()),
  resources: v.number(),
  hours: v.number(),
  cost: v.optional(v.string()),
});

export const vUsageReport = v.object({
  from: v.number(),
  to: v.number(),
  lines: v.array(vUsageLine),
  unpriced: v.array(v.string()),
  moreUnpriced: v.boolean(),
});

export const vUsageCursor = v.object({
  kind: vResourceKind,
  page: v.union(v.string(), v.null()),
  to: v.number(),
});

export const vUsagePart = v.object({
  tenant: v.optional(v.string()),
  account: v.string(),
  kind: vResourceKind,
  currency: v.optional(v.string()),
  resources: v.number(),
  ms: v.number(),
  units: v.optional(v.string()),
});

export const vUsagePage = v.object({
  from: v.number(),
  to: v.number(),
  parts: v.array(vUsagePart),
  unpriced: v.array(v.string()),
  cursor: v.optional(vUsageCursor),
  done: v.boolean(),
});

export const vSweepFinding = v.object({
  providerId: v.string(),
  location: v.optional(v.string()),
  id: v.optional(v.string()),
  action: v.union(
    v.literal("deleted"),
    v.literal("wouldDelete"),
    v.literal("reported"),
  ),
  reason: v.string(),
  at: v.number(),
});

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

/** `AdoptMatch`; `label` is a `[key, value]` pair (checked to be two strings). */
export const vAdoptMatch = v.object({
  ids: v.optional(v.array(v.string())),
  namePrefix: v.optional(v.string()),
  label: v.optional(v.array(v.string())),
});

export const vAdoptAction = v.union(
  v.literal("adopted"),
  v.literal("noCarrier"),
  v.literal("skipped"),
);

export const vAdoptFinding = v.object({
  providerId: v.string(),
  location: v.optional(v.string()),
  id: v.optional(v.string()),
  action: vAdoptAction,
  reason: v.string(),
  at: v.number(),
});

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

/** A `FleetEvent`. The app's `onEvent` hook takes it wrapped: see `onEventArgs`. */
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

/**
 * Args of the app's `onEvent` hook: `internalMutation({ args: onEventArgs, … })`.
 * Convex refuses a union as a function's top-level args, so the event is wrapped.
 */
export const onEventArgs = { event: vFleetEvent };

// ---------------------------------------------------------------------------
// Catalog (provider-side shapes in `providers/types.ts`)
// ---------------------------------------------------------------------------

/** `CatalogLocation`'s fields. */
export const catalogLocationFields = {
  code: v.string(),
  city: v.optional(v.string()),
  country: v.optional(v.string()),
  continent: v.optional(v.string()),
  lat: v.optional(v.number()),
  lon: v.optional(v.number()),
  bootScript: v.boolean(),
};

export const vCatalogLocation = v.object(catalogLocationFields);

/** `CatalogType`'s fields. `available: null` is unknown stock, never "available". */
export const catalogTypeFields = {
  type: v.string(),
  cpus: v.number(),
  memoryMb: v.number(),
  diskGb: v.optional(v.number()),
  arch: v.union(v.literal("x86"), v.literal("arm")),
  family: v.optional(v.string()),
  deprecation: v.optional(
    v.object({ announced: v.number(), unavailableAfter: v.number() }),
  ),
  locations: v.array(
    v.object({
      code: v.string(),
      available: v.union(v.boolean(), v.null()),
      hourly: v.optional(v.string()),
      monthly: v.optional(v.string()),
      gross: v.optional(
        v.object({
          hourly: v.optional(v.string()),
          monthly: v.optional(v.string()),
        }),
      ),
      deprecation: v.optional(
        v.object({ announced: v.number(), unavailableAfter: v.number() }),
      ),
    }),
  ),
  currency: v.string(),
  pricesComplete: v.boolean(),
};

export const vCatalogType = v.object(catalogTypeFields);

/** `CatalogQuery`. */
export const vCatalogQuery = {
  account: v.optional(v.string()),
  type: v.optional(v.string()),
  location: v.optional(v.string()),
};

/** `CatalogView`. */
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

/** `QuotaHeadroom`. */
export const vQuotaHeadroom = v.object({
  name: v.string(),
  limit: v.number(),
  used: v.optional(v.number()),
  headroom: v.union(v.number(), v.null()),
  location: v.optional(v.string()),
  syncedAt: v.number(),
});

/** `Availability`. */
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
