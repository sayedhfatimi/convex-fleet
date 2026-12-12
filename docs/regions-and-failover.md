# Regions and failover

This page covers declared regions: an ordered list of candidates that a create tries in turn, which refusals move it to the next, what is skipped or pinned, and how each attempt's row and events point back at the id your app holds.

## Declaring a region

A region is a name and its candidates, each an account, a location and a server type, with an optional base image. The component ships no region names; your app declares its own, and a candidate names its server type explicitly, since the component never decides that one provider's type equals another's:

```ts
  regions: [
    {
      name: "eu",
      candidates: [
        {
          account: "hetzner-main",
          location: "fsn1",
          serverType: "cx22",
          image: "ubuntu-24.04",
        },
        {
          account: "hetzner-main",
          location: "nbg1",
          serverType: "cx22",
          image: "ubuntu-24.04",
        },
        {
          account: "aws-main",
          location: "eu-central-1",
          serverType: "t3.small",
          image: "ubuntu-24.04",
        },
      ],
    },
  ],
```

## Creating in a region

A region create names the region instead of a place, and may name an image every attempt uses; without one, each candidate's own `image` is used as a base reference:

```ts
/**
 * Starts a web server in the `eu` region: its candidates are tried in
 * order, the next only when one is out of capacity or quota. Returns the
 * id the app keeps; `fleet.get` follows it to the attempt that ran.
 */
export const launch = internalMutation({
  args: { name: v.string(), tenant: v.optional(v.string()), role: v.string() },
  returns: v.string(),
  handler: async (ctx, { name, tenant, role }): Promise<string> => {
    return await fleet.createServer(ctx, {
      region: "eu",
      name,
      tenant,
      firewalls: ["web"],
      keySets: ["ops"],
      bootParams: { role },
    });
  },
});
```

It returns the first attempt's id. That is the id your app keeps: [`get`](reference/register.md#get), [`delete`](reference/resources.md#delete), [`power`](reference/resources.md#power), [`snapshot`](reference/resources.md#snapshot), [`protect`](reference/resources.md#protect) and [`unprotect`](reference/resources.md#unprotect) given it follow the create to its latest attempt.

## What fails over

Each candidate is tried in order. The create moves to the next candidate when the provider refuses it for **capacity** or **quota**, and only on a provider whose adapter declares it can tell those refusals apart (`failover.capacity` and `failover.quota`):

- **Hetzner and AWS**: their adapters classify capacity and quota refusals from each provider's reference and field evidence, so both fail over. Their live tests provoked none of these codes, so they rest on the documentation ([Verified live](verified-live.md)).
- **Vultr, Linode and DigitalOcean** document none. Their live tests recorded one capacity refusal each (a type or region the location can't take), so capacity fails over there. Quota refusals were not recorded, so a quota refusal there is final and never fails over (`failover.quota` is `false` in [Providers](providers/README.md#the-capability-matrix)).
- **GCP**: its adapter classifies capacity refusals (`ZONE_RESOURCE_POOL_EXHAUSTED`, `ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS`, `REGION_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS`) and quota refusals (`QUOTA_EXCEEDED`, `quotaExceeded`) from Google's documentation, so both fail over. Its live test (2026-12-11) recorded a quota refusal and classed it, proving the quota matcher live; no capacity refusal was provoked, so the capacity matcher rests on Google's documentation, and the hop to a region's next candidate never ran live ([Verified live](verified-live.md#gcp-results-us-central1-a-e2-micro)). A candidate is a zone, so a region fails over zone to zone. Google often reports these refusals only when the create's operation finishes, so a GCP create waits on its zone operation, up to about four minutes, and fails over on what it reports. A create still running when that wait runs out is left `unknown`, never failed over, and reconciled by its token.

An attempt whose account has no credentials (its `credentials` handle answers `null` when the create runs) also fails over to the next candidate, on every provider whatever its `failover` flags: no provider call was made, so there is nothing to tell apart. Its row is `failed` with `NOT_CONFIGURED`. A create pinned to a reserved IP still doesn't fail over (below), and a job imported from another deployment, whose handle answers `null` for every candidate, walks the whole chain, one `failed` row per candidate and no provider call ([Accounts with no credentials](accounts-and-credentials.md#accounts-with-no-credentials)).

Nothing else fails over. A rate limit (a 429, or AWS's `RequestLimitExceeded`) queues the same attempt again on the same candidate, after the provider's `Retry-After`, up to five attempts, then fails its row ([Servers](servers.md#what-a-row-goes-through)). A credentials error (a handle that throws, or the provider refusing the credentials), a validation or an unknown error ends the create with the row `failed`, and a lost reply leaves the row `unknown` for reconciliation, never trying a second candidate meanwhile, so failover never leaves a second server untracked. The chain also stops when a delete is asked for during an attempt.

## What is passed over

Before any write, the create leaves out the candidates that can't take it, without a row:

- a candidate whose provider lacks what the create needs: firewalls, outbound firewall rules, denying all outbound (`outbound: []` on Hetzner and Vultr), SSH keys, reserved IPs or images;
- a candidate whose location takes no boot script, where the provider's boot scripts depend on the location (Linode and DigitalOcean) and the app has a `bootScript` handle. The catalog says which locations take one, so this needs a synced catalog; a location the catalog hasn't synced yet is tried, and the provider decides;
- a candidate where the create's image is still pending ([Images](images.md#an-image-pins-a-create));
- a candidate whose account the last catalog sync found with no credentials (`NOT_CONFIGURED`). It is checked last, so a candidate that could never take the create says why (a capability, a boot script) instead. This is as of that sync, so it can lag by one sync interval: an account given keys is passed over until the next sync, and one whose keys went is tried, and its attempt fails over as above.

A GCP candidate is not passed over for a server name it can't take: GCP names start with a letter, so a create whose `name` starts with a digit fails on the first GCP candidate it reaches with `VALIDATION`, which ends the create. Start names with a letter in regions with GCP candidates.

A create no candidate can take is refused with the first passed-over candidate's error, naming every candidate passed over. A candidate with no image, for a create that names none, is refused up front with `VALIDATION`, as is a provider image id for a region whose candidates span providers.

## What pins a create

A reserved IP or a registered image pins a create ([Reserved IPs](reserved-ips.md#an-ip-pins-a-create), [Images](images.md#an-image-pins-a-create)): only the candidates in the pinned account (and location) are tried, and `PINNED` is thrown when none is. A create pinned to a reserved IP never fails over at all, not even to another server type in the same location, except on GCP: there the pin is the IP's region, and a refused attempt fails over to the next candidate in the IP's region, another server type or another zone ([Reserved IPs](reserved-ips.md#gcp-regional-addresses-pinned-to-a-region)).

## Attempts and ids

Each attempt has its own row, written before its provider call, with its own token and its own boot token:

- `region`: the region's name, on every attempt;
- `attempt`: `{ index, of }`, the candidate's place in the declared list (from 0) and the list's length. It is not a count: a passed-over candidate leaves a gap, so a first attempt may be `{ index: 2, of: 3 }`;
- `attemptOf`: on the later attempts, the first attempt's id; absent on the first.

`get` on the first id returns the latest attempt, whose own `id` is that attempt's row; `attemptOf` names the first. `get` on a later attempt's id returns that row itself. [`list`](reference/register.md#list) by `region` shows every attempt, newest first, failed ones included.

## Events from a failover

An event's `id` is always the row it is about, and the later attempts' events carry `attemptOf`. So:

- **map an event to the id your app holds with `attemptOf ?? id`;**
- **a `failed` status is final only when `failingOver` is absent.** The attempt that fails over raises `failed` with `failingOver: true`, and the next attempt's events follow. The last attempt's `failed` carries no `failingOver`.

The example's `onEvent` keeps every event under the id the app holds:

```ts
/** The id the app holds for an event's server: a failover's later attempts carry the first one's. */
function heldId(event: FleetEvent): string | undefined {
  if ("attemptOf" in event && event.attemptOf !== undefined) {
    return event.attemptOf;
  }
  return "id" in event ? event.id : undefined;
}
```

## Availability

[`availability`](reference/catalog.md#availability) returns a region's candidates in order, each with the synced catalog's stock signal and its account's limits with their headroom:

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

It is advisory. A provider's stock signal under-reports real stock (Hetzner's is "only an indicator"), and a provider with no signal reports `null`, unknown, never available. Whether to grey a choice out or try anyway is the app's policy; a create stays authoritative. See [Catalog and prices](catalog-and-prices.md#stock-and-limits).
