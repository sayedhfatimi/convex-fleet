import type {
  AdapterContext,
  CatalogFilter,
  CatalogLocation,
  CatalogType,
  FleetAdapter,
} from "../types.js";
import { listAll } from "./http.js";

/**
 * The catalog: `/regions` (capabilities; no coordinates are published),
 * `/linode/types` (USD, a default `price` and `region_prices` overrides)
 * and `/regions/availability` (`{ region, plan, available }`). Linode has
 * no limits API, so there is no `quotas`.
 */
type Region = {
  id: string;
  label?: string;
  country?: string;
  capabilities?: string[];
};

type Price = { hourly?: number | null; monthly?: number | null };

type LinodeType = {
  id: string;
  class?: string;
  vcpus: number;
  memory: number;
  disk?: number;
  price?: Price | null;
  region_prices?: (Price & { id: string })[] | null;
};

type Availability = { region: string; plan: string; available: boolean };

/** Regions where Linodes can be created. */
const offersLinodes = (r: Region) => (r.capabilities ?? []).includes("Linodes");

function toLocation(r: Region): CatalogLocation {
  // `label` is "City, State" (or "City, Country").
  const city = r.label?.split(",")[0]?.trim();
  return {
    code: r.id,
    ...(city ? { city } : {}),
    ...(r.country ? { country: r.country.toUpperCase() } : {}),
    // Boot scripts go through the Metadata service, which only regions with
    // the `Metadata` capability have.
    bootScript: (r.capabilities ?? []).includes("Metadata"),
  };
}

/** A catalog listing must be whole: a cut one throws (types would read as withdrawn). */
const WHOLE = { complete: true };

async function regions(ctx: AdapterContext): Promise<Region[]> {
  return (await listAll<Region>(ctx, "/regions", undefined, WHOLE)).filter(
    offersLinodes,
  );
}

/**
 * Classes sold only in some regions, and the region capability that
 * offers each (`get-linode-types`, `class`). Every other class is offered
 * wherever Linodes are.
 */
const CLASS_CAPABILITY: Readonly<Record<string, string>> = {
  premium: "Premium Plans",
  gpu: "GPU Linodes",
  accelerated: "Accelerated",
};

function offers(r: Region, t: LinodeType): boolean {
  const cls = t.class;
  if (cls === undefined || !Object.hasOwn(CLASS_CAPABILITY, cls)) return true;
  return (r.capabilities ?? []).includes(CLASS_CAPABILITY[cls] as string);
}

const matchesType = (type: string, patterns: string[]) =>
  patterns.some((p) =>
    p.endsWith("*") ? type.startsWith(p.slice(0, -1)) : type === p,
  );

/** A number as the provider sent it, as a decimal string. */
const money = (n: number | null | undefined) =>
  typeof n === "number" && Number.isFinite(n) ? String(n) : undefined;

async function types(
  ctx: AdapterContext,
  filter: CatalogFilter,
): Promise<CatalogType[]> {
  const all = await listAll<LinodeType>(ctx, "/linode/types", undefined, WHOLE);
  const where = (await regions(ctx)).filter(
    (r) => filter.locations === undefined || filter.locations.includes(r.id),
  );
  const stock = new Map<string, boolean>();
  for (const a of await listAll<Availability>(
    ctx,
    "/regions/availability",
    undefined,
    WHOLE,
  )) {
    stock.set(`${a.region}\u0000${a.plan}`, a.available);
  }
  return (
    all
      .filter(
        (t) => filter.types === undefined || matchesType(t.id, filter.types),
      )
      .map((t) => {
        const locations = where
          .filter((r) => offers(r, t))
          .map((r) => {
            // A region price overrides the default where Linode lists one.
            const price =
              t.region_prices?.find((p) => p.id === r.id) ?? t.price;
            const hourly = money(price?.hourly);
            // `monthly` is null for an hourly-only type.
            const monthly = money(price?.monthly);
            return {
              code: r.id,
              // Not listed: unknown, never "available".
              available: stock.get(`${r.id}\u0000${t.id}`) ?? null,
              ...(hourly === undefined ? {} : { hourly }),
              ...(monthly === undefined ? {} : { monthly }),
            };
          });
        return {
          type: t.id,
          cpus: t.vcpus,
          memoryMb: t.memory,
          ...(typeof t.disk === "number"
            ? { diskGb: Math.round(t.disk / 1024) }
            : {}),
          // Linode sells no Arm plans.
          arch: "x86" as const,
          ...(t.class ? { family: t.class } : {}),
          locations,
          currency: "USD",
          pricesComplete: locations.every((l) => l.hourly !== undefined),
        };
      })
      // A type offered in none of the (filtered) regions is not listed.
      .filter((t) => t.locations.length > 0)
  );
}

export function catalog(): FleetAdapter["catalog"] {
  return {
    locations: async (ctx) => (await regions(ctx)).map(toLocation),
    types,
  };
}
