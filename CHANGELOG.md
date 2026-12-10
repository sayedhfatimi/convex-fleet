# Changelog

## 0.1.0 (unreleased)

The first release: a Convex component that creates, tracks and deletes cloud servers and the resources around them on Hetzner, AWS, Vultr, Linode and DigitalOcean. It provisions and records; it doesn't run a lifecycle. Every adapter is experimental until it passes its live test against a real account.

- **The `Fleet` client**, with accounts, regions, firewalls and key sets declared in code and checked at construction, and three handles of the app's own: `credentials` (a query or an action, asked per provider call with the account, the purpose and the job's fleet id, never stored), `bootScript` and `onEvent` (`{ event }`).
- **Five adapters** over `fetch` in Convex's default runtime, with no SDKs and no Node actions, each declaring its capabilities (`fleet.capabilities`); asking for an undeclared one throws `CAPABILITY`.
- **The register**: a row with a fresh token before every provider call, the fleet id and token carried on every resource (labels, tags, a name or a description), statuses from `requested` to `booted`, `deleted` or `failed`, and `unknown` for a lost reply, which `tick` reconciles by token.
- **Servers**: `createServer` in one place or in a declared region, `get`, `list` by region, group, account, tenant or kind, `power`, `delete` (only of a resource carrying this deployment's fleet id), `protect` and `unprotect`, and `expiresAt`.
- **Reserved IPs** that outlive their servers and pin the creates that use them, bound at create or once the server is ready, as each provider does it.
- **Firewalls and SSH keys**, declared once and made in each account or location on first need, kept to their declared rules by `tick`, and never deleted while a row registers them (the sweep removes orphans carrying this fleet's id). A firewall's `outbound` omitted allows all outbound traffic; `outbound: []` denies all, or is `CAPABILITY` where the provider can't express it (Hetzner, Vultr).
- **Images**: snapshots, copies where the provider copies images, base-image references resolved per location, and pinning by account and, where images are regional, by location.
- **Regions with failover** on proven capacity and quota refusals only, each attempt its own row (`attempt`, `attemptOf`), and events carrying `attemptOf` and `failingOver`.
- **Boot scripts** encoded and size-checked per provider, a single-use boot token that the server POSTs to the booted URL served by `bootedHandler` (in the body or as a Bearer header, never in the URL), and `bootMissed` after `bootDeadline`.
- **The sweep**: per account and kind, deleting only this deployment's orphans and expired resources past the grace, reporting the rest with a reason, with a dry run and `sweepReport`.
- **Adoption** of existing resources as protected rows, with the fleet id written in place where the provider allows it, and `adoptReport`.
- **The catalog**: locations, server types, net prices (excluding VAT) in the account's currency, stock, deprecations and limits, synced by `syncCatalog`, read with `catalog` and `availability`, and `catalogChanged` events.
- **Usage**: resource-hours and cost by tenant, account, kind and currency over a period, from an action (`usage`) or page by page (`usagePage`, `mergeUsage`), summed exactly.
- **Simulated accounts** for demos and staging, and `testEndpoints` for CI, guarded so real credentials reach only private hosts.
- **`@sayedhfatimi/convex-fleet/test`**: `register`, and a scriptable in-memory fake provider (`createFakeAdapter`, `registerAdapter`, `FAKE_ERRORS`).
