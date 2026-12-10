import { adapterFor } from "../providers/registry.js";
import type { Capabilities } from "../providers/types.js";
import type { AccountDecl, FleetConfig } from "../shared/types.js";
import type { QueryCtx } from "./_generated/server.js";

/**
 * What the sweep and adoption share about listing an account's resources:
 * where to list (per location, where the provider's API is regional), and
 * how a listing paged as scheduled steps moves on, bounded. A run holds
 * its place in `ListingState`; a page job names the page it reads
 * (`pageKey`), so a job for a page the run has moved past does nothing;
 * and a page read again (a retry) decides only what it has not decided
 * (`undecided`), by provider id, so a listing that changed between the
 * attempts loses nothing.
 */

/** Provider pages read per location before the listing is cut, with a warning. */
export const MAX_PAGES = 200;
/** Locations with rows read per account before the list is cut, with a warning. */
const MAX_ROW_LOCATIONS = 500;

// ---------------------------------------------------------------------------
// Where to list
// ---------------------------------------------------------------------------

/**
 * Whether the provider lists per location (its API is regional, and a
 * listing names one): read from its declarations, never its name. A
 * provider that scopes firewalls or keys to a location has a regional API.
 */
export function listsPerLocation(caps: Capabilities): boolean {
  return caps.scope.firewall === "location" || caps.scope.sshKey === "location";
}

/**
 * The locations to list an account's resources in, sorted, where its
 * provider lists per location (`listsPerLocation`); `null` where one
 * listing covers the account. The union of: the account's candidates in
 * the declared regions, its catalog's `locations` filter, and every
 * location any of its rows has (one indexed read per location).
 */
export async function listLocations(
  ctx: Pick<QueryCtx, "db">,
  config: Pick<FleetConfig, "regions">,
  account: AccountDecl,
): Promise<string[] | null> {
  if (!listsPerLocation(adapterFor(account.provider).capabilities)) {
    return null;
  }
  const out = new Set<string>();
  for (const region of config.regions ?? []) {
    for (const c of region.candidates) {
      if (c.account === account.id) out.add(c.location);
    }
  }
  for (const location of account.catalog?.locations ?? []) out.add(location);
  let next = await ctx.db
    .query("resources")
    .withIndex("by_account_location", (q) =>
      q.eq("account", account.id).gte("location", ""),
    )
    .first();
  for (let n = 0; next?.location !== undefined; n++) {
    if (n >= MAX_ROW_LOCATIONS) {
      console.warn(
        `[convex-fleet] account ${account.id} has rows in more than ${MAX_ROW_LOCATIONS} locations; only the first ${MAX_ROW_LOCATIONS} are listed`,
      );
      break;
    }
    const after: string = next.location;
    out.add(after);
    next = await ctx.db
      .query("resources")
      .withIndex("by_account_location", (q) =>
        q.eq("account", account.id).gt("location", after),
      )
      .first();
  }
  return [...out].sort();
}

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

/** Where a run's listing stands. */
export type ListingState = {
  /** The locations listed in turn, where the provider lists per location. */
  locations?: string[];
  /** The location being listed (its index). */
  at?: number;
  /** The next provider page there. */
  cursor?: string;
  /** Pages read there. */
  pages?: number;
  /** Provider ids of the current page already decided. */
  decidedIds?: string[];
  /** Why the listing stopped early, so far. */
  incomplete?: string;
};

/** The page a run's listing is at: a job naming another does nothing. */
export const pageKey = (run: Pick<ListingState, "at" | "pages">) =>
  `${run.at ?? 0}:${run.pages ?? 0}`;

/**
 * The run's fields to set as its listing moves on (each written, so a
 * field set to `undefined` is cleared: the next location starts from its
 * first page, with nothing decided).
 */
export type ListingPatch = {
  at?: number;
  cursor: string | undefined;
  pages: number;
  decidedIds: undefined;
  incomplete: string | undefined;
};

export type ListingStep =
  /** Read the next page here (`key`). */
  | { step: "page"; patch: ListingPatch; key: string }
  /** Read the next location's first page (`key`). */
  | { step: "location"; patch: ListingPatch; key: string }
  /** The listing is done (`incomplete`: why it stopped early, if it did). */
  | { step: "done"; patch: ListingPatch; incomplete: string | undefined };

/**
 * Where a listing goes after a page that ended with `cursor`: the next
 * page, unless the cursor repeated or `MAX_PAGES` pages were read in this
 * location (the listing is cut there, with a warning naming `what`, and
 * marked incomplete); then the next location; then done. `stop` ends it
 * after this page (everything asked for was found).
 */
export function nextListingStep(
  run: ListingState,
  cursor: string | undefined,
  o: { what: string; stop?: boolean },
): ListingStep {
  const pages = (run.pages ?? 0) + 1;
  const where = run.locations?.[run.at ?? 0];
  let cut: string | undefined;
  if (!o.stop && cursor !== undefined && cursor !== "") {
    if (cursor === run.cursor) {
      cut = "a page cursor repeated";
    } else if (pages >= MAX_PAGES) {
      cut = `hit the ${MAX_PAGES}-page cap with pages left`;
    } else {
      return {
        step: "page",
        patch: {
          cursor,
          pages,
          decidedIds: undefined,
          incomplete: run.incomplete,
        },
        key: pageKey({ at: run.at, pages }),
      };
    }
    cut = where === undefined ? cut : `${cut} in ${where}`;
    console.warn(
      `[convex-fleet] ${o.what}: ${cut}; the listing may be incomplete`,
    );
  }
  const incomplete =
    run.incomplete === undefined || cut === undefined
      ? (run.incomplete ?? cut)
      : `${run.incomplete}; ${cut}`;
  const next = (run.at ?? 0) + 1;
  if (!o.stop && run.locations !== undefined && next < run.locations.length) {
    return {
      step: "location",
      patch: {
        at: next,
        cursor: undefined,
        pages: 0,
        decidedIds: undefined,
        incomplete,
      },
      key: pageKey({ at: next, pages: 0 }),
    };
  }
  return {
    step: "done",
    patch: { cursor: undefined, pages, decidedIds: undefined, incomplete },
    incomplete,
  };
}

/**
 * The items of a page not yet decided (by provider id, once each), and the
 * page's decided ids with them: a page read again after the listing
 * changed decides exactly what is new.
 */
export function undecided<T extends { providerId: string }>(
  decidedIds: string[] | undefined,
  items: T[],
): { fresh: T[]; decidedIds: string[] } {
  const done = new Set(decidedIds ?? []);
  const fresh: T[] = [];
  for (const item of items) {
    if (done.has(item.providerId)) continue;
    done.add(item.providerId);
    fresh.push(item);
  }
  return { fresh, decidedIds: [...done] };
}
