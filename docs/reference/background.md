# Background work

The booted route and the methods meant for your crons: `tick` every minute, `sweep` daily, and the sweep's reports. The catalog's hourly sync is on [Catalog and availability](catalog.md#synccatalog). Every method here is on `Fleet`; construct it as described in [Fleet client](fleet-client.md#fleet).

## `bootedHandler`

```ts
bootedHandler(): PublicHttpAction;
```

The HTTP action a server calls once it has booted: a `POST` to the booted URL its boot script was given (`bootUrlBase`), carrying its single-use boot token. It takes no `ctx`: call it once, in `convex/http.ts`, and mount what it returns at the path of [`bootUrlBase`](fleet-client.md#optionsbooturlbase), for `POST`.

**Returns:** a `PublicHttpAction` to pass to `http.route`.

**Behaviour:**

- The token is read from a JSON body `{"token": "…"}` (any content type) or from `Authorization: Bearer <token>`, and only on `POST`. A Bearer header decides when present; an `Authorization` header of another scheme (a proxy's Basic auth, say) is ignored and the body is read. Only its SHA-256 leaves the handler.
- It is never read from the URL: a request with any query string, `?t=` included, is refused, because access logs record URLs.
- A live token answers `204` once: the server's row moves to `booted`, `bootedAt` is set, and `status` and `booted` events are raised. A boot that arrives while the row is still `creating` or `unknown` is accepted.
- Anything else, a spent, wrong or expired token, a token in the query string, or another method, gets the same `404` with no body.
- Without a [`bootUrlBase`](fleet-client.md#optionsbooturlbase), servers get no token, so only those made while one was declared can be answered `204`; there is no need to mount it.
- The events go to the `onEvent` of the fleet's options as they are when the server calls.

**Example:**

```ts
import { httpRouter } from "convex/server";
import { fleet } from "./fleet";

const http = httpRouter();

/**
 * Where a booted server reports in: the path of `bootUrlBase`. The handler
 * answers `204` once per server and a bodiless `404` to anything else.
 */
http.route({
  path: "/fleet/booted",
  method: "POST",
  handler: fleet.bootedHandler(),
});

export default http;
```

**See also:** [Boot scripts](../boot-scripts.md#the-booted-url).

## `tick`

```ts
tick(ctx: MutationCtx | ActionCtx): Promise<void>;
```

One reconciliation step, for a cron every minute. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.

**Returns:** `Promise<void>`, once the step's work is queued.

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.

**Behaviour:** each call takes the rows whose next check is due, at most 100 per mutation, scheduling itself for the rest:

- an `unknown` row is looked up by its token, and becomes `created` when found carrying this deployment's fleet id, or `failed` once the sweep's grace has passed (a firewall or key row after a minute; an image row after 24 hours, or the grace if longer, since a snapshot may be listed only once it completes). An `unknown` image is looked up every minute until it is 15 minutes old, every 5 minutes until 2 hours, then every 15 minutes;
- a row stuck `creating` for 15 minutes becomes `unknown`;
- a stuck delete is tried again every 15 minutes;
- a pending image, or a copy still transferring, is read again every minute;
- a made firewall whose declared rules changed is updated, and a refused update is retried with a growing pause; one its provider can never take is not sent, raises `updateRefused` once, and waits for the declaration to change;
- a server past its boot deadline raises `bootMissed`, when the scheduled check didn't.

Then, with [`retention`](fleet-client.md#optionsretention) set, it schedules one bounded batch of purging, in its own transaction: at most 50 register writes (`retention.rows`) and 50 deletes of sweep runs, adoption runs, findings and sightings (`retention.sweep`). Without it, nothing is purged.

Everything runs under the calling deployment's configuration, so a row imported from another deployment is never acted on with its own.

**Example:**

```ts
/** Every minute (`crons.ts`): resolves lost replies, retries stuck deletes, polls images, syncs firewall rules. */
export const tick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await fleet.tick(ctx);
    return null;
  },
});
```

**See also:** [The register](../the-register.md#reconciliation).

## `sweep`

```ts
sweep(ctx: MutationCtx | ActionCtx): Promise<string[]>;
```

Starts a sweep, for a daily cron: one run per declared account and resource kind, each listing the provider as scheduled steps. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.

**Returns:** `Promise<string[]>`: the runs' ids, for [`sweepReport`](#sweepreport).

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.

**Behaviour:**

- A resource is deleted only when it carries this deployment's fleet id, isn't on a protected row, is older than `sweep.grace`, and has no row, a `deleted` or `failed` row, or a live row whose `expiresAt` has passed (that row's own delete).
- An image whose row failed only because its token wasn't found in time (a slow snapshot) is reported as `late`, never deleted.
- Everything else of interest is reported, with a reason naming the case: `unlabelled`, `otherFleet`, `carrierNone`, `protected`, `held`, `late`, `missing` and `refused`. An unlabelled reserved IP attached to a server a live row of the same account registers (a Hetzner server's primary IP) is not reported.
- With `sweep.dryRun`, every delete is recorded as `wouldDelete` instead.
- Every declared account is visited, rows or none, and each kind its provider has; Linode's and GCP's inline keys have no run.
- A run on an account whose `credentials` handle answers `null` ends with `notConfigured`: quietly when the register holds no row of its kind there that may still exist, else with a `failure` naming the account and the count ([An account with no credentials](../the-sweep.md#an-account-with-no-credentials)).
- Nothing stops two sweeps from overlapping: don't run them closer together than one takes.

**Example:**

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

**See also:** [The sweep](../the-sweep.md).

## `sweepReport`

```ts
sweepReport(ctx: QueryCtx | MutationCtx | ActionCtx, runId: string): Promise<SweepReport | null>;
```

A sweep run and what it found. It works from a query (reactively), a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `runId` (`string`), required. An id `sweep` returned.

**Returns:** `Promise<SweepReport | null>`: the run ([`SweepReport`](types.md#sweepreport)) with its counters and first [`MAX_REPORT_FINDINGS`](types.md#max_report_findings) findings, or `null` for no such run. `notConfigured` marks a run that ended because its account has no credentials.

**Example:**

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

**See also:** [Reading a run](../the-sweep.md#reading-a-run).
