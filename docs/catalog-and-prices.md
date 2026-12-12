# Catalog and prices

This page covers the catalog: each account's locations, server types, prices, stock and limits, synced from the providers on a schedule and read reactively, and the events it raises when a price, a deprecation or an offer changes.

## Syncing it

[`syncCatalog`](reference/catalog.md#synccatalog) queues one step per declared account on its provider's work pool, and one more for the account's limits where the provider has a limits API. Run it hourly from a cron:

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

The provider is the only source of specs and prices: your app never types them in. Sync before the first create, so its row records the price it was created at.

An account with no credentials on this deployment (its `credentials` handle answers `null`) is skipped quietly: nothing is written or removed, and a catalog synced while it had credentials is kept and still read. Each sync records whether each account has credentials, which [`accounts`](reference/catalog.md#accounts) returns, so an app can offer only those that do ([Accounts with no credentials](accounts-and-credentials.md#accounts-with-no-credentials)).

## What the catalog holds

Each account's `catalog` declaration sets its scope:

- `locations`: the location codes to keep. Every location a declared region candidate names is kept too, even outside this list, because the boot-script check and the base-image cache need it.
- `types`: server types, each a name or a prefix ending in one `*` (`"t3.*"`).
- Without `types`, Hetzner, Vultr, Linode and DigitalOcean list every type, in a call or two. AWS, whose API answers per region with hundreds of types and a separate price list, takes the server types its candidates in the declared regions name; an AWS account no region names lists no types, and the sync warns. Declare `types` for AWS. GCP lists every type in every zone from one aggregated listing, filtered to the scope afterwards; a listing longer than the adapter's page cap fails the sync rather than being read in part.

The scope limits what the catalog holds, not what can be created: a type outside it can still be created directly, the provider validates it, and its cost is recorded if known. Narrowing the scope drops what falls outside it, silently.

Locations are checked in one case. On an account that declares no `catalog.locations`, once its catalog has synced, the catalog holds every location the provider offers it. A direct create, reserved IP or image copy naming a location the catalog doesn't hold is then refused with `VALIDATION` before anything is written. A region the provider opened since the last sync is brought in by running [`syncCatalog`](reference/catalog.md#synccatalog) again. On an account that declares `catalog.locations`, or before its first sync, a location is never checked here: the provider validates it.

A listing the provider cuts short is retried, never read as types or locations withdrawn. A sync that finishes after a newer one has started changes nothing.

## Reading it

[`catalog`](reference/catalog.md#catalog) returns the synced locations and types, narrowed by account, server type or location, reactively from a query. With a `location`, each type's `locations` holds only that one, and types not offered there are left out:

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

- Each location ([`CatalogLocationInfo`](reference/types.md#cataloglocationinfo)) has its code, tidied city, country code, continent and coordinates where the provider gives them, for your own region maps, and `bootScript`: whether it takes a boot script. GCP's locations are its zones that are `UP`, with no city, country or coordinates (the zone resource has none), and every one takes a boot script.
- Each type ([`CatalogTypeInfo`](reference/types.md#catalogtypeinfo)) has its CPUs, memory, disk, architecture and family, a deprecation where the provider announced one, and per location its prices, its stock signal and that location's own deprecation.
- A read returns at most 1,000 locations and 1,000 types; `more` says it was cut. Narrow it by account or location.

## Prices

Prices are what the provider charges, net, excluding VAT, never a selling price:

- **Net** on every provider: `hourly` and `monthly`, as decimal strings (never floats) in the account's billing currency, `currency`, except on GCP, which gives `hourly` only. Hetzner bills in EUR or USD, following the project owner's account; the others bill in USD.
- **`gross`**, the tax-inclusive price as billed, where the provider reports it (Hetzner). It depends on the account owner's tax status.
- **`pricesComplete: false`** where a type lacks a price in a location it is offered in. AWS's prices come from its Price List API, best effort: only declared types are priced (the first 50 a sync), so an AWS type may have none, and is then `pricesComplete: false`; one priced in every location is `true`. A type whose price list can't be read whole is priced nowhere that sync, with a warning; the rest of the catalog syncs as usual, and types the provider withdrew are still removed. GCP's prices are best effort too: see [below](#gcp-prices). Hetzner, Vultr, Linode and DigitalOcean price every type.

A server's row records the net price at its creation (`costAtCreation`): a provider can raise prices for new servers only, so a running server keeps the price it was made at. Where the catalog has no price, a create may give its own `cost` (recorded with source `"app"`); otherwise the cost is unknown, and [usage](usage.md) counts the row's hours unpriced, never at zero.

### GCP prices

Google's Cloud Billing Catalog prices machines per family, not per type, so the GCP adapter builds each type's price from it, read once a sync: for each machine family and region, the one on-demand core SKU (per vCPU hour) and the one RAM SKU (per GiB hour), and a type's hourly price is its vCPUs times the first plus its memory in GiB times the second, in USD, computed exactly. What that leaves out:

- **The machine only.** The boot disk and the external IPv4 address are billed apart, and no sustained-use or committed-use discount is applied, so a real bill can come out lower.
- **Hourly only, in USD.** There is no `monthly` price.
- **Unpriced, never guessed:** shared-core types (`e2-micro`, `e2-small`, `e2-medium`, `f1-micro`, `g1-small`), types with GPUs or other accelerators (or bundled local SSDs), and a family and region without exactly one core and one RAM SKU (a new family, say). The sync warns once, naming what it left unpriced, and such a type is `pricesComplete: false`.
- **The Cloud Billing API must be enabled** in the project (`cloudbilling.googleapis.com`). If it isn't, or the SKU listing can't be read whole, the sync warns and prices nothing; the rest of the catalog is synced as usual.

## Stock and limits

- **Stock** (`available` on each type's location) is the provider's own signal, raw: `true`, `false`, or `null` for unknown, never read as available. Hetzner's under-reports real stock ("only an indicator"), and AWS and GCP have no signal at all (`stock: false`, so always `null`). It is advisory: a create stays authoritative, and whether to grey a choice out or try anyway is your app's policy.
- **Limits** are synced where the provider has a limits API: AWS's Service Quotas (on-demand standard vCPUs, `L-1216C47A`, and Elastic IPs, `L-0263D0A3`, per region), DigitalOcean's account limits (droplets and reserved IPs), and on GCP both the project-wide quotas (`FIREWALLS`, `IMAGES`, `STATIC_ADDRESSES` and the rest Compute Engine's `projects.get` reports), stored for the account as a whole, and, since 0.3.0, each candidate's region quotas (`CPUS`, `INSTANCES`, `IN_USE_ADDRESSES` and the rest `regions.get` reports), stored at each candidate and catalog location. A region's quotas are stored once per zone named, so every zone of a region shows the same headroom, which they share. A region whose quotas Google can't report that sync keeps the last ones synced, with a warning. Some names are both (`IN_USE_ADDRESSES`, `STATIC_ADDRESSES` and `SNAPSHOTS`, among others), so a GCP candidate may show one name twice: each headroom's `location` says which is the region's. [`availability`](reference/catalog.md#availability) shows them for each candidate of a region, with their headroom (`limit - used`, or `null` where the provider doesn't report use). A reply with no limits keeps the last ones synced; `syncedAt` shows their age.

## Change events

Each type is compared with what the last sync stored, and each change raises one `catalogChanged` event ([Events](events.md)), naming the account, the type and, where it applies, the location:

- `field: "hourly"` or `"monthly"`: a price changed at a location, with `old` and `new`. A change across a sync that lacked the price is still reported.
- `field: "deprecation"`: a new deprecation, or one whose date moved, with `new` the date it is unavailable after (ISO 8601) and `old` the previous date if there was one. A type deprecated everywhere at once raises one event.
- `field: "removed"`: the type is no longer offered at `location`, or anywhere in scope when `location` is absent.

The first sync raises nothing, nor does a new type or location, a lifted deprecation, a price that appears or disappears (AWS's best-effort prices would flap), or a narrowed scope.

## Base images

Each sync also resolves the base images the account's region candidates name, in each of their locations, and keeps the answers for an hour, so a region create rarely waits on the lookup ([Images](images.md#base-images)).
