# API reference

The exact contract of `@sayedhfatimi/convex-fleet`: the `Fleet` client class you construct in your Convex app, its options, the component definition you mount in `convex.config.ts`, and the test helper. Every public method, option, type, validator and constant has one entry with its signature, the `ctx` it needs, its parameters, what it returns and what it throws.

## What is public

The public API is whatever the `exports` map in `package.json` exposes:

- `@sayedhfatimi/convex-fleet`: the `Fleet` class, `FleetOptions` and the other exported types, `FleetError`, `envCredentials`, `mergeUsage`, the argument validators (`credentialsArgs`, `bootScriptArgs`, `onEventArgs`), the return validators (`vResourceInfo`, `vSweepReport`, `vAdoptReport`, `vCatalogView`, `vAvailability`, `vAccountStatus`, `vFleetEvent`, `vRefreshOutcome`, `vUsageReport`, `vUsagePage`) and the constants (`DEFAULT_SWEEP_GRACE`, `DEFAULT_BOOT_DEADLINE`, `MAX_REPORT_FINDINGS`, `MAX_CATALOG_READ`, `MAX_ADOPT_IDS`, `MAX_USAGE_UNPRICED`).
- `@sayedhfatimi/convex-fleet/convex.config` (also importable as `@sayedhfatimi/convex-fleet/convex.config.js`): the default export you pass to `app.use`.
- `@sayedhfatimi/convex-fleet/_generated/component.js`: the `ComponentApi` type, which is what `new Fleet(...)` takes as its first argument.
- `@sayedhfatimi/convex-fleet/test`: `register` and a default export carrying `register`, `schema` and `modules`, for tests that use `convex-test`, and the fake provider: `createFakeAdapter`, `FAKE_ERRORS`, `registerAdapter`, `resetAdapters` and their types.

Calling `components.fleet.*` directly is not a supported API. The component's own functions are internal and can change in any release; go through the `Fleet` class.

## Which context each method takes

Each method of `Fleet` takes a Convex `ctx` as its first argument, except `bootedHandler` and `capabilities`, which take none. A method that only reads the register accepts a query, mutation or action `ctx`; a method that writes it accepts a mutation or action `ctx`; `usage`, which reads the register a page at a time as separate queries, needs an action `ctx`.

| Method             | Context it accepts        |
| ------------------ | ------------------------- |
| `createServer`     | mutation or action        |
| `delete`           | mutation or action        |
| `power`            | mutation or action        |
| `createReservedIp` | mutation or action        |
| `snapshot`         | mutation or action        |
| `copy`             | mutation or action        |
| `get`              | query, mutation or action |
| `list`             | query, mutation or action |
| `refresh`          | mutation or action        |
| `usage`            | action only               |
| `usagePage`        | query, mutation or action |
| `bootedHandler`    | no ctx                    |
| `tick`             | mutation or action        |
| `sweep`            | mutation or action        |
| `sweepReport`      | query, mutation or action |
| `adopt`            | mutation or action        |
| `adoptReport`      | query, mutation or action |
| `protect`          | mutation or action        |
| `unprotect`        | mutation or action        |
| `syncCatalog`      | mutation or action        |
| `catalog`          | query, mutation or action |
| `availability`     | query, mutation or action |
| `accounts`         | query, mutation or action |
| `capabilities`     | no ctx                    |

No method calls a provider in the caller's transaction: creates, deletes, power changes, listings and syncs are queued on the component's work pools and run in the background, so they work from a mutation.

The `ctx` types in the signatures (`QueryCtx`, `MutationCtx` and `ActionCtx`) are not exported by the package. They are your app's own, from `./_generated/server`.

## Conventions

- Ids are strings: a row's id is the component's document id, as a `string`. Store them as strings. On a region create, the id returned is the first attempt's, and row-addressed methods given it follow the create to its latest attempt.
- Times (`createdAt`, `startedAt`, `bootedAt`, `deletedAt`, `expiresAt`, a usage period's `from` and `to`) are numbers of epoch milliseconds.
- Durations in the options (`sweep.grace`, `bootDeadline`) are strings: a number and a unit, `s`, `m`, `h` or `d` (`"15m"`, `"1h"`, `"2d"`).
- Prices and costs are decimal strings in a currency, never floats.
- The component throws [`FleetError`](types.md#fleeterror) for everything an app might handle; its `data.code` says which ([`ErrorCode`](types.md#errorcode)). Each entry lists the codes it throws. What a provider refuses later, in the background, lands on the row's `failure` and in an event, never as a throw.
- `tenant` is whatever your app decides. The component can't authorise callers: take it from `ctx.auth` or your own tables, never from a client's arguments.

## Entry format

Each entry is a heading with the bare public name, such as `createServer`, `options.accounts` or `ResourceInfo`, followed by these parts, in this order, leaving out the ones that do not apply:

1. The signature, as you would call it.
2. The context it needs.
3. Parameters: one bullet per parameter with its type, and whether it is required, optional or what it defaults to. Nested fields are indented bullets.
4. What it returns.
5. Errors: what it throws and when.
6. Behaviour notes, only where the code shows it.
7. An example, where one helps.
8. See also: the topic page that explains when to use it.

## Index

- [Fleet client](fleet-client.md): the `Fleet` constructor, `component`, `options` and every option, `options.<key>`.
- [Mounting](mounting.md): `convex.config` and the `ComponentApi` type.
- [Resources](resources.md): `createServer`, `createReservedIp`, `snapshot`, `copy`, `delete`, `power`, `protect` and `unprotect`.
- [The register](register.md): `get`, `list`, `refresh`, `usage`, `usagePage` and `mergeUsage`.
- [Background work](background.md): `bootedHandler`, `tick`, `sweep` and `sweepReport`.
- [Adoption](adoption.md): `adopt` and `adoptReport`.
- [Catalog and availability](catalog.md): `syncCatalog`, `catalog`, `availability`, `accounts` and `capabilities`.
- [Hooks](hooks.md): the `credentials`, `bootScript` and `onEvent` options, `envCredentials`, and the argument validators `credentialsArgs`, `bootScriptArgs` and `onEventArgs`.
- [Types](types.md): every exported type, `FleetError`, the return validators and the constants.
- [Testing](testing.md): `register`, the default export, and the fake provider of `@sayedhfatimi/convex-fleet/test`.
