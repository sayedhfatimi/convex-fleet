# The sweep

This page covers the sweep: a scheduled comparison of the register with what each declared account lists, which deletes only what is provably this deployment's and reports everything else of interest. It is how a resource that bills with no row, or a row whose resource is gone, comes to light.

## Running it

[`sweep`](reference/background.md#sweep) starts one run per declared account and resource kind, including accounts with no rows left, and returns the runs' ids. Each run lists the provider page by page as scheduled steps on the provider's work pool, one location at a time where the provider lists per location (AWS). On GCP each run reads one aggregated listing for the account and kind (every zone's servers, every region's reserved IPs) or the project's global list (images, firewall rules); a zone or region Google reports unreachable fails that listing, so nothing in it is taken as gone. Run it daily from a cron:

```ts
/** Daily (`crons.ts`): compares the register with every declared account. */
export const sweep = internalMutation({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx): Promise<string[]> => {
    return await fleet.sweep(ctx);
  },
});
```

Nothing stops two sweeps from overlapping, so don't schedule them closer together than one takes.

## What it deletes

A provider resource is deleted only when all of these hold:

1. it carries this deployment's fleet id;
2. it isn't on a protected row;
3. it is older than the grace, `sweep.grace` (an hour unless you set another duration). The age is the provider's creation time where it reports one, or else the time the sweep first saw the resource, so a resource without a creation time (AWS's addresses and security groups, Vultr's reserved IPs) waits a full grace from its first sighting;
4. and it has no row, or a `deleted` or `failed` row (a create that failed, or a resource that appeared after its row was given up on), or a live row whose `expiresAt` has passed. An image whose row failed only because its token wasn't found in time is the exception: it is reported (`late`), never deleted.

An orphan's delete reads the resource again and checks its fleet id right before the delete. An expired row is deleted through its own row, as a call to [`delete`](reference/resources.md#delete) would be, so its status events follow. A reserved IP that a live server still holds is reported (`held`), never deleted for its expiry.

## What it only reports

Everything else of interest is reported, as a finding on the run and a `sweepReported` event, with a reason that starts with a word naming the case:

| Reason prefix | What it found                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| `unlabelled`  | a resource carrying no fleet id at all: made outside the fleet, or its label was removed                  |
| `otherFleet`  | a resource carrying another fleet's id (another deployment's)                                             |
| `carrierNone` | a resource of a kind its provider can't label (DigitalOcean's and Linode's reserved IPs) with no live row |
| `protected`   | a protected row's resource that would otherwise be deleted                                                |
| `held`        | an expired reserved IP that a live server holds                                                           |
| `late`        | an image that appeared after its row was given up on for not being found (a slow snapshot)                |
| `missing`     | a live row whose resource the provider no longer lists (a declared firewall or key is also made again)    |
| `refused`     | a delete the provider or the fleet-id check refused, or whose retries ran out                             |

Reports repeat on every sweep while their condition holds. On GCP the `default` network's own firewall rules (`default-allow-ssh` and the rest) are among them, `unlabelled`, as any rule made outside the fleet is. An unlabelled reserved IP attached to a server that a live row of the same account registers is that server's, not a leak, and isn't reported: Hetzner lists the primary IPs a server gets at create among its reserved IPs, with no labels. One attached to a server the register doesn't hold, or to none, is still reported `unlabelled`. So is one whose server's row has no provider id yet (`requested`, `creating`, or `unknown` before reconciliation finds it): a one-off while the server is made. To quiet an `unlabelled` resource you mean to keep, [adopt](adoption.md) it: a live adopted row is silent. A `late` image is quieted the same way: adopt it to keep it, or delete it at the provider.

A live row whose resource is missing gets `observed.missing` and `missingSince`, the time it was first found missing, which [usage](usage.md#how-time-is-counted) stops counting at. The missing check runs only after a complete listing, and skips rows made within the last minute. A server, reserved IP or image row is never deleted for being missing: your app decides.

A declared firewall or key row the next create would reuse (this fleet's, not adopted, `created`, its firewall or key still declared; protected or not) is the exception, since every create naming it would be handed a dead id. As one complete listing can briefly leave out an object that exists, the sweep reads it again by its id; only if the provider answers that it has no such object does the row go `deleted`, with no provider call, a `status` event (`created` → `deleted`) and its reason on `failure`, and the next create makes the object afresh. A firewall is made again at once for the live servers that list it, and attached to each ([Deleted outside the fleet](firewalls-and-keys.md#deleted-outside-the-fleet)). A dry run reads and moves nothing, and a read the provider refuses moves nothing.

The sweep also finishes what reconciliation would: a listed resource matching an `unknown` row by its token makes the row `created`.

## A dry run first

With `sweep.dryRun`, every delete becomes a `wouldDelete` finding and a `sweepReported` event whose reason starts `dryRun: would delete`, and nothing is deleted. Start a new deployment this way, read its reports, then turn it off:

```ts
/** A new deployment's sweep: it reports what it would delete, and touches nothing younger than two hours. */
export const watchFirst: FleetOptions["sweep"] = { dryRun: true, grace: "2h" };
```

## Retention

Every run's findings and every sighting stay unless you turn on [`retention.sweep`](reference/fleet-client.md#optionsretention). With it set, each [`tick`](reference/background.md#tick) purges sweep runs, and [adoption](adoption.md) runs, that finished longer ago than that duration, with their findings, and the sightings (when a resource without a creation time was first and last listed) the sweep hasn't listed for that long, or for 7 days, whichever is longer. The 7-day floor keeps a sighting past the next listing even with a daily sweep and `sweep: "1d"`, so a resource the provider gives no creation time (AWS security groups and Elastic IPs; Vultr, Linode and DigitalOcean reserved IPs) keeps its first-seen time, and its grace never starts over. A complete listing already drops the sightings of resources it no longer has. A run still going is never purged, nor a sweep run whose orphan deletes, or an adoption run whose carrier writes, have not all completed. Each tick deletes at most 50 of these, so a backlog clears over successive ticks. `retention.sweep` is at least a day: the constructor refuses less with `VALIDATION`, so a run's late work has time to land and your app time to read the findings.

[`sweepReport`](reference/background.md#sweepreport) of a purged run returns `null`. An orphan's delete that lands after its run was purged is not recorded on any run. Purging a resource's sighting only restarts its grace if it is listed again.

A row whose resource a sweep still lists once the row has ended (or failed: deleting a `failed` row through the client makes no provider call, so its resource may outlive the delete) carries that on the row itself, so purging the findings never lets [`retention.rows`](the-register.md#retention) purge it: it is kept until the sweep deletes the resource or two complete listings, completed at least an hour apart, no longer have it. That only covers the accounts and kinds you sweep: run the sweep over every account and kind you retain. One listing that leaves it out only notes the miss, since a provider's listing can briefly lag (DigitalOcean's lagged about 70 seconds live); a listing that has it again forgets the miss.

## Reading a run

[`sweepReport`](reference/background.md#sweepreport) returns a run's counters and its first 1,000 findings (`more` when there are more), each with the provider id, the location, the row id if there is one, the action (`deleted`, `wouldDelete` or `reported`) and the reason:

```ts
/** What one sweep run (an account and a kind) found. */
export const sweepFindings = internalQuery({
  args: { runId: v.string() },
  returns: v.union(vSweepReport, v.null()),
  handler: async (ctx, { runId }): Promise<SweepReport | null> => {
    return await fleet.sweepReport(ctx, runId);
  },
});
```

- `finishedAt` is set once the run has listed everything and checked for missing rows. An orphan's delete lands after that, asynchronously, and its finding is written when it does.
- `incomplete` says why a listing stopped early (a page cap, a repeated cursor). Missing resources weren't looked for on that run.
- `failure` says why a run stopped: the credentials or the provider refused the listing, or its account has no credentials while the register holds rows there that may still exist.
- `notConfigured` is set on a run that ended because its account has no credentials (below).

## An account with no credentials

A run on an account whose `credentials` handle answers `null` ([Accounts with no credentials](accounts-and-credentials.md#accounts-with-no-credentials)) can't list anything, so it ends with `notConfigured: true`:

- **Quietly**, with no `failure`, no findings and no warning, when the register holds no row of the run's kind in that account that may still exist: no live row, and no `deleted` or `failed` row whose resource a sweep still listed (`presentAt`). An app that declares a provider it hasn't given keys to sees nothing.
- **Loudly** otherwise, with a `failure` naming the account and the count (`NOT_CONFIGURED: account … has no credentials on this deployment, but the register holds 2 server rows there that may still exist`, up to `500 or more`) and a warning: those resources may exist, and nothing is watching them. Each kind's run counts only its own kind, so the account's other kinds can end quietly.

The sweep can't see a resource with no row at all (made by another deployment with the same fleet id, or a row since purged), so a quiet run says nothing about those. A run whose account loses its keys partway through its listing ends the same way, with the findings it had (orphans its earlier pages found are still deleted) and `incomplete` set, since missing rows weren't looked for. An orphan's delete that meets no credentials is reported `refused`, as before.

## Why not delete by name

Deleting what looks like the app's by name prefix is unsafe while two deployments share a provider account: dev would delete prod's servers. The sweep deletes by fleet id only, and every delete, swept or called, checks the fleet id on the resource itself first. Give each deployment its own fleet id ([Security](security.md#a-fleet-id-per-deployment)).
