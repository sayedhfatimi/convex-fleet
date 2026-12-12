# Servers

This page covers creating a server, in one named place or in a declared region, what its row goes through, reading it, powering it, protecting it, giving it an expiry, and deleting it.

## Creating a server

[`createServer`](reference/resources.md#createserver) takes either a place, an account, a location, a server type and an image, or a declared `region`, whose candidates are tried in order ([Regions and failover](regions-and-failover.md)). Either way it writes the server's row first, with a fresh token, queues the provider call on the provider's work pool, and returns the row's id at once:

```ts
/**
 * A build box in one named place: an account, a location, a server type and
 * an image, so no failover. It deletes itself six hours on, whatever the
 * app does: the sweep deletes a row's resource once `expiresAt` has passed.
 */
export const startBuilder = internalMutation({
  args: { name: v.string() },
  returns: v.string(),
  handler: async (ctx, { name }): Promise<string> => {
    return await fleet.createServer(ctx, {
      account: "hetzner-main",
      location: "fsn1",
      serverType: "cx22",
      image: { base: "ubuntu-24.04" },
      name,
      keySets: ["ops"],
      expiresAt: Date.now() + 6 * 60 * 60 * 1000,
    });
  },
});
```

What else a create can carry:

- `name`: your name for the server. Keep it to 1 to 26 lower-case letters, digits and hyphens, neither first nor last a hyphen: where a provider carries the fleet id at the end of a name (Linode's server labels, among others) the whole must stay a valid host name, and a longer name is refused with `VALIDATION`. On GCP it must also start with a letter: a name starting with a digit fails the create there with `VALIDATION` ([Regions and failover](regions-and-failover.md#what-is-passed-over)).
- `tenant`: an optional tenant, for scoping your own reads and for [usage](usage.md). It never selects credentials.
- `bootParams`: plain, non-secret data for your `bootScript` handle, stored on the row ([Boot scripts](boot-scripts.md)).
- `reservedIp`: a reserved IP's row id, bound to the server at create or once it is ready, as the provider does it ([Reserved IPs](reserved-ips.md)).
- `firewalls` and `keySets`: declared names, made in the account (or location) on first need ([Firewalls and SSH keys](firewalls-and-keys.md)).
- `image`: a provider image id; a registered image's row id ([Images](images.md)); or `{ base: "ubuntu-24.04" }`, a provider base-image reference resolved in the create's location.
- `expiresAt`: when the sweep deletes the server, whatever the app does ([below](#expiry)).
- `protected`: the server can't be deleted until it is unprotected ([below](#protection)).
- `cost`: your own price figure, recorded where the synced catalog has none.

The row records the provider's price at creation from the synced catalog (`costAtCreation`, net, in the account's currency), or your `cost` with source `"app"`, or an unknown cost. A provider may raise prices for new servers only, so the price stays the one the server was created at. See [Catalog and prices](catalog-and-prices.md).

## What a row goes through

A server's row moves through these statuses ([`ResourceStatus`](reference/types.md#resourcestatus)):

- `requested`: the row is written and the create is queued. An account whose provider calls are all in flight (its `concurrency`) keeps the create waiting here. A create the provider refuses as rate-limited (a 429, or AWS's `RequestLimitExceeded`) comes back here: nothing was made, so the same row, with the same token, is queued again after the provider's `Retry-After`, or a backoff of 2, 4, 8 and 16 seconds if that is longer. Each attempt draws a new booted token; only its hash is stored. After five rate-limited attempts the row is `failed` with `rateLimited`. A rate limit never fails a region create over.
- `creating`: the provider has been asked. Billing starts here ([Usage](usage.md#how-time-is-counted)).
- `created`: the provider made the server; the row has its provider id, its address and its observed state. On GCP the provider id is `<zone>/<name>` (`us-central1-a/web-1-cf-…`), and a create waits until Google's operation reports the instance made, up to about four minutes.
- `booted`: the server called its booted URL ([Boot scripts](boot-scripts.md)).
- `unknown`: the provider may have made it, but its reply was lost. A create is never blindly retried: [`tick`](reference/background.md#tick) looks the server up by the row's token a minute later and every minute after, and the row becomes `created` when it is found. One never found is `failed` once the sweep's grace (an hour by default) has passed. A GCP create still running when its wait runs out comes here too, and is found by its token once Google has made it.
- `failed`: the provider refused it (the row's `failure` says why), or its credentials were refused or its account has none (`NOT_CONFIGURED`), or its boot script was too large. Nothing bills.
- `deleting`, then `deleted`.

Every change raises a `status` event ([Events](events.md)).

## Reading a tenant's server

[`get`](reference/register.md#get) returns the row as a [`ResourceInfo`](reference/types.md#resourceinfo), reactively from a query. The component can't authorise callers, so check the row belongs to the caller before you return it:

```ts
/** The caller's tenant, from their identity: never from an argument. */
async function tenantOf(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new ConvexError("sign in first");
  return identity.subject;
}
```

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

```ts
/** The caller's server as the register holds it (reactive), or `null`. */
export const myServer = query({
  args: { id: v.string() },
  returns: v.union(vResourceInfo, v.null()),
  handler: async (ctx, { id }): Promise<ResourceInfo | null> => {
    return await mine(ctx, id);
  },
});
```

For the id a region create returned, `get` follows the create to its latest attempt: see [Regions and failover](regions-and-failover.md#attempts-and-ids). To list servers, see [The register](the-register.md#listing-rows).

## Power

[`power`](reference/resources.md#power) switches a `created` or `booted` server on or off, or reboots it, through the provider's pool, after checking the server carries this deployment's fleet id:

```ts
/** Reboots the caller's server; `CAPABILITY` where its provider has no power control. */
export const reboot = mutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    if ((await mine(ctx, id)) === null) throw new ConvexError("no such server");
    await fleet.power(ctx, id, "reboot");
    return null;
  },
});
```

Every provider's adapter declares power control; a provider without it would get `CAPABILITY`.

## Expiry

`expiresAt` (epoch milliseconds) on a create is the time after which the sweep deletes the server, whatever the app does: a probe or a build box that cleans up after itself, even if the app forgets it. The sweep checks expiry on its daily run, so a server lives until the first sweep after its `expiresAt`. A protected server is reported, never deleted. Expiry is for servers; a reserved IP has none.

## Protection

A protected row can't be deleted: [`delete`](reference/resources.md#delete) throws `PROTECTED` until [`unprotect`](reference/resources.md#unprotect), and the sweep never deletes its resource, whatever its status. Create with `protected: true`, or protect a live row later:

```ts
/** Keeps a server out of every delete, the sweep's included, until `unprotect`. */
export const keep = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    await fleet.protect(ctx, id);
    return null;
  },
});
```

Adopted rows are protected from the start ([Adoption](adoption.md)).

## Deleting a server

[`delete`](reference/resources.md#delete) moves the row to `deleting` and queues the provider delete. Before it deletes anything, the provider call reads the resource and checks it carries this deployment's fleet id. If it doesn't (another deployment's server, or one whose label was removed), the delete is refused: a `deleteRefused` event, and the row goes back to its status. So a deployment holding another's rows (after a data import) can't delete the other's servers.

- A row still `requested`, or `failed`, becomes `deleted` at once: nothing was made.
- A row `creating` or `unknown` is deleted as soon as its create lands.
- A delete the provider refuses for the moment (a locked or busy server, a rate limit) is retried with backoff, up to eight attempts in all. After that the row stays `deleting`, a `deleteStuck` event is raised, and `tick` tries again every 15 minutes until it lands.
- A delete of a server never deletes its reserved IP: see [Reserved IPs](reserved-ips.md#keeping-an-address).

```ts
/** Deletes a server: the provider resource goes once it shows this deployment's fleet id. */
export const remove = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    await fleet.delete(ctx, id);
    return null;
  },
});
```

## Errors

Calls throw [`FleetError`](reference/types.md#fleeterror), whose `data.code` says which case it is: `NO_FLEET_ID` without a fleet id, `VALIDATION` for a create that can't be served as written (an undeclared account, region, firewall or key set, a bad name), `CAPABILITY` (with `data.capability`) for something the provider can't do, `PINNED` for a create its reserved IP or image rules out, `NOT_CONFIGURED` for a region create whose candidates' accounts have no credentials (as of the last catalog sync), `PROTECTED` for a delete of a protected row, and `NOT_FOUND` for an id that names no row. What the provider refuses later, in the background, lands on the row's `failure` and in a `status` event, never as a throw.
