import { ProviderCallError } from "./classify.js";

/**
 * What every warning about a listing that may be incomplete says, so a
 * caller that must not act on part of a list can tell (the catalog sync).
 */
export const MAY_BE_INCOMPLETE = "the list may be incomplete";

/** One page of a listing; `cursor` is absent (or `""`) on the last page. */
export type PageOf<T> = { items: T[]; cursor?: string };

export type BoundedPagesOptions = {
  /** The most pages read; a listing still going past it is cut, with a warning. */
  cap: number;
  /** Called at most once, with why the listing may be incomplete. */
  onWarn: (message: string) => void;
  /**
   * The provider's page size, where a full last page is suspicious (a
   * listing whose paging metadata went missing looks like one full page
   * with no cursor). A listing that really ends on a full page warns too.
   */
  pageSize?: number;
};

/**
 * Reads `fetchPage` from the first page (`cursor` undefined) until a page
 * has no cursor (or an empty one), `cap` pages were read, or a cursor repeats. `complete` is
 * false when it stopped with pages left.
 */
export async function boundedPages<T>(
  fetchPage: (cursor?: string) => Promise<PageOf<T>>,
  opts: BoundedPagesOptions,
): Promise<{ items: T[]; complete: boolean }> {
  if (!Number.isInteger(opts.cap) || opts.cap < 1) {
    throw new Error(`a page cap is a positive integer, not ${opts.cap}`);
  }
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pages = 0; pages < opts.cap; pages++) {
    const page = await fetchPage(cursor);
    items.push(...page.items);
    // An empty cursor is the end too (some providers send "" on the last page).
    if (page.cursor === undefined || page.cursor === "") {
      if (opts.pageSize !== undefined && page.items.length >= opts.pageSize) {
        opts.onWarn(
          `the last page was a full page (${page.items.length}) with no cursor; stopping after ${items.length} items, ${MAY_BE_INCOMPLETE}`,
        );
      }
      return { items, complete: true };
    }
    if (seen.has(page.cursor)) {
      opts.onWarn(
        `a page cursor repeated; stopping after ${items.length} items, ${MAY_BE_INCOMPLETE}`,
      );
      return { items, complete: false };
    }
    seen.add(page.cursor);
    cursor = page.cursor;
  }
  opts.onWarn(
    `hit the ${opts.cap}-page cap with pages left; stopping after ${items.length} items, ${MAY_BE_INCOMPLETE}`,
  );
  return { items, complete: false };
}

/** The code of the error a listing that must be whole throws when it was cut. */
export const INCOMPLETE_LISTING = "incomplete_listing";

/**
 * A listing's items, where only a whole listing will do (a catalog, whose
 * absent entries are taken as withdrawn): a cut one throws a transient
 * `ProviderCallError` (status 0, code `incomplete_listing`), so the job is
 * retried rather than acting on part of the list.
 */
export function completeItems<T>(
  listed: { items: T[]; complete: boolean },
  what: string,
): T[] {
  if (listed.complete) return listed.items;
  throw new ProviderCallError({
    status: 0,
    code: INCOMPLETE_LISTING,
    message: `${what}: the listing was cut short, so it is not used`,
  });
}

/** The code of the error a 2xx reply without the shape it must have throws. */
export const MALFORMED_REPLY = "malformed_reply";

/**
 * A 2xx reply that lacks what it must carry (a listing's items key, an
 * XML root): a transient `ProviderCallError` (status 0, code
 * `malformed_reply`), so it is retried rather than read as an empty
 * listing (which a catalog sync would take as every type withdrawn).
 */
export function malformedReply(what: string): ProviderCallError {
  return new ProviderCallError({
    status: 0,
    code: MALFORMED_REPLY,
    message: `${what}: the reply lacks what it must carry`,
  });
}

/** `body[key]` when it is an array; otherwise `malformedReply(what)` is thrown. */
export function itemsAt(body: unknown, key: string, what: string): unknown[] {
  const items =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)[key]
      : undefined;
  if (!Array.isArray(items)) throw malformedReply(`${what}: no ${key} array`);
  return items;
}
