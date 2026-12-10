# Usage

This page covers usage: resource-hours and cost over a period, by tenant, account, kind and currency, for billing your own customers by the hour or for watching what the fleet costs. It defines exactly how a row's time is counted.

## How time is counted

This is the one definition of billing time the component uses:

- **It starts when the provider is asked** to make the resource: the row's `startedAt`, stamped when its create leaves the queue, falling back to `createdAt` for rows without one. Time a create spends waiting for an account slot is not counted. An adopted row counts from its adoption.
- **It stops at deletion, or when the resource is first seen missing**: the row's `deletedAt`, or `observed.missingSince` once the sweep found the resource gone behind the fleet's back, whichever is earlier. So a resource deleted outside the fleet is counted at most one sweep too long. A running resource counts up to the end of the period.
- **Only what the provider made counts.** A row with a provider id, or one whose server called its booted URL, counts; a refused or failed create, and a row still `requested`, `creating` or `unknown` with no provider id, count nothing. An `unknown` row that reconciliation finds then counts from its `startedAt`.
- **Its cost is the row's `costAtCreation`**: the `hourly` price where there is one, or else `monthly / 730` per hour (730 hours a month), with no monthly cap.
- **It is an estimate from the provider's list prices**, net of VAT, as the catalog had them when the row was created. It is not the provider's invoice, which has its own rounding, monthly caps and charges (traffic, backups, taxes) that a list price doesn't show.

## The report

[`usage`](reference/register.md#usage) takes an **action** `ctx`, a period `[from, to)` in whole epoch milliseconds, and optionally a tenant and a kind:

```ts
/**
 * Resource-hours and cost over a period, by tenant, account, kind and
 * currency. An action: `usage` reads the register a page at a time, each
 * page its own query, so a long history never meets one transaction's limits.
 */
export const usageReport = internalAction({
  args: { from: v.number(), to: v.number() },
  returns: vUsageReport,
  handler: async (ctx, { from, to }): Promise<UsageReport> => {
    return await fleet.usage(ctx, { from, to });
  },
});
```

It isn't reactive. It reads the register a page at a time, each page its own query with its own transaction and read limits, so a long history never meets one transaction's limits, and sums the pages in the action. From a query or a mutation, use [`usagePage`](#paging-from-a-query) instead.

The report ([`UsageReport`](reference/types.md#usagereport)) has one line per tenant, account, kind and currency: `resources` rows that ran in the period, for `hours` resource-hours in all, costing `cost`, a decimal string in `currency`.

- Each line's cost is summed exactly across every row and every page, then rounded half up to six places, once. Paging never changes a total.
- A row whose cost is unknown counts its hours on a line of its own with neither `currency` nor `cost`, and its id goes in `unpriced` (the first 1,000; `moreUnpriced` past that). It is never costed at zero. Reserved IPs, firewalls and keys usually have no catalog price, so they show up here.
- Lines come ordered by tenant (rows with none first), account, kind and currency (unpriced first).
- A period ending after now is counted up to now, never projected; the report's `to` is the end actually counted.
- `from` and `to` must be whole milliseconds with `from` no later than `to`, or the call throws `VALIDATION`.

## Paging from a query

[`usagePage`](reference/register.md#usagepage) reads one page, at most 500 rows of the register, and returns exact partial sums with a `cursor` for the next page, absent once `done`. From a query it is reactive:

```ts
/** One page of the caller's usage, reactive. Pass the page's `cursor` back for the next. */
export const myUsagePage = query({
  args: { from: v.number(), to: v.number(), cursor: vUsagePage.fields.cursor },
  returns: vUsagePage,
  handler: async (ctx, { from, to, cursor }): Promise<UsagePage> => {
    const tenant = await tenantOf(ctx);
    return await fleet.usagePage(ctx, { tenant, from, to, cursor });
  },
});
```

Pass the same period and the page's `cursor` back for each next page. The first page fixes the period's end, and the cursor carries it, so pages read at different times still agree.

The first page caps the period's end at `Date.now()`. In a query that is the time the query ran, and Convex doesn't run a query again only because time has passed, so a reactive page's running resources stop counting at that moment until something in the register changes. For figures up to a current `to`, call [`usage`](reference/register.md#usage) from an action. [`mergeUsage`](reference/register.md#mergeusage) turns every page of one read into exactly the report `usage` gives:

```ts
/** The report `usage` gives, from pages the app read itself. */
export const tenantUsage = internalAction({
  args: { tenant: v.string(), from: v.number(), to: v.number() },
  returns: vUsageReport,
  handler: async (ctx, { tenant, from, to }): Promise<UsageReport> => {
    const pages: UsagePage[] = [];
    let cursor: UsageCursor | undefined;
    do {
      const page = await fleet.usagePage(ctx, { tenant, from, to, cursor });
      pages.push(page);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return mergeUsage(pages);
  },
});
```

## What it costs to read

With [`retention.rows`](reference/fleet-client.md#optionsretention) on, rows that ended longer ago than `rows` are purged and drop out of usage, so a period that ended before then is incomplete ([The register](the-register.md#retention)).

Usage reads every row of its scope (a tenant, or every tenant; a kind, or every kind) created before `to`, including rows deleted long before `from`, so its cost grows with the register's history. Read it from an action, or page it, and narrow it by tenant where you can.
