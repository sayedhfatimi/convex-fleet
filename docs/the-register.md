# The register

This page covers the register: the component's table of every resource it has made or adopted, written before each provider call, compared with the providers by reconciliation and the sweep, and read with `get` and `list`.

## A row before every call

Every create writes its row first, with a fresh random token, and only then calls the provider. The resource is made carrying the deployment's fleet id and the row's token, in the place its adapter declares for that kind ([`IdCarrier`](reference/types.md#idcarrier)):

- **labels**: `convex-fleet/fleet` and `convex-fleet/token` on Hetzner; `convex-fleet-fleet` and `convex-fleet-token` on GCP, whose label keys allow only lower-case letters, digits, `_` and `-`;
- **tags**: the same two keys on AWS; on DigitalOcean, Vultr and Linode, whose tags are bare strings, `convex-fleet-fleet:<fleet id>` and `convex-fleet-token:<token>`;
- **name** or **description**: `cf-<fleet id>-<token>` at the end, after your name and a hyphen;
- **none**, where the provider has nowhere to put it (DigitalOcean's reserved IPs, Linode's for now, and Linode's and GCP's inline keys, which make no object at all).

So a resource whose create reply was lost can be found again by its token wherever it carries one, and nothing is ever deleted unless it carries this deployment's fleet id. Each row also keeps the fleet id and the configuration it was created under.

## What a row holds

[`get`](reference/register.md#get) and [`list`](reference/register.md#list) return rows as [`ResourceInfo`](reference/types.md#resourceinfo). Among its fields:

- `kind`, `account`, `provider`, `location`, `tenant`, `name` and `status`;
- `fleetId`: the fleet id the row was written under;
- `providerId`, the provider's id once it is known, and `ip` for servers and reserved IPs;
- `protected` and `adopted`;
- `group`: a declared firewall's or key set's name, or for images the first image's row id;
- `region`, `attempt` and `attemptOf` on a region create's rows;
- `keySetNames` on a server: the declared key sets its create named, absent when it named none;
- `costAtCreation`, `createdAt`, `startedAt`, `bootedAt`, `deletedAt` and `expiresAt`;
- `failure`: why a row failed, or what is going wrong with it;
- `observed`: what the provider last reported (`state`), when (`at`), and `missing` with `missingSince` once the sweep found it gone.

Rows stay in the register after their resource is deleted, as `deleted`, so [usage](usage.md) can count them, until [retention](#retention) purges them, if you turn it on.

## Reconciliation

A create whose reply was lost (a timeout, a dropped connection, a provider error that doesn't say whether it acted) marks its row `unknown`, never `failed`: the provider may have made it. [`tick`](reference/background.md#tick), run every minute, looks each `unknown` row up by its token a minute later and every minute after:

- found, carrying this deployment's fleet id: the row is `created`, with its provider id, as if the reply had arrived;
- not found once the sweep's grace has passed (an hour by default): the row is `failed`. A firewall or key row waits only a minute, so a server create waiting on it can go ahead with a fresh one.

A row stuck `creating` for 15 minutes (its action died) becomes `unknown` and is looked up the same way. A kind that carries no fleet id can't be found by token, so its ambiguous create is `failed` as `unverifiable` at once. `tick` also retries stuck deletes, reads pending images, brings made firewalls to their declared rules, and is the backstop for boot deadlines.

The sweep is the other half: it lists what each account holds and compares it with the rows ([The sweep](the-sweep.md)).

## Refreshing a row

[`refresh`](reference/register.md#refresh) reads one resource now, for a "refresh" button or a resync after your backend slept, between `tick` (which reads only `unknown` rows, `booted` ones whose provider id isn't known yet, and pending images) and the daily sweep. It queues the read and returns at once:

- an `unknown` row (or a `booted` one whose provider id isn't known yet) is looked up by its token, as `tick` does, with [reconciliation](#reconciliation)'s outcomes and events: an `unknown` row found becomes `created`, and one not found past the grace `failed`; a `booted` row stays `booted`, gaining its provider id when found, with a note on `failure` when not;
- a `created` image is read as `tick` polls a pending one;
- any other `created` or `booted` row (a server, reserved IP, firewall or key) is read by its provider id: `observed` becomes what the provider reports (`state` and `at`, dropping `missing`), a server's or reserved IP's `ip` too (removed when the provider reports none, as for a stopped AWS instance with no Elastic IP), and a `failure` an earlier refresh's read wrote is cleared; any other stays (a firewall update's refusal still backing off, an attach's, a power call's). A read writes nothing over what was recorded on the row after it began (a power call's result or refusal, a newer read). A resource the provider no longer shows gets `observed.missing`, as the sweep marks it, and one not provably this fleet's by the rule `power` and `delete` apply (another fleet's id, or no fleet id where the kind carries one, adopted rows included) only a `FOREIGN` `failure` (a read notes that, or its own refusal, only on a row still live, with nothing observed since it began, and where the row shows no other failure); either way the status never changes and no event is raised. Within a minute of the create a miss writes nothing, since the provider may not show it yet.

A row with nothing to read (`requested`, `creating`, `deleting`, `deleted`, `failed`) or another fleet's is left alone, and a repeat while a refresh of the row is queued does nothing. `refresh` says which it was ([`RefreshOutcome`](reference/types.md#refreshoutcome)), so your app can tell its user without copying these rules:

- `queued`: a read was queued;
- `alreadyQueued`: a refresh of the row was queued less than five minutes ago and its read hasn't ended, so nothing more was queued;
- `nothingToRead`: the row's status has nothing to read, even when it ended while an earlier refresh's read was out;
- `otherFleet`: the row is another fleet's (imported data), whatever its status.

This is how an app with no booted signal ([Without a callback](boot-scripts.md#without-a-callback)) learns a server is up: its `observed.state` becomes `running`.

## Retention

Without [`retention`](reference/fleet-client.md#optionsretention), nothing is ever purged: every row stays, `deleted` and `failed` ones included. With `retention.rows` set, each [`tick`](reference/background.md#tick) purges rows that became `deleted` or `failed` longer ago than that duration, which is at least a day (the constructor refuses less with `VALIDATION`):

```ts
/** Keeps a month of ended rows and three months of sweep history. */
export const keepTheRecent: FleetOptions["retention"] = {
  rows: "30d",
  sweep: "90d",
};
```

A row is never purged while any of these holds:

- it is protected;
- it is live (any status but `deleted` and `failed`);
- its resource may still exist: a create whose outcome could never be known (`unverifiable`), or a row whose resource a sweep listed once the row had ended (a `late` image, an orphan whose delete was refused, a `failed` row the sweep listed before the app deleted it, since deleting a `failed` row makes no provider call), until the sweep deletes it or two complete listings at least an hour apart no longer have it (one listing can briefly leave out a resource that exists). That is recorded on the row, so purging the sweep's history, or a sweep that stops running, never lets the row go. This only protects rows the sweep lists: run the sweep over every account and kind you retain, or a resource that outlived its row is never seen, and its row goes once `rows` has passed;
- it is part of a region create's failover chain and any attempt in that chain is live. A chain is purged only whole, once every row in it qualifies, so `get` of the first id keeps working while the chain is live. A chain longer than 50 rows is kept.

A row kept for one of these reasons is looked at again a `rows` later. After its reconciliation, each tick schedules one retention batch in its own transaction, so nothing in it can undo the tick's work. A batch makes at most 50 register writes (purges, and clocks started or moved on), so a backlog clears over successive ticks. A row that became `deleted` or `failed` before 0.1.1 is counted from when retention first sees it, not from its `deletedAt`, so a sweep has a full `rows` to find a resource that outlived it.

A purged row is gone: `get` of its id returns `null`, and a surviving row that names it (a server's `reservedIp`, `firewalls` or `keyRows`, an image's `source` or `group`) keeps the id. A resource that appears at the provider after its row is purged has no row, so the sweep treats it as an orphan.

**Usage:** a purged row drops out of [usage](usage.md). With `retention.rows` on, `usage` over a period that ended longer ago than `rows` is incomplete: read the figures you need to keep before then.

## Listing rows

[`list`](reference/register.md#list) reads one page of rows through one index, newest first among rows whose keys are equal, reactively from a query. The first of these filters given chooses the index, and only the filters listed with it may be given; any other is refused with `VALIDATION`, never ignored:

| First filter given | May also take                  | Rows                                                                  |
| ------------------ | ------------------------------ | --------------------------------------------------------------------- |
| `region`           | `status`; `kind` (`"server"`)  | the servers a declared region's creates made, every attempt           |
| `group`            | `kind` (required), `account`   | a declared firewall's or key set's copies, or an image and its copies |
| `account`          | `kind` (required), `status`    | an account's rows of one kind                                         |
| `tenant`           | `kind`, `status` (with `kind`) | a tenant's rows                                                       |
| `kind`             | nothing                        | every row of one kind                                                 |
| none               | nothing                        | every row                                                             |

`status` alone is refused: it needs `region`, or `kind` with `account` or `tenant`. A tenant's rows in one status are listed per kind: `{ tenant, kind, status }`, newest first.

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

```ts
/** The caller's servers, in every status, newest first. */
export const myServers = query({
  args: { paginationOpts: paginationOptsValidator },
  returns: vListResult,
  handler: async (ctx, { paginationOpts }): Promise<ListResult> => {
    const tenant = await tenantOf(ctx);
    return await fleet.list(ctx, { tenant, kind: "server", paginationOpts });
  },
});
```

## Imported data

A deployment's data imported into another (prod's into dev, say) brings prod's rows, and with them the power to read them, but not the power to act on prod's resources: deletes, power changes and reconciliation run under the calling deployment's own configuration and fleet id, so a delete of an imported row is refused at the provider (`deleteRefused`), and the deployment's `credentials` handle refuses jobs carrying another fleet id.

To spot an imported row, compare its `fleetId` ([`ResourceInfo`](reference/types.md#resourceinfo)) with the deployment's own: a row written under another fleet id is another deployment's, and its resource is never deleted here.

Leave the component's Workpool tables out of an import. A job in flight when the export was taken carries the configuration it was queued under, prod's, and would act under prod's fleet id once imported. Scheduled functions aren't imported either; `tick` is the backstop for the checks they would have run.
