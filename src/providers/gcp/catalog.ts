import { itemsAt } from "../../shared/paging.js";
import type {
  AdapterContext,
  CatalogLocation,
  CatalogQuota,
  CatalogType,
  FleetAdapter,
} from "../types.js";
import { accessFor } from "./auth.js";
import {
  aggregatedPage,
  allPages,
  COMPUTE_BASE,
  google,
  lastSegment,
  listPage,
  regionOf,
  seg,
  timeOf,
} from "./http.js";
import { hourlyPrices, type PricedType, SHARED_CORE } from "./pricing.js";

/** Pages read of `zones.list` (about 130 zones today: one page of 500). */
const ZONES_PAGE_CAP = 5;
/**
 * Pages read of `machineTypes.aggregatedList`: one entry per type and
 * zone, so tens of pages of 500 (UNVERIFIED: measured in the live test,
 * plan Contract 13). A listing still going past the cap throws.
 */
export const TYPES_PAGE_CAP = 100;

/**
 * Arm families, for a machine type whose `architecture` field is absent
 * (UNVERIFIED: from Google's machine family pages, 2026-12-11).
 */
const ARM_FAMILIES = new Set(["t2a", "c4a", "n4a", "a4x"]);

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

type Deprecation = NonNullable<CatalogType["deprecation"]>;

/**
 * A `DeprecationStatus` as the catalog's deprecation, or `undefined`:
 * only a `state` of `DEPRECATED`, `OBSOLETE` or `DELETED` counts (an
 * `ACTIVE` or absent state is none). `unavailableAfter` is `obsolete`
 * (from then a create with the type is refused), else `deleted`;
 * `announced` is `deprecated` (when it was, or will be, deprecated), else
 * the end date itself. Without an end date there is none: Google's dates
 * are optional and informational, and a made-up date would change at
 * every sync.
 */
function deprecationOf(v: unknown): Deprecation | undefined {
  if (!isObject(v)) return undefined;
  if (!["DEPRECATED", "OBSOLETE", "DELETED"].includes(String(v.state))) {
    return undefined;
  }
  const unavailableAfter = timeOf(v.obsolete) ?? timeOf(v.deleted);
  if (unavailableAfter === undefined) return undefined;
  return {
    announced: timeOf(v.deprecated) ?? unavailableAfter,
    unavailableAfter,
  };
}

/** `pattern` with a trailing `*` matches a prefix; otherwise the whole name. */
const matchesType = (type: string, patterns: readonly string[]) =>
  patterns.some((p) =>
    p.endsWith("*") ? type.startsWith(p.slice(0, -1)) : type === p,
  );

/** One type, gathered across the zones that list it. */
type Gathered = {
  spec: Omit<CatalogType, "locations" | "deprecation" | "pricesComplete">;
  sharedCore: boolean;
  bundled: boolean;
  zones: { code: string; deprecation?: Deprecation }[];
};

/**
 * The family: the name's prefix before its first `-` (`n2-standard-2` →
 * `n2`).
 */
const familyOf = (name: string) => name.split("-")[0] ?? name;

/**
 * One aggregated-list entry's spec, or `undefined` for an entry without
 * a name, a zone or whole numbers of vCPUs and MB.
 */
function specOf(raw: unknown):
  | {
      name: string;
      zone: string;
      spec: Gathered["spec"];
      sharedCore: boolean;
      bundled: boolean;
      deprecation?: Deprecation;
    }
  | undefined {
  if (!isObject(raw)) return undefined;
  const name = raw.name;
  const zone = lastSegment(raw.zone);
  const cpus = raw.guestCpus;
  const memoryMb = raw.memoryMb;
  if (
    typeof name !== "string" ||
    name === "" ||
    zone === undefined ||
    !Number.isSafeInteger(cpus) ||
    !Number.isSafeInteger(memoryMb)
  ) {
    return undefined;
  }
  const family = familyOf(name);
  const arch =
    raw.architecture === "ARM64"
      ? "arm"
      : raw.architecture === "X86_64"
        ? "x86"
        : ARM_FAMILIES.has(family)
          ? "arm"
          : "x86";
  const deprecation = deprecationOf(raw.deprecated);
  return {
    name,
    zone,
    spec: {
      type: name,
      cpus: cpus as number,
      memoryMb: memoryMb as number,
      arch,
      family,
      currency: "USD",
    },
    sharedCore: raw.isSharedCpu === true || SHARED_CORE.has(name),
    // GPUs (`accelerators`) and local SSDs (`bundledLocalSsds`, UNVERIFIED
    // field) are billed apart: the core and RAM price is not the price.
    bundled:
      (Array.isArray(raw.accelerators) && raw.accelerators.length > 0) ||
      isObject(raw.bundledLocalSsds),
    ...(deprecation === undefined ? {} : { deprecation }),
  };
}

/** The region of a zone, or `undefined` for a code that isn't one. */
function regionOrNone(zone: string): string | undefined {
  try {
    return regionOf(zone);
  } catch {
    return undefined;
  }
}

export const catalog: FleetAdapter["catalog"] = {
  /**
   * `zones.list`: the zones that are `UP`, each a location (a fleet
   * location is a zone). No city, country or coordinates, as on AWS: the
   * zone resource has none. Every zone runs `startup-script`.
   */
  async locations(ctx: AdapterContext): Promise<CatalogLocation[]> {
    const listed = await allPages<Json>(
      ctx,
      ZONES_PAGE_CAP,
      (cursor) => listPage<Json>(ctx, "zones", cursor),
      { complete: "GET zones" },
    );
    return listed
      .filter((z) => z.status === "UP" && typeof z.name === "string")
      .map((z) => ({ code: z.name as string, bootScript: true }));
  },

  /**
   * Every type in every zone from one `machineTypes.aggregatedList`
   * (catalog scope (i), plan Contract 13), filtered here by the filter's
   * types and locations; one entry per type name, its locations the zones
   * offering it in listing order. `available` is always `null`: GCP has no
   * stock signal. Each zone keeps its own deprecation; the type's is the
   * latest dates when every zone it is in has one. Prices are hourly USD
   * from the Cloud Billing Catalog (`pricing.ts`), complete only when every
   * location has one.
   */
  async types(ctx, filter) {
    const listed = await allPages<unknown>(
      ctx,
      TYPES_PAGE_CAP,
      (cursor) =>
        aggregatedPage<unknown>(
          ctx,
          "aggregated/machineTypes",
          "machineTypes",
          cursor,
        ),
      { complete: "GET aggregated/machineTypes" },
    );
    const wantedZones =
      filter.locations === undefined ? undefined : new Set(filter.locations);
    const gathered = new Map<string, Gathered>();
    for (const raw of listed) {
      const s = specOf(raw);
      if (s === undefined) continue;
      if (filter.types && !matchesType(s.name, filter.types)) continue;
      if (wantedZones && !wantedZones.has(s.zone)) continue;
      const g = gathered.get(s.name) ?? {
        spec: s.spec,
        sharedCore: s.sharedCore,
        bundled: s.bundled,
        zones: [],
      };
      if (!g.zones.some((z) => z.code === s.zone)) {
        g.zones.push({
          code: s.zone,
          ...(s.deprecation === undefined
            ? {}
            : { deprecation: s.deprecation }),
        });
      }
      gathered.set(s.name, g);
    }
    const names = [...gathered.keys()].sort();
    const priced: PricedType[] = names.map((name) => {
      const g = gathered.get(name) as Gathered;
      const regions = new Set<string>();
      for (const z of g.zones) {
        const r = regionOrNone(z.code);
        if (r !== undefined) regions.add(r);
      }
      return {
        type: name,
        family: g.spec.family ?? familyOf(name),
        cpus: g.spec.cpus,
        memoryMb: g.spec.memoryMb,
        sharedCore: g.sharedCore,
        bundled: g.bundled,
        regions: [...regions],
      };
    });
    const prices =
      priced.length === 0 ? new Map() : await hourlyPrices(ctx, priced);
    return names.map((name) => {
      const g = gathered.get(name) as Gathered;
      const byRegion = prices.get(name);
      const locations = g.zones.map((z) => {
        const region = regionOrNone(z.code);
        const hourly = region === undefined ? undefined : byRegion?.get(region);
        return {
          code: z.code,
          available: null,
          ...(hourly === undefined ? {} : { hourly }),
          ...(z.deprecation === undefined
            ? {}
            : { deprecation: z.deprecation }),
        };
      });
      const deps = g.zones.map((z) => z.deprecation);
      const everywhere = deps.every((d): d is Deprecation => d !== undefined);
      return {
        ...g.spec,
        ...(everywhere
          ? {
              deprecation: {
                announced: Math.max(...deps.map((d) => d.announced)),
                unavailableAfter: Math.max(
                  ...deps.map((d) => d.unavailableAfter),
                ),
              },
            }
          : {}),
        locations,
        pricesComplete: locations.every((l) => l.hourly !== undefined),
      };
    });
  },

  /**
   * `projects.get`'s project-wide quotas (`metric`, `limit`, `usage`),
   * whatever `location` is: the component reads a provider that lists
   * account-wide once, with no location, and keeps the rows account-wide
   * (plan Contract 12). Region quotas (`regions.get`: `CPUS`,
   * `INSTANCES`, `IN_USE_ADDRESSES` per region) are not read in 0.2.0.
   */
  async quotas(ctx): Promise<CatalogQuota[]> {
    const { projectId } = await accessFor(ctx);
    // `compute(ctx, "GET", "")` would ask for `projects/<p>/`, with a
    // trailing slash: the project's own URL is built here.
    const body = await google<unknown>(
      ctx,
      `${COMPUTE_BASE}/projects/${seg(projectId, "GCP project id")}`,
    );
    const out: CatalogQuota[] = [];
    for (const q of itemsAt(body, "quotas", "GET project")) {
      if (!isObject(q)) continue;
      const { metric, limit, usage } = q;
      if (typeof metric !== "string" || metric === "") continue;
      if (typeof limit !== "number" || !Number.isFinite(limit)) continue;
      out.push({
        name: metric,
        limit,
        ...(typeof usage === "number" && Number.isFinite(usage)
          ? { used: usage }
          : {}),
      });
    }
    return out;
  },
};
