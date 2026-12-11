import { isProviderCallError } from "../../shared/classify.js";
import { malformedReply, type PageOf } from "../../shared/paging.js";
import type { AdapterContext } from "../types.js";
import { classify } from "./errors.js";
import { google } from "./http.js";

/**
 * On-demand machine prices from the Cloud Billing Catalog API
 * (`services.skus.list` on Compute Engine's service, read once per catalog
 * sync): per machine family and region, the one "Instance Core" SKU (per
 * vCPU hour) and the one "Instance Ram" SKU (per GiB hour); a type's
 * hourly price is `cpus × core + memoryMb / 1024 × ram`, in USD, computed
 * exactly. The machine only: the boot disk, external IPv4 and any GPU or
 * local SSD are billed apart, and no sustained-use or committed-use
 * discount is applied.
 *
 * Best effort, never guessed: a family and region without exactly one
 * core and one RAM SKU leave the type unpriced there; shared-core types,
 * types with bundled accelerators or local SSDs, N1's memory-optimized
 * types, and every type when the Billing API refuses (a `SERVICE_DISABLED`
 * project) or its listing is cut stay unpriced. A cut or refused listing
 * warns once; the rest is summed up in one warning that names only what
 * is unexpectedly unpriced. No price warning ever says the type list may
 * be incomplete: a price problem must not keep withdrawn types.
 *
 * UNVERIFIED until the recording run and the live price sample (plan
 * Contract 13): the SKU description patterns below (from the Cloud
 * Billing SKU listing's documented shape and Google's pricing pages' SKU
 * names), the usage units `h` and `GiBy.h`, and the page count.
 */

/** Compute Engine's service id in the Cloud Billing Catalog. */
export const COMPUTE_SERVICE = "6F81-5844-456A";
export const SKUS_URL = `https://cloudbilling.googleapis.com/v1/services/${COMPUTE_SERVICE}/skus`;
/** The largest `pageSize` `services.skus.list` takes. */
export const SKU_PAGE_SIZE = 5000;
/** Pages read of the SKU listing (Compute Engine has tens of thousands). */
export const SKU_PAGE_CAP = 20;

/**
 * Shared-core types: their vCPUs are fractions of a core, billed at their
 * own rates. Unpriced in 0.2.0 (Contract 13: only if a fractional table
 * matches the live sample, which hasn't run).
 */
export const SHARED_CORE = new Set([
  "e2-micro",
  "e2-small",
  "e2-medium",
  "f1-micro",
  "g1-small",
]);

/** A type as pricing needs it, with the regions its zones are in. */
export type PricedType = {
  type: string;
  /** The machine family: the type's prefix before its first `-` (`n2`). */
  family: string;
  cpus: number;
  memoryMb: number;
  /** Shared-core (`isSharedCpu`, or the name table above). */
  sharedCore: boolean;
  /** Bundled GPUs or local SSDs, billed apart: no machine price is the price. */
  bundled: boolean;
  regions: string[];
};

/**
 * An on-demand machine SKU's description: the family it prices (group 1:
 * N1's predefined SKUs; group 2: C2's "Compute optimized"; group 3: any
 * other family's upper-case name, optionally followed by its CPU vendor,
 * as "N2D AMD" or "T2A Arm"), and `Core` or `Ram` (group 4). Anchored, so
 * "Spot Preemptible …", "Commitment …" and "… Custom …", "… Sole Tenancy
 * …", "… Extended …" SKUs never match.
 */
const MACHINE_SKU =
  /^(?:(N1) Predefined Instance|(Compute optimized)(?: Instance)?|([A-Z][A-Z0-9]*)(?: (?:AMD|Arm|Intel))? Instance) (Core|Ram) running in /;

/** The usage unit each kind's price is per (UNVERIFIED). */
const UNIT = { core: "h", ram: "GiBy.h" } as const;

type Kind = keyof typeof UNIT;

/** One machine SKU, as matched: its family (`n2`, `c2`), kind, regions and price. */
type MachineSku = {
  skuId: string;
  family: string;
  kind: Kind;
  regions: string[];
  /** USD per unit, in nanos. */
  nanos: bigint;
};

const NANO = 1_000_000_000n;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A `google.type.Money` as nanos of its currency: `units` (an int64
 * string, absent for 0) plus `nanos` (absent for 0); `undefined` for
 * anything else or a negative amount.
 */
export function moneyNanos(m: unknown): bigint | undefined {
  if (!isObject(m)) return undefined;
  const units = m.units ?? "0";
  const nanos = m.nanos ?? 0;
  const unitsText = typeof units === "number" ? String(units) : units;
  if (typeof unitsText !== "string" || !/^\d+$/.test(unitsText)) {
    return undefined;
  }
  if (
    typeof nanos !== "number" ||
    !Number.isInteger(nanos) ||
    nanos < 0 ||
    nanos >= 1e9
  ) {
    return undefined;
  }
  return BigInt(unitsText) * NANO + BigInt(nanos);
}

/**
 * One SKU as an on-demand machine core or RAM price, or `undefined`:
 * `category.usageType` `OnDemand`, a description `MACHINE_SKU` matches,
 * the kind's usage unit, USD, at least one service region, and a price
 * from the first pricing info's tier starting at 0 (proto3 JSON leaves a
 * zero `startUsageAmount` out).
 */
function machineSku(raw: unknown): MachineSku | undefined {
  if (!isObject(raw)) return undefined;
  const category = isObject(raw.category) ? raw.category : {};
  if (category.usageType !== "OnDemand") return undefined;
  if (typeof raw.description !== "string" || typeof raw.skuId !== "string") {
    return undefined;
  }
  const m = MACHINE_SKU.exec(raw.description);
  if (m === null) return undefined;
  const family = m[1] ? "n1" : m[2] ? "c2" : (m[3] ?? "").toLowerCase();
  const kind: Kind = m[4] === "Core" ? "core" : "ram";
  const regions = Array.isArray(raw.serviceRegions)
    ? raw.serviceRegions.filter(
        (r): r is string => typeof r === "string" && r !== "",
      )
    : [];
  if (regions.length === 0) return undefined;
  const info = Array.isArray(raw.pricingInfo) ? raw.pricingInfo[0] : undefined;
  const expr = isObject(info) ? info.pricingExpression : undefined;
  if (!isObject(expr) || expr.usageUnit !== UNIT[kind]) return undefined;
  const tiers = Array.isArray(expr.tieredRates) ? expr.tieredRates : [];
  const first = tiers.find(
    (t) => isObject(t) && (t.startUsageAmount ?? 0) === 0,
  ) as Json | undefined;
  const price = first?.unitPrice;
  if (!isObject(price)) return undefined;
  if (price.currencyCode !== undefined && price.currencyCode !== "USD") {
    return undefined;
  }
  const nanos = moneyNanos(price);
  if (nanos === undefined) return undefined;
  return { skuId: raw.skuId, family, kind, regions, nanos };
}

/** Rates per `family|kind|region`: one SKU's price, or `null` when several SKUs match. */
export type Rates = Map<string, bigint | null>;

const rateKey = (family: string, kind: Kind, region: string) =>
  `${family}|${kind}|${region}`;

/**
 * A running fold of SKUs into rates, page by page, so no raw page is kept:
 * per key only the first SKU id seen is remembered (a SKU listed twice
 * counts once; another id makes the rate `null`, for good).
 */
export function rateTable(): {
  add(skus: readonly unknown[]): void;
  rates: Rates;
} {
  const firstId = new Map<string, string>();
  const rates: Rates = new Map();
  return {
    rates,
    add(skus) {
      for (const raw of skus) {
        const sku = machineSku(raw);
        if (sku === undefined) continue;
        for (const region of sku.regions) {
          const key = rateKey(sku.family, sku.kind, region);
          const first = firstId.get(key);
          if (first === undefined) {
            firstId.set(key, sku.skuId);
            rates.set(key, sku.nanos);
          } else if (first !== sku.skuId) {
            rates.set(key, null);
          } else if (rates.get(key) !== null) {
            rates.set(key, sku.nanos);
          }
        }
      }
    },
  };
}

/** The rates in a list of SKUs (any order; a SKU listed twice counts once). */
export function ratesOf(skus: readonly unknown[]): Rates {
  const table = rateTable();
  table.add(skus);
  return table.rates;
}

/**
 * How a page walk ended: `last` (a page with no cursor), `fullLast` (the
 * same, but a full page: paging metadata may have gone missing), `cap`
 * (still going after `cap` pages) or `repeat` (a cursor came back).
 */
export type Walk = {
  end: "last" | "fullLast" | "cap" | "repeat";
  pages: number;
  /** Items handed to `fold`, all pages together. */
  items: number;
  /** Items on the last page read. */
  lastItems: number;
};

/**
 * Reads `fetchPage` from the first page (`cursor` undefined), handing each
 * page's items to `fold` as it arrives and keeping none, until a page has
 * no cursor (or an empty one), `cap` pages were read, or a cursor repeats.
 * The caller says what an incomplete walk means (`boundedPages`' rules,
 * without its warning text, which marks a list incomplete).
 */
export async function foldPages<T>(
  fetchPage: (cursor?: string) => Promise<PageOf<T>>,
  opts: { cap: number; pageSize: number },
  fold: (items: T[]) => void,
): Promise<Walk> {
  if (!Number.isInteger(opts.cap) || opts.cap < 1) {
    throw new Error(`a page cap is a positive integer, not ${opts.cap}`);
  }
  const seen = new Set<string>();
  let cursor: string | undefined;
  let items = 0;
  let lastItems = 0;
  for (let pages = 1; pages <= opts.cap; pages++) {
    const page = await fetchPage(cursor);
    lastItems = page.items.length;
    items += lastItems;
    fold(page.items);
    if (page.cursor === undefined || page.cursor === "") {
      const end = lastItems >= opts.pageSize ? "fullLast" : "last";
      return { end, pages, items, lastItems };
    }
    if (seen.has(page.cursor))
      return { end: "repeat", pages, items, lastItems };
    seen.add(page.cursor);
    cursor = page.cursor;
  }
  return { end: "cap", pages: opts.cap, items, lastItems };
}

/**
 * `n` hundred-quintillionths (1e-19) of a dollar as a decimal string,
 * trailing zeros dropped (`"0.06701142"`, `"1"`).
 */
function decimal(n: bigint): string {
  const scale = 10n ** 19n;
  const whole = n / scale;
  const frac = (n % scale).toString().padStart(19, "0").replace(/0+$/, "");
  return frac === "" ? whole.toString() : `${whole}.${frac}`;
}

/**
 * `cpus × core + memoryMb / 1024 × ram`, exactly: the sum is in units of
 * a 1024th of a nano-dollar, and 1/1024 = 5^10 / 10^10, so scaling by
 * 5^10 makes it a whole number of 1e-19 dollars, with no rounding.
 */
export function hourlyOf(
  cpus: number,
  memoryMb: number,
  core: bigint,
  ram: bigint,
): string {
  const per1024 = BigInt(cpus) * core * 1024n + BigInt(memoryMb) * ram;
  return decimal(per1024 * 5n ** 10n);
}

/** One page of the SKU listing. */
async function skuPage(
  ctx: AdapterContext,
  cursor?: string,
): Promise<PageOf<unknown>> {
  const body = await google<unknown>(ctx, SKUS_URL, {
    currencyCode: "USD",
    pageSize: String(SKU_PAGE_SIZE),
    ...(cursor === undefined ? {} : { pageToken: cursor }),
  });
  if (!isObject(body)) throw malformedReply("GET skus: not a SKU list");
  // proto3 JSON leaves an empty `skus` out.
  if (body.skus !== undefined && !Array.isArray(body.skus)) {
    throw malformedReply("GET skus: not a SKU list");
  }
  const items = (body.skus ?? []) as unknown[];
  return typeof body.nextPageToken === "string" && body.nextPageToken !== ""
    ? { items, cursor: body.nextPageToken }
    : { items };
}

/** Why a SKU walk that didn't end on a short last page is taken as cut. */
function cutReason(walk: Walk): string {
  switch (walk.end) {
    case "cap":
      return `was cut at ${walk.pages} pages (the page cap) with pages left`;
    case "repeat":
      return `was cut at ${walk.pages} pages: a page token repeated`;
    default:
      return `ended after ${walk.pages} pages on a full page (${walk.lastItems} SKUs) with no page token, so it may have been cut`;
  }
}

/**
 * The rates of Compute Engine's SKU listing in USD, folded page by page;
 * `undefined` (warned once) when the Billing API refuses or the listing
 * was cut, so nothing is priced from part of it. A full last page with no
 * token counts as cut: a missing second SKU could make an ambiguous price
 * look like one.
 */
export async function readRates(
  ctx: AdapterContext,
): Promise<Rates | undefined> {
  const table = rateTable();
  try {
    const walk = await foldPages(
      (cursor) => skuPage(ctx, cursor),
      { cap: SKU_PAGE_CAP, pageSize: SKU_PAGE_SIZE },
      (items) => table.add(items),
    );
    if (walk.end !== "last") {
      ctx.warn(
        `no GCP prices this sync: the Cloud Billing SKU listing ${cutReason(walk)}, and prices are not built from part of it`,
      );
      return undefined;
    }
    return table.rates;
  } catch (e) {
    if (!isProviderCallError(e)) throw e;
    const hint =
      classify(e) === "credentials"
        ? " (enable the Cloud Billing API, cloudbilling.googleapis.com, in the project, and let the account read it)"
        : "";
    ctx.warn(
      `no GCP prices: the Cloud Billing Catalog API refused${hint}: ${e.code ?? e.status}: ${e.message}`,
    );
    return undefined;
  }
}

/**
 * N1 types priced on N1's predefined SKUs; the rest of N1
 * (`n1-megamem-*`, `n1-ultramem-*`) is billed on Memory-optimized SKUs.
 */
const N1_PREDEFINED = /^n1-(?:standard|highmem|highcpu)-/;

/** At most this many items are named in a warning, then a count. */
const NAMED = 8;

const named = (items: readonly string[]) =>
  items.length <= NAMED
    ? items.join(", ")
    : `${items.slice(0, NAMED).join(", ")} and ${items.length - NAMED} more`;

/**
 * Hourly USD prices per type and region, best effort. Reads the SKU
 * listing only when some type can be priced. Warns at most once more
 * (after a cut or refused listing's own warning), naming only what is
 * unexpectedly unpriced: shared-core and accelerator (bundled) types are
 * unpriced by design, so they are only counted, and alone warn nothing.
 */
export async function hourlyPrices(
  ctx: AdapterContext,
  types: readonly PricedType[],
): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  let unpriced = 0;
  const otherN1: string[] = [];
  const priceable: PricedType[] = [];
  for (const t of types) {
    if (t.sharedCore || t.bundled) unpriced++;
    else if (t.family === "n1" && !N1_PREDEFINED.test(t.type)) {
      unpriced++;
      otherN1.push(t.type);
    } else priceable.push(t);
  }
  const notes: string[] = [];
  if (otherN1.length > 0) {
    notes.push(
      `N1 types other than standard, highmem and highcpu, billed on memory-optimized SKUs, are not priced (${named(otherN1)})`,
    );
  }
  if (priceable.length > 0) {
    const rates = await readRates(ctx);
    if (rates === undefined) unpriced += priceable.length;
    else {
      const missing = new Set<string>();
      const ambiguous = new Set<string>();
      for (const t of priceable) {
        const byRegion = new Map<string, string>();
        for (const region of t.regions) {
          const core = rates.get(rateKey(t.family, "core", region));
          const ram = rates.get(rateKey(t.family, "ram", region));
          const where = `${t.family} in ${region}`;
          if (core === null || ram === null) ambiguous.add(where);
          else if (core === undefined || ram === undefined) missing.add(where);
          else byRegion.set(region, hourlyOf(t.cpus, t.memoryMb, core, ram));
        }
        if (byRegion.size < t.regions.length) unpriced++;
        out.set(t.type, byRegion);
      }
      if (missing.size > 0) {
        notes.push(
          `no on-demand core and RAM SKUs for ${named([...missing].sort())}`,
        );
      }
      if (ambiguous.size > 0) {
        notes.push(
          `more than one on-demand core or RAM SKU for ${named([...ambiguous].sort())}`,
        );
      }
    }
  }
  if (notes.length > 0) {
    ctx.warn(
      `some GCP types are unpriced (${unpriced} in all, shared-core and accelerator types included): ${notes.join("; ")}`,
    );
  }
  return out;
}
