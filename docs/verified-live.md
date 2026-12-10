# Verified live, and what is not yet

This page says what has been checked against real providers, and lists, adapter by adapter, what each one's live test had to prove and what it did.

**Every adapter ran its live test on 2026-12-10**, against throwaway accounts on Hetzner, AWS, Vultr, Linode and DigitalOcean: [Results](#results) says what passed, what didn't, and what was fixed. All five passed, so all five are **supported, with the capabilities proven live listed per provider**: each provider's results below mark every capability its adapter declares as proven live, unit-tested only or not enabled.

## What is checked today

- **Each adapter's suite** runs on every change against recorded replies, built from the provider's own API reference (its OpenAPI document or documented examples), or, where a reply is undocumented, from field evidence. It checks every request the adapter sends and every reply it parses, error classification, paging and the carrier on every kind.
- **The component's suite** runs the register, reconciliation, failover, materialisation, the booted signal, the sweep, adoption, the catalog and usage end to end in `convex-test`, against an in-memory fake provider that the adapters' interface defines ([Testing](reference/testing.md)).
- **The example app's suite** deploys the example against the fake, and the docs' code samples are type-checked against the real API.

None of that proves a provider behaves as its reference says. The live tests do.

## How a live test runs

Each adapter's live test runs against a real, throwaway account of its provider: it creates, reads, powers and deletes each kind of resource the adapter claims, loses a reply on purpose and reconciles it, boots a server that calls its booted URL, runs the sweep and adoption, and syncs the catalog. **An adapter is supported once it has passed its live test.** Passing doesn't prove every capability: what the test proved, and what it left to the suites, is marked per capability in each provider's results, with the same rows and marks as [Capabilities by provider](providers/README.md#capabilities-by-provider). A capability that fails is fixed, or its declaration is narrowed.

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
- The capacity and quota error codes. Capacity was recorded live and fails over; quota was not, so a quota refusal doesn't ([Failover matchers](#failover-matchers)).
- That a plan offered only with a private network counts as out of stock, and that a `409` on delete is a busy resource.

### Linode

- Reserved IP tags, sent at create: once proven, reserved IPs carry the fleet id (`carriers.reservedIp` becomes `tags`); until then they are a kind the sweep only reports.
- Reserved IP list paging, and the `X-Filter` forms for booleans and tags.
- A firewall named at create on an account using Linode interfaces (the adapter asks for the legacy interface generation), and attaching one later.
- Server labels starting with a digit, which the reference is unclear about.
- Images captured with `cloud_init: true` keeping their boot script support.
- The error replies for capacity, quota, busy and an invalid token. Capacity and busy were recorded live, and capacity fails over; quota was not, so a quota refusal doesn't ([Failover matchers](#failover-matchers)).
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
- The capacity and quota error codes. Capacity was recorded live and fails over; quota was not, so a quota refusal doesn't ([Failover matchers](#failover-matchers)).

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
- **DigitalOcean: leftover tags.** Every create left its own tags behind. A deleted droplet's or image's token tag, and a deleted firewall's selector tag, are now removed, but only once DigitalOcean reports nothing carries them. A droplet's delete never removes its firewalls' selector tags: a firewall isn't counted as a tagged resource, so its tag reads empty while the firewall still exists, and only the firewall's own delete removes it. The fleet tag is never removed.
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

Each provider's table has a row for every capability its adapter declares (the rows of the [capability matrix](providers/README.md#the-capability-matrix)), then rows for behaviours worth knowing, each marked:

- **proven live**: this run exercised it against the real provider, and it held;
- **unit-tested only**: the adapter's or the component's suite covers it, against recorded or documented replies, but this run didn't prove it;
- **not enabled**: proven live, but switched off in 0.1.0.

The failover rows show the adapter's flags: `yes` fails over on that class, `no` doesn't ([Failover matchers](#failover-matchers)).

#### Hetzner results (hel1, cpx02)

| Capability                                         | Declared   | Status           | Evidence                                                                                                         |
| -------------------------------------------------- | ---------- | ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                               | `atCreate` | proven live      | a primary IP bound at create, kept through its server's delete, and bound again                                  |
| `reservedIps.pinsLocation`                         | yes        | unit-tested only | the live creates named the IP's own location; a create elsewhere was not tried                                   |
| `scope.firewall`                                   | `account`  | proven live      | the firewall made on first need in the project                                                                   |
| `scope.sshKey`                                     | `account`  | proven live      | the key set made on first need in the project                                                                    |
| `firewalls.attach`                                 | `atCreate` | proven live      | the firewall named in the create                                                                                 |
| `firewalls.outbound`                               | yes        | unit-tested only | the live firewall declared no outbound rules                                                                     |
| `sshKeys`                                          | `object`   | proven live      | the key made as an object and named in the create                                                                |
| `images.regional`                                  | no         | unit-tested only | no create from the snapshot was made                                                                             |
| `images.copy`                                      | no         | unit-tested only | declared no: nothing to copy                                                                                     |
| `images.snapshotReboots`                           | no         | unit-tested only | the snapshot was taken while the server was off                                                                  |
| `power`                                            | yes        | proven live      | reboot, off and on, each confirmed in Hetzner's actions                                                          |
| `stock`                                            | yes        | proven live      | the catalog read `cpx02` available in hel1 and `cx23` unavailable in fsn1, hel1 and nbg1                         |
| `quotas`                                           | no         | unit-tested only | declared no: Hetzner has no limits API                                                                           |
| `prices`                                           | `complete` | proven live      | `cpx02` hel1 matches the price page; two syncs kept one precision                                                |
| `bootScript.encoding`                              | `plain`    | proven live      | the boot script ran                                                                                              |
| `bootScript.maxBytes`                              | 32768      | unit-tested only | the 32 KiB limit was not tried                                                                                   |
| `bootScript.gate`                                  | `none`     | proven live      | a boot script ran with no location check                                                                         |
| `carriers.server`                                  | `labels`   | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                          |
| `carriers.reservedIp`                              | `labels`   | unit-tested only | not checked live                                                                                                 |
| `carriers.firewall`                                | `labels`   | proven live      | carried the fleet id; the sweep told this fleet's firewall from another's                                        |
| `carriers.sshKey`                                  | `labels`   | proven live      | carried the fleet id                                                                                             |
| `carriers.image`                                   | `labels`   | unit-tested only | not checked live                                                                                                 |
| `failover.capacity`                                | yes        | unit-tested only | `resource_unavailable` and `placement_error`, from Hetzner's documentation and field evidence; neither seen live |
| `failover.quota`                                   | yes        | unit-tested only | `resource_limit_exceeded`, from Hetzner's documentation; not seen live                                           |
| A snapshot taken while off, then deleted           |            | proven live      | `available` within 20 s                                                                                          |
| A `udp` rule with no ports stored as `1-65535`     |            | proven live      | read back with a GET                                                                                             |
| The architecture resolved from the image name      |            | proven live      | the create resolved it                                                                                           |
| A second key with the same public key refused      |            | proven live      | Hetzner refused it                                                                                               |
| `423 locked` on a delete retried                   |            | unit-tested only | no `423` was seen                                                                                                |
| `422 resource_in_use` for a firewall still applied |            | unit-tested only | not provoked                                                                                                     |
| A server's `ipv6` as its `/64` network             |            | unit-tested only | not checked                                                                                                      |
| The booted URL called by a real server             |            | proven live      | the boot script ran and the row moved to `booted`                                                                |
| A lost create reply reconciled by token            |            | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                  |
| The sweep keeps to its own fleet                   |            | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                          |
| Adoption                                           |            | unit-tested only | never run live                                                                                                   |
| Protection                                         |            | unit-tested only | never run live                                                                                                   |
| Usage against real billing                         |            | unit-tested only | never run live                                                                                                   |

Also not proven live:

- user data running only for servers from system images (no capability expresses it);
- a create naming a primary IP before its last server's delete has released it.

Found:

- The reserved-IP listing includes every server's automatic primary IPs, which have no labels, so the sweep reports them `unlabelled` while their server lives.

#### AWS results (eu-central-1, t4g.nano)

| Capability                                               | Declared     | Status           | Evidence                                                                                                                                                                                                                |
| -------------------------------------------------------- | ------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                                     | `afterReady` | proven live      | an Elastic IP associated once the instance left `pending`, kept through a terminate, and associated again through the 22–27 s release lag                                                                               |
| `reservedIps.pinsLocation`                               | yes          | unit-tested only | the live creates named the IP's own region; a create elsewhere was not tried                                                                                                                                            |
| `scope.firewall`                                         | `location`   | proven live      | the security group made on first need in eu-central-1, the create's region                                                                                                                                              |
| `scope.sshKey`                                           | `location`   | proven live      | the key pair made on first need in eu-central-1, the create's region                                                                                                                                                    |
| `firewalls.attach`                                       | `atCreate`   | proven live      | the security group named in the create                                                                                                                                                                                  |
| `firewalls.outbound`                                     | yes          | unit-tested only | outbound and ICMPv6 rules were not exercised                                                                                                                                                                            |
| `sshKeys`                                                | `object`     | proven live      | the key pair made as an object and named in the create                                                                                                                                                                  |
| `images.regional`                                        | yes          | unit-tested only | a create from the copied image in its second region (eu-west-1) was denied by IAM, so it is unit-tested only                                                                                                            |
| `images.copy`                                            | `newObject`  | proven live      | `CopyImage` to eu-west-1 made a new row grouped with the original                                                                                                                                                       |
| `images.snapshotReboots`                                 | yes          | unit-tested only | `CreateImage` ran on a stopped instance, so a reboot couldn't show                                                                                                                                                      |
| `power`                                                  | yes          | proven live      | reboot, off and on                                                                                                                                                                                                      |
| `stock`                                                  | no           | unit-tested only | declared no: EC2 has no stock signal                                                                                                                                                                                    |
| `quotas`                                                 | yes          | proven live      | the catalog synced the account's quotas (5 on-demand standard vCPUs, 5 Elastic IPs)                                                                                                                                     |
| `prices`                                                 | `bestEffort` | proven live      | six eu-central-1 types match the price data AWS's pricing page loads                                                                                                                                                    |
| `bootScript.encoding`                                    | `base64`     | proven live      | the boot script ran                                                                                                                                                                                                     |
| `bootScript.maxBytes`                                    | 16384        | unit-tested only | the 16 KB limit was not tried live; a body at the limit is checked byte for byte in the suite                                                                                                                           |
| `bootScript.gate`                                        | `none`       | proven live      | a boot script ran with no location check                                                                                                                                                                                |
| `carriers.server`                                        | `tags`       | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                                                                                                                                 |
| `carriers.reservedIp`                                    | `tags`       | unit-tested only | not checked live                                                                                                                                                                                                        |
| `carriers.firewall`                                      | `tags`       | proven live      | carried the fleet id; the sweep deleted an orphan security group after the grace                                                                                                                                        |
| `carriers.sshKey`                                        | `tags`       | proven live      | carried the fleet id                                                                                                                                                                                                    |
| `carriers.image`                                         | `tags`       | unit-tested only | not checked live                                                                                                                                                                                                        |
| `failover.capacity`                                      | yes          | unit-tested only | `InsufficientInstanceCapacity`, `InsufficientAddressCapacity` and `Unsupported`, from AWS's documentation; none seen live                                                                                               |
| `failover.quota`                                         | yes          | unit-tested only | `VcpuLimitExceeded`, `InstanceLimitExceeded`, `AddressLimitExceeded` and `SecurityGroupLimitExceeded`, from AWS's documentation; `VcpuLimitExceeded` not reproduced (a t3.2xlarge launched under a synced 5-vCPU quota) |
| A security group and key pair made in a second region    |              | unit-tested only | creates in eu-west-1 were denied by IAM                                                                                                                                                                                 |
| `CreateImage`, then `DeregisterImage` with its snapshots |              | proven live      | no AMI and no EBS snapshot left in either region                                                                                                                                                                        |
| The catalog sync, with its us-east-1 reads allowed       |              | proven live      | `DescribeRegions` and `DescribeInstanceTypes` read in us-east-1, then offerings and the Price List                                                                                                                      |
| The booted URL called by a real server                   |              | proven live      | the boot script ran and the row moved to `booted`                                                                                                                                                                       |
| A lost create reply reconciled by token                  |              | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                                                                                                                         |
| The sweep keeps to its own fleet                         |              | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                                                                                                                                 |
| Adoption                                                 |              | unit-tested only | never run live                                                                                                                                                                                                          |
| Protection                                               |              | unit-tested only | never run live                                                                                                                                                                                                          |
| Usage against real billing                               |              | unit-tested only | never run live                                                                                                                                                                                                          |

Also not proven live:

- the catalog for a key limited to one region (see Found);
- ICMPv6 rules, and the IPv6 form security groups store;
- `ModifyInstanceAttribute` replacing an instance's security groups;
- tags added after create to Elastic IPs and key pairs, which adoption needs.

Found:

- The catalog reads `DescribeRegions` and `DescribeInstanceTypes` in us-east-1, so a key limited to one region can't sync it. A follow-up for 0.1.x: read them in the account's declared region.
- AccessDenied messages carry the account id and an authorization URL; these end up in a row's failure text.

#### Vultr results (ewr, vc2-1c-1gb)

| Capability                                                      | Declared      | Status           | Evidence                                                                                                             |
| --------------------------------------------------------------- | ------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                                            | `afterReady`  | proven live      | attached once the instance was ready, kept through a delete, and attached again through the 30–124 s release lag     |
| `reservedIps.pinsLocation`                                      | yes           | unit-tested only | the live creates named the IP's own location; a create elsewhere was not tried                                       |
| `scope.firewall`                                                | `account`     | proven live      | the firewall group made on first need in the account                                                                 |
| `scope.sshKey`                                                  | `account`     | proven live      | the key made on first need in the account                                                                            |
| `firewalls.attach`                                              | `atCreate`    | proven live      | the firewall group named in the create                                                                               |
| `firewalls.outbound`                                            | no            | unit-tested only | declared no: firewall groups take no outbound rules                                                                  |
| `sshKeys`                                                       | `object`      | proven live      | the key made as an object and named in the create                                                                    |
| `images.regional`                                               | no            | unit-tested only | declared no: snapshots are account-wide                                                                              |
| `images.copy`                                                   | no            | unit-tested only | declared no: snapshots have no copy                                                                                  |
| `images.snapshotReboots`                                        | no            | unit-tested only | declared no; whether a snapshot reboots the instance was not observed                                                |
| `power`                                                         | yes           | proven live      | reboot, off and on accepted                                                                                          |
| `stock`                                                         | yes           | unit-tested only | the catalog synced live (33 locations, 122 plans), but its stock signal was not checked                              |
| `quotas`                                                        | no            | unit-tested only | declared no: Vultr has no limits API                                                                                 |
| `prices`                                                        | `complete`    | unit-tested only | the catalog synced prices live, but vultr.com refused an automated read, so none was checked                         |
| `bootScript.encoding`                                           | `base64`      | proven live      | the boot script ran                                                                                                  |
| `bootScript.maxBytes`                                           | 65536         | unit-tested only | the 64 KiB limit was not tried                                                                                       |
| `bootScript.gate`                                               | `none`        | proven live      | a boot script ran with no location check                                                                             |
| `carriers.server`                                               | `tags`        | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                              |
| `carriers.reservedIp`                                           | `name`        | unit-tested only | not checked live                                                                                                     |
| `carriers.firewall`                                             | `description` | proven live      | the sweep told this fleet's firewall group from another's                                                            |
| `carriers.sshKey`                                               | `name`        | proven live      | carried the fleet id                                                                                                 |
| `carriers.image`                                                | `description` | unit-tested only | not checked live                                                                                                     |
| `failover.capacity`                                             | yes           | proven live      | 400 "Cannot add instance plan is not available in the selected region" (`vultr/createInstance.planUnavailable.json`) |
| `failover.quota`                                                | no            | unit-tested only | no quota refusal recorded, so none fails over                                                                        |
| `reserved_ipv4` at create                                       |               | not enabled      | binds once the IP is free; `reservedIps.attach` stays `afterReady` in 0.1.0                                          |
| A delete while provisioning                                     |               | proven live      | 409 "Server is currently locked" for about 35 s, then accepted                                                       |
| A snapshot, then deleted                                        |               | proven live      | `available` in about 3.5 minutes                                                                                     |
| A plan offered only with a private network counted out of stock |               | unit-tested only | not seen live                                                                                                        |
| The booted URL called by a real server                          |               | proven live      | the boot script ran and the row moved to `booted`                                                                    |
| A lost create reply reconciled by token                         |               | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                      |
| The sweep keeps to its own fleet                                |               | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                              |
| Adoption                                                        |               | unit-tested only | never run live                                                                                                       |
| Protection                                                      |               | unit-tested only | never run live                                                                                                       |
| Usage against real billing                                      |               | unit-tested only | never run live                                                                                                       |

Also not proven live:

- firewall group detach;
- how firewall rules are echoed back;
- the tag filter matching exactly rather than by prefix.

Found:

- **Ubuntu 24.04 needs a plan with at least 1 GB of memory.** `vc2-1c-0.5gb` is refused with "requires a plan with at least 1000 MB memory". The catalog can't know an image's minimum, so only the create says so.

#### Linode results (gb-lon, g6-nanode-1)

| Capability                                       | Declared             | Status           | Evidence                                                                                                                                          |
| ------------------------------------------------ | -------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                             | `atCreate`           | proven live      | made with its tags, attached at create, kept through a delete, and attached again                                                                 |
| `reservedIps.pinsLocation`                       | yes                  | unit-tested only | the live creates named the IP's own region; a create elsewhere was not tried                                                                      |
| `scope.firewall`                                 | `account`            | proven live      | the firewall made on first need in the account                                                                                                    |
| `scope.sshKey`                                   | `account`            | unit-tested only | keys go inline, so a key set makes no object to scope                                                                                             |
| `firewalls.attach`                               | `atCreate`           | proven live      | the firewall named in the create                                                                                                                  |
| `firewalls.outbound`                             | yes                  | unit-tested only | the live firewall declared no outbound rules                                                                                                      |
| `sshKeys`                                        | `inline`             | proven live      | keys sent inline in the create                                                                                                                    |
| `images.regional`                                | no                   | unit-tested only | declared no; no create from the image was made                                                                                                    |
| `images.copy`                                    | no                   | unit-tested only | declared no: images have no copy                                                                                                                  |
| `images.snapshotReboots`                         | no                   | unit-tested only | declared no; not observed                                                                                                                         |
| `power`                                          | yes                  | proven live      | reboot, off and on; off retried through about 50 s of "Linode busy."                                                                              |
| `stock`                                          | yes                  | unit-tested only | the catalog synced live (33 regions, 69 types), but its stock signal was not checked                                                              |
| `quotas`                                         | no                   | unit-tested only | declared no: Linode has no limits API                                                                                                             |
| `prices`                                         | `complete`           | proven live      | three types in 31 regions match akamai.com; `id-cgk` and `br-gru` prices unchecked                                                                |
| `bootScript.encoding`                            | `base64`             | proven live      | the boot script ran                                                                                                                               |
| `bootScript.maxBytes`                            | 49149                | unit-tested only | the limit (65,535 bytes once encoded) was not tried                                                                                               |
| `bootScript.gate`                                | `locationCapability` | proven live      | a boot script ran in gb-lon, which has `Metadata`                                                                                                 |
| `carriers.server`                                | `tags`               | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                                                           |
| `carriers.reservedIp`                            | `none`               | not enabled      | reserved IPs kept their tags and the tag filter found one live, but the adapter doesn't read them: the sweep only reports reserved IPs            |
| `carriers.firewall`                              | `tags`               | proven live      | the sweep told this fleet's firewall from another's                                                                                               |
| `carriers.sshKey`                                | `none`               | proven live      | keys go inline, so there is no key object to carry it                                                                                             |
| `carriers.image`                                 | `tags`               | unit-tested only | not checked live                                                                                                                                  |
| `failover.capacity`                              | yes                  | proven live      | 400 "Resource creation in this region is currently restricted. Please select another region." (`linode/postLinodeInstance.regionRestricted.json`) |
| `failover.quota`                                 | no                   | unit-tested only | no quota refusal recorded, so none fails over                                                                                                     |
| A region without `Metadata` takes no boot script |                      | unit-tested only | not tried live                                                                                                                                    |
| An image, then deleted                           |                      | proven live      | `available` in about 5.5 minutes                                                                                                                  |
| A delete while provisioning                      |                      | proven live      | gone in 1 s                                                                                                                                       |
| A 5-minute `expiresAt` swept                     |                      | proven live      | marked by the dry run, deleted by the live run, with no `deleteStuck`                                                                             |
| Tag cleanup after a delete                       |                      | unit-tested only | the live token lacked the account scope, so its token tags stayed behind, empty                                                                   |
| The booted URL called by a real server           |                      | proven live      | the boot script ran and the row moved to `booted`                                                                                                 |
| A lost create reply reconciled by token          |                      | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                                                   |
| The sweep keeps to its own fleet                 |                      | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                                                           |
| Adoption                                         |                      | unit-tested only | never run live                                                                                                                                    |
| Protection                                       |                      | unit-tested only | never run live                                                                                                                                    |
| Usage against real billing                       |                      | unit-tested only | never run live                                                                                                                                    |

Also not proven live:

- a firewall on an account using Linode interfaces;
- attaching a firewall after create;
- a create naming a reserved IP before its last server's delete has released it;
- reserved-IP list paging.

Found:

- **Tags are account objects on Linode.** A delete removes its resource's token tag once nothing carries it; the fleet tag is never deleted, since a create could take it up between the check and the delete (an operator may remove an empty one by hand). A token without the account scope can't read or delete tags, so a deleted resource's token tag stays behind, empty. Give the token that scope, or have an operator remove empty `convex-fleet-token:` tags.

#### DigitalOcean results (fra1, s-1vcpu-512mb-10gb)

| Capability                                            | Declared             | Status           | Evidence                                                                                                               |
| ----------------------------------------------------- | -------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                                  | `afterReady`         | proven live      | attached once the droplet left `new`, kept through a delete, and attached again                                        |
| `reservedIps.pinsLocation`                            | yes                  | unit-tested only | the live creates named the IP's own region; a create elsewhere was not tried                                           |
| `scope.firewall`                                      | `account`            | proven live      | the firewall made on first need in the account                                                                         |
| `scope.sshKey`                                        | `account`            | proven live      | the key made on first need in the account                                                                              |
| `firewalls.attach`                                    | `selectorTag`        | proven live      | the firewall applied through its selector tag                                                                          |
| `firewalls.outbound`                                  | yes                  | unit-tested only | the allow-all outbound rules sent for a firewall that declares none were not read back                                 |
| `sshKeys`                                             | `object`             | proven live      | the key made as an object and named in the create                                                                      |
| `images.regional`                                     | yes                  | unit-tested only | snapshots were not run live: that run's create was refused ("subnet status is not available")                          |
| `images.copy`                                         | `sameObject`         | unit-tested only | image transfers were not run live                                                                                      |
| `images.snapshotReboots`                              | no                   | unit-tested only | snapshots were not run live                                                                                            |
| `power`                                               | yes                  | unit-tested only | power was not run live: that run's create was refused                                                                  |
| `stock`                                               | yes                  | unit-tested only | the catalog synced live (18 regions, 72 sizes), but its stock signal was not checked                                   |
| `quotas`                                              | yes                  | unit-tested only | the catalog synced live, but its limits were not checked; the droplet limit (10) was read directly                     |
| `prices`                                              | `complete`           | proven live      | three sizes in 11 regions match digitalocean.com, to the five decimals it shows                                        |
| `bootScript.encoding`                                 | `plain`              | proven live      | the boot script ran                                                                                                    |
| `bootScript.maxBytes`                                 | 65536                | unit-tested only | the 64 KiB limit was not tried                                                                                         |
| `bootScript.gate`                                     | `locationCapability` | proven live      | a boot script ran in fra1, which has `metadata`                                                                        |
| `carriers.server`                                     | `tags`               | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                                |
| `carriers.reservedIp`                                 | `none`               | unit-tested only | reserved IPs have nowhere to carry the fleet id; the sweep only reports them                                           |
| `carriers.firewall`                                   | `name`               | proven live      | the sweep told this fleet's firewall from another's                                                                    |
| `carriers.sshKey`                                     | `name`               | unit-tested only | not checked live                                                                                                       |
| `carriers.image`                                      | `name`               | unit-tested only | snapshots were not run live                                                                                            |
| `failover.capacity`                                   | yes                  | proven live      | 422 `unprocessable_entity` "Size is not available in this region." (`digitalocean/createDroplet.sizeUnavailable.json`) |
| `failover.quota`                                      | no                   | unit-tested only | the droplet-limit refusal was not provoked, so none fails over                                                         |
| A region without `metadata` takes no boot script      |                      | unit-tested only | not tried live                                                                                                         |
| A delete while provisioning                           |                      | proven live      | accepted at once                                                                                                       |
| Tag cleanup after a delete                            |                      | proven live      | the token tag goes, and the fleet tag stays                                                                            |
| A droplet's delete keeps its firewalls' selector tags |                      | unit-tested only | live, the firewall was deleted first                                                                                   |
| The booted URL called by a real server                |                      | proven live      | the boot script ran and the row moved to `booted`                                                                      |
| A lost create reply reconciled by token               |                      | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                        |
| The sweep keeps to its own fleet                      |                      | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                                |
| Adoption                                              |                      | unit-tested only | never run live                                                                                                         |
| Protection                                            |                      | unit-tested only | never run live                                                                                                         |
| Usage against real billing                            |                      | unit-tested only | never run live                                                                                                         |

Also not proven live:

- a droplet's keys read back: the API lists none;
- re-creating a tag that already exists, which adoption does;
- the text of the `422` a locked droplet answers with.

Observed once, cause unclear:

- **A reserved IP held for about 35 minutes.** After its droplet was destroyed, every unassign errored, and every DELETE was refused 422 or answered 204 without effect, until DigitalOcean released it 34m39s after the destroy. In the same window DigitalOcean's API misbehaved elsewhere too, so this is likely a transient on DigitalOcean's side. With the fix above, such a delete stays `deleting` (busy, then `deleteStuck` and a retry every 15 minutes) until the IP is gone, and the row never says `deleted` over a live IP.
- **A key still listed about 70 s after its delete.** GET by fingerprint already answered 404, while GET by id and the key listing still showed it. A repeat delete was gone everywhere within 5 s.

### Price samples

A few of the prices the live deployment's catalog synced (2026-12-10 18:58 UTC) were compared with each provider's public pricing, read as a public web page with no credentials. All prices are net, in USD per hour and per month.

| Provider     | Sample (catalog)                                                                                                                       | Public source                                                                                                              | Result                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Hetzner      | `cpx02` hel1 €0.0080/h                                                                                                                 | hetzner.com price page                                                                                                     | **matches**, once the page's included IPv4 (€0.50 a month) is added              |
| AWS          | eu-central-1: `t4g.nano` 0.0048, `t3a.nano` 0.0054, `t3.nano` 0.006, `t4g.micro` 0.0096, `t3a.micro` 0.0108, `t3.micro` 0.012 (hourly) | the price data AWS's on-demand pricing page loads (EU (Frankfurt), Linux); the page's static text lists no per-type prices | **matches**, all six                                                             |
| Vultr        | `vc2-1c-1gb` 0.007 / 5, `vc2-1c-2gb` 0.014 / 10, `vc2-2c-4gb` 0.027 / 20 (most locations); `sao` higher                                | vultr.com pricing                                                                                                          | **unproven**: the page refused an automated read (403)                           |
| Linode       | `g6-nanode-1` 0.0075 / 5, `g6-standard-1` 0.018 / 12, `g6-standard-2` 0.036 / 24 (31 regions)                                          | akamai.com cloud CPU pricing                                                                                               | **matches**, all three                                                           |
| Linode       | the same types at 0.009–0.05 in `id-cgk` and `br-gru`                                                                                  | akamai.com cloud CPU pricing                                                                                               | **unproven**: the page shows no per-region prices, only that some regions differ |
| DigitalOcean | `s-1vcpu-512mb-10gb` 0.00595 / 4.00, `s-1vcpu-1gb` 0.00893 / 6.00, `s-2vcpu-2gb` 0.02679 / 18.00 (11 regions)                          | digitalocean.com droplet pricing                                                                                           | **matches**, all three, to the five decimals the page shows                      |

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
- **The retry window for attach, power and delete (8 attempts, counting the first, so 7 backoffs from 2 s, doubling: 254 s, about 4.2 minutes)** covers the busy spells and release lags seen: Linode about 50 s, Vultr up to 124 s, EC2 about 27 s. DigitalOcean's 35-minute IP hold was longer, and is covered by `deleteStuck` and its 15-minute recheck, which retries until the resource is gone.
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
  - outbound rules, and whether `CreateImage` reboots a running instance;
  - the 16 KB boot script limit;
  - the `NoSuchResourceException` body and the `GetAWSDefaultServiceQuota` reply;
  - whether a `RunInstances` reply echoes the tags it was given;
  - Canonical's image names for Ubuntu 22.04;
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
  - the tag filter matching exactly, not by prefix (tags with a colon were accepted and found live, but no case told an exact match from a prefix one);
  - snapshot statuses beyond `pending` and `complete`, and plans' architecture;
  - prices against the pricing page ([Price samples](#price-samples): the page refused an automated read);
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
  - outbound firewall rules;
  - reserved-IP list paging;
  - attaching a firewall after create;
  - prices in `id-cgk` and `br-gru` against the pricing page ([Price samples](#price-samples));
  - a create naming a reserved IP before its release.
- **DigitalOcean:**
  - power;
  - snapshots and image transfers;
  - ICMP rules without ports and `"0"` ports;
  - the allow-all outbound rules echoed back;
  - a pending snapshot in the listing;
  - `?tag_name=` for an unknown tag;
  - hourly price rounding beyond the five decimals the pricing page shows;
  - re-creating a tag that already exists (adoption);
  - a droplet deleted while its firewall stays: the selector tag is kept (unit-tested only; live, the firewall went first);
  - the boot script limit;
  - the locked-droplet 422 text;
  - a droplet's keys read back.
- **The component:**
  - adoption;
  - protection;
  - usage against real billing;
  - the booted token's absence from a cloud deployment's request logs (the self-hosted backend probe checks the logs it can read);
  - two fleet ids sweeping one account at once.
