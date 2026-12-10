import { ProviderCallError } from "../../shared/classify.js";
import { boundedPages } from "../../shared/paging.js";
import type {
  AdapterContext,
  CatalogFilter,
  CatalogLocation,
  CatalogType,
  FleetAdapter,
} from "../types.js";
import {
  call,
  isObject,
  type Json,
  listPage,
  objectIn,
  str,
  timeOf,
} from "./http.js";

/** The most pages a catalog listing reads (VocaSync's cap). */
export const CATALOG_PAGE_CAP = 20;

async function listAll(
  ctx: AdapterContext,
  path: string,
  key: string,
): Promise<Json[]> {
  const { items } = await boundedPages(
    (cursor) => listPage(ctx, path, key, cursor),
    {
      cap: CATALOG_PAGE_CAP,
      onWarn: (message) => ctx.warn(`GET ${path}: ${message}`),
    },
  );
  return items;
}

const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

const matchesType = (type: string, patterns: string[]) =>
  patterns.some((p) =>
    p.endsWith("*") ? type.startsWith(p.slice(0, -1)) : type === p,
  );

type Deprecation = { announced: number; unavailableAfter: number };

function deprecationOf(v: unknown): Deprecation | undefined {
  if (!isObject(v)) return undefined;
  const announced = timeOf(v.announced);
  const unavailableAfter = timeOf(v.unavailable_after);
  return announced === undefined || unavailableAfter === undefined
    ? undefined
    : { announced, unavailableAfter };
}

/** A price's gross amount (what is billed), as Hetzner's decimal string. */
function gross(v: unknown): string | undefined {
  return isObject(v) ? str(v.gross) : undefined;
}

/**
 * One server type. Per location: `available` as Hetzner reports it ("only
 * an indicator"), except past that location's `unavailable_after`, where
 * Hetzner refuses new servers of the type whatever it says (Plutarc's
 * reading); prices are gross. The type is deprecated when every location
 * it is listed in is, with the latest dates (it is gone everywhere by
 * then); the top-level `deprecation`, which the reference marks
 * deprecated, is the fallback.
 */
function mapType(raw: Json, currency: string, now: number): CatalogType {
  const prices = Array.isArray(raw.prices) ? raw.prices.filter(isObject) : [];
  const listed = Array.isArray(raw.locations)
    ? raw.locations.filter(isObject)
    : [];
  const deprecations: (Deprecation | undefined)[] = [];
  const locations = listed.map((loc) => {
    const code = str(loc.name) ?? "";
    const dep = deprecationOf(loc.deprecation);
    deprecations.push(dep);
    const retired = dep !== undefined && dep.unavailableAfter <= now;
    const price = prices.find((p) => p.location === code);
    const hourly = gross(price?.price_hourly);
    const monthly = gross(price?.price_monthly);
    return {
      code,
      available: loc.available === true && !retired,
      ...(hourly === undefined ? {} : { hourly }),
      ...(monthly === undefined ? {} : { monthly }),
    };
  });
  const everywhere =
    deprecations.length > 0 &&
    deprecations.every((d): d is Deprecation => d !== undefined);
  const deprecation = everywhere
    ? {
        announced: Math.max(...deprecations.map((d) => d.announced)),
        unavailableAfter: Math.max(
          ...deprecations.map((d) => d.unavailableAfter),
        ),
      }
    : deprecationOf(raw.deprecation);
  const memory = num(raw.memory);
  const disk = num(raw.disk);
  const family = str(raw.category);
  return {
    type: str(raw.name) ?? "",
    cpus: num(raw.cores) ?? 0,
    // Hetzner gives memory in GB.
    memoryMb: memory === undefined ? 0 : Math.round(memory * 1024),
    ...(disk === undefined ? {} : { diskGb: disk }),
    arch: raw.architecture === "arm" ? "arm" : "x86",
    ...(family === undefined ? {} : { family }),
    ...(deprecation === undefined ? {} : { deprecation }),
    locations,
    currency,
    pricesComplete: locations.every(
      (l) => l.hourly !== undefined && l.monthly !== undefined,
    ),
  };
}

function narrow(t: CatalogType, filter: CatalogFilter): CatalogType {
  const only = filter.locations;
  return only === undefined
    ? t
    : { ...t, locations: t.locations.filter((l) => only.includes(l.code)) };
}

/**
 * Locations from `/locations`, server types from `/server_types` (every
 * page, bounded), and the currency from `/pricing` (it follows the project
 * owner: EUR or USD). `/datacenters` is gone (410 since 2026-10-01). No
 * limits API, so no `quotas`.
 */
export const catalog: FleetAdapter["catalog"] = {
  async locations(ctx) {
    const raw = await listAll(ctx, "/locations", "locations");
    return raw.map((loc): CatalogLocation => {
      const city = str(loc.city);
      const country = str(loc.country);
      const lat = num(loc.latitude);
      const lon = num(loc.longitude);
      return {
        code: str(loc.name) ?? "",
        ...(city === undefined ? {} : { city }),
        ...(country === undefined ? {} : { country }),
        ...(lat === undefined ? {} : { lat }),
        ...(lon === undefined ? {} : { lon }),
        bootScript: true,
      };
    });
  },

  async types(ctx, filter) {
    const raw = await listAll(ctx, "/server_types", "server_types");
    const pricing = objectIn(await call(ctx, "GET", "/pricing"), "pricing");
    const currency = str(pricing.currency);
    if (!currency) {
      // A price in no known currency is worse than no catalog.
      throw new ProviderCallError({
        status: 0,
        message: "the pricing reply held no currency",
      });
    }
    return raw
      .map((t) => mapType(t, currency, ctx.now))
      .filter((t) => !filter.types || matchesType(t.type, filter.types))
      .map((t) => narrow(t, filter))
      .filter((t) => t.locations.length > 0);
  },
};
