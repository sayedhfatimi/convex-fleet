# Adoption

This page covers adoption: bringing resources that already exist at a provider into the register without replacing them, so the sweep, usage and deletes cover them too. Servers that keep an older price only while they are never replaced can join the fleet this way.

## Adopting

[`adopt`](reference/adoption.md#adopt) names an account, a kind and what to match, and returns a run id at once; the provider's listing is paged in the background, as the sweep's is:

```ts
/**
 * Brings existing servers into the register, without replacing them: every
 * server whose name starts `worker-` gets a row, adopted and protected.
 * Returns the run's id; the listing is paged in the background.
 */
export const adoptWorkers = internalMutation({
  args: {},
  returns: v.string(),
  handler: async (ctx): Promise<string> => {
    return await fleet.adopt(ctx, {
      account: "hetzner-main",
      kind: "server",
      match: { namePrefix: "worker-" },
      tenant: "internal",
    });
  },
});
```

`match` ([`AdoptMatch`](reference/types.md#adoptmatch)) takes any of three criteria, and every one given must hold; at least one is needed:

- `ids`: provider ids, at most 500;
- `namePrefix`: the start of the resource's name (a reserved IP has no name to match: use `ids` or a label);
- `label`: a `[key, value]` pair, matched against key/value labels or tags, or as the bare tag `key:value` where the provider's tags are bare strings.

`tenant` and `group` are stored on every adopted row. `cost` records your own price figure (source `"app"`); without it the cost is unknown, and usage lists the row as unpriced rather than costing it at zero.

## What adoption does to each resource

Each listed resource that matches gets a row, `adopted` and `protected`: `created`, or `booted` for a running server. Adoption never replaces, rebuilds or reconfigures a resource. Where the provider allows it, it then writes this deployment's fleet id and the row's token onto the resource in place, so later deletes and sweeps can prove it is this deployment's:

- on providers whose carrier is a label or tag, that is one label or tag write;
- on providers whose carrier is a **name or description**, adoption rewrites that field in place to carry the fleet id: Vultr renames an adopted SSH key with the carrier at the end of its name, and rewrites an adopted firewall group's description. An app that looks such a resource up by its name will find the name changed.

A resource carrying another fleet's id is never touched, and one a live row already registers is skipped.

## Protected, and never a declaration's

- Adopted rows are protected from the start: the sweep never deletes their resources, and [`delete`](reference/resources.md#delete) throws `PROTECTED` until you [`unprotect`](reference/resources.md#unprotect) the row, in a separate call.
- An adopted resource is never reused for a declaration. An adopted firewall is not made to serve a declared firewall, even one with the same name as its `group`, and its rules are never rewritten: they stay its owner's. Declare the rules you want and let the fleet make its own firewall, then delete the adopted one.
- An adopted row counts in [usage](usage.md) from its adoption.

## On GCP

- **Servers and images** carry the fleet id in labels (`convex-fleet-fleet`, `convex-fleet-token`), so adoption writes it in place with one label write, keeping the resource's other labels.
- **Reserved IPs** carry it at the end of their name, and an address can't be renamed, so an adopted address is `noCarrier`. Its row's location is the address's region, which the pin takes since 0.3.0, but it still can't be bound: a create naming it writes its row, which fails with `FOREIGN` at the create, before any instance is made (0.2.x refused it with `PINNED` before any write) ([Reserved IPs](reserved-ips.md#gcp-regional-addresses-pinned-to-a-region)).
- **Firewall rules** are listed as the fleet's rule groups, and every other rule on its own, by its name (the `default` network's `default-allow-ssh`, say). A rule can be adopted as a row, but it never gets the fleet id (`noCarrier`): the adapter has no in-place write for rules, so the fleet never deletes an adopted rule: a delete of its row is refused (`FOREIGN`), and the sweep leaves it alone. The GCP adapter itself also refuses to delete any rule that isn't one of the fleet's rule groups, before any request, so a rule whose description was made to look like the fleet's is safe too.

## Reading a run

[`adoptReport`](reference/adoption.md#adoptreport) returns the run's counters and its first 1,000 findings, once `finishedAt` is set:

```ts
/** What an adoption run did with each resource it listed, once `finishedAt` is set. */
export const adoptionReport = internalQuery({
  args: { runId: v.string() },
  returns: v.union(vAdoptReport, v.null()),
  handler: async (ctx, { runId }): Promise<AdoptReport | null> => {
    return await fleet.adoptReport(ctx, runId);
  },
});
```

Each finding ([`AdoptFinding`](reference/types.md#adoptfinding)) has an action and a reason that starts with a word naming the case:

- `adopted`: the row is written and the resource carries this fleet's id, or will once its write lands (`carrierQueued`, then `carrierSet`), or already did (`carrierKept`); or its kind can carry none (`carrierNone`), and the row's stored fleet id decides a direct delete.
- `noCarrier`: the row is written, but the resource carries no fleet id of this fleet's, because the adapter can't write one in place or the write was refused. A delete of such a row is refused (`FOREIGN`) until the resource is tagged by its owner.
- `skipped`: no row was written (`otherFleet`, `registered`, `notFound` for an id not listed), or the row written was failed before its write landed (`gone`, `otherFleet`). A row failed that way stays protected, so nothing ever deletes that resource.

`pending` counts writes not yet landed; `incomplete` says why a listing stopped early, and `failure` why a run stopped. A stopped run still finishes only once its pending writes have landed, so each one's finding and row are settled first. Adoption raises no event of its own; a row failed during its write raises a `status` event.

## Where it looks

On a provider that lists per location (AWS), adoption lists the locations it knows of for the account: its region candidates' locations, its catalog filter's locations, and the locations its rows use. A resource elsewhere isn't seen, and an id there is reported `notFound`: name its location in the account's `catalog.locations` first.

On a provider that lists account-wide, adoption reads one listing per account and kind: on GCP, one aggregated listing of every zone (servers) or region (reserved IPs), and the project's global images and firewall rules.

Adoption lists with the `list` purpose, and writes the fleet id with `create`: a handle that hands out only read access for `create` gets `noCarrier` with the refusal as its reason.
