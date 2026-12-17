# Documentation

These are the pages of the convex-fleet documentation, in reading order. They are plain markdown, so they read the same here as on the docs site.

## Get started

- [Get started](get-started/README.md): install, mount, the fleet and its `credentials` query, events, a boot script, the booted route, the crons and a first server.
- [What your app writes](what-your-app-writes.md): the `Fleet` client, its declarations (or a user's, built per call), the three handles and the three crons.
- [Accounts and credentials](accounts-and-credentials.md): declared accounts, the `credentials` handle and its purposes, simulated accounts and test endpoints.

## Use the component

- [Servers](servers.md): creating, reading, powering and deleting servers, names, expiry and protection.
- [Reserved IPs](reserved-ips.md): addresses that outlive their servers, how each provider binds them, and sleep and wake.
- [Firewalls and SSH keys](firewalls-and-keys.md): declared once, made in each account or location on first need, and kept to the declared rules.
- [Images](images.md): snapshots, copies, base images, and how an image pins a create.
- [Regions and failover](regions-and-failover.md): declared candidates, what fails over and what doesn't, attempts and the ids they carry.
- [Boot scripts](boot-scripts.md): the `bootScript` handle, each provider's limits, the booted URL, its single-use token and the deadline.
- [The register](the-register.md): a row before every call, statuses, reconciliation, and listing rows.
- [The sweep](the-sweep.md): what it deletes, what it only reports, the grace, the dry run and its reports.
- [Adoption](adoption.md): bringing existing provider resources in without replacing them.
- [Catalog and prices](catalog-and-prices.md): locations, server types, net prices, stock, limits and change events.
- [Events](events.md): the `onEvent` hook, every event and the id each is about.
- [Usage](usage.md): resource-hours and cost over a period, and how billing time is counted.

## Trust

- [Security](security.md): credentials, boot scripts, the boot token, fleet ids, data imports and provider allowlists.
- [Verified live, and what is not yet](verified-live.md): what has been checked against real providers on 2026-12-10, the evidence, and the gaps still to prove.

## Providers

- [Providers](providers/README.md): the six adapters, each one's status, the capability matrix, and which capabilities each proved live.

## API reference

- [API reference](reference/README.md): what is public, which `ctx` each method takes, and the entry format.
- [Fleet client](reference/fleet-client.md): the `Fleet` constructor, `component`, `options` and every option.
- [Mounting](reference/mounting.md): `convex.config` and `ComponentApi`.
- [Resources](reference/resources.md): `createServer`, `createReservedIp`, `snapshot`, `copy`, `delete`, `power`, `protect`, `unprotect`.
- [The register](reference/register.md): `get`, `list`, `usage`, `usagePage`, `mergeUsage`.
- [Background work](reference/background.md): `bootedHandler`, `tick`, `sweep`, `sweepReport`.
- [Adoption](reference/adoption.md): `adopt`, `adoptReport`.
- [Catalog and availability](reference/catalog.md): `syncCatalog`, `catalog`, `availability`, `capabilities`.
- [Hooks](reference/hooks.md): the `credentials`, `bootScript` and `onEvent` options, `envCredentials` and the argument validators.
- [Types](reference/types.md): every exported type, `FleetError`, the return validators and the constants.
- [Testing](reference/testing.md): the `@sayedhfatimi/convex-fleet/test` helper and the fake provider.

## Built on convex-fleet

- [FleetDeck](https://github.com/sayedhfatimi/fleetdeck): an open-source (Apache-2.0) desktop control plane for servers on several clouds, built with Tauri v2, where users bring their own provider keys. It bundles a self-hosted Convex backend that runs this component, and each release ships builds for every platform.
