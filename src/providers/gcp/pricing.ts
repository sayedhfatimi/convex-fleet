import { isProviderCallError } from "../../shared/classify.js";
import { boundedPages, malformedReply } from "../../shared/paging.js";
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
 * types with bundled accelerators or local SSDs, and every type when the
 * Billing API refuses (a `SERVICE_DISABLED` project) or its listing is cut
 * stay unpriced, with one warning.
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

/** The rates in a list of SKUs (any order; a SKU listed twice counts once). */
export function ratesOf(skus: readonly unknown[]): Rates {
  const ids = new Map<string, Set<string>>();
  const rates: Rates = new Map();
  for (const raw of skus) {
    const sku = machineSku(raw);
    if (sku === undefined) continue;
    for (const region of sku.regions) {
      const key = rateKey(sku.family, sku.kind, region);
      const seen = ids.get(key) ?? new Set<string>();
      seen.add(sku.skuId);
      ids.set(key, seen);
      rates.set(key, seen.size === 1 ? sku.nanos : null);
    }
  }
  return rates;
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

/**
 * Every SKU of Compute Engine's listing, in USD; `undefined` (warned
 * once) when the Billing API refuses or the listing was cut, so nothing
 * is priced from part of it.
 */
export async function readSkus(
  ctx: AdapterContext,
): Promise<unknown[] | undefined> {
  const cut: string[] = [];
  try {
    const listed = await boundedPages(
      async (cursor) => {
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
        return typeof body.nextPageToken === "string" &&
          body.nextPageToken !== ""
          ? { items, cursor: body.nextPageToken }
          : { items };
      },
      {
        cap: SKU_PAGE_CAP,
        onWarn: (m) => cut.push(m),
        pageSize: SKU_PAGE_SIZE,
      },
    );
    if (!listed.complete) {
      ctx.warn(
        `no GCP prices: the Cloud Billing SKU listing ${cut.join("; ")}, and prices are not built from part of it`,
      );
      return undefined;
    }
    for (const m of cut) ctx.warn(`the Cloud Billing SKU listing: ${m}`);
    return listed.items;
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

/** At most this many items are named in a warning, then a count. */
const NAMED = 8;

const named = (items: readonly string[]) =>
  items.length <= NAMED
    ? items.join(", ")
    : `${items.slice(0, NAMED).join(", ")} and ${items.length - NAMED} more`;

/**
 * Hourly USD prices per type and region, best effort. Reads the SKU
 * listing only when some type can be priced; warns once naming what is
 * left unpriced and why.
 */
export async function hourlyPrices(
  ctx: AdapterContext,
  types: readonly PricedType[],
): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  const shared = types.filter((t) => t.sharedCore).map((t) => t.type);
  const bundled = types
    .filter((t) => !t.sharedCore && t.bundled)
    .map((t) => t.type);
  const priceable = types.filter((t) => !t.sharedCore && !t.bundled);
  const notes: string[] = [];
  if (shared.length > 0) {
    notes.push(`shared-core types are not priced yet (${named(shared)})`);
  }
  if (bundled.length > 0) {
    notes.push(
      `types with bundled GPUs or local SSDs, billed apart, are not priced (${named(bundled)})`,
    );
  }
  if (priceable.length > 0) {
    const skus = await readSkus(ctx);
    if (skus !== undefined) {
      const rates = ratesOf(skus);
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
    ctx.warn(`some GCP types are unpriced: ${notes.join("; ")}`);
  }
  return out;
}
