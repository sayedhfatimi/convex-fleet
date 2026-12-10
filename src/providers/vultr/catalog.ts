import type { CatalogLocation, CatalogType, FleetAdapter } from "../types.js";
import { call, listAll } from "./http.js";

/** A Vultr region (list-regions). No coordinates are given. */
type VultrRegion = {
  id: string;
  city?: string;
  country?: string;
  continent?: string;
};

type Cost = { monthly_cost?: number; hourly_cost?: number };

/** A Vultr plan (list-plans): prices in USD, per region in `location_cost`. */
type VultrPlan = Cost & {
  id: string;
  vcpu_count: number;
  ram: number;
  disk?: number;
  type?: string;
  locations?: string[];
  location_cost?: Record<string, Cost>;
};

const matchesType = (type: string, patterns: string[]) =>
  patterns.some((p) =>
    p.endsWith("*") ? type.startsWith(p.slice(0, -1)) : type === p,
  );

/** A provider number as a decimal string (never exponent notation). */
function decimal(n: number | undefined): string | undefined {
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const s = String(n);
  return /e/i.test(s) ? n.toFixed(10).replace(/\.?0+$/, "") : s;
}

export function catalog(): FleetAdapter["catalog"] {
  return {
    /** Vultr documents no location gate for user data, so every region takes a boot script. */
    async locations(ctx) {
      const regions = await listAll<VultrRegion>(
        ctx,
        "/regions",
        "regions",
        {},
        { complete: true },
      );
      return regions.map((r) => {
        const out: CatalogLocation = { code: r.id, bootScript: true };
        if (r.city) out.city = r.city;
        if (r.country) out.country = r.country;
        if (r.continent) out.continent = r.continent;
        return out;
      });
    },

    /**
     * Every plan type (`type=all`), narrowed by the filter. Stock is the
     * region's `available_plans` (one call per region in use); a plan only in
     * `available_vpc_only_plans` counts as out of stock, since a create here
     * asks for a public address.
     */
    async types(ctx, filter) {
      const plans = await listAll<VultrPlan>(
        ctx,
        "/plans",
        "plans",
        { type: "all" },
        { complete: true },
      );
      const chosen = plans
        .filter((p) => !filter.types || matchesType(p.id, filter.types))
        .map((p) => ({
          plan: p,
          codes: (p.locations ?? []).filter(
            (code) => !filter.locations || filter.locations.includes(code),
          ),
        }))
        .filter((c) => c.codes.length > 0);

      const stock = new Map<string, Set<string>>();
      for (const code of new Set(chosen.flatMap((c) => c.codes))) {
        const reply = await call<{ available_plans?: string[] }>(
          ctx,
          "GET",
          `/regions/${encodeURIComponent(code)}/availability`,
          { query: { type: "all" } },
        );
        stock.set(code, new Set(reply?.available_plans ?? []));
      }

      return chosen.map(({ plan, codes }): CatalogType => {
        const locations = codes.map((code) => {
          const cost = plan.location_cost?.[code] ?? plan;
          const hourly = decimal(cost.hourly_cost);
          const monthly = decimal(cost.monthly_cost);
          return {
            code,
            available: stock.get(code)?.has(plan.id) ?? null,
            ...(hourly === undefined ? {} : { hourly }),
            ...(monthly === undefined ? {} : { monthly }),
          };
        });
        const out: CatalogType = {
          type: plan.id,
          cpus: plan.vcpu_count,
          memoryMb: plan.ram,
          // Vultr's plan model has no architecture field; every documented
          // plan type is x86 (unverified, Task 19).
          arch: "x86",
          locations,
          currency: "USD",
          pricesComplete: locations.every(
            (l) => l.hourly !== undefined && l.monthly !== undefined,
          ),
        };
        if (typeof plan.disk === "number") out.diskGb = plan.disk;
        if (plan.type) out.family = plan.type;
        return out;
      });
    },
  };
}
