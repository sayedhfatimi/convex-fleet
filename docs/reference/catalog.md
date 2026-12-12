# Catalog and availability

Sync and read each account's locations, server types, prices, stock and limits, read a region's availability, and read what each provider's adapter declares. Every method here is on `Fleet`; construct it as described in [Fleet client](fleet-client.md#fleet).

## `syncCatalog`

```ts
syncCatalog(ctx: MutationCtx | ActionCtx): Promise<void>;
```

Syncs the catalog, for an hourly cron. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.

**Returns:** `Promise<void>`, once one step per declared account is queued on its provider's pool.

**Behaviour:**

- Each account's step reads its locations and the server types inside its `catalog` scope, with their specs, net prices per location, deprecations and stock, using the `catalog` purpose. Where the provider has a limits API, a second step reads the account's limits with the `quota` purpose.
- Without declared `types`, a provider that lists per location (AWS) takes the server types its candidates in the declared regions name; every other provider takes every type. Locations a region candidate names are kept even outside the scope.
- Each type is compared with what the last sync stored: a price change, a new or moved deprecation, or a type no longer offered raises one `catalogChanged` event. The first sync raises none.
- A listing the provider cuts short is retried, never taken as withdrawals; a sync finishing after a newer one changes nothing.
- An account whose `credentials` handle answers `null` is skipped quietly: nothing is written or removed, its catalog and limits are kept, and it is recorded as not configured for [`accounts`](#accounts). A sync with credentials records it as configured. A handle that throws stops that account's sync with a warning and records nothing.
- The base images the account's region candidates name are resolved in their locations and kept for an hour.

**Example:**

```ts
/** Hourly (`crons.ts`): locations, server types, prices, stock and limits. */
export const syncCatalog = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await fleet.syncCatalog(ctx);
    return null;
  },
});
```

**See also:** [Catalog and prices](../catalog-and-prices.md).

## `catalog`

```ts
catalog(ctx: QueryCtx | MutationCtx | ActionCtx, input?: CatalogQuery): Promise<CatalogView>;
```

The synced catalog, narrowed by account, server type and location. It works from a query (reactively), a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `input` ([`CatalogQuery`](types.md#catalogquery)), default `{}`:
  - `account` (`string`), optional. One declared account's catalog.
  - `type` (`string`), optional. One server type, by its exact name.
  - `location` (`string`), optional. One location: each type's `locations` holds only it, and types not offered there are left out.

**Returns:** `Promise<CatalogView>` ([`CatalogView`](types.md#catalogview)): the matching locations and types, at most [`MAX_CATALOG_READ`](types.md#max_catalog_read) of each, and `more` when there were more.

**Behaviour:**

- Prices are net, excluding VAT, decimal strings in the account's billing currency; `gross` is there where the provider reports it, and `pricesComplete: false` where prices may be missing.
- Stock is the provider's own signal, raw: `available: null` is unknown, never available. It decides nothing: a create stays authoritative.

**Example:**

```ts
/**
 * The cheapest synced server type in a location with at least `cpus` CPUs,
 * in one currency, by net hourly price; stock the provider reports as out
 * (`false`) is skipped, unknown (`null`) is not.
 */
export const cheapest = query({
  args: { location: v.string(), cpus: v.number(), currency: v.string() },
  returns: v.union(
    v.object({ account: v.string(), type: v.string(), hourly: v.string() }),
    v.null(),
  ),
  handler: async (ctx, { location, cpus, currency }) => {
    const { types } = await fleet.catalog(ctx, { location });
    let best: { account: string; type: string; hourly: string } | null = null;
    for (const t of types) {
      const here = t.locations[0];
      if (t.cpus < cpus || t.currency !== currency) continue;
      if (here?.hourly === undefined || here.available === false) continue;
      if (best === null || Number(here.hourly) < Number(best.hourly)) {
        best = { account: t.account, type: t.type, hourly: here.hourly };
      }
    }
    return best;
  },
});
```

**See also:** [Reading it](../catalog-and-prices.md#reading-it).

## `availability`

```ts
availability(ctx: QueryCtx | MutationCtx | ActionCtx, input: { region: string }): Promise<Availability>;
```

A declared region's candidates, in order, with the synced catalog's stock signal and the account's limits. It works from a query (reactively), a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `input` (`{ region: string }`), required:
  - `region` (`string`), required. A declared region's name.

**Returns:** `Promise<Availability>` ([`Availability`](types.md#availability)): each candidate's place, account, provider, location and server type, its `available` signal (`null` when the provider has none or the catalog lacks the type there), and the account's limits there with their headroom.

**Errors:**

- `unknown region "`: the region isn't declared. The code is `VALIDATION`.

**Behaviour:**

- It is advisory: whether to skip or grey out a candidate is your app's policy, and a create stays authoritative.

**Example:**

```ts
/**
 * The `eu` region's candidates, in order, with the synced stock signal and
 * the accounts' limits. Advisory: whether to grey a choice out, or try
 * anyway, is the app's policy; a create stays authoritative.
 */
export const euAvailability = query({
  args: {},
  returns: vAvailability,
  handler: async (ctx): Promise<Availability> => {
    return await fleet.availability(ctx, { region: "eu" });
  },
});
```

**See also:** [Availability](../regions-and-failover.md#availability), [Stock and limits](../catalog-and-prices.md#stock-and-limits).

## `accounts`

```ts
accounts(ctx: QueryCtx | MutationCtx | ActionCtx): Promise<AccountStatus[]>;
```

Every declared account, in the order the options declare them, with whether it has credentials on this deployment, as the last catalog sync found. It works from a query (reactively), a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.

**Returns:** `Promise<AccountStatus[]>` ([`AccountStatus`](types.md#accountstatus)): each account's id and provider, its `status` (`configured`, `notConfigured` when its `credentials` handle answered `null`, or `unchecked` before any catalog sync from 0.4.0 on has reached it), and `checkedAt`, when that sync ran.

**Behaviour:**

- The status is recorded by each catalog sync, so it can lag by one sync interval: an account given keys reads `notConfigured` until the next sync, and one whose keys go reads `configured` until then. Meanwhile a create that names the account still tries it, and a region create passes over an account recorded `notConfigured`. After a data import from another deployment, an account can read `notConfigured` until the next sync.
- An account's catalog synced while it had credentials is kept when its keys go, and `catalog` and `availability` still return it: filter by this status to offer only accounts that have credentials.
- A handle that throws records nothing, so the status stays as it was.

**Example:**

```ts
/**
 * Every declared account, with whether the last catalog sync found
 * credentials for it, for an app that offers only those that have them.
 */
export const accountStatus = query({
  args: {},
  returns: v.array(vAccountStatus),
  handler: async (ctx): Promise<AccountStatus[]> => {
    return await fleet.accounts(ctx);
  },
});
```

**See also:** [`AccountStatus`](types.md#accountstatus).

## `capabilities`

```ts
capabilities(provider: ProviderName): Capabilities;
```

What a provider's built-in adapter declares it can do. It takes no `ctx` and reads no database.

**Parameters:**

- `provider` ([`ProviderName`](types.md#providername)), required.

**Returns:** a [`Capabilities`](types.md#capabilities), a copy: changing it changes nothing.

**Behaviour:**

- It returns the built-in adapter's declarations, even in a test where a fake stands in for the provider.
- [Providers](../providers/README.md#the-capability-matrix) tabulates every provider's, and a test keeps that table equal to this.

**See also:** [Providers](../providers/README.md).
