import { v } from "convex/values";
import { defined } from "../shared/defined.js";
import {
  FleetError,
  MAX_BATCH,
  type ResourceKind,
  type UsagePage,
} from "../shared/types.js";
import { costUnits } from "../shared/units.js";
import {
  vResourceKind,
  vUsageCursor,
  vUsagePage,
} from "../shared/validators.js";
import type { Doc } from "./_generated/dataModel.js";
import { query } from "./_generated/server.js";

/** The kinds, in the order a read without `kind` goes through them. */
const KINDS = vResourceKind.members.map((m) => m.value) as ResourceKind[];

type Row = Doc<"resources">;

/**
 * A row's price, if it has one (a decimal figure in a named currency), as
 * exact cost units per millisecond. An unknown cost carries no currency,
 * so it is never summed with a priced one.
 */
function priceOf(row: Row): { currency: string; perMs: bigint } | null {
  const c = row.costAtCreation;
  if (c === undefined || c.source === "unknown" || !c.currency) return null;
  const perMs = costUnits(c, 1);
  return perMs === null ? null : { currency: c.currency, perMs };
}

/** Whether the provider made the row's resource (it has, or had, one). */
function made(row: Row): boolean {
  if (row.status === "failed") return false;
  return row.providerId !== undefined || row.status === "booted";
}

/**
 * When a row stopped running, as far as the register knows: deleted, or
 * first found missing (deleted behind the fleet's back; at most one sweep
 * late); `undefined` while it runs.
 */
function endOf(row: Row): number | undefined {
  const missing = row.observed?.missing
    ? (row.observed.missingSince ?? row.observed.at)
    : undefined;
  if (row.deletedAt === undefined) return missing;
  return missing === undefined
    ? row.deletedAt
    : Math.min(row.deletedAt, missing);
}

/**
 * Resource-hours and cost, one page at a time (`fleet.usagePage`; the
 * client's `usage` and `mergeUsage` sum the pages).
 *
 * A row counts from `startedAt` (when the provider was first asked to make
 * it, or it was adopted; `createdAt` on rows from before that field) to
 * its `deletedAt`, or to when it was first found missing, or to the
 * period's end while it runs, inside `[from, to)`, at its `costAtCreation`:
 * `hourly` where given, else `monthly / 730` per hour, with no monthly cap.
 * Rows the provider never made (no provider id: refused, failed, still
 * requested) count nothing; neither does a `failed` row. A part's cost is
 * exact (`units`); nothing is rounded here.
 *
 * Reads are indexed and bounded: per kind, `by_tenant` (`tenant`, `kind`,
 * `createdAt ≤ to`), or `by_kind_created` (`kind`, `createdAt ≤ to`) with no
 * tenant, `MAX_BATCH` rows a page (`startedAt ≥ createdAt`, so the range
 * holds every row that ran). A row deleted before `from` is still read,
 * then skipped, because a row created long before `from` may still be
 * running: a full read costs O(rows created before `to`) in its scope.
 *
 * The first page fixes the period's end (`to`, or now if earlier; never
 * projected) and every later page takes it from the cursor.
 */
export const page = query({
  args: {
    tenant: v.optional(v.string()),
    kind: v.optional(vResourceKind),
    from: v.number(),
    to: v.number(),
    cursor: v.optional(vUsageCursor),
  },
  returns: vUsagePage,
  handler: async (ctx, a): Promise<UsagePage> => {
    const { from, tenant } = a;
    if (
      !(
        Number.isSafeInteger(from) &&
        Number.isSafeInteger(a.to) &&
        from <= a.to
      )
    ) {
      throw new FleetError(
        "VALIDATION",
        "a usage period needs whole-millisecond times, from no later than to",
      );
    }
    const to = a.cursor?.to ?? Math.max(from, Math.min(a.to, Date.now()));
    const kinds = a.kind === undefined ? KINDS : [a.kind];
    const kind = a.cursor?.kind ?? (kinds[0] as ResourceKind);
    const place = kinds.indexOf(kind);
    if (place < 0 || to < from) {
      throw new FleetError("VALIDATION", "a usage cursor from another read");
    }
    const table = ctx.db.query("resources");
    const range =
      tenant === undefined
        ? table.withIndex("by_kind_created", (q) =>
            q.eq("kind", kind).lte("createdAt", to),
          )
        : table.withIndex("by_tenant", (q) =>
            q.eq("tenant", tenant).eq("kind", kind).lte("createdAt", to),
          );
    const read = await range.paginate({
      cursor: a.cursor?.page ?? null,
      numItems: MAX_BATCH,
    });

    const parts = new Map<
      string,
      {
        tenant?: string;
        account: string;
        kind: ResourceKind;
        currency?: string;
        resources: number;
        ms: number;
        units?: bigint;
      }
    >();
    const unpriced: string[] = [];
    for (const row of read.page) {
      if (!made(row)) continue;
      const ms =
        Math.min(endOf(row) ?? to, to) -
        Math.max(row.startedAt ?? row.createdAt, from);
      if (ms <= 0) continue;
      const price = priceOf(row);
      if (price === null) unpriced.push(row._id);
      const key = JSON.stringify([
        row.tenant ?? null,
        row.account,
        row.kind,
        price?.currency ?? null,
      ]);
      const part = parts.get(key) ?? {
        ...defined({ tenant: row.tenant, currency: price?.currency }),
        account: row.account,
        kind: row.kind,
        resources: 0,
        ms: 0,
        ...(price === null ? {} : { units: 0n }),
      };
      part.resources += 1;
      part.ms += ms;
      if (price !== null) {
        part.units = (part.units ?? 0n) + price.perMs * BigInt(ms);
      }
      parts.set(key, part);
    }

    const following = kinds[place + 1];
    const cursor = !read.isDone
      ? { kind, page: read.continueCursor, to }
      : following === undefined
        ? undefined
        : { kind: following, page: null, to };
    return defined({
      from,
      to,
      parts: [...parts.values()].map(({ units, ...part }) =>
        units === undefined ? part : { ...part, units: units.toString() },
      ),
      unpriced,
      cursor,
      done: cursor === undefined,
    });
  },
});
