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
          `the last page was a full page (${page.items.length}) with no cursor; stopping after ${items.length} items, the list may be incomplete`,
        );
      }
      return { items, complete: true };
    }
    if (seen.has(page.cursor)) {
      opts.onWarn(
        `a page cursor repeated; stopping after ${items.length} items, the list may be incomplete`,
      );
      return { items, complete: false };
    }
    seen.add(page.cursor);
    cursor = page.cursor;
  }
  opts.onWarn(
    `hit the ${opts.cap}-page cap with pages left; stopping after ${items.length} items, the list may be incomplete`,
  );
  return { items, complete: false };
}
