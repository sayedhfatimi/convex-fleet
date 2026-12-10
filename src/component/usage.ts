import { v } from "convex/values";
import { defined } from "../shared/defined.js";
import { FleetError, MAX_BATCH, type ResourceKind } from "../shared/types.js";
import { costUnits } from "../shared/units.js";
import { vResourceKind } from "../shared/validators.js";
import type { Doc } from "./_generated/dataModel.js";
import { query } from "./_generated/server.js";

/** The kinds, in the order a read without `kind` goes through them. */
const KINDS = vResourceKind.members.map((m) => m.value) as ResourceKind[];

/** Where a read goes on: a kind and its page cursor (`null`: its start). */
const vUsageCursor = v.object({
  kind: vResourceKind,
  page: v.union(v.string(), v.null()),
});

/**
 * One page's partial sums, by tenant, account, kind and currency (none for
 * an unknown cost): `ms` of running time and, priced, `units` of cost
 * (exact; `formatCostUnits` turns their sum into a decimal string).
 */
const vUsagePart = v.object({
  tenant: v.optional(v.string()),
  account: v.string(),
  kind: vResourceKind,
  currency: v.optional(v.string()),
  resources: v.number(),
  ms: v.number(),
  units: v.optional(v.string()),
});

type Row = Doc<"resources">;

/**
 * A row's price, if it has one (a decimal figure in a named currency), as
 * exact cost units per millisecond.
 */
function priceOf(row: Row): { currency: string; perMs: bigint } | null {
  const c = row.costAtCreation;
  if (c === undefined || c.source === "unknown" || c.currency === "") {
    return null;
  }
  const perMs = costUnits(c, 1);
  return perMs === null ? null : { currency: c.currency, perMs };
}

/** Whether the provider made the row's resource (it has, or had, one). */
function made(row: Row): boolean {
  if (row.status === "failed") return false;
  return row.providerId !== undefined || row.status === "booted";
}

/**
 * Resource-hours and cost, one page at a time (the client's `usage` reads
 * every page and sums them).
 *
 * A row counts from its `createdAt` to its `deletedAt` (or the period's end
 * while it lives), inside `[from, to)`, at its `costAtCreation`: `hourly`
 * where given, else `monthly / 730` per hour, with no monthly cap. Rows the
 * provider never made (no provider id: refused, failed, still requested)
 * count nothing; neither does a `failed` row.
 *
 * Reads are indexed and bounded: per kind, `by_tenant` (`tenant`, `kind`,
 * `createdAt ≤ to`), or `by_kind_created` (`kind`, `createdAt ≤ to`) with no
 * tenant, `MAX_BATCH` rows a page. A row deleted before `from` is still
 * read, then skipped, because a row created long before `from` may still be
 * running: a full read costs O(rows created before `to`) in its scope.
 */
export const page = query({
  args: {
    tenant: v.optional(v.string()),
    kind: v.optional(vResourceKind),
    from: v.number(),
    to: v.number(),
    cursor: v.union(vUsageCursor, v.null()),
  },
  returns: v.object({
    parts: v.array(vUsagePart),
    /** Rows counted in hours whose cost is unknown. */
    unpriced: v.array(v.string()),
    /** `null` once every row has been read. */
    next: v.union(vUsageCursor, v.null()),
  }),
  handler: async (ctx, a) => {
    if (!(Number.isFinite(a.from) && Number.isFinite(a.to) && a.from <= a.to)) {
      throw new FleetError(
        "VALIDATION",
        "a usage period needs finite times, from no later than to",
      );
    }
    // Never projected: a period ending later is counted up to now.
    const to = Math.min(a.to, Date.now());
    const kinds = a.kind === undefined ? KINDS : [a.kind];
    const at = a.cursor ?? { kind: kinds[0] as ResourceKind, page: null };
    const place = kinds.indexOf(at.kind);
    if (place < 0) {
      throw new FleetError("VALIDATION", "a usage cursor from another read");
    }
    const { tenant } = a;
    const table = ctx.db.query("resources");
    const range =
      tenant === undefined
        ? table.withIndex("by_kind_created", (q) =>
            q.eq("kind", at.kind).lte("createdAt", to),
          )
        : table.withIndex("by_tenant", (q) =>
            q.eq("tenant", tenant).eq("kind", at.kind).lte("createdAt", to),
          );
    const read = await range.paginate({ cursor: at.page, numItems: MAX_BATCH });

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
        Math.min(row.deletedAt ?? to, to) - Math.max(row.createdAt, a.from);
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
    const next = !read.isDone
      ? { kind: at.kind, page: read.continueCursor }
      : following === undefined
        ? null
        : { kind: following, page: null };
    return {
      parts: [...parts.values()].map(({ units, ...part }) =>
        units === undefined ? part : { ...part, units: units.toString() },
      ),
      unpriced,
      next,
    };
  },
});
