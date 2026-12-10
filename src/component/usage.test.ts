/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, setup } from "../../test/harness.js";
import { type Fleet, mergeUsage, type UsagePage } from "../client/index.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import type { AdapterContext } from "../providers/types.js";
import { MAX_USAGE_UNPRICED } from "../shared/types.js";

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

/** `usage` as an app calls it: from an action. */
const usage = (s: Setup, input: UsageArgs) =>
  s.act((ctx) => s.fleet.usage(ctx, input));

/** Every `usagePage` page, read from a query-capable ctx, in order. */
async function pages(s: Setup, input: UsageArgs): Promise<UsagePage[]> {
  const out: UsagePage[] = [];
  let cursor: UsagePage["cursor"];
  do {
    const page = await s.t.run((ctx) =>
      s.fleet.usagePage(ctx, { ...input, cursor }),
    );
    out.push(page);
    cursor = page.cursor;
    if (page.done) expect(cursor).toBeUndefined();
  } while (cursor !== undefined);
  return out;
}

const COST = { hourly: "1", currency: "EUR", source: "app" } as const;

/** Inserts register rows directly, every required field defaulted. */
const insertRows = (s: Setup, rows: Record<string, unknown>[]) =>
  s.inComponent(async (ctx) => {
    const ids: string[] = [];
    for (const [i, row] of rows.entries()) {
      ids.push(
        await ctx.db.insert("resources", {
          kind: "server",
          account: "main",
          provider: "hetzner",
          configHash: "h",
          fleetId: "dev",
          token: `t${i}`,
          name: `s${i}`,
          status: "created",
          desired: { present: true },
          protected: false,
          adopted: false,
          createdAt: Date.now(),
          ...row,
        }),
      );
    }
    return ids;
  });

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
    // Billed from when the provider was asked: each row's `startedAt`. The
    // period starts once every one has started.
    const start = Math.max(
      ...(await s.rows("resources")).map((r) => r.startedAt as number),
    );
    expect(start - ((await s.row(a))?.createdAt as number)).toBeLessThan(
      MINUTE,
    );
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
      moreUnpriced: false,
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
      moreUnpriced: false,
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
      moreUnpriced: false,
    });

    // Nothing ran in a period before every row.
    expect(
      await usage(s, { from: start - 2 * HOUR, to: start - HOUR }),
    ).toEqual({
      from: start - 2 * HOUR,
      to: start - HOUR,
      lines: [],
      unpriced: [],
      moreUnpriced: false,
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
      ...(await s.rows("resources")).map((r) => r.startedAt as number),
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

  test("usage reads past one page, and its pages sum to usage", async () => {
    const s = setup();
    const start = Date.now();
    const rows = 1234;
    // 0.0010001/h: rounding each row, or each page, to six places would
    // lose the tail; the line's exact sum keeps it.
    await insertRows(
      s,
      Array.from({ length: rows }, (_, i) => ({
        tenant: "bulk",
        providerId: `srv-${i}`,
        costAtCreation: { hourly: "0.0010001", currency: "EUR", source: "app" },
        createdAt: start,
      })),
    );
    vi.setSystemTime(start + HOUR);
    for (const tenant of ["bulk", undefined]) {
      const input = { tenant, from: start, to: start + HOUR };
      const report = await usage(s, input);
      expect(report.lines).toEqual([
        {
          tenant: "bulk",
          account: "main",
          kind: "server",
          currency: "EUR",
          resources: rows,
          hours: rows,
          cost: "1.234123",
        },
      ]);
      // The same window paged from a query ctx, merged: the same report.
      const read = await pages(s, input);
      expect(read.length).toBeGreaterThan(2);
      expect(mergeUsage(read)).toEqual(report);
    }
  });

  test("a create waiting in the queue isn't billed for the wait", async () => {
    const s = setup({
      options: {
        accounts: [{ id: "main", provider: "hetzner", concurrency: 1 }],
      },
    });
    // Another holder has the account's one slot for two minutes.
    await s.inComponent((ctx) =>
      ctx.db.insert("leases", {
        account: "main",
        holder: "elsewhere",
        until: Date.now() + 2 * MINUTE,
      }),
    );
    const id = await s.create({
      name: "queued",
      cost: { hourly: "0.0100", currency: "EUR" },
    });
    await s.settle();
    expect((await s.row(id))?.status).toBe("requested");
    await s.advance(3 * MINUTE);
    const row = await s.row(id);
    expect(row?.status).toBe("created");
    const createdAt = row?.createdAt as number;
    const startedAt = row?.startedAt as number;
    expect(startedAt - createdAt).toBeGreaterThanOrEqual(2 * MINUTE);
    expect((await s.t.run((ctx) => s.fleet.get(ctx, id)))?.startedAt).toBe(
      startedAt,
    );
    // The provider call stamps it once: a later transition keeps it.
    await s.t.run((ctx) => s.fleet.power(ctx, id, "off"));
    await s.settle();
    expect((await s.row(id))?.startedAt).toBe(startedAt);

    await s.until(createdAt + 2 * HOUR);
    const ran = createdAt + 2 * HOUR - startedAt;
    expect(
      (await usage(s, { from: createdAt, to: createdAt + 2 * HOUR })).lines,
    ).toEqual([
      {
        account: "main",
        kind: "server",
        currency: "EUR",
        resources: 1,
        hours: ran / HOUR,
        cost: expectedCost("0.0100", ran),
      },
    ]);
  });

  test("a resource gone behind the fleet's back is billed until first seen missing", async () => {
    const s = setup();
    const id = await s.created({ cost: { hourly: "0.0100", currency: "EUR" } });
    const from = (await s.row(id))?.startedAt as number;
    const providerId = (await s.row(id))?.providerId as string;
    await s.advance(HOUR);
    await s.fake.servers.delete({} as AdapterContext, providerId);
    await s.advance(5 * MINUTE);
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle();
    const first = (await s.row(id))?.observed as {
      missing?: true;
      missingSince?: number;
    };
    expect(first).toMatchObject({ missing: true });
    const since = first.missingSince as number;
    expect(since).toBeGreaterThan(from + HOUR);
    // A later sweep that still misses it keeps the first sighting.
    await s.advance(HOUR);
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle();
    expect((await s.row(id))?.observed).toMatchObject({
      missing: true,
      missingSince: since,
    });

    await s.advance(5 * HOUR);
    const ran = since - from;
    expect((await usage(s, { from, to: Date.now() })).lines).toEqual([
      {
        account: "main",
        kind: "server",
        currency: "EUR",
        resources: 1,
        hours: ran / HOUR,
        cost: expectedCost("0.0100", ran),
      },
    ]);
  });

  test("rows count by what the provider made", async () => {
    const s = setup();
    const start = Date.now();
    await insertRows(s, [
      // Never made (no provider id yet): nothing.
      {
        status: "requested",
        tenant: "never",
        costAtCreation: COST,
        createdAt: start - HOUR,
      },
      {
        status: "creating",
        tenant: "never",
        costAtCreation: COST,
        createdAt: start - HOUR,
        startedAt: start - HOUR,
      },
      {
        status: "unknown",
        tenant: "never",
        costAtCreation: COST,
        createdAt: start - HOUR,
        startedAt: start - HOUR,
      },
      // Being deleted: still running, so counted to the end.
      {
        status: "deleting",
        tenant: "going",
        providerId: "srv-x",
        costAtCreation: COST,
        createdAt: start - HOUR,
        startedAt: start - HOUR,
      },
    ]);
    // An existing server, a month old, adopted now: billed from adoption.
    const seeded = s.fake.seed("server", {
      createdAt: start - 30 * 24 * HOUR,
      carrier: null,
    });
    await s.t.run((ctx) =>
      s.fleet.adopt(ctx, {
        account: "main",
        kind: "server",
        match: { ids: [seeded.providerId] },
        tenant: "adopted",
        cost: { hourly: "1", currency: "EUR" },
      }),
    );
    await s.settle();
    const adopted = (await s.rows("resources")).find(
      (r) => r.tenant === "adopted",
    );
    const adoptedAt = adopted?.startedAt as number;
    expect(adoptedAt).toBe(adopted?.createdAt);
    await s.until(start + HOUR);
    const ran = start + HOUR - adoptedAt;
    expect(
      (await usage(s, { from: start - HOUR, to: start + HOUR })).lines,
    ).toEqual([
      {
        tenant: "adopted",
        account: "main",
        kind: "server",
        currency: "EUR",
        resources: 1,
        hours: ran / HOUR,
        cost: expectedCost("1", ran),
      },
      {
        tenant: "going",
        account: "main",
        kind: "server",
        currency: "EUR",
        resources: 1,
        hours: 2,
        cost: "2",
      },
    ]);
  });

  test("unpriced ids are capped, the hours never", async () => {
    const s = setup();
    const start = Date.now();
    const rows = MAX_USAGE_UNPRICED + 100;
    await insertRows(
      s,
      Array.from({ length: rows }, (_, i) => ({
        providerId: `srv-${i}`,
        createdAt: start,
      })),
    );
    vi.setSystemTime(start + HOUR);
    const report = await usage(s, { from: start, to: start + HOUR });
    expect(report.lines).toEqual([
      { account: "main", kind: "server", resources: rows, hours: rows },
    ]);
    expect(report.unpriced).toHaveLength(MAX_USAGE_UNPRICED);
    expect(new Set(report.unpriced).size).toBe(MAX_USAGE_UNPRICED);
    expect(report.moreUnpriced).toBe(true);
  });

  test("a period runs forwards, in whole milliseconds", async () => {
    const s = setup();
    for (const input of [
      { from: NOW, to: NOW - 1 },
      { from: Number.NaN, to: NOW },
      { from: NOW - HOUR / 7, to: NOW },
    ]) {
      await expect(usage(s, input), JSON.stringify(input)).rejects.toThrow(
        /period/,
      );
      await expect(
        s.t.run((ctx) => s.fleet.usagePage(ctx, input)),
      ).rejects.toThrow(/period/);
    }
  });
});
