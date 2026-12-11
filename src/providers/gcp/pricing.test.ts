/**
 * GCP prices from the Cloud Billing Catalog over `test/gcp.ts`'s stub.
 *
 * Fixtures (`test/fixtures/gcp/`) are built from the documented fields of
 * the Cloud Billing Catalog API reference (`services.skus.list`, the `Sku`,
 * `Category`, `PricingInfo`, `PricingExpression`, `TierRate` and
 * `google.type.Money` messages, read 2026-12-11), not recorded:
 * UNVERIFIED until the recording run replaces them (plan Contract 17 (a)
 * fallback). The descriptions follow the SKU names Google's pricing pages
 * use; the prices are obviously sample values, not Google's.
 * - `servicesSkusList`: one page of Compute Engine SKUs (service
 *   `6F81-5844-456A`): E2, N1 predefined and N2 core and RAM SKUs per
 *   region, one E2 pair covering two regions, a RAM SKU with its zero
 *   `startUsageAmount` left out (proto3 JSON), two N2 RAM SKUs for
 *   `europe-west4` (ambiguous), a T2A core with no RAM (missing), an A2
 *   pair, and SKUs that must never match: Spot, a commitment, sole
 *   tenancy, custom, extended memory, a GPU.
 * - Errors (`googleError`) are Google's JSON error shape, with an
 *   `ErrorInfo` for `SERVICE_DISABLED`.
 */
import { describe, expect, test } from "vitest";
import { type Expected, fx, googleError, stub } from "../../../test/gcp.js";
import { MAY_BE_INCOMPLETE } from "../../shared/paging.js";
import {
  hourlyOf,
  hourlyPrices,
  moneyNanos,
  type PricedType,
  ratesOf,
  SKU_PAGE_CAP,
  SKU_PAGE_SIZE,
} from "./pricing.js";

const HOST = "cloudbilling.googleapis.com";
const PATH = "/v1/services/6F81-5844-456A/skus";

const skus = (over: Partial<Expected> = {}, pageToken?: string): Expected => ({
  method: "GET",
  host: HOST,
  path: PATH,
  query: {
    currencyCode: "USD",
    pageSize: "5000",
    ...(pageToken === undefined ? {} : { pageToken }),
  },
  reply: "servicesSkusList",
  ...over,
});

const type = (over: Partial<PricedType> & { type: string }): PricedType => ({
  family: over.type.split("-")[0] as string,
  cpus: 2,
  memoryMb: 8192,
  sharedCore: false,
  bundled: false,
  regions: ["us-central1"],
  ...over,
});

const skuList = () => (fx("servicesSkusList") as { skus: unknown[] }).skus;

describe("exact prices", () => {
  test("Money as nanos", () => {
    expect(
      moneyNanos({ currencyCode: "USD", units: "0", nanos: 21811590 }),
    ).toBe(21811590n);
    expect(moneyNanos({ units: "2", nanos: 933908000 })).toBe(2933908000n);
    // proto3 JSON leaves zero fields out.
    expect(moneyNanos({ nanos: 5 })).toBe(5n);
    expect(moneyNanos({ units: "3" })).toBe(3000000000n);
    expect(moneyNanos({})).toBe(0n);
    for (const bad of [
      { units: "-1" },
      { nanos: -5 },
      { nanos: 1e9 },
      { nanos: 0.5 },
      { units: "1.5" },
      null,
      "0.1",
    ]) {
      expect(moneyNanos(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  test("cpus × core + GiB × RAM, with no float drift", () => {
    // 2 × 0.031611 + 8 × 0.004237; in floats this is 0.09711800000000001.
    expect(2 * 0.031611 + 8 * 0.004237).not.toBe(0.097118);
    expect(hourlyOf(2, 8192, 31611000n, 4237000n)).toBe("0.097118");
    expect(hourlyOf(2, 8192, 21811590n, 2923530n)).toBe("0.06701142");
    // 3.75 GiB: 0.031611 + 3.75 × 0.004237.
    expect(hourlyOf(1, 3840, 31611000n, 4237000n)).toBe("0.04749975");
    // A memory size that isn't a whole GiB keeps every digit.
    expect(hourlyOf(1, 1, 0n, 1n)).toBe("0.0000000000009765625");
    expect(hourlyOf(1, 0, 3000000000n, 0n)).toBe("3");
    expect(hourlyOf(0, 0, 1n, 1n)).toBe("0");
  });
});

describe("SKU matching", () => {
  test("on-demand core and RAM SKUs, per family and region", () => {
    const rates = ratesOf(skuList());
    expect(Object.fromEntries(rates)).toEqual({
      // One SKU covering two regions.
      "e2|core|us-central1": 21811590n,
      "e2|core|us-east1": 21811590n,
      "e2|ram|us-central1": 2923530n,
      "e2|ram|us-east1": 2923530n,
      "e2|core|europe-west4": 24009000n,
      "e2|ram|europe-west4": 3218000n,
      // N1's predefined SKUs.
      "n1|core|us-central1": 31611000n,
      "n1|ram|us-central1": 4237000n,
      "n2|core|us-central1": 31611000n,
      "n2|ram|us-central1": 4237000n,
      "n2|core|europe-west4": 34783000n,
      // Two RAM SKUs: ambiguous.
      "n2|ram|europe-west4": null,
      "t2a|core|us-central1": 30800000n,
      "a2|core|us-central1": 31611000n,
      "a2|ram|us-central1": 4237000n,
    });
  });

  test("a SKU listed twice counts once; another SKU for the same place is ambiguous", () => {
    const [core] = skuList() as Record<string, unknown>[];
    expect(Object.fromEntries(ratesOf([core, core]))).toEqual({
      "e2|core|us-central1": 21811590n,
      "e2|core|us-east1": 21811590n,
    });
    // The same price under another SKU id still isn't "exactly one".
    const twin = { ...core, skuId: "0001-AAAA-9999" };
    expect(ratesOf([core, twin]).get("e2|core|us-central1")).toBe(null);
  });

  test("vendor words and C2's description match; the wrong unit, currency or tier doesn't", () => {
    const sku = (
      description: string,
      unit = "h",
      price: object = { currencyCode: "USD", units: "0", nanos: 1000 },
      tiers?: object[],
    ) => ({
      skuId: description,
      description,
      category: { usageType: "OnDemand" },
      serviceRegions: ["us-central1"],
      pricingInfo: [
        {
          pricingExpression: {
            usageUnit: unit,
            tieredRates: tiers ?? [{ startUsageAmount: 0, unitPrice: price }],
          },
        },
      ],
    });
    const keys = (s: object[]) => [...ratesOf(s).keys()];
    expect(
      keys([
        sku("N2D AMD Instance Core running in Americas"),
        sku("T2A Arm Instance Ram running in Americas", "GiBy.h"),
        sku("Compute optimized Core running in Americas"),
        sku("Compute optimized Instance Ram running in Americas", "GiBy.h"),
      ]),
    ).toEqual([
      "n2d|core|us-central1",
      "t2a|ram|us-central1",
      "c2|core|us-central1",
      "c2|ram|us-central1",
    ]);
    expect(
      keys([
        sku("E2 Instance Ram running in Americas", "h"),
        sku("E2 Instance Core running in Americas", "GiBy.h"),
        sku("N2 Instance Core running in Americas", "h", {
          currencyCode: "EUR",
          nanos: 1,
        }),
        sku("N2 Instance Ram running in Americas", "GiBy.h", {}, [
          { startUsageAmount: 100, unitPrice: { nanos: 1 } },
        ]),
        sku("Memory-optimized Instance Core running in Americas"),
        sku("Preemptible N1 Predefined Instance Core running in Americas"),
        sku("N1 Instance Core running in Americas, Custom"),
      ]),
    ).toEqual(["n1|core|us-central1"]);
    // A tier list whose zero tier leaves `startUsageAmount` out is read.
    expect(
      ratesOf([
        sku("E2 Instance Core running in Americas", "h", {}, [
          { unitPrice: { nanos: 7 } },
          { startUsageAmount: 10, unitPrice: { nanos: 3 } },
        ]),
      ]).get("e2|core|us-central1"),
    ).toBe(7n);
  });
});

describe("hourlyPrices", () => {
  test("prices per type and region; missing and ambiguous SKUs leave it unpriced, warned once", async () => {
    const s = stub([skus()]);
    const prices = await hourlyPrices(s.ctx, [
      type({ type: "e2-standard-2", regions: ["us-central1", "europe-west4"] }),
      type({
        type: "n1-standard-1",
        cpus: 1,
        memoryMb: 3840,
        regions: ["us-central1", "europe-west4"],
      }),
      type({ type: "n2-standard-2", regions: ["us-central1", "europe-west4"] }),
      type({ type: "t2a-standard-1", cpus: 1, memoryMb: 4096 }),
    ]);
    expect(
      Object.fromEntries(
        [...prices].map(([t, m]) => [t, Object.fromEntries(m)]),
      ),
    ).toEqual({
      "e2-standard-2": {
        "us-central1": "0.06701142",
        "europe-west4": "0.073762",
      },
      "n1-standard-1": { "us-central1": "0.04749975" },
      "n2-standard-2": { "us-central1": "0.097118" },
      "t2a-standard-1": {},
    });
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toContain(
      "no on-demand core and RAM SKUs for n1 in europe-west4, t2a in us-central1",
    );
    expect(s.warnings[0]).toContain(
      "more than one on-demand core or RAM SKU for n2 in europe-west4",
    );
  });

  test("shared-core and bundled types are unpriced, and alone read no SKUs", async () => {
    const s = stub([]);
    const prices = await hourlyPrices(s.ctx, [
      type({ type: "e2-micro", sharedCore: true }),
      type({ type: "a2-highgpu-1g", bundled: true }),
    ]);
    expect(prices.size).toBe(0);
    // Expected to be unpriced: no warning at every sync.
    expect(s.warnings).toEqual([]);
    expect(await hourlyPrices(stub([]).ctx, [])).toEqual(new Map());
  });

  test("the warning names only unexpected gaps, with a count of every unpriced type", async () => {
    const s = stub([skus()]);
    await hourlyPrices(s.ctx, [
      type({ type: "e2-micro", sharedCore: true }),
      type({ type: "a2-highgpu-1g", bundled: true }),
      type({ type: "e2-standard-2" }),
      type({ type: "t2a-standard-1", cpus: 1, memoryMb: 4096 }),
    ]);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toMatch(/^some GCP types are unpriced \(3 in all/);
    expect(s.warnings[0]).toContain(
      "no on-demand core and RAM SKUs for t2a in us-central1",
    );
    expect(s.warnings[0]).not.toContain("e2-micro");
    expect(s.warnings[0]).not.toContain("a2-highgpu-1g");
  });

  test("N1 is priced on its predefined SKUs only for standard, highmem and highcpu", async () => {
    const s = stub([skus()]);
    const prices = await hourlyPrices(s.ctx, [
      type({ type: "n1-highmem-2", cpus: 2, memoryMb: 13312 }),
      type({ type: "n1-highcpu-2", cpus: 2, memoryMb: 1843 }),
      // Billed on Memory-optimized SKUs, not N1 Predefined.
      type({ type: "n1-megamem-96", cpus: 96, memoryMb: 1468006 }),
      type({ type: "n1-ultramem-40", cpus: 40, memoryMb: 984064 }),
    ]);
    expect(prices.get("n1-highmem-2")?.get("us-central1")).toBe(
      hourlyOf(2, 13312, 31611000n, 4237000n),
    );
    expect(prices.get("n1-highcpu-2")?.get("us-central1")).toBe(
      hourlyOf(2, 1843, 31611000n, 4237000n),
    );
    expect(prices.get("n1-megamem-96")?.size ?? 0).toBe(0);
    expect(prices.get("n1-ultramem-40")?.size ?? 0).toBe(0);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toContain("n1-megamem-96");
    expect(s.warnings[0]).toContain("n1-ultramem-40");
    expect(s.warnings[0]).not.toContain("n1-highmem-2");
  });

  test("SKUs fold across pages: a second SKU on a later page makes the price ambiguous", async () => {
    const list = skuList() as Record<string, unknown>[];
    const twin = { ...list[1], skuId: "0001-AAAA-9999" };
    const s = stub([
      skus({ reply: { skus: list, nextPageToken: "p2" } }),
      skus({ reply: { skus: [twin] } }, "p2"),
    ]);
    const prices = await hourlyPrices(s.ctx, [type({ type: "e2-standard-2" })]);
    expect(prices.get("e2-standard-2")?.get("us-central1")).toBeUndefined();
    expect(s.warnings[0]).toContain(
      "more than one on-demand core or RAM SKU for e2 in us-central1",
    );
  });

  test("follows the page token", async () => {
    const s = stub([
      skus({ reply: { skus: skuList().slice(0, 1), nextPageToken: "p2" } }),
      // proto3 JSON leaves an empty `skus` and the last token out.
      skus({ reply: {} }, "p2"),
    ]);
    const prices = await hourlyPrices(s.ctx, [type({ type: "e2-standard-2" })]);
    // The RAM SKU was never listed: unpriced.
    expect(prices.get("e2-standard-2")?.size).toBe(0);
    expect(s.left()).toBe(0);
  });

  test("a listing cut at the page cap prices nothing", async () => {
    const script = Array.from({ length: SKU_PAGE_CAP }, (_, i) =>
      skus(
        { reply: { skus: skuList(), nextPageToken: `p${i + 1}` } },
        i === 0 ? undefined : `p${i}`,
      ),
    );
    const s = stub(script);
    const prices = await hourlyPrices(s.ctx, [type({ type: "e2-standard-2" })]);
    expect(prices.size).toBe(0);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toMatch(
      /^no GCP prices this sync: the Cloud Billing SKU listing was cut at 20 pages/,
    );
    // A price problem never marks the catalog's type listing incomplete.
    expect(s.warnings[0]).not.toContain(MAY_BE_INCOMPLETE);
  });

  test("a full last page with no token is taken as cut: nothing priced", async () => {
    const padding = Array.from(
      { length: SKU_PAGE_SIZE - skuList().length },
      (_, i) => ({ skuId: `pad-${i}`, description: "Padding" }),
    );
    const s = stub([skus({ reply: { skus: [...skuList(), ...padding] } })]);
    const prices = await hourlyPrices(s.ctx, [type({ type: "e2-standard-2" })]);
    expect(prices.size).toBe(0);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toMatch(/^no GCP prices this sync: /);
    expect(s.warnings[0]).toContain("full page");
    expect(s.warnings[0]).not.toContain(MAY_BE_INCOMPLETE);
  });

  test("a repeated page token is taken as cut: nothing priced", async () => {
    const s = stub([
      skus({ reply: { skus: skuList(), nextPageToken: "p2" } }),
      skus({ reply: { skus: [], nextPageToken: "p2" } }, "p2"),
    ]);
    const prices = await hourlyPrices(s.ctx, [type({ type: "e2-standard-2" })]);
    expect(prices.size).toBe(0);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toMatch(/^no GCP prices this sync: /);
    expect(s.warnings[0]).not.toContain(MAY_BE_INCOMPLETE);
  });

  test("SERVICE_DISABLED warns and prices nothing", async () => {
    const message =
      "Cloud Billing API has not been used in project proj-1 before or it is disabled.";
    const s = stub([
      skus({
        status: 403,
        reply: googleError(403, "forbidden", message, {
          status: "PERMISSION_DENIED",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "SERVICE_DISABLED",
              domain: "googleapis.com",
              metadata: { service: "cloudbilling.googleapis.com" },
            },
          ],
        }),
      }),
    ]);
    const prices = await hourlyPrices(s.ctx, [type({ type: "e2-standard-2" })]);
    expect(prices.size).toBe(0);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toContain("no GCP prices");
    expect(s.warnings[0]).toContain("cloudbilling.googleapis.com");
    expect(s.warnings[0]).toContain("SERVICE_DISABLED");
  });

  test("any other refusal warns too: prices are best effort", async () => {
    const s = stub([
      skus({ status: 500, reply: googleError(500, "backendError", "oops") }),
    ]);
    const prices = await hourlyPrices(s.ctx, [type({ type: "e2-standard-2" })]);
    expect(prices.size).toBe(0);
    expect(s.warnings[0]).toMatch(/^no GCP prices: .*backendError/);
    expect(s.warnings[0]).not.toContain("enable the Cloud Billing API");
  });

  test("a reply that isn't a SKU list prices nothing", async () => {
    const s = stub([skus({ reply: { skus: "nope" } })]);
    const prices = await hourlyPrices(s.ctx, [type({ type: "e2-standard-2" })]);
    expect(prices.size).toBe(0);
    expect(s.warnings[0]).toMatch(/^no GCP prices: .*malformed_reply/);
  });
});
