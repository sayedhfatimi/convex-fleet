# The register

Read what the register holds about resources, and what they cost over a period. Every method here is on `Fleet`, except `mergeUsage`, a plain function; construct `Fleet` as described in [Fleet client](fleet-client.md#fleet). Types are in [Types](types.md).

## `get`

```ts
get(ctx: QueryCtx | MutationCtx | ActionCtx, id: string): Promise<ResourceInfo | null>;
```

One resource, as the register holds it. It works from a query (reactively), a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `id` (`string`), required. Any row's id.

**Returns:** `Promise<ResourceInfo | null>`: the row ([`ResourceInfo`](types.md#resourceinfo)) in any status, or `null` when no row has that id (an id that isn't one of the component's gives `null` too).

**Behaviour:**

- For the id a region create returned, it returns the create's latest attempt: its own `id` is that attempt's row, and `attemptOf` names the first. A later attempt's id returns that row itself.
- The component can't authorise callers: check the row's `tenant` belongs to the caller before you return it.

**Example:**

```ts
/** The caller's own server, or `null`: another tenant's reads as unknown. */
async function mine(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ResourceInfo | null> {
  const tenant = await tenantOf(ctx);
  const server = await fleet.get(ctx, id);
  return server?.tenant === tenant ? server : null;
}
```

**See also:** [Servers](../servers.md#reading-a-tenants-server), [Regions and failover](../regions-and-failover.md#attempts-and-ids).

## `list`

```ts
list(ctx: QueryCtx | MutationCtx | ActionCtx, input: ListInput): Promise<ListResult>;
```

A page of rows, through one index, newest first among rows whose keys are equal. It works from a query (reactively), a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `input` ([`ListInput`](types.md#listinput)), required:
  - `region` (`string`), optional. A declared region's name: the servers its creates made, every attempt.
  - `group` (`string`), optional. A declared firewall's or key set's name, or the first image's row id for an image and its copies. Needs `kind`.
  - `account` (`string`), optional. A declared account's id. Needs `kind`.
  - `tenant` (`string`), optional.
  - `kind` ([`ResourceKind`](types.md#resourcekind)), optional.
  - `status` ([`ResourceStatus`](types.md#resourcestatus)), optional. Needs `region`, or `kind` with `account` or `tenant`.
  - `paginationOpts` (`PaginationOptions`), required. Convex's pagination options, `{ numItems, cursor }`.

**Returns:** `Promise<ListResult>`: Convex's page shape, `{ page, isDone, continueCursor }`, each row a [`ResourceInfo`](types.md#resourceinfo).

**Errors:**

- `listing by group needs kind`: `group` without `kind`. The code is `VALIDATION`, as for every refusal here.
- `listing by account needs kind`: `account` without `kind`.
- `listing by tenant and status needs kind`: `tenant` and `status` without `kind`.
- `listing by status needs region, or kind with account or tenant`: `status` alone, or with `kind` only.
- `only servers have a region`: `region` with a `kind` other than `"server"`.
- `listing by`: a filter the chosen index can't serve, such as `tenant` with `account`. The message reads `list: listing by <filter> takes no <filters>`.

**Behaviour:** the first of these filters given chooses the index, and only the filters listed with it may be given; any other is refused, never ignored:

- `region`, with `status`, and `kind` only as `"server"`: the region's servers;
- `group`, with `kind` (required) and `account`: a declaration's copies, or an image and its copies;
- `account`, with `kind` (required) and `status`: an account's rows of one kind;
- `tenant`, with `kind`, and `status` (which needs `kind`): a tenant's rows, of one kind if `kind` is given, in one status if `status` is given;
- `kind` alone: every row of one kind;
- nothing: every row.

Each attempt of a region create is its own row; deleted and failed rows are listed too.

**Example:**

```ts
/** The `eu` region's booted servers, newest first; each failover attempt is its own row. */
export const euServers = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: vListResult,
  handler: async (ctx, { paginationOpts }): Promise<ListResult> => {
    return await fleet.list(ctx, {
      region: "eu",
      status: "booted",
      paginationOpts,
    });
  },
});
```

**See also:** [The register](../the-register.md#listing-rows).

## `refresh`

```ts
refresh(ctx: MutationCtx | ActionCtx, id: string): Promise<RefreshOutcome>;
```

Queues a provider read of one resource and returns at once: a "refresh" button, or a resync after the app's backend slept. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `id` (`string`), required. Any row's id; a region create's first id is followed to its latest attempt.

**Returns:** `Promise<RefreshOutcome>` ([`RefreshOutcome`](types.md#refreshoutcome)), once the read is queued or nothing is due: what it did.

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.
- `NOT_FOUND`: no row has that id.
- `CAPABILITY`: the row's adapter has no group for its kind, whatever the row's status. Never on a built-in adapter: only one given to `registerAdapter` without a group the register holds rows of.

**Behaviour:**

- An `unknown` row (or a `booted` one whose provider id isn't known yet) is looked up by its token, as `tick` does, with the same outcomes and events.
- A created image is read as `tick` polls a pending one.
- Any other `created` (or `booted`) row is read by its provider id. Found: its `observed` state becomes what the provider reports (dropping `missing`), a server's or reserved IP's `ip` too (removed when the provider reports none), and a `failure` an earlier refresh's read wrote is cleared; any other stays (a firewall update's refusal, an attach's, a power call's). Found but not provably this fleet's, by the rule [`power`](resources.md#power) and [`delete`](resources.md#delete) apply (another fleet's id, or no fleet id where the kind carries one, adopted rows included): only a `FOREIGN` failure is noted. A read notes that, or its own refusal, only where the row shows no other failure, and writes nothing over what was recorded on the row after it began (a power call's result or refusal, a newer refresh's read). Not found: `observed.missing` is set, with no status change; within a minute of the create nothing is written, as the provider may not show it yet. Such a read raises no event and never changes the status.
- A row with nothing to read (`requested`, `creating`, `deleting`, `deleted`, `failed`) or another fleet's (imported) is left alone, with no error (but `CAPABILITY` above): `nothingToRead` or `otherFleet`.
- A repeat while a refresh of the row is queued queues nothing: `alreadyQueued`. A refresh whose read never ended stops holding repeats off after five minutes.
- Where more than one outcome applies, `otherFleet` comes first, then `nothingToRead`, then `alreadyQueued`: a row that ended while its read was out answers `nothingToRead`. Otherwise `queued`.
- A read the provider refuses notes its reason on the row's `failure`, and so does one whose retries run out, for every kind (a token lookup and an image poll a refresh queued included): only on a row still `created`, `booted` or `unknown`, while no later refresh has been queued, with nothing observed on the row since the read began, and where the row shows no other failure. A later found read clears it.

**See also:** [The register](../the-register.md#refreshing-a-row), [Boot scripts](../boot-scripts.md#without-a-callback).

## `usage`

```ts
usage(ctx: ActionCtx, input: UsageQuery): Promise<UsageReport>;
```

Resource-hours and cost over `[from, to)`, by tenant, account, kind and currency. It takes an **action** `ctx` only, and isn't reactive: each page of the register is read as its own query, and the totals are summed in the action. From a query, page with [`usagePage`](#usagepage).

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `input` ([`UsageQuery`](types.md#usagequery)), required:
  - `from` (`number`), required. The period's start, in whole epoch milliseconds.
  - `to` (`number`), required. Its end, exclusive. An end after now is counted up to now.
  - `tenant` (`string`), optional. One tenant's rows; without it, every tenant's, each on its own lines.
  - `kind` ([`ResourceKind`](types.md#resourcekind)), optional. One kind; without it, every kind.

**Returns:** `Promise<UsageReport>` ([`UsageReport`](types.md#usagereport)): the period as counted, the lines, and the unpriced row ids.

**Errors:**

- `a usage period needs whole-millisecond times, from no later than to`: `from` or `to` isn't a safe integer, or `from` is after `to`. The code is `VALIDATION`.

**Behaviour:**

- A row counts from `startedAt` (when the provider was first asked; for an adopted row, its adoption), falling back to `createdAt`, to `deletedAt` or `observed.missingSince`, whichever is earlier, or to the period's end while it runs, clipped to the period.
- Only rows the provider made count: a refused or failed create, and a row with no provider id still `requested`, `creating` or `unknown`, count nothing.
- The cost is the row's `costAtCreation`: `hourly` where given, else `monthly / 730` per hour, with no monthly cap. Each line is summed exactly over every row and page, then rounded half up to six places once.
- A row of unknown cost counts in hours on a line with no `currency` and no `cost`, and its id is listed in `unpriced` (the first [`MAX_USAGE_UNPRICED`](types.md#max_usage_unpriced); `moreUnpriced` past that). It is never costed at zero.
- It reads every row of its scope created before `to`, deleted ones included, so its cost grows with the register's history.
- A row purged by [`retention.rows`](fleet-client.md#optionsretention) counts nothing, so with retention on, a period that ended longer ago than `rows` is incomplete.
- It is an estimate from list prices, not the provider's invoice.

**Example:**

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

**See also:** [Usage](../usage.md).

## `usagePage`

```ts
usagePage(ctx: QueryCtx | MutationCtx | ActionCtx, input: UsageQuery & { cursor?: UsageCursor }): Promise<UsagePage>;
```

One page of a usage read: exact partial sums over at most 500 rows of the register, and the cursor for the next page. It works from a query (reactively), a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `input` (`UsageQuery & { cursor?: UsageCursor }`), required:
  - `from` (`number`), required.
  - `to` (`number`), required.
  - `tenant` (`string`), optional.
  - `kind` ([`ResourceKind`](types.md#resourcekind)), optional.
  - `cursor` ([`UsageCursor`](types.md#usagecursor)), optional. The previous page's `cursor`, as it was returned; absent for the first page.

**Returns:** `Promise<UsagePage>` ([`UsagePage`](types.md#usagepage)): the period, the page's `parts` and `unpriced` ids, `cursor` for the next page, and `done` once there is none.

**Errors:**

- `a usage period needs whole-millisecond times, from no later than to`: as for `usage`.
- `a usage cursor from another read`: the cursor names a kind this read doesn't cover, or ends before `from`. The code is `VALIDATION`.

**Behaviour:**

- Pass the same input and each page's `cursor` back until `done`. The first page fixes the period's end (`min(to, now)`), and the cursor carries it, so every page of one read agrees.
- [`mergeUsage`](#mergeusage) of every page of one read equals what `usage` returns for the same input.

**Example:**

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

**See also:** [Paging from a query](../usage.md#paging-from-a-query).

## `mergeUsage`

```ts
export function mergeUsage(pages: UsagePage[]): UsageReport {
```

Every page of one usage read, as the report `usage` gives: the parts summed exactly, each line's cost rounded half up to six places once. A plain function: it needs no `ctx`, and runs anywhere.

**Parameters:**

- `pages` (`UsagePage[]`), required. Every page of one read, from the first to the one that is `done`.

**Returns:** a [`UsageReport`](types.md#usagereport).

**Errors:**

- `no usage pages to merge`: `pages` is empty. The code is `VALIDATION`.
- `usage pages from different reads can't be merged`: the pages' periods differ.

**Example:**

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

**See also:** [`usagePage`](#usagepage), [Usage](../usage.md).
