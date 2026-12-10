/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, NOW, setup } from "../../test/harness.js";
import type { Fleet } from "../client/index.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import { FleetError } from "../shared/types.js";

// Each test drives whole pools through fake time.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAdapters();
});

type Setup = ReturnType<typeof setup>;
type UsageArgs = Parameters<Fleet["usage"]>[1];

const usage = (s: Setup, input: UsageArgs) =>
  s.t.run((ctx) => s.fleet.usage(ctx, input));

/** Runs a catalog sync to the end, so creates record the catalog's prices. */
async function sync(s: Setup): Promise<void> {
  await s.t.run((ctx) => s.fleet.syncCatalog(ctx));
  await s.settle();
}

/**
 * `rate` per hour (a decimal string) over `ms`, rounded half up to six
 * places, trailing zeros dropped: written out independently of the code
 * under test.
 */
function expectedCost(rate: string, ms: number): string {
  const [whole, frac = ""] = rate.split(".");
  const scaled = BigInt(`${whole}${frac}`) * BigInt(ms) * 10n ** 6n;
  const divisor = 10n ** BigInt(frac.length) * 3_600_000n;
  const micro = (scaled * 2n + divisor) / (2n * divisor);
  const text = micro.toString().padStart(7, "0");
  const out = `${text.slice(0, -6)}.${text.slice(-6)}`.replace(/\.?0+$/, "");
  return out === "" ? "0" : out;
}

describe("usage", () => {
  test("usage sums hours and cost by tenant", async () => {
    const s = setup();
    await sync(s);
    // Prices from the fake's catalog: small 0.0080/h, large 0.0320/h (EUR).
    const a = await s.create({ name: "a", tenant: "acme" });
    const b = await s.create({ name: "b", tenant: "acme" });
    await s.create({
      name: "c",
      tenant: "globex",
      location: "loc-b",
      serverType: "large",
    });
    await s.settle();
    // Registered at the same moment (the clock doesn't move between them).
    const start = (await s.row(a))?.createdAt as number;
    expect((await s.rows("resources")).map((r) => r.createdAt)).toEqual([
      start,
      start,
      start,
    ]);
    await s.until(start + HOUR);
    await s.t.run((ctx) => s.fleet.delete(ctx, b));
    await s.settle();
    const bDeleted = (await s.row(b))?.deletedAt as number;
    expect(bDeleted).toBeGreaterThanOrEqual(start + HOUR);
    await s.until(start + 4 * HOUR);

    // The first hour: every server ran through it.
    expect(await usage(s, { from: start, to: start + HOUR })).toEqual({
      from: start,
      to: start + HOUR,
      lines: [
        {
          tenant: "acme",
          account: "main",
          kind: "server",
          currency: "EUR",
          resources: 2,
          hours: 2,
          cost: "0.016",
        },
        {
          tenant: "globex",
          account: "main",
          kind: "server",
          currency: "EUR",
          resources: 1,
          hours: 1,
          cost: "0.032",
        },
      ],
      unpriced: [],
    });

    // A later window: b was deleted before it began, so it isn't counted.
    expect(
      (await usage(s, { from: start + 2 * HOUR, to: start + 4 * HOUR })).lines,
    ).toEqual([
      {
        tenant: "acme",
        account: "main",
        kind: "server",
        currency: "EUR",
        resources: 1,
        hours: 2,
        cost: "0.016",
      },
      {
        tenant: "globex",
        account: "main",
        kind: "server",
        currency: "EUR",
        resources: 1,
        hours: 2,
        cost: "0.064",
      },
    ]);

    // One tenant, across b's deletion: a counts 4 h, b until it was deleted.
    const acmeMs = 4 * HOUR + (bDeleted - start);
    expect(
      await usage(s, { tenant: "acme", from: start, to: start + 4 * HOUR }),
    ).toEqual({
      from: start,
      to: start + 4 * HOUR,
      lines: [
        {
          tenant: "acme",
          account: "main",
          kind: "server",
          currency: "EUR",
          resources: 2,
          hours: acmeMs / HOUR,
          cost: expectedCost("0.0080", acmeMs),
        },
      ],
      unpriced: [],
    });

    // A period ending in the future is counted up to now, never projected.
    const now = Date.now();
    const ahead = await usage(s, {
      tenant: "globex",
      from: now - HOUR,
      to: now + 10 * HOUR,
    });
    expect(ahead.to).toBeGreaterThanOrEqual(now);
    // The read's own clock (convex-test runs each function a moment on).
    expect(ahead.to).toBeLessThan(now + 1000);
    const ran = ahead.to - (now - HOUR);
    expect(ahead).toEqual({
      from: now - HOUR,
      to: ahead.to,
      lines: [
        {
          tenant: "globex",
          account: "main",
          kind: "server",
          currency: "EUR",
          resources: 1,
          hours: ran / HOUR,
          cost: expectedCost("0.0320", ran),
        },
      ],
      unpriced: [],
    });

    // Nothing ran in a period before every row.
    expect(
      await usage(s, { from: start - 2 * HOUR, to: start - HOUR }),
    ).toEqual({
      from: start - 2 * HOUR,
      to: start - HOUR,
      lines: [],
      unpriced: [],
    });
  });

  test("unknown cost rows are unpriced, not zero", async () => {
    // No catalog sync: a create with no figure of its own has an unknown cost.
    const s = setup();
    const unknown = await s.create({ name: "u", tenant: "acme" });
    await s.create({
      name: "p",
      tenant: "acme",
      cost: { hourly: "0.0100", currency: "USD" },
    });
    // A monthly figure only: counted at monthly / 730 per hour.
    await s.create({ name: "m", cost: { monthly: "7.30", currency: "USD" } });
    const ip = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, {
        account: "main",
        location: "loc-a",
        tenant: "acme",
      }),
    );
    await s.settle();
    // A period they all ran through from its start.
    const start = Math.max(
      ...(await s.rows("resources")).map((r) => r.createdAt as number),
    );
    // A create the provider refused never ran: it counts nothing.
    s.fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const refused = await s.created({ name: "f", tenant: "acme" });
    expect((await s.row(refused))?.status).toBe("failed");
    await s.until(start + 2 * HOUR);

    const report = await usage(s, { from: start, to: start + 2 * HOUR });
    expect(report.lines).toEqual([
      {
        account: "main",
        kind: "server",
        currency: "USD",
        resources: 1,
        hours: 2,
        cost: "0.02",
      },
      {
        tenant: "acme",
        account: "main",
        kind: "reservedIp",
        resources: 1,
        hours: 2,
      },
      {
        tenant: "acme",
        account: "main",
        kind: "server",
        resources: 1,
        hours: 2,
      },
      {
        tenant: "acme",
        account: "main",
        kind: "server",
        currency: "USD",
        resources: 1,
        hours: 2,
        cost: "0.02",
      },
    ]);
    expect([...report.unpriced].sort()).toEqual([unknown, ip].sort());
    expect(report.lines.some((l) => l.cost === "0")).toBe(false);

    // By kind.
    const servers = await usage(s, {
      tenant: "acme",
      kind: "server",
      from: start,
      to: start + 2 * HOUR,
    });
    expect(servers.lines.map((l) => [l.kind, l.currency ?? null])).toEqual([
      ["server", null],
      ["server", "USD"],
    ]);
    expect(servers.unpriced).toEqual([unknown]);
  });

  test("usage reads past one page", async () => {
    const s = setup();
    const start = Date.now();
    const rows = 1234;
    await s.inComponent(async (ctx) => {
      for (let i = 0; i < rows; i++) {
        await ctx.db.insert("resources", {
          kind: "server",
          account: "main",
          provider: "hetzner",
          configHash: "h",
          fleetId: "dev",
          token: `t${i}`,
          name: `s${i}`,
          tenant: "bulk",
          providerId: `srv-${i}`,
          status: "created",
          desired: { present: true },
          protected: false,
          adopted: false,
          costAtCreation: { hourly: "0.001", currency: "EUR", source: "app" },
          createdAt: start,
        });
      }
    });
    vi.setSystemTime(start + HOUR);
    for (const tenant of ["bulk", undefined]) {
      expect(
        (await usage(s, { tenant, from: start, to: start + HOUR })).lines,
      ).toEqual([
        {
          tenant: "bulk",
          account: "main",
          kind: "server",
          currency: "EUR",
          resources: rows,
          hours: rows,
          cost: "1.234",
        },
      ]);
    }
  });

  test("a period must run forwards", async () => {
    const s = setup();
    await expect(usage(s, { from: NOW, to: NOW - 1 })).rejects.toThrow(
      FleetError,
    );
    await expect(usage(s, { from: Number.NaN, to: NOW })).rejects.toThrow(
      /period/,
    );
  });
});
