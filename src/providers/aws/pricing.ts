import { isProviderCallError } from "../../shared/classify.js";
import { boundedPages, MAY_BE_INCOMPLETE } from "../../shared/paging.js";
import type { AdapterContext } from "../types.js";
import { awsJson, HOME_REGION, type JsonApi } from "./query.js";

/**
 * On-demand Linux prices from the Price List Query API (`GetProducts` on
 * `api.pricing.us-east-1.amazonaws.com`, target
 * `AWSPriceListService.GetProducts`, awsJson1_1; botocore
 * `pricing/2017-10-15` metadata). USD, hourly; AWS has no monthly price.
 *
 * UNVERIFIED (prove in Task 19): the filter set below is not officially
 * documented for "on-demand Linux, shared tenancy"; `regionCode` in a
 * product's attributes is not in the documented example (which shows only
 * `location`). Prices are best effort: a type whose products don't give one
 * unambiguous price per region gets none there.
 */

const api: JsonApi = {
  service: "pricing",
  region: HOME_REGION,
  host: `api.pricing.${HOME_REGION}.amazonaws.com`,
  targetPrefix: "AWSPriceListService",
};

const PAGE_CAP = 10;

/** The filters for one type's on-demand Linux, shared-tenancy price. */
function filtersFor(type: string) {
  const term = (Field: string, Value: string) => ({
    Type: "TERM_MATCH",
    Field,
    Value,
  });
  return [
    term("instanceType", type),
    term("operatingSystem", "Linux"),
    term("tenancy", "Shared"),
    term("preInstalledSw", "NA"),
    term("capacitystatus", "Used"),
  ];
}

/** A decimal string without trailing zeros (`"0.0416000000"` → `"0.0416"`). */
function tidy(price: string): string {
  if (!price.includes(".")) return price;
  return price.replace(/0+$/, "").replace(/\.$/, "");
}

/** The region and hourly USD price of one PriceList entry, if it gives exactly one. */
function priceOf(
  entry: string,
): { region: string; hourly: string } | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(entry);
  } catch {
    return undefined;
  }
  const d = doc as {
    product?: { attributes?: Record<string, unknown> };
    terms?: {
      OnDemand?: Record<string, { priceDimensions?: Record<string, unknown> }>;
    };
  };
  const region = d.product?.attributes?.regionCode;
  if (typeof region !== "string") return undefined;
  const dims = Object.values(d.terms?.OnDemand ?? {}).flatMap((t) =>
    Object.values(t.priceDimensions ?? {}),
  ) as { unit?: unknown; pricePerUnit?: { USD?: unknown } }[];
  const hourly = dims.filter(
    (p) => p.unit === "Hrs" && typeof p.pricePerUnit?.USD === "string",
  );
  if (hourly.length !== 1) return undefined;
  const usd = hourly[0]?.pricePerUnit?.USD as string;
  if (!/^\d+(\.\d+)?$/.test(usd)) return undefined;
  return { region, hourly: tidy(usd) };
}

/**
 * Hourly USD prices for each type in each of `regions`, best effort: a
 * failed call or a price list cut short is warned about (the type gets no
 * prices), never thrown.
 */
export async function hourlyPrices(
  ctx: AdapterContext,
  types: readonly string[],
  regions: readonly string[],
): Promise<Map<string, Map<string, string>>> {
  const wanted = new Set(regions);
  const out = new Map<string, Map<string, string>>();
  for (const type of types) {
    let entries: string[];
    // A walk cut short prices this type nowhere (a page not read could make
    // a price ambiguous), and its warning leaves out the phrase that keeps
    // the catalog sync from removing withdrawn types: the types are whole.
    let cut: string | undefined;
    try {
      ({ items: entries } = await boundedPages(
        async (cursor) => {
          const reply = (await awsJson(ctx, api, "GetProducts", {
            ServiceCode: "AmazonEC2",
            FormatVersion: "aws_v1",
            MaxResults: 100,
            Filters: filtersFor(type),
            ...(cursor ? { NextToken: cursor } : {}),
          })) as { PriceList?: unknown; NextToken?: unknown };
          const list = Array.isArray(reply.PriceList)
            ? reply.PriceList.filter((p): p is string => typeof p === "string")
            : [];
          return {
            items: list,
            ...(typeof reply.NextToken === "string"
              ? { cursor: reply.NextToken }
              : {}),
          };
        },
        {
          cap: PAGE_CAP,
          onWarn: (m) => {
            cut = m.replace(`, ${MAY_BE_INCOMPLETE}`, "");
          },
        },
      ));
    } catch (e) {
      if (!isProviderCallError(e)) throw e;
      ctx.warn(`no AWS prices for ${type}: ${e.message}`);
      continue;
    }
    if (cut !== undefined) {
      ctx.warn(
        `no AWS prices for ${type}: its price list was cut short (${cut})`,
      );
      continue;
    }
    const byRegion = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const entry of entries) {
      const p = priceOf(entry);
      if (p === undefined || !wanted.has(p.region)) continue;
      const seen = byRegion.get(p.region);
      if (seen !== undefined && seen !== p.hourly) ambiguous.add(p.region);
      byRegion.set(p.region, p.hourly);
    }
    for (const region of ambiguous) byRegion.delete(region);
    out.set(type, byRegion);
  }
  return out;
}
