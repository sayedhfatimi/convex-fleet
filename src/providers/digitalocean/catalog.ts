import type {
  AdapterContext,
  CatalogFilter,
  CatalogLocation,
  CatalogQuota,
  CatalogType,
  FleetAdapter,
} from "../types.js";
import { allPages, api, listPage } from "./http.js";

/** Pages read of `/regions` and `/sizes` (one page of 200 holds either today). */
const CATALOG_CAP = 5;

type RawRegion = {
  name?: string;
  slug: string;
  features?: string[] | null;
  available?: boolean;
};

type RawSize = {
  slug: string;
  memory: number;
  vcpus: number;
  disk?: number;
  price_monthly?: number;
  price_hourly?: number;
  regions?: string[] | null;
  available?: boolean;
  description?: string;
};

function regions(ctx: AdapterContext): Promise<RawRegion[]> {
  return allPages(
    ctx,
    CATALOG_CAP,
    (cursor) => listPage<RawRegion>(ctx, "/regions", "regions", cursor),
    { complete: "GET /regions" },
  );
}

/**
 * A price in USD as a decimal string, from the API's float: `places`
 * decimals, trailing zeros dropped down to two (`0.00744`, `5.00`).
 */
function money(n: number | undefined, places: number): string | undefined {
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const fixed = n.toFixed(places);
  return fixed.replace(/(\.\d\d\d*?)0+$/, "$1");
}

/** `pattern` with a trailing `*` matches a prefix; otherwise the whole slug. */
function matches(pattern: string, slug: string): boolean {
  return pattern.endsWith("*")
    ? slug.startsWith(pattern.slice(0, -1))
    : slug === pattern;
}

export const catalog: FleetAdapter["catalog"] = {
  /**
   * `GET /v2/regions`. A region takes a boot script only where its
   * `features` include `metadata` (the audit's gate); `city` is the
   * region's name without its trailing number ("New York 3").
   */
  async locations(ctx: AdapterContext): Promise<CatalogLocation[]> {
    return (await regions(ctx)).map((r) => {
      const loc: CatalogLocation = {
        code: r.slug,
        bootScript: (r.features ?? []).includes("metadata"),
      };
      const city = r.name?.replace(/\s*\d+$/, "").trim();
      if (city) loc.city = city;
      return loc;
    });
  },

  /**
   * `GET /v2/sizes`: USD prices, the same in every region the size lists;
   * a size is in stock where it is `available` and its region is not
   * marked unavailable. The size model has no architecture field: every
   * droplet size is x86 (to be confirmed in Task 19).
   */
  async types(
    ctx: AdapterContext,
    filter: CatalogFilter,
  ): Promise<CatalogType[]> {
    const regionAvailable = new Map(
      (await regions(ctx)).map((r) => [r.slug, r.available]),
    );
    const sizes = await allPages(
      ctx,
      CATALOG_CAP,
      (cursor) => listPage<RawSize>(ctx, "/sizes", "sizes", cursor),
      { complete: "GET /sizes" },
    );
    const out: CatalogType[] = [];
    for (const s of sizes) {
      if (filter.types && !filter.types.some((p) => matches(p, s.slug))) {
        continue;
      }
      const hourly = money(s.price_hourly, 5);
      const monthly = money(s.price_monthly, 2);
      const locations = (s.regions ?? [])
        .filter((code) => !filter.locations || filter.locations.includes(code))
        .map((code) => ({
          code,
          available:
            s.available === undefined
              ? null
              : s.available && regionAvailable.get(code) !== false,
          ...(hourly === undefined ? {} : { hourly }),
          ...(monthly === undefined ? {} : { monthly }),
        }));
      if (locations.length === 0) continue;
      const type: CatalogType = {
        type: s.slug,
        cpus: s.vcpus,
        memoryMb: s.memory,
        arch: "x86",
        locations,
        currency: "USD",
        pricesComplete: true,
      };
      if (typeof s.disk === "number") type.diskGb = s.disk;
      if (s.description) type.family = s.description;
      out.push(type);
    }
    return out;
  },

  /** `GET /v2/account`: `droplet_limit` and `floating_ip_limit` (reserved IPs). */
  async quotas(ctx: AdapterContext): Promise<CatalogQuota[]> {
    const { account } = await api<{
      account: { droplet_limit?: number; floating_ip_limit?: number };
    }>(ctx, "GET", "/account");
    const out: CatalogQuota[] = [];
    if (typeof account.droplet_limit === "number") {
      out.push({ name: "droplets", limit: account.droplet_limit });
    }
    if (typeof account.floating_ip_limit === "number") {
      out.push({ name: "reservedIps", limit: account.floating_ip_limit });
    }
    return out;
  },
};
