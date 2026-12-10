# Verified live, and what is not yet

This page says what has been checked against real providers, which so far is nothing, and lists, adapter by adapter, what each one's live test must prove before it is called supported.

**Every adapter ran its live test on 2026-12-10**, against throwaway accounts on Hetzner, AWS, Vultr, Linode and DigitalOcean: [Results](#results) says what passed, what didn't, and what was fixed. Each adapter stays **experimental** until every capability it declares has passed. [Providers](providers/README.md) marks each one's status.

## What is checked today

- **Each adapter's suite** runs on every change against recorded replies, built from the provider's own API reference (its OpenAPI document or documented examples), or, where a reply is undocumented, from field evidence. It checks every request the adapter sends and every reply it parses, error classification, paging and the carrier on every kind.
- **The component's suite** runs the register, reconciliation, failover, materialisation, the booted signal, the sweep, adoption, the catalog and usage end to end in `convex-test`, against an in-memory fake provider that the adapters' interface defines ([Testing](reference/testing.md)).
- **The example app's suite** deploys the example against the fake, and the docs' code samples are type-checked against the real API.

None of that proves a provider behaves as its reference says. The live tests do.

## How a live test runs

Each adapter's live test runs against a real, throwaway account of its provider: it creates, reads, powers and deletes each kind of resource the adapter claims, loses a reply on purpose and reconciles it, boots a server that calls its booted URL, runs the sweep and adoption, and syncs the catalog. An adapter is marked supported only once every capability it declares has passed. A capability that fails is fixed, or its declaration is narrowed.

## What each live test must prove

### Hetzner

- That `422 placement_error` means capacity, so it fails over; it isn't in the reference's error table.
- The primary IP create body: `location` without `assignee_type`, as the reference says for an unassigned IP.
- That `423 locked` on a delete (a primary IP just unassigned, say) is retried, as busy.
- That a tcp or udp rule with no ports is accepted as `1-65535`.
- That a server create resolves the architecture from a base image's name.
- That price strings keep one precision, so change events don't fire on a reformatted price.
- That user data runs only for servers from system images, which no capability expresses yet.
- That a firewall still applied elsewhere answers its delete with `422 resource_in_use`.
- That a server's `ipv6` is the /64 network Hetzner reports (`2001:db8::/64`), not a single address.

### AWS

- The `DescribeInstanceTypes` and `DescribeInstanceTypeOfferings` reply shapes, which the reference gives no example of, and whether the offerings filter takes wildcards.
- The Price List `GetProducts` filters and its `regionCode` attribute.
- `DescribeImages` paging, and Canonical's image names for Ubuntu 22.04.
- The `NoSuchResourceException` body, and the `GetAWSDefaultServiceQuota` reply.
- Whether a `RunInstances` reply carries the tags it was given.
- ICMPv6 rules, and the IPv6 form security groups store.
- `ModifyInstanceAttribute` replacing an instance's security groups.
- Whether tags can be added after create to Elastic IPs and key pairs; until then adoption can't label those two.
- How long an Elastic IP's association takes once the instance leaves `pending`.

### Vultr

- Binding a reserved IP at create (`reserved_ipv4`); until then the adapter attaches it once the instance is `active`.
- Whether a snapshot reboots the instance (declared not to).
- The user data size limit (64 KiB assumed) and any location or OS gate.
- Detaching a firewall group from an instance.
- How firewall rules for every port and for `0.0.0.0/0` are echoed back, so rule updates don't churn.
- That tags with a colon are accepted, and that the tag filter matches exactly.
- Snapshot statuses beyond `pending` and `complete`, and plans' architecture (all reported `x86`).
- The capacity and quota error codes. Until they are recorded, a Vultr refusal never fails over.
- That a plan offered only with a private network counts as out of stock, and that a `409` on delete is a busy resource.

### Linode

- Reserved IP tags, sent at create: once proven, reserved IPs carry the fleet id (`carriers.reservedIp` becomes `tags`); until then they are a kind the sweep only reports.
- Reserved IP list paging, and the `X-Filter` forms for booleans and tags.
- A firewall named at create on an account using Linode interfaces (the adapter asks for the legacy interface generation), and attaching one later.
- Server labels starting with a digit, which the reference is unclear about.
- Images captured with `cloud_init: true` keeping their boot script support.
- The error replies for capacity, quota, busy and an invalid token. Until they are recorded, a Linode refusal never fails over.
- The boot script limit: 65,535 bytes once encoded (49,149 before) is assumed.
- The region capability names for premium, GPU and accelerated types, and distributed regions.

### DigitalOcean

- The text of the `422` a locked droplet answers with.
- Deleting a reserved IP while it is assigned (the adapter unassigns it first).
- Re-creating a tag that already exists, which writing the fleet id onto an adopted resource does.
- ICMP rules without ports, and `"0"` meaning every port.
- The explicit allow-all outbound rules sent for a firewall that declares none.
- Whether a pending snapshot is listed, and an image's regions during a transfer.
- What `?tag_name=` answers for a tag nobody has.
- Hourly prices rounded to five decimals, and sizes' architecture (all reported `x86`).
- The capacity and quota error codes. Until they are recorded, a DigitalOcean refusal never fails over.

### The component on a real deployment

- The booted URL called by a real server, and that the token doesn't appear in the deployment's request logs.
- Every kind created, swept and adopted under one fleet id, with a second fleet id's resources in the same account left alone.

## Results

The live tests ran on 2026-12-10 from `test/live/` (its driver's header says how), on a Convex deployment of their own, one fleet id (`livetest`), and throwaway accounts: Hetzner hel1, AWS eu-central-1 (with eu-west-1 for image copies), Vultr ewr, Linode gb-lon and DigitalOcean fra1. Every resource was deleted, and each account was listed empty, apart from objects other apps own, which every sweep reported and left alone.

### Fixed from what the live tests found

Each fix came with a failing test first, and with the recorded reply as its fixture where there was one ([fixtures](https://github.com/sayedhfatimi/convex-fleet/blob/main/test/fixtures/README.md)).

- **Request bodies (every provider).** Convex's runtime sends a `Request` object's body chunked, with no `Content-Length`, and EC2's Query API reads such a body as empty, so every AWS call failed. Every request now goes out with its body buffered.
- **Request timeout (every provider).** A Vultr create waited about 5 minutes on a reply that never came. Every request now times out: after 60 s, or 120 s on Linode, the slowest provider. A timed-out create is ambiguous: its row goes `unknown` and is found by its token, never `failed`.
- **AWS: a stopping instance.** `stopping` read as `off`, and a snapshot of a stopping instance is refused. Only `stopped` is `off` now.
- **AWS: an Elastic IP rebound after a terminate.** EC2 refuses the new association with `Resource.AlreadyAssociated` for about 25 s after the terminate. The address may already list no holder in that window. While its holder is shutting down, terminated or not yet listed, the refusal is busy and the attach is retried; a live holder's refusal stands.
- **DigitalOcean: a reserved IP deleted while its droplet is destroyed.** The unassign ran, the DELETE answered 204, and the IP stayed, while its row went `deleted`. The delete now waits for the unassign to finish, and reads the IP after the DELETE: still listed is busy, and the delete is retried.
- **DigitalOcean: leftover tags.** Every create left its own tags behind. A deleted droplet's or image's token tag, and a deleted firewall's selector tag, are now removed, but only once DigitalOcean reports nothing carries them. The fleet tag is never removed.
- **DigitalOcean: "subnet status is not available".** A region's first droplet on a new account was refused with this, and the same create worked minutes later. It is `transient` now, so the row goes `unknown`, not `failed`.
- **Linode: "Linode busy."** A shutdown sent just after a reboot is answered 400 "Linode busy." for about 50 s. It is busy now, and power calls are retried.
- **Vultr: a reserved IP still held after its server's delete.** Vultr answers 400 "IP is already attached to a server" (from the attach) or "Floating IPv4 address is already attached to another server" (from a create) for 30 to 124 s. Both are busy now, and the attach is retried.
- **Capacity refusals (Vultr, Linode, DigitalOcean).** Each live test recorded one capacity refusal, and capacity now fails over on all three (see Failover matchers below).

### The component, live

- **Proven: the booted URL.** Real servers on every provider ran their boot scripts and called the booted URL; their rows moved to `booted`. The URL carries no token, and the handler refuses a query string. The deployment's request logs could not be read back through the CLI to check this a second way.
- **Proven: reconciliation by token.** On every provider, a server was made at the provider with a row's token, and that row was left `unknown`: an imported row stood in for a create whose reply was lost. The next `tick` found the server by its token, moved the row to `created` with its provider id and catalog cost, and `fleet.delete` deleted it. A create job that really hung (Vultr) left its row `unknown`, and with no server found it went `failed` after the 1-hour grace.
- **Proven: the sweep keeps to its own fleet.**
  - On every provider, a dry run marked the planted orphans `wouldDelete` and reported another fleet id's firewall as `otherFleet`.
  - The live run deleted only the orphans.
  - Objects other apps own in the shared accounts (a firewall and a key on Vultr, a firewall on Linode, an SSH key on DigitalOcean) were reported `unlabelled` and kept their ids.
  - On Linode, an expired server (`expiresAt` 5 minutes) was marked `wouldDelete` by the dry run, deleted by the live run, and gone 3 s later.
- **Found: expiry is no backstop without a sweep.** `expiresAt` acts only when a sweep runs; this deployment ran none on a schedule, so every resource was deleted explicitly. `createReservedIp` and `snapshot` take no `expiresAt`.
- **Not proven:** adoption and protection were not run live.

### Per provider

#### Hetzner results (hel1, cpx02)

Proven:

- Create with a boot script, firewall and key set, all carrying labels.
- The catalog's cost recorded on the row.
- Reboot, off and on.
- A snapshot taken while off: `available`, then deleted.
- A server's automatic primary IPs deleted with it.
- A primary IP created with `location` and no `assignee_type`, bound at create, kept through a delete, and bound again.
- A `udp` rule with no ports echoed as `1-65535`.
- The architecture resolved from the image name.
- Prices that keep one precision across syncs, and that match the price page (whose figures include a €0.50 a month IPv4).
- A second key with the same public key refused.

Not proven:

- `422 placement_error` as capacity.
- `423 locked` retried.
- User data only for system images.
- `422 resource_in_use` for a firewall still applied.
- The IPv6 `/64`.

Found:

- The reserved-IP listing includes every server's automatic primary IPs, which have no labels, so the sweep reports them `unlabelled` while their server lives.

#### AWS results (eu-central-1, t4g.nano)

Proven:

- Create with a boot script, security group and key pair, all carrying tags.
- The catalog sync (`DescribeRegions` and `DescribeInstanceTypes` in us-east-1, offerings, Price List).
- Reboot, off and on.
- `CreateImage` from a stopped instance.
- `CopyImage` to eu-west-1, as a new row grouped with the original.
- `DeregisterImage` with `DeleteAssociatedSnapshots` leaving no AMI and no EBS snapshot in either region.
- An Elastic IP associated once the instance left `pending`, kept through a terminate, and associated again through the release lag (with the fix above).
- The sweep across the grace for security groups, which carry no creation time: the first run records the sighting, and a run after the grace deletes the orphan.

Not proven:

- A create pinned to the copy's location: `RunInstances` is denied in eu-west-1, so this is unit-tested only.
- `VcpuLimitExceeded`: a t3.2xlarge (8 vCPU) launched even though the account's synced quota is 5 vCPUs. It was terminated at once. The matcher is kept from the docs.
- The other capacity and quota codes.
- Whether the Price List sample matches the public pricing page: prices stay `pricesComplete: false`.

Found:

- The catalog reads `DescribeRegions` and `DescribeInstanceTypes` in us-east-1, so a key limited to one region can't sync it. A follow-up for 0.1.x: read them in the account's declared region.
- AccessDenied messages carry the account id and an authorization URL; these end up in a row's failure text.

#### Vultr results (ewr, vc2-1c-1gb)

Proven:

- Create with a boot script, firewall group and key, all carrying tags.
- Reboot, off and on accepted.
- A snapshot `available` in about 3.5 minutes, then deleted.
- A reserved IP attached once the instance was ready, kept through a delete, and attached again through the release lag (with the fix above).
- `reserved_ipv4` at create binds once the IP is free (`instance_id: ""`). It stays `afterReady` for 0.1.0.
- A plan the region doesn't offer refused as 400 "Cannot add instance plan is not available in the selected region": `capacity`.
- A delete while provisioning answered 409 "Server is currently locked" for about 35 s, then accepted.

Not proven:

- Quota refusals.
- Whether a snapshot reboots the instance.
- The boot script limit.
- Firewall group detach.

Found:

- **Ubuntu 24.04 needs a plan with at least 1 GB of memory.** `vc2-1c-0.5gb` is refused with "requires a plan with at least 1000 MB memory". The catalog can't know an image's minimum, so only the create says so.

#### Linode results (gb-lon, g6-nanode-1)

Proven:

- Create with a boot script and firewall (keys go inline).
- Reboot, off (retried through "Linode busy.", with the fix above) and on.
- An image `available` in about 5.5 minutes, then deleted.
- A reserved IP made with its tags, found by the tag filter, attached at create, kept through a delete, and attached again.
- A delete while provisioning gone in 1 s.
- A region restricted for new resources refused as 400 "Resource creation in this region is currently restricted. Please select another region.": `capacity`.

Not proven:

- Quota refusals.
- Reserved IPs carrying the fleet id. Their tags were kept and the tag filter found one live, but `carriers.reservedIp` stays `none` until the adapter reads them.
- A firewall on an account using Linode interfaces.
- The boot script limit.

Found:

- **Tags are account objects on Linode.** A delete removes its resource's token tag once nothing carries it; the fleet tag is never deleted, since a create could take it up between the check and the delete (an operator may remove an empty one by hand). A token without the account scope can't read or delete tags, so a deleted resource's token tag stays behind, empty. Give the token that scope, or have an operator remove empty `convex-fleet-token:` tags.

#### DigitalOcean results (fra1, s-1vcpu-512mb-10gb)

Proven:

- Create with a boot script, firewall (applied through its selector tag) and key.
- A reserved IP attached once the droplet left `new`, kept through a delete, and attached again.
- A delete while provisioning accepted at once.
- A size the region doesn't offer refused as 422 `unprocessable_entity` "Size is not available in this region.": `capacity`.
- Tag cleanup after a delete: the token tag goes, and the fleet tag stays.

Not proven:

- Power, snapshot and image transfer: the run that covered them was refused at create ("subnet status is not available").
- The droplet-limit (quota) refusal: the limit is 10, so it wasn't provoked.
- A droplet's keys read back from the droplet: the API lists none.

Observed once, cause unclear:

- **A reserved IP held for about 35 minutes.** After its droplet was destroyed, every unassign errored, and every DELETE was refused 422 or answered 204 without effect, until DigitalOcean released it 34m39s after the destroy. In the same window DigitalOcean's API misbehaved elsewhere too, so this is likely a transient on DigitalOcean's side. With the fix above, such a delete stays `deleting` (busy, then `deleteStuck` and a retry every 15 minutes) until the IP is gone, and the row never says `deleted` over a live IP.
- **A key still listed about 70 s after its delete.** GET by fingerprint already answered 404, while GET by id and the key listing still showed it. A repeat delete was gone everywhere within 5 s.

### Failover matchers

A provider's `failover.capacity` or `failover.quota` is `true` only for a class with at least one matcher proven live in this run. Hetzner's and AWS's flags were already `true` from their documentation and stay so.

| Provider     | Class    | Matches                                                                                                  | Status                                                          | Flag             |
| ------------ | -------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------- |
| Hetzner      | capacity | code `resource_unavailable`                                                                              | documented                                                      | `capacity: true` |
| Hetzner      | capacity | code `placement_error`                                                                                   | documented (field evidence)                                     |                  |
| Hetzner      | quota    | code `resource_limit_exceeded`                                                                           | documented                                                      | `quota: true`    |
| AWS          | capacity | codes `InsufficientInstanceCapacity`, `InsufficientAddressCapacity`, `Unsupported`                       | documented                                                      | `capacity: true` |
| AWS          | quota    | codes `VcpuLimitExceeded`, `InstanceLimitExceeded`, `AddressLimitExceeded`, `SecurityGroupLimitExceeded` | documented (`VcpuLimitExceeded` not reproduced live)            | `quota: true`    |
| Vultr        | capacity | 400 "…plan is not available in the selected region"                                                      | proven live (`vultr/createInstance.planUnavailable.json`)       | `capacity: true` |
| Vultr        | quota    | none                                                                                                     | not present                                                     | `quota: false`   |
| Linode       | capacity | 400 "Resource creation in this region is currently restricted…"                                          | proven live (`linode/postLinodeInstance.regionRestricted.json`) | `capacity: true` |
| Linode       | quota    | none                                                                                                     | not present                                                     | `quota: false`   |
| DigitalOcean | capacity | 422 "Size is not available in this region."                                                              | proven live (`digitalocean/createDroplet.sizeUnavailable.json`) | `capacity: true` |
| DigitalOcean | quota    | none                                                                                                     | not present                                                     | `quota: false`   |

"subnet status is not available" (DigitalOcean) is `transient`, not capacity: the same create succeeded minutes later.

### Timings observed (2026-12-10)

Seconds, one or two runs each, as measured; not service levels.

|                                                | Hetzner cpx02 | AWS t4g.nano                      | Vultr vc2-1c-1gb   | Linode g6-nanode-1                               | DigitalOcean s-1vcpu-512mb   |
| ---------------------------------------------- | ------------- | --------------------------------- | ------------------ | ------------------------------------------------ | ---------------------------- |
| create → provider running                      | 30            | 17                                | about 15           | 87                                               | 29                           |
| create → booted callback                       | 61            | 21–30                             | 72                 | 121                                              | 109                          |
| power off → off                                | under 20      | 20                                | not measured       | 30 after a busy spell of about 50 after a reboot | not run                      |
| power on → running                             | about 30      | 19                                | 10                 | 33                                               | not run                      |
| snapshot → available                           | 17            | 194 (copy to another region: 123) | about 215          | about 323                                        | not run                      |
| delete → gone                                  | about 24      | under 60 (shutting-down)          | about 3            | 1–3                                              | 16                           |
| reserved IP attach                             | at create     | 11–14 after create                | 10–13 after create | at create                                        | 36–39 after create           |
| reserved IP released after its server's delete | about 24      | 22–27                             | 30–124             | under 20                                         | under 10 (once about 35 min) |

### The defaults, checked against those timings

- **`bootDeadline` (15 minutes by default)**: the slowest boot callback took about 2 minutes (Linode), so the deadline leaves a wide margin.
- **`CREATING_STUCK_MS` (15 minutes)**: a create's requests now time out after 60 s, or 120 s on Linode, so a create action ends well inside it.
- **Vultr's attach poll (36 reads, 5 s apart, about 3 minutes) and DigitalOcean's (12 reads, 5 s apart, about 1 minute)**: both providers had their servers ready within about 30 s.
- **The retry window for attach, power and delete (8 attempts from 2 s, doubling, about 8.5 minutes)** covers the busy spells and release lags seen: Linode about 50 s, Vultr up to 124 s, EC2 about 27 s. DigitalOcean's 35-minute IP hold was longer, and is covered by `deleteStuck` and its 15-minute recheck, which retries until the resource is gone.
- **The image miss window (24 hours) and the sweep grace (1 hour)**: no image took more than about 6 minutes to become available, and the grace made AWS's untimed security groups wait for a second sweep, as designed.
- **Linode's delete while provisioning** went through at once, and a 5-minute `expiresAt` raised no `deleteStuck`.

### Still unproven

Everything the live tests did not prove, for the next round. None of these was run again.

- **Every provider: quota.** No quota refusal was recorded anywhere. Hetzner's and AWS's quota failover rests on their documentation. `VcpuLimitExceeded` was not reproduced: an 8-vCPU type launched under a synced 5-vCPU quota. DigitalOcean's droplet limit (10) was not provoked.
- **Hetzner and AWS: capacity.** Their capacity codes come from their documentation only: Hetzner's `resource_unavailable` and `placement_error`, and AWS's `InsufficientInstanceCapacity`, `InsufficientAddressCapacity` and `Unsupported`.
- **Hetzner:**
  - `423 locked` retried;
  - `422 resource_in_use` for a firewall still applied;
  - user data only for system images;
  - the IPv6 `/64`;
  - outbound firewall rules;
  - the 32 KiB boot script limit;
  - a create naming a primary IP before its release.
- **AWS:**
  - a create pinned to a copied image's location;
  - Price List prices against the pricing page (`pricesComplete` stays `false`);
  - ICMPv6 and IPv6 rule forms;
  - `ModifyInstanceAttribute` replacing security groups;
  - tags added after create to Elastic IPs and key pairs (adoption);
  - `DescribeImages` paging;
  - the catalog for a key limited to one region (a 0.1.x follow-up: read in the account's region).
- **Vultr:**
  - whether a snapshot reboots;
  - the 64 KiB boot script limit;
  - firewall group detach;
  - how firewall rules echo back;
  - a plan offered only with a private network;
  - `reserved_ipv4` at create: proven, but not enabled in 0.1.0.
- **Linode:**
  - reserved IPs carrying the fleet id (their tags are kept and found, but the adapter doesn't read them yet);
  - `X-Filter` boolean forms;
  - a firewall on an account using Linode interfaces;
  - labels starting with a digit;
  - images keeping `cloud_init`;
  - the boot script limit;
  - region capability names;
  - tag cleanup with a token that has the account scope (unit-tested; the test token lacked the scope);
  - a create naming a reserved IP before its release.
- **DigitalOcean:**
  - power;
  - snapshots and image transfers;
  - ICMP rules without ports and `"0"` ports;
  - the allow-all outbound rules echoed back;
  - a pending snapshot in the listing;
  - `?tag_name=` for an unknown tag;
  - hourly price rounding;
  - the locked-droplet 422 text;
  - a droplet's keys read back.
- **The component:**
  - adoption;
  - protection;
  - usage against real billing;
  - the booted token's absence from a cloud deployment's request logs (the self-hosted backend probe checks the logs it can read);
  - two fleet ids sweeping one account at once.
