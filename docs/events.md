# Events

This page covers the `onEvent` hook: what the component tells your app, when, and how to map each event to the id your app holds.

## The hook

Declare an internal mutation with the exported argument validator, and name it in the options as `onEvent`. It receives `{ event }`: Convex refuses a union as a function's top-level arguments, so the event comes wrapped:

```ts
/**
 * Every event the fleet raises arrives here, wrapped as `{ event }`, through
 * the component's callbacks pool. This one keeps them for the app's pages.
 */
export const onEvent = internalMutation({
  args: onEventArgs,
  returns: v.null(),
  handler: async (ctx, { event }): Promise<null> => {
    await ctx.db.insert("fleetEvents", {
      event,
      server: heldId(event),
      at: Date.now(),
    });
    return null;
  },
});
```

Every event is queued in the same transaction as the change it reports, onto the component's own `callbacks` work pool, which runs at most five handlers at a time. So a slow or failing handler never holds up a provider call, but two events can run out of order: when the current state matters, read the row with [`get`](reference/register.md#get). Keep the handler small. Events carry ids and reasons only, never a credential, a boot script, a token or a URL.

## Every event

[`FleetEvent`](reference/types.md#fleetevent) is a union on `type`:

| `type`                 | When                                                                                                                                                                                                                                                                         | Fields beyond `type`                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `status`               | a row changed status                                                                                                                                                                                                                                                         | `id`, `status`, `previous`, `attemptOf?`, `failingOver?`      |
| `booted`               | a server called its booted URL                                                                                                                                                                                                                                               | `id`, `attemptOf?`                                            |
| `bootMissed`           | a server didn't call it by the boot deadline                                                                                                                                                                                                                                 | `id`, `attemptOf?`                                            |
| `attachFailed`         | a reserved IP failed to attach to a created server, retries exhausted                                                                                                                                                                                                        | `id` (the server), `reservedIp` (the IP's row), `reason`      |
| `firewallAttachFailed` | a declared firewall failed to attach to a server: one made again after it went missing ([Deleted outside the fleet](firewalls-and-keys.md#deleted-outside-the-fleet)), refused or out of retries, or a re-make that failed; or an adapter's `afterCreate` attach that failed | `id` (the server), `reason`                                   |
| `deleteRefused`        | a delete was refused (the resource carries another fleet's id, say); the row is back to its previous status                                                                                                                                                                  | `id`, `reason`                                                |
| `deleteStuck`          | a delete ran out of retries; `tick` tries again every 15 minutes                                                                                                                                                                                                             | `id`, `reason`                                                |
| `updateRefused`        | a firewall's rules update can never succeed (its provider lacks what the declaration needs); it is not sent, and is tried again only once the declaration changes                                                                                                            | `id` (the firewall), `reason`                                 |
| `sweepDeleted`         | the sweep deleted a provider resource                                                                                                                                                                                                                                        | `account`, `kind`, `providerId`, `runId`, `id?`               |
| `sweepReported`        | the sweep found something it may not delete, or would delete on a dry run                                                                                                                                                                                                    | `account`, `kind`, `providerId`, `runId`, `reason`, `id?`     |
| `catalogChanged`       | a price changed, a deprecation was announced, or a type was withdrawn                                                                                                                                                                                                        | `account`, `serverType`, `location?`, `field`, `old?`, `new?` |

An event's `id` is always the row it is about; `id` on the sweep's events is the resource's row, when it has one. A `sweepReported` reason starts with a word naming the case ([The sweep](the-sweep.md#what-it-only-reports)); a dry run's start `dryRun: would delete`. A `catalogChanged` event's prices are decimal strings in the account's currency, and a deprecation's `new` is a date in ISO 8601 ([Catalog and prices](catalog-and-prices.md#change-events)).

## Mapping an event to your id

A region create's later attempts are rows of their own, and their events carry `attemptOf`, the first attempt's id, the one `createServer` returned and your app holds. Two rules cover it:

- **Map an event to the id you hold with `attemptOf ?? id`.**
- **A `failed` status is final only when `failingOver` is absent.** The attempt that fails over to the next candidate raises `failed` with `failingOver: true`; the create goes on under the next attempt's row. The last attempt's `failed` carries no `failingOver`.
- **A firewall or key row can go `created` → `deleted` with no delete asked for**: its object was deleted at the provider, and the sweep or a refused create confirmed it ([Deleted outside the fleet](firewalls-and-keys.md#deleted-outside-the-fleet)). Its `failure` says why.
- **`creating` is not always followed by a result.** A server create the provider refuses as rate-limited goes back from `creating` to `requested` (a `status` event with `previous: "creating"`) and is queued again, up to five attempts ([Servers](servers.md#what-a-row-goes-through)). An app that starts billing on `creating` should stop again on that event.

A handler that logs each event, and warns only on a final failure:

```ts
/** One line for the app's log, by event type. */
function summary(event: FleetEvent): string {
  switch (event.type) {
    case "status":
      return `${event.id}: ${event.previous} → ${event.status}${event.failingOver ? " (failing over)" : ""}`;
    case "booted":
      return `${event.id} booted`;
    case "bootMissed":
      return `${event.id} never called its booted URL`;
    case "attachFailed":
      return `${event.id}: reserved IP ${event.reservedIp} not attached: ${event.reason}`;
    case "firewallAttachFailed":
      return `${event.id}: firewall not attached: ${event.reason}`;
    case "deleteRefused":
      return `${event.id}: delete refused: ${event.reason}`;
    case "deleteStuck":
      return `${event.id}: delete stuck: ${event.reason}`;
    case "updateRefused":
      return `${event.id}: rules update refused: ${event.reason}`;
    case "sweepDeleted":
      return `sweep ${event.runId} deleted ${event.kind} ${event.providerId} in ${event.account}`;
    case "sweepReported":
      return `sweep ${event.runId}: ${event.kind} ${event.providerId}: ${event.reason}`;
    case "catalogChanged":
      return `${event.account} ${event.serverType}${event.location ? ` at ${event.location}` : ""}: ${event.field} ${event.old ?? "-"} → ${event.new ?? "-"}`;
  }
}
```

```ts
/**
 * An `onEvent` handler. It receives `{ event }`. The id the app holds for a
 * server is `attemptOf ?? id`, and a `failed` status is final only without
 * `failingOver`.
 */
export const logEvent = internalMutation({
  args: onEventArgs,
  returns: v.null(),
  handler: async (_ctx, { event }): Promise<null> => {
    if (event.type === "status" && event.status === "failed") {
      const server = event.attemptOf ?? event.id;
      if (event.failingOver !== true) console.warn(`${server} failed for good`);
    }
    console.log(summary(event));
    return null;
  },
});
```

## Which handler gets an event

An event goes to the `onEvent` of the configuration that made the change: a create's events to the configuration the server was created under, a delete's and the sweep's to the calling deployment's, a booted call's to the options as they are when the server calls. Removing `onEvent` from the options stops the events of calls made without it.
