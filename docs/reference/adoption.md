# Adoption

Bring existing provider resources into the register without replacing them, and read what an adoption run did. Both methods are on `Fleet`; construct it as described in [Fleet client](fleet-client.md#fleet).

## `adopt`

```ts
adopt(ctx: MutationCtx | ActionCtx, input: AdoptInput): Promise<string>;
```

Starts an adoption run for one account and one kind; returns the run's id at once. The provider's listing is paged in the background. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`AdoptInput`](types.md#adoptinput)), required:
  - `account` (`string`), required. A declared account's id.
  - `kind` ([`ResourceKind`](types.md#resourcekind)), required. What to adopt.
  - `match` ([`AdoptMatch`](types.md#adoptmatch)), required. Every criterion given must hold; at least one is needed.
  - `tenant` (`string`), optional. Stored on every adopted row.
  - `group` (`string`), optional. Stored on every adopted row.
  - `cost` (`{ hourly?: string; monthly?: string; currency: string }`), optional. Your own price, recorded with source `"app"`; without it the cost is unknown.

**Returns:** `Promise<string>`: the run's id, for [`adoptReport`](#adoptreport).

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.
- `adoption needs a match: ids, a namePrefix or a label`: `match` gives no criterion. The code is `VALIDATION`, as for every refusal here.
- `match.ids is empty`: `ids` is given empty; `match.ids has an empty id` when one of them is.
- `match.ids names more than`: more than [`MAX_ADOPT_IDS`](types.md#max_adopt_ids) ids.
- `match.namePrefix is empty`: `namePrefix` is given empty.
- `match.label is a [key, value] pair with a key`: `label` isn't one.
- `a reserved IP has no name to match: use ids or a label`: `namePrefix` with `kind: "reservedIp"`.

**Behaviour:**

- Each matching resource gets a row, `adopted` and `protected`: `created`, or `booted` for a running server. Nothing is replaced, rebuilt or reconfigured.
- Where the provider allows it, the fleet id and the row's token are then written onto the resource in place: a label or tag write, or, where the carrier is a name or a description, that field rewritten to end in the carrier. Where it can't be, the finding says `noCarrier`, and a delete is refused until the resource is tagged by its owner.
- A resource carrying another fleet's id is never touched, and one a live row already registers is skipped.
- An adopted resource is never reused for a declaration, and an adopted firewall's rules are never rewritten.
- Listing uses the `list` purpose; the in-place write uses `create`.
- On a provider that lists per location, only the locations the account's regions, catalog filter and rows name are listed.

**Example:**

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

**See also:** [Adoption](../adoption.md).

## `adoptReport`

```ts
adoptReport(ctx: QueryCtx | MutationCtx | ActionCtx, runId: string): Promise<AdoptReport | null>;
```

An adoption run and what it did. It works from a query (reactively), a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `runId` (`string`), required. An id `adopt` returned.

**Returns:** `Promise<AdoptReport | null>`: the run ([`AdoptReport`](types.md#adoptreport)) with its counters and first [`MAX_REPORT_FINDINGS`](types.md#max_report_findings) findings, or `null` for no such run. `finishedAt` is absent while the run is still listing or writing carriers.

**Example:**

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

**See also:** [Reading a run](../adoption.md#reading-a-run).
