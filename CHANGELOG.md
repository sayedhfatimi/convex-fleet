# Changelog

## 0.1.2 (2026-12-11)

- **`list` by tenant and status**: `list({ tenant, kind, status })` lists a tenant's rows of one kind in one status, newest first, through a new index, `by_tenant_kind_status` (`tenant`, `kind`, `status`, `createdAt`) ([The register](https://convex-fleet.dev/the-register/#listing-rows)). `status` with `tenant` needs `kind`: without it the call is refused with `VALIDATION` `list: listing by tenant and status needs kind`. `status` alone, or with `kind` only, is now refused with `list: listing by status needs region, or kind with account or tenant` (was `… needs region, or account and kind`). `{ tenant }` and `{ tenant, kind }` read `by_tenant` as before, and every other filter `list` can't honour is still refused, never ignored.
- **`Capabilities.firewalls.denyAllOutbound`** (`boolean`, after `outbound`): whether the provider can express `outbound: []`, deny all outbound. `false` on Hetzner (a firewall with no outbound rules allows all) and Vultr (no outbound rules at all); `true` on AWS, Linode and DigitalOcean ([Providers](https://convex-fleet.dev/providers/#the-capability-matrix)). The field is required on `Capabilities`, so an adapter of your own registered with `registerAdapter` declares it too.
- **Region creates skip a candidate that can't deny all outbound**: a create naming a firewall with `outbound: []` passes over Hetzner candidates (`CAPABILITY` skip, capability `firewalls.outbound`), at the first attempt and on failover, instead of failing at the provider ([Regions and failover](https://convex-fleet.dev/regions-and-failover/#what-is-passed-over)). A region none of whose candidates can take it is refused before any write.
- **A direct Hetzner create naming a firewall with `outbound: []`** is now refused at the call with `CAPABILITY "firewalls.outbound"` (`this provider can't serve this create: it lacks firewalls.outbound`), and writes no row. Before, `createServer` wrote the row and returned its id, and then one of two things happened. Where the firewall was not yet made in the account, its firewall row and the server's row became `failed` with the adapter's message (`Hetzner firewalls can't deny all outbound traffic: …`). Where the firewall was already made in the account (declared earlier without `outbound: []`), the server was created behind that existing firewall, which still allows all outbound traffic, and only `tick`'s refused update showed it. The code and the capability name are unchanged; the message and where it surfaces are not. A firewall already made on Hetzner and later declared with `outbound: []` still fails at the adapter when `tick` updates it.
- **`@sayedhfatimi/convex-fleet/test`**: `FakeCapabilities.firewalls` takes `denyAllOutbound` as optional; absent, it is the `outbound` given, so existing fake declarations keep compiling. A fake declaring Hetzner's shape gives it: `{ attach: "atCreate", outbound: true, denyAllOutbound: false }`. Such a fake refuses `outbound: []` with `CAPABILITY "firewalls.outbound"`, as Hetzner does.

## 0.1.1 (2026-12-10)

- **Retention**, opt in: `retention: { rows?, sweep? }` in the options, each a duration ([The register](https://convex-fleet.dev/the-register/#retention), [The sweep](https://convex-fleet.dev/the-sweep/#retention)). Without it, nothing is purged, as in 0.1.0.
  - `rows`, at least `1d` (shorter is refused with `VALIDATION`): `tick` purges register rows that became `deleted` or `failed` longer ago, in bounded batches scheduled after its reconciliation, each in its own transaction (at most 50 writes a tick). It never purges a protected row, a live row, a row whose resource may still exist (an `unverifiable` create, or a row whose resource a sweep listed once it had ended, even if it was `failed` then and deleted since, until the sweep deletes it or two complete listings at least an hour apart no longer have it; this needs the sweep to run over every account and kind you retain), or a failover chain while any attempt in it is live; a chain goes only whole, and one longer than 50 rows is kept. A row that ended before 0.1.1 is counted from when retention first sees it. Purged rows drop out of `usage`.
  - `sweep`, at least `1d` (shorter is refused with `VALIDATION`): `tick` purges finished sweep and adoption runs older than that, with their findings, and sightings not listed for that long, or for 7 days if longer (at most 50 deletes a tick). A run still going is kept, and so is one whose orphan deletes or carrier writes have not all completed.
  - `retention` is part of the stored configuration, so changing it changes the config hash, and the component API's `config` argument (`ComponentApi`) gains `retention?: { rows?: string; sweep?: string }`.
- **Adoption**: a run stopped by a failed listing now finishes only once its pending carrier writes have landed, so a write that finds its resource gone still fails its row.
- **The component's `ping` query** declares its return validator (`v.string()`), so its type in `ComponentApi` is now `string` (was `any`).

## 0.1.0 (2026-12-10)

The first release: a Convex component that creates, tracks and deletes cloud servers and the resources around them on Hetzner, AWS, Vultr, Linode and DigitalOcean. It provisions and records; it doesn't run a lifecycle.

Every adapter ran its live test against a real, throwaway account on 2026-12-10 and passed it ([Verified live](https://convex-fleet.dev/verified-live/)), so all five are supported, with the capabilities proven live listed per provider ([Providers](https://convex-fleet.dev/providers/#capabilities-by-provider)). Some declared capabilities are unit-tested only: outbound firewall rules and boot script limits on every provider, failover on every provider (no create moved to a region's next candidate live; capacity refusals were recorded and matched live on Vultr, Linode and DigitalOcean, and no quota refusal anywhere), and DigitalOcean's power, snapshots and image transfers, among others. Vultr's `reserved_ipv4` at create was proven live but is not enabled.

The live tests proved, on all five providers:

- create with a boot script that called the booted URL;
- firewalls and keys made on first need;
- power, snapshots and reserved IPs kept through a delete and bound again (except DigitalOcean's power and snapshots, which were not run);
- reconciliation of a lost reply by token;
- the sweep, which deletes only this fleet's orphans and leaves other apps' objects in shared accounts alone;
- AWS's image copy to a second region, and deregistering both copies leaving no snapshot.

They also found what this release fixes:

- **Every provider request** sends its body buffered (Convex sent a `Request`'s body chunked, which EC2 read as empty).
- **Every provider request** times out (60 s; Linode 120 s), so a create left without a reply goes `unknown`, not `failed`.
- **Every reserved IP attach** reads the IP again before each try: one the provider already shows on the server (an attach whose reply was lost) is marked attached, not sent again and refused. On AWS, `Resource.AlreadyAssociated` for the instance asked for is the attach done (found in review, not live).
- **AWS:** a stopping instance is not `off`. An Elastic IP still held by a terminating instance, or listing no instance while its release finishes, is retried; once the retries run out, the failure recorded is EC2's refusal. A type priced in every location is `pricesComplete` (a price sample matched AWS's public price data).
- **DigitalOcean:** a reserved IP is deleted only once it is gone. A deleted droplet's or image's token tag, and a deleted firewall's selector tag, go with it; a droplet's delete keeps its firewalls' selector tags (a known limit: a firewall deleted while droplets still carry its tag leaves that tag behind). "subnet status is not available" is transient.
- **Linode:** "Linode busy." is busy. A deleted resource's token tag goes with it (with a token that has the account scope; unit-tested only, since the live test's token lacked that scope); one still listing an object is kept with a warning, and the shared fleet tag is never deleted.
- **Vultr:** a reserved IP still held after its server's delete is busy, from the attach ("IP is already attached to a server") and from a create naming it.
- **Capacity refusals** recorded live (a type or region the location can't take) fail over on Vultr, Linode and DigitalOcean. Quota refusals there don't, until one is recorded.

Each fix came with a failing test first. Which were run live again once written, and which are unit-tested with a live retest pending, is listed in [Verified live](https://convex-fleet.dev/verified-live/#fixed-from-what-the-live-tests-found), and the run's evidence is committed in `test/live/results/2026-12-10.md`.

What this release contains:

- **The `Fleet` client**, with accounts, regions, firewalls and key sets declared in code and checked at construction, and three handles of the app's own: `credentials` (a query or an action, asked per provider call with the account, the purpose and the job's fleet id, never stored), `bootScript` and `onEvent` (`{ event }`).
- **Five adapters** over `fetch` in Convex's default runtime, with no SDKs and no Node actions, each declaring its capabilities (`fleet.capabilities`); asking for an undeclared one throws `CAPABILITY`.
- **The register**: a row with a fresh token before every provider call, the fleet id and token carried on every resource (labels, tags, a name or a description), statuses from `requested` to `booted`, `deleted` or `failed`, and `unknown` for a lost reply, which `tick` reconciles by token.
- **Servers**: `createServer` in one place or in a declared region, `get`, `list` by region, group, account, tenant or kind, `power`, `delete` (only of a resource carrying this deployment's fleet id), `protect` and `unprotect`, and `expiresAt`.
- **Reserved IPs** that outlive their servers and pin the creates that use them, bound at create or once the server is ready, as each provider does it.
- **Firewalls and SSH keys**, declared once and made in each account or location on first need, kept to their declared rules by `tick`, and never deleted while a row registers them (the sweep removes orphans carrying this fleet's id). A firewall's `outbound` omitted allows all outbound traffic; `outbound: []` denies all, or is `CAPABILITY` where the provider can't express it (Hetzner, Vultr).
- **Images**: snapshots, copies where the provider copies images, base-image references resolved per location, and pinning by account and, where images are regional, by location.
- **Regions with failover** on capacity and quota refusals (both on Hetzner and AWS, from their documented codes; capacity on Vultr, Linode and DigitalOcean, recorded live), each attempt its own row (`attempt`, `attemptOf`), and events carrying `attemptOf` and `failingOver`.
- **Boot scripts** encoded and size-checked per provider, a single-use boot token that the server POSTs to the booted URL served by `bootedHandler` (in the body or as a Bearer header, never in the URL), and `bootMissed` after `bootDeadline`.
- **The sweep**: per account and kind, deleting only this deployment's orphans and expired resources past the grace, reporting the rest with a reason, with a dry run and `sweepReport`.
- **Adoption** of existing resources as protected rows, with the fleet id written in place where the provider allows it, and `adoptReport`.
- **The catalog**: locations, server types, net prices (excluding VAT) in the account's currency, stock, deprecations and limits, synced by `syncCatalog`, read with `catalog` and `availability`, and `catalogChanged` events.
- **Usage**: resource-hours and cost by tenant, account, kind and currency over a period, from an action (`usage`) or page by page (`usagePage`, `mergeUsage`), summed exactly.
- **Simulated accounts** for demos and staging, and `testEndpoints` for CI, guarded so real credentials reach only private hosts.
- **`@sayedhfatimi/convex-fleet/test`**: `register`, and a scriptable in-memory fake provider (`createFakeAdapter`, `registerAdapter`, `FAKE_ERRORS`).
