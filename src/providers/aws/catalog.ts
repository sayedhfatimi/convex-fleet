import { boundedPages, completeItems } from "../../shared/paging.js";
import { xmlChild, xmlChildText, xmlItems } from "../../shared/xml.js";
import type {
  AdapterContext,
  CatalogLocation,
  CatalogType,
  FleetAdapter,
} from "../types.js";
import { hourlyPrices } from "./pricing.js";
import {
  checkedRegion,
  ec2,
  ec2Page,
  filterParams,
  HOME_REGION,
  type Params,
  regionOf,
} from "./query.js";
import { quotas } from "./quotas.js";

/** DescribeInstanceTypes takes at most 100 a page; offerings 1000. */
const TYPES_PAGE = 100;
const OFFERINGS_PAGE = 1000;
/** Page caps: 5,000 types, 10,000 offerings per region. */
const TYPES_CAP = 50;
const OFFERINGS_CAP = 10;
/** At most this many types are priced in one sync (one Price List call each). */
const PRICED_CAP = 50;

/**
 * One InstanceTypeInfo as a catalog type without locations, or `undefined`
 * for a type with neither an x86_64 nor an arm64 architecture (Mac hosts).
 * UNVERIFIED element names (no documented example reply; from the
 * InstanceTypeInfo data type): `vCpuInfo/defaultVCpus`,
 * `memoryInfo/sizeInMiB`, `processorInfo/supportedArchitectures`,
 * `instanceStorageInfo/totalSizeInGB`.
 */
function parseType(item: string): Omit<CatalogType, "locations"> | undefined {
  const type = xmlChildText(item, "instanceType");
  if (!type) return undefined;
  const archs = xmlItems(
    xmlChild(item, "processorInfo") ?? "",
    "supportedArchitectures",
  ).map((a) => a.trim());
  const arch = archs.includes("arm64")
    ? "arm"
    : archs.includes("x86_64")
      ? "x86"
      : undefined;
  if (arch === undefined) return undefined;
  const cpus = Number(
    xmlChildText(xmlChild(item, "vCpuInfo") ?? "", "defaultVCpus"),
  );
  const memoryMb = Number(
    xmlChildText(xmlChild(item, "memoryInfo") ?? "", "sizeInMiB"),
  );
  if (!Number.isFinite(cpus) || !Number.isFinite(memoryMb)) return undefined;
  const disk = Number(
    xmlChildText(xmlChild(item, "instanceStorageInfo") ?? "", "totalSizeInGB"),
  );
  return {
    type,
    family: type.split(".")[0] ?? type,
    cpus,
    memoryMb,
    ...(Number.isFinite(disk) && disk > 0 ? { diskGb: disk } : {}),
    arch,
    currency: "USD",
    pricesComplete: false,
  };
}

/** The catalog filter's types as an EC2 `instance-type` filter (wildcards pass through). */
function typeFilter(types: readonly string[] | undefined): Params {
  return types && types.length > 0
    ? filterParams([{ name: "instance-type", values: types }])
    : [];
}

async function regions(ctx: AdapterContext): Promise<CatalogLocation[]> {
  // Enabled regions only (no AllRegions): a disabled one can't be used.
  const doc = await ec2(ctx, HOME_REGION, "DescribeRegions", []);
  return xmlItems(doc, "regionInfo")
    .map((r) => xmlChildText(r, "regionName") ?? "")
    .filter((code) => code !== "")
    .map((code) => ({ code, bootScript: true }));
}

/**
 * The specs of every type the filter names, in one listing: with
 * `IncludeUnsupportedInRegion`, the home region describes types offered
 * anywhere.
 */
async function typeSpecs(
  ctx: AdapterContext,
  types: readonly string[] | undefined,
): Promise<Map<string, Omit<CatalogType, "locations">>> {
  // A cut catalog would read as types withdrawn: it throws instead.
  const items = completeItems(
    await boundedPages(
      (cursor) =>
        ec2Page(ctx, HOME_REGION, "DescribeInstanceTypes", "instanceTypeSet", [
          ["IncludeUnsupportedInRegion", "true"],
          ...typeFilter(types),
          ["MaxResults", String(TYPES_PAGE)],
          ...(cursor ? ([["NextToken", cursor]] as Params) : []),
        ]),
      { cap: TYPES_CAP, onWarn: ctx.warn },
    ),
    "DescribeInstanceTypes",
  );
  const out = new Map<string, Omit<CatalogType, "locations">>();
  for (const item of items) {
    const t = parseType(item);
    if (t !== undefined) out.set(t.type, t);
  }
  return out;
}

/** The types offered in one region (DescribeInstanceTypeOfferings, LocationType region). */
async function offered(
  ctx: AdapterContext,
  region: string,
  types: readonly string[] | undefined,
): Promise<Set<string>> {
  const items = completeItems(
    await boundedPages(
      (cursor) =>
        ec2Page(
          ctx,
          region,
          "DescribeInstanceTypeOfferings",
          "instanceTypeOfferingSet",
          [
            ["LocationType", "region"],
            ...typeFilter(types),
            ["MaxResults", String(OFFERINGS_PAGE)],
            ...(cursor ? ([["NextToken", cursor]] as Params) : []),
          ],
        ),
      { cap: OFFERINGS_CAP, onWarn: ctx.warn },
    ),
    `DescribeInstanceTypeOfferings in ${region}`,
  );
  return new Set(
    items
      .map((o) => xmlChildText(o, "instanceType") ?? "")
      .filter((t) => t !== ""),
  );
}

export const catalog: FleetAdapter["catalog"] = {
  locations: regions,

  /**
   * Specs once (home region), the offerings of each region, and prices for
   * the declared types only. `available` is always `null`: AWS has no stock
   * signal, an offering is not capacity. A type offered in none of the
   * regions is left out. A type's prices are complete when every region
   * it is offered in has one.
   */
  async types(ctx, filter) {
    // A filter's codes become host names: checked before the first request.
    const codes =
      filter.locations?.map((l) => checkedRegion(l, "catalog")) ??
      (await regions(ctx)).map((l) => l.code);
    const specs = await typeSpecs(ctx, filter.types);
    const where = new Map<string, string[]>();
    for (const region of codes) {
      for (const type of await offered(ctx, region, filter.types)) {
        if (!specs.has(type)) continue;
        where.set(type, [...(where.get(type) ?? []), region]);
      }
    }
    const names = [...where.keys()].sort();
    let prices = new Map<string, Map<string, string>>();
    if (filter.types === undefined || filter.types.length === 0) {
      ctx.warn(
        "the AWS catalog prices only declared types; this account's catalog declares none, so it has no prices",
      );
    } else {
      if (names.length > PRICED_CAP) {
        ctx.warn(
          `${names.length} AWS types match; prices are fetched for the first ${PRICED_CAP} only`,
        );
      }
      prices = await hourlyPrices(ctx, names.slice(0, PRICED_CAP), codes);
    }
    return names.map((name) => {
      const spec = specs.get(name) as Omit<CatalogType, "locations">;
      const priced = prices.get(name);
      const locations = (where.get(name) ?? []).map((code) => {
        const hourly = priced?.get(code);
        return {
          code,
          available: null,
          ...(hourly !== undefined ? { hourly } : {}),
        };
      });
      // Complete once every location has a price, as on the other
      // providers: a live sample matched AWS's public price data (Task 19).
      return {
        ...spec,
        locations,
        pricesComplete: locations.every((l) => l.hourly !== undefined),
      };
    });
  },

  async quotas(ctx, location) {
    return quotas(ctx, regionOf(location, "quotas"));
  },
};
