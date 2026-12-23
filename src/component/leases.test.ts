/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { MINUTE, NOW, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import { internal } from "./_generated/api.js";
import * as leases from "./leases.js";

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

type Lease = { account: string; holder: string; until: number };

/** An index range read: the index, and each bound as `[op, field, value]`. */
type Range = { index: string; bounds: [string, string, unknown][] };

/**
 * Records what `fn`'s handler reads through `ctx.db.query`: each index
 * range (what a concurrent write into it conflicts with, whatever a later
 * `filter` drops), a query that never names an index as an unbounded
 * range over the whole table, and each document returned.
 */
function recordReads(fn: unknown): { ranges: Range[]; docs: Lease[] } {
  const ranges: Range[] = [];
  const docs: Lease[] = [];
  const note = (x: unknown) => {
    for (const d of Array.isArray(x) ? x : [x]) {
      if (d !== null && typeof d === "object") docs.push(d as Lease);
    }
  };
  /** The range builder, recording each bound it is given. */
  const bounding = (q: object, range: Range): object =>
    new Proxy(q, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        return (field: string, v: unknown) => {
          range.bounds.push([String(prop), field, v]);
          return bounding(value.call(target, field, v), range);
        };
      },
    });
  /** One `ctx.db.query` chain: whether it has named an index yet. */
  type Chain = { indexed: boolean; read: boolean };
  const wrap = (q: object, chain: Chain): object =>
    new Proxy(q, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        if (prop === "withIndex") {
          return (index: string, build?: (r: object) => object) => {
            chain.indexed = true;
            const range: Range = { index, bounds: [] };
            ranges.push(range);
            return wrap(
              value.call(
                target,
                index,
                build === undefined
                  ? undefined
                  : (r: object) => build(bounding(r, range)),
              ),
              chain,
            );
          };
        }
        return (...args: unknown[]) => {
          const out = value.apply(target, args);
          if (out instanceof Promise) {
            // A chain read without an index scans the whole table.
            if (!chain.indexed && !chain.read) {
              chain.read = true;
              ranges.push({ index: "(none)", bounds: [] });
            }
            return out.then((x) => {
              note(x);
              return x;
            });
          }
          return out !== null && typeof out === "object" && out !== target
            ? wrap(out, chain)
            : out;
        };
      },
    });
  const f = fn as {
    _handler: (ctx: { db: object }, args: unknown) => Promise<unknown>;
  };
  const original = f._handler;
  vi.spyOn(f, "_handler").mockImplementation((ctx, args) => {
    const db = new Proxy(ctx.db, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== "query" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (table: string) =>
          wrap(value.call(target, table), { indexed: false, read: false });
      },
    });
    return original({ ...ctx, db }, args);
  });
  return { ranges, docs };
}

describe("leases", () => {
  test("a release reads only its own holder's leases, so it never conflicts with another's acquire or release", async () => {
    const s = setup();
    const account = "main";
    await s.inComponent(async (ctx) => {
      await ctx.db.insert("leases", {
        account,
        holder: "a",
        until: Date.now() + MINUTE,
      });
      await ctx.db.insert("leases", {
        account,
        holder: "b",
        until: Date.now() + MINUTE,
      });
      await ctx.db.insert("leases", {
        account,
        holder: "expired",
        until: Date.now() - MINUTE,
      });
      await ctx.db.insert("leases", {
        account: "other",
        holder: "a",
        until: Date.now() + MINUTE,
      });
    });
    const read = recordReads(leases.release);
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.leases.release, { account, holder: "a" }),
    );
    // Every range it reads is bounded to the holder (a range over the
    // account, filtered after, would still conflict with every acquire).
    expect(read.ranges.length).toBeGreaterThan(0);
    for (const range of read.ranges) {
      expect(range.bounds).toContainEqual(["eq", "account", account]);
      expect(range.bounds).toContainEqual(["eq", "holder", "a"]);
    }
    expect(read.docs.length).toBeGreaterThan(0);
    expect(
      read.docs.every((l) => l.account === account && l.holder === "a"),
    ).toBe(true);
    const left = (await s.rows("leases")) as unknown as Lease[];
    expect(left.map((l) => `${l.account}/${l.holder}`).sort()).toEqual([
      "main/b",
      "main/expired",
      "other/a",
    ]);
  });

  test("acquire still counts every live lease of the account, drops expired ones, and is held again by its holder", async () => {
    const s = setup();
    const account = "main";
    const acquire = (holder: string, cap = 2) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.leases.acquire, { account, holder, cap }),
      );
    await s.inComponent((ctx) =>
      ctx.db.insert("leases", {
        account,
        holder: "dead",
        until: Date.now() - MINUTE,
      }),
    );
    expect(await acquire("a")).toBe(true);
    expect(await acquire("b")).toBe(true);
    expect(await acquire("c")).toBe(false);
    expect(await acquire("a")).toBe(true);
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.leases.release, { account, holder: "a" }),
    );
    expect(await acquire("c")).toBe(true);
    const left = (await s.rows("leases")) as unknown as Lease[];
    expect(left.map((l) => l.holder).sort()).toEqual(["b", "c"]);
  });
});

/** Convex's message for a mutation whose reads kept changing on every retry. */
const OCC =
  'Documents read from or written to the "leases" table changed while this mutation was being run and on every subsequent retry. A call to "fleet/leases.js:release" changed the document with ID "k1". See https://docs.convex.dev/error#1';

/** Makes `acquire` throw `message` once, then run as usual. */
function acquireThrowsOnce(message: string) {
  const f = leases.acquire as unknown as {
    _handler: (ctx: unknown, args: unknown) => Promise<boolean>;
  };
  const original = f._handler;
  let armed = true;
  vi.spyOn(f, "_handler").mockImplementation((ctx, args) => {
    if (armed) {
      armed = false;
      return Promise.reject(new Error(message));
    }
    return original(ctx, args);
  });
  return () => armed;
}

describe("a slot lost to a write conflict", () => {
  test("a create whose acquire gives up on a write conflict waits for a slot, and is made", async () => {
    const s = setup();
    const armed = acquireThrowsOnce(OCC);
    const id = await s.create();
    await s.advance(MINUTE);
    expect(armed()).toBe(false);
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(s.fake.resources("server")).toHaveLength(1);
  });

  test("any other acquire error still fails the job", async () => {
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    const s = setup();
    acquireThrowsOnce("something else broke");
    const id = await s.create();
    await s.advance(MINUTE);
    expect(await s.row(id)).toMatchObject({ status: "unknown" });
    expect(s.fake.resources("server")).toEqual([]);
  });
});
